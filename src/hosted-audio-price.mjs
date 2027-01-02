/** Quotes for steps that consume a recording. The upload, trim or media
 * bound is checked against the bytes of the actual request before sending. */
import { durationBound, mediaSeconds, sourceSecondsCap } from "./hosted-duration.mjs";

const sdk = name => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const [
  { CLEANVOICE_DEFAULT_MODEL, CLEANVOICE_FALLBACK_SECS }, { SONG_SPLITTER },
  { audioParams, filledText, opensTrack }, { AUDIO_LYRICS_MODEL_RE, AUDIO_PROMPT_MODEL_RE, AUDIO_STYLE_MODEL_RE },
  { QWEN_ASR, transcriptFields, transcriptLanguage }, { goesInParts, partsOf, recordingPlan, soundType }, { normalizeFields }, { dataUrlBytes, isDataUrl },
] = await Promise.all(["cleanvoice", "linked-sound", "audio-params", "model-rules", "transcript", "long-recording", "values", "media"].map(sdk));

/** These two SDK runners also select a model when the saved field is blank. */
export function hostedAudioModelId(node) {
  const id = typeof node.fields?.model === "string" ? node.fields.model.trim() : "";
  return id || (node.type === "cleanvoice" ? CLEANVOICE_DEFAULT_MODEL : node.type === "splitsong" ? SONG_SPLITTER : "");
}

const positive = v => Number.isFinite(v) && v > 0;
const nonnegative = v => Number.isFinite(v) && v >= 0;
const sameRate = (minute, second) => Math.abs(minute - 60 * second) < 1e-10 * minute;
const KNOWN = new Set([
  "currency", "per_generation", "per_second", "per_minute", "minimum",
  "per_billing_interval", "billing_interval_seconds", "billing_interval_label",
  "rounding", "billing_increment_seconds", "minimum_billable_seconds", "maximum_billable_seconds",
  // The Transcribe request is closed to additional keys, including keyterms.
  "with_keyterms_per_minute",
]);

// Qwen's invoice can be reconciled below its whole-second reservation.
// These declarations describe how to apply the existing per-second rate.
const QWEN_TERMS = {
  billing_basis: "provider_reported_audio_seconds_including_silence",
  reservation: "ceil(verified_input_audio_seconds)",
  reconciled_on_completion: true,
};

/** Both the guide and quote path require a model for the requested task
 * and one billing rule. Never interpret a second charge as a discount. */
export function supportsHostedAudio(type, entry) {
  const p = entry?.pricing, caps = entry?.capabilities;
  if (typeof entry?.id !== "string" || !entry.id || !p || !caps || (p.currency != null && p.currency !== "USD")) return false;
  const qwen = type === "transcribe" && entry.id === QWEN_ASR;
  if (Object.keys(p).some(k => !KNOWN.has(k) &&
    !(qwen && Object.hasOwn(QWEN_TERMS, k) && p[k] === QWEN_TERMS[k]))) return false;
  if (qwen && (!positive(p.per_second) || (p.billing_increment_seconds ?? 1) !== 1)) return false;
  if (p.minimum != null && !nonnegative(p.minimum)) return false;
  if (type === "remix") {
    if (caps.audio_to_music !== true && caps.music_extension !== true && caps.music_cover !== true) return false;
    if (Object.keys(p).some(k => !["currency", "minimum", "per_generation", "per_second"].includes(k))) return false;
    // MiniMax Music Cover lists a zero per-second rate with a fixed minimum.
    return (positive(p.per_generation) && p.per_second == null)
      || (p.per_generation == null && p.per_second === 0 && positive(p.minimum));
  }
  if (p.per_generation != null) return false;
  if (type === "transcribe") {
    if (caps.speech_to_text !== true || /voice-clone/i.test(entry.id)) return false;
  } else if (type === "cleanvoice") {
    if (caps.noise_reduction !== true) return false;
  } else if (type === "splitsong") {
    if (caps.stem_separation !== true) return false;
  } else return false;
  if (p.rounding != null && !["ceil", "ceil_whole_seconds", "proportional"].includes(p.rounding)) return false;
  if (p.billing_increment_seconds != null && !positive(p.billing_increment_seconds)) return false;
  if (p.minimum_billable_seconds != null && !nonnegative(p.minimum_billable_seconds)) return false;
  if (p.maximum_billable_seconds != null &&
      (!positive(p.maximum_billable_seconds) || p.maximum_billable_seconds < (p.minimum_billable_seconds ?? 0))) return false;
  if (p.per_billing_interval != null) {
    return p.per_second == null && p.per_minute == null && positive(p.per_billing_interval) && positive(p.billing_interval_seconds);
  }
  if (p.billing_interval_seconds != null) return false;
  if (p.per_second == null) return positive(p.per_minute);
  // Some transcription rows list the same price in seconds and minutes.
  return positive(p.per_second) && (p.per_minute == null || (positive(p.per_minute) && sameRate(p.per_minute, p.per_second)));
}

