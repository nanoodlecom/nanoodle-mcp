/**
 * NEAR payments after they reach the merchant: every verified transfer that is
 * presented or matched to a quote either pays one quote or goes back to its
 * signer, and is recorded in the ledger either way. Covers transfers a quote
 * cannot use (a second copy, also one racing another payment, another quote's
 * amount, another asset, a look-alike token, a batch), contested payments,
 * paid quotes whose bound call never comes, a settlement an error interrupted,
 * and an early resume with only the payment id.
 *
 * Real gate, ledger and refunder against the in-memory chain in
 * tests/fixtures/near-fake-chain.mjs and a mocked NanoGPT. Offline: no
 * network, no real keys, no funds.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadTools } from "../src/tools.mjs";
import { createNearGate } from "../src/near-gate.mjs";
import { createMaintenanceBarrier } from "../src/maintenance.mjs";
import { createNearRpc, openNearLedger, createNearRates, createRefunder, parseNearSecretKey, parseNearToYocto } from "../src/near/index.mjs";
import { USDC_CONTRACTS } from "../src/near/ft.mjs";
import { readMerchantDeposit } from "../src/near/verify.mjs";
import { nearRefundClaims } from "../src/near/funding.mjs";
import { createFakeChain, throwawayNearKey, GAS_YOCTO, WORKED_GRAPH, nanoGptMock } from "./fixtures/near-fake-chain.mjs";

const MERCHANT = "merchant.testnet";
const PAYER = "payer.testnet";
const ALICE = "alice.testnet";
const BOB = "bob.testnet";
const MALLORY = "mallory.testnet";
const TOKEN = USDC_CONTRACTS.testnet;
const LOOKALIKE = "usdc-lookalike.testnet";
const DEPOSIT = 8379000000000000000000n; // docs/near-payments.md#worked-example
const CHARGED = 3102197802197802197803n;
const INPUTS = { Idea: "a lighthouse at dawn" };
const ARGS = { graph: WORKED_GRAPH, inputs: INPUTS };

let realFetch, mock, key;
before(async () => {
  realFetch = globalThis.fetch;
  mock = nanoGptMock();
  globalThis.fetch = mock.fetch;
  key = await throwawayNearKey();
});
after(() => { globalThis.fetch = realFetch; });

async function world({ now = Date.now, usdcToken, paidRunWindowMs, publicBase, dust = 137, beforeSign, maintenance, rpcFetch, randomInt } = {}) {
  const out = await mkdtemp(join(tmpdir(), "near-lifecycle-"));
  await mkdir(join(out, "graphs"), { recursive: true });
  const chain = createFakeChain({ now });
  chain.addAccount(MERCHANT, parseNearToYocto("10"), key.publicKey);
  for (const id of [PAYER, ALICE, BOB, MALLORY]) chain.addAccount(id, parseNearToYocto("5"));
  if (usdcToken) {
    chain.addFt(usdcToken, { [MERCHANT]: 0n, [PAYER]: 10_000_000n });
    chain.addFt(LOOKALIKE, { [MERCHANT]: 0n, [PAYER]: 10_000_000n });
  }
  const registry = await loadTools({ dirs: [join(out, "graphs")], apiKey: "test-key", outDir: out, publicBase: "http://127.0.0.1:1", log: () => {} });
  const file = join(out, "near-state.json");
  const events = [], logs = [];
  let next = dust;
  const make = () => {
    const rpc = createNearRpc({ url: "https://rpc.fake", fetch: rpcFetch ? rpcFetch(chain.fetch) : chain.fetch });
    const ledger = openNearLedger({ file, network: "testnet", merchant: MERCHANT, now });
    const refunder = createRefunder({ rpc, signer: parseNearSecretKey(key.secretKey), accountId: MERCHANT, ledger, now,
      schedule: () => null, usdcToken, ...(beforeSign && { beforeSign }), ...(maintenance && { maintenance }) });
    const gate = createNearGate({
      merchantId: MERCHANT, network: "testnet", rpc, ledger, refunder, now, fetch: mock.fetch, publicBase,
      rate: createNearRates({ nearUsd: "3.64" }), randomInt: randomInt ?? (() => next++),
      ...(usdcToken && { usdcEnabled: true, usdcToken }), ...(paidRunWindowMs != null && { paidRunWindowMs }),
      usage: (event, fields) => events.push({ event, ...fields }), log: line => logs.push(line), ...(maintenance && { maintenance }),
    });
    const { callTool } = gate.wrapRegistry(registry);
    return { gate, ledger, rpc, refunder, callTool, call: (args) => callTool({ name: "run_noodle", arguments: args }) };
  };
  return { ...make(), chain, file, events, logs, restart: async () => { const n = make(); await n.gate.resume(); return n; } };
}

const text = (r) => r.content.map((c) => c.text || "").join("\n");
/** Transfers the merchant signed to `to`, from the chain's own record. */
const refundsTo = (chain, to) => [...chain.txs.values()].filter(r => r.transaction.signer_id === MERCHANT && r.transaction.receiver_id === to);

async function quote(w, args = ARGS) {
  const q = await w.call(args);
  assert.ok(!q.isError, text(q));
  return q.structuredContent.payment;
}

test("a second exact transfer for a settled quote is recorded and refunded in full to its signer, exactly once", async () => {
  const w = await world();
  const p = await quote(w);
  const tx1 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  const tx2 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT); // a wallet retry
  const first = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx1, _payment_sender: PAYER });
  assert.equal(first.structuredContent.receipt.outcome, "succeeded");
  const balance = w.chain.balance(PAYER), runs = mock.runs();

  const again = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx2, _payment_sender: PAYER });
  assert.deepEqual(again.structuredContent.receipt, first.structuredContent.receipt, "the quote's own outcome is unchanged");
  assert.match(text(again), new RegExp(`Transaction ${tx2} was not used: payment ${p.paymentId} already has its payment \\(tx ${tx1}\\)`));
  assert.match(text(again), /refunded in full to payer\.testnet/);
  const unused = again.structuredContent.unusedPayment;
  assert.equal(unused.txHash, tx2);
  assert.equal(unused.yocto, DEPOSIT.toString());
  assert.equal(unused.refund.status, "sent");
  const id = w.ledger.consumedBy(tx2);
  assert.match(id, /^ns_/);
  const record = w.ledger.getQuote(id);
  assert.equal(record.outcome, "duplicate_payment");
  assert.equal(record.strayOf, p.paymentId);
  assert.equal(record.payer, PAYER);
  assert.equal(w.chain.balance(PAYER) - balance, DEPOSIT, "the whole second transfer is back");
  assert.equal(mock.runs(), runs, "nothing ran again");

  // Replayed proofs: the MCP call, the pay page, the watcher and a restart never refund it twice.
  const sends = w.chain.sendTxCount;
  const replayed = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx2, _payment_sender: PAYER });
  assert.equal(replayed.structuredContent.unusedPayment.refund.txHash, unused.refund.txHash);
  const page = await w.gate.confirmPayment(p.paymentId, tx2, PAYER);
  assert.equal(page.status, "settled");
  assert.match(page.error, /was not used/);
  await w.gate.observeTransfer(tx2, PAYER);
  const restarted = await w.restart();
  await restarted.gate.sweep();
  assert.equal(w.chain.sendTxCount, sends);
  assert.equal(refundsTo(w.chain, PAYER).length, 2, "the change and the second transfer, once each");
  assert.equal(w.ledger.refunds().filter(r => r.paymentId === id).length, 1);
  // The stray record is not a quote anyone can open.
  assert.equal(restarted.gate.quote(id), null);
  assert.equal(restarted.gate.result(id), null);
});

