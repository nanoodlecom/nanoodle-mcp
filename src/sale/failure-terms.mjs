// What a saved tool's quote on the Nano and NanoUSD deposit terms says a failed run costs
// (src/sale/tool-failure.mjs charges it). Words only: anything may load this.

/** On a quote (`failTerms`): its failed run is charged as src/sale/tool-failure.mjs says. */
export const FAIL_TERMS = "model-cost";

/** Before payment, in every quote that carries FAIL_TERMS. */
export const TOOL_FAILURE_TERMS = "If the run fails after some steps ran, you pay only the model cost the provider billed for those steps, with no service fee, and you receive this workflow's finished outputs, if any; its other steps stay private. You pay that model cost also when no finished output comes back. If nothing was billed, the whole deposit comes back.";
/** The same for a server's instructions, beside its other terms. */
export const TOOL_FAILURE_INSTRUCTIONS = "If a saved workflow fails after payment, you pay only the model cost the provider billed for the steps that ran, with no fee, also when no finished output comes back; if nothing was billed, the whole payment is refunded.";
