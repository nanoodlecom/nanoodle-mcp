/**
 * The MCP used to build every Workflow WITHOUT a catalog, which silently disabled
 * every catalog-driven payload limit the nanoodle library applies — a graph asking
 * for 4 variations from a model that returns 1 was sent (and billed) as n:4.
 *
 * These tests pin the fix on both construction sites: hosted graph tools
 * (attachCatalogs / attachEstimates) and the ad-hoc run_noodle share-link path,
 * plus the two ways the fetch must stay out of the run's way when the endpoint
 * misbehaves — a hard timeout, and a negative cache so an outage costs one round
 * trip per minute rather than one per call.
 * Fully offline against a stub NanoGPT — nothing spends money.
 *
 * Each test gets its OWN stub on its own port: the catalog cache is keyed by base
 * URL, so a fresh port is a cold cache and tests can't prime each other.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadTools, attachCatalogs, attachEstimates, editorShareUrl, fetchCatalogs } from "../src/tools.mjs";
import { NANOGPT_API_ORIGIN, NANOGPT_ALTERNATE_ORIGIN } from "../src/nanogpt-origin.mjs";

test("paid catalog lookup fails over between the official public origins", async () => {
  const attempts = [];
  const catalogs = await fetchCatalogs(["chat"], { requireFresh: true, maxAgeMs: 0, fetch: async (url, { headers }) => {
    attempts.push(new URL(url).origin);
    assert.deepEqual(headers, { Accept: "application/json" });
    if (attempts.length === 1) throw new TypeError("fetch failed");
    return Response.json({ data: [{ id: "fixture" }] });
  } });
  assert.deepEqual(attempts, [NANOGPT_API_ORIGIN, NANOGPT_ALTERNATE_ORIGIN]);
  assert.deepEqual(catalogs.chat, [{ id: "fixture" }]);
});

// Reproduce slow detailed pricing without making a network call. The two
// reads share one budget, including the time to read the JSON body.
function delayedCatalog(t, options = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(AbortSignal, "timeout", ms => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(new DOMException("timeout", "TimeoutError")), ms);
    return abort.signal;
  });
  const requests = [];
  const outcome = fetchCatalogs(["chat"], { requireFresh: true, maxAgeMs: 0, ...options,
    fetch: (url, { signal, headers }) => new Promise((resolve, reject) => {
      assert.deepEqual(headers, { Accept: "application/json" });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      requests.push({ url, signal, reply: (id, status = 200) =>
        resolve(Response.json({ data: id ? [{ id }] : [] }, { status })) });
    }),
  });
  const tick = async ms => { t.mock.timers.tick(ms); await new Promise(resolve => setImmediate(resolve)); };
  return { outcome, requests, tick };
}

test("a fast catalog read makes just one request and clears the halfway timer", async t => {
  const { outcome, requests, tick } = delayedCatalog(t);
  requests[0].reply("ready");
  assert.deepEqual((await outcome).chat, [{ id: "ready" }]);
  await tick(8000);
  assert.equal(requests.length, 1);
});

for (const win of [0, 1]) test(`a slow primary and its alternate share one catalog deadline (winner ${win})`, async t => {
  const { outcome, requests, tick } = delayedCatalog(t);
  await tick(3999);
  assert.equal(requests.length, 1);
  await tick(1);
  assert.deepEqual(requests.map(r => r.url), [NANOGPT_API_ORIGIN, NANOGPT_ALTERNATE_ORIGIN]
    .map(host => host + "/api/v1/models?detailed=true"));
  await tick(1500);
  assert.ok(requests.every(r => !r.signal.aborted));
  requests[win].reply("priced");
  assert.deepEqual((await outcome).chat, [{ id: "priced" }]);
  assert.equal(requests[1 - win].signal.aborted, true);
});

for (const status of [200, 503]) test(`an empty alternate (HTTP ${status}) does not mask valid primary prices`, async t => {
  const { outcome, requests, tick } = delayedCatalog(t);
  await tick(4000);
  requests[1].reply(null, status);
  await tick(2900);
  requests[0].reply("fresh");
  assert.deepEqual((await outcome).chat, [{ id: "fresh" }]);
});

test("a stalled pair refuses its caller at 15 s, ends together at 30 s, and never prices against older data", async t => {
  const { outcome, requests, tick } = delayedCatalog(t);
  await tick(4000);
  assert.equal(requests.length, 2);
  await tick(11_000);
  assert.equal((await outcome).chat, undefined);
  assert.ok(requests.every(r => !r.signal.aborted), "the read goes on for the next caller");
  await tick(15_000);
  assert.ok(requests.every(r => r.signal.aborted));
});

test("a priced call waits out an 11 s answer instead of being refused", async t => {
  const { outcome, requests, tick } = delayedCatalog(t);
  await tick(4000);
  await tick(7000);
  requests[0].reply("slow");
  assert.deepEqual((await outcome).chat, [{ id: "slow" }]);
});

/** One catalog host whose clock and answers the test drives; its own base URL, so its own cache. */
let hosts = 0;
function drivenCatalog(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 22) });
  t.mock.method(AbortSignal, "timeout", ms => {
    const abort = new AbortController();
    setTimeout(() => abort.abort(new DOMException("timeout", "TimeoutError")), ms);
    return abort.signal;
  });
  const requests = [], logs = [], baseUrl = `https://slow-catalog-${++hosts}.example`;
  const fetch = (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    requests.push({ signal, reply: (id, status = 200) => resolve(Response.json({ data: [{ id }] }, { status })) });
  });
  const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };
  return { requests, logs, tick: async ms => { t.mock.timers.tick(ms); await settle(); },
    ask: (o = {}) => fetchCatalogs(["chat"], { baseUrl, fetch, log: l => logs.push(l), requireFresh: true, ...o }) };
}

