// No provider, wallet, browser or FFmpeg needed. The SDK cuts a generated
// PCM recording in memory and submits it through the real quote guard.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Workflow } from "nanoodle";
import { authoringGuide, checkGraphSafety, guardPricedRequests, priceGraph, pricedLines, refusalsForQuote } from "../src/custom-workflow.mjs";
import { currentProviderStep, guardCostReports } from "../src/provider-costs.mjs";
import { createHostedStaging } from "../src/hosted-staging.mjs";

const { emptyWav } = await import(new URL("./audio-ops.mjs", import.meta.resolve("nanoodle")));
const wav = seconds => "data:audio/wav;base64," + Buffer.from(emptyWav(seconds * 8000, 1, 8000).bytes).toString("base64");
const node = (id, type, fields = {}) => ({ id, type, fields });
const wire = (src, dst, port, from = port) => ({ from: { node: src, port: from }, to: { node: dst, port } });
const model = "test/avatar";
const audio = [{ id: "test/tts", pricing: { per_thousand_chars: 1 } }];
const catalog = (pricing, extra = {}) => ({
  audio, video: [{ id: model, capabilities: { audio_input: true, image_to_video: true }, pricing, ...extra }],
});
function portrait(length, fields = {}) {
  const g = { v: 1, nodes: [
    node("face", "qr", { text: "A face", look: "plain" }),
    node("voice", "tts", { model: "test/tts", voice: "demo", prompt: "Hello" }),
    node("avatar", "lipsync", { model, prompt: "Speak", ...fields }),
  ], links: [wire("face", "avatar", "image")] };
  if (length != null) {
    g.nodes.push(node("cut", "trim", { length }));
    g.links.push(wire("voice", "cut", "audio"));
  }
  g.links.push(wire(length == null ? "voice" : "cut", "avatar", "audio"));
  return g;
}

test("only paid steps create quote lines in a generated audio, trim and portrait workflow", async () => {
  const cats = catalog({ per_second: 0.03 });
  const p = priceGraph(portrait("1"), cats);
  assert.deepEqual(refusalsForQuote(p), []);
  assert.deepEqual(p.items.map(i => [i.type, i.usd]), [["tts", 0.005], ["lipsync", 0.03]]);
  assert.deepEqual(pricedLines(p).lines.map(l => [l.nodeId, l.usdNano]), [["voice", 5000000n], ["avatar", 30000000n]]);
  assert.deepEqual(p.requestLimits.map(r => r.endpoint), ["audio", "video"]);
  const sent = [];
  const fetch = guardPricedRequests(async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/video/status") return Response.json({ status: "COMPLETED", output: { url: "https://fixture.invalid/movie.mp4" } });
    const body = JSON.parse(init.body);
    sent.push(body.model);
    if (path === "/api/v1/audio/speech") return Response.json({ url: wav(2), cost: 0.005 });
    assert.equal(path, "/api/generate-video");
    assert.match(body.imageDataUrl, /^data:image\//);
    assert.equal(body.audioDataUrl, wav(1));
    return Response.json({ runId: "movie", cost: 0.03 });
  }, p.requestLimits);
  await Workflow.fromJSON(p.boundGraph, { apiKey: "test", catalog: cats, fetch, pollIntervals: { video: 0 } }).run({});
  assert.deepEqual(sent, ["test/tts", model]);
});

test("a speech duration guess or a duration written on the avatar cannot buy unbounded audio", () => {
  const cats = catalog({ per_second: 0.03 });
  for (const length of [null, "", 0, "invalid", -1, "Infinity"]) {
    const p = priceGraph(portrait(length, { duration: 1 }), cats);
    assert.match(p.unpriced[0].reason, /audio length/);
    assert.match(p.unpriced[0].fix, /Trim audio/);
    assert.ok(refusalsForQuote(p).length);
    assert.deepEqual(p.requestLimits.map(r => r.model), ["test/tts"]);
  }
  const changed = portrait(1);
  changed.nodes.push(node("more", "text", { text: "20" }));
  changed.links.push(wire("more", "cut", "length", "text"));
  assert.match(priceGraph(changed, cats).unpriced[0].reason, /audio length/);
});

