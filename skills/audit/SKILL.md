---
name: audit
description: Use when choosing a quality scan of code, a repository, its harness, tests or a public site.
user-invocable: true
argument-hint: "[code|repo|harness|tests|public] [args...]"
model: inherit
---

# Audit

Use the first whitespace-delimited token of `$ARGUMENTS` as the mode. Keep the remaining text unchanged.

| Mode | Purpose | Skill |
|---|---|---|
| `code` | Run quality probes to find issues in the project (all probe categories unless a scope such as `ui` follows). | `session-orchestrator:discovery` |
| `repo` | Check the repository against the baseline checklist. | `session-orchestrator:repo-audit` |
| `harness` | Score the repository's agent setup against the harness rubric. | `session-orchestrator:harness-audit` |
| `tests` | Assess which tests catch meaningful failures. | `session-orchestrator:test-audit` |
| `public` | Check whether crawlers can discover the configured public site. | `session-orchestrator:public-audit` |

If the mode is missing or unknown, show all five modes with their one-line purposes and ask the user to choose via `AskUserQuestion`. If the tool allows only four options, group `repo` and `harness` and ask which one if selected. Without a question tool, use a numbered Markdown list with `(Recommended)` on the first option and accept a reply by number (AUQ-004.2). Wait for a choice. Never infer a mode; an unknown first token is dropped and only the text after it is passed on.

Call the skill named in the chosen row through the `Skill` tool, with the remaining text as its arguments. Without a Skill tool, read `skills/<name>/SKILL.md` under the plugin root for the selected name after the colon and follow it with those arguments. The selected skill owns all further steps.
