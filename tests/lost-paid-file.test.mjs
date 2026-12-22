/**
 * A paid run that finishes, but one of the files it paid for cannot be collected
 * (the engine's "download" warning). On every rail it is a success charged its model
 * cost with no service fee: the customer gets the files that did arrive and the rest
 * of what they sent, no author is paid, and the record keeps why (`feeWaived`,
 * src/sale/terms.mjs), so a receipt, a replay and a restart say and compute the same.
 * Any other warning still pays the 20%, and a run that lost every file still fails.
 *
 * The workflow asks one image model for three pictures at $0.009 each. The stand-in
 * answers with links to its own content route, as NanoGPT does; `lose` names the ones
 * that then answer 404. Offline: fake chains, no keys, no funds; the Market's stand-in
 * listens on 127.0.0.1.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createNearRpc, openNearLedger, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { USDC_CONTRACTS } from "../src/near/ft.mjs";
import { createAuthorPayouts } from "../src/author-payouts.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { createChargeGate } from "../src/gate.mjs";
import { chargeOf, settleExact, settleLegacy, TERMS } from "../src/sale/terms.mjs";
import { nanoFundingCoverage } from "../src/funding-liabilities.mjs";
import { createNanusdDoor } from "../src/nanusd/host.mjs";
import { createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { hashNanusdBlock, nanusdAddressForSecret, resolveWalletKey } from "../src/nanusd/wallet.mjs";
import { createMarketMock, MOCK_TOKEN } from "./fixtures/market-mock.mjs";
import { createMarketClient } from "../src/market/client.mjs";
import { openMarketState } from "../src/market/state.mjs";
import { createWorkflowRunner } from "../src/market/runner.mjs";
import { createMarketWorker } from "../src/market/worker.mjs";
import { createFakeChain, throwawayNearKey, WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";
import { recordedDoorState } from "./fixtures/nanusd-door-state.mjs";

const MERCHANT = "merchant.testnet", PAYER = "payer.testnet", TOKEN = USDC_CONTRACTS.testnet;
const NANO_GATE = "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet";
const NANO_PAYER = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
const AUTHOR = "nano_3i1aq1cchnmbn9x5rsbap8b15akfh7wj7pwskuzi7ahz8oq6cobd99d4r3b7";
const IMAGE = "blackforestlabs/flux-3/klein/text-to-image";
const MESH = "mesh/one";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const SECRET = "SIGNED-LINK-SECRET";
const M = 27_000_000n; // three pictures at $0.009, in nano-USD
const NEAR_PAIR = { usdNano: 3_640_000_000n, atomic: 10n ** 24n }, USDC_PAIR = { usdNano: 1_000_000_000n, atomic: 1_000_000n };
const XNO_PAIR = { usdNano: 500_000_000n, atomic: 10n ** 30n }, NANUSD_PAIR = { usdNano: 1_000_000_000n, atomic: 10n ** 30n };
const WHY = /At least one file this run paid for could not be collected, so you pay only the model cost, with no service fee\./;
const TERMS_WORDS = /If the run finishes but a file it paid for cannot be collected, you pay only the model cost, with no service fee, and you receive the rest of the result\./;
const ARGS = { inputs: { Topic: "a lighthouse" } };
const SAVED = ARGS.inputs; // a saved tool takes its inputs by name

/** text → one image step asked for three pictures. */
const graph = (extra = {}) => ({ v: 1, nodes: [
  { id: "t", type: "text", name: "Topic", fields: { text: "a lighthouse" } },
  { id: "i", type: "image", name: "Poster", fields: { model: IMAGE, size: "1024x1024", variations: "3" } },
], links: [{ id: "l1", from: { node: "t", port: "text" }, to: { node: "i", port: "prompt" } }], ...extra });
/** Two image steps wired into an edit whose model takes one image: the run warns that an input was left out. */
const droppedInput = () => ({ v: 1, nodes: [
  { id: "t", type: "text", name: "Topic", fields: { text: "a lighthouse" } },
  ...["a", "b"].map((id) => ({ id, type: "image", name: `Ref ${id}`, fields: { model: IMAGE, size: "1024x1024" } })),
  { id: "e", type: "edit", name: "Poster", fields: { model: "one/ref", size: "1024x1024" } },
], links: [
  ...["a", "b", "e"].map((to) => ({ id: `t${to}`, from: { node: "t", port: "text" }, to: { node: to, port: "prompt" } })),
  { id: "r1", from: { node: "a", port: "image" }, to: { node: "e", port: "image1" } },
  { id: "r2", from: { node: "b", port: "image" }, to: { node: "e", port: "image2" } },
] });

