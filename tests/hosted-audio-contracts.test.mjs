// Catalog extracts and mock replies. Everything up to the transport uses
// the real SDK, including its speech split plan and multipart encoding.
import assert from "node:assert/strict";
import test from "node:test";
import { Workflow } from "nanoodle";
import { checkGraphSafety, forecastGraphCost, guardPricedRequests, priceGraph, withPricedPromptCaps } from "../src/custom-workflow.mjs";
import { guardCostReports } from "../src/provider-costs.mjs";
import { supportsHostedAudio } from "../src/hosted-audio-price.mjs";
import { runNotices } from "../src/tools.mjs";

const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
const wav = (seconds, rate = 8000) => emptyWav(Math.round(seconds * rate), 1, rate).bytes;
const data = bytes => "data:audio/wav;base64," + Buffer.from(bytes).toString("base64");
const weight = "Han characters count twice. Other Unicode code points count once.";
const tts = {
  id: "qwen-audio-4-tts", capabilities: { text_to_speech: true },
  pricing: { per_thousand_chars: 0.02, currency: "USD" },
  supported_parameters: { max_chars: 20000, character_weighting: weight,
    response_format: { values: ["wav", "mp3"], default: "wav" }, speed: { min: 0.5, max: 2, default: 1 },
    instructions: { type: "string", max_length: 100, alias: "instruction" } },
};
const kotoba = {
  id: "kotoba-technologies/kotoba-tts/v2/tts/ws", capabilities: { text_to_speech: true, streaming: false },
  pricing: { per_thousand_utf8_bytes: 0.0255, currency: "USD" },
  supported_parameters: { max_input_bytes: 12000, voices: ["male-01", "female-01"], languages: ["ja"],
    output_formats: ["wav"], sample_rates: [24000], streaming: false, return_url: false },
};
const asr = {
  id: "qwen-audio-4-asr", capabilities: { speech_to_text: true },
  pricing: {
    currency: "USD", per_minute: 0.0018, per_second: 0.00003, billing_increment_seconds: 1,
    billing_basis: "provider_reported_audio_seconds_including_silence",
    reservation: "ceil(verified_input_audio_seconds)", reconciled_on_completion: true,
  },
  supported_parameters: {
    min_duration_seconds: 1, max_duration_seconds: 300, max_file_size_mb: 4, max_request_body_mb: 4,
    supported_formats: ["WAV"], supported_languages: ["auto"], response_formats: ["json"], supports_remote_url: false,
  },
};
const speech = (prompt, fields = {}, row = tts) => ({
  nodes: [{ id: "s", type: "tts", fields: { model: row.id, prompt, ...fields } }], links: [],
});
function wired(g, port, fields, type = "text") {
  const id = "source-" + port;
  g.nodes.push({ id, type, fields });
  g.links.push({ from: { node: id, port: "text" }, to: { node: "s", port } });
  return g;
}
const recording = (seconds, fields = {}, rate, row = asr) => ({
  nodes: [{ id: "a", type: "aupload", fields: { audio: data(wav(seconds, rate)) } },
    { id: "s", type: "transcribe", fields: { model: row.id, ...fields } }],
  links: [{ from: { node: "a", port: "audio" }, to: { node: "s", port: "audio" } }],
});
const graph = g => new Workflow(g, { quiet: true }).graph;
const speechReply = cost => Response.json({ url: "data:audio/mpeg;base64,SUQzZmFrZQ==", cost });

async function exercise(g, row, cost) {
  const catalog = { audio: [row] }, loaded = graph(g);
  const forecast = forecastGraphCost(loaded, catalog), price = priceGraph(loaded, catalog);
  assert.deepEqual(price.unpriced, []);
  assert.equal(price.requestLimits.length, 1);
  const sent = [];
  const fetch = guardPricedRequests(async (url, init) => {
    const speech = row.capabilities.text_to_speech;
    assert.equal(new URL(url).pathname, "/api/v1/audio/" + (speech ? "speech" : "transcriptions"));
    sent.push(speech ? JSON.parse(init.body) : init.body);
    if (row.id === kotoba.id) return new Response(wav(1, 24000), { headers: { "content-type": "audio/wav", "x-cost": String(cost) } });
    return speech ? speechReply(cost) : Response.json({ text: "a transcript", cost });
  }, price.requestLimits);
  const wf = new Workflow(price.boundGraph, { quiet: true, apiKey: "mock", fetch,
    catalog: withPricedPromptCaps(catalog, price.requestLimits) });
  const guarded = guardCostReports(wf, { singleSpeech: true, checkedHosted: true, pricedRequests: price.requestLimits });
  const result = await guarded.run({});
  assert.equal(sent.length, 1);
  assert.equal(result.nodes.s.costUsd, cost);
  assert.equal(result.costUsd, cost);
  return { result, forecast, price, body: sent[0] };
}

