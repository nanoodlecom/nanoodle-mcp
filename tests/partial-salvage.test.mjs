/**
 * A failed run's evidence and finished outputs (design stage S2: registry
 * plumbing, no money change).
 *
 * When the engine ran and the call then failed, the error callTool throws
 * carries the engine's run record (`runResult`) and a `salvage({ deliver })`
 * that writes the run's finished outputs into a list of its own. What must hold:
 *   - salvage writes the finished sinks and, with deliver "all", the finished
 *     paid steps labelled "partial: <node name>"; "sinks" (the default) writes
 *     no step; a node whose output cannot be read or written is reported in
 *     `failed`, and leaves no file;
 *   - the call's own failure cleanup (discardResult) never removes what salvage
 *     wrote, and the --out-ttl sweep does;
 *   - salvage fetches in a fresh hosted scope after the run's deadline struck,
 *     delivers nothing inside the scope that timed out, and outside any scope
 *     has no deadline;
 *   - it reads with the run's own fetch: a caller's media URL only from a public
 *     address (over HTTP), the priced-request guard of a paid run, the backup
 *     key's transport, and never a request that sends anything, so it cannot
 *     start, reserve or pay for model work;
 *   - a caller that ignores the new fields sees the same failure as before: the
 *     same error and message, no new enumerable property, the call's own outputs
 *     discarded, and nothing at all for a failure before the engine ran.
 * Offline: NanoGPT is a loopback stand-in that records every request; the
 * "internal service" is a loopback listener that counts its connections, and
 * public DNS and the public host are injected into fetchPublicBytes.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { Workflow, MediaRef, RunError } from "nanoodle";
import { loadTools, readOnlyFetch } from "../src/tools.mjs";
import { withHostedRun, hostedRunOptions } from "../src/hosted-run.mjs";
import { sweepOutDir } from "../src/sweep.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { createDispatcher } from "../src/server.mjs";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const REPLY = "A lighthouse at dawn";

/**
 * A NanoGPT stand-in on loopback. Every request is recorded as "METHOD /path".
 * Chat answers with REPLY; a prompt holding FAIL is refused with a 400 and one
 * holding HOLD is never answered. An image request answers with a URL on this
 * server named after its prompt (HOLD is never answered). GET /media/<name>.png
 * serves a PNG; a name holding "missing" is a 404, and `stall(name, n)` (n
 * counts that name's downloads from 1) makes a download hang after its headers.
 */
async function provider(t, { stall = () => false } = {}) {
  const requests = [], downloads = new Map();
  let base;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(`${req.method} ${req.url}`);
    const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "GET" && req.url.startsWith("/api/v1/models")) {
      return json(200, { data: ["fixture/chat", "fixture/other"].map((id) => ({ id, pricing: { prompt: 0.1, completion: 0.3 } })) });
    }
    if (req.method === "GET" && req.url === "/api/v1/image-models") {
      return json(200, { data: [{ id: "fixture/image", pricing: { per_image: { "1024x1024": 0.01 }, currency: "USD" } }] });
    }
    if (req.method === "GET" && req.url.startsWith("/api/v1/")) return json(200, { data: [] });
    if (req.method === "POST" && req.url === "/api/v1/chat/completions") {
      const prompt = JSON.stringify(JSON.parse(body).messages);
      if (prompt.includes("HOLD")) return;
      if (prompt.includes("FAIL")) return json(400, { error: { message: "stub: the model refused this prompt" } });
      return json(200, { choices: [{ message: { content: REPLY } }], x_nanogpt_pricing: { costUsd: 0.0004 } });
    }
    if (req.method === "POST" && req.url === "/v1/images/generations") {
      const prompt = String(JSON.parse(body).prompt);
      if (prompt.includes("HOLD")) return;
      return json(200, { data: [{ url: `${base}/media/${encodeURIComponent(prompt)}.png` }], cost: 0.01 });
    }
    if (req.method === "GET" && req.url.startsWith("/media/")) {
      const name = decodeURIComponent(req.url.slice("/media/".length).replace(/\.png$/, ""));
      const n = (downloads.get(name) || 0) + 1;
      downloads.set(name, n);
      if (name.includes("missing")) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { "content-type": "image/png" });
      if (stall(name, n)) return res.write(PNG.subarray(0, 8));
      return res.end(PNG);
    }
    json(404, { error: `stub: no route for ${req.method} ${req.url}` });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    /** How many recorded requests match `pattern`. */
    count: (pattern) => requests.filter((r) => pattern.test(r)).length,
    /** Requests that send something (every billed provider request is a POST). */
    sends: () => requests.filter((r) => !r.startsWith("GET ")).length,
  };
}

