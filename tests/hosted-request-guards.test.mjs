// Actual NanoClient envelopes, scripted replies. The transport records only
// requests that passed the live price guard. No server, provider or wallet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Workflow } from "nanoodle";
import { guardPricedRequests, priceGraph } from "../src/custom-workflow.mjs";
import { createHostedStaging } from "../src/hosted-staging.mjs";
import { currentProviderStep, guardCostReports } from "../src/provider-costs.mjs";

const sdk = name => import(new URL("./" + name + ".mjs", import.meta.resolve("nanoodle")));
const { NanoClient } = await sdk("client");
const { emptyWav } = await sdk("audio-ops");
const { encodePngRgba } = await sdk("image-ops");
const { findProgram } = await sdk("ffmpeg");
const base = "https://fixture.invalid";
const paths = {
  chat: "/api/v1/chat/completions", image: "/v1/images/generations", audio: "/api/v1/audio/speech",
  transcribe: "/api/v1/audio/transcriptions", video: "/api/generate-video",
};
const data = (mime, bytes) => "data:" + mime + ";base64," + Buffer.from(bytes).toString("base64");
const picture = data("image/png", await encodePngRgba(16, 16, Buffer.alloc(16 * 16 * 4, 127)));
const sound = seconds => emptyWav(8000 * seconds, 1, 8000).bytes;
const wav = seconds => data("audio/wav", sound(seconds));
const clip = data("video/mp4", await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url)));
const staged = "https://staging.invalid/this-run";
const replay = { "x-x402-payment-id": "test" };
const reject = promise => assert.rejects(promise, { code: "REQUEST_EXCEEDS_QUOTE" });
const allowance = (type, endpoint, settings) => ({
  model: "fixture/" + type, type, nodeId: type, endpoint, measure: null, limit: 0, ...settings,
});

function guard(limits, { media, respond } = {}) {
  const requests = [], sent = { count: 0 };
  const fetch = guardPricedRequests(async (url, init) => {
    requests.push({ url, nodeId: currentProviderStep(), body: init.body instanceof FormData ? init.body : JSON.parse(init.body) });
    return respond?.(requests.length) ?? Response.json({ text: "ok", cost: 0.001 });
  }, limits, { sent, resolveMedia: url => url === staged ? media : null });
  const post = (endpoint, body, headers) => fetch(base + paths[endpoint], {
    method: "POST", body: body instanceof FormData ? body : JSON.stringify(body), headers,
  });
  return { fetch, post, requests, sent };
}

const vision = allowance("vision", "chat", { measure: "tokens", limit: 128, images: 1, inputTokens: 4096 });
const question = { role: "user", content: [
  { type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: picture } },
] };

test("Vision inserts the cap only on the quoted single-picture request and its identical replay", async () => {
  const { post, requests } = guard([vision], { respond: n => new Response(null, { status: n === 1 ? 402 : 200 }) });
  const body = { model: vision.model, messages: [question] };
  for (const extra of [
    { model: "another" }, { max_tokens: 129 }, { max_tokens: null }, { n: 2 }, { messages: [] },
    { messages: [{ ...question, role: "system" }] }, { messages: [question, question] },
    { messages: [{ ...question, content: [...question.content, question.content[1]] }] },
  ]) await reject(post("chat", { ...body, ...extra }));
  assert.equal(requests.length, 0);
  await post("chat", body);
  await reject(post("audio", body, replay));
  await reject(post("chat", { ...body, temperature: 1 }, replay));
  await post("chat", body, replay);
  await reject(post("chat", body, replay));
  assert.deepEqual(requests.map(r => r.body.max_tokens), [128, 128]);
});