const up = { lose: [], cost: null, runs: 0, seq: 0, invoices: new Map(), paid: new Set() };
const reset = (o = {}) => Object.assign(up, { lose: [], cost: null, runs: 0 }, o);
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const CATALOG = [...WORKED_CATALOGS.image, { id: "one/ref", pricing: { per_image: { "1024x1024": 0.009 }, currency: "USD" },
  supported_parameters: { max_output_images: 1, max_input_images: 1 }, architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] } }];
let realFetch;
async function provider(url, init = {}) {
  const u = new URL(String(url)), method = (init.method || "GET").toUpperCase();
  if (u.hostname === "127.0.0.1") return realFetch(url, init);
  if (method === "GET") {
    if (u.pathname === "/api/v1/models") return json(200, { data: WORKED_CATALOGS.chat });
    if (u.pathname === "/api/v1/image-models") return json(200, { data: CATALOG });
    if (u.pathname === "/api/v1/3d-models") return json(200, { data: [{ id: MESH, pricing: { per_run: 0.027, currency: "USD" },
      architecture: { input_modalities: ["text", "image"], output_modalities: ["3d"] } }] });
    // A finished 3D job: the model on a public host, and three files beside it on the content route.
    if (u.pathname === "/api/video/status") return json(200, { data: { status: "COMPLETED", output: { kind: "3d", format: "glb", model_url: "https://cdn.mock.invalid/mesh.glb",
      model3d_assets: [["depth", "image/png"], ["normals", "image/png"], ["points", "model/ply"]].map(([label, contentType], i) => ({ label, contentType, url: `/api/images/content?id=pic-${i + 1}&sig=${SECRET}` })) } } });
    if (u.hostname === "cdn.mock.invalid") return new Response(Buffer.from("glTFfixture"), { status: 200, headers: { "content-type": "model/gltf-binary" } });
    if (/^\/api\/v1\/(video|decision|audio)-models$/.test(u.pathname)) return json(200, { data: [] });
    if (u.pathname === "/api/images/content") {
      const n = Number(u.searchParams.get("id").split("-")[1]);
      return up.lose.includes(n) ? json(404, { error: "gone" }) : new Response(Buffer.concat([PNG, Buffer.from([n])]), { status: 200, headers: { "content-type": "image/png" } });
    }
  }
  const pictures = (body) => {
    up.runs++;
    const n = Number(body.n) || 1;
    return json(200, { data: Array.from({ length: n }, (_, i) => ({ url: `/api/images/content?id=pic-${i}&sig=${SECRET}` })), cost: up.cost ?? Number((n * 0.009).toFixed(3)) });
  };
  if (method === "POST" && u.pathname.startsWith("/api/x402/complete/")) {
    const id = u.pathname.split("/").at(-1);
    return up.paid.has(id) ? pictures(up.invoices.get(id)) : json(402, { error: "not settled" });
  }
  if (method === "POST" && u.pathname === "/api/generate-video") { up.runs++; return json(200, { runId: "job-1", cost: 0.027 }); }
  if (method === "POST" && u.pathname === "/v1/images/generations") {
    const body = JSON.parse(init.body);
    if (new Headers(init.headers).get("x-x402") !== "true") return pictures(body);
    const paymentId = `inv-${++up.seq}`, usd = 0.009 * (Number(body.n) || 1);
    up.invoices.set(paymentId, body);
    return json(402, { accepts: [{ scheme: "nano", paymentId, payTo: NANO_GATE, maxAmountRequired: (BigInt(Math.round(usd * 2e9)) * 10n ** 21n).toString(), maxAmountRequiredUSD: String(usd) }] });
  }
  return json(404, { error: `stub: no route for ${method} ${u.pathname}` });
}

let key;
before(async () => { realFetch = globalThis.fetch; globalThis.fetch = provider; key = await throwawayNearKey(); });
after(() => { globalThis.fetch = realFetch; });