test("a duplicate presented before the run is refunded, and the quote runs once on its own payment", async () => {
  const w = await world();
  const p = await quote(w);
  const tx1 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  assert.equal((await w.gate.confirmPayment(p.paymentId, tx1, PAYER)).status, "paid"); // the human on the pay page
  const tx2 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT); // the agent pays as well
  const runs = mock.runs();
  const r = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx2, _payment_sender: PAYER });
  assert.equal(r.structuredContent.receipt.outcome, "succeeded");
  assert.equal(r.structuredContent.receipt.deposit.txHash, tx1);
  assert.equal(r.structuredContent.unusedPayment.refund.status, "sent");
  assert.equal(mock.runs(), runs + 1);
  assert.equal(w.ledger.getQuote(w.ledger.consumedBy(tx2)).outcome, "duplicate_payment");
});

test("concurrent presentations of one extra transfer refund it once", async () => {
  const w = await world();
  const p = await quote(w);
  const tx1 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx1, _payment_sender: PAYER });
  const tx2 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  const second = await quote(w, { graph: WORKED_GRAPH, inputs: { Idea: "a second idea" } });
  const before = w.chain.balance(PAYER), sends = w.chain.sendTxCount;
  const answers = await Promise.all([
    w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx2, _payment_sender: PAYER }),
    w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx2, _payment_sender: PAYER }),
    w.gate.confirmPayment(p.paymentId, tx2, PAYER),
    w.gate.observeTransfer(tx2, PAYER),
    w.gate.sweep(),
  ]);
  assert.match(text(answers[0]), /was not used/);
  assert.match(text(answers[1]), /was not used/);
  assert.equal(w.chain.sendTxCount, sends + 1);
  assert.equal(w.chain.balance(PAYER) - before, DEPOSIT);
  // Presented later with another quote, it is still the same recorded transfer.
  const other = await w.call({ graph: WORKED_GRAPH, inputs: { Idea: "a second idea" }, _payment_id: second.paymentId, _payment_tx: tx2, _payment_sender: PAYER });
  assert.match(text(other), /was not used/);
  assert.equal(w.gate.quote(second.paymentId).status, "pending");
  assert.equal(w.chain.sendTxCount, sends + 1);
});

test("the watcher returns a second copy of a paid quote's exact amount, and new quotes avoid that amount meanwhile", async () => {
  const w = await world({ dust: 500 });
  const p = await quote(w);
  const tx1 = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() + 1 });
  await w.gate.observeTransfer(tx1, PAYER);
  assert.equal(w.gate.quote(p.paymentId).status, "paid");
  assert.ok(w.gate.pendingQuotes().some(q => q.id === p.paymentId), "the watcher keeps scanning for copies");
  const tx2 = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() + 2 });
  const before = w.chain.balance(PAYER);
  await w.gate.observeTransfer(tx2, PAYER);
  await w.gate.observeTransfer(tx2, PAYER);
  await w.gate.sweep();
  // The quote's own payment was matched by amount only, so its holder could
  // still name this one as theirs: it waits, recorded, until the run starts.
  assert.equal(w.ledger.consumedBy(tx2), null);
  assert.equal(w.ledger.presentedPayment(tx2).paymentId, p.paymentId);
  const done = await w.call({ ...ARGS, _payment_id: p.paymentId });
  assert.equal(done.structuredContent.receipt.deposit.txHash, tx1, "the quote keeps the payment it was matched to");
  await w.gate.sweep();
  await w.gate.sweep();
  assert.equal(w.ledger.getQuote(w.ledger.consumedBy(tx2)).outcome, "duplicate_payment");
  assert.equal(w.chain.balance(PAYER) - before, BigInt(p.amountYocto) + BigInt(done.structuredContent.receipt.refund.yocto),
    "the second copy in full, plus the change of the run");
  // A copy that arrives after the run is returned at once.
  const tx3 = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() + 3 });
  await w.gate.observeTransfer(tx3, PAYER);
  assert.equal(w.ledger.getQuote(w.ledger.consumedBy(tx3)).outcome, "duplicate_payment");
  // The same dust comes up again: the paid quote's amount is not reissued while copies are still watched.
  const unrelated = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dusk" } };
  const n = await w.restart();
  const fresh = (await n.call(unrelated)).structuredContent.payment;
  assert.notEqual(fresh.amountYocto, p.amountYocto);
});

test("the watcher passes over the merchant's own transactions without looking them up, and they never pay a quote", async () => {
  // Lifecycle verifier (c): each refund the merchant signed cost the watcher up to three transaction lookups.
  const w = await world();
  const p = await quote(w);
  const tx1 = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() + 1 });
  const done = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx1, _payment_sender: PAYER });
  assert.equal(done.structuredContent.receipt.refund.status, "sent");
  const refunds = refundsTo(w.chain, PAYER);
  assert.equal(refunds.length, 1);
  const open = await quote(w, { graph: WORKED_GRAPH, inputs: { Idea: "still open" } });
  // An operator's own transfer to the merchant account, of exactly an open quote's amount.
  const self = w.chain.transfer(MERCHANT, MERCHANT, BigInt(open.amountYocto), { blockTimeMs: Date.now() + 2 });
  const lookups = w.chain.log.length, sends = w.chain.sendTxCount;
  for (const tx of [refunds[0].transaction.hash, self]) await w.gate.observeTransfer(tx, MERCHANT);
  assert.equal(w.chain.log.slice(lookups).filter((c) => c.method === "tx").length, 0, "no transaction lookups");
  assert.equal(w.chain.sendTxCount, sends, "nothing sent");
  assert.equal(w.gate.quote(open.paymentId).status, "pending", "the merchant's own transfer pays no quote");
  assert.equal(w.ledger.consumedBy(self), null);
  // A customer's transfer seen by the watcher is still looked up and pays its quote.
  const tx2 = w.chain.transfer(ALICE, MERCHANT, BigInt(open.amountYocto), { blockTimeMs: Date.now() + 3 });
  await w.gate.observeTransfer(tx2, ALICE);
  assert.equal(w.gate.quote(open.paymentId).status, "paid");
});

test("a stranger's transfer matched to a quote by amount alone is returned when the quote's holder presents their own payment", async () => {
  // quote-2, when the mistyped transfer is not presented and the watcher sees it first.
  const w = await world();
  const alice = { graph: WORKED_GRAPH, inputs: { Idea: "alice idea" } }, bob = { graph: WORKED_GRAPH, inputs: { Idea: "bobby idea" } };
  const a = await quote(w, alice), b = await quote(w, bob);
  const aliceStart = w.chain.balance(ALICE), bobStart = w.chain.balance(BOB);
  const atx = w.chain.transfer(ALICE, MERCHANT, BigInt(b.amountYocto), { blockTimeMs: Date.now() + 1 });
  await w.gate.observeTransfer(atx, ALICE);
  assert.equal(w.gate.quote(b.paymentId).status, "paid", "matched to Bob's quote by amount");
  const btx = w.chain.transfer(BOB, MERCHANT, BigInt(b.amountYocto), { blockTimeMs: Date.now() + 2 });
  await w.gate.observeTransfer(btx, BOB); // the watcher sees Bob's own payment too; it waits
  assert.equal(w.ledger.consumedBy(btx), null);
  const runs = mock.runs();
  const r = await w.call({ ...bob, _payment_id: b.paymentId, _payment_tx: btx, _payment_sender: BOB });
  const rc = r.structuredContent.receipt;
  assert.equal(rc.outcome, "succeeded");
  assert.equal(rc.deposit.txHash, btx);
  assert.equal(rc.refund.to, BOB);
  assert.match(text(r), new RegExp(`Transaction ${btx} pays this quote\. Transaction ${atx}, which had been matched to it by amount only, is refunded in full to ${ALICE.replace(".", "\\.")}`));
  assert.equal(r.structuredContent.replacedPayment.refund.status, "sent");
  assert.equal(mock.runs(), runs + 1);
  assert.equal(w.chain.balance(ALICE) - aliceStart, -GAS_YOCTO, "Alice gets everything back but her own gas");
  assert.equal(bobStart - w.chain.balance(BOB), BigInt(rc.charged.yocto) + GAS_YOCTO, "Bob pays for his own run");
  assert.equal(w.ledger.getQuote(w.ledger.consumedBy(atx)).strayOf, b.paymentId);
  const sends = w.chain.sendTxCount;
  await w.gate.sweep();
  await (await w.restart()).gate.sweep();
  assert.equal(w.chain.sendTxCount, sends);
  assert.deepEqual(w.ledger.presentedPayments(), []);
  assert.equal(w.gate.quote(a.paymentId).status, "pending", "Alice's own quote is untouched");
  // Presented again, nothing changes.
  const again = await w.call({ ...bob, _payment_id: b.paymentId, _payment_tx: btx, _payment_sender: BOB });
  assert.deepEqual(again.structuredContent.receipt, rc);
});

