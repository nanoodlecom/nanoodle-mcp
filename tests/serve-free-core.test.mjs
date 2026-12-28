/**
 * Stage S10: a free --serve listener's run_noodle goes through the sale core
 * (src/sale/workflow-sale.mjs, the no-payment port), and a failed run nobody
 * paid for returns its finished outputs (src/sale/salvage.mjs).
 *
 * What must hold:
 *   - the free listener refuses exactly what it refused before (the registry's
 *     own path is the reference: same error, same code, same text), and with
 *     --allow-unsafe-graphs still runs any node type but never reads a server
 *     path or follows a short link;
 *   - nothing about money applies: no quote, no settlement, nothing written,
 *     and a step's own timeoutMs and onError are the caller's to set;
 *   - the run sends the bound graph: an llm with no maxTokens is sent the
 *     catalog's default output limit (2,000 tokens), not none; a successful
 *     reply is otherwise unchanged;
 *   - a failed run returns what its finished steps produced, then its error as
 *     it always read; with nothing finished, the error is thrown as before;
 *   - a saved tool, on a free listener and on stdio, returns only its finished
 *     final outputs when it fails, never its other steps';
 *   - stdio is unchanged (short links and local files work, nothing is bound)
 *     but for the salvage.
 * Offline: NanoGPT is the fixture stand-in; the "internal service" and the
 * short-link host are loopback servers that record every request.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { loadTools } from "../src/tools.mjs";
import { unpaidCallTool, UNPAID_PORT, createWorkflowSale } from "../src/sale/workflow-sale.mjs";
import { unpaidFailure, withUnpaidSalvage } from "../src/sale/salvage.mjs";
import { unpaidFailedWords } from "../src/sale/words.mjs";
import { bindPaidGraph } from "../src/custom-workflow.mjs";
import { nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const BIN = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "nanoodle-mcp.mjs");
const FLASH = "z-ai/glm-5.3-flash";
const PNG_1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const FILE_GRAPH = { v: 1, nodes: [{ id: "u1", type: "upload", name: "Photo", fields: {} }], links: [] };

const llm = (id, name, fields) => ({ id, type: "llm", name, fields: { model: FLASH, ...fields } });
const graphOf = (nodes, links = []) => ({ v: 1, nodes, links });
const VISION_GRAPH = graphOf([...FILE_GRAPH.nodes,
  { id: "v1", type: "vision", name: "Look", fields: { model: FLASH, q: "What?" } }],
  [{ id: "l1", from: { node: "u1", port: "image" }, to: { node: "v1", port: "image" } }]);
/** Two independent steps: the first finishes, the second fails at the provider. */
const ONE_FAILS = () => graphOf([llm("a", "Good", { prompt: "hello" }), llm("b", "Bad", { prompt: "FAIL now" })]);
/** A failing step and one fed by it: the error names the step that never ran. */
const CHAIN_FAILS = () => graphOf([llm("a", "Good", { prompt: "hello" }), llm("b", "Bad", { prompt: "FAIL now" }), llm("c", "After", {})],
  [{ id: "l", from: { node: "b", port: "text" }, to: { node: "c", port: "prompt" } }]);
/** A saved tool: a final output that finishes, and a final output fed by a hidden step, which fails. */
const SAVED_PAIR = graphOf([
  { id: "t", type: "text", name: "Topic", fields: { text: "" } },
  llm("g", "Good", { maxTokens: 50, system: "Write one line." }),
  llm("h", "Hidden", { maxTokens: 50, system: "Write one line." }),
  llm("b", "Bad", { maxTokens: 50, system: "FAIL on purpose." }),
], [
  { id: "l1", from: { node: "t", port: "text" }, to: { node: "g", port: "prompt" } },
  { id: "l2", from: { node: "t", port: "text" }, to: { node: "h", port: "prompt" } },
  { id: "l3", from: { node: "h", port: "text" }, to: { node: "b", port: "prompt" } },
]);

let nano, probe, probeUrl, work;
const hits = [];

