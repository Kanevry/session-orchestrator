# Session Plan: Special Cases

> Sub-file of the session-plan skill. Read only the section `SKILL.md` sends you to, when its condition holds.

## Foreign channels

> Condition: an `agent-mapping` value starts with `agy:`, `codex:` or `cursor:` (Step 1.5).

- **`agy:<model>`** (Google's Antigravity CLI, #2420) is available when all of these hold:
  - the host's consent in `owner.yaml` (`foreign-dispatch.allow: [agy]`, else `agy-needs-host-consent`). Check it with the command in `docs/owner-config-schema.md` of the plugin repository, never by reading the file.
  - macOS, and `agy` 1.6.0 or later on `PATH` (`agy --version`; an older one ends as `exit-nonzero`, #2549).
  - the model is listed by `agy models` (the listing only answers for a logged-in account).

  Read `agy usage` before and after the wave; every session on the account shares the quota.
- **`codex:<model>`** (`codex exec`, #2485) is available when `codex --version` answers. Measured with codex-cli 0.179.0; an older version that does not know one of its switches ends every run as `exit-nonzero`. Login, quota and model ID show only at dispatch. The plugin never picks or switches the account.
- **`cursor:<model>`** still parses, but the channel is closed (#2558). Treat it as unavailable.
- **Unavailable** (binary missing, not logged in, closed): warn the user and use auto-discovery for that role. Never hard-fail the plan.

Two constraints go into the plan. `skills/wave-executor/references/wave-loop-dispatch.md` § Third branch: foreign-model dispatch owns the contract.

1. An `agy:` or `codex:` mapping is INERT for any `never_foreign` role; the adapter refuses it. These are impl-core, security-review, migration, release, secrets, incident, refactor-crosscut, the agent-mapping keys security, db, compliance, and any name with the word review(s), reviewer, merge, verdict, judge or judg(e)ment (#2509).
2. Every foreign run requires a MANDATORY Claude semantic diff-review before merge-back. Plan that review as work.

## Ultradeep waves

> Condition: STATE.md frontmatter carries `session-profile: ultradeep` (Step 2).

- **Caps:** take each wave's cap from its `agentCap` in the shape. Caps are ceilings, not targets. The Quality wave's cap is still EARNED per Step 3 (`qualityEarned: true`).
- **Wave 1** has two disjointly scoped, read-only groups that share the wave's cap: **Research** agents (web-enabled, see `skills/wave-executor/SKILL.md` § Ultradeep Profile) and **Code-Discovery** agents (repo-only).
- **Research** briefs and synthesis follow the [Research Evidence Contract](../../_shared/research-evidence.md): material findings keep source revision/date, evidence basis, local equivalent, disposition, and a falsifiable next check when uncertain. No external search is mandatory; repository evidence is enough when proportionate to the task.
- **Wave 2, the Synthesis-Gate** (`agentCap: 0`, `coordinatorDirect: true`), dispatches NO agents. The coordinator consolidates wave 1, writes `docs/audits/<YYYY-MM-DD>-<slug>.md`, and asks ONE blocking `AskUserQuestion` before wave 3. It writes only its own artifacts (audit report, STATE.md, plan).

Spec: the internal ultradeep session-profile PRD (2026-09-06, not in the public mirror) § 5 and AC-4.

## Docs role dispatch

> Condition: `docs-orchestrator.enabled: true` (Step 2). Count the Docs tasks synthesized in Step 1.8.

- `len(docs-tasks) == 0` → **skip the Docs role**: no wave slot, no `docs-writer` agent (empty-role rule).
- `len(docs-tasks) == 1` → **inline with the Finalization wave**: one `docs-writer` agent beside the Finalization agent, with no overlapping files (Step 3.5).
- `len(docs-tasks) >= 2` → in this order:
  1. Impl-Polish has capacity left (below `agents-per-wave`): add the `docs-writer` agents there as a sub-slot. They MUST NOT share file scopes with any `code-implementer` agent of the same wave (Step 3.5).
  2. Impl-Polish is full: add a dedicated Docs slot in the closest wave with capacity, preferably the wave immediately before Finalization.
- **NEVER add a 6th wave** for Docs. Docs always occupies an existing wave slot.

## Wiring-Lock

> Condition: ≥2 tasks have `Wiring:` rows in the same shared registration file (Step 3.5 point 0, #2466).

a. Remove that file from every implementing task's `Files:`. MOVE (never copy) those `Wiring:` lines out of the tasks. Each task keeps `Wiring: none — <piece> → <file> wired by Wiring-Lock task <id>`, exports or names its piece, and does not report it as `UNWIRED`.
b. Create ONE Wiring-Lock task on a single agent. Its `Files:` are the shared registration files, its `Wiring:` lines are all moved lines. Place it in the next implementing wave after the fan-out (role Impl-Core or Impl-Polish, including a combined Impl-Polish+Quality wave).
   When no implementing wave follows, the coordinator does the task itself, right after that wave's agents return and before its inter-wave gate. Then the shared registration files go into the coordinator's own `coordinator.json` record of that wave, folded into the per-wave scope like any agent's (`docs/scope-collision-guard.md` § The two-shape trap). Without it, strict scope enforcement blocks the coordinator's edit (#2467).
c. Never let that wave be dropped as empty while it holds a Wiring-Lock task.
d. Record in Risk Mitigation: "Wiring-Lock: <files> wired by <agent|coordinator> after <N> implementing agents".

## Contract-Lock

> Condition: ≥2 agents in the SAME wave depend on one shared contract surface that none of them owns (Step 3.5 point 6, #730/H1).

a. Extract the shared contract into ONE **Contract-Lock** task on a single agent. REMOVE the contract file from every impl agent's file scope, so the remaining scopes are disjoint.
b. Order it BEFORE the N implementation agents: as the final task of the preceding wave, or as a serialized first slot in this wave. For the second, annotate the wave-plan item `contract-lock: true` (`skills/wave-executor/references/wave-loop-preflight.md` § Contract-Lock Serialization).
c. Give the N follow-on agents READ-only reference to the locked file and disjoint write scopes. Keep the contract file OUT of their allowedPaths.
d. Record in Risk Mitigation: "Contract-Lock: <file> locked by <agent> before <N>-way fan-out".
