---
name: audit
description: >
  Quality scan: code, repository baseline check, harness score, public site
  discoverability, SEO check of a site, audit the tests, prune the test suite,
  is this test worth adding. "Tests prüfen", "Repo prüfen", "SEO prüfen".
user-invocable: true
argument-hint: "[code|repo|harness|tests|public] [args...]"
model: inherit
---

# Audit

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in commands.

First token of `$ARGUMENTS` is the mode; keep the rest unchanged.

| Mode | Purpose | Target |
|---|---|---|
| `code` | Quality probes (optional scope, e.g. `ui`). | Skill `session-orchestrator:discovery` (fallback `skills/discovery/SKILL.md`) |
| `repo` | Repository baseline checklist. | `skills/repo-audit/SKILL.md` |
| `harness` | Harness rubric score. | `skills/harness-audit/SKILL.md` |
| `tests` | Gate, audit, or prune tests. | `skills/test-audit/SKILL.md` |
| `public` | Public site discoverability. | `skills/public-audit/SKILL.md` |

No mode typed, but the request fits exactly one row ("audit the tests", "SEO check"): take that mode and say so in one line. Otherwise ask via `AskUserQuestion` with all five (if capped at four, group `repo` and `harness` and ask which if chosen; without a question tool, numbered list with `(Recommended)` first, accept a number, AUQ-004.2). With nobody to ask, name the five modes and stop. Never guess between two; drop an unknown first token and pass only what follows.

For `code`, call `session-orchestrator:discovery` via `Skill` (fallback: read `skills/discovery/SKILL.md`). For the other four, read the file under the plugin root and follow it (`Skill` refuses `disable-model-invocation: true`), using the remaining text for `$ARGUMENTS` and the absolute plugin path for `${CLAUDE_PLUGIN_ROOT}`.

End your answer with one line: `Next: /session-orchestrator:session` (Codex: `$` instead of `/`; Cursor, Pi: without the prefix) with the finding worth fixing first, or `Next: nothing to fix`.
