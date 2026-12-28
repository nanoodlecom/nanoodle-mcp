/**
 * Price and run a buyer's workflow on the operator's NanoGPT key, with the
 * same rules as the NEAR gate. Nothing here is forked from it:
 *
 *   - check + price:  computePrice() from src/tools.mjs, the function behind
 *     price_noodle and the NEAR quote check. It reads the graph or share link
 *     (fragment links only), applies the custom-workflow safety allowlist and
 *     caps, checks the inputs, prices every paid node from NanoGPT's public
 *     catalog, and adds the quote refusals (live-priced or unpriced models).
 *   - what a job needs: NOT the direct rails' deposit. A market buyer pays a
 *     flat price and nothing can be refunded in part, so there is no deposit.
 *     A job needs its estimated model cost plus 20% (marketNeedUsd), and is
 *     refused when that is above the operator's per-job budget. The returned
 *     pricing carries that figure as `depositUsd`.
 *   - run: the priced graph with every bound quantity written in
 *     (pricing.boundGraph from priceGraph/bindPaidGraph), through
 *     prepareRunNoodle() and the engine, exactly as the NEAR gate runs it.
 */
import { NANOGPT_API_ORIGIN } from "../nanogpt-origin.mjs";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { MediaRef } from "nanoodle";
import { computePrice, prepareRunNoodle, withHostedMedia, describeRunFailure, runNotices, leftOutNotices, lostPaidFile, resultPorts, otherFiles, extForMedia, ParamsError } from "../tools.mjs";
import { guardCostReports } from "../provider-costs.mjs";
import { DEFAULT_LIMITS, GraphArgsError, GraphRefusedError, exactUsd, guardPricedRequests, withPricedPromptCaps } from "../custom-workflow.mjs";
import { runFundingBudget } from "../run-funding.mjs";
import { withHostedRun, hostedRunTimeout, hostedRunOptions, hostedRunFetch } from "../hosted-run.mjs";
import { withMakerSlot } from "../maker-host.mjs";

const compressGame = promisify(gzip);

/** The operator's margin on a market job, on top of the estimated model cost. */
export const MARKET_MARGIN_RATE = 0.2;

/**
 * What a job needs on the market: the estimated model cost plus 20%, rounded up
 * to the cent, at least $0.01. (Rounded at 1e-8 first, so 0.25 × 1.2 is 0.30, not 0.31.)
 * The rounding never makes a job too dear by itself: when only the rounded figure is
 * above `budgetUsd`, the need is the unrounded one (to the millionth of a dollar).
 */
export function marketNeedUsd(estimatedCostUsd, budgetUsd = Infinity) {
  if (!(typeof estimatedCostUsd === "number" && Number.isFinite(estimatedCostUsd) && estimatedCostUsd >= 0)) throw new TypeError("marketNeedUsd needs an estimated cost in USD");
  const scaled = Math.round(estimatedCostUsd * (1 + MARKET_MARGIN_RATE) * 1e8);
  const rounded = Math.max(0.01, Math.ceil(scaled / 1e6) / 100);
  if (rounded <= budgetUsd) return rounded;
  const exact = Math.max(0.01, Math.ceil(scaled / 100) / 1e6);
  return exact <= budgetUsd ? exact : rounded;
}

/** A run failure caused by the operator's NanoGPT account, not by the buyer's workflow. */
export function isOperatorSideFailure(message) {
  return /API key rejected|NANOGPT_API_KEY|HTTP 40[123]\b|insufficient (balance|funds|credit)|payment required/i.test(String(message || ""));
}

/**
 * Ask NanoGPT whether the key is accepted, before any buyer depends on it.
 * @returns {Promise<{ ok: boolean, status: number|null, detail: string }>} ok=false only on a
 *   definite rejection (401/403); a network error or any other status is "unknown" and ok.
 */
export async function checkNanoGptKey({ apiKey, baseUrl = NANOGPT_API_ORIGIN, fetch = globalThis.fetch, timeoutMs = 15_000 }) {
  try {
    const res = await fetch(new URL("/api/check-balance", baseUrl), {
      method: "POST", headers: { "x-api-key": apiKey }, signal: AbortSignal.timeout(timeoutMs), redirect: "error",
    });
    if (res.status === 401 || res.status === 403) return { ok: false, status: res.status, detail: "NanoGPT rejected the API key" };
    return { ok: true, status: res.status, detail: res.ok ? "accepted" : `not checked (HTTP ${res.status})` };
  } catch (e) {
    return { ok: true, status: null, detail: `not checked (${(e && e.name) || "error"})` };
  }
}

