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
import { NODE_TYPES } from "nanoodle";

const { fitSpeechText, speechLength, utf8Speech } =
  await import(new URL("./speech-parts.mjs", import.meta.resolve("nanoodle")));

const GUARDED = Symbol("provider cost reports guarded");
const request = new AsyncLocalStorage();
const attempts = new WeakMap();
const dispatches = new WeakMap();
const MAKERS = new Set(["game", "draw2d", "build3d", "animated", "facerig", "skeleton", "motiondirector", "artdirector",
  "circuit", "case", "program"]);
export const DEFAULT_CHAT_OUTPUT_TOKENS = 2000;

/** Non-serialised evidence kept with the engine's node record for settlement. */
export const providerAttempts = (record) => attempts.get(record) ?? null;
/** Like the transport counter, count both a challenge and its replay. */
export const providerDispatches = record => dispatches.get(record)
  ?? providerAttempts(record)?.reduce((sum, a) => sum + (a.dispatches ?? 0), 0);

/** Which SDK step is making this call. An endpoint uses fetch directly. */
export const currentProviderStep = () => request.getStore()?.nodeId ?? null;
export const currentProviderType = () => request.getStore()?.type ?? null;

// An SDK onSend can precede the hosted deadline check. For a guarded
// maker attempt, zero is evidence; absence means no guard was installed.
export function preparePricedDispatch() {
  const { call } = request.getStore() ?? {};
  if (call) call.dispatches ??= 0;
}

/** A redirect or payment replay is still the same call, with a single quoted allowance. */
export function recordPricedRequest(limit) {
  const { call, step } = request.getStore() ?? {};
  if (!step) return;
  // The transport counter includes a 402 challenge and its replay. A
  // method-preserving redirect gives back that dispatch before following it.
  step.dispatches = (step.dispatches ?? 0) + 1;
  if (call) {
    call.sent = true;
    call.boundNano ??= reportedNano(limit?.usd);
    call.dispatches = (call.dispatches ?? 0) + 1;
  }
  return () => {
    step.dispatches--;
    if (call) call.dispatches--;
  };
}

/** Only a finite, non-negative number is a price; anything else is reported as none. */
function checkedCost(c) {
  if (!c || c.usd == null) return c;
  return typeof c.usd === "number" && Number.isFinite(c.usd) && c.usd >= 0 ? c : { ...c, usd: null };
}

