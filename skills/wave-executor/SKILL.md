---
name: wave-executor
user-invocable: false
tags: [orchestration, execution, agents, waves]
model: inherit
model-preference: opus
model-preference-codex: gpt-6.3-astra
model-preference-cursor: claude-sonnet-4-6
description: >-
  Use to carry out the agreed session plan wave by wave with parallel subagents: dispatch, checks between waves, plan changes, progress in STATE.md. Trigger: /go, after a plan was presented.
---

# Wave Executor Skill

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in every command. Shell variables do not survive between tool calls.

> **State files** live in the platform's state directory (`<state-dir>`): `.claude/` (Claude Code), `.codex/` (Codex CLI), `.cursor/` (Cursor IDE) or `.pi/` (Pi). Shared metrics (sessions.jsonl, learnings.jsonl) live in `.orchestrator/metrics/`. Tool mappings: `skills/_shared/platform-tools.md`.

## Execution Model

You are the **coordinator**. You do NOT implement, you orchestrate.

**Order.** Phase 0 (bootstrap gate) → 0.5 (peers) → Pre-Execution Check → Pre-Wave 1a (start ref) → 1b (STATE.md) → the wave loop, once per wave → Completion.

**Each wave that dispatches agents**, in the reading order of [`wave-loop.md`](wave-loop.md):

