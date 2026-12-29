---
name: test-audit
description: >
  Gate, audit, or prune tests under a coverage guard with written evidence and
  caught mutations. Triggers: /test-audit, "audit the tests", "prune the test
  suite", "remove low-value tests", "test diet", "is this test worth adding".
user-invocable: true
disable-model-invocation: true
argument-hint: "[gate|audit|campaign] [scope] [--goal \"<goal>\"]"
model: inherit
---

# Test Audit

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in commands.

Complements `.claude/rules/test-value.md` (TV-001..TV-005). Missing `.claude/rules/` files (`test-value.md`, `receiving-review.md`, `parallel-sessions.md`, `bash-harness-pitfalls.md`) fall back to plugin `rules/always-on/`.

## Invocation

`/test-audit [gate|audit|campaign] [scope] [--goal "<goal>"]` — args: **$ARGUMENTS**.

- `gate`: write gate before adding a test (default when adding a test).
- `audit <scope>`: focused pass on path/glob/module (default when scope given).
- `campaign <scope>`: repo/subsystem in lanes; only on explicit `campaign`. Read [references/campaign.md](references/campaign.md) first.
- Missing scope: ask once via `AskUserQuestion` with largest test dirs (headless: § Lead-guided runs).

## Goal (audit and campaign)

State in first output and report. Default without `--goal`:

> Remove at least 20 % of the least useful tests, measured in test lines. Total coverage stays within 2 percentage points of M0, and no production file drops below its own M0 coverage.

Count CI-run test files only; report outside-include files separately ([references/campaign.md](references/campaign.md) § Measurements, § Goal accounting). Never break evidence rules for the goal — name the blocker; zero changes is valid.

## Mode 1: write gate

Answer all four before writing a test:
1. Observable behaviour, invariant, or independent contract protected?
2. Credible regression turning it red?
3. Why no existing test catches it? Grep first (TV-004); extend table/fixture over duplicating.
4. Needs a production seam (export, flag, hook, injection param) without production callers? Move to the real boundary. One caller is API only if reachable via public entry (`exports`, index, another repo); else seam.

Fail on any junk pattern unless keep list names its sole contract. Show regression tests red on pre-fix code for the right reason first; cover once at owning boundary. `no-tests-needed: <reason>` is valid (TV-001).

## The value bar

Judge by assertions, never name.

**Junk patterns** (D, C, F):
- no assertion, or self-comparison / identity copy;
- copied inventories, exports, manifests, or fixtures restating source;
- test-local copy of another repo's schema/contract checked against test-local payloads;
- exact source/import/string greps where behavioural check exists;
- expected value computed by helper under test;
- mock implements asserted behaviour, or one mock stands in for different APIs;
- negative control passing for unrelated reason (early exit / unreachable rejection; security check hitting only length/prefix → usually F);
- name promises more than assertion checks;
- date-dependent assertion (urgent F with fixed clock);
- `.md` prose/structure pin (TV-002c) unless project instruction file mandates it (then R);
- sole caller of dead production code: D only with removing that code (own `code-implementer` commit; owner decision if public API), else O.

**Keep list** (TV-002): independent proof for public API, protocol, production-read config (test-only reader = seam), migration, storage format, security control, release step, data-protection rule, call ordering, or credible regression. Static/slow is no deletion reason. Doubt → R.

**Accidental coverage** (incomplete mock catch-branch, dangling timer): replace with contract test (fake timers, explicit failing mock), never restore accidental duplicate.

## Ledger marks

One mark + evidence line per declaration (parametrised table = one unless rows differ):

| Mark | Meaning | Required note |
|---|---|---|
| R | keep | the contract and the bug it catches |
| F | keep the contract, repair the assertion | what the assertion misses today, and the mutation the repair must catch |
| C | consolidate into a keeper | the keeper test that absorbs it |
| D | delete | the remaining proof, or why no contract exists |
| N | new test | only after passing the write gate |
| B | red on the baseline (from the P1 / M0 pass/fail list only) | possible product bug: never deleted, becomes an issue |
| O | owner decision pending: keep | the open question and the candidate's line count; listed in the MR under open decisions, never folded into R |

Untested suspected bugs → ledger _Issues_ (`file:line`, expected vs actual) → follow-up issues, never red MR tests.

## Evidence before any C or D

All eight required in ledger before edit:
1. `file:line` and exact test name.
2. Failure it actually detects.
3. Non-test callers of covered code.
4. Remaining keeper proof, or why none needed.
5. `git log -S "<identifier>" -- <file>` and why test/seam exists.
6. What deletion unlocks (test-only export, wrapper, dead path).
7. Risk and focused re-check command.
8. Proposed mutation (id, `src/file:line`, patch diff) turning keeper red; or `NOCONTRACT` row for D removing no contract ([references/campaign.md](references/campaign.md) § Mutation manifest).

## Falsification

Make one targeted production mutation (flip condition, drop field, change contract byte) per contract behind C/D/F so keeper (C/D) or repaired test (F) turns red. Marks sharing keeper + contract may share one mutation id. Whole-body `throw` is pre-filter only.

