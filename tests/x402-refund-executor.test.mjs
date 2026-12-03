import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDurableX402Boundary } from "../src/integrations/x402-boundary-store.mjs";
import { createX402RefundExecutor, REFUND_EXECUTOR_CONTRACT } from "../src/integrations/x402-refund-executor.mjs";
import { BASE, SOLANA } from "../src/integrations/x402-exact-ingress.mjs";

const hex = c => c.repeat(64);
const BASE_RECEIPT = {
  success: true, network: BASE, transaction: `0x${"ab".repeat(32)}`,
  payer: "0x2222222222222222222222222222222222222222", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  amountAtomic: "10000", payTo: "0x1111111111111111111111111111111111111111",
  facilitatorId: "offline-fixture-only",
};
const SOLANA_RECEIPT = {
  success: true, network: SOLANA, transaction: "1".repeat(64),
  payer: "So1anaPayer1111111111111111111111111111111", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  amountAtomic: "10000", payTo: "So1anaPayTo11111111111111111111111111111111",
  facilitatorId: "offline-fixture-only",
};
const BASE_REFUND_TX = `0x${"ef".repeat(32)}`;
const SOLANA_REFUND_TX = "2".repeat(64);

// Drive a boundary to a dispatched outcome for one funding identity:
// failed outcome => refund state "not_requested" (refundable); completed
// => "not_required" (never refundable). Returns the identity + reservation.
async function setup(t, { receipt = BASE_RECEIPT, outcomeStatus = "failed", senders } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "x402-refund-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = { boundary: join(dir, "boundary.json"), refunds: join(dir, "refunds.json") };
  let time = 1_000_000;
  const sent = [];
  const defaultSenders = {
    [BASE]: async args => { sent.push(args); return { status: "confirmed", transaction: BASE_REFUND_TX }; },
    [SOLANA]: async args => { sent.push(args); return { status: "confirmed", transaction: SOLANA_REFUND_TX }; },
  };
  const makeBoundary = () => createDurableX402Boundary({
    file: files.boundary, now: () => time,
    priceQuote: async () => ({
      downstream: { asset: "XNO", unit: "raw", amountAtomic: "1000" }, ttlSeconds: 60,
      prices: [{ network: receipt.network, amountAtomic: receipt.amountAtomic }],
    }),
    execute: async () => outcomeStatus === "failed"
      ? { status: "failed", refund: { state: "not_requested" } }
      : { status: "completed", refund: { state: "not_required" },
          result: { isError: false, content: [{ type: "text", text: "protected output" }] } },
  });
  const makeExecutor = (b, s = senders ?? defaultSenders) => createX402RefundExecutor({
    file: files.refunds, boundary: b, senders: s, now: () => time,
  });
  const boundary = makeBoundary();
  const id = {
    fundingKey: hex("f"), quoteId: "quote-1", binding: hex("b"),
    authorizationKey: hex("a"), paymentDigest: hex("d"),
  };
  const quote = await boundary.issueQuote({
    request: { requestId: "req-1", customerScope: "cust", resource: { url: "https://offline.invalid/t" } },
    binding: id.binding,
    buildRequirements: async ({ network, amountAtomic, maxTimeoutSeconds }) => ({
      scheme: "exact", network, asset: receipt.asset, payTo: receipt.payTo, amount: amountAtomic, maxTimeoutSeconds, extra: {},
    }),
  });
  id.quoteId = quote.quoteId;
  const reservation = await boundary.reserve({ ...id, now: time, expiresAt: time + 60_000 });
  await boundary.beginSettlement({ ...id, reservationId: reservation.reservationId, now: time, expiresAt: time + 60_000 });
  await boundary.recordSettlement({ ...id, reservationId: reservation.reservationId, state: "settled", receipt });
  await boundary.dispatchSettled({ ...id, reservationId: reservation.reservationId, receipt, request: {} });
  const executor = makeExecutor(boundary);
  assert.equal(executor.contractVersion, REFUND_EXECUTOR_CONTRACT);
  const refundArgs = { fundingKey: id.fundingKey, authorizationKey: id.authorizationKey, reservationId: reservation.reservationId };
  return { boundary, executor, makeBoundary, makeExecutor, id, refundArgs, sent, files, receipt };
}

