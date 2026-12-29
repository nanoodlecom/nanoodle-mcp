// Exercise operator-installed tools, including both legacy deposit estimators
// and the exact sale's saved-tool entry point. Only the registry executes.
// No wallet is opened, no payment is made and provider responses are local.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools } from "../src/tools.mjs";
import { createChargeGate } from "../src/gate.mjs";
import { createNanusdEstimator } from "../src/nanusd/host.mjs";
import { createWorkflowSale } from "../src/sale/workflow-sale.mjs";
import { TERMS } from "../src/sale/terms.mjs";
import { serveHostedStage } from "../src/hosted-staging.mjs";

const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
const source = emptyWav(8000, 1, 8000);
source.samples[32] = 1234;
const wav = Buffer.from(source.bytes);
const reference = "data:audio/wav;base64," + wav.toString("base64");
const output = Buffer.from(emptyWav(400, 1, 8000).bytes);
const media = "https://media.example.test";
const voxtral = "voxtral-mini-tts-3-0";
const prompt = "Say this";
const args = (words = prompt) => ({ Audio_sample: reference, Speech_text: words });
let serial = 0;

function speech(model, wired = true) {
  const node = { id: "say", name: "Speech text", type: "tts", fields: { model, voice: "amy", prompt: "Hi" } };
  if (!wired) return { nodes: [node], links: [] };
  return {
    nodes: [{ id: "mic", type: "aupload", name: "Audio sample", fields: {} }, node],
    links: [{ from: { node: "mic", port: "audio" }, to: { node: "say", port: "audio" } }],
  };
}

function readStage(url) {
  const { origin, pathname } = new URL(url);
  assert.equal(origin, media);
  let status, bytes;
  serveHostedStage({ method: "GET", url: pathname, headers: {} }, {
    writeHead(code) { status = code; }, end(data) { bytes = data; },
  }, origin);
  return { status, bytes };
}

async function setup(t, { hosted = true, publicBase = media } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "saved-speech-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, graph] of Object.entries({
    staged: speech("f5-tts"),
    inline: speech(voxtral),
    wrong: speech("plain-voice"),
    missing: speech("f5-tts", false),
    standard: { ...speech("plain-voice", false), x402: { usd: 0.17 } },
  })) await writeFile(join(dir, name + ".json"), JSON.stringify(graph));

  const baseUrl = "https://saved-speech-" + ++serial + ".example.test";
  const state = { rate: 1, submissions: [], unexpected: [] };
  const audio = () => ["f5-tts", voxtral, "plain-voice"].map(id => ({
    id, capabilities: { text_to_speech: true }, pricing: { currency: "USD", per_thousand_chars: state.rate },
  }));
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input?.url ?? input);
    if (url.origin === baseUrl && url.pathname === "/api/v1/audio-models" && init?.method !== "POST") {
      return Response.json({ data: audio() });
    }
    if (url.origin === baseUrl && url.pathname === "/api/v1/audio/speech" && init?.method === "POST") {
      const body = JSON.parse(init.body);
      const stage = body.ref_audio_url && readStage(body.ref_audio_url);
      state.submissions.push({ body, stage });
      return new Response(output, { headers: {
        "content-type": "audio/wav", "x-cost": String(body.input.length * state.rate / 1000),
      } });
    }
    state.unexpected.push(url.origin + url.pathname);
    throw Error("Unexpected network request");
  });
  t.after(() => assert.deepEqual(state.unexpected, []));

  const registry = await loadTools({ dirs: [dir], outDir: dir, baseUrl, publicBase,
    hosted, remote: true, apiKey: "mock-only", log() {} });
  assert.deepEqual(registry.failures, []);
  const sale = createWorkflowSale({ catalogsFor: async () => ({ audio: audio() }) });
  const exact = (name, values) => sale.prepare({ registry, name, args: values,
    tool: registry.tools.find(t => t.name === name) }, { terms: TERMS.EXACT });

  // The Nano gate returns a quote only. NanoUSD's own estimator does not
  // need a wallet either. Pass the resulting cap to the registry directly.
  const estimate = createNanusdEstimator({ registry, openingDepositUsd: "0.01" });
  const gate = createChargeGate({
    address: "nano_1111111111111111111111111111111111111111111111111111hifc8npp",
    publicBase: "https://checkout.example.test", usd: 0.01, xnoUsd: 1,
    validate: params => registry.prepareCall(params),
    ops: {
      rpc: async () => ({}),
      transfer: async () => { throw Error("No transfers in a quote test"); },
    },
  });
  t.after(() => gate.stop());
  const nano = gate.wrapRegistry(registry);
  const deposits = {
    Nano: async (name, values) => Number((await nano.callTool({ name, arguments: values })).structuredContent.x402.amountUsd),
    NanoUSD: async (name, values) => {
      // The NanoUSD door validates the actual arguments before estimating.
      await registry.prepareCall({ name, arguments: values });
      return Number(await estimate(name, values));
    },
  };

  async function verify(result, name) {
    assert.equal(state.submissions.length, 1);
    const { body, stage } = state.submissions[0];
    assert.equal(body.input, prompt);
    assert.equal(body.voice, undefined);
    if (name === "staged") {
      assert.equal(body.model, "f5-tts");
      assert.equal(body.ref_audio, undefined);
      assert.equal(stage.status, 200);
      assert.ok(wav.equals(stage.bytes));
      assert.equal(readStage(body.ref_audio_url).status, 404);
    } else {
      assert.equal(body.model, voxtral);
      assert.equal(body.ref_audio_url, undefined);
      assert.ok(body.ref_audio === wav.toString("base64"));
    }
    assert.equal(result.runResult.nodes.say.costUsd, prompt.length / 1000);
    assert.doesNotMatch(JSON.stringify(result.content), /\/stage\/|data:audio\/wav/);
    const file = result.content.find(block => block.text?.includes("/out/")).text.split("/out/").at(-1);
    assert.ok(output.equals(await readFile(join(dir, file))));
  }
  return { registry, exact, deposits, state, verify };
}

