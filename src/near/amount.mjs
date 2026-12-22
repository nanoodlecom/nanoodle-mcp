/**
 * NEAR money math. Every on-chain amount is a BigInt of yoctoNEAR
 * (1 NEAR = 10^24 yocto); no floating point touches an amount, a comparison
 * or a conversion.
 *
 * A NEAR/USD rate is an exact pair: `usdNano` nano-dollars (1e-9 USD) buy
 * `yocto` yoctoNEAR. USD values are parsed into nano-dollars from their decimal
 * text (parseUsdNano, shared with the Nano rail), so "3.64" is exactly
 * 3_640_000_000 nano-dollars.
 */
import { randomInt as cryptoRandomInt } from "node:crypto";
// From usd.mjs itself, not through the Nano gate module that re-exports it: this module is
// loaded by the sale core (src/sale/terms.mjs), which a server that never touches Nano runs too,
// and an import of gate.mjs here made src/sale/words.mjs fail to load as a process's first module.
import { knownUsd, parseUsdNano } from "../usd.mjs";
import { NearError } from "./errors.mjs";

export const YOCTO_PER_NEAR = 10n ** 24n;
/** 0.000001 NEAR: deposits are whole multiples of this, so they are typeable. */
export const DUST_STEP_YOCTO = 10n ** 18n;
export const QUOTE_DUST_SLOTS = 999;
/** 0.00001 NEAR: refunds below this are not sent (gas would exceed them). */
export const MIN_REFUND_YOCTO = 10n ** 19n;

const NEAR_DECIMAL = /^(\d{1,15})(?:\.(\d{1,24}))?$/;

export function parseNearToYocto(text) {
  if (typeof text !== "string") throw new NearError("BAD_AMOUNT", "a NEAR amount must be a decimal string");
  const m = text.trim().match(NEAR_DECIMAL);
  if (!m) throw new NearError("BAD_AMOUNT", `not a NEAR amount: ${JSON.stringify(text.slice(0, 64))}`);
  const frac = (m[2] || "").padEnd(24, "0");
  return BigInt(m[1]) * YOCTO_PER_NEAR + BigInt(frac);
}

function toYocto(v) {
  if (typeof v === "bigint") return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  throw new NearError("BAD_AMOUNT", "a yocto amount must be a bigint or an integer string");
}

/**
 * Exact decimal NEAR, trailing zeros trimmed, never an exponent. With
 * maxDecimals < 24 the value is rounded half-up for display only.
 */
