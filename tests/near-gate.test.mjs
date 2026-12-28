/**
 * NEAR gate: quote → verify → run once → settle → refund → replay, in process.
 *
 * A real tool registry (loadTools) runs the worked-example graph against a
 * mocked NanoGPT; payments and refunds go through the real NEAR rail modules
 * against the in-memory chain in tests/fixtures/near-fake-chain.mjs. Offline:
 * no network, no real keys, no funds.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchCatalogs, loadTools } from "../src/tools.mjs";
import { createMaintenanceBarrier } from "../src/maintenance.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { serveHttp } from "../src/http.mjs";
import {
  createNearRpc, createNearRpcPool, createNearWatcher, openNearLedger, createNearUsdRate, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto,
} from "../src/near/index.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { nearRunFundingBudget } from "../src/funding-liabilities.mjs";
import { createNearFunding } from "../src/near/funding.mjs";
import { USDC_CONTRACTS } from "../src/near/ft.mjs";
import { RETAIN_NEAR_QUOTE_MS } from "../src/near/quote-capacity.mjs";
import { createFakeChain, throwawayNearKey, GAS_YOCTO, WORKED_CATALOGS, WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";
import { PNG_DATA_URL } from "./fixtures/sdk/mock-server.mjs";
import { TERMS, legacyCapAtomic, settleLegacy, usdOfNano } from "../src/sale/terms.mjs";
import { parseUsdNano } from "../src/usd.mjs";

const MERCHANT = "merchant.testnet";
const PAYER = "payer.testnet";
const DEPOSIT = 8379000000000000000000n;          // docs/near-payments.md#worked-example
const CHARGED = 3102197802197802197803n;
const REFUND = 5276802197802197802197n;
const INPUTS = { Idea: "a lighthouse at dawn" };
const TEXT_GRAPH = { ...WORKED_GRAPH, nodes: WORKED_GRAPH.nodes.slice(0, 2), links: WORKED_GRAPH.links.slice(0, 1) };

let realFetch, mock, key, graphsDir;

before(async () => {
  realFetch = globalThis.fetch;
  mock = nanoGptMock();
  globalThis.fetch = mock.fetch; // the registry's Workflows and catalog fetches read the global
  key = await throwawayNearKey();
  graphsDir = await mkdtemp(join(tmpdir(), "near-gate-graphs-"));
  await writeFile(join(graphsDir, "idea-poster.json"), JSON.stringify(WORKED_GRAPH));
});
after(() => { globalThis.fetch = realFetch; });

async function world({ limits, dust = 137, publicBase, canQuote, canFundQuote, fundRun, modelPayment, rate, authorPayouts, guardRefunds = false,
  merchantBalance = parseNearToYocto("10"), maintenance, baseUrl, usdcToken, catalogFetch = mock.fetch, now = Date.now,
  watchPaymentHistory = false, randomInt = () => dust++, saleTerms, fundDebited,
  rpcForChain = chain => createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch }) } = {}) {
  const out = await mkdtemp(join(tmpdir(), "near-gate-out-"));
  await mkdir(out, { recursive: true });
  const chain = createFakeChain({ now });
  chain.addAccount(MERCHANT, merchantBalance, key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("5"));
  if (usdcToken) chain.addFt(usdcToken, { [MERCHANT]: 0n, [PAYER]: 1_000_000n });
  const registry = await loadTools({ dirs: [graphsDir], apiKey: "test-key", baseUrl, outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
  const file = join(out, "near-state.json");
  const events = [];
  const terms = { current: saleTerms };
  const make = (currentRegistry = registry) => {
    const rpc = rpcForChain(chain);
    const ledger = openNearLedger({ file, network: "testnet", merchant: MERCHANT, now, watchPaymentHistory });
    const signer = parseNearSecretKey(key.secretKey);
    const refundFunding = guardRefunds ? createNearFunding({ rpc, ledger, accountId: MERCHANT, publicKey: signer.publicKey, network: "testnet", usdcToken }) : null;
    const refunder = createRefunder({ rpc, signer, accountId: MERCHANT, ledger, schedule: () => null,
      beforeSign: refundFunding?.beforeSign, beforeComplete: refundFunding?.beforeComplete, maintenance, usdcToken });
    const gate = createNearGate({
      merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder,
      rate: rate || createNearUsdRate({ staticUsd: "3.64" }),
      // The first quote gets the worked example's dust (137 steps); later ones count up from there.
      limits, fetch: catalogFetch, randomInt, publicBase, canQuote, canFundQuote, fundRun, modelPayment, authorPayouts, refundFunding, maintenance,
      baseUrl, now, ...(usdcToken && { usdcEnabled: true, usdcToken }),
      // Exact-1 worlds only; the rest keep the server's default terms.
      ...(terms.current && { saleTerms: terms.current }), ...(fundDebited && { fundDebited }),
      usage: (event, fields) => events.push({ event, ...fields }),
    });
    const { listTools, callTool } = gate.wrapRegistry(currentRegistry);
    return { gate, ledger, rpc, refunder, listTools, callTool };
  };
  const g = make();
  return { ...g, chain, registry, file, out, events, restart: async currentRegistry => { const n = make(currentRegistry); await n.gate.resume(); return n; },
    /** The terms the next restart quotes on (a record keeps its own). */
    setSaleTerms: t => { terms.current = t; } };
}

const call = (w, name, args) => w.callTool({ name, arguments: args });
const text = (r) => r.content.map((c) => c.text || "").join("\n");

