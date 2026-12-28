// The sale's sentences, the same on every rail. A paid run that ends without
// a result, a run a restart interrupted, a paid quote whose run deadline
// passed: the caller reads these first, before the rail's receipt. Amounts
// never appear here (a rail formats its own asset), and nothing here names
// the asset the caller paid in (the Nano wallet named below is the
// operator's, which funds models and creator payouts), so a rail moved onto
// WorkflowSale (src/sale/workflow-sale.mjs) says the same thing NEAR says.
// They were moved here unchanged from src/near-gate.mjs; callers and replays
// compare them byte for byte. The exact-1 sentences further down carry
// amounts and step names.
//
// The vocabulary is the one at the top of src/custom-workflow.mjs: the
// deposit is the most the caller can be charged, and it is what comes back
// when nothing ran.

import { PROVIDER_ERROR_CODES, BASIS, INVOICED, PARTIAL } from "./meter.mjs";
import { usdOfNano } from "./terms.mjs";
import { FEE_WAIVED_WORDS, LOST_FILE_TERMS, feeWaivedWords, noFeeBecause, failedStepsWords, boundStepsWords, boundBasis } from "../custom-workflow.mjs";

export { FEE_WAIVED_WORDS, LOST_FILE_TERMS, feeWaivedWords, noFeeBecause, failedStepsWords };

/** The reply's first line when a paid run ends without a result, by what stopped it. */
export const RUN_FAILED = Object.freeze({
  // A check before the run refused it: no model was called.
  notStarted: "The run did not start, so no model work was done. The full deposit is being returned. Request a new quote to try again.",
  // The run stopped part way: what the provider already billed is the operator's.
  incomplete: "The run did not complete. Provider costs already incurred are the operator's, not yours; you can try again with a new quote.",
  QUOTE_BUDGET_EXCEEDED: "The current model estimate exceeds this quote's budget. No model work started. The full deposit is being returned. Request a new quote to try again.",
  QUOTED_WORKFLOW_CHANGED: "The saved workflow changed after this quote. The full deposit is being returned.",
  QUOTED_GRAPH_CHANGED: "The workflow these arguments price to now is not the workflow this quote priced. No model work started. The full deposit is being returned. Request a new quote to try again.",
  // The run's funding reservation was refused before any model was called.
  creatorUnfunded: "The shared Nano wallet cannot cover the creator payout. No model work started. The full deposit is being returned.",
  unfunded: "The shared Nano wallet that pays the model provider cannot fund this run right now. No model work started. The full deposit is being returned. Try again later with a new quote.",
  RESULT_WRITE_FAILED: "The result could not be saved. The full deposit is being returned.",
  // Exact-1 only: the same graph would cost more today than the quote it was sold on.
  PRICE_ROSE: "Prices rose since your quote, so nothing ran and everything you sent is being returned. Ask for a new quote.",
  // Exact-1 only: the run stopped part way, and no step that ran costs the caller anything (src/sale/meter.mjs).
  nothingBilled: "The run did not complete, and no step that ran costs you anything, so nothing is charged and everything you sent is being returned. You can try again with a new quote.",
  // Exact-1 only, a quote from before 0.11 for a workflow whose recipe is not the caller's: sold on a full refund when nothing came back.
  noOutputs: "The run did not complete and returned none of this workflow's finished outputs, so nothing is charged and everything you sent is being returned; its other steps stay private. You can try again with a new quote.",
});

/**
 * Why a paid run ended without a result. `prepError` is what a check before
 * the run refused it with, `error` what stopped it after that; `started` is
 * whether the run itself began (a funding reservation refused before it did
 * reached no model); `creatorOnly` is a funding budget that held only a
 * creator payout. A provider-payment failure has its own words (see
 * providerPaymentFailure in src/tools.mjs), which replace these. `exact`: an
 * exact-1 run that stopped part way and is refunded in full charges nothing
 * for any step that ran (one that did is settled failed_partial instead).
 */