test("a Split and Compare branch cannot take the smaller Vision allowance of its skipped sibling", async () => {
  const node = (id, type, fields) => ({ id, type, fields });
  const wire = (node, port, to, input) => ({ from: { node, port }, to: { node: to, port: input } });
  const branches = ["no", "yes"];
  const graph = { v: 1, nodes: [
    node("copy", "text", { text: '{"title":"Open day"}' }), node("parts", "split", { names: "title" }),
    node("check", "compare", { op: "contains", value: "open" }), node("picture", "upload", { image: picture }),
    ...branches.map(id => node(id, "vision", { model: vision.model })),
  ], links: [
    wire("copy", "text", "parts", "text"), wire("parts", "title", "check", "text"),
    ...branches.flatMap(id => [wire("check", id, id, "q"), wire("picture", "image", id, "image")]),
  ] };
  const { fetch, requests } = guard(branches.map(nodeId => ({ ...vision, nodeId, limit: nodeId === "yes" ? 128 : 8 })), {
    respond: () => Response.json({ choices: [{ message: { content: "A picture." } }], cost: 0.001 }),
  });
  const wf = Workflow.fromJSON(graph, { apiKey: "fixture", baseUrl: base, fetch,
    catalog: { chat: [{ id: vision.model, capabilities: { vision: true } }] } });
  const run = await guardCostReports(wf).run({});
  assert.equal(run.nodes.no.status, "skipped");
  assert.equal(run.nodes.yes.out.text, "A picture.");
  assert.deepEqual(requests.map(r => [r.nodeId, r.body.max_tokens]), [["yes", 128]]);
});

test("Inpaint pins the source, mask field, count, source-matched sizes and model-specific controls", async () => {
  for (const named of [false, true]) {
    const l = allowance("inpaint", "image", {
      measure: "images", limit: 1, maskField: named ? "mask_url" : "maskDataUrl",
      ...(named ? { model: "bria/fibo-2", size: "auto" } : { sizes: ["1024x768", "1024x1024"] }),
    });
    const { post, requests } = guard([l, { endpoint: "image", measure: "images", limit: 3, model: l.model }]);
    const body = { model: l.model, prompt: "daylight", n: 1, imageDataUrl: picture, [l.maskField]: picture,
      response_format: "b64_json", size: l.size ?? "1024x768", ...(named && { fibo2_masked_edit: true, fibo2_mode: "edit" }) };
    for (const extra of [
      { n: 2 }, { size: "2048x2048" }, { imageDataUrl: [picture, picture] }, { [l.maskField]: "" },
      { [named ? "maskDataUrl" : "mask_url"]: picture }, { fibo2_masked_edit: false }, { unexpected_option: 1 },
    ]) await reject(post("image", { ...body, ...extra }));
    await post("image", body);
    await reject(post("image", body));
    assert.deepEqual(requests.map(r => r.body), [body]);
  }
});

const transcription = allowance("transcribe", "transcribe", {
  expected: { language: "auto", response_format: "verbose_json", diarize: true, timestamp_granularities: ["word", "segment"] },
  media: [{ key: "file", kind: "audio", forms: ["file"], seconds: 1 }],
});
function upload(seconds = 1) {
  const form = new FormData();
  form.append("file", new Blob([sound(seconds)], { type: "audio/wav" }), "audio.wav");
  form.append("model", transcription.model);
  for (const [key, value] of Object.entries(transcription.expected)) {
    if (Array.isArray(value)) for (const item of value) form.append(key + "[]", item);
    else form.append(key, value);
  }
  return form;
}

test("transcription accepts the SDK's multipart File, boolean and array fields exactly once", async () => {
  const { fetch, requests } = guard([transcription]);
  const client = new NanoClient({ apiKey: "fixture", baseUrl: base, fetch });
  const reply = await client.transcription(transcription.model, wav(1), transcription.expected);
  assert.equal(reply.text, "ok");
  assert.equal(requests.length, 1);
  const { body } = requests[0];
  assert.equal(body.get("file").name, "audio.wav");
  assert.equal(body.get("file").size, sound(1).byteLength);
  assert.deepEqual(body.getAll("timestamp_granularities[]"), ["word", "segment"]);
  assert.equal(body.get("diarize"), "true");
});

test("transcription denies excess seconds, duplicate fields, mixed formats and a changed replay", async () => {
  const { post, sent, requests } = guard([transcription], { respond: n => new Response(null, { status: n === 1 ? 402 : 200 }) });
  await reject(post("transcribe", upload(2)));
  await reject(post("transcribe", { model: transcription.model, ...transcription.expected, file_url: staged }));
  for (const edit of [
    f => f.append("model", "other"), f => f.append("file", new Blob([sound(2)])),
    f => f.set("diarize", "false"), f => f.set("file", "data:audio/wav;base64,AAAA"),
    f => f.append("file_url", staged), f => f.delete("language"), f => f.append("timestamp_granularities[]", "word"),
  ]) {
    const form = upload();
    edit(form);
    await reject(post("transcribe", form));
  }
  assert.equal(sent.count, 0);
  const form = upload();
  const pending = post("transcribe", form);
  form.set("language", "other");
  await pending;
  assert.equal(requests[0].body.get("language"), "auto");
  await reject(post("transcribe", form, replay));
  form.set("language", "auto");
  await reject(post("transcribe", upload(), replay));
  await post("transcribe", form, replay);
  assert.equal(requests.length, 2);
});

