# convergence-monitoring

Monitors multi-wave sessions for convergence. Answers **"should the next wave keep running?"** — distinct from `/evolve` (retrospective learning) and `quality-gates` (correctness checks).

## Attribution

Inspired by cavekit's documented convergence-monitoring concept (MIT).

## Files

| File | Purpose |
|---|---|
| `SKILL.md` | Phases, decision table, diagnosis, recovery options |
| `SIGNALS.md` | Signal formulas, thresholds, false positives, live monitor input, event schema |
| `README.md` | Overview |

## Invocation

`user-invocable: false` — no slash command.

- **Wave monitor (primary, CC 2.1.105+):** registered in `monitors/monitors.json` (`when: on-skill-invoke:wave-executor`); runs `scripts/lib/convergence-monitor.mjs --tail` on `.orchestrator/metrics/events.jsonl`.
- **Direct model invocation:** dispatched by name for a standalone wave assessment or when plugin monitors are unavailable.

## Verdicts

`STOP` (converged) · `CONTINUE` (progressing) · `INVESTIGATE` (diagnose ceiling vs convergence) · `SKIP` (< 2 waves or missing ref).

## See Also

`skills/wave-executor/wave-loop.md` · `skills/evolve/SKILL.md` · `skills/quality-gates/SKILL.md`
