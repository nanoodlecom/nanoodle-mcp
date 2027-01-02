/**
 * Custom graphs sold for Nano (NANOODLE_CUSTOM_RAILS=nano, stage S6), in process.
 *
 * The Nano gate sells run_noodle through the same sale core as NEAR, on
 * exact-1 terms: a quote of the most the models can cost + 20% in XNO at the
 * locked rate, plus a tag; a success charged its metered model cost + 20%; a
 * run that fails after billable steps ran charged their model cost with no
 * fee, with what they produced; a refund of everything paid when nothing
 * billable ran, the terms changed, or nobody claimed the paid quote by its run
 * deadline. Every figure on a receipt is raw that moved. These tests drive the
 * real gate, registry and owed-send journal against a fake Nano ledger
 * (receivable blocks in, transfers recorded) and an in-process NanoGPT
 * stand-in that bills per call (api_key) or per x402 invoice (wallet).
 * Offline: no network, no real keys, no funds.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { checkAddress, deriveAddress, derivePublicKey, deriveSecretKey } from "nanocurrency";
import { loadTools, computePrice } from "../src/tools.mjs";
import { createChargeGate } from "../src/gate.mjs";
import { createRailRouter } from "../src/rail-router.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { createProviderPayees } from "../src/provider-payees.mjs";
import { nanoFundingCoverage } from "../src/funding-liabilities.mjs";
import { pricedLines } from "../src/custom-workflow.mjs";
import { chargeOf, capNanoOf, saleEstimate, usdOfNano, customRailsSetting, TERMS } from "../src/sale/terms.mjs";
import { recentPaidWorkflowFailures, recentNanoExactSaleSignals } from "../src/operational-state.mjs";
import { nanoRollbackCheck } from "../scripts/rollback-check.mjs";
import { WORKED_CATALOGS, throwawayNearKey } from "./fixtures/near-fake-chain.mjs";
import { BEETLE_URL, QUAD_4K, beetleProvider } from "./fixtures/meshy-t3.mjs";

const GATE = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
const PAYER = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
const AUTHOR = "nano_3i1aq1cchnmbn9x5rsbap8b15akfh7wj7pwskuzi7ahz8oq6cobd99d4r3b7";
/** The stand-in provider's pay-to address: wallet mode pays its invoices there, and its refunds come back from it. */
const NANOGPT = "nano_3arg3asgtigae3xckabaaewkx3bzsh7nwz7jkmjos79ihyaxwphhm6qgjps4";
const FLASH = "z-ai/glm-5.3-flash", PRICEY = "pricey/model";
const CATALOGS = {
  chat: [...WORKED_CATALOGS.chat, { id: PRICEY, pricing: { prompt: 15, completion: 75, currency: "USD", unit: "per_million_tokens" }, max_output_tokens: 8000 }],
  image: WORKED_CATALOGS.image,
};
const REPLY = "A lighthouse at dawn, gold light on wet rocks";
/** 1 XNO = $0.5: the locked pair in nano-USD and raw. */
const XNO_USD = 0.5;
const PAIR = { usdNano: 500_000_000n, atomic: 10n ** 30n };
const rawOfUsd = (usd) => BigInt(Math.round(usd / XNO_USD * 1e9)) * 10n ** 21n;
const T0 = Date.parse("2026-12-15T12:00:00.000Z");
const text = (r) => (r.content || []).map((c) => c.text || "").join("\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * NanoGPT stand-in (as tests/near-failed-partial.test.mjs's): a chat call reports $0.00041
 * ($0.32 for PRICEY); a prompt holding FAIL is refused with HTTP 400 and costs nothing; one
 * holding NOPRICE answers without reporting a price.
 * Wallet mode (x-x402): each paid request gets an invoice first, its XNO at `invoiceXnoUsd(n)` for
 * the n-th invoice (the quote's $0.5 unless a test lets the price fall), paid to `payTo(n)` (NANOGPT
 * unless a test gives each invoice its own address). `hold`: a chat call waits for it.
 */
function provider() {
  const s = { billed: [], invoices: new Map(), sent: new Set(), seq: 0, chatRuns: 0, hold: null, flashPrompt: 0.1, invoiceXnoUsd: () => XNO_USD,
    payTo: () => NANOGPT };
  const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  const promptOf = (body) => JSON.stringify(body?.messages ?? body ?? "");
  async function chat(body, { wallet = false, invoiceUsd = null } = {}) {
    s.chatRuns++;
    if (s.hold) await s.hold;
    if (/FAIL/.test(promptOf(body))) return json(400, { error: { message: "stub: the model refused this prompt" } });
    const usd = invoiceUsd ?? (body?.model === PRICEY ? 0.32 : 0.00041);
    if (!wallet) s.billed.push({ kind: "chat", usd });
    if (/NOPRICE/.test(promptOf(body))) return json(200, { choices: [{ message: { content: REPLY } }] });
    return json(200, { choices: [{ message: { content: REPLY } }], x_nanogpt_pricing: { costUsd: usd } });
  }
  async function fetch(url, init = {}) {
    const u = new URL(String(url));
    const p = u.pathname + u.search, method = (init.method || "GET").toUpperCase();
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = null; }
    const headers = {};
    for (const [k, v] of new Headers(init.headers || {})) headers[k] = v;
    if (method === "GET") {
      if (p === "/api/v1/models?detailed=true") {
        return json(200, { data: CATALOGS.chat.map((m) => (m.id === FLASH ? { ...m, pricing: { ...m.pricing, prompt: s.flashPrompt } } : m)) });
      }
      if (p === "/api/v1/image-models") return json(200, { data: CATALOGS.image });
      if (/^\/api\/v1\/(video|decision|audio|3d)-models$/.test(u.pathname)) return json(200, { data: [] });
    }
    if (method === "POST" && p.startsWith("/api/x402/complete/")) {
      const inv = s.invoices.get(p.split("/").at(-1));
      if (!inv || !s.sent.has(inv.paymentId)) return json(402, { error: "fixture payment not settled" });
      return chat(inv.body, { wallet: true, invoiceUsd: inv.usd });
    }
    if (method === "POST" && p === "/api/v1/chat/completions") {
      if (headers["x-x402"] === "true") {
        if (/FAIL/.test(promptOf(body))) { s.chatRuns++; return json(400, { error: { message: "stub: the model refused this prompt" } }); }
        const usd = body?.model === PRICEY ? 0.32 : 0.00041;
        const paymentId = `inv-${++s.seq}`;
        s.invoices.set(paymentId, { paymentId, usd, body });
        const raw = BigInt(Math.round(usd / s.invoiceXnoUsd(s.seq) * 1e9)) * 10n ** 21n;
        return json(402, { accepts: [{ scheme: "nano", paymentId, payTo: s.payTo(s.seq),
          maxAmountRequired: raw.toString(), maxAmountRequiredUSD: String(usd) }] });
      }
      return chat(body);
    }
    return json(404, { error: `stub: no route for ${method} ${p}` });
  }
  return { s, fetch };
}

let realFetch, up;
before(() => {
  realFetch = globalThis.fetch;
  up = provider();
  globalThis.fetch = up.fetch; // the registry's catalog and model fetches read the global
});
after(() => { globalThis.fetch = realFetch; });

let worlds = 0, blocks = 0;
const hash = () => (++blocks).toString(16).toUpperCase().padStart(64, "0");

/**
 * A Nano gate over a fresh out dir and a fake ledger. `custom`: NANOODLE_CUSTOM_RAILS=nano.
 * `wallet`: the operator's Nano wallet pays the provider per invoice inside the quote's budget,
 * and reports each address it pays (ops.providerPayees), as src/wallet.mjs does.
 * `clock.at` is the gate's time; `ledger.receivable` the blocks waiting; `ledger.transfers` every send.
 * `gateOpts`: more createChargeGate options.
 */
async function world({ custom = true, wallet = false, dir = null, clock = { at: T0 }, ledger = null, tools = false, gateOpts = {} } = {}) {
  const out = dir ?? await mkdtemp(join(tmpdir(), "gate-custom-sale-"));
  const baseUrl = `https://custom-sale-${++worlds}.example`;
  const chain = ledger ?? { receivable: {}, transfers: [] };
  let pool = null, payment;
  // The wallet's own rule for telling the gate the provider addresses it pays (src/provider-payees.mjs), on the gate's clock.
  const payees = createProviderPayees({ now: () => clock.at });
  if (wallet) {
    let tail = Promise.resolve();
    const serial = (fn) => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };
    const BAL = 10n ** 36n;
    pool = createRunFunding({ serial, balance: async () => BAL, requireScope: true });
    payment = (invoice) => {
      const scope = pool.capture();
      return serial(() => {
        pool.authorize(scope, invoice, BAL);
        payees.note(invoice.payTo);
        up.s.sent.add(invoice.paymentId);
        up.s.billed.push({ kind: "invoice", usd: up.s.invoices.get(invoice.paymentId)?.usd ?? null });
      });
    };
  }
  if (tools) {
    await writeFile(join(out, "hello.json"), JSON.stringify({ v: 1, nodes: [
      { id: "n1", type: "text", x: 0, y: 0, fields: { text: "hi" } },
      { id: "n2", type: "llm", x: 0, y: 0, fields: { model: FLASH, maxTokens: 2000 } },
    ], links: [{ id: "l1", from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } }] }));
  }
  const registry = await loadTools({ dirs: tools ? [out] : [], apiKey: wallet ? null : "test-key", ...(wallet && { payment, remote: true }),
    baseUrl, outDir: join(out, "out"), publicBase: "http://127.0.0.1:1", log: () => {} });
  const logs = [], events = [];
  const gate = createChargeGate({
    address: GATE,
    ops: {
      rpc: async (body) => {
        if (body.action === "receivable") return { blocks: { ...chain.receivable } };
        if (body.action === "account_history") return { history: [] };
        throw new Error("unexpected rpc " + body.action);
      },
      transferOnce: async (to, amountRaw, { describe }) => { const h = hash(); chain.transfers.push({ to, amountRaw: String(amountRaw), describe, hash: h }); return h; },
      pocket: async () => {},
      ...(wallet && { providerPayees: (l) => payees.subscribe(l) }),
    },
    usd: 0.05, xnoUsd: XNO_USD, publicBase: "http://pay.test", pollMs: 10, waitMs: 300,
    stateFile: join(out, "gate-state.json"), now: () => clock.at,
    validate: (p) => registry.prepareCall(p),
    usage: (e, f) => events.push([e, f]), log: (l) => logs.push(l),
    ...(wallet && { fundRun: (terms, execute) => pool.run(terms, execute), fundDebited: pool.debited, fundOverBudget: pool.overBudget,
      fundRateMoved: pool.rateMoved }),
    ...(custom && { customWorkflows: true, catalogBase: baseUrl }),
    ...gateOpts,
  });
  await gate.resume();
  const wrapped = gate.wrapRegistry(registry);
  const state = async () => JSON.parse(await readFile(join(out, "gate-state.json"), "utf8"));
  return { gate, wrapped, callTool: wrapped.callTool, out, chain, clock, logs, events, state,
    /** The wallet pays a provider invoice to `a` with no run around it (it tells the gate as src/wallet.mjs does). */
    tellPayee: (a) => payees.note(a),
    /** The same out dir and ledger in a new process (the restart path). */
    restart: (o = {}) => world({ custom, wallet, dir: out, clock, ledger: chain, tools, gateOpts, ...o }) };
}

