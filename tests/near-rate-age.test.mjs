/**
 * How old a last verified NEAR/USD (or required XNO/USD) observation a NEW
 * quote may lock during a price-feed outage (audit 2026-12-14: quote-4).
 *
 * The last verified observation keeps checkout going through a short outage,
 * also across a restart, but only up to lastKnownMaxAgeMs (30 minutes by
 * default, --near-rate-max-age-min). Past that, quoting stops (RATE_UNAVAILABLE)
 * until a fresh rate arrives. Quotes already issued keep their locked rate and
 * still settle. The limit is for new quotes only: the Market's readers of
 * currentUsdc() keep the last verified XNO/USD as before. Offline: every feed
 * is a local function.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNearRates } from "../src/near/rates.mjs";
import { loadTools } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createMarketCreatorPayments } from "../src/market/creators.mjs";
import { createNearRpc, openNearLedger, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { createFakeChain, throwawayNearKey, WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const NOW = 1_796_196_880_000;
const MIN = 60_000;

/** Every live feed down; the saved last verified prices are given per asset. */
function outage(saved = {}, { coingecko } = {}) {
  return {
    coingecko: coingecko ?? (async () => { throw new Error("feed down"); }),
    kraken: async () => null, additionalNear: async () => null, additionalXno: async () => null,
    lastKnown: { get: (asset) => saved[asset] ?? null, remember() {} },
  };
}
const nearAt = (observedAt, usd = "6.00") => ({ usd, usdNano: BigInt(Math.round(Number(usd) * 1e9)), source: "coingecko", observedAt });
const fail = async () => { throw new Error("offline"); };

test("during an outage a new quote may lock the last verified NEAR/USD only up to the maximum age (30 minutes by default)", async () => {
  for (const [age, usable] of [[10 * MIN, true], [29 * MIN, true], [31 * MIN, false], [10 * 86_400_000, false]]) {
    const r = createNearRates({ refreshMs: 0, probeInvoiceRate: false, fetch: fail, now: () => NOW,
      marketRates: outage({ near: nearAt(NOW - age) }) });
    if (usable) {
      const rate = await r.current();
      assert.equal(rate.nearUsd, "6.00");
      assert.equal(rate.at, new Date(NOW - age).toISOString(), "the original observation time is kept");
      const view = await r.view();
      assert.equal(view.sources.nearUsd.usingLastKnown, true);
      assert.equal(view.quoting, true);
    } else {
      await assert.rejects(r.current(), (e) => e.code === "RATE_UNAVAILABLE" && e.data.pair === "NEAR/USD", `${age / MIN} min`);
      const view = await r.view();
      assert.equal(view.sources.nearUsd.lastValue, "6.00", "the old price is still shown, as unusable");
      assert.equal(view.quoting, false);
      assert.equal(view.sources.nearUsd.usable, false);
      assert.equal(view.nearUsd, null);
    }
  }
  const r = createNearRates({ refreshMs: 0, probeInvoiceRate: false, fetch: fail, now: () => NOW, marketRates: outage() });
  assert.equal((await r.view()).refresh.lastKnownMaxAgeSeconds, 1800, "GET /rates says how old a price may be");
});

