// Read-only accounting for probes and admission checks. Never opens a ledger,
// signs a transaction, retries an assignment, or returns customer content.
import { knownUsd, parseUsdNano } from "./usd.mjs";
import { nanoFundingCoverage, nanoQuoteClaim, nearCreatorCoverage, marketCreatorCoverage, nearRunFundingBudget } from "./funding-liabilities.mjs";
import { NEAR_OPERATING_RESERVE, nearRefundClaims, nearFundingNeed } from "./near/funding.mjs";
import { holdsNearQuoteAmount, nearPaymentWatchCoverage, PAYMENT_WATCH_META, RETAIN_NEAR_QUOTE_MS } from "./near/quote-capacity.mjs";
import { NANO_LATE_WATCH_MS, nanoQuoteNeedsHistory, readNanoPaymentHistory } from "./nano-payment-history.mjs";
import { creatorNanoTransferClaims, gateNanoTransferClaims, hasConflictingNanoTransferClaims } from "./nano-transfer-journal.mjs";
import { runFundingBudget } from "./run-funding.mjs";

const object = value => value && typeof value === "object" && !Array.isArray(value);
const U128_MAX = (1n << 128n) - 1n;
const RAW_PER_XNO = 10n ** 30n;
const NANO_EXECUTION_GRACE_MS = 5 * 60_000;
const PAID_FAILURE_WINDOW_MS = 30 * 60_000;
function amount(value) {
  if (typeof value !== "string" || !/^\d{1,39}$/.test(value) || BigInt(value) > U128_MAX) throw Error("invalid-state-amount");
  return BigInt(value);
}
function values(value) { if (!object(value)) throw Error("invalid-state-shape"); return Object.values(value); }
function marketAssignments(ledger) {
  if (ledger?.v !== 1 || !object(ledger.assignments)) throw Error("invalid-market-state");
  return values(ledger.assignments);
}
function marketReservationUsd(record) {
  if (!["running", "started", "starting"].includes(record.phase)) return 0;
  const usd = record.pricing?.depositUsd ?? record.budgetUsd;
  if (!(typeof usd === "number" && Number.isFinite(usd) && usd >= 0)) throw Error("invalid-market-reservation");
  return usd;
}

function overdueMarketWork(record, now, timeoutMs) {
  const rework = record.phase === "reworking" || (record.phase === "submitting" && record.reworkEpoch);
  if (rework) {
    // Older records only saved the rework's due date. Neither their original
    // hire time nor the previous paid run describes this delivery window.
    const deadline = Date.parse(record.reworkEpoch);
    if (deadline <= now) return true;
    const startedAt = record.reworkStartedAt ?? record.updatedAt;
    return Number.isFinite(startedAt) && now - startedAt > timeoutMs;
  }
  // A retry updates updatedAt even when the buyer is still waiting on the
  // first delivery or a refund. Use the immutable hire record when available.
  const startedAt = record.createdAt ?? record.runStartedAt ?? record.updatedAt;
  return Number.isFinite(startedAt) && now - startedAt > timeoutMs;
}

