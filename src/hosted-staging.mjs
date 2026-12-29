/**
 * Some models only accept a public URL. Give the provider an unguessable
 * read-only reference to the actual media on that wire. Keep it separate
 * from caller downloads, persistence and the files of every other run.
 */
import { randomBytes } from "node:crypto";
import { NODE_TYPES } from "nanoodle";
import { hostedProviderGet, hostedUrl } from "./hosted-https.mjs";
import { hostedMediaType } from "./hosted-inputs.mjs";
import { DEFAULT_HOSTED_RUN_MS } from "./hosted-run.mjs";
import { applyInputs, speechNeedsStaging } from "./custom-workflow.mjs";

const sdk = name => import(new URL("./" + name + ".mjs", import.meta.resolve("nanoodle")));
const [{ isFieldWire, optionalNode }, { checkRequirements }] = await Promise.all([sdk("graph"), sdk("requirements")]);

const MiB = 1024 * 1024;
const MAX_FILE = 16 * MiB, MAX_RUN = 64 * MiB, MAX_TOTAL = 256 * MiB;
const EXT = new Map(Object.entries({
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/aac": "aac", "audio/flac": "flac",
  "audio/ogg": "ogg", "audio/mp4": "m4a", "video/mp4": "mp4", "video/webm": "webm",
  "video/quicktime": "mov", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
  "image/gif": "gif", "image/avif": "avif", "image/heic": "heic", "model/gltf-binary": "glb",
}));
const PREFIX = "/stage/";
const live = new Map();
let totalBytes = 0;

function stageOrigin(publicBase) {
  try {
    const url = hostedUrl(publicBase);
    if (url.pathname === "/") return url.origin;
  } catch { /* never echo a configured URL */ }
  return null;
}

// An inexpensive candidate check. The SDK alone decides which wires the
// selected model really uses by link, after settings and branches resolve.
function mediaKind(type, port) {
  if ((type === "cleanvoice" || type === "videosound") && port === "video") return "video";
  if (["cleanvoice", "splitsong", "remix", "tts"].includes(type) && port === "audio") return "audio";
  if (type === "music" && (port === "image" || port === "video")) return port;
  if (type === "model3d" && port === "model") return "model3d";
  if (type === "vedit" && port === "background") return "image";
  if (["ivideo", "tvideo", "vedit", "lipsync"].includes(type)) {
    if (/^refvideo\d*$/.test(port)) return "video";
    if (/^(?:audio2?|refaudio\d*|presenter_audio|guest_audio|background_music)$/.test(port)) return "audio";
  }
  return null;
}

export function needsHostedStaging(graph) {
  const types = new Map(graph.nodes.map(n => [n.id, n.type]));
  return graph.links?.some(({ to }) => mediaKind(types.get(to.node), to.port)) ?? false;
}

/** Without a public origin, refuse a known active link-only input before
 * charging. Conditional and optional paths still check at the actual wire. */
