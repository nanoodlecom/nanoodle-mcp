# Custom workflows paid in Nano (`NANOODLE_CUSTOM_RAILS=nano`)

By default the Nano rail (`--charge-usd`) sells only the server's saved tools,
and `run_noodle` (a graph the caller composed, or a share link) is sold for NEAR
or USDC on NEAR. With `NANOODLE_CUSTOM_RAILS=nano` the Nano rail sells
`run_noodle` too, and offers `price_noodle` and `noodle_guide`. The sale goes
through the same core as NEAR's (`src/sale/workflow-sale.mjs`): the same checks
of the graph, the same binding of the paid run to the quoted graph, the same
meter, and the same exact-1 terms (`src/sale/terms.mjs`), whatever
`NANOODLE_SALE_TERMS` says. Only what is Nano's stays in the Nano gate
(`src/gate.mjs`): the amount tag, payment matching, `gate-state.json`, and the
owed-send journal every refund, change and author payout goes through.

The same [Patchling limits](near-payments.md#patchling-steps) and
[browser checks](hosted-execution.md#browser-checks) apply here. A Game
can edit an upstream Game's output. A caller cannot upload saved HTML.
Use `price_noodle` to check the build and possible repair costs for free.

When the Nano rail offers `run_noodle`, [eligible custom graphs](near-payments.md#which-graphs-a-paid-server-will-run)
with no model steps or creator payout run free without a deposit.
Since 0.16.1, Text, Choice and Join can run on their own or together.
Comments are optional notes and cannot run alone. Media processing,
[uploads](near-payments.md#media-sources), Split text, Compare and
[Custom endpoints](hosted-execution.md#custom-endpoints) also qualify.
Only call a service you trust with the data. Check `structuredContent.free`
in `price_noodle` before running.
Mixed graphs charge for model usage and the usual fee. For example,
Lip Sync uses a paid video model, while trimming its audio adds no cost.
For Speech, check the model's [voice sample requirements](hosted-execution.md#speech-samples)
before wiring an Audio input or a trimmed clip into `tts.audio`.

Unset (the default), nothing about the Nano rail changes: its tool list,
answers, files and sends are what they were. Saved tools keep their deposit
terms with the setting on too, and their quotes read as before; in wallet mode
one thing about them differs with the setting on: a send from an address the
wallet paid a model provider's invoice to in the last day is the provider's
refund, so it never pays a quote, a saved tool's included (see [the provider's
refunds](#in-wallet-mode-the-providers-refunds-are-the-operators)). A server
without the Nano rail (stdio, a free `--serve` listener, NEAR alone) ignores
`NANOODLE_CUSTOM_RAILS`, whatever its value, and says so once at startup.

## The terms

- **The quote.** E is the most the graph's models can cost (each step at its
  catalog price for the most tokens or units it may use). The quote asks for at
  most E + 20%, converted to XNO at the rate locked when the quote is made and
  rounded up to a whole 10^-8 XNO, plus a tag: the last digits of the amount,
  which identify the payment (Nano has no memo) and always come back. The quote
  states both numbers, the rate, the priced steps, what a failure costs, and the
  run deadline: a paid quote not started by then does not run, and everything
  sent comes back. `price_noodle` gives the same figures before any quote. The
  quote's `x402.amountUsd` is what the amount is worth at the locked rate (a
  little more than the cap, `price.maxUsd`, because of the tag).
- **The amount is the payment's identity.** One rule, which the quote states:
  send exactly the amount, in one transfer. Less than 10^-8 XNO over it still
  pays it, and that extra is kept; any other amount, or a second transfer, is
  not this payment and is not returned automatically (the operator can return
  it by hand), and an amount off by even 10^-8 XNO may pay another caller's
  quote instead. This is how every Nano quote has always been matched; it is
  stated for custom quotes.
- **A success** is charged the model cost the run actually used (the meter's
  figure, step by step) plus a 20% service fee, never more than the quote's
  most. The rest of what was sent comes back as change right after the run.
  When the graph names an author (`x402.author`), the fee collected goes to
  them, in raw as charged.
- **A success that lost a paid file** (one of several pictures could not be
  collected from the provider) is charged the model cost only: no fee and no
  author payout. The caller gets everything that did arrive, and the receipt
  says why. `settleReceipt.feeWaived` and `receipt.feeWaived` are
  `"paid_file_lost"`. Saved tools paid in Nano follow the same rule, and one whose
  step is skipped when it fails also waives the fee when the provider billed that
  step (`"paid_step_failed"`).
- **A failure after billable steps ran** (`failed_partial`) is charged only the
  model cost of those steps, with no fee and no author payout. The caller gets
  what the finished steps produced, which step failed, and, in NEAR's words,
  what each step costs and why (reported by the provider, billed though it failed,
  charged at our own estimate or at the invoice we paid because no price was
  reported, refused by the provider, never sent, and so on), with our estimate's error said when the steps outran it; the receipt
  lists the steps too (`receipt.nodes`). After a restart the steps are named by
  their ids: step names are the caller's text and are never written to disk.
  The rest comes back as change. A **saved tool** paid in Nano follows the same
  rule from 0.11 on: its quote keeps `failTerms: "model-cost"` and says that the
  model cost is charged also when no finished output comes back; its private
  steps' outputs are never shown. It has no priced lines, so a step with no
  reported price, in a failed or a finished run, costs its paid invoice, or nothing. A quote without `failTerms`
  (issued before) is still refunded in full.
- **A stop at the quote's limit.** In wallet mode the operator's wallet pays the
  model provider in XNO, from a budget priced at the quote's locked rate. If XNO
  falls far enough before a step is paid for, that step's invoice can fit the
  quote in dollars and still not fit the XNO set aside for it: the run stops
  before it, as at the limit, and the reply says the price of XNO fell after the
  quote (not that our estimate was too low). Its record is marked `rateMoved`.
- **Everything comes back** when nothing billable ran, when the quoted graph no
  longer binds or prices the same (a catalog price rose: exact-1 has no
  headroom), or when a paid quote is not claimed by its run deadline (15 minutes
  after the quote expires). The reply says "everything you sent": the tag comes
  back too, so it is more than the cap (NEAR's replies call the cap the deposit).
- **Every figure on a receipt is raw that moved**: what was sent, what was
  charged (cost and fee), and what came back add up exactly.

## Quotes are admitted as NEAR's are

Every custom quote is kept in `gate-state.json` until it is paid or a day after
it expired unpaid (a late payment is still recognized and returned), and every
write rewrites that file. So, as on the NEAR rail (`src/near/quote-capacity.mjs`):
at most 1,000 custom quotes are open (unpaid, not expired) and 4,000 held (unpaid,
open or expired) at once; once a quarter of either is in use, each client (its
address; an IPv6 /64, and a /48 for four) may hold its share of unpaid custom
quotes, at most 20, fewer as the server fills; and once 8 quote requests are in
progress, a client may have 4 of them. A refused quote request says so and
charges nothing. Saved tools' quotes are not counted or limited.

## In wallet mode, the provider's refunds are the operator's

A server without a NanoGPT key (wallet mode) pays each model request's invoice
from its Nano wallet, which is also the address callers pay. NanoGPT sends an
invoice's unused amount back to the wallet that paid it. Those sends are never a
caller's payment: the wallet reports every address it pays an invoice to (the
provider may give each invoice its own), the gate keeps each for a day after it
was last paid, at most 4,096, and a send from one of them never pays a quote,
never names a quote's payer, and is never sent back as a late payment, whatever
amount it lands on. The log names each such send. "Last paid" is to within an
hour: the wallet reports an address again when it pays it an hour or more after
it last reported it, so a provider paid at one address all day is never
forgotten (before, each address was reported once per process, and a server
that ran more than a day stopped recognizing it). Every address still within
its day is written to `gate-state.json` with the time it was last paid
(`providerSources`, the addresses, oldest first; `providerSourcesAt`, the times
in the same order) as soon as that time changes, so a refund that lands after a
restart is known for the rest of that day and no longer: a restart does not
start the day again. A file
written by the previous release (addresses only, the newest 512) is still read;
its addresses count their day from the restart. That release reads a newer
file's newest 512 addresses and ignores the times.

This holds only while `NANOODLE_CUSTOM_RAILS=nano` is set, and then for every
quote on the rail, a saved tool's too (the one difference saved tools see with
the setting on). With the setting off, the file's addresses are not read, and
the next write leaves them out: a provider's send is matched as it was before
the setting existed. A server with a NanoGPT key pays no invoices, so it keeps
none.

This relies on the provider refunding from the address it was paid to. A refund
from an account the wallet never paid is not recognized, and could pay a quote
whose amount it happens to match. If you know the accounts your provider
refunds from, name them in `NANOODLE_PROVIDER_REFUND_SOURCES` (Nano addresses,
separated by commas, at most 64; read with `NANOODLE_CUSTOM_RAILS=nano` and
`--charge-usd` only): a send from one never pays a custom quote either, for as
long as it is configured. They are configuration, never written to
`gate-state.json`. Whether NanoGPT ever refunds from another account has not
been probed against the live service; until it is, this list is the operator's
safeguard.

## What is kept

A custom quote in `gate-state.json` carries an additive `sale` record: its
terms, the cap and estimate in USD, the cap and least charge in raw, the priced
lines, the hashes that bind the paid run, the author, the run deadline
(`runBy`) and, once it ends, its `outcome` (`succeeded`, `failed_partial`,
`run_failed`, `interrupted`, `abandoned`, `refund_unsupported`). Money figures,
hashes and step ids only: no prompt, input or output. A run's text output is
never written to disk, as for saved tools, so after a restart a replay gives the
receipt and says the text was not retained. A quote keeps the statuses every
release reads (`pending`, `paid`, `consumed`, `expired`, `refunded`); a
`failed_partial` run is `settled` with `settleReceipt.kind: "failed_partial"`
and its change in the journal, never a refund.

Restores:

- A run a restart cut off is never run again: everything paid comes back.
- A `run_noodle` quote without its `sale` record (an older release rewrote the
  file) is never run: everything paid comes back.
- With the setting off, a paid custom quote is not run and is refunded in full
  at its run deadline. A call with its own `_payment_id` and arguments is told
  so (or, for one that already ended, gets its stored outcome and receipt); an
  unpaid one is told not to pay. Any other `run_noodle` call is refused as
  before.

## Turning it off, and rolling back

To stop selling custom workflows for Nano, unset `NANOODLE_CUSTOM_RAILS` and
restart: new quotes stop; a quote already paid is refunded in full at its run
deadline, never run. With `--env-file`, the file wins over the environment and
its **last** `NANOODLE_CUSTOM_RAILS` entry is the one read, an empty one
included: appending `NANOODLE_CUSTOM_RAILS=` turns it off, even after a
`NANOODLE_CUSTOM_RAILS=nano` line and when the environment sets it. The startup
lines say what `run_noodle` is sold for. Before running a release without this setting over the
same `--out` directory, run

```bash
node scripts/rollback-check.mjs --nano --out <out>
```

until it exits 0. It refuses (exit 1) while any `run_noodle` quote is pending,
paid and not yet run or refunded, running, or owed a send; such a release would
neither run nor refund a paid one. Exit 2 means `gate-state.json` is missing or
unreadable (`--allow-missing` for a server that never ran the Nano rail).
`--state <file>` names the file directly; given both, the last of `--out` and
`--state` wins.

## Monitoring

`scripts/operational-check.mjs` counts a `failed_partial` Nano run as a failed
paid run, and, once any custom quote was sold for Nano, adds two advisory
checks like NEAR's exact-1 ones: `nano-exact-estimator` (code
`nano-exact-estimate-exceeded`: a run in the last 30 minutes metered more than
its estimate, or stopped at its quote's limit, an estimator bug) and
`nano-exact-failed-partial` (code `nano-failed-partial-payer-ratio`: a paying
wallet whose runs mostly fail after paid steps, which may be dodging the fee).
A stop because the price of XNO fell after the quote (`rateMoved`) is not the
estimator's: `nano-exact-estimator` reports it as `rateStops` and does not fail
on it.

## On a server with both rails

`run_noodle`, `price_noodle` and `noodle_guide` stay NEAR's by default: a call
with no `_pay_with` goes where it always went. `"_pay_with": "nano"` quotes it in
Nano, and a `pay_` payment id resumes a Nano quote; an `nq_` id stays NEAR's.
An `nq_` id sent with `"_pay_with": "nano"` is refused before either gate sees
it, and the refusal names the NEAR quote: keep its id and arguments, drop
`_pay_with`, and retry; if it was paid and is not started by its run deadline,
its whole deposit is refunded on NEAR automatically. Nothing is consumed.
