/**
 * Graph directories → MCP tool registry.
 *
 * Each readable .json or .noodle workflow across the directories becomes one tool:
 *   - name        = filename minus its workflow suffix, sanitized to [a-z0-9_-]
 *   - description = comment intent + node chain + output contract + last observed cost
 *                   ("Draft a tagline. text:Idea -> llm; returns text. Runs on NanoGPT …")
 *   - inputSchema = JSON Schema built from the workflow's derived inputs
 *   - call(args)  = wf.run(...) with media args resolved from file paths / URLs
 *
 * All heavy lifting (graph parsing, input derivation, execution, NanoGPT transport)
 * is the `nanoodle` library's; this file only adapts it to the MCP tool shape.
 */
import { NANOGPT_API_ORIGIN, NANOGPT_ALTERNATE_ORIGIN } from "./nanogpt-origin.mjs";
import { readFile, mkdir, open, unlink, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { graphFiles } from "./graph-files.mjs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { workflowExample } from "./workflow-examples.mjs";
import { HUMANIZE_TOOL, HUMANIZE_FALLBACKS, HUMANIZE_INPUT_CAPS, ONE_THREAD_PREFIX, humanizeWriterRecord, checkHumanizeInputs, rebuildHumanizeResult, humanizeFetch, humanizeRunNotes, humanizeExtraProperties, humanizeGraphArgs, humanizeCallOpts, collectSpans, applyHumanizeFallback } from "./humanize.mjs";
import { humanizeCeilingDepositUsd, humanizeDeciderReserveUsd, humanizeDepositUsd, humanizePriceTable } from "./humanize-deposit.mjs";
import { knownUsd, parseUsdNano } from "./usd.mjs";
import { capNanoOf, saleEstimate } from "./sale/terms.mjs";
import { guardCostReports, createSpendMeter } from "./provider-costs.mjs";
import { urlOrigins } from "./redact.mjs";
import { FundingError } from "./run-funding.mjs";
import { dispatchFetch, wrapHostedFetch, withHostedRun, deferHostedResult, hostedRunTimeout, hostedRunOptions, hostedRunFetch, outsideHostedRun } from "./hosted-run.mjs";
import { assertMakerHost, hasSpeechSample, makerRefusals, withMakerSlot } from "./maker-host.mjs";
import { freeMediaPrice, isFreeMediaGraph } from "./free-media.mjs";
import { GAME_INPUTS, isHostedMediaType } from "./media-policy.mjs";
import { callerMediaType, hydrateHostedInputs, isHostedSource } from "./hosted-inputs.mjs";
import { endpointPreflight, hostedEndpointProblems, withHostedEndpoints } from "./hosted-endpoint.mjs";
import { createHostedStaging, hostedStagingProblems, needsHostedStaging } from "./hosted-staging.mjs";
import { nanoGptBackupFetch } from "./nanogpt-backup.mjs";
import { commitCostObservations, costProviderKey, mergeCostRecords, readCostSidecar, workflowCostKey } from "./cost-sidecar.mjs";
import { createWorkflowProgress } from "./workflow-progress.mjs";
import { keyedInputs, matchInputs } from "./workflow-inputs.mjs";
import { SFW_TOOL, createSfwTool, refreshBuiltinDeposits } from "./subnano.mjs";
import { Workflow, MediaRef, mediaFromFile, estimateGraphCost, graphModelKinds, NODE_TYPES, displayName } from "nanoodle";
import { readGraphArgs, checkGraphSafety, priceGraph, bindPaidGraph, forecastGraphCost, refusalsForQuote, pricingVocabulary, authoringGuide, GUIDE_NODE_MODEL_KIND, GraphRefusedError, DEFAULT_LIMITS, guardPricedRequests, guardBilledErrors, withPricedPromptCaps } from "./custom-workflow.mjs";
import { assertGraphSafe, limitRefusals, MAX_REFUSALS, preloadCheck, MAX_LOAD_NODES, hasSavedGame, savedGameRefusal, savedSettingRefusal, hostedTrainingRefusal, patchlingChat, pricedLines } from "./custom-workflow.mjs";
import { estUsd, exactUsd, speechRefusals } from "./custom-workflow.mjs";
import { gunzipSync } from "node:zlib";
import { AsyncLocalStorage } from "node:async_hooks";
import { NanoodleError, dataUrlBytes } from "nanoodle";
import { fetchPublicBytes, requestOnce } from "./subnano.mjs";

/**
 * A graph file → the editor share link that opens it: #g=<b64url(gzip(JSON))>,
 * the same wire format the editor's own 🔗 Share mints and loadFromHash reads.
 * Encoded from the raw file text, so extra keys (x402, comment intent) ride
 * along — the editor ignores what it doesn't know.
 */
export function editorShareUrl(rawText) {
  return `https://nanoodle.com/#g=${gzipSync(rawText).toString("base64url")}`;
}

/** Public NanoGPT catalog endpoints by pricing kind — no API key, `{ data: [...] }`. */
const CATALOG_PATH = {
  chat: "/api/v1/models?detailed=true",
  decision: "/api/v1/decision-models",
  image: "/api/v1/image-models",
  video: "/api/v1/video-models",
  audio: "/api/v1/audio-models",
  model3d: "/api/v1/3d-models",
};

/**
 * The MCP has already chosen the catalog for this run, including any failed
 * reads. The SDK can try a second, unbounded-by-us read when an entry is
 * missing. Let it know there are no additional rows. This keeps a quoted
 * payload on the same catalog and preserves the timeout and failure cache.
 * Only the SDK's anonymous model-list GETs are affected.
 */
function workflowFetch(baseUrl, fetch) {
  const base = String(baseUrl ?? NANOGPT_API_ORIGIN).trim().replace(/\/+$/, "");
  const lists = new Set(["image", "video", "audio", "model3d"].map(kind => base + CATALOG_PATH[kind]));
  return (url, init) => {
    if (lists.has(url) && init?.redirect === "manual" && !init.method && !init.headers && !init.body) {
      return Promise.resolve(Response.json({ data: [] }));
    }
    return fetch(url, init);
  };
}

/** Cached catalog arrays by `${base}|${kind}` — the public catalogs move slowly and every fetch is unauthenticated. */
const catalogCache = new Map();
const CATALOG_TTL_MS = 60 * 60 * 1000;
const PAID_CATALOG_TTL_MS = 5 * 60 * 1000;
/**
 * Failure markers by the same key. An endpoint that's down stays down for more
 * than one call, so one failed round trip covers the next minute instead of
 * every run paying its own — bounded well under the success TTL so a recovered
 * endpoint is picked up promptly.
 */
const catalogFailures = new Map();
const CATALOG_FAIL_TTL_MS = 60 * 1000;
/**
 * A catalog fetch is a nice-to-have on a path that must stay responsive, and
 * node's fetch has no total-request timeout (undici's headers timeout is 300s),
 * so a server that accepts the connection and never answers would otherwise
 * hang startup and every run behind it.
 */
const CATALOG_TIMEOUT_MS = 8000;
/** A priced call waits longer: without a current price it is refused, and NanoGPT's detailed chat catalog can take over 10 s. */
const PAID_CATALOG_TIMEOUT_MS = 15_000;
/**
 * A read is not dropped at its caller's deadline: it goes on this long, and what it brings
 * fills the cache for the next call (startRead).
 */
const CATALOG_READ_LIMIT_MS = 30_000;
const catalogReadLimit = (timeoutMs) => Math.max(timeoutMs, Math.min(4 * timeoutMs, CATALOG_READ_LIMIT_MS));
/** Reads under way by the same key: { fetch, at, late, result }. `late`: it has outlasted a caller's deadline. */
const catalogReads = new Map();
let catalogReadCount = 0;
/**
 * Prices are never used older than PAID_CATALOG_TTL_MS. A catalog priced calls use is read again
 * in the background at this age, so a slow answer arrives before the old copy runs out; that stops
 * once no priced call has used it for PAID_CATALOG_IDLE_MS.
 */
const PAID_CATALOG_REFRESH_MS = 4 * 60 * 1000;
const PAID_CATALOG_IDLE_MS = 30 * 60 * 1000;
const PAID_CATALOG_RETRY_MS = 30 * 1000;
const warmCatalogs = new Map();

async function readCatalog(base, kind, fetch, timeoutMs) {
  const deadline = AbortSignal.timeout(catalogReadLimit(timeoutMs));
  const done = new AbortController();
  const signal = AbortSignal.any([deadline, done.signal]);
  const read = async origin => {
    const response = await fetch(origin + CATALOG_PATH[kind], {
      headers: { Accept: "application/json" },
      signal,
    });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    const rows = await response.json();
    return Array.isArray(rows) ? rows : rows?.data;
  };
  if (base !== NANOGPT_API_ORIGIN || timeoutMs < 2) return read(base);

  // Only public, unauthenticated catalog reads use the alternate. Two
  // sequential half-timeouts lose a valid five-second response from either
  // server. Keep the first read alive until the shared limit instead.
  const retryable = e => e.name === "TimeoutError" || e instanceof TypeError || e.status === 408 || e.status >= 500;
  const attempt = origin => read(origin).then(data => ({ origin, data }), error => ({ origin, error }));
  let timer;
  try {
    const primary = attempt(base);
    const halfway = new Promise(resolve => { timer = setTimeout(resolve, Math.floor(Math.min(timeoutMs, CATALOG_TIMEOUT_MS) / 2)); });
    const early = await Promise.race([primary, halfway]);
    if (early && !early.error) return early.data;
    if (early && !retryable(early.error)) throw early.error;
    deadline.throwIfAborted();
    const alternate = attempt(NANOGPT_ALTERNATE_ORIGIN);
    const first = early || await Promise.race([primary, alternate]);
    if (Array.isArray(first.data) && first.data.length) return first.data;
    if (first.origin === base && first.error && !retryable(first.error)) throw first.error;
    const other = await (first.origin === base ? alternate : primary);
    if (other.error) throw other.error;
    return other.data;
  } finally {
    clearTimeout(timer);
    done.abort();
  }
}

/**
 * Start a read of one catalog, or join the one under way (`join`; only of the same fetch). It
 * settles as { data } or { error }, never throws, and fills the cache whenever it ends, also after
 * every caller has stopped waiting. The cached copy counts its age from the start of its read. It
 * runs outside the caller's hosted run, whose end would otherwise cut it off.
 */
function startRead(key, base, kind, fetch, timeoutMs, { join = true } = {}) {
  const current = catalogReads.get(key);
  if (join && current && current.fetch === fetch) return current;
  const read = { fetch, at: Date.now(), order: ++catalogReadCount, late: false };
  read.result = outsideHostedRun(() => readCatalog(base, kind, fetch, timeoutMs)).then((data) => {
    if (!Array.isArray(data) || !data.length) return { empty: true };
    // A read that began earlier never replaces a later one's copy.
    if (!(catalogCache.get(key)?.order > read.order)) catalogCache.set(key, { at: read.at, order: read.order, data });
    catalogFailures.delete(key);
    return { data };
  }, (error) => ({ error })).finally(() => { if (catalogReads.get(key) === read) catalogReads.delete(key); });
  catalogReads.set(key, read);
  return read;
}

/** A priced call used this catalog: keep it younger than PAID_CATALOG_TTL_MS while such calls go on. */
function keepCatalogWarm(key, base, kind, fetch) {
  const warm = warmCatalogs.get(key);
  if (warm) { warm.usedAt = Date.now(); warm.fetch = fetch; return; }
  const entry = { usedAt: Date.now(), fetch };
  const schedule = (ms) => { setTimeout(refresh, Math.max(ms, 1000)).unref?.(); };
  const next = () => { const hit = catalogCache.get(key); return hit ? hit.at + PAID_CATALOG_REFRESH_MS - Date.now() : PAID_CATALOG_RETRY_MS; };
  const refresh = async () => {
    if (Date.now() - entry.usedAt >= PAID_CATALOG_IDLE_MS) { warmCatalogs.delete(key); return; }
    if (catalogCache.has(key) && next() > 0) return schedule(next()); // a call read it meanwhile
    // A failure is not remembered here: the cached copy may still be good, and a call after it tries for itself.
    const { data } = await startRead(key, base, kind, entry.fetch, PAID_CATALOG_TIMEOUT_MS).result;
    schedule(data ? next() : PAID_CATALOG_RETRY_MS);
  };
  warmCatalogs.set(key, entry);
  schedule(next());
}

/**
 * Fetch the raw public catalog array for each pricing `kind`, keyed for the
 * library's opt-in `catalog` option AND for estimateGraphCost — same shape,
 * one fetch serves both.
 *
 * Best-effort by design: a kind that won't load is simply absent from the
 * result, and both the estimator and every library catalog gate are permissive
 * about a missing/absent model, so the run behaves exactly as it does today.
 * Bounded, too: a caller stops waiting after `timeoutMs`, and a failure is
 * remembered for CATALOG_FAIL_TTL_MS so an outage costs one round trip a minute
 * rather than one per call. A read that is only slow is not a failure: it goes on
 * for the next caller (startRead), who joins it.
 * `maxAgeMs: 0` forces a refetch (the hourly estimate refresh) and bypasses the
 * failure marker; anything else serves a cached array younger than that, so a
 * per-call path (run_noodle) doesn't pay a round trip on every run.
 * `requireFresh` uses a five-minute cache and omits a catalog if its refresh
 * fails. With `keepWarm` it is also refreshed in the background from then on. Hosted price checks need to see that models are currently priceable.
 * `consequence` is appended to the failure log line, so each caller can name
 * what its own users lose.
 */
export async function fetchCatalogs(kinds, { baseUrl = NANOGPT_API_ORIGIN, fetch = globalThis.fetch, log = () => {},
  requireFresh = false, maxAgeMs = requireFresh ? PAID_CATALOG_TTL_MS : CATALOG_TTL_MS, timeoutMs = requireFresh ? PAID_CATALOG_TIMEOUT_MS : CATALOG_TIMEOUT_MS, keepWarm = requireFresh, consequence = "" } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  const catalogs = {};
  // A stale copy still beats nothing: the payload gates and the forecast are both
  // better off with last hour's catalog than with none — but say so, or an
  // endpoint that never recovers serves indefinitely-old limits invisibly.
  const serveStale = (kind, hit, why) => {
    catalogs[kind] = hit.data;
    const mins = Math.round((Date.now() - hit.at) / 60000);
    log(`${kind} catalog refresh failed (${why}) — clamping against the copy cached ${mins} min ago${consequence}`);
  };
  await Promise.all([...kinds].map(async (kind) => {
    if (!CATALOG_PATH[kind]) return;
    const key = `${base}|${kind}`;
    const hit = catalogCache.get(key);
    if (keepWarm && maxAgeMs > 0) keepCatalogWarm(key, base, kind, fetch);
    if (hit && Date.now() - hit.at < maxAgeMs) { catalogs[kind] = hit.data; return; }
    const failed = catalogFailures.get(key);
    if (failed && Date.now() - failed.at < Math.min(CATALOG_FAIL_TTL_MS, maxAgeMs)) {
      if (hit && !requireFresh) serveStale(kind, hit, failed.why);
      return; // already logged when the failure was recorded
    }
    // maxAgeMs 0 asks for prices read from now on, so it never joins an earlier read.
    const read = startRead(key, base, kind, fetch, timeoutMs, { join: maxAgeMs > 0 });
    // A run that can go without the catalog does not wait again for one already known to be slow.
    if (read.late && !requireFresh) { if (hit) serveStale(kind, hit, "still waiting for it"); return; }
    let timer;
    const waited = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, { waited: true }); });
    const { data, empty, error } = await Promise.race([read.result, waited]).finally(() => clearTimeout(timer));
    if (data) { catalogs[kind] = data; return; }
    if (empty) {
      catalogFailures.set(key, { at: Date.now(), why: "empty" });
      const impact = requireFresh ? "" : " — those graphs run without the model's declared limits";
      log(`${kind} catalog came back empty${impact}${consequence}`);
      return;
    }
    let why;
    if (error) {
      why = error.name === "TimeoutError" ? `no response in ${catalogReadLimit(timeoutMs)}ms` : error.message;
      catalogFailures.set(key, { at: Date.now(), why });
    } else {
      why = `no response in ${timeoutMs}ms`;
      // Still under way: only its end decides whether this is an outage.
      if (!read.late) read.result.then((r) => { if (r.error) catalogFailures.set(key, { at: Date.now(), why: r.error.message }); });
      read.late = true;
    }
    if (hit && !requireFresh) { serveStale(kind, hit, why); return; }
    if (requireFresh) { log(`could not refresh ${kind} catalog (${why})${consequence}`); return; }
    log(`could not load ${kind} catalog (${why}) — those graphs run without the model's declared limits${consequence}`);
  }));
  return catalogs;
}

/**
 * Hand the public catalog(s) each hosted graph needs to that graph's Workflow,
 * so the library's catalog-driven payload gates actually apply: variations
 * clamped to the model's real `max_output_images`, refs to `max_input_images`,
 * catalog-declared video dim names, audio `max_chars`. Without this the MCP
 * builds every Workflow catalog-less and sends whatever the graph asked for —
 * and pays for it.
 *
 * `Workflow.catalog` is read at run time, and graphs load from disk before any
 * network call, so assigning after construction is the shape that works: it
 * takes effect on the next run, and a periodic re-call swaps in fresh data.
 * Returns the catalogs (also stashed on `registry.catalogs`) so a caller that
 * needs them for something else — the cost forecast — doesn't refetch.
 *
 * Best-effort: a catalog that won't load leaves those tools unclamped, i.e.
 * exactly today's behavior, and never blocks startup.
 */
export async function attachCatalogs(registry, { baseUrl = NANOGPT_API_ORIGIN, fetch = globalThis.fetch, log = () => {}, maxAgeMs = CATALOG_TTL_MS, timeoutMs = CATALOG_TIMEOUT_MS, consequence = "" } = {}) {
  const needed = new Set();
  for (const t of registry.tools) {
    if (!t.wf) continue; // Built-in tools have no graph.
    for (const k of graphModelKinds(t.wf.graph)) needed.add(k);
  }
  if (!needed.size) {
    registry.catalogs = {};
    refreshBuiltinDeposits(registry);
    return registry.catalogs;
  }
  const catalogs = await fetchCatalogs(needed, { baseUrl, fetch, log, maxAgeMs, timeoutMs, consequence });
  registry.catalogs = catalogs;
  // Only overwrite a tool's catalog when something loaded — a failed refresh
  // must not strip the limits an earlier successful one installed.
  if (Object.keys(catalogs).length) for (const t of registry.tools) if (t.wf) t.wf.catalog = catalogs;
  refreshBuiltinDeposits(registry);
  return catalogs;
}

/**
 * Attach those same catalogs (see attachCatalogs) and, from the same fetch,
 * forecast every tool's per-run cost UP FRONT into
 * `registry.estimates` (name → {usd, exact, priced, unpriced}). The charge gate
 * reads the estimates so the very first quote for a tool that has never run
 * still deposits enough to cover it — instead of a flat guess.
 *
 * Best-effort by design: a catalog that won't load leaves those tools without an
 * estimate (the gate falls back to its flat opening deposit + whatever it later
 * learns from real runs) and unclamped, i.e. today's behavior. Pass the same
 * `baseUrl`/`fetch` the runs use so the forecast is priced against — and the
 * gates read from — the same NanoGPT instance that bills them.
 * Re-callable — a periodic refresh keeps estimates AND catalogs fresh; it
 * refetches rather than reusing the cached copy a per-call path would take.
 */
export async function attachEstimates(registry, { baseUrl = NANOGPT_API_ORIGIN, fetch = globalThis.fetch, log = () => {} } = {}) {
  const catalogs = await attachCatalogs(registry, {
    baseUrl, fetch, maxAgeMs: 0,
    consequence: ", and quote the flat opening deposit until they've run",
    log: (line) => log("catalog: " + line),
  });
  // Nothing priceable in any graph, or no catalog loaded at all → nothing to forecast.
  if (!Object.keys(catalogs).length) return (registry.estimates = {});

  const estimates = {};
  for (const t of registry.tools) {
    if (!t.wf) continue;
    try {
      const e = estimateGraphCost(t.wf.graph, catalogs);
      if (e.priced > 0) estimates[t.name] = e;
    } catch (e) { log(`cost forecast for ${t.name} failed: ${e.message}`); }
  }
  registry.estimates = estimates;
  return estimates;
}

/** Input kinds accepted by the library's mediaFromFile. A saved Game is HTML text instead. */
const MEDIA_KINDS = new Set(["image", "audio", "video", "model3d", "document", "inpaint"]);

/** Best-effort file extension for a media MIME type (the library doesn't export its own map). */
const MIME_EXT = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/aac": "aac",
  "audio/flac": "flac", "audio/mp4": "m4a",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
  "model/gltf-binary": "glb",
};

/** Extension from mime, falling back to magic bytes — hosted media often arrives as octet-stream.
 * Restrict active downloads to the engine's matching output ports. */
