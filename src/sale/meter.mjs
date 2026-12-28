// The meter: what each step of a run costs the caller under exact-1 terms
// (src/sale/terms.mjs), from the evidence the engine's run record holds.
//
// A step is charged what the provider reported for it, also when the step then
// failed: we were billed, so the caller is (a failed answer that states its price
// keeps it: custom-workflow.mjs guardPricedRequests). Where nothing was
// reported, the evidence decides: a step that never started, or that the
// provider refused or failed and refunds, or whose call never left this
// server, costs nothing; a call the provider accepted and that may have been
// billed (it finished, or was stopped after it was sent) is charged our own
// estimate, never presented as the provider's price: in wallet mode what the
// step's own invoices took from the wallet, when that is known, else its line,
// the most it can cost. A line is the lower of what the quote priced it at and
// what it would be priced at now, so a price that fell since the quote is
// passed on. Pure: no clock, no store, no network.
//
// Evidence that money left counts for the operator, and evidence that nothing
// was sent counts for the caller; with neither, the step is charged its line:
//   - wallet mode: a step none of whose invoices left the wallet was not billed.
//     That holds only while every invoice the run drew is tied to a step: an
//     invoice the engine never saw (the API-key backup pays a provider quote
//     inside the fetch) could be any step's, so then no step is "not billed".
//     An invoice leaves when the wallet's send returns. The run's budget is
//     debited before the send, so a debit alone is not evidence: a send that
//     failed (a Nano RPC or work-server outage) reached no provider, and the
//     step whose own payment this server could not make is not billed either.
//     If a send that reported a failure had in fact gone out, that is this
//     server's fault, and the operator absorbs it.
//   - a provider error code means nothing was generated, unless the step's own
//     invoice was paid first (a payment that could not be redeemed): then the
//     money left and the step is charged as if it ran.
//   - the count of provider requests that left this server (guardPricedRequests)
//     shows a step sent none when the other steps that certainly sent one
//     (a reported price, a provider job id, an invoice) account for them all.
//   - a step priced for several calls sent at once (decide's pick mode asks
//     twice) ends at the first call that fails, and a price that arrives after
//     the step ended is dropped, though the call was sent and billed. So when
//     such a step errored, its reported price covers only the calls that came
//     back in time: unless the failing call was itself refused and the rest are
//     accounted for, the step is charged at least its line.
//   - maker steps try optional repairs in sequence. A step can even finish
//     after a failed repair, with a price for only part of what it sent. The
//     client guard keeps these calls separately: an unused allowance costs
//     nothing, and each missing price is bounded by its own allowance.
//
// Basis codes, as records keep them:
//   n not_run             never started; a local step; a note; skipped by a gate or branch
//   r reported            the provider reported its cost (0 costs nothing). With an error code the step
//                         failed all the same: we were billed for it, so the caller is
//   b bound               billed with no reported cost, or with one that may cover only some
//                         of its calls: charged what its invoices took from the wallet (`invoice`
//                         on the step), or its line
//   p provider_refunded   the provider failed the job, and refunds failed jobs
//   h provider_refused    the provider answered the step's request with an HTTP error and stated no
//                         price for it (or stated one for a request the wallet never paid): nothing
//                         was generated (not when it had already accepted the job and given it
//                         an id: an error on a later status poll leaves the job billable). A
//                         server error (HTTP 5xx) keeps its status with the step: the caller
//                         still pays nothing for it, but a provider paid through an API key may
//                         have done and billed the work before it failed, which the operator
//                         absorbs, so the receipt calls the provider's own figure a lower bound
//   w not_billed          wallet mode: no invoice for it left the wallet (with the engine's code
//                         x402: its own payment failed here, before the wallet's send went out)
//   s not_sent            its call never left this server: refused here before it was sent
//                         (the quote's request limits, the spend limit), or no provider
//                         request left for it at all (it failed before sending one)
//   d not_delivered       finished, but its output could not be saved here

import { NODE_TYPES } from "nanoodle";
// A reported cost in nano-USD, rounded up, the way the api_key spend meter counts it; null when none.
import { providerAttempts, providerDispatches, reportedNano } from "../provider-costs.mjs";

