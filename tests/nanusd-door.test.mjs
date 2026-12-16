/**
 * The NanoUSD door: CLI/hosted composition (src/nanusd/host.mjs) and
 * wallet ops (src/nanusd/wallet.mjs). Offline only — the mock NanUSD
 * node is the chain, a fixed seed is the merchant, nothing is live.
 *
 * What must hold:
 *   - activation is config-only and the rail flag ships OFF: a
 *     configured door with the flag off answers /nanusd/health 503
 *     {active:false} exactly as the DNS-PREP verification list specifies;
 *   - flag-on against the mock node, the full quote → pay → run once →
 *     settle +20% → change-in-NANUSD flow runs through the route core
 *     with the REAL wallet broadcasting through the mock node's process
 *     action (pocketing first), and replay never re-runs or re-sends;
 *   - the wallet's journal makes a repeated broadcast one block, and a
 *     nano_ destination is refused before anything is signed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { serveHttp } from "../src/http.mjs";
import { createMockNanusdNode, createNanusdRpc } from "../src/nanusd/rpc.mjs";
import { createNanusdWallet, resolveWalletKey, nanusdAddressForSecret, hashNanusdBlock } from "../src/nanusd/wallet.mjs";
import { nanusdConfig, createNanusdDoor, createNanusdEstimator } from "../src/nanusd/host.mjs";
import { RAW_PER_NANUSD } from "../src/nanusd/units.mjs";
import { WORKED_GRAPH, WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";

const BIN = fileURLToPath(new URL("../bin/nanoodle-mcp.mjs", import.meta.url));
const SEED = "11".repeat(32);
const PAYER_SEED = "22".repeat(32);
const merchant = nanusdAddressForSecret(resolveWalletKey({ seed: SEED }));
const payer = nanusdAddressForSecret(resolveWalletKey({ seed: PAYER_SEED }));
const NANO_ADDR = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";

function fakeRegistry() {
  const tools = [
    { name: "run_noodle", description: "Run a workflow", inputSchema: { type: "object", properties: { graph: { type: "object" } } } },
    { name: "price_noodle", description: "Price a workflow", inputSchema: { type: "object", properties: {} } },
    { name: "poster", description: "Make a poster", inputSchema: { type: "object", properties: {} } },
  ];
  const state = { runs: 0 };
  return {
    tools, state, estimates: {}, costs: {},
    listTools: () => tools,
    prepareCall: () => {},
    // The real prepareRunNoodle's shape (src/tools.mjs): the graph to run and
    // its catalogs, no pricing. A fake that returned a `pricing` field once hid
    // that the door never priced the graph (audit rails-2).
    prepareRunNoodle: async (args, { read } = {}) => ({
      graph: read.graph, workflowGraph: read.graph, inputs: read.inputs, wf: null,
      catalogs: WORKED_CATALOGS, source: read.source, url: read.url ?? null,
    }),
    quoteDeposit: () => null,
    callTool: async (params) => {
      if (params.name === "price_noodle") return { content: [{ type: "text", text: "priced" }] };
      state.runs++;
      return { content: [{ type: "text", text: "ran" }], costUsd: 0.30 };
    },
  };
}

const doorConfig = (over = {}) => ({
  serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.nanoodle.com", rpcUrl: null,
  seed: SEED, privateKey: null, merchant: null, enabled: false, openingDepositUsd: "0.50", ...over,
});

test("config: no serve spec, no door; a nano_ merchant is refused at config time", () => {
  assert.equal(nanusdConfig({ env: {} }), null);
  assert.throws(() => nanusdConfig({ env: { NANUSD_SERVE: "8403", NANUSD_MERCHANT: NANO_ADDR } }), /usd_/);
  const cfg = nanusdConfig({ env: { NANUSD_SERVE: "8403", NANUSD_PUBLIC_URL: "https://nanusd.nanoodle.com", NANOODLE_NANUSD_ENABLED: "1" } });
  assert.equal(cfg.enabled, true);
});

test("estimator: forecast signal prices the deposit; no signal falls back to the opening deposit", async () => {
  const registry = fakeRegistry();
  registry.estimates = { poster: { usd: 0.40, exact: true, unpriced: 0 } };
  const estimate = createNanusdEstimator({ registry });
  assert.equal(await estimate("poster", {}), "0.60"); // 0.40 × 1.2 markup-basis × 1.25 exact headroom
  // run_noodle: the graph's own deposit, as price_noodle and the NEAR gate compute it.
  assert.equal(await estimate("run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse" } }), "0.03");
  const bare = createNanusdEstimator({ registry: fakeRegistry() });
  assert.equal(await bare("poster", {}), "0.50");
});

test("wallet: pockets receivables, sends change once, journals the broadcast, refuses nano_ destinations", async () => {
  const mock = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const rpc = createNanusdRpc({ transport: mock.transport });
  const dir = mkdtempSync(join(tmpdir(), "nanusd-wallet-"));
  try {
    const wallet = createNanusdWallet({ secretKey: resolveWalletKey({ seed: SEED }), rpc, journalFile: join(dir, "journal.json") });
    assert.equal(wallet.address, merchant);
    await assert.rejects(() => wallet.broadcast({ to: NANO_ADDR, amountAtomic: "1", idempotencyKey: "k0" }), /usd_/);
    mock.injectSend({ hash: "F00D".padEnd(64, "0"), from: payer, to: merchant, amountRaw: (2n * RAW_PER_NANUSD).toString() });
    const change = (RAW_PER_NANUSD / 10n).toString(); // 0.1 NANUSD
    const hash = await wallet.broadcast({ to: payer, amountAtomic: change, idempotencyKey: "q1:change" });
    assert.equal(mock.outbound.length, 1);
    assert.equal(mock.outbound[0].to, payer);
    assert.equal(mock.outbound[0].amountRaw, change);
    assert.equal(mock.outbound[0].hash, hash);
    // Same idempotency key again: the journal answers, no second block.
    const again = await wallet.broadcast({ to: payer, amountAtomic: change, idempotencyKey: "q1:change" });
    assert.equal(again, hash);
    assert.equal(mock.outbound.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("flag OFF: the door serves its front page and llms.txt and answers health 503 active:false", async (t) => {
  const registry = fakeRegistry();
  const door = await createNanusdDoor({ registry, config: doorConfig() });
  assert.equal(door.active, false);
  assert.equal(door.gate, null);
  assert.match(door.reason, /NANOODLE_NANUSD_ENABLED/);
  const server = await serveHttp({
    host: "127.0.0.1", port: 0, name: "nanoodle-mcp", version: "test",
    listTools: () => [], callTool: async () => ({ content: [{ type: "text", text: "unavailable" }], isError: true }),
    nanusdGate: door.gate, nanusdHealth: door.health, nanusdSite: true,
    publicBase: "https://nanusd.nanoodle.com", log: () => {},
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const front = await fetch(base + "/");
  assert.equal(front.status, 200);
  assert.match(await front.text(), /in preparation/i);
  const llms = await fetch(base + "/llms.txt");
  assert.equal(llms.status, 200);
  assert.match(await llms.text(), /NanoUSD/);
  const health = await fetch(base + "/nanusd/health");
  assert.equal(health.status, 503);
  const body = await health.json();
  assert.equal(body.active, false);
  assert.equal(body.merchant, merchant);
  assert.equal(body.network, "NanUSD");
});

test("flag ON with a mock node: quote → pay → run once → settle +20% → NANUSD change through the real wallet; replay is free", async (t) => {
  const mock = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const registry = fakeRegistry();
  const door = await createNanusdDoor({ registry, config: doorConfig({ enabled: true }), transport: mock.transport });
  assert.equal(door.active, true);
  const server = await serveHttp({
    host: "127.0.0.1", port: 0, name: "nanoodle-mcp", version: "test",
    listTools: door.wrapped.listTools, callTool: door.wrapped.callTool,
    nanusdGate: door.gate, nanusdHealth: door.health, nanusdSite: true,
    publicBase: "https://nanusd.nanoodle.com", log: () => {},
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const health = await fetch(base + "/nanusd/health");
  assert.equal(health.status, 200);
  assert.equal((await health.json()).active, true);

  // A saved tool: the fake has no forecast for it, so the deposit is the
  // opening $0.50 and the $0.30 run leaves change. (An empty run_noodle graph
  // used to be quoted the flat $0.50 too; it is now refused unpriced.)
  await assert.rejects(door.wrapped.callTool({ name: "run_noodle", arguments: { graph: {} } }));
  const quote = await door.wrapped.callTool({ name: "poster", arguments: {} });
  const payment = quote.structuredContent.payment;
  assert.match(payment.paymentId, /^uq_/);
  assert.equal(payment.merchant, merchant);
  const q = door.gate.quote(payment.paymentId);
  mock.injectSend({ hash: "BEEF".padEnd(64, "0"), from: payer, to: merchant, amountRaw: q.depositAtomic });

  const status = await (await fetch(`${base}/nanusd/status/${payment.paymentId}`)).json();
  assert.equal(status.status, "paid");

  const done = await door.wrapped.callTool({ name: "poster", arguments: { _payment_id: payment.paymentId } });
  assert.equal(done.content[0].text, "ran");
  assert.equal(done.structuredContent.receipt.chargedUsd, "0.36");
  assert.equal(registry.state.runs, 1);
  // The change actually moved on the (mock) chain, in NANUSD, to the payer.
  const changeLeg = done.structuredContent.receipt.legs.refund;
  assert.equal(mock.outbound.length, 1);
  assert.equal(mock.outbound[0].to, payer);
  assert.equal(mock.outbound[0].amountRaw, changeLeg.amountAtomic);
  assert.equal(mock.outbound[0].hash, changeLeg.ref);

  const replay = await door.wrapped.callTool({ name: "poster", arguments: { _payment_id: payment.paymentId } });
  assert.equal(replay, done);
  assert.equal(registry.state.runs, 1);
  assert.equal(mock.outbound.length, 1);
});

test("flag ON but incomplete config stays inactive with the reason named", async () => {
  const noRpc = await createNanusdDoor({ registry: fakeRegistry(), config: doorConfig({ enabled: true }) });
  assert.equal(noRpc.active, false);
  assert.match(noRpc.reason, /NANUSD_RPC_URL/);
  const noSecret = await createNanusdDoor({ registry: fakeRegistry(), config: doorConfig({ enabled: true, rpcUrl: "http://127.0.0.1:9999", seed: null, merchant }) });
  assert.equal(noSecret.active, false);
  assert.match(noSecret.reason, /merchant secret/);
  await assert.rejects(
    () => createNanusdDoor({ registry: fakeRegistry(), config: doorConfig({ merchant: payer }) }),
    /does not match/);
});

test("CLI: the bin serves the NanoUSD door flag-off from env alone (the DNS-PREP posture)", { timeout: 60_000 }, async () => {
  const outDir = mkdtempSync(join(tmpdir(), "nanusd-bin-"));
  const graphsDir = mkdtempSync(join(tmpdir(), "nanusd-graphs-"));
  writeFileSync(join(graphsDir, "hi.json"), JSON.stringify({ nodes: [{ id: "t", type: "text", fields: { text: "hi" } }], links: [] }));
  const port = 18711, doorPort = 18712;
  const child = spawn(process.execPath, [BIN, "--graphs", graphsDir, "--serve", `127.0.0.1:${port}`, "--out", outDir], {
    env: {
      PATH: process.env.PATH, NANOGPT_API_KEY: "test-key", NANOGPT_BASE_URL: "http://127.0.0.1:9",
      NANUSD_SERVE: `127.0.0.1:${doorPort}`, NANUSD_PUBLIC_URL: `http://127.0.0.1:${doorPort}`,
      NANUSD_MERCHANT_SEED: SEED,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (c) => { stderr += c; });
  try {
    const deadline = Date.now() + 30_000;
    let health = null;
    while (Date.now() < deadline) {
      try { health = await fetch(`http://127.0.0.1:${doorPort}/nanusd/health`); break; }
      catch { await new Promise((r) => setTimeout(r, 250)); }
    }
    assert.ok(health, "the NanoUSD door listener answered");
    assert.equal(health.status, 503);
    const body = await health.json();
    assert.equal(body.active, false);
    assert.equal(body.merchant, merchant);
    const front = await (await fetch(`http://127.0.0.1:${doorPort}/`)).text();
    assert.match(front, /NanoUSD/);
    assert.match(stderr, /rail OFF/);
    assert.doesNotMatch(stderr, new RegExp(SEED.slice(0, 24)), "the merchant seed is never logged");
  } finally {
    child.kill("SIGKILL");
    rmSync(outDir, { recursive: true, force: true });
    rmSync(graphsDir, { recursive: true, force: true });
  }
});
