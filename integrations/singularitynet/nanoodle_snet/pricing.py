"""Per-service pricing for the SingularityNET wrap.

House rule (Mikkel, 2026-11-02): price = model cost + 20%. This module is
the single source for the numbers that land in the .proto comments, the
snet-daemon / service-metadata configs, and the market-fit ledger.

COST MODEL — ESTIMATES, labelled as such everywhere they surface. The
offline nanoodle-py estimator prices none of these graphs' nodes (chat-node
pricing is not in the offline catalog: `Workflow.estimate()` returns
priced=0 for all ten), so costs are built from per-call unit assumptions
anchored to two live-measured chains in the flow-hunt ledger:
  * Focus Check, 16 nodes incl. 2 image generations + ~6 chat/vision calls
    + 1 decide, billed $0.0469 end-to-end.
  * ADetailer Finisher, 2 edits + vision + upscaler + decide, billed
    $0.1416 end-to-end.
and to the NEAR market-fit lane's per-call bands (5 chat calls ~ $0.04-0.07;
3 edits + review ~ $0.12-0.18). Unit assumptions:
  llm text call $0.010 - vision read $0.008 - multimodal llm $0.015 -
  image edit $0.040 - image generation $0.040 - decide $0.005 -
  music generation $0.050 (least certain unit; no local live anchor).
At activation, replace estimates with one measured run per service and
re-run generate_configs.py; prices move only through this file.

FET conversion: reference rate FET_USD_REFERENCE = $0.122 per FET
(2026-11-30, Coinbase/Kraken/Gate cluster $0.117-0.1245). Prices are set in
FET and rounded UP to the nearest 0.05 FET so channel claims stay clean;
the USD value therefore carries >= cost+20% by construction. 1 FET =
100,000,000 cogs (the daemon's price_in_cogs unit).
"""

from __future__ import annotations

import math
from dataclasses import dataclass

FET_USD_REFERENCE = 0.122  # USD per FET, 2026-11-30 reference (see docstring)
FET_USD_REFERENCE_DATE = "2026-11-30"
MARKUP = 1.20  # cost + 20%
COGS_PER_FET = 100_000_000
FET_ROUND_STEP = 0.05

UNIT_USD = {
    "llm": 0.010,
    "vision": 0.008,
    "multimodal_llm": 0.015,
    "edit": 0.040,
    "image": 0.040,
    "decide": 0.005,
    "music": 0.050,
}


@dataclass(frozen=True)
class ServicePrice:
    service_id: str
    # (unit kind, count) pairs, in call order, mirroring the graph's nodes.
    calls: tuple[tuple[str, int], ...]

    def est_cost_usd(self) -> float:
        return round(sum(UNIT_USD[k] * n for k, n in self.calls), 4)

    def price_usd(self) -> float:
        return round(self.est_cost_usd() * MARKUP, 4)

    def price_fet(self) -> float:
        raw = self.price_usd() / FET_USD_REFERENCE
        return round(math.ceil(raw / FET_ROUND_STEP) * FET_ROUND_STEP, 2)

    def price_cogs(self) -> int:
        return int(round(self.price_fet() * COGS_PER_FET))


# Call inventories mirror the ten graphs in
# ~/workspace/market-fit-flows/singularitynet/graphs/ node for node
# (billable nodes only; joins/text/uploads/vframes are free/local).
PRICES: tuple[ServicePrice, ...] = (
    # 01: 2 vision reads, 2 brief llms, 2 edits, 1 decide
    ServicePrice("nanoodle-revive-photo",
                 (("vision", 2), ("llm", 2), ("edit", 2), ("decide", 1))),
    # 02: 1 transfer edit, 2 inventory visions, 1 guard llm, 1 repair edit
    ServicePrice("nanoodle-style-transfer",
                 (("edit", 2), ("vision", 2), ("llm", 1))),
    # 03: 2 multimodal watchers, 1 reconciler llm
    ServicePrice("nanoodle-action-brief",
                 (("multimodal_llm", 2), ("llm", 1))),
    # 04: 2 vision (enumerate + recount), 2 llm (paint plan + fix), 2 edits
    ServicePrice("nanoodle-scene-inventory",
                 (("vision", 2), ("llm", 2), ("edit", 2))),
    # 05: decompose + critic + card llms, 1 decide
    ServicePrice("nanoodle-longevity-triage",
                 (("llm", 3), ("decide", 1))),
    # 06: bull + bear + synthesis llms, 1 decide
    ServicePrice("nanoodle-token-risk",
                 (("llm", 3), ("decide", 1))),
    # 07: extract + convert + audit llms
    ServicePrice("nanoodle-metta-forge", (("llm", 3),)),
    # 08: theme llm, music, cover image, sync multimodal llm, +2 llm glue
    ServicePrice("nanoodle-soundtrack-sync",
                 (("llm", 3), ("music", 1), ("image", 1), ("multimodal_llm", 1))),
    # 09: extract + 3 scorers + aggregator llms
    ServicePrice("nanoodle-aspect-sentiment", (("llm", 5),)),
    # 10: decompose + check + compose llms
    ServicePrice("nanoodle-service-composer", (("llm", 3),)),
)

BY_ID = {p.service_id: p for p in PRICES}
