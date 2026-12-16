# Hosted execution deadlines

HTTP tool calls, paid Nano and NEAR/USDC runs, and Agent Market workflow runners
have a 30-minute execution limit by default. Saved graphs, custom graphs,
humanizer retries and built-in tools share one deadline. A nested tool does not
start another clock. Graph fields and MCP arguments cannot raise this limit.
The same scope covers engine execution and downloading its finished outputs.

Operators can set `NANOODLE_RUN_TIMEOUT_MS` to a positive integer, up to
86400000 (24 hours), then restart the service. Invalid values prevent hosted
startup. Pick a limit that includes the whole graph: a 3D model can take
25 minutes and sequential model steps add time. Ordinary stdio use keeps its
existing behavior; this setting does not impose a deadline on local tools.

The shared helper passes an abort signal into the existing engine and runtime
transport. This stops video polling even though the library's video timeout
defaults to infinity. Stalled headers and response bodies are bounded, including
media downloads after the model finishes. Late callbacks cannot start another
HTTP request after a scope closes. The wrapper preserves streaming responses,
cost headers and final response URLs used for provider media resolution.

Cancellation waits for the engine's nodes and any already queued payment
publication/reconciliation to settle. It does not race the entire workflow and
release its financial reservation while background nodes keep spending. A
transaction already being published may need additional time to reconcile;
never replace it merely because a model deadline expired. A provider may finish
an already accepted job after local cancellation. Its costs remain the
operator's, subject to the run's prepayment budget.

A failed run's finished outputs can be written afterwards. When the engine ran
and the call then failed (the engine threw, this deadline struck, or writing
the outputs failed after the engine returned), the registry's error carries the
engine's run record and a `salvage` function. Salvage reads with the run's own
transport: the same caller-media rule and priced-request guard, and only
reads, so it never sends a provider request. It takes the deadline of the
scope it is called in. Inside the scope that timed out it writes nothing. A
fresh `withHostedRun` scope, opened outside any other, gives it a deadline of
its own. Outside any scope it has none. Its files are named like any output
and are never removed by the call's failure cleanup; the `--out-ttl` sweep
removes them.

Runs nobody pays for call it too: stdio and a free `--serve` listener give a
failed run's finished outputs back before its error (src/sale/salvage.mjs
`unpaidFailure`). Their salvage reads no address a second time on the caller's
behalf: media at a web address is read only when a finished model step of the
run produced it, never the caller's own media URL or an address written into
the graph, and never an output whose download this call already failed. So a
caller's address that answers with an error or never answers is dialled once,
by the run, and the failure comes back within the run's own limit. A paid
sale's salvage reads every finished output again in its fresh scope. Whoever
calls it, a step whose output salvage cannot keep is logged on one short line
that names the step (a caller's step id escaped and cut short) and the error's
code, never the error's text, which can hold a caller's URL.

Among sales, only exact-1 sales (`NANOODLE_SALE_TERMS=exact-1`, on NEAR and
USDC, and custom graphs sold for Nano with `NANOODLE_CUSTOM_RAILS=nano`) call
salvage, when a paid run fails after billable steps ran
(src/sale/workflow-sale.mjs). A caller's own `run_noodle` graph gets the output
of every finished step. A workflow whose recipe is not the caller's, a
creator-hosted workflow (`run_workflow`) or an operator's saved tool
(`--graphs`), gets only its finished final outputs; its other steps stay
private, and its failure details name only the step that failed and the
provider's HTTP status (a provider's error text can quote the request). An
output counts only when a finished model step's work went into it; a fixed text
or the caller's own input passed through does not. If at least one output comes
back, the caller pays the model cost of the steps that ran, with no service fee
and no creator payout. If none does, the run is refunded in full and the
operator absorbs the model cost, which the record keeps as `absorbed`. The
quote says which before payment. Every other sale (deposit-1 terms, the Nano rail,
the market) still refunds a failed run in full and answers it exactly as
described below, with no partial output.

The existing failure path refunds a direct customer's hosted deposit. Replaying
that failed payment returns the stored outcome without paying another provider
invoice. Market failures follow the existing decline/refund process. No timeout
automatically submits another model run. This deadline does not establish safe
restart recovery for every ambiguous legacy payment; the durable journal and
single-writer audit remain separate requirements.

The private funding snapshot reports the configured limit. The five-minute
no-inference readiness check flags a scope older than that limit plus 15 minutes
for reconciliation. It observes work and sends an alert; it never retries or
executes a workflow. Snapshots from the preceding deployment, without the new
field, retain the old 45-minute stuck threshold during rollout.

Offline failure tests exercise stalled headers/bodies, indefinite video polling,
late callbacks, nested tools and an in-flight payment at cancellation. Actual
server fixtures test full refunds and replay without a second invoice for
Nano, NEAR and USDC. No real inference or funds are used in these tests.
