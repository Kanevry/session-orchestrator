<!-- Long form of rules/always-on/loop-and-monitor.md (#1624). The vendored rule is the short form; this file carries the full decision tree, filter examples and version detail. Not vendored. -->
# Loop & Monitor Routing — Reference (long form)

`/goal`, `/loop`, `Monitor`, `Workflow`, Channels, and cloud Routines /
scheduled desktop tasks share the "recurring, polling-style, or keep-going-
until-done work" slot but are **not interchangeable**. Picking the wrong
primitive wastes tokens, masks failures, or loses durability. This rule
encodes the routing decision once so future sessions do not re-derive it.

Version gates move; the routing does not. Check the primitive's availability in
your harness before wiring anything load-bearing onto it, and keep a fallback.

## LM-001: Decision Tree — Pick the Primitive First

```
Is the work a FINITE objective with a recognizable done-condition that
the model's OWN surfaced output can demonstrate (refactor until the tests
referenced in the transcript pass, drain a worklist, reach a state you
can describe in a few thousand characters)?
│
├─ Yes → /goal.
│        Continuation across turns until the condition is model-evaluated.
│        (Completion-condition axis — see LM-008.)
│        Pair with deterministic gates — /goal judges; it never verifies.
│        NOT: "until CI goes green" — that is an EXTERNAL stream the
│        evaluator cannot see → Monitor (next branch).
│
└─ No  → Is this a ONE-SHOT fan-out across many independent units (codebase-
         wide audit, large migration, multi-angle cross-checked research)
         needing dozens-to-hundreds of subagents one conversation cannot
         coordinate?
         │
         ├─ Yes → dynamic Workflow.
         │        Codifies the plan as a rerunnable script; the main context
         │        holds only the final result, not the per-agent chatter.
         │        NOT a recurring primitive — for repeated polling stay on the
         │        axes below. (Fan-out axis — see LM-002b.)
         │
         └─ No  → Is the event PUSHABLE from an external system (CI webhook,
                  error tracker, chat)?
                  │
                  ├─ Yes → Channels.
                  │        The source pushes the event into the open session via
                  │        a channel plugin — zero polling, reacts while you're
                  │        away. (Push-based sibling of Monitor — see LM-002a.)
                  │
                  └─ No  → Is the watched thing a STREAM I can tail (logs, file
                           changes, CI status transitions, a JSONL telemetry
                           file)?
                           │
                           ├─ Yes → Monitor.
                           │        One notification per output or exit event;
                           │        output may contain multiple lines. Zero polling tokens.
                           │
                           └─ No  → Is the watched thing PERIODIC and bounded by
                                    THIS conversation (days, not weeks;
                                    resume/continue restoration acceptable)?
                                    │
                                    ├─ Yes → /loop.
                                    │        Use dynamic mode unless the cadence
                                    │        is genuinely fixed.
                                    │
                                    └─ No  → Cloud Routines or desktop scheduled
                                             tasks. Daily notes, weekly audits,
                                             cross-repo sweeps. /loop CANNOT
                                             cover these — it fires only while
                                             the agent runtime is running.
```

## LM-002: Use Monitor When …

Use Monitor when the watched thing is a STREAM you can tail — a long-running
build/test suite emitting progress to stdout, a CI pipeline you poll-then-stream
(`glab ci status`, `gh pr checks --watch`), an accumulating error log
(`tail -f` + `grep --line-buffered`), a JSONL telemetry stream, or a filesystem
event (`inotifywait -m`). Each output or exit event produces one notification;
output may contain multiple stdout lines. Zero polling tokens.

**Deadline and re-arm (v2.1.271+).** A watch defaults to 5 minutes and
expires after at most 30 minutes interactively, 10 minutes in single-prompt
`-p` runs. Expiry produces one exit notice, never a success signal. Re-arm
the watch if it is still needed, and inspect terminal states and actual exit
codes. In unattended `-p` workflows, use bounded foreground waits and repeat
them as needed; background tasks or Monitor watches do not keep the run alive
after turn-end. Do not end the turn while a watched job is still running.

**Coverage rule (load-bearing).** A Monitor filter must match every terminal
state, not just the happy path. *Silence is not success.*

```bash
# WRONG — silent on crash, hang, or any non-success exit
tail -f run.log | grep --line-buffered "elapsed_steps="

# RIGHT — alternation covers progress + every failure signature
tail -f run.log | grep -E --line-buffered "elapsed_steps=|Traceback|Error|FAILED|assert|Killed|OOM"
```

If you cannot enumerate failure signatures, broaden the alternation rather than
narrow it. Some extra noise beats missing a crashloop.

## LM-002a: Use Channels When …

Channels is the **push-based sibling of Monitor**: an external system pushes the
event into your open session via a channel plugin (CI webhook, error tracker,
chat) — zero polling, reacts while you are away. Choose Channels over Monitor
when the source can PUSH (you register a webhook endpoint) rather than be TAILED
(`tail -f` / `glab ci status`); when it can only be polled or tailed, stay on
Monitor. Treat it as preview-grade — do not wire a load-bearing automation onto
it without a Monitor or `/loop` fallback.

## LM-002b: Use Workflows When …

Dynamic **Workflows** is the **one-shot fan-out** primitive — distinct from every
recurring/polling axis. Reach for it when a single objective decomposes into many
independent units one conversation cannot coordinate: a codebase-wide audit, a
large migration, a multi-angle research sweep. The model plans once, codifies a
rerunnable script, fans out subagents, and returns only the final result.

**Never reimplement a one-shot fan-out as `/loop`.** A `/loop` body re-runs a
single coordinator prompt on an interval; it has no native fan-out, no
agent-count cap, and no rerunnable-script artifact.

**Distinct from in-run agent teams.** Workflows' one-shot fan-out is unrelated to
experimental in-run multi-agent coordination within a single live session — see
`parallel-sessions.md` § PSA Scope Axes for that boundary.

**Do not swap a purpose-built wave orchestrator for a bare Workflow.** A
Workflow's agent-count caps are bounds, not kill-switches, and it ships no
per-run telemetry artifact. If your orchestration has stop conditions and an
audit trail, a Workflow does not replace them.

## LM-003: Use `/loop` When …

Use `/loop` when the check is genuinely periodic (no streamable trigger) and
bounded by THIS conversation — a staleness check during a multi-hour session, a
backlog snapshot during long-running work, branch-tending while waiting on
review. Wire a custom maintenance loop into `.claude/loop.md` (project) or
`~/.claude/loop.md` (user). Scheduled tasks fire only while the agent runtime is
running; unexpired tasks restore on `--resume`/`--continue`.

**Cadence — pick by observation-rate, not by the cache.** Choose the interval
from how fast the watched thing changes: about a minute to a few minutes when a
state transition is imminent, five to twenty minutes for steady-state polling,
twenty minutes to an hour for idle maintenance. The runtime clamps a self-paced
wakeup to roughly [60s, 3600s]. Under a short (5-minute) prompt-cache TTL, avoid
a cadence that lands exactly on the cache cliff — you pay the miss without
amortising it.

**Limits & kill-switches (load-bearing).** A single environment variable
(`CLAUDE_CODE_DISABLE_CRON=1`) disables the cron scheduler AND `/loop` entirely —
not just one task. Each session is capped at a few dozen scheduled tasks. Both
`.claude/loop.md` and `~/.claude/loop.md` are TRUNCATED past **25,000 bytes** —
keep the loop body lean; a bloated body silently loses its tail rather than
erroring.

## LM-004: Use Routines / Scheduled Tasks When …

Use cloud Routines or desktop scheduled tasks when the work must run when no
session is open (overnight, weekly, monthly), spans repos no single session can
witness, or must persist across machine restarts. `/loop` is the wrong tool here
— it fires only while the agent runtime is running; `--resume`/`--continue`
restoration is not durable unattended scheduling.

## LM-005: Never Reimplement These as `/loop`

- **A driver that already has its own kill-switches and telemetry.** Wrapping it
  in `/loop` loses both. Pair them — never replace.
- **Synchronous inter-wave checkpoints.** They are synchronous by design.
- **Quality gates** (typecheck, test, lint). These block on purpose. Run them
  once, sequentially.
- **Hook-served events.** `PostToolUse`, `Stop`, `SubagentStop` already fire at
  the right moment. A `/loop` poll on top is redundant.
- **`/goal`.** Do not hand-roll a per-turn Stop-hook prompt evaluator to keep
  working until a condition holds — `/goal` IS that mechanism, natively.
  Re-implementing it as a custom Stop hook or a `/loop` body duplicates the
  machinery and loses the built-in restore and clear lifecycle. See LM-008.
- **One-shot subagent fan-out.** A codebase-wide audit / large migration /
  multi-angle research sweep is a dynamic Workflow, not a `/loop`. See LM-002b.

## LM-006: Destructive-Action Safeguards Apply

A `/loop` body is a coordinator prompt that runs every iteration. Treat it as you
would any coordinator action:

- **No destructive operations** (`git push`, `git reset`, `rm`, merging an MR,
  closing an issue) without explicit transcript authorisation for the specific
  action.
- **Track your footprint.** A loop that "tidies up" untracked files may delete
  another session's work-in-progress. See `parallel-sessions.md`.
- **Read-only first.** When in doubt, observe and report.

## LM-007: Anti-Patterns

- Fixed `/loop 5m …` to babysit a CI run — use Monitor on `glab ci status` or `gh pr checks --watch` instead (LM-002).
- `/loop 1d …` for a daily note — use Routines or desktop tasks; `/loop` does not fire while the agent runtime is stopped (LM-004).
- A Monitor filter matching only the success marker — silence from a crash is indistinguishable from success (LM-002 coverage rule).
- `/loop` wrapping an autonomous driver — duplicates loop semantics and hides its kill-switches (LM-005).
- A cadence sitting exactly on a short prompt-cache TTL boundary — you pay the cache miss without amortising it (LM-003).
- Using `/goal` as a quality gate — the evaluator reads the transcript only; pair `/goal` with a deterministic exit-code gate (LM-008).
- Unbounded `/goal` with no turn/time-bound clause — always embed "or stop after N turns / M minutes" (LM-008).
- Hand-rolling a one-shot fan-out as a `/loop` body — use a Workflow (LM-002b).

## LM-008: Use `/goal` When …

`/goal <condition>` keeps the model working across turns until a stated
completion condition is confirmed — a session-scoped, prompt-based Stop hook
where a small, fast evaluator reads the condition plus the conversation each turn
and returns yes/no with a reason. Cost is typically negligible. Use it for a
**finite objective** that needs multiple turns to converge and whose
done-condition is **demonstrable from the model's own surfaced output** — the
evaluator runs NO tools, so surface the evidence (paste the test summary, echo
the worklist, print the state). Write conditions the transcript can demonstrate
("all referenced tests show as passing in the output" works; "the production
database is consistent" does not). **Always embed a bound** ("or stop after 20
turns / 30 minutes") so a non-converging goal terminates.

**The load-bearing caveat — `/goal` provides CONTINUATION plus model-evaluated
JUDGMENT, never deterministic VERIFICATION.** The evaluator judges the condition
from the transcript; it does not run verification tools. Deterministic quality
gates remain the source of truth: the project's test, typecheck, and lint
commands and their **exit codes** decide whether work is correct. Never replace
an exit-code gate with a model vote. The correct pattern is a goal whose
condition references freshly-run gate output ("…until the test command prints 0
failures **in this turn's output**"), backed by an actual gate run each turn —
not a goal that asserts success on its own.

**From approved criteria to a goal (#2312).** `/plan` can turn a PRD's § 3
acceptance criteria (or an MVP.md scope list) into an acceptance contract:
`scripts/acceptance-contract.mjs draft` writes
`.orchestrator/acceptance/<id>/v001.json`, the owner approves it with the PRD,
and `goal-line` prints a `/goal` whose condition is the summary line of
`verify` — every required check run without a shell, plus the project's full
gate — with the approval's hash prefix, a fresh `run=` id and the contract's
turn and time bound. The line is printed, never started. A change after
approval needs `revise` and a new approval; `verify` refuses the edited file.
The goal ending is still not proof: only a `verify` exit 0 run afterwards is,
and an external criterion stays with its `[Abnahme]` issue (`skills/plan/SKILL.md`
§ 5.2a).

`approve` also records the repo HEAD as `approval.commit` (#2315). Like
`approval.by`, `at` and `evidence` it is outside the approval hash: those fields
say who approved and when, not what is approved, so editing them is not refused
(the approval is recorded, not authenticated; review of the tracked file is the
protection). `verify` marks a check line `changed-since-approval` when a
path-like element of its `check.argv` (no leading `-`, no whitespace, a `/` or a
file extension, inside the repo, not ignored by git) was in that commit and
differs from it now or was deleted, and `added-since-approval` when such a path
was not in that commit and exists now (#2349): in the `/plan` order the test
stubs are written after approval, so they are new rather than changed. A
changed path outranks an added one. An added path is not compared with
anything, so a stub filled in and a stub weakened after approval look alike;
per-path blob hashes would change the contract's storage and are not recorded.
`approve` warns on stderr about each check path that is untracked, not yet
committed or has uncommitted changes, because verify will mark it. The verdict
and exit code stay the same, the markers are for whoever reviews the run. An
`approval.commit` that is not a 40–64 digit hex SHA never reaches git: its lines
say `paths-not-measurable` with a `note:` line. A contract approved before #2315 has no commit: its lines say
`paths-not-measurable` and a `note:` line explains it, never a silent
"unchanged". `verify --rev N` of an older version prints a `note:` line when a
newer version is approved; it does not change the exit code. Notes stand before
the summary line, which stays the last line. An approved file that is no longer
a valid contract (an approval set by hand) exits 1 with the problems listed.
Known limit: a source criterion switched to `external` and then struck from the
PRD reports no drift, because nothing tells it apart from a hand-added External
Acceptance row.

**A green check must be able to turn red (#2519).** A check that cannot fail,
such as `true`, proves nothing. A criterion therefore names the state its check
must catch, next to `check.argv`:

```json
"check": {
  "argv": ["node", "--test", "tests/login.test.mjs"],
  "broken": {
    "state": "the login accepts an empty password",
    "edits": [{ "path": "src/login.mjs", "find": "if (!password) deny();", "replace": "" }]
  }
}
```

An edit replaces every occurrence of `find` in the file, or deletes the file
with `"remove": true`. When the check passes in the checkout, `verify` runs it
twice more in temporary copies of the work tree: with the edits, where it must
fail, and without them, where it must pass. Only then is the criterion `PASS`.
Otherwise it is `UNPROVEN`, the verdict is at best `UNPROVEN` (exit 6), and the
line names the reason. The checkout itself is never edited. A wiring grep from
`draft` needs no `broken`: its broken state is the file without the anchor.
`GATES` is not probed, because it runs the project's own commands. `status` and
`approve` name each required check without a broken state.

A contract with `check.broken` carries `"schema": 2`. A plugin from before #2519
refuses that version, so it cannot report `MET` without the probe. `revise`
raises an older contract to version 2.

Break the product, not the check. Deleting the test file turns every test run
red and proves nothing about the test. The tool cannot tell the two apart, so
whoever approves the contract reads the edits.

| `oracle` | Meaning |
|---|---|
| `proven` | red on the broken state, green without it |
| `no-broken-state` | the criterion names none |
| `stayed-green` | the check passes on the broken state too |
| `edit-not-applicable` | an edit found no regular file or no `find` text, so the broken state was never created |
| `red-without-edits` | the check fails in an unchanged copy as well, for example because it needs a file git ignores |
| `absolute-path` | the check names the checkout by absolute path and would not see the copy |
| `probe-timeout`, `probe-spawn`, `probe-survivors`, `probe-signal`, `probe-overflow` | a run in the copy gave no answer: it timed out, never started, left processes behind, was killed, or printed too much |
| `no-copy` | the copy could not be made (no git repository, no space) |
| `gate-measured-nothing` | `GATES` only: the full gate passed, but every command is `skip` or one is a placeholder such as `echo ok` |
| `gate-result-missing` | `GATES` only: the full gate passed without printing its result |

The copy holds the tracked and untracked files as they are on disk, the same
HEAD, and a link to `node_modules`. Other files git ignores are missing.

**Result file (#2348).** Every `verify` run replaces
`.orchestrator/acceptance/<id>/vNNN.verify.json` beside the contract it ran
(in a linked worktree: in the main checkout, see below),
written to a temp file in the same directory and renamed over the old one, mode
0644. It holds no output of the check commands and no error text, so a
read-only consumer (a dashboard that never runs `check.argv`) can show it without running anything:

```json
{
  "schema": 1,
  "id": "login",
  "version": 1,
  "run_id": "2db093c0",
  "sha8": "690c3c91",
  "approval_commit": "deaa35999e382896b26b6f8f1cd529c9e28f7868",
  "checkout": { "kind": "worktree", "name": "login-fix" },
  "head": "ea42b617a5022118dfab0b98147a18c533fb8b03",
  "started_at": "2026-11-30T00:19:40.121Z",
  "finished_at": "2026-11-30T00:19:40.150Z",
  "verdict": "MET",
  "refused": null,
  "notes": [],
  "criteria": [
    { "id": "GATES", "level": "optional", "result": "not-run", "exit_code": null, "reason": null, "duration_ms": null, "issue": null, "paths": null, "oracle": null },
    { "id": "MVP-001", "level": "required", "result": "met", "exit_code": 0, "reason": null, "duration_ms": 29, "issue": null, "paths": "unchanged", "oracle": "proven" }
  ]
}
```

| Field | Meaning |
|---|---|
| `schema` | format version of this file, `1` |
| `id`, `version` | the contract and its version (`vNNN.json`) |
| `run_id`, `sha8`, `finished_at` | the `run=`, hash prefix and `at=` of the summary line of the same run |
| `started_at`, `finished_at` | UTC, ISO 8601 |
| `approval_commit` | `approval.commit` of the contract, or `null` (approved before #2315, or no commit at approval) |
| `checkout` | where the run measured (#2352): `{ "kind": "worktree", "name": <folder name of the linked worktree> }`, `{ "kind": "main", "name": null }` (a checkout whose `.git` is a directory) or `{ "kind": "unverified", "name": null }` (a directory without git, a submodule, or a worktree the tool could not verify, e.g. one with relative back-pointers; #2355). Files written before #2355 carry `main` for both cases. Absent in files written before #2352 — read absence as unknown, not as `main` |
| `head` | full HEAD commit of the measuring checkout, or `null` (not readable). Absent before #2352 |
| `verdict` | `MET`, `NOT-MET`, `UNPROVEN` (#2519), `EXTERNAL-PENDING`, or `REFUSED` when nothing ran |
| `refused` | `null`, or why nothing ran: `not-approved`, `changed-after-approval`, `invalid` (approved but no longer a valid contract) |
| `notes` | the `note:` lines of the run, as text |
| `criteria[].result` | `met`, `oracle-unproven` (the check passed but was not seen red, see `oracle`), `not-met`, `timeout`, `not-started` (the check could not be spawned, or the GATES Session Config was unreadable), `external-pending` (checked in `issue`), `not-run` (optional criterion, or a refused run) |
| `criteria[].exit_code` | exit code of the check (`124` for `timeout`), `null` when none ran or it never started |
| `criteria[].reason` | `timeout`, `spawn`, `survivors` (processes outlived the kill; result `not-met`), or `null` |
| `criteria[].paths` | `unchanged`, `changed-since-approval`, `added-since-approval` (a path not in `approval_commit` exists now), `not-measurable`, `none` (the check names no path, e.g. GATES), or `null` (no check ran) |
| `criteria[].oracle` | `proven` or the reason from the table above; `null` when the check did not pass or is the gate. Absent before #2519: read absence as not probed |

A refused run (exit 5, or exit 1 for `invalid`) still writes the file, with
every criterion `not-run`: an earlier MET of that version must not stay visible
for a file that is no longer the approved one. Runs that never read a contract
(bad arguments, missing or unreadable file) write nothing. A failed write is a
warning on stderr; verdict and exit code stay as they are, because only the
exit code is proof. The file is ignored by git (here and through bootstrap's
ignore block in consumer repos): it changes on every run, is machine-local, and
committing it would make every `/goal` iteration dirty the tree. The contracts
`vNNN.json` beside it stay tracked.

**Location in a linked worktree (#2351).** When `verify` or `goal-line` uses
the top level of a linked git worktree as its repo root (from `--repo-root`
or the current directory), and git ignores
the file both there and in the main checkout, `vNNN.verify.json` and `vNNN.goal.json` are written ONLY into
the main checkout, `<main>/.orchestrator/acceptance/<id>/`, the way gitignored
ledgers are (`scripts/lib/ledger-path.mjs`, #1722). A reader at the main
checkout therefore sees every run on this machine; there is one file per id and
version, and the last run wins, whichever checkout it ran in. The contract is
still read from the worktree. Its version there can be ahead of the main
checkout's (a `revise` on an unmerged branch), so a reader matches a result by
`sha8` against the `vNNN.json` it has: no such file, or a different hash, means
the run belongs to a contract that is not on its branch. A refused run is the
exception: its `sha8` is the prefix of the RECORDED approval (`null` when none),
so a worktree that edits an approved `vNNN.json` writes a REFUSED record whose
`sha8` still matches the intact contract in the main checkout and replaces its
last MET. The path cannot leave
the repository: the main checkout must be git's verified main checkout of the
same repository (back-pointer check), the id is validated and the file name is
built from an integer version. The file stays beside the contract in a plain
checkout, in a repo that versions it, when either checkout's ignore rules lack
its pattern (a main checkout whose `.gitignore` predates #2351 keeps
`vNNN.goal.json` in the worktree), when `git check-ignore` fails, and in a
worktree with relative back-pointers.

Both records include `checkout` with `kind: "worktree"` and the root folder's basename
as `name` for a verified linked worktree (`kind: "main"` and `name: null` otherwise), and
`head` with the full HEAD commit SHA captured before checks run, or `null` if unreadable.

**Goal record (#2351).** `goal-line` prints the `/goal` line and replaces
`vNNN.goal.json` beside the result file (same atomic write, mode 0644, ignored
by git). A refused `goal-line` writes nothing.

```json
{
  "schema": 1,
  "id": "login",
  "version": 1,
  "run_id": "5f0c2a7e",
  "sha8": "690c3c91",
  "checkout": { "kind": "worktree", "name": "login-fix" },
  "head": "ea42b617a5022118dfab0b98147a18c533fb8b03",
  "issued_at": "2026-11-30T02:10:04.512Z",
  "bound": { "turns": 20, "minutes": 60 },
  "target": "MET"
}
```

| Field | Meaning |
|---|---|
| `schema` | format version of this file, `1` |
| `id`, `version`, `sha8` | the contract, its version and the approval hash prefix the line names |
| `run_id` | id of this issue of the line; it is not in the line and not a `verify` run id |
| `issued_at` | when the line was printed, UTC, ISO 8601 |
| `bound` | the turn and minute limit exactly as the line states it (`Or stop after N turns or M minutes`) |
| `target` | the verdict the condition waits for: `MET`, or `EXTERNAL-PENDING` when external criteria are open |

The plugin knows only when a line was issued, not whether anyone started it:
`/goal` is native, and nothing records its start, its turns or its end. A
reader derives "active": `issued_at` plus `bound.minutes` lies in the future,
and no `vNNN.verify.json` of the same `sha8` has a `finished_at` after
`issued_at` with `verdict` equal to `target`. The goal runs verify after every
change, so a newer result with another verdict is a run in progress, not the
end. The turn limit cannot be read from any file; a goal stopped by it, or by
the operator, still looks active until the minutes pass. There is one result
file per version, and every later `verify` replaces it — a re-run, a run in
another worktree of the same repository, or a REFUSED run. After a MET, any
such run makes a finished goal look active again until the minutes pass; the
result file carries no field that tells these runs apart.

## See Also

parallel-sessions.md · ask-via-tool.md · verification-before-completion.md · npm-quality-gates.md