export function recentPaidWorkflowFailures({ nano, near, market = [] }, now = Date.now()) {
  const failures = { nano: 0, near: 0, usdc: 0, market: 0 };
  const recent = at => Number.isSafeInteger(at) && at <= now && now - at < PAID_FAILURE_WINDOW_MS;
  for (const quote of nano.quotes) {
    // Late deposits can also be refunded. A failed run retains a redacted
    // execution error and its finish time, including while the refund is owed.
    if ((quote.status === "consumed" || quote.status === "refunded") && !quote.settled
      && typeof quote.error === "string" && quote.error.length > 0 && recent(quote.completedAt)
      && Number.isSafeInteger(quote.paidAt) && quote.paidAt > 0 && quote.paidAt <= quote.completedAt) {
      failures.nano++;
    }
    // A custom graph sold for Nano (gate.mjs customWorkflows) that failed after billable steps ran
    // is settled failed_partial: charged their model cost, but still a failed run.
    if (quote.settled === true && quote.settleReceipt?.kind === "failed_partial" && recent(quote.completedAt)) failures.nano++;
  }
  for (const quote of values(near.quotes)) {
    // An exact-1 run that failed after billable steps ran (failed_partial) is charged their
    // model cost, but it is still a failed run.
    if (quote.status === "failed" && (quote.outcome === "run_failed" || quote.outcome === "failed_partial") && recent(quote.finishedAt)) {
      failures[quote.asset === "usdc" ? "usdc" : "near"]++;
    }
  }
  for (const ledger of market) {
    for (const record of marketAssignments(ledger)) {
      if (record.outcome === "run_failed" && recent(record.runFinishedAt)
        && Number.isSafeInteger(record.runStartedAt) && record.runStartedAt > 0 && record.runStartedAt <= record.runFinishedAt) {
        failures.market++;
      }
    }
  }
  return failures;
}

/** How far back the failed_partial share of one payer's exact-1 runs is counted. */
const PAYER_FAILURE_WINDOW_MS = 24 * 3_600_000;
/** At most this many distinct payers are counted; the rest are left out (the ledger keeps a day of quotes). */
const MAX_COUNTED_PAYERS = 10_000;

/**
 * Exact-1 sales (src/sale/terms.mjs) that point at an estimator bug or at
 * failures on purpose, as counts only (no payer, step or text):
 *   - seen: this ledger ever sold on exact-1 (meta saleTermsSeen, or any
 *     exact-1 record). Until then there is nothing to count, and
 *     operational-check leaves these checks out;
 *   - overruns: recent runs whose metered model cost passed the quote's
 *     estimate, the most its models were priced to cost;
 *   - limitStops: recent runs stopped at the quote's limit (settlement.limitHit,
 *     or absorbed.limitHit on a run refunded in full because this server could
 *     save none of a hosted workflow's or saved tool's outputs, or, before
 *     0.11, because none finished; such a run's absorbed
 *     model cost above the estimate counts as an overrun);
 *   - payersOverRatio: payers who in the last day had at least `minFailures`
 *     runs settled failed_partial (charged model cost with no fee after a
 *     failure) that were at least `ratio` of their paid runs, or at least
 *     `ratio` of the model cost of their paid runs; or `maxFailures` such runs
 *     whatever else they ran. A failure on purpose dodges the fee on the model
 *     cost of the failed run, so a few cheap successes beside expensive
 *     failures do not hide it.
 * Read by scripts/operational-check.mjs, whose failed checks near-alert relays.
 */
export function recentExactSaleSignals({ near }, now = Date.now(), opts = {}) {
  return exactSaleSignals(values(near.quotes), typeof near?.meta?.saleTermsSeen === "string", now, opts);
}

/**
 * The same signals for custom graphs sold for Nano (gate.mjs customWorkflows,
 * NANOODLE_CUSTOM_RAILS=nano), from gate-state.json: a quote's `sale` holds its
 * terms, estimate and outcome, its settleReceipt the metered cost and any limit
 * stop, and its source the payer. `seen` once any quote was sold that way.
 * A limit stop marked rateMoved (the operator's wallet pays the models in XNO,
 * whose price fell after the quote: src/run-funding.mjs rateMoved) is not the
 * estimator's: it is counted as `rateStops`, never as a limitStop.
 */
