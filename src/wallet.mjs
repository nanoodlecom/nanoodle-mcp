/**
 * x402 wallet mode — a Nano (XNO) hot wallet that pays NanoGPT invoices.
 *
 * The `nanoodle` library never touches funds or keys by design: keyless runs
 * surface each HTTP 402 as an invoice to a `payment` callback. This module is
 * that callback's home. It holds the secret key (this is the application
 * layer — use a dedicated wallet with a small balance), builds and signs the
 * send block locally, and only ever ships the *signed block* to a Nano RPC
 * node. The seed/secret key never leaves the process.
 *
 * Block publishes are serialized through an internal queue: Nano gives this
 * account a single chain, so concurrent writers would race on the frontier and
 * one block would bounce. The queue is priority-ordered — x402 payments (a
 * caller's run is blocked on them) jump ahead of housekeeping (change, payouts,
 * refunds, receivable sweeps) — and chain state is maintained locally between
 * blocks, so a queued payment costs one work fetch (usually precomputed) plus
 * one publish, not a fresh account scan. N parallel tool calls therefore start
 * their runs within ~N × work-time, not N × full-payment-time. Running
 * receivable sweeps yield between blocks when a payment is queued, and use
 * receive-grade work (~64× cheaper than send-grade) so housekeeping never
 * monopolizes the chain or the work server while customers wait.
 */
import {
  checkAddress,
  checkKey,
  checkSeed,
  computeWork,
  createBlock,
  deriveAddress,
  derivePublicKey,
  deriveSecretKey,
  hashBlock,
} from "nanocurrency";
// The GPL boundary (tests/gpl-boundary.test.mjs): nanocurrency may only be
// imported by this module and src/gate.mjs. Other Nano-family code — the
// NanoUSD wallet (src/nanusd/wallet.mjs) — reaches the primitives through
// this re-export instead of importing the package itself.
export { computeWork, createBlock, deriveAddress, derivePublicKey, hashBlock };
import { redactUrl } from "./redact.mjs";
import { createRunFunding, FundingError } from "./run-funding.mjs";
import { createNanoReadPool, NANO_READ_TIMEOUT_MS, parseNanoRpcUrls } from "./nano-read-pool.mjs";
import { createNanoCheckpointStore } from "./nano-checkpoint-store.mjs";
import { rpcRetryAfterMs } from "./rpc-backoff.mjs";
import { readBoundedText } from "./bounded-response.mjs";
import { readOperatorJson } from "./operator-file.mjs";

export const DEFAULT_NANO_RPC = "https://rpc.nano.to";

/** Creator metadata is shared by Nano and NEAR-paid workflows. */
export function authorAddress(metadata) {
  if (metadata?.author != null && typeof metadata.author !== "string") throw new TypeError("x402.author must be a valid Nano address");
  const author = typeof metadata?.author === "string" ? metadata.author.trim() : "";
  if (!author) return null;
  if (!checkAddress(author)) throw new TypeError("x402.author must be a valid Nano address");
  return author;
}

/**
 * Default read/publish endpoint chain, tried in order with failover. The whole
 * point of a distributed ledger is that one node saying "429" or timing out
 * must not end a settlement — so ship more than one public proxy out of the box.
 * A dead entry costs a single wasted attempt (then failover), never a failure,
 * which is why plausibly-good extras are safe to include. Operators with their
 * own node should override the lot via NANO_RPC_URL (comma-separated).
 * All four probed live and account_info-correct on 2026-07-23; public proxies
 * drift, but a dead one just costs one failover hop, so the chain self-heals.
 */
export const DEFAULT_NANO_RPCS = [
  DEFAULT_NANO_RPC,                     // rpc.nano.to — full node, primary
  "https://node.somenano.com/proxy",
  "https://rainstorm.city/api",
  "https://nanoslo.0x.no/proxy",
];

/** Network send threshold since Nano v21 — nanocurrency's default is the old, lower one. */
const SEND_WORK_THRESHOLD = "fffffff800000000";
/** Receive blocks are allowed much cheaper work since v21. */
const RECEIVE_WORK_THRESHOLD = "fffffe0000000000";

/*
 * Does a JSON-RPC `error` string mean "I refused to serve you" rather than "the
 * network's answer is no"? Deliberately narrow: a real node's errors are things
 * like "Account not found", "Fork", "Old block", and misreading one of those as
 * a refusal would send a publish shopping around the chain — exactly what the
 * authoritative class exists to prevent. Only proxy throttling matches.
 */
export function isThrottleError(msg) {
  const s = String(msg == null ? "" : msg);
  return /^\s*429\s*$/.test(s) || /\b429\b|too many requests|rate[\s_-]?limit/i.test(s);
}

/**
 * raw → XNO display string (1 XNO = 10^30 raw), trailing zeros trimmed.
 * `decimals` defaults to 8 — the resolution wallets display, and quote tags
 * are whole multiples of it, so a deposit's friendly figure is the exact
 * payable amount. Pass 30 for a remainder that is not on that grid (change):
 * every significant digit, so 0.0747258679 is not shown as 0.07472586.
 */
export function rawToXno(raw, decimals = 8) {
  const n = decimals >= 30 ? 30 : Math.max(0, decimals | 0);
  const s = BigInt(raw).toString().padStart(31, "0");
  const whole = s.slice(0, -30);
  const fracSrc = s.slice(-30);
  const frac = (n >= 30 ? fracSrc : fracSrc.slice(0, n)).replace(/0+$/, "");
  return whole + (frac ? "." + frac : "");
}

/**
 * Resolve NANO_PRIVATE_KEY / NANO_SEED material to a secret key, or null when
 * neither is set. Throws with a readable message on malformed values.
 */
