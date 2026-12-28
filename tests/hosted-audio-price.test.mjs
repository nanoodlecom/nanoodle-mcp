// The SDK has several different request formats for a recording. Price each
// with catalog data and run the SDK into a mock transport. No provider I/O.
import assert from "node:assert/strict";
import test from "node:test";
import { NanoClient, Workflow } from "nanoodle";
import { guardCostReports } from "../src/provider-costs.mjs";
import { checkGraphSafety, guardPricedRequests, priceGraph, refusalsForQuote } from "../src/custom-workflow.mjs";
import { hostedAudioPrice, supportsHostedAudio } from "../src/hosted-audio-price.mjs";

const sdk = name => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const { emptyWav } = await sdk("audio-ops");
const { RUNNERS } = await sdk("nodes");
const bytes = seconds => emptyWav(seconds * 8000, 1, 8000).bytes;
const wav = seconds => "data:audio/wav;base64," + Buffer.from(bytes(seconds)).toString("base64");
const clip = wav(2);
const staged = "https://media.invalid/recording.wav";

// Small extracts from public audio catalog rows, without unrelated UI data.
const row = (id, capability, pricing, supported_parameters = {}) => ({
  id, capabilities: { [capability]: true }, pricing: { currency: "USD", ...pricing }, supported_parameters,
});
const whisper = row("whisper-1", "speech_to_text", { per_minute: 0.0102 }, {
  supports_remote_url: true, response_formats: ["json", "text", "verbose_json", "srt", "vtt"],
  timestamp_granularities: ["segment", "word"],
});
const clean = row("elevenlabs/audio-isolation", "noise_reduction",
  { per_second: 0.002016666666666667, minimum: 0.00121 }, { min_duration: 0.6, max_duration: 3600 });
const veed = row("veed/clean-audio", "noise_reduction",
  { per_billing_interval: 0.01375, billing_interval_seconds: 60, billing_interval_label: "started minute", minimum: 0.01375 },
  { max_duration: 1800 });
const demucs = row("demucs", "stem_separation", { per_second: 0.00077, minimum: 0.00077 }, { max_duration: 3600 });
const yue = row("yue2-3b/music-to-music", "audio_to_music", { per_generation: 0.15 },
  { required: ["audio", "lyrics", "style"], audio: { type: "string", format: "uri", required: true } });
const cover = row("minimax/music-cover", "music_cover", { per_second: 0, minimum: 0.15 });
const extend = row("mureka-ai/mureka-v8/extend-song", "music_extension", { per_generation: 0.15 });
const catalogs = { audio: [whisper, clean, veed, demucs, yue, cover, extend] };
const words = { prompt: "soft and slow", lyrics: "A quiet sky above the sea" };
const wire = (from, port) => ({ id: from, from: { node: from, port }, to: { node: "out", port } });
function graph(type, fields, audio = clip) {
  return {
    nodes: [{ id: "src", type: "aupload", fields: { audio } }, { id: "out", type, fields }],
    links: [wire("src", "audio")],
  };
}
function quoted(g) {
  assert.deepEqual(checkGraphSafety(g, { paid: true }).refusals, []);
  const pricing = priceGraph(g, catalogs);
  assert.deepEqual(refusalsForQuote(pricing), []);
  assert.equal(pricing.requestLimits.length, 1);
  assert.equal(pricing.estimatedCostUsd, pricing.requestLimits[0].usd);
  return pricing;
}

for (const [type, entry, fields, usd] of [
  ["transcribe", whisper, { model: whisper.id, language: " en ", output: "times" }, 0.0102],
  ["cleanvoice", clean, {}, 60 * clean.pricing.per_second],
  ["cleanvoice", veed, { model: veed.id }, veed.pricing.minimum],
  ["splitsong", demucs, {}, 2 * demucs.pricing.per_second],
  ["remix", yue, { ...words, model: yue.id }, 0.15],
  ["remix", cover, { ...words, model: cover.id }, 0.15],
  ["remix", extend, { ...words, model: extend.id }, 0.15],
]) {
  test(`${type} (${entry.id}) fits the quote for one real SDK submission into a mock`, async () => {
    const { boundGraph, requestLimits: [limit] } = quoted(graph(type, fields));
    assert.equal(limit.model, entry.id);
    assert.equal(limit.usd, usd);
    assert.equal(limit.type, type);
    assert.equal(limit.media[0].seconds, type === "remix" ? null : 2);
    if (type === "transcribe") assert.deepEqual(limit.expected,
      { language: "en", response_format: "verbose_json", timestamp_granularities: ["segment"] });
    if (type === "cleanvoice") assert.deepEqual(limit.expected, { input: "", duration: 60 });
    if (type === "splitsong") assert.equal(limit.limit, 2);
    let submits = 0;
    const fetch = guardPricedRequests(async (url, init) => {
      assert.equal(new URL(url).pathname, type === "transcribe" ? "/api/v1/audio/transcriptions" : "/api/v1/audio/speech");
      assert.equal(init.method, "POST");
      submits++;
      if (type === "transcribe") {
        assert.ok(init.body instanceof FormData);
        assert.equal(init.body.get("file").size, bytes(2).length);
        return Response.json({ text: "mock transcript" });
      }
      const body = JSON.parse(init.body);
      assert.equal(body.model, entry.id);
      assert.equal(body[limit.media[0].key], limit.media[0].forms.includes("inline") ? clip : staged);
      assert.ok(!("maxSourceSeconds" in body));
      return Response.json({ url: "https://media.invalid/result.wav" });
    }, [limit], { resolveMedia: url => url === staged ? clip : null });
    const client = new NanoClient({ baseUrl: "https://provider.invalid", fetch, apiKey: "offline" });
    const result = await RUNNERS[type](boundGraph.nodes.at(-1), { audio: clip }, {
      catalog: catalogs, hostMedia: async () => staged,
      fetch: async url => {
        assert.equal(url, staged);
        return new Response(bytes(2), { headers: { "content-type": "audio/wav" } });
      },
      audio: (...args) => client.audio(...args),
      audioFiles: (model, input, extra) => client.audio(model, input, extra, { wantAssets: true }),
      transcribe: (model, source, language, { fields }) => client.transcription(model, source, { language, ...fields }, { link: false }),
    });
    assert.equal(submits, 1);
    assert.ok(result.audio || result.vocals || result.text);
  });
}

