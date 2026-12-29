---
name: harness-audit
description: Run harness audit and report this repository's rubric score.
user-invocable: true
disable-model-invocation: true
model: inherit
---

# Harness Audit

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in commands.

## Invocation

Ignore `$ARGUMENTS` without warning. Run:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/harness-audit.mjs"
```

The script writes a summary to stderr, JSON to stdout, and appends the JSON record to `.orchestrator/metrics/audit.jsonl` automatically.

1. Print stderr verbatim.
2. Parse stdout JSON and report:
   - `summary.overall_band` (`healthy`, `warn`, or `critical`)
   - `summary.overall_mean_0_10`
   - Any category with `score_0_10 < 7` (name and score)

On non-zero exit, report error output verbatim. Do not interpret or retry.
