/**
 * A paid NEAR quote is bound to the one call it priced (audit 2026-12-14:
 * quote-1, settlement-2, settlement-3).
 *
 * The quote stores the full SHA-256 of its canonical arguments, the digest of
 * the bound graph it priced, every value binding wrote into it, and
 * its estimated cost and deposit. At pay time the server refuses, and refunds
 * in full, any run whose bound graph differs from the quoted one, whoever pays
 * the model provider. When the graph is the quoted one and only the catalog
 * moved, the quote is honoured at its quoted terms, whatever the rise (owner
 * decision 2026-12-14: the operator absorbs it). A quote stored before this
 * release is held to its stored deposit. Share links are decoded from the
 * arguments alone.
 *
 * Offline: the in-memory chain in tests/fixtures/near-fake-chain.mjs and a
 * mocked NanoGPT. No network, no real keys, no funds.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as gate from "../src/gate.mjs";
import { fetchCatalogs, loadTools } from "../src/tools.mjs";
import { createNearGate, catalogDefaultsOf, withCatalogDefaults } from "../src/near-gate.mjs";
import { bindPaidGraph, MODEL_ID_FIELDS } from "../src/custom-workflow.mjs";
import { createNearRpc, openNearLedger, createNearUsdRate, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { createFakeChain, throwawayNearKey, WORKED_CATALOGS, WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { nearRunFundingBudget } from "../src/funding-liabilities.mjs";

const { hashArgs } = gate;
const MERCHANT = "merchant.testnet";
const PAYER = "payer.testnet";
const INPUTS = { Idea: "a lighthouse at dawn" };

// A real collision of the 16-hex argsHash quotes used to store, found by the
// audit (harness/quote-verify/collision.json, 37 minutes of CPU): a $0.01 graph
// and a $1.99 graph that differ only in the text of a comment node.
const COLLISION = { legacy: "b41b849d852da71e", cheapText: "5a9cbce9fea5238b", priceyText: "97f3d3f9fc7e1739" };
const CHAT_CATALOGS = { chat: [
  { id: "c/cheap", pricing: { prompt: 0.1, completion: 0.3 }, max_output_tokens: 8192 },
  { id: "c/pricey", pricing: { prompt: 15, completion: 75 }, max_output_tokens: 32000 },
] };
const cheap = (k) => ({ graph: { nodes: [
  { id: "n1", type: "llm", fields: { model: "c/cheap", prompt: "Say hi", maxTokens: 16 } },
  { id: "zz", type: "comment", fields: { text: k } }], links: [] }, inputs: {} });
const pricey = (k) => ({ graph: { nodes: [
  { id: "n1", type: "llm", fields: { model: "c/pricey", prompt: "EXPENSIVE essay", maxTokens: 11000 } },
  { id: "zz", type: "comment", fields: { text: k } }], links: [] }, inputs: {} });
const legacyHash = (name, args) => {
  // The binding every quote stored before this release: 64 bits of the same digest.
  const full = hashArgs(name, args);
  return full.slice(0, 16);
};

let realFetch, key, site = 0;
const mocks = new Map();
// The registry's Workflows read the global fetch; route each world's catalog host to its own mock.
const routed = (url, init) => {
  const host = new URL(String(url)).host;
  const m = mocks.get(host) || mocks.get("default");
  return m.fetch(url, init);
};

before(async () => {
  realFetch = globalThis.fetch;
  mocks.set("default", nanoGptMock());
  globalThis.fetch = routed;
  key = await throwawayNearKey();
});
after(() => { globalThis.fetch = realFetch; });

async function world({ catalogs = WORKED_CATALOGS, modelPayment = "api_key", fundRun = null, gateFetch, rate = null } = {}) {
  const baseUrl = `https://catalog-${++site}.example`;
  const mock = nanoGptMock({ catalogs });
  mocks.set(new URL(baseUrl).host, mock);
  const out = await mkdtemp(join(tmpdir(), "near-binding-"));
  await mkdir(out, { recursive: true });
  const chain = createFakeChain();
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("50"));
  const registry = await loadTools({ dirs: [], apiKey: "test-key", baseUrl, outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
  const file = join(out, "near-state.json");
  let dust = 137;
  const make = () => {
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
    const ledger = openNearLedger({ file, network: "testnet", merchant: MERCHANT });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null });
    const g = createNearGate({
      merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, rate: rate || createNearUsdRate({ staticUsd: "3.64" }),
      fetch: gateFetch ? gateFetch(mock.fetch) : mock.fetch, baseUrl, randomInt: () => dust++, modelPayment, fundRun,
    });
    return { gate: g, ledger, ...g.wrapRegistry(registry) };
  };
  const w = { ...make(), chain, mock, baseUrl, registry };
  w.restart = async () => { const n = make(); await n.gate.resume(); Object.assign(w, n); return w; };
  return w;
}

const call = (w, name, args) => w.callTool({ name, arguments: args });
const text = (r) => r.content.map((c) => c.text || "").join("\n");
const pricedModels = (w) => w.mock.chatBodies().map((b) => b && b.model);

async function quoteAndPay(w, args) {
  const q = await call(w, "run_noodle", args);
  assert.ok(!q.isError, text(q));
  const p = q.structuredContent.payment;
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto));
  return { p, tx, paying: (other = args) => ({ ...other, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER }) };
}

function assertFullRefund(r, p) {
  assert.equal(r.isError, true, text(r));
  const { outcome, charged, refund } = r.structuredContent.receipt;
  assert.equal(outcome, "run_failed");
  assert.equal(charged.yocto, "0");
  assert.equal(refund.yocto, p.amountYocto);
  assert.equal(refund.status, "sent");
}

/* ---------------- the binding digest ---------------- */

