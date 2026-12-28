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

> **Platform Note:** State files (STATE.md, wave-scope.json) live in the platform's native directory: `.claude/` (Claude Code), `.codex/` (Codex CLI), `.cursor/` (Cursor IDE), or `.pi/` (Pi). All references to `.claude/` below should use the platform's state directory. Shared metrics live in `.orchestrator/metrics/`. See `skills/_shared/platform-tools.md`.

> **Project-instruction file:** `CLAUDE.md` and `AGENTS.md` (Codex CLI) are transparent aliases — see [skills/_shared/instruction-file-resolution.md](../_shared/instruction-file-resolution.md). All references to `CLAUDE.md` in this skill resolve via that precedence rule.

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Claude Code replaces this with the plugin's absolute path when it loads this file. Where it appears unreplaced — in a file this skill reads with the Read tool, or on Codex, Cursor or Pi — the plugin root is the directory that contains this skill's `skills/` folder (two levels above the folder of this SKILL.md). Write that absolute path literally into every command that starts a plugin script: the Bash tool has no plugin variable, and shell variables do not survive between tool calls.

## Phase 0: Bootstrap Gate

Read `skills/_shared/bootstrap-gate.md` and execute the gate check. If the gate is CLOSED, invoke `skills/bootstrap/SKILL.md` and wait for completion before proceeding. If the gate is OPEN, continue to Phase 1.

<HARD-GATE>
Do NOT proceed past Phase 0 if GATE_CLOSED. There is no bypass. Refer to `skills/_shared/bootstrap-gate.md` for the full HARD-GATE constraints.
</HARD-GATE>

## Phase 0.5: Parallel-Aware Preamble

> Skip silently when `persistence: false` in Session Config.

Before Phase 1, run the parallel-aware preamble per `skills/_shared/parallel-aware-preamble.md`. The preamble detects other active sessions in the worktree-family via `findPeers(repoRoot, { mySessionId })`, classifies the caller's mode via `classifyMode(callerMode)` against the exclusivity-matrix, and fires the appropriate AUQ on conflict.

**Outcome handling:**
- `PASS_THROUGH` → continue to Phase 1
- `EXCLUSIVE_BLOCKED` does not occur here: only `scripts/session-mode-gate.mjs` returns it, and `/close` does not run it (preamble § Exclusivity gate)
- `PROMOTION_OFFER` → user picks Worktree-Promotion (see `parallel-aware-auq.md` outcome-handling — calls `enterWorktree()`), in-place + Deviation, or Abbrechen

For session-end specifically: the preamble is DETECTION-ONLY. The lock-release path in later phases keeps its current behavior — releasing the OWN session's lock requires no matrix consultation.

**Implementation reference:** `skills/_shared/parallel-aware-preamble.md § Implementation`.
**AUQ reference:** `skills/_shared/parallel-aware-auq.md`.

## Phase 0.55: Setup pre-check (#2230)

Run `node "${CLAUDE_PLUGIN_ROOT}/scripts/setup-precheck.mjs" --repo-root "$PWD" --json` once. When its `vcs` item has `value: "none"` (no git remote), this close is local; `status: unknown` is an unrecognised remote, not a missing one, so push as usual. Say once: `No git remote: closed locally; push, mirror and issue tracker skipped.` Then skip Phases 4.3–4.5 and every `glab`/`gh` call: carry-over items stay listed in the Session Summary. This is not an error and needs no question. Verification and the local commit run as usual.

## Phase 0.6: Skill-Invocation Self-Report (#724, C4)

> Skip the self-report when the native `Skill` tool invoked `session-end`. The `PreToolUse` hook owns that selection. Recording it here too counts one invocation twice. Apply this rule to each invocation separately.
>
> If you read this file directly to run `session-end`, run the block below once. It supplies the selection that the `Skill` hook cannot see. A failed report never blocks the close.

Run from the project root. Keep the here-document quoted so the plugin path is data, even when it contains an apostrophe or a dollar sign.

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