test("a payment the holder presented is never replaced, and a replacement must be the quote's exact amount before it runs", async () => {
  const w = await world();
  const p = await quote(w);
  const tx1 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  await w.gate.confirmPayment(p.paymentId, tx1, PAYER); // presented, not matched by amount
  const tx2 = w.chain.transfer(ALICE, MERCHANT, DEPOSIT);
  const page = await w.gate.confirmPayment(p.paymentId, tx2, ALICE);
  assert.equal(page.txHash ?? w.ledger.getQuote(p.paymentId).payTx, tx1);
  assert.match(page.error, /was not used/);
  assert.equal(w.ledger.getQuote(w.ledger.consumedBy(tx2)).outcome, "duplicate_payment");
});

test("a transfer presented for one quote with another open quote's amount never displaces that quote's own payment, and goes back to its signer", async () => {
  // quote-2: Alice mistypes and sends Bob's amount, one dust step above her own.
  const w = await world();
  const alice = { graph: WORKED_GRAPH, inputs: { Idea: "alice idea" } }, bob = { graph: WORKED_GRAPH, inputs: { Idea: "bobby idea" } };
  const a = await quote(w, alice), b = await quote(w, bob);
  assert.equal(BigInt(b.amountYocto) - BigInt(a.amountYocto), 10n ** 18n);
  const aliceStart = w.chain.balance(ALICE), bobStart = w.chain.balance(BOB);
  const atx = w.chain.transfer(ALICE, MERCHANT, BigInt(b.amountYocto), { blockTimeMs: Date.now() + 1 });
  const refused = await w.call({ ...alice, _payment_id: a.paymentId, _payment_tx: atx, _payment_sender: ALICE });
  assert.match(text(refused), /the exact amount of a different quote, so it was not used for this one.*Nothing was consumed/s);
  assert.match(text(refused), /If that quote's holder pays it with their own transfer, or no open quote takes it, it is refunded in full/);
  // It does not promise a full refund a run can pre-empt.
  assert.match(text(refused), /If that quote runs on it first, before its holder's own transfer arrives, it pays for that run, and that account gets back only the run's change/);
  assert.equal(w.ledger.consumedBy(atx), null);
  await w.gate.observeTransfer(atx, ALICE); // the always-on watcher sees it
  // Anyone can present any transfer they see on chain, so a presentation with
  // another payment id cannot keep it from the quote whose exact amount it
  // carries. It only marks that payment as contested: Bob's own payment wins.
  const matched = w.ledger.getQuote(b.paymentId);
  assert.equal(matched.status, "paid");
  assert.equal(matched.payTx, atx);
  assert.equal(matched.contestedBy, a.paymentId);
  await w.gate.sweep();
  assert.equal(w.ledger.getQuote(b.paymentId).payTx, atx);

  const btx = w.chain.transfer(BOB, MERCHANT, BigInt(b.amountYocto), { blockTimeMs: Date.now() + 2 });
  const paid = await w.call({ ...bob, _payment_id: b.paymentId, _payment_tx: btx, _payment_sender: BOB });
  const rc = paid.structuredContent.receipt;
  assert.equal(rc.outcome, "succeeded");
  assert.equal(rc.deposit.txHash, btx);
  assert.equal(rc.refund.to, BOB);
  assert.equal(paid.structuredContent.replacedPayment.txHash, atx);
  await w.gate.sweep();
  const record = w.ledger.getQuote(w.ledger.consumedBy(atx));
  assert.equal(record.outcome, "unmatched_payment");
  assert.equal(record.strayOf, a.paymentId, "recorded against the quote it was presented for");
  assert.equal(w.chain.balance(ALICE) - aliceStart, -GAS_YOCTO, "Alice gets everything back but her own gas");
  assert.equal(bobStart - w.chain.balance(BOB), BigInt(rc.charged.yocto) + GAS_YOCTO, "Bob pays for his own run");
  assert.deepEqual(w.ledger.presentedPayments(), []);
  const sends = w.chain.sendTxCount;
  await w.gate.sweep();
  await (await w.restart()).gate.sweep();
  assert.equal(w.chain.sendTxCount, sends);
  // Alice's quote can still be paid with her own exact amount.
  assert.equal(w.gate.quote(a.paymentId).status, "pending");
});

test("the holder's own exact payment, seen only by the watcher, replaces a transfer that was presented for another quote", async () => {
  // quote-2 when Bob relies on the watcher. Alice's presentation marks the
  // payment it would make as contested, whichever of the two came first.
  for (const order of ["presented first", "watcher first"]) {
    const w = await world();
    const alice = { graph: WORKED_GRAPH, inputs: { Idea: "alice idea" } }, bob = { graph: WORKED_GRAPH, inputs: { Idea: "bobby idea" } };
    const a = await quote(w, alice), b = await quote(w, bob);
    const aliceStart = w.chain.balance(ALICE), bobStart = w.chain.balance(BOB);
    const atx = w.chain.transfer(ALICE, MERCHANT, BigInt(b.amountYocto), { blockTimeMs: Date.now() + 1 });
    const present = () => w.call({ ...alice, _payment_id: a.paymentId, _payment_tx: atx, _payment_sender: ALICE });
    if (order === "presented first") {
      assert.match(text(await present()), /exact amount of a different quote/);
      await w.gate.observeTransfer(atx, ALICE);
    } else {
      await w.gate.observeTransfer(atx, ALICE);
      const late = await present();
      assert.match(text(late), /already used for another payment/);
      assert.match(text(late), /matched to that payment by its amount only.*refunded in full to the account that signed it/s);
    }
    assert.equal(w.ledger.getQuote(b.paymentId).payTx, atx, order);
    assert.equal(w.ledger.getQuote(b.paymentId).contestedBy, a.paymentId, order);

    const btx = w.chain.transfer(BOB, MERCHANT, BigInt(b.amountYocto), { blockTimeMs: Date.now() + 2 });
    await w.gate.observeTransfer(btx, BOB);
    const q = w.ledger.getQuote(b.paymentId);
    assert.equal(q.payTx, btx, `${order}: Bob's own transfer pays his quote`);
    assert.equal(q.payer, BOB);
    assert.equal(q.contestedBy, null);
    const record = w.ledger.getQuote(w.ledger.consumedBy(atx));
    assert.equal(record.outcome, "unmatched_payment");
    assert.equal(record.strayOf, a.paymentId);
    assert.equal(w.chain.balance(ALICE) - aliceStart, -GAS_YOCTO, `${order}: Alice gets everything back but her own gas`);

    const r = await w.call({ ...bob, _payment_id: b.paymentId });
    const rc = r.structuredContent.receipt;
    assert.equal(rc.outcome, "succeeded");
    assert.equal(rc.deposit.txHash, btx);
    assert.equal(rc.refund.to, BOB);
    assert.equal(bobStart - w.chain.balance(BOB), BigInt(rc.charged.yocto) + GAS_YOCTO, `${order}: Bob pays for his own run`);
    const sends = w.chain.sendTxCount;
    await w.gate.observeTransfer(atx, ALICE);
    await w.gate.observeTransfer(btx, BOB);
    await w.gate.sweep();
    await (await w.restart()).gate.sweep();
    assert.equal(w.chain.sendTxCount, sends, "nothing is refunded twice");
    assert.equal(refundsTo(w.chain, ALICE).length, 1);
    assert.equal(w.gate.quote(a.paymentId).status, "pending");
    assert.deepEqual(w.ledger.presentedPayments(), []);
  }
});

test("a copy the watcher already holds replaces a payment that is contested later, and every transfer is refunded once across failures, races and restarts", async () => {
  const w = await world();
  const alice = { graph: WORKED_GRAPH, inputs: { Idea: "alice idea" } }, bob = { graph: WORKED_GRAPH, inputs: { Idea: "bobby idea" } };
  const a = await quote(w, alice), b = await quote(w, bob);
  const aliceStart = w.chain.balance(ALICE);
  const atx = w.chain.transfer(ALICE, MERCHANT, BigInt(b.amountYocto), { blockTimeMs: Date.now() + 1 });
  const btx = w.chain.transfer(BOB, MERCHANT, BigInt(b.amountYocto), { blockTimeMs: Date.now() + 2 });
  await w.gate.observeTransfer(atx, ALICE);
  await w.gate.observeTransfer(btx, BOB); // neither presented: Bob's copy waits, recorded
  assert.equal(w.ledger.presentedPayment(btx).seen, true);
  // The refund of the displaced transfer fails, as if the server stopped before sending it.
  const refund = w.refunder.refund;
  w.refunder.refund = async (args) => {
    if (args.reason === "unmatched_payment") throw new Error("simulated stop before the refund");
    return refund(args);
  };
  // Alice presents her transfer for her own quote; Bob presents his concurrently.
  const [late, own, page] = await Promise.all([
    w.call({ ...alice, _payment_id: a.paymentId, _payment_tx: atx, _payment_sender: ALICE }),
    w.call({ ...bob, _payment_id: b.paymentId, _payment_tx: btx, _payment_sender: BOB }),
    w.gate.confirmPayment(b.paymentId, btx, BOB),
  ]);
  assert.match(text(late), /already used for another payment.*own exact transfer has replaced it: it is refunded in full/s);
  assert.doesNotMatch(text(own), /was not used/, "Bob's transfer pays his quote; nothing says otherwise");
  assert.equal(own.structuredContent.receipt.deposit.txHash, btx);
  assert.equal(own.structuredContent.receipt.refund.to, BOB);
  assert.equal(page.error, undefined);
  const record = w.ledger.getQuote(w.ledger.consumedBy(atx));
  assert.equal(record.outcome, "unmatched_payment");
  assert.equal(record.refundId, null, "decided, not sent");
  w.refunder.refund = refund;
  const sends = w.chain.sendTxCount;
  const restarted = await w.restart();
  await restarted.gate.sweep();
  await (await w.restart()).gate.sweep();
  assert.equal(w.chain.sendTxCount, sends + 1, "the displaced transfer is refunded once");
  assert.equal(w.chain.balance(ALICE) - aliceStart, -GAS_YOCTO);
  const replay = await restarted.call({ ...alice, _payment_id: a.paymentId, _payment_tx: atx, _payment_sender: ALICE });
  assert.equal(replay.structuredContent.unusedPayment.refund.status, "sent");
  assert.equal(w.chain.sendTxCount, sends + 1);
});

test("a contested payment whose quote never runs goes back to its signer at the run deadline, once", async () => {
  // Carol overpays by one dust step, which is Dave's amount; Dave never pays or calls.
  let clock = Date.now();
  const w = await world({ now: () => clock });
  const carol = { graph: WORKED_GRAPH, inputs: { Idea: "carol idea" } }, dave = { graph: WORKED_GRAPH, inputs: { Idea: "dave's idea" } };
  const c = await quote(w, carol), d = await quote(w, dave);
  const carolStart = w.chain.balance(ALICE);
  const tx = w.chain.transfer(ALICE, MERCHANT, BigInt(d.amountYocto), { blockTimeMs: clock + 1 });
  await w.call({ ...carol, _payment_id: c.paymentId, _payment_tx: tx, _payment_sender: ALICE });
  await w.gate.observeTransfer(tx, ALICE);
  assert.equal(w.ledger.getQuote(d.paymentId).contestedBy, c.paymentId);
  clock = Date.parse(d.expiresAt) + 1;
  const retry = await w.call({ ...carol, _payment_id: c.paymentId, _payment_tx: tx, _payment_sender: ALICE });
  assert.match(text(retry), /or the run is not started by its deadline, this one is refunded in full/);
  clock = Date.parse(w.gate.quote(d.paymentId).runBy) + 1;
  const runs = mock.runs();
  await w.gate.sweep();
  await (await w.restart()).gate.sweep();
  const q = w.ledger.getQuote(d.paymentId);
  assert.equal(q.outcome, "abandoned");
  assert.equal(w.chain.balance(ALICE) - carolStart, -GAS_YOCTO, "Carol gets everything back but her own gas");
  assert.equal(refundsTo(w.chain, ALICE).length, 1);
  assert.equal(mock.runs(), runs);
});

test("presenting someone else's transfer with another payment id does not stop the watcher paying the quote whose amount it carries", async () => {
  // Regression: the presentation record let anyone block an honest wallet payment for free.
  let clock = Date.now();
  const w = await world({ now: () => clock });
  const mallory = { graph: WORKED_GRAPH, inputs: { Idea: "mallory idea" } }, victim = { graph: WORKED_GRAPH, inputs: { Idea: "victim idea" } };
  // Mallory's handles cost her nothing: a settled quote (kept for a day) and an open one.
  const m1 = await quote(w, mallory);
  const mtx = w.chain.transfer(MALLORY, MERCHANT, BigInt(m1.amountYocto), { blockTimeMs: clock + 1 });
  await w.call({ ...mallory, _payment_id: m1.paymentId, _payment_tx: mtx, _payment_sender: MALLORY });
  clock += 2 * 3_600_000;
  const again = { graph: WORKED_GRAPH, inputs: { Idea: "mallory again" } };
  const m2 = await quote(w, again);
  const v = await quote(w, victim);
  const victimStart = w.chain.balance(ALICE);
  const vtx = w.chain.transfer(ALICE, MERCHANT, BigInt(v.amountYocto), { blockTimeMs: clock + 1 });
  // Mallory sees the victim's transfer on chain and presents it before the watcher does.
  assert.match((await w.gate.confirmPayment(m1.paymentId, vtx, ALICE)).error, /was not used/);
  assert.match(text(await w.call({ ...again, _payment_id: m2.paymentId, _payment_tx: vtx, _payment_sender: ALICE })), /was not used/);
  assert.equal(w.ledger.consumedBy(vtx), null);

  await w.gate.observeTransfer(vtx, ALICE);
  assert.equal(w.gate.quote(v.paymentId).status, "paid", "the victim's own transfer pays the victim's quote");
  const r = await w.call({ ...victim, _payment_id: v.paymentId });
  const rc = r.structuredContent.receipt;
  assert.equal(rc.outcome, "succeeded");
  assert.equal(rc.deposit.txHash, vtx);
  assert.equal(rc.refund.to, ALICE);
  assert.equal(victimStart - w.chain.balance(ALICE), BigInt(rc.charged.yocto) + GAS_YOCTO, "the victim pays only for their own run");
  assert.equal(w.gate.quote(m2.paymentId).status, "pending", "Mallory's quote gains nothing");
  assert.deepEqual(w.ledger.presentedPayments(), []);

  // Next try: contest a second victim's payment, then pay a copy of it herself.
  const v2args = { graph: WORKED_GRAPH, inputs: { Idea: "second victim" } };
  const v2 = await quote(w, v2args);
  const v2Start = w.chain.balance(BOB);
  const v2tx = w.chain.transfer(BOB, MERCHANT, BigInt(v2.amountYocto), { blockTimeMs: clock + 2 });
  await w.gate.observeTransfer(v2tx, BOB);
  assert.match(text(await w.call({ ...again, _payment_id: m2.paymentId, _payment_tx: v2tx, _payment_sender: BOB })), /already used for another payment/);
  const copy = w.chain.transfer(MALLORY, MERCHANT, BigInt(v2.amountYocto), { blockTimeMs: clock + 3 });
  await w.gate.observeTransfer(copy, MALLORY);
  const r2 = await w.call({ ...v2args, _payment_id: v2.paymentId });
  assert.equal(r2.structuredContent.receipt.outcome, "succeeded", "the victim still gets the run");
  assert.equal(w.chain.balance(BOB) - v2Start, -GAS_YOCTO, "and every bit of their deposit back: Mallory paid for it");
  assert.equal(r2.structuredContent.receipt.refund.to, MALLORY);
});

test("a second exact transfer the watcher finds while another payment for its quote is being recorded is returned in full, never dropped", async () => {
  // quote-2 / settlement-6: the watcher picked the quote while it was still
  // unpaid, then waited for its lock while the agent's own payment was recorded.
  for (const path of ["mcp", "page"]) {
    let hold = null;
    const w = await world({ rpcFetch: (inner) => async (url, init = {}) => {
      if (hold && String(init.body || "").includes(hold.txHash)) {
        const held = hold;
        hold = null;
        await held.released;
      }
      return inner(url, init);
    } });
    const p = await quote(w);
    const human = w.chain.transfer(ALICE, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() + 1 }); // a wallet app; only the watcher sees it
    const agent = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() + 2 });
    const humanBefore = w.chain.balance(ALICE);
    let release;
    hold = { txHash: agent, released: new Promise((r) => { release = r; }) };
    const presenting = path === "mcp"
      ? w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: agent, _payment_sender: PAYER })
      : w.gate.confirmPayment(p.paymentId, agent, PAYER);
    await delay(20);
    assert.equal(hold, null, "the agent's FINAL lookup is in flight under the quote's lock");
    const watching = w.gate.observeTransfer(human, ALICE);
    await delay(20); // the watcher matched the still-unpaid quote and waits for its lock
    release();
    await Promise.all([presenting, watching]);
    const done = path === "mcp" ? await presenting : await w.call({ ...ARGS, _payment_id: p.paymentId });
    assert.equal(done.structuredContent.receipt.deposit.txHash, agent);
    const id = w.ledger.consumedBy(human);
    assert.match(String(id), /^ns_/, `${path}: the human's transfer is recorded`);
    assert.equal(w.ledger.getQuote(id).outcome, "duplicate_payment");
    assert.equal(w.chain.balance(ALICE) - humanBefore, BigInt(p.amountYocto), `${path}: and refunded in full`);
    const sends = w.chain.sendTxCount;
    await w.gate.observeTransfer(human, ALICE);
    await w.gate.sweep();
    await (await w.restart()).gate.sweep();
    assert.equal(w.chain.sendTxCount, sends, `${path}: once`);
    assert.equal(refundsTo(w.chain, ALICE).length, 1);
  }
});

