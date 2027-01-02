/**
 * Check the pinned SDK's renderers before quoting a hosted run, even for
 * steps behind a branch. Model-written code and the SDK's own drawing
 * pages use separate hosts. Local stdio keeps the SDK's own preflight.
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { applyInputs, GraphRefusedError } from "./custom-workflow.mjs";
import { inlineVoice, missingMediaFeature, nativeAudio, probeMediaProgram } from "./ffmpeg-check.mjs";
import { abortable, sharedHostedCheck } from "./hosted-run.mjs";
import { isHostedMediaType } from "./media-policy.mjs";

const JPEG_SHEETS = new Set(["build3d", "animated", "facerig", "lipsync3d", "skeleton", "localskeleton", "moveset"]);
const GLB_STEPS = new Set([...JPEG_SHEETS, "livingworlds"]);
const MAKERS = new Set(["game", "draw2d", "spellforge", ...GLB_STEPS]);
const needsKit = type => type === "circuit" || type === "case";
const hasMaker = graph => graph.nodes.some(n => MAKERS.has(n?.type) || needsKit(n?.type));
const needsHost = graph => hasMaker(graph) || graph.nodes.some(n => isHostedMediaType(n?.type));

/** An audio wire into Speech needs the model catalog to choose between an inline file and a staged link. */
export function hasSpeechSample(graph) {
  if (!graph?.links?.length) return false;
  const speech = new Set((graph.nodes ?? []).filter(n => n?.type === "tts").map(n => n.id));
  return graph.links.some(l => l?.to?.port === "audio" && speech.has(l.to.node));
}

const SDK = import.meta.resolve("nanoodle");
const unavailable = () => ({
  code: "MAKER_HOST_UNAVAILABLE",
  message: "This workflow needs a working sandboxed Chromium on this server. Try a local executor or the Nanoodle editor.",
});
const busy = () => ({
  code: "MAKER_HOST_BUSY",
  message: "This server's media queue is full. Try again later.",
});

// The pinned executor's host uses the same Chromium discovery, isolated
// profile, renderer flags and network restrictions as the real step. No
// caller data enters this page. A successful launch alone does not prove
// that the renderer can draw (in particular WebGL 2 for a model or mesh).
const CAN_DRAW = `(three) => {
  return !!document.createElement("canvas").getContext("2d") &&
    (!three || !!document.createElement("canvas").getContext("webgl2",
      { alpha: true, antialias: true, preserveDrawingBuffer: true }));
}`;
const TEST_PAGE = `<!doctype html><script>window.__kit = { ready: ${CAN_DRAW} };</script>`;
async function probe(three, signal) {
  const { openGameHost } = await import(new URL("./game-host.mjs", SDK));
  signal.throwIfAborted();
  const host = await openGameHost({ step: "Browser check", three, signal });
  try {
    signal.throwIfAborted();
    return await host.play(TEST_PAGE, "ready", [three]) === true;
  } finally { await host.close(); }
}

// Only bundled assets, no workflow files, URLs or HTML. This loopback
// renderer is never a fallback for a failed sandbox check.
async function probeDrawing(three, signal) {
  const { withChromium } = await import(new URL("./chromium.mjs", SDK));
  return withChromium("Drawing check", signal, async ({ open }) => {
    const evaluate = await open({
      assets: new URL("./page-assets/", SDK), page: "page.html", api: "__nanoodle", files: new Map(),
    });
    return await evaluate(`(${CAN_DRAW})(${three})`) === true;
  });
}

// Concurrent free price checks share a single probe per mode. Retain both
// failures and successes briefly so pricing cannot start a process per call.
function cacheProbe(run, { timeoutMs = 12_000, cacheMs = 30_000 } = {}) {
  const checks = new Map();
  return (mode, binary, mtimeMs) => {
    const last = checks.get(mode);
    if (last?.binary === binary && last.mtimeMs === mtimeMs && performance.now() < last.until) return last.result;
    const check = { binary, mtimeMs, until: Infinity };
    // Bound the result as well as the browser, so later probes can retry
    // while cleanup settles. This check never handles user data or spending.
    const signal = AbortSignal.timeout(timeoutMs);
    check.result = abortable(run(mode, signal, binary), signal).catch(() => false)
      .finally(() => { check.until = performance.now() + cacheMs; });
    checks.set(mode, check);
    return check.result;
  };
}
export { cacheProbe as cacheBrowserProbe };