export function extForMedia(bytes, mime, output = null) {
  const type = String(mime || "").split(";")[0].trim().toLowerCase();
  if (output?.type === "game" && output.port === "game" && type === "text/html") return "html";
  if (output?.local && output.type === "trainnet" && output.port === "preview" && type === "text/html") return "html";
  if (["circuit", "case"].includes(output?.type) && output.port === "files" && type === "application/zip") return "zip";
  if (output?.type === "dupload" && output.port === "document") {
    if (type === "application/pdf") return "pdf";
    if (type === "text/plain") return "txt";
    if (type === "text/markdown") return "md";
    if (type === "text/csv") return "csv";
  }
  if (Object.hasOwn(MIME_EXT, type)) return MIME_EXT[type];
  const b = bytes || [];
  const ascii = (o, n) => String.fromCharCode(...Array.from(b.slice(o, o + n)));
  if (b.length >= 12 && ascii(0, 4) === "glTF") return "glb";
  if (b.length > 12 && ascii(4, 4) === "ftyp") return "mp4";
  if (ascii(0, 4) === "RIFF") return ascii(8, 4) === "WAVE" ? "wav" : ascii(8, 4) === "WEBP" ? "webp" : "bin";
  if (b[0] === 0x89 && ascii(1, 3) === "PNG") return "png";
  if (b[0] === 0xff && b[1] === 0xd8) return "jpg";
  if (ascii(0, 4) === "GIF8") return "gif";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "webm";
  if (ascii(0, 4) === "OggS") return "ogg";
  if (ascii(0, 3) === "ID3" || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return "mp3"; // ID3 tag or bare MPEG frame sync, matching the JS SDK's sniffMime
  return "bin";
}

/** Error the server maps to JSON-RPC -32602 (invalid params) instead of a tool-result error. */
export class ParamsError extends Error {
  constructor(message) { super(message); this.mcpCode = -32602; }
}

function sanitizeName(file) {
  const stem = basename(file).replace(/(?:(?:\.noodle-graph)?\.json|\.noodle)$/i, "");
  const name = stem.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return name || "graph";
}

/** Chain label for one node: bare type, or type:Name when the author named it. */
function nodeLabel(n) {
  const name = typeof n.name === "string" ? n.name.trim() : "";
  return name ? `${n.type}:${name}` : n.type;
}

/** Non-comment nodes in dependency order (local Kahn sort — keeps us on the library's public API). */
function orderedNodes(graph) {
  const indeg = new Map(graph.nodes.map((n) => [n.id, 0]));
  const out = new Map(graph.nodes.map((n) => [n.id, []]));
  for (const l of graph.links) {
    indeg.set(l.to.node, (indeg.get(l.to.node) || 0) + 1);
    if (out.has(l.from.node)) out.get(l.from.node).push(l.to.node);
  }
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const queue = graph.nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(byId.get(id));
    for (const next of out.get(id) || []) {
      indeg.set(next, indeg.get(next) - 1);
      if (indeg.get(next) === 0) queue.push(next);
    }
  }
  const nodes = order.length === graph.nodes.length ? order : graph.nodes; // cyclic → raw order
  return nodes.filter((n) => n.type !== "comment");
}

function typeChain(graph) {
  const nodes = orderedNodes(graph);
  // Adjacent identical labels collapse to label×N — named nodes rarely collapse (labels differ).
  const runs = [];
  for (const label of nodes.map(nodeLabel)) {
    const last = runs[runs.length - 1];
    if (last && last.label === label) last.n++;
    else runs.push({ label, n: 1 });
  }
  return runs.map((r) => (r.n > 1 ? `${r.label}×${r.n}` : r.label)).join(" -> ");
}

/*
 * Media class per node type, for the landing page's tinted pipeline chips.
 * Classed by what the node produces; a type missing here just renders in the
 * neutral tint, so new node types degrade gracefully.
 *
 * Every key must be a live nanoodle NODE_TYPES entry — a retired type here is
 * dead weight, because loadTools drops any graph whose types the library no
 * longer knows (it warns, and a warned graph never becomes a tool). The
 * chip-kinds guard in tests/chip-kinds.test.mjs enforces that.
 */
export const CHIP_KINDS = {
  ...Object.fromEntries(Object.values(GAME_INPUTS).map(type => [type, "text"])),
  text: "text", join: "text", choice: "text", transcribe: "text", dupload: "text", split: "text", compare: "text",
  llm: "llm", vision: "llm", decide: "llm", game: "llm", motiondirector: "llm", artdirector: "llm",
  trainnet: "llm",
  circuit: "image", case: "image", program: "llm",
  draw2d: "image", build3d: "image", render3d: "image", "slice-3d": "image", "sprite-stack-render": "image",
  spellforge: "image", livingworlds: "image",
  animated: "image", facerig: "image", lipsync3d: "image", skeleton: "image", localskeleton: "image", moveset: "image",
  composite: "image", mask: "image", qr: "image", lettering: "image",
  animate2d: "video", particles: "video", transitionimage: "video", transitionvideo: "video",
  depthshift: "video", vlettering: "video", trimvideo: "video", overlayvideo: "video",
  mixaudio: "audio", cleanvoice: "audio", splitsong: "audio", videosound: "video",
  image: "image", upload: "image", edit: "image", resize: "image", inpaint: "image", vframes: "image",
  tvideo: "video", ivideo: "video", vupload: "video", lipsync: "video", soundtrack: "video", vedit: "video", combine: "video",
  aupload: "audio", music: "audio", tts: "audio", extractaudio: "audio", trim: "audio", remix: "audio",
};

/**
 * The chain as data for the landing page's cards: bare types (names would
 * overflow a chip) collapsed like typeChain, each with its media class.
 */
function chainSteps(graph) {
  const runs = [];
  for (const n of orderedNodes(graph)) {
    const last = runs[runs.length - 1];
    if (last && last.label === n.type) last.n++;
    else runs.push({ label: n.type, kind: CHIP_KINDS[n.type] || "any", n: 1 });
  }
  return runs;
}

/**
 * "org/model" → "model": the org prefix is noise in a one-line description.
 * Only the first segment goes — deeper paths like "org/model/variant" keep
 * "model/variant", where the tail alone would be generic.
 */
function shortModel(model) {
  const segs = String(model).split("/");
  return segs.length > 1 ? segs.slice(1).join("/") : segs[0];
}

/**
 * The first comment node's text doubles as the tool's stated intent — the
 * author's own words lead the description. One line, capped, sentence-final.
 */
function graphIntent(graph) {
  const c = graph.nodes.find((n) => n.type === "comment" && String((n.fields || {}).text || "").trim());
  if (!c) return "";
  let text = String(c.fields.text).replace(/\s+/g, " ").trim();
  if (text.length > 200) {
    let cut = text.slice(0, 197);
    // A cut landing mid-surrogate-pair leaves a lone surrogate — strict-UTF-8 JSON
    // parsers (Rust MCP clients) then reject the whole tools/list response.
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    text = cut + "…";
  }
  return /[.!?…]$/.test(text) ? text : text + ".";
}

// These nodes return complementary files and text. Don't enumerate every
// field on arbitrary nodes: a provider's metadata can contain signed links.
const MULTI_PORT_RESULTS = new Map([
  ["game", "a playable HTML game, available screenshots (start, map and cast) and a playtest report"],
  ["trainnet", "trained network JSON, an HTML preview, sample image, sheet, guide and report"],
  ["draw2d", "a PNG drawing, sprite sheet, JSON layout and report"],
  ["build3d", "a GLB model, preview, pose sheet and report"],
  ["circuit", "a board preview, schematic, GLB, parts list, netlist, circuit text, report and available ZIP files"],
  ["case", "a GLB enclosure, preview, report and available ZIP files"],
  ["program", "CircuitPython code and its static check report. The program is never run"],
  ["animated", "a GLB with a new animation clip, preview, pose sheet and report"],
  ["localskeleton", "a fitted humanoid GLB, joint views and report"],
  ["skeleton", "a fitted humanoid GLB, joint views and report"],
  ["moveset", "an animated GLB, pose sheet, preview and clip list"],
  ["facerig", "a fitted GLB, controls, preview, pose sheet and report"],
  ["spellforge", "a transparent PNG, sprite sheet, JSON layout, design plan and report"],
  ["livingworlds", "an animated island GLB, preview, sheet, map, design plan and report"],
  ["lipsync3d", "a speaking GLB, controls, preview, pose sheet and report, plus original audio and cues for recordings"],
  ["dupload", "a document and its text when available"],
  ["split", "split text"],
  ["compare", "text and the comparison decision"],
  ["vedit", "edited video and any matte and cutout videos"],
  ["splitsong", "separate audio tracks"],
  ["videosound", "video and audio when available"],
  ["vframes", "video frames"],
  ["slice-3d", "slice sheet, layout and image preview"],
  ["sprite-stack-render", "image preview and MP4 for animated sheets or turntables"],
]);
const PICTURE_NODES = new Set(["image", "edit", "inpaint"]);

/**
 * "returns …" segment from wf.outputs: text plainly; media with the sink's model /
 * size, plus the on-disk contract. Name each kind of file a multi-port
 * step returns. The model may return fewer pictures than requested.
 */
function describeOutputs(wf) {
  const byId = new Map(wf.graph.nodes.map((n) => [n.id, n]));
  let mediaFiles = 0, hasText = false;
  const parts = wf.outputs.map((o) => {
    if (MULTI_PORT_RESULTS.has(o.type)) {
      const files = o.ports.filter(p => p.type !== "text").length;
      mediaFiles += files;
      hasText ||= files < o.ports.length;
      return MULTI_PORT_RESULTS.get(o.type);
    }
    const kind = (o.ports && o.ports[0] && o.ports[0].type) || o.type; // odd types may declare no ports
    if (kind === "text") { hasText = true; return "text"; }
    const f = (byId.get(o.nodeId) || {}).fields || {};
    const details = [];
    if (f.model) details.push(shortModel(f.model));
    if (kind === "image" && f.size && f.size !== "auto") details.push(String(f.size).replace("x", "×"));
    const variations = PICTURE_NODES.has(o.type) && Number(f.variations) > 1;
    mediaFiles += variations ? 2 : 1;
    return `${kind}${details.length ? ` (${details.join(", ")})` : ""}${variations ? " and any additional variations" : ""}`;
  });
  if (!parts.length) return "";
  const joined = parts.join(" + ");
  if (!mediaFiles) return `returns ${joined}`;
  const pathNote = `(file path${mediaFiles > 1 ? "s" : ""} in result)`;
  return hasText ? `returns ${joined}; media saved to disk ${pathNote}` : `returns ${joined} saved to disk ${pathNote}`;
}

/** Whether any node of the graph calls the NanoGPT API (and so needs a key or a wallet). */
export function callsNanoGpt(graph) {
  return Array.isArray(graph?.nodes) && graph.nodes.some((n) => n && NODE_TYPES[n.type]?.network);
}

/**
 * One place assembles the whole description so it can be re-run when pieces change.
 * `cost` (last observed run) is an optional segment wired in separately — pass it
 * pre-rendered. A comment-only graph has no chain — the intent stands alone.
 */
function buildDescription(wf, spendSource, { cost, name, local = false } = {}) {
  const example = workflowExample(name);
  const intent = graphIntent(wf.graph);
  const chain = typeChain(wf.graph);
  const returns = describeOutputs(wf);
  // A local (stdio) server says plainly when a graph calls no NanoGPT model: such a
  // call spends nothing. A listener keeps the paid sentence, which its payment gates
  // rewrite into their own price line.
  const spend = local && !callsNanoGpt(wf.graph)
    ? `Calls no NanoGPT model, so a call spends no credit${cost ? `; ${cost}` : ""}.`
    : `Runs on NanoGPT — every call spends real credit from ${spendSource}${cost ? `; ${cost}` : ""}.`;
  return `${intent ? `${intent} ` : ""}${chain ? `${chain}${returns ? `; ${returns}` : ""}. ` : ""}` + spend +
    (example ? ` Example: ${example.title} (${example.play}). ${example.description}` + (example.skill ? ` Agent skill: ${example.skill}` : "") : "");
}

/**
 * USD figure shared by the result's `cost: $X` line and the paid receipt's
 * "settled at actual cost" clause, so the two never disagree.
 * Four decimal places ($0.0201, $0.0656 — not the deposit line's cent rounding).
 * A positive cost under $0.0001 keeps up to eight digits: a ⚖️ Decide answer
 * is ~$0.000002 and must not read as $0.0000.
 */
export function formatCostUsd(usd) {
  const n = knownUsd(usd);
  if (n == null) return "0.0000";
  if (n > 0 && n < 0.0001) return n.toFixed(8).replace(/0+$/, "");
  return n.toFixed(4);
}

/** Milliseconds → compact human duration ("15s", "2m 10s") for ETA copy. */
export function fmtDur(ms) {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.floor(s / 60), r = s % 60;
  return r ? `${m}m ${r}s` : `${m}m`;
}

/**
 * "last run $X, ~Ys" from the cost sidecar record — the only description
 * segment that changes at runtime. Trailing zeros trimmed but never past cents;
 * a run whose calls didn't all report a price renders "+" (it cost at least X)
 * — that rules out the "<$0.0001" claim too, since the recorded figure is only
 * a floor. Duration renders only when it's long enough to matter (≥ 2.5s):
 * callers plan around a 15-second image or a 2-minute video, not a sub-second
 * text run — and near-instant timings would churn descriptions for nothing.
 */
export function renderCost(rec) {
  if (!rec || typeof rec.usd !== "number" || !Number.isFinite(rec.usd)) return "";
  const dur = typeof rec.ms === "number" && rec.ms >= 2500 ? `, ~${fmtDur(rec.ms)}` : "";
  if (rec.usd < 0.0001 && rec.exact !== false) return `last run <$0.0001${dur}`;
  const usd = rec.usd.toFixed(4).replace(/(\.\d{2}\d*?)0+$/, "$1");
  return `last run $${usd}${rec.exact === false ? "+" : ""}${dur}`;
}

/**
 * One rendered cost segment. The dollar figure contains a period (`$0.0011`),
 * and a duration or "+" may follow it. The sentence period is the look-ahead,
 * so a later run replaces the segment instead of gluing the next price onto
 * the leftover fraction (`last run $0.0011.0026`).
 */
const OBSERVED_COST = /; last run (?:<\$0\.0001|\$\d+\.\d+\+?)(?:, ~(?:\d+m(?: \d+s)?|\d+s))?(?=\.)/;

/**
 * Drop a previous "last run …" segment and insert the new one before the period,
 * matching buildDescription. Built-ins have no graph to rebuild the sentence from.
 */
function withObservedCost(description, rec) {
  const cost = renderCost(rec);
  const stripped = String(description).replace(OBSERVED_COST, "");
  if (!cost) return stripped;
  return stripped.replace(/(every call spends real credit from [^.;]+)/, `$1; ${cost}`);
}

export { keyedInputs };

export function buildInputSchema(wf, inputs = keyedInputs(wf), { remote = false, hosted = false } = {}) {
  const properties = {};
  const required = [];
  for (const { inp, safe, optional, hasDef } of inputs) {
    if ((remote || hosted) && inp.field === "game") continue;
    const prop = { type: "string" };
    const bits = [];
    // Over HTTP a path would name a file on the server, so it is refused (see resolveInputs).
    if (inp.field === "game") bits.push("Game to change — saved HTML file path, HTML text, https URL or data: URL");
    else if (inp.kind === "document") bits.push(`PDF, TXT, Markdown or CSV — ${remote ? "data: URL" : "file path or data: URL"}`);
    else if (MEDIA_KINDS.has(inp.kind)) bits.push(`${inp.kind === "inpaint" ? "image" : inp.kind} — ${remote ? "https URL or data: URL" : "file path or https URL"}`);
    else if (inp.label && inp.label !== safe) bits.push(inp.label);
    else if (safe !== inp.key) bits.push(inp.key);
    if (inp.options?.length) prop.enum = inp.options.map(String);
    if (hasDef && !MEDIA_KINDS.has(inp.kind) && inp.field !== "game") {
      const d = String(inp.def);
      bits.push(`default: ${JSON.stringify(d.length > 120 ? d.slice(0, 117) + "..." : d)}`);
    }
    // A non-optional input with a baked-in default still runs when omitted (the library
    // backfills it), so only inputs that would actually fail are marked required — and
    // starred, so the designation survives clients that don't render `required`.
    if (!optional && !hasDef) {
      required.push(safe);
      bits.unshift("* required");
    } else {
      bits.push("optional");
    }
    if (bits.length) prop.description = bits.join("; ");
    properties[safe] = prop;
  }
  return { type: "object", properties, ...(required.length ? { required } : {}) };
}

/** A call using the author's saved inputs, never a claim about generated output. */
function savedSample(wf) {
  const inputs = keyedInputs(wf);
  if (inputs.some(({ optional, hasDef }) => !optional && !hasDef)) return null;
  const subject = inputs.find(({ inp, optional, hasDef }) => !optional && hasDef && ["text", "textarea"].includes(inp.kind));
  return {
    label: subject ? subject.inp.key : "Saved inputs",
    text: subject ? Array.from(String(subject.inp.def)).slice(0, 400).join("") + (Array.from(String(subject.inp.def)).length > 400 ? "…" : "") : "Uses the inputs included in this graph.",
  };
}

let saveSeq = 0;

/** Reserved name of the always-present share-link / custom-graph tool. */
const RUN_NOODLE_NAME = "run_noodle";
/** Reserved names of the free design helpers listed next to run_noodle. */
export const PRICE_NOODLE_NAME = "price_noodle";
export const NOODLE_GUIDE_NAME = "noodle_guide";
/** Model catalog kinds noodle_guide can list. */
const GUIDE_KINDS = ["chat", "decision", "image", "video", "audio", "model3d"];

/**
 * `url` / `graph` / `inputs`: the arguments run_noodle and price_noodle share.
 * `remote`: an HTTP listener, which follows no short link and reads no local file.
 */
const graphArgProperties = ({ remote = false } = {}) => ({
  url: {
    type: "string",
    description: remote
      ? "A nanoodle share link — a full URL (nanoodle.com/#g=…, /play.html#a=…) or a bare #g=/#j=/#a= fragment. " +
        "This server does not follow short links. Pass url OR graph."
      : "A nanoodle share link — a full URL (nanoodle.com/#g=…, /play.html#a=…, or a " +
        "da.gd/TinyURL short link) or a bare #g=/#j=/#a= fragment. Pass url OR graph.",
  },
  graph: {
    type: ["object", "string"],
    description:
      'A custom workflow graph you composed: { "nodes": [{ "id", "type", "name"?, "fields": {...} }], ' +
      '"links": [{ "from": { "node", "port" }, "to": { "node", "port" } }] } (an object, or the same as a JSON string). ' +
      "Call noodle_guide for the node types, ports and priced models. Pass url OR graph.",
  },
  inputs: {
    type: "object",
    description:
      'Workflow inputs keyed by their friendly names — the same keys the graph would take, ' +
      `e.g. { "Idea": "a lighthouse at dawn" }. Media inputs take ${remote ? "a public https URL or an inline base64 data: URL. Documents require a base64 data: URL (PDF, TXT, Markdown or CSV)" : "a file path or https URL"}. ` +
      (remote ? "To change a game, wire in another Game step. " : "Game_to_change accepts saved HTML as a file path, HTML text, https URL or data: URL. ") +
      "Omit to run the graph with its saved defaults.",
    additionalProperties: { type: "string" },
  },
});

/**
 * MCP tool annotations (the spec's ToolAnnotations) plus a human title for
 * every tool this server lists. Directory reviewers read them: the Claude
 * Connectors Directory portal flags any tool missing a title or a
 * readOnlyHint/destructiveHint, and OpenAI's directory asks for all three
 * hints — so they are classified honestly here, once, at the source:
 * - READ: free lookups that run nothing and change nothing (price/guide).
 * - EXECUTE: runs a workflow. It can spend real model credit and produces
 *   a new result, so it is neither read-only nor idempotent.
 *   No tool here deletes or overwrites caller data, so destructiveHint stays
 *   false throughout — the spend is disclosed in each description instead.
 */
const READ_ANNOTATIONS = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const EXECUTE_ANNOTATIONS = Object.freeze({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });

/** Human-readable tool title from its machine name ("hello-noodle" → "Hello noodle"). */
const toolTitle = (name) => name.replace(/[_-]+/g, " ").replace(/^./, (c) => c.toUpperCase());

/**
 * The one tool that isn't tied to a saved file: it takes any nanoodle share
 * link, or a graph the caller composed, and runs it.
 */
const runNoodleTool = (spendSource, { remote = false, checked = remote, local = false } = {}) => ({
  name: RUN_NOODLE_NAME,
  title: "Run a workflow",
  annotations: EXECUTE_ANNOTATIONS,
  description:
    "Run any nanoodle workflow: pass a share link as `url` (a nanoodle.com/#g=… workflow link, a " +
    `nanoodle.com/play.html#a=… app link${remote ? "" : ", or a da.gd/TinyURL short link to one"}) OR a custom ` +
    "workflow graph you composed as `graph`, plus any workflow inputs as `inputs`. Design with " +
    "noodle_guide, check the estimated cost with price_noodle (free), then run it here. " +
    "Connect the network output of collisionnet, effectsnet or steeringnet to Game's collision, effects or steering input. " +
    "For a standing humanoid, connect Local Skeleton (localskeleton) or Skeleton (skeleton) to Moveset (moveset), then Game. " +
    "For a recorded line, use Face Rig (facerig) once, then Lip Sync 3D (lipsync3d) with a fitted GLB and audio. " +
    "For speech during play, connect voicenet.network to game.voice. Reusing a rig avoids new placement charges. " +
    "To add a motion clip to a GLB, wire its model output to Animated (animated.mesh). " +
    "For hardware, wire circuit.circuit to case.circuit or program.circuit. Circuit and Case need the circuit kit. Read the reports before using the files. " +
    "Use Build 3D (build3d) for a paid character model. Spell Forge and Living Worlds render locally. Art Director adds one optional paid edit. " +
    (local
      ? `Each NanoGPT model call spends real credit from ${spendSource}. Local steps alone use no model credit. `
      : `Model calls use NanoGPT — every call spends real credit from ${spendSource}. Eligible workflows without models run immediately for free. `) +
    (remote && checked ? "Custom endpoints send data only to opted-in public HTTPS services. " : "") +
    "Direct share links decode locally; " +
    (remote
      ? "this server follows no short link and reads no file on its own disk" +
        (checked ? ", and it runs only graphs that pass its safety checks (price_noodle lists what stops a run here; allowed node types: see noodle_guide)." : ".")
      : "only fragment-less short links trigger a network read, and it carries no credentials."),
  inputSchema: { type: "object", properties: graphArgProperties({ remote }) },
});

