/**
 * Caller uploads on a hosted workflow. Validate defaults and runtime values
 * at quote time without fetching anything. Resolve public links once, under
 * the server's transport rules, before the SDK or any model sees the graph.
 */
import { Workflow } from "nanoodle";
import { keyedInputs, matchInputs } from "./workflow-inputs.mjs";
import { hostedUrl, hostedGet } from "./hosted-https.mjs";

const sdk = name => import(new URL(`./${name}.mjs`, import.meta.resolve("nanoodle")));
const [{ headerSize }, { unpackGlb }, { optionalNode }, { animationSource }] = await Promise.all(
  ["picture-size", "gltf-scene", "graph", "animated"].map(sdk)
);

const [{ faceFile }, { proposal }, { readRig }] = await Promise.all(
  ["face/file", "face/fit", "face/rig"].map(sdk)
);

const [{ modelFile }, { survey }, { readRig: readBodyRig }] = await Promise.all(
  ["humanoid/file", "humanoid/fit", "humanoid/rig"].map(sdk)
);

const SOURCES = new Map([
  ["upload", { image: "image" }],
  ["aupload", { audio: "audio" }],
  ["vupload", { video: "video" }],
  ["mupload", { model: "model3d" }],
  ["dupload", { document: "document" }],
  ["inpaint", { image: "image", mask: "image" }],
]);
const linkField = type => SOURCES.has(type) && type !== "inpaint" && type !== "dupload";
export const isHostedSource = (type, field) =>
  Object.hasOwn(SOURCES.get(type) ?? {}, field) || (field === "url" && linkField(type));

const MiB = 1024 * 1024;
const MAX_BYTES = { image: 3 * MiB, audio: 16 * MiB, video: 16 * MiB, model3d: 16 * MiB, document: MiB };
const TOTAL = 20 * MiB;
const MAX_TEXT = 64 * 1024;

/**
 * What a caller's media is, read from its first bytes, or null. Only real
 * image, audio and video containers are recognised (and, for a 3D model
 * input, a binary glTF): never a playlist, SVG, HTML, text or anything else
 * ffmpeg would read as a script or a list of other files. The library hands
 * a caller's media to ffmpeg on this machine for some steps, and ffmpeg picks
 * how to read a file from its content and its name, so bytes that are not one
 * of these containers could make it open other files on this server (an HLS
 * playlist naming them). The type returned is the bytes', never one a far end
 * or a data: URL claimed. ID3 tags are skipped as ffmpeg skips them, so a
 * playlist behind one is not taken for an MP3.
 */
export function callerMediaType(bytes, kind) {
  const b = bytes;
  const at = (off, s) => {
    if (b.length < off + s.length) return false;
    for (let i = 0; i < s.length; i++) if (b[off + i] !== s.charCodeAt(i)) return false;
    return true;
  };
  if (kind === "model3d") return at(0, "glTF") && b.length >= 12 ? "model/gltf-binary" : null;
  if (at(0, "\x89PNG\r\n\x1a\n")) return "image/png";
  if (at(0, "\xff\xd8\xff")) return "image/jpeg";
  if (at(0, "GIF87a") || at(0, "GIF89a")) return "image/gif";
  if (at(0, "RIFF") && at(8, "WEBP")) return "image/webp";
  if (at(0, "RIFF") && at(8, "WAVE")) return "audio/wav";
  if (at(0, "OggS")) return "audio/ogg";
  if (at(0, "fLaC")) return "audio/flac";
  if (at(0, "\x1a\x45\xdf\xa3")) return "video/webm";
  if (at(4, "ftyp") && b.length >= 12) {
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (["M4A ", "M4B ", "M4P ", "F4A "].includes(brand)) return "audio/mp4";
    if (["avif", "avis"].includes(brand)) return "image/avif";
    if (["heic", "heix", "heim", "heis", "hevc", "hevx", "mif1", "msf1"].includes(brand)) return "image/heic";
    return brand === "qt  " ? "video/quicktime" : "video/mp4";
  }
  let i = 0;
  while (at(i, "ID3") && b.length >= i + 10) {
    i += 10 + ((b[i + 6] & 0x7f) << 21 | (b[i + 7] & 0x7f) << 14 | (b[i + 8] & 0x7f) << 7 | (b[i + 9] & 0x7f)) + (b[i + 5] & 0x10 ? 10 : 0);
  }
  // An MPEG audio frame (MP3) or an ADTS frame (AAC) must follow.
  if (b.length >= i + 2 && b[i] === 0xff && (b[i + 1] & 0xe0) === 0xe0) return (b[i + 1] & 0xf6) === 0xf0 ? "audio/aac" : "audio/mpeg";
  return null;
}

