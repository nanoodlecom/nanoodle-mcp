/**
 * x402 charge gate — sell tool calls for Nano (XNO), no accounts anywhere.
 *
 * Flow (mirrors NanoGPT's own x402 shape, adapted to MCP's in-band tool results):
 *   1. tools/call without `_payment_id` → a payment-required result: price, a
 *      pay-page link (QR), the exact raw amount, and agent-directed instructions.
 *   2. The caller pays the EXACT amount to the gate's wallet address. Nano has
 *      no payment memo, so each quote's amount carries a random tag in whole
 *      1e-8 XNO steps that makes it unique among retained quotes — the amount
 *      IS the memo, and it survives being typed into a wallet by hand (8
 *      decimals is what wallets display and send).
 *   3. tools/call again with `_payment_id` → the gate long-polls its watcher
 *      (RPC polling, plus node websocket push when configured), then runs the
 *      tool exactly once. Re-calls replay the cached result; run failures are
 *      refunded to the payer's account automatically.
 *
 * Detection watches `receivable` on the gate address and, as a race-cover,
 * walks `account_history` back to the last block it has already seen — a
 * concurrently running wallet may pocket the customer's send between polls, at
 * which point it only exists as a received history entry. The walk is bounded
 * by actual chain churn, never a fixed window, so a burst of simultaneous
 * payments of any size settles instead of scrolling out of view (a fixed
 * 25-entry window demonstrably stranded every payment past ~70 in a burst).
 * Payments that arrive after their quote expired are refunded automatically.
 *
 * With `stateFile` set, quotes and the owed-send queue persist across restarts —
 * a deploy landing between "customer paid" and "run replied" must never eat the
 * payment (observed live 2026-07-22).
 */
import { NANOGPT_API_ORIGIN } from "./nanogpt-origin.mjs";
import { createMarketRateReader, marketRateFresh, marketRateTimestamp, RAW_PER_XNO } from "./market-rates.mjs";
import { randomBytes, randomInt } from "node:crypto";
import { hashArgs, argsMatch } from "./args-hash.mjs";
import { readFileSync, constants } from "node:fs";
import { open, rename, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { checkAddress } from "nanocurrency";
import { rawToXno, authorAddress } from "./wallet.mjs";
import { knownUsd, parseUsdNano } from "./usd.mjs";
import { fmtDur, formatCostUsd, ParamsError, computePrice, priceNoodleResult, NOODLE_GUIDE_NAME, PRICE_NOODLE_NAME, savedPatchling } from "./tools.mjs";
import { savedPatchlingDeposit } from "./sale/saved-patchling.mjs";
import { freeMediaPrice } from "./free-media.mjs";
import { observedQuoteHighWater } from "./cost-sidecar.mjs";
import { runFundingBudget } from "./run-funding.mjs";
import { nanoFundingCoverage, nanoFundingLiabilities, nanoQuoteClaim } from "./funding-liabilities.mjs";
import { syncPrivateStateParentSync } from "./private-state.mjs";
import { isNanoHistoryHash, isNanoHistoryHeight, NANO_LATE_WATCH_MS, NANO_PAYMENT_GRAIN as GRAIN,
  NANO_RECEIVABLE_COUNT as RECEIVABLE_COUNT, NANO_HISTORY_PAGE as HISTORY_PAGE,
  checkedAnchoredNanoHistory, nanoHistoryKind, nanoQuoteNeedsHistory, readNanoPaymentHistory } from "./nano-payment-history.mjs";
import { gateNanoTransferClaims, nanoGateTransferId } from "./nano-transfer-journal.mjs";
import { NANO_STANDBY_BUDGET_MS } from "./nano-read-pool.mjs";
import { nanoReadFailureCode } from "./funding-report.mjs";
import { readBoundedText } from "./bounded-response.mjs";
import { withHostedRun, hostedRunTimeout } from "./hosted-run.mjs";
import { DEFAULT_LIMITS, GraphArgsError, GraphRefusedError, pricedLines, feeWaivedWords, waivedReason, LOST_FILE_TERMS } from "./custom-workflow.mjs";
import { createWorkflowSale, refusedResult, RUN_NOODLE } from "./sale/workflow-sale.mjs";
import { TERMS, exactQuoteMoney, usdOfNano, linesOfItems, saleEstimate, exactRefusals, nanoOfAtomic } from "./sale/terms.mjs";
import { compactNodes } from "./sale/meter.mjs";
import { exactQuoteLines, rateLockedWords, onFailureTerms, ON_LOST_FILE, overrunWords, RUN_FAILED, INTERRUPTED, PARTIAL_PENDING,
  partialStepsWords, partialStepsOf, partialStepView, partialOverrunWords, everythingSentWords, finishedStepsWords } from "./sale/words.mjs";
import { failedToolCharge, failTermsFor, invoicedCost } from "./sale/tool-failure.mjs";
import { FAIL_TERMS, TOOL_FAILURE_TERMS } from "./sale/failure-terms.mjs";
import { checkoutPrice, exactPriceFigures, quotedSteps } from "./sale/price.mjs";
import { nearQuoteScopes, MAX_OPEN_NEAR_QUOTES, MAX_OPEN_NEAR_QUOTES_PER_CLIENT, MAX_NEAR_QUOTE_REQUESTS_PER_CLIENT,
  NEAR_QUOTES_BUSY_SHARE, NEAR_QUOTES_ROOM_CLIENTS, NEAR_QUOTE_REQUESTS_BUSY } from "./near/quote-capacity.mjs";

const QUOTE_TTL_MS = 15 * 60 * 1000;
const FAST_WATCH_MS = 20_000;
export { LIVE_RATE_MAX_AGE_MS } from "./market-rates.mjs";
const QUOTE_READ_PROOF_TTL_MS = 30_000;
const QUOTE_READ_RETRY_MS = 5_000;
const QUOTE_READ_UNAVAILABLE = "Nano payment detection is temporarily unavailable. Try again shortly. Nothing was quoted or charged.";
const QUOTE_FUNDING_UNAVAILABLE = "Cannot accept a new payment right now: funding is temporarily unavailable. Try again shortly. Nothing was quoted or charged.";
/**
 * The ONLY refund reasons the payments ledger may record — fixed categories,
 * never free text. A ledger line must never carry an upstream error string
 * (it can quote user content), so any reason outside this set is coerced to
 * "run_failed" before it can reach usage.jsonl.
 */
const REFUND_REASONS = new Set(["run_failed", "late_payment", "interrupted", "abandoned"]);
// Retain only fixed internal codes. Provider error text can contain user input.
const RETAINED_RUN_ERROR_CODES = new Set([
  "HUMANIZE_CONSTRAINT", "HUMANIZE_REVIEW_UNAVAILABLE", "HUMANIZE_REVIEW_REJECTED", "HUMANIZE_REVIEW_BUDGET",
  "HUMANIZE_DECIDER_BUDGET", "HUMANIZE_DECIDER_TRUNCATED", "HUMANIZE_DECIDER_INVALID",
  "HOSTED_RUN_TIMEOUT", "FUNDING_INSUFFICIENT", "FUNDING_OVER_BUDGET",
  "NANO_RPC_READ_QUORUM", "NANO_RPC_NETWORK_QUORUM", "NANO_RPC_CONFLICT", "NANO_RPC_STANDBY_BUDGET",
  "NANO_RPC_UNCONFIRMED_FRONTIER", "NANO_RPC_LAGGING_PEERS", "NANO_RPC_STANDBY_DISAGREES",
]);
const INTERRUPTED_RUN = "The server restarted before recording this workflow's result.";
const RETAIN_MS = 24 * 60 * 60 * 1000; // keep dead quotes around to auto-refund late payments
/**
 * Payment-detection windows. RECEIVABLE_COUNT must comfortably exceed any
 * plausible burst of concurrent payments: matched deposits stay receivable
 * until housekeeping pockets them, so during a burst the window fills with
 * already-matched blocks and payments beyond it are invisible. If it fills
 * anyway, the scanner asks the wallet to pocket — pocketed blocks reappear in
 * account_history, which is walked exhaustively (see scanHistory), so overflow
 * recovers instead of stranding.
 */
const HISTORY_MAX_PAGES = 10; // churn cap per scan — far above real block throughput per poll
const NANO_TAG_SPAN = 1_000_000;

/** Choose a free displayed grain within the quote's bounded amount range. */
export function pickNanoQuoteGrain(base, taken, randomOffset = randomInt) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const grain = base + BigInt(randomOffset(10_000));
    if (!taken.has(grain)) return grain;
  }
  // Starting anywhere in the wider range, one more probe than the number of
  // occupied grains must find a free slot unless the entire range is held.
  const start = randomOffset(NANO_TAG_SPAN);
  const probes = Math.min(NANO_TAG_SPAN, taken.size + 1);
  for (let i = 0; i < probes; i++) {
    const grain = base + BigInt((start + i) % NANO_TAG_SPAN);
    if (!taken.has(grain)) return grain;
  }
  return null;
}

/**
 * Exact money math — no floating point anywhere near an on-chain amount.
 *
 * USD values are parsed from their decimal-string form into integer
 * nano-dollars (1e-9 USD) by string manipulation; digits beyond 1e-9 USD
 * truncate (a defined floor of under a billionth of a dollar, in the payer's
 * favor). The "rate" is never a number: it is the oracle invoice's exact pair
 * (R raw costs U nano-dollars), and conversions are BigInt ratio arithmetic
 * with an explicit floor/ceil.
 */
export { parseUsdNano } from "./usd.mjs";

/** USD → raw via the exact oracle pair {usdNano, raw}: raw = usd·R/U, floor or ceil. */
function usdToRaw(usdValue, pair, mode = "floor") {
  const num = parseUsdNano(usdValue) * pair.raw;
  return mode === "ceil" ? (num + pair.usdNano - 1n) / pair.usdNano : num / pair.usdNano;
}

/** The NanoGPT endpoint the XNO/USD rate probe asks (default base https://api.nano-gpt.com). */
export function x402ProbeUrl(base) {
  return `${String(base || NANOGPT_API_ORIGIN).replace(/\/+$/, "")}/api/v1/chat/completions`;
}

const ORACLE_MODELS = ["glm-5.2", "glm-5.3"];

/**
 * The XNO/USD rate oracle: a keyless request with `x-x402: true` answers 402
 * with the invoice pair (raw XNO amount + USD value) NanoGPT settles x402
 * payments at. Returns that exact pair { usdNano, raw }. The probe invoice is
 * never paid; it expires on their side. The signal bounds the probe request.
 */
export async function probeX402Pair({ fetch, url, signal = AbortSignal.timeout(8_000) }) {
  let r;
  for (const model of ORACLE_MODELS) {
    r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-x402": "true" },
      body: JSON.stringify({ model, max_tokens: 256, messages: [{ role: "user", content: "x402 rate probe" }] }),
      signal, redirect: "error",
    });
    // A retired model may reject the request before the provider issues a quote.
    if (r.status === 402) break;
    r.body?.cancel().catch(() => {});
    if (![400, 404, 410].includes(r.status)) break;
  }
  if (r.status !== 402) throw new Error(`expected 402 from x402 probe, got HTTP ${r.status}`);
  const body = r.body === undefined && !r.text ? await r.json()
    : JSON.parse(await readBoundedText(r, 1024 * 1024, signal));
  // Extract the pair straight off the wire, before anything Number()s it —
  // amountUsd is a decimal string in the payload and we keep it exact.
  const pay = body && body.payment;
  const pool = [
    ...(Array.isArray(body && body.accepts) ? body.accepts : []),
    ...(Array.isArray(pay && pay.accepted) ? pay.accepted : []),
  ];
  for (const item of pool) {
    if (item?.scheme !== "nano" &&
        !(["exact", "nano-exact"].includes(item?.scheme) && item.network === "nano:mainnet" && item.asset === "XNO")) continue;
    const raw = item.maxAmountRequired ?? item.amount;
    const usd = item.maxAmountRequiredUSD ?? item.amountUsd ?? pay?.amountUsd;
    // Require the rail's own raw amount and a bounded decimal USD value.
    if ((typeof raw !== "string" && !Number.isSafeInteger(raw)) || !/^\d{1,39}$/.test(raw)) continue;
    if ((typeof usd !== "string" && typeof usd !== "number") ||
        !/^\d{1,12}(?:\.\d{1,30})?(?:e[+-]?\d{1,2})?$/i.test(usd)) continue;
    const usdNano = parseUsdNano(usd);
    if (usdNano > 0n && BigInt(raw) > 0n) return { usdNano, raw: BigInt(raw) };
  }
  throw new Error("402 carried no usable XNO/USD pair");
}

/**
 * Free custom-workflow helpers (src/tools.mjs). Unless this rail sells custom
 * graphs (customWorkflows), it withdraws them along with run_noodle.
 */
const FREE_DESIGN_TOOLS = new Set([PRICE_NOODLE_NAME, NOODLE_GUIDE_NAME]);

/**
 * Custom graphs sold on this rail (customWorkflows, NANOODLE_CUSTOM_RAILS=nano)
 * go through the sale core (src/sale/workflow-sale.mjs) on exact-1 terms. A
 * paid one nobody claims is refunded once this long has passed after its quote
 * expired (the same window the NEAR rail gives a paid quote).
 */
const PAID_RUN_WINDOW_MS = QUOTE_TTL_MS;
/** How long a paid custom quote's refund waits before it is tried again (watchRunDeadline). */
const SALE_SWEEP_RETRY_MS = 30_000;
/** A refund of everything paid, by the outcome that ended the sale (REFUND_REASONS). */
const SALE_REFUND_REASON = { abandoned: "abandoned", interrupted: "interrupted" };
/**
 * A sale's first line as it may be written to disk: only these fixed sentences (as this rail says
 * them, everythingSentWords); any other is replaced by SALE_FAILED_KEPT. Built on first use, not
 * when this module loads: src/sale/words.mjs can be a process's first import, and the modules it
 * loads may reach this one before words.mjs has finished loading.
 */
let saleFixedWords = null;
const saleFixedWord = (w) => (saleFixedWords ??= new Set([...Object.values(RUN_FAILED), INTERRUPTED].flatMap((x) => [x, everythingSentWords(x)]))).has(w);
const SALE_FAILED_KEPT = "The run did not complete, so nothing is charged and everything you sent is being returned. You can try again with a new quote.";
/**
 * A custom quote's word on sends the watcher does not match to it (pre-existing for every Nano
 * quote, said for custom ones), as one rule: a payment is recognized by its amount, to the grain
 * (1e-8 XNO), so the amount is the quote's only reference, and an amount one grain off is another
 * quote's. Such a send is not returned automatically (the owner's open question).
 */
const STRAY_SEND_WORDS = "Send exactly this amount, in one transfer: less than 0.00000001 XNO over it still pays it, and that extra is kept; " +
  "any other amount, or a second transfer, is not this payment. Such a send is not returned automatically (contact the operator to recover it), " +
  "and an amount off by even 0.00000001 XNO may pay another caller's quote instead.";
/** A run_noodle quote with no sale record (one an older release rewrote): never run, everything paid comes back. */
const SALE_UNSUPPORTED = "This quote's terms were not kept, so the workflow did not run and nothing was charged. Everything you sent is being returned. Request a new quote to run it.";

/**
 * Addresses the operator's wallet paid model-provider invoices to (the wallet's
 * ops.providerPayees, read when this rail sells custom graphs). NanoGPT sends an
 * invoice's unused amount back to the wallet that paid it, which is the address
 * callers pay their quotes to, so a send from one of these is the provider's
 * refund to the operator and never a caller's payment, whatever quote's amount
 * it lands on. NanoGPT may give each invoice its own address, so each is kept
 * for a day after it was last paid (a refund comes within minutes), at most
 * PROVIDER_SOURCES_MAX. "Last paid" is as the wallet told it: the wallet tells
 * an address again when it pays it an hour or more after it last did, so the
 * time kept is at most an hour behind the address's latest invoice and an
 * address paid all day is never forgotten. All of them are written to the
 * state file, each with
 * when it was last paid (`providerSources`, the addresses, oldest first, as
 * before; `providerSourcesAt`, the times in the same order), so a refund that
 * arrives after a restart is still known, for the rest of its day and no
 * longer. A file written before the times were kept (addresses only) counts
 * its addresses' day from the restart. A release that reads only the
 * addresses (stage S6) reads the newest 512 and ignores the times.
 * Only while the rail sells custom graphs: with NANOODLE_CUSTOM_RAILS off, a
 * file's addresses are not read (nor written again), so a provider's refund is
 * matched as it was before the flag existed.
 * The operator may also name provider refund addresses the wallet never paid
 * (createChargeGate providerRefundSources, NANOODLE_PROVIDER_REFUND_SOURCES):
 * those hold for as long as they are configured, and are never written.
 */
const PROVIDER_SOURCE_MS = 24 * 60 * 60 * 1000;
const PROVIDER_SOURCES_MAX = 4096;
/** The most accounts NANOODLE_PROVIDER_REFUND_SOURCES may name. */
const PROVIDER_REFUND_SOURCES_MAX = 64;

/**
 * NANOODLE_PROVIDER_REFUND_SOURCES: the Nano accounts the operator knows the
 * model provider refunds from, separated by commas or spaces (none: unset or
 * empty). A send from one of them never pays a custom quote. Anything that is
 * not a Nano address is refused, by position, so a pasted secret is never
 * repeated in the log.
 * @returns {string[]}
 */
export function providerRefundSourcesSetting(value) {
  if (value == null) return [];
  const names = String(value).split(/[\s,]+/).filter(Boolean);
  if (names.length > PROVIDER_REFUND_SOURCES_MAX) {
    throw new TypeError(`NANOODLE_PROVIDER_REFUND_SOURCES names ${names.length} accounts; at most ${PROVIDER_REFUND_SOURCES_MAX}`);
  }
  const bad = names.findIndex((a) => !checkAddress(a));
  if (bad !== -1) {
    throw new TypeError(`NANOODLE_PROVIDER_REFUND_SOURCES must be Nano addresses (nano_...) separated by commas; entry ${bad + 1} is not one, and is not repeated here`);
  }
  return [...new Set(names.map(accountKey))];
}
/** A Nano account as one string whichever prefix a node wrote it with. */
const accountKey = (a) => (typeof a === "string" ? a.replace(/^xrb_/, "nano_") : null);

/**
 * Custom quotes held at once (customWorkflows): open ones (unpaid, not expired), and all
 * held ones (unpaid, open or expired), which keep their amounts and their sale records in
 * the state file for a day (RETAIN_MS) so a late payment is still recognized and returned.
 * Every write rewrites that file, so these bound it. Admission is the NEAR rail's
 * (src/near/quote-capacity.mjs): a quiet server limits nobody; once it is busy (a quarter
 * of either cap in use) each client may hold its share of unpaid custom quotes, fewer as
 * the server fills, and once many quote requests are in progress each client may run only
 * a few. Saved tools' quotes are not counted or limited (their terms are unchanged).
 */
const MAX_HELD_CUSTOM_QUOTES = 4_000;
const CUSTOM_BUSY = "This server is holding too many open custom-workflow quotes right now. Try again in a few minutes. Nothing was quoted or charged.";
const CUSTOM_CLIENT_AT_LIMIT = "This server is busy, and your address already holds too many unpaid quotes. Pay one of them or try again later. Nothing was quoted or charged.";
const CUSTOM_REQUESTS_FROM_CLIENT = "This server is handling too many quote requests from your address at once. Wait for them to finish, then try again. Nothing was quoted or charged.";

// The call digest (hashArgs, argsMatch) lives in src/args-hash.mjs, away from this GPL-loading
// module, so the sale core can use it on a free listener; re-exported here for every rail.
export { hashArgs, argsMatch } from "./args-hash.mjs";

/**
 * A restored quote's custom sale record has the shape a custom quote writes.
 * Its figures are read by the sale core, which refuses to run a record it
 * cannot read (QUOTE_UNREADABLE) and returns everything paid instead.
 */
function savedSale(sale) {
  return sale !== null && typeof sale === "object" && !Array.isArray(sale) && typeof sale.terms === "string"
    && Number.isSafeInteger(sale.runBy) && sale.runBy >= 0 && (sale.author == null || typeof sale.author === "string")
    && (sale.outcome == null || typeof sale.outcome === "string");
}

