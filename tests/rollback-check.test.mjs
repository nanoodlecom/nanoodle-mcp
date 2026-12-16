/**
 * scripts/rollback-check.mjs (design 5.5, stage S4): a binary older than the
 * failed_partial settlement must not take over a ledger while any exact-1
 * record can still reach it. Pure snapshots, plus the command line against a
 * file. Offline; reads only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rollbackCheck, PARTIAL_REPLAY_MS, nanusdRollbackCheck, NANUSD_LATE_PAYMENT_MS } from "../scripts/rollback-check.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/rollback-check.mjs", import.meta.url));
const NOW = Date.UTC(2026, 11, 15, 12);
const ledger = (quotes, { refunds = {}, meta = { saleTermsSeen: "exact-1" } } = {}) => ({ v: 1, network: "testnet", merchant: "m.testnet", quotes, consumedTx: {}, refunds, payouts: {}, meta });
const exactQ = (extra) => ({ terms: "exact-1", payer: "p.testnet", paidYocto: "100", payTx: "tx", ...extra });

test("refuses while any exact-1 record is open, owed a refund, or holds outputs within their replay window", () => {
  const old = NOW - PARTIAL_REPLAY_MS - 1;
  const cases = [
    ["pending", { status: "pending", paidYocto: undefined, payTx: undefined }, "exact-1 quote pending"],
    ["paid", { status: "paid" }, "exact-1 quote paid"],
    ["write 1 only", { status: "running", settlement: { kind: "failed_partial", refundYocto: "40" } }, "exact-1 quote running"],
    ["failed, refund not recorded", { status: "failed", outcome: "run_failed", finishedAt: old }, "exact-1 refund not recorded"],
    ["settled, change not recorded", { status: "settled", outcome: "succeeded", settlement: { refundYocto: "1" }, finishedAt: old }, "exact-1 change not recorded"],
    ["refund signed, not sent", { status: "failed", outcome: "failed_partial", refundId: "rf_1", settlement: { refundYocto: "40" }, finishedAt: old }, "exact-1 refund not sent"],
    ["outputs still replayable", { status: "failed", outcome: "failed_partial", refundId: "rf_2", settlement: { refundYocto: "40" }, finishedAt: NOW - 1000 }, "failed_partial outputs within their 24-hour replay window"],
    ["outputs kept past the 24 hours", { status: "failed", outcome: "failed_partial", refundId: "rf_2", settlement: { refundYocto: "40" }, finishedAt: old,
      partial: { count: 1, resultRef: { expiresAt: NOW + 1000 } } }, "failed_partial outputs within their 24-hour replay window"],
    ["terms this check does not know", { terms: "Exact-1", status: "paid" }, "exact-1 quote paid"],
  ];
  const refunds = { rf_1: { id: "rf_1", paymentId: "q", status: "signed" }, rf_2: { id: "rf_2", paymentId: "q", status: "sent" } };
  for (const [label, q, reason] of cases) {
    const r = rollbackCheck(ledger({ q: exactQ(q) }, { refunds }), { now: NOW });
    assert.equal(r.ok, false, label);
    assert.equal(r.blocking.length, 1, label);
    assert.deepEqual([r.blocking[0].reason, r.blocking[0].count, r.blocking[0].ids], [reason, 1, ["q"]], label);
  }
});

test("passes once every exact-1 record is closed; deposit-1 records never block a post-fixes target, but open ones are reported", () => {
  const old = NOW - PARTIAL_REPLAY_MS - 1;
  const state = ledger({
    done: exactQ({ status: "settled", outcome: "succeeded", settlement: { refundYocto: "1" }, refundId: "rf_a", finishedAt: old }),
    partial: exactQ({ status: "failed", outcome: "failed_partial", settlement: { refundYocto: "40" }, refundId: "rf_b", finishedAt: old }),
    waived: exactQ({ status: "failed", outcome: "failed_partial", settlement: { refundYocto: "0" }, refundWaived: true, finishedAt: old }),
    expired: exactQ({ status: "expired", paidYocto: undefined, payTx: undefined }),
    legacyOpen: { status: "paid", paidYocto: "5", payTx: "t2" },
  }, { refunds: { rf_a: { id: "rf_a", paymentId: "done", status: "sent" }, rf_b: { id: "rf_b", paymentId: "partial", status: "sent" } } });
  const r = rollbackCheck(state, { now: NOW, target: "post-fixes" });
  assert.deepEqual([r.ok, r.target, r.exact, r.saleTermsSeen, r.openAnyTerms, r.blocking], [true, "post-fixes", 4, "exact-1", 1, []]);
  // The same ledger is refused for a binary from before the fixes (the default target): it strands the paid deposit-1 quote.
  const strict = rollbackCheck(state, { now: NOW });
  assert.deepEqual([strict.ok, strict.target, strict.blocking], [false, "pre-fixes", [{ reason: "any terms: quote paid", count: 1, ids: ["legacyOpen"] }]]);
  // A ledger that never quoted exact-1.
  const never = rollbackCheck(ledger({ a: { status: "settled" } }, { meta: {} }), { now: NOW });
  assert.deepEqual([never.ok, never.saleTermsSeen, never.exact], [true, null, 0]);
  // At most 20 ids are named per reason; the count is whole.
  const many = {};
  for (let i = 0; i < 25; i++) many[`q${i}`] = exactQ({ status: "paid" });
  const big = rollbackCheck(ledger(many), { now: NOW });
  assert.deepEqual([big.blocking[0].count, big.blocking[0].ids.length], [25, 20]);
  assert.throws(() => rollbackCheck({ v: 2 }), /not a NEAR ledger/);
  assert.throws(() => rollbackCheck(ledger({}), { target: "4cfe6b6" }), /unknown rollback target/);
});

test("pre-fixes (the default): refuses while a quote of any terms is open, owed a refund or waiting on one, which 4cfe6b6 would strand", () => {
  const old = NOW - PARTIAL_REPLAY_MS - 1;
  const d1 = (extra) => ({ payer: "p.testnet", paidYocto: "100", payTx: "tx", ...extra });
  // Each refund record names the payment it belongs to, as near/refunds.mjs writes it (S4 close: another payment's refund is not clear).
  const refunds = { rf_q: { id: "rf_q", paymentId: "q", status: "queued" }, rf_s: { id: "rf_s", paymentId: "q", status: "signed" },
    rf_ok: { id: "rf_ok", paymentId: "a", status: "sent" }, rf_perm: { id: "rf_perm", paymentId: "c", status: "failed_permanent" } };
  const cases = [
    ["pending", d1({ status: "pending", paidYocto: undefined, payTx: undefined }), "any terms: quote pending"],
    ["paid", d1({ status: "paid" }), "any terms: quote paid"],
    ["running", d1({ status: "running" }), "any terms: quote running"],
    ["failed, refund not recorded", d1({ status: "failed", outcome: "run_failed", finishedAt: old }), "any terms: refund not recorded"],
    ["settled, change not recorded", d1({ status: "settled", outcome: "succeeded", settlement: { refundYocto: "1" }, finishedAt: old }), "any terms: change not recorded"],
    ["refund queued", d1({ status: "failed", outcome: "run_failed", refundId: "rf_q", finishedAt: old }), "any terms: refund not sent"],
    ["refund signed", d1({ status: "failed", outcome: "interrupted", refundId: "rf_s", finishedAt: old }), "any terms: refund not sent"],
  ];
  for (const [label, q, reason] of cases) {
    const r = rollbackCheck(ledger({ q }, { refunds, meta: {} }), { now: NOW });
    assert.equal(r.ok, false, label);
    assert.deepEqual(r.blocking, [{ reason, count: 1, ids: ["q"] }], label);
    // The post-fixes target settles these as this release does: none blocks it.
    assert.equal(rollbackCheck(ledger({ q }, { refunds, meta: {} }), { now: NOW, target: "post-fixes" }).ok, true, label);
  }
  // Closed records of any terms pass: refunded, waived, expired unpaid, a final refund (sent or failed for good).
  const clear = ledger({
    a: d1({ status: "settled", outcome: "succeeded", settlement: { refundYocto: "1" }, refundId: "rf_ok", finishedAt: old }),
    b: d1({ status: "settled", outcome: "succeeded", settlement: { refundYocto: "0" }, refundWaived: true, finishedAt: old }),
    c: d1({ status: "failed", outcome: "run_failed", refundId: "rf_perm", finishedAt: old }),
    d: { status: "expired" },
  }, { refunds, meta: {} });
  assert.deepEqual([rollbackCheck(clear, { now: NOW }).ok, rollbackCheck(clear, { now: NOW }).blocking], [true, []]);
  // An exact-1 record is named once, by its exact-1 reason.
  const both = rollbackCheck(ledger({ e: exactQ({ status: "paid" }), l: d1({ status: "paid" }) }), { now: NOW });
  assert.deepEqual(both.blocking.map((b) => [b.reason, b.ids]), [["exact-1 quote paid", ["e"]], ["any terms: quote paid", ["l"]]]);
});

test("the command line: exit 1 and the reasons while refused, exit 0 when clear, exit 2 when unreadable; it never writes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rollback-check-"));
  const file = join(dir, "near-state.json");
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 30_000 });
  const open = JSON.stringify(ledger({ q: exactQ({ status: "running", settlement: { kind: "failed_partial", refundYocto: "40" } }) }));
  await writeFile(file, open);
  const refused = run("--out", dir, "--target", "post-fixes");
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stdout, /^Target: post-fixes, [^\n]*\nsaleTermsSeen: exact-1; exact-1 records: 1\nREFUSED: exact-1 records are still open\./);
  assert.match(refused.stdout, /exact-1 quote running: 1 \(q\)/);
  assert.match(refused.stdout, /1 quote\(s\) of any terms are pending, paid or running/);
  assert.equal(await readFile(file, "utf8"), open, "read only");
  const asJson = run("--state", file, "--json");
  assert.deepEqual([asJson.status, JSON.parse(asJson.stdout).ok, JSON.parse(asJson.stdout).target], [1, false, "pre-fixes"]);
  await writeFile(file, JSON.stringify(ledger({}, { meta: {} })));
  const clear = run("--state", file);
  assert.equal(clear.status, 0);
  assert.match(clear.stdout, /^Target: pre-fixes, [^\n]*4cfe6b6[^\n]*\nsaleTermsSeen: none/);
  await writeFile(file, "{");
  assert.equal(run("--state", file).status, 2);
  assert.equal(run().status, 2);
  assert.equal(run("--state", file, "--target", "4cfe6b6").status, 2, "an unknown target is a usage error");
});

test("the command line: a missing ledger is not clear (exit 2) unless --allow-missing says this server never ran NEAR", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rollback-check-missing-"));
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 30_000 });
  // A mistyped --out or --state used to print "OK ... never quoted exact-1" and exit 0.
  for (const args of [["--out", join(dir, "typo")], ["--state", join(dir, "near-state.json")], ["--out", join(dir, "typo"), "--json"]]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(" "));
    assert.equal(r.stdout, "", "nothing is reported as checked");
    assert.match(r.stderr, /no NEAR ledger at .*near-state\.json\. Check --out or --state/);
    assert.doesNotMatch(r.stderr + r.stdout, /never quoted exact-1|OK:/);
  }
  const allowed = run("--out", join(dir, "typo"), "--allow-missing");
  assert.equal(allowed.status, 0);
  assert.match(allowed.stdout, /^No NEAR ledger at .*near-state\.json; --allow-missing: this server never ran NEAR/);
  assert.doesNotMatch(allowed.stdout, /never quoted exact-1/);
  const allowedJson = JSON.parse(run("--state", join(dir, "near-state.json"), "--allow-missing", "--json").stdout);
  assert.deepEqual([allowedJson.ok, allowedJson.missing], [true, true]);
  // --allow-missing never passes a ledger that is there and refused, or unreadable.
  const file = join(dir, "near-state.json");
  await writeFile(file, JSON.stringify(ledger({ q: exactQ({ status: "paid" }) })));
  assert.equal(run("--state", file, "--allow-missing").status, 1);
  await writeFile(file, "{");
  assert.equal(run("--state", file, "--allow-missing").status, 2);
});

test("a record the check cannot read with certainty is open, never clear: an unknown status, a missing refund record, an end time that is not a number (S4 repair 2)", () => {
  const old = NOW - PARTIAL_REPLAY_MS - 1;
  const refunds = { rf_ok: { id: "rf_ok", paymentId: "q", status: "sent" }, rf_r: { id: "rf_r", paymentId: "r", status: "sent" } };
  const partial = (extra) => exactQ({ status: "failed", outcome: "failed_partial", refundId: "rf_ok", settlement: { kind: "failed_partial", refundYocto: "40" }, ...extra });
  // [label, record, reason under pre-fixes, reason under post-fixes (null: clear)]
  const cases = [
    ["failed_partial, finishedAt as ISO text, no stored outputs", partial({ finishedAt: new Date(NOW - 1000).toISOString() }),
      "failed_partial with no readable end time", "failed_partial with no readable end time"],
    ["failed_partial, no finishedAt", partial({ finishedAt: undefined }), "failed_partial with no readable end time", "failed_partial with no readable end time"],
    ["failed_partial, stored outputs' expiry as ISO text", partial({ finishedAt: old, partial: { count: 1, resultRef: { expiresAt: new Date(NOW + 1000).toISOString() } } }),
      "failed_partial with no readable end time", "failed_partial with no readable end time"],
    ["exact-1, status in another case", exactQ({ status: "Paid" }), "exact-1 quote status not known", "exact-1 quote status not known"],
    ["exact-1, refundId with no refund record", exactQ({ status: "failed", outcome: "run_failed", refundId: "rf_gone", finishedAt: old }),
      "exact-1 refund record missing", "exact-1 refund record missing"],
    // A failed_partial is exact-1's, whatever its terms field says.
    ["failed_partial with no terms, outputs replayable", partial({ terms: undefined, finishedAt: NOW - 1000 }),
      "failed_partial outputs within their 24-hour replay window", "failed_partial outputs within their 24-hour replay window"],
    // Deposit-1 records block only a binary from before the fixes.
    ["deposit-1, status in another case", { status: "Paid", paidYocto: "5", payTx: "t" }, "any terms: quote status not known", null],
    ["deposit-1, refundId with no refund record", { status: "failed", outcome: "run_failed", paidYocto: "5", payTx: "t", refundId: "rf_gone", finishedAt: old },
      "any terms: refund record missing", null],
  ];
  for (const [label, q, pre, post] of cases) {
    const state = ledger({ q }, { refunds });
    const a = rollbackCheck(state, { now: NOW }), b = rollbackCheck(state, { now: NOW, target: "post-fixes" });
    assert.deepEqual(a.blocking, [{ reason: pre, count: 1, ids: ["q"] }], `${label} (pre-fixes)`);
    assert.deepEqual(b.blocking, post ? [{ reason: post, count: 1, ids: ["q"] }] : [], `${label} (post-fixes)`);
  }
  // The same records, readable and closed, pass both targets.
  const clear = ledger({
    q: partial({ finishedAt: old, partial: { count: 1, resultRef: { expiresAt: old + 1 } } }),
    r: exactQ({ status: "failed", outcome: "run_failed", refundId: "rf_r", finishedAt: old }),
  }, { refunds });
  assert.deepEqual([rollbackCheck(clear, { now: NOW }).blocking, rollbackCheck(clear, { now: NOW, target: "post-fixes" }).blocking], [[], []]);
});

test("hand edits the server never writes are refused, not passed: a quote entry that is not a record, times in epoch seconds, another payment's refund, an exact-1 settlement on a record that does not say exact-1 (S4 close)", () => {
  const old = NOW - PARTIAL_REPLAY_MS - 1;
  const refunds = { rf_q: { id: "rf_q", paymentId: "q", status: "sent" }, rf_other: { id: "rf_other", paymentId: "other", status: "sent" } };
  const partial = (extra) => exactQ({ status: "failed", outcome: "failed_partial", refundId: "rf_q", settlement: { kind: "failed_partial", terms: "exact-1", refundYocto: "40" }, ...extra });
  const seconds = (ms) => Math.floor(ms / 1000);
  // [label, record, reason under pre-fixes, reason under post-fixes (null: clear)]
  const cases = [
    ["a quote entry that is text", "paid", "quote record not readable", "quote record not readable"],
    ["a quote entry that is null", null, "quote record not readable", "quote record not readable"],
    ["a quote entry that is a list", [{ status: "paid" }], "quote record not readable", "quote record not readable"],
    ["a quote entry that is a number", 5, "quote record not readable", "quote record not readable"],
    // In seconds, a run that ended a minute ago reads as 1970: it would clear a window still open.
    ["failed_partial, finishedAt in epoch seconds", partial({ finishedAt: seconds(NOW - 60_000) }),
      "failed_partial with no readable end time", "failed_partial with no readable end time"],
    ["failed_partial, stored outputs' expiry in epoch seconds", partial({ finishedAt: old, partial: { count: 1, resultRef: { expiresAt: seconds(NOW + 60_000) } } }),
      "failed_partial with no readable end time", "failed_partial with no readable end time"],
    ["failed_partial, finishedAt not a whole number", partial({ finishedAt: old + 0.5 }), "failed_partial with no readable end time", "failed_partial with no readable end time"],
    ["exact-1, refundId names another payment's sent refund", exactQ({ status: "failed", outcome: "run_failed", refundId: "rf_other", finishedAt: old }),
      "exact-1 refund record of another payment", "exact-1 refund record of another payment"],
    ["deposit-1, refundId names another payment's sent refund", { status: "failed", outcome: "run_failed", paidYocto: "5", payTx: "t", refundId: "rf_other", finishedAt: old },
      "any terms: refund record of another payment", null],
    // Only exact-1 writes a settlement that names its terms: such a record is exact-1's whatever its own terms say.
    ["settlement says exact-1, record names no terms", { status: "settled", outcome: "succeeded", paidYocto: "5", payTx: "t", refundId: "rf_q", finishedAt: old,
      settlement: { terms: "exact-1", refundYocto: "1" } }, "exact-1 settlement terms differ from the quote's", "exact-1 settlement terms differ from the quote's"],
    ["settlement says exact-1, record says deposit-1", { terms: "deposit-1", status: "settled", outcome: "succeeded", paidYocto: "5", payTx: "t", refundId: "rf_q", finishedAt: old,
      settlement: { terms: "exact-1", refundYocto: "1" } }, "exact-1 settlement terms differ from the quote's", "exact-1 settlement terms differ from the quote's"],
  ];
  for (const [label, q, pre, post] of cases) {
    const state = ledger({ q }, { refunds });
    const a = rollbackCheck(state, { now: NOW }), b = rollbackCheck(state, { now: NOW, target: "post-fixes" });
    assert.equal(a.blocking.length, 1, `${label} (pre-fixes)`);
    assert.deepEqual([a.blocking[0].reason, a.blocking[0].count, a.blocking[0].ids], [pre, 1, ["q"]], `${label} (pre-fixes)`);
    assert.equal(b.blocking.length, post ? 1 : 0, `${label} (post-fixes)`);
    if (post) assert.deepEqual([b.blocking[0].reason, b.blocking[0].count, b.blocking[0].ids], [post, 1, ["q"]], `${label} (post-fixes)`);
  }
  // The same records as the server writes them pass both targets: whole epoch milliseconds, their own
  // refund, and an exact-1 settlement on an exact-1 record.
  const clear = ledger({
    q: partial({ finishedAt: old, partial: { count: 1, resultRef: { expiresAt: old + 1 } } }),
    other: { terms: "exact-1", status: "settled", outcome: "succeeded", paidYocto: "5", payTx: "t", refundId: "rf_other", finishedAt: old,
      settlement: { terms: "exact-1", refundYocto: "1" } },
  }, { refunds });
  assert.deepEqual([rollbackCheck(clear, { now: NOW }).blocking, rollbackCheck(clear, { now: NOW, target: "post-fixes" }).blocking], [[], []]);
  // A quote entry that is not a record is never skipped: the ledger is refused beside closed records too.
  const odd = rollbackCheck(ledger({ q: "paid", ok: exactQ({ status: "expired", paidYocto: undefined, payTx: undefined }) }), { now: NOW, target: "post-fixes" });
  assert.deepEqual([odd.ok, odd.blocking.map((x) => x.reason)], [false, ["quote record not readable"]]);
});

test("a ledger whose shape the server's own loader refuses is unreadable (exit 2), never clear: a list of refunds or quotes, a missing table (S4 close repair 2)", async () => {
  const old = NOW - PARTIAL_REPLAY_MS - 1;
  const closed = exactQ({ status: "failed", outcome: "run_failed", refundId: "rf_q", finishedAt: old });
  const shapes = [
    // Every binary's loader (near/ledger.mjs openNearLedger) refuses these and does not start.
    ["refunds is a list", { ...ledger({ q: closed }), refunds: [{ id: "rf_q", paymentId: "q", status: "sent" }] }],
    ["quotes is a list", { ...ledger({}), quotes: [closed] }],
    ["consumedTx is a list", { ...ledger({ q: closed }, { refunds: { rf_q: { id: "rf_q", paymentId: "q", status: "sent" } } }), consumedTx: [] }],
    ["refunds missing", (({ refunds, ...rest }) => rest)(ledger({ q: closed }))],
    ["consumedTx missing", (({ consumedTx, ...rest }) => rest)(ledger({}))],
    ["refunds is null", { ...ledger({}), refunds: null }],
    ["payouts is a list", { ...ledger({}), payouts: [] }],
    ["meta is a list", { ...ledger({}), meta: [] }],
    ["no network", { ...ledger({}), network: undefined }],
    ["no merchant", { ...ledger({}), merchant: 7 }],
    ["the state is a list", [ledger({})]],
  ];
  for (const [label, state] of shapes) {
    for (const target of ["pre-fixes", "post-fixes"]) {
      assert.throws(() => rollbackCheck(state, { now: NOW, target }), /not a NEAR ledger/, `${label} (${target})`);
    }
  }
  // The same ledger with its tables as the server writes them is clear; payouts and meta may be absent.
  const good = ledger({ q: closed }, { refunds: { rf_q: { id: "rf_q", paymentId: "q", status: "sent" } } });
  assert.equal(rollbackCheck(good, { now: NOW }).ok, true);
  const { payouts, meta, ...bare } = good;
  assert.equal(rollbackCheck(bare, { now: NOW }).ok, true);
  // The command line answers exit 2, not 0.
  const dir = await mkdtemp(join(tmpdir(), "rollback-check-shape-"));
  const file = join(dir, "near-state.json");
  await writeFile(file, JSON.stringify(shapes[0][1]));
  const r = spawnSync(process.execPath, [SCRIPT, "--state", file], { encoding: "utf8", timeout: 30_000 });
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /not a NEAR ledger/);
  assert.equal(r.stdout, "");
});

// ---- --nanusd (stage S7): the NanoUSD door's store, before a release whose door kept its state in memory ----

// A drained door's meta: its last receive an hour ago, and a later count of what is receivable, 0.
const DRAINED = { lastReceiveAt: NOW - 3_600_000, drain: { checkedAt: NOW - 3_000_000, receivable: 0 } };
const doorStore = (quotes, { sends = {}, blocks = {}, meta = DRAINED } = {}) => ({ v: 1, kind: "nanusd-door", owner: { network: "NanUSD", merchant: "usd_m" },
  tables: { quotes, refs: {}, sends, strays: {}, blocks }, meta });
const doorQ = (id, extra) => ({ id, status: "settled", tool: "run_noodle", depositAtomic: "1000", createdMs: NOW - 7_200_000, expiresMs: NOW - 5_400_000, ...extra });

test("--nanusd refuses while the door holds a quote or money an older door would forget, and passes when it holds none", () => {
  const paid = { ref: "R", payer: "usd_p", amountAtomic: "1000" };
  const cases = [
    ["pending", doorQ("q", { status: "pending", expiresMs: NOW + 60_000 }), {}, {}, "quote pending (a payment could still arrive)"],
    ["paid", doorQ("q", { status: "paid", payment: paid }), {}, {}, "quote paid, not run or refunded"],
    ["running", doorQ("q", { status: "running", payment: paid }), {}, {}, "quote running"],
    ["expired within the late window", doorQ("q", { status: "expired", expiresMs: NOW - 1000 }), {}, {}, "quote expired less than 24 hours ago (a late payment is refunded by this release only)"],
    ["expired, time in seconds", doorQ("q", { status: "expired", expiresMs: Math.floor(NOW / 1000) }), {}, {}, "quote expired less than 24 hours ago (a late payment is refunded by this release only)"],
    ["failed, refund not recorded", doorQ("q", { status: "failed", outcome: "run_failed", payment: paid }), {}, {}, "quote owed a refund not yet recorded"],
    ["refund owed, not sent", doorQ("q", { status: "failed", outcome: "run_failed", payment: paid, refundId: "q:refund" }),
      { q: { quoteId: "q", status: "owed", amountAtomic: "1000" } }, {}, "send (refund or change) not yet sent"],
    ["wallet block not published", doorQ("q", { status: "settled", payment: paid, refundId: "q:refund" }),
      { q: { quoteId: "q", status: "sent", amountAtomic: "10" } }, { "q:refund": { hash: "H", done: false } }, "wallet block prepared, not yet published"],
    ["a status the door does not write", doorQ("q", { status: "Paid" }), {}, {}, "quote status not known"],
  ];
  for (const [label, q, sends, blocks, reason] of cases) {
    const r = nanusdRollbackCheck(doorStore({ q }, { sends, blocks }), { now: NOW });
    assert.equal(r.ok, false, label);
    assert.deepEqual(r.blocking.map((b) => [b.reason, b.count]), [[reason, 1]], label);
  }
  const clear = doorStore({
    a: doorQ("a", { status: "settled", payment: paid, refundId: "a:refund" }),
    b: doorQ("b", { status: "failed", outcome: "run_failed", payment: paid, refundId: "b:refund" }),
    c: doorQ("c", { status: "expired", expiresMs: NOW - NANUSD_LATE_PAYMENT_MS - 1 }),
    d: doorQ("d", { status: "rejected", outcome: "late_payment", payment: paid, refundId: "d:refund" }),
  }, { sends: { a: { quoteId: "a", status: "sent" }, b: { quoteId: "b", status: "sent" }, d: { quoteId: "d", status: "sent" } },
    blocks: { "a:refund": { hash: "H", done: true } } });
  const r = nanusdRollbackCheck(clear, { now: NOW });
  assert.equal(r.ok, true, JSON.stringify(r.blocking));
  assert.equal(r.quotes, 4);
  // A transfer an older door would match by amount alone: one still receivable, or one received within
  // its 40-minute history (45 with the clocks' margin). Only a draining door's count, made after its
  // last receive, says none is left.
  const metaCases = [
    ["never drained", {}, "no count of receivable transfers by a draining door since its last receive (an older door would match any left by amount)"],
    ["transfers left", { ...DRAINED, drain: { checkedAt: NOW - 60_000, receivable: 2 } },
      "transfers still receivable on the merchant account (2 at the draining door's last count; an older door would match them by amount)"],
    ["counted before the last receive", { lastReceiveAt: NOW - 3_600_000, drain: { checkedAt: NOW - 7_200_000, receivable: 0 } },
      "no count of receivable transfers by a draining door since its last receive (an older door would match any left by amount)"],
    ["received 44 minutes ago", { lastReceiveAt: NOW - 44 * 60_000, drain: { checkedAt: NOW - 60_000, receivable: 0 } },
      "a transfer was received less than 45 minutes ago (an older door matches received transfers that recent by amount)"],
    ["a count in seconds", { drain: { checkedAt: Math.floor(NOW / 1000), receivable: 0 } },
      "no count of receivable transfers by a draining door since its last receive (an older door would match any left by amount)"],
  ];
  for (const [label, meta, reason] of metaCases) {
    const m = nanusdRollbackCheck({ ...clear, meta }, { now: NOW });
    assert.equal(m.ok, false, label);
    assert.deepEqual(m.blocking.map((b) => [b.reason, b.count]), [[reason, 1]], label);
  }
  assert.equal(nanusdRollbackCheck({ ...clear, meta: { lastReceiveAt: NOW - 46 * 60_000, drain: { checkedAt: NOW - 60_000, receivable: 0 } } }, { now: NOW }).ok, true,
    "46 minutes after the last receive");
  assert.equal(nanusdRollbackCheck({ ...clear, meta: { drain: { checkedAt: NOW - 60_000, receivable: 0 } } }, { now: NOW }).ok, true, "a door that never received");
  const unreadable = nanusdRollbackCheck({ ...clear, meta: { ...DRAINED, lastReceiveAt: "yesterday" } }, { now: NOW });
  assert.equal(unreadable.ok, false);
  assert.ok(unreadable.blocking.some((b) => b.reason === "the door's last receive time is not readable"));
  // A store this check cannot read is not clear.
  assert.throws(() => nanusdRollbackCheck({ v: 1, kind: "other", tables: {} }), /not a NanoUSD door store/);
  assert.throws(() => nanusdRollbackCheck({ ...clear, v: 2 }), /does not read/);
  assert.throws(() => nanusdRollbackCheck({ ...clear, tables: { ...clear.tables, quotes: [] } }), /not a table/);
});

test("--nanusd on the command line reads <out>/nanusd-door.json: exit 1 refused, 0 clear, 2 missing or unreadable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rollback-nanusd-"));
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", timeout: 30_000 });
  const missing = run("--nanusd", "--out", dir);
  assert.equal(missing.status, 2, missing.stderr);
  assert.match(missing.stderr, /no NanoUSD door store/);
  assert.equal(run("--nanusd", "--out", dir, "--allow-missing").status, 0);
  const file = join(dir, "nanusd-door.json");
  await writeFile(file, JSON.stringify(doorStore({ q: doorQ("q", { status: "paid", payment: { ref: "R", payer: "usd_p", amountAtomic: "1" } }) })));
  const before = await readFile(file, "utf8");
  const refused = run("--nanusd", "--out", dir);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stdout, /REFUSED/);
  assert.match(refused.stdout, /NANOODLE_NANUSD_ENABLED=drain/);
  assert.match(refused.stdout, /quote paid, not run or refunded: 1 \(q\)/);
  assert.equal(await readFile(file, "utf8"), before, "it never writes");
  await writeFile(file, JSON.stringify(doorStore({})));
  const clear = run("--nanusd", "--state", file, "--json");
  assert.equal(clear.status, 0, clear.stderr);
  assert.equal(JSON.parse(clear.stdout).ok, true);
  await writeFile(file, "{ torn");
  assert.equal(run("--nanusd", "--out", dir).status, 2);
  assert.equal(run("--nanusd", "--nano", "--out", dir).status, 2, "one file at a time");
  assert.equal(run("--nanusd", "--target", "post-fixes", "--out", dir).status, 2);
});
