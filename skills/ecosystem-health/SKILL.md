---
name: ecosystem-health
user-invocable: false
tags: [reference, health, monitoring, ci, endpoints]
model: haiku
model-preference: sonnet
model-preference-codex: gpt-6.3-astra
model-preference-cursor: claude-sonnet-4-6
description: >
  Check health across configured service endpoints, CI pipelines, and critical
  cross-repo issues. Reads health-endpoints and cross-repos from Session Config
  (configured by /bootstrap --ecosystem-health).
---

# Ecosystem Health Check

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in commands.

On-demand reference skill. No background monitor runs for it; invoke it directly when you need a health check across configured endpoints, CI pipelines, and related repos.

## Session Config Fields

Read from `## Session Config` in `AGENTS.md` (or legacy `CLAUDE.md`):

- **`health-endpoints`** — list of `{name, url}` entries. Parsed content-scoped by `scripts/lib/config/health-endpoints.mjs` (#1174), which accepts the nested block written by `/bootstrap --ecosystem-health` (`wizard.md`), an inline array, or a bare URL list. See `docs/session-config-reference.md` § VCS & Infrastructure.
- **`cross-repos`** — list of related repositories for critical issue checks.

Both fields are optional. Skip any section whose field is absent or empty.

## Service Health

If `health-endpoints` is missing or empty, print:

> No health endpoints configured in Session Config. Add `health-endpoints` or run `/bootstrap --ecosystem-health`.

and skip this section.

Otherwise check each configured endpoint dynamically (never hardcode service names or URLs):

```bash
# For each {name, url} in health-endpoints (NAME=<name> URL=<url>):
curl -s --max-time 6 -w '\nHTTP_STATUS:%{http_code}' "$URL" 2>/dev/null \
  | python3 -c "
import sys, json
raw = sys.stdin.read()
body, _, status_line = raw.rpartition('\nHTTP_STATUS:')
http_code = int(status_line.strip() or '0')
status = None
try:
    d = json.loads(body)
    if isinstance(d, dict) and 'status' in d:
        bs = str(d['status']).lower()
        status = 'DEGRADED' if bs == 'degraded' else ('OK' if bs in ('ok', 'healthy', 'up') else 'DOWN')
except Exception:
    pass
if status is None:
    status = 'OK' if 200 <= http_code < 400 else 'DOWN'
print(f'\$NAME: {status}')
" 2>/dev/null || echo "\$NAME: unreachable"
```

## Critical Issues Across Projects

If `cross-repos` is missing or empty, print:

> No cross-repos configured in Session Config. Add `cross-repos` to enable cross-project issue scanning.

and skip this section.

Detect the VCS platform and resolve each cross-repo per `skills/gitlab-ops/SKILL.md` (VCS Auto-Detection, Common CLI Commands, Dynamic Project Resolution). Query open issues labeled `priority::critical` or `priority::high` (limit 5 per repo) and collect the totals.

## CI Pipeline Status

Using the VCS CLI from `skills/gitlab-ops/SKILL.md`, query and report the 3 most recent pipeline or workflow runs for the current repo.

## Report Format

Build the table only from configured sections:

```
## Ecosystem Health
| Service | Status |
|---|---|
| <name> | OK / DEGRADED / DOWN / unreachable |

Critical issues: <N total across cross-repos>
CI: <green / red / pending>
```

Omit the service table when no endpoints are configured. Omit the critical issues line when no cross-repos are configured. Flag any `DOWN` or `DEGRADED` service or any critical issue count > 0.

## See Also

- `skills/ecosystem-health/wizard.md` — interactive setup spec behind `/bootstrap --ecosystem-health`
- `scripts/lib/config/health-endpoints.mjs` — Session Config parser for `health-endpoints` and `ecosystem-health:` blocks
- `skills/gitlab-ops/SKILL.md` — VCS detection and CLI commands
