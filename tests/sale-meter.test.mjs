// The exact-1 meter (src/sale/meter.mjs): what each step costs the caller,
// from the evidence the engine keeps. The engine cases run the real registry
// (loadTools) against a stand-in NanoGPT: an aborted call, an HTTP 400, a video
// job the provider failed after reporting its submit cost, the api_key spend
// meter stopping a run, steps that fail before sending anything, and the API
// key backup paying a provider quote the engine never sees. The rest are run
// records in the engine's shape.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools } from "../src/tools.mjs";
import { withHostedRun } from "../src/hosted-run.mjs";
import { createSpendMeter, guardCostReports, reportedNano } from "../src/provider-costs.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { priceGraph } from "../src/custom-workflow.mjs";
import { meterRun, compactNodes, BASIS, callsPerStep } from "../src/sale/meter.mjs";

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const KLEIN = "blackforestlabs/flux-3/klein/text-to-image";
const CATALOGS = {
  chat: [{ id: "openai/o1", pricing: { prompt: 15, completion: 60, unit: "per_million_tokens" } }],
  image: [
    { id: KLEIN, pricing: { per_image: { "1024x1024": 0.009 }, currency: "USD" }, supported_parameters: { max_output_images: 4 } },
    { id: "flux-kontext", pricing: { per_image: { "1024x1024": 0.04 }, currency: "USD" } },
  ],
};
const slowSignals = [], slowDispatched = Promise.withResolvers();
let refuseVideo = null, realFetch, out, registry, keepAlive, sent, invoices = 0;

before(async () => {
  realFetch = globalThis.fetch;
  sent = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url).replace(/^https?:\/\/[^/]+/, "");
    const method = (init.method || "GET").toUpperCase();
    if (method === "GET" && u.startsWith("/api/v1/models")) return json(200, { data: CATALOGS.chat });
    if (method === "GET" && u === "/api/v1/image-models") return json(200, { data: CATALOGS.image });
    if (method === "GET" && /-models$/.test(u)) return json(200, { data: [] });
    if (method === "POST") sent.push(u);
    // A keyless request (x402) is answered with a lightning-only provider quote: the API key backup pays it.
    if (method === "POST" && new Headers(init.headers || {}).get("x-x402") === "true") {
      return json(402, { payment: { paymentId: `inv-${++invoices}`, amountUsd: "0.05", accepted: [{ scheme: "lightning-l402" }] } });
    }
    if (method === "POST" && u === "/v1/images/generations") {
      // The image prompt sets the reported price: "COST108" reports $0.0108, else the $0.009 tier.
      // LOSTPIC answers two pictures, the second behind a signed provider link that finds nothing.
      if (/LOSTPIC/.test(JSON.parse(init.body).prompt)) {
        return json(200, { data: [{ b64_json: PNG }, { url: "/api/images/content?id=job-77&X-Amz-Signature=SUPERSECRET" }], cost: 0.018 });
      }
      return json(200, { data: [{ b64_json: PNG }], cost: /COST108/.test(JSON.parse(init.body).prompt) ? 0.0108 : 0.009 });
    }
    if (method === "POST" && u === "/api/v1/chat/completions") {
      const prompt = JSON.stringify(JSON.parse(init.body).messages);
      // A provider that answers without a price.
      if (/NOCOST/.test(prompt)) return json(200, { choices: [{ message: { content: "ok" } }] });
      // A slow model: answers only when the run's deadline aborts the request.
      if (/SLOW/.test(prompt)) return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason ?? new Error("aborted")), { once: true });
        if (slowSignals.push(init.signal) === 4) slowDispatched.resolve();
      });
      if (/BAD/.test(prompt)) return json(400, { error: { message: "stub: bad request" } });
      // A provider whose upstream failed: a server error.
      if (/BOOM/.test(prompt)) return json(502, { error: { message: "stub: upstream failed" } });
      return json(200, { choices: [{ message: { content: "ok" } }], x_nanogpt_pricing: { costUsd: 0.4 } });
    }
    if (method === "POST" && u === "/api/generate-video" && refuseVideo) return refuseVideo();
    if (method === "POST" && u === "/api/generate-video") return json(200, { runId: "vid1", cost: 0.25 });
    if (method === "GET" && u.startsWith("/api/video/status")) return json(200, { data: { status: "FAILED", error: "content policy" } });
    return json(404, { error: `stub: no route ${method} ${u}` });
  };
  // The hosted deadline's timer does not hold the process open; this does, while a run waits for it.
  keepAlive = setInterval(() => {}, 1000);
  out = await mkdtemp(join(tmpdir(), "sale-meter-"));
  registry = await loadTools({ dirs: [], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
});
after(async () => {
  globalThis.fetch = realFetch;
  clearInterval(keepAlive);
  await rm(out, { recursive: true, force: true });
});

const llm = (id, prompt) => ({ id, type: "llm", fields: { model: "openai/o1", prompt, maxTokens: 100 } });
const LINE = 6_000_000n; // a quoted line, nano-USD
async function failedRun(graph, { ms = null, ctx = {} } = {}) {
  const call = () => registry.callTool({ name: "run_noodle", arguments: { graph, inputs: {} } }, ctx);
  try { await (ms ? withHostedRun(call, ms) : call()); } catch (e) { return e; }
  assert.fail("the run was expected to fail");
}
const byId = (m) => Object.fromEntries(m.nodes.map((n) => [n.nodeId, [n.basis, n.usdNano]]));

