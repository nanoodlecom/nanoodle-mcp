#!/usr/bin/env node
/**
 * Read-only check before running an older binary over this server's NEAR
 * ledger (design 5.5, stage S4). It never opens the ledger for writing,
 * sends, signs or retries anything.
 *
 *   node scripts/rollback-check.mjs --out <dir>                  (reads <dir>/near-state.json)
 *   node scripts/rollback-check.mjs --state <near-state.json>
 *     [--target pre-fixes | post-fixes] [--allow-missing] [--json]
 *   node scripts/rollback-check.mjs --nano (--out <dir> | --state <gate-state.json>) [--allow-missing] [--json]
 *   node scripts/rollback-check.mjs --nanusd (--out <dir> | --state <nanusd-door.json>) [--allow-missing] [--json]
 *
 * --out and --state both name the file to read; given both, the last one wins.
 *
 * Which binary is being rolled back to decides what must be closed first:
 *
 *   --target pre-fixes (the default): 4cfe6b6 or older, a release from before
 *     the payment fixes this release carries. It cannot read the argument
 *     binding this release writes into every quote, deposit-1 included: it
 *     refuses every call and replay of such a quote ("issued for a different
 *     call"), never runs it and never refunds it. A paid one then waits paid,
 *     or is pruned after it expires with nobody refunding it. So it must not
 *     run while any quote of any terms is pending, paid or running, owed a
 *     refund, or holds a refund not yet sent.
 *   --target post-fixes: a release with those fixes (and possibly the sale
 *     core) but older than the failed_partial settlement. It settles
 *     deposit-1 quotes as this release does, but reads an exact-1 record as
 *     deposit-1 terms: it bills an inexact success at the estimate, marks a
 *     failed run that stopped before its refund as succeeded, and replays a
 *     failed_partial run without its outputs. So it must not run while any
 *     exact-1 record can still reach it.
 *
 * For either target, set NANOODLE_SALE_TERMS=deposit-1 first (new quotes go
 * back to deposit-1), wait, and run this until it passes. It refuses (exit 1)
 * while any exact-1 record (or one naming terms this check does not know) is
 * pending, paid or running, is owed a refund (failed or rejected with none
 * recorded, or a refund not yet sent), or is a failed_partial whose outputs
 * can still be replayed (24 hours, or as long as their stored text is kept);
 * and, for pre-fixes, while a quote of any terms is open as above. A record it
 * cannot read with certainty is treated as open, never as clear: a quote entry
 * that is not a record (for every target), a status this server does not
 * write ("Paid"), a refundId with no refund record or with another payment's,
 * a settlement on other terms than its record's (an exact-1 settlement on a
 * record that does not say exact-1, which also counts as exact-1), or a
 * failed_partial whose end time (or stored outputs' expiry) is not epoch
 * milliseconds (text, or seconds, which would read as long past). The server
 * never writes those; a hand-edited or damaged ledger can.
 *
 * --nano checks the Nano rail's gate-state.json instead, before going back to
 * a release from before custom graphs were sold for Nano (NANOODLE_CUSTOM_RAILS,
 * stage S6). Such a binary does not sell run_noodle for Nano: it drops a
 * quote's sale record, refuses its run, and never refunds a paid one that did
 * not run (a quote paid after the rollback would wait paid, or be pruned). So
 * it must not run while any run_noodle quote is pending, paid and not yet run
 * or refunded, running, or owed a send (its refund or its change). Unset
 * NANOODLE_CUSTOM_RAILS first: new quotes stop, and a paid one is refunded in
 * full at its run deadline, never run. Saved tools' quotes are left out:
 * every release reads them alike.
 *
 * --nanusd checks the NanoUSD door's store, nanusd-door.json (src/sale/json-store.mjs,
 * stage S7), before going back to a release whose door kept its quotes, payment
 * references and owed refunds in memory. Such a binary never reads this file: a
 * quote it holds is forgotten, a payment to it never run or refunded, a refund not
 * yet sent never sent. It also matches a payment by its amount alone, against
 * every transfer still receivable on the merchant account and every one received
 * in the last 40 minutes, and restarts its tags at the first: a transfer that
 * already paid a quote here would pay a new caller's quote of the same amount
 * there. So it must not run while any door quote is pending, paid, running,
 * expired less than 24 hours ago with no payment (a late payment is refunded by
 * this release only), owed a refund not yet recorded, or owed a send not yet sent,
 * or while the door's wallet holds a block it prepared and has not published; nor
 * until a draining door has received every transfer on the account (its last
 * count of those still receivable, recorded in the store, is 0 and is newer than
 * its last receive), and its last receive is more than 45 minutes old.
 * Start the server with NANOODLE_NANUSD_ENABLED=drain first: the door then settles
 * and refunds what it holds, quotes nothing new and receives every transfer it has
 * seen. Then wait, and run this until it passes. A record it cannot read, or a
 * status the door does not write, counts as open. Transfers received by another
 * wallet that holds the merchant's seed are not seen here: do not open one.
 *
 * Exit codes: 0 the ledger is clear for the target; 1 refused; 2 the ledger
 * could not be read, or is not there. A ledger whose shape the server's own
 * loader refuses (quotes, consumedTx or refunds missing or not a plain object,
 * a list included; payouts or meta, when present, not one; no network or
 * merchant) is unreadable, exit 2: no binary would open it. A missing ledger is not taken as clear:
 * a mistyped --out or --state would otherwise pass while the real ledger
 * holds open quotes. Only --allow-missing (a server that never ran NEAR)
 * turns a missing file into exit 0.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** How long a failed_partial run's outputs can be replayed (near/ledger.mjs SETTLED_NEAR_QUOTE_RETENTION_MS). */
