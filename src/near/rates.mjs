/**
 * Rates for the NEAR rail: NEAR/USD, XNO/USD and the swap rate derived from
 * them, each with its source and timestamp.
 *
 * Callers pay in NEAR; the server pays its model provider (NanoGPT) with an API
 * key or in XNO from its Nano wallet. So in wallet mode the operator is in
 * effect swapping NEAR for XNO. The swap rate here is DERIVED from the two USD
 * rates (xnoPerNear = nearUsd / xnoUsd); no swap venue is queried, and nothing
 * here swaps anything.
 *
 * Sources:
 *   NEAR/USD  static (--near-usd / NEAR_USD), else CoinGecko, Kraken, or CoinPaprika
 *   XNO/USD   static (--xno-usd), else NanoGPT's own x402 invoice pair (the
 *             rate the float is actually spent at, the same probe the Nano
 *             gate uses), else a fresh market price from CoinGecko, Kraken,
 *             or CoinPaprika
 *
 * Refresh: a background timer (refreshMs, unref'd), a lazy refresh when a
 * quote finds a live rate older than ttlMs, and a forced refresh (SIGHUP in
 * the bin, `GET /rates?refresh=1` at most once per forceMinIntervalMs).
 *
 * A live observation must be fresh when accepted. If feeds stop updating,
 * keep the last verified observation, but a new quote locks it only while it
 * is younger than lastKnownMaxAgeMs (30 minutes by default): an older price
 * could undercharge or overcharge by however far the market has moved since.
 * The limit holds for NEAR/USD, which sets the deposit, and for XNO/USD only
 * where it is required (xnoRequired: the server pays its model provider in
 * XNO). On an API-key server XNO/USD stays informational, and a creator payout
 * uses the last verified XNO/USD, as the Market's creator payouts do. Quotes
 * already issued keep the rate they locked. current() is the quote's rate;
 * currentUsdc() applies the limit only when asked for a quote
 * ({ forQuote: true }), so its other readers (the Market's creator payouts and
 * run funding) keep the last verified XNO/USD as before. RATE_UNAVAILABLE
 * means there is no usable observation for a required pair.
 *
 * Swap margin: spreadBps (0-2000) makes every NEAR amount larger by that
 * fraction: the locked pair is { usdNano, yocto: 10^24 * (10000 + bps) / 10000 },
 * exact in BigInt. With 0 the pair is exactly { usdNano, 10^24 }, as before.
 */
import { parseUsdNano, probeX402Pair, x402ProbeUrl } from "../gate.mjs";
import { COINGECKO_RATES_URL, RAW_PER_XNO, LIVE_RATE_MAX_AGE_MS, fetchCoinGeckoRates,
  createMarketRateReader, marketRateFresh, marketRateTimestamp } from "../market-rates.mjs";
import { YOCTO_PER_NEAR } from "./amount.mjs";
import { NearError } from "./errors.mjs";

export { COINGECKO_RATES_URL, RAW_PER_XNO };
export const MAX_SPREAD_BPS = 2000;
/** The oldest last verified observation a new quote may lock during a feed outage. */
export const LAST_KNOWN_RATE_MAX_AGE_MS = 30 * 60_000;
const NANO_PER_USD = 1_000_000_000n;