test("4 x o1 a slow provider never answered, stopped by the run's deadline: each dispatched call is charged its line", { timeout: 10_000 }, async t => {
  const graph = { v: 1, nodes: ["a", "b", "c", "d"].map((id) => llm(id, "SLOW")), links: [] };
  // Both the timer and the monotonic deadline must start from the same
  // clock. Advance it only after all four mock requests are in flight.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const ctx = pricedCtx(graph);
  const pending = failedRun(graph, { ms: 300, ctx });
  await Promise.race([slowDispatched.promise, pending]);
  assert.equal(slowSignals.length, 4);
  assert.equal(ctx.requestsSent.count, 4);
  now = 299;
  t.mock.timers.tick(299);
  assert.ok(slowSignals.every(signal => !signal.aborted));
  now = 300;
  t.mock.timers.tick(1);
  const e = await pending;
  assert.ok(slowSignals.every(signal => signal.aborted && signal.reason?.code === "HOSTED_RUN_TIMEOUT"));
  assert.ok(e.runResult, "the failure carries the run record");
  const quoted = ["a", "b", "c", "d"].map((nodeId) => ({ nodeId, usdNano: LINE }));
  // A price that fell since the quote is passed on: line* = min(quoted, fresh).
  const fresh = [{ nodeId: "a", usdNano: LINE - 1n }, { nodeId: "b", usdNano: LINE + 1n }];
  const m = meterRun({ runResult: e.runResult, quoted, fresh, graph, requestsSent: ctx.requestsSent.count });
  assert.deepEqual(byId(m), { a: [BASIS.bound, LINE - 1n], b: [BASIS.bound, LINE], c: [BASIS.bound, LINE], d: [BASIS.bound, LINE] });
  assert.equal(m.meteredNano, 4n * LINE - 1n);
  assert.deepEqual(byId(meterRun({ runResult: e.runResult, quoted, fresh, graph })), byId(m));
  assert.equal(m.limitHit, null);
});

test("an HTTP 400 costs nothing; a video job the provider failed costs nothing even after a reported submit cost", async () => {
  const http = await failedRun({ v: 1, nodes: [llm("a", "BAD")], links: [] });
  const mh = meterRun({ runResult: http.runResult, quoted: [{ nodeId: "a", usdNano: LINE }], graph: { nodes: [{ id: "a", type: "llm" }] } });
  assert.deepEqual(byId(mh), { a: [BASIS.provider_refused, 0n] });
  assert.equal(mh.nodes[0].code, "http");
  assert.equal(mh.nodes[0].status, undefined, "a refusal (4xx) keeps no status");
  assert.deepEqual(compactNodes(mh.nodes), [["a", "0", "h", "http"]]);

  const graph = { v: 1, nodes: [{ id: "v", type: "tvideo", fields: { model: "kling-v26-std", prompt: "x", duration: "5" } }], links: [] };
  const video = await failedRun(graph);
  assert.equal(video.runResult.nodes.v.costUsd, 0.25, "the submit reported its cost");
  const mv = meterRun({ runResult: video.runResult, quoted: [{ nodeId: "v", usdNano: 250_000_000n }], graph });
  assert.deepEqual(byId(mv), { v: [BASIS.provider_refunded, 0n] });
  assert.equal(mv.meteredNano, 0n);
});

test("a refused or failed request is charged only when its answer states a price the provider billed; a job id, a 402's price, a refunded cost or a redirect is no bill", async () => {
  const graph = { v: 1, nodes: [image("i", "x"), { id: "v", type: "tvideo", fields: { model: "kling-v26-std", prompt: "x", duration: "5" } }], links: [] };
  const answers = {
    "400 with an id": () => json(400, { error: "bad", id: "req_1" }),
    "400 with a job": () => json(400, { error: "bad", runId: "r1" }),
    "402 with a cost": () => json(402, { error: "Insufficient balance", cost: 0.25 }),
    "500 with no price": () => json(500, { error: "down" }),
    "500 with a zero cost": () => json(500, { error: "down", cost: 0 }),
    "500 with a refunded cost": () => json(500, { error: "down", cost: 0.25, refunded: true }),
    "301": () => new Response(null, { status: 301, headers: { location: "/moved" } }),
    "307 to another host": () => new Response(null, { status: 307, headers: { location: "https://other.example/x" } }),
  };
  try {
    for (const [name, answer] of Object.entries(answers)) {
      refuseVideo = answer;
      const ctx = { requestsSent: { count: 0 }, pricedRequests: [{ nodeId: "i", endpoint: "image", model: KLEIN }, { nodeId: "v", endpoint: "video", model: "kling-v26-std" }] };
      const e = await failedRun(graph, { ctx });
      const m = byId(meterRun({ runResult: e.runResult, quoted: [{ nodeId: "i", usdNano: LINE }, { nodeId: "v", usdNano: 250_000_000n }], requestsSent: ctx.requestsSent.count, graph }));
      assert.deepEqual(m.i, [BASIS.reported, 9_000_000n], name);
      assert.equal(m.v[1], 0n, `${name}: ${m.v[0]}`);
    }
    // A price stated in an error answer, in a cost header or the body, is what the provider billed: charged as reported.
    const billed = {
      "500 with a price header": () => new Response("down", { status: 500, headers: { "x-cost": "0.25" } }),
      "500 with a cost in the body": () => json(500, { error: "down", cost: 0.25 }),
      "400 with a cost in the body and a job": () => json(400, { error: "bad", cost: 0.25, runId: "r1" }),
    };
    for (const [name, answer] of Object.entries(billed)) {
      refuseVideo = answer;
      const e = await failedRun(graph, { ctx: { requestsSent: { count: 0 }, pricedRequests: [{ nodeId: "i", endpoint: "image", model: KLEIN }, { nodeId: "v", endpoint: "video", model: "kling-v26-std" }] } });
      const m = meterRun({ runResult: e.runResult, quoted: [{ nodeId: "i", usdNano: LINE }, { nodeId: "v", usdNano: 300_000_000n }], graph });
      assert.deepEqual(byId(m).v, [BASIS.reported, 250_000_000n], name);
      assert.equal(m.nodes.find((n) => n.nodeId === "v").code, "http", `${name}: the record keeps that the step failed`);
    }
  } finally { refuseVideo = null; }
});