test("a read slower than its caller fills the cache for the next one, and is not remembered as a failure", async t => {
  const { ask, requests, tick, logs } = drivenCatalog(t);
  const first = ask();
  await tick(15_000);
  assert.deepEqual(await first, {}, "no current price: refused, as before");
  assert.match(logs[0], /no response in 15000ms/);
  // The next caller joins the same read and gets its answer.
  const second = ask();
  await tick(2000);
  requests[0].reply("late");
  assert.deepEqual((await second).chat, [{ id: "late" }]);
  assert.deepEqual((await ask()).chat, [{ id: "late" }]);
  assert.equal(requests.length, 1);
});

test("a read that ends in an error after its caller left is remembered as one", async t => {
  const { ask, requests, tick } = drivenCatalog(t);
  const first = ask();
  await tick(15_000);
  await first;
  await tick(15_000);
  assert.equal(requests[0].signal.aborted, true);
  assert.deepEqual(await ask(), {}, "answered at once");
  assert.equal(requests.length, 1, "an outage still costs one read a minute");
});

test("a price in use is read again before five minutes, in the background, and an older one is never served", async t => {
  const { ask, requests, tick } = drivenCatalog(t);
  const first = ask();
  await tick(3000);
  requests[0].reply("a");
  assert.deepEqual((await first).chat, [{ id: "a" }]);
  await tick(27_000);
  await tick(210_000); // four minutes from the start of the first read
  assert.equal(requests.length, 2, "the background read has begun");
  assert.deepEqual((await ask()).chat, [{ id: "a" }], "the copy is still current, so nobody waits");
  await tick(11_000);
  requests[1].reply("b");
  await tick(50_000); // past the first copy's five minutes
  assert.deepEqual((await ask()).chat, [{ id: "b" }], "a slow answer, and no caller waited or was refused");
  assert.equal(requests.length, 2);
  // Later the background read hangs: once the copy is five minutes old it is not used, and the caller is refused.
  await tick(190_000);
  assert.equal(requests.length, 3);
  const stale = ask(); // b is 4 min 11 s old: still current
  assert.deepEqual((await stale).chat, [{ id: "b" }]);
  await tick(50_000);
  const refused = ask();
  await tick(15_000);
  assert.deepEqual(await refused, {});
});

