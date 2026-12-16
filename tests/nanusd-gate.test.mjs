// NanoUSD gate + shared payment-route core — offline tests.
// No network, no real funds: an in-process mock NanUSD node stands in for
// the chain, and a toy claim-mode adapter proves the core is
// asset-agnostic (the same lifecycle the Nano and NEAR gates implement).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { blake2b } from "../src/nanusd/blake2b.mjs";
import { parseNanusdAddress, isValidNanusdAddress, nanusdAddressFromPublicKey } from "../src/nanusd/address.mjs";
import { createNanusdRpc, createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { createNanusdGate, nanusdPaymentView } from "../src/nanusd/gate.mjs";
import { createPaymentRoute } from "../src/pay/route-core.mjs";
import { parseUsdNano, usdNanoToAtomic, atomicToUsdNano } from "../src/pay/money.mjs";
import { endpointDiscovery } from "../src/discovery.mjs";
import { createRailRouter } from "../src/rail-router.mjs";
import { loadTools } from "../src/tools.mjs";

const GENESIS = "usd_1gzne9cau473gmnx3meopyi1trxiw4cu54bzkrm1p6khhpfinwj55k9d4eeq";

test("blake2b-512 matches the RFC 7693 vector", () => {
  assert.equal(blake2b(Buffer.from("abc"), 64).toString("hex"),
    "ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923");
});

test("the published NanUSD genesis account validates and round-trips", () => {
  const parsed = parseNanusdAddress(GENESIS);
  assert.equal(parsed.publicKey.length, 64);
  assert.equal(nanusdAddressFromPublicKey(parsed.publicKey), GENESIS);
});

test("wrong-network and corrupted addresses are refused", () => {
  assert.equal(isValidNanusdAddress(GENESIS.replace("usd_", "nano_")), false);
  assert.equal(isValidNanusdAddress(GENESIS.slice(0, -1) + "1"), false);
  assert.throws(() => createNanusdGate({
    rpc: createNanusdRpc({ transport: createMockNanusdNode().transport }),
    merchantAccount: GENESIS.replace("usd_", "nano_"), broadcast: async () => "x",
  }), /wrong network prefix/);
});

test("money: exact pair conversions floor/ceil as documented", () => {
  const pair = { usdNano: 2_500_000_000n, atomic: 1_000_000n }; // $2.50 per unit of 1e6 atomic
  assert.equal(parseUsdNano("3.64"), 3_640_000_000n);
  assert.equal(usdNanoToAtomic(5_000_000_000n, pair), 2_000_000n);
  assert.equal(atomicToUsdNano(2_000_000n, pair), 5_000_000_000n);
});

function nanusdFixture() {
  const mock = createMockNanusdNode();
  const rpc = createNanusdRpc({ transport: mock.transport });
  const payer = nanusdAddressFromPublicKey(blake2b(Buffer.from("test-payer"), 32));
  let seq = 0;
  const gate = createNanusdGate({
    rpc, merchantAccount: GENESIS,
    broadcast: async (entry) => {
      const hash = `TEST${(++seq).toString(16).padStart(60, "0")}`.toUpperCase();
      mock.recordOutbound({ hash, from: GENESIS, to: entry.to, amountRaw: entry.amountAtomic });
      return hash;
    },
  });
  return { mock, gate, payer };
}

test("nanusd: quote → detect → settle at cost+20% with NANUSD change and a three-leg receipt", async () => {
  const { mock, gate, payer } = nanusdFixture();
  const q = await gate.issueQuote({ tool: "run_noodle", usdEstimate: "0.50" });
  assert.match(q.id, /^uq_/);
  assert.equal(q.pair.source.startsWith("peg"), true);
  mock.injectSend({ hash: "PAY1".padEnd(64, "0"), from: payer, to: GENESIS, amountRaw: q.depositAtomic });
  assert.equal((await gate.detectPayments()).length, 1);
  const receipt = await gate.settle(q.id, { actualUsd: "0.30", runOk: true });
  assert.equal(receipt.chargedUsd, "0.36");
  assert.equal(receipt.legs.modelPayment.derived, true);
  assert.equal(receipt.legs.refund.kind, "change");
  assert.equal(receipt.legs.refund.to, payer);
  assert.equal(mock.outbound.length, 1);
  // Replay: same receipt object, no second send.
  assert.equal(await gate.settle(q.id, { actualUsd: "0.30", runOk: true }), receipt);
  assert.equal(mock.outbound.length, 1);
  const view = nanusdPaymentView(gate.quote(q.id));
  assert.equal(view.status, "settled");
  assert.equal(view.done, true);
});

test("nanusd: a deposit pocketed before the scan still pays its quote (history-walk race cover)", async () => {
  const { mock, gate, payer } = nanusdFixture();
  const rpc = createNanusdRpc({ transport: mock.transport });
  const q = await gate.issueQuote({ tool: "run_noodle", usdEstimate: "0.50" });
  const hash = "RACE1".padEnd(64, "0");
  mock.injectSend({ hash, from: payer, to: GENESIS, amountRaw: q.depositAtomic });
  // The merchant wallet's own send path pockets the receivable first —
  // the deposit leaves the receivable set before the gate ever scans.
  mock.markReceived(hash);
  assert.deepEqual((await rpc.receivable(GENESIS)).blocks, {});
  assert.equal((await gate.detectPayments()).length, 1);
  assert.equal(gate.quote(q.id).status, "paid");
  assert.equal(gate.quote(q.id).payment.payer, payer);
  const receipt = await gate.settle(q.id, { actualUsd: "0.30", runOk: true });
  assert.equal(receipt.chargedUsd, "0.36");
  assert.equal(receipt.legs.refund.to, payer);
});

test("nanusd: a stale already-received send cannot false-match a fresh quote's recycled tag", async () => {
  const { mock, gate, payer } = nanusdFixture();
  const q = await gate.issueQuote({ tool: "sing", usdEstimate: "0.23" });
  const hash = "OLD1".padEnd(64, "0");
  mock.injectSend({ hash, from: payer, to: GENESIS, amountRaw: q.depositAtomic, timestamp: Math.floor(Date.now() / 1000) - 3 * 3600 });
  mock.markReceived(hash);
  assert.equal((await gate.detectPayments()).length, 0);
  assert.equal(gate.quote(q.id).status, "pending");
});

test("nanusd: observe merges receivable + history without double-reporting a block", async () => {
  const mock = createMockNanusdNode();
  const rpc = createNanusdRpc({ transport: mock.transport });
  const { createNanusdAdapter } = await import("../src/nanusd/adapter.mjs");
  const adapter = createNanusdAdapter({ rpc, merchantAccount: GENESIS, broadcast: async () => "x" });
  const payer = nanusdAddressFromPublicKey(blake2b(Buffer.from("observe-payer"), 32));
  const hash = "OBS1".padEnd(64, "0");
  mock.injectSend({ hash, from: payer, to: GENESIS, amountRaw: "12345" });
  const seen = await adapter.observe();
  const mine = seen.filter((o) => o.ref === hash);
  assert.equal(mine.length, 1);
  assert.equal(mine[0].payer, payer);
  assert.equal(mine[0].amountAtomic, 12345n);
});

test("nanusd: failed run refunds the full deposit; wrong amount never marks paid", async () => {
  const { mock, gate, payer } = nanusdFixture();
  const q = await gate.issueQuote({ tool: "sing", usdEstimate: "0.23" });
  mock.injectSend({ hash: "PAY2".padEnd(64, "0"), from: payer, to: GENESIS, amountRaw: q.depositAtomic });
  await gate.detectPayments();
  const r = await gate.settle(q.id, { actualUsd: "0", runOk: false });
  assert.equal(r.chargedUsd, "0");
  assert.equal(r.legs.refund.amountAtomic, q.depositAtomic);

  const q2 = await gate.issueQuote({ tool: "sing", usdEstimate: "0.10" });
  mock.injectSend({ hash: "PAY3".padEnd(64, "0"), from: payer, to: GENESIS, amountRaw: (BigInt(q2.depositAtomic) - 1n).toString() });
  assert.equal((await gate.detectPayments()).find((x) => x.id === q2.id), undefined);
  assert.equal(gate.quote(q2.id).status, "pending");
});

test("core: a claim-mode adapter with different units and a fetched rate runs the same lifecycle", async () => {
  const chain = new Map();
  const sent = [];
  let tag = 0;
  const route = createPaymentRoute({
    adapter: {
      rail: "toy", assets: ["toy"], idPrefix: "tq_", asset: "TOK6", network: "ToyNet",
      ttlMs: 30 * 60 * 1000, merchant: "tok_merchant_1", detection: "claim",
      validateAddress: (a) => { if (!String(a).startsWith("tok_")) throw new Error("bad toy address"); },
      formatAtomic: (a) => `${Number(a) / 1e6} TOK6`,
      rate: { current: async () => Object.freeze({ usdNano: 2_500_000_000n, atomic: 1_000_000n, source: "test-feed", at: null }) },
      tagging: { tag(base) { const t = BigInt(++tag) * 1000n; return { depositAtomic: base + t, tag: t.toString() }; } },
      async verifyClaim(q, { txHash }) {
        const tx = chain.get(txHash);
        if (!tx?.final) throw new Error("tx not final");
        if (tx.to !== q.merchant) throw new Error("wrong recipient");
        return { ref: txHash, payer: tx.from, amountAtomic: tx.amountAtomic };
      },
      sendBack: async (entry) => { sent.push(entry); return `BACK-${entry.idempotencyKey}`; },
    },
  });
  const q = await route.issueQuote({ tool: "run_noodle", usdEstimate: "5.00" });
  assert.equal(q.depositUsd, "5.0025");
  chain.set("TX1", { from: "tok_alice", to: "tok_merchant_1", amountAtomic: BigInt(q.depositAtomic), final: true });
  await route.confirmPayment(q.id, { txHash: "TX1" });
  const r = await route.settle(q.id, { actualUsd: "3.00", runOk: true });
  assert.equal(r.chargedUsd, "3.6");
  assert.equal(r.legs.refund.amountAtomic, (BigInt(q.depositAtomic) - 1_440_000n).toString());
  assert.equal(sent.length, 1);
  const q2 = await route.issueQuote({ tool: "run_noodle", usdEstimate: "5.00" });
  await assert.rejects(() => route.confirmPayment(q2.id, { txHash: "TX1" }), /already consumed/);
});

function fakeRegistry() {
  const tools = [
    { name: "run_noodle", description: "Run a workflow", inputSchema: { type: "object", properties: { graph: { type: "object" } } } },
    { name: "price_noodle", description: "Price a workflow", inputSchema: { type: "object", properties: {} } },
    { name: "sing", description: "Make a song", inputSchema: { type: "object", properties: { idea: { type: "string" } } } },
  ];
  const state = { runs: 0, freeCalls: [] };
  return {
    tools, state,
    listTools: () => tools,
    prepareCall: () => {},
    callTool: async (params) => {
      if (params.name === "run_noodle" || params.name === "sing") { state.runs++; return { content: [{ type: "text", text: "ran" }], costUsd: 0.30 }; }
      state.freeCalls.push(params);
      return { content: [{ type: "text", text: "priced" }] };
    },
  };
}

test("execution reuse: wrapRegistry sells tools through the nanusd gate — quote, pay, run once, settle, replay", async () => {
  const { mock, gate, payer } = nanusdFixture();
  const registry = fakeRegistry();
  const wrapped = gate.wrapRegistry(registry, { estimate: async () => "0.50", publicBase: "https://nanusd.nanoodle.com" });

  const listed = wrapped.listTools();
  const runTool = listed.find((t) => t.name === "run_noodle");
  assert.ok(runTool.inputSchema.properties._payment_id, "paid tool carries the payment field");
  assert.match(runTool.description, /paid in NANUSD/);
  assert.equal(wrapped.sells("run_noodle"), true);
  assert.equal(wrapped.railOnly.has("run_noodle"), true);

  // Free tools pass through untouched.
  const free = await wrapped.callTool({ name: "price_noodle", arguments: { graph: {} } });
  assert.equal(free.content[0].text, "priced");
  assert.equal(registry.state.runs, 0);

  // No payment id → a quote, nothing runs.
  const quote = await wrapped.callTool({ name: "run_noodle", arguments: { graph: {} } });
  const payment = quote.structuredContent.payment;
  assert.match(payment.paymentId, /^uq_/);
  assert.equal(payment.payUrl, `https://nanusd.nanoodle.com/nanusd/pay/${payment.paymentId}`);
  assert.equal(registry.state.runs, 0);

  // Pay the exact deposit, resume → runs once, settles at cost + 20%.
  const q = gate.quote(payment.paymentId);
  mock.injectSend({ hash: "PAY9".padEnd(64, "0"), from: payer, to: GENESIS, amountRaw: q.depositAtomic });
  const done = await wrapped.callTool({ name: "run_noodle", arguments: { graph: {}, _payment_id: payment.paymentId } });
  assert.equal(done.content[0].text, "ran");
  assert.equal(done.structuredContent.receipt.chargedUsd, "0.36");
  assert.equal(registry.state.runs, 1);

  // Replay returns the stored result; nothing runs or charges again.
  const replay = await wrapped.callTool({ name: "run_noodle", arguments: { graph: {}, _payment_id: payment.paymentId } });
  assert.equal(replay, done);
  assert.equal(registry.state.runs, 1);
});

test("NanoUSD verifies actual saved and composed inputs before pricing a quote", async (t) => {
  const { mock, gate, payer } = nanusdFixture();
  const dir = await mkdtemp(join(tmpdir(), "nanusd-registry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const graph = { nodes: [{ id: "idea", name: "Idea", type: "text", fields: { text: "" } }], links: [] };
  await writeFile(join(dir, "story.json"), JSON.stringify(graph));
  const registry = await loadTools({ dirs: [dir], outDir: dir, apiKey: "test", baseUrl: "http://127.0.0.1:9", log: () => {} });
  const priced = [];
  const wrapped = gate.wrapRegistry(registry, { estimate: async (name) => { priced.push(name); return "0.50"; } });

  for (const [name, args] of [["story", {}], ["run_noodle", { graph }]]) {
    await assert.rejects(wrapped.callTool({ name, arguments: args }), { mcpCode: -32602, message: /missing required input.*"Idea"/ });
  }
  assert.deepEqual(priced, [], "invalid input must not reach the pricing hook");

  const inputs = { Idea: "local fixture text" };
  for (const [name, args] of [["story", inputs], ["run_noodle", { graph, inputs }]]) {
    const quote = await wrapped.callTool({ name, arguments: args });
    const { paymentId, amountRaw } = quote.structuredContent.payment;
    mock.injectSend({ hash: name.padEnd(64, "0"), from: payer, to: GENESIS, amountRaw });
    const terminal = [];
    const result = await wrapped.callTool({ name, arguments: { ...args, _payment_id: paymentId } }, {
      workflow(state) { if (state.status !== "running") terminal.push(state.status); },
    });
    assert.equal(result.content[0].text, inputs.Idea);
    assert.deepEqual(terminal, ["succeeded"]);
  }
  assert.deepEqual(priced, ["story", "run_noodle"]);
});

test("router reuse: nanusd registers as the composition rail beside nano", async () => {
  const { gate } = nanusdFixture();
  const registry = fakeRegistry();
  const nanusd = gate.wrapRegistry(registry, { estimate: async () => "0.50" });
  const nanoTool = { name: "sing", description: "Make a song", inputSchema: { type: "object", properties: {} } };
  const nano = { listTools: () => [nanoTool], callTool: async () => ({ content: [{ type: "text", text: "nano" }] }) };
  const router = createRailRouter({ nano, nanusd });
  const R = (name, args) => router.route({ name, arguments: args });
  assert.equal(R("run_noodle", { graph: {} }).gate, "nanusd");
  assert.equal(R("sing", { _payment_id: "uq_abc" }).gate, "nanusd");
  assert.equal(R("sing", { _pay_with: "nanusd" }).gate, "nanusd");
  assert.equal(R("sing", { _payment_id: "pay_abc" }).gate, "nano");
  assert.equal(R("sing", {}).gate, "nano");
  assert.match(R("sing", { _pay_with: "near" }).refusal || "", /_pay_with must be "nano" or "nanusd"/);
  assert.match(R("run_noodle", { graph: {}, _pay_with: "nano" }).refusal || "", /does not accept Nano \(XNO\) payments/);
  const names = router.listTools().map((t) => t.name);
  assert.ok(names.includes("run_noodle") && names.includes("sing"));
  const quote = await router.callTool({ name: "run_noodle", arguments: { graph: {} } });
  assert.match(quote.structuredContent.payment.paymentId, /^uq_/);
  assert.throws(() => createRailRouter({ nano, near: { nearOnly: new Set() }, nanusd }), /alternative composition rails/);
});

test("discovery: the nanusd flavour names the asset, the network, and the guide", () => {
  const tools = [{ name: "sing", inputSchema: { properties: {} } }];
  const txt = endpointDiscovery({ name: "nanoodle-mcp", tools, publicBase: "https://nanusd.nanoodle.com", nanusd: true });
  assert.match(txt, /NanoUSD \(NANUSD\) on the NanUSD network/);
  assert.match(txt, /quotes: NanoUSD \(NANUSD\)/);
  assert.match(txt, /docs\/nanusd-payments\.md/);
  assert.doesNotMatch(txt, /takes NEAR/);
});

// ---- Stage S7: tags per quote, a durable store, send times, late payments, one send per sale ----

/** A gate on a clock the test moves, over a store in `dir` (null: memory), with a broadcast that can fail. */
async function durableFixture({ dir = null, clock = { t: Date.UTC(2026, 11, 16, 12) }, mock = null, maxBytes = undefined } = {}) {
  const { openJsonStore } = await import("../src/sale/json-store.mjs");
  const { ROUTE_TABLES } = await import("../src/pay/route-core.mjs");
  const now = () => clock.t;
  mock ??= createMockNanusdNode({ now });
  const rpc = createNanusdRpc({ transport: mock.transport });
  const store = dir ? openJsonStore({ file: join(dir, "nanusd-door.json"), kind: "nanusd-door", owner: { network: "NanUSD", merchant: GENESIS }, tables: [...ROUTE_TABLES, "blocks"], maxBytes }) : null;
  const payer = nanusdAddressFromPublicKey(blake2b(Buffer.from("durable-payer"), 32));
  const broadcasts = { fail: false, count: 0 };
  const gate = createNanusdGate({
    rpc, merchantAccount: GENESIS, now, store,
    broadcast: async (entry) => {
      broadcasts.count++;
      if (broadcasts.fail) throw new Error("node unreachable");
      const hash = `OUT${(mock.outbound.length + 1).toString(16)}`.padEnd(64, "0").toUpperCase();
      mock.recordOutbound({ hash, from: GENESIS, to: entry.to, amountRaw: entry.amountAtomic });
      return hash;
    },
  });
  return { mock, gate, payer, clock, store, broadcasts };
}
const MICRO = 10n ** 24n;
const secondsOf = (ms) => Math.floor(ms / 1000);

test("tags: each open quote gets its own, the smallest free two micro apart from any other; a tag stays held while its quote can be paid or refunded, and never passes 10,000 micro", async () => {
  const { MAX_TAG_MICRO, createNanusdAdapter } = await import("../src/nanusd/adapter.mjs");
  const { LATE_PAYMENT_MS } = await import("../src/pay/route-core.mjs");
  const { gate, clock, mock, payer } = await durableFixture();
  const base = BigInt((await gate.issueQuote({ tool: "sing", usdEstimate: "0.50" })).depositAtomic) - MICRO;
  const qs = [gate.quote(gate.store.keys("quotes")[0])];
  for (let i = 0; i < 4; i++) qs.push(await gate.issueQuote({ tool: "sing", usdEstimate: "0.50" }));
  // One micro-NANUSD between two open quotes would let a payer who sends one micro too much pay the other's.
  assert.deepEqual(qs.map((q) => q.tag), ["1", "3", "5", "7", "9"]);
  assert.equal(new Set(qs.map((q) => q.depositAtomic)).size, 5, "every open quote has its own amount");
  for (const q of qs) assert.equal(BigInt(q.depositAtomic), base + BigInt(q.tag) * MICRO);

  // Quote 2 is paid; all five expire. Their amounts stay held through the late-payment window
  // (a late payment is still matched and refunded), so a new quote takes tag 11.
  mock.injectSend({ hash: "TAG2".padEnd(64, "0"), from: payer, to: GENESIS, amountRaw: qs[1].depositAtomic });
  await gate.detectPayments();
  assert.equal(gate.quote(qs[1].id).status, "paid");
  clock.t += 31 * 60_000;
  await gate.detectPayments();
  assert.equal(gate.quote(qs[0].id).status, "expired");
  const sixth = await gate.issueQuote({ tool: "sing", usdEstimate: "0.50" });
  assert.equal(sixth.tag, "11");
  // Past the late window the expired, unpaid quotes are dropped and their tags are free again.
  // The paid one (never run, never refunded here) is not: it can still be refunded.
  clock.t += LATE_PAYMENT_MS + 60_000;
  gate.prune();
  assert.equal(gate.quote(qs[0].id), null);
  assert.equal(gate.quote(qs[1].id).status, "paid", "a paid quote is never dropped before it is settled or refunded");
  const again = await gate.issueQuote({ tool: "sing", usdEstimate: "0.50" });
  assert.equal(again.tag, "1", "the smallest free tag");
  const next = await gate.issueQuote({ tool: "sing", usdEstimate: "0.50" });
  assert.equal(next.tag, "5", "tag 3 is still held by the paid quote, and 2 and 4 are next to taken ones");

  // Bounded: at most 10,000 micro-NANUSD ($0.01) on top; then the quote is refused, never grown.
  const adapter = createNanusdAdapter({ rpc: createNanusdRpc({ transport: mock.transport }), merchantAccount: GENESIS, broadcast: async () => "x" });
  const taken = new Set();
  for (let tag = 1n; tag < MAX_TAG_MICRO - 1n; tag++) taken.add((base + tag * MICRO).toString());
  assert.equal(taken.size, 9998);
  assert.equal(adapter.tagging.tag(base, taken).tag, "10000");
  taken.add((base + MAX_TAG_MICRO * MICRO).toString());
  assert.throws(() => adapter.tagging.tag(base, taken), (e) => e.code === "TAGS_EXHAUSTED");
});

test("a consumed payment reference is refused after a restart: the store keeps it, and the old transfer pays nothing new", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nanusd-refs-"));
  try {
    const clock = { t: Date.UTC(2026, 11, 16, 12) };
    const first = await durableFixture({ dir, clock });
    const q1 = await first.gate.issueQuote({ tool: "sing", usdEstimate: "0.23" });
    const ref = "CONSUMED".padEnd(64, "0");
    first.mock.injectSend({ hash: ref, from: first.payer, to: GENESIS, amountRaw: q1.depositAtomic });
    await first.gate.detectPayments();
    const receipt = await first.gate.settle(q1.id, { actualUsd: "0.10", runOk: true });
    assert.equal(first.mock.outbound.length, 1, "its change went out once");

    // A quote with the same amount, as a process that forgot q1 would issue (written straight into the store).
    first.store.put("quotes", "uq_sameamount000000000000", { ...first.gate.quote(q1.id), id: "uq_sameamount000000000000", status: "pending",
      payment: null, receipt: null, refundId: undefined, outcome: undefined, finishedAt: undefined, createdMs: clock.t, expiresMs: clock.t + 30 * 60_000 });

    // Restart: a new gate over the same file and the same chain.
    clock.t += 60_000;
    const second = await durableFixture({ dir, clock, mock: first.mock });
    assert.equal(second.gate.quote(q1.id).status, "settled");
    assert.deepEqual(second.gate.quote(q1.id).receipt.legs.refund.amountAtomic, receipt.legs.refund.amountAtomic);
    assert.deepEqual(await second.gate.detectPayments(), []);
    assert.equal(second.gate.quote("uq_sameamount000000000000").status, "pending", "the consumed transfer paid nothing");
    assert.equal(second.gate.strays().length, 0, "nor is it taken for a stray");
    await second.gate.resume();
    await second.gate.sweep();
    assert.equal(first.mock.outbound.length, 1, "no second send for q1 after the restart");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a transfer the node shows as sent before a quote existed never pays it; an unconfirmed one waits for the next scan", async () => {
  const { gate, mock, payer, clock } = await durableFixture();
  const q = await gate.issueQuote({ tool: "sing", usdEstimate: "0.23" });
  // Sent an hour before the quote (an old transfer of the same amount, or a reused one).
  mock.injectSend({ hash: "EARLY".padEnd(64, "0"), from: payer, to: GENESIS, amountRaw: q.depositAtomic, timestamp: secondsOf(clock.t - 3_600_000) });
  assert.deepEqual(await gate.detectPayments(), []);
  assert.equal(gate.quote(q.id).status, "pending");
  assert.equal(gate.strays().find((s) => s.ref === "EARLY".padEnd(64, "0")).sentBeforeQuote, q.id, "kept for the operator");
  // A real payment, not yet confirmed: not taken this scan, taken once the node confirms it.
  clock.t += 5_000;
  const hash = "LATER".padEnd(64, "0");
  mock.injectSend({ hash, from: payer, to: GENESIS, amountRaw: q.depositAtomic, confirmed: false });
  assert.deepEqual(await gate.detectPayments(), []);
  mock.setConfirmed(hash, true);
  const paid = await gate.detectPayments();
  assert.equal(paid.length, 1);
  assert.equal(gate.quote(q.id).payment.ref, hash);
});

test("a transfer the node keeps no time for (local_timestamp 0) pays no quote: it cannot be placed after the quote, so it is kept for the operator", async () => {
  const { gate, mock, payer, clock } = await durableFixture();
  const q = await gate.issueQuote({ tool: "sing", usdEstimate: "0.23" });
  // Another payer's old transfer of this amount, or one whose ref was pruned, with no time on the node.
  const untimed = "A0".padEnd(64, "0");
  mock.injectSend({ hash: untimed, from: payer, to: GENESIS, amountRaw: q.depositAtomic, timestamp: 0 });
  assert.deepEqual(await gate.detectPayments(), []);
  assert.equal(gate.quote(q.id).status, "pending", "not paid by it");
  assert.equal(gate.strays().find((s) => s.ref === untimed).unplaced, q.id, "kept, with the quote it could not be placed after");
  // The payer's own transfer, timed, pays it.
  clock.t += 5_000;
  const own = "A1".padEnd(64, "0");
  mock.injectSend({ hash: own, from: payer, to: GENESIS, amountRaw: q.depositAtomic });
  assert.equal((await gate.detectPayments()).length, 1);
  assert.equal(gate.quote(q.id).payment.ref, own);
});

test("a transfer that lands while no quote can be paid is still recorded for the operator", async () => {
  const { gate, mock, payer } = await durableFixture();
  assert.equal(gate.store ? gate.store.size("quotes") : 0, 0);
  const lone = "B0".padEnd(64, "0");
  mock.injectSend({ hash: lone, from: payer, to: GENESIS, amountRaw: (123n * MICRO).toString() });
  assert.deepEqual(await gate.detectPayments(), []);
  const s = gate.strays().find((x) => x.ref === lone);
  assert.ok(s, "recorded");
  assert.equal(s.amountAtomic, (123n * MICRO).toString());
  assert.equal(s.payer, payer);
  // Recorded once, however often it is seen.
  await gate.detectPayments();
  assert.equal(gate.strays().filter((x) => x.ref === lone).length, 1);
});

test("one micro-NANUSD too much never pays another caller's quote: open quotes' amounts are two micro apart", async () => {
  const { gate, mock, payer } = await durableFixture();
  const a = await gate.issueQuote({ tool: "sing", usdEstimate: "0.50" });
  const b = await gate.issueQuote({ tool: "sing", usdEstimate: "0.50" });
  assert.equal(BigInt(b.depositAtomic) - BigInt(a.depositAtomic), 2n * MICRO);
  for (const [hash, amount] of [["C0", BigInt(a.depositAtomic) + MICRO], ["C1", BigInt(b.depositAtomic) - MICRO]]) {
    mock.injectSend({ hash: hash.padEnd(64, "0"), from: payer, to: GENESIS, amountRaw: amount.toString() });
  }
  assert.deepEqual(await gate.detectPayments(), []);
  assert.equal(gate.quote(a.id).status, "pending");
  assert.equal(gate.quote(b.id).status, "pending");
  assert.equal(gate.strays().length, 2, "both kept for the operator");
});

test("a payment that lands after its quote expired is refunded in full, once, and nothing runs", async () => {
  const { gate, mock, payer, clock } = await durableFixture();
  const q = await gate.issueQuote({ tool: "sing", usdEstimate: "0.23" });
  clock.t = q.expiresMs + 120_000;
  mock.injectSend({ hash: "LATE".padEnd(64, "0"), from: payer, to: GENESIS, amountRaw: q.depositAtomic });
  await gate.detectPayments();
  const r = gate.quote(q.id);
  assert.equal(r.status, "rejected");
  assert.equal(r.outcome, "late_payment");
  assert.equal(mock.outbound.length, 1);
  assert.equal(mock.outbound[0].amountRaw, q.depositAtomic, "everything sent comes back");
  assert.equal(mock.outbound[0].to, payer);
  await gate.detectPayments();
  await gate.sweep();
  assert.equal(mock.outbound.length, 1, "once");
});

test("one send per sale: concurrent calls, a failed broadcast and a restart never send twice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nanusd-sends-"));
  try {
    const clock = { t: Date.UTC(2026, 11, 16, 12) };
    const first = await durableFixture({ dir, clock });
    const q = await first.gate.issueQuote({ tool: "sing", usdEstimate: "0.23" });
    first.mock.injectSend({ hash: "ONCE".padEnd(64, "0"), from: first.payer, to: GENESIS, amountRaw: q.depositAtomic });
    await first.gate.detectPayments();
    const amountAtomic = q.depositAtomic;
    const results = await Promise.all(Array.from({ length: 5 }, () => first.gate.sendFor(q.id, { reason: "run_failed", amountAtomic })));
    assert.equal(first.mock.outbound.length, 1, "five concurrent calls, one send");
    assert.equal(new Set(results.map((r) => r.txHash)).size, 1);
    await assert.rejects(first.gate.sendFor(q.id, { reason: "run_failed", amountAtomic: "1" }), /one send per sale/);

    // A second sale whose broadcast fails: the send stays owed in the store, and goes out once after a restart.
    const q2 = await first.gate.issueQuote({ tool: "sing", usdEstimate: "0.23" });
    first.mock.injectSend({ hash: "OWED".padEnd(64, "0"), from: first.payer, to: GENESIS, amountRaw: q2.depositAtomic });
    await first.gate.detectPayments();
    first.broadcasts.fail = true;
    assert.equal((await first.gate.sendFor(q2.id, { reason: "run_failed", amountAtomic: q2.depositAtomic })).status, "queued");
    assert.equal(first.gate.send(q2.id).status, "owed");
    const second = await durableFixture({ dir, clock, mock: first.mock });
    await Promise.all([second.gate.pushOwed(), second.gate.pushOwed(), second.gate.resume()]);
    assert.equal(first.mock.outbound.length, 2);
    assert.equal(first.mock.outbound[1].amountRaw, q2.depositAtomic);
    assert.equal(second.gate.send(q2.id).status, "sent");
    await second.gate.pushOwed();
    assert.equal(first.mock.outbound.length, 2, "still once");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("new quotes stop before the store fills, so the payments it holds can still be settled and refunded", async () => {
  const { STORE_QUOTE_SHARE } = await import("../src/pay/route-core.mjs");
  const dir = await mkdtemp(join(tmpdir(), "nanusd-full-"));
  try {
    const { gate, mock, payer, store } = await durableFixture({ dir, maxBytes: 8000 });
    const first = await gate.issueQuote({ tool: "sing", usdEstimate: "0.23" });
    mock.injectSend({ hash: "FULL".padEnd(64, "0"), from: payer, to: GENESIS, amountRaw: first.depositAtomic });
    await gate.detectPayments();
    let issued = 1, refused = null;
    for (let i = 0; i < 50 && !refused; i++) {
      try { await gate.issueQuote({ tool: "sing", usdEstimate: "0.23" }); issued++; } catch (e) { refused = e; }
    }
    assert.equal(refused?.code, "STORE_BUSY", "refused before the limit");
    assert.ok(issued > 2 && store.bytes() <= 8000 && store.bytes() > 8000 * STORE_QUOTE_SHARE - 1000);
    // The paid quote still settles and its change still goes out.
    const receipt = await gate.settle(first.id, { actualUsd: "0.10", runOk: true });
    assert.equal(mock.outbound.length, 1);
    assert.equal(receipt.legs.refund.ref, mock.outbound[0].hash);
    assert.equal(gate.send(first.id).status, "sent");
    // Through the tools, the payer reads why, and nothing is quoted.
    const wrapped = gate.wrapRegistry(fakeRegistry(), { estimate: async () => "0.50" });
    const busy = await wrapped.callTool({ name: "run_noodle", arguments: { graph: {} } });
    assert.equal(busy.isError, true);
    assert.match(busy.content[0].text, /holding as many payments as it keeps on record/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