test("a provider server error (5xx) still costs the caller nothing, and keeps its status for the receipt", async () => {
  // Through the engine (api_key): the status is read from the error's message, "502: ...".
  const boom = await failedRun({ v: 1, nodes: [llm("a", "BOOM")], links: [] });
  const m = meterRun({ runResult: boom.runResult, quoted: [{ nodeId: "a", usdNano: LINE }], graph: { nodes: [{ id: "a", type: "llm" }] } });
  assert.deepEqual(m.nodes, [{ nodeId: "a", usdNano: 0n, basis: BASIS.provider_refused, code: "http", status: 502 }]);
  assert.deepEqual(compactNodes(m.nodes), [["a", "0", "h", "http", 502]]);
  // In the engine's record shape: a status the error carries (a step that paid an invoice) is used as is;
  // a 4xx, another code, or a message that names no status keeps none.
  const rec = (errors) => ({ nodes: Object.fromEntries(errors.map((e) => [e.nodeId, { started: true, status: "error" }])), errors, payments: [] });
  const quoted = ["b", "c", "d", "e"].map((nodeId) => ({ nodeId, usdNano: LINE }));
  const m2 = meterRun({ runResult: rec([
    { nodeId: "b", code: "http", status: 503, message: "stub" },
    { nodeId: "c", code: "http", message: "429: slow down" },
    { nodeId: "d", code: "x402", status: 500, message: "500: refused after payment" },
    { nodeId: "e", code: "http", message: "upstream said 500: no" },
  ]), quoted });
  assert.deepEqual(m2.nodes.map((n) => [n.nodeId, n.basis, n.code, n.status ?? null]),
    [["b", "h", "http", 503], ["c", "h", "http", null], ["d", "h", "x402", null], ["e", "h", "http", null]]);
  assert.equal(m2.meteredNano, 0n);
});

test("api_key spend meter: once the reported cost reaches the limit, the next call is not sent and costs nothing", async () => {
  const graph = { v: 1, nodes: [llm("a", "first"), llm("b", "second")], links: [{ from: { node: "a", port: "text" }, to: { node: "b", port: "prompt" } }] };
  const spend = createSpendMeter(300_000_000n);
  const before = sent.length;
  const e = await failedRun(graph, { ctx: { spend } });
  assert.equal(sent.length - before, 1, "only the first call left this server");
  assert.deepEqual(spend.snapshot(), { reportedNano: 400_000_000n, refused: 1 });
  const m = meterRun({ runResult: e.runResult, quoted: [{ nodeId: "a", usdNano: LINE }, { nodeId: "b", usdNano: LINE }], graph });
  assert.deepEqual(byId(m), { a: [BASIS.reported, 400_000_000n], b: [BASIS.not_sent, 0n] });
  assert.deepEqual(m.limitHit, { nodeId: "b" });
  // Below the limit nothing is refused.
  const roomy = createSpendMeter(10n ** 9n);
  const ok = await registry.callTool({ name: "run_noodle", arguments: { graph, inputs: {} } }, { spend: roomy, keepRunResult: true });
  assert.equal(roomy.snapshot().refused, 0);
  assert.deepEqual(byId(meterRun({ runResult: ok.runResult, quoted: [{ nodeId: "a", usdNano: LINE }, { nodeId: "b", usdNano: LINE }], graph })),
    { a: [BASIS.reported, 400_000_000n], b: [BASIS.reported, 400_000_000n] });
  assert.throws(() => createSpendMeter(0n), /positive bigint/);
  // A guard already in place keeps its own meter (it is not replaced by a second call).
  const wf = { client: { chat: async () => "x" } };
  guardCostReports(wf);
  guardCostReports(wf, { spend: createSpendMeter(1n) });
  assert.equal(await wf.client.chat(), "x");
});

test("the run record is handed to a caller that asks for it, outside the answer", async () => {
  const graph = { v: 1, nodes: [llm("a", "fine")], links: [] };
  const kept = await registry.callTool({ name: "run_noodle", arguments: { graph, inputs: {} } }, { keepRunResult: true });
  assert.equal(kept.runResult.nodes.a.status, "done");
  assert.equal(Object.keys(kept).includes("runResult"), false);
  assert.equal(JSON.stringify(kept).includes("runResult"), false);
  const plain = await registry.callTool({ name: "run_noodle", arguments: { graph, inputs: {} } });
  assert.equal(plain.runResult, undefined);
});

