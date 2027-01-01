// Every DNS lookup and HTTP request in this file is a local stand-in.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import https from "node:https";
import { PassThrough, Readable } from "node:stream";
import { before, test } from "node:test";
import { hostedGet, hostedOptions, hostedPost, hostedProviderGet, hostedUrl, pinHostedUrl } from "../src/hosted-https.mjs";
import { withHostedRun } from "../src/hosted-run.mjs";

// Keep loading the shared address policy out of the short fixture deadlines,
// including when running any one cancellation test by name.
before(async () => { await import("../src/subnano.mjs"); });

const link = "https://media.example/picture.png";
const url = "https://endpoint.example/v1/chat";
const v4 = "93.184.216.34", v6 = "2606:4700:4700::1111";
const lookup = async () => [{ address: v4, family: 4 }];
const reply = (body, headers = {}, status = 200) => ({
  status, headers, stream: Readable.from(body == null ? [] : [Buffer.from(body)]),
});
const body = JSON.stringify({ text: "café" });
const origin = "https://mcp.nanoodle.com";
const grant = {
  "access-control-allow-origin": origin, "access-control-allow-methods": "POST",
  "access-control-allow-headers": "content-type, x-nanoodle-endpoint",
};

test("admission accepts public DNS names on standard HTTPS and literal simple paths", () => {
  assert.equal(hostedUrl("https://Media.example:443/foo_1/asset~-2.glb").href, "https://media.example/foo_1/asset~-2.glb");
  assert.equal(hostedUrl("https://assets.example").pathname, "/");
  for (const raw of [
    null, {}, "http://media.example/test", "https://localhost/file", "https://files.local/test", "https://one/file",
    "https://127.0.0.1/image", "https://[::1]/", "https://media.example:8443/",
    "https://name@media.example/", link + "#part", link + "?v=2", link + "\n", link + "/../a",
    link + "/./a", link + "//a", link + "/%20", link + "/a b", link + "x".repeat(2049),
  ]) assert.throws(() => hostedUrl(raw), /public HTTPS/);
});

test("a complete set of public DNS answers is required before either operation", async t => {
  const request = t.mock.fn(() => assert.fail("request made"));
  for (const answers of [[], [null], ["not an address"], ["10.3.2.1"], ["127.0.0.1"], [v4, "::1"],
    [v4, "169.254.9.10"], [v6, "fc00::aa"], ["::ffff:127.0.0.1"], ["192.0.2.1"], ["2001:db8::1"]]) {
    const opts = { lookup: async () => answers, request };
    await assert.rejects(hostedGet(link, opts), /public/);
    await assert.rejects(pinHostedUrl(url, opts), /public/);
  }
  assert.equal(request.mock.callCount(), 0);
});

test("direct HTTPS uses a vetted IP, the original TLS name and a fresh connection", async t => {
  // Exercise the actual request builder without opening a socket.
  const sent = [];
  t.mock.method(https, "request", (options, accept) => {
    const req = new EventEmitter();
    req.destroy = () => { req.destroyed = true; };
    req.end = payload => {
      sent.push({ options, payload, req });
      const res = Readable.from([Buffer.from("bytes")]);
      res.headersDistinct = { "content-type": ["Image/PNG; charset=binary"], "content-length": ["5"], "set-cookie": ["discard"] };
      res.statusCode = 200;
      accept(res);
    };
    return req;
  });
  const resolved = t.mock.fn(async () => [{ address: v6, family: 6 }, { address: v4, family: 4 }]);
  const result = await hostedGet(link, { lookup: resolved, maxBytes: 5 });
  assert.deepEqual(resolved.mock.calls.map(c => c.arguments), [["media.example"]]);
  assert.equal(sent.length, 1);
  const { options, payload, req } = sent[0];
  assert.equal(options.hostname, v6);
  assert.equal(options.family, 6);
  assert.equal(options.servername, "media.example");
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.agent, false);
  assert.equal(options.port, 443);
  assert.equal(options.path, "/picture.png");
  assert.equal(options.method, "GET");
  assert.deepEqual(options.headers, { host: "media.example", connection: "close", "accept-encoding": "identity" });
  assert.equal(payload, undefined);
  assert.ok(req.destroyed);
  assert.equal(result.contentType, "image/png");
  assert.deepEqual(result.bytes, Buffer.from("bytes"));
  assert.equal(result.headers["set-cookie"], undefined);
  const query = "?part=1&sig=fixture%2Btest%2F%3D&part=2+3";
  await hostedProviderGet(link + query, { lookup: resolved, maxBytes: 5 });
  assert.equal(sent[1].options.path, "/picture.png" + query);
  assert.equal(sent[1].options.hostname, v6);
  assert.deepEqual(sent[1].options.headers, options.headers);
});