/** Free: the itemized price of a graph, without running it or creating a quote. */
const priceNoodleTool = ({ remote = false, local = false } = {}) => ({
  name: PRICE_NOODLE_NAME,
  title: "Price a workflow (free)",
  // openWorldHint: resolving a fragment-less short link reads the network.
  annotations: { ...READ_ANNOTATIONS, openWorldHint: true },
  description:
    "Free, never charged: price a workflow before you run it. Takes the same `url` OR `graph` " +
    "and `inputs` as run_noodle and returns the estimated cost (itemized per paid node: node, " +
    "model, basis, USD), the 20% service fee on the actual cost, the deposit a paid server would " +
    "hold (the most a run can be charged), the likely refund, and every problem that would stop the " +
    (local
      ? "graph from running. For local workflows, check thisServer.ok. The separate pricing.safety verdict applies to paid hosting. "
      : "graph from running; iterate until pricing.safety.ok is true. ") +
    "It never runs anything and creates no payment. " +
    "Collision, Effects and Steering Network recipes are free. Building a Game uses a paid model. " +
    "Skeleton (skeleton) uses one chat call. Local Skeleton (localskeleton) and Moveset (moveset) run without a provider. " +
    "Face Rig (facerig) makes one chat call. Lip Sync 3D (lipsync3d) can run free with a saved rig and a recording. " +
    "For Animated, include the GLB source and its wire to animated.mesh. Set rounds to 0 for one edit. " +
    "Circuit and Case require the circuit kit and can make several calls even with rounds=0. Program checks CircuitPython by reading it. " +
    "Spell Forge and Living Worlds use no model credit. Art Director adds a single chat call. " +
    (remote ? "Pricing never downloads uploads or contacts custom endpoints. The run checks remote files and endpoint availability. " : "") +
    "Workflow: design with noodle_guide → price_noodle → run_noodle.",
  inputSchema: { type: "object", properties: graphArgProperties({ remote }) },
});

/** Free: how to author a graph, plus the priced models. */
const noodleGuideTool = () => ({
  name: NOODLE_GUIDE_NAME,
  title: "Workflow authoring guide (free)",
  annotations: READ_ANNOTATIONS,
  description:
    "Free, never charged: how to write a custom nanoodle workflow graph for run_noodle — the node " +
    "types this server runs (inputs, outputs, key fields), the wiring rules, a complete example " +
    "graph, hosted NanoGPT model candidates with their unit prices, Game, Draw 2D, Build 3D, Animated (node_type: animated), Skeleton, Local Skeleton (localskeleton), Moveset, Face Rig (facerig), Lip Sync 3D (lipsync3d), Motion Director, " +
    "Game networks (collisionnet, effectsnet, steeringnet, voicenet), Art Director (artdirector), Spell Forge (spellforge), Living Worlds (livingworlds), " +
    "Circuit (circuit), Case (case), Program (program), " +
    "and wiring for media steps including slice-3d, sprite-stack-render, particles, animate2d, transitionimage and transitionvideo. " +
    "Covers uploads and documents, Split and Compare, opt-in public HTTPS endpoints, vision, inpainting, video editing and audio processing. " +
    "Voice Network gives Game local English speech without a recording. " +
    "Eligible workflows without model calls run free. Lip sync (lipsync) uses a paid video model. Lip Sync 3D (lipsync3d) animates a fitted GLB without a model call. Filter with " +
    "`kind`, `node_type`, `search` (model ID substring) and `limit`. Use `format_only` to skip catalog reads. " +
    "Then check the estimated cost with price_noodle before calling run_noodle.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: GUIDE_KINDS, description: "Only list models of this kind." },
      search: { type: "string", description: "Only list models whose id contains this text." },
      node_type: { type: "string", enum: Object.keys(GUIDE_NODE_MODEL_KIND), description: "Look up a node and limit model candidates to its catalog. Local steps have no model catalog." },
      format_only: { type: "boolean", description: "Return the graph format, rules and example without looking up models." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "How many models to list (default 20)." },
    },
  },
});

/**
 * The media URLs a caller over HTTP passed to the call in progress, each with
 * its input's kind (a Map per tools/call, see loadTools' callTool). Kept per
 * call so a URL one caller chose never changes how another call's provider
 * media is fetched.
 */
const callerMediaUrls = new AsyncLocalStorage();
const CALLER_MEDIA_MAX_BYTES = 200 * 1024 * 1024;
const CALLER_MEDIA_TIMEOUT_MS = 300_000;

function hrefOf(input) {
  try { return new URL(typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "")).href; } catch { return null; }
}

function noteCallerMedia(value, kind) {
  const href = hrefOf(value);
  if (href) callerMediaUrls.getStore()?.set(href, kind);
}

/** Recognised types, for refusal texts. */
const CALLER_MEDIA_TYPES = "PNG, JPEG, GIF, WebP, AVIF or HEIC images; WAV, MP3, AAC, M4A, Ogg or FLAC audio; MP4, MOV, WebM or MKV video; a binary glTF (.glb) for a 3D model";

/**
 * Node types the engine marks `local` that read no media wired into them: the
 * text steps, Game networks, a note, and the input nodes, where a caller's media enters.
 */
export const LOCAL_STEPS_WITHOUT_MEDIA = Object.freeze([...Object.values(GAME_INPUTS), "text", "choice", "join", "split", "compare", "comment", "upload", "aupload", "vupload", "mupload", "dupload"]);
/**
 * Provider steps that also read media on this machine, and the input ports it
 * comes through: inpaint composites its mask onto the image (any port), decide
 * shrinks every image it judges (its img ports), and lipsync trims audio a model
 * refused as too long (its audio ports). Makers read assets in Chromium,
 * and both linked-sound steps open their input here to measure its duration.
 */
export const PROVIDER_STEPS_READING_MEDIA = Object.freeze({
  inpaint: /^/, decide: /^img\d*$/, lipsync: /^audio\d*$/,
  tts: /^audio$/, // an inline voice sample may need probing and conversion
  game: /^/, draw2d: /^/, build3d: /^/, splitsong: /^audio$/, videosound: /^video$/,
  trainnet: /^image\d*$/,
  circuit: /^image\d*$/, case: /^(?:image\d*|mesh)$/, program: /^image\d*$/,
  animated: /^/, facerig: /^mesh$/, skeleton: /^mesh$/,
});
/**
 * Provider steps that send their media on as it came: a URL by reference (an
 * image they inline is shrunk only when it already came inline).
 */
export const PROVIDER_STEPS_SENDING_MEDIA = Object.freeze(["llm", "vision", "image", "edit", "tvideo", "ivideo", "vedit", "model3d",
  "music", "remix", "transcribe", "cleanvoice", "motiondirector", "artdirector", "endpoint"]);

/**
 * Node types that read media on this machine, each with the input ports it
 * comes through (null: every port): ffmpeg (resize, frames, combine,
 * soundtrack, trim, extract-audio), the library's own 3D and sprite readers,
 * and the provider steps above. Built from the engine's own node table: every
 * type it marks `local` counts unless it is listed as reading no media, so a
 * local step the engine adds later is covered without being named here.
 * tests/serve-media-egress.test.mjs fails when the engine gains a provider
 * step that none of the lists above sorts.
 */
const LOCAL_MEDIA_PORTS = new Map([
  ...Object.entries(NODE_TYPES).filter(([type, spec]) => spec && spec.local && !LOCAL_STEPS_WITHOUT_MEDIA.includes(type)).map(([type]) => [type, null]),
  ...Object.entries(PROVIDER_STEPS_READING_MEDIA),
]);
/** The node types that read media on this machine (LOCAL_MEDIA_PORTS), for tests. */
export const LOCAL_MEDIA_STEPS = Object.freeze([...LOCAL_MEDIA_PORTS.keys()]);

/**
 * True when media entering a graph at node `id` can reach a step that reads
 * it on this machine, through any chain of wires (a node may pass its input
 * media on: decide hands on the image it judged). A provider step that reads
 * media here only through some ports (decide, lipsync) counts only for those.
 */
function reachesLocalMedia(graph, id) {
  const byId = new Map(graph.nodes.filter(Boolean).map((n) => [n.id, n]));
  if (LOCAL_MEDIA_PORTS.has(byId.get(id)?.type)) return true;
  const seen = new Set([id]);
  for (const from of seen) {
    for (const l of graph.links) {
      if (!l || !l.from || !l.to || l.from.node !== from) continue;
      const type = byId.get(l.to.node)?.type;
      const ports = LOCAL_MEDIA_PORTS.get(type);
      if (LOCAL_MEDIA_PORTS.has(type) && (ports === null || ports.test(String(l.to.port)))) return true;
      seen.add(l.to.node);
    }
  }
  return false;
}

/**
 * The fetch the library downloads media with, on a server reached over HTTP.
 * A URL a caller passed as a media input (noteCallerMedia) is fetched by
 * fetchPublicBytes: only from a public address, every redirect checked again,
 * the socket opened to the address that was checked (so a DNS answer cannot
 * change in between), and the body capped. Before, the library fetched it
 * with the plain fetch, which follows redirects anywhere: an https URL that
 * answered with a redirect to http://127.0.0.1/ or cloud metadata had this
 * server GET that and publish the answer under /out/. The bytes must then be
 * a media container (callerMediaType), and the library gets the type the
 * bytes show. Every other request (the provider, the provider's media,
 * catalogs) goes to `fetch` unchanged. `opts` is passed to fetchPublicBytes
 * (tests inject its lookup and request).
 */
export function callerMediaFetch(fetch = globalThis.fetch, opts = {}) {
  return wrapHostedFetch(async (input, init = {}, dispatched) => {
    const urls = callerMediaUrls.getStore();
    const href = urls && urls.size ? hrefOf(input) : null;
    if (!href || !urls.has(href)) return dispatchFetch(fetch, input, init, dispatched);
    const method = String(init.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "GET") throw new NanoodleError("couldn't download media: this server only reads a caller's media URL, it does not send to it");
    const signal = init.signal || (input instanceof Request ? input.signal : null);
    signal?.throwIfAborted();
    let body, status = null;
    // Each hop's answer passes through here, so `status` ends as the status of the last answer.
    const request = opts.request || requestOnce;
    const noteStatus = async (url, ip, o) => {
      const res = await request(url, ip, o);
      status = res ? res.status : null;
      return res;
    };
    try {
      const download = fetchPublicBytes(href, { byteCap: CALLER_MEDIA_MAX_BYTES, timeoutMs: CALLER_MEDIA_TIMEOUT_MS,
        overMsg: `media is over ${CALLER_MEDIA_MAX_BYTES / 1048576} MB`, ...opts, request: noteStatus });
      body = await (signal ? Promise.race([download, new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      })]) : download);
    } catch (e) {
      if (signal?.aborted) throw signal.reason;
      // No error text is read to tell these apart. The far end answered with an
      // error status: the library words that as it always has. A socket error
      // (it carries a system code) is one the library retries. Anything else
      // (an address that is not public, a redirect to one, the size cap, the
      // time limit, too many redirects) is final.
      if (Number.isInteger(status) && status >= 400 && status <= 599) return new Response(null, { status });
      if (e && typeof e.code === "string") throw e;
      throw new NanoodleError(`couldn't download media: this server fetches a caller's media URL only from a public address ` +
        `(every redirect is checked again), up to ${CALLER_MEDIA_MAX_BYTES / 1048576} MB within ${CALLER_MEDIA_TIMEOUT_MS / 1000} seconds, ` +
        `and this one could not be fetched that way (${String(e?.message || e)})`);
    }
    const type = callerMediaType(body, urls.get(href));
    if (!type) {
      throw new NanoodleError(`couldn't use media: the caller's media URL did not answer with a file this server recognises (${CALLER_MEDIA_TYPES}). ` +
        "It does not pass on anything else, such as a playlist, SVG, HTML or text.");
    }
    return new Response(body, { status: 200, headers: { "content-type": type } });
  });
}

/** A saved page can contain executable code. Even operator-saved tools and
 * trusted-network listeners only accept a Game produced within the same run. */
function remoteGameRefusal(graph) {
  const training = hostedTrainingRefusal(graph);
  if (training) return training;
  const games = new Map(graph.nodes.filter(n => n.type === "game").map(n => [n.id, n]));
  if (!games.size) return null;
  for (const game of games.values()) {
    if (hasSavedGame(game.fields?.game)) return savedGameRefusal(game);
  }
  for (const { from, to } of graph.links) {
    if (to.port === "game" && games.has(to.node) && !(from.port === "game" && games.has(from.node))) {
      return savedGameRefusal(games.get(to.node));
    }
  }
  return null;
}

/**
 * Why a media input a caller over HTTP gave is refused (see resolveInputs), or
 * null. `graph` is the Workflow's graph and `inp` one of its inputs.
 */
function remoteMediaRefusal(graph, inp, key, value) {
  if (inp.field === "game" && hasSavedGame(value)) {
    return savedGameRefusal(graph.nodes.find(n => n.id === inp.nodeId)).message;
  }
  if (!MEDIA_KINDS.has(inp.kind) || typeof value !== "string") return null;
  if (inp.kind === "document") {
    // A Document input only accepts an inline document. The SDK checks its size
    // and any downstream restrictions before dispatching a model request.
    const match = /^data:(application\/pdf|text\/(?:plain|markdown|csv))(?:;name=[^;,]*)?;base64,([a-z0-9+/]+={0,2})$/i.exec(value);
    if (match) {
      const bytes = Buffer.from(match[2], "base64");
      if (bytes.length && bytes.toString("base64") === match[2]) {
        if (match[1].toLowerCase() === "application/pdf" ? bytes.toString("ascii", 0, 5) === "%PDF-" : !bytes.includes(0)) return null;
      }
    }
    return `input "${key}" must be a PDF, TXT, Markdown or CSV document in a base64 data: URL.`;
  }
  if (!/^(data:|https:)/i.test(value)) {
    return `input "${key}" must be an https URL or a data: URL. A server reached over HTTP does not read local files, and it fetches a caller's media only over https, from a public address.`;
  }
  if (/^data:/i.test(value)) {
    let bytes = null;
    try { bytes = dataUrlBytes("data:" + value.slice(5)).bytes; } catch { /* not decodable: refused below */ }
    return bytes && callerMediaType(bytes, inp.kind) ? null
      : `input "${key}" is not a file this server recognises (${CALLER_MEDIA_TYPES}). It does not pass on anything else, such as a playlist, SVG, HTML or text.`;
  }
  return reachesLocalMedia(graph, inp.nodeId)
    ? `input "${key}" must be a data: URL for this workflow: it processes this media on the server (with ffmpeg), and this server hands that only media sent inline, never a file downloaded from a URL.`
    : null;
}

/**
 * Map friendly-keyed tool arguments onto a workflow's derived inputs, resolving
 * local media paths to inline data via the library. Throws ParamsError (→ -32602)
 * for unknown keys, conflicting assignments, non-string values, or a missing required input.
 *
 * `remote`: the caller reached this server over HTTP. A media input must then be
 * an https: or data: URL: a path would name a file on this server, not on the
 * caller's machine, and reading it would publish the server's own files (its
 * .env, its wallet seed) under /out/. Only stdio reads local files. The URL
 * is noted for the call in progress, so that when the library downloads it,
 * callerMediaFetch fetches it from a public address only and checks its bytes.
 * Inline data must be a media container too (callerMediaType). When the graph
 * hands the input to a step that reads media on this machine
 * (reachesLocalMedia), it must come inline: the library names the file it
 * gives ffmpeg after a URL's extension (an https URL ending .m3u8 is read as a
 * playlist), and after the bytes' own type only for inline data.
 */
async function resolveInputs(wf, args, label, { remote = false, hosted = false, checkedUploads = false } = {}) {
  const settingProblem = savedSettingRefusal(wf.graph);
  if (settingProblem) throw new ParamsError(settingProblem.message);
  const blockedGame = (remote || hosted) && remoteGameRefusal(wf.graph);
  if (blockedGame) throw new ParamsError(blockedGame.message);
  const keyed = keyedInputs(wf);
  const { assignments, unknown, duplicates, missing } = matchInputs(keyed, args);
  if (unknown.length) {
    throw new ParamsError(`unknown input "${unknown[0]}" for ${label} — inputs: ${keyed.map(({ safe }) => `"${safe}"`).join(", ") || "(none)"}`);
  }
  if (duplicates.length) {
    throw new ParamsError(`input "${duplicates[0].safe}" has conflicting values for ${label}`);
  }
  if (missing.length) {
    throw new ParamsError(`missing required input${missing.length > 1 ? "s" : ""} for ${label}: ${missing.map(({ safe }) => `"${safe}"`).join(", ")}`);
  }
  const inputs = [];
  for (const [{ inp }, { key, value }] of assignments) {
    if (typeof value !== "string") {
      throw new ParamsError(`input "${key}" must be a string`);
    }
    // A checked graph has already passed hostedInputRefusals. A public
    // upload is converted to verified inline bytes only at execution time.
    if (checkedUploads && isHostedSource(wf.graph.nodes.find(n => n.id === inp.nodeId)?.type, inp.field)) {
      inputs.push([inp.key, value]);
      continue;
    }
    // Refused before any stat, so a missing path and a real one get the same answer.
    const refusal = remote || (hosted && inp.field === "game") ? remoteMediaRefusal(wf.graph, inp, key, value) : null;
    if (refusal) throw new ParamsError(refusal);
    if (inp.field === "game") {
      // The SDK takes a page as text. Resolve a path only when explicitly
      // supplied as an argument by a local client, never from graph defaults.
      let page = value.trim();
      if (!remote && !hosted && page && !/^(?:<|data:|https?:)/i.test(page)) {
        const path = await localMediaPath(page, key);
        page = await readFile(path, "utf8");
        if (!/^\s*</.test(page)) throw new ParamsError(`input "${key}" must be a saved HTML game.`);
      }
      inputs.push([inp.key, page]);
      continue;
    }
    if (inp.kind === "document" && /^https?:/i.test(value)) {
      throw new ParamsError(`input "${key}" must be a local document file or a data: URL.`);
    }
    if (remote && MEDIA_KINDS.has(inp.kind) && /^https:/i.test(value)) noteCallerMedia(value, inp.kind);
    const localPath = !remote && MEDIA_KINDS.has(inp.kind) && value !== "" && !/^(data:|https?:)/i.test(value)
      ? await localMediaPath(value, key) : null;
    inputs.push([inp.key, localPath ? await mediaFromFile(localPath) : value]);
  }
  return Object.fromEntries(inputs);
}

/**
 * The engine refuses a workflow that calls NanoGPT when it has neither a key
 * nor a wallet, before any request leaves, in the words of its own API
 * ("pass { apiKey } to Workflow.load/fromJSON"). An MCP user never calls that
 * API: say instead that nothing ran and where the key goes. Rewrites the
 * message in place, so the error keeps its class and properties.
 */
export const NO_KEY_MESSAGE = "Nothing was run or spent: this tool calls NanoGPT models, and this server has no NanoGPT API key. " +
  "Add NANOGPT_API_KEY=<your key> to this server's environment in your MCP client's config for it " +
  "(Claude Code: claude mcp add nanoodle --env NANOGPT_API_KEY=<your key> -- npx -y nanoodle-mcp --graphs <dir>), " +
  "or start it with --env-file <file with NANOGPT_API_KEY=...>, then restart the server. " +
  "Get a key at https://nano-gpt.com. price_noodle and noodle_guide work without a key.";
const NO_KEY_REMOTE_MESSAGE = "Nothing was run or spent: this tool calls NanoGPT models, and this server has no way to pay for them (no NanoGPT API key or wallet).";

export function explainMissingKey(error, { remote = false } = {}) {
  if (!(error instanceof NanoodleError) || !/^no API key — pass \{ apiKey \}/.test(error.message)) return error;
  try { error.message = remote ? NO_KEY_REMOTE_MESSAGE : NO_KEY_MESSAGE; } catch { /* keep the engine's words */ }
  return error;
}

/**
 * A media input on a local (stdio) server names a file on this machine: an
 * absolute path, a path relative to the server's working directory, ~/… or a
 * file: URL. A path that names no file is the caller's mistake, refused before
 * anything runs, in words an MCP client can act on (the engine's own words
 * name its JavaScript API: "mediaFromFile(path)").
 */
async function localMediaPath(value, key) {
  let path = value;
  if (/^file:/i.test(path)) {
    try { path = fileURLToPath(path); }
    catch { throw new ParamsError(`input "${key}": ${JSON.stringify(value)} is not a usable file: URL — pass a file path, an https:// URL or a data: URL`); }
  } else if (path === "~" || /^~[\\/]/.test(path)) {
    path = join(homedir(), path.slice(1));
  }
  const full = resolve(path);
  let info;
  try { info = await stat(full); }
  catch (e) {
    const where = full === path ? "" : ` (read as ${full}, relative to the server's working directory ${process.cwd()})`;
    throw new ParamsError(e.code === "ENOENT" || e.code === "ENOTDIR"
      ? `input "${key}": no file at ${JSON.stringify(value)}${where}. This server reads paths on its own machine: pass an absolute path to an existing file, an https:// URL or a data: URL`
      : `input "${key}": cannot read ${JSON.stringify(value)} (${e.code || e.message})`);
  }
  if (!info.isFile()) throw new ParamsError(`input "${key}": ${JSON.stringify(value)} is a folder, not a file`);
  return full;
}

/**
 * Make a failed run's error lead with the node that actually broke.
 *
 * The library's RunError message names the failed *sink* ("Image→Video":
 * upstream failed: Image), which buries the real failure when it happened
 * nodes earlier (a wallet cap refusal on an LLM read as an image failure).
 * The per-node record on e.result has the truth — surface it.
 */
export function describeRunFailure(e) {
  const errs = e && e.result && Array.isArray(e.result.errors) ? e.result.errors : null;
  if (!errs || !errs.length) return e;
  const isCascade = (m) => /^upstream failed: /.test(m || "");
  const roots = errs.filter((x) => !isCascade(x.message));
  if (!roots.length) return e;
  const cascaded = errs.filter((x) => isCascade(x.message)).map((x) => `"${x.name}"`);
  const out = new Error(
    `run failed at ${roots.map((x) => `"${x.name}": ${x.message}`).join("; ")}` +
    (cascaded.length ? ` — downstream never ran: ${cascaded.join(", ")}` : ""));
  out.cause = e;
  return out;
}

