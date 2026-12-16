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
 *     nano_ destination is refused before anything is signed;
 *   - stage S7: the flag turns the door on only over a durable store and a
 *     recorded unit check the node confirms (with the flag off nothing is
 *     read, opened or created); a restart refunds a paid quote nobody ran by
 *     its run deadline and interrupts a run in progress with a full refund,
 *     each exactly once; a draining door settles what it holds and quotes
 *     nothing new.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { serveHttp } from "../src/http.mjs";
import { nanusdSitePage } from "../src/nanusd-site.mjs";
import { createMockNanusdNode, createNanusdRpc } from "../src/nanusd/rpc.mjs";
import { createNanusdWallet, resolveWalletKey, nanusdAddressForSecret, hashNanusdBlock } from "../src/nanusd/wallet.mjs";
import { nanusdConfig, createNanusdDoor, createNanusdEstimator, DRAINING_WORDS, NANUSD_STORE_FILE } from "../src/nanusd/host.mjs";
import { RAW_PER_NANUSD, MICRO_RAW, usdToRaw } from "../src/nanusd/units.mjs";
import { NANUSD_STRAY_WORDS } from "../src/nanusd/adapter.mjs";
import { recordUnitCheck, UNIT_CHECK_FILE } from "../src/nanusd/unit-check.mjs";
import { loadTools } from "../src/tools.mjs";
import { main as unitCheckMain } from "../scripts/nanusd-unit-check.mjs";
import { nanusdRollbackCheck } from "../scripts/rollback-check.mjs";
import { WORKED_GRAPH, WORKED_CATALOGS, nanoGptMock } from "./fixtures/near-fake-chain.mjs";
import { recordedDoorState } from "./fixtures/nanusd-door-state.mjs";

