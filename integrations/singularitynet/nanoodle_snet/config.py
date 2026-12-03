"""Configuration for the SingularityNET wrap.

Everything is read from the environment; the wrap is INERT by default
(NANOODLE_SNET_ENABLED unset or 0) and the server entrypoint refuses to
start while disabled.

Secrets are NAMES here, never values in code or docs:
  SNET_PRIVATE_KEY_FOR_METERING   - daemon metering key (custodied, vault->env)
  SNET_PRIVATE_KEY_FOR_FREE_CALLS - daemon free-call signer key (same)
  SNET_ETH_RPC_HTTP_ENDPOINT / SNET_ETH_RPC_WS_ENDPOINT - RPC endpoints
This module only checks that a secret slot is populated with a non-placeholder
value when self-hosted mode requires it; it never logs, returns, or persists
the value. HaaS mode needs neither key (the hoster runs the daemon).
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field

DEFAULT_MCP_URL = "https://mcp.nanoodle.com/mcp"

_PLACEHOLDERS = {"", "changeme", "todo", "paste_here", "<key>", "xxx"}

SECRET_ENV_NAMES = (
    "SNET_PRIVATE_KEY_FOR_METERING",
    "SNET_PRIVATE_KEY_FOR_FREE_CALLS",
)
RPC_ENV_NAMES = ("SNET_ETH_RPC_HTTP_ENDPOINT", "SNET_ETH_RPC_WS_ENDPOINT")


class ConfigError(RuntimeError):
    """Raised when the wrap is asked to run without safe configuration."""


def _parse_bool(value: str | None, *, default: bool = False) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Config:
    enabled: bool = False
    hosting: str = "self"  # "self" (own snet-daemon+ETCD) or "haas"
    org_id: str = "nanoodle"
    mcp_url: str = DEFAULT_MCP_URL
    # Secret slots: presence only. Values stay in the environment of the
    # daemon process; the wrap itself never uses them (the daemon does).
    metering_key_present: bool = field(default=False, repr=False)
    free_call_key_present: bool = field(default=False, repr=False)
    rpc_http_present: bool = field(default=False, repr=False)
    rpc_ws_present: bool = field(default=False, repr=False)

    @classmethod
    def from_env(cls, env: dict | None = None) -> "Config":
        env = os.environ if env is None else env
        hosting = (env.get("NANOODLE_SNET_HOSTING") or "self").strip().lower()
        if hosting not in {"self", "haas"}:
            raise ConfigError(
                f"NANOODLE_SNET_HOSTING must be 'self' or 'haas', got {hosting!r}"
            )

        def present(name: str) -> bool:
            value = (env.get(name) or "").strip()
            return value.lower() not in _PLACEHOLDERS and len(value) > 0

        cfg = cls(
            enabled=_parse_bool(env.get("NANOODLE_SNET_ENABLED")),
            hosting=hosting,
            org_id=(env.get("NANOODLE_SNET_ORG_ID") or "nanoodle").strip(),
            mcp_url=(env.get("NANOODLE_MCP_URL") or DEFAULT_MCP_URL).strip(),
            metering_key_present=present("SNET_PRIVATE_KEY_FOR_METERING"),
            free_call_key_present=present("SNET_PRIVATE_KEY_FOR_FREE_CALLS"),
            rpc_http_present=present("SNET_ETH_RPC_HTTP_ENDPOINT"),
            rpc_ws_present=present("SNET_ETH_RPC_WS_ENDPOINT"),
        )
        return cfg

    def require_runnable(self) -> None:
        """Fail closed: every activation prerequisite, checked by name."""
        if not self.enabled:
            raise ConfigError(
                "NANOODLE_SNET_ENABLED is not set — the SingularityNET wrap "
                "is inert by design until activation."
            )
        if self.hosting == "self":
            missing = []
            if not self.metering_key_present:
                missing.append("SNET_PRIVATE_KEY_FOR_METERING")
            if not self.free_call_key_present:
                missing.append("SNET_PRIVATE_KEY_FOR_FREE_CALLS")
            if not self.rpc_http_present:
                missing.append("SNET_ETH_RPC_HTTP_ENDPOINT")
            if not self.rpc_ws_present:
                missing.append("SNET_ETH_RPC_WS_ENDPOINT")
            if missing:
                raise ConfigError(
                    "self-hosted mode is missing required env: "
                    + ", ".join(missing)
                )
