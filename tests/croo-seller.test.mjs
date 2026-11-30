/**
 * CROO CAP seller core: lifecycle mapping onto the shared pay-layer
 * contract, driven entirely through injected fakes (no chain, no network).
 * Pins: happy-path settle with a three-leg receipt, protocol-native
 * refund legs, replay safety, price locked at Lock across a restart with
 * changed registry prices, the disabled handle, and fail-closed economics.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createCrooSeller } from "../src/ecosystems/croo/seller.mjs";
import { openCrooJournal } from "../src/ecosystems/croo/journal.mjs";
import { CROO_SERVICES } from "../src/ecosystems/croo/services.mjs";

const PROVIDER = "0x1111111111111111111111111111111111111111";
const REQUESTER = "0x2222222222222222222222222222222222222222";
const NOW = 1_700_000_000_000;
const sha256 = v => createHash("sha256").update(v).digest("hex");
const ECONOMICS = { platformFeeBps: 1000, maxDownstreamUsdAtomic: "50000", minMarginUsdAtomic: "10000" };
// At 1000 bps the $0.25 acceptance-gate fee is 25000 atomic, provider 225000.

function paidView(over = {}) {
  return {
    orderId: "order-1", serviceId: "croo-acceptance-gate",
    requester: REQUESTER, provider: PROVIDER, asset: "USDC",
    amountAtomic: "250000", status: "paid",
    input: { brief: "40h battery + warranty", delivery: "38h battery, no warranty" },
    slaExpiresAt: NOW + 1_800_000, deliveryHash: null,
    events: [
      { name: "OrderCreated", args: {}, transactionHash: "0xcreated", blockHash: "0xb1", blockNumber: 1 },
      { name: "OrderPaid", args: { requester: REQUESTER, amount: "250000" }, transactionHash: "0xpaid", blockHash: "0xb2", blockNumber: 2 },
    ],
    provenance: { source: "finalized_rpc" },
    ...over,
  };
}

function makeSeller(journal, state, { services = CROO_SERVICES, economics = ECONOMICS } = {}) {
  const events = { readOrder: async () => JSON.parse(JSON.stringify(state.view)) };
  const workflow = { run: async ({ service, args, idempotencyKey }) => {
    state.runs.push({ service, args, idempotencyKey });
    const deliverable = `DELIVERABLE for ${service}`;
    return { deliverable, resultDigest: sha256(deliverable), costUsd: "0.02" };
  } };
  const deliver = {
    hashDelivery: v => "0x" + sha256(v),
    submit: async ({ orderId, deliveryHash }) => { state.submissions.push({ orderId, deliveryHash }); },
  };
  return createCrooSeller({ enabled: true, journal, events, deliver, workflow,
    services, economics, provider: PROVIDER, now: () => NOW });
}

function harness(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "croo-seller-"));
  const journal = openCrooJournal(join(dir, "journal.json"));
  const state = { view: null, runs: [], submissions: [] };
  const seller = makeSeller(journal, state, opts);
  return { seller, journal, state,
    cleanup: () => { journal.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("lifecycle happy path: lock, run, submit, clear with a three-leg receipt", async () => {
  const { seller, state, cleanup } = harness();
  try {
    state.view = paidView();
    const locked = await seller.handle("order-1");
    assert.equal(locked.state, "submitted");
    assert.equal(locked.lockedPriceAtomic, "250000");
    assert.equal(locked.feeAtomic, "25000");
    assert.equal(locked.providerAtomic, "225000");
    assert.equal(state.runs.length, 1);
    assert.equal(state.runs[0].service, "croo-acceptance-gate");
    assert.equal(state.runs[0].idempotencyKey, "order-1");
    assert.equal(state.submissions.length, 1);

    state.view = paidView({ status: "cleared", deliveryHash: state.submissions[0].deliveryHash,
      events: [...paidView().events, { name: "OrderCleared",
        args: { feeAtomic: "25000", providerAtomic: "225000" },
        transactionHash: "0xcleared", blockHash: "0xb3", blockNumber: 3 }] });
    const cleared = await seller.handle("order-1");
    assert.equal(cleared.state, "cleared");
    assert.equal(cleared.receipt.settlement.transactionHash, "0xcleared");
    const { legs } = cleared.receipt;
    assert.equal(legs.callerPayment.ref, "0xpaid");
    assert.equal(legs.callerPayment.from, REQUESTER.toLowerCase());
    assert.equal(legs.callerPayment.amountAtomic, "250000");
    assert.equal(legs.callerPayment.amountUsd, "0.25");
    assert.equal(legs.modelPayment.derived, true);
    assert.equal(legs.modelPayment.amountUsd, "0.02");
    assert.equal(legs.modelPayment.amountAtomic, "20000");
    assert.equal(legs.refund, null);
    assert.equal(cleared.receipt.schema, "nanoodle.croo.receipt.v1");
  } finally { cleanup(); }
});

test("expired from paid: refund leg in USDC, executed by the protocol", async () => {
  const { seller, state, cleanup } = harness();
  try {
    state.view = paidView();
    await seller.handle("order-1");
    state.view = paidView({ status: "expired",
      events: [...paidView().events, { name: "OrderExpired", args: {},
        transactionHash: "0xexpired", blockHash: "0xb4", blockNumber: 4 }] });
    const refunded = await seller.handle("order-1");
    assert.equal(refunded.state, "refunded");
    assert.equal(refunded.receipt.settlement, null);
    const { legs } = refunded.receipt;
    assert.equal(legs.callerPayment.amountAtomic, "250000");
    assert.deepEqual(legs.refund, { ref: "0xexpired", to: REQUESTER.toLowerCase(),
      amountAtomic: "250000", amountUsd: "0.25", kind: "refund", executedBy: "cap-protocol" });
  } finally { cleanup(); }
});

test("first sight already expired from paid still earns the refund leg", async () => {
  const { seller, state, cleanup } = harness();
  try {
    state.view = paidView({ status: "expired",
      events: [...paidView().events, { name: "OrderExpired", args: {},
        transactionHash: "0xexpired", blockHash: "0xb4", blockNumber: 4 }] });
    const refunded = await seller.handle("order-1");
    assert.equal(refunded.state, "refunded");
    assert.equal(refunded.receipt.legs.refund.amountAtomic, "250000");
    assert.equal(refunded.receipt.legs.refund.executedBy, "cap-protocol");
    assert.equal(state.runs.length, 0);
  } finally { cleanup(); }
});

test("replayed OrderCleared and OrderPaid never double-settle or re-run", async () => {
  const { seller, state, cleanup } = harness();
  try {
    state.view = paidView();
    await seller.handle("order-1");
    const again = await seller.handle("order-1");
    assert.equal(again.state, "submitted");
    state.view = paidView({ status: "cleared", deliveryHash: state.submissions[0].deliveryHash,
      events: [...paidView().events, { name: "OrderCleared",
        args: { feeAtomic: "25000", providerAtomic: "225000" },
        transactionHash: "0xcleared", blockHash: "0xb3", blockNumber: 3 }] });
    const cleared = await seller.handle("order-1");
    for (let i = 0; i < 3; i++) {
      const replay = await seller.handle("order-1");
      assert.equal(replay.state, "cleared");
      assert.deepEqual(replay.receipt, cleared.receipt);
    }
    assert.equal(state.runs.length, 1);
    assert.equal(state.submissions.length, 1);
  } finally { cleanup(); }
});

test("price locked at Lock governs settle after a restart with changed registry prices", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croo-lock-"));
  const path = join(dir, "journal.json");
  const state = { view: paidView(), runs: [], submissions: [] };
  try {
    const journalA = openCrooJournal(path);
    const sellerA = makeSeller(journalA, state);
    const submitted = await sellerA.handle("order-1");
    assert.equal(submitted.state, "submitted");
    journalA.close();

    const repriced = JSON.parse(JSON.stringify(CROO_SERVICES));
    repriced.find(s => s.id === "croo-acceptance-gate").priceAtomic = "300000";
    const journalB = openCrooJournal(path);
    const sellerB = makeSeller(journalB, state, { services: repriced });
    state.view = paidView({ status: "cleared", deliveryHash: state.submissions[0].deliveryHash,
      events: [...paidView().events, { name: "OrderCleared",
        args: { feeAtomic: "25000", providerAtomic: "225000" },
        transactionHash: "0xcleared", blockHash: "0xb3", blockNumber: 3 }] });
    const cleared = await sellerB.handle("order-1");
    assert.equal(cleared.state, "cleared");
    assert.equal(cleared.receipt.legs.callerPayment.amountAtomic, "250000");
    assert.equal(cleared.receipt.settlement.feeAtomic, "25000");
    assert.equal(cleared.receipt.settlement.providerAtomic, "225000");
    journalB.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("disabled handle: default and explicit, frozen, no journal touched", async () => {
  for (const seller of [createCrooSeller(), createCrooSeller({ enabled: false })]) {
    assert.equal(Object.isFrozen(seller), true);
    assert.deepEqual(await seller.handle("order-1"), { status: "disabled" });
  }
});

test("economics fail closed: missing fee and margin breach both throw at construction", async () => {
  const dir = mkdtempSync(join(tmpdir(), "croo-econ-"));
  const journal = openCrooJournal(join(dir, "journal.json"));
  const state = { view: null, runs: [], submissions: [] };
  try {
    assert.throws(() => makeSeller(journal, state,
      { economics: { maxDownstreamUsdAtomic: "50000", minMarginUsdAtomic: "10000" } }),
      /CAP_FEES_REQUIRED/);
    assert.throws(() => makeSeller(journal, state,
      { economics: { platformFeeBps: 1000, maxDownstreamUsdAtomic: "240000", minMarginUsdAtomic: "10000" } }),
      /MARGIN_BELOW_FLOOR/);
  } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
});
