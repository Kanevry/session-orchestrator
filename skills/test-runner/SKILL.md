---
name: test-runner
user-invocable: false
disable-model-invocation: true
tags: [test, orchestrator, e2e, ux]
model: sonnet
model-preference: sonnet
model-preference-codex: gpt-6.3-astra
model-preference-cursor: claude-sonnet-4-6
description: >
  Orchestrate agentic e2e tests: resolve target and profile, run playwright or
  peekaboo drivers, dispatch read-only ux-evaluator, reconcile issues via
  issue-reconcile.mjs, and write report.md + JSONL roll-up. Never uses Playwright MCP.
---

# Test Runner Skill

> `CLAUDE.md` / `AGENTS.md` alias: [skills/_shared/instruction-file-resolution.md](../_shared/instruction-file-resolution.md).

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in commands.

Read `soul.md` in this skill directory before Phase 0.

## Phase 0: Bootstrap Gate

Execute `skills/_shared/bootstrap-gate.md`. If `GATE_CLOSED`, invoke `skills/bootstrap/SKILL.md` and wait. No bypass.

## Phase 1: Read Session Config + Resolve Target / Profile

Parse Session Config (`skills/_shared/config-reading.md`) into `$CONFIG`: `test-runner.default-profile` (default `smoke`), `test-runner.retention-days` (default `30`), `test-command` / `typecheck-command` / `lint-command` (context only).

### Target / Profile Resolution

First match wins (consuming the 8-arg handoff from `skills/test/SKILL.md`):
1. Explicit `target` / `profile`
2. `.orchestrator/policy/test-profiles.json` lookup by target name
3. Convention markers:
   - `playwright.config.{ts,js,mjs,cjs,mts}` → `web` (`skills/playwright-driver/SKILL.md`). Web runs still require a valid named profile in `.orchestrator/policy/test-profiles.json` (runner exits 2 without one).
   - `Package.swift` → `mac` (`skills/peekaboo-driver/SKILL.md`).
4. Fallback — halt:
   ```
   Error: Cannot resolve target — provide --target or add .orchestrator/policy/test-profiles.json
   ```

**If `dry_run=true`, print planned target, profile, driver, and scope, then stop** (no run ID, network, driver, agent, or artifacts).

### Rubric and Target Label

**`RUBRIC`:**
```js
import { loadProfiles, getProfile } from 'scripts/lib/profiles/registry.mjs';
const reg = await loadProfiles();                      // .orchestrator/policy/test-profiles.json
const hit = reg.ok ? getProfile(reg.profiles, PROFILE) : { ok: false };
const RUBRIC = hit.ok ? hit.profile.rubric : 'skills/test-runner/rubric-v2.md';
```
`getProfile()` defaults to `rubric-v2` (`scripts/lib/profiles/schema.mjs`). Mac profiles pin `rubric-v1.md` (peekaboo writes `ax-snapshots/<scenario>.json`, no 1440/390 viewports).

**`TARGET_KIND` / `TARGET_URL`** (rubric-v2 Hard rule 4):
- Consume `target_kind` and `target_url` from `/test` handoff. Recognized `--target-kind` (`live`, `production-build`, `dev-server`) overrides operator statements; else explicit operator statement, else `dev-server`. Invalid/missing flag value forces `dev-server unknown` even with a URL. No profile field upgrades kind.
- `TARGET_URL`: `--target-url` > operator-named URL > `playwright.config.{ts,js,mjs,cjs,mts}` `use.baseURL` (read, never execute) > macOS app path > `unknown`. Drive this URL in the browser as well as labelling it.
- `localhost` / `127.0.0.1` / branch-preview URL is always `dev-server`.
- `unknown` is never upgraded: evaluator receives `dev-server unknown` and header `DEV-SERVER RUN`.
- For web targets, `TARGET_KIND` stays requested until Phase 2's `${RUN_DIR}/visited-urls.json` confirms `${TARGET_URL}` was driven. Grant `LIVE RUN` / `PRODUCTION-BUILD RUN` only when every visited origin matches `${TARGET_URL}`'s origin. Missing records or origin mismatch force `TARGET_KIND = dev-server`; report requested URL, observed URLs (or missing evidence), and mismatch; set `TARGET_URL` to observed URL or `unknown`.
- Set `TARGET_HEADER` to `LIVE RUN`, `PRODUCTION-BUILD RUN`, or `DEV-SERVER RUN — not the live state; no verdict about what users see.`, consistent with `Target: ${TARGET_KIND} ${TARGET_URL}`.

