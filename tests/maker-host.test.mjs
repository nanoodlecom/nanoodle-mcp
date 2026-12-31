// No keys, providers or money. The process test uses a deliberately broken
// launcher. tests/patchling.test.mjs exercises the real sandbox and renderer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheBrowserProbe, hasSpeechSample, makerRefusals, withMakerSlot } from "../src/maker-host.mjs";
import { MEDIA_TEXT_PORTS, GAME_INPUTS } from "../src/media-policy.mjs";
import { withHostedRun } from "../src/hosted-run.mjs";
import { loadTools, computePrice } from "../src/tools.mjs";
import { GraphRefusedError } from "../src/custom-workflow.mjs";
import { createWorkflowRunner } from "../src/market/runner.mjs";
import { createWorkflowSale, TERMS } from "../src/sale/workflow-sale.mjs";
import { graph, chat } from "./fixtures/patchling.mjs";

function setEnv(t, changes) {
  for (const [key, value] of Object.entries(changes)) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}
async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "noodle-check-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// SDK 0.29 also checks system-wide Chrome locations outside HOME and PATH.
// An explicit missing executable prevents fallback to an installed browser.
function withoutChrome(dir) {
  return { HOME: dir, NANOODLE_CHROME: join(dir, "missing-chrome"), CHROME_PATH: undefined };
}

const unavailable = "MAKER_HOST_UNAVAILABLE";
const refused = code => e => e instanceof GraphRefusedError && e.refusals.some(r => r.code === code);
const args = { graph: graph("game") };
const custom = { name: "run_noodle", arguments: args };
const baseUrl = "http://127.0.0.1:9";
const drawing = "MEDIA_BROWSER_UNAVAILABLE", encoder = "MEDIA_FFMPEG_UNAVAILABLE";
const media = (type, fields = {}, sources = {}) => ({
  v: 1, nodes: [{ id: "result", type, fields },
    ...Object.entries(sources).map(([id, type]) => ({ id, type, fields: {} }))],
  links: Object.keys(sources).map(port => ({ from: { node: port, port }, to: { node: "result", port } })),
});

test("all hosted media profiles check their own tools, including modes or looks supplied by a wire", async t => {
  setEnv(t, { PATH: "", ...withoutChrome(await scratch(t)), NANOODLE_CHROME_NO_SANDBOX: "1" });
  const seen = new Set();
  const check = async (code, type, fields, sources) => {
    seen.add(type);
    const refusals = await makerRefusals(media(type, fields, sources));
    assert.deepEqual(refusals.map(r => r.code), code ? [code] : [], type);
    return refusals[0]?.message;
  };
  for (const type of ["resize", "mask", "composite", "slice-3d", "sprite-stack-render"]) await check(null, type);
  await check(null, "qr", { look: "plain" });
  await check(null, "qr", { look: "plain" }, { image: "mask" });
  await check(null, "resize", {}, { image: "composite" });
  await check(encoder, "resize", {}, { image: "image" });
  await check(encoder, "qr", { look: "plain" }, { image: "edit" });
  // Node order is immaterial. The source can be a PNG, a styled QR
  // (JPEG), or a plain QR carrying the format of an earlier image.
  const chain = media("resize", {}, { image: "qr" });
  chain.nodes[1].fields = { look: "plain" };
  assert.deepEqual(await makerRefusals(chain), []);
  chain.nodes[1].fields.look = "marble";
  assert.equal((await makerRefusals(chain))[0].code, encoder);
  chain.nodes[1].fields.look = "plain";
  chain.nodes.push({ id: "art", type: "image" });
  chain.links.push({ from: { node: "art", port: "image" }, to: { node: "image", port: "image" } });
  assert.equal((await makerRefusals(chain))[0].code, encoder);
  await check(null, "combine", { dedup: false });
  await check(null, "lipsync", {}, { audio: "trim" });
  await check(unavailable, "lipsync3d");
  for (const type of ["localskeleton", "moveset"]) await check(unavailable, type);
  for (const type of ["spellforge", "livingworlds"]) await check(unavailable, type);
  await check(null, "lipsync", {}, { audio: "tts", audio2: "tts" });
  for (const type of ["qr", "lettering"]) await check(drawing, type);
  await check(drawing, "qr", { look: "plain", codeColor: "#112233" });
  for (const [port, source] of [["background", "image"], ["material", "image"], ["look", "text"], ["codeTexture", "choice"]]) {
    await check(drawing, "qr", { look: "plain" }, { [port]: source });
  }
  assert.match(await check(drawing, "render3d", { mode: "image" }), /WebGL 2/);
  await check(encoder, "render3d", { mode: "video" });
  await check(encoder, "render3d", { mode: "image" }, { mode: "text" });
  await check(encoder, "combine", { dedup: false }, { dedup: "text" });
  await check(encoder, "trim", {}, { audio: "music" });
  await check(encoder, "lipsync", {}, { audio: "tts" });
  for (const type of ["particles", "animate2d", "transitionimage", "transitionvideo", "vlettering", "mixaudio",
    "trimvideo", "overlayvideo", "vframes", "combine", "depthshift", "soundtrack", "extractaudio"]) await check(encoder, type);
  assert.deepEqual(seen, new Set(Object.keys(MEDIA_TEXT_PORTS)));
  for (const type of Object.values(GAME_INPUTS)) await check(null, type);
  await check(unavailable, "skeleton");
});

