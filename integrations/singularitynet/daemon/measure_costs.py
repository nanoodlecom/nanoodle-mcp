"""RUNBOOK A6 measurement driver. See A6-MEASUREMENT-PLAN.md.

Modes:
  --price-only   price_noodle per service (no execution)
  --execute      one billed run_noodle per service (SPENDS; operator only)
  --reprice F    compute new prices from a results JSON (pure, offline)

Nothing runs without NANOODLE_SNET_ENABLED=1 in the environment, and
--execute additionally requires --i-understand-this-spends. The reprice
math is importable and unit-tested; it never writes pricing.py itself.
"""

from __future__ import annotations

import json
import math
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from nanoodle_snet.pricing import COGS_PER_FET, FET_ROUND_STEP, MARKUP
from nanoodle_snet.registry import SERVICES

# Tiny honest inputs: the cheapest run that exercises every node.
PNG_1PX = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII="
)
SAMPLE_INPUTS = {
    "nanoodle-revive-photo": {"src": PNG_1PX, "hint": "one scratch"},
    "nanoodle-style-transfer": {"content": PNG_1PX, "style": PNG_1PX},
    "nanoodle-action-brief": {"clip": PNG_1PX, "ask": "what happens?"},
    "nanoodle-scene-inventory": {"src": PNG_1PX},
    "nanoodle-longevity-triage": {"doc": "Vitamin D cures fatigue. A mouse study found more wheel running."},
    "nanoodle-token-risk": {"dossier": "Token X: 40% team unlock in March, $2M treasury, 3 audits."},
    "nanoodle-metta-forge": {"doc": "The enzyme binds the substrate and releases the product."},
    "nanoodle-soundtrack-sync": {"brief": "A lighthouse keeper watches a storm roll in at dusk."},
    "nanoodle-aspect-sentiment": {"reviews": "Great battery. Terrible screen. Great battery again."},
    "nanoodle-service-composer": {"req": "Turn a photo into a captioned social post."},
}

SPEND_ABORT_USD = 5.0


def reprice(measured_cost_usd: float, fet_usd: float) -> dict:
    """The A6 formula (A6-MEASUREMENT-PLAN.md). Pure function."""
    price_usd = measured_cost_usd * MARKUP
    raw_fet = price_usd / fet_usd
    price_fet = round(math.ceil(raw_fet / FET_ROUND_STEP) * FET_ROUND_STEP, 2)
    return {
        "measured_cost_usd": round(measured_cost_usd, 4),
        "price_usd": round(price_usd, 4),
        "fet_usd_rate": fet_usd,
        "price_fet": price_fet,
        "price_cogs": int(round(price_fet * COGS_PER_FET)),
    }


def main() -> int:
    args = set(sys.argv[1:])
    if os.environ.get("NANOODLE_SNET_ENABLED") != "1":
        print("refusing: NANOODLE_SNET_ENABLED != 1 (measurement shell only)", file=sys.stderr)
        return 1
    if "--reprice" in args:
        path = sys.argv[sys.argv.index("--reprice") + 1]
        data = json.loads(Path(path).read_text())
        out = {sid: reprice(v["measured"], v["fet_usd"]) for sid, v in data.items()}
        print(json.dumps(out, indent=1))
        return 0
    # Network modes use the MCP client; imported here so --reprice and
    # the tests never touch it.
    from nanoodle_snet.config import Config
    from nanoodle_snet.mcp_client import McpClient

    cfg = Config.from_env()
    client = McpClient(cfg.mcp_url)
    execute = "--execute" in args
    if execute and "--i-understand-this-spends" not in args:
        print("refusing: --execute spends money; add --i-understand-this-spends", file=sys.stderr)
        return 1
    tool = "run_noodle" if execute else "price_noodle"
    spent = 0.0
    for svc in SERVICES:
        res = client.call_tool(tool, {"url": svc.share_link, "inputs": SAMPLE_INPUTS[svc.service_id]})
        print(svc.service_id, tool, "error" if getattr(res, "is_error", False) else "ok")
        if spent > SPEND_ABORT_USD:
            print("ABORT: spend ceiling passed", file=sys.stderr)
            return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
