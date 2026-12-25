/**
 * Minimal NEAR JSON-RPC client. fetch is injected, so tests run offline.
 *
 * Integers are parsed exactly: NEAR returns some values (block
 * `header.timestamp`, nonces on long-lived keys) as JSON numbers above 2^53;
 * those come back as exact decimal strings instead of rounded floats.
 *
 * Errors are NearError with:
 *   RPC_HTTP         non-2xx without a JSON-RPC error body, a network failure, or a
 *                    rate limit (HTTP 429 or JSON-RPC code -429; `data.status` is 429)
 *   RPC_TIMEOUT      the request took longer than timeoutMs
 *   RPC_BAD_RESPONSE unparsable body, wrong envelope id, no result
 *   <cause name>     the JSON-RPC error's cause name verbatim (UNKNOWN_TRANSACTION,
 *                    TIMEOUT_ERROR, INVALID_TRANSACTION, PARSE_ERROR, ...). `data`
 *                    is the whole JSON-RPC error object.
 *   QUERY_ERROR      a `query` result that carries an `error` string (an access
 *                    key that does not exist is reported this way, with HTTP 200)
 *
 * NEAR RPC nodes send some JSON-RPC errors with a non-2xx status (PARSE_ERROR
 * with 400, a `tx` wait that hit the server's limit as TIMEOUT_ERROR with 408).
 * Those are mapped by their cause like any other JSON-RPC error.
 */
import { NearError } from "./errors.mjs";
import { assertFreshBlock, assertFreshStatus, assertFreshTime, MAX_CLOCK_SKEW_MS, nearBlockIdentity } from "./freshness.mjs";
import { isNearAccountId } from "./account.mjs";
import { base58Decode } from "./base58.mjs";
import { readBoundedText } from "../bounded-response.mjs";
import { rpcRetryAfterMs } from "../rpc-backoff.mjs";

export function parseRpcJson(text) {
  return JSON.parse(text, (key, value, ctx) => {
    if (typeof value === "number" && !Number.isSafeInteger(value) && typeof ctx?.source === "string" && /^-?\d+$/.test(ctx.source)) {
      return ctx.source;
    }
    return value;
  });
}

function rpcError(error) {
  const code = (typeof error?.cause?.name === "string" && error.cause.name) || (typeof error?.name === "string" && error.name) || "RPC_ERROR";
  let message;
  if (typeof error?.data === "string") message = error.data;
  else if (error?.data !== undefined) message = JSON.stringify(error.data);
  else message = typeof error?.message === "string" ? error.message : "RPC error";
  return new NearError(code, message, { data: error });
}

function isNearHash(value) {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) return false;
  try { base58Decode(value, 32); return true; } catch { return false; }
}

export function requireNearAccountChanges(result, blockHash, accounts) {
  if (result?.block_hash !== blockHash || !Array.isArray(result?.changes)) {
    throw new NearError("RPC_BAD_RESPONSE", "NEAR watcher received changes for a different block");
  }
  for (const row of result.changes) {
    const account = row?.change?.account_id, cause = row?.cause;
    if (!isNearAccountId(account) || typeof cause?.type !== "string"
        || (accounts.includes(account) && cause.type === "receipt_processing" && !isNearHash(cause.receipt_hash))) {
      throw new NearError("RPC_BAD_RESPONSE", "NEAR watcher received malformed account changes");
    }
  }
  return result;
}

export function requireNearReceiptTransaction(result) {
  if (!isNearHash(result?.transaction_hash) || !isNearAccountId(result?.sender_account_id)) {
    throw new NearError("RPC_BAD_RESPONSE", "NEAR watcher could not resolve a receipt's transaction");
  }
  return result;
}

const isAnchoredAccountChanges = (method, params) => method === "EXPERIMENTAL_changes"
  && params?.changes_type === "account_changes" && typeof params.block_id === "string" && Array.isArray(params.account_ids);

