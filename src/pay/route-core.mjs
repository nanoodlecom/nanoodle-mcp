/**
 * The shared payment-route lifecycle — one machine, per-asset adapters.
 *
 * Generalized from the two production gates (src/gate.mjs for Nano,
 * src/near-gate.mjs for NEAR), which implement the same flow:
 *
 *   quote → pay → detect → run once → settle at min(actual model cost
 *   + 20%, deposit) at the rate locked in the quote → change/refund in
 *   the asset paid → three-leg receipt → replay returns the stored
 *   outcome and never runs or charges again.
 *
 * The core owns: the quote lifecycle and replay, deposit tagging via the
 * adapter, the settle formula, the owed-send protocol (the debt is
 * journaled BEFORE any broadcast; refund reasons are a fixed category
 * set, never free text), and receipt assembly (leg 2 is derived at the
 * locked rate pair and labelled derived — never read off an invoice).
 *
 * Everything chain-specific sits behind the adapter contract:
 *   { rail, idPrefix, assets, asset, network, ttlMs, merchant,
 *     detection: "watch" | "claim",
 *     validateAddress(a), formatAtomic(atomic),
 *     rate: { current() -> frozen { usdNano, atomic, source, at } },
 *     tagging: { tag(baseAtomic, taken) -> { depositAtomic, tag } },
 *     observe(pendingQuotes) -> [{ ref, payer, amountAtomic }],   // watch
 *     sentAt?(observation) -> epoch ms | 0 | null,                // watch
 *     verifyClaim(quote, claim) -> { ref, payer, amountAtomic },  // claim
 *     sendBack({ to, amountAtomic, reason, idempotencyKey }) -> ref }
 *
 * Named seams that deliberately do NOT abstract (detection direction,
 * finality semantics, send-back internals, multi-asset rails, author
 * payout denomination, per-asset trust posture) live in the adapters.
 *
 * State (stage S7). Quotes, the payment references they consumed and the
 * owed-send journal live in a store (src/sale/json-store.mjs): durable and
 * fsync'd for a real rail (the NanoUSD door), in memory for tests. Every
 * change is written before it takes effect, so a restart keeps every quote,
 * every consumed reference and every debt. Records use the sale core's
 * status names (pending, paid, running, settled, failed, rejected, expired),
 * so its recover() reads them after a restart. A rail that sells custom
 * graphs gives wrapRegistry a `sale` (src/nanusd/sale.mjs): run_noodle is
 * then quoted, run, settled and recovered by the sale core, and only paid
 * for here. Other tools keep the deposit terms below.
 *
 * Money goes back once per sale. A quote's journal entry is written in the
 * same write as the outcome that owes it, keyed by the quote: a retry, a
 * restart or a concurrent call finds it and pushes the same send again
 * (the adapter's idempotency key makes that one transfer), never a second.
 *
 * Finding payments never waits on a quote's lock. A paying call holds its
 * quote's lock while it looks for its payment; a scan that waited on a lock
 * could wait on its own caller. So a payment that lands after its quote
 * expired is refunded by the scan only when nobody holds that quote, and
 * otherwise by the call that holds it (right after the scan) or by the sweep.
 * Every transfer the node shows is looked at on every scan, whether or not a
 * quote is open, and the sweep scans first: a transfer that pays nothing is
 * noted for the operator, and the wallet receives only what this route has
 * seen (src/nanusd/wallet.mjs), so an unmatched transfer stays where the next
 * scan finds it.
 */
import { randomUUID, createHash } from "node:crypto";
import { parseUsdNano, usdNanoToAtomic, atomicToUsdNano, formatUsdNano } from "./money.mjs";
import { memoryStore, JsonStoreError } from "../sale/json-store.mjs";
import { FAIL_TERMS, TOOL_FAILURE_TERMS } from "../sale/failure-terms.mjs";
import { feeWaivedWords, waivedReason, LOST_FILE_TERMS } from "../custom-workflow.mjs";
import {
  nearQuoteScopes, MAX_OPEN_NEAR_QUOTES, MAX_OPEN_NEAR_QUOTES_PER_CLIENT, MAX_NEAR_QUOTE_REQUESTS_PER_CLIENT,
  NEAR_QUOTES_BUSY_SHARE, NEAR_QUOTES_ROOM_CLIENTS, NEAR_QUOTE_REQUESTS_BUSY,
} from "../near/quote-capacity.mjs";

/** JSON with sorted object keys, so the same arguments always give the same text. */
export const canonicalJson = (v) => Array.isArray(v) ? `[${v.map(canonicalJson).join(",")}]`
  : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`
  : JSON.stringify(v) ?? "null";

/** The call a quote was priced for: a paid resume must repeat exactly this tool and these arguments. */
export const callKeyFor = (tool, args) => createHash("sha256").update(canonicalJson([tool, args])).digest("hex");

export const MARKUP_NUM = 6n, MARKUP_DEN = 5n; // model cost + 20%
/** Why money goes back: the sale core's reasons (workflow-sale.mjs) and the deposit terms' change. */
export const REFUND_REASONS = new Set(["change", "run_failed", "wrong_amount", "late_payment", "interrupted", "abandoned",
  "duplicate_payment", "unmatched_payment", "refund_unsupported"]);

/** The store's tables: quotes by id, consumed payment references, owed sends by quote id, transfers no quote took. */
export const ROUTE_TABLES = Object.freeze(["quotes", "refs", "sends", "strays"]);
/**
 * How long a quote's amount stays reserved after it expires or ends, and how
 * long a payment that arrives after its quote expired is still recognised and
 * refunded in full (late_payment). The Nano gate keeps dead quotes as long for
 * the same reason (src/gate.mjs RETAIN_MS).
 */
export const LATE_PAYMENT_MS = 24 * 60 * 60 * 1000;
/** Unpaid quotes held at once, open or expired within LATE_PAYMENT_MS (the Nano gate's custom-quote figure). */
export const MAX_HELD_QUOTES = 4000;
/** Transfers that paid no quote, kept for the operator to reconcile; the oldest is dropped past this. */
export const MAX_STRAYS = 1000;
/** Answers a replay in this process gives as they were (the store keeps receipts, not outputs). */
const MAX_REMEMBERED = 500;
/** Stray transfers logged one by one per scan; past this, one line counts the rest. */
const STRAY_LOG_LINES = 10;
/**
 * Bytes of open quote records one client may hold. A quote is free and its
 * record keeps the priced steps of the graph it was asked for (up to a few
 * hundred kilobytes for a graph at the intake limits), so without this one
 * client could fill the store and turn everyone away (STORE_BUSY). Scaled by
 * the client scope's share (src/near/quote-capacity.mjs), and shrunk with the
 * room left once the store is a quarter full, as the quote counts are. A
 * record's size counts while it keeps that graph: from its quote until its
 * run deadline (an hour), when an unpaid one is cut down to what a late
 * payment's refund needs (expireDue).
 */
export const MAX_QUOTE_BYTES_PER_CLIENT = 1024 * 1024;
/** The least a client may hold while the store is busy: one quote of an ordinary graph always fits. */
const MIN_QUOTE_BYTES_PER_CLIENT = 64 * 1024;

const ENDED = new Set(["settled", "failed", "rejected"]);
/** Every status this route writes. A record with any other (a hand edit, a later release's) is held for the operator. */
export const ROUTE_STATUSES = Object.freeze(["pending", "paid", "running", "settled", "failed", "rejected", "expired"]);
const KNOWN = new Set(ROUTE_STATUSES);
/** What a call on a record with a status this server does not know is told: nothing is guessed at. */
export const HELD_WORDS = (id, status) => `This payment's record has a status this server does not know (${String(status).slice(0, 40)}), so it is held for the operator: nothing more is run, charged or sent for it automatically. Do not pay again; contact the operator with the payment id ${id}.`;
/** Allowed client time skew when a node's send time is compared with a quote's creation (the Nano gate's). */
const SKEW_MS = 999;

