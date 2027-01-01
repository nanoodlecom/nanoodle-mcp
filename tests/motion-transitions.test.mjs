// The renderers need no credentials. All Director replies are scripted in memory.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { attachEstimates, loadTools } from "../src/tools.mjs";
import { BUILDER, chat, diff, graph, modelFreeFilm } from "./fixtures/motion.mjs";
import { createWorkflowSale, TERMS } from "../src/sale/workflow-sale.mjs";

const sdk = import.meta.resolve("nanoodle");
const { findChromium } = await import(new URL("./chromium.mjs", sdk));
const { findProgram } = await import(new URL("./ffmpeg.mjs", sdk));
const film = (type, fields = {}) => ({ v: 1, nodes: [{ id: "film", name: "Film", type, fields }], links: [] });

async function scratch(t) {
  const dir = await mkdtemp(join(tmpdir(), "mcp-transition-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function checkFilm(result, dir, frames = 24) {
  const path = result.content.find(c => c.text?.startsWith("Film: saved "))?.text.slice("Film: saved ".length);
  assert.ok(path, JSON.stringify(result.content).slice(0, 500));
  assert.equal(dirname(path), dir);
  assert.match(path, /\.mp4$/);
  assert.equal(result.content.at(-1).text, "cost: $0.0000");
  const { stdout } = await promisify(execFile)("ffprobe",
    ["-v", "error", "-show_entries", "stream=codec_name,width,height,nb_frames", "-of", "json", path]);
  assert.deepEqual(JSON.parse(stdout).streams, [{ codec_name: "h264", width: 960, height: 960, nb_frames: String(frames) }]);
  return path;
}

// White rectangles in transparent 40 × 40 PNGs. The second covers the upper
// left quarter of each dimension, the third the bottom right 20 × 10 pixels.
const white = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAYAAACM/rhtAAAAQUlEQVR4nO3OMQEAIAzAsPk3DRJ25ICjUZA5n5vXgU1BVVAVVAVVQVVQFVQFVUFVUBVUBVVBVVAVVAVVQVVQFVQXAJzoabnNs3sAAAAASUVORK5CYII=";
const first = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAYAAACM/rhtAAAAKUlEQVR4nO3OQQ0AAAgEoOtfWiv4UzdIQGooWwQFBQUFjwcBAAAA4K0GzieOgP4nK68AAAAASUVORK5CYII=";
const last = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACgAAAAoCAYAAACM/rhtAAAAKElEQVR4nO3OIQEAAAgDsPcvDeYREIgtwRIAAAAAoOaYoKCgoODz4ALuCx0O6EYuXgAAAABJRU5ErkJggg==";

function wire(g, port, type, fields) {
  const picture = type === "upload";
  g.nodes.unshift({ id: port, name: port, type, fields });
  g.links.push({ from: { node: port, port: picture ? "image" : "text" }, to: { node: "film", port } });
  return g;
}

test("local settings keep motion fallbacks for partial plans and offer picture fit with an end picture", async t => {
  const dir = await scratch(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: chat }));
  const registry = await loadTools({ dirs: [], outDir: dir, apiKey: null, baseUrl: "http://127.0.0.1:9", log() {} });
  async function fields(graph) {
    const { wf } = await registry.prepareRunNoodle({ graph });
    return wf.settings.filter(s => s.nodeId === "film").map(s => s.field);
  }
  const keys = ["path", "size", "travel"];
  const controls = async graph => (await fields(graph)).filter(k => keys.includes(k));
  const animation = () => film("animate2d", { path: "orbit", size: "39", travel: "12.5", plan: '{"size":65}' });
  assert.deepEqual(await controls(animation()), keys);
  assert.deepEqual(await controls(wire(animation(), "plan", "text", { text: '{"size":65}' })), keys);
  assert.deepEqual(await controls(wire(animation(), "plan", "choice", { options: 'orbit\n{"size":65}' })), keys);
  assert.deepEqual(await controls(wire(animation(), "plan", "choice", { options: "orbit\nbounce" })), ["size", "travel"]);
  assert.deepEqual(await controls(wire(animation(), "plan", "motiondirector", { model: BUILDER, prompt: "Move" })), []);
  assert.ok(!(await fields(film("particlemorph"))).includes("morphFit"));
  for (const optional of [true, false]) {
    const options = await fields(wire(film("particlemorph"), "image2", "upload", { image: last, optional }));
    assert.ok(options.includes("morphFit"));
    assert.ok(options.includes("fit"), "Ink keeps its own crop setting");
    assert.equal(options.includes("word"), optional);
  }
  assert.ok(fetch.mock.calls.every(({ arguments: [, init] }) => (init?.method ?? "GET") === "GET"));
});

