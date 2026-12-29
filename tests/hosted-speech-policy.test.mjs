import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { authoringGuide, checkGraphSafety, guardPricedRequests, priceGraph, refusalsForQuote } from "../src/custom-workflow.mjs";

const sample = (await readFile(new URL("./fixtures/sdk/nn-tone.wav", import.meta.url))).toString("base64");
const recording = "data:audio/wav;base64," + sample;
const link = "https://stage.invalid/this-run.wav";
const prompt = "Read this.";
const row = (id, price, params = {}) => ({
  id, capabilities: { text_to_speech: true, voice_cloning: true },
  pricing: { per_thousand_chars: price, currency: "USD" },
  supported_parameters: { max_chars: 5000, ...params },
});
// The published catalog names HeyGen's option. The SDK knows Voxtral and F5
// even when their rows omit the option. A voice_cloning flag alone is not enough.
const voxtral = row("voxtral-mini-tts-3-0", 0.0221, { max_chars: 4000, voices: ["voice_478"] });
const f5 = row("f5-tts", 0.05);
const heygen = row("heygen/heygen-voice", 0.051, { reference_audio_url: {
  type: "string", format: "uri", required: false, max_used_duration_seconds: 180, overrides_voice: true,
} });
const turbo = row("heygen/heygen-voice/turbo", 0.0068, heygen.supported_parameters);
const chatterbox = row("chatterbox/text-to-speech", 0.025);
const sound = { id: "recording", type: "aupload", fields: { audio: recording } };
const wire = (node = sound, port = "audio", target = "audio") => ({
  from: { node: node.id, port }, to: { node: "speaker", port: target },
});
function speech(model, fields = {}, wired = true) {
  const out = { id: "speaker", type: "tts", fields: { model: model.id, prompt, ...fields } };
  return { v: 1, nodes: wired ? [sound, out] : [out], links: wired ? [wire()] : [] };
}
const check = graph => checkGraphSafety(graph, { paid: true });
const price = (graph, ...audio) => priceGraph(check(graph).workflowGraph, { audio });

test("Speech accepts one audio wire, including a generated track, and keeps voice controls fixed", () => {
  assert.deepEqual(check(speech(voxtral)).refusals, []);
  const generated = speech(voxtral);
  generated.nodes[0] = { id: sound.id, type: "tts", fields: { model: "fixture/reader", prompt } };
  assert.deepEqual(check(generated).refusals, []);
  // The engine also accepts the old Speech name.
  const old = speech(voxtral);
  old.nodes[1].type = "audio";
  assert.deepEqual(check(old).refusals, []);

  const wrong = g => assert.ok(check(g).refusals.some(r => r.code === "UNSAFE_WIRING"), JSON.stringify(g.links));
  for (const [type, port] of [["text", "text"], ["qr", "image"], ["vupload", "video"]]) {
    const s = { id: "other", type, fields: { text: "hello", ...(type === "vupload" && { video: "https://fixture.invalid/a.mp4" }) } };
    const g = speech(voxtral);
    g.nodes[0] = s;
    g.links = [wire(s, port)];
    wrong(g);
  }
  for (const port of ["audio2", "voice", "prompt", "instructions", "extraJson", "ref_audio", "ref_audio_url"]) {
    const g = speech(voxtral);
    g.links = [wire(sound, "audio", port)];
    wrong(g);
  }
  for (const same of [true, false]) {
    const g = speech(voxtral);
    const other = same ? sound : { ...sound, id: "another" };
    if (!same) g.nodes.push(other);
    g.links.push(wire(other));
    wrong(g);
  }
});

test("a Speech field or opaque JSON cannot supply or replace a recording", () => {
  for (const fields of [
    { audio: recording }, { ref_audio: sample }, { reference_audio: sample },
    { ref_audio_url: link }, { reference_audio_url: link },
    { extraJson: JSON.stringify({ ref_audio: sample }) }, { modelOpts: { reference_audio_url: link } },
  ]) {
    for (const wired of [false, true]) {
      const r = check(speech(voxtral, fields, wired));
      assert.ok(r.refusals.some(x => x.nodeId === "speaker" && ["BAD_FIELD", "UNSAFE_FIELD"].includes(x.code)),
        Object.keys(fields)[0]);
    }
  }
});

function quoted(model, fields = {}, wired = true) {
  const safe = check(speech(model, fields, wired));
  assert.deepEqual(safe.refusals, []);
  const pricing = priceGraph(safe.workflowGraph, { audio: [model] });
  assert.deepEqual(refusalsForQuote(pricing), []);
  assert.equal(pricing.requestLimits.length, 1);
  assert.equal(pricing.items.length, 1);
  return pricing;
}