const BUSY = "This server is holding too many open quotes right now. Try again in a few minutes. Nothing was quoted or charged.";
const CLIENT_AT_LIMIT = "This server is busy, and your address already holds too many unpaid quotes. Pay one of them or try again later. Nothing was quoted or charged.";
const REQUESTS_FROM_CLIENT = "This server is handling too many quote requests from your address at once. Wait for them to finish, then try again. Nothing was quoted or charged.";
const TAGS_BUSY = "Every payment amount at this price is in use by another quote right now. Try again in a few minutes. Nothing was quoted or charged.";
const CLIENT_BYTES = "Your address already holds as many unpaid quotes as this server keeps on record for one client. Pay one of them or let them expire, then try again. Nothing was quoted or charged.";
const STORE_BUSY = "This server is holding as many payments as it keeps on record right now. Try again later. Nothing was quoted or charged.";
/**
 * New quotes stop once the store passes this share of its size limit, so the
 * quotes it holds can always be settled and refunded: those writes add a few
 * fields each, and a full store would refuse them.
 */
export const STORE_QUOTE_SHARE = 0.75;
export const LATE_PAYMENT_WORDS = "This quote expired before its payment arrived, so it did not run and nothing was charged. Everything you sent is refunded. Request a new quote to run it.";

const errResult = (text, structuredContent = undefined) => ({ content: [{ type: "text", text }], ...(structuredContent && { structuredContent }), isError: true });

const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const intText = (v) => typeof v === "string" && /^[0-9]{1,80}$/.test(v);
const epoch = (v) => Number.isSafeInteger(v) && v >= 0;

/**
 * What is wrong with a stored quote, send or reference, or null. These are the
 * fields every path of the route reads without a guard: a record that lacks
 * one (a hand edit, a damaged write) would crash a paying call halfway, or
 * refund to nobody. A status this route does not write is allowed: such a
 * record is held for the operator (HELD_WORDS), never guessed at.
 */
export function routeRecordProblem(table, key, r) {
  if (!plain(r)) return "not a record";
  if (table === "quotes") {
    if (r.id !== key) return "its id is not its key";
    if (typeof r.status !== "string" || !r.status) return "no status";
    if (typeof r.tool !== "string" || !intText(r.depositAtomic)) return "no tool or amount";
    if (!epoch(r.createdMs) || !epoch(r.expiresMs) || !epoch(r.runBy)) return "no creation, expiry or run deadline in epoch milliseconds";
    if (r.payment != null) {
      const p = r.payment;
      if (!plain(p) || typeof p.ref !== "string" || !p.ref || typeof p.payer !== "string" || !intText(p.amountAtomic)) return "a payment without its reference, payer or amount";
    } else if (["paid", "running", "settled", "failed"].includes(r.status)) return `status ${r.status} with no payment`;
    if (r.sale != null && !plain(r.sale)) return "a sale that is not a record";
    return null;
  }
  if (table === "sends") {
    if (r.quoteId !== key || typeof r.to !== "string" || !intText(r.amountAtomic) || typeof r.status !== "string" || typeof r.idempotencyKey !== "string") return "not a send this route wrote";
    return null;
  }
  if (table === "refs") return typeof r.quoteId === "string" ? null : "no quote";
  return null;
}

/** Every record of a durable store checked before the route runs on it; throws STATE_UNREADABLE naming the first bad one. */
function checkRouteRecords(store) {
  for (const table of ["quotes", "sends", "refs", "strays"]) {
    for (const [key, r] of store.entries(table)) {
      const problem = routeRecordProblem(table, key, r);
      if (problem) {
        throw new JsonStoreError("STATE_UNREADABLE", `the payment store's ${table} record ${JSON.stringify(String(key).slice(0, 80))} cannot be read (${problem}); refusing to start over it. Correct or remove it by hand, with the server stopped.`);
      }
    }
  }
}

/** What a deposit-terms result says of its charge when that is not simply the reported cost + 20%. */
const chargeLines = (receipt) => [
  ...(receipt?.feeWaived ? [`Charged $${receipt.chargedUsd}. ${feeWaivedWords(receipt.feeWaived)}`] : []),
  ...(receipt?.billedAs === "estimate" ? [`The provider reported no price for this run, so the model cost you are charged on, $${receipt.legs.modelPayment.amountUsd}, is our own estimate, not the provider's price.`] : []),
  ...(receipt?.steps && receipt.kind !== "failed_partial" ? [receipt.steps] : []),
].map((text) => ({ type: "text", text }));

/**
 * @param {object} o
 * @param {object} o.adapter
 * @param {() => number} [o.now]
 * @param {object} [o.store]   a json-store over ROUTE_TABLES (openJsonStore); default: in memory
 * @param {(line: string) => void} [o.log]
 * @param {number} [o.runWindowMs]  how long a paid quote may wait for its run after it expires (default: its TTL)
 */