test("Speech checks sample conversion only for inline voices and audio the SDK cannot cut itself", async t => {
  setEnv(t, { PATH: "", HOME: await scratch(t) });
  const model = "voxtral-mini-tts-3-0";
  const catalog = { audio: [
    { id: "heygen/heygen-voice", supported_parameters: { reference_audio_url: {} } },
    { id: "inline", supported_parameters: { reference_audio: {} } },
  ] };
  const sample = media("tts", { model }, { audio: "aupload" });
  assert.equal(hasSpeechSample(undefined), false);
  assert.equal(hasSpeechSample(media("trim", {}, { audio: "tts" })), false);
  assert.equal(hasSpeechSample(sample), true);
  sample.nodes[1].name = "Voice sample";
  const wav = await readFile(new URL("./fixtures/sdk/nn-tone.wav", import.meta.url));
  const pcm = "data:audio/wav;base64," + wav.toString("base64");
  const compressed = "data:audio/ogg;base64,T2dnUw==";
  const check = async (graph, inputs) => (await makerRefusals(graph, { inputs, catalog })).map(r => r.code);
  assert.deepEqual(await check(media("tts", { model })), []);
  for (const model of ["f5-tts", "heygen/heygen-voice"]) {
    assert.deepEqual(await check(media("tts", { model }, { audio: "music" })), []);
  }
  assert.deepEqual(await check(media("tts", { model: "inline" }, { audio: "music" })), [encoder]);
  assert.deepEqual(await check(sample, { Voice_sample: pcm }), []);
  const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
  const longPcm = Buffer.from(emptyWav(31 * 8000, 1, 8000).bytes).toString("base64");
  assert.deepEqual(await check(sample, { Voice_sample: "data:audio/wav;base64," + longPcm }), []);
  assert.deepEqual(await check(sample, { Voice_sample: compressed }), [encoder]);
  sample.nodes[1].fields.audio = pcm;
  assert.deepEqual(await check(sample), []);
  assert.deepEqual(await check(sample, { "Voice sample": "https://media.example.test/clip.wav" }), [encoder]);
  assert.equal(sample.nodes[1].fields.audio, pcm);
  sample.nodes[1].fields = { optional: true, audio: compressed };
  assert.deepEqual(await check(sample, { Voice_sample: "" }), []);
  assert.deepEqual(await check(sample, { Voice_sample: "  " }), []);
  sample.nodes[1].fields = { audio: pcm };
  // Trim supplies PCM, but its own input still needs a decoder when compressed.
  sample.nodes.push({ id: "cut", type: "trim", fields: { length: 1 } });
  sample.links[0].from.node = "cut";
  sample.links.push({ from: { node: "audio", port: "audio" }, to: { node: "cut", port: "audio" } });
  assert.deepEqual(await check(sample), []);
  assert.deepEqual(await check(sample, { Voice_sample: compressed }), [encoder]);
  // A WAV wrapper with an unsupported codec is not proof of PCM.
  wav.writeUInt16LE(6, wav.indexOf("fmt ") + 8);
  assert.deepEqual(await check(sample, { Voice_sample: "data:audio/wav;base64," + wav.toString("base64") }), [encoder]);
});

