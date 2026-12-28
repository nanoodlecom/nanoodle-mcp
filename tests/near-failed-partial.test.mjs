/**
 * Exact-1 failed runs on NEAR and USDC (design D3, stage S4), in process.
 *
 * A paid exact-1 run that fails after billable steps ran is settled
 * "failed_partial": the caller pays the model cost of the steps that ran,
 * with no service fee and no creator payout, gets back the rest, and gets
 * what the finished steps produced. A run whose steps cost nothing is
 * refunded in full. These tests drive the real gate, registry, ledger and
 * refunder against the fake NEAR chain and an in-process NanoGPT stand-in
 * that bills per call (api_key mode) or per x402 invoice (wallet mode). The
 * audit's failure cases (settlement, a video that fails after it is billed,
 * and the write-order case) are here as regressions, with the operator's net worked out
 * by hand. Offline: no network, no real keys, no funds.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools } from "../src/tools.mjs";
import { createNearGate, SALE_TERMS_SEEN } from "../src/near-gate.mjs";
import {
  createNearRpc, openNearLedger, createNearUsdRate, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto,
} from "../src/near/index.mjs";
import { USDC_CONTRACTS } from "../src/near/ft.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { createFakeChain, throwawayNearKey, WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";
import { TERMS, usdOfNano } from "../src/sale/terms.mjs";
import { sweepOutDir } from "../src/sweep.mjs";
import { recentExactSaleSignals, recentPaidWorkflowFailures, paymentLiabilities } from "../src/operational-state.mjs";

const MERCHANT = "merchant.testnet", PAYER = "payer.testnet";
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const FLASH = "z-ai/glm-5.3-flash", PRICEY = "pricey/model", IMAGE = "blackforestlabs/flux-3/klein/text-to-image", VIDEO = "vid/cheap";
const CATALOGS = {
  chat: [...WORKED_CATALOGS.chat, { id: PRICEY, pricing: { prompt: 15, completion: 75, currency: "USD", unit: "per_million_tokens" }, max_output_tokens: 8000 }],
  image: WORKED_CATALOGS.image,
  video: [{ id: VIDEO, pricing: { per_second: 0.05 }, supported_parameters: { parameters: { duration: { default: 5 } } } }],
};
const REPLY = "A lighthouse at dawn, gold light on wet rocks";
/** 1 NEAR = $3.64: the locked pair in nano-USD and yocto. */
const NEAR_PAIR = { usdNano: 3_640_000_000n, atomic: 10n ** 24n };
const USDC_PAIR = { usdNano: 1_000_000_000n, atomic: 1_000_000n };
/** C(x): a model cost in nano-USD at the locked pair, rounded up (src/sale/terms.mjs). */
const C = (usdNano, pair) => (usdNano * pair.atomic + pair.usdNano - 1n) / pair.usdNano;
const XNO_USD = 0.5;
const rawOfUsd = (usd) => BigInt(Math.round(usd / XNO_USD * 1e9)) * 10n ** 21n;

/**
 * NanoGPT stand-in. api_key mode: a chat call reports $0.00041 ($0.32 for
 * PRICEY), an image $0.009, a video submit $0.25 (and its job never finishes).
 * A prompt holding FAIL is answered with HTTP 400 and costs nothing; it waits
 * for `failAfter` first, so a test can order it after another step. Wallet
 * mode (x-x402): each paid request gets an invoice first ($0.40032 for PRICEY,
 * $5 for a prompt holding OVER, $0.0001 for REFUSE_AFTER_PAY, whose paid
 * request is then refused with HTTP 400); FAIL is refused before any invoice.
 * A prompt holding BILL_THEN_500 is billed ($0.00041: api_key on the call, wallet
 * by its invoice) and then answered with HTTP 500, as a provider whose upstream
 * failed after doing the work. A FAIL prompt that also holds ECHO is refused with
 * an error that quotes the request, as some content-policy errors do. `billed`
 * lists every call the operator paid for, in USD.
 */
function provider() {
  const s = { billed: [], invoices: new Map(), sent: new Set(), seq: 0, failAfter: null, hangImages: false, imageUrl: null, chatRuns: 0 };
  const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
  const promptOf = (body) => JSON.stringify(body?.messages ?? body ?? "");
  const hang = (signal) => new Promise((_, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    // A real open request keeps Node alive while the hosted deadline is unref'ed.
    // Bound the wait in case the mock never receives the cancellation.
    const waiting = setTimeout(() => {
      signal?.removeEventListener("abort", aborted);
      reject(new Error("stub: the image request was not cancelled"));
    }, 5_000);
    function aborted() {
      clearTimeout(waiting);
      reject(signal.reason);
    }
    signal?.addEventListener("abort", aborted, { once: true });
  });
  const refusal = (prompt) => ({ error: { message: /ECHO/.test(prompt) ? `stub: content policy violation in: ${prompt.slice(0, 400)}` : "stub: the model refused this prompt" } });
  async function chat(body, { wallet = false, invoiceUsd = null } = {}) {
    s.chatRuns++;
    const prompt = promptOf(body);
    if (/FAIL/.test(prompt)) { await s.failAfter; return json(400, refusal(prompt)); }
    if (wallet && /REFUSE_AFTER_PAY/.test(prompt)) return json(400, { error: { message: "stub: refused after payment" } });
    if (/BILL_THEN_500/.test(prompt)) {
      if (!wallet) s.billed.push({ kind: "chat", usd: 0.00041 });
      return json(500, { error: { message: "stub: upstream failed after the work was billed" } });
    }
    const usd = invoiceUsd ?? (body?.model === PRICEY ? 0.32 : 0.00041);
    if (!wallet) s.billed.push({ kind: "chat", usd });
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
      const map = { "/api/v1/models?detailed=true": "chat", "/api/v1/image-models": "image", "/api/v1/video-models": "video" };
      if (map[p]) return json(200, { data: CATALOGS[map[p]] });
      if (/^\/api\/v1\/(decision|audio|3d)-models$/.test(u.pathname)) return json(200, { data: [] });
      if (u.pathname === "/api/video/status") return json(200, { data: { status: "IN_PROGRESS" } });
    }
    if (method === "POST" && p.startsWith("/api/x402/complete/")) {
      const inv = s.invoices.get(p.split("/").at(-1));
      if (!inv || !s.sent.has(inv.paymentId)) return json(402, { error: "fixture payment not settled" });
      return chat(inv.body, { wallet: true, invoiceUsd: inv.usd });
    }
    if (method === "POST" && p === "/api/v1/chat/completions") {
      if (headers["x-x402"] === "true") {
        const prompt = promptOf(body);
        if (/FAIL/.test(prompt)) { s.chatRuns++; await s.failAfter; return json(400, refusal(prompt)); }
        const usd = /OVER/.test(prompt) ? 5 : /REFUSE_AFTER_PAY/.test(prompt) ? 0.0001 : body?.model === PRICEY ? 0.40032 : 0.00041;
        const paymentId = `inv-${++s.seq}`;
        s.invoices.set(paymentId, { paymentId, usd, body });
        return json(402, { accepts: [{ scheme: "nano", paymentId, payTo: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet",
          maxAmountRequired: rawOfUsd(usd).toString(), maxAmountRequiredUSD: String(usd),
          // After payment the engine asks again on a 5xx until the invoice ends, so this one ends soon.
          ...(/BILL_THEN_500/.test(prompt) && { expiresAt: new Date(Date.now() + 2000).toISOString() }) }] });
      }
      return chat(body);
    }
    if (method === "POST" && p === "/v1/images/generations") {
      if (s.hangImages) return hang(init.signal);
      s.billed.push({ kind: "image", usd: 0.009 });
      // `imageUrl`: answered with a media URL instead of the bytes; a GET of it finds nothing (404).
      if (s.imageUrl) return json(200, { data: [{ url: s.imageUrl }], cost: 0.009 });
      return json(200, { data: [{ b64_json: PNG_B64 }], cost: 0.009 });
    }
    if (method === "POST" && p === "/api/generate-video") {
      s.billed.push({ kind: "video", usd: 0.25 });
      return json(200, { runId: `run-${++s.seq}`, cost: 0.25 });
    }
    return json(404, { error: `stub: no route for ${method} ${p}` });
  }
  return { s, fetch };
}

let realFetch, nano, key;
before(async () => {
  realFetch = globalThis.fetch;
  nano = provider();
  globalThis.fetch = nano.fetch; // the registry's Workflows and catalog fetches read the global
  key = await throwawayNearKey();
});
after(() => { globalThis.fetch = realFetch; });

let worlds = 0;
/**
 * A NEAR gate over a fresh out dir. `wallet`: the operator's Nano wallet pays
 * the provider per invoice inside the quote's run budget, as bin/nanoodle-mcp.mjs
 * wires it (one serial queue, an invoice authorized before any send).
 */
async function world({ wallet = false, usdc = false, saleTerms = TERMS.EXACT, runTimeoutMs, author, dirs = [] } = {}) {
  const baseUrl = `https://failed-partial-${++worlds}.example`;
  const out = await mkdtemp(join(tmpdir(), "near-failed-partial-"));
  await mkdir(out, { recursive: true });
  const chain = createFakeChain();
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("50"));
  const usdcToken = usdc ? USDC_CONTRACTS.testnet : undefined;
  if (usdc) chain.addFt(usdcToken, { [MERCHANT]: 0n, [PAYER]: 10_000_000n });
  let pool = null, payment;
  if (wallet) {
    let tail = Promise.resolve();
    const serial = (fn) => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };
    const BAL = 10n ** 36n;
    pool = createRunFunding({ serial, balance: async () => BAL, requireScope: true });
    payment = (invoice) => {
      const scope = pool.capture();
      return serial(() => {
        pool.authorize(scope, invoice, BAL);
        // As src/wallet.mjs pays: the run's budget is debited first, then the send. A prompt holding
        // WALLETDOWN makes the operator's own send fail before it is published (a Nano RPC outage).
        if (/WALLETDOWN/.test(JSON.stringify(nano.s.invoices.get(invoice.paymentId)?.body ?? ""))) {
          throw Object.assign(new Error("stub: Nano RPC unavailable, the send was not published"), { code: "NANO_RPC" });
        }
        nano.s.sent.add(invoice.paymentId);
        nano.s.billed.push({ kind: "invoice", usd: nano.s.invoices.get(invoice.paymentId)?.usd ?? null });
      });
    };
  }
  const registry = await loadTools({ dirs, apiKey: wallet ? null : "test-key", ...(wallet && { payment, remote: true }),
    baseUrl, outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
  const file = join(out, "near-state.json");
  const logs = [];
  let dust = 137;
  const make = () => {
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
    const ledger = openNearLedger({ file, network: "testnet", merchant: MERCHANT });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null, usdcToken });
    const gate = createNearGate({
      merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, baseUrl, fetch: globalThis.fetch, randomInt: () => dust++,
      rate: wallet || usdc ? createNearRates({ nearUsd: "3.64", xnoUsd: String(XNO_USD), ...(wallet && { xnoRequired: true }) }) : createNearUsdRate({ staticUsd: "3.64" }),
      ...(usdc && { usdcEnabled: true, usdcToken }), saleTerms, runTimeoutMs, usage: () => {}, log: (l) => logs.push(l),
      ...(wallet && { modelPayment: "wallet", fundRun: (terms, execute) => pool.run(terms, execute), fundDebited: pool.debited, fundOverBudget: pool.overBudget }),
    });
    const { callTool } = gate.wrapRegistry(registry);
    return { gate, ledger, refunder, callTool };
  };
  const g = make();
  return { ...g, chain, out, file, logs, usdcToken, author,
    /** A new process over the same files, resumed (the startup path). */
    restart: async () => { const n = make(); await n.gate.resume(); return n; },
    /** A new process over the same files that has not resumed yet. */
    fresh: () => make() };
}