test("saved and custom NEAR workflows inherit one funding reservation from their paid quote", async () => {
  for (const [name, inputs] of [["idea-poster", INPUTS], ["run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS }]]) {
    let tail = Promise.resolve();
    const pool = createRunFunding({ serial: fn => { const p = tail.then(fn); tail = p.catch(() => {}); return p; },
      balance: async () => 100n * 10n ** 30n });
    const rate = createNearRates({ nearUsd: "3.64", xnoUsd: "0.5", xnoRequired: true });
    const policies = [];
    const w = await world({ rate, fundRun: (terms, execute) => { policies.push(terms); return pool.run(terms, execute); } });
    const original = w.registry.callTool;
    w.registry.callTool = (...args) => {
      assert.equal(pool.snapshot().activeRuns, 1);
      return original(...args);
    };
    const { p, tx } = await quoteAndPay(w, name, inputs);
    const result = await call(w, name, { ...inputs, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
    assert.equal(result.structuredContent.receipt.outcome, "succeeded");
    assert.equal(policies.length, 1);
    assert.equal(policies[0].id, `near:${p.paymentId}`);
    assert.ok(policies[0].maxRaw > 0n);
    assert.equal(pool.snapshot().activeRuns, 0);
    await call(w, name, { ...inputs, _payment_id: p.paymentId });
    assert.equal(policies.length, 1, "receipt replay cannot grant a new budget");
  }
});

test("funding refusal refunds a NEAR deposit without starting a model", async () => {
  const rate = createNearRates({ nearUsd: "3.64", xnoUsd: "0.5", xnoRequired: true });
  const pool = createRunFunding({ serial: fn => fn(), balance: async () => 0n });
  const w = await world({ rate, fundRun: pool.run });
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS);
  const before = mock.runs();
  const result = await call(w, "idea-poster", { ...INPUTS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  assert.equal(result.structuredContent.receipt.outcome, "run_failed");
  assert.equal(result.structuredContent.receipt.refund.status, "sent");
  assert.equal(mock.runs(), before);
});

test("concurrent API-funded NEAR and USDC runs must fit the same creator payout reserve", { timeout: 15_000 }, async () => {
  const usd = createNearRates({ nearUsd: "3.64", xnoUsd: "0.5" });
  const usdcToken = USDC_CONTRACTS.testnet;
  const author = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
  const payouts = [], terms = [], quotedRaw = [];
  let balance = 0n, tail = Promise.resolve(), gate, handedOff;
  const pool = createRunFunding({
    serial: fn => { const p = tail.then(fn); tail = p.catch(() => {}); return p; },
    balance: async () => balance,
    liabilitiesRaw: context => gate.fundingLiabilitiesRaw(context),
  });
  const w = await world({ rate: usd, usdcToken, modelPayment: "api_key",
    fundRun: async (budget, execute) => {
      terms.push(budget);
      const result = await pool.run(budget, execute);
      handedOff = pool.report().liabilitiesRaw;
      return result;
    },
    canFundQuote: amount => { quotedRaw.push(amount); return true; },
    authorPayouts: { enqueue: payout => payouts.push(payout), tick: async () => {} },
  });
  gate = w.gate;
  const inputs = { graph: { ...WORKED_GRAPH, x402: { author } }, inputs: INPUTS };
  const near = await quoteAndPay(w, "run_noodle", inputs);
  const usdcArgs = { ...inputs, _pay_with: "usdc" };
  const usdcQuote = await call(w, "run_noodle", usdcArgs);
  assert.ok(!usdcQuote.isError, text(usdcQuote));
  const usdc = usdcQuote.structuredContent.payment;
  const usdcAmount = BigInt(usdc.amountAtomic);
  const usdcTx = w.chain.ftTransfer(usdcToken, PAYER, MERCHANT, usdcAmount);
  const creatorBudget = id => {
    const q = w.ledger.getQuote(id);
    return nearRunFundingBudget({ ...q, paidYocto: q.amountYocto }).overheadRaw;
  };
  balance = creatorBudget(near.p.paymentId);
  assert.deepEqual(quotedRaw, [balance, creatorBudget(usdc.paymentId)]);

  let release, entered, executions = 0;
  const waiting = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const execute = w.registry.callTool;
  w.registry.callTool = async (...args) => {
    executions++;
    entered();
    await waiting;
    return execute(...args);
  };
  const paid = near.pay();
  try {
    await Promise.race([started, paid.then(() => assert.fail("the first run must reach execution"))]);
    assert.deepEqual(pool.snapshot(), { activeRuns: 1, reservedRaw: balance.toString() });
    assert.equal(w.ledger.getQuote(near.p.paymentId).status, "running");
    const next = await call(w, "run_noodle", { ...usdcArgs, _payment_id: usdc.paymentId, _payment_tx: usdcTx, _payment_sender: PAYER });
    const { outcome, refund } = next.structuredContent.receipt;
    assert.equal(outcome, "run_failed");
    assert.equal(refund.amountAtomic, usdcAmount.toString());
    assert.equal(refund.status, "sent");
    assert.match(text(next), /cannot cover the creator payout. No model work started/);
    assert.equal(executions, 1);
    assert.deepEqual(terms.map(({ maxUsd, maxRaw, overheadRaw }) => ({ maxUsd, maxRaw, overheadRaw })),
      quotedRaw.map(overheadRaw => ({ maxUsd: "0", maxRaw: 0n, overheadRaw })));
  } finally {
    release();
  }
  const result = await paid;
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
  assert.equal(handedOff, balance.toString(), "the payout remains reserved between execution and settlement");
  const settlement = w.ledger.getQuote(near.p.paymentId).settlement.authorPayout;
  assert.deepEqual(payouts, [{ paymentId: near.p.paymentId, ...settlement }]);
  assert.equal(pool.report().liabilitiesRaw, settlement.amountRaw, "the ledger protects the payout after the reservation releases");
  assert.equal(pool.snapshot().reservedRaw, "0");
});

test("an increased model price beyond the locked quote is honoured in NEAR and USDC: the wallet funds today's deposit for the run, and the charge stays within the deposit paid", async () => {
  // Owner decision (2026-12-14): a paid quote whose bound graph is unchanged is honoured when only
  // the catalog price moved, and the operator absorbs the rise. This used to refund in full
  // before reserving or running, because the run was funded only up to the quote's deposit.
  for (const [asset, name, inputs] of [["near", "idea-poster", INPUTS], ["usdc", "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS }]]) {
    const usdcToken = asset === "usdc" ? USDC_CONTRACTS.testnet : undefined;
    const baseUrl = `https://repriced-${asset}.example`;
    const rate = createNearRates({ nearUsd: "3.64", xnoUsd: "0.5", xnoRequired: true });
    const fundings = [];
    const w = await world({ rate, baseUrl, usdcToken, fundRun: (terms, execute) => { fundings.push(terms); return execute(); } });
    const args = { ...inputs, _pay_with: asset };
    const quote = await call(w, name, args);
    assert.ok(!quote.isError, text(quote));
    const payment = quote.structuredContent.payment;
    const amount = BigInt(payment.amountAtomic ?? payment.amountYocto);
    const tx = usdcToken ? w.chain.ftTransfer(usdcToken, PAYER, MERCHANT, amount) : w.chain.transfer(PAYER, MERCHANT, amount);

    const costlyImage = { ...WORKED_CATALOGS.image[0], pricing: { per_image: { "1024x1024": 0.08 }, currency: "USD" } };
    const refreshed = nanoGptMock({ catalogs: { ...WORKED_CATALOGS, image: [costlyImage] } });
    await fetchCatalogs(["image"], { baseUrl, fetch: refreshed.fetch, maxAgeMs: 0 });
    // What a quote for the same call holds today.
    const today = (await call(w, name, args)).structuredContent.payment.depositUsd;
    assert.ok(Number(today) > Number(payment.depositUsd), `the price rose past the deposit: ${payment.depositUsd} then, ${today} now`);
    const before = mock.runs();
    const paidArgs = { ...args, _payment_id: payment.paymentId, _payment_tx: tx, _payment_sender: PAYER };
    const result = await call(w, name, paidArgs);
    assert.equal(result.isError, undefined, text(result));
    const { charged, refund, outcome } = result.structuredContent.receipt;
    assert.equal(outcome, "succeeded");
    assert.equal(BigInt(charged.amountAtomic ?? charged.yocto) + BigInt(refund.amountAtomic ?? refund.yocto), amount, "never more than the deposit");
    assert.equal(mock.runs(), before + 1, "the quoted graph ran");
    assert.equal(fundings.length, 1);
    assert.equal(Number(fundings[0].maxUsd), Number(today), "the wallet funds the run up to today's deposit for it, not the quote's");
    assert.deepEqual((await call(w, name, paidArgs)).structuredContent, result.structuredContent, "the outcome replays");
    assert.equal(mock.runs(), before + 1);
  }
});

test("an expired catalog cannot make the pricing probe or a new quote look ready during an outage", async t => {
  let now = Date.now(), requests = 0;
  const baseUrl = "https://stale-catalog.example";
  t.mock.method(Date, "now", () => now);
  const catalogFetch = async () => {
    requests++;
    return new Response("Catalog unavailable", { status: 503 });
  };
  await fetchCatalogs(["chat", "image"], { baseUrl, fetch: mock.fetch });
  const w = await world({ baseUrl, catalogFetch });
  const args = { graph: WORKED_GRAPH, inputs: INPUTS };
  const fresh = await call(w, "price_noodle", args);
  assert.equal(fresh.structuredContent.pricing.safety.ok, true);
  assert.equal(requests, 0);

  now += 5 * 60_000;
  const stale = await call(w, "price_noodle", args);
  const safety = stale.structuredContent.pricing.safety;
  assert.equal(safety.ok, false);
  assert.ok(safety.refusals.some(item => item.code === "CATALOG_UNAVAILABLE"));
  const refused = await call(w, "idea-poster", INPUTS);
  assert.equal(refused.isError, true);
  assert.equal(w.ledger.quotes().length, 0);
  assert.equal(requests, 2, "one attempt per catalog during the refresh cooldown");
});

test("refund gas is checked before quoting and inference; a paid call resumes without another payment", async () => {
  const w = await world({ guardRefunds: true, merchantBalance: parseNearToYocto("0.0001") });
  const before = mock.runs();
  const unavailable = await call(w, "idea-poster", INPUTS);
  assert.equal(unavailable.isError, true); assert.equal(unavailable.structuredContent?.payment, undefined);
  assert.equal(w.ledger.quotes().length, 0); assert.equal(mock.runs(), before);
  w.chain.accounts.get(MERCHANT).balance = parseNearToYocto("10");
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS);
  const args = { ...INPUTS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER };
  w.chain.accounts.get(MERCHANT).balance = 0n;
  const paused = await call(w, "idea-poster", args);
  assert.equal(paused.isError, true); assert.match(text(paused), /same payment id/);
  assert.equal(w.ledger.getQuote(p.paymentId).status, "paid"); assert.equal(mock.runs(), before);
  w.chain.accounts.get(MERCHANT).balance = parseNearToYocto("10");
  const result = await call(w, "idea-poster", args);
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
  assert.equal(result.structuredContent.receipt.refund.status, "sent");
  const runs = mock.runs(); w.chain.accounts.get(MERCHANT).balance = 0n;
  assert.equal((await call(w, "idea-poster", args)).structuredContent.receipt.outcome, "succeeded");
  assert.equal(mock.runs(), runs, "replay stays available even when no new work is affordable");
});

test("requested NEAR and USDC quotes must fit the shared Nano pool before accepting a deposit", async () => {
  const rate = createNearRates({ nearUsd: "3.64", xnoUsd: "1", xnoRequired: true });
  for (const asset of ["near", "usdc"]) {
    const budgets = [];
    let fits = false;
    const w = await world({ rate, guardRefunds: true, usdcToken: USDC_CONTRACTS.testnet,
      canFundQuote: required => { budgets.push(required); return fits; },
      fundRun: () => assert.fail("A quote must not reserve or run") });
    const args = { ...INPUTS, _pay_with: asset };
    const refused = await call(w, "idea-poster", args);
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent?.payment, undefined);
    assert.equal(w.ledger.quotes().length, 0);
    assert.ok(budgets[0] > 0n, text(refused));
    fits = true;
    const accepted = await call(w, "idea-poster", args);
    const record = w.ledger.getQuote(accepted.structuredContent.payment.paymentId);
    const expected = nearRunFundingBudget(record).maxRaw;
    assert.deepEqual(budgets, [expected, expected]);
  }
});

test("an API-funded authored quote checks only the creator payout for the displayed deposit", async () => {
  const rate = createNearRates({ nearUsd: "3.64", xnoUsd: "1" });
  const author = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
  let seen;
  const w = await world({ rate, authorPayouts: {}, canFundQuote: required => { seen = required; return true; } });
  const quote = await call(w, "run_noodle", { graph: { ...WORKED_GRAPH, x402: { author } }, inputs: INPUTS });
  const record = w.ledger.getQuote(quote.structuredContent.payment.paymentId);
  const { overheadRaw } = nearRunFundingBudget({ ...record, paidYocto: record.amountYocto });
  assert.ok(overheadRaw > nearRunFundingBudget(record).overheadRaw, "the displayed amount includes quote dust");
  assert.equal(seen, overheadRaw);
});

test("watcher outage pauses new payments while paid runs and receipts remain accessible", async () => {
  let ready = true;
  const w = await world({ canQuote: () => ready });
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS);
  ready = false;
  const refused = await call(w, "idea-poster", INPUTS);
  assert.equal(refused.isError, true);
  assert.match(text(refused), /finalized-payment monitoring is temporarily unavailable/);
  assert.equal(refused.structuredContent?.payment, undefined);
  const paid = await call(w, "idea-poster", { ...INPUTS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  assert.equal(paid.structuredContent.receipt.outcome, "succeeded");
  const replay = await call(w, "idea-poster", { ...INPUTS, _payment_id: p.paymentId });
  assert.deepEqual(replay, paid);
  ready = true;
  assert.ok((await call(w, "idea-poster", INPUTS)).structuredContent.payment);
});

test("wallet page confirms payment without running; the original MCP call resumes with only its id", async () => {
  const w = await world({ publicBase: "https://mcp-near.nanoodle.com" });
  const q = await call(w, "idea-poster", INPUTS);
  const p = q.structuredContent.payment;
  assert.equal(p.payUrl, `https://mcp-near.nanoodle.com/pay/${p.paymentId}`);
  assert.match(p.next, /monitor payment/);
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto));
  const before = mock.runs();
  const waiting = w.gate.waitForPayment(p.paymentId);
  const confirmed = await w.gate.confirmPayment(p.paymentId, tx, PAYER);
  await waiting;
  assert.equal(confirmed.status, "paid");
  assert.equal(confirmed.done, true);
  assert.equal(w.ledger.consumedBy(tx), p.paymentId);
  assert.equal(mock.runs(), before, "confirming must not run models");
  assert.ok(!JSON.stringify(confirmed).includes(INPUTS.Idea), "payment surface has no workflow inputs");
  const mismatched = await call(w, "idea-poster", { Idea: "a different idea", _payment_id: p.paymentId });
  assert.ok(mismatched.isError);
  assert.equal(w.gate.quote(p.paymentId).status, "paid");
  const result = await call(w, "idea-poster", { ...INPUTS, _payment_id: p.paymentId });
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
  assert.equal(result.structuredContent.receipt.refund.status, "sent");
  assert.equal(w.gate.quote(p.paymentId).status, "settled");
  const repeated = await w.gate.confirmPayment(p.paymentId, tx, PAYER);
  assert.equal(repeated.status, "settled");
});

test("wallet confirmation persists across restart and retains transaction reuse protection", async () => {
  const w = await world();
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS);
  assert.equal((await w.gate.confirmPayment(p.paymentId, tx, PAYER)).status, "paid");
  const n = await w.restart();
  assert.equal(n.gate.quote(p.paymentId).status, "paid");
  const second = (await call(n, "idea-poster", INPUTS)).structuredContent.payment;
  assert.match((await n.gate.confirmPayment(second.paymentId, tx, PAYER)).error, /already used/);
  const result = await call(n, "idea-poster", { ...INPUTS, _payment_id: p.paymentId });
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
});

test("a discovered exact transfer is accepted automatically; top-ups and older transfers are not jobs", async () => {
  const w = await world();
  const q = await call(w, "idea-poster", INPUTS);
  const p = q.structuredContent.payment;
  const topup = w.chain.transfer(PAYER, MERCHANT, 10n ** 23n);
  await w.gate.observeTransfer(topup, PAYER);
  assert.equal(w.gate.quote(p.paymentId).status, "pending");
  assert.equal(w.ledger.consumedBy(topup), null);
  const old = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() - 1000 });
  await w.gate.observeTransfer(old, PAYER);
  assert.equal(w.gate.quote(p.paymentId).status, "pending");
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() + 1 });
  await w.gate.observeTransfer(tx, PAYER);
  assert.equal(w.gate.quote(p.paymentId).status, "paid");
  const result = await call(w, "idea-poster", { ...INPUTS, _payment_id: p.paymentId });
  assert.equal(result.structuredContent.receipt.refund.status, "sent");
});

test("one discovered transaction uses one final status across native, USDC and batch checks", async () => {
  const usdcToken = USDC_CONTRACTS.testnet, other = "someone.testnet";
  const w = await world({ usdcToken, rate: createNearRates({ nearUsd: "3.64" }) });
  w.chain.addFt(usdcToken, { [PAYER]: 1_000_000n, [MERCHANT]: 0n, [other]: 0n });
  const p = (await call(w, "idea-poster", { ...INPUTS, _pay_with: "usdc" })).structuredContent.payment;
  const amount = BigInt(p.amountAtomic);
  const noise = w.chain.ftTransfer(usdcToken, PAYER, other, amount);
  const deposit = w.chain.ftTransfer(usdcToken, PAYER, MERCHANT, amount);
  const lookups = () => w.chain.log.filter(c => c.method === "tx").map(c => c.params.tx_hash);
  await w.gate.observeTransfer(noise, PAYER);
  assert.equal(w.gate.quote(p.paymentId).status, "pending");
  assert.equal(w.ledger.consumedBy(noise), null);
  assert.deepEqual(lookups(), [noise]);
  // No result survives an observation. A subsequent failure must be visible.
  w.chain.hideTx = 1;
  await assert.rejects(w.gate.observeTransfer(noise, PAYER), { code: "TX_NOT_FOUND" });
  const unproven = w.chain.ftTransfer(usdcToken, PAYER, MERCHANT, amount);
  for (const receipt of w.chain.txs.get(unproven).receipts_outcome) receipt.outcome.logs = [];
  await w.gate.observeTransfer(unproven, PAYER);
  assert.equal(w.gate.quote(p.paymentId).status, "pending");
  assert.equal(w.ledger.consumedBy(unproven), null);
  await w.gate.observeTransfer(deposit, PAYER);
  assert.deepEqual(lookups(), [noise, noise, unproven, deposit]);
  assert.equal(w.gate.quote(p.paymentId).txHash, deposit);
  assert.equal(w.gate.quote(p.paymentId).status, "paid");
  assert.equal(w.chain.sendTxCount, 0);
});

test("a receipt at the tip can finalize during the scan without pausing checkout or paying twice", async t => {
  const usdcToken = USDC_CONTRACTS.testnet;
  let clock = Date.now();
  const w = await world({ now: () => clock, usdcToken, rate: createNearRates({ nearUsd: "3.64" }) });
  const attempts = [], log = [];
  const watcher = createNearWatcher({ rpc: w.rpc, ledger: w.ledger, merchantId: MERCHANT,
    pendingQuotes: w.gate.pendingQuotes, tokenContracts: [usdcToken],
    now: () => clock, pollMs: 1, schedule: () => null, log: line => log.push(line),
    observeTransfer: async (hash, sender) => {
      attempts.push([hash, sender]);
      if (attempts.length === 2) {
        assert.equal(w.ledger.consumedBy(hash), null);
        assert.equal(w.gate.quote(p.paymentId).status, "pending");
        assert.deepEqual(w.ledger.getMeta("paymentWatch"), before);
        w.chain.txs.get(hash).final_execution_status = "FINAL";
      }
      return w.gate.observeTransfer(hash, sender);
    },
  });
  t.after(() => watcher.stop());
  await watcher.start();
  const before = w.ledger.getMeta("paymentWatch");
  const p = (await call(w, "idea-poster", { ...INPUTS, _pay_with: "usdc" })).structuredContent.payment;
  clock += 1000;
  const tx = w.chain.ftTransfer(usdcToken, PAYER, MERCHANT, BigInt(p.amountAtomic));
  w.chain.txs.get(tx).final_execution_status = "EXECUTED";
  await watcher.tick();
  assert.deepEqual(attempts, [[tx, PAYER], [tx, PAYER]]);
  assert.equal(watcher.status().listening, true);
  assert.equal(log.some(line => line.includes("paused")), false);
  assert.equal(w.gate.quote(p.paymentId).status, "paid");
  assert.equal(w.ledger.consumedBy(tx), p.paymentId);
  await watcher.tick();
  assert.equal(w.events.filter(e => e.event === "paid").length, 1);
  assert.equal(w.chain.sendTxCount, 0);
});