export const PARTIAL_REPLAY_MS = 86_400_000;
/** The binaries a rollback can go back to (see above); the first is the default. */
export const TARGETS = Object.freeze(["pre-fixes", "post-fixes"]);
/** At most this many record ids are named per reason; the counts are always whole. */
const NAMED = 20;
/** Refund states still on their way out (near/refunds.mjs): queued or signed, not yet final. */
const IN_FLIGHT = new Set(["queued", "signed"]);
/** The statuses this server writes for a quote (near/ledger.mjs); any other is read as open. */
const QUOTE_STATUSES = new Set(["pending", "paid", "running", "settled", "failed", "expired", "rejected"]);
/**
 * A time as this server writes it: whole epoch milliseconds (Date.now()), from 2001-09-09 on and
 * below 1e14 (the year 5138). Seconds (1.7e9) would read as a time long past and clear a window
 * still open; microseconds, as one far ahead.
 */
const epochMs = (v) => Number.isSafeInteger(v) && v >= 1e12 && v < 1e14;
/** An object that is not a list, as the ledger loader reads its tables. */
const plainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Decide from a NEAR ledger snapshot. Pure.
 * @param {object} state  a near-state.json v1 snapshot
 * @param {{ now?: number, target?: "pre-fixes"|"post-fixes" }} [o]
 * @returns {{ ok: boolean, target: string, saleTermsSeen: string|null, exact: number, blocking: Array<{ reason, count, ids }>, openAnyTerms: number }}
 */