/**
 * A failed run where a model step paid the provider per request (x402). The
 * library words those failures for whoever holds the paying wallet ("may
 * already have sent a transfer… Payment <id>. Check <status URL> before
 * paying again"). On a paid server the wallet is the operator's, so a gate
 * shows its caller what happened instead, with no provider payment id or URL,
 * and keeps `paymentIds` for the operator's log. Which steps paid, and on
 * which side of the payment they failed, is read from the library's records
 * (a step's own payment reference and the run's list of payments), never from
 * error text, which carries node names and provider replies a caller can
 * shape. The stage says which side of the payment a step failed on:
 *   - "payment": the payment never went through (a run budget refusing the
 *     invoice, a wallet callback that failed, an invoice that expired). The
 *     library does not keep the wallet's own reason, so a refusal and an
 *     ambiguous send read the same: the payment did not complete.
 *   - "completion" / "replay": the operator's wallet paid and the provider then
 *     failed or refused the request (its HTTP status is given), or the run was
 *     stopped (its time limit, a cancel) while the provider was still working
 *     on it.
 * A paid step's own error text is not shown, since it holds the wallet advice;
 * other failed steps are listed with theirs.
 * `error` is the sentence for the payer's receipt (`why`, then that the full
 * deposit comes back); `why` is what happened alone, for a sale that words
 * its own refund; `operatorNote` is for the log.
 * Returns null when no provider payment was involved.
 * @returns {{ details: string, error: string, why: string, operatorNote: string, paymentIds: string[] } | null}
 */
export function providerPaymentFailure(e) {
  const afterPayment = (stage) => stage === "completion" || stage === "replay";
  // Stopped from this side (the run's time limit, a cancel), not failed by the provider.
  const STOPPED = new Set(["aborted", "HOSTED_RUN_TIMEOUT"]);
  for (let x = e, depth = 0; x && depth < 5; x = x.cause, depth++) {
    const errs = x.result && Array.isArray(x.result.errors) ? x.result.errors.filter(Boolean) : null;
    if (!errs) continue;
    const payments = Array.isArray(x.result.payments) ? x.result.payments.filter(Boolean) : [];
    const paymentsOf = (r) => payments.filter((p) => p.nodeId != null && p.nodeId === r.nodeId);
    const paid = errs.filter((r) => (typeof r.paymentId === "string" && r.paymentId) || paymentsOf(r).length);
    if (!paid.length) return null;
    // The failing payment's own stage when the step names one, else how far any of its payments got.
    const paidThen = (r) => (r.stage ? afterPayment(r.stage) : paymentsOf(r).some((p) => afterPayment(p.stage)));
    const stopped = (r) => STOPPED.has(r.code) || STOPPED.has(x.code);
    const steps = errs.map((r) => {
      if (!paid.includes(r)) return `"${r.name}": ${r.message}`;
      if (!paidThen(r)) return `"${r.name}": its payment to the model provider did not complete`;
      return stopped(r)
        ? `"${r.name}": the run stopped while the provider was still working on this paid step`
        : `"${r.name}": the model provider did not complete it after it was paid` + (Number.isInteger(r.status) ? ` (HTTP ${r.status})` : "");
    });
    const after = paid.filter(paidThen);
    const paymentIds = [...new Set(paid.flatMap((r) => [r.paymentId, ...paymentsOf(r).map((p) => p.paymentId)])
      .filter((id) => typeof id === "string" && id))];
    // What happened, without what comes back: a sale on other terms says its own refund first (an
    // exact-1 sale has no "deposit"), then this.
    const why = !after.length
      ? "A model step's payment to the provider did not complete, so the run stopped. That payment is the operator's and needs nothing from you."
      : after.every(stopped)
        ? "The run stopped while a model step the operator had paid for was still running at the provider. That cost is the operator's and needs nothing from you."
        : "A model step failed at the provider after the operator paid for it, so the run stopped. That cost is the operator's and needs nothing from you.";
    return {
      details: `run stopped at ${steps.join("; ")}`,
      error: `${why} The full deposit is being returned.`,
      why,
      operatorNote: `provider payment ${paymentIds.join(", ") || "(no id)"} ` +
        (after.length ? "was paid, then the step did not complete" : "did not complete") +
        "; the run stopped and the deposit is refunded",
      paymentIds,
    };
  }
  return null;
}

/**
 * Run-time notices the caller has to see, collected off the library's progress channel.
 *
 * `nanoodle` >= 0.8.0 caps prompt length: an image or video prompt over the model's
 * limit is trimmed at a sentence boundary instead of losing the whole run to a 400
 * the caller cannot act on (the prompt is usually written by an upstream LLM, so
 * "please shorten it" names something nobody typed). The library reports every trim
 * on `onProgress` and on a `process.emitWarning`. An MCP client sees neither — it
 * reads the tool result, and stderr belongs to whoever launched the server.
 *
 * So the trim must reach the result. This call already spent the caller's money, and
 * in --charge mode it spent their Nano: they paid for a run with a prompt that is not
 * the one they sent. Trim-and-disclose is the contract; without the disclose half it
 * is just a silent edit.
 *
 * Pass onProgress to wf.run and notices to emitResult. Finish once those outputs
 * are ready to return, or any part of the call has failed.
 */
export function runNotices(wf, ctx = null) {
  const progress = createWorkflowProgress(wf.graph, { publish: state => ctx?.workflow?.(state) });
  const notices = [];
  const byId = new Map((((wf && wf.graph) || {}).nodes || []).map((n) => [n.id, n]));
  const onProgress = (evt) => {
    progress.event(evt);
    if (!evt || evt.type !== "prompt-trimmed") return;
    const node = byId.get(evt.nodeId);
    const model = node && node.fields && node.fields.model ? ` (${shortModel(node.fields.model)})` : "";
    // On a paid run the cap can come from the quote (withPricedPromptCaps).
    const bytes = evt.unit === "bytes", units = bytes ? "UTF-8 bytes" : "characters";
    const priced = (ctx?.pricedRequests || []).some((l) => l &&
      (bytes ? l.measure === "bytes" && l.promptBytes === evt.cap : l.measure === "chars" && l.promptChars === evt.cap)
      && node && node.fields && l.model === String(node.fields.model || "").trim());
    notices.push(
      `note: prompt trimmed for "${evt.name}"${model} — the prompt was ${evt.from} ${units} and ` +
      `${priced ? "this run was priced for" : "this model accepts"} at most ${evt.cap}, so nanoodle cut it to ${evt.to} ${units}${bytes ? "" : " at a sentence boundary"}. ` +
      `The run used the shortened prompt.`);
  };
  return { onProgress, notices, finish: (result, error) => progress.finish(result, error) };
}

/**
 * ⚖️ Decide gates that closed this run, as lines the caller must see.
 *
 * nanoodle >= 0.9.0 settles a yes/no gate that answered no as node status
 * "gated" — a deliberate, billed decision, not a failure — and every node behind it as
 * "skipped" (gatedBy), never run and never billed. run() resolves, so this is a normal
 * tool result, never isError. Without these lines the caller would see an output simply
 * missing and could mistake it for a bug. Duck-typed on result.gated / node.gatedBy so a
 * result with no gates yields nothing.
 */
export function gateNotices(wf, result) {
  const gated = result && Array.isArray(result.gated) ? result.gated : [];
  const byId = new Map((((wf && wf.graph) || {}).nodes || []).map((n) => [n.id, n]));
  const label = (id) => {
    const n = byId.get(id);
    return (n && (n.name || (n.fields && n.fields.name))) || (result.nodes && result.nodes[id] && result.nodes[id].name) || id;
  };
  return gated.map((g) => {
    const yes = typeof g.yes === "number" && Number.isFinite(g.yes) ? ` (yes ${Math.round(g.yes * 100)}%)` : "";
    const skipped = (g.skipped || []).map((id) => `"${label(id)}"`);
    return `gated: "${g.name}" answered no${yes}, so the run stopped there on purpose — ` +
      (skipped.length ? `skipped, not billed: ${skipped.join(", ")}` : "nothing downstream to skip") +
      ". This is a result, not an error.";
  });
}

// SDK 0.25 can choose the asset manifest itself as a 3D step's only
// result. Its URLs can be signed. It is neither a model nor a report.
const assetsOnly = (type, out) => type === "model3d" && out && Object.hasOwn(out, "assets") && Object.keys(out).length === 1;

/**
 * What a finished run left out, as lines the caller must see: a wired picture the model does not
 * take, or a paid file that could not be collected (nanoodle >= 0.17.1 keeps the rest of the step's
 * result; before, the step failed). A warning's `url` can be a signed link and is never shown; the
 * reason in brackets behind a lost file names the provider's address and job, so it is cut too.
 */
export function leftOutNotices(wf, result, { failed = true } = {}) {
  const warnings = result && Array.isArray(result.warnings) ? result.warnings : [];
  const byId = new Map((((wf && wf.graph) || {}).nodes || []).map((n) => [n.id, n]));
  const label = (id) => { const node = byId.get(id); return `"${node ? displayName(node) : id}"`; };
  return [
    ...warnings.map((w) => {
      if (w.code === "output-missing" && assetsOnly(byId.get(w.nodeId)?.type, result.nodes?.[w.nodeId]?.out)) {
        return `note: ${label(w.nodeId)}: no model, image or report could be delivered for this 3D job`;
      }
      return `note: ${label(w.nodeId)}: ${w.code === "download" ? String(w.message).split(" (")[0] : urlOrigins(w.message)}`;
    }),
    // A step set to skip when it fails: that it gave nothing, and what the provider billed for it
    // (`failed: false` for a run that failed itself: its settlement accounts for every step).
    ...(failed ? failedSteps(result) : []).map(({ nodeId, code, costUsd }) => `note: ${label(nodeId)}: ` +
      (code === "download" ? "its file could not be collected, so the run went on without it" : "this step failed, so the run went on without it") +
      (costUsd > 0 ? `; the provider billed $${exactUsd(costUsd)} for it, which is part of the model cost` : "")),
  ];
}

/** The steps a finished run went on without because they failed (engine `skippedOnError`): [{ nodeId, code, costUsd }]. */
function failedSteps(result) {
  const errors = Array.isArray(result?.errors) ? result.errors : [];
  return errors.filter((e) => e && result.nodes?.[e.nodeId]?.skippedOnError === true)
    // The provider refunds a job it fails (src/sale/meter.mjs provider_refunded).
    .map((e) => ({ nodeId: e.nodeId, code: e.code, costUsd: e.code === "job-failed" ? 0 : knownUsd(result.nodes[e.nodeId].costUsd) ?? 0 }));
}

/**
 * True when a run that finished lost a file it had paid for: the engine's "download" warning, or its
 * "download" error on a step set to skip when it fails, or a 3D output with only private metadata. Such a run is
 * charged its model cost with no service fee (src/sale/terms.mjs FEE_WAIVED). Any other warning (an
 * input the model does not take) changes nothing.
 */
export const lostPaidFile = (result, wf) => (Array.isArray(result?.warnings) && result.warnings.some((w) => w?.code === "download"))
  || failedSteps(result).some((s) => s.code === "download")
  || !!wf?.outputs.some(o => assetsOnly(o.type, result.nodes?.[o.nodeId]?.out));
/** True when a run that finished went on without a step the provider had billed, and which then failed (FEE_WAIVED_STEP). */
export const lostPaidStep = (result) => failedSteps(result).some((s) => s.costUsd > 0);

/**
 * What a finished run cost: the provider's total, less what it had reported for the jobs it then failed
 * and refunds (a step set to skip when it fails). Null when the run has no total.
 */
function runCostUsd(result) {
  if (typeof result.costUsd !== "number" || !Number.isFinite(result.costUsd)) return null;
  const refunded = failedSteps(result).filter((s) => s.code === "job-failed").reduce((sum, s) => sum + (knownUsd(result.nodes[s.nodeId].costUsd) ?? 0), 0);
  return refunded > 0 ? Math.max(0, Number((result.costUsd - refunded).toFixed(12))) : result.costUsd;
}

/** Small enough to ride inline as an MCP image block alongside its download URL. */
const INLINE_IMAGE_MAX = 1_500_000;
const EXT_MIME = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const MAX_ARTIFACT_NAME_BYTES = 255;

// A song can lack the vocals track, and Sound for video can return audio
// alone. Match the engine's choice of primary port so we save it only once.
function primaryPort({ type, ports = [] }, out) {
  if (out && ["splitsong", "videosound", "compare", "render3d", "model3d"].includes(type)) {
    return ports.find((p) => Object.hasOwn(out, p.name)) ?? ports[0];
  }
  return ports[0];
}

function* extraPorts({ key, nodeId, type, ports }, out, fetch) {
  if (!out) return;
  if (PICTURE_NODES.has(type) && Array.isArray(out.images)) {
    // The selected picture can be anywhere in the list. Keep it as the
    // primary output and offer each other distinct picture once.
    const seen = new Set([out.image]);
    let i = 2;
    for (const url of out.images) {
      if (typeof url !== "string" || !/^(?:https?|data|blob):/i.test(url) || seen.has(url)) continue;
      seen.add(url);
      const port = "image" + i++;
      yield { key: `${key}.${port}`, nodeId, type, port, value: new MediaRef(url, { fetch }), variation: true };
    }
    return;
  }
  if (!MULTI_PORT_RESULTS.has(type)) return;
  const main = primaryPort({ type, ports }, out);
  // A wire into the frame count can change it after the graph was loaded.
  if (type === "vframes") ports = Object.keys(out).filter((name) => /^frame[1-9]\d*$/.test(name)).map((name) => ({ name, type: "image" }));
  if (type === "compare") ports = [{ name: "decision", type: "text" }];
  // The provider's assets manifest may include signed or temporary links.
  // Publish only the actual alternate videos, once per distinct file.
  if (type === "vedit") {
    const seen = new Set([out[main?.name]]);
    ports = ports.filter(p => {
      const value = out[p.name];
      if (!["matte", "cutout"].includes(p.name) || typeof value !== "string" || seen.has(value)) return false;
      seen.add(value);
      return true;
    });
  }
  for (const port of ports) {
    if (port.name === main?.name || !Object.hasOwn(out, port.name)) continue;
    const raw = out[port.name];
    if (raw == null || (raw === "" && type !== "split")) continue;
    const value = port.type !== "text" ? new MediaRef(raw, { fetch }) : typeof raw === "string" ? raw : JSON.stringify(raw);
    // Keep the original unlabelled JSON layout block for Slice 3D clients.
    yield { key: `${key}.${port.name}`, nodeId, type, port: port.name, value, labelled: type !== "slice-3d" };
  }
}

const lostAt = (result, id) => result.warnings?.some(w => w?.code === "download" && w.nodeId === id);

/** The same ordered outputs for MCP, partial deliveries and the Market.
 * RunResult.outputs has just the primary value. Companion ports live on the node. */
export function* resultPorts(wf, result) {
  for (const sink of wf.outputs) {
    const { key, nodeId, type } = sink;
    const value = result.outputs[key], out = result.nodes?.[nodeId]?.out;
    if (assetsOnly(type, out)) { yield { key, nodeId, type, unavailable: true }; continue; }
    yield { key, nodeId, type, port: primaryPort(sink, out)?.name, value };
    // Keep the existing recovery labels and handling in otherFiles after a loss.
    if (PICTURE_NODES.has(type) && lostAt(result, nodeId)) continue;
    if (value !== undefined) yield* extraPorts(sink, out, wf.client?.fetch);
  }
}

/**
 * The other files a sink's step returned beside the one in its output, when that step lost any of its
 * files (another picture of several, or a depth map or point cloud beside a 3D model); else none.
 * Each is { url, what }. The engine's `assets` list is text, not a file, and is never read.
 */
export function otherFiles(result, { nodeId, value, type }) {
  // Already listed by resultPorts, also when the engine dropped a missing file.
  if (MULTI_PORT_RESULTS.has(type)) return [];
  const out = result.nodes?.[nodeId]?.out;
  if (!out || !lostAt(result, nodeId)) return [];
  const files = new Map();
  for (const [port, v] of Object.entries(out)) {
    const pictures = port === "images" && Array.isArray(v);
    for (const url of pictures ? v : [v]) {
      if (typeof url !== "string" || !/^(?:https?|data|blob):/i.test(url) || url === value.url || files.has(url)) continue;
      files.set(url, pictures || port === "image" ? "another picture" : port);
    }
  }
  return [...files].map(([url, what]) => ({ url, what }));
}

/**
 * Save one media output under `outDir` and return the content blocks that
 * point at it. Locally (stdio) that is the file path; when `publicBase` is set
 * (--serve, remote callers can't read our disk) the file gets an unguessable
 * name, is referenced by its /out/ URL, and a small image also rides inline so
 * it renders right in the caller's terminal. The path goes on `list` before a
 * byte is written, so whoever owns the list can also remove a partial file.
 * The name and extension are the ones the --out-ttl sweep removes (sweep.mjs).
 */
async function saveArtifact({ value, key, type, port, variation }, prefix, outDir, list, publicBase) {
  await mkdir(outDir, { recursive: true });
  // bytes() before naming: for hosted media the mime is only known after the fetch
  const bytes = await value.bytes(hostedRunOptions());
  const safeKey = key.replace(/[^\w.-]+/g, "_");
  const ext = extForMedia(bytes, value.mime, { type, port, local: !publicBase });
  const stamp = `${Date.now()}-${++saveSeq}` + (publicBase ? `-${randomBytes(6).toString("hex")}` : "");
  const suffix = `-${stamp}.${ext}`;
  // Both stem parts are ASCII. Leave space for the full collision suffix and extension.
  const stem = `${prefix}-${safeKey}`.slice(0, MAX_ARTIFACT_NAME_BYTES - suffix.length);
  const path = resolve(outDir, `${stem}${suffix}`);
  const { signal } = hostedRunOptions();
  // Take ownership before writing so rollback can also remove a partial
  // file. Exclusive creation preserves an existing result on a collision.
  const artifact = await open(path, "wx");
  list.push(path);
  try {
    await artifact.writeFile(bytes, { signal });
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  } finally {
    await artifact.close();
  }
  if (!publicBase) return [{ type: "text", text: `${key}: saved ${path}` }];
  const blocks = [{ type: "text", text: `${key}: ${publicBase}/out/${basename(path)}` }];
  // Keep the original single inline frame. All 48 frame downloads may fit
  // the individual image limit yet add nearly 100 MB to a JSON-RPC response.
  if (variation || (type === "vframes" && port !== "frame1")) return blocks;
  const mime = /^image\//.test(value.mime || "") ? value.mime : EXT_MIME[ext];
  if (mime && bytes.length <= INLINE_IMAGE_MAX) {
    blocks.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: mime });
  }
  return blocks;
}

/**
 * Turn a completed run into MCP tool-result content: media saved to disk, text
 * inline, cost line. Locally (stdio) media is referenced by file path; when
 * `publicBase` is set (--serve, remote callers can't read our disk) the file
 * gets an unguessable name, is referenced by its /out/ URL, and small images
 * additionally ride inline so they render right in the caller's terminal.
 *
 * `notices` lead the content (see runNotices): a caller who scrolls no further
 * than the first block still learns the run did not do exactly what they asked.
 *
 * `failedReads`: a node whose media output could not be read or saved is added
 * to it before the failure is thrown, so a salvage that must not read an
 * address twice knows which one already failed (emitPartial `unpaid`).
 */
async function emitResult(wf, result, prefix, outDir, { artifacts, publicBase, notices, exactCost = false, failedReads = null }) {
  const content = notices.map((text) => ({ type: "text", text }));
  for (const text of [...gateNotices(wf, result), ...leftOutNotices(wf, result)]) content.push({ type: "text", text });
  const gateName = (id) => {
    const g = (result.gated || []).find((x) => x.nodeId === id);
    return g ? g.name : id;
  };
  // Does any content block carry an actual tool OUTPUT as text (an LLM/text
  // node's result), as opposed to a /out/ URL, a "saved <path>" pointer, or the
  // cost line? The paid gates use this flag to distinguish text outputs from
  // media pointers when choosing how to retain a result.
  let textOutput = false, variationLost = false;
  for (const o of resultPorts(wf, result)) {
    const value = o.value;
    if (value === undefined) {
      // an output a closed gate skipped: say so (it is not paid content — textOutput untouched)
      const rec = result.nodes && result.nodes[o.nodeId];
      if (rec && rec.status === "skipped" && rec.gatedBy) {
        content.push({ type: "text", text: `${o.key}: skipped — gate "${gateName(rec.gatedBy)}" answered no` });
      } else if (rec?.skipReason === "branch") {
        content.push({ type: "text", text: `${o.key}: skipped — branch not selected` });
      }
      continue;
    }
    if (value instanceof MediaRef) {
      const before = artifacts.length;
      try {
        content.push(...await saveArtifact(o, prefix, outDir, artifacts, publicBase));
      } catch (e) {
        failedReads?.add(o.nodeId);
        // An unavailable variation still leaves the buyer every other
        // picture, at model cost only. A partial write needs normal rollback.
        if (!o.variation || artifacts.length !== before) throw e;
        hostedRunOptions();
        variationLost = true;
        content.push({ type: "text", text: `note: "${o.key}" could not be saved and is left out` });
        continue;
      }
      // An output whose step lost a file is handed over with every other file of that step that did arrive.
      for (const { url, what } of otherFiles(result, o)) {
        const key = `${o.key} (${what})`;
        try {
          content.push(...await saveArtifact({ value: new MediaRef(url, { fetch: wf.client?.fetch }), key }, prefix, outDir, artifacts, publicBase));
        } catch {
          hostedRunOptions(); // past the run's deadline this throws, as every other write does
          content.push({ type: "text", text: `note: "${o.key}": ${what} could not be saved and is left out` });
        }
      }
    } else {
      content.push({ type: "text", text: o.labelled ? `${o.key}: ${value}` : String(value) });
      textOutput = true;
    }
  }
  const ranUsd = runCostUsd(result);
  if (ranUsd !== null) {
    // An exact-1 sale's receipt states the model cost to the nano-dollar ($0.001605): this line says
    // it the same way there (ctx.exactCost), so the two never read as different figures. Elsewhere
    // it keeps four decimal places (formatCostUsd).
    const usd = exactCost ? exactUsd(knownUsd(ranUsd) ?? 0) : formatCostUsd(ranUsd);
    content.push({ type: "text", text: `cost: $${usd}${result.costExact === false ? " (a lower bound — some calls did not report a price, so the actual cost may be higher)" : ""}` });
  } else if (result.costUsd === null && result.costExact === false) {
    content.push({ type: "text", text: "cost: unavailable (some provider calls did not report a price)" });
  }
  // costUsd and textOutput ride as structured sidecars for the --charge gate:
  // costUsd feeds its margin math (author payout = charge − cost), textOutput
  // distinguishes generated text from result notices and media pointers.
  // Every serving layer strips BOTH before replying to an MCP client.
  // costExact rides along so the gate can label a lower-bound total as one instead of as the actual cost
  const output = { content, costUsd: ranUsd, costExact: result.costExact !== false, textOutput };
  // Every paid rail charges no service fee for such a run. Not enumerable: it never reaches a reply.
  if (variationLost || lostPaidFile(result, wf)) Object.defineProperty(output, "fileLost", { value: true });
  if (lostPaidStep(result)) Object.defineProperty(output, "stepLost", { value: true });
  return output;
}