async function controlPreflight(t) {
  const dir = await scratch(t);
  const baseUrl = "http://127.0.0.1:9";
  const unexpected = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const method = init?.method ?? url?.method ?? "GET";
    const endpoint = url?.url ?? String(url);
    if (method !== "GET" || endpoint !== baseUrl + "/api/v1/models?detailed=true") {
      unexpected.push({ method, endpoint });
      throw Error("unexpected request");
    }
    return Response.json({ data: chat });
  });
  t.after(() => assert.deepEqual(unexpected, []));
  const registry = await loadTools({ dirs: [], outDir: dir, apiKey: "test-key", baseUrl, log() {} });
  async function check(g, expected, inputs) {
    g.nodes.unshift({ id: "writer", type: "llm", fields: { model: BUILDER, prompt: "Describe a movement" } });
    await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { graph: g, inputs } }),
      { code: "invalid-setting", ...expected });
  }
  return {
    rejects: (g, message, inputs) => check(g, { nodeId: "film", message }, inputs),
    accepts(g) {
      // Stop after the film passes preflight, before any model has to run.
      g.nodes.push({ id: "stop", type: "particles", fields: { effect: "invalid" } });
      return check(g, { nodeId: "stop" });
    },
  };
}

test("invalid animation controls stop a local graph before an earlier model can be called", async t => {
  const preflight = await controlPreflight(t);
  for (const [g, problem] of [
    [film("animate2d", { path: "climb", plan: { size: 65 } }), /Choose drift/],
    [film("animate2d", { size: 0, plan: "bounce" }), /Set size/],
    [wire(film("animate2d", { size: -1, travel: 46 }), "plan", "text", { text: '{"size":65}' }), /Set travel/],
    [wire(film("particlemorph", { fit: "cover" }), "image2", "upload", { image: last }), /Auto-fit both/],
  ]) {
    await preflight.rejects(g, problem);
  }
});

test("run_noodle rejects a full Motion Director plan on active single-value controls before any model call", async t => {
  const preflight = await controlPreflight(t);
  function directed(port, fields) {
    const target = port === "fit" ? "particlemorph" : "animate2d";
    return wire(film(target, fields), port, "motiondirector", { model: BUILDER, prompt: "Move", target });
  }
  for (const [port, problem, override] of [
    ["path", /Choose drift/, "orbit"], ["size", /Set size/, 65], ["travel", /Set travel/, 0],
  ]) {
    await t.test(port, async () => {
      await preflight.rejects(directed(port), problem);
      await preflight.rejects(directed(port, { plan: { cycles: 2 } }), problem);
      await preflight.accepts(directed(port, { plan: { [port]: override } }));
    });
  }
  await t.test("fit", async () => {
    const optional = () => wire(directed("fit"), "image2", "upload", { optional: true });
    await preflight.rejects(wire(directed("fit"), "image2", "upload", { image: last }), /Auto-fit both/);
    await preflight.rejects(optional(), /Auto-fit both/, { image2: last });
    await preflight.accepts(optional());
    await preflight.accepts(directed("fit"));
  });
  await t.test("only the chosen image effect reads its picture control", async () => {
    const control = (effect, port) => {
      const filmStep = film("transitionimage", { effect });
      wire(filmStep, port, "motiondirector", { model: BUILDER, prompt: "Move", target: effect });
      return wire(filmStep, "image2", "upload", { image: last });
    };
    await preflight.rejects(control("particlemorph", "morphFit"), /Auto-fit both/);
    await preflight.rejects(control("inktransition", "fit"), /Fit picture/);
    await preflight.accepts(control("particlemorph", "fit"));
    await preflight.accepts(control("inktransition", "morphFit"));
  });
});

