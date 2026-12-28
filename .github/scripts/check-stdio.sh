#!/usr/bin/env bash
# Exercise the actual client command with no --graphs, provider key or wallet.
set -euo pipefail
version=$1
shift
unset NANOGPT_API_KEY NANO_SEED NANO_PRIVATE_KEY
timeout 180 "$@" <<'REQUESTS' | jq -es --arg version "$version" '
  any(.id == 1 and .result.serverInfo.name == "nanoodle-mcp" and .result.serverInfo.version == $version) and
  any(.id == 2 and ([.result.tools[].name] | contains(["noodle_guide", "price_noodle", "run_noodle"]))) and
  any(.id == 3 and (.result.isError | not) and (.result.structuredContent |
    .free == true and .pricing.safety.ok == true and
    .pricing.estimatedCost.items == [] and .pricing.unpriced == [] and
    .pricing.deposit.usd == "0" and .price.maxUsd == "0" and
    (has("payment") | not) and (has("x402") | not))) and
  all(has("error") | not)
' >/dev/null
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"release-check","version":"1.0.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"price_noodle","arguments":{"graph":{"v":1,"nodes":[{"id":"code","type":"qr","fields":{"text":"Nanoodle"}}],"links":[]}}}}
REQUESTS
echo "Verified nanoodle-mcp $version startup, tool discovery and free QR pricing without arguments"
