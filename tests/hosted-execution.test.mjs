// Exercise the registry, SDK and sale request guards together. Both transports
// are local fixtures. Neither DNS nor the configured provider is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaRef, NODE_TYPES } from "nanoodle";
import { computePrice, editorShareUrl, loadTools, resultPorts } from "../src/tools.mjs";
import { serveHostedStage } from "../src/hosted-staging.mjs";
import { createWorkflowRunner } from "../src/market/runner.mjs";
import { chat, graph as maker, replies } from "./fixtures/patchling.mjs";

const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const bytes = Buffer.from(emptyWav(9600, 1, 8000).bytes);
const wav = "data:audio/wav;base64," + bytes.toString("base64");
const publicBase = "https://media.example.test";
const endpoint = { id: "echo", type: "endpoint", name: "Echo", fields: {
  url: "https://echo.example.test/api/v1/chat/completions", mode: "json", prompt: "fixture",
} };
const grant = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST",
  "access-control-allow-headers": "Content-Type, X-Nanoodle-Endpoint",
};
const splitSong = () => ({
  nodes: [
    { id: "song", type: "aupload", name: "Song", fields: { audio: wav } },
    { id: "out", type: "splitsong", fields: { model: "demucs" } },
  ],
  links: [{ from: { node: "song", port: "audio" }, to: { node: "out", port: "audio" } }],
});
const audio = [{ id: "demucs", capabilities: { stem_separation: true }, supported_parameters: { max_duration: 3600 },
  pricing: { currency: "USD", per_second: 0.00077, minimum: 0.00077 } }];
const run = args => ({ name: "run_noodle", arguments: args });
const price = args => ({ name: "price_noodle", arguments: args });
let number = 0;

async function setup(t, { allow = true, submit, saved, mediaBase = publicBase } = {}) {
  const outDir = await mkdtemp(join(tmpdir(), "hosted-execution-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  if (saved) await writeFile(join(outDir, "custom.json"), JSON.stringify(saved));
  const baseUrl = "https://models" + ++number + ".example.test";
  const calls = [], models = [], catalogs = [], unexpected = [];
  const hostedTransport = {
    lookup: async host => {
      calls.push(["DNS", host]);
      return [{ address: "93.184.216.34", family: 4 }];
    },
    request: async (url, ip, { method, headers }) => {
      calls.push([method, url.href]);
      assert.equal(ip, "93.184.216.34");
      assert.doesNotMatch(JSON.stringify(headers), /authorization|test-key|cookie/i);
      if (method === "GET") return { status: 200, headers: { "content-type": "image/png" }, stream: Readable.from([png]) };
      if (method === "OPTIONS") return { status: 204, headers: allow ? grant : {}, stream: Readable.from([]) };
      assert.equal(method, "POST");
      return { status: 200, headers: { ...grant, "content-type": "application/json" },
        stream: Readable.from([Buffer.from(JSON.stringify({ text: "fixture result" }))]) };
    },
  };
  const fetch = t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input?.url ?? input);
    if (url.origin === baseUrl) {
      if (init?.method === "POST" && submit) {
        const body = JSON.parse(init.body);
        models.push(body);
        return submit(url.pathname, body);
      }
      if (url.pathname === "/api/v1/models" || url.pathname === "/api/v1/audio-models") {
        catalogs.push(url.pathname);
        return Response.json({ data: url.pathname === "/api/v1/models" ? chat : audio });
      }
    }
    unexpected.push(url.origin + url.pathname);
    throw Error("Unexpected SDK fetch");
  });
  t.after(() => assert.deepEqual(unexpected, []));
  const registry = await loadTools({ dirs: saved ? [outDir] : [], outDir, remote: true, hosted: true,
    publicBase: mediaBase, baseUrl, apiKey: "test-key", hostedTransport, log() {} });
  return { baseUrl, calls, models, catalogs, outDir, fetch, hostedTransport, registry };
}

test("saved upload and runtime alias stay offline at quote time, then only the chosen file is read", async t => {
  const { registry, calls, outDir } = await setup(t);
  const graph = { nodes: [{ id: "p", type: "upload", name: "First photo", fields: { image: "https://files.example.test/saved.png" } }], links: [] };
  const selected = "https://files.example.test/caller.png";
  const args = { url: editorShareUrl(JSON.stringify(graph)), inputs: { First_photo: selected } };
  const before = structuredClone(args);
  const priced = await registry.callTool(price(args));
  assert.equal(priced.structuredContent.free, true);
  const prepared = await registry.prepareRunNoodle(args);
  assert.deepEqual(calls, []);
  assert.equal(prepared.inputs["First photo"], selected);
  const result = await registry.callTool(run(args), { keepRunResult: true });
  assert.deepEqual(calls, [["DNS", "files.example.test"], ["GET", selected]]);
  assert.equal(result.runResult.nodes.p.out.image, "data:image/png;base64," + png.toString("base64"));
  const file = result.content.find(block => block.text?.includes("/out/")).text.split("/out/").at(-1);
  assert.deepEqual(await readFile(join(outDir, file)), png);
  assert.deepEqual(args, before);
});

test("the hosted endpoint transport stays separate from provider credentials, quoted limits and request counts", async t => {
  const { registry, calls, catalogs } = await setup(t);
  const args = { graph: { nodes: [endpoint], links: [] } };
  const priced = await registry.callTool(price(args));
  assert.equal(priced.structuredContent.free, true);
  assert.deepEqual(calls, []);
  const requestsSent = { count: 0 };
  const result = await registry.callTool(run(args), { pricedRequests: [], requestsSent, keepRunResult: true });
  assert.equal(result.runResult.nodes.echo.out.text, "fixture result");
  assert.equal(requestsSent.count, 0);
  assert.deepEqual(calls.map(c => c[0]), ["DNS", "OPTIONS", "POST"]);
  assert.deepEqual(catalogs, []);
});