### Run ID & Status

```js
import { makeRunId } from 'scripts/lib/test-runner/artifact-paths.mjs';
const runId = makeRunId(); // e.g. "your-target-app-1715688000123"
```

Derive `${RUN_DIR}` via `artifact-paths.mjs:runDirPath(runId)`. Emit:
`Test Runner: target=[name] profile=[name] run_id=[runId] driver=[driver] rubric=[RUBRIC] target_label=[TARGET_KIND TARGET_URL]`

## Phase 2: Driver Dispatch

Drivers write only under `${RUN_DIR}/`.

### --since Filtering

If `since_ref` is set:
1. Call `changedFilesSince(since_ref)` (`scripts/lib/discovery/helpers.mjs`); halt on error.
2. If `[]`, emit and exit 0 (never fall back to full scan):
   ```
   No files changed since <since_ref>. Skipping test run.
   ```
3. Else set `TEST_CHANGED_FILES` to `JSON.stringify(changedFiles)` in driver env. The drivers do not filter by it yet, so the run still covers the whole scope: say so in the report.

### Web (playwright-driver)

Read `skills/playwright-driver/SKILL.md` under the plugin root (do NOT call via `Skill` — `disable-model-invocation: true`) and dispatch via Bash. Pass `${RUN_DIR}`, `${TARGET_URL}` as navigation URL, and expected route inventory (routes like `/start`; slugs only for filenames). `--target` is the repo path, not the URL; an env var alone does not set Playwright's `baseURL` — the capture harness must navigate `${TARGET_URL}` and record visited URLs per page/viewport in `${RUN_DIR}/visited-urls.json`. Compare every origin with `${TARGET_URL}`'s origin per Phase 1's evidence gate before granting the target label. For rubric-v2 require 1440 and 390 screenshots + AX snapshots (driver Per-Page Capture Contract). Pass expected inventory and capture gaps to Phase 3 even on test failures.

```bash
# Example invocation shape (exact flags defined by playwright-driver SKILL.md)
TEST_CHANGED_FILES="${CHANGED_FILES_JSON}" node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/playwright-driver/runner.mjs" \
  --run-dir "${RUN_DIR}" \
  --profile "${PROFILE}" \
  --target "${TARGET}"
```

Exit codes: `0` → Phase 3; `1` → test failures as findings, continue to Phase 3; `2` → driver error, halt before Phase 3.
Log: `playwright-driver exited [code] — [N] test files captured under ${RUN_DIR}`

### macOS (peekaboo-driver)

Read `skills/peekaboo-driver/SKILL.md` (never run with `bash`) and execute its Bash blocks with:

```bash
export RUN_DIR="${RUN_DIR}" TARGET="${TARGET}" PROFILE="${PROFILE}"
```

Driver handles `darwin` / macOS 15.0+ and `peekaboo permissions status --json`. Bash shims follow `.claude/rules/bash-harness-pitfalls.md`.

| Artifact | Description |
|---|---|
| `${RUN_DIR}/exit_code` | Plain integer before exit |
| `${RUN_DIR}/results.json` | `exit_code`, `scenarios_attempted`, `scenarios_passed`, `scenarios_failed` |
| `${RUN_DIR}/ax-snapshots/<scenario>.json` | AX-tree per scenario |
| `${RUN_DIR}/ax-snapshots/glass-modifiers-<ts>.json` | Liquid Glass artifact (Check 4) |
| `${RUN_DIR}/screenshots/<step>-<ts>.png` | Per-step screenshots |
| `${RUN_DIR}/console.ndjson` | Driver NDJSON log |

