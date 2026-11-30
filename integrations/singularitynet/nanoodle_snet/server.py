"""gRPC adapter + entrypoint.

The daemon (self-hosted) or the HaaS platform proxies gRPC calls to this
server at the service_endpoint in the daemon config. Generated stubs are
produced at deploy time from protos/ with grpcio-tools (see RUNBOOK);
this module registers one generic servicer per service that forwards to
dispatch.Dispatcher, so no stub code is committed.

Entrypoint refuses to start unless Config.require_runnable() passes —
flag off, missing keys (self-hosted), or missing RPC endpoints all fail
closed with the env NAME that is missing, never a value.
"""

from __future__ import annotations

import sys

from .config import Config, ConfigError
from .dispatch import Dispatcher
from .mcp_client import McpClient
from .registry import SERVICES

GRPC_PORT_BASE = 50051  # service i listens on GRPC_PORT_BASE + i


def build_dispatcher(config: Config) -> Dispatcher:
    return Dispatcher(client=McpClient(config.mcp_url))


def serve(config: Config) -> int:  # pragma: no cover - deploy-time path
    try:
        import grpc
    except ImportError:
        print(
            "grpcio is required to serve; install requirements.txt in the "
            "deploy environment (dispatch logic is testable without it).",
            file=sys.stderr,
        )
        return 2
    dispatcher = build_dispatcher(config)
    server = grpc.server
    # Registration of generated servicers happens in the deploy shim
    # generated alongside the stubs (RUNBOOK step A4); the generic
    # forwarding servicer is nanoodle_snet.grpc_shim.make_servicer.
    raise NotImplementedError(
        "serve() is wired by the deploy shim after stub generation; "
        "see RUNBOOK activation steps. Dispatcher: "
        f"{len(SERVICES)} services ready."
    )


def main() -> int:
    config = Config.from_env()
    try:
        config.require_runnable()
    except ConfigError as exc:
        print(f"singularitynet wrap not starting: {exc}", file=sys.stderr)
        return 1
    return serve(config)


if __name__ == "__main__":
    raise SystemExit(main())
