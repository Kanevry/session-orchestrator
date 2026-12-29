# Wave Loop — Pre-dispatch checks and started-set verification
> Project-instruction file resolution: `CLAUDE.md` and `AGENTS.md` (Codex CLI) are transparent aliases — see [skills/_shared/instruction-file-resolution.md](../../_shared/instruction-file-resolution.md). Wherever this file mentions a project's `CLAUDE.md`, the alias rule applies.

> Resolve `SKILL.md`, `circuit-breaker.md` and `../_shared/…` in the original instructions from the wave-executor skill directory. Follow Markdown links relative to this file.
> Read after the [Scope Manifest](wave-loop-scope-manifest.md). Before any agent call, finish [dispatch preparation](wave-loop-dispatch.md#agent-type-resolution), including prompt injections. Apply Started-Set Verification after dispatch. The Third and Fourth branches are in [dispatch](wave-loop-dispatch.md).

## Wave Execution Loop

### 0. Wave-Executor Self-Report (C4 — #724)

Run this ONCE at the start of wave execution (before the first wave — not per-wave). The `PreToolUse` skill-invocation matcher does NOT fire for prose-invoked skills, so `wave-executor` is under-counted in `skill-invocations.jsonl` (verified gap: 0 `wave-executor` rows despite a 25-agent session). Emit one `selected` record here so telemetry reflects reality. Best-effort — a write failure NEVER blocks dispatch.

```js
import { appendSkillInvocation } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/skill-invocations-schema.mjs';
import { resolveLedgerPath } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/ledger-path.mjs';
try {
  await appendSkillInvocation(
    // In a linked worktree the main checkout's ledger when it is gitignored there (#1722).
    resolveLedgerPath('.orchestrator/metrics/skill-invocations.jsonl', process.cwd()),
    { timestamp: new Date().toISOString(), event: 'selected', skill: 'session-orchestrator:wave-executor', session_id: '<session_id>', phase: 'wave-execution' },
  );
} catch { /* telemetry is best-effort — swallow and continue to dispatch */ }
```

For each wave, resolve its assigned role(s) from the session plan's role-to-wave mapping:

**Empty waves:** If the session plan shows a wave with 0 agents (role had no tasks), skip it entirely:
1. Log in progress update: `## Wave [N] ([Role]) — Skipped (no tasks)`
2. Update STATE.md: increment `current-wave`, add to Wave History: `### Wave N — [Role] (skipped, no tasks)`
3. Proceed to next wave immediately
4. Do NOT write wave-scope.json for skipped waves

### 0a. Scope Baseline Freeze (S2 — #896)

Run this ONCE, immediately after the Self-Report above and before Wave 1 dispatches — never per-wave, same "before the first wave" anchor as the empty-waves rule above. Freezes the session's scope baseline into STATE.md frontmatter so the drift tripwire in [wave-loop-review.md](wave-loop-review.md) step 7a has a denominator to compare the rest of the session against.

```js
import { writeBaseline } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/scope-baseline.mjs';

const result = await writeBaseline({
  repoRoot: process.cwd(),
  intent: '<one-line session intent, from the agreed session plan>',
  ownerBoundary: '<the plan\'s file-scope boundary, e.g. the union of declared agent file scopes>',
  plannedFiles: <the RAW array of declared agent file-scope paths, unfiltered
    — the UNION of every wave's per-agent "Files:" specs. Pass the array as-is;
    `writeBaseline()` filters it internally via `DRIFT_EXCLUDE_PATTERNS`
    (the same `filterExcluded()` helper the S2 drift tripwire's numerator
    uses in wave-loop-review.md step 7), so both sides of the ratio are produced by ONE
    code path (#894 review finding F1 — the coordinator no longer has to
    remember to pre-filter in prose). MUST be an array — issue #903 removed
    the previously-accepted plain pre-counted-number call shape (it was an
    unverified re-entry vector for the same F1 filter-bypass bug); anything
    else is rejected up front with `reason: 'invalid-planned-files'`.>,
});
```

Best-effort — never blocks Wave 1 from dispatching. `result.written === false` with `reason: 'already-frozen'` is expected and silent (a prior wave-executor pass in this same session already froze the baseline — do not re-freeze, do not log). Log any OTHER `reason` (`invalid-planned-files`, `no-state-md`, `unreadable-state-md`, `lock-timeout`, `lock-fs-error`, `unexpected-error`, `size-ceiling`, `frontmatter-unsafe`, `foreign-state-md`) as an informational note in the wave progress update — none of these block dispatch.

Skip entirely when `persistence: false` in Session Config (no STATE.md exists in that mode).

### 0.5. Pre-Dispatch Resource Gate (#193)

Before dispatching agents, the coordinator runs a resource gate to decide whether the wave should proceed as planned, reduce its agent count, or escalate to coordinator-direct. Gated on `$CONFIG["resource-awareness"]` (default: true).

The agent caps of the fleet conditions (Auflagen file or Standard-Auflagen) and the memory emergency brake (< 15 % free by default) are no longer this gate's job: `hooks/pre-agent-cap.mjs` enforces them mechanically on every `Agent` dispatch and denies one above the cap (#1959; default 6 + 6, configurable via `agent-caps`, see `docs/session-config-reference.md` § Agent Caps). This gate stays for sizing and offload decisions.

```js
import {evaluateWaveResourceGate, formatGateReport} from "scripts/lib/wave-resource-gate.mjs";

const gate = await evaluateWaveResourceGate({
  config: $CONFIG,
  plannedAgents: <wave's planned agent count>,
  waveRole: "<Discovery|Impl-Core|Impl-Polish|Quality|Finalization>"
});
```

**Act on the decision:**

| Decision | Coordinator action |
|----------|---------------------|
| `proceed` | Dispatch at `gate.agents` (= `plannedAgents`). Include `gate.reasons` in the wave progress update (informational). |
| `reduce` | Dispatch at `gate.agents` (< `plannedAgents`). Log the reduction as a deviation in STATE.md. Include `gate.reasons` in the wave progress update. |
| `coordinator-direct` | Do NOT dispatch subagents. Coordinator executes the wave's tasks directly. Log as a deviation in STATE.md. Continue to `### 1. Dispatch Agents` only for stagnation-pattern detection wording — the section's execution is skipped. |
| `offload` (#1160) | The envelope carries `host` — `{ decision: 'offload', agents, host, reasons }`. Dispatch the offloadable roles to that alias via `dispatchRemote()` ([Agent-Type Resolution](wave-loop-dispatch.md#agent-type-resolution), `ssh:<alias>` branch) and the remaining roles locally at `gate.agents`. Review and merge-judgment tasks of an offloaded `Quality` wave stay local too (#2509): the adapter refuses them, and `gate.agents` is not reduced for local load, so start them one at a time. Placement, not reduction: log it in the wave progress update with the host named, since a wave that silently ran elsewhere is unreadable afterwards. |

**The offload witness is supplied, never probed (#1160).** The gate's own JSDoc states it: `@param {Record<string, boolean>} [opts.remoteReady] — #1160 readiness witness per declared host alias. The gate never probes the network itself; without a witness no host counts as ready and the decision stays local.` So an `offload` decision is impossible unless the coordinator passes one of two things alongside `config`/`plannedAgents`/`waveRole`:

- `remoteReady: { '<alias>': true }` — built from the SessionStart banner line `Offload <alias>: headless-ready=yes` (legacy `ready=yes` only without new readiness markers; `gate-ready` does not authorize Claude dispatch), which was measured at session start and needs no new network call here; or
- `probeFn: remoteReadyProbe` from `scripts/lib/wave-executor/remote-dispatch.mjs` — `@param {(alias: string) => Promise<boolean>} [opts.probeFn] — optional async witness, consulted only for aliases absent from `remoteReady`. Default null.` Use it when the banner is stale or absent; it costs a live probe per alias.

Passing neither is a valid choice, not a bug: the gate then behaves exactly as it did before #1160 and reduces locally.

With `offload-first: true` (#1465) the witness is mandatory for the switch to act: the gate may then place an offloadable role even on `proceed`, but without `remoteReady`/`probeFn` everything stays local exactly as before. In that case `gate.reasons` carries an extra `offload-first: … — staying local` line naming why — include it in the wave progress update's "Resource gate:" bullet like any other reason.

Reasons MUST appear in the wave's progress update under a "Resource gate:" bullet. Measurements (RAM free GB, CPU %, concurrent sessions) appear verbatim so the user can trust the decision.

Probe failures never block a wave — the gate returns `proceed` with a "probe failed (ignored)" reason and the wave continues at the planned count (with `offload-first: true` that `proceed` still goes through placement, so the answer can be `offload` with the same reason kept). A config without `resource-thresholds` (legacy pre-#166) returns `proceed` with `"resource-thresholds missing from config — gate skipped"` — a defensive fallback so the gate never crashes the dispatch loop.

**STATE.md deviation contract (#193):** when the gate returns `reduce` or `coordinator-direct`, append a single timestamped entry to `## Deviations` in `<state-dir>/STATE.md`. Use this exact format so future sessions and the evolve skill can mine for hardware-pattern learnings:

```
- [<ISO 8601 UTC>] Wave N resource-gate <reduce|coordinator-direct>: <gate.reasons[0]>. Measurements: ramFreeGb=<N>, cpuLoadPct=<N>, concurrentSessions=<N>. Planned agents=<M>, dispatched=<gate.agents>.
```

Skip the deviation entry on `proceed`, even when `concurrentSessions` warns — informational reasons belong in the wave progress update, not in deviations.

---

### 1. Dispatch Agents

When `worker-pool.enabled: true` in Session Config, dispatch via `runWavePool()` from `scripts/lib/wave-executor/pool.mjs` with `maxParallel = worker-pool.max-parallel || agents-per-wave` — the bounded cursor is the opt-in alternative that supersedes manual batching. Else fall back to the small-batch Agent() dispatch described below (3–4 calls per message, cumulative up to the wave's `agents-per-wave` cap).

**Worker-pool and background dispatch compose — neither replaces the other.** The pool is the opt-in for bounded-concurrency *pull* (how many agents may be in flight at once); background dispatch is the default *transport* (whether the coordinator's turn returns before an agent finishes). Pool workers may themselves background-dispatch. Adopting either removes no mechanism from the other, and neither adds a second mechanism to maintain.

**Worker-pool settings (#415).** `worker-pool.max-parallel` caps the concurrent workers and falls back to `agents-per-wave` when unset; set it lower on a memory-constrained host. `worker-pool.drain-timeout-ms` (default `10000`): when an abort signal fires mid-run (for example a MAX_HOURS kill-switch), each worker gets SIGTERM through its own AbortController, and the pool waits at most this many milliseconds before it returns partial results. Enable the pool when `agents-per-wave` is high (≥ 8) and the host is memory-constrained, or when you want to see agents complete one by one instead of waiting for all of them before the inter-wave checks. A config without the `worker-pool` block needs no migration: it uses the small-batch dispatch.

**Worker-pool timing note:** when `worker-pool.enabled: true`, per-agent start and end times are recorded individually in subagents.jsonl as workers pull from the cursor at different moments. Wave-level timings (for progress updates and metrics) are computed as first-worker-start to last-worker-finish, not as a uniform fan-out timestamp.

Use the **Agent tool** to dispatch this wave's agents. **`run_in_background: true` is the PLATFORM DEFAULT for wave dispatch, not a deviation of ours** — since Claude Code **2.1.232**, non-teammate agent spawns default to background in interactive sessions. Our own measurement 2026-08-22 (v2.1.239) is why that default is the right one for a wave: under blocking dispatch the coordinator was 143 s incapable of acting between an agent's mid-run escalation and its own next turn — escalation latency equals the batch's remaining runtime. Background dispatch returns turns to the coordinator between agent completions; a running agent received a queued message mid-run and answered ~9 min before its final report.

Dispatch in **SMALL BATCHES of 3–4 Agent() calls per message** (cumulative up to the wave's `agents-per-wave` cap). Large single-message fan-outs (>4 Agent() calls in one message) remain **FORBIDDEN** — fleet evidence (conf 1.0, 5 sessions) shows they drop Agent() calls SILENTLY (the coordinator receives fewer results than it dispatched, with no error), whereas serial / small-batch dispatch held 13/13 and 8/8. That evidence PREDATES backgrounding and is untouched by it; what backgrounding changes is the *cost* of batching, which is now near zero — a background batch returns its launch acks immediately, so batches no longer serialize the wave. Dispatch a batch, let its acks return, then dispatch the next, until every planned agent is started; then run **Started-Set Verification** below. The archived, private spec `docs/specs/2026-07-02-fleet-mining-followup-grill.md` (C4) records the batching-policy rationale. The `worker-pool.enabled: true` path (above) is the mechanised opt-in alternative to manual batching. <!-- path-check: historical -->

**Concurrency and batch size.** [Claude Code 2.1.349](https://github.com/anthropics/claude-code/releases/tag/v2.1.349) raised the default per-session concurrency limit from 20 to **64** subagents (**32** on machines with 4 GB of memory or less). `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` overrides that default. Keep batches at **3–4** to prevent silent drops within a single message. Revisit this rule when measurements show 100% delivery of more than four `Agent()` calls per message.

Read each wave's dispatch metadata from the session plan header (e.g., `(4 agents, parallel, isolation: worktree)`). When the plan specifies `isolation`, use it verbatim. When the plan does not specify, resolve the effective value via `resolveIsolation({ agentCount, sessionType, collisionRisk, configIsolation })` from `scripts/lib/wave-sizing.mjs` — the graduated default (#194) replaces the previous session-type-only switch. Pass the resolved value to each Agent() tool call per `circuit-breaker.md` (omit the parameter when resolved to `none`).

After resolving `isolation`, compute the wave's enforcement via `resolveEnforcement({ isolation, configEnforcement })` (same module) and write it into `wave-scope.json` under `enforcement`. When isolation resolves to `none`, enforcement auto-promotes from `warn` → `strict` unless the user explicitly set `off` — this ensures the scope hook is hard, not informational, when worktree-level isolation is absent.

Before dispatching, verify the wave's agent count does not exceed `$CONFIG.agents-per-wave` — if it does, warn the user and request plan revision.

`sessionType` for `resolveIsolation` is the session type the shape was resolved for, and the wave's `coordinatorDirect` and `writes` flags are READ FROM the shape's wave entry (`scripts/session-shape.mjs` → `waves[]`) rather than inferred from the role name. For the explicit housekeeping execution deviation defined in `skills/session-plan/SKILL.md`, read both flags from the actual agreed plan instead: the default housekeeping shape describes only its single coordinator-direct wave and cannot supply metadata for the custom waves. The dispatch-side marker is unchanged: the coordinator still keys the table below on `coordinator-direct: true` in the wave-plan item — the shape (or the authorized deviation's actual plan) says which waves are expected to carry it, the plan item is what the coordinator acts on.

**Coordinator-direct waves (`coordinator-direct: true`) dispatch NOTHING — and that is not a silent drop.** Keyed on the marker, never on a profile name (`skills/session-plan/SKILL.md` keys its matching empty-role exception the same way), so any future coordinator-direct wave inherits this:

| Step | Behaviour when the wave-plan item carries `coordinator-direct: true` |
|---|---|
| `Agent()` calls | NONE. Make no dispatch at all for this wave. |
| Scope manifest | Skip quota routing and release nothing. Run § 3.1–3.3 with only the `coordinator` record. Its `coordinator.json` and the computed union cover any direct edits. |
| § Started-Set Verification | Expected set is EMPTY. `planned = started = completed = 0` is the CORRECT reading, never `never-started` — do NOT re-dispatch. |
| Advancing to the next wave | BLOCKS on the wave's AskUserQuestion. This is the one wave whose purpose is to stop; never auto-advance past it. |
| STATE.md Wave History (§ 3a in `wave-loop-review.md`) | Record the wave with its role and `agents: 0`, so the wave count stays honest. |

Rationale and the first consumer (the ultradeep profile's wave 2, "Synthesis-Gate"): the internal ultradeep session-profile PRD (2026-09-06, not in the public mirror). Not restated here.

#### Contract-Lock Serialization (Pattern A, #730/H1)

When the session plan marks a wave task `contract-lock: true` (session-plan Step 3.5 step 6), dispatch that single agent ALONE as the first batch and WAIT for its **task-notification** (`<status>completed</status>`) before dispatching the disjoint fan-out batches — NOT for its tool-result, which under background dispatch is the immediate launch ack and would release the fan-out against an unfrozen contract (§ Started-Set Verification). The lock agent freezes the shared contract (interfaces/schemas/shared types/constants) so the N follow-on agents build against a fixed surface instead of racing to invent it. Never place the contract-lock agent in the same batch as the impl agents — its output is an input to theirs. The contract file MUST NOT appear in any follow-on agent's allowedPaths (read-only reference). If the lock agent reports STATUS: partial/failed, PAUSE the fan-out and surface the choice via AskUserQuestion (proceed with partial contract / re-dispatch lock / abort wave).

#### Started-Set Verification (fail-loud — #724, #1115)

Once all batches for the wave have been dispatched, verify the **started set** against the planned agent list (agents named in the session plan for this wave, plus previously deferred tasks now eligible under § 3.1, minus tasks still waiting for quota, prerequisites or a compatible scope, minus every task dispatched over a foreign channel (§ Third branch) or remote host (§ Fourth branch)). Count each task once. Use its actual channel whether chosen by the plan, `agent-mapping` or quota routing. A held task must stay held. A released agent missing from the started set needs recovery.

**Never count launch acks.** Under background dispatch every Agent() call returns an immediate `Async agent launched successfully` ack. Counting acks against the plan would report full success with zero work done — a fail-silent hole inside the fail-loud check. Two distinct signals, each with its own source:

- **STARTED** — the agent's `agent-<id>.meta.json` sidecar exists under `~/.claude/projects/<encoded-repo-path>/<session-uuid>/subagents/`. The harness writes it at spawn, carrying `toolUseId` + `description` (measured 2026-08-25). Same substrate the tailer reads — see the header of `scripts/lib/wave-transcript-tail.mjs`. The `subagents/` directory does not exist until the first spawn of the session.
- **COMPLETED** — the agent's task-notification carrying its `<tool-use-id>` and `<status>completed</status>`. NEVER the launch ack. `hooks/pre-task-scope-disjoint.mjs` (`ASYNC_LAUNCH_ACK` constant + `buildTranscriptIndex()`) already implements exactly this ack-vs-completion distinction across both the sync and async record shapes — **cite it as the reference implementation; do not restate its logic here and do not fork a second one.**

Three distinguishable states, each with its own action:

| State | Signal | Action |
|---|---|---|
| **never-started** | no `meta.json` sidecar after the batch's acks returned | Silent drop. **Re-dispatch ONLY the missing agents in a fresh batch** (3–4 per message) before proceeding to Review. Do NOT re-dispatch agents that already started — that would duplicate their file writes. **Before dispatching any re-dispatch (or fix-pass) batch, re-run the Pre-Dispatch Scope-Union Assertion (`wave-loop-scope-manifest.md` § Scope Manifest #3, #796) for each re-dispatched agent** — `allowedPaths` MUST NOT shrink while sibling agents of this wave are still running, or the re-dispatched agent's legitimate writes will be denied by Gate 7. |
| **started-but-never-returned** | sidecar present, no task-notification | The tailer's territory (step 2.0-bis). Do NOT re-dispatch blindly — the agent may be inside one long tool call (transcripts flush per turn, so it is invisible meanwhile), and a second copy would race it on the same file scope. Inspect its `agent-<id>.jsonl` transcript, then decide. |
| **completed** | task-notification with `<status>completed</status>` | Proceed to `### 2. Review Agent Outputs`. |
| **stopped (post-restart)** | sidecar present, agent reported `stopped` after a Claude Code process restart | NOT `never-started` — do NOT re-dispatch (would duplicate its file writes). `SendMessage` to the agent's OLD id resumes it from the on-disk state, one agent at a time. Monitors (transcript tailer, CI watch) do NOT survive the restart and must be restarted separately. See `.claude/rules/identity-and-locks.md` § "Nach einem Claude-Code-Prozessneustart…". |

- Record `agent_count_planned` (agents named in the session plan for this wave, plus previously deferred tasks now eligible under § 3.1, minus tasks still waiting for quota, prerequisites or a compatible scope, minus every task dispatched over a foreign channel (§ Third branch) or remote host (§ Fourth branch)), `agent_count_started` (distinct agents with a `meta.json` sidecar, after any re-dispatch) and `agent_count_completed` (distinct agents whose task-notification arrived) in the wave metrics (see § Capture wave metrics). A persistent `planned > started` gap after re-dispatch is a silent drop. A `started > completed` gap at wave end is an agent that never returned. Both are deviations — log them to STATE.md `## Deviations`.

#### Pre-Dispatch New-Directory Detection (#243)

> **Motivation:** Claude Code's worktree merge-back fails silently when an agent creates a new directory inside the worktree — the new directory is not copied back to the coordinator's working tree (learning `agent-tool-worktree-no-sync-regression`, conf 0.90, 3rd-consecutive observation). The fix is to detect this condition BEFORE resolving isolation and force `isolation: 'none'` so worktree is never used for those agents, eliminating the regression rather than trying to recover from it (learning `wave3-isolation-none-dispatch`, conf 0.75, proven-pattern).

Run this step only when `configIsolation` (read from the Execution Config or `$CONFIG.isolation`) is `'auto'`. If the user explicitly set `configIsolation: 'none'`, skip entirely — user override already achieves the desired outcome. If the user explicitly set `configIsolation: 'worktree'`, honour it but emit an ⚠ warning (see branch 4 below).

```js
import fs from 'fs';
import path from 'path';

// configIsolation: resolved from Execution Config or $CONFIG.isolation (default 'auto')
// agentSpecs: array of agent specifications from the session plan for this wave
//   Each spec has: { subagent_type, fileScope: string[] }  (fileScope = "Files:" entries)

function detectNewDirAgents(agentSpecs, repoRoot) {
  // Returns the count of agents whose scope includes at least one new (non-existent) directory.
  let newDirCount = 0;
  for (const agent of agentSpecs) {
    const willCreateNewDir = (agent.fileScope ?? []).some((scopePath) => {
      // Resolve relative to repo root; handle globs by taking the literal dirname.
      const resolved = path.resolve(repoRoot, scopePath);
      const dir = path.dirname(resolved);
      return !fs.existsSync(dir);
    });
    if (willCreateNewDir) newDirCount++;
  }
  return newDirCount;
}

const repoRoot = process.cwd(); // coordinator CWD restored by Step 2.0 before this wave
const newDirAgentCount = detectNewDirAgents(agentSpecs, repoRoot);

// Branch 1 — no new directories detected, configIsolation: 'auto' → normal resolution path
if (newDirAgentCount === 0 && configIsolation === 'auto') {
  // Proceed to resolveIsolation() unchanged.
}

// Branch 2 — new directories detected, configIsolation: 'auto' → force isolation to 'none'
if (newDirAgentCount > 0 && configIsolation === 'auto') {
  configIsolation = 'none'; // override BEFORE calling resolveIsolation()
  console.warn(
    `⚠ Pre-dispatch: ${newDirAgentCount} agent(s) in this wave will create new directories ` +
    `— isolation forced to 'none' per learning agent-tool-worktree-no-sync-regression (conf 0.90). ` +
    `Reason: Claude Code worktree merge-back fails on new directories (issue #243).`
  );
  // NOTE: resolveEnforcement() will auto-promote 'warn' → 'strict' because isolation resolves
  // to 'none'. The scope hook therefore becomes a hard barrier (not informational) for this wave —
  // document this in the wave progress update so the operator understands enforcement escalated.
}

// Branch 3 — configIsolation: 'none' set explicitly by user → skip detection entirely
if (configIsolation === 'none') {
  // User override respected. No change needed.
}

// Branch 4 — configIsolation: 'worktree' set explicitly by user → honour but warn if new dirs exist
if (configIsolation === 'worktree' && newDirAgentCount > 0) {
  console.warn(
    `⚠ Pre-dispatch: ${newDirAgentCount} agent(s) will create new directories AND ` +
    `isolation is explicitly set to 'worktree'. ` +
    `Known regression: Claude Code merge-back silently drops new directories (issue #243). ` +
    `Override configIsolation to 'none' to avoid data loss.`
  );
  // Proceed with worktree as requested — user accepted the risk.
}

// Branch 5 — configIsolation: 'auto', newDirAgentCount === 0 → no-op (same as Branch 1)
// Explicit for clarity; covered by Branch 1 above.
```

After running this detection block, call `resolveIsolation({ agentCount, sessionType, collisionRisk, configIsolation })` with the (possibly overridden) `configIsolation`. Then call `resolveEnforcement({ isolation, configEnforcement })` as normal — when isolation resolved to `'none'` via Branch 2, enforcement auto-promotes `warn` → `strict`, which MUST be noted explicitly in the wave progress update.

#### Pre-Dispatch: Path-Cousin-Guard Injection (#730.3)

Before dispatching each agent whose fileScope contains a NEW (non-existent) file target, check for existing "cousin" files with a similar basename elsewhere in the repo — prevents the framing-wrong class where an agent creates `scripts/lib/foo/bar.mjs` while `scripts/lib/bar.mjs` already exists and serves the same purpose. <!-- path-check: example -->

**Detection (mechanical, reuses the new-file scan from #243 above):** for each not-yet-existing file target `<newPath>` in an agent's fileScope, take `basename(<newPath>)` minus extension; skip generic basenames (`index`, `utils`, `main`, `config`, or length ≤ 3 chars — false-positive control). Then:

    git ls-files | grep -iE "(^|/)<basename>\.[a-z]+$"

**If ≥1 candidate found**, prepend to the agent's prompt:

    <PATH-COUSIN-GUARD>
    Before creating <newPath>, verify it does not duplicate existing functionality — candidate file(s) with a similar name exist: <candidates>. Read each candidate first. If one already serves this purpose, extend/reuse it instead. Only proceed with the new file if you can state why the existing candidate(s) don't fit.
    </PATH-COUSIN-GUARD>

**If 0 candidates:** dispatch unchanged — same silent-no-op convention as Grounding Injection / Frontmatter-Guard in [dispatch](wave-loop-dispatch.md). Never blocks dispatch.

#### Pre-Dispatch: Fact-Staleness Annotation (#908)

Facts an earlier wave measured get quoted into this wave's prompts as briefing truth — and they decay. In the #908 incident the impl agents found 14 commits where the brief said 9, a clean tree where it said 5 dirty, 92 learnings where it said 40, a file that no longer existed, and a closed epic briefed as critical-open; the worst class was line numbers, which drifted three times and forced 225 citations onto symbol+grep form. Annotating a fact costs one prompt line. Re-briefing a wave on wrong numbers costs the wave.

**What is a fact here:** any repo-state value carried from an earlier wave's report into this prompt — counts (commits, files, tests, issues, learnings), line numbers, file existence, "session X is running", issue/epic open-closed state. NOT design decisions, task assignments, or judgements: those do not decay.

**Trigger — annotate when ANY of these holds (no judgement call):**

1. `now − measured_at ≥ 5 min`
2. `measured_at` is absent
3. the peer probe below reported `live: true` for the repo the fact is about

Threshold derived from `.orchestrator/metrics/subagents.jsonl` (n=340 wave boundaries, agent runtime median 3.5 min): a fact's age at its FIRST cross-wave citation brackets [median 2.5 min, median 9.9 min] depending on where in the producing agent's run it was measured. 5 min sits at the conservative end of that bracket; the cost asymmetry breaks the tie downward. **Corollary: a fact from an earlier wave almost always trips rule 1 — when in doubt, annotate.** `measured_at` comes from the producing agent's report, which `hooks/post-subagent-discovery-validator.mjs` already asks for (PSA-006 point 4).

**Peer signal — once per wave, plus once per distinct foreign repo cited:**

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/peer-discovery.mjs" --check-live "<repoRoot>" --json
# → {"live":false,"reason":"no-lock","probe":"lock-only","peerCount":0,"peer":null}
```

Read `live` from the payload; the exit code reports whether the probe RAN (`0` verdict produced, `1` usage error, `2` internal failure), never the verdict itself. Probe selection is automatic and needs no flag: the coordinator's own working copy takes the `full` probe (worktrees + registry + STATE.md), any other repo takes `lock-only` (two sync calls, no git). Own-vs-foreign is decided by repo IDENTITY, not path nesting — a parent directory that is itself a repo (`~/Projects/<workspace>`) is foreign, not "mine".

Call it for the coordinator's own repo even when every cited fact is about that repo — the own-repo probe self-excludes this session and answers "is another operator session writing into my working copy right now", which is exactly the #908 "14 vs 9 commits" class. `live: true` sets the threshold to **0** for that repo: every state fact about it is asserted, never established, however fresh. The probe is fail-safe (unmeasurable ⇒ `live: true`, including `probe: "full-degraded"` when the peer surfaces returned demonstrably incomplete data), so a probe failure annotates more, never less — and so does a non-zero exit: treat exit `1`/`2` as `live: true`.

**Annotation format** — in the agent prompt, replace the bare value with:

    ASSERTED (age <N> min, source W<k>/<agent>): <value>. Verify command: <cmd>. Run it before relying on this.

**When no measurement command can be named** (rule 2, and the case the validator is meant to catch upstream), do not restate the value at all — a number nobody can re-derive is not a fact:

    UNVERIFIED (no measurement command, source W<k>/<agent>): <claim>. Establish it yourself before relying on this.

**Worked examples:**

| Fact | Decision |
|---|---|
| "13 broken paths", W1-D2, `measured_at` 10:35, cited at 11:20 | Rule 1 (45 min ≥ 5) → `ASSERTED (age 45 min, source W1/D2): 13 broken paths. Verify command: <the grep D2 ran>. Run it before relying on this.` |
| "the coordinator mis-measured 4 numbers" — no measurement command | Rule 2 → `UNVERIFIED` form; the value is dropped, the claim becomes the agent's own task |
| Any count about a foreign repo whose peer probe reports `live: true` | Rule 3 → annotate regardless of age; age may still be printed but is not the reason |

**Never blocks dispatch** — same silent-no-op convention as the injectors above. When facts cannot be annotated for any reason, dispatch proceeds; annotating more is always the safe direction.

#### Pre-Dispatch: Memory-Proposal Block (#501)

When `memory.proposals.enabled: true` (default), add the block below to the prompt of every Impl-Core, Impl-Polish and Quality agent. **Skip it** when `memory.proposals.enabled: false`, and in Discovery (read-only) and Finalization (coordinator-direct) waves.

Before you paste it, replace `${CLAUDE_PLUGIN_ROOT}` with the absolute plugin directory: the agent's shell has no plugin variable.

```
## Memory Proposal Capability (optional)

During this wave, you may propose a learning to the session's memory via the CLI:

  SO_WAVE_AGENT=1 node "${CLAUDE_PLUGIN_ROOT}/scripts/memory-propose.mjs" \
      --type <one of: workflow-pattern|anti-pattern|recurring-issue|fragile-file|effective-sizing|proven-pattern|mode-selector-accuracy|hardware-pattern|autopilot-effectiveness|domain-regression|convention|architecture-pattern|design-pattern> \
      --subject "one-line title (max 100 chars, no newlines)" \
      --insight "your discovery paragraph (max 2000 chars)" \
      --evidence "concrete proof: code citation / log excerpt / commit ref (max 5000 chars)" \
      --confidence <0.5 to 1.0> \
      --file-paths "scripts/lib/a.mjs,scripts/lib/b.mjs"

MUST prefix with `SO_WAVE_AGENT=1` — without it the CLI returns exit 3 `rejected-wrong-context`. The env-var is the per-process guard that distinguishes wave-executor agents from coordinator-context invocations.

`--file-paths` is optional but strongly encouraged: repo-relative path(s) this learning applies to (repeatable and/or comma-separated, deduped; rejects absolute paths, `..` segments, embedded newlines, entries over 256 chars, and more than 20 entries). Without `--file-paths` this learning can never become `/reconcile`-eligible — the reconciliation engine can only convert a learning into a conditional `.claude/rules/*.md` rule when it carries a non-empty scope (issue #900).

Exit code 0 = queued (the coordinator will present at session-end via AskUserQuestion); 1 = quota-exceeded (with "Cannot find module": wrong plugin path, report it); 2 = rejected-low-confidence (below floor 0.5); 3 = rejected-wrong-context (STATE.md not active OR SO_WAVE_AGENT != "1"); 4 = error (arg validation or internal).

Use ONLY when you find a recurring pattern, anti-pattern, or constraint worth carrying into future sessions. The coordinator confirms each proposal before it lands in learnings.jsonl. Do NOT over-propose — the quota is shared by every agent of the wave: once the wave holds `quota-per-wave` proposals (default 5), the next one exits 1 whichever agent sends it.

Analyzer-only learning types, including `autonomy-verdict`, are intentionally not valid here; those are emitted by `/evolve` after their analyzer-specific evidence gates pass.
```

The hook `hooks/pre-bash-memory-propose-audit.mjs` logs every CLI call to `.orchestrator/metrics/events.jsonl` with the values of `--insight` / `--subject` / `--evidence` redacted. Modules: `scripts/lib/memory-proposals/{schema,store,collector,sink}.mjs`. The coordinator-side question at session-end: `docs/memory-proposal-flow.md`.

Continue with [Agent-Type Resolution](wave-loop-dispatch.md#agent-type-resolution). Reuse the quota decisions made before § 3.1.