function direct(type, entry, seconds, settings = {}, port = "audio") {
  const node = { id: "out", type, fields: { model: entry.id, maxSourceSeconds: seconds, ...settings } };
  const source = { id: "src", type: port === "audio" ? "tts" : "tvideo", fields: {} };
  return hostedAudioPrice(node, entry, { nodes: [source, node], links: [wire("src", port)] });
}

test("Whole minute, started interval, per-second minimum and increment quotes round up", () => {
  assert.equal(direct("transcribe", whisper, 60).usd, 0.0102);
  assert.equal(direct("transcribe", whisper, 61).usd, 0.0204);
  assert.equal(direct("cleanvoice", veed, 61).usd, 2 * veed.pricing.per_billing_interval);
  const dual = row("stt", "speech_to_text", {
    per_second: 0.001, per_minute: 0.06, minimum: 0.02, minimum_billable_seconds: 15, billing_increment_seconds: 5,
  });
  assert.equal(direct("transcribe", dual, 3).usd, 0.02);
  assert.equal(direct("transcribe", dual, 21).usd, 0.025);
  const video = direct("cleanvoice", clean, "71", {}, "video");
  assert.equal(video.usd, 71 * clean.pricing.per_second);
  assert.deepEqual(video.request.media, [{ key: "audio", kind: "video", seconds: 71, forms: ["url"] }]);
});

test("A request may not require unpriced extra parts or exceed the selected model's hard limit", () => {
  assert.ok(direct("transcribe", whisper, 110).usd);
  assert.match(direct("transcribe", whisper, 111).reason, /split/);
  assert.match(direct("splitsong", demucs, 3601).reason, /3600/);
  assert.match(direct("cleanvoice", veed, 1801).reason, /1800/);
  for (const seconds of [undefined, -1, 2.5, 0, "ten", [2]]) {
    assert.ok(direct("transcribe", whisper, seconds).reason);
  }
  assert.match(direct("transcribe", whisper, 10, { output: "speakers" }).reason, /cannot return/);
});

test("Only unambiguous catalog pricing and capabilities may authorize an audio submit", () => {
  assert.equal(supportsHostedAudio("transcribe", clean), false);
  assert.equal(supportsHostedAudio("transcribe", { ...whisper, id: "model-voice-clone" }), false);
  assert.equal(supportsHostedAudio("splitsong", { ...demucs, pricing: { per_generation_by_option: {} } }), false);
  assert.equal(supportsHostedAudio("remix", { ...yue, pricing: { per_compute_second: 0.01 } }), false);
  for (const pricing of [
    { per_minute: 0 }, { per_second: Infinity }, { per_minute: -1 }, { per_minute: 1, currency: "EUR" },
    { per_second: 1, per_minute: 2 }, { per_minute: 1, per_job: 2 }, { per_second: 1, rounding: "unknown" },
    { per_billing_interval: 0.5 }, { per_second: 0.01, billing_increment_seconds: 0 },
  ]) {
    assert.equal(supportsHostedAudio("transcribe", { ...whisper, pricing }), false, JSON.stringify(pricing));
  }
});

test("The quote rejects missing remix text, extra submit fields, URL overrides and conflicting sources", () => {
  for (const fields of [{ ...words, prompt: "" }, { ...words, lyrics: "" },
    { ...words, extraJson: '{"audio_url":"https://media.invalid/file.wav"}' },
    { ...words, url: staged }, { ...words, modelOpts: { samples: 2 } }]) {
    assert.ok(direct("remix", yue, undefined, fields).reason);
  }
  const g = graph("cleanvoice", {});
  for (const links of [[], [...g.links, wire("other", "video")], [...g.links, wire("other", "model")]]) {
    assert.ok(hostedAudioPrice(g.nodes.at(-1), clean, { ...g, links }).reason);
  }
  const p = priceGraph(graph("transcribe", { model: clean.id }), catalogs);
  assert.equal(p.requestLimits.length, 0);
  assert.ok(refusalsForQuote(p).length);
});

