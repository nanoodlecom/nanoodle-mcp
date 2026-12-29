// The sale core (src/sale/workflow-sale.mjs) against a fake rail: the order of
// its writes and sends, one refund per sale, the port contract, and the whole
// recover() decision table for each caller. The NEAR rail's own bytes are
// pinned by tests/near-sale-golden.test.mjs; this file pins what every rail
// gets from the core whatever its record looks like.
//
// The fake rail stores its record in the sale's own names, so read() is the
// identity and every step of the core shows up in one ordered log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorkflowSale, recover, pastRunDeadline, RUN_NOODLE, TERMS } from "../src/sale/workflow-sale.mjs";
import { legacyBaseAtomic, legacyCapAtomic, settleLegacy, exactQuoteMoney, capNanoOf } from "../src/sale/terms.mjs";
import { runFailedWords, runningWords, RUN_FAILED, INTERRUPTED, abandonedWords, CHECK_REFUSED } from "../src/sale/words.mjs";
import { hashArgs } from "../src/gate.mjs";
import { WORKED_GRAPH, WORKED_CATALOGS } from "./fixtures/near-fake-chain.mjs";

const T = Date.UTC(2026, 11, 14, 12);
const PAIR = { usdNano: "3640000000", atomic: (10n ** 24n).toString() }; // 1 NEAR = $3.64
const GRID = 10n ** 18n;
const ARGS = { graph: WORKED_GRAPH, inputs: { Idea: "a lighthouse at dawn" } };
const OK_RESULT = { content: [{ type: "text", text: "a lighthouse" }], costUsd: 0.00941, costExact: true };

function sale() {
  return createWorkflowSale({ catalogsFor: async () => WORKED_CATALOGS, now: () => T });
}

/** A registry stand-in: run_noodle prepares the caller's graph against the worked catalogs. */
function registry(log, { callTool = async () => OK_RESULT } = {}) {
  return {
    async prepareRunNoodle(args, { read }) { return { workflowGraph: read.graph, catalogs: WORKED_CATALOGS }; },
    async prepareCall() {},
    async callTool(call, ctx) {
      log.push(["callTool"]);
      return callTool(call, ctx);
    },
  };
}

/** A paid record as a rail would store it after quoting `call` and verifying its payment. */
async function paidRecord(s, call, extra = {}) {
  const prepared = await s.prepare(call);
  const v = s.recordValues(prepared, call);
  const base = legacyBaseAtomic({ depositUsd: prepared.pricing.depositUsd, pair: PAIR, grid: GRID });
  return {
    id: "fq_1", status: "paid", terms: v.terms, paidAtomic: (base + 7n * GRID).toString(), baseAtomic: base.toString(),
    depositUsd: v.depositUsd, estimatedCostUsd: v.estimatedCostUsd, pair: PAIR, xnoUsd: "0.95", grid: GRID, minRefundAtomic: null,
    author: v.author ?? null, bound: true, boundGraphHash: v.boundGraphHash, catalogDefaults: v.catalogDefaults,
    savedWorkflowKey: v.savedWorkflowKey, settlement: null, finishedAt: null, outcome: null, refundId: null,
    runBy: T + 60_000, expiresAt: T - 1, ...extra,
  };
}

/**
 * A rail whose record is already in the sale's names. Every port call lands
 * in `log`, in order. `persistReturns` lets a test break the port contract.
 */
function fakePort(record, log, { persistReturns = null, ready = null, fund = null, sendFails = 0, storeFails = false } = {}) {
  const store = { rec: structuredClone(record) };
  let failsLeft = sendFails, refunds = 0;
  const port = {
    store,
    read: (r) => r,
    persist(patch) {
      log.push(["persist", patch]);
      store.rec = { ...store.rec, ...structuredClone(patch) };
      return persistReturns ? persistReturns(store.rec) : structuredClone(store.rec);
    },
    ready: ready ? async () => { log.push(["ready"]); return ready(); } : null,
    retryable: (e) => { log.push(["retryable", e?.code ?? null]); return { retryable: true }; },
    fund,
    storeText(parts) {
      log.push(["storeText", parts.length]);
      if (storeFails) throw new Error("disk full");
      return { sha256: "00", expiresAt: T + 1 };
    },
    async send({ reason, amountAtomic }) {
      log.push(["send", reason, amountAtomic.toString()]);
      if (failsLeft > 0) { failsLeft--; throw Object.assign(new Error("rpc down"), { code: "RPC_UNAVAILABLE" }); }
      refunds++;
      return { refundId: `rf_${refunds}`, status: "sent", txHash: "tx" };
    },
    refundFields: (rf) => ({ refundId: rf.refundId, ...(rf.status === "none" && { refundWaived: true }) }),
    settlementFields: (st, { resultRef }) => ({
      ...(resultRef && { resultRef }),
      settlement: { refundAtomic: st.refundAtomic.toString(), chargedAtomic: st.chargedAtomic.toString(), foldedAtomic: st.foldedAtomic.toString() },
    }),
    progress: {
      workflow(state) { log.push(["workflow", state.finishedAt ?? null]); store.workflow = state; },
      finished: () => (store.workflow?.finishedAt ? { workflow: store.workflow } : {}),
      clear() { log.push(["clear"]); },
    },
    remember(body) { log.push(["remember", body.details ? "details" : "body"]); },
    payout(r) { log.push(["payout", r.status]); },
    pending(r, e) { log.push(["pending", e?.code ?? null]); return { pending: true }; },
    settled(r, rf, body) { log.push(["settled", rf.refundId, body ? "body" : "replay"]); return { settled: r.status }; },
    answer(r) { log.push(["answer", r.status]); return { answer: r.status, error: r.error }; },
    note(text) { log.push(["note", text]); },
  };
  return port;
}

/** A paid exact-1 record, in the sale's names, for `call` (the worked graph: E is its two priced lines). */
async function exactRecord(s, call, extra = {}) {
  const prepared = await s.prepare(call, { terms: TERMS.EXACT });
  const v = s.recordValues(prepared, call);
  const money = exactQuoteMoney({ estimateNano: v.estimateNano, fixedNano: v.fixedNano, pair: PAIR, grid: GRID });
  return {
    id: "fq_x", status: "paid", terms: TERMS.EXACT, paidAtomic: (money.baseAtomic + 137n * GRID).toString(), baseAtomic: money.capAtomic.toString(),
    capNano: capNanoOf(v.estimateNano), estimateNano: v.estimateNano, capAtomic: money.capAtomic, lines: prepared.lines,
    depositUsd: v.depositUsd, estimatedCostUsd: v.estimatedCostUsd, pair: PAIR, xnoUsd: "0.95", grid: GRID, minRefundAtomic: null,
    author: null, bound: true, boundGraphHash: v.boundGraphHash, catalogDefaults: v.catalogDefaults,
    savedWorkflowKey: null, settlement: null, finishedAt: null, outcome: null, refundId: null,
    runBy: T + 60_000, expiresAt: T - 1, ...extra,
  };
}

