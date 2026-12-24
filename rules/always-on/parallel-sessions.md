<!-- source: session-orchestrator plugin (canonical: rules/always-on/parallel-sessions.md) -->
# Parallel Session Awareness (Always-on)

Other sessions may be editing files, creating commits or running builds in this working directory right now. Treat the repo as a shared workspace, not a private sandbox.

## PSA Scope Axes — Operator-Session vs In-Run

PSA rules cover two axes:

- **Operator-session axis:** independent sessions in the **same working copy**. PSA-001..004 and the per-repo session lock guard it. Native multi-agent features work per process or per session, never per repo, so they do not protect it.
- **In-run axis:** several agents coordinated inside one session. Native agent features provide **no automatic isolation**, so no two agents in the same wave may modify the same file, and STATE.md writes stay serialized.

PSA-005 spans **both** axes; only its session-lock half is purely operator-scoped. PSA-006 is independent of both. PSA-007 is in-run only.

## Decision Tree — What To Do When You Detect Parallel Signals

```
Did I detect any parallel-session signal?
│
├─ No  →  Continue normally.
│
└─ Yes →  Does the signal originate from a SIBLING wave-agent dispatched in
          THIS SAME wave (in-run axis — same dispatch round, the file sits
          inside that sibling's declared file-scope per the wave plan) —
          AND the file is NOT ALSO inside my own declared file-scope?
          │
          ├─ Yes →  NOT a PSA-002 case. Confirm the sibling's file-scope
          │          ownership against the wave plan, then continue working —
          │          note it PSA-001-style, do not pause. (PSA-007 governs the
          │          in-run git-write rule.)
          │
          └─ No  →  Does the signal touch files/scope I own in this task?
                    │
                    ├─ No  →  PSA-001 (Aware): note the signal, continue
                    │          working. Do NOT pause. Do NOT "fix" the foreign
                    │          change.
                    │
                    └─ Yes →  PSA-002 (Pause): stop the current action, ask the
                              user before proceeding. This branch also catches a
                              file assigned to BOTH my scope AND a sibling's
                              scope per the wave plan (a wave-plan deconfliction
                              bug) — that overlap is a genuine in-run collision,
                              never a benign sibling signal, so the sibling
                              branch above may not mask it.
```

## PSA-001 — Aware (Passive Detection, No Pause)

Note parallel-session signals and continue normally when they do not overlap your owned files.

**Signals to recognise** (likely the work of another session or of the user):
- **Unexpected git status changes:** modified or staged files that are not part of your current task.
- **Unfamiliar commits:** new entries in `git log` that you did not create.
- **Spontaneous errors:** build, type or test failures in code you did not touch. They may be another session's work in progress, not pre-existing bugs.
- **Files changed between reads:** a file's content differs from what you read moments ago.
- **New untracked files:** files in `git status` that you did not create.

**In-run caveat:** in a wave dispatched without per-agent isolation, a change outside your own scope may belong to a sibling agent's declared file scope in the SAME dispatch round. Check the wave plan before you log it as a parallel-session signal (see PSA-007).

**PSA-001 behaviour:**
- Log the observation in your response narrative.
- Do NOT pause, do NOT ask the user, do NOT "fix" foreign changes.
- Continue with your assigned task in your own file scope.

## PSA-002 — Pause (Active Conflict, Stop and Ask)

When a parallel-session signal **directly overlaps your owned scope**, stop the current action and ask the user before proceeding.

**Triggers (overlap = PSA-002):**
- A file in your task's file-scope list has unexpected modifications you did not make.
- `git diff --cached` includes staged changes you did not stage.
- A file you need to write or edit is locked in an in-progress state by another session.
- External changes block your task (e.g. a merge conflict in one of your files).
- A build error appears in a file you just edited, but in a line you did not change.

**PSA-002 behaviour:**
- Stop immediately. Do not overwrite, merge or work around the conflict.
- Ask the user: *"I notice changes I didn't make in [file(s)] that are in my task scope. Is another session active?"*
- Wait for user guidance before touching the affected file(s).
- **Never "fix" code outside your task scope.** Errors there may be intentional intermediate states from another session.
- **If blocked by external changes, ask the user** rather than reverting, resetting or working around them.
- **Track your own footprint.** Know which files you have created or modified. Your commits should contain only your changes.

