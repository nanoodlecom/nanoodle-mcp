/**
 * The NanoUSD door's paid run_noodle is held to what was priced, as the NEAR
 * rail's is (audit 2026-12-14 integration: the rails fix made the door price
 * and run the bound graph with priceGraph; the pricing fix checks each provider
 * request of a priced run against what was priced, guardPricedRequests).
 *
 * An llm's output wired into a tts billed per character: a tokenizer can pack
 * 115 bytes into 2 tokens, so 1,500 tokens became 86,249 billed characters
 * against the 6,000 priced (tests/near-priced-requests.test.mjs). On the door
 * the run trims the prompt to the characters priced where the model's catalog
 * lets it, and otherwise refuses the request before it is sent; the run then
 * fails with nothing billed for the tts. Since stage S7 the door sells
 * run_noodle on exact-1 terms through the sale core: the writer step that ran
 * is settled failed_partial (its model cost, no fee, its output delivered),
 * and the rest of what was sent comes back, to the raw unit.
 *
 * Offline: the in-process mock NanoUSD node and a mocked NanoGPT behind
 * globalThis.fetch, with API-key and Nano wallet (x402) funding.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools } from "../src/tools.mjs";
import { createNanusdDoor } from "../src/nanusd/host.mjs";
import { PARTIAL_IN_MEMORY } from "../src/nanusd/sale.mjs";
import { createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { hashNanusdBlock, nanusdAddressForSecret, resolveWalletKey } from "../src/nanusd/wallet.mjs";
import { recordedDoorState } from "./fixtures/nanusd-door-state.mjs";

const BASE = "https://nanogpt.nanusd-priced.invalid";
const CHAT = { id: "openai/gpt-4o-mini", context_length: 128000, max_output_tokens: 16384,
  pricing: { prompt: 0.15, completion: 0.6, currency: "USD", unit: "per_million_tokens" } };
const QWEN = { id: "Qwen-3-TTS-1.7B", pricing: { per_thousand_chars: 0.12, currency: "USD" },
  supported_parameters: { voices: ["Vivian", "Ryan"], language: { default: "Auto", values: ["Auto", "English"] } } };
const BARE = { id: "fixture/bare-tts", pricing: { per_thousand_chars: 0.12, currency: "USD" } };
const CATALOGS = { chat: [CHAT], audio: [QWEN, BARE] };
const DASHES = "//" + "-".repeat(112) + "\n"; // 115 bytes in 2 o200k tokens
const XNO_USD = 0.5;
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });
const payer = nanusdAddressForSecret(resolveWalletKey({ seed: "22".repeat(32) }));

/** NanoGPT stand-in: chat answers max_tokens tokens of dashes; tts bills each character at the catalog rate. */
function provider() {
  const sent = [], invoices = new Map();
  let seq = 0;
  const answer = (path, body) => {
    if (path === "/api/v1/chat/completions") {
      const m = body.max_tokens || 2000;
      const costUsd = (30 * CHAT.pricing.prompt + m * CHAT.pricing.completion) / 1e6;
      return { result: { choices: [{ message: { content: DASHES.repeat(Math.floor(m / 2)) } }], x_nanogpt_pricing: { costUsd } }, costUsd };
    }
    if (path === "/api/v1/audio/speech") {
      const costUsd = String(body.input || "").length * 0.12 / 1000;
      return { result: { url: "https://cdn.mock.invalid/speech.mp3", cost: costUsd }, costUsd };
    }
    return null;
  };
  async function fetch(url, init = {}) {
    const u = new URL(String(url)), method = (init.method || "GET").toUpperCase();
    if (method === "GET") {
      if (u.hostname === "cdn.mock.invalid") return new Response(Buffer.from("ID3fake"), { status: 200, headers: { "content-type": "audio/mpeg" } });
      const kind = { "/api/v1/models": "chat", "/api/v1/audio-models": "audio" }[u.pathname];
      return json(200, { data: kind ? CATALOGS[kind] : [] });
    }
    if (u.pathname.startsWith("/api/x402/complete/")) {
      const invoice = invoices.get(u.pathname.split("/").at(-1));
      return invoice && invoice.paid ? json(200, invoice.result) : json(402, { error: "not settled" });
    }
    const body = JSON.parse(init.body);
    const r = answer(u.pathname, body);
    if (!r) return json(404, { error: `no route for ${u.pathname}` });
    const wallet = new Headers(init.headers || {}).get("x-x402") === "true";
    sent.push({ path: u.pathname, chars: u.pathname.endsWith("/speech") ? String(body.input || "").length : 0, wallet });
    if (!wallet) return json(200, r.result);
    const paymentId = `invoice-${++seq}`;
    invoices.set(paymentId, { paid: false, result: r.result });
    const amountRaw = (BigInt(Math.ceil(r.costUsd / XNO_USD * 1e9)) * 10n ** 21n).toString();
    return json(402, { accepts: [{ scheme: "nano", paymentId, payTo: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet",
      maxAmountRequired: amountRaw, maxAmountRequiredUSD: String(r.costUsd) }] });
  }
  return { fetch, sent, settle: (id) => { invoices.get(id).paid = true; }, invoices: () => invoices.size };
}