test("every other row of the evidence table, on run records in the engine's shape", () => {
  const graph = { nodes: [
    { id: "t", type: "text" }, { id: "note", type: "comment" }, { id: "never", type: "llm" }, { id: "gated", type: "image" },
    { id: "r", type: "llm" }, { id: "b", type: "llm" }, { id: "x402", type: "llm" }, { id: "skipErr", type: "llm" },
    { id: "w1", type: "image" }, { id: "w2", type: "image" }, { id: "late", type: "llm" }, { id: "saved", type: "image" }, { id: "refused", type: "llm" },
  ] };
  const runResult = {
    nodes: {
      t: { status: "done", started: true, costUsd: null },
      note: { status: "skipped", started: false },
      never: { status: "error", started: false, costUsd: null },          // a run abort marks pending nodes as errors
      gated: { status: "skipped", started: false, gatedBy: "d" },
      r: { status: "done", started: true, costUsd: 0.00041 },
      b: { status: "done", started: true, costUsd: null },
      x402: { status: "error", started: true, costUsd: null },
      skipErr: { status: "skipped", started: true, skippedOnError: true, costUsd: null },
      w1: { status: "done", started: true, costUsd: null },
      w2: { status: "done", started: true, costUsd: null },
      late: { status: "error", started: true, costUsd: 0.002 },
      saved: { status: "done", started: true, costUsd: 0.009 },
      refused: { status: "error", started: true, costUsd: null },
    },
    errors: [
      { nodeId: "never", message: "run aborted" },
      { nodeId: "x402", code: "x402", message: "payment refused" },
      { nodeId: "skipErr", code: "timeout", message: "node timed out" },
      { nodeId: "late", code: "timeout", message: "poll timed out" },
      { nodeId: "refused", code: "REQUEST_EXCEEDS_QUOTE", message: "not priced" },
    ],
    payments: [{ paymentId: "inv-w1", nodeId: "w1" }, { paymentId: "inv-w2", nodeId: "w2" }],
  };
  const quoted = ["never", "gated", "r", "b", "x402", "skipErr", "w1", "w2", "late", "saved", "refused"].map((nodeId) => ({ nodeId, usdNano: LINE }));
  // Wallet mode: only w2's invoice left the wallet.
  const m = meterRun({ runResult, quoted, graph, debited: new Set(["inv-w2"]), undelivered: new Set(["saved"]) });
  assert.deepEqual(byId(m), {
    never: [BASIS.not_run, 0n], gated: [BASIS.not_run, 0n], r: [BASIS.reported, 410_000n],
    b: [BASIS.not_billed, 0n], x402: [BASIS.provider_refused, 0n], skipErr: [BASIS.not_billed, 0n],
    w1: [BASIS.not_billed, 0n], w2: [BASIS.bound, LINE], late: [BASIS.reported, 2_000_000n],
    saved: [BASIS.not_delivered, 0n], refused: [BASIS.not_sent, 0n],
  });
  assert.equal(m.meteredNano, 410_000n + LINE + 2_000_000n);
  // api_key mode (no wallet evidence): a started call with nothing reported is charged its line.
  const k = byId(meterRun({ runResult, quoted, graph }));
  assert.deepEqual([k.b, k.skipErr, k.w1, k.saved], [[BASIS.bound, LINE], [BASIS.bound, LINE], [BASIS.bound, LINE], [BASIS.reported, 9_000_000n]]);
  // Local steps and notes are never listed; the compact form keeps the evidence code.
  assert.equal("t" in k || "note" in k, false);
  assert.deepEqual(compactNodes(m.nodes).find((n) => n[0] === "x402"), ["x402", "0", "h", "x402"]);
});

test("run-funding debited(): the invoices drawn inside a funded run, and nothing outside one", async () => {
  const funding = createRunFunding({ serial: (fn) => fn(), balance: async () => 10n ** 33n });
  assert.equal(funding.debited(), null);
  const seen = await funding.run({ id: "r1", maxUsd: "1", maxRaw: 10n ** 30n }, async () => {
    assert.deepEqual([...funding.debited()], []);
    funding.authorize(funding.capture(), { paymentId: "inv-1", amountRaw: "1000", amountUsd: "0.001" }, 10n ** 33n);
    const copy = funding.debited();
    copy.set("forged", 1n);
    return funding.debited();
  });
  assert.deepEqual([...seen], [["inv-1", 1_000_000n]], "a copy: the caller cannot add evidence; each invoice keeps its amount in nano-USD");
});

const image = (id, prompt) => ({ id, type: "image", fields: { model: KLEIN, prompt, size: "1024x1024" } });
/** A paid run's context: the requests its pricing allows, counted as they leave (guardPricedRequests). */
const pricedCtx = (graph, extra = {}) => ({ keepRunResult: true, pricedRequests: priceGraph(graph, CATALOGS).requestLimits, requestsSent: { count: 0 }, ...extra });

test("the spend meter never stops what a billed step started: an image whose price reaches the limit is delivered; the next provider call is not sent", async () => {
  // E = $0.009, so the limit (the cap) is $0.0108; this image reports exactly that.
  const one = { v: 1, nodes: [image("i", "COST108 a lighthouse")], links: [] };
  const spend = createSpendMeter(10_800_000n);
  const ok = await registry.callTool({ name: "run_noodle", arguments: { graph: one, inputs: {} } }, { spend, keepRunResult: true });
  assert.equal(ok.isError, undefined, JSON.stringify(ok.content).slice(0, 300));
  assert.equal(ok.runResult.nodes.i.status, "done");
  assert.deepEqual(spend.snapshot(), { reportedNano: 10_800_000n, refused: 0 }, "downloading its output is not a new call");
  const m = meterRun({ runResult: ok.runResult, quoted: [{ nodeId: "i", usdNano: 9_000_000n }], graph: one });
  assert.deepEqual(byId(m), { i: [BASIS.reported, 10_800_000n] });
  assert.equal(m.limitHit, null);
  // An edit after it is a new provider call: refused before it is sent, and named as where the run stopped.
  const two = { v: 1, nodes: [image("i", "COST108 a lighthouse"), { id: "e", type: "edit", fields: { model: "flux-kontext", prompt: "make it blue" } }],
    links: [{ from: { node: "i", port: "image" }, to: { node: "e", port: "image" } }] };
  const limited = createSpendMeter(10_800_000n);
  const before = sent.length;
  const e = await failedRun(two, { ctx: { spend: limited } });
  assert.deepEqual(sent.slice(before), ["/v1/images/generations"], "only the first image left this server");
  assert.equal(e.runResult.nodes.i.status, "done", "the billed image kept its output");
  assert.match(e.runResult.errors.find((x) => x.nodeId === "e").message, /reached the most its quote can charge, so this call was not sent/);
  const m2 = meterRun({ runResult: e.runResult, quoted: [{ nodeId: "i", usdNano: 9_000_000n }, { nodeId: "e", usdNano: 40_000_000n }], graph: two });
  assert.deepEqual(byId(m2), { i: [BASIS.reported, 10_800_000n], e: [BASIS.not_sent, 0n] });
  assert.deepEqual(m2.limitHit, { nodeId: "e" });
});