// File names and metadata are not evidence of a media type. The small
// aliases here cover browser and editor exports of the same containers.
const ALIASES = new Map([
  ["image/jpg", "image/jpeg"], ["image/heif", "image/heic"],
  ["audio/mp3", "audio/mpeg"], ["audio/x-wav", "audio/wav"], ["audio/wave", "audio/wav"],
  ["audio/x-m4a", "audio/mp4"], ["audio/x-flac", "audio/flac"], ["application/ogg", "audio/ogg"],
  ["video/x-matroska", "video/webm"], ["video/mov", "video/quicktime"],
]);
const invalid = message => { throw new Error(message); };

// A GLB must be self-contained. Do not hand an embedded reference to a
// renderer, even if its host would normally disallow external downloads.
function checkMesh(bytes, { animate, fit, sync, standing, bodyRig }) {
  let contents;
  try {
    contents = unpackGlb(bytes);
    const { json } = contents;
    if (json?.asset?.version !== "2.0") throw new Error();
    // The SDK and the browser must agree on the sole JSON chunk.
    if (bytes.readUInt32LE(16) !== 0x4e4f534a) throw new Error();
    const bin = 20 + bytes.readUInt32LE(12);
    if (bin !== bytes.length && (bytes.readUInt32LE(bin + 4) !== 0x004e4942 ||
      bin + 8 + bytes.readUInt32LE(bin) !== bytes.length)) throw new Error();
    const todo = [json];
    while (todo.length) {
      const item = todo.pop();
      if (Object.hasOwn(item, "uri")) throw new Error();
      for (const value of Object.values(item)) if (value && typeof value === "object") todo.push(value);
    }
  } catch { invalid("Use a self-contained GLB v2 file with embedded buffers and images."); }
  if (animate) animationSource(contents);
  if (standing) survey(modelFile(bytes));
  if (bodyRig) readBodyRig(modelFile(bytes, true));
  if (fit || sync) {
    const file = faceFile(bytes);
    if (fit) proposal(file);
    if (sync) readRig(file);
  }
}

export function hostedMediaType(bytes, kind, declared, checks = {}) {
  if (!bytes.length || bytes.length > MAX_BYTES[kind]) invalid("The uploaded file is empty or too large.");
  const type = callerMediaType(bytes, kind);
  if (!type || (kind !== "model3d" && !type.startsWith(kind + "/")))
    invalid("The file is not a supported " + kind + " container. Check the actual file type.");
  if (declared && declared !== "application/octet-stream" && (ALIASES.get(declared) ?? declared) !== type)
    invalid("The declared media type does not match the file.");
  if (kind === "model3d") checkMesh(bytes, checks);
  if (kind === "audio" && checks.sync && bytes.length > 12 * MiB)
    invalid("Give Lip Sync 3D a voice recording up to 12 MiB.");
  if (kind === "image" && type !== "image/heic" && type !== "image/avif") {
    const size = headerSize(bytes);
    if (!size || size.w > 16384 || size.h > 16384 || size.w * size.h > 32 * 1024 * 1024)
      invalid("Use a readable image up to 32 megapixels with sides no longer than 16384 pixels.");
  }
  return type;
}

function documentType(bytes, type) {
  if (type === "application/pdf") {
    if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) invalid("Use a PDF file with a valid PDF header.");
  } else {
    if (!["text/plain", "text/csv", "text/markdown"].includes(type)) invalid("Use a PDF, TXT, Markdown or CSV document.");
    if (bytes.length > MAX_TEXT) invalid("A text document may contain up to 64 KiB.");
    let text;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { /* refused below */ }
    if (!text?.trim() || text.includes("\0")) invalid("Use a non-empty UTF-8 text document without null bytes.");
  }
  return type;
}

