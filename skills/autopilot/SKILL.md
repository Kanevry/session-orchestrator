---
name: autopilot
description: >
  Being phased out — use built-in /goal and /loop instead (no counterpart for
  the 10 kill-switches). Runs an autonomous session loop (session-start to
  session-end) via Mode-Selector with 10 kill-switches and autopilot.jsonl.
user-invocable: true
argument-hint: "[--headless] [--verbose] [--max-sessions=N] [--max-hours=H] [--confidence-threshold=0.X] [--max-tokens=N] [--dry-run]"
tags: [phase-c, autopilot, autonomous, loop]
model: sonnet
---

# Autopilot Skill

> **Being phased out.** Use the built-in `/goal` (finite multi-turn objective with a stopping condition) and `/loop` (periodic checks in the current conversation) for new work. Be aware of the gap: **neither `/goal` nor `/loop` has a counterpart for the 10 kill-switches**, resource-adaptive wave caps, or `.orchestrator/metrics/autopilot.jsonl` tracking. Existing `/autopilot` behaviour stays intact until retired.

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in commands.

## Invocation

Top-level invocation only — never run `/autopilot` inside an active session.

Parse `$ARGUMENTS` via `parseFlags` in `scripts/lib/autopilot.mjs` (never re-implement clamping inline). Unknown flags are ignored; out-of-range values clamp silently.

| Flag | Default | Bounds | Meaning |
|---|---|---|---|
| `--headless` | `false` | — | Run standalone `scripts/autopilot.mjs`, spawning `claude -p '/session-orchestrator:session <mode>'` per iteration. Without it, run in-process in the current session. |
| `--verbose` | `false` | — | Pipe child process output. |
| `--max-sessions` | `5` | 1..50 | Graceful iteration cap. |
| `--max-hours` | `4.0` | 0.5..24.0 | Wall-clock cap for the whole loop. |
| `--confidence-threshold` | `0.85` | 0.0..1.0 | Minimum `selectMode` confidence to auto-execute. |
| `--max-tokens` | `0` (off) | 0..10000000 | Cumulative **subagent output** token cap (`total_token_output`, fallback `total_tokens`; coordinator tokens excluded). Off until calibrated (one deep session measured ~450k subagent output tokens). Iterations missing token figures increment `tokens_unknown_sessions`, making the sum a lower bound. |
| `--dry-run` | `false` | — | Print planned run and exit without executing sessions. |

### Headless Requirements (`claude -p`)