test("a hosted price and sale refuse a failed local renderer before starting any provider call", async t => {
  setEnv(t, { PATH: "", ...withoutChrome(await scratch(t)) });
  let requests = 0;
  const fetch = () => { requests++; throw Error("unexpected request"); };
  for (const [workflowGraph, code] of [[media("lettering", { text: "Hello" }), drawing], [media("particles"), encoder]]) {
    const args = { graph: workflowGraph };
    const result = await computePrice(args, { baseUrl, fetch, paid: true });
    assert.equal(result.safety.ok, false);
    assert.ok(result.safety.refusals.some(r => r.code === code), JSON.stringify(result.safety));
    const sale = createWorkflowSale({ catalogsFor: async () => ({}) });
    const registry = { prepareRunNoodle: async () => ({ workflowGraph, catalogs: {} }) };
    await assert.rejects(sale.prepare({ registry, name: "run_noodle", args }, { terms: TERMS.EXACT }), refused(code));
    const local = await computePrice(args, { baseUrl, fetch, hosted: false });
    assert.equal(local.safety.ok, true);
  }
  assert.equal(requests, 0);
});

test("local drawing uses isolated SDK probes and can never satisfy a maker sandbox check", { skip: process.platform === "win32" }, async t => {
  const dir = await scratch(t), launcher = join(dir, "chrome"), starts = join(dir, "starts");
  await writeFile(launcher, '#!/bin/sh\necho "$*" >> "$TEST_LAUNCHES"\nsleep 0.08\necho PRIVATE >&2\nexit 1\n', { mode: 0o700 });
  setEnv(t, { NANOODLE_CHROME: launcher, NANOODLE_CHROME_NO_SANDBOX: "1", TEST_LAUNCHES: starts, TMPDIR: dir });
  const card = media("lettering", { text: "UNTRUSTED-BYTES" });
  await assert.rejects(withHostedRun(() => makerRefusals(card), 10), { code: "HOSTED_RUN_TIMEOUT" });
  const checks = await Promise.all(Array.from({ length: 5 }, () => makerRefusals(card)));
  checks.push(await makerRefusals(media("qr")), await makerRefusals(media("render3d")));
  assert.ok(checks.every(([r]) => r.code === drawing && !r.message.includes("PRIVATE") && !r.message.includes(dir)));
  assert.equal((await makerRefusals(graph("draw2d")))[0].code, unavailable);
  delete process.env.NANOODLE_CHROME_NO_SANDBOX;
  assert.equal((await makerRefusals(graph("draw2d")))[0].code, unavailable);
  const calls = (await readFile(starts, "utf8")).trim().split("\n");
  assert.equal(calls.length, 3); // trusted 2D and WebGL, then the sandbox
  assert.doesNotMatch(calls.join(" "), /UNTRUSTED-BYTES/);
  assert.doesNotMatch(calls[2], /--no-sandbox/);
  assert.ok(!(await readdir(dir)).some(name => /^nanoodle-(?:game|page)-/.test(name)));
});