test("a paid picture that could not be collected is named to the caller, without its link, on a finished and on a failed run", async () => {
  const pic = { ...image("i", "LOSTPIC"), name: "Pic" };
  pic.fields.variations = 2;
  const note = /note: \\"Pic\\": picture 2 of 2 could not be collected and is left out/;
  const ok = await registry.callTool({ name: "run_noodle", arguments: { graph: { v: 1, nodes: [pic], links: [] }, inputs: {} } }, { keepRunResult: true });
  assert.equal(ok.isError, undefined);
  assert.equal(ok.runResult.nodes.i.costUsd, 0.018);
  const failed = await failedRun({ v: 1, nodes: [pic, llm("a", "BAD")], links: [] });
  for (const reply of [JSON.stringify(ok), JSON.stringify(await failed.salvage())]) {
    assert.match(reply, note);
    assert.doesNotMatch(reply, /SUPERSECRET|job-77/);
  }
});

test("a graph the engine refuses before the run starts sends nothing and leaves no record to charge", async () => {
  const edit = (prompt) => ({ id: "e", type: "edit", fields: { model: "flux-kontext", prompt } });
  const alone = { v: 1, nodes: [edit("make it blue")], links: [] };
  const after = { v: 1, nodes: [image("i", "a lighthouse"), edit("")], links: [{ from: { node: "i", port: "image" }, to: { node: "e", port: "image" } }] };
  for (const [graph, why] of [[alone, /no image input/], [after, /no edit instruction/]]) {
    const ctx = pricedCtx(graph), before = sent.length;
    const e = await failedRun(graph, { ctx });
    assert.match(e.message, why);
    assert.equal(sent.length, before, "nothing was sent");
    assert.equal(ctx.requestsSent.count, 0);
    assert.equal(e.runResult, undefined);
    assert.equal(e.salvage, undefined);
  }
});

test("api_key: a step that fails in its runner before sending anything costs nothing; one that sent and reported nothing is charged its line", async () => {
  const quoted = (...ids) => ids.map((nodeId) => ({ nodeId, usdNano: nodeId === "e" ? 40_000_000n : 9_000_000n }));
  // An edit with no image input: no request left at all.
  // (onError: a step that may be skipped is not refused before the run starts.)
  const alone = { v: 1, nodes: [{ id: "e", type: "edit", fields: { model: "flux-kontext", prompt: "make it blue", onError: "skip" } }], links: [] };
  const c1 = pricedCtx(alone);
  const before = sent.length;
  const e1 = await failedRun(alone, { ctx: c1 });
  assert.equal(sent.length, before, "nothing was sent");
  assert.match(e1.runResult.errors[0].message, /no image input/);
  assert.equal(c1.requestsSent.counting, true);
  assert.equal(c1.requestsSent.count, 0);
  assert.deepEqual(byId(meterRun({ runResult: e1.runResult, quoted: quoted("e"), graph: alone, requestsSent: 0 })), { e: [BASIS.not_sent, 0n] });
  // Without the count there is no evidence it was not sent: its line, as before.
  assert.deepEqual(byId(meterRun({ runResult: e1.runResult, quoted: quoted("e"), graph: alone })), { e: [BASIS.bound, 40_000_000n] });
  // A billed image, then an edit whose instruction is empty: the one request that left is the image's.
  const after = { v: 1, nodes: [image("i", "a lighthouse"), { id: "e", type: "edit", fields: { model: "flux-kontext", prompt: "", onError: "skip" } }],
    links: [{ from: { node: "i", port: "image" }, to: { node: "e", port: "image" } }] };
  const c2 = pricedCtx(after);
  const e2 = await failedRun(after, { ctx: c2 });
  assert.match(e2.runResult.errors.find((x) => x.nodeId === "e").message, /no edit instruction/);
  assert.equal(c2.requestsSent.count, 1);
  assert.deepEqual(byId(meterRun({ runResult: e2.runResult, quoted: quoted("i", "e"), graph: after, requestsSent: c2.requestsSent.count })),
    { i: [BASIS.reported, 9_000_000n], e: [BASIS.not_sent, 0n] });
  // A step that did send, and was answered without a price, is charged its line: the count shows a request no evidence accounts for.
  const silent = { v: 1, nodes: [image("i", "a lighthouse"), llm("a", "NOCOST please")], links: [] };
  const c3 = pricedCtx(silent);
  const ok = await registry.callTool({ name: "run_noodle", arguments: { graph: silent, inputs: {} } }, c3);
  assert.equal(c3.requestsSent.count, 2);
  assert.deepEqual(byId(meterRun({ runResult: ok.runResult, quoted: [...quoted("i"), { nodeId: "a", usdNano: LINE }], graph: silent, requestsSent: c3.requestsSent.count })),
    { i: [BASIS.reported, 9_000_000n], a: [BASIS.bound, LINE] });
});

