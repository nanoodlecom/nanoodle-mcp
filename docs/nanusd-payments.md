# NanoUSD payments

Status: **in preparation — the rail is not live.** The gate, adapter,
durable store, server surface and CLI wiring are built and proven
offline (tests/nanusd-gate.test.mjs, tests/nanusd-door.test.mjs,
tests/sale-json-store.test.mjs); no deployment accepts NanoUSD yet. This document describes the design that will open,
so reviewers can check it before any money moves.

## Activation (config-only)

The NanoUSD door is a second HTTP listener of the same server, composed
in `src/nanusd/host.mjs`. It is configured — never coded — on:

- `--nanusd-serve [host:]port` (or `NANUSD_SERVE`) and
  `--nanusd-public-url <origin>` (or `NANUSD_PUBLIC_URL`): the door
  exists. It serves the front page and llms.txt immediately and answers
  `/nanusd/health` **503 `{active:false}`** — the correct pre-launch
  posture.
- `NANOODLE_NANUSD_ENABLED=1`: the rail flag. It ships OFF in every
  configuration in this repository. `NANOODLE_NANUSD_ENABLED=drain`
  starts the door to settle what it holds and quote nothing new (see
  [Rolling back](#rolling-back)).
- `NANUSD_RPC_URL`: the NanUSD node RPC the gate watches and pays
  through.
- `NANUSD_MERCHANT_SEED` or `NANUSD_MERCHANT_KEY`: the merchant secret
  (environment or `--env-file` only — never a command-line value, never
  logged). `NANUSD_MERCHANT` may pin the expected `usd_` account; a
  mismatch with the secret's account refuses startup rather than
  stranding payments.

- The server's `--out` directory: the door keeps its state there, in
  `nanusd-door.json` (see [Recovery](#recovery)), and holds it as a
  payment writer, as the other rails hold theirs: a second process on
  the same directory or the same merchant account leaves its own door
  off rather than claim the same payments.
- The recorded unit check, `nanusd-unit-check.json` in the same
  directory (see [The unit check](#the-unit-check)).

The rail turns on only when the flag, the RPC URL, the secret, the state
directory and the recorded unit check are all present, and the node
still shows the unit check's transfer; each missing piece leaves the
door open-but-inactive with the reason logged. With the flag off the
door reads, opens and creates nothing in the state directory. None of
the remaining launch decisions (accepting the custodial risk, the
treasury posture, node provisioning, the DNS attach) is a code change.

## The unit check

Every amount on this rail is converted with one constant: 10^30 raw per
NANUSD (`src/nanusd/units.mjs`), the stock Nano value the NanUSD fork is
assumed to keep. Nothing in this repository can prove it; a transfer on
the live network can. So the flag turns the door on only after the
operator has recorded that check:

1. From a wallet that shows NANUSD amounts (NanChat, Nanswap), send
   exactly **0.01 NANUSD**, as the wallet states it, to the merchant
   account. A self-transfer from the merchant account is fine.
2. Run, on the server, with the server's own settings:

   ```
   node scripts/nanusd-unit-check.mjs --out <the server's --out> --block <the send's block hash> [--env-file <file>]
   ```

   It reads `NANUSD_RPC_URL` and the merchant (`NANUSD_MERCHANT`, or the
   account of `NANUSD_MERCHANT_SEED` / `NANUSD_MERCHANT_KEY`) from the
   environment or the env file, never prints a secret, and sends nothing.
   It asks the node for the block and records it only when the node shows
   a confirmed send to the merchant of exactly **10^28 raw** (0.01 at
   10^30). Exit 0: recorded. Exit 1: the node moved another amount (it
   says how much), or the block is unconfirmed, not a send, or to another
   account; nothing is recorded. If the wallet showed exactly 0.01 and the
   node moved another amount, the unit is different: `units.mjs` must
   change before this rail takes any payment. Exit 2: a setting is
   missing or the node could not be asked.
3. Start the server with `NANOODLE_NANUSD_ENABLED=1`. At every start the
   door reads the record (a private file: a link, another user's file or
   one others can read is refused) and asks the node for the block again;
   a record for another merchant or another unit, or a block the node no
   longer shows as that send, keeps the door off with the reason logged.
   A record cannot be made by setting a variable.

A record must be made for each merchant account and state directory.

## What NanoUSD is — and is not

NanoUSD (NANUSD) is a USD-pegged asset issued by
[Nanswap](https://nanusd.com/), launched 2025-10-22, claimed to be backed
1:1 by USDC reserves held at a public Polygon address
(`0x72ebfe736b58cdadfa62ab1fef95526047c437a1`, linked from nanusd.com).

It is **not** a token on the Nano (XNO) network and it is not USDC.
NanoUSD is the native asset of its own network: a Nano-protocol fork
(`yxse/nan-node`, custom genesis) whose accounts start with `usd_`, with
public peering at `peering.nanusd.com:7090`. Transfers are ordinary
Nano-protocol send/receive block pairs on that ledger — feeless, with
sub-second cementing on a small representative set. Nano mainnet RPC
cannot see them; this server reads them from a NanUSD node.

Trust shape, plainly: holding NANUSD is a custodial claim on one small
operator's reserve. That is a different risk from bearer assets like XNO
or NEAR, and the front door says so. Reserve parity (balance vs. supply)
was not independently verified at design time.

## How a payment flows

If `price_noodle` returns `structuredContent.free` set to `true`, the
[eligible custom graph](near-payments.md#which-graphs-a-paid-server-will-run)
runs through `run_noodle` without a quote or deposit. Mixed graphs charge
for model usage and normal fees. Saved tools keep their existing terms.

The NanoUSD gate is an instance of the shared payment route
(`src/pay/route-core.mjs`) with the NanoUSD adapter
(`src/nanusd/adapter.mjs`) — the same lifecycle as the Nano and NEAR
gates, its own route throughout:

1. `price_noodle` (free) prices the run in USD on exact terms and lists
   anything that stops a quote, with this door's figures.
2. `run_noodle` returns a quote: id `uq_…`, the merchant `usd_` account,
   an exact NANUSD amount, and a 30-minute expiry. Since stage S7 a
   composed workflow is sold by the shared sale core
   (`src/sale/workflow-sale.mjs`) on **exact-1** terms, as on the NEAR
   and Nano rails: the core checks the graph (no short links, only the
   [allowed node types](near-payments.md#which-graphs-a-paid-server-will-run),
   [file inputs](near-payments.md#media-sources), [custom services](hosted-execution.md#custom-endpoints)
   and [media and browser checks](hosted-execution.md#browser-checks)),
   binds it (the model limits the
   catalog sets are written into the graph the quote prices) and prices
   it; the amount asked is the most the bound graph's models can cost
   plus 20% (E + 20%), in raw at the 1:1 peg, rounded up to the
   micro-NANUSD grid (10^24 raw), plus this quote's own **tag**: a whole
   number of micro-NANUSD that makes the amount unique among the door's
   quotes and always comes back. Two open quotes' amounts are always at
   least two micro-NANUSD apart (tags 1, 3, 5, …), so a transfer one
   micro-NANUSD off pays no other caller's quote. A most above $2 is
   refused, and nothing is quoted. Saved tools keep **deposit** terms.
   For [Patchling steps](near-payments.md#patchling-steps) the server
   checks the deposit against the actual inputs. The tag identifies
   the quote and never increases what the run may spend.
3. The payer sends that exact amount in one transfer (NanChat deep link
   or QR on the pay page for humans). Every quote says that only that
   amount, in one transfer, pays it: a different amount, a second
   transfer, or one sent before the quote existed pays nothing and is not
   returned automatically (see [Recovery](#recovery)).
4. The gate detects the transfer on its NanUSD node and takes it only
   when the node shows it confirmed and sent after the quote was made (a
   transfer the node first saw before the quote, of the same amount, is
   never taken for it, nor is one the node keeps no time for: its
   `local_timestamp` is 0). It looks for payments on every paying call,
   status page read and once-a-minute sweep (the sweep looks before it
   sends anything), and records every transfer it sees, whether or not a
   quote is open for it. The door's wallet receives (pockets) only
   transfers the door has already seen — a payment it took or a transfer
   it recorded — so one nobody has called back for yet stays receivable,
   where the next look finds it however long that takes. The paid run is checked and bound again just
   before it runs; a price that rose since the quote, a bound graph that
   changed, or a catalog that cannot be read stops it before any model
   work and everything sent comes back. Each provider request of the
   paid run is held to what was priced, as on the NEAR rail (see
   [Requests are held to the price](near-payments.md#requests-are-held-to-the-price)).
   When the server pays the model provider from its Nano wallet (no
   NanoGPT API key), each paid run spends inside a budget of the most its
   quote can charge (E + 20% for `run_noodle`, the deposit for a saved
   tool), priced at the XNO/USD rate the server reads when the run starts
   (the Nano rail's, the NEAR rail's, `--xno-usd`, or else NanoGPT's own
   x402 invoice pair): an invoice past it is refused before it is paid,
   as on the Nano and NEAR rails, so a wrong price line costs the operator
   nothing. A paid `run_noodle` that cannot read a rate does not start (the
   payer is told to call again; past its run deadline everything paid comes
   back); a saved tool's call fails before any model step and is refunded in full.
5. Settlement, `run_noodle`: charged = the model cost the run used + 20%
   (the meter's figure, never more than E + 20%), and everything else
   sent comes back **in NANUSD**, the tag included. A run that fails
   after some steps ran charges only those steps' model cost, with no
   fee, and delivers what they produced (`failed_partial`); a run where
   nothing ran returns everything. This door keeps those outputs in the
   server's memory only, and the reply says so: repeating the call with
   the same payment id shows them again until the server restarts, and
   the receipt after it. A refund smaller than one
   micro-NANUSD is kept rather than sent. Saved tools: charged =
   min(actual model cost + 20%, deposit); a failed run is charged the
   model cost the provider billed, with no fee, also when no finished
   output comes back, and everything returns when nothing was billed (a
   quote issued before 0.11, without `failTerms`, returns the whole
   deposit). When the provider reported no price for a finished run, the
   charge follows the invoice this server paid from its wallet, when it is
   known, and the receipt says so; otherwise it follows our own estimate and the receipt says that it is ours
   (`billedAs: "estimate"`). On either terms, a run that finishes but could not collect a
   file it paid for is charged the model cost with no fee, delivers what
   did arrive, and says so (`feeWaived` on the receipt). No exchange-rate oracle exists on this rail — 1 NANUSD =
   1 USD at quote time, by the peg. Refund reasons are fixed categories,
   never free text.
6. The receipt has three legs: the caller's on-chain payment; the model
   payment **derived** at the locked 1:1 rate and labelled derived
   (never read off a NanoGPT invoice); and the change/refund send with
   its block hash. A `run_noodle` receipt also gives each figure in raw
   (`paidRaw`, `chargedRaw`, `costRaw`, `feeRaw`, `refundRaw`), and
   charged + refunded is always what was sent.

Repeating a paying call replays the stored outcome. A payment reference
settles at most one quote, once, and a payment id runs only the tool and
arguments it was quoted for: other arguments under the same id are
refused, and nothing is run or charged for them.

## Recovery

The door keeps its quotes, the payment references it has taken, the
sends it owes and the wallet's prepared blocks in one store,
`<--out>/nanusd-door.json` (`src/sale/json-store.mjs`), written the way
the NEAR ledger is: every change is on disk (written to a private
staging file, synced, renamed, the directory synced) before the door
acts on it; the file is private to the server's user; a link, a file
with other hard links, a torn file or one a later release wrote is
refused rather than taken for an empty start; fields this release does
not know are kept. Each write carries its own id, so a second process
that replaced the file is noticed before it is written over.

- Paid after the quote expired (within 24 hours of its expiry): the
  whole payment is refunded to the source account, and nothing runs.
- Paid the wrong amount, paid twice, sent before the quote existed, sent
  with no time on the node, or sent while no quote was open: nothing runs;
  the transfer is kept in the store (its block hash, payer and amount,
  and why it paid nothing, for 24 hours, at most 1,000 of them) and logged
  for the operator to reconcile, and is not returned automatically.
- Restart with a paid quote that has not run: it can still be run with
  its payment id until its run deadline (30 minutes after the quote
  expires); after it, the door refunds everything paid, at its next start
  or its once-a-minute sweep, and never runs it.
- Restart mid-run: the run is not resumed. The door marks it interrupted
  and refunds everything paid; a run the old process is still finishing
  can no longer write to the store, so it neither settles nor sends.
- Sends: each sale has exactly one send (its change or its refund),
  journaled in the store before it is broadcast and keyed to the sale,
  so a retry, a concurrent call or a restart repeats the same block
  instead of sending again.
- A taken payment reference is kept in the store with its quote, so a
  restart never lets the same transfer pay again; a quote's amount stays
  reserved for 24 hours after it ends, so no new quote is given it.
- The store is at most 32 MiB. New quotes stop (the caller is told to try
  later) once it passes three quarters of that, so the quotes it holds
  can always be settled and refunded. A quote's record keeps the graph it
  priced, so one client (an address, with its network's share, as on the
  NEAR rail) may hold at most 1 MiB of unpaid quotes, less once the store
  is a quarter full; an unpaid quote past its run deadline keeps only its
  terms (a late payment's refund needs no more), a few hundred bytes for
  the rest of its 24 hours.
- A record the door cannot settle (hand-edited, or not a record at all)
  stops it at start with the record named; correct or remove it with the
  server stopped. One with a status this release does not write is held
  for the operator: nothing is run, charged or sent for it, and its payer
  is told to contact the operator.
- A write that fails leaves no staging file behind, and one a killed
  process left is removed when the store is next opened.

The store from releases before stage S7 did not exist (their quote state
was in memory); the wallet journal those releases wrote,
`nanusd-wallet-journal.json`, is read into the store at start (entries
the store already holds are left as they are), and is never written again.
A block it prepared that the node already shows is marked sent; one the
account has moved past (it can never land) is logged for the operator to
reconcile, is never signed again, and does not hold up the door's other
sends.

## Rolling back

A release from before stage S7 never reads `nanusd-door.json`: it would
forget every quote the door holds and never refund a paid one. It also
matches a payment by its amount alone, against every transfer still
receivable on the merchant account and every one received in the last 40
minutes, and starts its tags again at the first, so a transfer that
already paid a quote here would pay a new caller's quote of the same
amount there. Before running one:

1. Restart this release with `NANOODLE_NANUSD_ENABLED=drain`. The door
   then runs or refunds paid quotes, sends what it owes, quotes nothing
   new, and each sweep receives the transfers it has seen (50 at a time)
   and records how many are still receivable. Its health says
   `"draining": true` (still 200), and the server's log line says
   `rail DRAINING`.
2. Run `node scripts/rollback-check.mjs --nanusd --out <the server's --out>`
   until it exits 0. It refuses (exit 1) while any quote is pending,
   paid, running, expired less than 24 hours ago with no payment, owed a
   refund, or owed a send, or while the wallet holds a block it has not
   published; until the draining door's last count of receivable
   transfers, made after its last receive, is 0; and until that last
   receive is more than 45 minutes old (the older release's 40-minute
   history, and a margin for clocks). Exit 2 means the store could not be
   read. Then stop the server and start the older release.

A wallet other than this server's that holds the merchant's seed (NanChat
with the same seed, say) can receive transfers this door has not seen;
neither the door nor the check can tell. Do not open one on the merchant
account. A transfer that paid nothing stays in the store's strays for the
operator to return by hand.

## What must happen before this rail opens

1. Verify the raw unit exponent (assumed 10^30, the stock Nano value)
   against a live NanUSD node with a 0.01 NANUSD self-transfer, and
   record it ([The unit check](#the-unit-check)): until it is recorded
   the flag cannot turn the door on.
2. Stand up (or obtain) a NanUSD node endpoint the server can read.
3. Decide the confirmation bar for a small-representative network and
   the treasury posture for a thin custodial asset (operator decisions,
   tracked outside this document).
4. Attach `nanusd.nanoodle.com` (DNS + deployment), set the activation
   config above, and flip the rail on explicitly. Until then every
   payment route on that host answers 503.