test("the watcher and the holder racing with two exact transfers: one pays, the other goes back in full", async () => {
  const w = await world();
  const p = await quote(w);
  const aliceStart = w.chain.balance(ALICE), bobStart = w.chain.balance(BOB);
  const atx = w.chain.transfer(ALICE, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() + 1 });
  const btx = w.chain.transfer(BOB, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: Date.now() + 2 });
  const [r] = await Promise.all([
    w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: btx, _payment_sender: BOB }),
    w.gate.observeTransfer(atx, ALICE),
    w.gate.observeTransfer(btx, BOB),
    w.gate.confirmPayment(p.paymentId, btx, BOB),
  ]);
  await w.gate.sweep();
  await w.gate.sweep();
  const rc = r.structuredContent.receipt;
  assert.equal(rc.outcome, "succeeded");
  assert.ok(w.ledger.consumedBy(atx), "Alice's transfer is recorded");
  assert.equal(w.ledger.consumedBy(btx), p.paymentId);
  const lost = (aliceStart - w.chain.balance(ALICE)) + (bobStart - w.chain.balance(BOB));
  assert.equal(lost, BigInt(rc.charged.yocto) + 2n * GAS_YOCTO, "the payers lose exactly the charge (and their own gas)");
});

test("with a paid run window longer than an hour, a waiting paid quote keeps its amount and copies are returned until its deadline", async () => {
  // Regression: the copy watch and the amount reservation ended an hour after expiry.
  let clock = Date.now();
  const w = await world({ now: () => clock, paidRunWindowMs: 24 * 3_600_000, randomInt: () => 900 });
  const p = await quote(w);
  const tx = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: clock + 1 });
  assert.equal((await w.gate.confirmPayment(p.paymentId, tx, PAYER)).status, "paid");
  clock = Date.parse(p.expiresAt) + 2 * 3_600_000;
  assert.ok(w.gate.pendingQuotes().some((q) => q.id === p.paymentId), "the watcher still looks for copies");
  const fresh = await quote(w); // the same price and the same dust
  assert.notEqual(fresh.amountYocto, p.amountYocto, "the waiting quote's amount is not issued again");
  const copy = w.chain.transfer(PAYER, MERCHANT, BigInt(p.amountYocto), { blockTimeMs: clock });
  const before = w.chain.balance(PAYER);
  await w.gate.observeTransfer(copy, PAYER);
  assert.equal(w.ledger.getQuote(w.ledger.consumedBy(copy)).outcome, "duplicate_payment");
  assert.equal(w.chain.balance(PAYER) - before, BigInt(p.amountYocto));
  assert.equal(w.gate.quote(fresh.paymentId).status, "pending");
  const r = await w.call({ ...ARGS, _payment_id: p.paymentId });
  assert.equal(r.structuredContent.receipt.outcome, "succeeded");
  assert.equal(r.structuredContent.receipt.deposit.txHash, tx);
});

