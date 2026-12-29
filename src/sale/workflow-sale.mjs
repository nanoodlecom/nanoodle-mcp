// WorkflowSale: one paid run of a custom workflow, the same on every rail.
//
// A rail (the NEAR/USDC gate today) finds the payment, verifies it, records
// it and holds a lock per payment id. Everything after that is a sale, and a
// sale is the same whatever paid for it: check the call against what was
// quoted, run the priced graph once, settle at the quoted terms, send the
// change, and say what happened. This module owns that order. It holds no
// store and never moves money itself: each rail gives it a RailPort over its
// own durable record, and the port does the writing and the sending.
//
// The order is the guarantee, so it lives in one place:
//   - "running" is durable before any model is called, so a restart never
//     runs a paid workflow twice (it refunds it instead);
//   - the outcome (a settlement, or a failure) is durable before any money
//     is sent, so a restart finishes the send instead of deciding again;
//   - each sale sends its money back once, through port.send, which the rail
//     journals before it broadcasts.
//
// An exact-1 run that fails after billable steps ran (design D3) is settled
// "failed_partial" in three writes: (1) its settlement, while the record is
// still running; (2) the refund of the rest, reason run_failed; (3) the final
// status failed / failed_partial with the refund reference. A restart or a
// retry after write 1 finishes writes 2 and 3 from the record alone
// (recover() "finish"); a crash before write 1 leaves a running record with
// no settlement, which a restart refunds in full (interrupted).
//
// RailPort (one per paid sale, over the rail's record; see near-gate.mjs
// salePort for the NEAR one):
//   read(record)            the record in the sale's names (see saleView there);
//                           `deliver` "sinks" keeps a failed run's other steps'
//                           outputs private (a workflow whose recipe is not the
//                           caller's: creator-hosted, or an operator's saved
//                           tool), else "all". A failed exact-1 run is charged
//                           its steps' model cost either way, also when it
//                           returned nothing (`refundIfNoOutput`: a "sinks"
//                           quote from before 0.11, sold on a full refund then)
//   persist(patch)          durable before it returns; returns the UPDATED
//                           record. run() reads the record it returns (the
//                           failure words depend on whether "running" was
//                           written), so on every write each field of the
//                           patch must read back from it as written (status
//                           and outcome through read()); a port that returns
//                           anything else is refused (persisted below).
//   persistsAsync           optional, true: a rail whose store writes
//                           asynchronously (the Nano gate rewrites its state
//                           file). Its persist returns a promise of the
//                           updated record, durable when it resolves; the sale
//                           waits for it before anything else, and holds what
//                           it resolves to to the same contract. Any other
//                           port's promise is refused, never waited for.
//   fund.debited()          optional, wallet mode: the provider invoices the
//                           run drew so far, read inside its funding scope
//                           (exact-1's meter: a step with none was not billed)
//   ready()                 optional: throws when the rail cannot return money
//                           right now; the sale then answers retryable(e) and
//                           leaves the record paid
//   retryable(e)            that answer
//   fund.overBudget()       optional, wallet mode: the provider invoices the run's
//                           budget refused because they would have passed it,
//                           read inside its funding scope (the run stopped at
//                           its quote's limit)
//   fund.rateMoved()        optional, wallet mode: of those, the invoices whose
//                           dollar figure fitted the budget and whose XNO did
//                           not (the rate fell after the quote). A stop made of
//                           these alone is the rate's, not the estimate's: its
//                           words say so and its record is marked rateMoved
//   fund                    optional { checkEstimate, budget(record, repricedUsd),
//                           run(budget, fn) }: a run paid from an operator wallet
//   storeText(parts)        a durable copy of a text result (or of a failed run's
//                           partial text), or throws
//   send({ reason, amountAtomic })  the refund; returns the rail's refund
//                           result ({ refundId, status, txHash })
//   refundFields(refund)    the record fields that reference that refund
//   settlementFields(s, { res, body, resultRef, partial })  the record fields
//                           for a settlement (the core's settlement is never
//                           stored as it is); s.feeWaived, when set, is kept
//                           with it, so the receipt can say why there is no
//                           fee; for s.kind "failed_partial",
//                           `partial` is { count, resultRef, outputs }: how many
//                           steps' outputs were delivered, where their text is,
//                           and (deliver "sinks") the ids of the outputs delivered.
//                           read() gives settlement { refundAtomic, kind } back
//   progress                { workflow(state), finished() -> fields, clear() }
//   remember(body)          what a replay in this process answers with
//   payout(record)          optional: the creator payout, after the settlement
//                           is durable
//   pending(record, e)      the answer while a recorded settlement waits for
//                           its last steps (worded by the settlement's kind)
//   settled(record, refund, body)  the answer once it is settled (or, for a
//                           failed_partial settlement, failed: what the
//                           steps produced and the receipt)
//   answer(record)          the stored outcome (a replay)
//   note(text)              an operator log line about this sale
//
// A free --serve listener sells nothing, but its callers' run_noodle goes
// through the same prepare and run with UNPAID_PORT (rail "none", below): the
// same check and binding as a paid graph's, no record, no money, and a failed
// run gives back its finished outputs (src/sale/salvage.mjs). stdio does not
// come here: its user is the operator, so local files and short links stay,
// and it takes only the salvage.
//
// Persisted status and outcome names are the NEAR ledger's (pending, paid,
// running, settled, failed, rejected, expired; succeeded, run_failed,
// failed_partial, interrupted, abandoned, ...). A rail with other names maps
// them in persist.

import { isDeepStrictEqual } from "node:util";
import { NODE_TYPES } from "nanoodle";
// Nothing this module loads statically reaches nanocurrency (GPL-3.0): a free listener runs its
// callers' workflows through it, and a run paid by the operator's own API key must never load that
// code (tests/gpl-boundary.test.mjs). The call digest is its own module for that; a paid sale's
// author address is checked with the Nano wallet's rule, loaded when a paid call is prepared.
import { hashArgs } from "../args-hash.mjs";
import { parseUsdNano } from "../usd.mjs";
import {
  DEFAULT_LIMITS, GraphArgsError, GraphRefusedError, readGraphArgs, assertGraphSafe, priceGraph, refusalsForQuote,
  exactUsd, MODEL_ID_FIELDS, pricedLines, bindPaidGraph, limitRefusals,
} from "../custom-workflow.mjs";
import { providerPaymentFailure, stagingRefusals } from "../tools.mjs";
import { withHostedRun } from "../hosted-run.mjs";
import { assertMakerHost } from "../maker-host.mjs";
import { canRenderFree } from "../free-media.mjs";
import { salvageOutputs, timedOut, release, unpaidFailure, withUnpaidSalvage } from "./salvage.mjs";
import {
  TERMS, legacyCapAtomic, legacyQuoteMoney, settleLegacy, saleEstimate, exactRefusals, capNanoOf, usdOfNano, compactItems,
  priceRose, settleExact, nanoOfAtomic, atomicOfNano,
} from "./terms.mjs";
import { meterRun, callsPerStep, BASIS } from "./meter.mjs";
import { createSpendMeter, reportedNano } from "../provider-costs.mjs";
import {
  runFailedWords, runningWords, CHECK_REFUSED, INTERRUPTED, abandonedWords, partialFailedWords, limitWords, limitRefundWords, stepLabel,
  withCause, rateMovedDetails,
} from "./words.mjs";
import { urlOrigins } from "../redact.mjs";

export { TERMS };

/**
 * Why the sale refused to run a paid call, or could not keep its result: the
 * same on every rail. `code` is one of CHECK_REFUSED's keys (src/sale/words.mjs),
 * which the failure's first line is chosen by; `message` is that entry's words.
 * A refusal never leaves run(): it becomes the refund of everything paid.
 */
export class SaleError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SaleError";
    this.code = code;
  }
}

/**
 * A refusal list as an agent-readable tool error (never a JSON-RPC error: the
 * call was well-formed). Every rail answers a GraphRefusedError from prepare()
 * with it.
 */