export function runFailedWords({ prepError = null, error = null, started = false, creatorOnly = false, exact = false, noOutputs = false } = {}) {
  let words = prepError ? RUN_FAILED.notStarted : exact ? (noOutputs ? RUN_FAILED.noOutputs : RUN_FAILED.nothingBilled) : RUN_FAILED.incomplete;
  if (prepError?.code === "QUOTE_BUDGET_EXCEEDED") {
    words = RUN_FAILED.QUOTE_BUDGET_EXCEEDED;
  } else if (prepError?.code === "QUOTED_WORKFLOW_CHANGED") {
    words = RUN_FAILED.QUOTED_WORKFLOW_CHANGED;
  } else if (prepError?.code === "QUOTED_GRAPH_CHANGED") {
    words = RUN_FAILED.QUOTED_GRAPH_CHANGED;
  } else if (prepError?.code === "PRICE_ROSE") {
    words = RUN_FAILED.PRICE_ROSE;
  } else if (!started && creatorOnly && error?.code === "FUNDING_INSUFFICIENT") {
    words = RUN_FAILED.creatorUnfunded;
  } else if (!started && error?.code === "FUNDING_INSUFFICIENT") {
    words = RUN_FAILED.unfunded;
  } else if (error?.code === "RESULT_WRITE_FAILED") {
    words = RUN_FAILED.RESULT_WRITE_FAILED;
  }
  return words;
}

/** The closing advice of an exact-1 refund's first line (RUN_FAILED.nothingBilled and .noOutputs). */
const TRY_AGAIN = " You can try again with a new quote.";

/**
 * An exact-1 refund's first line with what stopped the run (`why`, a provider-payment failure's own
 * words) said before its closing advice to try again: the outcome, then its cause, then what to do.
 * A first line that does not close with that advice gets `why` after it.
 */
export const withCause = (words, why) => (words.endsWith(TRY_AGAIN)
  ? `${words.slice(0, -TRY_AGAIN.length)} ${why}${TRY_AGAIN}`
  : `${words} ${why}`);

/**
 * What each check before a paid run says when it refuses it. They reach the
 * caller as the failure's details ("Details: ..."), after the words above.
 */
export const CHECK_REFUSED = Object.freeze({
  QUOTED_WORKFLOW_CHANGED: "The saved workflow changed after this quote.",
  QUOTED_GRAPH_CHANGED: "The priced call differs from the quoted one.",
  QUOTE_BUDGET_EXCEEDED: "The current model estimate needs a larger deposit than this quote's.",
  FUNDING_BUDGET_EXCEEDED: "The current model estimate exceeds the budget of this quote.",
  RESULT_WRITE_FAILED: "The checkout result could not be saved.",
  PRICE_ROSE: "The models in this graph cost more today than the most this quote was sold on.",
  // A record whose terms this server does not know, or an exact-1 record missing what it is settled from.
  QUOTE_UNREADABLE: "This quote's stored terms could not be read, so it was not run.",
});

/** Progress while a paid run starts. */
export const runningWords = (tool) => `payment verified — running ${tool}`;

/** A run in progress when the server stopped: it is never run again, and what was paid goes back. */
export const INTERRUPTED = "The server restarted while this run was in progress.";

/** A paid quote whose bound call did not come before its run deadline (an ISO time). */
export const abandonedWords = (deadline) =>
  `The paid workflow was not started by ${deadline}, so it did not run and nothing was charged. The whole deposit is refunded. Request a new quote to run it.`;

/**
 * The sentences above as a rail says them whose exact-1 caller sends more than the most it can be
 * charged (the Nano rail's quote: the cap and a tag on top that always comes back), so "the
 * deposit" would name less than what is returned: everything sent is. Every other word is the
 * same; NEAR says the sentences as they are.
 */
const DEPOSIT_RETURNED = [
  ["The full deposit is being returned.", "Everything you sent is being returned."],
  ["The whole deposit is refunded.", "Everything you sent is refunded."],
];
export const everythingSentWords = (text) => (typeof text !== "string" ? text
  : DEPOSIT_RETURNED.reduce((t, [deposit, sent]) => t.split(deposit).join(sent), text));

/* ------------------------------------------------------------------ */
/* exact-1 (src/sale/terms.mjs): the two-number quote and the receipts */
/* ------------------------------------------------------------------ */
//
// Unlike the sentences above, these carry amounts: the rail formats each one
// in its asset (`unit`: "NEAR", "USDC") and passes the text. USD amounts are
// exact decimals (terms.mjs usdOfNano), so what the quote says is what the
// terms compute.

/**
 * What the estimate is, in the quote's words. The one place the quote
 * describes where E came from, so a change of estimator is a change here
 * (owner question Q1): it is "the most these models can cost", a bound.
 */
export const ESTIMATE_PHRASE = "the most these models can cost for this graph";

/** "12:30 UTC" for an epoch-ms time. */
const utcClock = (ms) => new Date(ms).toISOString().slice(11, 16) + " UTC";