export function formatYoctoAsNear(yocto, { maxDecimals = 24 } = {}) {
  let v = toYocto(yocto);
  if (v < 0n) throw new NearError("BAD_AMOUNT", "negative NEAR amount");
  if (!Number.isInteger(maxDecimals) || maxDecimals < 0 || maxDecimals > 24) {
    throw new RangeError("maxDecimals must be an integer from 0 to 24");
  }
  const cut = 10n ** BigInt(24 - maxDecimals);
  if (cut > 1n) v = ((v + cut / 2n) / cut) * cut;
  const whole = v / YOCTO_PER_NEAR;
  const frac = (v % YOCTO_PER_NEAR).toString().padStart(24, "0").slice(0, maxDecimals).replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function usdNano(v, code) {
  try {
    return parseUsdNano(v);
  } catch (cause) {
    throw new NearError(code, `not a usable USD amount: ${JSON.stringify(typeof v === "string" ? v.slice(0, 64) : v)}`, { cause });
  }
}

export function rateFromNearUsd(nearUsd) {
  if (typeof nearUsd !== "string" && typeof nearUsd !== "number") {
    throw new NearError("BAD_RATE", "the NEAR/USD rate must be a number or a decimal string");
  }
  const nano = usdNano(nearUsd, "BAD_RATE");
  if (nano <= 0n) throw new NearError("BAD_RATE", "the NEAR/USD rate must be greater than zero");
  return { usdNano: nano, yocto: YOCTO_PER_NEAR, nearUsd: String(nearUsd).trim() };
}

function checkRate(rate) {
  if (!rate || typeof rate.usdNano !== "bigint" || typeof rate.yocto !== "bigint" || rate.usdNano <= 0n || rate.yocto <= 0n) {
    throw new NearError("BAD_RATE", "a rate needs positive bigint usdNano and yocto");
  }
}

export function usdToYocto(usd, rate, mode) {
  checkRate(rate);
  if (mode !== "floor" && mode !== "ceil") throw new TypeError('mode must be "floor" or "ceil"');
  const num = usdNano(usd, "BAD_AMOUNT") * rate.yocto;
  return mode === "ceil" ? (num + rate.usdNano - 1n) / rate.usdNano : num / rate.usdNano;
}

function roundUpToStep(v, step) {
  return ((v + step - 1n) / step) * step;
}

/**
 * The deposit for a quote: the USD deposit converted at the rate (rounded up to
 * a whole 0.000001 NEAR), plus 1-999 steps of random dust so the amount is
 * unique among open quotes. `isTaken(amount)` reports amounts already in use.
 */
export function depositYocto(depositUsd, rate, isTaken, randomInt = cryptoRandomInt, { minDust = 1, baseYocto = null } = {}) {
  if (typeof isTaken !== "function") throw new TypeError("isTaken must be a function");
  if (!Number.isInteger(minDust) || minDust < 1 || minDust > QUOTE_DUST_SLOTS) throw new RangeError(`minDust must be a whole number of steps from 1 to ${QUOTE_DUST_SLOTS}`);
  // An exact-1 quote passes its base in yocto (its cap on the grid), computed once in src/sale/terms.mjs.
  if (baseYocto !== null && (typeof baseYocto !== "bigint" || baseYocto <= 0n || baseYocto % DUST_STEP_YOCTO !== 0n)) throw new RangeError("baseYocto must be a positive whole number of dust steps");
  const base = baseYocto ?? roundUpToStep(usdToYocto(depositUsd, rate, "ceil"), DUST_STEP_YOCTO);
  // Dust stays within 1-999 steps (at most 0.000999 NEAR), always. Exact-1
  // quotes start it at 10 steps (src/sale/terms.mjs EXACT_MIN_DUST), so the
  // dust that always comes back is never below the minimum refund.
  for (let tries = 0; tries < 200; tries++) {
    const k = randomInt(minDust, QUOTE_DUST_SLOTS + 1);
    // A raised floor is a promise (the tag comes back above the minimum refund): a draw outside it is not used.
    if (minDust > 1 && !(Number.isInteger(k) && k >= minDust && k <= QUOTE_DUST_SLOTS)) continue;
    const amount = base + BigInt(k) * DUST_STEP_YOCTO;
    if (!isTaken(amount)) return amount;
  }
  for (let k = minDust; k <= QUOTE_DUST_SLOTS; k++) {
    const amount = base + BigInt(k) * DUST_STEP_YOCTO;
    if (!isTaken(amount)) return amount;
  }
  throw new NearError("NO_UNIQUE_AMOUNT", "every deposit amount at this price is held by an open quote; try again later");
}

/**
 * Settlement at the quote's locked rate:
 *   cost    = ceil(costUsd at rate)            (rounded up, so the operator is never short of the cost)
 *   fee     = floor(cost / 5)                  (20% of the actual cost, rounded down)
 *   charged = min(cost + fee, cap)
 *   refund  = deposit - charged, folded into charged when below minRefundYocto
 * `deposit` is everything that was sent; `cap` (default: the same) is the most
 * a run can be charged. A quote's cap is its USD deposit without the unique
 * dust, so the dust comes back with the refund unless the whole refund is
 * below minRefundYocto. `foldedYocto` is the
 * part of the charge that is change too small to send, never cost or fee.
 * An unknown cost charges nothing and refunds the whole deposit.
 * `noFee`: the fee is 0 (src/sale/terms.mjs FEE_WAIVED).
 */
export function settleYocto({ depositYocto: deposit, capYocto: cap = deposit, costUsd, rate, minRefundYocto = MIN_REFUND_YOCTO, noFee = false }) {
  if (typeof deposit !== "bigint" || deposit < 0n) throw new NearError("BAD_AMOUNT", "depositYocto must be a non-negative bigint");
  if (typeof cap !== "bigint" || cap < 0n || cap > deposit) throw new NearError("BAD_AMOUNT", "capYocto must be a bigint from 0 to the deposit");
  if (typeof minRefundYocto !== "bigint" || minRefundYocto < 0n) throw new NearError("BAD_AMOUNT", "minRefundYocto must be a non-negative bigint");
  checkRate(rate);
  const known = knownUsd(costUsd) != null;
  let costYocto = 0n;
  let feeYocto = 0n;
  let chargedYocto = 0n;
  if (known) {
    costYocto = usdToYocto(typeof costUsd === "string" ? costUsd.trim() : costUsd, rate, "ceil");
    feeYocto = noFee ? 0n : costYocto / 5n;
    chargedYocto = costYocto + feeYocto;
    if (chargedYocto > cap) chargedYocto = cap;
  }
  let refundYocto = deposit - chargedYocto;
  let foldedYocto = 0n;
  if (refundYocto > 0n && refundYocto < minRefundYocto) {
    chargedYocto += refundYocto;
    foldedYocto = refundYocto;
    refundYocto = 0n;
  }
  return { known, costYocto, feeYocto, chargedYocto, refundYocto, foldedYocto };
}