const run = (w, args) => w.callTool({ name: "run_noodle", arguments: args });
async function quote(w, args) {
  const q = await run(w, args);
  assert.ok(!q.isError, text(q));
  return q;
}
/** The caller's wallet sends the quoted amount; the gate sees it as a receivable block. */
async function pay(w, q, from = PAYER) {
  const x = q.structuredContent.x402;
  w.chain.receivable[hash()] = { amount: x.amountRaw, source: from };
  assert.equal(await w.gate.waitForPayment(x.paymentId, 5000), "paid");
  return x;
}
async function sent(w, n, ms = 5000) {
  const deadline = Date.now() + ms;
  while (w.chain.transfers.length < n && Date.now() < deadline) await sleep(5);
  assert.equal(w.chain.transfers.length, n, "transfers sent");
}
const saved = async (w, id) => (await w.state()).quotes.find((q) => q.id === id);

test("the shared Muse → Meshy workflow quotes, runs and settles the selected static 4K tier once", async (t) => {
  const stub = beetleProvider();
  t.mock.method(globalThis, "fetch", stub.fetch);
  const w = await world();
  try {
    const args = { url: BEETLE_URL, inputs: { "Concept prompt": "A teal beetle" } };
    const price = await w.callTool({ name: "price_noodle", arguments: args });
    assert.ok(!price.isError, text(price));
    assert.equal(price.structuredContent.price.maxUsd, "0.972");
    const q = await quote(w, args);
    assert.equal(q.structuredContent.price.maxUsd, "0.972");
    const id = q.structuredContent.x402.paymentId;
    assert.equal(w.gate.quote(id).checkout, undefined);
    assert.deepEqual(w.gate.quote(id, { checkout: true }).checkout,
      { exact: true, models: "0.81", fee: "0.162", total: "0.972", cap: "0.972", change: "0" });
    assert.deepEqual(stub.requests, []);
    const x = await pay(w, q);
    const paid = { ...args, _payment_id: x.paymentId };
    const res = await run(w, paid);
    assert.ok(!res.isError, text(res));
    const { receipt } = res.structuredContent;
    assert.equal(receipt.chargedRaw, String(rawOfUsd(0.972)));
    assert.equal(receipt.costRaw, String(rawOfUsd(0.81)));
    assert.equal(BigInt(receipt.changeRaw) + BigInt(receipt.chargedRaw), BigInt(x.amountRaw));
    await sent(w, 1);
    assert.equal(w.chain.transfers[0].amountRaw, receipt.changeRaw);
    assert.equal(stub.requests[0].prompt, "A teal beetle");
    assert.match(text(res), /\/out\/[^/\s]+\.glb\b/);
    assert.ok(!res.content.some(block => block.type === "image"), "do not inline the GLB as a picture");
    const { imageDataUrl, ...rest } = stub.requests[1];
    assert.match(imageDataUrl, /^data:image\/png;base64,/);
    assert.deepEqual(rest, { model: "meshy/t3-preview", ...QUAD_4K, enable_rigging: false, enable_animation: false });
    assert.match(text(await run(w, paid)), /\/out\/[^/\s]+\.glb\b/);
    assert.equal(stub.requests.length, 2);
  } finally { await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

test("a Meshy rejection returns the Muse result and charges just the generated image, with no fee", async (t) => {
  const stub = beetleProvider({ failMesh: true });
  t.mock.method(globalThis, "fetch", stub.fetch);
  const w = await world();
  try {
    const args = { url: BEETLE_URL };
    const x = await pay(w, await quote(w, args));
    const res = await run(w, { ...args, _payment_id: x.paymentId });
    const receipt = res.structuredContent?.receipt;
    assert.equal(receipt?.kind, "failed_partial", text(res));
    assert.match(text(res), /partial: Image: .*\.png/);
    assert.equal(receipt.chargedRaw, String(rawOfUsd(0.01)));
    assert.equal(receipt.feeRaw, "0");
    await sent(w, 1);
    assert.equal(BigInt(w.chain.transfers[0].amountRaw) + rawOfUsd(0.01), BigInt(x.amountRaw));
  } finally { await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

/** text → an llm. `maxTokens` 2000 bounds FLASH above the $0.00041 it reports. */
function oneStep({ model = FLASH, maxTokens = 2000, system = "Write one line." } = {}) {
  return { v: 1, nodes: [
    { id: "t", type: "text", name: "Topic", fields: { text: "" } },
    { id: "a", type: "llm", name: "Essay", fields: { model, maxTokens, system } },
  ], links: [{ id: "l1", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } }] };
}
/** text → PRICEY ($0.32) → an llm told to fail: the second fails after the first was billed. */
function failAfter() {
  return { v: 1, nodes: [
    { id: "t", type: "text", name: "Topic", fields: { text: "" } },
    { id: "a", type: "llm", name: "Essay", fields: { model: PRICEY, maxTokens: 4000, system: "Write at length." } },
    { id: "b", type: "llm", name: "Critic", fields: { model: FLASH, maxTokens: 50, system: "FAIL on purpose." } },
  ], links: [
    { id: "l1", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } },
    { id: "l2", from: { node: "a", port: "text" }, to: { node: "b", port: "prompt" } },
  ] };
}
const ARGS = { graph: oneStep(), inputs: { Topic: "a lighthouse" } };

test("a custom graph: quote at E + 20% in XNO plus a tag, paid by amount, run, charged its model cost + 20%, the rest returned (api_key and wallet)", async () => {
  for (const wallet of [false, true]) {
    const w = await world({ wallet });
    try {
      const q = await quote(w, ARGS);
      const sc = q.structuredContent, body = text(q);
      // The same estimate the sale core gives NEAR for this graph (parity across rails).
      const computed = await computePrice(ARGS, { baseUrl: "https://parity.example", allowShortLinks: false, requireFreshCatalogs: true, paid: true });
      const est = saleEstimate(pricedLines(computed.pricing));
      assert.equal(sc.terms, TERMS.EXACT);
      assert.equal(sc.price.maxUsd, usdOfNano(capNanoOf(est.estimateNano)));
      assert.equal(sc.price.estimatedCost.usd, usdOfNano(est.estimateNano));
      assert.equal(sc.price.onFailure, "model cost of the steps that ran, no fee");
      const capRaw = BigInt(sc.payment.maxChargeRaw), amount = BigInt(sc.x402.amountRaw);
      assert.equal(capRaw, (capNanoOf(est.estimateNano) * PAIR.atomic + PAIR.usdNano - 1n) / PAIR.usdNano, "the cap at the locked rate, rounded up");
      assert.ok(amount > capRaw && amount % 10n ** 22n === 0n, "the amount is on the grain grid above the cap: the tag always comes back");
      assert.equal(BigInt(sc.payment.tagRaw), amount - ((capRaw + 10n ** 22n - 1n) / 10n ** 22n) * 10n ** 22n);
      assert.match(body, /^PAYMENT REQUIRED \(Nano \(XNO\)\)\. Send exactly [\d.]+ XNO to nano_1qs6/);
      assert.match(body, /You pay the model cost this run actually uses plus a 20% service fee, never more than \$/);
      assert.match(body, /If the run fails after some steps ran, you pay only those steps' model cost, with no service fee, and you receive what they produced\./);
      assert.match(body, /Rate locked at \$0\.5 per XNO until 12:15 UTC\./);
      assert.match(body, /This call is done — hang up\./);
      assert.doesNotMatch(body, /deposit \(exactly|payment is refunded automatically/, "not the saved tools' deposit words");
      const rec0 = await saved(w, sc.x402.paymentId);
      assert.deepEqual([rec0.tool, rec0.status, rec0.sale.terms, rec0.sale.capRaw, rec0.sale.runBy], ["run_noodle", "pending", "exact-1", capRaw.toString(), T0 + 30 * 60_000]);

      const x = await pay(w, q);
      const billed0 = up.s.billed.length;
      const res = await run(w, { ...ARGS, _payment_id: x.paymentId });
      assert.equal(res.isError, undefined, text(res));
      assert.ok(text(res).includes(REPLY));
      const M = 410_000n, { costAtomic, chargedAtomic } = chargeOf(M, PAIR);
      const change = amount - chargedAtomic;
      await sent(w, 1);
      assert.deepEqual(w.chain.transfers.map((t) => [t.to, t.amountRaw, t.describe]), [[PAYER, change.toString(), "change:"]]);
      // Every figure on the receipt is raw that moved.
      const receipt = res.structuredContent.receipt;
      assert.deepEqual([receipt.paidRaw, receipt.chargedRaw, receipt.costRaw, receipt.changeRaw],
        [amount.toString(), chargedAtomic.toString(), costAtomic.toString(), change.toString()]);
      assert.equal(BigInt(receipt.chargedRaw) + BigInt(receipt.changeRaw), amount);
      assert.equal(BigInt(receipt.feeRaw), chargedAtomic - costAtomic);
      assert.match(text(res), /plus the 20% service fee/);
      // The result's cost line states the model cost as the receipt does, not rounded to $0.0004 beside it (S10 9.4).
      assert.ok(text(res).includes("the model cost this run used, $0.00041 ("), text(res).slice(-900));
      assert.deepEqual(res.content.filter((c) => c.type === "text" && c.text.startsWith("cost: ")).map((c) => c.text), ["cost: $0.00041"]);
      assert.equal(up.s.billed.length - billed0, 1, "one model call");
      const rec = await saved(w, x.paymentId);
      assert.deepEqual([rec.settled, rec.settleReceipt.kind, rec.settleReceipt.change, rec.sale.outcome, rec.result], [true, "success", change.toString(), "succeeded", null]);
      const cov = nanoFundingCoverage({ quotes: (await w.state()).quotes, owed: (await w.state()).owed });
      assert.deepEqual([cov.missing, cov.mismatch, cov.unresolvedQuotes.size], [false, false, 0]);
      // A replay answers the same result and moves nothing.
      const runs = up.s.chatRuns;
      const again = await run(w, { ...ARGS, _payment_id: x.paymentId });
      assert.equal(text(again), text(res));
      assert.equal(up.s.chatRuns, runs);
      assert.equal(w.chain.transfers.length, 1);
      // After a restart the text is not retained (never written to disk) and nothing runs or moves again.
      await w.gate.stop();
      const n = await w.restart();
      try {
        const later = await run(n, { ...ARGS, _payment_id: x.paymentId });
        assert.equal(later.isError, true);
        assert.match(text(later), /finished and its payment was settled before the server restarted/);
        assert.match(text(later), /Receipt: you sent/);
        assert.equal(up.s.chatRuns, runs);
        assert.equal(n.chain.transfers.length, 1);
      } finally { await n.gate.stop(); }
    } finally { await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
  }
});

test("a failure after a billable step: failed_partial, charged that step's model cost with no fee, its output delivered, the rest returned as change (api_key and wallet)", async () => {
  for (const wallet of [false, true]) {
    const w = await world({ wallet });
    try {
      const args = { graph: failAfter(), inputs: { Topic: "anything" } };
      const q = await quote(w, args);
      const x = await pay(w, q);
      const amount = BigInt(x.amountRaw);
      const res = await run(w, { ...args, _payment_id: x.paymentId });
      const charged = (320_000_000n * PAIR.atomic + PAIR.usdNano - 1n) / PAIR.usdNano;
      assert.equal(res.isError, true);
      const body = text(res);
      assert.match(body, /^The run failed at "Critic"\. What the finished steps produced is below\./, body);
      assert.ok(body.includes(REPLY), "the finished step's output is delivered");
      assert.match(body, /Details: /);
      assert.match(body, /Charged [\d.]+ XNO: the model cost of the steps that ran, \$0\.32, with no service fee\./);
      assert.ok(body.indexOf(REPLY) < body.indexOf("Receipt: you sent"), "outputs first, the receipt last");
      // Design 4.6, as NEAR says it: what each step costs and why, before the receipt, and the estimate's error.
      // The first line says the caller pays only the model cost with no service fee; the breakdown only lists it (S10 9.1).
      const steps = 'The model cost of the steps that ran: "Essay" $0.32. "Critic" was refused by the provider, so it costs you nothing.';
      assert.ok(body.includes(steps), body.slice(0, 2000));
      assert.equal(body.split("You pay only the model cost of the steps that ran").length, 2, "said once");
      assert.match(body, /The steps that ran cost \$0\.32 in models, more than the \$[\d.]+ we quoted as the most this graph's models can cost\. That is our estimate's error/);
      assert.ok(body.indexOf(REPLY) < body.indexOf(steps) && body.indexOf(steps) < body.indexOf("Receipt: you sent"));
      const receipt = res.structuredContent.receipt;
      assert.deepEqual(receipt.nodes, [{ nodeId: "a", name: "Essay", usd: "0.32", basis: "reported" },
        { nodeId: "b", name: "Critic", usd: "0", basis: "provider_refused", code: "http" }]);
      assert.deepEqual([receipt.kind, receipt.chargedRaw, receipt.feeRaw, receipt.changeRaw],
        ["failed_partial", charged.toString(), "0", (amount - charged).toString()]);
      await sent(w, 1);
      assert.deepEqual(w.chain.transfers.map((t) => [t.to, t.amountRaw, t.describe]), [[PAYER, (amount - charged).toString(), "change:"]]);
      // Design 4.5: settled, kind failed_partial, no take, no refund, the text in memory only.
      const rec = await saved(w, x.paymentId);
      assert.deepEqual([rec.status, rec.settled, rec.settleReceipt.kind, rec.settleReceipt.take, rec.settleReceipt.author, rec.result, rec.error, rec.sale.outcome],
        ["paid", true, "failed_partial", "0", false, null, null, "failed_partial"]);
      assert.equal(JSON.stringify(await w.state()).includes(REPLY), false, "no output text on disk");
      const st = await w.state();
      const cov = nanoFundingCoverage({ quotes: st.quotes, owed: st.owed });
      assert.deepEqual([cov.missing, cov.mismatch, cov.unresolvedQuotes.size], [false, false, 0]);
      assert.equal(recentPaidWorkflowFailures({ nano: st, near: { quotes: {} } }, T0 + 1000).nano, 1, "a failed_partial run is a failed run");
      // The stand-in bills PRICEY $0.32, above the most its 4000 tokens are priced to cost: an overrun,
      // the estimator's error, which the operator's check counts (the charge stays within the cap).
      const signals = recentNanoExactSaleSignals({ nano: st }, T0 + 1000);
      assert.deepEqual([signals.seen, signals.overruns, signals.limitStops], [true, 1, 0]);
      // In this process the replay repeats the outputs and receipt; after a restart it says they were not kept.
      const runs = up.s.chatRuns;
      assert.equal(text(await run(w, { ...args, _payment_id: x.paymentId })), body);
      await w.gate.stop();
      const n = await w.restart();
      try {
        const later = await run(n, { ...args, _payment_id: x.paymentId });
        assert.match(text(later), /^This run failed after some steps ran\. What they produced was not retained across a server restart/);
        assert.match(text(later), /with no service fee/);
        // The steps are still explained; their names were the caller's text and were not kept.
        assert.ok(text(later).includes("The model cost of the steps that ran: step a $0.32. Step b was refused by the provider, so it costs you nothing."), text(later).slice(0, 1500));
        assert.equal(up.s.chatRuns, runs);
        assert.equal(n.chain.transfers.length, 1);
      } finally { await n.gate.stop(); }
    } finally { await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
  }
});

test("a failed_partial step that reported no price is charged at our own estimate, never called the provider's price, and its reply says why", async () => {
  const w = await world();
  try {
    const graph = failAfter();
    graph.nodes[1] = { id: "a", type: "llm", name: "Essay", fields: { model: FLASH, maxTokens: 2000, system: "NOPRICE please." } };
    const args = { graph, inputs: { Topic: "anything" } };
    const q = await quote(w, args);
    const x = await pay(w, q);
    const res = await run(w, { ...args, _payment_id: x.paymentId });
    assert.equal(res.isError, true);
    const body = text(res);
    const nodes = res.structuredContent.receipt.nodes;
    assert.equal(nodes.length, 2);
    assert.deepEqual([nodes[0].nodeId, nodes[0].name, nodes[0].basis], ["a", "Essay", "bound"]);
    assert.ok(body.includes(`The model cost of the steps that ran: the provider reported no price for "Essay", so it is charged at our own estimate, the most it can cost, $${nodes[0].usd}. "Critic" was refused by the provider, so it costs you nothing.`),
      body.slice(0, 2000));
    assert.doesNotMatch(body, /our estimate's error/, "a bound step is within the estimate");
  } finally { await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

test("wallet mode: a step stopped because the XNO price fell after the quote is said as that, not as our estimate, and is not counted as the estimator's", async () => {
  const w = await world({ wallet: true });
  try {
    // Two steps: the first is paid at the quote's rate; by the second, XNO has fallen to a fiftieth of it.
    const graph = { v: 1, nodes: [
      { id: "t", type: "text", name: "Topic", fields: { text: "" } },
      { id: "a", type: "llm", name: "Draft", fields: { model: FLASH, maxTokens: 2000, system: "Write one line." } },
      { id: "b", type: "llm", name: "Polish", fields: { model: FLASH, maxTokens: 2000, system: "Write one more line." } },
    ], links: [
      { id: "l1", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } },
      { id: "l2", from: { node: "a", port: "text" }, to: { node: "b", port: "prompt" } },
    ] };
    const args = { graph, inputs: { Topic: "anything" } };
    const q = await quote(w, args);
    const x = await pay(w, q);
    const first = up.s.seq;
    up.s.invoiceXnoUsd = (n) => (n > first + 1 ? XNO_USD / 50 : XNO_USD);
    const res = await run(w, { ...args, _payment_id: x.paymentId });
    up.s.invoiceXnoUsd = () => XNO_USD;
    assert.equal(res.isError, true);
    const body = text(res);
    assert.match(body, /^We stopped this run before "Polish": the XNO this server pays its models with fell in price after your quote, so the XNO the quote set aside for this run's models could no longer pay for that step, and it was not run\. That is on us, not on what you were quoted\. You pay only the model cost of the steps that finished, \$0\.00041, with no service fee/, body.slice(0, 800));
    assert.doesNotMatch(body, /Our estimate was too low/);
    // The details and the breakdown say the same (S10 9.2): not "its payment to the model provider did
    // not complete" (a provider failure) or "stopped at this quote's limit" (the limit was not reached).
    assert.ok(body.includes('Details: "Polish" was not run: its price fitted this quote in dollars, but the XNO set aside for this ' +
      "run's models no longer covered it after the XNO price fell, so it was never paid for or sent."), body.slice(0, 1500));
    assert.ok(body.includes('"Polish" was not run, because the XNO this server pays its models with fell in price after your quote, so it costs you nothing.'), body.slice(0, 1500));
    assert.doesNotMatch(body, /payment to the model provider did not complete|stopped at this quote's limit/);
    assert.ok(w.logs.some((l) => l.includes("shown to the caller as the XNO price fall that stopped it")), "the operator log keeps the step's own error");
    const rec = await saved(w, x.paymentId);
    assert.deepEqual([rec.settleReceipt.kind, rec.settleReceipt.limitHit], ["failed_partial", { nodeId: "b", rateMoved: true }]);
    const signals = recentNanoExactSaleSignals({ nano: await w.state() }, T0 + 1000);
    assert.deepEqual([signals.limitStops, signals.rateStops, signals.overruns], [0, 1, 0], "not the estimator's alert");

    // The first step refused the same way: nothing billable ran, so everything comes back, said the same way.
    const q2 = await quote(w, ARGS);
    const x2 = await pay(w, q2);
    up.s.invoiceXnoUsd = () => XNO_USD / 50;
    const res2 = await run(w, { ...ARGS, _payment_id: x2.paymentId });
    up.s.invoiceXnoUsd = () => XNO_USD;
    assert.match(text(res2), /^We stopped this run before "Essay": the XNO this server pays its models with fell in price after your quote, .* That is on us, not on what you were quoted\. No step that ran costs you anything, so nothing is charged and everything you sent is being returned\./, text(res2).slice(0, 800));
  } finally { up.s.invoiceXnoUsd = () => XNO_USD; await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

test("a custom quote states its run deadline, what other amounts come to, and what its amount is worth; its watch states the deadline once paid; a refund says everything sent", async () => {
  const w = await world();
  try {
    const q = await quote(w, ARGS);
    const body = text(q), x = q.structuredContent.x402;
    assert.ok(body.includes("This quote expires in about 15 minutes (2026-12-15T12:15:00.000Z). Once paid, it must be started by 2026-12-15T12:30:00.000Z: " +
      "if it is not, it does not run and everything you sent is refunded automatically."), body.slice(-900));
    assert.ok(body.includes("Send exactly this amount, in one transfer: less than 0.00000001 XNO over it still pays it, and that extra is kept; " +
      "any other amount, or a second transfer, is not this payment. Such a send is not returned automatically (contact the operator to recover it), " +
      "and an amount off by even 0.00000001 XNO may pay another caller's quote instead."), body.slice(-900));
    // The amount is the cap plus the tag: worth a little more than the cap, at the locked $0.5.
    assert.equal(x.amountUsd, Number(BigInt(x.amountRaw) / 10n ** 21n) * 0.5 / 1e9);
    assert.ok(x.amountUsd > Number(q.structuredContent.price.maxUsd));
    assert.equal(w.gate.quote(x.paymentId).usd, x.amountUsd, "the pay page shows the same");
    assert.equal(w.gate.quote(x.paymentId).next, undefined);
    await pay(w, q);
    assert.match(w.gate.quote(x.paymentId).next, /^Payment received — .* If it is not started by 2026-12-15T12:30:00\.000Z, everything you sent is refunded automatically\.$/);
    // A saved tool's quote keeps its deposit and its words (the flag-off test pins it byte for byte); the
    // refund sentences' wording is tested in tests/sale-terms.test.mjs (everythingSentWords).
  } finally { await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

// A pending watch alone cannot tell whether the gate recognized a refund
// or the mock ledger has yet to be scanned. Wait for the gate's decision
// for this quote before checking its public status or advancing the clock.
async function observedPayment(ctx, w, id) {
  await ctx.waitFor(() => {
    const refund = w.logs.some(line => line.includes(`is its refund to this wallet, not the payment of quote ${id}`));
    const paid = w.events.some(([event, fields]) => event === "paid" && fields.paymentId === id);
    assert.ok(refund || paid, `gate has not classified the mock transfer for ${id}`);
  }, { interval: 5, timeout: 5000 });
  return w.gate.waitForPayment(id, 300);
}

test("wallet mode: the model provider's refund to the wallet never pays a quote, names a payer or is sent on as a late payment's refund, before or after a restart", async (ctx) => {
  const clock = { at: T0 };
  const w = await world({ wallet: true, clock });
  let n = null;
  try {
    // A paid run: the wallet pays the provider's invoice, so its address is known (the wallet reports it).
    const q0 = await quote(w, ARGS);
    const x0 = await pay(w, q0);
    assert.equal((await run(w, { ...ARGS, _payment_id: x0.paymentId })).isError, undefined);
    await sent(w, 1);
    // The provider sends back an invoice's unused amount, and it lands in an open quote's amount range
    // (the quote's own grain, a few raw over): the quote stays unpaid and no payer is named.
    const q = await quote(w, ARGS);
    const x = q.structuredContent.x402;
    w.chain.receivable[hash()] = { amount: (BigInt(x.amountRaw) + 4321n).toString(), source: NANOGPT };
    assert.equal(await observedPayment(ctx, w, x.paymentId), "pending");
    assert.deepEqual([(await saved(w, x.paymentId)).status, (await saved(w, x.paymentId)).source], ["pending", null]);
    assert.ok(w.logs.some((l) => l.includes(`is its refund to this wallet, not the payment of quote ${x.paymentId}`)), w.logs.join("\n"));
    assert.deepEqual((await w.state()).providerSources, [NANOGPT], "kept for a restart");
    // A restart: the wallet has paid nobody in this process, and the provider is still known from the file.
    await w.gate.stop();
    n = await w.restart();
    assert.equal(await observedPayment(ctx, n, x.paymentId), "pending");
    // The payer's own exact send pays it, and the change goes back to the payer, never to the provider.
    const paid = await pay(n, q);
    const res = await run(n, { ...ARGS, _payment_id: paid.paymentId });
    assert.equal(res.isError, undefined, text(res));
    await sent(n, 2);
    assert.deepEqual([n.chain.transfers[1].to, n.chain.transfers[1].describe], [PAYER, "change:"]);
    assert.equal((await saved(n, x.paymentId)).source, PAYER);
    // A provider refund on an expired quote's amount is not a late payment: nothing is sent back to the provider.
    const qe = await quote(n, ARGS);
    clock.at = T0 + 16 * 60_000;
    const xe = qe.structuredContent.x402;
    n.chain.receivable[hash()] = { amount: xe.amountRaw, source: NANOGPT };
    assert.equal(await observedPayment(ctx, n, xe.paymentId), "expired");
    assert.equal((await saved(n, xe.paymentId)).payHash, null);
    // And a paid-looking quote past its run deadline is not refunded to the provider either.
    clock.at = T0 + 60 * 60_000;
    await n.gate.sweepSales();
    await sleep(100);
    assert.equal(n.chain.transfers.length, 2, "nothing went to the provider");
    assert.ok(n.chain.transfers.every((t) => t.to !== NANOGPT));
  } finally {
    await w.gate.stop(); if (n) await n.gate.stop();
    await rm(w.out, { recursive: true, force: true });
  }
});

test("wallet mode: a provider that gives each invoice its own address: each one's refund is known, after a restart too, for a day after it was paid", async (ctx) => {
  const clock = { at: T0 };
  const addr = (i) => deriveAddress(derivePublicKey(deriveSecretKey("7".repeat(64), i)), { useNanoPrefix: true });
  up.s.payTo = (n) => addr(n);
  const w = await world({ wallet: true, clock });
  let n = null;
  try {
    const first = up.s.seq + 1;
    for (let i = 0; i < 3; i++) {
      const x = await pay(w, await quote(w, ARGS));
      assert.equal((await run(w, { ...ARGS, _payment_id: x.paymentId })).isError, undefined);
    }
    assert.equal((await w.state()).providerSources.length, 3);
    await w.gate.stop();
    n = await w.restart();
    // The first invoice's address refunds onto an open quote's amount after the restart: not its payment.
    const q = await quote(n, ARGS);
    const x = q.structuredContent.x402;
    n.chain.receivable[hash()] = { amount: x.amountRaw, source: addr(first) };
    assert.equal(await observedPayment(ctx, n, x.paymentId), "pending");
    // A day after it was last paid, an address is the provider's no longer (refunds come within minutes).
    clock.at = T0 + 25 * 60 * 60_000;
    const q2 = await quote(n, ARGS);
    n.chain.receivable[hash()] = { amount: q2.structuredContent.x402.amountRaw, source: addr(first + 1) };
    assert.equal(await observedPayment(ctx, n, q2.structuredContent.x402.paymentId), "paid");
  } finally {
    up.s.payTo = () => NANOGPT;
    await w.gate.stop(); if (n) await n.gate.stop();
    await rm(w.out, { recursive: true, force: true });
  }
});

/** A well-formed Nano address for public key `i` (checksummed; nothing holds its key). */
const fakeAccount = (i) => deriveAddress(i.toString(16).padStart(64, "0"), { useNanoPrefix: true });

test("wallet mode: each provider refund address is written with when it was last paid; a restart keeps that time, not its own; an S6 file still reads; the flag off reads none", async (ctx) => {
  const clock = { at: T0 };
  const addr = (i) => deriveAddress(derivePublicKey(deriveSecretKey("8".repeat(64), i)), { useNanoPrefix: true });
  up.s.payTo = (n) => addr(n);
  const w = await world({ wallet: true, clock });
  const restarted = [];
  try {
    const first = up.s.seq + 1;
    const x = await pay(w, await quote(w, ARGS));
    assert.equal((await run(w, { ...ARGS, _payment_id: x.paymentId })).isError, undefined);
    let s = await w.state();
    // `providerSources` stays the list of addresses (what an S6 release reads), `providerSourcesAt` beside it.
    assert.deepEqual([s.providerSources, s.providerSourcesAt], [[addr(first)], [T0]]);

    // 23 hours later the server restarts: the address keeps T0, so an hour after that it is no longer
    // the provider's. Before, a restart stamped every address with its own time and kept it a day more.
    clock.at = T0 + 23 * 60 * 60_000;
    await w.gate.stop();
    const n = await w.restart();
    restarted.push(n);
    const q = await quote(n, ARGS);
    n.chain.receivable[hash()] = { amount: q.structuredContent.x402.amountRaw, source: addr(first) };
    assert.equal(await observedPayment(ctx, n, q.structuredContent.x402.paymentId), "pending", "within its day: the provider's refund");
    assert.deepEqual((await n.state()).providerSourcesAt, [T0], "the restart did not restamp it");
    clock.at = T0 + 24 * 60 * 60_000 + 60_000;
    const q2 = await quote(n, ARGS);
    n.chain.receivable[hash()] = { amount: q2.structuredContent.x402.amountRaw, source: addr(first) };
    assert.equal(await observedPayment(ctx, n, q2.structuredContent.x402.paymentId), "paid", "past its day: a payment like any other");
    s = await n.state();
    assert.deepEqual([s.providerSources, s.providerSourcesAt], [undefined, undefined], "an address past its day is not written");
    await n.gate.stop();

    // An S6 file (addresses only, no times): each counts its day from the restart, as it did there.
    const file = JSON.parse(await readFile(join(w.out, "gate-state.json"), "utf8"));
    await writeFile(join(w.out, "gate-state.json"), JSON.stringify({ ...file, providerSources: [fakeAccount(7)] }));
    clock.at = T0 + 30 * 60 * 60_000;
    const n2 = await w.restart();
    restarted.push(n2);
    const q3 = await quote(n2, ARGS);
    n2.chain.receivable[hash()] = { amount: q3.structuredContent.x402.amountRaw, source: fakeAccount(7) };
    assert.equal(await observedPayment(ctx, n2, q3.structuredContent.x402.paymentId), "pending");
    s = await n2.state();
    assert.deepEqual([s.providerSources, s.providerSourcesAt], [[fakeAccount(7)], [T0 + 30 * 60 * 60_000]]);
    await n2.gate.stop();

    // The flag off: the file's addresses are not read, so a send from one is matched as it was before
    // the flag existed (here, on a saved tool's quote), and the next write leaves them out.
    const off = await w.restart({ custom: false, tools: true });
    restarted.push(off);
    const t = await off.callTool({ name: "hello", arguments: {} });
    off.chain.receivable[hash()] = { amount: t.structuredContent.x402.amountRaw, source: fakeAccount(7) };
    assert.equal(await observedPayment(ctx, off, t.structuredContent.x402.paymentId), "paid");
    s = await off.state();
    assert.deepEqual([s.providerSources, s.providerSourcesAt], [undefined, undefined]);
  } finally {
    up.s.payTo = () => NANOGPT;
    await w.gate.stop(); for (const r of restarted) await r.gate.stop();
    await rm(w.out, { recursive: true, force: true });
  }
});

test("wallet mode: an address the wallet keeps paying stays the provider's for a day after its latest payment, and that time is written at once, so a crash before the next write keeps it", async (ctx) => {
  const clock = { at: T0 };
  const w = await world({ wallet: true, clock });
  const restarted = [];
  try {
    const x0 = await pay(w, await quote(w, ARGS));
    assert.equal((await run(w, { ...ARGS, _payment_id: x0.paymentId })).isError, undefined);
    assert.deepEqual((await w.state()).providerSourcesAt, [T0]);
    // 20 hours later the wallet pays the same provider address again. Before, the wallet told the gate
    // about an address once per process, so the gate kept T0 and forgot the provider 24 hours after it.
    clock.at = T0 + 20 * 60 * 60_000;
    const x1 = await pay(w, await quote(w, ARGS));
    assert.equal((await run(w, { ...ARGS, _payment_id: x1.paymentId })).isError, undefined);
    clock.at = T0 + 25 * 60 * 60_000;
    const q = await quote(w, ARGS);
    w.chain.receivable[hash()] = { amount: q.structuredContent.x402.amountRaw, source: NANOGPT };
    assert.equal(await observedPayment(ctx, w, q.structuredContent.x402.paymentId), "pending", "the provider's refund, within a day of its latest invoice");
    assert.deepEqual((await w.state()).providerSourcesAt, [T0 + 20 * 60 * 60_000]);

    await w.gate.stop();

    // A server with nothing else to write: the wallet pays the provider at T0 and again at T0+20h, and
    // the process dies before any other write. The gate wrote the new time itself, so the restart keeps it.
    clock.at = T0;
    const v = await world({ wallet: true, clock });
    restarted.push(v);
    v.tellPayee(NANOGPT);
    const written = async (at) => {
      const deadline = Date.now() + 5000;
      let s = null;
      while (Date.now() < deadline) {
        s = await v.state().catch(() => null);
        if (s?.providerSourcesAt?.[0] === at) break;
        await sleep(5);
      }
      return s?.providerSourcesAt ?? null;
    };
    assert.deepEqual(await written(T0), [T0]);
    clock.at = T0 + 30 * 60_000;
    v.tellPayee(NANOGPT);
    assert.deepEqual(await written(T0), [T0], "paid again within the hour: not told again, nothing written");
    clock.at = T0 + 20 * 60 * 60_000;
    v.tellPayee(NANOGPT);
    assert.deepEqual(await written(T0 + 20 * 60 * 60_000), [T0 + 20 * 60 * 60_000], "written without waiting for an unrelated write");
    const quotesBefore = (await v.state()).quotes.length;
    await v.gate.stop();
    assert.equal(quotesBefore, 0, "no quote: nothing else asked for a write");
    clock.at = T0 + 25 * 60 * 60_000;
    const n = await v.restart();
    restarted.push(n);
    const q2 = await quote(n, ARGS);
    n.chain.receivable[hash()] = { amount: q2.structuredContent.x402.amountRaw, source: NANOGPT };
    assert.equal(await observedPayment(ctx, n, q2.structuredContent.x402.paymentId), "pending");
  } finally {
    await w.gate.stop(); for (const r of restarted) await r.gate.stop();
    await rm(w.out, { recursive: true, force: true });
    for (const r of restarted) await rm(r.out, { recursive: true, force: true });
  }
});

test("wallet mode: every provider address within its day is written, up to 4,096, oldest first, and read back with its own time", async (ctx) => {
  const clock = { at: T0 };
  const w = await world({ wallet: true, clock });
  let n = null;
  try {
    // A file as a busy server leaves it: 4,200 invoices in the last 70 minutes, each to its own address.
    await quote(w, ARGS);
    await w.gate.stop();
    const addrs = Array.from({ length: 4200 }, (_, i) => fakeAccount(1000 + i));
    const times = addrs.map((_, i) => T0 - 4_200_000 + i * 1000);
    const file = JSON.parse(await readFile(join(w.out, "gate-state.json"), "utf8"));
    await writeFile(join(w.out, "gate-state.json"), JSON.stringify({ ...file, providerSources: addrs, providerSourcesAt: times }));
    n = await w.restart();
    // The next write keeps the newest 4,096 (the in-memory cap), oldest first, each with its own time.
    await quote(n, ARGS);
    const s = await n.state();
    assert.equal(s.providerSources.length, 4096);
    assert.equal(s.providerSourcesAt.length, 4096);
    assert.deepEqual(s.providerSources.slice(0, 2), addrs.slice(104, 106));
    assert.deepEqual(s.providerSources.slice(-2), addrs.slice(-2));
    assert.deepEqual(s.providerSourcesAt.slice(0, 2), times.slice(104, 106));
    assert.deepEqual(s.providerSourcesAt.slice(-2), times.slice(-2));
    // The oldest kept is still the provider's; the one before it is not.
    const q = await quote(n, ARGS);
    n.chain.receivable[hash()] = { amount: q.structuredContent.x402.amountRaw, source: addrs[104] };
    assert.equal(await observedPayment(ctx, n, q.structuredContent.x402.paymentId), "pending");
    const q2 = await quote(n, ARGS);
    n.chain.receivable[hash()] = { amount: q2.structuredContent.x402.amountRaw, source: addrs[103] };
    assert.equal(await observedPayment(ctx, n, q2.structuredContent.x402.paymentId), "paid");
    // A time that is not one (or in the future) counts from the restart; the list itself must be one.
    await n.gate.stop();
    const f2 = JSON.parse(await readFile(join(w.out, "gate-state.json"), "utf8"));
    await writeFile(join(w.out, "gate-state.json"), JSON.stringify({ ...f2, providerSources: [fakeAccount(1), fakeAccount(2)], providerSourcesAt: ["x", T0 + 10 * 86_400_000] }));
    const n2 = await w.restart();
    await quote(n2, ARGS);
    assert.deepEqual((await n2.state()).providerSourcesAt, [T0, T0]);
    await n2.gate.stop();
  } finally {
    await w.gate.stop(); if (n) await n.gate.stop();
    await rm(w.out, { recursive: true, force: true });
  }
});

test("NANOODLE_PROVIDER_REFUND_SOURCES: an account the operator names never pays a custom quote, though the wallet never paid it; never written; read only with the flag on", async (ctx) => {
  const { providerRefundSourcesSetting } = await import("../src/gate.mjs");
  const OTHER = fakeAccount(66);
  assert.deepEqual(providerRefundSourcesSetting(undefined), []);
  assert.deepEqual(providerRefundSourcesSetting(""), []);
  assert.deepEqual(providerRefundSourcesSetting(` ${OTHER}, ${NANOGPT} ,${OTHER}`), [OTHER, NANOGPT]);
  assert.deepEqual(providerRefundSourcesSetting(OTHER.replace(/^nano_/, "xrb_")), [OTHER]);
  assert.throws(() => providerRefundSourcesSetting(`${OTHER},NANO_SEED=abc123`), (e) => /entry 2 is not one, and is not repeated here/.test(e.message) && !e.message.includes("abc123"));
  assert.throws(() => createChargeGate({ address: GATE, ops: {}, usd: 0.05, publicBase: "http://x", providerRefundSources: ["nope"] }), /must be Nano addresses/);
  const clock = { at: T0 };
  const w = await world({ clock, gateOpts: { providerRefundSources: [OTHER] } });
  let off = null;
  try {
    assert.ok(w.logs.some((l) => l.includes("model-provider refund account(s) the operator named (NANOODLE_PROVIDER_REFUND_SOURCES) never pay a quote")));
    const q = await quote(w, ARGS);
    const x = q.structuredContent.x402;
    w.chain.receivable[hash()] = { amount: x.amountRaw, source: OTHER };
    assert.equal(await observedPayment(ctx, w, x.paymentId), "pending");
    assert.ok(w.logs.some((l) => l.includes(`is its refund to this wallet, not the payment of quote ${x.paymentId}`)));
    assert.equal((await w.state()).providerSources, undefined, "the operator's list is configuration, never written");
    // The caller's own send still pays it.
    await pay(w, q);
    // Flag off: the list is not read; the same account pays a saved tool's quote as it always did.
    await w.gate.stop();
    off = await w.restart({ custom: false, tools: true });
    const t = await off.callTool({ name: "hello", arguments: {} });
    off.chain.receivable[hash()] = { amount: t.structuredContent.x402.amountRaw, source: OTHER };
    assert.equal(await observedPayment(ctx, off, t.structuredContent.x402.paymentId), "paid");
    assert.ok(!off.logs.some((l) => l.includes("NANOODLE_PROVIDER_REFUND_SOURCES")));
  } finally {
    await w.gate.stop(); if (off) await off.gate.stop();
    await rm(w.out, { recursive: true, force: true });
  }
});

test("custom quotes are admitted as NEAR's are: a client's share once the server is busy, its quote requests in progress, and a server-wide cap; saved tools are not limited", async () => {
  const clock = { at: T0 };
  let hold = null;
  const w = await world({ clock, tools: true, gateOpts: { maxOpenCustomQuotes: 8, maxHeldCustomQuotes: 12, maxCustomQuotesPerClient: 2,
    canQuote: () => hold ?? true } });
  const PER_CLIENT = /^This server is busy, and your address already holds too many unpaid quotes\. Pay one of them or try again later\. Nothing was quoted or charged\.$/;
  const BUSY = /^This server is holding too many open custom-workflow quotes right now\. Try again in a few minutes\. Nothing was quoted or charged\.$/;
  const from = (client, i) => w.callTool({ name: "run_noodle", arguments: { ...ARGS, inputs: { Topic: `idea ${i}` } } }, client === null ? null : { client });
  try {
    // Two open quotes of eight make the server busy (a quarter): client A, at its share of two, is refused.
    const a = [await from("203.0.113.1", 1), await from("203.0.113.1", 2)];
    assert.ok(a.every((r) => !r.isError));
    const refused = await from("203.0.113.1", 3);
    assert.equal(refused.isError, true);
    assert.match(text(refused), PER_CLIENT);
    // Another client still gets its share; an IPv6 /64 is one client.
    assert.equal((await from("2001:db8:1:2::/64", 4)).isError, undefined);
    assert.equal((await from("2001:db8:1:2::/64", 5)).isError, undefined);
    assert.match(text(await from("2001:db8:1:2::/64", 6)), PER_CLIENT);
    // A paid quote never counts against its client: A pays one and may quote again.
    await pay(w, a[0]);
    assert.equal((await from("203.0.113.1", 7)).isError, undefined);
    // Callers that cannot be told apart share only the server-wide cap: eight open custom quotes
    // (A's second and third, the /64's two, and four more).
    for (let i = 0; i < 4; i++) assert.equal((await from(null, 100 + i)).isError, undefined);
    assert.match(text(await from(null, 200)), BUSY);
    assert.match(text(await from("198.51.100.9", 201)), BUSY, "a new client too");
    // Saved tools are not limited by custom quotes.
    assert.equal((await w.callTool({ name: "hello", arguments: {} }, { client: "203.0.113.1" })).isError, undefined);
    // Expired unpaid quotes keep their amounts for a day and count toward the cap of twelve held:
    // the eight expire, four more open, and the next is refused.
    clock.at = T0 + 16 * 60_000;
    for (let i = 0; i < 4; i++) assert.equal((await from(null, 300 + i)).isError, undefined);
    assert.match(text(await from(null, 304)), BUSY, "eight expired unpaid and four open are held");
    clock.at = T0 + 25 * 60 * 60_000; // a day on: the old records are past retention, nothing is held
    // Quote requests in progress: once eight are, a client with four of them waits for its own,
    // and each holds its place in the server-wide cap until it is answered.
    let release;
    hold = new Promise((r) => { release = r; });
    const busy = Array.from({ length: 8 }, (_, i) => from("192.0.2.7", 400 + i));
    await sleep(50);
    assert.match(text(await from("192.0.2.7", 408)),
      /^This server is handling too many quote requests from your address at once\. Wait for them to finish, then try again\. Nothing was quoted or charged\.$/);
    assert.match(text(await from("192.0.2.8", 409)), BUSY, "eight in progress hold the eight open places");
    release(true);
    hold = null;
    const done = await Promise.all(busy);
    assert.equal(done.filter((r) => !r.isError).length, 8, done.map(text).join("\n").slice(0, 600));
    assert.match(text(await from("192.0.2.8", 410)), BUSY);
  } finally { hold = null; await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

test("nothing billable ran, or the price rose after the quote: everything paid comes back and nothing is charged", async () => {
  const w = await world();
  try {
    const failing = { graph: oneStep({ system: "FAIL on purpose." }), inputs: { Topic: "x" } };
    const q1 = await quote(w, failing);
    const x1 = await pay(w, q1);
    const r1 = await run(w, { ...failing, _payment_id: x1.paymentId });
    assert.equal(r1.isError, true);
    assert.match(text(r1), /nothing is charged/);
    // One tense with the first line ("is being returned"), and the block of the refund once it was sent (S10 9.3).
    assert.match(text(r1), /everything you sent is being returned/);
    assert.match(text(r1), /Refund: all [\d.]+ XNO you sent is being returned to nano_3t6k\w+ \(sent in block [0-9A-Fa-f]{64}\)\./);
    assert.doesNotMatch(text(r1), / was returned/);
    assert.equal(r1.structuredContent.receipt.refundRaw, x1.amountRaw);
    assert.deepEqual(w.chain.transfers.map((t) => [t.amountRaw, t.describe]), [[x1.amountRaw, "refunded"]]);
    const rec1 = await saved(w, x1.paymentId);
    assert.deepEqual([rec1.status, rec1.settled, rec1.sale.outcome], ["refunded", false, "run_failed"]);
    // A changed graph is another call: refused before anything is consumed.
    const q3 = await quote(w, ARGS);
    const x3 = await pay(w, q3);
    const other = await run(w, { graph: oneStep({ system: "Write two lines." }), inputs: ARGS.inputs, _payment_id: x3.paymentId });
    assert.match(text(other), /issued for a different call/);
    assert.equal((await saved(w, x3.paymentId)).status, "paid");
    // The catalog price of the graph's model rises after the quote was paid; the server restarts
    // (a deploy) and reads the catalog afresh. Exact-1 has no headroom: PRICE_ROSE, everything back.
    await w.gate.stop();
    up.s.flashPrompt = 50;
    const n = await w.restart();
    const runs = up.s.chatRuns;
    try {
      const r2 = await run(n, { ...ARGS, _payment_id: x3.paymentId });
      assert.equal(r2.isError, true);
      assert.equal(up.s.chatRuns, runs, "no model ran");
      assert.equal(r2.structuredContent.receipt.refundRaw, x3.amountRaw);
      await sent(n, 2);
      assert.deepEqual([n.chain.transfers[1].amountRaw, n.chain.transfers[1].describe], [x3.amountRaw, "refunded"]);
      const rec = await saved(n, x3.paymentId);
      assert.deepEqual([rec.status, rec.sale.outcome, rec.sale.notStarted], ["refunded", "run_failed", true]);
    } finally { up.s.flashPrompt = 0.1; await n.gate.stop(); }
  } finally { await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

test("a paid quote nobody claims is refunded in full at its run deadline, never run; one tick earlier it still runs; a claim in flight is never refunded", async () => {
  const clock = { at: T0 };
  const w = await world({ clock });
  try {
    const qa = await quote(w, ARGS), qb = await quote(w, ARGS), qc = await quote(w, ARGS);
    const xa = await pay(w, qa), xb = await pay(w, qb), xc = await pay(w, qc);
    const runBy = (await saved(w, xa.paymentId)).sale.runBy;
    assert.equal(runBy, T0 + 30 * 60_000);
    // At the deadline itself the quote still runs (pastRunDeadline is strictly after it).
    clock.at = runBy;
    await w.gate.sweepSales();
    assert.equal(w.chain.transfers.length, 0);
    const ra = await run(w, { ...ARGS, _payment_id: xa.paymentId });
    assert.equal(ra.isError, undefined, text(ra));
    await sent(w, 1);
    // A claim in flight when the deadline passes: the sweep leaves it alone.
    let release;
    up.s.hold = new Promise((r) => { release = r; });
    const pending = run(w, { ...ARGS, _payment_id: xc.paymentId });
    await sleep(50);
    clock.at = runBy + 1;
    await w.gate.sweepSales();
    release();
    up.s.hold = null;
    const rc = await pending;
    assert.equal(rc.isError, undefined, text(rc));
    // The same sweep, one tick past the deadline, refunded the quote nobody claimed in full, and only it.
    await sent(w, 3);
    const refunds = w.chain.transfers.filter((t) => t.describe === "refunded");
    assert.deepEqual(refunds.map((t) => t.amountRaw), [xb.amountRaw]);
    assert.equal(w.chain.transfers.filter((t) => t.describe === "change:").length, 2, "the claimed runs settled with change");
    const runs = up.s.chatRuns;
    await w.gate.sweepSales();
    assert.equal(w.chain.transfers.length, 3, "a second sweep sends nothing");
    const late = await run(w, { ...ARGS, _payment_id: xb.paymentId });
    assert.equal(late.isError, true);
    assert.match(text(late), /was not started by 2026-12-15T12:30:00\.000Z, so it did not run and nothing was charged/);
    assert.match(text(late), /nothing was charged\. Everything you sent is refunded\. Request a new quote to run it\./);
    assert.doesNotMatch(text(late), /deposit/, "the amount sent is more than the cap: it all comes back");
    assert.equal(up.s.chatRuns, runs);
    const rec = await saved(w, xb.paymentId);
    assert.deepEqual([rec.status, rec.sale.outcome], ["refunded", "abandoned"]);
    assert.equal(w.events.find(([e, f]) => e === "refund" && f.paymentId === xb.paymentId)[1].reason, "abandoned");
  } finally { up.s.hold = null; await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

test("restores: a run cut off by a restart, a quote an older release rewrote without its terms, and a flag-off server all refund in full and never run", async () => {
  const clock = { at: T0 };
  const w = await world({ clock });
  const file = join(w.out, "gate-state.json");
  try {
    const q1 = await quote(w, ARGS), q2 = await quote(w, ARGS), q3 = await quote(w, ARGS);
    const x1 = await pay(w, q1), x2 = await pay(w, q2), x3 = await pay(w, q3);
    await w.gate.stop();
    // The claim's own write, as a crash after it leaves it: consumed with a run deadline, no outcome.
    // And what a release from before this stage writes back: every field but `sale` (its persist list).
    const s = JSON.parse(await readFile(file, "utf8"));
    for (const q of s.quotes) {
      if (q.id === x1.paymentId) Object.assign(q, { status: "consumed", runDeadlineAt: T0 + 60_000 });
      if (q.id === x2.paymentId) delete q.sale;
    }
    await writeFile(file, JSON.stringify(s));
    const runs = up.s.chatRuns;
    const n = await w.restart();
    try {
      const r1 = await run(n, { ...ARGS, _payment_id: x1.paymentId });
      assert.match(text(r1), /^The server restarted while this run was in progress\./);
      const r2 = await run(n, { ...ARGS, _payment_id: x2.paymentId });
      assert.match(text(r2), /^This quote's terms were not kept, so the workflow did not run and nothing was charged\./);
      await sent(n, 2);
      assert.deepEqual(n.chain.transfers.map((t) => [t.amountRaw, t.describe]).sort(), [[x1.amountRaw, "refunded"], [x2.amountRaw, "refunded"]].sort());
      assert.equal(up.s.chatRuns, runs, "nothing ran");
      assert.equal((await saved(n, x1.paymentId)).sale.outcome, "interrupted");
    } finally { await n.gate.stop(); }
    // The same file with the flag off: the paid quote is not run and is refunded in full at its run
    // deadline. Its own payment id and arguments are told so; any other run_noodle call is refused as before.
    const off = await w.restart({ custom: false });
    try {
      const refused = await run(off, { ...ARGS, _payment_id: x3.paymentId });
      assert.equal(refused.isError, true);
      // The amount is whole grains (1e-8 XNO): its exact XNO figure has at most 8 decimals.
      const sentXno = (Number(BigInt(x3.amountRaw) / 10n ** 22n) / 1e8).toFixed(8).replace(/0+$/, "");
      assert.equal(text(refused), "This server no longer sells custom workflows for Nano, so this paid quote will not run. " +
        `Everything you sent (${sentXno} XNO) is returned to ${PAYER} automatically after 2026-12-15T12:30:00.000Z.`);
      assert.match(off.gate.quote(x3.paymentId).next, /^Payment received — this watch stream is done; hang it up\. This server no longer sells custom workflows for Nano, so this paid quote will not run\./);
      assert.match(text(await run(off, ARGS)), /^run_noodle is not sold for Nano \(XNO\) on this server\./, "a new quote is refused as before");
      assert.match(text(await run(off, { ...ARGS, inputs: { Topic: "other" }, _payment_id: x3.paymentId })), /^run_noodle is not sold for Nano \(XNO\) on this server\./,
        "other arguments are refused as before");
      // The quotes that ended answer their stored outcome, as with the flag on.
      assert.match(text(await run(off, { ...ARGS, _payment_id: x1.paymentId })), /^The server restarted while this run was in progress\./);
      clock.at = T0 + 30 * 60_000 + 1;
      await off.gate.sweepSales();
      await sent(off, 3);
      assert.deepEqual([off.chain.transfers[2].amountRaw, off.chain.transfers[2].describe], [x3.amountRaw, "refunded"]);
      assert.equal(up.s.chatRuns, runs);
      const st = JSON.parse(await readFile(file, "utf8"));
      const cov = nanoFundingCoverage({ quotes: st.quotes, owed: st.owed });
      assert.deepEqual([cov.missing, cov.mismatch], [false, false]);
      assert.equal(nanoRollbackCheck(st).ok, true, "every custom quote is closed");
    } finally { await off.gate.stop(); }
  } finally { await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

test("flag turned off with an unpaid custom quote open: its holder is told not to pay, and a payment that comes anyway is returned whole at the run deadline", async () => {
  const clock = { at: T0 };
  const w = await world({ clock });
  let off = null;
  try {
    const q = await quote(w, ARGS);
    const x = q.structuredContent.x402;
    await w.gate.stop();
    off = await w.restart({ custom: false });
    assert.equal(text(await run(off, { ...ARGS, _payment_id: x.paymentId })),
      `This server no longer sells custom workflows for Nano, so quote ${x.paymentId} will not run. Do not pay it. ` +
      "If you already sent its amount, everything you sent is returned automatically after 2026-12-15T12:30:00.000Z.");
    const runs = up.s.chatRuns;
    await pay(off, q);
    assert.match(text(await run(off, { ...ARGS, _payment_id: x.paymentId })), /^This server no longer sells custom workflows for Nano, so this paid quote will not run\. Everything you sent/);
    clock.at = T0 + 30 * 60_000 + 1;
    await off.gate.sweepSales();
    await sent(off, 1);
    assert.deepEqual([off.chain.transfers[0].to, off.chain.transfers[0].amountRaw, off.chain.transfers[0].describe], [PAYER, x.amountRaw, "refunded"]);
    assert.equal(up.s.chatRuns, runs, "nothing ran");
    assert.match(text(await run(off, { ...ARGS, _payment_id: x.paymentId })), /^The paid workflow was not started by 2026-12-15T12:30:00\.000Z/);
  } finally { if (off) await off.gate.stop(); await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

test("an authored graph pays its author the 20% fee collected, in raw; a failed_partial run pays no author", async () => {
  const w = await world();
  try {
    assert.ok(checkAddress(AUTHOR));
    const args = { graph: { ...oneStep(), x402: { author: AUTHOR } }, inputs: { Topic: "a lighthouse" } };
    const q = await quote(w, args);
    assert.equal(q.structuredContent.payment.authorPayout.to, AUTHOR);
    const x = await pay(w, q);
    const res = await run(w, { ...args, _payment_id: x.paymentId });
    assert.equal(res.isError, undefined, text(res));
    const { costAtomic, feeAtomic, chargedAtomic } = chargeOf(410_000n, PAIR);
    await sent(w, 2);
    const by = Object.fromEntries(w.chain.transfers.map((t) => [t.describe, t]));
    assert.deepEqual([by["author payout:"].to, by["author payout:"].amountRaw], [AUTHOR, feeAtomic.toString()]);
    assert.equal(by["change:"].amountRaw, (BigInt(x.amountRaw) - chargedAtomic).toString());
    assert.equal(BigInt(by["change:"].amountRaw) + costAtomic + feeAtomic, BigInt(x.amountRaw), "paid = change + cost + the author's fee");
    assert.match(text(res), /The service fee goes to this workflow's author\./);
    const failing = { graph: { ...failAfter(), x402: { author: AUTHOR } }, inputs: { Topic: "x" } };
    const qf = await quote(w, failing);
    const xf = await pay(w, qf);
    await run(w, { ...failing, _payment_id: xf.paymentId });
    await sent(w, 3);
    assert.equal(w.chain.transfers[2].describe, "change:");
    assert.deepEqual([(await saved(w, xf.paymentId)).settleReceipt.take, (await saved(w, xf.paymentId)).settleReceipt.authorAddress], ["0", null]);
  } finally { await w.gate.stop(); await rm(w.out, { recursive: true, force: true }); }
});

test("flag off changes nothing: the tool list, the refusals and a saved tool's quote are as before; flag on keeps a saved tool's quote byte for byte", async () => {
  const off = await world({ custom: false, tools: true });
  const on = await world({ custom: true, tools: true });
  try {
    const names = off.wrapped.listTools().map((t) => t.name);
    assert.deepEqual(names, ["hello", "sfw_check"]);
    assert.equal(off.wrapped.customTools, undefined);
    for (const n of ["price_noodle", "noodle_guide"]) {
      assert.match(text(await off.callTool({ name: n, arguments: {} })), /not available on this Nano-paid server/);
    }
    assert.match(text(await run(off, ARGS)), /^run_noodle is not sold for Nano \(XNO\) on this server\./);
    const a = await off.callTool({ name: "hello", arguments: {} });
    const b = await on.callTool({ name: "hello", arguments: {} });
    // The id and the tag (a free amount picked at random) differ between any two quotes; nothing else may.
    const plain = (r) => { const x = r.structuredContent.x402;
      return JSON.stringify(r).replaceAll(x.paymentId, "pay_ID").replaceAll(x.amountRaw, "RAW").replaceAll(x.amountXno, "XNO"); };
    assert.equal(a.structuredContent.x402.amountUsd, b.structuredContent.x402.amountUsd);
    assert.ok(plain(b) === plain(a), "a saved tool's quote is the same with the flag on");
    assert.match(text(a), /If the run fails after some steps ran, you pay only the model cost the provider billed for those steps, with no service fee/);
    assert.doesNotMatch(text(a), /refunded automatically/);
    assert.match(text(await off.callTool({ name: "sfw_check", arguments: { image: "https://media.example/x.png" } })), /If the run fails after payment, the payment is refunded automatically\.$/);
    assert.equal((await saved(on, b.structuredContent.x402.paymentId)).sale, undefined, "a saved tool's quote has no sale record");
    // Flag on: run_noodle, price_noodle and noodle_guide are offered.
    const onNames = on.wrapped.listTools().map((t) => t.name).sort();
    assert.deepEqual(onNames, ["hello", "noodle_guide", "price_noodle", "run_noodle", "sfw_check"]);
    const runTool = on.wrapped.listTools().find((t) => t.name === "run_noodle");
    assert.match(runTool.description, /paid in Nano \(XNO\)/);
    assert.ok(runTool.inputSchema.properties._payment_id);
    const price = await on.callTool({ name: "price_noodle", arguments: ARGS });
    assert.equal(price.isError, undefined, text(price));
    assert.match(text(price), /Rate: 1 XNO = \$0\.5, locked when you ask for a quote/);
    assert.equal(price.structuredContent.price.maxUsd, (await quote(on, ARGS)).structuredContent.price.maxUsd, "price_noodle states the quote's most");
  } finally {
    await off.gate.stop(); await on.gate.stop();
    await rm(off.out, { recursive: true, force: true }); await rm(on.out, { recursive: true, force: true });
  }
});

test("a dual server keeps today's routing with no selector and sends Nano-selected or pay_ custom calls to the Nano gate", async () => {
  const calls = [];
  const rail = (name, extra = {}) => ({
    listTools: () => [
      { name: "run_noodle", description: "Run a workflow.", inputSchema: { type: "object", properties: { graph: { type: "object" } } } },
      { name: "price_noodle", description: "Price a workflow.", inputSchema: { type: "object", properties: {} } },
      { name: "noodle_guide", description: "Guide.", inputSchema: { type: "object", properties: {} } },
    ],
    callTool: async (params) => { calls.push({ name, params }); return { content: [] }; },
    ...extra,
  });
  const near = { ...rail("near"), nearOnly: new Set(["run_noodle", "price_noodle", "noodle_guide"]), assets: new Set(["near"]), sells: () => false };
  const plain = createRailRouter({ nano: { listTools: () => [], callTool: rail("nano").callTool }, near });
  const both = createRailRouter({ nano: { ...rail("nano"), customTools: new Set(["run_noodle", "price_noodle", "noodle_guide"]) }, near });
  // Flag off: as before.
  assert.equal(plain.route({ name: "run_noodle", arguments: { graph: {} } }).gate, "near");
  assert.match(plain.route({ name: "run_noodle", arguments: { _pay_with: "nano" } }).refusal, /does not accept Nano/);
  assert.match(plain.route({ name: "run_noodle", arguments: { _payment_id: "pay_x" } }).refusal, /does not accept Nano/);
  // Flag on: no selector stays on NEAR; "nano" or a pay_ id goes to Nano without the selector; nq_ stays NEAR.
  assert.equal(both.route({ name: "run_noodle", arguments: { graph: {} } }).gate, "near");
  const viaNano = both.route({ name: "run_noodle", arguments: { graph: {}, _pay_with: "nano" } });
  assert.deepEqual([viaNano.gate, viaNano.params.arguments], ["nano", { graph: {} }]);
  assert.equal(both.route({ name: "run_noodle", arguments: { graph: {}, _payment_id: "pay_x" } }).gate, "nano");
  assert.equal(both.route({ name: "run_noodle", arguments: { graph: {}, _payment_id: "nq_x" } }).gate, "near");
  assert.equal(both.route({ name: "price_noodle", arguments: { _pay_with: "nano" } }).gate, "nano");
  assert.match(both.route({ name: "run_noodle", arguments: { _payment_id: "pay_x", _pay_with: "near" } }).refusal, /is a Nano \(XNO\) quote/);
  // A NEAR quote's id with "_pay_with": "nano" never reaches the Nano gate, which has no such quote: the
  // refusal names the NEAR quote, says it stays payable there, and what happens if it is paid and not run.
  for (const name of ["run_noodle", "price_noodle"]) {
    const crossed = both.route({ name, arguments: { graph: {}, _payment_id: "nq_abc", _pay_with: "nano" } });
    assert.equal(crossed.gate, undefined);
    assert.equal(crossed.refusal, "payment id nq_abc is a NEAR / USDC quote, not a Nano (XNO) one. Keep the same _payment_id and original " +
      "workflow arguments; remove _pay_with, then retry. If it is paid and not started by its run deadline, its whole deposit is refunded " +
      "automatically on NEAR. Nothing was consumed.");
  }
  // Flag off, the same call is refused as before (the tool is not sold for Nano at all).
  assert.match(plain.route({ name: "run_noodle", arguments: { _payment_id: "nq_abc", _pay_with: "nano" } }).refusal, /does not accept Nano/);
  // The list keeps NEAR's entries, with "nano" among run_noodle's assets.
  const listed = both.listTools();
  assert.deepEqual(listed.map((t) => t.name), ["run_noodle", "price_noodle", "noodle_guide"]);
  assert.deepEqual(listed[0].inputSchema.properties._pay_with.enum, ["near", "nano"]);
  assert.match(listed[0].description, /^Run a workflow\. It can also be paid in Nano \(XNO\)/);
  assert.deepEqual(plain.listTools().map((t) => [t.name, t.description]), near.listTools().map((t) => [t.name, t.description]));
  await both.callTool({ name: "run_noodle", arguments: { graph: {}, _pay_with: "nano" } });
  assert.deepEqual(calls.at(-1), { name: "nano", params: { name: "run_noodle", arguments: { graph: {} } } });
});

test("NANOODLE_CUSTOM_RAILS: unset is none, nano sells custom graphs for Nano, anything else is refused and repeated only when plain", () => {
  assert.deepEqual([...customRailsSetting(undefined)], []);
  assert.deepEqual([...customRailsSetting("")], []);
  assert.deepEqual([...customRailsSetting("nano")], ["nano"]);
  assert.deepEqual([...customRailsSetting(" nano , nano")], ["nano"]);
  assert.throws(() => customRailsSetting("near"), /NANOODLE_CUSTOM_RAILS must be "nano", or unset, not "near"/);
  assert.throws(() => customRailsSetting("SECRET seed words"), (e) => /not repeated here/.test(e.message) && !e.message.includes("SECRET"));
});

test("rollback-check --nano refuses while a custom quote is pending, paid and not run or refunded, running, or owed a send", () => {
  const base = { id: "pay_a", tool: "run_noodle", amountRaw: "1", createdAt: T0, expiresAt: T0 + 1, settled: false, sale: { terms: "exact-1", runBy: T0 } };
  const check = (quotes, owed = []) => nanoRollbackCheck({ v: 2, quotes, owed });
  assert.equal(check([]).ok, true);
  assert.equal(check([{ ...base, tool: "hello", sale: undefined, status: "paid" }]).ok, true, "saved tools are left out");
  assert.deepEqual(check([{ ...base, status: "pending" }]).blocking.map((b) => b.reason), ["custom quote pending (a payment could still arrive)"]);
  assert.deepEqual(check([{ ...base, status: "paid" }]).blocking.map((b) => b.reason), ["custom quote paid, not run or refunded"]);
  assert.deepEqual(check([{ ...base, status: "paid", sale: undefined }]).blocking.map((b) => b.reason), ["custom quote paid, not run or refunded"], "a run_noodle quote without its terms too");
  assert.deepEqual(check([{ ...base, status: "consumed", runDeadlineAt: T0 }]).blocking.map((b) => b.reason), ["custom quote running"]);
  assert.deepEqual(check([{ ...base, status: "paid", error: "x" }], [{ event: "refund", fields: { paymentId: "pay_a" } }]).blocking.map((b) => b.reason),
    ["custom quote owed a send (refund or change) not yet sent"]);
  assert.equal(check([{ ...base, status: "refunded", error: "x" }]).ok, true);
  assert.equal(check([{ ...base, status: "paid", settled: true }]).ok, true);
  assert.deepEqual(check([{ ...base, status: "Paid" }]).blocking.map((b) => b.reason), ["custom quote status not known"]);
  assert.throws(() => nanoRollbackCheck({ v: 2, quotes: {} }), /not a Nano gate state/);
  // The CLI: exit 1 refused, 0 clear, 2 missing (unless --allow-missing), --target is NEAR's only.
  const script = fileURLToPath(new URL("../scripts/rollback-check.mjs", import.meta.url));
  const cli = (...a) => spawnSync(process.execPath, [script, ...a], { encoding: "utf8" });
  assert.equal(cli("--nano", "--out", "/nonexistent-gate-custom-sale").status, 2);
  assert.equal(cli("--nano", "--out", "/nonexistent-gate-custom-sale", "--allow-missing").status, 0);
  assert.equal(cli("--nano", "--out", "/nonexistent-gate-custom-sale", "--target", "post-fixes").status, 2);
  // --out and --state both name the file read: the last one given wins, as it did before --nano (both
  // orders, both ledgers), and --nano anywhere makes --out name gate-state.json.
  const read = (...a) => (cli(...a).stderr.match(/no (?:NEAR ledger|Nano gate state) at (\S+?)\.? /) || [])[1];
  assert.equal(read("--out", "/nonexistent-a", "--state", "/nonexistent-b/x.json"), "/nonexistent-b/x.json");
  assert.equal(read("--state", "/nonexistent-b/x.json", "--out", "/nonexistent-a"), "/nonexistent-a/near-state.json");
  assert.equal(read("--nano", "--out", "/nonexistent-a", "--state", "/nonexistent-b/x.json"), "/nonexistent-b/x.json");
  assert.equal(read("--state", "/nonexistent-b/x.json", "--out", "/nonexistent-a", "--nano"), "/nonexistent-a/gate-state.json");
});

test("the server refuses a NANOODLE_CUSTOM_RAILS it does not know at startup, before any RPC, from the environment or --env-file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gate-custom-sale-bin-"));
  try {
    const bin = fileURLToPath(new URL("../bin/nanoodle-mcp.mjs", import.meta.url));
    // Every endpoint is a closed local port: nothing here may reach a real host.
    const closed = "http://127.0.0.1:9";
    const seed = "0".repeat(63) + "1"; // a throwaway that never holds funds; the server stops before it is used
    const start = (env, extra = []) => spawnSync(process.execPath, [bin, "--graphs", dir, "--out", join(dir, "out"), "--serve", "127.0.0.1:1",
      "--charge-usd", "0.05", "--nano-rpc", closed, "--no-local-work", ...extra],
    { encoding: "utf8", timeout: 60_000, env: { PATH: process.env.PATH, HOME: dir, NANOGPT_BASE_URL: closed, NANO_SEED: seed,
      NANOODLE_WRITER_LOCK_DIR: join(dir, "locks"), ...env } });
    let r = start({ NANOODLE_CUSTOM_RAILS: "near" });
    assert.equal(r.status, 1, r.stderr.slice(0, 400));
    assert.match(r.stderr, /NANOODLE_CUSTOM_RAILS must be "nano", or unset, not "near"/);
    // In --env-file it is read the same way and wins; a value that is not a plain word is never repeated.
    const envFile = join(dir, "server.env");
    await writeFile(envFile, `NANO_SEED=${seed}\nNANOODLE_CUSTOM_RAILS=nano # SECRET-ish comment\n`);
    r = start({ NANOODLE_CUSTOM_RAILS: "nano" }, ["--env-file", envFile]);
    assert.equal(r.status, 1, r.stderr.slice(0, 400));
    assert.match(r.stderr, /not repeated here because it is not a plain word/);
    assert.doesNotMatch(r.stderr, /SECRET/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("the startup lines say what run_noodle is sold for, Nano, NEAR or both; an empty NANOODLE_CUSTOM_RAILS= in --env-file turns it off over the environment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gate-custom-sale-log-"));
  const kids = [];
  try {
    const bin = fileURLToPath(new URL("../bin/nanoodle-mcp.mjs", import.meta.url));
    const guard = fileURLToPath(new URL("./fixtures/loopback-only.mjs", import.meta.url));
    // Every endpoint is a closed local port, and the guard refuses any other host: nothing here reaches a real one.
    const closed = "http://127.0.0.1:9";
    const seed = "0".repeat(63) + "1"; // a throwaway that never holds funds
    const near = await throwawayNearKey();
    await writeFile(join(dir, "hello.json"), JSON.stringify({ v: 1, nodes: [
      { id: "t", type: "text", name: "Topic", fields: { text: "" } },
      { id: "a", type: "llm", name: "Essay", fields: { model: FLASH, maxTokens: 2000 } },
    ], links: [{ id: "l", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } }] }));
    /** Starts the server and returns its stderr once the run_noodle line (and, `until`, another) is out, or it exits; then stops it. */
    const startup = async (name, env, { dual = false, envFile = null, until = null } = {}) => {
      const home = join(dir, name);
      const args = [bin, "--graphs", dir, "--out", join(home, "out"), "--serve", "127.0.0.1:1", "--nano-rpc", closed, "--no-local-work",
        "--charge-usd", "0.05", "--xno-usd", "0.5",
        ...(dual ? ["--near-merchant", "merchant.testnet", "--near-network", "testnet", "--near-rpc", closed, "--near-usd", "3.64"] : []),
        ...(envFile ? ["--env-file", envFile] : [])];
      const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "pipe"], env: { PATH: process.env.PATH, HOME: home,
        NANOGPT_BASE_URL: closed, NANO_SEED: seed, NANOODLE_WRITER_LOCK_DIR: join(home, "locks"), NEAR_PRIVATE_KEY: near.secretKey,
        NODE_OPTIONS: `--import=${guard}`, ...env } });
      kids.push(child);
      let err = "";
      child.stderr.on("data", (d) => { if (err.length < 40_000) err += d; });
      const done = () => /\n {2}- run_noodle: [^\n]*\n/.test(err) && (!until || until.test(err));
      for (let i = 0; i < 600 && child.exitCode === null && child.signalCode === null && !done(); i++) await sleep(25);
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await new Promise((r) => child.once("exit", r)); }
      assert.doesNotMatch(err, /EGRESS_BLOCKED/, "no real host was tried");
      return err;
    };
    const line = (err) => (err.match(/\n {2}- run_noodle: [^\n]*/) || [""])[0].trim();

    let err = await startup("nano", { NANOODLE_CUSTOM_RAILS: "nano" }, { until: /sold for Nano too/ });
    assert.equal(line(err), "- run_noodle: custom workflows sold for Nano on exact-1 terms (NANOODLE_CUSTOM_RAILS=nano, allowlisted nodes); price_noodle and noodle_guide are free");
    assert.doesNotMatch(err, /not sold for Nano/);

    err = await startup("off", {});
    assert.equal(line(err), "- run_noodle: not sold for Nano — custom workflows are sold on the NEAR / USDC rail (--near-merchant)");

    // The file says NANOODLE_CUSTOM_RAILS= and the environment says nano: the file wins, so it is off.
    const envFile = join(dir, "server.env");
    await writeFile(envFile, `NANO_SEED=${seed}\nNANOODLE_CUSTOM_RAILS=\n`);
    err = await startup("file-off", { NANOODLE_CUSTOM_RAILS: "nano" }, { envFile });
    assert.equal(line(err), "- run_noodle: not sold for Nano — custom workflows are sold on the NEAR / USDC rail (--near-merchant)");
    assert.doesNotMatch(err, /sold for Nano too/);
    // A file without the entry leaves the environment's.
    await writeFile(envFile, `NANO_SEED=${seed}\n`);
    err = await startup("file-none", { NANOODLE_CUSTOM_RAILS: "nano" }, { envFile, until: /sold for Nano too/ });
    assert.match(line(err), /^- run_noodle: custom workflows sold for Nano on exact-1 terms/);
    // The file's LAST entry wins, an empty one included (S10): a line appended to turn it off does.
    await writeFile(envFile, `NANO_SEED=${seed}\nNANOODLE_CUSTOM_RAILS=nano\nNANOODLE_CUSTOM_RAILS=\n`);
    err = await startup("file-last-off", {}, { envFile });
    assert.equal(line(err), "- run_noodle: not sold for Nano — custom workflows are sold on the NEAR / USDC rail (--near-merchant)");
    await writeFile(envFile, `NANO_SEED=${seed}\nNANOODLE_CUSTOM_RAILS=\nNANOODLE_CUSTOM_RAILS="nano"\n`);
    err = await startup("file-last-on", {}, { envFile, until: /sold for Nano too/ });
    assert.match(line(err), /^- run_noodle: custom workflows sold for Nano on exact-1 terms/);

    // NANOODLE_PROVIDER_REFUND_SOURCES: read with the flag on and said once; a value that is not a list of
    // Nano addresses stops the server, without repeating it; with the flag off it is ignored, and said so.
    err = await startup("sources", { NANOODLE_CUSTOM_RAILS: "nano", NANOODLE_PROVIDER_REFUND_SOURCES: `${NANOGPT}, ${PAYER}` },
      { until: /refund account\(s\) the operator named/ });
    assert.match(err, /sends from the 2 model-provider refund account\(s\) the operator named \(NANOODLE_PROVIDER_REFUND_SOURCES\) never pay a quote/);
    err = await startup("sources-bad", { NANOODLE_CUSTOM_RAILS: "nano", NANOODLE_PROVIDER_REFUND_SOURCES: `${NANOGPT},SECRETWORD123` });
    assert.match(err, /NANOODLE_PROVIDER_REFUND_SOURCES must be Nano addresses \(nano_\.\.\.\) separated by commas; entry 2 is not one, and is not repeated here/);
    assert.doesNotMatch(err, /SECRETWORD123/);
    assert.equal(line(err), "", "it stopped before serving");
    err = await startup("sources-off", { NANOODLE_PROVIDER_REFUND_SOURCES: "SECRETWORD123" });
    assert.match(err, /NANOODLE_PROVIDER_REFUND_SOURCES is ignored: it applies only with NANOODLE_CUSTOM_RAILS=nano and --charge-usd/);
    assert.doesNotMatch(err, /SECRETWORD123/);
    assert.equal(line(err), "- run_noodle: not sold for Nano — custom workflows are sold on the NEAR / USDC rail (--near-merchant)");

    err = await startup("dual", { NANOODLE_CUSTOM_RAILS: "nano" }, { dual: true });
    assert.equal(line(err), "- run_noodle: custom workflows enabled (NEAR-paid and Nano-paid (NANOODLE_CUSTOM_RAILS=nano), allowlisted nodes); price_noodle and noodle_guide are free");
    err = await startup("dual-off", {}, { dual: true });
    assert.equal(line(err), "- run_noodle: custom workflows enabled (NEAR-paid, allowlisted nodes); price_noodle and noodle_guide are free");
  } finally {
    for (const k of kids) if (k.exitCode === null && k.signalCode === null) { k.kill("SIGKILL"); await new Promise((r) => k.once("exit", r)); }
    await rm(dir, { recursive: true, force: true });
  }
});

test("a server without the Nano rail (stdio, free --serve, NEAR alone) ignores NANOODLE_CUSTOM_RAILS, whatever its value, says so once, and starts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gate-custom-sale-ignored-"));
  const kids = [];
  try {
    const bin = fileURLToPath(new URL("../bin/nanoodle-mcp.mjs", import.meta.url));
    const guard = fileURLToPath(new URL("./fixtures/loopback-only.mjs", import.meta.url));
    const closed = "http://127.0.0.1:9";
    const near = await throwawayNearKey();
    await writeFile(join(dir, "hello.json"), JSON.stringify({ v: 1, nodes: [
      { id: "t", type: "text", name: "Topic", fields: { text: "" } },
      { id: "a", type: "llm", name: "Essay", fields: { model: FLASH, maxTokens: 2000 } },
    ], links: [{ id: "l", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } }] }));
    /** Starts the server, waits for its run_noodle line (or its exit), stops it, and returns its stderr. */
    const startup = async (name, extra) => {
      const home = join(dir, name);
      const child = spawn(process.execPath, [bin, "--graphs", dir, "--out", join(home, "out"), ...extra],
        { stdio: ["pipe", "ignore", "pipe"], env: { PATH: process.env.PATH, HOME: home, NANOGPT_BASE_URL: closed, NANOGPT_API_KEY: "test-key",
          NANOODLE_WRITER_LOCK_DIR: join(home, "locks"), NEAR_PRIVATE_KEY: near.secretKey, NODE_OPTIONS: `--import=${guard}`,
          NANOODLE_CUSTOM_RAILS: "near, SECRET=1" } });
      kids.push(child);
      let err = "";
      child.stderr.on("data", (d) => { if (err.length < 40_000) err += d; });
      for (let i = 0; i < 600 && child.exitCode === null && child.signalCode === null && !/\n {2}- run_noodle: [^\n]*\n/.test(err); i++) await sleep(25);
      if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await new Promise((r) => child.once("exit", r)); }
      assert.doesNotMatch(err, /EGRESS_BLOCKED/, "no real host was tried");
      return err;
    };
    for (const [name, extra] of [
      ["stdio", []],
      ["free-serve", ["--serve", "127.0.0.1:1"]],
      ["near-only", ["--serve", "127.0.0.1:1", "--near-merchant", "merchant.testnet", "--near-network", "testnet", "--near-rpc", closed, "--near-usd", "3.64"]],
    ]) {
      const err = await startup(name, extra);
      assert.equal(err.split("NANOODLE_CUSTOM_RAILS is ignored: it applies only to the Nano rail (--charge-usd)").length, 2, `${name}: said once\n${err.slice(0, 1500)}`);
      assert.doesNotMatch(err, /NANOODLE_CUSTOM_RAILS must be/, name);
      assert.doesNotMatch(err, /SECRET/, name);
      assert.match(err, /\n {2}- run_noodle: /, `${name} started\n${err.slice(0, 1500)}`);
    }
  } finally {
    for (const k of kids) if (k.exitCode === null && k.signalCode === null) { k.kill("SIGKILL"); await new Promise((r) => k.once("exit", r)); }
    await rm(dir, { recursive: true, force: true });
  }
});