test("the background reads stop once no priced call has used the catalog for half an hour", async t => {
  const { ask, requests, tick } = drivenCatalog(t);
  const first = ask();
  await tick(1000);
  requests[0].reply("0");
  await first;
  let n = 1;
  for (let min = 0; min < 90; min += 0.5) {
    await tick(30_000);
    while (n < requests.length) requests[n].reply(String(n++));
    await tick(0);
  }
  assert.ok(n >= 6 && n <= 9, `${n} reads`);
});

test("prices asked for from now on never join an earlier read", async t => {
  const { ask, requests, tick } = drivenCatalog(t);
  const first = ask(), now = ask({ maxAgeMs: 0 });
  await tick(1000);
  assert.equal(requests.length, 2);
  requests[1].reply("new");
  assert.deepEqual((await now).chat, [{ id: "new" }]);
  requests[0].reply("old");
  await first;
  await tick(1);
  assert.deepEqual((await ask()).chat, [{ id: "new" }], "an older read never replaces a newer one");
});

test("an explicit rate limit never starts the alternate lookup", async t => {
  const { outcome, requests, tick } = delayedCatalog(t);
  requests[0].reply(null, 429);
  assert.equal((await outcome).chat, undefined);
  await tick(8000);
  assert.equal(requests.length, 1);
});

test("a late rate limit on the primary cancels the outstanding alternate", async t => {
  const { outcome, requests, tick } = delayedCatalog(t);
  await tick(4000);
  requests[0].reply(null, 429);
  assert.equal((await outcome).chat, undefined);
  assert.equal(requests[1].signal.aborted, true);
});

test("a custom origin stays private even when it takes more than half the budget", async t => {
  const { outcome, requests, tick } = delayedCatalog(t, { baseUrl: "https://catalog.example" });
  await tick(7000);
  assert.equal(requests.length, 1);
  requests[0].reply("local");
  assert.deepEqual((await outcome).chat, [{ id: "local" }]);
});

/** 1x1 transparent PNG. */
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const MODEL = "test-image-model";

/** A graph whose image node asks for more variations than the model can return. */
const graphJson = (variations) => JSON.stringify({
  v: 1,
  nodes: [
    { id: "n1", type: "text", x: 80, y: 120, fields: { text: "a lighthouse" } },
    { id: "n2", type: "image", x: 420, y: 100, fields: { model: MODEL, variations } },
  ],
  links: [{ id: "l1", from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } }],
});

/** Stub the public catalogs and capture what the SDK sends for each model. */
async function startStub({ catalogStatus = 200, catalogHang = false } = {}) {
  const stub = { imageRequests: [], chatRequests: [], catalogHits: 0 };
  const hung = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);

    if (req.method === "GET" && req.url === "/api/v1/models?detailed=true") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "writer", sampling_parameters: {
        status: "declared", scope: "automatic_routes", supported_parameters: ["temperature"],
        constraints: { temperature: { minimum: 0, maximum: 1 } },
      } }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/v1/chat/completions") {
      stub.chatRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "done" } }], cost: 0.01 }));
      return;
    }
    if (req.method === "GET" && req.url === "/api/v1/image-models") {
      stub.catalogHits++;
      // Accept the connection and never answer — the failure mode a plain
      // `.catch()` doesn't cover and node's fetch has no default deadline for.
      if (catalogHang) { hung.push(res); return; }
      if (catalogStatus !== 200) { res.writeHead(catalogStatus); res.end("nope"); return; }
      res.writeHead(200, { "content-type": "application/json" });
      // max_output_images: 1 is the whole point — the clamp reads it.
      res.end(JSON.stringify({
        data: [{
          id: MODEL,
          name: "Test image model",
          pricing: { per_image: { "1024x1024": 0.01 } },
          supported_parameters: { max_output_images: 1, max_input_images: 1 },
        }],
      }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/images/generations") {
      stub.imageRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }], cost: 0.01 }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "stub: no route for " + req.method + " " + req.url }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  stub.url = `http://127.0.0.1:${server.address().port}`;
  stub.close = async () => {
    for (const res of hung) res.destroy(); // never-answered requests: nothing will ever end them
    const closed = new Promise((r) => server.close(r));
    server.closeAllConnections?.(); // and keep-alive sockets would hold close() open for keepAliveTimeout
    await closed;
  };
  return stub;
}

