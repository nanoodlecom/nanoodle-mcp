/**
 * Receipt arithmetic: every number on a NEAR or USDC receipt is money that
 * actually moved, at the quote's locked rate, and the docs describe the
 * rounding the code does.
 *
 * A real tool registry runs the worked-example graph against the NanoGPT
 * stand-in, whose reported prices each test can replace; payments and refunds
 * go through the real NEAR rail modules against the in-memory chain. Offline:
 * no network, no real keys, no funds.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { guardCostReports } from "../src/provider-costs.mjs";
import {
  createNearRpc, openNearLedger, createNearUsdRate, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto, settleYocto,
} from "../src/near/index.mjs";
import { USDC_CONTRACTS } from "../src/near/ft.mjs";
import { createFakeChain, throwawayNearKey, WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const MERCHANT = "merchant.testnet";
const PAYER = "payer.testnet";
const INPUTS = { Idea: "a lighthouse at dawn" };
const ARGS = { graph: WORKED_GRAPH, inputs: INPUTS };
// The worked example's $0.03 deposit at 1 NEAR = $3.64, before the unique dust.
const BASE = 8242000000000000000000n;
const STEP = 10n ** 18n;
const RATE = { usdNano: 3_640_000_000n, yocto: 10n ** 24n };
/** USD of a yocto amount at the worked rate, to the nearest nano-dollar. */
const usdOf = (y, rate = RATE) => {
  const nano = (BigInt(y) * rate.usdNano * 2n + rate.yocto) / (2n * rate.yocto);
  const frac = (nano % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${nano / 1_000_000_000n}.${frac}` : `${nano / 1_000_000_000n}`;
};
const nano = (x) => Math.round(Number(x) * 1e9);
const offline = async () => { throw new Error("offline"); };

/**
 * What the stand-in reports per call. undefined keeps the stand-in's own price
 * ($0.00041 chat, $0.009 image); an object replaces the pricing fields of a
 * successful answer ({ x_nanogpt_pricing }, { cost }, { headers }); null
 * reports no price at all.
 */
const costs = { chat: undefined, image: undefined };
let realFetch, base, key, graphsDir;

function withCosts(inner) {
  return async (url, init = {}) => {
    const res = await inner(url, init);
    const path = String(url).replace(/^https?:\/\/[^/]+/, "");
    const kind = path === "/api/v1/chat/completions" ? "chat" : path === "/v1/images/generations" ? "image" : null;
    if (!kind || res.status !== 200 || costs[kind] === undefined) return res;
    const body = await res.json();
    delete body.x_nanogpt_pricing;
    delete body.cost;
    const { headers = {}, ...fields } = costs[kind] || {};
    return new Response(JSON.stringify({ ...body, ...fields }), { status: 200, headers: { "content-type": "application/json", ...headers } });
  };
}

before(async () => {
  realFetch = globalThis.fetch;
  base = nanoGptMock();
  globalThis.fetch = withCosts(base.fetch); // the registry's Workflows read the global
  key = await throwawayNearKey();
  graphsDir = await mkdtemp(join(tmpdir(), "near-receipt-graphs-"));
  await writeFile(join(graphsDir, "idea-poster.json"), JSON.stringify(WORKED_GRAPH));
});
after(() => { globalThis.fetch = realFetch; });

async function world({ dust = 137, rate, modelPayment, usdc = false } = {}) {
  costs.chat = undefined;
  costs.image = undefined;
  const out = await mkdtemp(join(tmpdir(), "near-receipt-out-"));
  await mkdir(out, { recursive: true });
  const chain = createFakeChain();
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("5"));
  const usdcToken = usdc ? USDC_CONTRACTS.testnet : null;
  if (usdcToken) chain.addFt(usdcToken, { [MERCHANT]: 0n, [PAYER]: 10_000_000n });
  const registry = await loadTools({ dirs: [graphsDir], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
  const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
  const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: MERCHANT });
  const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null, usdcToken });
  const events = [];
  const gate = createNearGate({
    merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder,
    rate: rate || (usdc ? createNearRates({ nearUsd: "3.64", refreshMs: 0, fetch: offline }) : createNearUsdRate({ staticUsd: "3.64" })),
    fetch: withCosts(base.fetch), randomInt: () => dust, modelPayment,
    ...(usdcToken && { usdcEnabled: true, usdcToken }),
    usage: (event, fields) => events.push({ event, ...fields }),
  });
  const { callTool } = gate.wrapRegistry(registry);
  return { chain, ledger, events, usdcToken, callTool };
}

const text = (r) => r.content.map((c) => c.text || "").join("\n");

/** Quote, pay the exact amount, run; `setCosts` runs after the quote so pricing is the catalog's. */
async function paidRun(w, { args = ARGS, setCosts = () => {} } = {}) {
  const callArgs = w.usdcToken ? { ...args, _pay_with: "usdc" } : args;
  const q = await w.callTool({ name: "run_noodle", arguments: callArgs });
  assert.ok(!q.isError, text(q));
  const p = q.structuredContent.payment;
  const amount = BigInt(p.amountAtomic ?? p.amountYocto);
  const tx = w.usdcToken ? w.chain.ftTransfer(w.usdcToken, PAYER, MERCHANT, amount) : w.chain.transfer(PAYER, MERCHANT, amount);
  setCosts();
  const r = await w.callTool({ name: "run_noodle", arguments: { ...callArgs, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER } });
  return { r, p, amount, rc: r.structuredContent?.receipt, s: w.ledger.getQuote(p.paymentId).settlement };
}

/* ---------------- e2e-5 and settlement-7: capped runs ---------------- */

test("a run that costs more than its deposit is charged the quoted deposit; the unique dust is refunded and no service fee is claimed", async () => {
  const w = await world();
  const { r, rc, s, amount } = await paidRun(w, { setCosts: () => { costs.image = { cost: 5 }; } });
  assert.ok(!r.isError, text(r));
  assert.equal(amount, BASE + 137n * STEP);
  assert.equal(rc.charged.capped, true);
  // The cap is the $0.03 the quote called the deposit, not the dust on top of it.
  assert.equal(rc.charged.yocto, BASE.toString());
  assert.equal(rc.charged.usd, usdOf(BASE)); // 0.03000088
  assert.equal(rc.refund.yocto, (137n * STEP).toString(), "the dust comes back with the refund");
  assert.equal(rc.refund.status, "sent");
  assert.equal(s.refundYocto, (137n * STEP).toString());
  // The model cost took the whole deposit, so no service fee was collected.
  assert.equal(rc.serviceFee.usd, "0");
  assert.equal(rc.actualCost.usd, "5.00041");
  assert.equal(rc.charged.unsentRefund, undefined);
  assert.match(text(r), /Actual model cost \$5\.00041 \+ 20% service fee is more than the deposit, so the charge is capped at the deposit: \$0\.03000088 \(0\.008242 NEAR\) charged, of which \$0 is service fee\./);
  assert.doesNotMatch(text(r), /= \$0\.03/, "a capped charge is not presented as cost + 20%");
  // the refund landed on chain
  const refunds = [...w.chain.txs.values()].map((t) => t.transaction || t)
    .filter((t) => t.signer_id === MERCHANT && t.receiver_id === PAYER);
  assert.deepEqual(refunds.map((t) => BigInt(t.actions[0].Transfer.deposit)), [137n * STEP]);
});

test("a charge capped between the model cost and cost + 20% reports only the service fee the deposit left", async () => {
  const w = await world();
  const { rc, s } = await paidRun(w, { setCosts: () => { costs.image = { cost: 0.0256 }; } });
  assert.equal(rc.charged.capped, true);
  assert.equal(rc.charged.yocto, BASE.toString());
  const collected = BASE - BigInt(s.costYocto);
  assert.ok(collected > 0n && collected < BigInt(s.feeYocto));
  assert.equal(rc.serviceFee.usd, usdOf(collected));
  // cost + collected fee = charged, to the nano-dollar
  assert.ok(Math.abs(nano(rc.actualCost.usd) + nano(rc.serviceFee.usd) - nano(rc.charged.usd)) <= 1, JSON.stringify(rc));
  assert.equal(rc.refund.yocto, (137n * STEP).toString());
});

test("the auditor's capped run: a $0.0254 cost on a $0.03 deposit refunds the dust instead of keeping it", async () => {
  const w = await world();
  const { rc } = await paidRun(w, { setCosts: () => { costs.chat = { x_nanogpt_pricing: { costUsd: 0.0004 } }; costs.image = { cost: 0.025 }; } });
  assert.equal(rc.charged.capped, true);
  assert.equal(rc.charged.yocto, BASE.toString());
  assert.equal(rc.refund.yocto, (137n * STEP).toString());
  assert.equal(rc.refund.status, "sent");
});

test("USDC: a capped run is charged the quoted deposit and the dust comes back in USDC", async () => {
  const w = await world({ usdc: true, dust: 710 });
  const { r, rc, amount } = await paidRun(w, { setCosts: () => { costs.image = { cost: 5 }; } });
  assert.ok(!r.isError, text(r));
  assert.equal(amount, 30_710n); // $0.03 + 710 micro-USDC of dust
  assert.equal(rc.charged.capped, true);
  assert.equal(rc.charged.amountAtomic, "30000");
  assert.equal(rc.charged.usd, "0.03");
  assert.equal(rc.serviceFee.usd, "0");
  assert.equal(rc.refund.amountAtomic, "710");
  assert.equal(rc.refund.status, "sent");
  assert.equal(w.chain.ftBalance(w.usdcToken, MERCHANT), 30_000n);
  assert.match(text(r), /capped at the deposit/);
});

/* ---------------- settlement-7: change below the minimum refund ---------------- */

test("change below the minimum refund is shown as part of the charge, never hidden behind cost + 20%", async () => {
  // One step of dust, and a cost whose cost + 20% leaves about 0.0000062 NEAR of change.
  const w = await world({ dust: 1 });
  const { r, rc, s, amount } = await paidRun(w, { setCosts: () => { costs.chat = { x_nanogpt_pricing: { costUsd: 0 } }; costs.image = { cost: 0.024985 }; } });
  assert.ok(!r.isError, text(r));
  assert.equal(amount, BASE + STEP);
  const formula = BigInt(s.costYocto) + BigInt(s.feeYocto);
  const unsent = amount - formula;
  assert.ok(unsent > 0n && unsent < 10n ** 19n, unsent.toString());
  assert.equal(rc.charged.capped, false);
  assert.equal(rc.charged.yocto, amount.toString(), "the whole deposit was kept");
  assert.equal(rc.refund.yocto, "0");
  // The USD figure is the money kept, not cost × 1.2.
  assert.equal(rc.charged.usd, usdOf(amount)); // 0.03000452
  assert.equal(rc.serviceFee.usd, usdOf(BigInt(s.feeYocto))); // 0.004997
  assert.deepEqual(rc.charged.unsentRefund, { yocto: unsent.toString(), near: "0.000006186813186813186812", usd: usdOf(unsent) });
  assert.equal(s.foldedYocto, unsent.toString());
  assert.ok(Math.abs(nano(rc.actualCost.usd) + nano(rc.serviceFee.usd) + nano(rc.charged.unsentRefund.usd) - nano(rc.charged.usd)) <= 1);
  assert.match(text(r), /Actual model cost \$0\.024985 \+ 20% service fee \$0\.004997, plus \$0\.00002252 of change below the 0\.00001 NEAR minimum refund \(not sent\): \$0\.03000452 \(0\.008243 NEAR\) charged\./);
  assert.match(text(r), /^charged: \$0\.03000452 \(0\.008243 NEAR\): model cost \$0\.024985 \+ 20% service fee \+ \$0\.00002252 of change below the minimum refund; refund 0 NEAR none$/m);
});

test("a capped charge with change below the minimum refund shows both", async () => {
  const w = await world({ dust: 5 });
  const { rc, amount } = await paidRun(w, { setCosts: () => { costs.image = { cost: 5 }; } });
  assert.equal(amount, BASE + 5n * STEP);
  assert.equal(rc.charged.capped, true);
  assert.equal(rc.charged.yocto, amount.toString());
  assert.equal(rc.charged.unsentRefund.yocto, (5n * STEP).toString());
  assert.equal(rc.charged.usd, usdOf(amount));
  assert.equal(rc.serviceFee.usd, "0");
  assert.equal(rc.refund.yocto, "0");
});

/* ---------------- settlement-7: the model-payment leg ---------------- */

test("a run billed at the estimate reports what the provider was paid in leg 2, not the estimate", async () => {
  const w = await world();
  const { r, rc, p } = await paidRun(w, { args: { graph: WORKED_GRAPH, inputs: { Idea: "NOCOST please" } } });
  assert.equal(rc.actualCost.billedAs, "estimate");
  assert.equal(rc.actualCost.reportedUsd, "0.009");
  assert.equal(rc.actualCost.usd, w.ledger.getQuote(p.paymentId).estimatedCostUsd); // the basis of the charge
  const model = rc.legs[1];
  assert.equal(model.status, "paid");
  assert.equal(model.usd, "0.009");
  assert.equal(model.lowerBound, true);
  assert.match(text(r), /Leg 2, model payment to NanoGPT: at least \$0\.009 \(paid by the operator; a lower bound, as some calls reported no price\)\./);
  assert.doesNotMatch(text(r), /Leg 2, model payment to NanoGPT: \$0\.0096223/);
});

test("leg 2 is unknown, not the estimate, when the provider reported no price at all", async () => {
  const w = await world();
  const { r, rc } = await paidRun(w, { args: { graph: WORKED_GRAPH, inputs: { Idea: "NOCOST please" } }, setCosts: () => { costs.image = null; } });
  assert.equal(rc.actualCost.billedAs, "estimate");
  assert.equal(rc.legs[1].status, "unknown");
  assert.equal(rc.legs[1].usd, null);
  assert.match(text(r), /Leg 2, model payment to NanoGPT: unknown \(the provider reported no price; the charge used the estimated cost\)\./);
});

test("wallet-funded leg 2 derives XNO from the provider's reported cost, not from the estimate", async () => {
  const rate = createNearRates({ nearUsd: "3.64", xnoUsd: "0.95", refreshMs: 0, fetch: offline });
  const w = await world({ rate, modelPayment: "wallet" });
  const { rc } = await paidRun(w, { args: { graph: WORKED_GRAPH, inputs: { Idea: "NOCOST please" } } });
  assert.equal(rc.legs[1].usd, "0.009");
  assert.equal(rc.legs[1].xno, "0.009473684"); // $0.009 / $0.95
});

test("an exactly reported run keeps leg 2 as before", async () => {
  const w = await world();
  const { r, rc } = await paidRun(w);
  assert.equal(rc.legs[1].usd, "0.00941");
  assert.equal(rc.legs[1].lowerBound, undefined);
  assert.match(text(r), /Leg 2, model payment to NanoGPT: \$0\.00941 \(paid by the operator\)\./);
});

/* ---------------- settlement-8: provider-reported per-call costs ---------------- */

for (const [label, chat] of [
  ["a negative number", { x_nanogpt_pricing: { costUsd: -0.005 } }],
  ["a negative string", { x_nanogpt_pricing: { costUsd: "-0.005" } }],
  ["a negative metadata cost", { metadata: { cost: -0.005 } }],
  ["a negative x-cost header", { headers: { "x-cost": "-0.005" } }],
]) {
  test(`a provider call reporting ${label} cost cannot lower the charge: it counts as unreported and the run is billed at the estimate`, async () => {
    const w = await world();
    const { r, rc, s } = await paidRun(w, { setCosts: () => { costs.chat = chat; } });
    assert.ok(!r.isError, text(r));
    assert.equal(rc.actualCost.billedAs, "estimate");
    assert.equal(rc.actualCost.exact, false);
    // The worked example's estimated cost: 290 input tokens (one per UTF-8 byte, plus 200) and
    // 2,000 output tokens on the chat step, plus the $0.009 image (tests/custom-workflow-pricing.test.mjs).
    const estimate = "0.009629";
    assert.equal(rc.actualCost.usd, estimate);
    assert.equal(rc.actualCost.reportedUsd, "0.009");
    assert.equal(s.costYocto, settleYocto({ depositYocto: BASE + 137n * STEP, costUsd: estimate, rate: RATE }).costYocto.toString());
  });
}

test("a negative cost on one call cannot cancel another call's reported cost", async () => {
  const w = await world();
  // Before the guard: 0.02 - 0.004 = 0.016 billed as exact.
  const { rc } = await paidRun(w, { setCosts: () => { costs.chat = { x_nanogpt_pricing: { costUsd: 0.02 } }; costs.image = { cost: -0.004 }; } });
  assert.equal(rc.actualCost.usd, "0.02");
  assert.equal(rc.actualCost.exact, false);
  assert.equal(rc.actualCost.billedAs, "reported"); // the reported lower bound is above the estimate
});

test("guardCostReports passes only finite, non-negative per-call prices to the engine", async () => {
  const seen = [];
  class Client {
    constructor() { this.fetch = function plain() { return this; }; this.apiKey = "k"; }
    async chat(messages, model, opts, io) { for (const usd of [0.001, 0, -0, -0.005, Infinity, -Infinity, NaN, "0.001", null, undefined]) io.onCost({ usd, balance: 7 }); return this; }
    async image(args, io) { io.onCost({ usd: 0.009 }); io.onCost(null); return args; }
    _inner() { return "inner"; }
  }
  const wf = { client: new Client() };
  const original = wf.client;
  assert.equal(guardCostReports(wf), wf);
  const guarded = wf.client;
  assert.equal(guardCostReports(wf).client, guarded, "guarding twice changes nothing");
  assert.equal(guarded.apiKey, "k");
  const io = { onCost: (c) => seen.push(c), signal: "S" };
  assert.equal(await guarded.chat([], "m", {}, io), original, "methods run on the real client");
  assert.deepEqual(seen.map((c) => c.usd), [0.001, 0, -0, null, null, null, null, null, null, undefined]);
  assert.ok(seen.every((c) => c.balance === 7), "the balance still reaches the engine");
  seen.length = 0;
  assert.deepEqual(await guarded.image({ prompt: "p" }, io), { prompt: "p" });
  assert.deepEqual(seen, [{ usd: 0.009 }, null]);
  assert.equal(guarded._inner(), "inner");
  // A function-valued property keeps the caller's `this` when it is called on its own.
  const fetchFn = guarded.fetch;
  assert.equal(fetchFn(), undefined);
  assert.equal(guarded.fetch, fetchFn, "stable identity");
  assert.equal(guardCostReports(null), null);
});

/* ---------------- quote-7: the swap margin on the receipt ---------------- */

test("with a swap margin the receipt shows what the NEAR charged is worth at the market rate", async () => {
  const rate = createNearRates({ nearUsd: "3.64", spreadBps: 150, refreshMs: 0, fetch: offline });
  const w = await world({ rate });
  const { r, rc } = await paidRun(w);
  assert.equal(rc.charged.yocto, "3148730769230769230769");
  assert.equal(rc.charged.usd, "0.011292"); // cost + 20% at the locked, margin-adjusted rate
  const market = { usdNano: 3_640_000_000n, yocto: 10n ** 24n };
  assert.equal(rc.charged.marketUsd, usdOf(3148730769230769230769n, market)); // 0.01146138
  assert.equal(rc.charged.swapMarginUsd, "0.00016938");
  assert.match(text(r), /Actual model cost \$0\.00941 \+ 20% service fee = \$0\.011292 \(≈0\.003149 NEAR\) charged\. NEAR amounts include the 1\.5% swap margin, so the NEAR charged is worth \$0\.01146138 at the market rate of 1 NEAR = \$3\.64\./);
  assert.match(text(r), /^charged: \$0\.011292 \(≈0\.003149 NEAR\): model cost \$0\.00941 \+ 20% service fee, plus the 1\.5% swap margin on the NEAR amount \(\$0\.01146138 at the market rate\); refund/m);
});

test("without a swap margin the receipt carries no market figures", async () => {
  const w = await world();
  const { r, rc } = await paidRun(w);
  assert.equal(rc.charged.usd, "0.011292");
  assert.equal(rc.serviceFee.usd, "0.001882");
  assert.equal(rc.refund.usd, "0.01920756");
  assert.equal(nano(rc.deposit.usd) - nano(rc.charged.usd), nano(rc.refund.usd), "deposit.usd − charged.usd = refund.usd");
  assert.ok(!("marketUsd" in rc.charged) && !("swapMarginUsd" in rc.charged));
  assert.doesNotMatch(text(r), /swap margin/);
});

/* ---------------- quotes and settlements stored before this version ---------------- */

test("a paid quote stored before this version settles with the dust refunded on a capped run", async () => {
  const w = await world();
  const q = await w.callTool({ name: "run_noodle", arguments: ARGS });
  const p = q.structuredContent.payment;
  // An older quote record: the same fields, nothing added by this version.
  const stored = w.ledger.getQuote(p.paymentId);
  assert.deepEqual(Object.keys(stored.rate).sort(), ["at", "nearUsd", "source", "usdNano", "yocto"]);
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto));
  costs.image = { cost: 5 };
  const r = await w.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER } });
  assert.equal(r.structuredContent.receipt.charged.yocto, BASE.toString());
  assert.equal(r.structuredContent.receipt.refund.yocto, (137n * STEP).toString());
});

test("a settlement stored before this version (no foldedYocto) still reads back with the money it moved", async () => {
  const w = await world({ dust: 1 });
  const { p, rc } = await paidRun(w, { setCosts: () => { costs.chat = { x_nanogpt_pricing: { costUsd: 0 } }; costs.image = { cost: 0.024985 }; } });
  const q = w.ledger.getQuote(p.paymentId);
  const { foldedYocto, ...legacy } = q.settlement;
  w.ledger.updateQuote(q.id, { settlement: legacy });
  const replay = await w.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: p.paymentId } });
  assert.deepEqual(replay.structuredContent.receipt.charged, rc.charged);
  assert.equal(replay.structuredContent.receipt.serviceFee.usd, rc.serviceFee.usd);
  // A legacy capped record (charged = everything sent) reads as capped with no unsent change.
  w.ledger.updateQuote(q.id, { settlement: { ...legacy, costUsd: 5.00041, costYocto: "1373739010989010989010990", feeYocto: "274747802197802197802198" } });
  const capped = (await w.callTool({ name: "run_noodle", arguments: { ...ARGS, _payment_id: p.paymentId } })).structuredContent.receipt;
  assert.equal(capped.charged.capped, true);
  assert.equal(capped.charged.unsentRefund, undefined);
  assert.equal(capped.serviceFee.usd, "0");
});

/* ---------------- settlement-9 and rails-5: the docs say what the code does ---------------- */

const DOC = await readFile(new URL("../docs/near-payments.md", import.meta.url), "utf8");

test("docs: the USDC charge rounds the cost up and the fee down, as settleYocto does", () => {
  const usdc = { usdNano: 1_000_000_000n, yocto: 1_000_000n };
  // $0.0094101 is 9410.1 micro-USDC: the cost rounds up to 9411 and the fee down to 1882.
  const s = settleYocto({ depositYocto: 30_137n, costUsd: 0.0094101, rate: usdc, minRefundYocto: 1n });
  assert.equal(s.costYocto, 9411n);
  assert.equal(s.feeYocto, 1882n);
  assert.equal(s.chargedYocto, 11293n);
  assert.doesNotMatch(DOC, /charge rounds down to six-decimal token precision/);
  assert.match(DOC, /model cost rounds up to a whole micro-USDC/);
});

test("docs: the rails are not said to quote the same deposits for saved tools", () => {
  assert.doesNotMatch(DOC, /both payment rails quote the same deposits/);
  assert.match(DOC, /`x402\.usd` pin/);
});
