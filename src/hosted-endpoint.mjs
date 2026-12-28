// A hosted custom endpoint is a call to an opted-in service, independent of
// the model client. Its requests never enter the provider or wallet transport.
import { NODE_TYPES, displayName } from "nanoodle";
import { hostedUrl, pinHostedUrl, hostedOptions, hostedPost, HOSTED_ENDPOINT_ORIGIN } from "./hosted-https.mjs";
import { hostedMediaType } from "./hosted-inputs.mjs";
import { currentProviderStep, currentProviderType } from "./provider-costs.mjs";
import { NANOGPT_API_ORIGIN } from "./nanogpt-origin.mjs";

const { endpointResolveTarget, endpointRequestBody } = await import(new URL("./endpoint.mjs", import.meta.resolve("nanoodle")));
const MAX_ENDPOINTS = 4, MAX_BYTES = 4 * 1024 * 1024;
const MEDIA = { chat: ["image", "audio"], image: ["image"], audio: ["audio"], video: ["image", "video"], json: ["image", "video", "audio"] };
const UPLOAD = { image: "upload", video: "vupload", audio: "aupload" };
const approved = new WeakMap();

function refused(message) {
  throw Object.assign(new Error(message), { code: "UNSAFE_ENDPOINT" });
}

function targetFor(node, graph, baseUrl) {
  const f = node.fields ?? {}, mode = f.mode ?? "chat";
  if (typeof mode !== "string" || !Object.hasOwn(MEDIA, mode)) {
    refused("Use a fixed endpoint mode of chat, json, image, audio or video.");
  }
  if ((f.auth != null && f.auth !== "") || Object.keys(f).some(key => /^(?:authorization|headers?|cookies?|api[_-]?key|method|body)$/i.test(key))) {
    refused("Hosted endpoints cannot use credentials, custom headers or request overrides.");
  }
  if (["system", "model", "size", "prompt"].some(key => f[key] != null && typeof f[key] !== "string")) {
    refused("Endpoint settings must be text.");
  }
  let url;
  try { url = hostedUrl(f.url); } catch {
    refused("Set the endpoint URL to a public HTTPS host on port 443 with a simple path and no credentials, query or fragment.");
  }
  const resolved = endpointResolveTarget(node);
  if (resolved.url !== f.url || resolved.mode !== mode) refused("Set the endpoint URL and mode separately, without a route override.");
  const provider = new URL(baseUrl || NANOGPT_API_ORIGIN).hostname;
  if (url.hostname === provider || /(^|\.)nano-gpt\.com$/.test(url.hostname)) {
    refused("A hosted endpoint must be separate from the model provider.");
  }
  const media = new Set();
  for (const { from, to } of graph.links ?? []) {
    if (to?.node !== node.id || ["text", "prompt", "runIf"].includes(to.port)) continue;
    const kind = to.port;
    if (!MEDIA[mode].includes(kind) || from?.port !== kind ||
        graph.nodes.find(n => n.id === from.node)?.type !== UPLOAD[kind] || media.has(kind)) {
      refused("Wire only text, a prompt, or one matching upload per supported media port into a hosted endpoint. Keep the destination and settings fixed.");
    }
    media.add(kind);
  }
  return { id: String(node.id), url: url.href, mode, media, fields: { model: f.model, system: f.system, size: f.size } };
}

function admission(graph, { baseUrl } = {}) {
  const targets = new Map(), problems = [];
  let count = 0;
  for (const node of graph.nodes ?? []) {
    if (node?.type !== "endpoint") continue;
    try {
      if (++count > MAX_ENDPOINTS) refused("A hosted workflow may have at most four custom endpoints.");
      const target = targetFor(node, graph, baseUrl);
      if (node.id == null || !target.id || targets.has(target.id)) refused("Each endpoint needs a distinct step ID.");
      targets.set(target.id, target);
    } catch (e) {
      const name = String(displayName(node));
      const shown = name.length > 200 ? name.slice(0, 199).replace(/[\ud800-\udbff]$/, "") + "…" : name;
      const reason = e?.code === "UNSAFE_ENDPOINT" ? e.message : "Invalid hosted endpoint configuration.";
      problems.push({ code: "UNSAFE_ENDPOINT", type: "endpoint", nodeId: node.id,
        message: `node "${shown}" (endpoint): ${reason}` });
    }
  }
  return { targets, problems };
}

