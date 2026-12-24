#!/usr/bin/env bash
set -euo pipefail

# BV-004 ceiling: use the plugin's required Node runtime for every request.
# Revisit-Trigger: supporting a standalone shell server on hosts without Node.
SO_ROOT="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
runner="$SO_ROOT/hooks/run-node.sh"
# BV-004: run-node has no resolve-only mode. Probe once at startup and branch on
# exit codes only: run-node.sh --require-node exits 2 when it finds no usable node
# (none on PATH, or every candidate rejected by its path rules); the probe itself
# exits 86 for a Node older than 24; anything else means the found Node failed to
# start (for example a missing shared library), and its own error output is shown.
# Revisit when the resolver exposes a probe.
fix="  Fix: install Node.js 24 or later and expose it on the client PATH as an absolute directory, or set SO_NODE_BIN to its absolute path, then restart the client."
if probe_err=$(/bin/sh "$runner" --require-node -e 'process.exitCode = Number(process.versions.node.split(".")[0]) < 24 ? 86 : 0' 2>&1 >/dev/null); then
  probe_rc=0
else
  probe_rc=$?
fi
case "$probe_rc" in
  (0) ;;
  (2)
    echo "session-orchestrator: no usable Node.js found (not on the client PATH, or rejected by the path rules for relative, project or node_modules entries) — the MCP server did not start." >&2
    echo "$fix" >&2
    exit 1 ;;
  (86)
    echo "session-orchestrator: the Node.js found is older than 24 — the MCP server did not start." >&2
    echo "$fix" >&2
    exit 1 ;;
  (*)
    echo "session-orchestrator: Node.js failed to start (exit $probe_rc) — the MCP server did not start. Its output:" >&2
    # Builtins only: an MCP client may start this with a minimal PATH (no sed).
    while IFS= read -r line; do printf '  %s\n' "$line" >&2; done <<< "$probe_err"
    exit 1 ;;
esac
exec /bin/sh "$runner" --require-node "$SO_ROOT/scripts/mcp-server.mjs"
