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
});

/** Progress while a paid run starts. */
export const runningWords = (tool) => `payment verified — running ${tool}`;

/** A run in progress when the server stopped: it is never run again, and what was paid goes back. */
export const INTERRUPTED = "The server restarted while this run was in progress.";

/** A paid quote whose bound call did not come before its run deadline (an ISO time). */
export const abandonedWords = (deadline) =>
  `The paid workflow was not started by ${deadline}, so it did not run and nothing was charged. The whole deposit is refunded. Request a new quote to run it.`;