/** Quote-time admission is local. Even OPTIONS is an execution-time action. */
export const hostedEndpointProblems = (graph, options) => admission(graph, options).problems;

function endpoints(graph, options) {
  const { targets, problems } = admission(graph, options);
  if (problems.length) refused(problems[0].message);
  return targets;
}

function checkOrigin(headers) {
  if (!["*", HOSTED_ENDPOINT_ORIGIN].includes(headers["access-control-allow-origin"])) {
    refused("The endpoint must allow the Nanoodle MCP origin or public access.");
  }
}

async function authorize(target, { lookup, request, signal }) {
  const started = performance.now();
  const pin = await pinHostedUrl(target.url, { lookup, signal });
  const { headers } = await hostedOptions(pin, { signal, request });
  checkOrigin(headers);
  const list = name => (headers[name] ?? "").split(",").map(value => value.trim());
  const names = list("access-control-allow-headers").map(value => value.toLowerCase());
  if (!list("access-control-allow-methods").includes("POST") ||
      !names.includes("content-type") || !names.includes("x-nanoodle-endpoint")) {
    refused("The endpoint must explicitly allow POST with Content-Type and X-Nanoodle-Endpoint in its OPTIONS response.");
  }
  return { pin, started, url: target.url };
}

/** Check all endpoint owners before starting a mixed run's billable work.
 * A short-lived, single-use handoff avoids an immediate second preflight.
 * Slow upstream work gets a fresh DNS pin and consent at dispatch time. */
export async function endpointPreflight(graph, options = {}) {
  const targets = endpoints(graph, options);
  if (!targets.size || !graph.nodes.some(n => NODE_TYPES[n.type]?.network)) return null;
  // Independent hosts check in parallel. A refused call must not leave any
  // other preflight running after the enclosing workflow has settled.
  const results = await Promise.allSettled([...targets.values()].map(async target => [target.id, await authorize(target, options)]));
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
  const token = Object.freeze({});
  approved.set(token, { grants: new Map(results.map(r => r.value)), lookup: options.lookup, request: options.request });
  return token;
}

// Enforce the same byte/format checks for endpoint output as for caller
// uploads. Never let a URL in a response become an implicit SDK download.
function inline(kind, value, bare = false) {
  const header = !bare && typeof value === "string" && /^data:([a-z]+\/[a-z0-9.+-]+);base64,/.exec(value);
  if ((!bare && !header) || typeof value !== "string") refused("Endpoint media must be inline base64, not a link.");
  const encoded = bare ? value : value.slice(header[0].length);
  const bytes = Buffer.from(encoded, "base64");
  if (!bytes.length || bytes.toString("base64") !== encoded) refused("Invalid base64 endpoint media.");
  const mime = hostedMediaType(bytes, kind, header ? header[1] : undefined);
  return "data:" + mime + ";base64," + encoded;
}

const invalidBody = () => refused("The endpoint request does not match its declared mode or inputs.");