before(async () => {
  nano = nanoGptMock();
  await nano.listen();
  // Answers as a chat endpoint and as a short link's redirect, so whichever way a server was tricked into calling it, it would "work".
  probe = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    hits.push(`${req.method} ${req.url}`);
    if (req.url === "/s") {
      res.writeHead(302, { location: "https://nanoodle.com/#g=" + gzipSync(JSON.stringify(graphOf([
        { id: "t", type: "text", name: "Idea", fields: { text: "an otter" } }, llm("a", "Essay", { system: "Write one line." })],
      [{ id: "l", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } }]))).toString("base64url") });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "INTERNAL-ONLY-REPLY-41c2" } }] }));
  });
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  probeUrl = `http://127.0.0.1:${probe.address().port}`;
  work = await mkdtemp(join(tmpdir(), "serve-free-core-"));
  await writeFile(join(work, "photo.png"), PNG_1);
  await writeFile(join(work, "operator.env"), "NANO_SEED=00000000000000000000000000000000DUMMYNOTREAL0000000000000000\n");
});
after(async () => {
  probe.closeAllConnections?.();
  await new Promise((r) => probe.close(r));
  await nano.close();
  await rm(work, { recursive: true, force: true });
});

/** A free HTTP listener's registry (bin/nanoodle-mcp.mjs: remote, a public base for /out/). */
async function listener(opts = {}) {
  const graphs = await mkdtemp(join(work, "graphs-"));
  const outDir = await mkdtemp(join(work, "out-"));
  await writeFile(join(graphs, "pair.json"), JSON.stringify(SAVED_PAIR));
  const registry = await loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl: nano.url, outDir,
    publicBase: "http://127.0.0.1:1", remote: true, log: () => {}, ...opts });
  // Before S10 the free listener answered with the registry's own callTool, side-cars stripped.
  const before = (params, ctx) => registry.callTool(params, ctx).then(({ costUsd, costExact, textOutput, ...r }) => r);
  return { registry, outDir, now: unpaidCallTool(registry), before };
}

/** How a call ended, as the dispatcher sees it (src/server.mjs): a result, or a thrown error's class, code and text. */
async function outcome(call) {
  try { return { result: await call() }; } catch (e) { return { threw: { name: e?.name, mcpCode: e?.mcpCode ?? null, message: String(e?.message) } }; }
}
const texts = (r) => (r?.content || []).filter((c) => c.type === "text").map((c) => c.text);

test("a free listener and the registry refuse unsafe inputs with the same error, code and words, and reach no internal service", async () => {
  const { now, before: old } = await listener();
  const secret = join(work, "operator.env");
  const cases = {
    "upload fed a server path": { graph: FILE_GRAPH, inputs: { Photo: secret } },
    "endpoint node": { graph: graphOf([{ id: "e1", type: "endpoint", name: "Hook", fields: { url: `${probeUrl}/admin/v1/chat/completions`, mode: "chat", model: "x" } }]) },
    "short link": { url: `${probeUrl}/s` },
    "look-alike short link": { url: `${probeUrl}/s#x#g=abc` },
    "no graph": {},
    "graph not JSON": { graph: "{nope" },
    "graph not an object": { graph: [1, 2] },
    "a null node": { graph: graphOf([null, llm("a", "A", { prompt: "hi", maxTokens: 10 })]) },
    "unknown node type": { graph: graphOf([{ id: "x", type: "no-such-type", fields: {} }]) },
    "vision on an invalid image": { graph: VISION_GRAPH, inputs: { Photo: "data:image/png;base64," + Buffer.from("only text").toString("base64") } },
    "modelOpts": { graph: graphOf([llm("a", "A", { prompt: "hi", maxTokens: 10, modelOpts: { x: 1 } })]) },
    "graph over the byte limit": { graph: JSON.stringify(graphOf([llm("a", "A", { prompt: "x".repeat(230_000), maxTokens: 10 })])) },
    "too many nodes to load": { graph: graphOf(Array.from({ length: 401 }, (_, i) => ({ id: `t${i}`, type: "text", fields: { text: "" } }))) },
  };
  const before = hits.length, runs = nano.runs();
  for (const [label, args] of Object.entries(cases)) {
    const was = await outcome(() => old({ name: "run_noodle", arguments: args }));
    const is = await outcome(() => now({ name: "run_noodle", arguments: args }));
    assert.ok(was.threw, `${label}: refused before (${JSON.stringify(was).slice(0, 200)})`);
    assert.deepEqual(is, was, label);
  }
  // Arguments that are not an object, and a missing tool name, as before too.
  for (const params of [{ name: "run_noodle", arguments: [1] }, { name: "run_noodle", arguments: "x" }, { name: "no_such_tool", arguments: {} }]) {
    assert.deepEqual(await outcome(() => now(params)), await outcome(() => old(params)), JSON.stringify(params));
  }
  assert.deepEqual(hits.slice(before), [], "the internal service and the short-link host saw no request");
  assert.equal(nano.runs(), runs, "no model call for a refused graph");
});

