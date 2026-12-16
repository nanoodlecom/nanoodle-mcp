/**
 * NanoUSD gate = the shared payment route (src/pay/route-core.mjs) with
 * the NanoUSD adapter (./adapter.mjs). Wiring only — the lifecycle,
 * settle formula, journal protocol and receipt assembly live in the
 * core, shared by design with the Nano and NEAR routes.
 *
 * The rail is inactive until an operator configures a NanUSD node RPC
 * and a merchant account (see docs/nanusd-payments.md). The CLI wires
 * this gate into the NanoUSD door in src/nanusd/host.mjs — activation
 * there is config-only and the rail flag ships OFF. The door gives the
 * gate its durable store (`store`, src/sale/json-store.mjs); without one
 * the gate keeps its state in memory (tests).
 */
import { createPaymentRoute } from "../pay/route-core.mjs";
import { createNanusdAdapter, NANUSD_TTL_MS } from "./adapter.mjs";

export const NANUSD_QUOTE_TTL_MS = NANUSD_TTL_MS;

export function createNanusdGate({ rpc, merchantAccount, broadcast, now = Date.now, store = null, log = () => {} }) {
  const adapter = createNanusdAdapter({ rpc, merchantAccount, broadcast, now });
  return createPaymentRoute({ adapter, now, store, log });
}

/** Statuses a payer need not wait on: settled, failed and rejected end a payment; an expired quote takes none (one that still arrives is refunded). */
const DONE = new Set(["settled", "failed", "rejected", "expired"]);

/** Public status view for /nanusd/status/:id — money figures only, no user content. */
export function nanusdPaymentView(q) {
  if (!q) return null;
  return {
    status: q.status,
    paymentId: q.id,
    asset: q.asset,
    network: q.network,
    merchant: q.merchant,
    amountRaw: q.depositAtomic,
    amountUsd: q.depositUsd,
    expiresAt: q.expiresAt,
    ...(q.outcome ? { outcome: q.outcome } : {}),
    ...(q.payment ? { payHash: q.payment.ref, payer: q.payment.payer } : {}),
    ...(q.receipt ? { receipt: q.receipt } : {}),
    done: DONE.has(q.status),
  };
}