for (const [rail, name] of [["Nano", "staged"], ["NanoUSD", "inline"]]) {
  test(rail + " prices the saved Speech call from its actual words and sends its WAV once", async t => {
    const { registry, deposits, state, verify } = await setup(t);
    const params = { name, arguments: args() };
    const { inputs } = await registry.prepareCall(params);
    assert.equal(inputs["Speech text"], prompt);
    assert.ok(inputs["Audio sample"] === reference);
    const { pricing } = await registry.priceSavedCall(params);
    assert.equal(pricing.estimatedCostUsd, prompt.length / 1000);
    const short = await deposits[rail](name, args());
    const long = await deposits[rail](name, args("a".repeat(250)));
    assert.ok(short > 0 && long > short);
    assert.equal(state.submissions.length, 0);
    const requestsSent = { count: 0 };
    const result = await registry.callTool(params, { savedPatchlingMaxUsd: short, requestsSent, keepRunResult: true });
    assert.equal(requestsSent.count, 1);
    await verify(result, name);
  });
}

test("the exact checkout for a saved Speech tool binds the reference to one priced request", async t => {
  const { registry, exact, state, verify } = await setup(t);
  const { pricing, run } = await exact("staged", args());
  assert.equal(run.name, "run_noodle");
  assert.equal(pricing.estimatedCostUsd, prompt.length / 1000);
  assert.equal(pricing.requestLimits.length, 1);
  assert.equal(pricing.requestLimits[0].voiceSample.key, "ref_audio_url");
  assert.equal(state.submissions.length, 0);
  const requestsSent = { count: 0 };
  const result = await registry.callTool(run, { pricedRequests: pricing.requestLimits, requestsSent, exactCost: true, keepRunResult: true });
  assert.equal(requestsSent.count, 1);
  await verify(result, "staged");
});

test("a listener without a checkout can run a saved link-only Speech tool with no deposit", async t => {
  const { registry, verify, state } = await setup(t, { hosted: false });
  await assert.rejects(registry.callTool({ name: "wrong", arguments: args() }), /voice sample|voice recording/i);
  await assert.rejects(registry.callTool({ name: "missing", arguments: { Speech_text: prompt } }), /needs a voice sample/i);
  assert.equal(state.submissions.length, 0);
  const result = await registry.callTool({ name: "staged", arguments: args() }, { keepRunResult: true });
  await verify(result, "staged");
});

test("incompatible models, missing WAV inputs and unavailable staging stop before any model call", async t => {
  const { deposits, exact, state } = await setup(t, { publicBase: null });
  for (const prepare of [...Object.values(deposits), exact]) {
    await assert.rejects(prepare("wrong", args()), /voice sample|voice recording/i);
    await assert.rejects(prepare("inline", { Speech_text: prompt }), /missing|supply.*audio/i);
    await assert.rejects(prepare("missing", { Speech_text: prompt }), /needs a voice sample/i);
    await assert.rejects(prepare("staged", args()), /public HTTPS server origin/i);
  }
  assert.equal(state.submissions.length, 0);
});

test("a higher catalog price cannot exceed the saved Speech deposit", async t => {
  const { registry, deposits, state } = await setup(t);
  const deposit = await deposits.NanoUSD("staged", args());
  state.rate = 50;
  await assert.rejects(registry.callTool({ name: "staged", arguments: args() },
    { savedPatchlingMaxUsd: deposit }), /exceeds this quote's budget/);
  assert.equal(state.submissions.length, 0);
});

test("plain speech without an audio wire keeps the operator's saved deposit", async t => {
  const { registry, deposits, state } = await setup(t);
  const values = { Speech_text: prompt };
  assert.equal(await registry.priceSavedCall({ name: "standard", arguments: values }), null);
  for (const quote of Object.values(deposits)) assert.equal(await quote("standard", values), 0.17);
  assert.equal(state.submissions.length, 0);
});