export const BASIS = Object.freeze({
  not_run: "n", reported: "r", bound: "b", provider_refunded: "p", provider_refused: "h",
  not_billed: "w", not_sent: "s", not_delivered: "d",
});

/** Engine error codes for a provider that answered with an HTTP error, a redirect that was not followed, a refused payment, or a block. */
const PROVIDER_REFUSED = new Set(["http", "auth", "funds", "blocked", "x402", "redirect"]);
/** The same codes, for the sentences that say a step failed at the provider (src/sale/words.mjs). */
export const PROVIDER_ERROR_CODES = PROVIDER_REFUSED;

/**
 * The HTTP status of a provider's server error (5xx) on a step's own request, or null. The engine
 * keeps it on the error when the step paid an invoice, and otherwise in its message, which for code
 * "http" starts "<status>: " (nanoodle client.mjs httpError).
 */
function serverErrorStatus(err) {
  if (err?.code !== "http") return null;
  const status = Number.isSafeInteger(err.status) ? err.status : Number(/^([0-9]{3}): /.exec(String(err.message ?? ""))?.[1]);
  return status >= 500 && status <= 599 ? status : null;
}
/** A wallet payment whose callback returned: the transfer went out. */
const PAID = "callback-returned";
/** A wallet payment whose callback threw: in wallet mode, this server's send did not go out (see above). */
const SEND_FAILED = "callback-failed";
/** Codes this server gives a call it refused before sending (custom-workflow.mjs guardPricedRequests, provider-costs.mjs). */
export const NOT_SENT_CODES = new Set(["REQUEST_EXCEEDS_QUOTE", "SPEND_LIMIT_REACHED"]);

/** Charge only attempts that can have cost something, including a zero price when stated. */
function meterAttempts(attempts, { payments, left, allAttributed, debited, line }) {
  const paid = new Set(payments.filter(left).map(p => p.paymentId));
  const recovered = new Set();
  let known = null, allowance = null, prepaid = 0n;
  for (const call of attempts) {
    const price = reportedNano(call.usd);
    if (!paid.has(call.paymentId)) {
      if (PROVIDER_REFUSED.has(call.code) && (price == null || allAttributed)) continue;
      if (price == null && (!call.sent || NOT_SENT_CODES.has(call.code) || allAttributed)) continue;
    }
    if (price != null) known = (known ?? 0n) + price;
    else {
      // A step can mix wallet and API-key calls. Only this request's
      // invoice can replace its missing price.
      const invoice = paid.has(call.paymentId) && debited instanceof Map && debited.get(call.paymentId);
      if (invoice > 0n) {
        if (!recovered.has(call.paymentId)) prepaid += invoice;
        recovered.add(call.paymentId);
      } else allowance = (allowance ?? 0n) + (call.boundNano ?? line);
    }
  }
  if (allowance == null && !prepaid) return known == null ? null : { basis: BASIS.reported, usdNano: known };
  // The wallet's own invoices give the actual prepayment. Otherwise only the
  // unpriced requests need their allowance. Honor a lower line at quote time,
  // while preserving a reported overrun for the sale's existing cap.
  const incurred = (known ?? 0n) + prepaid;
  const estimate = incurred + (allowance ?? 0n);
  const bound = estimate > line ? line : estimate;
  return {
    basis: BASIS.bound, usdNano: bound > incurred ? bound : incurred,
    invoice: allowance == null, partial: known != null,
  };
}