export function refusedResult(refusals) {
  const lines = [
    `This workflow cannot run on this server as written: ${refusals.length} problem${refusals.length === 1 ? "" : "s"}. Nothing was quoted or charged.`,
    ...refusals.map((r) => `- ${r.message}`),
    "",
    "Fix the graph and check it for free with price_noodle; noodle_guide lists the allowed node types and priced models.",
  ];
  return { content: [{ type: "text", text: lines.join("\n") }], structuredContent: { refusals: refusals.map((r) => ({ ...r })) }, isError: true };
}

/** Every sale runs through run_noodle with the bound graph, saved tools too. */
export const RUN_NOODLE = "run_noodle";

/**
 * The no-payment port (design 2.4, rail "none"; stage S10): what a free --serve
 * listener passes to run() for a caller's run_noodle. It has no record and
 * moves no money: run() checks and binds the call (prepare `unpaid`), runs the
 * bound graph, and gives back every finished step's output when it fails
 * (`deliver` "all": the graph is the caller's own). Pass it as it is; run()
 * knows it by identity.
 */
export const UNPAID_PORT = Object.freeze({ rail: "none", pricing: "free", deliver: "all" });

/**
 * A free --serve listener's tools/call handler (stage S10; bin/nanoodle-mcp.mjs).
 * A caller's run_noodle goes through the sale core with UNPAID_PORT: the check
 * this listener has always applied, binding, no quote, no settlement, nothing
 * written, and a failed run returns its finished outputs. Saved tools,
 * price_noodle and noodle_guide stay on the registry's own path, unchanged but
 * for the salvage (a saved tool returns only its final outputs). Neither answer
 * carries the side-cars a paid rail settles from.
 * @param {object} registry  loadTools() for an HTTP listener (`remote`)
 */
export function unpaidCallTool(registry) {
  const sale = createWorkflowSale({
    // A free listener's sale is run_noodle only; it never prices a saved tool.
    catalogsFor: async () => { throw new TypeError("a free listener prices no saved tool"); },
  });
  const registryCall = withUnpaidSalvage((params, ctx) => registry.callTool(params, ctx).then(({ costUsd, costExact, textOutput, ...r }) => r));
  return (params, ctx) => (params != null && typeof params === "object" && !Array.isArray(params) && params.name === RUN_NOODLE
    ? sale.run(null, { registry, name: RUN_NOODLE, args: params.arguments }, UNPAID_PORT, ctx)
    : registryCall(params, ctx));
}

/** A paid server decodes share links offline; it never follows one to another server. */
export const refuseLinkFetch = async () => {
  throw new Error("this server does not follow links; pass the full share link with its #g=, #j= or #a= fragment, or the graph itself");
};

/**
 * True when a freshly priced USD figure is above the figure a quote stored
 * (both as exactUsd text, compared in nano-USD), or either is unusable.
 */
export function aboveQuoted(fresh, quoted) {
  if (!Number.isFinite(fresh) || fresh < 0) return true;
  try { return parseUsdNano(exactUsd(fresh)) > parseUsdNano(quoted); } catch { return true; }
}

/** A field name binding may write: plain names only, never a prototype key. */
const BOUND_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const blankField = (v) => v == null || String(v).trim() === "";
/** A value binding wrote that a quote may keep: a number or a short string. */
const keepable = (v) => (typeof v === "number" && Number.isFinite(v)) || (typeof v === "string" && v.length <= 32);
/** What a field held before binding, without keeping it: null when blank, else its SHA-256. */
const heldMark = (k, v) => (blankField(v) ? null : hashArgs(k, v));
const own = (o, k) => (o && typeof o === "object" && Object.hasOwn(o, k) ? o[k] : undefined);

/**
 * Every field binding changed (see bindPaidGraph), with the catalog as it was
 * at quote time: a model's default output limit, duration or resolution
 * written into a blank field, a duration clamped into the model's range, a
 * number normalised. As [node index, { field: value written }] entries, plus
 * { field: SHA-256 of what it held } for fields that were not blank. Numbers
 * and short strings from binding only: the quote never keeps the caller's text.
 * A model id is left out: binding only trims it, which the caller's own value
 * gives again at pay time whatever the catalog says, so keeping it would only
 * make every ledger write longer. Exported for tests.
 */
export function catalogDefaultsOf(graph, boundGraph) {
  const out = [];
  boundGraph.nodes.forEach((n, i) => {
    const given = graph.nodes[i]?.fields, set = {}, held = {};
    const modelIds = n && Object.hasOwn(MODEL_ID_FIELDS, n.type) ? MODEL_ID_FIELDS[n.type] : [];
    for (const [k, v] of Object.entries(n?.fields || {})) {
      if (!BOUND_FIELD.test(k) || !keepable(v) || Object.is(own(given, k), v) || modelIds.includes(k)) continue;
      set[k] = v;
      const mark = heldMark(k, own(given, k));
      if (mark) held[k] = mark;
    }
    if (Object.keys(set).length) out.push(Object.keys(held).length ? [i, set, held] : [i, set]);
  });
  return out;
}

/**
 * The graph with what a quote's binding wrote put back: each recorded field
 * that still holds what it held at quote time (blank, or the same value) gets
 * the value binding wrote then. So binding it again gives the graph the quote
 * priced even if the catalog's defaults or ranges changed since. A field that
 * holds anything else is left alone: a graph that differs from the quoted one
 * stays different, and is refused. Exported for tests.
 */
export function withCatalogDefaults(graph, defaults) {
  if (!Array.isArray(defaults) || !defaults.length) return graph;
  const g = structuredClone(graph);
  for (const entry of defaults) {
    const [i, set, held = {}] = Array.isArray(entry) ? entry : [];
    const n = Number.isSafeInteger(i) ? g.nodes[i] : null;
    if (!n || typeof n !== "object" || !set || typeof set !== "object" || !held || typeof held !== "object") continue;
    const f = n.fields = { ...(n.fields || {}) };
    for (const [k, v] of Object.entries(set)) {
      if (BOUND_FIELD.test(k) && keepable(v) && heldMark(k, own(f, k)) === (own(held, k) ?? null)) f[k] = v;
    }
  }
  return g;
}

/** Side-car fields of a tool result: for settlement, never for the caller. */
const SIDE_CARS = ["costUsd", "costExact", "providerUsd", "providerExact", "billedUsd", "textOutput"];

function strip(res) {
  const out = { ...res };
  for (const k of SIDE_CARS) delete out[k];
  return out;
}

/** Outcomes whose refund is the whole amount paid, under their own reason. */
const OWED_REASONS = new Set(["wrong_amount", "late_payment", "interrupted", "duplicate_payment", "unmatched_payment", "abandoned"]);

/** A paid quote whose bound call did not come before its run deadline. */
export const pastRunDeadline = (view, at) => view.status === "paid" && !view.stray && at > view.runBy;

/** Ended without a result and paid, but no refund recorded (or waived). */
const owesRefund = (view) => (view.status === "failed" || view.status === "rejected") && view.paidAtomic && !view.refundId && !view.refundWaived;

const RECOVER_CALLERS = new Set(["resume", "sweep", "pay"]);

/**
 * What a sale's record still needs, from the record alone. Pure. `view` is
 * port.read(record); `now` the time; `startedAt` when a resume began (an
 * unpaid quote counts as expired from then). The rail carries the action out
 * under its lock, through the same port. Kinds:
 *   finish       a recorded settlement whose last steps did not happen (all callers):
 *                a success sends the change and ends settled / succeeded; a
 *                failed_partial one sends the rest back (run_failed) and ends
 *                failed / failed_partial, never succeeded (complete)
 *   interrupted  a run a restart cut off: never run again, refund what was paid (resume)
 *   busy         a run in progress in this process (pay: "still being processed")
 *   owe_refund   failed or rejected and paid, with no refund recorded (resume, sweep);
 *                the amount is the settlement's refund when it has one, else what was paid
 *   abandon      paid, not started by its run deadline (all callers)
 *   expire       unpaid past its expiry (resume)
 *   payout       settled: make sure its creator payout is queued (resume)
 *   none
 * A paying call answers a finished record (failed, rejected, settled) with
 * its stored outcome before asking, so "owe_refund" is never its answer.
 */