export function rollbackCheck(state, { now = Date.now(), target = TARGETS[0] } = {}) {
  if (!TARGETS.includes(target)) throw new TypeError(`unknown rollback target ${JSON.stringify(String(target).slice(0, 40))}; use ${TARGETS.join(" or ")}`);
  // The shape every binary's ledger loader requires (near/ledger.mjs openNearLedger, 4cfe6b6 and since):
  // a file it would refuse to open (a list where a record table belongs, a missing table) is not clear
  // to roll back to, whatever its records say.
  if (!plainObject(state) || state.v !== 1 || typeof state.network !== "string" || typeof state.merchant !== "string"
    || !plainObject(state.quotes) || !plainObject(state.consumedTx) || !plainObject(state.refunds)
    || (state.payouts !== undefined && !plainObject(state.payouts)) || (state.meta !== undefined && !plainObject(state.meta))) {
    throw new Error("not a NEAR ledger (near-state.json v1)");
  }
  const refunds = Object.values(state.refunds);
  // A quote names its refund by the refund record's id (near/refunds.mjs); refund records are never pruned.
  const refundById = new Map();
  for (const r of refunds) if (r && typeof r.id === "string") refundById.set(r.id, r);
  const reasons = new Map();
  const block = (reason, id) => {
    const r = reasons.get(reason) ?? { reason, count: 0, ids: [] };
    r.count++;
    if (r.ids.length < NAMED) r.ids.push(id);
    reasons.set(reason, r);
  };
  const anyTerms = target === "pre-fixes";
  let exact = 0, openAnyTerms = 0;
  for (const [id, q] of Object.entries(state.quotes)) {
    // A quote entry that is not a record cannot show it is closed, whatever its terms: it blocks every target.
    if (!q || typeof q !== "object" || Array.isArray(q)) { block("quote record not readable", id); continue; }
    const open = ["pending", "paid", "running"].includes(q.status);
    if (open) openAnyTerms++;
    // Terms this check does not know (a hand edit, a later release's) get the strictest rules, as exact-1,
    // and so does a failed_partial record whatever its terms say (only exact-1 settles one), and one
    // whose settlement names exact-1 (only exact-1 writes that).
    const failedPartial = q.outcome === "failed_partial" || q.settlement?.kind === "failed_partial";
    const isExact = (q.terms != null && q.terms !== "deposit-1") || failedPartial || q.settlement?.terms != null;
    if (isExact) exact++;
    // An exact-1 record names its own reason; any other record blocks only a binary from before the fixes.
    if (!isExact && !anyTerms) continue;
    const kind = isExact ? "exact-1" : "any terms:";
    if (open) { block(`${kind} quote ${q.status}`, id); continue; }
    // Unreadable is not clear: a status this server never writes, a refund that cannot be found or
    // that is another payment's, or a settlement on other terms than the record's.
    if (!QUOTE_STATUSES.has(q.status)) { block(`${kind} quote status not known`, id); continue; }
    if (q.refundId != null && !refundById.has(q.refundId)) { block(`${kind} refund record missing`, id); continue; }
    if (q.refundId != null && refundById.get(q.refundId).paymentId !== id) { block(`${kind} refund record of another payment`, id); continue; }
    if (q.settlement?.terms != null && q.settlement.terms !== q.terms) { block(`${kind} settlement terms differ from the quote's`, id); continue; }
    const paid = q.paidYocto != null || q.payTx != null;
    if (["failed", "rejected"].includes(q.status) && paid && !q.refundId && !q.refundWaived) { block(`${kind} refund not recorded`, id); continue; }
    const settled = q.status === "settled" && q.settlement && !q.refundId && !q.refundWaived;
    if (settled) { block(`${kind} change not recorded`, id); continue; }
    const refund = q.refundId != null ? refundById.get(q.refundId) : null;
    if (isExact) {
      if (refund && refund.status !== "sent") { block("exact-1 refund not sent", id); continue; }
      // The outputs replay for 24 hours from the run's end, or for as long as their stored text says it is kept.
      // An end time or expiry that is not epoch milliseconds (text, or seconds read as a time long past)
      // cannot show the window has passed.
      const keptUntil = q.partial?.resultRef?.expiresAt;
      if (failedPartial && (!epochMs(q.finishedAt) || (q.partial?.resultRef != null && !epochMs(keptUntil)))) {
        block("failed_partial with no readable end time", id);
      } else if (failedPartial && (now - q.finishedAt < PARTIAL_REPLAY_MS || (keptUntil != null && now < keptUntil))) {
        block("failed_partial outputs within their 24-hour replay window", id);
      }
    } else if (refund && IN_FLIGHT.has(refund.status)) {
      block("any terms: refund not sent", id);
    }
  }
  const seen = state.meta && typeof state.meta === "object" && typeof state.meta.saleTermsSeen === "string" ? state.meta.saleTermsSeen : null;
  const blocking = [...reasons.values()];
  return { ok: blocking.length === 0, target, saleTermsSeen: seen, exact, blocking, openAnyTerms };
}

/** The tool a custom-graph quote is for (gate.mjs, NANOODLE_CUSTOM_RAILS=nano). */
const RUN_NOODLE = "run_noodle";
/** The statuses gate.mjs writes for a quote; any other is read as open. */
const NANO_STATUSES = new Set(["pending", "paid", "consumed", "expired", "refunded"]);