/**
 * Meter a run.
 * @param {object} o
 * @param {object} o.runResult   the engine's run record ({ nodes, errors, payments })
 * @param {Array<{nodeId, usdNano: bigint}>} o.quoted  the record's lines
 * @param {Array<{nodeId, usdNano: bigint}>|null} [o.fresh]  the same graph priced now
 * @param {Set<string>|Map<string, bigint>|null} [o.debited]  wallet mode: provider invoice ids debited to the run's
 *   budget, each with its amount in nano-USD when given as a Map
 *   (run-funding.mjs debited(): authorized, so they may have left the wallet; one whose payment
 *   callback then failed did not); null when the provider is paid otherwise (or this is not
 *   known), which turns the not_billed rule off
 * @param {number|null} [o.requestsSent]  provider requests that left this server during the run
 *   (custom-workflow.mjs guardPricedRequests); null when they were not counted
 * @param {Map<string, number>|null} [o.calls]  billed calls each step was priced for
 *   (callsPerStep of the run's pricing.requestLimits); a step not in it makes one
 * @param {Set<string>|null} [o.undelivered]  finished nodes whose output could not be saved here
 * @param {object} [o.graph]  the run's graph, for node types ({ nodes: [{ id, type }] })
 * @param {Set<string>|null} [o.overBudget]  wallet mode: provider invoice ids the run's budget refused because
 *   they would have passed it (run-funding.mjs overBudget()); the run stopped at its quote's limit
 * @returns {{ meteredNano: bigint, nodes: Array<{ nodeId, usdNano: bigint, basis: string, code?: string, status?: number, invoice?: true, partial?: true }>, limitHit: { nodeId } | null }}
 *   invoice: a "bound" step whose missing prices came from its own paid invoices
 *   partial: a "bound" step for which some calls had prices
 *   status: the HTTP status of a provider server error (5xx) the step failed with
 *   limitHit: the step the run was stopped before because its model costs reached the quote's limit (the
 *   api_key spend meter's SPEND_LIMIT_REACHED, or a wallet invoice the budget refused). Its nodeId is null
 *   when the refused invoice is not tied to a step (the API-key backup pays inside the fetch).
 */
