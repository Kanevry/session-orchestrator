# Wave Execution Loop

> Sub-file of the wave-executor skill. Read by the coordinator during wave dispatch.
> For pre-execution setup, session type behavior, and error recovery, see `SKILL.md`.
> Project-instruction file resolution: `CLAUDE.md` and `AGENTS.md` (Codex CLI) are transparent aliases — see [skills/_shared/instruction-file-resolution.md](../_shared/instruction-file-resolution.md). Wherever this loop mentions a project's `CLAUDE.md`, the alias rule applies.
> This index lists the required references in reading order. Read the linked files at the indicated steps (#1157, #2404).

## Read in this order

Per wave, follow the **Read WHEN** column. Complete both mandatory checks. A skipped check leaves no error or ledger entry.

| # | File | Governs | Read WHEN |
|---|---|---|---|
| 1 | [`references/wave-loop-scope-manifest.md`](references/wave-loop-scope-manifest.md) | The two-stage scope manifest — § 3.1 writes ONE `<state-dir>/filescopes/wave-<N>/<agent-id>.json` per agent (the array of path strings the `FILE-SCOPE` prompt injection, the Learnings-Index and `--assert-subset` read), § 3.2 writes the ONE per-wave aggregate of `{id, files}` records that `--assert-disjoint` / `--union` accept. Also `wave-scope.json`, the `blockedCommands` derivation, and the end-of-session teardown. | **MANDATORY-BEFORE-DISPATCH**. Before § 3.1 run [quota routing](references/wave-loop-dispatch.md#agent-type-resolution) once for planned and previously held tasks, including dependents. Include released tasks in § 3.1 and fold `coordinator.json` into the § 3.2 aggregate. A `coordinator-direct: true` wave runs § 3.1–3.3 with only the coordinator record. It skips routing, releases nothing and dispatches no agents. See file 2. Recheck held tasks before the next wave that dispatches agents (#2510, #2511). |
| 2 | [`references/wave-loop-preflight.md`](references/wave-loop-preflight.md) | Steps 0–1 cover self-report, scope baseline, resource gate, batch rules, the coordinator-direct exception, Started-Set Verification, new directories, path cousins and fact staleness. | Read after the manifest and before dispatch. Run Started-Set Verification after the batches return and before review (**MANDATORY-BEFORE-DISPATCH-COMPLETES**). A sidecar establishes start, a task-notification establishes completion. Never count launch acks. |
| 3 | [`references/wave-loop-dispatch.md`](references/wave-loop-dispatch.md) | Step 1 continues with agent-type resolution, foreign and remote channels, prompt injections and platform-specific dispatch. | Reuse the quota decisions made before § 3.1. Complete prompt preparation before dispatch, then return to Started-Set Verification in file 2. |
| 4 | [`references/wave-loop-review.md`](references/wave-loop-review.md) | Review outputs, collect open questions, capture metrics, adapt the plan, update STATE.md, record agent status and run the persona gate. | After the wave’s agents finish, restore the coordinator CWD before reading outputs. Follow review steps 1–3e, then file 5. Return here for step 7 through § 3b before § 4 below. Update STATE.md (§ 3a) before the next wave’s Scope Manifest. |
| 5 | [`references/wave-loop-review-gates.md`](references/wave-loop-review-gates.md) | Review steps 4–6 cover incremental verification, auto-fix, persona and session reviewers, UI and Pencil review. | After collecting open questions in step 3e and before capturing wave metrics in step 7. |

Turn budget, `maxTurns`, and stagnation recovery are unmoved: `circuit-breaker.md`.

### 4. Progress Update

After each wave, provide a brief status:

```
## Wave [N] ([Role]) Complete ✓
- [Agent 1]: [done/partial/failed] — [1-line summary]
- [Agent 2]: [done/partial/failed] — [1-line summary]
- Duration: [Nm Ns] (wall-clock from dispatch to completion)
- Tests: [passing/failing] | TypeScript: [0 errors / N errors]
- Design: [aligned/drift/mismatch — or N/A if not Impl-Core/Impl-Polish or no pencil config]
- Scaling: [unchanged / reduced to N / increased to N] — [reason]
- Adaptations for Wave [N+1] ([NextRole]): [none / list changes]
- [line printed by issue-balance, verbatim]
```

The last line is the issue balance so far (#2174); it never blocks a wave:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/issue-balance.mjs" --no-repo --session-id <session-id> --raw-session-id <rawSessionId> \
  --done <issues finished so far> --followups <follow-ups filed so far> [--finding-session]
```

Use the absolute path from the Plugin root line of the loading SKILL.md for `${CLAUDE_PLUGIN_ROOT}`.

**Shell variables used in this section:**
- `$WAVE` — the current wave number (the `<N>` in `<state-dir>/filescopes/wave-<N>/`).
- `$ROLE` — the wave's assigned role, resolved from the session plan's role-to-wave mapping ([preflight § 0](references/wave-loop-preflight.md)).
- `$STATE_DIR` — same value as the `<state-dir>` placeholder used elsewhere in this doc: `.claude` / `.codex` / `.cursor` per platform.
