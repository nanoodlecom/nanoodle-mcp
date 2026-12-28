/**
 * Game, Draw 2D and Build 3D run model-written code. Check the actual SDK
 * sandbox before quoting a hosted run, even for steps behind a branch. A
 * local stdio caller keeps the SDK's own preflight. Motion director edits
 * data and needs no browser.
 */
import { stat } from "node:fs/promises";
import { GraphRefusedError } from "./custom-workflow.mjs";
import { abortable, sharedHostedCheck } from "./hosted-run.mjs";

const MAKERS = new Set(["game", "draw2d", "build3d"]);
const needsHost = (graph) => graph.nodes.some(n => MAKERS.has(n?.type));
const unavailable = () => ({
  code: "MAKER_HOST_UNAVAILABLE",
  message: "Game, Draw 2D and Build 3D require a working sandboxed Chromium on this server. Try a local executor or the Nanoodle editor.",
});
const busy = () => ({
  code: "MAKER_HOST_BUSY",
  message: "This server's browser queue is full. Try again later.",
});

// The pinned executor's host uses the same Chromium discovery, isolated
// profile, renderer flags and network restrictions as the real step. No
// caller data enters this page. A successful launch alone does not prove
// that the renderer can draw (in particular WebGL 2 for a model or mesh).
const TEST_PAGE = `<!doctype html><script>
window.__kit = { ready(three) {
  return !!document.createElement("canvas").getContext("2d") &&
    (!three || !!document.createElement("canvas").getContext("webgl2",
      { alpha: true, antialias: true, preserveDrawingBuffer: true }));
} };
</script>`;
async function probe(three, signal) {
  const { openGameHost } = await import(new URL("./game-host.mjs", import.meta.resolve("nanoodle")));
  signal.throwIfAborted();
  const host = await openGameHost({ step: "Browser check", three, signal });
  try {
    signal.throwIfAborted();
    return await host.play(TEST_PAGE, "ready", [three]) === true;
  } finally { await host.close(); }
}

// Concurrent free price checks share a single probe per mode. Retain both
// failures and successes briefly so pricing cannot launch a browser per call.
export function cacheBrowserProbe(run, { timeoutMs = 12_000, cacheMs = 30_000 } = {}) {
  const checks = new Map();
  return (three, binary, mtimeMs) => {
    const last = checks.get(three);
    if (last?.binary === binary && last.mtimeMs === mtimeMs && performance.now() < last.until) return last.result;
    const check = { binary, mtimeMs, until: Infinity };
    // Bound the result as well as the browser, so later probes can retry
    // while cleanup settles. This check never handles user data or spending.
    const signal = AbortSignal.timeout(timeoutMs);
    check.result = abortable(run(three, signal), signal).catch(() => false)
      .finally(() => { check.until = performance.now() + cacheMs; });
    checks.set(three, check);
    return check.result;
  };
}

const checkBrowser = cacheBrowserProbe(probe);
// Recheck the executable and sandbox policy each time, including before a run.
async function ready(three) {
  const { findChromium } = await import(new URL("./chromium.mjs", import.meta.resolve("nanoodle")));
  const binary = await findChromium();
  if (!binary || process.env.NANOODLE_CHROME_NO_SANDBOX === "1") return false;
  const { mtimeMs } = await stat(binary);
  return checkBrowser(three, binary, mtimeMs);
}

const MAX_WAITERS = 4, waiting = [];
let occupied = false;

export async function makerRefusals(graph) {
  if (!needsHost(graph)) return [];
  if (process.env.NANOODLE_CHROME_NO_SANDBOX === "1") return [unavailable()];
  if (waiting.length >= MAX_WAITERS) return [busy()];
  const games = new Set(graph.nodes.filter(n => n?.type === "game").map(n => n.id));
  const withMesh = new Set();
  let video = false;
  for (const link of graph.links ?? []) {
    if (!link?.to || !games.has(link.to.node)) continue;
    if (/^mesh\d*$/.test(link.to.port)) withMesh.add(link.to.node);
    if (/^vid\d*$/.test(link.to.port)) video = true;
  }
  // The SDK sets different GPU flags in each mode. A mixed graph needs both.
  const two = games.size > withMesh.size || graph.nodes.some(n => n?.type === "draw2d");
  const three = withMesh.size > 0 || graph.nodes.some(n => n?.type === "build3d");
  return sharedHostedCheck(async () => {
    try {
      if (video) {
        const { findProgram } = await import(new URL("./ffmpeg.mjs", import.meta.resolve("nanoodle")));
        if (!await findProgram("ffmpeg") || !await findProgram("ffprobe")) {
          return [{ code: "MAKER_VIDEO_UNAVAILABLE", message: "A video wired into Game needs ffmpeg and ffprobe on this server. Remove the video or run locally." }];
        }
      }
      if ((!two || await ready(false)) && (!three || await ready(true))) return [];
    } catch { /* Keep local paths and Chromium diagnostics private. */ }
    return [unavailable()];
  });
}

export async function assertMakerHost(graph) {
  const refusals = await makerRefusals(graph);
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

/** One browser workflow at a time across all hosted registries and Market
 * workers in this process. Independent maker steps in a graph also take
 * turns. Time spent waiting counts against the original hosted deadline. */
export async function withMakerSlot(graph, run, options) {
  if (!needsHost(graph)) return run(options);
  await enter(options.signal);
  try {
    options.signal?.throwIfAborted();
    if (process.env.NANOODLE_CHROME_NO_SANDBOX === "1") throw new GraphRefusedError([unavailable()]);
    return await run({ ...options, maxConcurrency: 1 });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else occupied = false;
  }
}
