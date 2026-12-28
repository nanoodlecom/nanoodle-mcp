/**
 * run_noodle on the NanoUSD door, sold through the sale core (stage S7).
 *
 * The door's route (src/pay/route-core.mjs over the NanoUSD adapter) finds
 * the payment, keeps the records in its durable store and sends money back,
 * once per sale. Everything else about a custom graph is the sale core's
 * (src/sale/workflow-sale.mjs), as on the NEAR and Nano rails: the paid-server
 * safety check, binding, the priced-request guard, exact-1 terms, the meter,
 * a failed run settled for the steps that ran with no fee and its finished
 * outputs delivered (design D3), and recover() after a restart. Nothing of it
 * is copied here: this module is the NanoUSD RailPort and the words of its
 * answers.
 *
 * NanoUSD specifics (design 2.4): the pair is the 1:1 peg at 10^30 raw per
 * NANUSD (verified live before the flag can be turned on: unit-check.mjs), the
 * grid is one micro-NANUSD, every quote has its own tag on top of the cap, and
 * change below one micro-NANUSD is kept (minRefundAtomic). NanoUSD has no
 * author payout (design F14), so a graph that names an author is not quoted
 * here, as on a NEAR server with no payout wallet. A failed run's outputs are
 * in its reply (kept in memory for a replay in this process, and the reply
 * says only that: PARTIAL_IN_MEMORY) and its steps in the status view; no text
 * is written to disk. Where the operator's Nano wallet pays the model steps,
 * each run has a budget of its quote's most (fundFor), as on the Nano and NEAR
 * rails: an invoice past it is refused before it is paid.
 *
 * The same port carries the door's deposit-terms records (saved tools) through
 * recovery: recover(), interrupt(), abandon() and oweRefund() read only the
 * fields both kinds of record share.
 */
import {
  createWorkflowSale, recover as recoverSale, RUN_NOODLE,
} from "../sale/workflow-sale.mjs";
import {
  TERMS, exactQuoteMoney, usdOfNano, nanoOfAtomic, linesOfItems, saleEstimate, exactRefusals,
} from "../sale/terms.mjs";
import { compactNodes } from "../sale/meter.mjs";
import {
  exactQuoteLines, onFailureTerms, ON_LOST_FILE, feeWaivedWords, finishedStepsWords, partialStepsOf, partialStepView, partialStepsWords, partialOverrunWords,
  PARTIAL_PENDING, everythingSentWords, overrunWords,
} from "../sale/words.mjs";
import { quotedSteps, exactPriceFigures } from "../sale/price.mjs";
import { DEFAULT_LIMITS, pricedLines } from "../custom-workflow.mjs";
import { computePrice, priceNoodleResult } from "../tools.mjs";
import { freeMediaPrice } from "../free-media.mjs";
import { parseUsdNano } from "../usd.mjs";
import { hostedRunTimeout } from "../hosted-run.mjs";
import { RAW_PER_NANUSD, MICRO_RAW, rawToUsd, rawToUsdExact } from "./units.mjs";
import { NANUSD_STRAY_WORDS } from "./adapter.mjs";
import { ROUTE_STATUSES, HELD_WORDS } from "../pay/route-core.mjs";
import { runFundingBudget } from "../run-funding.mjs";

/** The peg, as the sale core reads a pair: 1 USD (1e9 nano-USD) = 10^30 raw. */
export const NANUSD_PAIR = Object.freeze({ usdNano: 1_000_000_000n, atomic: RAW_PER_NANUSD });

export const NANUSD_PRICE_NOTE =
  "This server is paid in NanoUSD (NANUSD), 1 NANUSD = 1 USD. Call run_noodle with the same arguments for a quote: it asks " +
  "for the most above plus a few millionths of a NANUSD that make the amount unique and always come back. Nothing is charged until you send " +
  "the transfer, and a workflow with any safety problem listed here is not quoted.";

/** The tool line run_noodle carries in tools/list on this door. */
export const NANUSD_SALE_LINE = "paid in NANUSD on the NanUSD network: you send the most the run can cost plus a small tag, are charged the model cost the run actually uses + 20%, and the rest comes back automatically in NANUSD";