test("a discovered payment reads existing outcomes and waits for a finalized history peer", async t => {
  for (const [asset, code] of [["near", "UNKNOWN_TRANSACTION"], ["usdc", "TIMEOUT_ERROR"], ["usdc", "TX_NOT_FINAL"]]) {
    let clock = Date.now();
    let archiveReady = false;
    const lookups = [];
    const usdcToken = asset === "usdc" ? USDC_CONTRACTS.testnet : undefined;
    const w = await world({ now: () => clock, usdcToken, rate: createNearRates({ nearUsd: "3.64" }), rpcForChain: chain => createNearRpcPool({
      urls: ["https://live.test", "https://archive.test"], chainId: "testnet", now: () => clock, maxHeadAgeMs: 90_000,
      fetch: (url, init) => {
        const { method, id, params } = JSON.parse(init.body), host = new URL(url).hostname;
        if (method !== "tx") return chain.fetch(url, init);
        lookups.push({ host, waitUntil: params.wait_until });
        if (host === "archive.test" && archiveReady) return chain.fetch(url, init);
        if (code === "TX_NOT_FINAL") return Response.json({ jsonrpc: "2.0", id, result: { final_execution_status: "EXECUTED" } });
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32000, cause: { name: code } } });
      },
    }) });
    const watcher = createNearWatcher({ rpc: w.rpc, ledger: w.ledger, merchantId: MERCHANT,
      pendingQuotes: w.gate.pendingQuotes, observeTransfer: w.gate.observeTransfer,
      tokenContracts: usdcToken ? [usdcToken] : [], now: () => clock, pollMs: 1, schedule: () => null });
    t.after(() => watcher.stop());
    await watcher.start();
    const quote = await call(w, "idea-poster", { ...INPUTS, _pay_with: asset });
    const p = quote.structuredContent.payment;
    clock += 1_000;
    const tx = usdcToken ? w.chain.ftTransfer(usdcToken, PAYER, MERCHANT, BigInt(p.amountAtomic))
      : w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto));
    const manual = await w.gate.confirmPayment(p.paymentId, tx, PAYER);
    assert.equal(manual.status, "pending");
    assert.deepEqual(lookups, [{ host: "live.test", waitUntil: "FINAL" }]);
    lookups.length = 0;
    const before = w.ledger.getMeta("paymentWatch");
    await watcher.tick();
    assert.equal(w.gate.quote(p.paymentId).status, "pending");
    assert.deepEqual(w.ledger.getMeta("paymentWatch"), before);
    assert.equal(watcher.status().listening, false);
    const peers = [{ host: "live.test", waitUntil: "NONE" }, { host: "archive.test", waitUntil: "NONE" }];
    assert.deepEqual(lookups, code === "TX_NOT_FINAL" ? [...peers, ...peers] : peers);
    archiveReady = true;
    lookups.length = 0;
    const runs = mock.runs();
    await watcher.tick();
    assert.equal(watcher.status().listening, true);
    assert.equal(w.gate.quote(p.paymentId).status, "paid");
    assert.equal(w.gate.quote(p.paymentId).txHash, tx);
    assert.equal(lookups.filter(({ host }) => host === "archive.test").length, 1);
    assert.ok(lookups.every(({ waitUntil }) => waitUntil === "NONE"));
    await watcher.tick();
    assert.equal(w.events.filter(event => event.event === "paid").length, 1);
    assert.equal(mock.runs(), runs);
  }
});

test("watcher replay repairs an expired quote with an old unattached claim after final proof", async () => {
  let clock = Date.now();
  const w = await world({ now: () => clock });
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS, { blockTimeMs: clock + 1 });
  assert.equal(w.ledger.consumeTx(tx, p.paymentId), true);
  clock = Date.parse(p.expiresAt) + 3_600_001;
  const restarted = await w.restart();
  assert.deepEqual(restarted.gate.pendingQuotes().map(q => q.id), [p.paymentId]);
  assert.equal(restarted.gate.quote(p.paymentId).status, "expired");
  const otherTx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: clock });
  const other = await restarted.gate.confirmPayment(p.paymentId, otherTx, PAYER);
  assert.match(other.error, /Confirm that original transaction/);
  assert.equal(restarted.ledger.consumedBy(otherTx), null);
  w.chain.hideTx = 1;
  await assert.rejects(restarted.gate.observeTransfer(tx, PAYER), { code: "WATCH_CONFIRM_FAILED" });
  assert.equal(restarted.ledger.getQuote(p.paymentId).payTx, null);
  const runs = mock.runs();
  await restarted.gate.observeTransfer(tx, PAYER);
  await restarted.gate.observeTransfer(tx, PAYER);
  assert.equal(restarted.gate.quote(p.paymentId).status, "paid");
  assert.equal(restarted.gate.quote(p.paymentId).txHash, tx);
  assert.equal(restarted.ledger.getQuote(p.paymentId).payer, PAYER);
  assert.equal(restarted.ledger.hasUnattachedPayment(p.paymentId), false);
  assert.equal(w.events.filter(event => event.event === "paid").length, 1);
  assert.equal(mock.runs(), runs);
});

test("a restart beyond retention backfills on-time NEAR and USDC checkout deposits from a legacy cursor", async t => {
  let clock = Date.now();
  const now = () => clock, token = USDC_CONTRACTS.testnet;
  const rate = createNearRates({ nearUsd: "3.64", now });
  const w = await world({ now, rate, usdcToken: token, watchPaymentHistory: true, randomInt: () => 137 });
  clock += 1_000;
  const quote = async (server, asset) => (await call(server, "idea-poster", { ...INPUTS, _pay_with: asset })).structuredContent.payment;
  const unpaid = await quote(w, "near"), near = await quote(w, "near"), usdc = await quote(w, "usdc");
  const nearTx = w.chain.transfer(PAYER, MERCHANT, BigInt(near.amountYocto), { blockTimeMs: ++clock });
  const usdcTx = w.chain.ftTransfer(token, PAYER, MERCHANT, BigInt(usdc.amountAtomic), { blockTimeMs: ++clock });
  const { header } = await w.rpc.block({ finality: "final" });
  w.ledger.setMeta("paymentWatch", { height: header.height, hash: header.hash, backfill: null });

  clock = Date.parse(unpaid.expiresAt) + RETAIN_NEAR_QUOTE_MS + 1;
  const unrelated = w.chain.transfer(PAYER, MERCHANT, BigInt(unpaid.amountYocto));
  const restarted = await w.restart();
  const watcher = createNearWatcher({ rpc: restarted.rpc, ledger: restarted.ledger, merchantId: MERCHANT,
    pendingQuotes: restarted.gate.pendingQuotes, observeTransfer: restarted.gate.observeTransfer,
    tokenContracts: [token], maxBlocksPerTick: 1, now, schedule: () => null });
  t.after(() => watcher.stop());
  const runs = mock.runs();
  await watcher.start();
  assert.equal(restarted.ledger.getMeta("paymentWatch").coveredThroughMs, null);
  assert.equal(watcher.status().backfilling, true);
  assert.equal(restarted.ledger.consumedBy(unrelated), null);
  const newQuote = await quote(restarted, "near");
  assert.notEqual(newQuote.amountYocto, unpaid.amountYocto, "the earlier amount is still reserved");
  assert.equal(restarted.ledger.prune({ unpaidRetainMs: RETAIN_NEAR_QUOTE_MS }), 0);

  await watcher.tick();
  assert.equal(restarted.gate.quote(usdc.paymentId).txHash, usdcTx);
  assert.equal(restarted.gate.quote(near.paymentId).status, "expired");
  assert.equal(restarted.ledger.getMeta("paymentWatch").coveredThroughMs, null);
  await watcher.tick();
  assert.equal(restarted.gate.quote(near.paymentId).txHash, nearTx);
  assert.equal(restarted.gate.quote(near.paymentId).status, "paid");
  assert.equal(restarted.gate.quote(usdc.paymentId).status, "paid");
  await watcher.tick();
  assert.equal(watcher.status().backfilling, false);
  assert.equal(restarted.ledger.getMeta("paymentWatch").coveredThroughMs, clock);
  assert.equal(restarted.ledger.prune({ unpaidRetainMs: RETAIN_NEAR_QUOTE_MS }), 1);
  assert.equal(restarted.gate.quote(unpaid.paymentId), null);
  assert.equal((await quote(restarted, "near")).amountYocto, unpaid.amountYocto);
  assert.equal(mock.runs(), runs);
});

test("a moving chain releases only fully covered quote amounts and recovers an on-time USDC deposit", async t => {
  let clock = Date.now();
  const now = () => clock, token = USDC_CONTRACTS.testnet;
  const rate = createNearRates({ nearUsd: "3.64", now });
  const w = await world({ now, rate, usdcToken: token, watchPaymentHistory: true });
  const watcher = createNearWatcher({ rpc: w.rpc, ledger: w.ledger, merchantId: MERCHANT,
    pendingQuotes: w.gate.pendingQuotes, observeTransfer: w.gate.observeTransfer,
    tokenContracts: [token], maxBlocksPerTick: 3, now, schedule: () => null });
  t.after(() => watcher.stop());
  await watcher.start();
  const quote = async asset => (await call(w, "idea-poster", { ...INPUTS, _pay_with: asset })).structuredContent.payment;
  const advance = () => w.chain.transfer(PAYER, MERCHANT, 1n, { blockTimeMs: ++clock });
  const held = p => w.gate.pendingQuotes().some(q => q.id === p.paymentId);
  clock += 100;
  const earlier = await quote("near"), deposit = await quote("usdc");
  advance(); await watcher.tick();
  clock++;
  const tx = w.chain.ftTransfer(token, PAYER, MERCHANT, BigInt(deposit.amountAtomic));
  advance(); advance();
  clock = Date.parse(earlier.expiresAt) + RETAIN_NEAR_QUOTE_MS + 100;
  advance(); advance();
  const targetAt = clock, runs = mock.runs();
  await watcher.tick();
  assert.equal(held(earlier), true);
  assert.equal(w.ledger.consumedBy(tx), null);
  const later = await quote("near");
  clock = Date.parse(later.expiresAt) + RETAIN_NEAR_QUOTE_MS + 100;
  for (let tick = 0; tick < 3; tick++) {
    assert.equal(held(earlier), true);
    assert.equal(held(later), true);
    for (let i = 0; i < 5; i++) advance();
    await watcher.tick();
  }
  assert.equal(w.ledger.paymentWatchCoverage(), targetAt);
  assert.equal(held(earlier), false);
  assert.equal(held(later), true);
  assert.equal(w.ledger.consumedBy(tx), deposit.paymentId);
  assert.equal(w.gate.quote(deposit.paymentId).status, "paid");
  assert.equal(w.events.filter(row => row.event === "paid").length, 1);
  assert.equal(mock.runs(), runs);
});

test("payment and workflow streams keep following an expired quote while its original deposit is checked", { timeout: 10_000 }, async t => {
  let clock = Date.now() - 60 * 60_000;
  const w = await world({ now: () => clock, watchPaymentHistory: true });
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS, { blockTimeMs: clock + 1 });
  const unpaid = (await call(w, "idea-poster", INPUTS)).structuredContent.payment;
  clock = Date.parse(p.expiresAt) + 1;

  const server = await serveHttp({ port: 0, commit: null, name: "test", version: "test", nearGate: w.gate,
    listTools: w.listTools, callTool: w.callTool, publicBase: "https://checkout.test", log() {} });
  const stop = new AbortController(), base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    stop.abort();
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const get = path => realFetch(base + path, { signal: stop.signal });
  async function openWatch(suffix) {
    const response = await get(`/near/watch/${p.paymentId}${suffix}`);
    assert.equal(response.status, 200);
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = "";
    return async () => {
      while (!buffered.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) return null;
        buffered += chunk.value;
      }
      const end = buffered.indexOf("\n\n");
      const frame = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      return JSON.parse(frame.split("\n").find(line => line.startsWith("data: ")).slice(6));
    };
  }
  const statusUrl = `/near/status/${p.paymentId}`;
  const checking = await (await get(statusUrl)).json();
  assert.equal(checking.status, "expired");
  assert.equal(checking.checkingPayment, true);
  assert.equal(checking.done, false);
  const page = await (await get(`/pay/${p.paymentId}`)).text();
  assert.match(page, /id="near-title">Checking payment/);
  assert.match(page, /id="near-pay" type="button" hidden disabled/);
  const retry = await call(w, "idea-poster", { ...INPUTS, _payment_id: p.paymentId });
  assert.equal(retry.structuredContent.payment.checkingPayment, true);

  const [paymentFrame, runFrame] = await Promise.all([openWatch(""), openWatch("?run=1")]);
  assert.deepEqual(await paymentFrame(), checking);
  assert.deepEqual(await runFrame(), checking);
  const polled = get(statusUrl + "?wait=1").then(response => response.json());
  const runs = mock.runs();
  await w.gate.observeTransfer(tx, PAYER);
  assert.equal((await polled).txHash, tx);
  const paid = await paymentFrame();
  assert.equal(paid.status, "paid");
  assert.equal(paid.done, true);
  assert.equal(await paymentFrame(), null);
  assert.deepEqual(await runFrame(), { ...paid, done: false });
  assert.equal(mock.runs(), runs);

  w.ledger.setMeta("paymentWatch", { coveredThroughMs: clock });
  const expired = await (await get(`/near/status/${unpaid.paymentId}`)).json();
  assert.equal(expired.status, "expired");
  assert.equal(expired.checkingPayment, undefined);
  assert.equal(expired.done, true);
});

test("wallet confirmation refunds wrong and late transfers without running a model", async () => {
  for (const late of [false, true]) {
    const w = await world();
    const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS, late
      ? { blockTimeMs: Date.now() + 31 * 60_000 }
      : { amount: 1_000_000_000_000_000_000_000n });
    const confirmed = await w.gate.confirmPayment(p.paymentId, tx, PAYER);
    assert.equal(confirmed.status, "rejected");
    assert.equal(confirmed.receipt.refund.status, "sent");
    assert.equal(confirmed.receipt.charged.yocto, "0");
    assert.equal(confirmed.receipt.outcome, late ? "late_payment" : "wrong_amount");
  }
});

async function quoteAndPay(w, name, args, { amount, blockTimeMs } = {}) {
  const q = await call(w, name, args);
  assert.ok(!q.isError, text(q));
  const p = q.structuredContent.payment;
  const tx = w.chain.transfer(PAYER, MERCHANT, amount ?? BigInt(p.amountYocto), { blockTimeMs });
  return { p, tx, pay: () => call(w, name, { ...args, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER }) };
}

