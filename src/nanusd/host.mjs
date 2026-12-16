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
import { createHash } from "node:crypto";
import { createNanusdGate } from "./gate.mjs";
import { createNanusdRpc, createHttpTransport } from "./rpc.mjs";
import { createNanusdWallet, resolveWalletKey, nanusdAddressForSecret } from "./wallet.mjs";
import { parseNanusdAddress } from "./address.mjs";
import { assertGraphSafe, priceGraph, refusalsForQuote, GraphRefusedError, DEFAULT_LIMITS } from "../custom-workflow.mjs";
import { computePrice, priceNoodleResult, readRemoteGraphArgs, providerPaymentFailure } from "../tools.mjs";
import { canonicalJson } from "../pay/route-core.mjs";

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
 * run_noodle asks for its graph's own deposit, priced and capped exactly as
 * the NEAR gate prices it (see prepareNanusdRun); a graph that cannot be
 * priced, or whose deposit is over the cap, is refused and never quoted.
 */
export function createNanusdEstimator({ registry, openingDepositUsd = "0.50", log = () => {}, prepareRun = prepareNanusdRun(registry) }) {
  const opening = Number(openingDepositUsd);
  const pins = new Map((registry.tools || []).map((t) => [t.name, t.x402 && Number(t.x402.usd) > 0 ? Number(t.x402.usd) : null]));
  return async (name, args) => {
    if (name === "run_noodle") {
      const { pricing } = await prepareRun(args);
      return pricing.depositUsd.toFixed(2);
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

/** The share-link fetch on this door: it refuses, so a caller's link never makes this server GET a URL. */
async function refuseLinkFetch() {
  throw new Error("this server does not follow short links; pass the full share link that carries its #g=, #j= or #a= fragment, or pass the graph itself as \"graph\"");
}

/**
 * run_noodle on the NanoUSD door, checked and priced as the NEAR gate does
 * it (src/near-gate.mjs prepare): no short links, the paid-server safety
 * check (no endpoint, upload or local-media nodes), fresh catalogs, the
 * graph's own deposit refused over the cap. Returns the pricing, the exact
 * call to run (the bound graph, whose limits keep the run inside the
 * deposit) and its `fingerprint`.
 * Runs at quote time and again before the paid run, so a graph is never run
 * on a check made against a different graph. Before the paid run, `quoted`
 * is the fingerprint of the run the quote priced. The resume repeated the
 * quoted graph and inputs (route-core's callKey), so a pricing refusal then
 * can only come from the catalog moving since the quote. A higher price, or a
 * deposit now over the cap, is honoured at the quoted terms: the deposit
 * still caps the charge. It is refused when binding now gives a different run
 * from the one quoted, when a catalog cannot be read to tell, or when a model
 * the quote priced can no longer be priced at all (it left the catalog, or
 * its terms are ones this server cannot bound): the run's every request is
 * held to what the pay-time pricing allows (guardPricedRequests), so that
 * model's requests would be refused one by one, part way through the run.
 * Then nothing runs and the deposit is refunded in full, as on the NEAR rail.
 */
export function prepareNanusdRun(registry, { limits = DEFAULT_LIMITS } = {}) {
  return async (args, { quoted = null } = {}) => {
    const read = await readRemoteGraphArgs(args == null ? {} : args, limits);
    assertGraphSafe(read.graph, { inputs: read.inputs, limits });
    const prep = await registry.prepareRunNoodle(args, { read, allowShortLinks: false, requireFreshCatalogs: true });
    const pricing = priceGraph(prep.workflowGraph, prep.catalogs, { inputs: read.inputs });
    const refusals = refusalsForQuote(pricing, { maxDepositUsd: quoted ? Infinity : limits.maxDepositUsd });
    if (refusals.length) {
      const e = new GraphRefusedError(refusals);
      if (quoted && refusals.some((r) => r.code !== "CATALOG_UNAVAILABLE")) {
        e.message = `the model catalog changed since the quote and this server can no longer price the run it quoted, so it was not run: ${e.message}`;
      }
      throw e;
    }
    const run = { name: "run_noodle", arguments: { graph: pricing.boundGraph, inputs: read.inputs } };
    const fingerprint = createHash("sha256").update(canonicalJson(run.arguments)).digest("hex");
    if (quoted && quoted !== fingerprint) {
      throw new GraphRefusedError([{ code: "QUOTE_GRAPH_CHANGED", message: "the workflow this payment would run is no longer the one its quote priced (the model catalog changed a limit the graph is bound to), so it was not run" }]);
    }
    return { pricing, run, fingerprint };
  };
}

const NANUSD_PRICE_NOTE =
  "This server is paid in NanoUSD (NANUSD), 1 NANUSD = 1 USD. Call run_noodle with the same arguments for a quote: it asks " +
  "for the deposit above plus a few millionths of a NANUSD that make the amount unique. Nothing is charged until you send " +
  "the transfer, and a workflow with any safety problem listed here is not quoted.";

/**
 * Build the door. `transport` is injectable for tests (an in-process
 * mock node); production passes nothing and gets HTTP to NANUSD_RPC_URL.
 * `baseUrl` is the NanoGPT origin price_noodle reads catalogs from (the
 * registry's own). Returns { merchant, active, gate, wrapped, health,
 * instructions, reason } — gate/wrapped are null while the rail is inactive,
 * with `reason` saying why.
 */
export async function createNanusdDoor({ registry, config, stateDir = null, transport = null, log = () => {}, baseUrl, fetch = globalThis.fetch }) {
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
  const prepareRun = prepareNanusdRun(registry);
  const estimateDeposit = createNanusdEstimator({ registry, openingDepositUsd: config.openingDepositUsd, log, prepareRun });
  // run_noodle's quote keeps the fingerprint of the run it priced (64 characters, not the graph).
  const estimate = async (name, args) => {
    if (name !== "run_noodle") return estimateDeposit(name, args);
    const { pricing, fingerprint } = await prepareRun(args);
    return { usd: pricing.depositUsd.toFixed(2), prepared: fingerprint };
  };
  // A paid run_noodle executes the bound graph, checked and bound again just
  // before it runs. The resume repeated the quoted call (route-core's
  // callKey); when binding gives the run the quote priced, a catalog price
  // that moved since the quote does not turn the honest payer away: the
  // deposit still caps the charge. When it does not, or a check fails (see
  // prepareNanusdRun), the run fails and the whole deposit is refunded.
  const execute = async (name, args, ctx, { prepared = null } = {}) => {
    try {
      if (name !== "run_noodle") return await registry.callTool({ name, arguments: args }, ctx);
      // As on the NEAR rail, every provider request must fit what this graph was priced for
      // (custom-workflow.mjs guardPricedRequests); one that does not is refused before it is sent.
      const { pricing, run } = await prepareRun(args, { quoted: prepared });
      return await registry.callTool(run, { ...ctx, pricedRequests: pricing.requestLimits || [] });
    } catch (e) {
      // A model step the operator's Nano wallet paid per request: the library words
      // its failure for the wallet's owner (a provider payment id, a status URL to
      // check "before paying again"). The payer is told what happened instead, as on
      // the NEAR rail (audit critic-3); the operator's log keeps the payment id.
      const provider = providerPaymentFailure(e);
      if (!provider) throw e;
      log(`nanusd: ${provider.operatorNote}`);
      throw new Error(provider.details);
    }
  };
  // A run_noodle call is checked by its estimate (prepareRun): against this door's own
  // limits first, then through the registry. Checking it through the registry first, as
  // the route does by default, loaded a graph of any node count under the registry's
  // looser run limits before the door's own check could refuse it.
  const validate = async (name, args) => {
    if (name !== "run_noodle" && typeof registry.prepareCall === "function") await registry.prepareCall({ name, arguments: args });
  };
  const routed = gate.wrapRegistry(registry, { estimate, validate, execute, publicBase: (config.publicUrl || "").replace(/\/+$/, "") });
  // price_noodle answers with this door's figures and refusals, never the free-server note.
  const priceNanusd = async (args) => priceNoodleResult(
    await computePrice(args, { baseUrl, fetch, log, allowShortLinks: false, linkFetch: refuseLinkFetch, requireFreshCatalogs: true }),
    { note: NANUSD_PRICE_NOTE });
  const wrapped = {
    ...routed,
    callTool: (params, ctx) => params && params.name === "price_noodle" ? priceNanusd(params.arguments) : routed.callTool(params, ctx),
  };
  log(`nanusd: rail ACTIVE — merchant ${wallet.address}, node ${config.rpcUrl || "(injected transport)"}`);
  return { merchant, active: true, gate, wrapped, health, instructions: NANUSD_INSTRUCTIONS, reason: null };
}