/**
 * A temp dir holding one graph file, plus a registry pointed at a fresh stub.
 * `catalogTimeoutMs` / `log` go to the registry, everything else to the stub.
 */
async function fixture(variations, { catalogTimeoutMs, log, ...stubOpts } = {}) {
  const stub = await startStub(stubOpts);
  const dir = await mkdtemp(join(tmpdir(), "nd-cat-"));
  const text = graphJson(variations);
  await writeFile(join(dir, "poster.json"), text);
  const registry = await loadTools({ dirs: [dir], apiKey: "test-key", baseUrl: stub.url, outDir: dir, catalogTimeoutMs, log });
  return { dir, text, registry, stub };
}

test("hosted tools and run_noodle both honor the detailed chat temperature limit", async (t) => {
  const stub = await startStub();
  t.after(() => stub.close());
  const dir = await mkdtemp(join(tmpdir(), "nd-chat-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const text = JSON.stringify({ v: 1, links: [], nodes: [
    { id: "n", type: "llm", fields: { model: "writer", prompt: "Hello", temperature: "1.8", maxTokens: "100" } },
  ] });
  await writeFile(join(dir, "ask.json"), text);
  const registry = await loadTools({ dirs: [dir], apiKey: "test-key", baseUrl: stub.url, outDir: dir });
  await attachCatalogs(registry, { baseUrl: stub.url });
  for (const call of [{ name: "ask", arguments: {} }, { name: "run_noodle", arguments: { url: editorShareUrl(text) } }]) {
    const result = await registry.callTool(call);
    assert(!result.isError, call.name);
  }
  assert.deepEqual(stub.chatRequests.map(r => [r.model, r.temperature, r.max_tokens]), [
    ["writer", 1, 100], ["writer", 1, 100],
  ]);
});

test("hosted graph: variations clamp to the catalog's max_output_images", async (t) => {
  const { registry, stub } = await fixture(4);
  t.after(() => stub.close());

  // Control: with no catalog attached, the graph's 4 goes out verbatim — the old behavior.
  await registry.callTool({ name: "poster", arguments: {} });
  assert.equal(stub.imageRequests.length, 1);
  assert.equal(stub.imageRequests[0].n, 4, "unclamped baseline: a catalog-less Workflow sends what the graph asked for");

  // With catalogs attached, the library clamps to what the model can actually return.
  stub.imageRequests.length = 0;
  const catalogs = await attachCatalogs(registry, { baseUrl: stub.url });
  assert.ok(Array.isArray(catalogs.image) && catalogs.image.length, "image catalog loaded");
  assert.equal(registry.tools[0].wf.catalog, catalogs, "the tool's Workflow got the catalog");

  await registry.callTool({ name: "poster", arguments: {} });
  assert.equal(stub.imageRequests.length, 1);
  assert.equal(stub.imageRequests[0].n, 1, "n clamped to max_output_images — no paying for surplus images");
});

