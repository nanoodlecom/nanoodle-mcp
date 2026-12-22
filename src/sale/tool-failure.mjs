// A failed run of an operator's saved tool on the deposit terms of the Nano
// and NanoUSD rails: what the caller is charged and told.
//
// A quote that carries FAIL_TERMS was sold with TOOL_FAILURE_TERMS in its
// words, so a run that fails after steps the provider billed is charged their
// model cost, with no service fee and no author payout, never more than the
// deposit, also when no finished output came back. A quote from before
// FAIL_TERMS was sold on a full refund and still gets one. NEAR and USDC, and
// every rail's run_noodle, settle failures in the sale core instead
// (src/sale/workflow-sale.mjs settlePartial), on the same rule.
//
// These quotes keep no priced lines, so there is no estimate of ours to charge
// a step with no reported price: it costs what its own wallet invoices took,
// when those are known, else nothing.
//
// Refunded in full, as before: a run no step of which cost anything, one whose
// finished outputs this server could not save, one with no run record, and one
// a restart interrupted.

import { parseUsdNano } from "../usd.mjs";
import { meterRun } from "./meter.mjs";
import { usdOfNano } from "./terms.mjs";
import { salvageOutputs, timedOut, release } from "./salvage.mjs";
import { partialFailedWords, partialStepsOf, partialStepsWords, partialStepView, stepLabel } from "./words.mjs";
import { FAIL_TERMS } from "./failure-terms.mjs";
import { privateDetails, failedStepOf, stepOf } from "./workflow-sale.mjs";

/** The quote fields for a tool's call: only a saved workflow. humanize-comment and the built-in tools keep their own rules. */
export const failTermsFor = (tool) => (tool?.wf && !tool.builtin && !tool.humanize && !tool.pricedPerRequest ? { failTerms: FAIL_TERMS } : {});

/**
 * What a failed run is charged, or null when it is refunded in full.
 * @param {object} o
 * @param {unknown} o.error          what the registry's callTool threw (its runResult and salvage are read, then dropped)
 * @param {object} o.tool            the registry's tool ({ wf })
 * @param {string} o.depositUsd      the most the quote can charge, in USD
 * @param {Map<string, bigint>|null} [o.debited]     wallet mode: the run's paid invoices (run-funding.mjs debited())
 * @param {Set<string>|null} [o.overBudget]          wallet mode: the invoices its budget refused
 * @param {(line: string) => void} [o.note]          the operator's log: the error's own text is kept there only
 * @returns {Promise<{ costNano: bigint, capped: boolean, exact: boolean, content: Array, head: string, details: string, stepsText: string, nodes: Array } | null>}
 */
export async function failedToolCharge({ error, tool, depositUsd, debited = null, overBudget = null, note = () => {} }) {
  const rr = error && typeof error === "object" ? error.runResult : null;
  if (!rr || typeof rr !== "object") return null;
  try {
    const graph = tool?.wf?.graph;
    const meter = (undelivered) => meterRun({ runResult: rr, quoted: [], debited, undelivered, graph, overBudget });
    if (meter(null).meteredNano === 0n) return null;
    const salvaged = await salvageOutputs(error, { deliver: "sinks" });
    const finished = Object.entries(rr.nodes ?? {}).filter(([, r]) => r?.status === "done" || r?.status === "gated").map(([id]) => id);
    const undelivered = new Set(salvaged ? [...salvaged.failed].map(String) : finished);
    const delivered = [...(salvaged?.delivered ?? [])].map(String);
    // Its finished outputs could not be saved here: our fault, never the caller's.
    if (!delivered.length && undelivered.size) return null;
    const m = meter(undelivered);
    if (m.meteredNano === 0n) return null;
    const cap = parseUsdNano(depositUsd), capped = m.meteredNano > cap;
    const label = (id) => stepLabel(stepOf(graph, id));
    const names = new Map((graph?.nodes ?? []).filter(Boolean).map((n) => [String(n.id), stepOf(graph, n.id)]));
    const steps = partialStepsOf(m.nodes.map((n) => [n.nodeId, n.usdNano.toString(), n.basis, n.code ?? "", n.status ?? 0, n.invoice ? "invoice" : ""]),
      { names, limitNodeId: m.limitHit?.nodeId ?? null });
    const failedAt = failedStepOf(rr);
    note(`failure details, shown to the caller as the failed step and its status only: ${String(error.message || error).slice(0, 500)}`);
    return {
      costNano: capped ? cap : m.meteredNano, capped, exact: !m.nodes.some((n) => n.basis === "b"),
      content: salvaged?.content ?? [], nodes: steps.map(partialStepView),
      head: partialFailedWords({ step: failedAt == null ? null : label(failedAt), timedOut: timedOut(error, rr), delivered: delivered.length,
        sinksOnly: true, outputs: delivered.map(label), capped }),
      details: `Details: ${privateDetails(rr, graph, { timedOut: timedOut(error, rr), limitStep: !m.limitHit ? null : m.limitHit.nodeId == null ? "" : label(m.limitHit.nodeId) })}`,
      stepsText: partialStepsWords(steps, { capped: capped ? { modelUsd: usdOfNano(m.meteredNano), chargedUsd: usdOfNano(cap) } : null }),
    };
  } finally { release(error); }
}