test("the maximum age is configurable, and a required XNO/USD observation is held to it as well", async () => {
  const tenDays = 10 * 86_400_000;
  const longer = createNearRates({ refreshMs: 0, probeInvoiceRate: false, fetch: fail, now: () => NOW,
    lastKnownMaxAgeMs: 11 * 86_400_000, marketRates: outage({ near: nearAt(NOW - tenDays) }) });
  assert.equal((await longer.current()).nearUsd, "6.00", "an operator may accept an older last verified price");
  const shorter = createNearRates({ refreshMs: 0, probeInvoiceRate: false, fetch: fail, now: () => NOW,
    lastKnownMaxAgeMs: 5 * MIN, marketRates: outage({ near: nearAt(NOW - 6 * MIN) }) });
  await assert.rejects(shorter.current(), (e) => e.code === "RATE_UNAVAILABLE");
  assert.throws(() => createNearRates({ refreshMs: 0, lastKnownMaxAgeMs: 0 }), /lastKnownMaxAgeMs/);
  // A live price may already be five minutes old when verified; a shorter limit could not be kept.
  assert.throws(() => createNearRates({ refreshMs: 0, lastKnownMaxAgeMs: 4 * MIN }), /no shorter than maxStaleMs/);

  const xnoAt = (observedAt) => ({ usd: "0.8", usdNano: 800_000_000n, source: "coingecko", observedAt });
  for (const [age, ok] of [[20 * MIN, true], [40 * MIN, false]]) {
    const wallet = createNearRates({ nearUsd: "3.64", xnoRequired: true, refreshMs: 0, probeInvoiceRate: false, fetch: fail, now: () => NOW,
      marketRates: outage({ xno: xnoAt(NOW - age) }) });
    if (ok) {
      assert.equal((await wallet.current()).xnoUsd, "0.8");
      assert.equal((await wallet.currentUsdc({ forQuote: true })).xnoUsd, "0.8");
    } else {
      await assert.rejects(wallet.current(), (e) => e.code === "RATE_UNAVAILABLE" && e.data.pair === "XNO/USD");
      await assert.rejects(wallet.currentUsdc({ forQuote: true }), (e) => e.code === "RATE_UNAVAILABLE" && e.data.pair === "XNO/USD");
    }
    // The Market's creator payouts and run funding are not quotes: unchanged.
    assert.equal((await wallet.currentUsdc()).xnoUsd, "0.8");
  }
});

test("on an API-key server XNO/USD stays informational past the maximum age: quotes, creator payouts and GET /rates keep the last verified price", async () => {
  // Only NEAR/USD sets what the caller pays there. Holding XNO/USD to the limit
  // refused every authored workflow and failed the operational checks during an
  // XNO feed outage, although the Market keeps using the same price.
  const xnoAt = (observedAt) => ({ usd: "0.8", usdNano: 800_000_000n, source: "coingecko", observedAt });
  const author = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
  for (const age of [31 * MIN, 10 * 86_400_000]) {
    const rates = createNearRates({ nearUsd: "3.64", refreshMs: 0, probeInvoiceRate: false, fetch: fail, now: () => NOW,
      marketRates: outage({ xno: xnoAt(NOW - age) }) });
    assert.equal((await rates.current()).xnoUsd, "0.8");
    assert.equal((await rates.currentUsdc({ forQuote: true })).xnoUsd, "0.8");
    const view = await rates.view();
    assert.equal(view.xnoUsd, "0.8");
    assert.deepEqual([view.sources.xnoUsd.usable, view.sources.xnoUsd.usingLastKnown, view.quoting], [true, true, true]);

    const key = await throwawayNearKey();
    const out = await mkdtemp(join(tmpdir(), "near-rate-age-author-"));
    const chain = createFakeChain();
    chain.addAccount("merchant.testnet", parseNearToYocto("10"), key.publicKey);
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
    const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: "merchant.testnet" });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: "merchant.testnet", ledger, schedule: () => null });
    const mock = nanoGptMock();
    const realFetch = globalThis.fetch;
    globalThis.fetch = mock.fetch;
    try {
      const registry = await loadTools({ dirs: [], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
      const gate = createNearGate({ merchantId: "merchant.testnet", network: "testnet", rpc, ledger, refunder, rate: rates, fetch: mock.fetch,
        modelPayment: "api_key", authorPayouts: { enqueue() {}, tick: async () => {} } });
      const r = await gate.wrapRegistry(registry).callTool({ name: "run_noodle",
        arguments: { graph: { ...WORKED_GRAPH, x402: { author } }, inputs: { Idea: "a lighthouse at dawn" } } });
      assert.ok(!r.isError, r.content[0].text);
      assert.equal(ledger.quotes()[0].rate.xnoUsd, "0.8", "the creator payout locks the last verified XNO/USD, as before");
    } finally {
      globalThis.fetch = realFetch;
    }
  }
  // Where XNO/USD is required the quote waits for a fresh one; /rates still shows the
  // price the Market keeps using, and says quoting stopped.
  const wallet = createNearRates({ nearUsd: "3.64", xnoRequired: true, refreshMs: 0, probeInvoiceRate: false, fetch: fail, now: () => NOW,
    marketRates: outage({ xno: xnoAt(NOW - 31 * MIN) }) });
  await wallet.start();
  await assert.rejects(wallet.current(), (e) => e.code === "RATE_UNAVAILABLE" && e.data.pair === "XNO/USD");
  const view = await wallet.view();
  assert.deepEqual([view.xnoUsd, view.sources.xnoUsd.usable, view.sources.xnoUsd.usingLastKnown, view.quoting], ["0.8", true, true, false]);
});