test("hashArgs is the full SHA-256 of the canonical call; quotes stored with the 16-hex binding still match only their own call", () => {
  const a = cheap(COLLISION.cheapText), b = pricey(COLLISION.priceyText);
  assert.match(hashArgs("run_noodle", a), /^[0-9a-f]{64}$/);
  assert.notEqual(hashArgs("run_noodle", a), hashArgs("run_noodle", b), "the full digest separates the audit's colliding pair");
  // Key order is not part of the call.
  assert.equal(hashArgs("t", { a: 1, b: { c: [1, 2], d: "x" } }), hashArgs("t", { b: { d: "x", c: [1, 2] }, a: 1 }));
  // Values JSON cannot carry are not read as null or 0 (JSON.parse turns 1e999 into Infinity).
  for (const [x, y] of [[Infinity, null], [-Infinity, null], [NaN, null], [-0, 0], [undefined, null]]) {
    assert.notEqual(hashArgs("t", { v: x }), hashArgs("t", { v: y }), `${String(x)} vs ${String(y)}`);
  }
  assert.notEqual(hashArgs("t", { v: [undefined] }), hashArgs("t", { v: [] }));

  // A quote stored before this release holds the first 16 hex characters of the same digest.
  assert.equal(typeof gate.argsMatch, "function");
  assert.equal(legacyHash("run_noodle", a), COLLISION.legacy);
  assert.equal(gate.argsMatch(COLLISION.legacy, "run_noodle", a), true, "an old open quote still matches its own call");
  assert.equal(gate.argsMatch(hashArgs("run_noodle", a), "run_noodle", a), true);
  assert.equal(gate.argsMatch(hashArgs("run_noodle", a), "run_noodle", b), false, "a new quote never matches the colliding call");
  assert.equal(gate.argsMatch(hashArgs("run_noodle", a), "other_tool", a), false);
  for (const bad of [undefined, null, "", hashArgs("run_noodle", a).slice(0, 32), hashArgs("run_noodle", a).toUpperCase()]) {
    assert.equal(gate.argsMatch(bad, "run_noodle", a), false, String(bad));
  }
});

/* ---------------- quote-1 / settlement-2: the audit's real collision ---------------- */