test("a working ffmpeg, required filters, ffprobe and actual H.264 encoding are checked independently", { skip: process.platform === "win32" }, async t => {
  const dir = await scratch(t), program = join(dir, "ffmpeg"), starts = join(dir, "starts");
  setEnv(t, { PATH: dir, ...withoutChrome(dir), TEST_LAUNCHES: starts });
  await writeFile(program, `#!/bin/sh
echo "$2" >> "$TEST_LAUNCHES"
case "$2" in
  -filters) echo ' ... select V->V
 ... fps V->V
 ... aresample A->A
 ... scale V->V' ;;
  -encoders) echo ' V..... libx264 H.264
 V..... mjpeg MJPEG
 A..... pcm_s16le PCM' ;;
  *) echo PRIVATE >&2 ; exit 1 ;;
esac
`, { mode: 0o700 });
  const check = (type, fields, sources) => makerRefusals(media(type, fields, sources));
  const results = await Promise.all(Array.from({ length: 7 }, () => check("extractaudio")));
  assert.ok(results.every(r => !r.length));
  assert.deepEqual((await readFile(starts, "utf8")).trim().split("\n"), ["-filters", "-encoders"]);
  assert.match((await check("vframes"))[0].message, /ffprobe/);
  const speech = () => check("tts", { model: "voxtral-mini-tts-3-0" }, { audio: "music" });
  assert.match((await speech())[0].message, /ffprobe/);
  const ffprobe = join(dir, "ffprobe");
  await writeFile(ffprobe, "#!/bin/sh\necho PRIVATE\n", { mode: 0o700 });
  assert.match((await check("vframes"))[0].message, /ffprobe/);
  await writeFile(ffprobe, "#!/bin/sh\necho 'ffprobe version 7.0.2'\n");
  await utimes(ffprobe, 1, 1);
  assert.deepEqual(await speech(), []);
  assert.deepEqual(await check("vframes"), []);
  assert.match((await check("transitionvideo"))[0].message, /xfade/);
  assert.match((await check("mixaudio"))[0].message, /pcm_f32le/);
  const [refusal] = await check("depthshift");
  assert.equal(refusal.code, encoder);
  assert.match(refusal.message, /H\.264/);
  assert.doesNotMatch(refusal.message, /PRIVATE/);
  await writeFile(program, (await readFile(program, "utf8")).replace("exit 1", "exit 0")
    .replace(" ... fps", " ... xfade VV->V\n ... tpad V->V\n ... fps"));
  await utimes(program, 1, 1);
  assert.deepEqual(await check("depthshift"), []);
  assert.match((await check("transitionvideo", {}, { video: "tvideo", video2: "ivideo" }))[0].message, /acrossfade/);
  assert.deepEqual(await check("transitionvideo", {}, { video: "depthshift", video2: "depthshift" }), []);
  assert.match((await check("vlettering", { finish: "patch" }))[0].message, /Canvas 2D/);
  assert.match((await check("vlettering", { finish: "neon" }))[0].message, /WebGL 2/);
  assert.match((await check("vlettering", {}, { finish: "text" }))[0].message, /WebGL 2/);
  await writeFile(program, (await readFile(program, "utf8")).replace("pcm_s16le", "aac"));
  assert.match((await speech())[0].message, /pcm_s16le encoder/);
});

test("no hosted maker can opt out of its sandbox, including on trusted HTTP listeners", async t => {
  setEnv(t, { NANOODLE_CHROME_NO_SANDBOX: "1" });
  for (const type of ["game", "draw2d", "build3d", "spellforge", "livingworlds"]) {
    const [r] = await makerRefusals(graph(type));
    assert.equal(r.code, unavailable);
    assert.match(r.message, /sandboxed Chromium/);
  }
  assert.deepEqual(await makerRefusals(graph("motiondirector")), []);
  assert.deepEqual(await makerRefusals(graph("artdirector")), []);

  const dir = await scratch(t);
  await writeFile(join(dir, "craft.json"), JSON.stringify(graph("draw2d")));
  const saved = { name: "craft", arguments: {} };
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; throw Error("unexpected request"); });
  const opts = { dirs: [dir], baseUrl, apiKey: "test-key", log() {}, outDir: dir };
  for (const settings of [{ remote: true }, { remote: true, allowUnsafeGraphs: true }, { hosted: true }]) {
    const reg = await loadTools({ ...opts, ...settings });
    await assert.rejects(reg.prepareCall(saved), refused(unavailable));
    await assert.rejects(reg.callTool(saved), refused(unavailable));
    await assert.rejects(reg.prepareRunNoodle(args, { remote: false, hosted: false }), refused(unavailable));
    await assert.rejects(reg.callTool(custom), refused(unavailable));
  }
  assert.equal(requests, 0);
  // Stdio keeps the SDK's own policy. Checking a saved tool does not run it.
  const local = await loadTools(opts);
  assert.equal((await local.prepareCall(saved)).tool.name, "craft");
});