test("an existing paid quote cannot run a replacement saved graph after restart", async t => {
  const w = await world();
  const finished = await quoteAndPay(w, "idea-poster", INPUTS);
  const original = await finished.pay();
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS);
  assert.equal((await w.gate.confirmPayment(p.paymentId, tx, PAYER)).status, "paid");
  const graph = structuredClone(WORKED_GRAPH);
  graph.nodes.find(n => n.type === "llm").fields.system = "A different saved workflow";
  const dir = await mkdtemp(join(tmpdir(), "near-replaced-graph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "idea-poster.json"), JSON.stringify(graph));
  const replacement = await loadTools({ dirs: [dir], outDir: w.out, apiKey: "test-key", log: () => {} });
  const restarted = await w.restart(replacement);
  const args = { ...INPUTS, _payment_id: p.paymentId };
  const runs = mock.runs();
  const result = await call(restarted, "idea-poster", args);
  assert.equal(mock.runs(), runs, "the replacement must not reach the provider");
  assert.match(text(result), /saved workflow changed after this quote/);
  const { receipt } = result.structuredContent;
  assert.equal(receipt.outcome, "run_failed");
  assert.equal(receipt.charged.yocto, "0");
  assert.equal(receipt.refund.yocto, p.amountYocto);
  assert.equal(receipt.refund.status, "sent");
  assert.deepEqual(await call(restarted, "idea-poster", args), result);
  assert.equal(restarted.ledger.refunds().filter(r => r.paymentId === p.paymentId).length, 1);
  const replay = await call(restarted, "idea-poster", { ...INPUTS, _payment_id: finished.p.paymentId });
  assert.deepEqual(replay.structuredContent.receipt, original.structuredContent.receipt);
  assert.ok(replay.content.some(part => part.type === "text" && part.text.includes("/out/")));
  assert.equal(mock.runs(), runs);
});

test("a stored paid quote from before saved-workflow binding still resumes", async () => {
  const w = await world();
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS);
  assert.equal((await w.gate.confirmPayment(p.paymentId, tx, PAYER)).status, "paid");
  const state = JSON.parse(await readFile(w.file, "utf8"));
  assert.ok(state.quotes[p.paymentId].savedWorkflowKey);
  delete state.quotes[p.paymentId].savedWorkflowKey;
  await writeFile(w.file, JSON.stringify(state));

  const restarted = await w.restart();
  const runs = mock.runs();
  const result = await call(restarted, "idea-poster", { ...INPUTS, _payment_id: p.paymentId });
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
  assert.equal(mock.runs(), runs + 1);
});

test("tools/list leaves out a saved graph the catalogs give no price for, and lists it again once they do", async (t) => {
  const image = WORKED_CATALOGS.image[0];
  const noPrice = nanoGptMock({ catalogs: { ...WORKED_CATALOGS, image: [{ ...image, pricing: { currency: "USD" } }] } });
  let provider = noPrice;
  const fetch = (...a) => provider.fetch(...a);
  const names = (w) => w.listTools().map((x) => x.name).sort();
  const before = globalThis.fetch;
  globalThis.fetch = fetch; // the registry's own catalog reads share the cache
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const world1 = await world({ catalogFetch: fetch, baseUrl: "https://no-price.test" });
    const w = world1.gate.wrapRegistry(world1.registry);
    await w.savedPricesChecked();
    assert.deepEqual(names(w), ["noodle_guide", "price_noodle", "run_noodle"]);
    // Asking for it by name still answers why it cannot be quoted.
    const refused = await w.callTool({ name: "idea-poster", arguments: INPUTS });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /cannot price/);
    // The provider lists a price again: the next check after the interval lists the workflow.
    provider = mock;
    assert.deepEqual(names(w), ["noodle_guide", "price_noodle", "run_noodle"], "not checked again before the interval");
    t.mock.timers.tick(11 * 60_000);
    w.listTools();
    await w.savedPricesChecked();
    assert.deepEqual(names(w), ["idea-poster", "noodle_guide", "price_noodle", "run_noodle"]);
  } finally { globalThis.fetch = before; }
});

test("tools/list keeps a saved graph listed while the catalogs cannot be read", async () => {
  const down = async (url, init) => {
    if (/-models(\?|$)/.test(String(url))) throw new Error("catalog down");
    return mock.fetch(url, init);
  };
  const before = globalThis.fetch;
  globalThis.fetch = down;
  try {
    const world1 = await world({ catalogFetch: down, baseUrl: "https://catalog-down.test" });
    const w = world1.gate.wrapRegistry(world1.registry);
    await w.savedPricesChecked();
    assert.deepEqual(w.listTools().map((x) => x.name).sort(), ["idea-poster", "noodle_guide", "price_noodle", "run_noodle"]);
  } finally { globalThis.fetch = before; }
});

test("tools/list offers run_noodle, the free helpers and safe saved graphs, with payment arguments", async () => {
  const w = await world();
  const names = w.listTools().map((t) => t.name).sort();
  assert.deepEqual(names, ["idea-poster", "noodle_guide", "price_noodle", "run_noodle"]);
  const rn = w.listTools().find((t) => t.name === "run_noodle");
  assert.match(rn.description, /paid in NEAR on testnet: a deposit is held up front, you are charged the actual model cost \+ 20% service fee, and the rest is refunded automatically/);
  for (const k of ["_payment_id", "_payment_tx", "_payment_sender", "graph", "url", "inputs"]) assert.ok(rn.inputSchema.properties[k], k);
  const price = w.listTools().find((t) => t.name === "price_noodle");
  assert.equal(price.inputSchema.properties._payment_id, undefined, "price_noodle is never paid");
});

test("price_noodle answers with the pricing vocabulary and NEAR figures, and creates no quote", async () => {
  const w = await world();
  const r = await call(w, "price_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  assert.ok(!r.isError);
  const { pricing, near } = r.structuredContent;
  assert.equal(pricing.estimatedCost.usd, "0.00963");
  assert.equal(pricing.likelyCharge.usd, "0.0116");
  assert.equal(pricing.deposit.usd, "0.03");
  assert.equal(pricing.safety.ok, true);
  assert.equal(near.likelyChargeNear, "0.003174");
  assert.equal(near.depositNear, "0.008242");
  assert.match(text(r), /You will most likely pay about \$0\.0116 \(0\.003174 NEAR\)/);
  assert.equal(w.ledger.quotes().length, 0);

  const graph = { nodes: [{ id: "u", type: "upload", name: "Photo", fields: {} }], links: [] };
  const bad = await call(w, "price_noodle", { graph });
  assert.ok(!bad.isError, "unsafe graphs are reported, not errors");
  assert.equal(bad.structuredContent.pricing.safety.ok, false);
  const missing = bad.structuredContent.pricing.safety.refusals[0];
  assert.equal(missing.code, "UNSAFE_FIELD");
  assert.equal(missing.nodeId, "u");
  assert.match(missing.message, /image input/i);
  const photo = await call(w, "price_noodle", { graph, inputs: { Photo: PNG_DATA_URL } });
  assert.equal(photo.structuredContent.free, true);
  assert.equal(photo.structuredContent.pricing.deposit.usd, "0");
  assert.equal(w.ledger.quotes().length, 0);
});

test("a quote carries the exact deposit with dust, the locked rate and the itemized pricing", async () => {
  const w = await world();
  const runs = mock.runs();
  const r = await call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  assert.ok(!r.isError, text(r));
  const { payment, pricing } = r.structuredContent;
  assert.equal(payment.rail, "near");
  assert.equal(payment.status, "payment_required");
  assert.equal(payment.network, "testnet");
  assert.equal(payment.payTo, MERCHANT);
  assert.equal(payment.amountYocto, DEPOSIT.toString());
  assert.equal(payment.amountNear, "0.008379");
  assert.equal(payment.depositUsd, "0.03");
  assert.equal(payment.likelyChargeNear, "0.003174");
  assert.equal(payment.rate.nearUsd, "3.64");
  assert.match(payment.paymentId, /^nq_[A-Za-z0-9_-]{12}$/);
  const rec = w.ledger.getQuote(payment.paymentId);
  assert.equal(rec.expiresAt - rec.createdAt, 30 * 60_000); // the default quote lifetime
  assert.equal(payment.expiresAt, new Date(rec.expiresAt).toISOString());
  assert.equal(pricing.estimatedCost.items.length, 2);
  assert.match(text(r), /Send exactly 0\.008379 NEAR \(8379000000000000000000 yoctoNEAR\) to merchant\.testnet on testnet/);
  const q = w.ledger.getQuote(payment.paymentId);
  assert.equal(q.status, "pending");
  assert.deepEqual(q.rate.usdNano, "3640000000");

  assert.equal(mock.runs(), runs, "quoting never runs");

  // the saved graph is quoted the same way
  const saved = await call(w, "idea-poster", INPUTS);
  assert.ok(!saved.isError, text(saved));
  assert.notEqual(saved.structuredContent.payment.amountYocto, DEPOSIT.toString(), "dust keeps open amounts unique");
});

test("missing uploads, private endpoints, unpriced models, excessive deposits and short links never create a quote", async () => {
  const runsBefore = mock.runs();
  const w = await world();
  const cases = [
    [{ graph: { nodes: [{ id: "u", type: "upload", name: "Photo", fields: {} }, { id: "e", type: "edit", fields: { model: "blackforestlabs/flux-3/klein/edit-image", prompt: "x" } }], links: [{ from: { node: "u", port: "image" }, to: { node: "e", port: "image" } }] } }, "UNSAFE_FIELD"],
    [{ graph: { nodes: [{ id: "x", type: "endpoint", fields: { url: "https://127.0.0.1/private", prompt: "Hello" } }], links: [] } }, "UNSAFE_ENDPOINT"],
    [{ graph: { nodes: [{ id: "m", type: "llm", fields: { model: "made-up/model", prompt: "hi" } }], links: [] } }, "UNPRICED_NODE"],
    [{ url: "https://da.gd/abcd" }, "SHORT_LINK"],
  ];
  for (const [args, code] of cases) {
    const r = await call(w, "run_noodle", args);
    assert.equal(r.isError, true, code);
    assert.equal(r.structuredContent.payment, undefined);
    assert.ok(r.structuredContent.refusals.some((x) => x.code === code), `${code}: ${text(r)}`);
  }
  const unpriced = await call(w, "run_noodle", cases[2][0]);
  assert.match(text(unpriced), /made-up\/model/, "the refusal names the model");

  const capped = await world({ limits: { maxDepositUsd: 0.02 } });
  const r = await call(capped, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.refusals[0].code, "DEPOSIT_TOO_HIGH");

  // argument-shape errors are -32602, also before any quote
  await assert.rejects(call(w, "run_noodle", { graph: WORKED_GRAPH, url: "https://nanoodle.com/#g=x" }), (e) => e.mcpCode === -32602);
  await assert.rejects(call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Nope: "x" } }), (e) => e.mcpCode === -32602);
  assert.equal(w.ledger.quotes().length, 0);
  assert.equal(capped.ledger.quotes().length, 0);
  assert.equal(mock.runs(), runsBefore);
});

test("happy path: verify, run once, settle to the worked example, refund the rest", async () => {
  const w = await world();
  const payerStart = w.chain.balance(PAYER), merchantStart = w.chain.balance(MERCHANT);
  const { p, tx, pay } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  const runs = mock.runs();
  const r = await pay();
  assert.ok(!r.isError, text(r));
  assert.equal(mock.runs(), runs + 1);
  const rc = r.structuredContent.receipt;
  assert.equal(rc.outcome, "succeeded");
  assert.equal(rc.deposit.yocto, DEPOSIT.toString());
  assert.equal(rc.deposit.txHash, tx);
  assert.equal(rc.deposit.explorerUrl, `https://testnet.nearblocks.io/txns/${tx}`);
  assert.equal(rc.actualCost.usd, "0.00941");
  assert.equal(rc.serviceFee.usd, "0.001882");
  assert.equal(rc.charged.yocto, CHARGED.toString());
  assert.equal(rc.charged.usd, "0.011292");
  assert.equal(rc.refund.yocto, REFUND.toString());
  assert.equal(rc.refund.to, PAYER);
  assert.equal(rc.refund.status, "sent");
  assert.ok(w.chain.txs.has(rc.refund.txHash), "the refund landed on chain");
  assert.match(text(r), /Actual model cost \$0\.00941 \+ 20% service fee = \$0\.011292/);
  assert.ok(r.content.some((c) => /^Image: http/.test(c.text || "")), "the media link comes first");

  // balances: deposit − refund = charged, gas aside
  assert.equal(payerStart - w.chain.balance(PAYER), CHARGED + GAS_YOCTO);
  assert.equal(w.chain.balance(MERCHANT) - merchantStart, CHARGED - GAS_YOCTO);

  const q = w.ledger.getQuote(p.paymentId);
  assert.equal(q.status, "settled");
  assert.equal(w.ledger.consumedBy(tx), p.paymentId);
  assert.deepEqual(w.events.map((e) => e.event), ["quote", "paid", "change"]);
  assert.ok(w.events.every((e) => e.rail === "near"));
});

test("replay returns the same result and never runs, charges or refunds again", async () => {
  const w = await world();
  const { pay } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  const first = await pay();
  const runs = mock.runs(), sends = w.chain.sendTxCount, payer = w.chain.balance(PAYER);
  const again = await pay();
  assert.deepEqual(again, first);
  assert.equal(mock.runs(), runs);
  assert.equal(w.chain.sendTxCount, sends);
  assert.equal(w.chain.balance(PAYER), payer);

  // also after a restart (media-only results are kept; the receipt is rebuilt)
  const n = await w.restart();
  const later = await n.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: first.structuredContent.receipt.paymentId, _payment_tx: first.structuredContent.receipt.deposit.txHash, _payment_sender: PAYER } });
  assert.deepEqual(later.structuredContent.receipt, first.structuredContent.receipt);
  assert.ok(later.content.some((c) => /^Image: http/.test(c.text || "")));
  assert.equal(mock.runs(), runs);

  // a different argument with the same id is refused
  const other = await call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "something else" }, _payment_id: first.structuredContent.receipt.paymentId, _payment_tx: first.structuredContent.receipt.deposit.txHash, _payment_sender: PAYER });
  assert.equal(other.isError, true);
  assert.match(text(other), /different call/);
});

