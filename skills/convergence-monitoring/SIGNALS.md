# Convergence-Monitoring — Signal Reference

Companion to `SKILL.md`. Defines each signal precisely: how to compute it, what threshold
means what, and what false positives look like. Consume this when implementing callers or
debugging unexpected verdicts.

---

## Signal 1: Shrinking Diff (SD)

**What it measures:** Is the volume of change still decreasing wave-over-wave?

A well-converging loop should produce progressively smaller diffs — large changes early
(scaffold, core logic), shrinking to fixes and polish, approaching zero at completion.

### Computation

```bash
# For wave N (run after wave completes):
WAVE_START_REF="<git SHA of wave N start>"
WAVE_END_REF="<git SHA of wave N end>"

# Lines added in this wave (insertions only — deletions tracked separately)
INSERTIONS=$(git diff --shortstat "$WAVE_START_REF" "$WAVE_END_REF" \
  | grep -oE '[0-9]+ insertion' | awk '{print $1}')
DELETIONS=$(git diff --shortstat "$WAVE_START_REF" "$WAVE_END_REF" \
  | grep -oE '[0-9]+ deletion' | awk '{print $1}')
WAVE_DIFF_SIZE=$((${INSERTIONS:-0} + ${DELETIONS:-0}))

# Ratio against peak diff (peak = max diff_size across all waves in session)
PEAK_DIFF_SIZE=$(jq -s 'map(.diff_size) | max' <<< "$WAVE_HISTORY_JSON" | tr -d '\r')
SD_VALUE=$(echo "scale=3; $WAVE_DIFF_SIZE / $PEAK_DIFF_SIZE" | bc)
```

### Live monitor input (`scripts/lib/convergence-monitor.mjs`)