test("full refund: claim is journaled, sender pays the payer in the settled asset, boundary lands refunded", async t => {
  const s = await setup(t);
  const claim = await s.executor.executeRefund(s.refundArgs);
  assert.equal(claim.state, "confirmed");
  assert.equal(claim.transaction, BASE_REFUND_TX);
  assert.equal(claim.refundedAtomic, "10000"); assert.equal(claim.refundableAtomic, "0");
  // the sender saw exactly the settlement's terms, reversed
  assert.equal(s.sent.length, 1);
  assert.deepEqual(s.sent[0], {
    network: BASE, asset: s.receipt.asset, from: s.receipt.payTo, to: s.receipt.payer,
    amountAtomic: "10000", refundId: claim.claimId, idempotencyKey: claim.claimId,
  });
  const outcome = await s.boundary.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.deepEqual(outcome.refund, { state: "refunded", refundId: claim.claimId });
  // a second refund is refused and never reaches the sender
  await assert.rejects(s.executor.executeRefund(s.refundArgs), /REFUND_ALREADY_REFUNDED/);
  assert.equal(s.sent.length, 1);
  // the journal survives a restart and still refuses
  const restarted = s.makeExecutor(s.makeBoundary());
  await assert.rejects(restarted.executeRefund(s.refundArgs), /REFUND_ALREADY_REFUNDED/);
  const refunds = await restarted.lookupRefunds({ fundingKey: s.id.fundingKey });
  assert.equal(refunds.refundedAtomic, "10000"); assert.equal(refunds.openClaim, null);
});

test("partial refunds sum against the settlement and only the final one publishes refunded", async t => {
  const s = await setup(t);
  const first = await s.executor.executeRefund({ ...s.refundArgs, amountAtomic: "4000" });
  assert.equal(first.state, "confirmed"); assert.equal(first.refundableAtomic, "6000");
  let outcome = await s.boundary.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.equal(outcome.refund.state, "pending"); // still owed in part
  const second = await s.executor.executeRefund({ ...s.refundArgs, amountAtomic: "6000" });
  assert.equal(second.state, "confirmed"); assert.equal(second.refundableAtomic, "0");
  outcome = await s.boundary.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.deepEqual(outcome.refund, { state: "refunded", refundId: second.claimId });
  assert.deepEqual(s.sent.map(x => x.amountAtomic), ["4000", "6000"]);
});

test("over-refund and malformed amounts are rejected before any claim or send", async t => {
  const s = await setup(t);
  await assert.rejects(s.executor.executeRefund({ ...s.refundArgs, amountAtomic: "10001" }), /REFUND_AMOUNT_EXCEEDS_SETTLEMENT/);
  await assert.rejects(s.executor.executeRefund({ ...s.refundArgs, amountAtomic: "0" }), /REFUND_AMOUNT_INVALID/);
  await assert.rejects(s.executor.executeRefund({ ...s.refundArgs, amountAtomic: "1.5" }), /REFUND_AMOUNT_INVALID/);
  await s.executor.executeRefund({ ...s.refundArgs, amountAtomic: "6000" });
  await assert.rejects(s.executor.executeRefund({ ...s.refundArgs, amountAtomic: "4001" }), /REFUND_AMOUNT_EXCEEDS_SETTLEMENT/);
  assert.equal(s.sent.length, 1);
  const refunds = await s.executor.lookupRefunds({ fundingKey: s.id.fundingKey });
  assert.equal(refunds.claims.length, 1); // rejected attempts journal nothing
});