for (const saved of [false, true]) test((saved ? "saved Patchling" : "custom") + " checks endpoint consent before any model call", async t => {
  const graph = maker("motiondirector");
  graph.nodes.push(endpoint);
  const { registry, calls, models } = await setup(t, {
    saved: saved && graph, allow: false,
    submit: () => Response.json({ choices: [{ message: { content: replies.motiondirector[0] } }], cost: 0.0001 }),
  });
  const params = saved ? { name: "custom", arguments: {} } : run({ graph });
  if (saved) await registry.priceSavedCall(params);
  else await registry.prepareRunNoodle(params.arguments);
  assert.deepEqual(calls, []);
  const ctx = saved ? { savedPatchlingMaxUsd: 1 } : {};
  await assert.rejects(registry.callTool(params, ctx), /allow the Nanoodle MCP origin/);
  assert.deepEqual(calls.map(c => c[0]), ["DNS", "OPTIONS"]);
  assert.deepEqual(models, []);
});

function readStage(url) {
  const { pathname, origin } = new URL(url);
  let status, data;
  serveHostedStage({ method: "GET", url: pathname, headers: {} }, {
    writeHead(n) { status = n; }, end(body) { data = body; },
  }, origin);
  return { status, data };
}

test("a link-only model needs a public media origin in registry and Market quotes", async t => {
  const { registry, baseUrl, fetch, calls } = await setup(t, { mediaBase: null });
  const args = { graph: splitSong() };
  const priced = await registry.callTool(price(args));
  assert.equal(priced.structuredContent.thisServer.ok, false);
  assert.equal(priced.structuredContent.thisServer.refusals[0].code, "MEDIA_STAGING_UNAVAILABLE");
  await assert.rejects(registry.prepareRunNoodle(args), /public HTTPS server origin/);
  const market = createWorkflowRunner({ baseUrl, fetch, apiKey: "test-key", budgetUsd: 1 });
  const quote = await market.price(args);
  assert.equal(quote.ok, false);
  assert.equal(quote.refusals[0].code, "MEDIA_STAGING_UNAVAILABLE");
  assert.deepEqual(calls, []);
});

for (const fail of [false, true]) test("a priced media link is scoped to one run and revoked after " + (fail ? "failure" : "delivery"), async t => {
  let staged;
  const { registry, fetch, baseUrl, models, calls } = await setup(t, {
    submit: (path, body) => {
      assert.equal(path, "/api/v1/audio/speech");
      staged = body.audio;
      assert.equal(new URL(staged).origin, publicBase);
      assert.deepEqual(readStage(staged), { status: 200, data: bytes });
      if (fail) return Response.json({ error: "fixture refused" }, { status: 400 });
      return Response.json({ url: wav, cost: 0.00154 });
    },
  });
  const { safety, pricing } = await computePrice({ graph: splitSong() }, { baseUrl, publicBase, fetch, allowShortLinks: false });
  assert.deepEqual(safety.refusals, []);
  assert.equal(pricing.requestLimits.length, 1);
  assert.equal(models.length, 0);
  assert.doesNotMatch(JSON.stringify(pricing), /\/stage\//);
  const requestsSent = { count: 0 };
  const result = registry.callTool(run({ graph: pricing.boundGraph }), { pricedRequests: pricing.requestLimits, requestsSent });
  if (fail) await assert.rejects(result);
  else assert.doesNotMatch(JSON.stringify(await result), /\/stage\//);
  assert.equal(models.length, 1);
  assert.equal(requestsSent.count, 1);
  assert.equal(readStage(staged).status, 404);
  assert.deepEqual(calls, []);
});

test("Video Edit publishes distinct video ports once and omits the provider asset manifest", () => {
  const video = "data:video/mp4;base64,AA==", matte = "data:video/mp4;base64,AQ==";
  const wf = { outputs: [{ key: "Clip", nodeId: "out", type: "vedit", ports: NODE_TYPES.vedit.outputs }] };
  const result = { outputs: { Clip: new MediaRef(video) },
    nodes: { out: { out: { video, matte, cutout: video, assets: "temporary-provider-links" } } } };
  assert.deepEqual([...resultPorts(wf, result)].map(o => o.key), ["Clip", "Clip.matte"]);
  result.nodes.out.out.cutout = "data:video/mp4;base64,Ag==";
  assert.deepEqual([...resultPorts(wf, result)].map(o => o.key), ["Clip", "Clip.matte", "Clip.cutout"]);
});

test("a provider POST refused by the caller-media adapter is not counted as dispatched", async t => {
  const graph = maker("motiondirector");
  graph.nodes.push({ id: "photo", type: "upload", name: "Photo", fields: {} });
  const { registry, calls, models, baseUrl } = await setup(t, { saved: graph, submit: () => assert.fail("local refusal expected") });
  const params = { name: "custom", arguments: { Photo: baseUrl + "/api/v1/chat/completions" } };
  await registry.priceSavedCall(params);
  assert.deepEqual(calls, []);
  const requestsSent = { count: 0 };
  await assert.rejects(registry.callTool(params, { savedPatchlingMaxUsd: 1, requestsSent }), /only reads a caller's media URL/);
  assert.deepEqual(calls.map(c => c[0]), ["DNS", "GET"]);
  assert.deepEqual(models, []);
  assert.equal(requestsSent.count, 0);
});