// Validate before decode, including base64 padding. Node's permissive
// decoder skips malformed bytes that the SDK or another client may reject.
function source(value, kind, { urlField = false, ...checks } = {}) {
  if (value == null) return null;
  if (typeof value !== "string") invalid("An upload must be a string.");
  const raw = value.trim();
  if (!raw) return null;
  if (kind !== "document" && /^https:\/\//i.test(raw)) return { url: hostedUrl(raw).href };
  if (urlField || !/^data:/i.test(raw)) invalid(kind === "document"
    ? "Use an inline base64 data: URL for a document."
    : "Use a base64 data: URL or a public HTTPS URL. A hosted workflow cannot read a file path.");
  const comma = raw.indexOf(",");
  const header = comma > 0 && comma <= 1024 && /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+)(?:;name=([^;,\s]*))?;base64$/i.exec(raw.slice(0, comma));
  if (!header) invalid("Use a base64 data: URL with a media type.");
  const encoded = raw.slice(comma + 1);
  if (encoded.length > 4 * Math.ceil(MAX_BYTES[kind] / 3)) invalid("The uploaded file is too large.");
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.length > MAX_BYTES[kind] || bytes.toString("base64") !== encoded)
    invalid("Use a complete, non-empty file with standard base64 encoding.");
  const declared = header[1].toLowerCase();
  const mime = kind === "document" ? documentType(bytes, declared) : hostedMediaType(bytes, kind, declared, checks);
  let name = "";
  if (kind === "document" && header[2]) {
    let decoded;
    try { decoded = decodeURIComponent(header[2]); } catch { invalid("Use a valid document file name."); }
    if (/[\\/\p{C}]/u.test(decoded) || [...decoded].length > 100) invalid("Use a short document file name without a folder.");
    name = ";name=" + encodeURIComponent(decoded);
  }
  return { inline: "data:" + mime + name + ";base64," + encoded, mime, size: bytes.length };
}

// Resolve with the MCP's schema keys and friendly aliases. A field named
// "image" on an unrelated step must never earn a larger input allowance.
function bindings(graph, inputs) {
  const present = graph.nodes.some(node => SOURCES.has(node?.type));
  const result = new Map();
  if (!present || !inputs || !Object.keys(inputs).length) return result;
  // As in resolveInputs, derive keys before the catalog is attached.
  // A catalog can add a Model 3D input and rename a later "Image" key.
  const workflow = new Workflow(graph, { apiKey: null, quiet: true });
  const nodes = new Map(workflow.graph.nodes.map(n => [n.id, n]));
  const { assignments, duplicates } = matchInputs(keyedInputs(workflow), inputs);
  const names = Object.keys(inputs);
  for (const [{ inp, safe }, { value }] of assignments) {
    if (!isHostedSource(nodes.get(inp.nodeId)?.type, inp.field)) continue;
    const aliases = new Set([safe.toLowerCase(), inp.key.toLowerCase()]);
    const keys = names.filter(name => aliases.has(name.trim().toLowerCase()));
    if (!result.has(inp.nodeId)) result.set(inp.nodeId, new Map());
    result.get(inp.nodeId).set(inp.field, { keys, value });
  }
  if (duplicates.some(({ inp }) => isHostedSource(nodes.get(inp.nodeId)?.type, inp.field)))
    invalid("Conflicting values were supplied for the same uploaded file.");
  return result;
}

/** Exact caller keys eligible for separate media limits. */
export function hostedInputKeys(graph, inputs) {
  const keys = new Set();
  try {
    for (const fields of bindings(graph, inputs).values())
      for (const entry of fields.values()) for (const name of entry.keys) keys.add(name);
  } catch { /* no exemption for an invalid graph or ambiguous input */ }
  return keys;
}