const BIN = fileURLToPath(new URL("../bin/nanoodle-mcp.mjs", import.meta.url));
const SEED = "11".repeat(32);
const PAYER_SEED = "22".repeat(32);
const merchant = nanusdAddressForSecret(resolveWalletKey({ seed: SEED }));
const payer = nanusdAddressForSecret(resolveWalletKey({ seed: PAYER_SEED }));
const NANO_ADDR = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
/** The flag-off front page before stage S7, for https://nanusd.nanoodle.com (the release before it's nanusdSitePage). */
const PRE_S7_FRONT_PAGE_SHA256 = "41be442692a36bad2f40c14c50d930d1348fd20faf06c57193dd2e2ddaaa2c68";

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
  // run_noodle is not a deposit: the sale core quotes it on exact-1 terms from its bound graph (stage S7).
  await assert.rejects(estimate("run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse" } }), /sale core/);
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
  const page = await front.text();
  assert.match(page, /in preparation/i);
  // Byte for byte the page before stage S7 (its SHA-256, taken from that release's nanusdSitePage):
  // nothing a visitor reads changes while the rail is off. The terms it sells under appear once it is on.
  assert.equal(createHash("sha256").update(page).digest("hex"), PRE_S7_FRONT_PAGE_SHA256);
  assert.match(page, /A failed run refunds the whole deposit, in NanoUSD\./);
  assert.doesNotMatch(page, /fails after some of its steps ran/);
  const on = nanusdSitePage({ publicBase: "https://nanusd.nanoodle.com", active: true });
  assert.match(on, /fails after some of its steps ran charges only those steps' model cost/);
  assert.doesNotMatch(on, /refunds the whole deposit/);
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
  const stateDir = await recordedDoorState(mock, { seed: SEED });
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const door = await createNanusdDoor({ registry, config: doorConfig({ enabled: true }), transport: mock.transport, stateDir });
  t.after(() => door.close());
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

// ---- Stage S7: the flag's guard, restarts over the durable store, draining ----

const ARGS = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
const textOf = (r) => (r.content || []).map((c) => c.text || "").join("\n");
const toPayer = (mock) => mock.outbound.filter((o) => o.to === payer);

/** A door over a real HTTP registry (as the bin builds it), on a clock the test moves; `wallet`: model steps paid by x402. */
async function realDoor({ nano, wallet, stateDir, mock, clock, workDir, draining = false }) {
  const funding = wallet ? { apiKey: null, payment: async (invoice) => nano.settleWalletInvoice(invoice.paymentId) } : { apiKey: "test-key" };
  const registry = await loadTools({ dirs: [], ...funding, baseUrl: nano.url, outDir: join(workDir, "out"),
    publicBase: "http://127.0.0.1:1", remote: true, log: () => {} });
  return createNanusdDoor({ registry, transport: mock.transport, baseUrl: nano.url, stateDir, now: () => clock.t, sweepMs: 0,
    config: doorConfig({ enabled: !draining, draining, publicUrl: "https://nanusd.example.test" }) });
}

/** A chain, a recorded unit check and a scratch directory, removed after the test. */
async function doorWorld(t, { clock = { t: Date.now() } } = {}) {
  const mock = createMockNanusdNode({ hashBlock: hashNanusdBlock, now: () => clock.t });
  const stateDir = await recordedDoorState(mock, { seed: SEED });
  const workDir = mkdtempSync(join(tmpdir(), "nanusd-door-s7-"));
  t.after(() => { rmSync(stateDir, { recursive: true, force: true }); rmSync(workDir, { recursive: true, force: true }); });
  return { mock, stateDir, workDir, clock };
}

let paySeq = 0;
async function quoteAndPay(door, mock) {
  const quote = await door.wrapped.callTool({ name: "run_noodle", arguments: ARGS });
  assert.ok(!quote.isError, textOf(quote));
  const { paymentId } = quote.structuredContent.payment;
  const q = door.gate.quote(paymentId);
  mock.injectSend({ hash: `5E${(++paySeq).toString(16)}`.padEnd(64, "0").toUpperCase(), from: payer, to: merchant, amountRaw: q.depositAtomic });
  await door.gate.detectPayments();
  assert.equal(door.gate.quote(paymentId).status, "paid");
  return { paymentId, q };
}

test("flag OFF: nothing is read, opened or created, and the off replies are the ones before stage S7", async (t) => {
  const { mock, stateDir } = await doorWorld(t);
  const before = readdirSync(stateDir).sort();
  for (const flag of [undefined, "0", "true", "yes"]) {
    const cfg = nanusdConfig({ env: { NANUSD_SERVE: "8403", NANUSD_PUBLIC_URL: "https://nanusd.nanoodle.com", ...(flag !== undefined && { NANOODLE_NANUSD_ENABLED: flag }) } });
    assert.equal(cfg.enabled, false, String(flag));
    assert.equal(cfg.draining, false, String(flag));
    const door = await createNanusdDoor({ registry: fakeRegistry(), config: { ...cfg, seed: SEED }, transport: mock.transport, stateDir });
    assert.equal(door.active, false);
    assert.equal(door.gate, null);
    assert.equal(door.wrapped, null);
    assert.equal(door.store, null);
    assert.equal(door.reason, "rail flag NANOODLE_NANUSD_ENABLED is not 1 — the rail ships OFF");
  }
  assert.deepEqual(readdirSync(stateDir).sort(), before, "no store was created");
  assert.equal(existsSync(join(stateDir, NANUSD_STORE_FILE)), false);
});

test("flag ON: the door opens only over a recorded unit check the node confirms; otherwise it stays off and says why", async (t) => {
  const clock = { t: Date.now() };
  const mock = createMockNanusdNode({ hashBlock: hashNanusdBlock, now: () => clock.t });
  const dir = mkdtempSync(join(tmpdir(), "nanusd-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const on = (stateDir) => createNanusdDoor({ registry: fakeRegistry(), config: doorConfig({ enabled: true }), transport: mock.transport, stateDir, sweepMs: 0 });
  const operator = nanusdAddressForSecret(resolveWalletKey({ seed: "44".repeat(32) }));

  // No state directory, or none recorded: off, and nothing created.
  assert.match((await on(null)).reason, /no state directory/);
  const none = await on(dir);
  assert.equal(none.active, false);
  assert.match(none.reason, /unit check has not been recorded/);
  assert.match(none.reason, /send exactly 0\.01 NANUSD to usd_/);
  assert.deepEqual(readdirSync(dir), []);

  // The node moved another amount for "0.01": nothing is recorded, and the operator is told what moved.
  const wrong = "A1".padEnd(64, "0");
  mock.injectSend({ hash: wrong, from: operator, to: merchant, amountRaw: (10n ** 27n).toString() });
  const rpc = createNanusdRpc({ transport: mock.transport });
  await assert.rejects(recordUnitCheck({ rpc, merchant, block: wrong, stateDir: dir }),
    (e) => e.code === "UNIT_MISMATCH" && /moved 1000000000000000000000000000 raw/.test(e.message) && /change units\.mjs/.test(e.message));
  assert.equal(existsSync(join(dir, UNIT_CHECK_FILE)), false);
  // Unconfirmed, or to someone else: not recorded either.
  const pending = "A2".padEnd(64, "0");
  mock.injectSend({ hash: pending, from: operator, to: merchant, amountRaw: usdToRaw("0.01").toString(), confirmed: false });
  await assert.rejects(recordUnitCheck({ rpc, merchant, block: pending, stateDir: dir }), (e) => e.code === "UNIT_CHECK_UNCONFIRMED");
  const elsewhere = "A3".padEnd(64, "0");
  mock.injectSend({ hash: elsewhere, from: merchant, to: operator, amountRaw: usdToRaw("0.01").toString() });
  await assert.rejects(recordUnitCheck({ rpc, merchant, block: elsewhere, stateDir: dir }), (e) => e.code === "UNIT_CHECK_DESTINATION");

  // The operator's script: exit 1 for a block that does not prove the unit, 0 for one that does; the seed is never printed.
  const io = () => { const o = { text: "" }; return { o, w: { write: (s) => { o.text += s; } } }; };
  const bad = io(), badErr = io();
  assert.equal(await unitCheckMain(["--out", dir, "--block", wrong], { env: { NANUSD_MERCHANT_SEED: SEED }, transport: mock.transport, out: bad.w, err: badErr.w }), 1);
  assert.match(badErr.o.text, /NOT recorded/);
  assert.equal(await unitCheckMain(["--out", dir, "--block", wrong], { env: {}, transport: mock.transport, out: bad.w, err: badErr.w }), 2, "no merchant");
  const good = "A4".padEnd(64, "0");
  mock.injectSend({ hash: good, from: operator, to: merchant, amountRaw: usdToRaw("0.01").toString() });
  const ok = io(), okErr = io();
  assert.equal(await unitCheckMain(["--out", dir, "--block", good.toLowerCase()], { env: { NANUSD_MERCHANT_SEED: SEED }, transport: mock.transport, out: ok.w, err: okErr.w }), 0, okErr.o.text);
  assert.match(ok.o.text, /Recorded: block A4/);
  assert.doesNotMatch(ok.o.text + okErr.o.text + bad.o.text + badErr.o.text, new RegExp(SEED.slice(0, 16)));
  const record = JSON.parse(readFileSync(join(dir, UNIT_CHECK_FILE), "utf8"));
  assert.equal(record.amountRaw, "10000000000000000000000000000");
  assert.equal(record.from, operator);
  const door = await on(dir);
  t.after(() => door.close());
  assert.equal(door.active, true, door.reason);

  // A record the server did not write, or that the node does not bear out, keeps the door off.
  const file = join(dir, UNIT_CHECK_FILE);
  const keep = readFileSync(file, "utf8");
  const rewrite = (r) => { rmSync(file); writeFileSync(file, JSON.stringify(r), { mode: 0o600 }); };
  rewrite({ ...record, block: "A5".padEnd(64, "0") });
  assert.match((await on(dir)).reason, /could not be confirmed on the NanUSD node/);
  rewrite({ ...record, merchant: operator });
  assert.match((await on(dir)).reason, /not this merchant/);
  rewrite({ ...record, rawExponent: 18 });
  assert.match((await on(dir)).reason, /another unit/);
  rewrite({ ...record, from: merchant });
  assert.match((await on(dir)).reason, /names a sender the node does not show/);
  rewrite(JSON.parse(keep));
  chmodSync(file, 0o644);
  assert.match((await on(dir)).reason, /cannot be read/);
});

for (const wallet of [false, true]) {
  const mode = wallet ? "Nano wallet" : "API key";

  test(`${mode}: a restart with a paid run_noodle quote nobody ran keeps it runnable until its run deadline, then refunds everything paid, once`, async (t) => {
    const nano = nanoGptMock({ walletPayments: wallet });
    await nano.listen();
    t.after(() => nano.close());
    const world = await doorWorld(t);
    const { mock, clock } = world;
    const open = () => realDoor({ nano, wallet, ...world });
    const d1 = await open();
    // Two paid quotes: one is refunded by a running door's sweep, the other at a restart.
    const swept = await quoteAndPay(d1, mock);
    clock.t += 5 * 60_000;
    const { paymentId, q } = await quoteAndPay(d1, mock);
    assert.equal(BigInt(q.depositAtomic) % MICRO_RAW, 0n, "the amount is on the micro-NANUSD grid");
    d1.close(); // the process stops here

    clock.t += 60_000;
    const d2 = await open();
    assert.equal(d2.gate.quote(paymentId).status, "paid", "still runnable inside its run window");
    assert.equal(d2.gate.quote(swept.paymentId).status, "paid");
    assert.equal(toPayer(mock).length, 0);
    clock.t = swept.q.runBy + 1000;
    await d2.gate.sweep();
    assert.equal(d2.gate.quote(swept.paymentId).status, "failed");
    assert.equal(toPayer(mock).length, 1);
    assert.equal(toPayer(mock)[0].amountRaw, swept.q.depositAtomic, "the sweep refunds everything paid");
    assert.equal(d2.gate.quote(paymentId).status, "paid", "the later quote's run window is still open");
    d2.close();

    clock.t = q.runBy + 1000;
    const d3 = await open();
    const r = d3.gate.quote(paymentId);
    assert.equal(r.status, "failed");
    assert.equal(toPayer(mock).length, 2, "refunded at start");
    assert.equal(toPayer(mock)[1].amountRaw, q.depositAtomic, "everything paid");
    assert.equal(r.receipt.refundRaw, q.depositAtomic);
    assert.equal(r.receipt.chargedRaw, "0");
    assert.equal(r.receipt.legs.refund.ref, toPayer(mock)[1].hash);
    const chats = nano.chatBodies().length;
    const answer = await d3.wrapped.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: paymentId } });
    assert.equal(answer.isError, true);
    assert.match(textOf(answer), /was not started by .*, so it did not run and nothing was charged/);
    assert.equal(nano.chatBodies().length, chats, "nothing ran");
    d3.close();

    const d4 = await open();
    await d4.gate.sweep();
    assert.equal(toPayer(mock).length, 2, "once each, across restarts");
    d4.close();
    // Nothing left for an older door to forget, once a draining door has received every transfer
    // it saw and its last receive is older than the history an older door matches by amount.
    const check = () => nanusdRollbackCheck(JSON.parse(readFileSync(join(world.stateDir, NANUSD_STORE_FILE), "utf8")), { now: clock.t });
    assert.equal(check().ok, false, "not before a draining door has counted what is receivable");
    const d5 = await realDoor({ nano, wallet, ...world, draining: true });
    await d5.gate.maintain();
    d5.close();
    assert.equal(Object.keys((await mock.transport({ action: "receivable", account: merchant })).blocks).length, 0, "every transfer received");
    const last = JSON.parse(readFileSync(join(world.stateDir, NANUSD_STORE_FILE), "utf8")).meta.lastReceiveAt;
    assert.ok(clock.t - last > 45 * 60_000, "the payments were received when the restarted door first looked, an hour ago");
    assert.equal(check().ok, true, "nothing left for an older door to forget");
  });

  test(`${mode}: a restart mid-run interrupts it and refunds everything paid, once, even when the old run finishes later`, async (t) => {
    let entered, release;
    const inChat = new Promise((r) => { entered = r; });
    const hold = new Promise((r) => { release = r; });
    const nano = nanoGptMock({ walletPayments: wallet, beforeChat: async () => { entered(); await hold; } });
    await nano.listen();
    t.after(() => { release(); return nano.close(); });
    const world = await doorWorld(t);
    const { mock } = world;
    const d1 = await realDoor({ nano, wallet, ...world });
    const { paymentId, q } = await quoteAndPay(d1, mock);
    const running = d1.wrapped.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: paymentId } });
    running.catch(() => {});
    await inChat;
    assert.equal(d1.gate.quote(paymentId).status, "running");

    // The process dies mid-run; a new one starts over the same store.
    const d2 = await realDoor({ nano, wallet, ...world });
    t.after(() => d2.close());
    const r = d2.gate.quote(paymentId);
    assert.equal(r.status, "failed");
    assert.match(r.error, /restarted while this run was in progress/);
    assert.equal(toPayer(mock).length, 1);
    assert.equal(toPayer(mock)[0].amountRaw, q.depositAtomic, "everything paid comes back");
    assert.equal(r.receipt.refundRaw, q.depositAtomic);

    // The old process's run comes back: it can neither settle over the new state nor send again.
    release();
    await running.then(() => {}, () => {});
    assert.equal(toPayer(mock).length, 1, "exactly one refund");
    assert.equal(d2.gate.quote(paymentId).status, "failed");
    const replay = await d2.wrapped.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: paymentId } });
    assert.equal(replay.isError, true);
    assert.match(textOf(replay), /restarted while this run was in progress/);
    assert.equal(toPayer(mock).length, 1);
  });
}

