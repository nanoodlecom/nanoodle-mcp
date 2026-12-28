/**
 * The NanoUSD door — CLI/hosted composition for the NanoUSD route.
 *
 * Activation is CONFIG-ONLY. The door exists when an operator configures
 * it (NANUSD_SERVE + NANUSD_PUBLIC_URL, flags or env — the NEAR door's
 * shape), and the rail itself turns on only when ALL of these hold:
 *
 *   NANOODLE_NANUSD_ENABLED=1   the rail flag (ships OFF everywhere;
 *                               "drain" settles what the door holds and
 *                               takes no new quote, before a rollback)
 *   NANUSD_RPC_URL              the NanUSD node RPC (M-N3: provisioning)
 *   NANUSD_MERCHANT_SEED or NANUSD_MERCHANT_KEY   the merchant secret
 *                               (Secure Vault → env; never a value in code)
 *   a state directory           the server's --out: the door's durable
 *                               store (nanusd-door.json) lives there
 *   the recorded unit check     a live 0.01 NANUSD transfer the node shows
 *                               as 10^28 raw, recorded by the operator with
 *                               scripts/nanusd-unit-check.mjs (unit-check.mjs)
 *
 * With the door configured but the rail off or incompletely configured,
 * the door still serves its front page and llms.txt and answers
 * /nanusd/health 503 { active: false } — the correct pre-launch posture
 * (see ~/DNS-PREP verification list). Every M-N decision (accept the
 * custodial risk, ceiling/float, node provisioning, DNS attach) is a
 * value or an operator action, never a code change.
 *
 * State (stage S7): quotes, consumed payment references, the owed-send
 * journal and the wallet's prepared blocks live in one fsync'd store
 * (src/sale/json-store.mjs). At start the door finishes what a restart cut
 * off (the sale core's recover(): a run in progress is refunded whole, a
 * recorded settlement finished, owed sends pushed), and about once a minute
 * it expires quotes and refunds paid ones nobody ran by their deadline.
 * run_noodle is sold on exact-1 terms through the sale core (./sale.mjs);
 * saved tools keep the deposit terms below.
 *
 * Router semantics, preserved explicitly: this door is its OWN listener
 * with the registry wrapped by the NanoUSD gate directly. The main
 * server's rail router still seats exactly one composition rail (NEAR
 * or NanoUSD) — nothing here changes it, and NanoUSD never touches NEAR
 * state: no NEAR ledger or chain is read (the sale core's shared money
 * and admission helpers are plain functions).
 */
import { join } from "node:path";
import { lstatSync } from "node:fs";
import { createNanusdGate } from "./gate.mjs";
import { createNanusdRpc, createHttpTransport } from "./rpc.mjs";
import { createNanusdWallet, resolveWalletKey, nanusdAddressForSecret, readLegacyJournalText } from "./wallet.mjs";
import { parseNanusdAddress } from "./address.mjs";
import { providerPaymentFailure, savedPatchling } from "../tools.mjs";
import { savedPatchlingDeposit } from "../sale/saved-patchling.mjs";
import { LOST_FILE_TERMS } from "../custom-workflow.mjs";
import { failedToolCharge, failTermsFor, invoicedCost } from "../sale/tool-failure.mjs";
import { TOOL_FAILURE_INSTRUCTIONS } from "../sale/failure-terms.mjs";
import { openJsonStore } from "../sale/json-store.mjs";
import { ROUTE_TABLES } from "../pay/route-core.mjs";
import { createNanusdSale } from "./sale.mjs";
import { unitCheckRefusal } from "./unit-check.mjs";

export const NANUSD_INSTRUCTIONS =
  "Every tool on this server is paid per call in NanoUSD (NANUSD) on the NanUSD network — no account or API key needed. " +
  "When a tools/call returns PAYMENT REQUIRED, send exactly the quoted amount in one transfer to the merchant account it names " +
  "(NanChat can pay the link), then call the same tool again with identical arguments plus \"_payment_id\". " +
  "A run_noodle quote asks for the most the run can cost (the most its models can cost + 20%) plus a small tag that always comes back: " +
  "you are charged the model cost the run actually uses + 20%, and the rest is sent back to the paying account right after the run. " +
  "If the run fails after some steps ran, you pay only those steps' model cost with no fee and receive what they produced; if no step cost anything, everything comes back. " +
  "Saved tools hold a deposit instead: you pay the actual model cost + 20%, the rest comes back as change. " +
  `${TOOL_FAILURE_INSTRUCTIONS} ` +
  `${LOST_FILE_TERMS} ` +
  "Quotes expire after 30 minutes. NanoUSD is not Nano (XNO): its accounts start with usd_ and it is issued by Nanswap against USDC reserves.";