async function tempDir(t, label) {
  const dir = await mkdtemp(join(tmpdir(), `partial-salvage-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** The call's failure, or a failed assertion when it did not fail. */
async function failure(promise) {
  try { await promise; } catch (e) { return e; }
  assert.fail("the call was expected to fail");
}

const files = async (dir) => (await readdir(dir)).filter((f) => f.endsWith(".png")).sort();
const texts = (content) => content.filter((c) => c.type === "text").map((c) => c.text);

const llm = (id, name, prompt, model = "fixture/chat") => ({ id, type: "llm", name, fields: { model, ...(prompt == null ? {} : { prompt }), maxTokens: 32 } });
const image = (id, name, prompt) => ({ id, type: "image", name, fields: { model: "fixture/image", prompt, size: "1024x1024" } });
const wire = (id, from, fromPort, to, toPort) => ({ id, from: { node: from, port: fromPort }, to: { node: to, port: toPort } });

/**
 * Prompt writer → Both ← Critic ← Sketch, Both → Summary, and Poster alone.
 * Prompt writer, Sketch and Poster finish; Critic is refused by the provider,
 * so Both and the Summary sink never start. Poster is the only finished sink;
 * Prompt writer and Sketch are finished paid steps.
 */
const FAILING_GRAPH = {
  v: 1,
  nodes: [
    llm("writer", "Prompt writer", "Write a prompt"),
    image("sketch", "Sketch", "sketch"),
    llm("critic", "Critic", "FAIL: judge the sketch"),
    { id: "both", type: "join", name: "Both", fields: {} },
    llm("summary", "Summary", null),
    image("poster", "Poster", "poster"),
  ],
  links: [
    wire("l1", "sketch", "image", "critic", "img1"),
    wire("l2", "writer", "text", "both", "a"),
    wire("l3", "critic", "text", "both", "b"),
    wire("l4", "both", "text", "summary", "prompt"),
  ],
};

test("salvage writes a failed run's finished sinks and, with deliver all, its finished paid steps; the failure itself is unchanged", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "all");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: FAILING_GRAPH } }));

  // What a caller that ignores the new fields sees: the same error as before, and nothing on disk.
  assert.match(error.message, /^run failed at "Critic": .*downstream never ran: "Both", "Summary"/);
  for (const name of ["runResult", "salvage"]) {
    assert.ok(!Object.keys(error).includes(name), `${name} is not enumerable`);
    assert.equal(Object.getOwnPropertyDescriptor(error, name).enumerable, false);
  }
  assert.equal(typeof error.salvage, "function");
  assert.deepEqual(await files(outDir), []);

  // The evidence: every node's record, as the engine left it.
  const nodes = error.runResult.nodes;
  assert.deepEqual(["writer", "sketch", "critic", "both", "summary", "poster"].map((id) => nodes[id].status),
    ["done", "done", "error", "error", "error", "done"]);
  assert.equal(nodes.critic.started, true);
  assert.equal(nodes.summary.started, undefined, "the failed sink never started");

  const sendsBefore = p.sends();
  const posterReads = p.count(/^GET \/media\/poster\.png$/), sketchReads = p.count(/^GET \/media\/sketch\.png$/);
  const salvaged = await error.salvage({ deliver: "all" });
  assert.equal(p.sends(), sendsBefore, "salvage sent no request to the provider");
  assert.equal(p.count(/^GET \/media\/poster\.png$/), posterReads + 1);
  assert.equal(p.count(/^GET \/media\/sketch\.png$/), sketchReads + 1);

  assert.deepEqual([...salvaged.delivered].sort(), ["poster", "sketch", "writer"]);
  assert.deepEqual([...salvaged.failed], []);
  const written = await files(outDir);
  assert.equal(written.length, 2);
  assert.deepEqual(salvaged.files.map((f) => basename(f)).sort(), written);
  assert.match(written.find((f) => f.includes("partial_Sketch")), /^run_noodle-partial_Sketch-\d+-\d+\.png$/);
  assert.match(written.find((f) => f.includes("Poster")), /^run_noodle-Poster-\d+-\d+\.png$/);
  for (const f of written) assert.deepEqual(await readFile(join(outDir, f)), PNG);
  // Sinks first, with emitResult's labels; then the steps, in graph order.
  const lines = texts(salvaged.content);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^Poster: saved .*run_noodle-Poster-/);
  assert.equal(lines[1], `partial: Prompt writer: ${REPLY}`);
  assert.match(lines[2], /^partial: Sketch: saved .*run_noodle-partial_Sketch-/);
});

test("deliver sinks, the default, writes no intermediate step", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "sinks");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  for (const opts of [undefined, { deliver: "sinks" }]) {
    const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: FAILING_GRAPH } }));
    const sketchReads = p.count(/^GET \/media\/sketch\.png$/);
    const salvaged = await error.salvage(opts);
    assert.deepEqual([...salvaged.delivered], ["poster"]);
    assert.equal(salvaged.files.length, 1);
    assert.equal(texts(salvaged.content).length, 1);
    assert.ok(!JSON.stringify(salvaged.content).includes("partial:"));
    assert.equal(p.count(/^GET \/media\/sketch\.png$/), sketchReads, "the step's media was not read");
  }
  assert.equal((await files(outDir)).length, 2);
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: FAILING_GRAPH } }));
  await assert.rejects(error.salvage({ deliver: "everything" }), TypeError);
});

/** Two image sinks, First and Second; Second's media is a 404, so writing the outputs fails after the engine returned. */
const TWO_SINKS = { v: 1, nodes: [image("first", "First", "first"), image("second", "Second", "second-missing")], links: [] };

test("a node whose output cannot be read is reported in failed; the call's own discard never removes what salvage kept", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "failed");
  await writeFile(join(outDir, "other-run.png"), "previous result");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: TWO_SINKS } }));
  assert.match(error.message, /404/);
  // emitResult wrote First, then failed at Second: the call discarded First, as before.
  assert.deepEqual(await files(outDir), ["other-run.png"]);
  assert.deepEqual(Object.values(error.runResult.nodes).map((n) => n.status), ["done", "done"], "the engine returned");

  const salvaged = await error.salvage();
  assert.deepEqual([...salvaged.delivered], ["first"]);
  assert.deepEqual([...salvaged.failed], ["second"]);
  assert.equal(salvaged.files.length, 1);
  assert.deepEqual(texts(salvaged.content).map((l) => l.split(":")[0]), ["First"]);
  const kept = await files(outDir);
  assert.equal(kept.length, 2);

  // Another call on the same registry fails and discards its own outputs; what salvage kept stays.
  const again = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: TWO_SINKS } }));
  assert.match(again.message, /404/);
  assert.deepEqual(await files(outDir), kept);
});

test("an out dir salvage cannot write to fails each media node; text is still delivered", async (t) => {
  const p = await provider(t);
  const dir = await tempDir(t, "unwritable");
  await writeFile(join(dir, "a-file"), "not a directory");
  const logged = [];
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir: join(dir, "a-file", "out"), log: (line) => logged.push(line) });
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: FAILING_GRAPH } }));
  const salvaged = await error.salvage({ deliver: "all" });
  assert.deepEqual([...salvaged.delivered], ["writer"]);
  assert.deepEqual([...salvaged.failed].sort(), ["poster", "sketch"]);
  assert.deepEqual(texts(salvaged.content), [`partial: Prompt writer: ${REPLY}`]);
  assert.equal(logged.filter((l) => /cannot keep the output of node (poster|sketch) of a failed run/.test(l)).length, 2);
});

test("a node salvage cannot keep is logged on one short line: a caller's node id is escaped and cut, and the error's text (a path, a URL) is left out for its code", async (t) => {
  const p = await provider(t);
  const dir = await tempDir(t, "log-line");
  await writeFile(join(dir, "a-file"), "not a directory");
  const logged = [];
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir: join(dir, "a-file", "out"), log: (line) => { if (logged.length < 50) logged.push(line); } });
  const forged = "x\nnanoodle-mcp: FORGED-LINE operator wallet drained " + "X".repeat(10_000);
  const graph = { v: 1, nodes: [image(forged, "Picture", "picture"), llm("bad", "Bad", "FAIL now")], links: [] };
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph } }));
  const salvaged = await error.salvage({ deliver: "all" });
  assert.equal(salvaged.failed.size, 1);
  assert.equal(logged.length, 1);
  const [line] = logged;
  assert.ok(line.length < 200, `one short line (${line.length} characters)`);
  assert.ok(!line.includes("\n"), "no line of its own");
  assert.ok(line.startsWith('cannot keep the output of node "x\\u000ananoodle-mcp: FORGED-LINE operator wallet drained XXX'), line.slice(0, 160));
  assert.match(line, /…\s\(cut\) of a failed run: ENOTDIR$/);
  assert.ok(!line.includes(dir), "the error's own text, which names the path, is not repeated");
});

test("an unpaid salvage reads a model's output again only if it has not failed already; a paid sale's salvage still tries it again", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "unpaid-reads");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: TWO_SINKS } }));
  // emitResult read First, then failed at Second (a 404).
  assert.equal(p.count(/^GET \/media\/first\.png$/), 1);
  assert.equal(p.count(/^GET \/media\/second-missing\.png$/), 1);
  const unpaid = await error.salvage({ unpaid: true });
  assert.deepEqual([...unpaid.delivered], ["first"], "a model's output not yet failed is read and kept");
  assert.deepEqual([...unpaid.failed], ["second"]);
  assert.equal(p.count(/^GET \/media\/first\.png$/), 2);
  assert.equal(p.count(/^GET \/media\/second-missing\.png$/), 1, "the output that just failed is not fetched again");
  // A paid sale's salvage (design 4.1) tries every finished output again in its fresh scope.
  const paid = await error.salvage();
  assert.deepEqual([...paid.failed], ["second"]);
  assert.equal(p.count(/^GET \/media\/second-missing\.png$/), 2);
});

test("an unpaid salvage reads no media a model step did not produce: a caller's own media and an address written into the graph are left out, unread", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "unpaid-made");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  // An upload step that names a URL passes it on as an output; the run then fails at Bad.
  const graph = { v: 1, nodes: [
    { id: "u1", type: "upload", name: "Photo", fields: { image: `${p.base}/media/written.png` } },
    image("pic", "Picture", "picture"), llm("bad", "Bad", "FAIL now"),
  ], links: [] };
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph } }));
  const unpaid = await error.salvage({ deliver: "all", unpaid: true });
  assert.deepEqual([...unpaid.delivered], ["pic"]);
  assert.deepEqual([...unpaid.failed], ["u1"]);
  assert.equal(p.count(/^GET \/media\/written\.png$/), 0, "the graph's own address is never fetched");
  assert.equal(p.count(/^GET \/media\/picture\.png$/), 1);
  // The same record salvaged for a paid sale reads both, as before.
  const paid = await error.salvage({ deliver: "all" });
  assert.deepEqual([...paid.delivered].sort(), ["pic", "u1"]);
  assert.equal(p.count(/^GET \/media\/written\.png$/), 1);
});

/** First and Note finish; Second is never answered, so the hosted deadline stops the run. */
const ONE_HELD = { v: 1, nodes: [image("first", "First", "first"), image("second", "Second", "HOLD"), llm("note", "Note", "Say hi")], links: [] };

test("after the hosted deadline: salvage fetches in a fresh scope and outside any scope, and delivers nothing inside the scope that timed out", { timeout: 30_000 }, async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "deadline");
  const hosted = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, hosted: true, runTimeoutMs: 1_500, log: () => {} });
  const error = await failure(hosted.callTool({ name: "run_noodle", arguments: { graph: ONE_HELD } }));
  assert.match(error.message, /hosted execution limit/);
  assert.equal(error.runResult.nodes.first.status, "done");
  assert.equal(error.runResult.nodes.second.status, "error");

  const reads = () => p.count(/^GET \/media\/first\.png$/);
  const before = reads();
  const fresh = await withHostedRun(() => error.salvage(), 60_000);
  assert.deepEqual([...fresh.delivered], ["first", "note"]);
  assert.deepEqual([...fresh.failed], [], "Second never finished, so it is neither delivered nor failed");
  assert.deepEqual(texts(fresh.content).map((l) => l.split(":")[0]), ["First", REPLY]);
  assert.equal(reads(), before + 1);
  // Outside any scope there is no deadline: hostedRunOptions passes no signal, and the read still happens.
  assert.equal(hostedRunOptions().signal, undefined);
  const outside = await error.salvage();
  assert.deepEqual([...outside.delivered], ["first", "note"]);
  assert.equal(reads(), before + 2);
  assert.equal((await files(outDir)).length, 2);

  // Inside the scope that timed out (a call nested in an enclosing hosted scope), nothing is read or written.
  const plain = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  let inside, nested;
  await assert.rejects(withHostedRun(async () => {
    nested = await failure(plain.callTool({ name: "run_noodle", arguments: { graph: ONE_HELD } }));
    inside = await nested.salvage({ deliver: "all" });
  }, 1_500), { code: "HOSTED_RUN_TIMEOUT" });
  assert.deepEqual([...inside.delivered], []);
  assert.deepEqual([...inside.failed], ["first", "note"], "not even text is delivered there");
  assert.deepEqual(inside.content, []);
  assert.deepEqual(inside.files, []);
  assert.equal(reads(), before + 2, "no download was attempted in the closed scope");
  assert.equal((await files(outDir)).length, 2);
  // The same salvage can be tried again later, in a scope of its own.
  const retried = await withHostedRun(() => nested.salvage({ deliver: "all" }), 60_000);
  assert.deepEqual([...retried.delivered], ["first", "note"]);
});

test("a salvage scope that times out writes nothing for the read it stopped", { timeout: 30_000 }, async (t) => {
  // Every download of First after the run hangs, so the fresh scope's own deadline stops it.
  const p = await provider(t, { stall: (name) => name === "first" });
  const outDir = await tempDir(t, "salvage-deadline");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, hosted: true, runTimeoutMs: 1_500, log: () => {} });
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: ONE_HELD } }));
  let salvaged;
  await assert.rejects(withHostedRun(async () => { salvaged = await error.salvage(); }, 200), { code: "HOSTED_RUN_TIMEOUT" });
  // S4 repair 2: Note's text was in hand and is written before any read, so only the read that stalled fails.
  assert.deepEqual([...salvaged.failed], ["first"], "only the node whose read stalled");
  assert.deepEqual([...salvaged.delivered], ["note"]);
  assert.deepEqual(texts(salvaged.content), [REPLY]);
  assert.deepEqual(await files(outDir), []);
});

test("a media read that stalls until the deadline costs only the nodes still waiting to be read: finished text is delivered, in the usual order (S4 repair 2)", { timeout: 30_000 }, async (t) => {
  // Poster (a finished sink) is read first and its download hangs; Prompt writer's text needs no read.
  const p = await provider(t, { stall: (name, n) => name === "poster" && n === 1 });
  const outDir = await tempDir(t, "salvage-text-first");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, hosted: true, log: () => {} });
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: FAILING_GRAPH } }));
  let salvaged;
  await assert.rejects(withHostedRun(async () => { salvaged = await error.salvage({ deliver: "all" }); }, 500), { code: "HOSTED_RUN_TIMEOUT" });
  assert.deepEqual([...salvaged.delivered], ["writer"]);
  assert.deepEqual([...salvaged.failed], ["poster", "sketch"], "the stalled read, and the read after it in the scope that timed out");
  assert.deepEqual(texts(salvaged.content), [`partial: Prompt writer: ${REPLY}`]);
  assert.deepEqual(await files(outDir), [], "no half-written image");
  // With nothing stalling, the answer keeps its order: the sink first, then the finished steps.
  const again = await withHostedRun(() => error.salvage({ deliver: "all" }), 60_000);
  assert.deepEqual([...again.delivered], ["poster", "writer", "sketch"]);
  assert.deepEqual(texts(again.content).map((l) => l.split(":")[0]), ["Poster", "partial", "partial"]);
  assert.match(texts(again.content)[1], /^partial: Prompt writer: /);
});

test("the deadline striking while the outputs are written, after the engine returned: the error carries the whole run, and salvage writes it again", { timeout: 30_000 }, async (t) => {
  // The first download of Picture hangs, so writing the outputs outlasts the 1.5 s limit; later ones answer.
  const p = await provider(t, { stall: (name, n) => name === "picture" && n === 1 });
  const outDir = await tempDir(t, "emit-deadline");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, hosted: true, runTimeoutMs: 1_500, log: () => {} });
  const graph = { v: 1, nodes: [image("picture", "Picture", "picture")], links: [] };
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph } }));
  assert.equal(error.code, "HOSTED_RUN_TIMEOUT");
  assert.equal(error.runResult.nodes.picture.status, "done");
  assert.ok(error.runResult.outputs.Picture instanceof MediaRef, "the full result, with its outputs");
  assert.deepEqual(await files(outDir), []);
  const salvaged = await withHostedRun(() => error.salvage(), 60_000);
  assert.deepEqual([...salvaged.delivered], ["picture"]);
  assert.equal((await files(outDir)).length, 1);
});

test("an enclosing scope that fails after the call returned: its error carries the salvage, and only the call's own outputs are discarded", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "deferred");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  const graph = { v: 1, nodes: [image("first", "First", "first"), image("second", "Second", "second")], links: [] };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let written;
  const error = await failure(withHostedRun(async () => {
    const result = await registry.callTool({ name: "run_noodle", arguments: { graph } });
    written = await files(outDir);
    t.mock.timers.tick(5_000);
    return result;
  }, 5_000));
  t.mock.timers.reset();
  assert.equal(error.code, "HOSTED_RUN_TIMEOUT");
  assert.equal(written.length, 2, "both outputs were written before the enclosing deadline");
  assert.deepEqual(await files(outDir), [], "the call's own outputs were discarded, as before");
  assert.ok(!Object.keys(error).includes("salvage"));
  assert.deepEqual(Object.values(error.runResult.nodes).map((n) => n.status), ["done", "done"]);
  const salvaged = await withHostedRun(() => error.salvage(), 60_000);
  assert.deepEqual([...salvaged.delivered].sort(), ["first", "second"]);
  assert.equal((await files(outDir)).length, 2);
});

test("a priced run's salvage reads through the run's request guard and never sends a provider request", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "priced");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  // Critic uses a model the run was not priced for: the guard refuses its request before it is sent.
  const graph = structuredClone(FAILING_GRAPH);
  graph.nodes.find((n) => n.id === "critic").fields.model = "fixture/other";
  const pricedRequests = [
    { nodeId: "writer", node: "Prompt writer", model: "fixture/chat", endpoint: "chat", measure: "tokens", limit: 64 },
    { nodeId: "sketch", node: "Sketch", model: "fixture/image", endpoint: "image", measure: "images", limit: 1 },
    { nodeId: "poster", node: "Poster", model: "fixture/image", endpoint: "image", measure: "images", limit: 1 },
  ];
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph } }, { pricedRequests }));
  assert.match(error.message, /not priced for a chat request to "fixture\/other"/);
  assert.equal(error.runResult.errors.find((e) => e.nodeId === "critic").code, "REQUEST_EXCEEDS_QUOTE");
  assert.equal(p.count(/^POST \/api\/v1\/chat\/completions$/), 1, "only Prompt writer reached the provider");
  assert.equal(p.count(/^POST \/v1\/images\/generations$/), 2);
  const sends = p.sends(), reads = p.count(/^GET \/media\//);
  const salvaged = await withHostedRun(() => error.salvage({ deliver: "all" }), 60_000);
  assert.deepEqual([...salvaged.delivered].sort(), ["poster", "sketch", "writer"]);
  assert.equal(p.sends(), sends, "salvage sent nothing: every priced limit is used and no other request is made");
  assert.equal(p.count(/^GET \/media\//), reads + 2);
});

test("with a NanoGPT backup key, salvage reads through the run's transport without reserving or sending another paid request", async (t) => {
  // The provider quotes every x402 request (402), and the backup key then pays it: each such
  // request is reserved against the run's budget (authorizeBackup) before it is sent again.
  const sent = [];
  let base;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "GET" && req.url.startsWith("/api/v1/models")) return json(200, { data: [{ id: "fixture/chat", pricing: { prompt: 0.1, completion: 0.3 } }] });
    if (req.method === "GET" && req.url === "/api/v1/image-models") return json(200, { data: [{ id: "fixture/image", pricing: { per_image: { "1024x1024": 0.01 }, currency: "USD" } }] });
    if (req.method === "GET" && req.url.startsWith("/api/v1/")) return json(200, { data: [] });
    if (req.method === "GET" && req.url === "/media/poster.png") { sent.push("GET /media/poster.png"); res.writeHead(200, { "content-type": "image/png" }); return res.end(PNG); }
    sent.push(`${req.method} ${req.url} ${req.headers["x-api-key"] ? "key" : "x402"}`);
    if (req.headers["x-x402"] === "true") {
      return json(402, { payment: { paymentId: `quote-${sent.length}`, amountUsd: "0.01", accepted: [{ scheme: "lightning-l402" }] } });
    }
    if (req.url === "/v1/images/generations") return json(200, { data: [{ url: `${base}/media/poster.png` }], cost: 0.01 });
    if (body.includes("FAIL")) return json(400, { error: { message: "stub: the model refused this prompt" } });
    return json(200, { choices: [{ message: { content: REPLY } }], x_nanogpt_pricing: { costUsd: 0.0004 } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  base = `http://127.0.0.1:${server.address().port}`;
  const pool = createRunFunding({ serial: async (fn) => fn(), balance: async () => 100n, requireScope: true });
  let reserved = 0;
  const outDir = await tempDir(t, "backup");
  const registry = await loadTools({ dirs: [], baseUrl: base, outDir, hosted: true, remote: true, log: () => {},
    payment: () => assert.fail("unexpected Nano payment"), backupKey: "fixture-key",
    authorizeBackup: (invoice, signal) => { reserved++; return pool.authorizeBackup(invoice, signal); } });
  const graph = { v: 1, nodes: [image("poster", "Poster", "poster"), llm("caption", "Caption", "FAIL: caption it")], links: [] };
  const error = await failure(pool.run({ id: "backup-salvage", maxUsd: 0.05, maxRaw: 30n }, () => registry.callTool({ name: "run_noodle", arguments: { graph } })));
  assert.match(error.message, /run failed at "Caption"/);
  assert.equal(reserved, 2, "the image and the caption were each reserved once");
  const before = sent.filter((r) => !r.startsWith("GET ")).length;
  const salvaged = await withHostedRun(() => error.salvage(), 60_000);
  assert.deepEqual([...salvaged.delivered], ["poster"]);
  assert.equal(reserved, 2, "salvage reserved nothing");
  assert.equal(sent.filter((r) => !r.startsWith("GET ")).length, before, "salvage sent nothing");
  assert.equal(sent.at(-1), "GET /media/poster.png");
  assert.deepEqual(await readFile(salvaged.files[0]), PNG);
});

test("salvage's fetch only reads: a request that sends anything is refused before it reaches the run's fetch", async () => {
  const seen = [];
  const read = readOnlyFetch(async (input, init = {}) => { seen.push(`${init.method || "GET"} ${input}`); return new Response("ok"); });
  assert.equal(await (await read("https://cdn.example/a.png", {})).text(), "ok");
  await read("https://cdn.example/b.png", { method: "head" });
  for (const [input, init] of [
    ["https://nano-gpt.example/api/v1/chat/completions", { method: "POST", body: "{}" }],
    ["https://nano-gpt.example/v1/images/generations", { method: "put" }],
    [new Request("https://nano-gpt.example/api/generate-video", { method: "POST", body: "{}" }), undefined],
  ]) {
    await assert.rejects(read(input, init), { code: "SALVAGE_READ_ONLY" });
  }
  assert.deepEqual(seen, ["GET https://cdn.example/a.png", "head https://cdn.example/b.png"]);
});

test("over HTTP, salvage reads a caller's media URL from a public address only, as the run would have", { timeout: 60_000 }, async (t) => {
  const p = await provider(t);
  let connections = 0;
  const internal = createNetServer((socket) => { connections++; socket.destroy(); });
  await new Promise((resolve) => internal.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => internal.close(resolve)));
  const dialed = [];
  const lookup = async (host) => (host === "cdn.example" ? [{ address: "93.184.216.34", family: 4 }] : [{ address: host, family: host.includes(":") ? 6 : 4 }]);
  const request = async (url, ip) => {
    dialed.push(`${ip} ${url.pathname}`);
    return { status: 200, headers: { "content-type": "image/png" }, stream: Readable.from([PNG]) };
  };
  // An operator's saved tool: the caller's photo is a sink, and Caption is refused by the provider.
  const graphs = await tempDir(t, "graphs");
  const outDir = await tempDir(t, "remote-out");
  await writeFile(join(graphs, "photo-caption.json"), JSON.stringify({ v: 1, nodes: [
    { id: "u1", type: "upload", name: "Photo", fields: {} }, llm("c1", "Caption", "FAIL: describe it")], links: [] }));
  const registry = await loadTools({ dirs: [graphs], apiKey: "fixture", baseUrl: p.base, outDir, publicBase: "http://127.0.0.1:1",
    remote: true, log: () => {}, callerMediaOptions: { lookup, request } });

  const internalUrl = `https://127.0.0.1:${internal.address().port}/secret.png`;
  const refused = await failure(registry.callTool({ name: "photo-caption", arguments: { Photo: internalUrl } }));
  assert.match(refused.message, /run failed at "Caption"/);
  const blocked = await withHostedRun(() => refused.salvage(), 60_000);
  assert.deepEqual([...blocked.delivered], []);
  assert.deepEqual([...blocked.failed], ["u1"]);
  assert.equal(connections, 0, "the internal address was never contacted");
  assert.deepEqual(dialed, []);

  const honest = await failure(registry.callTool({ name: "photo-caption", arguments: { Photo: "https://cdn.example/photo.png" } }));
  const kept = await withHostedRun(() => honest.salvage(), 60_000);
  assert.deepEqual([...kept.delivered], ["u1"]);
  assert.deepEqual(dialed, ["93.184.216.34 /photo.png"], "read through the public-address fetch");
  const [line] = texts(kept.content);
  assert.match(line, /^Photo: http:\/\/127\.0\.0\.1:1\/out\/photo-caption-Photo-\d+-\d+-[a-f0-9]{12}\.png$/);
  assert.ok(kept.content.some((c) => c.type === "image" && c.mimeType === "image/png"), "a small image rides inline, as in a result");
  assert.deepEqual(await readFile(kept.files[0]), PNG);
});