- Apply via `git apply`, run test, reverse via `git apply -R`, prove restore via `git diff --exit-code -- <prod-file>` (or pre-mutation checksum if dirty). Leftover diff aborts. Run manifests with [references/mutate.sh](references/mutate.sh) ([references/campaign.md](references/campaign.md) § Mutation manifest). Prove red from runner summary (`Tests N failed`), not exit code alone; keep outputs.
- Never mutate a shared checkout or while tests run. Binding run is coordinator's offload worktree: `offload run <repo> -H <host> --job ta-<repo>-<purpose> -- <command>`, reused via `--no-sync` (`remote-hosts:` in Session Config; `remote-offload` skill; [references/campaign.md](references/campaign.md) § Measurements). Agent pre-checks run only in private copies outside repo ([references/campaign.md](references/campaign.md) § Pre-checks), never as proof.
- Log: `file:line`, diff, red test, restore proof.
- Per-file coverage backstop checks lines, branches, functions, statements. On drop, inspect vitest `--coverage.reporter=json` and restore contract in keeper with caught mutation (restore deleted test verbatim only if genuine proof; accidental coverage per § The value bar gets a contract test).
- Falsify Bash harnesses first under `bash` (not zsh, `.claude/rules/bash-harness-pitfalls.md`): broken input must exit non-zero and write FAIL.

## Mode 2: audit

1. Read project instructions + test rules; check coverage provider and CI scope; record M0 at pinned SHA ([references/campaign.md](references/campaign.md) § P1, § Measurements).
2. Read all in-scope tests + production owners, callers, history. For larger scopes dispatch read-only `qa-strategist` writing `/tmp/<audit>/ledger-<lane>.md` and returning count line; coordinator assembles ledger. Above one lane (~2,200 test lines or 150 declarations, [references/campaign.md](references/campaign.md) § P2): ask for `campaign` before step 3.
3. Write ledger with marks and evidence.
4. Keepers first, uncommitted: `test-writer` repairs F, absorbs C, deletes C/D. Agents never commit (PSA-007, `.claude/rules/parallel-sessions.md`).
5. Falsify all C/D/F; commit only when every run row is `CAUGHT`. Seam removal = separate `code-implementer` commit.
6. Read-only preservation review (`session-reviewer` or `pr-review-toolkit:pr-test-analyzer`): check lost proofs and unfailing assertions; restored contracts need caught mutations.
7. Measure M1 with same commands and report.

## Mode 3: campaign

Read [references/campaign.md](references/campaign.md) completely before P1 and follow it.

## Never without the owner

Ask via `AskUserQuestion`, and do not work around a refusal. A headless or lead-guided run (§ Lead-guided runs) without that tool takes the answer the brief or this list already gives and logs it; anything else becomes an O mark plus an entry in the run's parking file (the report's _Parked_ section when the brief names none), never a workaround:

- changing coverage thresholds, include/exclude lists, or runner config (never `autoUpdate`);
- deleting or skipping e2e, Playwright, or real-database suites;
- editing CI config or git hooks;
- updating snapshots with `-u`;
- adding any dependency, a mutation-testing tool or a missing coverage provider included (raised in P1, with the three options in [references/campaign.md](references/campaign.md) § P1);
- fixing a product bug found on the way (it becomes an issue);
- removing a seam whose removal changes a public contract (`stop-and-escalate`, RCR-007 in `.claude/rules/receiving-review.md`);
- merging.

## Lead-guided runs

See [../_shared/lead-guided-mode.md](../_shared/lead-guided-mode.md). No question ends the turn:
- **Missing scope**: brief's scope; else audit (never campaign) on largest test dir fitting one lane, logging larger dirs rejected.
- **Over one lane without `campaign`**: narrow to one lane and log; campaign only if brief says `campaign`.
- **Write gate & marks**: decide from evidence.
- **§ Never without the owner & P4 checkpoint**: use brief's answer and log; else park as O + parking entry (named owner queue if any) and stop after P4 per campaign.md. Evidenced C/D deletions land on draft MR branch; merging stays owner class.
- List decision lines under `### Autonome Entscheidungen` beside _Parked_; end as report.

## Stop and success

Stop on: foreign edit/lock in scope (PSA-002); non-empty restore diff; M0 unreproducible; 2 review cycles without fewer findings (RCR-008: land smallest safe subset); lane budget overrun.

Done when: gate green at MR SHA; no more flakes than at M0, no file below its M0 coverage; every C/D/F has evidence + caught mutation (or D has `NOCONTRACT` + ledger evidence); prod diff vs `main` outside test globs and `docs/audits/` is empty (except seam commits and owner-approved changes); preservation review clean; goal met or blocker named; MR pipeline finished and recorded.

## Output

- `docs/audits/<date>-test-audit.md` (report) and `docs/audits/<date>-test-audit-ledger.md` (ledger) in target repo.
- Draft MR `test(audit): <scope> Test-Audit <date>` (commitlint subject case): M0/M1 table, R/F/C/D/N/B/O per lane, keeper per contract, mutation table, kept false alarms, prod vs test lines, zero-prod-diff proof, owner decisions (every O), pipeline result.
- Coordinator commits: one per lane (owner before cross-cutting), seam removal separate, audit docs separate ([references/campaign.md](references/campaign.md) § P6, § P9).
- Follow-up issues: every B, _Issues_ entry, flake, contract-changing seam, unimplemented N.

Inspired by openclaw/openclaw `.agents/skills/test-audit` @ 80930af (MIT, Copyright (c) 2026 OpenClaw Foundation); rewritten for session-orchestrator.