test("wallet with the API key backup: an invoice the engine never saw means no step counts as not billed", async () => {
  const pool = createRunFunding({ serial: async (fn) => fn(), balance: async () => 10n ** 33n, requireScope: true });
  const backed = await loadTools({ dirs: [], baseUrl: "https://backup.example", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {},
    payment: async () => { throw new Error("no Nano payment expected"); }, backupKey: "fixture-key", authorizeBackup: pool.authorizeBackup });
  const graph = { v: 1, nodes: [llm("a", "NOCOST please")], links: [] };
  const ctx = pricedCtx(graph);
  let debited = null;
  const ok = await pool.run({ id: "backup-1", maxUsd: "1", maxRaw: 10n ** 30n }, async () => {
    const r = await backed.callTool({ name: "run_noodle", arguments: { graph, inputs: {} } }, ctx);
    debited = pool.debited();
    return r;
  });
  // The key paid a quote the wallet budget debited; the engine saw a plain answer with no price.
  assert.equal(debited.size, 1);
  assert.deepEqual(ok.runResult.payments, []);
  assert.equal(ok.runResult.nodes.a.costUsd, null);
  const quoted = [{ nodeId: "a", usdNano: LINE }];
  assert.deepEqual(byId(meterRun({ runResult: ok.runResult, quoted, graph, debited })), { a: [BASIS.bound, LINE] });
  assert.deepEqual(byId(meterRun({ runResult: ok.runResult, quoted, graph, debited, requestsSent: ctx.requestsSent.count })), { a: [BASIS.bound, LINE] });
  // The same record with every invoice tied to a step keeps the rule: no invoice of its own, not billed.
  assert.deepEqual(byId(meterRun({ runResult: ok.runResult, quoted, graph, debited: new Set() })), { a: [BASIS.not_billed, 0n] });
});

test("an invoice paid before the provider failed the step: charged as if it ran; refused before payment, nothing", () => {
  const graph = { nodes: [{ id: "s", type: "llm" }, { id: "f", type: "llm" }, { id: "t", type: "llm" }] };
  const runResult = {
    nodes: {
      s: { status: "skipped", started: true, skippedOnError: true, costUsd: null },
      f: { status: "error", started: true, costUsd: null },
      t: { status: "done", started: true, costUsd: 0.001 },
    },
    errors: [
      { nodeId: "s", code: "x402", paymentId: "inv-paid", message: "NanoGPT x402 completion could not be verified. Payment inv-paid." },
      { nodeId: "f", code: "x402", paymentId: "inv-over", message: "Provider invoices exceed the approved run budget" },
    ],
    payments: [
      { nodeId: "s", paymentId: "inv-paid", status: "callback-returned", stage: "completion" },
      { nodeId: "f", paymentId: "inv-over", status: "callback-failed", stage: "payment" },
      { nodeId: "t", paymentId: "inv-t", status: "callback-returned", stage: "completion" },
    ],
  };
  const quoted = [{ nodeId: "s", usdNano: 50_000_000n }, { nodeId: "f", usdNano: 50_000_000n }, { nodeId: "t", usdNano: 2_000_000n }];
  // Wallet mode: inv-paid and inv-t left the wallet; the over-budget invoice was refused before it was paid.
  const m = meterRun({ runResult, quoted, graph, debited: new Set(["inv-paid", "inv-t"]) });
  assert.deepEqual(byId(m), { s: [BASIS.bound, 50_000_000n], f: [BASIS.provider_refused, 0n], t: [BASIS.reported, 1_000_000n] });
  // Without wallet evidence, a payment whose callback ran (or failed part way) may have left: charged as if it ran.
  const unknown = byId(meterRun({ runResult, quoted, graph }));
  assert.deepEqual([unknown.s, unknown.f], [[BASIS.bound, 50_000_000n], [BASIS.bound, 50_000_000n]]);
});

test("reported prices are read exactly, however large: nothing is misread or thrown", () => {
  assert.equal(reportedNano(1e21), 10n ** 30n);
  assert.equal(reportedNano(Number.MAX_VALUE), BigInt(Number.MAX_VALUE) * 1_000_000_000n);
  assert.equal(reportedNano(2 ** 53), 2n ** 53n * 1_000_000_000n);
  assert.equal(reportedNano(1e20), 10n ** 29n);
  assert.equal(reportedNano(0.00041), 410_000n);
  assert.equal(reportedNano(1e-12), 1n);
  assert.equal(reportedNano(-1), null);
  const m = meterRun({ runResult: { nodes: { a: { status: "done", started: true, costUsd: 1e21 } }, errors: [], payments: [] },
    quoted: [{ nodeId: "a", usdNano: 1n }], graph: { nodes: [{ id: "a", type: "llm" }] } });
  assert.equal(m.meteredNano, 10n ** 30n);
});

