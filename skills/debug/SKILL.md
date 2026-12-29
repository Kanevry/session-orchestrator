---
name: debug
description: >-
  Use on any bug, test failure, build break, or unexpected behavior. Runs 4-phase root-cause
  investigation with a fast failing repro command before any fix, writing a .orchestrator/debug/
  artifact.
model: inherit
user-invocable: true
argument-hint: "[bug-description-or-issue-ref]"
---

# Debug Skill

## Invocation

Invoke `debug` with a bug description or issue reference as **$ARGUMENTS**. Without an argument, inspect recent errors and Git history if accessible, then confirm the failure with the user before Phase 1.

Use this skill for failing tests, broken builds, runtime errors, regressions, and integration failures. Route new features to planning. Keep unrelated refactors and style edits out of a fix.

## Phase 0: Bootstrap Gate (plugin only)

Check whether `../_shared/bootstrap-gate.md` exists next to this `SKILL.md`. Do not check the project's working directory for it.

- **Present.** Read it and run its check. Continue to Phase 1 only when OPEN.
- **Confirmed absent.** Standalone installation: skip Phase 0.
- **Cannot check.** Permission denied or missing file tools leave the gate unknown, which is not absent. Explain what cannot be verified, diagnose only from user-supplied evidence, and stop before any fix.

<HARD-GATE>
On GATE_CLOSED, follow that gate file's bootstrap instructions, wait for completion, and recheck. Stay in Phase 0 until OPEN. Urgency, a small change, or a skip request cannot bypass it.
</HARD-GATE>

## The Iron Law

**NO THEORY WITHOUT A RED COMMAND. NO FIX WITHOUT ROOT CAUSE FIRST.** Treat even an obvious typo as a hypothesis. Complete Phases 1–3 and write the Phase 1 artifact before editing fix code.

## Phase 1: Root Cause Investigation

If project access, commands, or artifact writes are unavailable, label hypotheses as unverified, list missing checks, and stop before any fix. Report files or test runs only with evidence.

1. **Record the exact symptom.** Copy the error, stack trace, and exit code into the artifact. Redact secrets and mark each redaction.
2. **Build a fast red command before forming any theory.** Run one deterministic command that shows this exact symptom, fails while the bug exists, and takes seconds, not minutes. Quote the command, exit code, redacted output, runtime versions, and relevant non-secret settings. Shrink the repro to the smallest failing case. For intermittent failures, loop or add load until the failure rate is high enough to debug, and record failures per attempt.
   - **If a red command is impossible:** stop before guessing a cause. Record in the artifact why it cannot be built, what you tried, and what measures the failure instead (for example a redacted trace, log dump, or temporary instrumentation).
3. **Narrow suspect commits.** Check actual diffs before blaming the latest change. When Git history is available:

   ```bash
   git log --oneline -20
   git diff HEAD~5..HEAD -- <affected paths>
   ```

4. **Trace upstream.** Inspect real values at each component boundary on the failing path. Where authorized, add tagged temporary diagnostics, rerun the red command, record inputs and outputs, and remove the diagnostics afterward.
5. **State one evidence-backed cause.** Verify every step against code or command output. Name one root cause in one sentence with confidence (`low|medium|high`). If evidence is insufficient, record the uncertainty and the next discriminating check before proposing any fix.

Write `.orchestrator/debug/<session-id>-<sequence>.md` using the contract below. Without a session ID, use today's date (`YYYY-MM-DD`). Start at sequence `1`, use the next unused number, and preserve existing records. Confirm the file exists before Phase 2.

## Phase 2: Pattern Identification

Record in Phase 2 of the artifact:

- Search history for recurrence (`git log --all --grep="<symptom keyword>"`) and check analogous paths (`git grep "<symbol>"`) when Git is available.
- Name the defect class (race, boundary error, encoding mismatch, async ordering, etc.).
- Describe the missing test that would have caught the failure.

## Phase 3: Impact Analysis

List affected files, callers, dependents, and transitive effects in the artifact. Note other paths sharing the cause, behaviors at risk, and regression checks.

## Phase 4: Solution

1. Confirm the cause, the completed Phase 1–3 record, and scope with the user. Propose the smallest fix for that cause.
2. Add a regression test where a suitable seam exists, watch it fail on the old behavior, then apply the fix.
3. Rerun the original red command and the project's test command (from Session Config `test-command` when present). Verify the symptom is gone and affected paths still pass.
4. **Two-failed-fixes stop.** If two fixes based on the same assumption fail at the same gate, pause before a third fix. Write the shared assumption in one sentence under **Assumption checked** in the artifact. Predict how one observable result would differ if that assumption were false, run that check, and record the result. If it contradicts the assumption, return to Phase 1. If inconclusive, keep investigating. Try a third fix only once an observation distinguishes the explanations.
5. Record the decision, changed files, test results, and open checks in Resolution. Add a commit SHA only if that commit exists.

## Artifact contract

```markdown
# Debug session: <topic>
Created: <ISO timestamp>
Session: <session-id>

## Phase 1 — Root Cause

### Error
[exact error, stack trace, exit code]

### Reproduction
[red command, exit code, redacted output, environment, frequency — or why no red command is possible and what measures instead]

### Suspect commits
[SHA, subject, evidence]

### Instrumentation data
[per-boundary observations]

### Hypothesized root cause
[ONE sentence] · Confidence: [low|medium|high]

## Phase 2 — Pattern
[recurrence, class, missing test, similar paths]

## Phase 3 — Impact
[files, callers, dependents]

## Phase 4 — Solution
[proposed fix and test cases]

### Assumption checked
[shared assumption, prediction if false, observation and conclusion, or not applicable]

## Resolution
[decision, SHA if applicable, changed files, tests and results]
```

## Orchestrator hand-off (plugin only)

When called from a workflow, pass the existing Phase 1 artifact path before any fix edit and keep fix code out of Phases 1–3.
