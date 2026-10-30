#!/usr/bin/env bash
# Call a scalekit-ops-mcp tool over its HTTP endpoint (for cloud sessions without the MCP
# server registered as native tools). Read-only: the server only exposes read tools.
#
#   OPS_MCP_URL=https://<host>/mcp OPS_MCP_KEY=<key> ops-mcp.sh <tool> '<json args>'
#   OPS_MCP_URL=... OPS_MCP_KEY=... ops-mcp.sh --list
#
# Prints the tool's JSON result on stdout. Exit 1 = tool error (message on stderr),
# 2 = 401 (key expired/rotated: ask the developer for a fresh one), 3 = transport error.
set -euo pipefail

: "${OPS_MCP_URL:?set OPS_MCP_URL to the scalekit-ops-mcp URL, e.g. https://<host>/mcp}"
: "${OPS_MCP_KEY:?set OPS_MCP_KEY to the current scalekit-ops-mcp API key}"
url=${OPS_MCP_URL%/}
[[ $url == */mcp ]] || url="$url/mcp"

tool=${1:?usage: ops-mcp.sh <tool> '<json args>' | --list}
args=${2:-"{}"}

body=$(python3 -I -c '
import json, sys
tool, args = sys.argv[1], sys.argv[2]
if tool == "--list":
    msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
else:
    msg = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": json.loads(args)}}
print(json.dumps(msg))' "$tool" "$args")

resp=$(curl -sS --max-time 90 -w '\n%{http_code}' "$url" \
  -H "Authorization: Bearer $OPS_MCP_KEY" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -H 'ngrok-skip-browser-warning: 1' \
  --data "$body") || { echo "ops-mcp: request to $url failed" >&2; exit 3; }

status=${resp##*$'\n'}
payload=${resp%$'\n'*}
if [[ $status == 401 ]]; then
  echo "ops-mcp: 401 unauthorized - the API key rotates every 10 min; ask the developer for the current key" >&2
  exit 2
fi
if [[ $status != 200 ]]; then
  echo "ops-mcp: HTTP $status: ${payload:0:300}" >&2
  exit 3
fi

printf '%s' "$payload" | python3 -I -c '
import json, sys
raw = sys.stdin.read()
# Streamable HTTP answers with SSE ("data: {...}") or plain JSON.
lines = [l[6:] for l in raw.splitlines() if l.startswith("data: ")] or [raw]
msg = json.loads(lines[-1])
if "error" in msg:
    sys.stderr.write("ops-mcp: " + json.dumps(msg["error"]) + "\n"); sys.exit(1)
res = msg["result"]
if "tools" in res:
    for t in res["tools"]:
        print(t["name"] + ": " + t.get("description", "").split(". ")[0])
    sys.exit(0)
text = "".join(c.get("text", "") for c in res.get("content", []))
if res.get("isError"):
    sys.stderr.write("ops-mcp: " + text + "\n"); sys.exit(1)
print(text)'
