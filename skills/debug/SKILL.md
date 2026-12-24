---
name: debug
description: >-
  Use when encountering any bug, test failure, build break, or unexpected behavior — runs a 4-phase
  systematic debugging process before proposing any fix. Iron Law: NO FIXES WITHOUT ROOT CAUSE
  INVESTIGATION FIRST. Produces a `.orchestrator/debug/` artifact the fix must reference.
model: inherit
user-invocable: true
argument-hint: "[bug-description-or-issue-ref]"
---

# Debug Skill

## Invocation

Use the full name your client shows for `debug` in your chosen Session Orchestrator edition. Pass a bug description or issue reference as **$ARGUMENTS**. Without an argument, inspect recent errors and Git history if accessible. Confirm the likely failure with the user before Phase 1.

Investigate failing tests, broken builds, runtime errors, regressions and integration failures. Route new features to planning. Leave unrelated refactors and style changes out of a fix.

## Phase 0: Bootstrap Gate (Session Orchestrator only)

Look for `../_shared/bootstrap-gate.md` relative to the directory containing **this SKILL.md**. This is `skills/_shared/bootstrap-gate.md` in the plugin. Looking in the project's working directory cannot establish whether the plugin supplies the gate.

- **Present.** Read it and execute the check. Continue to Phase 1 only when OPEN.
- **Confirmed absent.** A standalone installation can skip Phase 0.
- **Cannot check.** Permission denied or missing filesystem tools leave the gate unknown. Explain what you cannot verify. Limit the response to a diagnosis based on evidence the user supplied and stop before any fix.

<HARD-GATE>
On GATE_CLOSED, invoke `skills/bootstrap/SKILL.md`, wait for completion and recheck. Stay in Phase 0 until the gate opens. Urgency, a small change or a request to skip cannot bypass it.
</HARD-GATE>

## The Iron Law

**NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST.** Treat even an obvious typo as a hypothesis. Run Root Cause, Pattern, Impact and Solution in order. Write the Phase 1 artifact before Phase 2 and complete Phases 1–3 before writing fix code.

## Phase 1: Root Cause Investigation

If project access, tests or artifact writes are unavailable, label unverified hypotheses, list outstanding checks and stop before any fix. Report a saved file or a test run only with evidence.

1. Copy the exact error, stack trace and exit code to the artifact. Redact secrets and mark redactions.
2. Reproduce with the smallest reliable command. Record runtime versions, platform, relevant settings without secret values and failures per attempt for intermittent cases.
3. Identify the smallest set of suspect commits. Check the actual diff before attributing the failure to the latest change. When Git history is available, start with

   ```bash
   git log --oneline -20
   git diff HEAD~5..HEAD -- <affected paths>
   ```

4. Trace the failure upstream. Inspect actual values at every component boundary on the failing path. Where authorized, add temporary diagnostics, run the reproduction and record input and output observations. Remove your diagnostic changes afterward.
5. Verify each step against code or a command result. Name one evidence-backed cause in one sentence, with confidence. If the evidence is insufficient, record the uncertainty and the next discriminating check. Continue investigating before any fix.

Write `.orchestrator/debug/<session-id>-<sequence>.md` using the contract below. Without a session ID, use today's date (`YYYY-MM-DD`). Start at sequence 1 and use the next unused number. Preserve existing records. Confirm the Phase 1 record exists before proceeding.

## Phase 2: Pattern Identification

Record the answers in Phase 2 of the artifact.

- Search history for recurrence with `git log --all --grep="<symptom keyword>"` and inspect analogous paths with `git grep "<symbol>"`.
- Identify the defect class, for example a race, boundary error, encoding mismatch or async ordering issue.
- Describe the missing test that would have caught the failure.

The full Session Orchestrator plugin also offers `tmux-layout`. With `--layout debug` it shows the shell, tests, debug notes and diff (ADR-0007).

## Phase 3: Impact Analysis

List affected files, callers, dependents and transitive effects in the artifact. Identify other paths sharing the cause, behaviors at risk and checks for regressions.

## Phase 4: Solution

1. Confirm the cause, the completed Phase 1–3 record and the user's scope. Propose the smallest change that addresses the cause.
2. Add a regression test where applicable, reproduce the failure on the old behavior and make the fix.
3. Run the original reproduction and the project's test command (`test-command` under Session Config when available). Verify the failure is gone and the affected paths still work.
4. If two fixes based on the same assumption fail at the same gate, pause before a third fix.
   Write the shared assumption in one sentence under **Assumption checked** in the artifact.
   Predict how one observable result would differ if the assumption were false.
   Run that check and record the result. If it contradicts the assumption, revisit Phase 1.
   If the evidence is inconclusive, keep investigating. Only attempt a third fix once
   the observation distinguishes the explanations.
5. Record the decision, changed files, test results and outstanding checks in Resolution. Add a commit SHA only if a commit actually exists.

## Artifact contract

```markdown
# Debug session: <topic>
Created: <ISO timestamp>
Session: <session-id>

## Phase 1 — Root Cause

### Error
[exact error, stack trace, exit code]

### Reproduction
[command, environment, frequency]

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

## Integration with wave-executor (Session Orchestrator only)

For `bugfix` tasks, `wave-executor` routes through this skill. A `code-implementer` task must reference the existing Phase 1 artifact path before any production edit. Keep fix code out of the three investigation sections.

## See Also (Session Orchestrator only)

- `skills/discovery/SKILL.md` surfaces problems for investigation.
- `.claude/rules/verification-before-completion.md` defines fresh verification.
- `agents/code-implementer.md` describes the implementation hand-off.
