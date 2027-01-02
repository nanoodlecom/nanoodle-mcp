#!/usr/bin/env bash
# Exercise the actual client command with no --graphs, provider key or wallet.
set -euo pipefail
version=$1
shift
unset NANOGPT_API_KEY NANO_SEED NANO_PRIVATE_KEY
if ! actual="$(timeout 180 "$@" <<'REQUESTS' | jq -esr '
  [.[] | select(.id == 1) | .result.serverInfo] as $server |
  if ($server | length == 1) and $server[0].name == "nanoodle-mcp" and
  ($server[0].version | type == "string" and test("^[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z.-]+)?\\z")) and
  any(.id == 2 and ([.result.tools[].name] | contains(["noodle_guide", "price_noodle", "run_noodle"]))) and
  any(.id == 3 and (.result.isError | not) and (.result.structuredContent |
    .free == true and .pricing.safety.ok == true and
    .pricing.estimatedCost.items == [] and .pricing.unpriced == [] and
    .pricing.deposit.usd == "0" and .price.maxUsd == "0" and
    (has("payment") | not) and (has("x402") | not))) and
  all(.jsonrpc == "2.0" and (has("error") | not))
  then $server[0].version else error("MCP initialization, tool discovery or free QR pricing failed") end
'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"release-check","version":"1.0.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"price_noodle","arguments":{"graph":{"v":1,"nodes":[{"id":"code","type":"qr","fields":{"text":"Nanoodle"}}],"links":[]}}}}
REQUESTS
)"; then
  # A failed command (even one exiting 75) or malformed response is final.
  exit 1
fi
if [[ "$actual" != "$version" ]]; then
  echo "MCP reported $actual, expected $version" >&2
  # Let the install check corroborate this against the actual cached package.
  printf '%s\n' "$actual"
  exit 75
fi
echo "Verified nanoodle-mcp $version startup, tool discovery and free QR pricing without arguments"