test("a dedicated portrait bills whole seconds within its catalog floor and cap at the submitted resolution", () => {
  const cats = catalog({
    currency: "USD", per_second_by_resolution: { "480p": 0.04, "720p": 0.08 },
    minimum_billable_duration: 3, maximum_billable_duration: 30, default_resolution: "480p",
  }, { supported_parameters: { parameters: { resolution: {
    type: "select", default: "480p", options: [{ value: "480p" }, { value: "720p" }],
  } } } });
  for (const [length, resolution, expected] of [[1, "480p", 0.12], [3.1, "720p", 0.32], [null, "480p", 1.2], [31, "480p", 1.2]]) {
    const p = priceGraph(portrait(length, { resolution }), cats);
    assert.equal(p.items.at(-1).usd, expected);
    assert.equal(p.requestLimits.at(-1).resolution, resolution);
    assert.equal(p.items.at(-1).fixedPrice, false);
  }
  assert.ok(refusalsForQuote(priceGraph(portrait(null), cats)).some(r => r.code === "DEPOSIT_TOO_HIGH"));
});

test("a talking-avatar job uses its own rates, never the ordinary clip, dubbing or edit price", () => {
  const cats = catalog({
    per_second_by_resolution: { "720p": 0.01 }, lipsync: { per_second: 0.025 },
    talking_avatar: { billing: "max(4, ceil(audio))", max_duration: 120, per_second_by_resolution: { "720p": 0.19 } },
  }, { supported_parameters: { parameters: {
    mode: { type: "select", default: "auto", options: [{ value: "auto" }, { value: "talking-avatar" }] },
    resolution: { type: "select", default: "720p", options: [{ value: "720p" }] },
    duration: { type: "number", default: 15 },
  } } });
  const p = priceGraph(portrait(2), cats);
  assert.equal(p.items.at(-1).usd, 0.76);
  assert.equal(p.requestLimits.at(-1).avatar.value, "talking-avatar");
  assert.equal(p.requestLimits.at(-1).limit, 0);
});

test("LTX 2.5 Avatar always bills the voice at 1080p and guards the settings actually sent", async () => {
  for (const [edition, low, rate] of [["fast", 0.10, 0.14], ["pro", 0.12, 0.17]]) {
    const id = "lightricks/ltx-2.5/" + edition;
    const cats = catalog({
      currency: "USD", per_second_by_resolution: { "720p": low, "1080p": rate },
      default_resolution: "1080p", default_duration: 6,
    }, { id, capabilities: { audio_input: true, text_to_video: true, image_to_video: true },
      supported_parameters: { parameters: {
        duration: { type: "select", default: "6", options: [{ value: "6" }, { value: "8" }] },
        resolution: { type: "select", default: "1080p", options: [{ value: "720p" }, { value: "1080p" }] },
      } } });
    const fields = { model: id, duration: "6", resolution: "720p" };
    const quote = length => priceGraph(portrait(length, fields), cats);
    assert.equal(quote(10.5).items.at(-1).usd, 11 * rate);
    const p = quote(1.1);
    assert.equal(p.items.at(-1).usd, 2 * rate);
    assert.match(p.items.at(-1).basis, /1080p/);
    const [guide] = authoringGuide({ catalogs: cats, nodeType: "lipsync" }).structured.models;
    assert.ok(guide.unitPrice.includes("$" + rate));
    assert.match(guide.unitPrice, /1080p/);
    assert.ok(!guide.unitPrice.includes("720p"));
    let sent = 0;
    const fetch = guardPricedRequests(async () => { sent++; return Response.json({ runId: "clip" }); }, p.requestLimits);
    const send = extra => submit(fetch, { ...fields, audioDataUrl: wav(1), ...extra });
    await assert.rejects(send({ audioDataUrl: wav(2.125) }), { code: "REQUEST_EXCEEDS_QUOTE" });
    await assert.rejects(send({ resolution: "1080p" }), { code: "REQUEST_EXCEEDS_QUOTE" });
    await send({});
    assert.equal(sent, 1);
    assert.ok(quote(null).unpriced.some(u => u.model === id));
    delete cats.video[0].pricing.per_second_by_resolution["1080p"];
    assert.ok(quote(2).unpriced.some(u => u.model === id));
    assert.deepEqual(authoringGuide({ catalogs: cats, nodeType: "lipsync" }).structured.models, []);
  }
});

