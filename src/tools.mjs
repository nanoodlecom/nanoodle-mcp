/**
 * Graph directories → MCP tool registry.
 *
 * Each readable noodle-graph.json across the directories becomes one tool:
 *   - name        = filename minus .json, sanitized to [a-z0-9_-]
 *   - description = comment intent + node chain + output contract + last observed cost
 *                   ("Draft a tagline. text:Idea -> llm; returns text. Runs on NanoGPT …")
 *   - inputSchema = JSON Schema built from the workflow's derived inputs
 *   - call(args)  = wf.run(...) with media args resolved from file paths / URLs
 *
 * All heavy lifting (graph parsing, input derivation, execution, NanoGPT transport)
 * is the `nanoodle` library's; this file only adapts it to the MCP tool shape.
 */
import { NANOGPT_API_ORIGIN, NANOGPT_ALTERNATE_ORIGIN } from "./nanogpt-origin.mjs";
import { readdir, readFile, mkdir, open, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { workflowExample } from "./workflow-examples.mjs";
import { HUMANIZE_TOOL, HUMANIZE_FALLBACKS, HUMANIZE_INPUT_CAPS, ONE_THREAD_PREFIX, humanizeWriterRecord, checkHumanizeInputs, rebuildHumanizeResult, humanizeFetch, humanizeRunNotes, humanizeExtraProperties, humanizeGraphArgs, humanizeCallOpts, collectSpans, applyHumanizeFallback } from "./humanize.mjs";
import { humanizeCeilingDepositUsd, humanizeDeciderReserveUsd, humanizeDepositUsd, humanizePriceTable } from "./humanize-deposit.mjs";
import { knownUsd, parseUsdNano } from "./usd.mjs";
import { FundingError } from "./run-funding.mjs";
import { withHostedRun, deferHostedResult, hostedRunTimeout, hostedRunOptions, hostedRunFetch } from "./hosted-run.mjs";
import { nanoGptBackupFetch } from "./nanogpt-backup.mjs";
import { commitCostObservations, costProviderKey, mergeCostRecords, readCostSidecar, workflowCostKey } from "./cost-sidecar.mjs";
import { createWorkflowProgress } from "./workflow-progress.mjs";
import { keyedInputs, matchInputs } from "./workflow-inputs.mjs";
import { SFW_TOOL, createSfwTool, refreshBuiltinDeposits } from "./subnano.mjs";
import { Workflow, MediaRef, mediaFromFile, estimateGraphCost, graphModelKinds } from "nanoodle";
import { readGraphArgs, checkGraphSafety, priceGraph, bindPaidGraph, refusalsForQuote, pricingVocabulary, authoringGuide, GUIDE_NODE_MODEL_KIND, GraphRefusedError, DEFAULT_LIMITS } from "./custom-workflow.mjs";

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

async function readCatalog(base, kind, fetch, timeoutMs) {
  const fallback = base === NANOGPT_API_ORIGIN && timeoutMs >= 2;
  const started = performance.now();
  const read = async (origin, limit) => {
    const response = await fetch(origin + CATALOG_PATH[kind], {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(limit),
    });
    if (!response.ok) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return (await response.json()).data;
  };
  try {
    return await read(base, fallback ? Math.floor(timeoutMs / 2) : timeoutMs);
  } catch (error) {
    const remaining = Math.floor(timeoutMs - (performance.now() - started));
    if (!fallback || remaining < 1
        || !(error.name === "TimeoutError" || error instanceof TypeError || error.status === 408 || error.status >= 500)) throw error;
    return read(NANOGPT_ALTERNATE_ORIGIN, remaining);
  }
}

/**
 * Fetch the raw public catalog array for each pricing `kind`, keyed for the
 * library's opt-in `catalog` option AND for estimateGraphCost — same shape,
 * one fetch serves both.
 *
 * Best-effort by design: a kind that won't load is simply absent from the
 * result, and both the estimator and every library catalog gate are permissive
 * about a missing/absent model, so the run behaves exactly as it does today.
 * Bounded, too: each fetch is abandoned after `timeoutMs`, and a failure is
 * remembered for CATALOG_FAIL_TTL_MS so an outage costs one round trip a minute
 * rather than one per call.
 * `maxAgeMs: 0` forces a refetch (the hourly estimate refresh) and bypasses the
 * failure marker; anything else serves a cached array younger than that, so a
 * per-call path (run_noodle) doesn't pay a round trip on every run.
 * `requireFresh` uses a five-minute cache and omits a catalog if its refresh
 * fails. Hosted price checks need to see that models are currently priceable.
 * `consequence` is appended to the failure log line, so each caller can name
 * what its own users lose.
 */
export async function fetchCatalogs(kinds, { baseUrl = NANOGPT_API_ORIGIN, fetch = globalThis.fetch, log = () => {},
  requireFresh = false, maxAgeMs = requireFresh ? PAID_CATALOG_TTL_MS : CATALOG_TTL_MS, timeoutMs = CATALOG_TIMEOUT_MS, consequence = "" } = {}) {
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
    if (hit && Date.now() - hit.at < maxAgeMs) { catalogs[kind] = hit.data; return; }
    const failed = catalogFailures.get(key);
    if (failed && Date.now() - failed.at < Math.min(CATALOG_FAIL_TTL_MS, maxAgeMs)) {
      if (hit && !requireFresh) serveStale(kind, hit, failed.why);
      return; // already logged when the failure was recorded
    }
    try {
      const data = await readCatalog(base, kind, fetch, timeoutMs);
      if (Array.isArray(data) && data.length) {
        catalogs[kind] = data;
        catalogCache.set(key, { at: Date.now(), data });
        catalogFailures.delete(key);
      } else {
        catalogFailures.set(key, { at: Date.now(), why: "empty" });
        const impact = requireFresh ? "" : " — those graphs run without the model's declared limits";
        log(`${kind} catalog came back empty${impact}${consequence}`);
      }
    } catch (e) {
      const why = e && e.name === "TimeoutError" ? `no response in ${timeoutMs}ms` : e.message;
      catalogFailures.set(key, { at: Date.now(), why });
      if (hit && !requireFresh) { serveStale(kind, hit, why); return; }
      if (requireFresh) { log(`could not refresh ${kind} catalog (${why})${consequence}`); return; }
      log(`could not load ${kind} catalog (${why}) — those graphs run without the model's declared limits${consequence}`);
    }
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

/** Input kinds whose values are media (file path or URL), mirroring the library's MEDIA_KINDS. */
const MEDIA_KINDS = new Set(["image", "audio", "video", "model3d", "inpaint"]);

/** Best-effort file extension for a media MIME type (the library doesn't export its own map). */
const MIME_EXT = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
  "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg", "audio/aac": "aac",
  "audio/flac": "flac", "audio/mp4": "m4a",
  "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
};
function extForMime(mime) {
  return MIME_EXT[String(mime || "").split(";")[0].trim().toLowerCase()] || "bin";
}

/** Extension from mime, falling back to magic bytes — hosted media often arrives as octet-stream. */
export function extForMedia(bytes, mime) {
  const byMime = extForMime(mime);
  if (byMime !== "bin") return byMime;
  const b = bytes || [];
  const ascii = (o, n) => String.fromCharCode(...Array.from(b.slice(o, o + n)));
  if (b.length > 12 && ascii(4, 4) === "ftyp") return "mp4";
  if (ascii(0, 4) === "RIFF") return ascii(8, 4) === "WAVE" ? "wav" : ascii(8, 4) === "WEBP" ? "webp" : "bin";
  if (b[0] === 0x89 && ascii(1, 3) === "PNG") return "png";
  if (b[0] === 0xff && b[1] === 0xd8) return "jpg";
  if (ascii(0, 4) === "GIF8") return "gif";
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "webm";
  if (ascii(0, 4) === "OggS") return "ogg";
  if (ascii(0, 3) === "ID3") return "mp3";
  return "bin";
}

/** Error the server maps to JSON-RPC -32602 (invalid params) instead of a tool-result error. */
export class ParamsError extends Error {
  constructor(message) { super(message); this.mcpCode = -32602; }
}

function sanitizeName(file) {
  // "poster.noodle-graph.json" (the editor's save name) and "poster.json" both → "poster"
  const stem = basename(file).replace(/(\.noodle-graph)?\.json$/i, "");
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
  text: "text", join: "text", choice: "text", transcribe: "text",
  llm: "llm", vision: "llm",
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

/**
 * "returns …" segment from wf.outputs: text plainly; media with the sink's model /
 * size, plus the on-disk contract (media never rides inline in the result).
 * One file per media sink — the run keeps only a sink's primary output, so
 * variations never multiply what the caller receives.
 */
function describeOutputs(wf) {
  const byId = new Map(wf.graph.nodes.map((n) => [n.id, n]));
  let mediaFiles = 0;
  const parts = wf.outputs.map((o) => {
    if (o.type === "slice-3d") {
      mediaFiles += 2;
      return "slice sheet, layout and image preview";
    }
    if (o.type === "sprite-stack-render") {
      mediaFiles += 2;
      return "image preview and MP4 for animated sheets or turntables";
    }
    const kind = (o.ports && o.ports[0] && o.ports[0].type) || o.type; // odd types may declare no ports
    if (kind === "text") return "text";
    const f = (byId.get(o.nodeId) || {}).fields || {};
    const details = [];
    if (f.model) details.push(shortModel(f.model));
    if (kind === "image" && f.size && f.size !== "auto") details.push(String(f.size).replace("x", "×"));
    mediaFiles += 1;
    return `${kind}${details.length ? ` (${details.join(", ")})` : ""}`;
  });
  if (!parts.length) return "";
  const joined = parts.join(" + ");
  if (!mediaFiles) return `returns ${joined}`;
  const pathNote = `(file path${mediaFiles > 1 ? "s" : ""} in result)`;
  return parts.every((p) => p !== "text")
    ? `returns ${joined} saved to disk ${pathNote}`
    : `returns ${joined}; media saved to disk ${pathNote}`;
}

/**
 * One place assembles the whole description so it can be re-run when pieces change.
 * `cost` (last observed run) is an optional segment wired in separately — pass it
 * pre-rendered. A comment-only graph has no chain — the intent stands alone.
 */
function buildDescription(wf, spendSource, { cost, name } = {}) {
  const example = workflowExample(name);
  const intent = graphIntent(wf.graph);
  const chain = typeChain(wf.graph);
  const returns = describeOutputs(wf);
  return `${intent ? `${intent} ` : ""}${chain ? `${chain}${returns ? `; ${returns}` : ""}. ` : ""}` +
    `Runs on NanoGPT — every call spends real credit from ${spendSource}${cost ? `; ${cost}` : ""}.` +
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

export function buildInputSchema(wf, inputs = keyedInputs(wf)) {
  const properties = {};
  const required = [];
  for (const { inp, safe, optional, hasDef } of inputs) {
    const prop = { type: "string" };
    const bits = [];
    if (MEDIA_KINDS.has(inp.kind)) bits.push(`${inp.kind === "inpaint" ? "image" : inp.kind} — file path or https URL`);
    else if (inp.label && inp.label !== safe) bits.push(inp.label);
    else if (safe !== inp.key) bits.push(inp.key);
    if (inp.options) prop.enum = inp.options.map(String);
    if (hasDef && !MEDIA_KINDS.has(inp.kind)) {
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

/** `url` / `graph` / `inputs`: the arguments run_noodle and price_noodle share. */
const graphArgProperties = () => ({
  url: {
    type: "string",
    description:
      "A nanoodle share link — a full URL (nanoodle.com/#g=…, /play.html#a=…, or a " +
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
      'e.g. { "Idea": "a lighthouse at dawn" }. Media inputs take a file path or https URL. ' +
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
 * - EXECUTE: runs a workflow on hosted models; every call spends real credit
 *   and produces a new result, so it is neither read-only nor idempotent.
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
const runNoodleTool = (spendSource) => ({
  name: RUN_NOODLE_NAME,
  title: "Run a workflow",
  annotations: EXECUTE_ANNOTATIONS,
  description:
    "Run any nanoodle workflow: pass a share link as `url` (a nanoodle.com/#g=… workflow link, a " +
    "nanoodle.com/play.html#a=… app link, or a da.gd/TinyURL short link to one) OR a custom " +
    "workflow graph you composed as `graph`, plus any workflow inputs as `inputs`. Design with " +
    "noodle_guide, check the estimated cost with price_noodle (free), then run it here. Runs on NanoGPT — every call spends real " +
    `credit from ${spendSource}. Direct share links decode locally; only fragment-less ` +
    "short links trigger a network read, and it carries no credentials.",
  inputSchema: { type: "object", properties: graphArgProperties() },
});

/** Free: the itemized price of a graph, without running it or creating a quote. */
const priceNoodleTool = () => ({
  name: PRICE_NOODLE_NAME,
  title: "Price a workflow (free)",
  // openWorldHint: resolving a fragment-less short link reads the network.
  annotations: { ...READ_ANNOTATIONS, openWorldHint: true },
  description:
    "Free, never charged: price a workflow before you run it. Takes the same `url` OR `graph` " +
    "and `inputs` as run_noodle and returns the estimated cost (itemized per paid node: node, " +
    "model, basis, USD), the 20% service fee on the actual cost, the deposit a paid server would " +
    "hold (the most a run can be charged), the likely refund, and every problem that would stop the " +
    "graph from running; iterate until pricing.safety.ok is true. It never " +
    "runs anything and creates no payment. Workflow: design with noodle_guide → price_noodle → run_noodle.",
  inputSchema: { type: "object", properties: graphArgProperties() },
});

/** Free: how to author a graph, plus the priced models. */
const noodleGuideTool = () => ({
  name: NOODLE_GUIDE_NAME,
  title: "Workflow authoring guide (free)",
  annotations: READ_ANNOTATIONS,
  description:
    "Free, never charged: how to write a custom nanoodle workflow graph for run_noodle — the node " +
    "types this server runs (inputs, outputs, key fields), the wiring rules, a complete example " +
    "graph, hosted NanoGPT model candidates with their unit prices, and local slice-3d and sprite-stack-render wiring. Filter with " +
    "`kind`, `node_type`, `search` (model ID substring) and `limit`. Use `format_only` to skip catalog reads. " +
    "Then check the estimated cost with price_noodle before calling run_noodle.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: GUIDE_KINDS, description: "Only list models of this kind." },
      search: { type: "string", description: "Only list models whose id contains this text." },
      node_type: { type: "string", enum: Object.keys(GUIDE_NODE_MODEL_KIND), description: "Look up a node and limit model candidates to its catalog. Local sprite nodes have no model catalog." },
      format_only: { type: "boolean", description: "Return the graph format, rules and example without looking up models." },
      limit: { type: "integer", minimum: 1, maximum: 50, description: "How many models to list (default 20)." },
    },
  },
});

/**
 * Map friendly-keyed tool arguments onto a workflow's derived inputs, resolving
 * local media paths to inline data via the library. Throws ParamsError (→ -32602)
 * for unknown keys, conflicting assignments, non-string values, or a missing required input.
 */
async function resolveInputs(wf, args, label) {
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
    const localMedia = MEDIA_KINDS.has(inp.kind) && !/^(data:|https?:)/i.test(value) && existsSync(value);
    inputs.push([inp.key, localMedia ? await mediaFromFile(value) : value]);
  }
  return Object.fromEntries(inputs);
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
    notices.push(
      `note: prompt trimmed for "${evt.name}"${model} — the prompt was ${evt.from} characters and this model ` +
      `accepts at most ${evt.cap}, so nanoodle cut it to ${evt.to} characters at a sentence boundary. ` +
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

/** Small enough to ride inline as an MCP image block alongside its download URL. */
const INLINE_IMAGE_MAX = 1_500_000;
const EXT_MIME = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const MAX_ARTIFACT_NAME_BYTES = 255;

function* resultPorts(wf, result) {
  for (const sink of wf.outputs) {
    const { key, nodeId } = sink;
    yield { key, nodeId, value: result.outputs[key] };
    if (sink.type !== "slice-3d" && sink.type !== "sprite-stack-render") continue;
    // RunResult exposes the primary port in outputs and every generated port in nodes.
    const out = result.nodes[nodeId]?.out;
    for (const port of sink.ports.slice(1)) {
      const raw = out?.[port.name];
      if (raw == null) continue;
      yield { key: `${key}.${port.name}`, nodeId, value: port.type === "text" ? raw : new MediaRef(raw) };
    }
  }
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
 */
async function emitResult(wf, result, prefix, outDir, { artifacts, publicBase, notices }) {
  const content = notices.map((text) => ({ type: "text", text }));
  for (const text of gateNotices(wf, result)) content.push({ type: "text", text });
  const gateName = (id) => {
    const g = (result.gated || []).find((x) => x.nodeId === id);
    return g ? g.name : id;
  };
  // Does any content block carry an actual tool OUTPUT as text (an LLM/text
  // node's result), as opposed to a /out/ URL, a "saved <path>" pointer, or the
  // cost line? The paid gates use this flag to distinguish text outputs from
  // media pointers when choosing how to retain a result.
  let textOutput = false;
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
      await mkdir(outDir, { recursive: true });
      // bytes() before naming: for hosted media the mime is only known after the fetch
      const bytes = await value.bytes(hostedRunOptions());
      const safeKey = o.key.replace(/[^\w.-]+/g, "_");
      const ext = extForMedia(bytes, value.mime);
      const stamp = `${Date.now()}-${++saveSeq}` + (publicBase ? `-${randomBytes(6).toString("hex")}` : "");
      const suffix = `-${stamp}.${ext}`;
      // Both stem parts are ASCII. Leave space for the full collision suffix and extension.
      const stem = `${prefix}-${safeKey}`.slice(0, MAX_ARTIFACT_NAME_BYTES - suffix.length);
      const path = resolve(outDir, `${stem}${suffix}`);
      const { signal } = hostedRunOptions();
      // Take ownership before writing so rollback can also remove a partial
      // file. Exclusive creation preserves an existing result on a collision.
      const artifact = await open(path, "wx");
      artifacts.push(path);
      try {
        await artifact.writeFile(bytes, { signal });
      } catch (error) {
        signal?.throwIfAborted();
        throw error;
      } finally {
        await artifact.close();
      }
      if (publicBase) {
        content.push({ type: "text", text: `${o.key}: ${publicBase}/out/${basename(path)}` });
        const mime = /^image\//.test(value.mime || "") ? value.mime : EXT_MIME[ext];
        if (mime && bytes.length <= INLINE_IMAGE_MAX) {
          content.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType: mime });
        }
      } else {
        content.push({ type: "text", text: `${o.key}: saved ${path}` });
      }
    } else {
      content.push({ type: "text", text: String(value) });
      textOutput = true;
    }
  }
  if (typeof result.costUsd === "number" && Number.isFinite(result.costUsd)) {
    content.push({ type: "text", text: `cost: $${formatCostUsd(result.costUsd)}${result.costExact === false ? " (a lower bound — some calls did not report a price, so the actual cost may be higher)" : ""}` });
  } else if (result.costUsd === null && result.costExact === false) {
    content.push({ type: "text", text: "cost: unavailable (some provider calls did not report a price)" });
  }
  // costUsd and textOutput ride as structured sidecars for the --charge gate:
  // costUsd feeds its margin math (author payout = charge − cost), textOutput
  // distinguishes generated text from result notices and media pointers.
  // Every serving layer strips BOTH before replying to an MCP client.
  // costExact rides along so the gate can label a lower-bound total as one instead of as the actual cost
  return { content, costUsd: Number.isFinite(result.costUsd) ? result.costUsd : null, costExact: result.costExact !== false, textOutput };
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
 * @returns {Promise<{ graph: object, workflowGraph: object, inputs: object, wf: Workflow, catalogs: object, source: string, url: string|null }>}
 */
export async function prepareRunNoodle(args, { apiKey, payment, baseUrl = NANOGPT_API_ORIGIN, fetch = globalThis.fetch, log = () => {}, catalogTimeoutMs,
  allowShortLinks = true, read = null, requireFreshCatalogs = false, executionFetch = hostedRunFetch(fetch) } = {}) {
  if (args == null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new ParamsError("tools/call arguments must be an object");
  }
  // Decode: direct #g=/#j=/#a= links and inline graphs are offline; only
  // fragment-less short links fetch, and those are redirect-header reads with
  // no credentials attached.
  const r = read || await readGraphArgs(args, { allowShortLinks, fetch });
  const wf = new Workflow(r.graph, { apiKey, payment, baseUrl, quiet: true, fetch: executionFetch });
  // Older SDKs silently drop null nodes. Reject them before running any sibling.
  const nullNode = r.graph.nodes.indexOf(null);
  if (nullNode !== -1) throw new Error(`node at position ${nullNode + 1} must be an object`);
  if (wf.warnings.length) {
    throw new Error(`this ${r.source === "graph" ? "graph" : "share link"} can't run headlessly — ${wf.warnings.join("; ")}`);
  }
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
  wf.catalog = catalogs;
  const inputs = await resolveInputs(wf, r.inputs, `run_noodle (${r.source === "graph" ? "inline graph" : r.url})`);
  return { graph: r.graph, workflowGraph: wf.graph, inputs, wf, catalogs, source: r.source, url: r.url };
}

/**
 * Report bad runtime inputs as refusals so price_noodle can show every problem
 * in one answer.
 */
function inputRefusals(workflowGraph, given) {
  let wf;
  try { wf = new Workflow(workflowGraph, { quiet: true }); } catch { return []; }
  const keyed = keyedInputs(wf);
  const { unknown, duplicates, missing } = matchInputs(keyed, given);
  const out = [];
  for (const key of unknown) {
    out.push({ code: "BAD_INPUTS", message: `unknown input "${key}" — this graph's inputs: ${keyed.map(({ safe }) => `"${safe}"`).join(", ") || "(none)"}` });
  }
  for (const { safe } of duplicates) {
    out.push({ code: "BAD_INPUTS", message: `input "${safe}" has conflicting values` });
  }
  if (missing.length) {
    out.push({ code: "BAD_INPUTS", message: `missing required input${missing.length > 1 ? "s" : ""}: ${missing.map(({ safe }) => `"${safe}"`).join(", ")}` });
  }
  return out;
}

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
 * @returns {Promise<{ read: object|null, safety: {ok, refusals}, pricing: object|null, catalogs: object }>}
 */
export async function computePrice(args, { baseUrl, fetch = globalThis.fetch, log = () => {}, catalogTimeoutMs,
  allowShortLinks = true, limits = DEFAULT_LIMITS, requireFreshCatalogs = false, catalogMaxAgeMs } = {}) {
  let read;
  try {
    read = await readGraphArgs(args == null ? {} : args, { allowShortLinks, fetch, limits });
  } catch (e) {
    if (e instanceof GraphRefusedError) return { read: null, safety: { ok: false, refusals: e.refusals }, pricing: null, catalogs: {} };
    throw e;
  }
  const check = checkGraphSafety(read.graph, { inputs: read.inputs, limits });
  const refusals = [...check.refusals];
  if (!check.workflowGraph) return { read, safety: { ok: false, refusals }, pricing: null, catalogs: {} };
  refusals.push(...inputRefusals(check.workflowGraph, read.inputs));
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

/** price_noodle on a free server: the operator pays, so the figures are what the run costs. */
const FREE_PRICE_NOTE =
  "This server is free to call: runs spend the operator's NanoGPT balance, so the estimated cost is what a run costs " +
  "the operator and you are charged nothing. The deposit, refund and safety figures describe what a NEAR-paid " +
  "nanoodle-mcp server would hold and refuse for this graph.";

async function priceNoodle(params, { baseUrl, log, catalogTimeoutMs }) {
  const computed = await computePrice(params.arguments, { baseUrl, log, catalogTimeoutMs, allowShortLinks: true });
  return priceNoodleResult(computed, { note: FREE_PRICE_NOTE });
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
    requireFresh: true,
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

export async function loadTools({ dirs, apiKey, payment, backupKey, authorizeBackup, baseUrl = NANOGPT_API_ORIGIN, outDir, publicBase = null, log = (line) => console.error("nanoodle-mcp: " + line), catalogTimeoutMs, hosted = false, remote = false, runTimeoutMs = null, humanizeFallbacks = null }) {
  const executionLimit = hosted || remote ? hostedRunTimeout(runTimeoutMs ?? undefined) : null;
  if (backupKey && (apiKey || !payment)) throw new TypeError("NanoGPT backup requires x402 as the primary funding method");
  if (backupKey) apiKey = null; // Keep the executor from loading a primary key from its own environment.
  const scopedFetch = hostedRunFetch();
  const runtimeFetch = backupKey ? nanoGptBackupFetch({ baseUrl, key: backupKey, authorize: authorizeBackup, fetch: scopedFetch }) : scopedFetch;
  // Wallet mode (payment callback, no key) changes only where money comes from.
  const spendSource = apiKey || !payment ? "your API key's balance" : "your x402 Nano wallet";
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

  for (const dir of dirs) {
    let entries;
    try {
      entries = await readdir(dir);
    } catch (e) {
      // An unreadable dir is a hard startup error, naming the specific one — a typo
      // in a merged list must not silently degrade to "some of your graphs loaded".
      throw new Error(`cannot read --graphs directory ${dir}: ${e.message}`);
    }
    const files = entries.filter((f) => f.toLowerCase().endsWith(".json")).sort();
    for (const file of files) {
      const path = join(dir, file);
      let wf, x402 = null, text;
      try {
        text = await readFile(path, "utf8");
        wf = Workflow.fromJSON(text, { apiKey, payment, baseUrl, quiet: true, fetch: runtimeFetch });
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
        description: buildDescription(wf, spendSource, { cost: renderCost(costs[name]), name }),
        inputSchema: buildInputSchema(wf),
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
  const byCostKey = Map.groupBy(tools, tool => tool.costKey);

  function refreshCostDescriptions(changedTools) {
    let changed = false;
    for (const tool of changedTools) {
      const rec = costs[tool.name];
      const description = tool.wf
        ? buildDescription(tool.wf, spendSource, { cost: renderCost(rec), name: tool.name })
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
          // Every saved-workflow tool runs its graph on hosted models when
          // called — EXECUTE class. sfw_check's name titles poorly, so it
          // gets its intent as the title instead.
          title: t.name === SFW_TOOL ? "Check if media is safe for work" : toolTitle(t.name),
          annotations: EXECUTE_ANNOTATIONS,
          description: t.description,
          inputSchema: t.inputSchema,
          ...(t.pricedPerRequest ? { pricedPerRequest: true, depositNote: t.depositNote } : {}),
        })),
        runNoodleTool(spendSource),
        priceNoodleTool(),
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
    async prepareCall(params) {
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
      const inputs = await resolveInputs(tool.wf, tool.humanize ? humanizeGraphArgs(args) : args, `tool "${tool.name}"`);
      return { tool, inputs };
    },

    /**
     * run_noodle's checks with this server's NanoGPT settings, without running
     * (see prepareRunNoodle). The NEAR gate calls it at quote time.
     */
    prepareRunNoodle(args, opts = {}) {
      return prepareRunNoodle(args, { apiKey, payment, baseUrl, log, catalogTimeoutMs,
        ...(backupKey && { executionFetch: runtimeFetch }), ...opts });
    },

    /** tools/call handler. Throws ParamsError for malformed params; other errors mean the run failed. */
    async callTool(params, ctx = null) {
      let progress, runResult;
      const artifacts = [];
      const discardResult = async error => {
        await Promise.allSettled(artifacts.map(async path => {
          try { await unlink(path); }
          catch (e) { if (e.code !== "ENOENT") log(`cannot discard output ${basename(path)}: ${e.message}`); }
        }));
        progress?.finish(runResult, error);
      };
      const runWorkflow = async (wf, inputs) => {
        try {
          runResult = await wf.run(inputs, hostedRunOptions({ onProgress: progress.onProgress }));
          return runResult;
        } catch (error) {
          runResult = error?.result;
          throw describeRunFailure(error);
        }
      };
      const execute = async () => {
        if (params != null && typeof params === "object" && !Array.isArray(params)) {
          if (params.name === RUN_NOODLE_NAME) {
            const { wf, inputs } = await registry.prepareRunNoodle(params.arguments, { allowShortLinks: true });
            progress = runNotices(wf, ctx);
            const result = await runWorkflow(wf, inputs);
            return emitResult(wf, result, RUN_NOODLE_NAME, outDir, { artifacts, publicBase, notices: progress.notices });
          }
          if (params.name === PRICE_NOODLE_NAME) return priceNoodle(params, { baseUrl, log, catalogTimeoutMs });
          if (params.name === NOODLE_GUIDE_NAME) return noodleGuide(params.arguments, { baseUrl, log, catalogTimeoutMs });
        }
        const { tool, inputs } = await registry.prepareCall(params);
        if (tool.builtin) {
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
        let runWf = tool.wf, hf = null;
        if (ctx?.fundedMaxUsd && !tool.humanize) {
          const { pricing, catalogs: fresh } = await priceSavedWorkflow(tool.wf.graph, {
            inputs, baseUrl, fetch: runtimeFetch, log, catalogTimeoutMs, catalogMaxAgeMs: 0,
          });
          if (pricing.refusals.length || pricing.unpriced.some(node => node.catalogMissing)) {
            throw new FundingError("QUOTE_CATALOG_UNAVAILABLE", "The current model catalogs could not verify this quote's budget. No model work started.");
          }
          if (!Number.isFinite(pricing.estimatedCostUsd)
            || parseUsdNano(pricing.estimatedCostUsd, { roundUp: true }) > parseUsdNano(ctx.fundedMaxUsd)) {
            throw new FundingError("QUOTE_BUDGET_EXCEEDED", "The current model estimate exceeds this quote's budget. No model work started.");
          }
          // Preserve prior binding for operator-priced nodes that the public
          // catalogs cannot price. Their actual invoices still need wallet approval.
          const catalog = { ...tool.wf.catalog, ...registry.catalogs, ...fresh };
          const graph = pricing.unpriced.length ? bindPaidGraph(tool.wf.graph, catalog).graph : pricing.boundGraph;
          runWf = new Workflow(graph, { apiKey: apiKey ?? null, payment, baseUrl, quiet: true, catalog, fetch: runtimeFetch });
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
          runWf = Workflow.fromJSON(tool.rawText, { apiKey, payment, baseUrl, quiet: true, catalog: tool.wf.catalog, fetch: hf.fetch });
        }
        const result = await runWorkflow(runWf, inputs);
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
        return emitResult(tool.wf, result, tool.name, outDir, { artifacts, publicBase, notices });
      };
      try {
        const output = await (executionLimit === null ? execute() : withHostedRun(execute, executionLimit));
        if (progress) {
          const finish = () => progress.finish(runResult);
          if (!deferHostedResult(finish, discardResult)) finish();
        }
        return output;
      } catch (error) {
        await discardResult(error);
        throw error;
      }
    },
  };
  return registry;
}
