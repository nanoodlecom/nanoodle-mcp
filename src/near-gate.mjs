/**
 * NEAR payment gate: quote → verify → run once → settle → refund → replay.
 *
 * Wraps a tool registry (src/tools.mjs) so every paid call is bought with one
 * native NEAR transfer:
 *
 *   1. A call without payment arguments is checked completely (argument
 *      shapes, graph safety, caps, inputs, that every paid node is priced)
 *      and answered with a quote: an exact yoctoNEAR deposit with unique dust,
 *      the itemized price and a locked NEAR/USD rate. Nothing is charged.
 *   2. The caller sends that exact amount in one transfer and repeats the call
 *      with _payment_id, _payment_tx and _payment_sender.
 *   3. The gate reads the transaction at FINAL finality, records its hash as
 *      consumed (durably, before anything runs), runs the priced graph once
 *      (maxTokens and durations written in, see bindPaidGraph), and settles:
 *      charged = min(actual model cost + 20% service fee, deposit) at the
 *      locked rate; the rest is refunded to the transaction's signer. When the
 *      provider reports only part of the cost, the estimated cost is charged.
 *   4. Repeating the paying call returns the stored outcome. It never runs,
 *      charges or refunds again, also across restarts.
 *
 * A quote sold on exact-1 terms (NANOODLE_SALE_TERMS=exact-1; src/sale/terms.mjs)
 * is charged its metered model cost + 20%, never more than its cap, and a run
 * of one that fails after billable steps ran is charged those steps' model
 * cost with no fee and returns what they produced (outcome failed_partial).
 *
 * Money state lives in src/near/ledger.mjs (sync, fsync'd). A private result
 * file is committed before settlement and expires after the replay window.
 *
 * From the run on, step 3 is the sale (src/sale/workflow-sale.mjs), which
 * orders the run, the settlement, the refunds and recovery the same way for
 * every rail. This gate is its NEAR/USDC rail: it quotes, finds, verifies and
 * records payments, replays finished outcomes (step 4), holds the lock per
 * payment id and gives the sale a port over its ledger record (salePort).
 */
import { randomBytes } from "node:crypto";
import { graphModelKinds } from "nanoodle";
import { argsMatch } from "./gate.mjs";
import {
  fetchCatalogs, computePrice, priceNoodleResult, ParamsError,
  PRICE_NOODLE_NAME, NOODLE_GUIDE_NAME,
} from "./tools.mjs";
import {
  DEFAULT_LIMITS, GraphArgsError, GraphRefusedError, checkGraphSafety,
  formatQuote, formatReceipt, exactUsd, estUsd, shortNear, rateExtras, rateExtrasText, pricedLines,
} from "./custom-workflow.mjs";
import { parseUsdNano } from "./gate.mjs";
import {
  NearError, isNearAccountId, base58Decode, formatYoctoAsNear, usdToYocto, depositYocto,
  DUST_STEP_YOCTO, readPaymentTransfer, explorerTxUrl,
} from "./near/index.mjs";
import { knownUsd } from "./usd.mjs";
import { formatUsdc, usdcDeposit, USDC_RATE } from "./near/ft.mjs";
import {
  countOpenNearQuotes, heldNearQuoteAmounts, holdsNearQuoteAmount, MAX_OPEN_NEAR_QUOTES, RETAIN_NEAR_QUOTE_MS,
  MAX_OPEN_NEAR_QUOTES_PER_CLIENT, MAX_NEAR_QUOTE_REQUESTS_PER_CLIENT, NEAR_QUOTES_BUSY_SHARE, NEAR_QUOTE_REQUESTS_BUSY,
  NEAR_QUOTES_ROOM_CLIENTS, NEAR_QUOTE_FUNDING_WINDOW, NEAR_QUOTE_LINE, nearQuoteScopes,
} from "./near/quote-capacity.mjs";
import { QUOTE_DUST_SLOTS } from "./near/amount.mjs";
import { rawToXno } from "./wallet.mjs";
import { nearCreatorLiabilities, nearRunFundingBudget } from "./funding-liabilities.mjs";
import { hostedRunTimeout } from "./hosted-run.mjs";
import { nearRefundTerms, sameNearRefund } from "./near/refund-terms.mjs";
import { sameCreatorPayout } from "./creator-payout-evidence.mjs";
import { SETTLED_NEAR_QUOTE_RETENTION_MS } from "./near/ledger.mjs";
import { createNearResultStore } from "./near/result-store.mjs";
import { readMerchantDeposit } from "./near/verify.mjs";
import { createWorkflowSale, RUN_NOODLE, pastRunDeadline } from "./sale/workflow-sale.mjs";
import {
  TERMS, legacyBaseAtomic, EXACT_MIN_DUST, exactQuoteMoney, usdOfNano, linesOfItems, atomicOfNano, saleEstimate, exactRefusals, capNanoOf,
} from "./sale/terms.mjs";
import { compactNodes, BASIS } from "./sale/meter.mjs";
import {
  exactQuoteLines, rateLockedWords, overrunWords, ESTIMATE_PHRASE, partialStepsWords, stepLabel, PARTIAL_KEPT, PARTIAL_PENDING,
  failureWords, onFailureTerms, partialOverrunWords, PARTIAL_PENDING_SINKS,
} from "./sale/words.mjs";

// Moved to the sale core with prepare(); still exported here for the callers that import them from the gate.
export { catalogDefaultsOf, withCatalogDefaults } from "./sale/workflow-sale.mjs";

const refundReference = result => ({ refundId: result.refundId, ...(result.status === "none" && { refundWaived: true }) });
const FINAL = new Set(["settled", "failed", "rejected"]);
const TEXT_NOT_RETAINED = "The result text was not retained across a server restart; the run is not repeated.";
const RESULT_UNAVAILABLE = "The saved result is temporarily unavailable. Keep your original payment ID for recovery.";
const RESULT_EXPIRED = "The 24-hour result retention window has expired.";
const ERROR_NOT_RETAINED = "Details: (error details not retained across restarts)";
/** Ledger meta: "exact-1" once this ledger has held an exact-1 record (scripts/rollback-check.mjs reads it). */
export const SALE_TERMS_SEEN = "saleTermsSeen";

/**
 * A sale whose recipe is not the caller's: a creator-hosted workflow (run_workflow, kept as
 * resumeTool) or an operator's saved tool (any tool but run_noodle). Its graph stays private, so
 * an exact-1 run of it that fails returns only its finished outputs, never its other steps'
 * (an intermediate step can reveal a hidden prompt), and is charged only when it returns one.
 * A caller's own run_noodle graph returns what every finished step produced. Works on a quote
 * record ({ tool, resumeTool }) and on a call about to be quoted.
 */
const sinksOnlySource = ({ tool, resumeTool }) => Boolean(resumeTool) || (tool != null && tool !== RUN_NOODLE);

const errResult = (text, structuredContent) => ({
  content: [{ type: "text", text }],
  ...(structuredContent ? { structuredContent } : {}),
  isError: true,
});

/** A refusal list as an agent-readable tool error (never a JSON-RPC error: the call was well-formed). */
function refusedResult(refusals) {
  const lines = [
    `This workflow cannot run on this server as written: ${refusals.length} problem${refusals.length === 1 ? "" : "s"}. Nothing was quoted or charged.`,
    ...refusals.map((r) => `- ${r.message}`),
    "",
    "Fix the graph and check it for free with price_noodle; noodle_guide lists the allowed node types and priced models.",
  ];
  return errResult(lines.join("\n"), { refusals: refusals.map((r) => ({ ...r })) });
}

/**
 * USD (9 decimals) for a yocto amount at a locked rate, to the nearest
 * nano-dollar. Settled amounts carry their rounding up or down at far below a
 * nano-dollar, so the nearest one is the figure the arithmetic meant: a
 * $0.001882 fee reads $0.001882, not $0.001881999, and deposit, charge and
 * refund agree to the nano-dollar.
 */
