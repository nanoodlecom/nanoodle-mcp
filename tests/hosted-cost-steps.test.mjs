// The actual SDK and sale meter with in-memory provider, media and wallet replies.
import { test } from "node:test";
import assert from "node:assert/strict";
import { guardPricedRequests } from "../src/custom-workflow.mjs";
import { readFile } from "node:fs/promises";
import { Workflow } from "nanoodle";
import {
  createSpendMeter, currentProviderStep, currentProviderType, guardCostReports, providerAttempts, providerDispatches, reportedNano,
} from "../src/provider-costs.mjs";
import { BASIS, meterRun } from "../src/sale/meter.mjs";
import { PNG_B64, PNG_DATA_URL } from "./fixtures/sdk/mock-server.mjs";

const audio = "https://fixture.test/recording.wav";
const video = "https://fixture.test/clip.mp4";
const wav = await readFile(new URL("./fixtures/sdk/nn-tone.wav", import.meta.url));
const mp4 = await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url));
const node = (id, type, fields) => ({ id, type, fields });
const wire = (src, dst, port, output = port) => ({ from: { node: src, port: output }, to: { node: dst, port } });
function workflow(graph, fetch, options = {}) {
  return new Workflow(graph, { apiKey: "fixture", baseUrl: "https://provider.test", fetch, quiet: true,
    catalog: { image: [], video: [], audio: [{ id: "fixture/cover" }], chat: [] },
    pollIntervals: { video: 1, audio: 1, transcribe: 1 }, timeouts: { video: 3000, audio: 3000, transcribe: 3000 }, ...options });
}
const sourceGraph = {
  v: 1,
  nodes: [
    node("pic", "upload", { image: PNG_DATA_URL }),
    node("song", "aupload", { audio }),
    node("clip", "vupload", { video }),
    node("see", "vision", { model: "fixture/chat", q: "Describe the image." }),
    node("paint", "inpaint", { model: "fixture/paint", prompt: "Fill" }),
    node("isolate", "cleanvoice", {}),
    node("cover", "remix", { model: "fixture/cover", prompt: "Voice only" }),
    node("parts", "splitsong", {}),
    node("words", "transcribe", { model: "fixture/transcript" }),
    node("ambience", "videosound", { prompt: "Rain" }),
    node("edit", "vedit", { model: "fixture/video", prompt: "Pan left" }),
  ],
  links: [
    wire("pic", "see", "image"), wire("pic", "paint", "image"), wire("pic", "paint", "mask", "image"),
    ...["isolate", "cover", "parts", "words"].map(id => wire("song", id, "audio")),
    ...["ambience", "edit"].map(id => wire("clip", id, "video")),
  ],
};

const quote = (...ids) => ids.map(nodeId => ({ nodeId, usdNano: 100_000_000n }));
const reply = cost => ({ choices: [{ message: { content: "Badge" } }], cost });

test("concurrent hosted media requests keep their node, price and job status separate", async () => {
  const spend = createSpendMeter(100_000_000n);
  const events = [];
  const fetch = async (url, init = {}) => {
    await new Promise(resolve => setImmediate(resolve));
    const path = new URL(url).pathname;
    events.push([path, currentProviderStep(), currentProviderType()]);
    if (url === audio) return new Response(wav, { headers: { "content-type": "audio/wav" } });
    if (url === video) return new Response(mp4, { headers: { "content-type": "video/mp4" } });
    // A final body price replaces its header. A transcription may give its
    // price on the status poll. A video already paid for on submit may not.
    const json = data => Response.json(data, { headers: { "x-cost": "0.001" } });
    if (path === "/api/v1/chat/completions") return json(reply(0.002));
    if (path === "/v1/images/generations") return json({ data: [{ b64_json: PNG_B64 }], cost: 0.003 });
    if (path === "/api/v1/audio/speech") return json({ url: audio, cost: 0.004 });
    if (path === "/api/v1/audio/transcriptions") return Response.json({ runId: "transcript" });
    if (path === "/api/transcribe/status") return json({ status: "COMPLETED", text: "Transcript", cost: 0.005 });
    if (path === "/api/generate-video") return json({ runId: "video", cost: 0.006 });
    if (path === "/api/video/status") return json({ status: "COMPLETED", output: { url: video }, cost: 0.007 });
    assert.fail("unexpected path " + path);
  };
  const wf = workflow(sourceGraph, fetch);
  const runResult = await guardCostReports(wf, { spend, checkedHosted: true }).run();
  const costs = { see: 0.002, paint: 0.003, isolate: 0.004, cover: 0.004, parts: 0.004, words: 0.005, ambience: 0.004, edit: 0.006 };
  const expected = sourceGraph.nodes.filter(n => n.id in costs);
  const requests = events.filter(([path]) => !path.endsWith("status") && !path.endsWith(".wav") && !path.endsWith(".mp4"));
  assert.deepEqual(requests.map(([, id, type]) => [id, type]).sort(), expected.map(n => [n.id, n.type]).sort());
  assert.deepEqual(events.filter(([path]) => path.endsWith("status")).sort(), [
    ["/api/transcribe/status", "words", "transcribe"], ["/api/video/status", "edit", "vedit"],
  ]);
  for (const [id, usd] of Object.entries(costs)) assert.equal(runResult.nodes[id].costUsd, usd, id);
  assert.equal(runResult.costExact, true);
  assert.equal(reportedNano(runResult.costUsd), 32_000_000n);
  assert.deepEqual(spend.snapshot(), { reportedNano: 32_000_000n, refused: 0 });
  const meter = meterRun({ graph: sourceGraph, runResult, quoted: quote(...Object.keys(costs)), requestsSent: requests.length });
  assert.equal(meter.meteredNano, 32_000_000n);
  assert.equal(meter.nodes.length, 8);
  assert.ok(meter.nodes.every(n => n.basis === BASIS.reported && n.usdNano === reportedNano(costs[n.nodeId])));
  assert.equal(currentProviderStep(), null);
  assert.equal(currentProviderType(), null);
});