test("draining (NANOODLE_NANUSD_ENABLED=drain): a paid quote still runs and settles; nothing new is quoted; then the rollback check passes", async (t) => {
  const nano = nanoGptMock({});
  await nano.listen();
  t.after(() => nano.close());
  const world = await doorWorld(t);
  const { mock, clock } = world;
  assert.equal(nanusdConfig({ env: { NANUSD_SERVE: "8403", NANUSD_PUBLIC_URL: "https://x.test", NANOODLE_NANUSD_ENABLED: "drain" } }).draining, true);
  const d1 = await realDoor({ nano, wallet: false, ...world });
  const { paymentId, q } = await quoteAndPay(d1, mock);
  d1.close();
  const store = () => JSON.parse(readFileSync(join(world.stateDir, NANUSD_STORE_FILE), "utf8"));
  assert.equal(nanusdRollbackCheck(store(), { now: clock.t }).ok, false, "a paid quote blocks a rollback");

  const d2 = await realDoor({ nano, wallet: false, ...world, draining: true });
  t.after(() => d2.close());
  assert.equal(d2.active, true);
  const refused = await d2.wrapped.callTool({ name: "run_noodle", arguments: ARGS });
  assert.equal(refused.isError, true);
  assert.equal(textOf(refused), DRAINING_WORDS);
  assert.equal(d2.gate.store.size("quotes"), 1, "nothing new was quoted");
  const done = await d2.wrapped.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: paymentId } });
  assert.ok(!done.isError, textOf(done));
  const receipt = done.structuredContent.receipt;
  assert.equal(BigInt(receipt.chargedRaw) + BigInt(receipt.refundRaw), BigInt(q.depositAtomic), "charge + refund = what was sent");
  assert.equal(toPayer(mock).length, 1);
  assert.equal(toPayer(mock)[0].amountRaw, receipt.refundRaw, "the change on the chain is the receipt's, to the raw unit");
  // The sweep receives every transfer the door has seen and counts what is left; the check then waits
  // out the history an older door matches by amount (45 minutes after the last receive).
  await d2.gate.maintain();
  assert.deepEqual(store().meta.drain, { checkedAt: clock.t, receivable: 0 });
  assert.equal(nanusdRollbackCheck(store(), { now: clock.t }).ok, false);
  clock.t += 46 * 60_000;
  assert.equal(nanusdRollbackCheck(store(), { now: clock.t }).ok, true);
});

