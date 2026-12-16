/**
 * No caller holds every other caller for seconds with a request full of names
 * (audit 2026-12-14, final verification: input-keys-stall and the residual
 * caller-sized collections).
 *
 * A 32 MiB request can carry two million object names. Before this, the
 * graph-argument reader walked every input name one by one and copied them, a
 * paid gate copied and hashed every top-level argument name, and the size check
 * serialized whatever a graph held: a second client's tools/list waited 18 s
 * behind one price_noodle on a free listener (harness/residuals/before-bin.out).
 * Now:
 *   - more than MAX_LOAD_INPUTS input names are refused before any is read, on
 *     every listener that answers strangers (a stdio server's own operator is
 *     not held to it, on run_noodle or price_noodle);
 *   - more than MAX_ARGUMENT_NAMES top-level argument names are refused by the
 *     dispatcher before any tool or gate sees them;
 *   - so are params holding more than MAX_ARGUMENT_VALUES names and list items
 *     in all, or nesting deeper than MAX_ARGUMENT_DEPTH: every payment gate
 *     hashes a call's arguments, nested ones too, before any count runs
 *     (repair pass 1: two million names inside one argument held a Nano,
 *     NEAR or NanoUSD listener's other callers for 3.4 to 5.4 s);
 *   - a progress token is repeated in notifications only when it is a string
 *     of at most MAX_PROGRESS_TOKEN_CHARS or a number: each notification
 *     serialized and wrote the caller's token again (30 MB a heartbeat);
 *   - the graph size check stops counting once a graph is plainly over the
 *     byte cap, and serializes only a graph that may fit.
 *
 * Nothing here is timed: every check counts what was read (a Proxy that counts
 * property reads) or compares sizes and codes. Nothing large is deep-compared.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools, RUN_CHECK_LIMITS } from "../src/tools.mjs";
import { createDispatcher, serveMcp, progressTokenOf, MAX_ARGUMENT_NAMES, MAX_ARGUMENT_VALUES, MAX_ARGUMENT_DEPTH, MAX_PROGRESS_TOKEN_CHARS } from "../src/server.mjs";
import { serveHttp } from "../src/http.mjs";
import { PassThrough } from "node:stream";
import { createChargeGate } from "../src/gate.mjs";
import { readGraphArgs, checkGraphSafety, jsonBytesAtLeast, GraphRefusedError, MAX_LOAD_INPUTS, DEFAULT_LIMITS } from "../src/custom-workflow.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createNearRpc, openNearLedger, createNearUsdRate, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { createNanusdDoor } from "../src/nanusd/host.mjs";
import { recordedDoorState } from "./fixtures/nanusd-door-state.mjs";
import { createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { hashNanusdBlock } from "../src/nanusd/wallet.mjs";
import { createFakeChain, throwawayNearKey, WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const codes = (refusals) => [...new Set((refusals || []).map((r) => r.code))];
const text = (r) => (r.content || []).map((c) => c.text || "").join("\n");

/** `n` input names, each holding "v", behind a Proxy that counts reads of their values. */
function countedInputs(n) {
  const target = {};
  for (let i = 0; i < n; i++) target["k" + i] = "v";
  const seen = { reads: 0 };
  const inputs = new Proxy(target, { get(t, k, r) { if (typeof k === "string" && /^k\d+$/.test(k)) seen.reads++; return Reflect.get(t, k, r); } });
  return { inputs, seen };
}

/** A list of `n` empty objects behind a Proxy that counts reads of its items. */
function countedList(n) {
  const seen = { reads: 0 };
  const items = new Proxy(Array.from({ length: n }, () => ({})), { get(t, k, r) { if (typeof k === "string" && /^\d+$/.test(k)) seen.reads++; return Reflect.get(t, k, r); } });
  return { items, seen };
}

