/**
 * Duration holds for hosted model calls. Estimate from the bound graph at
 * quote time. Before submitting, recheck the exact bytes about to be sent
 * (for staged links, the immutable bytes in that run's store). Never open
 * caller-supplied URLs, paths or playlists here.
 */
import { execFile } from "node:child_process";
import { hostedMediaType } from "./hosted-inputs.mjs";

const sdk = name => import(new URL("./" + name + ".mjs", import.meta.resolve("nanoodle")));
const [
  { NODE_TYPES }, { openMp3, statedSeconds }, { jsNumber }, { cutLength }, { LONGEST_MIX, startOf },
  { depthShiftPlan }, { readTransitionPlan }, { turntablePlan }, { videoOverlap },
] = await Promise.all(["graph", "sound-length", "values", "audio-ops", "audio-mix", "video-ops",
  "page-assets/motion/plan", "sprite-projection", "video-transition-options"].map(sdk));

const valid = seconds => Number.isFinite(seconds) && seconds > 0 && seconds <= Number.MAX_SAFE_INTEGER;
const MAX_BYTES = 16 * 1024 * 1024; // same ceiling as hosted uploads and staged links
const DEMUXERS = {
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/aac": "aac", "audio/ogg": "ogg", "audio/flac": "flac",
  "audio/mp4": "mov", "video/mp4": "mov", "video/quicktime": "mov", "video/webm": "matroska",
};

// A cap is a refusal threshold, never a replacement for measuring the
// source at submission. Distinguish a missing cap from an invalid one.
export function sourceSecondsCap(node) {
  const value = node?.fields?.maxSourceSeconds;
  if (value == null || value === "") return null;
  const seconds = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : NaN;
}

function sourceFile(value, kind) {
  if (kind !== "audio" && kind !== "video") return null;
  let bytes, declared;
  if (value instanceof Uint8Array) {
    if (value.length > MAX_BYTES) return null;
    bytes = Buffer.from(value);
  } else {
    if (typeof value !== "string" || value.length > Math.ceil(MAX_BYTES / 3) * 4 + 1024) return null;
    const head = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;name=[^;,\s]*)?;base64,/i.exec(value.slice(0, 1024));
    if (!head) return null;
    declared = head[1].toLowerCase();
    const body = value.slice(head[0].length);
    if (!body || body.length % 4) return null;
    bytes = Buffer.from(body, "base64");
    if (bytes.toString("base64") !== body) return null;
  }
  try {
    const format = DEMUXERS[hostedMediaType(bytes, kind, declared)];
    return format ? { format, bytes } : null;
  } catch { return null; }
}

