/**
 * Startup warnings and hosted readiness checks for local-media tools.
 *
 * Some node types (resize/vframes/combine/soundtrack/trim/extractaudio) try a
 * pure-JS path first but fall back to `ffmpeg`/`ffprobe` on PATH for formats the
 * pure path can't handle — JPEG/WebP resize, video frame extraction, compressed
 * audio, mismatched-resolution combine. On a server without ffmpeg those runs
 * fail mid-execution (and, in charge mode, auto-refund). That's a confusing
 * per-call surprise; this turns it into a loud, one-time deploy-time signal that
 * names exactly which tools will degrade.
 *
 * Startup only scans PATH. Before a hosted quote we also check that the
 * executables run and have the features needed for the requested steps.
 */
const sdk = name => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const [{ sampleKey }, { catItem, modelId }, { dataUrlBytes, isDataUrl, sniffMime }, { parseWav }, { optionalNode }] =
  await Promise.all(["voice-sample", "catalog", "media", "sound-length", "graph"].map(sdk));

/**
 * Node types whose runner can fall back to ffmpeg/ffprobe. Kept in sync with
 * nanoodle-js src/nodes.mjs handlers that call into local-media.mjs.
 */
export const LOCAL_MEDIA_TYPES = new Set([
  "resize",       // JPEG/WebP/other (PNG is pure-JS)
  "vframes",      // always — no pure video decoder
  "combine",      // mismatched streams (matching streams remux pure via MP4CAT)
  "soundtrack",   // non-PCM/compressed audio
  "trim",         // non-PCM/compressed audio
  "extractaudio", // always — pulls an audio track out of video
  "mixaudio", "trimvideo", "overlayvideo", "transitionvideo", "depthshift", "vlettering",
  "particles", "animate2d", "transitionimage", // draw in Chromium, then encode locally
  "composite", "mask", "inpaint", // reading or fitting image assets
  "splitsong", "videosound", // duration probes and audio extraction
]);

// A maker's reference pictures may need to be resized, and video inputs
// to Game are decoded for their stills.
const MAKER_MEDIA = new Set(["game", "draw2d", "build3d", "animated", "circuit", "case", "program"]);

// A link-only voice gets its sample through staging. Only an inline model
// may need the SDK's local cutter, including for generated audio.
export function inlineVoice(node, catalog) {
  const model = modelId(node);
  return sampleKey(model, catItem(catalog, "audio", model))?.link === false;
}

// The SDK can measure and cut ordinary WAVs itself, even over the sample
// limit. Check the actual format, never a file extension or MIME alone.
export function nativeAudio(source) {
  if (source?.type !== "aupload") return ["trim", "mixaudio", "extractaudio"].includes(source?.type);
  const value = source.fields?.audio;
  if (value != null && typeof value !== "string") return false;
  const audio = value?.trim();
  if (!audio && !String(source.fields?.url ?? "").trim() && optionalNode(source)) return true;
  if (!isDataUrl(audio)) return false;
  try {
    const { bytes } = dataUrlBytes(audio);
    if (sniffMime(bytes) !== "audio/wav") return false;
    const wav = parseWav(bytes);
    return wav?.count > 0 && wav.channels <= 2;
  } catch { return false; }
}

/** Resolve which of ffprobe/ffmpeg are present. */
export async function detectFfmpeg() {
  const { findProgram } = await sdk("ffmpeg");
  const [ffprobe, ffmpeg] = await Promise.all([findProgram("ffprobe"), findProgram("ffmpeg")]);
  return { ffprobe: !!ffprobe, ffmpeg: !!ffmpeg, ok: !!ffprobe && !!ffmpeg };
}

// Only commands and names from the server occur here. The pinned SDK tries a
// real frame with each candidate H.264 encoder, including hardware encoders
// that may be listed but unusable on this host.
export async function probeMediaProgram(mode, signal, binary) {
  const { runProgram, h264Args } = await sdk("ffmpeg");
  if (mode === "h264") { await h264Args({}, { signal }); return true; }
  if (mode === "ffprobe") return /^ffprobe version /i.test(await runProgram(binary, ["-version"], { signal }));
  const list = async flag => {
    const output = await runProgram(binary, ["-hide_banner", flag], { signal });
    return new Set([...output.matchAll(/^\s*[A-Z.]+\s+(\w+)\s/gm)].map(m => m[1]));
  };
  const filters = await list("-filters"), encoders = await list("-encoders");
  return filters.size && encoders.size ? { filters, encoders } : false;
}