test("a restart after a send's block was published but before it was recorded as sent publishes nothing new", async (t) => {
  const { openJsonStore } = await import("../src/sale/json-store.mjs");
  const { ROUTE_TABLES } = await import("../src/pay/route-core.mjs");
  const { mock, stateDir, clock } = await doorWorld(t);
  const open = () => createNanusdDoor({ registry: fakeRegistry(), config: doorConfig({ enabled: true }), transport: mock.transport, stateDir, now: () => clock.t, sweepMs: 0 });
  const d1 = await open();
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const quote = await d1.wrapped.callTool({ name: "poster", arguments: {} });
    const { paymentId } = quote.structuredContent.payment;
    mock.injectSend({ hash: `C0DE${i}`.padEnd(64, "0"), from: payer, to: merchant, amountRaw: d1.gate.quote(paymentId).depositAtomic });
    const done = await d1.wrapped.callTool({ name: "poster", arguments: { _payment_id: paymentId } });
    assert.equal(done.content[0].text, "ran");
    ids.push(paymentId);
  }
  assert.equal(toPayer(mock).length, 2, "two changes went out");
  d1.close();
  // As if the process stopped right after the first change's block reached the node: the store still says
  // the block is unpublished and the send owed. The second send has moved the account's frontier past it.
  const file = join(stateDir, NANUSD_STORE_FILE);
  const store = openJsonStore({ file, kind: "nanusd-door", owner: { network: "NanUSD", merchant }, tables: [...ROUTE_TABLES, "blocks"] });
  store.transact((tx) => {
    tx.update("sends", ids[0], { status: "owed", ref: null, sentAt: undefined });
    tx.update("blocks", `${ids[0]}:refund`, { done: false });
  });
  const d2 = await open();
  t.after(() => d2.close());
  assert.equal(d2.gate.send(ids[0]).status, "sent", "pushed again at start");
  assert.equal(d2.gate.send(ids[0]).ref, toPayer(mock)[0].hash, "the same block");
  assert.equal(toPayer(mock).length, 2, "nothing new was published");
  assert.equal(d2.store.get("blocks", `${ids[0]}:refund`).done, true);
});

test("wallet: a prepared block an older release left behind, which the account has moved past, does not hold up other sends", async () => {
  const mock = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const rpc = createNanusdRpc({ transport: mock.transport });
  const entries = new Map([["old:refund", { hash: "DEAD".padEnd(64, "0"), block: { previous: "BEEF".padEnd(64, "0"), account: merchant }, to: payer, amountAtomic: "5", done: false }]]);
  const journal = {
    get: (k) => (entries.has(k) ? structuredClone(entries.get(k)) : null),
    set: (k, e) => { entries.set(k, structuredClone(e)); },
    pending: () => [...entries].filter(([, e]) => e.hash && !e.done),
  };
  const logs = [];
  const wallet = createNanusdWallet({ secretKey: resolveWalletKey({ seed: SEED }), rpc, journal, log: (l) => logs.push(l) });
  mock.injectSend({ hash: "F00E".padEnd(64, "0"), from: payer, to: merchant, amountRaw: RAW_PER_NANUSD.toString() });
  const hash = await wallet.broadcast({ to: payer, amountAtomic: "1000", idempotencyKey: "new:refund" });
  assert.equal(mock.outbound.length, 1);
  assert.equal(mock.outbound[0].hash, hash);
  assert.equal(entries.get("old:refund").done, false, "left for the operator, never marked sent");
  assert.ok(logs.some((l) => /can no longer be published/.test(l)), logs.join("\n"));
  // Its own key still fails loudly (its send stays owed) rather than signing a second block.
  await assert.rejects(wallet.broadcast({ to: payer, amountAtomic: "5", idempotencyKey: "old:refund" }));
  assert.equal(mock.outbound.length, 1);
});

