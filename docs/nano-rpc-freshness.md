# Nano RPC account freshness

The private `out/funding-health.json` includes `nanoRpc.checkpoint`: the network
genesis, public account, highest observed account head and highest confirmed
head, each with its hash and block count. Locally published unconfirmed heads
remain in that floor; lagging peers cannot lower it. The report selects these
fields explicitly and remains 0600 and inaccessible through `/out`. The public
operational report contains only the checkpoint probe's status code.

Capture a fresh healthy checkpoint while the original writer is still running
and idle, then fence it before a migration or replacement. Compare the new
confirmed account view and block ancestry against that floor. A missing,
wrong-wallet, conflicting or behind-floor view must stop the handoff. This
telemetry is an input to an operator handoff; it is not a durable journal,
an automatic restore mechanism or permission to run two wallet writers.

A guarded app records its final wallet checkpoint in private
`out/nano-handoff.json` after a clean operator-requested drain. It binds the
record to the paused operation and the outgoing kernel process. A version 2
startup permit can carry that checkpoint into the replacement. Before any
payment recovery, two independent mainnet peers must agree on the newest
confirmed account head and confirm the old observed head. If the new head is
higher, each peer must confirm the checkpoint block on the same account at the
recorded height. A previously pending head must have confirmed before it can
qualify the handoff. These checks use wallet reads and seed the replacement
process's existing monotonic read guard.

Hosted wallets with a required state policy and startup permit path also keep
`out/nano-wallet-checkpoint.json`. A verified version 2 startup permit seeds
this file under the existing writer locks. The wallet syncs each newly
confirmed checkpoint to disk before using that account view, after two
independent peers confirm the same block. Keep this file with the rest of the
output directory in backups.

After an unplanned restart, the wallet verifies the saved checkpoint before
using the pool. Reads retry while peers catch up, and the periodic funding
check reports the refusal. Once quorum returns at or above the saved checkpoint,
the same process can use the pool again. A missing or invalid checkpoint needs
operator reconciliation. During normal operation, a healthy configured standby
can corroborate the owned node while another primary is behind.

Hosted paid tools and Market workers enable the shared wallet's read guard.
`NANO_RPC_URL` / `--nano-rpc` accepts one to eight distinct, comma-separated
endpoints. Configure independently operated mainnet nodes: with multiple endpoints,
each account read needs at least two readable mainnet peers. An explicitly single
endpoint retains validation and monotonic account checks but has no independent
peer comparison. Ordinary local wallet use keeps its existing opt-in behavior.

For a hosted wallet with a durable checkpoint, set `NANO_RPC_TRUST_OWNED_PRIMARY=1`
to authorize the node you operate at the first `NANO_RPC_URL` entry. Use its
Tailscale IPv4 address and configure at least two independent fallbacks. The
owned node must prove mainnet and the saved wallet checkpoint, then pass the
same account, receivable and history validation as other RPCs. When the owned
node cannot qualify a read, a fallback quorum must prove the wallet checkpoint.
New publications use the node or fallback set that verified the wallet view.
The readiness monitor reports degraded primary or failover coverage even while
another path can verify checkout.
The wallet guard and scheduled check reject equivalent RPC URLs before probing
them. Default ports, host capitalization, DNS root dots and URL fragments cannot
create a second vote. Distinct URLs still require independently operated nodes.

Each endpoint must expose the confirmed mainnet genesis block and modern
`account_info` fields, including current and confirmed frontier, height, balance,
representative and `confirmed_receivable`. Network identity expires after
30 seconds. Each read, including its response body, has a 2.5-second limit
or the configured timeout, whichever is shorter. A primary peer renews its
network proof before a read with 7.5 seconds or less left on that proof.
This allows time to read receivables, account information and history in
sequence. A failed renewal excludes that peer. The original expiry still
applies to in-flight reads. Standby requests keep their existing budget.
The wallet stops reading after 4 MiB of decoded data. A failed account
transport sets the peer aside for five seconds and requires a new genesis
proof. A damaged response after publication goes through outcome recovery.