function recordingPrice(p, seconds) {
  const proportional = p.rounding === "proportional";
  const increment = p.billing_increment_seconds ?? (proportional ? null : 1);
  const length = Math.max(seconds, p.minimum_billable_seconds ?? 0);
  const quantity = Math.min(increment ? Math.ceil(length / increment) * increment : length, p.maximum_billable_seconds ?? Infinity);
  const bySecond = proportional || (p.rounding === "ceil" && p.billing_increment_seconds === 1);
  const rate = p.per_second ?? (bySecond && p.per_minute != null ? p.per_minute / 60 : null);
  const usd = rate != null ? rate * quantity
    : p.per_minute != null ? p.per_minute * Math.ceil(quantity / 60)
    : p.per_billing_interval * Math.ceil(quantity / p.billing_interval_seconds);
  return Math.max(usd, p.minimum ?? 0);
}

const empty = v => v == null || (typeof v === "string" && !v.trim());
const noOptions = v => empty(v) || (typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length);
const badSource = { reason: "the source recording has no known duration bound",
  fix: "set fields.maxSourceSeconds on this step, or wire a recording with a known duration" };

// A recording with a known size and format can sometimes be uploaded
// intact even when re-encoding it as WAV would require multiple submits.
function singleTranscription(entry, bound, recording) {
  const model = entry.id;
  const fits = partsOf(bound, { model, row: entry, ogg: false }).count === 1;
  if (model !== QWEN_ASR && fits) return true;
  if (!isDataUrl(recording)) return fits;
  const seconds = mediaSeconds(recording, "audio");
  if (!(seconds > 0 && seconds <= bound)) return false;
  const { bytes, mime } = dataUrlBytes(recording);
  if (model === QWEN_ASR) {
    // A sufficiently small PCM WAV can go as-is, even past the normal
    // split boundary. Other file types may need multiple converted parts.
    const plan = recordingPlan({ model, row: entry, data: bytes, bytes: bytes.length, seconds });
    return !plan || plan.count === 1;
  }
  return !goesInParts({ model, row: entry, type: soundType(bytes, mime), bytes: bytes.length, seconds });
}

// After conversion only a file the SDK would send intact can consume the
// quote. A fresh conversion or a second part would not match the paid plan.
export function qwenUploadFits(file, data, seconds, limits) {
  if (file?.name !== "audio.wav" || file.type !== "audio/wav" || !(seconds > 0)) return false;
  try {
    return recordingPlan({ model: QWEN_ASR, row: { supported_parameters: limits }, seconds, bytes: data.length, data }) === null;
  } catch { return false; }
}

function remixPrice(node, entry, wires, cap) {
  const { id, pricing: p } = entry;
  const { send } = audioParams(node, entry);
  if (!wires.some(l => l.to.port === "prompt") && !filledText(node.fields.prompt)) {
    return { reason: "Remix needs a prompt", fix: "fill fields.prompt or connect prompt text" };
  }
  const lyrics = wires.some(l => l.to.port === "lyrics");
  if (AUDIO_LYRICS_MODEL_RE.test(id) && !lyrics && !filledText(send.lyrics)) {
    return { reason: "the selected remix model requires lyrics", fix: "fill fields.lyrics or connect a lyric text" };
  }
  const textKey = AUDIO_STYLE_MODEL_RE.test(id) ? "style" : AUDIO_PROMPT_MODEL_RE.test(id) ? "prompt" : "input";
  const dynamic = { [textKey]: null };
  if (lyrics) {
    delete send.lyrics;
    dynamic.lyrics = null;
  }
  const link = opensTrack(node, entry);
  // Flat-priced models accepting inline audio also receive upstream results
  // as links. Every explicit duration cap still requires verifiable bytes.
  const media = [{ key: link ? "audio_url" : "audio", kind: "audio", seconds: cap,
    forms: link ? ["url"] : ["inline", "url"], ...(!link && cap == null ? { providerUrl: true } : {}) }];
  const usd = Math.max(p.minimum ?? 0, p.per_generation ?? 0);
  return { usd, basis: "one remix at the catalog price", request: {
    endpoint: "audio", type: "remix", measure: null, limit: 0, expected: send, dynamic, media, usd,
  } };
}

/**
 * Called with the same graph and effective caller inputs used for the quote.
 * A price buys exactly one SDK submit. Every option on the wire is fixed,
 * except unmetered prose and the file itself. Unknown billing terms or a
 * step that might require multiple submits are refused before payment.
 */
