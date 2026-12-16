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
// RailPort (one per paid sale, over the rail's record; see near-gate.mjs
// salePort for the NEAR one):
//   read(record)            the record in the sale's names (see saleView there)
//   persist(patch)          durable before it returns; returns the UPDATED
//                           record. run() reads the record it returns (the
//                           failure words depend on whether "running" was
//                           written), so a port that returns anything else
//                           is refused (persisted below).
//   ready()                 optional: throws when the rail cannot return money
//                           right now; the sale then answers retryable(e) and
//                           leaves the record paid
//   retryable(e)            that answer
//   fund                    optional { checkEstimate, budget(record, repricedUsd),
//                           run(budget, fn) }: a run paid from an operator wallet
//   storeText(parts)        a durable copy of a text result, or throws
//   send({ reason, amountAtomic })  the refund; returns the rail's refund
//                           result ({ refundId, status, txHash })
//   refundFields(refund)    the record fields that reference that refund
//   settlementFields(s, { res, body, resultRef })  the record fields for a
//                           settlement (the core's settlement is never stored
//                           as it is)
//   progress                { workflow(state), finished() -> fields, clear() }
//   remember(body)          what a replay in this process answers with
//   payout(record)          optional: the creator payout, after the settlement
//                           is durable
//   pending(record, e)      the answer while a recorded settlement waits for
//                           its last steps
//   settled(record, refund, body)  the answer once it is settled
//   answer(record)          the stored outcome (a replay)
//   note(text)              an operator log line about this sale
//
// Persisted status and outcome names are the NEAR ledger's (pending, paid,
// running, settled, failed, rejected, expired; succeeded, run_failed,
// interrupted, abandoned, ...). A rail with other names maps them in persist.

import { hashArgs, parseUsdNano } from "../gate.mjs";
import {
  DEFAULT_LIMITS, GraphArgsError, GraphRefusedError, readGraphArgs, assertGraphSafe, priceGraph, refusalsForQuote,
  exactUsd, MODEL_ID_FIELDS,
} from "../custom-workflow.mjs";
import { providerPaymentFailure } from "../tools.mjs";
import { authorAddress } from "../wallet.mjs";
import { NearError } from "../near/errors.mjs";
import { FundingError } from "../run-funding.mjs";
import { withHostedRun } from "../hosted-run.mjs";
import { TERMS, legacyCapAtomic, legacyQuoteMoney, settleLegacy } from "./terms.mjs";
import { runFailedWords, runningWords, CHECK_REFUSED, INTERRUPTED, abandonedWords } from "./words.mjs";

export { TERMS };

/** Every sale runs through run_noodle with the bound graph, saved tools too. */
export const RUN_NOODLE = "run_noodle";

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
 *   finish       a recorded settlement whose last steps did not happen (all callers)
 *   interrupted  a run a restart cut off: never run again, refund what was paid (resume)
 *   busy         a run in progress in this process (pay: "still being processed")
 *   owe_refund   failed or rejected and paid, with no refund recorded (resume, sweep)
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

