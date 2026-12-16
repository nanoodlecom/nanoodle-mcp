// A failed run's finished outputs, given back to its caller.
//
// When the engine ran and the call then failed, the registry's error carries
// the run's record and a salvage() that writes what its finished steps produced
// (src/tools.mjs callTool and emitPartial). Every place that gives those
// outputs back reads them here, the same way:
//   - a paid sale settled failed_partial (src/sale/workflow-sale.mjs
//     settlePartial), which charges the steps that ran;
//   - a run nobody paid for (stage S10): a free --serve listener's run_noodle,
//     which goes through the sale core with the no-payment port, and its saved
//     tools and every stdio call, which stay on the registry's own path. These
//     return the outputs, then the error as it always was (unpaidFailure).
// Which outputs: a caller's own graph ("all") gets every finished step's; a
// workflow whose recipe is not the caller's (a saved tool, a creator-hosted
// workflow: "sinks") gets only its finished final outputs.
//
// Loads nothing that touches Nano (tests/gpl-boundary.test.mjs): stdio and a
// free listener paid by an API key use it.

import { withFreshHostedRun } from "../hosted-run.mjs";
import { unpaidFailedWords } from "./words.mjs";

/** How long a failed run's outputs may take to be saved, in a scope of their own (design 4.1). */
export const SALVAGE_MS = 60_000;

/**
 * Saves a failed run's finished outputs: `error.salvage({ deliver })`, in a
 * fresh scope with a 60-second deadline. The run's own scope has closed, and
 * may have timed out, so inside it every download would be refused. Resolves
 * to { content, delivered, failed, files }, or null when the error carries no
 * salvage (the engine never ran) or the deadline came first.
 * `unpaid`: a run nobody paid for reads only what its model steps produced,
 * and nothing a second time (tools.mjs emitPartial `unpaid`), so a failed
 * call never has this server fetch, or wait on, an address its caller chose
 * after the run itself gave up on it. A paid sale leaves it unset.
 * @param {unknown} error
 * @param {{ deliver: "all" | "sinks", unpaid?: boolean }} o
 */
export async function salvageOutputs(error, { deliver, unpaid = false }) {
  if (!error || typeof error !== "object" || typeof error.salvage !== "function") return null;
  let salvaged = null;
  const opts = unpaid ? { deliver, unpaid: true } : { deliver };
  try { await withFreshHostedRun(async () => { salvaged = await error.salvage(opts); }, SALVAGE_MS); }
  catch { /* what was saved before the deadline is kept */ }
  return salvaged;
}

/** This server's time limit stopped the run (hosted-run.mjs), read from the error's codes and the run record's, never its text. */
export function timedOut(e, runResult) {
  const TIMEOUT = "HOSTED_RUN_TIMEOUT";
  if (Array.isArray(runResult?.errors) && runResult.errors.some((r) => r?.code === TIMEOUT)) return true;
  for (let x = e, depth = 0; x && typeof x === "object" && depth < 5; x = x.cause, depth++) {
    if (x.code === TIMEOUT) return true;
  }
  return false;
}

/**
 * A failed run's error holds the engine's run record and its outputs, for the
 * settlement (tools.mjs callTool: non-enumerable runResult and salvage). Once
 * the sale is settled they are dropped, so the outputs are not kept in memory
 * by whatever still holds the error.
 */
export function release(e) {
  if (!e || typeof e !== "object") return;
  for (const k of ["runResult", "salvage"]) {
    try { if (Object.hasOwn(e, k)) e[k] = undefined; } catch { /* a frozen error keeps them */ }
  }
}

/**
 * The reply to a run nobody paid for that failed after some of its steps
 * finished: a first line that says so (words.mjs unpaidFailedWords), what
 * they produced, and the error's own text last, exactly as the reply was
 * before (src/server.mjs: the error's message). Null when there is nothing to
 * give back (the engine never ran, or no finished step had an output that
 * could be saved): the caller then throws the error as before, so such a
 * reply is unchanged. Nothing is charged or refunded here. The outputs are
 * read the unpaid way (salvageOutputs `unpaid`): an output the run already
 * failed to read, the caller's own media and an address written into the
 * graph are not read again, so such a failure answers as fast as before.
 * @param {unknown} error  what the registry's callTool threw
 * @param {{ deliver?: "all" | "sinks" }} [o]
 * @returns {Promise<{ content: Array, isError: true } | null>}
 */
export async function unpaidFailure(error, { deliver = "all" } = {}) {
  if (!error || typeof error !== "object" || typeof error.salvage !== "function") return null;
  try {
    const runResult = error.runResult && typeof error.runResult === "object" ? error.runResult : null;
    const salvaged = await salvageOutputs(error, { deliver, unpaid: true });
    if (!salvaged || !(salvaged.delivered instanceof Set) || salvaged.delivered.size === 0 || !Array.isArray(salvaged.content)) return null;
    return {
      content: [
        { type: "text", text: unpaidFailedWords({ timedOut: timedOut(error, runResult), sinksOnly: deliver === "sinks" }) },
        ...salvaged.content,
        { type: "text", text: String(error.message || error) },
      ],
      isError: true,
    };
  } finally {
    release(error);
  }
}

/**
 * A tool call handler nobody pays for (stdio, and a free --serve listener's
 * saved tools): what `callTool` answers, or, when the run failed after some
 * steps finished, unpaidFailure's reply in place of the error. `deliverFor`
 * picks the outputs by the call: "all" for run_noodle (the caller's own
 * graph), "sinks" for a saved tool.
 * @param {(params: object, ctx?: object) => Promise<object>} callTool
 */
export function withUnpaidSalvage(callTool) {
  return async (params, ctx) => {
    try {
      return await callTool(params, ctx);
    } catch (e) {
      const deliver = params && typeof params === "object" && params.name === "run_noodle" ? "all" : "sinks";
      const answer = await unpaidFailure(e, { deliver });
      if (answer) return answer;
      throw e;
    }
  };
}
