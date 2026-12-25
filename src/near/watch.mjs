/**
 * Watch finalized account changes over NEAR RPC. Resolve their receipt IDs to
 * transactions, then let the payment gate apply its existing FINAL verifier.
 * One watcher serves every caller; no explorer/indexer or caller tx hash needed.
 * A durable cursor makes outages and restarts replay safely (the gate consumes
 * transaction hashes durably). Existing quotes get a bounded, resumable backfill.
 */
import { setTimeout as delay } from "node:timers/promises";
import { NearError } from "./errors.mjs";
import { assertFreshBlock, MAX_HEAD_AGE_MS, MAX_CLOCK_SKEW_MS, nearBlockIdentity, nearBlockTime } from "./freshness.mjs";
import { PAYMENT_WATCH_META } from "./quote-capacity.mjs";
import { requireNearAccountChanges, requireNearReceiptTransaction } from "./rpc.mjs";

// "Could not ask", never "the answer was wrong": a rate limit, a timeout or a
// provider's server error. Chain disagreements, stale heads and unfinished
// transactions are not here; they close quotes at once.
const UNREACHABLE = new Set(["RPC_HTTP", "RPC_TIMEOUT", "RPC_ERROR", "RPC_SYNCING"]);
// How long after the last complete scan a merely unreachable RPC leaves quotes
// open. No payment is missed: the cursor does not move until a scan completes,
// and each quote still needs its own fresh finalized funding read.
const UNREACHABLE_GRACE_MS = 60_000;
const GRACE_RETRY_MS = 10_000;

function previousBlockHash(block) {
  const prev = block.header.prev_hash;
  if (typeof prev !== "string" || !prev || prev === block.header.hash) {
    throw new NearError("RPC_BAD_RESPONSE", "NEAR watcher received an invalid predecessor");
  }
  return prev;
}

// Both endpoints come from finalized observations. A legacy recovery without
// these endpoints still has to walk all the way to the original time cutoff.
function validInterval(interval, state) {
  if (interval === undefined) return true;
  if (!interval || !Number.isSafeInteger(state.coveredThroughMs)) return false;
  const { fromHeight, fromHash, toHeight, toHash, toMs } = interval;
  return Number.isSafeInteger(fromHeight) && fromHeight >= 0
    && Number.isSafeInteger(toHeight) && fromHeight < toHeight && toHeight <= state.height
    && Number.isSafeInteger(toMs) && toMs >= state.coveredThroughMs
    && typeof fromHash === "string" && fromHash.length > 0
    && typeof toHash === "string" && toHash.length > 0 && fromHash !== toHash
    && (state.height !== toHeight || state.hash === toHash)
    && state.backfill.maxHeight >= fromHeight && state.backfill.maxHeight < toHeight;
}

export async function readNearPaymentReceipts(rpc, blockHash, accounts) {
  const result = await rpc.call("EXPERIMENTAL_changes", {
    changes_type: "account_changes", account_ids: accounts, block_id: blockHash,
  });
  const changes = requireNearAccountChanges(result, blockHash, accounts);
  return new Set(changes.changes
    .filter((row) => accounts.includes(row.change.account_id) && row.cause.type === "receipt_processing")
    .map((row) => row.cause.receipt_hash));
}

export async function readNearReceiptTransaction(rpc, receiptId, blockHeight) {
  const tx = await rpc.call("EXPERIMENTAL_receipt_to_tx", { receipt_id: receiptId, block_height: blockHeight });
  return requireNearReceiptTransaction(tx);
}

