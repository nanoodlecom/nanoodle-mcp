// The meter: what each step of a run costs the caller under exact-1 terms
// (src/sale/terms.mjs), from the evidence the engine's run record holds.
//
// A step is charged what the provider reported for it. Where nothing was
// reported, the evidence decides: a step that never started, or that the
// provider refused or failed and refunds, or whose call never left this
// server, costs nothing; a call the provider accepted and that may have been
// billed (it finished, or was stopped after it was sent) is charged its line,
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
//
// Basis codes, as records keep them:
//   n not_run             never started; a local step; a note; skipped by a gate or branch
//   r reported            the provider reported its cost
//   b bound               billed with no reported cost, or with one that may cover only some
//                         of its calls: charged its line
//   p provider_refunded   the provider failed the job, and refunds failed jobs
//   h provider_refused    the provider answered with an HTTP error: nothing was generated
//   w not_billed          wallet mode: no invoice for it left the wallet
//   s not_sent            its call never left this server: refused here before it was sent
//                         (the quote's request limits, the spend limit), or no provider
//                         request left for it at all (it failed before sending one)
//   d not_delivered       finished, but its output could not be saved here

import { NODE_TYPES } from "nanoodle";
// A reported cost in nano-USD, rounded up, the way the api_key spend meter counts it; null when none.
import { reportedNano } from "../provider-costs.mjs";

export const BASIS = Object.freeze({
  not_run: "n", reported: "r", bound: "b", provider_refunded: "p", provider_refused: "h",
  not_billed: "w", not_sent: "s", not_delivered: "d",
});

/** Engine error codes for a provider that answered with an HTTP error, a refused payment, or a block. */
const PROVIDER_REFUSED = new Set(["http", "auth", "funds", "blocked", "x402"]);
/** A wallet payment whose callback returned: the transfer went out. */
const PAID = "callback-returned";
/** Codes this server gives a call it refused before sending (custom-workflow.mjs guardPricedRequests, provider-costs.mjs). */
export const NOT_SENT_CODES = new Set(["REQUEST_EXCEEDS_QUOTE", "SPEND_LIMIT_REACHED"]);

/**
 * Meter a run.
 * @param {object} o
 * @param {object} o.runResult   the engine's run record ({ nodes, errors, payments })
 * @param {Array<{nodeId, usdNano: bigint}>} o.quoted  the record's lines
 * @param {Array<{nodeId, usdNano: bigint}>|null} [o.fresh]  the same graph priced now
 * @param {Set<string>|null} [o.debited]  wallet mode: provider invoice ids debited to the run's budget
 *   (run-funding.mjs debited(): they may have left the wallet); null when the provider is paid
 *   otherwise (or this is not known), which turns the not_billed rule off
 * @param {number|null} [o.requestsSent]  provider requests that left this server during the run
 *   (custom-workflow.mjs guardPricedRequests); null when they were not counted
 * @param {Map<string, number>|null} [o.calls]  billed calls each step was priced for
 *   (callsPerStep of the run's pricing.requestLimits); a step not in it makes one
 * @param {Set<string>|null} [o.undelivered]  finished nodes whose output could not be saved here
 * @param {object} [o.graph]  the run's graph, for node types ({ nodes: [{ id, type }] })
 * @returns {{ meteredNano: bigint, nodes: Array<{ nodeId, usdNano: bigint, basis: string, code?: string }>, limitHit: { nodeId } | null }}
 */
