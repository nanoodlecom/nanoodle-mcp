/**
 * Video edits bill either the measured source or the requested output.
 * Sound for video bills the whole seconds sent to the audio model.
 * Pin the corresponding request fields and source checks in the quote.
 */
import { NODE_TYPES } from "nanoodle";
import { durationBound, sourceSecondsCap, uploadSeconds } from "./hosted-duration.mjs";

const sdk = name => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const [{ videoSettings }, { VIDEO_SOUND_MODEL, videoSoundSeconds }] =
  await Promise.all(["model-settings", "linked-sound"].map(sdk));
export { VIDEO_SOUND_MODEL };

const object = v => v !== null && typeof v === "object" && !Array.isArray(v);
const set = v => v != null && (typeof v !== "string" || v.trim() !== "");
const hasOptions = v => object(v) ? Object.keys(v).length > 0 : set(v);
const number = v => typeof v === "number" || (typeof v === "string" && v.trim()) ? Number(v) : NaN;
const positive = v => Number.isFinite(number(v)) && number(v) > 0;
const seconds = v => Number.isSafeInteger(number(v)) && number(v) > 0;
const terms = (p, keys) => object(p) && (p.currency == null || p.currency === "USD") &&
  Object.keys(p).every(key => key === "currency" || keys.includes(key));
const table = rates => object(rates) && Object.keys(rates).length > 0 && Object.values(rates).every(positive);
const takesVideo = entry => {
  const inputs = entry.architecture?.input_modalities;
  return inputs == null || (Array.isArray(inputs) && inputs.includes("video"));
};

// Job names identify the billing contract, never the price. Other edits
// may charge for both clips, round to a bucket, or quote only at submit.
const OUTPUT_EDIT = new Set([
  "alibaba/wan-3.0/video-edit", "alibaba/wan-3.0-prime/video-edit",
  "bytedance-seedance-2-0-video-edit", "bytedance-seedance-2-0-fast-video-edit",
]);

function soundModel(entry) {
  const p = entry?.pricing, sp = entry?.supported_parameters;
  return entry?.id === VIDEO_SOUND_MODEL && entry.capabilities?.video_to_audio === true && takesVideo(entry) &&
    terms(p, ["per_second", "minimum"]) && positive(p.per_second) &&
    (p.minimum == null || (Number.isFinite(number(p.minimum)) && number(p.minimum) >= 0)) &&
    (sp?.min_duration == null || number(sp.min_duration) === 1) &&
    (sp?.max_duration == null || number(sp.max_duration) === videoSoundSeconds(Infinity));
}

/** The SDK sends the catalog choices, including their types and defaults. */
function editRate(node, entry) {
  const p = entry?.pricing, params = entry?.supported_parameters?.parameters;
  if (!object(p) || !object(params) || entry.capabilities?.video_to_video !== true || !takesVideo(entry) ||
      (params.task?.enum != null && (!Array.isArray(params.task.enum) || !params.task.enum.includes("edit"))) ||
      params.mode || params.generation_mode || Object.entries(params).some(([k, v]) =>
        v?.required && !["video", "videoUrl", "prompt"].includes(k))) return null;
  const { send, notSent } = videoSettings(node, entry);
  if (notSent.length || Object.keys(send).some(k => !["duration", "resolution", "aspect_ratio"].includes(k))) return null;
  const tier = send.resolution;
  if (OUTPUT_EDIT.has(entry.id)) {
    if (!terms(p, ["per_second_by_resolution", "default_duration", "default_resolution"]) ||
        !table(p.per_second_by_resolution) || !Object.hasOwn(p.per_second_by_resolution, tier) ||
        !seconds(send.duration)) return null;
    return { send, rate: number(p.per_second_by_resolution[tier]), output: number(send.duration) };
  }
  if (send.duration != null || !seconds(p.minimum_billable_duration) || !seconds(p.maximum_billable_duration) ||
      number(p.minimum_billable_duration) > number(p.maximum_billable_duration)) return null;
  const bounds = ["minimum_billable_duration", "maximum_billable_duration", "billing"];
  if (entry.id === "grok-imagine-video-edit" &&
      terms(p, [...bounds, "base_price_per_second", "resolution_multipliers", "max_duration"]) &&
      (p.max_duration == null || number(p.max_duration) === number(p.maximum_billable_duration)) &&
      positive(p.base_price_per_second) && table(p.resolution_multipliers) && Object.hasOwn(p.resolution_multipliers, tier)) {
    return { send, rate: number(p.base_price_per_second) * number(p.resolution_multipliers[tier]) };
  }
  if (entry.id === "pruna-ai/p-video/edit" && terms(p, [...bounds, "full_per_second", "draft_per_second"]) &&
      positive(p.full_per_second) && positive(p.draft_per_second)) {
    // P-Video limits the input clip itself. The SDK leaves quality to the
    // provider when there are no modelOpts, so reserve the higher rate.
    return { send, rate: Math.max(number(p.full_per_second), number(p.draft_per_second)),
      maxInputSeconds: number(p.maximum_billable_duration) };
  }
  if (entry.id === "runwayml/aleph-2" && p.unit === "USD/source_video_second" &&
      terms(p, [...bounds, "unit", "price_per_second", "price_per_5_seconds", "minimum", "maximum"]) &&
      positive(p.price_per_second) && positive(p.price_per_5_seconds) && positive(p.minimum) && positive(p.maximum)) {
    // The five-second price is a prorated rate, not a charge per started block.
    return { send, rate: Math.max(number(p.price_per_second), number(p.price_per_5_seconds) / 5,
      number(p.maximum) / number(p.maximum_billable_duration)) };
  }
  return null;
}