// A single complete PCM stream. Do not trust byteRate alone, truncated
// chunks, or a second data block after a shorter one.
function wavSeconds(bytes) {
  if (bytes.length < 44 || bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
  let rate, frame;
  for (let i = 12; i < bytes.length;) {
    if (i + 8 > bytes.length) return null;
    const tag = bytes.toString("latin1", i, i + 4), size = bytes.readUInt32LE(i + 4), body = i + 8;
    i = body + size + (size % 2);
    if (i > bytes.length || !/^[ -~]{4}$/.test(tag)) return null;
    if (tag === "fmt ") {
      if (rate || size < 16) return null;
      let format = bytes.readUInt16LE(body);
      const channels = bytes.readUInt16LE(body + 2);
      if (format === 0xfffe) {
        // WAVE_FORMAT_EXTENSIBLE carries the PCM subtype in a GUID.
        if (size < 40 || bytes.readUInt16LE(body + 16) !== 22 ||
          bytes.toString("hex", body + 26, body + 40) !== "000000001000800000aa00389b71") return null;
        format = bytes.readUInt16LE(body + 24);
      }
      rate = bytes.readUInt32LE(body + 4);
      const bits = bytes.readUInt16LE(body + 14);
      if (!(format === 1 && [8, 16, 24, 32].includes(bits) || format === 3 && [32, 64].includes(bits))) return null;
      frame = channels * bits / 8;
      if (!frame || !rate || bytes.readUInt16LE(body + 12) !== frame || bytes.readUInt32LE(body + 8) !== frame * rate) return null;
    } else if (tag === "data") {
      if (!frame || !size || size % frame || i !== bytes.length) return null;
      return size / frame / rate;
    }
  }
  return null;
}

/** The SDK's local estimate, in seconds. A compressed file's reported
 * length is only a quote. checkedMediaSeconds verifies it before use. */
export function mediaSeconds(value, kind) {
  const file = sourceFile(value, kind);
  if (!file) return null;
  const { bytes, format } = file;
  if (format === "wav") return wavSeconds(bytes);
  const seconds = statedSeconds(bytes);
  if (!valid(seconds)) return null;
  // Some providers count encoder padding too. The SDK's playback time
  // excludes it, which could put the quote one billing interval short.
  if (format === "mp3") {
    const mp3 = openMp3(bytes);
    if (mp3?.silence) return (Math.round(seconds * mp3.rate) + mp3.silence) / mp3.rate;
  }
  return seconds;
}

// A single uploaded recording can feed many priced steps. Decode its
// immutable text only once per pricing graph. Never cache a dispatch check.
const uploads = new WeakMap();
export function uploadSeconds(node, media) {
  const value = node.fields?.[media];
  if (typeof value !== "string") return mediaSeconds(value, media);
  const previous = uploads.get(node);
  if (previous?.value === value && previous.media === media) return previous.seconds;
  const seconds = mediaSeconds(value, media);
  uploads.set(node, { value, media, seconds });
  return seconds;
}

/**
 * Whole seconds to reserve at this input. Wires converging after decisions
 * are alternatives. Every possibility counts, including an unknown one.
 * Sum only where the SDK really concatenates inputs. A wire replacing a
 * control invalidates its stored value, even when that value is shorter.
 */
export function durationBound(graph, node, port, kind = port) {
  const cap = sourceSecondsCap(node);
  if (Number.isNaN(cap) || !["audio", "video"].includes(kind)) return null;
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const incoming = new Map(graph.nodes.map(n => [n.id, []]));
  for (const link of graph.links ?? []) incoming.get(link.to.node)?.push(link);
  const links = (n, key) => (incoming.get(n.id) ?? []).filter(l => l.to.port === key);
  const wired = (n, key) => links(n, key).length > 0;
  if (!wired(node, port) || wired(node, "maxSourceSeconds")) return null;

  const memo = new Map();
  function input(n, key, media = key) {
    const values = links(n, key).map(({ from }) => {
      const src = nodes.get(from.node);
      if (!NODE_TYPES[src?.type]?.outputs?.some(p => p.name === from.port && p.type === media)) return null;
      const cache = memo.get(src) ?? new Map();
      if (cache.has(media)) return cache.get(media);
      memo.set(src, cache);
      cache.set(media, null); // cycle, normally caught on graph intake
      const seconds = output(src, media);
      cache.set(media, valid(seconds) ? seconds : null);
      return cache.get(media);
    });
    return values.length && values.every(valid) ? Math.max(...values) : null;
  }

  function output(n, media) {
    const f = n.fields ?? {};
    const ports = re => [...new Set(incoming.get(n.id).map(l => l.to.port).filter(p => re.test(p)))];
    const duration = wired(n, "duration") ? null : jsNumber(f.duration);
    switch (n.type) {
      case "aupload": case "vupload": return uploadSeconds(n, media);
      case "tvideo": case "ivideo": case "music":
        // bindPaidGraph has applied the catalog default and clamps. A
        // model returning more than requested must fail the send check.
        return duration;
      case "trim": case "extractaudio": case "trimvideo": {
        const key = n.type === "trim" ? "audio" : "video";
        if (!wired(n, key)) return null;
        const source = input(n, key);
        if (wired(n, "length")) return source;
        const start = wired(n, "start") ? 0 : Math.max(0, jsNumber(f.start) ?? 0);
        const cut = cutLength(n.type, { start, length: f.length }, source ?? Infinity);
        return valid(cut) ? cut : null;
      }
      case "mixaudio": {
        const tracks = ports(/^audio\d*$/);
        if (!tracks.length) return null;
        const lengths = tracks.map(p => input(n, p, "audio"));
        if (!lengths.every(valid)) return LONGEST_MIX;
        const sequence = lengths.reduce((a, b) => a + b, 0);
        const together = Math.max(...tracks.map((p, i) => lengths[i] + startOf(f["start" + p.slice(5)])));
        return Math.min(LONGEST_MIX, wired(n, "mode") ? Math.max(sequence, together)
          : String(f.mode ?? "").trim().toLowerCase() === "sequence" ? sequence : together);
      }
      case "combine": {
        const parts = ports(/^(?:vid|clip)\d*$/).map(key => input(n, key, "video"));
        return parts.every(valid) ? parts.reduce((a, b) => a + b, 0) : null;
      }
      case "transitionvideo": {
        // The SDK converts each clip to 30 fps and leaves at least one
        // frame outside the overlap. A wired overlap can be as short as 0.1s.
        const parts = ["video", "video2"].map(key => input(n, key, "video"));
        if (!parts.every(valid)) return null;
        const [a, b] = parts.map(seconds => Math.round(seconds * 30));
        const overlap = wired(n, "duration") ? 0.1 : videoOverlap(f.duration);
        return (a + b - Math.min(a - 1, b - 1, Math.round(overlap * 30))) / 30;
      }
      case "overlayvideo": case "soundtrack": return input(n, "video");
      case "particles": case "animate2d":
        return wired(n, "duration") ? 30 : Math.round((duration ?? 5) * 24) / 24;
      case "transitionimage": {
        if (wired(n, "plan") || wired(n, "duration") || wired(n, "effect")) return 30;
        const plan = readTransitionPlan(f.effect || "particlemorph", f.plan, f);
        return Math.round(plan.duration * 24) / 24;
      }
      case "vlettering":
        return Math.min(180, (wired(n, "video") ? input(n, "video") : duration) || 180);
      case "render3d": return wired(n, "duration") ? 10 : duration ?? 2;
      case "sprite-stack-render":
        if (wired(n, "turntable") || !(f.turntable === true || f.turntable === "true")) return null;
        return wired(n, "duration") ? 30 : turntablePlan(f).duration;
      case "depthshift": {
        const { frames, fps } = depthShiftPlan(f);
        return (wired(n, "frames") ? 240 : frames) / (wired(n, "fps") ? 1 : fps);
      }
      default: return null;
    }
  }

  try {
    const seconds = input(node, port, kind);
    if (seconds == null) return cap;
    return Math.min(Math.ceil(seconds), cap ?? Infinity);
  } catch { return null; }
}

// Only a known audio/video demuxer and a seekable cache of our stdin are
// enabled. cache: lets an MP4 keep its index after the pictures. Neither
// file: nor a network protocol can be opened by the probe. Never inherit
// provider credentials, proxy settings or FFREPORT from the service.
function packets(bytes, format, signal) {
  return new Promise(resolve => {
    const child = execFile("ffprobe", [
      "-v", "fatal", "-threads", "1", "-max_streams", "4", "-max_alloc", "16777216",
      "-protocol_whitelist", "cache,pipe", "-read_ahead_limit", String(MAX_BYTES),
      "-f", format, "-show_entries",
      "format=duration:stream=index,codec_type,duration,time_base,start_pts:stream_disposition=attached_pic:packet=stream_index,pts,duration",
      "-of", "csv=p=1", "-i", "cache:pipe:0",
    ], {
      env: { PATH: process.env.PATH }, timeout: 5000, killSignal: "SIGKILL",
      maxBuffer: 8 * 1024 * 1024, signal, windowsHide: true,
    }, (error, stdout) => resolve(error ? null : stdout));
    child.stdin.on("error", () => resolve(null));
    child.stdin.end(bytes);
  });
}

// Check what plays as well as what the container says. Count both the
// latest packet end and the sum of packet lengths, in integer ticks. AAC
// priming samples before zero are not played. Ignore audio cover art.
function measuredSeconds(output, kind) {
  const streams = new Map();
  let longest = 0, audio = false, video = false;
  for (let at = 0; at < output.length;) {
    const newline = output.indexOf("\n", at);
    if (newline < 0) return null;
    const fields = output.slice(at, newline).split(",");
    at = newline + 1;
    if (fields[0] === "packet") {
      const [, index, pts, length] = fields;
      const timing = streams.get(index) ?? { end: 0, total: 0 };
      const end = Number(pts) + Number(length);
      if (!Number.isSafeInteger(end) || Number(length) <= 0) timing.invalid = true;
      timing.end = Math.max(timing.end, end);
      timing.total += Math.max(0, end - Math.max(0, Number(pts)));
      streams.set(index, timing);
    } else if (fields[0] === "stream") {
      const [, index, type, base, start, reported, attached] = fields;
      if (attached === "1" || !["audio", "video"].includes(type)) continue;
      const timing = streams.get(index);
      if (!timing || timing.invalid || !Number.isSafeInteger(timing.total)) return null;
      const [ticks, scale] = base.split("/").map(Number);
      const duration = Math.max(timing.end - Number(start), timing.total) * ticks / scale;
      if (!valid(duration)) return null;
      longest = Math.max(longest, duration, Number(reported) || 0);
      if (type === "audio") audio = true;
      if (type === "video") video = true;
    } else if (fields[0] === "format") longest = Math.max(longest, Number(fields[1]) || 0);
  }
  if (kind === "audio" ? !audio || video : !video) return null;
  return valid(longest) ? longest : null;
}

/** Re-measure the exact request body. null always means do not submit. */
export async function checkedMediaSeconds(value, kind, signal) {
  try {
    if (signal?.aborted) return null;
    const file = sourceFile(value, kind);
    if (!file) return null;
    const { bytes, format } = file;
    if (format === "wav") return wavSeconds(bytes);
    const result = await packets(bytes, format, signal);
    if (!result || signal?.aborted) return null;
    const seconds = measuredSeconds(result, kind);
    return seconds == null ? null : Math.max(seconds, statedSeconds(bytes) ?? 0);
  } catch { return null; }
}
