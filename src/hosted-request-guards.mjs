// Validate the exact NanoClient envelope at dispatch. Pricing decides what
// may be sent. Media supplied by URL is looked up in this run's own staging
// registry, never downloaded again here.
import { isDeepStrictEqual } from "node:util";
import { checkedMediaSeconds } from "./hosted-duration.mjs";
import { qwenUploadFits } from "./hosted-audio-price.mjs";
import { hostedUrl } from "./hosted-https.mjs";

const { REF_KEYS } = await import(new URL("./video-reference.mjs", import.meta.resolve("nanoodle")));
// Only a Video edit quote covers a source clip. An ordinary generation
// or portrait quote never includes the cost of reference videos.
const VIDEO_INPUTS = ["videoUrl", "videoDataUrl", "video", "video_url", "videos", "video_urls", ...REF_KEYS.refvideo];

const ROUTES = {
  vision: "chat", inpaint: "image", model3d: "video", transcribe: "transcribe", cleanvoice: "audio",
  splitsong: "audio", remix: "audio", videosound: "audio", vedit: "video",
};
const owns = (object, key) => Object.hasOwn(object, key);
const record = v => v != null && typeof v === "object" && !Array.isArray(v);
const only = (body, fields) => record(body) && Object.keys(body).every(key => fields.has(key));
const text = v => typeof v === "string" && !!v.trim();
const link = v => {
  if (!text(v) || !/^https:\/\//i.test(v)) return false;
  try {
    const u = new URL(v);
    // A provider-generated file can have a signed path and query. Its
    // origin still has to be eligible for public HTTPS.
    hostedUrl(u.origin);
    return !u.username && !u.password;
  } catch { return false; }
};
const picture = v => text(v) && (/^data:image\/[\w.+-]+;base64,.+/i.test(v) || link(v));

// A 307 can redirect a submit to another path. Only the SDK's actual
// polling envelopes may travel there without using a submit allowance.
const JOB_FIELDS = new Set(["runId", "cost", "paymentSource", "isApiRequest", "fileName", "fileSize", "chargedDuration", "diarize"]);
export function unbilledPost(path, raw) {
  if (/\/api\/(?:x402\/complete\/[^/]+|check-balance)$/.test(path)) return raw === "{}";
  if (!path.endsWith("/api/transcribe/status") || typeof raw !== "string") return false;
  try {
    const job = JSON.parse(raw);
    return only(job, JOB_FIELDS) && !!job.runId;
  } catch { return false; }
}

// Inputs plus the mesh export settings written by the SDK for downstream readers.
const SINGLE_3D = new Set(["model", "prompt", "imageDataUrl", "model_url", "input_mode",
  "format", "output_format", "geometry_file_format", "target_formats"]);
function model3dFits(limit, body) {
  const plan = limit.views;
  if ((owns(body, "imageDataUrl") && !text(body.imageDataUrl)) ||
      (owns(body, "model_url") && !text(body.model_url)) ||
      (owns(body, "prompt") && typeof body.prompt !== "string")) return false;
  // A single-view limit on this same model must not cover a multi-view job.
  if (!plan) {
    if (limit.t3Options) return ordinaryFits("video", body); // t3Matches checks its full set of options.
    const image = owns(body, "imageDataUrl");
    return only(body, SINGLE_3D) && (!image || picture(body.imageDataUrl)) &&
      (!limit.input || (image ? "image" : "text") === limit.input);
  }
  const { key, sides, front, mesh, prompt } = plan;
  const fields = new Set(["model", key]);
  if (prompt) fields.add("prompt");
  if (front) fields.add("imageDataUrl");
  if (mesh) fields.add("model_url");
  const views = body[key];
  if (!only(body, fields) || (owns(body, "prompt") && !text(body.prompt)) || (front && !picture(body.imageDataUrl)) ||
      !Array.isArray(views) || views.length !== sides.length) return false;
  if (mesh && !(link(body.model_url) || (text(body.model_url) &&
      /^data:(?:application\/octet-stream|model\/gltf-binary);base64,.+/i.test(body.model_url)))) return false;
  return views.every((v, i) => sides[i] === null ? picture(v)
    : only(v, new Set(["view", "image_url"])) && v.view === sides[i] && picture(v.image_url));
}

const VISION = new Set(["model", "messages", "max_tokens", "temperature", "stream", "stream_options"]);
function visionFits(l, body) {
  if (l.measure !== "tokens" || !Number.isSafeInteger(l.limit) || l.limit <= 0 || l.images !== 1 ||
      !only(body, VISION) || !Array.isArray(body.messages) || body.messages.length !== 1) return false;
  const [message] = body.messages;
  if (message?.role !== "user" || !Array.isArray(message.content) || message.content.length !== 2) return false;
  const [question, image] = message.content;
  return question?.type === "text" && text(question.text) && image?.type === "image_url" && picture(image.image_url?.url);
}

const INPAINT = new Set(["model", "n", "response_format", "prompt", "size", "imageDataUrl",
  "negative_prompt", "num_inference_steps", "guidance_scale", "enable_prompt_expansion", "aspect_ratio", "seed"]);
function inpaintFits(l, body) {
  const { maskField } = l;
  if (l.measure !== "images" || !Number.isSafeInteger(l.limit) || l.limit <= 0 || body.n !== l.limit ||
      !["maskDataUrl", "mask_url"].includes(maskField) || !picture(body.imageDataUrl) || !picture(body[maskField]) ||
      !text(body.prompt) || !text(body.size) || body.response_format !== "b64_json" ||
      !(l.sizes ?? [l.size]).includes(body.size)) return false;
  const fields = new Set([...INPAINT, maskField]);
  if (body.model === "bria/fibo-2") {
    if (body.fibo2_mode !== "edit" || body.fibo2_masked_edit !== true) return false;
    fields.add("fibo2_mode");
    fields.add("fibo2_masked_edit");
  }
  return only(body, fields);
}

// NanoClient.soundForm serializes booleans as strings and repeats a parameter
// ending in [] for each member of an array. Only "file" can carry a Blob.
// Copy the entries before awaiting the byte check so a mutable FormData can
// never change what leaves after its contents have been checked.
export function transcriptionForm(form) {
  const copy = new FormData();
  const body = Object.create(null);
  for (const [name, value] of form) {
    if (name === "timestamp_granularities[]") {
      if (typeof value !== "string") return null;
      (body.timestamp_granularities ??= []).push(value);
    } else {
      if (owns(body, name) || name === "timestamp_granularities") return null;
      if (name === "file") {
        if (!(value instanceof Blob) || !value.size) return null;
        body.file = value;
      } else if (name === "diarize" && (value === "true" || value === "false")) {
        body.diarize = value === "true";
      } else {
        if (typeof value !== "string") return null;
        body[name] = value;
      }
    }
    copy.append(name, value);
  }
  if (!body.file) return null;
  // For the SDK's x402 replay the same immutable File and fields must recur.
  return { copy, body, file: body.file, fields: JSON.stringify({ ...body, file: undefined }) };
}

function mediaValue(body, rule, fields, resolveMedia) {
  const keys = Array.isArray(rule.key) ? rule.key : [rule.key];
  const present = keys.filter(key => owns(body, key));
  if (present.length !== 1) return null;
  const [key] = present, value = body[key];
  fields.add(key);
  const form = value instanceof Blob ? "file" : link(value) ? "url" : "inline";
  if (!rule.forms.includes(form) || (key === "videoUrl" && form !== "url") ||
      (key === "videoDataUrl" && form !== "inline")) return null;
  if (form === "file") return value;
  const inline = source => {
    const data = typeof source === "string" && /^data:(audio|video)\/[\w.+-]+;base64,[a-z0-9+/]+={0,2}$/i.exec(source);
    return data && data[1].toLowerCase() === rule.kind ? source : null;
  };
  if (form === "url") {
    const staged = resolveMedia?.(value);
    if (staged != null) return inline(staged);
    return rule.providerUrl === true && rule.seconds === null ? value : null;
  }
  return inline(value);
}

async function sourceFits(l, body, { resolveMedia, signal }, measurements) {
  if (!Array.isArray(l.media) || !l.media.length) return false;
  const fields = new Set(["model"]);
  for (const [key, value] of Object.entries(l.expected ?? {})) {
    if (!owns(body, key) || !isDeepStrictEqual(body[key], value)) return false;
    fields.add(key);
  }
  for (const [key, max] of Object.entries(l.dynamic ?? {})) {
    if (typeof body[key] !== "string" || (max !== null && !(body[key].length <= max))) return false;
    fields.add(key);
  }
  if (l.measure === "duration") fields.add("duration");
  const sources = l.media.map(rule => mediaValue(body, rule, fields, resolveMedia));
  if (!only(body, fields) || sources.includes(null)) return false;
  for (const [index, source] of sources.entries()) {
    const { kind, seconds, qwen, maxInputSeconds } = l.media[index];
    // A maximum price can still require a bounded input. Check inline and
    // staged bytes, leaving an unmeasurable provider link at the full hold.
    const bound = maxInputSeconds != null && !link(source) ? Math.min(seconds ?? Infinity, maxInputSeconds) : seconds;
    if (bound === null) continue; // flat fee or a priced provider maximum
    if (!(Number.isFinite(bound) && bound > 0)) return false;
    // A single dispatch may fit several quotes. Probe each file only once.
    const cached = measurements.get(source);
    if (!cached || cached.kind !== kind) {
      const value = source instanceof Blob ? new Uint8Array(await source.arrayBuffer()) : source;
      const actual = await checkedMediaSeconds(value, kind, signal);
      measurements.set(source, { kind, actual, value });
    }
    const { actual, value } = measurements.get(source);
    if (!(actual > 0 && actual <= bound)) return false;
    if (qwen && !qwenUploadFits(source, value, actual, qwen)) return false;
  }
  return true;
}

// A failed or oversized request must not spend the allowance for a different
// operation on the same model. This also protects standalone guard callers
// that don't run under the SDK's per-step tracking.
function ordinaryFits(endpoint, body) {
  if (endpoint === "transcribe") return false;
  if (endpoint === "image") return !owns(body, "maskDataUrl") && !owns(body, "mask_url");
  if (endpoint === "video") return !VIDEO_INPUTS.some(k => owns(body, k));
  if (endpoint === "audio") return !["audio", "audio_url", "video_url", "file", "file_url"].some(k => owns(body, k));
  return true;
}

/** Filter a snapshot. The caller still removes its one slot atomically from
 * the live set after any asynchronous file check has finished. */
export async function fittingRequests(candidates, body, options) {
  const matches = new Set(), measurements = new Map();
  for (const l of candidates) {
    if (options.type && (owns(ROUTES, options.type) || owns(ROUTES, l.type)) && l.type !== options.type) continue;
    if (!owns(ROUTES, l.type)) {
      if (ordinaryFits(l.endpoint, body)) matches.add(l);
      continue;
    }
    if (l.endpoint !== ROUTES[l.type]) continue;
    if (l.type === "model3d") {
      if (model3dFits(l, body)) matches.add(l);
    } else if (l.type === "vision") {
      if (visionFits(l, body)) matches.add(l);
    } else if (l.type === "inpaint") {
      if (inpaintFits(l, body)) matches.add(l);
    } else if (await sourceFits(l, body, options, measurements)) {
      matches.add(l);
    }
  }
  return matches;
}