test("a real collision of the old 64-bit binding cannot run the expensive graph on the cheap quote (API-key funded)", async () => {
  const w = await world({ catalogs: CHAT_CATALOGS, modelPayment: "api_key" });
  const A = cheap(COLLISION.cheapText), B = pricey(COLLISION.priceyText);
  const honest = await call(w, "run_noodle", B);
  assert.ok(Number(honest.structuredContent.payment.depositUsd) > 1, "the expensive graph's honest deposit is far above the cheap one");
  const { p, tx, paying } = await quoteAndPay(w, A);
  assert.equal(p.depositUsd, "0.01");
  assert.equal(w.ledger.getQuote(p.paymentId).argsHash, hashArgs("run_noodle", A));

  const swapped = await call(w, "run_noodle", paying(B));
  assert.equal(swapped.isError, true);
  assert.match(text(swapped), /issued for a different call/);
  assert.deepEqual(pricedModels(w), [], "nothing ran");
  assert.equal(w.ledger.consumedBy(tx), null, "the transfer is still the payer's to use on its own quote");

  const own = await call(w, "run_noodle", paying(A));
  assert.equal(own.structuredContent.receipt.outcome, "succeeded", text(own));
  assert.deepEqual(pricedModels(w), ["c/cheap"]);
});

test("even with the argument binding defeated, a paid quote runs only the bound graph it priced, in every funding mode", async () => {
  for (const modelPayment of ["api_key", null, "wallet"]) {
    const w = await world({ catalogs: CHAT_CATALOGS, modelPayment });
    const A = cheap("a");
    // Same price, different work: only the bound-graph digest can tell them apart.
    const sameCost = { graph: { ...A.graph, nodes: [{ ...A.graph.nodes[0], fields: { ...A.graph.nodes[0].fields, prompt: "Say bye" } }, A.graph.nodes[1]] }, inputs: {} };
    for (const B of [pricey("b"), sameCost]) {
      const { p, paying } = await quoteAndPay(w, A);
      // Simulate a collision as the auditors did: the stored binding names B.
      w.ledger.updateQuote(p.paymentId, { argsHash: hashArgs("run_noodle", B) });
      const r = await call(w, "run_noodle", paying(B));
      assertFullRefund(r, p);
      assert.match(text(r), /not the workflow this quote priced\. No model work started\. The full deposit is being returned\. Request a new quote/);
      assert.deepEqual(pricedModels(w), [], `${modelPayment}: nothing ran`);
      assert.deepEqual((await call(w, "run_noodle", paying(B))).structuredContent, r.structuredContent, "the refusal replays");
    }
  }
});

