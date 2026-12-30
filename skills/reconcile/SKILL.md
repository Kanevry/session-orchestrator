---
name: reconcile
user-invocable: true
argument-hint: "[--dry-run]"
tags: [learning, rules, intelligence, meta]
model: sonnet
model-preference: sonnet
model-preference-codex: gpt-6.3-astra
model-preference-cursor: claude-sonnet-4-6
args-schema:
  - flag: --dry-run
    description: "Print proposals without writing anything or rendering the approval AUQ"
description: >
  Use when running /reconcile to reconcile learnings into checks or .claude/rules/ entries,
  propose rules from learnings, or preview generated rules. On-demand version of session-end
  Phase 3.6.8.
---

> **Platform Note:** State files use `.claude/` (Claude Code), `.codex/` (Codex CLI), or `.cursor/` (Cursor IDE). Shared metrics live in `.orchestrator/metrics/`. See `skills/_shared/platform-tools.md`.

# Reconcile Skill

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Claude Code replaces this with the plugin's absolute path when it loads this file. Where it appears unreplaced — in a file this skill reads with the Read tool, or on Codex, Cursor or Pi — the plugin root is the directory that contains this skill's `skills/` folder (two levels above the folder of this SKILL.md). Write that absolute path literally into every command that starts a plugin script: the Bash tool has no plugin variable, and shell variables do not survive between tool calls.

## Invocation

Arguments: **$ARGUMENTS** (parsed in Phase 1.3).

- `/reconcile` — engine → mechanical-check classification → AUQ approval → write approved rules or file check issues.
- `/reconcile --dry-run` — print proposals and rejections without writing anything or showing AUQ.

On-demand version of session-end Phase 3.6.8 using the same `runReconcileFromSkill` (`scripts/lib/reconcile/engine.mjs`) and `writeApprovedRules` (`scripts/lib/reconcile/writer.mjs`) seams. Only `/reconcile` reads fix history and picks checks (Phases 2.4, 2.6).