/** The most characters of a node id one operator log line repeats (logSafeId). */
const LOG_ID_CHARS = 80;
/**
 * A node id for one operator log line. Ids are the caller's on run_noodle: a
 * plain one (letters, digits, `_`, `.`, `-`) is written as it is; any other is
 * quoted, every character outside printable ASCII escaped (so a newline can
 * never start a line of its own), and cut at LOG_ID_CHARS characters.
 */
function logSafeId(id) {
  const s = String(id);
  if (s.length <= LOG_ID_CHARS && /^[\w.-]+$/.test(s)) return s;
  let out = "";
  for (const c of s) {
    const cp = c.codePointAt(0);
    const e = cp >= 0x20 && cp <= 0x7e && c !== '"' && c !== "\\" ? c
      : cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, "0")}` : `\\u{${cp.toString(16)}}`;
    if (out.length + e.length > LOG_ID_CHARS) return `"${out}"… (cut)`;
    out += e;
  }
  return `"${out}"`;
}
/** An error for one operator log line: its code or class name, never its text (which can hold a caller's URL), and an HTTP status. */
function logSafeCode(e) {
  const word = [e?.code, e?.name].find((v) => typeof v === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(v)) ?? "error";
  return Number.isInteger(e?.status) && e.status >= 100 && e.status <= 599 ? `${word} (HTTP ${e.status})` : word;
}

/**
 * The fetch a failed run's outputs are read again with (emitPartial): the
 * run's own fetch, held to reading. Salvage downloads only what the run
 * already produced. Every billed provider request is a POST (guardPricedRequests,
 * nanoGptBackupFetch), so a request that sends anything is refused before it
 * leaves the server: salvage can never start or pay for model work.
 */
export function readOnlyFetch(fetch) {
  return async (input, init = {}) => {
    const method = String(init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      throw Object.assign(new Error(`a failed run's outputs are only read again, never sent: this ${method} request was not made`),
        { code: "SALVAGE_READ_ONLY" });
    }
    return fetch(input, init);
  };
}

/**
 * A failed run's finished outputs, written for its caller (callTool's
 * salvage). The engine's run record (`result`, from RunError.result, or the
 * whole result when the deadline or emitResult failed after the engine
 * returned) says which nodes finished; this writes them the way emitResult
 * would have:
 *   - every finished sink first, with emitResult's labels;
 *   - with `deliver: "all"`, then the finished model and media steps that
 *     feed other steps, their main output and companion ports, labelled
 *     `partial: <node name>` (`partial: <node name> (step <id>)` when another
 *     step has the same name). A hosted recipe keeps its steps private, so a
 *     rail that salvages one should ask for "sinks" only.
 * `wf` names the sinks (the Workflow emitResult would be given) and `ran` is
 * the Workflow that ran: its graph holds the nodes `result` describes, and its
 * client's fetch is the one the run fetched with, so the same rules hold (a
 * caller's media URL from a public address only, the priced-request guard,
 * the backup key), held to reading (readOnlyFetch). Downloads take the
 * deadline of the scope this is called in: none outside a hosted scope, and
 * none at all in one that has closed or timed out (every output then fails).
 * Nodes whose outputs are all text are written before any media is read, so a
 * read that stalls until that deadline fails only the nodes still to be read.
 *
 * The files it writes are listed in its own `files`, never on the list
 * callTool's discardResult removes, so the failure cleanup never deletes
 * them; their names and extensions are the ones the --out-ttl sweep removes.
 * A node is kept whole or not at all: one whose output cannot be read or
 * written is reported in `failed`, the files it had written are removed, and
 * the other nodes are still written. Nothing is thrown for a node; nothing
 * is charged or refunded here.
 *
 * `unpaid` ({ failedReads, callerMedia }) is for a run nobody paid for (stdio,
 * a free listener: src/sale/salvage.mjs unpaidFailure). Such a run gives back
 * what its model steps made, and this server reads no address a second time
 * on its behalf. A media output at a web address is read only when a model
 * step of this run that finished produced it, it is not one of the caller's
 * own media URLs (`callerMedia`, over HTTP), and this call has not already
 * failed to read it (`failedReads`, emitResult). Any other node with such an
 * output is reported in `failed` without a read: it is the caller's own media
 * passed through, an address written into the graph, or one that just failed.
 * Without it a caller could make the server fetch, or wait on, an address of
 * their choosing again, for up to the salvage's own deadline, after the run
 * itself had given up on it. A paid sale's salvage (no `unpaid`) reads every
 * finished output again in its fresh scope, as design 4.1 has it.
 * @returns {Promise<{ content: Array, delivered: Set<string>, failed: Set<string>, files: string[] }>}
 */
async function emitPartial(wf, ran, result, prefix, outDir, { publicBase, notices = [], deliver = "sinks", log = () => {}, unpaid = null }) {
  if (deliver !== "sinks" && deliver !== "all") throw new TypeError(`salvage deliver must be "sinks" or "all", not ${JSON.stringify(deliver)}`);
  const read = readOnlyFetch(ran.client.fetch);
  const again = (value) => (value instanceof MediaRef ? new MediaRef(value.url, { fetch: read, mime: value.mime || undefined }) : value);
  // Unpaid: the web addresses this run's finished model steps produced (any output port), the only ones read again.
  let made = null;
  if (unpaid) {
    made = new Set();
    for (const n of ran.graph.nodes) {
      if (!n || !NODE_TYPES[n.type]?.network) continue;
      const rec = result.nodes && result.nodes[n.id];
      if (!rec || !(rec.status === "done" || rec.status === "gated") || !rec.out || typeof rec.out !== "object") continue;
      for (const v of Object.values(rec.out)) for (const s of Array.isArray(v) ? v : [v]) if (typeof s === "string") made.add(s);
    }
  }
  const unreadable = (value) => unpaid != null && value instanceof MediaRef && !String(value.url).startsWith("data:")
    && (!made.has(value.url) || (unpaid.callerMedia?.size > 0 && unpaid.callerMedia.has(hrefOf(value.url))));
  const items = [];
  for (const o of resultPorts(wf, result)) {
    if (o.value !== undefined || o.unavailable) items.push({ ...o, value: again(o.value) });
  }
  if (deliver === "all") {
    const sinks = new Set(wf.outputs.map((o) => o.nodeId));
    // Two steps can share a name (two unnamed llm steps are both "LLM"): those are told apart by their step id.
    const named = new Map();
    for (const n of ran.graph.nodes) if (n) named.set(displayName(n), (named.get(displayName(n)) ?? 0) + 1);
    for (const n of ran.graph.nodes) {
      // Include the caller's finished renders, never an input or a text helper.
      // Only network steps above can authorize another read of a remote file.
      if (!n || sinks.has(n.id) || !(NODE_TYPES[n.type]?.network || isHostedMediaType(n.type))) continue;
      const rec = result.nodes && result.nodes[n.id];
      if (!rec || !(rec.status === "done" || (rec.status === "gated" && rec.out))) continue;
      if (assetsOnly(n.type, rec.out)) { items.push({ nodeId: n.id, unavailable: true }); continue; }
      const ports = NODE_TYPES[n.type].outputs || [];
      const port = primaryPort({ type: n.type, ports }, rec.out);
      const raw = port && rec.out ? rec.out[port.name] : undefined;
      if (raw == null) continue;
      const media = port.type !== "text" && typeof raw === "string" && raw !== "";
      const name = displayName(n), key = named.get(name) > 1 ? `partial: ${name} (step ${n.id})` : `partial: ${name}`;
      const step = { key, nodeId: n.id, type: n.type };
      items.push({ ...step, port: port.name, value: media ? new MediaRef(raw, { fetch: read }) : raw, labelled: true });
      items.push(...extraPorts({ ...step, ports }, rec.out, read));
    }
  }
  const byNode = Map.groupBy(items, (item) => item.nodeId);
  // Each node kept whole or not at all: its blocks and files, or null when it could not be kept.
  const kept = new Map();
  const keep = async (nodeId, group) => {
    const blocks = [], written = [];
    // Unpaid: a node this server must not read again is not kept, and nothing is read or logged for it.
    if (group.some(item => item.unavailable) || (unpaid && (unpaid.failedReads?.has(nodeId) || group.some(({ value }) => unreadable(value))))) {
      kept.set(nodeId, null);
      return;
    }
    try {
      for (const item of group) {
        hostedRunOptions(); // throws once the scope this is called in has closed or timed out
        if (item.value instanceof MediaRef) blocks.push(...await saveArtifact(item, prefix, outDir, written, publicBase));
        else blocks.push({ type: "text", text: item.labelled ? `${item.key}: ${item.value}` : String(item.value) });
      }
    } catch (e) {
      await Promise.allSettled(written.map(async (path) => {
        try { await unlink(path); }
        catch (err) { if (err.code !== "ENOENT") log(`cannot remove partial output ${basename(path)}: ${err.message}`); }
      }));
      // A fixed-size line: the node id is the caller's (escaped and cut short), and the error's own
      // text, which can hold a caller's URL, is left out for its code.
      log(`cannot keep the output of node ${logSafeId(nodeId)} of a failed run: ${logSafeCode(e)}`);
      kept.set(nodeId, null);
      return;
    }
    kept.set(nodeId, { blocks, written });
  };
  // Text is already in hand; media must be read again. Nodes with text only go first, so a download
  // that stalls until the scope's deadline costs only the nodes still waiting for one, never a
  // finished step's text. The answer keeps the order above (sinks first) either way.
  const needsRead = (group) => group.some(({ value }) => value instanceof MediaRef);
  for (const [nodeId, group] of byNode) if (!needsRead(group)) await keep(nodeId, group);
  for (const [nodeId, group] of byNode) if (needsRead(group)) await keep(nodeId, group);
  const content = notices.map((text) => ({ type: "text", text }));
  const delivered = new Set(), failed = new Set(), files = [];
  for (const nodeId of byNode.keys()) {
    const node = kept.get(nodeId);
    if (!node) { failed.add(nodeId); continue; }
    content.push(...node.blocks);
    files.push(...node.written);
    delivered.add(nodeId);
  }
  return { content, delivered, failed, files };
}

/** The SDK and request guard must see the same short-lived file registry.
 * Open one only for a run that may require a provider-facing media link.
 * Never include it in a quote, checkpoint or returned tool result. */
export async function withHostedMedia({ publicBase, hostedTransport }, execute) {
  let files;
  const openStaging = (graph, options) => {
    if (!needsHostedStaging(graph, options)) return null;
    files ??= createHostedStaging({ graph, publicBase, hostedTransport, signal: hostedRunOptions().signal });
    return files;
  };
  const resolveMedia = url => files?.resolveMedia(url) ?? null;
  try { return await execute({ openStaging, resolveMedia }); }
  finally { files?.close(); }
}

// A detached catalog estimate has no serving configuration. A registry
// always supplies its actual media origin (null when it has none), which
// may differ from the payment page's origin on a secondary listener.
export function stagingRefusals(graph, catalog, publicBase, inputs) {
  if (publicBase === undefined) return [];
  return hostedStagingProblems(graph, { catalog, publicBase, inputs })
    .map(message => ({ code: "MEDIA_STAGING_UNAVAILABLE", message }));
}

/** Only for graphs that passed the hosted policy. Do not rewrite operator
 * workflows, and never materialize a remote input during a quote. */
async function checkedRun(graph, inputs, { label, client, catalog, executionFetch, hostedTransport, openStaging }) {
  const { signal } = hostedRunOptions();
  const hydrated = await hydrateHostedInputs(graph, { inputs, signal, hostedTransport });
  const staging = openStaging?.(hydrated.graph, { catalog });
  const { baseUrl } = client;
  const preflight = await endpointPreflight(hydrated.graph, { ...hostedTransport, baseUrl, signal });
  // Endpoints use a separate credential-free transport. The provider
  // fetch and its billing guards still see every actual model request.
  const guarded = staging ? staging.wrapFetch(executionFetch) : executionFetch;
  const routed = withHostedEndpoints(hydrated.graph, guarded, { ...hostedTransport, baseUrl, preflight });
  const wf = new Workflow(hydrated.graph, { ...client, fetch: workflowFetch(baseUrl, routed),
    ...(staging && { hostMedia: staging.hostMedia }) });
  if (wf.warnings.length) throw new GraphRefusedError(warningRefusals(wf.warnings));
  const resolved = await resolveInputs(wf, hydrated.inputs, label, { remote: true, hosted: true, checkedUploads: true });
  wf.catalog = catalog;
  return { wf, inputs: resolved };
}

/**
 * Everything run_noodle does before it runs: read `url` or `graph` and
 * `inputs`, decode, load the catalogs, build the Workflow and resolve the
 * inputs (a missing or unknown input throws ParamsError, → -32602). Nothing
 * runs and nothing is billed. The NEAR gate calls this at quote time, so a
 * call that could never run is refused before anyone pays.
 *
 * `read` is an already-read readGraphArgs() result, so a caller that has
 * checked the graph first does not decode it twice.
 *
 * `remote`: the caller reached this server over HTTP, so it is a stranger.
 * No share link is resolved over the network (whatever allowShortLinks
 * says), a link's graph is size-checked before it is inflated, and media
 * inputs must be URLs, never paths on this server. `checkGraph` also applies
 * the paid-server safety check (custom-workflow.mjs). Uploads and endpoint
 * targets are checked without a request. Only `executing` opens public
 * media or verifies an endpoint's consent to receive a POST. The size limits
 * are RUN_CHECK_LIMITS. Free and paid listeners apply the same check.
 * `hosted`: require a sandboxed maker browser even on a worker that takes
 * already-priced graphs instead of handling an HTTP request itself.
 * `boundRun`: the graph is one the sale core bound for a free listener's run
 * (src/sale/workflow-sale.mjs, stage S10) after this same check passed the
 * caller's graph. Binding writes a few fields into each paid step (a
 * maxTokens, a duration, a resolution), and a free listener holds no node
 * count against its callers, so the byte limit allows 512 bytes a node for
 * every node the engine may load (MAX_LOAD_NODES): a graph that passed must
 * not fail here for what binding wrote. Every other rule is the same.
 * `callerInputs` in the answer are the inputs as the caller named them, before
 * they were matched to the workflow's (`inputs`).
 * @returns {Promise<{ graph: object, workflowGraph: object, inputs: object, callerInputs: object, wf: Workflow, catalogs: object, source: string, url: string|null }>}
 */
export async function prepareRunNoodle(args, { apiKey, payment, baseUrl = NANOGPT_API_ORIGIN, fetch = globalThis.fetch, log = () => {}, catalogTimeoutMs,
  allowShortLinks = true, read = null, requireFreshCatalogs = false, executionFetch = hostedRunFetch(fetch),
  remote = false, hosted = false, checkGraph = remote || hosted, boundRun = false,
  executing = false, hostedTransport, openStaging, publicBase } = {}) {
  if (args == null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new ParamsError("tools/call arguments must be an object");
  }
  // Decode: direct #g=/#j=/#a= links and inline graphs are offline; only
  // fragment-less short links fetch, and those are redirect-header reads with
  // no credentials attached. Over HTTP nothing fetches: a look-alike link the
  // short-link test lets through still meets a fetch that refuses.
  // A gate that decoded the link itself (`read`) is held to the same intact-gzip
  // rule its price_noodle applies, so the two never disagree about a damaged link.
  const server = remote || hosted;
  const checked = server && checkGraph;
  if (server && read) assertIntactShareLink(args, DEFAULT_LIMITS.maxGraphBytes);
  // A free listener holds no count of input names against its callers (RUN_CHECK_LIMITS); the
  // read still refuses more than custom-workflow.mjs MAX_LOAD_INPUTS before it reads any.
  const r = read || await (server ? readRemoteGraphArgs(args, { maxInputKeys: RUN_CHECK_LIMITS.maxInputKeys }) : readGraphArgs(args, { allowShortLinks, fetch }));
  if (checkGraph) {
    try {
      assertGraphSafe(r.graph, { inputs: r.inputs, limits: boundRun ? BOUND_RUN_CHECK_LIMITS : RUN_CHECK_LIMITS });
    } catch (e) {
      if (!(e instanceof GraphRefusedError)) throw e;
      e.refusals = e.refusals.map(onThisServer);
      e.message = `this server runs only workflows that pass its safety checks (price_noodle lists the problems that stop a run here; noodle_guide lists the allowed node types): ${e.refusals.map((x) => x.message).join("; ")}`;
      throw e;
    }
  } else if (remote) assertLoadable(r);
  const client = { apiKey, payment, baseUrl, quiet: true };
  let wf = new Workflow(r.graph, { ...client, fetch: workflowFetch(baseUrl, executionFetch) });
  // Older SDKs silently drop null nodes. Reject them before running any sibling.
  const nullNode = r.graph.nodes.indexOf(null);
  if (nullNode !== -1) throw new Error(`node at position ${nullNode + 1} must be an object`);
  if (wf.warnings.length) {
    throw new Error(`this ${r.source === "graph" ? "graph" : "share link"} can't run headlessly — ${warningRefusals(wf.warnings).map((w) => w.message).join("; ")}`);
  }
  const label = `run_noodle (${r.source === "graph" ? "inline graph" : r.url})`;
  let inputs = await resolveInputs(wf, r.inputs, label, { remote: server, hosted, checkedUploads: checked });
  if (checked) {
    const problems = hostedEndpointProblems(wf.graph, { baseUrl });
    if (problems.length) throw new GraphRefusedError(problems);
  }
  // The Speech model determines whether its sample needs conversion or a link.
  const sampled = server && hasSpeechSample(wf.graph);
  if (server && !sampled) await assertMakerHost(wf.graph, { inputs: r.inputs });
  // The graph is a stranger's, so the catalog matters MOST here: it's what
  // clamps variations to the model's real max_output_images and refs to
  // max_input_images before anything is billed. Cached, timeout-bounded and
  // best-effort: a warm cache costs nothing, a cold one at most one round trip,
  // and a hanging or down endpoint delays the run by the fetch timeout once a
  // minute at worst (the failure marker covers the calls in between) before the
  // run proceeds unclamped.
  const catalogs = await fetchCatalogs(graphModelKinds(wf.graph), {
    baseUrl: baseUrl || undefined,
    fetch,
    log,
    requireFresh: requireFreshCatalogs,
    ...(catalogTimeoutMs ? { timeoutMs: catalogTimeoutMs } : {}),
    consequence: requireFreshCatalogs ? ", so graphs using it cannot be quoted" : ", so this link runs with whatever payload it asked for",
  });
  // A quote uses this same entry point. No remote file, endpoint or public
  // staging link is opened until an actual run has been requested.
  if (checked) {
    const problems = speechRefusals(wf.graph, catalogs, r.inputs);
    if (!problems.length) problems.push(...stagingRefusals(wf.graph, catalogs, publicBase, r.inputs));
    if (problems.length) throw new GraphRefusedError(problems);
  }
  if (sampled) await assertMakerHost(wf.graph, { catalog: catalogs, inputs: r.inputs });
  if (checked && executing) {
    ({ wf, inputs } = await checkedRun(wf.graph, r.inputs, { label, client, catalog: catalogs, executionFetch, hostedTransport, openStaging }));
  } else wf.catalog = catalogs;
  return { graph: r.graph, workflowGraph: wf.graph, inputs, callerInputs: r.inputs, wf, catalogs, source: r.source, url: r.url, ...(r.recovered ? { recovered: true } : {}) };
}

/** run_noodle's result line for a share link the library repaired (readGraphArgs `recovered`). */
const REPAIRED_LINK_NOTICE = "note: this share link was damaged or cut short and was repaired as best it could be, so check that this " +
  "was the workflow you meant; copy the whole link again or pass the graph itself as \"graph\" to be sure.";

/**
 * The limits of the safety check an HTTP registry applies to the graph it is
 * asked to run (prepareRunNoodle's checkGraph). The node, wiring and field
 * rules are the paid servers' own; two kinds of size limit are looser:
 *   - A paid gate (NEAR, NanoUSD) checks the caller's graph against the exact
 *     limits, then hands this registry the bound graph it priced. The engine's
 *     loader and the binding make that a little larger (an empty `fields`, a
 *     maxTokens, duration or resolution per paid node), so the byte limit here
 *     allows 512 bytes a node for it: a graph that passed the gate must not
 *     fail here after it was paid for.
 *   - Node count and input length bound a paid deposit. A free listener quotes
 *     nothing, so they are not held against its callers; a paid gate applies
 *     them itself before it quotes. The byte limit still bounds the graph, and
 *     the engine is never asked to load more than MAX_LOAD_NODES nodes
 *     (custom-workflow.mjs preloadCheck): its loader's time grows with the
 *     square of the node count, and one free price_noodle or NanoUSD quote of
 *     8,000 tiny nodes held every caller's requests for 25 s. Nor are more
 *     than MAX_LOAD_INPUTS input names read: two million held them for 16 s.
 * Exported for tests: the dispatcher's MAX_ARGUMENT_VALUES must stay above
 * what a graph of this byte limit can hold (tests/caller-name-caps.test.mjs).
 */
