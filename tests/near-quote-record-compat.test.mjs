/**
 * Quote records across the merged payment fixes (audit 2026-12-14 integration).
 *
 * Three fixes each add fields to a NEAR quote record: quote binding (full
 * argsHash, boundGraphHash, catalogDefaults), the payment lifecycle (runBy and
 * duplicate watching once paid) and receipts (settlement.foldedYocto, and a
 * charge cap at the quoted deposit without its dust). The cap reads the base
 * the quote counted its dust from (depositBaseYocto), stored when the quote is
 * issued, and derives it only for records written before that field existed.
 *
 * These tests check that a new record carries all of them together, and that
 * a record written by the release before these fixes (none of the new fields)
 * still settles, or is refunded in full once past its derived run deadline.
 *
 * Offline: the in-memory chain in tests/fixtures/near-fake-chain.mjs and a
 * mocked NanoGPT. No network, no real keys, no funds.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools } from "../src/tools.mjs";
import { hashArgs } from "../src/gate.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createNearRpc, openNearLedger, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { USDC_CONTRACTS } from "../src/near/ft.mjs";
import { createFakeChain, throwawayNearKey, WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const MERCHANT = "merchant.testnet";
const PAYER = "payer.testnet";
const ARGS = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
// The worked example's $0.03 deposit at 1 NEAR = $3.64, before the unique dust (docs/near-payments.md#worked-example).
const BASE = 8242000000000000000000n;
const STEP = 10n ** 18n;
const DUST = 137n;
const DEPOSIT = BASE + DUST * STEP;
// The fields the pre-fix release never wrote on a quote.
const NEW_QUOTE_FIELDS = ["boundGraphHash", "catalogDefaults", "depositBaseYocto", "runBy", "matchedByAmount", "contestedBy", "notStarted"];

/** Per-kind replacement of the stand-in's reported price (undefined keeps its own). */
const costs = { chat: undefined, image: undefined };
function withCosts(inner) {
  return async (url, init = {}) => {
    const res = await inner(url, init);
    const path = String(url).replace(/^https?:\/\/[^/]+/, "");
    const kind = path === "/api/v1/chat/completions" ? "chat" : path === "/v1/images/generations" ? "image" : null;
    if (!kind || res.status !== 200 || costs[kind] === undefined) return res;
    const body = await res.json();
    delete body.x_nanogpt_pricing;
    delete body.cost;
    return new Response(JSON.stringify({ ...body, ...costs[kind] }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

let realFetch, key, mock;
before(async () => {
  realFetch = globalThis.fetch;
  mock = nanoGptMock();
  globalThis.fetch = withCosts(mock.fetch); // the registry's Workflows read the global
  key = await throwawayNearKey();
});
after(() => { globalThis.fetch = realFetch; });

async function world({ now = Date.now, usdc = false, randomInt = () => Number(DUST), gateOpts = {} } = {}) {
  costs.chat = undefined;
  costs.image = undefined;
  const out = await mkdtemp(join(tmpdir(), "near-record-compat-"));
  await mkdir(join(out, "graphs"), { recursive: true });
  const chain = createFakeChain({ now });
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("5"));
  const usdcToken = usdc ? USDC_CONTRACTS.testnet : null;
  if (usdcToken) chain.addFt(usdcToken, { [MERCHANT]: 0n, [PAYER]: 10_000_000n });
  const registry = await loadTools({ dirs: [join(out, "graphs")], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
  const file = join(out, "near-state.json");
  const make = () => {
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
    const ledger = openNearLedger({ file, network: "testnet", merchant: MERCHANT, now });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, now, schedule: () => null, usdcToken });
    const gate = createNearGate({
      merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, now, fetch: withCosts(mock.fetch),
      rate: createNearRates({ nearUsd: "3.64" }), randomInt, modelPayment: "api_key",
      ...(usdcToken && { usdcEnabled: true, usdcToken }), log: () => {}, ...gateOpts,
    });
    const { callTool } = gate.wrapRegistry(registry);
    return { gate, ledger, call: (args, ctx) => callTool({ name: "run_noodle", arguments: args }, ctx) };
  };
  const w = { ...make(), chain, file, usdcToken };
  w.restart = async () => { const n = make(); await n.gate.resume(); Object.assign(w, n); return w; };
  return w;
}

const text = (r) => r.content.map((c) => c.text || "").join("\n");

async function quote(w, args = ARGS) {
  const q = await w.call(args);
  assert.ok(!q.isError, text(q));
  return q.structuredContent.payment;
}

/** Rewrite a stored quote to the shape the release before these fixes wrote: a 16-hex argsHash and none of the new fields. */
async function asPreFixRecord(w, paymentId, args = ARGS) {
  const state = JSON.parse(await readFile(w.file, "utf8"));
  const q = state.quotes[paymentId];
  q.argsHash = hashArgs("run_noodle", args).slice(0, 16);
  for (const f of NEW_QUOTE_FIELDS) delete q[f];
  await writeFile(w.file, JSON.stringify(state));
}

test("a new quote record carries the binding, deadline and deposit-base fields together, and a capped run is charged exactly the stored base", async () => {
  const w = await world();
  const p = await quote(w);
  assert.equal(p.amountYocto, DEPOSIT.toString());
  const q = w.ledger.getQuote(p.paymentId);
  // Binding: the full argument digest, the bound-graph digest, and what binding wrote in (the llm node's default output limit).
  assert.match(q.argsHash, /^[0-9a-f]{64}$/);
  assert.match(q.boundGraphHash, /^[0-9a-f]{64}$/);
  assert.ok(Array.isArray(q.catalogDefaults) && q.catalogDefaults.length > 0, "binding wrote a default into the graph");
  // Receipts: the quoted base the dust was counted from, the same one the quote showed the payer.
  assert.equal(q.depositBaseYocto, BASE.toString());
  assert.equal(p.dustNear, "0.000137");
  // Lifecycle: no deadline until paid; paying sets one at least a quote lifetime past expiry.
  assert.equal(q.runBy, undefined);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  await w.gate.confirmPayment(p.paymentId, tx, PAYER);
  const paid = w.ledger.getQuote(p.paymentId);
  assert.equal(paid.status, "paid");
  assert.ok(Number.isSafeInteger(paid.runBy) && paid.runBy > paid.expiresAt, "a paid quote has a run deadline");
  assert.equal(paid.depositBaseYocto, BASE.toString(), "paying keeps the quoted base");
  assert.equal(paid.boundGraphHash, q.boundGraphHash, "paying keeps the binding");
  // A run that costs far more than the deposit: charged the stored base, the dust refunded.
  costs.image = { cost: 5 };
  const r = await w.call({ ...ARGS, _payment_id: p.paymentId });
  assert.equal(r.structuredContent.receipt.outcome, "succeeded", text(r));
  assert.equal(r.structuredContent.receipt.charged.yocto, BASE.toString());
  assert.equal(r.structuredContent.receipt.refund.yocto, (DUST * STEP).toString());
  const s = w.ledger.getQuote(p.paymentId).settlement;
  assert.equal(s.foldedYocto, "0");
  assert.equal(s.chargedYocto, BASE.toString());
});

test("the charge cap reads the stored base rather than re-deriving it from depositUsd", async () => {
  const w = await world();
  const p = await quote(w);
  // As if the deposit's USD figure were later computed differently: the cap must not drift with it.
  const state = JSON.parse(await readFile(w.file, "utf8"));
  state.quotes[p.paymentId].depositUsd = "0.02";
  await writeFile(w.file, JSON.stringify(state));
  await w.restart();
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  costs.image = { cost: 5 };
  const r = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  assert.equal(r.structuredContent.receipt.outcome, "succeeded", text(r));
  assert.equal(r.structuredContent.receipt.charged.yocto, BASE.toString(), "capped at the stored base, not at $0.02");
  assert.equal(r.structuredContent.receipt.refund.yocto, (DUST * STEP).toString());
});

test("a USDC quote stores its base in micro-USDC, the same amount its dust is counted from", async () => {
  const w = await world({ usdc: true });
  const p = await quote(w, { ...ARGS, _pay_with: "usdc" });
  const q = w.ledger.getQuote(p.paymentId);
  assert.equal(q.asset, "usdc");
  assert.equal(q.depositBaseYocto, "30000"); // $0.03
  assert.equal(BigInt(q.amountYocto) - BigInt(q.depositBaseYocto), DUST);
  assert.equal(p.amountAtomic, q.amountYocto);
});

test("a quote paid under the release before these fixes (none of the new fields) still runs and settles, with the dust refunded on a capped run", async () => {
  let clock = Date.now();
  const w = await world({ now: () => clock });
  const p = await quote(w);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT, { blockTimeMs: clock + 1 });
  await w.gate.confirmPayment(p.paymentId, tx, PAYER);
  await asPreFixRecord(w, p.paymentId);
  await w.restart();
  const stored = w.ledger.getQuote(p.paymentId);
  assert.equal(stored.status, "paid");
  for (const f of NEW_QUOTE_FIELDS) assert.equal(stored[f], undefined, `${f} is absent, as the old release wrote it`);
  assert.match(stored.argsHash, /^[0-9a-f]{16}$/);
  // Within the derived deadline (expiry plus one quote lifetime): it runs.
  clock = Date.parse(p.expiresAt) + 60_000;
  costs.image = { cost: 5 };
  const r = await w.call({ ...ARGS, _payment_id: p.paymentId });
  assert.equal(r.structuredContent.receipt.outcome, "succeeded", text(r));
  // The base is derived from depositUsd and the locked rate, as the old record allows.
  assert.equal(r.structuredContent.receipt.charged.yocto, BASE.toString());
  assert.equal(r.structuredContent.receipt.refund.yocto, (DUST * STEP).toString());
  assert.equal(r.structuredContent.receipt.refund.status, "sent");
});

test("an unpaid quote written by the release before these fixes can still be paid and run, and gets a deadline when paid", async () => {
  const w = await world();
  const p = await quote(w);
  await asPreFixRecord(w, p.paymentId);
  await w.restart();
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  const r = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  assert.equal(r.structuredContent.receipt.outcome, "succeeded", text(r));
  const q = w.ledger.getQuote(p.paymentId);
  assert.equal(q.status, "settled");
  assert.ok(Number.isSafeInteger(q.runBy), "paying an old quote records its run deadline");
  assert.equal(q.settlement.foldedYocto, "0");
  assert.equal(BigInt(q.settlement.chargedYocto) + BigInt(q.settlement.refundYocto), DEPOSIT, "every yocto sent is charged or refunded");
});

test("deposit amounts held by paid quotes still waiting for their run count toward a busy server's per-client limit", { timeout: 120_000 }, async () => {
  // A quarter of the 999 dust slots in use makes the server busy. Here every
  // one of them is held by a paid quote waiting for its call (watched for a
  // second copy until its run deadline), and none is an open unpaid quote.
  let d = 0;
  const w = await world({ randomInt: () => (d++ % 999) + 1, gateOpts: { maxOpenQuotesPerClient: 2 } });
  const FILL = 250;
  for (let i = 0; i < FILL; i++) {
    const p = await quote(w);
    const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto));
    const paid = await w.gate.confirmPayment(p.paymentId, tx, PAYER);
    if (paid.status !== "paid") assert.fail(`quote ${i} was not paid: ${paid.status}`);
  }
  assert.equal(w.ledger.quotes().filter((q) => q.status === "paid").length, FILL);
  const client = { client: "203.0.113.7" };
  for (let i = 0; i < 2; i++) {
    const r = await w.call(ARGS, client);
    assert.ok(!r.isError, text(r));
  }
  const third = await w.call(ARGS, client);
  assert.equal(third.isError, true, "the server is busy, so the client holds only its share");
  assert.match(text(third), /This server is busy, and your address already holds too many unpaid quotes/);
  // Another client is still served.
  assert.ok(!(await w.call(ARGS, { client: "198.51.100.2" })).isError);
});

test("a quote paid under the release before these fixes and past its derived deadline is refunded in full at startup, never run", async () => {
  let clock = Date.now();
  const w = await world({ now: () => clock });
  const p = await quote(w);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT, { blockTimeMs: clock + 1 });
  await w.gate.confirmPayment(p.paymentId, tx, PAYER);
  await asPreFixRecord(w, p.paymentId);
  const runs = mock.runs();
  const before = w.chain.balance(PAYER);
  clock = Date.parse(p.expiresAt) + 30 * 60_000 + 1; // the default quote lifetime past expiry
  await w.restart();
  const q = w.ledger.getQuote(p.paymentId);
  assert.equal(q.status, "failed");
  assert.equal(q.outcome, "abandoned");
  assert.equal(w.chain.balance(PAYER) - before, DEPOSIT, "the whole deposit came back");
  const r = await w.call({ ...ARGS, _payment_id: p.paymentId });
  assert.equal(r.structuredContent.receipt.outcome, "abandoned");
  assert.equal(r.structuredContent.receipt.charged.yocto, "0");
  assert.equal(mock.runs(), runs, "no model ran");
});