test("the guide and dispatch guard exclude Avatar jobs without a matching hosted price contract", async () => {
  const rates = { "480p": 0.1, "720p": 0.2 };
  for (const [id, terms] of [
    ["davinci-magihuman", { billing: "Selected output duration multiplied by the resolution rate.",
      per_second_by_resolution: { "720p": 0.04 }, supported_durations: [5, 6, 7, 8, 9, 10], default_duration: 5 }],
    ["heygen/avatar-6", { unit: "generated_video_second", per_second_by_resolution: { "1080p": 0.1 }, maximum_input_audio_seconds: 8 }],
    ["pixverse/music-video/vibemv", { minimum: 0.6 }],
    ["veed-fabric-1.0", { unit: "USD/input_audio_second", default_version: "1.0", per_second_by_resolution: rates,
      versions: { "1.0": { default_resolution: "480p", per_second_by_resolution: rates, minimum_billable_duration: 3, maximum_duration: 120 } } }],
  ]) {
    const cats = catalog({ currency: "USD", ...terms }, { id });
    const p = priceGraph(portrait(id.includes("vibemv") ? 12 : 5, { model: id }), cats);
    assert.ok(p.unpriced.some(u => u.model === id), id);
    assert.deepEqual(authoringGuide({ catalogs: cats, nodeType: "lipsync" }).structured.models, [], id);
    const fetch = guardPricedRequests(assert.fail, p.requestLimits);
    await assert.rejects(submit(fetch, { model: id, audioDataUrl: wav(5) }), { code: "REQUEST_EXCEEDS_QUOTE" });
  }
});

test("flat fees support preset avatars, while unsupported rates and missing portraits refuse the quote", () => {
  const g = portrait(null);
  g.links.shift();
  const cats = catalog({ per_video: 0.10 }, { capabilities: { audio_input: true, image_to_video: false } });
  assert.equal(priceGraph(g, cats).items.at(-1).usd, 0.10);
  assert.match(priceGraph(g, catalog({ per_video: 0.10 })).unpriced[0].reason, /portrait/);
  const unsupported = catalog({ per_second: 0.05, unidentified_fee: 0.10 });
  assert.match(priceGraph(portrait(3), unsupported).unpriced[0].reason, /unidentified_fee/);
});

test("Avatar cannot quote video dubbing as an audio-only preset", () => {
  const id = "kling-lipsync-a2v";
  const cats = catalog({ currency: "USD", per_second: 0.03, minimum_billable_duration: 3, maximum_billable_duration: 600 }, {
    id, capabilities: { audio_input: true, image_to_video: false, video_to_video: true },
    architecture: { modality: "video+audio->video", input_modalities: ["video", "audio"] },
  });
  const g = portrait(4, { model: id });
  for (const links of [g.links, g.links.slice(1)]) {
    const p = priceGraph({ ...g, links }, cats);
    assert.deepEqual(p.requestLimits.map(r => r.model), ["test/tts"]);
    assert.match(p.unpriced[0].reason, /source video/i);
    assert.ok(refusalsForQuote(p).length);
  }
  assert.deepEqual(authoringGuide({ catalogs: cats, nodeType: "lipsync" }).structured.models, []);
});