/** The door's durable store, in the server's state directory. */
export const NANUSD_STORE_FILE = "nanusd-door.json";
/** The wallet journal file of releases before stage S7; read once into the store, never written again. */
export const LEGACY_WALLET_JOURNAL = "nanusd-wallet-journal.json";
/** What a draining door (NANOODLE_NANUSD_ENABLED=drain) answers a call that would need a new quote. */
export const DRAINING_WORDS = "This NanoUSD door is closing and takes no new payments. A payment already sent for a quote is still run or refunded: call again with its \"_payment_id\". Nothing was quoted or charged.";
/** How often the door's sweep runs (unref'd: it never keeps a process alive). */
const SWEEP_MS = 60_000;
/**
 * Transfers the door's wallet receives per sweep: payments it has matched and
 * strays it has noted, so they leave the receivable list (where a release
 * before stage S7 would match them by amount alone) without a flood of them
 * holding up the sweep.
 */
export const POCKET_PER_SWEEP = 50;
/** Store meta: when the door's wallet last published a receive (written before it, to the minute: RECEIVE_RECORD_MS). */
export const LAST_RECEIVE_META = "lastReceiveAt";
/** How far before a receive the recorded time may be; the rollback check waits 5 minutes longer than it must. */
const RECEIVE_RECORD_MS = 60_000;
/** Store meta: a draining door's last count of transfers still receivable, and when it was made. */
export const DRAIN_META = "drain";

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
    // "drain": the door settles what it holds (payments to its open quotes, runs, refunds, owed
    // sends) and takes no new quote: the way down before a rollback (scripts/rollback-check.mjs --nanusd).
    draining: env.NANOODLE_NANUSD_ENABLED === "drain",
    openingDepositUsd: opening != null && opening !== "" ? opening : "0.50",
  };
}

/**
 * The deposit (USD string) a saved tool's quote asks for, from the same
 * signals the Nano gate prices off: a per-request quote wins, then the
 * graph's own pinned x402.usd, then the larger of the catalog forecast and
 * the observed cost high-water with the family's headroom (1.25× when the
 * forecast is exact, 2× otherwise), floored at the opening deposit.
 * run_noodle is not priced here: the sale core quotes it on exact-1 terms
 * from its bound graph (./sale.mjs).
 */