test("concurrent asynchronous file checks consume one quoted slot just once", async () => {
  const { post, requests } = guard([transcription]);
  const results = await Promise.allSettled([post("transcribe", upload()), post("transcribe", upload())]);
  assert.equal(requests.length, 1);
  assert.equal(results.find(r => r.status === "rejected")?.reason.code, "REQUEST_EXCEEDS_QUOTE");
});

for (const type of ["cleanvoice", "splitsong"]) {
  test(type + " checks the actual staged recording as well as the submitted duration", async () => {
    const cleaning = type === "cleanvoice";
    const l = allowance(type, "audio", {
      expected: { input: "", ...(cleaning && { duration: 60 }) }, ...(!cleaning && { measure: "duration", limit: 1 }),
      media: [{ key: "audio", kind: "audio", seconds: 1, forms: ["url"] }],
    });
    const body = { model: l.model, audio: staged, input: "", duration: cleaning ? 60 : 1 };
    for (const media of [null, wav(2), "data:audio/wav;base64,AAAA"]) {
      const { post, sent } = guard([l], { media });
      await reject(post("audio", body));
      assert.equal(sent.count, 0);
    }
    const { post, requests } = guard([l], { media: wav(1) });
    for (const extra of [{ audio: wav(1) }, { audio: staged + "-other" }, { duration: "1" }, { duration: 0 },
      { duration: 1.5 }, { duration: 2 }, { duration: undefined }, { input: "unexpected" }]) {
      await reject(post("audio", { ...body, ...extra }));
    }
    await post("audio", body);
    await reject(post("audio", body));
    assert.deepEqual(requests.map(r => r.body), [body]);
  });
}

test("a URL-only Remix accepts this run's staged recording and no other run's link", async t => {
  const store = () => {
    const staging = createHostedStaging({ publicBase: base });
    t.after(staging.close);
    return staging;
  };
  const here = store(), other = store();
  const stage = s => s.hostMedia({ type: "remix", port: "audio", value: wav(1) });
  const l = allowance("remix", "audio", {
    dynamic: { input: null }, media: [{ key: "audio_url", kind: "audio", seconds: null, forms: ["url"] }],
  });
  const sent = { count: 0 };
  const fetch = guardPricedRequests(async () => Response.json({}), [l], { sent, resolveMedia: here.resolveMedia });
  const send = url => fetch(base + paths.audio, {
    method: "POST", body: JSON.stringify({ model: l.model, input: "slower", audio_url: url }),
  });
  await reject(send(await stage(other)));
  await reject(send(base + "/unregistered.wav"));
  assert.equal(sent.count, 0);
  await send(await stage(here));
  assert.equal(sent.count, 1);
});

test("Remix cannot send an extra recording, sample, model option or overlong text on a flat quote", async () => {
  const l = allowance("remix", "audio", {
    expected: { num_samples: 1 }, dynamic: { style: 5 }, media: [{ key: "audio", kind: "audio", seconds: null, forms: ["inline"] }],
  });
  const body = { model: l.model, style: "quiet", audio: wav(1), num_samples: 1 };
  const { post, requests } = guard([l, { model: l.model, endpoint: "audio", measure: null, limit: 0 }]);
  for (const extra of [{ audio_url: staged }, { num_samples: 2 }, { duration: 60 }, { style: "louder" },
    { style: undefined }, { audio: staged }, { audio: "data:video/mp4;base64,AAAA" }]) {
    await reject(post("audio", { ...body, ...extra }));
  }
  await post("audio", body);
  await reject(post("audio", body));
  assert.equal(requests.length, 1);
});

