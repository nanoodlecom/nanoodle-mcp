/**
 * A voice recording replaces the voice selector on a Speech request. The
 * SDK decides which key the model accepts and whether it requires a link.
 * A voice_cloning capability alone does not specify that contract.
 */
import { hostedUrl } from "./hosted-https.mjs";
import { hostedMediaType } from "./hosted-inputs.mjs";
import { checkedMediaSeconds } from "./hosted-duration.mjs";

const sdk = name => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const [{ sampleKey, checkVoiceSample }, { INLINE_IMAGE_BUDGET }] =
  await Promise.all(["voice-sample", "image-fit"].map(sdk));

export { sampleKey };
const recordingKey = key => /^(?:ref(?:erence)?_?)?audio(?:_?url)?$/i.test(key);
export const hasSpeechRecording = fields => Object.entries(fields).some(([key, value]) =>
  recordingKey(key) && value != null && value !== "");

export function speechProblem(model, entry, wired) {
  if (wired && entry?.capabilities && entry.capabilities.text_to_speech !== true) {
    return "Choose a Speech model that accepts a voice sample.";
  }
  try {
    checkVoiceSample(model, { wired, fields: {}, catalog: { audio: entry ? [entry] : [] } });
  } catch (error) {
    return error.message;
  }
  return null;
}

// A reference file can have an arbitrary duration. Accept it only when
// the text or one fixed generation completely determines the price.
const terms = new Set(["currency", "minimum", "per_thousand_chars", "per_prompt_char_block",
  "prompt_char_block_size", "per_generation"]);
export function knownSamplePrice(p) {
  if (p.currency != null && p.currency !== "USD") return false;
  for (const [k, value] of Object.entries(p)) {
    if (!terms.has(k)) return false;
    if (k === "currency") continue;
    if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return false;
    if (!Number.isFinite(+value) || +value < 0) return false;
  }
  if (p.per_prompt_char_block != null) {
    return p.per_prompt_char_block > 0 && Number.isSafeInteger(+p.prompt_char_block_size) &&
      p.prompt_char_block_size > 0 && p.per_generation == null && p.per_thousand_chars == null;
  }
  return p.per_thousand_chars > 0 || p.per_generation > 0;
}

const speechFields = new Set(["model", "input", "language", "speed", "instructions", "response_format", "output_format"]);
async function validRecording(value, link, { resolveMedia, signal }) {
  if (typeof value !== "string" || !value) return false;
  try {
    if (link) {
      // Only the staging registry of this run can vouch for a public link.
      hostedUrl(value);
      const file = resolveMedia?.(value);
      if (typeof file !== "string") return false;
      const header = /^data:(audio\/[a-z0-9.+-]+);base64,/i.exec(file);
      if (!header) return false;
      const encoded = file.slice(header[0].length);
      const bytes = Buffer.from(encoded, "base64");
      return bytes.toString("base64") === encoded && !!hostedMediaType(bytes, "audio", header[1]);
    }
    // SDK sampleFile sends bare WAV or MP3, keeping a file within half a
    // second of the 30 s cut. Check it before exempting it from text billing.
    if (value.length > INLINE_IMAGE_BUDGET) return false;
    const bytes = Buffer.from(value, "base64"), mime = hostedMediaType(bytes, "audio");
    if ((mime !== "audio/wav" && mime !== "audio/mpeg") || bytes.toString("base64") !== value ||
      value.length + `data:${mime};base64,`.length > INLINE_IMAGE_BUDGET) return false;
    const seconds = await checkedMediaSeconds(bytes, "audio", signal);
    return seconds > 0 && seconds <= 30.5;
  } catch { return false; }
}

/** Narrow an already matched set of audio requests, with one file check
 * even when several Speech steps use the same model. A plain speech or
 * music quote can never be used to send an unquoted reference. */
export async function filterSpeechRequests(fitting, body, options) {
  const keys = Object.keys(body).filter(recordingKey);
  let checked;
  for (const limit of fitting) {
    if (limit.type && limit.type !== "tts") continue; // The recording endpoints have their own file checks.
    const sample = limit.voiceSample;
    if (!sample) {
      if (keys.length) fitting.delete(limit);
      continue;
    }
    if (limit.type !== "tts" || (options.type && options.type !== "tts") ||
      keys.length !== 1 || keys[0] !== sample.key ||
      typeof body.input !== "string" || !body.input.trim() ||
      Object.entries(body).some(([k, v]) => k !== sample.key &&
        (!speechFields.has(k) || (k === "speed" ? !Number.isFinite(v) : typeof v !== "string")))) {
      fitting.delete(limit);
      continue;
    }
    checked ??= await validRecording(body[sample.key], sample.link, options);
    if (!checked) fitting.delete(limit);
  }
}