test("a step priced for two calls (decide's pick mode) that errored after one reported: at least its line, unless the failing call was refused unpaid", () => {
  // The two asks go out together; the step ends at the first that fails, and a price that comes back later is dropped.
  const graph = { nodes: [{ id: "d", type: "decide" }, { id: "l", type: "llm" }] };
  const quoted = [{ nodeId: "d", usdNano: LINE }, { nodeId: "l", usdNano: LINE }];
  const run = (code, payments = []) => ({
    nodes: { d: { status: "error", started: true, costUsd: 0.0001 }, l: { status: "error", started: true, costUsd: 0.0001 } },
    errors: [{ nodeId: "d", code, message: "x" }, { nodeId: "l", code, message: "x" }], payments,
  });
  // The calls each step was priced for, from the pricing's request limits.
  const decide = { v: 1, nodes: [image("i1", "a"), image("i2", "b"), { id: "d", type: "decide", fields: { model: "d/judge", question: "Which?" } }],
    links: [{ from: { node: "i1", port: "image" }, to: { node: "d", port: "img1" } }, { from: { node: "i2", port: "image" }, to: { node: "d", port: "img2" } }] };
  const calls = callsPerStep(priceGraph(decide, { ...CATALOGS, decision: [{ id: "d/judge", pricing: { prompt: 10, completion: 0 } }] }).requestLimits);
  assert.deepEqual([calls.get("d"), calls.get("i1"), calls.size], [2, 1, 3]);
  // Stopped by a deadline or an abort while its sibling had reported: the line (the llm, one call, keeps its report).
  for (const code of ["timeout", "aborted"]) {
    assert.deepEqual(byId(meterRun({ runResult: run(code), quoted, graph, calls })), { d: [BASIS.bound, LINE], l: [BASIS.reported, 100_000n] }, code);
  }
  // The failing ask was refused by the provider before any payment: the report covers the one that was billed.
  assert.deepEqual(byId(meterRun({ runResult: run("http"), quoted, graph, calls })).d, [BASIS.reported, 100_000n]);
  // Refused after its invoice was paid: money left for it, so the line again.
  const paid = [{ nodeId: "d", paymentId: "inv-d", status: "callback-returned" }];
  assert.deepEqual(byId(meterRun({ runResult: run("http", paid), quoted, graph, calls, debited: new Set(["inv-d"]) })).d, [BASIS.bound, LINE]);
  // A report already above the line is kept; without call counts every step makes one call, as before.
  const dear = { ...run("timeout"), nodes: { ...run("timeout").nodes, d: { status: "error", started: true, costUsd: 0.01 } } };
  assert.deepEqual(byId(meterRun({ runResult: dear, quoted, graph, calls })).d, [BASIS.reported, 10_000_000n]);
  assert.deepEqual(byId(meterRun({ runResult: run("timeout"), quoted, graph })).d, [BASIS.reported, 100_000n]);
});

test("a graph whose node ids are numbers is metered on the same lines: the run record keys them as strings", () => {
  const graph = { nodes: [{ id: 3, type: "image" }, { id: 4, type: "llm" }] };
  const quoted = [{ nodeId: 3, usdNano: 9_000_000n }, { nodeId: 4, usdNano: LINE }];
  const runResult = {
    nodes: { 3: { status: "done", started: true, costUsd: null }, 4: { status: "error", started: true, costUsd: 0.0001 } },
    errors: [{ nodeId: 4, code: "timeout", message: "x" }], payments: [],
  };
  const m = meterRun({ runResult, quoted, graph, calls: callsPerStep([{ nodeId: 4 }, { nodeId: 4 }]) });
  assert.equal(m.nodes.length, 2, "one entry per step, not one per spelling of its id");
  assert.deepEqual(byId(m), { 3: [BASIS.bound, 9_000_000n], 4: [BASIS.bound, LINE] });
  assert.equal(m.meteredNano, 9_000_000n + LINE);
});

test("an async job the provider accepted (it has a job id) whose later status poll is refused is charged its line, not zero", () => {
  const graph = { nodes: [{ id: "v", type: "tvideo" }, { id: "w", type: "tvideo" }] };
  const runResult = {
    nodes: { v: { status: "error", started: true, costUsd: null, runId: "job-1" }, w: { status: "error", started: true, costUsd: null } },
    errors: [{ nodeId: "v", code: "http", message: "HTTP 404 on status" }, { nodeId: "w", code: "http", message: "HTTP 400" }],
    payments: [],
  };
  const quoted = [{ nodeId: "v", usdNano: LINE }, { nodeId: "w", usdNano: LINE }];
  // v was accepted (job id) and its poll failed: billable. w's submit itself was refused: nothing.
  assert.deepEqual(byId(meterRun({ runResult, quoted, graph })), { v: [BASIS.bound, LINE], w: [BASIS.provider_refused, 0n] });
});

test("wallet mode: a step whose invoice the run's budget debited but whose wallet send then failed reached no provider: not billed (S4 repair 2)", () => {
  // As src/wallet.mjs pays: run-funding debits the invoice (authorize), then the send fails before it is
  // published (a Nano RPC or work-server outage), so the engine records the callback as failed (code x402).
  const graph = { nodes: [{ id: "a", type: "llm" }, { id: "b", type: "llm" }, { id: "c", type: "llm" }, { id: "p", type: "llm" }] };
  const runResult = {
    nodes: {
      a: { status: "done", started: true, costUsd: 0.0000162 },
      b: { status: "error", started: true, costUsd: null },
      c: { status: "error", started: true, costUsd: null },
      p: { status: "error", started: true, costUsd: null },
    },
    errors: [
      { nodeId: "b", code: "x402", paymentId: "inv-b", stage: "payment", message: "Cannot confirm the x402 transfer." },
      { nodeId: "c", code: "x402", paymentId: "inv-c", stage: "completion", message: "NanoGPT x402 completion could not be verified." },
      { nodeId: "p", code: "aborted", message: "run aborted" },
    ],
    payments: [
      { nodeId: "a", paymentId: "inv-a", status: "callback-returned", stage: "completion" },
      { nodeId: "b", paymentId: "inv-b", status: "callback-failed", stage: "payment" },
      { nodeId: "c", paymentId: "inv-c", status: "callback-returned", stage: "completion" },
      // Still in flight when the run record was taken: debited, so it may yet go out.
      { nodeId: "p", paymentId: "inv-p", status: "callback-pending", stage: "payment" },
    ],
  };
  const quoted = ["a", "b", "c", "p"].map((nodeId) => ({ nodeId, usdNano: LINE }));
  const debited = new Set(["inv-a", "inv-b", "inv-c", "inv-p"]);
  const m = meterRun({ runResult, quoted, graph, debited });
  // b: this server never sent its payment, so the caller pays nothing for it (the operator absorbs a send
  // that reported a failure but went out). c: paid, then the provider failed it: its line (S3 R8, unchanged).
  assert.deepEqual(byId(m), { a: [BASIS.reported, 16_200n], b: [BASIS.not_billed, 0n], c: [BASIS.bound, LINE], p: [BASIS.bound, LINE] });
  assert.deepEqual(compactNodes(m.nodes).find((n) => n[0] === "b"), ["b", "0", "w", "x402"]);
  assert.equal(m.meteredNano, 16_200n + 2n * LINE);
  // The same failure with an invoice the run never debited (refused before the send: at the quote's
  // limit, or for want of funds) keeps its own rule: the provider_refused basis, nothing charged.
  assert.deepEqual(byId(meterRun({ runResult, quoted, graph, debited: new Set(["inv-a", "inv-c", "inv-p"]) })).b, [BASIS.provider_refused, 0n]);
  // Without wallet evidence (debited unknown), a callback that ran at all may have sent the money: its line, as before.
  assert.deepEqual(byId(meterRun({ runResult, quoted, graph })).b, [BASIS.bound, LINE]);
});

