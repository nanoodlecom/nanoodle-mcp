// Nano and NanoUSD saved tools use deposit terms, outside the workflow sale.
// The cold estimate for tools/list does not know this call's inputs or all
// the possible repair requests. Never use it alone to open a paid quote.
import { DEFAULT_LIMITS, pricedLines } from "../custom-workflow.mjs";
import { ParamsError } from "../tools.mjs";
import { parseUsdNano } from "../usd.mjs";
import { capNanoOf, saleEstimate, usdOfNano } from "./terms.mjs";

export async function savedPatchlingDeposit(registry, name, args, { forecast, pin, maxDepositUsd = DEFAULT_LIMITS.maxDepositUsd }) {
  const prepared = await registry.priceSavedCall?.({ name, arguments: args });
  const pricing = prepared?.pricing;
  const priced = pricedLines(pricing);
  if (!priced || !pricing.requestLimits?.length) {
    throw new ParamsError("This server cannot price all of the saved workflow's model calls. No payment was requested.");
  }
  // Honor an operator pin only when it covers the model calls and the fee.
  // Without a pin keep the usual high-water headroom.
  const deposit = pin ?? Math.max(forecast, pricing.depositUsd);
  const minimum = capNanoOf(saleEstimate(priced).estimateNano);
  if (!Number.isFinite(deposit) || deposit > maxDepositUsd) {
    throw new ParamsError(`This saved workflow exceeds the server's $${maxDepositUsd} deposit limit. No payment was requested.`);
  }
  if (parseUsdNano(deposit) < minimum) {
    throw new ParamsError(`This saved workflow needs at least $${usdOfNano(minimum)} including the service fee. Its configured deposit is too low. No payment was requested.`);
  }
  return deposit;
}