test("attachEstimates attaches catalogs too (charge mode gets the clamp)", async (t) => {
  const { registry, stub } = await fixture(4);
  t.after(() => stub.close());

  await attachEstimates(registry, { baseUrl: stub.url });
  assert.ok(registry.catalogs && registry.catalogs.image, "catalogs stashed on the registry");
  assert.equal(registry.tools[0].wf.catalog, registry.catalogs);
  assert.ok(registry.estimates.poster, "still forecasts cost from the same fetch");

  await registry.callTool({ name: "poster", arguments: {} });
  assert.equal(stub.imageRequests[0].n, 1);
});

test("run_noodle: a share link's variations are clamped too", async (t) => {
  const { registry, text, stub } = await fixture(4);
  t.after(() => stub.close());

  await registry.callTool({ name: "run_noodle", arguments: { url: editorShareUrl(text) } });
  assert.equal(stub.imageRequests.length, 1);
  assert.equal(stub.imageRequests[0].n, 1, "the ad-hoc link path builds its Workflow with a catalog");
});

test("run_noodle reuses the cached catalog instead of refetching per call", async (t) => {
  const { registry, text, stub } = await fixture(2);
  t.after(() => stub.close());

  const url = editorShareUrl(text);
  await registry.callTool({ name: "run_noodle", arguments: { url } });
  assert.equal(stub.catalogHits, 1, "first call fetched the catalog");
  await registry.callTool({ name: "run_noodle", arguments: { url } });
  assert.equal(stub.catalogHits, 1, "second call served from cache");
  assert.deepEqual(stub.imageRequests.map((r) => r.n), [1, 1]);
});

test("run_noodle: a catalog endpoint that never answers can't stall the run", async (t) => {
  const lines = [];
  const { registry, text, stub } = await fixture(2, { catalogHang: true, catalogTimeoutMs: 300, log: (l) => lines.push(l) });
  t.after(() => stub.close());

  const t0 = Date.now();
  await registry.callTool({ name: "run_noodle", arguments: { url: editorShareUrl(text) } });
  const ms = Date.now() - t0;

  assert.equal(stub.catalogHits, 1, "the fetch was attempted");
  assert.ok(ms < 3000, `run finished in ${ms}ms — the fetch is abandoned at the timeout, not left hanging`);
  assert.equal(stub.imageRequests.length, 1, "the run still happened");
  assert.equal(stub.imageRequests[0].n, 2, "unclamped, i.e. today's behavior — degraded, not blocked");
  assert.match(lines.join("\n"), /no response in 300ms/, "and the caller hears why the limits are missing");
});

test("a failed catalog is negative-cached: a second run inside the TTL refetches nothing", async (t) => {
  const lines = [];
  const { registry, text, stub } = await fixture(2, { catalogStatus: 503, log: (l) => lines.push(l) });
  t.after(() => stub.close());

  const url = editorShareUrl(text);
  await registry.callTool({ name: "run_noodle", arguments: { url } });
  assert.equal(stub.catalogHits, 1, "first run paid the failing round trip");

  await registry.callTool({ name: "run_noodle", arguments: { url } });
  assert.equal(stub.catalogHits, 1, "second run inside the failure TTL didn't retry — an outage isn't billed per call");
  assert.equal(lines.length, 1, "and doesn't repeat the same warning every run");
  assert.deepEqual(stub.imageRequests.map((r) => r.n), [2, 2], "both runs completed, unclamped");
});

test("an unreachable catalog is best-effort: the run still happens, unclamped", async (t) => {
  const { registry, stub } = await fixture(3, { catalogStatus: 503 });
  t.after(() => stub.close());

  const lines = [];
  const catalogs = await attachCatalogs(registry, { baseUrl: stub.url, log: (l) => lines.push(l) });
  assert.deepEqual(catalogs, {}, "nothing loaded");
  assert.equal(registry.tools[0].wf.catalog, null, "no half-built catalog installed");
  assert.match(lines.join("\n"), /image catalog/);

  await registry.callTool({ name: "poster", arguments: {} });
  assert.equal(stub.imageRequests[0].n, 3, "degrades to today's behavior rather than failing the run");
});