**One-time `vault-note` migration (#2168):** `node "${CLAUDE_PLUGIN_ROOT}/scripts/reconcile-vault-notes.mjs"` (dry run default; `--json` for machine output; `--apply` writes up to `generated-byte-ceiling` without raising it; idempotent; exits 3 without writing if owner policy cannot load).

## Posture Contract

- **Advisory-only.** Never write `.claude/rules/` without explicit operator approval via AUQ. No bypass.
- **Never-always-on.** `scripts/lib/reconcile/emitter.mjs` throws on any `alwaysApply: true` rule; reject any such proposal.
- **Engine never writes rules.** `runReconcileFromSkill` writes only the idempotency sidecar (when `dryRun: false`). Only `writeApprovedRules` writes rules, and only after AUQ approval.
- **Candidate store ownership.** `.orchestrator/runtime/reconcile-candidates.jsonl` is written ONLY by `mergeCandidates` / `markCandidateProcessed` (`scripts/lib/reconcile/idempotency.mjs`). Never append by hand (corrupts "last run" recency; since 2026-07-31 a read-side shape guard drops foreign records as `skipped`). Write dry-run notes to `docs/reconcile/<date>-<topic>.md`.
- **Verdict ledger (#1710).** `.orchestrator/metrics/reconcile-verdicts.jsonl` lives in the main checkout (`resolveEventsLedgerRoot`) and records terminal decisions (`rejected`, `expired-swept`) plus one run line per non-dry merge. A learning is terminal if the sidecar, ledger, or a `.claude/rules/` provenance marker says so. To deliberately re-open a declined learning, remove its lines from the main ledger AND every worktree's sidecar (otherwise backfill re-appends it). A `/reconcile` in a linked vault worktree appends to the main checkout's tracked ledger.
- **`reconcile.enabled` gates automatic session-end only.** `/reconcile` always runs on demand while honouring all other `reconcile` config keys.

---

## Phase 0: Bootstrap Gate

Run `skills/_shared/bootstrap-gate.md`. On GATE_CLOSED, invoke `skills/bootstrap/SKILL.md` and wait. No bypass.

<HARD-GATE>
Do NOT proceed past Phase 0 if GATE_CLOSED.
</HARD-GATE>

---

## Phase 1: Config & Arguments

### 1.1–1.2 Session Config

Read Session Config per `skills/_shared/config-reading.md` into `$CONFIG` and extract `reconcile.*` (do NOT gate on `reconcile.enabled`):

| Config key | Default | Guard |
|---|---|---|
| `rule-expiry-days` | empty (`undefined`) | Engine falls back to per-type TTL (`deriveExpiresAt`, default 60d); positive int N overrides from `created_at` |
| `confidence-floor` | `0.5` | Delivery filter applied in Phase 2.3 |
| `mode` | `"warn"` | `off` \| `warn` |
| `min-rule-days` | `7` | Floor on `expires-at` so rules are not born dead (#741.1) |
| `min-insight-chars` | `24` | Opt-in minimum insight length (#741.2) |
| `max-proposals-per-run` | `10` | Volume brake sorted by confidence DESC (#900 D) |

### 1.3 Parse Arguments

Set `DRY_RUN=true` if `$ARGUMENTS` contains `--dry-run`, else `false`.

---

## Phase 2: Run the Engine & Classify

### 2.1 Plugin Root

Substitute the literal absolute plugin root path for `${CLAUDE_PLUGIN_ROOT}` in every script command.

### 2.2 Resolve Effective Write-Targets

Resolve `reconcile.targets` BEFORE AUQ so the operator never approves an unwritable destination:

```javascript
import { resolveEffectiveTargets } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/reconcile/engine.mjs';

const { targets, baselineRoot, dropped, reason } = resolveEffectiveTargets({
  targets: CONFIG.reconcile?.targets,         // ['repo-local'] | ['baseline'] | both
  baselineRoot: CONFIG['plan-baseline-path'],
});
```

- `repo-local` (default): `<repoRoot>/.claude/rules/<slug>.md`.
- `baseline` (#1099): `<baselineRoot>/proposals/<slug>.md` (resolved `SO_BASELINE_PATH` > `owner.yaml` `paths.baseline-path` > committed; advisory and AUQ-gated, no commits/branch changes). Dropped with stderr WARN if unresolvable, still `OVERRIDE-IN-…`, or non-absolute; do not surface dropped targets in AUQ. If `targets` is empty, report `reason` and stop.

### 2.3 Invoke `runReconcileFromSkill`

```javascript
import { runReconcileFromSkill } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/reconcile/engine.mjs';

const { proposals, rejected, summary, error } = await runReconcileFromSkill({
  repoRoot,                                   // git rev-parse --show-toplevel
  ruleExpiryDays: RULE_EXPIRY_DAYS,           // empty → undefined → per-type TTL
  minRuleDays: MIN_RULE_DAYS,                 // default 7
  minInsightChars: MIN_INSIGHT_CHARS,         // default 24
  maxProposalsPerRun: MAX_PROPOSALS_PER_RUN,  // default 10 (#900 D)
  now: new Date(),
  dryRun: DRY_RUN,                            // true → touches no disk
  targets,
});
// trigger is pinned to 'skill' in code (#1201 Part A).
// confidence-floor is a delivery gate (mirrors session-end Phase 3.6.8).
const surfaced = proposals.filter((p) => typeof p.confidence === 'number' && p.confidence >= CONFIDENCE_FLOOR);
```

`runReconcileFromSkill` never throws. If `error` is set, print:
> "Reconcile engine error: `<error>`. Check `.orchestrator/metrics/learnings.jsonl` and retry."
and stop cleanly.

### 2.4 Read the Fix History

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/fix-history.mjs"` (read-only, 60s timeout, runs in `--dry-run` too). On `MEASURED`, read the listed fixes and keep at most three files sharing a cause as **check candidates** without a learning (they never become rule files). Otherwise report its one line with no invented numbers.

If Phase 2.5 exits early, still run Phase 2.6 on these candidates, then ask the check question in Phase 5 (or print the Phase 3 table in `--dry-run` / no-ask mode).

### 2.5 Handle Empty / Zero-Proposal Cases

- **`summary.totalLearnings === 0`:** print `"No learnings found in .orchestrator/metrics/learnings.jsonl. Run /evolve analyze first to extract session patterns."` Exit if `DRY_RUN=true`, no-ask mode (headless, lead-guided, subagent), or `.orchestrator/metrics/sessions.jsonl` is missing/empty. Otherwise ask once via AUQ (numbered list without it):
  - **Run it now (Recommended)** — extract learnings from session history, pick which to save, then continue `/reconcile`. Costs one question round.
  - **Stop here** — read and write nothing.
  On "Run it now", invoke `session-orchestrator:evolve` with `analyze` via `Skill` (or follow `skills/evolve/SKILL.md`), then rerun Phase 2.3 once. If still empty, exit.
- **`summary.eligible === 0`:** report total learnings and exit (optionally show `rejected[].reason`). Eligibility is type/`file_paths`-based, not confidence-based.
- **`surfaced.length === 0` (with `summary.eligible > 0`):** report none passed `CONFIDENCE_FLOOR` and exit.
- **`summary.proposed === 0` (with `summary.eligible > 0`):** list `rejected[].reason` and exit.

### 2.6 Check Before Rule (the ladder)

Before proposing a rule file, ask whether a **mechanical mistake** (fixed pattern, banned API, import shape, file location, missing wiring, unchecked boundary) can get a **check** instead. Inspect the repo's existing checks first (`package.json` scripts, linter, hooks, CI) — an existing unwired or broken check is the finding, not a new rule.

For each item in `surfaced` and each fix-history candidate, pick the first step that catches it and explain in one sentence why no earlier step fits:

1. **Architecture** — make the mistake impossible (e.g., one shared helper instead of two copies).
2. **Type** — reject it in the type system.
3. **Lint, hook, or CI script** — enforce it mechanically on edit, commit, or CI.
4. **Test** — lock the invariant with an automated test.
5. **Rule text** — `.claude/rules/` ONLY for the remaining judgement call that no check above can enforce.

If a mechanical check catches part of a learning, **the check is the proposal** and any rule covers only the leftover judgement call. A new check is done only once it goes red on a real earlier mistake (name the commit before that fix; for Vitest use `node "${CLAUDE_PLUGIN_ROOT}/scripts/prove-regression.mjs" --base <commit> <test file>`, for other checks run against the old file in a temp dir). Until then mark it `"not proven"`.

---

## Phase 3: Dry-Run Branch (`DRY_RUN=true`)

Print the tables below and exit. Write nothing (never write `.orchestrator/runtime/reconcile-candidates.jsonl`; a written report belongs in `docs/reconcile/`).

```
## Reconcile — Dry Run  (N proposals, M rejected)

| # | Slug | Confidence | Learning Key | Step and reason | Rule Path (step "rule text") |
|---|------|-----------|-------------|-----------------|------------------------------|
| 1 | <slug> | 0.72 | <learningKey> | rule text: <why no check fits> | .claude/rules/<slug>.md |

Check candidates from fix history:
| File | Merges | Step and reason | Commit before an earlier fix |
|------|--------|-----------------|------------------------------|

Rejected (not eligible):
| Learning Key | Reason |
|-------------|--------|
| <key> | <reason> |

Re-run without --dry-run to enter the approval flow.
```

---

## Phase 4: Pending Sidecar (Normal Mode)

Write disposable sidecar `.orchestrator/metrics/reconcile-pending.md` <!-- path-check: example -->
(Proposals table: `# | Slug | Confidence | Learning Key | Step | Target Path`; Rejected table: `Learning Key | Type | Reason`) so the operator can inspect proposals alongside AUQ.

---

## Phase 5: AUQ Approval Flow (Normal Mode)

**1. Checks first.** Offer items classified above "rule text" in multiSelect questions of at most 3 items plus `"None of these"`: which should become issues? Each option names the check type, reason, and the earlier commit that must turn it red. File chosen items via `skills/gitlab-ops/SKILL.md` within `issue-budget`; do not implement them here. Close each learning so it does not clog the 10 slots next run:

- **Issue filed:** cite the learning key in the issue and put the proposal in `rejected_by_operator[]`.
- **Not chosen:** offer its rule text in the batches below. If no judgement call remains, put it in `rejected_by_operator[]`.
- **Filing failed:** leave out of both lists and report it so the next run proposes it again.

**2. Then rule texts.** Present proposals classified as "rule text" (and unchosen checks with remaining rule text) in batches of 3 via AUQ multiSelect (mirrors session-end Phase 3.6.3 / 3.6.8):

```
AskUserQuestion({
  questions: [{
    question: "Batch K of N — which rule proposals should be written into .claude/rules/?",
    header: "Regeln",
    options: [
      {
        label: "<slug>.md (confidence: 0.72)",
        description: "From learning <learningKey>. Writes under .claude/rules/. Why rule text, not a check: <reason>. Text: <first 100 chars>"
      },
      ...up to 3 proposals per batch, the tool allows 4 options...
      {
        label: "Skip all in this batch",
        description: "Decline all proposals in this batch — archived to the rejected log."
      }
    ],
    multiSelect: true
  }]
})
```

Selected options (excluding "Skip all") → `approved[]`; unselected and skipped → `rejected_by_operator[]`.

> **Fallback (AUQ-004):** Where AskUserQuestion is unavailable (subagents, Codex CLI), show a numbered list and ask the operator for the numbers to approve.

---

## Phase 6: Write Approved Rules

### 6.1 Invoke `writeApprovedRules`

```javascript
import { writeApprovedRules } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/reconcile/writer.mjs';

const { written, archived, errors, ok, reason, calibrated, hint } = await writeApprovedRules({
  approved,
  rejected: rejected_by_operator,
  repoRoot,
  baselineRoot,
  targets,
  sessionId: currentSessionId, // from STATE.md or 'manual'
});
```

Never throws; per-item errors land in `errors[]`. `written` counts files (2 when one proposal writes both targets). Missing `baselineRoot` is skipped with an error and NEVER created.

**Budget refusal (#1316):** If `ok === false` and `reason === 'instruction-budget-exceeded'`, nothing was written or stamped. Report the axis/ceiling and branch on `calibrated` (#1995):
- `calibrated: true` — consolidate approved learnings into an existing thematic rule per `docs/rule-authoring.md` § Consolidated rules, then rerun `/reconcile`.
- `calibrated: false` — show the calibrate command in `hint` so the operator can commit the printed block and rerun.

### 6.2–6.3 Errors & Report

Surface every `errors[]` entry without aborting partial writes. Print:

```
## Reconcile Complete

- Written:  <written> rule file(s) to .claude/rules/
- Archived: <archived> declined proposal(s) to .orchestrator/reconcile.rejected.log
- Errors:   <errors.length>
```

If `written === 0` and `approved.length === 0`, print `"No proposals approved. No rules written."`

---

## Consolidating and Dropping Generated Rules

Follow [`docs/rule-authoring.md`](../../docs/rule-authoring.md) § Consolidated rules. Load-bearing guards:

- **Expired files do not dedupe (#1387):** expired rule files are skipped whole (fail-open on unparseable date), covering only on-disk provenance, not sidecar/ledger; unsplit files (`no-1to1-mapping`, `no-provenance-block`, `unreadable`, and `no-counter-sentence` since GH#70) fail closed and are never touched.
- **Stamp drops before `rm`:** call `markCandidateProcessed({ learningKey, outcome: 'rejected', fallbackSlug, repoRoot })` from `scripts/lib/reconcile/idempotency.mjs` before deleting a generated rule, or it regenerates. Delete only when it returns `written: true`.
- **Verify with `--dry-run`:** `alreadyMaterialized` must equal absorbed + dropped. Keep `reconcile.enabled: false` while editing.

## Critical Rules

- **NEVER** call `writeApprovedRules` before AUQ approval, or pass `dryRun: false` and then skip AUQ (breaks sidecar consistency).
- **ALWAYS** check mechanical fixes (test, lint, hook, script) before proposing a rule file.
- **ALWAYS** pass all `reconcile` config values explicitly, present batches of at most 3 via AUQ, and surface all `errors[]`.
