// Refund TRANSFER executor for the nanoodle-x402-boundary/v2 rail.
//
// The boundary store (x402-boundary-store.mjs) records refund STATE and
// never moves money: "refunded" there requires the canonical refundId of
// a refund transfer executed elsewhere. This module is that elsewhere —
// the missing transfer path named in docs/x402-exact-ingress.md ("USDC
// refund policy… implemented via recordRefundState + an actual refund
// transfer path").
//
// Design constraints, mirroring the boundary store, in order:
//  1. Claim before broadcast. A refund claim is journaled to durable
//     state (same writePrivateStateSync primitive: staging file, fsync,
//     atomic rename, directory fsync) BEFORE the injected sender is
//     invoked. A mutation returns only after its state is durable.
//  2. Exactly once per claim. A journaled claim is executed at most
//     once across crashes and restarts: a claim found in "claimed" or
//     "uncertain" state blocks any new refund for the same fundingKey
//     until an operator reconciles it explicitly. The sender is never
//     re-run blind for an existing claim.
//  3. Ambiguity is terminal until reconciled. A sender throw, timeout
//     or malformed result — anything that cannot prove the transfer was
//     NOT broadcast — lands the claim in "uncertain", publishes
//     "uncertain" to the boundary, and is NEVER auto-retried. Only
//     reconcileRefund, acting on chain evidence the executor never
//     sees, resolves it: "confirmed" (with the on-chain transaction) or
//     "not_sent" (provably never broadcast; the claim is aborted and a
//     fresh claim may be journaled).
//  4. The journal is the money fact; the boundary is the published
//     view. Confirmed amounts are summed from this journal; the
//     boundary's refund state is advanced through recordRefundState
//     only (pending when a refund is first claimed, refunded — with
//     the final claim's refundId — when confirmed refunds cover the
//     full settled amount; partial refunds leave it "pending").
//  5. Fail closed. Corrupt state throws at load; a durability-uncertain
//     write poisons the instance; a sha256 fingerprint guards the file
//     against a second live writer, exactly as in the boundary store.
//
// Sender contract (injected per network; this module holds no keys,
// performs no RPC and no network I/O — composing a real sender from
// the payTo wallet is the operator's later step):
//
//   sender({ network, asset, from, to, amountAtomic, refundId,
//            idempotencyKey }) -> Promise<result>
//
//   result = { status: "confirmed", transaction } — the transfer is
//     final on-chain; transaction must be the network's canonical tx
//     id (Base: 0x + 64 hex; Solana: base58, 64–88 chars).
//   result = { status: "rejected" } — the sender guarantees nothing
//     was broadcast (pre-broadcast validation failed). The claim is
//     aborted and the refund may be re-decided.
//   throw with .code === "REFUND_NOT_SENT" — same guarantee as
//     "rejected".
//   ANY other outcome (throw, timeout, malformed result) is AMBIGUOUS:
//     the transfer may or may not exist on-chain. See constraint 3.
//   refundId === idempotencyKey === the claimId: a composed sender
//   should dedupe on it at the wallet layer (transferOnce discipline),
//   so even a retried composition cannot pay one claim twice.
//
// Flag-off: nothing in the CLI or HTTP server constructs this module.
// Without an operator host injecting senders, refunds remain state-only
// in the boundary store, exactly as before.

import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { writePrivateStateSync } from "../private-state.mjs";
import { BASE, SOLANA, BOUNDARY_CONTRACT, canonical } from "./x402-exact-ingress.mjs";

export const REFUND_EXECUTOR_CONTRACT = "nanoodle-x402-refund-executor/v1";

const STATE_VERSION = 1;
const UINT = /^[1-9]\d{0,77}$/;
const TX_FORMAT = {
  [BASE]: /^0x[0-9a-fA-F]{64}$/,
  [SOLANA]: /^[1-9A-HJ-NP-Za-km-z]{64,88}$/,
};
const OPEN_STATES = new Set(["claimed", "uncertain"]);

class RefundError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new RefundError(code); };
const clone = x => x === null || x === undefined ? x : JSON.parse(canonical(x));
const sha256 = text => createHash("sha256").update(text).digest("hex");
const normalizePayer = (p, network) => network === BASE ? p.toLowerCase() : p;