const fmtUsd = (n) => "$" + (n < 0.01 ? n.toFixed(4) : n.toFixed(2)).replace(/(\.\d\d\d*?)0+$/, "$1");
/** Exact deposit figure (up to 8 decimals, trailing zeros trimmed) so the quote text matches the amount collected. */
const exactUsd = (n) => "$" + Number(n).toFixed(8).replace(/(\.\d*?)0+$/, "$1");

function settlementReceipt(q, journaled = false) {
  const r = q.settleReceipt;
  if (!r) return `paid ${rawToXno(q.amountRaw)} XNO deposit; this payment was already settled`;
  const take = BigInt(r.take), change = BigInt(r.change);
  if (r.kind === "failed_partial") {
    const paid = BigInt(q.amountRaw);
    return `Receipt: you sent ${rawToXno(paid)} XNO. Charged ${rawToXno(paid - change)} XNO: the model cost of the steps that ran, $${r.costUsd}, with no service fee` +
      `${r.clamped ? ", capped at the deposit" : ""}. ` + (change === 0n ? "Nothing was left to return."
        : q.source ? `${rawToXno(change)} XNO is being returned to ${q.source}.` : `${rawToXno(change)} XNO is held until the paying account is known; contact the operator.`);
  }
  const plus = r.feeWaived ? " with no service fee" : " + 20%";
  const settledLine = !r.known
    ? journaled ? " — the model reported no cost, so the whole deposit is due back" : " — the model reported no cost, so the whole deposit is being returned to your wallet"
    : r.clamped && r.providerUsd != null && r.billedUsd != null
      ? ` — provider cost $${formatCostUsd(r.providerUsd)} (${r.providerExact ? "exact" : "a lower bound — some calls did not report a price"}); billed $${formatCostUsd(r.billedUsd)} (capped at the deposit)`
      : r.exact === false
        ? ` — settled at estimated cost $${formatCostUsd(r.costUsd)} (a lower bound: some calls did not report a price)${plus}`
        : ` — settled at actual cost $${formatCostUsd(r.costUsd)}${plus}`;
  return `paid ${rawToXno(q.amountRaw)} XNO deposit` + (q.payHash ? ` (block ${q.payHash})` : "") + settledLine +
    (r.known ? (r.author && take > 0n ? " (markup goes to this noodle's author)" : "") +
      (change > 0n ? `; ${rawToXno(change, 30)} XNO change ${!q.source ? "reserved pending payer verification" : journaled && !q.transferReceipts?.change ? "due back to your wallet" : "returned to your wallet"}` : "") : "") +
    (r.feeWaived ? `. ${feeWaivedWords(r.feeWaived)}` : "") + (r.steps ? `${r.feeWaived ? "" : "."} ${r.steps}` : "");
}

/**
 * @param {object} opts
 * @param {string} opts.address           Nano address payments arrive at (the wallet account)
 * @param {object} opts.ops               wallet ops ({ rpc, transfer, transferOnce, pocket })
 *                                        durable state uses transferOnce for all outgoing payments
 * @param {number} opts.usd               cold-start deposit per call — tools with a forecast
 *                                        (registry.estimates) or a known metered cost quote off
 *                                        that instead (see priceFor); this is the fallback, not a cap
 * @param {(params) => Promise<void>} [opts.validate]  registry arg validation — quotes are only
 *                                        issued for calls that would actually run (never charge for a typo)
 * @param {number|null} [opts.xnoUsd]     static XNO/USD rate override; null (default) → NanoGPT's own
 *                                        x402 invoices are the oracle (60s cache, 5min maximum age)
 * @param {string} [opts.oracleBase]      NanoGPT API base for the rate probe (default https://api.nano-gpt.com)
 * @param {string|null} [opts.wsUrl]      Nano node websocket (wss://…) for push confirmations
 * @param {string} opts.publicBase        absolute base URL for pay links (no trailing slash)
 * @param {number} [opts.pollMs]          receivable poll interval while quotes are pending
 * @param {number} [opts.waitMs]          short grace on a _payment_id call that arrives just as payment
 *                                        lands (race cover) — kept under typical MCP client tool timeouts.
 *                                        Payment monitoring is NOT this call: agents open /x402/watch SSE
 *                                        for that. A pending quote after waitMs returns "not arrived yet"
 *                                        with instructions to watch, never holds the results stream open
 *                                        through the quote TTL.
 * @param {string|null} [opts.stateFile]  persist quotes + owed sends here (write-then-rename JSON) and
 *                                        restore them at startup — in-flight money survives restarts
 * @param {(event: string, fields: object) => void} [opts.usage]  payments-ledger sink:
 *                                        money lifecycle events only (quote, paid, refund,
 *                                        change, author_payout) — never run telemetry or
 *                                        error strings, which can quote user content
 * @param {number} [opts.maxOpenCustomQuotes]  custom quotes open at once (customWorkflows; default 1,000)
 * @param {number} [opts.maxHeldCustomQuotes]  custom quotes held unpaid, open or expired (default 4,000)
 * @param {number} [opts.maxCustomQuotesPerClient]  unpaid custom quotes one client (ctx.client, see
 *                                        src/near/quote-capacity.mjs nearQuoteClient) may hold once the
 *                                        server is busy (default 20; 0 turns per-client limits off)
 * @param {string[]} [opts.providerRefundSources]  Nano accounts the operator knows the model provider
 *                                        refunds from (NANOODLE_PROVIDER_REFUND_SOURCES): a send from one
 *                                        never pays a quote (as for the addresses the wallet paid, above
 *                                        PROVIDER_SOURCE_MS). Read only with customWorkflows.
 */