/**
 * The money paragraph of an exact-1 quote, one sentence group per line.
 * @param {object} o
 * @param {string} o.header         "NEAR testnet", "USDC on NEAR mainnet"
 * @param {string} o.unit           the asset's symbol
 * @param {string} o.amount         the exact amount to send
 * @param {string} o.payTo
 * @param {string} o.capUsd         most you can be charged, USD (E + 20%)
 * @param {string} o.capAmount      the same in the asset, rounded up to the grid shown
 * @param {boolean} [o.capAmountExact]  capAmount is the charge itself, not rounded up for display
 *   (a fixed-price graph then pays exactly that; otherwise "about" it)
 * @param {string} [o.fixedUsd]     what a graph of fixed prices only pays, in USD: the worth of the
 *   amount it is charged (terms.mjs exactQuoteMoney fixedUsdNano); capUsd when not given
 * @param {string} o.estimateUsd    E
 * @param {string|null} o.floorUsd  least a successful run is charged (fixed-price steps + 20%), never above
 *   what the least amount charged in the asset is worth (exactQuoteMoney floorUsdNano), or null
 * @param {string|null} o.floorAmount
 * @param {boolean} o.allFixed      every step has a fixed price and none can be skipped
 * @param {boolean} o.textSteps     some step bills by the tokens it uses
 * @param {string} o.tag            the tag (identifies the payment, always comes back)
 * @param {string} o.returnTo       "the account that paid, in NEAR"
 * @param {boolean} o.partialOnFailure  a run that fails after some steps ran is charged their model cost
 *   with no fee (failed_partial, as every exact-1 quote is sold); false says a failed run is refunded in full
 * @param {boolean} [o.sinksOnly]   a workflow whose recipe is not the caller's (a creator-hosted
 *   workflow, an operator's saved tool): a failed run returns only its finished outputs, and is
 *   charged its steps' model cost also when none finished (failureWords)
 * @param {string|null} o.rateLine  "Rate locked at $3.64 per NEAR until 12:30 UTC." or null
 * @param {string} o.smallestUnit   the asset's smallest unit, for the rounding sentence ("yoctoNEAR", "0.000001 USDC")
 */
export function exactQuoteLines(o) {
  const lines = [`PAYMENT REQUIRED (${o.header}). Send exactly ${o.amount} ${o.unit} to ${o.payTo} in one transfer.`];
  const most = `never more than $${o.capUsd} (${o.capAmount} ${o.unit}): ${ESTIMATE_PHRASE}, $${o.estimateUsd}, plus 20%.`;
  if (o.allFixed) {
    lines.push(`This graph has fixed prices only: if it succeeds with every file collected you pay exactly $${o.fixedUsd ?? o.capUsd} (${o.capAmountExact ? "" : "about "}${o.capAmount} ${o.unit}).`);
  } else {
    let pay = `You pay the model cost this run actually uses plus a 20% service fee, ${most}`;
    if (o.floorUsd) pay += ` When every file is collected you will pay at least $${o.floorUsd} (${o.floorAmount} ${o.unit}, its fixed-price steps plus 20%) and at most $${o.capUsd};${o.textSteps ? " text steps add only the tokens they use." : " the other steps add only what they use."}`;
    else if (o.textSteps) pay += " Text steps bill by the tokens they actually use, so most runs cost much less; a lower maxTokens lowers this amount.";
    lines.push(pay);
  }
  lines.push(`The last ${o.tag} ${o.unit} only identifies your payment and always comes back. Everything you are not charged returns to ${o.returnTo}, right after the run.`);
  lines.push(o.partialOnFailure ? failureWords({ sinksOnly: o.sinksOnly }) : "If the run fails, everything you sent comes back.");
  lines.push(LOST_FILE_TERMS);
  if (o.rateLine) lines.push(o.rateLine);
  lines.push(roundingWords(o));
  return lines;
}

/**
 * What an exact-1 quote says, before payment, about a run that fails after
 * some steps ran (failed_partial). A caller's own graph returns what every
 * finished step produced. A workflow whose recipe is not the caller's (a
 * creator-hosted workflow, an operator's saved tool) keeps its steps private:
 * it returns only its finished outputs. Its model cost is charged also when
 * none finished: the provider billed us for it, and the quote says so.
 */
