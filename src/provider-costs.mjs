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
 * client method added by a later engine cannot bypass it. Hosted speech
 * additionally fits one paid request, and maker runs keep the evidence for
 * individual attempts that the engine aggregates into a step's total.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { fitPromptText } from "nanoodle";

const GUARDED = Symbol("provider cost reports guarded");
const request = new AsyncLocalStorage();
const attempts = new WeakMap();
const MAKERS = new Set(["game", "draw2d", "build3d", "motiondirector"]);

/** Non-serialised evidence kept with the engine's node record for settlement. */
export const providerAttempts = (record) => attempts.get(record) ?? null;

/** Which step is making this provider call, when its run tracks individual requests. */
export const currentProviderStep = () => request.getStore()?.nodeId ?? null;

/** A redirect or payment replay is still the same call, with a single quoted allowance. */
export function recordPricedRequest(limit) {
  const call = request.getStore()?.call;
  if (!call) return;
  call.sent = true;
  call.boundNano ??= reportedNano(limit?.usd);
  // The transport counter includes a 402 challenge and its replay. A
  // method-preserving redirect gives back that dispatch before following it.
  call.dispatches = (call.dispatches ?? 0) + 1;
  return () => { call.dispatches--; };
}

/** Only a finite, non-negative number is a price; anything else is reported as none. */
function checkedCost(c) {
  if (!c || c.usd == null) return c;
  return typeof c.usd === "number" && Number.isFinite(c.usd) && c.usd >= 0 ? c : { ...c, usd: null };
}

function checkedArg(arg, spend, call) {
  if (!arg || typeof arg !== "object" || typeof arg.onCost !== "function") return arg;
  const { onCost, onPrice, onSend, trackPayment } = arg;
  const io = { ...arg, onCost(c) {
    const checked = checkedCost(c);
    if (call && !call.closed) {
      call.usd = checked?.usd ?? null;
      call.pending = false;
    }
    if (!call?.closed) spend?.add(checked);
    return onCost(checked);
  } };
  if (!call) return io;
  // A header price still counts if we stop waiting for the body. The SDK
  // withdraws it just before reporting the final price.
  if (onPrice) io.onPrice = c => {
    const checked = checkedCost(c);
    call.usd = checked?.usd ?? null;
    call.pending = true;
    const forget = onPrice(checked);
    return () => { call.pending = false; call.usd = null; return forget?.(); };
  };
  if (onSend) io.onSend = neverLeft => {
    call.sent = true;
    call.neverLeft = neverLeft;
    const undo = onSend(neverLeft);
    return () => { call.sent = false; return undo?.(); };
  };
  if (trackPayment) io.trackPayment = (payment, drained) => {
    call.paymentId = payment.paymentId;
    return trackPayment(payment, drained);
  };
  return io;
}

// The SDK now buys one request per part of a long speech. Hosted quotes
// allow a single request. Hold the catalog cap here for that model, so the
// SDK neither rejects a long literal in preflight nor splits generated text.
// Fit the final wired text at the client boundary, using the SDK's own trim.
export function singleSpeechModels(catalog, nodes) {
  const caps = new Map();
  const models = new Set(nodes.filter(n => n.type === "tts").map(n => String(n.fields?.model || "").trim()));
  if (!models.size || !Array.isArray(catalog?.audio)) return null;
  const audio = catalog.audio.map(row => {
    if (!models.has(row?.id)) return row;
    const { max_chars, ...settings } = row.supported_parameters ?? {};
    const cap = Math.floor(Number(max_chars));
    if (!Number.isSafeInteger(cap) || cap <= 0) return row;
    caps.set(row.id, Math.min(cap, caps.get(row.id) ?? Infinity));
    return { ...row, supported_parameters: settings };
  });
  return caps.size ? { caps, catalog: { ...catalog, audio } } : null;
}

// Freeze prices when this step ends, even if another step runs longer. The
// SDK takes a pending header price at this point and ignores any later body.
function finishAttempts(calls, spend) {
  if (Object.isFrozen(calls)) return calls;
  return Object.freeze(calls.map(call => {
    if (call.pending) spend?.add({ usd: call.usd });
    call.closed = true;
    const { neverLeft, closed, pending, ...evidence } = call;
    return Object.freeze({ ...evidence, sent: !!call.sent && call.dispatches !== 0 && !neverLeft?.() });
  }));
}

