"""Deploy-time renderer: substitute __ENV:NAME__ tokens in the generated
daemon configs from the environment. Fails closed if any token is
unresolved or any value is a known placeholder. Writes rendered configs
to daemon/rendered/ (gitignored — rendered files contain secrets)."""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

TOKEN = re.compile(r"__ENV:([A-Z0-9_]+)__")
PLACEHOLDERS = {"", "changeme", "todo", "paste_here", "xxx"}


def render(text: str, env: dict) -> str:
    def sub(m: re.Match) -> str:
        name = m.group(1)
        value = env.get(name, "")
        if value.strip().lower() in PLACEHOLDERS:
            raise SystemExit(f"render failed: env {name} is unset or a placeholder")
        return value

    out = TOKEN.sub(sub, text)
    if "__ENV:" in out:
        raise SystemExit("render failed: unresolved __ENV token remains")
    return out


def main() -> int:
    root = Path(__file__).resolve().parent
    gen, out_root = root / "generated", root / "rendered"
    for cfg in sorted(gen.glob("*/snetd.config.json")):
        rendered = render(cfg.read_text(), dict(os.environ))
        json.loads(rendered)  # must stay valid JSON after substitution
        dest = out_root / cfg.parent.name / "snetd.config.json"
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(rendered)
        print(f"rendered {dest.relative_to(root)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