// ---- Stage S7, repair 1: a late payer's own call, payments nobody has seen yet, the wallet's budget,
// ---- hand-edited records, the paths callers see, and a draining door's health ----

/** `p`, or { timedOut: true } after `ms`: a call that never answers fails its test instead of hanging it. */
function within(p, ms = 5000) {
  let timer;
  return Promise.race([p.finally(() => clearTimeout(timer)), new Promise((r) => { timer = setTimeout(() => r({ timedOut: true }), ms); })]);
}
const CHAT_GRAPH = { v: 1, nodes: [{ id: "w", type: "llm", name: "W", fields: { model: "z-ai/glm-5.3-flash", maxTokens: 50, prompt: "hi" } }], links: [] };
const SECOND_PAYER = nanusdAddressForSecret(resolveWalletKey({ seed: "33".repeat(32) }));
let repairSeq = 0;
const hashFor = (tag) => `${tag}${(++repairSeq).toString(16)}`.padEnd(64, "0").toUpperCase();

test("a payment that lands after its quote expired, then its payer's own call: answered with one full refund, and the door's scans never wait on that call (run_noodle)", async (t) => {
  const nano = nanoGptMock({});
  await nano.listen();
  t.after(() => nano.close());
  const world = await doorWorld(t);
  const { mock, clock } = world;
  const door = await realDoor({ nano, wallet: false, ...world });
  t.after(() => door.close());
  const quote = await door.wrapped.callTool({ name: "run_noodle", arguments: ARGS });
  const { paymentId } = quote.structuredContent.payment;
  const q = door.gate.quote(paymentId);
  clock.t = q.expiresMs + 60_000;
  mock.injectSend({ hash: hashFor("1A7E"), from: payer, to: merchant, amountRaw: q.depositAtomic });
  // The scan this call starts finds the late payment; it used to wait for this call's own lock, forever.
  const late = await within(door.wrapped.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: paymentId } }));
  assert.notEqual(late.timedOut, true, "the late payer's call answered");
  assert.equal(late.isError, true);
  assert.match(textOf(late), /expired before its payment arrived/);
  assert.equal(door.gate.quote(paymentId).status, "rejected");
  assert.equal(toPayer(mock).length, 1, "refunded once");
  assert.equal(toPayer(mock)[0].amountRaw, q.depositAtomic, "everything sent");
  // Every later scan answers, and another payer's quote is found, run and settled.
  const other = await door.wrapped.callTool({ name: "run_noodle", arguments: ARGS });
  const o = door.gate.quote(other.structuredContent.payment.paymentId);
  mock.injectSend({ hash: hashFor("0E"), from: SECOND_PAYER, to: merchant, amountRaw: o.depositAtomic });
  assert.notEqual((await within(door.gate.detectPayments())).timedOut, true, "a later scan answered");
  const done = await within(door.wrapped.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: o.id } }));
  assert.ok(!done.timedOut && !done.isError, textOf(done));
  assert.equal(door.gate.quote(o.id).status, "settled");
  const again = await within(door.wrapped.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: paymentId } }));
  assert.equal(again.isError, true);
  assert.equal(toPayer(mock).length, 1, "the replay sends nothing more");
});

test("a late payment and its payer's own call to a saved tool: answered with one full refund, and later scans still answer", async (t) => {
  const world = await doorWorld(t);
  const { mock, clock } = world;
  const registry = fakeRegistry();
  const door = await createNanusdDoor({ registry, config: doorConfig({ enabled: true }), transport: mock.transport, stateDir: world.stateDir, now: () => clock.t, sweepMs: 0 });
  t.after(() => door.close());
  const { paymentId } = (await door.wrapped.callTool({ name: "poster", arguments: {} })).structuredContent.payment;
  const q = door.gate.quote(paymentId);
  clock.t = q.expiresMs + 60_000;
  mock.injectSend({ hash: hashFor("5A7E"), from: payer, to: merchant, amountRaw: q.depositAtomic });
  const late = await within(door.wrapped.callTool({ name: "poster", arguments: { _payment_id: paymentId } }));
  assert.notEqual(late.timedOut, true, "the late payer's call answered");
  assert.equal(late.isError, true);
  assert.equal(door.gate.quote(paymentId).status, "rejected");
  assert.equal(registry.state.runs, 0, "nothing ran");
  assert.equal(toPayer(mock).length, 1);
  assert.equal(toPayer(mock)[0].amountRaw, q.depositAtomic);
  assert.notEqual((await within(door.gate.detectPayments())).timedOut, true, "a later scan answered");
  await door.gate.maintain();
  assert.equal(toPayer(mock).length, 1, "once");
});

test("an on-time payment nobody has called back for yet is never received before the door has seen it, so it is still found long after the node's history window", async (t) => {
  const nano = nanoGptMock({});
  await nano.listen();
  t.after(() => nano.close());
  const world = await doorWorld(t);
  const { mock, clock } = world;
  const door = await realDoor({ nano, wallet: false, ...world });
  t.after(() => door.close());
  const receivable = async () => Object.keys((await mock.transport({ action: "receivable", account: merchant })).blocks || {});
  // C pays and calls back at once; X pays on time just before C's run settles, and calls back 41 minutes later.
  const C = (await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: CHAT_GRAPH } })).structuredContent.payment;
  mock.injectSend({ hash: hashFor("C0"), from: SECOND_PAYER, to: merchant, amountRaw: door.gate.quote(C.paymentId).depositAtomic });
  await door.gate.detectPayments();
  const X = (await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: CHAT_GRAPH } })).structuredContent.payment;
  const xq = door.gate.quote(X.paymentId);
  const xHash = hashFor("FA1D");
  mock.injectSend({ hash: xHash, from: payer, to: merchant, amountRaw: xq.depositAtomic });
  const paidAt = clock.t;
  // C's change is a send from the merchant account. It used to receive every transfer first, X's too,
  // which then aged out of the history the scan reads. Now only what the door has seen is received.
  const c = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: CHAT_GRAPH, _payment_id: C.paymentId } });
  assert.ok(!c.isError, textOf(c));
  assert.ok(mock.outbound.some((o) => o.to === SECOND_PAYER), "C's change went out");
  assert.ok((await receivable()).includes(xHash), "X's transfer, unseen, is left receivable");
  clock.t = paidAt + 41 * 60_000;
  const x = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: CHAT_GRAPH, _payment_id: X.paymentId } });
  assert.ok(!x.isError, textOf(x));
  assert.equal(door.gate.quote(X.paymentId).status, "settled");
  assert.equal(door.gate.quote(X.paymentId).payment.ref, xHash);
  // The sweep receives what the door has seen, X's included.
  await door.gate.maintain();
  assert.equal((await receivable()).length, 0);
});

