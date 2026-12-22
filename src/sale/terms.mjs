// The money terms a quote was sold on, as pure integer arithmetic.
//
// A quote record names its terms once, when it is issued, and they never
// change: whatever this server would quote today, a record is settled and
// refunded on the terms it carries. A record with no `terms` is "deposit-1",
// forever; every record written so far is one. Deposit-1 is the deposit the
// caller was quoted (src/custom-workflow.mjs depositUsdFor): the most the run
// can be charged. The run is charged its actual model cost + 20% service fee,
// at the quote's locked rate, never more than the deposit; the rest is the
// refund. When the provider reports only part of the cost, the estimated cost
// is charged instead. A failed run is refunded in full.
//
// Exact-1 (below; new records only, sold when the operator sets
// NANOODLE_SALE_TERMS=exact-1) charges the model cost the run used, metered
// step by step (src/sale/meter.mjs), plus 20%, never more than the most these
// models can cost plus 20%; the cap is the deposit, with no headroom, no cent
// rounding and no $0.01 floor. A run that fails after billable steps ran is
// charged their model cost with no fee, never more than the cap
// (failed_partial); one where no step that ran cost anything is refunded in
// full.
//
// On either terms a run that finished without a file it paid for (the engine's
// "download" warning) is still a success, charged its model cost with no fee
// and no author payout (FEE_WAIVED).
//
// Amounts are in a rail's atomic units (yoctoNEAR, micro-USDC) as integers;
// a rail passes its own grid and minimum refund. Nothing here reads a store,
// sends money or knows a rail's record fields: src/sale/workflow-sale.mjs
// orders the steps and each rail's port maps these values onto its record.

import { usdToYocto, settleYocto, MIN_REFUND_YOCTO } from "../near/amount.mjs";
import { knownUsd, parseUsdNano } from "../usd.mjs";
// The payout figure alone, not the payout queue: this module never loads the Nano wallet.
import { authorPayoutRaw } from "../author-payout-raw.mjs";
import { exactUsd, depositUsdFor } from "../custom-workflow.mjs";

/**
 * The terms a record can carry. A record without `terms` is deposit-1. Only a
 * gate created with createNearGate({ saleTerms: "exact-1" }) writes exact-1
 * (the server's NANOODLE_SALE_TERMS=exact-1; deposit-1 by default), but any
 * binary from exact-1's first stage on settles an exact-1 record it finds on
 * its own terms, from the meter, and from partial settlement's stage on a
 * failed one too. A record that names terms the binary does not know is
 * refunded in full, never guessed at (src/sale/workflow-sale.mjs).
 */
export const TERMS = Object.freeze({ LEGACY: "deposit-1", EXACT: "exact-1" });

/**
 * Why a success was charged no service fee, as its settlement keeps it
 * (`feeWaived`) and its receipt states it: the run finished, but at least one
 * file it paid for could not be collected. Decided once, when the run is
 * settled: a restart, a retry and a replay read the stored amounts and this
 * reason. A settlement without the field was charged on its terms as usual.
 */
export const FEE_WAIVED = "paid_file_lost";

/**
 * The server's NANOODLE_SALE_TERMS: the terms new NEAR/USDC quotes are sold
 * on. Unset or empty is deposit-1; anything but the two names is refused at
 * startup rather than guessed at. The refusal names the value only when it is
 * a plain word (a typo such as "exact-2"): the value comes from the
 * environment or an env file that also holds keys, and stderr goes to the
 * service journal, so anything else is not repeated.
 */
export function saleTermsSetting(value) {
  if (value == null || value === "") return TERMS.LEGACY;
  if (value === TERMS.LEGACY || value === TERMS.EXACT) return value;
  const must = `NANOODLE_SALE_TERMS must be "${TERMS.LEGACY}" or "${TERMS.EXACT}"`;
  if (/^[\w.-]{1,20}$/.test(String(value))) throw new TypeError(`${must}, not ${JSON.stringify(String(value))}`);
  throw new TypeError(`${must}; the value given is neither, and is not repeated here because it is not a plain word ` +
    "(an env-file entry is NAME=value alone on its line, with no comment after it)");
}

/** The rails besides NEAR that can sell custom graphs (run_noodle) through the sale core. */
export const CUSTOM_RAILS = Object.freeze(["nano"]);