export function recover(view, { caller, now, startedAt = now } = {}) {
  if (!RECOVER_CALLERS.has(caller)) throw new TypeError("recover() needs caller resume, sweep or pay");
  if (view.status === "running") {
    if (view.settlement) return { kind: "finish" };
    if (caller === "resume") return { kind: "interrupted", reason: "interrupted" };
    return { kind: caller === "pay" ? "busy" : "none" };
  }
  if (owesRefund(view)) {
    return caller === "pay" ? { kind: "none" } : { kind: "owe_refund", reason: OWED_REASONS.has(view.outcome) ? view.outcome : "run_failed" };
  }
  if (pastRunDeadline(view, now)) return { kind: "abandon", reason: "abandoned" };
  if (caller === "resume" && view.status === "pending" && startedAt > view.expiresAt) return { kind: "expire" };
  if (caller === "resume" && view.status === "settled") return { kind: "payout" };
  return { kind: "none" };
}

/** Status and outcome are names a rail may store in its own words; read() gives them back in the sale's. */
const NAMED_FIELDS = new Set(["status", "outcome"]);

/** Two field values that read back alike once stored: undefined and key order do not count. */
function readsBack(stored, written) {
  try {
    return isDeepStrictEqual(JSON.parse(JSON.stringify(stored) ?? "null"), JSON.parse(JSON.stringify(written) ?? "null"));
  } catch {
    return isDeepStrictEqual(stored, written);
  }
}

/**
 * port.persist, held to its contract on every write, not only those that set
 * a status: the record it returns is the updated one. Every field of the
 * patch reads back as written (status and outcome through read(), in the
 * sale's names), and a promise is not a record. A port that returned the
 * record from before a write would have the sale answer, refund or settle
 * from it without the field it just wrote (the refund reference, the
 * settlement), so it is refused loudly instead.
 */
function persisted(port, patch) {
  const updated = port.persist(patch);
  // An asynchronous store (port.persistsAsync) is waited for, then held to the same contract.
  if (port.persistsAsync === true && updated && typeof updated.then === "function") {
    return updated.then((u) => checkedRecord(port, patch, u));
  }
  return checkedRecord(port, patch, updated);
}

function checkedRecord(port, patch, updated) {
  const stale = !updated || typeof updated !== "object" || typeof updated.then === "function"
    || Object.entries(patch).some(([k, v]) => (NAMED_FIELDS.has(k) ? v !== undefined && port.read(updated)[k] !== v : !readsBack(updated[k], v)));
  if (stale) throw new TypeError("port.persist must return the updated record");
  return updated;
}

/** The Nano wallet module (its author-address rule), loaded by the first paid call prepared; never by a free listener. */
let walletModule = null;

/** A whole positive number of a record's integer string, or null. */
const positiveInt = (v) => (typeof v === "string" && /^[1-9][0-9]{0,59}$/.test(v) ? BigInt(v) : null);

/**
 * True when an exact-1 record carries everything its sale is settled from: the
 * cap in USD and in the asset, E, the priced lines and the locked pair. A
 * record that lacks any of it (a hand edit, a damaged write, another release's
 * fields) is never run: everything paid comes back (QUOTE_UNREADABLE).
 */
function exactReadable(view) {
  const big = (v) => typeof v === "bigint" && v > 0n;
  if (!(big(view.capNano) && big(view.estimateNano) && big(view.capAtomic) && Array.isArray(view.lines) && view.lines.length > 0
    && positiveInt(view.pair?.usdNano) != null && positiveInt(view.pair?.atomic) != null)) return false;
  // The figures agree with each other as quote() wrote them (terms.mjs exactQuoteMoney): the cap is
  // E + 20%, and the cap in the asset is never above that cap at the locked pair. A cap in the
  // asset raised by hand could otherwise charge more than the quote's most.
  return view.capNano === capNanoOf(view.estimateNano) && view.capAtomic <= atomicOfNano(view.capNano, view.pair);
}

/**
 * An exact-1 success, settled from the meter (src/sale/meter.mjs): each step
 * is charged its evidence, the rest their line, and the total M is charged
 * at cost + 20%, never above the cap. A registry that kept no run record (an
 * older one) cannot be metered, nor can a record the meter cannot read: the
 * run is then charged its reported total when that is exact, and otherwise
 * the whole estimate, both still capped, and the operator is told. A run that
 * finished is always settled, so it never waits for a restart to be refunded.
 * `res.fileLost` (tools.mjs emitResult): a paid file could not be collected; or
 * a step the run went on without was charged though it failed: no fee is
 * charged (terms.mjs FEE_WAIVED, FEE_WAIVED_STEP).
 */
function settleMetered(view, prepared, res, { debited = null, requestsSent = null, note = null } = {}) {
  const rr = res.runResult;
  let meter = null;
  if (rr) {
    try {
      meter = meterRun({
        runResult: rr, quoted: view.lines, fresh: prepared.lines, debited, requestsSent,
        calls: callsPerStep(prepared.pricing.requestLimits), graph: prepared.run.arguments.graph,
      });
    } catch (e) {
      note?.(`its run record could not be metered (${String(e?.message || e).slice(0, 160)}); charged as an unmetered run`);
    }
  }
  // M is the provider's own figure only when no step was charged its line and no estimate stood in for the run.
  let exact = true;
  if (!meter) {
    const reported = res.costExact !== false ? reportedNano(res.costUsd) : null;
    meter = { meteredNano: reported ?? view.estimateNano, nodes: [], limitHit: null };
    exact = reported != null;
  } else exact = !meter.nodes.some((n) => n.basis === BASIS.bound);
  const s = settleExact({
    kind: "success", fileLost: res.fileLost === true, stepLost: res.stepLost === true || meter.nodes.some((n) => n.code && n.usdNano > 0n), paidAtomic: view.paidAtomic, capAtomic: view.capAtomic, meteredNano: meter.meteredNano,
    pair: view.pair, minRefundAtomic: view.minRefundAtomic, author: view.author, xnoUsd: view.xnoUsd,
  });
  return { ...s, nodes: meter.nodes, estimateNano: view.estimateNano, overrun: meter.meteredNano > view.estimateNano, exact,
    reportedUsd: typeof res.costUsd === "number" && Number.isFinite(res.costUsd) ? res.costUsd : null };
}

/** A step of the run's graph as these sentences name it: the name the run's progress view gives it (workflow-progress.mjs). */
export function stepOf(graph, nodeId) {
  const id = String(nodeId);
  const n = (Array.isArray(graph?.nodes) ? graph.nodes : []).find((x) => x && String(x.id) === id);
  return { nodeId: id, type: n?.type ?? null, name: n ? n.name || n.fields?.name || null : null };
}

/** The error a run failed with: the first that is not another step's failure passed downstream; null when none. */
function rootErrorOf(runResult) {
  const errs = Array.isArray(runResult?.errors) ? runResult.errors.filter(Boolean) : [];
  return errs.find((x) => !/^upstream failed: /.test(x.message || "")) ?? errs[0] ?? null;
}

/** The step a run failed at (rootErrorOf). */
export function failedStepOf(runResult) {
  const root = rootErrorOf(runResult);
  return root && root.nodeId != null ? String(root.nodeId) : null;
}

/**
 * The HTTP status a provider answered a step with, from the engine's error: kept on it when the step
 * paid an invoice, else at the start of its message ("<status>: ", code "http"); null when neither.
 */
function httpStatusOf(err) {
  const status = Number.isSafeInteger(err?.status) ? err.status
    : err?.code === "http" ? Number(/^([0-9]{3}): /.exec(String(err.message ?? ""))?.[1]) : NaN;
  return status >= 400 && status <= 599 ? status : null;
}

