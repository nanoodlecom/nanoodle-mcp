/**
 * The NanoUSD door — CLI/hosted composition for the NanoUSD route.
 *
 * Activation is CONFIG-ONLY. The door exists when an operator configures
 * it (NANUSD_SERVE + NANUSD_PUBLIC_URL, flags or env — the NEAR door's
 * shape), and the rail itself turns on only when ALL of these are set:
 *
 *   NANOODLE_NANUSD_ENABLED=1   the rail flag (ships OFF everywhere)
 *   NANUSD_RPC_URL              the NanUSD node RPC (M-N3: provisioning)
 *   NANUSD_MERCHANT_SEED or NANUSD_MERCHANT_KEY   the merchant secret
 *                               (Secure Vault → env; never a value in code)
 *
 * With the door configured but the rail off or incompletely configured,
 * the door still serves its front page and llms.txt and answers
 * /nanusd/health 503 { active: false } — the correct pre-launch posture
 * (see ~/DNS-PREP verification list). Every M-N decision (accept the
 * custodial risk, ceiling/float, node provisioning, DNS attach) is a
 * value or an operator action, never a code change.
 *
 * Router semantics, preserved explicitly: this door is its OWN listener
 * with the registry wrapped by the NanoUSD gate directly. The main
 * server's rail router still seats exactly one composition rail (NEAR
 * or NanoUSD) — nothing here changes it, and NanoUSD never touches NEAR:
 * no NEAR module is imported, no NEAR state is read.
 */
import { createNanusdGate } from "./gate.mjs";
import { createNanusdRpc, createHttpTransport } from "./rpc.mjs";
import { createNanusdWallet, resolveWalletKey, nanusdAddressForSecret } from "./wallet.mjs";
import { parseNanusdAddress } from "./address.mjs";

export const NANUSD_INSTRUCTIONS =
  "Every tool on this server is paid per call in NanoUSD (NANUSD) on the NanUSD network — no account or API key needed. " +
  "When a tools/call returns PAYMENT REQUIRED, send exactly the quoted amount in one transfer to the merchant account it names " +
  "(NanChat can pay the link), then call the same tool again with identical arguments plus \"_payment_id\". " +
  "The amount paid is a DEPOSIT: the real price is the run's actual metered model cost + 20%, and the difference is sent back " +
  "to the paying account as change after the run. If a run fails after payment, the whole deposit is refunded automatically. " +
  "Quotes expire after 30 minutes. NanoUSD is not Nano (XNO): its accounts start with usd_ and it is issued by Nanswap against USDC reserves.";

/** Read the door's config from flags/env. Returns null when no NanoUSD door is configured at all. */
export function nanusdConfig({ serveSpec = null, publicUrl = null, env = process.env } = {}) {
  const serve = serveSpec ?? env.NANUSD_SERVE ?? null;
  if (serve === null) return null;
  const url = publicUrl ?? env.NANUSD_PUBLIC_URL ?? null;
  const merchant = env.NANUSD_MERCHANT || null;
  if (merchant) parseNanusdAddress(merchant); // fail fast: a nano_ merchant here strands every payment
  const opening = env.NANUSD_OPENING_DEPOSIT_USD;
  return {
    serveSpec: serve,
    publicUrl: url,
    rpcUrl: env.NANUSD_RPC_URL || null,
    seed: env.NANUSD_MERCHANT_SEED || null,
    privateKey: env.NANUSD_MERCHANT_KEY || null,
    merchant,
    enabled: env.NANOODLE_NANUSD_ENABLED === "1",
    openingDepositUsd: opening != null && opening !== "" ? opening : "0.50",
  };
}

/**
 * The deposit (USD string) a quote asks for, from the same signals the
 * Nano gate prices off: a per-request quote wins, then the graph's own
 * pinned x402.usd, then the larger of the catalog forecast and the
 * observed cost high-water with the family's headroom (1.25× when the
 * forecast is exact, 2× otherwise), floored at the opening deposit.
 * run_noodle prices its graph through the registry's own preparation.
 */