const call = (w, args) => w.callTool({ name: "run_noodle", arguments: args });
/** How many times an answer explains a step charged at the most it can cost, before its money legs. */
const explained = (t) => t.split("\nLeg 1,")[0].split(/our own estimate, the most it can cost|what this server paid the provider for its request in advance/).length - 1;
/** A nano-USD integer string as the receipts print dollars. */
const usdOf = (nano) => usdOfNano(BigInt(nano));
const text = (r) => (r.content || []).map((c) => c.text || "").join("\n");
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

async function quote(w, args) {
  const q = await call(w, args);
  assert.ok(!q.isError, text(q));
  return q.structuredContent.payment;
}
function transfer(w, pay) {
  const amount = BigInt(pay.amountAtomic ?? pay.amountYocto);
  return { amount, tx: w.usdcToken ? w.chain.ftTransfer(w.usdcToken, PAYER, MERCHANT, amount) : w.chain.transfer(PAYER, MERCHANT, amount) };
}
async function quotePay(w, args) {
  const pay = await quote(w, args);
  const { amount, tx } = transfer(w, pay);
  const paid = { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
  return { pay, amount, tx, paid, run: () => call(w, paid) };
}
/** Refund transfers from the merchant to the payer on the fake chain (native or token). */
const refundTxs = (w) => [...w.chain.txs.values()].filter((t) => t.transaction.signer_id === MERCHANT
  && (t.transaction.receiver_id === PAYER || t.transaction.receiver_id === w.usdcToken)).length;

/** text → `first` (a paid llm) → `second` (an llm told to fail), so the second fails after the first was billed. */
function failAfterGraph({ first = PRICEY, maxTokens = 4000, second = "FAIL on purpose." } = {}) {
  return { v: 1, nodes: [
    { id: "t", type: "text", name: "Topic", fields: { text: "" } },
    { id: "a", type: "llm", name: "Essay", fields: { model: first, maxTokens, system: "Write at length." } },
    { id: "b", type: "llm", name: "Critic", fields: { model: FLASH, maxTokens: 50, system: second } },
  ], links: [
    { id: "l1", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } },
    { id: "l2", from: { node: "a", port: "text" }, to: { node: "b", port: "prompt" } },
  ] };
}

test("s10 regression: a $0.32 step, then one that fails on purpose: charged $0.32 with no fee, its text delivered (NEAR and USDC)", async () => {
  for (const usdc of [false, true]) {
    const w = await world({ usdc });
    // The audit's graph (an edit with no image after the $0.32 llm) is refused before any quote.
    const s10 = { v: 1, nodes: [
      { id: "t", type: "text", name: "Topic", fields: { text: "" } },
      { id: "a", type: "llm", name: "Essay", fields: { model: PRICEY, maxTokens: 4000, system: "Write at length." } },
      { id: "e", type: "edit", name: "Never", fields: { model: IMAGE } },
    ], links: [
      { id: "l1", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } },
      { id: "l2", from: { node: "a", port: "text" }, to: { node: "e", port: "prompt" } },
    ] };
    const refused = await call(w, { graph: s10, inputs: { Topic: "anything" }, ...(usdc && { _pay_with: "usdc" }) });
    assert.equal(refused.isError, true, "the no-image edit is refused at intake");
    assert.equal(refused.structuredContent?.payment, undefined);

    // Run anyway with a failure intake cannot see: the caller's second step is refused by the provider.
    const args = { graph: failAfterGraph(), inputs: { Topic: "anything" }, ...(usdc && { _pay_with: "usdc" }) };
    const { pay, amount, run } = await quotePay(w, args);
    const billed0 = nano.s.billed.length, refunds0 = refundTxs(w);
    const result = await run();
    const pair = usdc ? USDC_PAIR : NEAR_PAIR;
    const charged = C(320_000_000n, pair);
    const rec = w.ledger.getQuote(pay.paymentId);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.receipt.outcome, "failed_partial", text(result));
    assert.deepEqual([rec.status, rec.outcome, rec.settlement.kind, rec.settlement.feeYocto, rec.settlement.capped], ["failed", "failed_partial", "failed_partial", "0", false]);
    assert.equal(BigInt(rec.settlement.chargedYocto), charged, "the model cost of the step that ran, at the locked rate, rounded up");
    assert.equal(BigInt(rec.settlement.refundYocto), amount - charged);
    assert.deepEqual(rec.settlement.nodes, [["a", "320000000", "r"], ["b", "0", "h", "http"]]);
    assert.equal(rec.partial.count, 1);
    // The answer: the failure, the finished step's text, what each step cost, the receipt last.
    const body = text(result);
    assert.match(body, /^The run failed at "Critic"\. What the finished steps produced is below\./);
    assert.ok(body.includes(`partial: Essay: ${REPLY}`), body);
    assert.ok(body.includes('The model cost of the steps that ran: "Essay" $0.32.'), body);
    assert.equal(body.split("You pay only the model cost of the steps that ran").length, 2, "said once, in the first line (S10 9.1)");
    assert.ok(body.includes('"Critic" was refused by the provider, so it costs you nothing'), body);
    assert.doesNotMatch(body, /Provider costs already incurred are the operator's/);
    assert.ok(body.indexOf("partial: Essay") < body.indexOf("Paid "), "partial content first, the receipt last");
    const receipt = result.structuredContent.receipt;
    assert.equal(receipt.settlement.kind, "failed_partial");
    assert.equal(receipt.settlement.feeUsd, "0");
    assert.equal(receipt.settlement.partial.count, 1);
    // The operator's net, by hand: the provider billed $0.32 and the caller paid C($0.32), which is
    // $0.32 rounded up to the next unit of the asset: never below cost, less than one unit above it.
    const spent = sum(nano.s.billed.slice(billed0).map((b) => b.usd));
    assert.equal(spent, 0.32);
    const overNano = charged * pair.usdNano - 320_000_000n * pair.atomic;
    assert.ok(overNano >= 0n && overNano < pair.usdNano, "the operator nets 0, plus less than one unit of rounding");
    assert.equal(refundTxs(w) - refunds0, 1, "one refund transfer");
    // A replay shows the same outputs and receipt, and runs and sends nothing.
    const runs = nano.s.chatRuns, again = await call(w, { ...args, _payment_id: pay.paymentId, _payment_tx: w.ledger.getQuote(pay.paymentId).payTx, _payment_sender: PAYER });
    assert.ok(text(again).includes(`partial: Essay: ${REPLY}`));
    assert.deepEqual(again.structuredContent.receipt, receipt);
    assert.equal(nano.s.chatRuns, runs);
    assert.equal(refundTxs(w) - refunds0, 1);
    // After a restart the text comes from the result store.
    const n = await w.restart();
    const later = await n.callTool({ name: "run_noodle", arguments: { ...args, _payment_id: pay.paymentId } });
    assert.ok(text(later).includes(`partial: Essay: ${REPLY}`), text(later));
    if (usdc) assert.match(body, /The run failed after some steps ran\. Charged 0\.32 USDC: the model cost of the steps that ran \(\$0\.32\)/);
    assert.equal(w.ledger.getMeta(SALE_TERMS_SEEN), TERMS.EXACT, "the first exact-1 quote marks the ledger");
  }
});

test("deposit-1: the same failure still refunds the whole deposit and delivers nothing", async () => {
  const w = await world({ saleTerms: TERMS.LEGACY });
  const { pay, amount, run } = await quotePay(w, { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: "anything" } });
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "run_failed");
  assert.equal(BigInt(result.structuredContent.receipt.refund.yocto), amount);
  assert.deepEqual([rec.terms, rec.settlement ?? null, rec.partial ?? null], [undefined, null, null]);
  assert.doesNotMatch(text(result), /partial:|model cost of the steps/);
  assert.match(text(result), /Provider costs already incurred are the operator's/);
  assert.equal(w.ledger.getMeta(SALE_TERMS_SEEN), undefined, "a deposit-1 server never marks the ledger");
});

test("nothing billable: a graph whose only paid step fails at the provider is refunded in full", async () => {
  const w = await world();
  const graph = { v: 1, nodes: [{ id: "t", type: "text", name: "Topic", fields: { text: "" } },
    { id: "b", type: "llm", name: "Critic", fields: { model: FLASH, maxTokens: 50, system: "FAIL on purpose." } }],
  links: [{ id: "l", from: { node: "t", port: "text" }, to: { node: "b", port: "prompt" } }] };
  const { pay, amount, run } = await quotePay(w, { graph, inputs: { Topic: "x" } });
  const billed0 = nano.s.billed.length;
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "run_failed");
  assert.equal(BigInt(result.structuredContent.receipt.refund.yocto), amount);
  assert.equal(rec.settlement ?? null, null);
  assert.match(text(result), /no step that ran costs you anything, so nothing is charged/);
  assert.equal(nano.s.billed.length, billed0, "the operator spent nothing either: net 0");
});

test("hosted time limit (s6): the finished llm is charged its model cost, the image cut off after it was sent its line, no fee", async () => {
  const w = await world({ runTimeoutMs: 1_500 });
  const graph = { v: 1, nodes: [
    { id: "n1", type: "text", name: "Idea", fields: { text: "" } },
    { id: "n2", type: "llm", name: "Prompt writer", fields: { model: FLASH, maxTokens: 50 } },
    { id: "n3", type: "image", name: "Poster", fields: { model: IMAGE, size: "1024x1024" } },
  ], links: [
    { id: "l1", from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } },
    { id: "l2", from: { node: "n2", port: "text" }, to: { node: "n3", port: "prompt" } },
  ] };
  const { pay, amount, run } = await quotePay(w, { graph, inputs: { Idea: "a lighthouse" } });
  nano.s.hangImages = true;
  let result;
  try { result = await run(); } finally { nano.s.hangImages = false; }
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial", text(result));
  // The image request left this server and the provider may bill it: charged its line ($0.009), the most it costs.
  assert.deepEqual(rec.settlement.nodes.map((n) => n.slice(0, 3)), [["n2", "410000", "r"], ["n3", "9000000", "b"]]);
  const charged = C(9_410_000n, NEAR_PAIR);
  assert.equal(BigInt(rec.settlement.chargedYocto), charged);
  assert.equal(BigInt(rec.settlement.refundYocto), amount - charged);
  assert.match(text(result), /^The run stopped at this server's time limit while "Poster" was running\./);
  assert.ok(text(result).includes(`partial: Prompt writer: ${REPLY}`), text(result));
  assert.ok(text(result).includes('"Poster" stopped after the provider accepted it, before its full price was stated, so it is charged at our own estimate, the most it can cost, $0.009'), text(result));
  // Said once: the receipt that follows the step sentences does not explain "Poster" again.
  assert.equal(explained(text(result)), 1, text(result));
  assert.doesNotMatch(text(result), /The provider reported no price for "Poster"/);
  // The structured receipt still lists the step charged its line.
  assert.deepEqual(result.structuredContent.receipt.actualCost.bound, [{ nodeId: "n3", name: "Poster", usd: "0.009", failed: true }]);
});

