import { check, uint } from './journal.mjs';

export const RESERVATION_RELEASE_REASONS = new Set(['terminal', 'timeout', 'failed', 'reconcile']);

/** Production seam 2 — durable liquidity reservation.
 * Implements the reserveNanoQuote injection of nano-workflow.mjs. Before a
 * job is accepted downstream, the run's worst-case cost (the locked
 * valuation ceiling, quote.downstreamUsdAtomic) is reserved against the
 * seller wallet's available balance in the durable store: the reservation
 * is fsynced BEFORE the reserve call returns, so a crash can never leave
 * work running against liquidity that was never committed. Reserving is
 * idempotent per job key — a retry replays the same reservation instead of
 * double-reserving — and capacity is always computed from the durable
 * records, never from memory. release is idempotent and terminal; after a
 * crash, reconcile releases reservations whose jobs reached a terminal
 * state and reports the rest, so liquidity neither leaks nor frees early.
 * Amounts are USD micro-units, the economics convention of the seller.
 */
export function createReservationBook({ store, balanceOf, now = Date.now }) {
  check(store && typeof balanceOf === 'function', 'ACP_RESERVATION_CONFIG_REQUIRED');
  function available() {
    const balance = balanceOf();
    check(uint(String(balance)), 'ACP_BALANCE_INVALID');
    return BigInt(balance);
  }
  function reservedTotal() {
    let total = 0n;
    for (const record of Object.values(store.entries()))
      if (record.status === 'reserved') total += BigInt(record.amountAtomic);
    return total;
  }
  function release({ key, reason }) {
    check(RESERVATION_RELEASE_REASONS.has(reason), 'ACP_RESERVATION_REASON_INVALID');
    const existing = store.get(key);
    if (!existing) return null;
    if (existing.status === 'released') return existing; // first release wins; later ones replay it
    const record = { ...existing, status: 'released', releasedAt: now(), releaseReason: reason };
    store.put(key, record);
    return record;
  }
  return Object.freeze({
    /** nano-workflow injection shape: reserve({ quote, idempotencyKey }). */
    reserve({ quote, idempotencyKey: key }) {
      check(quote && typeof quote.paymentId === 'string' && uint(quote.downstreamUsdAtomic)
        && BigInt(quote.downstreamUsdAtomic) > 0n, 'ACP_RESERVATION_QUOTE_INVALID');
      const amountAtomic = String(quote.downstreamUsdAtomic);
      const existing = store.get(key);
      if (existing) {
        check(existing.paymentId === quote.paymentId && existing.amountAtomic === amountAtomic
          && existing.status === 'reserved', 'ACP_RESERVATION_CONFLICT');
        return { status: 'reserved', paymentId: existing.paymentId, reservationId: existing.reservationId };
      }
      check(reservedTotal() + BigInt(amountAtomic) <= available(), 'ACP_LIQUIDITY_INSUFFICIENT');
      const record = { paymentId: quote.paymentId, amountAtomic, status: 'reserved',
        reservationId: `acp-res:${key}`, reservedAt: now(), releasedAt: null, releaseReason: null };
      store.put(key, record);
      return { status: 'reserved', paymentId: record.paymentId, reservationId: record.reservationId };
    },
    release,
    get(key) { return store.get(key); },
    reservedTotal() { return reservedTotal().toString(); },
    /** Crash recovery: release reservations of terminal jobs; report kept. */
    reconcile({ isTerminal }) {
      check(typeof isTerminal === 'function', 'ACP_RESERVATION_CONFIG_REQUIRED');
      const released = [], kept = [];
      for (const [key, record] of Object.entries(store.entries())) {
        if (record.status !== 'reserved') continue;
        if (isTerminal(key)) { release({ key, reason: 'reconcile' }); released.push(key); }
        else kept.push(key);
      }
      return { released, kept };
    },
  });
}
