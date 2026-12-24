# Evolve — Phase 3: Analyze Mode

> Reference of the evolve skill, split out of `SKILL.md` (#1246). At the split the body was moved byte-identical; it has been edited since (#1321 — real-session filter, population rule, git-derived fragile-file method), so it is no longer verifiable against the pre-split file.
> **Sibling-file paths inside this body are relative to the parent directory, not to `references/`** — the body carries no relative markdown links, only backticked file mentions.
> **Read when `/evolve analyze` (the default mode) runs** — `../SKILL.md` Phase 2's Mode Dispatch routes here. Covers pattern extraction (9 built-in analyzer types plus `evolve.extra-sources`), deduplication, relation judgment (#1016), the AskUserQuestion confirmation gate, the archive-safe write pipeline (Step 3.5), and the C2 auto-repair feeder (Step 3.6).

## Phase 3: Analyze Mode (default)

Extract learnings from session history.

> **Vault Integration:** If `vault-integration.enabled` is `true` in Session Config, confirmed learnings are mirrored to the configured Obsidian vault after the atomic write (Step 3.5, step 9). See `docs/session-config-reference.md` for the `vault-integration` config block.

### Step 3.1: Read Session Data

- Read the entries of `.orchestrator/metrics/sessions.jsonl` (or `<state-dir>/metrics/sessions.jsonl` if the v2 path does not exist — see Phase 1.4 fallback)
- Parse each JSONL line as JSON (skip unparseable lines)
- Keep only REAL sessions: drop every `status: "abandoned"` record (the #834 close-backfill stubs) AND every `status: "closed-without-plan"` record (the #1762 placeholder `/close` writes when it finds no own STATE.md — 0 waves, 0 agents). The predicate is `isRealSession` / `filterRealSessions` in `scripts/lib/session-schema/filters.mjs:60` / `:71`. Do NOT key on `_backfill_source` — real, repaired records carry it too (#1296). The number of dropped stubs is not an abort count: a learning about abandoned work cites `node "${CLAUDE_PLUGIN_ROOT}/scripts/session-ledger-census.mjs" --json`, which separates measured empty restarts from stubs with work (#1835).
- Sort by `completed_at` descending (most recent first)
- If no real sessions remain, abort, and name what WAS dropped — `<A>` abandoned and `<C>` closed-without-plan records, counted from the same parse — instead of implying an empty ledger: "No session data available: <A> abandoned and <C> closed-without-plan records carry no wave data. A session that ends via /exit without /close, or closes without its own STATE.md, never writes a completed record. Breakdown: `node "${CLAUDE_PLUGIN_ROOT}/scripts/session-ledger-census.mjs"`" (the telemetry `reason` below is capped at 300 characters; keep the counts ahead of the variable-length plugin path, #2045). `<A>` and `<C>` count raw records; the census counts one canonical record per session id, so its `status` numbers are lower when a session id repeats in the ledger — the message points to the census for the breakdown, not for the same numbers (with `<A>` = `<C>` = 0: "No session data available. Complete at least one session before running evolve."). Measured 2026-11-11 (#2025): a Lead-led repo with 62 records held 1 completed, 23 closed-without-plan and 38 abandoned; the old message read as "no data". **Telemetry on abort (#1200, #1206):** before stopping, emit — same minimal `emit-event.mjs` call as Phase 1.2's abort, and for the same reason: this gate fires before the Step 3.5(5) `sweep-expired-learnings.mjs --prune` call exists to fold the emit into (`REASON` = the abort message just shown, with its counts):

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs" --type orchestrator.evolve.completed --payload \
    "$(node -e "process.stdout.write(JSON.stringify({aborted: 'no-session-data', reason: process.argv[1].slice(0,300), duration_ms: DURATION_MS}))" "$REASON")"
  ```

### Step 3.1b: Read Extra Sources (#638)

When `evolve.extra-sources` is configured in Session Config (default `[]` ⇒ this step is a no-op), `/evolve` consumes OUT-OF-BAND domain measurement sidecars to surface `domain-regression` or `owner-preference` learnings.

**READ-ONLY contract:** `/evolve` NEVER runs the domain measurement. The measurement (e.g. an eval-learn regression harness) runs elsewhere and writes a sidecar JSON; this step only READS that sidecar's output. Never shell out to produce the sidecar from here.

For each configured `extra-sources` entry `{path, kind, learning-type}`:

1. **Read the sidecar** at `path` (parser-validated as repo-relative, with absolute paths and `..` escape segments dropped before this step, then resolved against the repo root). If the file is missing or unreadable, **skip with a WARN** (`evolve: extra-source not found: <path>`) — do not abort the whole run.
2. **Schema-gate** the sidecar against the `kind`'s expected shape. For `kind: regression-flags` the schema is `{ flags: [ { metric, baseline, recent, delta } ] }`. If the parsed JSON does not match (missing `flags` array, or a flag missing a required field), **skip with a WARN** (`evolve: extra-source <path> failed regression-flags schema gate`) — never guess at a different shape.
   For `kind: owner-decisions` (paired only with `learning-type: owner-preference`), require the producer's unchanged JSON shape:

   ```json
   { "schema_version": 1, "erzeugt_am": "<ISO>", "seit": "<ISO|null>",
     "population": { "abschluesse_gelesen": 0, "owner_entscheide": 0, "nicht_bestimmbar": 0 },
     "muster": [ { "klasse": "<string>", "repo": "<name>", "entscheide": 0, "empfehlung_gefolgt": 0, "empfehlung_abgewichen": 0, "nicht_bestimmbar": 0, "wartezeit_median_s": 0 } ] }
   ```

   All fields are required: `schema_version` must equal `1`; `erzeugt_am` must be an ISO timestamp and `seit` an ISO timestamp or JSON `null` (the placeholder above denotes these alternatives); `population` must contain the three nonnegative integer counters; `muster` must be an array whose entries contain string `klasse` and `repo`, nonnegative integer decision counters, and a finite nonnegative numeric `wartezeit_median_s`. `klasse: ohne-klasse` is valid. Invalid JSON or any schema mismatch skips the source with a WARN (`evolve: extra-source <path> failed owner-decisions schema gate`); never rename fields or guess another shape.
3. **For `regression-flags`, emit one `domain-regression` learning candidate per flag that is PERSISTENT** — i.e. the same `metric` regressed across ≥2 consecutive sessions (cross-reference prior sessions' sidecar reads or the existing learnings store for the same `subject`). A one-off flag is noise; only a persistent regression earns a candidate.
   - `type`: `learning-type` from the entry (registered enum value `domain-regression`)
   - `subject`: the flag's `metric`
   - `insight`: a human-readable regression statement (e.g. "metric `<metric>` regressed: baseline <baseline> → recent <recent> (delta <delta>) persisting across ≥2 sessions")
   - `evidence`: `baseline → recent` (the concrete data points from the sidecar)
   - `confidence` / `expires_at`: derived via the existing confidence + decay infrastructure (Step 3.5), exactly as for the built-in learning types. `domain-regression` carries a 60-day TTL (`LEARNING_TTL_DAYS`).
   **For `owner-decisions`, emit one `owner-preference` candidate per qualifying `muster` entry:** let `y = empfehlung_gefolgt + empfehlung_abgewichen` and `x = empfehlung_abgewichen`; require `y >= 10` and `x / y >= 0.30`. Never count `nicht_bestimmbar` toward the determinable population or use `entscheide` as the denominator. This threshold replaces the regression persistence criterion for this kind.
   - `type`: `owner-preference`
   - `subject`: `<klasse>-<repo>` (use a hyphen so the Vault slug retains both class and repo)
   - `insight`: "Bei <klasse> in <repo> wich der Owner in x von y bestimmbaren Entscheiden von der Empfehlung ab" (substitute the class, repo, and concrete `x` / `y` counts)
   - `evidence`: all pattern numbers (`entscheide`, `empfehlung_gefolgt`, `empfehlung_abgewichen`, `nicht_bestimmbar`, `wartezeit_median_s`), the determinable count and deviation rate, plus the full `population` and `erzeugt_am` from the sidecar
   - `confidence` / `expires_at`: the existing infrastructure in Step 3.5; TTL is 60 days, as for `domain-regression`; this type is not agent-proposable.

   The export is cumulative: unchanged `y` and `x` counters for a pattern in a subsequent `/evolve` run are not new evidence and must not increase confidence, even when `erzeugt_am` changes. Compare these counters with the existing learning evidence before applying any reinforcement in Steps 3.3 or 3.5.

   An `owner-preference` learning is only a recommendation for future recommendation logic and never an authorization or a change to any approval requirement.
4. Candidates flow into the SAME Step 3.4 AskUserQuestion confirmation + Step 3.5 write path as the built-in learning types — there is no separate write path.

### Step 3.2: Pattern Extraction

For each of the 9 built-in analyzer learning types, apply these heuristics.

**Session evidence (#2437).** Keep the Step 3.1 ledger path as `sessionsPath`. For each mechanical
finding, collect `supportingSessionIds` from the exact records that demonstrate that pattern.
For example, include a session with the matching stagnation pair once, even if it recurred in
several waves. Exclude unrelated records in the sample, ambiguous time windows, and aggregate
counts without attributable sessions. Use `[]` when no session can be identified. Neither the
operator's approval nor the current analysis run provides evidence on its own.

**Population rule (every analyzer, #1321):** work only on the real sessions from Step 3.1. Every learning candidate's `evidence` states the population it was drawn from as `n=<records or waves used>`. Below `n=5`, emit `evolve: WARN <type> n=<k> below min 5` instead of a learning candidate.

#### 1. fragile-file (type: `fragile-file`)

- `waves[].files_changed` is a COUNT (a number), never a list of paths — do not iterate it (#1321). File identity comes from git, the method of `skills/session-end/learning-patterns.md:13`, run per session over its commit range:
  `git log --name-only --format="" <session_start_ref>..<end_ref> | sort | uniq -c | sort -rn`
  with `<end_ref>` = the record's `end_ref` / `session_end_ref`; when neither exists use `HEAD` plus `--until=<completed_at>`. When the record carries `session_work_trees: [{tree, start_ref}]`, run the same log once per entry, each inside its own tree (`git -C <tree> log …`) with its own ref — never apply one tree's ref in another tree — and add the results to the counts. Records without `session_start_ref` fall back to `git log --name-only --format="" --since=<started_at> --until=<completed_at>`.
- **Prefer the ref range; label the fallback.** Only 26 of 201 real records carry `session_start_ref` (measured 2026-09-12), so most analyses land on the time-window fallback. That window also picks up commits a PARALLEL session made on the same branch in the same hours — it attributes foreign commits to this session. Use the ref range wherever the record has one, and mark every candidate whose evidence came from the fallback as `window: time (unattributed)` in its `evidence`.
- Flag a file changed in 3+ commits within each of at least 3 distinct sessions. Exclude `CHANGELOG.md`, `docs/`, and `package*.json`.
- For the within-session check, the population rule's `n` counts the **commits in that session's range**.
- Subject = file path (relative to project root)

#### 2. effective-sizing (type: `effective-sizing`)

- Compare `total_agents` and `total_waves` across session types
- Calculate average agents per wave for each session type. Read a wave's agent count with `waveAgentCount(wave)` (`scripts/lib/session-schema/filters.mjs`) — older records use other keys: `agent_count`, else `agents` when it is a number, else the length of `agents` when it is an array (of descriptions), else `agents_dispatched` / `dispatched`, else `agent_count_started` / `agents_started`; no key → unmeasured, skip the wave. A record with `total_waves: 0` contributes no per-wave ratio — skip it rather than divide by zero. Exclude coordinator-direct waves from the ratio with `isCoordinatorDirectWave(wave)`: `coordinator_direct: true` OR a measured count of 0 without the flag (#1652 — 222 of 238 0-agent waves in this ledger carry no flag, measured 2026-10-17; excluding only flagged waves lowered the average from 3.92 to 2.96). When a candidate reports per-role numbers, group roles by `normalizeWaveRole(role)` (case- and separator-insensitive: `Finalization`/`finalization`, `Express-Path`/`Express Path` are one role). In particular, a record whose waves are all coordinator-direct `Housekeeping` waves (predicate `isCoordinatorDirectHousekeeping` in `scripts/lib/session-schema/filters.mjs`, the session-end writer shape since #1321) contributes no per-wave ratio, same as `total_waves: 0`. Counting it would log a false 0.0 agents-per-wave observation.
- **Group by `(session_type, session_profile)` (#1247), never by `session_type` alone.** `ultradeep` is a PROFILE over `session_type: deep` (7 waves vs. deep's 4-5, STATE.md frontmatter key `session-profile` — see `scripts/lib/state-md.mjs`), not a distinct type, so a bare `session_type` grouping folds a 7-wave ultradeep session and a 5-wave deep session into the same row and silently averages their agents-per-wave numbers together.
- Subject = `sizingSubject({ session_type, session_profile })` from `scripts/lib/learnings/sizing-subject.mjs` — e.g. `deep-session-sizing` (no profile, byte-identical to the pre-#1247 literal), `deep-ultradeep-session-sizing` (profile `ultradeep`), or `feature-session-sizing`. Always derive via this helper; do not hand-concatenate the subject string.
- Insight = "Deep sessions average X agents across Y waves" or "Ultradeep sessions average X agents across Y waves" (name the profile in the insight whenever `session_profile` is present, so the two rows read as distinct sizing observations, not variants of one sentence)

#### 3. recurring-issue (type: `recurring-issue`)

- Look at `agent_summary` — if `failed` or `partial` > 0 across multiple sessions, flag
- Check wave `quality` fields — repeated failures indicate recurring issues
- Subject = issue pattern identifier (e.g., "test-failures-in-wave-execution", "lint-regressions")

#### 4. scope-guidance (type: `scope-guidance`)

- Cross-reference `effectiveness.planned_issues` vs `effectiveness.completion_rate`
- **Skip sessions that lack the `effectiveness` field** (early sessions may not have it)
- If completion_rate is consistently 1.0 with N issues, note "N issues per session works well"
- If completion_rate < 0.7, note "scope was too large"
- Subject = `optimal-scope-per-session-type`

#### 5. deviation-pattern (type: `deviation-pattern`)

> **Ownership Reference:** See `skills/_shared/state-ownership.md`. evolve has read-only access to STATE.md.

- Read `<state-dir>/STATE.md` if it exists and check `## Deviations` section
- Cross-reference with session duration vs planned waves
- Subject = pattern name (e.g., "scope-creep-in-feature-sessions", "underestimated-complexity")

#### 6. stagnation-class-frequency (type: `stagnation-class-frequency`)

- Read `stagnation_events` from the most recent 5 sessions in `sessions.jsonl` (skip sessions lacking the field — they predate #84).
- For each `(file, error_class)` pair appearing in ≥2 sessions, extract a candidate:
  - Subject = `<file>:<error_class>` (e.g., `skills/wave-executor/wave-loop.md:edit-format-friction`)
  - Insight = "File <X> has <error_class> stagnation in <N> recent sessions — candidate for pre-edit grounding (#85)."
  - Evidence = "<N> sessions with stagnation_events for this file/class"
- These learnings feed #85 (pre-edit grounding injection) when it ships — high-frequency pairs trigger grounding.

#### 7. hardware-pattern (type: `hardware-pattern`)

> **v3.1.0 / Sub-Epic #160 (C2, issue #171).** Keyed on `host_class` rather than project — surfaces hardware-bound problems that affect the user across every repo on the same machine. Complements the project-keyed types above.

- Read `.orchestrator/metrics/events.jsonl` (session + wave events). A missing file produces no candidates.
- Invoke `scripts/lib/hardware-pattern-detector.mjs` → `detectHardwarePatterns({events, thresholds})`. Thresholds come from Session Config `resource-thresholds` when present, falling back to `DEFAULT_THRESHOLDS`.
- Four detection signals (aggregated per `(signal, host_class)` pair, ≥2 occurrences required):
  - **oom-kill** — `orchestrator.turn.stopped` (or its deprecated alias `orchestrator.session.stopped`, which `hooks/on-stop.mjs` still emits with `deprecated: true` until **2027-03-06**) with `exit_code: 137` or OOM-marker in `error`. Both names are accepted for the deprecation window because every OOM record already on disk carries only the legacy name; the detector's set lives in `OOM_TERMINAL_EVENTS` (`scripts/lib/hardware-pattern-detector.mjs`) and drops the alias on that date.
  - **concurrent-session-pressure** — session-start events inside a start wave: `recent_starts_count ≥ 5` foreign starts in the preceding 5 min (`DEFAULT_THRESHOLDS.startWaveMin`, mirrors `START_WAVE_MIN` in `hooks/on-session-start.mjs`). Re-aimed in #1654 off `peer_count ≥ concurrent-sessions-warn`, which held on 67.4% of M4 starts (a standing condition, HR-101). Events without a numeric `recent_starts_count` (all pre-#1650 records) are skipped, never counted. Not fed from `concurrent-sessions-warn`.
  - **disk-full** — events whose `error` matches `ENOSPC` / "no space left"
  - **thermal-throttle** — events whose `resource_snapshot.cpu_load_pct` crosses `cpu-load-max-pct`
- Each candidate is piped through `candidateToLearning()` → `validateLearning()`. Default `scope` is `private` (in-repo only). To promote to `public`, the user runs `npm run share:hw-learnings -- --promote` (C3 export). This anonymizes each `private` hardware-pattern entry, validates via the privacy contract, and appends a `public` twin to `learnings.jsonl` (original preserved). Use `--dry-run` to preview without writing.
- Subject convention: `<signal>::<host_class>` (e.g., `oom-kill::macos-arm64-m3pro`). The `::` separator avoids colliding with project-keyed subjects.
- Confidence starts at 0.5 like other learning types, but decay is slower in practice: hardware stays the same longer than code. This is an emergent property of the existing expire-after-N-days policy applied to a mostly-stable `host_class` — no special-casing needed.
- **Presentation in step 3.5** (see below): render hardware-patterns in a dedicated section titled `## Hardware Patterns (keyed on host_class)` after the project-keyed patterns. This makes the source of the learning obvious to the user at confirmation time.

#### 8. autopilot-effectiveness (type: `autopilot-effectiveness`)

> **v3.2 Autopilot / Sub-Epic #271 (issue #298).** Compares manual vs. autopilot session outcomes per mode (housekeeping, feature, deep) so the loop can learn whether walk-away runs preserve quality. Complements the project-keyed and hardware-keyed types above.

- Read `.orchestrator/metrics/autopilot.jsonl` (one record per autopilot loop run) **and** `.orchestrator/metrics/sessions.jsonl` (manual + autopilot session outcomes). Both are optional — missing files produce no candidates.
- Invoke `scripts/lib/evolve/autopilot-effectiveness.mjs` → `analyze(autopilotRuns, sessions)`. The module pairs records by `mode` and compares completion-rate, carryover-rate, kill-switch frequency, and quality-gate pass-rate between the two populations.
- **Data-gating contract:** the analyzer requires **≥20 paired manual+autopilot runs per mode** before emitting any candidates. Below that threshold the function returns `[]` (empty input contract) — evolve simply skips this type for that mode and reports nothing. This prevents premature conclusions from small samples (#297 calibration depends on the same threshold).
- Subject convention: `<mode>-manual-vs-autopilot` (e.g., `housekeeping-manual-vs-autopilot`, `feature-manual-vs-autopilot`, `deep-manual-vs-autopilot`). One subject per mode that crosses threshold.
- Insight = "Autopilot <mode> sessions complete at <X>% vs. manual <Y>% (Δ <Z>pp across N pairs)" or analogous carryover/kill-switch framing when those signals dominate.
- Confidence starts at 0.5 like other learning types; lifecycle ±0.15 / -0.20 via the existing dedupe-and-update infrastructure in Step 3.3 — no special-casing.
- Each candidate is piped through `candidateToLearning()` → `validateLearning()` exactly like the other types. Default `scope` is `private` (autopilot RUN data is per-host until the user opts in to share). (refs #298)

#### 9. autonomy-verdict (type: `autonomy-verdict`)

> **Dispatcher Autonomy / P3.5 (issue #683).** Synthesizes per-repo or per-scope autonomy readiness from autopilot run outcomes plus advisory skill-judge signals. Complements `autopilot-effectiveness`: type 8 asks whether autopilot preserves quality by mode; this type asks whether a repo/scope is ready for more dispatcher autonomy.

- Read `.orchestrator/metrics/autopilot.jsonl`, `.orchestrator/metrics/sessions.jsonl`, and `.orchestrator/metrics/skill-judgments.jsonl`. All are optional — missing files produce no candidates.
- Invoke `scripts/lib/evolve/autonomy-verdict.mjs` → `analyze(autopilotRuns, sessions, skillJudgments, { repo | scope })`. The analyzer reuses the type-8 mode rollups and combines them with counted skill-judge `applied`/`completed` signals.
- **Data-gating contract:** the analyzer requires **≥1 autopilot run and ≥1 canonical advisory skill-judge judgment** (`schema_version: 1`, `event: "judged"`, `advisory: true`) before emitting a candidate. Below that threshold it returns `[]` so `/evolve analyze` stays quiet during cold-start.
- Subject convention: `<repo-or-scope>-autonomy-readiness` (e.g., `session-orchestrator-autonomy-readiness`).
- Insight frames the readiness verdict (`ready`, `watch`, or `not-ready`), the combined score, and the signal counts. Evidence includes the normalized scope, verdict, autopilot summary, and skill-judge summary.
- Confidence is derived in the analyzer from signal volume, judge confidence, and score separation, then flows through the existing dedupe-and-update infrastructure in Step 3.3. Default `scope` is `private` because autopilot and skill-judge data are host/session-local. (refs #683)

### Step 3.2b: Zero Patterns Check

If no patterns were extracted across all built-in analyzers and configured extra sources, report: "No patterns found in session history. This can happen with very few sessions or sessions that lack detailed wave/agent data." and skip to end (do not proceed to AskUserQuestion).

### Step 3.3: Deduplicate Against Existing Learnings

For each extracted pattern, check if a learning with same `type` + `subject` already exists in `learnings.jsonl`:

- **If exists:** propose confidence update (+0.15 if confirmed by new evidence, -0.2 if contradicted)
- **If new:** propose as new learning with confidence 0.5

This match is **exact string equality on `type` + `subject`** — it is blind to two records that say the same thing in different words, and it cannot detect a contradiction at all. The `-0.2 if contradicted` branch above has therefore had no producer since it was written. Step 3.3b is that producer.

### Step 3.3b: Relation Judgment (#1016)

> **Cadence: once per candidate.** Step 3.2b's zero-patterns check and Step 3.4's single AUQ are once-per-run; Step 3.5's write is once-per-run. This step is the only per-candidate one in Phase 3 — the pool build happens once, the judgment runs for each pattern that seeds a pool.

> **Runs in `/evolve`, never in a wave.** The pool build is O(N²) over the candidate + corpus union (~13 ms at N=100 records; the viability boundary is ~N=2000). `/evolve` is operator-invoked and off the dispatch hot path — that is the whole reason this lives here and not in `skills/wave-executor/`. Do not invoke it from a wave prompt, an inter-wave checkpoint, or a hook.

Skip this step entirely when `.orchestrator/metrics/learnings.jsonl` is absent or holds fewer than 2 entries — with no corpus there is no relation to judge.

1. **Pool.** Call `buildCandidatePools(records, { now })` from `scripts/lib/learnings/candidates.mjs`, passing the union of this run's extracted candidates and the on-disk corpus. It returns `{pools, duplicates, stats}`: `duplicates` are the exact-`learning_key` groups (already certain — no judgment needed), and each `pools[]` entry is `{seed, candidates}` where `candidates[].record` is a bounded, per-seed, non-transitive neighbour set. No clustering, no transitive closure: a neighbour of a neighbour is not a neighbour.

2. **Judge, per candidate that seeds a pool.** `buildJudgmentInput({candidate, neighbours})` then `judgeCandidate(input, { judge })`, both from `scripts/lib/learnings/judgment.mjs`. `buildJudgmentInput` returns `null` for a candidate with no usable `id` — skip that candidate, do not judge it. `judge` is the injected verdict provider: on Claude Code the coordinator reads the `input` envelope and returns the JSON object its `output_contract` field describes. There is no subagent type for this — do not dispatch one (#614: a read-only agent that must write its own sidecar never fires).

3. **Apply, through the one choke point.** `applyVerdict(verdict, effects)` is the only place a judgment may become an effect. In `/evolve` every effect handler is a *proposal recorder*, never a writer: `refine` / `supersede` / `merge` record a proposed change, and `proposeContradiction` records a contradiction pair. `applyVerdict` resolves all four handlers before invoking any of them, so an unwired handler refuses the whole batch rather than applying the decisions that happened to come first.

4. **Fail closed.** `verdict.ok === false` (any of the eight failure modes — unparseable, partial, phantom_id, self_reference, empty, timeout, enum_violation, duplicate_target) means **no relation was read**, not "no relation exists". The candidate keeps its Step 3.3 exact-match verdict and nothing about it is surfaced as a relation. Never fall back to a default decision, never repair-retry a malformed verdict, and never render an unreadable judgment to the operator — surfacing a relation IS the claim, so a voided judgment must not reach the AUQ at all.

5. **Route into the existing gate.** Every surviving decision becomes an OPTION in Step 3.4's AskUserQuestion, never an action:
   - `contradict` → a contradiction pair, presented as its own category beside "duplicate". If the operator selects it, it feeds the `-0.2 if contradicted` branch in Step 3.3 above, applied by Step 3.5(3) — which deliberately does NOT reset `expires_at`.
   - `supersede` / `merge` → an omit-the-loser (or replace-both-with-one) proposal. If selected, the operator's next generation simply omits those ids and Step 3.5(5) archives them — never a hand-delete. The merged record must carry both sources' provenance in its own `evidence`.
   - `refine` → an edit proposal against the existing record's `insight` / `evidence`.
   - `skip` / `abstain` → nothing is surfaced.

**The brandmauer holds here, unchanged (#693 FA2/FA3).** The judgment computes; it never writes. Every `.claude/rules/` write and every `learnings.jsonl` write stays behind the operator's Step 3.4 selection and Step 3.5's `--prune` invocation.

**Named ceiling (revisit trigger).** A `supersede` or `merge` executed through Step 3.5(5) is tagged `_archive_reason: "superseded"` with a `_superseded_by` tombstone **only when the two records share `type` + non-empty `subject`** — that is `pruneLearnings()`'s own consolidation pass. A cross-wording pair (the exact case this step exists to find) does not share a subject, so its loser is archived `pruned` instead: still in the corpus, still resolvable by id, but the archive record does not name its replacement. Revisit when the CLI grows per-record drop routing, or when an archive audit needs to answer "what replaced this?" for cross-wording merges.

### Step 3.4: Present Findings via AskUserQuestion

Present extracted patterns to the user for confirmation. Use AskUserQuestion with `multiSelect: true`:

> On Codex CLI where AskUserQuestion is unavailable, present as a numbered Markdown list.

```
AskUserQuestion({
  questions: [{
    question: "Which of the patterns extracted from this session's history should be saved?",
    header: "Speichern?",
    options: [
      {
        label: "[type] subject",
        description: "insight | evidence: ... | confidence: 0.5 (new) or +0.15 (update)"
      },
      ...
      {
        label: "Skip all",
        description: "Do not save any learnings this time"
      }
    ],
    multiSelect: true
  }]
})
```

If user selects "Skip all" or selects nothing, abort gracefully: "No learnings saved."

### Step 3.5: Write Confirmed Learnings

Initialize the recorder once for the canonical sessions ledger before rewriting the sidecar.

```js
import { createEvidenceRecorder } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/learnings/evidence-sessions.mjs';
const recordEvidence = createEvidenceRecorder(sessionsPath);
```

It checks nominated IDs against measured sessions and counts aliases of one harness session once.
Write only the operator's confirmed selections from Step 3.4. Keep the generation check in Step 3.5(5).

1. Snapshot the store into the sidecar: `node "${CLAUDE_PLUGIN_ROOT}/scripts/sweep-expired-learnings.mjs" --prune --snapshot .orchestrator/tmp/learnings-next.jsonl`. It writes every record of `.orchestrator/metrics/learnings.jsonl` to that file behind a line-1 `{"_store_generation": "sha256:…", "_store_path": "…"}` header naming the exact store state and the store they came from. Read the SIDECAR, not the store, as your starting set — step 5 explains why. On a non-default store, pass the SAME `--file` / `--archive` here as to the step-5 apply: the apply refuses (exit `1`) a sidecar snapshotted from another store. A store holding a malformed (unparseable) line does NOT stop the snapshot: it prints a stderr WARN naming the line numbers and adds a `malformed` count to its summary. The sidecar carries records only, and the step-5 apply keeps the store's malformed lines verbatim at the end of the rewrite, never archived — report the count to the operator; never hand-edit the store to remove them. The one sanctioned repair is `node "${CLAUDE_PLUGIN_ROOT}/scripts/sweep-expired-learnings.mjs" --drop-malformed --line N [--line M …]`: a dry run by default, printing each line's preview, any readable record it still carries (`bom` / `embedded_record`) and the store generation; only after the operator confirmed those previews, `--drop-malformed --line N --apply --generation <TOKEN> --repo-root "$(pwd)"` removes the lines (backup `<stem>.pre-drop-malformed.jsonl.bak-<ISO>` beside the store). A line still holding a readable record needs `--accept-embedded`; a store that changed since the dry run exits `3`. If the snapshot holds zero records, check `<state-dir>/metrics/learnings.jsonl` as a legacy fallback and add its records below line 1; they are migrated to the v2 path on write (step 5).
2. Apply confidence updates for confirmed existing learnings:
   - For an existing record with `evidence_sessions`, call
     `const { learning, added } = recordEvidence(existing, { supportingSessionIds })`.
     Use the returned `learning` in the sidecar. If `added === 0`, skip the boost and expiry
     reset and exclude it from the reinforced count. Repeating the same evidence adds nothing.
     For manual and legacy records without this field, leave it absent and keep the existing
     confirmation procedure. Never add a confirmation for a contradiction.
   - Increment confidence by +0.15
   - Cap at 1.0
   - Reset `expires_at` using `deriveExpiresAt(now, type)` unless the candidate supplies a more specific expiry
3. Apply confidence decrements for contradicted learnings (-0.2) — do NOT reset `expires_at` for contradicted learnings (let them decay naturally)
4. Append new learnings with the **canonical schema_version:1 shape** — every field is required (#303):
   - `schema_version`: **1** (integer, ALWAYS — never omit)
   - `id`: UUID v4 string generated via `node -e "const {randomUUID}=require('crypto');process.stdout.write(randomUUID())"` or `uuidgen | tr '[:upper:]' '[:lower:]'`. MUST be a non-empty UUID string. **Never omit** — missing `id` causes 100% mirror-skip (#303).
   - `type`: one of `fragile-file`, `effective-sizing`, `recurring-issue`, `scope-guidance`, `deviation-pattern`, `stagnation-class-frequency`, `hardware-pattern`, `autopilot-effectiveness`, `autonomy-verdict`, `domain-regression`, `owner-preference` (#638 — only when sourced from `evolve.extra-sources`, see Step 3.1b)
   - `subject`: the pattern subject
   - `insight`: human-readable description of the pattern. **MUST be `insight`** — do NOT use `description` or `recommendation` (legacy alias keys that vault-mirror cannot read; see #303).
   - `evidence`: specific data points that support the pattern
   - For a **new mechanical finding** only, append the complete record returned by
     `recordEvidence(candidate, { newMechanical: true, supportingSessionIds }).learning`.
     This sets `evidence_sessions` even when empty. Keep the record in the store while it
     has fewer than three distinct confirmations so a later analysis can reinforce it.
     Omit the field for a manually authored entry. Never copy `source_session` into it.
   - `confidence`: use the candidate's derived confidence when supplied (e.g., `autonomy-verdict`); otherwise 0.5 for new learnings
   - `source_session`: **non-empty kebab-slug string** identifying the session from which the pattern was extracted (e.g. `main-2026-04-27-1942`). MUST be a string — never an object, array, number, or null. If multiple sessions contributed, use the earliest. If unknown, use `"unknown"` (the string). **Never** pass `String(<object>)` — that yields `"[object Object]"` and breaks the YAML mirror downstream (#307). Optional pre-write validation: `jq -e 'select(.source_session | type == "string" and length > 2)'`.
   - `created_at`: current ISO 8601 date
   - `expires_at`: preserve the candidate's derived expiry when supplied; otherwise derive from `LEARNING_TTL_DAYS[type]` via `deriveExpiresAt()` (falling back to the schema default) rather than hard-coding a 30-day horizon
   - `file_paths` (optional): repo-relative path(s) scoping the learning to specific files/directories. Required for a learning to ever become `/reconcile`-eligible (issue #900; see `docs/rule-authoring.md` § "Learning Type-Taxonomy, TTL & Provenance Standard"). For a `fragile-file` candidate, `file_paths: [subject]` is mechanically derivable — `subject` already IS the file path.
5. **Write the next generation through the archive-safe pipeline — NEVER a `>` redirect (#1017).**

   Steps 6–8 (prune, consolidate, rewrite) are **not prose you execute by hand**. They are
   `pruneLearnings()` in `scripts/lib/learnings/expiry-sweep.mjs`, the same module (and the same
   crash-safe ordering, KEEP-batch probe, and `.bak-<ISO>` snapshot) the expiry sweep uses. Until
   #1017, this step said "write entire result back with `>`" — with no archive append at all, which
   deleted 11 of 13 `learning-id` provenance targets referenced by rendered `.claude/rules/*.md`.
   Do not hand-roll a `jq | ... > learnings.jsonl` pass; it bypasses every #721 safety net.

   Turn the step-1 sidecar `.orchestrator/tmp/learnings-next.jsonl` into the full
   next-generation entry set (existing entries **with** the step-2/3 confidence updates,
   **plus** the step-4 new learnings) **via the Write or Edit tool** (not a shell `>` redirect —
   the destructive-command guard blocks it), **keeping line 1, the `_store_generation` header,
   unchanged and first**. The sidecar lives under `.orchestrator/tmp/`, never
   `.orchestrator/metrics/`, because `tmp/` is outside
   the ledger guard's `ledger-delete-protected` denylist — a metrics-dir sidecar made the
   cleanup `rm` below a blocked command (#1453).

   **Snapshot → token → apply refuses on drift (#1486).** Minutes pass between step 1 and the
   call below, and a peer session may append to the store meanwhile. Such a record is on disk
   but absent from your sidecar, so the prune would archive it `pruned` — a delete nobody
   decided, which the store lock cannot prevent because your read happened before it, in
   another process. So the prune re-reads the store under its lock and compares that
   generation with the header: any difference writes nothing and exits `3`. A sidecar without
   the header exits `1` — the header is mandatory, never optional. Then invoke the
   `--prune` subcommand of the sweep CLI. **This call is also `/evolve`'s ONLY
   `orchestrator.evolve.completed` success emit (#1206)** — export `N` (Step 3.5(4)'s
   new-learnings count), `M` (Step 3.5(2)'s reinforced-existing count) and `DURATION_MS`
   (elapsed ms since the Phase 1 marker) as real shell variables before running this line;
   `${N:-0}`-style expansion means an un-exported variable degrades to a safe `0` rather than
   an argument error:

   ```bash
   NEXT=".orchestrator/tmp/learnings-next.jsonl"   # written by the step above
   node "${CLAUDE_PLUGIN_ROOT}/scripts/sweep-expired-learnings.mjs" --prune --apply --json --entries "$NEXT" \
     --appended "${N:-0}" --boosted "${M:-0}" --duration-ms "${DURATION_MS:-0}" \
     --repo-root "$(pwd)" && rm -f "$NEXT"
   ```

   `--file` / `--archive` default to the canonical store + archive paths — pass them only when
   operating on a non-default pair, and then pass the same pair to the step-1 `--snapshot` too.
   The command prints ONE JSON line; capture it as `$PRUNE` and
   report its `{scanned, kept, archived, byReason}` in the final summary — `$PRUNE.archived` is
   also the `pruned` counter the emit above just wrote, so there is nothing left to compute for
   the telemetry after this line. Preview first with `--prune --dry-run --json` (same counts,
   zero writes, **no telemetry emit** — dry-run never claims a completed run) whenever the next
   generation was hand-assembled.

   > **This step is `/evolve`'s only store-write path, and (since #1206) its only
   > `orchestrator.evolve.completed` success emit.** Until #1017 the store write lived here as
   > an inline `node --input-type=module -e` block, and until #1206 the telemetry emit was a
   > SEPARATE `emit-event.mjs` call further down this file — both were a mechanism hiding inside
   > prose: no `--help`, no exit-code contract, no test, and (for the emit) forgettable
   > independently of the write it reported on. Do not re-inline either, and do not hand-roll a
   > `jq | ... > learnings.jsonl` pass — that bypasses every #721 safety net.

   **Exit codes are the no-op rule.** `0` = applied (or a clean no-op). On `1` and `2`, surface
   the error and stop. `1` = input error: the sidecar is absent, carries a malformed line, holds
   no records, lacks its line-1 `_store_generation` header, or was snapshotted from another store
   than this call's `--file` — the store and the archive were **not touched**. `2` = the prune
   itself failed inside the lib. `3` =
   `store-generation-mismatch`: the store changed after step 1 and nothing was written. This one
   is a retry, not a stop: snapshot into a FRESH path
   (`--prune --snapshot .orchestrator/tmp/learnings-next-retry.jsonl`, with the same `--file` /
   `--archive` as the apply), re-apply this run's
   decisions to the records in THAT file — they now include the peer's change — and run the block
   above with its `NEXT` set to the fresh path. Retry once: a second consecutive `3` means the
   store keeps moving under you — stop and report it. Never move the fresh header onto the old
   sidecar's records: they lack exactly the peer change the header exists to protect, so the
   prune would archive it `pruned` (the error prints no token for that reason). On every exit,
   never retry with a shell rewrite and never delete `$NEXT` — the `&&` above withholds the `rm`,
   so the assembled generation survives as the record of this run's decisions.

   `pruneLearnings()` — the function the subcommand calls — performs steps 6 + 7 + 8 mechanically
   and archives **every** record that
   leaves the store, tagged with `_archived_at` + an `_archive_reason` from the closed enum
   `expired | pruned | superseded | merged`:

   - **6. Prune** — `expires_at` < now → `expired`; `confidence <= 0.0` → `pruned`.
   - **7. Consolidate duplicates (NULL-SUBJECT SAFE)** — for the same `type` and non-empty
     trimmed `subject`, first keep one version per learning ID. Then separate pending findings
     from those that pass the session evidence check. Both steps prefer the highest confidence,
     retaining the first match on ties. Archive each loser as `superseded` with a
     `_superseded_by: <winning id>` tombstone. Entries with null/empty/missing `subject` are NEVER
     collapsed — each is keyed by its unique `id` and always preserved (issue #284).
   - **8. Rewrite** — via `rewriteLearnings()`: full schema validation, a `.bak-<ISO>` snapshot
     (keep-3 rotation), then an atomic tmp+rename. Any id you drop from the temp sidecar without
     an explicit reason is archived `pruned` automatically — the store can no longer lose a record
     silently, whatever the next generation omits.

   No `graceDays` here, deliberately: `/evolve` re-stamps `expires_at` on every reinforced learning
   in steps 2–3 of THIS run, strictly before the prune, so an entry still expired at prune time is
   one the analyzer just declined to reinforce. (The sweep's 14-day grace exists to protect entries
   from being archived *before* that reinforcement pass runs — a hazard that cannot occur here.)

   Report the returned `{scanned, kept, archived, byReason}` alongside the counts in the final
   summary line. On a non-zero exit, do NOT retry with a shell rewrite — surface the error. The
   old "read back the first line to confirm valid JSON" check is redundant here: `rewriteLearnings()`
   round-trip-validates EVERY line before any byte reaches disk (#662), and the `malformed` guard
   above rejects an unparseable sidecar before the store is touched at all.
6. **Vault mirror (conditional):** Check `$CONFIG."vault-integration".enabled` via jq. If `$CONFIG."vault-integration"."host-override"` is set and the integration is off (`enabled` is `false` or `mode` is `off`), report `vault-mirror: bewusst aus auf diesem Host (<host-override>)` and skip this step — the host switched it off on purpose (SO#1448), so this is never a failure, even when the committed mode is `strict`. Otherwise, if the field is missing or `false`, skip this step entirely — skill behavior is unchanged.

   If `enabled` is `true`:

   a. Check `$CONFIG."vault-integration".mode`. If `mode` is `off`, skip the mirror invocation (treat as disabled). If `mode` is absent, default to `warn`.

   b. Resolve the vault directory: use `$CONFIG."vault-integration"."vault-dir"` if non-null, otherwise fall back to the `$VAULT_DIR` environment variable. If neither is set, emit a warning and skip. Report `vault-dir=<path> (Quelle: <source>)`, where `<source>` is `$CONFIG."vault-integration"."vault-dir-source"` (`env`, `match`, `owner`, `committed`), or `env VAULT_DIR` when the fallback was used.

   c. Invoke the mirror script from the repo root, by its plugin path — `--repo-root "$PWD"` plus an absolute `--source` make the vault namespace this repo's identity, and a ledger from a different repo is refused (exit 2, `source-repo-mismatch`, #1503) instead of overwriting another project's notes. Derive a synthetic `EVOLVE_SESSION_ID` so the vault-mirror auto-commit phase (#31) produces a traceable commit subject (`chore(vault): mirror evolve-<date> — N learnings + 0 sessions`). Pass `--vault-name` when `vault-integration.vault-name` is set in Session Config:
      ```bash
      EVOLVE_SESSION_ID="evolve-$(date -u +%Y-%m-%d-%H%M)"
      EVOLVE_VAULT_NAME=$(echo "$CONFIG" | jq -r '."vault-integration"."vault-name" // empty' | tr -d '\r')
      node "${CLAUDE_PLUGIN_ROOT}/scripts/vault-mirror.mjs" \
        --vault-dir "<vault-dir>" \
        --repo-root "$PWD" \
        --source "$PWD/.orchestrator/metrics/learnings.jsonl" \
        --kind learning \
        --session-id "$EVOLVE_SESSION_ID" \
        ${EVOLVE_VAULT_NAME:+--vault-name "$EVOLVE_VAULT_NAME"}
      ```

   d. Handle the exit code according to `mode`:
      - `warn` (default): on non-zero exit, surface a warning in evolve output (e.g. "Warning: vault mirror failed — learnings saved locally but not mirrored.") but do NOT fail the skill.
      - `strict`: on non-zero exit, fail the skill immediately and report the error to the user.

   e. On success (exit 0), report: "Mirrored N learnings to `<vault-dir>/40-learnings/`."

Report: "Saved N new learnings, updated M existing. Total active: K."

**Telemetry (#1200, #1206):** already emitted by `scripts/sweep-expired-learnings.mjs --prune`
at Step 3.5(5) above — no separate action here. `appended`/`boosted`/`duration_ms` are whatever
`$N`/`$M`/`$DURATION_MS` carried into that call, and `pruned` is `$PRUNE.archived` (the sweep
CLI's own returned total). `promoted` is always `0` from THIS call site: promotion to `public`
scope is the separate `npm run share:hw-learnings -- --promote` CLI, never invoked by
`/evolve analyze` itself — see `docs/events-schema.md`.

### Step 3.6: C2 Auto-Repair Feeder (opt-in — #647)

> **Default OFF (advisory-only).** With no `skill-evolution:` block in Session Config, this step surfaces repair candidates as ADVICE only — it applies nothing and opens no MR. This mirrors the opt-in precedent of `slopcheck` (#520) and `verification-auto-fix` (#521): the engine is dark unless explicitly enabled.

After confirmed learnings are written (Step 3.5), the actionable subset can feed the C2 tiered auto-repair engine (Epic #643 / issue #647). This is a pointer section — the modules own the logic; do not duplicate it here.

**`skill-evolution:` is a DISTINCT sibling of the pre-existing `evolve:` block.** `evolve:` (`extra-sources`) tunes learning EXTRACTION (Step 3.1b); `skill-evolution:` tunes repair AUTONOMY. They are parsed by different modules and never share keys — do not conflate them. The `skill-evolution:` block is parsed by `scripts/lib/config/skill-evolution.mjs` (`_parseSkillEvolution`) and surfaced at `$CONFIG['skill-evolution']` (wired in `scripts/lib/config.mjs`). Shape: `{ autonomy: 'off'|'advisory'|'autonomous-gated', 'evidence-floor': number, judge: boolean }`, default `autonomy: 'off'`. Do NOT add `skill-evolution:` as a column-0 key to any consolidated Session Config parity block — it is a standalone top-level block (claude-md-drift-check Check-6 enforces parity only on the `## Session Config` keys).

**Candidate intake.** Pass the post-Step-3.5 learnings (and, when available, the `claude-md-drift-check` result) to `extractCandidates({ learnings, driftResult, evidenceFloor: $CONFIG['skill-evolution']['evidence-floor'], now })` from `scripts/lib/skill-evolution/candidate-intake.mjs`. It is a pure transform — only actionable, non-expired learnings whose `confidence ≥ evidence-floor` AND whose insight is prescriptive AND resolves to a repo-relative path become `RepairCandidate`s.

**Gate per artifact type.** Each candidate's `target_path` is classified by `classifyTarget(target_path, { repoRoot })` from `scripts/lib/skill-evolution/blast-radius-classifier.mjs` (the heart of the design; path-traversal-safe, fail-closed):

| Target type | Gate | Posture |
|---|---|---|
| plugin-skill (`skills/…`) | none | **always-mr** — never autonomous |
| local-skill (`.claude/skills/…`) | none | **always-mr** — never autonomous |
| local-config (ROOT `CLAUDE.md` / `AGENTS.md` Session Config) | config-validation | **autonomous-gated** |
| anything else | none | always-mr (fail-closed) |

Only ROOT-instruction Session Config edits are eligible for autonomous apply, and only when ALL of: `runConfigValidationGate({ repoRoot })` (`scripts/lib/skill-evolution/config-validation-gate.mjs`) is GREEN (parse-config + config-schema + claude-md-drift-check) **AND** `evidence ≥ evidence-floor` **AND** `autonomy: autonomous-gated`. Skill repairs are MR-only by construction.

A repair needs a target file and replacement content. If either is missing or the target has uncommitted changes, the MR opener returns advice without creating a branch. Otherwise it commits in a temporary worktree, checks for owner leakage, runs slopcheck for added packages and pushes before opening a draft. It removes the worktree on exit.

**Invocation contract (this foundation slice = ADVISORY surfacing).** The single orchestrator that ties intake → classify → gate → route → stamp together is `runRepairEngine({ repoRoot, config, learnings, driftResult, dryRun })` from `scripts/lib/skill-evolution/engine.mjs` — it returns `{ outcomes, summary }` and applies the full gate-per-artifact-type decision matrix internally (`autonomy: off` ⇒ every outcome is advisory-only). In the default/advisory posture, `/evolve` SURFACES candidates and their classification only — it does not apply or open MRs. Apply is gated on the config-validation gate above; MR-opening (`openRepairMr({ candidate, diff, repoRoot, dryRun })` from `scripts/lib/skill-evolution/mr-opener.mjs`) is gated on `autonomy != off`. Candidate de-dup / `processed_at` lifecycle is owned by `scripts/lib/skill-evolution/idempotency.mjs`. When `autonomy: off` (default), report the surfaced candidates as advice and stop.