let nano;
const dirs = [];
before(async () => { nano = nanoGptMock(); await nano.listen(); });
after(async () => { await nano.close(); await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

async function registry(opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "caller-name-caps-"));
  dirs.push(dir);
  return loadTools({ dirs: [], apiKey: "test-key", baseUrl: nano.url, outDir: dir, publicBase: "http://127.0.0.1:1", log: () => {}, ...opts });
}

test("the graph-argument reader refuses more input names than a stranger's server reads, before reading any of them", async () => {
  assert.equal(MAX_LOAD_INPUTS, 4000);
  const over = countedInputs(MAX_LOAD_INPUTS + 1);
  for (const [limits, most] of [[{ maxInputKeys: Infinity }, MAX_LOAD_INPUTS], [DEFAULT_LIMITS, DEFAULT_LIMITS.maxInputKeys]]) {
    await assert.rejects(readGraphArgs({ graph: WORKED_GRAPH, inputs: over.inputs }, { allowShortLinks: false, limits }), (e) => {
      assert.ok(e instanceof GraphRefusedError, String(e && e.message));
      assert.deepEqual(codes(e.refusals), ["INPUTS_TOO_LARGE"]);
      assert.equal(e.refusals[0].message, `4001 inputs given; this server accepts at most ${most}`);
      return true;
    });
  }
  assert.equal(over.seen.reads, 0, "no input value was read");
  // At the ceiling every name is read as before.
  const at = countedInputs(MAX_LOAD_INPUTS);
  const read = await readGraphArgs({ graph: WORKED_GRAPH, inputs: at.inputs }, { allowShortLinks: false, limits: { maxInputKeys: Infinity } });
  assert.equal(Object.keys(read.inputs).length, MAX_LOAD_INPUTS);
  // stdio (short links followed) is the operator's own: no ceiling, also where price_noodle passes the paid limits.
  for (const limits of [null, DEFAULT_LIMITS]) {
    const mine = await readGraphArgs({ graph: WORKED_GRAPH, inputs: countedInputs(MAX_LOAD_INPUTS + 1).inputs }, { allowShortLinks: true, limits });
    assert.equal(Object.keys(mine.inputs).length, MAX_LOAD_INPUTS + 1);
  }
});

test("free --serve listener: price_noodle and run_noodle refuse thousands of input names unread", async () => {
  for (const allowUnsafeGraphs of [false, true]) {
    const reg = await registry({ remote: true, allowUnsafeGraphs });
    const run = countedInputs(MAX_LOAD_INPUTS + 1);
    await assert.rejects(reg.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: run.inputs } }),
      /4001 inputs given; this server accepts at most 4000/, `unsafe=${allowUnsafeGraphs}`);
    assert.equal(run.seen.reads, 0, `unsafe=${allowUnsafeGraphs}: run_noodle read no input`);
    const price = countedInputs(MAX_LOAD_INPUTS + 1);
    const priced = await reg.callTool({ name: "price_noodle", arguments: { graph: WORKED_GRAPH, inputs: price.inputs } });
    assert.equal(priced.structuredContent.thisServer.ok, false);
    assert.deepEqual(codes(priced.structuredContent.thisServer.refusals), ["INPUTS_TOO_LARGE"]);
    assert.equal(price.seen.reads, 0, `unsafe=${allowUnsafeGraphs}: price_noodle read no input`);
  }
  assert.equal(nano.runs(), 0);
});