/**
 * Decide from a Nano gate-state.json snapshot (--nano). Pure.
 * @param {object} state  a gate-state.json v2 snapshot
 * @returns {{ ok: boolean, target: "pre-custom-nano", custom: number, blocking: Array<{ reason, count, ids }> }}
 */
export function nanoRollbackCheck(state) {
  // The shape gate.mjs's own loader requires: a file it would refuse is not clear to roll back to.
  if (!plainObject(state) || !Array.isArray(state.quotes) || !Array.isArray(state.owed)) throw new Error("not a Nano gate state (gate-state.json)");
  const reasons = new Map();
  const block = (reason, id) => {
    const r = reasons.get(reason) ?? { reason, count: 0, ids: [] };
    r.count++;
    if (r.ids.length < NAMED) r.ids.push(id);
    reasons.set(reason, r);
  };
  const owedFor = new Set(state.owed.map((o) => o?.fields?.paymentId).filter((id) => typeof id === "string"));
  let custom = 0;
  for (const [i, q] of state.quotes.entries()) {
    if (!plainObject(q)) { block("quote record not readable", `#${i}`); continue; }
    if (q.tool !== RUN_NOODLE && q.sale == null) continue;
    custom++;
    const id = typeof q.id === "string" ? q.id : `#${i}`;
    if (!NANO_STATUSES.has(q.status)) { block("custom quote status not known", id); continue; }
    if (q.status === "pending") { block("custom quote pending (a payment could still arrive)", id); continue; }
    // Running: claimed, its outcome not written. A restart refunds it; an older binary would too, but only
    // this release's words say why. Paid and not run or refunded: an older binary would keep it.
    const finished = q.settled === true || (typeof q.error === "string" && q.error.length > 0);
    if (["paid", "consumed"].includes(q.status) && !finished) {
      block(q.status === "consumed" && Number.isSafeInteger(q.runDeadlineAt) ? "custom quote running" : "custom quote paid, not run or refunded", id);
      continue;
    }
    if (owedFor.has(id)) block("custom quote owed a send (refund or change) not yet sent", id);
  }
  const blocking = [...reasons.values()];
  return { ok: blocking.length === 0, target: "pre-custom-nano", custom, blocking };
}

/** The statuses the NanoUSD door writes for a quote (src/pay/route-core.mjs, the sale core); any other is read as open. */
const NANUSD_STATUSES = new Set(["pending", "paid", "running", "settled", "failed", "rejected", "expired"]);
/** How long the door refunds a payment that came after its quote expired (route-core.mjs LATE_PAYMENT_MS). */
export const NANUSD_LATE_PAYMENT_MS = 86_400_000;
/** The store versions this check reads (json-store.mjs JSON_STORE_VERSION). */
const NANUSD_STORE_VERSIONS = new Set([1]);
/**
 * How long after the door's last receive a release before stage S7 could still
 * match that transfer: its history walk reaches back 40 minutes (its adapter's
 * HISTORY_WINDOW_MS), plus five for the node's clock and this one's.
 */
export const NANUSD_PRE_STORE_HISTORY_MS = 45 * 60 * 1000;

/**
 * Decide from a NanoUSD door store snapshot (--nanusd). Pure.
 * @param {object} state  a nanusd-door.json store
 * @param {{ now?: number }} [o]
 * @returns {{ ok: boolean, target: "pre-store-nanusd", quotes: number, blocking: Array<{ reason, count, ids }> }}
 */
