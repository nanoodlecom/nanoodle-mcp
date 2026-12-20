/**
 * A paid run never sends a provider request larger than what was priced.
 *
 * The text an llm writes is priced at 4 bytes a token, but a tokenizer can do far
 * better: o200k (the gpt-4o family) encodes a 115-byte line of "//" and 112 hyphens
 * in 2 tokens. Wired into a tts model billed per character, 1,500 tokens became
 * 86,249 billed characters against the 6,000 priced: a $0.72 quote, a $10.35 bill
 * (found during fix verification).
 *
 * Through the real NEAR gate, with API-key and with Nano wallet (x402) funding: the
 * run trims a generated prompt to the characters priced, with a notice, and any
 * request that still carries more than was priced is refused before it is sent.
 * Offline: an in-memory NEAR chain and a mocked NanoGPT behind globalThis.fetch.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createNearRpc, openNearLedger, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { createFakeChain, throwawayNearKey } from "./fixtures/near-fake-chain.mjs";
import { beetle, beetleProvider } from "./fixtures/meshy-t3.mjs";

const MERCHANT = "merchant.testnet", PAYER = "payer.testnet";
const CHAT = { id: "openai/gpt-4o-mini", context_length: 128000, max_output_tokens: 16384,
  pricing: { prompt: 0.15, completion: 0.6, currency: "USD", unit: "per_million_tokens" } };
// The real catalog entry: billed per character, with no max_chars, so only the price bounds its text.
const QWEN = { id: "Qwen-3-TTS-1.7B", pricing: { per_thousand_chars: 0.12, currency: "USD" },
  supported_parameters: { voices: ["Vivian", "Ryan"], language: { default: "Auto", values: ["Auto", "English"] } } };
// The same price with no supported_parameters: the run has no limit it can lower, so only the send-time check holds it.
const BARE = { id: "fixture/bare-tts", pricing: { per_thousand_chars: 0.12, currency: "USD" } };
const CATALOGS = { chat: [CHAT], audio: [QWEN, BARE] };
const DASHES = "//" + "-".repeat(112) + "\n"; // 115 bytes in 2 o200k tokens
const ENGLISH = "The quick brown fox jumps over the lazy dog. "; // about 4.5 bytes a token
const XNO_USD = 0.5;
const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

/**
 * NanoGPT stand-in. Chat honours max_tokens with exactly that many tokens of the chosen
 * text; tts bills each character of its input at the catalog rate. A keyless request
 * (x-x402) gets a Nano invoice for that cost, and its complete URL answers once paid.
 */
function provider() {
  const sent = [], invoices = new Map();
  let reply = "dashes", seq = 0;
  const answer = (path, body) => {
    if (path === "/api/v1/chat/completions") {
      const m = body.max_tokens || 2000;
      const content = reply === "dashes" ? DASHES.repeat(Math.floor(m / 2))
        : reply === "english" ? ENGLISH.repeat(Math.ceil(m / 8)).slice(0, Math.round(m * 4.5)) : "Hello there.";
      const costUsd = (30 * CHAT.pricing.prompt + m * CHAT.pricing.completion) / 1e6;
      return { result: { choices: [{ message: { content } }], x_nanogpt_pricing: { costUsd } }, costUsd };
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
    sent.push({ path: u.pathname, chars: u.pathname.endsWith("/speech") ? String(body.input || "").length : 0, costUsd: r.costUsd, wallet });
    if (!wallet) return json(200, r.result);
    const paymentId = `invoice-${++seq}`;
    invoices.set(paymentId, { paid: false, result: r.result });
    const amountRaw = (BigInt(Math.ceil(r.costUsd / XNO_USD * 1e9)) * 10n ** 21n).toString();
    return json(402, { accepts: [{ scheme: "nano", paymentId, payTo: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet",
      maxAmountRequired: amountRaw, maxAmountRequiredUSD: String(r.costUsd) }] });
  }
  return {
    fetch, sent, setReply: (x) => { reply = x; },
    settle: (paymentId) => { invoices.get(paymentId).paid = true; },
    speech: () => sent.filter((s) => s.path.endsWith("/speech")),
  };
}

let realFetch, nano;
const dirs = [];
before(() => { realFetch = globalThis.fetch; nano = provider(); globalThis.fetch = nano.fetch; });
after(async () => { globalThis.fetch = realFetch; await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))); });