test("the hosted Speech quote, forecast and one actual submit agree on weighted units", async () => {
  for (const [prompt, units, input, trimmed = []] of [
    ["  你好😀𠀀!  ", 8, "你好😀𠀀!"],
    ["😀".repeat(20000), 20000, "😀".repeat(20000)],
    ["字".repeat(10001), 20000, "字".repeat(10000), [[20002, 20000, 20000]]],
    ["a" + "字".repeat(9999) + "𠀀", 20000, "a" + "字".repeat(9999), [[20001, 19999, 20000]]],
  ]) {
    const usd = units * 0.02 / 1000;
    const { forecast, price, body, result } = await exercise(speech(prompt), tts, usd);
    assert.equal(price.estimatedCostUsd, usd);
    assert.equal(price.requestLimits[0].promptChars, units);
    assert.equal(forecast.usd, usd);
    assert.equal(forecast.items[0].requests, undefined);
    assert.deepEqual(body, { model: tts.id, input });
    const trims = result.promptTrims.map(({ from, to, cap }) => [from, to, cap]);
    assert.deepEqual(trims, trimmed);
  }
});

test("an operator's explicit input replaces the prompt once and stays within the single hosted request", async () => {
  for (const [row, units] of [[tts, 8], [{ ...tts, id: "ordinary", supported_parameters: { max_chars: 7 } }, 7]]) {
    const override = " 你你😀 x", extraJson = JSON.stringify({ input: override });
    const g = speech("not spoken".repeat(1000), { extraJson }, row);
    // Paid caller-supplied graphs still cannot inject opaque options.
    assert.ok(checkGraphSafety(g, { paid: true }).refusals.some(r => r.code === "UNSAFE_FIELD"));
    const { price, forecast, body } = await exercise(g, row, 0.00012);
    assert.equal(price.requestLimits[0].promptChars, units);
    assert.ok(Math.abs(forecast.usd - price.estimatedCostUsd) < 1e-12);
    assert.equal(body.input, override);
    assert.equal(price.boundGraph.nodes[0].fields.extraJson, extraJson);
  }
  const row = { ...tts, supported_parameters: { ...tts.supported_parameters, max_chars: 9 } };
  const { price, forecast, body, result } = await exercise(speech("x", { extraJson: { input: "你".repeat(500) } }), row, 0.00016);
  assert.equal(price.requestLimits[0].promptChars, 9);
  assert.ok(Math.abs(forecast.usd - 0.00018) < 1e-12);
  assert.equal(body.input, "你".repeat(4));
  assert.equal(result.promptTrims[0].from, 1000);
});

test("a saved input cannot also be billed for a prompt wire or a sibling's larger allowance", async () => {
  const g = speech("not spoken", { extraJson: { input: "汉" } });
  g.nodes.push({ id: "t", type: "text", fields: { text: "also ignored" } },
    { id: "other", type: "tts", fields: { model: tts.id, prompt: "other" } });
  g.links.push({ from: { node: "t", port: "text" }, to: { node: "s", port: "prompt" } });
  const catalog = { audio: [tts] }, loaded = graph(g);
  const { boundGraph, requestLimits, estimatedCostUsd } = priceGraph(loaded, catalog);
  assert.deepEqual(requestLimits.map(l => l.promptChars), [2, 5]);
  assert.ok(Math.abs(estimatedCostUsd - 0.00014) < 1e-12);
  assert.ok(Math.abs(forecastGraphCost(loaded, catalog).usd - estimatedCostUsd) < 1e-12);
  const sent = [];
  const fetch = guardPricedRequests(async (_url, init) => {
    const { input } = JSON.parse(init.body);
    sent.push(input);
    return speechReply(input === "汉" ? 0.00004 : 0.0001);
  }, requestLimits);
  const wf = new Workflow(boundGraph, { quiet: true, apiKey: "mock", fetch, catalog: withPricedPromptCaps(catalog, requestLimits) });
  const result = await guardCostReports(wf, { singleSpeech: true, pricedRequests: requestLimits }).run({});
  assert.deepEqual(sent.sort(), ["other", "汉"]);
  assert.equal(result.costUsd, estimatedCostUsd);
});

