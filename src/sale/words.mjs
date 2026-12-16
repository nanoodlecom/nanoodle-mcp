// The sale's sentences, the same on every rail. A paid run that ends without
// a result, a run a restart interrupted, a paid quote whose run deadline
// passed: the caller reads these first, before the rail's receipt. Amounts
// never appear here (a rail formats its own asset), and nothing here names
// the asset the caller paid in (the Nano wallet named below is the
// operator's, which funds models and creator payouts), so a rail moved onto
// WorkflowSale (src/sale/workflow-sale.mjs) says the same thing NEAR says.
// They were moved here unchanged from src/near-gate.mjs; callers and replays
// compare them byte for byte.
//
// The vocabulary is the one at the top of src/custom-workflow.mjs: the
// deposit is the most the caller can be charged, and it is what comes back
// when nothing ran.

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
});

/**
 * Why a paid run ended without a result. `prepError` is what a check before
 * the run refused it with, `error` what stopped it after that; `started` is
 * whether the run itself began (a funding reservation refused before it did
 * reached no model); `creatorOnly` is a funding budget that held only a
 * creator payout. A provider-payment failure has its own words (see
 * providerPaymentFailure in src/tools.mjs), which replace these.
 */
export function runFailedWords({ prepError = null, error = null, started = false, creatorOnly = false } = {}) {
  let words = prepError ? RUN_FAILED.notStarted : RUN_FAILED.incomplete;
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
 * @param {boolean} o.partialOnFailure  a failed run is charged the model cost of its finished steps
 *   (S4); without it a failed run is refunded in full, as every failure is today
 * @param {string|null} o.rateLine  "Rate locked at $3.64 per NEAR until 12:30 UTC." or null
 * @param {string} o.smallestUnit   the asset's smallest unit, for the rounding sentence ("yoctoNEAR", "0.000001 USDC")
 */
export function exactQuoteLines(o) {
  const lines = [`PAYMENT REQUIRED (${o.header}). Send exactly ${o.amount} ${o.unit} to ${o.payTo} in one transfer.`];
  const most = `never more than $${o.capUsd} (${o.capAmount} ${o.unit}): ${ESTIMATE_PHRASE}, $${o.estimateUsd}, plus 20%.`;
  if (o.allFixed) {
    lines.push(`This graph has fixed prices only: if it succeeds you pay exactly $${o.fixedUsd ?? o.capUsd} (${o.capAmountExact ? "" : "about "}${o.capAmount} ${o.unit}).`);
  } else {
    let pay = `You pay the model cost this run actually uses plus a 20% service fee, ${most}`;
    if (o.floorUsd) pay += ` You will pay at least $${o.floorUsd} (${o.floorAmount} ${o.unit}, its fixed-price steps plus 20%) and at most $${o.capUsd};${o.textSteps ? " text steps add only the tokens they use." : " the other steps add only what they use."}`;
    else if (o.textSteps) pay += " Text steps bill by the tokens they actually use, so most runs cost much less; a lower maxTokens lowers this amount.";
    lines.push(pay);
  }
  lines.push(`The last ${o.tag} ${o.unit} only identifies your payment and always comes back. Everything you are not charged returns to ${o.returnTo}, right after the run.`);
  lines.push(o.partialOnFailure
    ? "If the run fails after some steps ran, you pay only those steps' model cost, with no service fee, and you receive what they produced. If nothing ran, everything comes back."
    : "If the run fails, everything you sent comes back.");
  if (o.rateLine) lines.push(o.rateLine);
  lines.push(roundingWords(o));
  return lines;
}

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

/**
 * The receipt's sentence when a run was stopped at the quote's limit (S4 settles
 * it as failed_partial; until then such a run is refunded in full).
 * @param {{ stepName: string, limitUsd: string, paidUsd: string }} o
 */
export const limitWords = ({ stepName, limitUsd, paidUsd }) =>
  `We stopped this run before "${stepName}" because its model costs reached this quote's limit of $${limitUsd}. Our estimate was too low; that is on us. ` +
  `You pay only the model cost of the steps that finished, $${paidUsd}, with no service fee, and you receive what they produced. A new quote prices the rest.`;