test("the same transaction cannot pay a second quote", async () => {
  const w = await world();
  const a = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  await a.pay();
  const q2 = await call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "a second idea" } });
  const runs = mock.runs();
  const r = await call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "a second idea" }, _payment_id: q2.structuredContent.payment.paymentId, _payment_tx: a.tx, _payment_sender: PAYER });
  assert.equal(r.isError, true);
  assert.match(text(r), /already used for another payment/);
  assert.equal(mock.runs(), runs);
  assert.equal(w.ledger.getQuote(q2.structuredContent.payment.paymentId).status, "pending");
});

test("wrong amount and late payment: no run, everything refunded", async () => {
  const w = await world();
  const runs = mock.runs();
  const under = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS }, { amount: DEPOSIT - 10n ** 18n });
  const before = w.chain.balance(PAYER);
  const r = await under.pay();
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.receipt.outcome, "wrong_amount");
  assert.equal(r.structuredContent.receipt.charged.yocto, "0");
  assert.equal(r.structuredContent.receipt.refund.yocto, (DEPOSIT - 10n ** 18n).toString());
  assert.equal(w.chain.balance(PAYER) - before, DEPOSIT - 10n ** 18n);
  assert.match(text(r), /not the quoted amount, so nothing ran/);

  const q = await call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "late" } });
  const p = q.structuredContent.payment;
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.parse(p.expiresAt) + 60_000 });
  const late = await call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "late" }, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  assert.equal(late.isError, true);
  assert.equal(late.structuredContent.receipt.outcome, "late_payment");
  assert.equal(late.structuredContent.receipt.refund.yocto, p.amountYocto);
  assert.equal(mock.runs(), runs, "neither ran");
});

test("a transaction older than the quote is refused and not consumed; a missing one is retryable", async () => {
  const w = await world();
  const q = await call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  const p = q.structuredContent.payment;
  const args = { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: p.paymentId, _payment_sender: PAYER };
  const old = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() - 60 * 60_000 });
  const r = await call(w, "run_noodle", { ...args, _payment_tx: old });
  assert.equal(r.isError, true);
  assert.match(text(r), /older than this quote/);
  assert.equal(w.ledger.consumedBy(old), null);

  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto));
  w.chain.hideTx = 1;
  const nf = await call(w, "run_noodle", { ...args, _payment_tx: tx });
  assert.equal(nf.isError, true);
  assert.match(text(nf), /was not found as final on testnet\. If you just sent it, wait 3 seconds/);
  assert.equal(w.ledger.consumedBy(tx), null);
  const ok = await call(w, "run_noodle", { ...args, _payment_tx: tx });
  assert.ok(!ok.isError, text(ok));
  assert.equal(ok.structuredContent.receipt.outcome, "succeeded");

  // Resuming with only the payment id before the transfer is seen is the
  // wallet-page flow, not a malformed call: a retryable "not seen yet" answer.
  const fresh = await call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "another" } });
  const early = await call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "another" }, _payment_id: fresh.structuredContent.payment.paymentId });
  assert.equal(early.isError, true);
  assert.match(text(early), /has not been seen yet; nothing was charged/);
  assert.equal(early.structuredContent.payment.status, "pending");
  assert.equal(early.structuredContent.payment.retryable, true);
  // Half of the direct-payment pair is still a malformed call.
  await assert.rejects(call(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "another" }, _payment_id: fresh.structuredContent.payment.paymentId, _payment_sender: PAYER }), (e) => e.mcpCode === -32602, "tx and sender go together");
});

test("a run that fails refunds the whole deposit", async () => {
  const w = await world();
  const { pay, p } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "FAIL please" } });
  const before = w.chain.balance(PAYER);
  const r = await pay();
  assert.equal(r.isError, true);
  assert.equal(r.structuredContent.receipt.outcome, "run_failed");
  assert.equal(r.structuredContent.receipt.refund.yocto, p.amountYocto);
  assert.equal(w.chain.balance(PAYER) - before, BigInt(p.amountYocto));
  assert.match(text(r), /Details: /);
  const q = w.ledger.getQuote(p.paymentId);
  assert.equal(q.status, "failed");
  assert.doesNotMatch(q.error, /Details|stub/, "upstream error text is never stored");
});

test("restart while running: interrupted, whole deposit refunded, never re-run", async () => {
  const w = await world();
  const { pay, p } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "HOLD this one" } });
  const pending = pay(); // the model call hangs: the process "dies" here
  pending.catch(() => {});
  while (w.ledger.getQuote(p.paymentId).status !== "running") await new Promise((r) => setTimeout(r, 5));
  const runs = mock.runs();
  const before = w.chain.balance(PAYER);

  const n = await w.restart();
  const q = n.ledger.getQuote(p.paymentId);
  assert.equal(q.status, "failed");
  assert.equal(q.outcome, "interrupted");
  assert.equal(w.chain.balance(PAYER) - before, BigInt(p.amountYocto));
  const again = await n.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: { Idea: "HOLD this one" }, _payment_id: p.paymentId, _payment_tx: q.payTx, _payment_sender: PAYER } });
  assert.equal(again.isError, true);
  assert.equal(again.structuredContent.receipt.outcome, "interrupted");
  assert.equal(mock.runs(), runs, "no second run");
  await n.gate.resume();
  assert.equal(w.chain.balance(PAYER) - before, BigInt(p.amountYocto), "a second resume refunds nothing more");
});

test("restart between refund intent and broadcast: the same signed refund goes out once", async () => {
  const w = await world();
  w.chain.failSendTx = 1; // the first broadcast hits an RPC outage
  const { pay } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  const r = await pay();
  assert.equal(r.structuredContent.receipt.refund.status, "pending");
  const signed = w.ledger.refunds()[0];
  assert.equal(signed.status, "signed");
  const before = w.chain.balance(PAYER);

  const n = await w.restart();
  assert.equal(n.ledger.getRefund(signed.id).status, "sent");
  assert.ok(w.chain.txs.has(signed.txHash), "the recorded hash is the one that landed");
  assert.equal(w.chain.balance(PAYER) - before, REFUND);
  const replay = await n.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: r.structuredContent.receipt.paymentId, _payment_tx: r.structuredContent.receipt.deposit.txHash, _payment_sender: PAYER } });
  assert.equal(replay.structuredContent.receipt.refund.status, "sent");
  assert.equal(replay.structuredContent.receipt.refund.txHash, signed.txHash);
  await n.gate.resume();
  assert.equal(w.chain.balance(PAYER) - before, REFUND, "never refunded twice");
});

test("restart after settlement was recorded but before the refund intent finishes the settlement", async () => {
  const w = await world();
  const { p, tx } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  // Simulate a crash right after the settlement write: the quote is running with a settlement.
  w.ledger.consumeTx(tx, p.paymentId);
  w.ledger.updateQuote(p.paymentId, {
    status: "running", payTx: tx, payer: PAYER, paidYocto: p.amountYocto, paidAtBlockMs: Date.now(),
    settlement: { costUsd: 0.00941, exact: true, costYocto: "2585164835164835164836", feeYocto: "517032967032967032967", chargedYocto: CHARGED.toString(), refundYocto: REFUND.toString() },
  });
  const before = w.chain.balance(PAYER);
  const n = await w.restart();
  const q = n.ledger.getQuote(p.paymentId);
  assert.equal(q.status, "settled");
  assert.equal(w.chain.balance(PAYER) - before, REFUND, "the change, not the whole deposit");
  const replay = await n.callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER } });
  assert.match(text(replay), /not retained across a server restart/);
  assert.equal(replay.structuredContent.receipt.charged.yocto, CHARGED.toString());
});

test("restart before the refund intent preserves the completed graph and media result", async () => {
  const w = await world();
  const { p, pay } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  w.refunder.refund = async () => { throw new Error("simulated stop before refund"); };
  const balance = w.chain.balance(PAYER);
  const runs = mock.runs();
  // The error no longer escapes as a protocol error; the process then stops here.
  assert.match(text(await pay()), /charge is recorded\. The refund of the unused deposit is being finalized/);
  const pending = w.ledger.getQuote(p.paymentId);
  assert.equal(pending.status, "running");
  assert.equal(pending.workflow.status, "succeeded");
  const media = pending.result.content.find(part => part.text.includes("/out/"));
  assert.ok(media);

  const restarted = await w.restart();
  const restored = restarted.gate.quote(p.paymentId);
  assert.equal(restored.status, "settled");
  assert.deepEqual(restored.workflow, pending.workflow);
  assert.ok(restarted.gate.result(p.paymentId).content.some(part => part.text === media.text));
  assert.equal(w.chain.balance(PAYER) - balance, REFUND, "only the original change was refunded");
  assert.equal(mock.runs(), runs + 1, "recovery never executes the graph again");
});

test("concurrent duplicate paying calls run once", async () => {
  const w = await world();
  const { pay } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  const runs = mock.runs();
  const [a, b] = await Promise.all([pay(), pay()]);
  assert.equal(mock.runs(), runs + 1);
  assert.deepEqual(a, b);
  assert.equal(w.ledger.refunds().length, 1);
});

test("paid MCP heartbeats continue during settlement without repeating terminal workflow progress", async t => {
  const w = await world();
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS);
  const refund = w.refunder.refund;
  w.refunder.refund = async (...args) => {
    await new Promise(resolve => setTimeout(resolve, 50));
    return refund(...args);
  };
  const server = await serveHttp({ port: 0, name: "test", version: "test", listTools: w.listTools, callTool: w.callTool,
    nearGate: w.gate, progressMs: 5, log: () => {} });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const response = await realFetch(`http://127.0.0.1:${server.address().port}/mcp`, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "idea-poster", arguments: { ...INPUTS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER },
      _meta: { progressToken: "paid-run" },
    } }),
    signal: AbortSignal.timeout(5_000),
  });
  const events = (await response.text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
  const terminals = events.filter(event => event.params?._meta?.["com.nanoodle/workflow"]?.status === "succeeded");
  assert.equal(terminals.length, 1);
  assert.ok(events.slice(events.indexOf(terminals[0]) + 1).some(event => /elapsed\)$/.test(event.params?.message)));
  assert.equal(events.at(-1).result.structuredContent.receipt.outcome, "succeeded");
});

test("a settled text result expires and stays out of the financial ledger", async () => {
  let now = Date.now();
  const w = await world({ now: () => now });
  const args = { graph: TEXT_GRAPH, inputs: { Idea: "private fixture input" } };
  const { pay, p } = await quoteAndPay(w, "run_noodle", args);
  const r = await pay();
  assert.ok(!r.isError, text(r));
  assert.ok(text(r).includes(mock.REPLY));
  const disk = await readFile(w.file, "utf8");
  assert.ok(!disk.includes(mock.REPLY));
  assert.ok(!disk.includes("private fixture input"));
  const file = join(w.out, ".near-results", p.paymentId + ".json");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(w.out, ".near-results"))).mode & 0o777, 0o700);
  assert.ok(!((await readFile(file, "utf8")).includes("private fixture input")));
  const n = await w.restart();
  assert.deepEqual(n.gate.result(p.paymentId), r);
  now += 24 * 60 * 60_000 + 5_000;
  assert.match(text(n.gate.result(p.paymentId)), /retention window has expired/);
  n.gate.pruneResults();
  await assert.rejects(stat(file), { code: "ENOENT" });
});

test("restart before recording change still delivers the saved text and refunds exactly once", async () => {
  const w = await world();
  const { p, pay } = await quoteAndPay(w, "run_noodle", { graph: TEXT_GRAPH, inputs: INPUTS });
  w.refunder.refund = async () => { throw new Error("simulated stop before refund"); };
  const runs = mock.runs(), sends = w.chain.sendTxCount;
  // The error no longer escapes as a protocol error; the process then stops here.
  assert.match(text(await pay()), /charge is recorded\. The refund of the unused deposit is being finalized/);
  assert.ok(w.ledger.getQuote(p.paymentId).resultRef);
  const n = await w.restart();
  const r = n.gate.result(p.paymentId);
  assert.ok(text(r).includes(mock.REPLY));
  assert.equal(r.structuredContent.receipt.refund.status, "sent");
  await n.gate.resume();
  assert.equal(mock.runs(), runs + 1);
  assert.equal(w.chain.sendTxCount, sends + 1);
});

test("failed text storage refunds the full deposit", async () => {
  const w = await world();
  await writeFile(join(w.out, ".near-results"), "directory unavailable");
  const { pay, p } = await quoteAndPay(w, "run_noodle", { graph: TEXT_GRAPH, inputs: INPUTS });
  const r = await pay();
  assert.match(text(r), /result could not be saved/);
  assert.equal(r.structuredContent.receipt.refund.yocto, p.amountYocto);
  assert.equal(r.structuredContent.receipt.refund.status, "sent");
  const before = w.chain.sendTxCount;
  const n = await w.restart();
  assert.equal(n.gate.result(p.paymentId).structuredContent.receipt.outcome, "run_failed");
  assert.equal(w.chain.sendTxCount, before);
});

test("no rate, no quote", async () => {
  const w = await world();
  const ledger = w.ledger;
  const gate = createNearGate({
    merchantId: MERCHANT, network: "testnet", rpc: createNearRpc({ url: "https://rpc.fake", fetch: w.chain.fetch }), ledger,
    refunder: w.refunder, fetch: mock.fetch,
    rate: { current: async () => { const { NearError } = await import("../src/near/index.mjs"); throw new NearError("RATE_UNAVAILABLE", "x"); } },
  });
  const { callTool } = gate.wrapRegistry(w.registry);
  const r = await callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
  assert.equal(r.isError, true);
  assert.match(text(r), /no current NEAR\/USD rate/);
  assert.equal(ledger.quotes().length, 0);
  const price = await callTool({ name: "price_noodle", arguments: { graph: WORKED_GRAPH, inputs: INPUTS } });
  assert.ok(!price.isError);
  assert.equal(price.structuredContent.near, undefined);
  assert.match(text(price), /USD only/);
});