test("intake failafter: a video whose job the time limit cut off is charged its reported $0.25, no fee", async () => {
  const w = await world({ runTimeoutMs: 1_000 });
  const graph = { v: 1, nodes: [{ id: "v", type: "tvideo", name: "Waves", fields: { model: VIDEO, prompt: "waves", duration: "5" } }], links: [] };
  const { pay, amount, run } = await quotePay(w, { graph, inputs: {} });
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial", text(result));
  assert.deepEqual(rec.settlement.nodes.map((n) => n.slice(0, 3)), [["v", "250000000", "r"]]);
  assert.equal(BigInt(rec.settlement.chargedYocto), C(250_000_000n, NEAR_PAIR));
  assert.equal(BigInt(rec.settlement.refundYocto), amount - C(250_000_000n, NEAR_PAIR));
  assert.equal(rec.partial.count, 0, "nothing finished, so nothing to deliver");
  assert.match(text(result), /No finished step had an output we could return\./);
});

test("wallet mode (critic W1 S8): the $0.40032 invoice the wallet paid is charged, no fee; the operator nets 0", async () => {
  const w = await world({ wallet: true });
  const { pay, amount, run } = await quotePay(w, { graph: failAfterGraph({ maxTokens: 8000 }), inputs: { Topic: "anything" } });
  const billed0 = nano.s.billed.length;
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial", text(result));
  assert.equal(rec.settlement.nodes[0][0], "a");
  assert.equal(rec.settlement.nodes[0][1], "400320000");
  const charged = C(400_320_000n, NEAR_PAIR);
  assert.equal(BigInt(rec.settlement.chargedYocto), charged);
  assert.equal(BigInt(rec.settlement.refundYocto), amount - charged);
  // By hand: the wallet paid one invoice of $0.40032; the caller paid C($0.40032) ≥ that, by less than a yocto.
  const paid = nano.s.billed.slice(billed0);
  assert.deepEqual(paid, [{ kind: "invoice", usd: 0.40032 }]);
  const over = charged * NEAR_PAIR.usdNano - 400_320_000n * NEAR_PAIR.atomic;
  assert.ok(over >= 0n && over < NEAR_PAIR.usdNano);
  assert.ok(text(result).includes(`partial: Essay: ${REPLY}`));
});

test("wallet mode: a provider that took the payment and then failed the request is charged the invoice this server paid, not its line, no output", async () => {
  const w = await world({ wallet: true });
  const graph = { v: 1, nodes: [{ id: "t", type: "text", name: "Idea", fields: { text: "" } },
    { id: "l", type: "llm", name: "Writer", fields: { model: FLASH, maxTokens: 2000 } }],
  links: [{ id: "a", from: { node: "t", port: "text" }, to: { node: "l", port: "prompt" } }] };
  const { pay, amount, run } = await quotePay(w, { graph, inputs: { Idea: "REFUSE_AFTER_PAY: a lighthouse" } });
  const billed0 = nano.s.billed.length;
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial", text(result));
  // The invoice left the wallet and the provider may keep it: that amount is charged, and the record says it is the invoice.
  assert.deepEqual(rec.settlement.nodes.map((n) => [...n.slice(0, 3), n[5]]), [["l", "100000", "b", "invoice"]]);
  const charged = BigInt(rec.settlement.chargedYocto);
  assert.equal(charged, C(100_000n, NEAR_PAIR));
  assert.equal(BigInt(rec.settlement.refundYocto), amount - charged);
  assert.equal(rec.partial.count, 0);
  // By hand: the wallet paid $0.0001; the caller pays the same, no fee.
  assert.deepEqual(nano.s.billed.slice(billed0), [{ kind: "invoice", usd: 0.0001 }]);
  assert.ok(BigInt(rec.items[0][1]) > 100_000n, "the line is more than was paid");
  assert.doesNotMatch(text(result), /inv-\d|x402\/status/, "the operator's provider payment ids stay in the operator's log");
  // The payer reads why a step that produced nothing is charged: the provider was paid before it failed.
  assert.ok(text(result).includes(`"Writer" failed at the provider after the request was paid for or accepted, without stating its full price, so it is charged at what this server paid the provider for its request in advance, $0.0001.`), text(result));
  assert.equal(explained(text(result)), 1, text(result));
});

test("a provider that bills a step and then answers HTTP 500: api_key charges the caller nothing for it and says Leg 2 is a lower bound; wallet charges its invoice", async () => {
  const graph = failAfterGraph({ first: FLASH, maxTokens: 2000, second: "BILL_THEN_500 now." });
  for (const wallet of [false, true]) {
    const w = await world({ wallet });
    const args = { graph, inputs: { Topic: "anything" } };
    const { pay, amount, paid, run } = await quotePay(w, args);
    const billed0 = nano.s.billed.length;
    const result = await run();
    const rec = w.ledger.getQuote(pay.paymentId);
    const body = text(result), receipt = result.structuredContent.receipt;
    assert.equal(receipt.outcome, "failed_partial", body);
    // The provider billed both steps: $0.00041 each.
    const spentNano = BigInt(Math.round(sum(nano.s.billed.slice(billed0).map((b) => b.usd)) * 1e9));
    assert.equal(spentNano, 820_000n);
    const kept = amount - BigInt(rec.settlement.refundYocto);
    const keptNano = kept * NEAR_PAIR.usdNano / NEAR_PAIR.atomic;
    if (!wallet) {
      // api_key (design 4.2 "h"): the provider answered "Critic" with an error, so the caller pays nothing for it.
      // Its status is kept: a server error after which the provider may have billed the work.
      assert.deepEqual(rec.settlement.nodes, [["a", "410000", "r"], ["b", "0", "h", "http", 500]]);
      assert.equal(kept, C(410_000n, NEAR_PAIR));
      assert.ok(body.includes('"Critic" failed at the provider (HTTP 500), which stated no charge for it, so it costs you nothing'), body);
      assert.doesNotMatch(body, /"Critic" was refused by the provider/);
      // Leg 2 is what the provider reported, which leaves out the bill for "Critic": a lower bound, saying why.
      assert.deepEqual([receipt.legs[1].usd, receipt.legs[1].lowerBound, receipt.legs[1].lowerBoundWhy], ["0.00041", true, "failed_at_provider"]);
      assert.match(body, /Leg 2, model payment to NanoGPT: at least \$0\.00041 \([^;]*; a lower bound, as a step that failed at the provider may have been billed\)\./);
      assert.equal(receipt.settlement.nodes[1].httpStatus, 500);
      // By hand: the operator absorbs the one bill the caller does not pay, $0.00041 (rounding aside).
      const net = keptNano - spentNano;
      assert.ok(net >= -410_000n && net <= -410_000n + 2n, `operator net ${net} nano-USD`);
    } else {
      // Wallet (S3 R8): the step's own invoice had left the wallet before the provider failed it: charged that amount.
      assert.deepEqual(rec.settlement.nodes.map((n) => [...n.slice(0, 3), n[5]]), [["a", "410000", "r", undefined], ["b", "410000", "b", "invoice"]]);
      assert.equal(kept, C(820_000n, NEAR_PAIR));
      assert.ok(body.includes(`"Critic" failed at the provider after the request was paid for or accepted, without stating its full price, so it is charged at what this server paid the provider for its request in advance, $0.00041`), body);
      assert.equal(receipt.legs[1].lowerBoundWhy, undefined, "no unbilled step: the lower bound is the unpriced one, as before");
      // By hand: the caller pays the $0.00041 invoice for "Critic"; the operator loses nothing.
      assert.ok(keptNano >= spentNano, `operator net ${keptNano - spentNano} nano-USD`);
    }
    assert.equal(explained(body), wallet ? 1 : 0, "each step explained once");
    // A replay, after a restart, reads all of it from the record.
    const n = await w.restart();
    const again = await n.callTool({ name: "run_noodle", arguments: paid });
    assert.deepEqual(again.structuredContent.receipt, receipt);
    assert.equal(text(again).includes('failed at the provider'), true);
  }
});