/**
 * The server's NANOODLE_CUSTOM_RAILS: the rails besides NEAR that sell custom
 * graphs, comma-separated. Unset or empty is none, and nothing about the Nano
 * rail changes; "nano" sells run_noodle for Nano (XNO) too, on exact-1 terms
 * whatever NANOODLE_SALE_TERMS says (the owner's terms for a caller's graph).
 * Anything else is refused at startup, and named only when it is a plain
 * word, as saleTermsSetting does.
 * @returns {Set<string>}
 */
export function customRailsSetting(value) {
  if (value == null || value === "") return new Set();
  const names = String(value).split(",").map((n) => n.trim()).filter(Boolean);
  if (names.length > 0 && names.every((n) => CUSTOM_RAILS.includes(n))) return new Set(names);
  const must = `NANOODLE_CUSTOM_RAILS must be ${CUSTOM_RAILS.map((n) => `"${n}"`).join(" or ")}, or unset`;
  if (/^[\w.,-]{1,20}$/.test(String(value))) throw new TypeError(`${must}, not ${JSON.stringify(String(value))}`);
  throw new TypeError(`${must}; the value given is not, and is not repeated here because it is not a plain word ` +
    "(an env-file entry is NAME=value alone on its line, with no comment after it)");
}

/** What a deposit-1 quote record keeps of its pricing: the deposit and the estimated cost, as exact decimals. */
export function legacyQuoteMoney(pricing) {
  return { depositUsd: exactUsd(pricing.depositUsd), estimatedCostUsd: exactUsd(pricing.estimatedCostUsd) };
}

const roundUpTo = (atomic, grid) => ((atomic + grid - 1n) / grid) * grid;

/**
 * A deposit-1 quote's USD deposit in atomic units at its locked rate, rounded
 * up to the rail's grid: the base its unique dust is counted from. `pair` is
 * { usdNano, atomic } (integers or integer strings): the asset's price in
 * nano-USD and its atomic units per whole asset.
 */
export function legacyBaseAtomic({ depositUsd, pair, grid = 1n }) {
  return roundUpTo(usdToYocto(depositUsd, { usdNano: BigInt(pair.usdNano), yocto: BigInt(pair.atomic) }, "ceil"), grid);
}

/**
 * The most a deposit-1 run can be charged: the quote's USD deposit at its
 * locked rate, without the unique dust on top, so the dust comes back with
 * the refund (unless the whole refund is below the minimum). A quote stores
 * that base (`baseAtomic`) when it is issued, so the cap is the amount the
 * quote counted its dust from, however the deposit is computed. A quote stored
 * before that field existed has it derived from what every stored quote has
 * (depositUsd and the rate pair), rounded up to the rail's grid as the quote
 * rounded it. One that cannot be read back is capped at what was sent, as
 * before. Never more than was sent. `paidAtomic`, `baseAtomic` and the pair
 * are the record's integer strings.
 */
export function legacyCapAtomic({ paidAtomic, baseAtomic, depositUsd, pair, grid = 1n }) {
  const paid = BigInt(paidAtomic);
  try {
    let cap;
    if (typeof baseAtomic === "string" && /^[0-9]{1,40}$/.test(baseAtomic)) {
      cap = BigInt(baseAtomic);
    } else {
      cap = legacyBaseAtomic({ depositUsd, pair, grid });
    }
    return cap > 0n && cap < paid ? cap : paid;
  } catch {
    return paid;
  }
}

/**
 * Settle a deposit-1 run that finished. The provider's reported cost settles
 * the run. When it reported only part of it (costExact false) or nothing, the
 * caller is charged the estimated cost instead of a lower bound: strangers
 * choose the models here. Then cost + 20% at the locked rate, capped at
 * `capAtomic`; change below `minRefundAtomic` is folded into the charge (it
 * is neither cost nor fee). With an author, the author gets the service fee
 * collected, in Nano raw at the locked XNO/USD rate. `run.fileLost`: no fee
 * (FEE_WAIVED).
 *
 * Returns the sale's settlement in memory, in the sale's own names; it is
 * never stored as it is (each rail's port maps it onto its record).
 */
