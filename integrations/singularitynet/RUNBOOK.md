# RUNBOOK — SingularityNET activation

Everything above the line marked ACTIVATION is already built and
tested. Activation itself is NOT done and must not be inferred from
this runbook: it needs Mikkel's custody decision, keys, and the
Foundation's permissioned listing process.

## Offline verification (any time, no keys)

```
cd integrations/singularitynet
python3 -m venv .venv && .venv/bin/pip install pytest
.venv/bin/pytest tests/ -q
python3 daemon/generate_configs.py   # must be a no-diff regeneration
```

## Activation steps (in order)

### Mikkel's decisions (cannot be delegated)
- **M1. Custody call:** self-hosted daemon (we custody two Ethereum
  keys) vs HaaS hosting (FET/month, no keys, pay adapter observe-only —
  PAYMENTS.md S-SNET-5).
- **M2. Keys (self variant only):** create the metering + free-call
  Ethereum keys, store them in the Secure Vault; they reach the daemon
  only as env `SNET_PRIVATE_KEY_FOR_METERING` /
  `SNET_PRIVATE_KEY_FOR_FREE_CALLS` at deploy.
- **M3. Listing path:** Foundation curation + due diligence + signed
  legal agreement, then the snet-dapp UI PR. External and permissioned;
  no code in this repo substitutes for it.

### Operator steps
- **A1. RPC endpoints:** provision an Alchemy-class Ethereum mainnet
  HTTP+WS endpoint pair → env `SNET_ETH_RPC_HTTP_ENDPOINT`,
  `SNET_ETH_RPC_WS_ENDPOINT`.
- **A2. Host + SSL:** public host for the daemons → `SNET_DAEMON_DOMAIN`;
  Let's Encrypt certs at the paths in the daemon configs.
- **A3. ETCD (self variant):** `docker compose -f
  daemon/docker-compose.etcd.yml --profile prod up -d`; generate the
  client CA + certs into /etc/snet/etcd-certs/.
- **A4. Stubs + serve:** `pip install -r requirements.txt`;
  `python -m grpc_tools.protoc -I protos --python_out=build --grpc_python_out=build protos/*.proto`;
  wire the generated servicers to `nanoodle_snet.dispatch.Dispatcher`
  (one-line forwarding shim per service); set
  `NANOODLE_MCP_URL` to the operator MCP endpoint where the wrap's
  run_noodle calls are funded; `NANOODLE_SNET_ENABLED=1 python -m
  nanoodle_snet.server`. That endpoint is a free `nanoodle-mcp --serve`
  listener (no payment rail). By default every HTTP listener holds a
  caller's graph to the NEAR-paid checks, which refuse upload, vision
  and `vframes` nodes, so services 01, 02, 03 and 04 (the photo and video
  services) are refused there; 05-11 run. To run 01-04, start that
  listener with `--allow-unsafe-graphs` and bind it to `127.0.0.1` (or
  an address only the wrap's host can reach), so the wrap, which sends
  only the shipped share links, is its only caller. Never expose that
  listener: the flag turns the graph checks off for whoever reaches it
  (endpoint nodes included). SNET callers' media still gets the checks
  every HTTP listener applies: the wrap sends it inline (`data:`), and the
  server accepts only real image or video bytes. Services 01 (`decide`)
  and 03 (`vframes`) hand the media to ffmpeg on the server, so they take
  it only inline, never as an https URL.
- **A5. Render daemon configs:** populate env, run
  `python3 daemon/render_daemon_configs.py` (fails closed on any
  unresolved token), start one snet-daemon v6.2.0 per service with its
  rendered config.
- **A6. Measure + reprice:** run each workflow once through the funded
  MCP endpoint, record the actual cost per service, update
  `nanoodle_snet/pricing.py` call inventories/units, re-run
  generate_configs.py, and only then freeze prices for registration.
- **A7. Register (after M3 clears):** `snet organization create` +
  per-service `snet service publish` with the generated metadata
  (fills model_ipfs_hash, mpe_address, group_id), then the snet-dapp
  UI PR. **This step is on-chain and fee-bearing — it is Mikkel's go,
  per service or per batch, never automatic.**
- **A8. HaaS variant (if M1 = haas):** skip A3/A5; hand the hoster the
  `daemon/haas/*.json` fields + protos, point their daemon at our gRPC
  endpoints from A4, and switch the pay adapter to observe-only.

## Kill / rollback

Set `NANOODLE_SNET_ENABLED=0` and stop the daemons: callers can no
longer reach the services; channels expire back to callers by protocol.
Nothing in this build holds funds.