test("talking-avatar input limits apply to the actual WAV, independently of ordinary clip billing", async () => {
  for (const [id, min, max, rate] of [
    ["alibaba/happy-wan", 2, 45, 0.1], ["alibaba/happy-wan/prime", 2, 45, 0.14],
    ["pruna-ai/p-video-2-pro/text-to-video", 1, 180, 0.035],
  ]) {
    const pruna = id.startsWith("pruna-"), mode = pruna ? "generation_mode" : "mode";
    const resolution = pruna ? "768p" : "720p";
    const rates = { [resolution]: rate };
    const cats = catalog(pruna ? {
      speed_per_second_by_resolution: rates, default_mode: "speed", minimum_billable_duration: 5, maximum_billable_duration: 15,
    } : {
      talking_avatar_per_second_by_resolution: rates, minimum_billable_duration: 2, maximum_billable_duration: 45,
    }, { id, architecture: { input_modalities: ["text", "image", "video", "audio"] },
      supported_parameters: { parameters: {
        [mode]: { type: "select", default: "auto", options: [{ value: "auto" }, { value: "talking-avatar" }] },
        resolution: { type: "select", default: resolution, options: [{ value: resolution }] },
      } } });
    assert.match(priceGraph(portrait(min - 0.1, { model: id }), cats).unpriced[0]?.reason ?? "", /at least/);
    // A long cut is only an upper bound. Its input may be shorter.
    const p = priceGraph(portrait(max + 1, { model: id }), cats);
    assert.equal(p.items.at(-1).usd, max * rate);
    let sent = 0;
    const fetch = guardPricedRequests(async () => { sent++; return Response.json({ runId: "clip" }); }, p.requestLimits);
    const send = length => fetch("https://fixture.invalid/api/generate-video", { method: "POST",
      body: JSON.stringify({ model: id, resolution, [mode]: "talking-avatar", [pruna ? "audio" : "audioDataUrl"]: wav(length) }) });
    await assert.rejects(send(min - 1 / 8000), { code: "REQUEST_EXCEEDS_QUOTE" });
    await assert.rejects(send(max + 1 / 8000), { code: "REQUEST_EXCEEDS_QUOTE" });
    await send(min);
    assert.equal(sent, 1);
  }
});

test("a text-only Decide cannot supply a required avatar portrait, even through another Decide", () => {
  const g = portrait(2);
  const decide = id => node(id, "decide", { model: "judge", mode: "yesno", question: "Use this?" });
  const cats = catalog({ per_second: 0.03 });
  cats.decision = [{ id: "judge", pricing: { prompt: 0.2, completion: 0.1 } }];
  g.nodes.push(node("words", "text", { text: "hello" }), decide("pick"));
  g.links[0] = wire("pick", "avatar", "image");
  g.links.push(wire("words", "pick", "text"));
  const quote = () => {
    const safe = checkGraphSafety(g, { paid: true });
    assert.deepEqual(safe.refusals, []);
    return priceGraph(safe.workflowGraph, cats);
  };
  const missing = () => {
    const p = quote();
    assert.ok(refusalsForQuote(p).some(r => r.nodeId === "avatar" && /portrait/.test(r.message)));
    assert.ok(!p.requestLimits.some(r => r.nodeId === "avatar"));
  };
  missing();
  cats.video[0].capabilities.image_to_video = false;
  assert.deepEqual(refusalsForQuote(quote()), []); // preset avatar
  cats.video[0].capabilities.image_to_video = true;
  g.nodes.push(decide("first"));
  g.links.push(wire("words", "first", "text"), wire("first", "pick", "img1", "image"));
  missing();
  g.links.push(wire("face", "first", "img1", "image"));
  assert.deepEqual(refusalsForQuote(quote()), []);
});