export function meterRun({ runResult, quoted, fresh = null, debited = null, requestsSent = null, calls = null, undelivered = null, graph = null }) {
  const records = runResult && typeof runResult.nodes === "object" && runResult.nodes ? runResult.nodes : {};
  const errors = Array.isArray(runResult?.errors) ? runResult.errors : [];
  const payments = Array.isArray(runResult?.payments) ? runResult.payments : [];
  // A node id as the engine's record keys it: a graph may give an id as a number, and object keys are strings.
  const key = (id) => String(id);
  const typeOf = new Map((graph?.nodes || []).filter(Boolean).map((n) => [key(n.id), n.type]));
  const quotedLine = new Map((quoted || []).map((l) => [key(l.nodeId), BigInt(l.usdNano)]));
  const freshLine = new Map((fresh || []).map((l) => [key(l.nodeId), BigInt(l.usdNano)]));
  const lineOf = (id) => {
    const q = quotedLine.get(id), f = freshLine.get(id);
    if (q == null) return f ?? 0n;
    return f != null && f < q ? f : q;
  };
  const codeOf = (id) => errors.find((e) => e && e.nodeId != null && key(e.nodeId) === id && e.code)?.code ?? null;
  const paymentsOf = (id) => payments.filter((p) => p && p.nodeId != null && key(p.nodeId) === id);
  const wallet = debited instanceof Set;
  // Every invoice the run drew is tied to a step, or "not billed" cannot be told from "billed by another way".
  const attributed = new Set(payments.map((p) => p?.paymentId));
  const allAttributed = wallet && [...debited].every((id) => attributed.has(id));
  const walletUnbilled = (id) => allAttributed && !paymentsOf(id).some((p) => debited.has(p.paymentId));
  // The step's own invoice was paid (or, with no wallet evidence, its callback ran): money left for it.
  const invoicePaid = (id) => paymentsOf(id).some((p) => (wallet ? debited.has(p.paymentId) : p.status === "callback-failed") || p.status === PAID);
  // Steps that certainly sent a provider request: a reported price, a provider job id, an invoice.
  const sender = (id, rec) => reportedNano(rec?.costUsd) != null || rec?.runId != null || paymentsOf(id).length > 0;
  const senders = new Set(Object.entries(records).filter(([id, rec]) => rec?.started && sender(id, rec)).map(([id]) => id));
  // Each such step sent at least one request, so when they account for every request that left, a step
  // without that evidence sent none.
  const sentNone = (id) => Number.isSafeInteger(requestsSent) && requestsSent >= 0 && !senders.has(id) && requestsSent <= senders.size;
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
    const rec = records[nodeId] || null;
    const type = typeOf.get(nodeId) ?? null;
    const spec = type ? NODE_TYPES[type] : null;
    const code = rec ? codeOf(nodeId) : null;
    if (code === "SPEND_LIMIT_REACHED" && !limitHit) limitHit = { nodeId };
    const charge = (basis, usdNano = 0n) => {
      nodes.push({ nodeId, usdNano, basis, ...(code ? { code } : {}) });
      meteredNano += usdNano;
    };
    // A local step or a note calls no provider: never billed, so not listed.
    if (spec?.local || spec?.note) continue;
    if (!rec || !rec.started || (rec.status === "skipped" && !rec.skippedOnError)) {
      // Listed when the quote priced it, so the receipt can say it cost nothing.
      if (quotedLine.has(nodeId)) charge(BASIS.not_run);
      continue;
    }
    const reported = reportedNano(rec.costUsd);
    const finished = rec.status === "done" || rec.status === "gated";
    if (finished) {
      if (undelivered instanceof Set && undelivered.has(nodeId)) charge(BASIS.not_delivered);
      else if (reported != null) charge(BASIS.reported, reported);
      else if (walletUnbilled(nodeId)) charge(BASIS.not_billed);
      else if (sentNone(nodeId)) charge(BASIS.not_sent);
      else charge(BASIS.bound, lineOf(nodeId));
      continue;
    }
    // Errored, or skipped on error.
    if (code === "job-failed") charge(BASIS.provider_refunded);
    else if (reported != null) {
      // Several calls, some perhaps still on their way when the step ended: at least its line.
      const line = lineOf(nodeId);
      if (unaccounted(nodeId, code) > 0 && line > reported) charge(BASIS.bound, line);
      else charge(BASIS.reported, reported);
    }
    else if (PROVIDER_REFUSED.has(code) && !invoicePaid(nodeId)) charge(BASIS.provider_refused);
    else if (NOT_SENT_CODES.has(code)) charge(BASIS.not_sent);
    else if (walletUnbilled(nodeId)) charge(BASIS.not_billed);
    else if (sentNone(nodeId)) charge(BASIS.not_sent);
    // Stopped after the call was sent (a node or run abort, a deadline, our poll timeout), or a
    // payment that left and could not be redeemed: a dispatched call is billed even when we stop
    // waiting for it.
    else charge(BASIS.bound, lineOf(nodeId));
  }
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

/** A meter's nodes as a record keeps them: [[nodeId, usdNano as a decimal string, basis code]]. */
export const compactNodes = (nodes) => nodes.map((n) => [n.nodeId, n.usdNano.toString(), n.basis, ...(n.code ? [n.code] : [])]);
