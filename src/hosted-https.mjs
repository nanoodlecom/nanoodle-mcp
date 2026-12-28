// Direct HTTPS for checked caller media and endpoints. Never pass the graph's
// options to a network client. Only the server can supply lookup and request.
import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import { isIP } from "node:net";
import { abortable, hostedRunOptions } from "./hosted-run.mjs";

const MiB = 1024 * 1024;
const ORIGIN = "https://mcp.nanoodle.com";
export { ORIGIN as HOSTED_ENDPOINT_ORIGIN };
const ENDPOINT_HEADERS = {
  OPTIONS: {
    origin: ORIGIN,
    "access-control-request-method": "POST",
    "access-control-request-headers": "content-type, x-nanoodle-endpoint",
  },
  POST: { origin: ORIGIN, "content-type": "application/json", "x-nanoodle-endpoint": "1" },
};
const pins = new WeakMap();
class HostedHttpsError extends Error {}

export function hostedUrl(raw) {
  if (raw instanceof URL) raw = raw.href;
  const invalid = () => new HostedHttpsError("Use a public HTTPS URL on port 443 with a simple path and no credentials, query or fragment.");
  if (typeof raw !== "string" || raw.length > 2048) throw invalid();
  // Inspect the literal path before URL can normalize slashes or dot segments.
  const parts = /^https:\/\/([a-z0-9.-]+)(?::443)?(\/[a-z0-9._~/-]*)?$/i.exec(raw);
  if (!parts) throw invalid();
  const host = parts[1].toLowerCase(), path = parts[2] ?? "/";
  const labels = host.split(".");
  if (host.length > 253 || labels.length < 2 || isIP(host) ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      !/^[a-z]{2,63}$/.test(labels.at(-1)) ||
      /\.(localhost|local|internal|lan|onion|arpa)$/.test(host) ||
      path.includes("//") || path.split("/").some(piece => piece === "." || piece === "..")) throw invalid();
  let url;
  try { url = new URL(raw); } catch { throw invalid(); }
  if (url.hostname !== host || url.pathname !== path) throw invalid();
  return url;
}

function limit(value, ceiling) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling) throw new HostedHttpsError("Invalid HTTPS request limit.");
  return value;
}

function deadline(timeoutMs, ceiling) {
  return performance.now() + limit(timeoutMs ?? ceiling, ceiling);
}

async function bounded(end, signal, work) {
  const parent = hostedRunOptions({ signal }).signal;
  const timeout = new AbortController();
  const error = new HostedHttpsError("HTTPS request timed out.");
  const active = parent ? AbortSignal.any([parent, timeout.signal]) : timeout.signal;
  const check = () => {
    active.throwIfAborted();
    if (performance.now() >= end) throw error;
  };
  const timer = setTimeout(() => timeout.abort(error), Math.max(1, Math.ceil(end - performance.now())));
  try {
    check();
    const result = await abortable(work(active, check), active);
    check();
    return result;
  } catch (e) {
    active.throwIfAborted();
    // Never copy a URL, a DNS reply or a remote error body into a receipt.
    if (e instanceof HostedHttpsError) throw e;
    throw new HostedHttpsError("The public HTTPS request failed.");
  } finally { clearTimeout(timer); }
}

// An absolute DNS name avoids suffix searches on the host's private network.
const lookupAll = host => dnsLookup(host + ".", { all: true, verbatim: true });

async function resolve(url, lookup = lookupAll) {
  const answers = await lookup(url.hostname);
  // subnano imports the tool registry, which also loads hosted input rules.
  // Share its address policy without a registry cycle at module startup.
  const { isBlockedIp } = await import("./subnano.mjs");
  const addresses = (Array.isArray(answers) ? answers : [answers]).map(a => typeof a === "string" ? a : a?.address);
  for (const ip of addresses) {
    // Accept native public unicast only. Do not route through a mapped,
    // translated, scoped or tunnelled address.
    if (typeof ip !== "string" || !isIP(ip) || ip.includes("%") || isBlockedIp(ip) ||
        (isIP(ip) === 6 && (!/^[23]/.test(ip) || /^2002:/i.test(ip)))) {
      throw new HostedHttpsError("HTTPS requires a public address for every DNS answer.");
    }
  }
  if (!addresses.length) throw new HostedHttpsError("No public HTTPS address found.");
  return addresses[0];
}

