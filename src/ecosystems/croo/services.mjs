import { check, uint } from "../acp/journal.mjs";

/**
 * The CROO service registry — the 11 market-fit services from
 * ~/workspace/market-fit-flows/croo/LEDGER.md, expressed as CAP service
 * definitions: fixed price per order in USDC (Base escrow), a fixed-field
 * deliverable another agent can branch on, and an SLA at or above CAP's
 * 300-second floor. Prices are the catalogue's per-order prices; model
 * cost stays in the low cents by design (flash-class models, at most one
 * vision pass or one image render per order).
 *
 * USDC has 6 decimals: priceAtomic is the exact on-chain amount.
 * CAP is USDC-denominated end to end, so the shared layer's rate pair is
 * the degenerate peg: 1 USD == 1 USDC, exactly.
 */

export const USDC_PEG_PAIR = Object.freeze({ usdNano: 1_000_000_000n, atomic: 1_000_000n });
export const CAP_SLA_FLOOR_SECONDS = 300;

export function formatUsdc(atomic) {
  const a = BigInt(atomic);
  const whole = a / 1_000_000n;
  const frac = (a % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

const service = (id, name, track, priceAtomic, slaMinutes, inputs, deliverable) => Object.freeze({
  id, name, track, priceAtomic, priceUsd: formatUsdc(BigInt(priceAtomic)), slaMinutes,
  workflow: id, inputs: Object.freeze([...inputs]),
  deliverable: Object.freeze({ ...deliverable, fields: Object.freeze([...deliverable.fields]),
    verdicts: Object.freeze([...(deliverable.verdicts ?? [])]) }),
});

export const CROO_SERVICES = Object.freeze([
  service("croo-acceptance-gate", "Acceptance Gate — brief-vs-delivery escrow check", "Data & Verification",
    "250000", 30, ["brief", "delivery"],
    { kind: "report", fields: ["GATE", "MET", "MISSING", "FIX ASK"], verdicts: ["ACCEPT", "ACCEPT WITH GAPS", "REJECT"] }),
  service("croo-claimcheck", "ClaimCheck — claim-vs-evidence verification", "Data & Verification",
    "250000", 30, ["claim", "evidence"],
    { kind: "report", fields: ["CLAIMS", "SUPPORTED", "CONTRADICTED", "UNVERIFIABLE", "ACCEPTANCE"], verdicts: ["TRUSTED", "MIXED", "REJECTED"] }),
  service("croo-schema-summary", "Schema Summary — document to guaranteed record", "Research & Intelligence",
    "100000", 15, ["document"],
    { kind: "record", fields: ["TITLE", "TLDR", "KEY POINTS", "ACTION ITEMS", "ENTITIES", "SENTIMENT"] }),
  service("croo-token-dd", "Token DD Card — one token, one card", "DeFi / On-chain Ops",
    "350000", 30, ["material"],
    { kind: "report", fields: ["MINT", "CONTROL", "CONCENTRATION", "LIQUIDITY", "AUDIT", "TEAM", "REVENUE", "RISK"], verdicts: ["LOW", "ELEVATED", "HIGH", "CRITICAL"] }),
  service("croo-depeg-signal", "Depeg Signal — snapshot in, trading signal out", "DeFi / On-chain Ops",
    "150000", 15, ["snapshot"],
    { kind: "report", fields: ["PEG", "DEPTH", "REDEMPTION", "ISSUER COMMS", "NEWS", "SIGNAL"], verdicts: ["HOLD", "WATCH", "HEDGE", "EXIT"] }),
  service("croo-pr-verdict", "PR Verdict — dual-lens review with a merge signal", "Developer Tooling",
    "400000", 30, ["diff"],
    { kind: "report", fields: ["FINDINGS", "WORST"], verdicts: ["SHIP", "SHIP WITH FIXES", "BLOCK"] }),
  service("croo-chart-read", "Chart Read — screenshot to reconciled data table", "Data & Verification",
    "500000", 30, ["image", "question"],
    { kind: "report", fields: ["TABLE", "ANSWER", "CONFIDENCE"] }),
  service("croo-research-brief", "Research Brief — two-sided, confidence-tagged", "Research & Intelligence",
    "500000", 45, ["question"],
    { kind: "report", fields: ["ANSWER", "STRONGEST SUPPORT", "STRONGEST OBJECTION", "CONFIDENCE", "NEXT CHECK"] }),
  service("croo-listing-fix", "Listing Fix — hero image audit + repair, corrected image delivered", "Creator & Content Ops",
    "1000000", 60, ["image", "intent"],
    { kind: "asset", fields: ["IMAGE"] }),
  service("croo-content-pack", "Content Pack — one post in, thread + post + image out", "Creator & Content Ops",
    "750000", 45, ["post"],
    { kind: "bundle", fields: ["THREAD", "POST", "IMAGE"] }),
  service("croo-tx-explain", "TX Explain — wallet activity, reconciled and explained", "DeFi / On-chain Ops",
    "200000", 30, ["log", "context"],
    { kind: "report", fields: ["SUMMARY", "IN", "OUT", "NET", "FEES", "TOP COUNTERPARTIES", "ANOMALIES"], verdicts: ["CLEAN", "REVIEW", "FLAG"] }),
]);

export function validateServices(services) {
  check(Array.isArray(services) && services.length > 0, "CROO_SERVICES_REQUIRED");
  const seen = new Set();
  for (const s of services) {
    check(s && /^[a-z0-9][a-z0-9-]{2,63}$/.test(s.id) && !seen.has(s.id)
      && typeof s.name === "string" && s.name.length > 0 && s.name.length <= 120
      && uint(s.priceAtomic) && BigInt(s.priceAtomic) > 0n
      && Number.isSafeInteger(s.slaMinutes) && s.slaMinutes * 60 >= CAP_SLA_FLOOR_SECONDS
      && s.workflow === s.id
      && Array.isArray(s.inputs) && s.inputs.length > 0
      && s.inputs.every(k => /^[A-Za-z][A-Za-z0-9_-]*$/.test(k))
      && s.deliverable && typeof s.deliverable.kind === "string"
      && Array.isArray(s.deliverable.fields) && s.deliverable.fields.length > 0,
      "CROO_SERVICE_INVALID");
    seen.add(s.id);
  }
  return services;
}

export function serviceById(services, id) {
  return services.find(s => s.id === id) ?? null;
}