export function nanusdRollbackCheck(state, { now = Date.now() } = {}) {
  // The shape the door's own store refuses to open otherwise: such a file is not clear either.
  if (!plainObject(state) || state.kind !== "nanusd-door" || !plainObject(state.tables)) throw new Error("not a NanoUSD door store (nanusd-door.json)");
  if (!NANUSD_STORE_VERSIONS.has(state.v)) throw new Error(`a NanoUSD door store of version ${JSON.stringify(state.v)}, which this check does not read`);
  const table = (name) => {
    const t = state.tables[name];
    if (t === undefined) return [];
    if (!plainObject(t)) throw new Error(`the door store's ${name} table is not a table`);
    return Object.entries(t);
  };
  const reasons = new Map();
  const block = (reason, id) => {
    const r = reasons.get(reason) ?? { reason, count: 0, ids: [] };
    r.count++;
    if (r.ids.length < NAMED) r.ids.push(id);
    reasons.set(reason, r);
  };
  const quotes = table("quotes");
  for (const [key, q] of quotes) {
    if (!plainObject(q)) { block("quote record not readable", key); continue; }
    const id = typeof q.id === "string" ? q.id : key;
    if (!NANUSD_STATUSES.has(q.status)) { block("quote status not known", id); continue; }
    if (q.status === "pending") { block("quote pending (a payment could still arrive)", id); continue; }
    if (q.status === "paid") { block("quote paid, not run or refunded", id); continue; }
    if (q.status === "running") { block("quote running", id); continue; }
    if (q.status === "expired" && !q.payment) {
      // A time the door did not write (text, seconds) reads as a window still open.
      if (!epochMs(q.expiresMs) || now <= q.expiresMs + NANUSD_LATE_PAYMENT_MS) block("quote expired less than 24 hours ago (a late payment is refunded by this release only)", id);
      continue;
    }
    if (q.payment && q.status !== "settled" && !q.refundId && q.refundWaived !== true) block("quote owed a refund not yet recorded", id);
  }
  for (const [key, e] of table("sends")) {
    if (!plainObject(e)) { block("send record not readable", key); continue; }
    if (e.status !== "sent" && e.status !== "none") block("send (refund or change) not yet sent", typeof e.quoteId === "string" ? e.quoteId : key);
  }
  for (const [key, e] of table("blocks")) {
    if (!plainObject(e)) { block("wallet block record not readable", key); continue; }
    if (e.hash && e.done !== true) block("wallet block prepared, not yet published", key);
  }
  // Transfers an older door would match by amount: none still receivable (a draining door's
  // count, made after its last receive), and none received within its history window.
  const meta = plainObject(state.meta) ? state.meta : {};
  const last = meta.lastReceiveAt === undefined ? null : meta.lastReceiveAt;
  if (last !== null && !epochMs(last)) block("the door's last receive time is not readable", "meta.lastReceiveAt");
  const drain = meta.drain;
  if (!plainObject(drain) || !epochMs(drain.checkedAt) || drain.receivable !== 0 || (epochMs(last) && drain.checkedAt < last)) {
    block(plainObject(drain) && Number.isSafeInteger(drain.receivable) && drain.receivable > 0
      ? `transfers still receivable on the merchant account (${drain.receivable} at the draining door's last count; an older door would match them by amount)`
      : "no count of receivable transfers by a draining door since its last receive (an older door would match any left by amount)", "meta.drain");
  }
  if (epochMs(last) && now <= last + NANUSD_PRE_STORE_HISTORY_MS) {
    block(`a transfer was received less than ${NANUSD_PRE_STORE_HISTORY_MS / 60_000} minutes ago (an older door matches received transfers that recent by amount)`, "meta.lastReceiveAt");
  }
  const blocking = [...reasons.values()];
  return { ok: blocking.length === 0, target: "pre-store-nanusd", quotes: quotes.length, blocking };
}

function nanusdReport(r) {
  const lines = [`Target: a release whose NanoUSD door kept its state in memory (before stage S7). Door quotes on record: ${r.quotes}`];
  if (r.ok) lines.push("OK: no door quote is pending, paid, running, recently expired or owed money, the door's wallet has nothing unpublished, and the draining door left no transfer an older door could match. Stop the server before starting the older release.");
  else {
    lines.push("REFUSED: the door still holds quotes or money, or transfers an older door would match by amount. Restart with NANOODLE_NANUSD_ENABLED=drain (it settles and refunds what it holds, quotes nothing new and receives every transfer it has seen), wait, and run this again.");
    for (const b of r.blocking) lines.push(`  - ${b.reason}: ${b.count}${b.ids.length ? ` (${b.ids.join(", ")}${b.count > b.ids.length ? ", …" : ""})` : ""}`);
  }
  return lines.join("\n");
}