// Hold the same URL and address through OPTIONS and the one approved POST.
// A caller cannot construct or mutate the destination by supplying an object.
export async function pinHostedUrl(raw, { lookup, signal, timeoutMs } = {}) {
  const url = hostedUrl(raw), end = deadline(timeoutMs, 15_000);
  const preflightEnd = Math.min(end, performance.now() + 5_000);
  const ip = await bounded(preflightEnd, signal, () => resolve(url, lookup));
  const target = Object.freeze({});
  pins.set(target, { url, ip, end, preflightEnd, signal, next: "OPTIONS" });
  return target;
}

export async function hostedGet(raw, opts) {
  return get(hostedUrl(raw), opts);
}

// Only for an output attributed to a provider by the staging code. A signed
// download link needs its original query bytes. No option on a caller's GET
// or endpoint can enable this. Never include the link in diagnostics.
export async function hostedProviderGet(raw, opts) {
  if (raw instanceof URL) raw = raw.href;
  const invalid = () => new HostedHttpsError("Invalid provider download URL.");
  if (typeof raw !== "string" || raw.length > 2048 + 1 + 4096) throw invalid();
  const index = raw.indexOf("?");
  if (index < 0) return hostedGet(raw, opts);
  const url = hostedUrl(raw.slice(0, index));
  const query = raw.slice(index);
  if (query.length > 4097 || !/^\?[a-zA-Z0-9\-._~!$&()*+,;=:@/?%\[\]]+$/.test(query)) throw invalid();
  url.search = query;
  if (url.search !== query) throw invalid();
  return get(url, opts);
}

async function get(url, { lookup, signal, timeoutMs, maxBytes = 4 * MiB, request } = {}) {
  const end = deadline(timeoutMs, 20_000);
  limit(maxBytes, 16 * MiB);
  return bounded(end, signal, async (active, check) => {
    const ip = await resolve(url, lookup);
    check();
    return exchange({ url, ip, end, method: "GET", request, signal: active, check, maxBytes });
  });
}

export async function hostedOptions(target, opts = {}) {
  const answer = await endpoint(target, "OPTIONS", opts);
  pins.get(target).next = "POST";
  return answer;
}

export async function hostedPost(target, opts = {}) {
  return endpoint(target, "POST", opts);
}

async function endpoint(target, method, { body, headers, signal, timeoutMs, maxBytes = 4 * MiB, request }) {
  const pin = pins.get(target);
  if (pin?.next !== method) throw new HostedHttpsError("The endpoint needs a fresh HTTPS preflight.");
  pin.next = null;
  const end = method === "POST" ? Math.min(pin.end, deadline(timeoutMs, 15_000))
    : Math.min(pin.preflightEnd, deadline(timeoutMs, 5_000));
  if (headers && Object.entries(headers).some(([name, value]) => ENDPOINT_HEADERS[method][name.toLowerCase()] !== value)) {
    throw new HostedHttpsError("Only the fixed endpoint headers are allowed.");
  }
  if (method === "POST") {
    limit(maxBytes, 4 * MiB);
    if (typeof body !== "string" || !body || Buffer.byteLength(body) > 4 * MiB) {
      throw new HostedHttpsError("Expected a JSON body of at most 4 MiB.");
    }
    try { JSON.parse(body); } catch { throw new HostedHttpsError("Expected a JSON body."); }
  } else {
    if (body !== undefined) throw new HostedHttpsError("Preflight must not include a body.");
    maxBytes = 8192;
  }
  const parent = signal && pin.signal ? AbortSignal.any([signal, pin.signal]) : signal ?? pin.signal;
  return bounded(end, parent, (active, check) => exchange({
    ...pin, end, method, request, body, maxBytes, signal: active, check,
  }));
}

function directRequest(url, ip, { method, headers, body, signal, register }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      // Connect to the vetted numeric address. Keep the original identity for
      // SNI, certificate verification and Host. No global agent or proxy.
      hostname: ip, family: isIP(ip), port: 443, servername: url.hostname,
      method, path: url.pathname + url.search, headers, signal, agent: false,
      rejectUnauthorized: true, minVersion: "TLSv1.2", maxHeaderSize: 8192,
    }, res => resolve({ status: res.statusCode, headers: res.headersDistinct, stream: res, req }));
    req.on("error", reject);
    register(req);
    req.end(body);
  });
}

