import { check } from './journal.mjs';

const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));

/** Production seam 3 — confirmed downstream payment.
 * Implements the confirmNanoPayment injection of nano-workflow.mjs.
 * Dispatch (and therefore delivery) is blocked until the downstream gate
 * reports the job's pay_… quote as paid — a quote alone is never enough.
 * The confirmer polls the injected gate until the quote is paid, the
 * caller's signal aborts, or the deadline passes. The deadline is the
 * earlier of timeoutMs and the quote's own expiry: an expired quote can
 * never be consumed by this job, so on timeout the liquidity reservation
 * is released (reason 'timeout') and the job fails closed with
 * ACP_DOWNSTREAM_PAYMENT_TIMEOUT. A late payment that lands at the gate
 * after the timeout is the gate's own late-payment case (it refunds the
 * payer); it can never resurrect this job, whose journal has already
 * recorded the failure for review.
 */
export function createDownstreamConfirmer({ gate, reservations = null, pollMs = 1000,
  timeoutMs = 30000, sleep = sleepDefault, now = Date.now }) {
  check(gate && typeof gate.quote === 'function'
    && Number.isSafeInteger(pollMs) && pollMs > 0 && Number.isSafeInteger(timeoutMs) && timeoutMs > 0,
    'ACP_CONFIRMER_CONFIG_REQUIRED');
  return Object.freeze({
    async confirmNanoPayment({ quote, idempotencyKey, signal }) {
      check(quote && typeof quote.paymentId === 'string' && Number.isSafeInteger(quote.expiresAt),
        'ACP_CONFIRMER_QUOTE_INVALID');
      const deadline = Math.min(now() + timeoutMs, quote.expiresAt);
      for (;;) {
        if (signal?.aborted) throw new Error('ACP_OPERATION_INTERRUPTED');
        const current = await gate.quote(quote.paymentId);
        if (current?.status === 'paid') return { paymentId: quote.paymentId, status: 'paid' };
        if (now() >= deadline) {
          if (reservations) reservations.release({ key: idempotencyKey, reason: 'timeout' });
          throw new Error('ACP_DOWNSTREAM_PAYMENT_TIMEOUT');
        }
        await sleep(Math.min(pollMs, Math.max(1, deadline - now())));
        if (signal?.aborted) throw new Error('ACP_OPERATION_INTERRUPTED');
      }
    },
  });
}