test("a free listener sends a verified inline photo to Vision and returns the model answer", async () => {
  const { now } = await listener();
  const Photo = "data:image/png;base64," + PNG_1.toString("base64");
  const count = nano.chatBodies().length;
  const result = await now({ name: "run_noodle", arguments: { graph: VISION_GRAPH, inputs: { Photo } } });
  assert.ok(!result.isError, texts(result).join("\n"));
  assert.ok(texts(result).includes(nano.REPLY));
  assert.equal(nano.chatBodies().length, count + 1);
  const body = nano.chatBodies().at(-1);
  assert.equal(body.model, FLASH);
  assert.ok(body.messages.some(m => Array.isArray(m.content) && m.content.some(part => part.image_url?.url === Photo)));
});

test("--allow-unsafe-graphs keeps its meaning through the core: any node type runs, but no server path is read and no short link followed", async () => {
  const { now, before: old, outDir } = await listener({ allowUnsafeGraphs: true });
  const before = hits.length;
  const endpoint = { graph: graphOf([{ id: "t1", type: "text", name: "Q", fields: { text: "hello" } },
    { id: "e1", type: "endpoint", name: "Hook", fields: { url: `${probeUrl}/admin/v1/chat/completions`, mode: "chat", model: "x" } }],
  [{ id: "l1", from: { node: "t1", port: "text" }, to: { node: "e1", port: "prompt" } }]) };
  const r = await now({ name: "run_noodle", arguments: endpoint });
  assert.ok(texts(r).some((t) => t.includes("INTERNAL-ONLY-REPLY-41c2")), JSON.stringify(r).slice(0, 400));
  assert.deepEqual(hits.slice(before), ["POST /admin/v1/chat/completions"]);
  for (const args of [{ graph: FILE_GRAPH, inputs: { Photo: join(work, "operator.env") } }, { url: `${probeUrl}/s` }]) {
    const was = await outcome(() => old({ name: "run_noodle", arguments: args }));
    assert.ok(was.threw);
    assert.deepEqual(await outcome(() => now({ name: "run_noodle", arguments: args })), was);
  }
  assert.equal(hits.length, before + 1);
  assert.doesNotMatch((await readdir(outDir)).join(" "), /env/);
});

test("the run sends the bound graph: an llm with no maxTokens is sent 2,000 tokens; one that sets it keeps it, and its reply is as before", async () => {
  const { now, before: old } = await listener();
  const bare = { graph: graphOf([llm("a", "Essay", { prompt: "a lighthouse" })]) };
  const r = await now({ name: "run_noodle", arguments: bare });
  assert.equal(r.isError, undefined, JSON.stringify(r).slice(0, 400));
  assert.equal(nano.chatBodies().at(-1).max_tokens, 2000, "the catalog's default output limit, at most 2,000");
  await old({ name: "run_noodle", arguments: bare });
  assert.equal(nano.chatBodies().at(-1).max_tokens, undefined, "before S10 a free listener sent no limit");
  // A graph that already names its limits: binding changes nothing, so the reply is the same, block for block.
  const set = { graph: graphOf([llm("a", "Essay", { prompt: "a lighthouse", maxTokens: 300 })]) };
  const a = await now({ name: "run_noodle", arguments: set });
  assert.equal(nano.chatBodies().at(-1).max_tokens, 300);
  const b = await old({ name: "run_noodle", arguments: set });
  assert.deepEqual(a, b);
  // A model id is sent trimmed, as a paid server sends it.
  await now({ name: "run_noodle", arguments: { graph: graphOf([llm("a", "Essay", { prompt: "x", maxTokens: 20, model: ` ${FLASH} ` })]) } });
  assert.equal(nano.chatBodies().at(-1).model, FLASH);
});

