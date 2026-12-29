---
name: session-end
user-invocable: false
tags: [orchestration, verification, commits, issues]
model: inherit
model-preference: sonnet
model-preference-codex: gpt-6.3-astra
model-preference-cursor: claude-sonnet-4-6
description: >
  Use this skill when performing a full session close-out: verifies all planned work against the agreed plan, creates issues
  for gaps, runs quality gates, commits cleanly, mirrors to GitHub, and produces a session
  summary. Triggered by /close command.
---

# Session End Skill

> **Platform Note:** STATE.md and wave-scope.json live in the platform's state directory (`<state-dir>`): `.claude/` (Claude Code), `.codex/` (Codex CLI), `.cursor/` (Cursor IDE) or `.pi/` (Pi). Shared metrics live in `.orchestrator/metrics/`. See `skills/_shared/platform-tools.md`.

> **Project-instruction file:** `CLAUDE.md` and `AGENTS.md` (Codex CLI) are transparent aliases, resolved per [skills/_shared/instruction-file-resolution.md](../_shared/instruction-file-resolution.md).

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Claude Code replaces this with the plugin's absolute path when it loads this file. Where it appears unreplaced — in a file this skill reads with the Read tool, or on Codex, Cursor or Pi — the plugin root is the directory that contains this skill's `skills/` folder (two levels above the folder of this SKILL.md). Write that absolute path literally into every command that starts a plugin script: the Bash tool has no plugin variable, and shell variables do not survive between tool calls.

## Order of a Close

Run every phase in this order. When you reach a phase, read the file it names in full before you act, unless its skip condition holds.

