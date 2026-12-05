# RUNBOOK A6 — measurement plan, executable detail

A6 is the hard gate in front of registration: no service gets an
on-chain price until its estimate is replaced by a measured cost.
This plan makes A6 a procedure, not a judgement call.

## What gets measured

For each of the services in `nanoodle_snet/registry.py`:

1. **Priced cost** — `price_noodle` on the service's share link with the
   sample inputs in `daemon/measure_costs.py` (SAMPLE_INPUTS). This is
   the itemised catalogue price of one run, no execution, no spend on
   generation.
2. **Billed cost** — one real `run_noodle` execution per service
   through the operator-funded MCP endpoint, recording the actual
   billed amount from the run receipt. Sample inputs are deliberately
   tiny (a 1x1 PNG, three-line texts, a 2-second clip) so the measured
   run is the cheapest honest run; media services whose cost scales
   with input size get a second run at the stated band ceiling
   (a 1024px image, a 60-second clip) and the price is set from the
   ceiling run.
3. **The decider/vision variance check** — text services run 3x; if
   billed cost varies by >25% between runs (long-output variance), the
   price is set from the max, not the mean.

## How the new price is computed

```
measured_cost_usd  = max(priced, billed)            # never price below either
price_usd          = measured_cost_usd * 1.20       # house rule
price_fet          = ceil_to_0.05(price_usd / FET_USD_at_measurement_day)
price_in_cogs      = price_fet * 100_000_000
```

The FET/USD rate is re-read on measurement day from two public sources
and the lower is used (conservative for the caller, stated in the PR).
The computation is `daemon/measure_costs.py --reprice <results.json>`;
its math is unit-tested offline (tests/test_measure.py).

## Procedure

1. Operator endpoint funded; `NANOODLE_SNET_ENABLED=1` in the
   *measurement shell only* (nothing serves publicly).
2. `python3 daemon/measure_costs.py --price-only` → priced table.
3. `python3 daemon/measure_costs.py --execute` → billed runs (this is
   the only step that spends; expected total < $2 at current estimates,
   hard-abort if the running total passes $5).
4. `--reprice` writes `pricing.measured.json` + a diff against
   `pricing.py`. A human reviews the diff; `pricing.py` is updated by
   hand from it (never auto-written), `generate_configs.py` re-run,
   tests re-run, and the change lands as its own PR titled
   "SNET: measured prices (A6)".
5. Only after that PR merges does RUNBOOK A7 (registration) become
   available. The registration commands read prices from the generated
   metadata, so a stale estimate cannot reach the chain without passing
   through this gate twice (script + review).

## Failure modes named in advance

- `price_noodle` returns unpriced nodes → the service stays unpriced
  and unregistered; the gap is reported, not estimated around.
- Billed ≫ priced (>2x) → stop; the call inventory in pricing.py is
  wrong for that graph, fix the inventory before repricing.
- FET rate moved >20% since the estimate table → reprice all services,
  not just the measured one.