1. **Scope manifest, before any dispatch.** Route by quota, then write BOTH shapes (#1020): one `<state-dir>/filescopes/wave-<N>/<agent-id>.json` per agent, and the per-wave aggregate of `{id, files}` records with the `coordinator` record in it. `scripts/materialize-wave-scope.mjs` writes both. Assert disjoint scopes, then compute `allowedPaths`; never type it by hand. Writing only one shape is a silent ALLOW.
2. **Pre-dispatch checks and prompts.** With `persistence: true`, `coordinator-snapshot.mjs` first backs up uncommitted coordinator work in a stash, as protection from merge-back collisions (`references/wave-loop-dispatch.md` § Pre-Dispatch Coordinator Snapshot).
3. **Dispatch** in batches of 3–4 `Agent()` calls per message.
4. **Verify the started set**, then wait until ALL agents have completed.
5. **Restore your CWD, then review** every output, run the inter-wave gate and the reviewers.
6. **Adapt the plan, update STATE.md, report progress.** Only then the next wave.

**Hard rules**

- **NEVER** go past Phase 0 while the bootstrap gate is closed.
- **NEVER** skip the scope manifest or the started-set check. Skipping either fails silently.
- **NEVER** count launch acks as completions. Started = an `agent-<id>.meta.json` sidecar exists; completed = the task-notification arrived (`wave-loop.md § Started-Set Verification`). `run_in_background: true` is allowed and recommended for wave dispatch.
- **NEVER** skip the inter-wave review, and **NEVER** start the next wave while the previous one has unresolved failures.
- **NEVER** dispatch more agents than `agents-per-wave`.
- **NEVER** let a dispatched agent commit (PSA-004, PSA-007). Agents report STATUS lines; the coordinator alone decides on commits, at session end.
- **NEVER** put a decision to the user as prose or a numbered list. Use `AskUserQuestion` (§ Coordinator User Interaction).
- **NEVER** let waves run without reporting progress to the user.

## Phase 0: Bootstrap Gate

Read `skills/_shared/bootstrap-gate.md` and run the gate check ONCE, at the start of `/go`, not before each wave (`bootstrap.lock` does not change within a session).

- **OPEN** → continue with Phase 0.5, then the Pre-Execution Check.
- **CLOSED** → invoke `skills/bootstrap/SKILL.md` (on a harness without a Skill tool, read that file and follow it) and wait for completion before proceeding.

<HARD-GATE>
Do NOT proceed past Phase 0 if GATE_CLOSED. There is no bypass. Refer to `skills/_shared/bootstrap-gate.md` for the full HARD-GATE constraints.
</HARD-GATE>

## Phase 0.5: Parallel-Aware Preamble

> Skip silently when `persistence: false` in Session Config.

Run `skills/_shared/parallel-aware-preamble.md` (§ Implementation). It finds other active sessions with `findPeers(repoRoot, { mySessionId })`, classifies the caller with `classifyMode(callerMode)`, and asks on conflict.

- `PASS_THROUGH` → continue.
- `PROMOTION_OFFER` → the user picks Worktree-Promotion (calls `enterWorktree()`), in-place + Deviation, or Abbrechen, per `skills/_shared/parallel-aware-auq.md`.

Also run `node "${CLAUDE_PLUGIN_ROOT}/scripts/session-mode-gate.mjs" --mode <type> --repo-root <project root> --running`.

- `<type>` is THIS session's type from session-start or the agreed plan. Take it from STATE.md only when this session resumes exactly that plan (`status: active` or `paused`). When neither applies, skip the call: a foreign or finished plan would record a type that blocks others.
- `EXCLUSIVE_BLOCKED` → print one line naming `blockingSession` and continue. Non-zero exit → one WARN line and continue.

## Pre-Execution Check

**First, before any express-path or housekeeping shortcut:** check [User-authorized housekeeping execution deviation](../session-plan/SKILL.md#user-authorized-housekeeping-execution-deviation). If it is active, use the actual agreed plan's counts and execution fields, keep `session-type: housekeeping`, and follow the normal scope, dispatch, verification and review flow. The coordinator-only default's zero agent cap and serial shortcut do not apply. Confirm that the plan records the original user request; reuse that authorization, do not ask again about the same shape.

Before the first wave:

1. `git status --short`: ensure a clean working directory (commit or stash if needed).
2. Verify no parallel session conflicts (unexpected modified files).
3. Confirm the agreed plan is still valid (no new critical issues since planning).
4. Run `command -v jq` before you use a shell snippet that calls it. The scope and command hooks run without `jq`: keep the configured `enforcement` value in `wave-scope.json` whether or not `jq` exists.
5. **Read Session Config** per `skills/_shared/config-reading.md` into `$CONFIG`: `persistence` (default: true), `enforcement` (default: warn), `isolation` (default: auto), `agents-per-wave` (default: 6), `max-turns` (default: auto), `pencil` (default: null).
   - **`agentCap` and `maxTurns` per wave come from the RESOLVED SHAPE:** `node "${CLAUDE_PLUGIN_ROOT}/scripts/session-shape.mjs" --repo-root "$PWD" --session-type <session-type> [--profile <session-profile>] [--known-scope true|false]` (module `scripts/lib/session-shape.mjs`). `agents-per-wave` with its per-type override, e.g. `6 (deep: 18)`, CLAMPS the shape's `agentCap`. The shape expands `max-turns: auto` per type. For the user-authorized housekeeping deviation, use the actual plan's bounded execution fields instead.
   - **`### Execution Config` in the plan** takes precedence over `$CONFIG` for waves, agents-per-wave, isolation, enforcement and max-turns. `persistence` and `pencil` always come from `$CONFIG`. Section missing → `$CONFIG` alone.
6. **Session metrics** (if `persistence` enabled): keep this object in memory; session-end writes it to disk.
   - `session_id`: the STATE.md frontmatter `session` value, verbatim (the semantic label, = `semantic_session_id` in `.orchestrator/current-session.json`), never a constructed `<branch>-<YYYY-MM-DD>-<HHmm>`. `scripts/emit-session.mjs` attaches the raw UUID and token rollup only when the labels match.
   - `session_type`: from Session Config
   - `started_at`: ISO 8601 timestamp
   - `waves`: empty array, filled after each wave

## Pre-Execution: User Instructions

If the user gave instructions with `/go` (e.g. `/go focus on API endpoints`), add them verbatim to every agent prompt as a "**Priority Focus:**" section:

```
**Priority Focus (from user):** focus on API endpoints
```

They shift emphasis within the plan and never replace it. On a conflict, note it and follow the plan.

## Pre-Wave 1a: Capture Session Start Ref

Before Wave 1, capture the current commit of the session's OWN checkout: the tree where its STATE.md lives (repoRoot), which in a promoted or EnterWorktree session is the worktree (#1652). It is the same value as STATE.md's `session-start-ref`:

```bash
SESSION_START_REF=$(git -C "<session checkout (repoRoot)>" rev-parse HEAD)
```

Keep it in the coordinator's context for the whole session, NOT in individual agent prompts. The simplification pass (Quality wave) and the session-reviewer dispatch need it. It covers this checkout only. Commits in further worktrees of the session are recorded as `orchestrator.session.work_tree` events and listed by `node "${CLAUDE_PLUGIN_ROOT}/scripts/session-commit-files.mjs"` (#1659; limits: `references/wave-executor-state-init.md`).

## Pre-Wave 1b: Initialize STATE.md

> Skip entirely if `persistence: false`, or if session-start Phase 1.5 left a foreign plan in place ("Not released", #2451).

Before Wave 1, read [references/wave-executor-state-init.md](references/wave-executor-state-init.md) in full and write `<state-dir>/STATE.md` (YAML frontmatter + Markdown body) as it says, Docs Tasks (A3 / #230) included. Then VALIDATE `total-waves` against the resolved shape. Never skip this step: a plan whose wave count the shape does not produce must never be dispatched silently.

## Wave Execution Loop

Read `wave-loop.md` in this skill directory and follow it for every wave. Its **Read WHEN** column gives the references in order. Every `wave-loop.md § …` citation in this skill resolves into those references.

### Mission-Status Updates (#340)

You keep the per-task mission status in STATE.md. Call `setMissionStatus(stateContent, taskId, status)` from `scripts/lib/state-md.mjs` and write the result back at once. These calls are coordinator decisions made after observing the wave loop: do NOT add them to `wave-loop.md`.

| Transition | When to fire |
|---|---|
| `brainstormed` → `validated` | User runs `/go` to approve the wave plan (all items simultaneously) |
| `validated` → `in-dev` | Agent for that wave-plan item is dispatched via `Agent()` tool |
| `in-dev` → `testing` | Quality wave begins and this item's implementation wave completed without failure |
| `testing` → `completed` | Quality-Lite gate passes (green) for this task's wave — coordinator confirms item done |
| Any → `brainstormed` | Item is discarded, re-planned, or rolled back |

- **`taskId` grammar (enforced):** `[a-z][a-z0-9]*(?:-[a-z0-9]+)*-\d+`, lowercase segments joined by single hyphens, ending in a bare digit run. Accepted: `m-1`, `docs-2`, `w2-1`, `w2-a-10`. Refused (`refused: 'id-grammar'`): `w2-a10` (digits fused onto a letter segment), `w3-p2` (no trailing bare-digit segment), `W3-I1` (uppercase), `Docs_2` (underscore). A refused write changes nothing: `setMissionStatusOnDisk` returns `{ written: false, reason: 'id-grammar' }` and logs a stderr WARN naming the id. Use matching ids from the start.
- Only update items whose `id` appears in the `### Wave-Plan Mission Status (machine-readable)` block of session-plan. Invent no new IDs.
- `setMissionStatus` creates a missing `## Mission Status` section. A STATE.md without it is valid: no tracking was started. The helpers never throw on bad input.
- `readMissionStatus(stateContent, taskId)` returns the current status or `null`; use it to check before a transition.

## Circuit Breaker & Worktree Isolation

Read `circuit-breaker.md` in this skill directory before the first dispatch. Apply it during every dispatch and every post-wave review: MaxTurns, STATUS lines, spiral and stagnation patterns, recovery, worktree isolation. You judge pagination-spiral, turn-key-repetition and error-echo yourself. The transcript tailer records psa007-git-write and status-partial with `source: "tail"`; its silence is not success.

## Coordinator CWD Discipline (#219)

`Agent` with `isolation: "worktree"` moves `process.cwd()` into the agent's worktree and does not move it back. Your next Edit/Write/Bash then lands on a worktree branch and is lost when that worktree is pruned.

1. **After every Agent() dispatch**, before reading its output, call `restoreCoordinatorCwd()` from `scripts/lib/workspace.mjs`.
2. **Use absolute file paths** for Read/Edit/Write.
3. **For any Bash git command**, `cd` inside a subshell (`cd /path && cmd`) or use `git -C /path <cmd>`. Do not assume CWD.
4. **When in doubt**, run `git rev-parse --show-toplevel`.
5. **Never `cd` into a worktree in your top-level shell.** Use `git -C <wt-path> ...` or a subshell.

## Coordinator User Interaction

Every mid-wave user decision (pause/continue, scope change, plan revision, choice between tracks or recommendations, risky recovery step) MUST go through `AskUserQuestion`. Rules: `.claude/rules/ask-via-tool.md` (AUQ-001 through AUQ-005). This includes every place in `wave-loop.md` that says "inform the user", "propose revised plan", "ask the user whether to…" or "report specific mismatches to user" when a choice is implied.

- It is a deferred tool in Claude Code: before the first question call `ToolSearch` with `"select:AskUserQuestion"` once. Do not skip the question to avoid the load.
- Option 1 always carries `(Recommended)` in the label. Each option has a one-line `description` with its trade-off.
- It is **not available inside dispatched subagents**. When an agent surfaces a decision, you ask; the agent never emits a prose question.

## Agent Prompt Best Practices

Each agent prompt MUST include:

1. **Clear scope boundary**: "You are working on [X]. Do NOT modify files outside [paths]."
2. **Full context**: file paths, current code structure, issue description. If a plan exists at `docs/plans/<feature>.md` for the wave's tasks (see `skills/write-executable-plan/SKILL.md`), include its path and tell the agent to follow its 5-step structure verbatim.
3. **Acceptance criteria**: measurable definition of done, plus the task's `Wiring:` lines from the plan (`skills/session-plan/wave-template.md`), copied verbatim with this sentence: "A piece counts as done only when it is connected at the named file. Report `WIRED: <piece> → <file>:<line>` for each line, or `UNWIRED: <piece> — <reason>` when you could not connect it." A task with `Wiring: none` gets no sentence.
4. **Injected blocks**: `<APPLICABLE-RULES>` from `scripts/print-applicable-rules.mjs`, computed once per wave from its `allowedPaths` (`wave-loop.md` § "Pre-Dispatch: Glob-Scoped Rule Injection (#336/#694)"), and `<LEARNINGS-INDEX>` from `scripts/print-learnings-index.mjs`, computed **per agent** from its own file scope (`wave-loop.md` § "Pre-Dispatch: Learnings-Index Injection (#1014)"). Do not hand-copy rule paths into the prompt.
5. **Testing expectation** (need-gated): "Before writing any test, name the concrete bug a NEW test would catch that the existing suite does not. No nameable bug → write NO test and report `no-tests-needed: <reason>` — that is a SUCCESS outcome, not a gap. With a nameable bug: exactly one test for it. Running existing tests is always mandatory."
6. **Commit instruction**: "Do NOT commit. The coordinator handles commits. Never `git stash`, `git add`, `git checkout --` or `git reset` either (PSA-007) — to compare against the pre-change state, read `git show HEAD:<path>` (or `git show <sha>:<path>`); it never touches the shared index."
7. **Turn limit**: the maxTurns instruction and the STATUS reporting instruction from `circuit-breaker.md`.
8. **Verification before completion**: before claiming any task done, run the verification command and quote the evidence inline (`.claude/rules/verification-before-completion.md`).

Each agent prompt MUST NOT include:
- References to other agents' tasks (isolation)
- Vague instructions like "improve" or "optimize" without specifics
- Assumptions about code state — provide the actual state

## Agent Memory-Proposal Capability (#501)

Wave agents may propose learnings through the `memory.propose` CLI. The coordinator asks about them at session-end Phase 3.6.3 (`skills/session-end/SKILL.md`) before they enter `learnings.jsonl` with `_provenance: agent-proposed@<wave-id>`. Limits: `memory.proposals.quota-per-wave` (default 5), `memory.proposals.confidence-floor` (default 0.5).

When `memory.proposals.enabled: true` (default) and the wave has Impl-Core, Impl-Polish or Quality agents, copy the "Memory Proposal Capability (optional)" block into each of their prompts from [references/wave-loop-preflight.md](references/wave-loop-preflight.md) § Pre-Dispatch: Memory-Proposal Block (#501).

## Session Type Behavior

### Housekeeping Sessions — the Maintenance Loop

**User-authorized execution deviation active?** Then initialize STATE.md with the actual plan's `total-waves`, record the deviation per [STATE initialization](references/wave-executor-state-init.md), write the normal per-agent and aggregate wave scopes (coordinator included), and run the normal dispatch, inter-wave checks and reviews. Keep the maintenance order and its coordinator-owned decisions below, but skip the serial mechanics list. Do not skip reviews because `session-type` is `housekeeping`.

Ordinary housekeeping is **ONE coordinator-direct wave**: `node "${CLAUDE_PLUGIN_ROOT}/scripts/session-shape.mjs" --repo-root "$PWD" --session-type housekeeping --no-event` resolves to `totalWaves: 1` with `coordinatorDirect: true` and `writes: true`. "Coordinator-direct" means **no wave-executor dispatch loop**, not zero subagents (`/evolve dialectic` dispatches the read-only `dialectic-deriver`).

**The maintenance loop.** Run it in this order, before the session's selected issues:

| # | Run | Gate | Artefact that proves it ran |
|---|---|---|---|
| 1 | `claude-md-drift-check` | unconditional | checker JSON (`errors`/`warnings` counts) |
| 2 | expired-learnings sweep | unconditional | `orchestrator.learnings.sweep_applied` |
| 3 | expired-generated-**rules** sweep — `node "${CLAUDE_PLUGIN_ROOT}/scripts/sweep-expired-rules.mjs" --horizon-days 7` (`--dry-run` first, then `--apply`; the horizon covers the gap to the next sweep, since Claude Code ignores `expires-at`, #1779) | AUQ-gated (it rewrites and can DELETE tracked `.claude/rules/*.md` files) | `orchestrator.rules.expiry_sweep_applied` |
| 4 | `/evolve analyze` | AUQ-gated (the operator approves the proposed learnings) | `orchestrator.evolve.completed` |
| 5 | `/reconcile` | AUQ-gated (rule proposals are never applied unasked) | `orchestrator.reconcile.completed` with `dry_run: false` |
| 6 | `/evolve dialectic` | AUQ-gated (the derived thesis is presented, not committed) | `orchestrator.dialectic.completed` |
| 7 | `/memory-cleanup` | AUQ-gated (deletions are operator-approved) | `orchestrator.memory.cleanup_completed` |
| 8 | `/backlog` (`node "${CLAUDE_PLUGIN_ROOT}/scripts/backlog-refine.mjs"`) | report unconditional; tracker writes AUQ-gated per `skills/backlog/SKILL.md` | `orchestrator.backlog.refine_completed` |
| 9 | quality sweep — `/security deps`, discovery probes, `/repo-audit`, quality pulse; procedure in [`../session-start/references/quality-sweep.md`](../session-start/references/quality-sweep.md) | runs only when the `quality-sweep` signal is due; issues and fixes by host-local `quality.autonomy` (`report`/`propose`/`act`); `act` fixes go on their own branch with gates and review, the exception to the mechanics below | `orchestrator.quality_sweep.completed` (`scripts/quality-sweep-emit.mjs`) |
| 10 | adopted material — sources named in NOTICE not compared for more than 90 days, dead references (skills/session-start/SKILL.md Phase 7 step 10) | report only, never updates anything | list in the Session Overview (no event) |

**What counts as run.** **Only the artefact counts as evidence**: a run claimed in prose without its event is not a run (`.claude/rules/verification-before-completion.md`). Row 10 has no event; its list in the overview is the evidence. The session-start probe `maintenance-due` (`scripts/lib/maintenance-due-banner.mjs`) says which rows are DUE. A row that is not due may be skipped, and the skip is reported. A row the operator declines is reported as declined, never as done.

**Row 3** runs directly after row 2: it reads each date from the store row 2 left behind (`learning-id` → `learnings.jsonl` `expires_at`). Before asking, show the operator the whole dry-run plan: every rewrite, every delete, every skip (`no-1to1-mapping`, `no-provenance-block`, `unreadable`, `no-counter-sentence`) and every unresolvable pair. A `no-counter-sentence` skip (GH#70) means the sweep leaves that file alone, deletion included, because it cannot read the counter sentence: report it as a skip, never as a defect. Contract: `docs/rule-authoring.md` § Consolidated rules → "The expiry sweep".

**Old entries in `.orchestrator/tmp/` (#2196): preview, ask, then remove.**

1. From the repo root run `node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/project-hygiene.mjs" --prune-tmp`. It removes nothing. It reports count, size and the oldest entries past 14 days, and what it keeps at any age (`TMP_RETAINED` in that file, lock files, checkouts, symlinks, unreadable entries).
2. Show the full listing (`--json`; the text names only 20 entries) and ask via AUQ, on every run. Files are deleted only with the owner's approval.
3. Only after a yes to that listing, run the same command with `--apply`. If time has passed since, list again first: a name that was not in the approved listing needs a new yes.
4. Without an answer, or in a headless session, do not pass `--apply`; report the preview.

**Mechanics for ordinary housekeeping, without the user-authorized deviation:**

1. Initialize STATE.md as normal (`session-type: housekeeping`, `total-waves: 1`).
2. Do NOT create `wave-scope.json`: no agent fan-out to constrain. Your own edits stay governed by the `coordinator.json` record.
3. Run the maintenance loop, then the selected issues, serially as coordinator actions. Git cleanup, SSOT refresh, CI fixes, branch merges and documentation also belong here.
4. Run Baseline quality checks after all tasks complete, not between tasks.
5. Skip session-reviewer dispatch, except for row 9's `act` fixes (own branch, gates, review).
6. End with a single commit summarizing all housekeeping work.
7. Leave `status: active`. `status: completed` is reserved for session-end (`skills/_shared/state-ownership.md`).
8. Proceed directly to session-end (`/close`).

### Feature Sessions
- **3 waves** (Impl-Core → Impl-Polish+Quality → Finalization) with **no Discovery wave**. Read them from the shape, not from this file: `node "${CLAUDE_PLUGIN_ROOT}/scripts/session-shape.mjs" --repo-root "$PWD" --session-type feature --no-event`
- Agent caps come from the shape's `agentCap` (4 for a feature wave), clamped by Session Config `agents-per-wave`
- Balance implementation speed and quality

### Deep Sessions
- **5 waves** from the shape (`--session-type deep`). The **Discovery wave is conditional**: pass `--known-scope true` when the scope is already established, and the shape drops Discovery, leaving 4 waves
- Agent caps come from the shape's `agentCap`, clamped by `agents-per-wave` with its per-type override (e.g. `6 (deep: 18)`)
- Extra emphasis on the Discovery and Quality roles; may include security audits, performance profiling, architecture refactoring

### Ultradeep Profile (`session-profile: ultradeep`)

A PROFILE over `session-type: deep`, not a fourth session type (`/session ultradeep`, `commands/session.md`). This section applies only when STATE.md frontmatter carries `session-profile: ultradeep`; everything else stays as for `deep`. Spec: the internal ultradeep session-profile PRD (2026-09-06, not in the public mirror).

- **Wave count and roles come from the shape:** `node "${CLAUDE_PLUGIN_ROOT}/scripts/session-shape.mjs" --repo-root "$PWD" --session-type deep --profile ultradeep --no-event` returns `totalWaves: 7` (Research+Code-Discovery → Synthesis-Gate → Impl-Core → Impl-Polish → Review-Panel → Quality → Release/Finalization). The profile OWNS its wave count: it reports `wavesConfigHonored: false` with the ignored Session Config `waves` value. Roles: `skills/session-plan/SKILL.md` § Role-to-Wave Mapping.
- **Wave 2 is coordinator-direct and dispatches ZERO agents.** Make NO `Agent()` call. Consolidate wave 1 into `docs/audits/<YYYY-MM-DD>-<slug>.md`, update STATE.md, and ask ONE **blocking** `AskUserQuestion` (confirm scope / narrow / abort). Wave 3 does not start until it is answered. Skipping the wave as "no tasks" is a defect (`skills/session-plan/SKILL.md` § Empty roles, coordinator-direct exception).
- **`max-turns` is per ROLE:** set each wave's `waves[].maxTurns` from the shape output on the dispatch. `maxTurns: null` = coordinator-direct, dispatches nothing.
- **Web tools are role-bound.** Only the Research agents of wave 1 receive `WebSearch` and `WebFetch`. **No write-capable agent may receive them**, neither in wave 1's Code-Discovery half nor in any later wave: never "Write/Edit" and "WebSearch/WebFetch" in one dispatch. Research findings carry URL + retrieval date (PSA-006, `.claude/rules/parallel-sessions.md`).
- **Budgets are not implemented** (HR-105). Nothing reads the PRD's `ultradeep.max-*` keys: do not invent one, and do not gate a wave on it.

## Error Recovery

| Situation | Action |
|-----------|--------|
| Agent times out | Re-dispatch with smaller scope |
| Agent produces broken code | Add fix task to next wave |
| Tests fail after wave | Diagnose in next wave, don't skip |
| Merge conflict between agents | Resolve manually, document |
| TypeScript errors introduced | Track count, run Full Gate per quality-gates by Quality wave |
| New critical issue discovered | Inform user, add to Impl-Polish+ roles if fits scope |
| Agent edits wrong files | Revert via git, re-dispatch with stricter scope |
| New critical issue discovered with broken behavior | Apply `skills/debug/SKILL.md` Iron Law 4-phase investigation before proposing a fix |

## Return Shape Contract (Autopilot Integration, #300)

When wave-executor is invoked as `sessionRunner` from `scripts/lib/autopilot.mjs::runLoop`, the value it returns drives the post-session kill-switches (`spiral`, `failed-wave`, `carryover-too-high`). The loop reads schema-canonical fields off the returned object — absent fields are treated as "no signal", so a partial implementation does not trip the post-session gates.

```js
// Returned by sessionRunner({mode, autopilotRunId}) — superset of session-record schema.
{
  session_id: string,                           // required (used since Phase C-1)

  agent_summary?: {                             // schema-canonical (session-schema.mjs)
    complete?: number,
    partial?:  number,
    failed?:   number,                          // > 0 → kill-switch: failed-wave
    spiral?:   number,                          // > 0 → kill-switch: spiral
  },

  effectiveness?: {                             // schema-canonical (session-schema.mjs)
    planned_issues?: number,                    // 0 → carryover gate is no-op (avoids div-by-zero)
    carryover?:      number,                    // / planned > carryoverThreshold → carryover-too-high
    completion_rate?: number,
    completed_issues?: number,
  },

  usage?: {                                     // schema-canonical (autopilot token-budget kill-switch, #355)
    output_tokens?: number,                     // cumulative output tokens for this session; absence → 0 (forward-compat)
    total_tokens?: number,                      // alternative name accepted as fallback
  },
}
```

**`autopilot_run_id` propagation:** under autopilot, `args.autopilotRunId` is the loop-level run id. The per-iteration `sessions.jsonl` record MUST carry `autopilot_run_id: <id>` so autopilot.jsonl and sessions.jsonl can be joined. Manual sessions write `null` or omit the field; readers treat both identically. See `skills/session-end/session-metrics-write.md`.

## Completion

After the Finalization wave completes successfully:
1. Report the final status to the user.
2. `persistence: true` → suggest `/close` to finalize the session. `persistence: false` → note that the session is complete (no STATE.md to close).
3. Do NOT auto-commit; `/close` does that with proper verification.
4. **With fleet integration** this report is the session's finished or waiting answer. Apply `skills/_shared/fleet-protocol.md` § Rücklauf an den Navigator (Pflicht) (wait case `fertig`, or `zug-<name>` when only a release train or pipeline is left) and, in this same turn, § Übergabe und Zug-Manifest: write the file, report „bereit zum Schließen“, stop monitors and background work, start nothing new, leave `/close` to the coordinator. End the report with the sentence `Bereit zum Schließen.` instead of the `/close` suggestion of step 2, with no question after it: the coordinator reads only the last 600 characters. Without fleet integration, nothing changes.

## Vault-Sync Diff Reporting (#327)

When the inter-wave Quality-Lite checkpoint runs vault-sync, first read [references/wave-executor-quality-gate.md](references/wave-executor-quality-gate.md) § Vault-Sync Diff Reporting (#327) and use the mode it names.

## Inter-Wave Quality-Gate (with Auto-Fix Loop — #521)

After each wave completes, before the next wave or session-end, read [references/wave-executor-quality-gate.md](references/wave-executor-quality-gate.md) and run the gate as it says. The gate after the Quality wave is always the Full Gate (#724 C6).

## Agent-Status Telemetry (#565)

With `persistence: true`, push a per-agent status at three anchors (dispatch, agent end, wave-end rollup) via `scripts/lib/agent-status.mjs`, as in `wave-loop.md § 3a-bis. Agent-Status Telemetry`. Best-effort: a push NEVER blocks a wave. The tmux `--with-status-pane` flag (`skills/tmux-layout/SKILL.md`) shows the feed.

## Frontmatter-Guard (#328)

An agent's scope includes vault paths (`~/Projects/vault/` or subdirectories such as `40-learnings/`, `50-sessions/`, `03-daily/`, `01-projects/`) → inject the schema snippet of `scripts/lib/frontmatter-guard.mjs` (`skills/frontmatter-guard/`) into its prompt, per `wave-loop.md` § Pre-Dispatch: Frontmatter-Guard Injection.

## Path-Cousin-Guard (#730.3)

An agent's scope includes a NEW file target → run the cousin-path check and inject its result before dispatch, per `wave-loop.md` § Pre-Dispatch: Path-Cousin-Guard Injection.

## Worker-Pool Dispatch (#415)

`worker-pool.enabled: false` (default, also without the block): small-batch dispatch, 3–4 `Agent()` calls per message, up to `agents-per-wave`; let each batch's tool-results (in background dispatch: the launch acks) return before the next. More than 4 in one message is forbidden: calls get dropped silently. `worker-pool.enabled: true` → `runWavePool()` from `scripts/lib/wave-executor/pool.mjs` instead; read `wave-loop.md § Dispatch Agents` for its settings and when to enable it.

End your answer with one line: `Next: /close` (Codex: `$session-orchestrator:close`) once every wave is done, or the open question that blocks the next wave.