test("only a selected Vision branch submits a request and receives a charge", async () => {
  const graph = {
    v: 1,
    nodes: [
      node("question", "text", { text: "yes" }), node("check", "compare", { op: "contains", value: "yes" }),
      node("pic", "upload", { image: PNG_DATA_URL }),
      ...["yes", "no"].map(id => node(id, "vision", { model: "fixture/chat" })),
    ],
    links: [wire("question", "check", "text"),
      ...["yes", "no"].flatMap(id => [wire("check", id, "runIf", id), wire("pic", id, "image")])],
  };
  const seen = [];
  const wf = workflow(graph, async () => {
    seen.push(currentProviderStep());
    return Response.json(reply(0.002));
  });
  const runResult = await guardCostReports(wf).run();
  assert.deepEqual(seen, ["yes"]);
  const meter = meterRun({ graph, runResult, quoted: quote("yes", "no"), requestsSent: 1 });
  assert.deepEqual(meter.nodes, [
    { nodeId: "yes", usdNano: 2_000_000n, basis: BASIS.reported },
    { nodeId: "no", usdNano: 0n, basis: BASIS.not_run },
  ]);
});

test("one Vision invoice and replay cannot make an unsent Transcribe step look billable", async () => {
  const graph = {
    v: 1,
    nodes: [
      node("pic", "upload", { image: PNG_DATA_URL }),
      node("see", "vision", { model: "fixture/chat", q: "What is this?" }),
      node("bad", "transcribe", { model: "fixture/transcript", url: "https://source.test/missing.wav" }),
    ],
    links: [wire("pic", "see", "image")],
  };
  const paid = new Map(), sent = {};
  const pricedRequests = [{ nodeId: "see", type: "vision", endpoint: "chat", model: "fixture/chat",
    limit: 123, images: 1, measure: "tokens", inputTokens: 100000, usd: 0.1 }];
  const fetch = guardPricedRequests(async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/missing.wav") return new Response("missing", { status: 404 });
    if (path === "/api/x402/complete/stub") return Response.json({ settled: true });
    assert.equal(path, "/api/v1/chat/completions");
    assert.equal(JSON.parse(init.body).max_tokens, 123);
    if (new Headers(init.headers).has("x-x402-payment-id")) return Response.json(reply(0.001));
    return Response.json({ accepts: [{ scheme: "nano", paymentId: "stub",
      payTo: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet",
      maxAmountRequired: "1000000000000000000000000000", maxAmountRequiredUSD: "0.001" }] }, { status: 402 });
  }, pricedRequests, { sent });
  const wf = workflow(graph, fetch, { apiKey: null, payment: async ({ paymentId }) => {
    assert.equal(currentProviderStep(), "see");
    assert.equal(paid.size, 0);
    paid.set(paymentId, 1_000_000n);
  } });
  const runResult = await guardCostReports(wf, { checkedHosted: true, pricedRequests }).run({}, { timeoutMs: 3000 })
    .then(() => assert.fail("a missing recording cannot succeed"), error => error.result);
  assert.equal(runResult.nodes.see.status, "done");
  assert.equal(runResult.errors[0].code, "download");
  assert.equal(sent.count, 2);
  assert.equal(providerDispatches(runResult.nodes.see), 2);
  assert.equal(providerAttempts(runResult.nodes.see), null);
  assert.equal(paid.size, 1);
  assert.doesNotMatch(JSON.stringify(runResult), /dispatches/);
  const meter = debited => meterRun({ graph, runResult, quoted: quote("see", "bad"), requestsSent: sent.count, debited });
  assert.equal(meter(paid).meteredNano, 1_000_000n);
  // Even without a complete invoice ledger, the two dispatches belong to
  // Vision. A failed source download did not send a second billable request.
  for (const debited of [null, new Map([...paid, ["unattributed", 1n]])]) {
    const result = meter(debited);
    assert.equal(result.meteredNano, 1_000_000n);
    assert.equal(result.nodes.find(n => n.nodeId === "bad").basis, BASIS.not_sent);
  }
});