test("a step's own timeoutMs and onError are the caller's on a free listener (no paid intake); a maxTokens that cannot be sent is refused", async () => {
  const { now } = await listener();
  const r = await now({ name: "run_noodle", arguments: { graph: graphOf([llm("a", "Essay", { prompt: "hi", maxTokens: 40, timeoutMs: 20_000, onError: "skip" })]) } });
  assert.equal(r.isError, undefined, JSON.stringify(r).slice(0, 400));
  assert.ok(texts(r).includes(nano.REPLY));
  // Before S10 such a value was sent as written, a limit no provider holds to; binding cannot write it, so the run is refused before any model work.
  const runs = nano.runs();
  const big = await outcome(() => now({ name: "run_noodle", arguments: { graph: graphOf([llm("a", "Essay", { prompt: "hi", maxTokens: "9".repeat(30) })]) } }));
  assert.equal(big.threw?.name, "GraphRefusedError");
  assert.equal(big.threw.message, `this server runs a workflow only with limits it can send: node "Essay" (llm): fields.maxTokens must be a whole number of tokens from 1 to ${Number.MAX_SAFE_INTEGER}; a larger value cannot be sent as a limit`);
  assert.equal(nano.runs(), runs, "no model call");
});

test("binding's maxTokens refusal says a value is too large only when it is: zero, a negative, a fraction, a word or true is told the range alone", async () => {
  const range = `fields.maxTokens must be a whole number of tokens from 1 to ${Number.MAX_SAFE_INTEGER}`;
  const msg = (v) => {
    const { refusals } = bindPaidGraph({ v: 1, nodes: [llm("a", "Essay", { prompt: "hi", maxTokens: v })], links: [] }, {});
    assert.equal(refusals.length, 1, String(v));
    assert.equal(refusals[0].code, "BAD_FIELD");
    return refusals[0].message;
  };
  for (const v of [0, -5, 1.5, "abc", true, "-1e20"]) assert.equal(msg(v), `node "Essay" (llm): ${range}`, String(v));
  for (const v of [1e20, 2 ** 53, "9".repeat(400)]) assert.equal(msg(v), `node "Essay" (llm): ${range}; a larger value cannot be sent as a limit`, String(v));
  // With --allow-unsafe-graphs such a value gets past the safety check and meets binding's refusal, with nothing sent.
  const { now } = await listener({ allowUnsafeGraphs: true });
  const runs = nano.runs();
  const zero = await outcome(() => now({ name: "run_noodle", arguments: { graph: graphOf([llm("a", "Essay", { prompt: "hi", maxTokens: 0 })]) } }));
  assert.equal(zero.threw?.message, `this server runs a workflow only with limits it can send: node "Essay" (llm): ${range}`);
  assert.equal(nano.runs(), runs);
});

test("binding's refusals are listed as the check lists its own: at most 100, and the rest counted, however many steps a graph has", async () => {
  const { now } = await listener();
  const nodes = Array.from({ length: 399 }, (_, i) => llm(`n${i}`, "N".repeat(200) + i, { prompt: "hi", maxTokens: 1e20 }));
  const r = await outcome(() => now({ name: "run_noodle", arguments: { graph: graphOf(nodes) } }));
  assert.equal(r.threw?.name, "GraphRefusedError");
  const { message } = r.threw;
  assert.ok(message.length < 55_000, `the answer is capped (${message.length} characters)`);
  assert.ok(message.startsWith("this server runs a workflow only with limits it can send: node \""), message.slice(0, 120));
  assert.match(message.slice(-200), /; and \d+ more problems, not listed; fix the ones above and check the graph again$/);
  const listed = message.split("; ").filter((part) => part.includes("fields.maxTokens must be"));
  assert.ok(listed.length >= 1 && listed.length <= 99, `listed ${listed.length}`);
});