/** The real NEAR gate over the real registry. `wallet`: keyless runs paid by x402 from a run-funding pool. */
async function world({ wallet = false, remote = false } = {}) {
  const out = await mkdtemp(join(tmpdir(), "near-priced-")), graphs = await mkdtemp(join(tmpdir(), "near-priced-graphs-"));
  dirs.push(out, graphs);
  const key = await throwawayNearKey();
  const chain = createFakeChain();
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("500"));
  const pool = createRunFunding({ serial: (fn) => fn(), balance: async () => 10n ** 33n });
  const payment = async (invoice) => { pool.authorize(pool.capture(), invoice, 10n ** 33n); nano.settle(invoice.paymentId); };
  const registry = await loadTools({ dirs: [graphs], ...(wallet ? { apiKey: null, payment } : { apiKey: "test-key" }),
    outDir: out, publicBase: "http://127.0.0.1:1", log: () => {}, remote });
  const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
  const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: MERCHANT });
  const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null });
  let dust = 137;
  const gate = createNearGate({ merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, fetch: nano.fetch,
    rate: createNearRates({ nearUsd: "3.64", xnoUsd: String(XNO_USD), xnoRequired: true }), randomInt: () => dust++,
    modelPayment: wallet ? "wallet" : "api_key", ...(wallet ? { fundRun: pool.run } : {}), usage: () => {} });
  const { callTool } = gate.wrapRegistry(registry);
  const run = async (graph) => {
    const q = await callTool({ name: "run_noodle", arguments: { graph } });
    assert.ok(!q.isError, q.content?.[0]?.text);
    const pay = q.structuredContent.payment, pricing = q.structuredContent.pricing;
    const tx = chain.transfer(PAYER, MERCHANT, BigInt(pay.amountYocto));
    const before = nano.sent.length;
    const res = await callTool({ name: "run_noodle", arguments: { graph, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER } });
    const sent = nano.sent.slice(before);
    return { pricing, pay, res, sent, receipt: res.structuredContent?.receipt, text: res.content.map((c) => c.text || "").join("\n") };
  };
  /** Ask for a quote only (no payment), for graphs the paid server must refuse. */
  run.quote = (graph) => callTool({ name: "run_noodle", arguments: { graph } });
  run.ledger = ledger;
  run.checkout = id => gate.quote(id, { checkout: true }).checkout;
  return run;
}

const L = (id, from, fromPort, to, toPort) => ({ id, from: { node: from, port: fromPort }, to: { node: to, port: toPort } });
const writer = { id: "a", type: "llm", name: "Writer", fields: { model: CHAT.id, maxTokens: 1500, prompt: "Print 750 lines, each // followed by 112 hyphens." } };
const speech = (model) => ({ id: "s", type: "tts", name: "Speech", fields: { model } });
const direct = (model) => ({ v: 1, nodes: [writer, speech(model)], links: [L("1", "a", "text", "s", "prompt")] });
// The relay is a join: a paid server's wiring allowlist (custom-workflow.mjs TEXT_WIRE_PORTS) lets a
// wire feed a join's a/b but nothing on a text node, so the text-node relay is refused before a quote.
const relayed = (model) => ({ v: 1, nodes: [writer, { id: "r", type: "join", name: "Relay", fields: { sep: "" } }, speech(model)],
  links: [L("1", "a", "text", "r", "a"), L("2", "r", "text", "s", "prompt")] });
const textRelayed = (model) => ({ v: 1, nodes: [writer, { id: "r", type: "text", name: "Relay", fields: { text: "" } }, speech(model)],
  links: [L("1", "a", "text", "r", "text"), L("2", "r", "text", "s", "prompt")] });
const pricedChars = (pricing) => Number(/^up to (\d+) characters/.exec(pricing.estimatedCost.items.find((i) => i.nodeId === "s").basis)[1]);
const spent = (sent) => sent.reduce((a, s) => a + s.costUsd, 0);

