---
name: using-orchestrator
user-invocable: true
tags: [dispatch, meta, routing, auto-skill]
model: haiku
description: >
  Signpost for "what do I do next?": inspects repo state and recommends one command.
  Also handles opt-in implicit slash-command intent dispatch when auto-skill-dispatch: true
  in Session Config (no-op when false).
---

# Using Orchestrator — What Do I Do Next?

> Project-instruction file resolution: `AGENTS.md` and legacy `CLAUDE.md` resolve per [skills/_shared/instruction-file-resolution.md](../_shared/instruction-file-resolution.md).

This skill serves two roles:
1. **Signpost (`/using-orchestrator`)** — inspects the repo and recommends ONE next command.
2. **Auto-skill dispatch (`auto-skill-dispatch`)** — opt-in internal hook called after the bootstrap gate (`skills/_shared/bootstrap-gate.md`). Off by default.

## Mode 1: Signpost ("What do I do next?")

Run this when the user invokes `/using-orchestrator` or asks which command fits next.

### 1. Look at what is there first (read-only)

Before recommending anything, inspect the workspace without changing any files:

- **Active session:** check `<state-dir>/STATE.md` (`.claude/`, `.codex/`, `.cursor/`, `.pi/`) for `status: active` or `paused`.
- **Uncommitted changes:** check `git status --short`.
- **Existing specs or plans:** check `docs/specs/*.md` (`-design.md` from `/brainstorm`, `-grill.md` from `/grill`), PRDs under `docs/prd/` (or `plan-prd-location` in Session Config), and plans under `docs/plans/`.
- **Open issues:** check the repo's issue tracker if reachable.

Before describing what a skill does or advising to skip a step, read that skill's `SKILL.md`.

### 2. Name ONE next step

Pick the single best command for the current state and the user's goal. Reply with:
- **One command** (exact slash command), and
- **One sentence of reason** citing what you found.

**Do not run the command.** Let the user decide and run it.

### Situation map

Standard flow: `brainstorm → grill → plan (new, feature, retro) → session → go → close`.

The commands are written for Claude Code, which has its own `/session`, `/plan` and `/debug`. On Codex use `$` instead of `/`; on Cursor and Pi leave out `session-orchestrator:`.

| Situation | Command |
|---|---|
| A feature idea is still unclear | `/brainstorm` |
| A plan needs stress-testing | `/grill` |
| Starting a new project | `/session-orchestrator:plan new` |
| Adding a feature to an existing project | `/session-orchestrator:plan feature` |
| Turning a PRD or spec into a step-by-step build plan | `/write-executable-plan` |
| Building planned work | `/session-orchestrator:session`, then `/go`, then `/close` |
| Tracking down a bug or failing test | `/session-orchestrator:debug` |
| Checking code, repo, harness, test or public-site quality | `/audit` |
| Cleaning up git, docs, rules or stale issues | `/session-orchestrator:session housekeeping` |

## Mode 2: Auto-Skill Dispatch (`auto-skill-dispatch`)

Internal path called by entry-point skills once after the bootstrap gate opens (`skills/_shared/bootstrap-gate.md`), before Phase 1.

Check Session Config first:

```yaml
auto-skill-dispatch: false   # default; silent no-op
```

- When `false` or absent: **do nothing and return silently.** Read no messages, write no logs, cause no side effects. The calling skill continues to its own Phase 1.
- When `true`: run the dispatch steps below.

### Dispatch steps

1. **Read the user's first message** verbatim. Never rewrite it.
2. **Score** case-insensitively against the phrase map:
   - Exact slash command: `0.95`
   - Exact natural-language phrase: `0.90`
   - Substring match: `0.60`
   - Semantic near-miss: `0.40`
3. **Act on the threshold (`0.85`):**
   - Zero skills ≥ `0.85`: return silently.
   - One skill ≥ `0.85`: dispatch via the `Skill` tool (or read `skills/<target>/SKILL.md` on harnesses without a Skill tool) with the original message.
   - Two or more skills ≥ `0.85` with top-two delta < `0.15`: disambiguate via `AskUserQuestion` (`.claude/rules/ask-via-tool.md`, AUQ-003), listing candidates by score with `(Recommended)` on the top match. Wait for the user's choice before dispatching.

### Phrase map

| Phrase (EN / DE) | Target Skill |
|---|---|
| `/grill`, `grill me`, `stress-test this plan` | `skills/grill/SKILL.md` |
| `/plan new`, `plan new project`, `plane neues Projekt` | `skills/plan/SKILL.md` (mode: new) |
| `/plan feature`, `plan a feature`, `feature planen` | `skills/plan/SKILL.md` (mode: feature) |
| `/write-executable-plan`, `step-by-step plan` | `skills/write-executable-plan/SKILL.md` |
| `/plan retro`, `run retro`, `retrospektive` | `skills/plan/SKILL.md` (mode: retro) |
| `/session deep`, `session deep`, `/session feature`, `session feature`, `/session housekeeping` | `skills/session-start/SKILL.md` |
| `/close`, `wrap up session`, `session beenden` | `skills/session-end/SKILL.md` |
| `/debug` | `skills/debug/SKILL.md` |
| `/audit` | `skills/audit/SKILL.md` |
| `/discovery`, `run discovery`, `/discovery starten` | `skills/discovery/SKILL.md` |
| `/evolve`, `/evolve analyze`, `evolve learnings` | `skills/evolve/SKILL.md` |
| `/bootstrap` | `skills/bootstrap/SKILL.md` |
| `/security`, `security status`, `npm audit is red`, `Sicherheitsstatus`, `check the agent setup`, `Abhängigkeiten prüfen` | `skills/security/SKILL.md` |

### Rules

- Never run a recommended command in signpost mode.
- Never run auto-dispatch when `auto-skill-dispatch` is `false` or absent.
- Never dispatch on scores < `0.85`.
- Never pick silently when top-two delta < `0.15`; AUQ is mandatory.
- Never rewrite the user's original message before dispatching.