test("a required portrait follows a 3D render's effective still or video mode", () => {
  const g = portrait(2);
  const cats = catalog({ per_second: 0.03 });
  cats.model3d = [{ id: "meshy/t2", pricing: { per_run: 0.6, per_run_by_variant: { "textured:static": 0.6, "geometry:static": 0.2 }, currency: "USD" } }];
  g.nodes[0] = node("face", "render3d", { mode: "image" });
  g.nodes.push(node("mesh", "model3d", { model: "meshy/t2", prompt: "a face" }),
    { ...node("mode", "text", { text: "image" }), name: "Output" });
  g.links.push(wire("mesh", "face", "model"), wire("mode", "face", "mode", "text"));
  const quote = Output => {
    const inputs = { Output };
    const safe = checkGraphSafety(g, { paid: true, inputs });
    assert.deepEqual(safe.refusals, []);
    return refusalsForQuote(priceGraph(safe.workflowGraph, cats, { inputs }));
  };
  assert.ok(quote("video").some(r => r.nodeId === "avatar" && /portrait/.test(r.message)));
  assert.deepEqual(quote("image"), []);
  cats.video[0].capabilities.image_to_video = false;
  assert.deepEqual(quote("video"), []); // preset avatar
});

test("a paid cut cannot send a longer recording, a remote URL, another voice or a second billed request", async () => {
  const p = priceGraph(portrait(1), catalog({ per_second: 0.03 }));
  const sent = { count: 0 };
  const fetch = guardPricedRequests(async () => new Response(), p.requestLimits, { sent });
  const send = fields => fetch("https://fixture.invalid/api/generate-video", {
    method: "POST", body: JSON.stringify({ model, ...fields }),
  });
  for (const fields of [{ audioDataUrl: wav(2) }, { audioUrl: "https://fixture.invalid/voice" },
    { audioDataUrl: wav(1), right_audio: wav(1) }, { audioDataUrl: "data:audio/wav;base64,QUJD" },
    { audioDataUrl: wav(1), resolution: "4k" }, { duration: "5" }]) {
    await assert.rejects(send(fields), { code: "REQUEST_EXCEEDS_QUOTE" });
  }
  assert.equal(sent.count, 0);
  await send({ audioDataUrl: wav(1) });
  await assert.rejects(send({ audioDataUrl: wav(1) }), { code: "REQUEST_EXCEEDS_QUOTE" });
  assert.equal(sent.count, 1);
});

const submit = (fetch, fields, headers) => fetch("https://fixture.invalid/api/generate-video", {
  method: "POST", headers, body: JSON.stringify({ model, ...fields }),
});

test("a two-speaker model reserves both voices, including an extracted clip, and enforces each length", async () => {
  const cats = catalog({ per_second: 0.05 }, {
    supported_parameters: { parameters: { left_audio: {}, right_audio: {} } },
  });
  const g = portrait(1);
  assert.match(priceGraph(g, cats).unpriced[0].reason, /two voices/);
  g.nodes.push(node("second", "extractaudio", { length: "2" }));
  g.links.push(wire("second", "avatar", "audio2", "audio"));
  const p = priceGraph(g, cats);
  assert.equal(pricedLines(p).lines.at(-1).usdNano, 150000000n);
  const fetch = guardPricedRequests(async () => new Response(), p.requestLimits);
  await assert.rejects(submit(fetch, { left_audio: wav(2), right_audio: wav(1) }), { code: "REQUEST_EXCEEDS_QUOTE" });
  await submit(fetch, { left_audio: wav(1), right_audio: wav(2) });
});

// The three public Avatar rows with left_audio and right_audio differ on
// whether both inputs are active by default, and on their price guarantees.
function speakerCatalog(id) {
  const select = (...values) => ({ type: "select", default: values[0], options: values.map(value => ({ value })) });
  const voice = { type: "string", default: "", description: "Public URL for this speaker" };
  const parameters = { resolution: select("480p", "720p"), order: select("meanwhile", "left_right", "right_left"),
    left_audio: voice, right_audio: voice };
  const pricing = { currency: "USD", per_second_by_resolution: { "480p": 0.04, "720p": 0.08 },
    default_resolution: "480p", minimum_billable_duration: 3, maximum_billable_duration: 64 };
  if (id === "longcat-avatar-1.6") {
    parameters.generation_mode = select("single", "multi");
    voice.showWhen = parameters.order.showWhen = { generation_mode: "multi" };
    pricing.unit = "USD/input_audio_second";
  } else if (id === "infinitetalk") {
    parameters.people = select("single", "two");
    voice.type = "text";
    return catalog({ currency: "USD", minimum: 0.09 }, { id, supported_parameters: { parameters } });
  } else pricing.default_duration = 5;
  return catalog(pricing, { id, supported_parameters: { parameters } });
}