export function recentNanoExactSaleSignals({ nano }, now = Date.now(), opts = {}) {
  const within = (at) => Number.isSafeInteger(at) && at <= now && now - at < PAID_FAILURE_WINDOW_MS;
  const byRate = (hit) => hit && typeof hit === "object" && hit.rateMoved === true;
  let rateStops = 0;
  const records = (Array.isArray(nano?.quotes) ? nano.quotes : []).filter((q) => q?.sale && typeof q.sale === "object").map((q) => {
    const r = q.settled === true && q.settleReceipt?.terms === "exact-1" ? q.settleReceipt : null;
    let absorbed = q.sale.absorbed, limitHit = r?.limitHit;
    if (q.sale.terms === "exact-1" && within(q.completedAt)) {
      if (r && byRate(limitHit)) rateStops++;
      else if (!r && q.sale.outcome === "run_failed" && byRate(absorbed?.limitHit)) rateStops++;
    }
    if (byRate(limitHit)) limitHit = null;
    if (absorbed && typeof absorbed === "object" && byRate(absorbed.limitHit)) {
      const { limitHit: _rate, ...rest } = absorbed;
      absorbed = rest;
    }
    return { terms: q.sale.terms, estimatedCostUsd: q.sale.estimatedCostUsd, outcome: q.sale.outcome, notStarted: q.sale.notStarted,
      absorbed, payer: q.source, finishedAt: q.completedAt,
      settlement: r && { terms: "exact-1", meteredUsd: r.meteredUsd, ...(limitHit && { limitHit }) } };
  });
  return { ...exactSaleSignals(records, false, now, opts), rateStops };
}

function exactSaleSignals(records, seenBefore, now, { minFailures = 3, ratio = 0.5, maxFailures = 10 } = {}) {
  const within = (at, ms) => Number.isSafeInteger(at) && at <= now && now - at < ms;
  const nanoOf = (v) => { try { return parseUsdNano(String(v)); } catch { return null; } };
  const above = (a, b) => { const x = nanoOf(a), y = nanoOf(b); return x != null && y != null && x > y; };
  let seen = seenBefore;
  let overruns = 0, limitStops = 0;
  const byPayer = new Map();
  for (const q of records) {
    if (q?.terms !== "exact-1") continue;
    seen = true;
    const s = q.settlement;
    if (s?.terms === "exact-1" && within(q.finishedAt, PAID_FAILURE_WINDOW_MS)) {
      if (s.limitHit) limitStops++;
      else if (above(s.meteredUsd, q.estimatedCostUsd)) overruns++;
    }
    // A workflow whose recipe is not the caller's none of whose finished outputs could be saved here
    // (or, before 0.11, none of whose outputs finished) is refunded in full, so it has no settlement; the model cost the operator absorbed is kept as
    // `absorbed` (src/sale/workflow-sale.mjs). Its limit stop or overrun is the estimator's too, and
    // the one the operator pays most for.
    const a = q.absorbed;
    if (!s && q.outcome === "run_failed" && a && typeof a === "object" && within(q.finishedAt, PAID_FAILURE_WINDOW_MS)) {
      if (a.limitHit) limitStops++;
      else if (above(a.meteredUsd, q.estimatedCostUsd)) overruns++;
    }
    const ran = ["succeeded", "failed_partial", "run_failed"].includes(q.outcome) && q.notStarted !== true;
    if (ran && typeof q.payer === "string" && within(q.finishedAt, PAYER_FAILURE_WINDOW_MS)
        && (byPayer.has(q.payer) || byPayer.size < MAX_COUNTED_PAYERS)) {
      const p = byPayer.get(q.payer) ?? { runs: 0, failedPartial: 0, modelNano: 0n, failedNano: 0n };
      // The model cost the run was charged on (the meter's M); a run refunded in full was charged none.
      const m = s?.terms === "exact-1" ? nanoOf(s.meteredUsd) ?? 0n : 0n;
      p.runs++;
      p.modelNano += m;
      if (q.outcome === "failed_partial") { p.failedPartial++; p.failedNano += m; }
      byPayer.set(q.payer, p);
    }
  }
  let payersOverRatio = 0;
  for (const p of byPayer.values()) {
    const byCount = p.failedPartial >= ratio * p.runs;
    const byCost = p.modelNano > 0n && Number(p.failedNano) >= ratio * Number(p.modelNano);
    if (p.failedPartial >= maxFailures || (p.failedPartial >= minFailures && (byCount || byCost))) payersOverRatio++;
  }
  return { seen, overruns, limitStops, payersOverRatio };
}