export function settleLegacy({ paidAtomic, capAtomic, estimatedCostUsd, run, pair, minRefundAtomic = null, author = null, xnoUsd = null }) {
  const reportedUsd = knownUsd(run.costUsd);
  const estimatedUsd = knownUsd(estimatedCostUsd);
  let settleUsd = run.costUsd, billedAs = "reported";
  if ((run.costExact === false || reportedUsd == null) && estimatedUsd != null && estimatedUsd > (reportedUsd ?? 0)) {
    settleUsd = estimatedCostUsd;
    billedAs = "estimate";
  }
  const s = settleYocto({
    depositYocto: BigInt(paidAtomic),
    capYocto: capAtomic,
    costUsd: settleUsd,
    rate: { usdNano: BigInt(pair.usdNano), yocto: BigInt(pair.atomic) },
    ...(minRefundAtomic != null ? { minRefundYocto: minRefundAtomic } : {}),
    noFee: run.fileLost === true,
  });
  const costUsd = s.known ? knownUsd(settleUsd) : null;
  // The author gets the service fee collected; change too small to refund is neither cost nor fee.
  const authorRaw = author
    ? authorPayoutRaw({ ...s, chargedYocto: s.chargedYocto - s.foldedYocto }, { usdNano: pair.usdNano, yocto: pair.atomic }, parseUsdNano(xnoUsd))
    : 0n;
  return {
    kind: "success", terms: TERMS.LEGACY,
    costUsd, exact: s.known ? run.costExact !== false && billedAs === "reported" : false,
    billedAs, reportedUsd: reportedUsd ?? null,
    costAtomic: s.costYocto, feeAtomic: s.feeYocto, chargedAtomic: s.chargedYocto, refundAtomic: s.refundYocto, foldedAtomic: s.foldedYocto,
    authorPayoutRaw: authorRaw, ...(run.fileLost === true && { feeWaived: FEE_WAIVED }),
  };
}

/** The deposit-1 deposit for an estimate (src/custom-workflow.mjs depositUsdFor), under its terms' name. */
export const legacyDepositUsd = depositUsdFor;

/* ------------------------------------------------------------------ */
/* exact-1: the caller pays the model cost the run used plus 20%,      */
/* never more than the most these models can cost plus 20%.            */
/* ------------------------------------------------------------------ */
//
// Every amount is an integer: nano-USD (10^-9 dollar) for prices, the
// asset's atomic unit (yoctoNEAR, micro-USDC) for money. Each rounding goes
// against the caller by less than one atomic unit, and the quote says so
// (words.mjs roundingWords): a line and the cap round up to the nano-dollar,
// an amount in the asset rounds up to the atomic unit, and the fee rounds
// down, so that a charge is never a whole atomic unit above the exact
// 1.2 x M at the locked rate. The same code serves every asset; a rail passes
// its pair, grid, tag and minimum refund.
//
//   u_i       = a priced line in nano-USD, rounded up       (custom-workflow.mjs pricedLines)
//   E         = sum of u_i,  F = sum of the fixed-price u_i (saleEstimate, the one place E is computed)
//   capNano   = E + ceil(E/5)                               the most the caller can be charged, in USD
//   C(x)      = ceil(x * pair.atomic / pair.usdNano)        nano-USD to the asset at the locked rate
//   charge(M) = C(M) + min(floor(C(M)/5), C6(M) - C(M))     cost + fee; C6(M) = ceil(6M * atomic / (5 usdNano)),
//                                                           the exact 1.2 x M rounded up once
//   capAtomic = C(capNano)                                  (a graph of fixed prices only: charge(E))
//   floor     = min(charge(F), capAtomic)                   the least a successful run is charged, when every
//                                                           file it paid for is collected (else C(M), FEE_WAIVED)
//   request   = roundUp(capAtomic, grid) + tag              the tag only identifies the payment and comes back
//
// A dollar figure the quote states for an amount it charges in the asset (the
// least, and what a graph of fixed prices only pays) is what that amount is
// worth at the locked pair, not 1.2 x F: the fee rounds down, so on an asset
// whose unit is worth more than a nano-dollar (a micro-USDC is 1,000) a charge
// can sit below 1.2 x F. See exactQuoteMoney.
//
// Nothing here knows how a line was estimated: E arrives as one number. What
// it means is still assumed outside this file. E is today the strict upper
// bound of every line (design section 3.1, owner question Q1), so these read a
// line or E as "the most it can cost":
//   - the meter's line* for a step billed without a reported price (meter.mjs);
//   - the cap as the api_key spend limit and the wallet budget (workflow-sale.mjs
//     run(), funding-liabilities.mjs nearRunFundingBudget), and the wallet's
//     check of today's price against that budget before a run;
//   - PRICE_ROSE, today's E for the same graph above the quoted E (priceRose,
//     in workflow-sale.mjs run());
//   - exactRefusals: NOTHING_TO_SELL when E is 0, and the server's $2 limit
//     (PRICE_TOO_HIGH, "the most this graph can cost") applied to capNanoOf(E),
//     in workflow-sale.mjs prepare() and near-gate.mjs priceNear (price_noodle);
//   - the fallback charge of a run with no run record (workflow-sale.mjs
//     settleMetered), and the receipt's overrun sentence when the metered cost
//     passes E (near-gate.mjs withReceipt);
//   - the words that call E a most: words.mjs ESTIMATE_PHRASE, overrunWords,
//     limitWords (a run stopped at the cap: "our estimate was too low") and
//     the maxTokens sentence; the priced-steps heading, the deposit "why" and
//     the price_noodle summary in near-gate.mjs (exactPriceFigures); the exact-1
//     vocabulary at the top of custom-workflow.mjs.
// An expected cost in its place (the alternative in design section 3.1, Table
// B) is not a one-constant change. It needs a second figure per line beside
// the bound (custom-workflow.mjs pricedLines, kept in the record's items by
// workflow-sale.mjs recordValues). The request, and with it the most the caller
// can be charged (a push rail cannot collect more than was sent), would come
// from the expected figure, and so would the quote's words about them. Every
// limit on what the models can cost the operator stays on the bound: the $2
// limit, the spend limit and the wallet budget, PRICE_ROSE, and the line* a
// step without a reported price is charged (capped, as now, by what was sent).

