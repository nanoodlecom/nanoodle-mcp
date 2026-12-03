import pytest

from nanoodle_snet.config import Config, ConfigError

FULL = {
    "NANOODLE_SNET_ENABLED": "1",
    "SNET_PRIVATE_KEY_FOR_METERING": "k1-not-a-real-key-but-present",
    "SNET_PRIVATE_KEY_FOR_FREE_CALLS": "k2-not-a-real-key-but-present",
    "SNET_ETH_RPC_HTTP_ENDPOINT": "https://rpc.example.invalid/http",
    "SNET_ETH_RPC_WS_ENDPOINT": "wss://rpc.example.invalid/ws",
}


def test_inert_by_default():
    cfg = Config.from_env({})
    assert cfg.enabled is False
    with pytest.raises(ConfigError, match="NANOODLE_SNET_ENABLED"):
        cfg.require_runnable()


def test_self_hosted_requires_all_four_slots():
    env = dict(FULL)
    del env["SNET_PRIVATE_KEY_FOR_FREE_CALLS"]
    cfg = Config.from_env(env)
    with pytest.raises(ConfigError, match="SNET_PRIVATE_KEY_FOR_FREE_CALLS"):
        cfg.require_runnable()


def test_haas_needs_no_keys():
    cfg = Config.from_env({"NANOODLE_SNET_ENABLED": "1", "NANOODLE_SNET_HOSTING": "haas"})
    cfg.require_runnable()  # must not raise


def test_placeholder_values_do_not_count():
    env = dict(FULL, SNET_PRIVATE_KEY_FOR_METERING="changeme")
    cfg = Config.from_env(env)
    with pytest.raises(ConfigError, match="SNET_PRIVATE_KEY_FOR_METERING"):
        cfg.require_runnable()


def test_secret_values_never_in_repr():
    cfg = Config.from_env(FULL)
    assert "k1-not-a-real-key" not in repr(cfg)