test("the SDK sends both LongCat cuts at the reserved tier and charges the shared speech once", async t => {
  const id = "longcat-avatar-1.5/multi", cats = speakerCatalog(id);
  for (const [resolution, unit] of [["480p", 0.04], ["720p", 0.08]]) {
    const g = portrait(1.25, { model: id, resolution });
    g.nodes.push(node("second", "trim", { length: 2.25 }));
    g.links.push(wire("voice", "second", "audio"), wire("second", "avatar", "audio2", "audio"));
    const p = priceGraph(g, cats);
    assert.deepEqual(refusalsForQuote(p), []);
    assert.deepEqual(p.items.map(i => [i.type, i.usd]), [["tts", 0.005], ["lipsync", 5 * unit]]);
    assert.deepEqual(p.requestLimits.at(-1).avatar.voices, [2, 3]);
    const store = createHostedStaging({ graph: g, publicBase: "https://staging.invalid" });
    t.after(() => store.close());
    const sent = [];
    const fetch = guardPricedRequests(async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/api/video/status") return Response.json({ status: "COMPLETED", output: { url: "https://fixture.invalid/movie.mp4" } });
      const body = JSON.parse(init.body);
      sent.push(body.model);
      if (path === "/api/v1/audio/speech") return Response.json({ url: wav(4), cost: 0.005 });
      assert.equal(path, "/api/generate-video");
      assert.equal(body.resolution, resolution);
      assert.equal(store.resolveMedia(body.left_audio), wav(1.25));
      assert.equal(store.resolveMedia(body.right_audio), wav(2.25));
      return Response.json({ runId: "clip", cost: 3 * unit });
    }, p.requestLimits, { resolveMedia: store.resolveMedia });
    await Workflow.fromJSON(p.boundGraph, { apiKey: "test", catalog: cats, fetch, hostMedia: store.hostMedia, pollIntervals: { video: 0 } }).run({});
    assert.deepEqual(sent, ["test/tts", id]);
  }
});

test("a capped voice can be pending but missing, empty and unselected second speakers stay unpriced", () => {
  for (const id of ["longcat-avatar-1.5/multi", "longcat-avatar-1.6", "infinitetalk"]) {
    const cats = speakerCatalog(id), g = portrait(null, { model: id });
    const quote = () => priceGraph(g, cats);
    const video = () => quote().requestLimits.find(l => l.endpoint === "video");
    const required = id === "longcat-avatar-1.5/multi";
    assert.equal(!!video(), id === "longcat-avatar-1.6", id);
    g.links.push(wire("voice", "avatar", "audio2", "audio"));
    assert.equal(!!video(), required, id);
    if (required) {
      assert.deepEqual(quote().items.map(i => [i.type, i.usd]), [["tts", 0.005], ["lipsync", 2.56]]);
      assert.deepEqual(video().avatar.voices, [null, null]);
      g.nodes.push(node("empty", "aupload", { optional: true }));
      g.links.at(-1).from.node = "empty";
      assert.equal(video(), undefined);
    } else {
      g.nodes.find(n => n.id === "avatar").fields.modelOpts = id === "infinitetalk" ? { people: "two" } : { generation_mode: "multi" };
      assert.ok(checkGraphSafety(g, { paid: true }).refusals.some(r => r.code === "UNSAFE_FIELD"));
      assert.equal(video(), undefined);
    }
  }
});