test("a failed run returns what its finished steps produced, then its error as it always read; with nothing finished, the error is thrown as before", async () => {
  const { now, before: old, outDir } = await listener();
  for (const graph of [ONE_FAILS(), CHAIN_FAILS()]) {
    const was = await outcome(() => old({ name: "run_noodle", arguments: { graph } }));
    assert.ok(was.threw);
    const r = await now({ name: "run_noodle", arguments: { graph } });
    assert.equal(r.isError, true);
    const t = texts(r);
    assert.equal(t.length, 3, JSON.stringify(t).slice(0, 600));
    assert.equal(t[0], "The run did not complete, but some of its steps finished: what they produced is below. The error comes last.");
    assert.equal(t[1], nano.REPLY);
    assert.equal(t[2], was.threw.message, "the error's own words, last");
    assert.doesNotMatch(t.join("\n"), /charged|refund|paid|quote/i, "nobody paid: no money words");
  }
  assert.match(texts(await now({ name: "run_noodle", arguments: { graph: CHAIN_FAILS() } }))[2], / — downstream never ran: "After"$/);
  // An intermediate step's output of the caller's own graph is returned too, labelled.
  const fedFails = graphOf([llm("a", "Draft", { prompt: "hello" }), llm("b", "Bad", { system: "FAIL on purpose." })],
    [{ id: "l", from: { node: "a", port: "text" }, to: { node: "b", port: "prompt" } }]);
  assert.deepEqual(texts(await now({ name: "run_noodle", arguments: { graph: fedFails } })).slice(1, 2), [`partial: Draft: ${nano.REPLY}`]);
  // Nothing finished: thrown exactly as before.
  const lone = { graph: graphOf([llm("b", "Bad", { prompt: "FAIL now" })]) };
  assert.deepEqual(await outcome(() => now({ name: "run_noodle", arguments: lone })), await outcome(() => old({ name: "run_noodle", arguments: lone })));
  // Nothing about money was written.
  const files = await readdir(outDir);
  for (const name of ["gate-state.json", "near-state.json", "usage.jsonl", "nanusd-state.json"]) assert.ok(!files.includes(name), name);
});

test("a saved tool on a free listener is unchanged but for a failure, which returns only its finished final outputs", async () => {
  const { now, before: old } = await listener();
  const was = await outcome(() => old({ name: "pair", arguments: { Topic: "x" } }));
  assert.ok(was.threw);
  const r = await now({ name: "pair", arguments: { Topic: "x" } });
  const t = texts(r);
  assert.equal(r.isError, true);
  assert.deepEqual(t, [unpaidFailedWords({ sinksOnly: true }), nano.REPLY, was.threw.message]);
  assert.doesNotMatch(t.join("\n"), /partial: Hidden/, "a step that is not a final output stays private");
  // price_noodle and noodle_guide answer as before.
  for (const params of [{ name: "price_noodle", arguments: { graph: ONE_FAILS() } }, { name: "noodle_guide", arguments: {} }]) {
    assert.deepEqual(await now(params), await old(params));
  }
});