// Check features instead of imposing a version floor on every operation.
// In particular, a build without xfade can still draw or extract frames.
const FILTERS = {
  game: ["fps", "scale"], vframes: ["select", "scale"], resize: ["scale"],
  mixaudio: ["aresample"], soundtrack: ["asettb", "asetpts", "apad"],
  trimvideo: ["select", "setparams", "scale"],
  overlayvideo: ["overlay", "setparams", "scale"],
  transitionvideo: ["xfade", "tpad", "scale", "fps"],
  combine: ["concat", "scale"],
  particles: ["scale"], animate2d: ["scale"], transitionimage: ["scale"], vlettering: ["scale"],
};
const ENCODERS = {
  game: "mjpeg", vframes: "mjpeg", qr: "mjpeg", resize: "mjpeg", soundtrack: "aac", mixaudio: "pcm_f32le",
  trim: "pcm_s16le", tts: "pcm_s16le", lipsync: "pcm_s16le", extractaudio: "pcm_s16le",
};

/** Report only server-known names, never subprocess output or paths. */
export function missingMediaFeature(steps, { filters, encoders }) {
  for (const { type, ports, audio } of steps) {
    for (const name of FILTERS[type] ?? []) if (!filters.has(name)) return `the ${name} filter`;
    if (audio && type === "transitionvideo" && !filters.has("acrossfade")) return "the acrossfade filter";
    if (type === "vlettering" && ports.has("audio") && !encoders.has("pcm_f32le")) return "the pcm_f32le encoder";
    const name = audio ? "aac" : ENCODERS[type];
    if (name && !encoders.has(name)) return `the ${name} encoder`;
  }
  return null;
}

/** Names of tools whose graph contains at least one local-media node type. */
export function toolsNeedingFfmpeg(tools) {
  const names = [];
  for (const t of tools) {
    const { nodes = [], links = [] } = t?.wf?.graph ?? {};
    // sfw_check samples video with ffmpeg. A still image does not.
    if (t?.ffmpegFor === "video" || nodes.some(n => LOCAL_MEDIA_TYPES.has(n.type)
      || (n.type === "render3d" && (n.fields?.mode === "video" || links.some(l => l.to?.node === n.id && l.to.port === "mode")))
      || (n.type === "qr" && links.some(l => l.to?.node === n.id && l.to.port === "image"))
      || (n.type === "lipsync" && links.some(l => l.to?.node === n.id && l.to.port === "audio"))
      || (n.type === "tts" && inlineVoice(n, t.wf.catalog) && links.some(l => l.to?.node === n.id && l.to.port === "audio"
        && !nativeAudio(nodes.find(source => source.id === l.from?.node))))
      || (MAKER_MEDIA.has(n.type) && links.some(l => l.to?.node === n.id && /^(?:image|vid)\d*$/.test(l.to.port))))) names.push(t.name);
  }
  return names;
}

/**
 * Emit a startup warning if local-media tools are loaded but ffmpeg/ffprobe is
 * missing. Returns the list of at-risk tool names (empty if all clear).
 * `log` defaults to stderr so it rides the server's existing "nanoodle-mcp: …"
 * boot log without touching stdio the MCP transport uses.
 */
export async function warnIfFfmpegMissing(tools, log = (m) => console.error(m)) {
  const at = toolsNeedingFfmpeg(tools);
  if (!at.length) return [];
  const { ffprobe, ffmpeg } = await detectFfmpeg();
  if (ffprobe && ffmpeg) return [];
  const missing = [!ffprobe && "ffprobe", !ffmpeg && "ffmpeg"].filter(Boolean).join(" and ");
  log(
    `nanoodle-mcp: warning — ${missing} not on PATH. Local media processing may fail for ${at.join(", ")}. ` +
    `Install ffmpeg to enable video encoding, frame extraction and additional image and audio formats.`
  );
  return at;
}
