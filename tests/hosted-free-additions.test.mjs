// Exercise model-free hosted sales and exact metering with no network,
// provider, wallet, or real payment. Even HTTPS and DNS use local fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NODE_TYPES } from "nanoodle";
import { canRenderFree, isFreeMediaGraph } from "../src/free-media.mjs";
import { BASIS, meterRun } from "../src/sale/meter.mjs";
import { TERMS } from "../src/sale/terms.mjs";
import { createWorkflowSale } from "../src/sale/workflow-sale.mjs";
import { loadTools } from "../src/tools.mjs";
import { nanoGptMock, WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";
import { PNG_DATA_URL, WAV_DATA_URL } from "./fixtures/sdk/mock-server.mjs";

const graph = (...nodes) => ({ v: 1, nodes, links: [] });
const step = (type, fields = {}) => ({ id: type, type, fields });
const exact = { allowFreeMedia: true, terms: TERMS.EXACT };
const endpoint = step("endpoint", { url: "https://echo.example.test/ask", mode: "chat", prompt: "Topic" });
const chat = step("llm", { model: WORKED_CATALOGS.chat[0].id, prompt: "Write a caption" });
const sale = createWorkflowSale({ catalogsFor: async () => WORKED_CATALOGS });

test("an unmetered operation is enough, but neither a zero estimate nor a free branch exempts a model", () => {
  const boundGraph = graph(step("split"));
  const zero = { boundGraph, estimatedCostUsd: 0, items: [], unpriced: [], refusals: [], requestLimits: [] };
  assert.equal(canRenderFree(boundGraph, zero), true);
  for (const type of ["text", "choice", "join", "upload", "aupload", "vupload", "mupload", "dupload", "split", "compare", "endpoint"]) {
    assert.equal(isFreeMediaGraph(graph(step(type))), true, type);
  }
  assert.equal(isFreeMediaGraph(graph()), false);
  assert.equal(isFreeMediaGraph(graph(step("comment"))), false);
  for (const type of [...Object.keys(NODE_TYPES).filter(type => NODE_TYPES[type].network), "future-step"]) {
    const mixed = graph(step("compare"), step(type));
    assert.equal(canRenderFree(mixed, zero), false, type);
    assert.equal(canRenderFree(boundGraph, { ...zero, boundGraph: mixed }), false, type);
  }
  for (const key of ["items", "unpriced", "refusals", "requestLimits"]) {
    assert.equal(canRenderFree(boundGraph, { ...zero, [key]: [{}] }), false, key);
  }
  assert.equal(canRenderFree(boundGraph, zero, { author: "creator" }), false);
  assert.equal(canRenderFree(boundGraph, { ...zero, boundGraph: { ...boundGraph, x402: { author: "creator" } } }), false);
});

async function host(t) {
  const outDir = await mkdtemp(join(tmpdir(), "hosted-free-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const provider = nanoGptMock(), requests = [];
  const fetch = t.mock.method(globalThis, "fetch", provider.fetch);
  const registry = await loadTools({
    dirs: [], outDir, remote: true, baseUrl: "https://provider.example.test", publicBase: "https://files.example.test",
    apiKey: "only-for-the-provider-fixture", log() {},
    hostedTransport: {
      lookup: async () => ["93.184.216.34"],
      async request(url, ip, { method, headers, body }) {
        requests.push(method);
        assert.equal(url.href, endpoint.fields.url);
        assert.equal(ip, "93.184.216.34");
        assert.doesNotMatch(JSON.stringify(headers), /authorization|api-key|x402|only-for-the-provider/i);
        if (method === "POST") assert.match(String(body), /Topic/);
        return {
          status: method === "OPTIONS" ? 204 : 200, headers: {
            "content-type": "application/json", "access-control-allow-origin": "https://mcp.nanoodle.com",
            "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type, x-nanoodle-endpoint",
          },
          stream: method === "POST" ? [Buffer.from(JSON.stringify({ choices: [{ message: { content: "Echoed" } }], cost: 999 }))] : [],
        };
      },
    },
  });
  async function direct(args) {
    const price = await registry.callTool({ name: "price_noodle", arguments: args });
    assert.equal(price.structuredContent?.free, true, JSON.stringify(price.content));
    assert.equal(price.structuredContent.pricing.deposit.usd, "0");
    const prepared = await sale.prepare({ registry, name: "run_noodle", args }, exact);
    assert.equal(prepared.freeMedia, true);
    assert.deepEqual(requests, [], "checking a price and preparing a sale never contact an endpoint");
    const result = await sale.runFreeMedia(registry, prepared);
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.equal(result.structuredContent.free, true);
    assert.equal(result.structuredContent.payment, undefined);
    assert.equal(fetch.mock.callCount(), 0, "no catalog or provider calls");
    return result.content.map(c => c.text).join("\n");
  }
  return { outDir, registry, direct, provider, requests };
}

const clip = await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url));
const inputs = {
  upload: PNG_DATA_URL, aupload: WAV_DATA_URL, vupload: "data:video/mp4;base64," + clip.toString("base64"),
  // Minimal self-contained GLB 2.0 with one JSON chunk.
  mupload: "data:model/gltf-binary;base64,Z2xURgIAAAAwAAAAHAAAAEpTT057ImFzc2V0Ijp7InZlcnNpb24iOiIyLjAifX0g",
  dupload: "data:text/plain;base64,SGVsbG8=",
};
for (const [type, Asset] of Object.entries(inputs)) {
  test(`${type} alone delivers the supplied bytes with no sale`, async t => {
    const { direct, outDir } = await host(t);
    const summary = await direct({ graph: graph({ ...step(type), name: "Asset" }), inputs: { Asset } });
    const files = await readdir(outDir);
    assert.equal(files.length, 1);
    assert.ok(summary.includes("https://files.example.test/out/" + files[0]));
    assert.deepEqual(await readFile(join(outDir, files[0])), Buffer.from(Asset.split(",")[1], "base64"));
  });
}

test("Text, Choice and Join each run alone without a catalog, a model or a sale", async t => {
  const { direct } = await host(t);
  for (const [node, expected] of [
    [step("text", { text: "Open day" }), "Open day"],
    [step("choice", { options: "Blue\nGreen", selected: "Green" }), "Green"],
    [step("join"), ""],
  ]) {
    const answer = await direct({ graph: graph(node) });
    assert.equal(answer.split("\n")[0], expected, node.type);
  }
});

test("a caller can join text and a choice for free alongside a comment", async t => {
  const { direct } = await host(t);
  const g = graph(
    { ...step("text"), name: "Title" },
    { ...step("choice", { options: "Blue\nGreen" }), name: "Color" },
    step("join", { sep: " / " }), step("comment", { text: "Private note" }),
  );
  for (const [node, port] of [["text", "a"], ["choice", "b"]]) {
    g.links.push({ from: { node, port: "text" }, to: { node: "join", port } });
  }
  const answer = await direct({ graph: g, inputs: { Title: "Open day", Color: "Green" } });
  assert.equal(answer.split("\n")[0], "Open day / Green");
  assert.doesNotMatch(answer, /Private note/);
});

for (const op of [step("split", { names: "title\nother" }), step("compare", { op: "equals", value: "Open day" })]) {
  test(`${op.type} as a text sink needs no media step or sale`, async t => {
    const { direct } = await host(t);
    const text = op.type === "split" ? '{"title":"Open day","other":"Guest pass"}' : "Open day";
    const g = graph(step("text", { text }), op);
    g.links.push({ from: { node: "text", port: "text" }, to: { node: op.id, port: "text" } });
    const answer = await direct({ graph: g });
    assert.match(answer, /Open day/);
    if (op.type === "split") assert.match(answer, /Guest pass/);
  });
}

test("an endpoint alone runs after CORS permission, with no model or payment", async t => {
  const { requests, direct } = await host(t);
  assert.match(await direct({ graph: graph(endpoint) }), /Echoed/);
  assert.deepEqual(requests, ["OPTIONS", "POST"]);
});

test("only an initial, caller-owned graph without a creator payout can use direct execution", async t => {
  const { registry, requests } = await host(t);
  const refused = e => e.refusals?.some(r => r.code === "NOTHING_TO_SELL");
  const author = "nano_3i1aq1cchnmbn9x5rsbap8b15akfh7wj7pwskuzi7ahz8oq6cobd99d4r3b7";
  for (const node of [endpoint, step("text", { text: "Open day" })]) {
    const args = { graph: graph(node) };
    const call = { registry, name: "run_noodle", args };
    await assert.rejects(sale.prepare(call, { ...exact, paid: true }), refused);
    await assert.rejects(sale.prepare(call, { ...exact, allowFreeMedia: false }), refused);
    await assert.rejects(sale.prepare({ ...call, args: { graph: { ...args.graph, x402: { author } } } }, exact), refused);
    await assert.rejects(sale.prepare({
      registry: { prepareCall() {} }, name: "saved", tool: { wf: args }, args: {},
    }, exact), refused);
  }
  assert.deepEqual(requests, []);
});

test("an endpoint record never accounts for a provider request with a missing cost", () => {
  const nodes = {
    endpoint: { started: true, status: "done", costUsd: 0 },
    llm: { started: true, status: "done" },
  };
  const quoted = [{ nodeId: "llm", usdNano: 100_000n }];
  const meter = meterRun({ runResult: { nodes }, quoted, requestsSent: 1, graph: graph(endpoint, chat) });
  assert.deepEqual(meter.nodes, [{ nodeId: "llm", basis: BASIS.bound, usdNano: 100_000n }]);
});

test("a saved tool with a link-only input needs the same media origin as a custom graph before a quote", async t => {
  const dir = await mkdtemp(join(tmpdir(), "saved-staging-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
  const audio = "data:audio/wav;base64," + Buffer.from(emptyWav(8000, 1, 8000).bytes).toString("base64");
  const g = graph(step("aupload", { audio }), step("cleanvoice"));
  g.links.push({ from: { node: "aupload", port: "audio" }, to: { node: "cleanvoice", port: "audio" } });
  await writeFile(join(dir, "clean.json"), JSON.stringify(g));
  const catalogs = { audio: [{ id: "elevenlabs/audio-isolation", capabilities: { noise_reduction: true },
    pricing: { currency: "USD", per_second: 0.002 } }] };
  const provider = nanoGptMock({ catalogs });
  t.mock.method(globalThis, "fetch", provider.fetch);
  const paid = createWorkflowSale({ catalogsFor: async () => catalogs });
  for (const publicBase of [null, "https://media.example.test"]) {
    const registry = await loadTools({ dirs: [dir], outDir: join(dir, "out"), remote: true, publicBase,
      apiKey: null, baseUrl: "https://clean.example.test", log() {} });
    const tool = registry.tools.find(tool => tool.name === "clean");
    assert.ok(tool);
    for (const call of [{ name: "clean", args: {}, tool }, { name: "run_noodle", args: { graph: g } }]) {
      const prepared = paid.prepare({ ...call, registry }, exact);
      if (publicBase) {
        assert.deepEqual((await prepared).lines.map(line => line.nodeId), ["cleanvoice"]);
      } else {
        await assert.rejects(prepared, e => e.refusals?.length === 1 && e.refusals[0].code === "MEDIA_STAGING_UNAVAILABLE");
      }
    }
  }
  assert.equal(provider.runs(), 0);
});

test("an exact sale prices, guards and meters only the model alongside an endpoint", async t => {
  const { registry, provider, requests } = await host(t);
  const prepared = await sale.prepare({ registry, name: "run_noodle", args: { graph: graph(endpoint, chat) } }, exact);
  assert.notEqual(prepared.freeMedia, true);
  assert.deepEqual(prepared.lines.map(l => l.nodeId), ["llm"]);
  assert.deepEqual(requests, []);
  const requestsSent = { count: 0 };
  const result = await registry.callTool(prepared.run, {
    pricedRequests: prepared.pricing.requestLimits, keepRunResult: true, exactCost: true, requestsSent,
  });
  assert.deepEqual(requests, ["OPTIONS", "POST"]);
  assert.equal(provider.runs(), 1);
  assert.equal(requestsSent.count, 1);
  const meter = meterRun({ runResult: result.runResult, quoted: prepared.lines, requestsSent: 1, graph: prepared.run.arguments.graph });
  assert.deepEqual(meter.nodes, [{ nodeId: "llm", basis: BASIS.reported, usdNano: 410_000n }]);
  assert.equal(meter.meteredNano, 410_000n);
});