let worlds = 0;
const text = (r) => (r.content || []).filter((c) => c.text).map((c) => c.text).join("\n");
const files = (r) => (text(r).match(/^.*\/out\/\S+\.png.*$/gm) || []).length;
const hanging = () => new Promise(() => {});
async function until(check, what) {
  for (let i = 0; i < 1000; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 5)); }
  assert.fail(`never happened: ${what}`);
}
const scratch = (t) => { const dir = mkdtempSync(join(tmpdir(), "lost-paid-file-")); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
/** Nothing about the lost file's address may be stored or said. */
const noLink = (...texts) => { for (const s of texts) assert.doesNotMatch(s, new RegExp(`${SECRET}|images/content`)); };

/** The registry of one server: `poster` is the saved tool. `wallet`: each provider call is paid by invoice, inside its run budget. */
async function server(dir, { wallet = false, author = null } = {}) {
  writeFileSync(join(dir, "poster.json"), JSON.stringify(graph(author ? { x402: { author } } : {})));
  const baseUrl = `https://lost-file-${++worlds}.example`, BAL = 10n ** 36n;
  let tail = Promise.resolve();
  const serial = (fn) => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };
  const pool = wallet ? createRunFunding({ serial, balance: async () => BAL, requireScope: true }) : null;
  const payment = (invoice) => { const scope = pool.capture(); return serial(() => { pool.authorize(scope, invoice, BAL); up.paid.add(invoice.paymentId); }); };
  const registry = await loadTools({ dirs: [dir], apiKey: wallet ? null : "test-key", ...(wallet && { payment, remote: true }),
    baseUrl, outDir: join(dir, "out"), publicBase: "http://127.0.0.1:1", log: () => {} });
  const funding = wallet ? { fundRun: (terms, execute) => pool.run(terms, execute), fundDebited: pool.debited, fundOverBudget: pool.overBudget } : {};
  return { registry, baseUrl, funding };
}

/* ---------------- NEAR and USDC ---------------- */

async function nearWorld(t, { terms = TERMS.EXACT, wallet = false, author = null } = {}) {
  const dir = scratch(t), { registry, baseUrl, funding } = await server(dir, { wallet, author });
  const chain = createFakeChain(), file = join(dir, "near-state.json"), payoutsSent = [];
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("50"));
  chain.addFt(TOKEN, { [MERCHANT]: 0n, [PAYER]: 10_000_000n });
  let dust = 137;
  const make = () => {
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
    const ledger = openNearLedger({ file, network: "testnet", merchant: MERCHANT });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null, usdcToken: TOKEN });
    const authorPayouts = createAuthorPayouts({ ledger, schedule: () => null, ops: { async transferOnce(to, amountRaw, { prepared, onPrepared }) {
      if (!prepared) onPrepared(prepared = { hash: "A".repeat(64) });
      payoutsSent.push({ to, amountRaw }); return prepared.hash;
    } } });
    const gate = createNearGate({ merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, authorPayouts, baseUrl, fetch: globalThis.fetch,
      randomInt: () => dust++, rate: createNearRates({ nearUsd: "3.64", xnoUsd: "0.5", ...(wallet && { xnoRequired: true }) }), usdcEnabled: true, usdcToken: TOKEN,
      saleTerms: terms, usage: () => {}, log: () => {}, ...(wallet && { modelPayment: "wallet", ...funding }) });
    return { gate, ledger, refunder, authorPayouts, callTool: gate.wrapRegistry(registry).callTool };
  };
  const w = { ...make(), chain, payoutsSent, file: () => readFileSync(file, "utf8"), restart: async () => { const n = make(); await n.gate.resume(); return n; } };
  w.balance = (asset) => (asset === "usdc" ? chain.ftBalance(TOKEN, PAYER) : chain.balance(PAYER));
  return w;
}
async function nearPay(w, asset, args = { graph: graph(), ...ARGS }, name = "run_noodle") {
  const quoted = await w.callTool({ name, arguments: { ...args, _pay_with: asset } });
  assert.ok(!quoted.isError, text(quoted));
  const pay = quoted.structuredContent.payment, amount = BigInt(pay.amountAtomic ?? pay.amountYocto);
  const tx = asset === "usdc" ? w.chain.ftTransfer(TOKEN, PAYER, MERCHANT, amount) : w.chain.transfer(PAYER, MERCHANT, amount);
  const paid = { name, arguments: { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER } };
  return { quoted, amount, paid, id: pay.paymentId, before: w.balance(asset) };
}

