# Paying for custom workflows in NEAR

nanoodle-mcp sells workflow runs for native NEAR or Circle-issued USDC on NEAR. An agent can compose its own
workflow graph, ask what it will cost, pay one NEAR transfer, get the result, and
receive the unused part of its deposit back in the same asset. Nobody needs a Nanoodle account or API key.

An [eligible custom workflow](#which-graphs-a-paid-server-will-run) with
no model steps or creator payout can run immediately with no deposit.
The native NEAR examples below retain their original amount fields. See
[USDC on NEAR](#usdc-on-near) for token payments and [the browser studio](#browser-studio) for the website.

This document covers the design and how to operate it. It describes NEAR **testnet** by
default. Mainnet is a configuration change; read [Limitations](#limitations) before you
switch.

The hosted mainnet endpoint is **https://near.nanoodle.com/mcp**, with
`nanoodle.near` as the merchant. A real payment, automatic detection, workflow
run and refund were verified on 2026-11-13; see [Live mainnet verification](#live-mainnet-verification).

- [The flow in one picture](#the-flow-in-one-picture)
- [Pricing vocabulary](#pricing-vocabulary)
- [Worked example](#worked-example)
- [Tools and arguments](#tools-and-arguments)
- [Quote, receipt and price shapes](#quote-receipt-and-price-shapes)
- [Configuration](#configuration)
- [Rates and the swap margin](#rates-and-the-swap-margin)
- [One server, both rails](#one-server-both-rails)
- [NEAR endpoint and wallet payments](#near-endpoint-and-wallet-payments)
- [USDC on NEAR](#usdc-on-near)
- [Browser studio](#browser-studio)
- [Which graphs a paid server will run](#which-graphs-a-paid-server-will-run)
- [Durable state](#durable-state)
- [On-chain verification](#on-chain-verification)
- [Refunds](#refunds)
- [Threat model](#threat-model)
- [Limitations](#limitations)
- [Module layout](#module-layout)

## The flow in one picture

```
agent                              nanoodle-mcp (NEAR mode)                NEAR RPC
  |  price_noodle {graph, inputs}     |                                        |
  |---------------------------------->|  validate + itemize (free, no quote)   |
  |<----------------------------------|                                        |
  |  run_noodle {graph, inputs}       |                                        |
  |---------------------------------->|  validate fully, price, lock rate,     |
  |<---------- quote -----------------|  store quote (pending, 30 min)         |
  |                                                                            |
  |  ONE native transfer of exactly quote.amountYocto to quote.payTo --------->|
  |                                                                            |
  |  run_noodle {graph, inputs,       |                                        |
  |   _payment_id, _payment_tx,       |  tx status (FINAL) ------------------->|
  |   _payment_sender}                |<---------------------------------------|
  |---------------------------------->|  check, consume tx hash (durable),     |
  |                                   |  run ONCE on NanoGPT, settle           |
  |                                   |  refund transfer --------------------->|
  |<----- result + receipt -----------|                                        |
  |  (same call again)                |                                        |
  |---------------------------------->|  replay stored outcome, never re-run   |
```

1. **Quote.** The agent calls a paid tool with no payment arguments. The server checks the
   call completely before it quotes: argument shapes, graph safety, caps, and that every
   paid node can be priced. It then returns a quote. A quote has a payment id, the merchant
   account, the network, the exact amount in yoctoNEAR and as a NEAR decimal, an expiry, and
   the itemized pricing. The amount ends in a small random *dust* that makes it unique among
   open quotes, so the amount identifies the quote.
2. **Pay.** The agent (or its human) sends **one** native NEAR transfer of exactly that
   amount to the merchant account. One transaction with one `Transfer` action and no other
   actions.
3. **Run.** The agent repeats the same call with the same arguments, plus `_payment_id`, the
   transaction hash (`_payment_tx`) and the account it paid from (`_payment_sender`). The
   server reads the transaction from RPC at `FINAL` finality and checks it (see
   [On-chain verification](#on-chain-verification)). It records the transaction hash as
   consumed before anything runs, then runs the workflow once.
4. **Settle.** The charge is `min(actual model cost + 20% service fee, deposit)`, where the
   deposit is the quoted one without its dust, so the dust comes back with the change
   (change below the 0.00001 NEAR minimum refund is added to the charge instead). It is
   converted at the NEAR/USD rate locked into the quote (with the swap margin, if the
   operator set one; see [Rates and the swap margin](#rates-and-the-swap-margin)). The graph that ran is the graph
   that was priced (see [The run is bound to the price](#the-run-is-bound-to-the-price)). The server returns the rest to the
   paying account in one NEAR transfer. The result carries a receipt with the charge, the
   refund, both transaction hashes and explorer links.
5. **Replay.** Repeating the call with the same `_payment_id` returns the stored outcome. It
   never runs, charges or refunds again.

What a run that fails costs depends on the quote's [terms](#sale-terms-nanoodle_sale_terms). A new
quote (`exact-1`) charges the model cost of the steps that ran, with no service fee, also when
no finished output comes back, and returns the rest. A `deposit-1` quote refunds the **whole
deposit**, and the provider costs already incurred are the operator's loss. A paid call
that the server's checks refuse when it is paid (for example a quote issued before an
upgrade tightened them) never starts, and its receipt says no model work was done.

## NEAR endpoint and wallet payments

The same server process can expose a second hostname where NEAR is the default.
Both listeners use the **same Nano funding wallet**, serialized wallet queue,
workflow registry, generated files and NEAR ledger. Do not start another process
with the same Nano seed or state directory.

On an existing Nano-paid deployment, add these variables to its service environment:

```dotenv
NEAR_MERCHANT=your-merchant.near
NEAR_NETWORK=mainnet
NEAR_PRIVATE_KEY=ed25519:YOUR_MERCHANT_REFUND_KEY
NEAR_SERVE=127.0.0.1:18403
NEAR_PUBLIC_URL=https://near.nanoodle.com
NEAR_PUBLIC_ALIASES=https://mcp-near.nanoodle.com
NEAR_USDC=1
```

Keep the existing `NANO_SEED` / `NANO_PRIVATE_KEY` and primary `--serve` /
`--charge-usd` settings. `--near-serve` and `--near-public-url` are equivalent
CLI flags. Fund the merchant with NEAR before enabling it: the server verifies
its full-access refund key on chain, and the merchant pays refund gas. An
unfunded implicit account does not yet exist. If verification fails on a dual
deployment, Nano keeps serving and the NEAR listener offers no runnable tools.

Point the new hostname at the existing host, terminate HTTPS, and proxy to the
second listener. For Caddy:

```caddyfile
near.nanoodle.com, mcp-near.nanoodle.com {
    reverse_proxy localhost:18403
}
```

The old `mcp-near.nanoodle.com` hostname remains an alias. Connect an agent to
`https://near.nanoodle.com/mcp`. No `_pay_with` argument
is needed there. The primary endpoint continues to default to Nano; its NEAR
quotes link to the same NEAR payment page.

Choose a free local port for the second listener. If that port cannot bind,
the server logs the error and keeps the primary paid endpoint serving.

1. A paid tool returns `payment.payUrl`, `payment.watchUrl` and
   `payment.statusUrl`, alongside the exact amount and expiry.
2. The agent shows **only the pay URL** to the user, then opens the watch URL
   (SSE), or long-polls the status URL with `?wait=1`.
3. The user connects a NEAR wallet on the payment page and approves **one
   native Transfer** of the exact deposit. NEAR Connect handles wallet selection;
   no private key or access key is given to this server. A manual transfer can
   also be confirmed on that page with its sender account and hash.
4. The page submits the hash to `POST /near/pay/:id`. The existing FINAL
   verification, transaction reuse checks and wrong/late-payment refund rules
   apply. Acceptance is persisted as `paid`, without running a model or storing
   workflow inputs. A reload retries confirmation of the saved transaction;
   an uncertain wallet result does not offer another payment automatically.
5. The monitor ends with `status: "paid"`, `done: true` and `next`. The agent
   repeats the original tool call with **only `_payment_id` added**. The server
   runs once, pays models from the shared Nano pool, and returns unused NEAR
   to the actual transaction signer. The original arguments remain bound to
   the quote, and accepted payments survive restarts. A paid quote waits for
   that call until its run deadline (`runBy` in the monitor and status: one
   quote lifetime after the quote expires by default,
   `--near-paid-run-window-min`). If the call has not started by then, the
   workflow never runs and the whole deposit is refunded automatically.
   Repeating the call before the payment is seen returns a retryable
   "has not been seen yet" result with `payment.status: "pending"`, not a
   protocol error.

Agents with their own signing wallet can still pay directly with
`_payment_id`, `_payment_tx` and `_payment_sender`. There is no automatic
NEAR-to-Nano swap: NEAR is received and refunded natively; the existing Nano
float pays model invoices.

### Automatic transfer detection

One shared watcher checks finalized NEAR blocks. It normally waits two
seconds between scans and backs off after errors. While quotes
are outstanding it checks the merchant's account changes and includes the
USDC contract when a quote uses it. It resolves receipt IDs with
`EXPERIMENTAL_receipt_to_tx` and runs the same FINAL payment verifier.
The native, USDC and batch checks for a single observation share a finalized
transaction response. A retry reads the transaction again.
An exact amount matching a quote is accepted automatically; the caller does not
need to paste a transaction hash. A payment must be in a block created after
its quote for automatic matching. A late exact payment for a retained quote is
refunded in full. An unmatched top-up is not treated as a workflow purchase.
Wrong-amount payments can still be confirmed explicitly for a full refund.
While a paid quote's payment window is open (until one hour after it
expires, or until its run deadline if it is still waiting for its call) the
watcher also returns a second transfer of its exact amount, and a batch of
native Transfer actions that adds up to a watched quote's amount, in full to
the signer. The window is measured when the watcher processes the transfer,
so one it first sees after an outage longer than the window is returned only
if someone presents it. A transfer someone presented with another payment id still pays
the quote whose exact amount it carries, but only as a contested payment that
gives way to that quote's own exact payment (see
[Transfers no quote can use](#transfers-no-quote-can-use)).

The processed block cursor is durable. If an RPC returns malformed discovery
data or lacks the requested receipt or historical block hash, the watcher
tries another configured RPC. It also tries another peer when a transaction
found through a finalized receipt is unknown to the first peer or its
transaction lookup times out. A receipt in the newest finalized block can
arrive before the transaction's other receipts finish. On `TX_NOT_FINAL` the
watcher waits up to two seconds and checks the same transaction once more.
Only one transaction in that block gets this retry. Older blocks and other
errors follow the usual backoff. The watcher still verifies FINAL status, the
transfer, and the matching quote before accepting payment. When no peer can
complete the read, the cursor stays unchanged and the watcher retries with backoff.
If the RPC was only unreachable (rate limited, timed out, syncing or a server
error), new quotes stay open for up to one minute after the last complete scan
while the watcher retries at least every ten seconds. Every quote still needs
its own fresh finalized funding read. A chain disagreement, a stale head or an
unfinished transaction closes new quotes at once. `GET /near/health` shows the
failure in `watcher.error` during that minute.
When recovering a large gap, the watcher saves the last fully checked block
and the new finalized tip. It checks every intervening block that could
contain a payment and verifies the join by height and hash. It checks the
latest tip first if necessary, then shares the block budget between newer
and older receipts. When the tip moves again, coverage can advance through
the completed interval only after the original endpoint is verified. An
initial scan or an older checkpoint without these endpoints still uses the
full quote window. Re-reading a receipt cannot spend twice: the
payment gate keeps the consumed transaction hashes. `GET /near/health` reports
the watcher cursor and status without exposing workflow inputs.

Automatic detection needs an RPC that supports `EXPERIMENTAL_changes` and
`EXPERIMENTAL_receipt_to_tx` with receipt-to-transaction tracking. Public
FastNEAR RPC was checked read-only on mainnet on 2026-11-13. Explicit
confirmation remains available when transaction verification is healthy.

### Live mainnet verification

On 2026-11-13 a temporary payer sent
[0.003192 NEAR to nanoodle.near](https://nearblocks.io/txns/qF4e5cGJDBqXdoqpmLnQrrtBi7XR2NSeF6orRHcR5LT).
The shared watcher accepted it without a payment POST or caller-supplied hash.
The original `run_noodle` call resumed with only `_payment_id`, ran a small text
workflow on NanoGPT using the existing Nano wallet, and returned a receipt.
The model cost was $0.00000689; with the 20% service fee the charge was
$0.000008268, or 0.00000249036144578313253 NEAR at the locked rate.
[The remaining 0.00318950963855421686747 NEAR](https://nearblocks.io/txns/54CkAs3dK2Tf1u4LNX2Hn5qTCvKkW5ncPYmABMrjhQxs)
returned to the actual payer at FINAL finality. All 13 checks in the real-payment
verifier passed, including exact balance arithmetic and the refund recipient.
The temporary payer's remaining balance was returned to the merchant and its
account was closed. This verifies one real run; failure/restart scenarios remain
covered by local chain/provider simulations.

A real Circle USDC custom run was also verified on mainnet on 2026-11-13:
[0.010358 USDC payment](https://nearblocks.io/txns/GQtma288xJxXafx7pM6E2Tm3CRTQLj8vqTB9iT22FN3b),
automatic discovery without submitting a hash, one text workflow using the same
Nano funding pool, a charge of 0.000015 USDC, and
[0.010343 USDC returned to the payer](https://nearblocks.io/txns/DcX8qB65MPa9gCti3Qk1ucVbvKURPb9dcnZo9dvCzjhr)
at FINAL. A repeated call returned the same refund receipt without another run
or refund. The first discovery was delayed by public RPC rate limiting; the
service recovered from its durable cursor after switching to verified dRPC with
FASTNEAR fallback. Public requests are paced. A long outage prioritizes new
finalized transfers while older pending quotes backfill within the same scan budget.

The complete mainnet matrix also passed on 2026-11-13. Each payment was detected
without submitting its hash, each workflow ran against the real provider from
the same Nano funding pool, and each same-asset refund was checked at FINAL.
The saved workflow was `mix-the-references` (four image generations followed
by one editing step); the custom workflow was a small text-to-LLM graph.
Replaying all four calls returned the original refund hash without another run.

| Workflow / payment | Deposit | Charged | Returned | On-chain proof |
|---|---:|---:|---:|---|
| Custom text · USDC | 0.010358 | 0.000015 | 0.010343 | [payment](https://nearblocks.io/txns/GQtma288xJxXafx7pM6E2Tm3CRTQLj8vqTB9iT22FN3b) · [refund](https://nearblocks.io/txns/DcX8qB65MPa9gCti3Qk1ucVbvKURPb9dcnZo9dvCzjhr) |
| Saved scene · USDC | 0.080595 | 0.0636 | 0.016995 | [payment](https://nearblocks.io/txns/AwGoqbaWiJjfQSmVTgADS5gGs3egncfySGTZU9jpyhUp) · [refund](https://nearblocks.io/txns/9dpYPrhmYesCs2mLk6mCuu5GBUmhBPVJd7x3JGswMnws) |
| Custom text · NEAR | 0.003185 | 0.00000436332378223495702 | 0.00318063667621776504298 | [payment](https://nearblocks.io/txns/DamLnLz6MwDG7bjC5j8GnesvzvxPpzi7qAvxyw6oSV1n) · [refund](https://nearblocks.io/txns/FShUDcU6eBQjyvujs8XAyeVaxRtYV4jr2KUaFpeowU1j) |
| Saved scene · NEAR | 0.022986 | 0.018171428571428571428571 | 0.004814571428571428571429 | [payment](https://nearblocks.io/txns/F3VJUC3pLzMKFd8A4jj5z4YPJq3S7STNKw3CyjiL14Yt) · [refund](https://nearblocks.io/txns/B43QRp5nJUgmC2htVJ7Pbc274uZFgkLifiu2N94YMLyL) |

The paid USDC saved result was also resumed in the real browser studio; its
media link returned HTTP 200 and its refund status reached sent. The temporary
payer returned its remaining USDC, unregistered token storage and closed its
NEAR account with the merchant as beneficiary. All unused test funds returned;
the merchant's USDC balance was unchanged by the round trip. These are live
functional checks, not a load test.

## USDC on NEAR

The hosted endpoint accepts **Circle-issued USDC** alongside native NEAR. Operators
opt in with `NEAR_USDC=1`. Startup verifies the fixed network-specific contract's
`ft-1.0.0` metadata, USDC symbol, six decimals and the merchant's storage registration.
A failed check disables new USDC quotes while native NEAR keeps serving.

The canonical mainnet contract is
`17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1`;
testnet uses `3e2210e1184b45b64c8a434c0a7e7b23cc04ea7eb7a6c3c32520d03d4afcb8af`.
These are [Circle's published USDC contracts](https://developers.circle.com/stablecoins/usdc-contract-addresses).
The merchant must register token storage using `storage_deposit` before enabling USDC.
`nanoodle.near` is registered on mainnet.

Call a saved tool or `run_noodle` with `_pay_with: "usdc"`. The quote carries
`asset: "USDC"`, `amountAtomic` (a decimal string of micro-USDC), `amount` (the
six-decimal human amount), `tokenContract`, and `decimals: 6`. It deliberately has
no `amountYocto` or `amountNear` fields. A small unique amount suffix identifies
the quote. USDC quotes use a denomination of **1 USD per USDC**, not a live peg
price; no NEAR/USD conversion is involved. The provider still uses the existing
Nano funding pool and requires a verified XNO/USD rate.

Send one transaction to the quoted token contract with one `FunctionCall` action:

```json
{
  "methodName": "ft_transfer",
  "args": { "receiver_id": "nanoodle.near", "amount": "EXACT_QUOTED_amountAtomic" },
  "gas": "30000000000000",
  "deposit": "1"
}
```

The attached deposit is **one yoctoNEAR**, as required by the
[NEAR fungible-token standard](https://docs.near.org/primitives/ft/standard).
The payer also needs NEAR for network gas. The wallet page builds this exact
transaction. Token transfers are discovered automatically through finalized
changes to the token account, then verified at FINAL: exact contract, action,
amount, recipient and one matching NEP-141 transfer event from the contract.
An arbitrary token with symbol USDC is never accepted.

Repeat the original tool arguments with `_payment_id` after payment. The receipt
uses `asset`, `amountAtomic` and `amount` for deposits, charges and refunds. The
model cost rounds up to a whole micro-USDC, so the operator is never short of it,
and the 20% fee rounds down: a $0.0094101 run is charged 9411 + 1882 = 11293
micro-USDC. The charge is capped at the quoted deposit without its dust, and
unused micro-USDC, including the dust, returns to the transaction signer. Native and USDC refunds share **one durable signing
queue**, so they cannot race the same access-key nonce. Replays do not execute
or refund again. A quote is bound to its asset and exact original request;
wrong amounts or late matched payments refund in the payment asset. Disabling
new USDC quotes does not discard outstanding token refund obligations.

## Workflow creator payouts

A workflow can declare its creator's Nano address in top-level graph metadata:

```json
"x402": { "author": "nano_…" }
```

This works for saved tools and custom `run_noodle` graphs (objects, JSON strings,
or full share links). The recipient is locked when quoting. Customers still pay
NEAR or USDC and receive change in the same asset. On a successful run, the
collected 20% markup is paid to the author **in Nano from the shared Nano pool**.
There is no extra charge to the customer. Missing `author` leaves the fee with
the operator; invalid addresses are refused before quoting.

The payout uses the quote's locked XNO/USD rate. In integer arithmetic:

```
feeCollected = min(feeAtomic, max(chargedAtomic - costAtomic, 0))
authorRaw = floor(feeCollected × rate.usdNano × 10^30 / (rate.yocto × xnoUsdNano))
```

`Atomic` means yoctoNEAR for native payments and six-decimal token units for USDC.
The rate pair uses those same units. A deposit exhausted by model cost leaves
no author payout. Failed, rejected and interrupted runs produce no payout, and neither does
a run that finished without a file it paid for, since no fee is collected.
An authored workflow needs a current XNO/USD rate and a configured Nano wallet
before payment can be quoted, even when an API key pays the model provider.

The durable payout outbox is separate from customer refunds and is never pruned
with quotes. It records the debt and signed Nano block before broadcasting.
Retries and restarts republish the same block, so a lost response cannot create
a second payout. A new block can be signed only when a different confirmed
successor proves the original cannot land. All Nano operations use the existing
wallet's single signing queue. Payouts retry independently; customer results and
refunds do not wait for them. `receipt.authorPayout` exposes the recipient,
`amountRaw`, display amount, status and Nano block hash; it is also receipt leg 4.
The payment quote exposes `payment.authorPayout` before the customer pays.

## Browser studio

The private `/pay/<paymentId>` page follows the complete run, using the same
graph, receipt and result renderer as the studio. Its `?run=1` event subscription
continues through payment, node execution and refund settlement. Reopening the
page attaches to the current snapshot and reads the existing result; it never
starts a workflow or requests another payment.

`GET /near/result/<paymentId>` is a read-only result endpoint: 202 while the run
is unfinished, 200 with the existing MCP result and receipt after settlement,
404 for an unknown id. The unguessable private payment link grants read access
to that run's output, so keep it private. Responses use `no-store`; pay pages
send no referrer. Text from a successful run is available after a restart for
24 hours. Media links remain recoverable while their files exist.
The default agent payment watcher still closes on payment so agents can resume
their bound MCP call immediately; the browser's optional run watcher is separate.

**https://near.nanoodle.com** presents Nanoodle on NEAR and offers NEAR or USDC
only when enabled. Ready-made workflows have editable named inputs; the custom
tab accepts graph JSON and text inputs. Getting a quote never executes a model.
The pay link opens the wallet page, while the original tab watches the payment
and resumes the exact snapshotted request automatically. Results and refund
status appear in that tab. Multiple quotes retain their own request and result.

The tab keeps quote/request history in `sessionStorage` so a reload resumes the
same payment instead of requesting another. That browser storage can contain
the inputs you entered; generated result text is not persisted there. Server
logs do not retain prompts. Paid execution remains idempotent if a connection
fails or the tab reloads. Reopen the original payment link to retrieve the
result during its retention window. Generated media defaults to 24 hours.

### Authorize the merchant refund key

Provision the dedicated server refund key on the merchant account privately,
using the owner's wallet key management or a trusted local NEAR signing tool.
Meteor blocks app-initiated Full Access requests. There is no public merchant
setup page. Preserve the owner's existing wallet key; the server only needs
its own dedicated signing key, not the owner's recovery phrase.

Full Access controls the entire merchant account; it is necessary for plain
native NEAR refund transfers, which function-call keys cannot sign. Use a
dedicated merchant account. The server's private refund key remains in its
existing protected environment file. On startup the service checks that this
public key is a Full Access key on the merchant account on the chosen network.
Restart after authorization, then check `/near/health` for the active listener
and watcher status. No paid workflows are offered on the NEAR listener until
startup verification succeeds. Never put credentials in chat or version control.

## Pricing vocabulary

Every price the server shows uses these terms, with the same meaning in
`price_noodle`, quotes, receipts, tool descriptions and the README.

| Term | Meaning |
|---|---|
| **estimated cost** | The model cost this run is expected to have, itemized per paid node: node, model, basis, USD. It comes from NanoGPT's public model catalog. Text steps are priced at their `maxTokens` and at the longest text that can reach them, one input token per UTF-8 byte. |
| **service fee** | 20% of the **actual** model cost. It is not a percentage of the estimate or of the deposit. On a receipt, `serviceFee.usd` is the fee collected: when the charge is capped at the deposit, only what the deposit left after the model cost (`0` when the cost alone exceeds it). |
| **likely charge** | Estimated cost + 20% service fee: what the caller will most likely pay. |
| **deposit** | The most you can be charged. It is held up front and is the amount you send. |
| **charged** | Actual model cost + 20% service fee, capped at the deposit (without its dust). When the provider does not report a run's full cost, the estimated cost is charged instead (see below). Change below the 0.00001 NEAR minimum refund is added to the charge and named on the receipt. |
| **refund** | The amount sent minus what was charged, dust included. It is sent back to the paying account automatically. |
| **rate** | The NEAR/USD rate used, with its source and timestamp. When known, also the XNO/USD rate and the swap rate derived from the two ("1 NEAR = N XNO"), each with source and timestamp, and the swap margin when it is not zero. A quote locks all of it for its whole lifetime, so settlement uses the same rate. |

In `structuredContent`, a figure named after its term is `usd` (`estimatedCost.usd`,
`likelyCharge.usd`, `deposit.usd`, `charged.usd`); a figure only known after the run is
`likelyUsd` (`serviceFee.likelyUsd`, `refund.likelyUsd`).

Each quote and `price_noodle` answer includes a sentence like this one, which states what the
caller will most likely pay, that the deposit is the cap, and that the rest comes back:

> You will most likely pay about $0.0116 (0.003174 NEAR): the estimated cost plus a 20%
> service fee. You send 0.008379 NEAR as a deposit; that is the most you can be charged,
> even if the run costs more, and the rest is refunded to your account as soon as the run
> finishes.

(`price_noodle` says "You will send a deposit of about 0.008242 NEAR", because the quote
adds the unique dust.) A second sentence explains why the deposit is larger than the
likely charge:

> Text, video and audio steps bill by what they actually produce, so the deposit holds
> twice the likely charge as headroom, rounded up to the next cent ($0.03); image prices
> are fixed.

For an all-image workflow it reads "Every model here has a fixed price, so the deposit is
the likely charge plus 25% headroom, rounded up to the next cent ($0.02)", and below a
cent "The deposit is the $0.01 minimum, because this workflow most likely costs less than
that."

### How the deposit is computed

[Free custom runs](#which-graphs-a-paid-server-will-run) skip the
deposit entirely. For paid runs under deposit terms, the server uses
this calculation.

```
likely charge = estimated cost × 1.2
deposit (USD) = max($0.01, round up to the cent( likely charge × headroom ))
headroom      = 1.25 when every priced node has a fixed price (image-only), else 2
```

The Nano charge mode's `priceFor` (in `src/gate.mjs`) uses the same expression, but for a
saved tool it also honours the graph's `x402.usd` pin and the highest run cost it has
observed, which the NEAR and USDC rails ignore. One server with both rails can therefore
quote a saved tool at different deposits per rail. Inline `run_noodle` graphs on
Nano use [separate terms](nano-custom-workflows.md). The NEAR side works the expression in exact arithmetic: the
estimated cost × 1.2 × headroom is rounded to the nano-dollar before it is rounded up to
the cent, so a sum such as 3 × $0.05 (0.15000000000000002 in floating point) gives $0.36,
not $0.37, and less than half a nano-dollar over a cent never adds a cent. The Nano charge
mode still multiplies in floating point, so for such a sum its deposit can also be one
cent higher. When a deposit would exceed the operator's configured maximum
(`--near-max-deposit-usd`, default $2.00), the call is refused before a quote exists.

The NEAR and USDC gates check the call again before starting a paid run, whoever pays
the model provider (API key or Nano wallet). They use catalog data cached for up to five
minutes. If a refresh is required and fails, affected models are treated as unpriceable.
If the presented call no longer binds to the graph the quote priced (see
[The run is bound to the price](#the-run-is-bound-to-the-price)), the service refunds the
whole deposit before starting any model work and asks the caller to request a new quote.
When it is the quoted graph and only catalog prices moved, the quote is honoured at its
quoted terms, whatever the rise: the run goes ahead, and the caller is charged the actual
cost + 20% as usual, never more than the deposit. A rise beyond the deposit is the
operator's to absorb. `--near-max-deposit-usd` bounds what a new quote may ask for, so it is
not applied again to a paid quote (a new quote for the same graph is refused while the
price stays up). On a server that pays the provider from its Nano wallet, the wallet funds
such a run up to the deposit a quote for it would hold today, when that is more than the
quote's; the reservation must still fit the wallet after every customer obligation, and
when it does not, nothing runs and the whole deposit is refunded. Today's deposit comes
from the catalog copy the check reads, which can be up to five minutes old: a rise that copy
has not seen yet is not funded, so a provider invoice above the run's reservation stops the
run at that step and the whole deposit is refunded (any earlier step's cost is the
operator's). A paid run is also
refused, with the whole deposit refunded before any model work, when a model it uses can no
longer be priced at all (it left the catalog, or its catalog terms are ones the server
cannot bound): every request of a paid run is held to what was priced, so that model's
requests could not be sent. A quote issued before this check existed carries only a 64-bit
argument binding, so it runs only if it needs no larger deposit than it paid.

The deposit in NEAR is `ceil(deposit USD / rate)`, rounded up to a whole 0.000001 NEAR.
Dust of 1 to 999 steps of 0.000001 NEAR is then added, chosen so the amount differs from
every other open quote. The amount therefore has at most six decimals and can be typed into
any wallet exactly. The dust is at most 0.000999 NEAR, and it comes back with the refund,
also when the charge is capped: the cap is the deposit without the dust. The exception is
any run whose whole change, dust included, is below the 0.00001 NEAR minimum refund (a
capped run with under 10 steps of dust, or a run whose cost + fee lands that close to the
cap): that change is added to the charge and shown as such (see below).
When all 999 amounts at one price are held by open quotes, the server answers "too many
open quotes at this price; try again in a few minutes" instead of widening the dust.

The quote shows the deposit as what is actually sent: "Deposit: 0.008379 NEAR (about
$0.0305 at the locked rate: the $0.03 deposit plus 0.000137 NEAR that makes the amount
unique and comes back with the refund)". The receipt's `deposit.usd` is that sent value at
the locked rate (`0.03049956`), next to `deposit.quotedUsd` (`0.03`), so
`deposit.usd − charged.usd = refund.usd`. Every USD figure on a receipt is a yocto amount
that moved, converted at the locked rate and rounded to the nearest nano-dollar, so the
three can differ by one nano-dollar in the last digit.

### How the charge is computed

All on-chain arithmetic uses BigInt yoctoNEAR (1 NEAR = 10^24 yocto) and no floating point.
The locked rate is stored as an exact pair: `usdNano` nano-dollars buy `yocto` yoctoNEAR.
With no swap margin `yocto` is 10^24 (one NEAR); with a margin of `b` basis points it is
`10^24 × (10000 + b) / 10000`, so every NEAR amount is `b` basis points larger.

```
cost    = ceil(actual model cost USD × yocto / usdNano)    // as reported by NanoGPT
fee     = floor(cost / 5)                                   // 20% service fee
cap     = ceil(deposit USD × yocto / usdNano), rounded up to a whole 0.000001 NEAR
charged = min(cost + fee, cap)                              // the quoted deposit, without dust
refund  = sent − charged                                    // dust included
```

The cap is computed once, when the quote is issued, and stored on it (`depositBaseYocto`):
it is the amount the quote counted its dust from. A quote stored before that field existed
has it computed again from its `depositUsd` and locked rate, as above.

The cost rounds up so the operator is never short of it; the fee rounds down. A refund
below 0.00001 NEAR is not sent (the transfer would cost more than it returns): it is added
to the charge and shown as `charged.unsentRefund`, with its own `usd`, and the receipt text
says "plus $U of change below the 0.00001 NEAR minimum refund (not sent)". It is neither
model cost nor service fee, and it is not counted in the author's share.

The cost used is the one NanoGPT reports for the run. When it reports only part of it
(the engine marks the total as a lower bound) or nothing at all, the **estimated cost** is
charged instead, if it is higher; the receipt then says "The provider reported only $X for
this run, so you are charged the estimated cost $Y + 20% service fee" and carries
`actualCost.billedAs: "estimate"`. Strangers choose the models on a NEAR server, so a lower
bound is not charged as if it were the cost. The receipt's model leg still shows what
NanoGPT reported ("at least $X", `lowerBound: true`), or `unknown` when it reported nothing,
never the estimate. When a run costs more than its deposit, the caller pays the quoted
deposit (`charged.capped: true`), the dust is refunded and the operator absorbs the rest.
The receipt then says "Actual model cost $X + 20% service fee is more than the deposit, so
the charge is capped at the deposit: $Y (N NEAR) charged, of which $F is service fee",
and `serviceFee.usd` is that $F: what the deposit left after the model cost, `0` when the
cost alone exceeds it.

**A lost file.** A run can finish although a file it paid for could not be collected from
the provider (one of several pictures, or a file beside a 3D model). The customer then pays
the model cost only: `fee = 0`, `charged = min(cost, cap)`, and no creator payout. They
receive everything that did arrive, including the other files of that step. The outcome
stays `succeeded`; the settlement and the receipt carry `feeWaived: "paid_file_lost"`, and
the receipt says why there is no service fee. This holds on both sets of
[sale terms](#sale-terms-nanoodle_sale_terms) and for NEAR and USDC. The same holds for a
saved tool's step that is set to be skipped when it fails (`onError: "skip"`): when it lost
its only file the reason is `paid_file_lost`, and when the provider billed it and it then
failed, `paid_step_failed`. A note names the step and what the provider billed for it. A
skipped step that was not billed changes nothing. Any other note from a run, such as an
input the model does not take, does not change the charge. A run that lost every file of a
step that is not skipped fails, and is settled as a failed run.

## Worked example

The graph is `text → llm → image`. The caller types the idea, an LLM turns it into an image
prompt, and an image model draws it.

```json
{
  "v": 1,
  "nodes": [
    { "id": "n1", "type": "text",  "name": "Idea", "fields": { "text": "" } },
    { "id": "n2", "type": "llm",   "fields": { "model": "z-ai/glm-5.3-flash",
        "system": "Write one vivid image prompt for the idea. Reply with the prompt only." } },
    { "id": "n3", "type": "image", "fields": { "model": "blackforestlabs/flux-3/klein/text-to-image",
        "size": "1024x1024" } }
  ],
  "links": [
    { "id": "l1", "from": { "node": "n1", "port": "text" }, "to": { "node": "n2", "port": "prompt" } },
    { "id": "l2", "from": { "node": "n2", "port": "text" }, "to": { "node": "n3", "port": "prompt" } }
  ]
}
```

Inputs are `{ "Idea": "a lighthouse at dawn" }`. The catalog prices used here are
illustrative: GLM costs $0.10 per 1M input tokens and $0.30 per 1M output tokens, and FLUX
Klein costs $0.009 per 1024×1024 image. The rate is 1 NEAR = $3.64.

| Step | USD | NEAR |
|---|---|---|
| Estimated cost, `LLM` (z-ai/glm-5.3-flash): up to 290 input and 2,000 output tokens | $0.000629 | |
| Estimated cost, `Image` (flux-3 klein): one 1024×1024 image, fixed price | $0.009 | |
| **Estimated cost** | **$0.00963** | |
| Likely charge (estimated cost + 20% service fee) | $0.0116 | 0.003174 |
| **Deposit** (likely charge × 2, rounded up to the cent; the graph includes a text model) | **$0.03** | 0.008242 + dust 0.000137 = **0.008379** (8379000000000000000000 yocto; ≈ $0.0305 at the locked rate) |
| Actual model cost reported by NanoGPT after the run | $0.00941 | 0.002585164835164835164836 |
| Service fee (20% of actual) | $0.001882 | 0.000517032967032967032967 |
| **Charged** | **$0.011292** | **0.003102197802197802197803** |
| **Refund** (deposit − charged) | **$0.03049956 − $0.011292 = $0.01920756** | **0.005276802197802197802197** |

The LLM row prices output at 2,000 tokens because this node sets no `maxTokens`; the run
is then sent `max_tokens: 2000`. Its input is the 70-byte system prompt and the 20-byte
input at one token per byte, plus 200. See [Pricing assumptions](#pricing-assumptions).

## Tools and arguments

| Tool | Paid in NEAR mode? | Purpose |
|---|---|---|
| `run_noodle` | [Free for eligible custom graphs](#which-graphs-a-paid-server-will-run), otherwise paid | Runs a workflow given as `graph` (an inline nanoodle graph object) **or** `url` (a nanoodle share link), with `inputs`. |
| `price_noodle` | no, free | The same `graph` / `url` / `inputs` as `run_noodle`. Returns the itemized price and safety verdict without creating a quote. Use it to iterate on a design. |
| `noodle_guide` | no, free | How to author a graph: allowed node types, their ports and fields, a complete example, and the priced models per kind with unit prices (`kind`, `search`, `limit` filters). |
| saved-graph tools | yes | Every graph in `--graphs` that passes the same safety checks. They are priced the same itemized way. |

The built-in tools (`sfw_check`, `humanize-comment`) are not offered in
NEAR mode.

`run_noodle` and `price_noodle` are also available in the free stdio and HTTP modes, where
`graph` works too. The Nano (XNO) charge mode withdraws `run_noodle`, `price_noodle` and
`noodle_guide` by default. With `NANOODLE_CUSTOM_RAILS=nano` it offers all three and sells
caller-composed workflows for Nano through the same sale core
([nano-custom-workflows.md](nano-custom-workflows.md)).

Payment arguments, used on the paying call only:

| Argument | Meaning |
|---|---|
| `_payment_id` | The `paymentId` from the quote. |
| `_payment_tx` | The hash of your transfer transaction (base58). |
| `_payment_sender` | The account you paid from. RPC uses it to locate the transaction. The payer the server refunds is always read from the chain, never taken from this argument. |

A payment id is bound to the tool name and the SHA-256 of all other arguments (in
canonical form: keys sorted, nothing dropped). Changing any argument requires a new quote.
It is also bound to the exact call the quote priced; see
[The run is bound to the price](#the-run-is-bound-to-the-price).

## Quote, receipt and price shapes

Every answer has human-readable text and a `structuredContent` object. Field names are
stable. USD and NEAR amounts are **decimal strings**, yocto amounts are **integer strings**,
and times are ISO 8601.

Estimates (`estimatedCost`, `likely*` and the service-fee estimate) are forecasts. In USD
they are rounded to three significant digits, and in NEAR to six decimals. Amounts that are
money (`deposit`, actual cost, fee, `charged`, `refund`) are exact in `structuredContent`:
USD amounts are trimmed after nine decimals, and NEAR amounts after 24. The text shows
NEAR amounts with at most six decimals, marked `≈` when rounded.

### `pricing` (in `price_noodle`, quotes and receipts)

```json
{
  "pricing": {
    "currency": "USD",
    "estimatedCost": {
      "usd": "0.00963",
      "fixedPrice": false,
      "items": [
        { "nodeId": "n2", "node": "LLM", "type": "llm", "model": "z-ai/glm-5.3-flash",
          "basis": "up to 290 input + 2000 output tokens (maxTokens; usually less)", "usd": "0.000629", "fixedPrice": false },
        { "nodeId": "n3", "node": "Image", "type": "image", "model": "blackforestlabs/flux-3/klein/text-to-image",
          "basis": "1 image at 1024x1024 (fixed price)", "usd": "0.009", "fixedPrice": true }
      ]
    },
    "serviceFee": { "rate": "0.2", "appliesTo": "actual model cost", "likelyUsd": "0.00193" },
    "likelyCharge": { "usd": "0.0116" },
    "deposit": { "usd": "0.03", "headroom": "2", "why": "Text, video and audio steps bill by what they actually produce, so the deposit holds twice the likely charge as headroom, rounded up to the next cent ($0.03); image prices are fixed." },
    "refund": { "likelyUsd": "0.0184", "how": "returned automatically to the paying account after the run" },
    "summary": "You will most likely pay about $0.0116 (0.003174 NEAR): the estimated cost plus a 20% service fee. You send 0.008379 NEAR as a deposit; ...",
    "safety": { "ok": true, "refusals": [] },
    "unpriced": []
  }
}
```

This block was copied from a real run of the worked example (`node scripts/near-simulate.mjs`
prints the same figures).

For a [free custom run](#which-graphs-a-paid-server-will-run), `price_noodle`
returns `structuredContent.free` set to `true`, `pricing.deposit.usd` set
to `"0"` and no payment instructions. Call `run_noodle` with the same
arguments to get the output immediately.

For a paid run, `price_noodle` returns `pricing` plus, when NEAR mode
is on, a `near` block with the same
figures in NEAR at the current rate (`rate`, `likelyChargeNear`, `depositNear`,
`depositNearIsApproximate: true` because the quote adds the dust). It does not return a
payment id. When a graph cannot be run or priced, `price_noodle` still answers without an
error. It sets `safety.ok: false` and lists every refusal: unsafe nodes and wiring, unknown
or missing inputs (`BAD_INPUTS`), nodes it could not price (`UNPRICED_NODE`, also listed
under `unpriced`), models priced only by a live quote, and a deposit over the cap. So
`safety.ok: true` means the graph passed these checks. Read `free` to
see whether the server can skip checkout. A graph that
cannot be read at all (bad JSON shape, unreadable share link) gets `pricing: null` and a
top-level `safety` block. A `note` string says how this server is paid (free, or NEAR on
which network).

A refused paid call returns `isError: true` with `structuredContent.refusals`
(`[{ code, message, nodeId?, type?, model? }]`) and creates no quote. Codes:
`NODE_NOT_ALLOWED`, `UNKNOWN_NODE`, `UNSAFE_WIRING`, `UNSAFE_FIELD`, `BAD_FIELD`, `BAD_GRAPH`,
`GRAPH_TOO_LARGE`, `TOO_MANY_NODES`, `TOO_MANY_LINKS`, `INPUTS_TOO_LARGE`, `SHORT_LINK`, `CANNOT_RUN`, `UNPRICED_NODE`,
`LIVE_PRICED_MODEL`, `CATALOG_UNAVAILABLE`, `DEPOSIT_TOO_HIGH`. See also
[media and browser errors](hosted-execution.md#media-processing).
Malformed arguments (both or neither of
`url`/`graph`, an unknown or missing input, a missing `_payment_tx`) are JSON-RPC `-32602`.
The graph checks list at most 100 refusals, and at most about 50,000 characters of them;
past that, the last one counts the rest. A message names a node, type, field key or model
by at most 200 characters (a longer one keeps its first 199 and ends in "…"), as do the
pricing items, and a message longer than 1,000 characters keeps its start and end.

### Quote (the payment-required answer)

```json
{
  "pricing": { "...": "as above" },
  "payment": {
    "rail": "near",
    "status": "payment_required",
    "network": "testnet",
    "paymentId": "nq_4kGm2b7XyQ1v",
    "payTo": "merchant.testnet",
    "amountYocto": "8379000000000000000000",
    "amountNear": "0.008379",
    "depositUsd": "0.03",
    "depositUsdSent": "0.0305",
    "dustNear": "0.000137",
    "likelyChargeNear": "0.003174",
    "rate": { "nearUsd": "3.64", "source": "coingecko", "at": "2026-11-09T12:00:00.000Z",
              "xnoUsd": "0.95", "xnoSource": "nanogpt-x402", "xnoAt": "2026-11-09T12:00:01.000Z",
              "xnoPerNear": "3.831578947", "nearPerXno": "0.260989011", "spreadBps": 0 },
    "expiresAt": "2026-11-09T12:30:00.000Z",
    "next": "Send exactly 0.008379 NEAR (8379000000000000000000 yoctoNEAR) to merchant.testnet on testnet in ONE transfer, then call this tool again with the same arguments plus _payment_id, _payment_tx and _payment_sender."
  }
}
```

The `rate` object keeps `nearUsd`, `source` and `at` and adds the XNO/USD and swap fields
when the server has them (a NEAR/USD-only rate, or a quote stored before this version,
has only the first three). `xnoUsd` and the swap fields are `null` when XNO/USD is
unavailable on an API-key server; with a swap margin, `spreadBps` is non-zero and
`effectiveNearUsd` is the NEAR/USD the amounts were computed at. The quote's text carries
the same in its one rate line:

> Rate: 1 NEAR = $3.64 (coingecko, 2026-11-09T12:00:00.000Z); 1 XNO = $0.95 (nanogpt-x402,
> 2026-11-09T12:00:01.000Z), so 1 NEAR = 3.831578947 XNO, locked for this quote; network testnet

### Receipt (appended to a paid result)

```json
{
  "receipt": {
    "rail": "near",
    "network": "testnet",
    "paymentId": "nq_4kGm2b7XyQ1v",
    "deposit": { "yocto": "8379000000000000000000", "near": "0.008379", "usd": "0.03049956", "quotedUsd": "0.03",
                 "txHash": "...", "explorerUrl": "https://testnet.nearblocks.io/txns/..." },
    "actualCost": { "usd": "0.00941", "exact": true, "billedAs": "reported", "reportedUsd": "0.00941" },
    "serviceFee": { "usd": "0.001882" },
    "charged": { "yocto": "3102197802197802197803", "near": "0.003102197802197802197803", "usd": "0.011292", "capped": false },
    "refund": { "yocto": "5276802197802197802197", "near": "0.005276802197802197802197", "usd": "0.01920756",
                "to": "payer.testnet", "status": "sent", "txHash": "...", "explorerUrl": "https://testnet.nearblocks.io/txns/..." },
    "rate": { "nearUsd": "3.64", "source": "coingecko", "at": "2026-11-09T12:00:00.000Z",
              "xnoUsd": "0.95", "xnoSource": "nanogpt-x402", "xnoAt": "2026-11-09T12:00:01.000Z",
              "xnoPerNear": "3.831578947", "nearPerXno": "0.260989011", "spreadBps": 0 },
    "outcome": "succeeded",
    "legs": [
      { "leg": "caller payment", "asset": "NEAR", "amount": "0.008379", "yocto": "8379000000000000000000",
        "txHash": "...", "explorerUrl": "https://testnet.nearblocks.io/txns/...", "status": "final" },
      { "leg": "model payment", "status": "paid", "usd": "0.00941", "xno": "0.009905263",
        "basis": "XNO derived from the reported cost at the locked XNO/USD rate", "fundedBy": "wallet" },
      { "leg": "refund", "asset": "NEAR", "amount": "0.005276802197802197802197", "yocto": "5276802197802197802197",
        "to": "payer.testnet", "txHash": "...", "explorerUrl": "https://testnet.nearblocks.io/txns/...", "status": "sent" }
    ]
  }
}
```

Every USD figure is a yocto amount that moved, at the locked rate. `serviceFee.usd` is the
fee collected, which is less than 20% of the cost when the charge was capped. `charged`
can carry two more fields:

- `unsentRefund` (`yocto`, `near`, `usd`): change below the 0.00001 NEAR minimum refund
  that was added to the charge instead of being sent. It is neither cost nor fee.
- `marketUsd` and `swapMarginUsd`, when the operator set a swap margin: what the NEAR
  charged is worth at the market NEAR/USD rate, and how much of that the margin added.
  The text says "NEAR amounts include the 1.5% swap margin, so the NEAR charged is worth
  $0.01146138 at the market rate of 1 NEAR = $3.64."

`legs` shows the three money movements of one call separately, each with its own status;
nothing is labelled settled that is not:

1. **caller payment**: the NEAR deposit, its transaction hash and explorer link; `final`
   once the server has read it at FINAL finality.
2. **model payment**: what the server paid NanoGPT for the run, in USD as NanoGPT reported
   it. On a server that pays from its Nano wallet, `xno` is that cost converted at the
   quote's locked XNO/USD rate, labelled as **derived**: the wallet pays NanoGPT per x402
   invoice and its blocks are not attributed to a single run. On an API-key server the
   basis is "paid from the operator's NanoGPT balance" and `xno` is `null`. A run billed
   at the estimate still shows what NanoGPT reported here, not the estimate: when some
   calls reported no price the figure is a lower bound (`lowerBound: true`, "at least
   $X"). On `exact-1` through an API key, a step the provider failed with a server error
   (HTTP 5xx) may have been billed without a price, so the figure is a lower bound for that
   reason too (`lowerBoundWhy: "failed_at_provider"`, or `"unpriced_and_failed_at_provider"`
   with both). When the cost is not known (a failed or interrupted run, or a provider that
   reported nothing) the status is `unknown` and `usd` is `null`, never zero; when
   nothing ran it is `none`.
3. **refund**: the NEAR refund with its status (`sent`, `pending`, `none`,
   `failed_permanent`) and hash.

The receipt text ends with the same three legs on three short lines:

```
Leg 1, caller payment: 0.008379 NEAR, tx 8PyS…, final.
Leg 2, model payment to NanoGPT: $0.00941 = 0.009905263 XNO (XNO derived from the reported cost at the locked XNO/USD rate).
Leg 3, refund: ≈0.005277 NEAR, sent (tx 8yto…, https://testnet.nearblocks.io/txns/8yto…).
```

The result's own text replaces the engine's `cost: $X` line (model cost only) with what was
charged, for example `charged: $0.011292 (≈0.003102 NEAR): model cost $0.00941 + 20% service
fee; refund ≈0.005277 NEAR sent`, so a paid result never shows two different "cost" figures.
The line adds ", capped at the deposit", "+ $U of change below the minimum refund" or
", plus the 1.5% swap margin on the NEAR amount ($M at the market rate)" when they apply.

`refund.status` is one of `sent` (the transfer executed at FINAL and its hash is known),
`pending` (the first send failed and is queued for retry; its hash is shown once known),
`none` (nothing to return) or `failed_permanent` (retries exhausted; contact the operator
with the payment id). A failed, rejected or interrupted call is returned with `isError: true`
and the same `receipt`. `outcome` is `succeeded`, `run_failed` (whole deposit refunded),
`failed_partial` (exact-1 quotes only: the run failed after some steps ran; their model cost
is charged with no fee, their outputs come before the receipt (a hosted workflow's or
saved tool's finished outputs only, named; see [Sale terms](#sale-terms-nanoodle_sale_terms)), the rest is refunded, and
`receipt.settlement` lists each step's cost and basis, with `httpStatus` on a step the
provider failed with a server error, and `partial: { count, expiresAt }`; the step sentences
before the receipt explain every step, so the receipt text does not repeat why a step was
charged at our own estimate or at what we paid in advance; when the steps' model cost is more than the quote allows, the
charge is capped there, and the first line and the step sentences say what is paid of it;
a model cost above the most the quote said the graph's models can cost is called the
estimate's error, as a success's answer calls it),
`wrong_amount` (no run; everything you sent was refunded), `late_payment` (no run; refunded),
`interrupted` (the server restarted during the run; whole deposit refunded), or `abandoned`
(the paid call did not come before its run deadline; no run, whole deposit refunded).
An `exact-1` receipt calls the payment what was sent, not a deposit ("Paid 0.026 NEAR"), and
a full refund "everything you sent".
A transaction presented with `_payment_tx` that the quote did not use is reported beside the
quote's own answer in `structuredContent.unusedPayment` and in the text.

## Configuration

NEAR mode is opt-in and requires `--serve`. Combined with `--charge-usd`, one server takes
either rail per call (see [One server, both rails](#one-server-both-rails)).

| Flag | Env | Default | Meaning |
|---|---|---|---|
| `--near-merchant <account>` | `NEAR_MERCHANT` | (none: NEAR mode off) | Account that receives payments and sends refunds. |
| `--near-network testnet\|mainnet` | `NEAR_NETWORK` | `testnet` | Network to verify and refund on. |
| `--near-rpc <url[,url]>` | `NEAR_RPC_URL` | testnet `https://test.rpc.fastnear.com`, then `https://rpc.testnet.near.org`; mainnet `https://free.rpc.fastnear.com`, then `https://near.drpc.org` | JSON-RPC endpoint(s), comma-separated, tried in order. Use providers you trust: each one attests finality. See [The RPC](#the-rpc-no-node-of-your-own). |
| `--near-key-file <path>` | `NEAR_PRIVATE_KEY` (`ed25519:...`; also read from `--env-file`) | (required) | Full-access key of the merchant account, used to sign refunds. A key file is a JSON file with `account_id`, `public_key` and `private_key`: legacy near-cli credentials, or what `scripts/near-testnet-accounts.mjs` writes. Its `account_id` must equal the merchant account. near-cli-rs key files have no `account_id` and are refused; use `NEAR_PRIVATE_KEY` for those. The key is never logged or echoed, and never accepted on the command line. |
| `--near-usd <n>` | `NEAR_USD` (also read from `--env-file`) | (live) | Static NEAR/USD rate for tests and demos. See [Rates](#rates-and-the-swap-margin). |
| `--xno-usd <n>` | | (live) | Static XNO/USD rate; the same flag the Nano charge mode uses. Without it, XNO/USD comes from NanoGPT's own x402 invoices, else CoinGecko. |
| `--near-swap-spread-bps <n>` | `NEAR_SWAP_SPREAD_BPS` (also read from `--env-file`) | `0` | Swap margin, 0 to 2000 basis points. NEAR amounts are computed at a NEAR/USD rate that much worse for the caller, to cover the cost of swapping received NEAR to XNO. |
| `--near-quote-ttl-min <n>` | `NEAR_QUOTE_TTL_MIN` | `30` | Quote lifetime in minutes, 1 to 120. The quote's rates stay locked for all of it. |
| `--near-paid-run-window-min <n>` | `NEAR_PAID_RUN_WINDOW_MIN` | the quote lifetime | Minutes, 1 to 1440, that a paid quote waits for its bound call after the quote expires. Then it never runs and the whole deposit is refunded automatically (outcome `abandoned`). A recovery pass checks once a minute and at startup. |
| `--near-rates-refresh-s <n>` | `NEAR_RATES_REFRESH_S` | `60` | Background refresh of the live rates every n seconds; `0` turns the timer off (quotes still refresh a rate older than 60 s). |
| `--near-rate-max-age-min <n>` | `NEAR_RATE_MAX_AGE_MIN` | `30` | While the live feeds are down, new quotes use the last verified price only if it is at most n minutes old (5 to 1440; a live price may itself be up to five minutes old); then quoting stops until a fresh price arrives. Issued quotes keep their locked rate. See [Rates](#rates-and-the-swap-margin). |
| `--near-quotes-per-client <n>` | `NEAR_QUOTES_PER_CLIENT` | `20` | Unpaid quotes one client may hold once the server is busy (0 to 1000; `0` turns every per-client limit off). See Quote spam under [Threat model](#threat-model). |
| `--near-max-deposit-usd <n>` | | `2` | Refuse any call whose deposit would exceed this. |
| | `NEAR_USDC` | off | Set `1` to accept verified Circle USDC, with token refunds. |
| | `NEAR_PUBLIC_ALIASES` | none | Comma-separated exact HTTP(S) origin aliases for the NEAR listener. |
| | `NANOODLE_SALE_TERMS` (also read from `--env-file`, which wins) | `exact-1` | The terms new NEAR and USDC quotes are sold on: `deposit-1` or `exact-1` (see [Sale terms](#sale-terms-nanoodle_sale_terms)). Read at startup; a restart applies a change. Unset or empty is `exact-1`; an empty `NANOODLE_SALE_TERMS=` entry in the file counts as no entry, so a later entry, or else the environment's value, applies; the line after it is never read as its value, whether the file ends its lines with LF, CRLF or CR, or with a vertical tab, form feed, NEL or Unicode line or paragraph separator. Any other value stops the server at startup, before any RPC, also when the Nano rail runs beside NEAR; the message repeats the value only when it is a plain word, as an env file also holds keys. |

### Sale terms (`NANOODLE_SALE_TERMS`)

Every quote is settled on the terms it was sold on, which its record keeps; the
setting only decides the terms of new quotes, so changing it never changes a quote
already issued.

- **`deposit-1`** (the default before 0.11, and every quote written before this setting existed):
  the deposit is the estimate plus headroom, a run is charged its actual model cost
  plus 20% (never more than the deposit), and **a run that fails is refunded in full**,
  with nothing delivered: the operator absorbs what the provider billed. This document
  describes these terms unless it says otherwise.
- **`exact-1`** (the default): the request is the most the graph's models can cost plus 20%, and a
  success is charged the model cost each step actually used plus 20%. **A run that fails
  after some steps ran** is settled `failed_partial`: the caller pays only the model cost
  of the steps that ran, **with no service fee and no creator payout**, receives what
  those steps produced, and the rest comes back (refund reason `run_failed`). The answer
  says which step failed and why, what each step cost, and what was charged and
  returned; repeating the call with the same `_payment_id` within 24 hours shows it
  again. A failed step costs what the provider says it billed for it (below). A step the
  provider refused or failed without stating a price, a step whose request never left, a step this
  server could not pay the provider for, a step that never started and a finished step
  whose output could not be saved cost nothing. A run whose steps cost nothing, a restart
  mid-run, and a result this server could not save are still refunded in full. A run stopped at the quote's limit (an
  estimate that was too low, which is ours to own) is charged what the finished steps
  cost, at most the quote's maximum, with no fee. The first line of a full refund says
  first that nothing is charged; from a Nano wallet it then says what happened at the
  provider, without the `deposit-1` words ("The full deposit is being returned"). A
  provider invoice the run's own budget refused is said as the quote's limit, never as a
  payment that did not complete.

  A workflow whose recipe is not the caller's keeps its steps private when it fails: a
  creator-hosted workflow (`run_workflow`) or an operator's saved tool (any tool but
  `run_noodle`). Such a failed run returns only the workflow's finished final outputs,
  named in the answer and the receipt (`receipt.settlement.deliver: "sinks"`, and
  `partial.outputs` lists them), and never what its other steps produced. **Its model cost is
  charged also when none of its outputs finished**, as the operator paid it: the first line
  then says that no finished output came back, the step sentences name each step and what it
  cost, and `partial.count` is 0. The quote says so before payment, in its own sentence and in
  `price.onFailure` ("model cost of the steps that ran, no fee, also when no finished output
  is returned"); a `run_noodle` quote says "model cost of the steps that ran, no fee", and
  `price_workflow` says what its `run_workflow` will. Such a quote keeps
  `failTerms: "model-cost"`. One issued before 0.11 has none and was sold on a full refund when
  no finished output comes back, so it still gets one, and its record's `absorbed` keeps what the
  operator paid. So does a run whose finished outputs this server could not save.
  On these terms a failure's `Details:` line shows a URL only as its host ("https://host/…"),
  so a provider's media address is never handed to the caller; the operator's log keeps it.
  For a hosted workflow or saved tool it shows only the step that failed and the provider's
  HTTP status ("run failed at "Critic" (HTTP 400)"), never the error's own text, which can
  quote the request (and so a hidden prompt or a private step's output); the operator's log
  keeps the text. A run this server stopped says so in its own words: "stopped at this
  server's time limit while "Slow" was running", or "stopped before "Final" at this quote's
  limit" for a step the quote's limit kept from being sent. On `deposit-1` the `Details:` line is unchanged: it still carries the
  provider's error text, for these workflows too.

  **What a failed step costs follows what the provider billed.** An error answer that states
  a price, in its body or a cost header, is a bill: the caller pays that price, and the answer
  says "$0.009, which the provider billed though it failed there (HTTP 500)". So does a step
  that failed after the provider had reported its cost, such as one whose file could not be
  collected. An error answer without a price costs nothing, a server error (5xx) included: a
  job id alone is no evidence of a bill, and the answer says the step "failed at the provider
  (HTTP 5xx), which stated no charge for it". If the provider did bill it, the operator absorbs
  that, and the receipt's Leg 2 says "at least". A zero or refunded cost, the price in a 402
  answer, and a job the provider reports as failed (it refunds those) are free too.

  **A step the provider accepted but reported no price for** (basis `b`) is charged at our own
  estimate, the most it can cost, and is never called the provider's price: the answer says
  "the provider reported no price for "Writer", so it is charged at our own estimate". From a
  Nano wallet, NanoGPT is paid per request before it answers, so such a step, finished or
  failed, is charged what its own invoice took instead, when that is known (the node carries
  `invoice`, and the receipt `chargedAt: "provider_invoice"`). A step the provider refused before
  its payment left costs nothing. So does a step whose payment this server's own wallet
  could not send (a Nano RPC or work-server outage, or a send that failed part way): a
  payment is charged unless the wallet's send reported a failure, and if a send that
  reported a failure had in fact gone out, the operator absorbs it. The answer says the step "could
  not be paid for by this server".

The first `exact-1` quote marks the ledger (`meta.saleTermsSeen: "exact-1"`). To go back to
the old terms, set `NANOODLE_SALE_TERMS=deposit-1` and restart: quotes already issued keep
theirs. Going back to 0.10.6 needs no wait: it settles and replays `exact-1` and
`failed_partial` records, sending each recorded amount once, and with the setting unset it
sells `deposit-1` again. Only words differ in its replays: a step charged at its invoice reads
"the most it can cost", a run with no output still says that finished outputs were received,
and on the Nano rail a saved tool's failed run reads as finished "at actual cost + 20%". A
paid Nano or NanoUSD saved-tool quote it runs itself is refunded in full when it fails. Before running a release from
before `exact-1` over this `--out` directory, set `NANOODLE_SALE_TERMS=deposit-1`, restart,
and run `node scripts/rollback-check.mjs --out <out> --target <target>` until it exits 0.
It only reads the ledger. For `pre-fixes`, every new quote this release issues is one the
older release cannot serve, so stop new quotes too ([Maintenance admission and
draining](maintenance.md)) and let the open ones finish. Pick the target by the release you
roll back to:

| `--target` | Rolling back to | Refuses (exit 1) while |
|---|---|---|
| `pre-fixes` (the default) | 4cfe6b6 or older: a release from before this release's payment fixes | any quote of any terms is pending, paid or running, owed a refund or its change, or has a refund queued or signed but not sent; and everything `post-fixes` refuses |
| `post-fixes` | a release with those fixes that does not yet settle `failed_partial` | any `exact-1` record (or one naming terms the check does not know) is pending, paid or running, owed a refund or its change, has a refund not yet sent, or is a `failed_partial` whose outputs can still be replayed (24 hours, or longer if its stored outputs are kept longer) |

Exit 0 means the ledger is clear for that target, 1 that it is not yet (the reasons and up to
20 quote ids each are printed; `--json` prints the same as JSON), and 2 that the ledger could
not be read, including one whose shape the server's own loader refuses (`quotes`, `consumedTx`
or `refunds` missing or not a plain object, a list included; `payouts` or `meta` present and
not one; no `network` or `merchant`): no
release would open it. A ledger that is not there is exit 2 too, never a pass: a mistyped `--out` or
`--state` would otherwise clear a rollback while the real ledger holds open quotes. Pass
`--allow-missing` only for a server that never ran NEAR. A record the check cannot read
with certainty counts as open, never as clear: a quote entry that is not a record (for
every target), a status this server does not write (such as `Paid`), a `refundId` whose
refund record is missing (refund records are never pruned) or belongs to another payment,
a settlement on other terms than its record's (a settlement saying `exact-1` on a record
that does not, which also counts as `exact-1`), or a `failed_partial` whose `finishedAt`
or stored outputs' expiry is not whole epoch milliseconds (text, or seconds, which would
read as a time long past). The server never writes those; a hand-edited or damaged ledger can, and then
the record needs an operator's look before any rollback.

Why each target needs this:

- **4cfe6b6 or older** cannot read the argument binding this release writes into every
  NEAR quote, `deposit-1` included. It answers every call and every replay of such a quote
  with "payment … was issued for a different call" and never runs, charges or refunds it.
  A paid quote then stays `paid` with no deadline (if its watcher saw the transfer), or is
  pruned some hours after it expires with nobody refunding it. A paid `exact-1` record
  stays `paid` the same way.
- **A release with the fixes but without `failed_partial`** reads an `exact-1` record as
  `deposit-1` terms. It still sends a recorded settlement's refund amount, never more and
  never twice, but it marks a failed run that stopped after its settlement was recorded
  and before its refund as succeeded, replays a `failed_partial` run without its outputs,
  and on USDC words that replay as "Nothing was charged" although the steps that ran were.
- **A release that does not know `feeWaived`** (or `paid_step_failed`) needs no wait: it sends the settlement's recorded
  refund, never more and never twice. Only its words are wrong: it replays such a run's receipt
  as "+ 20% service fee" beside a service fee of $0.

NanoGPT is paid exactly as it is today, with the operator's `NANOGPT_API_KEY` or Nano wallet.
NEAR mode changes only how callers pay the operator.

The state file is `<out>/near-state.json`. Money events are appended to `<out>/usage.jsonl`
(`<out>/near-usage.jsonl` when both rails run) with `"rail": "near"` and the same event
names as the Nano mode (`quote`, `paid`, `refund`, `change`). Use a **dedicated merchant
account** whose key no other software uses. Refund nonces are managed by this server alone
(see [Refunds](#refunds)).

### Reading the payments ledger

Each settled NEAR call writes one `change` event. Besides `chargedYocto` and `refundYocto`
it carries `paidYocto`, `chargedNear`, `refundNear`, `modelUsd` (the USD model cost the
run was settled at; the estimate when it was billed at the estimate),
`modelPayment` (`wallet` or `api_key`), `modelXno` (on a wallet-funded server: the XNO
the run cost, derived from `modelUsd` at the locked XNO/USD rate, with `modelXnoBasis:
"derived"`) and `rate` (the locked `nearUsd`, `xnoUsd`, `xnoPerNear`, `nearPerXno` and
`spreadBps`). Every asset stays in its own unit and nothing is netted across assets. To
decide when to swap, total `chargedYocto` over the `change` events (NEAR the operator kept)
and `modelXno` (XNO the Nano float spent); compare them at today's rates on `GET /rates`.
A conversion shown for reporting is never an executed swap: this server does not swap.

## Rates and the swap margin

Callers pay in NEAR. The server pays NanoGPT with its API key or in XNO from its Nano
wallet, so in wallet mode the operator is in effect swapping NEAR for XNO. The server
keeps three rates, each with its source and timestamp:

| Rate | Source, in order |
|---|---|
| NEAR/USD | `--near-usd` / `NEAR_USD`, then CoinGecko's simple price, Kraken's recent USD trade, or CoinPaprika's NEAR/USD ticker |
| XNO/USD | `--xno-usd`, then NanoGPT's x402 invoice pair when enabled, then fresh market data from CoinGecko, Kraken, or CoinPaprika |
| swap rate | derived: `xnoPerNear = nearUsd / xnoUsd` and `nearPerXno = xnoUsd / nearUsd` |

The swap rate is **derived from the two USD rates; no swap venue is queried**, and the
server does **not** swap NEAR to XNO itself. Replenishing the Nano float from the NEAR the
merchant account received is a manual operator task. All rate math is exact (decimal
strings and BigInt); no float feeds an amount.

**Swap margin.** `--near-swap-spread-bps b` (default 0, at most 2000) makes NEAR amounts
`b` basis points larger: the locked pair is `{ usdNano, yocto: 10^24 × (10000 + b) / 10000 }`.
With 150 bps and NEAR at $3.64 the worked example's $0.03 deposit is 0.008366 NEAR before
dust instead of 0.008242, and the charge for the same $0.00941 run is
3148730769230769230769 yocto instead of 3102197802197802197803. The rate line then adds
"swap margin 1.5%: NEAR amounts use 1 NEAR = $3.586206897", and the receipt says what the
NEAR charged is worth at the market rate (`charged.marketUsd`, $0.01146138 here, of which
`charged.swapMarginUsd` $0.00016938 is the margin). With 0 every number is exactly as
without a margin.

**Refresh.** Live rates refresh on a background timer (`--near-rates-refresh-s`, 60 s), a
quote refetches a live rate older than 60 s, and a forced refresh refetches now:

- `SIGHUP` re-reads `NEAR_USD` and `NEAR_SWAP_SPREAD_BPS` from the `--env-file` (a flag on
  the command line still wins) and refetches the live rates, so an operator can change a
  pinned rate or the margin without a restart. An invalid value changes nothing. Open
  quotes keep the rate they locked.
- `GET /rates` returns the current rates as JSON: `nearUsd`, `xnoUsd`, `xnoPerNear`,
  `nearPerXno`, `spreadBps`, `effectiveNearUsd`, whether quoting is possible, each source
  with `at`, `fetchedAt`, `ageSeconds`, `usingLastKnown` and its last error, and the next scheduled refresh.
  `GET /rates?refresh=1` refetches at most once every 15 seconds; inside that window it
  answers from cache and says so in `refresh.note`.

**Last verified rates.** A new observation must be less than five minutes old.
A timestamp more than 30 seconds in the future is ignored. During an outage
checkout uses the last verified observation with its original value and timestamp,
even after a restart, but only while it is at most `--near-rate-max-age-min` minutes old
(`NEAR_RATE_MAX_AGE_MIN`, default 30). After that new quotes are refused ("no current
NEAR/USD rate") until a fresh price arrives, and after a restart the server waits for its
first refresh rather than quote an older saved price. A refused quote does not refetch the
feeds itself more than once a minute (an outage is often a rate limit), so quoting resumes
at the next refresh after the feeds recover. Quotes already issued keep the rate
they locked and still settle at it. A required pair without any usable observation blocks
new quotes. The limit holds for NEAR/USD, and for XNO/USD only where it is required (the
server pays its model provider from its Nano wallet). On an API-key server XNO/USD is
informational and keeps its last verified value: a quote shows it, and an authored
workflow's creator payout is computed at it, as the Market's creator payouts are.
`GET /rates` shows the limit as `refresh.lastKnownMaxAgeSeconds`; `quoting` says whether a
new quote can lock the rates now, and each source's `usable` whether the server holds a
price it uses (NEAR/USD only for quotes, so it follows the limit; XNO/USD also for the
Market, so it does not). The limit is for new quotes only: the NEAR Agent Market's creator
payouts and wallet run funding keep using the last verified XNO/USD as before.

## One server, both rails

`--charge-usd` and `--near-merchant` together run one server that accepts Nano (XNO) or
NEAR per call. Each alone behaves exactly as before.

- `tools/list` is the Nano charge mode's list, unchanged in names, prices and schemas,
  plus the NEAR-only tools `run_noodle`, `price_noodle` and `noodle_guide`. Every saved
  tool the NEAR gate also sells gains one sentence saying it can be paid in NEAR with
  `"_pay_with": "near"`, and `_pay_with` (`nano` or `near`), `_payment_tx` and
  `_payment_sender` in its schema.
- A small router (`src/rail-router.mjs`) picks the gate: a NEAR-only tool, a `_payment_id`
  starting `nq_`, or no payment id with `"_pay_with": "near"` go to the NEAR gate; a
  `_payment_id` starting `pay_` and everything else go to the Nano gate. `_pay_with` is
  removed before either gate sees the call, so the paying call hashes to the same
  arguments whether or not it repeats it. `_pay_with: "near"` on a tool the NEAR gate does
  not sell, and contradictory payment arguments (a `pay_` id with `_payment_tx`, an `nq_` id
  with `_pay_with: "nano"`, `_payment_tx` without a NEAR quote), are refused with a clear
  message before anything is quoted or consumed.
- The gates keep separate state (`gate-state.json`, `near-state.json`) and ledgers
  (`usage.jsonl`, `near-usage.jsonl`). NEAR-paid runs spend XNO through the same wallet
  payment callback as Nano-paid runs, when the server has no API key.
- The server instructions, landing page and `/llms.txt` say both rails are accepted and
  where the rates are. `npm run simulate:dual` shows it end to end, offline.
- A NEAR problem never stops the Nano rail. If NEAR cannot start (unreachable RPC after
  several tries, a key that is not the merchant's, a state file for another account), the
  server logs `NEAR PAYMENTS ARE OFF` with the reason and serves Nano only; restart it
  after fixing the cause. With `--near-merchant` alone the same problem exits with status 1.

## Which graphs a paid server will run

Hosted `run_noodle` supports 72 of the pinned SDK's 73 node types.
Train Network (`trainnet`) and Game's `trained`, `trained2`, … inputs require
local stdio, including when a Text step supplies saved network JSON.
The server checks fields, typed wires, model
prices and [host support](hosted-execution.md#browser-checks). A price
check does not visit a supplied URL or contact a custom service.

**When a graph runs free.** Supply a valid custom graph with at least
one executable step, no model steps and no creator payout (`x402.author`).
Since 0.16.1, graphs made entirely of Text, Choice or Join qualify,
just like Split text, Compare, uploads, media processing and Custom
endpoints. Comment nodes can annotate a graph but cannot run by themselves.

Try the [score check](../README.md#check-a-score-without-a-model)
or the [plain QR example](../README.md#what-a-paid-server-will-run).
When `price_noodle` returns `structuredContent.free` set to `true`,
call `run_noodle` with the same arguments and no payment fields.
A third-party endpoint can have its own charges.

In mixed graphs the server charges for model usage and the normal fees.
File handling, rendering, encoding and text logic add no charge. Saved
tools and workflows with creator payouts keep their existing terms.

| Node type | Allowed | Requirements and behavior |
|---|---|---|
| `text`, `choice`, `join` | yes | Pure text logic. |
| `comment` | yes | A note with no execution. |
| `split`, `compare` | yes | [Read named outputs and route branches](#text-and-branches) without a model. |
| `upload`, `aupload`, `vupload`, `mupload` | yes | [Typed files](#media-sources) inline or through direct public HTTPS links. |
| `dupload` | yes | Inline PDF, TXT, Markdown or CSV only. |
| `endpoint` | yes | A [public HTTPS service](hosted-execution.md#custom-endpoints) must explicitly accept the POST. |
| `llm`, `decide` | yes | NanoGPT chat and decision models. |
| `vision` | yes | A picture, a vision model with a known context and a bounded answer. |
| `game`, `draw2d`, `build3d` | yes | Generate and test code in a sandboxed browser. The quote covers the build, edits and possible repairs. |
| `circuit`, `case`, `program` | yes | [Circuit and Case](../README.md#circuit-case-and-program) need a circuit kit. Program produces source with static checks. |
| `animated` | yes | Add a clip to a GLB. The quote includes the requested limit on keyframe corrections. |
| `localskeleton` | yes | Fit a standing humanoid GLB. A small local model directs Patchling with no model charge. Check the joints on the sheet. |
| `skeleton` | yes | Fit a standing humanoid with one paid Patchling edit. A vision model gets four rendered views. |
| `moveset` | yes | Use either fitted GLB. Generate up to 24 moves and eight takes each with local ParticleGANs. |
| `facerig` | yes | Fit a GLB in one Patchling call. Review the pose sheet before reusing the fitted model. |
| `lipsync3d` | yes | Animate a fitted face from a recording or prepare it for game dialogue with `mode=game`. No model charge. |
| `collisionnet`, `effectsnet`, `steeringnet`, `voicenet` | yes | Each returns a free local recipe. Building a Game with these recipes uses model credit. |
| `trainnet` | **no** | Only local stdio can train a network or wire saved weights into Game. |
| `motiondirector` | yes | One bounded chat call edits a motion plan and returns JSON text. |
| `artdirector` | yes | One bounded Patchling chat edit returns a JSON design plan. |
| `spellforge`, `livingworlds` | yes | [Generate game assets](../README.md#make-a-character-spell-or-world) in a sandboxed browser with no model charge. |
| `image`, `edit` | yes | NanoGPT image models. |
| `inpaint` | yes | A picture, a mask and a priceable inpainting model. |
| `tvideo`, `ivideo` | yes | NanoGPT video models. A LoRA URL goes to the provider. The server never fetches it. |
| `vedit`, `videosound` | yes | A video and prompt with a supported source or output [price bound](#pricing-media-inputs). |
| `music`, `tts` | yes | NanoGPT audio models. For a [voice sample](hosted-execution.md#speech-samples), wire audio into a compatible Speech model. |
| `remix`, `transcribe`, `splitsong` | yes | An audio wire and a supported recording or generation price. |
| `cleanvoice` | yes | One audio or video wire and a bounded recording length. |
| `model3d` | yes | NanoGPT 3D models. Any image must come from an allowed upstream step. |
| `lipsync` | yes | A paid avatar video model uses audio and a portrait if required. The server must be able to bound its price. |
| `animate2d`, `particles`, `transitionimage` | yes | Render a film from generated media, text or built-in samples. |
| `transitionvideo` | yes | Crossfade or wipe between two upstream clips. |
| `qr`, `lettering`, `mask`, `resize`, `composite` | yes | Make or process pictures. |
| `depthshift`, `render3d`, `slice-3d`, `sprite-stack-render` | yes | Animate a depth map, render a model or make a sprite stack. |
| `trim`, `mixaudio`, `extractaudio`, `soundtrack` | yes | Cut, mix or extract sound, or add it to a clip. |
| `trimvideo`, `overlayvideo`, `vframes`, `vlettering`, `combine` | yes | Edit, sample, title or join clips. |
| Unknown types, including the retired `draw` | **no** | The executor cannot run them. |

### Text and branches

Use `split.fields.names` for up to eight newline-separated output names.
Wire a JSON answer or a list into `split.text`. A field called `score`
appears on output `score`. To read the first two list items, set
`names` to `"1\n2"`. A missing field stops the run unless you set
`missing` to `empty`.

Wire text into `compare.text`. Set `op` to `at least`, `at most`,
`equals` or `contains` and supply `value`. The input comes out on
`yes` or `no`. Wire `compare.yes` to `qr.text` to make a QR code only
when the condition holds. An output of Split text named `yes` is
ordinary text. Check the whole graph, including steps behind a branch,
with `price_noodle` before running it.

### Media sources

Wire outputs from earlier steps or use one of the input nodes below.
Set the file on its field or pass it by the input name in `inputs`.
Prefer `inputs` for large files because graph JSON has its own
[200,000-byte cap](#caps). Supply standard base64 `data:` URLs with a
matching media type. The server validates the contents and rejects paths,
playlists and SVG files. Only [stdio](../README.md#run-a-shared-workflow)
reads local paths.

| Input node | Field | Accepted files | Maximum per file |
| --- | --- | --- | ---: |
| `upload` | `image` | PNG, JPEG, GIF, WebP, AVIF, HEIC | 3 MiB |
| `aupload` | `audio` | WAV, MP3, AAC, M4A, Ogg, FLAC | 16 MiB |
| `vupload` | `video` | MP4, MOV, WebM, MKV | 16 MiB |
| `mupload` | `model` | Self-contained GLB v2 with embedded assets | 16 MiB |
| `dupload` | `document` | UTF-8 TXT, Markdown or CSV | 64 KiB |
| `dupload` | `document` | PDF, file output only | 1 MiB |

The limits apply to decoded files. Keep their combined size at or below
20 MiB. For PNG, JPEG, GIF and WebP, use at most 33,554,432 pixels
and no more than 16,384 pixels on either side. Embed GLB assets in
the binary chunk. The server rejects URI references inside the model.

For documents use `text/plain`, `text/markdown`, `text/csv` or
`application/pdf`. For example, `data:text/plain;base64,SGVsbG8=`
contains `Hello`. For a text document, wire `dupload.text` to a text
input such as `llm.prompt`. A PDF can only be returned as a file.

The first four nodes also accept a [direct public HTTPS link](hosted-execution.md#public-https-links)
in the file field or `fields.url`. The server downloads and checks the
file at run time. A model that needs a link may read that file through
a [temporary public HTTPS URL](hosted-execution.md#temporary-media-links).
Anyone with the temporary link can read the file during the run.

Leave optional picture ports empty to use built-in samples where
available. Examples of matching wires follow.

| To make | Example wiring |
| --- | --- |
| A smaller QR code | `qr.image` → `resize.image` |
| An animated drawing | `draw2d.sheet` → `animate2d.image` and `draw2d.layout` → `animate2d.layout` |
| A 3D character in a game | `build3d.model` → `game.mesh`. Both steps use paid models. |
| A directed spell | `artdirector.plan` with target `spellforge` → `spellforge.plan` |
| An animated spell | `spellforge.sheet` → `animate2d.image`, `spellforge.layout` → `animate2d.layout` |
| An island in a game | `livingworlds.model` → `game.mesh` |
| A playable character | `mupload.model` → `localskeleton.mesh`, `localskeleton.model` → `moveset.mesh`, `moveset.model` → `game.mesh`. Save the model before Game to reuse the clips. |
| A recorded line | `build3d.model` → `facerig.mesh`, `facerig.model` → `lipsync3d.mesh`, `aupload.audio` → `lipsync3d.audio` |
| A narrator | `voicenet.network` → `game.voice` |
| Interactive dialogue with a face | Keep the narrator wire. Connect `facerig.model` → `lipsync3d.mesh`, set `mode=game`, then `lipsync3d.model` → `game.mesh`. |
| A new 3D motion | `build3d.model` → `animated.mesh`, then `animated.model` → `render3d.model` |
| A crossfade | Two `transitionimage.video` outputs → `transitionvideo.video` and `transitionvideo.video2` |
| A sprite preview | `build3d.model` → `slice-3d.model`, then `slice-3d.sheet` → `sprite-stack-render.sheet` |
| A talking portrait | `tts.audio` → `trim.audio` → `lipsync.audio`, plus `image.image` → `lipsync.image` |

### Pricing media inputs

**Vision** reads a picture on `image`. Supply the question in `fields.q`.
Choose a compatible chat model with `noodle_guide`. The server reserves
the model’s context for the visual input and caps the answer with
`maxTokens`. The default is 2,000 tokens, limited by the catalog.

**Inpaint** takes both `image` and `mask` as image wires or validated
picture inputs. White on the mask marks the area to repaint. The estimate
uses the requested number of pictures and the per-image price at the
selected size. If the model matches the source size, the server reserves
the highest applicable price. Omit LoRAs and custom model options.

**Recordings and clips.** For a step billed by the length of its input,
the server needs a maximum duration. It can use a measurable inline
file, a fixed cut or a supported length from an earlier step. If the
length is unknown, set `fields.maxSourceSeconds` on the consuming step
to a positive whole number. For example, `{"maxSourceSeconds":10}` on
Transcribe sets a ten-second ceiling. The limit does not trim a recording.
A source over the limit stops that request before submission. A model’s
own limits still apply.

| Step | What to supply |
| --- | --- |
| `transcribe` | One `audio` wire. A recording that requires multiple requests is refused. For generated audio or files of unknown size or format, keep the cut within 110 seconds. |
| `cleanvoice` | One `audio` or `video` wire. The estimate reserves at least 60 seconds to cover the SDK fallback. |
| `splitsong` | An `audio` wire and a recording that fits the selected model’s limit. |
| `remix` | An `audio` wire, a prompt and lyrics when the selected model requires them. |
| `vedit` | A `video` wire and a prompt. The price depends on source length or requested output duration and resolution. Omit references and custom options. |
| `videosound` | A `video` wire and a sound prompt. The soundtrack covers up to 30 seconds. |

Check the actual model with `price_noodle`. Unknown rates, unbounded
requests and unsupported options stop the quote. Some of these models
need [temporary media links](hosted-execution.md#temporary-media-links).

**Lip Sync** is a paid video model. Wire a portrait if the
model requires one. For a two-speaker model, connect a second voice to
`audio2`. To bound per-second pricing, feed each voice through `trim`
or `extractaudio` with a fixed positive `fields.length` in seconds.
For example, `{"length":3}` limits a cut to three seconds. A prompt or
a video duration alone cannot bound the audio bill. Flat clip prices
and models with an explicit billable maximum can work without a cut.
Check the model and wiring with `price_noodle`.

### Patchling steps

Use `noodle_guide` with `node_type` set to the step ID, then check the
actual graph with `price_noodle`. Both calls are free. See [browser
checks](hosted-execution.md#browser-checks) and [example inputs and
outputs](../README.md#game-draw-2d-build-3d-animated-and-motion-director).

| Step | Allowed `rounds` | Default rounds | Default `maxTokens` per main call |
| --- | ---: | ---: | ---: |
| `game` | 0–8 | 3 | 32,768 |
| `draw2d`, `build3d`, `animated` | 0–6 | 2 | 12,288 |
| `circuit`, `case`, `program` | 0–8 | 4 | 12,288 |
| `motiondirector`, `artdirector`, `facerig`, `skeleton` | — | — | 4,096 |

[Circuit and Case](../README.md#circuit-case-and-program) can make three
main calls even at zero rounds. The quote covers a plan, a design, up to
`rounds` edits and a comparison after each design or edit, with at most
four comparisons overall. Changing a board uses at least one edit in
place of the initial design. Program covers one code request and up to
`rounds` edits. Each edit can also use a repair by `tencent/hy4-flash`.
Main calls allow 262,144 input tokens plus prompt bytes for the kit
instructions, board, code and checks, capped by the model context.
With pictures the quote reserves the full context. A vision model can see
the kit's previews even when the workflow supplies no pictures.

[Face Rig and Lip Sync 3D](hosted-execution.md#face-rig-and-lip-sync-3d)
each take a single GLB. With a saved rig and a recording, a custom
Lip Sync 3D workflow can run free. Check `price_noodle` first.

Animated requires a GLB on `mesh` and a motion `prompt`. The quote checks
the active inline GLB for a scene and embedded model data. A linked GLB
is checked when it downloads during the run, before any animation chat.
The quote covers one Patchling edit and up to `rounds` corrections
by the same chat model (0–6, default 2). Each call allows 12,288 output
tokens by default. Set `rounds: 0` for a single call. The host checks the
GLB and the edited keyframes in a sandboxed browser. A check can trigger
a correction. A provider failure ends the step. Vision models see the GLB
preview even without pose references and need a listed context length.

Art Director takes `prompt` and an optional JSON `plan`. Set `fields.target`
to `spellforge` (default) or `livingworlds`. Use the
`plan` output on the matching renderer or another Art Director with the
same target. One edit makes one chat request with no retries. Keep the
palette picture on the local renderer. For characters, choose `build3d`
and describe the model in its `prompt`.

Motion Director takes `prompt` and an optional JSON `plan`. Set `fields.target`
directly to `animate2d`, `particlemorph` or `inktransition`. Omit the field
for Animate 2D. A null, blank or unknown target prevents a quote.
Only Animate 2D also accepts a path name for `plan`. If a second director
edits the first one's plan, their targets must match. A quote covers one
chat call per director. Use its `text` result as the `plan` for the matching
[renderer](../README.md#local-animation-and-transitions) in the same workflow.
For `transitionimage`, set the director’s `target` to the selected image
effect, `particlemorph` or `inktransition`. Older nodes named for these
effects load as `transitionimage`. The separate `transitionvideo` step joins
two video clips and has no motion plan.

Game, Draw 2D and Build 3D take `prompt` and optional upstream media.
Use a vision-capable chat model for pictures on `image`, `image2` and so on.

- Game accepts another Game's `game`, GLB models on `mesh`, `mesh2` and so
  on, `audio` and video on `vid1`, `vid2` and so on. Leave `fields.game`
  empty and omit `Game_to_change`. The server refuses saved HTML.
- Draw 2D accepts another Draw 2D's `image` on `drawing` to edit it.
  Reference pictures go on `image`.
- Build 3D accepts a GLB on `mesh`. For either step that accepts a mesh,
  use a 3D step's `model` output.

A new build with zero rounds needs only the main model. Each round can
request a change from that model and one repair of the proposed diff from
`tencent/hy4-flash`. Editing an existing program skips the build and uses
at least one round, even with `rounds: 0`. The quote covers a build or edit,
up to `rounds` additional main calls and every possible repair. For example,
one round on a new Game reserves two main calls and one possible repair.
Both models must be priceable whenever a repair is possible.

The server lowers default output limits to the model's catalog maximum
and refuses an explicit `maxTokens` above it. Repairs by `tencent/hy4-flash`
allow up to 8,192 output tokens, also subject to that maximum. The initial text allowance
is 16,384 tokens plus prompt bytes for a build or Animate 2D plan. A
Particle morph or Ink transition plan allows 4,096 tokens plus prompt bytes.
Code and repair requests allow up to
131,072 input tokens, capped by the known context length. Calls that can
include pictures or screenshots reserve the full context and require a
listed context length. The server checks the actual request before sending.
Compact previews and asset descriptions can reduce the size of a request.
The quote still covers the full input allowance where pictures or screenshots
are possible. Check the receipt for the actual charge.

On exact-1 terms, unused calls cost nothing. A redirect or payment replay
counts as part of the original attempt. A reported bill still counts if
the step later fails. For an unreported price the server uses a known
wallet prepayment or the sent attempt's allowance within the lower of
the current and quoted line limits. The receipt flags a partial price
when only some calls reported a cost.

Saved tools sold for Nano or NanoUSD keep deposit terms. For any of
these four steps the server prices the actual inputs before accepting
payment. A pinned `x402.usd` deposit must cover the model cost bound
plus 20%. Without a pin, the larger of the forecast and the input-based
deposit applies. A deposit above the server's cap is refused.

### Wiring and field rules

- Wire a matching file output into each **media port**. Use [upload
  nodes](#media-sources) for your own files or supply the supported
  Inpaint fields directly. See the
  [media examples](#media-sources). Besides the
  [Patchling ports](#patchling-steps), image inputs include `img1`, `img2`, …
  on `llm` and `decide`, `image`, `image2`, … on `edit`, `ref1`, `ref2`, … on
  `tvideo`, `image` and `endframe` on `ivideo` and `image` on `model3d`.
  The `model` port of `model3d` takes a generated 3D model. For
  `slice-3d` and `render3d`, an upstream `model3d` step can also supply
  additional GLBs on `model2`, `model3` and so on.
- A **text port** can receive `prompt` on model steps that expose it.
  `decide` takes `text`, `question`, `options` and `levels`. Additional
  text ports are `system` on `llm`, `plan` on `motiondirector` and `artdirector`,
  `a` and `b` on `join`, `negativePrompt` on `image` and `edit`, and `lyrics` and
  `negative_prompt` on `music`.
  Media steps also accept specific text and control ports. For example,
  wire text to `qr.text` or a matching Motion Director plan to
  `animate2d.plan`. Ask `noodle_guide` for the ports of the step.
- Keep all model and pricing controls fixed. The server refuses wires
  that change a model's `size`, `duration`, `maxTokens` or `model` ID,
  a decision's `mode`, an audio model's `extraJson`, or a `tts` node's
  `voice` and `instructions`. It also refuses wires to `timeoutMs`,
  a text node's own `text` or a join's `sep`. New SDK ports require
  explicit approval before hosted graphs can use them.
- Only a text output may feed a text port. A media output, or an image node's `images`
  list, would be sent as megabytes of text, and a decide's `decision` is an object the
  price does not cover. No audio may be wired into an `llm` (billed by its length).
- A node that cannot run as wired is refused (`CANNOT_RUN`), because it would stop the
  run after the nodes before it were billed: an `edit` or `ivideo` with no image wired in
  (a `decide` that is given no images passes an empty one on), an `edit` model that needs
  more images than are wired, a `decide` in pick mode (the
  default) with fewer than two images, one in choose or score mode without enough labels
  or levels, or one with nothing to judge, and a `choice` with no options.
- Arbitrary `fields.modelOpts` and `fields.extraJson` are refused because the engine
  merges them directly into the provider request. Only `model3d` with
  `meshy/t3-preview` accepts [specific typed settings](../README.md#what-a-paid-server-will-run).
  Use literal booleans for switches. An explicit export list must include GLB.
  External texture references and overrides of the model or input are refused.
- `fields.maxTokens` on an `llm`, `vision` or Patchling step must be a whole number of at least 1, or absent.
  `fields.duration` on `tvideo`, `ivideo`, `lipsync` and `music` must be a number of seconds, or absent.
- Use URLs only in the specified [file fields](#media-sources) and
  [Custom endpoint](hosted-execution.md#custom-endpoints) destinations.
  Two other uses do not fetch the URL on this server. `tvideo` and
  `ivideo` can pass an HTTPS LoRA URL to the provider, and `qr` can
  encode an HTTP or HTTPS address as text. File and blob URLs are refused.
- The top-level `url` argument must be a full share link whose first `#` fragment is `#g=`, `#j=` or `#a=`.
  Short links (da.gd, TinyURL), and any url whose first fragment is something else, are
  refused, because resolving them makes the server follow redirects to wherever they
  point. The link is decoded on the server with no network request. A link damaged in
  transit (not intact gzip, or not valid JSON) is refused rather than repaired; copy the
  whole link again.
- Every paid node must be priceable from the catalog. The refusal names each node and model
  the catalog cannot price. A model whose catalog entry says its exact price comes from a
  live quote at run time is refused (`LIVE_PRICED_MODEL`).

### Caps

| Limit | Default |
|---|---|
| Nodes (including comments) | 40, counted before the graph is loaded |
| Links | 400, counted before the graph is loaded; `links` must be a list |
| Graph JSON size | 200,000 bytes |
| Input keys | 32 |
| One text input | 20,000 characters |
| All text inputs together | 50,000 characters |
| [Uploaded files](#media-sources) | 20 MiB combined, also subject to per-file limits |
| MCP HTTP request body | 32 MiB, including base64 and JSON |
| Custom endpoint steps | 4 per workflow |
| Deposit | `--near-max-deposit-usd` ($2.00) |
| Share link | 2 × the graph cap in characters, and its payload is decoded with an output limit of the graph cap however its gzip header is written, so a small link cannot expand to gigabytes |
| Open (unpaid, unexpired) quotes | 1,000; more are answered "busy, try again in a few minutes" |
| Unpaid quotes per client | `--near-quotes-per-client` (20), only once the server is busy (250 open quotes, or 250 deposit amounts held, with the defaults; a paid quote still waiting for its call holds its amount until its run deadline), and fewer as it fills: the room left is shared as if 64 more clients wanted it, down to 1 (with the defaults, below 20 from about 690 open quotes). An unpaid quote counts while its amount is reserved, an hour past expiry. One IPv6 /48 holds at most 4 clients' share. |
| Quote requests in progress per client | 4 per address (IPv6: per /48), only once 8 are in progress |
| Quote requests at the refund-funding check | 4 at once; up to 64 more wait in a fair line, one client at a time in turn. When the line is full, the newest waiting request of the client with the most in line gives way to a client with fewer. |

Input values must be strings. Only keys that match file inputs get the
separate media limits. Files saved inside the graph count against its
JSON size. No hosted input accepts a local path.

A graph up to four times over the node, link or input-key cap is still loaded and checked,
so `price_noodle` can show what it would cost; one further over is refused unread. A node's
`fields` must be an object, or left out. A graph plainly over the size cap is refused as
"more than 200000 bytes of JSON" without being measured to the byte; one near it is measured
exactly. Every server also refuses a `tools/call` whose `arguments` (or `params`) hold more than 4,000
names, or whose `params` hold more than 250,000 names and list items in all (at any depth) or nest
more than 64 levels (`-32602`), before any quote, payment check or graph check reads them.

### Pricing assumptions

The estimated cost is an upper bound on what the graph that runs can be billed. Every
quantity a price depends on is written into that graph (see the next section) and priced at
the tier the request carries. A node whose cost the catalog does not bound is refused as
unpriced (`UNPRICED_NODE`), with the reason. Each provider request is also held to what was
priced as it is sent (see [Requests are held to the price](#requests-are-held-to-the-price)).
One exception remains: text an `llm` writes and a later `llm` or `decide` reads is counted at
four bytes a token (below); a tokenizer can pack more, and the server cannot count tokens
before the provider does. An image wired into an `llm` is likewise counted at an allowance of
1,500 tokens, not a bound: a model that counts a large image in tiles can bill it at more.

- Prices come from NanoGPT's public catalog (`/api/v1/models?detailed=true`,
  `/api/v1/image-models`, `/api/v1/video-models`, `/api/v1/audio-models`,
  `/api/v1/3d-models`). They are cached for an hour; a quote, and the check before a paid
  run, refresh any copy older than five minutes. A graph with a paid node is refused when
  its catalog cannot load.
- A price is never used once its copy is five minutes old, counted from when its read began.
  While priced calls use a catalog, it is read again in the background at four minutes, so a
  slow answer costs nobody a refusal. A call with no current copy waits up to 15 seconds for
  one; if it is refused for want of an answer, the read goes on for up to 30 seconds and
  fills the cache, so asking again works. Only a read that ended in an error is remembered,
  for a minute.
- Each node is priced alone. The engine's estimator (`estimateGraphCost`) must be able to
  price it, and the server then prices it from the catalog terms it knows, at the size,
  resolution, duration and count the request carries. A catalog term it does not know (a
  fee, a multiplier, a tier) refuses the model rather than being skipped. Terms that a paid
  graph cannot reach are read as such: tiers requiring unsupported options, rates for
  source or reference videos a node never sends, and cache-read prices.
- **Chat** input is counted at one token per UTF-8 byte, plus 200. Every tokenizer in use
  spends at least one byte per token, so this holds for digits, code, CJK and emoji, where
  four characters per token does not. Output is priced at the node's `maxTokens`. The input
  rate is the dearer of the input price and any cache-write price. Past a model's
  long-context threshold the whole request is priced at the long-context rates, and a
  per-request fee is added. A wired `audio` input is refused (it bills by its length).
- **Images** are priced at the size the run sends: the node's `size`, or the 1024x1024 the
  run sends when it sets none. When the listed sizes cost different amounts, a size the
  catalog does not list is refused; when every listed size costs the same (many models list
  only `auto`), any size is priced at that one price. 1024x1024 is priced alike whether it
  is written or left empty, and when it is not listed the dearest listed size is held.
  Both `image` and `edit` are priced for every image requested (`variations`,
  up to the model's maximum). An `edit` also counts the with-references
  price and each source image past the included ones. Models billed by the
  tokens they use are refused.
- **Text-to-video and image-to-video** are priced at the resolution and duration the request carries, raised to the
  model's minimum billed duration, with its minimum price, per-request fee, audio
  multiplier (audio counts as on when the model's audio switch defaults on, or has no
  switch) and image-input fee. A duration outside the range a model's duration setting
  allows is sent clamped into it, and priced at that. A model with no duration setting
  renders its own length, so it is held at the longer of the duration sent and the length
  its catalog says it renders; when its catalog states no length, a duration-priced model
  is refused. A resolution or duration the catalog does not price (a duration missing from
  the model's listed durations, unless its catalog bills the requested seconds from a
  stated minimum), wired reference images, a LoRA on a model with LoRA prices, and models
  billed by input media or by a provider's quote are refused. The refusal says which sizes,
  resolutions or durations to pick instead.
- **[Lip Sync](#media-sources)** uses the catalog’s flat clip or per-second
  price. A per-second estimate rounds each cut up to whole seconds and
  reserves both voices for a two-speaker model. The selected resolution,
  minimums, sample count and applicable image or request fees also count.
- **Music** is priced at the duration the run sends; a count multiplier (`num_samples`) is
  held at its catalog default, else its maximum. A `tts` model billed by the length of the
  speech it produces is refused. A model billed per character is priced for the prompt and
  the other text its request carries (a `tts` node's `instructions`, a `music` node's
  `lyrics` and `negative_prompt`).
- **Meshy T3 Preview** uses the exact catalog row for geometry only, 2K/4K textures
  or 8K textures, combined with a static, rigged or animated mesh. Missing switches
  are bound to the catalog defaults and sent explicitly. A missing price, a new
  charge or a change to the quoted settings stops the request before it is sent.
- **Other 3D models** use their default variant for the input the run sends (an image
  when one is wired and the model takes images, else text). A model billed per input
  megapixel is priced at its largest input.
- A model whose catalog price is $0 is refused: a router bills the price of the model it
  picks, which is not known up front.
- Inputs are applied to the graph first, with the same key resolution the run uses.
- **Wired text is priced at its longest.** Each node's text output gets an upper bound in
  UTF-8 bytes. A text field is counted as the text the run makes of it, so an array counts
  as its comma-joined text, not its element count. A wire into a field replaces that field
  at run time, but leaves it in place when the wire brings nothing (a node skipped by
  `onError: "skip"`, a branch not taken), so each field counts at the larger of its static
  value and what is wired into it: a `text` node its value, a
  `choice` its longest option, a `join` the sum of its two inputs plus the separator, an
  `llm` its `maxTokens` × 4, a `decide` 256 or its longest option or level (or, as a branch,
  the text it forwards). Every consumer that bills by input is priced with that bound: an
  `llm`'s `system` and `prompt` (plus 1,500 tokens per wired image), capped at the model's
  context length; the text a `decide` judges, added to its question, and its options and
  levels (a wired `mode` is priced as `pick`, the mode that asks twice). Music and Speech
  prompts stop at the model's input limit. When a Text, Choice or Document wire supplies
  known speech, the quote counts that text in the model's own units. Qwen Audio 4 counts
  Han characters twice and other Unicode code points once. Kotoba TTS v2 charges for
  UTF-8 bytes and accepts up to 12,000 per request. A generated prompt can exceed four
  bytes per token, so the server also checks the text when it sends the request.
- Video, audio and chat prices are estimates, so their deposit has twice the headroom.
  Image prices are exact.

### The run is bound to the price

The graph a paid server runs is the priced graph, with every quantity the price depends on
written into it before it runs (saved graphs too):

- an `llm` without `maxTokens` is sent `max_tokens` = 2,000, or the model's
  `max_output_tokens` when that is lower (the engine alone would send no limit); a
  `maxTokens` that is not a whole number from 1 to 2^53 − 1 is refused (`BAD_FIELD`),
  since the run would send no limit;
- a `tvideo`/`ivideo` without `duration` is sent the catalog's default duration, the one it
  was priced at, and one without `resolution` is sent the model's default resolution when
  the model takes one (otherwise the provider picks its own tier);
- a `music` node without `duration` is sent 30 s, clamped to the model's range, and a
  `duration` outside that range is sent clamped into it;
- every model id is sent as the engine sends it, without spaces around it, so the price,
  the request check below and the engine's own catalog lookups name the same model (a
  `tts` model id written with spaces was priced, but its priced character limit never
  reached the engine, so the request check refused the speech request mid-run).

### Requests are held to the price

The server checks each outgoing provider request against the quoted
model and limits, whether funded by API key or Nano wallet. Most nodes
allow one request. A `decide` that asks twice allows two. [Patchling
steps](#patchling-steps) have separate allowances for their main calls
and repairs. The checks cover character counts, chat output limits,
Patchling messages and images, image counts and durations as applicable.
An unreadable or unpriced request fails with `REQUEST_EXCEEDS_QUOTE`
before dispatch. Earlier calls can still be billed. Downloads, catalog
reads and the x402 completion call are outside this check.

For a hosted run, Speech and Music lower `max_chars` or `max_input_bytes` to the quoted
prompt allowance. A longer prompt is trimmed to fit a single request. The result reports
the trim and its units. Steps sharing one model use the largest quoted prompt cap for
that model. Generated prompts reserve this shared limit. A known Speech prompt or an
operator's saved `extraJson.input` is priced once at its own length up to the model cap.
Speech checks the catalog's instruction length separately. The server refuses oversized
instructions, lyrics and negative prompts. A model with no supported parameters cannot
be given a prompt limit, so the server rejects any request above its quote.

The quote stores the SHA-256 of that bound graph with its inputs, every value binding
wrote into the graph (a default written into a blank field, a value clamped into the
model's range; numbers and short strings from binding, and for a field the graph set only
the SHA-256 of what it held, never the caller's text), and its estimated cost and deposit.
Before a paid run the server binds the presented call again, first writing those same
values back into each field that still holds what it held at quote time, and runs it only
if it gives the same bound graph, on every server whether the API key or the Nano wallet
pays the provider. Otherwise nothing runs, the whole deposit is refunded, and the answer
asks for a new quote. So a catalog change to what binding writes between quote and run (a
model's `max_output_tokens`, its default duration or resolution, its duration range) does
not change what runs: the paid run is sent the values the quote priced and told the
caller. The one exception is a quoted value the model no longer takes (a duration outside
its new range): it would be sent clamped, which is not the graph quoted, so that run is
refused and the whole deposit refunded (tests/near-quote-catalog-defaults.test.mjs). A
field that holds anything else is never overwritten, so a different graph stays
different and is refused. Catalog prices are not part of the bound graph: when they
move between quote and run, the quote is honoured at its quoted terms (see
[How the deposit is computed](#how-the-deposit-is-computed)). Nothing is fetched to
rebuild the graph: share links are decoded from the arguments, the same way at quote and
at run time.

## Durable state

Everything that moves money is written to `<out>/near-state.json` **before** the step that
depends on it. Each write is synchronous: a temp file, `fsync`, then rename.

```json
{
  "v": 1,
  "network": "testnet",
  "merchant": "merchant.testnet",
  "quotes": { "nq_...": { "...quote record..." } },
  "consumedTx": { "<txHash>": "nq_... or ns_..." },
  "refunds": { "rf_...": { "...refund record..." } }
}
```

Quote record:

| Field | Type | Notes |
|---|---|---|
| `id` | string | `nq_` + 12 random base64url characters (72 bits); a bearer secret. |
| `tool`, `argsHash` | string | Binds the quote to one call (`hashArgs` from `src/gate.mjs`): the full SHA-256, 64 hex characters. Quotes written by earlier releases hold its first 16 hex characters; those still match their own call (`argsMatch`), and are held to their stored deposit at run time. Releases before this one compare only 16 characters, so do not roll back to one while quotes written by this release are paid but not yet run: the older code answers their resume as "issued for a different call" and neither runs nor refunds them until this release is deployed again, which then refunds each in full once its run deadline has passed. |
| `boundGraphHash` | string (optional) | SHA-256 of the bound graph and inputs the quote priced; a paid run must bind to the same value. Absent on quotes written by earlier releases. |
| `catalogDefaults` | array (optional) | `[node index, { field: value }, { field: SHA-256 }?]` entries: every value binding wrote into the graph (such as `maxTokens`, `duration` or `resolution`), and for a field the graph set, the SHA-256 of what it held. A model id, which binding only trims of surrounding spaces, is not kept: the presented graph gives it again. Before a paid run each value is written back into a field that still holds what it held, so the run binds the quoted graph. Numbers and short strings from binding only, never the caller's text. Absent when binding wrote nothing, and on quotes written by earlier releases. |
| `status` | enum | `pending` → `paid` → `running` → `settled` \| `failed`; `paid` → `failed` (outcome `abandoned`: the call did not come before `runBy`; refunded, never run); `pending` → `expired` (marked at startup once past `expiresAt`; it can still be paid late and is then refunded); `pending`/`expired` → `rejected` (wrong amount or late: refunded, never run). |
| `amountYocto` | string | Exact deposit. |
| `depositBaseYocto` | string (optional) | The deposit at the locked rate before the unique dust (micro-USDC for a USDC quote): the most a paid run is charged, so the dust comes back with the refund (unless the change is below the minimum refund). Absent on quotes written by earlier releases, which compute it from `depositUsd` and `rate`. |
| `depositUsd` | string | The most a paid run is charged. A quote without `boundGraphHash` (earlier releases) runs only if it needs no larger deposit. |
| `rate` | object | `{ usdNano: string, yocto: string, nearUsd: string, source, at }`, locked at quote time. |
| `estimatedCostUsd` | string | Used when the provider does not report a run's full cost. |
| `createdAt`, `expiresAt` | number (ms) | |
| `payTx`, `payer`, `paidYocto`, `paidAtBlockMs` | | Set when a payment is verified. |
| `matchedByAmount` | boolean (optional) | The watcher matched the payment by its amount; its holder may still replace it before the run (see [Transfers no quote can use](#transfers-no-quote-can-use)). |
| `contestedBy` | string \| null (optional) | A matched payment that someone presented with this other payment id. The quote's own exact transfer, presented or seen by the watcher, replaces it before the run. |
| `runBy` | number (ms) (optional) | Run deadline of a paid quote: when it was paid or when it expired, whichever is later, plus the paid run window. A quote paid before this field existed uses `expiresAt` plus the window. |
| `outcome` | string \| null | `succeeded`, `run_failed`, `failed_partial` (exact-1 only: status `failed`, the model cost of the steps that ran charged with no fee, the rest refunded), `wrong_amount`, `late_payment`, `interrupted` or `abandoned`. |
| `terms` | string (optional) | `exact-1` on a quote sold on those terms (with `capYocto`, `floorYocto` and the priced `items`); absent on a `deposit-1` quote. See [Sale terms](#sale-terms-nanoodle_sale_terms). |
| `partial` | object (optional) | A `failed_partial` quote: `{ count, resultRef }`, how many steps' outputs were delivered and the result file holding their text (as for a success, 24 hours); for a hosted workflow or saved tool also `outputs`, the ids of the finished outputs it returned. |
| `absorbed` | object (optional) | An `exact-1` hosted workflow or saved tool refunded in full (`run_failed`) because this server could save none of its finished outputs (before 0.11, also when none finished): `{ meteredUsd, reportedUsd?, limitHit? }`, the model cost of the steps that ran by the meter (about what the operator pays: a step stopped mid-call counts at the most it can cost), the provider's reported total when known, and the step the quote's limit stopped (`{ nodeId }`). Read only by the operator's checks; older releases ignore it. |
| `finishedAt` | number \| null | When the quote reached a final status. |
| `settlement` | object \| null | `{ costUsd, exact, billedAs, reportedUsd, costYocto, feeYocto, chargedYocto, refundYocto, foldedYocto }`. `feeWaived` is present only when the run finished without a file (`"paid_file_lost"`) or a step (`"paid_step_failed"`) it paid for, and explains a `feeYocto` of 0. `foldedYocto` is change below the minimum refund added to the charge (absent on settlements written by earlier releases, where the receipt works it out). Written while the quote is still `running`, before the refund intent. An `exact-1` settlement adds `terms`, `meteredUsd` (the metered model cost), `capped` and `nodes`, one `[nodeId, nano-USD charged, basis, error code, HTTP status]` per priced step (the basis is a one-letter code from `src/sale/meter.mjs`; the error code only when the step failed, the status only for a provider server error; a sixth value `"invoice"` marks a `b` step charged what its paid invoice took), and a `failed_partial` one adds `kind: "failed_partial"`, plus `limitHit: { nodeId }` when the quote's limit stopped the run. |
| `notStarted` | `true` (optional) | Set on a `run_failed` quote whose paid call was refused while it was being prepared, before any model ran. |
| `refundId` | string \| null | Links to the refund record. |
| `workflow` | object (optional) | Completed execution graph for the payment page. Includes steps, links and status. Workflow input values and provider output stay out of the graph. |
| `result` | object \| null | Media-only results (files and links, plus the receipt). Text output is never written to disk; see below. |
| `error` | string \| null | The gate-authored failure sentence only, never upstream error text. |

Unused transfer record (`ns_` id, in `quotes` beside the quotes, never a payment id): a
verified transfer to the merchant that no quote could use. It has `stray: true`,
`strayOf` (the quote it was presented for or matched to), `status: "rejected"`, `outcome`
`duplicate_payment` or `unmatched_payment`, `payTx`, `payer`, `paidYocto`,
`paidAtBlockMs`, `asset`/`tokenContract` for USDC, `refundId` and `error`. A token from any
other contract is kept as `foreignToken: { contract, amount }` with `paidYocto: null`: it
is never credited and this server does not send it back. The record and its
`consumedTx` entry are written together, so each such transfer is refunded once, by the
same refund rules as a rejected payment. `meta.presentedPayments` remembers transfers
that were presented with one payment id but carry another open quote's amount, and
second copies waiting for an amount-matched quote's holder (`seen: true`), until they
are used or returned.

Refund record: `{ id, paymentId, to, amountYocto, reason, status: "queued"|"signed"|"sent"|"failed_permanent", txHash, signedTxBase64, nonce, blockHash, signedAt, attempts, nextAttemptAt, lastError, createdAt, sentAt, finishedAt }`.
The file also keeps `meta.lastNonce`, the last refund nonce this server signed.
Renewals retain `replacementNonce` and `supersededTxHashes`.
`outcomeUnverified` keeps the monitoring alert active across RPC errors until
the refunder verifies a final outcome.

Rules that make restarts safe:

- **The consumed-transaction map is written before the run starts** and is never pruned. A
  transaction hash can satisfy at most one quote, ever.
- **A quote found in `running` at startup is never re-run.** It moves to `failed` with
  outcome `interrupted`, and its whole deposit is refunded. Restarting costs the operator one
  model run at most and never runs anything twice. If its settlement was already written
  (the run finished, the server stopped before the refund was recorded), it is settled
  instead and only the change is refunded.
- **An exact-1 run that fails after billable steps ran is written in three steps:** its
  settlement (`kind: "failed_partial"`) and partial-output reference while the quote is
  still `running`, then the refund of the rest (`settlement.refundYocto`, reason
  `run_failed`), then `failed` / `failed_partial` with the refund reference. A restart,
  the recovery pass or the caller's next call finishes whichever steps are missing,
  sending that refund once; it never marks the run `succeeded` and never refunds the
  whole deposit. A stop before the first write is `interrupted` and refunded in full.
- A `failed` or `rejected` quote found at startup without a refund record gets one (the
  settlement's refund when it has a settlement, else the whole deposit).
- **A paid quote is never run after its `runBy` deadline.** At startup, once a minute
  while serving, and when its call finally arrives, it moves to `failed` with outcome
  `abandoned` and its whole deposit is refunded once.
- A run whose settlement is written but whose change refund or final status hit an
  error is finished by the next paying call or the once-a-minute recovery pass, in the
  same process. It is never run again.
- **A refund is signed and recorded, hash included, before it is broadcast.** After a
  restart, the server re-broadcasts the same signed bytes, which is idempotent because the
  hash is the same. It signs a new transaction only when the old one is provably dead (see
  [Refunds](#refunds)).
- Successful text output and any accompanying media links are written to an
  owner-only file in `out/.near-results/` before recording the settlement.
  The financial ledger stores the file's checksum and expiration. The server
  removes the result file after the 24-hour window. Full encrypted backups can
  include saved outputs. Payment-evidence exports contain the ledger reference.
  If saving a text result fails, the full deposit is refunded through the
  normal refund queue.
- Finished quotes are pruned 24 hours after they finish; unpaid quotes one hour after they
  expire. Pruning runs at startup and at most once a minute while quoting. A stored quote
  keeps only what payment and settlement need (amount, USD deposit, estimated cost, locked
  rate, times); the itemized pricing is in the answer, not on disk. Consumed hashes and
  refunds are kept.
- A state file that exists but cannot be read stops the server with an error instead of
  starting empty. Starting empty could forget a consumed hash or an owed refund.

One process owns the state file. Do not run two servers against the same `--out` directory.

## On-chain verification

The server calls `tx` with `{ tx_hash, sender_account_id, wait_until: "FINAL" }` and
accepts the payment only if all of the following hold:

1. The RPC reports `final_execution_status == "FINAL"`.
2. `status` has `SuccessValue`, and no entry in `receipts_outcome` has a `Failure` status.
3. `transaction.hash` equals `_payment_tx`.
4. `transaction.receiver_id` equals the merchant account.
5. `transaction.actions` is exactly one `{ "Transfer": { "deposit": "<yocto>" } }`.
6. The block of `transaction_outcome.block_hash`, fetched with `block`, has a
   `header.timestamp_nanosec` no earlier than the quote's creation (allowing 120 s of
   clock skew).
7. The hash is not in `consumedTx`.

The payer is `transaction.signer_id`. The caller's `_payment_sender` only routes the lookup.
Public RPCs answer `tx` even when the sender is wrong (checked read-only on
`rpc.testnet.near.org` and `rpc.testnet.fastnear.com`), so the claim would prove nothing.

After these checks:

- If the deposit equals `amountYocto` and the block time is no later than `expiresAt`, the
  quote is paid and the workflow runs.
- If the amount equals the amount of **another open quote**, the transfer belongs to that
  quote's payer: the call is refused and nothing is consumed (see the threat model). The
  presentation is remembered. If the watcher matches the transfer to the other quote by
  its amount, that payment is contested: the other quote's own exact payment replaces it
  before the run, and it is refunded in full to its signer. It is also refunded once no
  open quote holds that amount, or when the quote it paid is not run by its deadline.
- Otherwise, if the amount differs (underpaid or overpaid), the hash is consumed,
  **everything received is refunded**, and nothing runs (`wrong_amount`).
- If the payment arrived after `expiresAt`, the hash is consumed, everything is refunded, and
  nothing runs (`late_payment`).
- If the transaction is not found, not final, failed, or not a transfer to the merchant,
  the call returns an error and nothing is consumed. The caller can retry with the right
  hash once it is final.

### Transfers no quote can use

A verified transfer that is presented with a payment id, or that the watcher matches to a
quote by its exact amount, either pays one quote or goes back to the account that signed
it, and is recorded either way. A final, successful transfer to the merchant that the
quote cannot use is consumed into an [unused transfer record](#durable-state) and refunded
in full, in the asset received, and the reply says so (`unusedPayment`):

- a second transfer presented for a quote that already has its payment, or seen by the
  watcher with the exact amount of such a quote (`duplicate_payment`), also when it
  arrives while another call is recording that quote's payment; the quote keeps its own
  payment and its own outcome;
- native NEAR presented for a USDC quote, USDC presented for a NEAR quote, or several
  native Transfer actions or USDC `ft_transfer` calls in one transaction
  (`unmatched_payment`); the quote stays payable.

The watcher matches a transfer to a quote by its exact amount alone, so a stranger's
mistyped amount can land on your quote. Until the run starts, presenting your own exact
payment with your payment id (`_payment_tx`, or the pay page) replaces it: your transfer
pays, and the matched one is refunded in full to its signer (`unmatched_payment`,
`structuredContent.replacedPayment`). A second exact copy the watcher sees for such a
quote waits, recorded, for the same reason and is refunded once the run starts. A payment
that was presented with the payment id is never replaced.

Anyone can present any transfer they see on chain, so presenting a transfer with another
payment id never keeps it from the quote whose exact amount it carries: that would let a
stranger block an honest wallet payment for free. It marks the matched payment as
contested (`contestedBy`) instead. Your own exact transfer then replaces a contested
payment before the run even if only the watcher sees it, and the contested one is
refunded in full to its signer. If your quote runs on a contested payment because your
own transfer had not arrived yet, your transfer is refunded in full as a second copy;
whoever sent the contested one paid for that run and received its change. If the quote
never runs, its deadline returns the contested payment in full.

Some transfers to the merchant are not attributable to any quote, so this server does not
record them or send them back: an operator top-up or any transfer whose amount matches no
quote the watcher is watching; a payment in the other asset, or a batch whose total matches
no watched quote, that nobody presents; and a copy that arrives after the quote's watch
window (one hour after expiry, or its run deadline while it waits) has closed. The window
is measured on the server's clock when the watcher processes the transfer, not when it was
sent: a copy sent inside the window but first seen after a watcher outage longer than the
window is also kept unrecorded. Present
such a transfer with its payment id while the quote is retained to have it refunded;
otherwise the operator sees it in the merchant account. A token transfer from any contract
other than the configured USDC contract is recorded for the operator when presented, never
credited as USDC, and not sent back. A transaction signed by the merchant, a transfer to
another account, or a call that is not a transfer is not money this server can account
for: nothing is recorded or consumed. Refunds go through the same outbox, refund-funding
check and maintenance barrier as every other refund, and a transfer is recorded once
however often or concurrently it is presented.

The RPC returns some numbers as JSON numbers beyond 2^53, such as `header.timestamp`. The
client parses integers exactly and uses `timestamp_nanosec`, which is a string.

### The RPC: no node of your own

The server watches finalized account changes over RPC and resolves incoming
receipts to their original transactions. It verifies each candidate with `tx`
at `FINAL` and its block before matching the exact quoted amount. A caller can
also present a hash directly. No node, external indexer or websocket is needed.

`--near-rpc` takes one or more endpoints, tried in order:

- A call moves to the next endpoint only when the first could not answer: a network
  failure, a timeout, an unreadable body or a rate limit (HTTP 429, or JSON-RPC code
  -429, which the free public endpoints return under load). An answer, including
  "unknown transaction", is final for that call; the caller's own retry covers a node
  that is a block behind.
- A refund broadcast moves on only when the request was refused. The signed bytes are the
  same everywhere, so a second submission is the same transaction, never a second refund.
- The pool prefers healthy endpoints for 30 seconds after an ordinary transport
  failure. Rate limits exclude the peer for at least that interval, including
  when all peers are unavailable. The pool honors longer retry hints up to 30
  days. The client limits each decoded RPC response to 8 MiB.
- Every endpoint must report the configured network before it is used. A missing
  network ID requires a new preflight. A different network disqualifies the
  endpoint for the lifetime of the pool.

Free public endpoints are enough for light traffic: a paid call is a handful of
requests (look up the payment and its block, then sign and send the refund). They rate-limit by IP address, so a busy server should use
a keyed endpoint first and keep a public one as the fallback.

## Refunds

Refunds are transfers in the payment asset from the merchant account. A queue in the server sends them
one at a time.

1. **Persist the owed refund as `queued`** before touching the network, so an RPC outage
   never loses it. Read the access key (`query` / `view_access_key`, `finality: "final"`)
   for its `nonce` and `block_hash`. The new nonce is `max(chain nonce, last nonce used) + 1`.
2. Build the Borsh `Transaction`, sign `sha256(transaction)` with ed25519, and compute
   the hash as `base58(sha256(transaction))`. **Persist the record as `signed`, hash
   included.**
3. Broadcast with `send_tx` (`wait_until: "FINAL"`), which returns once the transfer's
   receipt has executed. If the answer has no executed outcome yet, read it with `tx`
   (`wait_until: "FINAL"`). Only then is the refund `sent`. A transfer whose receipt failed
   (for example, the payer deleted its account after paying) is `failed_permanent` and
   logged for the operator; the NEAR is back in the merchant account.
4. If the broadcast fails, retry the **same bytes** with backoff (30 s up to 10 min).
   On expiry or a nonce rejection, look up every retained transaction hash at
   `FINAL`. A recent expired transaction can renew its block reference using
   its original signer and nonce when the finalized access key still permits
   that nonce. Store the renewed hash and retain the original for reconciliation.
   A nonce rejection with an unknown outcome retains the original refund for
   status checks and alerts the operator. Older replacements with unproven
   nonce history use status checks alone.
5. After 100 failed attempts, the refund is marked `failed_permanent` and logged for the
   operator. Check the original transaction history on an archival RPC or
   explorer before making a replacement. An old hash can be absent from a
   regular RPC node's history.

The merchant pays the refund's gas, about 0.000045 NEAR per plain transfer (the
transaction and its receipt each burn 0.0000223 NEAR at testnet's minimum gas price, as
read from a real testnet transfer). A refund is not sent when it is
smaller than 0.00001 NEAR (10^19 yocto). The receipt then shows `refund.status: "none"`,
and the amount counts toward `charged`.

## Threat model

| Threat | What happens |
|---|---|
| **Replay** of a paid call | The payment id maps to one stored outcome. Repeat calls return it and never run, charge or refund again. A different tool or different arguments with the same id are refused. |
| **Reuse of a consumed transaction** | `consumedTx` is durable and checked under the same synchronous step that records it. A second quote presenting the same hash is refused, even after a restart. |
| **Front-running a visible tx hash** | Anyone can see your transfer on chain. To use it, an attacker needs a quote whose exact amount matches (dust makes amounts unique among open quotes) **and** your payment id, which is a 72-bit secret only you received. A hash presented with another quote while its amount is still held by your open quote is refused **without consuming it**, so nobody can burn your payment with a free quote of their own. A transfer that matches no open quote is consumed and refunded to its signer, never to the presenter. A presentation with another payment id does not stop the watcher from paying your quote with your transfer; it only marks that payment as contested, so another exact transfer seen before your run would pay instead and yours would be refunded in full (whoever sent it pays for your run). Nobody but the signer can receive a refund. Treat your payment id like a password. |
| **Duplicate or unusable payment** | A second transfer for a quote that already has its payment, a payment in the other asset, or a batch of transfers is consumed into its own record and refunded in full to its signer, once, in the asset received, when it is presented or the watcher sees it inside the quote's watch window (see [Transfers no quote can use](#transfers-no-quote-can-use)). The quote keeps its own payment. A look-alike token is recorded and never credited as USDC. |
| **Paid but never run** | A paid quote runs only until its `runBy` deadline (one quote lifetime after expiry by default, `--near-paid-run-window-min`). After that it is refunded in full and never runs, so nobody can hold a paid quote to run later at its old locked rates. |
| **Underpayment / overpayment** | Exact match only. Any other amount is consumed and refunded in full, and nothing runs. So is a payment in the wrong asset or split over several actions. |
| **Wrong network** | The server only queries its configured network. A mainnet hash is not found on testnet, so the call errors and nothing is consumed. Every quote names the network. |
| **Expired quote** | Before payment, the caller gets a fresh quote. A payment whose block time is after `expiresAt` is refunded in full (`late_payment`). |
| **Restart mid-run** | The consumed hash and the `running` status are on disk before the run. On restart the quote becomes `interrupted` and is fully refunded, and it is never re-run. |
| **Refund failure** | The signed refund is persisted with its hash and retried with the same bytes. It is re-signed only when the old transaction is provably dead. The receipt shows `pending` until it is sent. |
| **Rate movement** | The quote locks NEAR/USD, XNO/USD and the swap rate for its whole lifetime (30 minutes by default, `--near-quote-ttl-min`). Settlement uses them even if NEAR or XNO moves, so the operator carries NEAR/XNO price movement for up to the quote lifetime plus the paid run window (60 minutes in all by default), and on a wallet-funded server until the received NEAR is swapped by hand. The swap margin (`--near-swap-spread-bps`) is the operator's cushion for it. |
| **Stale rate** | Checkout uses the last verified NEAR/USD and XNO/USD observations until fresh rates arrive. A new quote locks NEAR/USD, and XNO/USD where the server pays its provider in XNO, for at most `--near-rate-max-age-min` minutes (30); then new quotes stop until a fresh price arrives. On an API-key server XNO/USD stays informational, and a creator payout uses its last verified value, as the Market's do. Quotes already issued settle at their locked rate. `GET /rates` identifies the fallback and preserves the observation time. |
| **Swap exposure** | The swap rate is derived from two USD prices, not quoted by a venue, and the server never swaps. The NEAR the operator receives and the XNO it spends are recorded separately in the ledger; a real swap can cost more than the derived rate (fees, slippage, delay). Size the swap margin for that. |
| **Malicious graph** | Allowlisted nodes only, typed wiring, [validated file inputs](#media-sources), [explicit service consent](hosted-execution.md#custom-endpoints), no arbitrary provider settings, fragment-only share links decoded offline (damaged ones refused), no node that cannot run as wired, and caps on size (checked before a share link is inflated), nodes and links (checked before the graph is loaded), inputs and deposit. The run is bound to the priced graph: the quote stores the SHA-256 of its arguments and of the bound graph it priced, and a paid call that binds to a different graph is refunded in full without running, whoever pays the provider. A catalog price change alone is honoured at the quoted terms (never charged above the deposit). A quote checks the graph. Remote file checks and service consent occur during execution. |
| **Quote spam** | Quotes are free. At most 1,000 unpaid quotes are open at once; unpaid quotes are pruned an hour after expiry; a stored quote is a few hundred bytes, up to about 5 kB for a graph at the node cap whose binding filled in a setting on every node. Once a quarter of the open quotes or of the deposit amounts is in use, a client that already holds `--near-quotes-per-client` (20) unpaid quotes is refused (a quote counts while its amount stays reserved, up to an hour past expiry), and that share shrinks as the server fills, down to one quote each, so the last quotes go to many clients. Once 8 quote requests are in progress a client may run only 4, and requests reach the refund-funding check (which turns a request away once 16 wait) through a fair line: 4 at a time, up to 64 waiting, one client at a time in turn, the client with the most waiting giving way to a newcomer when the line is full. So one address cannot fill the server-wide cap, every deposit amount at one price, or the quote admission queue, and filling them takes many addresses at once (with the defaults, about 96 to fill the open quotes, and more than 64 sending at once to keep a newcomer out of the line). A quiet server limits nobody, so callers who share an address (a NAT, a hosted MCP client's egress) are not turned away while there is room. The client is the TCP peer, or, behind a reverse proxy on the same host or a private network, the last `X-Forwarded-For` hop (the address the proxy saw, with or without a port; a non-address such as `unknown` is one client); IPv6 counts per /64, and the /64s of one /48 together hold at most 4 clients' share. Behind a proxy that sends no `X-Forwarded-For`, callers cannot be told apart: only the server-wide cap applies, and they share one place in the fair line. Behind a proxy or CDN that connects from a public address, every caller counts as that address; set `--near-quotes-per-client 0` there, which turns every per-client limit off. A flood from many addresses can still make the server answer "busy" for a while (denial of service), but it cannot grow the state file without bound or block payments already quoted. Put a rate limit in front of the server if that matters. |
| **Lying RPC** | Out of scope. The configured RPC is trusted to report finality honestly. Use a provider you trust, or your own node. |

## Limitations

These are deliberate cuts for this version.

- [File inputs](#media-sources) must match the declared type and size.
  Game edits still require a Game made earlier in the workflow. A
  [Custom endpoint](hosted-execution.md#custom-endpoints) needs a fixed
  public HTTPS URL and service consent. Local addresses are refused.
- Fragment-less short links, and share links damaged in transit, are refused in NEAR mode.
  Paste the long share link or pass `graph`.
- Native NEAR and opt-in Circle-issued USDC only. Other tokens and meta-transactions
  are refused; the verifier accepts only the exact action for the quoted asset. A
  presented transfer of another token is recorded for the operator but not sent back.
- The configured RPC is trusted for finality. There is no light-client proof.
- One server process per state file. There is no multi-instance coordination.
- Deposits are bounds built from the public catalog, not guarantees. Text steps are bounded
  by `maxTokens`, but a provider can still bill more than the catalog suggests (for example
  a reasoning model's hidden tokens, if a provider does not count them against
  `max_tokens`). A run that costs more than its deposit is capped at the deposit without
  its dust (the dust is refunded), and the operator absorbs the overrun.
- Text results from releases before durable checkout replay may have a receipt
  without recoverable output. Replay never starts a second run.
- Built-in tools (`sfw_check`, `humanize-comment`) are not sold in
  NEAR mode.
- The NEAR pay page connects a wallet rather than using a universal payment QR code.
  Exact transfers sent outside that page are detected by the shared RPC watcher;
  an unmatched amount needs explicit confirmation to associate it with a quote.
  A transfer that nobody presents and whose amount matches no quote the watcher is
  watching (including a payment in the other asset or a batch) is not recorded or
  refunded automatically; see [Transfers no quote can use](#transfers-no-quote-can-use).
- The watcher cannot tell a mistyped transfer someone presented with their own payment
  id from someone else's honest payment presented by a stranger, so it pays the quote
  whose amount it carries as a contested payment. If that quote runs before its holder's
  own transfer arrives, the mistyped transfer pays for that run and gets its change.
- With both rails on one server, a NanoGPT max-cost refund to the shared Nano wallet is a
  receive like any caller payment; the Nano gate matches receives by amount, so such a
  refund can in rare cases match an open Nano quote's amount. This is the same exposure the
  Nano charge mode already has for its own runs; NEAR-paid runs on a wallet-funded server
  add more of those refunds. An API-key-funded server has none.
- Live NEAR/USD pricing needs a verified market observation. Use `--near-usd` to pin it.
- The swap rate is derived from two USD rates; no swap venue is queried, and the server
  does not swap NEAR to XNO. Replenishing the Nano float is a manual operator task.
- On a wallet-funded server the receipt's XNO figure is derived from the reported USD cost
  at the locked rate, not read from the wallet's invoice blocks (the wallet pays per
  invoice and does not attribute blocks to a run).
- `--xno-usd` is a command-line flag only; `SIGHUP` reloads `NEAR_USD` and
  `NEAR_SWAP_SPREAD_BPS` from the env file, not a pinned XNO/USD.
- The background rate refresh asks NanoGPT for an x402 invoice (never paid) and CoinGecko
  once per interval while any rate is live.
- Failure and restart scenarios are exercised offline against a local chain stand-in
  that speaks the public RPC wire format. Read-only testnet verification and one
  mainnet payment/run/refund have also passed; this is not a production load test.
- Unpaid quotes are pruned one hour after they expire. A payment for a quote that was
  pruned is answered "unknown payment id"; the NEAR stays in the merchant account and the
  operator must return it by hand.
- Free quotes are limited per client only by their count, and only once the server is busy
  (see Quote spam); a flood from many IPv4 addresses or IPv6 /48s (about a hundred) can
  still fill the server-wide cap, and more than 64 sending at once can keep a newcomer out
  of the quote line. `price_noodle` has no per-client limit.
- Reserve the merchant key for the refund signer. Another wallet using the
  same key can consume a nonce and require [refund reconciliation](#refunds).

## Module layout

```
src/near/errors.mjs      NearError (one error class, stable string codes)
src/near/account.mjs     NEAR account id check
src/near/amount.mjs      yocto <-> NEAR decimal, USD -> yocto at a locked rate (BigInt only)
src/near/base58.mjs      base58 encode/decode
src/near/keys.mjs        parse ed25519 secret keys, sign; never exposes or logs the key
src/near/tx.mjs          Borsh Transfer transaction, sign, hash
src/near/rpc.mjs         JSON-RPC client with injected fetch, exact integers, typed errors
src/near/verify.mjs      read and check a payment transaction
src/near/ledger.mjs      durable quotes / consumed hashes / refunds (sync atomic JSON file)
src/near/rate.mjs        NEAR/USD: static or CoinGecko, cached, fail closed
src/near/rates.mjs       NEAR/USD + XNO/USD + derived swap rate, swap margin, timer,
                         forced refresh, reload; what the NEAR gate and GET /rates use
src/near/refunds.mjs     serialized refund sender with persist-before-broadcast
src/near/explorer.mjs    per-network defaults (RPC, explorer) and nearblocks.io links
src/near/index.mjs       re-exports
src/custom-workflow.mjs  graph args, safety allowlist + caps, itemized pricing,
                         deposit, pricing-vocabulary formatters, authoring guide
src/near-gate.mjs        quote -> verify -> run once -> settle -> refund -> replay: finds and
                         verifies the payment, holds the lock per payment id, and gives the
                         sale below a port over its ledger record
src/sale/workflow-sale.mjs  the sale after payment, the same for every rail: the checks
                         against the quote, the run, the settlement or refund, the order of
                         those writes and sends, and what recovery does with a record
src/sale/terms.mjs       the deposit terms in integers: the charge cap and the settlement
src/sale/words.mjs       the sentences a failed, interrupted or abandoned paid run answers with
src/rail-router.mjs      one server, both rails: picks the Nano or the NEAR gate per call
scripts/near-simulate.mjs   whole flow offline: the real server binary against a local
                            chain stand-in and NanoGPT stand-in (npm run simulate:near)
scripts/dual-simulate.mjs   one server with both rails, offline (npm run simulate:dual)
scripts/near-check-tx.mjs   read-only: check a real transfer against the rules above
scripts/near-pay.mjs        pay ONE call on any running server (testnet or mainnet) and
                            check the payment, receipt and refund against the chain
tests/fixtures/near-fake-chain.mjs  the chain and NanoGPT stand-ins the tests and the
                            simulation share
```