export function createNearRpc({ url, fetch = globalThis.fetch, timeoutMs = 10_000, now = Date.now } = {}) {
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new TypeError("createNearRpc needs an http(s) url");
  if (typeof fetch !== "function") throw new TypeError("createNearRpc needs a fetch function");
  let seq = 0;

  async function call(method, params, { timeoutMs: perCall } = {}) {
    const id = `nanoodle-${++seq}`;
    const ms = perCall ?? timeoutMs;
    const signal = AbortSignal.timeout(ms);
    let res;
    let text;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal,
        redirect: "error",
      });
      text = await readBoundedText(res, 8 * 1024 * 1024, signal);
    } catch (cause) {
      if (res?.status === 429) text = "";
      else if (cause?.name === "TimeoutError" || cause?.name === "AbortError") {
        throw new NearError("RPC_TIMEOUT", `NEAR RPC ${method} timed out after ${ms} ms`, { cause });
      } else if (res) {
        // An interrupted or oversized answer after submission is ambiguous.
        throw new NearError("RPC_BAD_RESPONSE", `NEAR RPC ${method} response could not be read`, { cause });
      } else throw new NearError("RPC_HTTP", `NEAR RPC ${method} request failed`, { cause });
    }
    let body = null;
    try {
      body = parseRpcJson(text);
    } catch {
      body = null;
    }
    const envelope = body && typeof body === "object" && !Array.isArray(body) ? body : null;
    // Public RPCs rate-limit with HTTP 429 and/or a JSON-RPC error with code -429.
    // Either way it is a transport condition ("ask again, or ask another node"), not an answer.
    if (res.status === 429 || envelope?.error?.code === -429) {
      const retryAfterMs = rpcRetryAfterMs({ header: res.headers?.get?.("retry-after"),
        body: envelope?.error?.data?.retry_after ?? envelope?.retry_after, now: now() });
      throw new NearError("RPC_HTTP", `NEAR RPC ${method} was rate limited`, { data: { status: 429, retryAfterMs } });
    }
    if (!res.ok) {
      if (envelope?.error && envelope.id === id) throw rpcError(envelope.error);
      throw new NearError("RPC_HTTP", `NEAR RPC ${method} answered HTTP ${res.status}`, { data: { status: res.status } });
    }
    if (!envelope) throw new NearError("RPC_BAD_RESPONSE", `NEAR RPC ${method} returned an unparsable body`);
    if (envelope.id !== id) throw new NearError("RPC_BAD_RESPONSE", `NEAR RPC ${method} answered a different request id`);
    if (envelope.error) throw rpcError(envelope.error);
    if (!Object.hasOwn(envelope, "result") || envelope.result === null || typeof envelope.result !== "object") {
      throw new NearError("RPC_BAD_RESPONSE", `NEAR RPC ${method} returned no result`);
    }
    const result = envelope.result;
    if (method === "query" && typeof result.error === "string") {
      throw new NearError("QUERY_ERROR", result.error, { data: result });
    }
    if (method === "block" && typeof params?.block_id === "string" && result?.header?.hash !== params.block_id) {
      throw new NearError("RPC_BAD_RESPONSE", "NEAR RPC returned a different historical block");
    }
    if (isAnchoredAccountChanges(method, params)) requireNearAccountChanges(result, params.block_id, params.account_ids);
    if (method === "EXPERIMENTAL_receipt_to_tx") requireNearReceiptTransaction(result);
    return result;
  }

  return { url, call, ...methods(call) };
}

/** The typed helpers every client shares, built over a `call(method, params, opts)`. */
function methods(call) {
  return {
    status() {
      return call("status", []);
    },
    block(ref) {
      const id = ref?.blockId;
      if (typeof id === "string" || (Number.isSafeInteger(id) && id >= 0)) return call("block", { block_id: id });
      if (ref && typeof ref.finality === "string") return call("block", { finality: ref.finality });
      throw new TypeError("block() needs { finality } or { blockId }");
    },
    txStatus({ txHash, senderId, waitUntil = "FINAL", timeoutMs: perCall, receiptDiscovered = false } = {}) {
      return call("tx", { tx_hash: txHash, sender_account_id: senderId, wait_until: waitUntil },
        { timeoutMs: perCall, receiptDiscovered });
    },
    viewAccessKey({ accountId, publicKey }) {
      return call("query", { request_type: "view_access_key", finality: "final", account_id: accountId, public_key: publicKey });
    },
    sendTx(signedTxBase64, waitUntil = "INCLUDED_FINAL", { timeoutMs: perCall } = {}) {
      return call("send_tx", { signed_tx_base64: signedTxBase64, wait_until: waitUntil }, { timeoutMs: perCall });
    },
  };
}