export function hostedStagingProblems(graph, { catalog, publicBase, inputs } = {}) {
  if (stageOrigin(publicBase) || !needsHostedStaging(graph)) return [];
  // An optional Audio input actually supplied for this call still needs a
  // public link when the selected Speech model can only read one.
  const required = "This workflow needs a public HTTPS server origin for a link-only media input.";
  if (speechNeedsStaging(graph, catalog, inputs)) return [required];
  // Hosted uploads are resolved to bytes, even when the caller provides a
  // URL. An explicitly cleared optional mesh contributes no file.
  const effective = inputs && graph.nodes.some(n => n.type === "mupload" && optionalNode(n))
    ? applyInputs(graph, inputs) : graph;
  const nodes = new Map(effective.nodes.map(n => [n.id, n])), inbound = new Map();
  for (const wire of graph.links) {
    if (!inbound.has(wire.to.node)) inbound.set(wire.to.node, []);
    inbound.get(wire.to.node).push(wire);
  }
  const certain = (id, seen = new Set()) => {
    if (seen.has(id)) return true;
    seen.add(id);
    const node = nodes.get(id);
    if (!node || node.type === "decide") return false;
    if (optionalNode(node) && !(node.type === "mupload" && (node.fields.model || node.fields.url))) return false;
    return (inbound.get(id) ?? []).every(({ from, to }) => to.port !== "runIf" && certain(from.node, seen));
  };
  for (const node of graph.nodes) {
    const wires = inbound.get(node.id) ?? [];
    if (!wires.some(({ to }) => mediaKind(node.type, to.port)) || !certain(node.id)) continue;
    // The 3D model port accepts both a selector and a mesh. Only the
    // selector makes the destination model unknown until execution.
    if (wires.some(w => ["extraJson", "modelOpts"].includes(w.to.port) ||
      (w.to.port === "model" && isFieldWire(node, w, nodes.get(w.from.node))))) continue;
    const ports = new Map(wires.map(({ to }) => [to.port, true]));
    let needsLink = false;
    try {
      checkRequirements(node.type, node, { ports, catalog, hostPort: () => { needsLink = true; } });
    } catch { /* the regular preflight reports missing fields and features */ }
    if (needsLink) return [required];
  }
  return [];
}

// Caller uploads and endpoint responses have already been resolved to
// bytes. Only an unambiguous typed result of a provider step may supply a
// remote file here. A string in a setting, text output or asset list cannot.
const GENERATORS = new Set(["music", "tts", "remix", "cleanvoice", "splitsong", "videosound",
  "image", "edit", "inpaint", "model3d", "tvideo", "ivideo", "vedit", "lipsync"]);

function providerWire(graph, nodeId, type, port, kind) {
  if (!graph || !graph.nodes.some(n => n.id === nodeId && n.type === type)) return false;
  const wires = graph.links.filter(({ to }) => to.node === nodeId && to.port === port);
  if (wires.length !== 1) return false;
  const { from } = wires[0], source = graph.nodes.find(n => n.id === from.node);
  return GENERATORS.has(source?.type) && NODE_TYPES[source.type].outputs.some(out => out.name === from.port && out.type === kind);
}

async function file(value, kind, signal, hostedTransport) {
  if (typeof value !== "string") throw new Error("Expected a media file on the link-only input.");
  if (/^https:\/\//i.test(value)) {
    // A generated file can itself be a link. Freeze the exact public bytes
    // before checking the cost and before the provider can open the link.
    const { bytes, contentType } = await hostedProviderGet(value, {
      signal, lookup: hostedTransport?.lookup, request: hostedTransport?.request, maxBytes: MAX_FILE,
    });
    // The HTTPS reader can return a view of a much larger bounded allocation.
    return { bytes: Buffer.from(bytes), mime: hostedMediaType(bytes, kind, contentType) };
  }
  const head = /^data:([\w.+-]+\/[\w.+-]+);base64,/i.exec(value.slice(0, 120));
  if (!head || value.length > 4 * Math.ceil(MAX_FILE / 3) + head[0].length) throw new Error("Expected a bounded inline media file.");
  const body = value.slice(head[0].length), bytes = Buffer.from(body, "base64");
  if (!body || bytes.toString("base64") !== body) throw new Error("Expected complete base64 media.");
  return { bytes, mime: hostedMediaType(bytes, kind, head[1].toLowerCase()) };
}

