---
name: mode-selector
description: >
  Deterministic mode selection for session-start via scripts/lib/mode-selector.mjs.
  Pure function reading STATE.md, sessions, learnings, backlog, and bootstrap lock;
  returns {mode, rationale, confidence, alternatives}.
model: haiku
user-invocable: false
tags: [phase-b, autopilot, mode-selection]
---

# Mode-Selector Skill

Reference contract for `scripts/lib/mode-selector.mjs`. `session-start` Phase 7.5 (`skills/session-start/phase-7-5-mode-selector.md`) and `/autopilot` (`scripts/autopilot.mjs`) call `selectMode(signals)` directly after assembling inputs with `buildLiveSignals()` in `scripts/lib/build-live-signals.mjs`.

## Contract

`selectMode(signals)` is a synchronous pure function: no I/O, no network calls, no global state, no throws.

### Input (`signals`)

- `recommendedMode` (`string|null`) — `recommended-mode` from `scripts/lib/state-md.mjs::parseRecommendations`
- `topPriorities` (`number[]|null`) — issue numbers from `top-priorities`
- `carryoverRatio` (`number|null`) — previous session carryover ratio (`0.0–1.0`)
- `completionRate` (`number|null`) — previous session completion ratio (`0.0–1.0`)
- `previousRationale` (`string|null`) — rationale written by `session-end` Phase 3.7a
- `learnings` (`object[]|null`) — active `effective-sizing` / `scope-guidance` learnings
- `recentSessions` (`object[]|null`) — recent normalized records from `.orchestrator/metrics/sessions.jsonl`
- `backlog` (`object|null`) — live VCS summary from `scripts/lib/backlog-scan.mjs::scanBacklog` (#293); `null` contributes 0 delta
- `bootstrapLock` (`object|null`) — tier object from `scripts/lib/bootstrap-lock-freshness.mjs::parseBootstrapLock`
- `taskDescriptionText` (`string|null`) — optional text checked for cross-cutting keywords

### Output (`Recommendation`)

| Field | Type | Notes |
|---|---|---|
| `mode` | string enum | Validated via `scripts/lib/recommendations-v0.mjs::isValidMode`: `housekeeping \| feature \| deep \| discovery \| evolve \| plan-retro` |
| `rationale` | string | <= 120 chars |
| `confidence` | float | `0.0–1.0` |
| `alternatives` | `{mode, confidence}[]` | 0–3 entries, always an array (never `null`) |
| `context_pressure` | `{score, components, level}` | Present on every return path (#332) |

## Decision Priority (#291)

1. **Null signals** → `feature`, `confidence: 0.0`, `alternatives: []`.
2. **Spiral** (`completionRate < 0.5`) → `plan-retro` (`0.8`).
3. **Carryover** (`carryoverRatio >= 0.3`) → `deep` (`0.75`).
4. **Weighted passthrough** (valid `recommendedMode`) → `0.5 + computeDelta(mode, signals)` clamped to `[0.0, 0.9]`, plus up to 3 `alternatives` with confidence >= `0.1`.
   - **Global-max swap (#299, #678):** if an executable alternative outranks the primary mode, promote it and demote the old primary into `alternatives`. Read-only precursor modes (`discovery`, `plan-retro`) are never scoring-promoted into primary `mode`; they remain suggestions in `alternatives`.
5. **Default** (no valid mode, no spiral/carryover) → `feature`, `confidence: 0.0`, `alternatives: []`.

## Context-Pressure Signal (#332)

`computeContextPressure(signals)` scores `0.0–1.0` from scope size `(priorityCount - 3) / 10` clamped `[0, 0.5]`, cross-cutting keywords (`+0.25`), and recent 5-session carryover `ratio - 0.3` clamped `[0, 0.25]`. Missing fields contribute `0` (no NaN).

- `low` (`< 0.3`): `feature +0.05`
- `medium` (`0.3–0.7`): `0`
- `high` (`>= 0.7`): `feature -0.15`, `housekeeping -0.10`

Appends `; pressure:<level>(<score>)` to `rationale` for `medium` and `high`. Not an Express Path gate.

## Caller Thresholds

- `0.0`: decline — caller uses default ordering.
- `< 0.5`: informational suggestion only — do not pre-select.
- `>= 0.5`: pre-select as AUQ option 1 (`session-start` Phase 7.5, #292).
- `>= 0.85`: `/autopilot` auto-execute gate.

Post-AUQ accuracy feedback is recorded via `scripts/lib/mode-selector-accuracy.mjs::recordAccuracy` (#294).

## Rules

- Keep `selectMode` pure: no I/O, no logging, no throws.
- Never write `STATE.md` here (`session-end` Phase 3.7a is the sole writer of `recommended-mode`).
- Never call `selectMode` from `session-end`.
- Always validate modes through `scripts/lib/recommendations-v0.mjs::isValidMode`.

## References

- `scripts/lib/mode-selector.mjs` · `scripts/lib/build-live-signals.mjs`
- `scripts/lib/backlog-scan.mjs` · `scripts/lib/mode-selector-accuracy.mjs`
- `scripts/lib/state-md.mjs` · `scripts/lib/recommendations-v0.mjs`
- `skills/session-start/phase-7-5-mode-selector.md` · `skills/gitlab-ops/SKILL.md`
