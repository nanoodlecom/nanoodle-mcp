// Only the stand-in provider produces the input files. Graphs never carry
// local paths, URLs, base64, or upload nodes.
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { startMockServer } from "./fixtures/sdk/mock-server.mjs";

const sdk = import.meta.resolve("nanoodle");
const { encodePngRgba } = await import(new URL("./image-ops.mjs", sdk));
const { emptyWav } = await import(new URL("./audio-ops.mjs", sdk));
const model = type => "fixture/" + type;
const row = (type, pricing, capabilities = {}) => ({ id: model(type), capabilities, pricing: { currency: "USD", ...pricing } });
const catalogs = {
  image: [row("image", { per_image: { "1024x1024": 0.01 } })],
  audio: [row("tts", { per_thousand_chars: 1 })],
  video: [row("lipsync", { per_second: 0.01 }, { audio_input: true, image_to_video: true })],
  "3d": [row("model3d", { per_run: 0.02 })],
};

function clip() {
  // Thirty frames, half red and half blue, with a non-silent audio track.
  return execFileSync("ffmpeg", [
    "-v", "error", "-f", "lavfi", "-i", "color=red:s=64x48:r=30:d=0.5[a];color=blue:s=64x48:r=30:d=0.5[b];[a][b]concat",
    "-f", "lavfi", "-i", "sine=frequency=400:sample_rate=48000:d=1", "-c:a", "aac", "-c:v", "libx264",
    "-threads", "1", "-r", "30", "-pix_fmt", "yuv420p", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "-",
  ], { timeout: 15000 });
}

const data = (mime, bytes) => "data:" + mime + ";base64," + Buffer.from(bytes).toString("base64");
export async function mediaProvider(t, withVideo) {
  const provider = await startMockServer();
  t.after(() => provider.close());
  for (const [kind, entries] of Object.entries(catalogs)) {
    provider.script("GET /api/v1/" + kind + "-models", { json: { data: entries } });
  }
  const png = async color => Buffer.from(await encodePngRgba(32, 32, Buffer.alloc(32 * 32 * 4, Buffer.from(color)))).toString("base64");
  const red = await png([255, 0, 0, 255]), blue = await png([0, 0, 255, 255]);
  const bands = Buffer.alloc(32 * 32 * 4, 255);
  bands.fill(Buffer.from([255, 0, 0, 255]), bands.length / 2);
  const striped = Buffer.from(await encodePngRgba(32, 32, bands)).toString("base64");
  provider.script("POST /v1/images/generations", ({ json }) => ({
    json: { data: [{ b64_json: json.prompt === "blue" ? blue : json.prompt === "bands" ? striped : red }], cost: 0.001 },
  }));
  const wav = emptyWav(16000, 1, 8000);
  wav.samples.fill(8000);
  provider.script("POST /api/v1/audio/speech", { json: { url: data("audio/wav", wav.bytes), cost: 0.001 } });
  const movie = withVideo ? data("video/mp4", clip()) : null;
  const triangle = await readFile(new URL("./fixtures/triangle.gltf", import.meta.url));
  provider.script("POST /api/generate-video", ({ json }) => ({ json: { runId: json.model, cost: 0.001 } }));
  provider.script("GET /api/video/status", ({ query }) => ({
    json: { status: "COMPLETED", output: query.requestId === model("model3d")
      ? { kind: "3d", model_url: data("model/gltf+json", triangle) }
      : { url: movie } },
  }));
  return provider;
}

const node = (id, type, fields = {}) => ({ id, type, name: id, fields });
const generated = (type, prompt, id = type) => node(id, type, { model: model(type), prompt, ...(type === "image" && { size: "1024x1024" }) });
const link = (from, port, to, input = port) => ({ from: { node: from, port }, to: { node: to, port: input } });
const graph = (nodes, links) => ({ v: 1, nodes, links });
const image = generated("image", "red");
const speech = generated("tts", "a short line of speech");

export const pictures = graph([
  generated("image", "bands"), node("small", "resize", { width: 16 }), node("mask", "mask", { from: "brightness" }),
  node("pair", "composite", { layout: "row", gap: 4, background: "dark" }),
  node("code", "qr", { text: "nanoodle.com", look: "plain" }),
], [
  link("image", "image", "small"), link("small", "image", "mask"),
  link("small", "image", "pair"), link("mask", "image", "pair", "image2"),
]);

export const sound = graph([
  speech, node("cut", "trim", { length: 0.5 }), node("mix", "mixaudio", { start2: "0.75" }),
], [link("tts", "audio", "cut"), link("cut", "audio", "mix"), link("cut", "audio", "mix", "audio2")]);

export const video = graph([
  image, speech, node("line", "trim", { length: 1 }), generated("lipsync", "speak", "clip"),
  node("first", "trimvideo", { length: 0.5 }), node("last", "trimvideo", { start: 0.5, length: 0.5 }),
  node("joint", "combine"), node("fade", "transitionvideo", { duration: 0.2 }),
  node("inset", "overlayvideo", { place: "bottom right", scale: 50 }),
  node("still", "vframes"), node("voice", "extractaudio", { length: 0.5 }), node("dub", "soundtrack"),
], [
  link("tts", "audio", "line"), link("line", "audio", "clip"), link("image", "image", "clip"),
  link("clip", "video", "first"), link("clip", "video", "last"),
  link("first", "video", "joint", "vid1"), link("last", "video", "joint", "vid2"),
  link("first", "video", "fade"), link("last", "video", "fade", "video2"),
  link("first", "video", "inset"), link("last", "video", "inset", "top"),
  link("last", "video", "still"), link("clip", "video", "voice"),
  link("voice", "audio", "dub"), link("first", "video", "dub"),
]);

export const depth = graph([
  generated("image", "bands"), node("shift", "depthshift", { frames: 6, fps: 12, shiftX: 0, shiftY: 12 }),
], [link("image", "image", "shift"), link("image", "image", "shift", "depth")]);

export const animation = graph([
  image, generated("image", "blue", "end"),
  node("move", "animate2d", { aspect: "1:1", duration: 1, path: "orbit", size: 24, travel: 25, backdrop: "solid", color: "#000000" }),
  node("ink", "transitionimage", { effect: "inktransition", duration: 1, playback: "once" }),
  node("sky", "particles", { effect: "stars", duration: 1 }),
], [link("image", "image", "move"), link("image", "image", "ink"), link("end", "image", "ink", "image2")]);

export const letters = graph([
  node("word", "lettering", { text: "I" }),
  node("title", "vlettering", { text: "I", duration: 0.4, aspect: "1:1", start: "there", ending: "stay" }),
], []);

export const mesh = render => graph([
  generated("model3d", "a triangle"),
  node("slices", "slice-3d", { resolution: 16, slices: 8, palette: 0, outline: false }),
  node("sprite", "sprite-stack-render", { scale: 1 }),
  ...(render ? [node("view", "render3d", { width: 160, height: 120, azimuth: 0, elevation: 0 })] : []),
], [
  link("model3d", "model", "slices"), link("slices", "sheet", "sprite"),
  ...(render ? [link("model3d", "model", "view")] : []),
]);
