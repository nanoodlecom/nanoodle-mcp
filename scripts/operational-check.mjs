#!/usr/bin/env node
// Read-only production readiness. No Workflow.run, payment, work generation,
// signing, receive sweep, assignment start, bid, submission or price mutation.
import { NANOGPT_API_ORIGIN } from "../src/nanogpt-origin.mjs";
import { readFileSync, mkdirSync, mkdtempSync, chmodSync, lstatSync, statfsSync, rmSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { createHash } from "node:crypto";
import { PrivateStateDurabilityError, syncPrivateStateParentSync, writePrivateStateSync } from "../src/private-state.mjs";
import { hostname } from "node:os";
import { execFileSync } from "node:child_process";
import { deriveAddress, derivePublicKey, checkAddress, hashBlock } from "nanocurrency";
import { createProbeFetch } from "../src/probe-http.mjs";
import { waitForRecentAppStart } from "../src/probe-startup.mjs";
import { paymentLiabilities, nearLiquidityChecks, nanoLiquidityCheck, paidNearRunFundingRaw, paidNanoRunFundingRaw,
  marketRunFunding, recentPaidWorkflowFailures, recentExactSaleSignals, recentNanoExactSaleSignals } from "../src/operational-state.mjs";
import { findUnrecordedNanoPayments, nanoWatchDemand, NANO_SCAN_GRACE_MS } from "../src/operational-nano-watch.mjs";
import { completeAnchoredNanoHistory, NANO_HISTORY_PAGE, NANO_RECEIVABLE_COUNT } from "../src/nano-payment-history.mjs";
import { base58Encode, base58Decode, createNearRpcPool, loadNearSigner, checkUsdcMerchant, parseNearToYocto, USDC_CONTRACTS } from "../src/near/index.mjs";
import { readNearPaymentReceipts, readNearReceiptTransaction } from "../src/near/watch.mjs";
import { hasUnverifiedNearPaymentClaim, SETTLED_NEAR_QUOTE_RETENTION_MS } from "../src/near/ledger.mjs";
import { assertFreshBlock, nearBlockIdentity } from "../src/near/freshness.mjs";
import { DUST_STEP_YOCTO, QUOTE_DUST_SLOTS, usdToYocto } from "../src/near/amount.mjs";
import { USDC_RATE } from "../src/near/ft.mjs";
import {
  countOpenNearQuotes, heldNearQuoteAmounts, nearPaymentWatchCoverage, MAX_OPEN_NEAR_QUOTES, PAYMENT_WATCH_META, RETAIN_NEAR_QUOTE_MS,
} from "../src/near/quote-capacity.mjs";
import { authorAddress, resolveWalletKey, isThrottleError } from "../src/wallet.mjs";
import { rpcPeerSetId, selectRpcCooldowns } from "../src/rpc-backoff.mjs";
import { LIVE_RATE_MAX_AGE_MS, parseUsdNano } from "../src/gate.mjs";
import { readCatalog, fetchListingPrice, budgetFromPrice, marketEscrowTerms, listingWorkflowPriceSample } from "../src/market/catalog.mjs";
import { resolveJobBrief } from "../src/market/brief.mjs";
import { createMarketClient, MarketApiError } from "../src/market/client.mjs";
import { createMarketFeeGuard } from "../src/market/fee-guard.mjs";
import { marketDeliveryWindow } from "../src/market/deadline.mjs";
import { knownUsd } from "../src/usd.mjs";
import { marketNeedUsd } from "../src/market/runner.mjs";
import { computePrice, priceSavedWorkflow } from "../src/tools.mjs";
import { DEFAULT_HOSTED_RUN_MS } from "../src/hosted-run.mjs";
import { MEDIA_EXTS } from "../src/sweep.mjs";
import { NANO_READ_TIMEOUT_MS, NANO_COLD_STANDBY_SCAN_REQUESTS, NANO_LEGACY_COLD_STANDBY_SCAN_REQUESTS, NANO_FUNDING_EVIDENCE_MS, NANO_GENESIS, checkNanoGenesis, matchesNanoConfirmedBlock, nanoAccountView, nanoStandbyConfig, nanoReserveConfig,
  qualifyNanoAccountViews, sameAccountView, checkedReceivable, assertDistinctNanoRpcPeers, nanoOwnedPrimary, parseNanoRpcUrls } from "../src/nano-read-pool.mjs";
import { selectNanoCheckpoint } from "../src/nano-checkpoint.mjs";
import { FUNDING_REPORT_INTERVAL_MS, FUNDING_REPORT_MAX_AGE_MS, fundingReportFailure, selectFundingPause } from "../src/funding-report.mjs";
import { nearFundingNeed, nearRefundClaims, nearRefundFinalHeight, readNearFunding, readNearTransferFunding } from "../src/near/funding.mjs";
import { RAW_PER_XNO, parseSpreadBps, spreadPair } from "../src/near/rates.mjs";
import { Workflow, estimateGraphCost } from "nanoodle";
import { exactUsd, forecastGraphCost, SERVICE_FEE_RATE } from "../src/custom-workflow.mjs";
import { nearRunFundingBudget } from "../src/funding-liabilities.mjs";
import { runFundingBudget } from "../src/run-funding.mjs";
import { atomicJson, canonicalCanaryOutput, checkGraph, DEFAULT_CHECK_MAX_NEAR, isCanarySample } from "./near-check.mjs";

const ALL = ["nano", "near", "usdc", "market"];
// Match the public probe. A slow endpoint can otherwise return a newer
// block than every fast peer and delay each subsequent read in this pass.
const NEAR_PROBE_TIMEOUT_MS = 6_000;
const NEAR_BACKFILL_ALERT_MS = 5 * 60_000;
const NEAR_DISCOVERY_MAX_PROOF_AGE_MS = 27 * 3600_000;
const NANO_TELEMETRY_AGE_MS = 90_000;
const NANO_LEDGER_LAG_BLOCKS = 1_000n;
// Old blocks can stay unconfirmed on a node that holds every block and confirms new ones as
// they arrive: nobody votes on them again. Such a backlog passes up to this size; one that
// grows, or confirmations that stop, fail nano-ledger-confirmation-progress.
const NANO_LEDGER_UNCONFIRMED_BLOCKS = 10_000n;
const NANO_CEMENTATION_WINDOW_MS = 10 * 60_000;
const NANO_CEMENTATION_SAMPLE_MAX_AGE_MS = 12 * 60_000;
const NANO_PEER_ADVANCE_BLOCKS = 50n;
const MARKET_PICKUP_GRACE_MS = 5 * 60_000;
const MARKET_MAX_PAGES = 5;
const MARKET_MAX_REPRICES = 20;
const MARKET_SLA_WARNINGS = ["market-sla-execution-overdue", "market-sla-start-window-ended",
  "market-sla-retry-after-cutoff", "market-sla-delivery-due"];
const SHARED_SAVED_WORKFLOWS = ["image-model-arena", "mix-the-references", "neon-shrine-duel", "sing"];
// Sold for Nano only, at its listed deposit: the provider lists no rate for its video model,
// so there is no fresh price to hold the deposit against and the NEAR rails do not offer it.
const NANO_DEPOSIT_ONLY_WORKFLOWS = ["photo-to-video"];
const EXTRA_NANO_WORKFLOW_LIMIT = 8;
const NANO_SAVED_DEPOSIT = /Runs on NanoGPT — \$(\d+(?:\.\d+)?) deposit per call, paid in Nano \(XNO\) —/;
const NEAR_WORKFLOW_TEMPLATE = "idea-to-3d-model";
const CAPACITY_WARNING = 0.8;
const BACKUP_VERIFICATION_AGE_MS = 2 * 3600_000;
const BACKUP_CAPTURE_AGE_MS = 26 * 3600_000;
const BACKUP_REPLICATION_GRACE_MS = 15 * 60_000;
const REFUND_FUNDING_CODES = new Map([
  ["NEAR_FUNDING_INSUFFICIENT", "near-refund-funding-insufficient"],
  ["NEAR_FUNDING_UNAVAILABLE", "near-refund-funding-unavailable"],
  ["NEAR_FUNDING_STALE", "near-refund-funding-stale"],
]);
class CheckError extends Error {}
const need = (condition, code) => { if (!condition) throw new CheckError(code); };
const readJson = file => JSON.parse(readFileSync(file, "utf8"));
const safeCode = e => e instanceof CheckError ? e.message : /^[A-Z_]{2,60}$/.test(e?.code || "") ? e.code : /Timeout|Abort/.test(e?.name || "") ? "request-timeout" : "probe-failed";
const positiveDecimal = value => typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value)
  && Number.isFinite(Number(value)) && Number(value) > 0;

function nanoLedgerCount(value) {
  if (typeof value !== "string" || !/^[1-9]\d{0,19}$/.test(value)) return null;
  const count = BigInt(value);
  return count < (1n << 64n) ? count : null;
}

function nanoLedgerCounters(count, cemented) {
  const blocks = nanoLedgerCount(count), confirmed = nanoLedgerCount(cemented);
  if (blocks === null || confirmed === null || confirmed > blocks) return null;
  return { blocks, confirmed };
}

function nanoPeerLedgerBaseline(metrics, now) {
  // The local node validates telemetry signatures on receipt. Use its raw
  // cached peer observations: the non-raw RPC can return the local counters.
  const peers = new Map();
  for (const sample of Array.isArray(metrics) ? metrics : []) {
    if (sample?.genesis_block !== NANO_GENESIS || !/^node_[13][13456789abcdefghijkmnopqrstuwxyz]{59}$/.test(sample.node_id)
      || !/^[a-f0-9]{128}$/i.test(sample.signature)) continue;
    const at = typeof sample.timestamp === "string" && /^\d{13}$/.test(sample.timestamp) ? Number(sample.timestamp) : NaN;
    if (!Number.isFinite(at) || now - at > NANO_TELEMETRY_AGE_MS || at - now > 30_000) continue;
    const ledger = nanoLedgerCounters(sample.block_count, sample.cemented_count);
    if (ledger && (!peers.has(sample.node_id) || at > peers.get(sample.node_id).at)) {
      peers.set(sample.node_id, { at, confirmed: ledger.confirmed });
    }
  }
  need(peers.size >= 3, "nano-ledger-peer-telemetry-insufficient");
  const counts = Array.from(peers.values(), peer => peer.confirmed).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  return { median: counts[Math.floor((counts.length - 1) / 2)], peers: counts.length };
}

function recentNanoLedgerObservation(report, now) {
  const sample = report?.nanoLedgerSync ?? report?.lastNanoLedgerObservation;
  const observedAt = sample?.observedAt ?? Date.parse(report?.checkedAt);
  if (!Number.isSafeInteger(observedAt) || observedAt >= now || now - observedAt > NANO_CEMENTATION_SAMPLE_MAX_AGE_MS
    || nanoLedgerCount(sample?.localConfirmed) === null || nanoLedgerCount(sample?.peerMedianConfirmed) === null) return null;
  // Carry only validated aggregates. A failed probe reports no live counters.
  const observation = { observedAt, localConfirmed: sample.localConfirmed, peerMedianConfirmed: sample.peerMedianConfirmed };
  const { unchangedSince, peerMedianAtStart } = sample;
  if (Number.isSafeInteger(unchangedSince) && unchangedSince > 0 && unchangedSince <= observedAt
    && nanoLedgerCount(peerMedianAtStart) !== null) Object.assign(observation, { unchangedSince, peerMedianAtStart });
  const { since, leadAtStart, lastIncreaseAt = observedAt, alerted } = sample.wideningGap ?? {};
  if (Number.isSafeInteger(since) && since > 0 && since <= observedAt
    && Number.isSafeInteger(lastIncreaseAt) && lastIncreaseAt >= since && lastIncreaseAt <= observedAt
    && (leadAtStart === "0" || nanoLedgerCount(leadAtStart) !== null)) {
    observation.wideningGap = { since, leadAtStart, lastIncreaseAt, ...(alerted === true && { alerted: true }) };
  }
  return observation;
}

function nanoCementationProgress(current, prior, now) {
  let unchangedSince = now, peerMedianAtStart = current.peerMedianConfirmed;
  if (prior && prior.localConfirmed === current.localConfirmed) {
    unchangedSince = prior.unchangedSince ?? prior.observedAt;
    peerMedianAtStart = prior.peerMedianAtStart ?? prior.peerMedianConfirmed;
  }
  const progress = { unchangedSince, peerMedianAtStart };
  const priorLocal = prior ? BigInt(prior.localConfirmed) : null;
  const local = BigInt(current.localConfirmed), peer = BigInt(current.peerMedianConfirmed);
  if (priorLocal !== null && local < priorLocal) {
    return { ...progress, code: "nano-ledger-local-confirmations-regressed" };
  }
  const stalled = now - unchangedSince >= NANO_CEMENTATION_WINDOW_MS
    && BigInt(current.peerMedianConfirmed) - BigInt(peerMedianAtStart) >= NANO_PEER_ADVANCE_BLOCKS;
  if (stalled) return { ...progress, code: "nano-ledger-confirmations-stalled" };
  if (priorLocal === null) return progress;
  const priorPeer = BigInt(prior.peerMedianConfirmed);

  const priorLead = priorPeer > priorLocal ? priorPeer - priorLocal : 0n;
  const lead = peer - local;
  if (lead < priorLead) return progress;
  // Keep a recent rise through a short plateau. Only another increase can
  // open the trend warning, and a sustained plateau expires the baseline.
  const increased = lead > priorLead;
  const trend = prior.wideningGap;
  const ongoing = trend && now - trend.lastIncreaseAt <= NANO_CEMENTATION_SAMPLE_MAX_AGE_MS
    && BigInt(trend.leadAtStart) < priorLead;
  if (!ongoing && !increased) return progress;
  const since = ongoing ? trend.since : prior.observedAt;
  const leadAtStart = ongoing ? BigInt(trend.leadAtStart) : priorLead;
  const growing = ongoing && (increased || trend.alerted === true)
    && now - since >= NANO_CEMENTATION_WINDOW_MS && lead - leadAtStart >= NANO_PEER_ADVANCE_BLOCKS;
  return { ...progress, wideningGap: { since, leadAtStart: leadAtStart.toString(), lastIncreaseAt: increased ? now : trend.lastIncreaseAt,
    ...(growing && { alerted: true }) },
    ...(growing && { code: "nano-ledger-confirmations-falling-behind" }) };
}