export function createPaymentRoute({ adapter, now = Date.now, store = null, log = () => {},
  runWindowMs = null, maxOpenQuotes = MAX_OPEN_NEAR_QUOTES, maxHeldQuotes = MAX_HELD_QUOTES,
  maxQuotesPerClient = MAX_OPEN_NEAR_QUOTES_PER_CLIENT } = {}) {
  if (!adapter || !adapter.rail || !adapter.idPrefix) throw new TypeError("adapter needs rail + idPrefix");
  if (adapter.detection !== "watch" && adapter.detection !== "claim") throw new TypeError("adapter.detection must be watch|claim");
  adapter.validateAddress(adapter.merchant); // fail fast: a wrong-network merchant strands every payment
  if (store) checkRouteRecords(store);
  const db = store ?? memoryStore({ kind: `${adapter.rail}-route`, owner: { merchant: adapter.merchant }, tables: [...ROUTE_TABLES] });
  const runWindow = runWindowMs ?? adapter.ttlMs;

  const remembered = new Map();   // quote id -> the answer a replay in this process returns
  const receipts = new Map();     // quote id -> the receipt object settle() returned (deposit terms)
  const clientScopes = new Map(); // quote id -> the client scopes it counts against (memory only)
  const clientBytes = new Map();  // quote id -> the size of its record while it is open (memory only)
  const sending = new Map();      // quote id -> the push of its send in progress
  const locks = new Map();
  let recovery = null;            // (id, caller, { startedAt }) -> Promise: the sale core's recovery for a record

  const record = (id) => db.get("quotes", String(id));
  const update = (id, patch) => db.update("quotes", id, patch);
  const withLock = (id, fn) => {
    const prev = locks.get(id) || Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    locks.set(id, tail);
    tail.then(() => { if (locks.get(id) === tail) locks.delete(id); });
    return run;
  };
  function remember(id, answer) {
    if (remembered.size >= MAX_REMEMBERED) remembered.delete(remembered.keys().next().value);
    remembered.set(id, answer);
    return answer;
  }

  /* ---------------- quotes ---------------- */

  /** What a quote asks the caller to pay, for its answer and the status page. */
  const paymentBlock = (q, publicBase = "") => ({
    paymentId: q.id, rail: q.rail, asset: q.asset, network: q.network, merchant: q.merchant,
    amountRaw: q.depositAtomic, amountDisplay: adapter.formatAtomic(BigInt(q.depositAtomic)), amountUsd: q.depositUsd,
    expiresAt: q.expiresAt, status: q.status,
    ...(publicBase ? { payUrl: `${publicBase}/${q.rail}/pay/${q.id}`, statusUrl: `${publicBase}/${q.rail}/status/${q.id}` } : {}),
  });

  /** Every amount a retained quote holds: a new quote's tag never takes one (adapter.tagging). */
  function takenAmounts() {
    return new Set(db.values("quotes").map((q) => q.depositAtomic));
  }

  /**
   * A new quote. `baseAtomic`, when given, is the amount before the tag (an
   * exact-1 sale's cap on the rail's grid); otherwise the USD estimate at the
   * locked pair, rounded up. `fields` are kept on the record as they are
   * (JSON-safe: a sale's terms).
   */
  async function issueQuote({ tool, usdEstimate, callKey = null, baseAtomic = null, fields = null }) {
    db.assertDurable();
    if (db.bytes() > db.maxBytes * STORE_QUOTE_SHARE) {
      throw Object.assign(new Error(`the payment store holds ${db.bytes()} of its ${db.maxBytes} bytes; new quotes wait until settled ones are pruned`), { code: "STORE_BUSY" });
    }
    const pair = await adapter.rate.current(); // locked into the quote for its whole TTL
    const base = baseAtomic != null ? BigInt(baseAtomic) : usdNanoToAtomic(parseUsdNano(usdEstimate), pair, "ceil");
    const { depositAtomic, tag } = adapter.tagging.tag(base, takenAmounts());
    const id = adapter.idPrefix + randomUUID().replaceAll("-", "").slice(0, 24);
    const t = now();
    const q = {
      id, rail: adapter.rail, asset: adapter.asset, network: adapter.network, tool,
      status: "pending", merchant: adapter.merchant,
      depositAtomic: depositAtomic.toString(), tag,
      depositUsd: formatUsdNano(atomicToUsdNano(depositAtomic, pair)),
      estimateUsd: String(usdEstimate),
      pair: { usdNano: pair.usdNano.toString(), atomic: pair.atomic.toString(), source: pair.source },
      createdAt: new Date(t).toISOString(),
      expiresAt: new Date(t + adapter.ttlMs).toISOString(),
      createdMs: t, expiresMs: t + adapter.ttlMs,
      // A paid quote runs only until then; after it, everything paid comes back (the sale core's abandon).
      runBy: t + adapter.ttlMs + runWindow,
      payment: null, receipt: null,
      ...(callKey ? { callKey } : {}),
      ...(fields || {}),
    };
    db.put("quotes", id, q);
    return record(id);
  }

  /**
   * Pending quotes past their expiry are expired, in one write. An expired
   * quote nobody paid keeps its amount for LATE_PAYMENT_MS, so a late payment
   * is still recognised and refunded; that needs its amount and its terms,
   * not the priced steps of its graph, which are dropped from its sale record
   * (the largest part of it) so a day of expired quotes holds little room.
   */
  function expireDue(t = now()) {
    const due = db.values("quotes").filter((q) => !q.payment && ((q.status === "pending" && t > q.expiresMs) || slimmable(q, t)));
    if (!due.length) return;
    db.transact((tx) => {
      for (const q of due) {
        const { items, catalogDefaults, ...kept } = slimmable(q, t) ? q.sale : {};
        tx.update("quotes", q.id, { status: "expired", ...(slimmable(q, t) && { sale: kept }) });
      }
    });
    for (const q of due) if (slimmable(q, t)) clientBytes.delete(q.id);
  }
  /**
   * An expired, unpaid sale quote past its run deadline: a payment that lands on
   * it now (on time but found late, or late) can only be refunded in full, which
   * needs its amount and its terms, never the graph it priced. So the graph's
   * items go, and the record keeps a few hundred bytes for the late window. Before
   * that deadline an on-time payment found late still runs, and needs them.
   */
  const slimmable = (q, t) => !q.payment && (q.status === "pending" || q.status === "expired") && t > q.runBy
    && plain(q.sale) && (q.sale.items !== undefined || q.sale.catalogDefaults !== undefined);

  /** A quote a payment can still land on: open, or expired and still inside its late-payment window. */
  const payable = (q, t) => !q.payment && (q.status === "pending" || (q.status === "expired" && t <= q.expiresMs + LATE_PAYMENT_MS));

  /** Transfers that paid no quote, for the operator (bounded: the oldest goes first). */
  function noteStrays(list) {
    const seen = new Set();
    const fresh = list.filter((s) => !seen.has(s.ref) && seen.add(s.ref) && !db.has("strays", s.ref) && !db.has("refs", s.ref)).slice(0, MAX_STRAYS);
    if (!fresh.length) return;
    db.transact((tx) => {
      for (const s of fresh) tx.put("strays", s.ref, s);
      const all = db.entries("strays");
      const over = all.length + fresh.length - MAX_STRAYS;
      if (over > 0) for (const [ref] of all.sort((a, b) => a[1].at - b[1].at).slice(0, over)) tx.remove("strays", ref);
    });
    for (const s of fresh.slice(0, STRAY_LOG_LINES)) {
      const why = s.quoteId ? ` (it repeats the payment of ${s.quoteId})` : s.sentBeforeQuote ? ` (sent before quote ${s.sentBeforeQuote} existed)`
        : s.unplaced ? ` (the node keeps no time for it, so it cannot be placed after quote ${s.unplaced})` : "";
      log(`${adapter.rail}: a transfer of ${adapter.formatAtomic(BigInt(s.amountAtomic))} from ${s.payer} (${s.ref}) paid no quote${why}; it is kept for the operator to reconcile`);
    }
    if (fresh.length > STRAY_LOG_LINES) log(`${adapter.rail}: ${fresh.length - STRAY_LOG_LINES} more transfers paid no quote; they are kept for the operator to reconcile`);
  }

  let scan = null;
  /**
   * Watch mode: the gate finds the money itself (Nano-style). Returns newly
   * paid quotes. A payment reference pays at most one quote, once, across
   * restarts (refs). A payment is matched by its exact amount, to a quote the
   * node shows it was sent after: a transfer older than the quote (an earlier
   * payment of the same amount, a stray), or one the node keeps no time for,
   * never pays it. One that lands after its quote expired is refunded in full
   * (late_payment). One scan at a time: a caller that arrives during a scan
   * shares it. A scan never waits on a quote's lock (see the header).
   */
  function detectPayments() {
    if (adapter.detection !== "watch") throw new Error(`${adapter.rail} is claim-mode; use confirmPayment`);
    if (scan) return scan;
    scan = scanPayments().finally(() => { scan = null; });
    return scan;
  }

  async function scanPayments() {
    db.assertDurable();
    const t0 = now();
    expireDue(t0);
    const watched = db.values("quotes").filter((q) => payable(q, t0));
    // Observed with no quote open too: a transfer that pays nothing is noted for the operator.
    const observed = await adapter.observe(watched);
    // Held amounts are unique (takenAmounts); a record kept past its hold may share one, so a payable one wins.
    const byAmount = new Map();
    for (const q of db.values("quotes")) if (!byAmount.has(q.depositAtomic) || payable(q, t0)) byAmount.set(q.depositAtomic, q);
    const found = [], late = [], strays = [];
    const stray = (obs, ref, amount, why = {}) => strays.push({ ref, payer: String(obs.payer ?? ""), amountAtomic: amount, at: now(), ...why });
    for (const obs of observed) {
      const ref = String(obs.ref);
      if (db.has("refs", ref)) continue; // consumed: never pays again, whatever restarts happened
      const amount = obs.amountAtomic.toString();
      const q = byAmount.get(amount);
      if (!q || !payable(q, now())) { stray(obs, ref, amount, q ? { quoteId: q.id } : {}); continue; }
      let sentAt = null;
      if (typeof adapter.sentAt === "function") {
        sentAt = await adapter.sentAt(obs);
        if (sentAt == null) continue; // the node cannot say yet: the next scan looks again
        // No time on the node (a block it learned while catching up): it cannot be shown to
        // come after this quote, so it may be an older transfer of the same amount. Kept for the operator.
        if (sentAt === 0) { stray(obs, ref, amount, { unplaced: q.id }); continue; }
        if (sentAt + SKEW_MS < q.createdMs) { stray(obs, ref, amount, { sentBeforeQuote: q.id }); continue; }
      }
      // A transfer sent before the quote expired is on time, whenever this scan saw it.
      const t = now();
      const onTime = (sentAt > 0 ? sentAt : t) <= q.expiresMs;
      const payment = { ref, payer: String(obs.payer ?? ""), amountAtomic: amount, at: t, ...(sentAt > 0 ? { sentAt } : {}) };
      let marked = null;
      db.transact((tx) => {
        const cur = tx.get("quotes", q.id);
        if (tx.has("refs", ref) || !cur || !payable(cur, t)) return;
        tx.put("refs", ref, { quoteId: q.id, at: t });
        marked = tx.update("quotes", q.id, onTime ? { status: "paid", payment }
          : { status: "rejected", outcome: "late_payment", payment, error: LATE_PAYMENT_WORDS, finishedAt: t });
      });
      if (!marked) {
        // Paid meanwhile (a second transfer of the same amount): this one paid nothing.
        if (!db.has("refs", ref)) stray(obs, ref, amount, { quoteId: q.id });
        continue;
      }
      byAmount.set(amount, marked);
      clientScopes.delete(q.id);
      clientBytes.delete(q.id);
      (onTime ? found : late).push(marked);
    }
    if (strays.length) noteStrays(strays);
    // A late payment is owed back at once. Its refund is the sale core's recovery where the rail
    // has one, under the quote's lock, taken here only when nobody holds it: the holder (a paying
    // call waiting on this very scan) refunds it itself right after, and the sweep refunds what is left.
    for (const q of late) {
      log(`${adapter.rail} payment ${q.id}: paid after its quote expired; refunding everything sent`);
      try {
        if (recovery) {
          if (!locks.has(q.id)) await withLock(q.id, () => recovery(q.id, "sweep"));
        } else await sendFor(q.id, { reason: "late_payment", amountAtomic: q.payment.amountAtomic });
      } catch (e) {
        if (e?.code === "STATE_DURABILITY_UNCERTAIN") throw e;
        log(`${adapter.rail} payment ${q.id}: its late-payment refund will retry (${String(e?.message || e).slice(0, 200)})`);
      }
    }
    return found;
  }

  /**
   * After a paying call's scan: its own record, if the scan ended it (a late
   * payment), is refunded by this call, which holds its lock. Nothing else.
   */
  async function settleEnded(id) {
    const q = record(id);
    if (recovery && q && ENDED.has(q.status)) await recovery(id, "pay");
  }

  /** Claim mode: the caller names the payment; the adapter verifies it against the chain (NEAR-style). */
  async function confirmPayment(id, claim) {
    if (adapter.detection !== "claim") throw new Error(`${adapter.rail} is watch-mode; use detectPayments`);
    const q = record(id);
    if (!q) throw new Error(`unknown quote ${id}`);
    if (q.status === "paid") return q;
    if (q.status !== "pending") throw new Error(`quote ${id} is ${q.status}, not pending`);
    if (now() > q.expiresMs) { update(id, { status: "expired" }); throw new Error(`quote ${id} expired`); }
    const verified = await adapter.verifyClaim(q, claim); // the chain supplies payer + amount; the claim only routes the lookup
    const ref = String(verified.ref);
    if (db.has("refs", ref)) throw new Error(`payment ${ref} was already consumed by another quote`);
    if (verified.amountAtomic.toString() !== q.depositAtomic) {
      const err = new Error(`paid amount ${verified.amountAtomic} != quoted deposit ${q.depositAtomic}`);
      err.reason = "wrong_amount";
      throw err;
    }
    const t = now();
    let marked = null;
    db.transact((tx) => {
      if (tx.has("refs", ref)) return;
      const cur = tx.get("quotes", id);
      if (!cur || cur.status !== "pending") return;
      tx.put("refs", ref, { quoteId: id, at: t });
      marked = tx.update("quotes", id, { status: "paid", payment: { ref, payer: verified.payer, amountAtomic: verified.amountAtomic.toString(), at: t } });
    });
    if (!marked) {
      const cur = record(id);
      if (cur?.status === "paid" && cur.payment?.ref === ref) return cur;
      throw new Error(`payment ${ref} was already consumed by another quote`);
    }
    return marked;
  }

  /* ---------------- owed sends ---------------- */

  /**
   * The one send of a quote's sale: journaled (if it is not already), then
   * pushed. A quote that already owes a send gets the same send back, never a
   * second; an amount that differs from the journaled one is refused loudly.
   * Returns { refundId, status: "sent" | "queued" | "none", txHash }.
   */
  async function sendFor(id, { reason, amountAtomic }) {
    if (!REFUND_REASONS.has(reason)) throw new Error(`bad refund reason ${reason}`);
    const amount = BigInt(amountAtomic);
    const q = record(id);
    if (!q) throw new Error(`unknown quote ${id}`);
    const owed = db.get("sends", id);
    if (owed) {
      if (owed.amountAtomic !== amount.toString()) throw new Error(`quote ${id} already owes a send of ${owed.amountAtomic}, not ${amount}; one send per sale`);
    } else {
      if (amount <= 0n) return { refundId: null, status: "none", txHash: null };
      const to = q.payment?.payer;
      adapter.validateAddress(to); // a payer this rail cannot name is never sent to
      db.put("sends", id, journalEntry(id, { reason, to, amountAtomic: amount }));
    }
    return pushSend(id);
  }

  const journalEntry = (id, { reason, to, amountAtomic }) => ({
    quoteId: id, kind: reason, to, amountAtomic: amountAtomic.toString(), idempotencyKey: `${id}:refund`, status: "owed", ref: null, at: now(),
  });

  /** Broadcast a journaled send that has not gone out; one push at a time per quote. */
  function pushSend(id) {
    const entry = db.get("sends", id);
    if (!entry) return Promise.resolve({ refundId: null, status: "none", txHash: null });
    if (entry.status === "sent") return Promise.resolve({ refundId: entry.idempotencyKey, status: "sent", txHash: entry.ref });
    if (sending.has(id)) return sending.get(id);
    const push = (async () => {
      let ref;
      try {
        ref = await adapter.sendBack({ kind: entry.kind, quoteId: id, to: entry.to, amountAtomic: entry.amountAtomic, idempotencyKey: entry.idempotencyKey });
      } catch (e) {
        log(`${adapter.rail} payment ${id}: its ${entry.kind} send of ${adapter.formatAtomic(BigInt(entry.amountAtomic))} will retry (${String(e?.message || e).slice(0, 200)})`);
        return { refundId: entry.idempotencyKey, status: "queued", txHash: null };
      }
      db.update("sends", id, { status: "sent", ref: ref ?? null, sentAt: now() });
      return { refundId: entry.idempotencyKey, status: "sent", txHash: ref ?? null };
    })().finally(() => sending.delete(id));
    sending.set(id, push);
    return push;
  }

  /** Every journaled send that has not gone out, pushed again (a restart, the sweep). */
  async function pushOwed() {
    for (const s of db.values("sends")) if (s.status !== "sent") await pushSend(s.quoteId);
  }

  /* ---------------- deposit terms (tools other than a sale's) ---------------- */

  /**
   * Settle a paid quote after its run. Shared formula (both production
   * gates): charged = min(actual + 20%, deposit) at the locked pair, or
   * min(actual, deposit) when `feeWaived` names why (a paid file could not be collected or a paid
   * step failed). A failed run refunds the whole deposit, or, with `failed` (the charge of
   * src/sale/tool-failure.mjs failedToolCharge), all but the model cost of the steps that ran.
   * `estimated`: actualUsd is our estimate, as the provider reported no price. `priceNote`: which steps are in it at
   * their paid invoice (tool-failure.mjs invoicedCost). The outcome and its send are
   * written together, before the send goes out. Idempotent.
   */
  async function settle(id, { actualUsd, runOk, feeWaived = null, estimated = false, priceNote = null, failed = null }) {
    let q = record(id);
    if (!q) throw new Error(`unknown quote ${id}`);
    if (q.receipt) {
      if (db.get("sends", id)?.status === "owed") await pushSend(id);
      return receiptOf(record(id));
    }
    if (q.status !== "paid" && q.status !== "running") throw new Error(`quote ${id} is ${q.status}, not paid`);

    const pair = { usdNano: BigInt(q.pair.usdNano), atomic: BigInt(q.pair.atomic) };
    const depositAtomic = BigInt(q.depositAtomic);
    const waived = runOk && feeWaived !== null, partial = !runOk && failed !== null;
    let chargedAtomic = 0n, chargedNano = 0n;
    if (runOk || partial) {
      chargedNano = partial ? failed.costNano : parseUsdNano(actualUsd);
      if (runOk && !waived) chargedNano = (chargedNano * MARKUP_NUM) / MARKUP_DEN;
      const depositNano = atomicToUsdNano(depositAtomic, pair);
      if (chargedNano > depositNano) chargedNano = depositNano;
      chargedAtomic = usdNanoToAtomic(chargedNano, pair, ...(partial ? ["ceil"] : []));
      if (chargedAtomic > depositAtomic) chargedAtomic = depositAtomic;
    }
    const changeAtomic = depositAtomic - chargedAtomic;
    const reason = runOk ? "change" : "run_failed";
    const receipt = {
      quoteId: id, rail: q.rail, asset: q.asset, network: q.network,
      legs: {
        callerPayment: { ref: q.payment.ref, from: q.payment.payer, to: q.merchant, amountAtomic: q.depositAtomic, amountDisplay: adapter.formatAtomic(depositAtomic), amountUsd: q.depositUsd },
        modelPayment: { derived: true, rateSource: q.pair.source, pair: q.pair, amountUsd: runOk ? String(actualUsd) : partial ? formatUsdNano(failed.costNano) : "0" },
        refund: changeAtomic > 0n ? { ref: null, to: q.payment.payer, amountAtomic: changeAtomic.toString(), amountDisplay: adapter.formatAtomic(changeAtomic), amountUsd: formatUsdNano(atomicToUsdNano(changeAtomic, pair)), kind: runOk ? "change" : "refund" } : null,
      },
      chargedUsd: formatUsdNano(chargedNano),
      ...(waived && { feeWaived }), ...(runOk && estimated && { billedAs: "estimate" }), ...(runOk && priceNote && { steps: priceNote }),
      ...(partial && { kind: "failed_partial", nodes: failed.nodes, steps: failed.stepsText }),
      markup: waived ? "model cost, no fee" : partial ? "model cost of the steps that ran, no fee" : "model cost + 20%",
    };
    if (changeAtomic > 0n) adapter.validateAddress(q.payment.payer);
    // The outcome and the debt in one write: a restart finds both or neither (then the run is interrupted, refunded whole).
    db.transact((tx) => {
      tx.update("quotes", id, { status: runOk ? "settled" : "failed", outcome: runOk ? "succeeded" : partial ? "failed_partial" : "run_failed", receipt, finishedAt: now(),
        ...(changeAtomic > 0n ? { refundId: `${id}:refund` } : { refundWaived: true }) });
      if (changeAtomic > 0n) tx.put("sends", id, journalEntry(id, { reason, to: q.payment.payer, amountAtomic: changeAtomic }));
    });
    if (changeAtomic > 0n) await pushSend(id);
    return receiptOf(record(id));
  }

  /** A deposit-terms receipt with its send's block once it went out; the same object for the same state. */
  function receiptOf(q) {
    const s = db.get("sends", q.id);
    const ref = s?.status === "sent" ? s.ref : null;
    const cached = receipts.get(q.id);
    if (cached && (cached.legs.refund?.ref ?? null) === (q.receipt.legs.refund ? ref : null)) return cached;
    const r = structuredClone(q.receipt);
    if (r.legs.refund) r.legs.refund.ref = ref;
    receipts.set(q.id, r);
    if (receipts.size > MAX_REMEMBERED) receipts.delete(receipts.keys().next().value);
    return r;
  }

  /* ---------------- recovery ---------------- */

  /** The rail's recovery for one record (the sale core's recover(), src/nanusd/sale.mjs). */
  function setRecovery(fn) { recovery = typeof fn === "function" ? fn : null; }

  /**
   * After a restart, before any call: every record the sale core says needs
   * something (a run cut off is refunded whole, a recorded settlement is
   * finished, a paid quote past its run deadline is refunded, an owed refund
   * is sent), then every journaled send that did not go out.
   */
  async function resume() {
    db.assertDurable();
    const startedAt = now();
    for (const q of db.values("quotes")) {
      if (!recovery) break;
      await withLock(q.id, () => recovery(q.id, "resume", { startedAt }));
    }
    // Payments that arrived while the server was down are matched (or refunded) before any call.
    await detectQuietly();
    await pushOwed();
    prune();
  }

  /** A scan from the sweep or a restart: a node that cannot answer now is asked again next time. */
  async function detectQuietly() {
    if (adapter.detection !== "watch") return;
    try { await detectPayments(); } catch (e) {
      if (e?.code === "STATE_DURABILITY_UNCERTAIN") throw e;
      log(`${adapter.rail}: the payment scan will retry (${String(e?.message || e).slice(0, 200)})`);
    }
  }

  /**
   * About once a minute while the server runs: look for payments first (so a
   * payment is matched while the payer has not called back yet, and nothing
   * this sweep sends moves an unmatched one), expire, refund what may no
   * longer run, finish what an error interrupted, push owed sends, prune.
   * Never runs a workflow. A record with a call in progress is left alone.
   */
  async function sweep() {
    db.assertDurable();
    await detectQuietly();
    expireDue();
    if (recovery) {
      for (const q of db.values("quotes")) {
        if (locks.has(q.id)) continue;
        try { await withLock(q.id, () => recovery(q.id, "sweep")); } catch (e) {
          if (e?.code === "STATE_DURABILITY_UNCERTAIN") throw e;
          log(`${adapter.rail} payment ${q.id}: recovery will retry (${String(e?.message || e).slice(0, 200)})`);
        }
      }
    }
    await pushOwed();
    prune();
  }

  /**
   * Records that can no longer be paid, run or owed anything are dropped
   * LATE_PAYMENT_MS after they ended or expired, with their references. Until
   * then each one holds its amount, so no new quote takes it.
   */
  function prune() {
    const t = now();
    const done = db.values("quotes").filter((q) => {
      const s = db.get("sends", q.id);
      if (s && s.status !== "sent") return false;
      if (q.status === "expired" && !q.payment) return t > q.expiresMs + LATE_PAYMENT_MS;
      if (!ENDED.has(q.status)) return false;
      if (q.payment && !q.refundId && !q.refundWaived && q.status !== "settled") return false;
      return t > (q.finishedAt ?? q.expiresMs) + LATE_PAYMENT_MS;
    });
    const strays = db.entries("strays").filter(([, s]) => t > s.at + LATE_PAYMENT_MS).map(([ref]) => ref);
    if (!done.length && !strays.length) return;
    const ids = new Set(done.map((q) => q.id));
    const refs = db.entries("refs").filter(([, r]) => ids.has(r.quoteId)).map(([ref]) => ref);
    db.transact((tx) => {
      for (const id of ids) { tx.remove("quotes", id); tx.remove("sends", id); }
      for (const ref of refs) tx.remove("refs", ref);
      for (const ref of strays) tx.remove("strays", ref);
    });
    for (const id of ids) { remembered.delete(id); receipts.delete(id); clientScopes.delete(id); clientBytes.delete(id); }
  }

  /* ---------------- admission ---------------- */

  // Quotes are free, so one client could otherwise fill every slot (or every
  // amount at one price). The same caps and shares as the NEAR and Nano rails
  // (src/near/quote-capacity.mjs): a quiet server limits nobody; once a
  // quarter full, each client's share shrinks as it fills. Client scopes are
  // kept in memory only; a restart forgets who holds what, and the
  // server-wide caps still hold.
  const clientRequests = new Map();
  let quoteRequests = 0;
  function heldCounts() {
    const t = now();
    let open = 0, held = 0;
    const byScope = new Map(), bytesByScope = new Map();
    for (const q of db.values("quotes")) {
      if (q.payment || !(q.status === "pending" || (q.status === "expired" && t <= q.expiresMs + LATE_PAYMENT_MS))) continue;
      held++;
      if (q.status === "pending" && t <= q.expiresMs) open++;
      // Its graph's bytes count while the record holds them: open, or expired and still runnable (expireDue).
      const bytes = clientBytes.get(q.id) ?? 0;
      for (const key of clientScopes.get(q.id) ?? []) {
        byScope.set(key, (byScope.get(key) || 0) + 1);
        if (bytes) bytesByScope.set(key, (bytesByScope.get(key) || 0) + bytes);
      }
    }
    return { open, held, byScope, bytesByScope };
  }
  /** The bytes of open quote records one client may hold now (MAX_QUOTE_BYTES_PER_CLIENT). */
  function clientByteRoom() {
    const budget = db.maxBytes * STORE_QUOTE_SHARE, used = db.bytes();
    if (!Number.isFinite(budget) || used * NEAR_QUOTES_BUSY_SHARE < budget) return MAX_QUOTE_BYTES_PER_CLIENT;
    return Math.min(MAX_QUOTE_BYTES_PER_CLIENT, Math.max(MIN_QUOTE_BYTES_PER_CLIENT, Math.floor((budget - used) / NEAR_QUOTES_ROOM_CLIENTS)));
  }
  function quoteRefusal(client) {
    const counted = heldCounts();
    const open = counted.open + quoteRequests, held = counted.held + quoteRequests;
    if (open >= maxOpenQuotes || held >= maxHeldQuotes) return BUSY;
    const scopes = nearQuoteScopes(client);
    if (!scopes.length) return null;
    const byteRoom = clientByteRoom();
    if (scopes.some((s) => (counted.bytesByScope.get(s.key) || 0) >= s.share * byteRoom)) return CLIENT_BYTES;
    if (open * NEAR_QUOTES_BUSY_SHARE < maxOpenQuotes && held * NEAR_QUOTES_BUSY_SHARE < maxHeldQuotes) return null;
    const room = Math.min((maxOpenQuotes - open) / maxOpenQuotes, (maxHeldQuotes - held) / maxHeldQuotes);
    const each = Math.min(maxQuotesPerClient, Math.max(1, Math.floor(room * NEAR_QUOTES_ROOM_CLIENTS)));
    return scopes.some((s) => (counted.byScope.get(s.key) || 0) >= s.share * each) ? CLIENT_AT_LIMIT : null;
  }
  /** A new quote, admitted and counted against the client that asked for it. `quoteIt` returns the answer. */
  async function admit(ctx, quoteIt) {
    const client = typeof ctx?.client === "string" && ctx.client ? ctx.client : null;
    const scopes = nearQuoteScopes(client);
    const scope = scopes.at(-1)?.key ?? null;
    if (scope != null && quoteRequests >= NEAR_QUOTE_REQUESTS_BUSY && (clientRequests.get(scope) || 0) >= MAX_NEAR_QUOTE_REQUESTS_PER_CLIENT) {
      return errResult(REQUESTS_FROM_CLIENT);
    }
    const refused = quoteRefusal(client);
    if (refused) return errResult(refused);
    quoteRequests++;
    if (scope != null) clientRequests.set(scope, (clientRequests.get(scope) || 0) + 1);
    try {
      let result;
      try { result = await quoteIt(); } catch (e) {
        if (e?.code === "TAGS_EXHAUSTED") return errResult(TAGS_BUSY);
        if (e?.code === "STORE_BUSY") { log(`${adapter.rail}: ${e.message}`); return errResult(STORE_BUSY); }
        throw e;
      }
      const id = !result?.isError ? result?.structuredContent?.payment?.paymentId : null;
      if (id && scopes.length && db.has("quotes", id)) {
        clientScopes.set(id, scopes.map((s) => s.key));
        clientBytes.set(id, Buffer.byteLength(JSON.stringify(record(id))));
      }
      return result;
    } finally {
      quoteRequests--;
      if (scope != null) {
        const left = clientRequests.get(scope) - 1;
        if (left > 0) clientRequests.set(scope, left); else clientRequests.delete(scope);
      }
    }
  }

  /* ---------------- selling a registry ---------------- */

  /**
   * Execution reuse: wrap a tool registry so this route sells its tools
   * with the same shape both production gates expose to the rail router
   * ({ listTools, callTool, sells, assets, railOnly }).
   *
   * The money lifecycle around execution is the core's; execution itself
   * is injected: `estimate(name, args)` prices a call in USD (the server
   * wires its pricing machinery), `execute(name, args, ctx, { prepared, record })` runs it and
   * reports the metered cost on the result's `costUsd` sidecar (the
   * convention both gates read). An estimate may return `{ usd, prepared }`
   * instead of the USD string: the quote then keeps `prepared` (something
   * small and JSON-safe that identifies the run it priced) and the paid run
   * gets it as execute's fourth argument, `{ prepared }`. Free tools pass
   * through untouched.
   * A paid call without _payment_id is validated, priced and answered
   * with a quote — never charged. `validate(name, args)` replaces the
   * default validation (the registry's own prepareRunNoodle or prepareCall),
   * for a route whose estimate already checks a call through the registry
   * under its own, tighter limits first. Resuming with _payment_id detects (or,
   * for claim-mode adapters, verifies) the payment, runs the tool
   * exactly once, settles, and replays the stored result thereafter.
   * `failTerms(name)`: the fields a quote sold on "a failed run pays its model cost" keeps
   * (src/sale/tool-failure.mjs), and `failedCharge(record, error)` what such a run is charged, or null
   * for a full refund.
   * `sale` ({ sells(name), quote(name, args, ctx, { callKey: () => key }), pay(record,
   * call) }): the tools it sells are quoted and run by the sale core
   * instead (src/nanusd/sale.mjs); this route finds their payment and holds
   * their lock. `closed` (a text, or null): a paid call without
   * _payment_id gets that text as an error and no quote, while calls that
   * resume a quote still run or refund (a door draining before a rollback).
   */
  function wrapRegistry(registry, {
    freeTools = ["price_noodle", "noodle_guide"],
    railOnly = ["run_noodle", "price_noodle", "noodle_guide"],
    paidTools = null,
    estimate,
    validate = null,
    execute = (name, args, ctx) => registry.callTool({ name, arguments: args }, ctx),
    publicBase = "",
    paidLine = null,
    sale = null,
    closed = null,
    failTerms = () => ({}),
    failedCharge = async () => null,
  } = {}) {
    if (typeof estimate !== "function") throw new TypeError("wrapRegistry needs an estimate(name, args) pricing hook");
    const free = new Set(freeTools);
    const all = registry.listTools().map((t) => t.name);
    const paid = new Set(paidTools ?? all.filter((n) => !free.has(n)));
    const offered = new Set([...paid, ...free]);
    const line = paidLine ?? `paid in ${adapter.asset} on the ${adapter.network} network: a deposit is held up front, you are charged the actual model cost + 20% service fee, and the rest is refunded automatically in ${adapter.asset}`;
    const quoteResult = (q) => ({
      content: [{ type: "text", text:
        `PAYMENT REQUIRED — send exactly ${adapter.formatAtomic(BigInt(q.depositAtomic))} (about $${q.depositUsd}) to ${q.merchant} on the ${q.network} network, then call the same tool again with the same arguments plus "_payment_id": "${q.id}". ` +
        `The deposit caps the charge: you pay the actual model cost + 20%, and the rest returns to the paying account in ${q.asset}. ${LOST_FILE_TERMS}${q.failTerms === FAIL_TERMS ? ` ${TOOL_FAILURE_TERMS}` : " If the run fails, the whole deposit is refunded."}` +
        `${adapter.straySendWords ? ` ${adapter.straySendWords}` : ""} Quote expires ${q.expiresAt}.` }],
      structuredContent: { payment: paymentBlock(q, publicBase) },
    });

    function listTools() {
      return registry.listTools()
        .filter((t) => offered.has(t.name))
        .map((t) => {
          if (!paid.has(t.name)) return t;
          return {
            ...t,
            description: sale?.sells(t.name) && sale.toolLine ? `${t.description} (${sale.toolLine})` : `${t.description} (${line})`,
            inputSchema: {
              ...t.inputSchema,
              properties: {
                ...(t.inputSchema.properties || {}),
                _payment_id: { type: "string", description: `The paymentId from this tool's ${adapter.asset} quote. After paying the exact quoted amount, repeat the original arguments plus this id.` },
                ...Object.fromEntries((adapter.claimFields || []).map((f) => [f.name, f.schema])),
              },
            },
          };
        });
    }

    async function callTool(params, ctx = null) {
      if (params == null || typeof params !== "object" || Array.isArray(params)) return registry.callTool(params, ctx);
      const name = params.name;
      if (free.has(name) && !paid.has(name)) return registry.callTool(params, ctx);
      if (!paid.has(name)) throw new Error(`unknown tool "${name}" — available: ${[...offered].join(", ")}`);
      const rawArgs = params.arguments == null ? {} : params.arguments;
      if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) throw new Error("tools/call arguments must be an object");
      const { _payment_id, _pay_with, ...claimArgs } = rawArgs;
      const args = Object.fromEntries(Object.entries(claimArgs).filter(([k]) => !(adapter.claimFields || []).some((f) => f.name === k)));
      const sold = Boolean(sale?.sells(name));

      if (_payment_id == null) {
        if (closed) return { content: [{ type: "text", text: closed }], isError: true };
        // The call key reads every argument, so it is taken only after the sale has
        // prepared the call: a quote refused for its size is refused unread.
        if (sold) return admit(ctx, () => sale.quote(name, args, ctx, { callKey: () => callKeyFor(name, args) }));
        // Validate through the same registry entry point that executes the request.
        if (typeof validate === "function") await validate(name, args);
        else if (name === "run_noodle" && typeof registry.prepareRunNoodle === "function") {
          await registry.prepareRunNoodle(args, { allowShortLinks: false });
        } else if (typeof registry.prepareCall === "function") {
          await registry.prepareCall({ name, arguments: args });
        }
        return admit(ctx, async () => {
          const estimated = await estimate(name, args);
          const prepared = estimated && typeof estimated === "object";
          const q = await issueQuote({ tool: name, usdEstimate: prepared ? estimated.usd : estimated, callKey: callKeyFor(name, args),
            fields: { ...failTerms(name), ...(prepared && estimated.prepared != null && { prepared: estimated.prepared }) } });
          return quoteResult(q);
        });
      }
      const paymentId = String(_payment_id);
      return withLock(paymentId, async () => {
        let q = record(paymentId);
        if (!q) throw new Error(`unknown payment id "${paymentId}" — call without _payment_id for a fresh quote`);
        // The deposit was priced for one call. Running another tool, or other
        // arguments (a costlier graph), under it would let a cheap quote pay
        // for an expensive run, so the resume must repeat the quoted call.
        if (q.tool !== name || (q.callKey && q.callKey !== callKeyFor(name, args))) {
          throw new Error(`payment id "${paymentId}" was quoted for a different call. Repeat the exact tool and arguments you were quoted for, plus "_payment_id". Nothing was run or charged for this call.`);
        }
        if (remembered.has(paymentId)) return remembered.get(paymentId); // replay: never runs or charges again
        if (q.sale && sale) return sale.pay(q, { registry, name, args, ctx });
        if (!KNOWN.has(q.status)) return errResult(HELD_WORDS(paymentId, q.status));
        if (ENDED.has(q.status)) {
          await settleEnded(paymentId);
          return storedAnswer(record(paymentId));
        }
        if (q.status === "pending" || q.status === "expired") {
          if (adapter.detection === "watch") await detectPayments();
          else await confirmPayment(paymentId, adapter.claimFromArgs ? adapter.claimFromArgs(claimArgs) : claimArgs);
          q = record(paymentId);
        }
        if (ENDED.has(q.status)) {
          // Ended by that scan (paid after its quote expired): this call holds the lock, so it refunds it.
          await settleEnded(paymentId);
          return storedAnswer(record(paymentId));
        }
        if (q.status !== "paid") {
          return { content: [{ type: "text", text: `Payment for ${paymentId} has not been detected yet (status: ${q.status}). Pay the exact quoted amount, wait for it to confirm, then call again with the same _payment_id.` }],
            structuredContent: { payment: paymentBlock(q, publicBase) } };
        }
        // Past its run deadline a paid quote never runs: everything paid comes back.
        if (recovery && now() > q.runBy) {
          await recovery(paymentId, "pay");
          return storedAnswer(record(paymentId));
        }
        // Durable before any model is called: a restart refunds this run whole, never runs it again.
        q = update(paymentId, { status: "running", startedAt: now() });
        let result, runError = null;
        try { result = await execute(name, args, ctx, { prepared: q.prepared ?? null, record: q }); } catch (e) { runError = e; }
        const charge = runError && q.failTerms === FAIL_TERMS ? await failedCharge(q, runError) : null;
        if (charge) {
          const receipt = await settle(paymentId, { runOk: false, failed: charge });
          return remember(paymentId, { content: [{ type: "text", text: charge.head }, ...charge.content,
            ...[charge.details, charge.stepsText, partialReceipt(record(paymentId))].map((text) => ({ type: "text", text }))],
            structuredContent: { receipt }, isError: true });
        }
        if (runError) {
          const receipt = await settle(paymentId, { actualUsd: "0", runOk: false });
          return remember(paymentId, { content: [{ type: "text", text: `The run failed (${String(runError.message || runError)}). Your deposit of ${adapter.formatAtomic(BigInt(q.depositAtomic))} was refunded in full to ${q.payment.payer} in ${q.asset}.` }],
            structuredContent: { receipt }, isError: true });
        }
        const { fileLost, stepLost, priceNote = null, ...said } = result && typeof result === "object" ? result : {};
        const reportedUsd = result?.costUsd ?? result?.structuredContent?.costUsd ?? null;
        const actualUsd = reportedUsd ?? q.estimateUsd;
        const receipt = await settle(paymentId, { actualUsd: String(actualUsd), runOk: true, feeWaived: waivedReason(result), estimated: reportedUsd === null, priceNote });
        const answer = result && typeof result === "object" ? said : { content: [{ type: "text", text: String(result ?? "") }] };
        return remember(paymentId, {
          ...answer,
          ...(chargeLines(receipt).length && { content: [...(answer.content || []), ...chargeLines(receipt)] }),
          structuredContent: { ...(result?.structuredContent || {}), receipt },
        });
      });
    }

    /** The receipt line of a failed run that was charged its model cost. */
    function partialReceipt(q) {
      const r = receiptOf(q), back = r.legs.refund, charged = BigInt(q.depositAtomic) - BigInt(back?.amountAtomic ?? 0);
      return `Receipt: you sent ${r.legs.callerPayment.amountDisplay}. Charged ${adapter.formatAtomic(charged)}: the model cost of the steps that ran, $${r.chargedUsd}, with no service fee. ` +
        (back ? `${back.amountDisplay} ${back.ref ? "was" : "is being"} returned to ${back.to}${back.ref ? ` (block ${back.ref})` : ""}.` : "Nothing was left to return.");
    }

    /** A deposit-terms record's outcome, from the store (after a restart, or a recovery's refund). */
    function storedAnswer(q) {
      const paidText = q.payment ? adapter.formatAtomic(BigInt(q.payment.amountAtomic)) : null;
      if (q.status === "settled") {
        return { content: [{ type: "text", text: "This call finished and its payment was settled. Its result was not retained across a server restart, and this payment will not run it again. Request a new quote to run it again." },
          ...chargeLines(q.receipt)],
          structuredContent: { receipt: receiptOf(q) } };
      }
      if (q.receipt?.kind === "failed_partial") {
        return { content: [{ type: "text", text: `This run failed after some steps ran. What it returned was not retained across a server restart, and the run is not repeated.\n\n${q.receipt.steps}\n\n${partialReceipt(q)}` }],
          structuredContent: { receipt: receiptOf(q) }, isError: true };
      }
      const sent = db.get("sends", q.id);
      const back = !paidText ? "Nothing was paid." : sent
        ? `Your payment of ${paidText} was refunded in full to ${sent.to} in ${q.asset}${sent.status === "sent" && sent.ref ? ` (block ${sent.ref})` : " (being sent)"}.`
        : `Your payment of ${paidText} is owed back in full to ${q.payment.payer} in ${q.asset}.`;
      const why = q.error ?? (q.outcome === "run_failed" ? "The run failed." : `This payment ended ${q.outcome ?? q.status}.`);
      return { content: [{ type: "text", text: `${why} ${back}` }], ...(q.receipt ? { structuredContent: { receipt: receiptOf(q) } } : {}), isError: true };
    }

    return { listTools, callTool, sells: (n) => paid.has(n), assets: new Set(adapter.assets), railOnly: new Set(railOnly) };
  }

  return {
    rail: adapter.rail, assets: adapter.assets, idPrefix: adapter.idPrefix, adapter,
    issueQuote, detectPayments, confirmPayment, settle, wrapRegistry,
    sendFor, pushOwed, setRecovery, resume, sweep, prune, withLock, remember, paymentBlock, settleEnded,
    remembered: (id) => remembered.get(id) ?? null,
    update, record,
    quote: (id) => record(id),
    send: (id) => db.get("sends", String(id)),
    journal: () => db.values("sends"),
    strays: () => db.values("strays"),
    store: db,
    persistenceStatus: () => db.persistenceStatus(),
  };
}