test("Muse → Meshy on NEAR requires the fixed-price deposit and returns the unused balance", async (t) => {
  const stub = beetleProvider();
  t.mock.method(globalThis, "fetch", stub.fetch);
  t.mock.method(nano, "fetch", stub.fetch);
  const run = await world();
  const r = await run(beetle());
  assert.equal(r.receipt?.outcome, "succeeded", r.text);
  assert.equal(Number(r.pricing.estimatedCost.usd), 0.81);
  assert.equal(r.pay.depositUsd, "1.22");
  assert.deepEqual(run.checkout(r.pay.paymentId),
    { exact: false, models: "0.81", fee: "0.162", total: "0.972", cap: "1.22", change: "0.248" });
  assert.equal(stub.requests.length, 2);
  assert.equal(stub.requests[1].texture_resolution, "4k");
  assert.equal(stub.requests[1].enable_animation, false);
  assert.match(r.text, /0\.972/);
});

for (const wallet of [false, true]) {
  const mode = wallet ? "Nano wallet" : "API key";

  test(`${mode}: an llm's dense output into a per-character tts is trimmed to the characters priced, directly and through a relay`, async () => {
    const run = await world({ wallet });
    nano.setReply("dashes");
    for (const graph of [direct(QWEN.id), relayed(QWEN.id)]) {
      const r = await run(graph);
      const priced = pricedChars(r.pricing);
      assert.equal(priced, 6000); // 1,500 tokens × 4 bytes
      const tts = r.sent.filter((s) => s.path.endsWith("/speech"));
      assert.equal(tts.length, 1);
      // The audit's run sent 86,249 characters here and billed $10.35 against a $0.72 price.
      assert.ok(tts[0].chars <= priced, `the tts request carried ${tts[0].chars} characters against ${priced} priced`);
      assert.ok(spent(r.sent) <= Number(r.pricing.estimatedCost.usd), `provider cost ${spent(r.sent)} above the estimate ${r.pricing.estimatedCost.usd}`);
      assert.equal(r.receipt.outcome, "succeeded");
      assert.match(r.text, /prompt trimmed for "Speech".*this run was priced for at most 6000/);
    }
    // The text-node relay never reaches a quote on a paid server.
    const refused = await run.quote(textRelayed(QWEN.id));
    assert.ok(refused.isError);
    assert.match(refused.content[0].text, /node "Relay" \(text\): a wire from node "Writer" \(llm\) targets "text", which a wire may not set on a paid server/);
  });

  test(`${mode}: a per-character request the run cannot trim is refused before it is sent, so nothing is billed for it`, async () => {
    const run = await world({ wallet });
    nano.setReply("dashes");
    const r = await run(direct(BARE.id));
    assert.equal(r.sent.filter((s) => s.path.endsWith("/speech")).length, 0, "no tts request (and no tts invoice) left the server");
    assert.equal(r.receipt.outcome, "run_failed");
    assert.match(r.text, /carries 86249 characters, more than the 6000 this run was priced for; it was not sent/);
  });

  // The engine sends a model id without its surrounding spaces, but looked up the tts
  // model's character limit by the id as written: the spaced id was quoted, found no
  // limit to trim to, and its long prompt was refused mid-run (audit 2026-12-14,
  // final verification).
  test(`${mode}: a tts model id written with surrounding spaces is quoted and run as the id the engine sends`, async () => {
    const run = await world({ wallet });
    nano.setReply("dashes");
    const r = await run(direct(` ${QWEN.id}  `));
    assert.equal(r.receipt.outcome, "succeeded", r.text);
    const tts = r.sent.filter((s) => s.path.endsWith("/speech"));
    assert.equal(tts.length, 1);
    assert.ok(tts[0].chars <= pricedChars(r.pricing), `the tts request carried ${tts[0].chars} characters against ${pricedChars(r.pricing)} priced`);
    assert.match(r.text, /prompt trimmed for "Speech".*this run was priced for at most 6000/);
    // The quote's record keeps nothing for the trimmed id: the presented graph gives it again.
    const quotes = run.ledger.quotes();
    assert.equal(quotes.length, 1);
    const kept = quotes.flatMap((q) => q.catalogDefaults || []);
    assert.ok(kept.every(([, values, digests]) => !("model" in values) && !(digests && "model" in digests)), JSON.stringify(kept).slice(0, 300));
  });

  test(`${mode}: honest text into a per-character tts still runs, and a short answer is not trimmed`, async () => {
    const run = await world({ wallet });
    nano.setReply("short");
    const short = await run(direct(QWEN.id));
    assert.equal(short.receipt.outcome, "succeeded");
    assert.equal(short.sent.find((s) => s.path.endsWith("/speech")).chars, "Hello there.".length);
    assert.doesNotMatch(short.text, /prompt trimmed/);
    // English at about 4.5 bytes a token passes the 4 priced when the llm uses all its tokens: trimmed, not failed.
    nano.setReply("english");
    const english = await run(direct(QWEN.id));
    assert.equal(english.receipt.outcome, "succeeded");
    assert.ok(english.sent.find((s) => s.path.endsWith("/speech")).chars <= pricedChars(english.pricing));
    assert.ok(spent(english.sent) <= Number(english.pricing.estimatedCost.usd));
  });
}

