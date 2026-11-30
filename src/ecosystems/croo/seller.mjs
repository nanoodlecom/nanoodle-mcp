import { parseUsdNano, usdNanoToAtomic } from "../../pay/money.mjs";
import { check, hash, copy, uint, address, same } from "../acp/journal.mjs";
import { CROO_SERVICES, USDC_PEG_PAIR, formatUsdc, serviceById, validateServices } from "./services.mjs";

/**
 * CROO CAP seller core — inactive by default, transport-free.
 *
 * Sells the fixed-price services in ./services.mjs on CROO's CAP protocol
 * (Base, USDC escrow in CAPVault) and maps CAP's order lifecycle onto the
 * shared pay layer's contract (src/pay/route-core.mjs):
 *
 *   CAP negotiation (pending → accepted)  ==  QUOTE. Terms, fixed price and
 *     acceptance criteria are agreed up front; nothing is re-quoted later.
 *   OrderPaid (USDC locked in CAPVault)   ==  the caller's payment leg.
 *     The price is snapshotted into the journal at this moment ("Lock")
 *     together with the fee split; later registry price changes and fee
 *     schedule changes cannot move a locked order.
 *   OrderCleared (delivery hash on-chain, vault split executed)  ==
 *     SETTLE. The journal assembles the shared three-leg receipt:
 *     callerPayment (the escrow lock fact), modelPayment (the downstream
 *     workflow cost, derived at the USDC peg and labelled derived), and
 *     refund (null on a clear).
 *   OrderRejected / OrderExpired from paid  ==  REFUND, expressed as the
 *     receipt's refund leg in the asset paid (USDC) for the full locked
 *     amount.
 *
 * Conformance seams — where CAP cannot express the shared contract
 * natively, and how this adapter reconciles each:
 *
 *  1. Settle is escrow-event-driven, not core-driven. Route-core settles
 *     after the run and returns change from a deposit; CAP locks the full
 *     fixed price in the vault at OrderPaid and the vault settles at
 *     OrderCleared. This adapter never moves settlement money: it
 *     verifies the vault's fee/provider split against the locked snapshot
 *     and the injected fee, and records the receipt. A split that does
 *     not match the snapshot fails closed to review_required.
 *  2. Refund is protocol-native. CAPVault auto-refunds the requester on
 *     rejection/expiry from paid; there is no sendBack() for this layer
 *     to call and no refund transfer for it to execute. The refund is
 *     recorded as the receipt's refund leg with the protocol's terminal
 *     (or RefundExecuted) event hash as its ref and
 *     executedBy: "cap-protocol" — the record claims reconciliation,
 *     never execution.
 *  3. No deposit/change lifecycle. The CAP price is fixed per service and
 *     escrowed in full, so the shared min(actual + 20%, deposit) formula
 *     does not apply to the caller's money. The model leg is the
 *     provider's own downstream cost; provider margin is protected by
 *     the fail-closed economics gate below (injected fee + downstream
 *     cost cap checked before delivery), not by a change refund.
 *  4. The protocol fee is injected, never hardcoded. CROO's published
 *     protocol fee is 10% of order value, currently waived, planned
 *     2026 Q4 — a schedule that will move. Construction fails closed
 *     without an operator-supplied platformFeeBps stating the fee in
 *     force at composition time (0 while waived).
 *  5. Evidence is finalized-only. Only order views whose provenance is
 *     finalized_rpc advance money states; CROO's WS notifications are a
 *     composition-layer trigger, never evidence.
 *
 * All chain and execution access is injected; this module contains no
 * network, key, wallet or signing code:
 *   events.readOrder(orderId) -> finalized order view:
 *     { orderId, serviceId, requester, provider, asset: "USDC",
 *       amountAtomic, status: "negotiating"|"paid"|"cleared"|"rejected"|"expired",
 *       input: { <service input name>: string, ... },
 *       slaExpiresAt: ms epoch (once paid), deliveryHash: "0x…"|null,
 *       events: [{ name: "OrderCreated"|"OrderPaid"|"OrderCleared"|
 *                  "OrderRejected"|"OrderExpired"|"RefundExecuted",
 *                  args, transactionHash, blockHash, blockNumber }],
 *       provenance: { source: "finalized_rpc" } }
 *     OrderPaid args carry { requester, amount }; OrderCleared args carry
 *     { feeAtomic, providerAtomic } — the vault split this layer verifies.
 *   workflow.run({ service, workflow, args, idempotencyKey, signal })
 *     -> { deliverable, resultDigest (sha256 hex), costUsd }
 *   deliver.hashDelivery(deliverable) -> "0x" + keccak256 hex
 *   deliver.submit({ orderId, deliveryHash, signal })
 *
 * Composition is a later operator step: no CLI/HTTP wiring exists here,
 * and the agent's DID/wallet registration on CROO is a separate go.
 */