test("a two-speaker avatar checks both staged voices against the current run's quoted lengths", async t => {
  const id = "longcat-avatar-1.5/multi";
  const cats = catalog({ per_second: 0.04, minimum_billable_duration: 3, maximum_billable_duration: 64 }, {
    id, supported_parameters: { parameters: { left_audio: {}, right_audio: {} } },
  });
  const g = portrait(1, { model: id });
  g.nodes.push(node("second", "trim", { length: 2 }));
  g.links.push(wire("second", "avatar", "audio2", "audio"));
  const p = priceGraph(g, cats);
  const store = createHostedStaging({ graph: g, publicBase: "https://staging.invalid" });
  t.after(() => store.close());
  const file = (port, length) => store.hostMedia({ nodeId: "avatar", type: "lipsync", port, value: wav(length) });
  const left = await file("audio", 1), right = await file("audio2", 2);
  let sent = 0;
  const fetch = guardPricedRequests(async () => { sent++; return Response.json({ runId: "clip" }); },
    p.requestLimits, { resolveMedia: store.resolveMedia });
  const send = voice => submit(fetch, { model: id, left_audio: voice, right_audio: right });
  await assert.rejects(send("https://staging.invalid/stage/unrelated.wav"), { code: "REQUEST_EXCEEDS_QUOTE" });
  await assert.rejects(send(right), { code: "REQUEST_EXCEEDS_QUOTE" });
  await send(left);
  assert.equal(sent, 1);
});

test("LongCat's minimum applies without catalog bounds and size-selected tiers cannot change at dispatch", async () => {
  const cat = catalog({ per_second: 0.025 });
  cat.video[0].id = "longcat-avatar-1.5";
  const p = priceGraph(portrait(1, { model: cat.video[0].id }), cat);
  assert.equal(pricedLines(p).lines.at(-1).usdNano, 75000000n);
  const size = "1080p_9:16";
  const cats = catalog({ default_resolution: "480p", per_second_by_resolution: { "480p": 0.025, "1080p": 0.12 } },
    { supported_parameters: { parameters: { size: { type: "select", default: size, options: [{ value: size }, { value: "480p_9:16" }] } } } });
  const quote = priceGraph(portrait(1), cats);
  assert.equal(quote.items.at(-1).usd, 0.12);
  const fetch = guardPricedRequests(async () => new Response(), quote.requestLimits);
  await assert.rejects(submit(fetch, { audioDataUrl: wav(1), size: "480p_9:16" }), { code: "REQUEST_EXCEEDS_QUOTE" });
  await submit(fetch, { audioDataUrl: wav(1), size });
});

test("Slice 3D layout text is included in downstream chat pricing even for an automatically named animation", () => {
  const cats = { chat: [{ id: "chat", pricing: { prompt: 1, completion: 1 }, context_length: 8192 }] };
  const quote = fields => priceGraph({ nodes: [
    node("sheet", "slice-3d", fields), node("writer", "llm", { model: "chat", maxTokens: 10 }),
  ], links: [wire("sheet", "writer", "prompt", "layout")] }, cats);
  const prices = [{ frames: 1 }, { frames: 10, clip: "bow" }, { frames: 10 }].map(fields => {
    const p = quote(fields);
    assert.deepEqual(p.items.map(i => i.type), ["llm"]);
    return p.items[0].usd;
  });
  assert.ok(prices[0] > 0.001 && prices[0] < prices[1] && prices[1] < prices[2]);
  assert.equal(prices[2], (8192 + 200 + 10) / 1e6);
});