/** Use the same contracts for the guide and for pricing. */
export function hostedVideoModel(type, entry) {
  if (type === "videosound") return soundModel(entry);
  return type === "vedit" && !!editRate({ type, fields: { model: entry?.id } }, entry);
}

export function hostedVideoPrice(node, entry, graph) {
  const f = node.fields ?? {}, type = node.type, sound = type === "videosound";
  const model = String(f.model ?? "").trim() || (sound ? VIDEO_SOUND_MODEL : "");
  if (!model || model !== entry?.id) return { reason: "no matching model was found in the catalog" };
  // Intake validates runIf. It gates execution and sends no provider field.
  const wires = (graph.links ?? []).filter(link => link.to.node === node.id && link.to.port !== "runIf");
  const ports = wires.map(link => link.to.port);
  if (!ports.includes("video") || ports.some(port => port !== "video" && port !== "prompt")) {
    return { reason: "this step takes only a video wire and a text prompt",
      fix: "connect video and remove extra pictures, references or wired settings" };
  }
  if (!ports.includes("prompt") && !set(f.prompt)) return { reason: "this step needs a prompt", fix: "set fields.prompt or wire prompt" };
  if (hasOptions(f.modelOpts) || hasOptions(f.extraJson) || set(f.url) ||
      set(f.loraUrl) || (Array.isArray(f.loras) && f.loras.some(l => set(l?.url)))) {
    return { reason: "custom video settings and adapters have no bounded price", fix: "remove URL overrides, modelOpts, extraJson and LoRAs" };
  }
  const cap = sourceSecondsCap(node);
  if (Number.isNaN(cap)) return { reason: "fields.maxSourceSeconds must be a positive whole number of seconds" };
  const source = durationBound(graph, node, "video");
  const p = entry?.pricing;
  if (sound) {
    if (!soundModel(entry)) return { reason: "this sound model does not have a supported per-second video soundtrack price",
      fix: `use ${VIDEO_SOUND_MODEL} or leave fields.model empty` };
    // The SDK measures the clip, refuses an overlong one, and tells the
    // provider a whole number of seconds. Guard that number on the wire.
    const limit = videoSoundSeconds(source ?? Infinity);
    const usd = Math.max(number(p.minimum ?? 0), number(p.per_second) * limit);
    if (!positive(usd)) return { reason: "the video soundtrack has no finite positive price" };
    return { usd, variable: true, basis: `up to ${limit}s of sound for video`,
      request: { type, endpoint: "audio", usd, measure: "duration", limit, expected: {}, dynamic: { input: null },
        media: [{ kind: "video", key: "video_url", forms: ["url"], seconds: source ?? cap }] } };
  }
  const price = type === "vedit" && editRate(node, entry);
  if (!price) return { reason: "this video edit model or setting has no supported billing tier",
    fix: "choose a Video edit model in noodle_guide and use one of its listed resolutions and durations" };
  // A provider can return a link. Unlike a staged upload, its bytes cannot
  // be checked on submission. Reserve the whole source price in that case.
  const sources = wires.filter(w => w.to.port === "video").map(w => graph.nodes.find(n => n.id === w.from.node));
  const remote = sources.some(n => NODE_TYPES[n?.type]?.network === true);
  const { send, rate, output, maxInputSeconds } = price;
  // A requested duration or an upper bound on a trim is no measurement.
  // Check a known upload here and all available bytes again at dispatch.
  if (maxInputSeconds && sources.some(n => n?.type === "vupload" && uploadSeconds(n, "video") > maxInputSeconds)) {
    return { reason: `this video edit model accepts source clips up to ${maxInputSeconds} seconds`,
      fix: "trim the source clip before Video edit" };
  }
  if (remote && cap != null) return { reason: "a provider video link cannot be checked against fields.maxSourceSeconds",
    fix: "wire Trim video before Video edit, or omit maxSourceSeconds to use the model's billing limit" };
  const max = number(p.maximum_billable_duration);
  const billed = output ?? (remote ? max : Math.max(number(p.minimum_billable_duration), Math.min(source ?? max, max)));
  // A smaller quote for a measured source must hold for the actual bytes
  // sent. A requested output length is instead pinned by expected.duration.
  const proof = !output && billed < max ? source : cap;
  const usd = Math.max(number(p.minimum ?? 0), rate * billed);
  if (!positive(usd)) return { reason: "the video edit has no finite positive price" };
  const basis = (output ? `${output}s of edited video` : `up to ${billed}s of billable source video`) +
    (send.resolution ? ` at ${send.resolution}` : "");
  return { usd, variable: true, basis,
    request: { type, endpoint: "video", usd, measure: null, limit: 0, expected: send, dynamic: { prompt: null },
      media: [{ kind: "video", key: ["videoUrl", "videoDataUrl"], forms: ["url", "inline"],
        seconds: proof, providerUrl: remote, ...(maxInputSeconds && { maxInputSeconds }) }] } };
}
