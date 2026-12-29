---
name: convergence-monitoring
user-invocable: false
tags: [convergence, loop-control, wave-executor]
model: haiku
model-preference: sonnet
model-preference-codex: gpt-6.3-astra
model-preference-cursor: claude-sonnet-4-6
description: >
  Monitor multi-wave sessions for convergence. Three signals (shrinking diff,
  pass-rate plateau, velocity) drive a STOP, CONTINUE, or INVESTIGATE verdict at
  inter-wave checkpoints. Distinct from /evolve and session-reviewer.
attribution: >
  Inspired by cavekit's documented convergence-monitoring concept (MIT).
---

> **Platform Note:** State files live in `.claude/`, `.codex/`, or `.cursor/`; shared metrics live in `.orchestrator/metrics/`. See `skills/_shared/platform-tools.md`.

# Convergence-Monitoring Skill

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in commands.

## When to Invoke

This skill is `user-invocable: false` (no slash command).

- **Wave monitor (primary, CC 2.1.105+):** registered in `monitors/monitors.json` (`when: on-skill-invoke:wave-executor`). Starts `scripts/lib/convergence-monitor.mjs --tail` in the background on `wave-executor`, tailing `.orchestrator/metrics/events.jsonl` and emitting NDJSON `<task_notification>` lines (`shrinking_diff`, `pass_rate_plateau`, `velocity_drop`).
- **Direct model invocation (fallback or standalone check):** invoke by name to read wave history from `.orchestrator/metrics/events.jsonl`, compute all three signals, and return a verdict plus recovery options.

**Not a quality gate.** `skills/quality-gates/SKILL.md` checks correctness; convergence-monitoring checks whether waves are still making progress or stalling.

## Phase 0: Gate

Require `$SESSION_START_REF` and at least **2 completed waves** (`$WAVE_NUMBER >= 2`). If either is missing, return `SKIP` immediately without blocking the caller.

## Phase 1: Signal Collection

Read [SIGNALS.md](SIGNALS.md) in full before computing signals. Follow its exact computation, thresholds, confidence formulas, false-positive checks, and live monitor input rules for:

1. **Shrinking Diff (SD)**
2. **Pass-Rate Plateau (PR)**
3. **Velocity (VEL)**

Each signal returns `{ signal, value, trend: "improving" | "plateau" | "regressing", confidence }`.

## Phase 2: Decision Table

Match top-to-bottom; first matching row wins.

| SD | PR | VEL | Verdict | Rationale |
|---|---|---|---|---|
| plateau | plateau | plateau | **STOP** | All three signals stable — converged. |
| plateau | plateau | regressing | **STOP** | Natural wind-down with stable quality. |
| improving | improving | regressing | **CONTINUE** | Still progressing; velocity decline is normal. |
| improving | plateau | regressing | **CONTINUE** | Diff shrinking; pass-rate stable. |
| plateau | improving | regressing | **CONTINUE** | Pass-rate catching up; diff stable. |
| regressing | *any* | improving | **INVESTIGATE** | Growing diff and rising velocity — churn or scope creep. |
| *any* | regressing | *any* | **INVESTIGATE** | Pass-rate dropping — regressions introduced. |
| plateau | plateau | improving | **INVESTIGATE** | Stable diff and quality with rising velocity. |
| *any* | *any* | plateau | **INVESTIGATE** | Zero velocity for 2+ waves — stall or early plateau. |

**Confidence gate:** if any signal or composite confidence is `< 0.5`, downgrade `STOP` and `INVESTIGATE` to `CONTINUE` and emit `low-confidence: <signal-names>`.

Emit the structured verdict JSON (schema in [SIGNALS.md](SIGNALS.md)) and append one `convergence.checkpoint` record to `.orchestrator/metrics/events.jsonl`.

## Phase 3: Non-Convergence Diagnosis

Run only when `verdict == INVESTIGATE`. Classify as **Convergence** (done, signals noisy) or **Ceiling** (blocked before target):

| Observable | Classification |
|---|---|
| pass-rate plateau >= 0.95, diff plateau ~ 0 | Convergence |
| pass-rate plateau < 0.90, no upward trend | Ceiling |
| diff growing (SD regressing) for 2+ waves | Churn / Ceiling |
| velocity plateau with large remaining diff | Stall / Ceiling |
| velocity plateau with near-zero diff | Convergence |

Run four read-only probes (< 5s each):
1. **Test churn:** count commits touching test files since `$SESSION_START_REF` without production commits.
2. **Oscillating files:** files edited in 3+ wave diffs — fragile seams (see `skills/architecture/LANGUAGE.md`).
3. **Stagnation events:** check `stagnation_events` on the latest session record in `.orchestrator/metrics/sessions.jsonl`.
4. **Scope drift:** compare changed files against the PRD in `$CONFIG."plan-prd-location"`.

## Phase 4: Recovery Options

Present options to the user; **never auto-apply any recovery action**.

| Diagnosis | Option | When to use |
|---|---|---|
| Convergence | Accept and stop | pass-rate >= 0.95, scope complete |
| Ceiling / Stall | Rollback (`git reset --soft <wave_N-1_end_ref>`) | Chasing self-introduced regressions (require explicit confirmation; PSA-003) |
| Ceiling / Churn | Scope reduction | Drop out-of-PRD files from the next wave brief |
| Stall (fragile) | Cut agents per wave by 50% | Multiple agents colliding on a fragile module |
| Stall (format) | Stagnation break | `stagnation_events` present; inject pre-edit grounding |
| Ceiling (test) | Dedicated test-fix wave | pass-rate < 0.90 with near-zero diff |

Always offer `Continue anyway` as the last choice.

## Anti-Patterns

- Never treat `STOP` as a quality gate; run Full Gate checks independently.
- Never act on low-confidence verdicts without surfacing the `low-confidence` note.
- Never conflate convergence with correctness (a plateau at 0.60 is a ceiling, not done).
- Never auto-run rollback (destructive; PSA-003).
- Do not confuse this with `/evolve` (retrospective learning) or `session-reviewer` (wave correctness).

## See Also

- `skills/convergence-monitoring/SIGNALS.md` — signal formulas, thresholds, and live monitor input rules
- `scripts/lib/convergence-monitor.mjs` — background wave monitor
- `skills/wave-executor/wave-loop.md` · `skills/evolve/SKILL.md` · `skills/quality-gates/SKILL.md`