test("salvaged files are swept by --out-ttl like any other output", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "ttl");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: FAILING_GRAPH } }));
  const salvaged = await error.salvage({ deliver: "all" });
  assert.equal(salvaged.files.length, 2);
  await writeFile(join(outDir, "costs.json"), "{}");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const f of salvaged.files) await utimes(f, old, old);
  assert.equal(await sweepOutDir({ dir: outDir, ttlMs: 60 * 60 * 1000 }), 2);
  assert.deepEqual(await readdir(outDir), ["costs.json"], "only the salvaged media went");
});

test("a failure before the engine ran carries no salvage, and an MCP client sees the same reply for a failed run", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "before-run");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  const unrun = await failure(registry.callTool({ name: "run_noodle", arguments: { graph: { v: 1, nodes: [llm("a", "Ask", null)], links: [] } } }));
  assert.equal(unrun.mcpCode, -32602);
  assert.equal(Object.hasOwn(unrun, "salvage"), false);
  assert.equal(Object.hasOwn(unrun, "runResult"), false);
  assert.equal(p.sends(), 0);

  const dispatch = createDispatcher({ name: "fixture", version: "0", commit: null, listTools: () => [], callTool: (params) => registry.callTool(params), log: () => {} });
  const reply = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_noodle", arguments: { graph: FAILING_GRAPH } } });
  assert.equal(reply.result.isError, true);
  assert.deepEqual(Object.keys(reply.result).sort(), ["content", "isError"]);
  assert.equal(reply.result.content.length, 1);
  assert.match(reply.result.content[0].text, /^run failed at "Critic": /);
  assert.deepEqual(await files(outDir), []);
});

