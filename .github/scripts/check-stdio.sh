#!/usr/bin/env bash
# Exercise the actual client command with no --graphs, provider key or wallet.
set -euo pipefail
version=$1
shift
unset NANOGPT_API_KEY NANO_SEED NANO_PRIVATE_KEY
timeout 180 "$@" <<'REQUESTS' | jq -es --arg version "$version" '
  any(.id == 1 and .result.serverInfo.name == "nanoodle-mcp" and .result.serverInfo.version == $version) and
  any(.id == 2 and ([.result.tools[].name] | contains(["noodle_guide", "price_noodle", "run_noodle"]))) and
  all(has("error") | not)
' >/dev/null
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"release-check","version":"1.0.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
REQUESTS
echo "Verified nanoodle-mcp $version startup and tool discovery without arguments"