export function createNanusdEstimator({ registry, openingDepositUsd = "0.50", log = () => {} }) {
  const opening = Number(openingDepositUsd);
  const pins = new Map((registry.tools || []).map((t) => [t.name, t.x402 && Number(t.x402.usd) > 0 ? Number(t.x402.usd) : null]));
  const patchling = new Set((registry.tools || []).filter(savedPatchling).map(t => t.name));
  const forecast = (name, args) => {
    if (name === "run_noodle") throw new TypeError("run_noodle is quoted by the sale core on this door, not by the deposit estimator");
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
  return async (name, args) => {
    const usd = forecast(name, args);
    if (!patchling.has(name)) return usd;
    const deposit = await savedPatchlingDeposit(registry, name, args, { forecast: Number(usd), pin: pins.get(name) });
    return String(deposit);
  };
}

/**
 * The wallet journal a release before stage S7 kept in its own file: its
 * entries are copied into the store once (keys the store already has are
 * left alone), so a send it prepared and may have published is finished
 * under the same key, never signed again. A file that cannot be read stops
 * the door rather than being taken for empty.
 */
function importLegacyJournal(store, stateDir) {
  const file = join(stateDir, LEGACY_WALLET_JOURNAL);
  const text = readLegacyJournalText(file);
  if (text === null) return 0;
  let entries;
  try { entries = JSON.parse(text); } catch { throw new Error(`the NanoUSD wallet journal ${file} is not valid JSON; refusing to start without it`); }
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error(`the NanoUSD wallet journal ${file} does not have the expected shape; refusing to start without it`);
  const fresh = Object.entries(entries).filter(([key, e]) => key && e && typeof e === "object" && !store.has("blocks", key));
  if (fresh.length) store.transact((tx) => { for (const [key, e] of fresh) tx.put("blocks", key, e); });
  return fresh.length;
}

/**
 * Build the door. `transport` is injectable for tests (an in-process
 * mock node); production passes nothing and gets HTTP to NANUSD_RPC_URL.
 * `baseUrl` is the NanoGPT origin price_noodle reads catalogs from (the
 * registry's own). `stateDir` holds the door's store and the recorded unit
 * check (the server's --out). `lockWriter({ stateDir, merchant })`, when
 * given, takes this process's exclusive hold on the door's store and merchant
 * account before the store is opened (the bin passes the payment writer
 * locks of src/process-lock.mjs): two processes on one store, or two stores
 * on one merchant, would each claim the same payment and each refund it. A
 * hold it cannot take leaves the rail off with the reason named. Returns
 * { merchant, active, gate, wrapped, health, instructions, reason, store,
 * close } — gate/wrapped are null while the rail is inactive, with `reason`
 * saying why. A store that exists but cannot be read throws: the door never
 * starts on an empty one.
 */
export async function createNanusdDoor({ registry, config, stateDir = null, transport = null, log = () => {}, baseUrl, fetch = globalThis.fetch, now = Date.now, sweepMs = SWEEP_MS, lockWriter = null, funding = null }) {
  const secretKey = resolveWalletKey({ privateKey: config.privateKey || undefined, seed: config.seed || undefined });
  const merchant = secretKey ? nanusdAddressForSecret(secretKey) : config.merchant || null;
  if (secretKey && config.merchant && config.merchant !== merchant) {
    throw new Error(`NANUSD_MERCHANT (${config.merchant}) does not match the account derived from the merchant secret (${merchant}) — refusing to start: payments would strand`);
  }
  if (!merchant) throw new Error("the NanoUSD door needs a merchant: NANUSD_MERCHANT_SEED / NANUSD_MERCHANT_KEY (or NANUSD_MERCHANT for a watch-only door)");
  const health = { merchant };
  // `reason` is answered to callers (the bin's unavailable reply), so it names no path; `detail`,
  // when there is more for the operator, goes to the log only.
  const inactive = (reason, detail = null) => {
    if (detail) log(`nanusd: rail off: ${detail}`);
    return { merchant, active: false, draining: false, gate: null, wrapped: null, health, instructions: null, reason, store: null, close: () => {} };
  };

  const flagOff = "rail flag NANOODLE_NANUSD_ENABLED is not 1 — the rail ships OFF";
  if (!config.enabled && !config.draining) return inactive(flagOff);
  // "drain" over a door that never kept a store (it was never on) has nothing to drain: it is off, as before stage S7.
  if (config.draining && !(stateDir && storeExists(join(stateDir, NANUSD_STORE_FILE)))) return inactive(flagOff);
  if (!config.rpcUrl && !transport) return inactive("NANUSD_RPC_URL is not set — no NanUSD node to watch or pay through");
  if (!secretKey) return inactive("no merchant secret configured — the door can watch but never refund, so the rail stays off");
  if (!stateDir) return inactive("no state directory for the door's durable store — the rail stays off");
  if (funding && (typeof funding.run !== "function" || typeof funding.pair !== "function")) {
    return inactive("model calls are paid from the Nano wallet, and this server has no XNO/USD rate to budget each NanoUSD run with — the rail stays off");
  }

  const rpc = createNanusdRpc(transport ? { transport } : { transport: createHttpTransport(config.rpcUrl) });
  // The go/no-go: a recorded live transfer proves the raw unit every amount is converted with.
  const unitRefusal = await unitCheckRefusal({ stateDir, merchant, rpc });
  if (unitRefusal) return inactive(unitRefusal.reason, unitRefusal.detail);
  let held = null;
  if (lockWriter) {
    try { held = lockWriter({ stateDir, merchant }); }
    catch (e) {
      return inactive("another process owns this door's state or merchant account — the rail stays off here",
        `another process owns this door's state or merchant account (${String(e?.message || e).slice(0, 300)})`);
    }
  }

  let store;
  try {
    store = openJsonStore({ file: join(stateDir, NANUSD_STORE_FILE), kind: "nanusd-door", owner: { network: "NanUSD", merchant },
      tables: [...ROUTE_TABLES, "blocks"] });
  } catch (e) { held?.close?.(); throw e; }
  let route = null, wallet = null;
  try {
    const imported = importLegacyJournal(store, stateDir);
    if (imported) log(`nanusd: ${imported} wallet journal entr${imported === 1 ? "y" : "ies"} from ${LEGACY_WALLET_JOURNAL} moved into the door's store`);
    wallet = createNanusdWallet({
      secretKey, rpc, log,
      journal: {
        get: (key) => store.get("blocks", key),
        set: (key, entry) => { if (store.has("blocks", key)) store.update("blocks", key, entry); else store.put("blocks", key, entry); },
        pending: () => store.entries("blocks").filter(([, e]) => e && e.hash && !e.done),
      },
      // Only a transfer the route has seen is received: a payment it matched, or one it noted as a stray.
      // One it has not seen yet stays receivable, where its next scan finds it (route-core.mjs).
      pocketable: (hash) => store.has("refs", hash) || store.has("strays", hash),
      // Recorded before the receive is published, at most once a minute (each write rewrites the store):
      // the time kept is then never more than a minute before a receive, inside the rollback check's margin.
      beforeReceive: () => {
        const t = now(), last = store.getMeta(LAST_RECEIVE_META);
        if (!(Number.isSafeInteger(last) && last <= t && last >= t - RECEIVE_RECORD_MS)) store.setMeta(LAST_RECEIVE_META, t);
      },
    });
    // Checks every stored record first (route-core.mjs routeRecordProblem): a door never starts over one it cannot settle.
    route = createNanusdGate({ rpc, merchantAccount: wallet.address, broadcast: wallet.broadcast, now, store, log });
  } catch (e) { held?.close?.(); throw e; }
  const publicBase = (config.publicUrl || "").replace(/\/+$/, "");
  const sale = createNanusdSale({ registry, route, baseUrl, fetch, log, now, publicBase, funding });
  route.setRecovery(sale.recover);
  // Before any call: what a restart cut off is finished or refunded, payments that came meanwhile
  // are matched, owed sends go out, and the transfers the door has seen are received.
  await route.resume();
  await collect();

  /**
   * After each sweep: receive the transfers the route has seen (POCKET_PER_SWEEP
   * at a time), so a settled payment leaves the receivable list. A draining
   * door also records how many transfers are still receivable, and when: the
   * rollback check (scripts/rollback-check.mjs --nanusd) passes only once that
   * count is 0 after the last receive, and the last receive is older than the
   * history a release before stage S7 matches payments from.
   */
  async function collect() {
    let left = null;
    try { ({ left } = await wallet.collect({ limit: POCKET_PER_SWEEP })); } catch (e) {
      if (e?.code === "STATE_DURABILITY_UNCERTAIN") throw e;
      log(`nanusd: receiving settled payments will retry (${String(e?.message || e).slice(0, 200)})`);
      return;
    }
    if (!config.draining || left == null) return;
    const prev = store.getMeta(DRAIN_META), last = store.getMeta(LAST_RECEIVE_META) ?? 0;
    if (!prev || prev.receivable !== left || !(prev.checkedAt >= last)) store.setMeta(DRAIN_META, { checkedAt: now(), receivable: left });
  }

  const estimate = createNanusdEstimator({ registry, openingDepositUsd: config.openingDepositUsd, log });
  // A saved tool runs as it always has; a model step the operator's Nano wallet paid per request
  // is worded for the payer, not the wallet's owner (audit critic-3), as on the NEAR rail. Paid from
  // that wallet, its invoices stay within the call's deposit, as on the Nano rail: one past it is
  // refused before it is paid, and the call fails and is charged as any failed run (failedCharge).
  const invoices = new Map(); // a failed run's wallet invoices, by payment id, until it is charged
  const execute = async (name, args, ctx, { record = null } = {}) => {
    try {
      // The record's estimate is the pre-tag deposit. A routing tag grants
      // no extra authority to spend, even on a server using an API key.
      const patchling = savedPatchling(toolOf(name));
      const limit = patchling ? record?.estimateUsd : record?.depositUsd;
      if (patchling) {
        if (limit == null) throw new Error("The saved workflow's quoted budget is missing. No model work started.");
        ctx = { ...ctx, savedPatchlingMaxUsd: limit };
      }
      if (!funding) return await registry.callTool({ name, arguments: args }, ctx);
      const budget = record && await sale.walletBudget(record.id, limit);
      if (!budget) throw new Error("this server cannot read the XNO/USD rate it budgets model calls with right now, so nothing was run");
      return await funding.run(budget, async () => {
        try {
          const result = await registry.callTool({ name, arguments: args }, { ...ctx, fundedMaxUsd: budget.maxUsd, keepRunResult: true });
          const invoiced = invoicedCost(result, toolOf(name), funding.debited?.() ?? null);
          return invoiced ? { ...result, costUsd: invoiced.usd, fileLost: result.fileLost, stepLost: result.stepLost || invoiced.stepLost, priceNote: invoiced.words } : result;
        }
        catch (e) {
          // What the wallet paid the provider, read inside the run's funding scope.
          if (record.failTerms) invoices.set(record.id, { debited: funding.debited?.() ?? null, overBudget: funding.overBudget?.() ?? null });
          throw e;
        }
      });
    } catch (e) {
      const provider = providerPaymentFailure(e);
      if (!provider) throw e;
      log(`nanusd: ${provider.operatorNote}`);
      const said = new Error(provider.details);
      // The run's record goes with it: what a failed run is charged is read from it.
      for (const k of ["runResult", "salvage"]) if (e[k]) Object.defineProperty(said, k, { value: e[k], writable: true, enumerable: false });
      throw said;
    }
  };
  const toolOf = (name) => (registry.tools || []).find((t) => t.name === name);
  const failedCharge = async (record, error) => {
    const paid = invoices.get(record.id);
    try {
      return await failedToolCharge({ error, tool: toolOf(record.tool), depositUsd: record.depositUsd, ...paid, note: (text) => log(`nanusd payment ${record.id}: ${text}`) });
    } catch (e) {
      log(`nanusd payment ${record.id}: its failed run could not be metered (${String(e?.message || e).slice(0, 160)}); refunded in full`);
      return null;
    } finally { invoices.delete(record.id); }
  };
  const validate = async (name, args) => {
    if (typeof registry.prepareCall === "function") await registry.prepareCall({ name, arguments: args });
  };
  // A draining door finishes paid calls and refunds; it asks nobody for a new payment.
  const routed = route.wrapRegistry(registry, { estimate, validate, execute, publicBase, sale, failTerms: (name) => failTermsFor(toolOf(name)), failedCharge, closed: config.draining ? DRAINING_WORDS : null });
  const wrapped = {
    ...routed,
    // price_noodle answers with this door's exact-1 figures and refusals, never the free-server note.
    callTool: (params, ctx) => params && params.name === "price_noodle" ? sale.price(params.arguments, ctx) : routed.callTool(params, ctx),
  };
  // The status page and tests read records through the gate; a sale's carries its receipt.
  const gate = { ...route, quote: (id) => sale.statusRecord(id) };

  /** One sweep of the door: the route's (detect, expire, recover, push owed sends, prune), then collect(). */
  const maintain = async () => { await route.sweep(); await collect(); };
  let timer = null;
  if (sweepMs > 0) {
    let sweeping = false;
    timer = setInterval(() => {
      if (sweeping) return;
      sweeping = true;
      maintain().catch((e) => log(`nanusd: sweep will retry (${String(e?.message || e).slice(0, 200)})`)).finally(() => { sweeping = false; });
    }, sweepMs);
    timer.unref?.();
  }
  if (config.draining) health.draining = true;
  log(`nanusd: rail ${config.draining ? "DRAINING (no new quotes)" : "ACTIVE"} — merchant ${wallet.address}, node ${config.rpcUrl || "(injected transport)"}, store ${store.file}`);
  return { merchant, active: true, draining: config.draining === true, gate: { ...gate, maintain }, wrapped, health, instructions: NANUSD_INSTRUCTIONS, reason: null, store,
    close: () => { if (timer) clearInterval(timer); timer = null; } };
}

/** Whether a store file is there (a link or anything else counts: opening it decides what it is). */
function storeExists(file) {
  try { lstatSync(file); return true; } catch (e) { return e?.code !== "ENOENT"; }
}

/** The payment writer resources a door holds (process-lock.mjs): its store's directory and its merchant. */
export function nanusdWriterResources({ stateDir, merchant, canonical = (p) => p }) {
  return [`nanusd-state:${canonical(stateDir)}`, `nanusd:${merchant}`];
}