// Sample decoded frames. Allow two pixels of antialiasing and compression
// error on a 96 × 96 grid instead of tying the test to a particular encoder.
async function checkBounds(file, expected) {
  const { stdout } = await promisify(execFile)("ffmpeg", ["-v", "error", "-i", file,
    "-vf", "scale=96:96", "-f", "rawvideo", "-pix_fmt", "gray", "-"], { encoding: "buffer" });
  assert.equal(stdout.length, 24 * 96 * 96);
  for (const [frame, cx, cy, width, height] of expected) {
    let x0 = 96, x1 = 0, y0 = 96, y1 = 0;
    for (let y = 0; y < 96; y++) for (let x = 0; x < 96; x++) {
      if (stdout[(frame * 96 + y) * 96 + x] < 128) continue;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x + 1);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y + 1);
    }
    const actual = [(x0 + x1) / 2, (y0 + y1) / 2, x1 - x0, y1 - y0];
    const want = [cx, cy, width, height];
    assert.ok(actual.every((n, i) => Math.abs(n - want[i]) <= 2), `frame ${frame}, expected ${want}, saw ${actual}`);
  }
}

test("local MP4s preserve orbit and travel under a partial plan and fit both pictures independently", async t => {
  if (!await findChromium() || !await findProgram("ffmpeg") || !await findProgram("ffprobe")) {
    return t.skip("requires Chromium, ffmpeg and ffprobe");
  }
  const dir = await scratch(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected request"); });
  const registry = await loadTools({ dirs: [], outDir: dir, apiKey: null, log() {} });
  const render = async graph => checkFilm(await registry.callTool({ name: "run_noodle", arguments: { graph } }), dir);
  const movie = { duration: 1, aspect: "1:1", backdrop: "solid", color: "#000000" };
  const orbit = film("animate2d", { ...movie, path: "orbit", size: 39, travel: 12.5, cycles: 4, plan: "still" });
  wire(orbit, "image", "upload", { image: white });
  wire(orbit, "plan", "text", { text: '{"size":65}' });
  // 65% of 96 is 62.4. The orbit moves 12.5% of the frame in each direction.
  await checkBounds(await render(orbit), [[0, 60, 48, 62, 62], [6, 48, 60, 62, 62], [12, 36, 48, 62, 62]]);
  const morph = film("particlemorph", { ...movie, playback: "once" });
  wire(morph, "image", "upload", { image: first });
  wire(morph, "image2", "upload", { image: last });
  await checkBounds(await render(morph), [[0, 19, 19, 19, 19], [23, 67, 77, 38, 19]]);
  wire(morph, "fit", "text", { text: "auto" });
  await checkBounds(await render(morph), [[0, 48, 48, 77, 77], [23, 48, 48, 77, 38]]);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a saved and an inline Transition image feed Transition video with no key or model calls", async t => {
  if (!await findChromium() || !await findProgram("ffmpeg") || !await findProgram("ffprobe")) {
    return t.skip("requires Chromium, ffmpeg and ffprobe");
  }
  const dir = await scratch(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected request"); });
  const morph = film("transitionimage", { effect: "particlemorph", duration: 1, aspect: "1:1", playback: "once", plan: { scatter: 55 } });
  morph.nodes.unshift({ id: "word", type: "text", name: "Title", fields: { text: "" } });
  morph.links.push({ from: { node: "word", port: "text" }, to: { node: "film", port: "word" } });
  await writeFile(join(dir, "sparks.json"), JSON.stringify(morph));
  const registry = await loadTools({ dirs: [dir], outDir: dir, apiKey: null, log() {} });
  const tool = registry.listTools().find(t => t.name === "sparks");
  assert.match(tool.description, /spends no credit/);
  assert.ok(tool.inputSchema.properties.Title);
  const first = await checkFilm(await registry.callTool({ name: "sparks", arguments: { Title: "GLOW" } }), dir);
  const ink = film("transitionimage", { effect: "inktransition", aspect: "1:1", plan: '{"direction":"center","duration":1,"playback":"once"}' });
  const second = await checkFilm(await registry.callTool({ name: "run_noodle", arguments: { graph: ink } }), dir);
  const joined = film("transitionvideo", { effect: "wipeleft", duration: 0.5 });
  for (const [id, port] of [["First", "video"], ["Second", "video2"]]) {
    joined.nodes.unshift({ id, name: id, type: "vupload", fields: {} });
    joined.links.push({ from: { node: id, port: "video" }, to: { node: "film", port } });
  }
  const result = await registry.callTool({ name: "run_noodle", arguments: { graph: joined, inputs: { First: first, Second: second } } });
  await checkFilm(result, dir, 45);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a malformed target stops local and hosted workflows before even a prompt writer runs", async t => {
  const dir = await scratch(t);
  const g = graph("motiondirector", { target: null });
  g.nodes.unshift({ id: "writer", type: "llm", fields: { model: BUILDER, prompt: "Describe a movement" } });
  g.links.push({ from: { node: "writer", port: "text" }, to: { node: "result", port: "prompt" } });
  await writeFile(join(dir, "invalid.json"), JSON.stringify(g));
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected request"); });
  const sale = createWorkflowSale({ catalogsFor: async () => ({ chat }) });
  for (const mode of [{}, { remote: true, hosted: true }, { remote: true, allowUnsafeGraphs: true }]) {
    const registry = await loadTools({ dirs: [dir], outDir: dir, apiKey: "test-key", log() {}, ...mode });
    const call = (name, args) => registry.callTool({ name, arguments: args });
    const saved = { name: "invalid", arguments: {} };
    if (mode.remote) {
      assert.ok(!registry.listTools().some(t => t.name === "invalid"));
    } else {
      await assert.rejects(registry.prepareCall(saved), /fields\.target/);
      await assert.rejects(registry.priceSavedCall(saved), /fields\.target/);
      await assert.rejects(registry.callTool(saved), /fields\.target/);
      const price = await call("price_noodle", { graph: "invalid" });
      assert.equal(price.structuredContent.thisServer.ok, false);
    }
    for (const target of [null, "", "  ", false, "bad", ["inktransition"], ["particlemorph"], ["animate2d"], new String("animate2d")]) {
      const args = { graph: structuredClone(g) };
      args.graph.nodes[1].fields.target = target;
      const { structuredContent: price } = await call("price_noodle", args);
      assert.equal(price.thisServer.ok, false);
      assert.match(price.thisServer.refusals[0].message, /fields\.target/);
      assert.equal(price.pricing, null);
      await assert.rejects(registry.prepareRunNoodle(args), /fields\.target/);
      await assert.rejects(call("run_noodle", args), /fields\.target/);
      await assert.rejects(sale.prepare({ registry, name: "run_noodle", args }, { terms: TERMS.EXACT }), /fields\.target/);
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("an invalid saved Director gets no forecast and leaves other tools and the model guide available", async t => {
  const dir = await scratch(t);
  for (const [name, target] of [["invalid", null], ["orbit", undefined], ["ink", "inktransition"], ["morph", "particlemorph"]]) {
    await writeFile(join(dir, name + ".json"), JSON.stringify(graph("motiondirector", { target, plan: "{}" })));
  }
  const baseUrl = "https://fixture.invalid";
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: chat }));
  const registry = await loadTools({ dirs: [dir], outDir: dir, apiKey: "test-key", baseUrl, log() {} });
  await attachEstimates(registry, { baseUrl, fetch });
  const tools = registry.listTools();
  for (const name of ["orbit", "ink", "morph"]) {
    assert.ok(tools.some(t => t.name === name));
    assert.ok(registry.estimates[name].priced > 0);
  }
  assert.equal(registry.estimates.invalid, undefined);
  const guide = await registry.callTool({ name: "noodle_guide", arguments: { node_type: "motiondirector" } });
  assert.ok(guide.structuredContent.models.some(m => m.id === BUILDER));
  assert.equal(guide.structuredContent.nodeTypes.find(n => n.type === "motiondirector").allowed, true);
  assert.ok(fetch.mock.calls.every(({ arguments: [, init] }) => (init?.method ?? "GET") === "GET"));
});

test("only a string prompt can be supplied via Director inputs, and target stays a graph setting", async t => {
  const dir = await scratch(t);
  const g = graph("motiondirector");
  await writeFile(join(dir, "orbit.json"), JSON.stringify(g));
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected request"); });
  const registry = await loadTools({ dirs: [dir], outDir: dir, apiKey: "test-key", log() {} });
  for (const inputs of [{ target: "inktransition" }, { "Result.target": "particlemorph" },
    { Result: ["move"] }, { Result: new String("move") }, { Result: null }, { Result: false }]) {
    const issue = /unknown input|must be a string/i;
    await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { graph: g, inputs } }), issue);
    await assert.rejects(registry.callTool({ name: "orbit", arguments: inputs }), issue);
    await assert.rejects(registry.prepareCall({ name: "orbit", arguments: inputs }), issue);
    await assert.rejects(registry.priceSavedCall({ name: "orbit", arguments: inputs }), issue);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("run_noodle edits the three Motion Director plan formats with one chat each", async t => {
  const dir = await scratch(t);
  let requests = 0, content;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    if (init?.method !== "POST") return Response.json({ data: chat });
    requests++;
    return Response.json({ choices: [{ message: { content } }], cost: 0.0001 });
  });
  const registry = await loadTools({ dirs: [], outDir: dir, apiKey: "test-key", baseUrl: "http://127.0.0.1:9", log() {} });
  const run = graph => registry.callTool({ name: "run_noodle", arguments: { graph } });
  for (const [target, key, before, after] of [
    ["animate2d", "path", "drift", "orbit"],
    ["particlemorph", "scatter", 83, 55],
    ["inktransition", "detail", 74, 42],
  ]) {
    const line = value => '  "' + key + '": ' + JSON.stringify(value) + ",";
    content = diff("motion.json", line(before), line(after));
    const sent = requests;
    const result = await run(graph("motiondirector", { target, plan: "{}" }));
    assert.equal(requests, sent + 1, target);
    const plan = JSON.parse(result.content.find(c => c.text?.startsWith("{")).text);
    assert.equal(plan[key], after);
    if (target !== "animate2d") {
      assert.equal(plan.duration, 8);
      assert.equal(plan.path, undefined);
    }
  }
  // An incompatible director and renderer must fail before the chat.
  const wrong = graph("motiondirector", { target: "inktransition", plan: "{}" });
  wrong.nodes.push(...film("particlemorph").nodes);
  wrong.links.push({ from: { node: "result", port: "text" }, to: { node: "film", port: "plan" } });
  await assert.rejects(run(wrong), /matching animation/);
  assert.equal(requests, 3);
});

// From motion-answers.json (answers-with-small-mistakes). A wrong line count is
// repairable only when the closing fence confirms the reply is complete.
const turn = '   "tilt": 0,\n-  "cycles": 1,\n+  "cycles": 3,';
const motionDiff = "```diff\n--- a/motion.json\n+++ b/motion.json\n";
const shortEdit = motionDiff + "@@ -7,3 +7,4 @@\n" + turn;
const closeFence = "\n```";
const threeTurns = { path: "drift", x: 50, y: 50, size: 18, travel: 18, tilt: 0, cycles: 3, trail: 0, effect: "none", points: [] };
for (const [label, answer, expected, points] of [
  ["keeps the rest of the plan across a blank line", motionDiff + "@@\n" + turn + '\n\n   "trail": 0,' + closeFence, threeTurns],
  ["accepts a closed edit with an incorrect count", shortEdit + closeFence, threeTurns],
  ["rejects the same edit cut off before the closing fence", shortEdit, null],
  // The first point already has x=11. Applying its edit to the next point would damage the path.
  ["rejects an ambiguous edit instead of changing the next point",
    motionDiff + "@@ -12,5 +12,5 @@\n ...\n       0,\n-      33.5,\n+      11,\n       50\n     ]," + closeFence,
    null, [[0, 11, 50], [15, 33.5, 20], [30, 20, 50]]],
]) for (const name of ["run_noodle", "motion"]) {
  test(`hosted Motion Director through ${name} ${label} after one chat`, async t => {
    const dir = await scratch(t);
    const workflow = graph("motiondirector", points
      ? { prompt: "Set the first point's x to 11", plan: JSON.stringify({ path: "custom", points }) }
      : { prompt: "Turn three times" });
    await writeFile(join(dir, "motion.json"), JSON.stringify(workflow));
    const requests = [];
    t.mock.method(globalThis, "fetch", async (url, init) => {
      if (init?.method !== "POST") return Response.json({ data: chat });
      const { model, temperature } = JSON.parse(init.body);
      requests.push([new URL(url).pathname, model, temperature]);
      return Response.json({ choices: [{ message: { content: answer } }], cost: 0.0001 });
    });
    const registry = await loadTools({ dirs: [dir], outDir: dir, remote: true, hosted: true, apiKey: "test-key",
      baseUrl: "https://motion-edits.invalid", log() {} });
    const run = () => name === "run_noodle"
      ? registry.callTool({ name, arguments: { graph: workflow } })
      : registry.callTool({ name, arguments: {} }, { savedPatchlingMaxUsd: 0.01 });
    if (expected) {
      const result = await run();
      assert.deepEqual(JSON.parse(result.content[0].text), expected);
      assert.equal(result.costUsd, 0.0001);
    } else {
      await assert.rejects(run, error => {
        assert.equal(error.cause?.code, "empty-result");
        assert.match(error.message, /Motion director could not apply this edit/);
        assert.equal(error.cause.result.nodes.result.out, null);
        assert.equal(error.cause.result.costUsd, 0.0001);
        return true;
      });
    }
    assert.deepEqual(requests, [["/api/v1/chat/completions", BUILDER, 0]]);
  });
}

const serverModes = [{ remote: true }, { hosted: true }, { remote: true, allowUnsafeGraphs: true }];

test("servers accept saved and inline transitions, including older image workflows, without model calls", async t => {
  const dir = await scratch(t);
  const types = ["particlemorph", "inktransition", "transitionimage", "transitionvideo"];
  for (const type of types) await writeFile(join(dir, type + ".json"), JSON.stringify(modelFreeFilm(type)));
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected request"); });
  const [browser, ffmpeg, probe] = await Promise.all([findChromium(), findProgram("ffmpeg"), findProgram("ffprobe")]);
  for (const mode of [{}, ...serverModes]) {
    const registry = await loadTools({ dirs: [dir], outDir: dir, apiKey: null, log() {}, ...mode });
    for (const type of types) {
      assert.ok(registry.listTools().some(tool => tool.name === type), type);
      const args = { graph: modelFreeFilm(type) };
      const { structuredContent: price } = await registry.callTool({ name: "price_noodle", arguments: args });
      const missingProgram = !ffmpeg || (type === "transitionvideo" && !probe);
      if ((mode.remote || mode.hosted) && (missingProgram || !browser)) {
        assert.equal(price.thisServer.ok, false);
        assert.notEqual(price.free, true);
        assert.deepEqual(price.thisServer.refusals.map(r => r.code), [missingProgram ? "MEDIA_FFMPEG_UNAVAILABLE" : "MEDIA_BROWSER_UNAVAILABLE"]);
        continue;
      }
      assert.equal(price.thisServer.ok, true, JSON.stringify(price.thisServer.refusals));
      assert.equal(price.free, true);
      assert.equal(price.pricing.safety.ok, true);
      assert.equal(price.pricing.estimatedCost.usd, "0");
      assert.equal(price.pricing.deposit.usd, "0");
      const { tool } = await registry.prepareCall({ name: type, arguments: {} });
      const { wf } = await registry.prepareRunNoodle(args);
      for (const workflow of [tool.wf, wf]) {
        const step = workflow.graph.nodes.find(n => n.id === "film");
        assert.equal(step.type, type === "transitionvideo" ? type : "transitionimage");
        if (type === "particlemorph" || type === "inktransition") assert.equal(step.fields.effect, type);
      }
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("saved and inline Document, Split and Compare run offline while servers still reject caller paths", async t => {
  const dir = await scratch(t);
  const workflow = { v: 1, nodes: [
    { id: "file", type: "dupload", name: "Notes", fields: {} },
    { id: "parts", type: "split", fields: { names: "title\nother" } },
    { id: "check", type: "compare", fields: { op: "equals", value: "Open day" } },
  ], links: [
    { from: { node: "file", port: "text" }, to: { node: "parts", port: "text" } },
    { from: { node: "parts", port: "title" }, to: { node: "check", port: "text" } },
  ] };
  const file = join(dir, "route.json");
  await writeFile(file, JSON.stringify(workflow));
  const inputs = { Notes: "data:text/plain;base64," + Buffer.from('{"title":"Open day","other":"Guest pass"}').toString("base64") };
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected request"); });
  for (const mode of [{}, ...serverModes]) {
    const registry = await loadTools({ dirs: [dir], outDir: dir, apiKey: null, log() {}, ...mode });
    assert.ok(registry.listTools().some(tool => tool.name === "route"));
    const { structuredContent } = await registry.callTool({ name: "price_noodle", arguments: { graph: workflow, inputs } });
    assert.equal(structuredContent.thisServer.ok, true);
    assert.equal(structuredContent.pricing.deposit.usd, "0");
    for (const name of ["route", "run_noodle"]) {
      const call = args => registry.callTool({ name, arguments: name === "route" ? args : { graph: workflow, inputs: args } });
      const result = await call(inputs);
      assert.ok(!result.isError);
      assert.match(result.content.map(c => c.text).join("\n"), /Open day/);
      if (mode.remote || mode.hosted) await assert.rejects(call({ Notes: file }), /data:|file path/i);
    }
  }
  assert.equal(fetch.mock.callCount(), 0);
});