/** "a, b ,c" or ["a","b"] → ["a","b","c"], duplicates removed, order kept. */
export function parseRpcUrls(value) {
  const list = (Array.isArray(value) ? value : String(value ?? "").split(",")).map((u) => String(u).trim()).filter(Boolean);
  return [...new Set(list)];
}

const TRANSPORT_CODES = new Set(["RPC_HTTP", "RPC_TIMEOUT", "RPC_BAD_RESPONSE", "RPC_STALE", "RPC_SYNCING"]);
const RECOVERABLE_READS = new Set(["status", "block", "query", "gas_price", "EXPERIMENTAL_protocol_config",
  "EXPERIMENTAL_changes", "EXPERIMENTAL_receipt_to_tx"]);
// One bad backend behind a provider's load balancer. The provider itself is
// usually fine on the next request, so this is not treated like an outage.
const BLIP_REST_MS = 3_000;
const BLIP_RETRY_MS = 500;
// An endpoint answered, but not with this chain's current state.
const chainDoubt = (error) => error?.code === "RPC_BAD_RESPONSE" || error?.code === "RPC_STALE";
const isServerBlip = (error) => error?.code === "RPC_ERROR" || (error?.code === "RPC_HTTP" && error.data?.status >= 500);
const RECEIPT_LOOKUP_NODE_ERRORS = new Set(["UNKNOWN_RECEIPT", "UNSUPPORTED", "OUTCOMES_NOT_STORED",
  "DEPTH_EXCEEDED", "BUDGET_EXCEEDED", "INTERNAL_ERROR"]);
const ACCOUNT_CHANGES_NODE_ERRORS = new Set(["UNKNOWN_BLOCK", "NOT_SYNCED_YET", "SHARD_NOT_APPLIED", "INTERNAL_ERROR"]);

function discoveryReadCanFailOver(method, params, error) {
  const missingMethod = error?.code === "METHOD_NOT_FOUND" || error?.data?.code === -32601;
  if (method === "EXPERIMENTAL_receipt_to_tx") return missingMethod || RECEIPT_LOOKUP_NODE_ERRORS.has(error?.code);
  if (isAnchoredAccountChanges(method, params)) return missingMethod || ACCOUNT_CHANGES_NODE_ERRORS.has(error?.code);
  // A missing numeric height may be a skipped block. A missing known hash
  // can come from a provider with a shorter history than its peer.
  return method === "block" && typeof params?.block_id === "string" && error?.code === "UNKNOWN_BLOCK";
}

function isTransactionHistoryRead(method, params) {
  return method === "tx" && typeof params?.tx_hash === "string"
    && typeof params.sender_account_id === "string" && !Object.hasOwn(params, "signed_tx_base64");
}

/**
 * The same client over several endpoints, tried in order with failover.
 *
 * Verification and the shared finalized-block payment watcher use this pool.
 * No node or external indexer is required. An additional endpoint covers the
 * first being down or rate limiting.
 *
 *  - A call moves to the next endpoint on transport or node-health failures.
 *    Unnamed server errors also allow failover on watcher and funding reads.
 *    An already discovered finalized receipt can use another peer's history.
 *    Configured archival peers also allow an exact transaction lookup past a
 *    regular peer's history miss. Archive lookups request the current outcome
 *    immediately and require a FINAL response.
 *    Node-local discovery misses and missing historical hashes can fail over.
 *  - Once attempted, `send_tx` moves on only for RPC_HTTP. Preflight health
 *    failures may move on before any bytes are broadcast. Signed bytes are identical on
 *    every endpoint, so a second submission is the same transaction, never a
 *    second transfer; a timeout is left to the caller, which resolves it by hash.
 *  - An endpoint that failed rests for `cooldownMs`, then is tried again in its
 *    place, so a dead first entry does not slow every call. A rate limit
 *    excludes the endpoint even if its peers also fail, honoring Retry-After.
 *  - An unnamed server error or HTTP 5xx rests the endpoint for a few seconds,
 *    doubling up to `cooldownMs` while it keeps happening. A long first rest
 *    would push all traffic onto the next provider and spend its (often small)
 *    request allowance. If a read then has no endpoint left, those endpoints
 *    are asked once more after a short pause. Broadcasts and transaction
 *    lookups never get this extra round.
 *  - A read that fails everywhere reports a wrong or stale answer over a mere
 *    outage, whichever came last. The watcher closes quotes at once on the
 *    first and tolerates the second briefly, so one must not hide the other.
 *  - With `chainId`, an endpoint's network is rechecked every `recheckMs`.
 *    One on another network is dropped for good: a testnet node must
 *    never vouch for a mainnet payment.
 *  - Hosted callers enable `maxHeadAgeMs`: syncing/stale status or latest blocks
 *    fail over before authorizing work. A replacement endpoint verifies the
 *    last accepted finalized block before it is used for reads or submission.
 *    Historical blocks remain readable.
 *
 * Every endpoint is equally trusted for finality; list only ones you trust.
 */