export function createNanusdEstimator({ registry, openingDepositUsd = "0.50", log = () => {} }) {
  const opening = Number(openingDepositUsd);
  const pins = new Map((registry.tools || []).map((t) => [t.name, t.x402 && Number(t.x402.usd) > 0 ? Number(t.x402.usd) : null]));
  return async (name, args) => {
    if (name === "run_noodle") {
      const prep = await registry.prepareRunNoodle(args, { allowShortLinks: false });
      const est = prep?.pricing?.estimatedCostUsd;
      if (Number.isFinite(est) && est > 0) return (Math.ceil(est * 1.2 * 100) / 100).toFixed(2);
      return opening.toFixed(2);
    }
    try {
      const quoted = typeof registry.quoteDeposit === "function" ? registry.quoteDeposit(name, args) : null;
      if (Number.isFinite(quoted) && quoted > 0) return quoted.toFixed(2);
    } catch (e) {
      if (e && e.refuse) throw e;
      log(`nanusd: per-request quote for ${name} failed (${e.message}); using forecast pricing`);
    }
    const pin = pins.get(name);
    if (pin) return pin.toFixed(2);
    const est = registry.estimates && registry.estimates[name];
    const estUsd = est && Number.isFinite(est.usd) ? est.usd : 0;
    const rec = registry.costs && registry.costs[name];
    const obsHi = rec && Number.isFinite(rec.usd) ? rec.usd : 0;
    const basis = Math.max(estUsd, obsHi);
    if (!(basis > 0)) return opening.toFixed(2);
    const exact = !!(est && est.exact && est.unpriced === 0) && obsHi <= estUsd;
    let dep = Math.max(0.01, Math.ceil(basis * 1.2 * (exact ? 1.25 : 2) * 100) / 100);
    if (est && est.unpriced > 0 && dep < opening) dep = opening;
    return dep.toFixed(2);
  };
}

/**
 * Build the door. `transport` is injectable for tests (an in-process
 * mock node); production passes nothing and gets HTTP to NANUSD_RPC_URL.
 * Returns { merchant, active, gate, wrapped, health, instructions, reason } —
 * gate/wrapped are null while the rail is inactive, with `reason` saying why.
 */
export async function createNanusdDoor({ registry, config, stateDir = null, transport = null, log = () => {} }) {
  const secretKey = resolveWalletKey({ privateKey: config.privateKey || undefined, seed: config.seed || undefined });
  const merchant = secretKey ? nanusdAddressForSecret(secretKey) : config.merchant || null;
  if (secretKey && config.merchant && config.merchant !== merchant) {
    throw new Error(`NANUSD_MERCHANT (${config.merchant}) does not match the account derived from the merchant secret (${merchant}) — refusing to start: payments would strand`);
  }
  if (!merchant) throw new Error("the NanoUSD door needs a merchant: NANUSD_MERCHANT_SEED / NANUSD_MERCHANT_KEY (or NANUSD_MERCHANT for a watch-only door)");
  const health = { merchant };
  const inactive = (reason) => ({ merchant, active: false, gate: null, wrapped: null, health, instructions: null, reason });

  if (!config.enabled) return inactive("rail flag NANOODLE_NANUSD_ENABLED is not 1 — the rail ships OFF");
  if (!config.rpcUrl && !transport) return inactive("NANUSD_RPC_URL is not set — no NanUSD node to watch or pay through");
  if (!secretKey) return inactive("no merchant secret configured — the door can watch but never refund, so the rail stays off");

  const rpc = createNanusdRpc(transport ? { transport } : { transport: createHttpTransport(config.rpcUrl) });
  const wallet = createNanusdWallet({
    secretKey, rpc,
    journalFile: stateDir ? `${stateDir}/nanusd-wallet-journal.json` : null,
    log,
  });
  const gate = createNanusdGate({ rpc, merchantAccount: wallet.address, broadcast: wallet.broadcast });
  const estimate = createNanusdEstimator({ registry, openingDepositUsd: config.openingDepositUsd, log });
  const wrapped = gate.wrapRegistry(registry, { estimate, publicBase: (config.publicUrl || "").replace(/\/+$/, "") });
  log(`nanusd: rail ACTIVE — merchant ${wallet.address}, node ${config.rpcUrl || "(injected transport)"}`);
  return { merchant, active: true, gate, wrapped, health, instructions: NANUSD_INSTRUCTIONS, reason: null };
}