test("NEAR gate and NanoUSD door: a quote for thousands of input names is refused unread, nothing quoted", async () => {
  const reg = await registry({ remote: true });
  const out = await mkdtemp(join(tmpdir(), "caller-name-caps-near-"));
  dirs.push(out);
  const key = await throwawayNearKey();
  const chain = createFakeChain();
  chain.addAccount("merchant.testnet", parseNearToYocto("10"), key.publicKey);
  const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
  const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: "merchant.testnet" });
  const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: "merchant.testnet", ledger, schedule: () => null });
  let dust = 101;
  const near = createNearGate({ merchantId: "merchant.testnet", network: "testnet", rpc, ledger, refunder, baseUrl: nano.url,
    rate: createNearUsdRate({ staticUsd: "3.64" }), randomInt: () => dust++, log: () => {} }).wrapRegistry(reg);
  for (const tool of ["price_noodle", "run_noodle"]) {
    const c = countedInputs(MAX_LOAD_INPUTS + 1);
    const r = await near.callTool({ name: tool, arguments: { graph: WORKED_GRAPH, inputs: c.inputs } });
    assert.equal(r.isError, tool === "run_noodle" ? true : r.isError, text(r));
    assert.match(text(r), /4001 inputs given; this server accepts at most 32\b/, tool);
    assert.equal(c.seen.reads, 0, `NEAR ${tool} read no input`);
  }
  assert.equal(ledger.quotes().length, 0, "nothing was quoted");

  const doorNode = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const door = await createNanusdDoor({ registry: reg, transport: doorNode.transport, stateDir: await recordedDoorState(doorNode),
    baseUrl: nano.url, log: () => {}, config: { serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
      seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
  const c = countedInputs(MAX_LOAD_INPUTS + 1);
  let refused = null;
  try { await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: c.inputs } }); } catch (e) { refused = e; }
  assert.ok(refused, "the door refused the quote");
  assert.match(String(refused.message), /4001 inputs given; this server accepts at most \d+/);
  assert.equal(c.seen.reads, 0, "the door read no input");
  assert.equal(nano.runs(), 0);
});