test("wallet mode: a step billed with no reported price is charged what its own invoice took, not its line, and the record says so", () => {
  const rec = (status) => ({ nodes: { a: { status, started: true, costUsd: null } }, errors: status === "error" ? [{ nodeId: "a", code: "http", status: 500 }] : [],
    payments: [{ paymentId: "inv-1", nodeId: "a", status: "paid" }] });
  for (const status of ["done", "error"]) {
    const m = meterRun({ runResult: rec(status), quoted: [{ nodeId: "a", usdNano: LINE }], debited: new Map([["inv-1", 100_000n]]) });
    assert.deepEqual(byId(m), { a: [BASIS.bound, 100_000n] }, status);
    assert.equal(m.nodes[0].invoice, true);
    assert.equal(compactNodes(m.nodes)[0][5], "invoice");
    // An amount that is not known: the line, as before.
    const old = meterRun({ runResult: rec(status), quoted: [{ nodeId: "a", usdNano: LINE }], debited: new Set(["inv-1"]) });
    assert.deepEqual(byId(old), { a: [BASIS.bound, LINE] });
    assert.equal(old.nodes[0].invoice, undefined);
  }
});

test("a maker's SDK onSend is not a dispatch if the hosted deadline stops its chat locally", async t => {
  const { currentProviderStep, providerAttempts } = await import("../src/provider-costs.mjs");
  const graph = { v: 1, nodes: [{ id: "move", type: "motiondirector", fields: { model: "openai/o1", prompt: "sway slowly" } }], links: [] };
  const ctx = pricedCtx(graph), before = sent.length;
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() + (currentProviderStep() ? 1e8 : 0));
  const e = await failedRun(graph, { ms: 60_000, ctx });
  assert.equal(sent.length, before);
  const quoted = [{ nodeId: "move", usdNano: LINE }];
  assert.deepEqual(byId(meterRun({ runResult: e.runResult, graph, quoted, requestsSent: ctx.requestsSent.count })), { move: [BASIS.not_sent, 0n] });
  assert.deepEqual(providerAttempts(e.runResult.nodes.move).map(call => call.sent), [false]);
  assert.equal(ctx.requestsSent.count, 0);
});

for (const retry of ["deadline", 401, 402, 403, 429, 500, "lost"]) test(`an unpaid 402 followed by backup authorization and a keyed retry facing ${retry}`, async t => {
  const pool = createRunFunding({ serial: async fn => fn(), balance: async () => 10n ** 33n, requireScope: true });
  let expired = false, debited, posts = 0;
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (...args) => {
    const [, init] = args;
    if (init?.method !== "POST") return fetch(...args);
    assert.equal(args.length, 2, "no dispatch callback passed to transport");
    assert.deepEqual(Reflect.ownKeys(init).sort(), ["body", "headers", "method", "redirect", "signal"]);
    if (++posts === 1) return fetch(...args);
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-key");
    if (retry === "lost") throw Error("connection lost");
    return json(retry, { error: "fixture" });
  });
  const backed = await loadTools({ dirs: [], baseUrl: "https://backup.example", outDir: out, publicBase: "http://127.0.0.1:1", log() {},
    payment: async () => { throw new Error("no Nano payment expected"); }, backupKey: "fixture-key",
    async authorizeBackup(...args) { await pool.authorizeBackup(...args); expired = retry === "deadline"; } });
  const graph = { v: 1, nodes: [llm("a", "NOCOST please")], links: [] };
  const ctx = pricedCtx(graph);
  const now = performance.now.bind(performance);
  t.mock.method(performance, "now", () => now() + (expired ? 1e8 : 0));
  const e = await pool.run({ id: "backup-retry", maxUsd: "1", maxRaw: 10n ** 30n }, async () => {
    try {
      await withHostedRun(() => backed.callTool({ name: "run_noodle", arguments: { graph, inputs: {} } }, ctx), 60_000);
    } catch (error) { debited = pool.debited(); return error; }
    assert.fail("the run should have failed");
  });
  assert.equal(debited.size, 1, "authorization still reserves the invoice");
  assert.equal(posts, expired ? 1 : 2);
  const quoted = [{ nodeId: "a", usdNano: LINE }];
  const expected = expired ? [BASIS.not_sent, 0n]
    : retry === "lost" || retry === 500 ? [BASIS.bound, LINE] : [BASIS.provider_refused, 0n];
  assert.deepEqual(byId(meterRun({ runResult: e.runResult, graph, quoted, debited, requestsSent: ctx.requestsSent.count })), { a: expected });
  assert.equal(ctx.requestsSent.count, expired ? 0 : 1);
});
