/**
 * Provider cost reports, checked before the engine adds them to a run's total.
 *
 * The engine adds every price a provider reports for one call to the run's
 * total, and the total counts as exact when every call reported one. A price
 * that is negative or not a finite number is not a price: it would lower the
 * total, and with it the charge, while the total still looks exact. Here such
 * a report reaches the engine as "no price", so the total becomes a lower
 * bound and a paid run is billed at its estimate (src/near-gate.mjs).
 *
 * This wraps the workflow's client rather than a list of known methods, so a
 * client method added by a later engine cannot bypass it. Nothing else about
 * a call changes: same arguments, same `this`, same balance report.
 */
const GUARDED = Symbol("provider cost reports guarded");

/** Only a finite, non-negative number is a price; anything else is reported as none. */
function checkedCost(c) {
  if (!c || c.usd == null) return c;
  return typeof c.usd === "number" && Number.isFinite(c.usd) && c.usd >= 0 ? c : { ...c, usd: null };
}

function checkedArg(arg) {
  if (!arg || typeof arg !== "object" || typeof arg.onCost !== "function") return arg;
  const { onCost } = arg;
  return { ...arg, onCost: (c) => onCost(checkedCost(c)) };
}

/** Guard the cost reports of a Workflow's client, in place. Safe to call more than once. */
export function guardCostReports(wf) {
  if (!wf || !wf.client || wf.client[GUARDED]) return wf;
  const client = wf.client;
  const wrapped = new WeakMap();
  const guarded = new Proxy(client, {
    get(target, prop) {
      if (prop === GUARDED) return true;
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (!wrapped.has(value)) {
        wrapped.set(value, function (...args) {
          // Called as client.method(): run on the real client. Called detached: keep the caller's `this`.
          return value.apply(this === guarded ? target : this, args.map(checkedArg));
        });
      }
      return wrapped.get(value);
    },
  });
  wf.client = guarded;
  return wf;
}