test("the dispatcher refuses a tools/call with more argument names than any tool takes, before any tool or gate sees it", async () => {
  assert.equal(MAX_ARGUMENT_NAMES, 4000);
  let calls = 0;
  const dispatch = createDispatcher({ name: "t", version: "0", commit: null, listTools: () => [], callTool: async () => { calls++; return { content: [] }; }, log: () => {} });
  const args = (n) => Object.fromEntries(Array.from({ length: n }, (_, i) => ["k" + i, "v"]));
  const over = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_noodle", arguments: args(MAX_ARGUMENT_NAMES + 1) } });
  assert.equal(over.error.code, -32602);
  assert.equal(over.error.message, "tools/call arguments hold 4001 names; a tool takes at most 4000");
  assert.equal(calls, 0);
  const at = await dispatch({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "run_noodle", arguments: args(MAX_ARGUMENT_NAMES) } });
  assert.deepEqual(at.result, { content: [] });
  assert.equal(calls, 1);
  // The params themselves, which the rail router and the hosted endpoints copy whole.
  const wide = await dispatch({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run_noodle", arguments: {}, ...args(MAX_ARGUMENT_NAMES) } });
  assert.equal(wide.error.code, -32602);
  assert.equal(wide.error.message, "tools/call params hold 4002 names; a tool takes at most 4000");
  assert.equal(calls, 1);
});

test("the dispatcher refuses params holding more values in all, or nesting deeper, than any tool takes, reading none of the values", async () => {
  assert.equal(MAX_ARGUMENT_VALUES, 250_000);
  assert.equal(MAX_ARGUMENT_DEPTH, 64);
  let calls = 0;
  const dispatch = createDispatcher({ name: "t", version: "0", commit: null, listTools: () => [], callTool: async () => { calls++; return { content: [] }; }, log: () => {} });
  const call = (id, args, extra = {}) => dispatch({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "poster", arguments: args, ...extra } });
  const TOO_MANY = `tools/call params hold more than ${MAX_ARGUMENT_VALUES} names and list items in all; a tool takes at most ${MAX_ARGUMENT_VALUES}`;
  const TOO_DEEP = `tools/call params nest more than ${MAX_ARGUMENT_DEPTH} levels of objects and lists; a tool takes at most ${MAX_ARGUMENT_DEPTH}`;
  const refusal = (r) => (r.error ? `${r.error.code} ${r.error.message}` : "no error");

  // The names inside one argument, which the top-level count sees as one name: none of their values is read.
  const names = countedInputs(MAX_ARGUMENT_VALUES + 1);
  assert.equal(refusal(await call(1, { Idea: names.inputs })), `-32602 ${TOO_MANY}`);
  assert.equal(names.seen.reads, 0, "no value was read");
  // A list is refused by its length: none of its items is read.
  const list = countedList(MAX_ARGUMENT_VALUES + 1);
  assert.equal(refusal(await call(2, { Idea: list.items })), `-32602 ${TOO_MANY}`);
  assert.equal(list.seen.reads, 0, "no item was read");
  // Small objects add up: 1,000 of 250 names each, and the list that holds them.
  const small = Array.from({ length: 1000 }, () => Object.fromEntries(Array.from({ length: 250 }, (_, i) => ["k" + i, 0])));
  assert.equal(refusal(await call(3, { Idea: small })), `-32602 ${TOO_MANY}`);
  // _meta is counted with the rest of the params.
  assert.equal(refusal(await call(4, {}, { _meta: { big: new Array(MAX_ARGUMENT_VALUES).fill(0) } })), `-32602 ${TOO_MANY}`);
  assert.equal(calls, 0);

  // At the limit the call goes through: the params hold a name and the arguments, the arguments one name, its list the rest.
  assert.equal(refusal(await call(5, { Idea: new Array(MAX_ARGUMENT_VALUES - 3).fill(0) })), "no error");
  assert.equal(calls, 1);
  assert.equal(refusal(await call(6, { Idea: new Array(MAX_ARGUMENT_VALUES - 2).fill(0) })), `-32602 ${TOO_MANY}`);

  // The params are level 1 and the arguments level 2, so a list in an argument may nest 62 levels.
  const nest = (levels) => { let x = []; for (let i = 1; i < levels; i++) x = [x]; return x; };
  assert.equal(refusal(await call(7, { Idea: nest(MAX_ARGUMENT_DEPTH - 2) })), "no error");
  assert.equal(calls, 2);
  assert.equal(refusal(await call(8, { Idea: nest(MAX_ARGUMENT_DEPTH - 1) })), `-32602 ${TOO_DEEP}`);
  // 100,000 levels, as JSON.parse reads them from a 200 kB request: refused, not a stack overflow in a gate's hash.
  assert.equal(refusal(await call(9, { Idea: JSON.parse("[".repeat(100_000) + "]".repeat(100_000)) })), `-32602 ${TOO_DEEP}`);
  // An in-process caller's object that holds itself ends in a refusal too.
  const loop = { a: null };
  loop.a = loop;
  assert.equal(refusal(await call(10, { Idea: loop })), `-32602 ${TOO_DEEP}`);
  assert.equal(calls, 2);
});