export function meterRun({ runResult, quoted, fresh = null, debited = null, requestsSent = null, calls = null, undelivered = null, graph = null, overBudget = null }) {
  const records = runResult && typeof runResult.nodes === "object" && runResult.nodes ? runResult.nodes : {};
  const errors = Array.isArray(runResult?.errors) ? runResult.errors : [];
  const payments = Array.isArray(runResult?.payments) ? runResult.payments : [];
  // A node id as the engine's record keys it: a graph may give an id as a number, and object keys are strings.
  const key = (id) => String(id);
  const typeOf = new Map((graph?.nodes || []).filter(Boolean).map((n) => [key(n.id), n.type]));
  // These steps never use the provider transport. Neither list them on a
  // receipt nor count them as evidence of another step's provider request.
  const unmetered = id => {
    const type = typeOf.get(id), spec = NODE_TYPES[type];
    return type === "endpoint" || spec?.local || spec?.note;
  };
  const quotedLine = new Map((quoted || []).map((l) => [key(l.nodeId), BigInt(l.usdNano)]));
  const freshLine = new Map((fresh || []).map((l) => [key(l.nodeId), BigInt(l.usdNano)]));
  const lineOf = (id) => {
    const q = quotedLine.get(id), f = freshLine.get(id);
    if (q == null) return f ?? 0n;
    return f != null && f < q ? f : q;
  };
  const errorOf = (id) => errors.find((e) => e && e.nodeId != null && key(e.nodeId) === id && e.code) ?? null;
  const codeOf = (id) => errorOf(id)?.code ?? null;
  const paymentsOf = (id) => payments.filter((p) => p && p.nodeId != null && key(p.nodeId) === id);
  const wallet = debited instanceof Set || debited instanceof Map;
  // Every invoice the run drew is tied to a step, or "not billed" cannot be told from "billed by another way".
  const attributed = new Set(payments.map((p) => p?.paymentId));
  const allAttributed = wallet && [...debited.keys()].every((id) => attributed.has(id));
  // Money left for this payment. Wallet mode: its send returned, or it is debited and still in flight
  // (it may yet go out); one whose send failed did not. With no wallet evidence, a callback that ran
  // at all may have sent it.
  const left = (p) => p.status === PAID || (wallet ? debited.has(p.paymentId) && p.status !== SEND_FAILED : p.status === SEND_FAILED);
  const walletUnbilled = (id) => allAttributed && !paymentsOf(id).some(left);
  // The step's own invoice was paid: money left for it.
  const invoicePaid = (id) => paymentsOf(id).some(left);
  // What the step's own paid invoices took from the wallet, or null when any amount is not known.
  const invoicedNano = (id) => {
    const paid = debited instanceof Map ? paymentsOf(id).filter(left) : [];
    return paid.length && paid.every((p) => debited.get(p.paymentId) > 0n)
      ? [...new Set(paid.map((p) => p.paymentId))].reduce((sum, pid) => sum + debited.get(pid), 0n) : null;
  };
  // Wallet mode: the run's budget authorized the step's own payment and the wallet's send then failed,
  // and none of its payments left. (A payment refused before the debit, at the quote's limit or for
  // want of funds, was never debited: those keep their own rules below.)
  const unpaidHere = (id) => wallet && !invoicePaid(id)
    && paymentsOf(id).some((p) => p.status === SEND_FAILED && debited.has(p.paymentId));
  // Steps that certainly sent a provider request: a reported price, a provider job id, an invoice.
  const senders = new Map();
  for (const [id, rec] of Object.entries(records)) {
    if (!rec?.started || unmetered(id)) continue;
    // A challenge and its replay account for two requests on one line.
    const dispatched = providerDispatches(rec);
    if (dispatched) senders.set(id, dispatched);
    else if (reportedNano(rec.costUsd) != null || rec.runId != null || paymentsOf(id).length) senders.set(id, 1);
  }
  const accounted = [...senders.values()].reduce((a, b) => a + b, 0);
  // Each such step sent at least one request, so when they account for every request that left, a step
  // without that evidence sent none.
  const sentNone = (id) => Number.isSafeInteger(requestsSent) && requestsSent >= 0 && !senders.has(id) && requestsSent <= accounted;
  // Calls of an errored step its reported price may not cover: all but the failing one and at least one
  // that reported, less the failing one too when the provider refused it before any payment left.
  const callCount = new Map(calls instanceof Map ? [...calls].map(([id, n]) => [key(id), n]) : []);
  const unaccounted = (id, code) => {
    const n = Number.isSafeInteger(callCount.get(id)) ? callCount.get(id) : 1;
    return n - 1 - (PROVIDER_REFUSED.has(code) && !invoicePaid(id) ? 1 : 0);
  };

  const nodes = [];
  let meteredNano = 0n, limitHit = null;
  // Every node the engine kept a record for, and every priced line (a node the engine never reached is not_run).
  const ids = [...new Set([...Object.keys(records), ...quotedLine.keys()])];
  for (const nodeId of ids) {
    if (unmetered(nodeId)) continue;
    const rec = records[nodeId] || null;
    const code = rec ? codeOf(nodeId) : null;
    const status = rec ? serverErrorStatus(errorOf(nodeId)) : null;
    const refusedOverBudget = overBudget instanceof Set && paymentsOf(nodeId).some((p) => overBudget.has(p.paymentId));
    const attempts = providerAttempts(rec);
    if ((code === "SPEND_LIMIT_REACHED" || refusedOverBudget || attempts?.some(a => a.code === "SPEND_LIMIT_REACHED")) && !limitHit) limitHit = { nodeId };
    const charge = (basis, usdNano = 0n, invoice = false, partial = false) => {
      nodes.push({ nodeId, usdNano, basis, ...(code ? { code } : {}), ...(status ? { status } : {}), ...(invoice ? { invoice } : {}), ...(partial ? { partial } : {}) });
      meteredNano += usdNano;
    };
    // Billed with no reported price: what the step's invoices took, when known, else its line.
    const estimate = () => {
      const invoiced = invoicedNano(nodeId);
      return invoiced != null ? { usdNano: invoiced, invoice: true } : { usdNano: lineOf(nodeId), invoice: false };
    };
    const chargeEstimate = ({ usdNano, invoice } = estimate()) => charge(BASIS.bound, usdNano, invoice);
    if (!rec || !rec.started || (rec.status === "skipped" && !rec.skippedOnError)) {
      // Listed when the quote priced it, so the receipt can say it cost nothing.
      if (quotedLine.has(nodeId)) charge(BASIS.not_run);
      continue;
    }
    const reported = reportedNano(rec.costUsd);
    const finished = rec.status === "done" || rec.status === "gated";
    if (finished && undelivered instanceof Set && undelivered.has(nodeId)) {
      charge(BASIS.not_delivered);
      continue;
    }
    if (attempts) {
      const bill = meterAttempts(attempts, { payments: paymentsOf(nodeId), left, allAttributed, debited, line: lineOf(nodeId) });
      if (bill) charge(bill.basis, bill.usdNano, bill.invoice, bill.partial);
      else if (unpaidHere(nodeId)) charge(BASIS.not_billed);
      else if (PROVIDER_REFUSED.has(code) || attempts.some(a => PROVIDER_REFUSED.has(a.code))) charge(BASIS.provider_refused);
      else if (walletUnbilled(nodeId) && attempts.some(a => a.sent)) charge(BASIS.not_billed);
      else charge(BASIS.not_sent);
      continue;
    }
    if (finished) {
      if (reported != null) charge(BASIS.reported, reported);
      else if (walletUnbilled(nodeId)) charge(BASIS.not_billed);
      else if (sentNone(nodeId)) charge(BASIS.not_sent);
      else chargeEstimate();
      continue;
    }
    // Errored, or skipped on error.
    if (code === "job-failed") charge(BASIS.provider_refunded);
    // Wallet mode: an error answer's price for a request no payment left for is not a bill.
    else if (reported != null && !(walletUnbilled(nodeId) && PROVIDER_REFUSED.has(code))) {
      // Several calls, some perhaps still on their way when the step ended: at least our estimate.
      const most = estimate();
      if (unaccounted(nodeId, code) > 0 && most.usdNano > reported) chargeEstimate(most);
      else charge(BASIS.reported, reported);
    }
    // Wallet mode: this server could not send the step's payment, so no money reached the provider for it.
    else if (unpaidHere(nodeId) && rec.runId == null) charge(BASIS.not_billed);
    // A provider job id means the provider accepted the job: an HTTP error after that came from a
    // later status poll, not the request, and the job may still be billed.
    else if (PROVIDER_REFUSED.has(code) && !invoicePaid(nodeId) && rec.runId == null) charge(BASIS.provider_refused);
    else if (NOT_SENT_CODES.has(code)) charge(BASIS.not_sent);
    else if (walletUnbilled(nodeId)) charge(BASIS.not_billed);
    else if (sentNone(nodeId)) charge(BASIS.not_sent);
    // Stopped after the call was sent (a node or run abort, a deadline, our poll timeout), or a
    // payment that left and could not be redeemed: a dispatched call is billed even when we stop
    // waiting for it.
    else chargeEstimate();
  }
  // A refused invoice no step holds (the API-key backup pays inside the fetch): the run still stopped at its limit.
  if (!limitHit && overBudget instanceof Set && overBudget.size > 0) limitHit = { nodeId: null };
  return { meteredNano, nodes, limitHit };
}