const directNanoUrls = ({ nanoRpcUrls, nanoReserve }) => nanoReserve ? [...nanoRpcUrls, nanoReserve] : nanoRpcUrls;

function currentNanoPaymentPeers(rows, reservePeer) {
  const { current, latestConfirmed } = qualifyNanoAccountViews(rows);
  const ready = current.filter(row => row.paymentReads && row.view.confirmedHeight === latestConfirmed.confirmedHeight);
  // The reserve can only corroborate an ordinary peer's exact account view.
  return ready.filter(row => row.peer !== reservePeer ||
    ready.some(primary => primary.peer !== reservePeer && sameAccountView(primary.view, row.view)));
}

async function readDiscoveryStep(step, read) {
  try { return await read(); }
  catch (error) {
    if (error?.code === "RPC_TIMEOUT") throw new CheckError(`near-discovery-${step}-timeout`);
    throw error;
  }
}

async function checkoutStreamFrame(response, code) {
  need(response.status === 200 && /^text\/event-stream\b/.test(response.headers.get("content-type") || ""), code);
  const frame = /^event: status\r?\ndata: (.+)\r?\n\r?\n/m.exec(await response.text());
  need(frame, code);
  return JSON.parse(frame[1]);
}

function backupVerificationProof(file, read, now, stage) {
  let record;
  try { record = read(file); }
  catch { throw new CheckError(`${stage}-proof-unavailable`); }
  const parse = value => typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(value)
    ? Date.parse(value) : NaN;
  const verified = parse(record?.verifiedAt), captured = parse(record?.capturedAt);
  const hasGeneration = record?.generation !== undefined;
  const publishedAt = hasGeneration && stage === "backup-export" ? parse(record.publishedAt) : null;
  need(record?.v === 1 && Number.isFinite(verified) && Number.isFinite(captured)
    && captured <= verified + 30_000 && verified <= now + 30_000 && captured <= now + 30_000, `${stage}-proof-invalid`);
  need(!hasGeneration || (typeof record.generation === "string" && /^[0-9a-f]{64}$/.test(record.generation)
    && (publishedAt === null || (publishedAt >= captured - 30_000
      && publishedAt <= verified + 30_000 && publishedAt <= now + 30_000))),
  `${stage}-proof-invalid`);
  return { generation: record.generation, publishedAt, capturedAt: captured,
    verificationAgeMs: now - verified, captureAgeMs: now - captured };
}

function savedPricingContent(result) {
  const content = result?.structuredContent, pricing = content?.pricing;
  need(!result?.isError && pricing?.currency === "USD" && pricing.safety?.ok === true
    && Array.isArray(pricing.unpriced) && pricing.unpriced.length === 0, "saved-workflow-not-priceable");
  need(!content.payment && !content.quote && !content.x402, "saved-workflow-preview-invalid");
  const amounts = [pricing.estimatedCost?.usd, pricing.likelyCharge?.usd, pricing.deposit?.usd];
  need(amounts.every(positiveDecimal) && Number(amounts[0]) <= Number(amounts[1])
    && Number(amounts[1]) <= Number(amounts[2]), "saved-workflow-preview-invalid");
  return content;
}

function retainedMediaNames(quotes, bases, now, retentionMs) {
  const names = new Set();
  for (const quote of quotes) {
    for (const block of quote.result?.content ?? []) {
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      const divider = block.text.lastIndexOf(": ");
      if (divider < 0) continue;
      const url = block.text.slice(divider + 2);
      const base = bases.find(prefix => url.startsWith(prefix));
      if (!base) continue;
      const name = url.slice(base.length);
      // emitResult names hosted media with the creation time, sequence and random suffix.
      const match = /^[\w.-]+-(\d{13})-\d+-[a-f0-9]{12}\.([a-z0-9]+)$/.exec(name);
      if (!match || !MEDIA_EXTS.has(match[2]) || match[0] !== name) continue;
      const age = now - Number(match[1]);
      need(age >= -30_000, "paid-media-timestamp-ahead");
      if (retentionMs === 0 || age < retentionMs) names.add(name);
    }
  }
  return names;
}

function previewDeposit(content, asset, network) {
  const currency = content[asset], depositUsd = content.pricing.deposit.usd;
  need(currency?.network === network, "saved-workflow-denomination-invalid");
  if (asset === "usdc") {
    need(currency.tokenContract === USDC_CONTRACTS[network] && currency.decimals === 6
      && currency.usdcUsd === "1", "saved-workflow-denomination-invalid");
    return { base: usdToYocto(depositUsd, USDC_RATE, "ceil"), rate: USDC_RATE, step: 1n };
  }
  need(positiveDecimal(currency.rate?.nearUsd) && positiveDecimal(currency.depositNear)
    && positiveDecimal(currency.likelyChargeNear), "saved-workflow-denomination-invalid");
  const amount = parseNearToYocto(currency.depositNear);
  need(amount >= parseNearToYocto(currency.likelyChargeNear), "saved-workflow-denomination-invalid");
  const rate = spreadPair(parseUsdNano(currency.rate.nearUsd), parseSpreadBps(currency.rate.spreadBps));
  const yocto = usdToYocto(depositUsd, rate, "ceil");
  const base = ((yocto + DUST_STEP_YOCTO - 1n) / DUST_STEP_YOCTO) * DUST_STEP_YOCTO;
  need(amount === base, "near-deposit-conversion-invalid");
  return { base: amount, rate, step: DUST_STEP_YOCTO };
}

export function isMarketWorkerAlive(lock, appDirectory = fileURLToPath(new URL("../", import.meta.url))) {
  if (!Number.isSafeInteger(lock?.pid) || lock.pid <= 0) return false;
  need(lock.host === hostname() && lock.boot === readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(), "market-worker-lock-is-foreign");
  const processDir = `/proc/${lock.pid}`, releaseDir = realpathSync(appDirectory);
  try {
    const [, entrypoint] = readFileSync(join(processDir, "cmdline"), "utf8").split("\0");
    // A former worker can still have "/current" in argv after that symlink
    // moves. Its kernel working directory stays in the release it started in.
    return isAbsolute(entrypoint || "") && realpathSync(join(processDir, "cwd")) === releaseDir
      && realpathSync(entrypoint) === join(releaseDir, "bin/nanoodle-mcp.mjs");
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ESRCH") return false;
    throw error;
  }
}

const INCIDENT_REMINDER_MS = 6 * 3_600_000;

// Keep every observation in the report. A different endpoint timing out
// should not reopen the same incident. Group only known RPC diagnostics.
// The owned Nano node, quorum checks, discovery as a whole, conflicting
// evidence, insufficient funds and any admission failure stay distinct.
function transientRpcDiagnostic({ stage, code, domains }) {
  if (!Array.isArray(domains) || domains.length) return false;
  if (/^nano-(?:node|payment-read-peer)-[1-9]\d*$/.test(stage)) {
    return /^http-5\d\d$/.test(code) || code === "nano-rpc-rate-limited" || code === "request-timeout";
  }
  if (/^near-discovery-peer-\d+$/.test(stage)) {
    return code === "UNKNOWN_TRANSACTION" || /^near-discovery-(?:transaction|block|account-changes|receipt-lookup)-timeout$/.test(code);
  }
  const funding = /^(near|usdc)-funding-peer-\d+$/.exec(stage);
  if (funding) return code === `${funding[1]}-funding-peer-proof-unavailable`;
  return code === "RPC_TIMEOUT" && (stage === "near-canary-payer-funding"
    || /^near-(?:node|access-key-peer|token-metadata-peer|token-registration-peer)-\d+$/.test(stage));
}

export function finishOperationalReport(stateDir, checks, now = Date.now(), {
  fundingPause = null, nearBackfilling = null, nanoLedgerSync = null, nanoPaymentReadPeers = null, invocationId = null,
} = {}) {
  const latest = join(stateDir, "latest.json");
  let previous; try { previous = readJson(latest); } catch { /* first probe */ }
  const priorBackfill = previous?.nearBackfillSince;
  let nearBackfillSince = Number.isSafeInteger(priorBackfill) && priorBackfill > 0 && priorBackfill <= now ? priorBackfill : null;
  if (nearBackfilling === false) nearBackfillSince = null;
  if (nearBackfilling === true) {
    nearBackfillSince ??= now;
    if (now - nearBackfillSince >= NEAR_BACKFILL_ALERT_MS) {
      checks = [...checks, { stage: "near-watcher-backfill", ok: false, code: "near-watcher-backfill-delayed", domains: [] }];
    }
  }
  const nanoObservedAt = nanoLedgerSync?.observedAt ?? now;
  const lastNanoLedgerObservation = recentNanoLedgerObservation(previous, nanoObservedAt);
  if (nanoLedgerSync) {
    const { code, ...progress } = nanoCementationProgress(nanoLedgerSync, lastNanoLedgerObservation, nanoObservedAt);
    nanoLedgerSync = { ...nanoLedgerSync, ...progress };
    const check = code
      ? { stage: "nano-ledger-confirmation-progress", ok: false, code, domains: [] }
      : { stage: "nano-ledger-confirmation-progress", ok: true };
    checks = [...checks, check].sort((a, b) => a.stage.localeCompare(b.stage));
  }
  const failed = checks.filter(c => !c.ok);
  const admission = Object.fromEntries(ALL.map(asset => [asset, !failed.some(c => c.domains?.includes(asset))]));
  const causes = failed.filter(c => !transientRpcDiagnostic(c));
  const fingerprint = createHash("sha256").update(JSON.stringify([causes.map(c => [c.stage, c.code]).sort(), admission])).digest("hex");
  // Preserve a peer-only reminder window across passing samples. No stale
  // failure or admission state carries over. A different cause still has
  // its own first-seen time and can alert immediately.
  const prior = previous?.peerAdvisorySince;
  let peerAdvisorySince = Number.isSafeInteger(prior) && prior > 0 && prior <= now && now - prior < INCIDENT_REMINDER_MS
    ? prior : null;
  const peersOnly = failed.length > 0 && causes.length === 0;
  if (peersOnly) peerAdvisorySince ??= now;
  const firstSeenAt = peersOnly ? peerAdvisorySince
    : previous?.fingerprint === fingerprint && previous.ok === false ? previous.firstSeenAt : now;
  const reminder = Math.floor((now - firstSeenAt) / INCIDENT_REMINDER_MS);
  const incidentId = createHash("sha256").update(`${fingerprint}:${firstSeenAt}:${reminder}`).digest("hex").slice(0, 32);
  const report = { v: 1, ok: failed.length === 0, checkedAt: new Date(now).toISOString(),
    stage: causes[0]?.stage || failed[0]?.stage || "complete",
    ...(peerAdvisorySince !== null && { peerAdvisorySince }),
    admission, checks, ...(/^[a-f0-9]{32}$/.test(invocationId || "") && { invocationId }),
    ...(failed.length ? { fingerprint, firstSeenAt, incidentId } : {}), ...(fundingPause && { fundingPause }),
    ...(nearBackfillSince !== null && { nearBackfillSince }), ...(nanoLedgerSync && { nanoLedgerSync }),
    ...(!nanoLedgerSync && lastNanoLedgerObservation && { lastNanoLedgerObservation }),
    ...(nanoPaymentReadPeers !== null && { nanoPaymentReadPeers }) };
  mkdirSync(stateDir, { recursive: true, mode: 0o755 }); atomicJson(latest, report);
  // This file contains ONLY fixed probe names/codes and aggregate observations.
  // The separate alert user needs to read it, without access to app secrets.
  chmodSync(latest, 0o644);
  return report;
}

// A five-minute check can start during a single rejected standby read.
// Give the wallet one refresh cycle before sampling any ledgers. This sample
// only controls timing. The full check always reads and validates live state,
// including the pause history, and never grants a checkout lease.
export async function runScheduledOperationalCheck(config, deps = {}) {
  if (config.nanoStandby) {
    try {
      const first = (deps.readJson || readJson)(join(config.outDir, "funding-health.json"));
      const at = (deps.now || Date.now)(), checkedAt = Date.parse(first.checkedAt);
      const pause = selectFundingPause(first.pause, at);
      const left = FUNDING_REPORT_INTERVAL_MS + NANO_READ_TIMEOUT_MS - (at - checkedAt);
      if (first.v === 1 && first.ok === false && first.code === "nano-rpc-standby-budget"
          && pause?.code === first.code && pause.lastFailedAt === checkedAt && pause.recoveredAt === null
          && checkedAt <= at && left > 0
          && first.nanoRpc?.configuration === rpcPeerSetId([...directNanoUrls(config), config.nanoStandby.url])) {
        await (deps.delay || sleep)(left);
      }
    } catch { /* Missing or malformed state goes directly to the authoritative checks. */ }
  }
  return runOperationalCheck(config, deps);
}