test("wallet mode: FUNDING_OVER_BUDGET mid-run stops at the quote's limit: the limit wording, charged at most the cap", async () => {
  const w = await world({ wallet: true });
  const graph = failAfterGraph({ first: FLASH, maxTokens: 2000, second: "OVER the budget." });
  const { pay, amount, run } = await quotePay(w, { graph, inputs: { Topic: "a lighthouse" } });
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial", text(result));
  assert.deepEqual(rec.settlement.limitHit, { nodeId: "b" });
  assert.ok(BigInt(rec.settlement.chargedYocto) <= BigInt(rec.capYocto), "never more than the cap");
  assert.equal(BigInt(rec.settlement.chargedYocto), C(410_000n, NEAR_PAIR));
  assert.equal(BigInt(rec.settlement.refundYocto), amount - C(410_000n, NEAR_PAIR));
  // The run's budget refused Critic's invoice before it was paid: the costs so far ($0.00041) had not
  // reached the limit, so the line says paying for Critic would have passed it (S4 close; it used to say
  // the costs had reached it).
  assert.match(text(result), new RegExp(`^We stopped this run before "Critic": paying for that step would have taken this run's model costs past this quote's limit of \\$${rec.depositUsd.replace(".", "\\.")}, so it was not run\\. Our estimate was too low; that is on us\\. You pay only the model cost of the steps that finished, \\$0\\.00041, with no service fee`));
  assert.doesNotMatch(text(result), /model costs reached this quote's limit/);
  assert.deepEqual(result.structuredContent.receipt.settlement.limitHit, { nodeId: "b" });
});

test("wallet mode: a step whose payment the operator's own wallet failed to send costs nothing, and the provider is not blamed (S4 repair 2)", async () => {
  const w = await world({ wallet: true });
  const graph = failAfterGraph({ first: FLASH, maxTokens: 2000, second: "WALLETDOWN critique." });
  const { pay, amount, paid, run } = await quotePay(w, { graph, inputs: { Topic: "an outage" } });
  const billed0 = nano.s.billed.length, sent0 = nano.s.sent.size;
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  const body = text(result);
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial", body);
  // The run's budget debited Critic's invoice, then the send failed: nothing reached the provider for it.
  assert.equal(nano.s.sent.size - sent0, 1, "only Essay's invoice left the wallet");
  assert.deepEqual(nano.s.billed.slice(billed0), [{ kind: "invoice", usd: 0.00041 }]);
  assert.deepEqual(rec.settlement.nodes, [["a", "410000", "r"], ["b", "0", "w", "x402"]]);
  const charged = BigInt(rec.settlement.chargedYocto);
  assert.equal(charged, C(410_000n, NEAR_PAIR));
  assert.equal(BigInt(rec.settlement.refundYocto), amount - charged);
  // By hand: the wallet paid $0.00041 and the caller paid C($0.00041), at least that by less than a yocto.
  const over = charged * NEAR_PAIR.usdNano - 410_000n * NEAR_PAIR.atomic;
  assert.ok(over >= 0n && over < NEAR_PAIR.usdNano, `operator net ${over} (nano-USD x yocto)`);
  assert.ok(body.includes('"Critic" could not be paid for by this server, so it costs you nothing'), body);
  assert.doesNotMatch(body, /failed at the provider after the request was paid for/);
  assert.match(body, /Details: run stopped at "Critic": its payment to the model provider did not complete/);
  assert.equal(explained(body), 0, "no step is charged at the most it can cost");
  assert.ok(body.includes(`partial: Essay: ${REPLY}`));
  assert.doesNotMatch(body, /inv-\d|x402\/status/, "the operator's provider payment ids stay in the operator's log");
  // An exact-1 receipt never calls the payment a deposit.
  assert.match(body, /\nPaid [0-9.≈]+ NEAR \(tx /);
  assert.doesNotMatch(body, /NEAR deposit/);
  // The replay after a restart says the same.
  const n = await w.restart();
  const again = await n.callTool({ name: "run_noodle", arguments: paid });
  assert.deepEqual(again.structuredContent.receipt, result.structuredContent.receipt);
  assert.ok(text(again).includes('"Critic" could not be paid for by this server, so it costs you nothing'));
});

test("api_key: a run stopped at the quote's limit after a step cost more than its line is charged the cap, and every sentence says so (S4 repair 2)", async () => {
  const w = await world();
  // Essay's line is $0.075 (1,000 tokens of PRICEY); the stand-in bills it $0.32, so the spend meter stops Critic.
  const graph = failAfterGraph({ maxTokens: 1000, second: "Critique it." });
  const { pay, amount, paid, run } = await quotePay(w, { graph, inputs: { Topic: "limits" } });
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  const body = text(result), receipt = result.structuredContent.receipt;
  assert.equal(receipt.outcome, "failed_partial", body);
  assert.equal(rec.settlement.capped, true);
  assert.deepEqual(rec.settlement.limitHit, { nodeId: "b" });
  assert.deepEqual(rec.settlement.nodes, [["a", "320000000", "r"], ["b", "0", "s", "SPEND_LIMIT_REACHED"]]);
  assert.equal(rec.settlement.chargedYocto, rec.capYocto, "charged exactly the cap");
  assert.equal(BigInt(rec.settlement.refundYocto), amount - BigInt(rec.capYocto));
  assert.equal(rec.settlement.foldedYocto, "0");
  const capUsd = receipt.charged.usd;
  // The limit line calls the charge the most this quote allows, and names the model cost beside it.
  assert.ok(body.startsWith(`We stopped this run before "Critic" because its model costs reached this quote's limit of $${rec.depositUsd}. Our estimate was too low; that is on us. ` +
    `You pay $${capUsd}, the most this quote allows (the steps that ran cost $0.32 in models), with no service fee, and you receive what they produced.`), body.slice(0, 600));
  assert.doesNotMatch(body, /You pay only the model cost of the steps that finished/);
  // The steps' sentence gives their cost and what is paid of it.
  assert.ok(body.includes(`The model cost of the steps that ran: "Essay" $0.32, of which you pay only $${capUsd}, the most this quote allows. "Critic" was stopped at this quote's limit before its request was sent, so it costs you nothing.`), body);
  assert.doesNotMatch(body, /You pay only the model cost of the steps that ran, with no service fee: "Essay"/);
  assert.doesNotMatch(body, /The model cost of the steps that ran, with no service fee/);
  assert.match(body, /capped at the most this quote allows/);
  // A replay after a restart reads the same from the record.
  const n = await w.restart();
  const again = await n.callTool({ name: "run_noodle", arguments: paid });
  assert.deepEqual(again.structuredContent.receipt, receipt);
  assert.ok(text(again).startsWith(body.split("\n")[0]), "the same limit line");
  assert.ok(text(again).includes(`, of which you pay only $${capUsd}, the most this quote allows.`), "the same steps sentence");
});

test("abuse (4.7): one payer who makes the last step fail on purpose, again and again, pays every step's model cost and is counted", async () => {
  for (const wallet of [false, true]) {
    const w = await world({ wallet });
    let operatorNetNano = 0n;
    for (let i = 0; i < 3; i++) {
      const { pay, amount, run } = await quotePay(w, { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: `try ${i}` } });
      const billed0 = nano.s.billed.length;
      const result = await run();
      const rec = w.ledger.getQuote(pay.paymentId);
      assert.equal(result.structuredContent.receipt.outcome, "failed_partial");
      // By hand, in both modes: the provider billed $0.00041 (api_key: reported; wallet: one invoice).
      const spentNano = BigInt(Math.round(sum(nano.s.billed.slice(billed0).map((b) => b.usd)) * 1e9));
      assert.equal(spentNano, 410_000n);
      const kept = amount - BigInt(rec.settlement.refundYocto);
      assert.equal(kept, C(410_000n, NEAR_PAIR));
      operatorNetNano += kept * NEAR_PAIR.usdNano / NEAR_PAIR.atomic - spentNano;
    }
    // The operator lost no principal over the three runs (only the 20% margin a success would have earned).
    assert.ok(operatorNetNano >= 0n && operatorNetNano <= 3n, `operator net ${operatorNetNano} nano-USD`);
    const state = JSON.parse(await readFile(w.file, "utf8"));
    assert.deepEqual(recentExactSaleSignals({ near: state }), { seen: true, overruns: 0, limitStops: 0, payersOverRatio: 1 });
    assert.equal(recentPaidWorkflowFailures({ near: state, nano: { v: 2, quotes: [], owed: [] } }).near, 3);
  }
});

test("abuse (4.7): cheap successes beside expensive failures do not hide a payer, and ten failed runs count whatever else ran", () => {
  const now = Date.UTC(2026, 11, 15, 12), at = now - 3_600_000;
  const quotes = {};
  let n = 0;
  const runs = (payer, outcome, usd, count) => {
    for (let i = 0; i < count; i++) {
      quotes[`q${++n}`] = { terms: "exact-1", payer, outcome, status: outcome === "succeeded" ? "settled" : "failed", finishedAt: at,
        estimatedCostUsd: "5", settlement: { terms: "exact-1", meteredUsd: usd } };
    }
  };
  // Three failures on purpose at $0.30 each, beside four $0.0001 successes: 3 of 7 runs, but 99.96% of their model cost.
  runs("dodger.testnet", "failed_partial", "0.3", 3);
  runs("dodger.testnet", "succeeded", "0.0001", 4);
  // An honest payer with the same counts: the failures are 0.15% of their model cost.
  runs("honest.testnet", "failed_partial", "0.001", 3);
  runs("honest.testnet", "succeeded", "0.5", 4);
  // Ten failed runs in a day, beside eleven expensive successes.
  runs("busy.testnet", "failed_partial", "0.001", 10);
  runs("busy.testnet", "succeeded", "0.5", 11);
  const signals = recentExactSaleSignals({ near: { v: 1, quotes, meta: {} } }, now);
  assert.deepEqual(signals, { seen: true, overruns: 0, limitStops: 0, payersOverRatio: 2 });
  // Each on its own: only the dodger and the busy payer are flagged.
  const only = (payer) => recentExactSaleSignals({ near: { v: 1, quotes: Object.fromEntries(Object.entries(quotes).filter(([, q]) => q.payer === payer)) } }, now).payersOverRatio;
  assert.deepEqual(["dodger.testnet", "honest.testnet", "busy.testnet"].map(only), [1, 0, 1]);
  // A deposit-1 ledger has nothing to count.
  assert.deepEqual(recentExactSaleSignals({ near: { v: 1, quotes: { d: { status: "settled", outcome: "succeeded", payer: "p", finishedAt: at } } } }, now),
    { seen: false, overruns: 0, limitStops: 0, payersOverRatio: 0 });
});

test("partial outputs that cannot be stored: refunded in full, in the words of a result that could not be saved", async () => {
  const w = await world();
  const { pay, amount, run } = await quotePay(w, { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: "x" } });
  // The result store's directory (near/result-store.mjs) is a file: every write to it fails.
  const { writeFile, rm } = await import("node:fs/promises");
  await rm(join(w.out, ".near-results"), { recursive: true, force: true });
  await writeFile(join(w.out, ".near-results"), "not a directory");
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "run_failed", text(result));
  assert.equal(BigInt(result.structuredContent.receipt.refund.yocto), amount);
  assert.equal(rec.settlement ?? null, null);
  assert.match(text(result), /could not be saved|could not save/);
});

test("crash windows: killed after write 1, recover sends exactly the settlement's refund, once (resume first, then the caller)", async () => {
  const w = await world();
  const args = { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: "x" } };
  const { pay, amount, paid, run } = await quotePay(w, args);
  // The process dies at the refund: nothing is sent, the record keeps write 1.
  w.refunder.refund = () => new Promise(() => {});
  run().catch(() => {});
  for (let i = 0; i < 400 && !w.ledger.getQuote(pay.paymentId).settlement; i++) await new Promise((r) => setTimeout(r, 5));
  const at1 = JSON.parse(await readFile(w.file, "utf8")).quotes[pay.paymentId];
  assert.deepEqual([at1.status, at1.settlement.kind, at1.refundId ?? null], ["running", "failed_partial", null]);
  const refund = BigInt(at1.settlement.refundYocto), before = w.chain.balance(PAYER), refunds0 = refundTxs(w);
  const runs = nano.s.chatRuns;
  const n = await w.restart();
  const rec = n.ledger.getQuote(pay.paymentId);
  assert.deepEqual([rec.status, rec.outcome], ["failed", "failed_partial"], "never interrupted, never succeeded");
  assert.equal(w.chain.balance(PAYER) - before, refund, "exactly the settlement's refund");
  assert.ok(refund < amount);
  assert.equal(refundTxs(w) - refunds0, 1);
  assert.equal(nano.s.chatRuns, runs, "never run again");
  const again = await n.callTool({ name: "run_noodle", arguments: paid });
  assert.equal(again.structuredContent.receipt.outcome, "failed_partial");
  assert.ok(text(again).includes(`partial: Essay: ${REPLY}`), "the outputs survive the crash (stored in write 1)");
  await n.gate.sweep();
  assert.equal(refundTxs(w) - refunds0, 1, "nothing sent twice");
});