const refusal = { error: { message: "Audio duration up to 2 seconds" } };
test("two SDK avatars sharing a model keep separate budgets through an unbilled duration correction", async () => {
  const cats = catalog({ per_second: 0.025 });
  const g = portrait(3);
  g.nodes.push(node("short", "trim", { length: 1 }), node("other", "lipsync", { model, prompt: "Speak" }));
  g.links.push(wire("voice", "short", "audio"), wire("short", "other", "audio"), wire("face", "other", "image"));
  const p = priceGraph(g, cats);
  const sent = { count: 0 }, avatars = [], others = [];
  const fetch = guardPricedRequests(async (url, init) => {
    const path = new URL(url).pathname;
    if (path === "/api/video/status") return Response.json({ status: "COMPLETED", output: { url: "https://fixture.invalid/movie.mp4" } });
    if (path === "/api/v1/audio/speech") return Response.json({ url: wav(4), cost: 0.005 });
    assert.equal(path, "/api/generate-video");
    if (currentProviderStep() === "other") {
      others.push(JSON.parse(init.body));
      return Response.json({ runId: "other", cost: 0.025 });
    }
    assert.equal(currentProviderStep(), "avatar");
    avatars.push(JSON.parse(init.body));
    return avatars.length === 1 ? Response.json(refusal, { status: 400 }) : Response.json({ runId: "movie", cost: 0.05 });
  }, p.requestLimits, { sent });
  const wf = Workflow.fromJSON(p.boundGraph, { apiKey: "test", catalog: cats, fetch, pollIntervals: { video: 0 } });
  const result = await guardCostReports(wf).run({});
  assert.equal(result.costUsd, 0.08);
  assert.equal(avatars.length, 2);
  assert.equal(others.length, 1);
  assert.equal(others[0].audioDataUrl, wav(1));
  assert.equal(sent.count, 3); // one paid speech and two paid avatars
  await assert.rejects(submit(fetch, avatars[1]), { code: "REQUEST_EXCEEDS_QUOTE" });
});

test("a retry must be strictly shorter, within the stated cap and identical apart from its measured voice", async () => {
  const p = priceGraph(portrait(3), catalog({ per_second: 0.025 }));
  for (const status of [400, 413, 415, 422]) {
    const fetch = guardPricedRequests(async () => Response.json({ ...refusal, cost: 0 }, { status }), p.requestLimits);
    const post = (seconds, prompt = "one") => submit(fetch, { prompt, audioDataUrl: wav(seconds) });
    await post(3);
    await assert.rejects(post(3), { code: "REQUEST_EXCEEDS_QUOTE" });
    await assert.rejects(post(2.5), { code: "REQUEST_EXCEEDS_QUOTE" });
    await assert.rejects(post(2, "other"), { code: "REQUEST_EXCEEDS_QUOTE" });
    await post(2);
    await assert.rejects(post(1), { code: "REQUEST_EXCEEDS_QUOTE" });
  }
});

test("a job id, charge, ambiguous error, payment or redirect prevents an avatar retry", async () => {
  const p = priceGraph(portrait(3), catalog({ per_second: 0.025 }));
  for (const [extra, status = 400, headers = {}, first] of [
    [{ runId: "job" }], [{ run_id: "job" }], [{ id: "job" }], [{ paymentId: "x" }],
    [{ cost: 0.01 }], [{ cost: -1 }], [{ metadata: { cost: 0.01 } }], [{ x_nanogpt_pricing: { costUsd: 0.01 } }],
    [{}, 413, { "x-cost": "0.01" }], [{}, 422, { "x-nanogpt-pricing": "malformed" }],
    [{ error: "Unsupported resolution" }], [{}, 500], [{}, 400, {}, 402], [{}, 400, {}, 307],
  ]) {
    let calls = 0;
    const fetch = guardPricedRequests(async () => {
      if (++calls === 1 && first) return new Response(null, { status: first });
      return Response.json({ ...refusal, ...extra }, { status, headers });
    }, p.requestLimits);
    const voice = { audioDataUrl: wav(3) };
    if (first) await submit(fetch, voice);
    await submit(fetch, voice, first === 402 ? { "x-x402-payment-id": "payment" } : {});
    await assert.rejects(submit(fetch, { audioDataUrl: wav(1) }), { code: "REQUEST_EXCEEDS_QUOTE" });
    assert.equal(calls, first ? 2 : 1);
  }
});
