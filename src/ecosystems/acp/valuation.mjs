import { check, hash, uint } from './journal.mjs';
import { atomicToUsdNano } from '../../pay/money.mjs';

/** Production seam 1 — locked quote valuation.
 * Implements the valueNanoQuote injection of nano-workflow.mjs. The first
 * valuation of a downstream quote locks its rate pair into the durable
 * store BEFORE the ceiling is returned; every later valuation of the same
 * job returns the locked snapshot, so a rate move between quote and
 * settlement can never silently re-price a job. verifyLocked re-reads the
 * current pair at settlement: drift beyond toleranceBps fails the job
 * closed (ACP_VALUATION_DRIFT) instead of settling at a moved rate, and
 * the settlement figures it returns are computed from the locked snapshot
 * only. Amounts are USD micro-units (1e-6), the economics convention of
 * the seller. displayedUsd is never used for math — it is a float and
 * excludes the Nano amount-tag dust; the exact raw amount at the locked
 * pair is authoritative.
 */
export function createLockedValuation({ store, ratePairOf, toleranceBps = 100, overheadBps = 0,
  economics = null, now = Date.now }) {
  check(store && typeof ratePairOf === 'function'
    && Number.isSafeInteger(toleranceBps) && toleranceBps >= 0 && toleranceBps <= 10000
    && Number.isSafeInteger(overheadBps) && overheadBps >= 0 && overheadBps <= 10000, 'ACP_VALUATION_CONFIG_REQUIRED');
  if (economics) check(uint(economics.priceAtomic) && Number.isSafeInteger(economics.platformFeeBps)
    && economics.platformFeeBps >= 0 && economics.platformFeeBps < 10000, 'ACP_VALUATION_CONFIG_REQUIRED');
  const feeSnapshot = economics ? { priceAtomic: String(economics.priceAtomic), platformFeeBps: economics.platformFeeBps } : null;
  function pairOf(paymentId, amountRaw) {
    const pair = ratePairOf({ paymentId, amountRaw });
    check(pair && uint(String(pair.usdNano)) && uint(String(pair.atomic))
      && BigInt(pair.usdNano) > 0n && BigInt(pair.atomic) > 0n, 'ACP_RATE_PAIR_INVALID');
    return { usdNano: String(pair.usdNano), atomic: String(pair.atomic), source: String(pair.source ?? '') };
  }
  function ceilingMicro(pair, amountRaw, overhead) {
    const nano = atomicToUsdNano(BigInt(amountRaw), pair);
    let micro = (nano + 999n) / 1000n;
    if (overhead > 0) micro = (micro * BigInt(10000 + overhead) + 9999n) / 10000n;
    return micro;
  }
  function checkQuoteArgs({ paymentId, amountRaw }) {
    check(typeof paymentId === 'string' && uint(amountRaw) && BigInt(amountRaw) > 0n, 'ACP_VALUATION_QUOTE_INVALID');
    return { paymentId, amountRaw: String(amountRaw) };
  }
  return Object.freeze({
    /** nano-workflow injection: lock on first call, replay the lock after. */
    lock(key, quoteArgs) {
      const { paymentId, amountRaw } = checkQuoteArgs(quoteArgs);
      const existing = store.get(key);
      if (existing) {
        check(existing.paymentId === paymentId && existing.amountRaw === amountRaw, 'ACP_VALUATION_CONFLICT');
        return { usdCeilingAtomic: existing.usdCeilingAtomic, rateDigest: existing.rateDigest };
      }
      const pair = pairOf(paymentId, amountRaw);
      const usdCeilingAtomic = ceilingMicro(pair, amountRaw, overheadBps).toString();
      const rateDigest = hash({ paymentId, amountRaw, pair, usdCeilingAtomic });
      store.put(key, { paymentId, amountRaw, pair, usdCeilingAtomic, rateDigest,
        overheadBps, economics: feeSnapshot, lockedAt: now() });
      return { usdCeilingAtomic, rateDigest };
    },
    snapshot(key) { return store.get(key); },
    /** Settlement gate: verify drift against the lock; return locked math. */
    verifyLocked(key, { priceAtomic, platformFeeBps, releasedAtomic }) {
      const snap = store.get(key);
      check(snap, 'ACP_VALUATION_MISSING');
      check(uint(priceAtomic) && Number.isSafeInteger(platformFeeBps)
        && platformFeeBps >= 0 && platformFeeBps < 10000 && uint(releasedAtomic), 'ACP_VALUATION_SETTLE_INVALID');
      if (snap.economics) check(snap.economics.priceAtomic === String(priceAtomic)
        && snap.economics.platformFeeBps === platformFeeBps, 'ACP_VALUATION_CONFLICT');
      check(BigInt(releasedAtomic) <= BigInt(priceAtomic), 'ACP_VALUATION_RELEASE_EXCEEDS_PRICE');
      const current = ceilingMicro(pairOf(snap.paymentId, snap.amountRaw), snap.amountRaw, snap.overheadBps);
      const locked = BigInt(snap.usdCeilingAtomic);
      const drift = locked === 0n ? (current === 0n ? 0n : BigInt(toleranceBps) + 1n)
        : ((current > locked ? current - locked : locked - current) * 10000n) / locked;
      check(drift <= BigInt(toleranceBps), 'ACP_VALUATION_DRIFT');
      const feeAtomic = (BigInt(priceAtomic) * BigInt(platformFeeBps) + 9999n) / 10000n;
      return { usdCeilingAtomic: snap.usdCeilingAtomic, feeAtomic: feeAtomic.toString(),
        rateDigest: snap.rateDigest, pair: snap.pair };
    },
  });
}