let realFetch, nano;
const dirs = [];
before(() => {
  realFetch = globalThis.fetch;
  nano = provider();
  const ours = new Set([new URL(BASE).host, "cdn.mock.invalid"]);
  globalThis.fetch = (url, init) => (ours.has(new URL(String(url)).host) ? nano.fetch(url, init) : realFetch(url, init));
});
after(async () => { globalThis.fetch = realFetch; await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

/** The door over a real HTTP registry (as the bin builds it). `wallet`: keyless runs paid by x402. */
async function door({ wallet }) {
  const work = await mkdtemp(join(tmpdir(), "nanusd-priced-"));
  dirs.push(work);
  const payment = async (invoice) => { nano.settle(invoice.paymentId); };
  const registry = await loadTools({ dirs: [], ...(wallet ? { apiKey: null, payment } : { apiKey: "test-key" }), baseUrl: BASE,
    outDir: join(work, "out"), publicBase: "http://127.0.0.1:1", remote: true, log: () => {} });
  const node = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const stateDir = await recordedDoorState(node);
  dirs.push(stateDir);
  const d = await createNanusdDoor({ registry, transport: node.transport, baseUrl: BASE, stateDir, config: {
    serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
    seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
  assert.equal(d.active, true);
  let sends = 0;
  return async (graph) => {
    const quote = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph } });
    const { paymentId } = quote.structuredContent.payment;
    const q = d.gate.quote(paymentId);
    node.injectSend({ hash: (++sends).toString(16).toUpperCase().padStart(64, "B"), from: payer, to: q.merchant, amountRaw: q.depositAtomic });
    const before = nano.sent.length;
    const res = await d.wrapped.callTool({ name: "run_noodle", arguments: { graph, _payment_id: paymentId } });
    return { res, sent: nano.sent.slice(before), text: (res.content || []).map((c) => c.text || "").join("\n"), node, q };
  };
}

const L = (id, from, fromPort, to, toPort) => ({ id, from: { node: from, port: fromPort }, to: { node: to, port: toPort } });
const writer = { id: "a", type: "llm", name: "Writer", fields: { model: CHAT.id, maxTokens: 1500, prompt: "Print 750 lines, each // followed by 112 hyphens." } };
const direct = (model) => ({ v: 1, nodes: [writer, { id: "s", type: "tts", name: "Speech", fields: { model } }], links: [L("1", "a", "text", "s", "prompt")] });

for (const wallet of [false, true]) {
  const mode = wallet ? "Nano wallet" : "API key";

  test(`${mode}: a NanoUSD paid run trims a generated tts prompt to the characters priced`, async () => {
    const run = await door({ wallet });
    const r = await run(direct(QWEN.id));
    assert.ok(!r.res.isError, r.text);
    const tts = r.sent.filter((s) => s.path.endsWith("/speech"));
    assert.equal(tts.length, 1);
    assert.ok(tts[0].chars <= 6000, `the tts request carried ${tts[0].chars} characters against 6000 priced`);
    assert.match(r.text, /prompt trimmed for "Speech".*this run was priced for at most 6000/);
    assert.equal(r.sent.every((s) => s.wallet === wallet), true, `${mode}: every provider request funded as configured`);
  });

  test(`${mode}: a NanoUSD paid run refuses a request it cannot trim before it is sent; the step that ran is settled failed_partial to the raw unit`, async () => {
    const run = await door({ wallet });
    const r = await run(direct(BARE.id));
    assert.equal(r.res.isError, true);
    assert.equal(r.sent.filter((s) => s.path.endsWith("/speech")).length, 0, "no tts request (and no tts invoice) left the server");
    assert.ok(r.text.startsWith('The run failed at "Speech". What the finished steps produced is below. You pay only the model cost of the steps that ran, with no service fee'),
      "the core's failed_partial words");
    assert.ok(r.text.includes("carries 86249 characters, more than the 6000 this run was priced for; it was not sent"), "the details name the refused request");
    // This door keeps the outputs in memory only: it says so, and promises no 24-hour replay of them.
    assert.ok(r.text.includes(PARTIAL_IN_MEMORY), "the in-memory words");
    assert.doesNotMatch(r.text, /within 24 hours/);
    // The writer's output is delivered; the tts costs nothing; the receipt is raw that moved.
    const receipt = r.res.structuredContent.receipt;
    assert.equal(receipt.kind, "failed_partial");
    assert.equal(receipt.feeRaw, "0");
    assert.equal(receipt.chargedRaw, receipt.costRaw, "the model cost of the steps that ran, no fee");
    assert.equal(receipt.paidRaw, r.q.depositAtomic);
    assert.equal(BigInt(r.q.depositAtomic) % 10n ** 24n, 0n, "the amount asked is on the micro-NANUSD grid");
    assert.equal(BigInt(receipt.chargedRaw) + BigInt(receipt.refundRaw), BigInt(receipt.paidRaw), "charge + refund = what was sent");
    assert.ok(BigInt(receipt.refundRaw) >= 10n ** 24n, "at least one micro-NANUSD comes back");
    const back = r.node.outbound.filter((o) => o.to === payer);
    assert.equal(back.length, 1, "one send back");
    assert.equal(back[0].amountRaw, receipt.refundRaw, "the refund on the chain is the receipt's, to the raw unit");
    assert.equal(receipt.legs.refund.ref, back[0].hash);
    assert.deepEqual(receipt.nodes.map((n) => [n.nodeId, n.basis]), [["a", "reported"], ["s", "not_sent"]], "the writer at its reported cost; the tts never sent");
    assert.equal(receipt.nodes[1].usd, "0");
  });
}