// In nanoodle each step emits node-start from its own async continuation,
// before calling the client. Keep that id through the step's awaits, including
// multiple chat attempts and any payment replay. Concurrent steps and runs
// must not share the current id or the evidence they collect.
function guardRun(wf, singleSpeech, spend) {
  const nodes = wf.graph?.nodes ?? [];
  const makers = new Set(nodes.filter(n => MAKERS.has(n.type)).map(n => String(n.id)));
  const speech = singleSpeech && singleSpeechModels(wf.catalog, nodes);
  // Two avatars can share a model but have different quoted voice lengths.
  // Keep each submit and any unbilled duration correction on its own node.
  if ((!makers.size && !speech && !nodes.some(n => n.type === "lipsync")) || typeof wf.run !== "function") return;
  const run = wf.run;
  wf.run = async function (inputs, options = {}) {
    const byStep = new Map(), trims = [];
    const receiver = speech ? Object.assign(Object.create(this), { catalog: speech.catalog }) : this;
    const onProgress = evt => {
      const nodeId = String(evt.nodeId);
      if (evt.type === "node-start") {
        const calls = makers.has(nodeId) ? [] : null;
        if (calls) byStep.set(nodeId, calls);
        request.enterWith({ client: wf.client, nodeId, calls, fit(model, text) {
          const cap = speech?.caps?.get(model);
          if (!cap || typeof text !== "string" || text.length <= cap) return text;
          const fitted = fitPromptText(text, cap);
          const trim = { nodeId: evt.nodeId, name: evt.name, from: text.length, to: fitted.length, cap };
          trims.push(trim);
          // The engine treats progress observers as best effort.
          try { Promise.resolve(options.onProgress?.({ type: "prompt-trimmed", ...trim })).catch(() => {}); } catch {}
          if (!fitted) throw Object.assign(new Error("the speech prompt cannot fit the quoted character limit"), { code: "REQUEST_EXCEEDS_QUOTE" });
          return fitted;
        } });
      } else if (byStep.has(nodeId) && ["node-done", "node-error", "node-gated", "node-skipped"].includes(evt.type)) {
        byStep.set(nodeId, finishAttempts(byStep.get(nodeId), spend));
      }
      return options.onProgress?.(evt);
    };
    let result;
    try {
      result = await request.run(null, () => run.call(receiver, inputs, { ...options, onProgress }));
      return result;
    } catch (err) {
      result = err?.result;
      throw err;
    } finally {
      // No prompt, response, callback or payment credentials are retained.
      for (const [id, calls] of byStep) {
        const record = result?.nodes?.[id];
        if (record) attempts.set(record, finishAttempts(calls, spend));
      }
      if (trims.length && Array.isArray(result?.promptTrims)) result.promptTrims.push(...trims);
    }
  };
}

async function trackAttempt(scope, invoke) {
  const call = {};
  scope.calls.push(call);
  try {
    return await request.run({ ...scope, call }, () => invoke(call));
  } catch (e) {
    call.code = e?.code;
    throw e;
  }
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
 * `singleSpeech` preserves a hosted quote's single paid speech request.
 */
export function guardCostReports(wf, { spend = null, singleSpeech = false } = {}) {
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
          const scope = request.getStore();
          const invoke = call => {
            if (!unbilled && spend?.reached()) throw spend.refuse();
            if (scope?.client === guarded && prop === "audio") args[1] = scope.fit(args[0], args[1]);
            // Called as client.method(): run on the real client. Called detached: keep the caller's `this`.
            return value.apply(this === guarded ? target : this, args.map(a => checkedArg(a, spend, call)));
          };
          return prop === "chat" && scope?.client === guarded && scope.calls ? trackAttempt(scope, invoke) : invoke();
        });
      }
      return wrapped.get(value);
    },
  });
  wf.client = guarded;
  guardRun(wf, singleSpeech, spend);
  return wf;
}
