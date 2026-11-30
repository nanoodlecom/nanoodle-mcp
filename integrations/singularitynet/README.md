# SingularityNET services — Nanoodle wrap

The ten market-fit Nanoodle workflows (see
`~/workspace/market-fit-flows/singularitynet/LEDGER.md`) wrapped as real
SingularityNET services: one `.proto` per service, one gRPC service
implementation per workflow, snet-daemon + ETCD configuration for the
self-hosted variant, registration-field packs for the HaaS variant, and
an MPE payment adapter shaped against the shared pay layer
(`src/pay/route-core.mjs`).

**State: built, tested offline, INERT.** Nothing is registered,
published, or payment-live. The wrap refuses to start unless
`NANOODLE_SNET_ENABLED=1` and (self-hosted) the two custodied key slots
and both RPC endpoint slots are populated — see RUNBOOK.md for the
exact activation steps and which of them are Mikkel's.

## Layout

- `protos/` — the ten service contracts as protobuf (the publish-time
  model; prices in the header comments come from `pricing.py`).
- `nanoodle_snet/registry.py` — service_id ↔ proto ↔ workflow share
  link ↔ graph input-node mapping.
- `nanoodle_snet/pricing.py` — the price source of truth: per-service
  call inventories, cost+20%, FET conversion at a dated reference rate,
  `price_in_cogs`. **Estimates**, anchored to live-measured chains;
  replace with measured costs at activation.
- `nanoodle_snet/dispatch.py` — transport-agnostic request handling
  (validation, free-tier gate, workflow run via the MCP endpoint).
- `nanoodle_snet/pay.py` + `PAYMENTS.md` — MPE quote/settle/refund
  accounting against the shared layer, with the six seams SNET cannot
  express flagged in the open.
- `nanoodle_snet/config.py` — env gating; secret slots are presence
  checks by NAME, values never enter this package.
- `daemon/` — `generate_configs.py` (registry+pricing → committed
  configs), `generated/<service>/{snetd.config.json,service_metadata.json}`,
  `haas/<service>.json` (hosted variant), `docker-compose.etcd.yml`,
  `render_daemon_configs.py` (deploy-time `__ENV:NAME__` substitution,
  fail-closed).
- `tests/` — offline pytest suite (no keys, no network, no grpc).

## The two hosting variants

- **self** — we run snet-daemon + ETCD; needs the two custodied
  Ethereum keys (`SNET_PRIVATE_KEY_FOR_METERING`,
  `SNET_PRIVATE_KEY_FOR_FREE_CALLS`) and RPC endpoints. Full pay-layer
  contract honoured (PAYMENTS.md).
- **haas** — a hosting provider runs the daemon; we supply only the
  gRPC endpoints + `daemon/haas/*.json` fields. No keys on our side;
  the pay adapter degrades to observe-only (seam S-SNET-5).

The choice is Mikkel's and is **not** made by this build — both variants
are prepared, and switching is config, not code.
