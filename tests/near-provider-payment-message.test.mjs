/**
 * A NEAR payer is told what a failed provider payment means for them (audit
 * critic-3). In wallet mode the operator's Nano wallet pays NanoGPT per model
 * step, inside the quote's run budget. When the budget refuses an invoice the
 * engine reports it in words written for the wallet's owner: "Cannot confirm
 * the x402 transfer. The wallet callback failed and may already have sent a
 * transfer. Payment <id>. Check https://nano-gpt.com/api/x402/status/<id>
 * before paying again." The gate passed that to the NEAR payer, with the
 * operator's provider payment id and a status URL that are no business of
 * theirs, under "Provider costs already incurred are the operator's".
 *
 * What must hold: the payer reads that the step's provider payment did not
 * complete, that it needs nothing from them, and that the full deposit is
 * returned; no provider payment id or status URL reaches them; the operator's
 * log keeps the id. When the wallet did pay and the provider then refused the
 * request, the payer is told that instead, with the provider's reason (its
 * HTTP status), not that the payment did not complete. The NanoUSD door's
 * payer, whose refund text quoted the run error, is told the same way. Offline: a fake NEAR
 * chain, a loopback NanoGPT stand-in whose invoice asks for more than the
 * quote covers (or, for a prompt saying REFUSE_AFTER_PAY, a small invoice it
 * then answers with HTTP 400), no real wallet.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTools, providerPaymentFailure } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createRunFunding } from "../src/run-funding.mjs";
import { createNearRpc, openNearLedger, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { createFakeChain, throwawayNearKey, WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";
import { createNanusdDoor } from "../src/nanusd/host.mjs";
import { recordedDoorState } from "./fixtures/nanusd-door-state.mjs";
import { createMockNanusdNode } from "../src/nanusd/rpc.mjs";
import { hashNanusdBlock, nanusdAddressForSecret, resolveWalletKey } from "../src/nanusd/wallet.mjs";

const MERCHANT = "merchant.testnet", PAYER = "payer.testnet";
const GRAPH = { v: 1, nodes: [
  { id: "t", type: "text", name: "Idea", fields: { text: "" } },
  { id: "l", type: "llm", name: "Writer", fields: { model: "z-ai/glm-5.3-flash", maxTokens: 200 } }],
  links: [{ id: "a", from: { node: "t", port: "text" }, to: { node: "l", port: "prompt" } }] };

let provider, providerUrl, invoices = 0;
before(async () => {
  // NanoGPT stand-in: catalogs, and a 402 invoice for every paid request that
  // asks for $5, far more than the quote's budget (a prepay for a long answer).
  provider = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "GET" && req.url === "/api/v1/models?detailed=true") return send(200, { data: WORKED_CATALOGS.chat });
    if (req.method === "GET" && /-models$/.test(req.url)) return send(200, { data: [] });
    if (req.method === "POST" && req.url === "/api/v1/chat/completions" && req.headers["x-x402"] === "true") {
      // A prompt saying REFUSE_AFTER_PAY gets a small invoice the budget pays,
      // and the provider then refuses the paid request (see /complete below).
      const small = /REFUSE_AFTER_PAY/.test(body);
      return send(402, { accepts: [{ scheme: "nano", paymentId: `provider-inv-${++invoices}`,
        payTo: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet",
        ...(small ? { maxAmountRequired: "200000000000000000000000000", maxAmountRequiredUSD: "0.0001" }
          : { maxAmountRequired: "10000000000000000000000000000000", maxAmountRequiredUSD: "5.00" }) }] });
    }
    if (req.method === "POST" && /^\/api\/x402\/complete\/provider-inv-\d+$/.test(req.url)) return send(400, { error: "request refused by the model provider" });
    send(404, { error: "no route" });
  });
  await new Promise((r) => provider.listen(0, "127.0.0.1", r));
  providerUrl = `http://127.0.0.1:${provider.address().port}`;
});
after(async () => { provider.closeAllConnections?.(); await new Promise((r) => provider.close(r)); });

async function walletWorld() {
  const out = await mkdtemp(join(tmpdir(), "near-provider-payment-"));
  const key = await throwawayNearKey();
  const chain = createFakeChain();
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  chain.addAccount(PAYER, parseNearToYocto("50"));
  // The operator's Nano wallet, as bin/nanoodle-mcp.mjs wires it: one serial
  // queue, run budgets from the gate, an invoice authorized before any send.
  let tail = Promise.resolve();
  const serial = (fn) => { const p = tail.then(fn); tail = p.catch(() => {}); return p; };
  const BAL = 10n ** 36n;
  const pool = createRunFunding({ serial, balance: async () => BAL, requireScope: true });
  const sent = [];
  const payment = (invoice) => { const scope = pool.capture(); return serial(() => { pool.authorize(scope, invoice, BAL); sent.push(invoice.paymentId); }); };
  const registry = await loadTools({ dirs: [], apiKey: null, payment, baseUrl: providerUrl, outDir: out, publicBase: "http://127.0.0.1:1", remote: true, log: () => {} });
  const rpc = createNearRpc({ url: "https://rpc.fake", fetch: chain.fetch });
  const ledger = openNearLedger({ file: join(out, "near-state.json"), network: "testnet", merchant: MERCHANT });
  const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, schedule: () => null });
  const logs = [];
  let dust = 137;
  const gate = createNearGate({ merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, baseUrl: providerUrl,
    rate: createNearRates({ nearUsd: "3.64", xnoUsd: "0.5", xnoRequired: true }), fetch: globalThis.fetch, randomInt: () => dust++,
    modelPayment: "wallet", usage: () => {}, log: (l) => logs.push(l), fundRun: (terms, execute) => pool.run(terms, execute) });
  return { ...gate.wrapRegistry(registry), chain, ledger, sent, logs };
}

test("a provider invoice the run budget refuses reaches the NEAR payer as what it means for them", async () => {
  const w = await walletWorld();
  const args = { graph: GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
  const q = await w.callTool({ name: "run_noodle", arguments: args });
  assert.ok(!q.isError, q.content?.[0]?.text);
  const pay = q.structuredContent.payment;
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(pay.amountYocto));
  const res = await w.callTool({ name: "run_noodle", arguments: { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER } });
  const text = (res.content || []).map((c) => c.text || "").join("\n");
  const receipt = res.structuredContent.receipt;

  assert.deepEqual(w.sent, [], "the wallet sent nothing: the invoice was refused before any transfer");
  assert.equal(receipt.outcome, "run_failed");
  assert.match(text, /payment to the provider did not complete/);
  assert.match(text, /needs nothing from you/);
  assert.match(text, /full deposit is being returned/);
  assert.match(text, /Details: run stopped at "Writer"/);
  // Nothing written for the operator's wallet reaches the payer.
  assert.doesNotMatch(text, /may already have sent a transfer|before paying again|provider-inv-|x402\/status|Provider costs already incurred/);
  assert.doesNotMatch(JSON.stringify(res.structuredContent), /provider-inv-|x402\/status/);
  // The operator keeps the provider reference.
  assert.ok(w.logs.some((l) => /provider-inv-1/.test(l)), w.logs.join("\n"));
  // Replaying the paid call gives the same answer.
  const again = await w.callTool({ name: "run_noodle", arguments: { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER } });
  assert.doesNotMatch((again.content || []).map((c) => c.text || "").join("\n"), /provider-inv-|before paying again/);
});

test("a provider that refuses a request the wallet already paid for is reported as that, with its HTTP status, not as an unpaid step", async () => {
  const w = await walletWorld();
  const args = { graph: GRAPH, inputs: { Idea: "REFUSE_AFTER_PAY: a lighthouse at dawn" } };
  const q = await w.callTool({ name: "run_noodle", arguments: args });
  assert.ok(!q.isError, q.content?.[0]?.text);
  const pay = q.structuredContent.payment;
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(pay.amountYocto));
  const res = await w.callTool({ name: "run_noodle", arguments: { ...args, _payment_id: pay.paymentId, _payment_tx: tx, _payment_sender: PAYER } });
  const text = (res.content || []).map((c) => c.text || "").join("\n");

  assert.equal(w.sent.length, 1, "the wallet paid the provider's invoice");
  assert.equal(res.structuredContent.receipt.outcome, "run_failed");
  assert.match(text, /failed at the provider after the operator paid for it/);
  assert.doesNotMatch(text, /payment to the provider did not complete/, "the payment did go through");
  assert.match(text, /Details: run stopped at "Writer": the model provider did not complete it after it was paid \(.*HTTP 400/);
  assert.match(text, /full deposit is being returned/);
  assert.doesNotMatch(text, /may already have sent a transfer|before paying again|provider-inv-|x402\/status/);
  assert.ok(w.logs.some((l) => /provider-inv-\d+ was paid, then the step did not complete/.test(l)), w.logs.join("\n"));
});

test("the NanoUSD door's payer is told the same, without the advice written for the operator's wallet", async () => {
  // The door embedded the raw run error in its refund text: "... Payment provider-inv-N.
  // Check https://…/x402/status/provider-inv-N before paying again." (handoff from the NEAR fix).
  const out = await mkdtemp(join(tmpdir(), "nanusd-provider-payment-"));
  const sent = [];
  const registry = await loadTools({ dirs: [], apiKey: null, payment: async (invoice) => { sent.push(invoice.paymentId); },
    baseUrl: providerUrl, outDir: out, publicBase: "http://127.0.0.1:1", remote: true, log: () => {} });
  const node = createMockNanusdNode({ hashBlock: hashNanusdBlock });
  const logs = [];
  const door = await createNanusdDoor({ registry, transport: node.transport, baseUrl: providerUrl, stateDir: await recordedDoorState(node), log: (l) => logs.push(l), config: {
    serveSpec: "127.0.0.1:0", publicUrl: "https://nanusd.example.test", rpcUrl: null,
    seed: "11".repeat(32), privateKey: null, merchant: null, enabled: true, openingDepositUsd: "0.50" } });
  const args = { graph: GRAPH, inputs: { Idea: "REFUSE_AFTER_PAY: a lighthouse at dawn" } };
  const quote = await door.wrapped.callTool({ name: "run_noodle", arguments: args });
  assert.ok(!quote.isError, quote.content?.[0]?.text);
  const { paymentId } = quote.structuredContent.payment;
  const q = door.gate.quote(paymentId);
  node.injectSend({ hash: "F".repeat(64), from: nanusdAddressForSecret(resolveWalletKey({ seed: "22".repeat(32) })), to: q.merchant, amountRaw: q.depositAtomic });
  const res = await door.wrapped.callTool({ name: "run_noodle", arguments: { ...args, _payment_id: paymentId } });
  const text = (res.content || []).map((c) => c.text || "").join("\n");

  assert.equal(sent.length, 1, "the wallet paid the provider's invoice");
  assert.equal(res.isError, true);
  // Since stage S7 the door's run_noodle is settled by the sale core on exact-1 terms, in its words.
  assert.match(text, /^The run failed at "Writer"\./);
  assert.match(text, /Details: run stopped at "Writer": the model provider did not complete it after it was paid \(.*HTTP 400/);
  const receipt = res.structuredContent.receipt;
  assert.equal(BigInt(receipt.chargedRaw) + BigInt(receipt.refundRaw), BigInt(q.depositAtomic), "charge + refund = what was sent");
  assert.equal(receipt.feeRaw, "0", "no service fee on a failed run");
  assert.doesNotMatch(text, /may already have sent a transfer|before paying again|provider-inv-|x402\/status/);
  assert.ok(logs.some((l) => /nanusd: provider payment provider-inv-\d+ was paid, then the step did not complete/.test(l)), logs.join("\n"));
});

// Error text carries node names, prompts and provider replies, all of which a caller can shape, so
// it decides nothing: which steps paid, and how far their payments got, come from the run's records.
test("which steps paid, and how far, is read from the run's payment records, never from error text a caller can shape", () => {
  const run = (errors, payments = [], code) => Object.assign(new Error("run failed"), { result: { errors, payments }, ...(code ? { code } : {}) });
  // A step whose error merely mentions paying (a provider reply, a prompt, a node name) paid nothing.
  assert.equal(providerPaymentFailure(run([{ nodeId: "l", name: "Writer", message: "the provider said: check the status before paying again" }])), null);
  // A paid step is one with a payment on record, whatever its name and error say.
  const shaped = providerPaymentFailure(run(
    [{ nodeId: "l", name: "upstream failed: Writer", message: "upstream failed: Writer", paymentId: "p-1", stage: "completion", status: 400 }],
    [{ nodeId: "l", paymentId: "p-1", stage: "completion" }]));
  assert.ok(shaped, "the paid step is reported");
  assert.equal(shaped.details, 'run stopped at "upstream failed: Writer": the model provider did not complete it after it was paid (HTTP 400)');
  assert.deepEqual(shaped.paymentIds, ["p-1"]);
  // A step with several payments names none on its error; the run's list still marks it, and how far its payments got.
  const listed = providerPaymentFailure(run(
    [{ nodeId: "v", name: "Clip", message: "render failed" }, { nodeId: "s", name: "Sink", message: "upstream failed: Clip" }],
    [{ nodeId: "v", paymentId: "p-2", stage: "payment" }, { nodeId: "v", paymentId: "p-3", stage: "completion" }]));
  assert.ok(listed, "the step with payments on record is reported");
  assert.equal(listed.details, 'run stopped at "Clip": the model provider did not complete it after it was paid; "Sink": upstream failed: Clip');
  assert.match(listed.error, /failed at the provider after the operator paid for it/);
  assert.deepEqual(listed.paymentIds, ["p-2", "p-3"]);
  // Stopped from this side: the run's error code says so, not its text.
  const stopped = providerPaymentFailure(run([{ nodeId: "l", name: "Writer", message: "run timed out" }],
    [{ nodeId: "l", paymentId: "p-4", stage: "completion" }], "HOSTED_RUN_TIMEOUT"));
  assert.ok(stopped);
  assert.match(stopped.error, /stopped while a model step the operator had paid for was still running/);
});