test("only provider downloads preserve opaque queries and they keep all other transport limits", async t => {
  const query = "?sig=fixture%2Bvalue";
  const request = t.mock.fn(async () => reply("12345"));
  await assert.rejects(hostedGet(link + query, { lookup, request }), /public HTTPS/);
  await assert.rejects(pinHostedUrl(url + query, { lookup }), /public HTTPS/);
  for (const raw of ["http://assets.example/file", "https://user@assets.example/file", "https://assets.example:8080/path",
    link + "/..", link + "#part", link + "?q=two words", link + "?" + "x".repeat(4097)]) {
    await assert.rejects(hostedProviderGet(raw + query, { lookup, request }), /URL/);
  }
  await assert.rejects(hostedProviderGet(link + query, { lookup: async () => ["::1"], request }), /public/);
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(hostedProviderGet(link + query, { lookup, request, maxBytes: 4 }), /byte limit/);
  assert.equal(request.mock.callCount(), 1);
  await assert.rejects(hostedProviderGet(link + query, { lookup, request: async () => reply(null, { location: link }, 302) }), /Redirects/);
  await assert.rejects(hostedProviderGet(link + query, { lookup, request: async target => { throw Error(target.href); } }),
    { message: "The public HTTPS request failed." });
});

test("media types are normalized for validation by the consuming step", async () => {
  for (const type of ["image/jpeg", "audio/wav", "video/mp4", "application/octet-stream", "model/gltf-binary", ""]) {
    const r = await hostedGet(link, { lookup, request: async () => reply("bytes", type ? { "Content-Type": type } : {}) });
    assert.equal(r.contentType, type);
  }
});

test("unsuccessful, encoded, partial, unsupported and oversized replies stop at one request", async t => {
  for (const [response, why] of [
    [reply("moved", { location: "https://other.example/" }, 302), /Redirects/],
    [reply("private details", {}, 401), /did not succeed/],
    [reply("part", {}, 206), /did not succeed/],
    [reply("1234", { "content-encoding": "gzip" }), /uncompressed/],
    [reply("1234", { "content-range": "bytes 0-3/12" }), /complete/],
    [reply("test", { "content-type": "text/html" }), /content type/],
    [reply("test", { "content-type": "image/svg+xml" }), /content type/],
    [reply("test", { "content-type": ["image/png", "image/gif"] }), /duplicate/],
    [reply("1234", { "content-length": "1000" }), /oversized/],
    [reply("1234", { "content-length": "no" }), /length/],
    [reply("123", { "content-length": "4" }), /Incomplete/],
    [reply("1234", { "content-length": "3" }), /Inconsistent/],
    [{ status: 200, stream: Readable.from(["12", "34", "5"]) }, /byte limit/],
  ]) {
    const request = t.mock.fn(async () => response);
    await assert.rejects(hostedGet(link, { lookup, request, maxBytes: 4 }), why);
    assert.equal(request.mock.callCount(), 1);
    assert.ok(response.stream.destroyed);
  }
});