function checkedArg(arg, spend, call, step) {
  if (!arg || typeof arg !== "object" || typeof arg.onCost !== "function") return arg;
  const { onCost, onPrice, onSend, trackPayment } = arg;
  const io = { ...arg, onCost(c) {
    const checked = checkedCost(c);
    if (call && !call.closed) {
      call.usd = checked?.usd ?? null;
      call.pending = false;
    }
    if (!step?.closed && !call?.closed) spend?.add(checked);
    return onCost(checked);
  } };
  if (!call) {
    // Ordinary jobs report their total through the SDK. Keep only outstanding
    // header prices for the spend limit, as the SDK does when a step ends
    // before the body arrives. A final report withdraws its header first.
    if (onPrice && step?.pending) io.onPrice = c => {
      const checked = checkedCost(c);
      if (!step.closed) step.pending.add(checked);
      const forget = onPrice(checked);
      return () => { step.pending.delete(checked); return forget?.(); };
    };
    return io;
  }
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
function singleSpeechModels(catalog, nodes, learned) {
  const caps = new Map();
  const models = new Set(nodes.filter(n => n.type === "tts").map(n => String(n.fields?.model || "").trim()));
  if (!models.size || !Array.isArray(catalog?.audio)) return null;
  const audio = catalog.audio.map(row => {
    if (!models.has(row?.id)) return row;
    const key = utf8Speech(row) ? "max_input_bytes" : "max_chars";
    const { [key]: max, ...settings } = row.supported_parameters ?? {};
    const listed = Math.floor(Number(max));
    const cap = Math.min(Number.isSafeInteger(listed) && listed > 0 ? listed : Infinity, learned?.get("audio:" + row.id) ?? Infinity);
    if (Number.isSafeInteger(cap) && cap > 0) caps.set(row.id, Math.min(cap, caps.get(row.id) ?? Infinity));
    else return row;
    return { ...row, supported_parameters: settings };
  });
  return caps.size ? { caps, catalog: { ...catalog, audio } } : null;
}

// Vision's SDK runner passes empty chat options. On a checked listener without
// a priced request guard, honour the bound graph (or apply the usual default)
// and keep the answer within the model's own limits when known.
function visionLimit(wf, nodeId, model) {
  const node = wf.graph.nodes.find(n => String(n.id) === nodeId);
  const row = wf.catalog?.chat?.find(m => m.id === model);
  const positive = (v, fallback) => Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : fallback;
  return Math.min(positive(node?.fields?.maxTokens, DEFAULT_CHAT_OUTPUT_TOKENS),
    positive(row?.max_output_tokens, Infinity), positive(row?.context_length, Infinity));
}

// A long recording can become several individually billable calls. Reject
// the SDK's plan before it starts the first one. It can still convert a file
// into a supported format when the result needs just one request.
function singleTranscription(io) {
  return { ...io, link: false, run(job) {
    if (job.count !== 1) {
      throw Object.assign(new Error("This recording needs more than one transcription request. Trim the audio first. No part was sent."),
        { code: "REQUEST_EXCEEDS_QUOTE" });
    }
    return io.run(job);
  } };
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
  // Use the SDK's provider marker for every paid step, including those using
  // the same model or URL as a sibling. An endpoint is a separate, unpaid
  // request and still needs its own identity on a direct run.
  if (typeof wf.run !== "function" || !nodes.some(n => n.type === "endpoint" || NODE_TYPES[n.type]?.network)) return;
  const types = new Map(nodes.map(n => [String(n.id), n.type]));
  const run = wf.run;
  wf.run = async function (inputs, options = {}) {
    const byStep = new Map(), trims = [];
    // A reused SDK workflow can learn a lower limit from a rejection. Fit
    // it here too. Let the SDK remember new caps, but keep it from buying
    // several parts with a single hosted allowance.
    const learned = this._promptCaps;
    const speech = singleSpeech && singleSpeechModels(this.catalog, nodes, learned);
    const receiver = speech ? Object.assign(Object.create(this), { catalog: speech.catalog }) : this;
    if (speech && learned) {
      const held = new Set([...speech.caps.keys()].map(id => "audio:" + id));
      receiver._promptCaps = {
        get: key => held.has(key) ? undefined : learned.get(key),
        set: (key, value) => learned.set(key, value),
      };
    }
    const finish = step => {
      if (step.closed) return;
      step.closed = true;
      if (step.calls) step.calls = finishAttempts(step.calls, spend);
      if (step.pending) {
        for (const price of step.pending) spend.add(price);
        step.pending.clear();
      }
    };
    const onProgress = evt => {
      const nodeId = String(evt.nodeId);
      if (evt.type === "node-start") {
        const type = types.get(nodeId);
        const calls = MAKERS.has(type) ? [] : null;
        const step = { calls, pending: spend && !calls && NODE_TYPES[type]?.network ? new Set() : null };
        if (NODE_TYPES[type]?.network) byStep.set(nodeId, step);
        request.enterWith({ client: wf.client, nodeId, type, calls, step, fit(model, text) {
          const cap = speech?.caps?.get(model);
          if (!cap || typeof text !== "string") return text;
          // The byte unit is declared by the cap held out of the SDK's copy.
          const row = wf.catalog.audio.find(m => m?.id === model);
          const from = speechLength(text, row);
          if (from <= cap) return text;
          const fitted = fitSpeechText(text, cap, row);
          const trim = { nodeId: evt.nodeId, name: evt.name, from, to: speechLength(fitted, row), cap,
            ...(utf8Speech(row) ? { unit: "bytes" } : {}) };
          trims.push(trim);
          // The engine treats progress observers as best effort.
          try { Promise.resolve(options.onProgress?.({ type: "prompt-trimmed", ...trim })).catch(() => {}); } catch {}
          if (!fitted) throw Object.assign(new Error(`the speech prompt cannot fit the quoted ${utf8Speech(row) ? "byte" : "character"} limit`), { code: "REQUEST_EXCEEDS_QUOTE" });
          return fitted;
        } });
      } else if (byStep.has(nodeId) && ["node-done", "node-error", "node-gated", "node-skipped"].includes(evt.type)) {
        finish(byStep.get(nodeId));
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
      for (const [id, step] of byStep) {
        finish(step);
        const record = result?.nodes?.[id];
        if (record && step.calls) attempts.set(record, step.calls);
        if (record && step.dispatches != null) dispatches.set(record, step.dispatches);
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
 * A checked hosted transcription uploads the recording. The request guard
 * can then measure the bytes sent instead of trusting a link to a file.
 */
export function guardCostReports(wf, { spend = null, singleSpeech = false, checkedHosted = false, pricedRequests = null } = {}) {
  if (!wf || !wf.client || wf.client[GUARDED]) return wf;
  const fileOnly = new Set((pricedRequests ?? []).filter(l => l?.endpoint === "transcribe").map(l => String(l.nodeId)));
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
          const current = request.getStore();
          const scope = current?.client === guarded ? current : null;
          const invoke = call => {
            if (!unbilled && spend?.reached()) throw spend.refuse();
            if (scope?.type === "tts" && prop === "audio") args[1] = scope.fit(args[0], args[1]);
            if (scope?.type === "transcribe" && prop === "transcription" && (checkedHosted || fileOnly.has(scope.nodeId))) {
              args[3] = singleTranscription(args[3]);
            }
            if (scope?.type === "vision" && prop === "chat" && checkedHosted && pricedRequests == null) {
              args[2] = { ...args[2], max_tokens: visionLimit(wf, scope.nodeId, args[1]) };
            }
            // Called as client.method(): run on the real client. Called detached: keep the caller's `this`.
            return value.apply(this === guarded ? target : this, args.map(a => checkedArg(a, spend, call, scope?.step)));
          };
          return prop === "chat" && scope?.calls ? trackAttempt(scope, invoke) : invoke();
        });
      }
      return wrapped.get(value);
    },
  });
  wf.client = guarded;
  guardRun(wf, singleSpeech, spend);
  return wf;
}
