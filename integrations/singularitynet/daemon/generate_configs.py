"""Generate the per-service daemon + metadata + HaaS configs from the
registry and pricing tables. Run after any pricing/registry change:

    python3 daemon/generate_configs.py

Generated files are committed (daemon/generated/, daemon/haas/) so a
reviewer sees exactly what activation will deploy. Secrets are NEVER
generated: secret slots are "__ENV:<NAME>__" tokens that
render_daemon_configs.py substitutes from the environment at deploy
time, failing closed if any token is unresolved.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from nanoodle_snet.pricing import BY_ID as PRICE_BY_ID
from nanoodle_snet.registry import SERVICES

ROOT = Path(__file__).resolve().parent
DAEMON_PORT_BASE = 7002
GRPC_PORT_BASE = 50051
ORG_TOKEN = "__ENV:NANOODLE_SNET_ORG_ID__"
DOMAIN_TOKEN = "__ENV:SNET_DAEMON_DOMAIN__"


def daemon_config(idx: int, svc) -> dict:
    return {
        "_comment": (
            "snet-daemon v6.2.0 config for "
            f"{svc.service_id}. Env tokens are substituted at "
            "deploy by render_daemon_configs.py from the environment; "
            "secret values never live in this repo."
        ),
        "blockchain_enabled": True,
        "blockchain_network_selected": "main",
        "daemon_endpoint": f"0.0.0.0:{DAEMON_PORT_BASE + idx}",
        "daemon_group_name": "default_group",
        "ipfs_endpoint": "https://ipfs.singularitynet.io:443",
        "organization_id": ORG_TOKEN,
        "service_id": svc.service_id,
        "service_endpoint": f"http://127.0.0.1:{GRPC_PORT_BASE + idx}",
        "ethereum_json_rpc_http_endpoint": "__ENV:SNET_ETH_RPC_HTTP_ENDPOINT__",
        "ethereum_json_rpc_ws_endpoint": "__ENV:SNET_ETH_RPC_WS_ENDPOINT__",
        "payment_channel_storage_type": "etcd",
        "payment_channel_storage_client": {
            "connection_timeout": "5s",
            "request_timeout": "3s",
            "endpoints": ["https://127.0.0.1:2379"],
        },
        "payment_channel_cert_path": "/etc/snet/etcd-certs/client.pem",
        "payment_channel_ca_path": "/etc/snet/etcd-certs/ca.pem",
        "payment_channel_key_path": "/etc/snet/etcd-certs/client-key.pem",
        "ssl_cert": f"/etc/letsencrypt/live/{DOMAIN_TOKEN}/fullchain.pem",
        "ssl_key": f"/etc/letsencrypt/live/{DOMAIN_TOKEN}/privkey.pem",
        "metering_enabled": True,
        "metering_endpoint": "https://marketplace-mt-v2.singularitynet.io",
        "private_key_for_metering": "__ENV:SNET_PRIVATE_KEY_FOR_METERING__",
        "private_key_for_free_calls": "__ENV:SNET_PRIVATE_KEY_FOR_FREE_CALLS__",
        "log": {"level": "info", "output": {"type": "stdout"}},
    }


def service_metadata(idx: int, svc) -> dict:
    price = PRICE_BY_ID[svc.service_id]
    meta = {
        "version": 1,
        "display_name": svc.display_name,
        "encoding": "grpc",
        "service_type": "service",
        "service_description": {
            "url": "https://nanoodle.com",
            "description": (
                f"{svc.display_name} — a Nanoodle workflow offered as a "
                "SingularityNET service. Typed contract: see the service "
                "proto. Pricing: model cost + 20%."
            ),
            "short_description": svc.display_name,
        },
        # Computed at publish time from the proto + this metadata
        # (snet service metadata-init / publish flow) — activation step.
        "model_ipfs_hash": "__ACTIVATION:computed-at-publish__",
        "mpe_address": "__ACTIVATION:from-registry-at-publish__",
        "pricing": {
            "price_model": "fixed_price",
            "price_in_cogs": price.price_cogs(),
            "default_freecall": bool(svc.free_rpc),
            "default_freecall_signer_address": "__ACTIVATION:free-call-key-address__",
        },
        "groups": [
            {
                "group_name": "default_group",
                "free_calls": 3 if svc.free_rpc else 0,
                "pricing": [
                    {
                        "price_model": "fixed_price",
                        "price_in_cogs": price.price_cogs(),
                        "default_freecall": bool(svc.free_rpc),
                        "default_freecall_signer_address": "__ACTIVATION:free-call-key-address__",
                    }
                ],
                "endpoints": [f"https://{DOMAIN_TOKEN}:{DAEMON_PORT_BASE + idx}"],
                "group_id": "__ACTIVATION:assigned-at-registration__",
            }
        ],
        "assets": {"hero_image": "__ACTIVATION:ipfs-upload__"},
    }
    return meta


def haas_fields(idx: int, svc) -> dict:
    price = PRICE_BY_ID[svc.service_id]
    return {
        "_comment": (
            "HaaS (hosted daemon) variant for "
            f"{svc.service_id}: the hoster runs snet-daemon + ETCD + the "
            "two custodied keys; we supply only the gRPC service endpoint "
            "and these registration fields. No daemon config, no ETCD, "
            "no keys on our side in this variant."
        ),
        "organization_id": ORG_TOKEN,
        "service_id": svc.service_id,
        "display_name": svc.display_name,
        "proto_file": f"protos/{svc.proto_file}",
        "service_endpoint": f"https://{DOMAIN_TOKEN}:{GRPC_PORT_BASE + idx}",
        "price_in_cogs": price.price_cogs(),
        "free_calls": 3 if svc.free_rpc else 0,
        "pay_adapter_mode": "observe-only (receipts from hoster metering; see PAYMENTS.md S-SNET-5)",
    }


def main() -> None:
    gen = ROOT / "generated"
    haas = ROOT / "haas"
    for idx, svc in enumerate(SERVICES):
        d = gen / svc.service_id
        d.mkdir(parents=True, exist_ok=True)
        (d / "snetd.config.json").write_text(
            json.dumps(daemon_config(idx, svc), indent=2) + "\n"
        )
        (d / "service_metadata.json").write_text(
            json.dumps(service_metadata(idx, svc), indent=2) + "\n"
        )
        haas.mkdir(exist_ok=True)
        (haas / f"{svc.service_id}.json").write_text(
            json.dumps(haas_fields(idx, svc), indent=2) + "\n"
        )
    print(f"generated configs for {len(SERVICES)} services")


if __name__ == "__main__":
    main()