> Always runs, first. Reads back the agreed plan and dispositions every item: 1.1 Done (verify with evidence; an acceptance contract of the session's PRD is checked once with `acceptance-contract.mjs verify`, #2468) + 1.1a File-Level Grounding + 1.1b External Acceptance (open `[Abnahme]` issues, closed only on oracle evidence), 1.2 / 1.3 / 1.4 which COLLECT carryover candidates and file nothing (#769), 1.5 Discovery Scan, 1.6 Safety Review + 1.6.6 "What Not To Retry", then **1.65 Handover Alignment Gate** — the only place `[Carryover]` filing is authorized to originate, fail-open to "everything carries" — followed by 1.7 Metrics Collection, 1.8 Session Review, **1.85 Rest Wave** (#2174: follow-ups are finished in this session before any is filed), and 1.9 / 1.10 Mission-Status classification + breakdown. Full procedure: [`plan-verification.md`](plan-verification.md).

## Phase 2: Quality Gate

> Always runs and is BLOCKING — do NOT commit broken code. A check with status `skip`, or `verdict: "skipped"`, is reported as "skipped" with the reason from `skipped_checks`, never as passed; it does not block the close. Runs every check in `verification-checklist.md`, then Phase 2.0a Echo-Stub Detection (GH #42 — a non-empty `stubbed` map from `gate-full.mjs` blocks `/close` under `enforcement: strict`, warns under `warn`, and only logs to stderr under `off`), 2.1 Vault Validation, 2.2 CLAUDE.md (or AGENTS.md) Drift Check and 2.3 Vault Staleness Check — each gated by its own Session Config key. Full procedure incl. the per-mode routing matrices: [`references/phase-2-quality-gate.md`](references/phase-2-quality-gate.md).

## Phase 2.4: Security-Delta (#1769)

> Opt-in via `security-delta.mode` (`off | warn | strict`, default `off`); skip silently when off or absent. Runs `scripts/security-delta.mjs` on `$SESSION_RANGE` and routes its JSON: `pass` → one Session Summary line, `warn` → findings listed + offered as carryover candidates, `block` (strict, exit 3) → AUQ like Phase 2.5 `hard`. Unreadable output counts as `degraded`, never clean. Full procedure: [`references/phase-2-quality-gate.md`](references/phase-2-quality-gate.md) § 2.4.

## Phase 2.5: Custom Phases (#637)

> Opt-in. Skip this phase entirely if `custom-phases` in `$CONFIG` is absent or `[]` (the default).

Repos declare deterministic close/housekeeping phases as a **contract** (not the freeform `special:` convention): each phase runs a `command` with exit-code gating and Final-Report reporting. The block is parsed by `scripts/lib/config/custom-phases.mjs`; each record is `{ name, when, command, mode, review }` (already validated — unsafe records were dropped at parse time). Example: a repo with multi-language texts can run its translation check here as a `warn` phase — see [Example: translation check at session close](../../docs/session-config-reference.md#example-translation-check-at-session-close).

#### Step 1 — Read + filter by `when`

Read `custom-phases` from `$CONFIG` and the `session-type` from STATE.md frontmatter (`feature | deep | housekeeping | none`):

- If `session-type === 'housekeeping'`: keep phases with `when ∈ {housekeeping, both}`.
- Otherwise (`feature`/`deep`/any other): keep phases with `when ∈ {session-end, both}`.

If no phases remain after filtering, skip to Phase 3.

#### Step 2 — Run each phase in declaration order

For each kept phase:

- `mode === 'off'` ⇒ skip silently (do not run the command).
- Otherwise run `command` via Bash with two environment variables prefixed to the invocation, single-quoted and never interpolated into `command` (#2121): `SO_SESSION_START_REF='<STATE.md session-start-ref>'` — only when it is a full 40- or 64-hex SHA, else empty — and `SO_SESSION_ID='<STATE.md session label>'` (the semantic label, not the raw ledger id). `command` itself cannot reference them (`$` is rejected at parse time); the repo's script reads them. Phase 2.5 runs BEFORE the Phase-4 commit, so a script that needs "what did this session change" compares the ref against the WORKING TREE plus untracked files (`git diff --name-only "$SO_SESSION_START_REF"` and `git ls-files --others --exclude-standard`), and treats an empty ref as "not measurable", never as "nothing changed". Capture the **exit code** and the **last ~10 lines of stdout** (these become the report summary — do NOT inline the full output).
- After each run (not for `mode: off`) record it: `node "${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs" --type orchestrator.custom_phase.completed --payload '{"name":"<name>","mode":"<mode>","exit_code":<code>}'`.
- If `review` is set, read that file after the command as the review step and note its path in the report.

#### Step 3 — Route by `mode`

- `mode === 'warn'` (default): record the result (name, exit code, summary) for the Phase 6 Final Report "Custom Phases" line. Never block the close — even on a non-zero exit.
- `mode === 'hard'`:
  - exit code `0` ⇒ continue; record `<name>: pass (mode=hard)`.
  - exit code `≠ 0` ⇒ **BLOCK the close** using the same routing pattern as Phase 2.3 strict-mode. `mode: hard` here is an operator-declared repo contract (the repo deliberately chose `mode: hard`), so the block semantics are preserved — but the AUQ now ALSO offers a warn + carryover escape hatch. Present the phase name + captured summary and offer:
    - On Claude Code: AskUserQuestion with options:
      1. "Fix and retry Phase 2.5" (Recommended) — exit close, let the user investigate.
      2. "Warn + carryover and close" — file a carryover issue (labels `carryover`, `priority::high`) titled `[Carryover] custom-phase '<name>' (mode=hard) exited <code>` capturing the phase name + captured summary for a follow-up session, log the Deviation entry, then continue the close.
      3. "Override and close" — proceed, log a Deviation entry in STATE.md `## Deviations`:
         `- [<ISO timestamp>] Phase 2.5: custom-phase '<name>' (mode=hard) exited <code>, overridden by user.`
         In addition to the Deviation entry, emit an override-ratio event so the override feeds the `override_ratio` metric (#730/H5): `node "${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs" --type orchestrator.finding.overridden --payload '{"phase":"2.5","kind":"custom-phase-hard","count":N}'`.
      4. "Abort close" — exit close without writing.
    - On Codex CLI / Cursor IDE: same options as a numbered Markdown list.

A `hard`-fail (whether overridden or not) ALWAYS appends its result line to STATE.md `## Deviations`; `warn`-mode results do not.

#### Step 4 — Surface to closing report

Pass each phase result `(name, mode, exitCode, summary, review?)` forward to the Phase 6 Final Report "Custom Phases" line (see Phase 6 below).

## Phase 2.6: Broken-Window Budget (#730/H5)

> Opt-in via `broken-window-budget.enabled` in Session Config (default `false`).
> Skip silently when disabled.

Assemble the in-memory "knowingly-broken shipment" list from THIS session's
already-computed results — no new detection logic, only aggregation:

1. Phase 2.0a stub findings (`result.stubbed`) that shipped anyway under `enforcement: warn`.
2. Phase 2.3 / 2.4 / 2.5 "Override and close" choices (reuse each entry's Deviation-log payload verbatim).
3. Phase 1.8 MED/LOW findings routed to "Unresolved Review Findings" (#617).
4. Wave-level reviewer findings overridden without a fix task (`## Deviations` entries matching `reviewer finding overridden` — written by wave-executor §5/5a).

For EACH item: file a hard-terminated closure issue via `createBrokenWindowIssue()`
from `scripts/lib/spiral-carryover.mjs` — labels `broken-window` + `priority::high`,
due-date = today + `broken-window-budget.due-days` (default 7; `glab` native
`--due-date`, `gh` fallback: `Due: <date>` as first body line — GitHub has no
native due-date field). Idempotent per task-hash — re-running a close never
duplicates issues.

Emit ONE event per filed issue (note: event-name segments use underscores, never hyphens):

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs" --type orchestrator.broken_window.filed --payload \
  '{"source":"<2.0a|2.3|2.5|1.8|wave-override>","issue":<IID>,"due":"<YYYY-MM-DD>"}'
```

Non-blocking: a filing failure is a WARN, never blocks the close (same fail-open
discipline as `createSpiralCarryoverIssue`).

## Phase 2.7: Design-Review Gate (#1452)

> Default on, warn-only (nothing switches automatically): `scripts/design-review.mjs check` prints `WARNING … would refuse` (exit 0) where UI changed, the repo can render it and no review covers it; `WARNING` lines go into the summary. Full procedure: [`references/phase-2-quality-gate.md`](references/phase-2-quality-gate.md) § 2.7.

## Phase 3: Documentation Updates

> Always runs. Refreshes the session-lock heartbeat at entry (`updateHeartbeat`, #590-3 — skip when `persistence: false`) so a long close-out cannot lapse the 4h TTL, then walks 3.0 Defensive Cleanup → 3.1 SSOT files → 3.2 Docs Verification → 3.2a Session Handover → 3.3 Claude-rules freshness → 3.4/3.4a STATE.md write + coordinator-snapshot cleanup → 3.45 Telemetry Flush → 3.5/3.5a/3.6.x session memory, learning extraction and the mechanical skip-plan tail → 3.7/3.7a/3.7b/3.7c/3.7d/3.7e metrics write, recommendations, durable commit (#490), vault board → closed, session-eval, vault orphans named (#1563). Full procedure: [`references/phase-3-documentation-updates.md`](references/phase-3-documentation-updates.md).

## Phase 3.8: Session Lock Release (#330)

> Gate: Only run if `persistence` is `true` in Session Config. Skip silently otherwise.

After STATE.md is finalized with `status: completed` (Phase 3.4) and Recommendations are written (Phase 3.7a), release the distributed session-lock with ONE verifying command:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/release-session-lock.mjs" --session-id "<raw session_id>" --json
```

`--session-id` is the PHYSICAL raw value established by session-start Phase 1.2 and stored in `.orchestrator/session.lock` `session_id` — never STATE.md `session:` and never `semantic_session_id`, both of which are attribution labels.

No `--repo-root`: the command looks for the checkout whose lock carries that id itself (#1730) — the registry's `session_root`, the cwd's checkout, its main checkout, a registered linked worktree — and names it in the JSON (`repo_root`, `root_source`). Before, it read only the cwd, answered `absent` with exit 0 when the lock sat in the other checkout, and the lock stayed.

The command releases the lock only when that raw id owns it, emits the terminal `orchestrator.session.lock.released` breadcrumb, and then RE-READS the lock path: **exit 0 means the lock is provably gone.** It replaces the hand-executed `release()` this phase used to prescribe, which deleted the lock silently — the SessionEnd hook then found `status: 'absent'` and emitted nothing either, so a lock lifecycle ended with no terminal event at all (#1395: 5 `lock.acquired` against 0 `lock.released` in this repo). `outcome: "absent"` is a normal exit-0 result (idempotent re-run; nothing was released, so no event is written). A verified release also leaves `.orchestrator/runtime/lock-released/<raw session_id>.json` (`release_marker: true` in the JSON), so a later `compact` or `resume` of the same raw session does not re-create the lock (#1651); `startup` and `clear` take a lock as before, and the session's next `acquire()` removes the marker.

A non-zero exit is a WARN, never a blocker — log `⚠ session-lock: <outcome>` and continue; the TTL provides automatic expiry for the next session:

- **exit 1** — the lock is owned by a different raw session id, so nothing was touched. That is ambiguous by design: do **not** retry with an equal `semantic_session_id`, STATE.md `session`, or owner proof. Leave that live lock for its TTL/Reaper lifecycle.
- **exit 2** — system error (unreadable/corrupt lock, owner-proof mismatch, the lock still present after release, or the breadcrumb could not be written).

The lock is released here — AFTER all STATE.md writes are complete and BEFORE the commit is staged in Phase 4.1. This ordering ensures a clean handover when the current raw owner releases it: the lock file is absent from the working tree when the commit is assembled, so it is not accidentally staged.

## Phase 4: Commit & Push

### 4.1 Stage Changes
- **Stage files individually**: `git add <file>` — NEVER `git add .` or `git add -A`
- **Always stage these session artifacts** (if modified):
  - `.orchestrator/metrics/sessions.jsonl` (session summary from Phase 3.7)
  - `.orchestrator/metrics/learnings.jsonl` (learnings from Phase 3.6)
  - `.orchestrator/metrics/eval.jsonl` (eval record from Phase 3.7d, if modified — note: in repos where metrics are gitignored this is a no-op)
  - `<state-dir>/STATE.md` (session state, if persistence enabled)
  - Any files created or modified by wave agents
- Review staged changes: `git diff --cached` — verify every change is from THIS session
- If you see changes you did NOT make, ask the user (parallel session awareness)

### 4.2 Commit
Use Conventional Commits format:
```
type(scope): description

- [bullet points of what changed]
- Closes #IID1, #IID2 (if applicable — never an `[Abnahme]` IID, plan-verification 1.1b)

Co-Authored-By: Claude Opus 4.6 (1M context) <noreply@anthropic.com>
```

For sessions with many changes, prefer ONE commit per logical unit (not one mega-commit).

After the final commit, follow [Review-Checks](references/phase-4-review-checks.md) on that HEAD and report the advisory verdict without blocking the push.

### 4.3 Push
When a navigator fleet runs this session (an active lease, `scripts/lib/fleet-protocol.mjs`) and its instructions name a push route, push through that route — `push-check --execute <worktree>`, which measures the hook, pushes and starts exactly one MR pipeline (#1897). It must not be preceded by a plain `git push`. Otherwise:
```bash
git push origin HEAD
```

On this route, if `origin` cannot be resolved, the push fails and the Phase 4.2 commit does not reach `origin`; whether it still leaves through a configured mirror is decided in Phase 4.4.

### 4.4 GitHub Mirror (if configured in Session Config)

Three states, three DISTINGUISHABLE outcomes. The predecessor of this block
(`git remote get-url github 2>/dev/null && git push github HEAD 2>/dev/null || echo "GitHub mirror: not configured"`)
collapsed a **failed push** into `GitHub mirror: not configured` and exited 0 — git's real
error went to `/dev/null`, so a broken mirror was indistinguishable from an unconfigured one
(`.claude/rules/bash-harness-pitfalls.md` — "Silence is not success"). That matters more once
anything is wired to the mirror (e.g. a Vercel Git deploy): a silently-failing push means the
downstream artifact never updates and nobody is told.

Run it verbatim — `tests/skills/session-end/github-mirror-push.test.mjs` extracts the block
between the markers and executes it, so no second copy of this command may exist.

```bash
# --- github-mirror-push:begin ---
# The 'github' remote is checked FIRST: without one there is nothing to mirror,
# so a consumer repo (even one without a Session Config) skips with exit 0.
# With a remote, Session Config `mirror` decides (#1034), read through parse-config.mjs:
#   `mirror: none`       → never push, even with a 'github' remote (explicit opt-out)
#   key absent or `mirror: null` → push nothing, name the missing entry, exit 0
#                          (#2596): a remote alone is no approval to publish.
#   Source anchor for `github` and `curated`: only when HEAD is on branch `main`
#                          AND equals origin's main (`git ls-remote`, after the
#                          4.3 push) — GitHub main deploys production, so a
#                          feature branch or unpushed/unreviewed local commits
#                          skip (exit 0, nothing pushed); origin unreadable →
#                          WARN, exit 1. Only `github` accepts a repo without an
#                          'origin' remote; the branch must still be `main`.
#   `mirror: github`     → push the anchored commit to github main, but only after
#                          `github-export.mjs --plain-guard` (#1645): when HEAD or
#                          origin's main carries
#                          .orchestrator/policy/public-export.json, the repo
#                          publishes curated only and must not push its full
#                          private history → WARN, exit 1, nothing pushed.
#   `mirror: curated`    → publish ONE squash snapshot (scripts/github-export.mjs,
#                          #1631) on top of the verified public github main,
#                          never HEAD. Export exit 3 = nothing to publish (no
#                          push), other non-zero → WARN, exit 1. Bound to the
#                          scanned sha (read from the export's stdout only):
#                          push URL must equal fetch URL, then `--verify <sha>`
#                          re-checks it right before the push (one commit on the
#                          ls-remote-verified github main, trailer
#                          `Source-Commit: <origin main>`, no excluded path in its
#                          tree), else WARN, exit 1; the push sends that sha, not
#                          the export ref. Plain push, no lease: the commit's
#                          parent IS the verified sha, and a plain push is
#                          fast-forward-only, so GitHub itself rejects it if its
#                          main moved to anything that is not an ancestor of that
#                          sha — the same anchor a lease would enforce, without a
#                          force flag (blocked by the destructive-command guard).
#   any other value / config unreadable → loud WARN, no push, exit 1
# Use the plugin checkout's own export code so it matches the policy being exported.
# In a consumer repo, use the loaded plugin.
# Unresolvable → its own WARN + exit 1 (never "Session Config unreadable").
# State 0: not a git repository at all → loud WARN, exit 1. This state was MISSED
#          in the first version and is the reason it is listed first now: outside
#          a repo, `git remote get-url` fails with "fatal: not a git repository",
#          which is indistinguishable from "no such remote" by exit code alone.
#          The block then announced "no 'github' remote configured — skipping
#          (not an error)" and exited 0 — fail-open, in the very fix written to
#          close a fail-open. Found by an adversarial reviewer, not by the author.
# State 1: no 'github' remote      → informational, exit 0 (legitimate for consumer repos)
# State 2: push succeeded          → confirmation WITH the pushed SHA, exit 0
# State 3: push FAILED             → loud WARN on stderr WITH git's real output, exit 1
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

State 3 exits non-zero on purpose: it is the only machine-readable signal that the mirror is
behind. Report it to the operator in the session summary; do not retry silently and do not
swallow it with `|| true`.

**A skip goes into the summary too, with its reason.** Copy the printed line; a bare "skipped" hides
that a repo which used to mirror without a `mirror` entry has stopped (#2596).

### 4.5 Only a Pipeline or Release Train Left

Do not wait for a pipeline or release train inside session-end. If the session has no other work left, apply `skills/_shared/fleet-protocol.md` § Rücklauf an den Navigator (Pflicht) with the wait case `zug-<name>`: exactly one report in this `/close` turn, only with fleet integration (`flotte: true`). That the waiting answer before `/close` already reported the train is intended — every waiting turn triggered by an input (`/close` is one) reports once (#1611); turns woken by `/loop`, a Monitor event, an own background agent or shell, or ScheduleWakeup do not. Write NO handover or train manifest here — a coordinator only acts on one written with the waiting answer before `/close` (same section, Übergabe und Zug-Manifest) — and never invoke `/close` or another close yourself. Then continue with Phase 4a; never gate the close on a reply (CSM-004).

**Queue marks on the own handover (#1639).** With fleet integration — whether or not a train is left — re-check the newest own handover or train manifest in the fleet folder (fleet-protocol § Flotten-Ordner und Session-Name gives `<name>`, `<cwd>` and `<startedAt>`): `node "${CLAUDE_PLUGIN_ROOT}/scripts/handover-queue-check.mjs" --name <name> --fleet-dir <cwd>/.orchestrator/runtime/fleet --since <startedAt> --apply --repo <repo> [--navigator-cli <koordinator-cli>]`, same `<repo>` and CLI as fleet-protocol Schritt 1a. It files every open point that still lacks a `queue:#`/`issue:#` mark and writes the id into the file; this edits the existing file and is not the forbidden new handover. `--since` keeps a predecessor's file of the same session name out (names repeat across days). Exit 3 mit `Pflichtabschnitt fehlt`: fehlende Abschnitte ergänzen (`keine` ist erlaubt), Prüfung erneut ausführen. Only for remaining unmarked points (e.g. the CLI is unreachable), name `Übergabe ohne Queue-IDs: <n> Punkte` with the listed points in the session summary. It never blocks the close; without fleet integration or without an own file it is a silent no-op (exit 0).

## Phase 4a: Auto-Promoted Worktree Cleanup (#575 P3.2)

> Skip when `persistence: false`; skip silently unless the CURRENT worktree is an auto-promoted sibling — `detectAutoPromotedWorktree()` from `scripts/lib/session-end/worktree-cleanup.mjs` (marker `.orchestrator/promoted-from.json` first, legacy basename match as fallback, #1069). Runs AFTER the Phase 4 commit+push, never before (#490 durableCommit ordering). Clean worktree → auto-remove with WARN; dirty → the 3-option AUQ (`Behalten` / `Löschen` / `Manuell`) before any destructive action, per PSA-003. Full procedure: [`references/phase-4a-worktree-cleanup.md`](references/phase-4a-worktree-cleanup.md).

## Phase 4b: Worktree-Orphan Sweep (#831/B5)

> Skip when `persistence: false`; skip silently unless `worktree-orphans.enabled: true` (opt-in, default `false`). Runs AFTER the Phase 4 commit+push (same #490 invariant as 4a). `checkWorktreeOrphans()` from `scripts/lib/session-end/worktree-orphan-sweep.mjs` PROPOSES with a read-only argv set; the coordinator DISPOSES via the AUQ it renders itself. Full procedure: [`references/phase-4b-worktree-orphan-sweep.md`](references/phase-4b-worktree-orphan-sweep.md).

## Phase 5: Issue Cleanup

> Always runs. Closes resolved issues via the single `node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-close-strip-labels.mjs" --close [--vcs gitlab|github] [-R <spec>] <id>...` CLI call (strips `status:*` labels, closes, then re-reads each id; a `closed: false` in its per-id JSON output is a finding, not done — #308), updates partially-done issues, and in Step 3 FILES the last Phase 1.85 plan — the deferred `createSpiralCarryoverIssue` call for SPIRAL/FAILED items lives here, and so does the `markOpenQuestionAnsweredOnDisk` write, which runs after Step 3b; neither runs in Phase 1.65 (atomicity). Step 3 is the only place that files the plan's `issue` items, discovery and review findings included, and it writes the `checklist` lines into the origin issue. Step 3b folds non-exempt over-cap creations AND the plan's `collector` items (#1947) into one `[Backlog-Sammel]` collector (`planBacklogCollector`; `plan.stop` stops the close there, because a parked text may be confidential), Step 3b.3 prints the session's issue balance (`scripts/issue-balance.mjs`). Full procedure: [`references/phase-5-issue-cleanup.md`](references/phase-5-issue-cleanup.md).

## Phase 6: Final Report

> **First, end your own background tasks (#2120).** Before the report, stop every background shell, monitor, background agent and cron this session started (`TaskStop` / `CronDelete`) and name them in the report (an open shell, monitor or agent makes `nav sitzung schliessen` refuse with rc 4). A pipeline watcher still needed must already be listed in the train manifest written with the waiting answer before `/close` (Phase 4.5); stop it anyway and name it. If it is not listed, name it under **Nicht geprüft** — never write a manifest here. Lead sessions with rotation keep their rotation crons.

Present to the user the **Session Summary**: Completed / Abnahme offen (open `[Abnahme]` issues from Phase 1.1b — never counted as Completed, #1678) / Carried Over / Dropped at Handover Gate (#769) / New Issues Created incl. the issue-balance line (Phase 5 Step 3b.3, #1947) / **Entscheidungen für dich** + **Nicht geprüft** (German titles in a German report, else `Decisions for you` + `Not checked`; the language is `owner.language`, without `owner.yaml` the language of the conversation; mandatory, ≤ 5 points each, `keine` / `none` allowed, never omitted) + Ergebnis gegen Erwartung (#1950) + Vorhersagen gegen Ergebnis (#2291, only when STATE.md carries `## Predictions`) / Unresolved Review Findings (MED-LOW, #617) / Metrics — including the Docs Health line rendered from the Phase 2.3 result and the Custom Phases line from Phase 2.5 — / Next Session Recommendations. Full template plus the Test-delta and Documentation-Coverage anchors: [`references/session-summary-template.md`](references/session-summary-template.md).

## Sub-File Reference

| File | Purpose |
|------|---------|
| `plan-verification.md` | Phase 1 FULL procedural body (1.1 … 1.10) — SESSION_START_REF accessor, 1.1a File-Level Grounding, the #769 Candidate Record Format, 1.5 Discovery Scan, 1.6 Safety Review + 1.6.6 "What Not To Retry", **1.65 Handover Alignment Gate** (routing, AUQ shapes, fail-open, telemetry), 1.7 Metrics, 1.8 Session Review, **1.85 Rest Wave**, 1.9/1.10 Mission-Status |
| `verification-checklist.md` | Phase 2 quality gate checklist and checks |
| `references/phase-2-quality-gate.md` | Phase 2 full procedural body — Phase 2.0a Echo-Stub Detection (GH #42), 2.1 Vault Validation, 2.2 CLAUDE.md/AGENTS.md Drift Check, 2.3 Vault Staleness Check (mode resolution, probe invocation, aggregation + routing, closing-report surface), 2.4 Security-Delta (range, CLI call, verdict routing, strict-block AUQ) |
| `discovery-scan.md` | Phase 1.5 embedded discovery dispatch and findings triage |
| `metrics-collection.md` | Phase 1.7 JSONL schema and conditional field rules |
| `vault-operations.md` | Phase 2.1 validator bash contract and reporting matrix |
| `drift-operations.md` | Phase 2.2 drift-checker bash contract and reporting matrix |
| `references/phase-3-documentation-updates.md` | Phase 3 full procedural body — final heartbeat (#590-3), 3.0 Defensive Cleanup, 3.1 SSOT files, 3.2/3.2a docs + handover, 3.3 rules freshness, 3.4/3.4a STATE.md write + snapshot cleanup, 3.45 Telemetry Flush, 3.5/3.5a/3.6.x memory + learnings + tail dispatcher, 3.7/3.7a/3.7b/3.7c/3.7d/3.7e metrics, recommendations, durable commit, vault board, session-eval, vault orphans |
| `phase-3-2-docs-verification.md` | Phase 3.2 full procedural body — docs-tasks load, SESSION_START_REF, per-task loop, mode-gated report, Documentation Coverage block |
| `learning-patterns.md` | Phases 3.5a + 3.6 extraction heuristics, confidence updates, passive decay, and JSONL write procedure |
| `phase-3-6-tail.md` | Phase 3.6.x tail — detail procedures for the tail phases: 3.6.3 Memory-Proposals Collection (`collectProposals` + AUQ multiSelect + `promoteAndClear`, composing `writeApproved` + `clearProposalsJsonl` behind a mechanical write-before-clear guard, #828), **3.6.4 Expired-Learnings Sweep — MECHANICAL since 2026-09-09**: after `planTailPhases()`, call `runTailPhases({ repoRoot, plan })` from `scripts/lib/session-end/tail-runner.mjs` (delegating to `runExpiredSweep`) and report `result['3.6.4']` (`ran`, `scanned`, `archived`); the event `orchestrator.learnings.sweep_applied` is the proof it ran (Epic #723 B4), **3.6.5 Auto-Dream — RETIRED** and **3.6.7 Auto-Dialectic — RETIRED** (both replaced by the session-start `maintenance-due` probe, `checkMaintenanceDue` in `scripts/lib/maintenance-due-banner.mjs`; headings kept as two-line stubs because other docs cite them), 3.6.6 Skill-Applied Judge (#645 L3 — two calls, not one: `buildSkillEvidence` from `scripts/lib/skill-evidence-window.mjs` renders this session's transcript into the evidence window, then `runSkillJudge` judges it and the coordinator writes each judgment via `appendSkillJudgment`; on empty evidence text `runSkillJudge` returns `status: 'no-evidence'` and does NOT dispatch, #1399 — the exact call shape is in the sub-file, do not reconstruct it here), 3.6.8 Reconciliation Rule Proposals (#696 FA3 — `runReconcile` + AUQ + `writeApprovedRules`). Loaded on demand by the SKILL.md skip-plan dispatcher (#724) — only phases with `run: true` in the `planTailPhases()` plan execute |
| `scripts/lib/session-end/phase-skip.mjs` | Phase 3.6.x tail skip-plan aggregator (#724) — `planTailPhases({repoRoot, config, sessionId, platform})` → `{plan, skippedReport}`; side-effect-free (reconcile/sweep via dry-run — no writes), never-throws (per-phase probe error fail-opens to `run: true`). Since 2026-09-09 it plans FOUR phases, not six: the 3.6.5 (auto-dream) and 3.6.7 (auto-dialectic) deciders were removed with those phases' retirement. Its APPLY half for 3.6.4 is `scripts/lib/session-end/tail-runner.mjs` (`runTailPhases`, `runExpiredSweep`) — the planner fails OPEN, the runner fails CLOSED |
| `references/phase-3-documentation-updates.md` § 3.45 | Telemetry Flush (advisory, #844; MECHANICAL since #1138 — `hooks/on-session-end.mjs` calls `flush()` itself at the end of every teardown and emits an `orchestrator.telemetry.flush` breadcrumb, so this phase is the DESCRIPTION and the fallback, never the trigger; a coordinator that skips it changes nothing) — `flush()` from `scripts/lib/telemetry/sync.mjs` drains the host-local send-queue fire-and-forget; no config key (send-gate is `resolveConsent()` inside the module, fail-closed); skip when `persistence: false`; never-throw + ~3s-bounded, offline → bounded oldest-dropped queue, optional `Telemetry: sent/queued/gated` close-summary line, NEVER an error banner; runs late in the close after Phase 3.7 |
| `session-metrics-write.md` | Phase 3.7 JSONL append, vault-mirror invocation, durable narrative mirror (`mirrorNarrative`, #675), and behavior matrix |
| `phase-3-7a-recommendations.md` | Phase 3.7a full procedural body — computeV0Recommendation call, STATE.md field write, data source guarantee, error mode |
| `phase-3-7a-recommendations.md` § 3.7b | Phase 3.7b full procedural body — `withDurableCommit` invocation for `sessions.jsonl` + `STATE.md` (#490 AC2), `enabled:false` local no-op, autopilot.jsonl exclusion note |
| `references/phase-3-documentation-updates.md` § 3.7c | Vault Board → Closed (#674) — `mirrorBoard({ explicitStatus: 'closed' })` transitions this repo's board row to `closed`; gated on `vault-integration.enabled`, generator-marked + idempotent, non-blocking, ordered after 3.7b and before 3.7d/3.4/3.8 |
| `references/phase-3-documentation-updates.md` § 3.7d | Session-Eval (opt-in — #803) — `node "${CLAUDE_PLUGIN_ROOT}/scripts/eval-session.mjs" --json` scores the just-closed session; gated on `eval.enabled` + `eval.mode != off` (parsed by `scripts/lib/config/eval.mjs`), optional `eval-judge` dispatch + `writeEvalReport`, advisory/never-blocks-close, ordered after 3.7 (record must exist) and before 3.4/Phase 4 (record committed with the session). Full flow in `skills/eval/SKILL.md` |
| `references/phase-3-7e-vault-orphans.md` | Phase 3.7e Vault Orphans (#1563) — `node "${CLAUDE_PLUGIN_ROOT}/scripts/vault-orphans.mjs" --since <started_at> --json` (`findVaultOrphans` in `scripts/lib/session-end/vault-orphans.mjs`, read-only `git ls-files --others`) names untracked vault files modified since the session start, minus `_generator: session-orchestrator-` files; candidates only (mtime is no proof), one Open Question via `appendOpenQuestionOnDisk`, never commits/moves/deletes in the vault; `unavailable` = "could not measure", never "no orphans"; gated on `vault-integration.enabled`, ordered after 3.7d and before 3.4 |
| (inline) Phase 3.8 | Session Lock Release — `release()` uses the physical raw `session_id`; raw mismatch/absent is non-fatal but never repaired with semantic labels or proof (live ambiguity remains for TTL/Reaper); fs-errors are non-fatal; runs after STATE.md writes and before Phase 4 commit staging |
| (inline) Phase 4 | Commit & Push — stage individually (PSA-004), commit, push to origin, then the `github-mirror-push` block (not-a-repo / no `github` remote / skipped, e.g. no `mirror` entry / pushed / push failed), then 4.5 (only a pipeline or train left → one fleet Rücklauf `zug-<name>` in this turn, fleet integration only; no manifest, no self-close) |
| `references/phase-4a-worktree-cleanup.md` | Phase 4a full procedural body — auto-promoted-worktree detection (`detectAutoPromotedWorktree`, marker-keyed since #1069), clean-check, clean auto-remove path, dirty 3-option AUQ (`Behalten`/`Löschen`/`Manuell`), PSA-003 + #490 ordering rationale |
| `references/phase-4b-worktree-orphan-sweep.md` | Phase 4b full procedural body — `checkWorktreeOrphans()` read-only proposal set, the coordinator-rendered AUQ, opt-in `worktree-orphans.enabled` gate |
| `references/phase-5-issue-cleanup.md` | Phase 5 full procedural body — close resolved issues via `node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-close-strip-labels.mjs" --close` (strip `status:*` → close → re-read; `closed: false` is a finding, not done, #308), Step 3 filing of the last Phase 1.85 plan incl. the deferred `createSpiralCarryoverIssue` and `markOpenQuestionAnsweredOnDisk`, Step 3b `[Backlog-Sammel]` collector, discovery issue template |
| `references/phase-5-issue-cleanup.md` § Step 3b.2 (issue-budget reconcile) | Phase 5 issue-budget cross-check — `reconcileIssueBudget({ repoRoot, record, sessionId, rawSessionId, config })` from `scripts/lib/issue-budget-reconcile.mjs` runs on the in-memory session record BEFORE it is appended to `sessions.jsonl`, `emitIssueBudgetReconciled` records `orchestrator.issue_budget.reconciled`, and `formatIssueBudgetReconcileWarn(result)` prints the verdict (`match` / `no-ledger` / `escaped` / `stale-record`) in the Final Report. Ordered AFTER the overflow drain (which resets `overflow[]`) and BEFORE `reapStaleBudgetFiles` (which must not remove the file being read) |
| `references/session-summary-template.md` | Phase 6 Final Report — the full Session Summary template (Completed / Carried Over / Dropped at Handover Gate / New Issues / Unresolved Review Findings / Metrics incl. Docs Health + Custom Phases / Next Session Recommendations) plus the Test-delta and Documentation-Coverage anchors |

## Anti-Patterns

- **DO NOT** commit before running quality gates — a "clean commit" with TypeScript errors is not clean
- **DO NOT** mark issues as closed without verifying the implementation actually addresses them
- **DO NOT** skip creating tracking issues for unfinished work — "I'll remember for next session" always fails
- **DO NOT** use `git add .` or `git add -A` — parallel sessions may have uncommitted work in the tree
- **DO NOT** push to mirrors before verifying origin push succeeded — broken state propagates

## Critical Rules

- **NEVER claim work is done without running verification** — evidence before assertions
- **NEVER commit with TypeScript errors** — 0 errors is non-negotiable
- **NEVER use `git add .`** — stage files individually to avoid capturing parallel session work
- **NEVER skip issue updates** — VCS must reflect reality after every session
- **ALWAYS create issues for unfinished PLANNED work** — SPIRAL/FAILED agent carryover and partially-done plan items (Phase 1.2 / 1.6) ALWAYS get a ticket; nothing planned-but-unfinished is "remembered" without one. The `issue-budget` per-session cap does NOT weaken this: `priority::critical`, the carryover class (`[Carryover]`, `[SPIRAL]`/`[FAILED]`, `type::carryover`, bare `carryover`) and `broken-window` closure issues are exempt from the cap by construction (`scripts/lib/issue-budget.mjs` `EXEMPT_RULES`). Non-exempt over-cap creations are not dropped either — they are parked and folded into one `[Backlog-Sammel]` collector in Phase 5 Step 3b. What is or may be confidential is never parked: the hook refuses it and says how to file it.
- **DO NOT auto-file MED/LOW review findings as issues** (#617). Fix Phase 1.8 / W4 findings in-session when possible. By default, list unresolved MED/LOW findings under "Unresolved Review Findings" in the Final Report. With `issue-budget.small-findings: collect`, add one line per finding to the session's `[Backlog-Sammel]` collector or to the open origin issue if § 1.85 says `checklist`. Only HIGH+/blocking findings and items the plan marks `issue` get their own issue.
- **ALWAYS push to origin** — local-only work is lost work (not possible when Phase 0.55 found no git remote)
- **ALWAYS mirror to GitHub** if configured — keep mirrors in sync
- **ALWAYS review `git diff --cached`** before committing — verify only YOUR changes are staged