export function paymentLiabilities({ nano, near, market = [] }, { now = Date.now(), stuckMs = 3_600_000, debtMs = 900_000 } = {}) {
  if (![1, 2].includes(nano?.v) || !Array.isArray(nano.quotes) || !Array.isArray(nano.owed)
    || near?.v !== 1 || !object(near.quotes) || !object(near.refunds) || !object(near.payouts ?? {})
    || !object(near.consumedTx ?? {})) throw Error("invalid-state-shape");
  const nanoCoverage = nanoFundingCoverage({ quotes: nano.quotes, owed: nano.owed });
  let nanoRaw = nanoCoverage.totalRaw, marketUsdNano = 0n;
  const nearClaims = nearRefundClaims(near, { now });
  const watch = near.meta?.[PAYMENT_WATCH_META];
  const coveredThroughMs = nearPaymentWatchCoverage(watch, !!watch?.backfill);
  const issues = new Set();
  if (nanoCoverage.missing) issues.add("nano-settlement-intent-missing");
  if (nanoCoverage.mismatch) issues.add("nano-settlement-evidence-mismatch");
  for (const [hash, id] of Object.entries(near.consumedTx ?? {})) {
    const quote = near.quotes[id];
    // The replay index outlives intentionally pruned quotes.
    if (quote && quote.payTx !== hash) issues.add("near-payment-claim-unattached");
  }
  const old = (stamp, ms) => Number.isFinite(stamp) && now - stamp > ms;
  const nanoRefundIds = new Set(nano.owed.filter(d => d.event === "refund").map(d => d.fields?.paymentId));
  const nanoHistory = readNanoPaymentHistory(nano.historyScan);
  const delayedNanoBackfill = old(nanoHistory.backfill?.startedAt, debtMs);
  if (hasConflictingNanoTransferClaims(gateNanoTransferClaims(nano), creatorNanoTransferClaims(Object.values(near.payouts ?? {})))) {
    issues.add("nano-settlement-duplicate-block");
  }
  for (const q of nano.quotes) {
    if (!["pending", "paid", "consumed", "expired", "refunded"].includes(q.status)) throw Error("invalid-nano-quote-status");
    // Text-only results can persist as paid + settled after restart. They are
    // completed financial settlements, not fresh refundable deposits.
    if (["paid", "consumed"].includes(q.status) && !q.settled && !q.result && !q.error) {
      if (q.executionNeedsReconciliation) issues.add("nano-execution-legacy-unverified");
      else if (q.status === "consumed" && Number.isSafeInteger(q.runDeadlineAt)) {
        if (old(q.runDeadlineAt, NANO_EXECUTION_GRACE_MS)) issues.add("nano-execution-overdue");
      } else if (old(q.paidAt ?? q.createdAt, stuckMs)) issues.add("nano-paid-work-stuck");
    }
    if (nanoQuoteClaim(q) > 0n && ((q.error && !nanoRefundIds.has(q.id)) || q.settled)) issues.add("nano-refund-unresolved");
    if (q.historyUnproven === true) issues.add("nano-history-payment-unproven");
    if (delayedNanoBackfill && !q.payHash && (q.status === "pending" || nanoQuoteNeedsHistory(q, nanoHistory.coveredAt, now))) {
      issues.add("nano-history-backfill-delayed");
    }
    if (nano.historyScan && old(q.expiresAt, NANO_LATE_WATCH_MS) && nanoQuoteNeedsHistory(q, nanoHistory.coveredAt, now)) {
      issues.add("nano-quote-history-overdue");
    }
    if (q.status === "expired" && q.payHash && old(q.paidAt ?? q.expiresAt, debtMs) && !nanoRefundIds.has(q.id)) {
      issues.add("nano-late-refund-intent-unknown");
    }
  }
  for (const debt of nano.owed) {
    if (debt.journaled !== true) issues.add("nano-settlement-legacy-unverified");
    if (debt.held || debt.tries >= 5 || old(debt.createdAt ?? debt.at, debtMs)) issues.add("nano-settlement-stuck");
  }
  const refunds = values(near.refunds);
  for (const refund of refunds) {
    if (refund.status === "sent") continue;
    if (!["queued", "signed", "failed_permanent"].includes(refund.status)) throw Error("invalid-refund-status");
    const unknownLineage = refund.status === "signed" && refund.supersededTxHashes?.length && refund.replacementNonce !== refund.nonce;
    if (refund.outcomeUnverified === true || refund.lastError === "UNPROVABLE" || unknownLineage) {
      issues.add("near-refund-outcome-unverified");
    } else if (refund.status === "failed_permanent") issues.add("near-refund-failed");
    else if (old(refund.createdAt, debtMs)) issues.add("near-refund-stuck");
  }
  const payouts = values(near.payouts ?? {});
  const addCreatorCoverage = coverage => {
    nanoRaw += coverage.totalRaw;
    if (coverage.missing) issues.add("creator-payout-intent-missing");
    if (coverage.mismatch) issues.add("creator-payout-evidence-mismatch");
  };
  addCreatorCoverage(nearCreatorCoverage({ quotes: values(near.quotes), payouts }));
  for (const payout of payouts) {
    if (payout.status === "sent") continue;
    if (old(payout.createdAt, debtMs)) issues.add("creator-payout-stuck");
  }
  for (const q of values(near.quotes)) {
    if (!["pending", "paid", "running", "settled", "failed", "rejected", "expired"].includes(q.status)) throw Error("invalid-near-quote-status");
    if (q.expiresAt + RETAIN_NEAR_QUOTE_MS < now && holdsNearQuoteAmount(q, now, RETAIN_NEAR_QUOTE_MS, coveredThroughMs)) {
      issues.add("near-quote-payment-scan-overdue");
    }
    if (["paid", "running"].includes(q.status)) {
      if (old(q.paidAtBlockMs ?? q.createdAt, stuckMs)) issues.add("near-paid-work-stuck");
    }
  }
  for (const state of market) {
    const assignments = marketAssignments(state);
    addCreatorCoverage(marketCreatorCoverage(assignments, { payouts }));
    for (const rec of assignments) {
      if (rec.phase === "stuck") issues.add("market-assignment-stuck");
      if (["new", "reworking", "running", "submitting", "delivering", "started", "starting", "pricing", "declining"].includes(rec.phase)
        && overdueMarketWork(rec, now, stuckMs)) issues.add("market-work-stuck");
      const budgetUsd = marketReservationUsd(rec);
      if (budgetUsd > 0) marketUsdNano += parseUsdNano(budgetUsd);
    }
  }
  for (const issue of nearClaims.issues) issues.add(issue);
  return { ...nearClaims, nanoRaw, marketUsdNano, issues: [...issues].sort() };
}

