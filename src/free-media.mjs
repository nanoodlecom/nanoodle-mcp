import { NODE_TYPES } from "nanoodle";
import { NODE_POLICY, pricingVocabulary } from "./custom-workflow.mjs";
import { isHostedMediaType } from "./media-policy.mjs";

const HELPERS = new Set(["text", "choice", "join", "comment"]);

/**
 * Only a checked workflow made entirely of local media steps and their
 * helpers may run without a sale. Never infer this from a zero price. For
 * example a missing model price, or a provider that currently charges $0,
 * must still take the ordinary quote path. Lip Sync calls a provider.
 */
export function isFreeMediaGraph(graph, metadata = graph?.x402) {
  // As in wallet.authorAddress, a blank optional author field names nobody.
  const author = metadata?.author;
  if (author != null && (typeof author !== "string" || author.trim() !== "")) return false;
  if (!Array.isArray(graph?.nodes)) return false;
  let media = false;
  for (const node of graph.nodes) {
    const type = node?.type;
    if (typeof type !== "string" || !NODE_TYPES[type]?.local || !NODE_POLICY[type]?.allowed) return false;
    if (HELPERS.has(type)) continue;
    if (!isHostedMediaType(type)) return false;
    media = true;
  }
  return media;
}

/** Check both the normalized graph and the actual bound call. Creator
 * payouts and operator-defined tools keep their original sale terms. */
export function canRenderFree(graph, pricing, metadata) {
  return isFreeMediaGraph(graph, metadata) && isFreeMediaGraph(pricing?.boundGraph)
    && pricing.estimatedCostUsd === 0 && pricing.items.length === 0 && pricing.unpriced.length === 0
    && pricing.refusals.length === 0 && pricing.requestLimits.length === 0;
}

/** Use the normal pricing schema but omit deposit minimums and payment
 * instructions. The caller can run this graph immediately on any rail. */
export function freeMediaPrice({ workflowGraph, read, safety, pricing }) {
  if (!safety.ok || !canRenderFree(workflowGraph, pricing, read?.graph?.x402)) return null;
  const summary = "This workflow uses only media processing and local logic. It runs for free. Call run_noodle with the same graph and inputs. No deposit or payment is needed.";
  const { structured } = pricingVocabulary(pricing, { safety });
  const p = structured.pricing;
  p.summary = summary;
  p.estimatedCost.fixedPrice = true;
  p.likelyChargeUsd = "0";
  p.deposit = { usd: "0", headroom: "1", why: "No paid model steps." };
  p.refund = { likelyUsd: "0", how: "No deposit is collected." };
  return {
    content: [{ type: "text", text: summary }],
    structuredContent: {
      ...structured, free: true,
      price: { minUsd: "0", maxUsd: "0", estimatedCost: { usd: "0", items: [] } },
    },
  };
}