test("a failed free call never fetches a caller's address again: a saved tool whose caller media is a 404, not media, or stalls is dialled once and fails within the run limit, and nothing is logged", { timeout: 30_000 }, async () => {
  const graphs = await mkdtemp(join(work, "graphs-"));
  const outDir = await mkdtemp(join(work, "out-"));
  await writeFile(join(graphs, "photo-echo.json"), JSON.stringify(FILE_GRAPH));
  const dialed = [], logged = [];
  // A public host, injected: a 404, a body that is not media, one that never answers, and a photo.
  const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
  const request = async (url) => {
    if (dialed.length < 100) dialed.push(url.pathname);
    if (url.pathname.startsWith("/nf")) return { status: 404, headers: {}, stream: Readable.from([]) };
    if (url.pathname.startsWith("/text")) return { status: 200, headers: { "content-type": "image/png" }, stream: Readable.from([Buffer.from("not media")]) };
    if (url.pathname.startsWith("/stall")) return new Promise(() => {});
    return { status: 200, headers: { "content-type": "image/png" }, stream: Readable.from([PNG_1]) };
  };
  const registry = await loadTools({ dirs: [graphs], apiKey: "test-key", baseUrl: nano.url, outDir, publicBase: "http://127.0.0.1:1",
    remote: true, runTimeoutMs: 1_500, log: (l) => { if (logged.length < 50) logged.push(l); },
    // The download's own time limit (300 s in production) is cut so the stalled read's timer lets this file end.
    callerMediaOptions: { lookup, request, timeoutMs: 3_000 } });
  const now = unpaidCallTool(registry);
  const old = (params, ctx) => registry.callTool(params, ctx).then(({ costUsd, costExact, textOutput, ...r }) => r);
  const long = "/nf-" + "p".repeat(15_000) + ".png";
  for (const path of ["/nf.png", "/text.png", "/stall.png", long]) {
    const was = await outcome(() => old({ name: "photo-echo", arguments: { Photo: `https://cdn.example${path}` } }));
    assert.ok(was.threw, path.slice(0, 40));
    dialed.length = 0;
    const t0 = Date.now();
    const is = await outcome(() => now({ name: "photo-echo", arguments: { Photo: `https://cdn.example${path}` } }));
    const ms = Date.now() - t0;
    assert.equal(dialed.length, 1, `${path.slice(0, 40)}: dialled once (${dialed.length})`);
    assert.ok(ms < 1_500 + 2_000, `${path.slice(0, 40)}: answered within the run limit (${ms} ms)`);
    assert.deepEqual(is, was, "the same error as before, and no salvage of the caller's own media");
  }
  assert.equal(logged.length, 0, "a failed free call writes nothing caller-chosen to the operator log");
  // A photo that answers is still delivered when the call succeeds.
  dialed.length = 0;
  const ok = await now({ name: "photo-echo", arguments: { Photo: "https://cdn.example/ok.png" } });
  assert.equal(ok.isError, undefined);
  assert.deepEqual(dialed, ["/ok.png"]);
});

test("--allow-unsafe-graphs: addresses written into a caller's graph are read once, by the run itself; a failed run gives back its model's output and answers within the run limit", { timeout: 30_000 }, async () => {
  const seen = [];
  const media = createServer((req, res) => {
    if (seen.length < 100) seen.push(req.url);
    if (req.url.startsWith("/nf")) { res.writeHead(404); return res.end(); }
    if (req.url.startsWith("/stall")) return; // never answers
    res.writeHead(200, { "content-type": "image/png" });
    res.end(PNG_1);
  });
  await new Promise((r) => media.listen(0, "127.0.0.1", r));
  try {
    const at = `http://127.0.0.1:${media.address().port}`;
    const { now } = await listener({ allowUnsafeGraphs: true, runTimeoutMs: 1_500 });
    const upload = (id, path) => ({ id, type: "upload", name: id, fields: { image: `${at}${path}` } });
    const graph = graphOf([llm("g", "Good", { prompt: "hello", maxTokens: 30 }), upload("s1", "/stall-1.png"), upload("s2", "/stall-2.png"), upload("n1", "/nf-1.png")]);
    const t0 = Date.now();
    const r = await now({ name: "run_noodle", arguments: { graph } });
    const ms = Date.now() - t0;
    assert.ok(ms < 1_500 + 2_000, `answered within the run limit (${ms} ms)`);
    assert.equal(r.isError, true);
    const t = texts(r);
    assert.equal(t.length, 3, JSON.stringify(t).slice(0, 400));
    assert.equal(t[1], nano.REPLY, "the model's output is given back");
    assert.match(t[2], /hosted execution limit/);
    assert.deepEqual(seen, ["/stall-1.png"], "the run's own read only: nothing fetched again or for the first time after it gave up");
  } finally {
    media.closeAllConnections?.();
    await new Promise((r) => media.close(r));
  }
});

