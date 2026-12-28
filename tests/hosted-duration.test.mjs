import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { priceGraph } from "../src/custom-workflow.mjs";
import { checkedMediaSeconds, durationBound, mediaSeconds, sourceSecondsCap } from "../src/hosted-duration.mjs";

const sdk = import.meta.resolve("nanoodle");
const { emptyWav } = await import(new URL("./audio-ops.mjs", sdk));
const { MP4CAT } = await import(new URL("./mp4cat.mjs", sdk));
const { findProgram } = await import(new URL("./ffmpeg.mjs", sdk));
const clip = await readFile(new URL("./fixtures/sdk/clipA.mp4", import.meta.url));
const tone = await readFile(new URL("./fixtures/sdk/nn-tone.wav", import.meta.url));
const wav = frames => Buffer.from(emptyWav(frames, 1, 8000).bytes);
const inline = (bytes, mime = "audio/wav") => "data:" + mime + ";base64," + bytes.toString("base64");
const node = (id, type, fields = {}) => ({ id, type, fields });
const wire = (from, to, port, input = port) => ({ from: { node: from.id, port }, to: { node: to.id, port: input } });
const price = (source, port, fields, nodes = [], links = []) => {
  const dest = node("dest", port === "audio" ? "transcribe" : "vedit", fields);
  return durationBound({ nodes: [source, dest, ...nodes], links: [...links, wire(source, dest, port)] }, dest, port);
};

test("quote and submission measure the actual PCM samples even one sample over a second", async () => {
  for (const [bytes, seconds] of [[tone, 1], [wav(7999), 7999 / 8000], [wav(8001), 8001 / 8000]]) {
    const audio = inline(bytes);
    assert.equal(mediaSeconds(audio, "audio"), seconds);
    assert.equal(price(node("a", "aupload", { audio, duration: 99 }), "audio"), Math.ceil(seconds));
    assert.equal(await checkedMediaSeconds(audio, "audio"), seconds);
    const padded = Buffer.concat([Buffer.alloc(3), bytes, Buffer.alloc(3)]);
    assert.equal(await checkedMediaSeconds(new Uint8Array(padded.buffer, padded.byteOffset + 3, bytes.length), "audio"), seconds);
    assert.equal(await checkedMediaSeconds(bytes, "video"), null);
  }
});

test("the caller's replacement file changes both the charge ceiling and the dispatch limit", () => {
  const source = { ...node("u", "aupload", { audio: inline(tone) }), name: "Recording" };
  const model = "fixture/speech", text = node("t", "transcribe", { model });
  const graph = { v: 1, nodes: [source, text], links: [wire(source, text, "audio")] };
  const audio = [{ id: model, capabilities: { speech_to_text: true }, pricing: { currency: "USD", per_second: 0.01 } }];
  for (const [inputs, seconds] of [[{}, 1], [{ Recording: inline(wav(8001)) }, 2], [{ Recording: "" }, 1]]) {
    const quote = priceGraph(graph, { audio }, { inputs });
    assert.deepEqual(quote.unpriced, []);
    assert.equal(quote.items[0].usd, 0.01 * seconds);
    assert.equal(quote.requestLimits[0].media[0].seconds, seconds);
  }
  assert.equal(source.fields.audio, inline(tone));
});

test("a malformed, truncated or ambiguous recording has no duration proof", async () => {
  const forgedRate = wav(16000), shortData = wav(16000), twoTracks = Buffer.concat([wav(8000), wav(8000).subarray(36)]);
  forgedRate.writeUInt32LE(999999, 28);
  shortData.writeUInt32LE(16000, 40);
  twoTracks.writeUInt32LE(twoTracks.length - 8, 4);
  for (const value of [null, 1, {}, "https://example.invalid/song.wav", "file:///sample.wav", "/recording.wav",
    "data:audio/wav;base64,not a file", inline(tone, "audio/mpeg"), inline(tone, "video/mp4"), inline(clip, "audio/wav"),
    Buffer.from("#EXTM3U\n"), forgedRate, shortData, twoTracks, tone.subarray(0, 45), wav(0)]) {
    assert.equal(mediaSeconds(value, "audio"), null);
    assert.equal(await checkedMediaSeconds(value, "audio"), null);
  }
  assert.equal(await checkedMediaSeconds(tone, "audio", AbortSignal.abort()), null);
});

test("only fixed positive whole-second caps bound an unknown input", () => {
  const speech = node("s", "tts", { duration: 0.1, prompt: "A short sentence." });
  const remote = node("u", "aupload", { url: "https://example.invalid/song.wav", duration: 2 });
  for (const source of [speech, remote]) {
    assert.equal(price(source, "audio"), null);
    assert.equal(price(source, "audio", { maxSourceSeconds: "12" }), 12);
  }
  assert.equal(sourceSecondsCap(speech), null);
  for (const maxSourceSeconds of [0, -1, Infinity, 0.5, true, [], {}, "1.0", "1s", "1e2", " ", "9".repeat(300)]) {
    const fields = { maxSourceSeconds };
    assert.ok(Number.isNaN(sourceSecondsCap({ fields })));
    assert.equal(price(node("m", "music", { duration: 2 }), "audio", fields), null);
  }
  const dest = node("d", "transcribe", { maxSourceSeconds: 7 });
  const text = node("t", "text", { text: "100" });
  assert.equal(durationBound({ nodes: [speech, dest], links: [] }, dest, "audio"), null);
  assert.equal(durationBound({ nodes: [speech, dest, text], links: [
    wire(speech, dest, "audio"), wire(text, dest, "text", "maxSourceSeconds"),
  ] }, dest, "audio"), null);
});