export function capFeeAtomic(priceAtomic, platformFeeBps) {
  return ((BigInt(priceAtomic) * BigInt(platformFeeBps) + 9999n) / 10000n).toString();
}

export function validateCrooEconomics(e) {
  check(e && Number.isSafeInteger(e.platformFeeBps) && e.platformFeeBps >= 0 && e.platformFeeBps < 10000,
    "CAP_FEES_REQUIRED");
  for (const k of ["maxDownstreamUsdAtomic", "minMarginUsdAtomic"])
    check(uint(e[k]) && BigInt(e[k]) <= BigInt(Number.MAX_SAFE_INTEGER), "ECONOMICS_CONFIG_REQUIRED");
  return { platformFeeBps: e.platformFeeBps };
}

export function createCrooSeller({ enabled = false, journal, events, deliver, workflow,
  services = CROO_SERVICES, economics, provider, now = Date.now, timeoutMs = 5000 } = {}) {
  if (!enabled) return Object.freeze({ handle: async () => ({ status: "disabled" }) });
  validateServices(services);
  validateCrooEconomics(economics);
  // Fail closed on margin for EVERY service at composition time, using the
  // injected fee — a service whose locked price cannot cover the fee plus
  // the downstream cost cap plus the margin floor must never be sellable.
  for (const s of services) {
    const price = BigInt(s.priceAtomic);
    check(price - BigInt(capFeeAtomic(s.priceAtomic, economics.platformFeeBps))
      - BigInt(economics.maxDownstreamUsdAtomic) >= BigInt(economics.minMarginUsdAtomic),
      "MARGIN_BELOW_FLOOR");
  }
  check(address(provider), "CROO_PROVIDER_REQUIRED");
  check(journal && events && deliver && workflow
    && typeof events.readOrder === "function"
    && typeof deliver.hashDelivery === "function" && typeof deliver.submit === "function"
    && typeof workflow.run === "function", "CROO_BOUNDARY_REQUIRED");
  check(Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 60000, "CROO_TIMEOUT_INVALID");
  // Detach all operator configuration from caller-owned mutable objects.
  services = copy(services);
  economics = Object.fromEntries(["platformFeeBps", "maxDownstreamUsdAtomic", "minMarginUsdAtomic"]
    .map(k => [k, economics[k]]));
  provider = provider.toLowerCase();
  const queues = new Map(), active = new Map(), cancelled = new Set();
  const save = (key, record, state, extra = {}) => journal.put(key, { ...record, ...extra, state });
  async function bounded(key, fn) {
    check(!cancelled.has(key), "CROO_OPERATION_INTERRUPTED");
    const controller = new AbortController(); active.set(key, controller);
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => fn(controller.signal)),
        new Promise((_, reject) => {
          const fail = () => reject(new Error("CROO_OPERATION_INTERRUPTED"));
          controller.signal.addEventListener("abort", fail, { once: true });
          timer = setTimeout(() => controller.abort(), timeoutMs);
        }),
      ]);
    } finally { clearTimeout(timer); active.delete(key); }
  }
  function bindOrder(view, orderId) {
    const service = serviceById(services, view?.serviceId);
    check(view && view.orderId === orderId && service
      && same(view.provider, provider) && address(view.requester) && !same(view.requester, provider)
      && view.asset === "USDC" && uint(view.amountAtomic) && BigInt(view.amountAtomic) > 0n
      && ["negotiating", "paid", "cleared", "rejected", "expired"].includes(view.status)
      && view.provenance?.source === "finalized_rpc", "CROO_ORDER_BINDING_INVALID");
    return { service, binding: { orderId, serviceId: view.serviceId,
      requester: view.requester.toLowerCase(), provider,
      amountAtomic: view.amountAtomic } };
  }
  function orderArgs(view, service) {
    const input = view.input;
    check(input && Object.getPrototypeOf(input) === Object.prototype
      && Object.keys(input).sort().join(",") === [...service.inputs].sort().join(",")
      && Object.values(input).every(v => typeof v === "string" && v.length > 0 && v.length <= 65536),
      "CROO_INPUT_INVALID");
    return Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)));
  }
  function funded(view) {
    const event = view.events?.find(e => e.name === "OrderPaid"
      && same(e.args?.requester, view.requester) && uint(String(e.args?.amount ?? ""))
      && BigInt(String(e.args.amount)) === BigInt(view.amountAtomic));
    check(event, "CROO_FUNDING_UNVERIFIED");
    return { transactionHash: event.transactionHash, blockHash: event.blockHash,
      blockNumber: event.blockNumber, amountAtomic: view.amountAtomic, asset: "USDC", earned: false };
  }
  function receipt(r, refund, settlement) {
    return { schema: "nanoodle.croo.receipt.v1", orderId: r.binding.orderId,
      service: r.binding.serviceId, asset: "USDC", network: "base",
      legs: {
        callerPayment: { ref: r.funding.transactionHash, from: r.binding.requester, to: "cap-vault",
          amountAtomic: r.lockedPriceAtomic, amountUsd: formatUsdc(BigInt(r.lockedPriceAtomic)) },
        modelPayment: r.run ? { derived: true, amountUsd: r.run.costUsd, amountAtomic: r.run.costAtomic } : null,
        refund,
      }, settlement };
  }
  function terminal(key, r, view) {
    if (!["cleared", "rejected", "expired"].includes(view.status)) return null;
    if (r.state === "cleared" || r.state === "refunded" || r.state === "closed_unpaid") return r;
    if (view.status === "cleared") {
      const cleared = view.events?.find(e => e.name === "OrderCleared");
      // The delivery hash on-chain resolves an uncertain submit without
      // submitting again; a clear we cannot attribute to our delivery is
      // not our settlement.
      check(r.deliveryHash && view.deliveryHash === r.deliveryHash && cleared
        && uint(String(cleared.args?.feeAtomic ?? "")) && uint(String(cleared.args?.providerAtomic ?? ""))
        && String(cleared.args.feeAtomic) === r.feeAtomic
        && String(cleared.args.providerAtomic) === r.providerAtomic,
        "CROO_CLEAR_UNVERIFIED");
      return save(key, r, "cleared", { receipt: receipt(r, null,
        { transactionHash: cleared.transactionHash, feeAtomic: r.feeAtomic,
          providerAtomic: r.providerAtomic, asset: "USDC" }), reviewCode: null });
    }
    const event = view.events?.find(e => e.name === (view.status === "rejected" ? "OrderRejected" : "OrderExpired"));
    check(event, "CROO_TERMINAL_UNVERIFIED");
    if (!r.funding) {
      // First sight may already be terminal: paid evidence in this same
      // view still earns the refund leg — the escrow fact rules, and the
      // refunded amount is whatever was actually escrowed.
      let fundingFact = null;
      try { fundingFact = funded(view); } catch { /* never paid */ }
      if (!fundingFact) return save(key, r, "closed_unpaid",
        { terminalRef: event.transactionHash, reviewCode: null });
      const feeAtomic = capFeeAtomic(view.amountAtomic, r.economics.platformFeeBps);
      r = save(key, r, r.state, { funding: fundingFact, lockedPriceAtomic: view.amountAtomic,
        feeAtomic, providerAtomic: (BigInt(view.amountAtomic) - BigInt(feeAtomic)).toString() });
    }
    const refundEvent = view.events?.find(e => e.name === "RefundExecuted");
    return save(key, r, "refunded", { receipt: receipt(r,
      { ref: (refundEvent ?? event).transactionHash, to: r.binding.requester,
        amountAtomic: r.lockedPriceAtomic, amountUsd: formatUsdc(BigInt(r.lockedPriceAtomic)),
        kind: "refund", executedBy: "cap-protocol" }, null), reviewCode: null });
  }
  async function processOrder(orderId) {
    check(typeof orderId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(orderId), "CROO_ORDER_ID_INVALID");
    const key = orderId;
    let r = journal.get(key);
    try {
      const view = await bounded(key, signal => events.readOrder(orderId, signal));
      const { service, binding } = bindOrder(view, orderId);
      const bindingHash = hash(binding);
      if (r) check(r.bindingHash === bindingHash, "CROO_ORDER_CHANGED");
      if (!r) {
        const args = orderArgs(view, service);
        r = save(key, { bindingHash, binding, inputDigest: hash(args), economics,
          accounting: "escrow_is_not_revenue" }, "negotiating");
      }
      const done = terminal(key, r, view); if (done) return done;
      // Never roll back or retry an uncertain effect after a process restart.
      if (r.state.endsWith("_intent")) return save(key, r, "review_required", { reviewCode: "CROO_EFFECT_OUTCOME_UNKNOWN" });
      if (r.state === "review_required" || r.state === "submitted") return r;
      check(!cancelled.has(key), "CROO_OPERATION_INTERRUPTED");
      check(!(r.state !== "negotiating" && view.status === "negotiating"), "CROO_ORDER_REGRESSED");
      if (r.state === "negotiating") {
        if (view.status !== "paid") return r;
        const fundingFact = funded(view);
        // Lock: the amount escrowed must be the registry price in force
        // right now; from this transition on, the journal snapshot rules.
        check(view.amountAtomic === service.priceAtomic, "CROO_LOCK_AMOUNT_MISMATCH");
        check(Number.isSafeInteger(view.slaExpiresAt) && view.slaExpiresAt > now(), "CROO_SLA_INVALID");
        const feeAtomic = capFeeAtomic(service.priceAtomic, economics.platformFeeBps);
        r = save(key, r, "locked", { funding: fundingFact, lockedPriceAtomic: service.priceAtomic,
          feeAtomic, providerAtomic: (BigInt(service.priceAtomic) - BigInt(feeAtomic)).toString(),
          slaExpiresAt: view.slaExpiresAt });
      }
      if (r.state === "locked") {
        check(view.status === "paid", "CROO_ORDER_NOT_PAID");
        funded(view);
        check(now() < r.slaExpiresAt, "CROO_SLA_ELAPSED");
        const args = orderArgs(view, service);
        check(hash(args) === r.inputDigest, "CROO_INPUT_CHANGED");
        r = save(key, r, "run_intent");
        const result = await bounded(key, signal => workflow.run(
          { service: service.id, workflow: service.workflow, args, idempotencyKey: key, signal }));
        let costAtomic;
        try { costAtomic = usdNanoToAtomic(parseUsdNano(result?.costUsd), USDC_PEG_PAIR); }
        catch { check(false, "CROO_RUN_INVALID"); }
        check(typeof result?.deliverable === "string" && result.deliverable.length > 0
          && Buffer.byteLength(result.deliverable) <= 1048576
          && /^[a-f0-9]{64}$/.test(result.resultDigest ?? "")
          && costAtomic <= BigInt(economics.maxDownstreamUsdAtomic), "CROO_RUN_INVALID");
        const deliveryHash = deliver.hashDelivery(result.deliverable);
        check(/^0x[a-f0-9]{64}$/.test(deliveryHash), "CROO_DELIVERY_HASH_INVALID");
        r = save(key, r, "ready", { run: { costUsd: String(result.costUsd),
          costAtomic: costAtomic.toString(), resultDigest: result.resultDigest },
          deliverable: result.deliverable, deliveryHash });
      }
      if (r.state === "ready") {
        check(view.status === "paid", "CROO_ORDER_NOT_PAID");
        funded(view);
        check(now() < r.slaExpiresAt, "CROO_SLA_ELAPSED");
        r = save(key, r, "submit_intent");
        await bounded(key, signal => deliver.submit({ orderId, deliveryHash: r.deliveryHash, signal }));
        return save(key, r, "submitted");
      }
      return r;
    } catch {
      // Injected-interface exception text never reaches callers, disk, or logs.
      // No retry, approval or earned-revenue inference here.
      if (r) return save(key, r, "review_required", { reviewCode: "CROO_REVIEW_REQUIRED" });
      return { state: "rejected_input", code: "CROO_INPUT_OR_PROOF_INVALID" };
    }
  }
  return Object.freeze({
    handle(orderId) {
      const previous = queues.get(orderId) ?? Promise.resolve();
      const next = previous.catch(() => {}).then(() => processOrder(orderId));
      queues.set(orderId, next);
      next.finally(() => { if (queues.get(orderId) === next) queues.delete(orderId); }).catch(() => {});
      return next;
    },
    cancel(orderId) {
      cancelled.add(orderId); active.get(orderId)?.abort();
      const r = journal.get(orderId);
      if (r && !["cleared", "refunded", "closed_unpaid"].includes(r.state))
        save(orderId, r, "review_required", { reviewCode: "CROO_OPERATION_INTERRUPTED" });
    },
  });
}
