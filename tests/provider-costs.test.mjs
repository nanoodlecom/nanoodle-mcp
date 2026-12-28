import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Workflow } from "nanoodle";
import {
  DEFAULT_CHAT_OUTPUT_TOKENS, createSpendMeter, currentProviderStep, currentProviderType, guardCostReports, providerAttempts,
} from "../src/provider-costs.mjs";
import { BASIS, meterRun } from "../src/sale/meter.mjs";
import { PNG_DATA_URL } from "./fixtures/sdk/mock-server.mjs";

const audio = "https://fixture.test/recording.wav";
const words = { v: 1, nodes: [{ id: "words", type: "transcribe", fields: { model: "fixture/transcript", url: audio } }], links: [] };
const workflow = (graph, fetch, opts) => new Workflow(graph, {
  apiKey: "fixture", baseUrl: "https://provider.test", fetch, quiet: true,
  pollIntervals: { transcribe: 1 }, timeouts: { transcribe: 3000 }, ...opts,
});
const answer = cost => Response.json({ choices: [{ message: { content: "OK" } }], cost });
const failed = error => { if (!error.result) throw error; return error.result; };

test("direct endpoints retain their own identity without reporting or consuming provider costs", async () => {
  const seen = [];
  const endpoint = async (id, spend) => {
    const graph = { v: 1, nodes: [{ id, type: "endpoint", fields: {
      url: "https://hook.test/api/v1/chat/completions", mode: "chat", model: "echo", prompt: "Echo",
    } }], links: [] };
    const wf = workflow(graph, async () => {
      await new Promise(resolve => setImmediate(resolve));
      seen.push([id, currentProviderStep(), currentProviderType()]);
      return answer(10);
    }, { apiKey: null, payment: null });
    const runResult = await guardCostReports(wf, { spend }).run();
    assert.equal(runResult.nodes[id].out.text, "OK");
    assert.equal(runResult.costExact, true);
    assert.equal(runResult.costUsd, 0);
    assert.equal(providerAttempts(runResult.nodes[id]), null);
    assert.deepEqual(meterRun({ graph, runResult, quoted: [] }).nodes, []);
  };
  const spend = createSpendMeter(1_000_000n);
  spend.add({ usd: 0.001 });
  await Promise.all([endpoint("free"), endpoint("full", spend)]);
  assert.deepEqual(seen.sort(), [["free", "free", "endpoint"], ["full", "full", "endpoint"]]);
  assert.deepEqual(spend.snapshot(), { reportedNano: 1_000_000n, refused: 0 });
  assert.equal(currentProviderStep(), null);
  assert.equal(currentProviderType(), null);
});

test("a checked Vision step sends its output limit, leaving direct and quoted calls to their normal paths", async () => {
  async function sent(maxTokens, row, guard) {
    const model = "fixture/chat";
    const graph = { v: 1, nodes: [
      { id: "pic", type: "upload", fields: { image: PNG_DATA_URL } },
      { id: 17, type: "vision", fields: { model, maxTokens, q: "Describe" } },
    ], links: [{ from: { node: "pic", port: "image" }, to: { node: 17, port: "image" } }] };
    let body;
    const wf = workflow(graph, async (_, init) => {
      assert.equal(currentProviderStep(), "17");
      body = JSON.parse(init.body);
      return answer(0.001);
    }, { catalog: { chat: [{ id: model, ...row }] } });
    await guardCostReports(wf, guard).run();
    return body.max_tokens;
  }
  const hosted = { checkedHosted: true };
  assert.equal(await sent(undefined, {}, hosted), DEFAULT_CHAT_OUTPUT_TOKENS);
  assert.equal(await sent(undefined, { max_output_tokens: 128 }, hosted), 128);
  assert.equal(await sent(undefined, { context_length: 100 }, hosted), 100);
  assert.equal(await sent("31", { max_output_tokens: 128 }, hosted), 31);
  assert.equal(await sent(31, {}, {}), undefined);
  // guardPricedRequests adds its quoted value on the transport instead.
  assert.equal(await sent(31, {}, { ...hosted, pricedRequests: [{ nodeId: "17", endpoint: "chat", limit: 23 }] }), undefined);
});