- API key configured for `claude -p`.
- `scripts/autopilot.mjs` passes `--session-id <fresh uuid>` and reads the single canonical `sessions.jsonl` record whose `raw_session_id` matches that uuid. Zero matches, multiple matches, or a backfill stub (no waves/agents/token totals — usage is unknown, not 0) stops the loop with `failed-wave` instead of reading the ledger tail (#1457, #1457 F2).
- `AUTOPILOT_RUN_ID` is exported to child processes, but nothing reads it yet (measured 2026-10-01); join CLI iterations to `autopilot.jsonl` through its `sessions` list, not `autopilot_run_id` on `sessions.jsonl`.

Do not re-implement loop or kill-switch logic inline — `scripts/lib/autopilot.mjs` and `scripts/lib/autopilot/kill-switches.mjs` are authoritative. Only `scripts/lib/autopilot.mjs` writes `.orchestrator/metrics/autopilot.jsonl` (one record per run, atomic tmp+rename, `schema_version: 1`).

## Phase 0.5: Parallel-Aware Preamble

Skip silently when `persistence: false` in Session Config. Otherwise follow `skills/_shared/parallel-aware-preamble.md` and `skills/_shared/parallel-aware-auq.md`.

- `EXCLUSIVE_BLOCKED` does not occur here; each started session runs `scripts/session-mode-gate.mjs` itself.
- On `PROMOTION_OFFER`, use `enterWorktree()` from `scripts/lib/autopilot/worktree-pipeline.mjs`.
- On any non-`PASS_THROUGH` outcome that continues, append a deviation via `appendDeviationOnDisk()` in `scripts/lib/state-md.mjs`.

## Loop Semantics

Each iteration is atomic: autopilot never aborts a running session mid-flight. Kill-switches run before starting an iteration and after `/close` completes.

1. Run pre-iteration kill-switches (6).
2. Call `selectMode(await buildLiveSignals({ repoRoot }))`.
3. If `confidence < --confidence-threshold`:
   - Iteration 1: hand off cleanly to manual `/session` (asymmetry is intentional).
   - Iteration 2+: stop with `low-confidence-fallback`.
4. Run session with resource-adaptive `agents-per-wave` cap.
5. Run post-iteration (`stall-timeout`) and post-session (3) kill-switches.
6. Write one record to `.orchestrator/metrics/autopilot.jsonl` and print the summary.

## The 10 Kill-Switches

Frozen SSOT: `KILL_SWITCHES` in `scripts/lib/autopilot/kill-switches.mjs` (#295, #300, #355, ADR-364 §3). Absent post-session fields no-op; a missing stall marker is not a kill.

| Kill-switch | Phase | Trigger | Recovery |
|---|---|---|---|
| `max-sessions-reached` | pre-iteration | `iterations_completed >= --max-sessions` | Graceful exit. |
| `max-hours-exceeded` | pre-iteration | Elapsed time >= `--max-hours` | Raise `--max-hours` or shorten waves. |
| `resource-overload` | pre-iteration | `verdict == 'critical'` and peers > `DEFAULT_PEER_ABORT_THRESHOLD` (6) | Wait for or close peer sessions. |
| `low-confidence-fallback` | pre-iteration | `confidence < threshold` (iteration 2+) | Lower threshold or run next session manually. |
| `user-abort` | pre-iteration | `AbortSignal` (Ctrl+C / Esc) | Re-run when ready. |
| `token-budget-exceeded` | pre-iteration | `cumulative_tokens >= --max-tokens` (#355) | Raise `--max-tokens` or split scope. |
| `stall-timeout` | post-iteration | No progress marker (`session.lock`, fallback `autopilot.jsonl`) within threshold (ADR-364 §3; default 600s) | Inspect stalled iteration. |
| `spiral` | post-session | `agent_summary.spiral > 0` | Triage the spiraling wave manually. |
| `failed-wave` | post-session | `agent_summary.failed > 0` (or child record error #1457) | Fix failure cause, then re-run. |
| `carryover-too-high` | post-session | `carryover / planned_issues > 0.50` | Reduce scope or split issues. |

## Resource-Adaptive Concurrency

Cap `agents-per-wave` by the most restrictive signal across RAM, swap, peer sessions, and memory pressure:

| Tier | RAM free | Swap | Peers | Memory pressure | Cap |
|---|---|---|---|---|---|
| `green` | >= 6 GB | < 1 GB | <= 2 | >= 30% free | Session Config default |
| `warn` | 4–6 GB | 1–2 GB | 3–4 | 15–30% free | 4 |
| `degraded` | 2–4 GB | 2–3 GB | 5–6 | 5–15% free | 2 |
| `critical` | < 2 GB | > 3 GB | > 6 | < 5% free | 0 (coordinator-direct) |

## Driver Wiring (`runLoop`)

`runLoop` in `scripts/lib/autopilot.mjs` takes four injected dependencies plus optional `abortSignal`:

| Dependency | Contract & Guard |
|---|---|
| `modeSelector` | `selectMode(await buildLiveSignals({ repoRoot }))`. Pass `repoRoot` explicitly (#1071). Never pass a hand-written `backlogLimit` (`DEFAULT_BACKLOG_LIMIT` lives in `scripts/lib/backlog-scan.mjs`). STATE.md recommendation keys survive the idle reset (#1560). |
| `sessionRunner` | Runs `/session <mode>` (headless: `claude -p '/session-orchestrator:session <mode>' --session-id <uuid>`). Must read its own record by `raw_session_id` (#1457), never the ledger tail. Persist `autopilot_run_id` in `sessions.jsonl` when in-process (`skills/session-end/session-metrics-write.md`). |
| `resourceEvaluator` | Synchronous `evaluate(cachedProbeSnapshot, thresholds)` from `scripts/lib/resource-probe.mjs`; reads the snapshot refreshed by `peerCounter`. |
| `peerCounter` | Async `detectPeers({ sessionId, freshnessMin: 15 })` from `scripts/lib/session-registry.mjs` (session count, not process count — `.claude/rules/host-resources.md` HR-103) while refreshing `probe()`. |

Production headless wiring lives in `scripts/autopilot.mjs` (wires all four + `SIGINT` `AbortController` + `sessionLockPath` for `stall-timeout`).

## Pre-Loop Verdict Gate (#682)

When `skills/dispatcher/SKILL.md` (§ Phase 1.5) routes into `/autopilot`, `computeSuitabilityVerdict()` in `scripts/lib/autonomy/suitability.mjs` decides once before launch whether it may start without asking:

- Runs before the loop; leaves all 10 kill-switches unchanged.
- Reads kill-switch history via `readRecentAutopilotRuns()` (`scripts/lib/autopilot/recent-runs.mjs`).
- Fail-closed: auto-launches only when `resolveDispatcherAutonomy()` (`scripts/lib/config/dispatcher-autonomy.mjs`, default `'off'`) is `'autonomous-gated'` AND `verdict.suitable === true`.
- `null` CI or resource signals pass with a warning (never fabricate `'green'`).
- Red CI or critical resources force `verdict.suitable === false` regardless of confidence.

## Rules & Anti-Patterns

- Never auto-merge or push beyond `/close` defaults.
- Never invoke `/autopilot` inside a running session.
- Never bypass `selectMode` (use `/session <mode>` manually instead) or lower `--confidence-threshold` below `0.5`.
- Never write `.orchestrator/metrics/autopilot.jsonl` outside `scripts/lib/autopilot.mjs`, and bump `schema_version` on breaking schema changes.
- Multi-story flags (`--multi-story`, `--deconflict-paths`, `autopilot.bg-isolation`) were removed in v4 (`docs/migration-v4.md`, `docs/session-config-reference.md`).

## References

- `scripts/lib/autopilot.mjs` · `scripts/lib/autopilot/kill-switches.mjs` · `scripts/autopilot.mjs`
- `skills/mode-selector/SKILL.md` · `skills/session-start/phase-7-5-mode-selector.md`
- `skills/wave-executor/SKILL.md` · `skills/session-end/session-metrics-write.md`
- `skills/dispatcher/SKILL.md` · `scripts/lib/autonomy/suitability.mjs`
