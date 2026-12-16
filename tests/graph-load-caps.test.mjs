/**
 * No caller's graph makes the engine load thousands of nodes on a path that
 * answers strangers (audit 2026-12-14, final verification: free-listener-node-load-stall,
 * creators-check-node-load-stall).
 *
 * The engine's Workflow loader takes time that grows with the square of the
 * node count (about 40 ms at 400 nodes, 20 s at 9,500) and runs on the event
 * loop every caller shares. The NEAR gate refused such graphs before loading
 * them (custom-workflow.mjs preloadCheck), but other paths loaded them whole:
 *   - a free --serve listener's price_noodle (its run check holds no node count
 *     against callers: 8,000 tiny nodes held every caller for 25 s), and its
 *     run_noodle, also with --allow-unsafe-graphs;
 *   - the NanoUSD door's quote, which checked through the shared registry
 *     before its own limits;
 *   - the anonymous creators check (9,000 nodes, 38 s).
 * Each must now refuse such a graph before the engine sees it, in well under a
 * second, while a graph of honest size still loads and is checked as before.
 *
 * Offline: a mocked NanoGPT on loopback and an in-process NanoUSD node.
 * The graphs here are large, so nothing large is ever deep-compared: only
 * refusal codes (at most a few) and lengths are asserted.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools, ParamsError } from "../src/tools.mjs";
import { checkGraphSafety, preloadCheck, MAX_LOAD_NODES } from "../src/custom-workflow.mjs";
import { createHostedWorkflows } from "../src/hosted-workflows.mjs";
import { createNanusdDoor } from "../src/nanusd/host.mjs";
import { recordedDoorState } from "./fixtures/nanusd-door-state.mjs";
import { createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { hashNanusdBlock } from "../src/nanusd/wallet.mjs";
import { nanoGptMock } from "./fixtures/near-fake-chain.mjs";

/** `n` tiny text nodes and no links: about 26 bytes a node, so 6,000 fit every byte limit here. */
const tiny = (n) => ({ v: 1, nodes: Array.from({ length: n }, (_, i) => ({ id: "n" + i, type: "text" })), links: [] });
const codes = (refusals) => [...new Set((refusals || []).map((r) => r.code))];
const MANY = 6000; // loading this took about 10 s before; refusing it unloaded takes milliseconds
const FAST_MS = 1500;

let nano;
const dirs = [];
before(async () => { nano = nanoGptMock(); await nano.listen(); });
after(async () => { await nano.close(); await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

async function registry(opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "graph-load-caps-"));
  dirs.push(dir);
  return loadTools({ dirs: [], apiKey: "test-key", baseUrl: nano.url, outDir: dir, publicBase: "http://127.0.0.1:1", log: () => {}, ...opts });
}

async function timed(fn) {
  const t0 = performance.now();
  let value, error;
  try { value = await fn(); } catch (e) { error = e; }
  return { value, error, ms: performance.now() - t0 };
}

test("with no node cap in the limits, the engine still loads at most MAX_LOAD_NODES nodes", async () => {
  assert.equal(MAX_LOAD_NODES, 400);
  const free = { maxNodes: Infinity };
  const { value: r, ms } = await timed(() => checkGraphSafety(tiny(MANY), { limits: free }));
  assert.deepEqual(codes(r.refusals), ["TOO_MANY_NODES"]);
  assert.match(r.refusals[0].message, /the graph has 6000 nodes \(comments included\); this server accepts at most 400$/);
  assert.ok(r.workflowGraph === null, "not loaded");
  assert.ok(ms < FAST_MS, `refused in ${Math.round(ms)} ms`);
  // At the cap the graph loads and is checked as before.
  const at = checkGraphSafety(tiny(MAX_LOAD_NODES), { limits: free });
  assert.equal(at.refusals.length, 0);
  assert.ok(at.workflowGraph, "loaded");
  assert.equal(preloadCheck(tiny(MAX_LOAD_NODES + 1), { limits: free }).loadable, false);
  // A server with a node cap keeps loading a graph a little over it, so price_noodle can price it.
  assert.equal(preloadCheck(tiny(41)).loadable, true);
  assert.equal(preloadCheck(tiny(161)).loadable, false);
});

test("free --serve listener: price_noodle and run_noodle refuse thousands of nodes before loading them", async () => {
  const reg = await registry({ remote: true });
  const graph = tiny(MANY);
  const price = await timed(() => reg.callTool({ name: "price_noodle", arguments: { graph } }));
  assert.equal(price.error, undefined, price.error && price.error.message);
  assert.ok(price.ms < FAST_MS, `price_noodle answered in ${Math.round(price.ms)} ms`);
  const here = price.value.structuredContent.thisServer;
  assert.equal(here.ok, false);
  assert.deepEqual(codes(here.refusals), ["TOO_MANY_NODES"]);
  assert.match(here.refusals[0].message, /this server accepts at most 400/);
  const run = await timed(() => reg.callTool({ name: "run_noodle", arguments: { graph } }));
  assert.ok(run.ms < FAST_MS, `run_noodle answered in ${Math.round(run.ms)} ms`);
  assert.ok(run.error, "refused");
  assert.match(run.error.message, /the graph has 6000 nodes/);
  assert.equal(nano.runs(), 0);
  // A graph at the cap still loads there and is checked as before (its text nodes are inputs, left missing here).
  const at = await reg.callTool({ name: "price_noodle", arguments: { graph: tiny(MAX_LOAD_NODES) } });
  assert.deepEqual(codes(at.structuredContent.thisServer.refusals), ["BAD_INPUTS"]);
});

