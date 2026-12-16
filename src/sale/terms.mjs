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
// Amounts are in a rail's atomic units (yoctoNEAR, micro-USDC) as integers;
// a rail passes its own grid and minimum refund. Nothing here reads a store,
// sends money or knows a rail's record fields: src/sale/workflow-sale.mjs
// orders the steps and each rail's port maps these values onto its record.

import { usdToYocto, settleYocto } from "../near/amount.mjs";
import { knownUsd } from "../usd.mjs";
import { parseUsdNano } from "../gate.mjs";
import { authorPayoutRaw } from "../author-payouts.mjs";
import { exactUsd } from "../custom-workflow.mjs";

/**
 * The terms a record can carry. A record without `terms` is deposit-1, and
 * nothing writes the field yet. exact-1 (a request of the estimate + 20%) is
 * reserved for the stage that adds it; this binary settles nothing on it.
 */
export const TERMS = Object.freeze({ LEGACY: "deposit-1", EXACT: "exact-1" });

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
 * collected, in Nano raw at the locked XNO/USD rate.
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
    authorPayoutRaw: authorRaw,
  };
}