test("the sweep looks for payments first: an on-time payment is matched even when its payer never calls, before any send of the sweep's", async (t) => {
  const nano = nanoGptMock({});
  await nano.listen();
  t.after(() => nano.close());
  const world = await doorWorld(t);
  const { mock, clock } = world;
  const door = await realDoor({ nano, wallet: false, ...world });
  t.after(() => door.close());
  const C = (await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: CHAT_GRAPH } })).structuredContent.payment;
  mock.injectSend({ hash: hashFor("C1"), from: SECOND_PAYER, to: merchant, amountRaw: door.gate.quote(C.paymentId).depositAtomic });
  await door.gate.detectPayments();
  const runBy = door.gate.quote(C.paymentId).runBy;
  clock.t = runBy - 4 * 60_000;
  const X = (await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: CHAT_GRAPH } })).structuredContent.payment;
  clock.t += 60_000;
  const xHash = hashFor("FA2D");
  mock.injectSend({ hash: xHash, from: payer, to: merchant, amountRaw: door.gate.quote(X.paymentId).depositAtomic });
  clock.t = runBy + 1000;
  await door.gate.maintain(); // C is past its run deadline and refunded; X's payment is matched first
  assert.equal(door.gate.quote(C.paymentId).status, "failed");
  assert.equal(door.gate.quote(X.paymentId).status, "paid");
  assert.equal(door.gate.quote(X.paymentId).payment.ref, xHash);
  clock.t += 120 * 60_000;
  await door.gate.maintain();
  assert.equal(door.gate.quote(X.paymentId).status, "failed", "never run by its deadline: refunded, not lost");
  assert.deepEqual(toPayer(mock).map((o) => o.amountRaw), [door.gate.quote(X.paymentId).payment.amountAtomic]);
});

test("every quote says that only the exact amount in one transfer pays it, and that other transfers are not returned automatically", async (t) => {
  const nano = nanoGptMock({});
  await nano.listen();
  t.after(() => nano.close());
  const world = await doorWorld(t);
  const door = await realDoor({ nano, wallet: false, ...world });
  t.after(() => door.close());
  const sale = await door.wrapped.callTool({ name: "run_noodle", arguments: ARGS });
  assert.ok(textOf(sale).includes(NANUSD_STRAY_WORDS), textOf(sale).slice(0, 400));
  door.close();
  const savedWorld = await doorWorld(t);
  const saved = await createNanusdDoor({ registry: fakeRegistry(), config: doorConfig({ enabled: true }), transport: savedWorld.mock.transport,
    stateDir: savedWorld.stateDir, now: () => savedWorld.clock.t, sweepMs: 0 });
  t.after(() => saved.close());
  const poster = await saved.wrapped.callTool({ name: "poster", arguments: {} });
  assert.ok(textOf(poster).includes(NANUSD_STRAY_WORDS), textOf(poster).slice(0, 400));
});

/** A Nano wallet as src/wallet.mjs pays (createRunFunding): the run's budget is debited before an invoice is paid. */
async function walletFunded(nano, world, { dirs = [] } = {}) {
  const { createRunFunding } = await import("../src/run-funding.mjs");
  const { parseUsdNano } = await import("../src/usd.mjs");
  let tail = Promise.resolve();
  const serial = (fn) => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };
  const BAL = 10n ** 36n;
  const pool = createRunFunding({ serial, balance: async () => BAL, requireScope: true });
  const paid = [], refused = [], budgets = [];
  const payment = (invoice) => {
    const scope = pool.capture();
    return serial(() => {
      try { pool.authorize(scope, invoice, BAL); } catch (e) { refused.push({ id: invoice.paymentId, code: e.code }); throw e; }
      paid.push(invoice);
      nano.settleWalletInvoice(invoice.paymentId);
    });
  };
  const registry = await loadTools({ dirs, apiKey: null, payment, baseUrl: nano.url, outDir: join(world.workDir, "out"),
    publicBase: "http://127.0.0.1:1", remote: true, log: () => {} });
  const funding = {
    run: (budget, execute) => { budgets.push(budget); return pool.run(budget, execute); },
    debited: pool.debited, overBudget: pool.overBudget, rateMoved: pool.rateMoved,
    pair: async () => ({ usdNano: parseUsdNano("0.95"), raw: 10n ** 30n }),
  };
  const door = await createNanusdDoor({ registry, transport: world.mock.transport, baseUrl: nano.url, stateDir: world.stateDir, now: () => world.clock.t,
    sweepMs: 0, funding, config: doorConfig({ enabled: true, publicUrl: "https://nanusd.example.test" }) });
  return { door, paid, refused, budgets };
}

