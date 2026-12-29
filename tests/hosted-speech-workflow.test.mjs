// Exercise the hosted registry, quote, SDK and request guard together. The
// provider is in memory and reads staged files through the actual route.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveHostedStage } from "../src/hosted-staging.mjs";
import { TERMS } from "../src/sale/terms.mjs";
import { createWorkflowSale } from "../src/sale/workflow-sale.mjs";
import { loadTools } from "../src/tools.mjs";

const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
const rate = 48000;
const source = emptyWav(rate * 2, 2, rate);
for (let i = 0; i < source.samples.length; i++) source.samples[i] = (i % 32768) - 16384;
const clip = emptyWav(rate, 2, rate);
clip.samples.set(source.samples.subarray(rate, 3 * rate)); // stereo frames from 0.5 through 1.5 s
const expected = Buffer.from(clip.bytes);
const sample = "data:audio/wav;base64," + Buffer.from(source.bytes).toString("base64");
const output = Buffer.from(emptyWav(800, 1, 8000).bytes);
const publicBase = "https://media.example.test";
const voxtral = "voxtral-mini-tts-3-0";
const audio = [voxtral, "f5-tts", "plain-voice"].map(id => ({
  id, capabilities: { text_to_speech: true }, pricing: { currency: "USD", per_thousand_chars: 0.5 },
}));
const sale = createWorkflowSale({ catalogsFor: async () => ({ audio }) });
const usd = 0.002; // four prompt characters, excluding the recording
const wire = (from, to) => ({ from: { node: from, port: "audio" }, to: { node: to, port: "audio" } });

function speech(model, wired = true) {
  const voice = { id: "say", type: "tts", name: "Speech", fields: { model, prompt: "echo", voice: "amy" } };
  if (!wired) return { graph: { nodes: [voice], links: [] } };
  return {
    graph: {
      nodes: [
        { id: "mic", type: "aupload", name: "Sample", fields: {} },
        { id: "cut", type: "trim", fields: { start: 0.5, length: 1 } },
        voice,
      ],
      links: [wire("mic", "cut"), wire("cut", "say")],
    },
    inputs: { Sample: sample },
  };
}

function readStage(link) {
  const { origin, pathname } = new URL(link);
  assert.equal(origin, publicBase);
  let status, data;
  serveHostedStage({ method: "GET", url: pathname, headers: {} }, {
    writeHead(code) { status = code; }, end(bytes) { data = bytes; },
  }, origin);
  return { status, data };
}