test("a previously rejected workflow learns a smaller cap without splitting the next hosted request", async () => {
  const sent = [];
  const fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body).input);
    if (sent.length === 1) return Response.json({ error: { code: "prompt_too_long", message: "Prompt is too long. Please keep it under 10 characters." } }, { status: 400 });
    return speechReply(0.0002);
  };
  const wf = new Workflow(speech("字".repeat(12)), { quiet: true, apiKey: "mock", fetch, catalog: { audio: [tts] } });
  const run = guardCostReports(wf, { singleSpeech: true });
  await assert.rejects(run.run({}), /too long/);
  const result = await run.run({});
  assert.deepEqual(sent, ["字".repeat(12), "字".repeat(5)]);
  assert.equal(result.promptTrims[0].cap, 10);
});

test("a text wire and the dispatch guard use the declared weights, including the instructions budget", async () => {
  const g = speech("", { instructions: "唱" });
  g.nodes.push({ id: "t", type: "text", fields: { text: "😀字" } });
  g.links.push({ from: { node: "t", port: "text" }, to: { node: "s", port: "prompt" } });
  const { price, body } = await exercise(g, tts, 0.00006);
  const [limit] = price.requestLimits;
  assert.deepEqual([limit.promptChars, limit.limit], [3, 5]);
  let calls = 0;
  const fetch = guardPricedRequests(async () => { calls++; return speechReply(0.00006); }, [limit]);
  const send = fields => fetch("https://fixture.invalid/api/v1/audio/speech", { method: "POST", body: JSON.stringify(fields) });
  await assert.rejects(send({ model: tts.id, input: "汉汉" }), { code: "REQUEST_EXCEEDS_QUOTE" });
  await assert.rejects(send({ ...body, instructions: "唱唱" }), { code: "REQUEST_EXCEEDS_QUOTE" });
  assert.equal(calls, 0);
  await send(body);
  await assert.rejects(send(body), { code: "REQUEST_EXCEEDS_QUOTE" });
  assert.equal(calls, 1);
});

test("plain Speech forecasts price known text, choice and document wires in UTF-16 units once", async () => {
  const row = { ...tts, id: "ordinary", supported_parameters: { max_chars: 200 } };
  const input = "汉😀!", document = "data:text/plain;name=words.txt;base64," + Buffer.from(input).toString("base64");
  for (const [type, fields] of [
    ["text", { text: "  " + input + "  " }],
    ["choice", { options: "a much longer alternative\n" + input, selected: input }],
    ["dupload", { document }],
  ]) {
    const g = wired(speech("a longer unused prompt", {}, row), "prompt", fields, type);
    const { forecast, price, body } = await exercise(g, row, 0.00008);
    assert.equal(body.input, input);
    assert.equal(forecast.usd, 0.00008);
    assert.equal(price.requestLimits[0].promptChars, 4);
    assert.equal(price.estimatedCostUsd, 0.00008);
  }
  const literal = priceGraph(graph(speech("hello ", {}, row)), { audio: [row] });
  assert.equal(literal.requestLimits[0].promptChars, 6);
});

test("the forecast keeps the whole bound on a large generated prompt without allocating the text", () => {
  const row = { ...tts, id: "uncapped", supported_parameters: {} }, catalog = { audio: [row] };
  const g = speech("", {}, row);
  g.nodes.push({ id: "0", type: "text", fields: { text: "x".repeat(4096) } });
  for (let i = 1; i <= 14; i++) {
    g.nodes.push({ id: String(i), type: "join", fields: { sep: "" } });
    for (const port of ["a", "b"]) g.links.push({ from: { node: String(i - 1), port: "text" }, to: { node: String(i), port } });
  }
  g.links.push({ from: { node: "14", port: "text" }, to: { node: "s", port: "prompt" } });
  const loaded = graph(g);
  assert.equal(forecastGraphCost(loaded, catalog).usd, 1000);
  assert.equal(priceGraph(loaded, catalog).requestLimits[0].promptChars, 50_000_000);
});