export async function runOperationalCheck(config, deps = {}) {
  const now = deps.now || Date.now, read = deps.readJson || readJson;
  const timeoutMs = config.timeoutMs || 12_000;
  const request = createProbeFetch({ fetch: deps.fetch || globalThis.fetch, timeoutMs });
  const priceWorkflow = deps.computePrice || computePrice;
  const providerUsesWallet = config.providerUsesWallet !== false;
  const marketUsesWallet = providerUsesWallet && !config.marketProviderKeyFile;
  const providerReserveUsd = config.providerReserveUsd || (providerUsesWallet ? "2" : "0");
  const checks = [];
  const directUrls = directNanoUrls(config);
  const reservePeer = config.nanoReserve ? config.nanoRpcUrls.length : null;
  const peerUrls = config.nanoStandby ? [...directUrls, config.nanoStandby.url] : directUrls;
  let ownedPrimary;
  let nanoCooldowns = [];
  let standbyCheckpoint = null;
  const check = async (stage, fn, domains = ALL) => {
    try { const value = await fn(); checks.push({ stage, ok: true }); return value; }
    catch (e) { checks.push({ stage, ok: false, code: safeCode(e), domains }); return null; }
  };
  const nanoRpcConfig = await check("nano-rpc-peers", () => {
    assertDistinctNanoRpcPeers(peerUrls);
    ownedPrimary = nanoOwnedPrimary(config.nanoRpcUrls, config.trustOwnedPrimary);
    return true;
  });
  const backup = config.backupExportReport &&
    await check("backup-export-proof", () => backupVerificationProof(config.backupExportReport, read, now(), "backup-export"), []);
  if (backup) {
    await check("backup-export-freshness", () => need(backup.verificationAgeMs <= BACKUP_VERIFICATION_AGE_MS, "backup-export-overdue"), []);
    await check("backup-capture-freshness", () => need(backup.captureAgeMs <= BACKUP_CAPTURE_AGE_MS, "backup-capture-overdue"), []);
  }
  const copy = config.backupCopyReport &&
    await check("backup-copy-proof", () => backupVerificationProof(config.backupCopyReport, read, now(), "backup-copy"), []);
  if (copy) await check("backup-copy-freshness", () => need(copy.verificationAgeMs <= BACKUP_VERIFICATION_AGE_MS, "backup-copy-overdue"), []);
  if (backup && copy) {
    const pending = backup.generation && copy.generation && backup.generation !== copy.generation
      && (now() - backup.publishedAt <= BACKUP_REPLICATION_GRACE_MS
        // The offsite receipt can arrive between export index and health publication.
        || (copy.capturedAt > backup.capturedAt && copy.verificationAgeMs <= 30_000));
    if (pending) checks.push({ stage: "backup-copy-generation-pending", ok: true });
    else await check("backup-copy-generation", () => {
      need(backup.generation && copy.generation, "backup-copy-generation-unavailable");
      need(backup.generation === copy.generation, "backup-copy-generation-overdue");
      need(backup.capturedAt === copy.capturedAt, "backup-copy-generation-inconsistent");
    }, []);
  }
  const http = async (url, init = {}) => {
    const response = await request(url, init); need(response.ok, `http-${response.status}`); return response.json();
  };
  const nanoRpc = async (url, body, signal) => {
    need(["account_info", "account_history", "receivable", "block_count", "version", "block_info", "blocks_info", "telemetry"].includes(body.action), "probe-action-forbidden");
    const response = await request(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
    need(response.status !== 429, "nano-rpc-rate-limited");
    need(response.ok, `http-${response.status}`);
    const result = await response.json();
    need(!result.error || !isThrottleError(result.error), "nano-rpc-rate-limited");
    need(!result.error, "nano-rpc-error"); return result;
  };
  const mcp = async (method, params, site = config.site) => {
    need(["initialize", "tools/list"].includes(method) || (method === "tools/call" && params.name === "price_noodle"), "probe-action-forbidden");
    const result = await http(site + "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    need(!result.error && result.result, "mcp-error"); return result.result;
  };
  const freshPriceOptions = {
    fetch: request, baseUrl: config.nanoGptBase, allowShortLinks: false, requireFreshCatalogs: true, limits: { maxDepositUsd: 1_000_000 },
  };
  async function freshCharge(args) {
    const priced = await priceWorkflow(args, freshPriceOptions);
    const charge = priced?.pricing?.likelyChargeUsd;
    need(priced?.safety?.ok === true && Number.isFinite(charge) && charge >= 0, "workflow-provider-pricing-unavailable");
    return parseUsdNano(exactUsd(charge));
  }
  async function checkSavedWorkflows(site, tools, assets, heldAmounts = null) {
    const names = [...SHARED_SAVED_WORKFLOWS];
    let additional = [];
    if (assets.includes("nano")) {
      const discovered = new Set(tools.filter(tool => /^[a-z0-9_-]{1,64}$/.test(tool?.name) && tool.name !== "run_noodle"
        && !tool.pricedPerRequest && (tool.inputSchema?.properties?._payment_id || NANO_SAVED_DEPOSIT.test(tool.description))
        && !names.includes(tool.name) && !NANO_DEPOSIT_ONLY_WORKFLOWS.includes(tool.name)).map(tool => tool.name));
      if (discovered.size > EXTRA_NANO_WORKFLOW_LIMIT) await check("saved-nano-workflow-coverage", () => {
        need(false, "saved-nano-workflow-scan-incomplete");
      }, []);
      additional = [...discovered].sort().slice(0, EXTRA_NANO_WORKFLOW_LIMIT);
      names.push(...NANO_DEPOSIT_ONLY_WORKFLOWS);
    } else {
      names.push(NEAR_WORKFLOW_TEMPLATE);
    }
    for (const name of [...names, ...additional]) {
      const savedOnly = additional.includes(name);
      const depositOnly = NANO_DEPOSIT_ONLY_WORKFLOWS.includes(name);
      const template = !savedOnly && name === NEAR_WORKFLOW_TEMPLATE;
      // Share the published graph within this site. Run the next graph's price
      // requests after these finish so a cold catalog isn't fetched in a burst.
      const tool = tools.find(t => t?.name === name);
      const graph = (async () => {
        need(template || tool, "saved-workflow-tool-missing");
        const value = await http(site + (template ? "/examples/" : "/graph/") + name + ".json");
        need(Array.isArray(value?.nodes) && value.nodes.length > 0 && Array.isArray(value.links), "saved-workflow-graph-invalid");
        return value;
      })();
      const fresh = graph.then(async published => {
        if (depositOnly) return null;
        if (!savedOnly) return freshCharge({ graph: published });
        // Installed tools quote from attachEstimates and check the bound
        // graph again before a funded run. A custom graph's maximum audio
        // length or prompt requirements do not describe that saved quote.
        const { pricing, catalogs } = await priceSavedWorkflow(published, { fetch: request, baseUrl: config.nanoGptBase });
        const { graph } = new Workflow(published, { quiet: true });
        const cold = estimateGraphCost(graph, catalogs);
        const run = forecastGraphCost(graph, catalogs);
        const charge = Math.max(cold.usd, run.usd) * (1 + SERVICE_FEE_RATE);
        need(pricing.refusals.length === 0 && !pricing.unpriced.some(item => item.catalogMissing)
          && [cold, run].every(estimate => estimate.unpriced === 0 && estimate.priced > 0
            && estimate.items.every(item => Number.isFinite(item.usd) && item.usd > 0))
          && Number.isFinite(charge), "workflow-provider-pricing-unavailable");
        return parseUsdNano(exactUsd(charge));
      });
      await Promise.all(assets.map(asset => check(`saved-workflow-${asset}-${name}`, async () => {
        const [published, charge] = await Promise.all([graph, fresh]);
        const content = savedOnly || depositOnly ? null : savedPricingContent(await mcp("tools/call", {
          name: "price_noodle", arguments: { graph: published, _pay_with: asset === "nano" ? "near" : asset },
        }, site));
        if (asset === "nano") {
          // Fixed-deposit tools on the live Nano API publish the cold deposit
          // in their generated MCP description, including the payment rail.
          const amount = typeof tool.description === "string" && tool.description.match(NANO_SAVED_DEPOSIT)?.[1];
          need(!tool.pricedPerRequest && positiveDecimal(amount), "saved-nano-deposit-unavailable");
          const deposit = parseUsdNano(amount);
          need(depositOnly || (deposit >= charge && (!content || deposit >= parseUsdNano(content.pricing.likelyCharge.usd))), "saved-nano-deposit-too-low");
          await checkUsdRunCapital(`workflow-nano-capital-nano-${name}`, amount, Boolean(authorAddress(published.x402)));
        } else {
          need(parseUsdNano(content.pricing.deposit.usd) >= charge, "saved-workflow-deposit-too-low");
          const denomination = previewDeposit(content, asset, config.network);
          const { base, step } = denomination;
          const held = heldAmounts?.[asset];
          if (held?.size >= Math.ceil(QUOTE_DUST_SLOTS * CAPACITY_WARNING)) {
            // The native preview gives the dust-rounded base, before a unique
            // payment amount is assigned. USDC uses whole micro-USDC units.
            let occupied = 0;
            for (let dust = 1; dust <= QUOTE_DUST_SLOTS; dust++) {
              if (held.has((base + BigInt(dust) * step).toString())) occupied++;
            }
            need(occupied < QUOTE_DUST_SLOTS, "saved-workflow-quote-amounts-exhausted");
            need(occupied < Math.ceil(QUOTE_DUST_SLOTS * CAPACITY_WARNING), "saved-workflow-quote-amounts-low");
          }
          await checkNearPreviewCapital(`workflow-nano-capital-${asset}-${name}`, published, content, denomination);
        }
      }, [])));
    }
  }
  const readNearLedger = () => {
    const ledger = read(join(config.outDir, "near-state.json"));
    need(ledger?.v === 1 && ledger.network === config.network && ledger.merchant === config.merchant, "ledger-account-mismatch");
    return ledger;
  };
  const readNanoLedger = () => read(join(config.outDir, "gate-state.json"));
  const readMarketLedgers = () => config.agents.map(a => read(join(config.marketStateDir, a.handle, "market-state.json")));
  const state = await check("payment-state", async () => {
    const nano = readNanoLedger(), near = readNearLedger(), market = readMarketLedgers();
    const checkedAt = now();
    const liabilities = paymentLiabilities({ nano, near, market }, { now: checkedAt });
    for (const code of liabilities.issues) checks.push({ stage: code, ok: false, code, domains: [] });
    const failures = recentPaidWorkflowFailures({ nano, near, market }, checkedAt);
    const repeated = failures.nano + failures.near + failures.usdc + failures.market >= 2;
    const ok = !repeated && failures.market === 0;
    checks.push({ stage: "paid-workflow-execution", ok, failures,
      ...(ok ? {} : { code: repeated ? "paid-workflow-failures-repeated" : "market-paid-workflow-failed", domains: [] }) });
    // Exact-1 (NANOODLE_SALE_TERMS): every overrun or stop at a quote's limit is an estimator
    // bug, and a payer whose runs mostly fail after paid steps may be dodging the fee. Advisory.
    // Listed only once this ledger has sold on exact-1, so a deposit-1 server's report is unchanged.
    const exact = recentExactSaleSignals({ near }, checkedAt);
    if (exact.seen) {
      const estimatorOk = exact.overruns === 0 && exact.limitStops === 0;
      checks.push({ stage: "near-exact-estimator", ok: estimatorOk, overruns: exact.overruns, limitStops: exact.limitStops,
        ...(estimatorOk ? {} : { code: "near-exact-estimate-exceeded", domains: [] }) });
      checks.push({ stage: "near-exact-failed-partial", ok: exact.payersOverRatio === 0, payers: exact.payersOverRatio,
        ...(exact.payersOverRatio === 0 ? {} : { code: "near-failed-partial-payer-ratio", domains: [] }) });
    }
    // The same for custom graphs sold for Nano (NANOODLE_CUSTOM_RAILS=nano): listed only once one was.
    // A stop because the XNO price fell after the quote is not the estimator's: counted, not failed.
    const nanoExact = recentNanoExactSaleSignals({ nano }, checkedAt);
    if (nanoExact.seen) {
      const estimatorOk = nanoExact.overruns === 0 && nanoExact.limitStops === 0;
      checks.push({ stage: "nano-exact-estimator", ok: estimatorOk, overruns: nanoExact.overruns, limitStops: nanoExact.limitStops,
        rateStops: nanoExact.rateStops,
        ...(estimatorOk ? {} : { code: "nano-exact-estimate-exceeded", domains: [] }) });
      checks.push({ stage: "nano-exact-failed-partial", ok: nanoExact.payersOverRatio === 0, payers: nanoExact.payersOverRatio,
        ...(nanoExact.payersOverRatio === 0 ? {} : { code: "nano-failed-partial-payer-ratio", domains: [] }) });
    }
    return { liabilities, near, nano };
  });
  if (state) await check("near-payment-replay-coverage", () => {
    need(!hasUnverifiedNearPaymentClaim(state.near.quotes, state.near.consumedTx ?? {}), "near-payment-replay-unverified");
  }, ["near", "usdc"]);
  const heldNearAmounts = state && await check("near-open-quote-capacity", () => {
    const quotes = Object.values(state.near.quotes), checkedAt = now();
    const open = countOpenNearQuotes(quotes, checkedAt);
    need(open < MAX_OPEN_NEAR_QUOTES, "near-open-quote-capacity-exhausted");
    if (open >= Math.ceil(MAX_OPEN_NEAR_QUOTES * CAPACITY_WARNING)) {
      checks.push({ stage: "near-open-quote-headroom", ok: false, code: "near-open-quote-capacity-low", domains: [] });
    }
    const coveredThroughMs = nearPaymentWatchCoverage(state.near.meta?.[PAYMENT_WATCH_META]);
    return Object.fromEntries(["near", "usdc"].map(asset => [asset, heldNearQuoteAmounts(quotes, asset, checkedAt, RETAIN_NEAR_QUOTE_MS, { coveredThroughMs })]));
  }, ["near", "usdc"]);
  let mediaRetentionMs;
  function readRuntimeFunding(initial) {
    let cooldowns = [];
    const value = read(join(config.outDir, "funding-health.json"));
    need(value?.v === 1, "funding-report-missing");
    const observedAt = now(), checkedAt = Date.parse(value.checkedAt), age = observedAt - checkedAt;
    const rpc = value.nanoRpc;
    if (Number.isFinite(age) && age >= -30_000 && rpc?.configuredPeers === peerUrls.length
        && (rpc.cooldowns !== undefined || rpc.configuration !== undefined)) {
      need(rpc.configuration === rpcPeerSetId(peerUrls), "nano-peer-configuration-mismatch");
      try {
        cooldowns = selectRpcCooldowns(rpc.cooldowns, peerUrls.length, Math.min(checkedAt, observedAt))
          .filter(item => item.until > observedAt);
        if (initial) nanoCooldowns = cooldowns;
      }
      catch { need(false, "nano-cooldown-observation-invalid"); }
    }
    need(Number.isFinite(age) && age < FUNDING_REPORT_MAX_AGE_MS && age >= -30_000, "funding-report-stale");
    if (initial) mediaRetentionMs = value.mediaRetentionMs;
    if (value.ok === false && Object.hasOwn(value, "code")) throw new CheckError(fundingReportFailure(value.code));
    need(value.protectTransfers === true && (providerUsesWallet ? value.enforced === true : value.creatorReservations === true),
      "funding-not-enforced");
    need(value.writerProtection?.enforced === true, "writer-protection-not-enforced");
    need(value.writerProtection.requiredState === true, "required-state-policy-not-enforced");
    need([value.balanceRaw, value.liabilitiesRaw, value.reservedRaw].every(v => typeof v === "string" && /^\d{1,39}$/.test(v)), "funding-report-invalid");
    const availableRaw = BigInt(value.balanceRaw) - BigInt(value.liabilitiesRaw) - BigInt(value.reservedRaw);
    need(value.ok === true && availableRaw >= 0n, "funding-underfunded");
    need(Number.isSafeInteger(value.activeRuns) && value.activeRuns >= 0, "funding-report-invalid");
    const limit = Object.hasOwn(value, "runTimeoutMs") ? value.runTimeoutMs : DEFAULT_HOSTED_RUN_MS;
    need(Number.isSafeInteger(limit) && limit > 0 && limit <= 24 * 3_600_000, "funding-report-invalid");
    need(value.activeRuns === 0 ? value.oldestStartedAt === null : Number.isSafeInteger(value.oldestStartedAt)
      && value.oldestStartedAt <= now() + 30_000 && now() - value.oldestStartedAt <= limit + 15 * 60_000, "funding-run-stuck");
    need(rpc?.enforced === true && rpc.configuredPeers === peerUrls.length, "nano-read-guard-not-enforced");
    need(rpc.ownedPrimaryInUse === undefined || (ownedPrimary && typeof rpc.ownedPrimaryInUse === "boolean"),
      "nano-read-guard-policy-mismatch");
    const minimum = rpc.ownedPrimaryInUse ? 1 : Math.min(2, config.nanoRpcUrls.length);
    need([rpc.networkPeers, rpc.readablePeers].every(n => Number.isSafeInteger(n) && n >= minimum && n <= peerUrls.length)
      && rpc.minimumPeers === minimum && (!rpc.ownedPrimaryInUse || rpc.readablePeers === 1), "nano-read-guard-no-quorum");
    const readAge = observedAt - rpc.lastReadAt;
    need(Number.isSafeInteger(rpc.lastReadAt) && readAge < FUNDING_REPORT_MAX_AGE_MS && readAge >= -30_000, "nano-read-guard-stale");
    if (rpc.fundingEvidenceExpiresAt !== undefined) {
      const expiresAt = rpc.fundingEvidenceExpiresAt;
      need(config.nanoStandby && rpc.standby?.inUse === true && Number.isSafeInteger(expiresAt)
        && expiresAt > observedAt && expiresAt > rpc.lastReadAt && expiresAt - rpc.lastReadAt <= NANO_FUNDING_EVIDENCE_MS,
      "nano-read-guard-stale");
    }
    let checkpoint;
    try { checkpoint = selectNanoCheckpoint(rpc.checkpoint, config.nanoAddress); }
    catch { need(false, "nano-checkpoint-unavailable"); }
    let coldPaymentScanRequests = NANO_LEGACY_COLD_STANDBY_SCAN_REQUESTS;
    if (config.nanoStandby) {
      need(rpc.configuration === rpcPeerSetId(peerUrls), "nano-peer-configuration-mismatch");
      const { inUse, requestsPerMinute, coldPaymentScanRequests: reportedCost } = rpc.standby ?? {};
      need(typeof inUse === "boolean" && requestsPerMinute === config.nanoStandby.requestsPerMinute
        && (reportedCost === undefined || reportedCost === NANO_COLD_STANDBY_SCAN_REQUESTS)
        && (!inUse || (rpc.readablePeers === 2 && !cooldowns.some(item => item.peer === peerUrls.length - 1))), "nano-standby-observation-invalid");
      if (reportedCost !== undefined) coldPaymentScanRequests = reportedCost;
      if (initial && inUse) standbyCheckpoint = checkpoint.confirmed;
    }
    const pause = selectFundingPause(value.pause, Math.min(now(), checkedAt));
    const expiresAt = Math.min(checkedAt + FUNDING_REPORT_MAX_AGE_MS, rpc.lastReadAt + FUNDING_REPORT_MAX_AGE_MS,
      rpc.fundingEvidenceExpiresAt ?? Infinity);
    // Bind an optional later observation to all inputs used by the rest of
    // this pass. This private data must never reach the public status file.
    const binding = structuredClone({ process: value.process, checkpoint, configuration: rpc.configuration,
      owned: rpc.ownedPrimaryInUse, standby: rpc.standby, cooldowns, minimum, limit, mediaRetentionMs: value.mediaRetentionMs,
      balance: value.balanceRaw, liabilities: value.liabilitiesRaw, reserved: value.reservedRaw,
      activeRuns: value.activeRuns, oldestStartedAt: value.oldestStartedAt });
    return { availableRaw, expiresAt, checkedAt, lastReadAt: rpc.lastReadAt, binding,
      checkpoint, coldPaymentScanRequests, trustOwnedPrimary: rpc.ownedPrimaryInUse !== undefined,
      fundingPause: pause?.recoveredAt != null ? pause : null };
  }
  let runtimeFunding = await check("runtime-funding", () => readRuntimeFunding(true));
  let fundingInvalidated = false;
  function freshFunding(at) {
    if (!runtimeFunding || fundingInvalidated) return false;
    if (at < runtimeFunding.expiresAt) return true;
    // A long pass can outlast more than one proof. At each expiry read the
    // local file once. A failed renewal invalidates the rest of this pass.
    // Never poll, spend a standby request or extend an old chain read.
    fundingInvalidated = true;
    const { process: writer, configuration } = runtimeFunding.binding;
    if (!Number.isSafeInteger(writer?.pid) || writer.pid < 1 || !Number.isSafeInteger(writer.uid) || writer.uid < 0
        || !/^[1-9]\d*$/.test(writer.startTicks) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(writer.bootId)
        || !configuration) return false;
    try {
      const next = readRuntimeFunding(false);
      if (next.checkedAt <= runtimeFunding.checkedAt || next.checkedAt > at
          || next.lastReadAt <= runtimeFunding.lastReadAt || next.lastReadAt > next.checkedAt
          || next.expiresAt <= at || !isDeepStrictEqual(runtimeFunding.binding, next.binding)) return false;
      runtimeFunding = next;
      fundingInvalidated = false;
      return true;
    } catch { return false; }
  }
  if (state && mediaRetentionMs !== undefined) await check("retained-paid-media", () => {
    need(Number.isFinite(mediaRetentionMs) && mediaRetentionMs >= 0, "paid-media-retention-invalid");
    const bases = [config.site, config.nanoSite].map(site => site.replace(/\/+$/, "") + "/out/");
    const quotes = [...state.nano.quotes.filter(quote => quote.status === "consumed" && quote.settled === true),
      ...Object.values(state.near.quotes).filter(quote => quote.status === "settled" && quote.outcome === "succeeded")];
    for (const name of retainedMediaNames(quotes, bases, now(), mediaRetentionMs)) {
      const stat = (deps.lstat || lstatSync)(join(config.outDir, name), { throwIfNoEntry: false });
      need(stat?.isFile() && stat.size > 0, "paid-media-file-unavailable");
    }
  }, []);
  await check("state-disk-space", async () => {
    const fs = (deps.statfs || statfsSync)(config.outDir);
    need(fs.bavail * fs.bsize >= 512 * 1024 * 1024 && fs.bavail / fs.blocks >= 0.05, "state-disk-low");
    need(fs.ffree > 1000, "state-inodes-low");
  });
  await check("state-writable", async () => {
    if (deps.probeStateWrite) return deps.probeStateWrite(config.outDir);
    let dir;
    try {
      dir = mkdtempSync(join(config.outDir, ".operational-check-"));
      const path = join(dir, "probe.json"), data = '{"probe":true}\n';
      writePrivateStateSync(path, data);
      need(readFileSync(path, "utf8") === data, "state-disk-readback-mismatch");
      syncPrivateStateParentSync(dir); // also verify the production state directory itself
    } catch (error) {
      if (error instanceof CheckError) throw error;
      throw new CheckError(error instanceof PrivateStateDurabilityError ? "state-disk-commit-uncertain" : "state-disk-write-failed");
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });
  for (const [name, maxAgeMs] of [["nanoodle-market-check", 20 * 60_000], ["nanoodle-near-check", 26 * 3_600_000], ["nanoodle-near-alert-retry", 10 * 60_000]]) {
    await check(`timer-${name}`, async () => {
      const unitState = deps.unitState || (unit => Object.fromEntries(execFileSync("/usr/bin/systemctl", ["show", "--timestamp=unix", unit,
        "--property=LastTriggerUSec", "--property=ActiveEnterTimestamp", "--property=ActiveState", "--property=UnitFileState", "--property=Result"],
      { encoding: "utf8", timeout: 5_000, env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" } }).trim().split("\n").map(line => { const p = line.indexOf("="); return [line.slice(0, p), line.slice(p + 1)]; })));
      const timer = unitState(name + ".timer"), service = unitState(name === "nanoodle-near-alert-retry" ? "nanoodle-near-alert@retry.service" : name + ".service");
      need(timer.ActiveState === "active" && ["enabled", "enabled-runtime"].includes(timer.UnitFileState), "check-timer-not-enabled");
      const stamp = timer.LastTriggerUSec && timer.LastTriggerUSec !== "n/a" ? timer.LastTriggerUSec : timer.ActiveEnterTimestamp;
      const utc = /^(?:[A-Za-z]{3} )?(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)? UTC$/.exec(stamp || "");
      const at = /^@\d+(?:\.\d+)?$/.test(stamp || "") ? Number(stamp.slice(1)) * 1000 : utc ? Date.parse(`${utc[1]}T${utc[2]}Z`) : NaN;
      need(Number.isFinite(at), "check-timer-time-unreadable");
      const age = now() - at;
      need(age <= maxAgeMs && age >= -30_000, "check-timer-missed");
      need(service.ActiveState !== "failed" && (!service.Result || service.Result === "success" || service.ActiveState === "activating"), "scheduled-check-failed");
    }, []);
  }
  // A separately deployed monitor can observe the previous wallet release
  // during rollout. Apply its runtime policy until the wallet opts in.
  const useOwnedPrimary = runtimeFunding?.trustOwnedPrimary === true;
  const nanoAnchor = runtimeFunding?.checkpoint.confirmed;
  const nanoAnchorHeight = nanoAnchor ? BigInt(nanoAnchor.blockCount) : null;
  const nanoNodes = (await Promise.all((nanoRpcConfig ? directUrls : []).map(async (url, index) => {
    let observation;
    await check(`nano-node-${index}`, async () => {
      need(!nanoCooldowns.some(item => item.peer === index), "nano-rpc-rate-limited");
      // Share a deadline across the whole peer proof, including its body.
      const deadline = AbortSignal.timeout(timeoutMs);
      const rpc = body => nanoRpc(url, body, deadline);
      checkNanoGenesis(await rpc({ action: "block_info", hash: NANO_GENESIS, json_block: "true" }));
      const info = await rpc({ action: "account_info", account: config.nanoAddress, representative: "true", include_confirmed: "true", receivable: "true" });
      const view = nanoAccountView(info, checkAddress);
      // Keep a valid account observation for detecting a conflicting view
      // even if this peer cannot prove the earlier block.
      observation = { info, peer: index, view, witnessed: false };
      if (nanoAnchor && view.confirmedHeight > nanoAnchorHeight) {
        const block = await rpc({ action: "block_info", hash: nanoAnchor.hash, json_block: "true" });
        need(matchesNanoConfirmedBlock(block, { account: config.nanoAddress, anchor: nanoAnchor, hashBlock }),
          "nano-confirmed-checkpoint-unverified");
      }
      observation.witnessed = !nanoAnchor || view.confirmedHeight > nanoAnchorHeight
        || (view.confirmedHeight === nanoAnchorHeight && view.confirmedFrontier === nanoAnchor.hash);
    }, []);
    return observation;
  }))).filter(Boolean);
  let nanoLedgerSync = null;
  if (config.nanoLedgerTelemetry) await check("nano-ledger-sync", async () => {
    need(nanoNodes.some(({ peer }) => peer === 0), "nano-ledger-primary-unavailable");
    const owned = config.nanoRpcUrls[0];
    const [{ counts, observedAt }, telemetry] = await Promise.all([
      nanoRpc(owned, { action: "block_count", include_cemented: "true" }).then(counts => ({ counts, observedAt: now() })),
      nanoRpc(owned, { action: "telemetry", raw: "true" }),
    ]);
    const local = nanoLedgerCounters(counts.count, counts.cemented);
    need(local, "nano-ledger-local-counters-invalid");
    const network = nanoPeerLedgerBaseline(telemetry.metrics, now());
    nanoLedgerSync = { observedAt, localBlocks: local.blocks.toString(), localConfirmed: local.confirmed.toString(),
      peerMedianConfirmed: network.median.toString(), peers: network.peers };
    need(network.median - local.blocks < NANO_LEDGER_LAG_BLOCKS, "nano-ledger-blocks-behind");
    need(network.median - local.confirmed < NANO_LEDGER_UNCONFIRMED_BLOCKS, "nano-ledger-confirmations-behind");
  }, []);
  const ownedView = useOwnedPrimary && nanoNodes.find(row => row.peer === 0 && row.witnessed
    && (row.view.height === row.view.confirmedHeight || (runtimeFunding?.checkpoint.head.hash === row.view.frontier
      && runtimeFunding.checkpoint.head.blockCount === row.view.height.toString())));
  const fallbackNodes = useOwnedPrimary ? nanoNodes.filter(row => row.peer !== 0) : nanoNodes;
  function fallbackFrontier() {
    const { current, lagging, latestConfirmed } = qualifyNanoAccountViews(fallbackNodes);
    const behind = current.filter(({ view }) => nanoAnchor && view.confirmedHeight < nanoAnchorHeight);
    for (const { peer } of [...lagging, ...behind]) {
      checks.push({ stage: `nano-node-${peer}-lag`, ok: false, code: "nano-rpc-peer-lagging", domains: [] });
    }
    const minimum = Math.min(2, config.nanoRpcUrls.length);
    const standbyMatches = standbyCheckpoint && latestConfirmed?.confirmedHeight === BigInt(standbyCheckpoint.blockCount)
      && latestConfirmed.confirmedFrontier === standbyCheckpoint.hash;
    if (current.length < minimum) {
      need(current.length === 1 && standbyCheckpoint, lagging.length ? "nano-rpc-lagging-peers" : "nano-read-quorum-unavailable");
      need(standbyMatches, "nano-standby-checkpoint-disagrees");
    }
    if (nanoAnchor) {
      need(latestConfirmed.confirmedHeight >= nanoAnchorHeight, "nano-confirmed-checkpoint-regressed");
      need(fallbackNodes.every(({ view }) => view.confirmedHeight !== nanoAnchorHeight || view.confirmedFrontier === nanoAnchor.hash),
        "nano-confirmed-checkpoint-disagrees");
    }
    const witnesses = current.filter(row => row.witnessed);
    const currentWitnesses = witnesses.filter(({ view }) => view.confirmedHeight === latestConfirmed.confirmedHeight);
    if (reservePeer !== null) {
      const primary = currentWitnesses.filter(row => row.peer !== reservePeer);
      need(primary.length, "nano-read-quorum-unavailable");
      if (primary.length < minimum && !standbyMatches) {
        need(currentWitnesses.some(row => row.peer === reservePeer && sameAccountView(primary[0].view, row.view)),
          "nano-reserve-view-unverified");
      }
    }
    const [newest] = currentWitnesses;
    const confirmedWitnesses = useOwnedPrimary ? currentWitnesses : witnesses;
    need(newest && confirmedWitnesses.length + Number(Boolean(standbyMatches)) >= minimum, "nano-confirmed-checkpoint-unverified");
    return { ...newest, peers: currentWitnesses.map(row => row.peer) };
  }
  const nano = await check("nano-frontier-agreement", () => ownedView
    ? { ...ownedView, peers: [0] } : fallbackFrontier());
  if (standbyCheckpoint) checks.push({ stage: "nano-standby", ok: false, code: "nano-standby-covering-quorum", domains: [] });
  const fallback = ownedView && await check("nano-fallback-frontier", fallbackFrontier, []);
  const paymentTargets = nano ? nano.peers.map(index => [index, nano]) : [];
  if (fallback) paymentTargets.push(...fallback.peers.map(index => [index, fallback]));
  const paymentViews = (await Promise.all(paymentTargets.map(async ([index, selected]) => {
    const account = config.nanoAddress, head = selected.view.confirmedFrontier;
    let view;
    const paymentReads = await check(`nano-payment-read-peer-${index}`, async () => {
      const url = directUrls[index];
      const deadline = AbortSignal.timeout(timeoutMs);
      const rpc = body => nanoRpc(url, body, deadline);
      const receivableRequest = { action: "receivable", account, count: String(NANO_RECEIVABLE_COUNT), threshold: "1",
        source: "true", include_only_confirmed: "true" };
      const pending = await rpc(receivableRequest);
      const info = await rpc({ action: "account_info", account, representative: "true", include_confirmed: "true", receivable: "true" });
      view = nanoAccountView(info, checkAddress);
      need(view.confirmedHeight >= selected.view.confirmedHeight
        && (view.confirmedHeight !== selected.view.confirmedHeight || view.confirmedFrontier === head), "nano-payment-read-anchor-moved");
      if (useOwnedPrimary && view.confirmedHeight > selected.view.confirmedHeight) {
        const anchor = { hash: head, blockCount: selected.view.confirmedHeight.toString() };
        const block = await rpc({ action: "block_info", hash: head, json_block: "true" });
        need(matchesNanoConfirmedBlock(block, { account, anchor, hashBlock }), "nano-confirmed-checkpoint-unverified");
      }
      checkedReceivable(pending, receivableRequest, view, checkAddress);
      const historyRequest = { action: "account_history", account, head: view.confirmedFrontier, count: String(NANO_HISTORY_PAGE), raw: "true" };
      await completeAnchoredNanoHistory(await rpc(historyRequest), historyRequest, { rpc, checkAddress, hashBlock, height: view.confirmedHeight });
      return true;
    }, []);
    // A valid but newer account view still matters when its payment window
    // failed validation. Two older windows cannot then prove current reads.
    return view && { view, peer: index, paymentReads: paymentReads === true };
  }))).filter(Boolean);
  const ownedPayment = useOwnedPrimary && await check("nano-owned-payment-read", () => {
    const row = paymentViews.find(row => row.peer === 0 && row.paymentReads);
    need(row, "nano-owned-payment-read-unavailable");
    return row;
  }, []);
  const fallbackPaymentViews = useOwnedPrimary ? paymentViews.filter(row => row.peer !== 0) : paymentViews;
  const activePaymentPeers = await check("nano-payment-read-quorum", () => {
    need(nano, "nano-payment-read-anchor-unavailable");
    if (ownedPayment) return [ownedPayment];
    const ready = currentNanoPaymentPeers(fallbackPaymentViews, reservePeer);
    const standbyMatches = ready.length === 1 && standbyCheckpoint?.hash === ready[0].view.confirmedFrontier
      && standbyCheckpoint.blockCount === ready[0].view.confirmedHeight.toString();
    need(ready.length >= Math.min(2, config.nanoRpcUrls.length),
      standbyMatches ? "nano-payment-read-standby-unverified" : "nano-payment-read-quorum-unavailable");
    return ready;
  }, ["nano"]);
  const fallbackPaymentReads = directUrls.length >= 3 && await check("nano-fallback-payment-reads", () => {
    need(nano, "nano-fallback-payment-read-anchor-unavailable");
    // A fallback pair must cover the newest observed confirmed head, even
    // when only the first peer reported it or its own history read failed.
    const ready = useOwnedPrimary ? currentNanoPaymentPeers(fallbackPaymentViews, reservePeer) : activePaymentPeers;
    need(ready?.filter(row => row.peer !== 0).length >= 2, "nano-fallback-payment-read-quorum-unavailable");
    return true;
  }, []);
  if (config.nanoStandby && !fallbackPaymentReads) await check("nano-standby-cold-scan-budget", () => {
    const needed = runtimeFunding?.coldPaymentScanRequests ?? NANO_LEGACY_COLD_STANDBY_SCAN_REQUESTS;
    need(config.nanoStandby.requestsPerMinute >= needed, "nano-standby-cold-scan-budget-insufficient");
  }, []);
  if (state) await check("nano-payment-scan-progress", async () => {
    const at = now(), ledger = readNanoLedger();
    const { history, waiting } = nanoWatchDemand(ledger, at);
    if (!waiting.length) return;
    if (ledger.historyScan !== undefined) {
      const advancedAt = history.backfill?.advancedAt;
      need((history.coveredAt === null || history.coveredAt <= at + 30_000)
        && (advancedAt === undefined || advancedAt <= at + 30_000), "nano-payment-coverage-invalid");
      if (history.coveredAt !== null && at - history.coveredAt <= NANO_SCAN_GRACE_MS) return;
      if (advancedAt === undefined) throw new CheckError("nano-payment-coverage-stale");
      throw new CheckError(at - advancedAt > NANO_SCAN_GRACE_MS ? "nano-history-backfill-stalled" : "nano-history-backfill-in-progress");
    }
    need(nano, "nano-payment-observation-unavailable");
    const observed = await check("nano-legacy-payment-observation", async () => {
      const matchesSend = (block, hash) => hashBlock(block).toUpperCase() === hash
        && deriveAddress(block.link, { useNanoPrefix: true }) === config.nanoAddress;
      let failure;
      for (const index of nano.peers) {
        try {
          return await findUnrecordedNanoPayments({ rpc: body => nanoRpc(directUrls[index], body), matchesSend, checkAddress,
            account: config.nanoAddress, head: nano.view.confirmedFrontier, height: nano.view.confirmedHeight, ledger, waiting, now: at });
        } catch (error) {
          if (error.code === "NANO_PAYMENT_OBSERVATION_LIMIT") throw error;
          failure = error;
        }
      }
      throw failure;
    }, []);
    if (!observed?.length) return;
    // A normal scan may have recorded the payment while the probe was reading.
    const latest = readNanoLedger();
    const unpaid = new Set(nanoWatchDemand(latest, now()).waiting.map(q => q.id));
    const recorded = new Set(latest.quotes.filter(q => typeof q.payHash === "string").map(q => q.payHash.toUpperCase()));
    need(!observed.some(({ id, hash, receipt }) => unpaid.has(id) && !recorded.has(hash) && !recorded.has(receipt)),
      "nano-confirmed-payment-unrecorded");
  }, ["nano"]);
  const nearNodes = (await Promise.all(config.nearRpcUrls.map((url, index) => check(`near-node-${index}`, async () => {
    // Keep peers independent for comparison and honor a refusal throughout
    // this check, even if a later stage tries the same peer.
    // A peer taking five seconds per request can appear freshest after
    // ten seconds, then delay every subsequent read past the wallet proof.
    // Share the initial deadline across both requests and any retries.
    const limit = Math.min(timeoutMs, NEAR_PROBE_TIMEOUT_MS);
    let deadline = AbortSignal.timeout(limit);
    const rpc = createNearRpcPool({ urls: [url], now, timeoutMs: limit,
      fetch: (input, init) => request(input, deadline
        ? { ...init, signal: AbortSignal.any([deadline, init.signal]) } : init) });
    const status = await rpc.status();
    need(status.chain_id === config.network, "near-wrong-network");
    need(status.sync_info?.syncing === false, "near-node-syncing");
    const block = await rpc.block({ finality: "final" });
    need(!deadline.aborted, "RPC_TIMEOUT");
    deadline = null;
    try { assertFreshBlock(block, { now: now() }); }
    catch (error) { throw new CheckError(error.code === "RPC_STALE" ? "near-finalized-head-stale" : "near-block-invalid"); }
    return { index, rpc, block, identity: nearBlockIdentity(block) };
  }, [])))).filter(Boolean);
  const near = await check("near-rpc-ready", async () => {
    need(nearNodes.length >= 1, "near-no-fresh-node");
    const highest = nearNodes.reduce((a, b) => a.identity.height >= b.identity.height ? a : b);
    const top = highest.identity;
    need(nearNodes.every(({ identity }) => top.height - identity.height <= 60), "near-finalized-nodes-disagree");
    const canonical = new Map([[top.height, top.hash]]);
    const heights = [...new Set(nearNodes.map(({ identity }) => identity.height))].filter(height => height !== top.height);
    await Promise.all(heights.map(async height => {
      try {
        const overlap = nearBlockIdentity(await highest.rpc.block({ blockId: height }));
        if (overlap.height === height) canonical.set(height, overlap.hash);
      } catch { /* Compare every available proof before reporting a missing one. */ }
    }));
    need(new Set(canonical.values()).size === canonical.size
      && nearNodes.every(({ identity }) => !canonical.has(identity.height) || canonical.get(identity.height) === identity.hash),
    "near-finalized-nodes-disagree");
    need(canonical.size === heights.length + 1, "near-finalized-overlap-unverified");
    return highest;
  }, ["near", "usdc"]);
  async function readNearHealth() {
    const health = await http(config.site + "/near/health", { cache: "no-store" });
    need(health.active && health.merchant === config.merchant && health.network === config.network, "near-listener-not-active");
    return health;
  }
  function checkedWatcher(health) {
    const age = now() - Date.parse(health.watcher?.lastScanAt);
    need(health.watcher?.listening && Number.isFinite(age) && age < 120_000 && age >= -30_000, "near-watcher-stale");
    need(Number.isSafeInteger(health.watcher.height) && health.watcher.height >= 0
      && typeof health.watcher.backfilling === "boolean", "near-watcher-observation-invalid");
    if (near) {
      const lag = Number(near.block.header.height) - health.watcher.height;
      need(lag <= 120, "near-watcher-behind");
      need(lag >= -120, "near-watcher-ahead");
    }
    return health.watcher;
  }
  let refundHealth = null;
  let watcherHealth = await check("near-payment-watcher", async () => {
    const health = await readNearHealth();
    refundHealth = { funding: health.funding, observedAt: now() };
    return checkedWatcher(health);
  }, ["near", "usdc"]);
  if (config.nearDiscoveryReport) {
    const sample = await check("near-canary-discovery-proof", () => {
      let report;
      try { report = read(config.nearDiscoveryReport); }
      catch { throw new CheckError("near-discovery-canary-proof-unavailable"); }
      const age = now() - Date.parse(report?.checkedAt);
      const payer = config.canaryPayer?.accountId;
      need(payer && payer !== config.merchant && report?.v === 1 && Number.isFinite(age) && age >= -30_000,
        "near-discovery-canary-proof-invalid");
      need(age <= NEAR_DISCOVERY_MAX_PROOF_AGE_MS, "near-discovery-canary-proof-stale");
      try { base58Decode(report.paymentTx, 32); }
      catch { throw new CheckError("near-discovery-canary-proof-invalid"); }
      return { paymentTx: report.paymentTx, payer, outputSha256: report.outputSha256 };
    }, []);
    if (sample) await check("near-payment-discovery", async () => {
      need(near, "near-discovery-finalized-anchor-unavailable");
      const { paymentTx, payer } = sample;
      const accounts = [config.merchant, USDC_CONTRACTS[config.network]];
      const witnessed = await Promise.all(nearNodes.map(({ index, rpc, identity }) => check(`near-discovery-peer-${index}`, async () => {
        const tx = await readDiscoveryStep("transaction", () => rpc.txStatus({ txHash: paymentTx, senderId: payer, waitUntil: "NONE" }));
        const receipt = Array.isArray(tx.receipts_outcome)
          && tx.receipts_outcome.find(row => row.outcome?.executor_id === config.merchant);
        need(tx.final_execution_status === "FINAL" && Object.hasOwn(tx.status ?? {}, "SuccessValue")
          && tx.transaction?.hash === paymentTx && tx.transaction.signer_id === payer && tx.transaction.receiver_id === config.merchant
          && typeof receipt?.id === "string" && typeof receipt.block_hash === "string"
          && Object.hasOwn(receipt.outcome.status ?? {}, "SuccessValue"), "near-discovery-canary-transaction-unverified");
        const block = nearBlockIdentity(await readDiscoveryStep("block", () => rpc.block({ blockId: receipt.block_hash })));
        need(block.hash === receipt.block_hash && block.height <= identity.height, "near-discovery-canary-block-mismatch");
        const ids = await readDiscoveryStep("account-changes", () => readNearPaymentReceipts(rpc, block.hash, accounts));
        need(ids.has(receipt.id), "near-discovery-canary-receipt-missing");
        const resolved = await readDiscoveryStep("receipt-lookup", () => readNearReceiptTransaction(rpc, receipt.id, block.height));
        need(resolved.transaction_hash === paymentTx && resolved.sender_account_id === payer, "near-discovery-canary-receipt-mismatch");
        return true;
      }, [])));
      need(witnessed.some(Boolean), "near-payment-discovery-unverified");
    }, []);
    const checkout = sample && state && await check("near-settled-checkout-proof", () => {
      const { payer, paymentTx } = sample;
      const { quotes, consumedTx, refunds } = readNearLedger();
      const id = consumedTx?.[paymentTx];
      need(typeof id === "string" && /^nq_[A-Za-z0-9_-]{12}$/.test(id), "near-checkout-canary-record-missing");
      const quote = quotes[id];
      const refund = quote ? refunds[quote.refundId] : Object.values(refunds).find(row => row?.paymentId === id);
      need(refund?.status === "sent" && refund.reason === "change" && refund.paymentId === id && refund.to === payer
        && typeof refund.txHash === "string" && refund.txHash, "near-checkout-canary-refund-unverified");
      // The replay index and refund survive quote pruning. A reused daily
      // proof can be newer than the checkout it originally verified.
      const finishedAt = quote?.finishedAt ?? refund.sentAt;
      need(Number.isSafeInteger(finishedAt) && finishedAt > 0 && finishedAt <= now() + 30_000,
        "near-checkout-canary-record-invalid");
      if (now() - finishedAt >= SETTLED_NEAR_QUOTE_RETENTION_MS) return null;
      need(quote?.id === id && quote.payTx === paymentTx && quote.payer === payer && quote.status === "settled"
        && quote.outcome === "succeeded" && quote.settlement, "near-checkout-canary-record-invalid");
      return { id, quote, refund };
    }, []);
    if (checkout) {
      const { payer, paymentTx } = sample;
      const { id, quote, refund } = checkout;
      const amounts = [quote.paidYocto, quote.settlement.chargedYocto, refund.amountYocto];
      const balanced = amounts.every(value => typeof value === "string" && /^\d{1,39}$/.test(value))
        && BigInt(refund.amountYocto) > 0n && BigInt(quote.paidYocto) === BigInt(quote.settlement.chargedYocto) + BigInt(refund.amountYocto)
        && quote.settlement.refundYocto === refund.amountYocto;
      const matchesLedger = receipt => balanced && receipt?.paymentId === id && receipt.rail === "near" && receipt.network === config.network
        && receipt.outcome === "succeeded" && receipt.deposit?.txHash === paymentTx && receipt.deposit.yocto === quote.paidYocto
        && receipt.charged?.yocto === quote.settlement.chargedYocto && receipt.refund?.yocto === refund.amountYocto
        && receipt.refund.to === payer && receipt.refund.status === "sent" && receipt.refund.txHash === refund.txHash;
      const settledView = value => value?.paymentId === id && value.status === "settled" && value.done === true;
      const finishedGraph = workflow => workflow?.v === 1 && workflow.status === "succeeded" && Array.isArray(workflow.links)
        && Array.isArray(workflow.nodes) && workflow.nodes.length > 0 && workflow.nodes.every(node => node?.status === "done");
      const uncached = { cache: "no-store" };
      const page = check("near-settled-payment-page", async () => {
        const response = await request(`${config.site}/pay/${id}`, uncached);
        need(response.status === 200 && /^text\/html\b/.test(response.headers.get("content-type") || ""),
          "near-settled-payment-page-invalid");
        const html = await response.text();
        need(html.includes('id="near-payment"') && html.includes('id="pay-result"'), "near-settled-payment-page-invalid");
      }, []);
      const status = http(`${config.site}/near/status/${id}`, uncached);
      const statusReceipt = check("near-settled-checkout", async () => {
        const view = await status;
        need(settledView(view) && matchesLedger(view.receipt), "near-settled-payment-receipt-invalid");
        return view.receipt;
      }, []);
      const statusGraph = check("near-settled-payment-workflow", async () => {
        const view = await status;
        need(settledView(view) && finishedGraph(view.workflow), "near-settled-payment-workflow-missing");
        return view.workflow;
      }, []);
      await Promise.all([page, statusReceipt, statusGraph,
        check("near-settled-payment-stream", async () => {
          const response = await request(`${config.site}/near/watch/${id}?run=1`, { ...uncached, headers: { accept: "text/event-stream" } });
          const code = "near-settled-payment-stream-invalid";
          const frame = await checkoutStreamFrame(response, code);
          need(settledView(frame) && matchesLedger(frame.receipt) && finishedGraph(frame.workflow), code);
          const [receipt, workflow] = await Promise.all([statusReceipt, statusGraph]);
          need((!receipt || isDeepStrictEqual(frame.receipt, receipt)) && (!workflow || isDeepStrictEqual(frame.workflow, workflow)), code);
        }, []),
        check("near-settled-payment-result", async () => {
          const response = await request(`${config.site}/near/result/${id}`, uncached);
          const code = "near-settled-payment-result-invalid";
          need(response.status === 200, code);
          const result = await response.json(), receipt = result?.structuredContent?.receipt;
          const statusCopy = await statusReceipt;
          need(!result?.isError && matchesLedger(receipt) && (!statusCopy || isDeepStrictEqual(receipt, statusCopy)), code);
          const text = Array.isArray(result.content) && result.content.find(part => part?.type === "text")?.text;
          const output = canonicalCanaryOutput(text);
          // An eviction notice can accompany a valid receipt after restart.
          need(isCanarySample(output) || /^(?:NANOODLE_OK:)?[a-f0-9]{16}$/.test(output), "near-settled-payment-output-unavailable");
          const { outputSha256 } = sample;
          if (outputSha256 !== undefined) {
            need(typeof outputSha256 === "string" && /^[a-f0-9]{64}$/.test(outputSha256), "near-settled-payment-output-proof-invalid");
            need(createHash("sha256").update(output).digest("hex") === outputSha256, "near-settled-payment-output-mismatch");
          }
        }, []),
      ]);
    }
  }
  // Real checkout IDs use 12 characters after their prefix. These GETs
  // exercise public routing and stream termination without accessing a quote.
  const missingNearQuote = "nq_operational_probe_unissued";
  const unknownTerminal = value => value?.status === "unknown" && value.done === true
    && typeof value.next === "string" && value.next.trim().length > 0;
  const checkCheckout = ({ rail, site, prefix, id, statusCode, watchQuery = "", domains }) => Promise.all([
    check(`${rail}-payment-page`, async () => {
      const response = await request(`${site}/pay/${id}`);
      need(response.status === 404 && /^text\/html\b/.test(response.headers.get("content-type") || "")
        && /Unknown or expired payment/.test(await response.text()), `${rail}-payment-page-response-invalid`);
    }, domains),
    check(`${rail}-payment-status-route`, async () => {
      const response = await request(`${site}${prefix}/status/${id}?wait=1`);
      need(response.status === statusCode && /^application\/json\b/.test(response.headers.get("content-type") || "")
        && unknownTerminal(await response.json()), `${rail}-payment-status-response-invalid`);
    }, domains),
    check(`${rail}-payment-event-stream`, async () => {
      const response = await request(`${site}${prefix}/watch/${id}${watchQuery}`, { headers: { accept: "text/event-stream" } });
      need(unknownTerminal(await checkoutStreamFrame(response, `${rail}-payment-stream-response-invalid`)),
        `${rail}-payment-stream-response-invalid`);
    }, domains),
  ]);
  await Promise.all([
    checkCheckout({ rail: "near", site: config.site, prefix: "/near", id: missingNearQuote, statusCode: 404,
      watchQuery: "?run=1", domains: ["near", "usdc"] }),
    checkCheckout({ rail: "nano", site: config.nanoSite, prefix: "/x402", id: "pay_operational_probe_unissued",
      statusCode: 200, domains: ["nano"] }),
    check("near-payment-result-route", async () => {
      const response = await request(`${config.site}/near/result/${missingNearQuote}`);
      need(response.status === 404 && (await response.json())?.error === "Unknown or expired payment", "near-payment-result-response-invalid");
    }, ["near", "usdc"]),
  ]);
  function checkedRefundFunding(funding, observedAt) {
    need(funding?.enforced === true, "near-refund-funding-not-enforced");
    const age = observedAt - funding.checkedAt;
    need(Number.isSafeInteger(funding.checkedAt) && age <= 60_000 && age >= -30_000, "near-refund-funding-stale");
    need(funding.ok === true, REFUND_FUNDING_CODES.get(funding.code) || "near-refund-funding-unhealthy");
    return funding;
  }
  const fundingHealth = refundHealth && await check("near-refund-funding", async () => {
    // Receipt history and checkout probes may have used up a healthy
    // sample's remaining lifetime. Never retry a failure seen on arrival.
    const first = checkedRefundFunding(refundHealth.funding, refundHealth.observedAt);
    const at = now();
    if (at - first.checkedAt <= 60_000) return checkedRefundFunding(first, at);
    need(first.canQuoteNear === true && first.canQuoteUsdc === true, "near-refund-funding-stale");
    const next = await readNearHealth();
    const watcher = checkedWatcher(next);
    need(!watcherHealth || watcher.height >= watcherHealth.height, "near-watcher-behind");
    watcherHealth = watcher;
    return checkedRefundFunding(next.funding, now());
  }, ["near", "usdc"]);
  if (fundingHealth) for (const [asset, key] of [["near", "canQuoteNear"], ["usdc", "canQuoteUsdc"]]) {
    await check(`${asset}-refund-admission`, async () => {
      const code = asset === "usdc" && fundingHealth.usdcCode === "USDC_FUNDING_UNAVAILABLE"
        ? "usdc-refund-funding-unavailable" : "near-refund-capacity-exhausted";
      need(fundingHealth[key] === true, code);
    }, [asset]);
  }
  const rateView = await check("exchange-rates", async () => {
    const result = await http(config.site + "/rates");
    need(typeof result?.quoting === "boolean", "exchange-rate-not-usable");
    return result;
  });
  function verifyRateTime(stage, observedAt, usingLastKnown, staleCode) {
    const age = now() - Date.parse(observedAt);
    need(age >= -30_000 && (age < LIVE_RATE_MAX_AGE_MS || usingLastKnown === true), staleCode);
    if (age >= LIVE_RATE_MAX_AGE_MS) checks.push({ stage, ok: false, code: "exchange-rate-last-known", domains: [] });
  }
  function verifyRate(name) {
    const source = rateView.sources?.[name];
    need(source?.usable === true && parseUsdNano(rateView[name]) > 0n, "exchange-rate-not-usable");
    if (source.live) {
      verifyRateTime(`last-known-rate-${name}`, source.at, source.usingLastKnown, "exchange-rate-stale");
    } else checks.push({ stage: `static-rate-${name}`, ok: false, code: "static-rate-needs-operator-review", domains: [] });
  }
  const rates = rateView && await check("exchange-rate-xno", () => {
    verifyRate("xnoUsd");
    return rateView;
  });
  await check("nano-checkout-rate", async () => {
    const checkout = await http(config.nanoSite + "/rates/nano");
    need(checkout.usable === true && parseUsdNano(checkout.xnoUsd) > 0n, "nano-checkout-rate-unavailable");
    if (checkout.source !== "static") {
      verifyRateTime("last-known-rate-nano-checkout", checkout.observedAt, checkout.usingLastKnown, "nano-checkout-rate-stale");
    }
  }, ["nano"]);
  if (rateView) await check("exchange-rate-near", () => {
    verifyRate("nearUsd");
    // The aggregate quoting flag can also be down because XNO is unavailable.
    if (rates || rateView.xnoRequired === false) need(rateView.quoting, "exchange-rate-not-usable");
  }, ["near"]);
  if (state && nano && rates) await check("nano-liquidity", async () => {
    const liabilities = marketUsesWallet ? state.liabilities : { ...state.liabilities, marketUsdNano: 0n };
    const result = nanoLiquidityCheck({ liabilities, nanoBalanceRaw: nano.info.confirmed_balance,
      xnoUsd: rates.xnoUsd, providerReserveUsd });
    need(result.ok, result.code);
  });
  if (runtimeFunding && rates) await check("nano-unreserved-liquidity", () => {
    // The runtime already accounts for live reservations and liabilities. The
    // on-disk accounting above remains independent so neither counts them twice.
    need(freshFunding(now()), "nano-read-guard-stale");
    const minimumUsd = parseUsdNano(providerReserveUsd), rateUsd = parseUsdNano(rates.xnoUsd);
    need(runtimeFunding.availableRaw * rateUsd >= minimumUsd * RAW_PER_XNO, "nano-pool-insufficient-after-reservations");
  }, []);
  const hasCapitalEvidence = () => state && nano && (rates || !providerUsesWallet) && freshFunding(now());
  function hasCapital(requiredRaw, market = null) {
    if (runtimeFunding.availableRaw < requiredRaw + (market?.waitingRaw ?? 0n)) return false;
    const liabilities = { ...state.liabilities, nanoRaw: state.liabilities.nanoRaw + requiredRaw,
      marketUsdNano: marketUsesWallet ? state.liabilities.marketUsdNano : 0n };
    // With an API key, the confirmed pool still covers creator and refund debts.
    // The provider's Market and checkout model budgets are paid by the key.
    if (!providerUsesWallet) return BigInt(nano.info.confirmed_balance) >= liabilities.nanoRaw;
    // The durable check already reserves Market work. Use the newer gross
    // estimate to correct that reserve upward, without adding it again.
    return nanoLiquidityCheck({ liabilities,
      nanoBalanceRaw: nano.info.confirmed_balance, xnoUsd: rates.xnoUsd, providerReserveUsd: "0", marketFundingRaw: market?.totalRaw }).ok;
  }
  let queuedNearRaw = null, queuedNanoRaw = providerUsesWallet ? null : 0n, marketFunding = null;
  if (state) await check("near-paid-run-funding", () => {
    // The runtime sample came first. Re-read the ledger so a quote that has
    // since acquired a live reservation is not counted again as unstarted.
    try { queuedNearRaw = paidNearRunFundingRaw(readNearLedger().quotes, { providerUsesWallet }); }
    catch { throw new CheckError("near-paid-run-funding-unverified"); }
    const requiredRaw = queuedNearRaw;
    if (requiredRaw === 0n) return;
    need(hasCapitalEvidence(), "near-paid-run-funding-unverified");
    need(hasCapital(requiredRaw), "near-paid-run-funding-insufficient");
  }, []);
  if (state && providerUsesWallet) await check("nano-paid-run-funding", () => {
    try { queuedNanoRaw = paidNanoRunFundingRaw(readNanoLedger().quotes); }
    catch { throw new CheckError("nano-paid-run-funding-unverified"); }
    if (queuedNanoRaw === 0n) return;
    need(hasCapitalEvidence() && queuedNearRaw !== null, "nano-paid-run-funding-unverified");
    need(hasCapital(queuedNanoRaw + queuedNearRaw), "nano-paid-run-funding-insufficient");
  }, []);
  if (state && marketUsesWallet) await check("market-paid-run-funding", () => {
    try { marketFunding = marketRunFunding(readMarketLedgers(), rates?.xnoUsd); }
    catch { throw new CheckError("market-paid-run-funding-unverified"); }
    if (marketFunding.waitingRaw === 0n) return;
    need(hasCapitalEvidence() && queuedNearRaw !== null && queuedNanoRaw !== null, "market-paid-run-funding-unverified");
    need(hasCapital(queuedNanoRaw + queuedNearRaw, marketFunding), "market-paid-run-funding-insufficient");
  }, []);
  async function checkRunCapital(stage, requiredForRun) {
    await check(stage, () => {
      need(hasCapitalEvidence() && queuedNearRaw !== null && queuedNanoRaw !== null && (!marketUsesWallet || marketFunding),
        "workflow-nano-capital-unverified");
      // A prospective run must fit alongside already paid work that has yet
      // to reserve Nano. Compare the runtime and durable balances separately.
      need(hasCapital(requiredForRun() + queuedNearRaw + queuedNanoRaw, marketFunding), "workflow-nano-capital-insufficient");
    }, []);
  }
  function checkNearPreviewCapital(stage, graph, content, { base, rate, step }) {
    const author = authorAddress(graph.x402);
    if (!providerUsesWallet && !author) return;
    return checkRunCapital(stage, () => {
      const xnoUsd = content.near?.rate?.xnoUsd ?? rates?.xnoUsd;
      need(xnoUsd, "workflow-nano-capital-unverified");
      const { maxRaw, overheadRaw } = nearRunFundingBudget({
        id: "operational-preview", depositUsd: content.pricing.deposit.usd, author,
        // This preview includes the maximum unique payment dust.
        paidYocto: (base + BigInt(QUOTE_DUST_SLOTS) * step).toString(),
        rate: { usdNano: rate.usdNano.toString(), yocto: rate.yocto.toString(), xnoUsd },
      }, { providerUsesWallet });
      return overheadRaw + maxRaw;
    });
  }
  function checkUsdRunCapital(stage, budgetUsd, creator) {
    if (!providerUsesWallet) return;
    return checkRunCapital(stage, () => {
      const { maxRaw, overheadRaw } = runFundingBudget({ id: "operational-preview", budgetUsd,
        pair: { usdNano: parseUsdNano(rates.xnoUsd), raw: RAW_PER_XNO }, creator });
      return maxRaw + overheadRaw;
    });
  }
  const nearTools = await check("mcp-discovery", async () => {
    await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "nanoodle-operational-check", version: "1" } });
    const result = await mcp("tools/list", {});
    need(["price_noodle", "run_noodle", "noodle_guide"].every(name => result.tools?.some(t => t.name === name)), "mcp-tools-missing");
    return result.tools;
  });
  const nanoTools = await check("nano-mcp-discovery", async () => {
    const target = config.nanoSite;
    need(typeof target === "string" && target.length > 0, "nano-site-not-configured");
    await mcp("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "nanoodle-operational-check", version: "1" } }, target);
    const result = await mcp("tools/list", {}, target);
    need((config.nanoExpectedTools || ["sing"]).every(name => result.tools?.some(t => t.name === name)), "mcp-tools-missing");
    return result.tools;
  }, ["nano"]);
  await Promise.all([
    nearTools && checkSavedWorkflows(config.site, nearTools, ["near", "usdc"], heldNearAmounts),
    nanoTools && checkSavedWorkflows(config.nanoSite, nanoTools, ["nano"]),
  ]);
  const { graph, inputs } = checkGraph("readonly-operational-probe", true);
  const customCharge = await check("custom-workflow-pricing", () => freshCharge({ graph, inputs }), ["near", "usdc"]);
  if (customCharge !== null) for (const asset of ["near", "usdc"]) {
    await check(`custom-workflow-pricing-${asset}`, async () => {
      const result = await mcp("tools/call", { name: "price_noodle", arguments: { graph, inputs, _pay_with: asset } });
      const content = savedPricingContent(result);
      need(parseUsdNano(content.pricing.deposit.usd) >= customCharge, "custom-workflow-deposit-too-low");
      const denomination = previewDeposit(content, asset, config.network);
      await checkNearPreviewCapital(`workflow-nano-capital-${asset}-custom`, graph, content, denomination);
    }, [asset]);
  }
  if (near) {
    if (config.canaryPayer) await check("near-canary-payer-funding", async () => {
      const { accountId, publicKey, maxNear } = config.canaryPayer;
      need(accountId !== config.merchant && publicKey, "near-canary-payer-proof-unconfigured");
      const amountYocto = parseNearToYocto(maxNear);
      need(amountYocto > 0n, "near-canary-payer-proof-unconfigured");
      const funding = await readNearTransferFunding({ rpc: near.rpc, network: config.network, accountId, publicKey, amountYocto, now });
      need(funding.sufficient, "near-canary-payer-insufficient");
    }, []);
    // Retry only the individual read that lost its transport. A returned
    // permission, token metadata or registration is always authoritative.
    // Replacements must have passed the network/overlap tests above and must
    // answer at the chosen finalized block, even if their own head was lower.
    async function merchantQuery(method, params) {
      need(method === "query" && params.finality === "final", "probe-action-forbidden");
      const { finality, ...query } = params;
      const stage = params.request_type === "view_access_key" ? "access-key"
        : params.method_name === "ft_metadata" ? "token-metadata" : "token-registration";
      let last;
      for (const peer of [near, ...nearNodes.filter(node => node !== near)]) {
        try {
          if (peer === near) return await peer.rpc.call(method, params);
          assertFreshBlock(near.block, { now: now() });
          const result = await peer.rpc.call(method, { ...query, block_id: near.identity.hash });
          assertFreshBlock(near.block, { now: now() });
          need(result.block_hash === near.identity.hash && result.block_height === near.identity.height,
            "near-merchant-checkpoint-disagrees");
          return result;
        } catch (error) {
          const status = error?.data?.status;
          if (error?.code !== "RPC_TIMEOUT" && !(error?.code === "RPC_HTTP"
            && (status == null || status === 408 || status === 429 || status >= 500))) throw error;
          last = error;
          checks.push({ stage: `near-${stage}-peer-${peer.index}`, ok: false, code: safeCode(error), domains: [] });
        }
      }
      throw last;
    }
    await check("near-refund-authority", async () => {
      const key = await merchantQuery("query", { request_type: "view_access_key", finality: "final",
        account_id: config.merchant, public_key: config.nearPublicKey });
      need(key.permission === "FullAccess", "near-refund-key-not-authorized");
    }, ["near", "usdc"]);
    const tokenContract = USDC_CONTRACTS[config.network];
    await check("usdc-receive-registration", () => checkUsdcMerchant({ rpc: { call: merchantQuery },
      network: config.network, merchantId: config.merchant }), ["usdc"]);
    const readFunding = (node, finalizedBlock) => readNearFunding({
      rpc: node.rpc, network: config.network, accountId: config.merchant, publicKey: config.nearPublicKey,
      tokenContract, optionalTokenBalance: true, finalizedBlock, now,
    });
    let floor = 0;
    const qualify = (proof) => {
      // A refund can finalize while the account and fee RPCs are in flight.
      const ledger = readNearLedger();
      floor = Math.max(floor, nearRefundFinalHeight(ledger.meta?.refundFinalHeight));
      need(proof.frame.blockHeight >= floor, "near-refund-balance-before-checkpoint");
      assertFreshBlock(proof.finalizedBlock, { now: now() });
      return nearRefundClaims(ledger, { now: now() });
    };
    const fundingProof = await check("near-fee-and-balance-reads", async () => {
      floor = nearRefundFinalHeight((state?.near ?? readNearLedger()).meta?.refundFinalHeight);
      let last, nativeProof;
      for (const node of [near, ...nearNodes.filter(n => n !== near)]) {
        try {
          const finalizedBlock = await node.rpc.block({ finality: "final" });
          const frame = await readFunding(node, finalizedBlock);
          const proof = { frame, node, finalizedBlock };
          qualify(proof);
          if (!tokenContract || frame.usdcAtomic != null && frame.usdcRegistered) return proof;
          if (!nativeProof || frame.blockHeight > nativeProof.frame.blockHeight) nativeProof = proof;
        } catch (e) { last = e; }
      }
      if (nativeProof) {
        qualify(nativeProof);
        return nativeProof;
      }
      throw last;
    }, ["near", "usdc"]);
    if (fundingProof) await check("refund-liquidity-accounting", async () => {
      const { frame, node, finalizedBlock } = fundingProof;
      const peerFrames = await Promise.all(nearNodes.filter(peer => peer !== node).map(async peer => {
        // A lagging peer can still corroborate the earlier finalized overlap.
        // Keep the newer frame for deciding how much can be refunded now.
        const overlap = peer.identity.height < node.identity.height ? peer.block : node.block;
        const reference = peer.identity.height < frame.blockHeight ? overlap : finalizedBlock;
        const [source, corroborator] = await Promise.all([
          reference.header.hash === finalizedBlock.header.hash ? frame : readFunding(node, reference).catch(() => null),
          readFunding(peer, reference).catch(() => null),
        ]);
        return { peer, source, corroborator };
      }));
      const claims = qualify(fundingProof);
      for (const { peer, source, corroborator } of peerFrames) {
        const nativeStage = `near-funding-peer-${peer.index}`;
        if (!source || !corroborator) {
          checks.push({ stage: nativeStage, ok: false, code: "near-funding-peer-proof-unavailable", domains: [] });
          continue;
        }
        await check(nativeStage, () => {
          need(source.balanceYocto === corroborator.balanceYocto && source.storageUsage === corroborator.storageUsage
            && BigInt(source.accessKey.nonce) === BigInt(corroborator.accessKey.nonce)
            && Object.keys(source.costs).every(key => source.costs[key] === corroborator.costs[key]), "near-funding-peers-disagree");
        }, ["near", "usdc"]);
        if (tokenContract) {
          const stage = `usdc-funding-peer-${peer.index}`;
          const hasBalance = source.usdcAtomic != null && corroborator.usdcAtomic != null;
          const hasRegistration = source.usdcRegistrationVerified && corroborator.usdcRegistrationVerified;
          const balanceDisagrees = hasBalance && source.usdcAtomic !== corroborator.usdcAtomic;
          const registrationDisagrees = hasRegistration && source.usdcRegistered !== corroborator.usdcRegistered;
          if (balanceDisagrees || registrationDisagrees) {
            checks.push({ stage, ok: false, code: "usdc-funding-peers-disagree",
              domains: balanceDisagrees && claims.usdcAtomic > 0n ? ["near", "usdc"] : ["usdc"] });
          } else if (!hasBalance || !hasRegistration) {
            checks.push({ stage, ok: false, code: "usdc-funding-peer-proof-unavailable", domains: [] });
          } else {
            checks.push({ stage, ok: true });
          }
        }
      }
      if (tokenContract) {
        const sharedDebtUnverified = frame.usdcAtomic == null && claims.usdcAtomic > 0n;
        await check("usdc-funding-reads", () => {
          need(frame.usdcAtomic != null && frame.usdcRegistered, "usdc-refund-funding-unavailable");
        }, sharedDebtUnverified ? ["near", "usdc"] : ["usdc"]);
      }
      const results = nearLiquidityChecks({ nearBalanceYocto: frame.balanceYocto.toString(), storageUsage: frame.storageUsage,
        costs: frame.costs, usdcBalanceAtomic: frame.usdcAtomic?.toString() ?? "0", liabilities: claims });
      for (const result of results.filter(r => r.stage === "near-liquidity" || frame.usdcAtomic != null)) {
        checks.push({ ...result, ...(result.ok ? {} : { domains: result.stage === "usdc-liquidity" ? ["usdc"] : ["near", "usdc"] }) });
      }
      await check("near-open-quote-refund-fees", () => {
        // Both currencies spend native NEAR on refund gas. Pending deposits
        // would bring their own principal, so only their fees are additional.
        // Keep this advisory so unpaid quotes cannot block admission.
        if (claims.pendingNativeRefunds || claims.pendingTokenRefunds) {
          need(frame.balanceYocto >= nearFundingNeed({ claims, costs: frame.costs, storageUsage: frame.storageUsage, pending: true }),
            "near-open-quote-refund-fees-underfunded");
        }
      }, []);
      const coversTokenDebt = claims.usdcAtomic === 0n || frame.usdcAtomic != null && frame.usdcAtomic >= claims.usdcAtomic;
      for (const asset of ["near", "usdc"]) {
        if (asset === "usdc" && (frame.usdcAtomic == null || !frame.usdcRegistered)) continue;
        await check(`${asset}-independent-refund-headroom`, () => {
          need(coversTokenDebt, "independent-usdc-refund-debt-uncovered");
          need(frame.balanceYocto >= nearFundingNeed({ claims, costs: frame.costs, storageUsage: frame.storageUsage, extraAsset: asset }),
            "independent-refund-headroom-insufficient");
        }, [asset]);
      }
    }, ["near", "usdc"]);
  }
  // Market can pay for models with a dedicated account while MCP still uses Nano.
  // The provider reports separate balances. Qualify against one usable balance.
  let marketCreditUsd = null;
  if (config.marketProviderKeyFile) {
    marketCreditUsd = await check("market-provider-credit", async () => {
      const key = (deps.readText || (file => readFileSync(file, "utf8")))(config.marketProviderKeyFile).trim();
      need(key, "market-provider-key-missing");
      const balance = await http(new URL("/api/check-balance", config.nanoGptBase), { method: "POST", headers: { "x-api-key": key } });
      const usd = Object.hasOwn(balance, "usd_spendable_balance") ? balance.usd_spendable_balance : balance.usd_balance;
      const available = Math.max(knownUsd(usd) ?? 0,
        (knownUsd(balance.nano_balance) ?? 0) * (knownUsd(rates?.xnoUsd) ?? 0));
      need(Number.isFinite(available) && available > 0, "market-provider-credit-unavailable");
      return available;
    }, ["market"]);
  }
  if (marketUsesWallet && config.agents.some(agent => agent.defaultWorkflow?.graph.nodes.some(node => node.type === "llm"))) {
    await check("market-provider-chat-payment", async () => {
      const manifest = await http(new URL("/api/v1/x402/endpoints", config.nanoGptBase));
      const chat = manifest.data?.find(route => route.endpoint === "/api/v1/chat/completions");
      need(Array.isArray(chat?.schemes), "market-provider-chat-schemes-unverified");
      need(chat.supported === true && chat.schemes.includes("nano"), "market-provider-chat-nano-unavailable");
    }, ["market"]);
  }
  const fees = createMarketFeeGuard({ baseUrl: config.marketUrl, fetch: deps.fetch, timeoutMs: config.timeoutMs });
  await check("market-platform-fee", async () => {
    try { await fees.check(); }
    catch (error) {
      throw new CheckError(error.code === "MARKET_FEE_CHANGED" ? "market-fee-assumption-changed" : "market-fee-unavailable");
    }
  }, ["market"]);
  const pendingMarketPrices = await Promise.all(config.agents.map(async agent => {
    await check(`market-process-${agent.handle}`, async () => {
      const lock = read(join(config.marketStateDir, agent.handle, "worker.lock"));
      const alive = deps.isWorkerAlive || isMarketWorkerAlive;
      need(Number.isSafeInteger(lock?.pid) && lock.pid > 0 && alive(lock), "market-worker-process-missing");
    }, ["market"]);
    const assignments = await check(`market-auth-${agent.handle}`, async () => {
      const token = (deps.readText || (file => readFileSync(file, "utf8")))(agent.tokenFile).trim();
      const client = createMarketClient({ baseUrl: config.marketUrl, token, fetch: request });
      try { return await client.listActionable({ maxPages: MARKET_MAX_PAGES }); }
      catch (error) {
        if (error instanceof MarketApiError && error.status !== null) {
          throw new CheckError(error.status === 200 ? "market-auth-response-invalid" : `http-${error.status}`);
        }
        throw error;
      }
    }, ["market"]);
    if (assignments) await check(`market-escrow-${agent.handle}`, () => {
      for (const row of assignments) {
        if (row?.job?.jobKind === "competition") continue;
        const { code } = marketEscrowTerms(row?.assignment);
        need(!code, code?.toLowerCase().replaceAll("_", "-"));
      }
    }, ["market"]);
    const intake = assignments && await check(`market-intake-${agent.handle}`, () => {
      need(assignments.length < MARKET_MAX_PAGES * 100, "market-intake-scan-incomplete");
      const active = assignments.filter(row => row?.job?.jobKind !== "competition");
      const risks = new Set();
      const pendingPricing = [];
      if (!active.length) return { risks, pendingPricing };
      // Read after the remote poll. The worker persists its record before starting a hire.
      const state = read(join(config.marketStateDir, agent.handle, "market-state.json"));
      need(state?.v === 1 && state.assignments && typeof state.assignments === "object" && !Array.isArray(state.assignments),
        "market-intake-state-invalid");
      const checkedAt = now(), seen = new Set();
      for (const row of active) {
        const a = row?.assignment;
        need(typeof a?.assignmentId === "string" && a.assignmentId && a.status === "in_progress" && !seen.has(a.assignmentId),
          "market-intake-response-invalid");
        seen.add(a.assignmentId);
        const timing = marketDeliveryWindow(a);
        need(timing && timing.hiredAt <= checkedAt + 30_000, "market-intake-timing-invalid");
        const { hiredAt, deadline, executionDeadlineAt, warningAt } = timing;
        need(deadline > checkedAt, "market-intake-sla-expired");
        const hasRecord = Object.hasOwn(state.assignments, a.assignmentId);
        const record = hasRecord ? state.assignments[a.assignmentId] : null;
        if (!hasRecord) {
          need(!a.startedAt && !a.submittedAt && !a.deliverableUrl && row.latestMessage?.senderSide !== "worker",
            "market-intake-start-without-record");
          need(checkedAt - hiredAt <= MARKET_PICKUP_GRACE_MS, "market-intake-untracked");
        } else {
          const needUsd = record?.pricing?.depositUsd;
          if (["starting", "started"].includes(record?.phase) && !a.submittedAt && !a.deliverableUrl) {
            const { budgetUsd } = marketEscrowTerms(a);
            if (budgetUsd !== undefined) {
              if (Number.isFinite(needUsd)) need(needUsd <= budgetUsd, "market-intake-escrow-below-priced-need");
              const lockedBudget = Number.isFinite(record.budgetUsd) && record.budgetUsd > 0 ? record.budgetUsd : budgetUsd;
              pendingPricing.push({ job: row.job, assignmentId: a.assignmentId, budgetUsd: Math.min(lockedBudget, budgetUsd) });
            }
          }
        }
        const beforeRun = !record || ["new", "starting", "started"].includes(record.phase);
        const cutoff = beforeRun ? executionDeadlineAt : deadline;
        if (beforeRun && checkedAt >= executionDeadlineAt) risks.add("market-sla-start-window-ended");
        if (record?.phase === "running") {
          const recorded = Number.isSafeInteger(record.executionDeadlineAt) ? record.executionDeadlineAt : executionDeadlineAt;
          if (checkedAt >= Math.min(recorded, executionDeadlineAt)) risks.add("market-sla-execution-overdue");
        }
        if (Number.isSafeInteger(record?.nextAttemptAt) && record.nextAttemptAt >= cutoff) risks.add("market-sla-retry-after-cutoff");
        if (checkedAt >= warningAt) risks.add("market-sla-delivery-due");
      }
      return { risks, pendingPricing };
    }, ["market"]);
    if (intake) await check(`market-sla-${agent.handle}`, () => {
      const risk = MARKET_SLA_WARNINGS.find(code => intake.risks.has(code));
      need(!risk, risk);
    }, []);
    const pendingPrices = intake?.pendingPricing.length ? await check(`market-pending-pricing-${agent.handle}`, async () => {
      const prices = new Map();
      for (const { job, assignmentId, budgetUsd } of intake.pendingPricing.slice(0, MARKET_MAX_REPRICES)) {
        const { args } = resolveJobBrief(job, assignmentId, { defaultWorkflow: agent.defaultWorkflow, customWorkflows: agent.custom });
        need(args, "market-pending-brief-unpriceable");
        // Resolve and price private briefs in process; only public catalog reads use the network.
        const priced = await priceWorkflow(args, freshPriceOptions).catch(() => null);
        const estimate = priced?.pricing?.estimatedCostUsd;
        need(priced?.safety?.ok === true && Number.isFinite(estimate) && estimate >= 0, "market-pending-price-unavailable");
        const needUsd = marketNeedUsd(estimate, budgetUsd);
        need(needUsd <= budgetUsd, "market-pending-price-over-budget");
        prices.set(assignmentId, needUsd);
      }
      need(intake.pendingPricing.length <= MARKET_MAX_REPRICES, "market-pending-pricing-scan-incomplete");
      return prices;
    }, []) : null;
    if (agent.bids && marketUsesWallet) {
      await checkUsdRunCapital(`workflow-nano-capital-market-bids-${agent.handle}`, budgetFromPrice(agent.maxBidUsd), true);
    }
    if (!agent.defaultWorkflow) return pendingPrices;
    await check(`workflow-price-${agent.handle}`, async () => {
      const priced = await priceWorkflow(listingWorkflowPriceSample(agent.defaultWorkflow), freshPriceOptions);
      need(priced.safety.ok && priced.pricing, "workflow-not-priceable");
      const listing = await fetchListingPrice({ baseUrl: config.marketUrl, handle: agent.handle, fetch: request });
      need(listing.ok && listing.listingStatus === "live", "market-price-unavailable");
      const listingBudgetUsd = budgetFromPrice(listing.priceUsd);
      const needUsd = marketNeedUsd(priced.pricing.estimatedCostUsd, listingBudgetUsd);
      if (config.marketProviderKeyFile) need(marketCreditUsd >= needUsd, "market-provider-credit-insufficient");
      need(listingBudgetUsd >= needUsd, "market-workflow-underpriced");
      const remote = await mcp("tools/call", { name: "price_noodle", arguments: { graph: agent.defaultWorkflow.graph, inputs: { [agent.defaultWorkflow.inputName]: "A lighthouse at dawn" } } });
      need(!remote.isError && remote.structuredContent?.pricing?.safety?.ok, "mcp-pricing-unavailable");
      if (marketUsesWallet) await checkUsdRunCapital(`workflow-nano-capital-market-${agent.handle}`, needUsd, Boolean(authorAddress(agent.defaultWorkflow.graph.x402)));
    }, ["market"]);
    return pendingPrices;
  }));
  if (marketUsesWallet && pendingMarketPrices.some(prices => prices?.size)) {
    await check("market-repriced-run-funding", () => {
      need(hasCapitalEvidence(), "market-repriced-run-funding-unverified");
      let market, queuedRaw;
      try {
        // Some jobs may have started during the catalog reads. The latest
        // records decide which quotes still need a reservation.
        market = marketRunFunding(readMarketLedgers(), rates.xnoUsd, { pendingPrices: pendingMarketPrices });
        queuedRaw = paidNanoRunFundingRaw(readNanoLedger().quotes) + paidNearRunFundingRaw(readNearLedger().quotes);
      } catch { throw new CheckError("market-repriced-run-funding-unverified"); }
      if (market.waitingRaw > 0n) need(hasCapital(queuedRaw, market), "market-repriced-run-funding-insufficient");
    }, []);
  }
  const finishedAt = now();
  if (runtimeFunding) await check("nano-funding-evidence-freshness", () => {
    need(freshFunding(finishedAt), "nano-read-guard-stale");
  });
  return finishOperationalReport(config.stateDir, checks.sort((a, b) => a.stage.localeCompare(b.stage)), finishedAt,
    { fundingPause: runtimeFunding?.fundingPause, nearBackfilling: watcherHealth?.backfilling, nanoLedgerSync,
      nanoPaymentReadPeers: activePaymentPeers?.length, invocationId: config.invocationId });
}

async function productionConfig(env = process.env) {
  const secret = resolveWalletKey({ privateKey: env.NANO_PRIVATE_KEY, seed: env.NANO_SEED });
  need(secret, "nano-wallet-not-configured");
  const merchant = env.NEAR_MERCHANT;
  const signer = await loadNearSigner({ accountId: merchant, keyFile: env.NEAR_KEY_FILE || null, env });
  const payer = env.CHECK_PAYER;
  const canaryPayer = payer ? { accountId: payer, maxNear: env.CHECK_MAX_NEAR || DEFAULT_CHECK_MAX_NEAR,
    publicKey: env.CHECK_PAYER_PUBLIC_KEY || (/^[a-f0-9]{64}$/.test(payer) ? "ed25519:" + base58Encode(Buffer.from(payer, "hex")) : null) } : null;
  const nanoRpcUrls = parseNanoRpcUrls(env.NANO_RPC_URL);
  const nanoReserve = nanoReserveConfig(nanoRpcUrls, env.NANO_RPC_READ_RESERVE_URL);
  const nanoStandby = nanoStandbyConfig(directNanoUrls({ nanoRpcUrls, nanoReserve }),
    { url: env.NANO_RPC_STANDBY_URL, requestsPerMinute: env.NANO_RPC_STANDBY_REQUESTS_PER_MINUTE });
  return { stateDir: env.OPERATIONAL_CHECK_STATE_DIR || "/var/lib/nanoodle-operational-check", invocationId: env.INVOCATION_ID,
    backupExportReport: env.OPERATIONAL_BACKUP_EXPORT_REPORT, backupCopyReport: env.OPERATIONAL_BACKUP_COPY_REPORT,
    nearDiscoveryReport: env.OPERATIONAL_NEAR_DISCOVERY_REPORT,
    outDir: "/srv/nanoodle-mcp/out",
    marketStateDir: env.MARKET_STATE_DIR, merchant, network: env.NEAR_NETWORK, canaryPayer,
    nanoAddress: deriveAddress(derivePublicKey(secret), { useNanoPrefix: true }), nearPublicKey: signer.publicKey,
    nanoRpcUrls, nanoReserve, nanoStandby, trustOwnedPrimary: env.NANO_RPC_TRUST_OWNED_PRIMARY === "1",
    nanoLedgerTelemetry: env.OPERATIONAL_NANO_LEDGER_TELEMETRY === "1",
    nearRpcUrls: env.NEAR_RPC_URL.split(",").map(s => s.trim()),
    site: env.NEAR_PUBLIC_URL || "https://near.nanoodle.com", nanoSite: env.NANO_PUBLIC_URL || "https://mcp.nanoodle.com", marketUrl: env.MARKET_BASE_URL || "https://market.near.ai",
    nanoGptBase: env.NANOGPT_BASE_URL || NANOGPT_API_ORIGIN, providerUsesWallet: !env.NANOGPT_API_KEY?.trim(),
    marketProviderKeyFile: env.MARKET_NANOGPT_KEY_FILE || null,
    agents: readCatalog(env.MARKET_AGENTS_FILE).agents };
}

if (import.meta.main) {
  let report;
  try {
    const config = await productionConfig();
    await waitForRecentAppStart(config);
    report = await runScheduledOperationalCheck(config);
  }
  catch {
    report = finishOperationalReport(process.env.OPERATIONAL_CHECK_STATE_DIR || "/var/lib/nanoodle-operational-check",
      [{ stage: "preflight", ok: false, code: "check-could-not-finish", domains: ALL }], Date.now(),
      { invocationId: process.env.INVOCATION_ID });
  }
  console.log(JSON.stringify(report)); if (!report.ok) process.exitCode = 1;
}
