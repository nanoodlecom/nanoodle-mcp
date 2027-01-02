import test from "node:test";
import assert from "node:assert/strict";
import { Workflow } from "nanoodle";
import { guardPricedRequests, priceGraph } from "../src/custom-workflow.mjs";
import {
  createSpendMeter, currentProviderStep, guardCostReports, providerAttempts, recordPricedRequest,
} from "../src/provider-costs.mjs";
import { BASIS, callsPerStep, compactNodes, meterRun } from "../src/sale/meter.mjs";
import { invoicedCost } from "../src/sale/tool-failure.mjs";
import { finishedStepsWords, partialStepsOf, partialStepsWords } from "../src/sale/words.mjs";
import { BUILDER, chat, graph, replies } from "./fixtures/patchling.mjs";

const line = usdNano => [{ nodeId: "result", usdNano }];
const failure = code => Object.assign(new Error(code), { code });

// Exercise optional repairs and failed payments independently of a browser.
// Like the SDK, emit node-start from each step's own async continuation, report
// prices and invoices through the client's io, and keep only the total in the
// engine record. A maker can finish even when a repair fails.
async function scripted(type, replies, { spend, failed = false } = {}) {
  const payments = [], seen = [];
  const wf = {
    graph: graph(type),
    client: {
      async chat(i, io) {
        const { usd, code, invoice, header, undo, replay, neverLeft, bound = 0.02 } = replies[i];
        seen.push(currentProviderStep());
        const unsent = io.onSend(() => neverLeft);
        if (!neverLeft) recordPricedRequest({ usd: bound });
        if (replay) {
          unsent();
          io.onSend();
          recordPricedRequest({ usd: bound });
        }
        if (invoice) io.trackPayment(invoice, Promise.resolve());
        if (undo) unsent();
        if (header != null) io.onPrice({ usd: header });
        if (usd !== undefined) io.onCost({ usd });
        if (code) throw failure(code);
      },
    },
    async run(inputs, { onProgress }) {
      await Promise.resolve();
      onProgress({ type: "node-start", nodeId: "result" });
      const record = { started: true, status: failed ? "error" : "done", costUsd: null };
      const io = {
        onSend: () => () => {},
        onPrice: () => () => {},
        onCost: c => { if (c?.usd != null) record.costUsd += c.usd; },
        trackPayment: p => payments.push({ ...p, nodeId: "result" }),
      };
      let lastError;
      for (let i = 0; i < replies.length; i++) {
        try { await this.client.chat(i, io); } catch (e) { lastError = e; }
      }
      const result = { nodes: { result: record }, payments, errors: [] };
      if (failed) {
        result.errors.push({ nodeId: "result", code: lastError?.code ?? "empty-result" });
        throw Object.assign(failure("run-failed"), { result });
      }
      return result;
    },
  };
  const runResult = await guardCostReports(wf, { spend }).run().catch(e => {
    if (!failed || !e.result) throw e;
    return e.result;
  });
  assert.ok(seen.every(id => id === "result"));
  assert.equal(currentProviderStep(), null);
  assert.doesNotMatch(JSON.stringify(runResult), /boundNano/);
  const meter = options => meterRun({
    graph: wf.graph, runResult, quoted: line(100_000_000n), calls: new Map([["result", 9]]), ...options,
  });
  return { meter, runResult, sent: seen.length };
}

for (const type of ["game", "draw2d", "build3d", "circuit", "case", "program"]) {
  test(`${type} retains the price of a failed build and charges no unused repairs`, async () => {
    const { meter } = await scripted(type, [{ usd: 0.004 }], { failed: true });
    assert.deepEqual(meter().nodes, [{ nodeId: "result", usdNano: 4_000_000n, basis: BASIS.reported, code: "empty-result" }]);
    const refused = await scripted(type, [{ usd: 0.004 }, { code: "http" }]);
    assert.deepEqual(refused.meter().nodes, [{ nodeId: "result", usdNano: 4_000_000n, basis: BASIS.reported }]);
  });

  test(`${type} keeps reported and missing prices separate even if the step finishes`, async () => {
    const { meter } = await scripted(type, [{ usd: 0.004 }, { usd: null, replay: true }, { usd: 0.001 }]);
    const charge = meter();
    assert.deepEqual(charge.nodes, [{ nodeId: "result", usdNano: 25_000_000n, basis: BASIS.bound, partial: true }]);
    assert.equal(meter({ fresh: line(20_000_000n) }).meteredNano, 20_000_000n);
    assert.equal(meter({ quoted: line(1_000_000n) }).meteredNano, 5_000_000n, "a reported overrun survives");
    assert.equal(meter({ undelivered: new Set(["result"]) }).nodes[0].basis, BASIS.not_delivered);
    const steps = partialStepsOf(compactNodes(charge.nodes));
    assert.match(finishedStepsWords(steps), /no full price/);
    assert.match(partialStepsWords(steps), /no full price/);
    assert.doesNotMatch(finishedStepsWords(steps), /step failed/);
  });
}