export function createNearWatcher({
  rpc, ledger, merchantId, pendingQuotes, observeTransfer,
  tokenContracts = [], maintenance = null,
  pollMs = 2000, maxBlocksPerTick = 25, log = () => {},
  now = Date.now, maxHeadAgeMs = MAX_HEAD_AGE_MS, maxClockSkewMs = MAX_CLOCK_SKEW_MS,
  schedule = (fn, ms) => { const timer = setTimeout(fn, ms); timer.unref?.(); return timer; },
  cancel = clearTimeout,
}) {
  if (maintenance !== null && (typeof maintenance.run !== "function" || typeof maintenance.accepting !== "function")) throw new TypeError("maintenance must provide operation admission and accounting");
  let state = ledger.getMeta(PAYMENT_WATCH_META) || null;
  const savedBackfill = state?.backfill;
  if (state && (!Number.isSafeInteger(state.height) || state.height < 0 || typeof state.hash !== "string" || !state.hash
    || (state.coveredThroughMs != null && (!Number.isSafeInteger(state.coveredThroughMs) || state.coveredThroughMs < 0))
    || (state.coveredThroughMs === null && !savedBackfill)
    || (savedBackfill && (typeof savedBackfill.nextHash !== "string" || !savedBackfill.nextHash
      || !Number.isFinite(savedBackfill.cutoffMs)
      || !validInterval(savedBackfill.interval, state)
      || (savedBackfill.maxHeight !== undefined && (!Number.isSafeInteger(savedBackfill.maxHeight)
        || savedBackfill.maxHeight < 0 || savedBackfill.maxHeight > state.height)))))) {
    throw new NearError("STATE_UNREADABLE", "The NEAR payment watcher cursor is malformed");
  }
  let timer = null, stopped = true, inflight = null, failures = 0, lastError = null, lastScanAt = null, lastHeadAt = null;
  function save(next) { ledger.setMeta(PAYMENT_WATCH_META, next); state = next; }
  function inGrace() {
    const sinceScan = lastScanAt === null ? -1 : now() - Date.parse(lastScanAt);
    return UNREACHABLE.has(lastError) && sinceScan >= 0 && sinceScan <= UNREACHABLE_GRACE_MS;
  }

  async function inspect(block, { atHead = false } = {}) {
    const pending = pendingQuotes();
    if (!pending.length) return;
    const accounts = [merchantId, ...tokenContracts.filter((token) => pending.some((q) => q.asset === "usdc" && q.tokenContract === token))];
    const receipts = await readNearPaymentReceipts(rpc, block.header.hash, accounts);
    const transactions = new Set();
    let retried = false;
    for (const receiptId of receipts) {
      const tx = await readNearReceiptTransaction(rpc, receiptId, Number(block.header.height));
      if (transactions.has(tx.transaction_hash)) continue;
      transactions.add(tx.transaction_hash);
      try {
        await observeTransfer(tx.transaction_hash, tx.sender_account_id);
      } catch (error) {
        // The latest block can be final before a transaction's other receipts.
        // Give only one such transaction a second read, using the same verifier.
        // No cursor advances on a partial outcome or a failed retry.
        if (!atHead || retried || error?.code !== "TX_NOT_FINAL" || stopped) throw error;
        retried = true;
        await delay(Math.min(pollMs, 2_000));
        if (stopped) throw error;
        await observeTransfer(tx.transaction_hash, tx.sender_account_id);
      }
    }
  }

  async function scan() {
    const latest = await rpc.block({ finality: "final" });
    const headAt = assertFreshBlock(latest, { now: now(), maxHeadAgeMs, maxClockSkewMs });
    const height = Number(latest.header.height), hash = latest.header.hash;
    if (state && (height < state.height || (height === state.height && hash !== state.hash)
      || (state.coveredThroughMs != null && headAt < state.coveredThroughMs)
      || (state.backfill?.interval && (headAt < state.backfill.interval.toMs
        || (height === state.backfill.interval.toHeight && headAt !== state.backfill.interval.toMs))))) {
      throw new NearError("RPC_BAD_RESPONSE", "NEAR watcher RPC disagrees with its finalized cursor");
    }
    // Older cursors did not prove which quote windows were fully inspected.
    if (!state || state.coveredThroughMs === undefined) {
      const pending = pendingQuotes();
      save({ height, hash, coveredThroughMs: pending.length ? null : headAt, backfill: pending.length
        ? { nextHash: hash, maxHeight: height, cutoffMs: Math.min(...pending.map((q) => q.createdAt)) } : null });
    }
    // Only attribute the current head's time to a fully inspected chain.
    const saveProgress = next => save(next.height === height && !next.backfill ? { ...next, coveredThroughMs: headAt } : next);
    let remaining = maxBlocksPerTick;
    // With no quotes there is nothing to buy. Top-ups are never interpreted as jobs.
    if (!pendingQuotes().length) {
      if (state.height !== height || state.backfill || state.coveredThroughMs !== headAt) {
        save({ height, hash, backfill: null, coveredThroughMs: headAt });
      }
    } else {
      // Share the existing budget between the forward and historical scans.
      // If the forward half cannot reach the tip, check it separately first.
      const historyBudget = Math.max(1, Math.floor(maxBlocksPerTick / 2));
      // Record the last complete block and this finalized tip. Even if newer
      // blocks keep arriving, this interval has a fixed end on both sides.
      if (!state.backfill && height - state.height > maxBlocksPerTick) {
        const cutoffMs = Math.min(...pendingQuotes().map(q => q.createdAt));
        const nextHash = previousBlockHash(latest);
        await inspect(latest, { atHead: true });
        remaining--;
        save({ ...state, height, hash, backfill: {
          nextHash,
          maxHeight: height - 1,
          cutoffMs,
          interval: { fromHeight: state.height, fromHash: state.hash, toHeight: height, toHash: hash, toMs: headAt },
        } });
      } else if (state.backfill && height - state.height > remaining - historyBudget && remaining > 1) {
        // A second large advance must not replace the saved recovery cursor.
        // Check the latest block now, leaving its gap for the contiguous scan.
        await inspect(latest, { atHead: true });
        remaining--;
      }
      const reservedForBackfill = state.backfill ? Math.max(1, Math.floor(remaining / 2)) : 0;
      let nextHeight = state.height + 1;
      while (nextHeight <= height && remaining > reservedForBackfill) {
        remaining--;
        let block;
        try { block = nextHeight === height ? latest : await rpc.call("block", { block_id: nextHeight }); }
        catch (e) {
          if (e.code !== "UNKNOWN_BLOCK") throw e; // skipped heights exist on NEAR
          nextHeight++; // do not checkpoint until the next real block proves continuity
          continue;
        }
        const step = nearBlockIdentity(block);
        if (step.height !== nextHeight || step.hash === state.hash || block.header.prev_hash !== state.hash) {
          throw new NearError("RPC_BAD_RESPONSE", "NEAR watcher received a discontinuous finalized chain");
        }
        await inspect(block, { atHead: nextHeight === height });
        saveProgress({ ...state, height: nextHeight, hash: block.header.hash });
        nextHeight++;
      }
      // Walk the existing historical gap newest-first.
      let budget = Math.max(0, remaining);
      while (state.backfill && budget-- > 0) {
        const { nextHash, cutoffMs, interval, maxHeight = state.height - Number(nextHash !== state.hash) } = state.backfill;
        const block = await rpc.block({ blockId: nextHash });
        const step = nearBlockIdentity(block);
        if (step.hash !== nextHash || step.height > maxHeight) throw new NearError("RPC_BAD_RESPONSE", "NEAR watcher backfill block mismatch");
        const blockAt = nearBlockTime(block);
        const joined = interval && step.height === interval.fromHeight && step.hash === interval.fromHash;
        if (interval && (blockAt < state.coveredThroughMs || blockAt > interval.toMs
          || (!joined && (step.height <= interval.fromHeight || step.hash === interval.fromHash)))) {
          throw new NearError("RPC_BAD_RESPONSE", "NEAR watcher backfill does not join the verified chain");
        }
        if (joined || blockAt < cutoffMs) {
          // Keep the conservative lower bound for a first boot or legacy scan.
          let coveredThroughMs = state.coveredThroughMs ?? Math.min(blockAt, headAt);
          if (interval && state.height !== height) {
            // A later jump is still open. Recheck the original finalized tip
            // by height and take credit only through that exact block.
            const target = await rpc.block({ blockId: interval.toHeight });
            const end = nearBlockIdentity(target), at = nearBlockTime(target);
            if (end.height !== interval.toHeight || end.hash !== interval.toHash || at !== interval.toMs) {
              throw new NearError("RPC_BAD_RESPONSE", "NEAR watcher recovery endpoint changed");
            }
            coveredThroughMs = at;
          }
          saveProgress({ ...state, backfill: null, coveredThroughMs });
          break;
        }
        const next = previousBlockHash(block);
        await inspect(block, { atHead: step.hash === hash });
        save({ ...state, backfill: { ...state.backfill, nextHash: next, maxHeight: step.height - 1 } });
      }
    }
    lastScanAt = new Date(now()).toISOString();
    lastHeadAt = headAt;
    if (lastError) log("NEAR payment watcher recovered; finalized transfers are being checked again");
    failures = 0; lastError = null;
  }

  function tick() {
    if (inflight) return inflight;
    if (stopped) return Promise.resolve();
    inflight = (maintenance ? maintenance.run(scan, "background") : scan()).catch((e) => {
      if (e.code === "SERVICE_DRAINING") return; // Pause preserves the cursor and RPC error history.
      failures++;
      if (!lastError) log(`NEAR payment watcher paused (${e.code || "error"}); will retry without advancing its cursor`);
      lastError = e.code || "WATCH_FAILED";
    }).finally(() => { inflight = null; });
    return inflight;
  }
  async function loop() {
    await tick();
    // Retry sooner while quotes are still open. The RPC pool honors any rate
    // limit itself, so these retries cannot reach a provider that refused us.
    if (!stopped) timer = schedule(loop, Math.min(inGrace() ? GRACE_RETRY_MS : 60_000, pollMs * 2 ** Math.min(failures, 5)));
  }
  return {
    tick,
    async start() {
      if (!stopped) return;
      stopped = false;
      await loop();
      if (!lastError) log(`NEAR payment watcher listening for finalized transfers to ${merchantId}`);
    },
    stop() {
      stopped = true;
      if (timer !== null) { cancel(timer); timer = null; }
      // A caller preparing to stop the process must await the actual scan and
      // payment-observation callback, not just cancellation of its next timer.
      return inflight || Promise.resolve();
    },
    status: () => {
      const fresh = lastHeadAt !== null && now() - lastHeadAt <= maxHeadAgeMs && lastHeadAt - now() <= maxClockSkewMs
        && lastScanAt !== null && now() - Date.parse(lastScanAt) <= 120_000 && now() >= Date.parse(lastScanAt);
      const paused = maintenance && !maintenance.accepting();
      return { listening: !stopped && (!lastError || inGrace()) && fresh && !paused, merchant: merchantId, height: state?.height ?? null,
        backfilling: !!state?.backfill, lastScanAt, headAt: lastHeadAt === null ? null : new Date(lastHeadAt).toISOString(),
        error: lastError || (paused ? "SERVICE_DRAINING" : !stopped && !fresh ? "RPC_STALE" : null) };
    },
  };
}