function nanoReport(r) {
  const lines = [`Target: a release from before custom graphs were sold for Nano (NANOODLE_CUSTOM_RAILS). run_noodle quotes: ${r.custom}`];
  if (r.ok) lines.push("OK: no run_noodle quote is pending, paid and not yet run or refunded, running, or owed a send.");
  else {
    lines.push("REFUSED: run_noodle quotes are still open or owed money. Unset NANOODLE_CUSTOM_RAILS and restart (new quotes stop; a paid one is refunded in full at its run deadline), wait, and run this again.");
    for (const b of r.blocking) lines.push(`  - ${b.reason}: ${b.count}${b.ids.length ? ` (${b.ids.join(", ")}${b.count > b.ids.length ? ", …" : ""})` : ""}`);
  }
  return lines.join("\n");
}

const TARGET_WORDS = {
  "pre-fixes": "a release from before this release's payment fixes (4cfe6b6 or older)",
  "post-fixes": "a release with the payment fixes but older than the failed_partial settlement",
};

function report(r) {
  const lines = [];
  lines.push(`Target: ${r.target}, ${TARGET_WORDS[r.target]}.`);
  lines.push(`saleTermsSeen: ${r.saleTermsSeen ?? "none (this ledger never quoted exact-1)"}; exact-1 records: ${r.exact}`);
  if (r.ok) {
    lines.push(r.target === "pre-fixes"
      ? "OK: no quote of any terms is open, owed a refund or waiting on one, and no exact-1 record can still reach an older binary."
      : "OK: no exact-1 record can still reach an older binary. Rolling back below the failed_partial release is safe for exact-1 records.");
  } else {
    lines.push(r.target === "pre-fixes"
      ? "REFUSED: quotes are still open or owed money. Keep NANOODLE_SALE_TERMS=deposit-1, let them settle, expire or be refunded, and run this again later."
      : "REFUSED: exact-1 records are still open. Keep NANOODLE_SALE_TERMS=deposit-1 and run this again later.");
    for (const b of r.blocking) lines.push(`  - ${b.reason}: ${b.count}${b.ids.length ? ` (${b.ids.join(", ")}${b.count > b.ids.length ? ", …" : ""})` : ""}`);
  }
  if (r.target === "post-fixes") {
    lines.push(r.openAnyTerms
      ? `Note: ${r.openAnyTerms} quote(s) of any terms are pending, paid or running. A release from before the payment fixes (4cfe6b6 or older) must not run until there are none: check it with --target pre-fixes.`
      : "No quote of any terms is pending, paid or running.");
  }
  return lines.join("\n");
}

const USAGE = "usage: rollback-check.mjs (--out <dir> | --state <near-state.json>) [--target pre-fixes|post-fixes] [--allow-missing] [--json]\n" +
  "       rollback-check.mjs --nano (--out <dir> | --state <gate-state.json>) [--allow-missing] [--json]\n" +
  "       rollback-check.mjs --nanusd (--out <dir> | --state <nanusd-door.json>) [--allow-missing] [--json]\n";