test("Speech quotes use the SDK's exact sample key and charge only for billed text", () => {
  const instructions = "Read slowly.";
  const listed = { ...voxtral, supported_parameters: { reference_audio: { type: "string" } } };
  for (const [model, key, url] of [[voxtral, "ref_audio", false], [f5, "ref_audio_url", true],
    [heygen, "reference_audio_url", true], [turbo, "reference_audio_url", true], [listed, "reference_audio", false]]) {
    const q = quoted(model, { instructions, voice: "voice_478" });
    const [limit] = q.requestLimits;
    assert.equal(limit.type, "tts");
    assert.equal(limit.endpoint, "audio");
    assert.equal(limit.measure, "chars");
    assert.equal(limit.promptChars, prompt.length);
    assert.equal(limit.limit, prompt.length + instructions.length);
    assert.deepEqual(limit.voiceSample, { key, link: url });
    assert.equal(q.estimatedCostUsd, model.pricing.per_thousand_chars * limit.limit / 1000);
  }
  const capped = quoted(voxtral, { prompt: "A".repeat(4200) });
  assert.equal(capped.requestLimits[0].limit, 4000);
  assert.equal(capped.items[0].usd, 0.0221 * 4);
});

test("required samples and unavailable voice models are refused before a quote", () => {
  const required = row("fixture/required", 0.02, { reference_audio: { required: true } });
  const noSpeech = { ...heygen, id: "fixture/music", capabilities: { text_to_music: true } };
  for (const [model, wired, reason] of [
    [chatterbox, true, /can.t use a voice sample/], [noSpeech, true, /speech/i],
    [f5, false, /needs a voice sample/], [required, false, /needs a voice sample/],
  ]) {
    const q = price(speech(model, {}, wired), model);
    const refused = refusalsForQuote(q).find(r => r.code === "BAD_FIELD" && r.nodeId === "speaker");
    assert.match(refused?.message ?? "", reason, model.id);
    assert.deepEqual(q.requestLimits, []);
  }
  // Knowing the SDK fallback does not make the price known.
  const unknown = price(speech(voxtral));
  assert.ok(refusalsForQuote(unknown).some(r => r.code === "UNPRICED_NODE"));
});

test("the price must cover the whole sampled request without assuming a recording length", () => {
  const fixed = quoted({ ...voxtral, pricing: { per_generation: 0.01, minimum: 0.04 } });
  assert.equal(fixed.estimatedCostUsd, 0.04);
  const blocks = quoted({ ...voxtral, pricing: { per_prompt_char_block: 0.01, prompt_char_block_size: 4 } });
  assert.equal(blocks.estimatedCostUsd, 0.03);
  for (const pricing of [
    { per_second: 0.1 }, { per_generation: 0.01, per_second: 0.05 },
    { per_thousand_chars: 0.02, per_reference_second: 0.01 }, { per_generation: 0.02, currency: "EUR" },
    { per_thousand_chars: -1, per_generation: 0.01 }, { per_prompt_char_block: 0.01, prompt_char_block_size: 0 },
  ]) {
    const model = { ...voxtral, pricing };
    const q = price(speech(model), model);
    assert.ok(refusalsForQuote(q).some(r => r.code === "UNPRICED_NODE"), JSON.stringify(pricing));
    assert.deepEqual(q.requestLimits, []);
  }
});

test("a caller can supply an optional Audio input, but an empty one isn't a voice sample", () => {
  for (const model of [voxtral, f5]) {
    const graph = speech(model);
    graph.nodes[0] = { ...sound, name: "Sample", fields: { audio: "", optional: true } };
    const withInputs = inputs => {
      const safe = checkGraphSafety(graph, { inputs, paid: true });
      assert.deepEqual(safe.refusals, []);
      return priceGraph(safe.workflowGraph, { audio: [model] }, { inputs });
    };
    const blank = withInputs({});
    if (model === f5) {
      assert.ok(refusalsForQuote(blank).some(r => r.code === "BAD_FIELD" && /needs a voice sample/.test(r.message)));
      assert.deepEqual(blank.requestLimits, []);
    } else {
      assert.deepEqual(refusalsForQuote(blank), []);
      assert.equal(blank.requestLimits[0].voiceSample, undefined);
    }
    const supplied = withInputs({ Sample: recording });
    assert.deepEqual(refusalsForQuote(supplied), []);
    assert.equal(supplied.requestLimits[0].voiceSample.key, model === f5 ? "ref_audio_url" : "ref_audio");
  }
});