test("Qwen format, clamped speed and effective instruction limits reach the hosted request", async () => {
  const full = "😀汉".repeat(50), over = full + "a", opts = { speed: 4, response_format: "mp3", instructions: full };
  assert.deepEqual(checkGraphSafety(speech("hi", opts), { paid: true }).refusals, []);
  const { price, body, forecast } = await exercise(speech("hi", opts), tts, 0.00004);
  assert.deepEqual(body, { model: tts.id, input: "hi", speed: 2, response_format: "mp3", instructions: full });
  assert.equal(price.requestLimits[0].limit, 152);
  assert.equal(forecast.usd, 0.00004);
  const lower = await exercise(speech("hi", { speed: 0.3, response_format: "wav" }), tts, 0.00004);
  assert.deepEqual(lower.body, { model: tts.id, input: "hi", speed: 0.5 });
  for (const g of [speech("hi", { instructions: over }), speech("hi", { extraJson: { instruction: over } }),
    wired(speech("hi"), "instructions", { text: over }), wired(speech("hi"), "extraJson", { text: JSON.stringify({ instructions: over }) })]) {
    const q = priceGraph(graph(g), { audio: [tts] });
    assert.deepEqual(q.requestLimits, []);
    assert.ok(q.refusals.some(r => r.code === "BAD_FIELD" && /at most 100 characters/.test(r.message)));
  }
  const saved = wired(speech("hi", { instructions: over }), "extraJson", { text: JSON.stringify({ instructions: "轻", input: "汉" }) });
  const override = await exercise(saved, tts, 0.00004);
  assert.deepEqual(override.body, { model: tts.id, input: "汉", instructions: "轻" });
  assert.equal(override.price.requestLimits[0].limit, 4);
  assert.equal(override.forecast.usd, 0.00004);
  let sent = 0;
  const fetch = guardPricedRequests(async () => { sent++; return speechReply(0.00004); }, price.requestLimits);
  const post = patch => fetch("https://fixture.invalid/api/v1/audio/speech", { method: "POST", body: JSON.stringify({ ...body, ...patch }) });
  for (const patch of [{ instructions: "a".repeat(101) }, { speed: 2.01 }, { response_format: "flac" }]) {
    await assert.rejects(post(patch), { code: "REQUEST_EXCEEDS_QUOTE" });
  }
  assert.equal(sent, 0);
  await post({});
  assert.equal(sent, 1);
});

test("a saved format or speed wire follows the catalog while paid caller settings stay fixed", async () => {
  const g = wired(wired(speech("hi"), "response_format", { text: "mp3" }), "speed", { text: "0.4" });
  assert.ok(checkGraphSafety(g, { paid: true }).refusals.some(r => r.code === "UNSAFE_WIRING"));
  const { body } = await exercise(g, tts, 0.00004);
  assert.deepEqual(body, { model: tts.id, input: "hi", speed: 0.5, response_format: "mp3" });
  for (const [port, text] of [["response_format", "flac"], ["speed", "fast"]]) {
    const q = priceGraph(graph(wired(speech("hi"), port, { text })), { audio: [tts] });
    assert.deepEqual(q.requestLimits, []);
    assert.ok(q.refusals.some(r => r.code === "BAD_FIELD" && r.message.includes(text)));
  }
});