test("Nano wallet: a provider invoice past the most a quote can charge is refused before it is paid, so the operator loses nothing (design 3.7)", async (t) => {
  const nano = nanoGptMock({ walletPayments: true });
  await nano.listen();
  t.after(() => nano.close());
  const world = await doorWorld(t);
  const { mock } = world;
  const { door, paid, refused, budgets } = await walletFunded(nano, world);
  t.after(() => door.close());
  assert.equal(door.active, true, door.reason);
  // The chat step is priced at a few millionths of a dollar; the provider's invoice is $0.00041.
  const quote = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: CHAT_GRAPH } });
  assert.ok(!quote.isError, textOf(quote));
  const { paymentId } = quote.structuredContent.payment;
  const q = door.gate.quote(paymentId);
  mock.injectSend({ hash: hashFor("0B11"), from: payer, to: merchant, amountRaw: q.depositAtomic });
  const r = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: CHAT_GRAPH, _payment_id: paymentId } });
  assert.equal(budgets.length, 1, "the run had a budget");
  assert.equal(budgets[0].id, `nanusd:${paymentId}`);
  const { parseUsdNano } = await import("../src/usd.mjs");
  assert.equal(parseUsdNano(budgets[0].maxUsd), parseUsdNano(door.store.get("quotes", paymentId).sale.depositUsd), "the budget is the quote's cap");
  assert.ok(Number(budgets[0].maxUsd) < 0.00041, `the budget, ${budgets[0].maxUsd}, is the quote's most`);
  assert.equal(paid.length, 0, "no invoice was paid: the operator lost nothing");
  assert.deepEqual(refused.map((x) => x.code), ["FUNDING_OVER_BUDGET"]);
  assert.equal(r.isError, true, textOf(r));
  const receipt = r.structuredContent.receipt;
  assert.equal(receipt.chargedRaw, "0", "nothing ran, nothing charged");
  assert.equal(receipt.refundRaw, q.depositAtomic);
  assert.deepEqual(toPayer(mock).map((o) => o.amountRaw), [q.depositAtomic], "everything sent came back");
});

test("Nano wallet: a saved tool's invoices run inside a budget of its deposit; with no XNO/USD rate to budget with, the door stays off", async (t) => {
  const nano = nanoGptMock({ walletPayments: true });
  await nano.listen();
  t.after(() => nano.close());
  const world = await doorWorld(t);
  const graphs = mkdtempSync(join(tmpdir(), "nanusd-saved-"));
  t.after(() => rmSync(graphs, { recursive: true, force: true }));
  writeFileSync(join(graphs, "hello.json"), JSON.stringify(CHAT_GRAPH));
  const { door, paid, budgets } = await walletFunded(nano, world, { dirs: [graphs] });
  t.after(() => door.close());
  const quote = await door.wrapped.callTool({ name: "hello", arguments: {} });
  assert.ok(!quote.isError, textOf(quote));
  const { paymentId } = quote.structuredContent.payment;
  const q = door.gate.quote(paymentId);
  world.mock.injectSend({ hash: hashFor("5AFE"), from: payer, to: merchant, amountRaw: q.depositAtomic });
  const r = await door.wrapped.callTool({ name: "hello", arguments: { _payment_id: paymentId } });
  assert.ok(!r.isError, textOf(r));
  assert.equal(budgets.length, 1);
  assert.equal(budgets[0].id, `nanusd:${paymentId}`);
  assert.equal(Number(budgets[0].maxUsd), Number(q.depositUsd), "the budget is the call's deposit");
  assert.equal(paid.length, 1, "its one invoice fitted and was paid");
  // A wallet-funded door with no rate to price a budget at (the bin passes run: null then) does not open.
  const off = await createNanusdDoor({ registry: fakeRegistry(), config: doorConfig({ enabled: true }), transport: world.mock.transport,
    stateDir: world.stateDir, sweepMs: 0, funding: { run: null, pair: null } });
  assert.equal(off.active, false);
  assert.match(off.reason, /no XNO\/USD rate to budget each NanoUSD run/);
});

test("one client cannot fill the store: its open quotes are held to a share of it, and an expired quote keeps only what a late payment's refund needs", async (t) => {
  const nano = nanoGptMock({});
  await nano.listen();
  t.after(() => nano.close());
  const world = await doorWorld(t);
  const door = await realDoor({ nano, wallet: false, ...world });
  t.after(() => door.close());
  // 40 steps with long ids: each quote's record holds its graph, about 160 KB.
  const big = (salt) => ({ v: 1, links: [], nodes: Array.from({ length: 40 }, (_, i) => ({ id: `${salt}-${i}-` + "x".repeat(4000), type: "llm", name: "S",
    fields: { model: "z-ai/glm-5.3-flash", maxTokens: 1, prompt: "." } })) });
  const client = "203.0.113.7";
  let issued = 0, refusal = null;
  for (let i = 0; i < 40 && !refusal; i++) {
    const r = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: big(`a${i}`) } }, { client });
    if (r.isError) refusal = textOf(r); else issued++;
  }
  assert.match(refusal ?? "", /as many unpaid quotes as this server keeps on record for one client/);
  assert.ok(issued >= 1 && issued <= 8, `${issued} quotes of about 160 KB fit in one client's 1 MiB`);
  const held = door.store.bytes();
  assert.ok(held < 2 * 1024 * 1024, `the store holds ${held} bytes`);
  // Another client is still quoted.
  const other = await door.wrapped.callTool({ name: "run_noodle", arguments: ARGS }, { client: "198.51.100.9" });
  assert.ok(!other.isError, textOf(other));
  // Expired, the graph is kept until the run deadline (an on-time payment found late still runs), and
  // still counts against the client; past it the record keeps only its terms, for the late-payment window.
  world.clock.t += 31 * 60_000;
  await door.gate.maintain();
  const ids = door.store.keys("quotes");
  assert.equal(ids.length, issued + 1);
  assert.ok(ids.every((id) => door.store.get("quotes", id).status === "expired"));
  assert.ok(door.store.bytes() > held / 2, "kept until the run deadline");
  const still = await door.wrapped.callTool({ name: "run_noodle", arguments: { graph: big("b") } }, { client });
  assert.match(textOf(still), /for one client/);
  world.clock.t += 30 * 60_000;
  await door.gate.maintain();
  for (const id of ids) {
    const r = door.store.get("quotes", id);
    assert.equal(r.status, "expired");
    assert.equal(r.sale.items, undefined, "the graph's items are dropped");
    assert.ok(r.sale.depositUsd, "its terms are kept");
  }
  assert.ok(door.store.bytes() < held / 10, `${door.store.bytes()} bytes after expiry, from ${held}`);
  // The client may quote again.
  const again = await door.wrapped.callTool({ name: "run_noodle", arguments: ARGS }, { client });
  assert.ok(!again.isError, textOf(again));
  // A late payment to a slimmed quote is still refunded in full, once.
  const late = door.store.get("quotes", ids[0]);
  world.mock.injectSend({ hash: hashFor("1A7F"), from: payer, to: merchant, amountRaw: late.depositAtomic });
  await door.gate.maintain();
  assert.equal(door.store.get("quotes", ids[0]).status, "rejected");
  assert.deepEqual(toPayer(world.mock).map((o) => o.amountRaw), [late.depositAtomic]);
});

