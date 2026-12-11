# quality-pulse

`node scripts/quality-pulse.mjs [--json]` shows when each quality check last ran in the current checkout (its `git rev-parse --show-toplevel`, so a run from a subdirectory reads the repo's ledgers) and whether the next one is due (#2390). It only reads and never writes or emits anything. The logic lives in `scripts/lib/quality-pulse.mjs`, and the size tier in `scripts/lib/quality-pulse/tier.mjs`.

## Check kinds

| kind | counts as a run | source |
|---|---|---|
| `security-deps` | `orchestrator.security.command` with `mode` `deps` or `status` and `status` `ok` or `findings` | `events.jsonl`, including rotated archives |
| `discovery` | `selected` row for skill `discovery` | `skill-invocations.jsonl` |
| `repo-audit` | `.orchestrator/metrics/repo-audit-*.json` (`generated_at`, else the stamp in the name) or a `selected` row for skill `repo-audit`, whichever is newer | sidecars + `skill-invocations.jsonl` |
| `architecture` | `selected` row for skill `architecture` | `skill-invocations.jsonl` |
| `quality-sweep` | `orchestrator.quality_sweep.completed` (emitter: `scripts/quality-sweep-emit.mjs`, #2391) | `events.jsonl`, including rotated archives |

The following do not count as a run:
- A `/security` run whose status is `degraded` or `skipped`.
- A skill from another plugin.
- A skill whose name only resembles the check (`public-audit` is not `repo-audit`).

A skill that runs without the Skill tool leaves no row, so the pulse cannot see it.

## Output (`--json`, `schema_version: 1`)

```json
{
  "schema_version": 1,
  "measured_at": "<ISO>",
  "size_tier": "small | medium | large | null",
  "code_lines": 0,
  "size_reason": "only when size_tier is null",
  "repo_root": "<git top level of the cwd>",
  "repo_root_note": "only when git could not name the checkout; the cwd is used",
  "checks": {
    "<kind>": {
      "last_run": "<ISO> | null",
      "age_days": 0.0,
      "interval_days": 7,
      "due": true,
      "reason": "only when due is null",
      "source": "<which ledger answered>"
    }
  }
}
```

**Size tier.** It counts the tracked code lines from `git ls-files`, using the code-extension rule of `tests-src-ratio.mjs`. It leaves out `dist/`, `build/`, `vendor/`, `generated/` and `*.min.*` files. Every check uses the tier's interval:

| tier | code lines | interval |
|---|---|---|
| `small` | under 5,000 | 30 days |
| `medium` | 5,000 to 50,000 | 14 days |
| `large` | over 50,000 | 7 days |

## Three states of `due`

- `true`: the source was read in full, and it either holds no run (`last_run: null`) or its newest run is at least `interval_days` old.
- `false`: a run lies inside the interval.
- `null`: the pulse could not measure the check. `reason` says why:
  - `events-absent` or `events-unreadable`
  - `events-scan-truncated`: the 3-second budget ran out
  - `events-history-cut`: rotation pruned the archive before a run was found
  - `skill-ledger-absent` or `skill-ledger-unreadable`
  - `sidecar-dir-unreadable`
  - `size-tier-unmeasurable`: not a git repo, or git failed

A source that is missing or unreadable never yields `false`. The one exception is `repo-audit`, which has two sources: a fresh run in one readable source still yields `false`.

## Exit codes

| code | meaning |
|---|---|
| 0 | pulse printed, even when some checks are `due: null` |
| 1 | usage error (unknown argument) |
| 2 | unexpected error, no pulse printed |
