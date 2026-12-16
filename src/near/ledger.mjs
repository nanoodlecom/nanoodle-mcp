/**
 * Durable state for the NEAR rail: quotes, consumed transaction hashes and
 * refunds, in one JSON file.
 *
 * Every mutation is written synchronously before it returns (temp file, fsync,
 * rename), so a crash never loses a consumed hash or an owed refund that a
 * caller was told about. A file that exists but cannot be read is an error,
 * never an empty start: starting empty could forget a consumed hash.
 *
 * Values must be JSON-safe; callers store yocto amounts as integer strings.
 * One process owns a state file.
 */
import { readFileSync } from "node:fs";
import { PrivateStateDurabilityError, syncPrivateStateParentSync, writePrivateStateSync } from "../private-state.mjs";
import { NearError } from "./errors.mjs";
import { holdsNearQuoteAmount, nearPaymentWatchCoverage, PAYMENT_WATCH_META } from "./quote-capacity.mjs";
import { conflictingNearRefunds, nearRefundTerms, sameNearRefund } from "./refund-terms.mjs";
import { hasInvalidNearRefundProof } from "./refund-proof.mjs";
import { sameCreatorPayout } from "../creator-payout-evidence.mjs";

const FINAL_QUOTE = new Set(["settled", "failed", "expired", "rejected"]);
const RECORDED_PAYMENT = new Set(["paid", "running", "settled", "failed", "rejected"]);
const PRESENTED_META = "presentedPayments";
export const SETTLED_NEAR_QUOTE_RETENTION_MS = 86_400_000;

function awaitingPayment(quote) {
  return (quote?.status === "pending" || quote?.status === "expired") && !quote.payTx;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function assertJsonSafe(value, path = "value") {
  if (typeof value === "bigint") throw new TypeError(`${path} is a bigint; store it as a string`);
  if (typeof value === "function" || typeof value === "symbol") throw new TypeError(`${path} is not JSON-safe`);
  if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError(`${path} is not a finite number`);
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertJsonSafe(v, `${path}.${k}`);
  }
}

function copy(v) {
  return v === undefined ? undefined : structuredClone(v);
}

/** Retained transfers must be owned by their quote in the replay index. */
export function hasUnverifiedNearPaymentClaim(quotes, consumedTx) {
  return Object.entries(quotes).some(([id, quote]) => {
    const hash = quote?.payTx;
    const paymentRecorded = hash != null || RECORDED_PAYMENT.has(quote?.status)
      || quote?.paidYocto != null || quote?.payer != null || quote?.paidAtBlockMs != null;
    return paymentRecorded && (typeof hash !== "string" || !hash.trim() || !Object.hasOwn(consumedTx, hash) || consumedTx[hash] !== id);
  });
}