test("a hosted price check and a sale refuse before any payment when the sandbox is disabled", async t => {
  setEnv(t, { NANOODLE_CHROME_NO_SANDBOX: "1" });
  let sent = 0;
  const fetch = async (_url, init) => {
    if (init?.method === "POST") { sent++; throw Error("unexpected provider call"); }
    return Response.json({ data: chat });
  };
  t.mock.method(globalThis, "fetch", fetch);
  const hasRefusal = r => r.some(x => x.code === unavailable);
  const dir = await scratch(t);
  for (const settings of [{ remote: true }, { hosted: true }, {}]) {
    const registry = await loadTools({ dirs: [dir], baseUrl, ...settings, outDir: dir, log() {} });
    const free = await registry.callTool({ name: "price_noodle", arguments: args });
    const local = !settings.remote && !settings.hosted;
    assert.equal(free.structuredContent.thisServer.ok, local);
    assert.equal(hasRefusal(free.structuredContent.thisServer.refusals), !local);
  }
  const price = await computePrice(args, { baseUrl, fetch, paid: true });
  assert.equal(price.safety.ok, false);
  assert.ok(hasRefusal(price.safety.refusals));

  // A paid sale rechecks the host even when given a custom registry.
  const sale = createWorkflowSale({ catalogsFor: async () => ({ chat }) });
  const call = { registry: { prepareRunNoodle: async () => ({ workflowGraph: args.graph, catalogs: { chat } }) }, name: custom.name, args };
  await assert.rejects(sale.prepare(call, { terms: TERMS.EXACT }), refused(unavailable));
  const market = createWorkflowRunner({ apiKey: "test-key", baseUrl, fetch, budgetUsd: 100 });
  const result = await market.price(args);
  assert.equal(result.ok, false);
  assert.ok(hasRefusal(result.refusals));
  await assert.rejects(market.run({ pricing: { boundGraph: args.graph }, inputs: {}, outDir: dir }), refused(unavailable));
  assert.equal(sent, 0);
});

test("video game ports need both ffmpeg and ffprobe, only when wired into Game", async t => {
  setEnv(t, { PATH: "", ...withoutChrome(await scratch(t)), NANOODLE_CHROME_NO_SANDBOX: undefined });
  const g = graph("game");
  g.nodes.unshift({ id: "v", type: "tvideo" });
  const to = { node: "result", port: "vid12" };
  g.links.push({ from: { node: "v", port: "video" }, to });
  assert.equal((await makerRefusals(g))[0].code, "MAKER_VIDEO_UNAVAILABLE");
  to.port = "image2";
  assert.equal((await makerRefusals(g))[0].code, unavailable);
});

test("free readiness checks share a launch and never expose its diagnostics", { skip: process.platform === "win32" }, async t => {
  const dir = await scratch(t), launcher = join(dir, "chrome"), hits = join(dir, "starts");
  await writeFile(launcher, '#!/bin/sh\necho start >> "$TEST_LAUNCHES"\nsleep 0.15\necho PRIVATE-DIAGNOSTIC >&2\nexit 1\n', { mode: 0o700 });
  setEnv(t, { NANOODLE_CHROME: launcher, NANOODLE_CHROME_NO_SANDBOX: undefined, TEST_LAUNCHES: hits });
  // A cancelled caller does not stop the check for others.
  await assert.rejects(withHostedRun(() => makerRefusals(graph("game")), 10), { code: "HOSTED_RUN_TIMEOUT" });
  const checks = await Promise.all(Array.from({ length: 12 }, () => makerRefusals(graph("game"))));
  checks.push(await makerRefusals(graph("draw2d")));
  assert.ok(checks.every(([r]) => r.code === unavailable && !r.message.includes("PRIVATE-DIAGNOSTIC") && !r.message.includes(dir)));
  assert.equal(await readFile(hits, "utf8"), "start\n");
  // A 3D step uses different flags and needs its own check.
  assert.equal((await makerRefusals(graph("build3d")))[0].code, unavailable);
  assert.equal((await makerRefusals(graph("animated")))[0].code, unavailable);
  const game3d = graph("game");
  game3d.links.push({ from: { node: "model", port: "model" }, to: { node: "result", port: "mesh2" } });
  assert.equal((await makerRefusals(game3d))[0].code, unavailable);
  assert.equal(await readFile(hits, "utf8"), "start\nstart\n");
  // An in-place Chromium update must not reuse the old binary's status.
  await utimes(launcher, 1, 1);
  assert.equal((await makerRefusals(game3d))[0].code, unavailable);
  assert.equal(await readFile(hits, "utf8"), "start\nstart\nstart\n");
});