test("a presented transfer whose amount belongs to an open quote goes back to its signer once that quote expires unpaid", async () => {
  let clock = Date.now();
  const w = await world({ now: () => clock });
  const mine = await quote(w, { graph: WORKED_GRAPH, inputs: { Idea: "alice idea" } });
  const theirs = await quote(w, { graph: WORKED_GRAPH, inputs: { Idea: "bobby idea" } });
  const tx = w.chain.transfer(ALICE, MERCHANT, BigInt(theirs.amountYocto), { blockTimeMs: clock + 1 });
  await w.call({ graph: WORKED_GRAPH, inputs: { Idea: "alice idea" }, _payment_id: mine.paymentId, _payment_tx: tx, _payment_sender: ALICE });
  const before = w.chain.balance(ALICE);
  clock = Date.parse(theirs.expiresAt) + 1;
  await w.gate.sweep();
  assert.equal(w.ledger.consumedBy(tx), null, "an expired quote's amount stays held while a late payment is retained");
  clock = Date.parse(theirs.expiresAt) + 3_600_001;
  const restarted = await w.restart(); // the same resolution runs at startup
  assert.equal(restarted.ledger.getQuote(restarted.ledger.consumedBy(tx)).outcome, "unmatched_payment");
  assert.equal(w.chain.balance(ALICE) - before, BigInt(theirs.amountYocto));
});

