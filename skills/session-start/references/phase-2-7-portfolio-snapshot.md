# Phase 2.7: GitLab Portfolio Snapshot (#41)

> Sub-file of the session-start skill (#1157 — agentskills.io: SKILL.md core < 500 lines, procedure in `references/`). Extracted from `skills/session-start/SKILL.md`; `SKILL.md` keeps a one-line stub naming this phase and its gate condition.

## Phase 2.7: GitLab Portfolio Snapshot (#41)

> Skip this phase if `gitlab-portfolio.enabled` is not `true` in Session Config (default: `false`). Also skip silently when `vault-integration.enabled` is `false` or `vault-integration.vault-dir` is absent.

When active, this phase surfaces a compact portfolio health banner at session-start without writing any file. It runs in **dry-run mode only** — the full write path is reserved for the `/portfolio` command.

### Config check

```bash
PORTFOLIO_ENABLED=$(echo "$CONFIG" | jq -r '."gitlab-portfolio".enabled // false' | tr -d '\r')
VAULT_ENABLED=$(echo "$CONFIG" | jq -r '."vault-integration".enabled // false' | tr -d '\r')
VAULT_DIR=$(echo "$CONFIG" | jq -r '."vault-integration"."vault-dir" // empty' | tr -d '\r')
PORTFOLIO_MODE=$(echo "$CONFIG" | jq -r '."gitlab-portfolio".mode // "warn"' | tr -d '\r')

if [ "$PORTFOLIO_ENABLED" != "true" ] || [ "$VAULT_ENABLED" != "true" ] || [ -z "$VAULT_DIR" ]; then
  exit 0  # silent no-op
fi
if [ "$PORTFOLIO_MODE" = "off" ]; then
  exit 0  # silent no-op
fi
```

### Dispatch

Give the whole command an eight-second deadline using the host’s process timeout. Never retry a timeout during session-start.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/gitlab-portfolio/cli.mjs" \
  --vault-dir "$VAULT_DIR" --dry-run --json
```

### Banner rendering

Read the single JSON line. For `action: dry-run`, use the following fields and omit the local output path. For example, the CLI may report

```json
{"action":"dry-run","reposScanned":16,"reposFailed":1,"openIssues":42,"critical":3,"stale":5}
```

Show the number of successful repositories as `reposScanned - reposFailed`. When any failed, mark the counts as partial. Use the configured stale threshold.

```text
Portfolio (partial) · 15 of 16 repos · 42 open issues · 3 critical · 5 stale (>30d)
Run /portfolio to refresh.
```

Skip `disabled` or `no-repos`. A preview does not report the last refresh time.

### Failure behavior

Continue to Phase 3 after any failure. A nonzero exit, invalid JSON or unexpected action means counts are unavailable. Show one warning and suggest `/portfolio --dry-run` for details. Never infer zero counts from a failure. Under `strict`, a failed fetch exits 2 before any dashboard write.

On timeout skip the banner and append a single warning to `.orchestrator/metrics/sweep.log` with the current UTC time.

```json
{"timestamp":"<ISO>","event":"portfolio-snapshot-timeout","detail":{"timeout_ms":8000}}
```

See [the portfolio command](../../portfolio/SKILL.md) for the manual refresh and single-repository preview.