/** Accepted NEAR and USDC payments waiting to acquire a Nano run reservation. */
export function paidNearRunFundingRaw(quotes, { providerUsesWallet = true } = {}) {
  let requiredRaw = 0n;
  for (const quote of values(quotes)) {
    if (quote.status !== "paid" || quote.settlement || quote.fundingOutcomeReady === true) continue;
    if (!providerUsesWallet && !quote.author) continue;
    if (amount(quote.paidYocto) === 0n) throw Error("invalid-paid-near-amount");
    const { maxRaw, overheadRaw } = nearRunFundingBudget(quote, { providerUsesWallet });
    requiredRaw += overheadRaw + maxRaw;
  }
  return requiredRaw;
}

/** Accepted Nano payments waiting to acquire a Nano run reservation. */
export function paidNanoRunFundingRaw(quotes) {
  if (!Array.isArray(quotes)) throw Error("invalid-state-shape");
  let requiredRaw = 0n;
  for (const quote of quotes) {
    if (quote.status !== "paid" || quote.settled || quote.result || quote.error
      || quote.refundExpected || quote.executionNeedsReconciliation) continue;
    if (nanoQuoteClaim(quote) === 0n || !(knownUsd(quote.usd) > 0)) throw Error("invalid-paid-nano-amount");
    const rateUsd = amount(quote.pair?.usdNano), rateRaw = amount(quote.pair?.raw);
    const depositUsd = parseUsdNano(quote.usd);
    if (rateUsd === 0n || rateRaw === 0n || depositUsd === 0n) throw Error("invalid-paid-nano-rate");
    // Creator configuration is resolved at execution. The ceiling covers
    // the possible combination of rounded-down model funds and rounded-up overhead.
    requiredRaw += (depositUsd * rateRaw + rateUsd - 1n) / rateUsd;
  }
  return requiredRaw;
}