function yoctoToUsd(yocto, usdNano, rateYocto) {
  const nano = (yocto * usdNano * 2n + rateYocto) / (2n * rateYocto);
  const whole = nano / 1_000_000_000n;
  const frac = (nano % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** a − b for two receipt USD figures (a ≥ b), exact to the nano-dollar. */
function usdDifference(a, b) {
  return yoctoToUsd(parseUsdNano(a) - parseUsdNano(b), 1n, 1n);
}

/**
 * @param {object} opts
 * @param {string} opts.merchantId   account that receives payments and signs refunds
 * @param {"testnet"|"mainnet"} opts.network
 * @param {object} opts.rpc          createNearRpc()
 * @param {object} opts.ledger       openNearLedger()
 * @param {object} opts.rate         createNearUsdRate()
 * @param {object} opts.refunder     createRefunder()
 * @param {object} [opts.limits]     custom-workflow caps, incl. maxDepositUsd
 * @param {string} [opts.baseUrl]    NanoGPT base for the public model catalogs
 * @param {number} [opts.quoteTtlMs] quote lifetime (30 min); the quote's rates stay locked for all of it
 * @param {"wallet"|"api_key"|"wallet_with_key_backup"|null} [opts.modelPayment]  how this server pays NanoGPT for runs:
 *                                   from its Nano wallet (XNO) or its API key's balance; shown in receipts
 * @param {number} [opts.skewMs]     tolerated clock skew between the chain and this server
 * @param {(line: string) => void} [opts.log]
 * @param {(event: string, fields: object) => void} [opts.usage]  payments ledger (money events only)
 * @param {number} [opts.txTimeoutMs]  override the transaction lookup timeout
 * @param {(min: number, max: number) => number} [opts.randomInt]  dust source; tests pin it
 * @param {number} [opts.maxOpenQuotes]   unexpired unpaid quotes held at once (default 1000); more are refused as busy
 * @param {number} [opts.maxOpenQuotesPerClient] unpaid quotes one client (ctx.client, see
 *                                   nearQuoteClient) may hold while the server is busy (default 20;
 *                                   0 = no per-client limits at all)
 * @param {number} [opts.expiredRetainMs] how long an expired, unpaid quote is kept so a late transfer is still refunded (1 h)
 * @param {string|null} [opts.publicBase] public origin for wallet pay pages and payment monitoring
 * @param {number} [opts.paidRunWindowMs] how long a paid quote waits for its bound call after the quote
 *                                   expires (default: one quote lifetime); then the whole deposit is refunded
 */
export function createNearGate({
  merchantId,
  network,
  rpc,
  ledger,
  rate,
  refunder,
  limits = DEFAULT_LIMITS,
  baseUrl,
  quoteTtlMs = 30 * 60_000,
  modelPayment = null,
  skewMs = 120_000,
  log = () => {},
  usage = () => {},
  now = Date.now,
  fetch = globalThis.fetch,
  txTimeoutMs,
  randomInt,
  maxOpenQuotes = MAX_OPEN_NEAR_QUOTES,
  maxOpenQuotesPerClient = MAX_OPEN_NEAR_QUOTES_PER_CLIENT,
  expiredRetainMs = RETAIN_NEAR_QUOTE_MS,
  paidRunWindowMs = quoteTtlMs,
  publicBase = null,
  usdcToken = null,
  usdcEnabled = false,
  authorPayouts = null,
  canQuote = () => true,
  canFundQuote = null,
  fundRun = null,
  maintenance = null,
  runTimeoutMs = undefined,
  refundFunding = null,
  // The terms new quotes are sold on (src/sale/terms.mjs): the server's
  // NANOODLE_SALE_TERMS (bin/nanoodle-mcp.mjs), deposit-1 unless the operator
  // sets exact-1. A record keeps its own terms whatever this says. The first
  // exact-1 quote marks the ledger (meta saleTermsSeen), which
  // scripts/rollback-check.mjs reads.
  saleTerms = TERMS.LEGACY,
  // Wallet mode: the provider invoices the current run drew (run-funding.mjs debited()), for the exact-1 meter.
  fundDebited = null,
  // Wallet mode: the invoices the current run's budget refused (run-funding.mjs overBudget()): it stopped at its limit.
  fundOverBudget = null,
}) {
  if (saleTerms !== TERMS.LEGACY && saleTerms !== TERMS.EXACT) throw new TypeError(`saleTerms must be "${TERMS.LEGACY}" or "${TERMS.EXACT}"`);
  if (fundDebited !== null && typeof fundDebited !== "function") throw new TypeError("fundDebited must be a function or null");
  if (fundOverBudget !== null && typeof fundOverBudget !== "function") throw new TypeError("fundOverBudget must be a function or null");
  const executionLimit = hostedRunTimeout(runTimeoutMs);
  const providerUsesWallet = modelPayment !== "api_key";
  if (!isNearAccountId(merchantId)) throw new TypeError("createNearGate needs a valid merchant account id");
  if (network !== "testnet" && network !== "mainnet") throw new TypeError('network must be "testnet" or "mainnet"');
  if (typeof canQuote !== "function") throw new TypeError("canQuote must be a function");
  if (canFundQuote !== null && typeof canFundQuote !== "function") throw new TypeError("canFundQuote must be a function or null");
  if (fundRun !== null && typeof fundRun !== "function") throw new TypeError("fundRun must be a function or null");
  if (maintenance !== null && typeof maintenance.run !== "function") throw new TypeError("maintenance must provide operation admission and accounting");
  if (refundFunding !== null && ["quote", "run"].some(k => typeof refundFunding[k] !== "function")) throw new TypeError("refundFunding needs quote and run checks");
  if (!Number.isSafeInteger(paidRunWindowMs) || paidRunWindowMs < 0) throw new TypeError("paidRunWindowMs must be a whole number of milliseconds");
  const L = { ...DEFAULT_LIMITS, ...(limits || {}) };
  if (usdcEnabled && !isNearAccountId(usdcToken)) throw new TypeError("USDC needs a verified token contract");
  const assetOf = (q) => q.asset === "usdc" ? "usdc" : "near";
  const symbol = (q) => assetOf(q) === "usdc" ? "USDC" : "NEAR";
  const amountText = (q, amount) => assetOf(q) === "usdc" ? formatUsdc(amount) : formatYoctoAsNear(amount);
  const amountFields = (q, amount) => assetOf(q) === "usdc"
    ? { asset: "USDC", amountAtomic: String(amount), amount: formatUsdc(amount), tokenContract: q.tokenContract, decimals: 6 }
    : { yocto: String(amount), near: formatYoctoAsNear(amount) };
  const refundAsset = (q) => assetOf(q) === "usdc" ? { asset: "usdc", tokenContract: q.tokenContract } : {};
  const rateView = (q) => assetOf(q) === "usdc"
    ? { usdcUsd: "1", source: q.rate.source, at: q.rate.at, ...rateExtras(q.rate) }
    : { nearUsd: q.rate.nearUsd, source: q.rate.source, at: q.rate.at, ...rateExtras(q.rate) };
  const ev = (event, fields) => {
    try { usage(event, { rail: "near", ...fields }); } catch { /* the ledger sink never breaks a call */ }
  };
  const resultStore = createNearResultStore(ledger.file, { now, retentionMs: SETTLED_NEAR_QUOTE_RETENTION_MS, log });

  /** Optional inline media and failure details for this process, by payment id. */
  const results = new Map();
  // Stream live snapshots in memory. The terminal snapshot joins the receipt.
  const workflows = new Map();
  function finishedWorkflow(id) {
    const state = workflows.get(id);
    return Number.isSafeInteger(state?.finishedAt) ? { workflow: state } : {};
  }
  /** Per-payment-id serialization: one paying call at a time per id. */
  const locks = new Map();
  const waiters = new Map();
  function changed(id) {
    for (const wake of waiters.get(id) || []) wake();
  }
  async function withLock(key, fn) {
    const prev = locks.get(key) || Promise.resolve();
    let release;
    const mine = new Promise((r) => { release = r; });
    const chained = prev.then(() => mine);
    locks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === chained) locks.delete(key);
      changed(key);
    }
  }

  /* ---------------- receipts ---------------- */

  /**
   * Exact-1: the steps a metered settlement charged at their line, the most
   * each can cost, because the provider reported no price for them (meter
   * basis "b"), from the settlement's own nodes. A step is named as the run's
   * terminal progress view named it (the record keeps no other caller text).
   * Empty for any other settlement.
   */
  function meteredBound(q) {
    const s = q.settlement;
    if (s?.terms !== TERMS.EXACT || !Array.isArray(s.nodes)) return [];
    const names = new Map((Array.isArray(q.workflow?.nodes) ? q.workflow.nodes : []).filter((n) => n && typeof n.name === "string")
      .map((n) => [n.id, n.name !== n.type && n.name !== n.id ? n.name : null]));
    return s.nodes.filter((n) => Array.isArray(n) && n[2] === BASIS.bound && typeof n[0] === "string" && /^[0-9]{1,30}$/.test(n[1]))
      .map(([nodeId, nano]) => ({ nodeId, ...(names.get(nodeId) && { name: names.get(nodeId) }), usd: usdOfNano(BigInt(nano)) }));
  }

  /** A compact node's provider server error status (src/sale/meter.mjs compactNodes), or null. */
  const serverStatus = (n) => (Number.isSafeInteger(n[4]) && n[4] >= 500 && n[4] <= 599 ? n[4] : null);

  /**
   * Exact-1: a step that failed at the provider with a server error (HTTP 5xx) costs
   * the caller nothing (meter basis "h"), but a provider paid through an API key may
   * have done and billed the work before it failed. The operator absorbs that, and
   * what the provider reported is then less than what it was paid. In wallet mode
   * such a step's invoice never left the wallet, so nothing was paid for it.
   */
  function failedAtProvider(q, fundedBy) {
    const s = q.settlement;
    if (s?.terms !== TERMS.EXACT || !Array.isArray(s.nodes) || fundedBy === "wallet") return false;
    return s.nodes.some((n) => Array.isArray(n) && n[2] === BASIS.provider_refused && serverStatus(n) != null);
  }

  /**
   * What this server paid NanoGPT for the run, in USD and (wallet-funded) XNO.
   * The XNO figure is derived from the settled USD cost at the quote's locked
   * XNO/USD rate; the wallet's actual invoice blocks are not attributed to a
   * run. Unknown stays null, never zero.
   *
   * `reported` (the receipt's model leg) uses what the provider reported: a
   * run billed at the estimate, or metered with steps charged at their line,
   * keeps those figures only as the basis of its charge, and a total some calls
   * did not price, or that leaves out a step that failed at the provider after
   * it may have been billed (failedAtProvider), is marked as a lower bound. The
   * operator ledger keeps the settled cost (without `reported`).
   */
  function modelSpend(q, { reported = false } = {}) {
    const s = q.settlement;
    const fundedBy = s?.modelPayment ?? (s && modelPayment === "wallet_with_key_backup" ? "wallet" : modelPayment);
    const ran = q.outcome === "succeeded" || q.outcome === "run_failed" || q.outcome === "failed_partial" || q.outcome === "interrupted";
    const metered = s?.billedAs === "metered";
    const spent = reported && (s?.billedAs === "estimate" || metered) ? s.reportedUsd : s?.costUsd;
    const unpriced = s?.exact === false || (metered && meteredBound(q).length > 0);
    const providerError = metered && failedAtProvider(q, fundedBy);
    const lowerBound = reported && s?.costUsd != null && (unpriced || providerError);
    const usd = s && spent != null && !(lowerBound && knownUsd(spent) === 0) ? exactUsd(spent) : null;
    let xno = null;
    if (usd != null && fundedBy === "wallet" && q.rate && q.rate.xnoUsd) {
      try {
        const xnoNano = parseUsdNano(q.rate.xnoUsd);
        if (xnoNano > 0n) xno = ratioXno(parseUsdNano(usd), xnoNano);
      } catch { xno = null; }
    }
    // Why the leg is a lower bound, when that is not (only) the unpriced calls it has always meant.
    const lowerBoundWhy = !lowerBound || !providerError ? null : unpriced ? "unpriced_and_failed_at_provider" : "failed_at_provider";
    return { ran, usd, xno, fundedBy, lowerBound, lowerBoundWhy };
  }

  /** The three money legs of a receipt, each with its own honest status. */
  function receiptLegs(q, r) {
    const m = modelSpend(q, { reported: true });
    const { fundedBy } = m;
    const caller = {
      leg: "caller payment", asset: symbol(q),
      amount: amountText(q, r.deposit.amountAtomic ?? r.deposit.yocto),
      ...(assetOf(q) === "usdc" ? { amountAtomic: r.deposit.amountAtomic, tokenContract: q.tokenContract } : { yocto: r.deposit.yocto }),
      txHash: r.deposit.txHash, explorerUrl: r.deposit.explorerUrl,
      status: q.payTx ? "final" : "none",
    };
    let model;
    if (q.notStarted === true) m.ran = false; // refused when it was paid, before any model ran (see run() in src/sale/workflow-sale.mjs)
    if (!m.ran) {
      model = { leg: "model payment", status: "none", usd: "0", xno: null, basis: "nothing ran", fundedBy };
    } else if (m.usd == null) {
      const noPrice = q.settlement?.billedAs === "estimate" ? "the provider reported no price; the charge used the estimated cost"
        : q.settlement?.billedAs === "metered" ? "the provider reported no price; each step without one is charged at the most it can cost"
          : "the provider reported no cost";
      // A failed_partial settlement is metered like a success: its charge has a basis too.
      const settledOn = q.outcome === "succeeded" || q.outcome === "failed_partial";
      model = { leg: "model payment", status: "unknown", usd: null, xno: null, basis: settledOn ? noPrice : "the run did not complete; any provider cost is unknown and the operator's", fundedBy };
    } else {
      model = {
        leg: "model payment", status: "paid", usd: m.usd,
        xno: m.xno,
        basis: fundedBy === "wallet"
          ? (m.xno != null ? "XNO derived from the reported cost at the locked XNO/USD rate" : "paid in XNO from the operator's Nano wallet; XNO amount unknown (no XNO/USD rate was locked)")
          : fundedBy === "api_key" ? "paid from the operator's NanoGPT balance" : "paid by the operator",
        fundedBy,
        // Some calls reported no price, or a step failed at the provider after it may have been billed:
        // the provider was paid at least this much.
        ...(m.lowerBound && { lowerBound: true }),
        ...(m.lowerBoundWhy && { lowerBoundWhy: m.lowerBoundWhy }),
      };
    }
    const refund = {
      leg: "refund", asset: symbol(q),
      amount: amountText(q, r.refund.amountAtomic ?? r.refund.yocto),
      ...(assetOf(q) === "usdc" ? { amountAtomic: r.refund.amountAtomic, tokenContract: q.tokenContract } : { yocto: r.refund.yocto }),
      to: r.refund.to, txHash: r.refund.txHash, explorerUrl: r.refund.explorerUrl,
      status: r.refund.status,
    };
    return [caller, model, refund, ...(r.authorPayout ? [{ leg: "author payout", ...r.authorPayout }] : [])];
  }

  function payoutView(q) {
    const intent = q.settlement?.authorPayout;
    if (!intent) return null;
    const rec = ledger.getPayout(q.id);
    const verified = rec && !rec.reconciliationRequired && sameCreatorPayout(intent, rec);
    const hash = verified ? rec.txHash || null : null;
    return { asset: "XNO", to: intent.to, amountRaw: intent.amountRaw, amount: rawToXno(intent.amountRaw, 30),
      status: verified && rec.status === "sent" ? "sent" : "pending", txHash: hash,
      explorerUrl: hash ? `https://nanexplorer.com/nano/block/${hash}` : null };
  }

  function ensureAuthorPayout(q) {
    const intent = q.settlement?.authorPayout;
    if (!intent) return;
    const existing = ledger.getPayout(q.id);
    if (existing && !sameCreatorPayout(intent, existing)) {
      log("Nano creator payout needs reconciliation");
      return;
    }
    if (existing?.status === "sent") return;
    if (!authorPayouts) throw new Error("A Nano creator payout is owed; configure the original Nano wallet to recover it");
    authorPayouts.enqueue({ paymentId: q.id, ...intent });
    // Independent of customer delivery and same-asset change. The durable
    // outbox retains a failed send even after this quote is pruned.
    authorPayouts.tick().catch(() => log("Nano creator payout retry is pending"));
  }

  function refundView(q) {
    const expected = nearRefundTerms(q);
    const due = expected && ["settled", "failed", "rejected"].includes(q.status) && BigInt(expected.amountYocto) > 0n;
    if (!q.refundId && !due) return { status: "none", txHash: null };
    const r = q.refundId ? ledger.getRefund(q.refundId) : ledger.refundForPayment(q.id);
    if (!r || r.paymentId !== q.id || r.reconciliationRequired || r.outcomeUnverified
      || ledger.refundHashConflict(r.id) || ledger.invalidRefundProof(r.id) || (expected && !sameNearRefund(expected, r))) {
      return { status: "failed_permanent", txHash: null, amountYocto: expected?.amountYocto, to: q.payer };
    }
    const status = r.status === "sent" ? "sent" : r.status === "failed_permanent" ? "failed_permanent" : "pending";
    return { status, txHash: r.txHash || null, amountYocto: r.amountYocto, to: r.to };
  }

  /**
   * Change folded into a settled charge because it was below the minimum
   * refund. A settlement recorded before `foldedYocto` was capped at
   * everything sent, so its change could only have been folded into a charge
   * of more than cost + fee.
   */
  function unsentRefundYocto(s) {
    if (s.foldedYocto != null) return BigInt(s.foldedYocto);
    if (s.costUsd == null || BigInt(s.refundYocto) !== 0n) return 0n;
    const charged = BigInt(s.chargedYocto), formula = BigInt(s.costYocto) + BigInt(s.feeYocto);
    return charged > formula ? charged - formula : 0n;
  }

  /** A record's locked pair as integers, or null when it cannot be read. */
  function lockedPair(q) {
    try {
      const usdNano = BigInt(q.rate.usdNano), rateYocto = BigInt(q.rate.yocto);
      return usdNano > 0n && rateYocto > 0n ? { usdNano, rateYocto } : null;
    } catch { return null; }
  }

  /**
   * The receipt for a quote as the ledger has it now (refund status included).
   * A record whose locked rate cannot be read (a hand edit or a damaged write;
   * every record this server writes has one, and the sale refuses to run one
   * without it) still gets its receipt: the amounts in the asset, with no
   * dollar figures.
   */
  function receiptFor(q) {
    const paid = BigInt(q.paidYocto || "0");
    const pair = lockedPair(q);
    const usdNano = pair?.usdNano, rateYocto = pair?.rateYocto;
    const s = q.settlement;
    let chargedYocto = 0n, refundYocto = paid, unsentYocto = 0n;
    if (s) { chargedYocto = BigInt(s.chargedYocto); refundYocto = BigInt(s.refundYocto); unsentYocto = unsentRefundYocto(s); }
    const rv = refundView(q);
    // A refund below the minimum is not sent; it counts toward the charge.
    if (q.refundWaived && refundYocto > 0n && !s) { chargedYocto += refundYocto; unsentYocto = refundYocto; refundYocto = 0n; }
    const costKnown = !!(s && s.costUsd != null);
    const costYocto = costKnown ? BigInt(s.costYocto) : 0n, feeYocto = costKnown ? BigInt(s.feeYocto) : 0n;
    // Every USD figure below is an amount that moved, at the locked rate; none is recomputed from the cost.
    const usd = (yocto) => (pair ? yoctoToUsd(yocto, usdNano, rateYocto) : null);
    // What the charge formula took, before change too small to send was added to it.
    const formulaYocto = chargedYocto - unsentYocto;
    const capped = costKnown && formulaYocto < costYocto + feeYocto;
    // The service fee collected: a capped charge keeps only what the deposit left after the model cost.
    const feeLeft = formulaYocto - costYocto;
    const feeCollected = !costKnown || feeLeft <= 0n ? 0n : feeLeft < feeYocto ? feeLeft : feeYocto;
    // With a swap margin, NEAR amounts use a worse rate than the market's: say what the NEAR charged is worth there.
    const oneNear = 10n ** 24n;
    const margin = pair != null && assetOf(q) === "near" && rateYocto !== oneNear;
    const marketUsd = margin ? yoctoToUsd(chargedYocto, usdNano, oneNear) : null;
    // Exact-1: steps charged at their line make the model cost a bound, not what the provider reported.
    const bound = meteredBound(q);
    const receipt = {
      rail: "near",
      network,
      paymentId: q.id,
      ...(assetOf(q) === "usdc" ? { asset: "USDC", tokenContract: q.tokenContract } : {}),
      deposit: {
        ...amountFields(q, paid),
        // What was actually sent, at the locked rate (the quote's USD deposit plus the dust).
        usd: usd(paid),
        quotedUsd: q.depositUsd,
        txHash: q.payTx,
        explorerUrl: q.payTx ? explorerTxUrl(network, q.payTx) : null,
      },
      actualCost: {
        usd: costKnown ? exactUsd(s.costUsd) : null,
        exact: costKnown ? s.exact !== false && !bound.length : false,
        billedAs: costKnown ? s.billedAs || "reported" : null,
        reportedUsd: s && s.reportedUsd != null ? exactUsd(s.reportedUsd) : null,
        // Each step charged at the most it can cost, and their sum.
        ...(bound.length && { bound, boundUsd: usdOfNano(bound.reduce((sum, b) => sum + parseUsdNano(b.usd), 0n)) }),
      },
      serviceFee: { usd: usd(feeCollected) },
      charged: {
        ...amountFields(q, chargedYocto),
        usd: usd(chargedYocto),
        capped,
        ...(unsentYocto > 0n && { unsentRefund: { ...amountFields(q, unsentYocto), usd: usd(unsentYocto) } }),
        ...(margin && { marketUsd, swapMarginUsd: usdDifference(marketUsd, usd(chargedYocto)) }),
      },
      refund: {
        ...amountFields(q, refundYocto),
        usd: usd(refundYocto),
        to: q.payer,
        status: refundYocto === 0n ? "none" : rv.status,
        txHash: rv.txHash,
        explorerUrl: rv.txHash ? explorerTxUrl(network, rv.txHash) : null,
      },
      rate: q.rate && typeof q.rate === "object" ? rateView(q) : null,
      outcome: q.outcome,
      // Exact-1 says what its cap is called ("the most this quote allows"); a failed_partial
      // settlement says what each step cost and where the outputs are (design 4.6).
      ...(q.terms === TERMS.EXACT && { terms: TERMS.EXACT }),
      ...(s?.kind === "failed_partial" && { settlement: partialView(q) }),
      ...(payoutView(q) ? { authorPayout: payoutView(q) } : {}),
    };
    receipt.legs = receiptLegs(q, receipt);
    return formatReceipt(receipt);
  }

  /** Basis codes as a record keeps them (src/sale/meter.mjs), by name for a structured receipt. */
  const BASIS_NAME = Object.fromEntries(Object.entries(BASIS).map(([name, code]) => [code, name]));

  /**
   * A failed_partial settlement in a structured receipt: the model cost, no fee, each step and the
   * outputs kept. `deliver` "sinks" (sinksOnlySource) returned only the workflow's finished outputs,
   * listed in `partial.outputs` with the names the run's progress view gave them.
   */
  function partialView(q) {
    const s = q.settlement;
    const ref = q.partial?.resultRef;
    const sinks = sinksOnlySource(q);
    return {
      kind: "failed_partial", modelCostUsd: s.meteredUsd ?? null, feeUsd: "0",
      nodes: partialSteps(q).map((st) => ({ nodeId: st.nodeId, ...(st.name && st.name !== st.type && { name: st.name }), usd: st.usd,
        basis: BASIS_NAME[st.basis] ?? st.basis, ...(st.code && { code: st.code }), ...(st.status && { httpStatus: st.status }),
        ...(st.limit && { limitHit: true }) })),
      ...(sinks && { deliver: "sinks" }),
      partial: { count: Number.isSafeInteger(q.partial?.count) ? q.partial.count : 0,
        expiresAt: ref && Number.isFinite(ref.expiresAt) ? new Date(ref.expiresAt).toISOString() : null,
        ...(sinks && { outputs: partialOutputs(q).map(({ nodeId, name, label }) => ({ nodeId, ...(name && { name }), label })) }) },
      ...(s.limitHit && { limitHit: { nodeId: s.limitHit.nodeId ?? null } }),
    };
  }

  /**
   * The outputs a failed_partial run of a workflow that returns only its finished outputs
   * returned, by step id, named as the run's progress view named them (partialSteps). A record
   * from before they were kept, or one that keeps none, gives none.
   */
  function partialOutputs(q) {
    const ids = Array.isArray(q.partial?.outputs) ? q.partial.outputs.filter((id) => typeof id === "string") : [];
    const view = new Map((Array.isArray(q.workflow?.nodes) ? q.workflow.nodes : []).filter((n) => n && typeof n.id === "string").map((n) => [n.id, n]));
    return ids.map((nodeId) => {
      const step = { nodeId, name: view.get(nodeId)?.name ?? null, type: view.get(nodeId)?.type ?? null };
      return { ...step, label: stepLabel(step) };
    });
  }

  /**
   * Result + receipt for a settled quote. `body` is the stripped tool result.
   * The engine's "cost: $X" line (model cost only) is replaced by what was
   * charged, so the result never shows two different "cost" figures.
   */
  function withReceipt(q, body, extraNote = null) {
    const rc = receiptFor(q);
    const r = rc.structured.receipt;
    const ch = r.charged;
    // What the charge is made of, so its figure adds up: a cap, change too small to send, a swap margin.
    const costWord = r.actualCost.billedAs === "estimate" ? "estimated model cost" : "model cost";
    // The quote's terms say what its cap is called; the settlement's own shape says what it was
    // charged on. A binary from before exact-1 settles an exact-1 record on deposit-1 terms (no
    // meteredUsd), and this one still replays that record with the figures it has.
    const exact = q.terms === TERMS.EXACT && q.settlement;
    const modelUsd = (q.settlement?.terms === TERMS.EXACT ? q.settlement.meteredUsd : null) ?? r.actualCost.usd ?? "0";
    const capWords = exact ? ", capped at the most this quote allows" : ", capped at the deposit";
    let madeOf = `${costWord} $${modelUsd} + 20% service fee${ch.capped ? capWords : ""}`;
    // Exact-1: models that cost more than the quote's bound are our estimate's error, never the caller's.
    // (Said only when both figures can be read; an odd record still replays its receipt.)
    const above = (a, b) => { try { return parseUsdNano(a) > parseUsdNano(b); } catch { return false; } };
    if (exact && above(modelUsd, q.estimatedCostUsd)) {
      const overrun = overrunWords({ modelUsd, estimateUsd: q.estimatedCostUsd, chargedUsd: ch.usd, capped: !!ch.capped });
      extraNote = extraNote ? `${overrun}\n${extraNote}` : overrun;
    }
    if (ch.unsentRefund) madeOf += ` + $${ch.unsentRefund.usd} of change below the minimum refund`;
    if (ch.marketUsd != null) {
      const pct = r.rate.spreadBps ? `${Number(r.rate.spreadBps) / 100}% ` : "";
      madeOf += `, plus the ${pct}swap margin on the NEAR amount ($${ch.marketUsd} at the market rate)`;
    }
    const charged = `charged: $${ch.usd} (${shortNear(ch.amount ?? ch.near)} ${symbol(q)}): ${madeOf}; ` +
      `refund ${shortNear(r.refund.amount ?? r.refund.near)} ${symbol(q)} ${r.refund.status}`;
    const content = (body.content || []).map((c) => (c && c.type === "text" && /^cost: \$/.test(c.text) ? { type: "text", text: charged } : c));
    if (extraNote) content.push({ type: "text", text: extraNote });
    content.push({ type: "text", text: rc.text });
    return { ...body, content, structuredContent: { ...(body.structuredContent || {}), ...rc.structured } };
  }

  /** The stored outcome of a finished quote. Never runs, charges or refunds. */
  function replay(q) {
    if (q.status === "settled") {
      if (q.resultRef && now() >= q.resultRef.expiresAt) return withReceipt(q, { content: [] }, RESULT_EXPIRED);
      const mem = results.get(q.id);
      if (mem) return withReceipt(q, mem);
      if (q.resultRef) {
        const stored = resultStore.load(q.id, q.resultRef);
        if (stored) return withReceipt(q, stored);
        return withReceipt(q, { isError: true, content: [] }, RESULT_UNAVAILABLE);
      }
      if (q.result) return withReceipt(q, q.result);
      return withReceipt(q, { content: [] }, TEXT_NOT_RETAINED);
    }
    // Exact-1, failed after billable steps ran: what they produced, what each costs, the receipt.
    if (q.outcome === "failed_partial" && q.settlement) return partialResult(q);
    // failed or rejected: a gate-authored sentence + the receipt
    const rc = receiptFor(q);
    const details = results.get(q.id)?.details;
    const head = q.error || "Nothing ran and nothing was charged.";
    const tail = q.outcome === "run_failed" ? `\n\n${details || ERROR_NOT_RETAINED}` : "";
    return errResult(`${head}\n\n${rc.text}${tail}`, rc.structured);
  }

  /**
   * Exact-1, a failed_partial settlement's steps for its words (src/sale/words.mjs
   * partialStepsWords): each step the meter listed, with what it costs the
   * caller and why, named as the run's terminal progress view named it (the
   * record keeps no other caller text).
   */
  function partialSteps(q) {
    const s = q.settlement;
    if (s?.kind !== "failed_partial" || !Array.isArray(s.nodes)) return [];
    const view = new Map((Array.isArray(q.workflow?.nodes) ? q.workflow.nodes : []).filter((n) => n && typeof n.id === "string").map((n) => [n.id, n]));
    const limit = s.limitHit?.nodeId ?? null;
    return s.nodes.filter((n) => Array.isArray(n) && typeof n[0] === "string" && typeof n[1] === "string" && /^[0-9]{1,30}$/.test(n[1]) && typeof n[2] === "string")
      .map((n) => {
        const [nodeId, nano, basis, code] = n;
        const step = { nodeId, name: view.get(nodeId)?.name ?? null, type: view.get(nodeId)?.type ?? null };
        return { ...step, label: stepLabel(step), usd: usdOfNano(BigInt(nano)), basis, code: typeof code === "string" ? code : null,
          status: typeof code === "string" ? serverStatus(n) : null, limit: nodeId === limit };
      });
  }

  /**
   * The answer for an exact-1 run that failed after billable steps ran
   * (design 4.5): the failure's first line, its details while this process
   * has them, what the finished steps produced, what each step costs, and the
   * receipt last. `body` is this process's copy ({ content, details }); with
   * none (a replay after a restart), the outputs' text from the result store.
   */
  function partialResult(q, body = null) {
    const mem = body ?? results.get(q.id) ?? null;
    let content = Array.isArray(mem?.content) ? mem.content : null, note = null;
    const ref = q.partial?.resultRef;
    if (ref && now() >= ref.expiresAt) { content = null; note = RESULT_EXPIRED; }
    else if (!content && ref) {
      const stored = resultStore.load(q.id, ref);
      if (stored && Array.isArray(stored.content)) content = stored.content;
      else note = RESULT_UNAVAILABLE;
    } else if (!content && q.partial?.count > 0) note = TEXT_NOT_RETAINED;
    const rc = receiptFor(q);
    const kept = content && content.length > 0 && q.partial?.count > 0;
    // Capped: the steps' figures add up to more than the charge, which their sentence then says. What
    // the caller pays of them is the charge less any change too small to send (the receipt names that),
    // at the locked rate, as the limit line words it; with no readable rate, no figure.
    const pair = lockedPair(q);
    const capped = q.settlement.capped === true && typeof q.settlement.meteredUsd === "string" ? {
      modelUsd: q.settlement.meteredUsd,
      chargedUsd: pair ? yoctoToUsd(BigInt(q.settlement.chargedYocto) - unsentRefundYocto(q.settlement), pair.usdNano, pair.rateYocto) : null,
    } : null;
    // The steps that ran cost more than the quote's bound for the whole graph: our estimate's error,
    // said as a success says it (withReceipt). Only when both figures can be read.
    const above = (a, b) => { try { return parseUsdNano(a) > parseUsdNano(b); } catch { return false; } };
    const modelUsd = q.settlement.meteredUsd;
    const overrun = typeof modelUsd === "string" && above(modelUsd, q.estimatedCostUsd)
      ? ` ${partialOverrunWords({ modelUsd, estimateUsd: q.estimatedCostUsd, chargedUsd: capped?.chargedUsd ?? null, capped: q.settlement.capped === true })}` : "";
    return {
      content: [
        { type: "text", text: q.error || "The run failed after some steps ran." },
        { type: "text", text: mem?.details || ERROR_NOT_RETAINED },
        ...(content || []),
        ...(note ? [{ type: "text", text: note }] : []),
        { type: "text", text: partialStepsWords(partialSteps(q), { capped }) + overrun + (kept ? ` ${PARTIAL_KEPT}` : "") },
        { type: "text", text: rc.text },
      ],
      structuredContent: rc.structured,
      isError: true,
    };
  }

  /**
   * Operator accounting fields for the settle event: the locked rates, NEAR in
   * and out, the USD model cost and (wallet-funded) the XNO it spent, derived.
   * Each asset keeps its own unit; nothing is netted across assets, and no
   * conversion here is an executed swap.
   */
  function accounting(q) {
    const s = q.settlement || {};
    const m = modelSpend(q);
    const charged = BigInt(s.chargedYocto || "0"), refunded = BigInt(s.refundYocto || "0");
    return {
      paidYocto: q.paidYocto,
      ...(assetOf(q) === "usdc" ? { asset: "USDC", chargedUsdc: formatUsdc(charged), refundUsdc: formatUsdc(refunded) }
        : { chargedNear: formatYoctoAsNear(charged), refundNear: formatYoctoAsNear(refunded) }),
      modelUsd: m.usd, modelPayment: m.fundedBy, modelXno: m.xno, modelXnoBasis: m.xno != null ? "derived" : null,
      rate: rateView(q),
    };
  }

  /* ---------------- refunds ---------------- */

  async function refundFor(q, to, amountYocto, reason) {
    const r = await refunder.refund({ paymentId: q.id, to, amountYocto, reason, ...refundAsset(q) });
    ev("refund", { paymentId: q.id, tool: q.tool, reason, to, amountYocto: amountYocto.toString(), status: r.status, hash: r.txHash || null });
    return r;
  }

  /* ---------------- quote ---------------- */

  /** Keep an unpaid quote's amount reserved until its payment window is covered. */
  function openAmounts(asset = "near") {
    return heldNearQuoteAmounts(ledger.quotes(), asset, now(), expiredRetainMs, {
      coveredThroughMs: ledger.paymentWatchCoverage(), additionallyHeld: ledger.hasUnattachedPayment,
    });
  }

  /**
   * A quote that already has its payment keeps watching for a second copy of
   * its exact amount until its payment window closes, and while it still waits
   * for its call, until its run deadline (which can be later). Its amount stays
   * out of new quotes for as long, so such a copy is never matched to a
   * stranger's quote.
   */
  const watchedUntil = (q) => Math.max(q.expiresAt + expiredRetainMs, q.status === "paid" ? runDeadline(q) : -Infinity);
  const watchesDuplicates = (q, t) => !q.stray && typeof q.payTx === "string" && Number.isFinite(q.expiresAt)
    && t <= watchedUntil(q);

  function reservedAmounts(asset = "near") {
    const taken = openAmounts(asset), t = now();
    for (const q of ledger.quotes()) if (assetOf(q) === asset && watchesDuplicates(q, t)) taken.add(q.amountYocto);
    return taken;
  }

  function openQuoteCount() {
    return countOpenNearQuotes(ledger.quotes(), now());
  }

  /*
   * One client's share of quote capacity (ctx.client, see nearQuoteClient), in
   * memory only: a restart forgets it, and the server-wide caps still hold.
   * While the server is quiet nobody is limited. Once it is busy (a quarter of
   * the open quotes or of the deposit amounts in use), a client already holding
   * its share of unpaid quotes, or an IPv6 /48 holding several clients' share,
   * is refused first; the share shrinks as the server fills, down to one quote
   * each. A quote counts while its deposit amount stays reserved, open or
   * expired; once it is paid it never counts, and nothing is dropped.
   */
  const clientQuotes = new Map(); // scope -> ids of its quotes
  const clientRequests = new Map(); // scope -> quote requests in progress
  let quoteRequests = 0; // quote requests in progress, every client
  const quoteScopes = (client) => maxOpenQuotesPerClient > 0 ? nearQuoteScopes(client) : [];
  function heldBy(scope) {
    const ids = clientQuotes.get(scope);
    if (!ids) return 0;
    const t = now(), covered = ledger.paymentWatchCoverage();
    for (const id of ids) {
      const q = ledger.getQuote(id);
      if (!q || !holdsNearQuoteAmount(q, t, expiredRetainMs, covered)) ids.delete(id);
    }
    if (!ids.size) clientQuotes.delete(scope);
    return ids.size;
  }
  function clientAtLimit(client, asset) {
    const scopes = quoteScopes(client);
    if (!scopes.length) return false;
    // Deposit amounts in use: unpaid quotes' and those paid quotes still watch for a second copy (until their run deadline).
    const open = openQuoteCount(), held = reservedAmounts(asset).size;
    if (open * NEAR_QUOTES_BUSY_SHARE < maxOpenQuotes && held * NEAR_QUOTES_BUSY_SHARE < QUOTE_DUST_SLOTS) return false;
    // The room left is shared as if NEAR_QUOTES_ROOM_CLIENTS more clients wanted it,
    // so a few addresses cannot take the last quotes between them.
    const room = Math.min((maxOpenQuotes - open) / maxOpenQuotes, (QUOTE_DUST_SLOTS - held) / QUOTE_DUST_SLOTS);
    const each = Math.min(maxOpenQuotesPerClient, Math.max(1, Math.floor(room * NEAR_QUOTES_ROOM_CLIENTS)));
    return scopes.some((s) => heldBy(s.key) >= s.share * each);
  }
  const CLIENT_AT_LIMIT = "This server is busy, and your address already holds too many unpaid quotes. Pay one of them or try again later. Nothing was quoted or charged.";
  const REQUESTS_FROM_CLIENT = "This server is handling too many quote requests from your address at once. Wait for them to finish, then try again. Nothing was quoted or charged.";
  const REQUESTS_BUSY = "This server is handling too many quote requests right now. Try again shortly. Nothing was quoted or charged.";

  /*
   * The refund-funding check (src/near/funding.mjs) takes quotes one at a time
   * and turns a request away once 16 are waiting, whoever sent them. Requests
   * reach it through a fair line: at most NEAR_QUOTE_FUNDING_WINDOW at once, the
   * rest waiting per client and let through one client at a time in turn, so a
   * client with many requests waits behind its own. When the line is full, the
   * newest waiting request of the client with the most in line gives way to a
   * client with fewer (nothing was quoted for it yet). Callers that cannot be
   * told apart, or every caller when per-client limits are off, share one place.
   */
  const fundingLine = new Map(); // scope -> resolvers of its waiting requests, oldest first; Map order is the turn
  let waitingTurns = 0, fundingTurns = 0;
  function fundingTurn(scope) {
    if (fundingTurns < NEAR_QUOTE_FUNDING_WINDOW && !waitingTurns) { fundingTurns++; return Promise.resolve("go"); }
    if (waitingTurns >= NEAR_QUOTE_LINE) {
      let most = null;
      for (const [k, waiting] of fundingLine) if (most === null || waiting.length > fundingLine.get(most).length) most = k;
      const theirs = fundingLine.get(most);
      if (theirs.length <= (fundingLine.get(scope)?.length ?? 0) + 1) return Promise.resolve("busy");
      theirs.pop()("yours");
      waitingTurns--;
      if (!theirs.length) fundingLine.delete(most);
    }
    return new Promise((resolve) => {
      if (!fundingLine.has(scope)) fundingLine.set(scope, []);
      fundingLine.get(scope).push(resolve);
      waitingTurns++;
    });
  }
  function nextFundingTurn() {
    fundingTurns--;
    const next = fundingLine.keys().next();
    if (next.done) return;
    const waiting = fundingLine.get(next.value);
    fundingLine.delete(next.value);
    if (waiting.length > 1) fundingLine.set(next.value, waiting); // to the back of the turn
    waitingTurns--;
    fundingTurns++;
    waiting.shift()("go");
  }

  /** Drop unpaid quotes past retention and finished ones past a day, at most once a minute. */
  let lastPrune = 0;
  function maybePrune() {
    const t = now();
    if (t - lastPrune < 60_000) return;
    lastPrune = t;
    try { ledger.prune({ unpaidRetainMs: expiredRetainMs }); } catch (e) { log(`NEAR state prune failed: ${(e && e.message) || e}`); }
    for (const scope of clientQuotes.keys()) heldBy(scope);
  }

  function pruneResults() {
    const t = now();
    resultStore.sweep();
    for (const id of results.keys()) {
      const q = ledger.getQuote(id);
      // A failed_partial run keeps its outputs' text under partial.resultRef.
      const ref = q?.resultRef ?? q?.partial?.resultRef;
      if (!q || (ref && t >= ref.expiresAt)) results.delete(id);
    }
  }

  async function catalogsFor(graph) {
    return fetchCatalogs(graphModelKinds(graph), { baseUrl: baseUrl || undefined, fetch, log, requireFresh: true,
      consequence: ", so graphs using it cannot be quoted" });
  }

  /**
   * The sale itself (src/sale/workflow-sale.mjs): what a paid call is checked
   * for before a quote and again before its run, the run, its settlement and
   * recovery. This gate finds and verifies the payment, holds the lock per
   * payment id and gives the sale a port over its ledger record (salePort).
   */
  const sale = createWorkflowSale({ limits: L, catalogsFor, runLimitMs: executionLimit, now });

  async function quote(registry, name, args, tool, asset = "near", resumeTool = null, client = null) {
    ledger.assertDurable();
    if (asset === "usdc" && !usdcEnabled) throw new GraphArgsError("USDC payments are not enabled on this server.");
    if (clientAtLimit(client, asset)) return errResult(CLIENT_AT_LIMIT);
    const prepared = await sale.prepare({ registry, name, args, tool }, { terms: saleTerms });
    const { pricing, author } = prepared;
    const exact = prepared.terms === TERMS.EXACT;
    if (await canQuote() !== true) {
      return errResult("Cannot accept a new payment right now: finalized-payment monitoring is temporarily unavailable. Try again shortly. Nothing was quoted or charged.");
    }
    if (author && !authorPayouts) return errResult("This workflow requires a creator payout, but the server has no payout wallet configured. Nothing was quoted or charged.");
    maybePrune();
    if (openQuoteCount() >= maxOpenQuotes) {
      return errResult("This server is holding too many open quotes right now; try again in a few minutes. Nothing was charged.");
    }

    let r;
    try {
      r = asset === "usdc" ? await rate.currentUsdc({ forQuote: true }) : await rate.current();
    } catch (e) {
      if (e instanceof NearError && e.code === "RATE_UNAVAILABLE") {
        const quoteAsset = asset === "usdc" ? "USDC" : "NEAR";
        const reason = e.data?.pair === "XNO/USD" ? "the operator's funding rate is unavailable" : `no current ${quoteAsset}/USD rate`;
        return errResult(`Cannot quote in ${quoteAsset} right now: ${reason}; try again shortly. Nothing was charged.`);
      }
      throw e;
    }
    if (author && !(r.xnoUsd != null && parseUsdNano(r.xnoUsd) > 0n)) return errResult("Cannot quote this authored workflow without a current funding rate for its creator payout. Try again shortly. Nothing was charged.");
    const issue = () => {
      if (clientAtLimit(client, asset)) return errResult(CLIENT_AT_LIMIT);
      if (openQuoteCount() >= maxOpenQuotes) return errResult("This server is holding too many open quotes right now; try again in a few minutes. Nothing was charged.");
      const taken = reservedAmounts(asset);
      // Exact-1: the values the record keeps, and its money at the locked rate (src/sale/terms.mjs).
      const v = sale.recordValues(prepared, { tool });
      const money = exact ? exactQuoteMoney({ estimateNano: v.estimateNano, fixedNano: v.fixedNano,
        pair: { usdNano: r.usdNano, atomic: r.yocto }, grid: asset === "usdc" ? 1n : DUST_STEP_YOCTO }) : null;
      let amountYocto;
      try {
        const makeDeposit = asset === "usdc" ? usdcDeposit : depositYocto;
        // Exact-1 builds the amount on its cap in the asset (money.baseAtomic), and on NEAR its tag
        // starts at EXACT_MIN_DUST steps, so the tag that always comes back is never below the minimum refund.
        const isTaken = (y) => taken.has(y.toString());
        if (exact) {
          amountYocto = asset === "usdc"
            ? usdcDeposit(v.depositUsd, isTaken, randomInt || undefined, { baseAtomic: money.baseAtomic })
            : depositYocto(v.depositUsd, r, isTaken, randomInt || undefined, { minDust: EXACT_MIN_DUST, baseYocto: money.baseAtomic });
        } else {
          amountYocto = asset === "usdc"
            ? makeDeposit(pricing.depositUsd, isTaken, ...(randomInt ? [randomInt] : []))
            : makeDeposit(pricing.depositUsd, r, isTaken, ...(randomInt ? [randomInt] : []));
        }
      } catch (e) {
        if (e instanceof NearError && e.code === "NO_UNIQUE_AMOUNT") {
          return errResult("This server is holding too many open quotes at this price right now; try again in a few minutes. Nothing was charged.");
        }
        throw e;
      }
      const id = "nq_" + randomBytes(9).toString("base64url");
      const createdAt = now();
      const expiresAt = createdAt + quoteTtlMs;
      // The deposit at the locked rate before the unique dust, as the deposit was built from it:
      // the quote tells the payer the dust above it, and settlement caps the charge at it.
      const baseYocto = exact ? money.baseAtomic : legacyBaseAtomic({ depositUsd: pricing.depositUsd, pair: { usdNano: r.usdNano, atomic: r.yocto },
        grid: asset === "usdc" ? 1n : DUST_STEP_YOCTO });
      // Only what payment and settlement need is stored; the itemized pricing is in the answer.
      // The sale's values (sale.recordValues) under this ledger's names, in the
      // order every stored quote has them; argsHash binds the payment id to
      // these arguments, boundGraphHash to the exact call that was priced,
      // checked again before a paid run.
      const record = {
        id, tool: name, ...(resumeTool ? { resumeTool } : {}), ...(exact && { terms: TERMS.EXACT }), argsHash: v.argsHash,
        boundGraphHash: v.boundGraphHash, ...(v.catalogDefaults.length ? { catalogDefaults: v.catalogDefaults } : {}),
        status: "pending", author: v.author,
        ...(v.savedWorkflowKey != null && { savedWorkflowKey: v.savedWorkflowKey }),
        ...(asset === "usdc" ? { asset, tokenContract: usdcToken } : {}),
        amountYocto: amountYocto.toString(),
        // The most a paid run is charged, before the dust: exact-1 stores its cap itself (not the cap
        // rounded up to the grid it counts its tag from), so a binary that settles the record as
        // deposit-1 (any before this stage) never charges more than the quote's maxChargeAtomic.
        depositBaseYocto: (exact ? money.capAtomic : baseYocto).toString(),
        depositUsd: v.depositUsd,
        estimatedCostUsd: v.estimatedCostUsd,
        // Exact-1: the cap and the least a successful run is charged, in the asset, and the priced lines.
        ...(exact && { capYocto: money.capAtomic.toString(), floorYocto: money.floorAtomic.toString(), items: v.items }),
        rate: { usdNano: r.usdNano.toString(), yocto: r.yocto.toString(),
          ...(asset === "usdc" ? { usdcUsd: "1" } : { nearUsd: r.nearUsd }), source: r.source, at: r.at, ...rateExtras(r) },
        createdAt, expiresAt,
        payTx: null, payer: null, paidYocto: null, paidAtBlockMs: null,
        settlement: null, refundId: null, result: null, error: null, outcome: null, finishedAt: null,
      };
      const reserveModels = Boolean(fundRun) && providerUsesWallet;
      if (canFundQuote && (reserveModels || author)) {
        const { maxRaw, overheadRaw } = nearRunFundingBudget({ ...record, paidYocto: record.amountYocto },
          { providerUsesWallet: reserveModels });
        const requiredRaw = maxRaw + overheadRaw;
        if (canFundQuote(requiredRaw) !== true) {
          return errResult("Cannot quote right now: the shared Nano wallet cannot cover this workflow. Try again shortly. Nothing was quoted or charged.");
        }
      }
      // The ledger remembers that it has held an exact-1 record, durably before the first one
      // exists: no binary older than partial settlement may then run it (scripts/rollback-check.mjs).
      if (exact && ledger.getMeta(SALE_TERMS_SEEN) !== TERMS.EXACT) ledger.setMeta(SALE_TERMS_SEEN, TERMS.EXACT);
      ledger.putQuote(record);
      for (const s of quoteScopes(client)) clientQuotes.set(s.key, (clientQuotes.get(s.key) || new Set()).add(id));
      ev("quote", { paymentId: id, tool: name, depositUsd: record.depositUsd, amountYocto: record.amountYocto, nearUsd: r.nearUsd, rateSource: r.source, ...rateExtras(r) });
      // Exact-1's likely charge is its cap: a bound, not a guess (src/custom-workflow.mjs vocabulary).
      const likelyCharge = exact ? money.capAtomic : usdToYocto(pricing.likelyChargeUsd, r, "ceil");
      const q = formatQuote({
        pricing,
        now: createdAt,
        payment: {
          network, paymentId: id, payTo: merchantId,
          ...(asset === "usdc"
            ? { asset: "USDC", amountAtomic: record.amountYocto, amount: formatUsdc(amountYocto), tokenContract: usdcToken, decimals: 6,
                dustAmount: formatUsdc(amountYocto - baseYocto), likelyCharge: formatUsdc(likelyCharge) }
            : { amountYocto: record.amountYocto, amountNear: formatYoctoAsNear(amountYocto), dustNear: formatYoctoAsNear(amountYocto - baseYocto),
                likelyChargeNear: formatYoctoAsNear(likelyCharge, { maxDecimals: 6 }) }),
          depositUsd: record.depositUsd,
          ...(author ? { authorPayout: { asset: "XNO", to: author, basis: "the collected 20% markup, paid in Nano at the locked XNO/USD rate" } } : {}),
          depositUsdSent: estUsd(Number(yoctoToUsd(amountYocto, r.usdNano, r.yocto))),
          rate: rateView(record),
          expiresAt: new Date(expiresAt).toISOString(),
          ...(publicBase ? {
            payUrl: `${publicBase}/pay/${id}`,
            watchUrl: `${publicBase}/near/watch/${id}`,
            statusUrl: `${publicBase}/near/status/${id}`,
          } : {}),
        },
      });
      if (exact) return exactQuoteAnswer({ q, pricing, prepared, record, money, amountYocto, r, asset, sinksOnly: sinksOnlySource(record) });
      return { content: [{ type: "text", text: q.text }], structuredContent: q.structured };
    };
    if (!refundFunding) return issue();
    const turn = await fundingTurn(quoteScopes(client).at(-1)?.key ?? "");
    if (turn !== "go") return errResult(turn === "yours" ? REQUESTS_FROM_CLIENT : REQUESTS_BUSY);
    try {
      return await refundFunding.quote(asset, issue, async () => {
        if (await canQuote() !== true) throw new NearError("NEAR_FUNDING_UNAVAILABLE", "Payment monitoring is unavailable");
        r = asset === "usdc" ? await rate.currentUsdc({ forQuote: true }) : await rate.current();
        if (author && !(r.xnoUsd != null && parseUsdNano(r.xnoUsd) > 0n)) throw new NearError("NEAR_FUNDING_UNAVAILABLE", "Creator funding rate is unavailable");
      });
    }
    catch (e) {
      if (!e?.code?.startsWith("NEAR_FUNDING_")) throw e;
      if (e.code === "NEAR_FUNDING_BUSY") return errResult("This server is handling too many quote requests right now. Try again shortly. Nothing was quoted or charged.");
      return errResult("Cannot quote right now: the operator's NEAR refund funding is temporarily unavailable. Try again shortly. Nothing was quoted or charged.");
    }
    finally { nextFundingTurn(); }
  }

  /** What an exact-1 sale says about why its deposit is what it is (structured `pricing.deposit.why`). */
  const EXACT_DEPOSIT_WHY = "the most you can be charged: the most these models can cost, plus 20%";
  /** The smallest unit each asset rounds to, as the rounding sentence names it. */
  const SMALLEST_UNIT = { NEAR: "yoctoNEAR", USDC: "micro-USDC (0.000001 USDC)" };

  /**
   * The deposit-1 fields of structured pricing, with the meanings exact-1 gives
   * them (design section 3.8): the deposit and the likely charge are the most
   * you can be charged, with no headroom above it, so the likely refund is the
   * tag alone; the summary is the exact-1 one.
   */
  function exactPricingFields(sp, { capUsd, summary }) {
    sp.deposit = { ...sp.deposit, usd: capUsd, headroom: "1", why: EXACT_DEPOSIT_WHY };
    sp.likelyCharge = { usd: capUsd };
    sp.likelyChargeUsd = capUsd;
    sp.refund = { ...sp.refund, likelyUsd: "0" };
    sp.summary = summary;
  }

  /**
   * The answer to an exact-1 quote: the two-number price (src/sale/words.mjs
   * exactQuoteLines), how to pay, and the priced lines, each at the most its
   * step can cost. Structured content keeps every deposit-1 field with the
   * meanings exact-1 gives them (deposit and likely charge = the most you can
   * be charged; near.depositNear = the cap on the grid, without the tag), and
   * adds `terms`, `price` and the payment's cap, floor and tag. `sinksOnly`: a
   * workflow whose recipe is not the caller's (sinksOnlySource) says what its
   * failed run returns and when it is charged (words.mjs failureWords).
   */
  function exactQuoteAnswer({ q, pricing, prepared, record, money, amountYocto, r, asset, sinksOnly = false }) {
    const usdc = asset === "usdc", unit = usdc ? "USDC" : "NEAR";
    const grid = usdc ? 1n : DUST_STEP_YOCTO;
    // Shown on the asset's grid: the most rounds up, the least rounds down.
    const up = (a) => ((a + grid - 1n) / grid) * grid, down = (a) => (a / grid) * grid;
    const show = (a) => (usdc ? formatUsdc(a) : formatYoctoAsNear(a));
    const { estimateNano, fixedNano } = prepared.estimate;
    const capUsd = record.depositUsd, estimateUsd = record.estimatedCostUsd;
    const allFixed = fixedNano === estimateNano;
    // The least and the fixed price in USD are what the amounts charged in the asset are worth (terms.mjs exactQuoteMoney).
    const floorUsd = !allFixed && fixedNano > 0n ? usdOfNano(money.floorUsdNano) : null;
    const fixedUsd = usdOfNano(money.fixedUsdNano);
    const tag = amountYocto - money.baseAtomic;
    const pay = q.structured.payment;
    const words = exactQuoteLines({
      header: usdc ? `USDC on NEAR ${network}` : `NEAR ${network}`, unit, amount: show(amountYocto), payTo: merchantId,
      capUsd, capAmount: show(up(money.capAtomic)), capAmountExact: up(money.capAtomic) === money.capAtomic, fixedUsd,
      estimateUsd, floorUsd, floorAmount: floorUsd ? show(down(money.floorAtomic)) : null,
      allFixed, textSteps: pricing.items.some((i) => i.type === "llm" || i.type === "decide"), tag: show(tag),
      returnTo: `the account that paid, in ${unit}`, partialOnFailure: true, sinksOnly, smallestUnit: SMALLEST_UNIT[unit],
      // NEAR amounts use the rate less the swap margin, so the line names both.
      rateLine: usdc ? null : rateLockedWords({ usdPerUnit: r.nearUsd, unit, until: record.expiresAt, margin: rateExtrasText(rateExtras(r)) }),
    });
    const items = prepared.lines.map((l, i) => ({ nodeId: l.nodeId, node: pricing.items[i].node, model: pricing.items[i].model,
      basis: pricing.items[i].basis, usd: usdOfNano(l.usdNano), fixedPrice: l.fixed }));
    const text = [
      ...words, "",
      pay.next,
      usdc ? `Use the NEAR network. Token contract: ${usdcToken}. Amount: ${amountYocto} integer units (${show(amountYocto)} USDC, six decimals). Network gas is paid separately.`
        : `Amount: ${amountYocto} yoctoNEAR, one transfer, no other actions.`,
      `The payment id is a secret; do not share it. The quote expires at ${pay.expiresAt}.`,
      "", `Priced steps (the most each can cost; ${allFixed ? "fixed prices" : "the run is charged what it uses"}):`,
      ...items.map((i) => `- ${i.node} (${i.model}): $${i.usd} — ${i.basis}`),
      `Total: $${estimateUsd}; with the 20% service fee, at most $${capUsd}.`,
    ].join("\n");
    const structured = structuredClone(q.structured);
    structured.terms = TERMS.EXACT;
    structured.price = {
      minUsd: allFixed ? fixedUsd : floorUsd ?? "0", maxUsd: capUsd,
      estimatedCost: { usd: estimateUsd, items },
      serviceFee: { rate: "0.2", appliesTo: "actual model cost" },
      onFailure: onFailureTerms({ sinksOnly }),
    };
    if (structured.pricing) exactPricingFields(structured.pricing, { capUsd, summary: words.slice(0, 2).join(" ") });
    if (structured.near) {
      structured.near.depositNear = formatYoctoAsNear(money.baseAtomic);
      structured.near.likelyChargeNear = formatYoctoAsNear(up(money.capAtomic));
    }
    const shown = usdc
      ? { maxChargeUsdc: formatUsdc(money.capAtomic), minChargeUsdc: formatUsdc(money.floorAtomic), tagUsdc: formatUsdc(tag) }
      : { maxChargeNear: formatYoctoAsNear(up(money.capAtomic)), minChargeNear: formatYoctoAsNear(down(money.floorAtomic)), tagNear: formatYoctoAsNear(tag),
          likelyChargeNear: formatYoctoAsNear(up(money.capAtomic)) };
    structured.payment = { ...structured.payment, ...shown, maxChargeAtomic: money.capAtomic.toString(), minChargeAtomic: money.floorAtomic.toString() };
    return { content: [{ type: "text", text }], structuredContent: structured };
  }

  /* ---------------- price_noodle with NEAR figures ---------------- */

  /**
   * `sinksOnly`: the price of a workflow whose recipe is not the caller's (a
   * creator-hosted workflow's price_workflow), which says what its failed run
   * returns and when it is charged, as its quote will (sinksOnlySource).
   */
  async function priceNear(args, { sinksOnly = false } = {}) {
    const { _pay_with = "near", ...priceArgs } = args;
    if (!["near", "usdc"].includes(_pay_with)) throw new GraphArgsError("_pay_with must be near or usdc");
    if (_pay_with === "usdc" && !usdcEnabled) throw new GraphArgsError("USDC payments are not enabled on this server");
    // computePrice also reports what stops a quote: live-priced or unpriced models, a deposit over the cap.
    // Exact-1 holds the cap to the limit instead, and applies its paid intake, as its quote does.
    const exact = saleTerms === TERMS.EXACT;
    const computed = await computePrice(priceArgs, { baseUrl, fetch, log, allowShortLinks: false, requireFreshCatalogs: true,
      ...(exact ? { limits: { ...L, maxDepositUsd: Infinity }, paid: true } : { limits: L }) });
    const priced = exact && computed.pricing ? pricedLines(computed.pricing) : null;
    const estimate = priced ? saleEstimate(priced) : null;
    if (estimate) {
      const more = exactRefusals({ estimateNano: estimate.estimateNano, maxDepositUsd: L.maxDepositUsd });
      if (more.length) computed.safety = { ok: false, refusals: [...computed.safety.refusals, ...more] };
    }
    if (_pay_with === "usdc") {
      const result = priceNoodleResult(computed, { note: "Request a USDC quote with _pay_with: usdc. Amounts use six decimal places; unused USDC returns to the paying account." });
      result.structuredContent.usdc = { network, tokenContract: usdcToken, decimals: 6, usdcUsd: "1", pricingBasis: "USDC denomination" };
      return estimate ? exactPriceFigures(result, { computed, estimate, lines: priced.lines, note: result.structuredContent.note ?? null, usdc: true, sinksOnly }) : result;
    }
    let note = null, near = null, nearRate = null;
    if (computed.pricing) {
      try {
        const r = await rate.current();
        nearRate = r;
        near = {
          network,
          nearUsd: r.nearUsd, rateSource: r.source, rateAt: r.at, rateExtras: rateExtras(r),
          likelyChargeNear: formatYoctoAsNear(usdToYocto(computed.pricing.likelyChargeUsd, r, "ceil"), { maxDecimals: 6 }),
          depositNear: formatYoctoAsNear(stepUp(usdToYocto(computed.pricing.depositUsd, r, "ceil")), { maxDecimals: 6 }),
          depositApprox: true,
        };
        note = `This server is paid in NEAR on ${network}. Call run_noodle with the same arguments for a quote; nothing is charged until you send the transfer.`;
      } catch (e) {
        if (!(e instanceof NearError && e.code === "RATE_UNAVAILABLE")) throw e;
        const rateName = e.data?.pair === "XNO/USD" ? "operator funding" : "NEAR/USD";
        note = `The ${rateName} rate is unavailable, so the figures are in USD only; a quote needs a rate and will fail until one is available.`;
      }
    }
    const result = priceNoodleResult(computed, { near, note });
    return estimate ? exactPriceFigures(result, { computed, estimate, lines: priced.lines, note, near, rate: near && nearRate, sinksOnly }) : result;
  }

  /**
   * price_noodle under exact-1: the exact terms, the priced steps at the most
   * each can cost, and the structured fields with the meanings an exact-1 quote
   * gives them (deposit and likely charge = the most you can be charged;
   * near.depositNear = the cap on the grid, without the tag). None of the
   * deposit-1 money sentences (deposit, headroom, likely charge, refund) are
   * said: they do not apply to these terms.
   */
  function exactPriceFigures(result, { computed, estimate, lines, note = null, near = null, rate: r = null, usdc = false, sinksOnly = false }) {
    const sc = result.structuredContent;
    if (!sc?.pricing) return result;
    const pricing = computed.pricing;
    const capUsd = usdOfNano(capNanoOf(estimate.estimateNano)), estimateUsd = usdOfNano(estimate.estimateNano);
    const allFixed = estimate.fixedNano === estimate.estimateNano;
    // A quote's money at the rate it would lock (USDC's is fixed): its least and its fixed price in USD are
    // what the amounts it charges are worth (exactQuoteMoney). With no NEAR rate, the figures the formula gives.
    const pair = usdc ? { usdNano: USDC_RATE.usdNano, atomic: USDC_RATE.yocto } : r ? { usdNano: r.usdNano, atomic: r.yocto } : null;
    const money = pair && estimate.estimateNano > 0n ? exactQuoteMoney({ ...estimate, pair, grid: usdc ? 1n : DUST_STEP_YOCTO }) : null;
    const fixedUsd = money ? usdOfNano(money.fixedUsdNano) : capUsd;
    const floorUsd = allFixed ? fixedUsd
      : estimate.fixedNano > 0n ? usdOfNano(money ? money.floorUsdNano : estimate.fixedNano + estimate.fixedNano / 5n) : "0";
    sc.terms = TERMS.EXACT;
    sc.price = {
      minUsd: floorUsd, maxUsd: capUsd,
      estimatedCost: { usd: estimateUsd, items: lines.map((l, i) => ({ nodeId: l.nodeId, node: pricing.items[i].node, usd: usdOfNano(l.usdNano), fixedPrice: l.fixed })) },
      serviceFee: { rate: "0.2", appliesTo: "actual model cost" },
      onFailure: onFailureTerms({ sinksOnly }),
    };
    let inAsset = "";
    if (sc.near && r && money) {
      sc.near.depositNear = formatYoctoAsNear(money.baseAtomic);
      sc.near.likelyChargeNear = formatYoctoAsNear(money.baseAtomic);
      inAsset = ` (about ${sc.near.depositNear} NEAR before the quote's tag)`;
    }
    const least = allFixed ? ` This graph has fixed prices only: if it succeeds you pay exactly $${fixedUsd}.`
      : floorUsd !== "0" ? ` You will pay at least $${floorUsd} (its fixed-price steps plus 20%).` : "";
    const summary = `This server sells on exact terms: you pay the model cost the run actually uses plus a 20% service fee, never more than $${capUsd}${inAsset}: ${ESTIMATE_PHRASE}, $${estimateUsd}, plus 20%.${least}`;
    exactPricingFields(sc.pricing, { capUsd, summary });
    const refusals = computed.safety?.refusals || [];
    const text = [
      summary,
      "A quote states the exact amount to send, with a small tag on top that identifies your payment and always comes back. Everything you are not charged returns right after the run. " +
        (sinksOnly ? failureWords({ sinksOnly })
          : "If the run fails after some steps ran, you pay only those steps' model cost, with no service fee, and you receive what they produced; if nothing ran, everything you sent comes back."),
      ...(note ? ["", note] : []),
      "",
      ...(computed.safety?.ok === false
        ? [`This workflow cannot run on this server as written: ${refusals.length} problem${refusals.length === 1 ? "" : "s"}, listed at the end. The figures below are what it would cost once fixed.`] : []),
      `Priced steps (the most each can cost; ${allFixed ? "fixed prices" : "the run is charged what it uses"}):`,
      ...(lines.length ? lines.map((l, i) => `- ${pricing.items[i].node} (${pricing.items[i].model}): $${usdOfNano(l.usdNano)} — ${pricing.items[i].basis}`) : ["- no paid model steps"]),
      `Total: $${estimateUsd}; with the 20% service fee, at most $${capUsd}.`,
      ...(near ? [`Rate: 1 NEAR = $${near.nearUsd} (${near.rateSource}, ${near.rateAt})${rateExtrasText(near.rateExtras)}, locked when you ask for a quote; network ${near.network}`] : []),
      ...(pricing.conditional ? ["", "The most reserves for every branch. The run is charged only for the steps that run."] : []),
      ...(refusals.length ? ["", "Problems to fix before this can run:", ...refusals.map((x) => `- ${x.message}`)] : []),
    ];
    return { ...result, content: [{ type: "text", text: text.join("\n") }] };
  }

  /** XNO amount (9 decimals, half-up) of a USD amount; both in nano-USD. */
  const ratioXno = (usdNano, xnoUsdNano) => {
    const scale = 10n ** 9n;
    const q = (usdNano * scale * 2n + xnoUsdNano) / (2n * xnoUsdNano);
    const frac = (q % scale).toString().padStart(9, "0").replace(/0+$/, "");
    return frac ? `${q / scale}.${frac}` : `${q / scale}`;
  };

  const stepUp = (y) => ((y + DUST_STEP_YOCTO - 1n) / DUST_STEP_YOCTO) * DUST_STEP_YOCTO;

  /* ---------------- transfers no quote can use ---------------- */

  /**
   * Every verified transfer to the merchant that is presented with a payment id
   * or matched to a quote by its amount either pays one quote or goes back to
   * its signer. One that cannot pay the quote it was presented for (or was
   * matched to by its amount) is recorded beside the quotes with an `ns_` id,
   * together with its replay entry in one write, and refunded in full in the
   * asset received. A token from any other contract is recorded for the
   * operator; it is never credited as USDC, and this server cannot send it back.
   */
  function strayRecord(q, t, outcome) {
    const foreign = t.asset === "token";
    return {
      id: "ns_" + randomBytes(9).toString("base64url"), stray: true, strayOf: q?.id ?? null,
      status: "rejected", outcome, createdAt: now(), finishedAt: now(),
      ...(t.asset === "usdc" ? { asset: "usdc", tokenContract: t.tokenContract } : {}),
      payTx: t.txHash, payer: t.payer, paidAtBlockMs: t.blockTimeMs,
      paidYocto: foreign ? null : t.amountYocto.toString(),
      ...(foreign ? { foreignToken: { contract: t.tokenContract, amount: t.amountYocto.toString() } } : {}),
      settlement: null, refundId: null, result: null,
      error: outcome === "duplicate_payment" ? "This transfer arrived for a quote that already had its payment."
        : "This transfer cannot pay the quote it was meant for.",
    };
  }

  async function returnUnusedTransfer(q, t, outcome) {
    const stray = ledger.recordStray(t.txHash, strayRecord(q, t, outcome));
    if (!stray) return null;
    ledger.forgetPresentedPayment(t.txHash);
    return refundStray(stray, t, outcome);
  }

  /** Log a recorded unused transfer and refund it in full, unless it is a foreign token. */
  async function refundStray(stray, t, outcome) {
    const foreign = t.asset === "token";
    ev("paid", { paymentId: stray.id, quoteId: stray.strayOf, ok: false, outcome, from: t.payer, hash: t.txHash,
      ...(foreign ? { tokenContract: t.tokenContract, amountAtomic: t.amountYocto.toString() }
        : t.asset === "usdc" ? { asset: "USDC", amountAtomic: stray.paidYocto } : { amountYocto: stray.paidYocto }) });
    if (foreign) {
      log(`NEAR payment ${stray.strayOf ?? "(none)"}: transaction ${t.txHash} sent a token from ${t.tokenContract}, which this server does not accept or return; recorded for the operator`);
      return stray;
    }
    return withLock(stray.id, async () => {
      try {
        const rf = await refundFor(stray, stray.payer, BigInt(stray.paidYocto), outcome);
        return ledger.updateQuote(stray.id, refundReference(rf));
      } catch (e) {
        // The record is durable: the recovery sweep and restarts owe its refund.
        if (e?.code === "STATE_DURABILITY_UNCERTAIN") throw e;
        log(`NEAR transfer ${t.txHash}: its refund will be retried (${e?.code || "error"})`);
        return ledger.getQuote(stray.id);
      }
    });
  }

  /** Until its refund is queued, an unused transfer's refund is still owed by the recovery sweep. */
  const strayRefundView = (stray) => stray.refundWaived ? { status: "none", txHash: null }
    : !stray.refundId && !ledger.refundForPayment(stray.id) ? { status: "pending", txHash: null } : refundView(stray);

  /** What happened to a presented transaction that was not used, for the reply. */
  function unusedResult(q0, stray) {
    const txHash = stray.payTx;
    if (stray.foreignToken) {
      return errResult(`Transaction ${txHash} sent a token from ${stray.foreignToken.contract}, not ${assetOf(q0) === "usdc" ? `the quoted USDC contract ${q0.tokenContract}` : "native NEAR"}. ` +
        `It cannot pay this quote and this server cannot return that token; the transfer is recorded for the operator. Nothing was charged.`,
      { unusedPayment: { txHash, status: "recorded", tokenContract: stray.foreignToken.contract, amountAtomic: stray.foreignToken.amount } });
    }
    const rv = strayRefundView(stray);
    const amount = `${amountText(stray, stray.paidYocto)} ${symbol(stray)}`;
    const why = stray.outcome === "duplicate_payment"
      ? `payment ${q0.id} already has its payment${q0.payTx && q0.payTx !== txHash ? ` (tx ${q0.payTx})` : ""}`
      : `it is not the single ${symbol(q0)} transfer of exactly ${amountText(q0, q0.amountYocto)} ${symbol(q0)} this quote asks for`;
    const refund = rv.status === "sent" ? `was refunded in full to ${stray.payer} (tx ${rv.txHash})`
      : rv.status === "pending" ? `is being refunded in full to ${stray.payer}; the refund retries automatically`
      : rv.status === "failed_permanent" ? `could not be refunded automatically; contact the operator with transaction ${txHash}`
      : `is below the minimum refund, so it was not sent back`;
    return errResult(`Transaction ${txHash} was not used: ${why}. Its ${amount} ${refund}. Do not send it again.`, {
      unusedPayment: { txHash, outcome: stray.outcome, ...amountFields(stray, stray.paidYocto), to: stray.payer,
        refund: { status: rv.status, txHash: rv.txHash, explorerUrl: rv.txHash ? explorerTxUrl(network, rv.txHash) : null } },
    });
  }

  const presentedClaim = (q0, t) => ({ paymentId: q0.id, payer: t.payer, amountYocto: t.amountYocto.toString(),
    asset: t.asset || "near", ...(t.tokenContract ? { tokenContract: t.tokenContract } : {}), blockTimeMs: t.blockTimeMs, at: now() });

  // The watcher may still match it to that quote by its amount (see refuseTransfer), so the
  // reply says what happens then too: it promised a full refund that a run could pre-empt.
  const LEFT_FOR_ITS_QUOTE = "Nothing was consumed. If that quote's holder pays it with their own transfer, or no open quote takes it, " +
    "it is refunded in full to the account that signed it. If that quote runs on it first, before its holder's own transfer " +
    "arrives, it pays for that run, and that account gets back only the run's change.";
  const contestedNote = (state) => !state ? ""
    : state === "replaced" ? " It had been matched to that payment by its amount only, and that payment's own exact transfer has replaced it: " +
      "it is refunded in full to the account that signed it."
    : " It was matched to that payment by its amount only. If that payment's holder pays with their own exact transfer " +
      "before the run starts, or the run is not started by its deadline, this one is refunded in full to the account that signed it.";

  /**
   * A verified transfer that `q0` cannot use. A single transfer carrying the
   * exact amount of another open quote is left for that quote (consuming it
   * here would let anyone burn a stranger's payment with a free quote). The
   * presentation is remembered: if the watcher assigns the transfer to that
   * quote by its amount, the payment is contested and that quote's own exact
   * payment replaces it (see discoveredCopy). Anything else goes back to its signer.
   */
  async function refuseTransfer(q0, t, outcome) {
    if (t.actions === 1 && t.asset !== "token" && openAmounts(t.asset).has(t.amountYocto.toString())) {
      ledger.notePresentedPayment(t.txHash, presentedClaim(q0, t));
      return errResult(`Transaction ${t.txHash} was not used: it carries the exact amount of a different open quote, so it is left for that quote. ` +
        LEFT_FOR_ITS_QUOTE, { unusedPayment: { txHash: t.txHash, status: "not_consumed" } });
    }
    const stray = await returnUnusedTransfer(q0, t, outcome);
    if (stray) return unusedResult(q0, stray);
    const owner = ledger.consumedBy(t.txHash);
    return owner?.startsWith("ns_") && ledger.getQuote(owner) ? unusedResult(q0, ledger.getQuote(owner))
      : errResult(`Transaction ${t.txHash} was not used: it was already used for another payment.`, { unusedPayment: { txHash: t.txHash, status: "used" } });
  }

  /**
   * Someone presented, for payment `presenterId`, a transfer that already pays
   * another quote that the watcher matched by amount alone. Anyone can present
   * any transfer they see on chain, so this cannot take the payment away; it
   * marks it contested, so that quote's own exact payment, presented or seen by
   * the watcher, replaces it before the run (see discoveredCopy). A copy the
   * watcher already holds for that quote replaces it now.
   */
  async function contest(ownerId, presenterId, txHash) {
    let owner = ownerId && !ownerId.startsWith("ns_") ? ledger.getQuote(ownerId) : null;
    if (owner?.status !== "paid" || !owner.matchedByAmount || owner.payTx !== txHash || overdue(owner)) return false;
    if (!owner.contestedBy) owner = ledger.updateQuote(owner.id, { contestedBy: presenterId });
    const copy = ledger.presentedPayments().find((c) => c.seen && c.paymentId === owner.id && c.blockTimeMs <= owner.expiresAt);
    if (copy && await swapPayment(owner, claimedTransfer(copy), true)) return "replaced";
    return "contested";
  }

  const claimedTransfer = (claim) => ({ txHash: claim.txHash, payer: claim.payer, asset: claim.asset,
    ...(claim.tokenContract && { tokenContract: claim.tokenContract }), amountYocto: BigInt(claim.amountYocto), blockTimeMs: claim.blockTimeMs });

  /**
   * A transaction presented with a quote that already has its payment can
   * never pay it. Say so, and return it to its signer if it is a verified
   * transfer to the merchant. Null when nothing else was presented.
   */
  async function presentedExtra(q0, tx, sender) {
    if (!q0.payTx || typeof tx !== "string" || typeof sender !== "string" || tx.trim() === q0.payTx) return null;
    const txHash = tx.trim(), senderId = sender.trim();
    try { base58Decode(txHash, 32); } catch { return null; }
    if (!isNearAccountId(senderId)) return null;
    const not = (why, status) => errResult(`Transaction ${txHash} was not used: payment ${q0.id} already has its payment (tx ${q0.payTx}). ${why}`,
      { unusedPayment: { txHash, status } });
    const owner = ledger.consumedBy(txHash);
    if (owner) {
      return owner.startsWith("ns_") && ledger.getQuote(owner) ? unusedResult(q0, ledger.getQuote(owner))
        : not(`That transaction was already used for another payment.${owner !== q0.id ? contestedNote(await contest(owner, q0.id, txHash)) : ""}`, "used");
    }
    let t;
    try {
      t = await readMerchantDeposit({ rpc, txHash, senderId, merchantId, usdcToken, ...(txTimeoutMs ? { txTimeoutMs } : {}) });
    } catch (e) {
      if (!(e instanceof NearError)) throw e;
      return not(`It could not be read as a final transfer to ${merchantId} (${e.code}). Nothing was consumed; present it again once it is final to have it refunded.`, "unchecked");
    }
    if (t.blockTimeMs < q0.createdAt - skewMs) return not("It is also older than this quote. Nothing was consumed.", "not_consumed");
    // While it was read, the watcher may have made this very transfer the quote's payment.
    const paysIt = () => ledger.consumedBy(txHash) === q0.id;
    if (paysIt()) return null;
    q0 = ledger.getQuote(q0.id) ?? q0;
    if (q0.status === "paid" && q0.matchedByAmount && !overdue(q0) && t.actions === 1 && t.asset === assetOf(q0)
      && (t.asset !== "usdc" || t.tokenContract === q0.tokenContract)
      && t.amountYocto.toString() === q0.amountYocto && t.blockTimeMs <= q0.expiresAt) {
      const replaced = await replaceMatchedPayment(q0, t);
      if (replaced) return replaced;
      if (paysIt()) return null;
    }
    return refuseTransfer(q0, t, "duplicate_payment");
  }

  /**
   * The watcher matched a transfer to this quote by its amount alone; nobody
   * named this payment id for it. Before the run starts, the holder of the
   * payment id presents their own exact payment: that one pays, and the
   * matched transfer (for example someone else's mistyped amount) goes back
   * to its signer in full. Only the payment-id holder can do this by
   * presenting; the watcher does it only for a contested payment (discoveredCopy).
   */
  async function replaceMatchedPayment(q0, t) {
    const swapped = await swapPayment(q0, t, false);
    if (!swapped) return null;
    const { old, stray } = swapped;
    const rv = strayRefundView(stray);
    return { content: [{ type: "text", text: `Transaction ${t.txHash} pays this quote. Transaction ${old.txHash}, which had been matched to it by amount only, ` +
      `is ${rv.status === "sent" ? "refunded" : "being refunded"} in full to ${old.payer}.` }],
    structuredContent: { replacedPayment: { txHash: old.txHash, to: old.payer, refund: { status: rv.status, txHash: rv.txHash } } } };
  }

  /**
   * One atomic ledger write moves a paid, not yet running quote from its
   * amount-matched payment to `t`, and records the old transfer as unused,
   * owed back to its signer; then that refund is sent. Null if the quote
   * changed meanwhile (it started running, or another swap won).
   */
  async function swapPayment(q0, t, matchedByAmount) {
    // The caller decided on this payment; if it changed since, nothing is swapped.
    if (ledger.getQuote(q0.id)?.payTx !== q0.payTx) return null;
    q0 = ledger.getQuote(q0.id);
    const old = { txHash: q0.payTx, payer: q0.payer, asset: assetOf(q0), ...(q0.tokenContract && { tokenContract: q0.tokenContract }),
      amountYocto: BigInt(q0.paidYocto), blockTimeMs: q0.paidAtBlockMs };
    const record = { ...strayRecord(q0.contestedBy ? { id: q0.contestedBy } : q0, old, "unmatched_payment"),
      error: q0.contestedBy ? "This transfer was presented for another quote, and the quote whose amount it carries received its own payment."
        : "This transfer was matched to a quote by its amount, and that quote's holder paid it with their own transfer." };
    const done = ledger.replacePayment(q0.id, q0.payTx, t.txHash, {
      payer: t.payer, paidYocto: t.amountYocto.toString(), paidAtBlockMs: t.blockTimeMs, matchedByAmount, contestedBy: null,
    }, record);
    if (!done) return null;
    ledger.forgetPresentedPayment(t.txHash);
    ledger.forgetPresentedPayment(old.txHash);
    ev("paid", { paymentId: q0.id, tool: q0.tool, ok: true, from: t.payer, hash: t.txHash, replacesTx: old.txHash,
      ...amountFields(q0, done.quote.paidYocto) });
    log(`NEAR payment ${q0.id}: paid by ${matchedByAmount ? "its own exact transfer" : "presented transaction"} ${t.txHash}; returning ${old.txHash}, ` +
      `${q0.contestedBy ? "presented for another quote" : "matched by amount only"}`);
    return { old, stray: await refundStray(done.stray, old, "unmatched_payment") };
  }

  /** A paid quote waits for its bound call until this time; then the whole deposit goes back. */
  const runDeadline = (q) => Number.isSafeInteger(q.runBy) ? q.runBy : q.expiresAt + paidRunWindowMs;
  const overdue = (q) => pastRunDeadline(saleView(q), now());

  /* ---------------- pay → run → settle ---------------- */

  async function acceptPayment(q0, tx, sender, ctx = null, { receiptDiscovered = false, verifiedTransfer = null, contestedBy = null } = {}) {
    ledger.assertDurable();
    // Under the payment's lock: never run a paid quote after its deadline; refund the whole deposit.
    if (sale.recover(saleView(q0), { caller: "pay", now: now() }).kind === "abandon") {
      await sale.abandon(q0, salePort(q0));
      return null;
    }
    if (q0.status === "paid" || q0.status === "running" || FINAL.has(q0.status)) return null;
    if (tx == null && sender == null) {
      // Resuming with only _payment_id is the wallet-page flow. Before the
      // transfer is seen that is a retryable state, not a malformed call.
      const view = paymentView(q0.id);
      if (view.status !== "pending") return errResult(view.next, { payment: view });
      const monitor = publicBase ? ` Keep monitoring ${publicBase}/near/watch/${q0.id} (or poll ${publicBase}/near/status/${q0.id}?wait=1) until it reports status paid,`
        : " Keep monitoring this payment until it reports status paid,";
      return errResult(`Payment ${q0.id} has not been seen yet; nothing was charged. This call returns the result once the deposit is paid and does not wait for payment.` +
        `${monitor} then call again with the same arguments plus _payment_id. If you paid from your own wallet, add _payment_tx and _payment_sender.`,
      { payment: { ...view, retryable: true,
        ...(publicBase && { watchUrl: `${publicBase}/near/watch/${q0.id}`, statusUrl: `${publicBase}/near/status/${q0.id}` }) } });
    }
    if (typeof tx !== "string" || !tx.trim() || typeof sender !== "string" || !sender.trim()) {
      throw new GraphArgsError("the paying call needs _payment_tx (your transfer's transaction hash) and _payment_sender (the account you paid from) together with _payment_id");
    }
    const txHash = tx.trim(), senderId = sender.trim();
    try { base58Decode(txHash, 32); } catch { throw new GraphArgsError("_payment_tx must be a network transaction hash (base58, 32 bytes)"); }
    if (!isNearAccountId(senderId)) throw new GraphArgsError("_payment_sender must be a network account id, e.g. alice.testnet");

    const consumed = ledger.consumedBy(txHash);
    if (consumed?.startsWith("ns_") && ledger.getQuote(consumed)) return unusedResult(q0, ledger.getQuote(consumed));
    if (consumed && consumed !== q0.id) {
      return errResult("This transaction was already used for another payment. Send a new transfer for this quote, or ask for a new quote." +
        contestedNote(await contest(consumed, q0.id, txHash)));
    }
    if (ledger.hasUnattachedPayment(q0.id) && consumed !== q0.id) {
      return errResult("A transfer is already recorded for this quote. Confirm that original transaction or contact the operator. Do not pay again.");
    }

    const note = (s) => {
      if (ctx && typeof ctx.announce === "function") ctx.announce(s);
      else if (ctx && typeof ctx.report === "function") ctx.report(s);
    };
    note(`checking ${symbol(q0)} payment ${q0.id} on ${network}`);
    const tokenContract = assetOf(q0) === "usdc" ? q0.tokenContract : null;
    let t;
    try {
      if (verifiedTransfer && (verifiedTransfer.txHash !== txHash || (verifiedTransfer.tokenContract ?? null) !== tokenContract)) {
        throw new NearError("TX_MISMATCH", "The verified payment does not match this quote");
      }
      t = verifiedTransfer ?? await readPaymentTransfer({ rpc, txHash, senderId, merchantId, receiptDiscovered,
        tokenContract, ...(txTimeoutMs ? { txTimeoutMs } : {}) });
    } catch (e) {
      if (!(e instanceof NearError)) throw e;
      if (!verifiedTransfer && ["NOT_A_SINGLE_TRANSFER", "WRONG_RECEIVER"].includes(e.code)) {
        // Money that reached the merchant in a form this quote cannot take
        // (another asset, a look-alike token, several actions) is not kept.
        let unused = null;
        try {
          unused = await readMerchantDeposit({ rpc, txHash, senderId, merchantId, usdcToken, ...(txTimeoutMs ? { txTimeoutMs } : {}) });
        } catch (e2) { if (!(e2 instanceof NearError)) throw e2; }
        if (unused && unused.blockTimeMs >= q0.createdAt - skewMs) return refuseTransfer(q0, unused, "unmatched_payment");
      }
      const why = {
        TX_NOT_FOUND: `Transaction ${txHash} was not found as final on ${network}. If you just sent it, wait 3 seconds and call again (finality takes about 2-3 s; retry for up to 30 s). If it still fails, check that _payment_tx is the hash your wallet printed, that _payment_sender is the account that signed it, and that you paid on ${network}. Nothing was consumed.`,
        TX_NOT_FINAL: `Transaction ${txHash} is not final on ${network} yet — wait a few seconds and call again. Nothing was consumed.`,
        TX_FAILED: `Transaction ${txHash} did not prove a successful ${symbol(q0)} payment. Send a new transfer of exactly the quoted amount.`,
        NOT_A_SINGLE_TRANSFER: assetOf(q0) === "usdc" ? `Transaction ${txHash} must contain exactly one ft_transfer on the quoted USDC contract with the exact recipient and amount.`
          : `Transaction ${txHash} is not exactly one native NEAR transfer (one Transfer action, nothing else). Send a plain transfer of exactly the quoted amount.`,
        WRONG_RECEIVER: `Transaction ${txHash} does not pay ${merchantId}. Send exactly the quoted amount to ${merchantId}.`,
        TX_MISMATCH: "The network RPC returned a different transaction than the one asked for; try again.",
        RPC_UNAVAILABLE: "The network RPC could not be reached to check the payment; try again shortly. Nothing was consumed.",
      }[e.code] || `The payment could not be checked (${e.code}); try again. Nothing was consumed.`;
      return errResult(why);
    }
    if (t.blockTimeMs < q0.createdAt - skewMs) {
      return errResult(`Transaction ${txHash} is older than this quote, so it cannot pay for it. Send a new transfer of exactly the quoted amount.`);
    }

    const wrongAmount = t.amountYocto !== BigInt(q0.amountYocto);
    if (wrongAmount && consumed !== q0.id && openAmounts(assetOf(q0)).has(t.amountYocto.toString())) {
      // The transfer carries the exact amount of ANOTHER open quote: it belongs to
      // that quote's payer. Consuming it here would let anyone who sees a payment
      // on chain burn it against a free quote of their own, so it is left untouched.
      // Remember who presented it: if the watcher assigns it to that other quote by
      // its amount, that payment is contested and gives way to the quote's own exact
      // payment; it is refunded once no open quote can take it.
      if (!verifiedTransfer) ledger.notePresentedPayment(txHash, presentedClaim(q0, { ...t, asset: assetOf(q0) }));
      return errResult(`Transaction ${txHash} sent ${amountText(q0, t.amountYocto)} ${symbol(q0)}, the exact amount of a different quote, ` +
        `so it was not used for this one (which asks for ${amountText(q0, q0.amountYocto)} ${symbol(q0)}). ${LEFT_FOR_ITS_QUOTE}`);
    }

    const reject = wrongAmount ? "wrong_amount" : t.blockTimeMs > q0.expiresAt ? "late_payment" : null;
    const paidFields = { payer: t.payer, paidYocto: t.amountYocto.toString(), paidAtBlockMs: t.blockTimeMs };
    const outcome = reject ? {
      status: "rejected", outcome: reject, finishedAt: now(),
      error: wrongAmount ? `The quote asked for exactly ${amountText(q0, q0.amountYocto)} ${symbol(q0)}.`
        : `The quote expired at ${new Date(q0.expiresAt).toISOString()}.`,
    } : { status: "paid", runBy: Math.max(now(), q0.expiresAt) + paidRunWindowMs,
      ...(verifiedTransfer && { matchedByAmount: true, ...(contestedBy && { contestedBy }) }) };
    const q = ledger.recordPayment(q0.id, txHash, { ...paidFields, ...outcome });
    if (!q) {
      if (!ledger.getQuote(q0.id)) {
        return errResult("This quote expired while the transfer was being checked. Nothing was consumed; contact the operator if you already paid.");
      }
      return errResult("This transaction was already used for another payment. Send a new transfer for this quote, or ask for a new quote.");
    }
    ledger.forgetPresentedPayment(txHash);
    if (reject) {
      ev("paid", { paymentId: q.id, tool: q.tool, ok: false, outcome: reject, from: t.payer, amountYocto: paidFields.paidYocto, hash: txHash });
      const rf = await refundFor(q, t.payer, t.amountYocto, reject);
      return replay(ledger.updateQuote(q.id, refundReference(rf)));
    }
    ev("paid", { paymentId: q.id, tool: q.tool, ok: true, from: t.payer, amountYocto: paidFields.paidYocto, hash: txHash });
    return null;
  }

  /** Public payment state contains no workflow inputs or result text. */
  function paymentView(id) {
    ledger.assertDurable();
    const q = ledger.getQuote(id);
    if (!q || q.stray) return null;
    const status = q.status === "pending" && now() > q.expiresAt ? "expired" : q.status;
    const paid = status === "paid" || status === "running" || status === "settled";
    const checkingPayment = status === "expired" && !q.payTx
      && (ledger.paymentWatchCoverage() <= q.expiresAt || ledger.hasUnattachedPayment(id));
    let next = "Review this payment's receipt for its outcome and refund status.";
    if (status === "expired") next = checkingPayment
      ? "The quote expired while the watcher was checking for payments. Keep monitoring this quote or confirm the original transfer if you already paid."
      : "If you already paid, confirm the original transaction on this quote. Otherwise ask for a fresh quote.";
    else if (status === "pending") next = "Pay this deposit in your wallet; keep monitoring until payment is confirmed.";
    else if (paid) next = `Payment confirmed. Call ${q.resumeTool || q.tool} now with the original arguments plus _payment_id: "${q.id}" to receive the result. Do not pay again.` +
      (status === "paid" ? ` If it is not started by ${new Date(runDeadline(q)).toISOString()}, the whole deposit is refunded automatically.` : "");
    const workflow = q.workflow ?? workflows.get(id);
    return {
      paymentId: q.id, tool: q.resumeTool || q.tool, network, payTo: merchantId,
      ...(assetOf(q) === "usdc" ? amountFields(q, q.amountYocto) : { amountYocto: q.amountYocto, amountNear: formatYoctoAsNear(BigInt(q.amountYocto)) }),
      depositUsd: q.depositUsd, expiresAt: new Date(q.expiresAt).toISOString(), status,
      ...(status === "paid" && { runBy: new Date(runDeadline(q)).toISOString() }),
      done: status !== "pending" && !checkingPayment,
      ...(checkingPayment && { checkingPayment: true }),
      ...(workflow && { workflow }),
      next,
      ...(q.payTx ? { txHash: q.payTx } : {}),
      ...(FINAL.has(status) ? { receipt: receiptFor(q).structured.receipt } : {}),
    };
  }

  /** A wallet confirms a deposit; only the original bound MCP call can run it. */
  async function confirmPayment(id, tx, sender) {
    return withLock(id, async () => {
      const q = ledger.getQuote(id);
      if (!q || q.stray) return { error: "Unknown payment id. Ask your agent for a fresh quote." };
      try {
        // A second transaction for a quote that already has its payment is not used; say so.
        const unused = await presentedExtra(q, tx, sender);
        const refused = unused ?? await acceptPayment(q, tx, sender);
        const view = paymentView(id);
        return refused?.isError
          ? { ...view, error: refused.content.map((c) => c.text || "").join("\n"),
            ...(refused.structuredContent?.unusedPayment && { unusedPayment: refused.structuredContent.unusedPayment }) }
          : view;
      } catch (e) {
        if (e instanceof GraphArgsError) return { ...paymentView(id), error: e.message };
        throw e;
      }
    });
  }

  function pendingQuotes() {
    const t = now();
    const coverage = ledger.paymentWatchCoverage();
    return ledger.quotes().filter(q => holdsNearQuoteAmount(q, t, expiredRetainMs, coverage) || ledger.hasUnattachedPayment(q.id)
      || watchesDuplicates(q, t));
  }

  async function confirmDiscoveredPayment(id, txHash, senderId, verifiedTransfer = null, contestedBy = null) {
    return withLock(id, async () => {
      const q = ledger.getQuote(id);
      // Reuse a FINAL proof only after this private watcher has found the
      // matching quote. An older unattached claim still needs that proof.
      const result = q && await acceptPayment(q, txHash, senderId, null, { receiptDiscovered: true, verifiedTransfer, contestedBy });
      const current = ledger.getQuote(id);
      // While this waited for the lock, another call recorded a different
      // payment for the quote. This transfer is then a second copy: never dropped.
      if (verifiedTransfer && current?.payTx && current.payTx !== txHash && !ledger.consumedBy(txHash)) {
        await discoveredCopy(current, { ...verifiedTransfer, asset: verifiedTransfer.asset || "near", actions: 1 }, contestedBy);
        return;
      }
      if (!q || (result?.isError && !current?.payTx)) {
        throw new NearError("WATCH_CONFIRM_FAILED", "The discovered payment could not yet be confirmed");
      }
    });
  }

  /**
   * The watcher found another exact transfer for a quote that already has its
   * payment. It is never dropped. While that quote waits for its run and its
   * payment was matched by amount alone, the transfer may be the holder's own:
   * it replaces a payment someone presented for another quote (contested), and
   * otherwise waits, recorded, until the run starts (the recovery sweep then
   * returns it). Everything else goes back to its signer in full. Each step is
   * atomic on the hashes, so no lock on that quote (whose run may be in
   * progress) is needed and the watcher never waits for a run.
   */
  async function discoveredCopy(paid, t, contestedBy) {
    if (!contestedBy && paid.status === "paid" && paid.matchedByAmount && !overdue(paid)) {
      if (paid.contestedBy && t.blockTimeMs <= paid.expiresAt && await swapPayment(paid, t, true)) return;
      if (ledger.notePresentedPayment(t.txHash, { ...presentedClaim(paid, t), seen: true }) || ledger.presentedPayment(t.txHash)) return;
    }
    // Presented for another quote, so it cannot be this quote's own payment.
    await returnUnusedTransfer(contestedBy ? { id: contestedBy } : paid, t, contestedBy ? "unmatched_payment" : "duplicate_payment");
  }

  /** Discovered receipts are only hints: verify FINAL, then match an exact quote. */
  async function observeTransfer(txHash, senderId) {
    // The merchant's own transactions (refunds, payouts, sweeps) are never a
    // customer's payment (readMerchantDeposit refuses them), and each one the
    // watcher saw cost up to three transaction lookups before that was found.
    // A transfer someone presents is read in full as before (acceptPayment).
    if (senderId === merchantId) return;
    const claimed = ledger.consumedBy(txHash);
    if (claimed) {
      if (ledger.hasUnattachedPayment(claimed)) await confirmDiscoveredPayment(claimed, txHash, senderId);
      return;
    }
    let transfer;
    try {
      transfer = await readPaymentTransfer({ rpc, txHash, senderId, merchantId, receiptDiscovered: true,
        ...(txTimeoutMs ? { txTimeoutMs } : {}) });
    } catch (e) {
      if (["NOT_A_SINGLE_TRANSFER", "WRONG_RECEIVER"].includes(e.code)) {
        if (usdcToken && pendingQuotes().some((q) => q.asset === "usdc")) {
          try {
            transfer = await readPaymentTransfer({ rpc, txHash, senderId, merchantId, tokenContract: usdcToken,
              receiptDiscovered: true, ...(txTimeoutMs ? { txTimeoutMs } : {}) });
          }
          catch (ftError) {
            if (ftError.code === "TX_FAILED") return;
            if (!["NOT_A_SINGLE_TRANSFER", "WRONG_RECEIVER"].includes(ftError.code)) throw ftError;
          }
        }
      } else if (e.code === "TX_FAILED") return;
      else throw e;
    }
    if (!transfer) return observeBatch(txHash, senderId);
    const asset = transfer.asset || "near";
    const matches = pendingQuotes().filter((q) => assetOf(q) === asset && q.amountYocto === transfer.amountYocto.toString()
      && transfer.blockTimeMs >= q.createdAt && transfer.blockTimeMs <= watchedUntil(q));
    const q = matches.find((m) => !m.payTx);
    // Someone presented this transfer with another payment id. Anyone can do
    // that with any transfer they see on chain, so it does not keep the
    // transfer from the quote whose exact amount it carries (that would let
    // anyone block an honest wallet payment for free). The payment is only
    // marked contested, and that quote's own exact payment replaces it.
    const presented = ledger.presentedPayment(txHash);
    const contestedBy = presented && !presented.seen && presented.paymentId !== q?.id ? presented.paymentId : null;
    if (q) {
      if (!ledger.hasUnattachedPayment(q.id)) await confirmDiscoveredPayment(q.id, txHash, senderId, transfer, contestedBy);
      return;
    }
    // A second copy of the exact amount of a quote that already has its payment.
    const paid = matches.find((m) => m.payTx !== txHash);
    if (paid) await discoveredCopy(paid, { ...transfer, asset, actions: 1 }, contestedBy);
  }

  /** Several native transfers that add up to a quote's exact amount were meant for it: return them. */
  async function observeBatch(txHash, senderId) {
    let t;
    try {
      t = await readMerchantDeposit({ rpc, txHash, senderId, merchantId, usdcToken, receiptDiscovered: true,
        ...(txTimeoutMs ? { txTimeoutMs } : {}) });
    } catch (e) {
      if (["NOT_A_SINGLE_TRANSFER", "WRONG_RECEIVER", "TX_FAILED"].includes(e.code)) return;
      throw e;
    }
    if (t.actions === 1 || t.asset === "token") return;
    const q = pendingQuotes().find((q) => assetOf(q) === t.asset && q.amountYocto === t.amountYocto.toString()
      && t.blockTimeMs >= q.createdAt && t.blockTimeMs <= watchedUntil(q));
    if (q) await returnUnusedTransfer(q, t, "unmatched_payment");
  }

  function waitForPayment(id, timeoutMs = 25_000, { signal, previous } = {}) {
    const view = paymentView(id);
    if (signal?.aborted || !view || view.done) return Promise.resolve();
    return waitForUpdate(id, timeoutMs, { signal, previous });
  }

  function waitForUpdate(id, timeoutMs = 25_000, { signal, previous } = {}) {
    if (signal?.aborted || previous != null && JSON.stringify(paymentView(id)) !== previous) return Promise.resolve();
    return new Promise((resolve) => {
      const set = waiters.get(id) || new Set();
      waiters.set(id, set);
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        set.delete(done);
        if (!set.size) waiters.delete(id);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      set.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  async function pay(registry, { name, args, paymentId, tx, sender, ctx, tool }) {
    const q0 = ledger.getQuote(paymentId);
    if (!q0 || q0.stray) return errResult(`Unknown or expired payment id "${paymentId}" — call again without _payment_id and explicitly select your intended payment asset for a fresh quote.`);
    if (q0.tool !== name || !argsMatch(q0.argsHash, name, args)) {
      return errResult(`payment ${q0.id} was issued for a different call (tool/arguments changed) — ` +
        `call again without _payment_id and with _pay_with: "${assetOf(q0)}" to get a quote for these arguments.`);
    }
    // A second transaction for a quote that already has its payment is never
    // used for it. Answer for the quote as usual and say what became of it.
    const unused = await presentedExtra(q0, tx, sender);
    if (unused) return withNotice(await pay(registry, { name, args, paymentId, ctx, tool }), unused);
    if (FINAL.has(q0.status)) return replay(q0);
    const action = sale.recover(saleView(q0), { caller: "pay", now: now() });
    // Under this payment's lock no other call is running it, so a recorded
    // settlement only lost its last steps to an error: finish them now
    // instead of waiting for a restart. Never runs the workflow again.
    // (A paid quote past its run deadline is abandoned in acceptPayment below.)
    if (action.kind === "finish") return completeSettlement(q0);
    if (action.kind === "busy") {
      return errResult(`payment ${q0.id} is still being processed — call again in a moment with the same arguments.`);
    }
    if (!tx && !sender && now() > q0.expiresAt) {
      const view = paymentView(q0.id);
      if (view.checkingPayment) return errResult(view.next, { payment: view });
    }

    const refused = await acceptPayment(q0, tx, sender, ctx);
    if (refused) return refused;
    const q = ledger.getQuote(q0.id);
    if (FINAL.has(q.status)) return replay(q);
    // The sale from here: the checks against the quote, the run, the settlement
    // or the refund, and the answer (src/sale/workflow-sale.mjs run()).
    return sale.run(q, { registry, name, args, tool }, salePort(q), ctx);
  }

  /** A recorded settlement whose last steps an error interrupted, finished in this process. */
  const completeSettlement = (q) => sale.finish(q, salePort(q));

  /**
   * What an exact-1 record is settled from, in the sale's names: the cap
   * (capYocto, or derived from capNano at the locked pair if it is missing),
   * E and the lines. Never throws: a field an odd record lacks or cannot be
   * read from is null, and the sale refuses to run such a record
   * (QUOTE_UNREADABLE) instead of this server failing to start or sweep.
   */
  function exactView(q) {
    const nano = (v) => { try { return parseUsdNano(v); } catch { return null; } };
    const capNano = nano(q.depositUsd);
    let capAtomic = null;
    if (typeof q.capYocto === "string" && /^[0-9]{1,40}$/.test(q.capYocto)) capAtomic = BigInt(q.capYocto);
    else if (capNano != null) {
      try { capAtomic = atomicOfNano(capNano, { usdNano: q.rate?.usdNano, atomic: q.rate?.yocto }); } catch { capAtomic = null; }
    }
    return { capNano, estimateNano: nano(q.estimatedCostUsd), lines: linesOfItems(q.items), capAtomic };
  }

  /**
   * A quote record in the sale's names (the RailPort's read). Reads only; never
   * throws, whatever an old or odd record lacks. Amounts stay the record's
   * integer strings; the sale converts them where it uses them.
   */
  function saleView(q) {
    const usdc = assetOf(q) === "usdc";
    return {
      id: q.id, status: q.status, terms: q.terms ?? TERMS.LEGACY,
      paidAtomic: q.paidYocto, baseAtomic: q.depositBaseYocto,
      // Exact-1: the cap the record stores (derived from capNano at the locked pair if it is missing), E and the lines.
      ...(q.terms === TERMS.EXACT && exactView(q)),
      depositUsd: q.depositUsd, estimatedCostUsd: q.estimatedCostUsd,
      pair: { usdNano: q.rate?.usdNano, atomic: q.rate?.yocto }, xnoUsd: q.rate?.xnoUsd,
      // NEAR deposits are whole 1e18-yocto steps; USDC deposits any micro-unit, and returns change down to 1.
      grid: usdc ? 1n : DUST_STEP_YOCTO, minRefundAtomic: usdc ? 1n : null,
      author: q.author ?? null,
      bound: q.boundGraphHash != null, boundGraphHash: q.boundGraphHash, catalogDefaults: q.catalogDefaults,
      savedWorkflowKey: q.savedWorkflowKey,
      // A creator-hosted workflow (run_workflow, kept as resumeTool) or an operator's saved tool keeps
      // its recipe private: a failed run returns only its finished outputs, never its other steps'.
      deliver: sinksOnlySource(q) ? "sinks" : "all",
      // A settlement with no kind is a success (every one recorded before failed_partial existed).
      settlement: q.settlement ? { refundAtomic: q.settlement.refundYocto, kind: q.settlement.kind === "failed_partial" ? "failed_partial" : "success" } : null,
      finishedAt: q.finishedAt, outcome: q.outcome, refundId: q.refundId, refundWaived: q.refundWaived, stray: q.stray,
      runBy: runDeadline(q), expiresAt: q.expiresAt,
    };
  }

  /**
   * The NEAR RailPort over one quote record: how the sale writes this ledger
   * record, sends its money back and answers the caller. One per paid sale,
   * used under the payment's lock. The record it holds is the one its last
   * write returned, as the sale's own is.
   */
  function salePort(record) {
    let q = record;
    return {
      read: saleView,
      persist(patch) { q = ledger.updateQuote(q.id, patch); return q; },
      ready: refundFunding ? () => refundFunding.run(assetOf(q)) : null,
      retryable: () => errResult("Your payment is verified. The run is paused while the operator restores NEAR refund funding. Retry this same payment id; no model work was started and no new payment is needed.",
        { payment: { paymentId: q.id, status: "paid", retryable: true, code: "NEAR_FUNDING_UNAVAILABLE" } }),
      // The Nano wallet funds the model provider (wallet mode) or holds a creator payout.
      fund: fundRun && (providerUsesWallet || q.author) ? {
        checkEstimate: providerUsesWallet,
        budget: (rec, budgetUsd) => nearRunFundingBudget(rec, { providerUsesWallet, ...(budgetUsd ? { budgetUsd } : {}) }),
        run: fundRun,
        // Only when the wallet pays the provider: a step with no invoice debited was not billed,
        // and an invoice the budget refused stopped the run at its quote's limit.
        ...(providerUsesWallet && fundDebited && { debited: fundDebited }),
        ...(providerUsesWallet && fundOverBudget && { overBudget: fundOverBudget }),
      } : null,
      storeText: (parts) => resultStore.store(q.id, parts),
      // The change goes out with the "change" event (settled below); every other refund announces itself.
      send: ({ reason, amountAtomic }) => reason === "change"
        ? refunder.refund({ paymentId: q.id, to: q.payer, amountYocto: amountAtomic, reason, ...refundAsset(q) })
        : refundFor(q, q.payer, amountAtomic, reason),
      refundFields: refundReference,
      settlementFields(s, { res, body, resultRef, partial }) {
        if (s.kind === "failed_partial") {
          // Exact-1, a run that failed after billable steps ran (design D3): the model cost of
          // those steps, no fee, no creator payout; what they produced is in the result store
          // (partial.resultRef), and the step the quote's limit stopped is kept with the steps.
          return {
            // A workflow that returns only its finished outputs keeps which ones it returned (by step id).
            partial: { count: partial.count, ...(partial.resultRef && { resultRef: partial.resultRef }),
              ...(Array.isArray(partial.outputs) && { outputs: partial.outputs }) },
            settlement: {
              kind: "failed_partial", terms: TERMS.EXACT, costUsd: Number(usdOfNano(s.meteredNano)), meteredUsd: usdOfNano(s.meteredNano),
              exact: s.exact !== false, modelPayment, billedAs: "metered", reportedUsd: s.reportedUsd,
              costYocto: s.costAtomic.toString(), feeYocto: "0",
              chargedYocto: s.chargedAtomic.toString(), refundYocto: s.refundAtomic.toString(), foldedYocto: s.foldedAtomic.toString(),
              capped: s.capped, nodes: compactNodes(s.nodes), ...(s.limitHit && { limitHit: { nodeId: s.limitHit.nodeId } }),
            },
          };
        }
        // Media-only links use the legacy result field.
        const persisted = res.textOutput ? null : { content: (body.content || []).filter((c) => c && c.type === "text") };
        return {
          result: persisted,
          ...(resultRef && { resultRef, finishedAt: resultRef.expiresAt - SETTLED_NEAR_QUOTE_RETENTION_MS }),
          settlement: s.terms === TERMS.EXACT ? {
            // Exact-1: charged from the meter (src/sale/meter.mjs), each step on its evidence.
            terms: TERMS.EXACT, costUsd: Number(usdOfNano(s.meteredNano)), meteredUsd: usdOfNano(s.meteredNano), exact: s.exact !== false,
            modelPayment, billedAs: "metered", reportedUsd: s.reportedUsd,
            costYocto: s.costAtomic.toString(), feeYocto: s.feeAtomic.toString(),
            chargedYocto: s.chargedAtomic.toString(), refundYocto: s.refundAtomic.toString(), foldedYocto: s.foldedAtomic.toString(),
            capped: s.capped, nodes: compactNodes(s.nodes),
            ...(s.authorPayoutRaw > 0n ? { authorPayout: { to: q.author, amountRaw: s.authorPayoutRaw.toString() } } : {}),
          } : {
            costUsd: s.costUsd, exact: s.exact,
            modelPayment,
            billedAs: s.billedAs, reportedUsd: s.reportedUsd,
            costYocto: s.costAtomic.toString(), feeYocto: s.feeAtomic.toString(),
            chargedYocto: s.chargedAtomic.toString(), refundYocto: s.refundAtomic.toString(), foldedYocto: s.foldedAtomic.toString(),
            ...(s.authorPayoutRaw > 0n ? { authorPayout: { to: q.author, amountRaw: s.authorPayoutRaw.toString() } } : {}),
          },
        };
      },
      progress: {
        workflow(state) { workflows.set(q.id, state); changed(q.id); },
        finished: () => finishedWorkflow(q.id),
        clear() { workflows.delete(q.id); },
      },
      remember(body) { results.set(q.id, body); },
      payout: ensureAuthorPayout,
      pending: settlementPending,
      settled(rec, rf, body) {
        // A failed_partial settlement's refund announced itself ("refund", reason run_failed); this records its charge.
        const failedPartial = rec.outcome === "failed_partial";
        ev(failedPartial ? "failed_partial" : "change", { paymentId: rec.id, tool: rec.tool, to: rec.payer, costUsd: rec.settlement.costUsd,
          chargedYocto: rec.settlement.chargedYocto, refundYocto: rec.settlement.refundYocto, status: rf.status, hash: rf.txHash || null,
          ...accounting(rec) });
        if (failedPartial) {
          if (!body) log(`NEAR payment ${rec.id}: failed run settled after an interrupted settlement`);
          return partialResult(rec, body);
        }
        if (body) return withReceipt(rec, body);
        log(`NEAR payment ${rec.id}: settled after an interrupted settlement`);
        return replay(rec);
      },
      answer: replay,
      note(text) { log(`NEAR payment ${q.id}: ${text}`); },
    };
  }

  /**
   * The run finished and its charge is recorded; only the payout intent, the
   * change refund or the final status is missing. The next paying call or the
   * recovery sweep finishes it in this process. A ledger that can no longer be
   * written pauses checkout instead.
   */
  function settlementPending(q, e) {
    if (e?.code === "STATE_DURABILITY_UNCERTAIN") throw e;
    // A failed run's settlement (failed_partial) never says the run finished.
    const failedPartial = q.settlement?.kind === "failed_partial";
    log(`NEAR payment ${q.id}: ${failedPartial ? "failed" : "settled"} run is waiting for its last steps (${e?.code || "error"}); retrying in this process`);
    return errResult(failedPartial ? (sinksOnlySource(q) ? PARTIAL_PENDING_SINKS : PARTIAL_PENDING)
      : `Your run finished and its charge is recorded. The refund of the unused deposit is being finalized: call again with the same arguments and _payment_id to receive the result and receipt. Do not pay again.`,
      { payment: { paymentId: q.id, status: "running", retryable: true } });
  }

  /** Say that a presented transaction was not used, beside the quote's own answer. */
  function withNotice(result, unused) {
    return { ...result, content: [...(result.content || []), ...unused.content],
      structuredContent: { ...(result.structuredContent || {}), ...unused.structuredContent } };
  }

  /* ---------------- startup recovery ---------------- */

  /**
   * Presented transfers that no open quote can take any more go back to their
   * signers. A held copy replaces its quote's payment once that payment is
   * contested (for example after a restart between the two steps).
   */
  async function resolvePresentedPayments() {
    for (const claim of ledger.presentedPayments()) {
      if (ledger.consumedBy(claim.txHash)) {
        ledger.forgetPresentedPayment(claim.txHash);
        continue;
      }
      const held = ledger.getQuote(claim.paymentId);
      if (claim.seen && held?.status === "paid" && held.matchedByAmount && !overdue(held)) {
        if (held.contestedBy && claim.blockTimeMs <= held.expiresAt) await swapPayment(held, claimedTransfer(claim), true);
        continue;
      }
      if (!claim.seen && openAmounts(claim.asset).has(claim.amountYocto)) continue;
      await returnUnusedTransfer(held ?? { id: claim.paymentId }, claimedTransfer(claim), claim.seen ? "duplicate_payment" : "unmatched_payment");
    }
  }

  /**
   * Recovery while the server runs, about once a minute: refund a paid quote
   * whose bound call did not come before its run deadline, finish a recorded
   * settlement or an owed refund that an error interrupted, and return
   * presented transfers no open quote can take. A quote with a call in
   * progress is left alone. Never runs a workflow; every step is idempotent.
   */
  async function sweep() {
    ledger.assertDurable();
    for (const q of ledger.quotes()) {
      if (locks.has(q.id)) continue;
      // One record that cannot be read or recovered never stops the others'.
      try {
        if (sale.recover(saleView(q), { caller: "sweep", now: now() }).kind === "none") continue;
        await withLock(q.id, async () => {
          const current = ledger.getQuote(q.id);
          if (!current) return;
          const action = sale.recover(saleView(current), { caller: "sweep", now: now() });
          if (action.kind === "abandon") await sale.abandon(current, salePort(current));
          else if (action.kind === "finish") await completeSettlement(current);
          else if (action.kind === "owe_refund") await sale.oweRefund(current, salePort(current), action.reason);
        });
      } catch (e) {
        if (e?.code === "STATE_DURABILITY_UNCERTAIN") throw e;
        log(`NEAR payment ${q.id}: recovery will retry (${e?.code || "error"})`);
      }
    }
    await resolvePresentedPayments();
  }

  async function resume() {
    if (!authorPayouts && ledger.payouts().some(p => p.status !== "sent")) throw new Error("Nano creator payouts are owed; configure the original Nano wallet before resuming");
    const t = now();
    for (const q of ledger.quotes()) {
      if (q.asset != null && !["near", "usdc"].includes(q.asset)) throw new NearError("STATE_UNREADABLE", "A stored quote has an unknown asset");
      if (q.asset === "usdc" && q.tokenContract !== usdcToken) throw new NearError("STATE_MISMATCH", "A stored USDC quote belongs to a different token contract");
      const action = sale.recover(saleView(q), { caller: "resume", now: now(), startedAt: t });
      if (action.kind === "finish") {
        // The run was settled (or, failed_partial, settled for the steps that ran); only the refund
        // intent and the final status may be missing. complete() ends each on its own kind.
        await sale.complete(q, salePort(q));
        log(`NEAR payment ${q.id}: ${q.settlement?.kind === "failed_partial" ? "failed run settled" : "settled"} after a restart`);
      } else if (action.kind === "interrupted") {
        await sale.interrupt(q, salePort(q), { at: t });
      } else if (action.kind === "owe_refund") {
        // Stopped between recording the outcome and recording the refund: owe it now.
        await sale.oweRefund(q, salePort(q), action.reason);
      } else if (action.kind === "abandon") {
        await sale.abandon(q, salePort(q));
      } else if (action.kind === "expire") {
        sale.expire(q, salePort(q));
      } else if (action.kind === "payout") {
        ensureAuthorPayout(q);
      }
    }
    await resolvePresentedPayments();
    await refunder.resume();
    await authorPayouts?.resume();
    ledger.prune({ unpaidRetainMs: expiredRetainMs });
    pruneResults();
  }

  /* ---------------- registry wrapper ---------------- */

  /** run_noodle / price_noodle argument descriptions as this paid server applies them. */
  function nearGraphProps(props) {
    const out = { ...props };
    if (usdcEnabled) out._pay_with = { type: "string", enum: ["near", "usdc"], description: "Payment asset on NEAR. Default near; choose usdc for a USDC quote. The quoted asset also determines the refund asset." };
    if (out.url) out.url = { ...out.url, description: "A full nanoodle share link with its #g=, #j= or #a= fragment (short links are refused here). Pass url OR graph." };
    if (out.inputs) {
      out.inputs = {
        ...out.inputs,
        description: 'Text inputs keyed by input name, e.g. { "Idea": "a lighthouse at dawn" }; this paid server accepts no media inputs. Omit to use the graph\'s saved text.',
      };
    }
    return out;
  }

  function wrapRegistry(registry) {
    const paidSaved = [];
    for (const t of registry.tools) {
      if (!t.wf || t.builtin || t.humanize) continue;
      const c = checkGraphSafety(t.wf.graph, { limits: L });
      if (c.ok) paidSaved.push(t.name);
      else log(`NEAR mode: not offering ${t.name}: ${c.refusals[0].message}`);
    }
    const savedSet = new Set(paidSaved);
    const paidNames = new Set([RUN_NOODLE, ...paidSaved]);
    const offeredNames = new Set([...paidNames, PRICE_NOODLE_NAME, NOODLE_GUIDE_NAME]);
    const paidLine = `paid in ${usdcEnabled ? "NEAR or USDC" : "NEAR"} on ${network}: a deposit is held up front, you are charged the actual model cost + 20% service fee, ` +
      "and the rest is refunded automatically — call price_noodle first for the itemized estimate";

    const listTools = () => registry.listTools()
      .filter((t) => offeredNames.has(t.name))
      .map((t) => {
        if (t.name === PRICE_NOODLE_NAME) return { ...t, inputSchema: { ...t.inputSchema, properties: nearGraphProps(t.inputSchema.properties || {}) } };
        if (!paidNames.has(t.name)) return t;
        let description = t.description.replace(/every call spends real credit from [^;.]+/, paidLine);
        let props = { ...(t.inputSchema.properties || {}) };
        if (t.name === RUN_NOODLE) {
          description = description.replace(/ Direct share links decode locally;.*$/, "").replace(", or a da.gd/TinyURL short link to one", "") +
            " This paid server refuses short links, media inputs and node types it cannot price (see noodle_guide).";
          props = nearGraphProps(props);
        }
        return {
          ...t,
          description,
          inputSchema: {
            ...t.inputSchema,
            properties: {
              ...props,
              ...(usdcEnabled ? { _pay_with: { type: "string", enum: ["near", "usdc"], description: "Choose the payment asset. Default near; usdc pays and refunds Circle-issued USDC on NEAR." } } : {}),
              _payment_id: {
                type: "string",
                description: "The paymentId from this tool's quote. After the pay page confirms payment, repeat the original arguments plus this id. Agents paying directly also supply _payment_tx and _payment_sender.",
              },
              _payment_tx: {
                type: "string",
                description: "Hash (base58) of the exact quoted payment: one native Transfer for NEAR, or one ft_transfer on the quoted token contract for USDC.",
              },
              _payment_sender: {
                type: "string",
                description: "The NEAR account you paid from. It locates the transaction; the refund goes to the transaction's signer.",
              },
            },
          },
        };
      });

    async function callTool(params, ctx = null) {
      if (params == null || typeof params !== "object" || Array.isArray(params)) return registry.callTool(params);
      const name = params.name;
      if (name === NOODLE_GUIDE_NAME) return registry.callTool(params);
      const rawArgs = params.arguments == null ? {} : params.arguments;
      if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) throw new ParamsError("tools/call arguments must be an object");
      try {
        // A creator-hosted workflow's price_workflow (hosted-workflows.mjs names it as ctx.paymentTool) prices a recipe that is not the caller's.
        if (name === PRICE_NOODLE_NAME) return await priceNear(rawArgs, { sinksOnly: /^[a-zA-Z0-9_-]{1,64}$/.test(ctx?.paymentTool || "") });
        if (!paidNames.has(name)) {
          throw new ParamsError(`unknown tool "${name}" — available: ${[...offeredNames].join(", ")}`);
        }
        const { _payment_id, _payment_tx, _payment_sender, _pay_with, ...args } = rawArgs;
        if (_pay_with != null && !["near", "usdc"].includes(_pay_with)) throw new GraphArgsError("_pay_with must be near or usdc");
        const tool = savedSet.has(name) ? registry.tools.find((x) => x.name === name) : null;
        if (_payment_id == null) {
          if (_payment_tx != null || _payment_sender != null) {
            throw new GraphArgsError("_payment_tx and _payment_sender go with _payment_id: call without all three to get a quote first");
          }
          // Once many quote requests are in progress, one client's (for IPv6, one
          // /48's) are capped too, so it cannot crowd the others out on its own;
          // the fair line in quote() lets them through to admission in turn.
          const client = typeof ctx?.client === "string" && ctx.client ? ctx.client : null;
          const scope = quoteScopes(client).at(-1)?.key ?? null;
          if (scope != null && quoteRequests >= NEAR_QUOTE_REQUESTS_BUSY && (clientRequests.get(scope) || 0) >= MAX_NEAR_QUOTE_REQUESTS_PER_CLIENT) {
            return errResult(REQUESTS_FROM_CLIENT);
          }
          quoteRequests++;
          if (scope != null) clientRequests.set(scope, (clientRequests.get(scope) || 0) + 1);
          try {
            return await quote(registry, name, args, tool, _pay_with || "near", /^[a-zA-Z0-9_-]{1,64}$/.test(ctx?.paymentTool || "") ? ctx.paymentTool : null, client);
          } finally {
            quoteRequests--;
            if (scope != null) {
              const left = clientRequests.get(scope) - 1;
              if (left > 0) clientRequests.set(scope, left); else clientRequests.delete(scope);
            }
          }
        }
        const paymentId = String(_payment_id);
        const existing = ledger.getQuote(paymentId);
        if (_pay_with != null && existing && _pay_with !== assetOf(existing)) throw new GraphArgsError("The payment asset cannot change after quoting. Resume with the quoted asset or omit _pay_with.");
        return await withLock(paymentId, () => pay(registry, {
          name, args, paymentId, tx: _payment_tx, sender: _payment_sender, ctx, tool,
        }));
      } catch (e) {
        if (e instanceof GraphRefusedError) return refusedResult(e.refusals);
        if (e?.code === "STATE_DURABILITY_UNCERTAIN") {
          return errResult("NEAR checkout is paused while the ledger is recovered. Keep your original payment ID and transaction details.");
        }
        throw e;
      }
    }

    // Which names this gate sells and which only it offers (the dual-rail router reads these).
    return { listTools, callTool: maintenance ? (params, ctx) => maintenance.run(() => callTool(params, ctx)) : callTool, sells: (n) => paidNames.has(n), nearOnly: new Set([RUN_NOODLE, PRICE_NOODLE_NAME, NOODLE_GUIDE_NAME]),
      assets: new Set(["near", ...(usdcEnabled ? ["usdc"] : [])]) };
  }

  return { wrapRegistry, resume: maintenance ? () => maintenance.run(resume, "background") : resume, authorPayouts,
    pruneResults,
    sweep: maintenance ? () => maintenance.run(sweep, "background") : sweep,
    fundingLiabilitiesRaw: context => nearCreatorLiabilities({ quotes: ledger.quotes(), payouts: ledger.payouts() }, context),
    quote: paymentView,
    confirmPayment: maintenance ? (...args) => maintenance.run(() => confirmPayment(...args)) : confirmPayment,
    observeTransfer: maintenance ? (...args) => maintenance.run(() => observeTransfer(...args), "background") : observeTransfer,
    waitForPayment, waitForUpdate, pendingQuotes,
    // The private payment URL is also the capability to read this paid result.
    // This getter never runs a workflow, accepts payment or changes settlement.
    result(id) { const q = ledger.getQuote(id); return q && !q.stray && FINAL.has(q.status) ? replay(q) : null; },
  };
}
