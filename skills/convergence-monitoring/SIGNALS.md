# Convergence-Monitoring — Signal Reference

Companion to `SKILL.md`. Defines computation, thresholds, false positives, live monitor input rules, and the checkpoint event schema.

## Signal 1: Shrinking Diff (SD)

Measures whether change volume shrinks wave-over-wave.

### Computation

```bash
INSERTIONS=$(git diff --shortstat "$WAVE_START_REF" "$WAVE_END_REF" | grep -oE '[0-9]+ insertion' | awk '{print $1}')
DELETIONS=$(git diff --shortstat "$WAVE_START_REF" "$WAVE_END_REF" | grep -oE '[0-9]+ deletion' | awk '{print $1}')
WAVE_DIFF_SIZE=$((${INSERTIONS:-0} + ${DELETIONS:-0}))
PEAK_DIFF_SIZE=$(jq -s 'map(.diff_size) | max' <<< "$WAVE_HISTORY_JSON" | tr -d '\r')
SD_VALUE=$(echo "scale=3; $WAVE_DIFF_SIZE / $PEAK_DIFF_SIZE" | bc)
```

### Live monitor input (`scripts/lib/convergence-monitor.mjs`)

`shrinking_diff` compares `files_changed` across consecutive `orchestrator.wave.completed` records. Emitted by `hooks/post-tool-batch-wave-signal.mjs` (#980) at each N→N+1 transition:

- `files_changed` — deduplicated count of `git diff --name-only <wave_start_sha>` ∪ `git ls-files --others --exclude-standard` (working tree, not `<sha>..HEAD`, because commits happen at session close).
- `files_changed_source: 'worktree-vs-wave-start-sha'`, with `wave_start_sha` persisted in `.orchestrator/current-session.json`.

**Absent is `null`, never `0`.** Any git failure, 1.5 s timeout, missing `wave_start_sha`, the final wave from `hooks/on-session-end.mjs`, or an injected `wave_signal` omits both keys and skips `shrinking_diff`.

### Thresholds & Trend

- `> 1.0`: larger than peak (churn alert) · `0.6–1.0`: active · `0.15–0.6`: shrinking · `0.0–0.15`: plateau.
- `improving`: `< 0.6` and lower than prior wave · `plateau`: within ±15% for 2+ waves · `regressing`: above prior wave.
- `SD_confidence = min(1.0, completed_waves / 3)`.

### False Positives

- **Refactor waves** (moves/renames): discount diff size by 40% when renames/deletions dominate.
- **Test-only waves:** cross-check with Signal 2 (PR).
- **Large-diff plateau:** means oscillation, not convergence; cross-check Velocity before `STOP`.

## Signal 2: Pass-Rate Plateau (PR)

Measures whether test pass-rate has stabilized.

### Computation

```bash
PASS_RATES=$(jq -s --arg session "$SESSION_START_REF" '
  [.[] | select(.session_start_ref == $session and .event_type == "quality.incremental")
       | (.test.passed // 0) / ((.test.total // 1) | if . == 0 then 1 else . end)]
' .orchestrator/metrics/events.jsonl)
PR_VALUE=$(echo "$PASS_RATES" | jq 'last' | tr -d '\r')
PR_PRIOR=$(echo "$PASS_RATES" | jq '.[length - 2] // 0' | tr -d '\r')
```

If `quality.incremental` events are absent, set `PR_confidence = 0.0` and trend = `plateau` (neutral).

### Live monitor input (`scripts/lib/convergence-monitor.mjs`)

`pass_rate_plateau` reads `orchestrator.quality_gate.passed` / `.failed` records carrying **both** `wave_number` and a well-formed `counts` object (`counts.passed`, `counts.failed`), firing when two consecutive waves report the same pass count. Flat `test.passed` has 0 producers and stays alias-only.

**Type-and-shape gate (#966):** session-level gate runs (no `wave_number`) must stay excluded so they never instantiate a `WaveSummary` and burn once-per-wave emit keys before the real wave record arrives.

### Thresholds & Trend

- `>= 0.95`: target zone · `0.90–0.95`: acceptable if improving · `< 0.90`: ceiling if flat · `Δ > +0.05`: continue · `Δ < -0.03`: investigate.
- `improving`: `PR_VALUE > PR_PRIOR + 0.02` · `plateau`: within ±0.02 for 2+ waves · `regressing`: `PR_VALUE < PR_PRIOR - 0.03`.
- `PR_confidence = min(1.0, quality_events_count / 2)`.

### False Positives

- **New tests added mid-loop:** `test.total` rises while `test.passed` holds steady — not a regression.
- **Flaky tests:** alternating values (e.g. `0.97 / 0.94 / 0.97`) → classify as plateau at the higher value with note `flaky-tests-suspected`.
- **Missing test runner:** neutral (`confidence: 0.0`), never block.

## Signal 3: Velocity (VEL)

Measures commits and changed lines per wave. Declining velocity near completion is normal; zero velocity for 2+ waves is a stall.

### Computation

```bash
VEL_COMMITS=$(git rev-list --count "$WAVE_START_REF".."$WAVE_END_REF")
VEL_LINES=$(git diff --shortstat "$WAVE_START_REF" "$WAVE_END_REF" | awk '{gsub(/[^0-9 ]/,"",$0); print $1+$3}')
```

### Live monitor input (`scripts/lib/convergence-monitor.mjs`)

`velocity_drop` counts one `orchestrator.agent.stopped` record per dispatched agent (wave from `wave` or `wave_number`) and fires when the later wave stopped fewer agents.

- **Bimodal filter (#939/#949, #1379 P10):** count only records with a **non-empty `agent` field**. Without it, phantom coordinator stops inflate counts ~10.5× (measured 2026-09-18: 5,930 of 6,553 wave-scoped stops had no `agent`, 90.5%).
- **Ledger reading (#1401):** always read rotated ledgers through `readEventsWithRotations(repoRoot, opts)` in `scripts/lib/events.mjs` — never `cat` rotation files. It returns active + `_archive/events-<firstTs>_<lastTs>.jsonl` archives in order, counts `malformed_lines`, and reports missing archives in `gaps` with `complete: false`. Always inspect `gaps` when re-measuring (archives deleted before #1401 left no tombstone and cannot be detected).

```bash
node --input-type=module -e '
import { readEventsWithRotations } from "./scripts/lib/events.mjs";
const r = readEventsWithRotations(process.cwd());
console.error(JSON.stringify({ gaps: r.gaps, malformed_lines: r.malformed_lines, complete: r.complete }));
for (const e of r.events) process.stdout.write(JSON.stringify(e) + "\n");
' | jq -s '{
  total_stopped:       [.[]|select(.event=="orchestrator.agent.stopped")]|length,
  with_wave:           [.[]|select(.event=="orchestrator.agent.stopped" and ((.wave//.wave_number)!=null))]|length,
  with_wave_no_agent:  [.[]|select(.event=="orchestrator.agent.stopped" and ((.wave//.wave_number)!=null) and ((.agent//"")==""))]|length,
  with_wave_and_agent: [.[]|select(.event=="orchestrator.agent.stopped" and ((.wave//.wave_number)!=null) and ((.agent//"")!=""))]|length }'
```

### Thresholds & Trend

- `VEL_COMMITS = 0, VEL_LINES < 5`: stall · `VEL_LINES < 20` declining: wind-down · rising velocity: scope expansion or churn.
- `improving`: `VEL_LINES` up > 20% for 2+ waves · `plateau`: `0` commits and `< 5` lines · `regressing`: monotonically declining.
- `VEL_confidence = min(1.0, completed_waves / 2)`.

### False Positives

- **Finalization waves** (chore/docs commits only): classify as `plateau`.
- **Empty waves:** hard stall, not convergence — cross-check PR.
- **Large refactor waves:** high VEL + high SD → `INVESTIGATE`.

## Composite Confidence & Event Schema

`composite_confidence = (SD_confidence + PR_confidence + VEL_confidence) / 3`. Below `0.5`, downgrade `STOP` and `INVESTIGATE` to `CONTINUE` and surface `low_confidence`.

Write one record per Phase 2 run to `.orchestrator/metrics/events.jsonl`:

```json
{
  "schema_version": 1,
  "ts": "<ISO 8601 UTC>",
  "session_start_ref": "<git SHA>",
  "wave_number": 3,
  "event_type": "convergence.checkpoint",
  "verdict": "CONTINUE",
  "signals": {
    "shrinking_diff": { "trend": "improving", "value": 0.42, "confidence": 0.67 },
    "pass_rate":      { "trend": "plateau",   "value": 0.97, "confidence": 1.0  },
    "velocity":       { "trend": "regressing","value": 48,   "confidence": 1.0  }
  },
  "composite_confidence": 0.89,
  "low_confidence": [],
  "notes": []
}
```

## See Also

`skills/convergence-monitoring/SKILL.md` · `skills/wave-executor/wave-loop.md`