export const failureWords = ({ sinksOnly = false } = {}) => (sinksOnly
  ? `If the run fails after some steps ran, you pay only the model cost of the steps that ran, with no service fee, and you receive this workflow's finished outputs, if any; its other steps stay private. You pay that model cost also when no finished output comes back. ${FAILED_STEP_TERMS}`
  : `If the run fails after some steps ran, you pay only those steps' model cost, with no service fee, and you receive what they produced. ${FAILED_STEP_TERMS}`);

/** What a failed step itself costs: what the provider billed us for it. */
const FAILED_STEP_TERMS = "A failed step costs you what the provider billed us for it; if it was paid for or accepted but no price was stated, our own estimate; otherwise nothing. If no step cost anything, everything comes back.";

/**
 * Structured `price.onFailure` of an exact-1 quote (design 3.8), by the same
 * rule as failureWords.
 */
export const onFailureTerms = ({ sinksOnly = false } = {}) => (sinksOnly
  ? "model cost of the steps that ran, no fee, also when no finished output is returned"
  : "model cost of the steps that ran, no fee");

/** Structured `price.onLostFile` beside it (LOST_FILE_TERMS): what `minUsd` and the payment's least charge do not cover. */
export const ON_LOST_FILE = "model cost, no fee";

/**
 * How dollar figures become amounts in the asset (terms.mjs chargeOf): whole
 * units, the cost rounded up and the fee down, so a charge is within one unit of
 * its dollar figure either way; and the figures shown round outward.
 */
export const roundingWords = ({ unit, smallestUnit }) =>
  `Dollar amounts convert to ${unit} at the locked rate in whole ${smallestUnit}: the model cost rounds up and the 20% fee rounds down, so a charge is less than one unit away from its dollar figure; the most in ${unit} shown here is rounded up and the least rounded down.`;

/**
 * "Rate locked at $3.64 per NEAR until 12:30 UTC." With a swap margin the
 * amounts use a worse rate than the market's, and the line says which:
 * `margin` is the rail's own words for it ("; swap margin 5%: NEAR amounts use
 * 1 NEAR = $3.466666667"), the same as its deposit-1 rate line.
 */
export const rateLockedWords = ({ usdPerUnit, unit, until, margin = "" }) =>
  `Rate locked at $${usdPerUnit} per ${unit} until ${utcClock(until)}${margin}.`;

/**
 * The receipt's sentence when the models cost more than the quote's bound: the
 * estimate was wrong, and the caller does not pay for that.
 * @param {{ modelUsd: string, estimateUsd: string, chargedUsd: string, capped: boolean }} o
 */
export function overrunWords({ modelUsd, estimateUsd, chargedUsd, capped }) {
  const first = `These models cost $${modelUsd}, more than the $${estimateUsd} we quoted as their most.`;
  return capped
    ? `${first} That is our estimate's error: you pay $${chargedUsd}, the most this quote allows, and we cover the rest.`
    : `${first} That is our estimate's error, and the charge stays within what this quote allows.`;
}

/* ------------------------------------------------------------------ */
/* exact-1: a run that failed after billable steps ran (failed_partial) */
/* ------------------------------------------------------------------ */
//
// The caller pays the model cost of the steps that ran (src/sale/meter.mjs),
// with no service fee, never more than the most they can be charged, and
// receives what those steps produced; the rest of what they sent comes back.
// These sentences say which steps ran and what each cost, which step failed
// and why, and where the outputs are; the rail's receipt says what was
// charged and returned. A step is named by its own name only: what it
// failed with in the provider's or the caller's words is never kept here.

/**
 * How these sentences name a step: its name in quotes when it has its own,
 * else its id and type (an unnamed step's name is its type, and two unnamed
 * steps of one type must still read apart).
 * @param {{ nodeId: string, name?: string|null, type?: string|null }} step
 */
