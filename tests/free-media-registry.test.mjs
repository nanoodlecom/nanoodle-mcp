import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NODE_TYPES, RunError, Workflow } from "nanoodle";
import { withHostedRun } from "../src/hosted-run.mjs";
import { withMakerSlot } from "../src/maker-host.mjs";
import { computePrice, loadTools } from "../src/tools.mjs";

// Plain QR is a real render that doesn't need an external program or a model.
const graph = () => ({
  nodes: [
    { id: "copy", name: "Message", type: "text", fields: { text: "default" } },
    { id: "code", type: "qr", fields: { look: "plain" } },
  ],
  links: [{ from: { node: "copy", port: "text" }, to: { node: "code", port: "text" } }],
});
const run = (g = graph(), inputs = { Message: "in the picture" }) =>
  ({ name: "run_noodle", arguments: { graph: g, inputs } });
const free = { freeMedia: true };

async function setup(t) {
  const outDir = await mkdtemp(join(tmpdir(), "noodle-free-media-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("unexpected network access"); });
  t.after(() => assert.equal(fetch.mock.callCount(), 0));
  const load = options => loadTools({ dirs: [], outDir, apiKey: null, log() {}, ...options });
  return { outDir, load };
}

test("only local stdio exposes Train Network and saved network wires, even on trusted listeners", async t => {
  const { outDir, load } = await setup(t);
  const calls = t.mock.method(Workflow.prototype, "run", () => assert.fail("unexpected workflow run"));
  const fields = { prompt: "Draw waves", model: "fixture/maker", rounds: 0 };
  const graphs = {
    learn: { nodes: [{ id: "learn", type: "trainnet", fields: { ...fields, training: "quick" } }], links: [] },
    play: {
      nodes: [{ id: "t", type: "text", fields: { text: "{}" } }, { id: "g", type: "game", fields }],
      links: [{ from: { node: "t", port: "text" }, to: { node: "g", port: "trained2" } }],
    },
  };
  for (const [name, graph] of Object.entries(graphs)) {
    await writeFile(join(outDir, name + ".json"), JSON.stringify(graph));
  }
  const registry = options => load({ dirs: [outDir], apiKey: "fake", ...options });
  const names = r => r.listTools().map(tool => tool.name).filter(name => name in graphs).sort();
  assert.deepEqual(names(await registry({})), ["learn", "play"]);
  for (const opts of [{ remote: true }, { hosted: true }, { remote: true, allowUnsafeGraphs: true }, { publicBase: "https://output.invalid" }]) {
    const server = await registry(opts);
    assert.deepEqual(names(server), []);
    for (const g of Object.values(graphs)) {
      const params = run(g, {});
      const { structuredContent: price } = await server.callTool({ ...params, name: "price_noodle" });
      assert.equal(price.thisServer.ok, false);
      assert.equal(price.thisServer.refusals.length, 1);
      assert.match(price.thisServer.refusals[0].message, /Train Network/);
      assert.ok(!price.pricing);
      await assert.rejects(server.callTool(params), /Train Network/);
    }
  }
  assert.equal(calls.mock.callCount(), 0);
});

test("a render-only price reports zero deposit locally and on HTTP, with the server's own input checks", async t => {
  const { load } = await setup(t);
  for (const options of [{}, { remote: true }, { hosted: true }, { remote: true, allowUnsafeGraphs: true }]) {
    const registry = await load(options);
    const price = async inputs => (await registry.callTool({ ...run(graph(), inputs), name: "price_noodle" })).structuredContent;
    const good = await price({ Message: "hello" });
    assert.equal(good.free, true);
    assert.equal(good.pricing.deposit.usd, "0");
    assert.equal(good.pricing.likelyChargeUsd, "0");
    assert.deepEqual(good.thisServer, { ok: true, refusals: [], summary: good.pricing.summary });
    const bad = await price({ unknown: "wrong input" });
    assert.notEqual(bad.free, true);
    assert.equal(bad.thisServer.ok, false);
    assert.match(bad.thisServer.refusals[0].message, /unknown input/);
  }
});

test("free rendering has no credentials, wallet, backup or network transport and keeps the real PNG", async t => {
  const { outDir, load } = await setup(t);
  const pay = t.mock.fn(async () => { throw Error("no payments"); });
  const original = Workflow.prototype.run;
  const calls = t.mock.method(Workflow.prototype, "run", async function (inputs, options) {
    assert.equal(this.client.apiKey, null);
    assert.equal(this.client.payment, null);
    await assert.rejects(this.client.fetch("https://provider.invalid/v1/chat/completions", { method: "POST" }), /cannot call a model/);
    assert.equal(options.maxConcurrency, 1);
    assert.ok(options.signal instanceof AbortSignal);
    return original.call(this, inputs, options);
  });
  const { pricing } = await computePrice(run().arguments, { paid: true, allowShortLinks: false });
  const params = run(pricing.boundGraph);
  const before = structuredClone(params);
  for (const funding of [{ apiKey: "fake-test-key" }, { payment: pay, backupKey: "fake-backup", authorizeBackup: pay }]) {
    const registry = await load({ ...funding, remote: true, hosted: true, publicBase: "https://output.invalid" });
    const output = await registry.callTool(params, { ...free, keepRunResult: true });
    assert.equal(output.costUsd, 0);
    assert.equal(output.costExact, true);
    assert.equal(output.runResult.nodes.copy.out.text, "in the picture");
    const link = output.content.find(block => block.text?.includes("https://output.invalid/out/"));
    const file = link.text.match(/\/out\/(run_noodle-[\w-]+\.png)$/)[1];
    const png = await readFile(join(outDir, file));
    assert.deepEqual(png.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    assert.equal(output.content.find(block => block.type === "image").data, png.toString("base64"));
    assert.deepEqual(params, before);
  }
  assert.equal(pay.mock.callCount(), 0);
  assert.equal(calls.mock.callCount(), 2);
  assert.equal((await readdir(outDir)).length, 2);
});

test("the free path executes a standalone text input at zero cost", async t => {
  const { load } = await setup(t);
  const registry = await load({ remote: true, allowUnsafeGraphs: true, apiKey: "fake-test-key" });
  const params = run({ nodes: [graph().nodes[0]], links: [] }, { Message: "Open day" });
  const output = await registry.callTool(params, { ...free, keepRunResult: true });
  assert.equal(output.costUsd, 0);
  assert.equal(output.costExact, true);
  assert.equal(output.runResult.nodes.copy.out.text, "Open day");
});

test("the internal free path refuses models, share links, empty workflows and other tools before execution", async t => {
  const { load } = await setup(t);
  const registry = await load({ remote: true, allowUnsafeGraphs: true, apiKey: "fake-test-key" });
  const ran = t.mock.method(Workflow.prototype, "run", () => assert.fail("no graph should run"));
  for (const type of Object.keys(NODE_TYPES).filter(type => NODE_TYPES[type].network)) {
    const g = graph();
    g.nodes.push({ id: "other", type, fields: { prompt: "hello", model: "fixture" } });
    // Steps with required media may fail preflight before the free-path check.
    await assert.rejects(registry.callTool(run(g), free), e => /without model calls/.test(e.message)
      || e.refusals?.some(r => r.nodeId === "other" && r.type === type &&
        (type === "trainnet" ? r.code === "NODE_NOT_ALLOWED" : ["CANNOT_RUN", "UNSAFE_FIELD"].includes(r.code))), type);
  }
  for (const url of ["https://da.gd/demo", "https://nanoodle.com/#g=example", "#j=example"]) {
    await assert.rejects(registry.callTool({ name: "run_noodle", arguments: { url } }, free), /requires a workflow graph/);
  }
  for (const nodes of [[], [{ id: "note", type: "comment", fields: { text: "An annotation" } }]]) {
    await assert.rejects(registry.callTool(run({ nodes, links: [] }, {}), free), /executable step/);
  }
  await assert.rejects(registry.callTool(run({ ...graph(), x402: { author: "creator" } }), free), /author payment/);
  await assert.rejects(registry.callTool(run(JSON.stringify(graph())), free), /requires a workflow graph/);
  for (const name of ["saved-tool", "price_noodle", "noodle_guide"]) {
    await assert.rejects(registry.callTool({ name, arguments: {} }, free), /Only run_noodle/);
  }
  for (const text of ["https://host.invalid/a", "file:///private", "data:image/png;base64,aA=="]) {
    const g = graph();
    g.nodes[0].fields.text = text;
    await assert.rejects(registry.callTool(run(g), free), /may not hold URLs/);
  }
  assert.equal(ran.mock.callCount(), 0);
});

test("only server context selects free rendering and legacy step settings", async t => {
  const { load } = await setup(t);
  const registry = await load({ apiKey: "fake-test-key", remote: true });
  const params = run();
  params.freeMedia = params.arguments.freeMedia = params.arguments.legacyMedia = true;
  const keys = [], original = Workflow.prototype.run;
  t.mock.method(Workflow.prototype, "run", function (...args) {
    keys.push(this.client.apiKey);
    return original.apply(this, args);
  });
  await registry.callTool(params);
  params.arguments.graph.nodes[1].fields.timeoutMs = 30000;
  await assert.rejects(registry.callTool(params, free), /timeoutMs/);
  await registry.callTool(params, { ...free, legacyMedia: true });
  assert.deepEqual(keys, ["fake-test-key", null]);
});

test("free media waits in the hosted queue and rolls back files if the enclosing run fails", async t => {
  const { load, outDir } = await setup(t);
  const registry = await load({ hosted: true });
  const limited = await load({ hosted: true, runTimeoutMs: 50 });
  // Keep the test alive for the hosted deadline, whose timer is unref'ed.
  const alive = setTimeout(() => {}, 5000);
  try {
    await withMakerSlot(graph(), () => assert.rejects(limited.callTool(run(), free), { code: "HOSTED_RUN_TIMEOUT" }), {});
  } finally { clearTimeout(alive); }
  assert.deepEqual(await readdir(outDir), []);
  await assert.rejects(withHostedRun(async () => {
    await registry.callTool(run(), free);
    assert.equal((await readdir(outDir)).length, 1);
    throw Error("outer run failed");
  }), /outer run failed/);
  assert.deepEqual(await readdir(outDir), []);
});

test("partial delivery keeps completed renders and dynamic frames only for the caller's own graph", async t => {
  const { load, outDir } = await setup(t);
  const registry = await load({});
  const g = graph();
  const sound = { audio: "https://caller.invalid/source.wav" }, clip = { video: "https://caller.invalid/source.mp4" };
  const link = (from, port, to, input = port) => ({ from: { node: from, port }, to: { node: to, port: input } });
  g.nodes.push(
    { id: "sound", type: "aupload", fields: sound }, { id: "clip", type: "vupload", fields: clip },
    { id: "mask", type: "mask", fields: { from: "brightness" } },
    { id: "cut", type: "trim", fields: { length: 3 } }, { id: "mix", type: "mixaudio" },
    { id: "frames", name: "Frames", type: "vframes", fields: { frames: 1 } },
    { id: "small", type: "resize", fields: { width: 32 } },
  );
  g.links.push(
    link("code", "image", "mask"), link("sound", "audio", "cut"), link("cut", "audio", "mix"),
    link("sound", "audio", "mix", "audio2"), link("clip", "video", "frames"), link("frames", "frame1", "small", "image"),
  );
  const image = data => "data:image/png;base64," + Buffer.from(data).toString("base64");
  const done = out => ({ status: "done", out });
  const result = {
    nodes: {
      sound: done(sound), clip: done(clip),
      copy: done({ text: "not an output" }), code: done({ image: image("QR") }),
      cut: done({ audio: "data:audio/wav;base64," + Buffer.from("trimmed").toString("base64") }),
      frames: done({ frame1: image("first"), frame2: image("second"), frame3: image("third"), debug: "private" }),
      mask: { status: "error" }, mix: { status: "skipped" }, small: { status: "skipped" },
    },
    outputs: {}, errors: [{ nodeId: "mask", code: "media-failed" }], warnings: [], gated: [], payments: [],
    costUsd: 0, costExact: true,
  };
  t.mock.method(Workflow.prototype, "run", async () => { throw new RunError("mask failed", result); });
  const error = await registry.callTool(run(g)).catch(e => e);
  assert.equal(error.runResult, result, error.message);
  const privateResult = await error.salvage({ deliver: "sinks" });
  assert.equal(privateResult.delivered.size, 0);
  assert.deepEqual(await readdir(outDir), []);
  const all = await error.salvage({ deliver: "all" });
  assert.deepEqual([...all.delivered], ["code", "cut", "frames"]);
  assert.equal(all.failed.size, 0);
  assert.deepEqual(await Promise.all(all.files.map(path => readFile(path, "utf8"))), ["QR", "trimmed", "first", "second", "third"]);
  assert.match(all.content.at(-1).text, /^partial: Frames\.frame3: saved /);
  assert.doesNotMatch(JSON.stringify(all.content), /not an output|private/);

  // Local files do not grant a failed workflow permission to fetch a URL.
  result.nodes.frames.out.frame2 = "https://caller.invalid/never-read.png";
  const unpaid = await error.salvage({ deliver: "all", unpaid: true });
  assert.deepEqual([...unpaid.delivered], ["code", "cut"]);
  assert.deepEqual([...unpaid.failed], ["frames"]);
  assert.equal(unpaid.files.length, 2);
});