function plan(graph, { inputs = {} } = {}) {
  const refusals = [], uploads = [];
  let supplied;
  try { supplied = bindings(graph, inputs); }
  catch {
    return { refusals: [{ code: "BAD_INPUTS", message: "Check the uploaded file inputs for conflicting names or values." }] };
  }
  // Validate the effective file against every connected consumer before any
  // paid step. An unwired upload or an overridden default only needs to be a valid container.
  const types = new Map(graph.nodes.map(n => [n.id, n.type]));
  const checksBySource = new Map();
  for (const link of graph.links ?? []) {
    const { from, to } = link ?? {};
    if (!from || !to) continue;
    const model = types.get(from.node) === "mupload" && from.port === "model" && to.port === "mesh";
    const audio = types.get(from.node) === "aupload" && from.port === "audio" && to.port === "audio";
    if (!model && !audio) continue;
    const checks = checksBySource.get(from.node) ?? {};
    const target = types.get(to.node);
    if (model && target === "animated") checks.animate = true;
    if (model && target === "facerig") checks.fit = true;
    if (model && (target === "localskeleton" || target === "skeleton")) checks.standing = true;
    if (model && target === "moveset") checks.bodyRig = true;
    if (target === "lipsync3d") checks.sync = true;
    checksBySource.set(from.node, checks);
  }
  let total = 0;
  for (const node of graph.nodes) {
    const { id, type, fields = {} } = node;
    if (!SOURCES.has(type)) continue;
    for (const [field, kind] of Object.entries(SOURCES.get(type))) {
      const suppliedField = supplied.get(id)?.get(field);
      try {
        // Validate defaults even when overridden. Resolve only the effective
        // input: an unused saved link must never trigger a download.
        const fallback = linkField(type) ? source(fields.url, kind, { urlField: true }) : null;
        const checks = checksBySource.get(id);
        if (suppliedField && typeof suppliedField.value !== "string") invalid("An upload must be a string.");
        const override = suppliedField && source(suppliedField.value, kind, checks);
        const useSaved = !override && !(suppliedField && optionalNode(node));
        const saved = source(fields[field], kind, useSaved ? checks : undefined) ?? fallback;
        const active = useSaved ? saved : override;
        const wired = type === "inpaint" && graph.links?.some(l => l.to.node === id && l.to.port === field);
        if (!active && !wired && (type === "inpaint" || !optionalNode(node))) {
          const formats = kind === "document" ? "a base64 PDF, TXT, Markdown or CSV data URL"
            : "a typed base64 data URL or a public HTTPS link";
          invalid("Supply the " + field + " input as " + formats + (type === "inpaint" ? ", or wire an upstream image." : "."));
        }
        if (active?.mime === "application/pdf" && graph.links?.some(link => link.from.node === id))
          invalid("Return a PDF as a file only. For a downstream step use a TXT, Markdown or CSV document.");
        total += active?.size ?? 0;
        uploads.push({ id, field, kind, type, active, checks, keys: suppliedField?.keys ?? [] });
      } catch (error) {
        refusals.push({ code: "UNSAFE_FIELD", nodeId: id, type, message: type + "." + field + " — " + error.message });
      }
    }
  }
  if (total > TOTAL) refusals.push({ code: "INPUTS_TOO_LARGE", message: "Uploaded files together may contain up to 20 MiB." });
  return { refusals, uploads, total };
}

/** Synchronous and side-effect free: price and guide calls never fetch a file. */
export function hostedInputRefusals(graph, options) {
  return plan(graph, options).refusals;
}

/** Build a private copy for this run. Both the graph and explicit inputs
 * must be clean: the SDK may fall back to saved values for a blank input.
 * Transport injection is a server option, never a tool argument. */
export async function hydrateHostedInputs(graph, { inputs = {}, signal, hostedTransport } = {}) {
  const { refusals, uploads, total } = plan(graph, { inputs });
  if (refusals.length) invalid(refusals[0].message);
  if (!uploads.length) return { graph, inputs };
  const nodes = graph.nodes.map(n => SOURCES.has(n.type) ? { ...n, fields: { ...n.fields } } : n);
  const byId = new Map(nodes.map(n => [n.id, n]));
  const args = new Map(Object.entries(inputs));
  const downloads = new Map();
  let room = TOTAL - total;
  for (const { id, field, kind, type, active, checks, keys } of uploads) {
    signal?.throwIfAborted();
    const fields = byId.get(id).fields;
    if (linkField(type)) delete fields.url;
    let value = active?.inline ?? "";
    if (active?.url) {
      if (!room) invalid("Uploaded files together may contain up to 20 MiB.");
      if (!downloads.has(active.url)) {
        const result = await hostedGet(active.url, {
          lookup: hostedTransport?.lookup, request: hostedTransport?.request,
          signal, maxBytes: Math.min(room, MAX_BYTES[kind]),
        });
        downloads.set(active.url, result);
      }
      const { bytes, contentType } = downloads.get(active.url);
      const mime = hostedMediaType(bytes, kind, contentType, checks);
      room -= bytes.length;
      if (room < 0) invalid("Uploaded files together may contain up to 20 MiB.");
      value = "data:" + mime + ";base64," + bytes.toString("base64");
    }
    fields[field] = value;
    for (const key of keys) args.set(key, value);
  }
  return { graph: { ...graph, nodes }, inputs: Object.fromEntries(args) };
}