1. **0 → 0.5 → 0.55 → 0.6:** bootstrap gate, peers, remote check, self-report.
2. **1:** verify the plan with evidence, align the handover, finish follow-ups. Carryover is only collected here; Phase 5 files it.
3. **2 → 2.4 → 2.5 → 2.6 → 2.7:** quality gates. Broken code stops here, before any commit.
4. **3:** docs, memory, metrics. `status: completed` in STATE.md is its last write.
5. **3.8:** release the lock, after every STATE.md write and before staging.
6. **4.1 → 4.2 → 4.3 → 4.4 → 4.5:** stage, commit, push to origin, then the mirror.
7. **4a → 4b:** worktree cleanup, only after commit and push (#490).
8. **5 → 6:** close and file issues, then the final report.

## Critical Rules

- **NEVER claim work is done without running verification** — evidence before assertions.
- **NEVER commit before the Phase 2 gates ran, and NEVER with TypeScript errors** — 0 errors is non-negotiable.
- **Stage files individually** (`git add <file>`). NEVER `git add .` or `git add -A`: parallel sessions may have uncommitted work in the tree (PSA-004).
- **ALWAYS review `git diff --cached`** before committing: every change must be from THIS session. If you see changes you did NOT make, ask the user.
- **ALWAYS push to origin** (not possible when Phase 0.55 found no git remote). **ALWAYS mirror to GitHub** if configured, but only after the origin push succeeded.
- **NEVER close an issue** without verifying that the implementation actually addresses it. **NEVER skip issue updates**: VCS must reflect reality after every session.
- **ALWAYS create issues for unfinished PLANNED work.** SPIRAL/FAILED agent carryover and partially-done plan items (Phase 1.2 / 1.6) ALWAYS get a ticket. The `issue-budget` per-session cap does not weaken this: `priority::critical`, the carryover class (`[Carryover]`, `[SPIRAL]`/`[FAILED]`, `type::carryover`, bare `carryover`) and `broken-window` closure issues are exempt (`scripts/lib/issue-budget.mjs` `EXEMPT_RULES`). Other over-cap creations are parked and folded into one `[Backlog-Sammel]` collector in Phase 5 Step 3b, never dropped. What is or may be confidential is never parked: the hook refuses it and says how to file it.
- **DO NOT auto-file MED/LOW review findings as issues** (#617). Fix them in-session when possible; list the rest under "Unresolved Review Findings" in the Final Report. With `issue-budget.small-findings: collect`, add one line per finding to the session's `[Backlog-Sammel]` collector, or to the open origin issue if § 1.85 says `checklist`. Only HIGH+/blocking findings and items the plan marks `issue` get their own issue.

## Phase 0: Bootstrap Gate

Read `skills/_shared/bootstrap-gate.md` and execute the gate check. If the gate is CLOSED, invoke `skills/bootstrap/SKILL.md` (on a harness without a Skill tool, read that file and follow it) and wait for completion before proceeding.

<HARD-GATE>
Do NOT proceed past Phase 0 if GATE_CLOSED. There is no bypass. Refer to `skills/_shared/bootstrap-gate.md` for the full HARD-GATE constraints.
</HARD-GATE>

## Phase 0.5: Parallel-Aware Preamble

> Skip silently when `persistence: false` in Session Config.

Run `skills/_shared/parallel-aware-preamble.md` (§ Implementation). It finds other active sessions with `findPeers(repoRoot, { mySessionId })`, classifies the caller with `classifyMode(callerMode)`, and asks on conflict.

- `PASS_THROUGH` → continue.
- `PROMOTION_OFFER` → the user picks Worktree-Promotion (calls `enterWorktree()`), in-place + Deviation, or Abbrechen, per `skills/_shared/parallel-aware-auq.md`.
- `EXCLUSIVE_BLOCKED` does not occur here: only `scripts/session-mode-gate.mjs` returns it, and `/close` does not run it.

The preamble is DETECTION-ONLY: releasing the OWN session's lock later needs no matrix consultation.

## Phase 0.55: Setup pre-check (#2230)

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/setup-precheck.mjs" --repo-root "$PWD" --json` once.

- `vcs` item with `value: "none"` (no git remote): this close is local. Say once: `No git remote: closed locally; push, mirror and issue tracker skipped.` Then skip Phases 4.3–4.5 and every `glab`/`gh` call; carry-over items stay listed in the Session Summary. This is not an error and needs no question. Verification and the local commit run as usual.
- `status: unknown`: an unrecognised remote, not a missing one. Push as usual.

## Phase 0.6: Skill-Invocation Self-Report (#724, C4)

> Skip when the native `Skill` tool invoked `session-end`: the `PreToolUse` hook already recorded it. Decide this for each invocation separately.
>
> If you read this file directly to run `session-end`, run the block below once from the project root. A failed report never blocks the close. Keep the here-document quoted.

```bash
node --input-type=module -e '
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
try {
  const root = readFileSync(0, "utf8").replace(/\r?\n$/, "");
  if (!isAbsolute(root)) process.exit(0);
  const lib = pathToFileURL(root + "/scripts/lib/");
  const { appendSkillInvocation, defaultSkillInvocationsPath } =
    await import(new URL("skill-invocations-schema.mjs", lib));
  const { readProcessLocalSessionIds } = await import(new URL("session-identity/own-session.mjs", lib));
  await appendSkillInvocation(defaultSkillInvocationsPath(process.cwd()), {
    timestamp: new Date().toISOString(),
    event: "selected",
    skill: "session-orchestrator:session-end",
    session_id: readProcessLocalSessionIds()[0] ?? null, // Never borrow a shared lock or STATE.md.
    phase: null,
  });
} catch { /* advisory only */ }
' <<'SO_PLUGIN_ROOT'
${CLAUDE_PLUGIN_ROOT}
SO_PLUGIN_ROOT
```

## Phase 1: Plan Verification

> Always runs, first. Full procedure: [`plan-verification.md`](plan-verification.md).

Give EVERY planned item a disposition, in this order: 1.1 Done (with evidence; a PRD's acceptance contract is checked once with `acceptance-contract.mjs verify`, #2468) → 1.1a File-Level Grounding → 1.1b External Acceptance → 1.2 / 1.3 / 1.4 → 1.5 Discovery Scan → 1.6 Safety Review → 1.6.6 "What Not To Retry" → **1.65 Handover Alignment Gate** → 1.7 Metrics → 1.8 Session Review → **1.85 Rest Wave** → 1.9 / 1.10 Mission-Status.

- 1.2, 1.3, 1.4 and 1.6 COLLECT carryover candidates and file nothing (#769). Only 1.65 authorizes `[Carryover]` filing; when that gate cannot run, everything carries.
- An `[Abnahme]` issue is closed only on oracle evidence.
- 1.85 finishes follow-ups in this session before any is filed (#2174).

## Phase 2: Quality Gate

> Always runs and is BLOCKING: do NOT commit broken code. Full procedure: [`references/phase-2-quality-gate.md`](references/phase-2-quality-gate.md).

Run every check in [`verification-checklist.md`](verification-checklist.md), then Phase 2.0a Echo-Stub Detection (GH #42), 2.1 Vault Validation, 2.2 CLAUDE.md (or AGENTS.md) Drift Check and 2.3 Vault Staleness Check. 2.1–2.3 each run only with their own Session Config key.

- A check with status `skip`, or `verdict: "skipped"`, is reported as "skipped" with the reason from `skipped_checks`, never as passed. It does not block the close.
- A non-empty `stubbed` map from `gate-full.mjs` blocks `/close` under `enforcement: strict`, warns under `warn`, and only logs to stderr under `off`.

## Phase 2.4: Security-Delta (#1769)

> Opt-in via `security-delta.mode` (`off | warn | strict`, default `off`); skip silently when off or absent. Otherwise follow [`references/phase-2-quality-gate.md`](references/phase-2-quality-gate.md) § 2.4: `scripts/security-delta.mjs` checks `$SESSION_RANGE`; `strict` can block (exit 3). Unreadable output counts as `degraded`, never clean.

## Phase 2.5: Custom Phases (#637)

> Opt-in. Skip this phase entirely if `custom-phases` in `$CONFIG` is absent or `[]` (the default).

When it is set, read [`references/special-cases.md`](references/special-cases.md) § 2.5 and run each phase that applies. `mode: warn` never blocks. `mode: hard` with a non-zero exit code BLOCKS the close and asks. When the user picks "Override and close" there, emit:

`node "${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs" --type orchestrator.finding.overridden --payload '{"phase":"2.5","kind":"custom-phase-hard","count":N}'`

## Phase 2.6: Broken-Window Budget (#730/H5)

> Opt-in via `broken-window-budget.enabled` in Session Config (default `false`). Skip silently when disabled.

List what THIS session ships although it is known to be broken. Aggregate only, detect nothing new:

1. Phase 2.0a stub findings (`result.stubbed`) that shipped anyway under `enforcement: warn`.
2. Phase 2.3 / 2.4 / 2.5 "Override and close" choices (reuse each entry's Deviation-log payload verbatim).
3. Phase 1.8 MED/LOW findings routed to "Unresolved Review Findings" (#617).
4. Wave-level reviewer findings overridden without a fix task (`## Deviations` entries matching `reviewer finding overridden`).

For EACH item file a closure issue via `createBrokenWindowIssue()` from `scripts/lib/spiral-carryover.mjs`: labels `broken-window` + `priority::high`, due-date = today + `broken-window-budget.due-days` (default 7; `glab` native `--due-date`, `gh` fallback: `Due: <date>` as first body line). It is idempotent per task-hash. Then emit ONE event per filed issue (event-name segments use underscores, never hyphens):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs" --type orchestrator.broken_window.filed --payload \
  '{"source":"<2.0a|2.3|2.5|1.8|wave-override>","issue":<IID>,"due":"<YYYY-MM-DD>"}'
```

A filing failure is a WARN, never blocks the close.

## Phase 2.7: Design-Review Gate (#1452)

> Default on, warn-only: follow [`references/phase-2-quality-gate.md`](references/phase-2-quality-gate.md) § 2.7 (`scripts/design-review.mjs check`). `WARNING` lines go into the summary. Nothing switches it to refusing automatically.

## Phase 3: Documentation Updates

> Always runs. Full procedure: [`references/phase-3-documentation-updates.md`](references/phase-3-documentation-updates.md). Refresh the session-lock heartbeat at entry (`updateHeartbeat`, #590-3; skip when `persistence: false`), so a long close cannot lapse the 4h TTL.

Run 3.0 to 3.7e in the RUNTIME order of its § 3.4, not in the order of the headings: metrics (3.7) → telemetry flush (3.45) → recommendations (3.7a) → 3.7b → 3.7c → 3.7d → 3.7e, and the `status: completed` write (3.4) LAST. In the 3.6.x tail run only phases with `run: true` in the `planTailPhases()` plan.

## Phase 3.8: Session Lock Release (#330)

> Gate: Only run if `persistence` is `true` in Session Config. Skip silently otherwise.

After ALL STATE.md writes (3.7a, 3.4) and BEFORE staging in Phase 4.1, release the lock with this ONE command, never with a hand-executed `release()` (#1395):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/release-session-lock.mjs" --session-id "<raw session_id>" --json
```

- `--session-id` is the PHYSICAL raw value from `.orchestrator/session.lock` `session_id`, never STATE.md `session:` and never `semantic_session_id`.
- Pass no `--repo-root`: the command finds the checkout whose lock carries that id and names it in the JSON (`repo_root`, `root_source`, #1730).
- **exit 0** — the lock is provably gone: the command released only an own lock, emitted `orchestrator.session.lock.released` and re-read the path. `outcome: "absent"` is a normal exit 0 (nothing released, so no event). It also leaves `.orchestrator/runtime/lock-released/<raw session_id>.json` (`release_marker: true`), so a later `compact` or `resume` does not re-create the lock (#1651); `startup`, `clear` and the next `acquire()` take one as before.
- **exit 1** — a different raw session id owns the lock; nothing was touched. Do **not** retry with an equal `semantic_session_id`, STATE.md `session`, or owner proof. Leave that lock to its TTL/Reaper.
- **exit 2** — system error (unreadable/corrupt lock, owner-proof mismatch, lock still present, or breadcrumb not written).

A non-zero exit is a WARN, never a blocker: log `⚠ session-lock: <outcome>` and continue; the TTL expires the lock for the next session.

## Phase 4: Commit & Push

### 4.1 Stage Changes
- **Stage files individually**: `git add <file>`
- **Always stage these session artifacts** (if modified; gitignored ones are a no-op):
  - `.orchestrator/metrics/sessions.jsonl`, `.orchestrator/metrics/learnings.jsonl`, `.orchestrator/metrics/eval.jsonl`
  - `<state-dir>/STATE.md` (if persistence enabled)
  - Any files created or modified by wave agents
- Review `git diff --cached` per the Critical Rules above.

### 4.2 Commit
Use Conventional Commits format, ONE commit per logical unit:
```
type(scope): description

- [bullet points of what changed]
- Closes #IID1, #IID2 (if applicable — never an `[Abnahme]` IID, plan-verification 1.1b)

Co-Authored-By: <the model that did the work> <noreply@anthropic.com>
```

After the final commit, follow [Review-Checks](references/phase-4-review-checks.md) on that HEAD and report the advisory verdict without blocking the push.

### 4.3 Push
When a navigator fleet runs this session (an active lease, `scripts/lib/fleet-protocol.mjs`) and its instructions name a push route, push through that route: `push-check --execute <worktree>`, which measures the hook, pushes and starts exactly one MR pipeline (#1897). Never run a plain `git push` before it. Otherwise:
```bash
git push origin HEAD
```

If `origin` cannot be resolved here, the push fails and the commit does not reach `origin`; Phase 4.4 decides whether it still leaves through a configured mirror.

### 4.4 GitHub Mirror (if configured in Session Config)

Run the block verbatim. `tests/skills/session-end/github-mirror-push.test.mjs` executes it from between the markers, so keep no second copy of it.

```bash
# --- github-mirror-push:begin ---
# The 'github' remote is checked FIRST: without one, exit 0. Then Session Config `mirror` (#1034):
#   none             → never push, even with a 'github' remote.
#   absent or null   → push nothing, name the missing entry, exit 0 (#2596).
#   github, curated  → only when HEAD is on `main` AND equals origin's main (GitHub main deploys
#                      production), else skip with exit 0. origin unreadable → WARN, exit 1.
#                      Only `github` accepts a repo without 'origin'; the branch must still be main.
#   github           → push that commit after `github-export.mjs --plain-guard` (#1645): with
#                      .orchestrator/policy/public-export.json in HEAD or origin's main the repo
#                      publishes curated only → WARN, exit 1.
#   curated          → publish ONE squash snapshot (#1631) on the verified github main, never HEAD.
#                      Export exit 3 = nothing to publish, other non-zero → WARN, exit 1. The push
#                      URL must equal the fetch URL, and `--verify <sha>` runs right before the push
#                      (one commit on github main, trailer `Source-Commit: <origin main>`, no
#                      excluded path). It sends that sha, not a ref. No lease, no force: a plain
#                      push is fast-forward-only.
#   any other value or config unreadable → WARN, no push, exit 1.
# Not a git repository → WARN, exit 1, never "no remote". Push failed → WARN with git's output, exit 1.
# Export code: the plugin's own checkout, else (consumer repo) the loaded plugin; unresolvable →
# its own WARN, exit 1.
if ! git_dir=$(git rev-parse --git-dir 2>&1); then
  echo "WARN GitHub mirror: not a git repository — cannot mirror anything." >&2
  echo "  git said: ${git_dir}" >&2
  exit 1
elif ! mirror_url=$(git remote get-url github 2>&1); then
  echo "GitHub mirror: no 'github' remote configured — skipping (not an error)."
  echo "  git said: ${mirror_url}" >&2
  exit 0
fi
# An allow-list policy (version 2, #1594) needs export code at or after commit 482cd32a.
# If an older exporter refuses it, update the checkout for a plugin repo or the loaded
# plugin for a consumer repo.
so_root=$(git rev-parse --show-toplevel 2>/dev/null) || so_root=""
if [ -z "$so_root" ] || [ ! -f "$so_root/scripts/github-export.mjs" ] || [ ! -f "$so_root/scripts/parse-config.mjs" ] ||
   ! node -e 'const pkg = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.exit(pkg.name === "session-orchestrator" ? 0 : 1)' "$so_root/package.json" 2>/dev/null; then
  so_root="${CLAUDE_PLUGIN_ROOT}"
fi
if [ -z "$so_root" ] || [ ! -f "${so_root}/scripts/parse-config.mjs" ]; then
  echo "WARN GitHub mirror: plugin root not resolvable — check the absolute plugin path; mirror push skipped." >&2
  echo "  plugin path: $so_root" >&2
  exit 1
elif ! cfg_json=$(node "$so_root/scripts/parse-config.mjs"); then
  echo "WARN GitHub mirror: Session Config unreadable — 'mirror' not evaluated, nothing pushed." >&2
  exit 1
elif ! mirror_cfg=$(printf '%s' "$cfg_json" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d;}).on("end",()=>{const v=JSON.parse(s).mirror;process.stdout.write(v==null?"":String(v));});'); then
  echo "WARN GitHub mirror: parse-config output is not JSON — nothing pushed." >&2
  exit 1
elif [ "$mirror_cfg" = "none" ]; then
  echo "GitHub mirror: 'mirror: none' in Session Config — skipping (not an error)."
elif [ -z "$mirror_cfg" ]; then
  echo "GitHub mirror: nothing was pushed to the 'github' remote — Session Config has no 'mirror' entry. Add 'mirror: github' to mirror on /close, or 'mirror: none' to never mirror (not an error)."
elif [ "$mirror_cfg" != "github" ] && [ "$mirror_cfg" != "curated" ]; then
  echo "WARN GitHub mirror: unknown 'mirror: ${mirror_cfg}' (expected none | github | curated) — nothing pushed." >&2
  exit 1
else
  head_sha=$(git rev-parse HEAD)
  if [ "$mirror_cfg" = "github" ] && ! git remote get-url origin >/dev/null 2>&1; then
    # No origin to compare with: an explicit `mirror: github` is enough, on main.
    # Read main itself: a branch switched meanwhile must not reach github main.
    origin_main=$(git rev-parse --verify --quiet refs/heads/main) || origin_main=""
    origin_label="not compared, no 'origin' remote"
  elif ! origin_ls=$(git ls-remote origin refs/heads/main 2>&1); then
    echo "WARN GitHub mirror: cannot read origin's main — ${mirror_cfg} source not verifiable, nothing pushed." >&2
    echo "  git said: ${origin_ls}" >&2
    exit 1
  else
    origin_main=$(printf '%s\n' "$origin_ls" | awk '$2 == "refs/heads/main" { print $1 }')
    origin_label="${origin_main:-none}"
  fi
  if [ "$(git symbolic-ref --short -q HEAD)" != "main" ] || [ -z "$origin_main" ] || [ "$head_sha" != "$origin_main" ]; then
    echo "GitHub mirror: 'mirror: ${mirror_cfg}' publishes only a HEAD on main that equals origin's main (HEAD $(git symbolic-ref --short -q HEAD || echo detached) $(git rev-parse --short HEAD), origin main ${origin_label}) — nothing pushed, skipping (not an error)."
  elif [ "$mirror_cfg" = "github" ]; then
    # Push the anchored sha, not HEAD: a parallel session may switch the branch meanwhile.
    if ! GIT_NO_REPLACE_OBJECTS=1 node "$so_root/scripts/github-export.mjs" --plain-guard --mirror-key github; then
      echo "WARN GitHub mirror: plain push of HEAD REFUSED (reason above) — nothing pushed." >&2
      exit 1
    elif push_out=$(git push github "${head_sha}:refs/heads/main" 2>&1); then
      echo "GitHub mirror: pushed ${head_sha} -> ${mirror_url}"
    else
      echo "WARN GitHub mirror PUSH FAILED: ${head_sha} is NOT on ${mirror_url}" >&2
      echo "${push_out}" >&2
      echo "WARN Mirror is stale — anything wired to it (site deploy) will not update." >&2
      exit 1
    fi
  else
    # stdout carries ONLY the sha (stderr goes straight to the operator), so the
    # sha pushed below is the one the export scanned — never a ref name that could
    # be moved in between.
    export_sha=$(GIT_NO_REPLACE_OBJECTS=1 node "$so_root/scripts/github-export.mjs" --source "$origin_main")
    export_rc=$?
    if [ "$export_rc" -eq 3 ]; then
      echo "GitHub mirror: curated snapshot of ${origin_main} unchanged — nothing to publish."
    elif [ "$export_rc" -ne 0 ]; then
      echo "WARN GitHub mirror: curated export REFUSED (exit ${export_rc}, reason above) — nothing pushed." >&2
      exit 1
    elif ! printf '%s' "$export_sha" | grep -Eqx '[0-9a-f]{40}([0-9a-f]{24})?'; then
      echo "WARN GitHub mirror: the export printed no commit sha — nothing pushed." >&2
      exit 1
    elif [ "$(git remote get-url github)" != "$(git remote get-url --push github)" ]; then
      echo "WARN GitHub mirror: the push URL of 'github' differs from its fetch URL (pushurl or pushInsteadOf) — the verified main would not describe the push target; nothing pushed." >&2
      exit 1
    elif ! GIT_NO_REPLACE_OBJECTS=1 node "$so_root/scripts/github-export.mjs" --verify "$export_sha" --source "$origin_main"; then
      echo "WARN GitHub mirror: ${export_sha} is not one clean snapshot of ${origin_main} on the verified github main — nothing pushed." >&2
      exit 1
    elif push_out=$(git push github "${export_sha}:refs/heads/main" 2>&1); then
      echo "GitHub mirror: pushed curated snapshot ${export_sha} (source ${origin_main}) -> ${mirror_url}"
    else
      echo "WARN GitHub mirror PUSH FAILED: curated snapshot ${export_sha} is NOT on ${mirror_url}" >&2
      echo "${push_out}" >&2
      echo "WARN Mirror is stale — anything wired to it (site deploy) will not update." >&2
      exit 1
    fi
  fi
fi
# --- github-mirror-push:end ---
```

Exit 1 is the only machine-readable signal that the mirror is behind. Report it in the session summary; do not retry silently and do not swallow it with `|| true`.

**A skip goes into the summary too, with its reason.** Copy the printed line, never a bare "skipped" (#2596).

### 4.5 Only a Pipeline or Release Train Left

Never wait for a pipeline or release train inside session-end. Only with fleet integration (`flotte: true`, measured with the command in `skills/_shared/fleet-protocol.md` § Rücklauf an den Navigator (Pflicht)), read [`references/special-cases.md`](references/special-cases.md) § 4.5 and do both:

1. If the session has no other work left: exactly one report with the wait case `zug-<name>` in this turn.
2. **Queue marks on the own handover (#1639)**, whether or not a train is left.

Write NO handover or train manifest here, never invoke `/close` or another close yourself, and never gate the close on a reply (CSM-004). Then continue with Phase 4a.

## Phase 4a: Auto-Promoted Worktree Cleanup (#575 P3.2)

> Skip when `persistence: false`; skip silently unless `detectAutoPromotedWorktree()` from `scripts/lib/session-end/worktree-cleanup.mjs` says the CURRENT worktree is an auto-promoted sibling (marker `.orchestrator/promoted-from.json` first, basename as fallback, #1069). Runs AFTER the Phase 4 commit+push, never before (#490). Then follow [`references/phase-4a-worktree-cleanup.md`](references/phase-4a-worktree-cleanup.md): clean → auto-remove with WARN; dirty → ask `Behalten` / `Löschen` / `Manuell` before any destructive action (PSA-003).

## Phase 4b: Worktree-Orphan Sweep (#831/B5)

> Skip when `persistence: false`; skip silently unless `worktree-orphans.enabled: true` (opt-in, default `false`). Runs AFTER the Phase 4 commit+push (#490). Then follow [`references/phase-4b-worktree-orphan-sweep.md`](references/phase-4b-worktree-orphan-sweep.md): `checkWorktreeOrphans()` only PROPOSES; you render the AUQ, and nothing is removed without the operator's choice.

## Phase 5: Issue Cleanup

> Always runs. Full procedure: [`references/phase-5-issue-cleanup.md`](references/phase-5-issue-cleanup.md).

1. Close resolved issues with the single CLI call `node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-close-strip-labels.mjs" --close [--vcs gitlab|github] [-R <spec>] <id>...`. A `closed: false` in its per-id JSON output is a finding, not done (#308).
2. Update partially-done issues.
3. File the last Phase 1.85 plan. Step 3 is the only place that files its `issue` items, discovery, review and SPIRAL/FAILED items (`createSpiralCarryoverIssue`) included; it also writes the `checklist` lines into the origin issue.
4. Step 3b: fold over-cap creations and the plan's `collector` items (#1947) into one `[Backlog-Sammel]` collector. A set `plan.stop` stops the close there, because a parked text may be confidential.
5. Only after 3b: `markOpenQuestionAnsweredOnDisk`, never in Phase 1.65.
6. Step 3b.3: print the session's issue balance (`scripts/issue-balance.mjs`).

## Phase 6: Final Report

> **First, end your own background tasks (#2120).** Stop every background shell, monitor, background agent and cron this session started (`TaskStop` / `CronDelete`) and name them in the report (an open shell, monitor or agent makes `nav sitzung schliessen` refuse with rc 4). A pipeline watcher still needed must already be listed in the train manifest written with the waiting answer before `/close` (Phase 4.5); stop it anyway and name it. If it is not listed, name it under **Nicht geprüft**; never write a manifest here. Lead sessions with rotation keep their rotation crons.

Then present the **Session Summary** with every section of [`references/session-summary-template.md`](references/session-summary-template.md), including the Docs Health line (Phase 2.3) and the Custom Phases line (Phase 2.5).

- **Entscheidungen für dich** and **Nicht geprüft** are mandatory (#1950): ≤ 5 points each, `keine` / `none` allowed, never omitted. In a non-German report they are `Decisions for you` and `Not checked`; the language is `owner.language`, without `owner.yaml` the language of the conversation.
- Open `[Abnahme]` issues go under **Abnahme offen** and never count as Completed (#1678).
- **Vorhersagen gegen Ergebnis** only when STATE.md carries `## Predictions` (#2291).

End your answer with one line: `Next: /session-orchestrator:session` (Codex: `$` instead of `/`; Cursor, Pi: without the prefix) in a fresh window, with the top open issue from the recommendations, or `Next: nothing open`.