/* ---------------- review regressions ---------------- */

test("someone else's public transfer cannot be burned against a free quote of one's own (front-running)", async () => {
  const w = await world();
  const alice = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  // An attacker with no funds quotes another call and presents Alice's transaction hash.
  const atkArgs = { graph: WORKED_GRAPH, inputs: { Idea: "attacker" } };
  const qb = (await call(w, "run_noodle", atkArgs)).structuredContent.payment;
  const runs = mock.runs();
  const atk = await call(w, "run_noodle", { ...atkArgs, _payment_id: qb.paymentId, _payment_tx: alice.tx, _payment_sender: PAYER });
  assert.equal(atk.isError, true);
  assert.match(text(atk), /the exact amount of a different quote, so it was not used for this one.*Nothing was consumed/);
  assert.equal(w.ledger.consumedBy(alice.tx), null, "not consumed");
  assert.equal(w.ledger.getQuote(qb.paymentId).status, "pending");
  assert.equal(w.ledger.refunds().length, 0, "no refund was sent for it");
  // Alice's own call still works.
  const ok = await alice.pay();
  assert.ok(!ok.isError, text(ok));
  assert.equal(ok.structuredContent.receipt.outcome, "succeeded");
  assert.equal(mock.runs(), runs + 1);
});

test("the paid run is the priced graph: an llm without maxTokens is sent max_tokens (also for saved tools)", async () => {
  const w = await world();
  const before = mock.chatBodies().length;
  const a = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  assert.ok(!(await a.pay()).isError);
  const b = await quoteAndPay(w, "idea-poster", INPUTS);
  const saved = await b.pay();
  assert.ok(!saved.isError, text(saved));
  const sent = mock.chatBodies().slice(before);
  assert.equal(sent.length, 2);
  for (const body of sent) {
    assert.equal(body.model, "z-ai/glm-5.3-flash");
    assert.equal(body.max_tokens, 2000);
  }
});

test("a paid result shows what was charged, never a bare model 'cost:' line, and its USD figures reconcile", async () => {
  const w = await world();
  const { pay } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: INPUTS });
  const r = await pay();
  const lines = r.content.filter((c) => c.type === "text").map((c) => c.text);
  assert.ok(!lines.some((l) => /^cost: \$/.test(l)), lines.join("\n"));
  assert.ok(lines.includes("charged: $0.011292 (≈0.003102 NEAR): model cost $0.00941 + 20% service fee; refund ≈0.005277 NEAR sent"), lines.join("\n"));
  const rc = r.structuredContent.receipt;
  assert.equal(rc.deposit.quotedUsd, "0.03");
  assert.equal(rc.deposit.usd, "0.03049956"); // 0.008379 NEAR at $3.64: the $0.03 deposit plus its dust
  const nano = (x) => Math.round(Number(x) * 1e9);
  assert.ok(Math.abs(nano(rc.deposit.usd) - nano(rc.charged.usd) - nano(rc.refund.usd)) <= 1, JSON.stringify(rc));
  assert.doesNotMatch(text(r), /\d\.\d{7,} NEAR/, "readable NEAR amounts in text");
});

test("a run whose provider did not report the full cost is charged the estimated cost, not the lower bound", async () => {
  const w = await world();
  const { pay } = await quoteAndPay(w, "run_noodle", { graph: WORKED_GRAPH, inputs: { Idea: "NOCOST please" } });
  const r = await pay();
  assert.ok(!r.isError, text(r));
  const rc = r.structuredContent.receipt;
  assert.equal(rc.actualCost.billedAs, "estimate");
  assert.equal(rc.actualCost.reportedUsd, "0.009"); // only the image reported a price
  assert.ok(Number(rc.actualCost.usd) > 0.0096 && Number(rc.actualCost.usd) < 0.0097, rc.actualCost.usd);
  assert.ok(BigInt(rc.charged.yocto) > 0n);
  assert.match(text(r), /The provider reported only \$0\.009 for this run, so you are charged the estimated cost/);
});

test("quotes are capped and stale unpaid quotes are pruned while the server runs", async () => {
  const w = await world();
  // cap: a second world with a cap of 2 open quotes
  const out = await mkdtemp(join(tmpdir(), "near-gate-cap-"));
  const chain = createFakeChain();
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
  let t = Date.now();
  const ledger = openNearLedger({ file: join(out, "s.json"), network: "testnet", merchant: MERCHANT, now: () => t });
  const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null });
  const gate = createNearGate({
    merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, rate: createNearUsdRate({ staticUsd: "3.64" }),
    fetch: mock.fetch, maxOpenQuotes: 2, expiredRetainMs: 60_000, now: () => t,
  });
  const { callTool } = gate.wrapRegistry(w.registry);
  const q = (i) => callTool({ name: "run_noodle", arguments: { graph: WORKED_GRAPH, inputs: { Idea: "idea " + i } } });
  assert.ok(!(await q(1)).isError);
  assert.ok(!(await q(2)).isError);
  const busy = await q(3);
  assert.equal(busy.isError, true);
  assert.match(text(busy), /too many open quotes/);
  assert.equal(ledger.quotes().length, 2);
  // quotes expire (30 min by default) and, past the retention, are pruned on the next quote
  t += 30 * 60_000 + 60_000 + 61_000;
  assert.ok(!(await q(4)).isError);
  assert.deepEqual(ledger.quotes().map((x) => x.status), ["pending"]);
  // a stored quote keeps only what payment and settlement need
  const stored = ledger.quotes()[0];
  assert.equal(stored.pricing, undefined);
  assert.equal(typeof stored.estimatedCostUsd, "string");
});

test("NEAR refuses a missing model, Vision without an image, and invalid token limits", async () => {
  const w = await world();
  const noModel = await call(w, "price_noodle", { graph: { nodes: [{ id: "t", type: "text", name: "Idea", fields: { text: "hi" } }, { id: "l", type: "llm", fields: {} }], links: [{ from: { node: "t", port: "text" }, to: { node: "l", port: "prompt" } }] } });
  const s = noModel.structuredContent.pricing.safety;
  assert.equal(s.ok, false);
  assert.equal(s.refusals[0].code, "UNPRICED_NODE");
  assert.equal(s.refusals[0].message, 'node "LLM" (llm) has no model set; set fields.model to a chat model listed by noodle_guide');
  const vision = await call(w, "run_noodle", { graph: { nodes: [{ id: "v", type: "vision", fields: { model: "z-ai/glm-5.3-flash" } }], links: [] } });
  assert.equal(vision.isError, true);
  assert.equal(vision.structuredContent.refusals[0].code, "CANNOT_RUN");
  assert.equal(vision.structuredContent.refusals[0].nodeId, "v");
  assert.match(vision.structuredContent.refusals[0].message, /needs an image/i);
  const opts = await call(w, "run_noodle", { graph: { nodes: [{ id: "l", type: "llm", fields: { model: "z-ai/glm-5.3-flash", prompt: "hi", maxTokens: "abc" } }], links: [] } });
  assert.equal(opts.isError, true);
  assert.equal(opts.structuredContent.refusals[0].code, "BAD_FIELD");
  assert.equal(w.ledger.quotes().length, 0);
});

test("NEAR tool schemas describe typed media, inline documents and the short-link restriction", async () => {
  const w = await world();
  for (const name of ["run_noodle", "price_noodle"]) {
    const t = w.listTools().find((x) => x.name === name);
    assert.match(t.inputSchema.properties.inputs.description, /Media inputs take a public HTTPS URL or an inline base64 data: URL/);
    assert.match(t.inputSchema.properties.inputs.description, /Documents require an inline base64 data: URL/);
    assert.match(t.inputSchema.properties.url.description, /short links are refused here/);
  }
  const rn = w.listTools().find((x) => x.name === "run_noodle");
  assert.doesNotMatch(rn.description, /da\.gd|TinyURL|fragment-less short links trigger|refuses short links, media inputs/);
});

for (const name of ["idea-poster", "run_noodle"]) test(`maintenance preserves the same paid NEAR quote for ${name} without inference or a refund`, async t => {
  const dir = await mkdtemp(join(tmpdir(), "near-gate-maintenance-")), file = join(dir, "flag.json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const maintenance = createMaintenanceBarrier({ file, ownerUid: process.getuid() }), w = await world({ maintenance });
  const inputs = name === "run_noodle" ? { graph: WORKED_GRAPH, inputs: INPUTS } : INPUTS;
  const payment = (await call(w, name, inputs)).structuredContent.payment;
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(payment.amountYocto));
  await w.gate.confirmPayment(payment.paymentId, tx, PAYER);
  assert.equal(w.ledger.getQuote(payment.paymentId).status, "paid");
  const before = mock.runs();
  await writeFile(file, JSON.stringify({ v: 1, token: "f".repeat(32), operation: "backup", revision: null }), { mode: 0o600 });
  await assert.rejects(call(w, name, { ...inputs, _payment_id: payment.paymentId }), { code: "SERVICE_DRAINING", executionNotStarted: true });
  assert.equal(w.ledger.getQuote(payment.paymentId).status, "paid");
  assert.equal(w.ledger.refunds().length, 0); assert.equal(mock.runs(), before);
  await rm(file);
  const result = await call(w, name, { ...inputs, _payment_id: payment.paymentId });
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
  const count = mock.runs(); assert.ok(count > before);
  await call(w, name, { ...inputs, _payment_id: payment.paymentId });
  assert.equal(mock.runs(), count);
  maintenance.close(); await maintenance.waitForIdle();
});

/* ---------------- exact-1 (createNearGate saleTerms; tests only until the server flag) ---------------- */

const CREATOR = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
/** The worked example's image step alone: one fixed price, $0.009, which the stand-in reports exactly. */
const IMAGE_GRAPH = { v: 1, nodes: [WORKED_GRAPH.nodes[0], WORKED_GRAPH.nodes[2]],
  links: [{ id: "l1", from: { node: "n1", port: "text" }, to: { node: "n3", port: "prompt" } }] };