test("Kotoba bills UTF-8 input bytes, caps a single whole-character request and meters binary WAV", async () => {
  const text = "日本語😀!", head = "あ".repeat(3999);
  for (const [g, units, input, trims] of [
    [wired(speech("unused", {}, kotoba), "prompt", { text }), 14, text, []],
    [speech(text, { extraJson: { input: "あ".repeat(4000) } }, kotoba), 12000, "あ".repeat(4000), []],
    [speech(head + "😀", {}, kotoba), 12000, head, [[12001, 11997, 12000, "bytes"]]],
    [speech("あ".repeat(4001), {}, kotoba), 12000, "あ".repeat(4000), [[12003, 12000, 12000, "bytes"]]],
  ]) {
    const cost = Buffer.byteLength(input) / 1000 * 0.0255;
    const { forecast, price, result, body } = await exercise(g, kotoba, cost);
    const [limit] = price.requestLimits;
    assert.deepEqual([limit.measure, limit.promptBytes, limit.limit], ["bytes", units, units]);
    assert.equal(price.estimatedCostUsd, units / 1000 * 0.0255);
    assert.equal(forecast.usd, price.estimatedCostUsd);
    assert.equal(forecast.items[0].requests, undefined);
    assert.match(price.items[0].basis, /UTF-8 bytes/);
    assert.deepEqual(body, { model: kotoba.id, input });
    assert.deepEqual(result.promptTrims.map(({ from, to, cap, unit }) => [from, to, cap, unit]), trims);
    if (trims.length) {
      const report = runNotices({ graph: price.boundGraph }, { pricedRequests: price.requestLimits });
      report.onProgress({ type: "prompt-trimmed", ...result.promptTrims[0] });
      assert.match(report.notices[0], /UTF-8 bytes and this run was priced for at most 12000/);
    }
    const { supported_parameters: sp } = withPricedPromptCaps({ audio: [kotoba] }, [limit]).audio[0];
    assert.equal(sp.max_input_bytes, units);
    assert.equal(sp.max_chars, undefined);
  }
  assert.equal(kotoba.supported_parameters.max_input_bytes, 12000);
});

test("a UTF-8 quote rejects competing price terms, alternate text and over-budget dispatches", async () => {
  const quote = (pricing, sp, fields = {}) => priceGraph(graph(speech("日", fields, kotoba)), { audio: [
    { ...kotoba, pricing: { ...kotoba.pricing, ...pricing }, supported_parameters: { ...kotoba.supported_parameters, ...sp } },
  ] });
  for (const q of [quote({ currency: "EUR" }), quote({ per_generation: 1 }), quote({ per_thousand_chars: 0.001 }),
    quote({}, { max_chars: 1000 }), quote({}, { character_weighting: weight }), quote({}, { max_input_bytes: 0 }),
    quote({}, {}, { instructions: "softly" })]) {
    assert.equal(q.requestLimits.length, 0);
    assert.equal(q.unpriced.length, 1);
  }
  const tooNarrow = quote({}, { max_input_bytes: 2 });
  assert.deepEqual(tooNarrow.requestLimits, []);
  assert.ok(tooNarrow.refusals.some(r => r.code === "BAD_FIELD" && /UTF-8 bytes/.test(r.message)));
  const sent = [];
  const fetch = guardPricedRequests(async (_, init) => { sent.push(JSON.parse(init.body)); return speechReply(0.0000765); }, quote().requestLimits);
  const post = fields => fetch("https://fixture.invalid/api/v1/audio/speech", { method: "POST", body: JSON.stringify({ model: kotoba.id, ...fields }) });
  for (const fields of [{ input: "😀" }, { input: "日a" }, { input: ["a"] }, { input: "a", text: "b" }]) {
    await assert.rejects(post(fields), { code: "REQUEST_EXCEEDS_QUOTE" });
  }
  assert.equal(sent.length, 0);
  await post({ input: "日" });
  await assert.rejects(post({ input: "日" }), { code: "REQUEST_EXCEEDS_QUOTE" });
  assert.equal(sent.length, 1);
});

test("Qwen ASR reserves whole seconds and meters the provider's final price on one PCM upload", async () => {
  const { forecast, price, body } = await exercise(recording(1.2, { language: "AUTO" }), asr, 0.000036);
  assert.equal(forecast.usd, 0.00006);
  assert.equal(price.estimatedCostUsd, 0.00006);
  assert.equal(price.requestLimits[0].media[0].seconds, 2);
  assert.ok(body instanceof FormData);
  assert.deepEqual([...body.keys()].sort(), ["file", "language", "model"]);
  assert.equal(body.get("model"), asr.id);
  assert.equal(body.get("language"), "auto");
  assert.equal(body.get("file").name, "audio.wav");
  assert.deepEqual(new Uint8Array(await body.get("file").arrayBuffer()), wav(1.2));
});

