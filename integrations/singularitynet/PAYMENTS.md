# MPE payment integration — design against the shared pay layer

Shared layer contract (src/pay/route-core.mjs `createPaymentRoute` +
src/pay/money.mjs): issueQuote → detect/confirm → settle at
min(actual × 6/5, deposit) with the rate pair locked at quote; journaled
owed-sends; three-leg receipt {callerPayment, modelPayment (derived,
labelled), refund} — refunds in the asset paid.

`nanoodle_snet/pay.py` implements that contract's *accounting* for the
MPE rail. This file records what MPE can and cannot express, so nobody
discovers a seam at activation.

## Mapping

| Layer step | MPE realisation |
|---|---|
| Quote | Wrap-issued quote: fixed `price_in_cogs` from the service metadata + a locked rate pair {FET/USD reference, timestamp} + 30-min TTL (the layer's NEAR/NanoUSD posture). |
| Deposit | The caller's MPE channel authorisation. There is no per-call deposit message; the channel balance is the deposit. |
| Detect/confirm | The daemon validates the channel + signature before proxying the call; the wrap sees only confirmed calls. |
| Run | Dispatcher runs the Nanoodle workflow via the MCP endpoint. |
| Settle | Wrap instructs the claim: `min(actual × 1.2, quote)` in cogs at the locked rate (pay.py `settle()`). With fixed catalogue prices the quote already equals est. cost × 1.2, so a normal claim is the full price; a cheaper-than-estimate run claims less. |
| Refund (in asset paid) | The unclaimed remainder **never leaves the caller's channel**. On failure the claim is 0 — a full refund by non-movement. |
| Receipt | Three-leg JSON record emitted per call by the wrap (callerPayment = claim, modelPayment = derived cost leg at the locked rate, refund = unclaimed remainder + mechanism string), journaled alongside the daemon's metering records. |

## Seams — what SNET cannot express

- **S-SNET-1 — No refund *transfer*.** Once an amount is claimed from a
  channel, MPE gives the provider no way to send any of it back. All
  refund semantics must be realised *before* the claim: claim less, or
  claim 0 on failure. A post-claim refund (e.g. a late quality dispute)
  is an out-of-band operator action, exactly the policy shape the x402
  rail has — it is not automatable in-protocol.
- **S-SNET-2 — Quote TTL is wrap-enforced only.** Channels outlive
  quotes and the chain cannot see our locked rate pair. The wrap rejects
  stale quote ids server-side; a caller who bypasses the wrap and calls
  the daemon directly pays the metadata price, not a quoted price.
- **S-SNET-3 — The three-leg receipt is not a protocol artifact.** It is
  wrap-emitted and journaled by us; the daemon's own metering records
  show claims, not legs. Auditing a receipt means joining our journal to
  the daemon's claim log by channel id + timestamp.
- **S-SNET-4 — Free calls are per-address, not per-method.** The
  daemon's free-call allowance (`free_calls` in metadata groups,
  `private_key_for_free_calls` signer) applies to the whole service.
  RevivePhoto's free tier is *one method* (AssessDamage) of a paid
  service, so the per-method rule is enforced in the dispatcher: the
  paid rpc refuses free-call context, the free rpc refuses paid context.
- **S-SNET-5 — HaaS mode demotes the adapter to observe-only.** If the
  hoster runs the daemon, claims happen in their metering, not ours:
  `settle()` output becomes advisory, receipts are reconstructed from
  hoster metering reports, and S-SNET-1 applies with no wrap-side
  mitigation at all. The custody-vs-HaaS decision (Mikkel's) therefore
  also decides how much of the layer contract we can honour.
- **S-SNET-6 — Rate drift lands on us.** Claims are in cogs; the locked
  pair is a USD accounting fiction the chain never sees. FET movement
  between quote and claim changes the USD realised — the same posture
  as the other rails (locked pair, our risk), stated here so it is a
  decision, not a surprise.

## What is NOT built (by design, activation-time)

No channel opening, no claim submission code, no key handling: the
daemon does all of it once Mikkel's custody decision + registration are
done. pay.py is the accounting the daemon's claim step will call.