test("the value limit is above the most a call this server checks can carry, and above every graph this repository ships", async () => {
  // The densest JSON is a list of one-digit numbers: two bytes a value. A free listener's run check
  // allows the most bytes; a call reads at most MAX_LOAD_INPUTS input names and MAX_ARGUMENT_NAMES others.
  // The limit holds all of that twice over.
  assert.ok(DEFAULT_LIMITS.maxGraphBytes <= RUN_CHECK_LIMITS.maxGraphBytes);
  const checked = Math.ceil(RUN_CHECK_LIMITS.maxGraphBytes / 2) + MAX_LOAD_INPUTS + MAX_ARGUMENT_NAMES;
  assert.ok(MAX_ARGUMENT_VALUES >= 2 * checked, `${MAX_ARGUMENT_VALUES} values against ${checked}`);

  // That densest graph at the free listener's byte limit, with 4,000 inputs, through the dispatcher
  // in front of a free listener: price_noodle answers it.
  const pad = { v: 1, nodes: [{ id: "c", type: "comment", fields: { text: "", pad: [] } }], links: [] };
  const room = RUN_CHECK_LIMITS.maxGraphBytes - Buffer.byteLength(JSON.stringify(pad));
  pad.nodes[0].fields.pad = new Array(Math.floor((room + 1) / 2)).fill(0);
  assert.equal(Buffer.byteLength(JSON.stringify(pad)) <= RUN_CHECK_LIMITS.maxGraphBytes, true);
  const reg = await registry({ remote: true });
  const dispatch = createDispatcher({ name: "t", version: "0", commit: null, listTools: () => reg.listTools(), callTool: (p, ctx) => reg.callTool(p, ctx), log: () => {} });
  const inputs = Object.fromEntries(Array.from({ length: MAX_LOAD_INPUTS }, (_, i) => ["k" + i, "v"]));
  const priced = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "price_noodle", arguments: { graph: pad, inputs } } });
  assert.equal(priced.error, undefined, priced.error && priced.error.message);
  assert.ok(!codes(priced.result.structuredContent.thisServer.refusals).includes("GRAPH_TOO_LARGE"), "the graph fits the byte limit");

  // Every graph and share fixture this repository ships (the size check's corpus, below) goes through as a graph argument.
  for (const graph of await corpus()) {
    const r = await createDispatcher({ name: "t", version: "0", commit: null, listTools: () => [], callTool: async () => ({ content: [] }), log: () => {} })(
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run_noodle", arguments: { graph, inputs: {} } } });
    assert.equal(r.error, undefined, r.error && r.error.message);
  }
});