test("payments in another asset or as a batch are returned in the asset received; a look-alike token is recorded and never credited", async () => {
  // critic-4 and the multi-action part of settlement-6.
  const w = await world({ usdcToken: TOKEN });
  const near = await quote(w);
  const usdcArgs = { ...ARGS, _pay_with: "usdc" };
  const usdc = (await w.call(usdcArgs)).structuredContent.payment;

  // A NEAR quote paid in USDC: refunded in USDC, the quote stays payable.
  const ftTx = w.chain.ftTransfer(TOKEN, PAYER, MERCHANT, 12_345n);
  const r1 = await w.call({ ...ARGS, _payment_id: near.paymentId, _payment_tx: ftTx, _payment_sender: PAYER });
  assert.match(text(r1), new RegExp(`Transaction ${ftTx} was not used: it is not the single NEAR transfer`));
  assert.equal(r1.structuredContent.unusedPayment.amountAtomic, "12345");
  assert.equal(r1.structuredContent.unusedPayment.refund.status, "sent");
  assert.equal(w.chain.ftBalance(TOKEN, PAYER), 10_000_000n);
  assert.equal(w.chain.ftBalance(TOKEN, MERCHANT), 0n);
  assert.equal(w.gate.quote(near.paymentId).status, "pending");

  // A USDC quote paid in native NEAR: refunded in NEAR.
  const before = w.chain.balance(PAYER);
  const nearTx = w.chain.transfer(PAYER, MERCHANT, 10n ** 21n);
  const r2 = await w.call({ ...usdcArgs, _payment_id: usdc.paymentId, _payment_tx: nearTx, _payment_sender: PAYER });
  assert.match(text(r2), /was not used/);
  assert.equal(r2.structuredContent.unusedPayment.yocto, (10n ** 21n).toString());
  assert.equal(w.chain.balance(PAYER) - before, -GAS_YOCTO);
  assert.equal(w.gate.quote(usdc.paymentId).status, "pending");

  // A look-alike token with the exact USDC amount: recorded, never credited, not sent back.
  const fake = w.chain.ftTransfer(LOOKALIKE, PAYER, MERCHANT, BigInt(usdc.amountAtomic));
  const sends = w.chain.sendTxCount, runs = mock.runs();
  const r3 = await w.call({ ...usdcArgs, _payment_id: usdc.paymentId, _payment_tx: fake, _payment_sender: PAYER });
  assert.match(text(r3), new RegExp(`sent a token from ${LOOKALIKE}, not the quoted USDC contract.*recorded for the operator`));
  const record = w.ledger.getQuote(w.ledger.consumedBy(fake));
  assert.deepEqual(record.foreignToken, { contract: LOOKALIKE, amount: usdc.amountAtomic });
  assert.equal(record.paidYocto, null, "no USDC or NEAR is owed for it");
  assert.equal(w.chain.sendTxCount, sends);
  assert.equal(mock.runs(), runs);
  assert.equal(w.gate.quote(usdc.paymentId).status, "pending");
  assert.ok(w.events.some(e => e.event === "paid" && e.hash === fake && e.tokenContract === LOOKALIKE), "the money log records it");

  // The quotes can still be paid with the real asset.
  const real = w.chain.ftTransfer(TOKEN, PAYER, MERCHANT, BigInt(usdc.amountAtomic));
  const ok = await w.call({ ...usdcArgs, _payment_id: usdc.paymentId, _payment_tx: real, _payment_sender: PAYER });
  assert.equal(ok.structuredContent.receipt.outcome, "succeeded");

  // A batch of two Transfer actions adding up to the quote: not a payment, returned in full.
  const half = BigInt(near.amountYocto) / 2n;
  const batch = w.chain.transfer(PAYER, MERCHANT, 0n, { actions: [{ Transfer: { deposit: half.toString() } }, { Transfer: { deposit: (BigInt(near.amountYocto) - half).toString() } }] });
  const beforeBatch = w.chain.balance(PAYER);
  const r4 = await w.call({ ...ARGS, _payment_id: near.paymentId, _payment_tx: batch, _payment_sender: PAYER });
  assert.match(text(r4), /was not used/);
  assert.equal(w.chain.balance(PAYER) - beforeBatch, BigInt(near.amountYocto));
  assert.equal(w.gate.quote(near.paymentId).status, "pending");
});

test("the watcher returns a batch of transfers that adds up to an open quote", async () => {
  const w = await world();
  const p = await quote(w);
  const half = BigInt(p.amountYocto) / 2n;
  const batch = w.chain.transfer(PAYER, MERCHANT, 0n, { blockTimeMs: Date.now() + 1,
    actions: [{ Transfer: { deposit: half.toString() } }, { Transfer: { deposit: (BigInt(p.amountYocto) - half).toString() } }] });
  const before = w.chain.balance(PAYER);
  await w.gate.observeTransfer(batch, PAYER);
  assert.equal(w.chain.log.filter(c => c.method === "tx" && c.params.tx_hash === batch).length, 1);
  assert.equal(w.chain.balance(PAYER) - before, BigInt(p.amountYocto));
  assert.equal(w.gate.quote(p.paymentId).status, "pending");
  // A plain top-up is still not a job and not refunded.
  const topup = w.chain.transfer(PAYER, MERCHANT, 10n ** 23n);
  await w.gate.observeTransfer(topup, PAYER);
  assert.equal(w.ledger.consumedBy(topup), null);
});

test("a paid quote whose call never comes is refunded in full after its run deadline, once, and never runs later", async () => {
  // quote-3 / settlement-5
  let clock = Date.now();
  const w = await world({ now: () => clock });
  const p = await quote(w);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT, { blockTimeMs: clock + 1 });
  const view = await w.gate.confirmPayment(p.paymentId, tx, PAYER);
  assert.equal(view.status, "paid");
  const deadline = Date.parse(p.expiresAt) + 30 * 60_000; // one quote lifetime after the quote expires
  assert.equal(view.runBy, new Date(deadline).toISOString());
  assert.match(view.next, /whole deposit is refunded automatically/);
  const before = w.chain.balance(PAYER);

  clock = deadline;
  await w.gate.sweep();
  assert.equal(w.gate.quote(p.paymentId).status, "paid", "still runnable until the deadline");
  clock = deadline + 1;
  await w.gate.sweep();
  const q = w.ledger.getQuote(p.paymentId);
  assert.equal(q.status, "failed");
  assert.equal(q.outcome, "abandoned");
  assert.equal(w.chain.balance(PAYER) - before, DEPOSIT, "the whole deposit");

  const sends = w.chain.sendTxCount, runs = mock.runs();
  await w.gate.sweep();
  const restarted = await w.restart();
  clock += 30 * 86_400_000;
  await restarted.gate.sweep();
  const late = await restarted.call({ ...ARGS, _payment_id: p.paymentId });
  assert.equal(late.isError, true);
  assert.equal(late.structuredContent.receipt.outcome, "abandoned");
  assert.equal(late.structuredContent.receipt.charged.yocto, "0");
  assert.equal(late.structuredContent.receipt.refund.status, "sent");
  assert.match(text(late), /was not started by .* nothing was charged\. The whole deposit is refunded/);
  assert.equal(mock.runs(), runs, "never run at the stale locked rate");
  assert.equal(w.chain.sendTxCount, sends);
  assert.equal(w.ledger.refunds().filter(r => r.paymentId === p.paymentId).length, 1);
});