/** Accepted Market launches and running work, priced at the sampled Nano rate. */
export function marketRunFunding(market, xnoUsd, { pendingPrices = [] } = {}) {
  const pair = { usdNano: xnoUsd == null ? null : parseUsdNano(xnoUsd), raw: RAW_PER_XNO };
  let waitingRaw = 0n, totalRaw = 0n;
  for (const [index, state] of market.entries()) {
    for (const rec of marketAssignments(state)) {
      const recordedUsd = marketReservationUsd(rec);
      if (recordedUsd === 0) continue;
      const waiting = rec.phase !== "running";
      const refreshedUsd = waiting ? pendingPrices[index]?.get(rec.id) : undefined;
      const budgetUsd = Math.max(recordedUsd, refreshedUsd ?? 0);
      const { maxRaw, overheadRaw } = runFundingBudget({ id: rec.id, budgetUsd, pair, creator: !!rec.creator });
      const requiredRaw = maxRaw + overheadRaw;
      totalRaw += requiredRaw;
      if (waiting) waitingRaw += requiredRaw;
    }
  }
  return { waitingRaw, totalRaw };
}

export function nanoLiquidityCheck({ liabilities, nanoBalanceRaw, xnoUsd, providerReserveUsd = "2", marketFundingRaw = 0n }) {
  const xnoUsdNano = parseUsdNano(xnoUsd);
  if (xnoUsdNano <= 0n) throw Error("invalid-funding-rate");
  const bufferUsd = parseUsdNano(providerReserveUsd), requiredUsd = bufferUsd + liabilities.marketUsdNano;
  if (requiredUsd < 0n) throw Error("invalid-provider-reserve");
  const toRaw = usd => (usd * RAW_PER_XNO + xnoUsdNano - 1n) / xnoUsdNano;
  const baseline = toRaw(requiredUsd), recent = marketFundingRaw + toRaw(bufferUsd);
  const providerRaw = recent > baseline ? recent : baseline;
  return amount(nanoBalanceRaw) >= liabilities.nanoRaw + providerRaw
    ? { stage: "nano-liquidity", ok: true }
    : { stage: "nano-liquidity", ok: false, code: "nano-pool-insufficient-after-obligations" };
}

/** Reserve in-progress obligations before declaring any funds available. */
export function nearLiquidityChecks({ liabilities, nearBalanceYocto, storageUsage, costs,
  usdcBalanceAtomic, nearReserveYocto = NEAR_OPERATING_RESERVE.toString() }) {
  const nativeNeed = nearFundingNeed({ claims: liabilities, costs, storageUsage, reserveYocto: amount(nearReserveYocto) });
  return [
    { stage: "near-liquidity", ok: amount(nearBalanceYocto) >= nativeNeed, code: "near-insufficient-for-obligations-storage-and-gas" },
    { stage: "usdc-liquidity", ok: amount(usdcBalanceAtomic) >= liabilities.usdcAtomic, code: "usdc-refunds-underfunded" },
  ].map(check => check.ok ? { stage: check.stage, ok: true } : check);
}

export function liquidityChecks(config) {
  return [nanoLiquidityCheck(config), ...nearLiquidityChecks(config)];
}