test("behind the dispatcher no payment gate hashes an argument holding more values than any tool takes: Nano quote and resume, NEAR and NanoUSD resume", async () => {
  const N = MAX_ARGUMENT_VALUES + 1;
  const front = (w) => createDispatcher({ name: "t", version: "0", commit: null, listTools: w.listTools, callTool: w.callTool, log: () => {} });
  const call = (dispatch, name, args) => dispatch({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
  const paymentIdOf = (r) => (JSON.stringify((r.result && r.result.structuredContent) || {}).match(/"paymentId":"([^"]+)"/) || [])[1];
  const refusedUnread = async (dispatch, name, args, seen, what) => {
    const r = await call(dispatch, name, args);
    assert.equal(r.error && r.error.code, -32602, `${what}: ${r.error ? r.error.message : text(r.result).slice(0, 200)}`);
    assert.equal(seen.reads, 0, `${what}: no value was read`);
  };

  // Nano: a saved tool's input holding the names, quoted and resumed.
  const tool = { name: "poster", description: "Makes a poster.", inputSchema: { type: "object", properties: { Idea: { type: "string" } } } };
  const nanoGate = createChargeGate({ address: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet", publicBase: "http://pay.test",
    usd: 0.05, xnoUsd: 1, waitMs: 1, pollMs: 50, ops: {
      rpc: async (q) => (q.action === "receivable" ? { blocks: {} } : { history: [] }),
      transfer: async () => { throw new Error("no transfers here"); }, pocket: async () => {},
    } });
  const nanoFront = front(nanoGate.wrapRegistry({ tools: [tool], listTools: () => [tool], callTool: async () => { throw new Error("no runs here"); } }));
  const nanoId = paymentIdOf(await call(nanoFront, "poster", { Idea: "a red kite" }));
  assert.match(String(nanoId), /^pay_/);
  for (const extra of [{}, { _payment_id: nanoId }]) {
    const c = countedInputs(N);
    await refusedUnread(nanoFront, "poster", { Idea: c.inputs, ...extra }, c.seen, `Nano ${extra._payment_id ? "resume" : "quote"}`);
  }

  // NEAR: a run_noodle quote, resumed with input names or field names added.
  const reg = await registry({ remote: true });
  const out = await mkdtemp(join(tmpdir(), "caller-name-caps-gates-"));
  dirs.push(out);
  const key = await throwawayNearKey();
  const chain = createFakeChain();
  chain.addAccount("merchant.testnet", parseNearToYocto("10"), key.publicKey);
  const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
  const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: "merchant.testnet" });
  const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: "merchant.testnet", ledger, schedule: () => null });
  let dust = 101;
  const nearFront = front(createNearGate({ merchantId: "merchant.testnet", network: "testnet", rpc, ledger, refunder, baseUrl: nano.url,
    rate: createNearUsdRate({ staticUsd: "3.64" }), randomInt: () => dust++, log: () => {} }).wrapRegistry(reg));
  const runArgs = () => ({ graph: structuredClone(WORKED_GRAPH), inputs: { Idea: "a red kite" } });
  const nearId = paymentIdOf(await call(nearFront, "run_noodle", runArgs()));
  assert.match(String(nearId), /^nq_/);
  {
    const c = countedInputs(N);
    await refusedUnread(nearFront, "run_noodle", { ...runArgs(), inputs: c.inputs, _payment_id: nearId }, c.seen, "NEAR resume, input names");
    const f = countedInputs(N);
    const args = runArgs();
    args.graph.nodes[0].fields = f.inputs;
    await refusedUnread(nearFront, "run_noodle", { ...args, _payment_id: nearId }, f.seen, "NEAR resume, field names");
  }

  // NanoUSD: the same resume on the door.
  const doorNode = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const door = await createNanusdDoor({ registry: reg, transport: doorNode.transport, stateDir: await recordedDoorState(doorNode),
    baseUrl: nano.url, log: () => {}, config: { serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
      seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
  const doorFront = front(door.wrapped);
  const doorId = paymentIdOf(await call(doorFront, "run_noodle", runArgs()));
  assert.match(String(doorId), /^uq_/);
  const c = countedInputs(N);
  await refusedUnread(doorFront, "run_noodle", { ...runArgs(), inputs: c.inputs, _payment_id: doorId }, c.seen, "NanoUSD resume, input names");
  assert.equal(nano.runs(), 0);
});

test("progress notifications repeat only a string or number token of bounded length, over HTTP and stdio", async () => {
  assert.equal(MAX_PROGRESS_TOKEN_CHARS, 1000);
  const long = "t".repeat(MAX_PROGRESS_TOKEN_CHARS + 1);
  for (const ok of ["p", "t".repeat(MAX_PROGRESS_TOKEN_CHARS), 0, 42, -1.5]) assert.equal(progressTokenOf({ _meta: { progressToken: ok } }), ok);
  for (const bad of [long, { k: "v" }, ["v"], true, null, NaN, Infinity]) assert.equal(progressTokenOf({ _meta: { progressToken: bad } }), undefined, typeof bad);
  for (const params of [undefined, null, "x", {}, { _meta: "x" }]) assert.equal(progressTokenOf(params), undefined);

  // The tool announces a step at once, so a progress notification is written whenever the call has a token.
  const callTool = async (params, ctx) => {
    if (ctx && typeof ctx.announce === "function") ctx.announce("step one");
    return { content: [{ type: "text", text: "done" }] };
  };
  const server = await serveHttp({ host: "127.0.0.1", port: 0, name: "t", version: "0", listTools: () => [], callTool,
    publicBase: "http://pay.test", progressMs: 60_000, log: () => {} });
  const sse = async (id, token) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "x", arguments: {}, _meta: { progressToken: token } } }) });
    return r.text();
  };
  try {
    assert.match(await sse(1, "p-1"), /"progressToken":"p-1","progress":1,"message":"step one"/);
    for (const [i, token] of [long, { k: long }, [long]].entries()) {
      const body = await sse(2 + i, token);
      assert.doesNotMatch(body, /notifications\/progress/, `token ${i}`);
      assert.match(body, /"text":"done"/, `token ${i}`);
      assert.ok(body.length < MAX_PROGRESS_TOKEN_CHARS, `token ${i}: ${body.length} characters streamed back`);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  // stdio: the same rule.
  const input = new PassThrough(), output = new PassThrough();
  let written = "";
  output.setEncoding("utf8");
  output.on("data", (s) => { written += s; });
  serveMcp({ input, output, name: "t", version: "0", listTools: () => [], callTool, log: () => {}, onClose: () => {} });
  const replies = () => written.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const tokens = ["p-1", long, { k: long }, 7];
  tokens.forEach((token, i) => input.write(JSON.stringify({ jsonrpc: "2.0", id: 10 + i, method: "tools/call", params: { name: "x", arguments: {}, _meta: { progressToken: token } } }) + "\n"));
  for (let waited = 0; replies().filter((m) => m.id >= 10).length < tokens.length; waited++) {
    assert.ok(waited < 500, "every stdio call was answered");
    await new Promise((r) => setTimeout(r, 10));
  }
  const progress = replies().filter((m) => m.method === "notifications/progress").map((m) => m.params.progressToken);
  assert.deepEqual(progress.sort(), [7, "p-1"].sort());
  input.end();
});