/**
 * A fake engine: Workflow.run throws a RunError whose record holds every kind
 * of node: done (a local text, a paid llm, a paid image step, a media sink),
 * a closed gate with its answer, an error, one skipped after failing, one
 * skipped behind the gate, and a sink still pending when the run stopped.
 */
test("a fake engine's record with done, gated, error, skipped and pending nodes: only finished outputs are salvaged", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "fake-engine");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  const graph = { v: 1, nodes: [
    { id: "idea", type: "text", name: "Idea", fields: { text: "a lighthouse" } },
    llm("writer", "Prompt writer", null),
    { id: "judge", type: "decide", name: "Judge", fields: { model: "fixture/chat", mode: "yesno", question: "Is it good?" } },
    image("art", "Art", "art"),
    { id: "video", type: "ivideo", name: "Video", fields: { model: "fixture/video", prompt: "move" } },
    llm("flaky", "Flaky", "maybe"),
    llm("later", "Later", null),
    image("poster", "Poster", "poster"),
    llm("caption", "Caption", null),
  ], links: [
    wire("l1", "idea", "text", "writer", "prompt"),
    wire("l2", "writer", "text", "judge", "text"),
    wire("l3", "judge", "text", "later", "prompt"),
    wire("l4", "writer", "text", "art", "prompt"),
    wire("l5", "art", "image", "video", "image"),
    wire("l6", "flaky", "text", "caption", "prompt"),
  ] };
  let ranWith = null;
  t.mock.method(Workflow.prototype, "run", async function () {
    ranWith = this;
    const at = (name) => `${p.base}/media/${name}.png`;
    const rec = (status, out = null, extra = {}) => ({ status, out, error: null, costUsd: null, ms: null, runId: null, ...extra });
    const nodes = {
      idea: rec("done", { text: "a lighthouse" }),
      writer: rec("done", { text: REPLY }, { started: true, costUsd: 0.0004 }),
      judge: rec("gated", { text: "no", decision: { yes: 0.1 } }, { started: true, gate: { yes: 0.1, message: "no" } }),
      art: rec("done", { image: at("art") }, { started: true, costUsd: 0.01 }),
      video: rec("error", null, { started: true, error: "stub: the provider refused this job" }),
      flaky: rec("skipped", {}, { started: true, skippedOnError: true, error: "node timed out after 5ms" }),
      later: rec("skipped", null, { gatedBy: "judge" }),
      poster: rec("done", { image: at("poster") }, { started: true, costUsd: 0.01 }),
      caption: rec("pending"),
    };
    const poster = new MediaRef(at("poster"), { fetch: this.client.fetch });
    throw new RunError("run failed — \"Video\": stub: the provider refused this job", {
      outputs: { Poster: poster, poster }, nodes,
      errors: [{ nodeId: "video", name: "Video", message: "stub: the provider refused this job", code: "http" },
        { nodeId: "flaky", name: "Flaky", message: "node timed out after 5ms" }],
      gated: [{ nodeId: "judge", name: "Judge", message: "no", yes: 0.1, skipped: ["later"] }], payments: [], costUsd: 0.0204, costExact: true,
    });
  });
  const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph } }));
  assert.ok(ranWith, "the fake engine ran");
  assert.match(error.message, /^run failed at "Video": stub: the provider refused this job; "Flaky": node timed out/);
  assert.equal(error.runResult.nodes.caption.status, "pending");

  const all = await error.salvage({ deliver: "all" });
  assert.deepEqual([...all.delivered], ["poster", "writer", "judge", "art"]);
  assert.deepEqual([...all.failed], []);
  const lines = texts(all.content);
  assert.equal(lines.length, 4);
  assert.match(lines[0], /^Poster: saved /);
  assert.equal(lines[1], `partial: Prompt writer: ${REPLY}`);
  assert.equal(lines[2], "partial: Judge: no");
  assert.match(lines[3], /^partial: Art: saved /);
  assert.equal((await files(outDir)).length, 2);
  assert.equal(p.sends(), 0, "the fake engine and its salvage sent nothing");

  // A step whose media is gone is reported, and leaves no file; the rest are still written.
  t.mock.method(Workflow.prototype, "run", async function () {
    const nodes = { idea: { status: "done", out: { text: "x" } }, writer: { status: "done", out: { text: REPLY } },
      art: { status: "done", out: { image: `${p.base}/media/art-missing.png` } } };
    throw new RunError("run failed", { outputs: {}, nodes, errors: [], gated: [], payments: [] });
  });
  const before = (await files(outDir)).length;
  const missing = await failure(registry.callTool({ name: "run_noodle", arguments: { graph } }));
  const partial = await missing.salvage({ deliver: "all" });
  assert.deepEqual([...partial.delivered], ["writer"]);
  assert.deepEqual([...partial.failed], ["art"]);
  assert.equal((await files(outDir)).length, before);
});