const checkBrowser = cacheProbe(probe), checkDrawing = cacheProbe(probeDrawing);
const checkProgram = cacheProbe(probeMediaProgram);
// Use only the operator-configured kit and its own sandbox check. A case
// needs 3D support, so a working circuit probe cannot stand in for it.
const checkKit = cacheProbe(async (type, signal) => {
  const { missingKit } = await import(new URL("./circuit-host.mjs", SDK));
  return !await missingKit(type, { signal });
});
async function kitReady(type) {
  const named = process.env.NANOODLE_CIRCUIT_KIT;
  if (!named) return false;
  const file = (await stat(named)).isDirectory() ? join(named, "kit.mjs") : named;
  const info = await stat(file);
  return info.isFile() && checkKit(type, file, info.mtimeMs);
}
// Recheck the executable and sandbox policy each time, including before a run.
async function ready(three, check = checkBrowser) {
  const { findChromium } = await import(new URL("./chromium.mjs", SDK));
  const binary = await findChromium();
  if (!binary || (check === checkBrowser && process.env.NANOODLE_CHROME_NO_SANDBOX === "1")) return false;
  const { mtimeMs } = await stat(binary);
  return check(three, binary, mtimeMs);
}

const MAX_WAITERS = 4, waiting = [];
let occupied = false;

const QR_LOOK = ["look", "codeTexture", "backTexture", "codeColor", "backColor"];
const SILENT = new Set(["render3d", "sprite-stack-render", "depthshift", "particles", "animate2d", "transitionimage"]);

// Some formats are only known once an upstream step has run. Follow the
// formats preserved by plain QR and resize, leaving PNG-only chains free
// of the external JPEG encoder. A maker's snapshot and sheet can differ.
function mayNeedJpeg(from, nodes, inbound, drawnQr) {
  const seen = new Set();
  while (from && !seen.has(from.node)) {
    seen.add(from.node);
    const source = nodes.get(from.node), wires = inbound.get(from.node);
    if (!source) return false;
    if (JPEG_SHEETS.has(source.type)) return from.port === "sheet";
    if (source.type === "lettering") {
      return wires?.has("background") || wires?.has("backing")
        || String(source.fields?.backing).trim().toLowerCase() !== "transparent";
    }
    if (source.type === "qr" && drawnQr.has(source.id)) return true;
    if (source.type !== "qr" && source.type !== "resize") {
      return ["image", "edit", "inpaint", "vframes", "game", "model3d", "decide"].includes(source.type);
    }
    from = wires?.get("image");
  }
  return false;
}

// Use the same per-step requirements as the SDK. Wires into settings can
// change a mode after the quote, so check the more demanding path then.
async function requirements(graph, { catalog, inputs } = {}) {
  const { neededTools } = await import(new URL("./tools.mjs", SDK));
  if (inputs && Object.keys(inputs).length && graph.nodes.some(n => n.type === "aupload")
    && graph.nodes.some(n => n.type === "tts" || n.type === "trim")) graph = applyInputs(graph, inputs);
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const inbound = new Map();
  for (const { from, to } of graph.links ?? []) {
    if (!to) continue;
    if (!inbound.has(to.node)) inbound.set(to.node, new Map());
    inbound.get(to.node).set(to.port, from);
  }
  const source = from => nodes.get(from?.node)?.type;
  // A single upload can feed several steps. Read its WAV header only once.
  const decodable = new Map();
  const needsDecoder = from => {
    if (!decodable.has(from.node)) decodable.set(from.node, nativeAudio(nodes.get(from.node)));
    return !decodable.get(from.node);
  };
  const drawnQr = new Set(), pictures = [];
  const need = { programs: [], sandbox: new Set() };
  for (const { id, type, fields = {} } of graph.nodes) {
    if (type === "tts") {
      const audio = inbound.get(id)?.get("audio");
      if (audio && inlineVoice(nodes.get(id), catalog) && needsDecoder(audio)) {
        need.programs.push({ type });
        need.ffprobe = true;
      }
      continue;
    }
    if (!MAKERS.has(type) && !isHostedMediaType(type)) continue;
    const wires = inbound.get(id) ?? new Map();
    const ports = new Map([...wires.keys()].map(port => [port, true]));
    if (MAKERS.has(type)) need.sandbox.add(GLB_STEPS.has(type) ||
      (type === "game" && [...ports.keys()].some(port => /^mesh\d*$/.test(port))));
    const settings = { ...fields };
    if (type === "render3d" && ports.has("mode")) settings.mode = "video";
    if (type === "combine" && ports.has("dedup")) settings.dedup = true;
    if (type === "qr") {
      if (QR_LOOK.some(name => ports.has(name))) settings.look = "snow";
      else settings.look = String(settings.look ?? "").trim().toLowerCase();
    }
    // Generated audio may arrive compressed. Trim and the single-voice
    // lipsync retry can cut PCM WAV themselves. Two voices are never cut.
    const shrinks = ports.has("audio") && (type === "trim" ? needsDecoder(wires.get("audio"))
      : type === "lipsync" && !ports.has("audio2") && !["trim", "mixaudio", "extractaudio"].includes(source(wires.get("audio"))));
    const tools = neededTools(type, settings, { ports, shrinks });
    if (type === "qr" && tools.includes("chromium")) drawnQr.add(id);
    else if ((type === "qr" || type === "resize") && ports.has("image")) pictures.push({ type, from: wires.get("image") });
    if (tools.includes("chromium")) {
      need.drawing = true;
      const finish = String(settings.finish ?? "").toLowerCase().replace(/[^a-z]/g, "") || "patch";
      if (type === "render3d" || (type === "vlettering" && (ports.has("finish") || !["patch", "thread", "inlay"].includes(finish)))) need.webgl = true;
    }
    if (tools.includes("ffmpeg")) {
      const audio = type === "vlettering" && ports.has("audio") ||
        ["transitionvideo", "vlettering", "combine", "trimvideo", "overlayvideo"].includes(type)
        && [...wires].some(([port, from]) => /^(?:video2?|top|(?:vid|clip)\d*)$/.test(port) && !SILENT.has(source(from)));
      need.programs.push({ type, ports, audio });
      if (type === "game") need.gameVideo = true;
      if (tools.includes("ffprobe")) need.ffprobe = true;
      if (tools.includes("an H.264 encoder")) need.h264 = true;
    }
  }
  for (const { type, from } of pictures) {
    if (!mayNeedJpeg(from, nodes, inbound, drawnQr)) continue;
    need.programs.push({ type });
    if (type === "resize") need.ffprobe = true;
  }
  return need;
}