/** How many billed calls each step was priced for, from a pricing's requestLimits (one entry per call). */
export function callsPerStep(requestLimits) {
  const calls = new Map();
  for (const l of Array.isArray(requestLimits) ? requestLimits : []) {
    if (l && l.nodeId != null) calls.set(String(l.nodeId), (calls.get(String(l.nodeId)) ?? 0) + 1);
  }
  return calls;
}

/**
 * A meter's nodes as a record keeps them: [[nodeId, usdNano as a decimal string, basis code]], then
 * the engine's error code when the step failed, then a provider server error's HTTP status (a number).
 * A "b" step charged its paid invoices has INVOICED in sixth place. A partial price has PARTIAL in seventh.
 * "" and 0 stand for absent fields. Readers take the elements they know by position.
 */
export const compactNodes = (nodes) => nodes.map((n) => [n.nodeId, n.usdNano.toString(), n.basis,
  ...(n.invoice || n.partial ? [n.code ?? "", n.status ?? 0, n.invoice ? INVOICED : "", ...(n.partial ? [PARTIAL] : [])]
    : [...(n.code ? [n.code] : []), ...(n.code && n.status ? [n.status] : [])])]);
/** A compact node charged what its own invoices took from the wallet, not its line. */
export const INVOICED = "invoice";
/** A compact node whose aggregate price covered only some of its calls. */
export const PARTIAL = "partial";