const NO_AUTHOR_PAYOUT = "This workflow names a creator to be paid, and NanoUSD has no creator payout. Nothing was quoted or charged.";
/**
 * The end of a failed_partial reply on this door. Its outputs are kept in this
 * process's memory only (no result text is written to disk here), so the reply
 * does not promise a replay of them (the rails that keep them for 24 hours say
 * PARTIAL_KEPT): a replay after a restart shows the steps and the receipt.
 */
export const PARTIAL_IN_MEMORY = "Save these outputs now: this server keeps them in memory only. Repeating this call with the same _payment_id shows this receipt again, and these outputs only until the server restarts. Do not pay again.";
const STILL_PROCESSING = (id) => `payment ${id} is still being processed — call again in a moment with the same arguments.`;
const errResult = (text, structuredContent = undefined) => ({ content: [{ type: "text", text }], ...(structuredContent && { structuredContent }), isError: true });
const nanusd = (raw) => `${rawToUsdExact(raw)} NANUSD`;
/** Pending quotes and expired ones still inside their late-payment window wait for a payment. */
const UNPAID = new Set(["pending", "expired"]);
const ENDED = new Set(["settled", "failed", "rejected"]);

/**
 * @param {object} o
 * @param {object} o.registry   loadTools() of the server (remote)
 * @param {object} o.route      createNanusdGate(...) over the door's store
 * @param {string} [o.baseUrl]  the NanoGPT origin price_noodle reads catalogs from
 * @param {Function} [o.fetch]
 * @param {(line: string) => void} [o.log]
 * @param {() => number} [o.now]
 * @param {string} [o.publicBase]
 * @param {object} [o.funding]  wallet mode: { run, debited, overBudget, rateMoved, pair() } of the operator's Nano wallet (src/run-funding.mjs)
 */