export const RUN_CHECK_LIMITS = Object.freeze({
  ...DEFAULT_LIMITS,
  maxGraphBytes: DEFAULT_LIMITS.maxGraphBytes + DEFAULT_LIMITS.maxNodes * 512,
  maxNodes: Infinity, maxInputKeys: Infinity, maxInputChars: Infinity, maxTotalInputChars: Infinity,
});

/** RUN_CHECK_LIMITS for a graph the sale core bound for a free listener (prepareRunNoodle `boundRun`). */
const BOUND_RUN_CHECK_LIMITS = Object.freeze({ ...RUN_CHECK_LIMITS, maxGraphBytes: RUN_CHECK_LIMITS.maxGraphBytes + MAX_LOAD_NODES * 512 });

/**
 * A refusal of the run check, worded for the server it runs on. The check's
 * rules are a NEAR-paid server's, and its messages say "a paid server"; a free
 * listener applies them too, and its callers were told about a paid server
 * that does not exist. "This server" is true of either.
 */
const onThisServer = (r) => ({ ...r, message: String(r.message).replace(/\ba paid server\b/g, "this server") });

/**
 * A stranger's graph on a server that skips the safety check
 * (--allow-unsafe-graphs, a trusted network) is still not loaded when it is
 * far over a node or link count (preloadCheck under RUN_CHECK_LIMITS: at most
 * MAX_LOAD_NODES nodes): the engine would hold the process for seconds.
 */
function loadableRefusals(read) {
  const pre = preloadCheck(read.graph, { limits: RUN_CHECK_LIMITS });
  return pre.loadable ? [] : pre.refusals;
}
function assertLoadable(read) {
  const refusals = loadableRefusals(read);
  if (refusals.length) {
    const e = new GraphRefusedError(refusals);
    e.message = `this server does not load a graph this large: ${e.message}`;
    throw e;
  }
}

/**
 * The share-link fetch for a caller over HTTP: it refuses. A server answering
 * strangers must not GET a URL they chose (an internal address, a redirect
 * chain), so only links that carry their graph decode there.
 */
async function refuseLinkFetch() {
  throw new Error("this server does not follow short links; pass the full share link that carries its #g=, #j= or #a= fragment, or pass the graph itself as \"graph\"");
}

/**
 * A share link from a caller over HTTP must carry intact gzip. The library
 * repairs a damaged #g= or #a= payload by inflating it with no size limit, and
 * the size check in readGraphArgs leaves damaged payloads to that repair, so a
 * small link with its reserved gzip header bits set inflated tens of megabytes
 * on this machine before it was refused. Here the payload the library would
 * decode (its own rule: the text from an http(s) URL's first "#", or a bare
 * fragment) is inflated once with a cap, and anything that is not intact gzip
 * within the graph limit is refused before the library sees it.
 */
function assertIntactShareLink(args, maxGraphBytes) {
  // Only a lone url is decoded; readGraphArgs words every other shape of arguments.
  if (!args || typeof args !== "object" || typeof args.url !== "string" || (args.graph != null && args.graph !== "")) return;
  const url = args.url.trim();
  if (url.length > maxGraphBytes * 2) return; // readGraphArgs refuses it as too large
  const hash = url.indexOf("#");
  const frag = /^https?:\/\//i.test(url) ? (hash === -1 ? null : url.slice(hash + 1)) : url.replace(/^#/, "");
  const m = frag && /^(g|a)=(.*)$/s.exec(frag);
  if (!m || (m[1] === "a" && m[2][0] === "u")) return; // #j= and #a=u are plain base64: the length cap covers them
  if (!/^[A-Za-z0-9_-]+$/.test(m[2])) return; // the library refuses it before decoding anything
  try {
    gunzipSync(Buffer.from(m[2], "base64url"), { maxOutputLength: maxGraphBytes + 4096 });
  } catch (e) {
    const tooBig = e && (e.code === "ERR_BUFFER_TOO_LARGE" || e instanceof RangeError);
    throw new GraphRefusedError([tooBig
      ? { code: "GRAPH_TOO_LARGE", message: `the share link's graph is too large; this server accepts graphs of at most ${maxGraphBytes} bytes of JSON` }
      : { code: "BAD_GRAPH", message: `could not read the share link: its #${m[1]}= payload is not intact gzip data, so the link is damaged or cut short; copy the whole link again or pass the graph itself as "graph"` }]);
  }
}

/**
 * readGraphArgs for a caller over HTTP: no share link is fetched (look-alike
 * links meet a fetch that refuses), the graph is size-checked, and a gzip
 * link must be intact (assertIntactShareLink).
 */
export async function readRemoteGraphArgs(args, limits = DEFAULT_LIMITS) {
  assertIntactShareLink(args, { ...DEFAULT_LIMITS, ...limits }.maxGraphBytes);
  return readGraphArgs(args, { allowShortLinks: false, fetch: refuseLinkFetch, limits });
}

async function refuseMediaFetch() {
  throw new ParamsError("A free workflow cannot call a model or make an unguarded network request.");
}

// The sale has already decoded the link and selected a model-free graph. Check
// the actual call again, even on an operator's trusted listener. Bypass the
// registry's configured client, including its wallet, backup key and transport.
async function prepareFreeMediaRun(args, legacyMedia, { baseUrl, hostedTransport }) {
  if (!args?.graph || typeof args.graph !== "object" || Object.hasOwn(args, "url")) {
    throw new ParamsError("A free run requires a workflow graph and its inputs.");
  }
  const read = await readRemoteGraphArgs(args);
  // Only legacy sales admit the caller's own step timeouts and onError.
  assertGraphSafe(read.graph, { inputs: read.inputs, paid: !legacyMedia });
  if (!isFreeMediaGraph(read.graph)) {
    throw new ParamsError("A free run requires a workflow without model calls or an author payment. Include at least one executable step.");
  }
  const prepared = await prepareRunNoodle(args, {
    read, remote: true, hosted: true, allowShortLinks: false, executing: true, baseUrl, hostedTransport,
    apiKey: null, payment: null, fetch: refuseMediaFetch, executionFetch: refuseMediaFetch,
  });
  if (!isFreeMediaGraph(prepared.wf.graph)) throw new ParamsError("This workflow cannot run for free.");
  return prepared;
}

/**
 * Report bad runtime inputs as refusals so price_noodle can show every problem
 * in one answer.
 */
function inputRefusals(workflowGraph, given, { remote = false, hosted = false, checkedUploads = false } = {}) {
  let wf;
  try { wf = new Workflow(workflowGraph, { quiet: true }); } catch { return []; }
  const keyed = keyedInputs(wf);
  const { assignments, unknown, duplicates, missing } = matchInputs(keyed, given);
  const out = [];
  const blockedGame = (remote || hosted) && remoteGameRefusal(wf.graph);
  if (blockedGame) out.push(blockedGame);
  // Mirror resolveInputs, including saved game pages on non-HTTP workers.
  for (const [{ inp }, { key, value }] of assignments) {
    if (!remote && !(hosted && inp.field === "game")) continue;
    if (checkedUploads && isHostedSource(wf.graph.nodes.find(n => n.id === inp.nodeId)?.type, inp.field)) continue;
    const refusal = remoteMediaRefusal(wf.graph, inp, key, value);
    if (refusal) out.push({ code: "BAD_INPUTS", message: refusal });
  }
  // The graph's inputs are named on the first line only: on every line, a few
  // dozen unknown names made a small request's answer megabytes long. Only as
  // many as a refusal list shows are built; the rest are counted (limitRefusals).
  // A free listener holds no count of input names against its callers (RUN_CHECK_LIMITS).
  const names = keyed.map(({ safe }) => `"${safe}"`).join(", ") || "(none)";
  const shown = unknown.slice(0, MAX_REFUSALS);
  shown.forEach((key, i) => out.push({ code: "BAD_INPUTS", message: i ? `unknown input "${key}"` : `unknown input "${key}" — this graph's inputs: ${names}` }));
  for (const { safe } of duplicates) {
    out.push({ code: "BAD_INPUTS", message: `input "${safe}" has conflicting values` });
  }
  if (missing.length) {
    out.push({ code: "BAD_INPUTS", message: `missing required input${missing.length > 1 ? "s" : ""}: ${missing.map(({ safe }) => `"${safe}"`).join(", ")}` });
  }
  return limitRefusals(out, unknown.length - shown.length);
}

/** Recheck each call's repair allowances or provider-facing voice sample. */
export const savedNeedsQuote = tool => !!tool?.wf?.graph &&
  (tool.wf.graph.nodes?.some(n => patchlingChat(n?.type)) || hasSpeechSample(tool.wf.graph));

/** Price an operator-installed graph from public catalogs without running it. */
export async function priceSavedWorkflow(graph, { inputs, baseUrl, fetch, log, catalogTimeoutMs, catalogMaxAgeMs } = {}) {
  const workflow = new Workflow(graph, { quiet: true });
  if (workflow.warnings.length) throw new Error("Saved workflow contains unsupported nodes");
  const catalogs = await fetchCatalogs(graphModelKinds(workflow.graph), {
    baseUrl, fetch, log, requireFresh: true, maxAgeMs: catalogMaxAgeMs,
    ...(catalogTimeoutMs ? { timeoutMs: catalogTimeoutMs } : {}),
  });
  return { pricing: priceGraph(workflow.graph, catalogs, { inputs }), catalogs };
}

/**
 * The work behind price_noodle, shared with the NEAR gate: read the graph,
 * check it against the paid-server rules (report only), load the catalogs it
 * needs and price it node by node. Never runs anything. Argument-shape errors
 * throw GraphArgsError (-32602); everything else is reported, not thrown.
 * `linkFetch` resolves share links (default `fetch`, which also loads the catalogs).
 * A hosted quote requires the maker browser to be ready. A local stdio
 * price check leaves the machine's runtime requirements to the SDK.
 * @returns {Promise<{ read: object|null, safety: {ok, refusals}, pricing: object|null, catalogs: object }>}
 */
export async function computePrice(args, { baseUrl, publicBase, fetch = globalThis.fetch, log = () => {}, catalogTimeoutMs,
  allowShortLinks = true, limits = DEFAULT_LIMITS, requireFreshCatalogs = false, catalogMaxAgeMs, linkFetch = fetch, paid = false, hosted = true } = {}) {
  let read;
  try {
    // A server that follows no short link answers strangers: their gzip links must be intact too.
    if (!allowShortLinks) assertIntactShareLink(args, { ...DEFAULT_LIMITS, ...(limits || {}) }.maxGraphBytes);
    read = await readGraphArgs(args == null ? {} : args, { allowShortLinks, fetch: linkFetch, limits });
  } catch (e) {
    if (e instanceof GraphRefusedError) return { read: null, safety: { ok: false, refusals: e.refusals }, pricing: null, catalogs: {} };
    throw e;
  }
  // `paid`: the paid intake an exact-1 sale applies (custom-workflow.mjs checkGraphSafety), so price_noodle agrees with its quote.
  const check = checkGraphSafety(read.graph, { inputs: read.inputs, limits, ...(paid && { paid: true }) });
  // Only a server that follows short links repairs a damaged share link; a paid one refuses it, and says so here.
  const repaired = read.recovered ? [{ code: "BAD_GRAPH", message: "the share link is damaged or cut short and was repaired as best it could be, so check that this is the workflow you meant; a paid server does not repair damaged links, so copy the whole link again or pass the graph itself as \"graph\"" }] : [];
  const refusals = [...repaired, ...check.refusals];
  if (!check.workflowGraph || (hosted && hostedTrainingRefusal(check.workflowGraph))) {
    return { read, safety: { ok: false, refusals }, pricing: null, catalogs: {} };
  }
  refusals.push(...inputRefusals(check.workflowGraph, read.inputs, { remote: hosted, hosted, checkedUploads: hosted }));
  if (hosted && !refusals.length) refusals.push(...hostedEndpointProblems(check.workflowGraph, { baseUrl }));
  const catalogs = await fetchCatalogs(graphModelKinds(check.workflowGraph), {
    baseUrl: baseUrl || undefined,
    fetch,
    log,
    requireFresh: requireFreshCatalogs,
    maxAgeMs: catalogMaxAgeMs,
    ...(catalogTimeoutMs ? { timeoutMs: catalogTimeoutMs } : {}),
    consequence: ", so price_noodle cannot price those nodes",
  });
  const pricing = priceGraph(check.workflowGraph, catalogs, { inputs: read.inputs });
  if (hosted && !refusals.length) refusals.push(...await makerRefusals(check.workflowGraph, { catalog: catalogs, inputs: read.inputs }));
  if (hosted && !refusals.length) refusals.push(...stagingRefusals(check.workflowGraph, catalogs, publicBase, read.inputs));
  // What would stop a quote: live-priced models, unpriced nodes, a deposit over the cap.
  refusals.push(...refusalsForQuote(pricing, { maxDepositUsd: { ...DEFAULT_LIMITS, ...(limits || {}) }.maxDepositUsd }));
  return { read, safety: { ok: refusals.length === 0, refusals }, pricing, catalogs, workflowGraph: check.workflowGraph };
}

/**
 * The price_noodle answer for a computePrice() result. `near` adds the NEAR
 * figures (see pricingVocabulary); `note` is a leading line about this server.
 */
export function priceNoodleResult(computed, { near = null, note = null } = {}) {
  const { safety, pricing } = computed;
  if (!pricing) {
    const lines = [
      "This workflow cannot be read, so it cannot be priced or run as written:",
      ...safety.refusals.map((r) => `- ${r.message}`),
      "",
      "Call noodle_guide for the graph format, the allowed node types and a complete example.",
    ];
    if (note) lines.unshift(note, "");
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: { pricing: null, safety: { ok: false, refusals: safety.refusals.map((r) => ({ ...r })) }, ...(note ? { note } : {}) },
    };
  }
  const voc = pricingVocabulary(pricing, { near, safety });
  return {
    content: [{ type: "text", text: note ? `${note}\n\n${voc.text}` : voc.text }],
    structuredContent: { ...voc.structured, ...(note ? { note } : {}) },
  };
}

/**
 * price_noodle on a server that collects no payment. Nobody pays a service fee
 * or a deposit here, so those figures are labelled as what a NEAR-paid server
 * would charge and hold, and its refusals as what it would refuse. Over HTTP
 * the operator pays for runs; over stdio the caller is the operator, paying
 * with their own key or wallet. What stops a run on this server is listed on
 * its own (thisServer), since it is not the same list.
 */
const FREE_PRICE_NOTE =
  "This server is free to call: runs spend the operator's NanoGPT balance, so you are charged nothing. The service fee, " +
  "likely charge, deposit and refund figures are what a NEAR-paid nanoodle-mcp server would charge and hold for this graph, " +
  "and the problems it lists are what that server would refuse. What stops a run on this server is listed separately (thisServer).";
const LOCAL_PRICE_NOTE =
  "Runs on this server spend your own NanoGPT balance (your API key or Nano wallet), with no service fee and no deposit. " +
  "The service fee, likely charge, deposit and refund figures are what a NEAR-paid nanoodle-mcp server would charge and " +
  "hold for this graph, and the problems it lists are what that server would refuse. What stops a run on this server is " +
  "listed separately (thisServer).";
const UNCHECKED_NOTE = " This operator turned the graph safety checks off for a trusted network.";

/**
 * The problems that stop run_noodle on this server, mirroring
 * prepareRunNoodle: with `checked`, the registry's safety check
 * (RUN_CHECK_LIMITS); without it, only what the engine cannot load. Missing
 * or unknown inputs stop a run either way.
 */
function runStoppers(read, { checked, remote, hosted, baseUrl }) {
  if (checked) {
    const c = checkGraphSafety(read.graph, { inputs: read.inputs, limits: RUN_CHECK_LIMITS });
    // The graph and HTTP input checks enforce the same local-only restriction.
    if (!c.ok && c.workflowGraph && hostedTrainingRefusal(c.workflowGraph)) return c.refusals.map(onThisServer);
    const issues = [...c.refusals.map(onThisServer), ...(c.workflowGraph ? inputRefusals(c.workflowGraph, read.inputs, { remote, hosted, checkedUploads: true }) : [])];
    if (c.workflowGraph && !issues.length) issues.push(...hostedEndpointProblems(c.workflowGraph, { baseUrl }));
    return issues;
  }
  // As prepareRunNoodle: a stranger's graph far over the load cap is refused unloaded.
  const tooLarge = remote ? loadableRefusals(read) : [];
  if (tooLarge.length) return tooLarge;
  let wf;
  try { wf = new Workflow(read.graph, { quiet: true }); } catch (e) {
    return [{ code: "BAD_GRAPH", message: `not a usable nanoodle graph: ${(e && e.message) || e}` }];
  }
  // The loader stops a run before input validation. In particular, a broken
  // wire can make a new required input appear, which goes away once repaired.
  if (wf.warnings.length) return warningRefusals(wf.warnings);
  const issue = savedSettingRefusal(wf.graph);
  if (issue) return [issue];
  return inputRefusals(wf.graph, read.inputs, { remote, hosted });
}

/**
 * The engine's load warnings as a refusal list, cut like any other
 * (limitRefusals). The engine writes one per wire, each naming its node in
 * full, so with the safety check off (--allow-unsafe-graphs) 1,600 wires into
 * a node with a 20,000-character name made a 100 kB request's answer 64 MB.
 */
function warningRefusals(warnings) {
  const shown = warnings.slice(0, MAX_REFUSALS).map((w) => ({ code: "CANNOT_RUN", message: w }));
  return limitRefusals(shown, warnings.length - shown.length);
}

/**
 * The price_noodle answer on a server that collects no payment
 * (priceNoodleResult's shape, plus thisServer). The text leads with what a
 * run costs here and who pays it; the NEAR figures follow, labelled as such,
 * then the NEAR server's refusals and, apart, what stops a run here.
 */
async function freePriceResult(computed, { remote, checked, hosted, baseUrl, publicBase }) {
  const note = (remote ? FREE_PRICE_NOTE : LOCAL_PRICE_NOTE) + (remote && !checked ? UNCHECKED_NOTE : "");
  const { pricing, safety, read } = computed;
  const stoppers = read ? runStoppers(read, { checked, remote, hosted, baseUrl }) : safety.refusals;
  const graph = computed.workflowGraph ?? read?.graph;
  if (checked && read && !stoppers.length) stoppers.push(...speechRefusals(graph, computed.catalogs, read.inputs));
  if (checked && read && !stoppers.length) stoppers.push(...stagingRefusals(graph, computed.catalogs, publicBase, read.inputs));
  if (hosted && read && !stoppers.length) stoppers.push(...await makerRefusals(graph, { catalog: computed.catalogs, inputs: read.inputs }));
  const mediaPrice = !stoppers.length && freeMediaPrice(computed);
  if (mediaPrice) {
    mediaPrice.structuredContent.thisServer = { summary: mediaPrice.structuredContent.pricing.summary, ok: true, refusals: [] };
    return mediaPrice;
  }
  const list = (rs) => rs.map((r) => `- ${r.message}`);
  const hereLines = stoppers.length
    ? ["", "These stop a run on this server:", ...list(stoppers)]
    : safety.refusals.length ? ["", "None of these stops a run on this server."] : [];
  const paid = pricing && ((pricing.items && pricing.items.length) || (pricing.unpriced && pricing.unpriced.length));
  // What a NEAR-paid server would do; no figures for a workflow it would refuse.
  const nearSentence = !pricing ? null : safety.refusals.length
    ? "A NEAR-paid nanoodle-mcp server would refuse this workflow as written (the problems are listed below); its figures below are what it would charge and hold once they are fixed."
    : `On a NEAR-paid nanoodle-mcp server you would most likely pay about $${estUsd(pricing.likelyChargeUsd)} (the estimated cost plus a 20% service fee), with a deposit of $${exactUsd(pricing.depositUsd)} held and the rest refunded.`;
  // Steps that could not be priced (a catalog that did not load, an unlisted model) are
  // left out of the estimate: the figure is then a floor, never "about $0".
  const unpricedCount = pricing?.unpriced?.length || 0;
  const unknown = unpricedCount
    ? `${unpricedCount} step${unpricedCount === 1 ? "" : "s"} could not be priced (see below), so the cost is unknown${pricing.estimatedCostUsd > 0 ? `: at least $${estUsd(pricing.estimatedCostUsd)}` : ""}`
    : null;
  const summary = !pricing ? null
    : (!paid ? "This workflow calls no paid models, so a run here costs nothing."
      : remote ? (unknown ? `A run here costs you nothing: the operator's NanoGPT balance pays for it. ${unknown}.`
        : `A run here costs you nothing: the operator's NanoGPT balance pays about $${estUsd(pricing.estimatedCostUsd)} (the estimated cost).`)
        : unknown ? `A run here spends your own NanoGPT balance, with no service fee and no deposit. ${unknown}.`
          : `A run here spends about $${estUsd(pricing.estimatedCostUsd)} (the estimated cost) of your own NanoGPT balance, with no service fee and no deposit.`) +
      ` ${nearSentence}`;
  const thisServer = { ...(summary ? { summary } : {}), ok: stoppers.length === 0, refusals: stoppers.map((r) => ({ ...r })) };
  if (!pricing) {
    const lines = [note, "",
      read ? "A NEAR-paid server would refuse this workflow before pricing it:" : "This workflow cannot be read, so it cannot be priced or run as written:",
      ...list(safety.refusals), ...(read ? hereLines : []), "",
      "Call noodle_guide for the graph format, the allowed node types and a complete example."];
    return {
      content: [{ type: "text", text: lines.join("\n") }],
      structuredContent: { pricing: null, safety: { ok: false, refusals: safety.refusals.map((r) => ({ ...r })) }, note, thisServer },
    };
  }
  // The NEAR server's text without its refusal lines; this server's own lines replace them.
  // Its charge lines are labelled as that server's: nobody here is charged a fee or holds a deposit.
  const voc = pricingVocabulary(pricing, { safety });
  let body = pricingVocabulary(pricing, { otherServer: "On a NEAR-paid nanoodle-mcp server" }).text
    .replace(voc.structured.pricing.summary, () => summary);
  // "no paid model steps" reads as free when the paid steps are only unpriced.
  if (unpricedCount) body = body.replace("- no paid model steps", () => `- none priced (${unpricedCount} step${unpricedCount === 1 ? "" : "s"} could not be priced)`);
  const lines = [note, ""];
  if (stoppers.length) lines.push(`This workflow cannot run on this server as written: ${stoppers.length} problem${stoppers.length === 1 ? "" : "s"}, listed at the end.`);
  lines.push(body);
  if (safety.refusals.length) lines.push("", "A NEAR-paid server would refuse it for:", ...list(safety.refusals));
  lines.push(...hereLines);
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    structuredContent: { ...voc.structured, pricing: { ...voc.structured.pricing, summary: nearSentence }, note, thisServer },
  };
}