test("a sink with several outputs is kept whole or not at all: a later output that fails removes the files written before it", async (t) => {
  const p = await provider(t);
  const outDir = await tempDir(t, "several-outputs");
  const registry = await loadTools({ dirs: [], apiKey: "fixture", baseUrl: p.base, outDir, log: () => {} });
  // Slice 3D returns a sheet, a layout and an image; its sheet is written first.
  const graph = { v: 1, nodes: [{ id: "m", type: "mupload", name: "Model", fields: {} }, { id: "s", type: "slice-3d", name: "Slices", fields: {} },
    image("poster", "Poster", "poster")], links: [wire("l1", "m", "model", "s", "model")] };
  for (const [last, kept] of [["slices-missing", ["poster"]], ["slices", ["s", "poster"]]]) {
    t.mock.method(Workflow.prototype, "run", async function () {
      const at = (name) => `${p.base}/media/${name}.png`;
      const out = { sheet: at("sheet"), layout: "4 x 4 tiles", image: at(last) };
      const sheet = new MediaRef(out.sheet, { fetch: this.client.fetch }), poster = new MediaRef(at("poster"), { fetch: this.client.fetch });
      const nodes = { m: { status: "done", out: { model: "https://cdn.example/model.glb" } }, s: { status: "done", out }, poster: { status: "done", out: { image: at("poster") } } };
      throw new RunError("run failed", { outputs: { Slices: sheet, s: sheet, Poster: poster, poster }, nodes, errors: [], gated: [], payments: [] });
    });
    const error = await failure(registry.callTool({ name: "run_noodle", arguments: { graph, inputs: { Model: "https://cdn.example/model.glb" } } }));
    const sheetReads = p.count(/^GET \/media\/sheet\.png$/);
    const salvaged = await error.salvage();
    assert.equal(p.count(/^GET \/media\/sheet\.png$/), sheetReads + 1, "the sheet was read and written before the image failed");
    assert.deepEqual([...salvaged.delivered].sort(), kept.toSorted());
    assert.deepEqual([...salvaged.failed], last === "slices" ? [] : ["s"]);
    const lines = texts(salvaged.content);
    assert.equal(lines.length, last === "slices" ? 4 : 1);
    if (last === "slices") assert.deepEqual(lines.map((l) => l.split(":")[0]), ["Poster", "Slices", "4 x 4 tiles", "Slices.image"]);
    assert.equal(salvaged.files.length, last === "slices" ? 3 : 1);
    assert.deepEqual((await files(outDir)).length, last === "slices" ? 4 : 1, "no file of the failed sink is left behind");
  }
});
