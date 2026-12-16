# Shared Nano run funding

Hosted wallet-funded Nano checkout, NEAR/USDC saved and custom workflows,
NanoUSD door runs, and Market workers use one controller on the wallet's block
queue. A run reserves
working capital before inference. Each provider invoice must fit both its
cumulative USD maximum and its exact raw Nano maximum. Terms come from the paid
quote or accepted job; caller arguments cannot grant spending authority.

`createNanoWallet` exposes `ops.withFunding(terms, execute)` and
`ops.fundingStatus()`. Server-created terms contain a stable run identity, a
maximum USD prepayment, an exact raw Nano limit and optional creator overhead.
The quote's locked exchange pair determines these limits; a NanoUSD quote is
priced in USD at the 1:1 peg and locks no XNO pair, so its run's raw limit is
priced at the XNO/USD rate read when the run starts. Creator markup stays
outside model authority. Provider maximum prepayments differ from final model
cost: a provider refund increases future spendable capital and never resets the
current run's cap. Failed or ambiguous payments still consume authority.
Inside a run, `ops.fundingOverBudget()` lists the invoices its limits refused,
and `ops.fundingRateMoved()` those of them whose USD fitted and whose raw did
not: the XNO price fell after the quote locked the pair. The Nano rail's custom
sales say such a stop as the rate's, not the estimate's. `ops.providerPayees`
reports each address the wallet pays an invoice to, so the Nano gate never reads
that provider's refund to this wallet as a caller's payment.
The wallet checks current liabilities again right before publishing a provider
payment. A send rebuilt on a fresher frontier must still fit the balance after
covering other reservations and claims.

During an XNO rate-oracle outage, Nano checkout and wallet-funded Market
pricing can use a cached rate for up to five minutes after the last successful
probe. Already issued quotes retain their locked rate.

Concurrent nodes inherit one opaque async scope. The wallet captures the
enqueuer's scope before entering the queue, so another caller's queue drainer
cannot substitute its budget. Duplicate invoice identities, nested runs and
detached work after scope closure are refused. Earlier queued payment attempts
finish resolving before unused capital releases. Omitted saved-workflow token
limits are bound consistently with pricing. Before a funded Nano saved-workflow
run starts, the catalog forecast its deposit was quoted from is checked again at
current prices, for the graph the run sends and with this call's inputs carried
along the wires (text at four UTF-8 bytes a token; an llm's output and answer at
the maxTokens it is sent, which is 2,000 tokens or the model's lower limit when
the workflow sets none, not the 500 the quote's forecast assumes, because the
provider invoices a prepayment at that limit); a forecast above the
budget refunds the deposit before any model work. The worst-case bound that
prices custom graphs is not compared with this budget, because the deposit was
not quoted from it. Input that is denser than four bytes a token (spaced digits,
for example) can still pass this check and stop part way at the run budget.

Live ledger owners supply customer refunds, in-flight Nano sends and creator
debts. Completed work hands its earned creator claim to the ledger before its
funding scope closes. Disabled Market profiles still contribute their recorded
debts through read-only disk fallback. Exhausted refund retries remain held
liabilities requiring reconciliation. Malformed state cannot become zero debt.
All Nano transfers, including refunds and payouts, preserve other runs' reserved
capital. A trusted ledger owner may consume its own recorded claim; graph JSON
cannot provide that authority.

Market revenue is deferred and never counted as cash. New creator terms stay
within the accepted workflow's priced budget. Workers verify the current public
platform fee before accepting/starting inference, and bidders verify it before
bidding. A fee above the pricing allowance refuses new work; an unavailable fee
check backs off. A completed answer is not reused for a later execution phase.

The private `out/funding-health.json` snapshot selects aggregate counts and raw
amounts, is mode 0600, and is excluded from public artifact delivery and sweeping.
It is telemetry, never financial authority. New quotes pause when it reports an
unfunded pool or unavailable state. Quote admission also expires 60 seconds
after the last healthy refresh, using a monotonic clock. A refresh stuck on the
wallet queue cannot leave checkout enabled indefinitely; a new healthy refresh
is required to resume. Expiry preserves existing debt accounting and settlement.
A failed snapshot write also pauses Nano
authorizations; read-only recovery can resume after storage recovers. The
five-minute operational check requires fresh enforcement telemetry, tests its
own atomic balance against liabilities plus reservations, and flags old scopes.
It also checks both public MCP listeners without executing a workflow.
The monitor evaluates NEAR/USD separately from XNO/USD so a stale NEAR spot
price leaves the Nano funding checks available.

When a provider API key pays for models, authored NEAR and USDC workflows
reserve their creator payout in the shared Nano wallet before execution. The
wallet uses the locked rate and exact deposit, including payment dust. If the
payout cannot fit alongside other reservations and debts, the customer gets
the full deposit back before any model work starts. A durable ledger entry
protects the payout after the reservation releases.

The monitor requires evidence of this reservation policy and checks paid
queues and authored previews against both the live unreserved pool and the
confirmed on-chain balance. Preview funding includes the maximum payment dust.

## Verification and remaining recovery limits

Offline tests exercise actual hosted Nano, NEAR and USDC saved/custom calls
through provider 402 invoices and wallet block publication fixtures. Other fault
tests cover concurrent budgets, oversize/malformed invoices, debt handoffs,
creator fees, exhausted refunds, changed/unavailable Market fees, storage
failure/recovery and private telemetry. These fixtures spend no real money and
run no inference. Read-only upstream sample quotes also cover the current five
NEAR demos' text, image, music and video models. Sample prompts are not a proof
of every possible user input or permanent provider prices.

This controller holds reservations in memory. It does not replace a durable
signed-intent journal, a fenced single writer, ambiguous-send reconciliation,
encrypted off-server backups or a restore rehearsal. Completed Nano text
payments cannot regenerate inference after restart just because result text was
not retained; their financial receipt remains available. Interrupted unsettled
work and ambiguous legacy sends still require the recovery audit. Never start a
second writer or discard state to bypass an unresolved payment.

Track deployment evidence and the remaining service-wide requirements in
[operational-reliability.md](operational-reliability.md).