/** A line's flags in a record's compact items: 1 = a fixed price (the exact tier its request carries). */
export const LINE_FIXED = 1;
/** Exact-1 NEAR quotes put at least this many 1e18-yocto steps of tag above the cap: 1e19, the minimum refund. */
export const EXACT_MIN_DUST = 10;
/** The service fee is 1/FEE_DIVISOR of the model cost (20%). */
const FEE_DIVISOR = 5n;
const NANO_PER_USD = 1_000_000_000n;

const ceilDiv = (n, d) => (n + d - 1n) / d;
const minOf = (a, b) => (a < b ? a : b);
const atomicPair = (pair) => ({ usdNano: BigInt(pair.usdNano), atomic: BigInt(pair.atomic) });

/** Integer nano-USD as an exact decimal dollar string, trailing zeros trimmed ("0.0995664"). */
export function usdOfNano(nano) {
  const n = BigInt(nano);
  if (n < 0n) throw new RangeError("a USD amount cannot be negative");
  const whole = n / NANO_PER_USD, frac = (n % NANO_PER_USD).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** C(x): nano-USD to the asset's atomic units at the locked pair, rounded up. */
export function atomicOfNano(nano, pair) {
  const p = atomicPair(pair);
  if (p.usdNano <= 0n || p.atomic <= 0n) throw new RangeError("a rate pair must be positive");
  return ceilDiv(BigInt(nano) * p.atomic, p.usdNano);
}

/**
 * An amount in the asset as nano-USD at the locked pair: to the nearest
 * nano-dollar ("nearest", half up, the figure a receipt states for it:
 * near-gate.mjs yoctoToUsd), or rounded up ("ceil"). Exact whenever the amount
 * has a value to the nano-dollar, as every micro-USDC does.
 */
export function nanoOfAtomic(atomic, pair, round = "nearest") {
  const p = atomicPair(pair);
  if (p.usdNano <= 0n || p.atomic <= 0n) throw new RangeError("a rate pair must be positive");
  const n = BigInt(atomic) * p.usdNano;
  if (round === "ceil") return ceilDiv(n, p.atomic);
  if (round === "nearest") return (2n * n + p.atomic) / (2n * p.atomic);
  throw new TypeError(`unknown rounding ${round}`);
}

/**
 * E and F from the priced lines, the one place they are computed. A graph whose
 * steps a gate or branch can skip promises no least charge (F = 0): a skipped
 * fixed-price step costs nothing.
 * @param {{ lines: Array<{ usdNano: bigint, fixed: boolean }>, skippable?: boolean }} priced
 */
export function saleEstimate({ lines, skippable = false }) {
  let estimateNano = 0n, fixedNano = 0n;
  for (const l of lines) {
    if (typeof l.usdNano !== "bigint" || l.usdNano < 0n) throw new TypeError("a priced line must be a non-negative bigint of nano-USD");
    estimateNano += l.usdNano;
    if (l.fixed) fixedNano += l.usdNano;
  }
  return { estimateNano, fixedNano: skippable ? 0n : fixedNano };
}

/** capNano = E + ceil(E/5): the most these models can cost, plus 20%. */
export const capNanoOf = (estimateNano) => BigInt(estimateNano) + ceilDiv(BigInt(estimateNano), FEE_DIVISOR);

/**
 * What stops an exact-1 quote: nothing to sell, or a cap above the server's
 * deposit limit. The limit is a risk limit on the cap; the estimate is never
 * lowered to fit it.
 */
export function exactRefusals({ estimateNano, maxDepositUsd }) {
  const E = BigInt(estimateNano);
  if (E === 0n) {
    return [{ code: "NOTHING_TO_SELL", message: "this graph calls no paid model, so there is nothing to pay for; run it free on a server started with --serve, or over stdio" }];
  }
  const capNano = capNanoOf(E);
  if (Number.isFinite(maxDepositUsd) && capNano > parseUsdNano(exactUsd(maxDepositUsd))) {
    return [{ code: "PRICE_TOO_HIGH", message: `the most this graph can cost, $${usdOfNano(capNano)} with the 20% service fee, is above this server's limit of $${exactUsd(maxDepositUsd)}; use fewer or cheaper steps, or a lower maxTokens` }];
  }
  return [];
}

/**
 * cost + fee for a metered model cost M at the locked pair: the cost C(M)
 * rounded up, and a fee of 20% of it rounded down, but never so much that the
 * charge passes the exact 1.2 x M rounded up once (rounding the cost up must
 * not earn a fee of its own). So the caller pays less than one atomic unit
 * more than exact arithmetic.
 */
export function chargeOf(meteredNano, pair) {
  const p = atomicPair(pair), M = BigInt(meteredNano);
  const costAtomic = atomicOfNano(M, p);
  const exactCeil = ceilDiv(6n * M * p.atomic, FEE_DIVISOR * p.usdNano);
  const feeAtomic = minOf(costAtomic / FEE_DIVISOR, exactCeil - costAtomic);
  return { costAtomic, feeAtomic, chargedAtomic: costAtomic + feeAtomic };
}

/**
 * The money of an exact-1 quote at a locked pair. `baseAtomic` is the cap
 * rounded up to the rail's grid; the rail adds its tag on top of it.
 *
 * The dollar figures it states beside amounts in the asset:
 *   floorUsdNano  "you will pay at least": F + 20% rounded down, but never above
 *                 what floorAtomic is worth (rounded up to the nano-dollar), since
 *                 the fee rounds down to a whole unit
 *   fixedUsdNano  "you pay exactly", for a graph of fixed prices only: what
 *                 capAtomic is worth, as its receipt will state it
 * On USDC the fixed price is exactly what is charged, and the least is F + 20%
 * or, when the fee's rounding down puts the charge below that, the charge. On
 * NEAR, whose yoctoNEAR is far below a nano-dollar, the least is F + 20% and
 * the fixed price is 1.2 x E to the nearest nano-dollar, as the receipt says it.
 */
export function exactQuoteMoney({ estimateNano, fixedNano = 0n, pair, grid = 1n }) {
  const E = BigInt(estimateNano), F = BigInt(fixedNano);
  if (E <= 0n || F < 0n || F > E) throw new RangeError("an exact-1 quote needs 0 <= F <= E and E > 0");
  const capNano = capNanoOf(E);
  let capAtomic = atomicOfNano(capNano, pair);
  // A graph of fixed prices only pays exactly its price + 20% when it succeeds,
  // and gets back only the tag (and the grid's remainder): its cap is what those
  // prices charge, which rounding can put a unit or two below C(capNano).
  if (F === E) {
    const { chargedAtomic } = chargeOf(E, pair);
    if (chargedAtomic < capAtomic) capAtomic = chargedAtomic;
  }
  const floorAtomic = minOf(chargeOf(F, pair).chargedAtomic, capAtomic);
  return {
    terms: TERMS.EXACT, estimateNano: E, fixedNano: F, capNano, capAtomic, floorAtomic, baseAtomic: ceilDiv(capAtomic, BigInt(grid)) * BigInt(grid),
    floorUsdNano: minOf(F + F / FEE_DIVISOR, nanoOfAtomic(floorAtomic, pair, "ceil")),
    fixedUsdNano: nanoOfAtomic(capAtomic, pair, "nearest"),
  };
}

/**
 * Settle an exact-1 sale from the metered model cost M (src/sale/meter.mjs):
 *   success:        cost + fee = chargeOf(M),         charged = min(cost + fee, cap)
 *     fileLost:     cost = C(M), fee = 0,             charged = min(cost, cap)   (FEE_WAIVED)
 *   failed_partial: cost = C(M), fee = 0,             charged = min(cost, cap)
 *   refund = paid - charged; change below the minimum refund is folded into the charge.
 * The author (success only) is paid the fee collected, never cost or folded change.
 */
export function settleExact({ kind = "success", fileLost = false, paidAtomic, capAtomic, meteredNano, pair, minRefundAtomic = null, author = null, xnoUsd = null }) {
  if (kind !== "success" && kind !== "failed_partial") throw new TypeError(`unknown exact-1 settlement kind ${kind}`);
  const paid = BigInt(paidAtomic), M = BigInt(meteredNano), p = atomicPair(pair);
  if (paid < 0n || M < 0n) throw new RangeError("amounts cannot be negative");
  // A cap above what was sent cannot be charged: what was sent caps it.
  const cap = minOf(BigInt(capAtomic), paid);
  const { costAtomic, feeAtomic: successFee } = chargeOf(M, p);
  const waived = kind === "success" && fileLost === true;
  const feeAtomic = kind === "success" && !waived ? successFee : 0n;
  let chargedAtomic = costAtomic + feeAtomic;
  const capped = chargedAtomic > cap;
  if (capped) chargedAtomic = cap;
  const minRefund = minRefundAtomic ?? MIN_REFUND_YOCTO;
  let refundAtomic = paid - chargedAtomic, foldedAtomic = 0n;
  if (refundAtomic > 0n && refundAtomic < minRefund) {
    chargedAtomic += refundAtomic;
    foldedAtomic = refundAtomic;
    refundAtomic = 0n;
  }
  const authorRaw = author && kind === "success" && !waived
    ? authorPayoutRaw({ costYocto: costAtomic, feeYocto: feeAtomic, chargedYocto: chargedAtomic - foldedAtomic }, { usdNano: p.usdNano, yocto: p.atomic }, parseUsdNano(xnoUsd))
    : 0n;
  return { kind, terms: TERMS.EXACT, meteredNano: M, costAtomic, feeAtomic, chargedAtomic, refundAtomic, foldedAtomic, capped, authorPayoutRaw: authorRaw,
    ...(waived && { feeWaived: FEE_WAIVED }) };
}

/** PRICE_ROSE: today's estimate for the same bound graph is above the one the quote was sold on. */
export const priceRose = (freshEstimateNano, quotedEstimateNano) => BigInt(freshEstimateNano) > BigInt(quotedEstimateNano);

/** Lines as a record keeps them: [[nodeId, usdNano as a decimal string, flags]]. */
export const compactItems = (lines) => lines.map((l) => [l.nodeId, l.usdNano.toString(), l.fixed ? LINE_FIXED : 0]);

/** A record's compact items as lines again; anything unreadable gives null (the record's lines are unknown). */
export function linesOfItems(items) {
  if (!Array.isArray(items)) return null;
  const lines = [];
  for (const it of items) {
    if (!Array.isArray(it) || typeof it[0] !== "string" || typeof it[1] !== "string" || !/^[0-9]{1,30}$/.test(it[1])) return null;
    lines.push({ nodeId: it[0], usdNano: BigInt(it[1]), fixed: (Number(it[2]) & LINE_FIXED) === LINE_FIXED });
  }
  return lines;
}