test("alternative branches require the longest bound and a single unknown branch needs an explicit cap", () => {
  const a = node("a", "music", { duration: 2 }), b = node("b", "music", { duration: "4.2" });
  const dest = node("d", "transcribe"), unknown = node("speech", "tts");
  const graph = { nodes: [a, b, dest, unknown], links: [wire(a, dest, "audio"), wire(b, dest, "audio")] };
  assert.equal(durationBound(graph, dest, "audio"), 5);
  graph.links.push(wire(unknown, dest, "audio"));
  assert.equal(durationBound(graph, dest, "audio"), null);
  dest.fields.maxSourceSeconds = 10;
  assert.equal(durationBound(graph, dest, "audio"), 10);
});

test("cuts, mixes, joins and repeated inputs compose before rounding to billable seconds", () => {
  const src = node("s", "tts"), trim = node("t", "trim", { length: "1.2" });
  const mix = node("m", "mixaudio", { mode: "sequence", start2: 4 });
  const parts = [wire(src, trim, "audio"), wire(trim, mix, "audio"), wire(trim, mix, "audio", "audio2")];
  assert.equal(price(mix, "audio", {}, [src, trim], parts), 3);
  mix.fields.mode = "together";
  assert.equal(price(mix, "audio", {}, [src, trim], parts), 6);
  const unknown = node("u", "llm");
  assert.equal(price(trim, "audio", {}, [src, unknown], [parts[0], wire(unknown, trim, "text", "length")]), null);

  const generated = node("g", "ivideo", { duration: 8 }), cut = node("cut", "trimvideo", { start: 6 });
  const join = node("j", "combine"), extract = node("e", "extractaudio", { start: 0.5, length: 6 });
  const clips = [wire(generated, cut, "video"), wire(cut, join, "video", "vid1"), wire(cut, join, "video", "clip2")];
  assert.equal(price(join, "video", {}, [generated, cut], clips), 4);
  assert.equal(price(extract, "audio", {}, [generated, cut, join], [...clips, wire(join, extract, "video")]), 4);
  assert.equal(price(join, "video", {}, [], [wire(join, join, "video", "vid1")]), null);
  const fade = node("f", "transitionvideo", { duration: 1 });
  const halves = [wire(cut, fade, "video"), wire(cut, fade, "video", "video2")];
  assert.equal(price(fade, "video", {}, [generated, cut], [clips[0], ...halves]), 3);
  assert.equal(price(fade, "video", {}, [generated, cut, unknown], [
    clips[0], ...halves, wire(unknown, fade, "text", "duration"),
  ]), 4);
});

test("a Director's plan may extend a transition beyond the saved duration", () => {
  const movie = node("t", "transitionimage", { effect: "inktransition", duration: 1, plan: '{"duration":4}' });
  const director = node("d", "motiondirector");
  assert.equal(price(movie, "video"), 4);
  assert.equal(price(movie, "video", {}, [director], [wire(director, movie, "text", "plan")]), 30);
  assert.equal(price(node("p", "particles"), "video"), 5);
  assert.equal(price(node("a", "animate2d", { duration: 2.5 }), "video"), 3);
  assert.equal(price(node("s", "depthshift", { frames: 61, fps: 30 }), "video"), 3);
  assert.equal(price(node("r", "render3d", { mode: "video", duration: 2 }), "video"), 2);
});

test("the MP4 quote reads inline content without spawning a decoder", () => {
  const video = inline(clip, "video/mp4");
  assert.equal(price(node("v", "vupload", { video }), "video"), 1);
  assert.equal(mediaSeconds(video, "video"), 1);
  assert.equal(mediaSeconds(inline(clip, "audio/mp4"), "audio"), null);
});

test("packet timing verifies the exact audio and video tracks before sending",
  { skip: !(await findProgram("ffprobe")) && "ffprobe unavailable" }, async () => {
    assert.equal(await checkedMediaSeconds(inline(clip, "video/mp4"), "video"), 1);
    const twice = MP4CAT.concatMp4([clip, clip]);
    assert.equal(Math.ceil(mediaSeconds(twice, "video")), 2);
    const length = await checkedMediaSeconds(twice, "video");
    assert.ok(length > 1.99 && length <= 2);
    assert.equal(await checkedMediaSeconds(clip, "audio"), null);
    assert.equal(await checkedMediaSeconds(clip.subarray(0, 128), "video"), null);
    assert.equal(await checkedMediaSeconds(clip, "video", AbortSignal.abort()), null);
  });