HTTP 429 and numeric or string 429 errors inside HTTP 200 responses put that
peer into cooldown. The read guard honors JSON `retry_after` seconds and HTTP
`Retry-After` seconds/date hints, as described in the
[provider's retry guidance](https://docs.nano.to/rate-limits). Without a longer
hint, repeated refusals back off from 30 seconds to five minutes; provider hints
are bounded to 30 days, covering observed multi-day IP penalties. Successful
account or block reads reset that escalation.
Cooling peers receive no read or publish attempts. Other qualified peers keep
serving, and the required independent-peer minimum stays the same.
When a history read is rate-limited, new requests to that peer stop even if
another peer is still finishing the payment scan. The scan can keep the
receivables it already verified. It needs confirmed history to advance its
history cursor.

Reads fan out to qualified peers. The wallet selects the newest consistent
account height; at the same head, the greater confirmed pending total wins over
a stale empty view. A peer more than two blocks behind the newest confirmed
account height cannot count toward quorum or receive a new publication. The
five-minute check reports that peer and checks quorum using the same rule.
The wallet rejects malformed amounts, conflicting heads/balances,
regression below an observed or locally published head, and unknown unconfirmed
heads. A local published chain can continue while its confirmations arrive.
An unavailable quorum pauses new spending rather than treating an outage as an
empty account. This is a freshness check over trusted RPCs, not a Byzantine
consensus protocol or a guarantee when all configured nodes are frozen together.

A new quote starts a scan immediately. The verified watcher keeps its usual
poll interval for the first and last 20 seconds of each pending quote.
Between those windows it waits five seconds between successful scans, or
longer if configured. With only expired quotes it waits at least 20 seconds
between scans for late deposits. Outstanding refunds, history backfills and
failed scans keep their own retry schedules.

Receivable scans request confirmed sends only. A short complete pending page
must agree with that peer's atomic confirmed pending total. History scans expose
only confirmed entries so the payment cursor cannot advance past an unconfirmed
receive. If a primary endpoint omits predecessor links, the reader requests one
bounded batch of confirmed blocks from that peer and checks their hashes,
ownership, height and receive details before validating the full history chain.
Block outcome reads consult the qualified peers: a positive confirmation
wins over a stale negative response, and partial outages cannot establish that a
block is absent. State-block contents must hash to the requested block ID.

The account cache expires within 30 seconds. New publications prefer peers that
reported the newest selected account view. Publication still follows the existing
ambiguous-outcome policy; this read guard does not persist signed transaction
intents, fence competing processes or make legacy restart recovery safe.
Those require the separate durable recovery work.

The private funding snapshot includes only peer counts and the last successful
read time. Missing coverage, stale reads or network-identity failure make funding
health fail and pause new quotes. The existing five-minute readiness monitor
checks runtime enforcement as well as each peer's mainnet identity and confirmed
account view. It performs no inference, work generation, signing or publication.
No endpoint URLs or credentials are included in that report.

When a scheduled check starts during a newly reported standby budget pause,
it allows one funding refresh before sampling the ledgers. The wait ends
7.5 seconds after the failed observation. The service keeps its normal
admission rules throughout. The monitor then performs the complete check
against current state. A recovered pause remains in the report and alert
history. An ongoing pause still closes all affected lanes.

Private funding telemetry additionally selects a configuration digest and
cooldown peer indices/deadlines. The monitor verifies that the digest matches its
own ordered endpoint configuration before using those indices. An active
cooldown stays visible and suppresses new requests even when the funding report
records a failure or its financial evidence has expired. Hosted wallet startup
also honors unexpired deadlines from the last recorded report for the same peer
order. A restarted wallet still establishes fresh network and account quorum.
The monitor queries the other peers and independently verifies
their frontier agreement and available quorum; loss of quorum closes admission.
Those peers must also corroborate the latest confirmed wallet checkpoint from
the runtime report. A peer already beyond that height proves the checkpoint
with a confirmed historical block whose contents hash to the expected ID.
The monitor needs two witnesses in a multi-node configuration. It can use a
fresh standby-assisted checkpoint alongside one matching direct observation.
If the proof expires during the check, the monitor can read the local report
once more. A new observation must advance the wallet read and report times,
match the process, checkpoint, RPC policy and financial state, and pass all
ordinary funding checks. This leaves the original expiry intact. Nano payment
readiness still needs direct confirmation of the receivable and history reads.

For an additional read-only provider, set `NANO_RPC_READ_RESERVE_URL` on
both the hosted wallet and its readiness monitor. Use an independently
operated HTTPS endpoint on a different hostname from every primary and
the metered standby. Move it out of `NANO_RPC_URL` if already listed. Keep
at least two ordinary endpoints and at most eight endpoints in total.
Leave the setting unset to disable the reserve.

The wallet tries the reserve when only one eligible primary can prove
the account or payment window. It can also corroborate a block lookup.
The reserve must prove mainnet and match the primary's entire account
view. Payment detection needs both confirmed receivables and anchored
history. A disagreement stops the read. When the reserve is unavailable
the metered standby can still corroborate a primary within its budget.
Neither read-only provider receives proof-of-work or publication requests.
They cannot form a pair without a primary.

The five-minute monitor independently probes the reserve, including its
payment window. Allow for these requests and for repeated payment scans
during an outage when choosing a provider. The reserve observes provider
cooldowns. Adding it to an otherwise unchanged configuration preserves
existing cooldown deadlines, including the standby's. The private report
indexes the reserve after the primaries and before the metered standby.
Checkout refusals log a fixed reason such as `nano-rpc-standby-budget`.

For a standby on a separate provider, set both `NANO_RPC_STANDBY_URL` and
`NANO_RPC_STANDBY_REQUESTS_PER_MINUTE`. Use two to seven primary peers and a
standby on a different hostname. Set the budget from the provider's spare quota
after accounting for other uses of the account. The setting accepts 3–120
attempts per rolling minute in the hosted process. Genesis proof, account and
block reads, and failed attempts all count. The wallet also honors the provider's
rate-limit cooldown. The local budget restarts with the process.

The standby stays idle when the required primary peers provide the requested
proof. If two peers can verify the account but only one current peer proves
payment history, the standby can corroborate that peer's complete payment
window. The standby must prove mainnet and match that peer's entire account
view. A conflicting, behind, or exhausted standby cannot fill quorum.
The standby may read a block outcome. The wallet publishes only through the
corroborated primary when the account read used the standby. The standby role
does not request work or broadcast blocks. The five-minute monitor checks a
fresh standby-assisted checkpoint against a directly readable primary. It
reports when the standby covers quorum and makes no separate standby requests.

A wallet sweep uses the corroborated account view from its confirmed receivable
read to build the receive. While both mainnet proofs are fresh, an exact
confirmed block from the primary can settle a journaled send. Establishing an
absent block still requires every selected peer. If the local standby budget
runs out, refunds and creator payouts retain their signed intent and retry count.
The monitor continues to track the age of these obligations.

Offline tests include a real hosted server with a frozen preferred peer and two
current peers. Nano, NEAR and USDC saved/custom runs, timeout refunds and replay
all use that fixture. The frozen peer returns empty pending/history lists and
stale negative block lookups; new sends use the current observed peers.

Pre-deployment read-only verification on 2026-11-17 at 06:30 UTC used the exact
module against the running service's wallet and all four configured endpoints.
All four proved mainnet and returned readable account views; the current block
was confirmed, history contained ten confirmed entries, and the chain balance
matched the private runtime snapshot. No wallet writer or inference was started.
