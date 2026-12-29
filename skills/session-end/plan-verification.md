# Phase 1: Plan Verification

> Sub-file of the session-end skill. Executed as the first phase of session close-out.
> For quality gates, documentation, commit, and reporting, see `SKILL.md`.

> Since the #1157 references/ split this file carries the FULL Phase 1 body (1.1 … 1.10), moved verbatim out of `SKILL.md`, which keeps a one-line stub. The pre-split duplicates of 1.1 / 1.2 / 1.3 / 1.4 / 1.6 / 1.8 that lived here — written before #769 moved carryover FILING behind the Phase 1.65 gate — were removed in favour of the moved (authoritative) text; the 1.5 and 1.7 duplicates were removed in favour of `discovery-scan.md` and `metrics-collection.md`, which the moved body points at.

### SESSION_START_REF accessor

> Referenced by Phase 3.2 (Docs Verification) and Phase 1.1a (File-Level Grounding). Canonical definition lives here.

Read `session-start-ref` from STATE.md frontmatter; it is the pinned session-start SHA and always wins. If the field is missing (older session or persistence disabled), RESOLVE the base with `resolveBaselineRange()` (`scripts/lib/vcs-repo-spec.mjs`, #1039 — preferred remote → `<R>/HEAD` → `<R>/{main,master}` → local `main`/`master`), the same chain `computeDrift()` uses. Never assume `origin/main`: in a repo whose remote is not named `origin` or whose default branch is not `main` that literal fails every diff below.

The accessor exports two variables. Consumers that DIFF use `"$SESSION_RANGE"` as one complete range — never `"$SESSION_START_REF..HEAD"`, which turned the old fallback into a TWO-dot `origin/main..HEAD` (a diff that also counts everything `main` gained since the branch point). `$SESSION_START_REF` stays the log base (`git log "$SESSION_START_REF..HEAD"`).

Replace `${CLAUDE_PLUGIN_ROOT}` with the absolute plugin root from the invoking skill in each block. A quoted here-document preserves that path literally. If Node fails, report the range as unmeasured.

```bash
IFS= read -r SESSION_RANGE_SCRIPT <<'SO_RANGE_SCRIPT'
${CLAUDE_PLUGIN_ROOT}/scripts/session-range.mjs
SO_RANGE_SCRIPT
SESSION_SPEC=$(node "$SESSION_RANGE_SCRIPT" "<state-dir>/STATE.md") || exit 1
SESSION_START_REF=${SESSION_SPEC%% *}   # log base: the pinned SHA, else the resolved base ref
SESSION_RANGE=${SESSION_SPEC#* }        # diff range: <sha>..HEAD (pinned), else <base>...HEAD
```

**Empty `$SESSION_RANGE` is an explicit skip, never "no changes".** The accessor names the reason on stderr, split by `isQueryFailure()`:
- `no-baseline-ref` — the repo genuinely has no base to measure against (no remote, no `main`/`master`). A real, benign state: report "no session range" and skip each diff-based step below.
- `unresolvable-ref` — git could not be asked (not a repo, git missing or failing). A degraded measurement: report it as such and skip; never read the empty file list as a clean session.

On either skip `$SESSION_START_REF` is empty too, so skip every LOG-based step as well: `git log --oneline "$SESSION_START_REF..HEAD"` then becomes `git log ..HEAD`, which git reads as `HEAD..HEAD` — it prints nothing and exits 0, an empty log indistinguishable from "no commits this session". The pinned value is accepted only as a hex object name (`/^[0-9a-f]{7,64}$/`), so a STATE.md value such as `--output=x` is never handed to git as an option; anything else falls through to the resolved base.

Read back the session plan that was agreed at the start. For EACH planned item:

### 1.1 Done Items
- **Verify with evidence**: read the changed files, check git diff, run relevant test
- Confirm acceptance criteria are met
- **Acceptance contract (#2468)** — resolve each session reference once from the repository root, even if several items cite it.
  1. Use only a PRD cited by this session's plan or issues, or an explicit `.orchestrator/acceptance/<id>/` reference in its plan or PRD. For the cited repository-relative path run `node "${CLAUDE_PLUGIN_ROOT}/scripts/find-acceptance-contract.mjs" --from "$prd"`. Include `--id "$id"` when the same work explicitly names the contract. Use `--id "$id"` alone only when the plan supplies just that reference. Pass literal arguments. Without a session reference, skip lookup and use Wiring below.
  2. The read-only lookup compares the latest version's JSON `source.path` and checks its recorded approval. A `none` result leaves Wiring as the proof. On `not-measured`, conflicting references, multiple possible IDs or a tool error, report the reason as unmeasured and use Wiring. A `skipped` list beside a `match` names contracts that could not be judged: quote it. Never guess an ID, approve a draft or fall back to an older approval.
  3. Only for `match`, take `id` and `version` from the result. Confirm the tracked checks were reviewed for this work. A hash cannot authenticate approval. Check that `node "${CLAUDE_PLUGIN_ROOT}/scripts/acceptance-contract.mjs" status --id "$id" --json` still reports the same approved version and full SHA-256. Its `drift` list names criteria the PRD has changed since approval (`null`: not measured): report each one, `MET` does not cover it. If review or identity is uncertain, report it as unmeasured and use Wiring.
  4. Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/acceptance-contract.mjs" verify --id "$id" --rev "$version"` once per matched ID in the background (`run_in_background: true`) and wait for its exit. The built-in `GATES` check can take 900 s, beyond the foreground limit of 600 s. Quote the `ACCEPTANCE <id> …` summary, the exit code and every `note:` line. The summary's hash must be the first 8 digits of the SHA-256 from step 2; another hash means another contract ran, so report it as not measured.
     - Exit 0 (`MET`) proves the required criteria as approved. A line marked `changed-since-approval` or a `note: source drift: …` stays in the report: the proof is about the older text or check.
     - Exit 3 (`NOT-MET`): read each `FAIL <criterion-id>` line by its reason.
       - `reason=spawn` or `reason=timeout`: the check never gave an answer. Report “<criterion-id> not measured (<reason>)” and use Wiring below for that item. It is neither met nor Partially Done.
       - Any other `FAIL` moves the item it covers to 1.2 Partially Done. Name the criterion ID. For a wiring row, take the issue from its line `note: <criterion-id>: current PRD issue #N`; without that line use the PRD's Issue column.
       - Report `FAIL GATES` separately. It covers no plan item. Phase 2 runs the full gate again and decides the gate result (#2486).
     - Exit 6 (`UNPROVEN`): every check passed, but each `UNPROVEN <criterion-id>` line is a check that was not seen red on a broken state. Report “<criterion-id>: oracle unproven (<reason>)” and use Wiring below for its item. The `PASS` lines still count.
     - Exit 4 (`EXTERNAL-PENDING`) means the checks passed. Open `[Abnahme]` criteria stay with 1.1b.
     - For exit 1, 2 or 5, a tool error or a missing summary line, report “acceptance contract <id> not measured (<reason>)” and use Wiring below. These outcomes never count as met.
- **Wiring (#2466):** for each `Wiring:` line of the item (plan agent spec or the issue's `- [ ] Wiring:` checklist), run `grep -nF '<anchor>' <file>` (or the line's `check:` command) and quote the hit. A miss means the item is not done. It goes to 1.2 Partially Done with the missing line named. Tick the matching checklist line in the issue only on a hit. A line that a `MET` contract run above already proved needs no second grep; quote the contract's line for it instead.
- Mark as completed
- An `[Abnahme]` issue is never a Done item, even when its implementation landed this session — it goes to 1.1b (#1678)

### 1.1a File-Level Grounding

> Gate: skip this entire sub-phase if `grounding-check: false` in Session Config (default: `true`). Informational — does NOT block the session close on its own.

Compare the files the plan said would be touched against the files actually changed in the session. Catches both **scope creep** (files changed that were not in any agent's prompt scope) and **incomplete coverage** (files in the plan that were never edited).

1. **Planned files** = union of all file paths from agent prompt scopes across all waves. Source: STATE.md Wave History, falling back to the original session plan's per-agent "Files:" specs. Glob patterns are expanded against the working tree at session-start time.
2. **Actual files** = `git diff --name-only "$SESSION_RANGE"` (accessor above: the pinned `session-start-ref`, else the resolved baseline range). Empty `$SESSION_RANGE` → skip 1.1a with the accessor's reason. **Multi-tree (#1659):** also run the command below (session id defaults to `$CLAUDE_CODE_SESSION_ID`; `--json` prints `{ trees, perTree, skipped, union, malformed }`) and add its union — files committed in the session's OTHER worktrees, recorded by `hooks/pre-bash-staging-fence.mjs` as `orchestrator.session.work_tree` events — to Actual. The own-tree `session-start-ref` range stays authoritative for the own tree; the CLI diffs each recorded tree only inside itself, never across trees. Trees it lists as skipped (stderr) were not measured: report them, do not read them as "no changes". Any HEAD move inside a recorded foreign tree after its first record (a rebase, branch switch, pull or merge, a commit by another session) makes `start_ref..HEAD` there also list files the session never touched (#1670); a tree recorded only by a commit a guard then refused has no commit of its own and shows files only after such a move: when a tree's `perTree` list holds files outside the agreed scope, check that tree's reflog (`git -C <tree> reflog -n 20`) before reporting them as unplanned work.

```bash
IFS= read -r SO_COMMIT_FILES <<'SO_SCRIPT'
${CLAUDE_PLUGIN_ROOT}/scripts/session-commit-files.mjs
SO_SCRIPT
node "$SO_COMMIT_FILES"
```

3. **Compute discrepancies:**
   - **Touched** = files in both Planned and Actual
   - **Unplanned (scope creep)** = files in Actual but not in Planned
   - **Untouched (incomplete coverage)** = files in Planned but not in Actual
4. **Noise reduction filters** (apply before reporting):
   - Test files (`*.test.*`, `*.spec.*`, `**/__tests__/**`) corresponding to a touched production file are reclassified as expected (not scope creep)
   - Generated/lock files (`pnpm-lock.yaml`, `*.lock`, `dist/**`, `node_modules/**`) are excluded from both planned and actual sets
   - The `.claude/`, `.codex/`, and `.cursor/` state directories are excluded — they are session artifacts, not code

   > **Scope-drift cross-reference:** the S2 warn-only drift tripwire (below) uses its own separately-maintained filter list — `DRIFT_EXCLUDE_PATTERNS` in `scripts/lib/scope-baseline.mjs` — and is NOT derived from the filters above. That list is the shared filter source for both sides of its ratio IN CODE: `writeBaseline()`'s denominator (`countPlannedFiles()`) and `computeDrift()`'s numerator both call the same internal `filterExcluded()` helper — the numerator additionally drops UNTRACKED paths under `.orchestrator/` (`isUntrackedRuntimeWrite()`), a rule keyed on tracked status that only the live numerator has (#894 review finding F1 — previously only the numerator was code-filtered; the denominator relied on a coordinator prose instruction to pre-filter before calling `writeBaseline()`, which is why three earlier PRD revisions shipped a tripwire that read a wrong ratio).
5. **Report** in the verification output. Also call `computeDrift({ repoRoot, threshold: 2.0 })` (`scripts/lib/scope-baseline.mjs`) and append its result — warn-only, informational, never blocks close:
   ```
   File-level grounding:
   - Planned: N files
   - Touched: N files (X% coverage)
   - Unplanned (scope creep): N files [list first 5]
   - Untouched (planned but not edited): N files [list first 5]
   - Scope drift: filesRatio X.X (Y actual / Z planned, threshold 2.0) — [breached | ok | skipped: <reason>]
   ```
   Read `skipped: unresolvable-ref` as "a git query the numerator needs failed", not only "the ref is dead": besides a `session-start-ref` lost to a rebase or force-push it also covers a checkout git cannot read, the working-tree or untracked query failing, output over 64 MiB (ENOBUFS) and the 10 s per-query timeout. Run `git rev-parse --verify <session-start-ref>` before concluding the ref is gone. `skipped: no-baseline-ref` means the repo has no base to measure against (no remotes, no `main`/`master`). A `breached` result can also be an over-report: files already dirty at session start, or a same-checkout peer's files, count as drift (see `computeDrift()`'s JSDoc).
6. **Append to session metrics** (`grounding` field in the Phase 1.7 JSONL entry):
   ```json
   "grounding": {
     "planned": N,
     "touched": N,
     "unplanned": N,
     "untouched": N
   }
   ```
   The metrics field is conditional on `grounding-check: true` — when the gate is off, omit the field entirely (do not write `null`).

### 1.1b External Acceptance (`[Abnahme]` issues, #1678)

`/plan` files every PRD § External Acceptance row as its own issue `[Abnahme] <Kriterium>` — real-world acceptance by the owner or an external oracle, which the implementation issue does not close. List the OPEN ones, separate from 1.1:

```bash
glab issue list --search "[Abnahme]" --in title --per-page 100     # GitLab (open is the default)
gh issue list --search "[Abnahme] in:title" --state open --limit 100   # GitHub
```

- **Title filter:** keep only titles that START with `[Abnahme]` — GitHub search ignores punctuation and also matches e.g. "Abnahme-Checkliste".
- **Scope:** keep only issues linked to this session's planned issues or their epic (issue links, `Epic`/`Parent` reference in the body, shared epic label). If the link is not determinable, list all open `[Abnahme]` issues and say so in the report (`scope: all open — link not determinable`).
- **Per issue:** `#<IID> <Kriterium> — owner: <from the body, else assignee, else "Owner"> — not-before: <date from the body or a label, else —>`. `/plan` writes owner, not-before, pass condition, fallback and oracle command into the body (`skills/plan/SKILL.md` § 6.1), so read the body first.
- **Closing rule:** an `[Abnahme]` issue is closed ONLY with oracle evidence in the closing comment — the command plus its result, or the owner's observation, quoted and dated. A green test alone is not enough. session-end never closes one on its own because the implementation landed, and files no carryover candidate for it (it stays open by design); it reports it in Phase 6 under **Abnahme offen**.

### 1.2 Partially Done Items
- Document what was completed and what remains
- **Do NOT file the carryover issue here (#769).** Collect a carryover **candidate** instead — append it to the in-memory candidate list that the Phase 1.65 Handover Alignment Gate consumes. The issue is filed (only if the gate confirms it) in Phase 5 Step 3. Candidate record (JS keys as `routeCandidates` / `normalizeCandidate` read them — `source-phase`→`sourcePhase`, `origin-issue`→`originIssue`; see `plan-verification.md § Candidate Record Format`):
  - `{ task: '<original task description>', sourcePhase: '1.2', originIssue: <IID or null>, priority: '<original>', bucket: 'partially-done' }`
- The eventual issue keeps the source-specific `[Carryover]` template — Title `[Carryover] <original task description>`, Labels `priority::<original>` + `status:ready`, Description = what's done / what's left / context for next session / **Revisit-Trigger** (mandatory — a concrete reopen condition; a deferral with no named trigger is not a deferral; see `skills/gitlab-ops/SKILL.md § Carryover Template`).
- Link to the original issue when applicable (record its IID as `originIssue`; a candidate with no origin issue auto-carries per the gate's routing, so nothing planned is silently forgotten).

### 1.3 Not Started Items
- Document WHY (blocked? de-scoped? out of time?)
- If no longer relevant: close the original issue with a comment explaining why. This is a **pre-gate disposition** — it files nothing and adds no candidate.
- If still relevant: **do NOT touch the original issue here.** Append a carryover candidate so the Phase 1.65 gate surfaces it — `{ task: '<item>', sourcePhase: '1.3', originIssue: <original IID>, priority: '<original>', bucket: 'not-started' }`. Phase 1.3 files no NEW `[Carryover]` issue; the candidate's disposition IS the keep-vs-carry decision on the ORIGINAL issue. If the gate carries it → ensure the original remains `status:ready`; a dropped middle-band 1.3 candidate leaves the original issue unchanged and open (no auto-close in v1).

### 1.4 Emergent Work
- Tasks that were NOT in the plan but were done (fixes, discoveries)
- **Completed emergent work** (finished, or already dispositioned into an issue): document and attribute to the relevant issues exactly as today — this path is **NOT gated**. If a completed emergent fix warrants a follow-up, it is a § 1.85 rest, not an immediate issue.
- **Unfinished / undispositioned emergent work** (at close, neither finished nor already filed as an issue): **do NOT file it here.** Append a carryover candidate — `{ task: '<emergent item>', sourcePhase: '1.4', originIssue: <IID or null>, priority: '<assessed>', bucket: 'emergent' }`. The Phase 1.65 gate decides whether it is filed; a confirmed 1.4 candidate is filed in Phase 5 Step 3 as a **normal** issue (NOT the `[Carryover]` template).

### Candidate Record Format (#769)

> Since #769, Phases 1.2 / 1.3 (still-relevant) / 1.4 (unfinished emergent) / 1.6 (SPIRAL/FAILED walk) **no longer file `[Carryover]` issues immediately** — they append **carryover candidates** to an in-memory list that the Phase 1.65 Handover Alignment Gate routes, and Phase 5 Step 3 files the gate's carry-list. The authoritative gate prose (routing, AUQ shapes, fail-open) lives in § 1.65 Handover Alignment Gate below — this subsection documents only the record shape the phases produce.

Each candidate is a plain object with these fields (JS keys are the ones `routeCandidates` / `normalizeCandidate` in `scripts/lib/handover-gate.mjs` read):

| Concept | JS key | Type | Notes |
|---|---|---|---|
| task | `task` | `string` | Task text. Missing/empty → `normalizeCandidate` flags `malformed: true` and routes it to `ask`. |
| source-phase | `sourcePhase` | `'1.2' \| '1.3' \| '1.4' \| '1.6'` | The Phase-1 bucket that emitted the candidate; used to infer `bucket` when absent. |
| origin-issue | `originIssue` | `number \| null` | Origin issue IID, or `null` when there is none. **`null` → auto-carry** (dropping a candidate with no origin issue would be real forgetting; keeps `SKILL.md` § Critical Rules intact). |
| priority | `priority` | `'critical' \| 'high' \| 'medium' \| 'low' \| null` | `critical`/`high` → auto-carry. `medium`/`low`/`null` (with an origin issue) → middle-band `ask`. |
| bucket | `bucket` | `'partially-done' \| 'not-started' \| 'emergent' \| 'spiral-failed'` | Maps 1.2→`partially-done`, 1.3→`not-started`, 1.4→`emergent`, 1.6→`spiral-failed`. `spiral-failed` → auto-carry. |

**Routing (deterministic, `routeCandidates`):** a candidate lands in `autoCarry` (non-deselectable, gate-summary only) when `priority ∈ {critical, high}` OR `bucket === 'spiral-failed'` OR `originIssue === null`; otherwise it lands in `ask` (the preselected middle-band multiSelect). SPIRAL/FAILED candidates additionally carry a non-schema `_spiral: { kind, context }` annotation on the coordinator's original object — consumed by the deferred `createSpiralCarryoverIssue` call in Phase 5 Step 3 (`routeCandidates` strips it from its normalized copies).

### 1.5 Discovery Scan (if enabled)

Read `skills/session-end/discovery-scan.md` for embedded discovery dispatch and findings triage.

### 1.6 Safety Review

> Skip if `persistence` is `false` in Session Config (STATE.md won't exist).

Review safety metrics from the session. This is informational — it does NOT block the session close.

1. Read `<state-dir>/STATE.md` to extract:
   - **Circuit breaker activations**: agents that hit maxTurns (`PARTIAL`), agents that spiraled (`SPIRAL`), agents that failed (`FAILED`)
   - **Worktree status**: which agents used worktree isolation, any fallbacks or merge conflicts
2. Read enforcement hook logs from stderr (if captured): count of scope violations blocked/warned, command violations blocked/warned
3. Summarize:
   ```
   Safety review:
   - Agents: [X] complete, [Y] partial (hit turn limit), [Z] spiral/failed
   - Enforcement: [N] scope violations, [M] command blocks
   - Isolation: [K] agents in worktrees, [J] fallbacks
   ```
4. If any agents were `SPIRAL` or `FAILED`, ensure a carryover **candidate** is collected for each (they auto-carry; filed via the Phase 1.65 gate → Phase 5 Step 3 — cross-reference with Phase 1.2)

5. **Carryover validation fallback (#261) — collect, do NOT file yet (#769):** Walk each Wave History entry in STATE.md. For every agent whose status is `SPIRAL` or `FAILED`, check whether the line ends with a `→ issue #NNN` suffix (or `→ existing #NNN`). If the suffix is absent, the auto-create call in wave-executor did not run (e.g. a consumer-project #251 V0.x.y-close incident where the session crashed before dispatch completed, or the CLI was offline at detection time). **Do NOT call `createSpiralCarryoverIssue` here** — since #769 its firing moves behind the Phase 1.65 Handover Alignment Gate so that NO `[Carryover]` issue is created before the gate. Instead append an **auto-carry** candidate (SPIRAL/FAILED is a non-deselectable auto-carry class — the gate only surfaces it in the status count, never as a deselectable option; consistent with the Critical Rule at `SKILL.md` § Critical Rules), carrying the payload the deferred `createSpiralCarryoverIssue` call will need:

   ```js
   // #769: collect, don't file. The actual createSpiralCarryoverIssue() call
   // fires in Phase 5 Step 3 (behind the gate). bucket 'spiral-failed' → auto-carry,
   // so it is ALWAYS carried; the operator never sees it as a triage option.
   // For each SPIRAL/FAILED agent missing the "→ issue #NNN" suffix:
   candidates.push({
     task: '<agent task from Wave History>',
     sourcePhase: '1.6',
     originIssue: null,           // SPIRAL/FAILED safety-net items carry no origin issue
     priority: 'high',
     bucket: 'spiral-failed',
     // Filing payload retained on the coordinator's original candidate object,
     // consumed in Phase 5 Step 3 (routeCandidates only classifies — it returns
     // normalized copies and does not carry this annotation):
     _spiral: { kind: 'SPIRAL' /* or 'FAILED' */, context: '<Deviations / error context from STATE.md>' },
   });
   ```

   The deferred Phase-5.3 call imports `createSpiralCarryoverIssue` from `${CLAUDE_PLUGIN_ROOT}/scripts/lib/spiral-carryover.mjs`; it is idempotent via its task-hash dedup marker, so re-running the fallback across sessions will not create duplicates.

#### 1.6.6 Record "What Not To Retry" entries (#623)

> Skip if `persistence` is `false` (STATE.md won't exist).

For every `SPIRAL` or `FAILED` agent surfaced in the walk above, ALSO append a cross-session "What Not To Retry" entry to STATE.md. This is the durable, human-readable continuity slot that the NEXT session-start surfaces as a forced-read block (session-start Phase 6.5.1) so a future session does not re-attempt the same failed approach. Unlike a carryover issue (which captures unfinished work), this captures the *approach that should not be repeated*.

```js
import { appendWhatNotToRetryOnDisk } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/state-md.mjs';

// `parsed` = parseStateMd(STATE.md); `session:` is an attribution/history label.
// It records this entry's provenance only and never authorizes lock ownership.
const sessionId = parsed.frontmatter.session ?? 'unknown-session';
const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD

// For each SPIRAL/FAILED agent from the Wave History walk:
await appendWhatNotToRetryOnDisk(repoRoot, {
  approach: '<agent task description from Wave History>',
  why_failed: '<SPIRAL|FAILED> — <one-line context> (evidence: <file:line or path>)',
  session_id: sessionId,
  date: today,
});
```

`why_failed` MUST cite at least one concrete file (and line, if applicable) that grounds the failure — a bare narrative reason without a file reference is not acceptable.

The helper is lock-guarded (PSA-005) and prunes the section FIFO to the 10 most-recent entries on each append. **Optional coordinator entry:** if the session abandoned an approach for reasons NOT captured by a SPIRAL/FAILED agent (e.g. a design that proved unworkable mid-session), the coordinator MAY add a free-text entry through the SAME `appendWhatNotToRetryOnDisk` helper with a descriptive `approach` + `why_failed`. Recording is informational and does NOT block the close.

### 1.65 Handover Alignment Gate (#769)

> **Opt-in-by-default interactive gate.** Reads `handover-gate.enabled` (default `true`) and `handover-gate.max-open-questions` (default `3`) from parsed Session Config (`cfg['handover-gate']`, produced by `scripts/lib/config.mjs` → `scripts/lib/config/handover-gate.mjs`). Position is load-bearing: it runs AFTER Phase 1.6.6 — so all four candidate sources (1.2 Partially Done, 1.3 Not Started still-relevant, 1.4 unfinished Emergent, 1.6 SPIRAL/FAILED walk) are computed and NOTHING has been filed yet — and BEFORE Phase 1.7, so the gate's carry/drop decision feeds the Phase 1.7 carryover count. This is the ONLY place `[Carryover]` filing is authorized to originate; its carry-list goes into the § 1.85 plan, which Phase 5 Step 3 files.

> **Skill-prose-first, minimal mechanical core** — same pattern as Phase 3.6.3 memory-proposals: the coordinator runs the `AskUserQuestion` interaction (per `.claude/rules/ask-via-tool.md` AUQ-003); the pure `scripts/lib/handover-gate.mjs` lib does only the deterministic classification. No hook, no agent, no new event schema.

#### Fail-open skip (FA5 — the load-bearing safety decision)

Skip the gate entirely — treat EVERY candidate as carry (byte-identical to the pre-#769 status quo), emitting a single stderr WARN — when ANY of:

- `cfg['handover-gate'].enabled === false`.
- session-end runs in an **embedded / autopilot** context OR headless `claude -p` (no operator at the keyboard; `AskUserQuestion` is unavailable per AUQ-004 — the same embedded-mode precedent as discovery suppressing its AUQ).
- `AskUserQuestion` is unavailable or throws at call time (wrap the calls; on error, fail-open — never surface a half-rendered gate).
- The candidate list is empty AND STATE.md `## Open Questions` has no unanswered entry — **Zero-Friction clean close**: emit NO AUQ and continue unchanged.

Fail-open NEVER hangs the close on an unanswerable AUQ and NEVER loses data — it degrades exactly to today's silent-carryover behavior. Log e.g. `⚠ handover-gate: skipped (<reason>) — all candidates carry (status quo)`.

In the three event commands below, replace uppercase counts with non-negative integers. For `PATH`, leave the double quotes around the chosen value.

**Telemetry on skip (#773):** even when the gate is skipped, emit the `orchestrator.handover.gated` event ONCE with `path: "fail_open"` so this never-interactive path is still measurable (the carryover=0 blind spot #773 closed was invisible precisely because skipped closes emitted nothing). Every candidate carries, so `auto_carry = candidates_total`, `asked = 0`, `dropped = 0`, and the three question counts are `0`:

```bash
IFS= read -r SO_EMITTER <<'SO_SCRIPT'
${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs
SO_SCRIPT
node "$SO_EMITTER" --type orchestrator.handover.gated --payload \
  '{"candidates_total":CT,"auto_carry":CT,"asked":0,"dropped":0,"questions_asked":0,"questions_answered":0,"questions_deferred":0,"path":"fail_open"}'
```

(`CT` = the in-memory candidate-list length. The Zero-Friction clean-close variant — empty candidates AND no open questions — emits with all counts `0` and `path: "fail_open"` too, so even the quietest close leaves a breadcrumb.)

#### Step 1 — Assemble candidates + open questions

1. The in-memory **candidate list** is the union of the candidates appended by Phases 1.2 / 1.3 (still-relevant) / 1.4 (unfinished emergent) / 1.6 (SPIRAL/FAILED). Each candidate object carries `{ task, sourcePhase, originIssue, priority, bucket }` (plus any filing payload, e.g. the SPIRAL/FAILED `_spiral` kind/context). See `plan-verification.md § Candidate Record Format`.

2. **Classify** via the pure helper:

   ```js
   import { routeCandidates } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/handover-gate.mjs';
   const { autoCarry, ask } = routeCandidates(candidates);
   ```

   `autoCarry` = `priority::critical|high` OR `bucket === 'spiral-failed'` OR `originIssue === null` — **non-deselectable** (dropping any of these would be real forgetting; consistent with the Critical Rule at `SKILL.md` § Critical Rules). `ask` = the middle-band (priority `medium`/`low`/none WITH an origin issue, buckets not-started/emergent/partially-done) plus any `malformed` record. `routeCandidates` returns NORMALIZED copies for gate rendering; the coordinator retains its ORIGINAL candidate objects (with filing payloads) for Phase 5 Step 3.

3. Read STATE.md contents and extract the open questions via the sibling helper:

   ```js
   import { readOpenQuestions } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/state-md.mjs';
   const openQuestions = readOpenQuestions(stateMdContents); // Array<{question, source, priority, answered, answer?}>
   const unanswered = openQuestions.filter((q) => !q.answered);
   ```

4. **Zero-Friction check:** if `autoCarry.length === 0 && ask.length === 0 && unanswered.length === 0`, skip per Fail-open above (no AUQ, no WARN needed beyond an info log — clean close).

#### Step 2 — AUQ Call 1 (Status-Gate)

Render ONE `AskUserQuestion`. The question text NAMES the candidate counts by class and the open-question count, e.g. `"<A> auto-carry + <M> triage candidate(s), <U> open question(s). Close and triage now?"`. Options (Recommendation first, AUQ-003):

- **"Closen + Triage (Recommended)"** — proceed to AUQ Call 2 (triage the middle-band + answer the top open questions), then file the resulting carry-list in Phase 5 Step 3.
- **"Alle carryoven (ohne Triage)"** — fast-path: carry ALL candidates (`autoCarry ∪ ask`) with no triage; SKIP AUQ Call 2; unanswered questions stay `- [ ]` and roundtrip to the next session. Equivalent to the status quo for filing, minus the friction.
- **"Weiterarbeiten (Close abbrechen)"** — abort session-end cleanly: NO commit, NO lock-release, NO issue creation; STATE.md stays `status: active`; the session remains open and the coordinator continues working the open points. **Before stopping, emit `orchestrator.handover.gated` ONCE with `path: "weiterarbeiten"` (#773)** — the gate WAS rendered (AUQ Call 1 happened) and the operator chose to keep working, which is a distinct, previously-unmeasured outcome. Nothing is filed, so report `auto_carry = autoCarry.length`, `asked = ask.length`, `dropped = 0`, and all three question counts `0`:

```bash
IFS= read -r SO_EMITTER <<'SO_SCRIPT'
${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs
SO_SCRIPT
node "$SO_EMITTER" --type orchestrator.handover.gated --payload \
  '{"candidates_total":CT,"auto_carry":AC,"asked":ASK,"dropped":0,"questions_asked":0,"questions_answered":0,"questions_deferred":0,"path":"weiterarbeiten"}'
```

  Then print `session-end aborted at Phase 1.65 by user choice (Weiterarbeiten). Session stays open.` and STOP the close (do not fall through to Phase 1.7).

(Codex CLI / Cursor IDE: same three options as a numbered Markdown list.)

#### Step 3 — AUQ Call 2 (Triage + Open Questions) — only after "Closen + Triage"

Combine the Middle-Band triage multiSelect AND up to `max-open-questions` open-question single-questions, honoring AUQ-003 (≤4 questions/call, ≤4 options/multiSelect):

1. **Middle-Band multiSelect** — one multiSelect over the `ask` candidates, EVERY option **preselected** (= carry; one Enter keeps the sensible default). Option label: `[<bucket>] <task-truncated> — <priority|—> (origin #<IID|none>)`. `multiSelect: true`. Deselected = drop.
   - **Batching (Phase 3.6.3 precedent):** `0` → no multiSelect; `1–4` → a single multiSelect that rides in the SAME first call alongside the open questions; `5+` → sequential `Batch N of M` multiSelects in FIFO batches of 4 (`header: "Handover — Triage Middle-Band (Batch N of M)"`).

     ```js
     const BATCH_SIZE = 4;
     const batches = [];
     for (let i = 0; i < ask.length; i += BATCH_SIZE) batches.push(ask.slice(i, i + BATCH_SIZE));
     ```

     When `ask.length ≤ 4`: the single triage multiSelect + up to `max-open-questions` open-question single-questions all ride in ONE call (1 + 3 = 4 questions max — AUQ-003-safe). When `ask.length > 4`: emit the open questions in the FIRST call and the middle-band as ⌈M/4⌉ dedicated `Batch N of M` calls.

2. **Open questions** — up to `max-open-questions` (default 3; effectively capped at 3 in the first call = the 4-question limit minus the 1 triage multiSelect) highest-priority `unanswered` questions, each a single-select with 2–4 options (Recommendation first). Derive options from the agent-supplied answer-candidates when present; otherwise offer `Answer: <A> / Answer: <B> / Defer (keep open)`. Questions beyond the cap stay untouched (`- [ ]`) and roundtrip (FA3-Semantik).

#### Step 4 — Apply the gate outcome

1. **carry-list** = `autoCarry` (always) ∪ the middle-band `ask` items the operator LEFT SELECTED. **drop-list** = the middle-band `ask` items the operator DESELECTED. (`"Alle carryoven"` → carry-list = `autoCarry ∪ ask`, drop-list = ∅.) Store both for § 1.85 (plan) and Phase 6 (report). NOTHING is filed in this phase.

2. **Answered open questions — decide + enqueue in-memory only; do NOT mark `[x]` yet (#769):** for each open question answered in AUQ Call 2, capture the outcome in an in-memory `answeredQuestions` list — one record per answered question: `{ question, answer, impliesWork: <bool> }`. Do **NOT** call `markOpenQuestionAnsweredOnDisk` in this phase.

   The durable STATE.md `- [x]` write is deliberately deferred to **Phase 5 Step 3** so that it lands on the SAME side of the Quality Gate (Phase 3) as the carryover-issue filing — either a completed close marks the question `[x]` AND files its implied work, or a Quality-Gate abort does neither. Marking `[x]` here (at gate time) would silently forget the answer if the Quality Gate later aborts the close: the now-`[x]` question no longer re-surfaces via `readOpenQuestions().filter(!answered)` on re-close, so any implied work would be dropped ticketless — exactly the silent-forget this feature exists to prevent.

   If the chosen answer **implies NEW work** (`impliesWork: true`), ALSO enqueue it now onto the carry-list as a carry-candidate (`originIssue: null` → auto-carry), carrying the answer as body context, so Phase 5 Step 3 files the issue AND marks the question `[x]` atomically. Pure decisions with no to-do (`impliesWork: false`) carry no candidate; they are recorded only by the Phase 5.3 STATE.md `[x]` mark + the Final Report. Unanswered / over-cap questions stay `- [ ]` and roundtrip to the next session (FA4).

3. The gate's carry/drop split feeds the Phase 1.7 carryover count.

#### Step 5 — Emit gate telemetry (#773)

After the carry/drop split is settled, emit `orchestrator.handover.gated` **exactly once** for the interactive path taken. This is the mechanical producer that makes the gate observable — before #773 the gate decided carry/drop entirely in coordinator prose, so `effectiveness.carryover` had no mechanical anchor and 41/41 records read `carryover: 0` despite real filtering. Derive the payload from the in-memory gate state:

- `candidates_total` = `autoCarry.length + ask.length`
- `auto_carry` = `autoCarry.length` (non-deselectable)
- `asked` = `ask.length` (middle-band candidates surfaced for triage)
- `dropped` = drop-list length (middle-band items the operator DESELECTED; `0` on the `"Alle carryoven"` fast-path since AUQ Call 2 is skipped)
- `questions_asked` / `questions_answered` / `questions_deferred` = the open-question counts from AUQ Call 2 (surfaced / answered / left `- [ ]` and roundtripped). All `0` on the fast-path.
- `path` = `"triage"` (after "Closen + Triage") or `"fast_path"` (after "Alle carryoven ohne Triage")

```bash
IFS= read -r SO_EMITTER <<'SO_SCRIPT'
${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs
SO_SCRIPT
node "$SO_EMITTER" --type orchestrator.handover.gated --payload \
  '{"candidates_total":CT,"auto_carry":AC,"asked":ASK,"dropped":DROP,"questions_asked":QA,"questions_answered":QAN,"questions_deferred":QD,"path":"PATH"}'
```

The `questions_asked / questions_answered / questions_deferred` values here are the SAME three counts recorded as the top-level `open_questions_asked / open_questions_answered / open_questions_deferred` session fields in Phase 1.7 (see `metrics-collection.md`). Emit the event with the exact `scripts/emit-event.mjs --type … --payload …` flag signature (NOT a positional argument — see the CLI header).

### 1.7 Metrics Collection

Read `skills/session-end/metrics-collection.md` for JSONL schema and conditional field rules.

### 1.8 Session Review

Dispatch the session-reviewer agent to verify implementation quality before the quality gate:

> On Codex CLI, dispatch via the `session-reviewer` agent role defined in `.codex-plugin/agents/session-reviewer.toml`.

1. On Claude Code verify `session-reviewer` per `skills/_shared/platform-tools.md` § Agent Dispatch Pattern. If unavailable, report the pending review and stop here. Use `${pluginManifest.name}:session-reviewer` with description "Review session output". Include in the prompt:
   - **Scope**: all files changed this session (from `git diff --name-only` against the base branch)
   - **Context**: the session plan (issues, acceptance criteria) and all wave results from STATE.md
2. Wait for the reviewer's **Verdict**:
   - **PROCEED** — continue to Phase 2
   - **FIX REQUIRED** — disposition each listed item by severity. An item without `repro: <command>` or `repro: n/a — <reason>` does not block (#2519): treat it as MED / LOW. Read a repro command, then run it before and after the fix: it must go from red to green.

     | Finding class | Disposition |
     |---|---|
     | HIGH+ / blocking review finding | Fix inline if quick (<2 min); else a § 1.85 rest; what is left is filed in Phase 5 (`priority::high`, `status:ready`) and noted in the Final Report |
     | MED / LOW review finding | Fold in-session if quick; else a § 1.85 rest (`noTicket`); what the plan marks `report` goes under "Unresolved Review Findings" in the Final Report — DO NOT create an issue for it (#617) |
     | Planned-carryover (item was in the plan, not finished) | Route as a carryover **candidate** per Phase 1.2 → the Phase 1.65 gate files it. Never forgotten: a no-origin/critical/high item auto-carries as a `[Carryover]` issue; a middle-band item with an origin issue is preselected=carry (and its origin issue stays open even if dropped). |
     | SPIRAL / FAILED agent carryover | Route as an **auto-carry** candidate per Phase 1.6 → filed via `createSpiralCarryoverIssue` in Phase 5 Step 3 (non-deselectable; **exempt from the `issue-budget` cap** — the `[Carryover] [SPIRAL\|FAILED]` title and the `type::carryover` label bypass it, so a full budget can never swallow this filing) |

### 1.85 Rest Wave (#2174)

> Before a follow-up becomes an issue, this session tries to finish it (owner decision 2026-12-07). The rests below are filed in Phase 5 only; the one exception is the circuit breaker's own carryover issue (step 4). A check that fails after this wave (Phase 2, Phase 3.2) still files its own issue where its text says so, and that issue never joins this list.

**Which rests.** Everything this close would otherwise file or leave behind: the Phase 1.65 carry-list, the Phase 1.8 findings (HIGH+ and MED/LOW), Phase 1.5 discovery findings, unfinished emergent work and the follow-up of a finished emergent fix. Items the operator dropped at the gate stay dropped.

**1. Classify (your judgement, one entry per rest).** Apply RCR-007 (`.claude/rules/receiving-review.md`) and write the list to `.orchestrator/tmp/<sid>-rest.json`:

```json
[{ "title": "…", "source": "review", "priority": "low", "originIssue": 41, "originStaysOpen": false,
   "class": "follow-up", "ownScope": true, "contractChange": false, "ownerDecision": false,
   "security": false, "blocked": false, "attempts": 0 }]
```

- `source`: the candidate's `bucket`, or `review`, `discovery`, `question`. It picks the issue template in Phase 5 step 3; add the fields that template needs (`file`, `line`, `_spiral`, …), the plan passes them through.
- `ownScope` (every file of the fix is inside this session's own file scope), `contractChange`, `ownerDecision`, `security`: all four are mandatory booleans. If one is missing or not a boolean, the item becomes its own issue.
- `priority`: critical, high, medium, low, or `null` when there is none. Any other value becomes its own issue.
- `originIssue`: `null` when there is none. `originStaysOpen`: `true` only when this close does NOT close that issue (1.1 decides) and no commit or MR of this session carries `Closes #N` for it, which closes it after the checklist was written.
- `existing: true`: an issue for exactly this item stays open, so nothing new is filed (a Phase 1.3 item).
- `confidential: true` keeps an unresolved item in its own confidential issue. Never put it on a shared checklist.
- `carryover: true`: SPIRAL/FAILED, unfinished planned work (1.2) and planned work that never started and has no issue of its own (1.3); it keeps its own ticket, never a checklist line.
- `noTicket: true`: every MED/LOW review or discovery finding (#617), unless the operator asked for a ticket. With `issue-budget.small-findings: collect` such a finding becomes a line in the origin or collector issue instead of a `report`.
- `attempts`: earlier failed tries at this task.

**2. Plan (mechanical).**

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/issue-balance.mjs" --rest .orchestrator/tmp/<sid>-rest.json \
  --rounds-run 0 --raw-session-id <rawSessionId>
```

It prints JSON: `run`, `skipReason`, `counts`, `context`, and per item `disposition` + `reason`. The number of rest waves is `issue-budget.rest-waves` (default `1`, `0` = off). A measured context at or above `context-threshold.prepare-k` (default 700) starts no wave; with `context-threshold.enabled: false` there is no limit. A context that cannot be measured (`context.state: unreadable`) does not stop the wave. A headless session with no time left passes `--skip "headless, no time left"`. The Final Report names `context.state` and a non-null `skipReason`, in the report language. On exit 1 the list is not valid: correct the JSON and run it again; never file from an unplanned list.

**3. Run the wave (`run: true`).** The `disposition: "wave"` items are one more wave of the same session, under the same rules as every wave in `skills/wave-executor/wave-loop.md`: scope manifest, resource gate, disjoint agent file scopes, review and incremental checks, `git diff --name-only` evidence, a Wave History entry. Agents do not commit. Phase 2 runs the full gate over the result.

A coordinator-direct session (housekeeping, Express Path) starts no agent wave and writes no scope manifest: the coordinator does the `wave` items itself, one after another, with the same review, checks and evidence.

**4. Plan again.** Verify each finished item per 1.1 and take it off the list; an issue that is now fully done joins the close list of Phase 5 step 1. Set `originStaysOpen` anew for what is left and re-count 1.7.

- Unfinished items: raise `attempts`. For a FAILED or SPIRAL agent of this wave repeat 1.6 step 5 and 1.6.6. Its task stays ONE entry, with `carryover: true` and `source: "spiral-failed"` (its filing helper finds an issue that exists already), and with `existing: true` when Wave History already shows `→ issue #N` or `→ existing #N`.
- Add any finding the wave itself produced and re-run step 2 with `--rounds-run` raised by one. Repeat from step 3 while `run` is `true`. The last output is the filing list for Phase 5.

| `disposition` | Phase 5 does |
|---|---|
| `issue` | step 3 files its own issue (carryover, security, owner decision, not classified, unknown priority; from medium up, with `issue-budget.small-findings: collect` from high up, also foreign scope, contract change, blocked, failed twice; a `noTicket` finding below high is a `report` instead, with `collect` a `checklist` or `collector` line) |
| `checklist` | step 3 adds a line to the origin issue, which stays open; no new issue |
| `collector` | low or unprioritised (`small-findings: collect`: also medium), and the origin issue is closed by this close or there is none: step 3b adds a line to the one `[Backlog-Sammel]` collector, naming the origin issue |
| `keep` | nothing new; the existing issue stays open |
| `report` | nothing; the Final Report lists it, a review finding under "Unresolved Review Findings", a discovery finding under "Discovery Findings (deferred)" |

**5. Override-ratio telemetry (#730/H5).** When the last plan marks one or more MED/LOW review findings `report`, emit one event with their number; it feeds the `override_ratio` metric:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs" --type orchestrator.finding.overridden --payload '{"phase":"1.8","kind":"med-low-review-finding","count":N}'
```

### 1.9 Mission-Status Classification (when `mission-status` present in STATE.md)

> Skip if `persistence` is `false` in Session Config, or if `mission-status:` is absent from STATE.md frontmatter. When absent, fall back to binary checkbox detection in 1.1–1.4 unchanged — full backward compat.

When STATE.md frontmatter contains a `mission-status:` array (set by session-plan + wave-executor per #340), use the enum values to classify items into the 1.1–1.4 buckets. Read the array via `parseMissionStatus(frontmatter)` from `scripts/lib/state-md.mjs`.

**Classification mapping:**
- `status: completed` → **1.1 Done Items** (item finished; verify with evidence per 1.1)
- `status: testing` or `status: in-dev` → **1.2 Partially Done** (carryover; document what remains)
- `status: validated` or `status: brainstormed` → **1.3 Not Started** (carryover; check if still relevant)
- Items NOT present in the `mission-status:` array → fall back to binary checkbox detection per 1.1–1.4 unchanged

**Backward compat:** When `mission-status:` is absent from STATE.md (pre-#340 STATE.md files, or sessions where session-plan did not emit the block), behave exactly as before — enum classification is skipped entirely and 1.1–1.4 binary checkbox logic runs as the sole classification mechanism.

### 1.10 Mission Status Breakdown (when `mission-status` present)

> Skip if `mission-status:` is absent from STATE.md frontmatter (backward compat — no breakdown emitted).

After classifying items in Phase 1.9, produce a **Mission Status breakdown** subsection as part of the closed/carryover summary output. Count the number of tasks at each enum value across ALL waves:

```
### Mission Status Breakdown
- completed:    <N> tasks
- testing:      <N> tasks
- in-dev:       <N> tasks
- validated:    <N> tasks
- brainstormed: <N> tasks
- Total:        <N> tasks across <W> waves
```

Rules:
- Count each task-id entry from the `mission-status:` frontmatter array by its current `status` value.
- `completed` maps to Phase 1.1 (Done). `testing` + `in-dev` map to Phase 1.2 (Partial). `validated` + `brainstormed` map to Phase 1.3 (Not Started).
- Include this block in the Phase 6 Final Report under `### Carried Over` or as a standalone subsection immediately after the Completed/Carried Over/New Issues lists.
- When all tasks are `completed`, the breakdown still appears (confirms clean session state).