test("Sound for video holds the caller to the quoted whole seconds and the staged clip", async () => {
  const l = allowance("videosound", "audio", { measure: "duration", limit: 1, dynamic: { input: null },
    media: [{ key: "video_url", kind: "video", seconds: null, forms: ["url"] }] });
  const { post, requests } = guard([l], { media: clip });
  const body = { model: l.model, video_url: staged, input: "rain", duration: 1 };
  for (const extra of [{ duration: 2 }, { duration: 0.5 }, { duration: "1" }, { video_url: clip },
    { video_url: staged + "?other" }, { input: [] }]) await reject(post("audio", { ...body, ...extra }));
  await post("audio", body);
  assert.deepEqual(requests.map(r => r.body), [body]);
});

test("an ordinary video quote cannot pay for a source or a list of billable reference clips", async () => {
  const model = "kling-4.0";
  const row = {
    id: model, capabilities: { text_to_video: true, video_to_video: true },
    architecture: { input_modalities: ["text", "image", "video", "audio"] },
    pricing: { currency: "USD", per_second_by_resolution: { "1080p": 0.2585 },
      video_input_per_counted_second_by_resolution: { "1080p": 0.1551 }, minimum: 0.5181 },
    supported_parameters: { parameters: {
      duration: { type: "number", default: 5 }, resolution: { type: "select", default: "1080p", options: [{ value: "1080p" }] },
      reference_videos: { type: "list" },
    } },
  };
  const fields = { model, prompt: "Soft rain", duration: "5", resolution: "1080p" };
  const p = priceGraph({ nodes: [{ id: "film", type: "tvideo", fields }], links: [] }, { video: [row] });
  assert.equal(p.estimatedCostUsd, 5 * 0.2585);
  const { post, requests } = guard(p.requestLimits);
  for (const extra of [{ videoUrl: staged }, { videoDataUrl: clip }, { video: staged }, { videos: [staged] },
    { video_url: staged }, { video_urls: [staged] }, { reference_videos: [staged] },
    { reference_video_urls: [staged] }, { referenceVideos: [staged] }]) {
    await reject(post("video", { ...fields, ...extra }));
  }
  await post("video", fields);
  assert.deepEqual(requests.map(r => r.body), [fields]);
});

test("Video edit accepts one measured clip and the exact priced output settings", async t => {
  if (!await findProgram("ffprobe")) return t.skip("requires ffprobe");
  const source = { key: ["videoUrl", "videoDataUrl"], kind: "video", seconds: 1, forms: ["inline", "url"] };
  const l = allowance("vedit", "video", {
    expected: { resolution: "720p", duration: "4" }, dynamic: { prompt: null }, media: [source],
  });
  const body = { model: l.model, prompt: "sunrise", ...l.expected, videoDataUrl: clip };
  const { post, requests } = guard([l], { media: clip });
  for (const extra of [{ resolution: "1080p" }, { duration: "5" }, { videoUrl: staged }, { videoDataUrl: wav(1) },
    { videoDataUrl: staged }, { videoDataUrl: undefined, videoUrl: "https://other.invalid/clip" }]) {
    await reject(post("video", { ...body, ...extra }));
  }
  await post("video", body);
  assert.equal(requests.length, 1);
  const remote = { ...body, videoDataUrl: undefined, videoUrl: "https://generated.invalid/clip?expires=1234" };
  const capped = guard([{ ...l, media: [{ ...source, seconds: null, providerUrl: true }] }]);
  await reject(capped.post("video", { ...remote, videoUrl: "https://localhost/clip" }));
  await reject(capped.post("video", { ...remote, videoUrl: "http://generated.invalid/clip" }));
  await capped.post("video", remote);
  await reject(capped.post("video", remote));
});

test("an unpriced redirect target cannot bypass a guard, while job polling remains unbilled", async () => {
  const { fetch, post, sent, requests } = guard([vision], { respond: n => new Response(null, { status: n === 1 ? 307 : 200 }) });
  const body = { model: vision.model, messages: [question] };
  await post("chat", body);
  for (const path of ["/unknown", "/api/transcribe/status", "/api/check-balance", "/api/x402/complete/test"]) {
    await reject(fetch(base + path, { method: "POST", body: JSON.stringify(body) }));
  }
  assert.equal(sent.count, 0);
  await post("chat", body);
  await fetch(base + "/api/transcribe/status", { method: "POST", body: JSON.stringify({ runId: "fixture" }) });
  assert.equal(requests.length, 3);
  assert.equal(sent.count, 1);
});
