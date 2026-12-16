/**
 * Provider cost reports, checked before the engine adds them to a run's total.
 *
 * The engine adds every price a provider reports for one call to the run's
 * total, and the total counts as exact when every call reported one. A price
 * that is negative or not a finite number is not a price: it would lower the
 * total, and with it the charge, while the total still looks exact. Here such
 * a report reaches the engine as "no price", so the total becomes a lower
 * bound and a paid run is billed at its estimate (src/sale/terms.mjs settleLegacy).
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

function checkedArg(arg, spend) {
  if (!arg || typeof arg !== "object" || typeof arg.onCost !== "function") return arg;
  const { onCost } = arg;
  return { ...arg, onCost: (c) => { const checked = checkedCost(c); spend?.add(checked); return onCost(checked); } };
}

/**
 * A reported price in nano-USD, rounded up (12 decimals is below any float
 * noise a price carries). A whole number of dollars converts exactly: that
 * covers every price of $2^53 and more, which toFixed would write in
 * exponential notation, so an absurd report is still read as what it says.
 */
export function reportedNano(usd) {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  if (Number.isInteger(usd)) return BigInt(usd) * 1_000_000_000n;
  const [whole, frac = ""] = usd.toFixed(12).split(".");
  const nine = BigInt(whole) * 1_000_000_000n + BigInt(frac.slice(0, 9).padEnd(9, "0"));
  return /[1-9]/.test(frac.slice(9)) ? nine + 1n : nine;
}

/**
 * Client methods that start no provider work: they download an output a step
 * already paid for, or an input, and bill nothing. The spend meter never stops
 * them, so a step whose own reported cost reaches the limit still keeps (and
 * delivers) what it was billed for. Every other method, including one a later
 * engine adds, counts as a new provider call.
 */
const UNBILLED_METHODS = new Set(["resolveContentUrl", "fetchMediaDataUrl", "fetch"]);

/**
 * The api_key spend meter of an exact-1 sale (src/sale/terms.mjs): a run paid
 * through an API key has no money scope that refuses an invoice, so this counts
 * what the provider reports and, once the total reaches `limitNano` (the most
 * the caller can be charged, in nano-USD), refuses every new provider call
 * before it is sent (code SPEND_LIMIT_REACHED). At the limit the charge is
 * already capped, so a further call could only be the operator's loss. Calls
 * already in flight finish, and so does what they started (downloading their
 * output): their excess is the operator's, and the estimate that was wrong is
 * the one to fix.
 */
export function createSpendMeter(limitNano) {
  if (typeof limitNano !== "bigint" || limitNano <= 0n) throw new TypeError("a spend limit is a positive bigint of nano-USD");
  let total = 0n, refused = 0;
  return {
    limitNano,
    add(c) { const n = reportedNano(c?.usd); if (n != null) total += n; },
    reached: () => total >= limitNano,
    refuse() {
      refused++;
      return Object.assign(new Error("this run's model costs reached the most its quote can charge, so this call was not sent"), { code: "SPEND_LIMIT_REACHED" });
    },
    snapshot: () => ({ reportedNano: total, refused }),
  };
}

/**
 * Guard the cost reports of a Workflow's client, in place. Safe to call more
 * than once (the first guard stays). `spend` (createSpendMeter) also counts
 * them and refuses new provider calls once its limit is reached.
 */
export function guardCostReports(wf, { spend = null } = {}) {
  if (!wf || !wf.client || wf.client[GUARDED]) return wf;
  const client = wf.client;
  const wrapped = new WeakMap();
  const guarded = new Proxy(client, {
    get(target, prop) {
      if (prop === GUARDED) return true;
      const value = Reflect.get(target, prop, target);
      if (typeof value !== "function") return value;
      if (!wrapped.has(value)) {
        const unbilled = UNBILLED_METHODS.has(prop);
        wrapped.set(value, function (...args) {
          if (!unbilled && spend?.reached()) throw spend.refuse();
          // Called as client.method(): run on the real client. Called detached: keep the caller's `this`.
          return value.apply(this === guarded ? target : this, args.map((a) => checkedArg(a, spend)));
        });
      }
      return wrapped.get(value);
    },
  });
  wf.client = guarded;
  return wf;
}