export function openNearLedger({ file, network, merchant, now = Date.now, requireExisting = false, watchPaymentHistory = false }) {
  if (typeof requireExisting !== "boolean") throw TypeError("requireExisting must be a boolean");
  if (typeof watchPaymentHistory !== "boolean") throw TypeError("watchPaymentHistory must be a boolean");
  if (typeof file !== "string" || !file) throw new TypeError("openNearLedger needs a file path");
  if (network !== "testnet" && network !== "mainnet") throw new TypeError('network must be "testnet" or "mainnet"');
  if (typeof merchant !== "string" || !merchant) throw new TypeError("openNearLedger needs a merchant account");

  let state;
  let text = null;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT" || requireExisting) throw new NearError("STATE_UNREADABLE", `NEAR state file ${file} could not be read; refusing to start empty`, { cause: e });
  }
  if (text === null) {
    state = { v: 1, network, merchant, quotes: {}, consumedTx: {}, refunds: {}, payouts: {}, meta: {} };
  } else {
    try {
      state = JSON.parse(text);
    } catch (cause) {
      throw new NearError("STATE_UNREADABLE", `NEAR state file ${file} is not valid JSON; refusing to start empty`, { cause });
    }
    if (!isPlainObject(state) || state.v !== 1 || typeof state.network !== "string" || typeof state.merchant !== "string"
      || !isPlainObject(state.quotes) || !isPlainObject(state.consumedTx) || !isPlainObject(state.refunds)
      || (state.payouts !== undefined && !isPlainObject(state.payouts))
      || (state.meta !== undefined && !isPlainObject(state.meta))) {
      throw new NearError("STATE_UNREADABLE", `NEAR state file ${file} does not have the expected shape; refusing to start empty`);
    }
    state.meta ??= {};
    state.payouts ??= {};
    if (state.network !== network || state.merchant !== merchant) {
      throw new NearError("STATE_MISMATCH",
        `NEAR state file ${file} belongs to ${state.merchant} on ${state.network}, not ${merchant} on ${network}`);
    }
    if (hasUnverifiedNearPaymentClaim(state.quotes, state.consumedTx)) {
      throw new NearError("STATE_PAYMENT_REPLAY_UNVERIFIED",
        "The NEAR ledger cannot verify every retained payment against its replay index. Reconcile the ledger before starting.");
    }
    // A previous writer may have stopped after replacing the file. Confirm
    // the directory entry before using the selected snapshot for recovery.
    try { syncPrivateStateParentSync(file); }
    catch (cause) { throw new NearError("STATE_DURABILITY_UNCERTAIN", "The NEAR ledger could not be made durable on open", { cause }); }
  }
  let persisted = JSON.stringify(state), persistenceFailed = false, uncertainCommit = null;
  let refundConflicts;
  const refundProofs = new WeakMap();
  function invalidRefundProof(record) {
    if (!refundProofs.has(record)) refundProofs.set(record, hasInvalidNearRefundProof(record, merchant));
    return refundProofs.get(record);
  }
  // Earlier releases could persist the claim before attaching it to its quote.
  // Index those exceptions once so watching blocks does not scan the tx history.
  const unattachedPayments = new Set();
  for (const id of Object.values(state.consumedTx)) {
    if (awaitingPayment(state.quotes[id])) unattachedPayments.add(id);
  }

  function persist() {
    const next = JSON.stringify(state);
    try {
      writePrivateStateSync(file, next);
      persistenceFailed = false;
      persisted = next;
    } catch (e) {
      persistenceFailed = true;
      if (e instanceof PrivateStateDurabilityError) uncertainCommit = e;
      state = JSON.parse(persisted); // Only expose the last successfully synced snapshot.
      throw e;
    }
  }

  function mutate(fn) {
    assertDurable();
    fn();
    persist();
  }

  function assertDurable() {
    // Only a fresh open can reconcile which complete snapshot survived. Another
    // mutation in this process could overwrite the visible replacement from the
    // older in-memory state.
    if (uncertainCommit) throw new NearError("STATE_DURABILITY_UNCERTAIN", "The NEAR ledger needs recovery before it can accept more work", { cause: uncertainCommit });
  }

  const ledger = {
    file,
    persistenceStatus: () => ({ ok: !persistenceFailed, pendingWrites: 0, ...(uncertainCommit && { durabilityUncertain: true }) }),
    assertDurable,
    paymentWatchCoverage: () => nearPaymentWatchCoverage(state.meta[PAYMENT_WATCH_META], watchPaymentHistory),

    getQuote(id) {
      return Object.hasOwn(state.quotes, id) ? copy(state.quotes[id]) : null;
    },
    putQuote(quote) {
      if (!isPlainObject(quote) || typeof quote.id !== "string" || !quote.id) throw new TypeError("a quote needs a string id");
      assertJsonSafe(quote, "quote");
      if (Object.hasOwn(state.quotes, quote.id)) throw new NearError("DUPLICATE_ID", `quote ${quote.id} already exists`);
      mutate(() => { state.quotes[quote.id] = copy(quote); });
    },
    updateQuote(id, patch) {
      if (!Object.hasOwn(state.quotes, id)) throw new NearError("NOT_FOUND", `no quote ${id}`);
      if (!isPlainObject(patch)) throw new TypeError("patch must be an object");
      assertJsonSafe(patch, "patch");
      mutate(() => { state.quotes[id] = { ...state.quotes[id], ...copy(patch), id }; });
      return copy(state.quotes[id]);
    },
    quotes() {
      return Object.values(state.quotes).map(copy);
    },

    consumeTx(txHash, paymentId) {
      if (typeof txHash !== "string" || !txHash || typeof paymentId !== "string" || !paymentId) {
        throw new TypeError("consumeTx needs a tx hash and a payment id");
      }
      if (Object.hasOwn(state.consumedTx, txHash)) return false;
      mutate(() => { state.consumedTx[txHash] = paymentId; });
      if (awaitingPayment(state.quotes[paymentId])) unattachedPayments.add(paymentId);
      return true;
    },
    consumedBy(txHash) {
      return Object.hasOwn(state.consumedTx, txHash) ? state.consumedTx[txHash] : null;
    },
    hasUnattachedPayment(id) {
      return unattachedPayments.has(id) && awaitingPayment(state.quotes[id]);
    },
    recordPayment(id, txHash, patch) {
      if (typeof txHash !== "string" || !txHash || !isPlainObject(patch) || !["paid", "rejected"].includes(patch.status)) {
        throw new TypeError("recordPayment needs a tx hash and payment fields");
      }
      assertJsonSafe(patch, "payment");
      const quote = state.quotes[id], owner = ledger.consumedBy(txHash);
      if (!awaitingPayment(quote) || (owner !== null && owner !== id)
        || (unattachedPayments.has(id) && owner !== id)) return null;
      mutate(() => {
        state.consumedTx[txHash] = id;
        state.quotes[id] = { ...quote, ...copy(patch), id, payTx: txHash };
      });
      unattachedPayments.delete(id);
      return copy(state.quotes[id]);
    },
    /**
     * Record a verified transfer that cannot pay the quote it was presented
     * for (or matched by amount) together with its replay entry, in one write.
     * It is kept beside the quotes as a rejected payment with an `ns_` id, so
     * the refund, restart recovery, liability and pruning rules for rejected
     * payments owe its refund until it is sent. Null when the hash is taken.
     */
    recordStray(txHash, record) {
      if (typeof txHash !== "string" || !txHash || !isPlainObject(record) || typeof record.id !== "string" || !/^ns_/.test(record.id)
        || record.stray !== true || record.status !== "rejected" || record.payTx !== txHash) {
        throw new TypeError("recordStray needs a stray payment record for this tx hash");
      }
      assertJsonSafe(record, "stray");
      if (Object.hasOwn(state.consumedTx, txHash) || Object.hasOwn(state.quotes, record.id)) return null;
      mutate(() => {
        state.consumedTx[txHash] = record.id;
        state.quotes[record.id] = copy(record);
      });
      return copy(state.quotes[record.id]);
    },
    /**
     * A paid quote whose transfer the watcher matched by amount alone takes
     * the exact transfer its payment-id holder presents instead, before it
     * runs. The matched transfer becomes an unused-transfer record owed back
     * to its signer. All of it is one write. Null if anything changed.
     */
    replacePayment(id, oldTx, newTx, patch, record) {
      if (typeof newTx !== "string" || !newTx || !isPlainObject(patch) || !isPlainObject(record) || typeof record.id !== "string"
        || !/^ns_/.test(record.id) || record.stray !== true || record.status !== "rejected" || record.payTx !== oldTx) {
        throw new TypeError("replacePayment needs the new tx, payment fields and a stray record for the old tx");
      }
      assertJsonSafe(patch, "payment");
      assertJsonSafe(record, "stray");
      const quote = state.quotes[id];
      if (quote?.status !== "paid" || quote.payTx !== oldTx || state.consumedTx[oldTx] !== id
        || Object.hasOwn(state.consumedTx, newTx) || Object.hasOwn(state.quotes, record.id)) return null;
      mutate(() => {
        state.consumedTx[oldTx] = record.id;
        state.quotes[record.id] = copy(record);
        state.consumedTx[newTx] = id;
        state.quotes[id] = { ...quote, ...copy(patch), id, payTx: newTx };
      });
      return { quote: copy(state.quotes[id]), stray: copy(state.quotes[record.id]) };
    },
    // A transfer whose amount belongs to another open quote is not consumed
    // when someone presents it with a different payment id. The presentation is
    // remembered so the watcher never assigns it to that other quote, and so
    // it is returned to its signer once no open quote can claim its amount.
    presentedPayment(txHash) {
      const claims = state.meta[PRESENTED_META];
      return isPlainObject(claims) && Object.hasOwn(claims, txHash) ? copy(claims[txHash]) : null;
    },
    presentedPayments() {
      const claims = state.meta[PRESENTED_META];
      return isPlainObject(claims) ? Object.entries(claims).map(([txHash, claim]) => ({ ...copy(claim), txHash })) : [];
    },
    notePresentedPayment(txHash, claim) {
      if (typeof txHash !== "string" || !txHash || !isPlainObject(claim) || typeof claim.paymentId !== "string") {
        throw new TypeError("notePresentedPayment needs a tx hash and the presenting payment id");
      }
      assertJsonSafe(claim, "presented payment");
      if (ledger.presentedPayment(txHash) || Object.hasOwn(state.consumedTx, txHash)) return false;
      mutate(() => { state.meta[PRESENTED_META] = { ...(isPlainObject(state.meta[PRESENTED_META]) ? state.meta[PRESENTED_META] : {}), [txHash]: copy(claim) }; });
      return true;
    },
    forgetPresentedPayment(txHash) {
      if (!ledger.presentedPayment(txHash)) return;
      mutate(() => {
        const claims = { ...state.meta[PRESENTED_META] };
        delete claims[txHash];
        state.meta[PRESENTED_META] = claims;
      });
    },

    putRefund(refund) {
      if (!isPlainObject(refund) || typeof refund.id !== "string" || !refund.id || typeof refund.paymentId !== "string") {
        throw new TypeError("a refund needs a string id and paymentId");
      }
      assertJsonSafe(refund, "refund");
      if (Object.hasOwn(state.refunds, refund.id)) throw new NearError("DUPLICATE_ID", `refund ${refund.id} already exists`);
      refundConflicts = undefined;
      mutate(() => { state.refunds[refund.id] = copy(refund); });
    },
    updateRefund(id, patch) {
      if (!Object.hasOwn(state.refunds, id)) throw new NearError("NOT_FOUND", `no refund ${id}`);
      if (!isPlainObject(patch)) throw new TypeError("patch must be an object");
      assertJsonSafe(patch, "patch");
      refundConflicts = undefined;
      mutate(() => { state.refunds[id] = { ...state.refunds[id], ...copy(patch), id }; });
      return copy(state.refunds[id]);
    },
    getRefund(id) {
      return Object.hasOwn(state.refunds, id) ? copy(state.refunds[id]) : null;
    },
    refundForPayment(paymentId) {
      for (const r of Object.values(state.refunds)) if (r.paymentId === paymentId) return copy(r);
      return null;
    },
    refunds() {
      return Object.values(state.refunds).map(copy);
    },
    refundHashConflict(id) {
      refundConflicts ??= conflictingNearRefunds(Object.values(state.refunds));
      return refundConflicts.has(id);
    },
    invalidRefundProof(id) {
      return invalidRefundProof(state.refunds[id]);
    },

    // Creator payouts are in Nano, independently of the customer's payment asset.
    // Keep this outbox after quote pruning, like refunds and consumed hashes.
    putPayout(payout) {
      if (!isPlainObject(payout) || typeof payout.paymentId !== "string" || !payout.paymentId) throw new TypeError("a payout needs a paymentId");
      assertJsonSafe(payout, "payout");
      if (Object.hasOwn(state.payouts, payout.paymentId)) throw new NearError("DUPLICATE_ID", "a payout already exists for this payment");
      mutate(() => { state.payouts[payout.paymentId] = copy(payout); });
    },
    getPayout(paymentId) {
      return Object.hasOwn(state.payouts, paymentId) ? copy(state.payouts[paymentId]) : null;
    },
    updatePayout(paymentId, patch) {
      if (!Object.hasOwn(state.payouts, paymentId)) throw new NearError("NOT_FOUND", "no payout for this payment");
      assertJsonSafe(patch, "payout patch");
      mutate(() => { state.payouts[paymentId] = { ...state.payouts[paymentId], ...copy(patch), paymentId }; });
      return copy(state.payouts[paymentId]);
    },
    payouts() {
      return Object.values(state.payouts).map(copy);
    },

    getMeta(key) {
      return Object.hasOwn(state.meta, key) ? copy(state.meta[key]) : undefined;
    },
    setMeta(key, value) {
      assertJsonSafe(value, `meta.${key}`);
      mutate(() => { state.meta[key] = copy(value); });
    },

    /**
     * Delete old finished quotes. Release unpaid quotes after retention once
     * the watcher has covered the window and any recorded claim is attached.
     * Consumed hashes and refunds are never pruned.
     */
    prune({ retainMs = SETTLED_NEAR_QUOTE_RETENTION_MS, unpaidRetainMs = 86_400_000 } = {}) {
      const t = now();
      const coveredThroughMs = ledger.paymentWatchCoverage();
      const doomed = [];
      const refundsByPayment = new Map();
      const refundRows = Object.values(state.refunds), conflicts = conflictingNearRefunds(refundRows);
      for (const refund of refundRows) {
        if (!refundsByPayment.has(refund.paymentId)) refundsByPayment.set(refund.paymentId, []);
        refundsByPayment.get(refund.paymentId).push(refund);
      }
      for (const [id, q] of Object.entries(state.quotes)) {
        if (awaitingPayment(q)) {
          if (!unattachedPayments.has(id) && Number.isFinite(q.expiresAt)
            && !holdsNearQuoteAmount(q, t, unpaidRetainMs, coveredThroughMs)) doomed.push(id);
          continue;
        }
        if (!FINAL_QUOTE.has(q.status)) continue;
        const expected = nearRefundTerms(q), associated = refundsByPayment.get(id) ?? [];
        if (associated.some(refund => conflicts.has(refund.id))) continue;
        if (expected && expected.amountYocto !== "0") {
          const [refund] = associated;
          if (associated.length !== 1 || refund.reconciliationRequired || refund.outcomeUnverified
            || refund.status === "failed_permanent" || !sameNearRefund(expected, refund) || invalidRefundProof(refund)) continue;
        }
        const creator = q.settlement?.authorPayout, payout = state.payouts[id];
        if (creator && (!payout || payout.reconciliationRequired || !sameCreatorPayout(creator, payout))) continue;
        const at = typeof q.finishedAt === "number" ? q.finishedAt : null;
        if (at !== null && t - at > retainMs) doomed.push(id);
      }
      if (doomed.length) mutate(() => { for (const id of doomed) delete state.quotes[id]; });
      return doomed.length;
    },
  };
  return ledger;
}