export function hostedAudioPrice(node, entry, graph) {
  const { type } = node;
  if ((node.fields?.model != null && typeof node.fields.model !== "string") || !supportsHostedAudio(type, entry) || hostedAudioModelId(node) !== entry.id) {
    return { reason: `the catalog does not give this ${type} model a supported price for the requested task` };
  }
  const fields = { ...node.fields };
  const wires = (graph.links ?? []).filter(l => l.to.node === node.id && l.to.port !== "runIf");
  const ports = ["audio", ...(type === "cleanvoice" ? ["video"] : [])];
  const connected = ports.filter(port => wires.some(l => l.to.port === port));
  if (connected.length !== 1) return { reason: type === "cleanvoice" ? "connect one audio or video source to Clean voice" : "connect an audio source" };
  if (wires.some(l => !ports.includes(l.to.port) && !(type === "remix" && ["prompt", "lyrics"].includes(l.to.port)))) {
    return { reason: "a wire changes a priced recording setting", fix: "keep recording settings literal" };
  }
  if (!noOptions(fields.modelOpts) || !noOptions(fields.extraJson)
      || ["url", "audio", "video", "trackUrl", "audioUrl", "videoUrl"].some(key => !empty(fields[key]))) {
    return { reason: "the recording must come from the priced wire, without a URL override or extra provider options" };
  }
  const cap = sourceSecondsCap(node);
  if (Number.isNaN(cap)) return { reason: "fields.maxSourceSeconds must be a positive whole number of seconds" };
  try {
    normalizeFields(node, fields, new Set(wires.map(l => l.to.port)));
    const [port] = connected;
    const sources = wires.filter(l => l.to.port === port);
    const source = sources.length === 1 && graph.nodes.find(n => n.id === sources[0].from.node);
    const recording = source?.type === (port === "audio" ? "aupload" : "vupload") ? source.fields?.[port] : null;
    if (cap != null && recording && mediaSeconds(recording, port) > cap) {
      return { reason: "the supplied recording exceeds fields.maxSourceSeconds", fix: "raise the cap or shorten the recording" };
    }
    if (type === "remix") return remixPrice({ ...node, fields }, entry, wires, cap);
    const bound = durationBound(graph, node, port);
    if (!Number.isSafeInteger(bound) || bound <= 0) return badSource;
    const sp = entry.supported_parameters ?? {};
    const max = Math.min(sp.max_duration ?? Infinity, sp.max_duration_seconds ?? Infinity, type === "splitsong" ? 3600 : Infinity);
    if (!(bound <= max)) return { reason: `the recording may exceed the model's ${max} second limit`, fix: "use a shorter recording" };
    const request = { endpoint: "audio", type, measure: null, limit: 0, expected: { input: "" },
      media: [{ key: "audio", kind: port, seconds: bound, forms: ["url"] }] };
    let seconds = bound;
    if (type === "transcribe") {
      // On hosts without Ogg encoding the SDK may split even a compressed
      // upload into several WAV requests. Only sell a single guaranteed part.
      if (!singleTranscription(entry, bound, recording)) {
        return { reason: "the SDK may split this recording into multiple paid transcriptions", fix: "trim it to 110 seconds or less" };
      }
      // An intact PCM upload has an exact fractional duration. Reserve it
      // on proportional models and require the same bound on the wire.
      if (entry.pricing.rounding === "proportional" && /^data:audio\/wav[;,]/i.test(recording) &&
          !graph.links.some(l => l.to.node === source.id)) {
        seconds = Math.min(bound, mediaSeconds(recording, "audio") ?? bound);
      }
      request.endpoint = "transcribe";
      request.media = [{ key: "file", kind: "audio", seconds, forms: ["file"] }];
      request.expected = { language: transcriptLanguage(entry.id, fields.language), ...transcriptFields(fields.output, entry) };
      if (entry.id === QWEN_ASR) {
        const { min_duration_seconds, max_duration_seconds, max_file_size_mb, max_request_body_mb } = sp;
        request.media[0].qwen = { min_duration_seconds, max_duration_seconds, max_file_size_mb, max_request_body_mb };
      }
    } else if (type === "cleanvoice") {
      // Node lacks a browser media element, so the SDK asks for a one-minute
      // quote. The provider remeasures the actual staged bytes. Cover both.
      request.expected.duration = CLEANVOICE_FALLBACK_SECS;
      seconds = Math.max(seconds, CLEANVOICE_FALLBACK_SECS);
    } else {
      // Split Song posts the measured duration rounded up to whole seconds.
      request.measure = "duration";
      request.limit = bound;
    }
    const usd = recordingPrice(entry.pricing, seconds);
    if (!positive(usd)) return { reason: "the recording has no finite positive price" };
    return { usd, variable: true, basis: `up to ${seconds}s of recording at catalog rates`, request: { ...request, usd } };
  } catch (error) {
    return { reason: error.message || "the recording settings are invalid" };
  }
}
