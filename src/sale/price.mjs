// price_noodle and a quote's structured pricing under exact-1, the same on every
// rail. A rail adds only its own figures: the money at the rate a quote would
// lock (exactQuoteMoney), the cap in its asset and its rate line. The words and
// the USD figures come from here, so the same graph is priced the same in USD
// whichever rail is asked.
import { TERMS, capNanoOf, usdOfNano } from "./terms.mjs";
import { knownUsd, parseUsdNano } from "../usd.mjs";
import { ESTIMATE_PHRASE, failureWords, onFailureTerms, LOST_FILE_TERMS, ON_LOST_FILE } from "./words.mjs";

/** Display only. Derive the checkout breakdown from the stored quote, never
 * today's catalog or sale mode. No graph fields, inputs or wallet data. */
export function checkoutPrice(record) {
  if (!record || knownUsd(record.estimatedCostUsd) == null || knownUsd(record.depositUsd) == null) return null;
  const { terms = TERMS.LEGACY } = record;
  if (terms !== TERMS.LEGACY && terms !== TERMS.EXACT) return null;
  const models = parseUsdNano(record.estimatedCostUsd), deposit = parseUsdNano(record.depositUsd);
  const total = capNanoOf(models);
  if (total > deposit || !deposit) return null;
  return { exact: terms === TERMS.EXACT, models: usdOfNano(models), fee: usdOfNano(total - models),
    total: usdOfNano(total), cap: usdOfNano(deposit), change: usdOfNano(deposit - total) };
}

/** What an exact-1 sale says about why its deposit is what it is (structured `pricing.deposit.why`). */
export const EXACT_DEPOSIT_WHY = "the most you can be charged: the most these models can cost, plus 20%";

/**
 * An exact-1 quote's priced steps, each at the most it can cost (structured
 * `price.estimatedCost.items`), and the lines its answer lists them in. Every
 * rail's quote shows them alike.
 */
export function quotedSteps(prepared, { allFixed, estimateUsd, capUsd }) {
  const items = prepared.lines.map((l, i) => ({ nodeId: l.nodeId, node: prepared.pricing.items[i].node, model: prepared.pricing.items[i].model,
    basis: prepared.pricing.items[i].basis, usd: usdOfNano(l.usdNano), fixedPrice: l.fixed }));
  const lines = [`Priced steps (the most each can cost; ${allFixed ? "fixed prices" : "the run is charged what it uses"}):`,
    ...items.map((i) => `- ${i.node} (${i.model}): $${i.usd} — ${i.basis}`),
    `Total: $${estimateUsd}; with the 20% service fee, at most $${capUsd}.`];
  return { items, lines };
}

/**
 * The deposit-1 fields of structured pricing, with the meanings exact-1 gives
 * them (design section 3.8): the deposit and the likely charge are the most
 * you can be charged, with no headroom above it, so the likely refund is the
 * tag alone; the summary is the exact-1 one.
 */
export function exactPricingFields(sp, { capUsd, summary }) {
  sp.deposit = { ...sp.deposit, usd: capUsd, headroom: "1", why: EXACT_DEPOSIT_WHY };
  sp.likelyCharge = { usd: capUsd };
  sp.likelyChargeUsd = capUsd;
  sp.refund = { ...sp.refund, likelyUsd: "0" };
  sp.summary = summary;
}

/**
 * price_noodle under exact-1: the exact terms, the priced steps at the most
 * each can cost, and the structured fields with the meanings an exact-1 quote
 * gives them (deposit and likely charge = the most you can be charged). None
 * of the deposit-1 money sentences (deposit, headroom, likely charge, refund)
 * are said: they do not apply to these terms.
 *
 * `money`: exactQuoteMoney at the rate a quote would lock, or null when there
 * is no rate (then the figures the formula gives in USD). `inAsset`: the
 * rail's words for the cap in its asset, appended to the cap ("" for none).
 * `rateLine`: the rail's rate line, or null. `sinksOnly`: the price of a
 * workflow whose recipe is not the caller's (words.mjs failureWords).
 */
export function exactPriceFigures(result, { computed, estimate, lines, note = null, money = null, inAsset = "", rateLine = null, sinksOnly = false }) {
  const sc = result.structuredContent;
  if (!sc?.pricing) return result;
  const pricing = computed.pricing;
  const capUsd = usdOfNano(capNanoOf(estimate.estimateNano)), estimateUsd = usdOfNano(estimate.estimateNano);
  const allFixed = estimate.fixedNano === estimate.estimateNano;
  // A quote's least and its fixed price in USD are what the amounts it charges are worth (exactQuoteMoney).
  const fixedUsd = money ? usdOfNano(money.fixedUsdNano) : capUsd;
  const floorUsd = allFixed ? fixedUsd
    : estimate.fixedNano > 0n ? usdOfNano(money ? money.floorUsdNano : estimate.fixedNano + estimate.fixedNano / 5n) : "0";
  sc.terms = TERMS.EXACT;
  sc.price = {
    minUsd: floorUsd, maxUsd: capUsd,
    estimatedCost: { usd: estimateUsd, items: lines.map((l, i) => ({ nodeId: l.nodeId, node: pricing.items[i].node, usd: usdOfNano(l.usdNano), fixedPrice: l.fixed })) },
    serviceFee: { rate: "0.2", appliesTo: "actual model cost" },
    onFailure: onFailureTerms({ sinksOnly }), onLostFile: ON_LOST_FILE,
  };
  const least = allFixed ? ` This graph has fixed prices only: if it succeeds with every file collected you pay exactly $${fixedUsd}.`
    : floorUsd !== "0" ? ` When every file is collected you will pay at least $${floorUsd} (its fixed-price steps plus 20%).` : "";
  const summary = `This server sells on exact terms: you pay the model cost the run actually uses plus a 20% service fee, never more than $${capUsd}${inAsset}: ${ESTIMATE_PHRASE}, $${estimateUsd}, plus 20%.${least}`;
  exactPricingFields(sc.pricing, { capUsd, summary });
  const refusals = computed.safety?.refusals || [];
  const text = [
    summary,
    "A quote states the exact amount to send, with a small tag on top that identifies your payment and always comes back. Everything you are not charged returns right after the run. " +
      (sinksOnly ? failureWords({ sinksOnly })
        : "If the run fails after some steps ran, you pay only those steps' model cost, with no service fee, and you receive what they produced; if nothing ran, everything you sent comes back.") + ` ${LOST_FILE_TERMS}`,
    ...(note ? ["", note] : []),
    "",
    ...(computed.safety?.ok === false
      ? [`This workflow cannot run on this server as written: ${refusals.length} problem${refusals.length === 1 ? "" : "s"}, listed at the end. The figures below are what it would cost once fixed.`] : []),
    `Priced steps (the most each can cost; ${allFixed ? "fixed prices" : "the run is charged what it uses"}):`,
    ...(lines.length ? lines.map((l, i) => `- ${pricing.items[i].node} (${pricing.items[i].model}): $${usdOfNano(l.usdNano)} — ${pricing.items[i].basis}`) : ["- no paid model steps"]),
    `Total: $${estimateUsd}; with the 20% service fee, at most $${capUsd}.`,
    ...(rateLine ? [rateLine] : []),
    ...(pricing.conditional ? ["", "The most reserves for every branch. The run is charged only for the steps that run."] : []),
    ...(refusals.length ? ["", "Problems to fix before this can run:", ...refusals.map((x) => `- ${x.message}`)] : []),
  ];
  return { ...result, content: [{ type: "text", text: text.join("\n") }] };
}