test("USDC quotes ask for the quote rate; the Market's creator payouts keep the last verified XNO/USD", async () => {
  const xnoAt = (observedAt) => ({ usd: "0.8", usdNano: 800_000_000n, source: "coingecko", observedAt });
  const rates = createNearRates({ nearUsd: "3.64", xnoRequired: true, refreshMs: 0, probeInvoiceRate: false, fetch: fail, now: () => NOW,
    marketRates: outage({ xno: xnoAt(NOW - 40 * MIN) }) });
  const creators = createMarketCreatorPayments({ rates, payouts: { records: () => [] } });
  const terms = await creators.prepare({ author: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet" });
  assert.equal(terms.xnoUsd, "0.8", "a creator workflow still prepares, as before this limit");

  const calls = [];
  const rate = { current: async () => { throw new Error("NEAR/USD is not used for a USDC quote"); },
    currentUsdc: async (o) => { calls.push(o); return rates.currentUsdc(o); } };
  const key = await throwawayNearKey();
  const out = await mkdtemp(join(tmpdir(), "near-rate-age-usdc-"));
  const chain = createFakeChain();
  chain.addAccount("merchant.testnet", parseNearToYocto("10"), key.publicKey);
  chain.addFt("usdc.fakes.testnet", { "merchant.testnet": 0n });
  const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
  const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: "merchant.testnet" });
  const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: "merchant.testnet", ledger, schedule: () => null, usdcToken: "usdc.fakes.testnet" });
  const mock = nanoGptMock();
  const registry = await loadTools({ dirs: [], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
  const realFetch = globalThis.fetch;
  globalThis.fetch = mock.fetch;
  try {
    const gate = createNearGate({ merchantId: "merchant.testnet", network: "testnet", rpc, ledger, refunder, rate, fetch: mock.fetch,
      usdcEnabled: true, usdcToken: "usdc.fakes.testnet" });
    const r = await gate.wrapRegistry(registry).callTool({ name: "run_noodle",
      arguments: { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" }, _pay_with: "usdc" } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /Cannot quote in USDC right now: the operator's funding rate is unavailable/);
    assert.deepEqual(calls, [{ forQuote: true }]);
    assert.equal(ledger.quotes().length, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("past the maximum age a quote does not refetch the feeds on every call; quoting resumes at the next refresh after they recover", async () => {
  // An outage is often a rate limit: refetching on every refused quote would prolong it.
  let t = NOW, up = false, fetches = 0;
  const coingecko = async () => {
    fetches++;
    if (!up) throw new Error("429");
    return { near: { usd: "3.64", usdNano: 3_640_000_000n, source: "coingecko", observedAt: t }, nano: null };
  };
  const r = createNearRates({ xnoUsd: "0.95", refreshMs: 0, probeInvoiceRate: false, fetch: fail, now: () => t,
    marketRates: outage({ near: nearAt(NOW - 29 * MIN) }, { coingecko }) });
  assert.equal((await r.current()).nearUsd, "6.00");
  await r.refresh();
  t += 2 * MIN; // now 31 minutes old
  await assert.rejects(r.current(), (e) => e.code === "RATE_UNAVAILABLE");
  const after = fetches;
  for (let i = 0; i < 5; i++) {
    t += 5_000;
    await assert.rejects(r.current(), (e) => e.code === "RATE_UNAVAILABLE");
  }
  assert.equal(fetches, after, "refused quotes inside the refresh interval fetch nothing");
  up = true;
  t += 35_000; // 60 s after the last refresh
  assert.equal((await r.current()).nearUsd, "3.64");
});

test("after a restart a saved rate older than the maximum age is not quoted while the first refresh is still running", async () => {
  const coingecko = async () => {
    await new Promise((r) => setTimeout(r, 50));
    return { near: { usd: "3.64", usdNano: 3_640_000_000n, source: "coingecko", observedAt: Date.now() }, nano: null };
  };
  const r = createNearRates({ refreshMs: 0, probeInvoiceRate: false, fetch: fail,
    marketRates: outage({ near: nearAt(Date.now() - 10 * 86_400_000) }, { coingecko }) });
  await r.start(); // what the bin awaits before serving
  assert.equal((await r.current()).nearUsd, "3.64");

  // A saved rate past the five-minute freshness window but inside the maximum
  // age is served at once, as before.
  let fetched = false;
  const recent = createNearRates({ refreshMs: 0, probeInvoiceRate: false, fetch: fail,
    marketRates: outage({ near: nearAt(Date.now() - 10 * MIN) }, { coingecko: async () => { await new Promise((res) => setTimeout(res, 50)); fetched = true; return { near: null, nano: null }; } }) });
  await recent.start();
  assert.equal(fetched, false, "start() did not wait for the feed");
  assert.equal((await recent.current()).nearUsd, "6.00");
});

test("a quote issued before its rate went stale still settles at the locked rate; new quotes stop", async () => {
  let t = Date.now();
  const now = () => t;
  const mock = nanoGptMock();
  const realFetch = globalThis.fetch;
  globalThis.fetch = mock.fetch;
  try {
    const key = await throwawayNearKey();
    const out = await mkdtemp(join(tmpdir(), "near-rate-age-"));
    await mkdir(out, { recursive: true });
    const chain = createFakeChain({ now });
    chain.addAccount("merchant.testnet", parseNearToYocto("10"), key.publicKey);
    chain.addAccount("payer.testnet", parseNearToYocto("5"));
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
    const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: "merchant.testnet", now });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: "merchant.testnet", ledger, schedule: () => null });
    const observedAt = t;
    const rate = createNearRates({ refreshMs: 0, probeInvoiceRate: false, fetch: fail, now, lastKnownMaxAgeMs: 10 * MIN,
      marketRates: outage({ near: nearAt(observedAt, "3.64") }) });
    const registry = await loadTools({ dirs: [], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
    const gate = createNearGate({ merchantId: "merchant.testnet", network: "testnet", rpc, ledger, refunder, rate, fetch: mock.fetch, now,
      randomInt: () => 137 });
    const { callTool } = gate.wrapRegistry(registry);
    const args = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
    const quoted = await callTool({ name: "run_noodle", arguments: args });
    assert.ok(!quoted.isError);
    const p = quoted.structuredContent.payment;
    assert.equal(p.rate.nearUsd, "3.64");

    t += 15 * MIN; // the rate is now older than its maximum age; the quote is still open
    const refused = await callTool({ name: "run_noodle", arguments: { ...args, inputs: { Idea: "another" } } });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /Cannot quote in NEAR right now: no current NEAR\/USD rate/);

    const tx = chain.transfer("payer.testnet", "merchant.testnet", BigInt(p.amountYocto));
    const paid = await callTool({ name: "run_noodle", arguments: { ...args, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: "payer.testnet" } });
    const rc = paid.structuredContent.receipt;
    assert.equal(rc.outcome, "succeeded");
    assert.equal(rc.rate.nearUsd, "3.64");
    assert.equal(rc.rate.at, new Date(observedAt).toISOString());
  } finally {
    globalThis.fetch = realFetch;
  }
});