/**
 * Details of a failed run of a workflow whose recipe is not the caller's (deliver "sinks"): the step
 * it failed at and the provider's HTTP status, never the error's own text. A provider's error can
 * quote the request it refused (some content-policy errors do), and with it the creator's hidden
 * prompt or a private step's output. What stopped the run from this side is said as such, since its
 * words are this server's own: this server's time limit (`timedOut`), or the quote's limit
 * (`limitStep`, the label of the step it stopped before, which was never sent; "" when none is named;
 * the meter's limitHit when it ran, else a root error the spend meter or the run's budget refused).
 */
const LIMIT_STOP_CODES = new Set(["SPEND_LIMIT_REACHED", "FUNDING_OVER_BUDGET"]);
export function privateDetails(runResult, graph, { timedOut = false, limitStep = null } = {}) {
  const root = rootErrorOf(runResult);
  const step = root?.nodeId != null ? stepLabel(stepOf(graph, root.nodeId)) : null;
  const status = httpStatusOf(root);
  const PRIVATE = "This workflow's steps stay private, so the error's own text is not shown.";
  const limited = limitStep ?? (LIMIT_STOP_CODES.has(root?.code) ? step ?? "" : null);
  if (limited != null) return `stopped ${limited ? `before ${limited} ` : ""}at this quote's limit. ${PRIVATE}`;
  if (timedOut) return `stopped at this server's time limit${step ? ` while ${step} was running` : ""}. ${PRIVATE}`;
  return `run failed${step ? ` at ${step}` : ""}${status ? ` (HTTP ${status})` : ""}. ${PRIVATE}`;
}

/**
 * Whether a finished output holds a model step's work: it is a model step that finished, or one fed,
 * through any path, by one. Only for a quote from before 0.11 (view.refundIfNoOutput): a fixed text or
 * the caller's own input passed through never counted there as something the run returned.
 */
function fedByModel(graph, runResult, sinkId) {
  const types = new Map((graph?.nodes ?? []).filter(Boolean).map((n) => [String(n.id), n.type]));
  const done = (id) => NODE_TYPES[types.get(id)]?.network && ["done", "gated"].includes(runResult.nodes?.[id]?.status);
  const seen = new Set([String(sinkId)]);
  for (const id of seen) { // a Set also visits what is added while it is walked
    if (done(id)) return true;
    for (const l of graph?.links ?? []) if (String(l?.to?.node) === id && l.from?.node != null) seen.add(String(l.from.node));
  }
  return false;
}

/**
 * @param {object} opts
 * @param {object} [opts.limits] DEFAULT_LIMITS-shaped caps for a paid graph
 * @param {(graph: object) => Promise<object>} opts.catalogsFor fresh catalogs for a saved tool's graph
 * @param {number} [opts.runLimitMs] the hosted execution limit of one run (see hosted-run.mjs)
 * @param {() => number} [opts.now]
 */