const RESPONSE_FIELDS = new Set(["content-type", "content-length", "content-encoding", "content-range",
  "access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"]);

function responseHeaders(raw) {
  const headers = {};
  const fields = raw instanceof Headers ? raw.entries() : Object.entries(raw ?? {});
  for (const [key, entry] of fields) {
    const name = key.toLowerCase();
    if (!RESPONSE_FIELDS.has(name)) continue;
    const value = Array.isArray(entry) && entry.length === 1 ? entry[0] : entry;
    if (Object.hasOwn(headers, name) || typeof value !== "string" || /[\r\n]/.test(value)) {
      throw new HostedHttpsError("Invalid or duplicate HTTPS response header.");
    }
    headers[name] = value.trim();
  }
  if ("content-range" in headers || (headers["content-encoding"] ?? "identity").toLowerCase() !== "identity") {
    throw new HostedHttpsError("HTTPS requires a complete, uncompressed response.");
  }
  return headers;
}

function mediaType(headers, method) {
  const type = headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() ?? "";
  if (method === "OPTIONS") return type;
  if (method === "GET") {
    if (!("content-type" in headers) || type === "application/octet-stream" || type === "model/gltf-binary" ||
        (/^(?:image|audio|video)\/[a-z0-9._+-]+$/.test(type) && !type.endsWith("+xml") && type !== "image/svg")) return type;
  } else if (/^application\/(?:[a-z0-9._+-]+\+)?json$/.test(type) || type === "audio/mpeg" || type === "audio/wav") return type;
  throw new HostedHttpsError("Unsupported HTTPS response content type.");
}

async function readBody(stream, length, maxBytes, check) {
  if (length != null && (!/^(?:0|[1-9][0-9]*)$/.test(length) || Number(length) > maxBytes)) {
    throw new HostedHttpsError("Invalid or oversized HTTPS response length.");
  }
  // Bound the allocation even for streams split into very small chunks.
  let data = Buffer.alloc(Number(length ?? 0)), size = 0;
  for await (const chunk of stream) {
    check();
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (bytes.length > maxBytes - size) throw new HostedHttpsError("HTTPS response exceeds the byte limit.");
    if (length != null && bytes.length > data.length - size) throw new HostedHttpsError("Inconsistent HTTPS response length.");
    if (size + bytes.length > data.length) {
      const grown = Buffer.alloc(Math.min(maxBytes, Math.max(size + bytes.length, data.length * 2, 4096)));
      data.copy(grown);
      data = grown;
    }
    bytes.copy(data, size);
    size += bytes.length;
  }
  if (stream.complete === false || (length != null && size !== Number(length))) {
    throw new HostedHttpsError("Incomplete HTTPS response.");
  }
  return data.subarray(0, size);
}

async function exchange({ url, ip, end, method, request = directRequest, signal, check, body, maxBytes }) {
  const headers = {
    host: url.hostname, connection: "close", "accept-encoding": "identity",
    ...ENDPOINT_HEADERS[method],
    ...(body !== undefined && { "content-length": String(Buffer.byteLength(body)) }),
  };
  let req, response;
  const close = () => {
    response?.stream?.destroy?.();
    (response?.req ?? req)?.destroy?.();
  };
  const register = value => { req = value; if (signal.aborted) close(); };
  signal.addEventListener("abort", close, { once: true });
  try {
    check();
    response = await request(new URL(url.href), ip, {
      method, headers, body, signal, register, timeoutMs: Math.max(1, Math.ceil(end - performance.now())),
    });
    check();
    const { status, stream } = response;
    if (!Number.isInteger(status) || status < 200 || status >= 300 || status === 206 || (method === "GET" && status !== 200)) {
      throw new HostedHttpsError("HTTPS request did not succeed. Redirects are not supported.");
    }
    const fields = responseHeaders(response.headers);
    const contentType = mediaType(fields, method);
    const bytes = await readBody(stream, fields["content-length"], maxBytes, check);
    return { status, headers: fields, contentType, bytes };
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}