test("a decision naming the wrong network, asset or recipient is rejected against the settlement record", async t => {
  const s = await setup(t);
  await assert.rejects(s.executor.executeRefund({ ...s.refundArgs, network: SOLANA }), /REFUND_NETWORK_MISMATCH/);
  await assert.rejects(s.executor.executeRefund({ ...s.refundArgs, asset: "0x0000000000000000000000000000000000000000" }), /REFUND_ASSET_MISMATCH/);
  await assert.rejects(s.executor.executeRefund({ ...s.refundArgs, to: "0x3333333333333333333333333333333333333333" }), /REFUND_RECIPIENT_MISMATCH/);
  assert.equal(s.sent.length, 0);
  assert.equal(await s.executor.lookupRefunds({ fundingKey: s.id.fundingKey }), null);
  // naming the correct terms explicitly (any case for an EVM address) is fine
  const claim = await s.executor.executeRefund({ ...s.refundArgs, network: BASE, asset: s.receipt.asset, to: s.receipt.payer.toUpperCase().replace("0X", "0x") });
  assert.equal(claim.state, "confirmed");
});

test("crash between claim and broadcast: the journaled claim blocks re-execution until reconciled not_sent", async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const s = await setup(t, { senders: {
    [BASE]: async () => { calls++; await gate; return { status: "confirmed", transaction: BASE_REFUND_TX }; },
  } });
  const floating = s.executor.executeRefund(s.refundArgs); // never awaited: the "process" dies mid-send
  floating.catch(() => {});
  while (calls === 0) await new Promise(resolve => setImmediate(resolve));
  // restart: fresh boundary + executor instances over the same files
  const restarted = s.makeExecutor(s.makeBoundary());
  await assert.rejects(restarted.executeRefund(s.refundArgs), /REFUND_INFLIGHT/);
  const refunds = await restarted.lookupRefunds({ fundingKey: s.id.fundingKey });
  assert.equal(refunds.openClaim, refunds.claims[0].claimId);
  assert.equal(refunds.claims[0].state, "claimed");
  // operator proves from chain evidence nothing was sent: claim aborts, a fresh claim may run
  const aborted = await restarted.reconcileRefund({ claimId: refunds.openClaim, resolution: { kind: "not_sent" } });
  assert.equal(aborted.state, "aborted");
  release(); // let the orphaned attempt settle; its result must not rewrite history
  await floating.catch(() => {});
  const claim = await restarted.executeRefund(s.refundArgs);
  assert.equal(claim.state, "confirmed");
  const after = await restarted.lookupRefunds({ fundingKey: s.id.fundingKey });
  assert.equal(after.refundedAtomic, "10000");
  assert.equal(after.claims.filter(c => c.state === "confirmed").length, 1);
});

test("ambiguous sender outcome lands uncertain, is never auto-retried, and reconciles from chain evidence", async t => {
  let calls = 0;
  const s = await setup(t, { senders: {
    [BASE]: async () => { calls++; throw new Error("connection dropped mid-broadcast"); },
  } });
  const claim = await s.executor.executeRefund(s.refundArgs);
  assert.equal(claim.state, "uncertain");
  let outcome = await s.boundary.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.equal(outcome.refund.state, "uncertain");
  await assert.rejects(s.executor.executeRefund(s.refundArgs), /REFUND_RECONCILIATION_REQUIRED/);
  const boundary2 = s.makeBoundary();
  const restarted = s.makeExecutor(boundary2);
  await assert.rejects(restarted.executeRefund(s.refundArgs), /REFUND_RECONCILIATION_REQUIRED/);
  assert.equal(calls, 1); // never re-sent
  await assert.rejects(restarted.reconcileRefund({ claimId: claim.claimId, resolution: { kind: "confirmed", transaction: "not-a-tx" } }),
    /REFUND_RECONCILE_INVALID/);
  const resolved = await restarted.reconcileRefund({ claimId: claim.claimId, resolution: { kind: "confirmed", transaction: BASE_REFUND_TX } });
  assert.equal(resolved.state, "confirmed"); assert.equal(resolved.transaction, BASE_REFUND_TX);
  outcome = await boundary2.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.deepEqual(outcome.refund, { state: "refunded", refundId: claim.claimId });
  await assert.rejects(restarted.reconcileRefund({ claimId: claim.claimId, resolution: { kind: "not_sent" } }),
    /REFUND_NOT_RECONCILABLE/);
});