test("A staged file that outgrows the source bound is rejected before any provider transport", async () => {
  const [limit] = quoted(graph("cleanvoice", { maxSourceSeconds: 2 })).requestLimits;
  let attempts = 0;
  const guard = guardPricedRequests(async () => { attempts++; return Response.json({}); }, [limit],
    { resolveMedia: url => url === staged ? wav(3) : null });
  await assert.rejects(guard("https://provider.invalid/api/v1/audio/speech", {
    method: "POST", body: JSON.stringify({ model: clean.id, audio: staged, input: "", duration: 60 }),
  }), { code: "REQUEST_EXCEEDS_QUOTE" });
  assert.equal(attempts, 0);
});

test("A known direct upload can exceed the WAV part length if the SDK can submit it intact", async () => {
  const g = graph("transcribe", { model: whisper.id });
  g.nodes[0] = { id: "src", name: "Recording", type: "aupload", fields: {} };
  const inputs = { Recording: wav(111) };
  assert.deepEqual(checkGraphSafety(g, { paid: true, inputs }).refusals, []);
  const pricing = priceGraph(g, catalogs, { inputs });
  assert.deepEqual(refusalsForQuote(pricing), []);
  const [limit] = pricing.requestLimits;
  assert.equal(limit.media[0].seconds, 111);
  assert.equal(limit.usd, 2 * whisper.pricing.per_minute);
  let calls = 0;
  const fetch = guardPricedRequests(async (url, init) => {
    calls++;
    assert.equal(init.body.get("file").size, bytes(111).length);
    return Response.json({ text: "one request" });
  }, [limit]);
  const wf = new Workflow(pricing.boundGraph, {
    baseUrl: "https://provider.invalid", apiKey: "mock", fetch, catalog: catalogs, quiet: true,
  });
  await guardCostReports(wf, { checkedHosted: true, pricedRequests: [limit] }).run(inputs);
  assert.equal(calls, 1);

  // A 230s WAV at this rate exceeds the SDK's 3.5 MiB upload budget.
  const oversized = priceGraph(g, catalogs, { inputs: { Recording: wav(230) } });
  assert.match(oversized.unpriced[0].reason, /split/);
  assert.equal(oversized.requestLimits.length, 0);
});

test("If the source grows and the SDK plans several affordable parts, reject before the first one", async () => {
  const model = row("fixture-stt", "speech_to_text", { per_minute: 0.01 }, { max_duration_seconds: 10 });
  const catalog = { audio: [model] };
  const g = graph("transcribe", { model: model.id, maxSourceSeconds: 10 });
  g.nodes[0] = { id: "src", name: "Recording", type: "aupload", fields: {} };
  const pricing = priceGraph(g, catalog, { inputs: { Recording: wav(10) } });
  assert.deepEqual(refusalsForQuote(pricing), []);
  const inputs = { Recording: wav(31) };
  assert.match(priceGraph(g, catalog, { inputs }).unpriced[0].reason, /maxSourceSeconds/);
  let submits = 0;
  const fetch = guardPricedRequests(async () => {
    submits++;
    return Response.json({ text: "first part" });
  }, pricing.requestLimits);
  const wf = new Workflow(pricing.boundGraph, {
    baseUrl: "https://provider.invalid", apiKey: "mock", fetch, catalog, quiet: true,
  });
  const checked = guardCostReports(wf, { checkedHosted: true, pricedRequests: pricing.requestLimits });
  await assert.rejects(checked.run(inputs), { code: "REQUEST_EXCEEDS_QUOTE", message: /more than one transcription request/ });
  assert.equal(submits, 0);
});

test("Remix accepts prompt and lyrics wires without treating a caller's length cap as an audio option", async () => {
  const g = graph("remix", { model: yue.id, maxSourceSeconds: 2 });
  for (const key of ["prompt", "lyrics"]) {
    g.nodes.push({ id: key, type: "text", fields: { text: words[key] } });
    g.links.push({ from: { node: key, port: "text" }, to: { node: "out", port: key } });
  }
  const { requestLimits: [limit], boundGraph } = quoted(g);
  assert.deepEqual(limit.dynamic, { style: null, lyrics: null });
  assert.equal(limit.media[0].seconds, 2);
  assert.ok(!limit.media[0].providerUrl);
  let submits = 0;
  const fetch = guardPricedRequests(async (url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(body, { model: yue.id, audio: clip, style: words.prompt, lyrics: words.lyrics });
    submits++;
    return Response.json({ url: "https://media.invalid/result.wav" });
  }, [limit]);
  const wf = new Workflow(boundGraph, { baseUrl: "https://provider.invalid", apiKey: "mock", fetch, catalog: catalogs, quiet: true });
  await guardCostReports(wf, { checkedHosted: true, pricedRequests: [limit] }).run();
  assert.equal(submits, 1);
});
