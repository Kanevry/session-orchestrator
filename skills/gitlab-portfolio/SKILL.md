---
name: gitlab-portfolio
description: >
  Use when comparing open issues across vault-registered GitLab and GitHub projects. Discover repositories
  from _overview.md, check priority labels and stale issues, and preview or refresh _PORTFOLIO.md.
  Use /portfolio --dry-run to check totals and failed fetches without changing the vault.
user-invocable: false
model: sonnet
---

# GitLab Portfolio

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Claude Code replaces this with the plugin's absolute path when it loads this file. Where it appears unreplaced — in a file this skill reads with the Read tool, or on Codex, Cursor or Pi — the plugin root is the directory that contains this skill's `skills/` folder (two levels above the folder of this SKILL.md). Write that absolute path literally into every command that starts a plugin script: the Bash tool has no plugin variable, and shell variables do not survive between tool calls.

## When to use

Use `/portfolio` for current open-issue counts. Use the host's MR and pipeline commands for review and CI status. This dashboard has no release verdict.

## CLI

Run from the target project so its Session Config applies. Keep authentication in the existing `glab` and `gh` profiles.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/gitlab-portfolio/cli.mjs" --dry-run --json
```

Check `action` and `reposFailed` before using totals. The [portfolio command](../portfolio/SKILL.md) explains activation, the vault path and exit codes. A full refresh requires an explicit request to update the dashboard. Session-start Phase 2.7 only previews.

## Discovery

`scripts/lib/gitlab-portfolio/vcs-detect.mjs` reads `01-projects/<slug>/_overview.md` under the configured vault. Put the repository identifier accepted by its CLI in frontmatter.

```yaml
---
gitlab: group/project
---
```

A nonempty `gitlab` value takes precedence over `github`. Folders without either field contribute no repository. Multiple slugs for the same project count once. Give projects on different hosts distinct identifiers. If one key names two providers, the CLI stops before fetching or writing.

## Aggregation

`scripts/lib/gitlab-portfolio/aggregator.mjs` limits concurrency to eight repositories. `Promise.allSettled` lets other projects finish if a fetch fails. Each repository has 15 seconds for all its pages.

- GitLab uses `glab issue list` in pages of 100. A full page always triggers another request, even when the last page is empty.
- GitHub uses one unfiltered `gh issue list` per project. The CLI follows cursors internally. Its `--limit` controls the total number of issues.
- Treat malformed pages, repeated identifiers and failed requests as a failed repository. Concurrent changes can move page boundaries. Refresh if an exact issue list matters for a decision.
- Count an issue as critical once if any configured label matches. Both `priority:high` and `priority::high` match the default priority filter. An issue is stale when its last update is older than the configured number of days.

## Output format

`scripts/lib/gitlab-portfolio/markdown-writer.mjs` renders only `<vault-dir>/01-projects/_PORTFOLIO.md`. Its frontmatter includes `_generator: session-orchestrator-gitlab-portfolio@1`, `id: portfolio`, `type: board`, `created` and `updated`.

The summary lists repositories and counts of open, critical and stale issues. The table adds the latest activity and next milestone. The detail section shows up to three recently updated issues per repository. In warn mode a partial result names the number of repositories covered. Failed rows show `(fetch failed)` with missing counts. A successful empty repository shows zero.

## Write protection

- `--dry-run` and either form of `--repo` leave the dashboard untouched. A strict fetch failure stops before rendering. In `warn` mode a refresh in which every repository failed returns `skipped-fetch-failed` and leaves the dashboard as it was.
- Keep existing files without the exact generator marker. A read error stops the write. A matching marker identifies generated content, including any manual changes inside it.
- Preserve `created`. Skip equivalent content after normalizing the `updated` line. Build the whole file in memory and write it once.