/** Every graph and share fixture this repository ships, plus values JSON writes in more bytes than characters. */
async function corpus() {
  const out = [WORKED_GRAPH];
  for (const dir of ["tests/fixtures", "tests/fixtures/share", "examples"]) {
    let names = [];
    try { names = await readdir(new URL(`../${dir}/`, import.meta.url)); } catch { continue; }
    for (const name of names.filter((n) => n.endsWith(".json"))) {
      try { out.push(JSON.parse(await readFile(new URL(`../${dir}/${name}`, import.meta.url), "utf8"))); } catch { /* not JSON */ }
    }
  }
  out.push(
    { v: 1, nodes: [{ id: "é \"\\\n", type: "text", fields: { text: "\u{1F98A} \u0000 \t", n: 12345.678, ok: true, none: null } }], links: [] },
    { a: [1, , undefined, () => 1, Symbol("s"), [], {}], b: undefined, c: () => 1, d: new Date(0), e: new String("abc"), f: new Number(5), g: { toJSON: () => "x".repeat(50) } },
    "a string", 42, null, true, [], {},
  );
  return out;
}

test("the size check's quick count never exceeds the JSON bytes of any graph, so it never refuses one that fits", async () => {
  const all = await corpus();
  assert.ok(all.length >= 10, `corpus of ${all.length}`);
  for (const [i, v] of all.entries()) {
    const exact = Buffer.byteLength(JSON.stringify(v) ?? "");
    for (const cap of [0, 10, 1000, 1e9]) {
      const low = jsonBytesAtLeast(v, cap);
      assert.ok(low <= exact || (low > cap && exact > cap), `item ${i}, cap ${cap}: counted ${low}, JSON is ${exact} bytes`);
    }
    assert.ok(jsonBytesAtLeast(v, 1e9) <= exact, `item ${i}: counted ${jsonBytesAtLeast(v, 1e9)}, JSON is ${exact} bytes`);
  }
  // A list of names kept from an earlier count can only undercount: here every name but one was deleted
  // since, including an own "__proto__" (reading it now would reach the prototype).
  const many = JSON.parse(`{"__proto__":{"x":1},${Array.from({ length: 5000 }, (_, i) => `"k${i}":"v"`).join(",")}}`);
  assert.ok(jsonBytesAtLeast(many, 1e9) <= Buffer.byteLength(JSON.stringify(many)));
  delete many.__proto__;
  for (let i = 1; i < 5000; i++) delete many["k" + i];
  assert.equal(JSON.stringify(many), '{"k0":"v"}');
  assert.ok(jsonBytesAtLeast(many, 1e9) <= 10, `counted ${jsonBytesAtLeast(many, 1e9)} for a 10-byte object`);
});