/**
 * On a local (stdio) server, price_noodle also takes the name of one of this
 * server's saved workflows as "graph" ({ "graph": "poster" }): an agent that
 * sees the tool in tools/list prices it without pasting its JSON. A string
 * that names no saved workflow and is not JSON keeps the usual answer, with
 * the saved names added.
 */
function withSavedGraph(params, byName) {
  const graph = params.arguments?.graph;
  if (typeof graph !== "string") return params;
  const name = graph.trim();
  const tool = byName.get(name);
  if (tool && !tool.builtin && typeof tool.rawText === "string") {
    return { ...params, arguments: { ...params.arguments, graph: JSON.parse(tool.rawText) } };
  }
  if (/^[[{]/.test(name)) return params;
  const saved = [...byName.values()].filter((t) => !t.builtin && typeof t.rawText === "string").map((t) => `"${t.name}"`);
  throw new ParamsError(`"graph" is not valid JSON${saved.length ? ` or the name of a saved workflow on this server (${saved.slice(0, 20).join(", ")}${saved.length > 20 ? ", …" : ""})` : ""}; pass the graph object itself${saved.length ? " or one of those names" : ""}`);
}

async function priceNoodle(params, { baseUrl, publicBase, log, catalogTimeoutMs, remote = false, checked = remote, hosted = remote }) {
  // Over HTTP no share link is resolved over the network (see prepareRunNoodle).
  const computed = await computePrice(params.arguments, { baseUrl, publicBase, log, catalogTimeoutMs, allowShortLinks: !remote, hosted,
    ...(remote && { linkFetch: refuseLinkFetch }) });
  return freePriceResult(computed, { remote, checked, hosted, baseUrl, publicBase });
}

/**
 * The work behind noodle_guide: validate the filters, load the catalogs for
 * the kinds asked about, and build the authoring guide.
 */
export async function noodleGuide(args, { baseUrl, fetch = globalThis.fetch, log = () => {}, catalogTimeoutMs } = {}) {
  const a = args == null ? {} : args;
  if (typeof a !== "object" || Array.isArray(a)) throw new ParamsError("tools/call arguments must be an object");
  if (a.kind != null && !GUIDE_KINDS.includes(a.kind)) {
    throw new ParamsError(`noodle_guide "kind" must be one of ${GUIDE_KINDS.join(", ")}`);
  }
  if (a.search != null && typeof a.search !== "string") throw new ParamsError('noodle_guide "search" must be a string');
  if (a.limit != null && !(Number.isInteger(a.limit) && a.limit >= 1 && a.limit <= 50)) {
    throw new ParamsError('noodle_guide "limit" must be an integer from 1 to 50');
  }
  if (a.node_type != null && (typeof a.node_type !== "string" || !Object.hasOwn(GUIDE_NODE_MODEL_KIND, a.node_type))) {
    throw new ParamsError('noodle_guide "node_type" must be one of the node types in the tool schema');
  }
  if (a.format_only != null && typeof a.format_only !== "boolean") {
    throw new ParamsError('noodle_guide "format_only" must be a boolean');
  }
  const kind = a.node_type != null ? GUIDE_NODE_MODEL_KIND[a.node_type] : a.kind;
  if (a.node_type != null && a.kind != null && a.kind !== kind) {
    throw new ParamsError('noodle_guide "kind" does not match "node_type"');
  }
  const kinds = a.format_only ? [] : kind ? [kind] : a.node_type != null ? [] : GUIDE_KINDS;
  const catalogs = kinds.length ? await fetchCatalogs(kinds, {
    baseUrl: baseUrl || undefined,
    fetch,
    log,
    ...(catalogTimeoutMs ? { timeoutMs: catalogTimeoutMs } : {}),
    consequence: ", so noodle_guide lists no models of that kind",
    requireFresh: true, keepWarm: false,
  }) : {};
  const g = authoringGuide({ catalogs, kind: kind || null, nodeType: a.node_type ?? null,
    formatOnly: a.format_only, search: a.search || null, limit: a.limit || 20 });
  return { content: [{ type: "text", text: g.text }], structuredContent: g.structured };
}

/**
 * Scan each dir in `dirs` for graphs and build the tool registry.
 *
 * Directories are scanned in the order given, so on a tool-name collision the
 * earlier directory keeps the bare name and later ones get `-2`/`-3` suffixes
 * (the usedNames dedup below) — a per-project dir listed first shadows a shared
 * library listed after it. Failures and tools carry their source `dir` so the
 * same filename in two directories stays distinguishable in logs.
 *
 * `log` receives the run_noodle path's best-effort warnings (a catalog that
 * wouldn't load, or one being served stale) — stderr by default, since stdio
 * mode owns stdout. `catalogTimeoutMs` overrides the catalog fetch timeout.
 * @returns {{ tools: Array, failures: Array<{file, dir, reason}>, listTools(), callTool(params) }}
 */
/**
 * The cold deposit for humanize-comment: never below the computed worst-case
 * ceiling. A graph file's x402.usd can be stale (a pin written before a
 * pricing change), and an unpriceable quote falls back to this figure, so a
 * pin under the ceiling is raised to it. When the ceiling cannot be computed,
 * the pin is dropped and the tool is marked unpriceable: its quotes refuse.
 */
export function humanizeColdPin(graph, x402, log = () => {}) {
  const pin = x402 ? knownUsd(x402.usd) : null;
  let ceiling = null;
  try { ceiling = humanizeCeilingDepositUsd(graph); } catch { ceiling = null; }
  if (ceiling == null || !(ceiling > 0)) {
    log(`warning: ${HUMANIZE_TOOL} worst-case ceiling cannot be computed; an unpriceable quote will be refused instead of using x402.usd`);
    return { ...(x402 || {}), usd: null, unpriceable: true };
  }
  if (pin == null || pin < ceiling) {
    if (pin != null) log(`warning: ${HUMANIZE_TOOL} x402.usd ${pin} is below the computed worst-case ceiling ${ceiling}; using the ceiling`);
    return { ...(x402 || {}), usd: ceiling };
  }
  return x402;
}

/**
 * A humanize-comment quote. When this request cannot be priced (a model
 * missing from the price table, or a throw), it falls back to the worst-case
 * ceiling, never to a possibly stale graph pin. With no computable ceiling it
 * throws, and the gate refuses the call.
 */
export function humanizeQuoteOrCeiling(tool, args, prices) {
  let quoted = null;
  try { quoted = humanizeDepositUsd(tool.wf.graph, args, { prices }); } catch { quoted = null; }
  if (Number.isFinite(quoted) && quoted > 0) return quoted;
  const ceilings = [];
  try { ceilings.push(humanizeCeilingDepositUsd(tool.wf.graph, { prices })); } catch { /* unpriceable at live prices */ }
  if (tool.x402 && !tool.x402.unpriceable) ceilings.push(knownUsd(tool.x402.usd));
  const ceiling = Math.max(...ceilings.filter((v) => Number.isFinite(v) && v > 0), 0);
  if (ceiling > 0) return ceiling;
  throw new HumanizeUnpriceableError(`${HUMANIZE_TOOL} cannot be priced for this request and has no computable worst-case ceiling; refusing instead of guessing a deposit`);
}

export class HumanizeUnpriceableError extends Error {
  constructor(m) { super(m); this.name = "HumanizeUnpriceableError"; this.refuse = true; }
}

export async function loadTools({ dirs, apiKey, payment, backupKey, authorizeBackup, baseUrl = NANOGPT_API_ORIGIN, outDir, publicBase = null, log = (line) => console.error("nanoodle-mcp: " + line), catalogTimeoutMs, hosted = false, remote = false, runTimeoutMs = null, humanizeFallbacks = null, allowUnsafeGraphs = false, callerMediaOptions = {}, hostedTransport }) {
  const executionLimit = hosted || remote ? hostedRunTimeout(runTimeoutMs ?? undefined) : null;
  // An HTTP caller is a stranger: its run_noodle graphs get the paid-server
  // safety check, on a free listener as on a paid one, unless the operator
  // turned it off for a trusted network (--allow-unsafe-graphs). Local paths
  // and short links stay refused either way.
  remote ||= hosted;
  const checkCallerGraphs = remote && !allowUnsafeGraphs;
  if (backupKey && (apiKey || !payment)) throw new TypeError("NanoGPT backup requires x402 as the primary funding method");
  if (backupKey) apiKey = null; // Keep the executor from loading a primary key from its own environment.
  // Over HTTP, media URLs a caller passed are fetched from public addresses only (callerMediaFetch;
  // callerMediaOptions is for tests, which inject its DNS lookup and request).
  const scopedFetch = hostedRunFetch(remote ? callerMediaFetch(globalThis.fetch, callerMediaOptions) : undefined);
  const runtimeFetch = backupKey ? nanoGptBackupFetch({ baseUrl, key: backupKey, authorize: authorizeBackup, fetch: scopedFetch }) : scopedFetch;
  // A saved tool's run may be paid for: a failed step costs what the provider says it billed.
  const savedFetch = workflowFetch(baseUrl, guardBilledErrors(runtimeFetch));
  // Wallet mode (payment callback, no key) changes only where money comes from.
  const spendSource = apiKey || !payment ? "your API key's balance" : "your x402 Nano wallet";
  const local = !remote && !hosted && !publicBase;
  // Observed costs inform quotes and descriptions. A missing sidecar must not block startup.
  const costsPath = join(outDir, "costs.json");
  const providerKey = costProviderKey(baseUrl);
  const costs = Object.create(null);
  let storedCosts;
  let costWriteTail = Promise.resolve();
  let queuedCostWrite;
  const pendingCosts = new Map();
  try {
    storedCosts = await readCostSidecar(costsPath);
  } catch { /* unavailable → no cost segments yet */ }
  const tools = [];
  const failures = [];
  // Seed the reserved run_noodle name so a file that sanitizes to it gets suffixed, not shadowed.
  // Shared across every dir, so the first-scanned occurrence of a name wins it.
  // Reserve the retired name so no graph can take over its outstanding checkout IDs.
  const usedNames = new Map([[RUN_NOODLE_NAME, 1], [PRICE_NOODLE_NAME, 1], [NOODLE_GUIDE_NAME, 1], ["subnano_comment", 1], [SFW_TOOL, 1]]);

  // Preserve existing tool names even if a new download in an earlier
  // directory would otherwise take the name of a JSON workflow.
  const existing = [], downloads = [];
  for (const dir of dirs) {
    try {
      const { json, noodle } = await graphFiles(dir);
      existing.push({ dir, files: json });
      downloads.push({ dir, files: noodle, flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
    } catch (e) {
      // An unreadable dir is a hard startup error, naming the specific one — a typo
      // in a merged list must not silently degrade to "some of your graphs loaded".
      throw new Error(`cannot read --graphs directory ${dir}: ${e.message}`);
    }
  }
  for (const { dir, files, flag } of existing.concat(downloads)) {
    for (const file of files) {
      const path = join(dir, file);
      let wf, x402 = null, text;
      try {
        text = await readFile(path, { encoding: "utf8", flag });
        wf = Workflow.fromJSON(text, { apiKey, payment, baseUrl, quiet: true, fetch: savedFetch });
        const issue = !local && savedSettingRefusal(wf.graph);
        if (issue) throw new ParamsError(issue.message);
        // The library normalizes graphs and drops unknown keys — the hand-added
        // "x402" block (per-graph price / author payout address) rides the raw file.
        const parsed = JSON.parse(text);
        if (parsed && parsed.x402 && typeof parsed.x402 === "object") x402 = parsed.x402;
      } catch (e) {
        failures.push({ file, dir, reason: e.message });
        continue;
      }
      if (wf.warnings.length) {
        // unknown node types: the graph loads but run() would always refuse
        failures.push({ file, dir, reason: wf.warnings.join("; ") });
        continue;
      }
      const blockedGame = !local && remoteGameRefusal(wf.graph);
      if (blockedGame) {
        failures.push({ file, dir, reason: blockedGame.message });
        continue;
      }
      const stem = sanitizeName(file);
      let name = stem, count = usedNames.get(stem) || 1;
      while (usedNames.has(name)) name = `${stem}-${++count}`;
      usedNames.set(stem, count);
      if (name !== stem) usedNames.set(name, 1);
      if (name === HUMANIZE_TOOL) x402 = humanizeColdPin(wf.graph, x402, log);
      // The special humanize runner can use different models from the saved graph.
      const humanize = name === HUMANIZE_TOOL ? humanizeWriterRecord(wf.graph, humanizeFallbacks === null ? HUMANIZE_FALLBACKS : humanizeFallbacks) : null;
      const costKey = workflowCostKey(wf.graph, humanize, providerKey);
      const observed = storedCosts?.[costKey];
      if (Number.isFinite(observed?.usd)) costs[name] = observed;
      tools.push({
        name,
        costKey,
        file,
        dir,
        wf,
        x402,
        rawText: text,               // exact served bytes — /graph/<name>.json and the editor link both come from these
        editorUrl: editorShareUrl(text),
        // Description pieces as data — the landing page lays them out as a card
        // instead of re-parsing the one-line description.
        card: { intent: graphIntent(wf.graph), steps: chainSteps(wf.graph), sample: savedSample(wf) },
        description: buildDescription(wf, spendSource, { cost: renderCost(costs[name]), name, local: !remote }),
        inputSchema: buildInputSchema(wf, undefined, { remote, hosted: !local }),
        // humanize-comment: input caps + writer record + exact ranked texts (src/humanize.mjs)
        humanize,
        // Quoted per request from length and maxChars. The gate reads quoteDeposit.
        pricedPerRequest: name === HUMANIZE_TOOL,
      });
    }
  }

  for (const t of tools) if (t.humanize) {
    for (const [k, cap] of Object.entries(HUMANIZE_INPUT_CAPS)) {
      const p = t.inputSchema.properties[k];
      if (!p) continue;
      if (k === "Guidance") {
        // The one-thread prefix may lead the string and is not counted, so the
        // schema maxLength has room for it. checkHumanizeInputs enforces the counted cap.
        p.maxLength = cap + [...ONE_THREAD_PREFIX].length;
        p.description = `${p.description ? p.description + "; " : ""}at most ${cap} characters; a leading one-thread prefix ("${ONE_THREAD_PREFIX.trim()}") is not counted`;
      } else {
        p.maxLength = cap;
        p.description = `${p.description ? p.description + "; " : ""}at most ${cap} characters`;
      }
    }
    Object.assign(t.inputSchema.properties, humanizeExtraProperties());
  }
  if (tools.length) {
    const tool = createSfwTool({ spendSource, hosted, remote, providerKey });
    const observed = storedCosts?.[tool.costKey];
    if (Number.isFinite(observed?.usd)) costs[tool.name] = observed;
    tool.description = withObservedCost(tool.description, costs[tool.name]);
    tools.push(tool);
  }
  const byName = new Map(tools.map((t) => [t.name, t]));

  // Legacy saved-tool checkouts do not go through the custom workflow sale.
  // A maker can call a repair model several times. A voice sample changes
  // the payload and may need a temporary link. Check the actual inputs.
  async function priceSavedInputs(tool, inputs, fresh = false) {
    if (tool.humanize) throw new ParamsError("The specialized writing tool cannot run Patchling steps.");
    const graph = tool.wf.graph;
    const check = checkGraphSafety(graph, { inputs });
    if (check.refusals.length) throw new ParamsError(check.refusals[0].message);
    const endpoint = hostedEndpointProblems(graph, { baseUrl });
    if (endpoint.length) throw new ParamsError(endpoint[0].message);
    const priced = await priceSavedWorkflow(graph, {
      inputs, baseUrl, fetch: runtimeFetch, log, catalogTimeoutMs, ...(fresh && { catalogMaxAgeMs: 0 }),
    });
    const refusals = refusalsForQuote(priced.pricing);
    refusals.push(...stagingRefusals(graph, priced.catalogs, publicBase, inputs));
    if (refusals.length) throw new ParamsError(refusals[0].message);
    return priced;
  }
  const byCostKey = Map.groupBy(tools, tool => tool.costKey);

  function refreshCostDescriptions(changedTools) {
    let changed = false;
    for (const tool of changedTools) {
      const rec = costs[tool.name];
      const description = tool.wf
        ? buildDescription(tool.wf, spendSource, { cost: renderCost(rec), name: tool.name, local: !remote })
        : withObservedCost(tool.description, rec);
      if (description !== tool.description) {
        tool.description = description;
        changed = true;
      }
    }
    if (changed) {
      try { registry.onToolsChanged?.(); }
      catch { /* notification listeners must not fail a completed run */ }
    }
  }

  function applyCostSnapshot(records) {
    const changedTools = [];
    for (const [key, aliases] of byCostKey) {
      const current = costs[aliases[0].name];
      // A local observation or another read can finish while this snapshot is in flight.
      const available = mergeCostRecords(current, records[key]);
      const merged = mergeCostRecords(available, pendingCosts.get(key));
      if (merged === current) continue;
      const changed = renderCost(current) !== renderCost(merged);
      for (const tool of aliases) {
        costs[tool.name] = merged;
        if (changed) changedTools.push(tool);
      }
    }
    refreshCostDescriptions(changedTools);
  }

  async function refreshCosts() {
    // Atomic rename lets readers see a committed snapshot without taking the writer lock.
    let records;
    try { records = await readCostSidecar(costsPath); }
    catch { return; } // The current observations still serve if the sidecar is unavailable.
    applyCostSnapshot(records);
  }

  function queueCostWrite() {
    if (queuedCostWrite) return queuedCostWrite;
    // At most one active write and one queued batch share the per-process tail.
    queuedCostWrite = costWriteTail.then(async () => {
      queuedCostWrite = null;
      const observations = new Map(pendingCosts);
      const stored = await commitCostObservations(costsPath, observations);
      for (const [key, record] of observations) {
        if (pendingCosts.get(key) === record) pendingCosts.delete(key);
      }
      applyCostSnapshot(stored);
    }).catch(error => {
      try { log(`cannot write ${costsPath}: ${error.message}`); }
      catch { /* logging must not wedge the writer */ }
    });
    costWriteTail = queuedCostWrite;
    return queuedCostWrite;
  }

  /** Record a run's observed cost + duration and refresh the tool's description. Best-effort — never throws. */
  async function recordCost(tool, result, ms) {
    const hasProviderCost = Number.isFinite(result.providerUsd);
    const observedUsd = hasProviderCost ? result.providerUsd : result.costUsd;
    const observedExact = hasProviderCost ? result.providerExact !== false : result.costExact !== false;
    if (!Number.isFinite(observedUsd)) return;
    const atMs = performance.timeOrigin + performance.now();
    const rec = { usd: observedUsd, at: new Date(atMs).toISOString(), atMs };
    if (Number.isFinite(ms)) rec.ms = Math.round(ms); // the tool's typical runtime — ETA copy reads this
    if (!observedExact) rec.exact = false; // renders "$X+"
    const { costKey } = tool;
    const aliases = byCostKey.get(costKey);
    const merged = mergeCostRecords(costs[tool.name], rec);
    for (const alias of aliases) costs[alias.name] = merged;
    pendingCosts.set(costKey, mergeCostRecords(pendingCosts.get(costKey), rec));
    const saved = queueCostWrite();
    // Publish the matching description before yielding to another observation.
    refreshCostDescriptions(aliases);
    await saved;
  }

  const registry = {
    tools,
    failures,
    /** Primary media origin, shared by all payment listeners. */
    publicBase,
    /** Live last-observed-cost records by tool name — the --charge gate reads these to sanity-check deposits. */
    costs,
    refreshCosts,
    /** Up-front per-run cost forecasts by tool name (attachEstimates fills this) — the gate quotes off it before a tool has ever run. */
    estimates: {},
    /** Public catalogs, filled by attachCatalogs. Humanize quotes read prices from here. */
    catalogs: {},
    /** Set by the host to hear about description changes (→ notifications/tools/list_changed). */
    onToolsChanged: null,

    listTools() {
      // run_noodle (and its free design helpers price_noodle and noodle_guide)
      // are always available, alongside one tool per saved graph.
      // pricedPerRequest / depositNote let the charge gate describe a deposit
      // that is quoted per call instead of a single pinned dollar figure.
      return [
        ...tools.map((t) => ({
          name: t.name,
          // Every saved-workflow tool executes its graph when called.
          // sfw_check's name titles poorly, so it
          // gets its intent as the title instead.
          title: t.name === SFW_TOOL ? "Check if media is safe for work" : toolTitle(t.name),
          annotations: EXECUTE_ANNOTATIONS,
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t.pricedPerRequest ? { pricedPerRequest: true, depositNote: t.depositNote } : {}),
        })),
        runNoodleTool(spendSource, { remote, checked: checkCallerGraphs, local }),
        priceNoodleTool({ remote, local }),
        noodleGuideTool(),
      ];
    },

    /**
     * Per-request deposit in USD, or null when this tool quotes the usual way.
     * Built-ins expose quote(). humanize-comment prices its own length and
     * maxChars. A missing model price returns null so the gate keeps the
     * pinned ceiling. A throw falls through the same way.
     */
    quoteDeposit(name, args) {
      const tool = byName.get(name);
      if (!tool) return null;
      if (typeof tool.quote === "function") {
        return tool.quote(args, { catalogs: registry.catalogs, humanize: byName.get(HUMANIZE_TOOL) });
      }
      if (!tool.pricedPerRequest || !tool.wf) return null;
      return humanizeQuoteOrCeiling(tool, args, humanizePriceTable(registry.catalogs));
    },

    /**
     * Everything callTool checks before any money moves: tool exists, argument
     * shapes are right, required inputs present, local media readable. The
     * --charge gate runs this at quote time so a call that could never run is
     * rejected before the caller is ever asked to pay. run_noodle is excluded
     * (its validation is inseparable from decoding the link).
     */
    async prepareCall(params, { asHosted = false } = {}) {
      if (params == null || typeof params !== "object" || Array.isArray(params)) {
        throw new ParamsError("tools/call expects a params object with { name, arguments }");
      }
      const tool = byName.get(params.name);
      if (!tool) {
        // run_noodle is callable on a free server, so it belongs in this list.
        // The paid gate never reaches here for an unknown name: it answers from
        // its own tools/list, which has already withdrawn run_noodle.
        const available = [...tools.map((t) => t.name), RUN_NOODLE_NAME, PRICE_NOODLE_NAME, NOODLE_GUIDE_NAME].join(", ");
        throw new ParamsError(`unknown tool "${params.name}" — available: ${available}`);
      }
      const args = params.arguments == null ? {} : params.arguments;
      if (typeof args !== "object" || Array.isArray(args)) {
        throw new ParamsError("tools/call arguments must be an object");
      }
      if (tool.builtin) {
        await tool.prepare(args, { humanize: byName.get(HUMANIZE_TOOL), catalogs: registry.catalogs });
        return { tool, inputs: null };
      }
      if (tool.humanize) checkHumanizeInputs(args);
      const graph = tool.wf.graph, given = tool.humanize ? humanizeGraphArgs(args) : args;
      // A hosted voice sample follows the same typed upload and staging rules
      // as a custom graph, including when a saved tool takes a public link.
      const checkedUploads = (checkCallerGraphs || asHosted || hosted) && hasSpeechSample(graph);
      if (checkedUploads) assertGraphSafe(graph, { inputs: given });
      const inputs = await resolveInputs(tool.wf, given, `tool "${tool.name}"`, {
        remote: remote || asHosted, hosted: !local, checkedUploads,
      });
      if (!local || asHosted) {
        // Saved tools without a recording keep their regular deposit. Reject
        // a missing mandatory reference before an ordinary quote can open.
        if (!hasSpeechSample(graph)) {
          const problems = speechRefusals(graph, registry.catalogs, inputs);
          if (problems.length) throw new ParamsError(problems[0].message);
        }
        await assertMakerHost(graph, { catalog: registry.catalogs, inputs });
      }
      return { tool, inputs };
    },

    /** A per-call quote for a saved workflow on the direct payment rails. */
    async priceSavedCall(params) {
      if (!savedNeedsQuote(byName.get(params?.name))) return null;
      const { tool, inputs } = await registry.prepareCall(params, { asHosted: true });
      return priceSavedInputs(tool, inputs);
    },

    /**
     * run_noodle's checks with this server's NanoGPT settings, without running
     * (see prepareRunNoodle). The NEAR gate calls it at quote time.
     * On an HTTP listener the stranger checks come last, so no caller option
     * (allowShortLinks included) can switch them off.
     */
    prepareRunNoodle(args, opts = {}) {
      return prepareRunNoodle(args, { apiKey, payment, baseUrl, log, catalogTimeoutMs,
        ...((backupKey || remote) && { executionFetch: runtimeFetch }), ...opts, hosted: !local || !!opts.hosted,
        hostedTransport, publicBase, checkGraph: checkCallerGraphs, ...(remote && { remote: true }) });
    },

    /**
     * tools/call handler. Throws ParamsError for malformed params; other errors mean the run failed.
     *
     * When the engine ran and the call then failed (the engine threw, the hosted
     * deadline struck, or writing the outputs failed after it returned, here or in
     * an enclosing scope this call's result was deferred to), the error also
     * carries, as non-enumerable properties a caller that ignores them never sees:
     *   - `runResult`: the engine's run record (every node's status, output, cost);
     *   - `salvage({ deliver, unpaid })`: writes the run's finished outputs
     *     (emitPartial) and resolves to `{ content, delivered, failed, files }`. It
     *     reads with the run's own fetch and this call's caller-media rule, never
     *     sends a request, and takes the deadline of the scope it is called in (a
     *     paid rail calls it in a fresh withHostedRun). Each call writes its own
     *     copies, so one that failed (a scope that had closed) can be tried again.
     *     `unpaid: true` (a run nobody paid for) reads no address a second time:
     *     only what the run's model steps produced, never the caller's own media
     *     nor an output this call already failed to read (emitPartial `unpaid`).
     * The failure itself is unchanged: the same error, and this call's own outputs
     * are still discarded before it is thrown. Only salvage's files stay, for the
     * --out-ttl sweep. A failure before the engine ran carries neither.
     */
    async callTool(params, ctx = null) {
      // Only the server can select this path. Never take the flag from a tool's arguments.
      const freeMedia = ctx?.freeMedia === true;
      if (freeMedia && params?.name !== RUN_NOODLE_NAME) throw new ParamsError("Only run_noodle can run a caller-supplied workflow for free.");
      let progress, runResult;
      // What ran (runWorkflow): the Workflow, the one emitResult names the sinks from, and the artifact prefix.
      let ran = null;
      const artifacts = [];
      // Over HTTP, the media URLs this call's caller passes (resolveInputs); salvage reads under the same rule.
      const mediaUrls = new Map();
      // The nodes whose media output emitResult could not read or save: an unpaid salvage does not try them again.
      const failedReads = new Set();
      const discardResult = async error => {
        await Promise.allSettled(artifacts.map(async path => {
          try { await unlink(path); }
          catch (e) { if (e.code !== "ENOENT") log(`cannot discard output ${basename(path)}: ${e.message}`); }
        }));
        progress?.finish(runResult, error);
      };
      const salvageFor = (result, { wf, sinks, prefix }, notices) => (opts) => {
        const write = () => emitPartial(sinks, wf, result, prefix, outDir, { publicBase, notices, deliver: opts?.deliver ?? "sinks", log,
          ...(opts?.unpaid === true && { unpaid: { failedReads, callerMedia: remote ? mediaUrls : null } }) });
        return remote ? callerMediaUrls.run(mediaUrls, write) : write();
      };
      // The first call to reach an error describes it: a nested call never replaces what an inner one attached.
      // Never throws, so the failure a caller sees is the one it saw before.
      const attachSalvage = error => {
        if (!runResult || !ran || error === null || typeof error !== "object") return;
        try {
          if (!Object.isExtensible(error) || Object.hasOwn(error, "salvage") || Object.hasOwn(error, "runResult")) return;
          Object.defineProperties(error, {
            runResult: { value: runResult, enumerable: false, writable: true, configurable: true },
            salvage: { value: salvageFor(runResult, ran, [...(progress?.notices || []), ...leftOutNotices(ran.sinks, runResult, { failed: false })]), enumerable: false, writable: true, configurable: true },
          });
        } catch { /* an error object that refuses new properties is thrown as it is */ }
      };
      const runWorkflow = async (wf, inputs, { sinks = wf, prefix, spend = ctx?.spend ?? null, savedLimits = null }) => {
        ran = { wf, sinks, prefix };
        try {
          // A negative or non-finite per-call price cannot lower the total that settles a paid run.
          // An exact-1 sale paid through an API key also passes its spend meter (ctx.spend).
          // A local client's cancel (src/server.mjs) arrives as ctx.signal: the running step stops and the rest never run.
          // Only a local server honours it: over HTTP a run may already be paid for, and a paid run finishes.
          const options = hostedRunOptions({ onProgress: progress.onProgress,
            ...(!remote && ctx?.signal instanceof AbortSignal && { signal: ctx.signal }) });
          const guarded = !local || freeMedia || !!ctx?.pricedRequests || ctx?.savedPatchlingMaxUsd != null;
          const checkedHosted = savedLimits !== null || (params.name === RUN_NOODLE_NAME && (freeMedia || checkCallerGraphs));
          const pricedRequests = savedLimits ?? (!freeMedia && Array.isArray(ctx?.pricedRequests) ? ctx.pricedRequests : null);
          const run = opts => guardCostReports(wf, { spend, singleSpeech: guarded, checkedHosted, pricedRequests }).run(inputs, opts);
          runResult = await (guarded ? withMakerSlot(wf.graph, run, options) : run(options));
          return runResult;
        } catch (error) {
          runResult = error?.result;
          if (!apiKey && !payment) explainMissingKey(error, { remote });
          throw describeRunFailure(error);
        }
      };
      const execute = async ({ openStaging, resolveMedia }) => {
        if (params != null && typeof params === "object" && !Array.isArray(params)) {
          if (params.name === RUN_NOODLE_NAME) {
            // A paid run (the NEAR gate passes the limits its quote priced) holds each provider
            // request to them as it is sent, whichever way the run is funded (guardPricedRequests),
            // and the engine trims a generated tts or music prompt to the characters priced.
            // The guard wraps the fetch this registry runs with otherwise: over HTTP that is
            // runtimeFetch, which fetches a caller's media URLs from public addresses only.
            // An exact-1 sale also has it count the provider requests that left (ctx.requestsSent).
            const limits = !freeMedia && Array.isArray(ctx?.pricedRequests) ? ctx.pricedRequests : null;
            // A free listener's sale core hands over the graph it bound (ctx.boundRun; see prepareRunNoodle).
            const { wf, inputs, recovered } = freeMedia ? await prepareFreeMediaRun(params.arguments, ctx.legacyMedia === true, { baseUrl, hostedTransport })
              : await registry.prepareRunNoodle(params.arguments, { allowShortLinks: true, executing: true, openStaging,
                ...(ctx?.boundRun === true && { boundRun: true }),
                ...(limits && { executionFetch: guardPricedRequests(backupKey || remote ? runtimeFetch : hostedRunFetch(), limits, { sent: ctx?.requestsSent ?? null, resolveMedia }) }) });
            if (limits) wf.catalog = withPricedPromptCaps(wf.catalog, limits);
            progress = runNotices(wf, ctx);
            // Only a server that repairs damaged links (stdio) runs one; it says so, as its price_noodle does.
            if (recovered) progress.notices.push(REPAIRED_LINK_NOTICE);
            const result = await runWorkflow(wf, inputs, { prefix: RUN_NOODLE_NAME });
            const output = await emitResult(wf, result, RUN_NOODLE_NAME, outDir, { artifacts, publicBase, notices: progress.notices,
              exactCost: ctx?.exactCost === true, failedReads });
            // An exact-1 sale meters the run step by step (src/sale/meter.mjs): it asks for the
            // engine's run record, kept out of the answer itself.
            if (ctx?.keepRunResult && output && typeof output === "object") Object.defineProperty(output, "runResult", { value: result, enumerable: false });
            return output;
          }
          if (params.name === PRICE_NOODLE_NAME) {
            return priceNoodle(remote ? params : withSavedGraph(params, byName), { baseUrl, publicBase, log, catalogTimeoutMs, remote, hosted: !local, checked: checkCallerGraphs });
          }
          if (params.name === NOODLE_GUIDE_NAME) return noodleGuide(params.arguments, { baseUrl, log, catalogTimeoutMs });
        }
        const { tool, inputs } = await registry.prepareCall(params, { asHosted: ctx?.savedPatchlingMaxUsd != null });
        if (tool.builtin) {
          // A built-in (sfw_check) calls NanoGPT itself: with no key and no wallet its request
          // would leave unauthenticated and come back as a provider error.
          if (!apiKey && !payment) throw explainMissingKey(new NanoodleError("no API key — pass { apiKey }"), { remote });
          const t0 = Date.now();
          const result = await tool.run(params.arguments || {}, {
            apiKey, payment, baseUrl, registry, hosted, remote, fetch: runtimeFetch,
            humanize: byName.get(HUMANIZE_TOOL),
            catalogs: registry.catalogs,
          });
          await recordCost(tool, result, Date.now() - t0);
          return result;
        }

        // Everything past this point is a run failure, not a protocol error → isError content.
        const t0 = Date.now();
        progress = runNotices(tool.wf, ctx);
        const { notices } = progress;
        // humanize-comment: a per-run Workflow whose fetch adds the writer fallback,
        // dash fix and near-copy re-ask (src/humanize.mjs); everything else is unchanged.
        let runWf = tool.wf, runInputs = inputs, hf = null, savedSpend, savedLimits;
        if (savedNeedsQuote(tool) && (hosted || ctx?.savedPatchlingMaxUsd != null || ctx?.fundedMaxUsd != null)) {
          const deposit = ctx?.savedPatchlingMaxUsd == null ? null : parseUsdNano(ctx.savedPatchlingMaxUsd);
          const funding = ctx?.fundedMaxUsd == null ? null : parseUsdNano(ctx.fundedMaxUsd);
          const { pricing, catalogs } = await priceSavedInputs(tool, inputs, true);
          // Use the same rounded lines as the quote. Re-rounding the float
          // total can reject a deposit that covers the exact price.
          const { estimateNano } = saleEstimate(pricedLines(pricing));
          if ((deposit == null && funding == null) || estimateNano <= 0n
            || (deposit != null && capNanoOf(estimateNano) > deposit)
            || (funding != null && estimateNano > funding)) {
            throw new FundingError("QUOTE_BUDGET_EXCEEDED", "The current model estimate exceeds this quote's budget. No model work started.");
          }
          if (apiKey && !ctx?.spend) savedSpend = createSpendMeter(estimateNano);
          savedLimits = pricing.requestLimits;
          const catalog = withPricedPromptCaps(catalogs, savedLimits);
          const executionFetch = guardPricedRequests(runtimeFetch, savedLimits, { sent: ctx?.requestsSent ?? null, resolveMedia });
          ({ wf: runWf, inputs: runInputs } = await checkedRun(pricing.boundGraph, inputs, {
            label: `tool "${tool.name}"`, client: { apiKey: apiKey ?? null, payment, baseUrl, quiet: true },
            catalog, executionFetch, hostedTransport, openStaging,
          }));
        } else if (checkCallerGraphs && hasSpeechSample(tool.wf.graph)) {
          // A direct named call on a listener without a payment rail still
          // needs upload validation, endpoint consent and temporary links.
          ({ wf: runWf, inputs: runInputs } = await registry.prepareRunNoodle(
            { graph: tool.wf.graph, inputs }, { executing: true, openStaging, allowShortLinks: false }));
        } else if (ctx?.fundedMaxUsd && !tool.humanize) {
          const { pricing, catalogs: fresh } = await priceSavedWorkflow(tool.wf.graph, {
            inputs, baseUrl, fetch: runtimeFetch, log, catalogTimeoutMs, catalogMaxAgeMs: 0,
          });
          if (pricing.refusals.length || pricing.unpriced.some(node => node.catalogMissing)) {
            throw new FundingError("QUOTE_CATALOG_UNAVAILABLE", "The current model catalogs could not verify this quote's budget. No model work started.");
          }
          // Preserve prior binding for operator-priced nodes that the public
          // catalogs cannot price. Their actual invoices still need wallet approval.
          const catalog = { ...tool.wf.catalog, ...registry.catalogs, ...fresh };
          const graph = pricing.unpriced.length ? bindPaidGraph(tool.wf.graph, catalog).graph : pricing.boundGraph;
          // This rail quotes a saved tool off the catalog forecast with no inputs (attachEstimates),
          // so the budget is checked against that forecast at today's prices, for the graph this
          // run sends (an llm with no maxTokens is sent 2,000) and with this call's inputs carried
          // along the wires: a run that would cost more than the deposit holds is refused here,
          // before any model work, instead of failing part way at a provider invoice.
          // priceGraph's estimate is a worst-case bound (every caller byte a token, an unlisted
          // size at the dearest listed), and comparing it with a deposit quoted from the forecast
          // would refuse honest calls after they paid. The run budget still holds every provider
          // invoice to the quote.
          const forecast = forecastGraphCost(graph, { ...registry.catalogs, ...fresh }, { inputs });
          if (!Number.isFinite(pricing.estimatedCostUsd) || !Number.isFinite(forecast.usd)
            || parseUsdNano(forecast.usd, { roundUp: true }) > parseUsdNano(ctx.fundedMaxUsd)) {
            throw new FundingError("QUOTE_BUDGET_EXCEEDED", "The current model estimate exceeds this quote's budget. No model work started.");
          }
          runWf = new Workflow(graph, { apiKey: apiKey ?? null, payment, baseUrl, quiet: true, catalog, fetch: savedFetch });
        }
        if (tool.humanize) {
          const args = params.arguments || {};
          const opts = humanizeCallOpts(args);
          const { cleanDraft, writerDraft, spans } = collectSpans(opts.draft, opts.keep);
          if (cleanDraft !== opts.draft) {
            const dk = Object.keys(inputs).find((k) => k.trim().toLowerCase() === "draft");
            if (dk) inputs[dk] = cleanDraft;
          }
          // Hosted payments cap provider spend at the quote, and the gate refunds the difference.
          // A direct wallet pays each invoice. Direct-wallet spending has no cap and is not refunded.
          const prices = humanizePriceTable(registry.catalogs);
          // Reserve explicit caps for the whole run, including the decider hold.
          const writerOutTokens = Number(params.maxTokens) > 0 ? Math.floor(Number(params.maxTokens)) : 0;
          const judgeOutTokens = Number(params.judgeMaxTokens) > 0 ? Math.floor(Number(params.judgeMaxTokens)) : 0;
          const quoted = humanizeDepositUsd(tool.wf.graph, args, {
            prices,
            ...(writerOutTokens > 0 ? { writerOutTokens } : {}),
            ...(judgeOutTokens > 0 ? { judgeOutTokens } : {}),
          });
          // Estimated decider headroom for admission checks: until the decider
          // starts, a writer step is admitted only if it fits with this estimate
          // still counted. It is an estimate, not money set aside.
          const deciderReserveUsd = quoted != null ? (humanizeDeciderReserveUsd(tool.wf.graph, args, {
            prices,
            ...(writerOutTokens > 0 ? { writerOutTokens } : {}),
            ...(judgeOutTokens > 0 ? { judgeOutTokens } : {}),
          }) ?? 0) : 0;
          // keyless x402: the wrapper settles writer invoices itself with the same callback (see humanize.mjs)
          hf = humanizeFetch({
            fetch: runtimeFetch,
            record: tool.humanize,
            hosted,
            xnoUsd: knownUsd(ctx?.xnoUsd),
            draft: cleanDraft,
            writerDraft: spans.length ? writerDraft : null,
            spans,
            ending: opts.ending,
            maxChars: opts.maxChars,
            guidance: opts.guidance,
            title: opts.title === true,
            payment: apiKey ? null : payment,
            baseUrl: baseUrl || NANOGPT_API_ORIGIN,
            // An unpriceable request falls back to the worst-case ceiling, never a stale pin.
            budgetUsd: hosted ? (quoted ?? humanizeQuoteOrCeiling(tool, null, prices)) : null,
            deciderReserveUsd: hosted ? deciderReserveUsd : 0,
            prices,
            // Use the standard caps when the caller leaves these unset.
            ...(Number(params.maxTokens) > 0 ? { writerTokenCap: Math.floor(Number(params.maxTokens)) } : {}),
            ...(Number(params.judgeMaxTokens) > 0 ? { judgeTokenCap: Math.floor(Number(params.judgeMaxTokens)) } : {}),
          });
          // a writer payment that settles after its writer stopped waiting: the operator log keeps it
          hf.state.onLate = (c) => log(`humanize-comment: late x402 settlement for writer ${c.letter} (${c.kind}), invoice ${c.paymentId}, $${c.amountUsd}; result not used`);
          runWf = Workflow.fromJSON(tool.rawText, { apiKey, payment, baseUrl, quiet: true, catalog: tool.wf.catalog, fetch: workflowFetch(baseUrl, hf.fetch) });
        }
        const result = await runWorkflow(runWf, runInputs, { sinks: tool.wf, prefix: tool.name, spend: savedSpend, savedLimits });
        if (tool.humanize) {
          notices.push(...humanizeRunNotes(hf.state));
          const note = rebuildHumanizeResult(runWf, result, tool.humanize, hf.state.answered, hf.state);
          if (note) notices.push(note);
          const fb = await applyHumanizeFallback(runWf, result, tool.humanize, hf.state);
          if (fb?.error) throw Object.assign(new Error(fb.error), { code: fb.code });
          if (fb && fb.note) notices.push(fb.note);
          // attempts whose answer never reached the engine (failed fallbacks, paid-but-failed calls,
          // timed-out re-asks) are still billed: put them in the total that feeds refund and payout math
          if (hf.state.unreportedUsd > 0) result.costUsd = (knownUsd(result.costUsd) ?? 0) + hf.state.unreportedUsd;
          if (hf.state.reviewUsd > 0) result.costUsd = (knownUsd(result.costUsd) ?? 0) + hf.state.reviewUsd;
          if (hf.state.costUnknown) result.costExact = false;
          // The executor starts its lower bound at zero even when no charge is known.
          if (result.costExact === false && result.costUsd === 0) result.costUsd = null;
        }
        await recordCost(tool, result, Date.now() - t0); // run_noodle never reaches here — its costs aren't tracked
        const output = await emitResult(tool.wf, result, tool.name, outDir, { artifacts, publicBase, notices, failedReads });
        // A deposit sale paid from the operator's wallet reads the run's invoices with it (src/sale/tool-failure.mjs invoicedCost).
        if (ctx?.keepRunResult) Object.defineProperty(output, "runResult", { value: result, enumerable: false });
        return output;
      };
      try {
        // Over HTTP, the media URLs this call's caller passes are collected here (resolveInputs).
        const invoke = () => withHostedMedia({ publicBase, hostedTransport }, execute);
        const call = remote ? () => callerMediaUrls.run(mediaUrls, invoke) : invoke;
        const timeout = executionLimit ?? (freeMedia ? hostedRunTimeout(runTimeoutMs ?? undefined) : null);
        const output = await (timeout === null ? call() : withHostedRun(call, timeout));
        if (progress) {
          const finish = () => progress.finish(runResult);
          // An enclosing scope that fails later rolls this result back: its error gets the salvage too.
          if (!deferHostedResult(finish, error => { attachSalvage(error); return discardResult(error); })) finish();
        }
        return output;
      } catch (error) {
        attachSalvage(error);
        await discardResult(error);
        throw error;
      }
    },
  };
  return registry;
}