export function createChargeGate({
  address,
  ops,
  usd,
  validate = null,
  xnoUsd = null,
  oracleBase = null,
  probeInvoiceRate = true,
  marketRates = null,
  wsUrl = null,
  publicBase,
  pollMs = 1000,
  waitMs = 20_000,
  stateFile = null,
  requireExistingState = false,
  fetch = globalThis.fetch,
  log = () => {},
  usage = () => {},
  now = () => Date.now(),
  monotonicNow = () => performance.now(),
  fundRun = null,
  canQuote = () => true,
  canFundQuote = null,
  verifyPaymentReads = false,
  maintenance = null,
  runTimeoutMs = undefined,
  customWorkflows = false,
  customLimits = undefined,
  catalogBase = null,
  fundDebited = null,
  fundOverBudget = null,
  fundRateMoved = null,
  maxOpenCustomQuotes = MAX_OPEN_NEAR_QUOTES,
  maxHeldCustomQuotes = MAX_HELD_CUSTOM_QUOTES,
  maxCustomQuotesPerClient = MAX_OPEN_NEAR_QUOTES_PER_CLIENT,
  providerRefundSources = [],
}) {
  const executionLimit = hostedRunTimeout(runTimeoutMs);
  if (typeof customWorkflows !== "boolean") throw new TypeError("customWorkflows must be a boolean");
  if (![maxOpenCustomQuotes, maxHeldCustomQuotes].every((n) => Number.isSafeInteger(n) && n > 0)
    || !Number.isSafeInteger(maxCustomQuotesPerClient) || maxCustomQuotesPerClient < 0) {
    throw new TypeError("custom quote caps must be whole numbers (the per-client one may be 0: off)");
  }
  if (typeof requireExistingState !== "boolean" || (requireExistingState && !stateFile)) throw TypeError("required Nano state needs a state file");
  if (!address || !ops) throw new Error("charge gate needs a funded Nano wallet (address + ops)");
  if (!Number.isFinite(usd) || usd <= 0) throw new Error("charge gate needs a positive default price");
  if (fundRun !== null && typeof fundRun !== "function") throw new TypeError("fundRun must be a function or null");
  if (typeof canQuote !== "function") throw new TypeError("canQuote must be a function");
  if (canFundQuote !== null && typeof canFundQuote !== "function") throw new TypeError("canFundQuote must be a function or null");
  if (typeof verifyPaymentReads !== "boolean" || (verifyPaymentReads && typeof ops.checkpoint !== "function")) {
    throw new TypeError("verifying Nano payment reads requires a wallet checkpoint");
  }
  if (maintenance !== null && (typeof maintenance.run !== "function" || typeof maintenance.accepting !== "function" || typeof maintenance.assertAdmitted !== "function")) throw new TypeError("maintenance must provide operation admission and accounting");
  if (!Array.isArray(providerRefundSources) || !providerRefundSources.every((a) => typeof a === "string" && checkAddress(a))) {
    throw new TypeError("provider refund sources must be Nano addresses (nano_...)");
  }

  /** @type {Map<string, object>} paymentId → quote */
  const quotes = new Map();
  /** paymentId → the timer that refunds a paid custom quote nobody claims (watchRunDeadline). */
  const saleTimers = new Map();
  /** Model providers' refund addresses → when the wallet last paid one (PROVIDER_SOURCE_MS); block hashes of their sends already logged. */
  const providerSources = new Map();
  /** The operator's own list of the provider's refund accounts (providerRefundSources): as long as configured. */
  const configuredProviderSources = new Set(customWorkflows ? providerRefundSources.map(accountKey) : []);
  const providerRefundsLogged = new Set();
  const refundsNeedingReview = new Set();
  const interruptedRuns = new Set();
  let restoredStateNeedsWrite = false;
  let recordingRestoredState = null;
  let historyScan = readNanoPaymentHistory();
  let paymentReadSequence = 0;
  let lastPaymentRead = null;
  let quoteReadInFlight = null;

  /* ---------------- pricing ---------------- */

  // The rate oracle is NanoGPT itself: any keyless request with `x-x402: true`
  // answers 402 with the SAME invoice pair (raw XNO amount + USD value) they
  // settle our downstream payments at — so we quote callers at the rate we pay,
  // and prefer that rate. The probe invoice is never paid. Keep a recent
  // provider rate through brief outages, then try independent market data.
  const oracleUrl = x402ProbeUrl(oracleBase);
  const nanoGptPair = () => probeX402Pair({ fetch, url: oracleUrl, signal: AbortSignal.timeout(8_000) });
  const defaultMarket = createMarketRateReader({ fetch, now: monotonicNow });
  const coinGecko = marketRates?.coingecko ?? defaultMarket.coingecko;
  const kraken = marketRates?.kraken ?? defaultMarket.kraken;
  const additionalXno = marketRates?.additionalXno ?? defaultMarket.additionalXno;
  const lastKnown = marketRates?.lastKnown ?? defaultMarket.lastKnown;

  let rate = Number.isFinite(xnoUsd) && xnoUsd > 0
    ? { pair: { usdNano: parseUsdNano(xnoUsd), raw: RAW_PER_XNO }, at: Infinity, source: "static" }
    : null;
  let rateProbe = null;
  let rateFailure = null;
  function rateYoungerThan(limit) {
    if (!rate) return false;
    if (rate.at === Infinity) return true;
    const age = monotonicNow() - rate.at;
    return age >= 0 && age < limit && marketRateTimestamp(rate.observedAt, now());
  }
  async function refreshRate() {
    if (probeInvoiceRate) {
      try {
        const pair = await nanoGptPair();
        rate = { pair, at: monotonicNow(), observedAt: now(), source: "nanogpt-x402" };
        lastKnown.remember("xno", rate, now());
        return rate;
      } catch {
        if (rate?.source === "nanogpt-x402" && marketRateFresh(rate.observedAt, now())) {
          rate.at = monotonicNow();
          log("NanoGPT XNO/USD probe failed. Using the recent NanoGPT rate.");
          return rate;
        }
      }
    }

    const signals = await Promise.allSettled([
      coinGecko().then(prices => prices.nano),
      kraken(),
    ]);
    let fallback = signals.map(result => result.status === "fulfilled" ? result.value : null)
      .find(value => value && marketRateFresh(value.observedAt, now()));
    fallback ??= await additionalXno(now);
    if (fallback) {
      const pair = { usdNano: fallback.usdNano, raw: RAW_PER_XNO };
      if (rate?.source !== fallback.source) log(`Using ${fallback.source} for XNO/USD.`);
      lastKnown.remember("xno", fallback, now());
      rate = { pair, at: monotonicNow(), observedAt: fallback.observedAt, source: fallback.source };
      return rate;
    }
    const cached = lastKnown.get("xno", now());
    if (cached) {
      rate = { ...cached, at: monotonicNow() };
      return rate;
    }
    const failed = probeInvoiceRate ? "the NanoGPT x402 rate probe failed and " : "";
    throw new Error(`Cannot price this call: ${failed}no fresh XNO/USD market rate was available. Try again shortly.`);
  }
  function probeRate() {
    rateProbe ??= refreshRate().then(record => {
      rateFailure = null;
      return record;
    }, error => {
      rateFailure = { error, at: monotonicNow() };
      throw error;
    }).finally(() => { rateProbe = null; });
    return rateProbe;
  }
  async function rateRecord() {
    if (rateYoungerThan(60_000)) return rate;
    const recentFailure = rateFailure && monotonicNow() - rateFailure.at < 5_000;
    const t = now();
    const cached = lastKnown.get("xno", t);
    if (cached && !marketRateFresh(cached.observedAt, t)) {
      if (!marketRateTimestamp(rate?.observedAt, t) || cached.observedAt > rate.observedAt) rate = { ...cached, at: -Infinity };
      if (!recentFailure) void probeRate().catch(() => {});
      return rate;
    }
    if (recentFailure) throw rateFailure.error;
    return probeRate();
  }
  const ratePair = async () => (await rateRecord()).pair;
  /** Display-only float view of the pair — never used for money. */
  const rateDisplay = (pair) => (Number(pair.usdNano) / 1e9) * (1e30 / Number(pair.raw));

  /**
   * Deposit → raw amount with a tag unique among retained quotes (the amount is
   * the memo). The whole amount is a multiple of GRAIN, so its 8-decimal XNO
   * rendering is EXACT — a human typing "0.13647256 XNO" into any wallet sends
   * precisely the quoted amount. (An early version hid the tag below display
   * resolution; a hand-typed payment then never matched and sat orphaned.)
   */
  function tagAmount(usdPrice, pair) {
    // exact conversion, ceiled so the deposit always covers its USD figure,
    // then ceiled again to a whole 1e-8 XNO…
    return tagGrain((usdToRaw(usdPrice, pair, "ceil") + GRAIN - 1n) / GRAIN);
  }

  /**
   * A free amount at or above `base` whole grains (1e-8 XNO), in raw. A custom
   * sale builds its base from its cap in raw (exactQuoteMoney baseAtomic).
   */
  function tagGrain(base) {
    // The payment matcher compares at this resolution against every quote
    // it still remembers, including expired and settled records.
    const taken = new Set();
    for (const q of quotes.values()) taken.add(BigInt(q.amountRaw) / GRAIN);
    const grain = pickNanoQuoteGrain(base > 0n ? base : 1n, taken);
    return grain === null ? null : (grain * GRAIN).toString();
  }

  /* ---------------- quote lifecycle ---------------- */

  function resolveWaiters(q) {
    for (const w of q.waiters.splice(0)) w();
  }

  const historyPending = q => q.status === "expired" && !q.payHash
    && (q.historyUnproven || (historyScan.backfill !== null && (historyScan.coveredAt ?? 0) <= q.expiresAt));
  const statusOf = q => (q.depositPending && q.status === "paid") || historyPending(q) ? "pending"
    : refundsNeedingReview.has(q.id) ? "paid" : q.status;

  function publishDeposit(q) {
    const via = q.depositPending;
    delete q.depositPending;
    if (q.status === "expired") {
      resolveWaiters(q);
      if (q.refundOwed) startOwed(q.refundOwed);
      return;
    }
    log(`payment ${q.id}: ${rawToXno(q.amountRaw)} XNO received via ${via}` +
      (q.source ? ` from ${q.source}` : "") + ` (${q.tool})`);
    usage("paid", { paymentId: q.id, tool: q.tool, amountRaw: q.amountRaw, usd: q.usd, source: q.source, via, settleMs: q.paidAt - q.createdAt });
    resolveWaiters(q);
    watchRunDeadline(q);
  }

  async function commitDeposits() {
    const pending = [...quotes.values()].filter(q => q.depositPending);
    if (!pending.length && !persistenceFailed) return;
    if (!await persist()) throw new Error("Nano payment storage is unavailable");
    // Another observation may have committed the same records while we waited.
    for (const q of pending) if (q.depositPending) publishDeposit(q);
  }

  // Every outgoing leg reserves funds before any wallet work. The quote
  // outcome, these intents and each signed block share the same durable file.
  const owed = [];
  const OWED_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000];
  const OWED_MAX_TRIES = 100; // ≈16h at the 10-min cap — after that it needs a human
  const owedDescriptions = { refund: "refunded", change: "change:", author_payout: "author payout:" };

  function queueOwed(to, amountRaw, event, fields) {
    const createdAt = now();
    const o = { to, amountRaw: String(amountRaw), describe: owedDescriptions[event], event, fields,
      journaled: true, prepared: null, tries: 0, createdAt, at: createdAt };
    owed.push(o);
    return o;
  }

  async function completeOwed(o) {
    const q = quotes.get(o.fields?.paymentId);
    const refunded = q && o.event === "refund";
    const completedAt = now();
    // Retain the liability and public status until we can save both the queue
    // removal and (for refunds) the quote transition in a single snapshot.
    o.completing = true;
    if (q) {
      q.transferReceipts ??= {};
      q.transferReceipts[o.event] = { hash: o.confirmedHash, amountRaw: o.amountRaw, to: o.to, completedAt };
    }
    if (refunded) q.refundCompletedAt = completedAt;
    let saved;
    try { saved = await persist(); }
    finally {
      delete o.completing;
      if (refunded) delete q.refundCompletedAt;
      if (!saved && q) delete q.transferReceipts[o.event];
    }
    if (!saved) throw new Error("Nano transfer confirmation could not be recorded");
    owed.splice(owed.indexOf(o), 1);
    if (refunded) {
      q.status = "refunded";
      q.completedAt = completedAt;
      delete q.refundOwed;
      resolveWaiters(q);
    }
    try {
      usage(o.event, { ...o.fields, ok: true, to: o.to, amountRaw: o.amountRaw, hash: o.confirmedHash,
        ...(o.tries > 0 && { retries: o.tries }) });
    } catch { log(`Could not append the already recorded Nano ${o.event} to the usage ledger`); }
    return true;
  }

  function attemptOwed(o, retry = false) {
    if (o.sending || o.held) return Promise.resolve(false);
    const execute = async () => {
      o.sending = true;
      if (retry) o.tries++;
      try {
        if (!o.confirmedHash) {
          if (!await persist()) throw new Error("Nano transfer intent could not be recorded");
          if (stateFile) {
            if (typeof ops.transferOnce !== "function") throw new Error("Durable Nano transfers are unavailable");
            o.confirmedHash = await ops.transferOnce(o.to, o.amountRaw, {
              prepared: o.prepared, liabilityRaw: o.amountRaw, describe: o.describe,
              transferId: nanoGateTransferId(o.fields.paymentId, o.event),
              async onPrepared(prepared) {
                o.prepared = prepared;
                if (!await persist()) throw new Error("Signed Nano transfer could not be recorded");
              },
            });
          } else {
            o.confirmedHash = await ops.transfer(o.to, o.amountRaw, o.describe, { liabilityRaw: o.amountRaw });
          }
        }
        return await completeOwed(o);
      } catch (e) {
        const deferred = e?.code === "NANO_RPC_STANDBY_BUDGET";
        if (deferred && retry) o.tries--;
        if (!deferred && !o.confirmedHash && o.tries >= OWED_MAX_TRIES) {
          o.held = true;
          o.at = Infinity;
          log(`Nano ${o.event} requires reconciliation after ${o.tries} retries`);
        } else {
          o.at = now() + (deferred ? NANO_STANDBY_BUDGET_MS : OWED_BACKOFF_MS[Math.min(o.tries, OWED_BACKOFF_MS.length - 1)]);
          log(`Nano ${o.event} queued after unsuccessful attempt: ${e.message}`);
        }
        if (!retry || o.held) usage(o.event, { ...o.fields, ok: false, to: o.to, amountRaw: o.amountRaw,
          ...(o.held && { retries: o.tries, gaveUp: true, held: true }) });
        await persist();
        return false;
      } finally {
        o.sending = false;
      }
    };
    return maintenance ? maintenance.run(execute, "wallet") : execute();
  }

  function startOwed(o) {
    const attempt = attemptOwed(o);
    ensureWatching();
    attempt.catch(() => log(`Nano ${o.event} needs reconciliation`));
    return attempt;
  }

  async function retryOwed() {
    for (const o of [...owed]) {
      if (o.at <= now() && !quotes.get(o.fields?.paymentId)?.depositPending) await attemptOwed(o, true);
    }
  }

  function queueRefund(q, reason, failureCode) {
    q.refundExpected = true;
    if (!q.refundOwed && checkAddress(q.source ?? "")) q.refundOwed = queueOwed(q.source, q.amountRaw, "refund", {
      paymentId: q.id, tool: q.tool, reason, ...(failureCode && { failureCode }),
    });
    return q.refundOwed;
  }

  function recordRunFailure(q, msg, retainedDetail = "(error details not retained across restarts)") {
    const payer = q.settled
      ? "The result could not be delivered. Your original payment was already settled. Contact the operator for result recovery."
      : q.status === "refunded"
        ? `The run didn't complete, so your hosted payment of ${rawToXno(q.amountRaw)} XNO was refunded to ${q.source}. Provider costs already incurred by the service remain separate from this refund. You can try again in a moment.`
        : q.refundOwed
          ? `The run didn't complete. Your ${rawToXno(q.amountRaw)} XNO hosted deposit is being refunded to ${q.source} automatically. The refund is pending confirmation. Provider costs already incurred by the service remain separate from this refund. Contact the operator if the refund does not arrive.`
          : "The run didn't complete. The payment was received and the refund account is unknown. Contact the operator to be made whole.";
    q.error = `${payer}\n\nDetails: ${msg}`;
    q.errorPersist = `${payer}\n\nDetails: ${retainedDetail}`;
    q.completedAt ??= now();
  }

  async function recordOutcome(q) {
    if (!stateFile) return true;
    q.outcomePending = !await persist();
    if (q.outcomePending) ensureWatching();
    return !q.outcomePending;
  }

  function recordRestoredState() {
    if (recordingRestoredState || !restoredStateNeedsWrite) return recordingRestoredState;
    recordingRestoredState = (async () => {
      for (const q of interruptedRuns) {
        if (q.error) continue;
        queueRefund(q, "interrupted");
        // A custom sale's run a restart cut off (the sale core's recover(): interrupted) is
        // never run again and comes back whole, in the sale's words.
        if (q.sale) saleFailed(q, { outcome: "interrupted", error: INTERRUPTED });
        else recordRunFailure(q, INTERRUPTED_RUN, INTERRUPTED_RUN);
        q.running = Promise.resolve();
      }
      // Persist the failure and its refund together before allowing the queue
      // to publish anything. Another restart can resume the same refund.
      if (!await persist()) throw Error("Could not record restored Nano payment state");
      interruptedRuns.clear();
      restoredStateNeedsWrite = false;
    })().finally(() => { recordingRestoredState = null; });
    return recordingRestoredState;
  }

  /* ---------------- durable state ---------------- */

  /*
   * Quotes and the owed queue are money in flight; both must survive a restart
   * (CI deploys restart the process on every merge). Serialization drops the
   * live-only waiters and running operations, inline image blocks from cached
   * results (the media files themselves persist on disk and keep their /out/
   * URLs). Persist a started execution separately from an unused deposit.
   * A lost text result can retain its financial receipt without rerunning.
   */
  let saveChain = Promise.resolve(true);
  let saveQueued = false, pendingWrites = 0, persistenceFailed = false;
  function persist() {
    if (!stateFile || saveQueued) return saveChain;
    const write = async () => {
      saveQueued = false; // snapshot at write time — later mutations queue another write
      const data = JSON.stringify({
        // v:2 is the content-stripping era — its results are provably media-only
        // (text output is written as null) and its errors are pre-redacted. A
        // v:1 (or unversioned) file predates this and may hold user content, so
        // restore treats it as legacy: drop its results, redact its errors.
        v: 2,
        historyScan,
        quotes: [...quotes.values()].map((q) => {
          // What we're willing to write to disk for this quote's outcome:
          //   - Media-only results persist as today (minus inline image blocks;
          //     the files live on disk and keep their /out/ URLs). Their text is
          //     pointers + a cost line + a gate-authored receipt — no user content.
          //   - Text-output results (LLM/text nodes) hold the customer's paid
          //     content, so they NEVER hit disk: persist null. The settled flag
          //     retains the financial outcome; replay reports lost result text
          //     without paying for another inference or moving settlement twice.
          //   - Errors persist in their redacted q.errorPersist form (upstream
          //     text swapped for a placeholder, refund status kept). Its presence
          //     keeps status "consumed" so the redacted error replays after restart.
          const result = q.result && !q.textOutput
            ? { ...q.result, content: (q.result.content || []).filter((c) => c.type !== "image") }
            : null;
          const error = q.error ? (q.errorPersist ?? "run failed: (error details not retained across restarts)") : null;
          return {
            id: q.id, tool: q.tool, argsHash: q.argsHash, usd: q.usd,
            pair: { usdNano: q.pair.usdNano.toString(), raw: q.pair.raw.toString() },
            amountRaw: q.amountRaw, createdAt: q.createdAt, expiresAt: q.expiresAt,
            status: q.refundCompletedAt != null ? "refunded" : q.status === "consumed" && q.settled && !result && !error ? "paid" : q.status,
            source: q.source ?? null, payHash: q.payHash ?? null, paidAt: q.paidAt ?? null,
            ...(q.historyAfter != null && { historyAfter: q.historyAfter }),
            ...(q.historyUnproven && { historyUnproven: true }),
            ...(q.runDeadlineAt !== undefined && { runDeadlineAt: q.runDeadlineAt }),
            ...(q.executionNeedsReconciliation && { executionNeedsReconciliation: true }),
            ...(q.refundExpected && { refundExpected: true }),
            completedAt: q.refundCompletedAt ?? q.completedAt ?? null,
            settled: q.settled === true,
            settleReceipt: q.settleReceipt ?? null, // money figures only; no user content
            ...(q.transferReceipts && Object.keys(q.transferReceipts).length > 0 && { transferReceipts: q.transferReceipts }),
            result,
            error,
            // A custom sale's terms (customWorkflows): money figures, hashes and step ids only.
            ...(q.sale && { sale: q.sale }),
            // What a failed run of a saved workflow is charged (src/sale/tool-failure.mjs); older quotes have none.
            ...(q.failTerms && { failTerms: q.failTerms }),
          };
        }),
        owed: owed.filter(o => !o.completing).map((o) => ({
          to: o.to, amountRaw: o.amountRaw, describe: o.describe, event: o.event, fields: o.fields,
          createdAt: o.createdAt, tries: o.tries, held: o.held === true,
          ...(o.journaled && { journaled: true, prepared: o.prepared, nextAttemptAt: Number.isFinite(o.at) ? o.at : null }),
        })),
        // Only once a provider was paid while this rail sold custom graphs; older releases ignore them.
        // Every address still within its day, with when it was last paid (oldest first).
        ...(dropOldProviderSources() > 0 && {
          providerSources: [...providerSources.keys()],
          providerSourcesAt: [...providerSources.values()],
        }),
      });
      const parent = dirname(stateFile);
      await mkdir(parent, { recursive: true });
      const tmp = stateFile + ".tmp";
      const directory = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
        try {
          const state = await handle.stat();
          if (!state.isFile() || state.nlink !== 1 || state.uid !== process.getuid()) throw Error("unsafe payment-state staging file");
          await handle.chmod(0o600);
          await handle.truncate(0);
          await handle.writeFile(data);
          await handle.sync();
        } finally { await handle.close(); }
        await rename(tmp, stateFile);
        await directory.sync();
      } finally { await directory.close(); }
      persistenceFailed = false;
    };
    const complete = async () => {
      try { await write(); return true; }
      catch (error) { persistenceFailed = true; log(`cannot persist gate state to ${stateFile}: ${error.message}`); return false; }
      finally { pendingWrites--; }
    };
    // Count the queued write before yielding. Completion of a refund or model
    // result is insufficient while its retry debt/receipt is still in memory.
    const scheduled = maintenance ? maintenance.capture(complete, "wallet") : complete;
    saveQueued = true; pendingWrites++;
    saveChain = saveChain.then(scheduled);
    return saveChain;
  }

  if (stateFile) {
    try {
      const data = JSON.parse(readFileSync(stateFile, "utf8"));
      if (!data || typeof data !== "object" || !Array.isArray(data.quotes) || !Array.isArray(data.owed)) {
        throw new Error("invalid gate state structure");
      }
      try { syncPrivateStateParentSync(stateFile); }
      catch (cause) { throw new Error("cannot synchronize the restored Nano payment state", { cause }); }
      historyScan = readNanoPaymentHistory(data.historyScan);
      if (data.providerSources != null) {
        if (!Array.isArray(data.providerSources)) throw new Error("invalid provider refund addresses in gate state");
        // Read only while this rail sells custom graphs (see PROVIDER_SOURCE_MS). Each address keeps
        // when it was last paid; one written without (an older file) counts from now.
        if (customWorkflows) {
          const t = now(), times = Array.isArray(data.providerSourcesAt) && data.providerSourcesAt.length === data.providerSources.length
            ? data.providerSourcesAt : null;
          const sources = data.providerSources.slice(-PROVIDER_SOURCES_MAX), offset = data.providerSources.length - sources.length;
          sources.forEach((a, i) => {
            if (!checkAddress(a ?? "")) return;
            const at = times?.[offset + i], key = accountKey(a);
            // The wallet may already have reported paying it in this process (its payees replay
            // when the gate is made): the later of the two times holds.
            const read = Number.isSafeInteger(at) && at >= 0 && at <= t ? at : t;
            providerSources.set(key, Math.max(read, providerSources.get(key) ?? -Infinity));
          });
          // Oldest first, as noteProviderPayee keeps them, whatever order the file had.
          const sorted = [...providerSources].sort((x, y) => x[1] - y[1]);
          providerSources.clear();
          for (const [k, at] of sorted) providerSources.set(k, at);
          dropOldProviderSources();
        }
      }
      // A pre-v2 file predates content stripping: its results may be full tool
      // output (text included) and its errors may be free-text upstream messages
      // — both can quote user content. We can't prove any legacy field is clean,
      // so we scrub at the door and never let it re-persist.
      const legacy = data.v !== 2;
      for (const s of Array.isArray(data.quotes) ? data.quotes : []) {
        if (!s || typeof s.id !== "string" || !s.id || quotes.has(s.id) ||
            !["pending", "paid", "consumed", "expired", "refunded"].includes(s.status) ||
            !/^\d+$/.test(s.amountRaw) || BigInt(s.amountRaw) <= 0n ||
            !Number.isFinite(s.createdAt) || !Number.isFinite(s.expiresAt)
            || (s.historyAfter != null && !isNanoHistoryHeight(s.historyAfter))
            || (s.historyUnproven != null && typeof s.historyUnproven !== "boolean")
            || (s.runDeadlineAt != null && (!Number.isSafeInteger(s.runDeadlineAt) || s.runDeadlineAt < 0))
            || (s.executionNeedsReconciliation != null && typeof s.executionNeedsReconciliation !== "boolean")
            || (s.refundExpected != null && typeof s.refundExpected !== "boolean")
            || (s.sale != null && !savedSale(s.sale))) {
          throw new Error("invalid quote in gate state");
        }
        const q = { ...s, source: checkAddress(s.source ?? "") ? s.source : null,
          pair: { usdNano: BigInt(s.pair.usdNano), raw: BigInt(s.pair.raw) }, waiters: [] };
        if (q.transferReceipts != null) {
          if (typeof q.transferReceipts !== "object" || Array.isArray(q.transferReceipts)
            || Object.entries(q.transferReceipts).some(([event, receipt]) =>
              !Object.hasOwn(owedDescriptions, event) || !isNanoHistoryHash(receipt?.hash)
              || !/^\d+$/.test(receipt.amountRaw) || BigInt(receipt.amountRaw) <= 0n
              || !Number.isSafeInteger(receipt.completedAt) || receipt.completedAt < 0)) {
            throw new Error("invalid confirmed Nano transfer receipt");
          }
        }
        if (q.pair.usdNano <= 0n || q.pair.raw <= 0n) throw new Error("invalid quote rate in gate state");
        if (legacy) {
          // Legacy result: drop it. Old code only cached a result AFTER settling,
          // so a consumed quote that carried one was already settled — mark it so
          // the replay must neither run inference nor pay change/author again.
          // No legacy output text survives to be written into the new v2 file.
          if (q.result) { q.settled = q.settled === true || q.status === "consumed"; q.result = null; }
          // Legacy error: it inlines the upstream message. Replace it wholesale
          // with a gate-authored placeholder and keep the quote a REPLAY (below)
          // — an errored quote was already refunded, so re-running it would refund
          // twice. The caller sees the placeholder instead of their content; both
          // the memory and persistable copies are the redacted string so a second
          // restart round-trips it unchanged.
          if (q.error) q.error = q.errorPersist = "run failed: (error details not retained across restarts) — the run was paid for; if you have not received a refund, contact the operator.";
        }
        // A restored error IS already the redacted form (v2 only ever persists
        // errorPersist). Mirror it back into errorPersist so the NEXT persist
        // writes the same redacted string — otherwise it would collapse to the
        // bare fallback and drop the gate-authored refund-status sentence.
        if (q.error && q.errorPersist == null) q.errorPersist = q.error;
        // A finished run replays its cached outcome; without this, a retry
        // after restart would run (and settle) the same payment twice. A quote
        // whose result we just dropped has neither result nor error, so it is
        // handled separately by the settled-receipt guard below.
        if (["paid", "consumed"].includes(q.status) && (q.result || q.error)) q.running = Promise.resolve();
        quotes.set(q.id, q);
      }
      const transferIds = new Set();
      for (const s of data.owed) {
        if (!s || !checkAddress(s.to) || !/^\d+$/.test(s.amountRaw) || BigInt(s.amountRaw) <= 0n ||
            !["refund", "change", "author_payout"].includes(s.event) ||
            (s.createdAt != null && (!Number.isSafeInteger(s.createdAt) || s.createdAt < 0)) ||
            (s.tries != null && (!Number.isSafeInteger(s.tries) || s.tries < 0)) ||
            (s.held != null && typeof s.held !== "boolean")) {
          throw new Error("invalid owed send in gate state");
        }
        // Legacy state files predate the payments-ledger policy: their queued
        // refunds carry free-text reasons like "run failed: <upstream error>",
        // which can quote user content. When such an owed send later lands (or
        // gives up), its fields are spread verbatim into a NEW ledger line — so
        // scrub any non-category reason down to "run_failed" here, at the door,
        // keeping every other field intact.
        const fields = s.fields && typeof s.fields === "object" ? { ...s.fields } : s.fields;
        if (fields && "reason" in fields && !REFUND_REASONS.has(fields.reason)) fields.reason = "run_failed";
        if (fields?.failureCode !== undefined && (s.event !== "refund" || fields.reason !== "run_failed"
          || !RETAINED_RUN_ERROR_CODES.has(fields.failureCode))) delete fields.failureCode;
        const journaled = s.journaled === true;
        if (journaled && (typeof fields?.paymentId !== "string" || !fields.paymentId
          || (s.prepared !== null && (!isNanoHistoryHash(s.prepared?.hash) || s.prepared.block?.account !== address
            || s.prepared.block.link_as_account !== s.to))
          || (!s.held && (!Number.isSafeInteger(s.nextAttemptAt) || s.nextAttemptAt < 0)))) {
          throw new Error("invalid Nano transfer journal");
        }
        const q = quotes.get(fields?.paymentId);
        const transferId = nanoGateTransferId(fields?.paymentId, s.event);
        if (journaled && (transferIds.has(transferId) || q?.transferReceipts?.[s.event])) throw new Error("duplicate Nano transfer intent");
        if (journaled) transferIds.add(transferId);
        // The old queue was written after a possibly successful publication.
        // Its unsigned entries still reserve funds. Reconcile against the
        // chain before sending again.
        const held = !journaled || s.held === true;
        const o = { to: s.to, amountRaw: s.amountRaw, describe: owedDescriptions[s.event], event: s.event, fields,
          journaled, prepared: s.prepared ?? null, createdAt: s.createdAt ?? now(), tries: s.tries ?? 0,
          held, at: held ? Infinity : s.nextAttemptAt };
        owed.push(o);
        if (q && s.event === "refund") q.refundOwed = o;
        if (q && (!journaled || (s.event === "refund" ? q.status !== "expired" && !q.error : !q.settled))) {
          q.settlementNeedsReconciliation = true;
        }
      }
      for (const q of quotes.values()) {
        // A custom sale settled before a restart whose last label was not written (the sale core's
        // recover(): finish). Its change and payout are already in the journal above.
        if (q.sale && q.settled && !q.sale.outcome) {
          q.sale = { ...q.sale, outcome: q.settleReceipt?.kind === "failed_partial" ? "failed_partial" : "succeeded" };
          restoredStateNeedsWrite = true;
        }
        if (!["paid", "consumed"].includes(q.status) || q.settled || q.result || q.error
          || q.settlementNeedsReconciliation || q.refundOwed || q.executionNeedsReconciliation) continue;
        if (q.status === "paid" && q.runDeadlineAt === null) continue;
        if (q.status === "consumed" && q.runDeadlineAt != null) interruptedRuns.add(q);
        else q.executionNeedsReconciliation = true;
        restoredStateNeedsWrite = true;
      }
      const coverage = nanoFundingCoverage({ quotes: [...quotes.values()], owed });
      for (const id of coverage.unresolvedQuotes) {
        const q = quotes.get(id);
        if (q.status === "refunded") refundsNeedingReview.add(id);
        if (q.refundExpected && ["paid", "consumed"].includes(q.status) && !q.error) q.settlementNeedsReconciliation = true;
      }
      for (const debt of coverage.unsafeDebts) {
        if (debt.held) continue;
        debt.held = true;
        debt.at = Infinity;
        restoredStateNeedsWrite = true;
      }
      if (quotes.size || owed.length) log(`restored ${quotes.size} quote(s) and ${owed.length} queued send(s) from ${stateFile}`);
    } catch (e) {
      // Starting fresh could forget a paid run or an outstanding refund, then
      // overwrite the only recovery record. A missing first-run file is fine;
      // unreadable or corrupt money state requires operator recovery.
      if (e.code !== "ENOENT" || requireExistingState) throw new Error(`cannot restore gate state ${stateFile} — refusing to accept payments; recover the state file before restarting`, { cause: e });
    }
  }

  function prune() {
    if (maintenance) {
      try { maintenance.assertAdmitted(); }
      catch (error) { if (error.code === "SERVICE_DRAINING") return; throw error; }
    }
    const t = now();
    let changed = false;
    const unpaidTransfers = new Set(owed.map(o => o.fields?.paymentId));
    const { unresolvedQuotes } = nanoFundingCoverage({ quotes: [...quotes.values()], owed });
    for (const q of quotes.values()) {
      if (q.unpublished || q.depositPending) continue;
      if (q.status === "pending" && t > q.expiresAt) {
        q.status = "expired";
        resolveWaiters(q);
        changed = true;
      }
      // Retention may remove completed outcomes, never an unclaimed payment
      // or a run still in flight. Those records are outstanding obligations.
      const unfinished = unpaidTransfers.has(q.id) || unresolvedQuotes.has(q.id) || nanoQuoteClaim(q) > 0n
        || q.status === "paid" || (q.status === "consumed" && !q.result && !q.error);
      if (!unfinished && !q.historyUnproven && !nanoQuoteNeedsHistory(q, historyScan.coveredAt, t)
        && t - (q.completedAt ?? q.createdAt) > RETAIN_MS) { quotes.delete(q.id); changed = true; }
    }
    if (changed) persist();
  }

  /**
   * The wallet paid a model provider's invoice to `address` (ops.providerPayees): for a day from
   * now a send from it is that provider's refund (matchAmount). The wallet tells an address again
   * when it pays it an hour or more after it last told it (src/provider-payees.mjs), so the time
   * kept moves with the provider's latest invoices. With `persistNow`, a new address or a new time
   * is written at once (writes queued together are one), so a restart before any other write still
   * knows it until a day after that time; the wallet's own replay of what it already told waits for
   * the next write.
   */
  function noteProviderPayee(address, persistNow = true) {
    if (!checkAddress(address ?? "")) return;
    const key = accountKey(address), known = providerSources.has(key);
    if (!known && providerSources.size === 0) log("sends from the addresses this wallet pays model-provider invoices to are the provider's refunds; they never pay a quote");
    providerSources.delete(key); // newest last
    providerSources.set(key, now());
    dropOldProviderSources();
    if (persistNow) persist();
  }
  /** Forgets addresses past their day, and the oldest beyond PROVIDER_SOURCES_MAX; returns how many are left. */
  function dropOldProviderSources() {
    const t = now();
    for (const [key, at] of providerSources) {
      if (providerSources.size <= PROVIDER_SOURCES_MAX && t - at <= PROVIDER_SOURCE_MS) break;
      providerSources.delete(key);
    }
    return providerSources.size;
  }
  /** Whether `source` sent a model provider's refund to this wallet (noteProviderPayee, or the operator's list). */
  function providerRefund(source) {
    if (configuredProviderSources.size > 0 && configuredProviderSources.has(accountKey(source))) return true;
    if (providerSources.size === 0) return false;
    dropOldProviderSources();
    return providerSources.has(accountKey(source));
  }

  /**
   * An incoming amount either settles a pending quote or, on a dead quote,
   * bounces back. Matching is at GRAIN (1e-8 XNO) resolution — quotes are exact
   * multiples of it, so this accepts the exact send AND a send some wallet
   * padded with sub-display dust, while staying unambiguous (tagAmount enforces
   * bucket uniqueness across retained quotes).
   */
  function matchAmount(amountRaw, meta) {
    const amt = String(amountRaw);
    if (!/^\d+$/.test(amt)) return;
    const bucket = BigInt(amt) / GRAIN;
    for (const q of quotes.values()) {
      if (BigInt(q.amountRaw) / GRAIN !== bucket) continue;
      // A model provider's refund to the operator's wallet (providerSources) is the operator's
      // money: it never pays a quote, never names a quote's payer, and is never sent on as a
      // late payment's refund, whatever amount it lands on.
      if (providerRefund(meta.source)) {
        const seen = meta.hash ?? amt;
        if (!providerRefundsLogged.has(seen)) {
          if (providerRefundsLogged.size >= 256) providerRefundsLogged.clear();
          providerRefundsLogged.add(seen);
          log(`a send of ${rawToXno(amt, 30)} XNO from the model provider (${meta.source}) is its refund to this wallet, not the payment of quote ${q.id}`);
        }
        return;
      }
      if (q.unpublished || q.depositPending || q.payHash || q.refundOwed || !["pending", "expired"].includes(q.status)) return;
      const observedAt = now();
      if (meta.history) {
        const { height, local_timestamp: timestamp } = meta.history;
        const stamp = /^\d{1,12}$/.test(timestamp || "") ? Number(timestamp) * 1000 : 0;
        const recordedAt = stamp <= observedAt + 30_000 ? stamp : 0;
        if (recordedAt && recordedAt + 999 < q.createdAt) return;
        if (q.historyAfter != null && isNanoHistoryHeight(height) && BigInt(height) <= BigInt(q.historyAfter)) return;
        // A local node timestamp can screen old legacy receipts. An absent
        // timestamp requires the quote's confirmed-history height instead.
        if ((q.historyAfter != null && !isNanoHistoryHeight(height))
          || (q.historyAfter == null && !recordedAt && typeof ops.checkpoint === "function")) {
          if (!q.historyUnproven) { q.historyUnproven = true; persist(); }
          return;
        }
      }
      if (q.status === "pending") q.status = observedAt <= q.expiresAt ? "paid" : "expired";
      if (q.status === "paid") q.runDeadlineAt = null;
      if (!q.source && checkAddress(meta.source ?? "")) q.source = meta.source;
      q.payHash = q.payHash || meta.hash || null;
      q.paidAt ??= observedAt;
      delete q.historyUnproven;
      q.depositPending = meta.via;
      if (q.status === "expired") queueRefund(q, "late_payment");
      if (!stateFile) publishDeposit(q);
      return;
    }
  }

  /* ---------------- payment watcher: RPC polling + optional websocket ---------------- */

  let timer = null;
  let wsConnected = false;

  const anyPending = () => [...quotes.values()].some(q => !q.unpublished && statusOf(q) === "pending");
  // Recently expired quotes stay watched so a payment that arrives too late is
  // noticed and bounced straight back instead of silently kept.
  // Someone is waiting on money to ARRIVE — poll fast, a caller is blocked on it.
  const anyPaymentWatchable = () => {
    const t = now();
    return [...quotes.values()].some((q) =>
      !q.unpublished && (q.depositPending || q.status === "pending"
        || (q.status === "expired" && !q.payHash && (t - q.expiresAt < NANO_LATE_WATCH_MS || nanoQuoteNeedsHistory(q, historyScan.coveredAt, t)))));
  };
  // Keep ticking for the owed queue too, but that is money going OUT on its own
  // backoff (OWED_BACKOFF_MS) — it must never pull the receivable poll up to
  // payment speed. A queued refund used to make anyWatchable() true forever,
  // which pinned scan() at one `receivable` call every 5s for as long as the
  // refund kept failing — and since a refund typically fails because the RPC is
  // throttling, that poll fed the very rate limit that was blocking it. One
  // failed refund held the loop for 34h and 5,158 calls on 2026-07-23/25.
  const anyWatchable = () => restoredStateNeedsWrite || persistenceFailed || owed.some(o => !o.held) || anyPaymentWatchable();

  function initialHistoryFloor() {
    let floor = null;
    for (const q of quotes.values()) {
      if (q.unpublished || q.payHash || !["pending", "expired"].includes(q.status)) continue;
      if (q.historyAfter == null) return null;
      const height = BigInt(q.historyAfter);
      if (floor === null || height < floor) floor = height;
    }
    return floor;
  }

  async function readHistoryPage(head, raw, { height = null, existingPayments = false } = {}) {
    const request = { action: "account_history", account: address, count: String(HISTORY_PAGE),
      ...(head && { head }), ...(raw && { raw: "true" }) };
    const page = await ops.rpc(request, undefined, existingPayments ? { existingPaymentHistory: true } : undefined);
    if (raw) {
      const proved = checkedAnchoredNanoHistory(page, request, checkAddress, height);
      return { entries: proved.history, next: proved.previous };
    }
    if (page?.history !== "" && !Array.isArray(page?.history)) throw new Error("Invalid Nano history page");
    if (page.account && page.account.replace(/^xrb_/, "nano_") !== address.replace(/^xrb_/, "nano_")) throw new Error("Nano history returned the wrong account");
    const entries = [];
    let lastHeight = null;
    for (const row of page.history || []) {
      if (!isNanoHistoryHash(row?.hash)) throw new Error("Invalid Nano history block hash");
      if (row.height !== undefined) {
        const height = isNanoHistoryHeight(row.height) ? BigInt(row.height) : 0n;
        if (height === 0n || (lastHeight !== null && height >= lastHeight)) throw new Error("Invalid Nano history block order");
        lastHeight = height;
      }
      if (![false, "false"].includes(row.confirmed)) entries.push({ ...row, hash: row.hash.toUpperCase() });
    }
    if (page.previous != null && !/^0{64}$/.test(page.previous) && !isNanoHistoryHash(page.previous)) throw new Error("Invalid Nano history continuation");
    const next = isNanoHistoryHash(page.previous) ? page.previous.toUpperCase() : null;
    if (next && head === next) throw new Error("Nano history continuation did not advance");
    return { entries, next };
  }

  function receivableBlocks(reply) {
    const blocks = reply?.blocks;
    if (verifyPaymentReads && blocks !== "" && (!blocks || typeof blocks !== "object" || Array.isArray(blocks))) {
      throw new Error("Invalid Nano receivable window");
    }
    return blocks && typeof blocks === "object" ? Object.entries(blocks) : [];
  }

  async function readPaymentWindow({ existingPayments = false, historyHead = null, historyHeight = null } = {}) {
    if (verifyPaymentReads && ops.readPaymentWindow) {
      try {
        const { receivable, history } = await ops.readPaymentWindow({ existingPayments, historyHead, historyHeight });
        return { blocks: receivableBlocks(receivable), history: history && {
          anchored: true, page: { entries: history.history, next: history.previous },
        } };
      } catch (error) {
        // Keep finding already-issued payments when the standby has enough
        // budget to corroborate receivables but cannot also read history.
        if (!existingPayments || error?.code !== "NANO_RPC_STANDBY_BUDGET" || error.receivableUnavailable) throw error;
      }
    }
    const receivable = await ops.rpc({ action: "receivable", account: address, count: String(RECEIVABLE_COUNT), threshold: "1",
      source: "true", include_only_confirmed: "true" });
    return { blocks: receivableBlocks(receivable), history: null };
  }

  async function readLatestHistory({ existingPayments = false } = {}) {
    const anchor = ops.checkpoint?.()?.confirmed;
    const anchored = isNanoHistoryHash(anchor?.hash);
    if (verifyPaymentReads && (!anchored || !isNanoHistoryHeight(anchor.blockCount))) {
      throw new Error("Nano payment history lacks a confirmed checkpoint");
    }
    const page = await readHistoryPage(anchored ? anchor.hash.toUpperCase() : null, anchored,
      { height: anchored ? anchor.blockCount : null, existingPayments });
    return { anchored, page };
  }

  function recordPaymentRead(ready, sequence) {
    // A response from an older overlapping read must not erase newer evidence.
    if (verifyPaymentReads && (!lastPaymentRead || sequence >= lastPaymentRead.sequence)) {
      lastPaymentRead = { ready, sequence, at: monotonicNow() };
    }
  }

  function recentPaymentRead() {
    if (!lastPaymentRead) return null;
    const age = monotonicNow() - lastPaymentRead.at;
    const interval = lastPaymentRead.ready ? QUOTE_READ_PROOF_TTL_MS : QUOTE_READ_RETRY_MS;
    return age >= 0 && age < interval ? lastPaymentRead.ready : null;
  }

  async function paymentReadsReady() {
    const recent = recentPaymentRead();
    if (recent !== null) return recent;
    // Idle wallets have no regular incoming scan. Concurrent quoters share
    // this read-only probe without waiting for outgoing transfers or for PoW.
    quoteReadInFlight ||= (async () => {
      const sequence = ++paymentReadSequence;
      try {
        const { history } = await readPaymentWindow();
        if (!history) await readLatestHistory();
        recordPaymentRead(true, sequence);
      } catch (error) {
        recordPaymentRead(false, sequence);
        // Log only a fixed code. RPC errors can contain endpoints or bodies.
        log(`Nano checkout could not verify the payment reads (${nanoReadFailureCode(error) ?? "unverified"})`);
      }
    })().finally(() => { quoteReadInFlight = null; });
    await quoteReadInFlight;
    return recentPaymentRead() === true;
  }

  function inspectHistory(entries, stop, floor) {
    for (const entry of entries) {
      if (entry.hash === stop || (floor !== null && isNanoHistoryHeight(entry.height) && BigInt(entry.height) <= floor)) return true;
      if (["receive", "open"].includes(nanoHistoryKind(entry))) {
        matchAmount(entry.amount, { source: entry.account, hash: entry.hash, via: "history poll", history: entry });
      }
    }
    return false;
  }

  async function saveHistory(next) {
    await commitDeposits();
    const previous = historyScan;
    if (JSON.stringify(next) === JSON.stringify(previous)) return;
    historyScan = next;
    let saved = false;
    try { saved = await persist(); }
    finally { if (!saved) historyScan = previous; }
    if (!saved) throw new Error("Could not save Nano payment history progress");
    if (previous.backfill && !next.backfill) {
      for (const q of quotes.values()) if (q.status === "expired" && !q.payHash) resolveWaiters(q);
    }
  }

  /** Pocketed payments disappear from receivable. Inspect the latest page for
   * quick confirmation, while a fixed backfill resumes older pages across
   * ticks and restarts until it reaches the last completed checkpoint. */
  async function scanHistory(startedAt, fullReceivableWindow, history, historyHead) {
    const prior = historyScan;
    const replay = prior.backfill;
    const batch = replay ? { ...replay } : { newest: null, next: null, startedAt, fullReceivableWindow };
    delete batch.quotaDeferred;
    const floor = prior.through === null ? initialHistoryFloor() : null;
    const readOrDefer = async read => {
      try { return await read(); }
      catch (error) {
        if (error?.code === "NANO_RPC_STANDBY_BUDGET" && batch.next) {
          await saveHistory({ ...prior, backfill: { ...batch, quotaDeferred: true } });
        }
        throw error;
      }
    };
    const { anchored, page: first } = history ?? await readOrDefer(async () => historyHead
      ? { anchored: true, page: await readHistoryPage(historyHead, true, { height: batch.nextHeight ?? null, existingPayments: true }) }
      : readLatestHistory({ existingPayments: true }));
    let firstPage = first;
    if (replay && !historyHead) {
      inspectHistory(first.entries, replay.newest || prior.through, floor);
      firstPage = null;
    }

    for (let used = firstPage ? 0 : 1; used < HISTORY_MAX_PAGES; used++) {
      const page = firstPage ?? await readOrDefer(() => readHistoryPage(batch.next, anchored,
        { height: batch.nextHeight ?? null, existingPayments: true }));
      firstPage = null;
      // A completed cursor must still be visible if an older release resumes
      // with the default history mode, which skips change and epoch blocks.
      batch.newest ??= page.entries.find(entry => ["send", "receive", "open"].includes(nanoHistoryKind(entry)))?.hash ?? null;
      const reached = inspectHistory(page.entries, prior.through, floor);
      if (reached || !page.next) {
        if (!reached && prior.through) throw new Error("Nano history ended before the saved checkpoint");
        const through = batch.newest || prior.through;
        const refreshCoverage = prior.coveredAt === null || through !== prior.through || batch.startedAt - prior.coveredAt >= 30_000;
        const coveredAt = !batch.fullReceivableWindow && refreshCoverage ? Math.max(prior.coveredAt ?? 0, batch.startedAt) : prior.coveredAt;
        return saveHistory({ through, coveredAt, backfill: null });
      }
      batch.next = page.next;
      if (anchored) {
        batch.nextHeight = (BigInt(page.entries.at(-1).height) - 1n).toString();
        batch.advancedAt = Math.max(batch.advancedAt ?? batch.startedAt, now());
      } else {
        delete batch.nextHeight;
        delete batch.advancedAt;
      }
    }
    await saveHistory({ ...prior, backfill: batch });
  }

  async function scan() {
    await commitDeposits();
    await recordRestoredState();
    prune();
    await retryOwed();
    // Only the owed queue left → retryOwed above is the whole job. Skip the
    // receivable/history reads: nobody is waiting for an incoming payment, so
    // asking the node about one is pure load on an endpoint that is usually
    // already throttling us (that is why the refund is queued at all).
    if (!anyPaymentWatchable()) return;
    const startedAt = now();
    const sequence = ++paymentReadSequence;
    const replay = historyScan.backfill?.quotaDeferred ? historyScan.backfill : null;
    const historyHead = replay?.next ?? null;
    try {
      const { blocks, history } = await readPaymentWindow({ existingPayments: true, historyHead, historyHeight: replay?.nextHeight ?? null });
      for (const [hash, v] of blocks) {
        const amount = typeof v === "object" && v !== null ? v.amount : v; // nodes return "raw" or {amount, source}
        const source = typeof v === "object" && v !== null ? v.source : null;
        matchAmount(amount, { source, hash, via: "receivable poll" });
      }
      await commitDeposits();
      // A full window means blocks beyond it are invisible — ask the wallet to
      // pocket (queued housekeeping, never blocks a payment) so the overflow
      // reappears in account_history, which the walk below reads exhaustively.
      if (blocks.length >= RECEIVABLE_COUNT && ops.pocket) {
        ops.pocket().catch(() => {}); // best-effort; the next tick retries
      }
      if (anyPaymentWatchable()) {
        await scanHistory(startedAt, blocks.length >= RECEIVABLE_COUNT, history, historyHead);
        if (!historyHead) recordPaymentRead(true, sequence);
      }
    } catch (error) {
      recordPaymentRead(false, sequence);
      throw error;
    }
  }

  /*
   * Consecutive-failure backoff for the scan itself. retryOwed() has had a
   * backoff since day one; the receivable poll beside it had none, so a node
   * answering 429 was re-asked at the full poll rate indefinitely. Doubling from
   * the base interval keeps a genuinely pending payment responsive (a transient
   * blip costs one or two slow ticks); the 60s ceiling means a sustained outage
   * settles to 60 receivable calls/hour instead of 720 (ws up, 5s base: 10, 20,
   * 40, 60…; ws down, 1s base: 2, 4, 8, 16, 32, 60…).
   */
  const SCAN_BACKOFF_CAP_MS = 60 * 1000; // a quote only lives ~15min — never go quiet longer than this
  let scanFails = 0;
  let scanning = null, stopped = false;

  // A verified scan normally makes three calls per peer. Leave capacity
  // for funding reads in the middle of a quote, without slowing settlement,
  // retries, or the first and last seconds. watchNow() wakes new quotes.
  function verifiedPollFloor() {
    if (!verifyPaymentReads || historyScan.backfill || restoredStateNeedsWrite || persistenceFailed
        || owed.some(o => !o.held)) return 0;
    const t = now();
    let interval = 20_000; // only late deposits remain
    for (const q of quotes.values()) {
      if (q.depositPending) return 0;
      if (q.unpublished || statusOf(q) !== "pending") continue;
      const remaining = q.expiresAt - t;
      if (scanFails || t - q.createdAt < FAST_WATCH_MS || remaining <= FAST_WATCH_MS) return 0;
      interval = Math.min(interval, 5_000, remaining - FAST_WATCH_MS);
    }
    return interval;
  }

  function tick() {
    // tick() nulls `timer` and then awaits, so for the whole duration of a scan
    // every ensureWatching() call sees no timer and starts ANOTHER scan on top
    // of it. That is what let concurrent retryOwed() passes double-send (see the
    // o.sending guard). Belt and braces: never run two scans at once — the one
    // in flight schedules the next tick when it finishes.
    if (scanning) return scanning;
    if (stopped) return Promise.resolve();
    timer = null;
    // Startup may have restored quotes under a maintenance permit. Use
    // the regular poll loop to reconnect after admission reopens.
    if (wsUrl && !ws && anyPending()) connectWs();
    // A completed backfill can end behind a brand-new receipt. Fetch the
    // current head on the usual next tick before slowing down.
    const continuingHistory = !!historyScan.backfill;
    scanning = (maintenance ? maintenance.run(scan, "background") : scan()).then(
      () => { scanFails = 0; },
      (e) => {
        if (e.code === "SERVICE_DRAINING") return;
        scanFails++;
        // Log the first few, then only every 12th — a stuck endpoint used to
        // write one line per poll (5,158 in 34h), burying everything else.
        if (scanFails <= 3 || scanFails % 12 === 0) {
          log(`payment scan failed (${e.message}) — will retry` +
            (scanFails > 3 ? ` (${scanFails} consecutive failures)` : ""));
        }
      },
    ).then(() => {
      scanning = null;
      if (stopped || !anyWatchable()) return;
      // A live websocket leaves polling as a safety net.
      let delay = Math.max(pollMs, wsConnected ? 5_000 : 0, continuingHistory ? 0 : verifiedPollFloor());
      // Only back off the tick when a scan actually failed. Owed-only ticks keep
      // the base cadence on purpose: with the RPC skipped above they are a local
      // array check costing nothing, so there is no reason to slow the retry.
      if (scanFails > 0) delay = Math.min(delay * 2 ** Math.min(scanFails, 10), SCAN_BACKOFF_CAP_MS);
      timer = setTimeout(tick, delay);
      if (timer.unref) timer.unref();
    });
    return scanning;
  }

  function ensureWatching() {
    connectWs();
    if (!timer) tick();
  }

  /*
   * A backed-off timer must not delay a caller who just arrived: their quote has
   * its own 15-minute life and did not cause the earlier failures. Only the
   * quote-creation path may do this. Doing it in ensureWatching() instead looks
   * equivalent and is not: waitForPayment() calls ensureWatching() on every
   * iteration, and each open /x402/watch stream re-enters it on a 25s ceiling
   * for the life of the quote (src/http.mjs). That would zero the backoff every
   * 25s per watcher — continuously, and precisely while the RPC is struggling.
   */
  function watchNow() {
    scanFails = 0;
    if (timer) { clearTimeout(timer); timer = null; }
    ensureWatching();
  }

  let ws = null, openingTimer = null, reconnectAt = 0;
  let wsEverFailed = false;
  function disconnectWs(socket) {
    if (socket !== ws) return; // closing an old socket must not evict its replacement
    ws = null;
    clearTimeout(openingTimer);
    if (wsConnected && !stopped) log("Nano websocket disconnected — falling back to polling");
    wsConnected = false;
    reconnectAt = monotonicNow() + 10_000;
    try { socket.close(); } catch { /* already closed */ }
  }

  function connectWs() {
    if (stopped || !wsUrl || ws || monotonicNow() < reconnectAt || (maintenance && !maintenance.accepting())) return;
    if (typeof WebSocket === "undefined") {
      if (!wsEverFailed) { wsEverFailed = true; log("--nano-ws ignored: no global WebSocket (needs Node ≥ 21)"); }
      return;
    }
    let socket;
    try { socket = new WebSocket(wsUrl); }
    catch {
      // URL and transport errors can contain provider credentials.
      reconnectAt = monotonicNow() + 10_000;
      log("Nano websocket failed to open — falling back to polling");
      return;
    }
    ws = socket;
    openingTimer = setTimeout(() => disconnectWs(socket), 10_000);
    openingTimer.unref?.();
    socket.onclose = socket.onerror = () => disconnectWs(socket);
    socket.onopen = () => {
      if (ws !== socket || wsConnected) return;
      if (stopped || (maintenance && !maintenance.accepting())) return disconnectWs(socket);
      clearTimeout(openingTimer);
      try { socket.send(JSON.stringify({ action: "subscribe", topic: "confirmation", options: { accounts: [address] } })); }
      catch { disconnectWs(socket); return; }
      wsConnected = true;
      log("Nano websocket connected — payment detection is push-based");
    };
    socket.onmessage = ev => {
      if (ws !== socket || !wsConnected || stopped || typeof ev.data !== "string" || ev.data.length > 64 * 1024) return;
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      const message = m?.message, block = message?.block;
      // Ignore malformed notifications. The independent RPC poll continues.
      if (m?.topic !== "confirmation" || block?.subtype !== "send" || block.link_as_account !== address
          || typeof block.account !== "string" || !checkAddress(block.account) || !isNanoHistoryHash(message.hash)
          || typeof message.amount !== "string" || !/^[1-9]\d{0,38}$/.test(message.amount) || BigInt(message.amount) >= 2n ** 128n) return;
      const observe = async () => {
        matchAmount(message.amount, { source: block.account, hash: message.hash, via: "websocket" });
        await commitDeposits();
      };
      (maintenance ? maintenance.run(observe, "background") : observe()).catch(error => {
        if (error.code !== "SERVICE_DRAINING") log("Websocket payment observation needs retry through polling");
      });
    };
  }

  /* ---------------- MCP-facing results ---------------- */

  const payUrl = (q) => `${publicBase}/pay/${q.id}`;
  const nanoUri = (q) => `nano:${address}?amount=${q.amountRaw}`;

  const watchUrl = (q) => `${publicBase}/x402/watch/${q.id}`;

  function paymentRequiredResult(q, lead = null) {
    // Three sequential phases — never parallel:
    //   1) this tools/call HANGS UP with pay instructions (payUrl for the human)
    //   2) agent opens watchUrl SSE (agent-only) until it closes with paid
    //   3) agent opens tools/call + _payment_id = the RESULTS stream only
    // watchUrl rides in structuredContent for the agent; the human-facing text
    // never mentions it (agents used to relay it next to payUrl — don't).
    const pUrl = payUrl(q);
    const wUrl = watchUrl(q);
    const x402 = {
      paymentId: q.id,
      payUrl: pUrl,
      // Agent-only payment-monitor SSE. Open it the moment you have this quote —
      // never show this URL to the user (they get payUrl only).
      watchUrl: wUrl,
      // Sequential phases. blocking:false — do NOT open the results tools/call while
      // payment is still pending; that used to hold one SSE through pay+run and race
      // the watch stream in parallel.
      blocking: false,
      phases: ["pay", "watch", "results"],
      // Lead with the watch imperative: agents that only skim `next` must still
      // open the monitor SSE as soon as they have the payment link.
      next: `On this payment link: show the user ONLY ${pUrl}, and IMMEDIATELY open the payment-monitor SSE yourself: GET ${wUrl} (Accept: text/event-stream). Never show the watch URL to the user. Wait until that stream CLOSES with status "paid" (done:true + next). ONLY THEN call this SAME tool with identical arguments plus "_payment_id": "${q.id}" — that is the RESULTS stream. Do not open results while the watch is still open. Paying is the consent; do not wait for a human "go".`,
      uri: nanoUri(q),
      address,
      amountRaw: q.amountRaw,
      amountXno: rawToXno(q.amountRaw),
      amountUsd: amountUsdOf(q),
      expiresAt: new Date(q.expiresAt).toISOString(),
    };
    // Agents relay this text to humans — keep the payUrl line user-safe. The
    // agent-only watch URL is stated with an explicit "do not show the user"
    // so the agent has a concrete URL to open without mistaking it for the link
    // to hand over.
    const expMin = Math.max(1, Math.round((q.expiresAt - now()) / 60_000));
    // A custom sale (lead) states its own exact terms and failure terms instead of the deposit's.
    const text =
      (lead != null ? `${lead}\n\n` :
        `PAYMENT REQUIRED — this tool takes a ${exactUsd(q.usd)} deposit (exactly ${rawToXno(q.amountRaw)} XNO), paid in Nano. No account needed. ` +
        `The actual price is the run's metered model cost + 20%; everything above that comes back to the paying wallet as change after the run. ${LOST_FILE_TERMS}${q.failTerms === FAIL_TERMS ? ` ${TOOL_FAILURE_TERMS}` : ""}\n\n`) +
      `This call is done — hang up. On this payment link, do BOTH of these now:\n` +
      `1. Show your user ONLY this payment link (QR to scan; green check when paid). Do not show them any other URL or the wallet address:\n` +
      `   ${pUrl}\n` +
      `2. YOU IMMEDIATELY open and watch this payment-monitor SSE (agent-only — NEVER show this URL to the user):\n` +
      `   ${wUrl}\n` +
      `   Wait until that stream CLOSES with status "paid" (done:true + next).\n` +
      `3. ONLY AFTER the watch stream closes paid: call this tool again with the SAME arguments plus "_payment_id": "${q.id}". That call is the RESULTS stream` +
      (q.etaMs ? ` (typically ~${fmtDur(q.etaMs)})` : "") + ` — it runs and returns the result. Do not open the results call while still watching for payment.\n\n` +
      `Manual-pay fallback (only if the user can't use the link): send exactly ${rawToXno(q.amountRaw)} XNO (${q.amountRaw} raw) to ${address} — ` +
      `the exact amount is how the payment is recognized (URI: ${nanoUri(q)}).` +
      // A custom quote says what an amount the watcher does not match comes to (it is not returned
      // by itself), and when a paid quote must be run by (watchRunDeadline).
      (lead != null ? ` ${STRAY_SEND_WORDS}` : "") + `\n` +
      `This quote expires in about ${expMin} minute${expMin === 1 ? "" : "s"} (${x402.expiresAt}).` +
      (lead != null ? (q.sale?.runBy ? ` ${runByWords(q)}` : "") : q.failTerms === FAIL_TERMS ? "" : ` If the run fails after payment, the payment is refunded automatically.`);
    return { content: [{ type: "text", text }], structuredContent: { x402 } };
  }

  const errResult = (text) => ({ content: [{ type: "text", text }], isError: true });

  /**
   * What a quote's amount is worth at its locked rate: a custom quote's amount is its cap plus
   * a tag that always comes back, so it is a little more than its cap (q.usd, price.maxUsd).
   * A saved tool's is its deposit, as before.
   */
  const amountUsdOf = (q) => (q.sale ? Number(usdOfNano(nanoOfAtomic(BigInt(q.amountRaw), { usdNano: q.pair.usdNano, atomic: q.pair.raw }))) : q.usd);
  /** A paid custom quote's run deadline (watchRunDeadline), as its quote and its watch stream state it. */
  const runByWords = (q) => `Once paid, it must be started by ${new Date(q.sale.runBy).toISOString()}: if it is not, it does not run and everything you sent is refunded automatically.`;

  /* ---------------- public surface ---------------- */

  /**
   * Terminal-state instructions for an agent watching this quote settle
   * (/x402/watch SSE or /x402/status poll). Pending quotes have no `next` —
   * the stream is still open. Once settled, the watch SSE closes with these
   * instructions so the agent knows how to open the result stream (tools/call
   * with _payment_id) rather than sitting on a bare "paid" with no next step.
   */
  function nextFor(q) {
    if (refundsNeedingReview.has(q.id)) return "The Nano payment was received. Its refund needs reconciliation. Keep the original payment ID.";
    if (q.settlementNeedsReconciliation) return "The Nano settlement for this payment needs reconciliation. Keep the original payment ID.";
    if (q.executionNeedsReconciliation) return "The execution history for this Nano payment needs reconciliation. Keep the original payment ID.";
    if (interruptedRuns.has(q)) return "The server is recording the interrupted Nano workflow. Keep the original payment ID.";
    if (q.settled === true && !q.result && !q.error) {
      return "Payment already settled before restart. Result text was not retained and this payment will not run the workflow again. Request a new quote to generate another result.";
    }
    if (!q || q.status === "pending") return undefined;
    if (q.status === "paid" && !customWorkflows && q.tool === RUN_NOODLE && !q.settled && !q.error) {
      return `Payment received — this watch stream is done; hang it up. ${soldBeforeFlagOffWords(q, "paid")}`;
    }
    if (q.status === "paid" || q.status === "consumed") {
      return `Payment received — this watch stream is done; hang it up. ` +
        `NOW open the RESULTS stream: call the SAME tool with identical arguments plus "_payment_id": "${q.id}". ` +
        `That tools/call runs the workflow (progress heartbeats on a streaming transport) and returns the result. ` +
        `Do not open a results tools/call before the watch closes, and do not keep this watch open in parallel with the results call.` +
        (q.status === "paid" && q.sale?.runBy && !q.settled && !q.error
          ? ` If it is not started by ${new Date(q.sale.runBy).toISOString()}, everything you sent is refunded automatically.` : "");
    }
    if (q.status === "expired") {
      if (q.payHash) return q.refundOwed && !q.refundOwed.held
        ? "Payment arrived after this quote expired. Its Nano refund is pending."
        : "Payment arrived after this quote expired. Its Nano refund needs reconciliation.";
      return `Quote expired unpaid — call the tool again without _payment_id for a fresh quote.`;
    }
    if (q.status === "refunded") {
      return `Payment was refunded${q.source ? ` to ${q.source}` : ""} — call the tool again without _payment_id to retry.`;
    }
    return undefined;
  }

  /* ---------------- custom graphs, sold through the sale core ---------------- */
  //
  // With customWorkflows (NANOODLE_CUSTOM_RAILS=nano) this rail sells run_noodle as the NEAR
  // rail does: the sale core (src/sale/workflow-sale.mjs) checks and binds the graph, prices it
  // on exact-1 terms (the most these models can cost + 20%), runs the bound graph once, meters
  // it, settles it (or, for a run that fails after billable steps ran, charges their model cost
  // and returns what they produced), and decides what a record still needs. This gate keeps
  // only what is Nano's: the amount tag, payment matching, the state file, and the owed-send
  // journal that every send of a sale goes through (salePort). A custom quote keeps its terms
  // in `q.sale` (savedSale). Saved tools keep their deposit terms (priceFor, settlement()).
  //
  // A custom quote's record never leaves the statuses every reader knows (pending, paid,
  // consumed, expired, refunded): a settled run is `settled` with a settleReceipt whose `kind`
  // says success or failed_partial, a refund is the journal's `refund` and the quote's error,
  // and `q.sale.outcome` names how the sale ended.

  const sale = createWorkflowSale({
    limits: customLimits,
    // Saved tools keep their deposit terms here, so the core never prices one on this rail.
    catalogsFor: async () => { throw new Error("saved tools are not sold through the sale core on the Nano rail"); },
    runLimitMs: executionLimit, now,
  });
  const SALE_LIMITS = { ...DEFAULT_LIMITS, ...(customLimits || {}) };
  /** A quote of a custom sale, or a run_noodle quote whose sale record an older release dropped (refundUnsupported). */
  const saleQuote = (q) => Boolean(q.sale) || q.tool === RUN_NOODLE;

  /*
   * Admission of new custom quotes (MAX_HELD_CUSTOM_QUOTES above). A client is the key the HTTP
   * layer gives (ctx.client), kept on the quote it was given in memory only (q.clientScopes, never
   * written): a restart forgets who holds what, and the server-wide caps still hold. A held quote
   * is an unpaid custom quote, open or expired; once paid it never counts against anyone.
   */
  const heldCustom = (q, t = now()) => Boolean(q.sale) && !q.unpublished && !q.payHash && !q.depositPending
    && (q.status === "pending" || q.status === "expired") && t - q.createdAt <= RETAIN_MS;
  /** Open and held custom quotes, and how many each client scope holds (bounded by the quotes kept). */
  function customQuoteCounts() {
    const t = now();
    let open = 0, held = 0;
    const byScope = new Map();
    for (const q of quotes.values()) {
      if (!heldCustom(q, t)) continue;
      held++;
      if (q.status === "pending" && t <= q.expiresAt) open++;
      for (const key of q.clientScopes ?? []) byScope.set(key, (byScope.get(key) || 0) + 1);
    }
    return { open, held, byScope };
  }
  const clientCustomRequests = new Map(); // client scope -> its quote requests in progress
  let customQuoteRequests = 0;
  const customScopes = (client) => (maxCustomQuotesPerClient > 0 ? nearQuoteScopes(client) : []);
  /** Why a new custom quote for `client` is refused now, or null. A request in progress holds its place in the server-wide caps. */
  function customQuoteRefusal(client) {
    const counted = customQuoteCounts();
    const open = counted.open + customQuoteRequests, held = counted.held + customQuoteRequests;
    if (open >= maxOpenCustomQuotes || held >= maxHeldCustomQuotes) return CUSTOM_BUSY;
    const scopes = customScopes(client);
    if (!scopes.length) return null;
    if (open * NEAR_QUOTES_BUSY_SHARE < maxOpenCustomQuotes && held * NEAR_QUOTES_BUSY_SHARE < maxHeldCustomQuotes) return null;
    // The room left is shared as if NEAR_QUOTES_ROOM_CLIENTS more clients wanted it.
    const room = Math.min((maxOpenCustomQuotes - open) / maxOpenCustomQuotes, (maxHeldCustomQuotes - held) / maxHeldCustomQuotes);
    const each = Math.min(maxCustomQuotesPerClient, Math.max(1, Math.floor(room * NEAR_QUOTES_ROOM_CLIENTS)));
    return scopes.some((s) => (counted.byScope.get(s.key) || 0) >= s.share * each) ? CUSTOM_CLIENT_AT_LIMIT : null;
  }
  /** A new custom quote, admitted (customQuoteRefusal) and counted against the client that asked for it. */
  async function admitCustomQuote(ctx, quoteIt) {
    const client = typeof ctx?.client === "string" && ctx.client ? ctx.client : null;
    const scopes = customScopes(client);
    const scope = scopes.at(-1)?.key ?? null;
    if (scope != null && customQuoteRequests >= NEAR_QUOTE_REQUESTS_BUSY && (clientCustomRequests.get(scope) || 0) >= MAX_NEAR_QUOTE_REQUESTS_PER_CLIENT) {
      return errResult(CUSTOM_REQUESTS_FROM_CLIENT);
    }
    const refused = customQuoteRefusal(client);
    if (refused) return errResult(refused);
    customQuoteRequests++;
    if (scope != null) clientCustomRequests.set(scope, (clientCustomRequests.get(scope) || 0) + 1);
    try {
      const result = await quoteIt();
      const q = !result?.isError ? quotes.get(result?.structuredContent?.x402?.paymentId) : null;
      if (q && scopes.length) q.clientScopes = scopes.map((s) => s.key);
      return result;
    } finally {
      customQuoteRequests--;
      if (scope != null) {
        const left = clientCustomRequests.get(scope) - 1;
        if (left > 0) clientCustomRequests.set(scope, left); else clientCustomRequests.delete(scope);
      }
    }
  }
  /** XNO/USD of a pair, as a decimal (nano-USD, floored): the rate a quote's amounts use. */
  const xnoUsdText = (pair) => usdOfNano(pair.usdNano * RAW_PER_XNO / pair.raw);
  const exactXno = (raw) => `${rawToXno(raw, 30)} XNO`;

  /**
   * How the sale sees a custom quote's status. `consumed` is a claimed quote whose run has not
   * been written as started: the core's first write ("running") says it started.
   */
  function saleStatus(q) {
    const outcome = q.sale?.outcome;
    if (outcome === "succeeded") return "settled";
    if (outcome || q.error || q.status === "refunded") return "failed";
    if (q.settled) return "running";
    return q.status === "consumed" ? "paid" : q.status;
  }

  /**
   * A custom quote in the sale's names (the RailPort's read). Never throws: what an odd record
   * lacks is null, and the sale refuses to run such a record (QUOTE_UNREADABLE).
   */
  function saleView(q) {
    const s = q.sale ?? {};
    const nano = (v) => { try { return parseUsdNano(v); } catch { return null; } };
    const r = q.settleReceipt;
    return {
      id: q.id, status: saleStatus(q), terms: s.terms ?? null,
      paidAtomic: q.amountRaw, baseAtomic: s.capRaw ?? null,
      capNano: nano(s.depositUsd), estimateNano: nano(s.estimatedCostUsd),
      capAtomic: typeof s.capRaw === "string" && /^[0-9]{1,40}$/.test(s.capRaw) ? BigInt(s.capRaw) : null,
      lines: linesOfItems(s.items),
      depositUsd: s.depositUsd, estimatedCostUsd: s.estimatedCostUsd,
      pair: { usdNano: q.pair.usdNano.toString(), atomic: q.pair.raw.toString() }, xnoUsd: rateDisplay(q.pair),
      // Nano has no fee and no minimum: change goes back down to 1 raw.
      grid: GRAIN, minRefundAtomic: 1n,
      // The fee is paid to the author in raw as it was charged (settleSale): the core converts nothing.
      author: null,
      bound: true, boundGraphHash: s.boundGraphHash ?? null, catalogDefaults: Array.isArray(s.catalogDefaults) ? s.catalogDefaults : [],
      savedWorkflowKey: null, deliver: "all",
      settlement: q.settled && r?.terms === TERMS.EXACT
        ? { refundAtomic: r.change, kind: r.kind === "failed_partial" ? "failed_partial" : "success" } : null,
      finishedAt: q.completedAt ?? null, outcome: s.outcome ?? (q.error ? "run_failed" : null),
      refundId: q.refundOwed || q.transferReceipts?.refund ? `${q.id}:refund` : null,
      // A payer this rail cannot name cannot be refunded by it: the operator settles it (recordRunFailure's words).
      refundWaived: !checkAddress(q.source ?? ""),
      stray: false, runBy: s.runBy, expiresAt: q.expiresAt,
    };
  }

  /**
   * A sale ended without a result and everything paid comes back: the refund intent and the
   * failure, recorded together (the caller persists them before anything is sent). Only this
   * server's fixed sentences are written to disk; the step it failed at and the details stay in
   * memory, as every failure's details do on this rail.
   */
  function saleFailed(q, { outcome, error, notStarted = false, absorbed = null, at = now() }) {
    queueRefund(q, SALE_REFUND_REASON[outcome] ?? "run_failed");
    q.error = error;
    const fixed = saleFixedWord(error);
    q.errorPersist = outcome === "abandoned" || outcome === "interrupted" || error === SALE_UNSUPPORTED ? error
      : `${fixed ? error : SALE_FAILED_KEPT}\n\nDetails: (error details not retained across restarts)`;
    q.completedAt ??= at;
    if (q.sale) q.sale = { ...q.sale, outcome, ...(notStarted && { notStarted: true }), ...(absorbed && { absorbed }) };
  }

  /**
   * A recorded settlement (the core's settlementFields), with its change and the author's fee
   * queued in the same write. A failed_partial one follows design 4.5: settled, `kind`, the rest
   * sent as change, never a refund, no author payout.
   */
  function settleSale(q, st, stash) {
    const success = st.kind !== "failed_partial";
    const author = success && !st.feeWaived ? q.sale?.author ?? null : null;
    q.settleReceipt = {
      terms: TERMS.EXACT, kind: st.kind, known: true, costUsd: Number(st.meteredUsd), meteredUsd: st.meteredUsd, exact: st.exact,
      capped: st.capped, take: st.takeRaw, change: st.refundAtomic, author: Boolean(author), authorAddress: author,
      costRaw: st.costRaw, chargedRaw: st.chargedRaw, nodes: st.nodes,
      ...(st.limitHit && { limitHit: st.limitHit }), ...(st.overrun && { overrun: true }), ...(st.feeWaived && { feeWaived: st.feeWaived }),
    };
    q.settled = true;
    q.completedAt = now();
    // A failed run's outputs are never written to disk; a success's text never is either (persist()).
    q.textOutput = success ? Boolean(stash?.res?.textOutput) : true;
    if (success && stash?.body) {
      const body = stash.body;
      q.result = { ...body, content: [...(body.content || []), { type: "text", text: saleReceipt(q) }],
        structuredContent: { ...(body.structuredContent || {}), receipt: saleReceiptView(q) } };
    }
    const fields = { paymentId: q.id, tool: q.tool };
    const take = BigInt(st.takeRaw), change = BigInt(st.refundAtomic);
    if (author && take > 0n) queueOwed(author, take, "author_payout", { ...fields, costUsd: q.settleReceipt.costUsd });
    if (checkAddress(q.source ?? "") && change > 0n) queueOwed(q.source, change, "change", fields);
  }

  /** A sale's money as the receipt states it: every figure is raw that moved. A failed_partial one lists each step (saleSteps). */
  function saleReceiptView(q) {
    const r = q.settleReceipt, charged = BigInt(r.chargedRaw), cost = BigInt(r.costRaw);
    return { terms: TERMS.EXACT, kind: r.kind, paidRaw: q.amountRaw, chargedRaw: r.chargedRaw, costRaw: r.costRaw,
      feeRaw: (charged > cost ? charged - cost : 0n).toString(), changeRaw: r.change, modelCostUsd: r.meteredUsd,
      ...(r.feeWaived && { feeWaived: r.feeWaived }),
      ...((r.kind === "failed_partial" || finishedStepsWords(saleSteps(q))) && { nodes: saleSteps(q).map(partialStepView), ...(r.limitHit && { limitHit: { nodeId: r.limitHit.nodeId ?? null } }) }),
      ...(r.author && { authorPayout: { to: r.authorAddress, amountRaw: r.take } }) };
  }

  /**
   * A settlement's steps (src/sale/words.mjs partialStepsOf), named as the run's
   * progress view named them while this process has it (q.saleStepNames: step names are the
   * caller's text, so they are never written to the state file), else by step id.
   */
  function saleSteps(q) {
    const r = q.settleReceipt;
    return partialStepsOf(r?.nodes, { names: q.saleStepNames ?? new Map(), limitNodeId: r.limitHit?.nodeId ?? null,
      limitRate: r.limitHit?.rateMoved === true });
  }

  /**
   * What each step of a failed_partial run costs the caller and why (design 4.6), as NEAR says it,
   * and our estimate's error when the steps that ran cost more than the quote's bound for the whole
   * graph. A capped charge is the charge in raw at the locked rate: all of the rest goes back on this rail.
   */
  function salePartialWords(q) {
    const r = q.settleReceipt;
    const chargedUsd = usdOfNano(nanoOfAtomic(BigInt(r.chargedRaw), { usdNano: q.pair.usdNano, atomic: q.pair.raw }));
    const capped = r.capped ? { modelUsd: r.meteredUsd, chargedUsd } : null;
    const estimateUsd = q.sale?.estimatedCostUsd;
    let above = false;
    try { above = parseUsdNano(r.meteredUsd) > parseUsdNano(estimateUsd); } catch { above = false; }
    return partialStepsWords(saleSteps(q), { capped })
      + (above ? ` ${partialOverrunWords({ modelUsd: r.meteredUsd, estimateUsd, chargedUsd: capped ? chargedUsd : null, capped: r.capped === true })}` : "");
  }

  /** " (sent in block <hash>)" once a sale's send has gone out (transferReceipts), else nothing. */
  const sentBlock = (receipt) => (typeof receipt?.hash === "string" && /^[0-9A-Fa-f]{64}$/.test(receipt.hash) ? ` (sent in block ${receipt.hash})` : "");

  function saleReceipt(q) {
    const r = q.settleReceipt;
    const paid = BigInt(q.amountRaw), charged = BigInt(r.chargedRaw), cost = BigInt(r.costRaw), change = BigInt(r.change);
    const sent = `Receipt: you sent ${exactXno(paid)}${q.payHash ? ` (block ${q.payHash})` : ""}.`;
    const capped = r.capped ? ", capped at the most this quote allows" : "";
    let charge;
    if (r.kind === "failed_partial") {
      charge = `Charged ${exactXno(charged)}: the model cost of the steps that ran, $${r.meteredUsd}, with no service fee${capped}.`;
    } else {
      charge = `Charged ${exactXno(charged)}: the model cost this run used, $${r.meteredUsd} (${exactXno(cost < charged ? cost : charged)}), ` +
        (r.feeWaived ? `with no service fee${capped}. ${feeWaivedWords(r.feeWaived)}` : `plus the 20% service fee (${exactXno(charged > cost ? charged - cost : 0n)})${capped}.`) +
        finishedStepsWords(saleSteps(q)) +
        (r.author && BigInt(r.take) > 0n ? " The service fee goes to this workflow's author." : "");
      if (r.overrun) {
        charge += " " + overrunWords({ modelUsd: r.meteredUsd, estimateUsd: q.sale?.estimatedCostUsd ?? "?",
          chargedUsd: usdOfNano(nanoOfAtomic(charged, { usdNano: q.pair.usdNano, atomic: q.pair.raw })), capped: r.capped });
      }
    }
    // One tense with the reply's first line ("is being returned"); a transfer already sent names its block.
    const back = change === 0n ? "Nothing was left to return."
      : q.source ? `${exactXno(change)} is being returned to ${q.source}${sentBlock(q.transferReceipts?.change)}.`
          : `${exactXno(change)} is held until the paying account is known; contact the operator.`;
    return `${sent} ${charge} ${back}`;
  }

  function saleRefundLine(q) {
    const amount = exactXno(q.amountRaw);
    if (q.transferReceipts?.refund) return `Refund: all ${amount} you sent is being returned to ${q.transferReceipts.refund.to ?? q.source}${sentBlock(q.transferReceipts.refund)}.`;
    if (q.refundOwed) return `Refund: all ${amount} you sent is being returned to ${q.source}. Contact the operator if it does not arrive.`;
    return `Refund: the ${amount} you sent could not be returned because the paying account is unknown. Contact the operator to be made whole.`;
  }

  /** What a custom quote answers once its sale has an outcome, in this process or after a restart. */
  function saleReply(q) {
    if (q.result) return q.result;
    if (q.error) {
      return { content: [{ type: "text", text: [q.error, ...(q.saleDetails ? [q.saleDetails] : []), saleRefundLine(q)].join("\n\n") }],
        structuredContent: { receipt: { terms: TERMS.EXACT, outcome: q.sale?.outcome ?? "run_failed", paidRaw: q.amountRaw,
          refundRaw: q.amountRaw, refunded: Boolean(q.transferReceipts?.refund) } }, isError: true };
    }
    if (q.settled) {
      return errResult(q.settleReceipt?.kind === "failed_partial"
        ? `This run failed after some steps ran. What they produced was not retained across a server restart, and the run is not repeated.\n\n${salePartialWords(q)}\n\n${saleReceipt(q)}`
        : `This workflow finished and its payment was settled before the server restarted. The result text was not retained, and this payment will not run the workflow again. Request a new quote to generate another result.\n\n${saleReceipt(q)}`);
    }
    return errResult(`payment ${q.id} is still being processed — call again in a moment with the same arguments.`);
  }

  /**
   * The Nano RailPort over one custom quote (the sale core's port contract). Its record is in
   * the sale's own names (`start`, then each write's fields); `q` is where they are kept.
   * Every send is the owed-send journal's: a write queues the intent with the outcome, and
   * nothing is sent until that write is durable (recordOutcome; the next tick retries it).
   */
  function salePort(q, { fund = null } = {}) {
    let stash = null;
    let record = {};
    const debt = (event) => (event === "refund" ? q.refundOwed : owed.find((o) => o.fields?.paymentId === q.id && o.event === event));
    return {
      start: record,
      persistsAsync: true,
      read: (r) => ({ ...saleView(q), ...r }),
      async persist(patch) {
        record = { ...record, ...patch };
        // "running" and the funding checkpoint change nothing this rail keeps (the claim already
        // wrote `consumed` and its run deadline), and a refund's fields are the journal's: no write.
        if (!Object.keys(patch).some((k) => !["status", "fundingOutcomeReady", "finishedAt"].includes(k)) && patch.status !== "failed") return record;
        if (patch.settlement) settleSale(q, patch.settlement, stash);
        if (patch.settlement && patch.error) q.saleWords = patch.error;
        stash = null;
        if (patch.status === "failed" && patch.outcome !== "failed_partial") {
          saleFailed(q, { outcome: patch.outcome, error: everythingSentWords(patch.error), notStarted: patch.notStarted === true, absorbed: patch.absorbed ?? null,
            at: patch.finishedAt ?? now() });
        } else if (patch.outcome === "succeeded" || patch.outcome === "failed_partial") {
          q.sale = { ...q.sale, outcome: patch.outcome };
        }
        await recordOutcome(q);
        return record;
      },
      ready: null,
      retryable: () => errResult(`payment ${q.id} is still being processed — call again in a moment with the same arguments.`),
      fund,
      // Text results are never written to disk on this rail (persist()): no durable copy, none needed.
      storeText: () => null,
      async send({ reason, amountAtomic }) {
        const o = debt(q.settled ? "change" : "refund");
        if (o && BigInt(o.amountRaw) !== BigInt(amountAtomic)) throw new Error("a sale's send does not match its journaled amount");
        if (!o) return { refundId: null, status: q.transferReceipts?.change || q.transferReceipts?.refund ? "sent" : "none" };
        if (q.outcomePending) return { refundId: `${q.id}:${o.event}`, status: "queued" };
        // A success's change goes out in the background, as a saved tool's does; a refund is
        // waited for, so the answer can say it was sent.
        if (reason === "change") { startOwed(o); return { refundId: `${q.id}:change`, status: "queued" }; }
        return { refundId: `${q.id}:${o.event}`, status: await startOwed(o) ? "sent" : "queued" };
      },
      refundFields: () => ({}),
      settlementFields(s, { res = null, body = null } = {}) {
        stash = { res, body };
        // The fee collected, in raw as charged (nothing is folded on this rail): the author's, else the operator's.
        const collected = s.chargedAtomic - s.foldedAtomic - s.costAtomic;
        const take = s.kind === "success" && collected > 0n ? (collected < s.feeAtomic ? collected : s.feeAtomic) : 0n;
        return { settlement: {
          kind: s.kind, terms: TERMS.EXACT, refundAtomic: s.refundAtomic.toString(), chargedRaw: s.chargedAtomic.toString(),
          costRaw: s.costAtomic.toString(), takeRaw: take.toString(), meteredUsd: usdOfNano(s.meteredNano), exact: s.exact !== false,
          capped: s.capped, nodes: compactNodes(s.nodes ?? []),
          ...(s.limitHit && { limitHit: { nodeId: s.limitHit.nodeId, ...(s.limitHit.rateMoved && { rateMoved: true }) } }),
          ...(s.overrun && { overrun: true }), ...(s.feeWaived && { feeWaived: s.feeWaived }),
        } };
      },
      // The step names the run's progress view gives them (workflow-progress.mjs), for a failed_partial
      // reply's steps (saleSteps): in memory only. Nothing of the view goes into the record.
      progress: {
        workflow(state) {
          if (q.saleStepNames || !Array.isArray(state?.nodes)) return;
          q.saleStepNames = new Map(state.nodes.filter((n) => n && typeof n.id === "string").map((n) => [n.id, { name: n.name ?? null, type: n.type ?? null }]));
        },
        finished: () => ({}),
        clear() {},
      },
      remember(body) { if (body?.details && !body.content) q.saleDetails = body.details; },
      payout() {
        const o = debt("author_payout");
        if (o && !q.outcomePending) startOwed(o);
      },
      pending: () => errResult(q.settleReceipt?.kind === "failed_partial" ? PARTIAL_PENDING
        : "Your run finished and its charge is recorded. The return of the rest of your payment is being finalized: call again with the same arguments and _payment_id to receive the result and receipt. Do not pay again."),
      settled(r, refund, body) {
        if (q.settleReceipt?.kind === "failed_partial" && body) {
          q.result = { content: [{ type: "text", text: q.saleWords ?? "The run failed." }, ...(body.content || []),
            ...(body.details ? [{ type: "text", text: body.details }] : []),
            { type: "text", text: salePartialWords(q) }, { type: "text", text: saleReceipt(q) }],
          structuredContent: { receipt: saleReceiptView(q) }, isError: true };
        }
        return saleReply(q);
      },
      answer: () => saleReply(q),
      note(text) { log(`payment ${q.id}: ${text}`); },
    };
  }

  /**
   * The flag is off (customWorkflows false) and `params` names, by its `_payment_id` and the
   * arguments it was quoted for, a custom quote this server sold while it was on: what became of
   * it, in place of the bare refusal. Nothing runs. An ended sale answers its stored outcome
   * (saleReply); a paid one is refunded whole at its run deadline (abandonOverdue), and says so.
   * Null for anything else.
   */
  function soldBeforeFlagOff(params) {
    const raw = params.arguments;
    if (raw == null || typeof raw !== "object" || Array.isArray(raw) || raw._payment_id == null) return null;
    const { _payment_id, _pay_with, ...graphArgs } = raw;
    const q = quotes.get(String(_payment_id));
    if (!q || q.unpublished || q.tool !== RUN_NOODLE || !saleQuote(q) || !argsMatch(q.argsHash, RUN_NOODLE, graphArgs)) return null;
    if (refundsNeedingReview.has(q.id) || q.settlementNeedsReconciliation || q.executionNeedsReconciliation || interruptedRuns.has(q)) {
      return errResult(nextFor(q));
    }
    if (q.error || q.settled) return saleReply(q);
    if (q.status === "refunded") return errResult(`payment ${q.id} was refunded${q.source ? ` to ${q.source}` : ""}. This server no longer sells custom workflows for Nano.`);
    const status = statusOf(q);
    if (status === "expired") return errResult(nextFor(q));
    return errResult(soldBeforeFlagOffWords(q, status));
  }
  /** What a custom quote sold before the flag was turned off comes to, unpaid or paid (soldBeforeFlagOff, nextFor). */
  function soldBeforeFlagOffWords(q, status = statusOf(q)) {
    const runBy = Number.isSafeInteger(q.sale?.runBy) ? ` after ${new Date(q.sale.runBy).toISOString()}` : "";
    if (status === "pending") {
      return `This server no longer sells custom workflows for Nano, so quote ${q.id} will not run. Do not pay it. ` +
        `If you already sent its amount, everything you sent is returned automatically${runBy}.`;
    }
    return `This server no longer sells custom workflows for Nano, so this paid quote will not run. ` + (checkAddress(q.source ?? "")
      ? `Everything you sent (${exactXno(q.amountRaw)}) is returned to ${q.source} automatically${runBy}.`
      : `The ${exactXno(q.amountRaw)} you sent cannot be returned automatically because the paying account is unknown. Contact the operator to be made whole.`);
  }

  /** Whether a paid custom quote can still be claimed, or refunded in its place. */
  const claimable = (q) => q.status === "paid" && !q.running && !q.depositPending && !q.settled && !q.error && !q.refundOwed
    && !refundsNeedingReview.has(q.id) && !q.settlementNeedsReconciliation && !q.executionNeedsReconciliation;

  /**
   * A paid custom quote nobody claimed by its run deadline (the sale core's recover(): abandon):
   * never run; everything paid comes back. `q.running` is taken before any await, so a claim
   * from here on answers this refund instead of running it, and a claim before it ran.
   */
  function abandonSale(q) {
    if (!q.sale || !claimable(q)) return null;
    const port = salePort(q);
    if (sale.recover(port.read(port.start), { caller: "sweep", now: now() }).kind !== "abandon") return null;
    q.running = sale.abandon(port.start, port).then(() => null, (e) => {
      log(`payment ${q.id}: its refund will retry (${String(e?.message || e).slice(0, 200)})`);
      return null;
    });
    return q.running;
  }

  /**
   * A run_noodle quote with no sale record (an older release rewrote the state file and dropped
   * it): its terms cannot be read, so it is never run and everything paid comes back.
   */
  function refundUnsupported(q) {
    if (q.sale || q.tool !== RUN_NOODLE || !claimable(q)) return null;
    q.running = (async () => {
      saleFailed(q, { outcome: "refund_unsupported", error: SALE_UNSUPPORTED });
      if (await recordOutcome(q) && q.refundOwed) await startOwed(q.refundOwed);
      return null;
    })();
    return q.running;
  }

  /**
   * Refunds every custom quote that may no longer run: paid and past its run deadline, or a
   * run_noodle quote without its terms. Whether or not this server sells custom graphs now, so
   * a quote from before the flag was turned off is never kept. Idempotent.
   */
  async function abandonOverdue() {
    const work = [];
    for (const q of quotes.values()) {
      const w = q.sale ? abandonSale(q) : refundUnsupported(q);
      if (w) work.push(w);
    }
    await Promise.all(work);
  }

  function sweepSales() {
    return (maintenance ? maintenance.run(abandonOverdue, "background") : abandonOverdue()).catch((e) => {
      if (e?.code !== "SERVICE_DRAINING") log(`custom sale refunds will retry (${String(e?.message || e).slice(0, 200)})`);
    });
  }

  /**
   * Arms the refund of a paid custom quote at its run deadline (unref'd: an idle server may still
   * exit; a restart arms it again). A refund that could not start yet (a drain, storage) is tried
   * again `retryMs` later, never in a tight loop.
   */
  function watchRunDeadline(q, retryMs = 0) {
    if (stopped || saleTimers.has(q.id) || !saleQuote(q) || !claimable(q)) return;
    const due = q.sale && Number.isSafeInteger(q.sale.runBy) ? q.sale.runBy - now() + 1 : 0;
    const timer = setTimeout(() => {
      saleTimers.delete(q.id);
      sweepSales().then(() => { if (quotes.get(q.id) === q) watchRunDeadline(q, SALE_SWEEP_RETRY_MS); });
    }, Math.min(Math.max(due, retryMs, 0), 2 ** 31 - 1));
    timer.unref?.();
    saleTimers.set(q.id, timer);
  }

  /** The paid run of a custom quote this call just claimed, through the sale core. */
  async function runSale(q, { registry, name, args, ctx, fund }) {
    const port = salePort(q, { fund });
    try {
      await sale.run(port.start, { registry, name, args, tool: null }, port, ctx);
    } catch (e) {
      // The core refused this port or could not record an outcome: nothing unrecorded is kept.
      log(`payment ${q.id}: the sale could not finish (${String(e?.message || e).slice(0, 200)}); refunding what is not settled`);
      if (!q.settled && !q.error) {
        saleFailed(q, { outcome: "run_failed", error: SALE_FAILED_KEPT });
        if (await recordOutcome(q) && q.refundOwed) await startOwed(q.refundOwed);
      }
    }
    return null;
  }

  /**
   * A custom quote's answer: the exact-1 price (src/sale/words.mjs exactQuoteLines) in XNO,
   * the payment phases every Nano quote has, and the priced steps, each at the most it can cost.
   */
  function saleQuoteAnswer(q, { prepared, money }) {
    const s = q.sale, pricing = prepared.pricing;
    const { estimateNano, fixedNano } = prepared.estimate;
    // Shown on the grain grid: the most rounds up, the least rounds down.
    const up = (a) => ((a + GRAIN - 1n) / GRAIN) * GRAIN, down = (a) => (a / GRAIN) * GRAIN;
    const amount = BigInt(q.amountRaw), tag = amount - money.baseAtomic;
    const allFixed = fixedNano === estimateNano;
    const floorUsd = !allFixed && fixedNano > 0n ? usdOfNano(money.floorUsdNano) : null;
    const fixedUsd = usdOfNano(money.fixedUsdNano);
    const xno = (a) => rawToXno(a, 30);
    const words = exactQuoteLines({
      header: "Nano (XNO)", unit: "XNO", amount: xno(amount), payTo: address,
      capUsd: s.depositUsd, capAmount: xno(up(money.capAtomic)), capAmountExact: up(money.capAtomic) === money.capAtomic, fixedUsd,
      estimateUsd: s.estimatedCostUsd, floorUsd, floorAmount: floorUsd ? xno(down(money.floorAtomic)) : null,
      allFixed, textSteps: pricing.items.some((i) => i.type === "llm" || i.type === "decide"), tag: xno(tag),
      returnTo: "the wallet that paid, in XNO", partialOnFailure: true, sinksOnly: false, smallestUnit: "raw (10^-30 XNO)",
      rateLine: rateLockedWords({ usdPerUnit: xnoUsdText(q.pair), unit: "XNO", until: q.expiresAt }),
    });
    const { items, lines } = quotedSteps(prepared, { allFixed, estimateUsd: s.estimatedCostUsd, capUsd: s.depositUsd });
    const lead = [...words, "", ...lines].join("\n");
    const result = paymentRequiredResult(q, lead);
    result.structuredContent = {
      ...result.structuredContent,
      terms: TERMS.EXACT,
      price: {
        minUsd: allFixed ? fixedUsd : floorUsd ?? "0", maxUsd: s.depositUsd,
        estimatedCost: { usd: s.estimatedCostUsd, items },
        serviceFee: { rate: "0.2", appliesTo: "actual model cost" },
        onFailure: onFailureTerms(), onLostFile: ON_LOST_FILE,
      },
      payment: {
        paymentId: q.id, asset: "XNO", amountRaw: q.amountRaw, maxChargeRaw: money.capAtomic.toString(),
        minChargeRaw: money.floorAtomic.toString(), tagRaw: tag.toString(), xnoUsd: xnoUsdText(q.pair),
        runBy: new Date(s.runBy).toISOString(),
        ...(s.author && { authorPayout: { asset: "XNO", to: s.author, basis: "the 20% service fee collected, in XNO" } }),
      },
    };
    return result;
  }


  const gate = {
    address,
    fundingPair: ratePair,
    async rateView() {
      try {
        const { pair, source, observedAt } = await rateRecord();
        return { usable: true, source, xnoUsd: rateDisplay(pair),
          usingLastKnown: source !== "static" && !marketRateFresh(observedAt, now()),
          observedAt: observedAt == null ? null : new Date(observedAt).toISOString() };
      } catch {
        return { usable: false, code: "xno-rate-unavailable" };
      }
    },
    persistenceStatus: () => ({ enabled: !!stateFile, ok: !persistenceFailed, pendingWrites }),
    fundingLiabilitiesRaw: () => nanoFundingLiabilities({ quotes: [...quotes.values()], owed }),
    nanoTransferClaims: () => gateNanoTransferClaims({ quotes: quotes.values(), owed }),
    resume: recordRestoredState,

    /** Quote/pay state for the HTTP pay page + status/watch endpoints. */
    quote(id, { checkout = false } = {}) {
      prune();
      const q = quotes.get(String(id));
      if (!q || q.unpublished) return null;
      const status = statusOf(q);
      const out = {
        id: q.id, tool: q.tool, status, usd: amountUsdOf(q),
        ...(checkout && q.sale && { checkout: checkoutPrice(q.sale) }),
        ...(checkout && q.failTerms === FAIL_TERMS && { failureTerms: TOOL_FAILURE_TERMS }),
        amountRaw: q.amountRaw, amountXno: rawToXno(q.amountRaw),
        address, uri: nanoUri(q), expiresAt: new Date(q.expiresAt).toISOString(),
        ...(q.depositPending && q.status === "paid" && { checkingPayment: true }),
        ...(historyPending(q) && { checkingPayment: true, checkingHistory: true }),
      };
      // Terminal states close the watch SSE — package the next-step so an agent
      // (or any event-loop subscriber) does not sit on a bare "paid" with no path
      // to the result stream.
      if (status !== "pending") {
        out.done = true;
        const next = nextFor(q);
        if (next) out.next = next;
      }
      return out;
    },

    /**
     * Resolve when the quote leaves `pending` (paid/expired), or after ms. Returns the status.
     *
     * This timer is deliberately NOT unref'd, and that is the opposite of the
     * background poll timer in tick(). The two are different jobs:
     *
     *   - tick()'s timer is an UNBOUNDED background poll. It must be unref'd, or
     *     an idle stdio server could never exit.
     *   - this timer is a BOUNDED wait that a caller is awaiting right now. It is
     *     the only thing that guarantees the returned promise settles.
     *
     * Unref'ing this one made the promise's liveness depend on unrelated handles
     * elsewhere in the process. With nothing else ref'd, node drained the event
     * loop while a tools/call sat inside `await waitForPayment(...)`: the timeout
     * never fired, the poll that would have seen the payment never ran, and the
     * call never returned an answer of any kind. The whole of tests/serve-gate
     * died this way on node 20 ("Promise resolution is still pending but the
     * event loop has already resolved").
     *
     * Holding a ref for the wait is correct, not a leak: `ms` is bounded (waitMs,
     * default 20s), the wait only exists while a call is genuinely in flight, and
     * a payment arriving early clears the timer through the waiter below.
     */
    waitForPayment(id, ms, { signal } = {}) {
      const q = quotes.get(String(id));
      if (!q || q.unpublished) return Promise.resolve("unknown");
      if (statusOf(q) !== "pending" || signal?.aborted) return Promise.resolve(statusOf(q));
      ensureWatching();
      return new Promise((res) => {
        const finish = () => {
          clearTimeout(t);
          signal?.removeEventListener("abort", finish);
          const index = q.waiters.indexOf(finish);
          if (index !== -1) q.waiters.splice(index, 1);
          res(statusOf(q));
        };
        const t = setTimeout(finish, ms);
        q.waiters.push(finish);
        signal?.addEventListener("abort", finish, { once: true });
      });
    },

    /**
     * Decorate a tool registry: descriptions gain prices, schemas gain _payment_id,
     * run_noodle is withdrawn (arbitrary share links can't be priced up front),
     * and callTool enforces quote → pay → run-once → replay.
     */
    wrapRegistry(registry, { runNoodleName = "run_noodle" } = {}) {
      const patchling = new Set(registry.tools.filter(savedPatchling).map(t => t.name));
      const pinned = new Map(registry.tools.map((t) => {
        const v = t.x402 ? knownUsd(t.x402.usd) : null;
        return [t.name, v != null && v > 0 ? v : null];
      }));
      /**
       * Deposit for a tool as of right now. The deposit is a HOLD, not the price:
       * the run settles at its true metered cost + 20% and the rest comes back as
       * change, so a deposit only needs to be big enough to cover the call — never
       * exact. It must, though, actually cover it: a deposit below cost + 20% means
       * the operator eats the difference (see settle()).
       *
       * Precedence:
       *   1. A tool with a per-request quote (registry.quoteDeposit) uses that
       *      for the call in front of it. humanize-comment prices its own
       *      length and maxChars this way. Built-ins with a quote function use
       *      the same hook. The graph's x402.usd stays the cold ceiling for
       *      tools/list and for a quote that cannot be priced.
       *   2. Otherwise a graph's own x402.usd is pinned and wins.
       *   3. Otherwise quote off the largest of two cost signals — an UP-FRONT
       *      catalog forecast (registry.estimates, valid before the tool has ever
       *      run) and the observed cost high-water mark used for pricing —
       *      times a safety multiplier for run-to-run variance:
       *      1.25× when the cost is deterministic (image only), 2× otherwise.
       *   4. With no signal at all (never run, uncatalogued), fall back to the flat
       *      --charge-usd opening deposit.
       *
       * --charge-usd is the cold-start deposit, NOT a ceiling: expensive graphs
       * quote what they actually cost (change still returns the slack), so the
       * operator stops absorbing overages on video / multi-step tools.
       *
       * `args` is the call being quoted. Omit it for the cold figure (the pin,
       * or the opening deposit) used by tools/list and the startup check.
       */
      const priceFor = (name, args) => {
        if (args && registry.quoteDeposit) {
          try {
            const quoted = registry.quoteDeposit(name, args);
            if (Number.isFinite(quoted) && quoted > 0) return quoted;
          } catch (e) {
            // A refusal (humanize-comment with no computable ceiling) is final:
            // never fall back to a pin that may be stale.
            if (e && e.refuse) throw e;
            log(`warning: ${name} per-request deposit failed (${e.message}); using the pinned deposit`);
          }
        }
        const pin = pinned.get(name);
        if (pin) return pin;
        const obsHi = observedQuoteHighWater(registry.costs?.[name]);
        const est = registry.estimates && registry.estimates[name];
        const estUsd = est && Number.isFinite(est.usd) ? est.usd : 0;
        const basis = Math.max(estUsd, obsHi);
        if (!(basis > 0)) return usd; // nothing to price off yet → flat opening deposit
        // deterministic (all-image forecast, and reality hasn't exceeded it) → tight hold; else headroom for variance
        const exact = !!(est && est.exact && est.unpriced === 0) && obsHi <= estUsd;
        let dep = Math.max(0.01, Math.ceil(basis * 1.2 * (exact ? 1.25 : 2) * 100) / 100);
        // a forecast with unpriceable nodes is a lower bound — never quote below the opening deposit
        if (est && est.unpriced > 0 && dep < usd) dep = usd;
        return dep;
      };
      // Under-deposited graphs cost the operator money every call — say so up front.
      for (const t of registry.tools) {
        const rec = registry.costs && registry.costs[t.name];
        const dep = priceFor(t.name);
        // No pin, no catalog forecast, no observed cost → this tool quotes the
        // flat opening deposit, which is a guess, not a price. That is how three
        // calls on 2026-07-23 took a $0.05 deposit against real costs up to
        // $0.2455. Say it out loud rather than discovering it in the ledger.
        const est = registry.estimates && registry.estimates[t.name];
        if (!pinned.get(t.name) && !est && !(rec && Number.isFinite(rec.usd))) {
          log(`warning: ${t.name} has no cost forecast (its models are not in the public catalog) and has never run — ` +
            `it quotes the flat ${fmtUsd(usd)} opening deposit and you eat any overage; pin a price with x402.usd in its graph file`);
        } else if (est && est.unpriced > 0) {
          log(`note: ${t.name} forecast covers ${est.priced} of ${est.priced + est.unpriced} priced node(s) — ` +
            `${fmtUsd(dep)} deposit is a lower bound; pin x402.usd if runs exceed it`);
        }
        if (rec && typeof rec.usd === "number" && rec.usd * 1.2 > dep) {
          log(`warning: ${t.name} deposit ${fmtUsd(dep)} is below its last observed cost ${fmtUsd(rec.usd)} + 20% — ` +
            `runs may exceed the deposit and you eat the difference; raise x402.usd in its graph file`);
        }
      }
      // Hand-added `"x402": {"author": "nano_…"}` on a graph routes the whole 20%
      // markup of each successful call to its author — Nano has no fees, so
      // nothing is skimmed off it. No field → the wallet keeps the markup.
      const authorFor = (tool) => {
        try { return authorAddress(tool.x402); }
        catch { log(`ignoring x402.author on ${tool.name}: not a valid Nano address`); return null; }
      };
      const authors = new Map(registry.tools.map((t) => [t.name, authorFor(t)]));
      // A custom sale keeps its author and its cap (the most it can charge) on its own record.
      const fundingTerms = q => runFundingBudget({ id: `nano:${q.id}`, budgetUsd: q.sale?.depositUsd ?? q.usd, pair: q.pair,
        creator: !!(q.sale?.author ?? authors.get(q.tool)) });
      /** The run's funding when the Nano wallet pays the model provider (the sale core's port.fund). */
      const saleFund = (q) => (fundRun ? { checkEstimate: true, budget: () => fundingTerms(q), run: fundRun,
        ...(fundDebited && { debited: fundDebited }), ...(fundOverBudget && { overBudget: fundOverBudget }),
        // The invoices refused only because the XNO price fell since the quote (a stop that is not the estimate's).
        ...(fundRateMoved && { rateMoved: fundRateMoved }) } : null);

      /**
       * Settle a completed call against what it ACTUALLY cost — the quote was
       * only a deposit, never the price. In exact raw:
       *
       *   deposit  = what the caller paid (quote incl. dust)
       *   cost     = metered model cost, converted at the quote's own oracle
       *              rate, rounded up (unreported cost settles as $0 — the
       *              caller is never billed off a number we don't have)
       *   markup   = cost / 5 (20% of the true cost, integer floor)
       *   take     = min(markup, deposit − cost)  → the author (100%, no cut),
       *              or kept by the wallet when the graph names no author
       *   change   = deposit − cost − take       → sent back to the payer
       *
       * `waived` (a paid file could not be collected, or a paid step failed:
       * waivedReason): no markup, so the author gets nothing and the payer gets
       * the rest.
       *
       * A run costing more than its deposit keeps the whole deposit and the
       * operator eats the rest; take and change are then zero.
       */
      function settlement(q, name, costUsd, waivedFor) {
        const deposit = BigInt(q.amountRaw);
        // "1e-7" and ".001" are that cost. Text knownUsd rejects stays unknown.
        const parsed = knownUsd(costUsd);
        const known = parsed != null;
        const waived = known && waivedFor !== null;
        const author = waived ? undefined : authors.get(name);
        const costRaw0 = known ? usdToRaw(parsed, q.pair, "ceil") : 0n;
        const costRaw = costRaw0 > deposit ? deposit : costRaw0;
        const remaining = deposit - costRaw;
        const markup = waived ? 0n : costRaw0 / 5n;
        const take = markup < remaining ? markup : remaining;
        const change = remaining - take;

        if (costRaw0 > deposit) {
          log(`call ${q.id} (${name}) cost $${parsed} — more than its ${rawToXno(deposit)} XNO deposit; keeping the deposit, no payouts`);
        }
        return { known, take, change, author, costUsd: known ? parsed : null, ...(waived && { feeWaived: waivedFor }) };
      }

      // Custom graphs (customWorkflows): run_noodle and its free helpers are offered too.
      const offeredCustom = new Set(customWorkflows ? [runNoodleName, ...FREE_DESIGN_TOOLS] : []);
      // run_noodle's own description speaks of spending the operator's credit: here it is the caller's sale.
      const customTool = (t) => {
        if (t.name !== runNoodleName) return t;
        const description = "Run a workflow graph you composed as `graph` (or a nanoodle.com share link as `url`), plus any workflow " +
          "inputs as `inputs`. Eligible workflows without models run immediately for free, with no deposit. Endpoints send data to opted-in public HTTPS services, which may charge separately. Workflows with model calls are paid in Nano (XNO). " +
          "No account needed. Design with noodle_guide and check the price with price_noodle " +
          "(free) first. You pay the model cost the run actually uses plus a 20% service fee, never more than the quote's most; the " +
          "rest comes back to the paying wallet right after the run. If the run fails after some steps ran, you pay only those " +
          "steps' model cost, with no service fee, and you receive what they produced; if no step cost anything, everything comes back. " +
          `${LOST_FILE_TERMS} ` +
          "This server follows no short link and runs only graphs that pass its safety checks (price_noodle lists what stops a run " +
          "here; allowed node types: see noodle_guide).";
        return { ...t, description, inputSchema: { ...t.inputSchema, properties: { ...(t.inputSchema.properties || {}),
          _payment_id: { type: "string", description: "Payment id from this tool's previous payment-required response. " +
            "Phase 3 only: after /x402/watch closes with status paid, call again with the same arguments plus this id to open the " +
            "RESULTS stream. Do not pass it while payment is still pending — monitor the watch SSE first." } } } };
      };
      const listTools = () =>
        registry.listTools()
          .filter((t) => offeredCustom.has(t.name) || (t.name !== runNoodleName && !FREE_DESIGN_TOOLS.has(t.name)))
          .map((t) => {
            if (offeredCustom.has(t.name)) return customTool(t);
            const full = registry.tools.find((x) => x.name === t.name);
            const price = priceFor(t.name);
            // Per-request tools have no single figure to advertise. The quote
            // for the call is the amount collected. No payment rail in this line:
            // it is the text agents show before a quote exists. A tool may bring
            // its own depositNote; humanize-comment uses the sentence below.
            const depositLine = patchling.has(t.name)
              ? "a deposit is quoted from the workflow inputs and the maximum number of model calls, including repairs. It settles at actual model cost + 20%, with change returned"
              : full && full.pricedPerRequest
              ? (full.depositNote || "a deposit is quoted for each request from its length and maxChars and caps what the customer pays; it settles at the lesser of the metered cost plus 20% and that deposit, and any difference is returned; the operator absorbs any overrun. When a writer's fallback model runs, both calls are charged. This refund and cap apply to hosted payments. Direct-wallet spending has no cap")
              : `${fmtUsd(price)} deposit per call, paid in Nano (XNO) — settles at actual model cost + 20%, change returned; no account needed`;
            const description = t.description.replace(
              /every call spends real credit from [^;.]+/,
              depositLine) +
              (authors.get(t.name) ? " The 20% markup goes to the graph's author." : "");
            const inputSchema = {
              ...t.inputSchema,
              properties: {
                ...(t.inputSchema.properties || {}),
                _payment_id: {
                  type: "string",
                  description: "Payment id from this tool's previous payment-required response. " +
                    "Phase 3 only: after /x402/watch closes with status paid, call again with the " +
                    "same arguments plus this id to open the RESULTS stream. Do not pass it while " +
                    "payment is still pending — monitor the watch SSE first.",
                },
              },
            };
            return { ...t, description, inputSchema };
          });

      // Typical runtime for a tool, from the cost sidecar — only when it's long
      // enough to be worth saying (sub-second graphs don't need an ETA).
      const etaOf = (n) => {
        const rec = registry.costs && registry.costs[n];
        return rec && Number.isFinite(rec.ms) && rec.ms >= 2500 ? rec.ms : null;
      };

      /**
       * The checks and the committed write every Nano quote goes through once its price is known:
       * payment reads ready, a free amount (`amountFor(pair)`, raw, or null), funding, and the quote
       * durable before it is shown. `saleOf(q)`: a custom quote's sale record.
       */
      async function openQuote({ name, argsHash, usd: price, etaMs, amountFor, saleOf = null }) {
        const { pair, source: rateSource } = await rateRecord();
        if (verifyPaymentReads) {
          if (!await paymentReadsReady()) return { refused: errResult(QUOTE_READ_UNAVAILABLE) };
          if (await canQuote() !== true) return { refused: errResult(QUOTE_FUNDING_UNAVAILABLE) };
          if (recentPaymentRead() !== true) return { refused: errResult(QUOTE_READ_UNAVAILABLE) };
        }
        const amountRaw = amountFor(pair);
        if (amountRaw === null) {
          return { refused: errResult("This server is holding too many Nano quotes at this price right now. Try again later. Nothing was quoted or charged.") };
        }
        const confirmedHeight = ops.checkpoint?.()?.confirmed?.blockCount;
        if (verifyPaymentReads && !isNanoHistoryHeight(confirmedHeight)) {
          return { refused: errResult(QUOTE_READ_UNAVAILABLE) };
        }
        const q = {
          id: "pay_" + randomBytes(9).toString("base64url"),
          tool: name, argsHash, usd: price,
          pair, // settle math must use the exact pair the deposit was priced at
          amountRaw,
          createdAt: now(), expiresAt: now() + QUOTE_TTL_MS,
          ...(isNanoHistoryHeight(confirmedHeight) && { historyAfter: confirmedHeight }),
          status: "pending", unpublished: true, waiters: [],
          etaMs,
          ...(saleOf ? {} : failTermsFor(registry.tools.find((t) => t.name === name))),
        };
        if (saleOf) q.sale = saleOf(q);
        if (fundRun && canFundQuote) {
          const { maxRaw, overheadRaw } = fundingTerms(q);
          if (canFundQuote(maxRaw + overheadRaw) !== true) return { refused: errResult(QUOTE_FUNDING_UNAVAILABLE) };
        }
        quotes.set(q.id, q);
        let committed = false;
        try { committed = await persist(); }
        finally { if (!committed) quotes.delete(q.id); }
        if (!committed) {
          ensureWatching();
          return { refused: errResult("Cannot issue a Nano quote while payment storage is unavailable. Try again shortly.") };
        }
        delete q.unpublished;
        watchNow();
        usage("quote", { paymentId: q.id, tool: name, usd: q.usd, amountRaw: q.amountRaw, xnoUsd: rateDisplay(pair), rateSource });
        return { q };
      }

      /** A custom graph's quote: prepared, bound and priced by the sale core on exact-1 terms, in XNO at the locked rate. */
      async function quoteSale(name, args, ctx) {
        let prepared;
        try {
          prepared = await sale.prepare({ registry, name: RUN_NOODLE, args, tool: null },
            { terms: TERMS.EXACT, allowFreeMedia: !ctx?.paymentTool });
          if (prepared.freeMedia) return await sale.runFreeMedia(registry, prepared, ctx);
        } catch (e) {
          if (e instanceof GraphRefusedError) return refusedResult(e.refusals);
          throw e;
        }
        if (persistenceFailed && !await persist()) return errResult("Cannot issue a Nano quote while payment storage is unavailable. Try again shortly.");
        if (await canQuote() !== true) return errResult(QUOTE_FUNDING_UNAVAILABLE);
        const v = sale.recordValues(prepared);
        let money = null;
        const opened = await openQuote({
          name, argsHash: v.argsHash, usd: Number(v.depositUsd), etaMs: null,
          amountFor(pair) {
            // E + 20% at the locked rate, rounded up to whole grains; the tag starts one grain above it, so it always comes back.
            money = exactQuoteMoney({ estimateNano: v.estimateNano, fixedNano: v.fixedNano, pair: { usdNano: pair.usdNano, atomic: pair.raw }, grid: GRAIN });
            return tagGrain(money.baseAtomic / GRAIN + 1n);
          },
          saleOf: (q) => ({
            terms: TERMS.EXACT, depositUsd: v.depositUsd, estimatedCostUsd: v.estimatedCostUsd,
            capRaw: money.capAtomic.toString(), floorRaw: money.floorAtomic.toString(), items: v.items,
            boundGraphHash: v.boundGraphHash, catalogDefaults: v.catalogDefaults, author: v.author ?? null,
            runBy: q.expiresAt + PAID_RUN_WINDOW_MS,
          }),
        });
        if (opened.refused) return opened.refused;
        return saleQuoteAnswer(opened.q, { prepared, money });
      }

      /** price_noodle on exact-1 terms (src/sale/price.mjs), with this rail's XNO figures. */
      async function priceSale(rawArgs, ctx) {
        const { _pay_with, ...priceArgs } = rawArgs;
        if (_pay_with != null && _pay_with !== "nano") throw new GraphArgsError("_pay_with must be nano on this rail");
        const computed = await computePrice(priceArgs, { baseUrl: catalogBase || undefined, publicBase: registry.publicBase, fetch, log, allowShortLinks: false,
          requireFreshCatalogs: true, limits: { ...SALE_LIMITS, maxDepositUsd: Infinity }, paid: true });
        const free = !ctx?.paymentTool && freeMediaPrice(computed);
        if (free) return free;
        const priced = computed.pricing ? pricedLines(computed.pricing) : null;
        const estimate = priced ? saleEstimate(priced) : null;
        if (estimate) {
          const more = exactRefusals({ estimateNano: estimate.estimateNano, maxDepositUsd: SALE_LIMITS.maxDepositUsd });
          if (more.length) computed.safety = { ok: false, refusals: [...computed.safety.refusals, ...more] };
        }
        let note = null, money = null, rateLine = null, inAsset = "";
        if (computed.pricing) {
          try {
            const { pair } = await rateRecord();
            if (estimate && estimate.estimateNano > 0n) {
              money = exactQuoteMoney({ ...estimate, pair: { usdNano: pair.usdNano, atomic: pair.raw }, grid: GRAIN });
              inAsset = ` (about ${rawToXno(money.baseAtomic, 30)} XNO before the quote's tag)`;
            }
            rateLine = `Rate: 1 XNO = $${xnoUsdText(pair)}, locked when you ask for a quote`;
            note = "This server is paid in Nano (XNO). Call run_noodle with the same arguments for a quote; nothing is charged until you send the payment.";
          } catch {
            note = "The XNO/USD rate is unavailable, so the figures are in USD only; a quote needs a rate and will fail until one is available.";
          }
        }
        const result = priceNoodleResult(computed, { note });
        return estimate ? exactPriceFigures(result, { computed, estimate, lines: priced.lines, note, money, inAsset, rateLine }) : result;
      }

      async function callTool(params, ctx = null) {
        // Malformed shells fall through to the registry for its usual ParamsError texts.
        if (params == null || typeof params !== "object" || Array.isArray(params)) return registry.callTool(params);
        if (params.name === runNoodleName && !customWorkflows) {
          // A custom quote sold while this rail sold them, named by its own payment id and arguments,
          // is told what became of it (it never runs here now). Any other call gets the refusal.
          const sold = soldBeforeFlagOff(params);
          if (sold) return sold;
          // Policy, not a pricing limit: the Nano rail sells only the saved tools.
          // Caller-composed workflows are sold on the NEAR / USDC rail.
          // No host is named: this server has no NEAR endpoint of its own to point at (on a
          // dual-rail server run_noodle goes to the NEAR gate and never reaches this text).
          return errResult("run_noodle is not sold for Nano (XNO) on this server. Custom workflows (a graph you compose or a " +
            "share link) are sold for NEAR or USDC on NEAR by nanoodle-mcp servers that take NEAR payments, where " +
            "price_noodle prices them first; this server does not take NEAR. Or run one on your own NanoGPT key or " +
            "Nano wallet with npx nanoodle-mcp. The saved tools listed here are paid in Nano.");
        }
        if (FREE_DESIGN_TOOLS.has(params.name)) {
          if (!customWorkflows) {
            return errResult(`${params.name} is not available on this Nano-paid server — it does not run custom workflows. ` +
              "Use the listed tools, or run your own nanoodle-mcp (npx nanoodle-mcp) to design and price workflows.");
          }
          const helperArgs = params.arguments == null ? {} : params.arguments;
          if (params.name === NOODLE_GUIDE_NAME || typeof helperArgs !== "object" || Array.isArray(helperArgs)) return registry.callTool(params);
          return priceSale(helperArgs, ctx);
        }
        const rawArgs = params.arguments == null ? {} : params.arguments;
        if (typeof rawArgs !== "object" || Array.isArray(rawArgs)) return registry.callTool(params);
        const name = params.name;
        // A custom graph (customWorkflows): the rail selector is not part of the call it pays for.
        const custom = name === runNoodleName;
        const { _payment_id, ...callArgs } = rawArgs;
        const { _pay_with: payWith, ...graphArgs } = custom ? callArgs : {};
        if (custom && payWith != null && payWith !== "nano") throw new GraphArgsError("_pay_with must be nano for a Nano (XNO) quote");
        const args = custom ? graphArgs : callArgs;
        const argsHash = custom ? null : hashArgs(name, args);

        let q;
        if (_payment_id == null && custom) return admitCustomQuote(ctx, () => quoteSale(name, args, ctx));
        if (_payment_id == null) {
          // Never charge for a call that couldn't run: unknown tool / bad args throw here, pre-quote.
          // validate is registry.prepareCall, whose unknown-tool text always appends
          // run_noodle. That tool is hidden from tools/list and refused above, so
          // name only what this paid server will actually run.
          const offered = listTools();
          if (!offered.some((t) => t.name === name)) {
            throw new ParamsError(`unknown tool "${name}" — available: ${offered.map((t) => t.name).join(", ")}`);
          }
          if (validate) await validate({ name, arguments: args });
          if (persistenceFailed && !await persist()) return errResult("Cannot issue a Nano quote while payment storage is unavailable. Try again shortly.");
          if (await canQuote() !== true) return errResult(QUOTE_FUNDING_UNAVAILABLE);
          // After validation, so the quote is for a call that will run and matches
          // the arguments the caller will pay for.
          await registry.refreshCosts?.();
          const forecast = priceFor(name, args);
          const price = patchling.has(name)
            ? await savedPatchlingDeposit(registry, name, args, { forecast, pin: pinned.get(name), maxDepositUsd: SALE_LIMITS.maxDepositUsd })
            : forecast;
          const etaMs = etaOf(name);
          const opened = await openQuote({ name, argsHash, usd: price, etaMs, amountFor: (pair) => tagAmount(price, pair) });
          if (opened.refused) return opened.refused;
          q = opened.q;
          // Phase 1: this tools/call always HANGS UP with the payment-required
          // quote as its RESULT — every MCP client surfaces a result, so the pay
          // link is always seen. (An earlier build held streaming calls open and
          // pushed the link as progress; clients that don't render progress
          // showed nothing and hung — observed live on talking-avatar.)
          // Phase 2 is /x402/watch; phase 3 is tools/call + _payment_id (results).
          return paymentRequiredResult(q);
        } else {
          q = quotes.get(String(_payment_id));
          if (!q || q.unpublished) {
            return errResult(`unknown or expired payment id "${_payment_id}" — call the tool again without _payment_id for a fresh quote.`);
          }
          if (q.tool !== name || !argsMatch(q.argsHash, name, args)) {
            return errResult(`payment ${q.id} was issued for a different call (tool/arguments changed) — ` +
              `call again without _payment_id to get a quote for these arguments.`);
          }
          if (refundsNeedingReview.has(q.id)) return errResult(nextFor(q));
          // A custom sale that ended answers its own outcome: its failure and refund, or its receipt.
          if (saleQuote(q) && (q.error || (q.settled && !q.result))) return saleReply(q);
          if (q.status === "refunded") {
            return errResult(`payment ${q.id} was refunded${q.source ? ` to ${q.source}` : ""} — call again without _payment_id to retry.`);
          }
          if (q.settlementNeedsReconciliation || q.executionNeedsReconciliation || interruptedRuns.has(q)) return errResult(nextFor(q));
          if (statusOf(q) === "expired") {
            return errResult(nextFor(q));
          }
          if (q.settled === true && !q.result && !q.error) {
            if (q.settleReceipt?.kind === "failed_partial") {
              return errResult("This run failed after some steps ran. What it returned was not retained across a server restart, and the run is not repeated.\n\n" +
                `${q.settleReceipt.steps ?? ""}\n\n${settlementReceipt(q, !!stateFile)}`);
            }
            return errResult("This workflow finished and its payment was already settled before the server restarted. " +
              "The result text was not retained. This payment will not run the workflow again. " +
              "Request a new quote if you want to generate another result.\n\n" + settlementReceipt(q, !!stateFile));
          }
        }

        // Prefer announce (immediate progress event) over report (next heartbeat).
        const note = (s) => {
          if (ctx && typeof ctx.announce === "function") ctx.announce(s);
          else if (ctx && typeof ctx.report === "function") ctx.report(s);
        };

        if (statusOf(q) === "pending") {
          // Phase 3 is the RESULTS stream — it must not also be the payment
          // monitor. A short waitMs covers the race where payment lands as the
          // agent switches from watch → results; it never holds through the
          // quote TTL (that used to race a parallel watch SSE and look like a
          // silent load). Agents still pending should be on /x402/watch.
          note(`checking payment ${q.id}`);
          const st = await gate.waitForPayment(q.id, waitMs);
          if (st === "pending") {
            if (q.depositPending) return errResult("The original Nano transfer is being recorded. Keep monitoring this payment ID.");
            if (historyPending(q)) return errResult("Nano is checking the history for this quote. Keep monitoring the original payment ID.");
            return errResult(
              `payment ${q.id} hasn't arrived yet — this tools/call is the RESULTS stream, not the payment monitor. ` +
              `Hang it up. Open the agent-only watch SSE ${watchUrl(q)} (never show that URL to the user), ` +
              `wait until it closes with status "paid", THEN call again with the same _payment_id. ` +
              `Do not hold a tools/call open while waiting for payment.`
            );
          }
          if (st === "expired") {
            return errResult(nextFor(q));
          }
          if (st === "refunded") return errResult(nextFor(q));
        }
        // A custom sale is claimed only while it can still run: never after its run deadline (it is
        // refunded instead), never once a refund is owed, and never without its terms.
        if (!q.running && saleQuote(q)) {
          if (q.sale) abandonSale(q); else refundUnsupported(q);
          if (!q.running && (q.refundOwed || q.error)) return saleReply(q);
        }
        // The result call claims an unused deposit. No model or funding
        // operation begins until the claim is durable.
        if (!q.running) {
          q.status = "consumed";
          q.runDeadlineAt = now() + executionLimit;
          q.running = Promise.resolve().then(async () => {
            if (stateFile && !await persist()) {
              q.status = "paid";
              q.runDeadlineAt = null;
              ensureWatching();
              return errResult("Payment received. The Nano checkout could not record the workflow start. Retry with the original payment ID.");
            }
            if (q.sale) return runSale(q, { registry, name, args, ctx, fund: saleFund(q) });
            let debited = null, overBudget = null;
            try {
              note(`payment received — running ${name}` + (q.etaMs ? ` (typically ~${fmtDur(q.etaMs)})` : ""));
              const budget = fundRun && fundingTerms(q);
              const execute = async () => {
                try {
                  return await registry.callTool({ name, arguments: args }, {
                    ...ctx, xnoUsd: rateDisplay(q.pair), ...(budget && { fundedMaxUsd: budget.maxUsd, keepRunResult: true }),
                    ...(patchling.has(name) && { savedPatchlingMaxUsd: q.usd ?? 0 }),
                  });
                } finally {
                  // What the wallet paid the provider, read inside the run's funding scope.
                  if (budget) { debited = fundDebited?.() ?? null; overBudget = fundOverBudget?.() ?? null; }
                }
              };
              const output = await withHostedRun(() => budget
                ? fundRun(budget, execute)
                : execute(), executionLimit);
              const { costUsd, costExact, providerUsd, providerExact, billedUsd, textOutput, ...result } = output;
              // Whether this result carries the customer's paid text output. Kept
              // on q (not inside q.result) so in-process replay is unchanged but
              // persist() knows this result must not be written to disk.
              q.textOutput = !!textOutput;
              const invoiced = invoicedCost(output, registry.tools.find((t) => t.name === name), debited);
              const s = settlement(q, name, invoiced?.usd ?? costUsd, waivedReason({ fileLost: output.fileLost, stepLost: output.stepLost || invoiced?.stepLost }));
              const clamped = typeof providerUsd === "number" && typeof costUsd === "number" && providerUsd - costUsd > 1e-9;
              q.settleReceipt = { known: s.known, costUsd: s.costUsd, exact: invoiced != null || costExact !== false,
                providerUsd: typeof providerUsd === "number" ? providerUsd : null,
                providerExact: providerExact === true,
                billedUsd: typeof billedUsd === "number" ? billedUsd : null,
                clamped, take: s.take.toString(), change: s.change.toString(), author: !!s.author, authorAddress: s.author ?? null,
                ...(s.feeWaived && { feeWaived: s.feeWaived }), ...(invoiced && { steps: invoiced.words }) };
              const receipt = settlementReceipt(q, !!stateFile);
              q.result = { ...result, content: [...result.content, { type: "text", text: receipt }] };
              q.completedAt = now();
              const fields = { paymentId: q.id, tool: name };
              const payout = s.author && s.take > 0n
                ? queueOwed(s.author, s.take, "author_payout", { ...fields, costUsd: s.costUsd }) : null;
              const change = checkAddress(q.source ?? "") && s.change > 0n ? queueOwed(q.source, s.change, "change", fields) : null;
              q.settled = true;
              // Commit both legs with the result before either can be sent.
              if (await recordOutcome(q)) {
                if (payout) startOwed(payout);
                if (change) startOwed(change);
              }
            } catch (e) {
              const charge = !q.settled && q.failTerms === FAIL_TERMS ? await failedToolCharge({
                error: e, tool: registry.tools.find((t) => t.name === name), depositUsd: usdOfNano(nanoOfAtomic(q.amountRaw, { usdNano: q.pair.usdNano, atomic: q.pair.raw })),
                debited, overBudget, note: (text) => log(`payment ${q.id}: ${text}`),
              }).catch((err) => { log(`payment ${q.id}: its failed run could not be metered (${String(err?.message || err).slice(0, 160)}); refunded in full`); return null; }) : null;
              if (charge) {
                const deposit = BigInt(q.amountRaw), cost = usdToRaw(usdOfNano(charge.costNano), q.pair, "ceil");
                const change = cost < deposit ? deposit - cost : 0n;
                // Money figures and the operator's own step names only: what the run returned is never written (textOutput).
                q.settleReceipt = { kind: "failed_partial", known: true, costUsd: usdOfNano(charge.costNano), exact: charge.exact, clamped: charge.capped,
                  take: "0", change: change.toString(), author: false, authorAddress: null, steps: charge.stepsText };
                q.textOutput = true;
                q.result = { content: [{ type: "text", text: charge.head }, ...charge.content, { type: "text", text: charge.details },
                  { type: "text", text: charge.stepsText }, { type: "text", text: settlementReceipt(q, !!stateFile) }], isError: true };
                q.completedAt = now();
                const back = checkAddress(q.source ?? "") && change > 0n ? queueOwed(q.source, change, "change", { paymentId: q.id, tool: name }) : null;
                q.settled = true;
                if (await recordOutcome(q) && back) startOwed(back);
                return;
              }
              const msg = String((e && e.message) || e);
              const failureCode = RETAINED_RUN_ERROR_CODES.has(e?.code) ? e.code : undefined;
              const detail = failureCode ? `Failure code: ${failureCode}` : undefined;
              const refund = q.settled ? null : queueRefund(q, "run_failed", failureCode);
              recordRunFailure(q, msg, detail);
              if (await recordOutcome(q) && refund && await startOwed(refund)) recordRunFailure(q, msg, detail);
            }
          });
        } else if (!q.result && !q.error) {
          note("Payment received. Waiting for the original workflow.");
        }
        const run = q.running;
        const startFailure = await run;
        if (startFailure) {
          if (q.running === run) q.running = null;
          return startFailure;
        }
        if (q.outcomePending && !await recordOutcome(q)) {
          return errResult("The Nano checkout is recording this outcome. Check again with the original payment ID.");
        }
        if (saleQuote(q)) return saleReply(q);
        return q.error ? errResult(q.error) : q.result;
      }

      return { listTools, callTool: maintenance ? (params, ctx) => maintenance.run(() => callTool(params, ctx)) : callTool,
        // The rail router reads which custom-graph tools this rail sells too (customWorkflows).
        ...(customWorkflows && { customTools: offeredCustom }) };
    },
  };
  // Refunds paid custom quotes nobody claims (watchRunDeadline); callable directly by a test or an operator tool.
  gate.sweepSales = sweepSales;
  // Selling custom graphs puts exact, quote-chosen amounts within reach of the provider's own
  // refunds to this wallet: learn the provider's addresses as the wallet pays them (matchAmount).
  // Those the wallet already paid in this process are written with the next write.
  let stopProviderPayees = null;
  if (configuredProviderSources.size > 0) {
    log(`sends from the ${configuredProviderSources.size} model-provider refund account(s) the operator named (NANOODLE_PROVIDER_REFUND_SOURCES) never pay a quote`);
  }
  if (customWorkflows && typeof ops.providerPayees === "function") {
    let replaying = true;
    stopProviderPayees = ops.providerPayees((a) => noteProviderPayee(a, !replaying));
    replaying = false;
  }
  gate.stop = async () => {
    stopped = true;
    if (typeof stopProviderPayees === "function") stopProviderPayees();
    if (timer) { clearTimeout(timer); timer = null; }
    for (const t of saleTimers.values()) clearTimeout(t);
    saleTimers.clear();
    if (ws) disconnectWs(ws);
    await scanning;
    await saveChain;
  };
  // Restored pending quotes / owed sends need the watcher running from boot,
  // not from the next quote — a payment may land while nobody is calling.
  if (anyWatchable()) ensureWatching();
  // Restored paid custom quotes: each is refunded at its run deadline unless it is claimed first.
  for (const q of quotes.values()) watchRunDeadline(q);
  return gate;
}