test("OPTIONS and one bounded JSON POST share an address and carry only fixed headers", async t => {
  const resolve = t.mock.fn(lookup);
  const calls = [];
  const request = async (destination, ip, { method, headers, body, timeoutMs }) => {
    assert.ok(timeoutMs > 0 && timeoutMs <= (method === "OPTIONS" ? 5000 : 15_000));
    calls.push({ url: destination.href, ip, method, headers, body });
    destination.pathname = "/ignored";
    if (method === "OPTIONS") return reply(null, grant, 204);
    return reply("{}", { "Access-Control-Allow-Origin": origin, "Content-Type": "application/vnd.example+json; charset=utf-8" });
  };
  const target = await pinHostedUrl(url, { lookup: resolve });
  await assert.rejects(hostedPost(target, { request, body }), /preflight/);
  const options = await hostedOptions(target, { request });
  assert.equal(options.status, 204);
  assert.deepEqual(options.headers, grant);
  const result = await hostedPost(target, { request, body, maxBytes: 2 });
  assert.equal(result.contentType, "application/vnd.example+json");
  assert.equal(result.headers["access-control-allow-origin"], origin);
  assert.equal(result.bytes.toString(), "{}");
  await assert.rejects(hostedPost(target, { request, body }), /preflight/);
  await assert.rejects(hostedOptions(target, { request }), /preflight/);
  assert.equal(resolve.mock.callCount(), 1);
  const common = { host: "endpoint.example", connection: "close", origin, "accept-encoding": "identity" };
  assert.deepEqual(calls, [
    { url, ip: v4, method: "OPTIONS", headers: { ...common, "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, x-nanoodle-endpoint" }, body: undefined },
    { url, ip: v4, method: "POST", headers: { ...common, "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)), "x-nanoodle-endpoint": "1" }, body },
  ]);
});

test("an unsuccessful preflight, bad body or unapproved header cannot send a POST", async t => {
  const request = t.mock.fn(async () => reply("{}", { "content-type": "application/json" }));
  const refused = await pinHostedUrl(url, { lookup });
  await assert.rejects(hostedOptions(refused, { request: async () => reply(null, {}, 403) }), /did not succeed/);
  await assert.rejects(hostedPost(refused, { request, body }), /preflight/);
  await assert.rejects(hostedPost({ url, ip: v4 }, { request, body }), /preflight/);
  for (const [options, reason] of [
    [{ body: "invalid" }, /JSON/],
    [{ body: '"' + "é".repeat(2 * 1024 * 1024) + '"' }, /4 MiB/],
    [{ body, headers: { "x-custom": "value" } }, /fixed/],
    [{ body, headers: { origin: "https://other.example" } }, /fixed/],
    [{ body, maxBytes: 4 * 1024 * 1024 + 1 }, /limit/],
  ]) {
    const target = await pinHostedUrl(url, { lookup });
    await hostedOptions(target, { request: async () => reply(null, grant, 204) });
    await assert.rejects(hostedPost(target, { request, ...options }), reason);
  }
  assert.equal(request.mock.callCount(), 0);
});

test("endpoint replies are JSON or supported audio and have independent size limits", async () => {
  async function post(response) {
    const target = await pinHostedUrl(url, { lookup });
    await hostedOptions(target, { request: async () => reply(null, grant, 204) });
    return hostedPost(target, { body, maxBytes: 4, request: async () => response });
  }
  for (const type of ["application/json", "audio/mpeg", "audio/wav"]) {
    const result = await post(reply("data", { "content-type": type }));
    assert.equal(result.contentType, type);
  }
  await assert.rejects(post(reply("{}", { "content-type": "text/plain" })), /content type/);
  await assert.rejects(post(reply("12345", { "content-type": "application/json" })), /byte limit/);
  await assert.rejects(post(reply(null, { location: link }, 307)), /Redirects/);
});

test("limits apply before dialing and transport errors omit external details", async t => {
  const request = t.mock.fn(async () => { throw Error("remote failure details"); });
  for (const opts of [{ maxBytes: 0 }, { maxBytes: 16 * 1024 * 1024 + 1 }, { timeoutMs: -1 }, { timeoutMs: Infinity }]) {
    await assert.rejects(hostedGet(link, { lookup, request, ...opts }), /limit/);
  }
  assert.equal(request.mock.callCount(), 0);
  await assert.rejects(hostedGet(link, { lookup, request }), { message: "The public HTTPS request failed." });
  assert.equal(request.mock.callCount(), 1);
});

test("when a DNS lookup outlives its caller no request is sent, even after resolution", async t => {
  const request = t.mock.fn(() => assert.fail("late request"));
  const pending = Promise.withResolvers();
  const lookup = t.mock.fn(() => pending.promise);
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(hostedGet(link, { lookup, request, signal: stopped.signal }), { name: "AbortError" });
  assert.equal(lookup.mock.callCount(), 0);
  await assert.rejects(hostedGet(link, { lookup, request, timeoutMs: 10 }), /timed out/);
  pending.resolve([v4]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(request.mock.callCount(), 0);
});

// The transport checks both a timer and a monotonic deadline. Advance them
// together only after the operation under test has started.
function deadlineClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  return ms => { now += ms; t.mock.timers.tick(ms); };
}

test("the deadline closes a registered request and any response that arrives late", async t => {
  const tick = deadlineClock(t);
  const registered = Promise.withResolvers(), pending = Promise.withResolvers();
  const req = new PassThrough();
  const answer = reply("late", {});
  const request = async (_url, _ip, opts) => {
    opts.register(req);
    registered.resolve();
    return pending.promise;
  };
  const task = hostedGet(link, { lookup, request, timeoutMs: 25 });
  await registered.promise;
  tick(24);
  assert.equal(req.destroyed, false);
  tick(1);
  await assert.rejects(task, /timed out/);
  assert.ok(req.destroyed);
  pending.resolve(answer);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(answer.stream.destroyed);
});

test("an explicit cancellation or the enclosing run deadline stops a pending read", async t => {
  const tick = deadlineClock(t);
  for (const reason of ["caller", "run"]) {
    const controller = new AbortController(), req = new PassThrough();
    const started = Promise.withResolvers();
    const stream = new Readable({ read() { started.resolve(); } });
    const request = async () => ({ status: 200, stream, req });
    const task = () => hostedGet(link, { lookup, request, signal: controller.signal });
    const pending = reason === "caller" ? task() : withHostedRun(task, 30);
    await started.promise;
    if (reason === "run") tick(29);
    assert.equal(req.destroyed, false);
    assert.equal(stream.destroyed, false);
    if (reason === "caller") controller.abort();
    else tick(1);
    await assert.rejects(pending, reason === "caller" ? { name: "AbortError" } : { code: "HOSTED_RUN_TIMEOUT" });
    assert.ok(req.destroyed);
    assert.ok(stream.destroyed);
  }
});

test("the pin's cancellation and deadline survive between OPTIONS and POST", async t => {
  const tick = deadlineClock(t);
  const request = t.mock.fn(() => assert.fail("late POST"));
  for (const reason of ["caller", "timeout"]) {
    const controller = new AbortController();
    const target = await pinHostedUrl(url, { lookup, signal: controller.signal, timeoutMs: 40 });
    await hostedOptions(target, { request: async () => reply(null, grant, 204) });
    if (reason === "caller") controller.abort();
    else tick(40);
    await assert.rejects(hostedPost(target, { request, body }), reason === "caller" ? { name: "AbortError" } : /timed out/);
  }
  assert.equal(request.mock.callCount(), 0);
});