/** port.persist, held to its contract: the record it returns is the updated one. */
function persisted(port, patch) {
  const updated = port.persist(patch);
  if (!updated || typeof updated !== "object" || (patch.status !== undefined && port.read(updated).status !== patch.status)) {
    throw new TypeError("port.persist must return the updated record");
  }
  return updated;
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
   */
  async function prepare({ registry, name, args, tool }, { defaults = null, paid = false } = {}) {
    let graph, inputs, catalogs, metadata;
    if (name === RUN_NOODLE) {
      // The graph comes from the arguments alone, at quote and at pay time. A
      // link the server had to fetch could answer differently between the two.
      const read = await readGraphArgs(args, { allowShortLinks: false, fetch: refuseLinkFetch, limits: L });
      assertGraphSafe(read.graph, { inputs: read.inputs, limits: L });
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
      metadata = tool.x402;
    }
    graph = withCatalogDefaults(graph, defaults);
    const pricing = priceGraph(graph, catalogs, { inputs });
    const refusals = refusalsForQuote(pricing, { maxDepositUsd: paid ? Infinity : L.maxDepositUsd });
    if (refusals.length) throw new GraphRefusedError(refusals);
    // The run executes exactly the priced graph, through run_noodle, for saved tools too.
    let author;
    try { author = authorAddress(metadata); } catch (e) { throw new GraphArgsError(e.message); }
    const run = { name: RUN_NOODLE, arguments: { graph: pricing.boundGraph, inputs } };
    return { pricing, author, run, catalogDefaults: catalogDefaultsOf(graph, pricing.boundGraph),
      argsHash: hashArgs(name, args), boundGraphHash: hashArgs(RUN_NOODLE, run.arguments) };
  }

  /**
   * What every rail's quote record keeps of a sale, in the sale's names; the
   * rail writes them under its own (near-gate.mjs quoteRecord). Only what
   * payment and settlement need: the itemized pricing is in the answer.
   * catalogDefaults are what binding wrote into the graph from the catalog,
   * so the paid run binds the same graph if the catalog's defaults or ranges
   * change. savedWorkflowKey ties a saved tool's quote to the workflow it priced.
   */
  function recordValues(prepared, { tool } = {}) {
    return {
      terms: TERMS.LEGACY,
      argsHash: prepared.argsHash,
      boundGraphHash: prepared.boundGraphHash,
      catalogDefaults: prepared.catalogDefaults,
      author: prepared.author,
      savedWorkflowKey: tool?.costKey ? tool.costKey : null,
      ...legacyQuoteMoney(prepared.pricing),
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
    const { registry, name, tool } = call;
    const view = port.read(record);
    // The payment page accepts the deposit without executing or retaining inputs.
    // The bound MCP call is still checked before any model work can begin.
    let prepared = null, budget = null, prepError = null;
    try {
      // Saved-tool arguments carry no graph. An active quote must still refer to the same workflow after a restart.
      if (view.savedWorkflowKey != null && view.savedWorkflowKey !== tool?.costKey) {
        throw new NearError("QUOTED_WORKFLOW_CHANGED", CHECK_REFUSED.QUOTED_WORKFLOW_CHANGED);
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
      prepared = await prepare(call, { defaults: view.bound ? view.catalogDefaults : null, paid: true });
      if (view.bound && prepared.boundGraphHash !== view.boundGraphHash) {
        throw new NearError("QUOTED_GRAPH_CHANGED", CHECK_REFUSED.QUOTED_GRAPH_CHANGED);
      }
      if (!view.bound && aboveQuoted(prepared.pricing.depositUsd, view.depositUsd)) {
        throw new NearError("QUOTE_BUDGET_EXCEEDED", CHECK_REFUSED.QUOTE_BUDGET_EXCEEDED);
      }
      if (port.fund) {
        const repriced = view.bound && port.fund.checkEstimate && aboveQuoted(prepared.pricing.depositUsd, view.depositUsd)
          ? exactUsd(prepared.pricing.depositUsd) : null;
        budget = port.fund.budget(record, repriced);
        if (port.fund.checkEstimate && parseUsdNano(prepared.pricing.estimatedCostUsd, { roundUp: true }) > parseUsdNano(budget.maxUsd)) {
          throw new FundingError("QUOTE_BUDGET_EXCEEDED", CHECK_REFUSED.FUNDING_BUDGET_EXCEEDED);
        }
      }
    } catch (e) { prepError = e; }
    // A rail that cannot return money right now does not start the run; the
    // record stays paid and the same payment id can be retried.
    if (!prepError && port.ready) {
      try { await port.ready(); }
      catch (e) { return port.retryable(e); }
    }
    let res, resultRef;
    try {
      if (prepError) throw prepError;
      const execute = async () => {
        record = persisted(port, { status: "running" });
        ctx?.announce?.(runningWords(name));
        const result = await registry.callTool(prepared.run, {
          ...ctx,
          xnoUsd: port.read(record).xnoUsd,
          // Every provider request must fit what this graph was priced for (guardPricedRequests).
          pricedRequests: prepared.pricing.requestLimits || [],
          workflow(state) { port.progress?.workflow?.(state); ctx?.workflow?.(state); },
        });
        if (result.textOutput) {
          try {
            resultRef = port.storeText(result.content.filter(part => part?.type === "text"));
          } catch {
            throw new NearError("RESULT_WRITE_FAILED", CHECK_REFUSED.RESULT_WRITE_FAILED);
          }
        }
        // Money-only checkpoint before the funding scope releases creator
        // overhead. No result text is persisted by this handoff.
        if (budget) record = persisted(port, { fundingOutcomeReady: true });
        return result;
      };
      res = await withHostedRun(() => budget ? port.fund.run(budget, execute) : execute(), runLimitMs);
    } catch (e) {
      const msg = String((e && e.message) || e);
      // A call refused while it was being prepared (for example a quote from
      // before this server's rules changed) never reached a model.
      // A reservation refused before execute() ran (the record still "paid") reached no model.
      const started = port.read(record).status !== "paid";
      let error = runFailedWords({ prepError, error: e, started, creatorOnly: budget?.maxRaw === 0n });
      // The library words a provider-payment failure for the paying wallet's
      // owner ("may already have sent a transfer… check <status URL> before
      // paying again"). That wallet is the operator's: tell the payer what it
      // means for them (a payment that never went through, or a step the
      // provider failed after it was paid), and keep the provider's payment
      // ids in the operator log.
      const providerPayment = prepError ? null : providerPaymentFailure(e);
      if (providerPayment) {
        error = providerPayment.error;
        port.note(providerPayment.operatorNote);
      }
      // Persist the failure before the refund goes out, so a restart never re-runs it.
      // A call refused while it was being prepared, or before its run started (a funding
      // reservation refused), is marked notStarted: no model ran, so its receipt says none was paid.
      const notStarted = Boolean(prepError) || !started;
      record = persisted(port, {
        status: "failed", outcome: "run_failed", error, finishedAt: now(), ...port.progress?.finished?.(), ...(notStarted ? { notStarted: true } : {}),
      });
      port.progress?.clear?.();
      port.remember({ details: `Details: ${providerPayment ? providerPayment.details : msg}` });
      const refund = await port.send({ reason: "run_failed", amountAtomic: BigInt(port.read(record).paidAtomic) });
      record = persisted(port, port.refundFields(refund));
      return port.answer(record);
    }

    const body = strip(res);
    // Settled at the quote's terms (src/sale/terms.mjs): the quoted deposit
    // caps the charge, and the unique dust on top of it comes back.
    const paid = port.read(record);
    const settlement = settleLegacy({
      paidAtomic: paid.paidAtomic, capAtomic: legacyCapAtomic(paid), estimatedCostUsd: paid.estimatedCostUsd, run: res,
      pair: paid.pair, minRefundAtomic: paid.minRefundAtomic, author: paid.author, xnoUsd: paid.xnoUsd,
    });
    // Record the durable result reference and terminal graph with the money
    // outcome, before sending the refund.
    record = persisted(port, { ...port.progress?.finished?.(), ...port.settlementFields(settlement, { res, body, resultRef }) });
    port.progress?.clear?.();
    if (!resultRef || body.content.some(part => part?.type !== "text")) port.remember(body);
    return finish(record, port, body);
  }

  /**
   * The creator payout, the change and the final status after a recorded
   * settlement. Throws what a step throws (the settlement stays recorded, so
   * the next call, the sweep or a restart finishes it).
   */
  async function complete(record, port) {
    const view = port.read(record);
    port.payout?.(record);
    const refund = await port.send({ reason: "change", amountAtomic: BigInt(view.settlement.refundAtomic) });
    record = persisted(port, { status: "settled", outcome: "succeeded", ...port.refundFields(refund), finishedAt: view.finishedAt ?? now() });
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
    record = persisted(port, { status: "failed", outcome: "abandoned", finishedAt: now(), error: abandonedWords(deadline) });
    port.note("not started by its run deadline; refunding the whole deposit, never running it");
    const refund = await port.send({ reason: "abandoned", amountAtomic: BigInt(port.read(record).paidAtomic) });
    return persisted(port, port.refundFields(refund));
  }

  /** At a restart: a run that was in progress is never run again; what was paid goes back. */
  async function interrupt(record, port, { at = now() } = {}) {
    record = persisted(port, { status: "failed", outcome: "interrupted", error: INTERRUPTED, finishedAt: at });
    const refund = await port.send({ reason: "interrupted", amountAtomic: BigInt(port.read(record).paidAtomic) });
    persisted(port, port.refundFields(refund));
    port.note(`interrupted by a restart — whole deposit refunded (${refund.status}), not re-run`);
  }

  /** Stopped between recording the outcome and recording the refund: owe it now. */
  async function oweRefund(record, port, reason) {
    const refund = await port.send({ reason, amountAtomic: BigInt(port.read(record).paidAtomic) });
    if (refund.refundId || refund.status === "none") persisted(port, port.refundFields(refund));
  }

  /** At a restart: an unpaid quote past its expiry. */
  function expire(record, port) {
    return persisted(port, { status: "expired" });
  }

  return { prepare, recordValues, run, finish, complete, recover, abandon, interrupt, oweRefund, expire };
}