test("a hand-edited store: a record the door cannot settle is refused at start, naming it; one with a status it does not know is held, never paid, run or refunded", async (t) => {
  const { JsonStoreError } = await import("../src/sale/json-store.mjs");
  const { HELD_WORDS } = await import("../src/pay/route-core.mjs");
  const world = await doorWorld(t);
  const { mock, clock, stateDir } = world;
  const registry = fakeRegistry();
  const open = () => createNanusdDoor({ registry, config: doorConfig({ enabled: true }), transport: mock.transport, stateDir, now: () => clock.t, sweepMs: 0 });
  const d1 = await open();
  const { paymentId } = (await d1.wrapped.callTool({ name: "poster", arguments: {} })).structuredContent.payment;
  d1.close();
  const file = join(stateDir, NANUSD_STORE_FILE);
  const keep = readFileSync(file, "utf8");
  const edit = (fn) => { const s = JSON.parse(keep); fn(s.tables); rmSync(file); writeFileSync(file, JSON.stringify(s), { mode: 0o600 }); };
  const refused = (e) => e instanceof JsonStoreError && e.code === "STATE_UNREADABLE";
  edit((tb) => { tb.quotes[paymentId] = null; });
  await assert.rejects(open(), (e) => refused(e) && /is not a record/.test(e.message));
  edit((tb) => { tb.sends.x = null; });
  await assert.rejects(open(), (e) => refused(e) && /is not a record/.test(e.message));
  edit((tb) => { tb.quotes[paymentId].status = "paid"; tb.quotes[paymentId].payment = null; });
  await assert.rejects(open(), (e) => refused(e) && /quotes record .* cannot be read \(.*payment.*\); refusing to start over it/.test(e.message));
  edit((tb) => { tb.quotes[paymentId].status = "running"; delete tb.quotes[paymentId].payment; });
  await assert.rejects(open(), refused);
  edit((tb) => { tb.quotes[paymentId].depositAtomic = 12; });
  await assert.rejects(open(), refused);
  // A status this release does not write: held for the operator.
  edit((tb) => { tb.quotes[paymentId].status = "Paid"; });
  const d2 = await open();
  t.after(() => d2.close());
  mock.injectSend({ hash: hashFor("4E1D"), from: payer, to: merchant, amountRaw: d2.store.get("quotes", paymentId).depositAtomic });
  const r = await d2.wrapped.callTool({ name: "poster", arguments: { _payment_id: paymentId } });
  assert.equal(r.isError, true);
  assert.equal(textOf(r), HELD_WORDS(paymentId, "Paid"));
  assert.doesNotMatch(textOf(r), /PAYMENT REQUIRED|send exactly/i);
  clock.t += 3 * 24 * 3600_000;
  await d2.gate.maintain();
  assert.equal(d2.store.get("quotes", paymentId).status, "Paid", "left as it is");
  assert.equal(registry.state.runs, 0);
  assert.equal(toPayer(mock).length, 0, "nothing sent automatically");
});

test("callers are never told a server path: an unreadable unit check record, and the off reason the bin answers with", async (t) => {
  const world = await doorWorld(t);
  const file = join(world.stateDir, UNIT_CHECK_FILE);
  chmodSync(file, 0o644);
  const logs = [];
  const door = await createNanusdDoor({ registry: fakeRegistry(), config: doorConfig({ enabled: true }), transport: world.mock.transport,
    stateDir: world.stateDir, sweepMs: 0, log: (l) => logs.push(l) });
  assert.equal(door.active, false);
  assert.match(door.reason, /unit check record cannot be read/);
  assert.equal(door.reason.includes(world.stateDir), false, door.reason);
  assert.ok(logs.some((l) => l.includes(file)), "the operator's log names the file");
});

test("draining: health says so (still 200, it settles what it holds); a drain over a door that never kept a store is the flag-off door", async (t) => {
  const nano = nanoGptMock({});
  await nano.listen();
  t.after(() => nano.close());
  const world = await doorWorld(t);
  // Never on, so no store: off, with the words before stage S7.
  const never = await realDoor({ nano, wallet: false, ...world, draining: true });
  assert.equal(never.active, false);
  assert.equal(never.reason, "rail flag NANOODLE_NANUSD_ENABLED is not 1 — the rail ships OFF");
  assert.equal(existsSync(join(world.stateDir, NANUSD_STORE_FILE)), false);
  const d1 = await realDoor({ nano, wallet: false, ...world });
  assert.equal(d1.draining, false);
  d1.close();
  const door = await realDoor({ nano, wallet: false, ...world, draining: true });
  t.after(() => door.close());
  assert.equal(door.active, true);
  assert.equal(door.draining, true);
  const server = await serveHttp({
    host: "127.0.0.1", port: 0, name: "nanoodle-mcp", version: "test",
    listTools: door.wrapped.listTools, callTool: door.wrapped.callTool,
    nanusdGate: door.gate, nanusdHealth: door.health, nanusdSite: true, publicBase: "https://nanusd.nanoodle.com", log: () => {},
  });
  t.after(() => server.close());
  const health = await fetch(`http://127.0.0.1:${server.address().port}/nanusd/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { merchant, network: "NanUSD", active: true, draining: true });
});