function transport(pricing) {
  const requests = [], sent = { count: 0 };
  const send = guardPricedRequests(async (url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json({ cost: pricing.estimatedCostUsd });
  }, pricing.requestLimits, { sent, resolveMedia: url => url === link ? recording : null });
  return {
    sent, requests,
    post: body => send("https://fixture.invalid/api/v1/audio/speech", { method: "POST", body: JSON.stringify(body) }),
  };
}
const reject = promise => assert.rejects(promise, { code: "REQUEST_EXCEEDS_QUOTE" });

test("ordinary voices keep their text price and cannot spend it on a sample", async () => {
  for (const model of [voxtral, heygen, chatterbox]) {
    const q = quoted(model, { voice: "voice_478" }, false);
    assert.equal(q.estimatedCostUsd, model.pricing.per_thousand_chars * prompt.length / 1000);
    assert.equal(q.requestLimits[0].voiceSample, undefined);
    const { post, requests, sent } = transport(q);
    const body = { model: model.id, input: prompt, voice: "voice_478" };
    for (const key of ["ref_audio", "ref_audio_url", "reference_audio", "reference_audio_url"]) {
      await reject(post({ model: model.id, input: "x", [key]: "a" }));
    }
    assert.equal(sent.count, 0);
    await post(body);
    assert.deepEqual(requests, [body]);
  }
});

test("a reference quote allows one checked recording and still enforces the spoken text limit", async () => {
  for (const [model, key, value] of [[voxtral, "ref_audio", sample], [heygen, "reference_audio_url", link], [f5, "ref_audio_url", link]]) {
    const { post, requests, sent } = transport(quoted(model));
    const body = { model: model.id, input: prompt, [key]: value };
    for (const extra of [
      { input: prompt + "!" }, { instructions: "x" }, { voice: "voice_478" }, { speed: "1" },
      { response_format: { sample: true } }, { input: "" }, { input: [prompt] },
      { [key]: undefined }, { [key]: [value] }, { [key]: recording }, { [key]: "not a sample" },
      { [key]: link + "?other" }, { [key === "ref_audio" ? "ref_audio_url" : "ref_audio"]: value },
    ]) await reject(post({ ...body, ...extra }));
    assert.equal(sent.count, 0);
    await post(body);
    await reject(post(body));
    assert.equal(sent.count, 1);
    assert.deepEqual(requests, [body]);
  }
});

test("a preset and a sample on one model cannot spend each other's allowance", async () => {
  const graph = speech(voxtral);
  graph.nodes.push({ ...graph.nodes[1], id: "plain" });
  const q = price(graph, voxtral);
  assert.deepEqual(refusalsForQuote(q), []);
  assert.equal(q.requestLimits.length, 2);
  const { post, sent } = transport(q);
  const body = { model: voxtral.id, input: prompt };
  const copied = { ...body, ref_audio: sample };
  await post(copied);
  await reject(post(copied));
  await post({ ...body, voice: "voice_478" });
  assert.equal(sent.count, 2);
});

test("inline Speech accepts canonical audio within the SDK's half-second trim tolerance", async () => {
  const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
  const wav = (seconds, rate) => Buffer.from(emptyWav(rate * seconds, 1, rate).bytes).toString("base64");
  const { post, sent } = transport(quoted(voxtral));
  const withSample = ref_audio => post({ model: voxtral.id, input: prompt, ref_audio });
  await reject(withSample(wav(31, 8000)));
  await reject(withSample(wav(20, 96000)));
  await reject(withSample(Buffer.from("recording").toString("base64")));
  await reject(withSample(sample + "\n"));
  assert.equal(sent.count, 0);
  await withSample(wav(30.5, 8000));
  assert.equal(sent.count, 1);
});

test("the Speech guide describes only usable sample options and gives a matching priced graph", () => {
  for (const [model, delivery, required] of [
    [voxtral, "inline audio", false], [heygen, "temporary HTTPS link", false],
    [f5, "temporary HTTPS link", true], [chatterbox, null],
  ]) {
    const catalogs = { audio: [model] };
    const { structured } = authoringGuide({ nodeType: "tts", catalogs });
    assert.deepEqual(structured.models.map(r => r.id), [model.id]);
    assert.deepEqual(structured.models[0].voiceSample, delivery ? { delivery, required } : undefined);
    const { graph, inputs } = structured.minimalExample;
    assert.equal(graph.nodes.find(n => n.type === "tts").fields.model, model.id);
    assert.equal(graph.links.some(l => l.to.port === "audio"), !!delivery);
    const safe = checkGraphSafety(graph, { paid: true, inputs });
    assert.deepEqual(safe.refusals, []);
    const q = priceGraph(safe.workflowGraph, catalogs, { inputs });
    assert.deepEqual(refusalsForQuote(q), []);
    assert.equal(!!q.requestLimits[0].voiceSample, !!delivery);
  }
});