test("crash windows: killed after write 1, the caller retries before any restart sweep (pay, then resume)", async () => {
  const w = await world();
  const args = { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: "x" } };
  const { pay, paid, run } = await quotePay(w, args);
  w.refunder.refund = () => new Promise(() => {});
  run().catch(() => {});
  for (let i = 0; i < 400 && !w.ledger.getQuote(pay.paymentId).settlement; i++) await new Promise((r) => setTimeout(r, 5));
  const refund = BigInt(w.ledger.getQuote(pay.paymentId).settlement.refundYocto), before = w.chain.balance(PAYER), refunds0 = refundTxs(w);
  const n = w.fresh();
  const answer = await n.callTool({ name: "run_noodle", arguments: paid });
  assert.equal(answer.structuredContent.receipt.outcome, "failed_partial", text(answer));
  assert.match(text(answer), /^The run failed at "Critic"\./);
  assert.equal(w.chain.balance(PAYER) - before, refund);
  await n.gate.resume();
  await n.gate.sweep();
  assert.equal(refundTxs(w) - refunds0, 1, "one refund");
  assert.equal(n.ledger.getQuote(pay.paymentId).outcome, "failed_partial");
});

test("crash windows: killed after write 2 (the refund sent and journaled), a restart sends nothing more", async () => {
  const w = await world();
  const { pay, run } = await quotePay(w, { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: "x" } });
  const real = w.refunder.refund.bind(w.refunder);
  w.refunder.refund = async (...a) => { await real(...a); return new Promise(() => {}); };
  run().catch(() => {});
  const refunds0 = refundTxs(w);
  for (let i = 0; i < 400 && refundTxs(w) === refunds0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(w.ledger.getQuote(pay.paymentId).status, "running");
  const before = w.chain.balance(PAYER);
  const n = await w.restart();
  const rec = n.ledger.getQuote(pay.paymentId);
  assert.deepEqual([rec.status, rec.outcome], ["failed", "failed_partial"]);
  assert.ok(rec.refundId);
  assert.equal(w.chain.balance(PAYER), before, "no second refund");
  assert.equal(refundTxs(w) - refunds0, 1);
});

test("crash windows: write 2 throws, then the sweep (or the caller's retry) ends failed_partial in the D3 words, one refund", async () => {
  for (const by of ["sweep", "retry"]) {
    const w = await world();
    const { pay, paid, run } = await quotePay(w, { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: "x" } });
    // The refund cannot be queued right now (as maintenance.capture refuses one during a drain).
    const real = w.refunder.refund;
    w.refunder.refund = async () => { throw Object.assign(new Error("draining"), { code: "MAINTENANCE_DRAINING" }); };
    const pending = await run();
    const at = w.ledger.getQuote(pay.paymentId);
    assert.deepEqual([at.status, at.settlement.kind, at.outcome ?? null], ["running", "failed_partial", null], "write 1 only");
    // As a success's pending answer does: the caller is told to call again for the outputs and the receipt.
    assert.match(text(pending), /^Your run failed after some steps ran, and their charge is recorded\./, text(pending));
    assert.equal(pending.structuredContent.payment.retryable, true);
    w.refunder.refund = real;
    const refunds0 = refundTxs(w), before = w.chain.balance(PAYER);
    // Concurrent retries and a sweep: exactly one refund, the same answer each time.
    const answers = await Promise.all([
      ...(by === "sweep" ? [w.gate.sweep().then(() => null)] : []),
      call(w, paid), call(w, paid), call(w, paid),
    ]);
    if (by === "sweep") await w.gate.sweep();
    const rec = w.ledger.getQuote(pay.paymentId);
    assert.deepEqual([rec.status, rec.outcome], ["failed", "failed_partial"]);
    assert.equal(w.chain.balance(PAYER) - before, BigInt(rec.settlement.refundYocto));
    assert.equal(refundTxs(w) - refunds0, 1, "exactly one refund");
    const last = await call(w, paid);
    assert.equal(last.structuredContent.receipt.outcome, "failed_partial");
    assert.match(text(last), /^The run failed at "Critic"\./);
    assert.ok(text(last).includes(`partial: Essay: ${REPLY}`), "the outputs are delivered once the refund is recorded");
    assert.ok(answers.filter(Boolean).every((a) => a.structuredContent?.receipt?.outcome === "failed_partial" || /being processed|still/i.test(text(a))));
  }
});

test("a refund broadcast that fails is recorded with write 3, and a restart sends that same refund once", async () => {
  const w = await world();
  const { pay, paid, run } = await quotePay(w, { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: "x" } });
  w.chain.failSendTx = 1_000; // the RPC refuses every broadcast: the refund is signed and journaled, not sent
  const first = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.deepEqual([rec.status, rec.outcome], ["failed", "failed_partial"]);
  assert.ok(rec.refundId);
  assert.equal(first.structuredContent.receipt.refund.status, "pending");
  w.chain.failSendTx = 0;
  const refunds0 = refundTxs(w), before = w.chain.balance(PAYER);
  const n = await w.restart();
  await n.callTool({ name: "run_noodle", arguments: paid });
  assert.equal(w.chain.balance(PAYER) - before, BigInt(rec.settlement.refundYocto));
  assert.equal(refundTxs(w) - refunds0, 1);
});

test("--out-ttl: a failed run's media are swept like any output; the record, the result store and the replay are kept", async () => {
  const w = await world();
  const graph = { v: 1, nodes: [
    { id: "n1", type: "text", name: "Idea", fields: { text: "" } },
    { id: "n2", type: "llm", name: "Writer", fields: { model: FLASH, maxTokens: 50 } },
    { id: "n3", type: "image", name: "Poster", fields: { model: IMAGE, size: "1024x1024" } },
    { id: "n4", type: "llm", name: "Critic", fields: { model: FLASH, maxTokens: 50, system: "FAIL on purpose." } },
  ], links: [
    { id: "l1", from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } },
    { id: "l2", from: { node: "n2", port: "text" }, to: { node: "n3", port: "prompt" } },
    { id: "l3", from: { node: "n3", port: "image" }, to: { node: "n4", port: "image" } },
  ] };
  const args = { graph, inputs: { Idea: "a lighthouse" } };
  const quoted = await call(w, args);
  if (quoted.isError) {
    // An llm that takes no image: the image is a sink, and the critic fails only once it is done.
    graph.links[2] = { id: "l3", from: { node: "n2", port: "text" }, to: { node: "n4", port: "prompt" } };
  }
  let imageDone;
  nano.s.failAfter = new Promise((r) => { imageDone = r; });
  const { pay, paid, run } = await quotePay(w, args);
  const watch = setInterval(() => { if (nano.s.billed.some((b) => b.kind === "image")) imageDone(); }, 5);
  let result;
  try { result = await run(); } finally { clearInterval(watch); imageDone(); nano.s.failAfter = null; }
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial", text(result));
  assert.equal(rec.partial.count, 2, "the image and the writer's text");
  const media = (await readdir(w.out)).filter((f) => /\.png$/.test(f));
  assert.equal(media.length, 1);
  const kept = (await readdir(w.out)).filter((f) => !/\.png$/.test(f)).sort();
  const deleted = await sweepOutDir({ dir: w.out, ttlMs: 1, now: () => Date.now() + 60_000 });
  assert.equal(deleted, 1, "the failed run's media is swept like a success's");
  assert.deepEqual((await readdir(w.out)).sort(), kept, "the ledger and the result store are never swept");
  const n = await w.restart();
  const replay = await n.callTool({ name: "run_noodle", arguments: paid });
  assert.equal(replay.structuredContent.receipt.outcome, "failed_partial");
  assert.ok(text(replay).includes(`partial: Writer: ${REPLY}`), "the text outlives the media");
});

test("operational state: deposit-1 and exact-1 records side by side are counted and owed correctly", async () => {
  const w = await world();
  const ok = await quotePay(w, { graph: failAfterGraph({ first: FLASH, maxTokens: 2000, second: "One word." }), inputs: { Topic: "x" } });
  assert.equal((await ok.run()).structuredContent.receipt.outcome, "succeeded");
  const bad = await quotePay(w, { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: "x" } });
  w.chain.failSendTx = 1_000;
  await bad.run();
  w.chain.failSendTx = 0;
  const state = JSON.parse(await readFile(w.file, "utf8"));
  const nanoState = { v: 2, quotes: [], owed: [] };
  // The failed_partial refund is signed and unsent: what is owed is the settlement's refund, never what was paid.
  const partial = state.quotes[bad.pay.paymentId];
  assert.equal(partial.outcome, "failed_partial");
  const owed = paymentLiabilities({ nano: nanoState, near: state }, { now: Date.now() });
  assert.equal(owed.nearYocto, BigInt(partial.settlement.refundYocto));
  assert.ok(owed.nearYocto < bad.amount);
  // A deposit-1 failure next to them, as a pre-exact binary wrote it, still owed in full until its refund is sent.
  const legacy = { ...structuredClone(partial), id: "legacy", status: "failed", outcome: "run_failed", refundId: null, finishedAt: Date.now() };
  for (const k of ["terms", "settlement", "partial", "capYocto", "floorYocto", "items"]) delete legacy[k];
  state.quotes.legacy = legacy;
  assert.equal(recentPaidWorkflowFailures({ near: state, nano: nanoState }).near, 2, "run_failed and failed_partial both count");
  const both = paymentLiabilities({ nano: nanoState, near: state }, { now: Date.now() });
  assert.equal(both.nearYocto, BigInt(partial.settlement.refundYocto) + BigInt(legacy.paidYocto));
  assert.deepEqual(recentExactSaleSignals({ near: state }), { seen: true, overruns: 0, limitStops: 0, payersOverRatio: 0 });
});

// ---- S4 close: a workflow whose recipe is not the caller's returns only its finished outputs ----

/** What an exact-1 quote of such a workflow says a failed run costs, before payment (src/sale/words.mjs failureWords). */
const SINKS_FAILURE = "If the run fails after some steps ran, you pay only the model cost of the steps that ran, with no service fee, and you receive this workflow's finished outputs, if any; its other steps stay private. You pay that model cost also when no finished output comes back.";
const SINKS_ON_FAILURE = "model cost of the steps that ran, no fee, also when no finished output is returned";
/** The first line of such a run that failed at `step` with none of its outputs. */
const noneBack = (step) => `The run failed at "${step}". No finished output of this workflow came back; its steps stay private, and what each one cost is listed below. You pay only the model cost of the steps that ran, with no service fee, and everything else you sent comes back.`;
const HOSTED = { paymentTool: "run_workflow" }; // as src/hosted-workflows.mjs calls the gate

/**
 * A creator's recipe: Topic → "Secret writer" (a private step) → "Poster" (an image, a final
 * output); the writer also feeds "Critic" (a final output). `critic` is Critic's system prompt
 * (FAIL makes the provider refuse it); `poster: false` leaves the image out.
 */