test("a reported build still counts when a swallowed repair reaches the spend limit", async () => {
  const spend = createSpendMeter(4_000_000n);
  const { meter, sent } = await scripted("game", [{ usd: 0.004 }, { usd: 0.5 }], { spend });
  assert.equal(sent, 1);
  assert.deepEqual(meter().limitHit, { nodeId: "result" });
  assert.equal(meter().meteredNano, 4_000_000n);
  assert.deepEqual(spend.snapshot(), { reportedNano: 4_000_000n, refused: 1 });
});

test("an unsent, locally blocked or free request never consumes a repair allowance", async () => {
  for (const reply of [{ neverLeft: true }, { undo: true }, { code: "REQUEST_EXCEEDS_QUOTE" }]) {
    const { meter } = await scripted("game", [reply], { failed: true });
    assert.equal(meter().nodes[0].basis, BASIS.not_sent);
    assert.equal(meter().meteredNano, 0n);
  }
  const { meter } = await scripted("draw2d", [{ usd: 0 }, { code: "auth", undo: true }]);
  assert.equal(meter().nodes[0].basis, BASIS.reported);
  assert.equal(meter().meteredNano, 0n);
});

test("time out after dispatch with and without a header price, and reject a negative price", async () => {
  const { meter } = await scripted("build3d", [
    { header: 0.007, code: "timeout" }, { usd: -0.001 }, { code: "timeout", bound: 0.003 },
  ], { failed: true });
  assert.equal(meter().meteredNano, 30_000_000n);
  assert.equal(meter().nodes[0].basis, BASIS.bound);
});

test("a missing wallet price uses the actual paid invoices, ignoring a failed wallet send", async () => {
  const paid = paymentId => ({ status: "callback-returned", paymentId });
  const { meter } = await scripted("game", [
    { usd: 0.004, invoice: paid("a") }, { invoice: paid("b"), replay: true },
    { code: "x402", invoice: { paymentId: "c", status: "callback-failed" } },
  ]);
  const debited = new Map([["a", 4_000_000n], ["b", 2_000_000n], ["c", 1_000_000n]]);
  const m = meter({ debited });
  assert.deepEqual(m.nodes, [{ nodeId: "result", usdNano: 6_000_000n, basis: BASIS.bound, invoice: true, partial: true }]);
  assert.match(finishedStepsWords(partialStepsOf(compactNodes(m.nodes))), /what this server paid/);
  assert.equal(meter({ debited, quoted: [] }).meteredNano, 6_000_000n, "saved tool without priced lines");
});

test("a maker's known invoice never masks a missing price on an API-key backup call", async () => {
  const invoice = { status: "callback-returned", paymentId: "wallet" };
  const debited = new Map([["wallet", 4_000_000n], ["backup", 2_000_000n]]);
  const mixed = await scripted("game", [{ invoice }, { bound: 0.01 }]);
  assert.deepEqual(mixed.meter({ debited }).nodes, [{ nodeId: "result", usdNano: 14_000_000n, basis: BASIS.bound }]);
  const priced = await scripted("game", [{ invoice }, { usd: 0.001 }]);
  assert.equal(priced.meter({ debited }).meteredNano, 5_000_000n);
  const saved = invoicedCost({ runResult: priced.runResult, costExact: false }, { wf: { graph: graph("game") } }, debited);
  assert.equal(saved.usd, "0.005");
  assert.match(saved.words, /reported prices plus what this server paid in advance/);
});

test("Motion Director and a simultaneous LLM keep their own allowances on the same model", async () => {
  const g = graph("motiondirector");
  g.nodes.push({ id: 4, type: "llm", fields: { model: BUILDER, prompt: "Write a note", maxTokens: 4096 } });
  const { boundGraph, requestLimits } = priceGraph(new Workflow(g, { quiet: true }).graph, { chat });
  const events = [];
  const fetch = guardPricedRequests(async (_url, init) => {
    const director = init.body.includes("motion.json");
    await new Promise(resolve => setImmediate(resolve));
    events.push([currentProviderStep(), director]);
    const content = director ? replies.motiondirector[0] : "Note";
    return Response.json({ choices: [{ message: { content } }], ...(director ? {} : { cost: 0.001 }) });
  }, requestLimits);
  const wf = new Workflow(boundGraph, { apiKey: "fixture", fetch, quiet: true, catalog: { chat } });
  const runResult = await guardCostReports(wf).run();
  assert.deepEqual(events.sort(), [["4", false], ["result", true]]);
  assert.equal(currentProviderStep(), null);
  const evidence = providerAttempts(runResult.nodes.result);
  assert.equal(evidence.length, 1);
  assert.ok(evidence[0].boundNano > 0n);
  assert.equal(providerAttempts(runResult.nodes[4]), null);
  const meter = meterRun({ graph: g, runResult, quoted: line(100_000_000n), calls: callsPerStep(requestLimits) });
  assert.equal(meter.meteredNano, 1_000_000n + evidence[0].boundNano);
});

