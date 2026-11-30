import json
import re
from pathlib import Path

from nanoodle_snet.pricing import BY_ID
from nanoodle_snet.registry import SERVICES

ROOT = Path(__file__).resolve().parent.parent
HEXKEY = re.compile(r"\b[0-9a-fA-F]{64}\b")


def test_generated_configs_valid_and_priced():
    for svc in SERVICES:
        d = ROOT / "daemon" / "generated" / svc.service_id
        daemon_cfg = json.loads((d / "snetd.config.json").read_text())
        meta = json.loads((d / "service_metadata.json").read_text())
        assert daemon_cfg["service_id"] == svc.service_id
        assert meta["pricing"]["price_in_cogs"] == BY_ID[svc.service_id].price_cogs()
        haas = json.loads((ROOT / "daemon" / "haas" / f"{svc.service_id}.json").read_text())
        assert haas["price_in_cogs"] == BY_ID[svc.service_id].price_cogs()


def test_no_secret_values_anywhere_in_the_wrap():
    for path in ROOT.rglob("*"):
        if path.is_file() and "__pycache__" not in str(path) and path.suffix in {
            ".py", ".json", ".md", ".proto", ".yml", ".example", ".txt",
        }:
            text = path.read_text(errors="ignore")
            assert not HEXKEY.search(text), f"64-hex (key-shaped) value in {path}"
            assert "PRIVATE_KEY_FOR" not in text or "__ENV:" in text or "SNET_PRIVATE_KEY_FOR" in text


def test_render_fails_closed_and_round_trips():
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "render_daemon_configs", ROOT / "daemon" / "render_daemon_configs.py"
    )
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    template = (ROOT / "daemon" / "generated" / "nanoodle-metta-forge" / "snetd.config.json").read_text()
    env = {
        "NANOODLE_SNET_ORG_ID": "nanoodle",
        "SNET_DAEMON_DOMAIN": "snet.example.invalid",
        "SNET_ETH_RPC_HTTP_ENDPOINT": "https://rpc.example.invalid",
        "SNET_ETH_RPC_WS_ENDPOINT": "wss://rpc.example.invalid",
        "SNET_PRIVATE_KEY_FOR_METERING": "dummy-value-for-render-test",
        "SNET_PRIVATE_KEY_FOR_FREE_CALLS": "dummy-value-for-render-test",
    }
    rendered = mod.render(template, env)
    json.loads(rendered)
    assert "__ENV:" not in rendered
    try:
        mod.render(template, {})
        raise AssertionError("render must fail closed on missing env")
    except SystemExit:
        pass