test("a stuck cleanup cannot hold the shared probe or prevent a later retry", async t => {
  const cleanup = Promise.withResolvers();
  // Keep the event loop alive for the abort signal. A broken deadline will
  // report the late success, which should never escape to a quote.
  const fallback = setTimeout(cleanup.resolve, 3_000);
  t.after(() => { clearTimeout(fallback); cleanup.resolve(); });
  let starts = 0, firstSignal;
  const check = cacheBrowserProbe(async (_three, signal) => {
    if (++starts > 1) return true;
    firstSignal = signal;
    try { return true; } finally { await cleanup.promise; }
  }, { timeoutMs: 50, cacheMs: 0 });
  const run = () => check(false, "browser", 1);
  assert.deepEqual(await Promise.all([run(), run(), run()]), [false, false, false]);
  assert.equal(starts, 1);
  assert.ok(firstSignal.aborted);
  assert.equal(await run(), true);
  assert.equal(starts, 2);
});

test("a browser helper inheriting stderr cannot delay refusal or profile cleanup", { skip: process.platform === "win32" }, async t => {
  const dir = await scratch(t), launcher = join(dir, "chrome");
  // A crash reporter can outlive Chromium. Only stderr stays open. Release
  // the helper explicitly after checking the caller got its answer.
  await writeFile(launcher, `#!/bin/sh
echo start >> "$TEST_CONTROL/starts"
(
  i=0
  while [ ! -e "$TEST_CONTROL/release" ] && [ "$i" -lt 200 ]; do
    sleep 0.05
    i=$((i+1))
  done
  touch "$TEST_CONTROL/done"
) 3>&- 4>&- &
exit 1
`, { mode: 0o700 });
  const url = new URL("../src/maker-host.mjs", import.meta.url);
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", `
      import { makerRefusals } from ${JSON.stringify(url.href)};
      const run = () => makerRefusals({ nodes: [{ id: "g", type: "game" }], links: [] });
      console.log(JSON.stringify((await Promise.all([run(), run()])).map(([r]) => r.code)));
    `], { env: { PATH: process.env.PATH, NANOODLE_CHROME: launcher, TEST_CONTROL: dir, HOME: dir, TMPDIR: dir } });
    assert.deepEqual(JSON.parse(stdout), [unavailable, unavailable]);
    assert.equal(await readFile(join(dir, "starts"), "utf8"), "start\n");
    const files = await readdir(dir);
    assert.ok(!files.includes("done"), "the answer waited for an inherited pipe");
    assert.ok(!files.some(name => name.startsWith("nanoodle-game-")), "the temporary profile survived cleanup");
  } finally {
    await writeFile(join(dir, "release"), "");
    for (let i = 0; i < 100 && !(await readdir(dir)).includes("done"); i++) await delay(20);
  }
});

test("hosted makers and media share one queue, stop waiting at their deadline and release their slot on error", async t => {
  setEnv(t, { NANOODLE_CHROME_NO_SANDBOX: undefined });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const first = withMakerSlot(graph("draw2d"), async options => {
    assert.equal(options.maxConcurrency, 1);
    started.resolve();
    await release.promise;
    throw Error("model stopped");
  }, { maxConcurrency: 42 });
  await started.promise;
  const controller = new AbortController(), log = [];
  const queued = n => withMakerSlot(n % 2 ? graph("build3d") : media("transitionvideo"), options => {
    assert.equal(options.maxConcurrency, 1);
    log.push(n);
  }, { signal: n === 2 ? controller.signal : undefined });
  const a = queued(1), b = queued(2), c = queued(3), d = queued(4);
  await assert.rejects(queued(5), refused("MAKER_HOST_BUSY"));
  assert.equal((await makerRefusals(graph("game")))[0].code, "MAKER_HOST_BUSY");
  assert.equal((await makerRefusals(media("particles")))[0].code, "MAKER_HOST_BUSY");
  controller.abort(Error("deadline"));
  await assert.rejects(b, /deadline/);
  const next = queued(6);
  // A data-only graph still runs immediately with the normal settings.
  const original = { maxConcurrency: 12 };
  await withMakerSlot(graph("motiondirector"), opts => assert.equal(opts, original), original);
  assert.deepEqual(log, []);
  release.resolve();
  await assert.rejects(first, /model stopped/);
  await Promise.all([a, c, d, next]);
  assert.deepEqual(log, [1, 3, 4, 6]);
  await assert.rejects(queued(2), /deadline/);
  await queued(7);
  assert.deepEqual(log, [1, 3, 4, 6, 7]);
});