function recipeGraph({ critic = "FAIL on purpose.", poster = true } = {}) {
  return { v: 1, nodes: [
    { id: "t", type: "text", name: "Topic", fields: { text: "" } },
    { id: "a", type: "llm", name: "Secret writer", fields: { model: FLASH, maxTokens: 2000, system: "house recipe" } },
    ...(poster ? [{ id: "i", type: "image", name: "Poster", fields: { model: IMAGE, size: "1024x1024" } }] : []),
    { id: "b", type: "llm", name: "Critic", fields: { model: FLASH, maxTokens: 50, system: critic } },
  ], links: [
    { id: "l1", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } },
    ...(poster ? [{ id: "l2", from: { node: "a", port: "text" }, to: { node: "i", port: "prompt" } }] : []),
    { id: "l3", from: { node: "a", port: "text" }, to: { node: "b", port: "prompt" } },
  ] };
}

/** Resolves a moment after the stand-in bills its next image (its output written by then), or after 3 s. */
function afterNextImage() {
  const n0 = nano.s.billed.length;
  return new Promise((resolve) => {
    const t = setInterval(() => {
      if (nano.s.billed.slice(n0).some((b) => b.kind === "image")) { clearInterval(t); setTimeout(resolve, 150); }
    }, 5);
    setTimeout(() => { clearInterval(t); resolve(); }, 3000);
  });
}