function emptyState() {
  return { version: STATE_VERSION, serial: 0, claimsById: {}, claimIdsByFunding: {} };
}

function loadState(file) {
  if (!existsSync(file)) return { state: emptyState(), fingerprint: null };
  let raw;
  try { raw = readFileSync(file, "utf8"); } catch { fail("REFUND_STATE_CORRUPT"); }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { fail("REFUND_STATE_CORRUPT"); }
  const ok = parsed && parsed.version === STATE_VERSION && Number.isSafeInteger(parsed.serial)
    && ["claimsById", "claimIdsByFunding"].every(k => parsed[k] && typeof parsed[k] === "object" && !Array.isArray(parsed[k]));
  if (!ok) fail("REFUND_STATE_CORRUPT");
  return { state: parsed, fingerprint: sha256(raw) };
}

export function createX402RefundExecutor({ file, boundary, senders = {}, now = Date.now }) {
  if (typeof file !== "string" || !file) fail("REFUND_FILE_REQUIRED");
  if (boundary?.contractVersion !== BOUNDARY_CONTRACT
    || typeof boundary?.recordRefundState !== "function"
    || typeof boundary?.lookupReservation !== "function"
    || typeof boundary?.lookupOutcome !== "function") fail("REFUND_BOUNDARY_REQUIRED");
  if (!senders || typeof senders !== "object" || Array.isArray(senders)) fail("REFUND_SENDERS_INVALID");
  for (const [network, sender] of Object.entries(senders)) {
    if (!Object.hasOwn(TX_FORMAT, network) || typeof sender !== "function") fail("REFUND_SENDERS_INVALID");
  }
  const loaded = loadState(file);
  let state = loaded.state;
  let fingerprint = loaded.fingerprint;
  let poisoned = null;
  let chain = Promise.resolve();
  // Serialize journal mutations; the sender call itself runs outside the
  // chain (phase 2), so a slow chain send never blocks lookups — the
  // journaled open claim is what blocks a second refund, not the lock.
  const run = fn => {
    const result = chain.then(() => {
      if (poisoned) throw poisoned;
      return fn();
    });
    chain = result.then(() => {}, () => {});
    return result;
  };
  function persist(mutate) {
    const backup = clone(state);
    try {
      if (fingerprint === null ? existsSync(file) : (!existsSync(file) || sha256(readFileSync(file, "utf8")) !== fingerprint)) {
        poisoned = new RefundError("REFUND_STATE_CHANGED");
        throw poisoned;
      }
      mutate(state);
      const text = JSON.stringify(state) + "\n";
      writePrivateStateSync(file, text);
      fingerprint = sha256(text);
    } catch (error) {
      if (error?.code === "REFUND_STATE_CHANGED") throw error;
      if (error?.code === "STATE_DURABILITY_UNCERTAIN") {
        poisoned = error;
        throw new RefundError("REFUND_DURABILITY_UNCERTAIN");
      }
      state = backup;
      throw error;
    }
  }
  const claimsOf = fundingKey => (state.claimIdsByFunding[fundingKey] ?? []).map(id => state.claimsById[id]);
  const confirmedSum = fundingKey => claimsOf(fundingKey)
    .filter(c => c.state === "confirmed")
    .reduce((sum, c) => sum + BigInt(c.amountAtomic), 0n);
  const view = claim => {
    const settled = BigInt(claim.settledAtomic);
    const refunded = confirmedSum(claim.fundingKey);
    return { ...clone(claim), settledAtomic: claim.settledAtomic,
      refundedAtomic: refunded.toString(), refundableAtomic: (settled - refunded).toString() };
  };

  // Advance the boundary's published refund state after the journal has
  // recorded confirmed refunds covering the full settled amount.
  async function publishRefunded(claim) {
    const outcome = await boundary.lookupOutcome({ fundingKey: claim.fundingKey });
    const current = outcome?.refund?.state;
    if (current === "refunded") return;
    if (current === "uncertain")
      await boundary.recordRefundState({ fundingKey: claim.fundingKey, refund: { state: "pending" } });
    await boundary.recordRefundState({ fundingKey: claim.fundingKey, refund: { state: "refunded", refundId: claim.claimId } });
  }
  async function publishUncertain(claim) {
    try {
      const outcome = await boundary.lookupOutcome({ fundingKey: claim.fundingKey });
      if (outcome?.refund?.state === "pending")
        await boundary.recordRefundState({ fundingKey: claim.fundingKey, refund: { state: "uncertain" } });
    } catch { /* the journal governs; reconcileRefund re-publishes */ }
  }

  async function executeRefund(input) {
    const { fundingKey, authorizationKey, reservationId } = input ?? {};
    // --- Read the authoritative settlement + outcome from the boundary.
    const reservation = await boundary.lookupReservation({ authorizationKey });
    if (!reservation || reservation.fundingKey !== fundingKey || reservation.reservationId !== reservationId)
      fail("REFUND_IDENTITY_MISMATCH");
    if (!["settled", "dispatched"].includes(reservation.state) || !reservation.receipt) fail("REFUND_NOT_SETTLED");
    const receipt = reservation.receipt;
    const outcome = await boundary.lookupOutcome({ fundingKey });
    if (!outcome) fail("REFUND_OUTCOME_MISSING");
    const refundState = outcome.refund?.state;
    if (refundState === "refunded") fail("REFUND_ALREADY_REFUNDED");
    if (refundState === "not_required") fail("REFUND_NOT_REQUIRED");
    if (refundState === "uncertain") fail("REFUND_RECONCILIATION_REQUIRED");
    if (!["not_requested", "pending"].includes(refundState)) fail("REFUND_NOT_REFUNDABLE");
    // --- The operator's decision, when it names terms, must match the
    // settlement record exactly. Terms it omits are derived from it.
    if (input.network !== undefined && input.network !== receipt.network) fail("REFUND_NETWORK_MISMATCH");
    if (input.asset !== undefined && input.asset !== receipt.asset) fail("REFUND_ASSET_MISMATCH");
    if (input.to !== undefined
      && normalizePayer(input.to, receipt.network) !== normalizePayer(receipt.payer, receipt.network))
      fail("REFUND_RECIPIENT_MISMATCH");
    const sender = senders[receipt.network];
    if (typeof sender !== "function") fail("REFUND_SENDER_UNAVAILABLE");
    if (input.amountAtomic !== undefined && !UINT.test(input.amountAtomic)) fail("REFUND_AMOUNT_INVALID");
    // --- Record the refund decision in the boundary before claiming.
    if (refundState === "not_requested")
      await boundary.recordRefundState({ fundingKey, refund: { state: "pending" } });
    // --- Phase 1 (serialized): journal the claim BEFORE any send. The
    // journal re-check is authoritative against concurrent executors.
    const claim = await run(() => {
      const open = claimsOf(fundingKey).find(c => OPEN_STATES.has(c.state));
      if (open) fail(open.state === "uncertain" ? "REFUND_RECONCILIATION_REQUIRED" : "REFUND_INFLIGHT");
      const settled = BigInt(receipt.amountAtomic);
      const remaining = settled - confirmedSum(fundingKey);
      if (remaining <= 0n) fail("REFUND_ALREADY_REFUNDED");
      const amount = input.amountAtomic !== undefined ? BigInt(input.amountAtomic) : remaining;
      if (amount <= 0n) fail("REFUND_AMOUNT_INVALID");
      if (amount > remaining) fail("REFUND_AMOUNT_EXCEEDS_SETTLEMENT");
      let record;
      persist(s => {
        const claimId = `refund-${++s.serial}`;
        record = {
          claimId, refundId: claimId, fundingKey, authorizationKey, reservationId,
          network: receipt.network, asset: receipt.asset, from: receipt.payTo, to: receipt.payer,
          amountAtomic: amount.toString(), settledAtomic: settled.toString(),
          settlementTransaction: receipt.transaction,
          state: "claimed", transaction: null, createdAt: now(), updatedAt: now(),
        };
        s.claimsById[claimId] = record;
        (s.claimIdsByFunding[fundingKey] ??= []).push(claimId);
      });
      return record;
    });
    // --- Phase 2: the one and only send attempt for this claim.
    let result, thrown = null;
    try {
      result = await sender({
        network: claim.network, asset: claim.asset, from: claim.from, to: claim.to,
        amountAtomic: claim.amountAtomic, refundId: claim.claimId, idempotencyKey: claim.claimId,
      });
    } catch (error) { thrown = error; }
    const notSent = thrown?.code === "REFUND_NOT_SENT" || (!thrown && result?.status === "rejected");
    const confirmed = !thrown && result?.status === "confirmed"
      && typeof result.transaction === "string" && TX_FORMAT[claim.network].test(result.transaction);
    // --- Phase 3 (serialized): record the outcome in the journal first;
    // the boundary publish follows the money fact, never precedes it.
    const settledClaim = await run(() => {
      let record;
      persist(s => {
        record = s.claimsById[claim.claimId];
        if (confirmed) { record.state = "confirmed"; record.transaction = result.transaction; }
        else if (notSent) { record.state = "aborted"; }
        else { record.state = "uncertain"; }
        record.updatedAt = now();
      });
      return record;
    });
    if (confirmed) {
      if (confirmedSum(fundingKey) === BigInt(claim.settledAtomic)) {
        try { await publishRefunded(settledClaim); }
        catch { fail("REFUND_BOUNDARY_SYNC_FAILED"); }
      }
    } else if (!notSent) {
      await publishUncertain(settledClaim);
    }
    return view(settledClaim);
  }

  // Operator-only: resolve a claim whose send outcome is unknown
  // ("claimed" after a crash, or "uncertain") from chain evidence.
  // resolution = { kind: "confirmed", transaction } | { kind: "not_sent" }.
  async function reconcileRefund({ claimId, resolution }) {
    if (!resolution || !["confirmed", "not_sent"].includes(resolution.kind)) fail("REFUND_RECONCILE_INVALID");
    const claim = await run(() => {
      const record = state.claimsById[claimId];
      if (!record) fail("REFUND_CLAIM_MISSING");
      if (!OPEN_STATES.has(record.state)) fail("REFUND_NOT_RECONCILABLE");
      if (resolution.kind === "confirmed"
        && (typeof resolution.transaction !== "string" || !TX_FORMAT[record.network].test(resolution.transaction)))
        fail("REFUND_RECONCILE_INVALID");
      let updated;
      persist(s => {
        updated = s.claimsById[claimId];
        if (resolution.kind === "confirmed") { updated.state = "confirmed"; updated.transaction = resolution.transaction; }
        else { updated.state = "aborted"; }
        updated.updatedAt = now();
      });
      return updated;
    });
    if (resolution.kind === "confirmed") {
      if (confirmedSum(claim.fundingKey) === BigInt(claim.settledAtomic)) {
        try { await publishRefunded(claim); }
        catch { fail("REFUND_BOUNDARY_SYNC_FAILED"); }
      }
    } else {
      // Reopen the boundary's refund state if our uncertainty closed it:
      // the refund is owed again and a fresh claim may be journaled.
      try {
        const outcome = await boundary.lookupOutcome({ fundingKey: claim.fundingKey });
        if (outcome?.refund?.state === "uncertain")
          await boundary.recordRefundState({ fundingKey: claim.fundingKey, refund: { state: "pending" } });
      } catch { /* the journal governs; a later publish re-syncs */ }
    }
    return view(claim);
  }

  async function lookupClaim({ claimId }) {
    return run(() => {
      const record = state.claimsById[claimId];
      return record ? view(record) : null;
    });
  }

  async function lookupRefunds({ fundingKey }) {
    return run(() => {
      const claims = claimsOf(fundingKey);
      if (claims.length === 0) return null;
      const settled = BigInt(claims[0].settledAtomic);
      const refunded = confirmedSum(fundingKey);
      return {
        fundingKey, settledAtomic: settled.toString(), refundedAtomic: refunded.toString(),
        refundableAtomic: (settled - refunded).toString(),
        openClaim: claims.find(c => OPEN_STATES.has(c.state))?.claimId ?? null,
        claims: claims.map(c => view(c)),
      };
    });
  }

  return { contractVersion: REFUND_EXECUTOR_CONTRACT, executeRefund, reconcileRefund, lookupClaim, lookupRefunds };
}

export { RefundError };