for (const asset of ["near", "usdc"]) for (const terms of [TERMS.EXACT, TERMS.LEGACY]) for (const wallet of [false, true]) {
  test(`${asset} ${terms}, ${wallet ? "wallet" : "API key"}: one of three pictures lost: model cost, no fee, the rest back, no author payout`, async (t) => {
    const pair = asset === "usdc" ? USDC_PAIR : NEAR_PAIR;
    for (const name of ["run_noodle", "poster"]) {
      reset({ lose: [0] });
      const w = await nearWorld(t, { terms, wallet, author: AUTHOR });
      const p = await nearPay(w, asset, name === "poster" ? SAVED : { graph: graph({ x402: { author: AUTHOR } }), ...ARGS }, name);
      assert.match(text(p.quoted), TERMS_WORDS, "the quote says so before payment");
      const res = await w.callTool(p.paid);
      assert.ok(!res.isError, text(res));
      const { costAtomic } = chargeOf(M, pair), r = res.structuredContent.receipt;
      assert.equal(w.balance(asset) - p.before, p.amount - costAtomic, "everything above the model cost came back");
      const s = w.ledger.getQuote(p.id).settlement;
      assert.deepEqual([s.costYocto, s.feeYocto, s.chargedYocto, s.refundYocto, s.feeWaived, s.authorPayout ?? null],
        [String(costAtomic), "0", String(costAtomic), String(p.amount - costAtomic), "paid_file_lost", null]);
      assert.deepEqual([r.outcome, r.feeWaived, r.serviceFee.usd, r.charged.capped, r.authorPayout ?? null], ["succeeded", "paid_file_lost", "0", false, null]);
      assert.match(text(res), WHY);
      assert.match(text(res), /model cost \$0\.027, no service fee because a paid file could not be collected; refund/);
      assert.doesNotMatch(text(res), /\+ 20%|including the 20%/);
      assert.equal(files(res), 2, "both pictures that arrived are handed over");
      assert.match(text(res), /note: "Poster": picture 1 of 3 could not be collected and is left out/);
      // A replay, and a new process over the same file, say the same and move nothing.
      const again = await w.callTool(p.paid);
      assert.equal(text(again), text(res));
      const n = await w.restart(), later = await n.callTool(p.paid);
      assert.equal(text(later), text(res));
      await n.authorPayouts.tick();
      assert.equal(w.balance(asset) - p.before, p.amount - costAtomic);
      assert.deepEqual([w.payoutsSent, up.runs], [[], 1]);
      noLink(text(res), w.file());
    }
  });
}

test("near: the process dies before the change is sent: the restart sends the recorded amount once, and says why there was no fee", async (t) => {
  for (const terms of [TERMS.EXACT, TERMS.LEGACY]) {
    reset({ lose: [2] });
    const w = await nearWorld(t, { terms, author: AUTHOR }), p = await nearPay(w, "near", { graph: graph({ x402: { author: AUTHOR } }), ...ARGS });
    w.refunder.refund = hanging;
    w.callTool(p.paid).catch(() => {});
    await until(() => w.ledger.getQuote(p.id).settlement, "the settlement was recorded");
    assert.equal(w.balance("near"), p.before);
    reset(); // the file host is back: the decision was made and is not made again
    const n = await w.restart(), { costAtomic } = chargeOf(M, NEAR_PAIR);
    assert.equal(w.balance("near") - p.before, p.amount - costAtomic);
    const res = await n.callTool(p.paid);
    assert.match(text(res), WHY);
    assert.equal(res.structuredContent.receipt.feeWaived, "paid_file_lost");
    await n.gate.resume(); await n.gate.sweep(); await n.authorPayouts.tick();
    assert.equal(w.balance("near") - p.before, p.amount - costAtomic, "once");
    assert.deepEqual([w.payoutsSent, up.runs], [[], 0]);
  }
});

