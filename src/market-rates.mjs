import { parseUsdNano } from "./usd.mjs";

export const COINGECKO_RATES_URL = "https://api.coingecko.com/api/v3/simple/price?ids=near,nano&vs_currencies=usd&include_last_updated_at=true";
const KRAKEN_TRADES = "https://api.kraken.com/0/public/Trades";
const KRAKEN_NANO_BOOK = "https://api.kraken.com/0/public/Depth?pair=NANOUSD&count=1";
const COINPAPRIKA_TICKERS = "https://api.coinpaprika.com/v1/tickers/";
const NANO_PER_USD = 1_000_000_000n;
export const RAW_PER_XNO = 10n ** 30n;
export const LIVE_RATE_MAX_AGE_MS = 300_000;

export function marketRateFresh(observedAt, now, maxAgeMs = LIVE_RATE_MAX_AGE_MS) {
  return Number.isSafeInteger(observedAt) && now - observedAt >= -30_000 && now - observedAt < maxAgeMs;
}

function marketAmount(price) {
  if (typeof price !== "number" && typeof price !== "string") return null;
  const usd = String(price);
  if (!/^\d{1,12}(?:\.\d{1,24})?(?:e[+-]?\d{1,2})?$/i.test(usd)) return null;
  const usdNano = parseUsdNano(usd);
  return usdNano > 0n ? { usd, usdNano } : null;
}

function marketRate(price, timestampSeconds, source) {
  const amount = marketAmount(price);
  if (!amount) return null;
  const observedAt = typeof timestampSeconds === "number" ? Math.trunc(timestampSeconds * 1000) : null;
  return { ...amount, source, observedAt };
}

async function readMarket(fetch, url, timeoutMs) {
  const response = await fetch(url, { headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  if (!response.ok) throw new Error(`market feed answered HTTP ${response.status}`);
  return JSON.parse(await response.text(), (key, value, context) =>
    (key === "usd" || key === "price") && typeof value === "number" ? context?.source ?? value : value);
}

export async function fetchCoinGeckoRates(fetch, { url = COINGECKO_RATES_URL, timeoutMs = 3_000 } = {}) {
  const body = await readMarket(fetch, url, timeoutMs);
  return {
    near: marketRate(body?.near?.usd, body?.near?.last_updated_at, "coingecko"),
    nano: marketRate(body?.nano?.usd, body?.nano?.last_updated_at, "coingecko"),
  };
}

export async function fetchKrakenNanoRate(fetch, { timeoutMs = 3_000 } = {}) {
  return fetchKrakenTrade(fetch, "NANOUSD", timeoutMs);
}

async function fetchKrakenTrade(fetch, pair, timeoutMs) {
  const body = await readMarket(fetch, `${KRAKEN_TRADES}?pair=${pair}&count=1`, timeoutMs);
  if (!Array.isArray(body?.error) || body.error.length !== 0) return null;
  const trade = body.result?.[pair]?.[0];
  return Array.isArray(trade) ? marketRate(trade[0], trade[2], "kraken") : null;
}

async function fetchKrakenNanoBook(fetch, timeoutMs) {
  const body = await readMarket(fetch, KRAKEN_NANO_BOOK, timeoutMs);
  if (!Array.isArray(body?.error) || body.error.length !== 0) return null;
  const book = body.result?.NANOUSD;
  function level(entry) {
    if (!Array.isArray(entry) || !Number.isSafeInteger(entry[2]) || !marketAmount(entry[1])) return null;
    return marketRate(entry[0], entry[2], "kraken-order-book");
  }
  const bid = level(book?.bids?.[0]);
  const ask = level(book?.asks?.[0]);
  if (!bid || !ask || bid.usdNano > ask.usdNano) return null;
  const sum = bid.usdNano + ask.usdNano;
  // Reject a spread wider than 2.5% of the midpoint.
  if ((ask.usdNano - bid.usdNano) * 80n > sum) return null;
  const usdNano = sum / 2n;
  const usd = `${usdNano / NANO_PER_USD}.${String(usdNano % NANO_PER_USD).padStart(9, "0")}`;
  return { usd, usdNano, source: bid.source, observedAt: Math.min(bid.observedAt, ask.observedAt),
    latestObservedAt: Math.max(bid.observedAt, ask.observedAt) };
}

async function fetchCoinPaprikaRate(fetch, id, symbol, timeoutMs) {
  const body = await readMarket(fetch, COINPAPRIKA_TICKERS + id, timeoutMs);
  if (body?.id !== id || body.symbol !== symbol || typeof body.last_updated !== "string"
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(body.last_updated)) return null;
  const observedAt = Date.parse(body.last_updated);
  const rate = marketRate(body.quotes?.USD?.price, null, "coinpaprika");
  return rate && Number.isSafeInteger(observedAt) ? { ...rate, observedAt } : null;
}

// Both hosted checkout rails share a short cache. Every quote still verifies
// the provider's observation timestamp against its existing freshness limit.
export function createMarketRateReader({ fetch = globalThis.fetch, now = () => performance.now(), timeoutMs = 3_000 } = {}) {
  function share(read, ttlMs = 15_000) {
    let fetchedAt = -Infinity, value, inflight;
    return () => {
      if (now() - fetchedAt < ttlMs) return Promise.resolve(value);
      inflight ??= read().then(result => {
        value = result;
        fetchedAt = now();
        return result;
      }).finally(() => { inflight = null; });
      return inflight;
    };
  }
  const krakenBook = share(() => fetchKrakenNanoBook(fetch, timeoutMs).catch(() => null));
  const krakenNear = share(() => fetchKrakenTrade(fetch, "NEARUSD", timeoutMs).catch(() => null));
  const coinPaprika = (id, symbol) => share(() => fetchCoinPaprikaRate(fetch, id, symbol, timeoutMs).catch(() => null), 60_000);
  const coinPaprikaNano = coinPaprika("xno-nano", "XNO");
  const coinPaprikaNear = coinPaprika("near-near-protocol", "NEAR");

  async function firstFresh(reads, nowWall, maxAgeMs) {
    for (const pending of reads.map(read => read())) {
      const rate = await pending;
      const at = nowWall();
      if (rate && marketRateFresh(rate.observedAt, at, maxAgeMs)
          && marketRateFresh(rate.latestObservedAt ?? rate.observedAt, at, maxAgeMs)) return rate;
    }
    return null;
  }
  return {
    coingecko: share(() => fetchCoinGeckoRates(fetch, { timeoutMs })),
    kraken: share(() => fetchKrakenNanoRate(fetch, { timeoutMs })),
    additionalXno: (nowWall, maxAgeMs = LIVE_RATE_MAX_AGE_MS) => firstFresh([krakenBook, coinPaprikaNano], nowWall, maxAgeMs),
    additionalNear: (nowWall, maxAgeMs = LIVE_RATE_MAX_AGE_MS) => firstFresh([krakenNear, coinPaprikaNear], nowWall, maxAgeMs),
  };
}