export function createNearRpcPool({ urls, archiveUrls, chainId = null, fetch = globalThis.fetch, timeoutMs = 10_000, cooldownMs = 30_000, minIntervalMs = 0, recheckMs = 30_000, maxHeadAgeMs = null, maxClockSkewMs = MAX_CLOCK_SKEW_MS, now = Date.now, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), log = () => {} } = {}) {
  const list = parseRpcUrls(urls);
  const archive = parseRpcUrls(archiveUrls).filter(url => !list.includes(url));
  if (!list.length) throw new TypeError("createNearRpcPool needs at least one url");
  if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0 || minIntervalMs > 60_000) throw new TypeError("minIntervalMs must be between 0 and 60000");
  if (!Number.isSafeInteger(recheckMs) || recheckMs < 0 || recheckMs > 60_000) throw new TypeError("recheckMs must be between 0 and 60000");
  if (maxHeadAgeMs !== null && (!Number.isSafeInteger(maxHeadAgeMs) || maxHeadAgeMs <= 0)) throw new TypeError("maxHeadAgeMs must be a positive integer or null");
  if (!Number.isSafeInteger(maxClockSkewMs) || maxClockSkewMs < 0) throw new TypeError("maxClockSkewMs must be a nonnegative integer");
  if (!Number.isSafeInteger(cooldownMs) || cooldownMs < 0) throw new TypeError("cooldownMs must be a nonnegative integer");
  const endpoint = (url, archiveOnly) => ({ url, archiveOnly, client: createNearRpc({ url, fetch, timeoutMs, now }),
    checkedAt: null, headAt: null, checking: null, finalAnchor: null, finalChecking: null, wrongChain: false, downUntil: 0, limitedUntil: 0, blips: 0 });
  const primaryPeers = list.map(url => endpoint(url, false));
  const archivePeers = archive.map(url => endpoint(url, true));
  const host = (url) => { try { return new URL(url).host; } catch { return "rpc"; } };
  let nextStart = 0;
  let latestFinal = null;
  const freshness = () => ({ now: now(), maxHeadAgeMs, maxClockSkewMs });
  function limited(until) {
    return new NearError("RPC_HTTP", "NEAR RPC rate limit is still in effect",
      { data: { status: 429, retryAfterMs: Math.max(0, until - now()) } });
  }
  async function request(ep, method, params, opts, beforeDispatch) {
    if (minIntervalMs) {
      const at = Math.max(now(), nextStart), delay = at - now();
      nextStart = at + minIntervalMs; // reserve before awaiting: concurrent callers share the budget
      if (delay > 0) await pause(delay);
    }
    // A sibling request can report the endpoint while this one is queued.
    if (ep.wrongChain) throw new NearError("RPC_WRONG_NETWORK", "NEAR RPC changed network");
    if (ep.limitedUntil > now()) throw limited(ep.limitedUntil);
    beforeDispatch?.();
    try {
      return await ep.client.call(method, params, opts);
    } catch (error) {
      if (error?.code === "RPC_HTTP" && error.data?.status === 429) {
        ep.limitedUntil = Math.max(ep.limitedUntil, now() + Math.max(cooldownMs, error.data.retryAfterMs ?? 0));
      }
      throw error;
    }
  }

  function markWrong(ep, got) {
    if (!ep.wrongChain) log(`NEAR RPC ${host(ep.url)} is on "${got}", not ${chainId}; it will not be used`);
    ep.wrongChain = true;
  }

  function checkStatus(ep, status) {
    if (chainId && (typeof status?.chain_id !== "string" || !status.chain_id.trim())) {
      throw new NearError("RPC_BAD_RESPONSE", "NEAR RPC status omitted its network");
    }
    if (chainId && status.chain_id !== chainId) {
      markWrong(ep, status.chain_id);
      throw new NearError("RPC_WRONG_NETWORK", "NEAR RPC changed network");
    }
    if (maxHeadAgeMs !== null) ep.headAt = assertFreshStatus(status, freshness());
    ep.checkedAt = now();
  }

  async function ensureChecked(ep) {
    if (!chainId && maxHeadAgeMs === null) return;
    if (ep.checkedAt !== null && now() >= ep.checkedAt && now() - ep.checkedAt < recheckMs) {
      try {
        if (maxHeadAgeMs !== null) assertFreshTime(ep.headAt, freshness());
        return;
      } catch { /* a cached status can expire sooner than the recheck interval */ }
    }
    if (!ep.checking) ep.checking = request(ep, "status", []).then(st => checkStatus(ep, st)).finally(() => { ep.checking = null; });
    await ep.checking;
  }

  async function proveFinalAnchor(ep, anchor) {
    let actual;
    try {
      actual = nearBlockIdentity(await request(ep, "block", { block_id: anchor.height }));
    } catch (error) {
      if (TRANSPORT_CODES.has(error?.code)) throw error;
      throw new NearError("RPC_BAD_RESPONSE", "NEAR RPC could not prove the previous finalized block", { cause: error });
    }
    if (actual.height !== anchor.height || actual.hash !== anchor.hash) {
      throw new NearError("RPC_BAD_RESPONSE", "NEAR RPC disagrees with the previous finalized block");
    }
    if (!ep.finalAnchor || ep.finalAnchor.height <= anchor.height) ep.finalAnchor = anchor;
  }

  async function ensureFinalAnchor(ep) {
    // Coalesce concurrent reads and recheck if another endpoint advanced the
    // checkpoint while the proof was in flight.
    for (let attempt = 0; attempt < 3; attempt++) {
      const anchor = latestFinal;
      if (!anchor || ep.finalAnchor === anchor) return;
      if (ep.finalChecking?.anchor !== anchor) {
        const pending = { anchor, promise: null };
        pending.promise = proveFinalAnchor(ep, anchor).finally(() => {
          if (ep.finalChecking === pending) ep.finalChecking = null;
        });
        ep.finalChecking = pending;
      }
      await ep.finalChecking.promise;
      if (ep.finalAnchor === latestFinal) return;
    }
    throw new NearError("RPC_STALE", "NEAR finalized checkpoint advanced before this endpoint could verify it");
  }

  async function call(method, params, opts) {
    const lookup = isTransactionHistoryRead(method, params);
    const history = lookup || method === "EXPERIMENTAL_receipt_to_tx" || isAnchoredAccountChanges(method, params)
      || (method === "block" && typeof params?.block_id === "string");
    const usable = (history ? [...primaryPeers, ...archivePeers] : primaryPeers).filter(ep => !ep.wrongChain);
    const archiveAvailable = lookup && usable.some(ep => ep.archiveOnly);
    const t = now();
    if (!usable.length) throw new NearError("RPC_WRONG_NETWORK", `no NEAR RPC endpoint is on ${chainId}`);
    const ready = usable.filter(ep => ep.limitedUntil <= t);
    if (!ready.length) throw limited(Math.min(...usable.map(ep => ep.limitedUntil)));
    const order = [...ready.filter(ep => ep.downUntil <= t), ...ready.filter(ep => ep.downUntil > t)];
    let lastErr = null;
    const blipped = [];
    async function* attempts() {
      yield* order;
      if (!blipped.length || chainDoubt(lastErr)) return;
      await pause(BLIP_RETRY_MS);
      yield* blipped.splice(0).filter(ep => ep.limitedUntil <= now());
    }
    for await (const ep of attempts()) {
      if (ep.wrongChain) continue;
      let attempted = false;
      try {
        if (method !== "status") {
          await ensureChecked(ep);
          if (latestFinal && ep.finalAnchor !== latestFinal) await ensureFinalAnchor(ep);
        }
        const archiveTx = ep.archiveOnly && lookup;
        const result = await request(ep, method, archiveTx ? { ...params, wait_until: "NONE" } : params, opts, () => {
          if (method !== "status" && latestFinal && ep.finalAnchor !== latestFinal) {
            throw new NearError("RPC_STALE", "NEAR finalized checkpoint advanced before dispatch");
          }
          attempted = true;
        });
        if (method === "status") checkStatus(ep, result);
        if ((archiveTx || method === "tx" && opts?.receiptDiscovered === true) && result.final_execution_status !== "FINAL") {
          throw new NearError("TX_NOT_FINAL", "NEAR RPC has no finalized outcome for the discovered transaction");
        }
        if (archiveTx && (result.transaction?.hash !== params.tx_hash || result.transaction?.signer_id !== params.sender_account_id)) {
          throw new NearError("RPC_BAD_RESPONSE", "NEAR archive returned a different transaction or signer");
        }
        if (maxHeadAgeMs !== null && method === "block" && params?.finality) {
          assertFreshBlock(result, freshness());
          if (params.finality === "final") {
            const next = nearBlockIdentity(result);
            if (latestFinal && ep.finalAnchor !== latestFinal) await ensureFinalAnchor(ep);
            if (latestFinal) {
              if (ep.finalAnchor !== latestFinal) throw new NearError("RPC_STALE", "NEAR finalized checkpoint advanced before verification");
              if (next.height < latestFinal.height) throw new NearError("RPC_STALE", "NEAR finalized head regressed");
              const sameHeight = next.height === latestFinal.height, sameHash = next.hash === latestFinal.hash;
              if (sameHeight !== sameHash) {
                ep.finalAnchor = null;
                throw new NearError("RPC_BAD_RESPONSE", "NEAR finalized block identity changed");
              }
            }
            if (!latestFinal || next.height > latestFinal.height) latestFinal = next;
            ep.finalAnchor = latestFinal;
          }
        }
        if (ep.downUntil <= t) ep.downUntil = 0;
        ep.blips = 0;
        return result;
      } catch (e) {
        if (e?.code === "RPC_WRONG_NETWORK" && ep.wrongChain) continue;
        if (method === "tx" && attempted && (opts?.receiptDiscovered === true || archiveAvailable)
            && (e?.code === "UNKNOWN_TRANSACTION" || e?.code === "TIMEOUT_ERROR" || e?.code === "TX_NOT_FINAL")) {
          // This peer may lack the historical outcome while its live chain
          // reads remain healthy. A receipt is only a hint to keep looking.
          lastErr = e;
          continue;
        }
        const retry = TRANSPORT_CODES.has(e?.code)
          || discoveryReadCanFailOver(method, params, e)
          || (e?.code === "RPC_ERROR" && (!attempted || RECOVERABLE_READS.has(method)));
        if (!retry || (method === "send_tx" && attempted && e.code !== "RPC_HTTP")) throw e;
        if (!(RECOVERABLE_READS.has(method) && chainDoubt(lastErr) && !chainDoubt(e))) lastErr = e;
        ep.checkedAt = null;
        ep.headAt = null;
        const status = e?.data?.status;
        const blip = isServerBlip(e);
        // Numbers only: a provider's error text is untrusted and stays out of the log.
        const detail = Number.isInteger(status) && status >= 100 && status <= 599 ? ` ${status}`
          : e?.code === "RPC_ERROR" && Number.isSafeInteger(e.data?.code) ? ` ${e.data.code}` : "";
        if (ep.downUntil <= now() && order.length > 1) log(`NEAR RPC ${host(ep.url)} failed (${e.code}${detail}); trying the next endpoint`);
        // Concurrent failures and the extra round below count as one.
        if (!blip) ep.blips = 0;
        else if (ep.blips === 0 || ep.downUntil <= now()) ep.blips++;
        ep.downUntil = Math.max(ep.downUntil, now() + (blip ? Math.min(cooldownMs, BLIP_REST_MS * 2 ** Math.min(ep.blips - 1, 5)) : cooldownMs));
        if (blip && RECOVERABLE_READS.has(method)) blipped.push(ep);
      }
    }
    if (lastErr) throw lastErr;
    throw new NearError("RPC_WRONG_NETWORK", `no NEAR RPC endpoint is on ${chainId}`);
  }

  return { url: list[0], urls: list, call, ...methods(call) };
}