test("an overdue paid quote is refunded by the bound call itself, and concurrent callers refund it once", async () => {
  let clock = Date.now();
  const w = await world({ now: () => clock, paidRunWindowMs: 5 * 60_000 });
  const p = await quote(w);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT, { blockTimeMs: clock + 1 });
  assert.equal((await w.gate.confirmPayment(p.paymentId, tx, PAYER)).runBy, new Date(Date.parse(p.expiresAt) + 5 * 60_000).toISOString(), "configurable");
  clock = Date.parse(p.expiresAt) + 5 * 60_000 + 1;
  const runs = mock.runs(), sends = w.chain.sendTxCount;
  const [call, , page] = await Promise.all([
    w.call({ ...ARGS, _payment_id: p.paymentId }),
    w.gate.sweep(),
    w.gate.confirmPayment(p.paymentId, tx, PAYER),
    w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER }),
  ]);
  assert.equal(call.structuredContent.receipt.outcome, "abandoned");
  assert.equal(page.status, "failed");
  assert.equal(mock.runs(), runs);
  assert.equal(w.chain.sendTxCount, sends + 1);
});

test("a paid quote past its deadline at startup is refunded by resume, once, even if the server stops between deciding and sending", async () => {
  let clock = Date.now();
  const w = await world({ now: () => clock });
  const p = await quote(w);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT, { blockTimeMs: clock + 1 });
  await w.gate.confirmPayment(p.paymentId, tx, PAYER);
  // A quote paid before this release has no stored deadline: it gets one quote lifetime after expiry.
  const state = JSON.parse(await readFile(w.file, "utf8"));
  delete state.quotes[p.paymentId].runBy;
  await writeFile(w.file, JSON.stringify(state));
  clock = Date.parse(p.expiresAt) + 30 * 60_000 + 1;
  const before = w.chain.balance(PAYER);

  // Stop after the outcome is recorded, before the refund is queued.
  const stopped = await (async () => {
    const n = (await import("../src/near/index.mjs"));
    const ledger = n.openNearLedger({ file: w.file, network: "testnet", merchant: MERCHANT, now: () => clock });
    const gate = createNearGate({ merchantId: MERCHANT, network: "testnet", rpc: w.rpc, ledger, now: () => clock, fetch: mock.fetch,
      rate: createNearRates({ nearUsd: "3.64" }),
      refunder: { refund: async () => { throw new Error("simulated stop before the refund"); }, resume: async () => {} } });
    await assert.rejects(gate.resume(), /simulated stop before the refund/);
    return ledger.getQuote(p.paymentId);
  })();
  assert.equal(stopped.status, "failed");
  assert.equal(stopped.outcome, "abandoned");
  assert.equal(stopped.refundId, null);
  assert.equal(w.chain.balance(PAYER), before, "nothing sent yet");

  const restarted = await w.restart();
  await w.restart();
  assert.equal(w.chain.balance(PAYER) - before, DEPOSIT);
  assert.equal(restarted.ledger.refunds().filter(r => r.paymentId === p.paymentId && r.status === "sent").length, 1);
  assert.equal(refundsTo(w.chain, PAYER).length, 1);
});

test("a server that stops after recording an unused transfer refunds it once after restart", async () => {
  const w = await world();
  const p = await quote(w);
  const tx1 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx1, _payment_sender: PAYER });
  const tx2 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  const refund = w.refunder.refund;
  w.refunder.refund = async () => { throw new Error("simulated stop before the refund"); };
  const r = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx2, _payment_sender: PAYER });
  assert.match(text(r), /is being refunded in full/);
  const id = w.ledger.consumedBy(tx2);
  assert.equal(w.ledger.getQuote(id).refundId, null);
  // The operator's refund-funding view already counts it as owed.
  const owed = nearRefundClaims({ quotes: w.ledger.quotes(), refunds: w.ledger.refunds() }, { merchant: MERCHANT });
  assert.equal(owed.nearYocto, DEPOSIT);
  assert.ok(owed.issues.includes("near-refund-intent-missing"), "and flags that its refund is not queued yet");
  w.refunder.refund = refund;
  const before = w.chain.balance(PAYER), sends = w.chain.sendTxCount;
  const restarted = await w.restart();
  await w.restart();
  await restarted.gate.sweep();
  assert.equal(w.chain.balance(PAYER) - before, DEPOSIT);
  assert.equal(w.chain.sendTxCount, sends + 1);
  const replay = await restarted.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx2, _payment_sender: PAYER });
  assert.equal(replay.structuredContent.unusedPayment.refund.status, "sent");
});

test("an error after the settlement is recorded is finished in this process: result, change and status, once", async () => {
  // settlement-10
  const w = await world();
  const p = await quote(w);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  const refund = w.refunder.refund;
  let failures = 1;
  w.refunder.refund = async (args) => {
    if (args.reason === "change" && failures-- > 0) throw new Error("simulated refund outage");
    return refund(args);
  };
  const payArgs = { ...ARGS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER };
  const first = await w.call(payArgs);
  assert.equal(first.isError, true);
  assert.match(text(first), /charge is recorded\. The refund of the unused deposit is being finalized/);
  assert.equal(first.structuredContent.payment.retryable, true);
  assert.equal(w.ledger.getQuote(p.paymentId).status, "running");
  const runs = mock.runs();
  const second = await w.call(payArgs);
  assert.ok(!second.isError, text(second));
  const rc = second.structuredContent.receipt;
  assert.equal(rc.outcome, "succeeded");
  assert.equal(rc.charged.yocto, CHARGED.toString());
  assert.equal(rc.refund.status, "sent");
  assert.ok(second.content.some(c => /^Image: http/.test(c.text || "")), "the result is delivered");
  assert.equal(mock.runs(), runs, "never run again");
  assert.equal(refundsTo(w.chain, PAYER).length, 1);
  assert.ok(w.events.some(e => e.event === "change" && e.paymentId === p.paymentId));
});

test("the recovery sweep finishes an interrupted settlement without any further call", async () => {
  const w = await world();
  const p = await quote(w);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  const refund = w.refunder.refund;
  w.refunder.refund = async () => { throw new Error("simulated refund outage"); };
  await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: PAYER });
  w.refunder.refund = refund;
  const before = w.chain.balance(PAYER);
  await w.gate.sweep();
  await w.gate.sweep();
  assert.equal(w.gate.quote(p.paymentId).status, "settled");
  assert.equal(w.chain.balance(PAYER) - before, DEPOSIT - CHARGED);
  assert.equal(refundsTo(w.chain, PAYER).length, 1);
  const replay = await w.call({ ...ARGS, _payment_id: p.paymentId });
  assert.equal(replay.structuredContent.receipt.refund.status, "sent");
});

test("resuming with only the payment id before the transfer is seen says so instead of a protocol error", async () => {
  // e2e-8
  const w = await world({ publicBase: "https://near.example" });
  const p = await quote(w);
  const early = await w.call({ ...ARGS, _payment_id: p.paymentId });
  assert.equal(early.isError, true);
  assert.match(text(early), new RegExp(`Payment ${p.paymentId} has not been seen yet; nothing was charged`));
  assert.match(text(early), new RegExp(`https://near\\.example/near/watch/${p.paymentId}`));
  assert.equal(early.structuredContent.payment.status, "pending");
  assert.equal(early.structuredContent.payment.retryable, true);
  assert.equal(early.structuredContent.payment.statusUrl, `https://near.example/near/status/${p.paymentId}`);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT, { blockTimeMs: Date.now() + 1 });
  await w.gate.observeTransfer(tx, PAYER);
  const result = await w.call({ ...ARGS, _payment_id: p.paymentId });
  assert.equal(result.structuredContent.receipt.outcome, "succeeded");
});

