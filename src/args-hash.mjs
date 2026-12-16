// The digest that binds a payment id to one call: a tool's name and its
// arguments, canonicalised. Every rail uses it (src/gate.mjs re-exports it for
// the Nano and NEAR gates), and so does the sale core (src/sale/workflow-sale.mjs).
// It lives on its own, away from the Nano gate module, because that module loads
// nanocurrency (GPL-3.0): the sale core also runs a free listener's custom
// workflows (stage S10), and a run paid by the operator's own API key must
// never load that code (tests/gpl-boundary.test.mjs). Moved here unchanged.

import { createHash } from "node:crypto";

/**
 * Canonical text of a call's arguments: object keys sorted. `strict` also
 * spells out what JSON cannot carry (undefined, NaN, ±Infinity, -0; JSON.parse
 * reads 1e999 as Infinity), so those never read the same as null or 0.
 * Quotes stored before the full digest were hashed without `strict`.
 */
function canonicalArgs(v, strict) {
  if (strict && typeof v === "number" && (!Number.isFinite(v) || Object.is(v, -0))) return Object.is(v, -0) ? "-0" : String(v);
  if (strict && v === undefined) return "undefined";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map((x) => canonicalArgs(x, strict)).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonicalArgs(v[k], strict)).join(",") + "}";
}

/**
 * Deterministic hash of (tool, arguments) — a payment id is bound to exactly this call.
 * The full SHA-256 (64 hex characters): a truncated hash let a precomputed
 * colliding pair run one call on another call's payment.
 */
export function hashArgs(name, args) {
  return createHash("sha256").update(name + "\n" + canonicalArgs(args, true)).digest("hex");
}

/** Quotes issued before the full digest stored its first 16 hex characters. */
const LEGACY_ARGS_HASH = /^[0-9a-f]{16}$/;

/**
 * Whether a quote's stored argsHash names this call. A full digest must match
 * exactly. A 16-hex value is a quote stored by an earlier release; it is
 * compared as it was then, so a quote still open across the upgrade can be
 * paid and run. New quotes never store one.
 */
export function argsMatch(stored, name, args) {
  if (typeof stored !== "string") return false;
  if (LEGACY_ARGS_HASH.test(stored)) {
    return createHash("sha256").update(name + "\n" + canonicalArgs(args, false)).digest("hex").slice(0, 16) === stored;
  }
  return stored === hashArgs(name, args);
}