function main(argv) {
  let file = null, json = false, allowMissing = false, target = TARGETS[0], targetGiven = false;
  // --nano and --nanusd may come anywhere, so they are read first: they say which file --out names.
  const nano = argv.includes("--nano"), nanusd = argv.includes("--nanusd");
  if (nano && nanusd) { process.stderr.write(`--nano and --nanusd check different files; give one\n${USAGE}`); return 2; }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--nano" || argv[i] === "--nanusd") continue;
    // --state and --out both name the file to read: the last one given wins, as before --nano.
    if (argv[i] === "--state") file = argv[++i];
    else if (argv[i] === "--out") file = join(argv[++i] ?? "", nano ? "gate-state.json" : nanusd ? "nanusd-door.json" : "near-state.json");
    else if (argv[i] === "--json") json = true;
    else if (argv[i] === "--allow-missing") allowMissing = true;
    else if (argv[i] === "--target") { target = argv[++i]; targetGiven = true; }
    else { process.stderr.write(`unknown argument ${argv[i]}\n${USAGE}`); return 2; }
  }
  if (!file) { process.stderr.write(USAGE); return 2; }
  if (nano || nanusd) {
    if (targetGiven) { process.stderr.write(`--target applies to the NEAR ledger, not ${nano ? "--nano" : "--nanusd"}\n${USAGE}`); return 2; }
    return nano ? mainNano(file, { json, allowMissing }) : mainNanusd(file, { json, allowMissing });
  }
  if (!TARGETS.includes(target)) { process.stderr.write(`--target must be ${TARGETS.join(" or ")}\n${USAGE}`); return 2; }
  let text;
  try { text = readFileSync(file, "utf8"); } catch (e) {
    if (e?.code === "ENOENT" && allowMissing) {
      // The operator says this server never ran NEAR: there is no ledger for an older binary to misread.
      const r = { ok: true, target, missing: true, saleTermsSeen: null, exact: 0, blocking: [], openAnyTerms: 0 };
      process.stdout.write((json ? JSON.stringify(r) : `No NEAR ledger at ${file}; --allow-missing: this server never ran NEAR, so there is nothing to check.`) + "\n");
      return 0;
    }
    process.stderr.write(e?.code === "ENOENT"
      ? `rollback-check: no NEAR ledger at ${file}. Check --out or --state (the server's --out directory holds near-state.json); pass --allow-missing only for a server that never ran NEAR.\n`
      : `rollback-check: cannot read ${file}: ${e?.message || e}\n`);
    return 2;
  }
  let r;
  try { r = rollbackCheck(JSON.parse(text), { target }); } catch (e) {
    process.stderr.write(`rollback-check: cannot read ${file}: ${e?.message || e}\n`);
    return 2;
  }
  process.stdout.write((json ? JSON.stringify(r) : report(r)) + "\n");
  return r.ok ? 0 : 1;
}

function mainNano(file, { json, allowMissing }) {
  let text;
  try { text = readFileSync(file, "utf8"); } catch (e) {
    if (e?.code === "ENOENT" && allowMissing) {
      const r = { ok: true, target: "pre-custom-nano", missing: true, custom: 0, blocking: [] };
      process.stdout.write((json ? JSON.stringify(r) : `No Nano gate state at ${file}; --allow-missing: this server never ran the Nano rail, so there is nothing to check.`) + "\n");
      return 0;
    }
    process.stderr.write(e?.code === "ENOENT"
      ? `rollback-check: no Nano gate state at ${file}. Check --out or --state (the server's --out directory holds gate-state.json); pass --allow-missing only for a server that never ran the Nano rail.\n`
      : `rollback-check: cannot read ${file}: ${e?.message || e}\n`);
    return 2;
  }
  let r;
  try { r = nanoRollbackCheck(JSON.parse(text)); } catch (e) {
    process.stderr.write(`rollback-check: cannot read ${file}: ${e?.message || e}\n`);
    return 2;
  }
  process.stdout.write((json ? JSON.stringify(r) : nanoReport(r)) + "\n");
  return r.ok ? 0 : 1;
}

function mainNanusd(file, { json, allowMissing }) {
  let text;
  try { text = readFileSync(file, "utf8"); } catch (e) {
    if (e?.code === "ENOENT" && allowMissing) {
      const r = { ok: true, target: "pre-store-nanusd", missing: true, quotes: 0, blocking: [] };
      process.stdout.write((json ? JSON.stringify(r) : `No NanoUSD door store at ${file}; --allow-missing: this server never ran the NanoUSD door with its store, so there is nothing to check.`) + "\n");
      return 0;
    }
    process.stderr.write(e?.code === "ENOENT"
      ? `rollback-check: no NanoUSD door store at ${file}. Check --out or --state (the server's --out directory holds nanusd-door.json); pass --allow-missing only for a server whose NanoUSD rail never ran.\n`
      : `rollback-check: cannot read ${file}: ${e?.message || e}\n`);
    return 2;
  }
  let r;
  try { r = nanusdRollbackCheck(JSON.parse(text)); } catch (e) {
    process.stderr.write(`rollback-check: cannot read ${file}: ${e?.message || e}\n`);
    return 2;
  }
  process.stdout.write((json ? JSON.stringify(r) : nanusdReport(r)) + "\n");
  return r.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) process.exitCode = main(process.argv.slice(2));