/**
 * @param {object} o
 * @param {string} [o.apiKey]      operator's NanoGPT API key (never logged), or
 * @param {(invoice: object) => Promise<void>} [o.payment]  an x402 payment callback (the server's Nano wallet)
 * @param {number} o.budgetUsd     per-job budget: the most a job may need (estimated cost + 20%)
 * @param {string} [o.baseUrl]     NanoGPT base URL (tests point it at a stand-in)
 * @param {typeof fetch} [o.fetch] for catalogs and share links
 * @param {object} [o.limits]      custom-workflow caps (maxDepositUsd is replaced by budgetUsd)
 * @param {(line: string) => void} [o.log]
 */
export function createWorkflowRunner({ apiKey, payment, budgetUsd, baseUrl, fetch = globalThis.fetch, limits = DEFAULT_LIMITS, log = () => {}, fundRun = null, fundingPair = null, runTimeoutMs = undefined, publicBase = null, hostedTransport }) {
  const executionLimit = hostedRunTimeout(runTimeoutMs);
  const keyed = typeof apiKey === "string" && !!apiKey;
  if (!keyed && typeof payment !== "function") throw new TypeError("createWorkflowRunner needs the operator's NanoGPT API key or an x402 payment callback");
  // A key always wins, as everywhere else in this package.
  // Explicit wallet mode must not inherit a different account's environment
  // key inside Workflow; that would silently bypass the funding controller.
  const funding = keyed ? { apiKey } : { apiKey: null, payment };
  if ((fundRun !== null || fundingPair !== null) && (keyed || typeof fundRun !== "function" || typeof fundingPair !== "function")) {
    throw new TypeError("wallet run funding needs both fundRun and fundingPair, without an API key");
  }
  if (!(Number.isFinite(budgetUsd) && budgetUsd > 0)) throw new TypeError("createWorkflowRunner needs a positive budgetUsd");
  const L = { ...DEFAULT_LIMITS, ...(limits || {}), maxDepositUsd: budgetUsd };

  return {
    limits: L,

    /**
     * Check and price a request. Never runs anything, never throws for a bad graph.
     * @param {object} args
     * @param {{ budgetUsd?: number, refreshCatalogs?: boolean }} [o]  the budget for this request (default: the runner's
     *   budgetUsd). A worker whose listing price changes passes the budget a job was accepted under.
     *   Request fresh catalog data after starting the assignment before dispatching inference.
     * @returns {Promise<{ ok: boolean, refusals: Array<{code,message}>, pricing: object|null, inputs: object }>}
     */
    async price(args, { budgetUsd: cap, refreshCatalogs = false } = {}) {
      if (cap !== undefined && !(Number.isFinite(cap) && cap > 0)) throw new TypeError("price: budgetUsd must be a positive number");
      const budget = cap === undefined ? L.maxDepositUsd : cap;
      // The direct rails' deposit check is switched off; the market rule is applied below.
      const limits = { ...L, maxDepositUsd: Number.MAX_SAFE_INTEGER };
      let computed;
      try {
        computed = await computePrice(args, { baseUrl, publicBase, fetch, log, allowShortLinks: false, limits, requireFreshCatalogs: true,
          ...(refreshCatalogs && { catalogMaxAgeMs: 0 }) });
      } catch (e) {
        if (e instanceof GraphArgsError || e instanceof ParamsError) {
          return { ok: false, refusals: [{ code: "BAD_REQUEST", message: e.message }], pricing: null, inputs: {} };
        }
        if (e instanceof GraphRefusedError) return { ok: false, refusals: e.refusals, pricing: null, inputs: {} };
        throw e;
      }
      const refusals = [...(computed.safety.refusals || [])];
      let pricing = computed.pricing;
      if (pricing) {
        const need = marketNeedUsd(pricing.estimatedCostUsd, budget);
        pricing = { ...pricing, depositUsd: need };
        if (need > budget) {
          refusals.push({
            code: "OVER_BUDGET",
            message: `this workflow's estimated cost plus 20% is $${exactUsd(need)}; this listing covers at most $${exactUsd(budget)} — use cheaper models, fewer paid nodes or a lower maxTokens`,
          });
        }
      }
      return {
        ok: !!computed.safety.ok && refusals.length === 0,
        refusals,
        pricing,
        inputs: (computed.read && computed.read.inputs) || {},
        x402: computed.read?.graph?.x402 || null,
      };
    },

    /**
     * Run the priced graph once. Media outputs are written to outDir.
     * @returns {Promise<{ costUsd: number|null, costExact: boolean, notices: string[], outputs: Array }>}
     *   outputs: [{ key, kind: "text", text }] | [{ key, kind: "file", path, filename, byteSize, mime }]
     * @throws on a failed run (message from describeRunFailure; `buyerMessage` is set only
   *   when the message is the provider's per-step errors, safe to show the buyer)
     */
    async run({ pricing, inputs, outDir, fundingId, creator = false, beforeInference = null, onRunComplete = null, executionDeadlineAt = null }) {
      if (executionDeadlineAt !== null && !Number.isSafeInteger(executionDeadlineAt)) throw new TypeError("Invalid Market execution deadline");
      const remaining = executionDeadlineAt === null ? executionLimit : executionDeadlineAt - Date.now();
      if (remaining < 1) {
        throw Object.assign(Error("The Market execution deadline passed before the work began"), { code: "MARKET_SLA_TOO_CLOSE" });
      }
      return withHostedRun(() => withHostedMedia({ publicBase, hostedTransport }, async ({ openStaging, resolveMedia }) => {
        if (beforeInference !== null && typeof beforeInference !== "function") throw new TypeError("beforeInference must be a function or null");
        if (onRunComplete !== null && typeof onRunComplete !== "function") throw new TypeError("onRunComplete must be a function or null");
        // Each provider request must fit what this job was priced for (guardPricedRequests).
        const limits = Array.isArray(pricing.requestLimits) ? pricing.requestLimits : [];
        const { wf, inputs: resolved } = await prepareRunNoodle(
          { graph: pricing.boundGraph, inputs },
          { ...funding, baseUrl, publicBase, fetch, log, hosted: true, executing: true, hostedTransport, openStaging,
            allowShortLinks: false, executionFetch: guardPricedRequests(hostedRunFetch(fetch), limits, { resolveMedia }) },
        );
        wf.catalog = withPricedPromptCaps(wf.catalog, limits);
        const { onProgress, notices } = runNotices(wf, { pricedRequests: limits });
        const execute = async options => {
          if (beforeInference) {
            hostedRunOptions(); // A slow funding reservation can outlast the execution window.
            await beforeInference();
          }
          let result;
          try {
            result = await guardCostReports(wf, { singleSpeech: true, checkedHosted: true, pricedRequests: limits }).run(resolved, hostedRunOptions(options));
          } catch (e) {
            const d = describeRunFailure(e);
            // describeRunFailure returns a new error only when the engine reported per-step
            // (provider) errors; that text may go to the buyer. Anything else stays operator-only.
            // ...unless the failure is the operator's own (a rejected key, an empty balance):
            // the buyer cannot act on it and should not read about the operator's account.
            if (d !== e && !isOperatorSideFailure(d.message)) d.buyerMessage = d.message;
            throw d;
          }
          const outputs = [], unsaved = [];
          let n = 0, hasGame = false;
          const saveFile = async (key, media, output) => {
            let bytes = Buffer.from(await media.bytes(hostedRunOptions()));
            let mime = media.mime || null, ext = extForMedia(bytes, mime, output);
            if (ext === "html") {
              // Market controls the download headers on its own origin. Send a
              // compressed file so a game cannot be rendered there as a web page.
              bytes = await compressGame(bytes, { level: 1 });
              hostedRunOptions();
              ext = "html.gz";
              mime = "application/gzip";
              hasGame = true;
            }
            const safe = String(key).replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "output";
            const filename = `${String(++n).padStart(2, "0")}-${safe}.${ext}`;
            const path = join(outDir, filename);
            writeFileSync(path, bytes, { mode: 0o600 });
            outputs.push({ key, kind: "file", path, filename, byteSize: bytes.length, mime });
          };
          for (const o of resultPorts(wf, result)) {
            const { value } = o;
            if (value === undefined) continue;
            if (value instanceof MediaRef) {
              try {
                await saveFile(o.key, value, o);
              } catch (e) {
                if (!o.variation) throw e;
                hostedRunOptions();
                unsaved.push(`note: "${o.key}" could not be saved and is left out`);
                continue;
              }
              // An output whose step lost a file is delivered with every other file of that step that did arrive.
              for (const { url, what } of otherFiles(result, o)) {
                try {
                  await saveFile(`${o.key} (${what})`, new MediaRef(url, { fetch: wf.client.fetch }));
                } catch {
                  hostedRunOptions(); // past the run's deadline this throws
                  unsaved.push(`note: "${o.key}": ${what} could not be saved and is left out`);
                }
              }
            } else {
              outputs.push({ key: o.key, kind: "text", text: String(value) });
            }
          }
          if (hasGame) notices.push("To play, decompress the .html.gz download and open the resulting .html file in a browser.");
          const costUsd = typeof result.costUsd === "number" && Number.isFinite(result.costUsd) ? result.costUsd : null;
          const run = { costUsd, costExact: result.costExact !== false && costUsd != null, notices: [...notices, ...leftOutNotices(wf, result), ...unsaved], outputs, ...((unsaved.length || lostPaidFile(result, wf)) && { fileLost: true }) };
          if (onRunComplete) await onRunComplete(run);
          return run;
        };
        // A queued job must not reserve funds or mark inference as started.
        return withMakerSlot(wf.graph, async options => {
          const start = () => execute(options);
          return fundRun ? await fundRun(runFundingBudget({ id: fundingId, budgetUsd: pricing.depositUsd,
            pair: await fundingPair(), creator }), start) : await start();
        }, hostedRunOptions({ onProgress }));
      }), Math.min(executionLimit, remaining));
    },
  };
}