let nextHost = 0;
async function host(t, { mediaBase = publicBase, fail = false } = {}) {
  const outDir = await mkdtemp(join(tmpdir(), "hosted-speech-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const baseUrl = "https://speech" + ++nextHost + ".example.test";
  const bodies = [], unexpected = [];
  const noNetwork = () => { unexpected.push("media lookup"); throw Error("No external media expected"); };
  let staged;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input?.url ?? input);
    if (url.origin === baseUrl && url.pathname === "/api/v1/audio-models" && init?.method !== "POST") {
      return Response.json({ data: audio });
    }
    if (url.origin === baseUrl && url.pathname === "/api/v1/audio/speech" && init?.method === "POST") {
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.ref_audio_url) staged = readStage(body.ref_audio_url);
      if (fail) return Response.json({ error: "fixture refused" }, { status: 400 });
      return new Response(output, { headers: { "content-type": "audio/wav", "x-cost": String(usd) } });
    }
    unexpected.push(url.origin + url.pathname);
    throw Error("Unexpected SDK fetch");
  });
  t.after(() => assert.deepEqual(unexpected, []));
  const registry = await loadTools({ dirs: [], outDir, hosted: true, remote: true, baseUrl,
    publicBase: mediaBase, apiKey: "offline-test-key", hostedTransport: { lookup: noNetwork, request: noNetwork }, log() {} });
  const quote = args => registry.callTool({ name: "price_noodle", arguments: args });
  const prepare = args => sale.prepare({ registry, name: "run_noodle", args }, { terms: TERMS.EXACT });
  async function run(args) {
    const { structuredContent: price } = await quote(args);
    assert.deepEqual(price.pricing.safety, { ok: true, refusals: [] });
    assert.equal(Number(price.pricing.estimatedCost.usd), usd);
    assert.equal(price.thisServer.ok, true);
    const { run, pricing } = await prepare(args);
    assert.equal(pricing.estimatedCostUsd, usd);
    assert.equal(pricing.requestLimits.length, 1);
    const [limit] = pricing.requestLimits;
    assert.deepEqual([limit.nodeId, limit.model, limit.measure, limit.limit], ["say", args.graph.nodes.at(-1).fields.model, "chars", 4]);
    assert.deepEqual(bodies, [], "neither price_noodle nor quote preparation submits audio");
    const requestsSent = { count: 0 };
    const pending = registry.callTool(run, { pricedRequests: pricing.requestLimits, requestsSent, keepRunResult: true, exactCost: true });
    if (fail) await assert.rejects(pending, /fixture refused/);
    else {
      const result = await pending;
      assert.equal(result.runResult.nodes.say.costUsd, usd);
      assert.equal(result.runResult.nodes.say.out.audio, "data:audio/wav;base64," + output.toString("base64"));
      assert.doesNotMatch(JSON.stringify(result.content), /\/stage\//);
    }
    assert.equal(requestsSent.count, 1);
    assert.equal(bodies.length, 1);
    return { body: bodies[0], staged };
  }
  return { quote, prepare, run, bodies };
}

test("a typed upload cut for Speech reaches Voxtral as the exact 48 kHz stereo WAV", async t => {
  const { run } = await host(t, { mediaBase: null });
  const { body: { ref_audio, ...rest } } = await run(speech(voxtral));
  assert.deepEqual(rest, { model: voxtral, input: "echo" });
  assert.ok(ref_audio === expected.toString("base64"), "raw base64, with both channels and every selected sample intact");
});

for (const fail of [false, true]) test("F5 receives only a temporary sample link, revoked after " + (fail ? "failure" : "success"), async t => {
  const { run } = await host(t, { fail });
  const { body: { ref_audio_url, ...rest }, staged } = await run(speech("f5-tts"));
  assert.deepEqual(rest, { model: "f5-tts", input: "echo" });
  assert.equal(staged.status, 200);
  assert.ok(expected.equals(staged.data), "the provider sees the trimmed recording");
  assert.equal(readStage(ref_audio_url).status, 404);
});

for (const optional of [false, true]) test("Speech keeps the selected voice and price " +
    (optional ? "when an optional sample is omitted" : "with no audio wire"), async t => {
  const { run } = await host(t, { mediaBase: null });
  const args = speech(voxtral, false);
  if (optional) {
    args.graph.nodes.unshift({ id: "mic", type: "aupload", fields: { optional: true } });
    args.graph.links.push(wire("mic", "say"));
  }
  const { body } = await run(args);
  assert.deepEqual(body, { model: voxtral, input: "echo", voice: "amy" });
});

for (const [what, args, code] of [
  ["a model that cannot use the wired sample", speech("plain-voice"), "BAD_FIELD"],
  ["a model missing its required sample", speech("f5-tts", false), "BAD_FIELD"],
  ["a link-only model without a public origin", speech("f5-tts"), "MEDIA_STAGING_UNAVAILABLE"],
]) test("the hosted quote refuses " + what + " before a model call", async t => {
  const { quote, prepare, bodies } = await host(t, { mediaBase: code === "MEDIA_STAGING_UNAVAILABLE" ? null : publicBase });
  const { structuredContent: price } = await quote(args);
  const { refusals } = price.pricing.safety;
  assert.ok(refusals.some(r => r.code === code), JSON.stringify(refusals));
  await assert.rejects(prepare(args), e => e.refusals?.some(r => r.code === code));
  assert.deepEqual(bodies, []);
});