test("Qwen ASR requires known rates and a single supported recording before quoting", () => {
  for (const patch of [
    { billing_basis: "output" }, { reservation: "two invoices" }, { reconciled_on_completion: false },
    { per_minute: 7 }, { billing_increment_seconds: 60 }, { per_word: 1 },
  ]) {
    assert.equal(supportsHostedAudio("transcribe", { ...asr, pricing: { ...asr.pricing, ...patch } }), false);
  }
  assert.equal(supportsHostedAudio("transcribe", { ...asr, id: "unrelated" }), false);
  const quote = g => priceGraph(graph(g), { audio: [asr] });
  for (const [g, reason] of [
    [recording(0.99), /at least 1 second/], [recording(1, { language: "es" }), /auto/],
    [recording(1, { output: "times" }), /cannot return times/], [recording(301, {}, 4000), /300 second limit/],
    [recording(111, {}, 18000), /multiple paid transcriptions/],
  ]) {
    const p = quote(g);
    assert.equal(p.requestLimits.length, 0);
    assert.match(p.unpriced[0].reason, reason);
  }
  // A compact PCM recording can fit even when re-encoding it would split.
  assert.equal(quote(recording(111)).requestLimits[0].media[0].seconds, 111);
});

test("Qwen ASR rejects a changed file or envelope before spending the quoted upload", async () => {
  const { requestLimits } = priceGraph(graph(recording(1.2)), { audio: [asr] });
  let calls = 0;
  const fetch = guardPricedRequests(async () => { calls++; return Response.json({ text: "spoken" }); }, requestLimits);
  const send = (input, language = "auto", type = "audio/wav") => {
    const body = new FormData();
    body.set("file", new Blob([input], { type }), "audio.wav");
    body.set("model", asr.id);
    body.set("language", language);
    return fetch("https://fixture.invalid/api/v1/audio/transcriptions", { method: "POST", body });
  };
  for (const args of [[wav(0.5)], [wav(2.01)], [wav(1), "zh"], [wav(1), "auto", "audio/ogg"]]) {
    await assert.rejects(send(...args), { code: "REQUEST_EXCEEDS_QUOTE" });
  }
  assert.equal(calls, 0);
  await send(wav(1.2));
  await assert.rejects(send(wav(1.2)), { code: "REQUEST_EXCEEDS_QUOTE" });
  assert.equal(calls, 1);
});

test("transcription follows each declared billing increment, proportional rate and minimum", async () => {
  const scribe = { currency: "USD", rounding: "proportional", per_minute: 0.01, with_keyterms_per_minute: 0.012,
    minimum_billable_seconds: 10, maximum_billable_seconds: 3600 };
  const mai = { currency: "USD", rounding: "proportional", per_minute: 1 / 600, per_second: 1 / 36000 };
  const ceil = rate => ({ currency: "USD", rounding: "ceil", per_minute: rate * 60, per_second: rate, billing_increment_seconds: 1 });
  for (const [id, pricing, seconds, expected] of [
    ["qwen/qwen3-asr-0.6b", ceil(0.00000333), 1.2, 0.00000666],
    ["qwen/qwen3-asr-1.7b", ceil(0.0000075), 1.2, 0.000015],
    ["mistralai/voxtral-small-24b-2507", ceil(0.000055), 1.2, 0.00011],
    ["elevenlabs/scribe-v3", scribe, 1.2, 0.01 / 6],
    ["elevenlabs/scribe-v3", scribe, 12.5, 0.01 * 12.5 / 60],
    ["microsoft/mai-transcribe-2.5", mai, 1.2, 1.2 / 36000],
  ]) {
    const row = { id, pricing, capabilities: { speech_to_text: true }, supported_parameters: { supported_formats: ["WAV"] } };
    const { price, forecast, body } = await exercise(recording(seconds, {}, 8000, row), row, expected);
    assert.ok(Math.abs(price.estimatedCostUsd - expected) < 1e-12, id);
    assert.ok(Math.abs(forecast.usd - expected) < 1e-12, id);
    assert.equal(body.get("model"), id);
    assert.equal(body.has("keyterms"), false);
    if (pricing.rounding === "proportional") assert.equal(price.requestLimits[0].media[0].seconds, seconds);
  }
});