test("free --serve listener with --allow-unsafe-graphs: a graph far over the load cap is still refused unloaded", async () => {
  const reg = await registry({ remote: true, allowUnsafeGraphs: true });
  const graph = tiny(MANY);
  const price = await timed(() => reg.callTool({ name: "price_noodle", arguments: { graph } }));
  assert.equal(price.error, undefined, price.error && price.error.message);
  assert.ok(price.ms < FAST_MS, `price_noodle answered in ${Math.round(price.ms)} ms`);
  assert.deepEqual(codes(price.value.structuredContent.thisServer.refusals), ["TOO_MANY_NODES"]);
  const run = await timed(() => reg.callTool({ name: "run_noodle", arguments: { graph } }));
  assert.ok(run.ms < FAST_MS, `run_noodle answered in ${Math.round(run.ms)} ms`);
  assert.ok(run.error, "refused");
  assert.match(run.error.message, /does not load a graph this large: the graph has 6000 nodes/);
  // The operator's trusted network keeps its looser rules below the cap: 401 links over 50 nodes still load.
  const fifty = tiny(50);
  fifty.links = Array.from({ length: 401 }, (_, i) => ({ id: "l" + i, from: { node: "n0", port: "text" }, to: { node: "n" + (1 + (i % 49)), port: "text" } }));
  const loose = await reg.callTool({ name: "price_noodle", arguments: { graph: fifty } });
  assert.ok(!codes(loose.structuredContent.thisServer.refusals).includes("TOO_MANY_LINKS"));
  // Over stdio the caller is the operator: no load cap.
  const local = await registry();
  const mine = await local.callTool({ name: "price_noodle", arguments: { graph: tiny(MAX_LOAD_NODES + 1) } });
  assert.ok(!codes(mine.structuredContent.thisServer.refusals).includes("TOO_MANY_NODES"));
});

test("NanoUSD door: a quote for thousands of nodes is refused by the door's own limits before the registry loads it", async () => {
  for (const allowUnsafeGraphs of [false, true]) {
    const reg = await registry({ remote: true, allowUnsafeGraphs });
    const doorNode = createMockNanusdNode({ hashBlock: hashNanusdBlock });
    const door = await createNanusdDoor({ registry: reg, transport: doorNode.transport, stateDir: await recordedDoorState(doorNode),
      baseUrl: nano.url, log: () => {}, config: { serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
        seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
    assert.equal(door.active, true);
    let loads = 0;
    const real = reg.prepareRunNoodle;
    reg.prepareRunNoodle = (...a) => { loads++; return real.apply(reg, a); };
    const quote = await timed(() => door.wrapped.callTool({ name: "run_noodle", arguments: { graph: tiny(MANY) } }));
    reg.prepareRunNoodle = real;
    assert.ok(quote.ms < FAST_MS, `unsafe=${allowUnsafeGraphs}: answered in ${Math.round(quote.ms)} ms`);
    assert.ok(quote.error, "refused, nothing quoted");
    assert.deepEqual(codes(quote.error.refusals), ["TOO_MANY_NODES"]);
    assert.match(quote.error.message, /this server accepts at most 40\b/, "the door's own cap");
    assert.equal(loads, 0, "the shared registry never saw the graph");
  }
});

test("creators check: thousands of nodes are refused before the engine loads them, from an anonymous caller", async () => {
  const dir = await mkdtemp(join(tmpdir(), "graph-load-caps-hosted-"));
  dirs.push(dir);
  const hw = createHostedWorkflows({ dir, callTool: async () => ({}), publicBase: "http://127.0.0.1:1", merchant: "m.testnet", network: "testnet", baseUrl: nano.url, log: () => {} });
  const graph = tiny(MANY);
  const r = await timed(() => hw.check({ graph, name: "x", description: "y" }, { client: "203.0.113.9" }));
  assert.ok(r.ms < FAST_MS, `refused in ${Math.round(r.ms)} ms`);
  assert.ok(r.error, "refused");
  assert.ok(r.error instanceof ParamsError, r.error.message);
  assert.match(r.error.message, /the graph has 6000 nodes \(comments included\); this server accepts at most 40\b/);
  assert.deepEqual(codes(r.error.refusals), ["TOO_MANY_NODES"]);
  // The same as a JSON string, as the browser posts it.
  const s = await timed(() => hw.check({ graph: JSON.stringify(graph), name: "x", description: "y" }, { client: "203.0.113.10" }));
  assert.ok(s.ms < FAST_MS && s.error, `string form refused in ${Math.round(s.ms)} ms`);
  // A graph a little over the cap still reaches the price check, which names the cap as before.
  const some = await hw.check({ graph: tiny(41), name: "x", description: "y" }, { client: "203.0.113.11" }).catch((e) => e);
  assert.ok(some instanceof ParamsError);
  assert.doesNotMatch(some.message, /accepts at most 400/);
});