export function createWorkflowSale({ limits = DEFAULT_LIMITS, catalogsFor, runLimitMs = undefined, now = Date.now } = {}) {
  if (typeof catalogsFor !== "function") throw new TypeError("createWorkflowSale needs catalogsFor");
  const L = { ...DEFAULT_LIMITS, ...(limits || {}) };

  /**
   * Everything a paid call is checked for before a quote (and again before a
   * paid run): argument shapes, graph safety, inputs, prices, caps. Returns
   * the pricing and the exact call to run: the bound graph and its inputs.
   * `defaults` (a paid run) are what its quote's binding wrote into the graph.
   * `paid`: the check before a paid run. The deposit cap is not applied again:
   * it bounds what a quote may ask for, and this call's deposit is already
   * paid (run() holds the run to the quote; see there).
   * `argsHash` binds a payment id to these arguments; `boundGraphHash` binds
   * it to the exact call that was priced (the bound graph and its inputs).
   * Throws GraphArgsError / ParamsError / GraphRefusedError.
   *
   * `allowFreeMedia` applies only to the initial call for a custom workflow.
   * After the normal checks, a graph of unmetered operations with no
   * creator payout can go directly to runFreeMedia without a quote.
   *
   * `unpaid` (stage S10): a free listener's run_noodle (rail "none"), which
   * nobody pays for. Its call is checked exactly as that listener has always
   * checked a caller's graph: by the registry, which on an HTTP listener reads
   * no local file and follows no short link, and applies the paid servers'
   * safety rules under RUN_CHECK_LIMITS (or, with --allow-unsafe-graphs, only
   * the load cap) and the caller-media rule (tools.mjs prepareRunNoodle).
   * Nothing about money applies: no deposit cap, no price refusal, no paid
   * intake (a step's own timeoutMs or onError is the caller's to set), and the
   * catalogs are best-effort, as before. What it does take from a sale is
   * binding (bindPaidGraph): the run sends exactly the limits written into the
   * graph, so an llm with no maxTokens is sent the catalog's default output
   * limit (at most 2,000 tokens) instead of none, and a video or music step
   * its default or clamped duration. A maxTokens that cannot be sent as a
   * whole-number limit is refused (the run would send none); a model priced
   * only by a live quote still runs, as nothing is quoted. Returns only
   * { run, catalogDefaults }: the bound call to run, and what binding wrote.
   */
  async function prepare({ registry, name, args, tool }, { defaults = null, paid = false, terms = TERMS.LEGACY, unpaid = false, allowFreeMedia = false } = {}) {
    if (unpaid) {
      if (name !== RUN_NOODLE) throw new TypeError("an unpaid sale runs only run_noodle");
      const prep = await registry.prepareRunNoodle(args, { allowShortLinks: false });
      const bound = bindPaidGraph(prep.workflowGraph, prep.catalogs);
      const unsendable = bound.refusals.filter((r) => r.code === "BAD_FIELD");
      if (unsendable.length) {
        // A free listener holds no node count against its callers: list as many as the check's own
        // refusals list, and count the rest (custom-workflow.mjs limitRefusals).
        const e = new GraphRefusedError(limitRefusals(unsendable));
        e.message = `this server runs a workflow only with limits it can send: ${e.message}`;
        throw e;
      }
      return { run: { name: RUN_NOODLE, arguments: { graph: bound.graph, inputs: prep.callerInputs } },
        catalogDefaults: catalogDefaultsOf(prep.workflowGraph, bound.graph) };
    }
    if (terms !== TERMS.LEGACY && terms !== TERMS.EXACT) throw new TypeError(`unknown sale terms ${terms}`);
    const exact = terms === TERMS.EXACT;
    let graph, inputs, catalogs, metadata;
    if (name === RUN_NOODLE) {
      // The graph comes from the arguments alone, at quote and at pay time. A
      // link the server had to fetch could answer differently between the two.
      const read = await readGraphArgs(args, { allowShortLinks: false, fetch: refuseLinkFetch, limits: L });
      // Exact-1 sells a caller's graph on paid intake: no step deadline or
      // onError of its own (custom-workflow.mjs checkGraphSafety `paid`). An
      // operator's saved tool below is trusted with them.
      assertGraphSafe(read.graph, { inputs: read.inputs, limits: L, ...(exact && { paid: true }) });
      const prep = await registry.prepareRunNoodle(args, { read, allowShortLinks: false, requireFreshCatalogs: true });
      graph = prep.workflowGraph;
      inputs = read.inputs;
      catalogs = prep.catalogs;
      metadata = read.graph.x402;
    } else {
      assertGraphSafe(tool.wf.graph, { inputs: args, limits: L });
      await registry.prepareCall({ name, arguments: args });
      graph = tool.wf.graph;
      inputs = args;
      catalogs = await catalogsFor(graph);
      // A saved tool skips prepareRunNoodle at quote time. Check the same
      // serving origin before asking for payment for a link-only input.
      const problems = stagingRefusals(graph, catalogs, registry.publicBase, inputs);
      if (problems.length) throw new GraphRefusedError(problems);
      metadata = tool.x402;
    }
    await assertMakerHost(graph, { catalog: catalogs, inputs });
    graph = withCatalogDefaults(graph, defaults);
    const pricing = priceGraph(graph, catalogs, { inputs });
    // Only the first call for a caller's own graph can execute immediately.
    // A payment id always resumes its recorded sale, including older quotes.
    const run = { name: RUN_NOODLE, arguments: { graph: pricing.boundGraph, inputs } };
    if (allowFreeMedia && !paid && name === RUN_NOODLE && !tool && canRenderFree(graph, pricing, metadata)) {
      return { freeMedia: true, legacyMedia: !exact, run };
    }
    // Exact-1 holds its cap, not the deposit-1 deposit, to the server's limit (below).
    const refusals = refusalsForQuote(pricing, { maxDepositUsd: paid || exact ? Infinity : L.maxDepositUsd });
    if (refusals.length) throw new GraphRefusedError(refusals);
    let lines = null, estimate = null;
    if (exact) {
      const priced = pricedLines(pricing);
      lines = priced.lines;
      estimate = saleEstimate(priced);
      // A paid quote is honoured whatever today's limit (PRICE_ROSE guards a rise); a new one is held to it.
      const capRefusals = exactRefusals({ estimateNano: estimate.estimateNano, maxDepositUsd: paid ? Infinity : L.maxDepositUsd });
      if (capRefusals.length) throw new GraphRefusedError(capRefusals);
    }
    // The run executes exactly the priced graph, through run_noodle, for saved tools too.
    let author;
    walletModule ??= await import("../wallet.mjs");
    try { author = walletModule.authorAddress(metadata); } catch (e) { throw new GraphArgsError(e.message); }
    return { pricing, author, run, catalogDefaults: catalogDefaultsOf(graph, pricing.boundGraph),
      argsHash: hashArgs(name, args), boundGraphHash: hashArgs(RUN_NOODLE, run.arguments),
      ...(exact && { terms, lines, estimate }) };
  }

  /**
   * What every rail's quote record keeps of a sale, in the sale's names; the
   * rail writes them under its own (near-gate.mjs quote(), in the order its
   * stored quotes have them). Only what
   * payment and settlement need: the itemized pricing is in the answer.
   * catalogDefaults are what binding wrote into the graph from the catalog,
   * so the paid run binds the same graph if the catalog's defaults or ranges
   * change. savedWorkflowKey ties a saved tool's quote to the workflow it priced.
   */
  function recordValues(prepared, { tool } = {}) {
    const common = {
      argsHash: prepared.argsHash,
      boundGraphHash: prepared.boundGraphHash,
      catalogDefaults: prepared.catalogDefaults,
      author: prepared.author,
      savedWorkflowKey: tool?.costKey ? tool.costKey : null,
    };
    if (prepared.terms !== TERMS.EXACT) return { terms: TERMS.LEGACY, ...common, ...legacyQuoteMoney(prepared.pricing) };
    // Exact-1: the cap (E + 20%) is stored as the deposit, so the funding budget
    // (funding-liabilities.mjs nearRunFundingBudget) and every reader of
    // depositUsd keep meaning "the most the caller can be charged".
    const { estimateNano, fixedNano } = prepared.estimate;
    return {
      terms: TERMS.EXACT, ...common,
      depositUsd: usdOfNano(capNanoOf(estimateNano)), estimatedCostUsd: usdOfNano(estimateNano),
      estimateNano, fixedNano, items: compactItems(prepared.lines),
    };
  }

  /**
   * The paid run. The rail has verified the payment, persisted "paid" and
   * holds the payment id's lock. `call` is { registry, name, args, tool } as
   * presented now; `ctx` the caller's progress hooks. Returns the tool result:
   * the output and its receipt, the failure and its refund, or (readiness)
   * the retryable answer with the record left paid.
   */
  async function run(record, call, port, ctx) {
    // A free listener's run (the no-payment port): no record, nothing below about money.
    if (port === UNPAID_PORT) return runUnpaid(call, ctx);
    const { registry, name, tool } = call;
    const view = port.read(record);
    // A rail that names no terms sells on the terms every record had before exact-1.
    const terms = view.terms ?? TERMS.LEGACY;
    const exact = terms === TERMS.EXACT;
    // The payment page accepts the deposit without executing or retaining inputs.
    // The bound MCP call is still checked before any model work can begin.
    let prepared = null, budget = null, prepError = null;
    try {
      // A record is settled on the terms it names. Terms this binary does not know (a
      // later release's), or an exact-1 record it cannot read, are never guessed at:
      // nothing runs and everything paid comes back.
      if ((terms !== TERMS.LEGACY && !exact) || (exact && !exactReadable(view))) {
        throw new SaleError("QUOTE_UNREADABLE", CHECK_REFUSED.QUOTE_UNREADABLE);
      }
      // Saved-tool arguments carry no graph. An active quote must still refer to the same workflow after a restart.
      if (view.savedWorkflowKey != null && view.savedWorkflowKey !== tool?.costKey) {
        throw new SaleError("QUOTED_WORKFLOW_CHANGED", CHECK_REFUSED.QUOTED_WORKFLOW_CHANGED);
      }
      // Run only the graph this quote priced, whoever pays the model provider:
      // the presented call, bound again with what the quote's binding
      // wrote in, must give the same bound graph, or nothing runs and the whole
      // deposit is refunded. When it does, the quote is honoured at its quoted
      // terms even if catalog prices moved since, whatever the rise: the caller
      // is charged as usual (actual cost + 20%, never more than the deposit),
      // and the rise is the operator's to absorb. So the server's deposit cap is
      // not applied again (prepare `paid`): it bounds what a new quote may ask
      // for, and a new quote for this graph is held to it. On a wallet-funded
      // server the Nano wallet funds the run up to the deposit a quote for it
      // would hold today when that is more than the quote's (the reservation
      // still has to fit the wallet after every customer obligation). Nothing
      // runs only when the graph differs, or when a model it uses can no longer
      // be priced at all (prepare still refuses that: the run would be refused
      // request by request). A quote stored before boundGraphHash existed is
      // bound only by a 64-bit argument hash, so it runs only if it needs no
      // larger deposit than it paid.
      prepared = await prepare(call, { defaults: view.bound ? view.catalogDefaults : null, paid: true, terms: exact ? TERMS.EXACT : TERMS.LEGACY });
      if (view.bound && prepared.boundGraphHash !== view.boundGraphHash) {
        throw new SaleError("QUOTED_GRAPH_CHANGED", CHECK_REFUSED.QUOTED_GRAPH_CHANGED);
      }
      // Exact-1 has no headroom to absorb a rise: the same graph priced higher
      // today is refused before any work, and everything paid comes back.
      if (exact && priceRose(prepared.estimate.estimateNano, view.estimateNano)) {
        throw new SaleError("PRICE_ROSE", CHECK_REFUSED.PRICE_ROSE);
      }
      if (!exact && !view.bound && aboveQuoted(prepared.pricing.depositUsd, view.depositUsd)) {
        throw new SaleError("QUOTE_BUDGET_EXCEEDED", CHECK_REFUSED.QUOTE_BUDGET_EXCEEDED);
      }
      if (port.fund) {
        const repriced = !exact && view.bound && port.fund.checkEstimate && aboveQuoted(prepared.pricing.depositUsd, view.depositUsd)
          ? exactUsd(prepared.pricing.depositUsd) : null;
        budget = port.fund.budget(record, repriced);
        const freshNano = exact ? prepared.estimate.estimateNano : parseUsdNano(prepared.pricing.estimatedCostUsd, { roundUp: true });
        if (port.fund.checkEstimate && freshNano > parseUsdNano(budget.maxUsd)) {
          throw new SaleError("QUOTE_BUDGET_EXCEEDED", CHECK_REFUSED.FUNDING_BUDGET_EXCEEDED);
        }
      }
    } catch (e) { prepError = e; }
    // A rail that cannot return money right now does not start the run; the
    // record stays paid and the same payment id can be retried.
    if (!prepError && port.ready) {
      try { await port.ready(); }
      catch (e) { return port.retryable(e); }
    }
    let res, resultRef, debited = null, overBudget = null, rateMoved = null;
    // Exact-1 meters the run step by step. Paid through an API key (no wallet
    // budget that refuses an invoice), its spend meter stops new calls once the
    // reported cost reaches the most the caller can be charged. The provider
    // requests that leave are counted (guardPricedRequests): a step that sent
    // none was not billed.
    const spend = exact && !prepError && !port.fund?.checkEstimate ? createSpendMeter(view.capNano) : null;
    const sent = exact ? { count: 0 } : null;
    try {
      if (prepError) throw prepError;
      const execute = async () => {
        record = await persisted(port, { status: "running" });
        ctx?.announce?.(runningWords(name));
        let result;
        try {
          result = await registry.callTool(prepared.run, {
            ...ctx,
            xnoUsd: port.read(record).xnoUsd,
            // Every provider request must fit what this graph was priced for (guardPricedRequests).
            pricedRequests: prepared.pricing.requestLimits || [],
            workflow(state) { port.progress?.workflow?.(state); ctx?.workflow?.(state); },
            // Exact-1: the result's cost line states the model cost as precisely as the receipt (tools.mjs emitResult).
            ...(exact && { keepRunResult: true, exactCost: true, requestsSent: sent, ...(spend && { spend }) }),
          });
        } finally {
          // The wallet invoices this run drew, and those its budget refused, read inside its
          // funding scope whether the run finished or failed: evidence a step was billed, or
          // that the run stopped at its quote's limit.
          if (exact && budget && port.fund.debited) debited = port.fund.debited();
          if (exact && budget && port.fund.overBudget) overBudget = port.fund.overBudget();
          if (exact && budget && port.fund.rateMoved) rateMoved = port.fund.rateMoved();
        }
        if (result.textOutput) {
          try {
            resultRef = port.storeText(result.content.filter(part => part?.type === "text"));
          } catch {
            throw new SaleError("RESULT_WRITE_FAILED", CHECK_REFUSED.RESULT_WRITE_FAILED);
          }
        }
        // Money-only checkpoint before the funding scope releases creator
        // overhead. No result text is persisted by this handoff.
        if (budget) record = await persisted(port, { fundingOutcomeReady: true });
        return result;
      };
      res = await withHostedRun(() => budget ? port.fund.run(budget, execute) : execute(), runLimitMs);
    } catch (e0) {
      try {
        let e = e0;
        // Exact-1 (design D3): a run that failed after billable steps ran is settled for
        // those steps' model cost, with no fee, and the caller gets what they produced,
        // also when that is nothing: we were billed for them.
        // A result this server could not save is its own fault: refunded in full.
        let refunded = {};
        if (exact && !prepError && port.read(record).status === "running" && e?.code !== "RESULT_WRITE_FAILED") {
          const partial = await settlePartial(record, port, e, {
            prepared, debited, overBudget, rateMoved, requestsSent: sent.counting ? sent.count : null,
          });
          if (partial.answer) return partial.answer;
          // Its outputs could not be stored: refunded in full, in the words of a result that could not be saved.
          if (partial.unsaved) e = new SaleError("RESULT_WRITE_FAILED", CHECK_REFUSED.RESULT_WRITE_FAILED);
          refunded = partial;
        }
        return await refundAll(record, port, e, {
          prepError, budget, exact, noOutputs: refunded.noOutputs === true, limit: refunded.limit ?? null, absorbed: refunded.absorbed ?? null,
          graph: prepared?.run?.arguments?.graph ?? null,
        });
      } finally {
        release(e0);
      }
    }

    const body = strip(res);
    // Settled at the quote's terms (src/sale/terms.mjs): the quoted deposit
    // caps the charge, and the unique dust on top of it comes back.
    const paid = port.read(record);
    const settlement = exact ? settleMetered(paid, prepared, res, {
      debited, requestsSent: sent.counting ? sent.count : null, note: (text) => port.note(text),
    }) : settleLegacy({
      paidAtomic: paid.paidAtomic, capAtomic: legacyCapAtomic(paid), estimatedCostUsd: paid.estimatedCostUsd, run: res,
      pair: paid.pair, minRefundAtomic: paid.minRefundAtomic, author: paid.author, xnoUsd: paid.xnoUsd,
    });
    // Record the durable result reference and terminal graph with the money
    // outcome, before sending the refund.
    record = await persisted(port, { ...port.progress?.finished?.(), ...port.settlementFields(settlement, { res, body, resultRef }) });
    port.progress?.clear?.();
    if (!resultRef || body.content.some(part => part?.type !== "text")) port.remember(body);
    return finish(record, port, body);
  }

  /**
   * run() with the no-payment port (stage S10): a free --serve listener's
   * run_noodle. Nobody pays, so there is no record, quote, settlement, ledger
   * or write; the operator's model provider is paid by the operator. The call
   * is checked and bound by prepare (`unpaid`), and the bound graph runs
   * through the registry as any run does, under the registry's own time limit
   * and caller-media rule (`boundRun` lets the registry's second check of the
   * graph allow for what binding wrote into it). A refusal is thrown as this
   * listener has always thrown it. A run that fails after some steps finished
   * returns what they produced, then its error (salvage.mjs unpaidFailure);
   * otherwise the error is thrown as before. A run that succeeds answers what
   * the registry answered, without the side-cars a paid rail settles from.
   */
  async function runUnpaid(call, ctx) {
    const prepared = await prepare(call, { unpaid: true });
    return executeUnpaid(call.registry, prepared.run, { ...ctx, boundRun: true });
  }

  /** No wallet or model access. The registry rechecks the bound graph and
   * isolates any uploads or endpoint calls from the provider transport.
   * Keep hosted deadlines and salvage. */
  async function runFreeMedia(registry, prepared, ctx) {
    if (!prepared.freeMedia || prepared.run?.name !== RUN_NOODLE) throw new TypeError("expected a free media workflow");
    const answer = await executeUnpaid(registry, prepared.run, { ...ctx, freeMedia: true, legacyMedia: prepared.legacyMedia });
    return { ...answer, structuredContent: { ...answer.structuredContent, free: true } };
  }

  async function executeUnpaid(registry, params, ctx) {
    let res;
    try {
      const execute = () => registry.callTool(params, ctx);
      res = await (ctx.freeMedia ? withHostedRun(execute, runLimitMs) : execute());
    } catch (e) {
      const answer = await unpaidFailure(e, { deliver: UNPAID_PORT.deliver });
      if (answer) return answer;
      throw e;
    }
    return strip(res);
  }

  /**
   * A paid run that ended without a result, refunded everything paid: a check
   * before the run refused it, its funding was refused, a deposit-1 run failed
   * (always: deposit-1 never keeps a failed run's outputs), or an exact-1 run
   * failed with nothing billable, with outputs this server could not store, or
   * with a result it could not save. `noOutputs`: a private workflow's quote from
   * before 0.11 whose run returned nothing (settlePartial). `limit`: an exact-1 run the
   * quote's limit stopped ({ step, limitUsd, refused }), said as the limit.
   * `graph`: the graph that ran, to name a step in a private workflow's details.
   */
  async function refundAll(record, port, e, { prepError, budget, exact, noOutputs = false, limit = null, absorbed = null, graph = null }) {
    const msg = String((e && e.message) || e);
    // A call refused while it was being prepared (for example a quote from
    // before this server's rules changed) never reached a model.
    // A reservation refused before execute() ran (the record still "paid") reached no model.
    const started = port.read(record).status !== "paid";
    let error = runFailedWords({ prepError, error: e, started, creatorOnly: budget?.maxRaw === 0n, exact: exact && started, noOutputs });
    // The library words a provider-payment failure for the paying wallet's
    // owner ("may already have sent a transfer… check <status URL> before
    // paying again"). That wallet is the operator's: tell the payer what it
    // means for them (a payment that never went through, or a step the
    // provider failed after it was paid), and keep the provider's payment
    // ids in the operator log.
    const providerPayment = prepError ? null : providerPaymentFailure(e);
    if (providerPayment) port.note(providerPayment.operatorNote);
    if (exact && started && limit) {
      // Exact-1: the run's own budget stopped it at the quote's limit (a wallet invoice it refused reads
      // to the library as a payment that did not complete): said as the limit.
      error = limitRefundWords({ ...limit, noOutputs });
    } else if (providerPayment) {
      // Deposit-1 keeps its words. Exact-1 first says what comes back in its own words (nothing is
      // charged), then
      // what happened at the provider, then that a new quote can try again (withCause).
      error = exact && started ? withCause(error, providerPayment.why) : providerPayment.error;
    }
    // Persist the failure before the refund goes out, so a restart never re-runs it.
    // A call refused while it was being prepared, or before its run started (a funding
    // reservation refused), is marked notStarted: no model ran, so its receipt says none was paid.
    const notStarted = Boolean(prepError) || !started;
    record = await persisted(port, {
      status: "failed", outcome: "run_failed", error, finishedAt: now(), ...port.progress?.finished?.(), ...(notStarted ? { notStarted: true } : {}),
      ...(absorbed ? { absorbed } : {}),
    });
    port.progress?.clear?.();
    // Exact-1 replies never show a URL's address, only its host (a provider's media URL in a failed
    // download's error), and a workflow whose recipe is not the caller's shows only the step it failed
    // at; the operator log keeps the whole text. Deposit-1 keeps its words as they were.
    const details = providerPayment ? providerPayment.details : msg;
    const rr = e && typeof e === "object" && e.runResult && typeof e.runResult === "object" ? e.runResult : null;
    const hidden = exact && rr && port.read(record).deliver === "sinks"
      ? { runResult: rr, graph, timedOut: timedOut(e, rr), limitStep: exact && started && limit ? limit.step ?? "" : null } : null;
    port.remember({ details: `Details: ${exact ? callerDetails(port, details, hidden) : details}` });
    const refund = await port.send({ reason: "run_failed", amountAtomic: BigInt(port.read(record).paidAtomic) });
    record = await persisted(port, port.refundFields(refund));
    return port.answer(record);
  }

  /**
   * Exact-1, after the run threw (design D3, section 4.4). Returns { answer }
   * when the run is settled failed_partial, else { unsaved } (true when its
   * outputs could not be stored) or { limit } and the
   * caller refunds everything paid (refundAll).
   *
   *   1. Meter the steps that ran (src/sale/meter.mjs). A run whose steps cost
   *      the caller nothing (M = 0), or that kept no run record, or whose
   *      record cannot be metered, is refunded in full.
   *   2. Save what the finished steps produced (callTool's salvage), in a
   *      scope of its own with a 60-second deadline: the run's own scope has
   *      closed, and may have timed out. A finished step whose output could
   *      not be saved is charged nothing (not_delivered); then meter again.
   *      A workflow whose recipe is not the caller's (view.deliver "sinks")
   *      returns only its finished outputs, and is charged its steps' cost
   *      also when none finished; the answer says so and names the steps.
   *      A quote from before 0.11 was sold on a full refund then, and gets it
   *      ({ noOutputs }).
   *   3. Settle: the model cost M of the steps that ran, at the locked rate,
   *      no fee, never more than the cap; no creator payout.
   *   4. Store the outputs' text (port.storeText). If that fails, nothing has
   *      been written yet, so the run is refunded in full: the operator
   *      absorbs the model cost of a result it could not keep.
   *   5. Write 1: the settlement, how many steps' outputs were delivered and
   *      where their text is, and the failure's first line, while the record
   *      is still running. From here a restart or a retry finishes the sale.
   *   6-7. finish(): writes 2 and 3 (complete below).
   * The failure's own message (the provider's or the caller's words) is kept
   * in memory only, as every failure's details are.
   */
  async function settlePartial(record, port, e, { prepared, debited, overBudget, rateMoved = null, requestsSent }) {
    const view = port.read(record);
    const rr = e && typeof e === "object" ? e.runResult : null;
    if (!rr || typeof rr !== "object") return {};
    const graph = prepared.run.arguments.graph;
    const meter = (undelivered) => meterRun({
      runResult: rr, quoted: view.lines, fresh: prepared.lines, debited, requestsSent,
      calls: callsPerStep(prepared.pricing.requestLimits), undelivered, graph, overBudget,
    });
    // The quote's limit, when it stopped the run: the step, the limit and whether that step was
    // refused before it was paid for (a wallet invoice the run's budget refused) or the costs
    // reported so far had reached it (the api_key spend meter, whose stopped step's code says so).
    const label = (id) => (id == null ? null : stepLabel(stepOf(graph, id)));
    // Every invoice the budget refused fitted it in dollars: the XNO price fell after the quote (fund.rateMoved).
    const rateOnly = overBudget instanceof Set && overBudget.size > 0 && rateMoved instanceof Set
      && [...overBudget].every((id) => rateMoved.has(id));
    const limitOf = (mm) => {
      if (!mm.limitHit) return null;
      const limitStep = mm.limitHit.nodeId == null ? null : mm.nodes.find((n) => n.nodeId === String(mm.limitHit.nodeId));
      return { step: label(mm.limitHit.nodeId), limitUsd: usdOfNano(view.capNano),
        refused: limitStep?.code !== "SPEND_LIMIT_REACHED" && !(limitStep?.usdNano > 0n), ...(rateOnly && { rateMoved: true }) };
    };
    // A stop as the record keeps it: the step, and whether the rate made it (operational-state.mjs counts those apart).
    const limitRecord = (mm) => ({ nodeId: mm.limitHit.nodeId == null ? null : String(mm.limitHit.nodeId), ...(rateOnly && { rateMoved: true }) });
    let m;
    try { m = meter(null); } catch (err) {
      port.note(`its failed run could not be metered (${String(err?.message || err).slice(0, 160)}); refunded in full`);
      return {};
    }
    if (m.meteredNano === 0n) return { limit: limitOf(m) };

    // Every finished step's output, sinks first (tools.mjs emitPartial). The value is taken
    // inside the scope: withHostedRun throws at its deadline even after this resolved.
    // A workflow whose recipe is not the caller's (view.deliver "sinks": creator-hosted, or an
    // operator's saved tool) keeps it private: only its finished outputs, never its other steps'
    // (an intermediate step's output can reveal a hidden prompt).
    const sinksOnly = view.deliver === "sinks";
    const salvaged = await salvageOutputs(e, { deliver: sinksOnly ? "sinks" : "all" });
    // A finished step whose output could not be saved costs nothing; with no salvage at all, none was saved.
    const finished = Object.entries(rr.nodes && typeof rr.nodes === "object" ? rr.nodes : {})
      .filter(([, rec]) => rec && (rec.status === "done" || rec.status === "gated")).map(([id]) => String(id));
    const undelivered = new Set(salvaged ? [...salvaged.failed].map(String) : finished);
    try { m = meter(undelivered); } catch (err) {
      port.note(`its failed run could not be metered (${String(err?.message || err).slice(0, 160)}); refunded in full`);
      return {};
    }
    if (m.meteredNano === 0n) return { limit: limitOf(m) };
    const count = salvaged ? salvaged.delivered.size : 0;
    // Such a workflow finished outputs and this server saved none of them: our fault, so everything
    // comes back. The model cost it absorbs is kept for the operator's checks (operational-state.mjs).
    if (sinksOnly && count === 0 && undelivered.size > 0) {
      return { unsaved: true, absorbed: { meteredUsd: usdOfNano(m.meteredNano), ...(m.limitHit && { limitHit: limitRecord(m) }) } };
    }
    if (view.refundIfNoOutput && ![...(salvaged?.delivered ?? [])].some((id) => fedByModel(graph, rr, id))) {
      port.note(`its failed run returned none of this workflow's finished outputs, and its quote is from before 0.11; refunded in full, the operator absorbs about $${usdOfNano(m.meteredNano)} of model cost`);
      return { noOutputs: true, limit: limitOf(m), absorbed: { meteredUsd: usdOfNano(m.meteredNano), ...(m.limitHit && { limitHit: limitRecord(m) }) } };
    }
    const s = settleExact({
      kind: "failed_partial", paidAtomic: view.paidAtomic, capAtomic: view.capAtomic, meteredNano: m.meteredNano,
      pair: view.pair, minRefundAtomic: view.minRefundAtomic,
    });
    const content = salvaged && Array.isArray(salvaged.content) ? salvaged.content : [];
    // The outputs delivered, by step id, sinks first: named in the reply and the receipt.
    const outputs = sinksOnly ? [...(salvaged?.delivered ?? [])].map(String) : null;
    let resultRef = null;
    const texts = content.filter((part) => part?.type === "text");
    if (texts.length) {
      try { resultRef = port.storeText(texts); } catch { return { unsaved: true }; }
    }

    // The first line: the quote's limit, or the step it failed at (by name only).
    const outputLabels = outputs ? outputs.map(label) : [];
    let error;
    if (m.limitHit) {
      // What the caller pays for the steps that ran, in USD: M, or what the cap left of it.
      // Capped, it also names M, so the step figures that follow (which add up to M) read as what they are.
      const paidNano = s.capped ? nanoOfAtomic(s.chargedAtomic - s.foldedAtomic, view.pair) : m.meteredNano;
      // The api_key spend meter stops a run once the costs reported so far reach the limit. A wallet
      // budget refuses the step's own invoice first: its costs had not reached the limit, paying for
      // that step would have passed it, so it was never paid for or run (limitOf).
      const { step, limitUsd, refused, rateMoved: rate } = limitOf(m);
      error = limitWords({ step, limitUsd, paidUsd: usdOfNano(paidNano),
        ...(s.capped && { modelUsd: usdOfNano(m.meteredNano) }), ...(refused && { refused: true }),
        ...(sinksOnly && { outputs: outputLabels }), ...(rate && { rateMoved: true }) });
    } else {
      error = partialFailedWords({ step: label(failedStepOf(rr)), timedOut: timedOut(e, rr), delivered: count, sinksOnly,
        outputs: outputLabels, capped: s.capped });
    }
    const reported = reportedNano(rr.costUsd);
    const settlement = { ...s, nodes: m.nodes, estimateNano: view.estimateNano, exact: !m.nodes.some((n) => n.basis === BASIS.bound),
      reportedUsd: reported != null ? Number(usdOfNano(reported)) : null, limitHit: m.limitHit && (rateOnly ? { ...m.limitHit, rateMoved: true } : m.limitHit) };
    // Write 1, while the record is still running.
    record = await persisted(port, {
      ...port.progress?.finished?.(), error, finishedAt: now(),
      ...port.settlementFields(settlement, { partial: { count, resultRef, ...(outputs && { outputs }) } }),
    });
    port.progress?.clear?.();
    // As in refundAll: a provider-payment failure is worded for the operator's wallet ("Payment
    // <id>. Check <status URL> before paying again"). The payer reads what it means for them; the
    // operator log keeps the provider's payment id.
    const providerPayment = providerPaymentFailure(e);
    if (providerPayment) port.note(providerPayment.operatorNote);
    // A stop the XNO price made: the step's own error (its payment did not complete) reads as the
    // provider's failure, so the caller reads what happened; the operator log keeps the error.
    const rateStop = m.limitHit && rateOnly;
    if (rateStop) port.note(`failure details, shown to the caller as the XNO price fall that stopped it: ${String((e && e.message) || e).slice(0, 500)}`);
    const msg = rateStop ? rateMovedDetails(label(m.limitHit.nodeId))
      : callerDetails(port, providerPayment ? providerPayment.details : String((e && e.message) || e),
        sinksOnly ? { runResult: rr, graph, timedOut: timedOut(e, rr), limitStep: m.limitHit ? label(m.limitHit.nodeId) ?? "" : null } : null);
    const body = { content, details: `Details: ${msg}` };
    port.remember(body);
    return { answer: await finish(record, port, body) };
  }

  /**
   * A failure's details as an exact-1 reply shows them: every URL cut to its
   * host (redact.mjs urlOrigins), so a provider's media URL in a failed
   * download's error never reaches the caller. `hidden` ({ runResult, graph }):
   * a workflow whose recipe is not the caller's shows only the step it failed
   * at and the provider's HTTP status (privateDetails). The operator log keeps
   * the whole text when either changed it.
   */
  function callerDetails(port, text, hidden = null) {
    if (hidden) {
      port.note(`failure details, shown to the caller as the failed step and its status only (this workflow's steps stay private): ${text.slice(0, 500)}`);
      return privateDetails(hidden.runResult, hidden.graph, hidden);
    }
    const shown = urlOrigins(text);
    if (shown !== text) port.note(`failure details, shown to the caller with URLs cut to their host: ${text.slice(0, 500)}`);
    return shown;
  }

  /**
   * The creator payout, the change and the final status after a recorded
   * settlement. Throws what a step throws (the settlement stays recorded, so
   * the next call, the sweep or a restart finishes it). A failed_partial
   * settlement (writes 2 and 3 of D3) pays no creator, sends the rest back
   * as run_failed and ends failed / failed_partial.
   */
  async function complete(record, port) {
    const view = port.read(record);
    const failedPartial = view.settlement.kind === "failed_partial";
    if (!failedPartial) port.payout?.(record);
    const refund = await port.send({ reason: failedPartial ? "run_failed" : "change", amountAtomic: BigInt(view.settlement.refundAtomic) });
    record = await persisted(port, {
      ...(failedPartial ? { status: "failed", outcome: "failed_partial" } : { status: "settled", outcome: "succeeded" }),
      ...port.refundFields(refund), finishedAt: view.finishedAt ?? now(),
    });
    return { record, refund };
  }

  /**
   * complete(), answered: the result and receipt (`body`, a run that just
   * finished) or the stored outcome (a settlement an error interrupted).
   * While a step keeps failing, port.pending answers instead.
   */
  async function finish(record, port, body = null) {
    let refund;
    try {
      ({ record, refund } = await complete(record, port));
    } catch (e) {
      return port.pending(record, e);
    }
    return port.settled(record, refund, body);
  }

  /** Under the rail's lock: never run a paid quote after its deadline; refund the whole deposit. */
  async function abandon(record, port) {
    const deadline = new Date(port.read(record).runBy).toISOString();
    record = await persisted(port, { status: "failed", outcome: "abandoned", finishedAt: now(), error: abandonedWords(deadline) });
    port.note("not started by its run deadline; refunding the whole deposit, never running it");
    const refund = await port.send({ reason: "abandoned", amountAtomic: BigInt(port.read(record).paidAtomic) });
    return await persisted(port, port.refundFields(refund));
  }

  /** At a restart: a run that was in progress is never run again; what was paid goes back. */
  async function interrupt(record, port, { at = now() } = {}) {
    record = await persisted(port, { status: "failed", outcome: "interrupted", error: INTERRUPTED, finishedAt: at });
    const refund = await port.send({ reason: "interrupted", amountAtomic: BigInt(port.read(record).paidAtomic) });
    await persisted(port, port.refundFields(refund));
    port.note(`interrupted by a restart — whole deposit refunded (${refund.status}), not re-run`);
  }

  /**
   * Stopped between recording the outcome and recording the refund: owe it
   * now. A record with a settlement (a failed_partial one) is owed the
   * settlement's refund, never what was paid (near/refund-terms.mjs).
   */
  async function oweRefund(record, port, reason) {
    const view = port.read(record);
    const refund = await port.send({ reason, amountAtomic: BigInt(view.settlement ? view.settlement.refundAtomic : view.paidAtomic) });
    if (refund.refundId || refund.status === "none") await persisted(port, port.refundFields(refund));
  }

  /** At a restart: an unpaid quote past its expiry. The record, or (port.persistsAsync) a promise of it. */
  function expire(record, port) {
    return persisted(port, { status: "expired" });
  }

  return { prepare, recordValues, run, runFreeMedia, finish, complete, recover, abandon, interrupt, oweRefund, expire };
}