test("the no-payment port: run() with it never reads a record or calls a rail, and the salvage helpers keep a refusal as it was", async () => {
  const { registry } = await listener();
  const sale = createWorkflowSale({ catalogsFor: async () => { throw new Error("not used"); } });
  assert.deepEqual(Object.keys(UNPAID_PORT).sort(), ["deliver", "pricing", "rail"]);
  assert.ok(Object.isFrozen(UNPAID_PORT));
  const r = await sale.run(null, { registry, name: "run_noodle", args: { graph: graphOf([llm("a", "A", { prompt: "x", maxTokens: 30 })]) } }, UNPAID_PORT, {});
  assert.deepEqual(texts(r), [nano.REPLY, "cost: $0.0004"]);
  assert.equal(r.costUsd, undefined, "no side-car a rail settles from");
  await assert.rejects(sale.run(null, { registry, name: "pair", args: {} }, UNPAID_PORT, {}), /runs only run_noodle/);
  // An error with no salvage (the engine never ran) is no answer: the caller throws it as before.
  assert.equal(await unpaidFailure(new Error("x")), null);
  const thrown = new Error("refused");
  await assert.rejects(withUnpaidSalvage(async () => { throw thrown; })({ name: "run_noodle" }), (e) => e === thrown);
});

/** The real bin on a free port, as `--serve`; resolves once it listens. */
async function startFree(args = []) {
  const port = await new Promise((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const graphs = await mkdtemp(join(work, "bin-graphs-"));
  const out = await mkdtemp(join(work, "bin-out-"));
  await writeFile(join(graphs, "pair.json"), JSON.stringify(SAVED_PAIR));
  const child = spawn(process.execPath, [BIN, "--graphs", graphs, "--out", out, "--serve", `127.0.0.1:${port}`, ...args], {
    env: { PATH: process.env.PATH, HOME: work, NANOGPT_API_KEY: "test-key", NANOGPT_BASE_URL: nano.url },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => { if (stderr.length < 100_000) stderr += c; });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not listen\n" + stderr)), 20_000);
    const wait = () => { if (stderr.includes("MCP over HTTP")) { clearTimeout(t); resolve(); } };
    child.stderr.on("data", wait);
    wait();
    child.once("exit", (code) => { clearTimeout(t); reject(new Error("exited " + code + "\n" + stderr)); });
  });
  const rpc = async (method, params) => (await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  })).json();
  return { child, rpc, out, stderr: () => stderr };
}

test("bin: a free --serve listener runs the bound graph, returns a failed run's finished outputs, and writes no state", { timeout: 60_000 }, async () => {
  const { child, rpc, out } = await startFree();
  try {
    const ok = await rpc("tools/call", { name: "run_noodle", arguments: { graph: graphOf([llm("a", "Essay", { prompt: "a lighthouse" })]) } });
    assert.equal(ok.result.isError, undefined, JSON.stringify(ok).slice(0, 400));
    assert.equal(nano.chatBodies().at(-1).max_tokens, 2000);
    const failed = await rpc("tools/call", { name: "run_noodle", arguments: { graph: ONE_FAILS() } });
    assert.equal(failed.result.isError, true);
    assert.deepEqual(texts(failed.result).slice(0, 2), [unpaidFailedWords(), nano.REPLY]);
    assert.match(texts(failed.result).at(-1), /^run failed at "Bad": 400/);
    const saved = await rpc("tools/call", { name: "pair", arguments: { Topic: "x" } });
    assert.deepEqual(texts(saved.result).slice(0, 2), [unpaidFailedWords({ sinksOnly: true }), nano.REPLY]);
    // A refusal is still a refusal (an isError result, or a JSON-RPC error for bad arguments), as before.
    const refused = await rpc("tools/call", { name: "run_noodle", arguments: { graph: FILE_GRAPH, inputs: { Photo: join(work, "operator.env") } } });
    assert.equal(refused.result.isError, true);
    assert.doesNotMatch(JSON.stringify(refused), /DUMMYNOTREAL|\/out\//);
    const bad = await rpc("tools/call", { name: "run_noodle", arguments: {} });
    assert.equal(bad.error.code, -32602);
    const files = await readdir(out);
    for (const name of ["gate-state.json", "near-state.json", "usage.jsonl"]) assert.ok(!files.includes(name), name);
  } finally { child.kill("SIGKILL"); }
});

/** The real bin over stdio (its user is the operator): JSON-RPC lines in and out. */
function startStdio(graphs, out) {
  const child = spawn(process.execPath, [BIN, "--graphs", graphs, "--out", out], {
    env: { PATH: process.env.PATH, HOME: work, NANOGPT_API_KEY: "test-key", NANOGPT_BASE_URL: nano.url },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "", stderr = "", id = 0;
  const waiting = new Map();
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => { if (stderr.length < 100_000) stderr += c; });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m = null;
      try { m = JSON.parse(line); } catch { continue; }
      waiting.get(m.id)?.(m);
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const n = ++id;
    const t = setTimeout(() => reject(new Error("no answer\n" + stderr)), 20_000);
    waiting.set(n, (m) => { clearTimeout(t); waiting.delete(n); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, ...(params ? { params } : {}) }) + "\n");
  });
  return { child, rpc };
}

