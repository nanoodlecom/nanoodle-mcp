import { test } from "node:test";
import assert from "node:assert/strict";
import { startStudio, callMcp, savedInputs, resultText } from "../src/near-site-browser.mjs";

const config = { merchant: "merchant.near", tools: [{ name: "poster" }] };
const payment = { paymentId: "nq_test", status: "payment_required", payTo: "merchant.near", asset: "USDC", amount: "0.01", amountAtomic: "10000" };
const receipt = { outcome: "succeeded", charged: { amount: "0.002" }, refund: { amount: "0.008", status: "sent" } };
const complete = { content: [{ type: "text", text: "A finished result" }], structuredContent: { receipt } };
const store = () => { const data = new Map(); return { setItem: (k, v) => data.set(k, v), getItem: k => data.get(k) || null }; };

test("direct free runs finish once, keep available files and never displace a resumable payment", async () => {
  const storage = store(), calls = [], polls = [], shown = [];
  const output = { content: [{ type: "text", text: "Image: https://example.test/out/qr.png" }], structuredContent: { free: true } };
  const studio = startStudio({ config, storage,
    rpc: async (name, args) => {
      calls.push(name);
      if (name === "poster") return { structuredContent: { payment } };
      return { ...output, isError: !!args.inputs.partial };
    },
    status: async p => { polls.push(p.paymentId); return { status: "expired" }; },
    update: s => shown.push(s),
  });
  for (const partial of [false, true]) {
    const run = await studio.quote("run_noodle", { graph: { v: 1 }, inputs: { partial } });
    assert.equal(run.phase, "finished");
    assert.equal(run.payment, undefined);
    assert.equal(run.result.isError, partial);
    assert.equal(resultText(run.result), output.content[0].text);
    assert.equal(shown.at(-1), run);
  }
  assert.equal(storage.getItem("nanoodle-near-studio:v1"), null);
  await studio.quote("poster", {});
  assert.deepEqual(calls, ["run_noodle", "run_noodle", "poster"]);
  assert.deepEqual(polls, [payment.paymentId]);
  assert.deepEqual(JSON.parse(storage.getItem("nanoodle-near-studio:v1")).map(s => s.name), ["poster"]);
  assert.equal(studio.sessions.length, 3);
});

test("only explicit free custom results can finish without a payment request", async () => {
  for (const [name, hosted, response] of [["run_noodle", false, {}], ["poster", false, { free: true }], ["run_workflow", true, { free: true }]]) {
    const studio = startStudio({ config: { ...config, hosted }, rpc: async () => ({ structuredContent: response }),
      update: () => assert.fail("not a result"), status: () => assert.fail("not a quote") });
    await assert.rejects(studio.quote(name, {}), /could not be quoted/);
    assert.equal(studio.sessions.length, 0);
  }
  const conflict = startStudio({ config, rpc: async () => ({ structuredContent: { free: true, payment } }),
    update: () => assert.fail("not a result"), status: () => assert.fail("not a quote") });
  await assert.rejects(conflict.quote("run_noodle", {}), /cannot include a payment/);
});