test("checked transcription uploads bytes and charges an accepted job only once, even if its poll repeats a price", async () => {
  const recording = await readFile(new URL("./fixtures/sdk/nn-tone.wav", import.meta.url));
  for (const [options, upload] of [
    [{ checkedHosted: true }, true],
    [{ pricedRequests: [{ nodeId: "words", endpoint: "transcribe" }] }, true],
    [{ pricedRequests: [{ nodeId: "other", endpoint: "transcribe" }] }, false],
    [{}, false],
  ]) {
    const spend = createSpendMeter(100_000_000n);
    const requests = [];
    const wf = workflow(words, async (url, init) => {
      assert.equal(currentProviderStep(), "words");
      requests.push(url);
      if (url === audio) return new Response(recording, { headers: { "content-type": "audio/wav" } });
      if (url.endsWith("/api/transcribe/status")) return Response.json({ status: "COMPLETED", text: "Done", cost: 0.9 });
      assert.equal(init.body instanceof FormData, upload);
      if (upload) assert.deepEqual(Buffer.from(await init.body.get("file").arrayBuffer()), recording);
      else assert.equal(JSON.parse(init.body).file_url, audio);
      return Response.json({ runId: "transcript", cost: 0.01 });
    });
    const result = await guardCostReports(wf, { ...options, spend }).run();
    assert.equal(requests.length, upload ? 3 : 2);
    assert.equal(result.nodes.words.costUsd, 0.01);
    assert.equal(result.costExact, true);
    assert.equal(spend.snapshot().reportedNano, 10_000_000n);
  }
});

test("the SDK may convert a recording but never submit part one of a multi-part hosted transcription", async () => {
  for (const [guard, count, blocked] of [
    [{ checkedHosted: true }, 2, true],
    [{ pricedRequests: [{ nodeId: "words", endpoint: "transcribe" }] }, 2, true],
    [{ checkedHosted: true }, 1, false],
    [{}, 2, false],
  ]) {
    const wf = workflow(words, async () => assert.fail("unexpected network"));
    let sent = 0;
    wf.client.transcription = async (_model, _url, _fields, io) => io.run({
      name: "test", count, signal: io.signal,
      send: async () => { sent++; return { text: "word" }; },
      finish: parts => parts[0],
    });
    const result = await guardCostReports(wf, guard).run().catch(failed);
    assert.equal(sent, blocked ? 0 : count);
    if (blocked) assert.equal(result.errors[0].code, "REQUEST_EXCEEDS_QUOTE");
    else assert.equal(result.nodes.words.out.text, "word");
  }
});

test("a billed audio error keeps the final price, without adding the header price", async () => {
  const graph = { v: 1, nodes: [{ id: "bad", type: "cleanvoice", fields: { url: audio } }], links: [] };
  const spend = createSpendMeter(100_000_000n);
  const wf = workflow(graph, async () => Response.json({ cost: 0.003, error: { message: "blocked" } },
    { status: 422, headers: { "x-cost": "0.002" } }));
  const runResult = await guardCostReports(wf, { spend }).run().catch(failed);
  const meter = meterRun({ graph, runResult, quoted: [{ nodeId: "bad", usdNano: 50_000_000n }] });
  assert.deepEqual(meter.nodes, [{ nodeId: "bad", usdNano: 3_000_000n, basis: BASIS.reported, code: "http" }]);
  assert.equal(spend.snapshot().reportedNano, 3_000_000n);
});

test("an interrupted transcription keeps its header price and ignores the late body", async () => {
  const abort = new AbortController();
  const spend = createSpendMeter(10_000_000n);
  let late;
  const wf = workflow(words, async () => new Response(new ReadableStream({
    start(controller) {
      late = () => {
        controller.enqueue(new TextEncoder().encode('{"cost":0.2,"text":"late"}'));
        controller.close();
      };
      setImmediate(() => abort.abort());
    },
  }), { headers: { "content-type": "application/json", "x-cost": "0.002" } }));
  const result = await guardCostReports(wf, { spend }).run({}, { signal: abort.signal }).catch(failed);
  assert.equal(result.errors[0].code, "aborted");
  assert.equal(result.nodes.words.costUsd, 0.002);
  assert.equal(spend.snapshot().reportedNano, 2_000_000n);
  late();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.nodes.words.costUsd, 0.002);
  assert.deepEqual(spend.snapshot(), { reportedNano: 2_000_000n, refused: 0 });
});