test("near: a full result, and a run with any other warning, still pay the 20%, and the author gets it", async (t) => {
  for (const terms of [TERMS.EXACT, TERMS.LEGACY]) for (const g of [graph(), droppedInput()]) {
    reset({ cost: 0.008 }); // each request
    const total = 8_000_000n * BigInt(g.nodes.length - 1);
    const w = await nearWorld(t, { terms }), p = await nearPay(w, "near", { graph: { ...g, x402: { author: AUTHOR } }, ...ARGS });
    const res = await w.callTool(p.paid);
    assert.ok(!res.isError, text(res));
    if (g.nodes.length > 2) assert.match(text(res), /note: "Poster": dropped 1 image\(s\) over this model's limit of 1/);
    const { costAtomic, feeAtomic } = chargeOf(total, NEAR_PAIR), s = w.ledger.getQuote(p.id).settlement;
    assert.deepEqual([s.costYocto, s.feeYocto, s.feeWaived], [String(costAtomic), String(feeAtomic), undefined]);
    assert.equal(w.balance("near") - p.before, p.amount - costAtomic - feeAtomic);
    assert.ok(BigInt(s.authorPayout.amountRaw) > 0n);
    assert.match(text(res), /\+ 20% service fee/);
    assert.doesNotMatch(text(res), WHY);
    assert.equal(files(res), 1, "a full result returns the workflow's one output, as before");
  }
});

test("near: a run that lost every picture still fails, on the terms of a failed run", async (t) => {
  for (const [terms, outcome] of [[TERMS.EXACT, "failed_partial"], [TERMS.LEGACY, "run_failed"]]) {
    reset({ lose: [0, 1, 2] });
    const w = await nearWorld(t, { terms }), p = await nearPay(w, "near");
    const res = await w.callTool(p.paid), rec = w.ledger.getQuote(p.id);
    assert.equal(res.isError, true);
    assert.ok([outcome, "run_failed"].includes(rec.outcome), rec.outcome);
    assert.equal(rec.settlement?.feeWaived, undefined);
    assert.doesNotMatch(text(res) + w.file(), new RegExp(SECRET));
  }
});

test("near: a cost above what the quote allows is charged the cap, still with no fee", async (t) => {
  reset({ lose: [1], cost: 0.05 });
  const w = await nearWorld(t), p = await nearPay(w, "near"), cap = chargeOf(M, NEAR_PAIR).chargedAtomic;
  const res = await w.callTool(p.paid), s = w.ledger.getQuote(p.id).settlement;
  assert.deepEqual([s.capped, s.feeYocto, s.feeWaived], [true, "0", "paid_file_lost"]);
  assert.equal(BigInt(s.chargedYocto), cap);
  assert.match(text(res), WHY);
  assert.match(text(res), /capped at the most this quote allows/);
  // Between the two: the cost fits the cap only without the fee, so the cost itself is charged.
  reset({ lose: [1], cost: 0.03 });
  const w2 = await nearWorld(t), p2 = await nearPay(w2, "near");
  await w2.callTool(p2.paid);
  const s2 = w2.ledger.getQuote(p2.id).settlement;
  assert.deepEqual([s2.capped, BigInt(s2.chargedYocto)], [false, chargeOf(30_000_000n, NEAR_PAIR).costAtomic]);
});

test("the settlement arithmetic: fileLost drops the fee and the author's share only, on both terms", () => {
  const cap = chargeOf(M, NEAR_PAIR).chargedAtomic, paidAtomic = cap + 10n ** 21n;
  const base = { paidAtomic, capAtomic: cap, meteredNano: M, pair: NEAR_PAIR, minRefundAtomic: 1n };
  const full = settleExact(base), lost = settleExact({ ...base, fileLost: true });
  assert.equal(full.feeWaived, undefined);
  assert.deepEqual([lost.kind, lost.feeAtomic, lost.chargedAtomic, lost.refundAtomic, lost.authorPayoutRaw, lost.feeWaived],
    ["success", 0n, full.costAtomic, paidAtomic - full.costAtomic, 0n, "paid_file_lost"]);
  assert.equal(settleExact({ ...base, kind: "failed_partial", fileLost: true }).feeWaived, undefined, "a failed run keeps its own reason");
  assert.equal(typeof settleLegacy, "function");
});

/* ---------------- Nano ---------------- */

let blocks = 0;
const hash = () => (++blocks).toString(16).toUpperCase().padStart(64, "0");
async function nanoWorld(t, { wallet = false, author = null, reuse = null, hold = false } = {}) {
  const dir = reuse?.dir ?? scratch(t), s = reuse?.s ?? await server(dir, { wallet, author });
  const chain = reuse?.chain ?? { receivable: {}, transfers: [] }, stateFile = join(dir, "gate-state.json");
  const gate = createChargeGate({
    address: NANO_GATE, usd: 0.05, xnoUsd: 0.5, publicBase: "http://pay.test", pollMs: 10, waitMs: 300, stateFile,
    ops: {
      rpc: async (b) => (b.action === "receivable" ? { blocks: { ...chain.receivable } } : { history: [] }),
      transferOnce: async (to, amountRaw, { describe }) => { if (hold) { chain.held = true; return hanging(); } const h = hash(); chain.transfers.push([to, String(amountRaw), describe]); return h; },
      pocket: async () => {},
    },
    validate: (p) => s.registry.prepareCall(p), usage: () => {}, log: () => {}, customWorkflows: true, catalogBase: s.baseUrl, ...s.funding,
  });
  await gate.resume();
  t.after(() => gate.stop());
  return { gate, chain, callTool: gate.wrapRegistry(s.registry).callTool, state: () => readFileSync(stateFile, "utf8"),
    restart: async () => { await gate.stop(); return nanoWorld(t, { wallet, reuse: { dir, s, chain } }); } };
}
async function nanoPay(w, name, args) {
  const quoted = await w.callTool({ name, arguments: args });
  assert.ok(!quoted.isError, text(quoted));
  const x = quoted.structuredContent.x402;
  w.chain.receivable[hash()] = { amount: x.amountRaw, source: NANO_PAYER };
  assert.equal(await w.gate.waitForPayment(x.paymentId, 5000), "paid");
  return { quoted, amount: BigInt(x.amountRaw), id: x.paymentId, paid: { name, arguments: { ...args, _payment_id: x.paymentId } } };
}
const NANO_CALLS = [["run_noodle", { graph: graph({ x402: { author: AUTHOR } }), ...ARGS }], ["poster", SAVED]];

for (const wallet of [false, true]) for (const [name, args] of NANO_CALLS) {
  test(`nano ${name === "poster" ? "saved tool" : "custom graph"}, ${wallet ? "wallet" : "API key"}: one of three pictures lost: model cost, the rest as change, no author payout`, async (t) => {
    reset({ lose: [0] });
    const w = await nanoWorld(t, { wallet, author: AUTHOR }), p = await nanoPay(w, name, args);
    assert.match(text(p.quoted), TERMS_WORDS);
    const res = await w.callTool(p.paid), { costAtomic } = chargeOf(M, XNO_PAIR), change = p.amount - costAtomic;
    assert.ok(!res.isError, text(res));
    await until(() => w.chain.transfers.length, "the change was sent");
    assert.deepEqual(w.chain.transfers, [[NANO_PAYER, String(change), "change:"]], "one send: the change, and nothing to the author");
    assert.match(text(res), WHY);
    assert.doesNotMatch(text(res), /\+ 20%|plus the 20%|author/);
    assert.equal(files(res), 2);
    const q = JSON.parse(w.state()).quotes.find((x) => x.id === p.id), r = q.settleReceipt;
    assert.deepEqual([r.take, r.change, r.author, r.authorAddress, r.feeWaived], ["0", String(change), false, null, "paid_file_lost"]);
    if (name === "run_noodle") {
      const view = res.structuredContent.receipt;
      assert.deepEqual([view.kind, view.chargedRaw, view.feeRaw, view.changeRaw, view.feeWaived], ["success", String(costAtomic), "0", String(change), "paid_file_lost"]);
    }
    const st = JSON.parse(w.state()), cov = nanoFundingCoverage({ quotes: st.quotes, owed: st.owed });
    assert.deepEqual([cov.missing, cov.mismatch], [false, false], "the books reconcile");
    noLink(text(res), w.state());
    const n = await w.restart(), later = await n.callTool(p.paid);
    assert.match(text(later), WHY, "the reason survives a restart");
    assert.deepEqual([w.chain.transfers.length, up.runs], [1, 1]);
  });

  test(`nano ${name === "poster" ? "saved tool" : "custom graph"}, ${wallet ? "wallet" : "API key"}: the process dies before the change is sent: a restart sends it once`, async (t) => {
    reset({ lose: [1] });
    const w = await nanoWorld(t, { wallet, author: AUTHOR, hold: true }), p = await nanoPay(w, name, args);
    w.callTool(p.paid).catch(() => {});
    // Its last write is done once it asks the wallet to send, so it leaves the file alone from here.
    await until(() => w.chain.held, "the settlement was recorded and the change was about to be sent");
    assert.equal(JSON.parse(w.state()).quotes.find((x) => x.id === p.id).settled, true);
    assert.equal(w.chain.transfers.length, 0);
    const n = await w.restart(), change = p.amount - chargeOf(M, XNO_PAIR).costAtomic;
    await until(() => w.chain.transfers.length, "the change was sent");
    assert.match(text(await n.callTool(p.paid)), WHY);
    assert.deepEqual([w.chain.transfers, up.runs], [[[NANO_PAYER, String(change), "change:"]], 1]);
  });
}

test("nano: any other warning still pays the 20% to the author", async (t) => {
  reset();
  const w = await nanoWorld(t), p = await nanoPay(w, "run_noodle", { graph: { ...droppedInput(), x402: { author: AUTHOR } }, ...ARGS });
  const res = await w.callTool(p.paid), { feeAtomic } = chargeOf(M, XNO_PAIR);
  await until(() => w.chain.transfers.length === 2, "both sends");
  assert.match(text(res), /dropped 1 image\(s\)[\s\S]*plus the 20% service fee/);
  assert.deepEqual(w.chain.transfers.find((x) => x[0] === AUTHOR), [AUTHOR, String(feeAtomic), "author payout:"]);
});

test("nano: a cost above what the quote or the deposit allows is charged the cap, and the author still gets nothing", async (t) => {
  for (const [name, args] of NANO_CALLS) {
    reset({ lose: [1], cost: 0.09 });
    const w = await nanoWorld(t, { author: AUTHOR }), p = await nanoPay(w, name, args), res = await w.callTool(p.paid);
    const r = JSON.parse(w.state()).quotes.find((x) => x.id === p.id).settleReceipt;
    assert.deepEqual([r.take, r.feeWaived], ["0", "paid_file_lost"]);
    if (name === "run_noodle") assert.equal(r.chargedRaw, String(chargeOf(M, XNO_PAIR).chargedAtomic));
    assert.match(text(res), WHY);
    assert.ok(w.chain.transfers.every((x) => x[0] !== AUTHOR));
  }
});

/* ---------------- NanoUSD ---------------- */

const merchantUsd = nanusdAddressForSecret(resolveWalletKey({ seed: "11".repeat(32) })), payerUsd = nanusdAddressForSecret(resolveWalletKey({ seed: "22".repeat(32) }));
async function usdWorld(t) {
  const dir = scratch(t), { registry, baseUrl } = await server(dir), mock = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const stateDir = await recordedDoorState(mock);
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const control = { hold: false };
  const transport = (body) => (control.hold && body.action === "process" && body.subtype === "send" ? hanging() : mock.transport(body));
  const open = async () => {
    const door = await createNanusdDoor({ registry, transport, baseUrl, stateDir, sweepMs: 0,
      config: { serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null, seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
    t.after(() => door.close());
    return door;
  };
  return { open, mock, control, back: () => mock.outbound.filter((o) => o.to === payerUsd).map((o) => o.amountRaw) };
}
async function usdPay(door, mock, name, args) {
  const quoted = await door.wrapped.callTool({ name, arguments: args });
  assert.ok(!quoted.isError, text(quoted));
  const id = quoted.structuredContent.payment.paymentId, amount = door.gate.quote(id).depositAtomic;
  mock.injectSend({ hash: hash(), from: payerUsd, to: merchantUsd, amountRaw: amount });
  await door.gate.detectPayments();
  return { quoted, id, amount: BigInt(amount), paid: { name, arguments: { ...args, _payment_id: id } } };
}
const USD_CALLS = [["run_noodle", { graph: graph(), ...ARGS }], ["poster", SAVED]];

for (const [name, args] of USD_CALLS) {
  test(`nanusd ${name === "poster" ? "saved tool" : "run_noodle"}: one of three pictures lost: model cost, no fee, the rest back, before and after a restart`, async (t) => {
    const cost = chargeOf(M, NANUSD_PAIR).costAtomic;
    for (const crash of [false, true]) {
      reset({ lose: [0] });
      const w = await usdWorld(t), door = await w.open(), p = await usdPay(door, w.mock, name, args);
      assert.match(text(p.quoted), TERMS_WORDS);
      w.control.hold = crash;
      let after = door;
      if (crash) {
        door.wrapped.callTool(p.paid).catch(() => {});
        await until(() => door.gate.send(p.id), "the settlement was recorded");
        assert.deepEqual(w.back(), []);
        w.control.hold = false;
        door.close();
        after = await w.open();
        await after.gate.maintain?.();
      } else {
        const res = await door.wrapped.callTool(p.paid), r = res.structuredContent.receipt;
        assert.ok(!res.isError, text(res));
        assert.equal(files(res), 2);
        assert.match(text(res), WHY);
        assert.deepEqual([r.chargedUsd, r.feeWaived, r.markup], ["0.027", "paid_file_lost", "model cost, no fee"]);
        noLink(text(res), JSON.stringify(res));
        assert.equal(res.fileLost, undefined, "the internal flag is not in the reply");
        door.close();
        after = await w.open();
      }
      const later = await after.wrapped.callTool(p.paid);
      assert.match(text(later), WHY);
      assert.equal(later.structuredContent.receipt.feeWaived, "paid_file_lost");
      assert.deepEqual([w.back(), up.runs], [[String(p.amount - cost)], 1], "sent once");
    }
  });

  test(`nanusd ${name === "poster" ? "saved tool" : "run_noodle"}: a full result still pays the 20%, and a capped one with a lost file pays the cap`, async (t) => {
    reset();
    const w = await usdWorld(t), door = await w.open(), p = await usdPay(door, w.mock, name, args), res = await door.wrapped.callTool(p.paid);
    assert.deepEqual([res.structuredContent.receipt.chargedUsd, res.structuredContent.receipt.markup, res.structuredContent.receipt.feeWaived], ["0.0324", "model cost + 20%", undefined]);
    assert.doesNotMatch(text(res), WHY);
    reset({ lose: [0], cost: 0.9 });
    const q = await usdPay(door, w.mock, name, args), capped = await door.wrapped.callTool(q.paid), r = capped.structuredContent.receipt;
    assert.equal(r.feeWaived, "paid_file_lost");
    assert.equal(r.chargedUsd, name === "poster" ? door.gate.quote(q.id).depositUsd.replace(/0+$/, "") : "0.0324");
  });
}

test("nanusd: a run_noodle with any other warning still pays the 20%", async (t) => {
  reset();
  const w = await usdWorld(t), door = await w.open(), p = await usdPay(door, w.mock, "run_noodle", { graph: droppedInput(), ...ARGS });
  const res = await door.wrapped.callTool(p.paid);
  assert.match(text(res), /dropped 1 image\(s\)[\s\S]*plus the 20% service fee/);
  assert.equal(res.structuredContent.receipt.chargedUsd, "0.0324");
});

/* ---------------- a file beside a 3D model ---------------- */

test("near: a 3D model that lost one of the files beside it is delivered with the others, for the model cost only", async (t) => {
  for (const terms of [TERMS.EXACT, TERMS.LEGACY]) {
    reset({ lose: [1] });
    const mesh = { v: 1, nodes: [{ id: "m", type: "model3d", name: "Mesh", fields: { model: MESH, prompt: "a lighthouse" } }], links: [] };
    const w = await nearWorld(t, { terms }), p = await nearPay(w, "near", { graph: { ...mesh, x402: { author: AUTHOR } } });
    const res = await w.callTool(p.paid), { costAtomic } = chargeOf(M, NEAR_PAIR);
    assert.ok(!res.isError, text(res));
    assert.equal(w.balance("near") - p.before, p.amount - costAtomic);
    assert.match(text(res), WHY);
    assert.match(text(res), /note: "Mesh": the depth file could not be collected and is left out/);
    assert.match(text(res), /^Mesh: \S+\/out\/\S+\.glb$/m);
    for (const what of ["normals", "points"]) assert.match(text(res), new RegExp(`^Mesh \\(${what}\\): \\S+/out/`, "m"));
    noLink(text(res), w.file());
  }
});

/* ---------------- NEAR Agent Market ---------------- */

test("market: the hire's fixed price is not changed, and the delivery says so beside the pictures that arrived", async (t) => {
  for (const lose of [[1], []]) {
    reset({ lose });
    const m = createMarketMock({ now: Date.now });
    await m.listen();
    const dir = scratch(t), store = openMarketState({ dir });
    t.after(async () => { store.close(); await m.close(); });
    const runner = createWorkflowRunner({ apiKey: "test-key", budgetUsd: 0.5, baseUrl: `https://lost-file-${++worlds}.example` });
    const worker = createMarketWorker({ client: createMarketClient({ baseUrl: m.url, token: MOCK_TOKEN }), store, runner, budgetUsd: 0.5, listingPriceUsd: 1, backoffMs: 0, log: () => {} });
    const id = m.hire({ description: `Please run it.\n\n\`\`\`nanoodle\n${JSON.stringify({ graph: graph(), ...ARGS })}\n\`\`\`\n` });
    await worker.tick(); await worker.drain();
    const row = m.rows.get(id), md = row.versions[0].markdown;
    assert.equal(row.assignment.status, "submitted");
    assert.equal(/At least one file this run paid for could not be collected\. The price of this job is fixed on the marketplace, so it is not reduced for that file\./.test(md), lose.length > 0);
    assert.equal(store.get(id).run.fileLost, lose.length ? true : undefined);
    assert.equal(row.versions[0].files.length, lose.length ? 2 : 1);
    noLink(md, JSON.stringify(store.get(id)));
  }
});