The `shrinking_diff` NDJSON signal compares `files_changed` across two
consecutive `orchestrator.wave.completed` records. Until 2026-09-05 **no
producer wrote that key** — 144 such records in
`.orchestrator/metrics/events.jsonl`, none carrying a measurement key, so the
signal was structurally dead. The emitter is now
`hooks/post-tool-batch-wave-signal.mjs` (#980): at an N→N+1 wave transition its
`orchestrator.wave.completed` for wave N carries

- `files_changed` — the DEDUPED count of `git diff --name-only <wave_start_sha>`
  ∪ `git ls-files --others --exclude-standard`, and
- `files_changed_source: 'worktree-vs-wave-start-sha'` — how it was measured.

`wave_start_sha` is the `git rev-parse HEAD` the same hook persists into
`.orchestrator/current-session.json` when wave N is opened. The comparison is
against the WORKING TREE, not `<sha>..HEAD`, because the coordinator commits at
session close rather than per wave.

**Both keys are optional, and absent is not zero.** Any git failure, a 1.5 s
timeout, or a missing `wave_start_sha` omits them; the monitor reads the absence
as `null` and `shrinking_diff` simply does not fire. Two records carry no
measurement by construction: the final wave's completion from
`hooks/on-session-end.mjs` (no wave-open transition ran there, so it has no
start sha) and any completion emitted from an explicit injected `wave_signal`.
The git/jq recipe above is the SKILL-level computation and is independent of the
monitor.

### Thresholds

| SD value  | Interpretation                                         |
|-----------|--------------------------------------------------------|
| > 1.0     | This wave is larger than any previous — churn alert    |
| 0.6–1.0   | Still substantial work; loop is active                 |
| 0.15–0.6  | Shrinking — healthy progression                        |
| 0.0–0.15  | Near-zero change — plateau (convergence or stall)      |

### Trend Mapping

| Condition                                              | Trend        |
|--------------------------------------------------------|--------------|
| SD_VALUE < 0.6 AND less than prior wave's value        | `improving`  |
| SD_VALUE within ±15% of prior wave for 2+ waves       | `plateau`    |
| SD_VALUE > prior wave's SD_VALUE                       | `regressing` |

### False Positives

- **Refactor-heavy waves** produce large diffs (file moves, renames) that look like
  regressions. Mitigation: if `git diff --name-only | grep -c '/dev/null'` is high
  (files deleted/renamed), discount the diff size by 40%.
- **Test-only waves** often produce large line counts with zero functional change.
  The quality-gates pass-rate signal compensates for this.
- **Plateau at large diff** does NOT mean convergence — it means oscillation. Always
  cross-check velocity before issuing a STOP verdict on a large-diff plateau.

### Confidence Formula

```
SD_confidence = min(1.0, completed_waves / 3)
```

Minimum 3 waves before the ratio is meaningful. Below 3 waves: `confidence < 1.0`,
verdict is downgraded per Phase 2 confidence gate.

---

## Signal 2: Pass-Rate Plateau (PR)

**What it measures:** Has the test pass-rate stabilized?

Pass-rate is the most direct quality signal. An improving trend confirms the loop is
fixing real defects. A plateau at ≥ 0.95 is the desired end-state. A plateau below
0.90 is a ceiling — the loop cannot fix what it's breaking.

### Computation

Read from `.orchestrator/metrics/events.jsonl`, filtering `event_type: quality.incremental`
for the current session:

```bash
# Extract pass-rate per wave:
PASS_RATES=$(jq -s --arg session "$SESSION_START_REF" '
  [.[] | select(.session_start_ref == $session and .event_type == "quality.incremental")
       | (.test.passed // 0) / ((.test.total // 1) | if . == 0 then 1 else . end)]
' events.jsonl)

# Latest value:
PR_VALUE=$(echo "$PASS_RATES" | jq 'last' | tr -d '\r')
# Prior value:
PR_PRIOR=$(echo "$PASS_RATES" | jq '.[length - 2] // 0' | tr -d '\r')
```

If `quality.incremental` events are absent (test runner not configured), set
`PR_confidence = 0.0` and trend = `plateau` (neutral; do not block on missing data).

### Live monitor input (`scripts/lib/convergence-monitor.mjs`)

The `pass_rate_plateau` NDJSON signal reads the **quality-gate envelope**:
`orchestrator.quality_gate.passed` / `.failed` records carrying BOTH
`wave_number` and a well-formed `counts` object. It folds `counts.passed` into
the wave's pass count (and `counts.failed` alongside it), then fires when two
consecutive waves report the identical pass count. Measured 2026-09-05: 33 such
records in `.orchestrator/metrics/events.jsonl`; the flat `test.passed` key the
reader also accepts has **0** producers and is kept only as an alias for a future
direct emitter.

The `wave_number` + `counts` pair is a type-AND-shape gate, not a prefix
widening: a session-level gate run (no `wave_number`) must stay invisible to the
monitor, because admitting it would instantiate a `WaveSummary` per gate run and
burn the once-per-wave emit keys before the real wave record arrives (#966).

### Thresholds

| PR value  | Interpretation                                             |
|-----------|------------------------------------------------------------|
| ≥ 0.95    | Target zone — loop should stop unless diff still large     |
| 0.90–0.95 | Acceptable; continue if improving                          |
| < 0.90    | Below target — investigate if no improving trend           |
| Δ > +0.05 | Large improvement — continue regardless of other signals   |
| Δ < -0.03 | Regression — issue INVESTIGATE regardless of other signals |

### Trend Mapping

| Condition                                                  | Trend        |
|------------------------------------------------------------|--------------|
| PR_VALUE > PR_PRIOR by > 0.02                              | `improving`  |
| PR_VALUE within ±0.02 of PR_PRIOR for 2+ consecutive waves | `plateau`   |
| PR_VALUE < PR_PRIOR by > 0.03                              | `regressing` |

### False Positives

- **New tests added mid-loop** temporarily lower pass-rate as they're written before
  the implementation is complete. Look for `test.total` growing while `test.passed` is
  stable — this is healthy, not a regression.
- **Flaky tests** produce oscillating pass-rate without real quality change. If pass-rate
  alternates between two values (e.g., 0.97 / 0.94 / 0.97), classify as plateau at the
  higher value and emit a `flaky-tests-suspected` note.
- **Missing test runner** produces no events; default to neutral (plateau at 1.0 with
  confidence 0.0) — never block the loop on missing instrumentation.

### Confidence Formula

```
PR_confidence = min(1.0, quality_events_count / 2)
```

Minimum 2 `quality.incremental` events in this session before the trend is meaningful.

---

## Signal 3: Velocity (VEL)

**What it measures:** Is the agent still producing commits and changes?

Declining velocity is *expected and healthy* as a loop nears completion — early waves
scaffold and wire, later waves polish and fix. Zero velocity for 2+ waves means the loop
has stopped making progress, whether or not quality gates pass.

### Computation

```bash
# Commits in this wave:
VEL_COMMITS=$(git rev-list --count "$WAVE_START_REF".."$WAVE_END_REF")

# Lines changed in this wave:
VEL_LINES=$(git diff --shortstat "$WAVE_START_REF" "$WAVE_END_REF" \
  | awk '{gsub(/[^0-9 ]/,"",$0); print $1+$3}')

# Prior wave lines (for trend):
VEL_LINES_PRIOR=<read from events.jsonl for wave N-1>
```

### Live monitor input (`scripts/lib/convergence-monitor.mjs`)

The `velocity_drop` NDJSON signal counts **one `orchestrator.agent.stopped`
record per dispatched agent** (wave read from `wave` or `wave_number`) and fires
when the later wave stopped fewer agents than the earlier one. `agent.stopped`
is the only per-agent record this repo actually emits with a wave number — but
the type is BIMODAL (#939/#949), so only records carrying a **non-empty `agent`
field** are counted; the rest are the phantom-stop class and counting them
inflated every per-wave count ~10.5x (#1379 P10).

Measured 2026-09-18 over `.orchestrator/metrics/events.jsonl` plus the legacy
`.jsonl.1` backup that then sat beside it — that backup was destroyed on
2026-09-19, so the counts below are a record, not something this repo's ledger
still reproduces.

**Read the ledger through `readEventsWithRotations(repoRoot, opts)`**
(`scripts/lib/events.mjs`), never by `cat`-ing rotation files together. It
returns the active file plus every archive in time order, counts unreadable
lines (`malformed_lines`), and — the reason it exists — reports a rotation
whose archive is no longer on disk as an entry in `gaps` with `complete:
false`, instead of silently returning a shorter history. Rotation itself no
longer writes a `.1`..`.N` ring: since #1401 it renames the active file to
`_archive/events-<firstTs>_<lastTs>.jsonl` and makes an
`orchestrator.events.rotated` record naming that archive the first line of the
new active file (`scripts/lib/events-rotation.mjs:230-258`); the reader still
reads a legacy ring left on disk by older versions
(`scripts/lib/events.mjs:512-539`).

```bash
node --input-type=module -e '
import { readEventsWithRotations } from "./scripts/lib/events.mjs";
const r = readEventsWithRotations(process.cwd());
console.error(JSON.stringify({ gaps: r.gaps, malformed_lines: r.malformed_lines, complete: r.complete }));
for (const e of r.events) process.stdout.write(JSON.stringify(e) + "\n");
' | jq -s '{
  total_stopped:      [.[]|select(.event=="orchestrator.agent.stopped")]|length,
  with_wave:          [.[]|select(.event=="orchestrator.agent.stopped" and ((.wave//.wave_number)!=null))]|length,
  with_wave_no_agent: [.[]|select(.event=="orchestrator.agent.stopped" and ((.wave//.wave_number)!=null) and ((.agent//"")==""))]|length,
  with_wave_and_agent:[.[]|select(.event=="orchestrator.agent.stopped" and ((.wave//.wave_number)!=null) and ((.agent//"")!=""))]|length }'
# 2026-09-18 (active + `.jsonl.1`):
# → { total_stopped: 16438, with_wave: 6553, with_wave_no_agent: 5930, with_wave_and_agent: 623 }
```

i.e. 5930 of 6553 wave-scoped stops (90.5%) are phantoms, against **0** records
of the `agent.dispatched` type the reader also accepts. The git-based
`VEL_COMMITS` / `VEL_LINES` recipe above is the SKILL-level computation and is
independent of the monitor.

The `console.error` line is the honesty half of the reading and belongs in every
re-measurement: a count taken from a ledger whose `gaps` is non-empty is a count
over an unknown fraction of the history. Its blind spot is bounded and named —
an archive deleted BEFORE #1401 left no tombstone and is undetectable by
construction (`scripts/lib/events.mjs:556-561`), which is exactly how the
53,896-line `.jsonl.1` vanished on 2026-09-19 without any analysis noticing.

### Thresholds

| Condition                        | Interpretation                                 |
|----------------------------------|------------------------------------------------|
| VEL_COMMITS = 0, VEL_LINES < 5  | Stall — loop made no progress this wave         |
| VEL_LINES < 20, declining       | Normal wind-down — approaching completion       |
| VEL_LINES stable (not declining) | Oscillation risk — check for churn              |
| VEL_LINES increasing             | Scope expansion or churn — flag for review      |

### Trend Mapping

| Condition                                          | Trend        |
|----------------------------------------------------|--------------|
| VEL_LINES > prior wave by > 20% for 2+ waves      | `improving`  |
| VEL_COMMITS = 0 AND VEL_LINES < 5                 | `plateau`    |
| VEL_LINES declining monotonically                  | `regressing` |

### False Positives

- **Finalization waves** (git commit, SSOT updates, CHANGELOG) produce velocity after
  an implementation plateau. This looks like `improving` but is actually loop close-out.
  If `git log --oneline | head -5` shows only chore/docs commits, classify as `plateau`.
- **Empty waves** (all agents dispatched but none committed) show zero velocity. This is
  a hard stall, not a convergence — always cross-check with PR signal.
- **Large refactor waves** appear as high velocity with SD also high — the loop is
  rewriting, not progressing. The SD + VEL combination triggers INVESTIGATE in the
  decision table.

### Confidence Formula

```
VEL_confidence = min(1.0, completed_waves / 2)
```

---

## Composite Confidence

When producing the final verdict, the composite confidence is:

```
composite_confidence = (SD_confidence + PR_confidence + VEL_confidence) / 3
```

If `composite_confidence < 0.5`:
- STOP → downgraded to CONTINUE
- INVESTIGATE → downgraded to CONTINUE

The caller must surface `low_confidence: [<signal>, ...]` in the report so the user
can decide whether to trust the CONTINUE verdict or force a decision.

---

## Event Schema (convergence.checkpoint)

Written to `.orchestrator/metrics/events.jsonl` after each Phase 2 evaluation:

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

All fields required. `notes` is a string array (empty when no anomalies detected).

---

## See Also

`skills/convergence-monitoring/SKILL.md` · `skills/wave-executor/wave-loop.md` ·
`.orchestrator/metrics/events.jsonl` schema