export function stepLabel({ nodeId, name = null, type = null }) {
  const clip = (s) => String(s).replace(/[\u0000-\u001f"]/g, " ").trim().slice(0, 100);
  if (typeof name === "string" && name.trim() && name !== type && name !== nodeId) return `"${clip(name)}"`;
  return `step ${clip(nodeId)}${type ? ` (${clip(type)})` : ""}`;
}

/**
 * The reply's first line when an exact-1 run failed after billable steps ran.
 * @param {object} o
 * @param {string|null} o.step   the label (stepLabel) of the step it failed at, or null when none did
 * @param {boolean} [o.timedOut] this server's time limit stopped it
 * @param {number} o.delivered   how many steps' outputs follow
 * @param {boolean} [o.sinksOnly] a workflow whose recipe is not the caller's (a creator-hosted workflow,
 *   an operator's saved tool): only its finished outputs are returned, never its other steps'
 * @param {string[]} [o.outputs]  sinksOnly: the labels (stepLabel) of the outputs that follow
 * @param {boolean} [o.capped]    the steps' model cost was more than this quote allows, so the charge is capped
 */
export function partialFailedWords({ step = null, timedOut = false, delivered = 0, sinksOnly = false, outputs = [], capped = false }) {
  const where = failedWhere({ step, timedOut });
  const named = outputs.length ? `: you receive ${listWords(outputs)}, below` : ", below";
  const what = sinksOnly
    ? (delivered > 0 ? ` This workflow returns only its finished outputs, and its other steps stay private${named}.`
      : " No finished output of this workflow came back; its steps stay private, and what each one cost is listed below.")
    : delivered > 0 ? " What the finished steps produced is below." : " No finished step had an output we could return.";
  const pay = capped ? " You pay the model cost of the steps that ran, with no service fee, capped at the most this quote allows,"
    : " You pay only the model cost of the steps that ran, with no service fee,";
  return `${where}${what}${pay} and everything else you sent comes back.`;
}

/** Where a run stopped, the first sentence of a failed run's reply: this server's time limit, or the step it failed at. */
const failedWhere = ({ step = null, timedOut = false }) => (timedOut
  ? `The run stopped at this server's time limit${step ? ` while ${step} was running` : ""}.`
  : `The run failed${step ? ` at ${step}` : ""}.`);

/* ------------------------------------------------------------------ */
/* a failed run nobody paid for: a free --serve listener, stdio (S10)  */
/* ------------------------------------------------------------------ */
//
// No money moves, so nothing here says what was charged: a free listener's
// operator pays its model provider, and a stdio user pays their own. The
// reply gives back what the finished steps produced (src/sale/salvage.mjs),
// then the run's own error, which names the step that failed and the steps
// that never ran, as it always has.

/**
 * The first line of such a reply, before the outputs.
 * @param {{ timedOut?: boolean, sinksOnly?: boolean }} o  `timedOut`: this server's time limit
 *   stopped the run; `sinksOnly`: a saved tool, which returns only its finished outputs, never
 *   its other steps' (src/tools.mjs emitPartial "sinks")
 */
export const unpaidFailedWords = ({ timedOut = false, sinksOnly = false } = {}) =>
  `${timedOut ? "The run stopped at this server's time limit" : "The run did not complete"}, but ` +
  (sinksOnly ? "some of this workflow's outputs finished: they are below." : "some of its steps finished: what they produced is below.") +
  " The error comes last.";

/**
 * On the receipt of a run that finished: the steps the provider billed though they failed, and those
 * charged at our own estimate or invoice because it reported no price. "" when there are none.
 * @param {Array} steps  partialStepsOf the settlement's nodes
 */
export function finishedStepsWords(steps) {
  const view = (st) => ({ nodeId: st.nodeId, usd: st.usd, ...(st.name && st.name !== st.type && { name: st.name }),
    ...(st.invoiced && { invoiced: true }), ...(st.partial && { partial: true }), ...(st.code && { failed: true }) });
  const charged = steps.filter((st) => st.usd !== "0"), bound = charged.filter((st) => st.basis === "b").map(view);
  return failedStepsWords({ failed: charged.filter((st) => st.basis === "r" && st.code).map(view) })
    + (bound.length ? boundStepsWords({ billedAs: "metered", exact: false, bound }) : "");
}

/** At most this many names in one list; the rest are counted. */
const LISTED = 10;

/** "a", "a and b", "a, b and c"; past LISTED names, "… and 3 more". */
function listWords(items) {
  const shown = items.slice(0, LISTED), more = items.length - shown.length;
  const all = more > 0 ? [...shown, `${more} more`] : shown;
  return all.length < 2 ? all.join("") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
}

/**
 * The reply's first line when a run was stopped at the quote's limit: the
 * api_key spend meter, or a wallet invoice the run's budget refused. Settled
 * failed_partial like any other failure after billable steps ran.
 * @param {{ step?: string|null, stepName?: string|null, limitUsd: string, paidUsd: string, modelUsd?: string|null, refused?: boolean, outputs?: string[]|null }} o
 *   `step` as stepLabel gives it (or, as stage S3 called it, `stepName`, a bare name that is quoted
 *   here); `paidUsd` the model cost charged; `modelUsd`, given when the charge was capped, the
 *   model cost of the steps that ran, which is more than the charge. `refused`: the step was
 *   refused before it was paid for, because paying for it would have taken the run past the limit
 *   (a wallet invoice the run's budget refused); the costs so far had not reached the limit. Without
 *   it, the costs reported so far had reached it (the api_key spend meter). `outputs`: a workflow
 *   whose recipe is not the caller's returns only its finished outputs, named here (stepLabel).
 *   `rateMoved`: the step's invoice fitted the limit in dollars, but the XNO this server pays its
 *   models with fell in price after the quote, so the XNO the quote set aside for them could not pay
 *   for it (src/run-funding.mjs rateMoved). Not the estimate's error, and said so.
 */
export function limitWords({ step = null, stepName = null, limitUsd, paidUsd, modelUsd = null, refused = false, outputs = null, rateMoved = false }) {
  const why = limitWhy({ before: step ?? (stepName ? `"${stepName}"` : "its next step"), limitUsd, refused, rateMoved });
  // A workflow whose recipe is not the caller's returns only its finished outputs (partialFailedWords).
  const receive = outputs == null ? "what they produced"
    : !outputs.length ? "no finished output, because none was made; this workflow's steps stay private"
    : `this workflow's finished outputs, ${listWords(outputs)}; its other steps stay private`;
  return `${why} ${rateMoved ? RATE_MOVED_OURS : ESTIMATE_LOW_OURS} ` + (modelUsd != null
    ? `You pay $${paidUsd}, the most this quote allows (the steps that ran cost $${modelUsd} in models), with no service fee, and you receive ${receive}. A new quote prices the rest.`
    : `You pay only the model cost of the steps that finished, $${paidUsd}, with no service fee, and you receive ${receive}. A new quote prices the rest.`);
}

/**
 * Why the quote's limit stopped a run (limitWords): the costs reported so far reached it, paying
 * for the next step would have passed it, or (`rateMoved`) the XNO set aside for the run's models
 * no longer paid for that step at the price XNO had fallen to.
 */
const limitWhy = ({ before, limitUsd, refused, rateMoved = false }) => (rateMoved
  ? `We stopped this run before ${before}: the XNO this server pays its models with fell in price after your quote, so the XNO the quote set aside for this run's models could no longer pay for that step, and it was not run.`
  : refused
    ? `We stopped this run before ${before}: paying for that step would have taken this run's model costs past this quote's limit of $${limitUsd}, so it was not run.`
    : `We stopped this run before ${before} because its model costs reached this quote's limit of $${limitUsd}.`);
/**
 * A failed_partial reply's details when the XNO price fell after the quote and so stopped the run
 * (limitWords `rateMoved`): the step's own error says only that its payment to the model provider
 * did not complete, which reads as a provider failure. The operator log keeps that error.
 */
export const rateMovedDetails = (step) =>
  `${step ?? "The next step"} was not run: its price fitted this quote in dollars, but the XNO set aside for this run's models no longer covered it after the XNO price fell, so it was never paid for or sent.`;

/** Whose the stop is: an estimate that was too low, or a rate that moved; ours either way. */
const ESTIMATE_LOW_OURS = "Our estimate was too low; that is on us.";
const RATE_MOVED_OURS = "That is on us, not on what you were quoted.";

/**
 * The reply's first line when the quote's limit stopped a run that is then
 * refunded in full (not settled failed_partial): no step that ran costs the
 * caller anything. Said as the limit, never as a provider payment that did
 * not complete: the run's own budget refused it.
 * @param {{ step?: string|null, limitUsd: string, refused?: boolean, noOutputs?: boolean, rateMoved?: boolean }} o  as limitWords takes them
 */
export function limitRefundWords({ step = null, limitUsd, refused = false, noOutputs = false, rateMoved = false }) {
  const back = noOutputs ? "It returned none of this workflow's finished outputs, so nothing is charged and everything you sent is being returned; its other steps stay private."
    : "No step that ran costs you anything, so nothing is charged and everything you sent is being returned.";
  return `${limitWhy({ before: step ?? "its next step", limitUsd, refused, rateMoved })} ${rateMoved ? RATE_MOVED_OURS : ESTIMATE_LOW_OURS} ${back} You can try again with a new quote.`;
}

/** A compact node's provider server error status (src/sale/meter.mjs compactNodes), or null. */
export const serverStatusOf = (n) => (Number.isSafeInteger(n[4]) && n[4] >= 500 && n[4] <= 599 ? n[4] : null);

/**
 * A failed_partial settlement's steps for partialStepsWords, from the compact nodes a record
 * keeps (src/sale/meter.mjs compactNodes): each with what it costs the caller and why, named
 * as `names` (step id → { name, type }, the run's progress view) names it, else by its id.
 * `limitNodeId`: the step the run was stopped before at the quote's limit; `limitRate`: it was
 * stopped because the XNO price fell after the quote (the record's limitHit.rateMoved), not
 * because the limit was reached. Odd entries are skipped.
 */
export function partialStepsOf(nodes, { names = new Map(), limitNodeId = null, limitRate = false } = {}) {
  if (!Array.isArray(nodes)) return [];
  return nodes.filter((n) => Array.isArray(n) && typeof n[0] === "string" && typeof n[1] === "string" && /^[0-9]{1,30}$/.test(n[1]) && typeof n[2] === "string")
    .map((n) => {
      const [nodeId, nano, basis, code] = n; // code "": none (meter.mjs compactNodes INVOICED)
      const step = { nodeId, name: names.get(nodeId)?.name ?? null, type: names.get(nodeId)?.type ?? null };
      return { ...step, label: stepLabel(step), usd: usdOfNano(BigInt(nano)), basis, code: typeof code === "string" && code ? code : null,
        status: typeof code === "string" ? serverStatusOf(n) : null, limit: nodeId === limitNodeId, ...(n[5] === INVOICED && { invoiced: true }),
        ...(n[6] === PARTIAL && { partial: true }),
        ...(nodeId === limitNodeId && limitRate === true && { rateMoved: true }) };
    });
}

/** Basis codes as a record keeps them (src/sale/meter.mjs), by name for a structured receipt. */
const BASIS_NAME = Object.fromEntries(Object.entries(BASIS).map(([name, code]) => [code, name]));

/** One step of partialStepsOf as a structured receipt lists it. */
export const partialStepView = (st) => ({ nodeId: st.nodeId, ...(st.name && st.name !== st.type && { name: st.name }), usd: st.usd,
  basis: BASIS_NAME[st.basis] ?? st.basis, ...(st.code && { code: st.code }), ...(st.status && { httpStatus: st.status }),
  ...(st.invoiced && { chargedAt: "provider_invoice" }), ...(st.partial && { partial: true }), ...(st.limit && { limitHit: true }) });

/**
 * What each step of a failed_partial run costs the caller, in one sentence
 * group, from the settlement's steps (src/sale/meter.mjs basis codes). Every
 * step charged at the most it can cost says why here, so the receipt that
 * follows does not say it again.
 * The reply's first line already says the caller pays only the steps' model
 * cost with no service fee (partialFailedWords, limitWords), so this one
 * only lists it.
 * @param {Array<{ label: string, usd: string, basis: string, code?: string|null, status?: number|null, limit?: boolean, rateMoved?: boolean }>} steps
 *   `code` is the engine's error code when the step failed, `status` the HTTP status of a provider
 *   server error (5xx); `limit` marks the step the run was stopped before at the quote's limit,
 *   and `rateMoved` that it was stopped because the XNO price fell (partialStepsOf `limitRate`)
 * @param {{ capped?: { modelUsd: string, chargedUsd: string|null } | null }} [o]  given when the
 *   steps' model cost (`modelUsd`, their sum) was more than this quote allows: the caller pays only
 *   `chargedUsd` of it (null when the record's rate cannot be read), and the sentence says so
 */
export function partialStepsWords(steps, { capped = null } = {}) {
  const paid = [], free = [];
  let notRun = 0;
  for (const st of steps) {
    switch (st.basis) {
      case "r": {
        if (!st.code) paid.push(`${st.label} $${st.usd}`);
        else if (st.usd === "0") free.push(`${st.label} failed and the provider billed nothing for it, so it costs you nothing`);
        else paid.push(`${st.label} $${st.usd}, which the provider billed ${st.code === "download" ? "though its file could not be collected"
          : PROVIDER_ERROR_CODES.has(st.code) ? `though it failed there${st.status ? ` (HTTP ${st.status})` : ""}` : "though the step did not finish"}`);
        break;
      }
      // Charged its line: the provider was paid for the request, or had accepted it, before it failed
      // (wallet mode: its invoice had left the wallet), or the run stopped after the request was sent.
      // The provider stated no price, so the figure is ours, and says so.
      case "b": if (st.usd === "0") { free.push(`the provider reported no price for ${st.label}, so it costs you nothing`); break; }
        paid.push((!st.code ? `the provider reported ${st.partial ? "no full price" : "no price"} for ${st.label}`
        : PROVIDER_ERROR_CODES.has(st.code) ? `${st.label} failed at the provider after the request was paid for or accepted, without stating its full price`
          : `${st.label} stopped after the provider accepted it, before its full price was stated`) +
        `, so it is charged at ${boundBasis(st)}, $${st.usd}`); break;
      case "p": free.push(`${st.label} failed at the provider, which refunds failed jobs, so it costs you nothing`); break;
      case "h": free.push(st.limit && st.rateMoved ? `${st.label} was not run, because the XNO this server pays its models with fell in price after your quote, so it costs you nothing`
        : st.limit ? `${st.label} was stopped at this quote's limit before it was paid for, so it costs you nothing`
        : st.status ? `${st.label} failed at the provider (HTTP ${st.status}), which stated no charge for it, so it costs you nothing`
          : `${st.label} was refused by the provider, so it costs you nothing`); break;
      // Wallet mode, with the engine's payment code: the step's own payment failed here, before the
      // wallet's send went out (src/sale/meter.mjs), which is this server's doing, not the provider's.
      case "w": free.push(/^x402/.test(st.code ?? "") ? `${st.label} could not be paid for by this server, so it costs you nothing`
        : `${st.label} was never paid for, so it costs you nothing`); break;
      case "s": free.push(st.limit && st.rateMoved ? `${st.label} was not run, because the XNO this server pays its models with fell in price after your quote, so it costs you nothing`
        : st.limit ? `${st.label} was stopped at this quote's limit before its request was sent, so it costs you nothing`
        : `${st.label} never sent its request, so it costs you nothing`); break;
      case "d": free.push(`${st.label} finished but we could not save its output, so it costs you nothing`); break;
      default: notRun++;
    }
  }
  if (notRun) free.push("steps that never started cost nothing");
  // Capped: the figures above add up to more than the charge, so say what the caller pays of them.
  const head = capped
    ? `The model cost of the steps that ran: ${paid.length ? paid.join("; ") : "nothing"}` +
      `${paid.length > 1 ? `; together $${capped.modelUsd}` : ""}, of which you pay only ` +
      `${capped.chargedUsd != null ? `$${capped.chargedUsd}, ` : ""}the most this quote allows.`
    : `The model cost of the steps that ran: ${paid.length ? paid.join("; ") : "nothing"}.`;
  if (!free.length) return head;
  const tail = free.join("; ");
  return `${head} ${tail[0].toUpperCase()}${tail.slice(1)}.`;
}

/**
 * A failed_partial reply's sentence when the steps that ran cost more than
 * the quote's bound for the whole graph (E): as overrunWords says on a
 * success, the estimate was wrong, and the caller does not pay for that. The
 * charge is their model cost with no fee, never more than the most the quote
 * allows.
 * @param {{ modelUsd: string, estimateUsd: string, chargedUsd?: string|null, capped: boolean }} o
 *   `chargedUsd`: what the caller pays, when capped (null when the record's rate cannot be read)
 */
export function partialOverrunWords({ modelUsd, estimateUsd, chargedUsd = null, capped }) {
  const first = `The steps that ran cost $${modelUsd} in models, more than the $${estimateUsd} we quoted as the most this graph's models can cost.`;
  return capped
    ? `${first} That is our estimate's error: you pay ${chargedUsd != null ? `$${chargedUsd}, ` : ""}the most this quote allows, and we cover the rest.`
    : `${first} That is our estimate's error, and the charge, their model cost with no service fee, stays within what this quote allows.`;
}

/** Where a failed_partial reply's outputs can be read again. */
export const PARTIAL_KEPT = "Repeat this call with the same _payment_id within 24 hours to see these outputs and this receipt again. Do not pay again.";

/** While a failed_partial settlement waits for its last steps (the refund, the final status). */
export const PARTIAL_PENDING = "Your run failed after some steps ran, and their charge is recorded. The return of the rest of your payment is being finalized: call again with the same arguments and _payment_id to receive what those steps produced and the receipt. Do not pay again.";
/** PARTIAL_PENDING for a workflow whose recipe is not the caller's: it returns only its finished outputs. */
export const PARTIAL_PENDING_SINKS = "Your run failed after some steps ran, and their charge is recorded. The return of the rest of your payment is being finalized: call again with the same arguments and _payment_id to receive this workflow's finished outputs, if any, and the receipt. Do not pay again.";