test("a quote stored before this release (16-hex binding, no graph digest) still settles, and cannot be stretched to a costlier graph", async () => {
  const w = await world({ catalogs: CHAT_CATALOGS, modelPayment: "api_key" });
  const A = cheap(COLLISION.cheapText), B = pricey(COLLISION.priceyText);
  const honest = await quoteAndPay(w, A);
  const colliding = await quoteAndPay(w, A);
  for (const { p } of [honest, colliding]) {
    const q = w.ledger.getQuote(p.paymentId);
    assert.match(q.boundGraphHash, /^[0-9a-f]{64}$/);
    // Rewrite the record to the shape the previous release stored.
    w.ledger.updateQuote(p.paymentId, { argsHash: COLLISION.legacy, boundGraphHash: undefined });
  }
  await w.restart();
  assert.equal(w.ledger.getQuote(honest.p.paymentId).boundGraphHash, undefined);

  const own = await call(w, "run_noodle", honest.paying(A));
  assert.equal(own.structuredContent.receipt.outcome, "succeeded", text(own));
  assert.deepEqual(pricedModels(w), ["c/cheap"]);

  // The legacy binding collides, so the priced estimate is what refuses the expensive graph.
  const r = await call(w, "run_noodle", colliding.paying(B));
  assertFullRefund(r, colliding.p);
  assert.match(text(r), /estimate exceeds this quote's budget\. No model work started\. The full deposit is being returned\. Request a new quote/);
  assert.deepEqual(pricedModels(w), ["c/cheap"], "the expensive graph never ran");
});

/* ---------------- settlement-3: a catalog price change between quote and run ---------------- */

test("a catalog price change between quote and paid run is honoured at the quoted terms: the quoted graph runs, charged no more than the deposit", async () => {
  // The caller changed nothing; only the catalog moved. Being accurate is the
  // operator's to own, so a rise far beyond the deposit still runs (the rise is
  // the operator's), and a fall runs at the lower actual cost.
  for (const modelPayment of ["api_key", null]) {
    for (const [what, perImage] of [["rise", 0.5], ["fall", 0.001]]) {
      const w = await world({ modelPayment });
      const args = { graph: WORKED_GRAPH, inputs: INPUTS };
      const { p, paying } = await quoteAndPay(w, args);
      const image = { ...WORKED_CATALOGS.image[0], pricing: { per_image: { "1024x1024": perImage }, currency: "USD" } };
      const refreshed = nanoGptMock({ catalogs: { ...WORKED_CATALOGS, image: [image] } });
      await fetchCatalogs(["image"], { baseUrl: w.baseUrl, fetch: refreshed.fetch, maxAgeMs: 0 });
      const r = await call(w, "run_noodle", paying());
      assert.equal(r.isError, undefined, `${modelPayment} ${what}: ${text(r)}`);
      assert.equal(r.structuredContent.receipt.outcome, "succeeded", `${modelPayment} ${what}: ${text(r)}`);
      assert.equal(w.mock.runs(), 1, `${modelPayment} ${what}: the model ran`);
      const settled = w.ledger.getQuote(p.paymentId).settlement;
      assert.equal(BigInt(settled.chargedYocto) + BigInt(settled.refundYocto), BigInt(p.amountYocto), "never more than the deposit");
      // The replay is the stored outcome, not a second run.
      assert.equal((await call(w, "run_noodle", paying())).structuredContent.receipt.outcome, "succeeded");
      assert.equal(w.mock.runs(), 1);
    }
  }
});

test("an honoured rise has no deposit-cap ceiling: a run that would now need a deposit above the server's maximum still runs, while a new quote for it is refused", async () => {
  // Owner decision (2026-12-14): refuse and refund in full only when the graph that would run
  // differs from the one quoted. This run used to be refunded in full, with a message that sent
  // the caller to a new quote that is then refused (DEPOSIT_TOO_HIGH). The deposit still caps the
  // charge; the rise is the operator's. --near-max-deposit-usd bounds new quotes, not paid ones.
  for (const modelPayment of ["api_key", null]) {
    const w = await world({ modelPayment });
    const args = { graph: WORKED_GRAPH, inputs: INPUTS };
    const { p, paying } = await quoteAndPay(w, args);
    const image = { ...WORKED_CATALOGS.image[0], pricing: { per_image: { "1024x1024": 5 }, currency: "USD" } };
    await fetchCatalogs(["image"], { baseUrl: w.baseUrl, fetch: nanoGptMock({ catalogs: { ...WORKED_CATALOGS, image: [image] } }).fetch, maxAgeMs: 0 });
    const fresh = await call(w, "run_noodle", args);
    assert.equal(fresh.isError, true, `${modelPayment}: a new quote is over the cap`);
    assert.match(text(fresh), /needs a \$\d+(\.\d+)? deposit; this server accepts at most \$2/);
    const r = await call(w, "run_noodle", paying());
    assert.equal(r.isError, undefined, `${modelPayment}: ${text(r)}`);
    assert.equal(r.structuredContent.receipt.outcome, "succeeded", `${modelPayment}: ${text(r)}`);
    assert.equal(w.mock.runs(), 1, `${modelPayment}: the quoted graph ran`);
    const settled = w.ledger.getQuote(p.paymentId).settlement;
    assert.equal(BigInt(settled.chargedYocto) + BigInt(settled.refundYocto), BigInt(p.amountYocto), "never more than the deposit");
  }
});

test("on a wallet-funded server an honoured rise beyond the whole deposit is funded up to today's deposit for the run", async () => {
  // This used to be refused by the quote's funding budget (the deposit), so the honest payer was
  // refunded and sent to a new quote. The wallet now funds the run up to what a quote for it holds today.
  const fundings = [];
  const w = await world({
    modelPayment: "wallet",
    fundRun: async (budget, execute) => { fundings.push(budget.maxUsd); return execute(); },
    rate: createNearRates({ nearUsd: "3.64", xnoUsd: "0.95", refreshMs: 0, fetch: async () => { throw new Error("offline"); } }),
  });
  const args = { graph: WORKED_GRAPH, inputs: INPUTS };
  const { p, paying } = await quoteAndPay(w, args);
  const image = { ...WORKED_CATALOGS.image[0], pricing: { per_image: { "1024x1024": 0.5 }, currency: "USD" } };
  await fetchCatalogs(["image"], { baseUrl: w.baseUrl, fetch: nanoGptMock({ catalogs: { ...WORKED_CATALOGS, image: [image] } }).fetch, maxAgeMs: 0 });
  const today = (await call(w, "run_noodle", args)).structuredContent.payment.depositUsd;
  assert.ok(Number(today) > Number(p.depositUsd));
  const r = await call(w, "run_noodle", paying());
  assert.equal(r.structuredContent.receipt.outcome, "succeeded", text(r));
  assert.equal(w.mock.runs(), 1);
  assert.deepEqual(fundings.map(Number), [Number(today)]);
  const settled = w.ledger.getQuote(p.paymentId).settlement;
  assert.equal(BigInt(settled.chargedYocto) + BigInt(settled.refundYocto), BigInt(p.amountYocto), "never more than the deposit");
});

test("an honoured rise the Nano wallet cannot fund is refunded in full before any model work, and says why", async () => {
  // The raised reservation must still fit the wallet after every obligation (run-funding.mjs).
  const pool = createRunFunding({ serial: (fn) => fn(), balance: async () => quotedRaw });
  let quotedRaw = 0n;
  const w = await world({
    modelPayment: "wallet", fundRun: pool.run,
    rate: createNearRates({ nearUsd: "3.64", xnoUsd: "0.95", refreshMs: 0, fetch: async () => { throw new Error("offline"); } }),
  });
  const { p, paying } = await quoteAndPay(w, { graph: WORKED_GRAPH, inputs: INPUTS });
  // Enough for the run as quoted, not for the run at today's price.
  quotedRaw = nearRunFundingBudget(w.ledger.getQuote(p.paymentId), { providerUsesWallet: true }).maxRaw;
  const image = { ...WORKED_CATALOGS.image[0], pricing: { per_image: { "1024x1024": 0.5 }, currency: "USD" } };
  await fetchCatalogs(["image"], { baseUrl: w.baseUrl, fetch: nanoGptMock({ catalogs: { ...WORKED_CATALOGS, image: [image] } }).fetch, maxAgeMs: 0 });
  const r = await call(w, "run_noodle", paying());
  assertFullRefund(r, p);
  assert.match(text(r), /cannot fund this run right now\. No model work started\. The full deposit is being returned/);
  assert.equal(w.ledger.getQuote(p.paymentId).notStarted, true, "the receipt says no model was paid");
  assert.equal(w.mock.runs(), 0);
});

test("a price rise the paid deposit still covers runs, in API-key and wallet funding alike, charged at actual cost + 20%", async () => {
  // A +1% chat price leaves the worked example's $0.03 deposit unchanged: a new
  // quote would ask for the same deposit, so refusing would only make the caller pay again.
  const fundings = [];
  for (const [modelPayment, fundRun, rate] of [
    ["api_key", null, null],
    ["wallet", async (budget, execute) => { fundings.push(budget.maxUsd); return execute(); },
      createNearRates({ nearUsd: "3.64", xnoUsd: "0.95", refreshMs: 0, fetch: async () => { throw new Error("offline"); } })],
  ]) {
    const w = await world({ modelPayment, fundRun, rate });
    const args = { graph: WORKED_GRAPH, inputs: INPUTS };
    const { p, paying } = await quoteAndPay(w, args);
    const q = w.ledger.getQuote(p.paymentId);
    assert.equal(q.depositUsd, "0.03");
    const chat = { ...WORKED_CATALOGS.chat[0], pricing: { ...WORKED_CATALOGS.chat[0].pricing, prompt: 0.101, completion: 0.303 } };
    const refreshed = nanoGptMock({ catalogs: { ...WORKED_CATALOGS, chat: [chat] } });
    await fetchCatalogs(["chat"], { baseUrl: w.baseUrl, fetch: refreshed.fetch, maxAgeMs: 0 });
    const r = await call(w, "run_noodle", paying());
    assert.equal(r.structuredContent.receipt.outcome, "succeeded", `${modelPayment}: ${text(r)}`);
    assert.equal(w.mock.runs(), 1, `${modelPayment}: the model ran`);
    const settled = w.ledger.getQuote(p.paymentId).settlement;
    assert.equal(BigInt(settled.chargedYocto) + BigInt(settled.refundYocto), BigInt(p.amountYocto), "never more than the deposit");
    assert.equal(BigInt(settled.feeYocto), BigInt(settled.costYocto) / 5n, "the usual 20% service fee");
  }
  assert.deepEqual(fundings, ["0.030000000"], "the wallet run is still funded within the quote's budget");
});

test("a catalog change to what binding writes in (a model's default output limit) runs the graph as quoted, lower or higher", async () => {
  // The quote priced, and told the caller, the output limit binding wrote in
  // from the catalog. The caller changed nothing, so the paid run is that same
  // graph: the quoted limit, not refused and not re-derived from today's catalog.
  const node = { id: "n1", type: "llm", fields: { model: "c/cheap", prompt: "Say hi" } };
  const args = { graph: { nodes: [node], links: [] }, inputs: {} };
  const withCap = (cap) => ({ chat: CHAT_CATALOGS.chat.map((m) => (m.id === "c/cheap" ? { ...m, max_output_tokens: cap } : m)) });
  for (const [quotedCap, laterCap, sent] of [[8192, 1000, 2000], [1000, 8192, 1000]]) {
    const w = await world({ catalogs: withCap(quotedCap), modelPayment: "api_key" });
    const { p, paying } = await quoteAndPay(w, args);
    assert.match(text(await call(w, "run_noodle", args)), new RegExp(`\\+ ${sent} output tokens`));
    const q = w.ledger.getQuote(p.paymentId);
    assert.deepEqual(q.catalogDefaults, [[0, { maxTokens: sent }]], "the quote keeps what binding wrote in, catalog data only");
    await fetchCatalogs(["chat"], { baseUrl: w.baseUrl, fetch: nanoGptMock({ catalogs: withCap(laterCap) }).fetch, maxAgeMs: 0 });
    const r = await call(w, "run_noodle", paying());
    assert.equal(r.structuredContent.receipt.outcome, "succeeded", `${quotedCap} -> ${laterCap}: ${text(r)}`);
    assert.deepEqual(w.mock.chatBodies().map((b) => b.max_tokens), [sent], `${quotedCap} -> ${laterCap}: the quoted limit is sent`);
    // A new quote binds today's default.
    assert.match(text(await call(w, "run_noodle", args)), new RegExp(`\\+ ${Math.min(2000, laterCap)} output tokens`));
  }
});

test("the quote keeps every field binding changed, not a fixed list: a default resolution written in, a duration clamped into range", () => {
  // Binding may write more than a default output limit or duration (a video
  // model's default resolution) and may clamp a value the caller set (a music
  // duration outside the model's range). Each must be put back before a paid
  // run, or a catalog change to it refuses an honest caller whose graph did not change.
  assert.equal(typeof catalogDefaultsOf, "function");
  const graph = { nodes: [
    { id: "v", type: "tvideo", fields: { model: "vid/one", prompt: "a boat" } },
    { id: "m", type: "music", fields: { model: "elevenlabs/music", prompt: "lofi", duration: "200" } },
    { id: "t", type: "text", fields: { text: "unchanged" } },
    { id: "n", type: "llm", fields: { model: "c/cheap", prompt: "hi", maxTokens: " 16 " } },
  ], links: [] };
  // What a binding with the catalog at quote time wrote (as pricing's binding does once merged).
  const bound = structuredClone(graph);
  Object.assign(bound.nodes[0].fields, { duration: "5", resolution: "720p" });
  bound.nodes[1].fields.duration = 120;
  bound.nodes[3].fields.maxTokens = 16;
  const defaults = catalogDefaultsOf(graph, bound);
  assert.deepEqual(defaults, [
    [0, { duration: "5", resolution: "720p" }],
    [1, { duration: 120 }, { duration: hashArgs("duration", "200") }],
    [3, { maxTokens: 16 }, { maxTokens: hashArgs("maxTokens", " 16 ") }],
  ], "the values binding wrote, and only a digest of what a set field held");
  const stored = JSON.parse(JSON.stringify(defaults)); // as read back from near-state.json

  // The same graph gets back exactly what was bound, whatever today's catalog would write.
  const again = withCatalogDefaults(graph, stored);
  assert.deepEqual(again.nodes.map((n) => n.fields), bound.nodes.map((n) => n.fields));
  assert.deepEqual(graph.nodes[1].fields.duration, "200", "the presented graph itself is not modified");

  // A graph that holds anything else in those fields is left alone: it is not the quoted graph.
  const other = structuredClone(graph);
  other.nodes[0].fields.resolution = "1080p";
  other.nodes[1].fields.duration = "300";
  other.nodes[3].fields.maxTokens = 11000;
  const kept = withCatalogDefaults(other, stored);
  assert.deepEqual(kept.nodes[0].fields, { ...other.nodes[0].fields, duration: "5" }, "only the field that was blank then and is blank now");
  assert.equal(kept.nodes[1].fields.duration, "300");
  assert.equal(kept.nodes[3].fields.maxTokens, 11000);

  // A damaged or hostile record changes nothing it should not.
  for (const bad of [null, "x", [[0, null]], [[99, { duration: 1 }]], [[1, { duration: 1 }, { duration: "nope" }]],
    JSON.parse(`[[0, { "__proto__": "720p", "a b": 1, "prompt": "${"x".repeat(33)}", "resolution": { "o": 1 } }]]`),
    [[3, { prompt: "y" }]]]) {
    assert.deepEqual(withCatalogDefaults(other, bad).nodes.map((n) => n.fields), other.nodes.map((n) => n.fields), JSON.stringify(bad));
  }
});

test("binding writes every model id of every node type as the engine sends it, and the quote's record keeps none of them", () => {
  // The engine sends a model id without surrounding spaces; pricing, the request
  // guard and the engine's own catalog lookups must all see that one id.
  const types = Object.keys(MODEL_ID_FIELDS);
  assert.ok(types.includes("tts") && types.includes("llm") && !types.includes("endpoint"), types.join(","));
  const graph = { nodes: types.map((type, i) => ({ id: "n" + i, type,
    fields: Object.fromEntries(MODEL_ID_FIELDS[type].map((k) => [k, `  acme/${type}-${k} `])) })), links: [] };
  const { graph: bound } = bindPaidGraph(graph, {});
  for (const [i, type] of types.entries()) {
    for (const k of MODEL_ID_FIELDS[type]) assert.equal(bound.nodes[i].fields[k], `acme/${type}-${k}`, `${type}.${k}`);
  }
  assert.equal(graph.nodes[0].fields.model, "  acme/llm-model ", "the presented graph itself is not modified");
  const kept = catalogDefaultsOf(graph, bound);
  assert.ok(kept.every(([i, values, digests]) => !MODEL_ID_FIELDS[graph.nodes[i].type].some((k) => k in values || (digests && k in digests))),
    JSON.stringify(kept).slice(0, 300));
  // The presented graph, given the record back, binds to the same ids again.
  assert.deepEqual(bindPaidGraph(withCatalogDefaults(graph, JSON.parse(JSON.stringify(kept))), {}).graph.nodes.map((n) => n.fields.model),
    bound.nodes.map((n) => n.fields.model));
});

test("a paid run binds the quoted graph from the stored record, also for a value the caller set that binding rewrote", async () => {
  const w = await world({ catalogs: CHAT_CATALOGS, modelPayment: "api_key" });
  const args = { graph: { nodes: [{ id: "n1", type: "llm", fields: { model: "c/cheap", prompt: "Say hi", maxTokens: "16" } }], links: [] }, inputs: {} };
  const { p, paying } = await quoteAndPay(w, args);
  assert.deepEqual(w.ledger.getQuote(p.paymentId).catalogDefaults, [[0, { maxTokens: 16 }, { maxTokens: hashArgs("maxTokens", "16") }]]);
  await w.restart();
  const r = await call(w, "run_noodle", paying());
  assert.equal(r.structuredContent.receipt.outcome, "succeeded", text(r));
  assert.deepEqual(w.mock.chatBodies().map((b) => b.max_tokens), [16]);
});

test("the stored catalog defaults fill only fields the presented graph leaves blank, and never stretch a different graph to fit", async () => {
  // Even with the argument binding defeated, a graph that sets its own limit is
  // not the quoted graph with the quoted default: it is refused, not rewritten.
  const w = await world({ catalogs: CHAT_CATALOGS, modelPayment: "api_key" });
  const A = { graph: { nodes: [{ id: "n1", type: "llm", fields: { model: "c/cheap", prompt: "Say hi" } }], links: [] }, inputs: {} };
  const B = { graph: { nodes: [{ id: "n1", type: "llm", fields: { model: "c/cheap", prompt: "Say hi", maxTokens: 11000 } }], links: [] }, inputs: {} };
  const { p, paying } = await quoteAndPay(w, A);
  w.ledger.updateQuote(p.paymentId, { argsHash: hashArgs("run_noodle", B) });
  const r = await call(w, "run_noodle", paying(B));
  assertFullRefund(r, p);
  assert.match(text(r), /not the workflow this quote priced/);
  assert.deepEqual(pricedModels(w), []);
});

/* ---------------- nothing is re-resolved from the network ---------------- */

test("a paid server never fetches a share link: what is quoted and what runs come from the arguments alone", async () => {
  const hits = [];
  const share = "https://nanoodle.com/#j=" + Buffer.from(JSON.stringify(WORKED_GRAPH)).toString("base64url");
  const gateFetch = (inner) => async (url, init) => {
    if (new URL(String(url)).host === "short.example") {
      hits.push(String(url));
      return new Response(null, { status: 302, headers: { location: share } });
    }
    return inner(url, init);
  };
  const w = await world({ gateFetch });
  for (const url of ["https://short.example/r##g=x", "https://short.example/r#x#g=y", "https://short.example/r"]) {
    const r = await call(w, "run_noodle", { url, inputs: INPUTS });
    assert.equal(r.isError, true, `${url}: ${text(r)}`);
    assert.equal(r.structuredContent?.payment, undefined);
  }
  assert.deepEqual(hits, [], "the server made no request for a link");
  assert.equal(w.ledger.quotes().length, 0);

  // A full share link still quotes and runs, decoded offline both times.
  const { paying } = await quoteAndPay(w, { url: share, inputs: INPUTS });
  const r = await call(w, "run_noodle", paying());
  assert.equal(r.structuredContent.receipt.outcome, "succeeded", text(r));
  assert.deepEqual(hits, []);
});