test("hostile presentations: the merchant's own refund, a transfer to someone else, and a record id used as a payment id", async () => {
  const w = await world();
  const p = await quote(w);
  const tx1 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  const done = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx1, _payment_sender: PAYER });
  const change = done.structuredContent.receipt.refund.txHash;
  const elsewhere = w.chain.transfer(PAYER, ALICE, DEPOSIT);
  const sends = w.chain.sendTxCount, quotes = w.ledger.quotes().length;
  for (const [tx, sender] of [[change, MERCHANT], [change, PAYER], [elsewhere, PAYER]]) {
    const r = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx, _payment_sender: sender });
    assert.equal(r.structuredContent.receipt.outcome, "succeeded");
    assert.match(text(r), /was not used.*Nothing was consumed/s);
    assert.equal(w.ledger.consumedBy(tx), null);
  }
  assert.equal(w.ledger.quotes().length, quotes, "nothing recorded as owed");
  assert.equal(w.chain.sendTxCount, sends, "nothing sent");

  const tx2 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx2, _payment_sender: PAYER });
  const id = w.ledger.consumedBy(tx2);
  const asPayment = await w.call({ ...ARGS, _payment_id: id });
  assert.match(text(asPayment), /Unknown or expired payment id/);
  assert.match((await w.gate.confirmPayment(id, tx2, PAYER)).error, /Unknown payment id/);
  assert.equal(w.gate.quote(id), null);
});

test("readMerchantDeposit sums only what the merchant provably received, and refuses everything else", async () => {
  const HASH = "11111111111111111111111111111111", BLOCK = "22222222222222222222222222222222";
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
  const ft = (amount, to = MERCHANT) => ({ FunctionCall: { method_name: "ft_transfer", args: b64({ receiver_id: to, amount }), gas: 1, deposit: "1" } });
  const event = (amounts, contract = TOKEN) => ({ outcome: { executor_id: contract, status: { SuccessValue: "" },
    logs: amounts.map(a => "EVENT_JSON:" + JSON.stringify({ standard: "nep141", event: "ft_transfer", data: [{ old_owner_id: PAYER, new_owner_id: MERCHANT, amount: a }] })) } });
  const read = (tx, receipts = []) => readMerchantDeposit({ merchantId: MERCHANT, usdcToken: TOKEN, txHash: HASH, senderId: PAYER, rpc: {
    txStatus: async () => ({ final_execution_status: "FINAL", status: { SuccessValue: "" }, receipts_outcome: receipts,
      transaction: { hash: HASH, ...tx }, transaction_outcome: { block_hash: BLOCK } }),
    block: async () => ({ header: { hash: BLOCK, timestamp_nanosec: "1700000000000000000" } }),
  } });
  // Two USDC transfers in one transaction, proven by the contract's own events.
  const usdc = await read({ signer_id: PAYER, receiver_id: TOKEN, actions: [ft("10"), ft("20")] }, [event(["10", "20"])]);
  assert.deepEqual([usdc.asset, usdc.tokenContract, usdc.amountYocto, usdc.actions, usdc.payer], ["usdc", TOKEN, 30n, 2, PAYER]);
  // The same from another contract is a foreign token, never USDC.
  const other = await read({ signer_id: PAYER, receiver_id: LOOKALIKE, actions: [ft("30")] }, [event(["30"], LOOKALIKE)]);
  assert.equal(other.asset, "token");
  // Native Transfer actions are summed.
  const near = await read({ signer_id: PAYER, receiver_id: MERCHANT, actions: [{ Transfer: { deposit: "5" } }, { Transfer: { deposit: "7" } }] });
  assert.deepEqual([near.asset, near.amountYocto, near.actions], ["near", 12n, 2]);
  for (const [tx, receipts, code] of [
    [{ signer_id: PAYER, receiver_id: TOKEN, actions: [ft("10"), ft("20")] }, [event(["10"])], "TX_FAILED"], // the contract did not move it all
    [{ signer_id: PAYER, receiver_id: TOKEN, actions: [ft("10"), ft("20", ALICE)] }, [event(["10", "20"])], "WRONG_RECEIVER"],
    [{ signer_id: MERCHANT, receiver_id: MERCHANT, actions: [{ Transfer: { deposit: "5" } }] }, [], "NOT_A_SINGLE_TRANSFER"], // the merchant's own
    [{ signer_id: PAYER, receiver_id: MERCHANT, actions: [{ Transfer: { deposit: "5" } }, ft("1")] }, [], "NOT_A_SINGLE_TRANSFER"], // mixed batch
    [{ signer_id: PAYER, receiver_id: ALICE, actions: [{ Transfer: { deposit: "5" } }] }, [], "WRONG_RECEIVER"],
  ]) await assert.rejects(read(tx, receipts), { code });
});

test("returning an unused transfer waits for the refund-funding admission like every other refund", async () => {
  let admit = false;
  const w = await world({ beforeSign: async () => { if (!admit) throw Object.assign(new Error("refund funding short"), { code: "REFUND_FUNDING_UNAVAILABLE" }); } });
  const p = await quote(w);
  const tx1 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  admit = true;
  await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx1, _payment_sender: PAYER });
  admit = false;
  const tx2 = w.chain.transfer(PAYER, MERCHANT, DEPOSIT);
  const sends = w.chain.sendTxCount, before = w.chain.balance(PAYER);
  const r = await w.call({ ...ARGS, _payment_id: p.paymentId, _payment_tx: tx2, _payment_sender: PAYER });
  assert.equal(r.structuredContent.unusedPayment.refund.status, "pending");
  assert.match(text(r), /is being refunded in full to payer\.testnet; the refund retries automatically/);
  assert.equal(w.chain.sendTxCount, sends, "nothing signed while funding is short");
  await w.gate.sweep();
  assert.equal(w.chain.sendTxCount, sends);
  admit = true;
  await w.refunder.resume();
  await w.refunder.resume();
  await w.gate.sweep();
  assert.equal(w.chain.balance(PAYER) - before, DEPOSIT);
  assert.equal(w.chain.sendTxCount, sends + 1);
});

test("the recovery sweep stops at the maintenance barrier and refunds nothing until it lifts", async t => {
  let clock = Date.now();
  const dir = await mkdtemp(join(tmpdir(), "near-lifecycle-maint-")), file = join(dir, "flag.json");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const maintenance = createMaintenanceBarrier({ file, ownerUid: process.getuid() });
  const w = await world({ now: () => clock, maintenance });
  const p = await quote(w);
  const tx = w.chain.transfer(PAYER, MERCHANT, DEPOSIT, { blockTimeMs: clock + 1 });
  await w.gate.confirmPayment(p.paymentId, tx, PAYER);
  clock = Date.parse(p.expiresAt) + 30 * 60_000 + 1;
  await writeFile(file, JSON.stringify({ v: 1, token: "a".repeat(32), operation: "backup", revision: null }), { mode: 0o600 });
  await assert.rejects(w.gate.sweep(), { code: "SERVICE_DRAINING" });
  assert.equal(w.ledger.getQuote(p.paymentId).status, "paid");
  assert.equal(w.ledger.refunds().length, 0);
  await rm(file);
  const before = w.chain.balance(PAYER);
  await w.gate.sweep();
  assert.equal(w.ledger.getQuote(p.paymentId).outcome, "abandoned");
  assert.equal(w.chain.balance(PAYER) - before, DEPOSIT);
  maintenance.close(); await maintenance.waitForIdle();
});