export function resolveWalletKey({ privateKey, seed } = {}) {
  if (privateKey) {
    if (!checkKey(privateKey)) throw new Error("NANO_PRIVATE_KEY must be a 64-hex-character Nano secret key");
    return privateKey;
  }
  if (seed) {
    if (!checkSeed(seed)) throw new Error("NANO_SEED must be a 64-hex-character Nano seed");
    return deriveSecretKey(seed, 0); // account index 0, like every Nano wallet's first account
  }
  return null;
}

/**
 * Build the wallet: derives the address and returns the x402 `payment`
 * callback to pass to the nanoodle Workflow.
 *
 * @param {{ secretKey: string, rpcUrl?: string, workUrl?: string|null, workKey?: string|null, workTimeoutMs?: number, fetch?: typeof fetch, maxUsd?: number|null, log?: (line: string) => void }} opts
 * @returns {{ address: string, payment: (invoice: object) => Promise<void> }}
 */
export function createNanoWallet({ secretKey, rpcUrl = null, rpcStandby, rpcReserveUrl, workUrl = null, workKey = null, workTimeoutMs = 120_000, rpcTimeoutMs = 10_000, localWork = true, fetch = globalThis.fetch, maxUsd = null, fundingLiabilities = () => 0n, nanoTransferClaimed = () => false, requireFunding = false, protectTransfers = false, verifyRpcReads = false, trustOwnedPrimary = false, checkpointFile = null, fundingReportFile = null, assertWriter = () => {}, maintenance = null, now = Date.now, log = () => {} }) {
  if (!checkKey(secretKey)) throw new Error("wallet secret key must be a 64-hex-character Nano secret key");
  if (!Number.isSafeInteger(rpcTimeoutMs) || rpcTimeoutMs <= 0 || rpcTimeoutMs > 300_000) throw new TypeError("rpcTimeoutMs must be between 1 and 300000");
  if (maxUsd != null && !(Number.isFinite(maxUsd) && maxUsd > 0)) throw new TypeError("maxUsd must be a finite positive number");
  if (typeof protectTransfers !== "boolean") throw new TypeError("protectTransfers must be a boolean");
  if (typeof verifyRpcReads !== "boolean") throw new TypeError("verifyRpcReads must be a boolean");
  if (rpcStandby && !verifyRpcReads) throw new TypeError("Nano RPC standby requires verified reads");
  if (rpcReserveUrl !== undefined && !verifyRpcReads) throw new TypeError("Nano read reserve requires verified reads");
  if (trustOwnedPrimary && (!verifyRpcReads || checkpointFile === null)) throw new TypeError("An owned Nano primary requires verified reads and a durable wallet checkpoint");
  if (typeof assertWriter !== "function") throw new TypeError("assertWriter must be a function");
  if (maintenance !== null && typeof maintenance.capture !== "function") throw new TypeError("maintenance must provide operation capture");
  const publicKey = derivePublicKey(secretKey);
  const address = deriveAddress(publicKey, { useNanoPrefix: true });
  // rpcUrl accepts a comma-separated list, tried in order with failover — so one
  // proxy throttling or dropping does not end a settlement. Empty/unset falls
  // back to the resilient default chain rather than a single node.
  const rpcBases = rpcUrl ? parseNanoRpcUrls(String(rpcUrl)) : [...DEFAULT_NANO_RPCS];
  if (!rpcBases.length) rpcBases.push(DEFAULT_NANO_RPC);
  // workUrl accepts a comma-separated list, tried in order — e.g. a GPU box on
  // the tailnet first, a public work API second. `workKey` (if set) goes to
  // every listed work server, so list only servers that accept it (or set none).
  const workBases = workUrl
    ? String(workUrl).split(",").map((u) => u.trim().replace(/\/+$/, "")).filter(Boolean)
    : [];

  // One endpoint, one attempt. Errors are tagged so the failover layer knows how
  // far it may safely retry:
  //   .authoritative — the node returned a valid JSON-RPC answer that is itself
  //     an error ("Account not found", "Fork", "Old block"). That is the
  //     network's real answer; asking a different node would be wrong.
  //   .rejected — the request was refused BEFORE it could take effect (a 429
  //     from a throttling proxy, whether as an HTTP status or as a rate-limit
  //     json.error body on a 200). The block definitely did not land, so even a
  //     publish is safe to retry on another node.
  //   neither — ambiguous (dropped connection, proxy 5xx, non-JSON). A read may
  //     safely retry; a publish must NOT (the node may have accepted it and only
  //     the response died), so that case is left to settleAfterTransportError.
  async function rpcOnce(body, base, { headers = {}, signal, beforePublish } = {}) {
    assertWriter();
    if (body.action === "process") beforePublish?.();
    let r, text;
    const deadline = signal || AbortSignal.timeout(rpcTimeoutMs);
    try {
      r = await fetch(base, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: deadline,
        redirect: "error",
      });
      text = await readBoundedText(r, 4 * 1024 * 1024, deadline);
    } catch {
      // Refusal headers are usable even if the proxy never finishes its body.
      if (r?.status === 429) text = "";
      else throw Object.assign(new Error(`Nano RPC ${redactUrl(base)} unreachable (action ${body.action})`),
        { ambiguous: true, transient: true });
    }
    let json = null;
    try { json = JSON.parse(text); } catch { /* handled below */ }
    if (!r.ok || json == null || typeof json !== "object" || Array.isArray(json)) {
      const e = new Error(`Nano RPC ${body.action} failed at ${redactUrl(base)} (HTTP ${r.status}): ${text.slice(0, 200)}`);
      if (r.status === 429) {
        e.rejected = e.rateLimited = true; // throttled: request never reached the node
        e.retryAfterMs = rpcRetryAfterMs({ body: json?.retry_after, header: r.headers?.get?.("retry-after"), now: now() });
      }
      else if (r.status >= 500 || r.status === 408 || r.ok) e.ambiguous = e.transient = true;
      throw e;
    }
    if (json.error) {
      const e = new Error(`Nano RPC ${body.action}: ${json.error}`);
      // Some proxies report throttling as HTTP 200 with a rate-limit ERROR BODY
      // rather than a 429 status. Treated as authoritative that is the worst of
      // both worlds: the chain refuses to fail over ("the network answered"), so
      // one throttling proxy hard-fails the whole settlement even with four
      // healthy nodes behind it. Production 2026-07-24: a paid run died on
      // `Nano RPC account_info: 429` and its refund with it, stranding the
      // payment, while three other endpoints sat unused. A refusal is a refusal
      // — classify it like the 429 status it is, including for publishes: the
      // proxy declined to forward, so the block provably did not land.
      if (isThrottleError(json.error)) {
        e.rejected = e.rateLimited = true;
        e.retryAfterMs = rpcRetryAfterMs({ body: json.retry_after, header: r.headers?.get?.("retry-after"), now: now() });
      }
      else e.authoritative = true;
      throw e;
    }
    if (body.action === "process" && String(json.hash || "").toUpperCase() !== hashBlock(body.block).toUpperCase()) {
      throw Object.assign(new Error("Nano RPC process returned no matching block hash"), { ambiguous: true });
    }
    return json;
  }

  if (checkpointFile !== null && (!verifyRpcReads || rpcBases.length < 2)) throw new TypeError("A durable Nano checkpoint requires two RPC peers");
  const checkpointStore = checkpointFile !== null ? createNanoCheckpointStore(checkpointFile, address, assertWriter) : null;
  let restartFloors = null, verifiedFloor = null, floorCheck = null;
  const readPool = verifyRpcReads ? createNanoReadPool({ bases: rpcBases, standby: rpcStandby, reserveUrl: rpcReserveUrl,
    trustOwnedPrimary, account: address, checkAddress, hashBlock, now,
    previousFundingReport: fundingReportFile && readOperatorJson(fundingReportFile, process.getuid(), 16_384).value,
    persistConfirmed: checkpointStore ? checkpoint => {
      if (restartFloors.length) verifiedFloor = checkpoint;
      else checkpointStore.save(checkpoint);
    } : null,
    rpc: (body, base) => rpcOnce(body, base, { signal: AbortSignal.timeout(Math.min(rpcTimeoutMs, NANO_READ_TIMEOUT_MS)) }),
  }) : null;

  async function qualifyRestartFloor() {
    if (!restartFloors) throw Object.assign(Error("The Nano wallet checkpoint has not been loaded"), { code: "NANO_CHECKPOINT_STORAGE" });
    if (restartFloors.length === 0) return;
    floorCheck ||= (async () => {
      for (const floor of restartFloors) await readPool.verifyCheckpoint(floor);
      checkpointStore.save(verifiedFloor);
      restartFloors = [];
    })().finally(() => { floorCheck = null; });
    return floorCheck;
  }

  // Read/publish RPC with failover across the endpoint chain. `base` defaults to
  // the whole list; the work path passes a single explicit base so it keeps
  // driving its own source order (workBases → public RPC). A read fails over on
  // any non-authoritative error. A publish fails over ONLY on an explicit
  // rejection (429) — where the block provably did not land; an ambiguous
  // transport failure stops here so settleAfterTransportError (which re-checks
  // the frontier) can decide whether to republish, avoiding a double-submit.
  async function rpc(body, base = rpcBases, opts = {}) {
    const isPublish = body.action === "process";
    if (checkpointStore) {
      await qualifyRestartFloor();
      if (isPublish) checkpointStore.assertCurrent();
    }
    if (readPool && base === rpcBases) {
      if (body.action === "account_history" && opts.existingPaymentHistory) return readPool.readPaymentHistory(body);
      if (["account_info", "receivable", "account_history"].includes(body.action)) return readPool.read(body);
      if (body.action === "block_info") return readPool.block(body);
    }
    const bases = readPool && isPublish && base === rpcBases ? await readPool.publishBases() : Array.isArray(base) ? base : [base];
    let lastErr;
    for (let i = 0; i < bases.length; i++) {
      try {
        return await rpcOnce(body, bases[i], opts);
      } catch (e) {
        if (e.authoritative) throw e;       // the network answered — don't shop around
        if (isPublish && !e.rejected) throw e; // ambiguous publish — hand to recovery
        lastErr = e;
        if (bases.length > 1 && i < bases.length - 1) {
          log(`Nano RPC ${body.action} failing over past ${redactUrl(bases[i])} (${e.message})`);
        }
      }
    }
    throw lastErr;
  }

  async function accountState() {
    const info = await rpc({ action: "account_info", account: address, representative: "true" }).catch((e) => {
      if (/Account not found/i.test(e.message)) {
        throw new Error(
          `wallet ${address} is empty or unopened — fund it with a little XNO first ` +
          "(pending deposits also need one receive; open the account in any Nano wallet)");
      }
      throw e;
    });
    return parsedAccountState(info);
  }

  function parsedAccountState(info) {
    if (!/^[a-f0-9]{64}$/i.test(info.frontier || "") || !/^\d{1,39}$/.test(String(info.balance)) || !checkAddress(info.representative)) {
      throw new Error("Nano RPC account_info returned invalid wallet state");
    }
    return { frontier: info.frontier, balance: BigInt(info.balance), representative: info.representative,
      ...(readPool ? { blockCount: BigInt(info.block_count) } : {}) };
  }

  /*
   * Chain state maintained locally between blocks. This process is the
   * account's only signer (the charge gate shares the wallet THROUGH this
   * queue), so after a successful publish the new frontier and balance are
   * known without asking the node — a queued send skips the account_info
   * round-trip entirely. Invalidated whenever a publish leaves the chain
   * uncertain (lost response, failed receive) and refetched on demand.
   */
  let chain = null;
  let checkedAt = null;
  async function currentState(fresh = false, { forFundingReport = false } = {}) {
    if (checkpointStore) {
      await qualifyRestartFloor();
      checkpointStore.assertCurrent();
    }
    const health = readPool?.status();
    if (!fresh && chain && (!forFundingReport || !health?.standby?.inUse)
        && (!readPool || (checkedAt != null && now() >= checkedAt && now() - checkedAt < 30_000
          && health.networkPeers >= health.minimumPeers && health.readablePeers >= health.minimumPeers))) {
      return forFundingReport ? { state: chain, nanoRpc: health } : chain;
    }
    const priorChain = forFundingReport ? chain : null;
    chain = null; // a failed refetch must not leave the suspect cache behind
    if (forFundingReport && readPool) {
      const { info, nanoRpc, reused } = await readPool.readFundingInfo();
      const state = parsedAccountState(info);
      if (!reused) { chain = state; checkedAt = now(); }
      else if (priorChain?.frontier === state.frontier && priorChain.blockCount === state.blockCount
        && priorChain.balance === state.balance && priorChain.representative === state.representative) chain = priorChain;
      return { state, nanoRpc };
    }
    chain = await accountState();
    checkedAt = now();
    return forFundingReport ? { state: chain } : chain;
  }

  function advanced(state, hash, balance) {
    const next = { ...state, frontier: hash, balance, ...(state.blockCount != null ? { blockCount: state.blockCount + 1n } : {}) };
    chain = readPool?.observe(next) === false ? null : next;
    return next;
  }

  // Work: dedicated work server first (--work-rpc, e.g. a local nano-work-server
  // or a hosted GPU work API — public nodes routinely refuse or throttle
  // work_generate), then the main RPC node, then local CPU work so a work-less
  // setup still functions, just slowly. Remote asks carry a timeout so a dead
  // or hopelessly congested work source falls through instead of hanging the
  // payment — set ABOVE worst-case CPU work-server time (~1min at send
  // difficulty), because aborting throws away compute the server has already
  // sunk into the request.
  // With `workKey` set, the dedicated server gets it both as a `key` body field
  // (nano.to style) and a `nodes-api-key` header (Nanswap style).
  async function remoteWork(frontier, threshold) {
    const workSources = [
      ...workBases.map((b) => ["work server " + redactUrl(b), b]),
      ...rpcBases.map((b) => ["Nano RPC " + redactUrl(b), b]),
    ];
    for (const [label, base] of workSources) {
      const withKey = workKey && workBases.includes(base);
      // Public RPC fallback shares the unauthenticated endpoint's cooldown.
      // A separately keyed work service has its own quota/authorization.
      if (!withKey && readPool?.isCooling(base)) continue;
      try {
        return (await rpc(
          { action: "work_generate", hash: frontier, difficulty: threshold, ...(withKey ? { key: workKey } : {}) },
          base,
          { headers: withKey ? { "nodes-api-key": workKey } : {}, signal: AbortSignal.timeout(workTimeoutMs) },
        )).work;
      } catch (e) {
        log(`work_generate via ${label} failed (${e.message})`);
      }
    }
    return null;
  }

  // Work precomputed fire-and-forget after every published block — sends and
  // receives are serialized on the queue, so by the time the next block needs
  // work it is usually already there and the caller-facing wait drops to ~0.
  // The cache is THRESHOLD-AWARE: receive blocks are allowed ~64× cheaper work
  // than sends, and a receive sweep that precomputed send-grade work for every
  // interior block would hog the work server for seconds — exactly when a
  // burst of customer payments needs it. So the sweep precomputes receive-grade
  // work between its own blocks (near-instant) and send-grade only for the
  // frontier a send might grow next. Send-grade work satisfies any block;
  // receive-grade work never satisfies a send.
  const atLeast = (have, need) => BigInt("0x" + have) >= BigInt("0x" + need);
  const workCache = new Map(); // frontier hash -> { threshold, promise }
  function precomputeWork(frontier, threshold = SEND_WORK_THRESHOLD) {
    const existing = workCache.get(frontier);
    if (existing && atLeast(existing.threshold, threshold)) return; // already as strong or stronger
    if (!existing && workCache.size >= 8) workCache.clear(); // superseded frontiers; only the newest matters
    const promise = remoteWork(frontier, threshold).then((w) => {
      // don't cache failure (the live path retries + has local CPU) — but only
      // evict our own entry; a concurrent upgrade may have replaced it
      if (w == null && workCache.get(frontier)?.promise === promise) workCache.delete(frontier);
      return w;
    });
    workCache.set(frontier, { threshold, promise });
  }

  async function workFor(frontier, threshold) {
    const cached = workCache.get(frontier);
    if (cached && atLeast(cached.threshold, threshold)) {
      const w = await cached.promise;
      workCache.delete(frontier); // single-use: the frontier advances once this block publishes
      if (w != null) return w;
    } else if (cached) {
      workCache.delete(frontier); // cached at a weaker threshold than this block needs
    }
    const w = await remoteWork(frontier, threshold);
    if (w != null) return w;
    if (!localWork) {
      // Local CPU work runs on the main thread — in serve mode a send-difficulty
      // grind (minutes) would freeze the whole HTTP server, so operators with
      // dependable remote work sources turn it off and let the send fail cleanly
      // (a failed payment is refused up front; a failed refund/payout send stays
      // in the wallet and the next settle's pocket/queue picks the balance up).
      throw new Error("every remote work source failed and local CPU work is disabled (--no-local-work)");
    }
    log("computing work locally, this can take a while");
    return computeWork(frontier, { workThreshold: threshold });
  }

  /**
   * Pocket everything receivable. NanoGPT invoices charge the *maximum* a call
   * could cost and refund the difference as a Nano send back to this wallet —
   * without receiving those blocks the refunds never rejoin the spendable
   * balance and the wallet drains far faster than the calls actually cost.
   * Best-effort by design: a receive failure logs and moves on, never blocks
   * the payment that triggered it. Off the payment hot path — payments only
   * pocket when the bare balance can't cover the invoice; otherwise refunds
   * are swept by a queued housekeeping pass.
   *
   * `stopEarly(state)`, checked between blocks (after at least one), ends the
   * pass with whatever has been pocketed so far — housekeeping passes use it to
   * yield to a queued URGENT payment (a sweep of 50 must never make a paying
   * customer wait out 50 publishes), and a short-balance payment uses it to
   * stop the moment the invoice is covered. Whatever is left stays safely
   * receivable for the next pass.
   */
  async function pocketReceivables(fresh = false, stopEarly = null) {
    const request = { action: "receivable", account: address, count: "50", threshold: "1", include_only_confirmed: "true" };
    let state, receivable;
    if (readPool) {
      if (checkpointStore) {
        await qualifyRestartFloor();
        checkpointStore.assertCurrent();
      }
      try {
        const window = await readPool.readReceivableState(request);
        state = parsedAccountState(window.info);
        receivable = window.receivable;
        chain = state; checkedAt = now();
      } catch {
        // A failed sweep must still allow a send from funds that a separate
        // account-only read proves are already spendable.
        return currentState(fresh);
      }
    } else {
      state = await currentState(fresh);
      try { receivable = await rpc(request); }
      catch { return state; }
    }
    const blocks = receivable.blocks && typeof receivable.blocks === "object" ? Object.entries(receivable.blocks) : [];
    let pocketed = 0;
    for (let i = 0; i < blocks.length; i++) {
      const [sendHash, v] = blocks[i];
      const amountRaw = typeof v === "object" && v !== null ? v.amount : v; // nodes return "raw" or {amount, source}
      if (!/^[0-9A-F]{64}$/i.test(sendHash) || !/^\d+$/.test(String(amountRaw || ""))) continue;
      if (pocketed > 0 && stopEarly && stopEarly(state)) break;
      try {
        const work = await workFor(state.frontier, RECEIVE_WORK_THRESHOLD);
        assertWriter();
        const { hash, block } = createBlock(secretKey, {
          work,
          previous: state.frontier,
          representative: state.representative,
          balance: (state.balance + BigInt(amountRaw)).toString(),
          link: sendHash,
        });
        block.account = address;
        delete block.link_as_account; // link is a block hash here, not an account
        // next block's work computes while this one publishes — receive-grade
        // between receives, send-grade for the frontier a send might grow next
        precomputeWork(hash, i < blocks.length - 1 ? RECEIVE_WORK_THRESHOLD : SEND_WORK_THRESHOLD);
        await rpc({ action: "process", json_block: "true", subtype: "receive", block });
        state = advanced(state, hash, state.balance + BigInt(amountRaw));
        pocketed++;
        log(`x402: received ${rawToXno(amountRaw)} XNO (refund/deposit ${sendHash.slice(0, 8)}…, block ${hash})`);
      } catch (e) {
        log(`receive of ${sendHash.slice(0, 8)}… failed (${e.message}) — continuing with current balance`);
        chain = null; // the publish may have half-landed; refetch before the next block
        return state;
      }
    }
    // The pass may have ended mid-list (yield, stop, skips) with only
    // receive-grade work in flight — upgrade the frontier to send-grade so the
    // block that preempted us (usually a customer's payment) finds warm work.
    precomputeWork(state.frontier, SEND_WORK_THRESHOLD);
    return state;
  }

  /**
   * Recover from a transport failure while publishing a send: the response was
   * lost, so the node may or may not have the block. The same signed block is
   * idempotent (same previous), so check the frontier and republish if it
   * didn't land. Returns true once the block is known to be on the account.
   */
  async function settleAfterTransportError(hash, block, publishOptions) {
    for (let i = 1; i <= 3; i++) {
      await new Promise((r) => setTimeout(r, 1500 * i));
      try {
        const info = await rpc({ action: "account_info", account: address });
        if (info.frontier === hash) return true; // first publish did land, only the response was lost
        await rpc({ action: "process", json_block: "true", subtype: "send", block }, rpcBases, publishOptions);
        return true;
      } catch (e) {
        if (e instanceof FundingError) throw e;
        log(`republish attempt ${i} failed (${e.message})`);
      }
    }
    return false;
  }

  /**
   * Build, sign, and publish one send block from a known state. Handles the
   * lost-response republish and the one stale-frontier rebuild. Returns the
   * block hash. `describe` labels the log line ("paid", "refunded", …).
   */
  async function prepareSend(state, to, amount) {
    if (typeof amount !== "bigint" || amount <= 0n) throw new Error("Nano transfer amount must be positive");
    if (amount > state.balance) throw new Error("insufficient Nano wallet balance for transfer");
    const work = await workFor(state.frontier, SEND_WORK_THRESHOLD);
    assertWriter();
    const prepared = createBlock(secretKey, {
      work, previous: state.frontier, representative: state.representative,
      balance: (state.balance - amount).toString(), link: to,
    });
    prepared.block.account = address;
    prepared.block.link_as_account = to;
    return prepared;
  }

  function assertTransferUnclaimed(hash, transferId) {
    if (nanoTransferClaimed(hash, transferId)) {
      throw new FundingError("NANO_TRANSFER_ALREADY_CLAIMED", "Another obligation already claims this Nano transfer");
    }
  }

  async function sendFrom(state, to, amount, checkBalance, describe = "sent", extra = "") {
    const insufficient = () => new Error(
      `insufficient wallet balance: send is ${rawToXno(amount)} XNO` +
      ` but ${address} holds ${rawToXno(state.balance)} XNO — top up the wallet to continue`);
    if (amount > state.balance) throw insufficient();
    const publishOptions = { beforePublish: () => checkBalance(state.balance) };
    for (let attempt = 0; ; attempt++) {
      const { hash, block } = await prepareSend(state, to, amount);
      assertTransferUnclaimed(hash);
      precomputeWork(hash); // next block's work computes while this one publishes
      try {
        await rpc({ action: "process", json_block: "true", subtype: "send", block }, rpcBases, publishOptions);
      } catch (e) {
        // Lost response mid-publish — dead transport or a fronting proxy's
        // HTTP-5xx: the node may already have the block. Verify, republish
        // the identical block if not, and only then give up.
        if (e.ambiguous) {
          chain = null; // until settled, the frontier is uncertain
          log(`process transport failure (${e.message}) — verifying and republishing`);
          if (await settleAfterTransportError(hash, block, publishOptions)) { /* landed */ }
          else throw e;
        }
        // Public RPC proxies (rpc.nano.to) can serve a cached account_info for a
        // few seconds after a block lands, so the first build may sit on a stale
        // frontier. One refetch-and-rebuild covers it; a second bounce is real.
        else if (attempt === 0 && /fork|gap previous|old block|invalid block balance/i.test(e.message)) {
          log(`send bounced (${e.message}) — refetching frontier and retrying once`);
          state = await currentState(true);
          if (amount > state.balance) throw insufficient();
          checkBalance(state.balance);
          continue;
        }
        // Anything else is ambiguous — an HTTP-5xx from a fronting proxy can
        // mean the node accepted the block and the response died. Drop the
        // cache so the next send rebuilds from the node's own frontier.
        else { chain = null; throw e; }
      }
      advanced(state, hash, state.balance - amount);
      log(`x402: ${describe} ${rawToXno(amount)} XNO${extra} to ${to} (block ${hash})`);
      return hash;
    }
  }

  /**
   * Publish a journaled send. Confirmation of a DIFFERENT successor proves
   * this block cannot land, and is the only condition allowing a replacement.
   * Nano RPC block_info exposes successor (v23+) and confirmed (v19+):
   * https://docs.nano.org/commands/rpc-protocol/#block_info
   */
  async function publishOnce(prepared, beforePublish) {
    const { hash, block } = prepared;
    let error;
    try { await rpc({ action: "process", json_block: "true", subtype: "send", block }, rpcBases, { beforePublish }); }
    catch (e) { error = e; }
    chain = null; // Other jobs must read the actual frontier after this replay.
    try {
      const info = await rpc({ action: "block_info", hash, json_block: "true" });
      if (info.confirmed === "true" || info.confirmed === true) return hash;
      throw new Error("Nano payout is awaiting confirmation");
    } catch (e) {
      if (!e.authoritative || !/block not found|unknown block/i.test(e.message)) throw e;
      // A negative lookup alone is never sufficient to sign a second payment.
      const prev = await rpc({ action: "block_info", hash: block.previous, json_block: "true" });
      if (/^[0-9A-F]{64}$/i.test(prev.successor || "") && !/^0+$/.test(prev.successor) && prev.successor.toUpperCase() !== hash.toUpperCase()) {
        const successor = await rpc({ action: "block_info", hash: prev.successor, json_block: "true" });
        const next = typeof successor.contents === "string" ? JSON.parse(successor.contents) : successor.contents;
        if ((successor.confirmed === "true" || successor.confirmed === true) && next?.type === "state"
          && next.account?.replace(/^xrb_/, "nano_") === address.replace(/^xrb_/, "nano_")
          && next.previous?.toUpperCase() === block.previous.toUpperCase()
          && hashBlock(next).toUpperCase() === prev.successor.toUpperCase()) return null;
      }
      throw error || e;
    }
  }

  /*
   * The addresses this wallet paid provider invoices to (x402 payTo), newest
   * last. NanoGPT sends an invoice's unused amount back to this wallet, which
   * on a --charge-usd server is also the address callers pay their quotes to:
   * the gate reads a send from one of these as the provider's refund, never as
   * a caller's payment (src/gate.mjs). In memory only; the gate keeps its own
   * copy across restarts. At most PROVIDER_PAYEES_MAX, the oldest dropped: a
   * listener hears each one as it is paid; these are for one that joins later.
   */
  const PROVIDER_PAYEES_MAX = 1024;
  const providerPayees = new Set();
  const payeeListeners = new Set();
  function noteProviderPayee(to) {
    if (providerPayees.has(to)) return;
    providerPayees.add(to);
    if (providerPayees.size > PROVIDER_PAYEES_MAX) providerPayees.delete(providerPayees.values().next().value);
    for (const listener of payeeListeners) {
      try { listener(to); } catch { /* a listener cannot stop a payment */ }
    }
  }

  async function paySend(invoice, scope) {
    if (!/^\d{1,39}$/.test(String(invoice.amountRaw || "")) || BigInt(invoice.amountRaw) <= 0n) {
      throw new Error("x402 invoice has no usable Nano amount — refusing to pay");
    }
    if (!checkAddress(String(invoice.payTo || ""))) {
      throw new Error(`x402 invoice payTo is not a valid Nano address: ${invoice.payTo}`);
    }
    if (invoice.amountUsd != null && !(typeof invoice.amountUsd === "number" && Number.isFinite(invoice.amountUsd) && invoice.amountUsd >= 0)) {
      throw new Error("x402 invoice has an invalid USD amount — refusing to pay");
    }
    if (maxUsd != null && !(invoice.amountUsd > 0)) throw new Error("x402 invoice needs a positive USD amount to enforce the --max-usd cap");
    if (maxUsd != null && invoice.amountUsd > maxUsd) {
      throw new Error(
        `x402 invoice is $${invoice.amountUsd.toFixed(4)}, over the --max-usd cap of $${maxUsd} — ` +
        "raise the cap to allow calls this expensive (invoices are priced at the call's maximum; " +
        "unused amount is refunded)");
    }

    const amount = BigInt(invoice.amountRaw);
    // Hot path: send straight off the locally-tracked state. Receivables are
    // only pulled in when the bare balance can't cover the invoice (refunds
    // and deposits waiting to be pocketed usually can) — and only until it can:
    // the caller is waiting, the rest sweeps later.
    let state = await currentState();
    if (funding.requiredForPayment(scope, amount) > state.balance) {
      state = await pocketReceivables(true, s => funding.requiredForPayment(scope, amount) <= s.balance);
    }
    if (amount > state.balance) {
      throw new Error(
        `insufficient wallet balance: invoice is ${rawToXno(amount)} XNO` +
        (invoice.amountUsd != null ? ` (~$${invoice.amountUsd.toFixed(4)})` : "") +
        ` but ${address} holds ${rawToXno(state.balance)} XNO — top up the wallet to continue`);
    }
    const checkBalance = funding.authorize(scope, invoice, state.balance);
    // Before the send goes out: the provider's refund of this invoice comes back from this address.
    noteProviderPayee(invoice.payTo);
    await sendFrom(state, invoice.payTo, amount, checkBalance, "paid",
      invoice.amountUsd != null ? ` (~$${invoice.amountUsd.toFixed(4)})` : "");
  }

  /*
   * One queue serializes every block publish (single account = single chain),
   * priority-ordered: payments are URGENT — a caller's tool run is blocked on
   * them — and jump ahead of queued housekeeping (change, payouts, refunds,
   * receivable sweeps). The queue survives failures: a rejected link must not
   * wedge later payments.
   */
  const URGENT = 0, HOUSEKEEPING = 1;
  const tasks = [];
  let draining = false;
  // A customer's payment is queued RIGHT NOW — running housekeeping passes
  // check this between blocks and hand the chain over instead of finishing.
  const urgentWaiting = () => tasks.length > 0 && tasks[0].priority === URGENT;
  function enqueue(fn, priority = HOUSEKEEPING, tracked = true) {
    return new Promise((resolve, reject) => {
      const execute = () => { assertWriter(); return fn(); };
      // Capture the ENQUEUER's admission context before the queue yields or
      // another request drains it. Writer failures also release this scope.
      const scheduled = tracked && maintenance ? maintenance.capture(execute, "wallet") : execute;
      const task = { fn: scheduled, priority, resolve, reject };
      const at = priority === URGENT ? tasks.findIndex((t) => t.priority !== URGENT) : -1;
      if (at === -1) tasks.push(task); else tasks.splice(at, 0, task);
      if (!draining) drain();
    });
  }
  async function drain() {
    draining = true;
    while (tasks.length) {
      const t = tasks.shift();
      try { t.resolve(await t.fn()); } catch (e) { t.reject(e); }
    }
    draining = false;
  }

  // After each successful payment, sweep receivables once the queue is quiet —
  // NanoGPT's max-cost refunds rejoin the balance without ever costing a
  // waiting caller anything. Deduped: one queued sweep at a time.
  let sweepQueued = false;
  function queueSweep() {
    if (sweepQueued) return;
    sweepQueued = true;
    enqueue(() => { sweepQueued = false; return pocketReceivables(false, urgentWaiting); }).catch(() => { sweepQueued = false; });
  }
  const funding = createRunFunding({
    serial: fn => enqueue(fn, URGENT),
    liabilitiesRaw: fundingLiabilities,
    requireScope: requireFunding,
    balance: async required => {
      let state = await currentState();
      if (state.balance < required) state = await pocketReceivables(true, s => s.balance >= required);
      return state.balance;
    },
  });
  const payment = (invoice) => {
    // The queue may drain in another caller's async context. Capture HERE,
    // rather than reading AsyncLocalStorage inside a later queued callback.
    const scope = funding.capture();
    const p = enqueue(() => paySend(invoice, scope), URGENT);
    p.then(queueSweep, () => {});
    return p;
  };

  return {
    address,
    payment,
    /**
     * Low-level operations for co-owners of this account (the --charge gate):
     * everything that publishes blocks goes through the same queue as payments,
     * so two writers never race on the frontier — at housekeeping priority, so
     * a change-send never delays a caller's payment. `transfer` pockets
     * receivables first — a refund's source funds usually ARE a pending
     * receivable.
     */
    ops: {
      rpc,
      ...(readPool && { readPaymentWindow: async options => {
        if (checkpointStore) await qualifyRestartFloor();
        return readPool.readPaymentWindow(options);
      } }),
      withFunding: maintenance ? (terms, execute) => maintenance.run(() => funding.run(terms, execute)) : funding.run,
      authorizeBackup: funding.authorizeBackup,
      // The invoices the current funded run drew (run-funding.mjs): the exact-1 meter's billing evidence.
      fundingDebited: funding.debited,
      // The invoices the current funded run's budget refused (run-funding.mjs): the run stopped at its quote's limit.
      fundingOverBudget: funding.overBudget,
      // Of those, the ones whose dollar figure fitted the budget but whose XNO did not: the rate fell since the quote.
      fundingRateMoved: funding.rateMoved,
      /**
       * Calls `listener(address)` with every address this wallet has paid a provider
       * invoice to, now and as each new one is paid (before its send goes out).
       * Returns the function that stops it. A send from such an address is that
       * provider's refund to this wallet.
       */
      providerPayees: (listener) => {
        payeeListeners.add(listener);
        for (const to of providerPayees) {
          try { listener(to); } catch { /* as above */ }
        }
        return () => payeeListeners.delete(listener);
      },
      fundingStatus: funding.snapshot,
      fundingReadStatus: readPool?.status,
      checkpoint: () => readPool?.status().checkpoint ?? null,
      loadRestartCheckpoint: async permit => {
        if (!checkpointStore) return;
        if (restartFloors !== null) throw new Error("The Nano wallet checkpoint is already loaded");
        const saved = checkpointStore.load({ allowNew: !!permit });
        restartFloors = saved ? [saved] : [];
        if (permit && (permit.head.hash !== saved?.head.hash || permit.head.blockCount !== saved.head.blockCount)) restartFloors.push(permit);
        // A controlled handoff requires verified initialization. A restarted
        // process retries its saved floor on wallet reads and publishes.
        if (permit) await qualifyRestartFloor();
      },
      verifyCheckpoint: checkpoint => enqueue(async () => {
        if (!readPool) throw Error("Nano wallet checkpoint verification requires the read guard");
        await readPool.verifyCheckpoint(checkpoint);
      }, HOUSEKEEPING, false),
      fundingReport: () => enqueue(async () => {
        const { state, nanoRpc } = await currentState(false, { forFundingReport: true });
        return { ...funding.report(), balanceRaw: state.balance.toString(), protectTransfers,
          ...(nanoRpc && { nanoRpc }) };
      }, HOUSEKEEPING, false), // read-only telemetry must not keep drain permanently nonzero
      // The journal callback MUST persist the signed block before returning.
      // Retrying after a lost response or a restart uses the same block hash.
      transferOnce: (to, amountRaw, { prepared = null, onPrepared, liabilityRaw = 0n, fundingRunId = null, transferId, describe = "author payout:" } = {}) => enqueue(async () => {
        if (!checkAddress(String(to || "")) || !/^\d+$/.test(String(amountRaw)) || BigInt(amountRaw) <= 0n || typeof onPrepared !== "function") throw new Error("invalid durable Nano transfer");
        const terms = { amountRaw, liabilityRaw: protectTransfers ? liabilityRaw : 0n, fundingRunId };
        if (prepared) {
          const block = prepared.block;
          if (block?.account !== address || block.link_as_account !== to ||
              block.link?.toUpperCase() !== derivePublicKey(to).toUpperCase() || hashBlock(block) !== prepared.hash) {
            throw new Error("journaled Nano transfer does not match this wallet or recipient");
          }
          assertTransferUnclaimed(prepared.hash, transferId);
          const snapshot = await currentState(true);
          const sent = await publishOnce(prepared, () => {
            if (snapshot.frontier.toUpperCase() !== block.previous.toUpperCase()) {
              throw new Error("Journaled Nano transfer is waiting for its frontier to be reconciled");
            }
            if (snapshot.balance - BigInt(block.balance) !== BigInt(amountRaw)) {
              throw new Error("journaled Nano transfer does not match its amount");
            }
            if (snapshot.balance < funding.requiredForTransfer(terms)) {
              throw new FundingError("FUNDING_INSUFFICIENT", "Shared Nano pool cannot send after reservations and obligations");
            }
          });
          if (sent) return sent;
        }
        const state = await pocketReceivables(false, s => urgentWaiting() && funding.requiredForTransfer(terms) <= s.balance);
        const checkBalance = funding.authorizeTransfer(terms, state.balance);
        prepared = await prepareSend(state, to, BigInt(amountRaw));
        assertTransferUnclaimed(prepared.hash, transferId);
        await onPrepared(prepared);
        precomputeWork(prepared.hash);
        const sent = await publishOnce(prepared, () => checkBalance(state.balance));
        if (!sent) throw new Error("Nano transfer was built on a stale frontier; queued for retry");
        log(`x402: ${describe} ${rawToXno(amountRaw)} XNO to ${to} (block ${sent})`);
        return sent;
      }),
      transfer: (to, amountRaw, describe = "sent", { liabilityRaw = 0n, fundingRunId = null } = {}) => enqueue(async () => {
        if (!checkAddress(String(to || ""))) throw new Error(`not a valid Nano address: ${to}`);
        // sweep first (a refund's source funds usually ARE a pending receivable),
        // but yield to a waiting payment once this send itself is covered
        const terms = { amountRaw, liabilityRaw: protectTransfers ? liabilityRaw : 0n, fundingRunId };
        const state = await pocketReceivables(false, s => urgentWaiting() && funding.requiredForTransfer(terms) <= s.balance);
        const checkBalance = funding.authorizeTransfer(terms, state.balance);
        return sendFrom(state, to, BigInt(amountRaw), checkBalance, describe);
      }),
      pocket: () => enqueue(() => pocketReceivables(false, urgentWaiting)),
      /**
       * Kick off work precompute for the current frontier so the first block of
       * the session doesn't wait on work generation. Best-effort and off the
       * queue — meant for long-lived serve mode at boot, not per-session stdio
       * (a session that never pays would burn one work per boot for nothing).
       */
      prewarm: () => accountState()
        .then((s) => precomputeWork(s.frontier))
        .catch((e) => log(`work prewarm skipped (${e.message})`)),
    },
  };
}