test("the first custom request accepts streamed media and a JSON quote without a second call", async () => {
  const args = { graph: { v: 1 }, inputs: {}, _pay_with: "near" };
  const free = { structuredContent: { free: true }, content: [{ type: "text", text: "https://example.test/out/clip.mp4" }] };
  for (const result of [free, { structuredContent: { payment } }]) {
    const output = await callMcp("run_noodle", args, { fetch: async (_, request) => {
      const { params } = JSON.parse(request.body);
      assert.equal(request.headers.Accept, "text/event-stream");
      assert.equal(typeof params._meta.progressToken, "string");
      assert.deepEqual(params.arguments, args);
      if (result !== free) return Response.json({ result });
      return new Response(`data: ${JSON.stringify({ id: 1, result })}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    } });
    assert.deepEqual(output, result);
  }
  await assert.rejects(callMcp("run_noodle", args, {
    fetch: async () => new Response("", { headers: { "Content-Type": "text/event-stream" } }),
  }), /No payment was sent/);
});

test("paid output stays visible while the current structured receipt replaces stale pending copy", () => {
  const content = [{ type: "text", text: "Paid in moonlight, the fox sails home. ✓" },
    { type: "text", text: "charged: $0.002; refund pending" }, { type: "text", text: "Paid 0.01 USDC on NEAR mainnet. Refund pending." }];
  assert.equal(resultText({ content, structuredContent: { receipt } }), content[0].text);
  assert.equal(content.length, 3, "rendering does not change the original MCP response");
  assert.equal(resultText(complete), "A finished result", "an unexpected response never loses its paid text");
  const failed = { content: [{ type: "text", text: "The run failed; refund pending." }], structuredContent: { receipt: { outcome: "run_failed" } } };
  assert.equal(resultText(failed), failed.content[0].text);
});

for (const name of ["run_noodle", "poster"]) test(`browser studio ${name}: quoting does not run, then payment resumes the immutable request`, async () => {
  const calls = [], storage = store(); let checks = 0, finish, showChecking;
  const done = new Promise(resolve => { finish = resolve; });
  const checking = new Promise(resolve => { showChecking = resolve; });
  let permitPayment; const paid = new Promise(resolve => { permitPayment = resolve; });
  const studio = startStudio({ config, storage, pause: async () => {},
    rpc: async (tool, args) => {
      calls.push({ tool, args: structuredClone(args) });
      return args._payment_id ? complete : { structuredContent: { payment, pricing: {} } };
    }, status: async () => { if (checks++ === 0) return { status: "expired", checkingPayment: true }; await paid; return { status: "paid" }; },
    update: session => { if (session.phase === "checking") showChecking(); if (session.phase === "finished") finish(session); } });
  const args = name === "run_noodle" ? { graph: { v: 1 }, inputs: { Topic: "original" }, _pay_with: "usdc" } : { Idea: "original", _pay_with: "usdc" };
  await studio.quote(name, args);
  await checking;
  assert.equal(calls.length, 1); assert.ok(!calls[0].args._payment_id);
  if (args.inputs) args.inputs.Topic = "edited after quote"; else args.Idea = "edited after quote";
  permitPayment(); const session = await done;
  assert.equal(calls.length, 2); assert.equal(calls[1].args._payment_id, payment.paymentId); assert.equal(calls[1].args._pay_with, "usdc");
  assert.equal(name === "run_noodle" ? calls[1].args.inputs.Topic : calls[1].args.Idea, "original");
  assert.equal(session.result, complete);
  assert.ok(!storage.getItem("nanoodle-near-studio:v1").includes("A finished result"), "paid result text is not persisted in the tab's request state");
});

test("browser reload resumes a paid quote without issuing another quote or payment", async () => {
  const storage = store(), calls = []; let finish;
  storage.setItem("nanoodle-near-studio:v1", JSON.stringify([{ name: "poster", args: { Idea: "original", _pay_with: "usdc" }, payment, phase: "waiting" }]));
  const done = new Promise(resolve => { finish = resolve; });
  const studio = startStudio({ config, storage, status: async () => ({ status: "settled" }), pause: async () => {},
    rpc: async (name, args) => { calls.push(args); return complete; }, update: session => { if (session.phase === "finished") finish(); } });
  studio.restore(); await done;
  assert.equal(calls.length, 1); assert.equal(calls[0]._payment_id, payment.paymentId);
});

test("a paid workflow remains recoverable after it leaves the visible showcase", async () => {
  const storage = store(); let finish; const calls = [];
  storage.setItem("nanoodle-near-studio:v1", JSON.stringify([{ name: "image-model-arena", args: { Shared_test_brief: "original" }, payment, phase: "running" }]));
  const done = new Promise(resolve => { finish = resolve; });
  const studio = startStudio({ config, storage, pause: async () => {}, status: async () => ({ status: "settled", receipt }),
    rpc: async (name, args) => { calls.push({ name, args }); return complete; }, update: s => { if (s.phase === "finished") finish(); } });
  studio.restore(); await done;
  assert.equal(calls.length, 1); assert.equal(calls[0].name, "image-model-arena");
  assert.equal(calls[0].args._payment_id, payment.paymentId);
  assert.equal(calls[0].args.Shared_test_brief, "original");
});

test("expired quotes never execute and unexpected destinations are refused", async () => {
  let runs = 0, finish;
  const done = new Promise(resolve => { finish = resolve; });
  const studio = startStudio({ config, storage: store(), status: async () => ({ status: "expired" }), pause: async () => {},
    rpc: async () => { runs++; return { structuredContent: { payment } }; }, update: s => { if (s.phase === "finished") finish(); } });
  await studio.quote("poster", {}); await done; assert.equal(runs, 1);
  const bad = startStudio({ config, status: async () => assert.fail("must not monitor"), update: () => {},
    rpc: async () => ({ structuredContent: { payment: { ...payment, payTo: "attacker.near" } } }) });
  await assert.rejects(bad.quote("poster", {}), /unexpected payment destination/);
});

test("streamed results survive split frames and progress without confusing notifications with the result", async () => {
  const progress = [], workflows = [], encoder = new TextEncoder();
  const wire = 'event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"message":"Rendering","_meta":{"com.nanoodle/workflow":{"v":1,"nodes":[],"links":[]}}}}\n\n' +
    'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Done ✓"}]}}\n\n';
  const response = new Response(new ReadableStream({ start(controller) {
    const bytes = encoder.encode(wire); for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close();
  } }), { headers: { "Content-Type": "text/event-stream" } });
  const r = await callMcp("poster", { _payment_id: "nq_test" }, { fetch: async (url, request) => {
    const body = JSON.parse(request.body);
    assert.equal(typeof body.params._meta.progressToken, "string", "request the channel that carries progress, not only SSE comments");
    assert.deepEqual(body.params.arguments, { _payment_id: "nq_test" }, "progress metadata cannot change the paid argument hash");
    return response;
  }, onProgress: p => progress.push(p), onWorkflow: w => workflows.push(w) });
  assert.deepEqual(progress, ["Rendering"]); assert.equal(r.content[0].text, "Done ✓");
  assert.equal(workflows.length, 1);
});

test("reload attaches to a running workflow and receives its snapshot without executing again", async () => {
  const storage = store(); let check = 0, finish; const seen = [];
  const workflow = { v: 1, nodes: [{ id: "arbitrary", status: "running" }], links: [] };
  storage.setItem("nanoodle-near-studio:v1", JSON.stringify([{ name: "poster", args: { Idea: "original" }, payment, phase: "running" }]));
  const done = new Promise(resolve => { finish = resolve; }); let calls = 0;
  const studio = startStudio({ config, storage, pause: async () => {},
    status: async () => ++check === 1 ? { status: "running", workflow } : { status: "settled", receipt },
    rpc: async () => { calls++; assert.ok(check > 1); return complete; },
    update: session => { seen.push(session.workflow); if (session.phase === "finished") finish(); } });
  studio.restore(); await done;
  assert.ok(seen.includes(workflow)); assert.equal(calls, 1, "only replay the completed result");
});

test("restoring multiple quotes selects the latest unfinished run first", async () => {
  const storage = store(), updates = []; let finish;
  const old = { name: "poster", args: {}, payment: { ...payment, paymentId: "nq_old" }, phase: "finished" };
  const current = { ...old, payment: { ...payment, paymentId: "nq_current" }, phase: "running" };
  storage.setItem("nanoodle-near-studio:v1", JSON.stringify([old, current]));
  const done = new Promise(resolve => { finish = resolve; });
  const studio = startStudio({ config, storage, pause: async () => {}, status: async () => ({ status: "settled", receipt }),
    rpc: async () => complete, update: session => { updates.push(session.payment.paymentId); if (session.payment.paymentId === "nq_current" && session.phase === "finished") finish(); } });
  studio.restore(); await done;
  assert.equal(updates[0], "nq_current");
  assert.deepEqual(studio.sessions.map(s => s.payment.paymentId), ["nq_old", "nq_current"], "history retains chronological order");
});

test("saved workflow inputs omit payment fields and honor required choices/defaults", () => {
  assert.deepEqual(savedInputs({ required: ["Idea", "Mode", "Count", "_payment_id"], properties: {
    Mode: { enum: ["portrait", "landscape"] }, Count: { type: "integer", minimum: 2 },
  } }), { Idea: "a lighthouse at dawn", Mode: "portrait", Count: 2 });
});