test("the size check's quick count leaves out a member JSON leaves out: a toJSON that answers undefined, a kept name made non-enumerable since", () => {
  const long = "n".repeat(500);
  // JSON.stringify leaves a member out when its value's toJSON (own or inherited) answers undefined or a function.
  const leftOut = [{ toJSON: () => undefined }, { toJSON: () => () => 1 }, Object.assign(Object.create({ toJSON() { return undefined; } }), { x: 1 })];
  for (const [i, value] of leftOut.entries()) {
    const v = { [long]: value };
    assert.equal(JSON.stringify(v), "{}");
    assert.ok(jsonBytesAtLeast(v, 1e9) <= 2, `value ${i}: counted ${jsonBytesAtLeast(v, 1e9)} for a 2-byte object`);
  }
  // So an in-process caller's graph that fits is not refused as too large because of one.
  const graph = { v: 1, nodes: [{ id: "c", type: "comment", fields: { text: "", ["x".repeat(DEFAULT_LIMITS.maxGraphBytes)]: { toJSON: () => undefined } } }], links: [] };
  assert.ok(Buffer.byteLength(JSON.stringify(graph)) < 200);
  assert.ok(!codes(checkGraphSafety(graph).refusals).includes("GRAPH_TOO_LARGE"));
  // An object with enough names to keep its list (4,096), all but one made non-enumerable after it was counted.
  const many = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [long + i, "v"]));
  assert.ok(jsonBytesAtLeast(many, 1e9) <= Buffer.byteLength(JSON.stringify(many)));
  for (let i = 1; i < 5000; i++) Object.defineProperty(many, long + i, { enumerable: false });
  const exact = Buffer.byteLength(JSON.stringify(many));
  assert.ok(exact < 600, `${exact} bytes`);
  assert.ok(jsonBytesAtLeast(many, 1e9) <= exact, `counted ${jsonBytesAtLeast(many, 1e9)} for a ${exact}-byte object`);
});

test("a graph plainly over the byte cap is refused after reading a few of its names; one near the cap is still measured exactly", () => {
  // 100,000 names in one node's fields: about 1.2 MB of JSON.
  const fields = {};
  for (let i = 0; i < 100_000; i++) fields["k" + i] = "v";
  let reads = 0;
  const counted = new Proxy(fields, { get(t, k, r) { if (typeof k === "string" && /^k\d+$/.test(k)) reads++; return Reflect.get(t, k, r); } });
  const graph = { v: 1, nodes: [{ id: "n", type: "comment", fields: counted }], links: [] };
  const r = checkGraphSafety(graph);
  assert.deepEqual(codes(r.refusals), ["GRAPH_TOO_LARGE"]);
  assert.equal(r.refusals[0].message, `the graph is more than ${DEFAULT_LIMITS.maxGraphBytes} bytes of JSON, the most this server accepts`);
  assert.equal(r.workflowGraph, null);
  assert.ok(reads > 0 && reads < 50_000, `read ${reads} of 100000 values`);

  // At the boundary the exact count decides, as before: a graph of exactly the cap fits and one byte more does not,
  // and text that UTF-8 writes in two bytes a character (which the quick count takes as one) is still caught.
  const cap = DEFAULT_LIMITS.maxGraphBytes;
  const padded = (s) => ({ v: 1, nodes: [{ id: "c", type: "comment", fields: { text: s } }], links: [] });
  const base = Buffer.byteLength(JSON.stringify(padded("")));
  const fits = padded("x".repeat(cap - base));
  assert.equal(Buffer.byteLength(JSON.stringify(fits)), cap);
  assert.ok(!codes(checkGraphSafety(fits).refusals).includes("GRAPH_TOO_LARGE"));
  const over = checkGraphSafety(padded("x".repeat(cap - base + 1)));
  assert.deepEqual(codes(over.refusals), ["GRAPH_TOO_LARGE"]);
  const wide = padded("é".repeat(Math.ceil((cap - base) / 2) + 1));
  assert.ok(jsonBytesAtLeast(wide, cap) <= cap, "the quick count lets it through");
  const exact = checkGraphSafety(wide);
  assert.deepEqual(codes(exact.refusals), ["GRAPH_TOO_LARGE"]);
  assert.equal(exact.refusals[0].message, `the graph is ${Buffer.byteLength(JSON.stringify(wide))} bytes of JSON; this server accepts at most ${cap}`);
});