export function createHostedStaging({ graph, publicBase, signal, hostedTransport } = {}) {
  const origin = stageOrigin(publicBase);
  const files = new Map(), stop = new AbortController();
  let size = 0, timer;
  function close() {
    if (stop.signal.aborted) return;
    clearTimeout(timer);
    signal?.removeEventListener("abort", close);
    for (const url of files.keys()) live.delete(url);
    files.clear();
    totalBytes -= size;
    stop.abort();
  }
  if (signal?.aborted) close();
  else signal?.addEventListener("abort", close, { once: true });

  async function hostMedia({ nodeId, type, port, value, signal: stepSignal }) {
    const kind = mediaKind(type, port);
    if (!kind) throw new Error("This port does not accept hosted media.");
    if (!origin) throw new Error("A public HTTPS server origin is needed for a link-only media input.");
    const active = stepSignal ? AbortSignal.any([stepSignal, stop.signal]) : stop.signal;
    active.throwIfAborted();
    if (typeof value === "string" && /^https:\/\//i.test(value) &&
        (!providerWire(graph, nodeId, type, port, kind) || value.startsWith(origin + PREFIX))) {
      throw new Error("Expected a resolved upload or a direct provider media result.");
    }
    const { bytes, mime } = await file(value, kind, active, hostedTransport);
    active.throwIfAborted();
    if (!EXT.has(mime)) throw new Error("This media type cannot be hosted.");
    if (size + bytes.length > MAX_RUN || totalBytes + bytes.length > MAX_TOTAL || files.size >= 64) {
      throw new Error("Temporary media capacity reached. Use smaller files or a shorter workflow.");
    }
    const url = origin + PREFIX + randomBytes(32).toString("hex") + "." + EXT.get(mime);
    // A server-owned deadline and the run's finally block normally release
    // everything sooner. Also bound lifetime when used outside that scope.
    if (!timer) {
      timer = setTimeout(close, DEFAULT_HOSTED_RUN_MS);
      timer.unref();
    }
    const entry = { bytes, mime, expires: performance.now() + DEFAULT_HOSTED_RUN_MS };
    files.set(url, entry);
    live.set(url, entry);
    size += bytes.length;
    totalBytes += bytes.length;
    return url;
  }

  const resolveMedia = url => {
    const entry = files.get(url);
    if (!entry || performance.now() >= entry.expires) return null;
    return "data:" + entry.mime + ";base64," + entry.bytes.toString("base64");
  };

  // Split song and Sound for video measure their input by reading the URL.
  // Avoid a trip through DNS or the public edge, and only read this run's files.
  const wrapFetch = fetch => async (input, init) => {
    const url = String(input?.url ?? input);
    if (!origin || !url.startsWith(origin + PREFIX)) return fetch(input, init);
    const method = init?.method ?? input?.method ?? "GET";
    (init?.signal ?? input?.signal)?.throwIfAborted();
    const range = new Headers(init?.headers ?? input?.headers).get("range");
    const { status, headers, body } = read(files.get(url), method, range);
    return new Response(body, { status, headers });
  };
  return { hostMedia, resolveMedia, wrapFetch, close };
}

const PRIVATE = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'; frame-ancestors 'none'", "Referrer-Policy": "no-referrer" };

function read(entry, method, range) {
  if (!entry || performance.now() >= entry.expires || !["GET", "HEAD"].includes(method)) {
    return { status: 404, headers: PRIVATE };
  }
  const { mime, bytes } = entry, length = bytes.length;
  const headers = { ...PRIVATE, "Content-Type": mime, "Content-Disposition": "attachment", "Accept-Ranges": "bytes" };
  let start = 0, end = length - 1;
  if (range != null) {
    // One range suffices for media readers which probe the end of a file.
    const parts = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(range);
    if (parts) {
      start = parts[1] ? Number(parts[1]) : Math.max(0, length - Number(parts[2]));
      if (parts[1] && parts[2]) end = Math.min(end, Number(parts[2]));
    }
    if (!parts || start > end) return { status: 416, headers: { ...PRIVATE, "Content-Range": "bytes */" + length } };
    headers["Content-Range"] = "bytes " + start + "-" + end + "/" + length;
  }
  headers["Content-Length"] = String(end - start + 1);
  return { status: range == null ? 200 : 206, headers, body: method === "HEAD" ? undefined : bytes.subarray(start, end + 1) };
}

/** Match the operator's origin and the exact opaque path, never a Host header or filesystem path. */
export function serveHostedStage(req, res, origin) {
  const { status, headers, body } = read(live.get(origin + req.url), req.method, req.headers.range);
  res.writeHead(status, headers);
  res.end(body);
}