const at = (log, pred) => log.findIndex(pred);
const sends = (log) => log.filter((e) => e[0] === "send");
const persistOf = (key, value) => (e) => e[0] === "persist" && (value === undefined ? Object.hasOwn(e[1], key) : e[1][key] === value);

test("running is durable before any model call", async () => {
  const s = sale(), log = [];
  const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
  const rec = await paidRecord(s, call);
  const port = fakePort(rec, log);
  let statusAtCall = null;
  call.registry = registry(log, { callTool: async () => { statusAtCall = port.store.rec.status; return OK_RESULT; } });
  const announced = [];
  await s.run(rec, call, port, { announce: (t) => announced.push(t) });
  assert.equal(statusAtCall, "running");
  assert.ok(at(log, persistOf("status", "running")) < at(log, (e) => e[0] === "callTool"));
  assert.deepEqual(announced, [runningWords(RUN_NOODLE)]);
});

test("the settlement is durable before the payout and the change are sent", async () => {
  const s = sale(), log = [];
  const call = { registry: registry(log, { callTool: async () => ({ ...OK_RESULT, textOutput: true }) }), name: RUN_NOODLE, args: ARGS };
  const rec = await paidRecord(s, call);
  const port = fakePort(rec, log);
  const out = await s.run(rec, call, port, null);
  assert.deepEqual(out, { settled: "settled" });
  const order = [
    at(log, (e) => e[0] === "callTool"), at(log, (e) => e[0] === "storeText"), at(log, persistOf("settlement")),
    at(log, (e) => e[0] === "payout"), at(log, (e) => e[0] === "send"), at(log, persistOf("status", "settled")),
    at(log, (e) => e[0] === "settled"),
  ];
  assert.ok(order.every((i) => i >= 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  // The settlement's change is what goes back, after the payout intent.
  assert.deepEqual(sends(log), [["send", "change", port.store.rec.settlement.refundAtomic]]);
  assert.equal(port.store.rec.outcome, "succeeded");
  assert.equal(port.store.rec.refundId, "rf_1");
});

test("a failed run is durable as failed before its refund is sent, and the refund is what was paid", async () => {
  const s = sale(), log = [];
  const call = { registry: registry(log, { callTool: async () => { throw new Error("provider 400"); } }), name: RUN_NOODLE, args: ARGS };
  const rec = await paidRecord(s, call);
  const port = fakePort(rec, log);
  const out = await s.run(rec, call, port, null);
  assert.equal(out.answer, "failed");
  assert.equal(out.error, RUN_FAILED.incomplete);
  const failed = at(log, persistOf("status", "failed")), sent = at(log, (e) => e[0] === "send"), ref = at(log, persistOf("refundId"));
  assert.ok(failed >= 0 && failed < sent && sent < ref, JSON.stringify([failed, sent, ref]));
  assert.deepEqual(sends(log), [["send", "run_failed", rec.paidAtomic]]);
  assert.equal(port.store.rec.outcome, "run_failed");
  assert.equal(port.store.rec.notStarted, undefined);
});

test("one send per sale, whatever ends it", async () => {
  const cases = [
    ["settled", {}, {}, ["change"]],
    ["run failed", { callTool: async () => { throw new Error("boom"); } }, {}, ["run_failed"]],
    ["graph changed since the quote", {}, { boundGraphHash: "f".repeat(64) }, ["run_failed"]],
    ["saved workflow changed", {}, { savedWorkflowKey: "old-key" }, ["run_failed"]],
    ["result could not be saved", { callTool: async () => ({ ...OK_RESULT, textOutput: true }) }, {}, ["run_failed"], { storeFails: true }],
    ["cannot return money right now", {}, {}, [], { ready: () => { throw new Error("no gas"); } }],
  ];
  for (const [label, reg, extra, want, portOpts = {}] of cases) {
    const s = sale(), log = [];
    const call = { registry: registry(log, reg), name: RUN_NOODLE, args: ARGS };
    const rec = await paidRecord(s, call, extra);
    const port = fakePort(rec, log, portOpts);
    await s.run(rec, call, port, null);
    assert.deepEqual(sends(log).map((e) => e[1]), want, label);
    if (!want.length) {
      // Readiness failed: no write at all, the record stays paid and nothing ran.
      assert.equal(port.store.rec.status, "paid", label);
      assert.equal(log.filter((e) => e[0] === "persist" || e[0] === "callTool").length, 0, label);
      assert.ok(log.some((e) => e[0] === "retryable"), label);
    }
  }
});

test("a change send that fails leaves the settlement recorded; finishing it again asks for the same refund once more", async () => {
  const s = sale(), log = [];
  const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
  const rec = await paidRecord(s, call);
  const port = fakePort(rec, log, { sendFails: 1 });
  assert.deepEqual(await s.run(rec, call, port, null), { pending: true });
  assert.equal(port.store.rec.status, "running");
  for (const caller of ["pay", "sweep", "resume"]) assert.equal(recover(port.store.rec, { caller, now: T }).kind, "finish", caller);
  assert.deepEqual(await s.finish(port.store.rec, port), { settled: "settled" });
  const all = sends(log);
  assert.equal(all.length, 2);
  assert.deepEqual(all[0], all[1]);
  // Settled: nothing more to send for any caller.
  assert.deepEqual(["pay", "sweep", "resume"].map((caller) => recover(port.store.rec, { caller, now: T }).kind), ["none", "none", "payout"]);
});

test("persist must return the updated record", async () => {
  // A port that hands back the record as it was before the write would make
  // the failure words and the refund depend on a stale status: refused loudly
  // instead, before any model call or send.
  const rows = [["the record before the write", (rec) => () => structuredClone(rec)], ["undefined", () => () => undefined], ["null", () => () => null]];
  for (const [label, returns] of rows) {
    const s = sale(), log = [];
    const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
    const rec = await paidRecord(s, call);
    const port = fakePort(rec, log, { persistReturns: returns(rec) });
    await assert.rejects(s.run(rec, call, port, null), /port\.persist must return the updated record/, label);
    assert.equal(sends(log).length, 0, label);
    assert.equal(log.filter((e) => e[0] === "callTool").length, 0, label);
  }
});

test("persist must return the updated record on every write, not only those that set a status", async () => {
  // A port that hands back the record from before one write without a status
  // (the refund reference, the settlement, the funding checkpoint) would have
  // the sale answer or settle from a record without what it just wrote.
  const stale = (key) => () => {
    let before = null;
    return (current) => {
      if (before && JSON.stringify(current[key]) !== JSON.stringify(before[key])) return structuredClone(before);
      before = structuredClone(current);
      return structuredClone(current);
    };
  };
  const cases = [
    ["the refund reference after a failure", "refundId", { callTool: async () => { throw new Error("provider down"); } }],
    ["the settlement", "settlement", {}],
    ["the funding checkpoint", "fundingOutcomeReady", { fund: { checkEstimate: false, budget: () => ({ id: "b", maxUsd: "0", maxRaw: 0n, overheadRaw: 1n }), run: async (b, fn) => fn() } }],
  ];
  for (const [label, key, { callTool, fund }] of cases) {
    const s = sale(), log = [];
    const call = { registry: registry(log, callTool ? { callTool } : {}), name: RUN_NOODLE, args: ARGS };
    const rec = await paidRecord(s, call);
    const port = fakePort(rec, log, { persistReturns: stale(key)(rec), fund });
    await assert.rejects(s.run(rec, call, port, null), /port\.persist must return the updated record/, label);
    // Nothing is sent from a stale record after the write it lost.
    if (key === "settlement") assert.equal(sends(log).length, 0, label);
  }
  // A promise is not a record, even one that would resolve to the right one.
  const s = sale(), log = [];
  const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
  const rec = await paidRecord(s, call);
  const port = fakePort(rec, log, { persistReturns: (current) => Object.assign(Promise.resolve(current), structuredClone(current)) });
  await assert.rejects(s.run(rec, call, port, null), /port\.persist must return the updated record/);
  assert.equal(log.filter((e) => e[0] === "callTool").length, 0);
});

test("no comment points at near-gate pay() for logic that lives in the sale core", async () => {
  // run(), the price-rise budget and the notStarted marking moved to src/sale/workflow-sale.mjs (stage S1).
  const { readFile } = await import("node:fs/promises");
  for (const file of ["src/funding-liabilities.mjs", "src/near-gate.mjs", "src/provider-costs.mjs", "src/sale/workflow-sale.mjs"]) {
    const src = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /near-gate pay\(\)|\(see pay\(\)\)|quoteRecord|billed at its estimate \(src\/near-gate\.mjs\)/, file);
  }
  // The terms' own comment says who writes exact-1 (stage S3: the test option) and that this binary settles it.
  const terms = await readFile(new URL("../src/sale/terms.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(terms, /nothing writes the field yet|settles nothing on it|reserved for the stage that adds it/);
  assert.match(terms, /createNearGate\(\{ saleTerms: "exact-1" \}\)/);
});

test("the failure words follow the record persist returned: a funding refusal before the run versus after it started", async () => {
  const insufficient = () => Object.assign(new Error("wallet short"), { code: "FUNDING_INSUFFICIENT" });
  const budget = { id: "b", maxUsd: "1", maxRaw: 5n };
  const fundBefore = { checkEstimate: true, budget: () => budget, run: async () => { throw insufficient(); } };
  const fundAfter = { checkEstimate: true, budget: () => budget, run: async (b, fn) => { await fn(); throw insufficient(); } };
  const creatorOnly = { checkEstimate: false, budget: () => ({ ...budget, maxRaw: 0n }), run: async () => { throw insufficient(); } };
  for (const [fund, words, notStarted] of [[fundBefore, RUN_FAILED.unfunded, true], [fundAfter, RUN_FAILED.incomplete, undefined],
    [creatorOnly, RUN_FAILED.creatorUnfunded, true]]) {
    const s = sale(), log = [];
    const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
    const rec = await paidRecord(s, call);
    const port = fakePort(rec, log, { fund });
    const out = await s.run(rec, call, port, null);
    assert.equal(out.error, words);
    assert.equal(port.store.rec.notStarted, notStarted);
    assert.deepEqual(sends(log).map((e) => e[1]), ["run_failed"]);
  }
});

test("a wallet-funded run checkpoints its funding outcome before the funding scope ends", async () => {
  const s = sale(), log = [];
  const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
  const rec = await paidRecord(s, call);
  const fund = { checkEstimate: true, budget: () => ({ id: "b", maxUsd: "1", maxRaw: 5n }),
    run: async (b, fn) => { const r = await fn(); log.push(["fund-released"]); return r; } };
  const port = fakePort(rec, log, { fund });
  await s.run(rec, call, port, null);
  const ready = at(log, persistOf("fundingOutcomeReady", true)), released = at(log, (e) => e[0] === "fund-released");
  assert.ok(at(log, (e) => e[0] === "callTool") < ready && ready < released, JSON.stringify([ready, released]));
});

test("abandon, interrupt, owed refund and expiry: what is written and sent, in order", async () => {
  const s = sale();
  const base = { id: "fq_2", status: "paid", paidAtomic: "5000", runBy: T - 1, expiresAt: T - 10, settlement: null };

  let log = [], port = fakePort(base, log);
  await s.abandon(base, port);
  assert.deepEqual(log.map((e) => e[0]), ["persist", "note", "send", "persist"]);
  assert.equal(port.store.rec.error, abandonedWords(new Date(T - 1).toISOString()));
  assert.deepEqual(sends(log), [["send", "abandoned", "5000"]]);

  const running = { ...base, status: "running" };
  log = []; port = fakePort(running, log);
  await s.interrupt(running, port, { at: T - 5 });
  assert.deepEqual(log.map((e) => e[0]), ["persist", "send", "persist", "note"]);
  assert.equal(port.store.rec.error, INTERRUPTED);
  assert.equal(port.store.rec.finishedAt, T - 5);
  assert.deepEqual(sends(log), [["send", "interrupted", "5000"]]);

  const owed = { ...base, status: "rejected", outcome: "late_payment" };
  log = []; port = fakePort(owed, log);
  await s.oweRefund(owed, port, recover(owed, { caller: "sweep", now: T }).reason);
  assert.deepEqual(log.map((e) => e[0]), ["send", "persist"]);
  assert.deepEqual(sends(log), [["send", "late_payment", "5000"]]);

  const pending = { ...base, status: "pending", paidAtomic: null };
  log = []; port = fakePort(pending, log);
  s.expire(pending, port);
  assert.deepEqual(log, [["persist", { status: "expired" }]]);
});

test("recover(): the whole decision table for resume, sweep and pay", () => {
  const paid = { status: "paid", paidAtomic: "5000", runBy: T, expiresAt: T - 100 };
  const done = { status: "failed", paidAtomic: "5000", refundId: null };
  // [state, record, resume, sweep, pay]; a reason is shown as kind:reason.
  const rows = [
    ["running with a settlement", { status: "running", settlement: { refundAtomic: "1" } }, "finish", "finish", "finish"],
    ["running, no settlement", { status: "running", settlement: null }, "interrupted:interrupted", "none", "busy"],
    ["failed run, refund not recorded", { ...done, outcome: "run_failed" }, "owe_refund:run_failed", "owe_refund:run_failed", "none"],
    ["abandoned, refund not recorded", { ...done, outcome: "abandoned" }, "owe_refund:abandoned", "owe_refund:abandoned", "none"],
    ["interrupted, refund not recorded", { ...done, outcome: "interrupted" }, "owe_refund:interrupted", "owe_refund:interrupted", "none"],
    ["wrong amount", { ...done, status: "rejected", outcome: "wrong_amount" }, "owe_refund:wrong_amount", "owe_refund:wrong_amount", "none"],
    ["late payment", { ...done, status: "rejected", outcome: "late_payment" }, "owe_refund:late_payment", "owe_refund:late_payment", "none"],
    ["duplicate payment", { ...done, status: "rejected", outcome: "duplicate_payment" }, "owe_refund:duplicate_payment", "owe_refund:duplicate_payment", "none"],
    ["unmatched payment", { ...done, status: "rejected", outcome: "unmatched_payment" }, "owe_refund:unmatched_payment", "owe_refund:unmatched_payment", "none"],
    ["an outcome without its own reason", { ...done, outcome: "something_else" }, "owe_refund:run_failed", "owe_refund:run_failed", "none"],
    ["failed, refund recorded", { ...done, outcome: "run_failed", refundId: "rf_1" }, "none", "none", "none"],
    ["failed, refund waived", { ...done, outcome: "run_failed", refundWaived: true }, "none", "none", "none"],
    ["failed, never paid", { ...done, outcome: "run_failed", paidAtomic: null }, "none", "none", "none"],
    ["rejected, never paid", { status: "rejected", paidAtomic: null }, "none", "none", "none"],
    ["paid, before its run deadline", { ...paid, runBy: T + 1 }, "none", "none", "none"],
    ["paid, at its run deadline", paid, "none", "none", "none"],
    ["paid, past its run deadline", { ...paid, runBy: T - 1 }, "abandon:abandoned", "abandon:abandoned", "abandon:abandoned"],
    ["stray, past a run deadline", { ...paid, runBy: T - 1, stray: true }, "none", "none", "none"],
    ["pending, unexpired", { status: "pending", expiresAt: T + 1 }, "none", "none", "none"],
    ["pending, expired", { status: "pending", expiresAt: T - 1 }, "expire", "none", "none"],
    ["settled", { status: "settled", settlement: { refundAtomic: "1" } }, "payout", "none", "none"],
    ["expired", { status: "expired", expiresAt: T - 1 }, "none", "none", "none"],
  ];
  const show = (a) => (a.reason ? `${a.kind}:${a.reason}` : a.kind);
  for (const [state, record, ...want] of rows) {
    const got = ["resume", "sweep", "pay"].map((caller) => show(recover(record, { caller, now: T })));
    assert.deepEqual(got, want, state);
  }
  // A resume counts expiry from when it began; the run deadline from now.
  assert.equal(recover({ status: "pending", expiresAt: T }, { caller: "resume", now: T + 5, startedAt: T }).kind, "none");
  assert.equal(recover({ status: "pending", expiresAt: T }, { caller: "resume", now: T, startedAt: T + 1 }).kind, "expire");
  assert.equal(recover({ ...paid, runBy: T }, { caller: "resume", now: T + 1, startedAt: T }).kind, "abandon");
  assert.equal(pastRunDeadline({ ...paid, runBy: T }, T + 1), true);
  assert.throws(() => recover(paid, { now: T }), /caller/);
});

test("prepare binds the arguments and the bound call; the record values are deposit-1", async () => {
  const s = sale(), log = [];
  const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
  const prepared = await s.prepare(call);
  assert.equal(prepared.argsHash, hashArgs(RUN_NOODLE, ARGS));
  assert.equal(prepared.boundGraphHash, hashArgs(RUN_NOODLE, prepared.run.arguments));
  const v = s.recordValues(prepared, { tool: { costKey: "k1" } });
  assert.equal(v.terms, TERMS.LEGACY);
  assert.equal(v.savedWorkflowKey, "k1");
  assert.equal(s.recordValues(prepared, {}).savedWorkflowKey, null);
  assert.match(v.depositUsd, /^\d+(\.\d+)?$/);
  assert.match(v.estimatedCostUsd, /^\d+(\.\d+)?$/);
});

test("deposit-1 arithmetic: the cap, and conservation of every settlement", () => {
  // The cap: the stored base, else the base derived and rounded to the grid; never more than was sent.
  const base = legacyBaseAtomic({ depositUsd: "0.03", pair: PAIR, grid: GRID });
  assert.equal(base % GRID, 0n);
  assert.equal(legacyCapAtomic({ paidAtomic: (base + 3n * GRID).toString(), baseAtomic: base.toString(), depositUsd: "0.03", pair: PAIR, grid: GRID }), base);
  assert.equal(legacyCapAtomic({ paidAtomic: (base + 3n * GRID).toString(), depositUsd: "0.03", pair: PAIR, grid: GRID }), base);
  assert.equal(legacyCapAtomic({ paidAtomic: "100", baseAtomic: base.toString(), depositUsd: "0.03", pair: PAIR, grid: GRID }), 100n);
  assert.equal(legacyCapAtomic({ paidAtomic: "100", baseAtomic: "x", depositUsd: "not money", pair: PAIR, grid: GRID }), 100n);
  assert.equal(legacyCapAtomic({ paidAtomic: "100", baseAtomic: "0", depositUsd: "0.03", pair: PAIR, grid: GRID }), 100n);

  // Conservation on a bounded, seeded sample: paid = charged + refund, the
  // charge beyond the fold never exceeds the cap, and change below the
  // minimum is folded, never sent.
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let i = 0; i < 300; i++) {
    const paidAtomic = BigInt(1 + rnd(9_000_000)) * 10n ** 16n;
    const capAtomic = paidAtomic - BigInt(rnd(1000)) * 10n ** 15n;
    const costUsd = rnd(10) === 0 ? null : rnd(50_000) / 1_000_000;
    const minRefundAtomic = rnd(2) ? 1n : null;
    const st = settleLegacy({ paidAtomic: paidAtomic.toString(), capAtomic: capAtomic > 0n ? capAtomic : paidAtomic,
      estimatedCostUsd: "0.01", run: { costUsd, costExact: rnd(3) !== 0 }, pair: PAIR, minRefundAtomic });
    const min = minRefundAtomic ?? 10n ** 19n;
    assert.equal(st.chargedAtomic + st.refundAtomic, paidAtomic, `case ${i}`);
    assert.ok(st.chargedAtomic - st.foldedAtomic <= (capAtomic > 0n ? capAtomic : paidAtomic), `case ${i}`);
    assert.ok(st.refundAtomic === 0n || st.refundAtomic >= min, `case ${i}`);
    assert.ok(st.foldedAtomic < min, `case ${i}`);
    assert.equal(st.terms, TERMS.LEGACY);
  }
});

test("the failure words: a check that refused the run speaks before what stopped it", () => {
  const code = (c) => Object.assign(new Error(c), { code: c });
  assert.equal(runFailedWords({ prepError: code("QUOTED_GRAPH_CHANGED"), error: code("QUOTED_GRAPH_CHANGED") }), RUN_FAILED.QUOTED_GRAPH_CHANGED);
  assert.equal(runFailedWords({ prepError: code("QUOTED_WORKFLOW_CHANGED") }), RUN_FAILED.QUOTED_WORKFLOW_CHANGED);
  assert.equal(runFailedWords({ prepError: code("QUOTE_BUDGET_EXCEEDED") }), RUN_FAILED.QUOTE_BUDGET_EXCEEDED);
  assert.equal(runFailedWords({ prepError: code("GRAPH_REFUSED") }), RUN_FAILED.notStarted);
  assert.equal(runFailedWords({ error: code("FUNDING_INSUFFICIENT"), started: false, creatorOnly: true }), RUN_FAILED.creatorUnfunded);
  assert.equal(runFailedWords({ error: code("FUNDING_INSUFFICIENT"), started: false }), RUN_FAILED.unfunded);
  assert.equal(runFailedWords({ error: code("FUNDING_INSUFFICIENT"), started: true }), RUN_FAILED.incomplete);
  assert.equal(runFailedWords({ error: code("RESULT_WRITE_FAILED"), started: true }), RUN_FAILED.RESULT_WRITE_FAILED);
  assert.equal(runFailedWords({ error: new Error("x"), started: true }), RUN_FAILED.incomplete);
});

test("an exact-1 record it cannot read, or terms it does not know, is never run: everything paid comes back", async () => {
  const s = sale();
  const odd = [
    ["no cap in USD", { capNano: null }], ["no estimate", { estimateNano: null }], ["no cap in the asset", { capAtomic: null }],
    ["no lines", { lines: null }], ["no rate", { pair: { usdNano: undefined, atomic: undefined } }],
    ["terms of a later release", { terms: "exact-9" }],
  ];
  for (const [label, extra] of odd) {
    const log = [];
    const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
    const rec = await exactRecord(s, call, extra);
    const port = fakePort(rec, log);
    const out = await s.run(rec, call, port, null);
    assert.equal(log.some((e) => e[0] === "callTool"), false, `${label}: nothing ran`);
    assert.deepEqual(sends(log), [["send", "run_failed", rec.paidAtomic]], `${label}: the whole payment comes back`);
    assert.equal(out.error, RUN_FAILED.notStarted, label);
    assert.equal(port.store.rec.notStarted, true, label);
    assert.ok(log.some((e) => e[0] === "remember"), label);
  }
  assert.equal(CHECK_REFUSED.QUOTE_UNREADABLE, "This quote's stored terms could not be read, so it was not run.");
  // A readable exact-1 record runs, and a rail that names no terms sells on deposit-1.
  const log = [];
  const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
  const ok = await exactRecord(s, call);
  await s.run(ok, call, fakePort(ok, log), null);
  assert.ok(log.some((e) => e[0] === "callTool"));
  const legacyLog = [];
  const legacyCall = { registry: registry(legacyLog), name: RUN_NOODLE, args: ARGS };
  const { terms, ...termless } = await paidRecord(s, legacyCall);
  assert.equal(terms, TERMS.LEGACY);
  await s.run(termless, legacyCall, fakePort(termless, legacyLog), null);
  assert.deepEqual(sends(legacyLog).map((e) => e[1]), ["change"]);
});

test("an exact-1 run that finished is always settled: an absurd reported cost is capped, an unreadable run record falls back", async () => {
  const s = sale();
  const record = (r) => ({ nodes: { n2: { status: "done", started: true, costUsd: r }, n3: { status: "done", started: true, costUsd: 0.009 } }, errors: [], payments: [] });
  for (const costUsd of [1e21, Number.MAX_VALUE]) {
    const log = [];
    const result = { ...OK_RESULT, costUsd, costExact: true };
    Object.defineProperty(result, "runResult", { value: record(costUsd), enumerable: false });
    const call = { registry: registry(log, { callTool: async () => result }), name: RUN_NOODLE, args: ARGS };
    const rec = await exactRecord(s, call);
    const port = fakePort(rec, log);
    const out = await s.run(rec, call, port, null);
    assert.deepEqual(out, { settled: "settled" }, `$${costUsd}: settled, not left running`);
    assert.equal(port.store.rec.settlement.chargedAtomic, rec.capAtomic.toString(), `$${costUsd}: charged the cap`);
    assert.equal(BigInt(port.store.rec.settlement.refundAtomic), BigInt(rec.paidAtomic) - rec.capAtomic);
  }
  // A run record the meter cannot read: charged as a registry without one (the reported total when exact), and the operator is told.
  const log = [];
  const result = { ...OK_RESULT };
  Object.defineProperty(result, "runResult", { value: { get nodes() { throw new Error("unreadable run record"); } }, enumerable: false });
  const call = { registry: registry(log, { callTool: async () => result }), name: RUN_NOODLE, args: ARGS };
  const rec = await exactRecord(s, call);
  const port = fakePort(rec, log);
  assert.deepEqual(await s.run(rec, call, port, null), { settled: "settled" });
  const notes = log.filter((e) => e[0] === "note").map((e) => e[1]);
  assert.ok(notes.some((n) => n.includes("could not be metered (unreadable run record)")), JSON.stringify(notes));
  const cost = (9_410_000n * 10n ** 24n + 3_640_000_000n - 1n) / 3_640_000_000n; // C($0.00941)
  assert.ok(BigInt(port.store.rec.settlement.chargedAtomic) <= cost + cost / 5n);
  assert.ok(BigInt(port.store.rec.settlement.chargedAtomic) >= cost);
});

test("an exact-1 settlement says whether M is the provider's own figure, and meters each step on the calls it was priced for", async () => {
  const KLEIN = WORKED_CATALOGS.image[0].id;
  const catalogs = { ...WORKED_CATALOGS, decision: [{ id: "d/judge", pricing: { prompt: 10, completion: 0 } }] };
  const s = createWorkflowSale({ catalogsFor: async () => catalogs, now: () => T });
  const img = (id) => ({ id, type: "image", fields: { model: KLEIN, size: "1024x1024", prompt: id } });
  // decide's pick mode asks twice: the pricing allows two requests for it.
  const graph = { v: 1, nodes: [img("i1"), img("i2"), { id: "d", type: "decide", name: "Judge", fields: { model: "d/judge", question: "Which?" } }],
    links: [{ id: "l1", from: { node: "i1", port: "image" }, to: { node: "d", port: "img1" } }, { id: "l2", from: { node: "i2", port: "image" }, to: { node: "d", port: "img2" } }] };
  const settle = async (runResult) => {
    const log = [];
    const result = { content: [{ type: "text", text: "i2" }], costUsd: 0.0181, costExact: true };
    Object.defineProperty(result, "runResult", { value: runResult, enumerable: false });
    const reg = { ...registry(log, { callTool: async () => result }), async prepareRunNoodle(args, { read }) { return { workflowGraph: read.graph, catalogs }; } };
    const call = { registry: reg, name: RUN_NOODLE, args: { graph, inputs: {} } };
    const rec = await exactRecord(s, call);
    assert.equal(rec.lines.length, 3);
    const port = fakePort(rec, log);
    let seen = null;
    const fields = port.settlementFields;
    port.settlementFields = (st, ctx) => { seen = st; return fields(st, ctx); };
    assert.deepEqual(await s.run(rec, call, port, null), { settled: "settled" });
    return { seen, line: BigInt(rec.lines.find((l) => l.nodeId === "d").usdNano) };
  };
  const images = { i1: { status: "done", started: true, costUsd: 0.009 }, i2: { status: "done", started: true, costUsd: 0.009 } };
  // Every step reported: M is the provider's figure.
  const all = await settle({ nodes: { ...images, d: { status: "done", started: true, costUsd: 0.0001 } }, errors: [], payments: [] });
  assert.equal(all.seen.exact, true);
  assert.deepEqual(all.seen.nodes.map((n) => n.basis), ["r", "r", "r"]);
  // One ask stopped while the other had reported: the step is charged its line, and M is no longer the provider's figure.
  const cut = await settle({ nodes: { ...images, d: { status: "error", started: true, costUsd: 0.0001 } }, errors: [{ nodeId: "d", code: "timeout", message: "x" }], payments: [] });
  assert.ok(cut.line > 100_000n, "the line is above the one ask's report");
  assert.deepEqual(cut.seen.nodes.find((n) => n.nodeId === "d"), { nodeId: "d", usdNano: cut.line, basis: "b", code: "timeout" });
  assert.equal(cut.seen.exact, false);
  // A run record the meter cannot read, with no exact total: the estimate stands in, and M is not the provider's figure either.
  const unread = { get nodes() { throw new Error("unreadable run record"); } };
  const log = [];
  const result = { content: [{ type: "text", text: "i2" }], costUsd: 0.0181, costExact: false };
  Object.defineProperty(result, "runResult", { value: unread, enumerable: false });
  const reg = { ...registry(log, { callTool: async () => result }), async prepareRunNoodle(args, { read }) { return { workflowGraph: read.graph, catalogs }; } };
  const call = { registry: reg, name: RUN_NOODLE, args: { graph, inputs: {} } };
  const rec = await exactRecord(s, call);
  const port = fakePort(rec, log);
  let seen = null;
  const fields = port.settlementFields;
  port.settlementFields = (st, ctx) => { seen = st; return fields(st, ctx); };
  await s.run(rec, call, port, null);
  assert.deepEqual([seen.exact, seen.nodes.length, seen.meteredNano], [false, 0, rec.estimateNano]);
});

test("the terms' Q1 comment names every reader of E as a most, and keeps the operator's limits on the bound", async () => {
  const { readFile } = await import("node:fs/promises");
  const terms = await readFile(new URL("../src/sale/terms.mjs", import.meta.url), "utf8");
  const from = terms.indexOf("Nothing here knows how a line was estimated"), to = terms.indexOf("export const LINE_FIXED");
  assert.ok(from > 0 && to > from, "the Q1 comment is there");
  const q1 = terms.slice(from, to);
  assert.match(q1, /owner question Q1/);
  for (const reader of [/priceRose|PRICE_ROSE/, /exactRefusals/, /NOTHING_TO_SELL/, /PRICE_TOO_HIGH/, /capNanoOf\(E\)/, /exactPriceFigures|price_noodle summary/, /line\*/]) {
    assert.match(q1, reader);
  }
  assert.match(q1, /\$2 limit/);
  assert.match(q1, /stay on the bound|stays on the bound/);
});

/* ---------------- exact-1 failed_partial (design D3, stage S4) ---------------- */

/** A run that threw after `n2` (the worked graph's llm) finished and reported $0.00041: callTool's error, with its run record and outputs. */
function failedAfterLlm({ n3 = { status: "error", started: true }, code = "http", salvage = true } = {}) {
  const e = Object.assign(new Error('run failed at "Poster": stub'), { code: "x" });
  const runResult = { nodes: { n1: { status: "done", started: true }, n2: { status: "done", started: true, costUsd: 0.00041 }, n3 },
    errors: [{ nodeId: "n3", code, message: "stub" }], payments: [] };
  Object.defineProperty(e, "runResult", { value: runResult, enumerable: false, writable: true });
  if (salvage) {
    Object.defineProperty(e, "salvage", { enumerable: false, writable: true, value: async () => ({
      content: [{ type: "text", text: "partial: LLM: a lighthouse" }], delivered: new Set(["n2"]), failed: new Set(), files: [] }) });
  }
  return e;
}

/** fakePort, with the failed_partial settlement's kind read back (as near-gate's saleView does). */
function partialPort(rec, log, opts) {
  const port = fakePort(rec, log, opts);
  port.settlementFields = (st, { resultRef, partial } = {}) => ({
    ...(resultRef && { resultRef }), ...(partial && { partial: { count: partial.count, resultRef: partial.resultRef ? "ref" : null } }),
    settlement: { kind: st.kind, refundAtomic: st.refundAtomic.toString(), chargedAtomic: st.chargedAtomic.toString(), feeAtomic: st.feeAtomic.toString() },
  });
  return port;
}

const C_NEAR = (usdNano) => (usdNano * 10n ** 24n + 3_640_000_000n - 1n) / 3_640_000_000n;

test("exact-1 failed_partial: three writes in order (settlement while running, the refund of the rest, then failed), no fee, no payout", async () => {
  const s = sale(), log = [];
  const call = { registry: registry(log, { callTool: async () => { throw failedAfterLlm(); } }), name: RUN_NOODLE, args: ARGS };
  const rec = await exactRecord(s, call, { author: "nano_1qs6dkbx5336j7szmhab3i6et8qcuybx84o1er73kp88k43ct7jg3pekjaet" });
  const port = partialPort(rec, log);
  const out = await s.run(rec, call, port, null);
  assert.deepEqual(out, { settled: "failed" });
  const w1 = at(log, persistOf("settlement")), w2 = at(log, (e) => e[0] === "send"), w3 = at(log, persistOf("outcome", "failed_partial"));
  assert.ok(w1 > 0 && w1 < w2 && w2 < w3, JSON.stringify(log.map((e) => e[0])));
  assert.equal(log[w1][1].status, undefined, "write 1 leaves the record running");
  assert.equal(at(log, (e) => e[0] === "storeText"), w1 - 1, "the outputs' text is stored just before write 1");
  assert.equal(at(log, (e) => e[0] === "payout"), -1, "no creator payout on a failed run");
  const st = port.store.rec.settlement;
  assert.deepEqual([st.kind, st.feeAtomic, st.chargedAtomic], ["failed_partial", "0", C_NEAR(410_000n).toString()]);
  assert.deepEqual(sends(log), [["send", "run_failed", (BigInt(rec.paidAtomic) - C_NEAR(410_000n)).toString()]]);
  assert.deepEqual(port.store.rec.partial, { count: 1, resultRef: "ref" });
  assert.match(port.store.rec.error, /^The run failed at step n3 \(image\)\. What the finished steps produced is below\. You pay only the model cost of the steps that ran, with no service fee/);
});

test("exact-1 failed_partial: killed between every pair of writes, recover() finishes it from the record, one send", async () => {
  const s = sale();
  // Write 1 done, then the process died: the sweep, a paying retry and a restart all finish it, never interrupt it.
  for (const caller of ["resume", "sweep", "pay"]) {
    const log = [];
    const call = { registry: registry(log, { callTool: async () => { throw failedAfterLlm(); } }), name: RUN_NOODLE, args: ARGS };
    const rec = await exactRecord(s, call);
    const port = partialPort(rec, log, { sendFails: 1 });
    assert.deepEqual(await s.run(rec, call, port, null), { pending: true }, "the send failed: the answer waits");
    const view = port.read(port.store.rec);
    assert.equal(view.status, "running");
    assert.deepEqual(recover(view, { caller, now: T }), { kind: "finish" });
    const refund = (BigInt(rec.paidAtomic) - C_NEAR(410_000n)).toString();
    const r = await s.complete(port.store.rec, port);
    assert.deepEqual([r.record.status, r.record.outcome], ["failed", "failed_partial"], caller);
    assert.deepEqual(sends(log).map((e) => e[2]), [refund, refund], "the same amount asked for again: the rail's one refund per id answers it");
    assert.deepEqual(recover(port.read(r.record), { caller, now: T }), { kind: "none" });
  }
  // Write 2 done, write 3 not: owe_refund is never the answer (the record is still running with its settlement).
  const log = [];
  const call = { registry: registry(log, { callTool: async () => { throw failedAfterLlm(); } }), name: RUN_NOODLE, args: ARGS };
  const rec = await exactRecord(s, call);
  const port = partialPort(rec, log);
  const persist = port.persist;
  port.persist = (patch) => { if (patch.outcome === "failed_partial") throw new Error("killed"); return persist(patch); };
  assert.deepEqual(await s.run(rec, call, port, null), { pending: true }, "write 3 failed: the answer waits");
  assert.deepEqual(recover(port.read(port.store.rec), { caller: "resume", now: T }), { kind: "finish" });
  port.persist = persist;
  const r = await s.complete(port.store.rec, port);
  assert.equal(r.record.outcome, "failed_partial");
  // A record that failed with its refund unrecorded (an older binary's owe_refund path) is owed the settlement's refund, not what was paid.
  const owed = { ...port.store.rec, refundId: null };
  const log2 = [];
  const port2 = partialPort(owed, log2);
  await s.oweRefund(owed, port2, "run_failed");
  assert.deepEqual(sends(log2).map((e) => e[2]), [port.store.rec.settlement.refundAtomic]);
});

test("exact-1 failed run: no billable step, no run record, or outputs it cannot store: refunded in full", async () => {
  const s = sale();
  const cases = [
    ["nothing billed", () => failedAfterLlm({ n3: { status: "error", started: true } }), {}, (e) => { e.runResult.nodes.n2.costUsd = 0; e.runResult.nodes.n2.status = "error"; e.runResult.errors.push({ nodeId: "n2", code: "http" }); }],
    ["no run record", () => Object.assign(new Error("boom"), { code: "x" }), {}, () => {}],
    ["outputs not stored", () => failedAfterLlm(), { storeFails: true }, () => {}],
    ["every output lost", () => failedAfterLlm({ salvage: false }), {}, () => {}],
  ];
  for (const [label, make, opts, tweak] of cases) {
    const log = [];
    const call = { registry: registry(log, { callTool: async () => { const e = make(); tweak(e); throw e; } }), name: RUN_NOODLE, args: ARGS };
    const rec = await exactRecord(s, call);
    const port = partialPort(rec, log, opts);
    await s.run(rec, call, port, null);
    assert.deepEqual([port.store.rec.status, port.store.rec.outcome, port.store.rec.settlement], ["failed", "run_failed", null], label);
    assert.deepEqual(sends(log).map((e) => e[2]), [rec.paidAtomic], `${label}: everything paid comes back`);
    if (label === "outputs not stored") assert.match(port.store.rec.error, /^The result could not be saved\. The full deposit is being returned\./);
  }
});

test("critic W1 S7, forced past intake: a step cut off after its request left is charged its line, with no fee", async () => {
  // Intake refuses a caller's own step deadline (tests/near-failed-partial.test.mjs). Forced: the
  // image was sent (the request count shows it), then stopped with no reported price.
  const s = sale(), log = [];
  const e = failedAfterLlm({ n3: { status: "error", started: true }, code: "aborted" });
  const call = { registry: registry(log, { callTool: async (c, ctx) => { ctx.requestsSent.count = 2; ctx.requestsSent.counting = true; throw e; } }), name: RUN_NOODLE, args: ARGS };
  const rec = await exactRecord(s, call);
  const port = partialPort(rec, log);
  await s.run(rec, call, port, null);
  const line = BigInt(rec.lines.find((l) => l.nodeId === "n3").usdNano);
  assert.equal(port.store.rec.settlement.chargedAtomic, C_NEAR(410_000n + line).toString());
  assert.equal(port.store.rec.settlement.feeAtomic, "0");
});

test("deposit-1 failed run: refunded in full, its outputs never salvaged", async () => {
  const s = sale(), log = [];
  let salvaged = false;
  const e = failedAfterLlm();
  e.salvage = async () => { salvaged = true; return { content: [], delivered: new Set(), failed: new Set(), files: [] }; };
  const call = { registry: registry(log, { callTool: async () => { throw e; } }), name: RUN_NOODLE, args: ARGS };
  const rec = await paidRecord(s, call);
  const port = partialPort(rec, log);
  await s.run(rec, call, port, null);
  assert.equal(salvaged, false);
  assert.deepEqual(sends(log).map((x) => x[2]), [rec.paidAtomic]);
  assert.equal(at(log, (x) => x[0] === "storeText"), -1);
});

test("an exact-1 record whose cap does not agree with its estimate and rate is never run: everything paid comes back", async () => {
  const s = sale();
  const probe = await exactRecord(s, { registry: registry([]), name: RUN_NOODLE, args: ARGS });
  const cases = [
    ["a cap in the asset above E + 20% at the locked pair", { capAtomic: probe.capAtomic + 1n }],
    ["a cap in USD that is not E + 20%", { capNano: probe.capNano + 1n }],
  ];
  for (const [label, extra] of cases) {
    const log = [];
    const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
    const rec = await exactRecord(s, call, extra);
    const port = fakePort(rec, log);
    await s.run(rec, call, port, null);
    assert.equal(log.some((e) => e[0] === "callTool"), false, `${label}: nothing ran`);
    assert.deepEqual(sends(log), [["send", "run_failed", rec.paidAtomic]], label);
  }
  // A cap a unit or two below C(cap), as an all-fixed graph's is, still runs.
  const log = [];
  const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
  const lower = await exactRecord(s, call, { capAtomic: probe.capAtomic - 2n });
  await s.run(lower, call, fakePort(lower, log), null);
  assert.ok(log.some((e) => e[0] === "callTool"));
});

test("a port that declares persistsAsync is waited for on every write, held to the same contract, and refused errors are SaleError", async () => {
  const { SaleError } = await import("../src/sale/workflow-sale.mjs");
  const later = (v) => new Promise((r) => setTimeout(() => r(v), 1));
  // Every write resolves later; the run sees each one durable before the next step.
  const s = sale(), log = [];
  const call = { registry: registry(log), name: RUN_NOODLE, args: ARGS };
  const rec = await paidRecord(s, call);
  const port = { ...fakePort(rec, log), persistsAsync: true };
  const sync = port.persist;
  port.persist = (patch) => later(sync(patch));
  let statusAtCall = null;
  call.registry = registry(log, { callTool: async () => { statusAtCall = port.store.rec.status; return OK_RESULT; } });
  const answer = await s.run(rec, call, port, null);
  assert.equal(statusAtCall, "running");
  assert.deepEqual(answer, { settled: "settled" });
  assert.ok(at(log, persistOf("settlement")) < at(log, (e) => e[0] === "send"));
  // A stale record is refused whether it comes now or later.
  const log2 = [];
  const call2 = { registry: registry(log2), name: RUN_NOODLE, args: ARGS };
  const rec2 = await paidRecord(s, call2);
  const stale = { ...fakePort(rec2, log2), persistsAsync: true };
  stale.persist = (patch) => { log2.push(["persist", patch]); return later({ ...rec2 }); };
  await assert.rejects(s.run(rec2, call2, stale, null), /port\.persist must return the updated record/);
  assert.equal(log2.filter((e) => e[0] === "callTool").length, 0);
  // expire() hands back the promise of an asynchronous store, and the record of a synchronous one.
  const log3 = [];
  const asyncPort = { ...fakePort(rec, log3), persistsAsync: true };
  const sync3 = asyncPort.persist;
  asyncPort.persist = (patch) => later(sync3(patch));
  const expired = s.expire(rec, asyncPort);
  assert.equal(typeof expired.then, "function");
  assert.equal((await expired).status, "expired");
  assert.equal(s.expire(rec, fakePort(rec, [])).status, "expired");
  // A check that refuses a run throws the rail-neutral SaleError, with the code the words are keyed by.
  const e = new SaleError("PRICE_ROSE", CHECK_REFUSED.PRICE_ROSE);
  assert.deepEqual([e.name, e.code, e instanceof Error], ["SaleError", "PRICE_ROSE", true]);
});

for (const inFlight of [0, 1]) test(`exact-1 at the hosted deadline charges only for POSTs handed to fetch (${inFlight} of 4)`, async (t) => {
  const { atomicOfNano } = await import("../src/sale/terms.mjs");
  const { loadTools } = await import("../src/tools.mjs");
  const { currentProviderStep } = await import("../src/provider-costs.mjs");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const outDir = await mkdtemp(join(tmpdir(), "dispatch-sale-"));
  t.after(() => rm(outDir, { recursive: true, force: true }));
  const model = "openai/o1", catalogs = { chat: [{ id: model, pricing: { prompt: 15, completion: 60, unit: "per_million_tokens" } }] };
  const posts = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    if (init.method !== "POST") return Response.json({ data: new URL(url).pathname === "/api/v1/models" ? catalogs.chat : [] });
    posts.push(currentProviderStep());
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  });
  const registry = await loadTools({ dirs: [], apiKey: "fixture", outDir, hosted: true, publicBase: "http://127.0.0.1:1", log() {} });
  const graph = { v: 1, nodes: ["a", "b", "c", "d"].map(id => ({ id, type: "llm", fields: { model, prompt: "hi", maxTokens: 100 } })), links: [] };
  const s = createWorkflowSale({ catalogsFor: async () => catalogs, now: () => T });
  const call = { registry, name: RUN_NOODLE, args: { graph, inputs: {} } };
  const rec = await exactRecord(s, call), log = [], port = fakePort(rec, log);
  // The event loop is busy. The timer has not fired but the transport
  // can see that the hosted deadline has already passed.
  const now = performance.now.bind(performance);
  let expired = false;
  t.mock.method(performance, "now", () => {
    if (currentProviderStep() != null && posts.length >= inFlight) expired = true;
    return now() + (expired ? 1e8 : 0);
  });
  await s.run(rec, call, port, null);
  const done = port.store.rec;
  assert.equal(posts.length, inFlight);
  assert.equal(expired, true);
  const due = atomicOfNano(rec.lines[0].usdNano * BigInt(inFlight), PAIR);
  assert.equal(done.settlement?.chargedAtomic ?? "0", String(due));
  assert.deepEqual(log.filter(e => e[0] === "send").map(e => e[2]), [String(BigInt(rec.paidAtomic) - due)]);
});
