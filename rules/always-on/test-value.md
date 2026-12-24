<!-- source: session-orchestrator plugin (canonical: rules/always-on/test-value.md) -->
# Test Value Over Test Volume (Always-on)

A test earns its place by catching a bug the existing suite would miss. Volume is a cost, not an achievement.

## TV-001: The Core Question (before writing any test)

Name the concrete bug this test would catch that the existing suite does not. If you cannot name it, do NOT write the test, even if the task says "add tests" — report `no-tests-needed: <reason>` instead. That report is a SUCCESS outcome, not a gap.

## TV-002: Deletion Is a Feature

A test MAY be deleted or consolidated without approval ceremony when it (a) fails TV-001's falsification check, (b) duplicates behaviour another test already covers, or (c) pins the prose or structure of documentation (`.md` content assertions; do not write them either). Count removals in your reported test delta — a negative test delta is a valid, reportable result.

## TV-003: Budget Corridor (advisory)

Target a tests:src LOC ratio of ≤ 1.60. Above that ceiling, the next quality pass is a CONSOLIDATION pass: no new test lands without removing a redundant one. The coverage floor still binds, but a drop caused by deleting worthless tests is not a regression. Measure the ratio with a script and cite its output, never by hand: tracked code under the test directory divided by all other tracked code, blank lines and comments included, on a clean tree. Never turn the ratio into a blocking gate or a ratchet: that would punish deleting worthless tests and reward adding production lines.

## TV-004: Duplication Check Before Writing

Grep for an existing test of the same behaviour first. Extend or parametrize that test instead of adding a sibling case or a near-duplicate file.

## TV-005: Where Bugs Are Actually Caught

Prefer, in this order:

1. Wiring/contract tests exercising the real production call shape.
2. Golden fixtures derived from real production records.
3. Repo-wide lint/AST gates for structural invariants.

Unit-test volume is the last resort, not the first.

## See Also

build-value.md · verification-before-completion.md · receiving-review.md · npm-quality-gates.md