export function createNanusdSale({ registry, route, baseUrl, fetch = globalThis.fetch, log = () => {}, now = Date.now, publicBase = "", limits = DEFAULT_LIMITS, funding = null }) {
  const L = { ...DEFAULT_LIMITS, ...(limits || {}) };
  const sale = createWorkflowSale({
    limits: L,
    // Saved tools keep their deposit terms on this door, so the core never prices one here.
    catalogsFor: async () => { throw new Error("saved tools are not sold through the sale core on the NanoUSD door"); },
    runLimitMs: hostedRunTimeout(), now,
  });
  const merchant = route.adapter.merchant;
  /** In memory only (callers' text): each run's step names, for a failed run's reply and status. */
  const stepNames = new Map();
  const details = new Map();

  /* ---------------- the record in the sale's names ---------------- */

  const nanoOf = (v) => { try { return parseUsdNano(v); } catch { return null; } };
  const bigOf = (v) => (typeof v === "string" && /^[0-9]{1,60}$/.test(v) ? BigInt(v) : null);

  /** A record in the sale's names (the RailPort's read). Never throws: what an odd record lacks is null. */
  function view(q) {
    const s = q.sale ?? {};
    return {
      id: q.id, status: q.status, terms: s.terms ?? null,
      paidAtomic: q.payment?.amountAtomic ?? null, baseAtomic: s.baseRaw ?? null,
      capNano: nanoOf(s.depositUsd), estimateNano: nanoOf(s.estimatedCostUsd), capAtomic: bigOf(s.capRaw),
      lines: linesOfItems(s.items), depositUsd: s.depositUsd ?? null, estimatedCostUsd: s.estimatedCostUsd ?? null,
      pair: { usdNano: q.pair?.usdNano, atomic: q.pair?.atomic }, xnoUsd: null,
      // Quote amounts are whole micro-NANUSD; change below one is kept, not sent (design 2.4).
      grid: MICRO_RAW, minRefundAtomic: MICRO_RAW,
      author: null,
      bound: true, boundGraphHash: s.boundGraphHash ?? null, catalogDefaults: Array.isArray(s.catalogDefaults) ? s.catalogDefaults : [],
      savedWorkflowKey: null, deliver: "all",
      settlement: q.settlement ? { refundAtomic: q.settlement.refundRaw, kind: q.settlement.kind === "failed_partial" ? "failed_partial" : "success" } : null,
      finishedAt: q.finishedAt ?? null, outcome: q.outcome ?? null, refundId: q.refundId ?? null, refundWaived: q.refundWaived === true,
      stray: false, runBy: q.runBy, expiresAt: q.expiresMs,
    };
  }

  /**
   * The NanoUSD RailPort over one record. Writes are the store's (durable before they return); sends are the route's.
   * `fund`: the wallet-mode run budget (fundFor), or null where model steps are paid with an API key.
   */
  function portFor(id, { fund = null } = {}) {
    return {
      read: view,
      persist: (patch) => route.update(id, patch),
      ready: null,
      retryable: () => errResult(STILL_PROCESSING(id)),
      fund,
      // A run's text is kept in its reply and in memory for a replay in this process, never on disk.
      storeText: () => null,
      send: ({ reason, amountAtomic }) => route.sendFor(id, { reason, amountAtomic }),
      // A sale that owes nothing back (a charge that took everything, change folded in) records that it is owed nothing.
      refundFields: (r) => (r.refundId ? { refundId: r.refundId } : r.status === "none" ? { refundWaived: true } : {}),
      settlementFields(s, { partial = null } = {}) {
        return {
          settlement: {
            kind: s.kind === "failed_partial" ? "failed_partial" : "success", terms: TERMS.EXACT,
            meteredUsd: usdOfNano(s.meteredNano), exact: s.exact !== false,
            costRaw: s.costAtomic.toString(), feeRaw: s.feeAtomic.toString(), chargedRaw: s.chargedAtomic.toString(),
            refundRaw: s.refundAtomic.toString(), foldedRaw: s.foldedAtomic.toString(), capped: s.capped === true,
            nodes: compactNodes(s.nodes ?? []),
            ...(s.reportedUsd != null && { reportedUsd: String(s.reportedUsd) }),
            ...(s.limitHit && { limitHit: { nodeId: s.limitHit.nodeId == null ? null : String(s.limitHit.nodeId) } }),
            ...(s.overrun && { overrun: true }), ...(s.feeWaived && { feeWaived: s.feeWaived }),
          },
          ...(partial && { partial: { count: partial.count } }),
        };
      },
      progress: {
        workflow(state) {
          if (stepNames.has(id) || !Array.isArray(state?.nodes)) return;
          if (stepNames.size >= 500) stepNames.delete(stepNames.keys().next().value);
          stepNames.set(id, new Map(state.nodes.filter((n) => n && typeof n.id === "string").map((n) => [n.id, { name: n.name ?? null, type: n.type ?? null }])));
        },
        finished: () => ({}),
        clear() {},
      },
      remember(body) {
        if (body?.details) {
          if (details.size >= 500) details.delete(details.keys().next().value);
          details.set(id, body.details);
        }
      },
      pending(rec, e) {
        if (e?.code === "STATE_DURABILITY_UNCERTAIN") throw e;
        log(`nanusd payment ${id}: ${rec.settlement?.kind === "failed_partial" ? "failed" : "settled"} run is waiting for its last steps (${e?.code || String(e?.message || e).slice(0, 120)}); retrying`);
        return errResult(rec.settlement?.kind === "failed_partial" ? PARTIAL_PENDING
          : "Your run finished and its charge is recorded. The return of the rest of your payment is being finalized: call again with the same arguments and _payment_id to receive the result and receipt. Do not pay again.");
      },
      settled(rec, refund, body) {
        if (!body) return answer(rec);
        if (rec.settlement?.kind === "failed_partial") {
          return route.remember(id, {
            content: [{ type: "text", text: rec.error ?? "The run failed." }, ...(body.content || []),
              ...(body.details ? [{ type: "text", text: body.details }] : []),
              { type: "text", text: partialWords(rec) }, { type: "text", text: `${receiptText(rec)} ${PARTIAL_IN_MEMORY}` }],
            structuredContent: { receipt: receiptOf(rec) }, isError: true,
          });
        }
        return route.remember(id, { ...body, content: [...(body.content || []), { type: "text", text: receiptText(rec) }],
          structuredContent: { ...(body.structuredContent || {}), receipt: receiptOf(rec) } });
      },
      answer: (rec) => answer(rec),
      note(text) { log(`nanusd: ${text} (payment ${id})`); },
    };
  }

  /* ---------------- receipts and answers ---------------- */

  /** Exact-1 receipt: every figure is raw that moved (or is owed, and moves) on the NanUSD network. */
  function receiptOf(q) {
    if (!q?.payment) return null;
    const st = q.settlement;
    const paid = BigInt(q.payment.amountAtomic);
    const send = route.send(q.id);
    // Without a settlement a paid sale that ended is owed everything it was paid (refundAll, abandon, interrupt, late).
    const refund = st ? BigInt(st.refundRaw) : ENDED.has(q.status) && !q.refundWaived ? paid : 0n;
    const charged = st ? BigInt(st.chargedRaw) : 0n;
    const success = st?.kind === "success";
    const kind = st?.kind ?? q.outcome ?? q.status;
    return {
      quoteId: q.id, rail: q.rail, asset: q.asset, network: q.network, terms: TERMS.EXACT, kind,
      paidRaw: paid.toString(), chargedRaw: charged.toString(), costRaw: st?.costRaw ?? "0", feeRaw: st?.feeRaw ?? "0",
      refundRaw: refund.toString(), foldedRaw: st?.foldedRaw ?? "0",
      chargedUsd: rawToUsdExact(charged), modelCostUsd: st?.meteredUsd ?? "0",
      legs: {
        callerPayment: { ref: q.payment.ref, from: q.payment.payer, to: q.merchant, amountAtomic: paid.toString(), amountDisplay: nanusd(paid), amountUsd: rawToUsdExact(paid) },
        modelPayment: { derived: true, rateSource: q.pair?.source ?? null, pair: q.pair, amountUsd: st?.meteredUsd ?? "0" },
        refund: refund > 0n ? { ref: send?.status === "sent" ? send.ref : null, status: send?.status ?? "owed", to: q.payment.payer,
          amountAtomic: refund.toString(), amountDisplay: nanusd(refund), amountUsd: rawToUsdExact(refund), kind: success ? "change" : "refund" } : null,
      },
      ...(st?.feeWaived && { feeWaived: st.feeWaived }),
      markup: st?.feeWaived ? "model cost, no fee" : success ? "model cost + 20%" : st ? "model cost of the steps that ran, no fee" : "nothing charged",
      ...((st?.kind === "failed_partial" || finishedStepsWords(steps(q))) && { nodes: steps(q).map(partialStepView), ...(st.limitHit && { limitHit: { nodeId: st.limitHit.nodeId ?? null } }) }),
    };
  }

  const steps = (q) => (q.settlement
    ? partialStepsOf(q.settlement.nodes, { names: stepNames.get(q.id) ?? new Map(), limitNodeId: q.settlement.limitHit?.nodeId ?? null })
    : []);

  /** What each step of a failed_partial run costs, and our estimate's error when the steps cost more than the quote's bound. */
  function partialWords(q) {
    const st = q.settlement;
    const chargedUsd = rawToUsdExact(BigInt(st.chargedRaw));
    const capped = st.capped ? { modelUsd: st.meteredUsd, chargedUsd } : null;
    const estimateUsd = q.sale?.estimatedCostUsd;
    let above = false;
    try { above = parseUsdNano(st.meteredUsd) > parseUsdNano(estimateUsd); } catch { above = false; }
    return partialStepsWords(steps(q), { capped })
      + (above ? ` ${partialOverrunWords({ modelUsd: st.meteredUsd, estimateUsd, chargedUsd: capped ? chargedUsd : null, capped: st.capped === true })}` : "");
  }

  /** " (sent in block <hash>)" once the sale's send went out. */
  function sentBlock(q) {
    const s = route.send(q.id);
    return s?.status === "sent" && typeof s.ref === "string" && s.ref ? ` (sent in block ${s.ref})` : "";
  }

  function receiptText(q) {
    const st = q.settlement;
    const paid = BigInt(q.payment.amountAtomic), charged = BigInt(st.chargedRaw), cost = BigInt(st.costRaw), back = BigInt(st.refundRaw);
    const sent = `Receipt: you sent ${nanusd(paid)} (block ${q.payment.ref}).`;
    const cappedWords = st.capped ? ", capped at the most this quote allows" : "";
    let charge;
    if (st.kind === "failed_partial") {
      charge = `Charged ${nanusd(charged)}: the model cost of the steps that ran, $${st.meteredUsd}, with no service fee${cappedWords}.`;
    } else {
      charge = `Charged ${nanusd(charged)}: the model cost this run used, $${st.meteredUsd} (${nanusd(cost < charged ? cost : charged)}), ` +
        (st.feeWaived ? `with no service fee${cappedWords}. ${feeWaivedWords(st.feeWaived)}` : `plus the 20% service fee (${nanusd(charged > cost ? charged - cost : 0n)})${cappedWords}.`) +
        finishedStepsWords(steps(q));
      if (st.overrun) {
        charge += " " + overrunWords({ modelUsd: st.meteredUsd, estimateUsd: q.sale?.estimatedCostUsd ?? "?", chargedUsd: rawToUsdExact(charged), capped: st.capped === true });
      }
    }
    const folded = BigInt(st.foldedRaw ?? "0");
    const backWords = back === 0n
      ? (folded > 0n ? `The ${nanusd(folded)} left over is less than one micro-NANUSD, too little to send, so it is kept.` : "Nothing was left to return.")
      : `${nanusd(back)} ${route.send(q.id)?.status === "sent" ? "was returned" : "is being returned"} to ${q.payment.payer}${sentBlock(q)}.`;
    return `${sent} ${charge} ${backWords}`;
  }

  function refundLine(q) {
    const paid = nanusd(BigInt(q.payment.amountAtomic));
    const s = route.send(q.id);
    if (s?.status === "sent") return `Refund: all ${paid} you sent was refunded in full to ${s.to}${sentBlock(q)}.`;
    return `Refund: all ${paid} you sent is being refunded in full to ${q.payment.payer}. Contact the operator if it does not arrive.`;
  }

  /** The stored outcome of a record (a replay, or the answer after a restart). */
  function answer(q) {
    const kept = route.remembered(q.id);
    if (kept) return kept;
    if (UNPAID.has(q.status) && !q.payment) {
      return q.status === "expired"
        ? errResult(`Quote ${q.id} expired before a payment arrived. Do not pay it: request a new quote. A payment that still arrives is refunded in full.`)
        : { content: [{ type: "text", text: `Payment for ${q.id} has not been detected yet (status: pending). Pay the exact quoted amount, wait for it to confirm, then call again with the same _payment_id.` }],
          structuredContent: { payment: route.paymentBlock(q, publicBase) } };
    }
    if (q.status === "settled" || q.settlement) {
      const st = q.settlement;
      if (q.status === "running") return errResult(STILL_PROCESSING(q.id));
      return errResult(st?.kind === "failed_partial"
        ? `This run failed after some steps ran. What they produced was not retained across a server restart, and the run is not repeated.\n\n${partialWords(q)}\n\n${receiptText(q)}`
        : `This workflow finished and its payment was settled before the server restarted. The result text was not retained, and this payment will not run the workflow again. Request a new quote to generate another result.\n\n${receiptText(q)}`,
        { receipt: receiptOf(q) });
    }
    if (ENDED.has(q.status)) {
      const words = everythingSentWords(q.error ?? "The run did not complete.");
      const said = [words, ...(details.has(q.id) ? [details.get(q.id)] : []), q.payment ? refundLine(q) : "Nothing was paid."];
      return errResult(said.join("\n\n"), q.payment ? { receipt: receiptOf(q) } : undefined);
    }
    return errResult(STILL_PROCESSING(q.id));
  }

  /* ---------------- quote ---------------- */

  /**
   * A run_noodle quote on exact-1 terms: the sale core prepares, binds and prices
   * the call (refusals are thrown as the door has always thrown them), and the
   * amount is the cap (E + 20%) in raw at the peg, on the micro grid, plus this
   * quote's own tag.
   */
  async function quote(name, args, ctx, { callKey }) {
    const prepared = await sale.prepare({ registry, name: RUN_NOODLE, args, tool: null },
      { terms: TERMS.EXACT, allowFreeMedia: !ctx?.paymentTool });
    if (prepared.freeMedia) return sale.runFreeMedia(registry, prepared, ctx);
    if (prepared.author) return errResult(NO_AUTHOR_PAYOUT);
    const v = sale.recordValues(prepared);
    const money = exactQuoteMoney({ estimateNano: v.estimateNano, fixedNano: v.fixedNano, pair: NANUSD_PAIR, grid: MICRO_RAW });
    const q = await route.issueQuote({
      tool: RUN_NOODLE, usdEstimate: v.depositUsd, callKey: callKey(), baseAtomic: money.baseAtomic,
      fields: { sale: {
        terms: TERMS.EXACT, depositUsd: v.depositUsd, estimatedCostUsd: v.estimatedCostUsd,
        capRaw: money.capAtomic.toString(), floorRaw: money.floorAtomic.toString(), baseRaw: money.baseAtomic.toString(),
        items: v.items, argsHash: v.argsHash, boundGraphHash: v.boundGraphHash, catalogDefaults: v.catalogDefaults,
      } },
    });
    return quoteAnswer(q, { prepared, money });
  }

  /** The exact-1 price in NANUSD (src/sale/words.mjs exactQuoteLines), the payment block and the priced steps. */
  function quoteAnswer(q, { prepared, money }) {
    const s = q.sale, pricing = prepared.pricing;
    const { estimateNano, fixedNano } = prepared.estimate;
    const up = (a) => ((a + MICRO_RAW - 1n) / MICRO_RAW) * MICRO_RAW, down = (a) => (a / MICRO_RAW) * MICRO_RAW;
    const amount = BigInt(q.depositAtomic), tag = amount - money.baseAtomic;
    const allFixed = fixedNano === estimateNano;
    const floorUsd = !allFixed && fixedNano > 0n ? usdOfNano(money.floorUsdNano) : null;
    const fixedUsd = usdOfNano(money.fixedUsdNano);
    const words = exactQuoteLines({
      header: "NanoUSD (NANUSD) on the NanUSD network", unit: "NANUSD", amount: rawToUsd(amount), payTo: q.merchant,
      capUsd: s.depositUsd, capAmount: rawToUsd(up(money.capAtomic)), capAmountExact: up(money.capAtomic) === money.capAtomic, fixedUsd,
      estimateUsd: s.estimatedCostUsd, floorUsd, floorAmount: floorUsd ? rawToUsd(down(money.floorAtomic)) : null,
      allFixed, textSteps: pricing.items.some((i) => i.type === "llm" || i.type === "decide"), tag: rawToUsd(tag),
      returnTo: "the account that paid, in NANUSD", partialOnFailure: true, sinksOnly: false, smallestUnit: "raw (10^-30 NANUSD)",
      rateLine: `Rate: 1 NANUSD = $1 (the issuer's peg). Then call run_noodle again with the same arguments plus "_payment_id": "${q.id}". Quote expires ${q.expiresAt}.`,
    });
    const { items, lines } = quotedSteps(prepared, { allFixed, estimateUsd: s.estimatedCostUsd, capUsd: s.depositUsd });
    // The exact amount, then what any other transfer does: it is not this payment, and it is not sent back by itself.
    return {
      content: [{ type: "text", text: [words[0], NANUSD_STRAY_WORDS, ...words.slice(1), "", ...lines].join("\n") }],
      structuredContent: {
        terms: TERMS.EXACT,
        price: {
          minUsd: allFixed ? fixedUsd : floorUsd ?? "0", maxUsd: s.depositUsd,
          estimatedCost: { usd: s.estimatedCostUsd, items },
          serviceFee: { rate: "0.2", appliesTo: "actual model cost" },
          onFailure: onFailureTerms(), onLostFile: ON_LOST_FILE,
        },
        payment: {
          ...route.paymentBlock(q, publicBase),
          maxChargeRaw: money.capAtomic.toString(), minChargeRaw: money.floorAtomic.toString(), tagRaw: tag.toString(),
          runBy: new Date(q.runBy).toISOString(),
        },
      },
    };
  }

  /** price_noodle on exact-1 terms (src/sale/price.mjs) with this door's NANUSD figures. */
  async function price(rawArgs, ctx) {
    const { _pay_with, ...priceArgs } = rawArgs == null || typeof rawArgs !== "object" || Array.isArray(rawArgs) ? {} : rawArgs;
    const computed = await computePrice(priceArgs, { baseUrl, publicBase: registry.publicBase, fetch, log, allowShortLinks: false, linkFetch: refuseLinks,
      requireFreshCatalogs: true, limits: { ...L, maxDepositUsd: Infinity }, paid: true });
    const free = !ctx?.paymentTool && freeMediaPrice(computed);
    if (free) return free;
    const priced = computed.pricing ? pricedLines(computed.pricing) : null;
    const estimate = priced ? saleEstimate(priced) : null;
    if (estimate) {
      const more = exactRefusals({ estimateNano: estimate.estimateNano, maxDepositUsd: L.maxDepositUsd });
      if (more.length) computed.safety = { ok: false, refusals: [...computed.safety.refusals, ...more] };
    }
    const money = estimate && estimate.estimateNano > 0n ? exactQuoteMoney({ ...estimate, pair: NANUSD_PAIR, grid: MICRO_RAW }) : null;
    const result = priceNoodleResult(computed, { note: NANUSD_PRICE_NOTE });
    return estimate ? exactPriceFigures(result, { computed, estimate, lines: priced.lines, note: NANUSD_PRICE_NOTE, money,
      inAsset: money ? ` (${rawToUsd(money.baseAtomic)} NANUSD before the quote's tag)` : "", rateLine: "Rate: 1 NANUSD = $1 (the issuer's peg)." }) : result;
  }

  /* ---------------- pay and recover ---------------- */

  /**
   * A paying call of a sale record, under the route's lock for its payment id.
   * The stored outcome first; then the payment; then what the sale core's
   * recover() says the record needs; else the paid run.
   */
  async function pay(q, { registry: reg, args, ctx }) {
    if (!ROUTE_STATUSES.includes(q.status)) return errResult(HELD_WORDS(q.id, q.status));
    if (ENDED.has(q.status)) {
      // What it is owed and has not been sent (a late payment's refund) goes out now: this call holds its lock.
      await route.settleEnded(q.id);
      return answer(route.record(q.id));
    }
    if (UNPAID.has(q.status)) {
      // The scan never waits on this call's lock: a late payment it found for this quote is refunded here.
      await route.detectPayments();
      q = route.record(q.id);
      if (ENDED.has(q.status)) {
        await route.settleEnded(q.id);
        return answer(route.record(q.id));
      }
      if (UNPAID.has(q.status)) return answer(q);
    }
    const action = recoverSale(view(q), { caller: "pay", now: now() });
    if (action.kind === "busy") return errResult(STILL_PROCESSING(q.id));
    if (action.kind === "abandon") {
      await sale.abandon(q, portFor(q.id));
      return answer(route.record(q.id));
    }
    if (action.kind === "finish") return sale.finish(q, portFor(q.id));
    if (q.status !== "paid") return answer(q);
    // Model steps paid from the operator's Nano wallet run inside a budget of this quote's most.
    let fund = null;
    if (funding) {
      fund = await fundFor(q);
      if (!fund) return errResult(fundingUnavailable(q));
    }
    return sale.run(q, { registry: reg, name: RUN_NOODLE, args, tool: null }, portFor(q.id, { fund }), ctx);
  }

  /**
   * The wallet-mode run budget (design 3.7): the operator's Nano wallet pays
   * each model invoice only while the run's invoices stay within the most this
   * quote can charge (its cap, E + 20%), in dollars and, at the XNO rate read
   * now, in XNO. An invoice past it is refused before it is paid, and the run
   * settles for the steps that ran (failed_partial); the operator's loss on a
   * wrong price line is then nothing. Null when no XNO rate can be read.
   */
  async function fundFor(q) {
    const budget = await walletBudget(q.id, q.sale?.depositUsd);
    if (!budget) return null;
    return {
      checkEstimate: true, budget: () => budget, run: funding.run,
      ...(funding.debited && { debited: funding.debited }), ...(funding.overBudget && { overBudget: funding.overBudget }),
      ...(funding.rateMoved && { rateMoved: funding.rateMoved }),
    };
  }

  /**
   * The Nano wallet's budget for one paid record (src/run-funding.mjs), at the
   * XNO/USD rate read now: `usd` is the most it can charge, its cap for a sale
   * and its deposit for a saved tool. Null when no rate can be read (or there
   * is no wallet funding): the caller then does not start the run.
   */
  async function walletBudget(id, usd) {
    if (!funding) return null;
    let pair = null;
    try { pair = await funding.pair(); } catch (e) { log(`nanusd payment ${id}: no XNO/USD rate to budget its run (${String(e?.message || e).slice(0, 160)})`); }
    if (!pair || typeof pair.usdNano !== "bigint" || typeof pair.raw !== "bigint" || pair.usdNano <= 0n || pair.raw <= 0n) return null;
    try { return runFundingBudget({ id: `nanusd:${id}`, budgetUsd: usd, pair }); } catch { return null; }
  }

  const fundingUnavailable = (q) => `Your payment for ${q.id} is received, but the run has not started: this server cannot read the XNO/USD rate it budgets model calls with right now. ` +
    `Call again in a few minutes with the same arguments and _payment_id. If it cannot start by ${new Date(q.runBy).toISOString()}, everything you sent is refunded. Do not pay again.`;

  /**
   * What one record needs after a restart (caller "resume") or while the server
   * runs ("sweep"), for sale records and the door's deposit-terms records alike:
   * the sale core decides (recover()) and acts (complete, interrupt, oweRefund,
   * abandon, expire) through this rail's port. Under the route's lock.
   */
  async function recover(id, caller, { startedAt = now() } = {}) {
    const q = route.record(id);
    if (!q) return;
    const port = portFor(id);
    const action = recoverSale(view(q), { caller: caller === "pay" ? "sweep" : caller, now: now(), startedAt });
    switch (action.kind) {
      case "finish": await sale.complete(q, port); log(`nanusd payment ${id}: ${q.settlement?.kind === "failed_partial" ? "failed run" : "run"} settled after an interruption`); break;
      case "interrupted": await sale.interrupt(q, port, { at: startedAt }); break;
      case "owe_refund": await sale.oweRefund(q, port, action.reason); break;
      case "abandon": await sale.abandon(q, port); break;
      case "expire": await sale.expire(q, port); break;
      default: break;
    }
  }

  /** The status page's record: the stored one, with its receipt as the reply states it. */
  function statusRecord(id) {
    const q = route.record(id);
    if (!q) return null;
    if (!q.sale || !q.payment || !(ENDED.has(q.status) || q.settlement)) return q;
    return { ...q, receipt: receiptOf(q) };
  }

  return { sells: (name) => name === RUN_NOODLE, toolLine: NANUSD_SALE_LINE, quote, pay, recover, price, statusRecord, receiptOf, view, walletBudget };
}

/** A paid server decodes share links offline; it never follows one to another server. */
async function refuseLinks() {
  throw new Error("this server does not follow short links; pass the full share link that carries its #g=, #j= or #a= fragment, or pass the graph itself as \"graph\"");
}
