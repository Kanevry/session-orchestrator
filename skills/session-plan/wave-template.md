# Wave Agent Template

> Reference specification for agent definitions in session plans. Extracted from SKILL.md Step 4.

For each wave, define agents with:

```
[Role] (Wave N) Agent M:
  Task: [specific task description]
  Files: [exact file paths to read/modify]
  Acceptance: [what "done" looks like — measurable]
  Wiring: [one line per piece: <piece> → <file> (anchor: <text>[; check: <command>]) — from session-plan Step 1 point 6; `none — <reason>` when the task adds nothing another part has to reach or a Wiring-Lock task wires it]
  Erwartung: [optional, one sentence — the result expected beforehand; omit the line when there is none]
  Tools needed: [Read, Write, Edit, Bash, Grep, Glob, etc.]
  Dependencies: [output from which prior role/agent]
  Isolation: [worktree|none — copied verbatim from this wave's `waves[].isolation` entry in the shape output (`scripts/session-shape.mjs`); do not compute by hand]
  MaxTurns: [this wave's `maxTurns` from `scripts/session-shape.mjs`; do not compute by hand]
  status: brainstormed
```

- `Isolation: worktree` means the wave-executor will pass `isolation: "worktree"` to the Agent tool, giving each agent its own git worktree copy. Each wave's `isolation` (`worktree`/`none`) AND its paired `enforcement` (`strict`/`warn`/`off`) are computed per-wave from that wave's `agentCap` and the session type — the graduated rule (`resolveIsolation`/`resolveEnforcement`, issue #194: ≤2 agents → `none`, ≥5 agents → `worktree`, 3-4 agents → `none` for housekeeping else `worktree`, an explicit Session Config `isolation` value always wins) lives in `scripts/lib/wave-sizing.mjs`, not in `session-shape.mjs` itself — `session-shape.mjs` only calls it once per wave row and copies the two results onto that wave's record.
- `Wiring` (#2466) names where each new piece gets connected, so the agent that builds it also connects it, or the Wiring-Lock agent does (`SKILL.md` Step 3.5 point 0). The file in each line must also be in `Files:` of exactly one agent of the session, or in the coordinator's `coordinator.json` record when the coordinator does the Wiring-Lock task itself (`SKILL.md` Step 3.5 point 0b). Readers: the wave-executor puts the lines into the agent prompt as part of the acceptance (`skills/wave-executor/SKILL.md` § Agent Prompt Best Practices). The integration check after each implementing wave greps each anchor (`skills/wave-executor/references/wave-loop-review.md`). session-end Phase 1.1 does the same before an item counts as done.
- `Erwartung` (#1950) is the one-sentence expectation recorded BEFORE execution, distinct from `Acceptance` (the check): it is what the planner believes the result will be. session-end Phase 6 states the result against it under "Ergebnis gegen Erwartung"; a plan without it is valid.
- `MaxTurns` is enforced via the agent prompt — wave-executor includes a turn limit instruction in each agent's prompt
- `status` is the mission-status enum value for this wave-plan item (#340). Always `brainstormed` in the initial plan. Wave-executor updates it at gate transitions (validated → in-dev → testing → completed). Rollback to `brainstormed` is allowed from any state. The five values are listed in `SKILL.md` § Mission-Status Enum; nothing validates them mechanically — `setMissionStatus` writes the string it is given to both STATE.md surfaces on purpose, so keeping the value in-enum is the coordinator's job.
- The wave-plan item's `id` becomes the `taskId` every `setMissionStatus` call for this item uses, and `setMissionStatus` REFUSES ids outside `[a-z][a-z0-9]*(?:-[a-z0-9]+)*-\d+` (lowercase segments, single hyphens, trailing bare digits) with `refused: 'id-grammar'` and a stderr WARN — nothing is written. Mint ids matching it: `m-1`, `docs-2`, `w2-1`, `w2-a-10` all accepted; `w2-a10`, `w3-p2`, `W3-I1`, `Docs_2` all refused.

> **Deconfliction rule:** Before finalizing agent specs for a wave, verify that no two agents in the same wave list overlapping `Files:` paths. If overlap is found, either merge the agents into one or move one task to a later wave. Two agents editing the same file in parallel causes merge conflicts that require manual resolution.

## Agent Count and Turn Budget per Wave

There is no count table here. Both numbers come from the session shape resolved once at plan time (`SKILL.md` § Role-to-Wave Mapping):

- **Agent ceiling** — that wave's `agentCap` (already capped by the Session Config `agents-per-wave` value; `agentCapRaw` is the value before that ceiling).
- **Turn budget** — that wave's `maxTurns` (`null` on a `coordinatorDirect: true` wave, which dispatches no agents).

> **The Quality wave's cap is a CAP, not a target.** Quality capacity is need-gated: the effective count is `min(<the wave's agentCap>, ceil((HIGH + MED gaps from the most recent qa-strategist run) / 3))`. 0 gaps → 0 test-writing tasks and the wave is skipped (the read-only review panel is unaffected); no qa-strategist signal at all → a conservative 1-2, never the blind cap. The shape marks this wave `qualityEarned: true`. Full rule: `SKILL.md` § Agent Count by Tier footnote.

## Predictions (#2291)

Feature and deep plans carry 3 to 5 predictions of how this session will go wrong or turn out different from the plan. Housekeeping and express-path plans carry none.

- **Write them before the waves are assigned**, from the scope and the code read so far. A prediction derived from the finished plan repeats the plan's own assumptions.
- **One sentence each, free text, checkable at close** against something this session will produce: a test run, a diff, a review finding, an issue state. Name the thing: "the sidecar schema test rejects the new field", not "there may be schema problems".
- **No probability and no score.** A number asked of a model sits in a narrow band and is not a measurement (agents/vault `02-research/synthetische-personas-ssr-2026-11.md`).
- **Do not rewrite a prediction after `/go`.** wave-executor copies the lines verbatim into STATE.md `## Predictions`; session-end marks each one against evidence.
- A prediction is not a task and not a gate. If it names a risk the plan can remove, change the plan and keep the prediction.