## PSA-003 — Destructive Action Safeguards (Never Destroy What You Didn't Create)

These commands require explicit user confirmation even in normal operation. When parallel work is suspected, they are **forbidden** without user approval:
- **`git reset` (any form)** — destroys staged or committed work that may belong to another session.
- **`git checkout -- <file>`** — discards uncommitted changes another session is actively building.
- **`git clean -f`** — deletes untracked files another session created.
- **`git stash`** — captures another session's changes into a stash they cannot find.
- **`rm` / delete of files you did not create** — may remove work-in-progress from another session.
- **`git revert` of commits you did not make** — undoes another session's completed work.
- **`git push --force`** — rewrites shared history (dangerous even without parallel sessions).

Before running any of the above, ask: "Did I create this file/commit/change? If not, it is not mine to touch."

## PSA-004 — Commit Discipline (Isolate Your Changes)

- **Stage files individually** (`git add <file>`) rather than with `git add .` or `git add -A`.
- **Review `git diff --cached` before committing** to verify every staged change is yours.
- **If you see unfamiliar changes in the diff, unstage them** and ask the user.
- **Never amend a commit you did not create.**

## PSA-005 — Mechanical STATE.md Write Protection

Code that writes STATE.md does so inside the plugin's state lock (`withStateMdLock(repoRoot, fn)`; `state-md-lock` in Session Config, on by default), so two writers cannot overwrite each other. A lock timeout means nothing was written: retry or abort, never write around it. Readers do not lock. The session lock is separate: it says this working copy is occupied, not that STATE.md is being written.

## PSA-006 — Discovery Grep-Verification

Discovery and exploration agents MUST verify two kinds of claim with an EXECUTED measurement command:

- any distributional claim, such as "100% of callers opt in", "N of M sites use pattern X", "no remaining references to Y" or "all instances replaced";
- any bare number describing repo state, such as "14 commits since the ref" or "412 lines".

Use `grep`/`rg`/`find` for code locations and `git`/`wc`/`jq`/`ls`/`node` for repo state. The output MUST quote:

1. The exact command executed.
2. The file scope passed to the tool.
3. The resulting count or zero-match assertion.
4. WHEN it was measured: an ISO date, or the SHA / `HEAD` it was measured at. Without it, a fact that a later wave re-uses is a claim about the PAST.

Such claims based on inference, partial sampling or model recall are **forbidden**. Coordinators reviewing Discovery output MUST REJECT claims that lack a quoted measurement transcript and ask for re-verification, even when the claim is plausible.

**When PSA-006 does NOT apply:**
- Inline single-file reads: the file read IS the verification.
- Claims about the behaviour of a SINGLE function: a focused test verifies them, not a grep.
- Hypotheticals stated as such.

**Mechanical enforcement:** when `discovery-validator.enabled: true` in Session Config, a `SubagentStop` hook records a violation event and a stderr WARN for such a claim without an adjacent measurement transcript. The hook never blocks the agent and does not replace the coordinator's REJECT obligation.

## PSA-007 — Subagent Git-Write Prohibition

*In-run axis: what a DISPATCHED SUBAGENT may touch, on top of PSA-003, which binds every agent. PSA-004 governs the coordinator.*

The git index and stash are shared by all agents in the working copy. Parallel git writes collide on `index.lock`, and a stash can silently discard a sibling agent's work.

**Dispatched subagents MUST NEVER run**, not even on their own files:
- `git add` / `git commit` (with or without `--no-verify`), `git mv` / `git rm`
- `git stash` (any form)
- `git reset` / `git checkout -- <file>`
- `git push`

The only write channel is editing files inside the declared file scope; the coordinator stages, commits and pushes. To compare with the earlier state, read `git show HEAD:<file>`. If you are blocked, report `blocked`; never stash or commit to get unblocked.

**Sole exception — worktree mode (`code-implementer` only).** It may stage its own files one by one (`git add <file>`) and `git commit` only when its prompt carries a line `WORKTREE-MODE: <absolute path> <branch>` AND `git rev-parse --show-toplevel` and `git branch --show-current` match that path and branch; otherwise the ban applies unchanged. `git push`, merge, `git reset`, `git stash` and `git clean` stay banned in every mode. Coordinator duty: never grant the coordinator's own worktree, never put two agents in one worktree. The wave-executor never sets the line.