test("creator-hosted workflow (run_workflow): the quote and price_noodle state the finished-outputs terms; a failed run with a finished output is charged the model cost of the steps that ran and returns only that output, named (NEAR and USDC)", async () => {
  for (const usdc of [false, true]) {
    const w = await world({ usdc });
    const args = { graph: recipeGraph(), inputs: { Topic: "storm" }, ...(usdc && { _pay_with: "usdc" }) };
    // Before payment: the quote's sentence and its structured terms, and price_noodle's.
    const q = await w.callTool({ name: "run_noodle", arguments: args }, HOSTED);
    assert.ok(!q.isError, text(q).slice(0, 2000));
    assert.ok(text(q).includes(SINKS_FAILURE), text(q).slice(0, 3000));
    assert.doesNotMatch(text(q), /you receive what they produced/);
    assert.equal(q.structuredContent.price.onFailure, SINKS_ON_FAILURE);
    const priced = await w.callTool({ name: "price_noodle", arguments: { graph: recipeGraph(), inputs: { Topic: "storm" } } }, HOSTED);
    assert.ok(text(priced).includes(SINKS_FAILURE), text(priced).slice(0, 3000));
    assert.equal(priced.structuredContent.price.onFailure, SINKS_ON_FAILURE);
    // The caller's own graph keeps its terms.
    const own = await w.callTool({ name: "price_noodle", arguments: { graph: recipeGraph(), inputs: { Topic: "storm" } } });
    assert.equal(own.structuredContent.price.onFailure, "model cost of the steps that ran, no fee");
    assert.ok(!text(own).includes(SINKS_FAILURE));

    const pay = q.structuredContent.payment;
    const { amount, tx } = transfer(w, pay);
    const paid = { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
    const billed0 = nano.s.billed.length, refunds0 = refundTxs(w);
    nano.s.failAfter = afterNextImage(); // Critic fails once Poster has finished
    let result;
    try { result = await w.callTool({ name: "run_noodle", arguments: paid }, HOSTED); } finally { nano.s.failAfter = null; }
    const rec = w.ledger.getQuote(pay.paymentId);
    const body = text(result), receipt = result.structuredContent.receipt;
    assert.equal(receipt.outcome, "failed_partial", body.slice(0, 2000));
    assert.equal(rec.resumeTool, "run_workflow");
    // Charged the model cost of every step that ran, the private writer's included, with no fee.
    const pair = usdc ? USDC_PAIR : NEAR_PAIR;
    assert.deepEqual(rec.settlement.nodes.map((n) => n.slice(0, 3)).sort(), [["a", "410000", "r"], ["b", "0", "h"], ["i", "9000000", "r"]]);
    assert.equal(rec.settlement.feeYocto, "0");
    assert.equal(BigInt(rec.settlement.chargedYocto), C(9_410_000n, pair));
    assert.equal(BigInt(rec.settlement.refundYocto), amount - C(9_410_000n, pair));
    assert.equal(sum(nano.s.billed.slice(billed0).map((b) => b.usd)), 0.00941, "the operator paid what the caller is charged");
    assert.equal(refundTxs(w) - refunds0, 1, "one refund transfer");
    // Only the finished output is returned, and named; the private step's text is not.
    assert.deepEqual([rec.partial.count, rec.partial.outputs], [1, ["i"]]);
    assert.match(body, /^The run failed at "Critic"\. This workflow returns only its finished outputs, and its other steps stay private: you receive "Poster", below\. You pay only the model cost of the steps that ran, with no service fee, and everything else you sent comes back\./);
    assert.ok(!body.includes(REPLY) && !/partial: /.test(body), "the private step's output is not shown");
    assert.match(body, /\nPoster: http:\/\/127\.0\.0\.1:1\/out\/\S+\.png/);
    // The receipt says the same, in its words and its fields.
    assert.ok(body.includes(`You received this workflow's finished outputs ("Poster"); its other steps stay private.`), body.slice(-2500));
    assert.equal(receipt.settlement.deliver, "sinks");
    assert.deepEqual(receipt.settlement.partial.outputs, [{ nodeId: "i", name: "Poster", label: '"Poster"' }]);
    if (usdc) assert.match(body, /Charged 0\.00941 USDC: the model cost of the steps that ran \(\$0\.00941\), rounded up to whole micro-USDC, with no service fee\. You received this workflow's finished outputs \("Poster"\); its other steps stay private\./);
    // A replay after a restart: the same first line, output and receipt; nothing runs or is sent again.
    const runs = nano.s.chatRuns;
    const n = await w.restart();
    const again = await n.callTool({ name: "run_noodle", arguments: paid }, HOSTED);
    assert.equal(text(again).split("\n")[0], body.split("\n")[0]);
    assert.match(text(again), /\nPoster: http:\/\/127\.0\.0\.1:1\/out\/\S+\.png/);
    assert.ok(!text(again).includes(REPLY));
    assert.deepEqual(again.structuredContent.receipt, receipt);
    assert.equal(nano.s.chatRuns, runs);
    assert.equal(refundTxs(w) - refunds0, 1);
  }
});

test("creator-hosted workflow: a failed run that returns none of its finished outputs is charged the model cost of the steps that ran, no fee, no creator payout, and says so", async () => {
  const w = await world();
  const args = { graph: recipeGraph({ poster: false }), inputs: { Topic: "storm" } };
  const q = await w.callTool({ name: "run_noodle", arguments: args }, HOSTED);
  assert.ok(text(q).includes(SINKS_FAILURE));
  const pay = q.structuredContent.payment;
  const { amount, tx } = transfer(w, pay);
  const paid = { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
  const billed0 = nano.s.billed.length, refunds0 = refundTxs(w);
  const result = await w.callTool({ name: "run_noodle", arguments: paid }, HOSTED);
  const rec = w.ledger.getQuote(pay.paymentId);
  const body = text(result);
  const receipt = result.structuredContent.receipt;
  assert.equal(receipt.outcome, "failed_partial", body.slice(0, 2000));
  const charged = C(410_000n, NEAR_PAIR);
  assert.deepEqual([BigInt(receipt.charged.yocto), BigInt(receipt.refund.yocto)], [charged, amount - charged]);
  assert.deepEqual([rec.status, rec.outcome, rec.settlement.feeYocto, rec.partial.count, rec.partial.outputs], ["failed", "failed_partial", "0", 0, []]);
  assert.equal(body.split("\n")[0], noneBack("Critic"));
  assert.ok(body.includes(`The model cost of the steps that ran: "Secret writer" $0.00041. "Critic" was refused by the provider, so it costs you nothing.`), body.slice(0, 2500));
  assert.ok(body.includes("None of this workflow's finished outputs came back; its steps stay private."), body.slice(-2000));
  assert.ok(!body.includes(REPLY) && !/partial: /.test(body), "the private step's output is not shown");
  assert.equal(refundTxs(w) - refunds0, 1, "one refund, of the rest");
  // The writer ran and was billed: the caller pays exactly that, and the operator absorbs nothing.
  assert.deepEqual(nano.s.billed.slice(billed0), [{ kind: "chat", usd: 0.00041 }]);
  assert.equal(rec.absorbed, undefined);
  // The same after a restart.
  const n = await w.restart();
  const again = await n.callTool({ name: "run_noodle", arguments: paid }, HOSTED);
  assert.deepEqual(again.structuredContent.receipt, receipt);
  assert.equal(text(again).split("\n")[0], body.split("\n")[0]);
  assert.equal(refundTxs(w) - refunds0, 1);
});

test("operator's saved tool (--graphs): its quote states the finished-outputs terms, and a failed run returns only its finished outputs (api_key and wallet)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "near-failed-partial-graphs-"));
  await writeFile(join(dir, "house-poster.json"), JSON.stringify(recipeGraph()));
  for (const wallet of [false, true]) {
    const w = await world({ wallet, dirs: [dir] });
    const q = await w.callTool({ name: "house-poster", arguments: { Topic: "storm" } });
    assert.ok(!q.isError, text(q).slice(0, 2000));
    assert.ok(text(q).includes(SINKS_FAILURE), text(q).slice(0, 3000));
    assert.equal(q.structuredContent.price.onFailure, SINKS_ON_FAILURE);
    const pay = q.structuredContent.payment;
    const { tx } = transfer(w, pay);
    const paid = { Topic: "storm", _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
    nano.s.failAfter = afterNextImage();
    let result;
    try { result = await w.callTool({ name: "house-poster", arguments: paid }); } finally { nano.s.failAfter = null; }
    const rec = w.ledger.getQuote(pay.paymentId);
    const body = text(result);
    assert.equal(result.structuredContent.receipt.outcome, "failed_partial", body.slice(0, 2000));
    assert.equal(rec.settlement.feeYocto, "0");
    assert.deepEqual(rec.partial.outputs, ["i"]);
    assert.match(body, /^The run failed at "Critic"\. This workflow returns only its finished outputs, and its other steps stay private: you receive "Poster", below\./);
    assert.ok(!body.includes(REPLY) && !/partial: /.test(body), "the saved tool's private step is not shown");
    assert.equal(result.structuredContent.receipt.settlement.deliver, "sinks");
    // The same graph as the caller's own run_noodle graph keeps every finished step (the s10 test), and its quote says so.
    const own = await call(w, { graph: recipeGraph(), inputs: { Topic: "storm" } });
    assert.equal(own.structuredContent.price.onFailure, "model cost of the steps that ran, no fee");
    assert.ok(text(own).includes("you receive what they produced") && !text(own).includes(SINKS_FAILURE));
  }
});

test("a failed run's Details never show a provider media URL on exact-1: only its host (the operator's log keeps it whole)", async () => {
  const MEDIA = "https://media.provider.example/secret-token-4f2a/out.png?sig=abc123";
  const imageAfterText = { v: 1, nodes: [
    { id: "t", type: "text", name: "Topic", fields: { text: "" } },
    { id: "a", type: "llm", name: "Prompt writer", fields: { model: FLASH, maxTokens: 2000 } },
    { id: "i", type: "image", name: "Poster", fields: { model: IMAGE, size: "1024x1024" } },
  ], links: [
    { id: "l1", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } },
    { id: "l2", from: { node: "a", port: "text" }, to: { node: "i", port: "prompt" } },
  ] };
  const imageOnly = { v: 1, nodes: [
    { id: "t", type: "text", name: "Topic", fields: { text: "" } },
    { id: "i", type: "image", name: "Poster", fields: { model: IMAGE, size: "1024x1024" } },
  ], links: [{ id: "l1", from: { node: "t", port: "text" }, to: { node: "i", port: "prompt" } }] };
  // [graph, the outcome: the writer's text is returned (failed_partial), or nothing billable is (a full refund)]
  for (const [graph, outcome] of [[imageAfterText, "failed_partial"], [imageOnly, "run_failed"]]) {
    const w = await world();
    const { paid, run } = await quotePay(w, { graph, inputs: { Topic: "a lighthouse" } });
    nano.s.imageUrl = MEDIA;
    let result;
    try { result = await run(); } finally { nano.s.imageUrl = null; }
    const body = text(result);
    assert.equal(result.structuredContent.receipt.outcome, outcome, body.slice(0, 2000));
    assert.ok(!body.includes("secret-token-4f2a") && !body.includes("sig=abc123"), `${outcome}: the media URL is not shown`);
    assert.ok(!JSON.stringify(result.structuredContent).includes("secret-token-4f2a"), `${outcome}: nor in the structured content`);
    assert.match(body, /Details: [^\n]*https:\/\/media\.provider\.example\/…/, `${outcome}: its host is`);
    // (The engine's own message already leaves out the query.)
    assert.ok(w.logs.some((l) => l.includes(MEDIA.split("?")[0])), `${outcome}: the operator's log keeps the whole URL`);
    const n = await w.restart();
    const again = await n.callTool({ name: "run_noodle", arguments: paid });
    assert.ok(!text(again).includes("secret-token-4f2a"), `${outcome}: nor after a restart`);
  }
});

test("a failed_partial charge above the quoted bound for the graph's models says it is the estimate's error, as a success does; within the bound, nothing is added", async () => {
  // Essay's line at 4,000 tokens of PRICEY is about $0.30; the stand-in bills $0.32: within what the quote allows.
  let w = await world();
  let s = await quotePay(w, { graph: failAfterGraph(), inputs: { Topic: "anything" } });
  let result = await s.run();
  let rec = w.ledger.getQuote(s.pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial");
  assert.equal(rec.settlement.capped, false);
  assert.ok(Number(rec.estimatedCostUsd) < 0.32, `the bound ${rec.estimatedCostUsd} is below the $0.32 billed`);
  assert.ok(text(result).includes(`The steps that ran cost $0.32 in models, more than the $${rec.estimatedCostUsd} we quoted as the most this graph's models can cost. ` +
    "That is our estimate's error, and the charge, their model cost with no service fee, stays within what this quote allows."), text(result).slice(0, 3000));
  // Above what the quote allows: the charge is capped and the sentence names it.
  w = await world();
  s = await quotePay(w, { graph: failAfterGraph({ maxTokens: 1000, second: "Critique it." }), inputs: { Topic: "limits" } });
  result = await s.run();
  rec = w.ledger.getQuote(s.pay.paymentId);
  assert.equal(rec.settlement.capped, true);
  const capUsd = result.structuredContent.receipt.charged.usd;
  assert.ok(text(result).includes(`The steps that ran cost $0.32 in models, more than the $${rec.estimatedCostUsd} we quoted as the most this graph's models can cost. ` +
    `That is our estimate's error: you pay $${capUsd}, the most this quote allows, and we cover the rest.`), text(result).slice(0, 3000));
  const n = await w.restart();
  const again = await n.callTool({ name: "run_noodle", arguments: s.paid });
  assert.ok(text(again).includes(`That is our estimate's error: you pay $${capUsd}, the most this quote allows, and we cover the rest.`), "the replay says it too");
  // Within the bound ($0.00041 of a cheap model): no such sentence.
  w = await world();
  s = await quotePay(w, { graph: failAfterGraph({ first: FLASH, maxTokens: 2000 }), inputs: { Topic: "anything" } });
  result = await s.run();
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial");
  assert.doesNotMatch(text(result), /we quoted as the most this graph's models can cost|estimate's error/);
});

// ---- S4 close, repair 2 ----

/**
 * A creator's recipe whose one other final output is a join no model step needs to feed: Topic →
 * "Secret writer" (private) → "Critic" (a final output the provider refuses); "Topic preview" joins a
 * fixed "Label" with `joinFrom`'s text: the caller's own Topic ("t"), or the writer's output ("a").
 */
function staticSinkGraph({ joinFrom = "t" } = {}) {
  return { v: 1, nodes: [
    { id: "t", type: "text", name: "Topic", fields: { text: "" } },
    { id: "a", type: "llm", name: "Secret writer", fields: { model: FLASH, maxTokens: 2000, system: "house recipe" } },
    { id: "b", type: "llm", name: "Critic", fields: { model: FLASH, maxTokens: 50, system: "FAIL on purpose." } },
    { id: "k", type: "text", name: "Label", fields: { text: "You asked about:" } },
    { id: "j", type: "join", name: "Topic preview", fields: {} },
  ], links: [
    { id: "l1", from: { node: "t", port: "text" }, to: { node: "a", port: "prompt" } },
    { id: "l2", from: { node: "a", port: "text" }, to: { node: "b", port: "prompt" } },
    { id: "l3", from: { node: "k", port: "text" }, to: { node: "j", port: "a" } },
    { id: "l4", from: { node: joinFrom, port: "text" }, to: { node: "j", port: "b" } },
  ] };
}

test("a hosted workflow or saved tool whose only finished output is a label joined to the caller's input is charged the billed step's cost and returns that output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "near-failed-partial-static-"));
  await writeFile(join(dir, "house-preview.json"), JSON.stringify(staticSinkGraph()));
  for (const kind of ["hosted", "saved"]) {
    for (const wallet of [false, true]) {
      const label = `${kind} ${wallet ? "wallet" : "api_key"}`;
      const w = await world({ wallet, dirs: kind === "saved" ? [dir] : [] });
      const invoke = (args) => (kind === "hosted"
        ? w.callTool({ name: "run_noodle", arguments: { graph: staticSinkGraph(), inputs: { Topic: "storm" }, ...args } }, HOSTED)
        : w.callTool({ name: "house-preview", arguments: { Topic: "storm", ...args } }));
      const q = await invoke({});
      assert.ok(text(q).includes(SINKS_FAILURE), `${label}: ${text(q).slice(0, 2000)}`);
      const pay = q.structuredContent.payment;
      const { amount, tx } = transfer(w, pay);
      const billed0 = nano.s.billed.length, refunds0 = refundTxs(w);
      const result = await invoke({ _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER });
      const rec = w.ledger.getQuote(pay.paymentId);
      const body = text(result);
      // The writer ran and was billed: the caller pays that, and gets the one output that finished.
      assert.deepEqual(nano.s.billed.slice(billed0), [{ kind: wallet ? "invoice" : "chat", usd: 0.00041 }], label);
      assert.equal(result.structuredContent.receipt.outcome, "failed_partial", `${label}: ${body.slice(0, 1500)}`);
      assert.deepEqual([rec.outcome, rec.partial.outputs, rec.settlement.feeYocto], ["failed_partial", ["j"], "0"], label);
      const charged = C(410_000n, NEAR_PAIR);
      assert.deepEqual([BigInt(rec.settlement.chargedYocto), BigInt(rec.settlement.refundYocto)], [charged, amount - charged], label);
      assert.equal(refundTxs(w) - refunds0, 1, `${label}: one refund`);
      assert.ok(body.includes("You asked about:") && !body.includes(REPLY), `${label}: its finished output, never a private step's`);
    }
  }
  // The same output fed by the writer holds work the caller paid for: settled failed_partial and returned, named.
  const w = await world();
  const args = { graph: staticSinkGraph({ joinFrom: "a" }), inputs: { Topic: "storm" } };
  const q = await w.callTool({ name: "run_noodle", arguments: args }, HOSTED);
  const pay = q.structuredContent.payment;
  const { tx } = transfer(w, pay);
  const result = await w.callTool({ name: "run_noodle", arguments: { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER } }, HOSTED);
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "failed_partial", text(result).slice(0, 1500));
  assert.deepEqual(rec.partial.outputs, ["j"]);
  assert.equal(BigInt(rec.settlement.chargedYocto), C(410_000n, NEAR_PAIR));
  assert.match(text(result), /^The run failed at "Critic"\. This workflow returns only its finished outputs, and its other steps stay private: you receive "Topic preview", below\./);
  assert.ok(text(result).includes(`\nYou asked about: ${REPLY}\n`), "the joined output is returned");
  assert.equal(rec.absorbed, undefined);
});

test("a hosted workflow that returns no output: the first line says so in wallet mode too, and the step paid for in advance is charged at that amount", async () => {
  for (const kind of ["hosted", "own"]) {
    const w = await world({ wallet: true });
    // Critic, the only final output, is paid for and then fails at the provider (HTTP 500).
    const args = { graph: failAfterGraph({ first: FLASH, maxTokens: 2000, second: "BILL_THEN_500 now." }), inputs: { Topic: "storm" } };
    const ctx = kind === "hosted" ? HOSTED : undefined;
    const q = await w.callTool({ name: "run_noodle", arguments: args }, ctx);
    const pay = q.structuredContent.payment;
    const { amount, tx } = transfer(w, pay);
    const result = await w.callTool({ name: "run_noodle", arguments: { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER } }, ctx);
    const body = text(result), rec = w.ledger.getQuote(pay.paymentId);
    if (kind === "own") {
      // A caller's own graph gets the writer's output: settled failed_partial as before.
      assert.equal(result.structuredContent.receipt.outcome, "failed_partial", body.slice(0, 1500));
      continue;
    }
    assert.equal(result.structuredContent.receipt.outcome, "failed_partial", body.slice(0, 1500));
    // Both steps' invoices ($0.00041 each) were paid: charged, though nothing came back.
    assert.equal(BigInt(result.structuredContent.receipt.refund.yocto), amount - C(820_000n, NEAR_PAIR));
    assert.equal(body.split("\n")[0], noneBack("Critic"));
    assert.doesNotMatch(body, /operator's and needs nothing from you/, "never called the operator's cost when it is charged");
    assert.doesNotMatch(body, /inv-\d|x402\/status/, "the provider payment ids stay in the operator's log");
    assert.ok(w.logs.some((l) => /provider payment inv-\d+ was paid, then the step did not complete/.test(l)));
    assert.equal(rec.absorbed?.limitHit, undefined);
  }
});

test("the quote's limit stopping a run before any output: said as the limit (refused before paying, or the costs reached it), charged the steps that ran, never above the limit, and counted for the estimator alert", async () => {
  const cases = [
    // Wallet: the run's budget refuses Critic's $5 invoice; the writer's $0.00041 was paid.
    { label: "hosted wallet", wallet: true, graph: failAfterGraph({ first: FLASH, maxTokens: 2000, second: "OVER the budget." }), refused: true, metered: "0.00041", capped: false },
    // API key: Essay's line is $0.075 and the stand-in bills $0.32, so the spend meter stops Critic.
    { label: "hosted api_key", wallet: false, graph: failAfterGraph({ maxTokens: 1000, second: "Critique it." }), refused: false, metered: "0.32", capped: true },
  ];
  for (const { label, wallet, graph, refused, metered, capped } of cases) {
    const w = await world({ wallet });
    const args = { graph, inputs: { Topic: "storm" } };
    const q = await w.callTool({ name: "run_noodle", arguments: args }, HOSTED);
    const pay = q.structuredContent.payment;
    const { amount, tx } = transfer(w, pay);
    const paid = { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
    const result = await w.callTool({ name: "run_noodle", arguments: paid }, HOSTED);
    const body = text(result), rec = w.ledger.getQuote(pay.paymentId);
    assert.equal(result.structuredContent.receipt.outcome, "failed_partial", `${label}: ${body.slice(0, 1500)}`);
    const charged = BigInt(rec.settlement.chargedYocto);
    assert.equal(charged, capped ? BigInt(rec.capYocto) : C(410_000n, NEAR_PAIR), label);
    assert.equal(BigInt(result.structuredContent.receipt.refund.yocto), amount - charged, label);
    const why = refused
      ? `We stopped this run before "Critic": paying for that step would have taken this run's model costs past this quote's limit of $${rec.depositUsd}, so it was not run.`
      : `We stopped this run before "Critic" because its model costs reached this quote's limit of $${rec.depositUsd}.`;
    const paid1 = capped ? `You pay $${result.structuredContent.receipt.charged.usd}, the most this quote allows (the steps that ran cost $0.32 in models)` : "You pay only the model cost of the steps that finished, $0.00041";
    assert.equal(body.split("\n")[0], `${why} Our estimate was too low; that is on us. ${paid1}, with no service fee, and you receive no finished output, because none was made; this workflow's steps stay private. A new quote prices the rest.`, label);
    assert.doesNotMatch(body.split("\n")[0], /payment to the provider did not complete|deposit/, label);
    // Critic was never sent: its Details say where the limit stopped the run, not that it failed there (S6 carry-over 5).
    assert.ok(body.includes(`Details: stopped before "Critic" at this quote's limit. This workflow's steps stay private, so the error's own text is not shown.`), `${label}: ${body.slice(0, 1500)}`);
    assert.doesNotMatch(body, /run failed at "Critic"/, label);
    // Kept for the operator: the model cost and where the limit stopped the run.
    assert.deepEqual([rec.settlement.meteredUsd, rec.settlement.capped, rec.absorbed], [metered, capped, undefined], label);
    const state = JSON.parse(await readFile(w.file, "utf8"));
    assert.equal(recentExactSaleSignals({ near: state }).limitStops, 1, `${label}: the estimator alert counts it`);
    // A replay after a restart: the same first line; nothing is sent again.
    const refunds0 = refundTxs(w);
    const n = await w.restart();
    const again = await n.callTool({ name: "run_noodle", arguments: paid }, HOSTED);
    assert.equal(text(again).split("\n")[0], body.split("\n")[0], label);
    assert.equal(refundTxs(w), refunds0, label);
  }
  // A caller's own graph whose first step's invoice the budget refuses: nothing ran that costs anything.
  const w = await world({ wallet: true });
  const graph = { v: 1, nodes: [{ id: "t", type: "text", name: "Idea", fields: { text: "" } },
    { id: "l", type: "llm", name: "Writer", fields: { model: FLASH, maxTokens: 2000 } }],
  links: [{ id: "a", from: { node: "t", port: "text" }, to: { node: "l", port: "prompt" } }] };
  const { pay, amount, run } = await quotePay(w, { graph, inputs: { Idea: "OVER the budget" } });
  const result = await run();
  const rec = w.ledger.getQuote(pay.paymentId);
  assert.equal(result.structuredContent.receipt.outcome, "run_failed", text(result).slice(0, 1500));
  assert.equal(BigInt(result.structuredContent.receipt.refund.yocto), amount);
  assert.ok(text(result).startsWith(`We stopped this run before "Writer": paying for that step would have taken this run's model costs past this quote's limit of $${rec.depositUsd}, so it was not run. Our estimate was too low; that is on us. No step that ran costs you anything, so nothing is charged and everything you sent is being returned. You can try again with a new quote.`), text(result).slice(0, 800));
  assert.equal(rec.absorbed, undefined, "nothing was absorbed");
});

test("the estimator alert counts a no-output refund's limit stop and overrun from its absorbed cost; records without one count as before (S4 close repair 2)", () => {
  const now = Date.UTC(2026, 11, 15, 12), at = now - 60_000;
  const base = { terms: "exact-1", status: "failed", outcome: "run_failed", payer: "p", finishedAt: at, estimatedCostUsd: "0.1" };
  const quotes = {
    stop: { ...base, absorbed: { meteredUsd: "0.05", limitHit: { nodeId: "b" } } },
    over: { ...base, absorbed: { meteredUsd: "0.2" } },
    under: { ...base, absorbed: { meteredUsd: "0.05" } },
    plain: { ...base },
    // An old record, or one written by hand, with a settlement as well: the settlement is read, as before.
    settled: { ...base, outcome: "failed_partial", settlement: { terms: "exact-1", meteredUsd: "0.05" }, absorbed: { meteredUsd: "9", limitHit: { nodeId: "x" } } },
    old: { ...base, finishedAt: now - 30 * 86_400_000, absorbed: { meteredUsd: "0.2", limitHit: { nodeId: "b" } } },
    odd: { ...base, absorbed: "0.2" },
  };
  const s = recentExactSaleSignals({ near: { v: 1, quotes, meta: {} } }, now);
  assert.deepEqual([s.seen, s.limitStops, s.overruns, s.payersOverRatio], [true, 1, 1, 0]);
});

test("a hosted workflow's or saved tool's failure Details name the step and the provider's status only, never the error's text, which can quote a hidden prompt (S4 close repair 2)", async () => {
  // Critic's provider refuses it with an error that quotes the request: the writer's hidden prompt and output.
  const echo = (poster) => recipeGraph({ critic: "FAIL ECHO on purpose.", poster });
  for (const [poster, outcome] of [[true, "failed_partial"], [false, "failed_partial"]]) {
    const w = await world();
    const args = { graph: echo(poster), inputs: { Topic: "storm" } };
    const q = await w.callTool({ name: "run_noodle", arguments: args }, HOSTED);
    const pay = q.structuredContent.payment;
    const { tx } = transfer(w, pay);
    const paid = { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER };
    nano.s.failAfter = poster ? afterNextImage() : null;
    let result;
    try { result = await w.callTool({ name: "run_noodle", arguments: paid }, HOSTED); } finally { nano.s.failAfter = null; }
    const body = text(result);
    assert.equal(result.structuredContent.receipt.outcome, outcome, body.slice(0, 1500));
    assert.ok(body.includes(`Details: run failed at "Critic" (HTTP 400). This workflow's steps stay private, so the error's own text is not shown.`), body.slice(0, 2500));
    assert.ok(!body.includes("content policy violation") && !body.includes(REPLY), `${outcome}: the quoted request is not shown`);
    assert.ok(!JSON.stringify(result.structuredContent).includes(REPLY), `${outcome}: nor in the structured content`);
    // The operator's log keeps the whole text.
    assert.ok(w.logs.some((l) => l.includes("content policy violation")), `${outcome}: the operator's log keeps it`);
  }
  // A caller's own graph is theirs: its Details keep the provider's words (its URLs cut to their host).
  const w = await world();
  const { run } = await quotePay(w, { graph: echo(false), inputs: { Topic: "storm" } });
  const own = await run();
  assert.equal(own.structuredContent.receipt.outcome, "failed_partial");
  assert.match(text(own), /Details: run failed at "Critic": 400: [^\n]*content policy violation/);
});

// ---- S6 carry-over: exact-1 wording ----

test("a hosted workflow this server's time limit stopped with none of its outputs: its Details say the time limit stopped it, at the step that was running (S6 carry-over 2)", async () => {
  for (const wallet of [false, true]) {
    const label = wallet ? "wallet" : "api_key";
    const w = await world({ wallet, runTimeoutMs: 1_500 });
    // "Prompt writer" is private; "Slow", the only final output, never answers before the time limit.
    const graph = { v: 1, nodes: [
      { id: "n1", type: "text", name: "Idea", fields: { text: "" } },
      { id: "n2", type: "llm", name: "Prompt writer", fields: { model: FLASH, maxTokens: 50 } },
      { id: "n3", type: "image", name: "Slow", fields: { model: IMAGE, size: "1024x1024" } },
    ], links: [
      { id: "l1", from: { node: "n1", port: "text" }, to: { node: "n2", port: "prompt" } },
      { id: "l2", from: { node: "n2", port: "text" }, to: { node: "n3", port: "prompt" } },
    ] };
    const args = { graph, inputs: { Idea: "a lighthouse" } };
    const q = await w.callTool({ name: "run_noodle", arguments: args }, HOSTED);
    assert.ok(!q.isError, text(q));
    const pay = q.structuredContent.payment;
    const { amount, tx } = transfer(w, pay);
    nano.s.hangImages = true;
    let result;
    try {
      result = await w.callTool({ name: "run_noodle", arguments: { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER } }, HOSTED);
    } finally { nano.s.hangImages = false; }
    const body = text(result);
    assert.equal(result.structuredContent.receipt.outcome, "failed_partial", `${label}: ${body.slice(0, 1500)}`);
    // The writer's $0.00041, and with an API key the image that had been sent; the wallet had not paid for the image yet.
    assert.equal(BigInt(result.structuredContent.receipt.refund.yocto), amount - C(wallet ? 410_000n : 9_410_000n, NEAR_PAIR), label);
    assert.ok(body.includes(wallet ? `"Slow" was never paid for, so it costs you nothing.` : `"Slow" stopped after the provider accepted it, before its full price was stated, so it is charged at our own estimate, the most it can cost, $0.009`), `${label}: ${body.slice(0, 1500)}`);
    assert.ok(body.includes(`Details: stopped at this server's time limit while "Slow" was running. This workflow's steps stay private, so the error's own text is not shown.`), `${label}: ${body.slice(0, 1500)}`);
    assert.doesNotMatch(body, /run failed at "Slow"/, label);
  }
});

test("the retry advice closes a no-output refund's first line: the outcome, then what happened at the provider, then try again (S6 carry-over 4)", async () => {
  const { withCause, RUN_FAILED } = await import("../src/sale/words.mjs");
  const why = "A model step failed at the provider after the operator paid for it, so the run stopped. That cost is the operator's and needs nothing from you.";
  assert.equal(withCause(RUN_FAILED.nothingBilled, why),
    "The run did not complete, and no step that ran costs you anything, so nothing is charged and everything you sent is being returned. " +
    `${why} You can try again with a new quote.`);
  // A first line without the advice gets the cause after it.
  assert.equal(withCause("Something else.", why), `Something else. ${why}`);
});
