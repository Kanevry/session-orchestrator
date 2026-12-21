# Wave Loop — Dispatch (Step 1)
> Project-instruction file resolution: `CLAUDE.md` and `AGENTS.md` (Codex CLI) are transparent aliases — see [skills/_shared/instruction-file-resolution.md](../../_shared/instruction-file-resolution.md). Wherever this file mentions a project's `CLAUDE.md`, the alias rule applies.

> Resolve `SKILL.md`, `circuit-breaker.md` and `../_shared/…` in the original instructions from the wave-executor skill directory. Follow Markdown links relative to this file.
> **Before [Scope Manifest § 3.1](wave-loop-scope-manifest.md)** read the quota routing instructions under Agent-Type Resolution below.
> **Mandatory before dispatch.** After the manifest, read [steps 0–1, including the resource gate and batch rules](wave-loop-preflight.md) before continuing here.
> After dispatch, run [Started-Set Verification](wave-loop-preflight.md) before [review](wave-loop-review.md).

#### Agent-Type Resolution

**Quota routing first (#2485, #2511).** Before [Scope Manifest § 3.1](wave-loop-scope-manifest.md), the coordinator MUST run this once per agent wave for the planned tasks and all earlier holds, including their dependents. Pass one `--role` per task and keep the corresponding `decisions[]` entries in order. Reuse these decisions at dispatch without querying again. Skip `coordinator-direct: true` waves.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/quota-route.mjs" --json --repo-root "<repoRoot>" --role '<role>' [--role '<role>' ...] [--docs-task '<audience>:<source>,...' ...]
```

`<role>` is each task's plan role from session-plan Step 1.8 (`Impl-Core`, `Docs`, …; case is ignored), never the agent-mapping key (`impl`, `db`). A migration, security-review, release, secrets or incident task passes that name instead. Pass one `--docs-task` per Docs task of the wave with its docs-orchestrator `audience` and `allowed-sources` (for example `dev:diff,git-log,affected-files`). If any declaration is missing, `docs` stays `unchanged` (#2485). Apply `hold` to each affected task and its dependents first (§ 3.1). For each eligible task use its own `decisions[].target`.

- `unchanged`: resolve the agent as below, as today. Also the answer without a usable quota file (env `SO_QUOTA_FILE`, owner.yaml `paths.quota-file`), and on exit 1 or 2 for every role.
- `claude`: a Claude agent, never a foreign channel.
- `foreign`: dispatch that task coordinator-direct as `agy:<decisions[].model>` under § Third branch (same diff-review gate). Only `docs` can get this answer, and only when every `--docs-task` of the call is audience `dev` with `allowed-sources` drawn from `diff`, `git-log` and `affected-files`: user and vault drafts and session memory carry private material and stay on Claude (`docsForeignBlock`; the number of `--docs-task` values must equal the number of `docs` roles in the call, else `docs-task-count-mismatch`; other reasons `docs-task-undeclared`, `docs-audience-not-dev`, `docs-sources-carry-session-memory`, `docs-sources-undeclared`, `docs-source-unknown`). Build that task's agy brief from exactly the declared sources. It also needs `docs-orchestrator.enabled: true` (without it the plan has no Docs role), an `agy:<model>` entry for another role in the agent-mapping (without one, owner.yaml `quota-routing.agy-model` supplies the model), and no entry for `docs`: an explicit mapping always wins. With several agy models the first entry counts. When it applies: the Claude rest is below 15 %, or agy is behind the clock, meaning it has used less of its weekly window than the time that has passed (`behind_pct` > 0, LSO#2020). On or ahead of the clock agy is spared and the answer is `unchanged`. Without a usable `reset_at` in the file, agy needs 40 points more rest than Claude instead. agy below 20 % never gets work.
- `hold`: withhold the task and all its dependents from scope, dispatch and the expected set. Record them with the `reason` in STATE.md `## Deviations` and the wave report. Recheck before § 3.1 of the next wave that dispatches agents. A route other than `hold` still requires a compatible scope and released prerequisites (§ 3.1). Keep deferred implementation out of Discovery and Quality. Include released tasks in § 3.2 collision checks and the § 3.3 `allowedPaths` union before dispatch (#2510). Carry over any tasks still held after the last wave.

Exit 0 covers every target. Each `foreign`, each `hold`, and each `claude` while the Claude rest is below 15 % writes one `orchestrator.quota_route.decided` record (role, target, reason, quota before).

For each eligible local task, resolve the plan’s `subagent_type`. On Claude Code keep `session-orchestrator:` in the plan as the routing key. For plugin roles only, verify the role and use the invoking installation's prefix at dispatch per `skills/_shared/platform-tools.md` § Agent Dispatch Pattern. Leave an unavailable role pending.

```
For each such agent in this wave:
  Agent({
    description: "<3-5 word summary>",
    prompt: "<COMPLETE task context including:
      - What to do (specific, measurable)
      - Which files to read/modify (exact paths)
      - Acceptance criteria (how to verify done)
      - Relevant patterns — injected automatically as the <APPLICABLE-RULES> block (see Pre-Dispatch: Glob-Scoped Rule Injection below)
      - Relevant past learnings — injected automatically as the <LEARNINGS-INDEX> block, computed PER AGENT from its file scope (see Pre-Dispatch: Learnings-Index Injection below)
      - Any repo-state fact carried from an earlier wave: in the ASSERTED/UNVERIFIED form, never as a bare value (see Pre-Dispatch: Fact-Staleness Annotation above)
      - VCS issue reference if applicable
      - What NOT to touch (other agents' files)
      - Git-write ban (PSA-007): "Do NOT run git add, git commit, git stash, git mv, git rm, git push or git reset. The coordinator commits." A wave prompt never carries a WORKTREE-MODE line, so the worktree exception of code-implementer never applies inside a wave.
      - Waiting rule (#1615): "Do not wait longer than 5 minutes for anything (pipeline, remote run, rerun). Report your intermediate state and end; the coordinator waits with Monitor and continues you with SendMessage." A subagent's prompt cache lives 5 minutes, so every longer wait rebuilds its whole context.
      >",
    subagent_type: "<from session plan>",   // resolved agent type
    model: "sonnet",   // ONLY when subagent_type is "Explore" (#1614): on a subscription the built-in Explore otherwise runs on the opus alias. Plugin agents pin model + effort in their own frontmatter — pass nothing for them.
    run_in_background: true   // RECOMMENDED — verify the started set via meta.json sidecars, never via the launch ack (§ Started-Set Verification)
  })
      - Turn budget and status reporting: "You have a maximum of [maxTurns] turns for this task. If you cannot complete within this budget, report STATUS: partial with what was accomplished and what remains. At the end of your work, report STATUS: done (all acceptance criteria met) or STATUS: partial (some criteria unmet — list which ones)."
      - Optional open-questions reporting (Close Handover-Alignment-Gate, PRD 2026-07-07): "If you encountered a genuinely unresolved, user-facing question you could not answer within your task scope, report it as an additional line: OPEN-QUESTIONS: <question> | context: <one-line why this is unresolved> | candidates: <opt A / opt B>. This line is optional — omit it entirely when you have no such question. Do not use it for questions you could resolve yourself by reading more code."
```

##### Third branch: foreign-model dispatch (`cursor:<model>` — #1150, `agy:<model>` — #2420, `codex:<model>` — #2485)

For `cursor:<model>`, `agy:<model>` or `codex:<model>` from the plan or `agent-mapping`, the coordinator calls `dispatchForeign` directly. Skip the Agent tool. Use the prefix as `channel` (default `cursor`). In the Node runner, set `PLUGIN_ROOT` to the absolute plugin directory `${CLAUDE_PLUGIN_ROOT}`.

```js
import { pathToFileURL } from 'node:url';
const { dispatchForeign } = await import(pathToFileURL(`${process.env.PLUGIN_ROOT}/scripts/lib/wave-executor/foreign-dispatch.mjs`).href);
const result = await dispatchForeign({ channel, model, prompt, repoRoot, role, runId, timeoutSec });
```

Follow these steps for all three channels.

1. **`never_foreign` gate first.** Pass the task's plan role to `dispatchForeign` and `dispatchRemote` as for quota routing. Even with `impl: cursor:composer-2.5`, an `Impl-Core` task passes `role: 'Impl-Core'`. Never substitute the mapping key. Both adapters enforce `NEVER_FOREIGN_ROLES` from `dispatch-common.mjs` (ADR-002) even when quota routing returns `unchanged` without a usable quota file.
   - On `{ok:false, reason:'never-foreign-role'}` the adapter started no worker. Do not retry via `cursor:`, `agy:`, `codex:` or `ssh:`. The coordinator can assign the same scope to a local Claude agent only if the active harness supports it and the [user's model, reasoning effort and service tier](../../_shared/platform-tools.md#model-preference-mapping) are preserved. Otherwise report the task as blocked. A quota `hold` always prevents dispatch.
2. **Detached worktree**, `<tmpdir>/so-foreign/<runId>` by default, `git worktree add --detach`. Never under `.claude/worktrees/` — eight readdir scanners in this repo read that path. The stream log stays beside it (`<runId>.log.jsonl`). After an `agy:` run the folder is moved to `<runId>.sealed`; use `result.worktreePath`.
3. **Verdict measured at the filesystem, never from the model's prose.** `ok` is true only on exit 0 + no timeout + a non-empty changed set (`git diff --name-only` ∪ `ls-files --others`, since a diff alone is blind to new files). **An empty diff is a failure regardless of what the report says.** `measurement-failed`: a git call failed, so the file lists are incomplete. On `agy:` three more failure classes apply, because agy exits 0 in all of them: `actions-denied` (the CLI refused a tool, which ends the run early; the partial diff stays), `result-not-success` (no `status: "SUCCESS"` result event) and `empty-response` (SUCCESS with an empty response, the shape of a cut-short run). The last two also apply on `codex:`, where the success signal is the `turn.completed` event. The `agy:` channel always runs with `--mode accept-edits --sandbox`: without `--mode`, agy was observed running a shell command that had no allow rule.
4. **MANDATORY Claude diff-review gate.** Read `result.diff` and judge it SEMANTICALLY before any merge-back — test-green is not the bar (foreign #1149 was test-green and wrong). The **coordinator** applies (`git apply`) and commits. New files are not in `result.diff` and may still change: copy them out first, then review and apply the copy; the foreign model never touches this repo's index or worktree (PSA-007). If review fails, discard the diff. **`result.hookTampering === true` invalidates the run regardless of `ok`**: the child repointed or rewrote the shared `.git` hooks path and that write is invisible in `result.diff`: discard, do not merge. `null` means the fingerprint could not be read (not measured), never "clean".
5. **`removeForeignWorktree({ repoRoot, worktreePath })` after the review** — never before, because a failed run must stay inspectable. It **refuses a `worktreePath` outside `<tmpdir>/so-foreign*`** (`{ok:false, reason:'unsafe-...'}`, no git call), so it cannot `--force`-remove a sibling session's worktree. Until then run no git inside that worktree, above all after `worktree-git-tampered`: the run may have planted git config there.

**Trust boundary.** agy and the measurement after it write only to the worktree, a run directory and agy state (#2549); reads stay open. A foreign run bypasses the ENTIRE hook chain — no `PreToolUse:Agent`, no scope enforcement, no `SubagentStop` telemetry. Everything inside the detached worktree is **untrusted** until a Claude coordinator has read the diff and applied it. The replacement ledger record is the `orchestrator.foreign_dispatch.completed` event the adapter emits (payload in `docs/events-schema.md`), on refusals too.

**No codebase index (#1683).** The argv carries `--disable-codebase-ref` (`FOREIGN_AGENT_BASE_ARGS`). Without it each run leaves a `worker-server` and a `typescript-language-server` behind with PPID 1, out of reach of the timeout kill. The foreign agent therefore has no semantic search and no LSP lints, only read and grep; the diff review above stays the quality gate. The hidden `--disable-indexing` flag is not needed (#1687): it only switches off the codebase sync inside that `worker-server`, which never starts here (measured 2026-10-20, cursor-agent 2026.10.01-e373342).

**The `agy:` channel (#2420).** agy runs only on macOS under `sandbox-exec` with the write profile of `agy-sandbox.mjs` (#2549); without it, or when its self-test fails, dispatch is refused before any worktree (`agy-sandbox-*`). Google's CLI, called as `agy -p <prompt> --model <id> --mode accept-edits --sandbox --disable-slash-commands --no-server --settings <allow rules> --output-format stream-json --print-timeout <s>s` (`<s>` = `timeoutSec − 30` above 60 s, half the budget at or below it; `agyPrintTimeoutSec()`), with no stdin and its own env allowlist (`AGY_ENV_ALLOWLIST`: no Cursor credential, no proxy, base-URL or endpoint variable). It **never** goes through the local model gateway: routing Antigravity accounts through a gateway breaks Google's terms and risks the account. Facts measured on agy 1.5.22 (2026-12-08), each one shaping the adapter:
- Print mode auto-denies every shell command without an allow rule, and the first denial ends the run with exit 0. `dispatchForeign` therefore passes a default allow list of programs that start no other program (`AGY_DEFAULT_ALLOW_COMMANDS`: `cd ls cat grep head tail wc pwd`; no `rg`, whose `--pre` runs a command the model can write first, no `find`). `*`, flags, quotes and parentheses are refused (`unsafe-allow-rule`), and `--dangerously-skip-permissions` is never passed. An interpreter in a caller's list (`bash`, `node`, `env`, `xargs`) is as wide as `*`; the validator does not catch it, so name one only on purpose.
- When dispatching a Quality task that writes tests, pass `role: 'test-writing'` to `dispatchForeign`. The wave label `Quality` also covers review and cannot identify the task. For `agy:`, the adapter refuses `test`, `test-writer`, `test-writing` and `Quality (test-writing)` with `agy-test-role-unsupported` before creating a worktree or starting a child. A detached worktree lacks installed dependencies. Keep shared dependencies, the host's Node directory and the common Git directory out of `--add-dir` (#2483).
- The model ID carries the tier (`gemini-4-neon-high`); `agy models` lists them for the logged-in account.
- The quota is per account and shared. Read `agy usage` before and after a wave. The completion event carries each run's token counters (`usage`). When the Navigator directory exists, each started run also appends one record to `agy-verbrauch.jsonl`, including failures and timeouts.

**The `codex:` channel (#2485).** OpenAI's Codex CLI, called as `codex exec --sandbox workspace-write -c sandbox_workspace_write.exclude_slash_tmp=true -c sandbox_workspace_write.exclude_tmpdir_env_var=true -c approval_policy="never" --ignore-user-config --ignore-rules --json --cd <worktree> --model <id> -` (`CODEX_AGENT_BASE_ARGS`). The prompt goes over stdin. Flags measured on codex-cli 0.177.3 (2026-12-19, help text only); config keys and event names are from Codex's published docs.
- **Account:** the child gets `CODEX_HOME` from the coordinator's environment, else Codex uses its own default. The plugin never picks, counts or switches accounts and reads no Codex quota. `CODEX_ENV_ALLOWLIST` carries no API key, proxy or endpoint variable.
- **Reads are not restricted by the argv:** it limits writes only. The dispatch sets `HOME` to an empty directory beside the worktree (removed after the run) and passes `CODEX_HOME` explicitly, `<host HOME>/.codex` when unset, so `~`-relative reads miss the host home. Absolute paths still reach it: treat the login file under `CODEX_HOME` and everything readable on the host as reachable for the commands the model runs. The kept log is written with mode 0600. Their output goes to the provider and can end up in the kept log (`<runId>.log.jsonl`). Whether the sandbox blocks reads or network access is not measured.
- **User config and rules are skipped:** per the help, `--ignore-user-config` skips `$CODEX_HOME/config.toml` and nothing else, and `--ignore-rules` skips user and project execpolicy `.rules` files. So that file cannot widen the sandbox or start an MCP server, and no such rule can run a command outside the sandbox. A custom model provider from that file does not apply either. Reasoning effort is set in argv instead, `-c model_reasoning_effort="medium"` (the fleet floor for Codex), and network access for commands is pinned off with `-c sandbox_workspace_write.network_access=false`; whether codex-cli honours both overrides is not measured.
- **Writes:** the argv asks for the worktree only, without `/tmp` and `$TMPDIR`. A tool that needs a temp directory may fail. The worktree has no `node_modules`, so do not count on the run to execute tests.
- **Model ID:** anything outside `[A-Za-z0-9._-]` or with a leading `-`, `.` or `_` is refused before the worktree exists (`unsafe-model-id`).
- **Guard hooks:** treat the run as unguarded. Codex may or may not load this plugin's own hooks in the child, and an untrusted hook does not run. The sandbox, the hooks fingerprint and the diff review are the protection.
- **Refused commands:** the adapter does not read `item.status`, so a run in which Codex refused commands can still be `ok`.
- **Session file:** Codex stores the session under `CODEX_HOME`. `--ephemeral` is left out on purpose, because the host's usage tools read there.
- **Binary:** the `codex` found on `PATH` can be a wrapper around the real CLI.
- **NOT measured (no model run was made):** whether project or system configuration, `AGENTS.md` and MCP servers from the worktree take effect, that the sandbox confines writes as asked, that the `-c` overrides take effect, that the worktree stays writable although it lies under the excluded `$TMPDIR`, that Codex accepts a linked worktree as a Git repository (`--skip-git-repo-check` is not passed; a refusal shows as `exit-nonzero`), that a login works without `config.toml`, the event stream of 0.177.3, whether plugin hooks load, and whether commands Codex starts in their own process group survive the timeout kill. Check these on the first real run.

**Composition.** A foreign run is a background Bash task, so it composes with background `Agent()` dispatch in the same wave. It is **NOT** part of § Started-Set Verification: no `meta.json` sidecar exists for it and no task-notification arrives. Its lifecycle is the adapter's return value — do not count it as planned/started/completed, and do not read its absence from the started set as a drop.

**Model selection** is not decided here: the operator's model-routing SSOT (ADR-002) owns it. Working defaults: `composer-2.5` for foreign impl; `cursor-grok-4.6-high` for review / test-writing / judgment roles, at `timeoutSec ≥ 900`. Dogfood evidence (2026-08-25): `composer-2.5` on issue #1105 — 165 s, 2 files, +93 lines, mandatory review passed, merged only after independent test verification.

**Timeout.** `maxTurns` does not exist on this channel — see the § Platform-Specific Dispatch timeout note. The wall-clock SIGTERM (`DEFAULT_TIMEOUT_SEC = 900`, defined in `scripts/lib/wave-executor/dispatch-common.mjs`, a floor) is the only circuit breaker.

##### Fourth branch: remote-host dispatch (`ssh:<alias>` — #1160)

For an `offload` decision ([§ 0.5](wave-loop-preflight.md)) or `agent-mapping` value `ssh:<alias>`, the coordinator calls `dispatchRemote` locally and passes the declared host alias. Skip the Agent tool. Set `PLUGIN_ROOT` as above.

```js
import { pathToFileURL } from 'node:url';
const { dispatchRemote } = await import(pathToFileURL(`${process.env.PLUGIN_ROOT}/scripts/lib/wave-executor/remote-dispatch.mjs`).href);
// task fields, per the adapter's own JSDoc:
//   host (offload alias, `-H`), repo, prompt (STDIN, never argv), role,
//   runId (becomes `--job`), timeoutSec?, model?, patchPath?
const result = await dispatchRemote(
  { host, repo, prompt, role, runId, timeoutSec, model, patchPath },
  { repoRoot },
);
```

The contract mirrors the `cursor:` branch and differs in exactly one place — the artefact is a PATCH, not a worktree:

1. **`never_foreign` gate first.** Use the same plan `role` and refusal steps as in § Third branch. `dispatchRemote` checks `NEVER_FOREIGN_ROLES` before any spawn.
2. **The prompt goes on STDIN**, never into argv.
3. **Verdict = exit 0 AND a non-empty patch.** The adapter's own words: *"`ok` is false unless the child exited 0 AND left a non-empty patch."* A green-sounding remote report with an empty patch is a failure.
4. **The coordinator reads and reviews the patch, then applies it with `git apply`.** The remote never touches this repo — same PSA-007 boundary as the foreign branch, and the same semantic-review bar (test-green is not the bar).
5. **Telemetry:** `orchestrator.remote_dispatch.completed`, emitted on refusals too.
6. **Not part of § Started-Set Verification** — no `meta.json` sidecar, no task notification, exactly as for the `cursor:` branch. Its lifecycle is the adapter's return value.

#### Pre-Dispatch Grounding Injection (#85)

Before dispatching each agent, prepend a line-numbered GROUNDING block to its prompt for any file in the agent's scope that has recent edit-format-friction history. This helps the agent reference edits by line number instead of re-matching exact character spans, reducing Edit-tool retry loops.

**Gate:** `$CONFIG."grounding-injection-max-files" > 0` AND `$CONFIG.persistence == true`. When either condition is false, skip the entire step.

**Per-agent scope** (not per-wave): each agent's file scope comes from its specification in the session plan — the same source used for computing the wave's `allowedPaths` union (see `## Scope Manifest` § 3). An agent with narrow scope gets grounding only for files it will touch.

**Invocation:** for each agent about to be dispatched, call:

    AGENT_FILES="$(printf '%s\n' "${agent_file_scope[@]}")" \
    SESSIONS_JSONL=".orchestrator/metrics/sessions.jsonl" \
    EVENTS_JSONL=".orchestrator/metrics/events.jsonl" \
    MAX_FILES="$(echo "$CONFIG" | jq -r '."grounding-injection-max-files"' | tr -d '\r')" \
    SESSION_ID="<session_id>" WAVE="$wave_num" AGENT_TYPE="<subagent_type>" \
    PERSISTENCE="$(echo "$CONFIG" | jq -r '.persistence' | tr -d '\r')" \
    bash "${CLAUDE_PLUGIN_ROOT}/scripts/compute-grounding-injection.sh"

Capture stdout as `$GROUNDING_BLOCK`. If empty, dispatch the agent unchanged (legacy behavior).

**Prompt assembly:** when `$GROUNDING_BLOCK` is non-empty, prepend to the agent prompt:

    <GROUNDING_BLOCK>

    Use line numbers above to describe edits precisely instead of re-matching character spans. If a line has changed since this snapshot, re-read the file before editing.

    ---

    <original prompt>

The helper emits one `orchestrator.grounding.injected` event per injected file to `.orchestrator/metrics/events.jsonl` (routed through `scripts/emit-event.mjs` → the canonical `emitEvent()` path). The helper never returns non-zero; any failure (missing jq, missing events.jsonl, unreadable file) results in silent no-op so wave dispatch is never blocked.

**Fallback for agents without explicit file scope:** if the session plan's agent specification does not list a "Files:" scope for an agent, fall back to the wave-level `allowedPaths` (from `wave-scope.json`). If that is also empty, skip injection for that agent.

**Relationship to `### 3c. File-level grounding`:** this pre-dispatch feature is DIFFERENT from the post-wave file-level grounding check. Pre-dispatch grounding injects file content into agent prompts (prevents friction). Post-wave grounding verifies agents stayed within their planned scope (detects scope creep). The two features share no code and run at different times.

#### Pre-Dispatch Untracked-Overlap Check (#180)

Claude Code's Agent tool with `isolation: "worktree"` syncs the agent's worktree back into the coordinator's working tree on completion. If the coordinator holds untracked files inside the agent's scope, the sync silently overwrites them — observed as data loss in the 2026-04-19 deep-drift-check session (4 files, ~700 LoC wiped). See issue #180.

**Apply this check only when dispatching with `isolation: "worktree"`.** For `isolation: "none"` or coordinator-direct execution, skip — there is no merge-back to worry about.

For each worktree-isolated agent about to be dispatched:

```js
import { checkUntrackedOverlap } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/pre-dispatch-check.mjs';

const result = checkUntrackedOverlap({
  scope: agentFileScope,        // same array used for `allowedPaths`
  cwd: process.cwd(),
  mode: 'warn',                 // 'warn' (default) | 'block' | 'off'
});

if (result.decision === 'block') {
  // Refuse dispatch. Report result.message to the user.
  // Ask: commit the files, stash them, or rerun with mode=warn to acknowledge.
} else if (result.decision === 'warn') {
  // Print result.message to the wave progress update.
  // Dispatch proceeds, but the coordinator has an audit trail if data loss occurs.
}
```

The helper is stdlib-only and cross-platform. `mode=block` is recommended when the coordinator holds uncommitted work of non-trivial size in the agent's scope — it trades a friction prompt for the guarantee that the merge-back cannot silently overwrite. `mode=warn` keeps the historical behavior and simply records the risk. `mode=off` short-circuits entirely.

This is a downstream backstop: the underlying worktree merge-back strategy lives in the Claude Code harness and is outside this plugin's control. The correct fix (preserve untracked coordinator files during merge-back) must come upstream. Until then, this check is the only defense.

#### Worktree Base Check (#1485)

The harness, not this plugin, picks the commit an `isolation: "worktree"` agent branches from. Per the Claude Code docs (code.claude.com/docs/en/worktrees § "Choose the base branch", read 2026-10-02), subagent worktrees follow `worktree.baseRef`: `"fresh"` (the default) branches from `origin/HEAD`, `"head"` from the current local HEAD. On a feature branch with commits the default branch on origin lacks, `"fresh"` hands the agent OLD code — #1485 measured worktrees on `main`, six commits behind the branch HEAD.

- **Root cause, removed here:** this repo's `.claude/settings.json` sets `"worktree": {"baseRef": "head"}`. Uncommitted coordinator work still reaches no worktree under either base — a wave that builds on uncommitted predecessor results runs in-place.
- **Mechanical guard:** `hooks/pre-task-scope-disjoint.mjs` checks every `isolation: "worktree"` dispatch before it runs. It reads `worktree.baseRef` in the documented precedence order — `.claude/settings.local.json`, then `.claude/settings.json`, then user settings; the first file that sets it decides — at the settings root (`$CLAUDE_PROJECT_DIR`, else the git toplevel), not at a `cwd` the session has `cd`-ed into. When that selects `"fresh"`, it runs `git merge-base --is-ancestor HEAD origin/HEAD` in `cwd`'s repo; exit 1 (the worktree would miss commits) DENIES the dispatch, naming the deciding settings file and the remedies: re-dispatch in-place (omit `isolation`), set `baseRef: "head"`, or get HEAD into origin's default branch. A denied dispatch is not written to the scope ledger, so the in-place re-dispatch does not collide with it. Anything it cannot measure (no cached `origin/HEAD`, a shallow clone, a git error, or a would-be deny while `FETCH_HEAD` is older than 24 h or absent — the harness then fetches the default branch before branching, so the cached ref is not the real base: `skipped: 'stale-remote-ref'`) is allowed. Every worktree dispatch leaves one `orchestrator.wave_dispatch.worktree_base_checked` record carrying `decision` and `base_ref_source` (`docs/events-schema.md`).
- **Blind spots:** managed settings and the `--settings` flag outrank the files above and are not read — a `"head"` set only there makes the hook see `"fresh"` and can DENY wrongly (that deny names "the default" as its source, `base_ref_source: "default"`); re-dispatch in-place or mirror the value into `.claude/settings.local.json`. Two rarer divergences remain: a repo without an `origin/HEAD` symref (the harness falls back to `origin/main|master`, the hook skips), and a stale fetch whose harness refetch then fails offline.

#### Pre-Dispatch Coordinator Snapshot (#196)

Before dispatching agents for this wave, checkpoint any uncommitted coordinator work as a git stash snapshot. This is a backup — it does NOT touch the working tree and does NOT block dispatch on failure.

**Gate:** `$CONFIG.persistence == true`. When `persistence: false`, skip this step entirely.

```js
import { saveSnapshot } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/coordinator-snapshot.mjs';

const snap = await saveSnapshot({
  sessionId: '<session_id>',
  waveN: <wave_num>,
  label: 'pre-dispatch',
});

if (!snap.ok) {
  // Non-fatal — log the error in the wave progress update but do not block.
  console.warn(`coordinator-snapshot: snapshot failed (non-fatal): ${snap.error}`);
}
// snap.skipped === true when the working tree is clean; also fine, dispatch continues.
```

The snapshot is stored under `refs/so-snapshots/<sessionId>/wave-<N>-pre-dispatch`. It survives Claude process termination (unlike memory-only state) and is cleaned up by session-end on clean close (see session-end/SKILL.md). Orphaned snapshots from crashed sessions are reclaimed by `gcSnapshots({olderThanDays: 14})`.

See issue #196 for the full rationale. This is complementary to the untracked-overlap check above (#180 is scope-level detection; this is working-tree-level backup).

#### Pre-Dispatch: Frontmatter-Guard Injection (#328)

Before constructing each agent's prompt, decide if the schema snippet must be injected:

1. Compute task vault-scope: `import { detectVaultTaskScope } from 'scripts/lib/frontmatter-guard.mjs'`. Pass the agent's task description + file scope (paths the agent is allowed to write).
2. **If vault-scoped (returns `true`):**
   a. Call `readVaultSchema()` from the same module.
   b. If the schema read returned non-null, call `generateFrontmatterSnippet(schema)` to get a Markdown block.
   c. Prepend the block to the agent's prompt under a clear separator:

      ```
      <FRONTMATTER-GUARD>
      <generated snippet>
      </FRONTMATTER-GUARD>

      <original prompt>
      ```
   d. If `readVaultSchema()` returned `null` (schema source absent), emit stderr WARN `Frontmatter-guard: schema source missing at <path> — agent prompts will not include schema enums`. Continue dispatch without injection (do NOT block).
3. **If not vault-scoped:** dispatch as today, no injection.

Performance note: `readVaultSchema()` caches by file mtime, so repeated calls within a wave are free. The schema read happens at most once per wave-executor run.

Behaviour change: agents writing vault notes now receive the canonical schema enums + per-type examples directly in their prompt context. This eliminates the agent-guessing failure class documented in #328.

#### Pre-Dispatch: Glob-Scoped Rule Injection (#336/#694)

After `wave-scope.json` is written for this wave and before assembling the `Agent()` prompt, inject the wave's applicable rule set into each dispatched agent's prompt. This wires the `loadApplicableRules()` loader (`scripts/lib/rule-loader.mjs`) — dormant since #336 — into the live per-wave prompt assembly via the thin CLI `scripts/print-applicable-rules.mjs`.

> **⚠ Measure before you inject — on Claude Code this step is usually a NET LOSS (#931b).** `docs/instruction-delivery.md` measured the delivery path on 2026-07-30: every `.claude/rules/*.md` already reaches a dispatched agent through Claude Code's **native project-instruction loading**, so a `$RULES_BLOCK` prepended on top arrives a *second* time. Measured on a real wave: the scoped block was 122,875 B against a 169,961 B corpus — glob scoping saved **4.0%**, of which 85.5% came from the tier axis alone, while injecting alongside undiminished native delivery cost **+72%** (292,836 B). The coordinator SHOULD therefore check the block's size before prepending it, and MAY skip the injection with a logged Deviation when the harness already delivers the corpus natively — that is not a shortcut, it is the measured decision. Inject unconditionally only on a harness that does NOT auto-load `.claude/rules/` (Codex CLI, Pi, Cursor), where this block is the sole delivery path and the saving is real. See `docs/instruction-delivery.md` §1.2 and §5.

**Gate:** runs when `.claude/rules/` exists. An absent rules directory produces empty stdout and exit 0. On a nonzero exit, keep the loader's stderr visible, report the WARN as a wave deviation, and proceed with an empty rule block.

**Per-wave scoping (not per-agent):** the rule set is computed ONCE per wave from the wave's `allowedPaths` union (the same `wave-scope.json` source used elsewhere), not per agent. The CLI resolves `scopePaths` from `allowedPaths`, `mode` from the `session-type:` frontmatter in the active harness's `STATE.md`, and `hostClass` from `.orchestrator/host.json` — all overridable, all degrading to "no gating" when unreadable. Default state and scope paths resolve independently: state-directory override first, then active-harness and legacy fallback.

**Invocation:** once per wave, run from the repo root and capture stdout as `$RULES_BLOCK`:

    RULES_BLOCK="$(node "${CLAUDE_PLUGIN_ROOT}/scripts/print-applicable-rules.mjs" --context wave)" || {
        printf 'WARN: wave rule loading failed (exit %s). Continuing without the rule block.\n' "$?" >&2
        RULES_BLOCK=''
    }

`--context wave` (issue #692) excludes `tier: coordinator-only` rules (owner-persona, lsp, mvp-scope, loop-and-monitor) from the wave-agent prompt — those are operator/coordinator-context rules a wave implementation agent does not need. `tier: always` and `tier: wave-only` rules are unaffected; omitting the flag (or passing `--context coordinator`) disables wave-tier exclusion. Use `--wave-scope <path>` only if `wave-scope.json` is not at the default `.claude/wave-scope.json`. The CLI returns:
- a Markdown block (header `## Applicable Rules (scoped to this wave)`, a preamble naming the block's fence token, then each matching rule's raw content wrapped in `<rule-<token> index="i/N" src="<repo-relative path>">` … `</rule-<token>>`) when one or more rules apply, OR
- empty output (exit 0) when no rules match — in which case prepend nothing.

**Prompt assembly:** when `$RULES_BLOCK` is non-empty, prepend it to EACH agent's prompt in this wave under a clear separator:

    <APPLICABLE-RULES>
    $RULES_BLOCK
    </APPLICABLE-RULES>

    <original prompt>

When `$RULES_BLOCK` is empty (no `.claude/rules/`, no matching rules, or any CLI failure), dispatch the agent unchanged. Because the block is computed once per wave, the same `$RULES_BLOCK` is reused for every agent dispatched in this wave — narrow waves (e.g. only `scripts/**` or only `tests/**` files) receive a smaller rule set, which is the #336 token-reduction payoff.

This replaces the older prose slot "Relevant patterns from `<state-dir>/rules/`" in the `Agent()` template above: the `<APPLICABLE-RULES>` block IS that injection, now mechanically scoped to the wave instead of left to the coordinator's judgement.

#### Pre-Dispatch: Learnings-Index Injection (#1014)

> **Read this first — it is computed PER AGENT, unlike the block directly above.** The rule injection you just read states "Per-wave scoping (not per-agent): the rule set is computed ONCE per wave". This step is the opposite: **run the CLI once for EACH agent**, because per-agent differentiation IS the acceptance criterion — an agent scoped to `scripts/lib/learnings/**` must receive different entries than its sibling scoped to `skills/**`. Model it on **Pre-Dispatch Grounding Injection (#85)** above, not on its immediate neighbour. Computing it once and reusing it across the wave silently reduces this feature to a worse version of the coordinator banner that already exists.

89 learnings have accumulated across 233 sessions, and a dispatched wave agent receives **zero** of them: the only read paths are a coordinator banner, an autopilot call, and a nudge banner — none reaches an agent prompt. This step closes that loop by prepending a compact, relevance-ranked INDEX of learnings to each agent's prompt.

**Why this does not repeat the #931b mistake.** `docs/instruction-delivery.md` measured that adding a SECOND delivery path alongside Claude Code's native project-instruction loading costs **+72%** (292,836 B vs 169,961 B) — which is why the rule block above carries a "measure before you inject" warning. That warning does **not** transfer here, and not as a matter of argument: learnings have no native delivery path to duplicate. `learnings.jsonl` lives under `.orchestrator/metrics/`, is not a project-instruction file, is not `@`-imported from CLAUDE.md, and reaches nothing agent-facing today. This is the FIRST path, and it rides the dispatch-prompt channel this repo already owns and writes itself — no new mechanism is introduced. It is also bounded by a code constant (`LEARNINGS_INDEX_MAX_CHARS = 2000`, ~1.1% of the measured 178,095 B per-agent prompt baseline) with no `0 = unlimited` sentinel, so it cannot grow into the corpus it indexes.

**An INDEX, not a corpus.** One line per learning plus a retrieval pointer; an agent that needs a full entry greps it by subject. Measured: 12 entries in this form = 1,469 B.

**Gate:** runs when `.orchestrator/metrics/learnings.jsonl` exists. When it does not — or when nothing clears the confidence floor, or the corpus is unreadable — the CLI prints nothing and exits 0. Same best-effort convention as every injector above (Grounding `:307`, Frontmatter-Guard `:386`, Path-Cousin-Guard `:208`): silent no-op on any failure, **never blocks dispatch**. Any non-zero exit means "inject nothing, continue".

**Zero new coordinator obligations.** The per-agent file scope this needs is the SAME `$AGENT_FILESCOPE_JSON` — `<state-dir>/filescopes/wave-<N>/<agent-id>.json` — that `wave-loop-scope-manifest.md` § Scope Manifest 3.1 already requires you to write for every agent, and that the Scope-Union Assertion (#796) then consumes. Reuse that file — do not write a second one, and never a temp copy.

**Invocation:** once per agent, immediately after that agent's `$AGENT_FILESCOPE_JSON` is written, capture stdout as `$LEARNINGS_INDEX`:

    LEARNINGS_INDEX="$(node "${CLAUDE_PLUGIN_ROOT}/scripts/print-learnings-index.mjs" \
      --file-scope "$AGENT_FILESCOPE_JSON" \
      --task-text "<the agent's task title / one-line description>" 2>/dev/null)"

`--task-text` is optional and feeds the token axis of the affinity primitive; omitting it yields path-only ranking. **Resolution ladder** (mirrors Grounding Injection `:309`): the agent's own `--file-scope` → the wave-level `allowedPaths` from `.claude/wave-scope.json` (automatic fallback when the agent has no declared "Files:" scope) → empty scope, in which case only the general tier is selected. Caps are `--max-scoped` (default 8) and `--max-global` (default 4) — **split, never shared**, so the general tier can never crowd out the per-agent signal.

**Prompt assembly:** when `$LEARNINGS_INDEX` is non-empty, prepend it to THAT agent's prompt:

    <LEARNINGS-INDEX>
    $LEARNINGS_INDEX
    </LEARNINGS-INDEX>

    <original prompt>

When it is empty (no corpus, no qualifying entries, or any CLI failure), dispatch that agent unchanged — the prompt is then byte-identical to the legacy one.

**Instrumentation.** The CLI calls `emitEvent()` directly. The local `orchestrator.learnings.index.injected` event in `.orchestrator/metrics/events.jsonl` includes one `learning_ids` entry per selected line, in order, with `null` for missing or invalid IDs. The webhook receives only the previous summary fields (`count`, `scope_matched`, `global_count`, `candidates`, `truncated`, `bytes` and `scope_source`) and standard event metadata. This records the selection before dispatch. It cannot confirm that an agent read it. Use `--no-event` to skip this step. A failed emit never blocks dispatch.

#### Pre-Dispatch: File-Scope Injection (#1020)

> **Read this first — this block is PER AGENT, unlike `#### Pre-Dispatch: Glob-Scoped Rule Injection (#336/#694)` above, which states "Per-wave scoping (not per-agent): the rule set is computed ONCE per wave".** Model it on **Pre-Dispatch Grounding Injection (#85)** — same cadence, same per-agent source. This injector legitimately has BOTH cadences (per-agent for the brief, per-wave for the `wave-loop-scope-manifest.md` § Scope Manifest union), which is exactly what makes the collapse tempting: reuse ONE agent's block for the whole batch and every agent reads the territory of every OTHER agent as its own. Deconfliction would then be **lifted rather than enforced**, and the double assignment `wave-loop-scope-manifest.md` § Scope Manifest 3.2 exists to catch becomes invisible in the one channel where an agent could still notice it.

**Invocation:** for each agent, read `<state-dir>/filescopes/wave-<N>/<agent-id>.json` (= `$AGENT_FILESCOPE_JSON`) — the SAME file written in `wave-loop-scope-manifest.md` § Scope Manifest 3.1, not a re-derivation from the session plan and not a temp copy — and prepend its entries to that agent's prompt, one path per line:

    FILE-SCOPE — exactly these:
    ```
    <one path or glob per line, verbatim from that agent's scope file>
    ```

Marker line plus fenced block, in that order: `hooks/pre-task-scope-disjoint.mjs` extracts the scope from the prompt by finding the marker and taking the FIRST fenced block after it, so this shape is what makes an agent's declared territory machine-readable at dispatch time. An unparseable or absent block resolves to ALLOW there, so a malformed injection degrades to today's behaviour rather than blocking dispatch. When the scope file is missing or empty (Discovery waves), inject nothing and dispatch unchanged.

> **Registration note.** That hook was armed in `hooks/hooks.json` on 2026-08-14, after a green Full Gate. Its `PreToolUse` matcher is **`Agent`** — measured over 12 archived transcripts of this repo, `Agent` accounts for 147 of 147 dispatch `tool_use` blocks. A `Task` matcher would hit the unrelated todo family (`TaskCreate`/`TaskUpdate`/`TaskGet`/…) and never once fire on a dispatch: armed and inert, the failure mode that reads as done. It is deliberately absent from `hooks-codex.json` / `hooks-cursor.json` / `hooks-pi.json` — those platforms have no `Agent` dispatch tool, so the asymmetry is registered in `DOCUMENTED_ASYMMETRIES` rather than papered over with a matcher that can never fire.

**Scope-echo line (#1092).** Immediately AFTER the fenced `FILE-SCOPE` block, append one more line — the receive-side counterpart of the hook's send-side `scope_checked` record. Get it from the CLI, never hand-typed:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/scope-echo.mjs" --scope-file "$AGENT_FILESCOPE_JSON" --instruction
```

It prints exactly one line (`renderScopeEchoInstruction` in `scripts/lib/scope-echo.mjs`), naming the `scopeDigest` of that agent's own scope file: `End your final report with the line: SCOPE-DIGEST: <8-hex>`. Append it verbatim.

**The echo line and the fenced block MUST come from the SAME `$AGENT_FILESCOPE_JSON`.** Since #1092 the dispatch hook digests the paths it extracted from the prompt and compares them against the digest that line names, recording `digest_consistent: false` when they disagree — so pasting agent A's block beside agent B's echo line is now caught at dispatch time, in the ledger, with no filesystem read. Nothing blocks on it (the hook stays ALLOW), but it is a wave deviation, and it is exactly the collapse the box at the top of this section warns about: one agent's block reused for the batch. It prints NOTHING when the scope file is empty, missing or unreadable — Discovery waves therefore inject nothing here, exactly as they inject no `FILE-SCOPE` block. The post-wave comparison is `wave-loop-review.md` step 3d-bis; what the echo does and does not prove is stated there.

#### Structured Reasoning (STATE:/PLAN:) — opt-in via `reasoning-output: true` (#79)

When `$CONFIG.reasoning-output` is `true`, append the following block to every agent prompt. The pattern is adapted from the BitGN PAC Agent's Soft-SGR: short structured transparency lines before tool invocations, without forcing structured output. Leave the block OUT when the flag is `false` (default) — this preserves exact legacy prompt behavior.

```
## Reasoning format

Before every meaningful tool call, emit two single-line markers so the coordinator can trace your thinking:

  STATE: <one-line summary of what you currently know about the task — files read, constraints, blockers>
  PLAN:  <one-line summary of what you are about to do and why>

Rules:
- Keep each line under ~160 characters. Do not nest markdown or code blocks inside these lines.
- Emit them together, STATE first then PLAN, immediately before the tool call they describe.
- Skip them for trivial read-back tool calls (e.g., re-reading a file you just wrote). Do not spam them.
- These markers DO NOT replace your normal text output — they supplement it. Continue writing normal progress updates.
```

**Resolution chain** (if the plan does not specify `subagent_type` for an agent):

1. **Discovery waves** → `"Explore"` (always, read-only; dispatched with `model: "sonnet"`, see the template above)
2. **Quality review** → `${pluginManifest.name}:session-reviewer` on Claude Code (always verify the plugin role)
3. **Impl-Core / Impl-Polish / Quality (test-writing)** → check in order:
   a. Project agent matching the task domain (e.g., `"database-architect"` for DB tasks)
   b. Plugin agent (e.g., `"session-orchestrator:code-implementer"`)
   c. `"general-purpose"` (final fallback)

   > **Docs-role dispatch (A3):** `docs-writer` is the canonical first-class agent for Docs-role tasks (audience-split documentation generation per `skills/docs-orchestrator/SKILL.md`). It flows through step 3a naturally: when the session plan specifies `subagent_type: "docs-writer"` (project-level) or `subagent_type: "session-orchestrator:docs-writer"` (plugin-level), the resolution chain matches at step 3a without a separate branch. Cross-reference: `agents/docs-writer.md` (agent definition), `skills/docs-orchestrator/SKILL.md` (execution protocol and hook points). No new resolution branch is required — 3a handles it.

4. **Finalization** → direct execution (no subagent needed)

> **How to detect project agents:** Check the session plan's Agent Registry. Names without a colon select project agents. `session-orchestrator:` selects plugin agents. `cursor:composer-2.5`, `agy:gemini-4-neon-high` and `codex:gpt-6.3-astra` use `cursor:`, `agy:` and `codex:` respectively, the foreign channels in § Third branch. `ssh:<alias>` selects the remote host in § Fourth branch. Only project and plugin agents use the Agent tool. `scripts/lib/config.mjs` rejects unknown prefixes.

**`run_in_background: true` is the platform default since Claude Code 2.1.232 — see [§ 1. Dispatch Agents](wave-loop-preflight.md) for the concurrency limit.** Measured 2026-08-22 (v2.1.239): under blocking dispatch the coordinator was 143 s incapable of acting between an agent's mid-run escalation and its own next turn — escalation latency equals the batch's remaining runtime. Background dispatch returns turns to the coordinator between agent completions; a running agent received a queued message mid-run and answered ~9 min before its final report. Still dispatch in small batches of 3–4 Agent() calls per message (never a large single-message fan-out — see § Dispatch Agents; large fan-outs drop calls silently, conf 1.0), then run **Started-Set Verification** — an agent counts as started on its `meta.json` sidecar and as completed on its task-notification, never on the launch ack.

#### Platform-Specific Dispatch

**Claude Code:** Use the `Agent` tool as shown above. Agent types follow the resolution chain above.

**Codex CLI:** Codex uses typed agent roles defined in `.codex-plugin/agents/`. Map wave roles to Codex agents:
- **Discovery** waves → `explorer` agent (read-only)
- **Impl-Core / Impl-Polish** waves → `wave-worker` agent (workspace-write), or project-specific agents if defined in the platform's agents directory (`.claude/agents/`, `.codex/agents/`, or `.cursor/agents/`)
- **Quality** review → `session-reviewer` agent (read-only)
- **Finalization** → direct execution (no subagent needed)

Dispatch via Codex's multi-agent system — describe the task and specify the agent role. The prompts remain identical across platforms.

**Cursor IDE:** No Agent() tool available. Execute wave tasks sequentially within the current Composer session:
1. For each task in the wave, implement it fully (you are both coordinator AND implementer)
2. After completing each task, report status inline
3. Run incremental quality checks after all tasks in the wave complete
4. Proceed to the next wave

The `agents-per-wave` config is ignored on Cursor — all work is sequential. Session-reviewer dispatch is deferred to session-end (Phase 1.8).

> **Timeout note:** Agent timeout is controlled by `maxTurns` from `circuit-breaker.md`, not by a time-based timeout. Claude Code's built-in turn limit provides the safety net. There is no need to set explicit time-based timeouts on agent dispatch.
>
> **Foreign-dispatch exception (#1150, #2420, #2485):** this is FALSE for a `cursor:<model>`, `agy:<model>` or `codex:<model>` dispatch. None of the three CLIs has a `maxTurns`; `cursor-agent` and `codex exec` have no turn or time limit flag (agy's own `--print-timeout` is set 30 s below the wall clock, so agy ends the turn itself and the hard kill stays the backstop), so a wall-clock SIGTERM is the **only** circuit breaker there — `timeoutSec` (default `DEFAULT_TIMEOUT_SEC = 900`, defined in `scripts/lib/wave-executor/dispatch-common.mjs`, a measured floor, not a suggestion: `cursor-grok-4.6-high` ran 2 of 3 hard-test tasks past a 540 s cap). Lowering it manufactures timeouts that read as model failure. See § Third branch: foreign-model dispatch.
