// What a creator is paid of a settled run, in raw XNO: integer arithmetic
// only. It lives on its own so the sale core's terms (src/sale/terms.mjs) can
// compute it without loading the payout queue (src/author-payouts.mjs), which
// loads the Nano wallet and nanocurrency (GPL-3.0): the sale core also runs a
// free listener's custom workflows, and a run paid by the operator's own API
// key must never load that code (tests/gpl-boundary.test.mjs). Moved here
// unchanged; src/author-payouts.mjs re-exports it.

// Convert only the fee actually collected, after model costs and the deposit cap.
// usdNano and xnoUsdNano share the same scale, so it cancels without rounding USD.
export function authorPayoutRaw(settlement, rate, xnoUsdNano) {
  const remaining = BigInt(settlement.chargedYocto) - BigInt(settlement.costYocto);
  const fee = BigInt(settlement.feeYocto);
  const collected = remaining <= 0n ? 0n : remaining < fee ? remaining : fee;
  if (xnoUsdNano <= 0n) throw new RangeError("author payouts need a positive locked XNO/USD rate");
  return collected * BigInt(rate.usdNano) * 10n ** 30n / (BigInt(rate.yocto) * xnoUsdNano);
}
