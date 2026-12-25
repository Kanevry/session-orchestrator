---
name: portfolio
description: Use to preview open, critical and stale issues across vault-registered GitLab and GitHub projects, or refresh their Markdown dashboard
user-invocable: true
argument-hint: "[--dry-run] [--repo <name>]"
model: inherit
---
# Portfolio

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Claude Code replaces this with the plugin's absolute path when it loads this file. Where it appears unreplaced — in a file this skill reads with the Read tool, or on Codex, Cursor or Pi — the plugin root is the directory that contains this skill's `skills/` folder (two levels above the folder of this SKILL.md). Write that absolute path literally into every command that starts a plugin script: the Bash tool has no plugin variable, and shell variables do not survive between tool calls.

## Invocation

The user invoked `/portfolio` with arguments **$ARGUMENTS**. Read the dashboard as a view of open issues. Check merge requests and pipelines separately.

## Argument validation

- `--dry-run` prints a summary without writing.
- `--repo <name>` previews a single vault slug or repository identifier. It never writes.
- With no arguments, refresh `01-projects/_PORTFOLIO.md` in the configured vault.

Stop on an unknown flag or missing value. Dropping an invalid argument can turn a preview into a write. Pass only recognized arguments as separate values. Never evaluate the argument string as shell code.

## Behavior

Run in the project whose Session Config should apply. For example, to preview all registered projects, run

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/gitlab-portfolio/cli.mjs" --dry-run
```

Use the requested flags in place of `--dry-run`. Report the action and counts. In a partial result, lead with the number of failed repositories and label the totals as partial. No error count means nothing if the command returned `disabled` or `no-repos`.

## Config

An absent `gitlab-portfolio` block disables the command. An example configuration with the default thresholds is

```yaml
vault-integration:
  enabled: true
  vault-dir: ~/Projects/vault
gitlab-portfolio:
  enabled: true
  mode: warn
  stale-days: 30
  critical-labels: ["priority::critical", "priority::high"]
```

The CLI resolves the vault path on this host. A direct CLI call can override it with `--vault-dir` inside the home directory. A configured vault path is sufficient for the manual command. The optional SessionStart preview also requires vault integration to be enabled.

## Exit codes

| Code | Outcome |
|---|---|
| 0 | Preview or refresh completed, including a partial result in `warn` mode. Check for `disabled`, `no-repos`, `skipped-handwritten`, `skipped-noop` or `skipped-fetch-failed` (every repository failed, the old dashboard stays) before claiming a write. |
| 1 | Invalid arguments or no matching repository in the discovered list. |
| 2 | Configuration, vault, discovery or write error, ambiguous repository identifier or a failed fetch under `strict`. |

Only `written` confirms a new dashboard. `mode: off` skips the scan. See [GitLab Portfolio](../gitlab-portfolio/SKILL.md) for discovery, the output format and write protection.