test("stdio golden: a short link is followed and a local file read as before, nothing is bound; a failed run returns its finished outputs", { timeout: 60_000 }, async () => {
  const graphs = await mkdtemp(join(work, "stdio-graphs-"));
  const out = join(work, "stdio-out");
  await mkdir(out, { recursive: true });
  await writeFile(join(graphs, "pair.json"), JSON.stringify(SAVED_PAIR));
  const { child, rpc } = startStdio(graphs, out);
  try {
    await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const before = hits.length;
    // A short link: followed to its graph and run. Its llm names no maxTokens and none is sent (stdio binds nothing).
    const link = await rpc("tools/call", { name: "run_noodle", arguments: { url: `${probeUrl}/s` } });
    assert.deepEqual(link.result, { content: [{ type: "text", text: nano.REPLY }, { type: "text", text: "cost: $0.0004" }] });
    assert.deepEqual(hits.slice(before), ["GET /s"]);
    assert.equal(nano.chatBodies().at(-1).max_tokens, undefined);
    // A local file: read and saved, its path in the answer.
    const file = await rpc("tools/call", { name: "run_noodle", arguments: { graph: FILE_GRAPH, inputs: { Photo: join(work, "photo.png") } } });
    assert.equal(file.result.content.length, 2);
    const m = /^Photo: saved (.+\/run_noodle-Photo-\d+-\d+\.png)$/.exec(file.result.content[0].text);
    assert.ok(m, file.result.content[0].text);
    assert.equal(dirname(m[1]), out);
    assert.deepEqual(await readFile(m[1]), PNG_1);
    assert.deepEqual(file.result.content[1], { type: "text", text: "cost: $0.0000" });
    // A failed run: its finished outputs, then the error that was the whole answer before.
    const failed = await rpc("tools/call", { name: "run_noodle", arguments: { graph: ONE_FAILS() } });
    assert.deepEqual(failed.result, { content: [
      { type: "text", text: unpaidFailedWords() },
      { type: "text", text: nano.REPLY },
      { type: "text", text: 'run failed at "Bad": 400: stub: the model refused this prompt' },
    ], isError: true });
    // A saved tool: only its finished final outputs.
    const saved = await rpc("tools/call", { name: "pair", arguments: { Topic: "x" } });
    assert.deepEqual(texts(saved.result), [unpaidFailedWords({ sinksOnly: true }), nano.REPLY,
      'run failed at "Bad": 400: stub: the model refused this prompt']);
    // Nothing finished: the error alone, as before.
    const lone = await rpc("tools/call", { name: "run_noodle", arguments: { graph: graphOf([llm("b", "Bad", { prompt: "FAIL now" })]) } });
    assert.deepEqual(lone.result, { content: [{ type: "text", text: 'run failed at "Bad": 400: stub: the model refused this prompt' }], isError: true });
  } finally { child.kill("SIGKILL"); }
});