test("a sender that provably never sent aborts the claim and the refund may be re-decided", async t => {
  let mode = "insufficient";
  const s = await setup(t, { senders: {
    [BASE]: async () => {
      if (mode === "insufficient") { const e = new Error("payTo wallet underfunded"); e.code = "REFUND_NOT_SENT"; throw e; }
      if (mode === "rejected") return { status: "rejected" };
      return { status: "confirmed", transaction: BASE_REFUND_TX };
    },
  } });
  const aborted = await s.executor.executeRefund(s.refundArgs);
  assert.equal(aborted.state, "aborted");
  let outcome = await s.boundary.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.equal(outcome.refund.state, "pending"); // decision stands, nothing published beyond it
  mode = "rejected";
  const aborted2 = await s.executor.executeRefund(s.refundArgs);
  assert.equal(aborted2.state, "aborted");
  mode = "ok";
  const claim = await s.executor.executeRefund(s.refundArgs);
  assert.equal(claim.state, "confirmed");
  outcome = await s.boundary.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.equal(outcome.refund.state, "refunded");
});

test("solana settlements refund over the SVM sender with base58 transaction ids", async t => {
  const s = await setup(t, { receipt: SOLANA_RECEIPT });
  const claim = await s.executor.executeRefund(s.refundArgs);
  assert.equal(claim.state, "confirmed");
  assert.equal(claim.network, SOLANA); assert.equal(claim.transaction, SOLANA_REFUND_TX);
  assert.equal(s.sent[0].network, SOLANA); assert.equal(s.sent[0].to, SOLANA_RECEIPT.payer);
  const outcome = await s.boundary.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.equal(outcome.refund.state, "refunded");
});

test("without a composed sender for the settlement network, refunds stay state-only and nothing is claimed", async t => {
  const s = await setup(t, { senders: {} });
  await assert.rejects(s.executor.executeRefund(s.refundArgs), /REFUND_SENDER_UNAVAILABLE/);
  assert.equal(await s.executor.lookupRefunds({ fundingKey: s.id.fundingKey }), null);
  const outcome = await s.boundary.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.equal(outcome.refund.state, "not_requested"); // boundary untouched
});

test("completed runs are not refundable and identity drift is rejected", async t => {
  const s = await setup(t, { outcomeStatus: "completed" });
  await assert.rejects(s.executor.executeRefund(s.refundArgs), /REFUND_NOT_REQUIRED/);
  const f = await setup(t);
  await assert.rejects(f.executor.executeRefund({ ...f.refundArgs, reservationId: "reservation-999" }), /REFUND_IDENTITY_MISMATCH/);
  await assert.rejects(f.executor.executeRefund({ ...f.refundArgs, fundingKey: hex("9") }), /REFUND_IDENTITY_MISMATCH/);
  assert.equal(f.sent.length, 0);
});

test("a malformed sender confirmation is ambiguous, never accepted as proof of payment", async t => {
  const s = await setup(t, { senders: {
    [BASE]: async () => ({ status: "confirmed", transaction: "0xshort" }),
  } });
  const claim = await s.executor.executeRefund(s.refundArgs);
  assert.equal(claim.state, "uncertain"); assert.equal(claim.transaction, null);
  const outcome = await s.boundary.lookupOutcome({ fundingKey: s.id.fundingKey });
  assert.equal(outcome.refund.state, "uncertain");
});

test("corrupt refund journal state fails closed at load", async t => {
  const s = await setup(t);
  await s.executor.executeRefund({ ...s.refundArgs, amountAtomic: "1" });
  await writeFile(s.files.refunds, "{not json");
  assert.throws(() => s.makeExecutor(s.boundary), /REFUND_STATE_CORRUPT/);
  await writeFile(s.files.refunds, JSON.stringify({ version: 99, serial: 0, claimsById: {}, claimIdsByFunding: {} }));
  assert.throws(() => s.makeExecutor(s.boundary), /REFUND_STATE_CORRUPT/);
});
