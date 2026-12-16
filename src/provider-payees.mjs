// The model-provider addresses a Nano wallet pays invoices to, told to whoever
// listens: the Nano gate, which reads a send from one of them as that
// provider's refund and never as a caller's payment (src/gate.mjs). Its own
// module so the wallet (src/wallet.mjs) and the tests that stand in for it
// share one rule. Loads nothing.

/**
 * How long after it last told its listeners about an address the wallet tells
 * them again when it pays that address again. The gate keeps an address for a
 * day after the time it was told, so the time it holds is at most this far
 * behind the address's latest invoice. Told on every invoice instead, the gate
 * would write its state file once per provider invoice.
 */
export const PROVIDER_PAYEE_RETELL_MS = 60 * 60 * 1000;

/**
 * The addresses paid, newest last, at most `max` (the oldest dropped).
 * `note(to)` is called as the wallet pays `to` (before its send goes out): a
 * listener hears an address the first time it is paid, and again whenever it
 * is paid PROVIDER_PAYEE_RETELL_MS or more after it was last told (or the
 * clock moved back). `subscribe(listener)` tells a listener that joins later
 * every address already paid, and returns the function that stops it. A
 * listener that throws cannot stop a payment.
 * @param {{ max?: number, retellMs?: number, now?: () => number }} [o]
 */
export function createProviderPayees({ max = 1024, retellMs = PROVIDER_PAYEE_RETELL_MS, now = Date.now } = {}) {
  const told = new Map(); // address → when listeners were last told about it, oldest first
  const listeners = new Set();
  const tell = (listener, to) => { try { listener(to); } catch { /* a listener cannot stop a payment */ } };
  return {
    note(to) {
      const t = now(), at = told.get(to);
      if (at !== undefined && t >= at && t - at < retellMs) return;
      told.delete(to);
      told.set(to, t);
      if (told.size > max) told.delete(told.keys().next().value);
      for (const listener of listeners) tell(listener, to);
    },
    subscribe(listener) {
      listeners.add(listener);
      for (const to of told.keys()) tell(listener, to);
      return () => listeners.delete(listener);
    },
  };
}
