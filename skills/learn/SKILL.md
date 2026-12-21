---
name: learn
description: Use when extracting lessons from sessions, turning approved lessons into rules or pointing to `/plan retro` for a retrospective.
user-invocable: true
argument-hint: "[analyze|rules|retro] [args...]"
model: inherit
---

# Learn

Use the first whitespace-delimited token of `$ARGUMENTS` as the mode. Empty input selects `analyze`. Keep the remaining text unchanged.

| Mode | Purpose | Skill | Leading argument |
|---|---|---|---|
| `analyze` | Find recurring patterns in past sessions. | `session-orchestrator:evolve` | `analyze` |
| `rules` | Turn approved lessons into proposed rules. | `session-orchestrator:reconcile` | None |
| `retro` | Point to `/plan retro` for a retrospective. | None (see below) | None |

For `retro`, call no skill. `/plan` is user-only (`disable-model-invocation: true`) because it commits documents and creates issues, so the `Skill` tool refuses it and this alias must not route around that. Tell the user in one line to type `/plan retro` (followed by the remaining text) themselves, then stop. Name the form of the current harness: `/session-orchestrator:plan retro` under `claude -p`, where `plan` is a reserved terminal-only name (`skills/plan/SKILL.md` § Headless), and `$session-orchestrator:plan retro` in Codex.

If the mode is unknown, show all three modes with their one-line purposes and ask the user to choose via `AskUserQuestion`. Without a question tool, use a numbered Markdown list with `(Recommended)` on the first option and accept a reply by number (AUQ-004.2). Wait for a choice. Never infer a mode from an unknown token; the unknown token is dropped and only the text after it is passed on.

For `analyze` and `rules`, call the skill named in the chosen row through the `Skill` tool, with that row's leading argument, if any, followed by the remaining text. Without a Skill tool, read `skills/<name>/SKILL.md` under the plugin root for the selected name after the colon and follow it with those arguments. The selected skill owns all further steps.