| Code | Meaning | Action |
|---|---|---|
| 0 | Succeeded (or platform skip) | Continue to Phase 3 |
| 1 | Capture failure | Non-fatal findings → Phase 3 |
| 2 | Framework error (binary/permission/OS) | Surface error → Phase 3 with available artifacts |

Log: `peekaboo-driver exited [code] — [N] scenarios captured under ${RUN_DIR}`

## Phase 3: UX Evaluator Dispatch

Dispatch `ux-evaluator` per `skills/_shared/platform-tools.md` § Agent Dispatch Pattern (Claude Code: verify `pluginManifest` role; if unavailable, report incomplete and skip Phase 4).

`agents/ux-evaluator.md` reads `${RUN_DIR}/`, applies `${RUBRIC}` (`rubric-v1.md` only for pinned/mac profiles or runs stamped `"v1"`, #1961), writes `${RUN_DIR}/findings.jsonl`. Pass expected routes (exact routes like `/start` matching `coverage.page` and `judged.page` for `checkReportComplete({ pages, coverage, judged })`, never slugs), visited-URL record + mismatch, and verified `TARGET_HEADER` as `report_header`.

Coordinator v2 rules:
- **Live target:** never present dev-server/branch-preview as live.
- **Mechanics are a footnote:** axe/console/onboarding/Liquid-Glass counts never form the verdict ("0 findings" ≠ clean).
- **Incomplete is incomplete:** relay `REPORT INCOMPLETE — human checks missing: …` or JSON `BLOCKED` as incomplete, never pass.

```js
Agent({
  description: `UX evaluate run ${runId}`,
  prompt: `<scope: ${RUN_DIR}, rubric: ${RUBRIC}, target: ${TARGET_KIND} ${TARGET_URL}, report_header: ${TARGET_HEADER}, output: ${RUN_DIR}/findings.jsonl>`,
  subagent_type: `${pluginManifest.name}:ux-evaluator`,
  run_in_background: false
})
```

Wait (`run_in_background: false`). Missing `${RUN_DIR}/findings.jsonl` → warn and skip Phase 4.

## Phase 4: Issue Reconciliation

Read `${RUN_DIR}/findings.jsonl`. Use only `scripts/lib/test-runner/issue-reconcile.mjs` — never call `glab` or `gh` directly.

| Function | Purpose |
|---|---|
| `listExistingFindings({glabPath, project, label, maxBuffer})` | Query open `from:test-runner` issues → `{ok, issues[], fingerprints: Set}` |
| `createFinding({glabPath, project, fingerprint, title, body, labels, dryRun, maxBuffer})` | Create issue → `{ok, action: 'create', iid?, command?}`. Build `body` via `buildIssueBody(finding, fingerprint)` with matching `**Fingerprint:** \`<fp>\`` sentinel, else `{ok: false, error: {code: 'VALIDATION'}}` before glab (#1331) |
| `updateFinding({glabPath, project, iid, comment, dryRun, maxBuffer})` | Comment on existing issue → `{ok, action: 'comment', command?}` |
| `triageDecision(finding, candidates)` | Exact fingerprint → `ignore`; title Levenshtein ≤ 2 → `update`; else `create` |
| `reconcileFinding({finding, existingFingerprints, glabPath, dryRun})` | Legacy single-finding create-or-noop |

Security (ADR-364 §C5, #388, #389): `execFile`, `maxBuffer: 4 MB`, `shell: false`; > 65 536 bytes → `BODY_TOO_LARGE`; free-text `**Fingerprint:**` → `__Fingerprint__`.

### Existing-Fingerprint Dedup

```js
import { listExistingFindings } from 'scripts/lib/test-runner/issue-reconcile.mjs';

const listResult = await listExistingFindings({ glabPath });
// listResult.ok === false → log and continue with empty Set (conservative)
const existingFingerprints = listResult.ok ? listResult.fingerprints : new Set();
const existingIssues = listResult.ok ? listResult.issues : [];
```

On query failure, log and continue with an empty set.

### Severity Routing

| Severity | Action |
|----------|--------|
| `critical` | Auto-create issue — no AUQ. Label: `from:test-runner,priority::critical` |
| `high` | Auto-create issue — no AUQ. Label: `from:test-runner,priority::high` |
| `medium` | Batched AUQ triage (see below) |
| `low` | Batched AUQ triage (see below) |

For `critical`/`high`, call `triageDecision(finding, existingIssues)` first (`ignore` → skip, `update` → `updateFinding()`, `create` → `createFinding()`).

### Batched AUQ Triage (medium / low)

```js
AskUserQuestion({
  questions: [{
    question: `<N> medium/low findings to triage. How to handle?`,
    header: "Triage",
    options: [
      { label: "Create all (Recommended)", description: "File <N> issues with label from:test-runner — fastest; close any afterwards." },
      { label: "Review each", description: "Walk through findings individually with create/update/ignore" },
      { label: "Skip all", description: "Dismiss medium/low; only critical/high auto-filed" }
    ],
    multiSelect: false
  }]
})
```

- **Create all:** `triageDecision` per finding (`ignore` → skip, `update` → `updateFinding({iid: target, comment, ...})`, `create` → `createFinding({fingerprint, title, body, labels, ...})`).
- **Review each:** per finding, `triageDecision` + 3-option AUQ (Create / Update `#<iid>` / Skip).
- **Skip all:** dismiss and log `skipped: N medium/low findings (user dismissed)`.

Collect `created[]`, `commented[]`, `noop[]` for Phase 5. Never auto-merge MRs created by issue-reconcile.

## Phase 5: Report + JSONL Roll-up

Write `${RUN_DIR}/report.md` carrying verified `Target:` and single `report_header` verbatim (no second target header), URL mismatch or missing visited-URL evidence (never substitute target name for URL), and any incomplete marker on line 1:

```markdown
# Test Run Report

**Run ID:** <runId>
Target: <TARGET_KIND> <TARGET_URL>
<TARGET_HEADER>
**Target name:** <target>
**Profile:** <profile>
**Timestamp:** <ISO 8601>
**Duration:** <ms>ms

## Findings Summary

| Severity | Count |
|----------|-------|
| critical | N |
| high | N |
| medium | N |
| low | N |

## Check Breakdown

| Check | Findings |
|-------|---------|
| <check_name> | N |

## Issue Actions

- **Created:** <IIDs>
- **Commented:** <IIDs>
- **No-op (dedup):** <IIDs>

## Driver Exit Codes

| Driver | Exit Code |
|--------|-----------|
| playwright | N |
```

Append Schema v1 to `.orchestrator/metrics/test-runs.jsonl` (`artifact-paths.mjs:jsonlRollupPath()`) via `appendJsonlAtomic` (`scripts/lib/autopilot/telemetry.mjs`) — never `appendFileSync` (#376):

```json
{
  "schema_version": 1,
  "run_id": "your-target-app-1715688000123",
  "timestamp": "2026-05-14T07:30:00Z",
  "target": "your-target-app",
  "profile": "smoke",
  "drivers": ["playwright"],
  "finding_counts": {"critical": 0, "high": 2, "medium": 5, "low": 3},
  "issues": {"created": [388, 389], "commented": [], "noop": [380]},
  "exit_code": 0,
  "duration_ms": 12345
}
```

`exit_code`: `0` if no critical/high auto-created, else `1`. Emit:
`Test Runner complete: run_id=<runId> findings=[total] issues_created=[N] duration=[ms]ms`

## Guards & References

- Never use `@playwright/mcp` (R5 hard-gate, `scripts/lib/validate/check-playwright-mcp-canary.mjs`, 4× token cost).
- Keep all AX dumps and screenshots under `${RUN_DIR}`, never in prompt context.
- Companions: `soul.md`, `rubric-v2.md`, `rubric-v1.md`.
- Modules: `scripts/lib/test-runner/fingerprint.mjs`, `scripts/lib/test-runner/human-checks.mjs`, `scripts/lib/test-runner/artifact-paths.mjs`, `scripts/lib/test-runner/issue-reconcile.mjs`.