async function rejectedDirector(reply, signal, spend) {
  const g = graph("motiondirector");
  const { boundGraph, requestLimits } = priceGraph(new Workflow(g, { quiet: true }).graph, { chat });
  const sent = {};
  const fetch = guardPricedRequests(reply, requestLimits, { sent });
  const wf = new Workflow(boundGraph, { apiKey: "fixture", fetch, quiet: true, catalog: { chat } });
  const runResult = await guardCostReports(wf, { spend }).run({}, { signal }).then(
    () => assert.fail("an invalid or interrupted motion edit cannot succeed"), error => error.result,
  );
  assert.equal(sent.count, 1);
  assert.equal(runResult.nodes.result.status, "error");
  return () => meterRun({ graph: g, runResult, requestsSent: sent.count,
    quoted: line(100_000_000n), calls: callsPerStep(requestLimits) });
}

test("a malformed provider response retains a header price or a known bill for an invalid patch", async () => {
  const headers = { "content-type": "application/json", "x-cost": "0.002" };
  const unreadable = await rejectedDirector(async () => new Response("{", { headers }));
  assert.equal(unreadable().meteredNano, 2_000_000n);
  const invalidDiff = await rejectedDirector(async () => Response.json({
    choices: [{ message: { content: "no change" } }], cost: 0.003,
  }, { headers }));
  assert.equal(invalidDiff().meteredNano, 3_000_000n, "the final body price replaces the header price");
});

test("cancel while reading a priced response and ignore the late body", async () => {
  const abort = new AbortController();
  const spend = createSpendMeter(4_000_000n);
  let late;
  const meter = await rejectedDirector(async () => {
    const stream = new ReadableStream({
      start(controller) {
        late = () => {
          controller.enqueue(new TextEncoder().encode('{"cost":0.2}'));
          controller.close();
        };
        setImmediate(() => abort.abort());
      },
    });
    return new Response(stream, { headers: { "content-type": "application/json", "x-cost": "0.002" } });
  }, abort.signal, spend);
  assert.equal(meter().meteredNano, 2_000_000n);
  assert.equal(spend.snapshot().reportedNano, 2_000_000n);
  late();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(meter().meteredNano, 2_000_000n);
  assert.equal(spend.snapshot().reportedNano, 2_000_000n);
});

test("a real SDK redirect, mock wallet challenge and replay use a single Motion Director allowance", async () => {
  const g = graph("motiondirector");
  const { boundGraph, requestLimits } = priceGraph(new Workflow(g, { quiet: true }).graph, { chat });
  const sent = {}, debited = new Map(), bodies = [];
  const fetch = guardPricedRequests(async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/x402/complete/stub") return Response.json({ settled: true });
    bodies.push(JSON.parse(init.body));
    if (bodies.length === 1) return new Response(null, { status: 307, headers: { location: path + "?redirect" } });
    if (!new Headers(init.headers).has("x-x402-payment-id")) {
      return Response.json({ accepts: [{ scheme: "nano", paymentId: "stub",
        payTo: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet",
        maxAmountRequired: "1000000000000000000000000000", maxAmountRequiredUSD: "0.001" }] }, { status: 402 });
    }
    return Response.json({ choices: [{ message: { content: replies.motiondirector[0] } }] });
  }, requestLimits, { sent });
  const wf = new Workflow(boundGraph, { apiKey: null, fetch, quiet: true, catalog: { chat },
    payment: async ({ paymentId }) => {
      assert.equal(debited.size, 0);
      debited.set(paymentId, 1_000_000n);
    },
  });
  const runResult = await guardCostReports(wf).run({}, { timeoutMs: 3000 });
  assert.equal(debited.size, 1);
  assert.equal(bodies.length, 3);
  assert.ok(bodies.every(b => b.max_tokens === requestLimits[0].limit));
  assert.equal(providerAttempts(runResult.nodes.result).length, 1);
  assert.equal(sent.count, 2, "one challenge, one replay");
  assert.equal(providerAttempts(runResult.nodes.result)[0].dispatches, sent.count);
  const meter = meterRun({ graph: g, runResult, debited, quoted: line(100_000_000n), requestsSent: sent.count });
  assert.deepEqual(meter.nodes, [{ nodeId: "result", usdNano: 1_000_000n, basis: BASIS.bound, invoice: true }]);
  // A redirected, challenged request must not make a different step look sent.
  const other = { ...runResult, nodes: { ...runResult.nodes, localFailure: { started: true, status: "error" } } };
  const accounted = meterRun({ graph: g, runResult: other, requestsSent: sent.count,
    quoted: [...line(100_000_000n), { nodeId: "localFailure", usdNano: 10_000_000n }] });
  assert.equal(accounted.nodes.find(n => n.nodeId === "localFailure").basis, BASIS.not_sent);
});