async function missingProgram(need) {
  const { findProgram } = await import(new URL("./ffmpeg.mjs", SDK));
  const binary = await findProgram("ffmpeg");
  if (!binary) return "ffmpeg";
  const { mtimeMs } = await stat(binary);
  const available = await checkProgram("ffmpeg", binary, mtimeMs);
  if (!available) return "a working ffmpeg";
  if (need.ffprobe) {
    const probe = await findProgram("ffprobe");
    if (!probe || !await checkProgram("ffprobe", probe, (await stat(probe)).mtimeMs)) return "ffprobe";
  }
  const feature = missingMediaFeature(need.programs, available);
  if (feature) return `ffmpeg with ${feature}`;
  if (need.h264 && !await checkProgram("h264", binary, mtimeMs)) return "ffmpeg with a working H.264 encoder";
  return null;
}

export async function makerRefusals(graph, options) {
  const host = needsHost(graph);
  if (!host && !hasSpeechSample(graph)) return [];
  if (hasMaker(graph) && process.env.NANOODLE_CHROME_NO_SANDBOX === "1") return [unavailable()];
  if (host && waiting.length >= MAX_WAITERS) return [busy()];
  return sharedHostedCheck(async () => {
    for (const type of new Set(graph.nodes.map(n => n.type).filter(needsKit))) {
      if (!await kitReady(type).catch(() => false)) return [{
        code: "CIRCUIT_KIT_UNAVAILABLE",
        message: `This workflow needs a working circuit kit with sandboxed Chromium${type === "case" ? " and 3D support" : ""} on this server. Try a local executor with NANOODLE_CIRCUIT_KIT configured.`,
      }];
    }
    const need = await requirements(graph, options);
    if (need.programs.length) {
      const missing = await missingProgram(need).catch(() => "working media tools");
      if (missing) return [{
        code: need.gameVideo ? "MAKER_VIDEO_UNAVAILABLE" : "MEDIA_FFMPEG_UNAVAILABLE",
        message: `This workflow needs ${missing} on this server. Try running locally.`,
      }];
    }
    // The SDK sets different GPU flags in each sandbox mode. A mixed
    // workflow must pass all applicable checks, including trusted drawing.
    for (const three of need.sandbox) if (!await ready(three).catch(() => false)) return [unavailable()];
    if (need.drawing && !await ready(!!need.webgl, checkDrawing).catch(() => false)) return [{
      code: "MEDIA_BROWSER_UNAVAILABLE",
      message: `This workflow needs Chromium with ${need.webgl ? "WebGL 2" : "Canvas 2D"} on this server. Try running locally.`,
    }];
    return [];
  });
}

export async function assertMakerHost(graph, options) {
  const refusals = await makerRefusals(graph, options);
  if (refusals.length) throw new GraphRefusedError(refusals);
}

function enter(signal) {
  signal?.throwIfAborted();
  if (!occupied) { occupied = true; return; }
  if (waiting.length >= MAX_WAITERS) throw new GraphRefusedError([busy()]);
  return new Promise((resolve, reject) => {
    const take = () => { signal?.removeEventListener("abort", cancel); resolve(); };
    const cancel = () => {
      waiting.splice(waiting.indexOf(take), 1);
      reject(signal.reason);
    };
    waiting.push(take);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

/** One media workflow at a time across all hosted registries and Market
 * workers in this process. Independent render steps in a graph also take
 * turns. Time spent waiting counts against the original hosted deadline. */
export async function withMakerSlot(graph, run, options) {
  if (!needsHost(graph)) return run(options);
  await enter(options.signal);
  try {
    options.signal?.throwIfAborted();
    if (hasMaker(graph) && process.env.NANOODLE_CHROME_NO_SANDBOX === "1") throw new GraphRefusedError([unavailable()]);
    return await run({ ...options, maxConcurrency: 1 });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else occupied = false;
  }
}