/** num/den as a decimal string, rounded half-up to `decimals`, trailing zeros trimmed. */
export function ratioDecimal(num, den, decimals = 9) {
  if (typeof num !== "bigint" || typeof den !== "bigint" || den <= 0n || num < 0n) throw new RangeError("ratioDecimal needs bigints, num >= 0, den > 0");
  const scale = 10n ** BigInt(decimals);
  const q = (num * scale * 2n + den) / (2n * den);
  const whole = q / scale;
  const frac = decimals ? (q % scale).toString().padStart(decimals, "0").replace(/0+$/, "") : "";
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/**
 * A refused rate setting, as an error message may repeat it: only when it looks
 * like a plain number ("3,64", "-1", "1.5"). These values come from the
 * environment or an env file that also holds keys, and a SIGHUP reload logs the
 * refusal, so a value pasted on the wrong line (a secret key) is never repeated.
 */
const shownSetting = (v) => {
  const s = String(v);
  return /^[\d.,\s+-]{1,20}$/.test(s) ? `got ${JSON.stringify(s)}` : "the value given is not repeated here because it is not a plain number";
};

/** An integer number of basis points, 0..MAX_SPREAD_BPS. */
export function parseSpreadBps(v) {
  if (v == null || v === "") return 0;
  const s = String(v).trim();
  if (!/^\d{1,5}$/.test(s) || Number(s) > MAX_SPREAD_BPS) {
    throw new NearError("BAD_RATE", `the swap spread must be a whole number of basis points from 0 to ${MAX_SPREAD_BPS}; ${shownSetting(v)}`);
  }
  return Number(s);
}

/** The NEAR/USD pair NEAR amounts are computed at: worse for the caller by spreadBps. */
export function spreadPair(usdNano, spreadBps = 0) {
  return { usdNano, yocto: (YOCTO_PER_NEAR * BigInt(10000 + spreadBps)) / 10000n };
}

/** "150" bps → "1.5" (percent). */
export const bpsPercent = (bps) => ratioDecimal(BigInt(bps), 100n, 2);

function positiveUsd(text, what) {
  let nano;
  try { nano = parseUsdNano(typeof text === "string" ? text.trim() : text); } catch { nano = 0n; }
  if (nano <= 0n) throw new NearError("BAD_RATE", `the ${what} rate must be a positive decimal; ${shownSetting(text)}`);
  return nano;
}

const errText = (e) => String((e && e.message) || e).slice(0, 200);

/**
 * @param {object} [o]
 * @param {string|null} [o.nearUsd]   static NEAR/USD (decimal text); null = live
 * @param {string|null} [o.xnoUsd]    static XNO/USD (decimal text); null = live
 * @param {number|string} [o.spreadBps]  swap margin in basis points (0-2000)
 * @param {boolean} [o.xnoRequired]   the server pays NanoGPT in XNO: no XNO/USD, no quote
 * @param {number} [o.ttlMs]          a live rate older than this is refetched before a quote (60 s)
 * @param {number} [o.maxStaleMs]     maximum age at verification of a new observation (5 min)
 * @param {number} [o.lastKnownMaxAgeMs]  maximum age of the last verified observation a new
 *                                    quote may lock while the feeds are down (30 min); no
 *                                    shorter than maxStaleMs, the age a live price may have
 * @param {number} [o.refreshMs]      background refresh interval; 0 disables the timer (60 s)
 * @param {number} [o.forceMinIntervalMs]  minimum gap between forced refreshes from HTTP (15 s)
 */
export function createNearRates({
  nearUsd = null,
  xnoUsd = null,
  spreadBps = 0,
  xnoRequired = false,
  fetch = globalThis.fetch,
  now = Date.now,
  ttlMs = 60_000,
  maxStaleMs = LIVE_RATE_MAX_AGE_MS,
  lastKnownMaxAgeMs = LAST_KNOWN_RATE_MAX_AGE_MS,
  refreshMs = 60_000,
  forceMinIntervalMs = 15_000,
  timeoutMs = 8_000,
  coingeckoUrl = COINGECKO_RATES_URL,
  nanoGptBase = null,
  probeInvoiceRate = true,
  marketRates = null,
  log = () => {},
  setInterval: setIntervalFn = globalThis.setInterval,
  clearInterval: clearIntervalFn = globalThis.clearInterval,
} = {}) {
  if (!Number.isInteger(refreshMs) || refreshMs < 0) throw new TypeError("refreshMs must be a non-negative integer");
  // A live price may already be maxStaleMs old when it is verified, so a shorter
  // limit would promise an age no quote can keep.
  if (!Number.isSafeInteger(lastKnownMaxAgeMs) || lastKnownMaxAgeMs <= 0 || lastKnownMaxAgeMs < maxStaleMs) {
    throw new TypeError("lastKnownMaxAgeMs must be a positive integer no shorter than maxStaleMs");
  }
  const probeUrl = x402ProbeUrl(nanoGptBase);

  let cfg = null; // { nearStatic, xnoStatic, spreadBps }
  let near = null; // { usd, usdNano, source, at, fetchedAt }
  let xno = null; // { usd, pair: { usdNano, raw }, source, at, fetchedAt }
  let nearError = null, xnoError = null;
  let inflight = null;
  let lastRefreshAt = null, lastForcedAt = null;
  let timer = null, nextRefreshAt = null;

  const iso = (ms) => new Date(ms).toISOString();

  function staticNear(text, t) {
    const usd = String(text).trim();
    return { usd, usdNano: positiveUsd(usd, "NEAR/USD"), source: "static", at: iso(t), fetchedAt: Infinity };
  }
  function staticXno(text, t) {
    const usd = String(text).trim();
    return { usd, pair: { usdNano: positiveUsd(usd, "XNO/USD"), raw: RAW_PER_XNO }, source: "static", at: iso(t), fetchedAt: Infinity };
  }

  /** Validate everything first, then apply: a bad value leaves the old configuration in place. */
  function configure({ nearUsd: n = null, xnoUsd: x = null, spreadBps: s = 0 } = {}) {
    const t = now();
    const next = { nearStatic: n == null ? null : String(n).trim(), xnoStatic: x == null ? null : String(x).trim(), spreadBps: parseSpreadBps(s) };
    const nRec = next.nearStatic != null ? staticNear(next.nearStatic, t) : null;
    const xRec = next.xnoStatic != null ? staticXno(next.xnoStatic, t) : null;
    const prev = cfg;
    cfg = next;
    if (nRec) { if (!(prev && prev.nearStatic === next.nearStatic && near)) near = nRec; nearError = null; }
    else if (!prev || prev.nearStatic != null) near = null; // static → live: never serve the old pin as a live price
    if (xRec) { if (!(prev && prev.xnoStatic === next.xnoStatic && xno)) xno = xRec; xnoError = null; }
    else if (!prev || prev.xnoStatic != null) xno = null;
    return { nearUsd: next.nearStatic, xnoUsd: next.xnoStatic, spreadBps: next.spreadBps };
  }
  configure({ nearUsd, xnoUsd, spreadBps });

  const nearLive = () => cfg.nearStatic == null;
  const xnoLive = () => cfg.xnoStatic == null;
  const anyLive = () => nearLive() || xnoLive();
  const fresh = (rec, t) => !!rec && (rec.source === "static" || marketRateFresh(rec.observedAt, t, maxStaleMs));
  const usable = (rec, t) => fresh(rec, t) || (rec?.verified === true && marketRateTimestamp(rec.observedAt, t));
  // A last verified observation outlives a feed outage, but a new quote locks
  // it only up to lastKnownMaxAgeMs; past that it waits for a fresh rate.
  const quotable = (rec, t) => usable(rec, t) && (fresh(rec, t) || t - rec.observedAt <= lastKnownMaxAgeMs);
  // XNO/USD is held to that limit only where a quote needs it; otherwise it is informational.
  const xnoForQuote = (rec, t) => (xnoRequired ? quotable : usable)(rec, t);
  const servingLastKnown = t => quotable(near, t) && (!xnoRequired || quotable(xno, t))
    && (!fresh(near, t) || (xnoRequired && !fresh(xno, t)));

  function marketObservation(value, t, { requireTimestamp = false } = {}) {
    if (!value) return null;
    const observedAt = value.observedAt ?? (requireTimestamp ? null : t);
    if (!marketRateFresh(observedAt, t, maxStaleMs)) return null;
    return { ...value, at: iso(observedAt), observedAt, fetchedAt: t, verified: value.observedAt != null };
  }

  const defaultMarket = createMarketRateReader({ fetch, timeoutMs: Math.min(timeoutMs, 3_000) });
  const fetchCoinGecko = marketRates?.coingecko ?? (() => fetchCoinGeckoRates(fetch, { url: coingeckoUrl, timeoutMs }));
  const fetchKraken = marketRates?.kraken ?? defaultMarket.kraken;
  const additionalNear = marketRates?.additionalNear ?? defaultMarket.additionalNear;
  const additionalXno = marketRates?.additionalXno ?? defaultMarket.additionalXno;
  const lastKnown = marketRates?.lastKnown ?? defaultMarket.lastKnown;

  function xnoObservation(value) {
    const pair = value.pair ?? { usdNano: value.usdNano, raw: RAW_PER_XNO };
    return { ...value, pair, usd: value.usd ?? ratioDecimal(pair.usdNano * RAW_PER_XNO, pair.raw * NANO_PER_USD, 9) };
  }

  function knownObservation(asset, current, t) {
    const known = lastKnown.get(asset, t);
    if (usable(current, t) && (!known || current.observedAt >= known.observedAt)) return current;
    if (!known) return null;
    const observation = { ...known, at: iso(known.observedAt), fetchedAt: -Infinity, verified: true };
    return asset === "xno" ? xnoObservation(observation) : observation;
  }

  function restorePrices(t) {
    if (nearLive() && !usable(near, t)) near = knownObservation("near", near, t);
    if (xnoLive() && !usable(xno, t)) xno = knownObservation("xno", xno, t);
  }

  async function doRefresh() {
    if (!anyLive()) return;
    const wantNear = nearLive(), wantXno = xnoLive(), wantProbe = wantXno && probeInvoiceRate;
    // CoinGecko answers both ids in one request; with a static NEAR/USD it is
    // asked only when the NanoGPT probe fails (XNO/USD fallback).
    let [cg, probe] = await Promise.allSettled([
      wantNear || (wantXno && !wantProbe) ? fetchCoinGecko() : Promise.resolve({ near: null, nano: null }),
      wantProbe ? probeX402Pair({ fetch, url: probeUrl, signal: AbortSignal.timeout(timeoutMs) }) : Promise.resolve(null),
    ]);
    const failedProbe = wantXno && probe.status === "rejected";
    const providerCache = failedProbe && xno?.source === "nanogpt-x402" && fresh(xno, now());
    if (failedProbe && !providerCache && !wantNear) [cg] = await Promise.allSettled([fetchCoinGecko()]);
    const observedNow = now();
    const cgNear = wantNear && cg.status === "fulfilled" ? marketObservation(cg.value.near, observedNow,
      { requireTimestamp: !!lastKnown.get("near", observedNow) }) : null;
    const nearFallback = wantNear && !cgNear ? additionalNear(now, maxStaleMs).catch(() => null) : null;
    let fallback = null;
    if (wantXno && (!wantProbe || failedProbe) && !providerCache) {
      fallback = cg.status === "fulfilled" ? marketObservation(cg.value.nano, now(), { requireTimestamp: true }) : null;
      if (!fallback) {
        const kraken = await fetchKraken().catch(() => null);
        fallback = marketObservation(kraken, now(), { requireTimestamp: true });
      }
      if (!fallback) {
        const additional = await additionalXno(now, maxStaleMs);
        fallback = marketObservation(additional, now(), { requireTimestamp: true });
      }
    }
    const alternateNear = await nearFallback;
    const t = now();
    lastRefreshAt = t;
    // The configuration may have changed while the fetches ran (SIGHUP): only fill sides still live.
    if (wantNear && nearLive()) {
      const v = fresh(cgNear, t) ? cgNear : marketObservation(alternateNear, t, { requireTimestamp: true });
      if (v) {
        if (v.verified) lastKnown.remember("near", v, t, maxStaleMs);
        near = v;
        nearError = null;
      } else {
        near = knownObservation("near", near, t);
        nearError = cg.status === "rejected" ? errText(cg.reason) : "No fresh NEAR/USD market price";
      }
    }
    if (wantXno && xnoLive()) {
      if (probe.status === "fulfilled" && probe.value) {
        xno = xnoObservation({ pair: probe.value, source: "nanogpt-x402", at: iso(t), observedAt: t, fetchedAt: t, verified: true });
        lastKnown.remember("xno", xno, t, maxStaleMs);
        xnoError = null;
      } else {
        const why = probeInvoiceRate ? `NanoGPT x402 probe: ${probe.status === "rejected" ? errText(probe.reason) : "no answer"}; ` : "";
        if (providerCache && fresh(xno, t)) {
          xno = { ...xno, fetchedAt: t };
          xnoError = `${why}using the recent NanoGPT rate`;
        } else if (fresh(fallback, t)) {
          lastKnown.remember("xno", fallback, t, maxStaleMs);
          xno = xnoObservation(fallback);
          xnoError = why ? `${why}using ${fallback.source}` : null;
        } else {
          xno = knownObservation("xno", xno, t);
          xnoError = `${why}no fresh XNO/USD market price`;
        }
      }
    }
    // One log line per new problem, not one per minute while a source stays down.
    const say = (k, msg) => { if (msg && msg !== logged[k]) log(msg); logged[k] = msg; };
    say("near", nearError && nearLive() ? `NEAR/USD refresh failed (${nearError})` : null);
    say("xno", xnoError && xnoLive() ? `XNO/USD: ${xnoError}` : null);
  }
  const logged = { near: null, xno: null };

  /** Refetch every live rate. Concurrent callers share one refresh. Never throws. */
  function refresh() {
    inflight ??= doRefresh().catch((e) => { log(`rate refresh failed (${errText(e)})`); }).finally(() => { inflight = null; });
    return inflight;
  }

  const due = (rec, t) => !usable(rec, t) || t - Math.max(rec.fetchedAt, lastRefreshAt ?? -Infinity) >= ttlMs;

  function build(n, x) {
    const s = cfg.spreadBps;
    const pair = spreadPair(n.usdNano, s);
    const out = {
      nearUsd: n.usd, usdNano: pair.usdNano, yocto: pair.yocto, source: n.source, at: n.at,
      xnoUsd: x ? x.usd : null, xnoSource: x ? x.source : null, xnoAt: x ? x.at : null,
      // xnoPerNear = (NEAR/USD) / (XNO/USD), from the market NEAR/USD (no margin).
      xnoPerNear: x ? ratioDecimal(n.usdNano * x.pair.raw, x.pair.usdNano * RAW_PER_XNO, 9) : null,
      nearPerXno: x ? ratioDecimal(x.pair.usdNano * RAW_PER_XNO, n.usdNano * x.pair.raw, 9) : null,
      spreadBps: s,
    };
    if (s) out.effectiveNearUsd = ratioDecimal(n.usdNano * 10000n, BigInt(10000 + s) * NANO_PER_USD, 9);
    return Object.freeze(out);
  }

  /**
   * The rate a quote locks: the NEAR gate's { nearUsd, usdNano, yocto, source, at }
   * plus the XNO/USD and swap fields. Throws RATE_UNAVAILABLE (fail closed).
   */
  async function current() {
    let t = now();
    restorePrices(t);
    const nearDue = nearLive() && due(near, t);
    const xnoDue = xnoLive() && due(xno, t);
    if (nearDue || (xnoDue && xnoRequired)) {
      const updating = refresh();
      if (!servingLastKnown(t)) await updating;
    }
    else if (xnoDue) void refresh(); // informational: never hold a quote for it
    t = now();
    if (!quotable(near, t)) {
      throw new NearError("RATE_UNAVAILABLE", "no current NEAR/USD rate is available; not quoting", { data: { pair: "NEAR/USD" } });
    }
    const x = xnoForQuote(xno, t) ? xno : null;
    if (!x && xnoRequired) {
      throw new NearError("RATE_UNAVAILABLE", "no current XNO/USD rate is available and this server pays its model provider in XNO; not quoting", { data: { pair: "XNO/USD" } });
    }
    return build(near, x);
  }

  /**
   * USDC is the quote denomination; a NEAR spot price is not needed. A quote
   * passes { forQuote: true } and is held to lastKnownMaxAgeMs like current().
   */
  async function currentUsdc({ forQuote = false } = {}) {
    const ok = forQuote ? xnoForQuote : usable;
    const t = now();
    restorePrices(t);
    if (xnoLive() && due(xno, t)) {
      const updating = refresh();
      if (!ok(xno, t) || fresh(xno, t)) await updating;
    }
    const x = ok(xno, now()) ? xno : null;
    if (!x && xnoRequired) throw new NearError("RATE_UNAVAILABLE", "No current provider funding rate is available", { data: { pair: "XNO/USD" } });
    return { usdNano: NANO_PER_USD, yocto: 1_000_000n, usdcUsd: "1", source: "USDC denomination", at: iso(now()),
      xnoUsd: x?.usd ?? null, xnoSource: x?.source ?? null, xnoAt: x?.at ?? null, spreadBps: 0 };
  }

  /** `ok` is the pair's own rule: NEAR/USD is only for quotes; XNO/USD also funds the Market. */
  function sourceView(rec, err, live, t, ok) {
    const age = rec?.observedAt == null ? null : Math.max(0, Math.round((t - rec.observedAt) / 1000));
    return {
      source: rec ? rec.source : live ? null : "static",
      live,
      at: rec ? rec.at : null,
      fetchedAt: Number.isFinite(rec?.fetchedAt) ? iso(rec.fetchedAt) : null,
      ageSeconds: age,
      usable: ok(rec, t),
      usingLastKnown: ok(rec, t) && !fresh(rec, t),
      lastValue: rec ? rec.usd : null,
      lastError: err,
    };
  }

  /** The public JSON for GET /rates. `refresh: true` forces a refetch, at most once per forceMinIntervalMs. */
  async function view({ refresh: force = false } = {}) {
    let refreshed = false, refreshNote = null;
    if (force) {
      const t0 = now();
      if (!anyLive()) {
        refreshNote = "every rate is static; nothing to refetch";
      } else if (lastForcedAt != null && t0 - lastForcedAt < forceMinIntervalMs) {
        const wait = Math.ceil((forceMinIntervalMs - (t0 - lastForcedAt)) / 1000);
        refreshNote = `answered from cache: a forced refresh runs at most once every ${Math.round(forceMinIntervalMs / 1000)} s (next allowed in ${wait} s)`;
      } else {
        lastForcedAt = t0;
        await refresh();
        refreshed = true;
      }
    }
    const t = now();
    const n = quotable(near, t) ? near : null;
    const x = usable(xno, t) ? xno : null;
    const r = n ? build(n, x) : null;
    return {
      nearUsd: n ? n.usd : null,
      xnoUsd: x ? x.usd : null,
      xnoPerNear: r ? r.xnoPerNear : null,
      nearPerXno: r ? r.nearPerXno : null,
      spreadBps: cfg.spreadBps,
      effectiveNearUsd: r ? (r.effectiveNearUsd ?? r.nearUsd) : null,
      quoting: !!n && (!xnoRequired || quotable(xno, t)),
      xnoRequired,
      sources: {
        nearUsd: sourceView(near, nearError, nearLive(), t, quotable),
        xnoUsd: sourceView(xno, xnoError, xnoLive(), t, usable),
      },
      derivation: "xnoPerNear = nearUsd / xnoUsd and nearPerXno = xnoUsd / nearUsd, from the two USD rates; no swap venue is queried. " +
        "NEAR amounts are computed at nearUsd reduced by the swap margin (spreadBps). This server does not swap NEAR to XNO.",
      refresh: {
        intervalSeconds: refreshMs ? Math.round(refreshMs / 1000) : null,
        ttlSeconds: Math.round(ttlMs / 1000),
        maxStaleSeconds: Math.round(maxStaleMs / 1000),
        lastKnownMaxAgeSeconds: Math.round(lastKnownMaxAgeMs / 1000),
        lastAt: lastRefreshAt != null ? iso(lastRefreshAt) : null,
        nextAt: timer && anyLive() && nextRefreshAt != null ? iso(nextRefreshAt) : null,
        forcedMinIntervalSeconds: Math.round(forceMinIntervalMs / 1000),
        refreshed,
        ...(refreshNote ? { note: refreshNote } : {}),
      },
      now: iso(t),
    };
  }

  /** Start the background refresh (and one refresh now). Returns the first refresh's promise. */
  function start() {
    if (refreshMs > 0 && !timer) {
      timer = setIntervalFn(() => { nextRefreshAt = now() + refreshMs; if (anyLive()) void refresh(); }, refreshMs);
      if (timer && typeof timer.unref === "function") timer.unref();
      nextRefreshAt = now() + refreshMs;
    }
    const t = now();
    restorePrices(t);
    const updating = refresh();
    return servingLastKnown(t) ? Promise.resolve() : updating;
  }

  function stop() {
    if (timer) clearIntervalFn(timer);
    timer = null;
    nextRefreshAt = null;
  }

  /**
   * Replace the static values (SIGHUP) and refetch the live ones. Throws
   * BAD_RATE on an invalid value and changes nothing in that case.
   */
  async function reload(values) {
    const applied = configure(values);
    await refresh();
    return applied;
  }

  return {
    current, currentUsdc, refresh, view, start, stop, reload,
    get config() { return { nearUsd: cfg.nearStatic, xnoUsd: cfg.xnoStatic, spreadBps: cfg.spreadBps, xnoRequired }; },
  };
}