test("exact-1: a fixed-price graph at actual = E is charged exactly its price + 20%; the refund is the tag plus the grid remainder (NEAR and USDC)", async () => {
  for (const asset of ["near", "usdc"]) {
    const usdcToken = asset === "usdc" ? USDC_CONTRACTS.testnet : undefined;
    const rate = asset === "usdc" ? createNearRates({ nearUsd: "3.64", xnoUsd: "0.5" }) : undefined;
    const w = await world({ saleTerms: TERMS.EXACT, usdcToken, rate, baseUrl: `https://exact-fixed-${asset}.example` });
    const args = { graph: IMAGE_GRAPH, inputs: INPUTS, _pay_with: asset };
    const q = await call(w, "run_noodle", args);
    assert.ok(!q.isError, text(q));
    const sc = q.structuredContent, pay = sc.payment;
    const rec = w.ledger.getQuote(pay.paymentId);
    // The record: exact-1 terms, the cap as the deposit, E, the cap and floor in the asset, the compact lines.
    assert.equal(rec.terms, TERMS.EXACT);
    assert.deepEqual([rec.depositUsd, rec.estimatedCostUsd], ["0.0108", "0.009"]);
    assert.deepEqual(rec.items, [["n3", "9000000", 1]]);
    const cap = asset === "near" ? 2967032967032967032967n : 10_800n;
    const base = asset === "near" ? 2968n * 10n ** 18n : 10_800n;
    const tag = asset === "near" ? 137n * 10n ** 18n : 137n;
    // depositBaseYocto is the cap itself, not the cap on the grid: a binary that settles the record as
    // deposit-1 (any from before exact-1) caps its charge there, so even an overrun billed at the
    // estimate never charges more than the quote's maxChargeAtomic.
    assert.deepEqual([rec.capYocto, rec.floorYocto, rec.depositBaseYocto], [String(cap), String(cap), String(cap)]);
    assert.equal(rec.amountYocto, String(base + tag));
    const pair = { usdNano: rec.rate.usdNano, atomic: rec.rate.yocto }, grid = asset === "near" ? 10n ** 18n : 1n;
    const legacyCap = legacyCapAtomic({ paidAtomic: rec.amountYocto, baseAtomic: rec.depositBaseYocto, depositUsd: rec.depositUsd, pair, grid });
    assert.equal(legacyCap, cap);
    const asLegacy = settleLegacy({ paidAtomic: rec.amountYocto, capAtomic: legacyCap, estimatedCostUsd: rec.estimatedCostUsd,
      run: { costUsd: 1, costExact: true }, pair, minRefundAtomic: asset === "near" ? null : 1n });
    assert.equal(asLegacy.chargedAtomic, cap, "an overrun settled on deposit-1 terms is charged no more than the cap");
    // The words and the fields.
    const unit = asset === "near" ? "NEAR" : "USDC";
    const shown = asset === "near" ? ["0.003105", "0.002968", "0.000137"] : ["0.010937", "0.0108", "0.000137"];
    assert.match(text(q), new RegExp(`^PAYMENT REQUIRED \\(${asset === "near" ? "NEAR testnet" : "USDC on NEAR testnet"}\\)\\. Send exactly ${shown[0]} ${unit} to ${MERCHANT} in one transfer\\.`));
    // The NEAR figure is the charge rounded up to six decimals, so it is "about"; USDC shows the charge itself.
    assert.ok(text(q).includes(`This graph has fixed prices only: if it succeeds with every file collected you pay exactly $0.0108 (${asset === "near" ? "about " : ""}${shown[1]} ${unit}).`), text(q));
    const smallest = asset === "near" ? "yoctoNEAR" : "micro-USDC (0.000001 USDC)";
    // The fee rounds down, so a dollar figure is within one unit of its charge either way (stage S3 repair 2).
    assert.ok(text(q).includes(`Dollar amounts convert to ${unit} at the locked rate in whole ${smallest}: the model cost rounds up and the 20% fee rounds down, so a charge is less than one unit away from its dollar figure; the most in ${unit} shown here is rounded up and the least rounded down.`), text(q));
    assert.ok(text(q).includes(`The last ${shown[2]} ${unit} only identifies your payment and always comes back.`));
    // S4: a run that fails after some steps ran is charged their model cost, with no fee (failed_partial).
    assert.ok(text(q).includes("If the run fails after some steps ran, you pay only those steps' model cost, with no service fee, and you receive what they produced. A failed step costs you what the provider billed us for it; if it was paid for or accepted but no price was stated, our own estimate; otherwise nothing. If no step cost anything, everything comes back."), text(q));
    assert.ok(!text(q).includes("If the run fails, everything you sent comes back."));
    assert.equal(sc.price.onFailure, "model cost of the steps that ran, no fee");
    if (asset === "near") assert.match(text(q), /Rate locked at \$3\.64 per NEAR until \d\d:\d\d UTC\./);
    assert.equal(sc.terms, TERMS.EXACT);
    assert.deepEqual([sc.price.minUsd, sc.price.maxUsd, sc.price.estimatedCost.usd], ["0.0108", "0.0108", "0.009"]);
    assert.deepEqual(sc.price.serviceFee, { rate: "0.2", appliesTo: "actual model cost" });
    assert.deepEqual([sc.pricing.deposit.usd, sc.pricing.likelyCharge.usd, sc.pricing.likelyChargeUsd], ["0.0108", "0.0108", "0.0108"]);
    if (asset === "near") {
      assert.deepEqual([pay.likelyChargeNear, pay.tagNear, pay.maxChargeNear, pay.minChargeNear], ["0.002968", "0.000137", "0.002968", "0.002967"]);
    } else {
      assert.deepEqual([pay.tagUsdc, pay.maxChargeUsdc, pay.minChargeUsdc], ["0.000137", "0.0108", "0.0108"]);
    }
    // Pay and run.
    const amount = base + tag;
    const tx = usdcToken ? w.chain.ftTransfer(usdcToken, PAYER, MERCHANT, amount) : w.chain.transfer(PAYER, MERCHANT, amount);
    const paidArgs = { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
    const result = await call(w, "run_noodle", paidArgs);
    assert.equal(result.isError, undefined, text(result));
    const { charged, refund, outcome } = result.structuredContent.receipt;
    assert.equal(outcome, "succeeded");
    assert.equal(BigInt(charged.amountAtomic ?? charged.yocto), cap, "charged exactly the price + 20%");
    assert.equal(BigInt(refund.amountAtomic ?? refund.yocto), tag + (base - cap), "the tag and the grid remainder come back");
    const s = w.ledger.getQuote(pay.paymentId).settlement;
    assert.deepEqual([s.terms, s.billedAs, s.meteredUsd, s.capped], [TERMS.EXACT, "metered", "0.009", false]);
    assert.deepEqual(s.nodes, [["n3", "9000000", "r"]]);
    assert.deepEqual((await call(w, "run_noodle", paidArgs)).structuredContent, result.structuredContent, "the outcome replays");
  }
});

test("exact-1: a deposit-1 quote created before the switch still settles on deposit-1 terms; new quotes are exact-1", async () => {
  const w = await world({ baseUrl: "https://exact-switch.example" });
  const { p, tx } = await quoteAndPay(w, "idea-poster", INPUTS);
  assert.equal(BigInt(p.amountYocto), DEPOSIT);
  assert.equal(w.ledger.getQuote(p.paymentId).terms, undefined, "a deposit-1 record names no terms");
  w.setSaleTerms(TERMS.EXACT);
  const restarted = await w.restart();
  const result = await call(restarted, "idea-poster", { ...INPUTS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  const { charged, refund, outcome } = result.structuredContent.receipt;
  assert.equal(outcome, "succeeded");
  assert.deepEqual([BigInt(charged.yocto), BigInt(refund.yocto)], [CHARGED, REFUND], "the worked example's deposit-1 settlement");
  const s = restarted.ledger.getQuote(p.paymentId).settlement;
  assert.equal(s.terms, undefined);
  assert.notEqual(s.billedAs, "metered");
  const next = await call(restarted, "idea-poster", INPUTS);
  assert.equal(next.structuredContent.terms, TERMS.EXACT);
  assert.equal(restarted.ledger.getQuote(next.structuredContent.payment.paymentId).terms, TERMS.EXACT);
});

test("exact-1: the wallet budget with a creator covers E, and the creator is paid the fee collected", async () => {
  const rate = createNearRates({ nearUsd: "3.64", xnoUsd: "0.5", xnoRequired: true });
  const budgets = [], payouts = [];
  const w = await world({ saleTerms: TERMS.EXACT, rate, baseUrl: "https://exact-creator.example",
    fundRun: (budget, execute) => { budgets.push(budget); return execute(); },
    authorPayouts: { enqueue: (payout) => payouts.push(payout), tick: async () => {} } });
  const { p, pay } = await quoteAndPay(w, "run_noodle", { graph: { ...WORKED_GRAPH, x402: { author: CREATOR } }, inputs: INPUTS });
  const result = await pay();
  assert.equal(result.structuredContent.receipt.outcome, "succeeded", text(result));
  const q = w.ledger.getQuote(p.paymentId);
  assert.equal(budgets.length, 1);
  assert.ok(parseUsdNano(budgets[0].maxUsd) >= parseUsdNano(q.estimatedCostUsd), `budget ${budgets[0].maxUsd} covers E ${q.estimatedCostUsd}`);
  const { maxUsd } = nearRunFundingBudget(q, { providerUsesWallet: true });
  assert.equal(maxUsd, budgets[0].maxUsd);
  // The stand-in reports $0.00041 + $0.009: the run is charged that + 20%, and the creator gets the 20%.
  assert.equal(q.settlement.meteredUsd, "0.00941");
  assert.equal(BigInt(q.settlement.feeYocto), BigInt(q.settlement.costYocto) / 5n);
  assert.equal(payouts.length, 1);
  assert.ok(BigInt(payouts[0].amountRaw) > 0n);
});

test("exact-1, api_key: the spend meter stops new calls once the reported cost reaches the cap; the second call is never sent", async () => {
  const graph = { v: 1, nodes: [
    WORKED_GRAPH.nodes[0],
    { id: "n2", type: "llm", fields: { model: "z-ai/glm-5.3-flash", system: "One word.", maxTokens: 1 } },
    { id: "n4", type: "llm", fields: { model: "z-ai/glm-5.3-flash", system: "One word.", maxTokens: 1 } },
  ], links: [
    { id: "l1", from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } },
    { id: "l2", from: { node: "n2", port: "text" }, to: { node: "n4", port: "prompt" } },
  ] };
  const w = await world({ saleTerms: TERMS.EXACT, modelPayment: "api_key", baseUrl: "https://exact-meter.example" });
  const q = await call(w, "run_noodle", { graph, inputs: INPUTS });
  assert.ok(!q.isError, text(q));
  // The premise: the stand-in's first reported cost ($0.00041) is already past this quote's cap.
  assert.ok(parseUsdNano(q.structuredContent.price.maxUsd) <= 410_000n, q.structuredContent.price.maxUsd);
  const pay = q.structuredContent.payment;
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(pay.amountYocto));
  const before = mock.runs();
  const result = await call(w, "run_noodle", { graph, inputs: INPUTS, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  assert.equal(mock.runs(), before + 1, "the call after the limit was not sent");
  const { outcome, refund, charged } = result.structuredContent.receipt;
  // S4 settles it failed_partial: the first step's reported model cost, capped at the most this
  // quote allows, with no fee; its output is delivered; the reply says the quote's limit stopped it.
  assert.equal(outcome, "failed_partial", text(result));
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.deepEqual([rec.status, rec.settlement.kind, rec.settlement.feeYocto, rec.settlement.capped], ["failed", "failed_partial", "0", true]);
  assert.equal(BigInt(charged.yocto), BigInt(rec.capYocto), "charged at most the cap");
  assert.equal(BigInt(refund.yocto), BigInt(pay.amountYocto) - BigInt(rec.capYocto));
  assert.deepEqual(rec.settlement.limitHit, { nodeId: "n4" });
  assert.deepEqual(rec.settlement.nodes, [["n2", "410000", "r"], ["n4", "0", "s", "SPEND_LIMIT_REACHED"]]);
  assert.match(text(result), new RegExp(`^We stopped this run before step n4 \\(llm\\) because its model costs reached this quote's limit of \\$${rec.depositUsd.replace(".", "\\.")}\\. Our estimate was too low; that is on us\\.`));
  // Both steps are unnamed LLMs, so the output names its step.
  assert.ok(text(result).includes(`partial: LLM (step n2): ${mock.REPLY}`), "the finished step's output is delivered");
});

test("exact-1: PRICE_ROSE refunds in full before any model work", async () => {
  const baseUrl = "https://exact-rose.example";
  const w = await world({ saleTerms: TERMS.EXACT, baseUrl });
  const args = { graph: WORKED_GRAPH, inputs: INPUTS };
  const { p, pay } = await quoteAndPay(w, "run_noodle", args);
  const costlyImage = { ...WORKED_CATALOGS.image[0], pricing: { per_image: { "1024x1024": 0.08 }, currency: "USD" } };
  await fetchCatalogs(["image"], { baseUrl, fetch: nanoGptMock({ catalogs: { ...WORKED_CATALOGS, image: [costlyImage] } }).fetch, maxAgeMs: 0 });
  const before = mock.runs();
  const result = await pay();
  assert.equal(mock.runs(), before, "no model ran");
  const { outcome, refund, charged } = result.structuredContent.receipt;
  assert.equal(outcome, "run_failed");
  assert.deepEqual([charged.yocto, refund.yocto, refund.status], ["0", p.amountYocto, "sent"]);
  assert.match(text(result), /Prices rose since your quote, so nothing ran and everything you sent is being returned\. Ask for a new quote\./);
  assert.equal(w.ledger.getQuote(p.paymentId).notStarted, true);
});

test("exact-1 runs Text for free and refuses comments alone, a cap above the limit and a caller's static timeoutMs", async () => {
  const w = await world({ saleTerms: TERMS.EXACT, baseUrl: "https://exact-refusals.example", limits: { maxDepositUsd: 0.01 } });
  const tooDear = await call(w, "run_noodle", { graph: IMAGE_GRAPH, inputs: INPUTS });
  assert.equal(tooDear.isError, true);
  assert.match(text(tooDear), /\$0\.0108 with the 20% service fee, is above this server's limit of \$0\.01/);
  const free = await call(w, "run_noodle", { graph: { v: 1, nodes: [WORKED_GRAPH.nodes[0]], links: [] }, inputs: INPUTS });
  assert.ok(!free.isError, text(free));
  assert.equal(free.structuredContent.free, true);
  assert.equal(free.structuredContent.payment, undefined);
  assert.deepEqual(free.content[0], { type: "text", text: INPUTS.Idea });
  const note = { id: "note", type: "comment", fields: { text: "No output" } };
  const empty = await call(w, "run_noodle", { graph: { v: 1, nodes: [note], links: [] } });
  assert.equal(empty.isError, true);
  assert.equal(empty.structuredContent.refusals[0].code, "NOTHING_TO_SELL");
  assert.match(text(empty), /nothing to pay for/);
  assert.equal(w.ledger.quotes().length, 0);
  const timed = structuredClone(IMAGE_GRAPH);
  timed.nodes[1].fields.timeoutMs = 20000;
  assert.match(text(await call(w, "run_noodle", { graph: timed, inputs: INPUTS })), /fields\.timeoutMs sets a deadline of its own/);
  // The same graph on the deposit-1 default is quoted as before.
  const legacy = await world({ baseUrl: "https://exact-refusals-legacy.example" });
  assert.ok(!(await call(legacy, "run_noodle", { graph: timed, inputs: INPUTS })).isError);
});

test("exact-1 price_noodle: the two numbers first, and the deposit fields as the most you can be charged", async () => {
  const w = await world({ saleTerms: TERMS.EXACT, baseUrl: "https://exact-price.example" });
  const r = await call(w, "price_noodle", { graph: IMAGE_GRAPH, inputs: INPUTS });
  assert.ok(!r.isError, text(r));
  const sc = r.structuredContent;
  assert.match(r.content[0].text, /^This server sells on exact terms: .* never more than \$0\.0108 \(about 0\.002968 NEAR before the quote's tag\): the most these models can cost for this graph, \$0\.009, plus 20%\./);
  assert.deepEqual([sc.terms, sc.price.minUsd, sc.price.maxUsd, sc.pricing.deposit.usd, sc.pricing.likelyCharge.usd], [TERMS.EXACT, "0.0108", "0.0108", "0.0108", "0.0108"]);
  // operational-check previewDeposit: the base is the USD deposit at the rate, stepped up.
  assert.equal(parseNearToYocto(sc.near.depositNear), ((parseNearToYocto("0.0108") * 10n ** 9n / 3_640_000_000n + 10n ** 18n - 1n) / 10n ** 18n) * 10n ** 18n + 0n * GAS_YOCTO);
  assert.deepEqual([sc.near.depositNear, sc.near.likelyChargeNear], ["0.002968", "0.002968"]);
  // None of the deposit-1 money sentences: they describe other terms.
  const words = text(r);
  for (const deposit1 of [/You will send a deposit/, /holds twice the likely charge/, /headroom/, /Likely charge:/, /Refund: the deposit/, /do not apply here/, /You will most likely pay/]) {
    assert.doesNotMatch(words, deposit1);
  }
  assert.match(words, /\nPriced steps \(the most each can cost; fixed prices\):\n- .*: \$0\.009 — /);
  assert.match(words, /\nTotal: \$0\.009; with the 20% service fee, at most \$0\.0108\.\nRate: 1 NEAR = \$3\.64 /);
  assert.equal(sc.pricing.summary, r.content[0].text.split("\n")[0]);
  assert.match(sc.pricing.summary, /^This server sells on exact terms: .* This graph has fixed prices only: if it succeeds with every file collected you pay exactly \$0\.0108\.$/);
  assert.deepEqual([sc.pricing.deposit.headroom, sc.pricing.deposit.why, sc.pricing.refund.likelyUsd],
    ["1", "the most you can be charged: the most these models can cost, plus 20%", "0"]);
  // The paid intake and the cap limit, as the quote applies them.
  const timed = structuredClone(IMAGE_GRAPH);
  timed.nodes[1].fields.onError = "skip";
  const refused = await call(w, "price_noodle", { graph: timed, inputs: INPUTS });
  assert.equal(refused.structuredContent.pricing.safety.ok, false);
  assert.ok(refused.structuredContent.pricing.safety.refusals.some((x) => /fields\.onError/.test(x.message)));
  // The deposit-1 default answers as before (no exact fields).
  const legacy = await world({ baseUrl: "https://exact-price-legacy.example" });
  const l = await call(legacy, "price_noodle", { graph: IMAGE_GRAPH, inputs: INPUTS });
  assert.equal(l.structuredContent.terms, undefined);
  assert.equal(l.structuredContent.price, undefined);
});

test("exact-1 with a swap margin: the quote names the rate its NEAR amounts use, and they reconcile with it", async () => {
  const rate = createNearRates({ nearUsd: "3.64", spreadBps: 500 });
  const w = await world({ saleTerms: TERMS.EXACT, rate, baseUrl: "https://exact-margin.example" });
  const q = await call(w, "run_noodle", { graph: IMAGE_GRAPH, inputs: INPUTS });
  assert.ok(!q.isError, text(q));
  assert.match(text(q), /\nRate locked at \$3\.64 per NEAR until \d\d:\d\d UTC; swap margin 5%: NEAR amounts use 1 NEAR = \$3\.466666667\.\n/);
  // $0.0108 at the margin's rate, rounded up to the grid shown: 0.0108 / 3.466666667 = 0.0031153...
  const pay = q.structuredContent.payment;
  assert.equal(pay.maxChargeNear, "0.003116");
  assert.ok(text(q).includes("if it succeeds with every file collected you pay exactly $0.0108 (about 0.003116 NEAR)."), text(q));
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(BigInt(rec.capYocto), (10_800_000n * BigInt(rec.rate.yocto) + 3_640_000_000n - 1n) / 3_640_000_000n);
  assert.equal(rec.rate.yocto, String(10n ** 24n * 10500n / 10000n));
  // Without a margin the line says only the rate.
  const plain = await world({ saleTerms: TERMS.EXACT, baseUrl: "https://exact-margin-none.example" });
  assert.doesNotMatch(text(await call(plain, "run_noodle", { graph: IMAGE_GRAPH, inputs: INPUTS })), /swap margin/);
});

test("exact-1: an odd record never stops the server; resume and sweep pass it, and a paid call on one comes back in full without running", async () => {
  const w = await world({ saleTerms: TERMS.EXACT, baseUrl: "https://exact-odd.example" });
  const odd = [];
  for (const idea of ["one", "two", "three", "four"]) {
    const q = await call(w, "run_noodle", { graph: IMAGE_GRAPH, inputs: { Idea: idea } });
    assert.ok(!q.isError, text(q));
    odd.push(q.structuredContent.payment);
  }
  // The last one is paid on the chain before its record is damaged.
  const paid = odd[3], args = { graph: IMAGE_GRAPH, inputs: { Idea: "four" } };
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(paid.amountYocto));
  const state = JSON.parse(await readFile(w.file, "utf8"));
  delete state.quotes[odd[0].paymentId].estimatedCostUsd;
  delete state.quotes[odd[1].paymentId].depositUsd;
  delete state.quotes[odd[2].paymentId].capYocto;
  delete state.quotes[odd[2].paymentId].rate;
  for (const k of ["items", "depositUsd", "estimatedCostUsd", "capYocto"]) delete state.quotes[paid.paymentId][k];
  await writeFile(w.file, JSON.stringify(state));
  const restarted = await w.restart();
  await restarted.gate.sweep();
  const runs = mock.runs();
  const result = await call(restarted, "run_noodle", { ...args, _payment_id: paid.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  assert.equal(mock.runs(), runs, "nothing ran");
  assert.match(text(result), /The run did not start, so no model work was done\. The full deposit is being returned\./);
  assert.match(text(result), /This quote's stored terms could not be read, so it was not run\./);
  const { outcome, refund, charged } = result.structuredContent.receipt;
  assert.deepEqual([outcome, charged.yocto, refund.yocto, refund.status], ["run_failed", "0", paid.amountYocto, "sent"]);
  assert.equal(restarted.ledger.getQuote(paid.paymentId).notStarted, true);
  // A second restart and sweep pass the other odd records too.
  await (await w.restart()).gate.sweep();
});

test("exact-1 settled by a binary from before exact-1 (deposit-1 shape): the replay names its model cost, never undefined", async () => {
  // A rollback binary keeps the record's terms but writes its own settlement: no meteredUsd, no nodes.
  for (const asset of ["near", "usdc"]) {
    const usdcToken = asset === "usdc" ? USDC_CONTRACTS.testnet : undefined;
    const rate = asset === "usdc" ? createNearRates({ nearUsd: "3.64", xnoUsd: "0.5" }) : undefined;
    const w = await world({ saleTerms: TERMS.EXACT, usdcToken, rate, baseUrl: `https://exact-rolled-back-${asset}.example` });
    const args = { graph: WORKED_GRAPH, inputs: INPUTS, _pay_with: asset };
    const q = await call(w, "run_noodle", args);
    assert.ok(!q.isError, text(q));
    const pay = q.structuredContent.payment;
    const amount = BigInt(pay.amountAtomic ?? pay.amountYocto);
    const tx = usdcToken ? w.chain.ftTransfer(usdcToken, PAYER, MERCHANT, amount) : w.chain.transfer(PAYER, MERCHANT, amount);
    const paidArgs = { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
    assert.equal((await call(w, "run_noodle", paidArgs)).structuredContent.receipt.outcome, "succeeded");
    // The settlement the pre-S3 binary writes for this record: settleLegacy at its depositBaseYocto.
    const state = JSON.parse(await readFile(w.file, "utf8"));
    const rec = state.quotes[pay.paymentId];
    assert.equal(rec.terms, TERMS.EXACT);
    const pair = { usdNano: rec.rate.usdNano, atomic: rec.rate.yocto }, grid = asset === "near" ? 10n ** 18n : 1n;
    const capAtomic = legacyCapAtomic({ paidAtomic: rec.paidYocto, baseAtomic: rec.depositBaseYocto, depositUsd: rec.depositUsd, pair, grid });
    const s = settleLegacy({ paidAtomic: rec.paidYocto, capAtomic, estimatedCostUsd: rec.estimatedCostUsd, run: { costUsd: 0.00941, costExact: true }, pair,
      minRefundAtomic: asset === "near" ? null : 1n });
    rec.settlement = { costUsd: s.costUsd, exact: s.exact, modelPayment: rec.settlement.modelPayment, billedAs: s.billedAs, reportedUsd: s.reportedUsd,
      costYocto: String(s.costAtomic), feeYocto: String(s.feeAtomic), chargedYocto: String(s.chargedAtomic), refundYocto: String(s.refundAtomic),
      foldedYocto: String(s.foldedAtomic) };
    await writeFile(w.file, JSON.stringify(state));
    const replayed = await call(await w.restart(), "run_noodle", paidArgs);
    const t = text(replayed);
    assert.doesNotMatch(t, /undefined|NaN/);
    assert.match(t, /model cost \$0\.00941 \+ 20% service fee/);
    assert.equal(replayed.structuredContent.receipt.actualCost.exact, true);
  }
});

test("exact-1: a paid record whose stored rate is gone comes back in full with a receipt, not a TypeError", async () => {
  const w = await world({ saleTerms: TERMS.EXACT, baseUrl: "https://exact-norate.example" });
  const args = { graph: IMAGE_GRAPH, inputs: { Idea: "odd" } };
  const q = await call(w, "run_noodle", args);
  assert.ok(!q.isError, text(q));
  const pay = q.structuredContent.payment;
  const state = JSON.parse(await readFile(w.file, "utf8"));
  const { capYocto, rate, ...kept } = state.quotes[pay.paymentId];
  assert.ok(capYocto && rate, "the record had both");
  state.quotes[pay.paymentId] = kept;
  await writeFile(w.file, JSON.stringify(state));
  const restarted = await w.restart();
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(pay.amountYocto));
  const paidArgs = { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
  const runs = mock.runs();
  const result = await call(restarted, "run_noodle", paidArgs);
  assert.equal(mock.runs(), runs, "nothing ran");
  const t = text(result);
  assert.match(t, /This quote's stored terms could not be read, so it was not run\./);
  assert.match(t, /This quote's stored rate could not be read, so this receipt has no dollar figures\./);
  assert.doesNotMatch(t, /undefined|NaN|\$null/);
  const receipt = result.structuredContent.receipt;
  assert.deepEqual([receipt.outcome, receipt.charged.yocto, receipt.refund.yocto, receipt.refund.status, receipt.rate],
    ["run_failed", "0", pay.amountYocto, "sent", null]);
  assert.equal(receipt.refund.usd, null, "no dollar figure without a rate");
  assert.equal(text(await call(restarted, "run_noodle", paidArgs)), t, "the receipt replays");
});

test("exact-1: a step the provider priced nowhere is charged its line, and the receipt says so (NEAR and USDC)", async () => {
  const graph = structuredClone(WORKED_GRAPH);
  graph.nodes[1].name = "Prompt writer";
  graph.nodes[1].fields.system = `NOCOST ${graph.nodes[1].fields.system}`;
  for (const asset of ["near", "usdc"]) {
    const usdcToken = asset === "usdc" ? USDC_CONTRACTS.testnet : undefined;
    const rate = asset === "usdc" ? createNearRates({ nearUsd: "3.64", xnoUsd: "0.5" }) : undefined;
    const w = await world({ saleTerms: TERMS.EXACT, usdcToken, rate, baseUrl: `https://exact-bound-${asset}.example` });
    const args = { graph, inputs: INPUTS, _pay_with: asset };
    const q = await call(w, "run_noodle", args);
    assert.ok(!q.isError, text(q));
    const pay = q.structuredContent.payment;
    const amount = BigInt(pay.amountAtomic ?? pay.amountYocto);
    const tx = usdcToken ? w.chain.ftTransfer(usdcToken, PAYER, MERCHANT, amount) : w.chain.transfer(PAYER, MERCHANT, amount);
    const paidArgs = { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
    const result = await call(w, "run_noodle", paidArgs);
    assert.equal(result.isError, undefined, text(result));
    const s = w.ledger.getQuote(pay.paymentId).settlement;
    assert.equal(s.nodes.length, 2);
    assert.deepEqual(s.nodes.map((n) => [n[0], n[2]]), [["n2", "b"], ["n3", "r"]]);
    assert.equal(s.exact, false, "a step charged its line is not the provider's figure");
    const lineUsd = usdOfNano(BigInt(s.nodes[0][1]));
    const { actualCost } = result.structuredContent.receipt;
    assert.equal(actualCost.exact, false);
    assert.equal(actualCost.bound.length, 1);
    assert.deepEqual(actualCost.bound[0], { nodeId: "n2", name: "Prompt writer", usd: lineUsd });
    const t = text(result);
    assert.doesNotMatch(t, /Actual model cost/);
    assert.ok(t.includes(`The provider reported no price for "Prompt writer" (step n2), so it is charged at our own estimate, the most it can cost, $${lineUsd}.`), t);
    // The model payment is what the provider reported, a lower bound: one step reported nothing.
    assert.match(t, /Leg 2, model payment to NanoGPT: at least \$0\.009 \([^)]*; a lower bound, as some calls reported no price\)\./);
    const leg = result.structuredContent.receipt.legs.find((l) => l.leg === "model payment");
    assert.deepEqual([leg.usd, leg.lowerBound], ["0.009", true]);
    assert.equal(text(await call(w, "run_noodle", paidArgs)), t, "the receipt replays");
  }
});

test("exact-1 quote words: the least and the fixed price in dollars are what is charged, never more (USDC)", async () => {
  // E = F = $0.000001 (one micro-USDC): 1.2 x E is $0.0000012, but the fee rounds down to whole micro-USDC.
  const micro = { ...WORKED_CATALOGS.image[0], pricing: { per_image: { "1024x1024": 0.000001 }, currency: "USD" } };
  const baseUrl = "https://exact-micro.example";
  const catalogFetch = nanoGptMock({ catalogs: { ...WORKED_CATALOGS, image: [micro] } }).fetch;
  await fetchCatalogs(["image"], { baseUrl, fetch: catalogFetch, maxAgeMs: 0 });
  const w = await world({ saleTerms: TERMS.EXACT, usdcToken: USDC_CONTRACTS.testnet, rate: createNearRates({ nearUsd: "3.64", xnoUsd: "0.5" }), baseUrl, catalogFetch });
  const q = await call(w, "run_noodle", { graph: IMAGE_GRAPH, inputs: INPUTS, _pay_with: "usdc" });
  assert.ok(!q.isError, text(q));
  assert.equal(q.structuredContent.payment.maxChargeUsdc, "0.000001");
  assert.ok(text(q).includes("This graph has fixed prices only: if it succeeds with every file collected you pay exactly $0.000001 (0.000001 USDC)."), text(q));
  assert.equal(q.structuredContent.price.minUsd, "0.000001");
  assert.ok(text(q).includes("the model cost rounds up and the 20% fee rounds down, so a charge is less than one unit away from its dollar figure"), text(q));
  const p = await call(w, "price_noodle", { graph: IMAGE_GRAPH, inputs: INPUTS, _pay_with: "usdc" });
  assert.ok(!p.isError, text(p));
  assert.match(p.structuredContent.pricing.summary, /if it succeeds with every file collected you pay exactly \$0\.000001\.$/);
  assert.equal(p.structuredContent.price.minUsd, "0.000001");
});