// Two voices on one per-character model: each llm writes for its own tts node, with its own maxTokens.
// The engine trims by model, not by node, so the shared limit is the larger node's; the smaller node's
// English (about 4.5 characters a token against the 4 priced) came out longer than its own price, took
// the larger node's limit, and the larger node was then refused mid-run (audit 2026-12-14, final
// verification).
const voice = (id, maxTokens, prompt) => ({ id, type: "llm", name: `Writer ${id}`, fields: { model: CHAT.id, maxTokens, prompt } });
const speak = (id, name) => ({ id, type: "tts", name, fields: { model: QWEN.id } });
const twoVoices = (small, large) => ({ v: 1,
  nodes: [voice("a", small, "Write a greeting."), voice("b", large, "Write a short story."), speak("s1", "Host voice"), speak("s2", "Guest voice")],
  links: [L("1", "a", "text", "s1", "prompt"), L("2", "b", "text", "s2", "prompt")] });

for (const wallet of [false, true]) {
  const mode = wallet ? "Nano wallet" : "API key";

  test(`${mode}: two tts nodes on one per-character model, fed by llms of different maxTokens, both run on English at max_tokens`, async () => {
    const run = await world({ wallet });
    nano.setReply("english");
    for (const [small, large] of [[20, 400], [60, 400], [200, 400]]) {
      const r = await run(twoVoices(small, large));
      assert.equal(r.receipt.outcome, "succeeded", `${small}/${large}: ${r.text.slice(0, 400)}`);
      const speech = r.sent.filter((s) => s.path.endsWith("/speech"));
      assert.equal(speech.length, 2, `${small}/${large}: both speech requests were sent`);
      const items = r.pricing.estimatedCost.items.filter((i) => i.type === "tts");
      const priced = items.map((i) => Number(/^up to (\d+) characters/.exec(i.basis)[1]));
      // Each voice is priced at the limit the run's catalog gives the shared model (the larger one).
      assert.deepEqual(priced, [large * 4, large * 4], `${small}/${large}`);
      for (const s of speech) assert.ok(s.chars <= large * 4, `${small}/${large}: ${s.chars} characters sent`);
      assert.ok(spent(r.sent) <= Number(r.pricing.estimatedCost.usd), `${small}/${large}: provider cost ${spent(r.sent)} above the estimate ${r.pricing.estimatedCost.usd}`);
    }
  });
}

// As served: a NEAR gate answers over HTTP, so its registry is built for strangers (remote), runs the
// bound graph through the stranger checks and fetches with the caller-media fetch. The guard wraps
// that fetch, so a paid run is held to what was priced there too (audit 2026-12-14 integration).
for (const wallet of [false, true]) {
  const mode = wallet ? "Nano wallet" : "API key";

  test(`${mode}, HTTP listener: the paid run is held to what was priced, trimmed where it can be and refused before sending where it cannot`, async () => {
    const run = await world({ wallet, remote: true });
    nano.setReply("dashes");
    const trimmed = await run(relayed(QWEN.id));
    assert.equal(trimmed.receipt.outcome, "succeeded", trimmed.text);
    const tts = trimmed.sent.filter((s) => s.path.endsWith("/speech"));
    assert.equal(tts.length, 1);
    assert.ok(tts[0].chars <= pricedChars(trimmed.pricing), `the tts request carried ${tts[0].chars} characters`);
    assert.match(trimmed.text, /prompt trimmed for "Speech".*this run was priced for at most 6000/);
    const refused = await run(direct(BARE.id));
    assert.equal(refused.sent.filter((s) => s.path.endsWith("/speech")).length, 0, "no tts request (and no tts invoice) left the server");
    assert.equal(refused.receipt.outcome, "run_failed");
    assert.match(refused.text, /carries 86249 characters, more than the 6000 this run was priced for; it was not sent/);
  });
}