// The pinned SDK sends one canonical object for each mode. Rebuild it
// from declared settings and checked inputs before leaving the server.
// This also catches future SDK additions, extra media and URL fields.
function requestBody(target, body) {
  if (typeof body !== "string" || Buffer.byteLength(body) > MAX_BYTES) refused("Endpoint requests must be JSON of at most 4 MiB.");
  let parsed;
  try { parsed = JSON.parse(body); } catch { invalidBody(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalidBody();
  const { mode, fields, media } = target;
  const input = {};
  const add = (kind, value, bare) => {
    if (!media.has(kind) || Object.hasOwn(input, kind)) invalidBody();
    input[kind] = inline(kind, value, bare);
  };
  if (mode === "chat") {
    const content = Array.isArray(parsed.messages) && parsed.messages.at(-1)?.content;
    if (Array.isArray(content)) {
      input.text = content[0]?.text;
      for (const part of content.slice(1)) {
        if (part?.type === "image_url") add("image", part.image_url?.url);
        else if (part?.type === "input_audio") add("audio", part.input_audio?.data, true);
        else invalidBody();
      }
    } else input.text = content;
  } else {
    input.text = (mode === "json" ? parsed.text : mode === "audio" ? parsed.input : parsed.prompt) ?? "";
    for (const kind of media) {
      const key = mode === "json" ? kind : kind + "DataUrl";
      if (Object.hasOwn(parsed, key)) add(kind, parsed[key]);
    }
  }
  if (typeof input.text !== "string") invalidBody();
  const clean = JSON.stringify(endpointRequestBody(mode, { fields }, input));
  if (clean !== body) invalidBody();
  return clean;
}

function endpointResponse(mode, { bytes, contentType, headers }) {
  checkOrigin(headers);
  if (contentType.startsWith("audio/")) {
    if (mode !== "audio") refused("Expected an endpoint JSON response.");
    const mime = hostedMediaType(bytes, "audio", contentType);
    return new Response(bytes, { headers: { "content-type": mime } });
  }
  let data;
  try { data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { refused("The endpoint returned invalid JSON."); }
  if (mode === "chat") {
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== "string") refused("The chat endpoint must return a text message.");
    return Response.json({ choices: [{ message: { content } }] });
  }
  if (mode === "json") {
    const value = data?.text ?? data?.data;
    if (value == null) refused("The JSON endpoint must return text or data.");
    let text;
    try { text = typeof value === "string" ? value : JSON.stringify(value); }
    catch { refused("The endpoint returned too deeply nested JSON."); }
    return Response.json({ text });
  }
  if (mode === "image") {
    const item = data?.data?.[0];
    if (!Array.isArray(data?.data) || data.data.length !== 1) refused("An image endpoint must return one inline image.");
    const url = item?.b64_json ? inline("image", item.b64_json, true) : inline("image", item?.url);
    return Response.json({ data: [{ url }] });
  }
  const output = data?.data?.output ?? data?.output;
  const value = mode === "audio" ? data?.url ?? data?.audioUrl ?? data?.data?.url ?? data?.data?.audioUrl
    : data?.url ?? data?.videoUrl ?? output?.video?.url ?? output?.url ?? output?.video?.[0]?.url ?? data?.data?.url;
  return Response.json({ url: inline(mode, value) });
}

/** Install outside the provider fetch, once per run. Never reuse the
 * provider's headers, credentials, fetch implementation or redirect logic. */
export function withHostedEndpoints(graph, fetch, { baseUrl, lookup, request, preflight } = {}) {
  const targets = endpoints(graph, { baseUrl });
  if (!targets.size) return fetch;
  const accepted = approved.get(preflight);
  approved.delete(preflight);
  const used = new Set(), urls = new Set([...targets.values()].map(target => target.url));
  return async (input, init = {}) => {
    const href = typeof input === "string" ? input : input?.href ?? input?.url;
    let url;
    try { url = new URL(href).href; } catch { /* an SDK URL will be absolute */ }
    if (currentProviderType() !== "endpoint") {
      if (urls.has(url)) refused("A declared endpoint can only be called by its own step.");
      return fetch(input, init);
    }
    const id = currentProviderStep(), target = targets.get(id);
    if (!target || target.url !== url || used.has(id) || init.method !== "POST" || init.redirect !== "manual") {
      refused("An endpoint can only POST once to its declared URL.");
    }
    used.add(id);
    const headers = new Headers(init.headers);
    if (headers.get("content-type") !== "application/json" || [...headers].length !== 1) invalidBody();
    const { signal } = init;
    signal?.throwIfAborted();
    const body = requestBody(target, init.body);
    let grant = accepted?.lookup === lookup && accepted?.request === request && accepted?.grants.get(id);
    if (!grant || grant.url !== url || performance.now() - grant.started >= 5_000) {
      grant = await authorize(target, { lookup, request, signal });
    }
    const answer = await hostedPost(grant.pin, { request, body, signal });
    return endpointResponse(target.mode, answer);
  };
}
