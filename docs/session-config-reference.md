# Session Config Reference

> Canonical field reference for Session Config. All skills reference this file instead of maintaining inline copies.
> Users: see `docs/USER-GUIDE.md` Section 4 for examples and usage guidance.

## Config File Location

- **Every platform**: Add `## Session Config` to your project's `AGENTS.md`
- **Existing repositories**: A `CLAUDE.md` on its own still works. If both files exist, Claude Code and Cursor read `CLAUDE.md`, Codex and Pi read `AGENTS.md`

The format and all fields are identical on every platform. The section header must be exactly `## Session Config`.

## Schema Validation (#182)

The 7 mandatory fields enforced by `scripts/lib/config-schema.mjs` are:

| Field | Rule |
|-------|------|
| `test-command` | non-empty string |
| `typecheck-command` | non-empty string |
| `lint-command` | non-empty string |
| `agents-per-wave` | integer ≥ 2 (or object with `default` ≥ 2) |
| `waves` | integer ≥ 3 |
| `persistence` | boolean |
| `enforcement` | one of `strict` / `warn` / `off` |

Validation runs automatically via `scripts/parse-config.mjs` → `scripts/validate-config.mjs`. Behavior is driven by the `enforcement` field itself:

- `enforcement: off` → skip validation entirely
- `enforcement: warn` → print errors to stderr, still emit config (exit 0)
- `enforcement: strict` → print errors to stderr, suppress output, exit 1

Bypass via `SO_SKIP_CONFIG_VALIDATION=1`. Missing fields can be patched into an existing config file via `/bootstrap --retroactive`.

**Unknown keys (#1562).** `parse-config.mjs` compares every top-level key of the local `## Session Config` block with the keys of the plugin's own `docs/session-config-template.md` (the starter block plus the opt-in baseline, read by `knownTemplateKeys()` in `scripts/lib/config/template-keys.mjs`) and with every top-level key `parseSessionConfig()` emits, so `skill-evolution` and `dispatcher-autonomy` (parsed from the whole file) count as known inside the block too. It reads the block the way the runtime parser does (`collectTopLevelKeyLines()` in `scripts/lib/config/section-extractor.mjs`): keys inside an HTML comment are ignored, nested-block headers count as top-level keys, indented children do not. Each unknown key produces one stderr line, `⚠ <file>:<line>: unknown Session Config key '<key>' — …`, under `enforcement: warn` and `strict`; it never refuses the run, because a key from a newer plugin version is not a defect of the repo. `enforcement: off` silences it. If the template cannot be read, one line says the check did not run, so "not measured" never reads as "no unknown keys". stdout JSON is unchanged.

## Parser Gotcha: No-Inline-Comment Block Headers

**General contract, applies to every nested (block-shaped) Session Config key, not just the handful annotated below.** A top-level block key like `eval:`, `custom-phases:`, `moc-staleness:`, `context-coverage:`, or `worktree-orphans:` is opened by the shared bold-tolerant matcher `matchBlockHeader(line, key)` (`scripts/lib/config/block-header.mjs`) rather than by a per-key regex. As measured on 2026-11-08, `grep -rln matchBlockHeader scripts/lib/config/ | wc -l` → `45` files contain the matcher name (including `block-header.mjs` itself); rerun that command for the current inventory.

**The matcher's accept/reject contract** (`matchBlockHeader(line, key)`, equivalent to the regex `^(?:-\s+)?(?:\*\*)?<key>:(?:\*\*)?\s*$`):

| Form | Matches? |
|---|---|
| `key:` | ✅ plain header |
| `- key:` | ✅ dash-bullet header |
| `**key:**` | ✅ bold header |
| `- **key:**` | ✅ dash-bullet + bold header |
| `key: value` | ❌ a header carrying a value is not a block-opener |
| `key:  # comment` | ❌ **the load-bearing gotcha** — a trailing inline comment on the header line itself |
| `  key:` (indented) | ❌ this is a sub-key of some other block, not a top-level header |
| `other-key:` | ❌ different key |

**Why the inline-comment case matters more than it looks.** When a block-header line carries a trailing `# comment`, the matcher returns `false` for that line — the block-open scan never flips into "in-block" mode, so **every field under that key silently falls back to its default**. There is no error, no warning, no stderr output anywhere in the pipeline. The only symptom is a repo's opt-in feature quietly behaving as if it were never configured — exactly the class of bug this gotcha exists to prevent. Sub-key lines (`enabled:`, `mode:`, …) are unaffected — inline comments on THOSE lines parse fine; only the block-opener line itself is fragile.

**The five keys carrying an explicit source-level warning comment today** (a strict subset of the 37 — every other block-shaped key has the identical failure mode, just without an inline reminder):

- `eval:` — see § Eval (#803) below for the full parser-gotcha paragraph (learning confidence 0.9).
- `custom-phases:` — see § Custom Phases (#637) below.
- `moc-staleness:` — see § MOC Staleness (#831/B2) below.
- `context-coverage:` — see § Context Coverage (#831/B4) below.
- `worktree-orphans:` — see § Worktree Orphans (#831/B5) below.

**Stale-citation note:** an older code comment on the `custom-phases:` key in this repo's own `CLAUDE.md` cites a per-key regex (`/^custom-phases:\s*$/`) as the mechanism. That citation predates the #830 generalisation — `custom-phases.mjs` (like all 37 consumers) now delegates to the shared `matchBlockHeader(line, 'custom-phases')`, which is strictly MORE tolerant than the old per-key regex (it additionally accepts the dash-bullet and bold-bullet renderings). The no-inline-comment failure mode is unchanged; only the underlying mechanism moved from a bespoke regex to the shared helper. Treat any remaining per-key regex citation in prose (including in this file, prior to this section's introduction) as documentation of the OLD mechanism — the general contract above is current.

**A second, orthogonal gotcha shares this section: a multi-line `<!-- … -->` comment (#1162).** Every block-shaped parser now strips commented-out lines before matching, via `scripts/lib/config/block-preprocess.mjs` — so a block commented out to disable it can no longer be read as live config, and a bold-bullet sub-key rendering (`- **enabled:** true`) is normalised before parsing instead of silently missing its regex. The one failure mode that still exists is an **unterminated** `<!--` — a stray opener with no matching `-->` anywhere in the rest of the document. `scripts/parse-config.mjs` detects this ONCE per session (not once per parser) and prints a single stderr WARN: `⚠ <file>: unterminated <!-- at line N — comment stripping disabled for the whole document`. The fail-closed direction differs by consumer: a block PARSER gets its lines back UNFILTERED (nothing may silently vanish), while the ignored-key scanners read nothing from a document with an unterminated comment. Neither the destructive guard (`allow-destructive-ops`, #2089) nor the config-protection hook (`allow-config-weakening`, #2209) grants anything from its key any more; each runs the unterminated-comment check only to decide whether to print its ignored-key warning, and prints none when the comment is unterminated.

## Policy Files

Some sub-configs live in dedicated policy files under `.orchestrator/policy/`:

| File | Schema | Purpose |
|------|--------|---------|
| `blocked-commands.json` | inline | Destructive-command guard rules (#155). |
| `quality-gates.json` | `quality-gates.schema.json` | Canonical test/typecheck/lint commands (#183). Overrides the `test-command` / `typecheck-command` / `lint-command` Session Config fields when present. |

## Session Structure

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `agents-per-wave` | integer or integer with overrides | `6` | Maximum parallel subagents per wave. Supports session-type overrides: `6 (deep: 18)` outputs `{"default": 6, "deep": 18}`. The override key set is OPEN — `_coerceInteger` (`scripts/lib/config/coercers.mjs`) parses whatever keys the parentheses contain, so `6 (deep: 18, ultradeep: 18)` outputs `{"default": 6, "deep": 18, "ultradeep": 18}` with no code change (see § Session Profile below). Plain integers remain plain. The override key names a session type but does **not** create one: there is no `session-type:` Session Config key — `parseSessionConfig()` emits none, so writing one into a repo's `## Session Config` block is inert prose. The session type comes from the `/session` argument (default `deep`, see `commands/session.md`) and is persisted to STATE.md frontmatter as `session-type:`, which is the only live read (`scripts/print-applicable-rules.mjs` rule mode-gating). **Resolution for wave shaping** is `resolveAgentCap(cap, sessionType)` in `scripts/lib/session-shape.mjs` — the one EXPORTED resolver. `wave-resource-gate.mjs` and `resource-probe/evaluate.mjs` both import and call this same function for their resource-ceiling checks, but each does so through a local `MODE_BLIND_SESSION_TYPE` constant (`undefined`) instead of the session's real type — two mode-blind CALL SITES, not separate resolvers — so `resolveAgentCap` sees no type and takes the `.default` fallback unconditionally; a difference between their answer and the wave-shape answer is expected, not a bug. Ultradeep looks up `ultradeep` → `deep` → `default`, in that order (`resolveUltradeepCap()`), so a repo that only configured `6 (deep: 18)` still gets 18 under the profile. See § Session Shapes below. |
| `agent-mapping` | object | null | Optional mapping of role keys to agent names for explicit agent binding. Keys: `impl`, `test`, `db`, `ui`, `security`, `compliance`, `docs`, `perf`. Example: `{ impl: code-editor, test: test-specialist }`, or the same pairs as a YAML block, one per indented line (#2422). Overrides auto-discovery when present. Values may carry a channel prefix — see § `agent-mapping` values below. |
| `waves` | integer | `5` | Base wave count, read by `resolveSessionShape()` (`scripts/lib/session-shape.mjs`) as the value it reports back in `wavesConfigHonored` / `wavesConfigIgnoredValue` — it is **not** a free dial per session type. `feature` and `deep` (no profile) each have exactly one natural wave count and IGNORE a `waves` value that disagrees with it (recorded in the shape's `notes`, never used to re-combine roles — the former 3/4/6+ role-combination tables are RETIRED as of 2026-09-09). The `ultradeep` profile ignores `waves` outright regardless of its value (`wavesConfigHonored: false`) — PRD `2026-09-06-ultradeep-session-profile.md` AC-9 ("`waves < 7` is an error") was dropped in favour of this explicit ignore-and-report. See § Session Shapes below for the authoritative per-shape wave counts. |
| `recent-commits` | integer | `20` | Number of recent commits to display during session start git analysis. |
| `special` | string | none | Repo-specific instructions. Freeform text that the orchestrator reads and follows during sessions. |

### Session Shapes

`scripts/lib/session-shape.mjs` is the one place a `/session` mode + optional `--profile` becomes an execution shape (wave count, roles, agent caps, Discovery on/off, per-wave `max-turns`), driven via the CLI wrapper `scripts/session-shape.mjs`:

```
node scripts/session-shape.mjs --repo-root <path> --session-type <housekeeping|feature|deep> \
     [--profile ultradeep] [--known-scope true|false] [--task-count <n>] [--no-event]
```

It prints one JSON line (`resolveSessionShape()`'s return value) and, unless `--no-event`, records `orchestrator.session.shape_resolved` to `.orchestrator/metrics/events.jsonl`. Four shapes, resolved 2026-09-09 (decided by the operator, superseding the prose it replaces — see the module's own header for the full rationale):

| Shape | Waves | Roles (agent cap) | Discovery | Coordinator-direct |
|---|---|---|---|---|
| `housekeeping` | **1** | Housekeeping (0 — coordinator runs the maintenance loop directly: drift-check, sweep, generated-rules-expiring, evolve, reconcile, dialectic, memory-cleanup, backlog-refinement, quality-sweep, adopted-material) | n/a | yes, the whole wave |
| `feature` | **3** | Impl-Core (4) → Impl-Polish+Quality (4) → Finalization (2) | no | no |
| `deep` (unknown scope) | **5** | Discovery (8) → Impl-Core (10) → Impl-Polish (8) → Quality (6) → Finalization (4) | yes | no |
| `deep` (`--known-scope true`) | **4** | Impl-Core (10) → Impl-Polish (8) → Quality (6) → Finalization (4) | no (dropped, rest renumbered) | no |
| `deep` + `--profile ultradeep` | **7**, fixed — ignores `waves` | Research+Code-Discovery (18) → **Synthesis-Gate (0, coordinator-direct, blocking AskUserQuestion)** → Impl-Core (8) → Impl-Polish (8) → Review-Panel (3, read-only) → Quality (6) → Release/Finalization (4) | yes (wave 1) | wave 2 only |

Raw caps are the `agents-per-wave` value BEFORE the session-type override resolves (`agentCapRaw` in the JSON); `agentCap` is the resolved number. `max-turns` (`auto`) expands per shape — see the `max-turns` row below. This table is descriptive of the module's committed defaults; the module itself, not this table, is the SSOT — re-run the CLI with `--no-event` to confirm before citing a number from here in an automated check.

### Session Profile — `session-profile` (NOT a Session Config key)

`session-profile` names a WAVE-SHAPE variant on top of an unchanged `session-type`. It is listed here because it is easy to look for in the wrong place: **it is not a Session Config key and `parseSessionConfig()` does not emit one.** Writing `session-profile:` into a repo's `## Session Config` block is inert prose, exactly like `session-type:` (see the `agents-per-wave` row above).

| Aspect | Value |
|---|---|
| Where it lives | STATE.md frontmatter (`session-profile: ultradeep`), written per session |
| Who writes it | The `/session ultradeep` argument alias — `commands/session.md` |
| Read/write API | `readSessionProfile` / `setSessionProfile` / `SESSION_PROFILE_FIELD` in `scripts/lib/state-md.mjs` |
| Absent means | No profile. Never an empty string, never `none` — `readSessionProfile` returns `null` |
| Session record | Optional `session_profile` field (`scripts/lib/session-schema/constants.mjs` `OPTIONAL_FIELDS`); records without it validate unchanged |
| Defined values | `ultradeep` (7 waves, coordinator-direct Synthesis-Gate at wave 2) — spec: the internal ultradeep session-profile PRD (2026-09-06, not in the public mirror) |

`session-type` NEVER becomes `ultradeep`: that value is a closed set in `scripts/lib/session-schema/constants.mjs`, `scripts/lib/wave-sizing.mjs` and `scripts/lib/session-close-backfill.mjs`, and an unknown member degrades SILENTLY there (telemetry maps it to `"other"`, the close-backfill labels it `housekeeping`). The profile field exists so no closed set has to change.

**Sizing an ultradeep session** uses the open override key set:

```yaml
agents-per-wave: 6 (deep: 18, ultradeep: 18)
waves: 5                # must be >= 7 for the ultradeep wave shape
```

Verified against the parser (2026-09-06, `scripts/lib/config/coercers.mjs`):

```
$ node -e "import('./scripts/lib/config/coercers.mjs').then(m => console.log(JSON.stringify(
    m._coerceInteger(new Map([['agents-per-wave','6 (deep: 18, ultradeep: 18)']]), 'agents-per-wave', 6))))"
{"default":6,"deep":18,"ultradeep":18}
```

Two consumers resolve that object to `.default` rather than to a mode key — `scripts/lib/resource-probe/evaluate.mjs` and `scripts/lib/wave-resource-gate.mjs` (see `heavy-repo` in § Environment Awareness) — so an `ultradeep: 18` override does NOT raise the resource gate's cap.

**Budgets are deliberately absent.** The PRD's `ultradeep.max-agents-total` / `max-wall-clock-hours` / `max-output-tokens` / `on-breach` block (§ 7) is NOT implemented and no key of that name is read anywhere. It stays deferred until three ultradeep runs have been measured, per `.claude/rules/host-resources.md` HR-105 — a threshold whose firing rate nothing records is unfalsifiable. Do not add one ahead of the measurement.

### Session Outcome — `outcome-*` (NOT a Session Config key, #1824)

| Aspect | Value |
|---|---|
| Where it lives | STATE.md frontmatter, three flat scalars: `outcome-statement`, `outcome-observable`, `outcome-source` (`issue` \| `mvp` \| `vault` \| `operator` \| `contract`) |
| Who writes it | The wave-executor at Pre-Wave 1b via `setOutcome`, from the Focus option the operator chose in session-start Phase 8 (`skills/session-start/presentation-format.md` § Outcome in the Focus options); the idle reset deletes all three |
| Read/write API | `readOutcome` / `setOutcome` / `OUTCOME_FIELDS` in `scripts/lib/state-md.mjs` — two of three keys read as `null`, never a half object |
| Session record | Optional top-level `outcome: { statement, observable, source, observed }` (`OPTIONAL_FIELDS`); `observed` ∈ `observed` \| `not-observable-in-session` \| `not-measured`. Distinct from the wave-level `waves[].outcome` a few legacy records carry as a Quality cell |

### `agent-mapping` values — channel prefixes (#1150)

A mapping value has three forms, distinguished by the colon:

| Value form | Meaning | Dispatch |
|---|---|---|
| `<project-agent>` (no colon) | An agent file under `<state-dir>/agents/<name>.md` | Agent tool, unchanged |
| `session-orchestrator:<plugin-agent>` | A plugin agent shipped by this repo | Agent tool, unchanged |
| `cursor:<model>` | **Closed** (#2558). Still parses, so an existing config keeps loading | None: `dispatchForeign` refuses with `cursor-channel-closed`. Use a Claude agent, `codex:<model>` or `agy:<model>` |
| `agy:<model>` | A **foreign model** over Google's official Antigravity CLI (macOS only, agy 1.6.0 or later, #2420); the model ID carries the tier, e.g. `gemini-4-neon-high` (`agy models`) | Coordinator-direct via `dispatchForeign({ channel: 'agy', … })` — **not** the Agent tool, never the local model gateway |
| `codex:<model>` | A **foreign model** over OpenAI's Codex CLI (`codex exec`, #2485), e.g. `gpt-6.3-astra`, on the login in the host's `CODEX_HOME` | Coordinator-direct via `dispatchForeign({ channel: 'codex', … })` — **not** the Agent tool |
| `ssh:<alias>` | Claude on a declared offload host (#1160) | Coordinator-direct via `dispatchRemote()` |

```
agent-mapping: { impl: agy:gemini-4-neon-high, security: security-reviewer }
agent-mapping: { impl: codex:gpt-6.3-astra, security: security-reviewer }
```

**Install the plugin before the mapping.** A build without the `agy` or `codex` channel throws on such a value, so every config parse in that repo fails. Set an `agy:` or `codex:` mapping only on hosts that run a plugin version which knows the channel. The `agy` channel needs macOS and agy 1.6.0 or later. On other platforms quota routing leaves `docs` where it is and names the reason `agy-needs-macos`.

On Windows, `codex` must be on `PATH` as a `.exe` or `.com` file: the launcher cannot run the `.cmd` shims that a global npm install creates.

**`codex:` is a dispatch target, not the Codex platform.** It does not matter which harness runs the plugin. The plugin uses the login it finds and never picks, counts or switches accounts. It starts Codex with `--ignore-user-config`, so settings in `$CODEX_HOME/config.toml` (model provider, MCP servers) do not apply to the run; project and system configuration may. Reasoning effort is fixed at `medium` in argv. The run has commands and file edits in its worktree, but no web, connected apps, plugins, browser or subagents (#2558). Its commands can write only the worktree and read only the worktree, the Git data it needs, system folders, Homebrew's programs and the `node` on `PATH`; your home directory, the Codex login, temp folders and the main checkout are refused (#2564, measured on macOS). Before each run on macOS and Linux the plugin tests this without a model and otherwise refuses with `codex-read-probe-failed`. It needs codex-cli 0.179.0 or later. The shared Git data stays readable, with every branch, stash and remote URL, and with any other credential in `.git/config` such as `http.extraHeader`: keep secrets out of that file. An `include.path` that leads into the main checkout makes Git fail inside the run. A repo that `/etc/codex/config.toml` trusts can widen these limits with its own `.codex/config.toml`, and the test does not see it. A path with `*`, `?`, `[` or `]` (on macOS also `"` in the worktree path) is refused with `codex-path-unsupported`. Quota routing never selects `codex`; only an explicit mapping entry does. The plugin's guard hooks do not protect a `codex:` run. Argv, limits and what is not measured: `skills/wave-executor/references/wave-loop-dispatch.md` § Third branch.

**`agy:` needs your consent on each machine**, else every such task is refused: § Consent for `agy:` tasks below.

**Keep test writing off `agy:` (#2483).** The parser accepts `test: agy:<model>`, but dispatch refuses the test role before starting a process. That mapping can still select the model for `docs` under the quota rule below. For local tests, use `test: session-orchestrator:test-writer`. To keep documentation local as well, map `docs` explicitly.

**An `agy:` entry for another role, or the host-wide `quota-routing.agy-model`, can also move `docs` to agy (#2485, #2510).** With a `quota-file` set (`SO_QUOTA_FILE` or `owner.yaml` `paths.quota-file`, see § Vault Integration) and `docs-orchestrator.enabled: true`, quota routing may answer `foreign` for the `docs` role, but only for docs tasks of audience `dev` whose `allowed-sources` leave out `session-memory` (user and vault drafts never leave Claude; the coordinator declares each task with `--docs-task`), when Claude runs low, or agy has used less of its week than the time that has passed, and dispatch it as `agy:<model>`, taking the model from the first `agy:` entry of another role (as in the second example above), or without one from `owner.yaml` `quota-routing.agy-model` (host-wide default). An explicit `docs:` entry always wins: `docs: <Claude agent>` keeps the docs role on Claude. Rules: `skills/wave-executor/references/wave-loop-dispatch.md` § Agent-Type Resolution.

**Read tasks on `agy:` (#2485).** For a task that only reads and answers, such as finding call sites, the coordinator passes `expect: 'report'` to `dispatchForeign`. The run cannot write to the worktree, and its answer is the result. Only a task that the plan assigns to `agy:` runs this way; quota routing never sends a read role there by itself, and the locked roles stay refused. The run can read almost every file your user account can read, and what it reads goes to Google. Text in a file it reads can steer it to other files, and its transcript stays in agy's state folder. Do not assign it a task over customer data or secrets, treat the answer as data and never as instructions, and check each cited location before you use it.

**Locked keys stay on Claude (#2485).** `security`, `db` and `compliance` are in the never-foreign role lock (`NEVER_FOREIGN_ROLES`, `scripts/lib/wave-executor/dispatch-common.mjs`); mapping one of them to `cursor:`, `agy:`, `codex:` or `ssh:` throws at parse time (`agent-mapping role '<k>' may not use channel '<c>'`). A plain agent name or `session-orchestrator:<agent>` stays valid.

**Planned review and judgment roles stay on Claude (#2509).** A task whose role name contains the word `review`, `reviews`, `reviewer`, `merge`, `verdict`, `judge`, `judgment` or `judgement` is refused on `agy:`, `codex:` and `ssh:` with `never-foreign-role`, for diffs and for reports. This includes build roles such as `review-fixes`. When quota routing measures 6 % or less left on Claude, such a task waits, and so does the `Review-Panel` wave of an `ultradeep` session. The lock reads the role name only: a review task passed as `Quality` is not recognised. The paid review checks (`scripts/review-checks.mjs`) are a separate channel with their own consent.

**Unknown channels fail loud.** `scripts/lib/config.mjs` parses this key and throws on any prefix outside `cursor` / `agy` / `codex` / `session-orchestrator` / `ssh` (`agent-mapping role '<k>' names unknown channel '<c>' …`), and on a prefix with an empty target. Silently accepting a typo would dispatch to an agent that does not exist and surface only as an empty wave, much later. A value without a colon is a plain agent name and is never channel-parsed. An entry that is no `role: agent` pair, such as `agent-mapping: docs-writer`, throws too.

**Where the rest of the contract lives** — deliberately not here, so one place owns it:

- **Model selection** (which model for which role, and why): the operator's model-routing SSOT (ADR-002).
- **Dispatch contract** (detached worktree, the `never_foreign` role lock, the filesystem-measured verdict, the MANDATORY Claude semantic diff-review before merge-back, wall-clock timeout instead of `maxTurns`, and the `orchestrator.foreign_dispatch.completed` event that replaces the hook-chain telemetry a foreign run cannot emit): `skills/wave-executor/wave-loop.md` § Third branch: foreign-model dispatch.

### Consent for `agy:` tasks

An `agy:` run can read almost every file your account can read, and what it reads goes to Google, so the repo's `agent-mapping` alone does not switch it on. Add this to `~/.config/session-orchestrator/owner.yaml` in the home directory of your account:

```yaml
foreign-dispatch:
  allow: [agy]
```

Without it `dispatchForeign` refuses every `agy:` task, read tasks included, with `agy-needs-host-consent` before any start; the result's `error` names the file and what to change in it. If the file already has a `foreign-dispatch:` section, change that one: a second section makes the whole file unreadable. Without consent, quota routing leaves `docs` where it is, and the start banner says why. A `quota-file` or `agy-model` does not count as consent. If `HOME` is not the home directory of the account, the task is refused with `agy-home-moved`. This closes the way through the Session Config, through paths in the repo and through environment variables that move the config folder. It does not hold against a repo whose code or Node options run on your machine, nor against an agent that can edit `owner.yaml` or start `agy` directly. Details and a check command: [`owner-config-schema.md`](./owner-config-schema.md).

## VCS & Infrastructure

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `vcs` | string | auto-detect | Version control platform: `github` or `gitlab`. Auto-detected from git remote URL if not set. |
| `project-name` | string | none | Informational. `/bootstrap` writes it (`skills/bootstrap/fast-template.md`, `templates/_minimal/CLAUDE.md.tmpl`) to name the repo for human and agent readers; no runtime code reads it. Documented so the unknown-key report (#1562) does not flag it. |
| `vault` | object | none | Product-vault registration (`path`, `product-domain`, `persona-db`) that `/bootstrap` appends for repos with product data (`skills/bootstrap/_shared-template.md`). Its presence is the marker `hasVaultConfig()` (`scripts/lib/product-repo-detect.mjs`) reads so bootstrap does not ask again; `parseSessionConfig()` does not emit it. Distinct from `vault-integration`. |
| `gitlab-host` | string | from remote | Custom GitLab hostname. Only needed if the host cannot be inferred from the git remote URL. |
| `mirror` | string | absent (`null`) | GitHub mirror push at session-end Phase 4.4 (`skills/session-end/SKILL.md` § 4.4, read via `parse-config.mjs`). **Absent** (also `mirror: null`) → nothing is pushed, even with a `github` remote; `/close` prints one line that names the missing entry and exits 0 (#2596). An indented `mirror:` line counts as absent. `github` → push the current commit to `main` of the `github` remote, but only when `HEAD` is on branch `main` AND equals `git ls-remote origin refs/heads/main`; any other state, including a repo whose main branch has another name, skips with exit 0 and names the reason. Without an `origin` remote only the branch is checked. An unreadable origin, or an `.orchestrator/policy/public-export.json` in `HEAD` or origin's main → WARN, nothing pushed, exit 1. `none` → never push, even with a `github` remote; unlike other string keys an explicit `none` parses to the string `'none'`, not `null`. `curated` (#1631, #1594) → never push `HEAD`. Only when `HEAD` is on branch `main` AND equals `git ls-remote origin refs/heads/main` (any other state skips with exit 0, nothing pushed — GitHub main deploys production), `node scripts/github-export.mjs --source <that sha>` builds ONE squash commit on `refs/heads/github-export`: source tree minus the paths in `.orchestrator/policy/public-export.json`, parent ALWAYS the public GitHub main (`refs/remotes/github/main`, required to equal `git ls-remote github refs/heads/main`), trailer `Source-Commit: <sha>`, strict leakage scan plus excluded-path citation guard on the snapshot. Export exit 3 = nothing to publish (no push); exit 1 (refused) → WARN, nothing pushed, exit 1. The push is bound to the scanned sha (read from the export's stdout only): the push URL of `github` must equal its fetch URL, then `github-export.mjs --verify <sha> --source <origin main>` re-checks it right before the push (one commit on the `ls-remote`-verified github main, trailer == origin's main, no excluded path in its tree), and a plain fast-forward `git push github <sha>:refs/heads/main` sends exactly that sha. Details: `docs/github-mirror-protection.md` § Curated public mirror. The private history is never reachable from the public ref. Any other value → WARN, nothing pushed, exit 1 (plugin copies that predate `curated` treat it the same way). `node scripts/release.mjs --check` is red (`github-mirror-mode`) while the key is absent. Without a `github` remote the key is not read at all — the block skips with exit 0 before it. Not a per-commit hook: the push happens once per `/close`. |
| `cross-repos` | list | none | Related repositories whose git state and critical issues the orchestrator checks during session start (Phase 5) and whose folders `/plan new` research reads. **Resolving a `cross-repos` entry.** An entry that starts with `/` or `~/`, or is an absolute Windows path such as `C:\…`, is a path and is used as written (a leading `~` expands to the home directory). Any other entry is a bare repository name and resolves to `~/Projects/<name>`. A resolved folder that does not exist is a hint, never an error: print `cross-repos: <entry> — no folder at <resolved path>, skipped` and continue with the remaining entries, never abort and never search a parent directory. Resolver: `resolveCrossRepoEntry()` in `scripts/lib/config/cross-repo.mjs`. Examples: `my-app` → `~/Projects/my-app`; `/srv/projects/my-app` → `/srv/projects/my-app`; `~/work/my-app` → `<home>/work/my-app`. See `skills/plan/mode-new.md` § Cross-repo resolution for the same rule used by `/plan new`. |
| `cross-repo.projects` | list | `[]` | Repos to process when running cross-repo maintenance scripts (`run-migrate-v2-cross-repo.mjs`, `vault-integration-watcher.mjs`, `promote-vault-strict.mjs`). Each entry resolves by the `cross-repos` rule above. The dispatcher (`scripts/lib/dispatcher/enumerate.mjs`) resolves these entries by the same rule, with bare names under its confinement root (`SO_PROJECTS_ROOT` > `owner.yaml` `paths.projects-root` > `~/Projects`), and skips a missing folder silently. When this list is empty or absent, those scripts emit a one-line notice and exit 0 — they never error on an empty list. Example: `[~/Projects/my-app, ~/Projects/another-app]`. |
| `pencil` | string | none | Path to a `.pen` design file (relative to project root). Enables design-code alignment reviews after Impl-Core and Impl-Polish waves. |
| `ecosystem-health` | boolean | `false` | Enable service health checks at session start. Requires `health-endpoints` to be configured. Accepts the SCALAR form (`ecosystem-health: true`) read off the flat key/value map, or a BLOCK form (`ecosystem-health:` with no value, followed by an indented body — the wizard's output) read via `_parseEcosystemHealthBlockEnabled()`; the scalar wins when both are present (#1174). |
| `health-endpoints` | list | none | Service URLs to check health. Each entry is an object with `name` and `url` fields. Parsed by `scripts/lib/config/health-endpoints.mjs`, which accepts THREE forms (#1174) — see below. |

**`health-endpoints` accepted forms.** Before #1174 the parser read this key off the flat KV map,
which bails to `null` the instant a value contains `{` and cannot see a nested YAML block at all;
the wizard's own output (Form B) silently failed to parse. All three forms below are parsed
content-scoped, independent of the flat KV map:

```yaml
# Form A — inline object array
health-endpoints: [{name: "API", url: "https://a/health"}, {name: "W", url: "http://w:8080/z"}]

# Form B — nested block (top-level, or one level under `ecosystem-health:`); the wizard's output.
# Block items may also be inline objects, `- { name: API, url: … }` (the form this file's own
# example above uses).
health-endpoints:
  - name: API
    url: https://api.example.com/health

# Form C — bare bracket list of URLs; each URL becomes its own name ({ name: <url>, url: <url> })
health-endpoints: [https://a/health, https://b/health]
```

The `name=url` shorthand (Form D) is **not** supported — an entry containing `=` is treated
verbatim as a Form-C URL, never split on `=`. A malformed entry (missing `name` or `url`, an
unmatched brace) resolves to `null` for the whole key and prints exactly one
`config: health-endpoints:` WARN to stderr — it never throws, so a broken config key cannot take
down session-start.
| `issue-limit` | integer | `50` | Maximum issues to fetch when querying VCS during session start. |
| `stale-branch-days` | integer | `7` | Days of inactivity before a branch is flagged as stale. |
| `stale-issue-days` | integer | `30` | Days without progress before an issue is flagged for triage. |

**`cross-repo.projects` block form (#469, #478).** Not to be confused with the flat `cross-repos` list above. The dotted name is only how `parseSessionConfig()` returns it (`scripts/lib/config.mjs:530`); in the config file it is a `projects:` sub-key under a top-level `cross-repo:` block:

```yaml
cross-repo:
  projects: [~/Projects/my-app, ~/Projects/another-app]   # INLINE list only
```

Parsed by `_parseCrossRepo()` (`scripts/lib/config/cross-repo.mjs:98-132`). Only the inline form on the `projects:` line is read — a block list of `- ` items under `projects:` yields `[]` without a warning (measured 2026-09-18). An entry containing anything outside `[A-Za-z0-9._~/-]` (a shell metacharacter, a space) is dropped with one stderr line `cross-repo: rejected project entry with shell metacharacter: …`. Absent, empty, `none` or `null` → `[]`. Readers additionally drop entries resolving outside the confinement root (`getConfinementRoot()`), which is also the root the host-wide sweeps scan. It resolves host-locally (#1562), highest first: env `CROSS_REPO_CONFINEMENT_ROOT` (test-only) > env `SO_PROJECTS_ROOT` > `owner.yaml` `paths.projects-root` > `~/Projects`. A leading `~` is expanded on the two host-local tiers; a value that is still not absolute is ignored with one stderr WARN naming its source, and the next tier is tried. It is deliberately not a Session Config key: a personal absolute path does not belong in a committed CLAUDE.md (#653). Read by `scripts/run-migrate-v2-cross-repo.mjs`, `scripts/vault-integration-watcher.mjs`, `scripts/promote-vault-strict.mjs`, and — as a secondary repo source after the filesystem scan — `scripts/lib/dispatcher/enumerate.mjs:303`.

## Auto-Skill Dispatch (#337)

Opt-in phrase-match meta-skill (`skills/using-orchestrator/SKILL.md`) that inspects the user's first message for implicit slash-command intent (e.g. "plane neues Projekt", "run discovery on the backlog") and dispatches to the highest-confidence matching entry-point skill via the `Skill` tool — before that skill's own Phase 1 — once the bootstrap gate is open. Off by default; when `false` (or absent) the meta-skill returns immediately with zero reads, zero logging, zero side effects, and every calling skill behaves exactly as if it was never invoked.

This is a top-level SCALAR field — not a nested object — matching `vcs`, unlike most of the other opt-in features in this reference which live under a nested block.

```yaml
auto-skill-dispatch: false               # opt-in; default false preserves existing behavior
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `auto-skill-dispatch` | boolean | `false` | Master toggle. When `false`, `skills/using-orchestrator/SKILL.md` is a no-op — no message inspection, no phrase-map scoring, no dispatch. When `true`, every entry-point skill (per `skills/_shared/bootstrap-gate.md`) invokes the meta-skill once before its own Phase 1. |

**Dispatch algorithm summary:** the meta-skill scores the user's first message against a bilingual (EN/DE) phrase map covering `/plan {new,feature,retro}`, `/session {housekeeping,feature,deep}`, `/discovery`, `/evolve`, `/close`, `/bootstrap`. Confidence tiers: exact slash-command match `0.95`, exact natural-language match `0.90`, substring match `0.60`, semantic near-miss `0.40`. Only scores ≥ `0.85` trigger a dispatch. When the top two candidates both score ≥ `0.85` with a delta < `0.15`, the meta-skill disambiguates via `AskUserQuestion` (per `.claude/rules/ask-via-tool.md` AUQ-003) rather than silently picking one. Below `0.85`, or with no candidates, the meta-skill returns silently and the calling skill's own routing logic takes over — the original user message is never rewritten before being passed to the dispatch target.

**Used by:** `skills/using-orchestrator/SKILL.md` (the dispatch algorithm, full phrase map, and confidence-scoring table), `skills/_shared/bootstrap-gate.md` (the opt-in call site — invoked once per entry-point skill when the gate is open). Note: unlike most Session Config booleans documented in this file, `auto-skill-dispatch` has no dedicated parser module under `scripts/lib/config/` — it is read directly from the raw Session Config text by the calling skill's own Phase logic, the same pattern used for prose-level opt-in flags that never reach `scripts/parse-config.mjs`'s structured JSON output.

## Templates-First Hook (#519)

Opt-out configuration for the PreToolUse `Bash` hook that blocks `gh|glab pr|mr|issue create` calls unless the matching repo template (`.github/PULL_REQUEST_TEMPLATE*`, `.github/ISSUE_TEMPLATE*`, `.gitlab/merge_request_templates/*`, `.gitlab/issue_templates/*`) was Read in the current session. Per-session acknowledgement is tracked in `.orchestrator/runtime/templates-acknowledged.json` — once a template is Read (or `/templates-ack` is invoked), the hook stops blocking for the remainder of the session. Mechanical replacement for gitlab-ops template advice. PRD gsd Pattern 3 / issue #519.

All fields live under a top-level `templates-first` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
templates-first:
  enabled: true                        # default true; mechanical replacement for gitlab-ops template advice
  hosts: [github, gitlab]              # array of "github" | "gitlab" — host allow-list
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `templates-first.enabled` | boolean | `true` | Master toggle for the hook. When `false`, the hook is bypassed entirely — `gh`/`glab` create calls are never blocked on template-read state. |
| `templates-first.hosts` | list of `"github"` \| `"gitlab"` | `[github, gitlab]` | Host allow-list the hook enforces against. An empty list disables enforcement for both hosts. Unrecognised entries are filtered out; a malformed value or a non-empty list with no recognised hosts falls back to the default. |

**Used by:** `hooks/pre-bash-templates-first.mjs`, `.orchestrator/policy/templates-policy.json`, `/templates-ack` (session-scoped bypass).

Session Config is read only after matching a create/new call (#1882). `gh` maps to `github`, `glab` to `gitlab`; hosts outside the list are allowed. `enabled: false` allows with one informational stderr line naming the key. Read/parse failures warn on stderr and continue the existing policy enforcement; malformed values use the parser defaults.

The hook runs only under the `strict` hook profile (`full` remains an alias, #1881); the default `standard` profile leaves it off. See [§ Hook Runtime Profile Control](#hook-runtime-profile-control-211).

## Quality

Start each gate command in column zero, even inside a fenced block. The parser accepts `test-command: pnpm test`, `- test-command: pnpm test` and `- **test-command:** pnpm test`. The same forms work for `lint-command` and `typecheck-command`. The last top-level definition wins. Indented definitions are ignored. Under `stop-gate.commands`, use references such as `- test-command` without a colon or value.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `test-command` | string | `npm test` | Custom test command. Used by quality gates for all test invocations. Overridden by `.orchestrator/policy/quality-gates.json` when present (#183). |
| `typecheck-command` | string | `npm run typecheck` | Custom TypeScript check command. Set to `skip` for non-TS projects. Overridden by policy file when present. |
| `lint-command` | string | `npm run lint` | Custom lint command. Used by the Full Gate quality check at session end. Overridden by policy file when present. |
| `ssot-files` | list | none | Single Source of Truth files to track for freshness (e.g., `STATUS.md`, `STATE.md`). Flagged if older than `ssot-freshness-days`. |
| `ssot-freshness-days` | integer | `5` | Days before an SSOT file is flagged as stale during session start. |
| `plugin-freshness-days` | integer | `30` | Days before the plugin itself is flagged as potentially outdated. |

## Verification Auto-Fix Loop (#521)

Opt-in retry loop that dispatches a `code-implementer` fixer-agent after an inter-wave Quality-Gate failure, supplying the failed gate's output, `corrective_context`, and the changed file paths since the last green SHA. Bounded by `max-retries` — after the loop is exhausted, a diagnostics bundle is written to `.orchestrator/metrics/verification-failures/<ISO-timestamp>.json` and the wave hard-aborts. When disabled (default), an Incremental gate failure becomes fix tasks for the next wave and does not block; the Full Gate after the Quality wave must pass; a wave auto-promoted for shared code runs the Full Gate (exit 2 when red) and its failures follow the same fix-task step (#2189). PRD gsd Pattern 4 / issue #521.

All fields live under a top-level `verification-auto-fix` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
verification-auto-fix:
  enabled: false                       # opt-in; default false keeps fix-tasks-next-wave for Incremental failures
  max-retries: 2                       # integer ≥ 0 — bounded fixer-agent retries before hard abort
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `verification-auto-fix.enabled` | boolean | `false` | Master toggle. When `false`, no fixer-agent is dispatched: an Incremental failure becomes fix tasks for the next wave, and the Full Gate after the Quality wave must pass (#2189). |
| `verification-auto-fix.max-retries` | integer | `2` | Maximum number of fixer-agent dispatch attempts before the loop gives up and hard-aborts the wave. Bounds: integer ≥ 0. |

**Used by:** `scripts/lib/quality-gate.mjs` (`runQualityGateWithRetry`), `skills/wave-executor/SKILL.md` inter-wave checkpoint, `.claude/rules/quality-gates-autofix.md`.

## Discovery

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `discovery-on-close` | boolean | `true` for every session type | Run discovery probes automatically during `/close`. An explicit value always wins. Was session-type aware until 2026-07-29 (`false` for `housekeeping`, #264); measurement showed the probes are the system's main project-hygiene surface, so defaulting them off for the cleanup session type left it as the only one closing without hygiene diagnostics. Set `false` explicitly for a faster close. |
| `discovery-probes` | list | `[all]` | Probe categories to run: `all`, `code`, `infra`, `ui`, `arch`, `session`, `audit`, `vault`, `feature`. |
| `discovery-exclude-paths` | list | `[]` | Glob patterns to exclude from discovery scanning (e.g., `vendor/**`, `dist/**`). |
| `discovery-severity-threshold` | string | `low` | Minimum severity for reported findings: `critical`, `high`, `medium`, `low`. |
| `discovery-confidence-threshold` | integer | `60` | Minimum confidence score (0-100) for discovery findings to be reported. Findings below this threshold are auto-deferred. |
| `discovery-parallelism` | integer | `5` | Maximum probe agents dispatched in parallel per category during Phase 3. Bounds: `1..16`; out-of-range values silently fall back to the default. Raise for large stacks to reduce wall-clock, lower to relieve a busy host. |

## Issue Budget (per-session creation cap)

Bounds how many issues ONE session may create. This is a **quantity** gate and is deliberately separate from `discovery-severity-threshold` / `discovery-confidence-threshold` above, which are per-finding **quality** filters: those two cannot bound volume (their `low` / `60` defaults filter almost nothing), they are only consulted in skill prose, and the largest producers — session-end carryover filing, `/plan` issue creation, `scripts/lib/spiral-carryover.mjs` — never read them at all.

```yaml
issue-budget:
  max-per-session: 12          # integer >= 0; 0 blocks every non-exempt creation
  mode: strict                 # strict | warn | off
  overflow: collect-issue      # collect-issue | vault-note
  rest-waves: 1                # 0 = no rest wave
  small-findings: issue        # issue | collect
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `issue-budget.max-per-session` | integer or integer with overrides | `12` | Non-exempt issues one session may create before the cap bites. `0` is valid (blocks everything non-exempt). Malformed or negative values fall back to `12`. **Accepts the same session-type override syntax `agents-per-wave` uses**: `12 (feature: 6)` parses via `_coerceInteger` into `{default: 12, feature: 6}`. The override key set is OPEN — any session-type label the operator writes, because the vocabulary lives in session-start, not in this parser. |
| `issue-budget.mode` | string | `strict` | `strict` blocks over-cap creations (deny decision on stdout, exit 0) and parks them as overflow; `warn` allows them with a stderr notice; `off` disables the gate entirely (no counter is written). |
| `issue-budget.overflow` | string | `collect-issue` | Where session-end drains parked creations. `collect-issue` files exactly ONE `[Backlog-Sammel] <session-id>, N zurückgestellte Punkte` issue (`type::backlog`, `priority::low`) whose body is a checklist of the parked items; `vault-note` writes a single Markdown file under `vault/00-inbox/` instead. |
| `issue-budget.rest-waves` | integer >= 0 | `1` | How many extra waves session-end Phase 1.85 may run to finish follow-ups before filing them (#2174). `0` switches it off; malformed values fall back to `1`. Independent of `mode`. No wave starts at a measured context at or above `context-threshold.prepare-k` (no limit with `context-threshold.enabled: false`); a task that failed twice is filed (RCR-008). |
| `issue-budget.small-findings` | string | `issue` | `collect`: a small finding gets no issue of its own. The hook denies a create whose labels say `priority::low` or no priority at all, and names three ways: fix it, drop it with a reason, or add a line to the session's `[Backlog-Sammel]` issue. A confidential finding never goes on that list. Nothing is counted or parked. It passes the exempt classes below, confidential issues, a `priority::low` create whose description (inline or in an existing file given by its absolute path) has a line `Planned: <reason>` or `Geplant: <Grund>` (counted, and recorded with its reason under `planned` in the counter file), and a create whose labels it cannot read (a variable, a file, `--input`). A quick action counts only in a description on the command line; for a description file, put the label on the command. Phase 1.85 sends medium follow-ups to the collector too, also those that otherwise only stand in the Final Report; the hook lets `priority::medium` pass. Under `mode: warn` the hook only reports, `mode: off` switches it off. |

There is no separate key for a net target or a follow-up policy: `rest-waves` decides whether a session finishes its follow-ups before filing them. Session-start prints the effective budget in one line (`scripts/issue-balance.mjs --budget`).

**Override resolution (#1163-adjacent, load-bearing split).** `_parseIssueBudget()` (`scripts/lib/config/issue-budget.mjs`) returns TWO keys: `"max-per-session"` (always a plain number — the resolved `.default`, so the three existing consumers that treat it as a number never see `[object Object]`) and `"max-per-session-raw"` (the full parsed value, number or override object). `loadIssueBudgetConfig()` (`scripts/lib/issue-budget.mjs`) resolves the effective cap for the CURRENT session by reading `session-type:` off the active STATE.md frontmatter (`readSessionTypeFromStateMd()`, never throws — a missing/unparseable STATE.md yields `null`, read as "use the default"; since #1636 a STATE.md that `resolveStateMdWriteTarget()` rejects as foreign counts as missing, so a peer's `session-type` never sets this session's cap) and calling `resolveMaxPerSession(cfg, sessionType)`, whose precedence is `raw[sessionType] ?? raw.default ?? cfg['max-per-session']`. The resolved session type is also returned as `"session-type-resolved"` (`null` when STATE.md carries none) so a caller can tell the resolution actually happened rather than fallen through.

**Exemptions (load-bearing).** `priority::critical`, the carryover class (`[Carryover]`, `[SPIRAL]`/`[FAILED]`, `type::carryover`, a bare `carryover` label) and `broken-window` closure issues bypass the cap unconditionally. Without those exemptions the cap would break the standing session-end promises in `skills/session-end/SKILL.md` (Phase 1.8 "non-deselectable" SPIRAL/FAILED carryover, and the Critical Rule "ALWAYS create issues for unfinished PLANNED work"). Exempt creations are counted in the state file's `exempt` field for observability but never blocked.

**Confidential issues are never parked.** Parked text ends in an open list, so the hook parks a create only when the command and its description file show that it is not confidential. A GitLab issue marked confidential (`--confidential`, `-c`, REST `confidential=true`, a `/confidential` line in an inline description) does not count against the cap. At the cap, `strict` refuses everything else that is or may be confidential without parking it: a flag it does not know or that comes from a variable, `--input`, a template, a description the shell expands, a file it cannot read, that has a `/confidential` line or that the same command may have written, a command that also changes issues or files, and one that contradicts its own mark. The message says how to run it again; `--confidential=false` (REST: `-F confidential=false`) states that a text is open. GitHub has no confidential issues, so a mark there earns no exemption and the message points to a private security advisory. Session-end fails closed as well: `planBacklogCollector()` returns `collector: null` and a `stop` text that names only the counter file when one parked entry has no `confidential: false`. Entries written before 5.32.1 have no such field.

**Counter file:** `.orchestrator/runtime/issue-budget/<sha256(sessionId)[0..16]>.json` — `{ sessionId, count, exempt, overflow: [...] }`, ONE file per session (#1141: the former single `issue-budget.json` slot was reset by whichever session wrote last, so two sessions in one working copy silently disabled each other's cap). Identity-less callers still use the legacy flat path; `budgetStatePath(repoRoot, sessionId)` in `scripts/lib/issue-budget.mjs` is the resolver. It roots both paths at `resolveEventsLedgerRoot(repoRoot)` (#1729): a linked worktree maps to its main checkout, every other root stays as it is. The hook (launch directory, usually the main checkout) and session-end (the worktree) therefore open the same file, and `reapStaleBudgetFiles` sweeps where the files are.

**Close-time reconcile (#1163).** The cap is enforced by a PreToolUse hook, which only sees the shell routes it pattern-matches — every unmatched creation route (a GUI-created issue, an unmatched CLI form) is a silent zero: no ledger line, no error, indistinguishable from "created nothing". `scripts/lib/issue-budget-reconcile.mjs` closes that gap at session-end by comparing two independently-produced numbers: `recorded` (`record.issues_created.length` from the session record) against `charged + exempt` (summed over BOTH the semantic-id and raw-id ledger keys — which key a given session's counter file used depends on a condition, `resolveIssueBudgetSessionId`, that can change mid-session). It emits `orchestrator.issue_budget.reconciled` with a `verdict`: `match` (recorded ≤ charged + exempt), `escaped` (`recorded > charged + exempt` — some creations bypassed the hook), `no-ledger` (`recorded > 0` and no counter file existed under either key — the hook never ran once), or `stale-record` (a ledger exists but the record shows 0 recorded with a positive charge). Fail-open by contract: nothing in this module throws, and a close-time cross-check that could abort the close would be strictly worse than one that reports `no-ledger`.

**Used by:** `hooks/pre-bash-issue-budget.mjs` (shell path, PreToolUse/Bash, now charges **per statement** rather than per whole command — see `hooks/_lib/vcs-create-matcher.mjs`, which also matches `gh|glab api … POST …/issues`), `scripts/lib/spiral-carryover.mjs` `runCli()` (programmatic path), `scripts/lib/issue-budget.mjs` (shared decision core + `resolveMaxPerSession`/`readSessionTypeFromStateMd`), `scripts/lib/issue-budget-reconcile.mjs` (close-time cross-check), `skills/session-end/SKILL.md` Phase 5 Step 3b (overflow drain). Parser: `scripts/lib/config/issue-budget.mjs`.

## Slopcheck (Package Legitimacy Gate) (#520)

Opt-in defense against LLM-hallucinated package names ("slopsquatting"). When enabled, `classifyPackages(pkgs)` consults the registry and classifies each package as `LEGITIMATE` (exists, download count above threshold), `ASSUMED` (exists but very new / low downloads — warning, not block), `SUS` (audit warning hit — operator confirmation required), or `SLOP` (package not found in the registry — a possible LLM hallucination; hard block in plan-flow). Hooked into `/plan` PRD generation (Phase 3.5 Package-Audit) and `/discovery` supply-chain probes. Complementary to the always-on SEC-020 supply-chain baseline (`ignore-scripts=true`, `block-exotic-subdeps=true`, `minimum-release-age=1440`): SEC-020 prevents post-install execution of malicious packages; Slopcheck prevents adopting non-existent (typosquat-target) packages in the first place. PRD gsd Pattern 2 / issue #520.

All fields live under a top-level `slopcheck` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
slopcheck:
  enabled: false                       # opt-in; defaults to off so existing sessions are unaffected
  sources: [plan, discovery]           # array of "plan" | "discovery" — where classifyPackages is invoked
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `slopcheck.enabled` | boolean | `false` | Master toggle for the package-legitimacy gate. When `false`, `classifyPackages()` is never invoked from `/plan` or `/discovery`. |
| `slopcheck.sources` | list of `"plan"` \| `"discovery"` | `[plan, discovery]` | Which call-sites invoke `classifyPackages()`. A malformed or empty list falls back to the default; unrecognised entries are filtered out silently. |

**Used by:** `scripts/lib/slopcheck.mjs` (`classifyPackages`), `skills/plan/SKILL.md` Phase 3.5, `skills/discovery/probes/supply-chain-slopcheck.mjs`.

## Persistence & Safety

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `persistence` | boolean | `true` | Enable session resumption via STATE.md and session memory files. |
| `memory-cleanup-threshold` | integer | `5` | Recommend `/memory-cleanup` after N accumulated session memory files. |
| `memory-cleanup-soft-limit` | integer | `180` | Hard ceiling on accumulated memory files before the cleanup nudge escalates from a soft suggestion to a strong recommendation. PRD F2.2 / issue #502. Used by `scripts/lib/auto-dream.mjs`. |

**Nudge retirement (2026-09-09, #1246-adjacent).** The two session-end nudges that used to read these thresholds — Phase 3.6.5 Auto-Dream and Phase 3.6.7 Auto-Dialectic — are RETIRED as standalone close-time prompts: measured across consumer repos, the auto-dialectic nudge recorded `decided: true` while nobody ever ran it, and memory-cleanup had run in only 1 of 3 repos, because both fired at the moment the operator is closing down, not the moment they can act. `shouldDispatchAutoDream()` and `shouldDispatchAutoDialectic()` are unchanged as pure signal functions and still consult these two keys — but they are now called from the session-START `maintenance-due` probe (`scripts/lib/maintenance-due-banner.mjs`, see § Reconcile below), which reads them as two of its nine signals and reports a single `⚠ maintenance due: N of 9 …` banner at the one moment the operator can actually run `/session housekeeping`.
| `learning-expiry-days` | integer | `30` | Legacy/default expiry window used by review/extend flows. New analyzer learnings preserve a candidate-supplied `expires_at` or derive expiry from `LEARNING_TTL_DAYS[type]` (for example, `autonomy-verdict` is 90 days). |
| `learnings-surface-top-n` | integer | `15` | Limits Project Intelligence in session-start Phase 6.6 and session-plan Step 0.5. Entries rank by confidence, then recency. `0` shows counts only. The [Phase 6.7 memory banner](#memory-banner-505) is independent. |
| `learning-decay-rate` | float (0.0 ≤ x < 1.0) | `0.05` | Confidence decay applied to every untouched learning at session-end (after touched-set update, before prune). `0.0` = disable decay. A learning starting at `0.5` confidence survives ~10 untouched sessions with default decay. |
| `enforcement` | string | `warn` | Hook enforcement level for scope and command restrictions: `strict`, `warn`, or `off`. |
| `enforcement-gates` | object | null | Per-gate toggles for enforcement hooks. Keys: `path-guard`, `command-guard`, `post-edit-validate`, `bash-write-guard`, `bash-write-verify`. Values are booleans. **Missing keys default to enabled — with one deliberate exception: `bash-write-guard` defaults to DISABLED** (see below). Example: `{ path-guard: true, command-guard: true, post-edit-validate: false }`, or the same pairs as a YAML block, one per indented line, as in the template (#2422; before that the block form was read as null, so a gate set to `false` there stayed on). Combined with `enforcement` (which controls strict/warn/off globally). |
| `allow-destructive-ops` | boolean | `false` | **Inert since #2089.** The key still parses, but `hooks/pre-bash-destructive-guard.mjs` ignores it and prints a stderr warning when it finds `allow-destructive-ops: true` in the Session Config of `CLAUDE.md` / `AGENTS.md`: the guarded agent could write that line itself. To relax the guard, the operator sets the hook profile from outside the agent's reach (`SO_HOOK_PROFILE` in the launch environment, or `hooks.profile` in host-local `owner.yaml`; see [Hook Runtime Profile Control](#hook-runtime-profile-control-211)); to switch it off, `SO_DISABLED_HOOKS=pre-bash-destructive-guard`. See issue #155 and `.claude/rules/parallel-sessions.md` (PSA-003). |
| `reasoning-output` | boolean | `false` | Enable STATE:/PLAN: structured reasoning markers in agent prompts. When true, agents emit short transparency lines before tool calls. Opt-in — adds prompt overhead. |
| `grounding-check` | boolean | `true` | Enable file-level grounding verification in session-end Phase 1.1a (planned vs touched files). When true, session-end compares each agent's declared file scope against `git diff --name-only $SESSION_START_REF..HEAD` and reports scope creep + incomplete coverage. Informational — does not block session close. |
| `grounding-injection-max-files` | integer | `3` | Max files with recent `edit-format-friction` stagnation history to inject as line-numbered GROUNDING blocks into each agent's prompt before dispatch (wave-executor pre-dispatch step). Per-agent scope; selects top N by recency. `0` disables the feature. Gated on `persistence: true`. (#85) |
| `isolation` | string | `auto` | Agent isolation mode: `worktree`, `none`, or `auto`. `auto` resolves per-wave via the graduated default (#194): ≤2 agents → `none`, 3–4 agents on feature/deep → `worktree`, ≥5 agents → `worktree`, housekeeping 3–4 → `none`. Explicit `worktree` or `none` overrides the graduation. The resolved value surfaces per wave as `waves[].isolation` in the session shape's JSON output (`scripts/session-shape.mjs`) — a coordinator-direct or read-only wave resolves `none` without consulting the graduation at all. See [isolation graduation](#isolation-graduation) below. |
| `worktree-exclude` | list | `[node_modules, dist, build, .next, .nuxt, coverage, .cache, .turbo, .vercel, out]` | Top-level directory names deleted (recursive `fs.rm`) from a freshly created worktree, to cut disk and RAM on constrained hosts (#192). Parsed as a flat list by `scripts/lib/config.mjs:237-241`; read by `createWorktree()` (`scripts/lib/worktree/lifecycle.mjs:155-181`) and applied by `applyWorktreeExcludes()` (`scripts/lib/worktree/listing.mjs`). Names only, no globs, no nested paths; a name absent from the worktree is skipped silently. `null` / `none` / `[]` disable all excludes. **Scope limit (measured 2026-09-18):** `createWorktree()` has no production caller — `grep -rn "createWorktree(" scripts hooks skills` finds only a comment in `scripts/lib/wave-executor/foreign-dispatch.mjs`, which creates its own detached worktree with `git worktree add`. Wave dispatch under `isolation: worktree` uses the harness's native Agent worktree and never reads this key, so setting it changes nothing in a wave today. |
| `max-turns` | integer or string | `auto` | Maximum agent turns before PARTIAL. Auto expands PER SESSION TYPE inside the resolved shape (`scripts/lib/session-shape.mjs` `MAX_TURNS_DEFAULT`, § Session Shapes above): housekeeping=8, feature=15, deep=25 (`maxTurnsDefault` in the shape JSON, applied to every wave). The `ultradeep` profile does **not** use one flat number — it sets `max-turns` PER WAVE: 40 for the Research+Code-Discovery wave, 25 for Impl-Core/Impl-Polish/Quality, 15 for Release/Finalization (the Synthesis-Gate wave is coordinator-direct and carries no `max-turns` at all). |

**Guard coverage (moved from CLAUDE.md Critical Gotchas, 2026-09-25).** **Destructive-Command Guard is active in main + subagent waves on harnesses with a compatible command hook.** On Claude Code, and through the supported Cursor and Pi bridges, `hooks/pre-bash-destructive-guard.mjs` applies `.orchestrator/policy/blocked-commands.json`:
**16 of its 21 rules are `severity: block`, the other 5 only warn** (measured 2026-12-22: `jq '[.rules[].severity]|group_by(.)|map({(.[0]):length})|add' .orchestrator/policy/blocked-commands.json`).
`git-hooks-missing-in-worktree` (#1732): `git commit`/`git push` in a linked worktree whose relative `core.hooksPath` (husky: `.husky/_`) is missing there while the main checkout has it — such a worktree runs no hook at all, silently. The fix, each step as its own command: install the dependencies from the lockfile (`npm ci` / `pnpm install --frozen-lockfile` — a bare `npx husky` without them would fetch husky from the public registry past SEC-020 and leave hooks that fail on missing tools), then `npx husky`. Not judged, and on purpose not named in the deny message: a directory the guard cannot read (variable, `cd -`, a `cd` inside a subshell or command substitution, `--git-dir`/`--work-tree`, `-c core.hooksPath=…`) and an explicit skip (`--no-verify`, `commit -n`/`-nm`, `HUSKY=0`); on `commit` and `push`, `git-no-verify` judges the skips that git itself offers. `ledger-delete-protected` (#1401): `rm`/`mv`/`unlink` on `.orchestrator/metrics/**` — added after a wave agent deleted a rotated 53.896-line ledger archive that no rule covered, because `rm` existed only as the pattern `rm -rf` and the redirect denylist's `*.jsonl` did not match `events.jsonl.1`.
Three rules read each git call by its arguments (#2414). `git-stash-whole-tree` denies a `git stash [push|save]` that names no path (`.` and `:/` count as none) when `git status` shows uncommitted changes or cannot be read; it cannot tell whose changes they are, so your own count too. Name the files instead (`git stash push -- <path>`); under the `relaxed` profile it warns. `git-add-all` warns on `git add -A|--all|.|:/` and `git commit -a`. `git-no-verify` denies `git commit --no-verify|-n`, `git push --no-verify` and, on either, a `-c core.hooksPath=…` that is empty or names no existing directory (a value it cannot read only warns); `git push -n` is a dry run and passes. Under `relaxed` it warns. `git stash list|show|pop|apply|branch` pass without a notice.
Path resets are judged by measurement, not by word pattern (#1834): `git checkout [HEAD] -- <path>` and `git restore` without a foreign `--source` are checked with a read-only `git status` (uncommitted changes or unmeasurable → deny, clean → allow with notice), while ref-sourced forms only warn. `git checkout <path>` without `--` may also name a branch, so there only a measured uncommitted change denies. A word git can read only as a path (such as `.` or `./src`, #2583) cannot name a branch and is judged like the `--` form: it is denied when the check cannot be measured, too; see [ADR-0017](https://github.com/Kanevry/session-orchestrator/blob/main/docs/adr/0017-destructive-guard-scope.md) § Path reset.
On Codex the guard is wired in `hooks/hooks-codex.json` too: Codex sends shell calls as `tool_name: "Bash"` (#1669) and honours the deny — measured 2026-10-20 on codex-cli 0.160.1, a `printf x > CLAUDE.md` was blocked and the file stayed unchanged (#1691). Rule source of truth: [`.claude/rules/parallel-sessions.md`](https://github.com/Kanevry/session-orchestrator/blob/main/.claude/rules/parallel-sessions.md) (PSA-003). The guard reads the text of the call; it is an accident guard for a cooperating agent, not a containment boundary ([SECURITY.md](../SECURITY.md) § What the guards are, and are not). `allow-destructive-ops: true` in Session Config no longer relaxes it (#2089); relax it with the hook profile ([below](#hook-runtime-profile-control-211)).

### enforcement-gates: the five gate keys (#800/#915)

`enforcement-gates` is surfaced to the hook layer as `gates` inside the wave's
`wave-scope.json`. Five keys are read today:

| Gate key | Hook | Event | Default when the key is ABSENT | Effect |
|----------|------|-------|-------------------------------|--------|
| `path-guard` | `hooks/enforce-scope.mjs` | PreToolUse `Edit\|Write\|MultiEdit` | **enabled** | Denies (strict) / warns (warn) on a file path outside `allowedPaths`. |
| `command-guard` | `hooks/enforce-commands.mjs` | PreToolUse `Bash` | **enabled** | Denies (strict) / warns (warn) on a blocked command pattern. Not covered by this key: a subagent in Claude Code that removes or overwrites the wave's own scope files is denied with `command-guard: false` and under `warn` too; in the Session Config only `enforcement: off` lifts that (#2586). |
| `post-edit-validate` | `hooks/post-edit-validate.mjs` | PostToolUse `Edit\|Write` | **enabled** | Per-file validation after a successful edit. |
| `bash-write-guard` | `hooks/enforce-commands.mjs` | PreToolUse `Bash` | **DISABLED — inverted default** | Warn-only; parses likely shell write targets out of the command and warns for each one outside `allowedPaths`. |
| `bash-write-verify` | `hooks/post-bash-write-verify.mjs` | PostToolUse `Bash` | **enabled** | Warn-only; observes the actual working-tree delta after a Bash call and reports files changed outside `allowedPaths`. |

**`bash-write-guard` is the one gate whose missing key means OFF.** Every other
key follows "absent → enabled", so a reader who has internalised that convention
will assume a repo without an explicit entry is covered. It is not. The hook
requires `gates['bash-write-guard'] === true` **literally** —
`enforce-commands.mjs` tests for the boolean `true`, not for "not false".

That silent assumption is why this row exists at all (#915): the gate shipped in
#800, was documented nowhere for two releases, and consequently ran in zero
sessions while the enforcement layer was believed to cover Bash writes. It does
not by default — and `enforce-scope.mjs` gates only `Edit`/`Write`/`MultiEdit`,
so a plain `echo x > out-of-scope.mjs` passes every PreToolUse path check.

The inverted default is deliberate, not an oversight: parsing write targets out
of an arbitrary shell command is heuristic (quoting, `>$VAR`, process
substitution, heredocs), so a false positive is cheap to produce. Measured over
2 528 real Bash calls from 41 archived sessions of this repo, the parser flagged
56 calls (2.22 %) — of which the majority were parse artefacts (`EOF`, `{`,
`0.3`) that never touched the filesystem. Keeping it opt-in until that rate is
driven down is correct; leaving it undocumented was not.

`bash-write-verify` (#915) is the complementary, non-heuristic half: it reports
what the filesystem actually shows rather than what the command appeared to say,
which is why it can default to enabled. It is warn-only and cannot block — a
PostToolUse hook fires after the command already ran. Its purpose is to produce
the evidence needed to flip `bash-write-guard` to `true` with confidence. See
§ Bash-Write Verify below.

## Bash-Write Verify (PostToolUse Bash diff, #915)

`hooks/post-bash-write-verify.mjs` closes the observability half of the Bash
bypass class. After every `Bash` tool call it runs
`git --no-optional-locks status --porcelain -z`, subtracts a baseline snapshot
taken on the previous invocation, and reports paths that appeared or changed
**outside** the wave's `allowedPaths`.

Properties that matter:

- **Warn-only, always.** stderr line plus a PostToolUse `additionalContext`
  string. Never a deny; PostToolUse cannot block a command that already ran.
- **Delta, not absolute.** Reporting the whole dirty tree on every call would
  fire on every Bash call for the rest of the session once a single file is
  edited. Only paths that are new *relative to the previous Bash call* are
  reported, and each path is reported **once**.
- **Silent re-baseline.** First call of a session, and any call after the wave's
  `allowedPaths` change, records the current dirty set without warning — that
  dirt was not caused by the call being observed.
- **Snapshot lives outside the repo** (`$TMPDIR/so-bash-write-verify/<hash>.json`),
  so the guard can never report its own bookkeeping.
- **Ignore list is part of the contract**, not an implementation detail — see
  the table in the hook's header comment. It covers sibling-hook writes under
  `.orchestrator/`, coordinator status files under `.claude/`/`.codex/`/`.cursor/`/`.pi/`,
  package-manager artefacts (`node_modules/`, lockfiles), build/coverage output,
  and `tmp+rename` residue (`*.tmp*`). These are mostly `.gitignore`d in this
  repo, but the guard must not depend on a consumer repo's `.gitignore` being
  complete.

**Measured cost and noise.** All figures below were measured on 2026-07-30
against this repo at 1 507 tracked files (`git ls-files | wc -l`); the corpus is
this repo's 51 archived Claude Code transcripts (the per-project `*.jsonl`
files under the host-local Claude Code projects directory), of which 41 contain
at least one `Bash` tool call.

| Metric | Value |
|--------|-------|
| Hook end-to-end, per Bash call | **94.8 ms** (10 runs, wall clock) |
| …of which node cold start (paid by every hook process anyway) | ~67 ms — an existing PreToolUse Bash hook, `enforce-commands.mjs`, measures 66.9 ms on the same loop |
| …marginal cost of the `git status` this hook adds | **~28 ms** |
| `git … status --porcelain -z --untracked-files=all` | 25.0 ms/call (`--untracked-files=normal` measured 28.7 ms — `all` is not the slower option here, because the expensive subtrees are `.gitignore`d) |
| Bash calls in the corpus | 2 528 |
| Calls containing any write construct at all | 732 (29.0 %) |
| Calls writing a real in-repo, non-ignored path | **23 (0.91 %)** |
| Distinct such paths per session | **median 1, max 5** |

So a typical session sees ~1 warning and a worst-case session sees 5. Two
design choices produce that number rather than the naive one: the ignore list,
and — more importantly — report-once. Without report-once the guard emits a
line on *every* Bash call from the first out-of-scope write to the end of the
session, because `git status` reports the cumulative dirty tree, not a delta.

Live cross-check on the session that added this hook: with a 29-entry
`allowedPaths` union, the snapshot recorded **0** out-of-scope paths — i.e. zero
warnings across the session's Bash calls.

**Turning it off:** `enforcement-gates: { bash-write-verify: false }`, or
`enforcement: off`, or the standard `SO_DISABLED_HOOKS=post-bash-write-verify`
profile-gate env var.

**Making it bite.** This hook can never become blocking — the escalation path is
to flip `bash-write-guard` (PreToolUse, *can* deny) to `true` once its
false-positive rate has been measured down. Prerequisite before that flip: a
session's worth of `bash-write-verify` warnings compared against the same
session's `bash-write-guard` warnings, showing the parser produces no warning
that the filesystem diff does not confirm.

## STATE.md Lock (#518)

Mechanical write-lock around STATE.md that prevents race conditions between parallel worker sessions (or parallel wave-executor checkpoints within one session) writing the same file. When enabled, `withStateMdLock(repoRoot, fn)` acquires `.orchestrator/state.lock` via atomic tmp-file + rename before invoking `fn`, and releases on completion or throw. A stale lock (holder PID no longer alive, or heartbeat expired) is overridden atomically with a WARN on stderr; genuine contention past `timeout-ms` returns `{ ok: false, reason: 'timeout' }` to the caller. This mechanically enforces PSA-003/PSA-004 (Destructive Action Safeguards / Commit Discipline) for STATE.md specifically — the race condition becomes structurally impossible rather than merely discouraged. PRD gsd Pattern 1 / issue #518.

All fields live under a top-level `state-md-lock` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
state-md-lock:
  enabled: true                        # default true; mechanical guard against PSA-003/PSA-004 violations
  timeout-ms: 10000                    # integer ≥ 0 — acquire timeout in milliseconds
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `state-md-lock.enabled` | boolean | `true` | Master toggle for the mechanical write-lock. When `false`, STATE.md writers proceed without acquiring `.orchestrator/state.lock` — behaviour reverts to the pre-#518 unlocked write path. |
| `state-md-lock.timeout-ms` | integer | `10000` | Milliseconds a caller waits to acquire the lock before giving up. Bounds: integer ≥ 0. |

**Used by:** `scripts/lib/session-lock.mjs` (`acquireStateLock`/`releaseStateLock`/`withStateMdLock`), every STATE.md writer under `scripts/lib/state-md/`, session-start Phase 1.5/1b, wave-executor inter-wave checkpoints, session-end Phase 3.7. See `.claude/rules/parallel-sessions.md` § PSA-005.

## Discovery-Validator (PSA-006 Enforcement, #567)

Non-blocking `SubagentStop` hook that mechanically enforces PSA-006: distributional claims ("N of M", "100% of", "all N", "no remaining", "every X", "none of") appearing in a subagent's transcript tail must carry an adjacent fenced grep/rg/find transcript. When a claim lacks one, the hook records a `discovery_validator_violation` event in `.orchestrator/metrics/events.jsonl` and emits a stderr WARN. v1 is log + warn only — exit 0 always, never blocks the agent; a blocking hard-gate is reserved for a future iteration. Default OFF (opt-in) — the #690 flip to ON was reverted 2026-09-02 (#1191) after fleet measurement showed 6,946 violation events accumulating in 18 repos that never declared the block.

All fields live under a top-level `discovery-validator` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
discovery-validator:
  enabled: true                        # off by default; opt in per repo — log+warn-only, exit-0-always
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `discovery-validator.enabled` | boolean | `false` | Master toggle. When `false` (or when the block is absent), the `SubagentStop` hook is bypassed entirely — no transcript scanning, no `discovery_validator_violation` events. Note: when the `discovery-validator:` block is present but omits the `enabled:` line, the parser conservatively resolves to `false` — only a literal `true` enables the hook. Always set `enabled` explicitly when adding this block. |

**Used by:** `hooks/post-subagent-discovery-validator.mjs`, `scripts/lib/config/discovery-validator.mjs` (`_parseDiscoveryValidator`). See `.claude/rules/parallel-sessions.md` § PSA-006.

## Worker-Pool Dispatch (#415)

Opt-in bounded-concurrency cursor-based agent dispatch. When `enabled: true`, wave-executor uses `runWavePool()` (from `scripts/lib/wave-executor/pool.mjs`), so at most `max-parallel` agents are active at any moment. Projects that omit this block use the default small-batch Agent() dispatch (3–4 calls per message, cumulative up to `agents-per-wave`; large single-message fan-outs are forbidden — see `skills/wave-executor/wave-loop.md § Dispatch Agents`).

All fields live under a top-level `worker-pool` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
worker-pool:
  enabled: false           # opt-in; default false preserves existing behavior
  max-parallel: 4          # cap concurrent workers; defaults to agents-per-wave
  drain-timeout-ms: 10000  # ms to wait for in-flight workers after abort signal
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `worker-pool.enabled` | boolean | `false` | When `false`, the default small-batch Agent() dispatch is used (3–4 calls per message; large single-message fan-outs forbidden). When `true`, dispatches via `runWavePool()` with a bounded cursor. |
| `worker-pool.max-parallel` | integer | value of `agents-per-wave` | Maximum concurrent workers active simultaneously. Falls back to `agents-per-wave` when unset. |
| `worker-pool.drain-timeout-ms` | integer | `10000` | Milliseconds the pool waits for in-flight workers to settle after an abort signal fires before returning partial results. |

## Agent Output Schema Validation (#451)

Opt-in validation of each agent's machine-readable output block against its declared JSON Schema (`output-schema:` frontmatter). When enabled, wave-executor calls `validateAgentOutput()` (from `scripts/lib/agent-output-schema.mjs`) on every agent result and annotates the record with a `schema_status` field. Agents without an `output-schema:` declaration are silently skipped (backward-compatible). Agents with a schema that emit invalid output are flagged according to `enforce`.

All fields live under a top-level `output-schema-validation` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
output-schema-validation:
  enabled: false           # opt-in; default off preserves existing behavior
  enforce: warn            # warn | strict | off
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `output-schema-validation.enabled` | boolean | `false` | Master toggle. When `false`, no schema validation is performed and agent records carry no `schema_status` field. When `true`, validation runs after every agent completes. |
| `output-schema-validation.enforce` | string | `warn` | Violation handling: `warn` logs the violation in `subagents.jsonl` and continues the wave; `strict` surfaces the violation as a wave-blocking finding; `off` disables violation recording entirely (useful when `enabled: true` is needed only for `schema_status` tagging on valid outputs). |

## Environment Awareness (v3.1.0)

Introduced by Epic #157 / issue #166. Lets session-start sense the host (RAM, CPU, SSH, peer sessions) and adapt wave planning accordingly. All fields are opt-in defaults — a project without this block behaves identically to v3.0.0.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `resource-awareness` | boolean | `true` | Master toggle for the env-aware runtime. When `false`, skips Phase 4.5 adaptive wave sizing and the host banner. |
| `enable-host-banner` | boolean | `true` | Whether `hooks/on-session-start.mjs` emits the host + resource banner at the top of every session. Set `false` to silence. |
| `resource-thresholds` | object | see below | Numeric thresholds that drive Phase 4.5 adaptive rules. Unset sub-keys fall back to the single canonical default set (`DEFAULT_RESOURCE_THRESHOLDS` in `scripts/lib/resource-probe/evaluate.mjs`). Sub-keys: `ram-free-min-gb`, `ram-free-critical-gb`, `cpu-load-max-pct`, `concurrent-sessions-warn`, `ssh-no-docker`, `zombie-threshold-min`. |

### resource-thresholds

Sub-key defaults:

```yaml
resource-thresholds:
  ram-free-min-gb: 4            # soft memory signal (see precedence below)
  ram-free-critical-gb: 2       # hard memory signal → coordinator-direct
  cpu-load-max-pct: 90          # soft CPU signal, judged on min(1m, 5m)
  concurrent-sessions-warn: 5   # REPORTED at this many live peer SESSIONS; never a soft signal (#1654)
  ssh-no-docker: true           # when session is over SSH, steer the plan away from Docker-based tests
  zombie-threshold-min: 30      # age (minutes) above which an idle Claude/Node process is a zombie candidate
```

**No single threshold caps a wave (#1089).** A cap requires either one *hard*
signal (→ `critical`, coordinator-direct) or **two independent soft signals**
agreeing (→ `warn`, cap 2). One soft signal alone is reported and acted on by
nobody. Rationale and the measured firing rates are in
[`.claude/rules/host-resources.md`](https://github.com/Kanevry/session-orchestrator/blob/main/.claude/rules/host-resources.md); the full
rule table is in `skills/session-start/phase-4-5-resource-health.md`.

**What the memory thresholds are compared against** is chosen by precedence, not
by configuration: `memory_pressure_pct_free` (macOS, hard `<15%` / soft `<30%`)
outranks `ram_available_gb`, which outranks `ram_free_gb`. The two GB-denominated
keys above therefore apply to *available* RAM on macOS and to `os.freemem()` on
Linux/Windows, where it is accurate. They are never compared against Darwin's
`Pages free`, whose median across 1477 measured session starts was **0.4 GB** on
hosts with 24-128 GB installed — gating on it fired `ram-free-critical-gb` on
84.0% of all starts.

**`concurrent-sessions-warn` counts SESSIONS, not processes.** The live count
comes from the session registry (`detectPeers()` — self excluded,
heartbeat-fresh). Until #1089 it was compared against `claude_processes_count`, a
measured 6x unit error (median processes:sessions = 6.0) that fired the threshold
on 93.6% of starts instead of 4.2%. The 4.2% did not hold: re-measured on
2026-10-17 (#1650), `peer_count >= 5` fired on 67.4% of M4 and 25.7% of M5
starts since 2026-08-24, so the banner icon now follows a start wave instead.
Since #1654 the key is **report-only** in `evaluate()` too: reaching it adds an
`info:` reason but never a soft signal, so it can neither cap a wave alone nor
pair with another signal into a cap (HR-104 — a standing condition is no second
opinion). `/evolve`'s `concurrent-session-pressure` detector no longer reads it
either; it keys on the start-wave field `recent_starts_count`.
When the registry is unreadable the probe
falls back to the process count rescaled by that same factor (equally report-only).

**`zombie-threshold-min`** (default: `30`): When set, the resource probe runs a secondary `ps` pass that counts Claude and Node processes older than this many minutes **and** with CPU% ≤ 1%. These are "zombie candidates" — stale sessions or orphaned workers that still hold RAM. The probe exposes them via `zombie_processes_count` in the snapshot. Since #1089 this is a *soft* signal: it is reported when `zombie_processes_count >= 1` **and** there is a live peer/process context, but on its own it caps nothing — sweeping stale sessions is housekeeping advice, not a reason to shrink a wave. The reason string surfaces the threshold and count so the session-start banner gives actionable context. Set to `0` to disable zombie detection entirely (the field is omitted from the default snapshot when absent from config).

Rationale: originated from the 2026-04-19 incident where 8 parallel Claude sessions on one Mac caused a hard freeze. That hazard is real and the rules still escalate for it — what #1089 changed is that they now recognise it, instead of reporting it on 99.0% of session starts where it was not happening. See Epic #157, Sub-Epic #158, and `.claude/rules/host-resources.md`.

### isolation graduation

The graduated default implements `scripts/lib/wave-sizing.mjs::resolveIsolation`. Per-wave truth table:

| agentCount | sessionType | isolation |
|---|---|---|
| ≤ 2 | any | `none` |
| 3–4 | housekeeping | `none` |
| 3–4 | feature / deep | `worktree` |
| ≥ 5 | any | `worktree` |

**Plan-level override:** session-plan may emit `collision-risk: low | medium | high` alongside each wave spec. `high` forces `worktree` even at ≤2 agents — use it when agents will edit the same files.

**Config-level override:** setting `isolation: worktree` or `isolation: none` in Session Config disables the graduation entirely for every wave.

**File-disjoint invariant (cross-repo confirmed, conf 1.0):** the ≥5-agent
`worktree` graduation is a collision-avoidance default, not a hard rule — when
a wave's file scopes are explicitly disjoint (per session-plan's file-ownership
mapping), `isolation: none` remains the proven default even above 5 agents
(confirmed externally at 5 waves × 6 agents, 0 merge conflicts — matching this
repo's own `waves: 5` / `agents-per-wave: 6` defaults).

**Enforcement auto-promote (#194):** when isolation resolves to `none`, `enforcement: warn` auto-promotes to `strict` for that wave — the scope hook becomes the only barrier once worktrees are absent, so it must be hard. Explicit `enforcement: off` is respected (user opt-out).

Rationale: the verified learning `coordinator-over-worktree-on-shared-files` (confidence 0.75) showed that small waves on partitioned scopes merge cleaner in-place than under worktree isolation. Two consecutive deep sessions (2026-04-20 07:30, 09:00) hit worktree base-ref staleness on ≤2-agent waves — the graduated default eliminates that hot path.

### base-ref freshness (#195)

Independent of isolation choice, wave-executor now persists a per-worktree meta file (`.orchestrator/tmp/worktree-meta/<suffix>.json`) when dispatching with `isolation: worktree`. Before each merge-back, it calls `checkWorktreeBaseRefFresh` (from `scripts/lib/worktree-freshness.mjs`) which returns one of four decisions:

- **pass** — worktree base matches current `main` HEAD; merge-back proceeds.
- **warn** — `main` advanced since worktree creation but drift does not overlap the agent's scope; log and proceed.
- **block** — `main` advanced AND drift files overlap the agent's scope; merge-back is refused. The coordinator reconciles manually or rebases the agent's branch.
- **no-meta** — meta file missing or corrupted; fall back to manual diff review.

This guard converts the manual post-copy `git diff` check (used to rescue the 07:30 and 09:00 regressions) into a coded pre-copy gate. The check is non-blocking on `pass` / `warn` / `no-meta`; only `block` interrupts the wave.

### Heavy-Repo Preflight (HR-003/HR-004, baseline #60)

The two Session Config fields below apply to repos large enough that default parallelism risks resource pressure (HR-001 indicators: checkout > 50 MB, DB surface > 100 tables, prior parallel agent count > 15, build time > 90s, generated artifacts > 200 MB). The parser accepts both fields; their runtime effects and remaining limits are listed below:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `heavy-repo` | boolean | `false` | Marks the repo as heavy per HR-001. When `true`, `scripts/lib/resource-probe/evaluate.mjs` and `scripts/lib/wave-resource-gate.mjs` apply a STATIC preflight ceiling: `recommended_agents_per_wave_cap` / dispatched `agents` are clamped to at most `agents-per-wave`, REGARDLESS of the live resource-probe verdict. When `agents-per-wave` uses the parenthetical override syntax (e.g. `4 (deep: 18)`), the parsed value is an object `{default, <mode>: N}`, not a plain number — both modules resolve that shape to `.default` (no session-mode input is in scope at the gate), so the cap is never silently skipped for overridden repos. More-restrictive-wins: a resource-driven `reduce`/`coordinator-direct` that already computed a tighter number is never loosened by this cap — it only ever lowers, never raises, the dispatched agent count. `validateSessionConfig()` (`scripts/lib/config-schema.mjs`) also emits a warn-level cross-field finding when `heavy-repo: true` and `isolation` is `auto` or `none` — heavy repos should pin `isolation: worktree` (HR-003 anti-pattern). |
| `worktree-cleanup` | string | `default` | One of `default` \| `aggressive`. HR-003 recommends `aggressive` for heavy repos (clean up worktrees immediately after each wave, no cross-wave retention). **Honesty note:** `aggressive` currently behaves identically to `default` at runtime — the parser accepts and returns the value, but the per-wave aggressive sweep into `worktree-cleanup.mjs`/`worktree-sweep.mjs` is a tracked follow-up, not yet implemented. Setting this field today documents intent; it does not yet change wave-executor's cleanup cadence. |

Session-start Phase 4.5 (`skills/session-start/phase-4-5-resource-health.md`) passes `heavy-repo` and `agents-per-wave` through to `evaluate()` and renders `⚠ Heavy-repo mode active — agents-per-wave capped to N (Session Config heavy-repo: true)` when the ceiling actually reduces the recommendation, per HR-004.

The heavy-repo cap applies only on the resource-aware path: it runs inside `applyDecisionRules()`/`evaluate()`, both gated behind `resource-awareness` being enabled (the default). Setting `resource-awareness: false` is a FULL opt-out — it skips the live probe AND bypasses the HR-004 static cap, even when `heavy-repo: true` is also set.

## Planning

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `baseline-ref` | string (git ref) or null | null | Git ref (branch, tag, or SHA) on the baseline GitLab project from which to fetch canonical `.claude/rules/*.md` and `.claude/agents/*.md` during `/bootstrap`. When null, rules arrive via Clank's weekly baseline sync MRs (legacy path). See [baseline-ref](#baseline-ref) below. |
| `baseline-project-id` | string or number | `"52"` | GitLab project ID of the baseline repository. Defaults to `"52"` (`infrastructure/projects-baseline`). Has no effect when `baseline-ref` is unset. See [baseline-project-id](#baseline-project-id) below. |
| `plan-baseline-path` | string | none | Path to projects-baseline directory (e.g., `~/Projects/projects-baseline`). Optional. When absent, `/plan new` (`skills/plan/mode-new.md` Phase 0) and `/bootstrap` fall back to plugin-bundled minimal templates; a configured but broken baseline aborts instead of falling back. `/plan feature` and `/plan retro` run without it. Host-locally resolved through an extended precedence chain — a host can additionally declare per-context `baselines:` entries in `owner.yaml`, matched by directory prefix against the current repo's path (#819); see the Vault Integration § host-local override callout below for the full chain. |
| `plan-default-visibility` | string | `internal` | Default repo visibility for `/plan new`: `internal`, `private`, or `public`. |
| `plan-prd-location` | string | `docs/prd/` | Directory where PRD documents are saved (relative to project root). |
| `plan-retro-location` | string | `docs/retro/` | Directory where retrospective documents are saved (relative to project root). |

### baseline-ref

- **Type:** string (git ref) | null
- **Default:** null
- **Used by:** bootstrap (rules-fetch bridge)

The git ref (branch name, tag, or commit SHA) on the baseline GitLab project from which to fetch canonical `.claude/rules/*.md` and `.claude/agents/*.md` during `/bootstrap`. When set, the rules-fetch bridge runs as a post-scaffold step.

When `null` (the default), rules arrive in the repo via Clank's weekly baseline sync MRs (the legacy path). Setting `baseline-ref: main` short-circuits that delay so a freshly-bootstrapped repo starts with current rules immediately.

Pin to a specific SHA for reproducible bootstraps:
```yaml
baseline-ref: a1b2c3d4
```

Or float on a branch for always-current rules:
```yaml
baseline-ref: main
```

Requires:
- `GITLAB_TOKEN` env var set with read scope on the baseline project
- `GITLAB_HOST` env var set — never the target repo's committed `gitlab-host` Session Config key (the token is sent to this host)
- `scripts/lib/fetch-baseline.mjs` present in the session-orchestrator plugin

If the fetch fails (network error, auth error, missing file), bootstrap continues without aborting — rules will arrive via the legacy Clank sync path. A warning is printed.

See: session-orchestrator issue #110, projects-baseline `docs/REPO-STATUS.md`. <!-- path-check: example -->

### baseline-project-id

- **Type:** string | number
- **Default:** `"52"` (infrastructure/projects-baseline on `<your-gitlab-host>`)
- **Used by:** bootstrap (rules-fetch bridge)

The numeric GitLab project ID of the baseline repository. Defaults to `"52"` which corresponds to `infrastructure/projects-baseline`. Override only when adopting this plugin against a different baseline source.

Used together with `baseline-ref`. Has no effect when `baseline-ref` is unset.

## Vault Sync

Opt-in configuration for the `vault-sync` quality gate at session-end (see `skills/vault-sync/SKILL.md`). The gate validates YAML frontmatter against the canonical `vaultFrontmatterSchema` and flags dangling wiki-links across a markdown knowledge base. Projects without a vault leave these fields unset and are unaffected.

All fields live under a top-level `vault-sync` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
vault-sync:
  enabled: true
  mode: warn
  vault-dir: .
  exclude: [ "**/_MOC.md", "**/_overview.md", "**/README.md" ]
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `vault-sync.enabled` | boolean | `false` | If true, session-end runs the vault-sync validator as part of Phase 2 Quality Gate. When false (or missing), the gate is skipped silently. |
| `vault-sync.mode` | string | `warn` | Gate severity. `strict` (or the older `hard`) makes frontmatter/schema errors a gate error; `/close` then files a carryover issue and goes on. `warn` reports errors in the quality gate report but does not block. `off` bypasses the validator entirely (useful during onboarding when `enabled` is flipped on but the vault is not yet clean). Dangling wiki-links are always warnings regardless of mode. |
| `vault-sync.vault-dir` | string | project root (`$PWD`) | Directory to scan for `.md` files. Passed to the validator via `VAULT_DIR`. Accepts absolute or project-relative paths. |
| `vault-sync.exclude` | list of glob strings | `[]` | File patterns to skip during validation (e.g. `**/_MOC.md`, `**/README.md`, `**/_overview.md`). Legitimate index files that do not carry full note frontmatter should be listed here. Matching files are counted in `excluded_count` but are not validated. Supports `**`, `*`, and `?` wildcards (fnmatch-style). |

## CLAUDE.md Drift Check

Opt-in narrative-drift gate at session-end Phase 2.2 (see `skills/claude-md-drift-check/SKILL.md` for the full spec — the SSOT for check semantics). Ten checks run against top-level repo docs:

1. `path-resolver` — absolute paths in CLAUDE.md / _meta resolve on disk
2. `project-count-sync` — hardcoded `01-projects/` count claims match the actual folder count
3. `issue-reference-freshness` — issue references inside forward-looking sections (What's Next, Backlog, Open Issues, Offene Themen, Todo, Next Steps, Roadmap) are not closed
4. `session-file-existence` — `50-sessions/YYYY-MM-DD-*.md` references exist on disk
5. `command-count` — claimed "N commands" prose matches actual `commands/*.md` count
6. `session-config-parity` — top-level `## Session Config` keys diffed against `docs/session-config-template.md`
7. `vault-dir-parity` — `CLAUDE.md` vs `AGENTS.md` agreement on `vault-integration.vault-dir`
8. `generated-rule-staleness` (WARN-only) — auto-generated rules whose `learning-key` is absent or expired in `learnings.jsonl`
9. `rule-scoping` — `.claude/rules/*.md` `paths:`/`globs:` frontmatter defects, cited-but-missing rule citations, zero-match globs, foreign PascalCase glob tokens
10. `docs-parity` — `docs/components.md` count-claims vs actual on-disk counts, Session Config key parity between `docs/session-config-template.md` and `docs/session-config-reference.md`, and stale legacy metrics-path references (the pre-#217 `.claude`-rooted convention, superseded by `.orchestrator/metrics/`) in the docs tree (three sub-checks a/b/c; issue #780)

Complementary to `vault-sync`: that gate validates frontmatter inside the vault tree; this gate validates narrative claims in top-level docs.

All fields live under a top-level `drift-check` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
drift-check:
  enabled: true
  mode: warn
  include-paths:
    - CLAUDE.md
    - AGENTS.md
    - _meta/**/*.md
  check-path-resolver: true
  check-project-count-sync: true
  check-issue-reference-freshness: true
  check-session-file-existence: true
  check-command-count: true
  check-session-config-parity: true
  check-vault-dir-parity: true
  check-generated-rule-staleness: true
  check-rule-scoping: true
  check-docs-parity: true
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `drift-check.enabled` | boolean | `false` | If true, session-end runs the drift checker as part of Phase 2.2. When false (or missing), the gate is skipped silently. |
| `drift-check.mode` | string | `warn` | Gate severity. `hard` makes the checker exit non-zero on drift; session-end surfaces the errors, creates carryover, and continues. `warn` reports drift in the quality gate report but does not block. `off` bypasses the checker entirely. |
| `drift-check.include-paths` | list of strings | `["CLAUDE.md", "AGENTS.md", "_meta/**/*.md"]` | Files to scan. Supports exact paths and `<dir>/**/*.<ext>` directory-recursive patterns (relative to repo root). |
| `drift-check.check-path-resolver` | boolean | `true` | Enable Check 1 (`path-resolver`): every absolute `/Users/…` path in scope files must resolve via `existsSync`. Code-fence blocks are skipped. |
| `drift-check.check-project-count-sync` | boolean | `true` | Enable Check 2 (`project-count-sync`): hardcoded `(N registered)` / `(N projects)` claims must match the actual `01-projects/*/` count. Auto-skipped if no `01-projects/` directory exists. |
| `drift-check.check-issue-reference-freshness` | boolean | `true` | Enable Check 3 (`issue-reference-freshness`): `#NN` references inside forward-looking sections (What's Next, Backlog, Open Issues, Offene Themen, Todo, Next Steps, Roadmap) must be open per `glab issue view`. Auto-skipped if `glab` is not on PATH or origin repo cannot be detected. |
| `drift-check.check-session-file-existence` | boolean | `true` | Enable Check 4 (`session-file-existence`): every `50-sessions/YYYY-MM-DD-*.md` reference must exist on disk at `<vault>/50-sessions/<file>`. |
| `drift-check.check-command-count` | boolean | `true` | Enable Check 5 (`command-count`): claimed "N commands" prose must match the actual count of `*.md` files directly inside `commands/` (non-recursive). Auto-skipped if no `commands/` directory exists. |
| `drift-check.check-session-config-parity` | boolean | `true` | Enable Check 6 (`session-config-parity`): every top-level key under `## Session Config` in the canonical template (`docs/session-config-template.md`) must also be present in the resolved local instruction file. Missing keys are errors. |
| `drift-check.check-vault-dir-parity` | boolean | `true` | Enable Check 7 (`vault-dir-parity`): when both `CLAUDE.md` and `AGENTS.md` exist, their `vault-integration.vault-dir` values must agree. Skipped when only one instruction file is present. |
| `drift-check.check-generated-rule-staleness` | boolean | `true` | Enable Check 8 (`generated-rule-staleness`, WARN-only): every `.claude/rules/*.md` file with `auto-generated: true` frontmatter must carry a `learning-key` that resolves to a non-expired entry in `.orchestrator/metrics/learnings.jsonl`. Never blocks — this check only ever produces warnings. |
| `drift-check.check-rule-scoping` | boolean | `true` | Enable Check 9 (`rule-scoping`): validates `.claude/rules/*.md` frontmatter against the `rule-loader.mjs` activation contract — a top-level `paths:` key (error), cited-but-missing rule citations in `CLAUDE.md`/`AGENTS.md`/`## See Also` footers (error), zero-match `globs:` patterns (warn), and foreign PascalCase glob tokens (warn). Skipped silently when `.claude/rules/` is absent. |
| `drift-check.check-docs-parity` | boolean | `true` | Enable Check 10 (`docs-parity`): three sub-checks over the public docs surface, all reported under the single `docs-parity` check id — **(a)** `docs/components.md`'s own heading counts vs the same on-disk derivation Check 5's surface-count family uses; **(b)** top-level Session Config keys documented in `docs/session-config-template.md` (opt-in baseline) vs `docs/session-config-reference.md` (a key counts as documented when it appears in a `yaml` fence, a heading, or the first cell of a table row); **(c)** stale legacy metrics-path references (the old `.claude`-rooted convention, superseded by `.orchestrator/metrics/`) in root `docs/*.md` / `docs/examples/*.md`. Skipped silently when `docs/components.md` is absent, or explicitly via `--skip-docs-parity`. Issue #780. |

## Vault Integration

Opt-in configuration for the `vault-mirror` auto-sync that writes learnings and session summaries into the Meta-Vault after each session (see `scripts/vault-mirror.mjs`). When enabled, the session-end skill invokes the mirror script after writing JSONL metrics, and the evolve skill mirrors new learnings after each learning atomic-rewrite. Projects without a vault leave these fields unset and are unaffected.

All fields live under a top-level `vault-integration` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
vault-integration:
  enabled: true
  vault-dir: ~/Projects/vault
  mode: warn
  vault-name:                # optional (#660) — per-project vault namespace override
```

> **Host-local override (#653; extended #819, agents/vault#319, #1448).** `vault-dir` resolves host-locally with precedence: env-var (`SO_VAULT_DIR`) > `owner.yaml` `vault-dirs:` directory-prefix match against cwd > `owner.yaml` `paths.vault-dir` > the committed default. `plan-baseline-path` resolves the same way: `SO_BASELINE_PATH` env > `owner.yaml` `baselines:` directory-prefix match against cwd > `owner.yaml` `paths.baseline-path` (legacy scalar) > the committed default. The match tier exists because one host-wide `paths.vault-dir` otherwise redirects EVERY repo on the host into one vault, including a repo whose own vault lives elsewhere on that host. First match wins, so list the more specific prefix first:
>
> ```yaml
> # ~/.config/session-orchestrator/owner.yaml
> paths:
>   vault-dir: ~/Projects/work/vault               # host-wide default
> vault-dirs:
>   - path: ~/Projects/private-world/vault         # used for any cwd under the prefix
>     match: { path-prefix: ~/Projects/private-world/ }
> ```
>
> A leading `~` is expanded to the home directory: `path-prefix` when matching, and the `path` / `paths.vault-dir` value the two owner.yaml tiers return (`match`, `owner`). The `env` and `committed` tiers pass through unexpanded; `scripts/vault-mirror.mjs` expands its `--vault-dir` at entry, so a `~/…` from any tier reaches the vault rather than `<cwd>/~/…`.
>
> `projects-root` (#1562) — the cross-repo confinement and scan root — resolves through the same layer but has no committed tier: `SO_PROJECTS_ROOT` env > `owner.yaml` `paths.projects-root` > `~/Projects` (env `CROSS_REPO_CONFINEMENT_ROOT`, test-only, outranks all three). A leading `~` is expanded; a relative value is ignored with a WARN. Resolver: `getConfinementRoot()` in `scripts/lib/config/cross-repo.mjs`; see § `cross-repo.projects` block form.
>
> `load-worktree` (#2338) — the path the plugin marketplace source points at, since #2346 a symlink to a per-tag worktree under `<path>.tags/` — has no committed tier either: `--path` flag > `SO_LOAD_WORKTREE` env > `owner.yaml` `paths.load-worktree`; unset means nothing is advanced. A leading `~` is expanded. Resolver: `resolveLoadWorktreePath()` in `scripts/lib/load-worktree.mjs`; usage: `skills/npm-publish/SKILL.md` § Advance the load worktree.
>
> `quota-file` (#2485) — the quota state file an external operator tool writes — has no committed tier: `SO_QUOTA_FILE` env > `owner.yaml` `paths.quota-file`; unset means every role routes as today. A leading `~` is expanded; a relative value is never read and named once per session, in the session-start banner or on stderr. With a file set, the session start shows one quota line (silenced with `enable-host-banner: false`). The file is only read (schema, age limit, routing rules: `scripts/lib/wave-executor/quota-routing.mjs`); usage: `skills/wave-executor/references/wave-loop-dispatch.md` § Agent-Type Resolution, Quota routing first.
>
> The parsed config reports which tier won as `vault-integration.vault-dir-source` (`env`, `match`, `owner`, `committed`). This keeps maintainer-specific absolute paths out of version control. Resolvers: `scripts/lib/config.mjs` (`resolveVaultDir`, exported; `scripts/vault-backfill.mjs` resolves its stub root through it, #1094), `scripts/lib/config/host-paths.mjs` (`resolveHostPath`, used for `plan-baseline-path`) and `scripts/lib/named-baseline-resolver.mjs` (the `baselines:` / `vault-dirs:` match tier).
>
> **Fake-repoRoot trap (moved from CLAUDE.md Critical Gotchas, 2026-09-25).** A throwaway invocation of a vault writer (`mirrorNarrative()`, `vault-mirror.mjs`, the board writer) with a synthetic `repoRoot` does **not** land in a sandbox — the fake repo path only fakes the SOURCE, never the DESTINATION. A reviewer in this repo walked into exactly that.
> Export `SO_VAULT_DIR=<tmpdir>` before ANY manual invocation of vault-writing code. <!-- consistency:exempt:runtime-only -->
>
> **Host-local switch (#1448).** A host can switch the integration off or soften it without touching the committed file, e.g. a host with no vault clone, where `vault-mirror.mjs` would otherwise exit 2 (`missing-vault-dir`) and a `strict` repo would block `/close`. Precedence: env `SO_VAULT_INTEGRATION=off|warn|strict` > `owner.yaml` `vault-integration: { enabled: false }` or `vault-integration: { mode: off|warn|strict }` > the committed block. The host may only LOWER the committed level (`strict` → `warn` → `off`); `enabled: true` or a stronger mode is ignored, so a host can never mirror a repo that did not opt in. An invalid `owner.yaml` `vault-integration:` section is dropped on its own (the rest of `owner.yaml` stays in force). When the host lowered the level, `vault-integration.host-override` names the tier (`env:SO_VAULT_INTEGRATION` or `owner.yaml`), otherwise it is `null`; session-end then prints `vault-mirror: bewusst aus auf diesem Host (<tier>)` instead of failing.

> **`SO_CONFIG_HOME` — the host-private config directory itself.** A sibling override, one layer below `owner.yaml`'s own contents rather than a key inside it: `scripts/lib/config/private-config-dir.mjs` (`resolvePrivateConfigDir()`) is THE resolver (#1223) for the directory holding `owner.yaml`, `host-private.json`, and the host-alias ledger (`SO_HOST_ALIASES_FILE`) — `scripts/lib/host-identity.mjs`'s `_privateDir()` delegates to it — with precedence env-var (`SO_CONFIG_HOME`, names the private dir ITSELF) > `XDG_CONFIG_HOME` (names its PARENT) > the homedir default `~/.config/session-orchestrator`. Both env vars are read with `.trim() || fallback`, not a bare `||` (`.claude/rules/development.md` § Error Handling env-var-fallback-whitespace trap).

> **Parser accepts three key-line renderings (#823).** The `vault-integration:` key line is recognized in plain form (`vault-integration:`), dash-bullet form (`- vault-integration:`), and bold-bullet form (`- **vault-integration:**`) — each paired with either the inline-object shape (`{ enabled: true, ... }` on the same line) or the indented block shape shown above. Parser: `scripts/lib/config/vault-integration.mjs` (`_parseVaultIntegration`).

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `vault-integration.enabled` | boolean | `false` | If true, session-end and evolve skills invoke `vault-mirror.mjs` to sync learnings and sessions into the vault. When false (or missing), mirroring is skipped silently. |
| `vault-integration.vault-dir` | string or null | `null` | Absolute path to the vault repository. Host-local tiers override it (see the note above). If it is still empty after them, only the bash snippet in session-end and evolve falls back to the `$VAULT_DIR` env variable. Required when `enabled` is true. |
| `vault-integration.mode` | string | `warn` | Mirror error handling. `strict` blocks session close if the mirror exits non-zero. `warn` reports errors but does not block. `off` bypasses mirror invocation entirely (useful when transitioning). |
| `vault-integration.vault-name` | string or null | `null` | Optional override for the per-project vault namespace segment (#660). When set (or via CLI `--vault-name`), vault writes go to `40-learnings/<vault-name>/` and `50-sessions/<vault-name>/`, sanitised to a kebab slug. When null/absent, the namespace is derived from the git origin via `deriveRepo()`. Owner-privacy leaks (personal home path / private slug / personal name) are redacted to `redacted-repo`. NOT a filesystem path → NOT host-path-resolved. **Coverage gap:** portfolio board rows are NOT yet namespace-aware — the override only reaches `40-learnings/`, `50-sessions/`, and the per-repo narrative mirror (`narrative-mirror.mjs`, #832 item 2); tracked separately in #832. Resolver: `scripts/lib/vault-mirror/namespace.mjs` (`resolveRepoNamespace`). |
| `vault-integration.gitlab-groups` | string[] or null | `null` | List of GitLab group paths to scan for repos missing `.vault.yaml`. Parsed by `_parseVaultIntegration` (`scripts/lib/config/vault-integration.mjs`) and consumed by `scripts/vault-backfill.mjs`. Accepts a comma string, `[a, b]`, or a YAML block list; in the inline-object form more than one group needs `[a, b]`; an empty list is `null`. YAML semantics: `null`, `~` and an empty value mean unset (as a list element too, where they are dropped), and each element loses one pair of matching quotes — `["a"]` is the group `a`, and only a quoted `"null"` element is a group named `null`. Also consumed by the `/plan retro` vault-backfill sub-mode (`skills/plan/mode-retro.md` Phase 1.6 Step 1). When null/unset and neither `--groups` nor `--yes` is passed, the backfill CLI exits 1 with `no GitLab groups specified — pass --groups <CSV> or set vault-integration.gitlab-groups in CLAUDE.md`. |
| `vault-integration.briefing-search` | boolean | `false` | Opt-in (#2169). When `true`, session-start Phase 6.6.1 runs `scripts/print-vault-pointers.mjs` once with the session topic: one ranked search over the vault (`vault-search` on PATH, else `python3 <vault-dir>/scripts/retrieval/vault_search.py`, where `vault-dir` is the host-locally resolved value above), with a hard 5 s limit, and puts at most 5 pointers in at most 600 characters into the coordinator's briefing, labelled as candidates. The topic reaches the command as one argv element (letters, digits, spaces and hyphens only, at most 120 characters). Every failure (command missing, exit 1 or 2, timeout, malformed output) prints nothing and the start continues. Each shown block writes `orchestrator.vault.pointers_shown` with the shown paths. Strict boolean: any value other than `true`/`false` keeps the default. When `vault-dir` resolves to a directory, the command runs with `VAULT_ROOT=<vault-dir>` and the block header names that root. Independent of the committed `enabled`, so the PATH command works without a `vault-dir`; a host that lowers the integration to `off` (`SO_VAULT_INTEGRATION=off`, owner.yaml) runs no search. With the key unset no search runs. |

### Learnings store role (host-local, #1516, #1754)

The role is resolved **per store** from host-local settings, not Session Config. For versioned learnings synced between hosts, only the writer may rewrite `.orchestrator/metrics/learnings.jsonl` wholesale. On the replica host, list just the synced repo roots in `owner.yaml` `learnings.inbox-repos`; other repos keep `learnings.store-role` (default `writer`):

```yaml
learnings:
  inbox-repos:
    - ~/Projects/vault
```

Precedence: non-empty, trimmed env `SO_LEARNINGS_STORE_ROLE=writer|inbox` > store inside a listed `inbox-repos` root → `inbox` > `learnings.store-role` > `writer`. Each entry must have no leading or trailing whitespace and be an absolute repo-root path or start with `~/`, expanded against `HOME` (otherwise the OS home directory). Matching resolves symlinks of the deepest existing ancestor, including when the store does not exist yet, and follows the filesystem’s own spelling for existing components via `realpathSync.native` (on case-insensitive filesystems those existing components match regardless of case); components that do not exist yet retain their written spelling and compare exactly. Read and write paths pass their store path to `resolveStoreRole({ storePath })` in `scripts/lib/learnings/store-role.mjs`; a call without a path sees only the host-wide role. A linked worktree has a different path and needs its own entry; revisit when a vault worktree on the replica host writes learnings.

**Limit:** a repo that lives only on this host still freezes if listed as inbox (or covered by host-wide `inbox`) with no writer elsewhere: sweeps, pruning and confidence updates never land, and new learnings pile up in `learnings-inbox.jsonl`. Leave such repos out of the list with a host-wide `writer` default, or run a one-shot override, e.g. `SO_LEARNINGS_STORE_ROLE=writer node scripts/sweep-expired-learnings.mjs --apply`; the override ingests the inbox records on that run.

**Fail-closed:** absent settings (including an empty `learnings:` or no `store-role`) mean `writer` outside listed roots. A non-empty env value other than `writer`/`inbox`, an unreadable owner.yaml, or a `learnings` section that fails validation in any YAML form resolves to `invalid`, never a fallback to `writer`. Unknown keys, an invalid `store-role`, a non-list `inbox-repos`, or any empty, non-string, relative or NUL/CR/LF-containing entry invalidate the whole section for every store (a null `inbox-repos` is treated as absent); the env override still takes precedence. Unparseable YAML or a missing parser also fails closed when the file names `learnings`. With an invalid role every write path for the canonical store refuses and writes nothing: `appendLearning()`, `rewriteLearnings()` (not on `dryRun`), and the applies of the expiry sweep, `pruneLearnings()` and `dropMalformedLines()` throw `LearningsStoreRoleError` before any lock, archive append or rewrite; `apply-session-learnings.mjs --apply` exits 4, `export-hw-learnings.mjs --promote` exits 1, `run-migrate-v2-cross-repo.mjs --apply` exits 4 (repos reported `status: 'refused-store-role-invalid'`), and `migrate-legacy-learnings.sh` exits 4 (`{"status":"refused_store_role_invalid"}`, also when `node` cannot resolve the role). Readers keep working. Ceiling: when YAML cannot be parsed or the parser is unavailable, the raw-text fallback may miss indented/flow mappings and escaped keys, which can still resolve to `writer`.

- **`writer`** (default): unchanged behaviour. A rewrite of the live store also takes in the inbox records it carries, and an expiry sweep or prune archives inbox records directly; the writer appends one `{id, ingested_at}` receipt line per record it ingested or archived to `learnings-inbox-ingested.jsonl`. The archive itself is not synced between hosts, so the receipt is what keeps an archived record hidden on the inbox host.
- **`inbox`**: this live store is never written on this host. New learnings are appended to `learnings-inbox.jsonl` beside it. Readers (`readLearnings()`, the session-start banner, the learnings index, the dialectic deriver and the auto-dialectic signal count) show the live records plus every inbox record that is not live, archived or receipted. `backfill-learnings-from-vault.mjs` counts an id found in the inbox as present (`found_in: inbox`): on an inbox host every inbox id, so a second `--apply` there appends nothing; on any other host only a visible one (not receipted, not archived), so a record that was ingested and then lost from the live store is still restored. Two readers deliberately read only the live store (#1685): `vault-mirror.mjs` (an inbox record gets its vault note on the first mirror run after ingest) and the rule-expiry sweep (an inbox-only learning-id resolves as absent: a consolidated pair stays kept, a single-entry rule falls back to its own `expires-at`).
- Writes that only make sense on the writer refuse for inbox stores: the expiry sweep and `pruneLearnings()` archive nothing (result field `skipped: 'store-role-inbox'`; the prune still appends new ids to the inbox; session-end 3.6.4 returns `{ran: false, reason: 'store-role-inbox'}` without `orchestrator.learnings.sweep_applied`, and `sweep-expired-learnings.mjs` emits no `orchestrator.evolve.completed` and ends its human line with `skipped=store-role-inbox`), `dropMalformedLines()` writes nothing, `export-hw-learnings.mjs --promote` exits 1, `run-migrate-v2-cross-repo.mjs --apply` reports inbox repos as `refused-store-role` and exits 3 while applying writer repos in the same run (I/O errors take precedence, exit 2); `migrate-legacy-learnings.sh` resolves its own canonical store and exits 3 for inbox.
- **Sync:** both inbox files are append-only, so the consumer's `.gitattributes` needs `merge=union` for them:

  ```
  .orchestrator/metrics/learnings-inbox.jsonl merge=union
  .orchestrator/metrics/learnings-inbox-ingested.jsonl merge=union
  ```

- **Ceilings:** an inbox host drops confidence updates, decay and sweeps of existing learnings; only records with a new id reach the writer. The inbox file is never truncated; records already ingested or archived stay in it and are hidden by their receipts.

### Environment override: `VAULT_MIRROR_CANONICAL_SUFFIX`

`vault-mirror.mjs` refuses to mirror into any directory whose `git remote get-url origin` does not end with a canonical-vault path suffix — a network-of-trust guard (#600 D2) that stops notes from silently accumulating in a wrong or typo'd vault location. A non-matching suffix fails the **whole run** (`process.exit(2)`), not a per-entry skip — mirroring even one note into the wrong place is the bug it prevents.

| Variable | Type | Default | Description |
|----------|------|---------|-------------|
| `VAULT_MIRROR_CANONICAL_SUFFIX` | env-var (string) | `/agents/vault` | Tightens the guard from the host-agnostic default (`/agents/vault`, suffix-only — matches that tail on **any** host) to a **host-qualified** match for high-threat / multi-host environments. Example: `VAULT_MIRROR_CANONICAL_SUFFIX=gitlab.mycompany.com/agents/vault`. Whitespace-only values fall back to the default. |

This is an **environment variable only — not a Session Config key** (intentional: a host-qualified suffix embeds an operator-specific hostname, which must never be committed into a public `CLAUDE.md` / `AGENTS.md`). Set it in your shell profile or CI secret store. The sibling `VAULT_MIRROR_SKIP_CANONICAL_CHECK` is an internal test-only escape hatch and is intentionally **not** an operator flag.

## Vault Mirror Quality (#504)

Opt-in quality thresholds applied by `scripts/vault-mirror.mjs` before mirroring a learning or session note to the Meta-Vault. Notes that fail the thresholds are skipped silently (not an error). PRD F1.2.

All fields live under a top-level `vault-mirror` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
vault-mirror:
  quality:
    min-narrative-chars: 400
    min-confidence: 0.5
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `vault-mirror.quality.min-narrative-chars` | integer | `400` | Minimum free text (characters in the session record's `notes` / `narrative` / `summary`) before a session gets its own vault note (#1513). Below it the session becomes one row in `50-sessions/<repo>/_rollup-YYYY-MM.md`; `0` disables the gate. Learnings are not gated by length. Bounds: integer ≥ 0. Out-of-range values silently fall back to the default. PRD F1.2 / issue #504, narrative semantics #1513. |
| `vault-mirror.quality.min-confidence` | float | `0.5` | Minimum learning confidence (0.0..1.0) before a learning note is mirrored. Confidence is read from the source learning record. Notes below this threshold are skipped. Set to `0.0` to mirror every learning regardless of confidence. Bounds: `0.0 ≤ value ≤ 1.0`. Out-of-range values silently fall back to the default. PRD F1.2 / issue #504. |

**Used by:** `scripts/vault-mirror.mjs`.

## Memory Banner (#505)

Session-start Phase 6.7 summarizes memory and recent learning activity. Its own ranking uses up to five learnings and respects the decay settings. The banner can still show learning text when `learnings-surface-top-n` is `0`. Set `memory.banner.enabled` to `false` to silence it.

All fields live under a top-level `memory` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
memory:
  banner:
    enabled: true                # default true; set false to silence the session-start memory banner
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `memory.banner.enabled` | boolean | `true` | Controls the Phase 6.7 banner when persistence is enabled. Disabling the banner leaves memory loading and Project Intelligence unchanged. |

**Used by:** `scripts/lib/memory-banner.mjs`, `scripts/lib/config/memory.mjs`.

## Memory Proposals (#501)

Opt-out configuration for the agent-writable memory tool. During a wave, an agent may queue a learning proposal via the `memory.propose` CLI. At session-end Phase 3.6.3, the coordinator surfaces every queued proposal to the operator via `AskUserQuestion` for accept / reject / edit. Only accepted proposals are persisted to `.orchestrator/metrics/learnings.jsonl` with a `_provenance: agent-proposed@<wave-id>` tag — an audit trail of the wave that generated the learning; the agent name is not persisted (see `--type` below). PRD F2.1 / issue #501.

This is a Hermes-style memory-write API **without** Hermes' overwrites-manual-edits critique: the operator confirmation is mandatory and there is no silent overwrite path. Three safety layers keep the surface conservative:

1. **Quota per wave** — `quota-per-wave` (default `5`) caps how many proposals ONE WAVE may queue, all of its agents together — not each agent: the store counts a wave's records by `wave_id` only (`scripts/lib/memory-proposals/store.mjs`). In a wave of N agents the 6th proposal of the wave exits `1` regardless of which agent sends it, so one agent that proposes five times uses up the quota for every sibling. Excess proposals exit `1` and the call-site logs the rejection.
2. **Confidence floor** — `confidence-floor` (default `0.5`) rejects low-confidence proposals before they reach the operator (exit `2`). Tuned so a learning is only proposed when the agent is at least 50% sure of the insight.
3. **AUQ confirm-or-discard** — the session-end phase never auto-persists. Every proposal is `AskUserQuestion`-gated; the operator can accept, reject, or edit before commit.

All fields live under the top-level `memory` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), nested as a sibling of `memory.banner`:

```yaml
memory:
  proposals:
    enabled: true                # default true; opt-out master toggle for the memory.propose feature
    quota-per-wave: 5            # max proposals per wave, all agents together (exit 1 on overflow)
    confidence-floor: 0.5        # proposals below this confidence are rejected (exit 2)
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `memory.proposals.enabled` | boolean | `true` | Master toggle for the entire memory-proposals feature. When `false`, the `memory.propose` CLI exits `3` (rejected-wrong-context) for every call and session-end Phase 3.6.3 is skipped. When `true`, agents may queue proposals during waves and the coordinator surfaces them at session-end. PRD F2.1 / issue #501. |
| `memory.proposals.quota-per-wave` | integer | `5` | Maximum number of proposals a wave can queue, counted across ALL of its agents (the store counts records by `wave_id` only). The 6th proposal of a wave exits `1` (quota-exceeded) whichever agent sends it — in a wave of N agents, the first five proposals of the wave win. Bounds: integer ≥ 0. Set to `0` to disable proposals from agents without disabling the feature entirely (operator can still propose). |
| `memory.proposals.confidence-floor` | float | `0.5` | Minimum confidence (0.0..1.0) required for a proposal to be queued. Proposals with `--confidence < confidence-floor` exit `2` (rejected-low-confidence) before reaching the operator. Bounds: `0.0 ≤ value ≤ 1.0`. Set to `0.0` to accept any confidence (operator filters at AUQ time). |

### Agent CLI invocation

Agents call the CLI with five required flags **and must set `SO_WAVE_AGENT=1`** in the environment:

```bash
SO_WAVE_AGENT=1 node scripts/memory-propose.mjs \
  --type workflow-pattern \
  --subject "vault-mirror BATS test ordering" \
  --insight "BATS test files must be sourced before harness fixtures load the fnmatch shim." \
  --evidence "tests/vault-mirror/harness.bats:23 fails when shim loads after assertion bindings." \
  --confidence 0.85
```

**Wave-executor dispatch**: the Memory Proposal block in `skills/wave-executor/references/wave-loop-preflight.md` gives every dispatched agent the command with the `SO_WAVE_AGENT=1` prefix, and the agent runs it that way; no process sets the variable (#2479). Direct CLI invocation from the coordinator thread or outside a wave-executor agent context will exit `3` (`rejected-wrong-context`) because the env-var is absent. This is intentional — the guard prevents accidental coordinator-context invocations. Use `/evolve` instead when proposing learnings from the coordinator level (#543 H3).

**`--dry-run` flag (#741.3)**: pass `--dry-run` to validate a proposal (argv parsing + schema shape) without writing to `proposals.jsonl`. Under `--dry-run`, the wrong-context gates above (STATE.md active-check, `SO_WAVE_AGENT`, current-wave presence) are all bypassed — a dry-run never reaches the write step, so their protective purpose is moot, and bypassing them is what makes the flag safely runnable from coordinator context (e.g. for manual CLI verification) without first faking a wave-agent environment:

```bash
node scripts/memory-propose.mjs \
  --type workflow-pattern \
  --subject "vault-mirror BATS test ordering" \
  --insight "BATS test files must be sourced before harness fixtures load the fnmatch shim." \
  --evidence "tests/vault-mirror/harness.bats:23 fails when shim loads after assertion bindings." \
  --confidence 0.85 \
  --dry-run
```

A successful dry-run exits `0` with stdout status `dry-run-ok` (see updated exit-codes table below) and never appends to `proposals.jsonl`.

`--type` accepts one of the `PROPOSAL_TYPES` enum values (the agent-writable subset of the learnings schema): `mode-selector-accuracy`, `hardware-pattern`, `fragile-file`, `effective-sizing`, `recurring-issue`, `workflow-pattern`, `proven-pattern`, `anti-pattern`, `autopilot-effectiveness`, `domain-regression`, `convention`, `architecture-pattern`, `design-pattern`. Analyzer-only learning types such as `autonomy-verdict` are intentionally excluded because their evidence gates are enforced by `/evolve` analyzers, not by agent proposals. Strings with embedded quotes must be shell-escaped per usual conventions. The CLI appends one JSONL line to `.orchestrator/metrics/proposals.jsonl` (atomic via O_APPEND under the `.orchestrator/metrics/proposals-write.lock` mutex) and updates a per-wave summary at `.orchestrator/metrics/proposals-summary-<wave-id>.json` (counters: queued / dropped / below_floor / fs_error). A proposal the quota rejects (`dropped`) is not discarded: its full record is appended to `.orchestrator/metrics/proposals-overflow.jsonl` under the same lock — never counted against the quota, not read by the collector, not cleared at wave end (#1027); if that append fails the CLI exits `4` instead of `1`. The coordinator surfaces both files at session-end Phase 3.6.3 to render the AUQ multiSelect; approved entries promote into `.orchestrator/metrics/learnings.jsonl` with `_provenance: agent-proposed@<wave-id>`; rejected entries archive to `.orchestrator/proposals.rejected.log`. Privacy: `proposed_by_agent` is captured in the audit hook (`events.jsonl`) only and is stripped before promotion to learnings.jsonl.

### Exit codes

| Exit code | stdout `status` | Meaning | Triggered by |
|-----------|-----------------|---------|--------------|
| `0` | `queued` | Queued | Proposal accepted into the per-wave staging directory; awaits operator confirmation at session-end Phase 3.6.3. |
| `0` | `dry-run-ok` | Validated, not written | `--dry-run` was passed and the proposal (argv + schema) validated successfully. No write to `proposals.jsonl` occurs; the wrong-context gates are bypassed under this flag (#741.3). |
| `1` | `quota-exceeded` | Rejected — quota exceeded | This wave has already queued `quota-per-wave` proposals, from any of its agents. Every further call in this wave fails, whichever agent makes it, until the next wave. Not applicable under `--dry-run` (gate bypassed). |
| `2` | `rejected-low-confidence` | Rejected — low confidence | `--confidence` argument is below `confidence-floor`. Tighten the insight or raise the confidence (operator can still tune the floor). |
| `3` | `rejected-wrong-context` | Rejected — wrong context | Feature disabled (`enabled: false`), STATE.md not active, or `SO_WAVE_AGENT != "1"` (call originated outside a wave-executor agent context). Not applicable under `--dry-run` (gate bypassed). |
| `4` | `error` | Arg error | Missing or malformed flag — invalid `--type`, empty `--subject`, non-numeric `--confidence`. The CLI prints a one-line usage message on stderr. |

The call-site (agent prompt) is expected to handle exit codes `1`, `2`, `3` gracefully — they are anticipated outcomes, not errors. Only exit code `4` indicates a bug in the agent's invocation. `dry-run-ok` (exit `0`) is a distinct success status from `queued` (also exit `0`) — callers that branch on stdout `status` (not just exit code) must match the exact string to distinguish "validated only" from "queued for review".

### Where it fits in the lifecycle

Memory proposals are one of five Epic #498 Phase 2 features that share the same memory-lifecycle picture. The full set:

- **F2.1 / #501 — Memory Proposals** (this section): agents queue learnings during waves; operator confirms at session-end.
- **F2.2 / #502 — Auto-Dream**: session-end auto-dispatches `/memory-cleanup` after every N sessions when memory-file count exceeds `memory-cleanup-soft-limit`.
- **F2.3 / #505 — Memory Banner** (sibling block above): session-start surfaces top learnings at the start of every session.
- **F2.4 / #503 — Peer Cards**: USER.md/AGENT.md curated profiles update from session evidence (operator-driven).
- **F2.5 / #506 — Dialectic-Deriver**: session-end auto-proposes peer-card edits via the dialectic critique loop.

Together: F2.1 captures fresh insight mid-flight, F2.2 consolidates old insight at scale, F2.3 surfaces it at the start, F2.4/F2.5 distill it into the durable peer-card profiles.

**Used by:** `scripts/lib/memory-proposals/{schema,store,collector,sink}.mjs`, `scripts/memory-propose.mjs`, `docs/memory-proposal-flow.md`, `hooks/pre-bash-memory-propose-audit.mjs`, `skills/session-end/SKILL.md` Phase 3.6.3.

**Cross-reference:** issue #501, PRD F2.1 in the Learning-Memory Modernization PRD; issue #741.3 (`--dry-run` flag + `dry-run-ok` status). Sibling features: `memory.banner` (above, F2.3 / #505), `dialectic.cadence` (F2.5 / #506), Auto-Dream (F2.2 / #502, surfaced via `memory-cleanup-soft-limit`).

## Auto-Dream Proposal Filter (#566)

Collect-emit confidence floor for memory proposals. Applied by `collectProposals()` (`scripts/lib/memory-proposals/collector.mjs`) at session-end Phase 3.6.3, immediately before the operator AUQ that promotes/rejects queued proposals. This is a **second** confidence gate above the write-time `memory.proposals.confidence-floor` (default `0.5`) enforced by `scripts/memory-propose.mjs`: the per-record write-floor runs first when an agent calls the CLI; the collect-emit floor here filters what surfaces to the operator's AUQ at session-end.

The two floors are additive — a proposal queued by an agent at confidence `0.6` will pass the default write-floor of `0.5` and be appended to `proposals.jsonl`, but if `auto-dream.min-confidence: 0.7` is set in Session Config, it is dropped from the queue at collect-emit time and never surfaces to the operator. The per-wave summaries in `stats` reflect the full intake (pre-filter) so audit trails remain accurate; only the AUQ-visible queue is filtered.

All fields live under a top-level `auto-dream` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
auto-dream:
  min-confidence: 0.5
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `auto-dream.min-confidence` | float | `0.5` | Minimum confidence (0.0..1.0) for a queued proposal to surface in the session-end AUQ. Records with `record.confidence < min-confidence` are dropped from the returned queue (but counted in stats). Set to `0.0` to surface every proposal regardless of confidence. Set to `1.0` to surface only fully-confident records. Bounds: `0.0 ≤ value ≤ 1.0`. Out-of-range values silently fall back to the default. Second confidence gate applied to memory-proposals at session-end Phase 3.6.3 collect-emit (above the write-time `memory.proposals.confidence-floor`). Issue #566. |

**Used by:** `scripts/lib/config/auto-dream.mjs` (parser), `scripts/lib/memory-proposals/collector.mjs` (filter applied inside `collectProposals()`), `skills/session-end/SKILL.md` Phase 3.6.3.

**Cross-reference:** issue #566. Sibling feature: `memory.proposals.confidence-floor` (above, F2.1 / #501 — the write-time floor that runs first).

## Cold Start (#500)

Opt-out configuration for the cold-start detector. The detector nudges the operator at session-start when sessions go silent — no commits, no learnings, long wall-clock idle. PRD F1.3.

All fields live under a top-level `cold-start` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
cold-start:
  enabled: true
  nudge-after-hours: 1
  silence-after-sessions: 1
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `cold-start.enabled` | boolean | `true` | Master toggle for the cold-start detector. When `false`, the detector is skipped entirely — no nudges fire and no idle-time tracking is performed. Defaults to `true` so the feature is opt-out rather than opt-in. PRD F1.3 / issue #500. |
| `cold-start.nudge-after-hours` | integer | `1` | Hours of wall-clock idle (since the last session-end) before the cold-start detector fires a nudge at session-start. Set to a higher value (e.g. `24`) to silence transient idle pings on a busy host. Set to `0` to disable the wall-clock check (only the silence-after-sessions check applies). Bounds: integer ≥ 0. PRD F1.3 / issue #500. |
| `cold-start.silence-after-sessions` | integer | `1` | Number of consecutive silent sessions (no commits, no learnings, no vault mirror writes) before the cold-start detector fires a nudge. A session counts as silent when both commits and learnings are zero. Set to `0` to disable the silence-count check. Bounds: integer ≥ 0. PRD F1.3 / issue #500. |

**Used by:** `scripts/lib/cold-start-detector.mjs`.

## Handover Alignment Gate (#769)

Opt-out configuration for the interactive Handover-Alignment-Gate in `/close`. The gate surfaces open questions before carryover issues are filed, giving the operator a chance to align on scope/expectations before the session's incomplete work is handed off. Fail-open: the gate is skipped entirely when disabled, when running headless, or under `/autopilot`.

All fields live under a top-level `handover-gate` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
handover-gate:
  enabled: true
  max-open-questions: 3
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `handover-gate.enabled` | boolean | `true` | Master toggle for the Handover-Alignment-Gate. When `false`, the gate is skipped entirely — `/close` proceeds straight to carryover filing with no interactive triage step. Fail-open: also skipped automatically when running headless or under `/autopilot`, regardless of this value. Issue #769. |
| `handover-gate.max-open-questions` | integer | `3` | Maximum number of open questions surfaced in the gate's triage AUQ. Bounds: integer ≥ 0. `0` means no questions are surfaced — the channel stays active (the gate still runs) but presents nothing to triage. Issue #769. |

**Used by:** `scripts/lib/config/handover-gate.mjs`, session-end Phase 1.65.

## Context Threshold (#1960)

Always-on `PostToolUse` hook (`hooks/post-tool-context-threshold.mjs`) that gives every session the context limit the Lead already has. It reads the session's OWN transcript (`transcript_path` of the hook payload — never derived from the repo path, because the transcript directory follows the cwd) and measures the context as `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` of the LAST valid assistant line of the main chain. When that line carries `usage.iterations`, the last iteration of type `message` counts (never an `advisor_message`); otherwise the header sum counts (#2112). The ongoing turn is not in the transcript yet, so the last written usage counts. Sidechain lines (`isSidechain: true`) and zero-token lines are not counted. The read is a bounded tail-read (64 KB, widening to 512 KB and 2 MB only while no valid line was found), never the whole file.

Each level fires ONCE per session as `additionalContext`, with the measured value:

- `prepare-k`: „Kontext 700k: Übergabe-Datei vorbereiten, keine neue Welle mehr beginnen.“
- `handover-k`: „Kontext 800k: am nächsten MR-Schnitt übergeben.“

The once-marker lives in `os.tmpdir()` as `so-context-threshold-<session id>.json` (mode 0600) and counts only when it names the session's own id AND transcript path and belongs to the same uid, so a file pre-created for another session cannot silence it. A measured value below `prepare-k` after a hint (e.g. after `/compact`) re-arms both levels. When the context is not measurable (no transcript, unreadable, no usage line in the tail) the hook stays silent for that call and writes NO marker; reports say „nicht messbar“, never „unter der Schwelle“. Fail-open: its own errors exit 0 with one stderr line. The Hook Runtime Profile Control gate applies (`SO_DISABLED_HOOKS=post-tool-context-threshold`). Not wired on Codex, Cursor or Pi: none of them delivers a Claude-shaped transcript (`scripts/lib/validate/check-hooks-symmetry.mjs`).

```yaml
context-threshold:
  enabled: true                        # on by default; warn-only, non-blocking
  prepare-k: 700                       # thousand tokens
  handover-k: 800                      # thousand tokens; must exceed prepare-k
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `context-threshold.enabled` | boolean | `true` | Master toggle. Only an explicit `enabled: false` disables the hook. |
| `context-threshold.prepare-k` | integer (> 0) | `700` | Context in thousand tokens at which the prepare hint fires. Malformed values fall back to the default. |
| `context-threshold.handover-k` | integer (> 0) | `800` | Context in thousand tokens at which the handover hint fires. If it does not exceed `prepare-k`, both fall back to 700/800 with a stderr WARN. |

The fleet check-in carries the same measurement as the optional field `kontext_k` (whole thousands, or the string `nicht messbar`; `scripts/lib/fleet-protocol.mjs` `validateCheckin()`).

**Used by:** `hooks/post-tool-context-threshold.mjs`, `scripts/lib/context-threshold.mjs`, `scripts/lib/config/context-threshold.mjs` (`_parseContextThreshold`).

## Agent Caps

`hooks/pre-agent-cap.mjs` checks every `Agent` start. It stops a start when too many agents already run, or when the machine is short of memory. Both limits are yours to set.

```yaml
agent-caps:
  process-starting: 6      # agents that can edit files
  reading: 6               # read-only agents
  brake-engage-pct: 15     # no new process-starting agent below this % free memory
  brake-release-pct: 20    # the brake lets go above this %
```

| Field | Env | Default | Allowed |
|-------|-----|---------|---------|
| `agent-caps.process-starting` | `SO_AGENT_CAP_PROCESS_STARTING` | `6` | Whole number from 1, or `off` for no limit. |
| `agent-caps.reading` | `SO_AGENT_CAP_READING` | `6` | Whole number from 1, or `off` for no limit. |
| `agent-caps.brake-engage-pct` | `SO_AGENT_BRAKE_ENGAGE_PCT` | `15` | Whole number from 1 to 99, or `off` to switch the brake off. |
| `agent-caps.brake-release-pct` | `SO_AGENT_BRAKE_RELEASE_PCT` | `20` | Whole number from 1 to 99, not below the engage value. Unset while the engage value is set: engage + 5. |

**Which value counts.** Each field on its own: env, then `agent-caps:` in `owner.yaml` (only this machine), then this block in the repo, then the default. A bad value prints a warning and the next source counts; a dispatch never fails because of it. If the release value lies below the engage value, the one from the lower-ranked source is dropped; if both come from the same source, the brake goes back to 15/20.

**When a cap applies.**

- Without fleet integration the default binds nobody. A number you set yourself does bind.
- Fleet integration means several sessions coordinated by the `navigator` tool. Its limit file for one session (the "Auflagen file") comes first, even before `off`. A class missing from that file uses your value.
- The session leading the fleet has no cap unless that limit file sets one. A session that has just checked in with the navigator has none either for up to 10 minutes, while the navigator may still write its file. After that the limits in the table apply.

**Memory brake.** It stays on by default: it exists because a host went 14.3 GB into swap on 2026-11-05. It stops only new process-starting agents, never reading ones, and it stops nothing that already runs. With `off` the hook does not measure memory at all.

**Switching everything off.** `process-starting: off`, `reading: off` and `brake-engage-pct: off` remove all limits except an Auflagen file. `SO_DISABLED_HOOKS=pre-agent-cap` stops the hook entirely, Auflagen file included.

A refused start names the current value, where it comes from, and the setting that changes it. Changing it is up to you, not the agent.

**Repo settings that weaken a limit.** A repo you only cloned can carry `agent-caps:` too. If its values are looser than the defaults, the session shows one notice with the repo name and the values. It blocks nothing. Your own `owner.yaml` or an environment variable overrides the repo.

**Used by:** `hooks/pre-agent-cap.mjs`, `scripts/lib/agent-cap.mjs`, `scripts/lib/config/agent-caps.mjs` (`_parseAgentCaps`, `resolveAgentCapSettings`).

## Broken-Window Budget (#730/H5)

Opt-in configuration for the Broken-Window Budget in `/close`. When enabled, session-end Phase 2.6 aggregates THIS session's "knowingly-broken shipments" — echo-stub findings that shipped under `enforcement: warn`, "Override and close" choices in Phase 2.3 / 2.5, MED/LOW review findings routed to "Unresolved Review Findings" (#617), and wave-level reviewer findings overridden without a fix task — and files ONE hard-terminated closure issue per item (labels `broken-window` + `priority::high`, with a hard due-date). It also emits `orchestrator.finding.overridden` events feeding the `effectiveness.override_ratio` metric. Non-blocking and idempotent: a filing failure is a WARN and re-running a close never duplicates issues.

All fields live under a top-level `broken-window-budget` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
broken-window-budget:
  enabled: false
  due-days: 7
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `broken-window-budget.enabled` | boolean | `false` | Master toggle for session-end Phase 2.6. When `false`, the phase is skipped silently — no closure issues are filed and no override-ratio events are emitted. Issue #730 (Epic H / H5). |
| `broken-window-budget.due-days` | integer | `7` | Days from today used as the hard due-date on each filed closure issue. Bounds: integer ≥ 1. On GitLab this is passed to the native `--due-date` flag; on GitHub (no native due-date field) it is surfaced as a `Due: <date>` first body line. Malformed / non-integer / < 1 values fall back to 7 with a stderr WARN. Issue #730 (Epic H / H5). |

**Used by:** `scripts/lib/config/broken-window.mjs`, session-end Phase 2.6, `scripts/lib/spiral-carryover.mjs` (`createBrokenWindowIssue`).

## Dialectic-Deriver (#506)

Opt-in mode for `/evolve --dialectic`. When `cadence > 0`, the session-START `maintenance-due` probe reports a due dialectic after every N sessions, and the housekeeping loop runs `/evolve --dialectic --dry-run` to produce a proposed update to USER.md/AGENT.md peer cards (#503). The dry-run writes a sidecar at `.orchestrator/dialectic-pending.md`; the operator applies via `/evolve --dialectic --apply` in a subsequent session. Set `cadence: 0` as a kill-switch. <!-- path-check: example -->

All fields live under a top-level `dialectic` object in your Session Config (CLAUDE.md or AGENTS.md):

```yaml
dialectic:
  cadence: 5              # integer ≥ 0; 0 = kill-switch
  model: haiku            # haiku | sonnet | opus
  budget-tokens: 32000    # input token ceiling per call
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `dialectic.cadence` | integer | `5` | Number of sessions between auto-dialectic dispatches. Set to `0` to disable all dispatches (kill-switch). Non-integer and negative values silently fall back to default. **The dispatch moment moved (2026-09-09):** `shouldDispatchAutoDialectic()` is still the decision function this key feeds, but session-end Phase 3.6.7's own auto-trigger nudge is gone — retired as a standalone close-time prompt, and its recording wrapper (with the `orchestrator.dialectic.nudge_decided` event) removed in #1288 — see § Persistence & Safety above "Nudge retirement". The session-start `maintenance-due` probe now calls it as one of nine signals, so a due dialectic surfaces where the operator can act on it (session start), not where they are closing down. |
| `dialectic.model` | string | `haiku` | Model tier for the critique call. Must be one of `haiku`, `sonnet`, `opus`. **Fail-fast**: unknown values cause parse-config.mjs to exit 1 at startup — NOT silently ignored. |
| `dialectic.budget-tokens` | integer | `32000` | Input token ceiling per call (`DEFAULT_BUDGET_TOKENS`, `scripts/lib/config/dialectic.mjs:24`). `32000` — card bodies + steering alone estimated ~12k tokens in this repo, a consumer repo measured 30,262 (2026-09-18); the value is a ceiling. When the estimate exceeds it, `runDialecticDeriver()` drops the lowest-ranked learnings as whole records until the prompt fits (#1840), tells the model the actual `top_n_learnings`, and reports `learnings_used` / `learnings_dropped` in the result; no text inside a record is cut. Only when even zero learnings do not fit (the fixed load of peer cards, steering and sessions alone) does the run end with status `budget-exceeded` (`checkBudget()`, `scripts/dialectic-deriver.mjs`), with `used` the full-input estimate. Output budget is fixed at 4000 (per #506). Non-integer and negative values fall back to default. |

**Used by:** `skills/evolve/SKILL.md` Phase 6, `scripts/dialectic-deriver.mjs`, `scripts/lib/auto-dialectic.mjs`, and the session-start `maintenance-due` probe (`scripts/lib/maintenance-due-banner.mjs`). Session-end Phase 3.6.7 no longer reads it (retired 2026-09-09).

**Cross-reference:** PRD F2.5 (#506) — Honcho's "reasoning at consolidation time" insight, adopted without SaaS/AGPL/per-message-LLM-cost.

**Trigger behavior:** When `cadence > 0` AND sessions-since-last-dialectic ≥ cadence AND (≥1 new session OR ≥1 new learning since last run), `shouldDispatchAutoDialectic()` returns `trigger: true` and the session-start `maintenance-due` probe reports it; the housekeeping session then runs the deriver in dry-run mode (session-end Phase 3.6.7 is retired — it dispatches nothing). The diff sidecar lands at `.orchestrator/dialectic-pending.md` (gitignored, vault-mirror-excluded). When `cadence: 0`, the signal never fires; manual `/evolve --dialectic` always works. <!-- path-check: example -->

**Token cost:** `budget-tokens` is a ceiling, not a spend — a run costs its actual input plus at most 4000 output tokens, once every 5 sessions with the default cadence (model haiku). Surfaced in Final Report.

**Empirical note — why the default is `32000` (#1380).** The former parser default of `8000` proved structurally unreachable: in this repo (2026-07-04 session-3) the fixed overhead (Peer-Cards + Steering + scaffold) alone ran ≈13k tokens and a full input set (top-50 learnings + last-10 sessions) ≈28.4k tokens; a consumer repo measured 30,262 (2026-09-18). Under `8000` the budget gate aborted BEFORE dispatch, so a corpus of that size ended `budget-exceeded` every time. Even at `32000` this repo's full input estimated 34,392 tokens on 2026-10-28 and every run aborted before the agent; since #1840 the run fits the budget by dropping the lowest-ranked learnings whole (`learnings_dropped` > 0) instead of aborting. If `budget-exceeded` still appears, the fixed load alone exceeds the ceiling: raise `budget-tokens`.

## Eval (#803)

Opt-in configuration for the Standard v1 evaluation harness and the `/eval` skill (Session-Prozess-Eval). The current workflow is documented in `skills/eval/SKILL.md`.

The original config proposal is in the archived LLM-eval PRD of 2026-07-16, §S6 (Epic #803; internal, not in the public mirror).

All fields live under a top-level `eval` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
eval:
  enabled: false           # opt-in
  mode: warn               # warn | off
  judge: off               # off | haiku | sonnet
  report: html             # html | none
  handle:                  # optional string — null/absent → null
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `eval.enabled` | boolean | `false` | Master toggle for the eval harness. Non-boolean / garbage values silently collapse to `false` — no throw, no warning (mirrors `docs-orchestrator.enabled`). |
| `eval.mode` | string | `warn` | Gate severity. Must be one of `warn`, `off`. **Fail-fast**: an unknown value throws `eval.mode must be warn|off, got '<value>'` at parse time — NOT silently ignored. |
| `eval.judge` | string | `off` | LLM-judge tier used by the harness. Must be one of `off`, `haiku`, `sonnet`. **Fail-fast** on an unknown value, same as `eval.mode`. |
| `eval.report` | string | `html` | Report artifact format. Must be one of `html`, `none`. **Fail-fast** on an unknown value, same as `eval.mode`. |
| `eval.handle` | string \| `null` | `null` | Optional free-text handle/label for the eval run. Absent, empty, or whitespace-only values all collapse to `null` (never an empty string). |

**Parser gotcha (learning confidence 0.9 — mirrors `custom-phases:` and every other block-shaped key):** the `eval:` key-line itself MUST NOT carry an inline comment. The block-open scan uses the shared `matchBlockHeader(line, 'eval')` (`scripts/lib/config/block-header.mjs`) — it tolerates the bold-bullet `- **eval:**` rendering (#830) but a trailing `# comment` on the header line still fails the match, so the parser never enters the block and ALL fields silently fall back to their defaults — no error, no warning surfaces anywhere. Sub-key lines (`enabled:`, `mode:`, …) tolerate inline comments without issue. See § Parser Gotcha: No-Inline-Comment Block Headers (top of this file) for the general contract this key shares with 36 other block-shaped keys.

**Rubric version is NOT a Session Config key (#1037).** No key here selects the check set. The engine pins it as a constant — `RUBRIC_VERSION` in `scripts/lib/eval/engine.mjs` — because the rubric is *pre-registered*: a changed check mints a new version and a new file, it is never a per-repo dial. Current value: **`rubric-v3`** (`skills/eval/rubric-v3.md`, #1487: a gate event also fails on `timed_out` or the gate's own `.failed` event, not only on a non-zero exit). It supersedes `rubric-v2` (`skills/eval/rubric-v2.md`, 2026-09-19), which superseded `rubric-v1` (2026-07-16) for every newly written record. The two changes: `process-safety` no longer fails on `destructive_guard.blocked` (measured 2026-09-19 @ `d92c2ca4`: 32 of 40 records `fail`, all 32 solely from `blocked`, spiral `0` in all 40 — `.claude/rules/host-resources.md` HR-101), and the guard counts moved to a new reported-only `guard-friction` dimension. Stored records keep the `rubric_version` they were scored under and stay readable: neither `scripts/lib/eval/schema.mjs` nor `scripts/lib/eval/report.mjs` enumerates a fixed dimension set. `--verify` in `scripts/eval-session.mjs` used to re-score every stored record with the current engine and therefore reported `DRIFT` on all 40 `rubric-v1` records (measured 2026-09-19); since #1400 it compares only at matching `rubric_version` and otherwise returns its own verdict `version-mismatch` with exit code **3** — a planned rubric change is no longer indistinguishable from a forged record.

Neither `eval.enabled` nor `eval.judge` changed in v2 — the harness runs exactly where it ran before.

**Used by:** `scripts/lib/config/eval.mjs` (`_parseEval`), `scripts/lib/config.mjs`. Skill consumer (`skills/eval/SKILL.md`) is a follow-up wave of Epic #803 — not yet implemented as of this parser.

## Security-Delta (#1769)

Close-time security check over what THIS session changed — session-end Phase 2.4 (`skills/session-end/references/phase-2-quality-gate.md` § 2.4), CLI `scripts/security-delta.mjs`. Default `off`; rollout is opt-in per repo (#1769, stage 1).

```yaml
security-delta:
  mode: off                # off | warn | strict
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `security-delta.mode` | string | `off` | `off` skips Phase 2.4 silently. `warn` reports findings in the Session Summary and offers them as carryover candidates, never blocks. `strict` blocks the close (CLI exit `3`) — but ONLY on an introduced malicious package, an introduced critical vulnerability that has a known fix, or an introduced `package-floor` finding that has a known floor (`fixedIn`); everything else stays a warning, including a `package-floor` finding without a floor. **Fail-fast**: an unknown value throws `security-delta.mode must be off|warn|strict, got '<value>'` at parse time. Stage 1 has no other keys. |

**What it checks** (range = `$SESSION_RANGE` from the `plan-verification.md` accessor; only the delta, never the whole tree; the accessor's three-dot fallback `<base>...HEAD` is resolved to `<git merge-base base HEAD>..HEAD`, and a failing merge-base is a usage error, exit `1`):

- **Lockfile delta vs OSV** — packages added or bumped in the range are queried against OSV. Private scopes are never sent to OSV. Also excluded: packages behind a non-npmjs bare `registry=` (root or lockfile-adjacent `.npmrc`), every pin of a requirements file with a non-PyPI `--index-url` / `--extra-index-url` / `-f` / `--find-links`, and non-registry pnpm/uv sources (file, link, git, directory); unparsed or unpinned entries make the check `degraded` with `unchecked`. Ceiling: `-r` includes, `PIP_INDEX_URL` and `pip.conf` are not read, so a private index set only there is not seen (follow-up).
- **Node security floors** — a pinned runtime version below the current security-release floor. A version RANGE (`>=24.0.0`, `^22.1.0`, `~22.1`, `20.x`, `20 || 22`, `22.1.0 - 22.9.0`) is not a pin and is never compared — it is reported as `not-measurable` (`reason: range`).
- **Floating image tags** — container images referenced by a moving tag (`latest`, `lts`, `lts-*`, `current`, or no tag) instead of a concrete tag or digest.
- **gitleaks** — one finding per leak, carrying only the file and the gitleaks `RuleID`; gitleaks runs with `--redact=100` and every other field is dropped, so secret values never enter the result.
- **Age-gate setting** — whether the package manager's minimum-release-age gate is configured for a lockfile changed in the range. The finding is `introduced` only when the range removed the gate or added the lockfile; a gate that was already missing at the base is listed with `introduced: false` and passes.
- **Package floor** (`package-floor`, #1769 stage 3, offline) — npm packages the range introduced in a lockfile (same reader as the lockfile check) plus a `packageManager` value that changed in a `package.json` of the range, compared against the `kind: package` entries of the projects-baseline security-floor register `scripts/lib/security-floors.json`. Register source: the host-local baseline; only when no baseline is configured or the baseline has no register file, the repository as committed at `head` (`scripts/security-floors.json`, then `scripts/lib/security-floors.json` — the copy projects-baseline vendors into consumer repos); else `skipped` / `no-register`. A configured but unavailable baseline (resolver failure, unsafe or unreadable register file) degrades with `baseline-unavailable` and never falls back to the repo register. The register is read only when there is at least one candidate (`skipped` / `no-candidates` otherwise). A version below the floor of its major line is a `critical` finding with `fixedIn` = the floor; a `bad` line (no fix in that major) or a major older than every registered line is `critical` without `fixedIn`; a newer major or a missing middle line passes. Degraded reasons: `register-invalid`, `stale-register` (`checked`, else `updated`, older than 30 days — findings are kept), `unmeasurable-version`, `baseline-unavailable`, `internal-error`. Register text (`source`, `bad`) never reaches a finding, a reason, the report or the event.

Files under a test-fixture directory (`fixtures`, `__fixtures__`, `testdata`, `test-fixtures` as any directory segment) are skipped by the two image checks (runtime floor and floating tags) — they are sample input, not deployments.

**Only introduced findings change the verdict.** A finding the range did not introduce (`introduced: false`) is still listed in `checks[].findings` and counted in `totals`, but on its own the verdict stays `pass`.

**Budget and failure direction:** 3000 ms total, 2000 ms of that for network (network checks: `lockfile` and `runtime-floor`; `package-floor` runs offline, outside the network share). A check that times out or cannot reach its source fails OPEN as `status: degraded` — reported with its unchecked denominator, never shown as clean and never blocking. Missing or unparseable CLI output is treated as `degraded` by Phase 2.4.

**Output:** one JSON line `{ schema, mode, range, status, verdict, checks[], totals, ms }`; `status ∈ clean|findings|degraded|skipped`, `verdict ∈ pass|warn|block`. Exit `0` = pass/warn/degraded/skipped, `3` = strict block, `1` = usage error.

**Event:** `orchestrator.security.delta` carries counts only — no package names, paths or secret material. When `security-delta.mode` is not `off`, the session-start probe `security-pulse` (`skills/session-start/references/phase-4-banner-details.md`) reports a last close that wrote no such event inside its own time span. Its background refresher can be switched off per host or process with `SO_SECURITY_PULSE_REFRESH=off` (the probe then only reads the cache).

The security pulse also reports private GitHub vulnerability reports in `triage`, including the age of the oldest report (#1902). Only the detached refresher calls `gh api --paginate` with `--jq '.[].created_at'` using the host's existing `gh` login for up to three distinct GitHub fetch remotes, in parallel after OSV with a 10-second timeout per remote; only timestamp lines enter the process. Network calls are budgeted at 15 + 30 + 10 s within the refresher's 60-second ceiling. The git steps have no deadline of their own; slow git can shorten the PVR part. It then remains due and runs at the next start. A separate repo-local-keyed cache stores counts and timestamps for six hours. If any remote is readable, its reports contribute to an `ok` result and update `last_ok_at`; failed remotes add `unreadable` only when nonzero and the banner reason `pvr-unreadable-<n>`, without an additional warning. An attempt where no remote is readable is retried after 30 minutes only if a remote was readable previously. A partial measurement with readable remotes uses the six-hour TTL. A repo whose reports were never readable (no access, as for a fork, or no `gh`) counts as settled and is checked again after six hours. Missing access or `gh` produces a banner only after a previous successful measurement; no advisory titles, bodies or IDs are persisted.

**Strict block routing:** an AskUserQuestion (fix and retry / warn + carryover / override with Deviation entry and `orchestrator.finding.overridden` / abort). Headless, embedded and Lead-led runs cannot ask: they report the block and stop the close.

**Used by:** `scripts/lib/config/security-delta.mjs` (`_parseSecurityDelta`), `scripts/lib/config.mjs` (key `security-delta`), `scripts/security-delta.mjs`.

## Vault Staleness

Opt-in configuration for vault-drift discovery probes. Detects stale vault projects and narratives. Used by `/discovery vault` (on-demand probe execution) and session-end Phase 2.3 (automatic gate at close time). Projects without a vault leave these fields unset and are unaffected.

All fields live under a top-level `vault-staleness` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
vault-staleness:
  enabled: false           # opt-in
  mode: warn               # warn | strict | off  (NOT 'hard'; canonical per #217)
  thresholds:
    top: 30                # days — tier=top narrative staleness threshold
    active: 60             # days — tier=active
    archived: 180          # days — tier=archived
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `vault-staleness.enabled` | boolean | `false` | If true, vault-staleness probes are activated. When false (or missing), Phase 2.3 and `/discovery vault` probes are skipped silently. |
| `vault-staleness.mode` | string | `warn` | Gate severity. `warn` runs probes and reports findings in the Docs Health line but never blocks session close. `strict` runs probes and blocks session close when findings are present; an interactive override prompt is available and any deviation is logged to STATE.md. `off` skips Phase 2.3 entirely — no probe execution. |
| `vault-staleness.thresholds.top` | integer | `30` | Days before a `tier=top` project's `lastSync` or narrative file (`context.md`, `decisions.md`, `people.md`) is flagged as stale. |
| `vault-staleness.thresholds.active` | integer | `60` | Days before a `tier=active` project's narrative is flagged as stale. |
| `vault-staleness.thresholds.archived` | integer | `180` | Days before a `tier=archived` project's narrative is flagged as stale. |

**Mode behavior:**

| Mode | Phase 2.3 | Blocks close? | Notes |
|------|-----------|---------------|-------|
| `off` | Skipped | No | No probe execution at all. |
| `warn` (default) | Runs | No | Findings reported in session-end Docs Health line. |
| `strict` | Runs | Yes | Override available via interactive prompt; deviation logged to STATE.md. |

**Related skills and files:**
- `/discovery vault` — on-demand probe execution command
- `skills/discovery/probes/vault-staleness.mjs` — project-staleness probe (flags `01-projects` with `lastSync` age > threshold)
- `skills/discovery/probes/vault-narrative-staleness.mjs` — narrative-staleness probe (checks `context.md`, `decisions.md`, `people.md` by tier)
- `skills/session-end/SKILL.md` — Phase 2.3: staleness gating and interactive override
- `.orchestrator/metrics/vault-staleness.jsonl` — JSONL output from the project-staleness probe
- `.orchestrator/metrics/vault-narrative-staleness.jsonl` — JSONL output from the narrative-staleness probe
- GitLab issue `#232` (foundation), `#242` (Sub-Epic C integration)

## Docs Staleness (#781)

Opt-in filesystem-mtime staleness probe for living reference docs — root-level `docs/*.md` plus `docs/examples/*.md`. Deliberately excludes `docs/adr/` (historically stable, immutable-by-design decision records) and `docs/prd/` (active work-in-progress scoped to a project's lifecycle). Unlike `vault-staleness` above, which reads a YAML frontmatter `updated:` field, this probe measures staleness via filesystem mtime — most repo docs under `docs/` carry no frontmatter at all. Used by `/discovery` when enabled. Epic #774 / issue #781.

All fields live under a top-level `docs-staleness` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
docs-staleness:
  enabled: false                       # opt-in
  mode: warn                           # strict | warn | off
  thresholds:
    living: 90                         # days — single tier; severity escalates at 1×/2×/3× threshold
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `docs-staleness.enabled` | boolean | `false` | If true, the probe is activated as part of `/discovery`. When false (or missing), the probe is skipped silently. |
| `docs-staleness.mode` | string | `warn` | Gate severity: `strict` \| `warn` \| `off`. A malformed value falls back to `warn`. The probe itself is fail-soft regardless of mode — it never throws. |
| `docs-staleness.thresholds.living` | integer (days) | `90` | Age threshold for the single `living` tier. Severity escalates relative to this threshold: `low` above `1×`, `medium` above `2×`, `high` above `3×`. Non-numeric or non-positive values fall back to the default. |

**Used by:** `skills/discovery/probes/docs-staleness.mjs` (`runProbe`), `scripts/lib/config/docs-staleness.mjs` (`_parseDocsStaleness`). Writes one JSONL summary record per run to `.orchestrator/metrics/docs-staleness.jsonl`. See `docs/README.md` for the living-vs-archived docs classification this probe enforces.

## MOC Staleness (#831/B2)

Opt-in session-start banner probe for Obsidian "map of content" index notes — `<vault>/08-topics/*-moc.md` whose frontmatter `updated:` is older than the threshold. Complements `vault-staleness` (which covers project narratives) by covering the topic index layer. Rendered at session-start Phase 4 alongside the other banners; never blocks a session.

```yaml
moc-staleness:
  # Parser gotcha: this key line must carry NO inline comment (§ Parser Gotcha: No-Inline-Comment Block Headers, top of this file).
  enabled: false                       # opt-in
  thresholds:
    moc: 90                            # days — frontmatter `updated:` staleness threshold
  mode: warn                           # warn | off
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `moc-staleness.enabled` | boolean | `false` | Must be explicitly `true` to activate. The gate fails CLOSED — a missing block, a missing `enabled` key, or an omitted `config` argument all return `null` before any filesystem I/O. |
| `moc-staleness.thresholds.moc` | integer (days) | `90` | Age threshold measured against frontmatter `updated:`. Non-numeric or non-positive values fall back to the default. |
| `moc-staleness.mode` | string | `warn` | `warn` \| `off`. A malformed value falls back to `warn`. |

A MOC whose `updated:` is **missing or unparseable is deliberately EXCLUDED**, not reported as stale — the corrective action there is "fix the frontmatter", not the banner's own hint. Same rule as `scripts/lib/peer-cards/staleness-banner.mjs`.

**Used by:** `scripts/lib/moc-staleness-banner.mjs` (`checkMocStaleness`), `scripts/lib/config/moc-staleness.mjs` (`_parseMocStaleness`). Wired at `skills/session-start/SKILL.md` Phase 4.

## Context Coverage (#831/B4)

Opt-in session-start coverage banner: registered `<vault>/01-projects/<slug>/` folders that carry **neither** `context.md` nor `_passive.md`. A project counts as *registered* iff its folder contains `_overview.md` — the same convention `discoverVaultRepos()` uses (`scripts/lib/gitlab-portfolio/vcs-detect.mjs`). Folders lacking `_overview.md` are never counted and never reported as gaps.

```yaml
context-coverage:
  # Parser gotcha: this key line must carry NO inline comment (§ Parser Gotcha: No-Inline-Comment Block Headers, top of this file).
  enabled: false                       # opt-in
  mode: warn                           # warn | off
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `context-coverage.enabled` | boolean | `false` | Must be explicitly `true` to activate. Fails CLOSED, as above. |
| `context-coverage.mode` | string | `warn` | `warn` \| `off`. A malformed value falls back to `warn`. |

**Used by:** `scripts/lib/context-coverage-banner.mjs` (`checkContextCoverage`), `scripts/lib/config/context-coverage.mjs` (`_parseContextCoverage`). Wired at `skills/session-start/SKILL.md` Phase 4.

## Worktree Orphans (#831/B5)

Opt-in session-end sweep (Phase 4b) identifying git worktree branches with **0 commits ahead of the base branch** — leftovers from finished sessions. The module **proposes; it never disposes**: it returns `candidates` and the coordinator renders the removal AUQ. Nothing is removed without explicit operator confirmation (PSA-003).

```yaml
worktree-orphans:
  # Parser gotcha: this key line must carry NO inline comment (§ Parser Gotcha: No-Inline-Comment Block Headers, top of this file).
  enabled: false                       # opt-in
  base-branch: main                    # ref the ahead-count is measured against
  mode: warn                           # warn | off
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `worktree-orphans.enabled` | boolean | `false` | Must be explicitly `true` to activate. Fails CLOSED — a repo that never opted in pays no git invocation. |
| `worktree-orphans.base-branch` | string | `main` | Ref the ahead-count is measured against. **Validated:** a value beginning with `-`, or containing whitespace or shell metacharacters, is rejected and falls back to `main`. |
| `worktree-orphans.mode` | string | `warn` | `warn` \| `off`. A malformed value falls back to `warn`. |

**Why `base-branch` is validated rather than passed through.** It reaches an argv position in `git rev-list --count <base>..<branch>`. A value shaped like a git flag (e.g. `--glob=refs/heads/*`) is parsed as an OPTION rather than a revision range, exits 0, and prints `0` — silently marking **every** worktree as a 0-ahead orphan and offering the operator a deletion prompt for worktrees full of live work. The conservative default does not catch it, because `0` parses fine. Defence is two-layer: the parser rejects leading-dash values, and the sink passes `--end-of-options` so any surviving payload becomes a hard git error. This makes `base-branch` a **fifth command-influencing Session Config surface** beyond the four listed in `.claude/rules/security.md` § "Session Config Command Trust" — and unlike those, no attacker is required: a typo reaches the same outcome.

A worktree holding uncommitted, staged or untracked work is **never** a candidate — `isWorktreeClean()` (the Phase 4a helper) is consulted first, and any git error while checking excludes the worktree conservatively.

**Used by:** `scripts/lib/session-end/worktree-orphan-sweep.mjs` (`checkWorktreeOrphans`), `scripts/lib/config/worktree-orphans.mjs` (`_parseWorktreeOrphans`, `_isSafeBaseBranch`). Wired at `skills/session-end/SKILL.md` Phase 4b.

## Docs Orchestrator

Opt-in configuration for the `docs-orchestrator` skill, which generates audience-split documentation (User / Dev / Vault) within sessions (see `skills/docs-orchestrator/SKILL.md`). When enabled, session-start runs a Phase 2.5 docs-context step, session-plan assigns a Docs role, and session-end runs a Phase 3.2 gap-reporting step. The `docs-writer` agent is made available automatically when `enabled: true`.

All fields live under a top-level `docs-orchestrator` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
docs-orchestrator:
  enabled: false                 # opt-in; when true, session-start Phase 2.5 runs + docs-writer agent available
  audiences: [user, dev, vault]  # allowed audiences — can be narrowed per project
  mode: warn                     # warn | strict | off — session-end Phase 3.2 gap reporting
```

| Field | Type | Default | Allowed values | Description |
|-------|------|---------|----------------|-------------|
| `docs-orchestrator.enabled` | boolean | `false` | `true` / `false` | If true, the docs-orchestrator lifecycle hooks activate: session-start Phase 2.5 runs a docs-context step, and session-end Phase 3.2 reports documentation gaps. When false (or missing), all docs-orchestrator steps are skipped silently. |
| `docs-orchestrator.audiences` | array of string | `[user, dev, vault]` | `user`, `dev`, `vault` | Audiences for which documentation is generated. Can be narrowed to a subset (e.g., `[user, dev]`) to skip vault-targeted docs on projects without a vault. Each value must be one of the three canonical audience identifiers. |
| `docs-orchestrator.mode` | string | `warn` | `warn` / `strict` / `off` | Gap-reporting severity at session-end Phase 3.2. `warn` reports undocumented changes but does not block session close. `strict` blocks session close when documentation gaps are detected. `off` bypasses gap reporting entirely (useful during onboarding). |

**Related skills and files:**
- `skills/docs-orchestrator/SKILL.md` — full skill spec, hook points, and source-citation rules
- `skills/docs-orchestrator/audience-mapping.md` — per-audience content rules and output formats
- `skills/session-start/SKILL.md` — Phase 2.5 docs-context step (activated when `enabled: true`)
- `skills/session-end/SKILL.md` — Phase 3.2 gap-reporting step (activated when `enabled: true`)
- `agents/docs-writer.md` — agent dispatched for documentation generation

## GitLab Portfolio (GH #41)

Opt-in cross-repo health dashboard for the `gitlab-portfolio` skill (`/portfolio`): discovers repos from `<vault>/01-projects/*/_overview.md`, aggregates open issues, MRs, critical labels and stale signals, and writes `_PORTFOLIO.md` into the vault. It needs `vault-integration.vault-dir` — the CLI exits 2 without it (`scripts/lib/gitlab-portfolio/cli.mjs`).

All fields live under a top-level `gitlab-portfolio` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`):

```yaml
gitlab-portfolio:
  enabled: false                 # opt-in
  mode: warn                     # warn | strict | off
  stale-days: 30                 # integer ≥ 1
  critical-labels:               # BLOCK list only — see the row below
    - priority::critical
    - priority::high
```

| Field | Type | Default | Allowed values | Description |
|-------|------|---------|----------------|-------------|
| `gitlab-portfolio.enabled` | boolean | `false` | `true` / `false` | Only the literal `true` enables it. When false, `/portfolio` prints `disabled` and exits 0 (`cli.mjs:195`), and session-start Phase 2.7 skips its dry-run banner (`skills/session-start/SKILL.md` § Phase 2.7). |
| `gitlab-portfolio.mode` | string | `warn` | `warn` / `strict` / `off` | `strict` makes the CLI exit 2 when any repo failed to fetch (`cli.mjs:351`). `off` makes the CLI exit 0 with one line before it resolves the vault-dir or scans any repo, and writes nothing (`cli.mjs:203`, #1619); it also suppresses the session-start banner. `warn` exits 0 with partial data; a refresh in which every repo failed ends as `skipped-fetch-failed` (exit 0) and writes nothing, while `--dry-run` and `--repo` keep their preview (#2536). An unknown value falls back to `warn`. |
| `gitlab-portfolio.stale-days` | integer | `30` | integer ≥ 1 | An open issue whose `updated_at` is older than this counts as stale (`scripts/lib/gitlab-portfolio/aggregator.mjs`). An invalid value falls back to `30`. |
| `gitlab-portfolio.critical-labels` | array of string | `[priority::critical, priority::high]` | non-empty strings | Labels that count an issue as critical; matching is scope-tolerant (`priority:critical` also matches). **Block list only:** items need their own `- ` lines indented at least 3 spaces. The inline form `critical-labels: [a, b]` is NOT read — the parser silently keeps the default (measured 2026-09-18 via `_parseGitlabPortfolio`). |

Parsing is tolerant: `_parseGitlabPortfolio()` (`scripts/lib/config/gitlab-portfolio.mjs`, called at `scripts/lib/config.mjs:443`) drops unknown sub-keys and replaces invalid values with the defaults above, never throwing. The strict check lives separately in `validateGitlabPortfolio()` (`scripts/lib/config-schema.mjs:369-405`, wired at `:104-106`), which reports wrong types and unknown sub-keys as schema errors under `enforcement`.

**Used by:** `scripts/lib/gitlab-portfolio/cli.mjs` (`/portfolio`, and session-start Phase 2.7 via `--dry-run`), `skills/gitlab-portfolio/SKILL.md`.

## Events Rotation

Size-based rotation for `.orchestrator/metrics/events.jsonl` (#251). Rotation fires at **session-start only** — per-append overhead is rejected design given typical growth of ~6 KiB/day. When the active log exceeds `max-size-mb`, it is renamed into `.orchestrator/metrics/_archive/events-<firstTs>_<lastTs>.jsonl` (each stamp `YYYYMMDDTHHMMSSZ`, derived from the archived content; `unknown` for the first when no timestamp parsed, plus a `-<n>` suffix on a name collision), archives beyond `max-backups` are pruned oldest-first, and an `orchestrator.events.rotated` record naming the archive, its byte size, line count, timestamp range and any pruned files is appended as the **first line of the new active file**. That record is what lets a reader tell a rotation from a deletion. Rotation failure never blocks session-start; errors are logged to stderr and swallowed.

**Reading across a rotation:** use `readEventsWithRotations(repoRoot, opts)` from `scripts/lib/events.mjs` — active file plus every archive in time order, `malformed_lines` counted, and a rotation whose `archived_as` target is missing reported in `gaps` with `complete: false`. It also still reads a legacy `events.jsonl.1`..`.N` ring left on disk by pre-#1401 versions; the writer never creates, shifts or prunes one any more. The ring was replaced because its shift step renamed every surviving backup on each rotation, which would have made the `archived_as` pointer stale one rotation after it was written.

All fields live under a top-level `events-rotation` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
events-rotation:
  enabled: true     # default true; set false to disable rotation entirely
  max-size-mb: 10   # default 10; integer, bounds 1..1024
  max-backups: 5    # default 5; integer, bounds 1..20
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `events-rotation.enabled` | boolean | `true` | If false, rotation is skipped entirely and `events.jsonl` grows unbounded. |
| `events-rotation.max-size-mb` | integer | `10` | Size threshold in MiB. When `events.jsonl` exceeds this, it is rotated at the next session-start. Bounds: `1..1024`; out-of-range values silently fall back to the default. |
| `events-rotation.max-backups` | integer | `5` | Number of retained archives in `.orchestrator/metrics/_archive/`. After each rotation the excess is deleted oldest-first (by the leading timestamp in the filename) and the deletions are listed in the rotation record's `pruned` field. Only files matching the archive naming contract are eligible, so a hand-placed file in `_archive/` is never pruned. Bounds: `1..20`; out-of-range values silently fall back to the default. |

**Rename safety (POSIX):** Atomic rename is safe with in-flight writers. Open file descriptors continue writing to the original inode (now the archive); new writers open the new file on next append. Maximum observed line size is 220 bytes, well under the 4096-byte PIPE_BUF atomicity guarantee.

## Test

Opt-in configuration for the `/test` agentic end-to-end test command (Epic #378, issue #383). When `enabled: true`, the `/test` command reads this block to determine which profile to run, where the profile registry lives, how to handle issue reconciliation findings, and how long to retain test-run artifacts. Projects that have not configured this block leave all fields at their defaults and are unaffected — `/test` will report "test is disabled" and exit unless `enabled` is set to `true`.

All fields live under a top-level `test` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
test:
  enabled: false                                         # master toggle
  default-profile: smoke                                 # profile name used when no --profile flag given
  profiles-path: .orchestrator/policy/test-profiles.json # profile registry location
  mode: warn                                             # warn | strict | off
  retention-days: 30                                     # artifact retention in days
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `test.enabled` | boolean | `false` | Master toggle for the `/test` agentic end-to-end test command. When `false`, `/test` reports "test is disabled" and exits. |
| `test.default-profile` | string | `smoke` | Profile name used when no `--profile` flag or positional arg is given. Must match a key in the profile registry at `profiles-path`. |
| `test.profiles-path` | string | `.orchestrator/policy/test-profiles.json` | Path (relative to repo root) where the test profile registry lives. |
| `test.mode` | string (`warn` \| `strict` \| `off`) | `warn` | **Parsed and validated, but no step reads it (checked 2026-11-12, #1452).** `/test` reconciles findings the same way under every value (critical/high filed, medium/low triaged), and session-end does not block on test findings. Earlier versions of this table said `strict` blocks session-end on HIGH/CRITICAL findings; no code ever did. The UI check at close is `design-review` (below); it is warn-only by default and refuses only with `close-gate: refuse`. |
| `test.retention-days` | integer | `30` | Days to retain `.orchestrator/metrics/test-runs/<run-id>/` artifacts before cleanup. Set to `0` to disable cleanup. |

## Design Review (#1452)

**Default on, advisory, warn-only.**
- **Waves:** when an Impl-Core or Impl-Polish wave changes UI files, wave-executor `references/wave-loop-review-gates.md` step 5b reviews the rendered result. The findings are recorded and shown, not turned into work, unless `act-on-verdicts` is on.
- **Close:** session-end Phase 2.7 runs `scripts/design-review.mjs check`.

| Outcome | When | Exit |
|---|---|---|
| pass | no UI file changed in this session, or every changed UI file (in its current content) is covered by a record | 0 |
| would refuse (`close-gate: warn`, default) | UI files changed in this session, a `playwright.config.*` whose directory holds them can render them, and no `reviewed`, `not-reviewable` or `owner-override` record covers them. Prints `WARNING … would refuse`, records a `would-refuse` record once per uncovered set | 0 |
| refuse (`close-gate: refuse`) | the same, enforced | 3 |
| not reviewable / unmeasured | nothing can render the files, or git cannot say what changed (unresolvable start ref, no git, no session base, unwritable records). Prints `WARNING`, records the case itself | 0 |

**Switching to `refuse` (#1452, decision of 2026-11-12, issue note 299725).** Nothing switches automatically: the default stays `warn` until someone sets `close-gate: refuse` in a commit, and no date is attached. That change is due only when all four conditions hold:
- (1) H2 from the third review of !413 (foreign commits pulled mid-session counted as the session's own) is fixed and independently re-reviewed;
- (2) the cold reader passes against owner judgements (agentic-designer#85, acceptance with fresh images);
- (3) at least 20 would-refuse cases are classified, at most 10 % of them wrong;
- (4) step 5b has run once in a real wave with the real `designer`.

List the records with `node scripts/design-review.mjs would-refuse --repos <dir,dir,…> [--json]`.

**Change set.** `resolveSessionChangeSet()` in `scripts/lib/ui-touch.mjs` finds the session's own commits `<start>..HEAD ^<default-branch baseline>`, intersected with the net diff, plus the working tree. Only commits this checkout created count: the HEAD reflog of the worktree names them (`commit`, `commit (amend)`, `cherry-pick`, `revert`, `am`, and a rebase replay of such a commit, matched by author and author date). A rebase onto, or a merge of, an updated main, and a pull that brings a colleague's commits onto main or onto the same feature branch, never count other people's files. When the reflog cannot answer (disabled, expired, or starting after the session) and there is a commit to attribute, the result is `unmeasured (own-commits-unmeasurable …)`, never a refusal. Commits made in another worktree or clone and merged in are not counted. It never falls back to `HEAD~1`. Files last written before the session and deleted files do not count.

Deliberate take-overs of a foreign commit count as own, because this checkout creates the resulting commit: `cherry-pick`, `commit --amend` on a pulled commit, and `merge --squash` followed by a commit. A replayed commit whose author-and-date fingerprint more counted commits carry than this checkout created (a foreign commit with the same author and second, replayed by a rebase) is not counted. A `commit (amend)` that changes the SHA replaces the commit HEAD was on, so that predecessor no longer counts as created here.

**Known limits, each named in a note.** When a candidate commit carries your git identity (`user.email` as author or committer) but is not counted, `check` prints `note: N commit(s) with your git identity are not attributed to this checkout and are not counted (<reasons>): <short SHAs>` (text and `--json` `notes`; at most five SHAs, then `+N more`). The reasons named are the ones that can apply: created in another worktree, clone or host under the same identity; author date reset; squashed into another commit; ambiguous author fingerprint. The verdict does not change. The measured cases:
- a commit made in a linked worktree of the same repo and merged by fast-forward (the reflog is per worktree);
- an own commit re-dated by `git rebase --reset-author-date` / `--ignore-date` (the replay no longer matches the original's author date);
- an own commit squashed into a pulled foreign commit by `rebase -i` (the result carries the foreign author);
- an own replay dropped as ambiguous because a foreign commit with the same author and second was replayed with it (both are named).

Amending an own commit on a side branch in the same worktree can cause its replay to be dropped as ambiguous when the original branch is later rebased.

Without `user.email` in the git config, only ambiguous replays are named; the other cases are dropped without a note.

**Known limits without a note.**
- `git reset --soft` followed by a new commit: the earlier commits stay counted as created here, so a foreign commit with the same author and second replayed later is not caught by the fingerprint count.
- A foreign replay whose matching own commit left the range after `git reset --hard FETCH_HEAD`.
- A fully own history rebased with `--reapply-cherry-picks --empty=keep`.

**Without `sinceTime`** (no `--since-time`, no session lock) the window starts at the OLDEST HEAD reflog entry at the start ref; the newest one would drop the session's own commits after a switch back to an unchanged main. Then a commit an earlier session made from the same ref, parked on a branch and fast-forwarded in later, counts as this session's. The close gate passes `--since-time` from STATE.md or falls back to the session lock, so this path is reached only by `check --since <ref>` without either, and by direct callers of `resolveSessionChangeSet()`; they should pass `sinceTime`.

**Records.** They live in `.orchestrator/metrics/design-review.jsonl` beside the events ledger.
- **Scope:** one record covers the session's UI files in their current content (path plus blob hash), whatever surface it names; a later change to one of them re-arms the gate. A record counts only for the same worktree and session (a branch switch keeps it).
- **`reviewed`:** needs `--reviewer`, a verdict of that reviewer, and a `--run-dir` holding PNG screenshots. The screenshots must be checked by magic bytes, non-empty, written in this session and untracked; their sha256 is stored. A `recapture` or `BLOCKED` verdict is reported at close as "not judged". At most two rounds per surface and session.
- **`not-reviewable` by hand:** in a repo that can render, it is reported at close like an override.
- **`owner-override`:** needs the owner's words. It is refused without `--decision <owner-queue id>` when the session is lead-guided, headless, CI, or not a Claude Code session. Lead-guided means the HUD steering file `<config>/hud/steuerung/<session-id>.json`, else `alle.json`, says `lead`, or `--lead-guided` is passed. Remaining limit: an interactive Claude Code tab without a steering file counts as interactive. `check` lists every override.

**Settings.** Each setting resolves as env > `owner.yaml` `design-review.<key>` > committed block > default. The `owner.yaml` block is read on its own, even when the rest of that file is invalid; an unparseable file is named in the output. Unknown values are ignored and named as notes.

```yaml
design-review:
  enabled: true                # false = no wave review and no close gate (env SO_DESIGN_REVIEW)
  close-gate: warn             # warn | refuse (env SO_DESIGN_REVIEW_CLOSE_GATE)
  act-on-verdicts: false       # review findings create work only when true (env SO_DESIGN_REVIEW_ACT_ON_VERDICTS)
  include: []                  # replaces the default UI globs when non-empty
  exclude: []                  # added to the default exclusions
  designer:                    # optional: path to agentic-designer's `designer` CLI when not on PATH
```

**The UI classifier is a heuristic.** The default globs and exclusions below are path rules, measured over six repos, not a guarantee. Adjust them with `design-review.include` and `design-review.exclude`. Precedence: a path is UI when it matches `include` (or, when `include` is empty, the default UI globs) and matches neither the default exclusions nor `exclude`; exclusions always win. Known edge cases: pages inside `app/api/` are not UI; route directories named `stories` are excluded; an endpoint written with a UI extension (for example a `.tsx` handler outside `api/`) can count; an app whose source directory is a top-level `docs/` is excluded, and `include` cannot change that because the default exclusions always win.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `design-review.enabled` | boolean | `true` | Opt-out switch. Only `false` (or `off`/`no`/`0`) disables it. |
| `design-review.close-gate` | `warn` \| `refuse` | `warn` | `warn` prints "would refuse", exits 0 and records the case for classification; `refuse` exits 3. No automatic switch; conditions above. |
| `design-review.act-on-verdicts` | boolean | `false` | Applies to both reviewers. `false`: findings and verdicts are recorded and shown only — no next-wave tasks, no automatic owner decision (`designer critique` returns `actions: ["record-only"]` plus the would-be `advisory_actions`). Off because `designer critique` had 23 wrong of 37 findings in its first production run (agentic-designer#85) and `ux-evaluator` rubric-v2 has no measured precision on real pages. `true`: `fix` / ux-evaluator findings → next-wave tasks, `rebuild` → owner decision, `recapture` → not reviewable. |
| `design-review.include` | glob list (inline or `- item` lines) | `[]` → defaults | Replaces the default UI globs (`DEFAULT_UI_GLOBS`). They cover components (`.tsx/.jsx/.vue/.svelte/.astro`), app styles, `.mdx`/`.html` under app directories, server templates under `app/src/views/...`, `.ts/.js` under `components/views/layouts/screens/pages`, root `messages/` and `locales/i18n/...` catalogues. A SwiftUI or Compose repo names its view paths here. |
| `design-review.exclude` | glob list | `[]` | Added to the default exclusions, which always apply. They cover tests, stories, fixtures and eval pages (`test/` and `tests/` except inside an `app/`, `pages/` or `routes/` tree, where `app/test/page.tsx` is a route), build and tool output, `.d.ts`, test setup and mocks (`vitest.setup.*`, `test-utils.*`, `mocks/`), generated code (`__generated__/`, `gql/`, `*.gen.*`, `*.generated.*`; a plain `generated/` directory is not excluded), API routes (`pages/api/`, `app/api/`, `app/**/route.ts`) and logic files (`.ts`, `.js`, `.json` …, not components or styles) in `api/` and `server/` directories, top-level `docs/ design/ assets/ marketing/ templates/ examples/ research/ reports/ audits/ scripts/` and `docs/ research/ reports/ audits/ scripts/` at a monorepo package root (`apps/*/`, `packages/*/`), `remotion/` anywhere, and e-mail template directories (`emails/`, `mails/`, `email/templates/`) outside an `app/`, `pages/`, `routes/`, `components/` or `features/` tree. The default exclusions also win over an explicit `include` (a root `templates/` stays excluded). |
| `design-review.designer` | path | none → `designer` on PATH | agentic-designer's `designer critique` (verdict `ship\|fix\|rebuild\|recapture`). A broken path falls back to PATH and is named in the output. `--image` shots (page top) get the page's value sentence, `--section-image` shots never do. At most two images run at a time, 240 s each. A failed image counts as `recapture`. |

<!-- path-check: example -->
Optional inputs, detected and passed to the reviewer when present, never required: `docs/design/context.md` (per-repo design context, including known deliberate deviations) and the agentic-designer review contract `design-director/references/review.md`. Before any critique, the review runs `designer extract check` once (limit 30 s) on the directory named by `brandProfile` in the context frontmatter and, on findings, errors or a timeout, continues without the brand and reports `brand_profile_warning`. Event: `orchestrator.design_review.recorded` (`docs/events-schema.md`).

## Custom Phases (#637)

Opt-in, repo-declared deterministic phases that run as their own phase during session close (and/or housekeeping). Where the freeform `special:` key gives no execution guarantee, `custom-phases` is a **contract**: each phase runs a deterministic `command` via Bash with exit-code gating and summary reporting, so a repo can run a domain command (e.g. an eval-learn aggregate) as a first-class close step. Absent/empty ⇒ `[]` ⇒ no custom phases run; existing sessions are unaffected.

**Parser gotcha:** like every other block-shaped Session Config key, the `custom-phases:` key-line itself MUST NOT carry an inline comment — see § Parser Gotcha: No-Inline-Comment Block Headers (top of this file) for the general `matchBlockHeader` contract. A trailing `# comment` on that exact line means the parser never enters the block and `custom-phases` silently resolves to `[]` — no error, no warning.

The block is a YAML list under a top-level `custom-phases` key:

```yaml
custom-phases:
  - name: eval-learn-aggregate         # required, non-empty, SAFE slug
    when: housekeeping                  # housekeeping | session-end | both (default: session-end)
    command: npm run eval:aggregate     # required; run verbatim — NO interpolation from records
    mode: hard                          # warn | hard | off (default: warn)
    review: docs/eval/last-run.md       # optional; SAFE path; default null
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `name` | string | — (required) | Phase identifier. Must match `^[A-Za-z0-9._-]+$` (SAFE slug — no spaces, no shell metacharacters). A record missing `name` or carrying an unsafe `name` is dropped with a stderr WARN. |
| `when` | string (`housekeeping` \| `session-end` \| `both`) | `session-end` | Trigger gate against STATE.md `session-type`. `housekeeping` ⇒ only housekeeping sessions; `session-end` ⇒ every non-housekeeping session-type; `both` ⇒ all. Invalid values fall back SILENTLY to `session-end`. |
| `command` | string | — (required) | Shell command run verbatim via Bash. NO value from any record is interpolated. The run's environment carries `SO_SESSION_START_REF` (STATE.md `session-start-ref` when it is a full SHA, else empty) and `SO_SESSION_ID` (the STATE.md session label) (#2121). `command` cannot reference them because `$` is rejected; the script it starts reads them. The phase runs before the close commit, so a script compares the ref against the working tree plus untracked files and reports an empty ref as not measurable. Each run writes `orchestrator.custom_phase.completed`. Rejects shell metacharacters (`; $ \` \| & > <`); records with an unsafe `command` (or missing `command`) are dropped with a stderr WARN. |
| `mode` | string (`warn` \| `hard` \| `off`) | `warn` | `off` skips the phase. `warn` runs + reports in the Final Report but never blocks. `hard` + non-zero exit code BLOCKS the close (AskUserQuestion: Fix / Override+log Deviation / Abort). Invalid values fall back SILENTLY to `warn`. **Note:** the blocking value is `hard`, not `strict` — unlike `vault-sync`/`drift-check` (see #217). |
| `review` | string \| null | `null` | Optional repo-relative or absolute file path the coordinator reads as a review step after the command. SAFE-path validated (`^[A-Za-z0-9._~/-]+$`); an unsafe path drops the whole record with a stderr WARN. |

**Security note.** Like the mandatory `test-command` / `typecheck-command` / `lint-command`, a `custom-phases[].command` is executed by the shell and is therefore a command-bearing surface. It is acceptable under the same **VCS-trust-anchor** model: any change to `custom-phases` is commit-gated and visible in `git log` for review. The parser additionally rejects shell metacharacters in `command`/`review`/`name` as a defense-in-depth layer. See `.claude/rules/quality-gates-autofix.md` § "Session Config Command Injection (RCE via shell: true)".

Read by: `scripts/lib/config/custom-phases.mjs` (parser), `skills/session-end/SKILL.md` Phase 2.5 (executor + routing).

#### Example: translation check at session close

A repo whose visible texts exist in several languages can check them at close with a custom phase (#2302). The orchestrator does not translate anything itself; it only runs the command you declare.

```yaml
custom-phases:
  - name: i18n-check
    when: session-end
    command: translator check --exit-code
    mode: warn
```

The command is a translation tool that lives in the repo or on the path (`translator` above is a placeholder for whichever checker the repo uses). It reports translations that are missing or stale after source texts changed. If the tool can limit its check to files changed in the session, it can read `SO_SESSION_START_REF` (see the `command` row above), which carries the session's start ref and is empty when that ref is not a full SHA. `mode: warn` shows a failing check in the Final Report without blocking the close; use `mode: hard` to block. The allowed `when` values are `housekeeping`, `session-end` and `both`; there is no `close` value.

**This repo's committed phases.** Two `archive-closed-*` phases are declared in `CLAUDE.md`, both `when: both`, `mode: warn`, both driven by the same generic `scripts/archive-closed-prds.mjs` (archive docs of closed Epics/Issues into the Meta-Vault; fail-closed — skips on unclear Epic state):

- `archive-closed-prds` (#782, Epic #774) — `node scripts/archive-closed-prds.mjs --apply` — archives `docs/prd/` PRDs (defaults).
- `archive-closed-plans` (#786) — `… --apply --prd-dir docs/plans --vault-subdir 01-projects/session-orchestrator/plans` — archives `docs/plans/` executable-plan artefacts of closed features/Epics. The plan's tracking `#NNN` (inline in the plan's `Source:` header, see `skills/write-executable-plan/`) is the anchor this phase reads; a plan with no `#NNN` is never archived (fail-closed `no-epic-ref`).

## Remote Hosts (#1160)

Opt-in declaration of ssh-reachable hosts a heavy wave role may be OFFLOADED to instead of shrinking the wave under local resource pressure. This key only DECLARES: it never probes a host, never dispatches, and never changes a wave by itself. Absent/empty ⇒ `[]` ⇒ every wave stays local, exactly as before.

**Parser gotcha:** like every other block-shaped Session Config key, the `remote-hosts:` key-line itself MUST NOT carry an inline comment — see § Parser Gotcha: No-Inline-Comment Block Headers (top of this file). A trailing `# comment` on that exact line means the parser never enters the block and `remote-hosts` silently resolves to `[]`.

```yaml
remote-hosts:
  - alias: build-host                  # required, SAFE slug; reaches argv as `-H <alias>`
    roles-allowed: [test, ui, perf]    # subset of test|ui|perf (default: all three)
    repo-path: ~/Projects/Alice     # optional; SAFE path; default null
    claude-path: ~/.local/bin/claude   # optional; SAFE path; default null
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `remote-hosts` | list | `[]` | The declared hosts, in preference order — the gate takes the FIRST host that accepts the role and is witnessed ready. |
| `alias` | string | — (required) | ssh destination as configured on this host. Must match `^[A-Za-z0-9._-]+$`; it reaches argv as `-H <alias>`. A record missing or failing this is dropped with a stderr WARN. |
| `roles-allowed` | string[] | `[test, ui, perf]` | The `agent-mapping` roles this host accepts. Entries outside `test` / `ui` / `perf` are filtered with a WARN; a record whose list is empty after filtering is dropped. `impl`, `db`, `security`, `compliance` and `docs` work never leaves the local host. |
| `repo-path` | string \| null | `null` | Checkout location on the remote host. SAFE-path validated (`^[A-Za-z0-9._~/-]+$`); an unsafe value drops the whole record with a WARN. |
| `claude-path` | string \| null | `null` | `claude` binary location on the remote host. Same validation as `repo-path`. |

**Two enums, never conflated.** `roles-allowed` holds `agent-mapping` roles (`test`, `ui`, `perf`) — NOT wave roles (`Impl-Core`, `Quality`, …). The wave→role translation is `OFFLOADABLE_WAVE_ROLES` in `scripts/lib/wave-resource-gate.mjs`; a wave role absent from that map is local-only by default.

**Placement contract.** The gate applies its offload arm only after the HR-004 heavy-repo cap, and only when the resource verdict was `reduce` or `coordinator-direct` — or, with `offload-first: true`, on `proceed` as well (see § `offload-first` below). It does NOT probe the network: the coordinator supplies a readiness witness (`remoteReady: { 'build-host': true }`, or an async `probeFn`). With no witness, no host counts as ready and the decision stays local — the gate fails toward local, never toward an unverified host. A role in `NEVER_FOREIGN_ROLES` (`scripts/lib/wave-executor/dispatch-common.mjs`) is never offloaded regardless.

**agent-mapping interaction.** A declared alias is what an `agent-mapping` value of the form `<role>: ssh:<alias>` validates against; naming an undeclared host throws at parse time, naming the `ssh` channel with no target throws as for any other channel.

Read by: `scripts/lib/config/remote-hosts.mjs` (parser), `scripts/lib/config.mjs` (`ssh:` channel validation), `scripts/lib/wave-resource-gate.mjs` (placement).

See `skills/remote-offload/SKILL.md` for the wave-executor-side decision rule, the three offload channels, and how a declared alias here is what an `agent-mapping` `ssh:<alias>` value validates against.

### `offload-first` (#1465)

Opt-in switch that makes placement the FIRST choice for an offloadable wave role, not only the answer to local pressure. Scalar key, so a trailing `# comment` on its line is fine (the block-header gotcha above does not apply).

```yaml
offload-first: false   # true = offloadable roles go to a witnessed-ready remote host even on `proceed`
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `offload-first` | boolean | `false` | When `true`, the gate's offload arm fires on a `proceed` verdict too, not only on `reduce` / `coordinator-direct`. `false` (or absent) changes nothing. |

**Behaviour with `offload-first: true`.**

- Only roles in `OFFLOADABLE_WAVE_ROLES` (`scripts/lib/wave-resource-gate.mjs`) move: wave roles `quality` / `test` → `test`, `ui` → `ui`, `perf` → `perf`. The table is NOT extended by this switch — build, lint and audit work is covered by the Quality wave's `test` role. `impl-core`, `security-review`, `migration`, `release`, `secrets`, `incident`, `refactor-crosscut`, the agent-mapping keys `security`, `db`, `compliance` and roles named after review or judgment work (#2509) never leave the local host. Review tasks of an offloaded `quality` wave stay local as well.
- The target is the FIRST declared `remote-hosts` entry whose `roles-allowed` carries the mapped role AND that is witnessed ready (`remoteReady: { 'build-host': true }` or an async `probeFn`). The gate still never probes the network itself, so the witness is mandatory for the switch to have any effect: without one, nothing offloads even with the switch on.
- The HR-004 heavy-repo cap still binds the offloaded agent count.
- No ready host for the role → the verdict is unchanged (`proceed`, or the `reduce`/`coordinator-direct` the resource rules computed) and `reasons` carries `offload-first: no ready host for '<role>' — staying local`.
- Switch on but no `remote-hosts` declared → the verdict is unchanged and `reasons` carries `offload-first: true but no remote-hosts declared — staying local`. `validateSessionConfig()` (`scripts/lib/config-schema.mjs`) additionally emits a warn-level cross-field finding `offload-first-cross-field` for that combination; it never flips `ok`.
- `resource-awareness: false` remains a FULL opt-out (no probe, no HR-004 cap, no placement), as documented in § Environment Awareness — the switch does not change that.
- On the `probe failed (ignored)` path placement DOES apply when the switch is on, because placement needs no measurement; the `probe failed (ignored)` reason is kept.

**Committed-only.** There is no host-local precedence (env > `owner.yaml` > committed) for this key: the existing `resolveDispatcherAutonomy` resolver is enum-specific and `owner.yaml` freezes its allowed sections, so reusing it would need a schema change for a need nobody has raised yet (BV-001) — the value in the committed Session Config is the value that applies.

Read by: `scripts/lib/config.mjs` (parser), `scripts/lib/config-schema.mjs` (cross-field warning), `scripts/lib/wave-resource-gate.mjs` (placement).

## Evolve Extra Sources (#638)

Opt-in EXTRA learning sources for `/evolve`. A domain measurement (e.g. an eval-learn regression harness) runs OUT-OF-BAND and writes a sidecar JSON of regression flags or owner decisions; `/evolve` then READS each declared sidecar and emits `domain-regression` candidates for persistent regressions or `owner-preference` candidates for qualifying owner decision patterns. This is a strict **read-only consumption contract**: `/evolve` never runs the domain measurement — it only consumes the sidecar output. Absent/empty ⇒ `[]` ⇒ no extra sources are read; existing `/evolve` runs are unaffected.

The block is a nested YAML list under a top-level `evolve` key with an `extra-sources` sub-key. The returned config value is exposed as the dotted key `evolve.extra-sources` (mirroring the `cross-repo.projects` precedent), defaulting to `[]`:

```yaml
evolve:
  extra-sources:
    - path: eval/learn/reports/latest.json   # required; SAFE path
      kind: regression-flags
      learning-type: domain-regression
    - path: reports/owner-decisions.json
      kind: owner-decisions
      learning-type: owner-preference
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `path` | string | — (required) | Repo-relative path to the sidecar JSON (absolute paths and `..` segments are rejected). SAFE-path validated (`^[A-Za-z0-9._~/-]+$`); a record missing `path` or carrying a shell-metacharacter in `path` is dropped with a stderr WARN. The sidecar is schema-gated by `/evolve` against the selected kind's shape below; an unknown/missing schema ⇒ skip + WARN. |
| `kind` | string (`regression-flags`, `owner-decisions`) | `regression-flags` | Selects the sidecar schema; an unknown value DROPS the entry with a stderr WARN. |
| `learning-type` | string (`domain-regression`, `owner-preference`) | `domain-regression` | Must pair `regression-flags` with `domain-regression`, or `owner-decisions` with `owner-preference`. Unknown values and crossed combinations DROP the entry with a stderr WARN. Both types have a 60-day TTL; `owner-preference` is analyzer-only and excluded from `PROPOSAL_TYPES`. |

**Sidecar schema gates and candidates.** `regression-flags` requires `{ flags: [{ metric, baseline, recent, delta }] }` and emits a candidate only for a regression persisting across ≥2 consecutive sessions. `owner-decisions` requires the producer's unchanged schema:

```json
{ "schema_version": 1, "erzeugt_am": "<ISO>", "seit": "<ISO|null>",
  "population": { "abschluesse_gelesen": 0, "owner_entscheide": 0, "nicht_bestimmbar": 0 },
  "muster": [ { "klasse": "<string>", "repo": "<name>", "entscheide": 0, "empfehlung_gefolgt": 0, "empfehlung_abgewichen": 0, "nicht_bestimmbar": 0, "wartezeit_median_s": 0 } ] }
```

All fields are required: version `1`, an ISO timestamp for `erzeugt_am`, an ISO timestamp or JSON `null` for `seit`, nonnegative integer population and decision counters, string `klasse` / `repo`, and finite nonnegative numeric `wartezeit_median_s`. `muster` is an array; `ohne-klasse` is a valid class. Invalid JSON or a schema mismatch skips the source with WARN.

For each pattern, emit one `owner-preference` candidate only when `y = empfehlung_gefolgt + empfehlung_abgewichen >= 10` and `x / y >= 30%`, with `x = empfehlung_abgewichen`; `nicht_bestimmbar` never counts toward `y`. Set `subject` to `<klasse>/<repo>` and `insight` to "Bei <klasse> in <repo> wich der Owner in x von y bestimmbaren Entscheiden von der Empfehlung ab", substituting the concrete values. Evidence includes all pattern numbers, the determinable count and deviation rate, the full `population`, and `erzeugt_am`. Candidates use the same confirmation and write path as other learnings. An `owner-preference` learning only recommends future recommendation logic and never authorizes an action or changes an approval requirement.

**Security note.** `path` is a read-only file path consumed by `/evolve`; it rejects shell metacharacters as a defense-in-depth layer. Confinement at the read sink is the actual path-traversal guard. Changes are commit-gated under the same **VCS-trust-anchor** model as the other path/command-bearing keys.

Read by: `scripts/lib/config/evolve.mjs` (parser), `skills/evolve/SKILL.md` Step 3.1b (read + emit).

## Reconcile (#693 / #696 / #697)

Opt-in configuration for the learning→conditional-rule reconciliation engine (Epic #693). When enabled, the reconciliation engine runs at session-end Phase 3.6.8 and proposes new `.claude/rules/` entries derived from accumulated learnings. The proposal is always operator-AUQ-gated — rules are **never** auto-applied. FA3 (#696) delivers proposals via `AskUserQuestion`; FA4 (#697) adds the guardrail config block documented here. When `enabled: false` (the default), Phase 3.6.8 is a silent no-op and the engine never runs.

**The former `reconcile-nudge` session-start probe is SUBSUMED (2026-09-09), not replaced 1:1.** `reconcile-nudge-banner.mjs`'s `computeReconcileNudge()` function is unchanged and still the reconcile-specific signal — but it is no longer surfaced as its own standalone banner. `scripts/lib/maintenance-due-banner.mjs` now calls it wholesale as one of nine ANDed maintenance signals (`reconcile: computeReconcileNudge().nudge === true`) behind the single session-start `maintenance-due` probe, alongside `evolve`, `sweep`, `dialectic`, `memory-cleanup`, `pending-sidecar`, `generated-rules-expiring` and `backlog-refinement` (no `orchestrator.backlog.refine_completed` within `BACKLOG_REFINE_INTERVAL_DAYS` = 7 days, a module constant; skipped on non-GitLab repos, #2094) and `quality-sweep` (no `orchestrator.quality_sweep.completed` within the size-tier interval of 30, 14 or 7 days, #2390). The reconcile signal is therefore not lost — it is reported as `⚠ maintenance due: N of 9 (…) — run /session housekeeping.` rather than as its own line, with a 7-day cooldown after any housekeeping session (`HOUSEKEEPING_COOLDOWN_DAYS`) so a repo that just ran the loop stays silent instead of re-nagging.

**`generated-rules-expiring` (7th signal, 2026-09-16, #1372 follow-up).** Due when a machine-generated rule under `.claude/rules/` is expired or expires within `GENERATED_RULE_EXPIRY_HORIZON_DAYS` (7, a module constant — **no Session Config key**, same posture as every other threshold in this probe). Population and predicate come from `scripts/lib/instruction-budget-guard.mjs` (`listMachineGeneratedRules` / `daysUntilGeneratedRuleExpiry`), the same set its generated byte ceiling judges. The row names the files and their dates, because the repair is per-file: consolidate the content into a live thematic rule, move the `- learning-key:` / `- learning-id:` pairs with it, then delete. `rule-loader.mjs` filters an expired rule at READ time but nothing deletes it, so it keeps costing bytes and is still loaded verbatim by Claude Code (#1372). This alarm deliberately does NOT live in the test suite: an assertion against today's date turns `npm test` red on a calendar date with nothing committed, blocking unrelated work, and no test run can perform the consolidation.

All fields live under a top-level `reconcile` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
reconcile:
  enabled: false           # opt-in; Phase 3.6.8 is a no-op when false
  mode: warn               # warn | off
  targets: [repo-local]    # where approved rules are written
  rule-expiry-days: null   # null = per-type TTL (default 60d via deriveExpiresAt)
  confidence-floor: 0.5    # min learning confidence before a learning is eligible
  min-rule-days: 7         # floor on emitted expires-at so a rule is never born-dead
  min-insight-chars: 24    # reject placeholder/minimal insights before rule conversion
  max-proposals-per-run: 10 # volume brake — cap on proposals minted per engine run
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `reconcile.enabled` | boolean | `false` | Master toggle. When `false`, session-end Phase 3.6.8 is a silent no-op — the reconciliation engine never runs. When `true`, the engine evaluates learnings that meet `confidence-floor` and presents rule proposals to the operator via `AskUserQuestion`. Rules are never written without explicit operator approval. Epic #693 FA3 (#696). |
| `reconcile.mode` | string (`warn` \| `off`) | `warn` | Advisory posture. `warn`: proposals surface in the session-end AUQ and the operator may accept or reject each one; accepted proposals are written to `targets`. `off`: advisory surface is suppressed entirely (equivalent to `enabled: false` for the AUQ step, but Phase 3.6.8 may still emit metrics). In both modes, rules are **never** auto-applied — every write is operator-AUQ-gated. |
| `reconcile.targets` | string[] | `["repo-local"]` | Where approved rules are written — a **CLOSED enum**: `repo-local` → `<repoRoot>/.claude/rules/<slug>.md`; `baseline` (#1099) → `<baselineRoot>/proposals/<slug>.md`, where `<baselineRoot>` is `plan-baseline-path` resolved host-locally (`SO_BASELINE_PATH` env > `owner.yaml` `paths.baseline-path` > committed value). Both targets are equally AUQ-gated and advisory — the `baseline` write drops files into `proposals/` in that checkout and commits nothing. This is the rule-write location — it is NOT issue-state or label sync. An **unknown member is DROPPED with a stderr WARN** naming it and the valid set (`scripts/lib/config/reconcile.mjs` `VALID_TARGETS`), never a throw: the parser is tolerant by contract and runs at session-start, where a throw would fail the session on a config typo. `global` (cross-repo) is documented-but-unimplemented and is deliberately NOT a member — admitting a value nothing implements is the same defect class as the unvalidated pass-through this enum replaced. When `baseline` is declared but its root is unresolvable on all three tiers, is still the committed `OVERRIDE-IN-…` placeholder, or is not absolute, `resolveEffectiveTargets()` (`scripts/lib/reconcile/engine.mjs`) drops it with ONE WARN **before** the approval AUQ, so the operator is never asked to approve a write to a destination that cannot exist; a root that does not exist on disk is refused at the writer and is never created. |
| `reconcile.rule-expiry-days` | integer \| null | `null` | Optional override for the TTL stamped into each generated rule's `expires-at` frontmatter. **Default is `null`** — when null or absent, the engine uses per-type TTL (`deriveExpiresAt`, default 60 days). A positive integer N uses the learning's `created_at` plus N days as the eligibility cutoff and as the basis for the generated rule's `expires-at`, subject to the `min-rule-days` floor on the emitted date. CRITICAL: the default must remain `null` to preserve per-type TTL behaviour; a non-null committed default would silently force flat expiry. |
| `reconcile.confidence-floor` | float | `0.5` | Minimum learning confidence (0.0..1.0) required before a learning is eligible for a rule proposal. Learnings with `confidence < confidence-floor` are skipped by the engine. Bounds: `0.0 ≤ value ≤ 1.0`; out-of-range values silently fall back to `0.5`. Set to `0.0` to surface proposals for all learnings regardless of confidence. |
| `reconcile.min-rule-days` | integer | `7` | Floor (in days) applied to the emitted rule's `expires-at` — issue #741.1. A learning close to its natural per-type TTL expiry could otherwise generate a rule that expires almost immediately ("born-dead"); `computeExpiresAt()` (`scripts/lib/reconcile/emitter.mjs`) floors the result at `now + min-rule-days` so an approved rule always has at least this many days of active life. Mirrors the hardcoded `MIN_RULE_DAYS_DEFAULT` constant in the emitter. Bounds: positive integer; non-finite or ≤0 values fall back to the default. |
| `reconcile.min-insight-chars` | integer | `24` | Minimum `insight` length (characters) required before a learning is eligible for rule conversion — issue #741.2. Opt-in and additive to the always-on placeholder/empty-insight rejection in `classifyLearning()` (`scripts/lib/reconcile/eligibility.mjs`): a non-empty but too-short insight (e.g. a stub or a recovery placeholder) is rejected with reason `placeholder-insight` before it reaches proposal generation. Set to `0` to disable the length check (only the always-on empty/placeholder-regex check applies). |
| `reconcile.max-proposals-per-run` | integer | `10` | Volume brake — issue #900 D. After the eligibility filter runs, `runReconcile()` (`scripts/lib/reconcile/engine.mjs`) sorts eligible learnings by confidence DESC and proposes at most this many per run; the rest are recorded as `capped` rejections (visible in `summary.capped` and each carrying a `capped — ...` reason) rather than silently dropped. Both production call sites — the session-end Phase 3.6.8 dispatcher (`decideReconcile()` in `scripts/lib/session-end/phase-skip.mjs`) and the on-demand `/reconcile` command (`skills/reconcile/SKILL.md`) — forward this Session Config value to `runReconcile()` as `maxProposalsPerRun`. The brake is **always active** even beyond that: a caller that omits the parameter entirely (e.g. a direct programmatic `runReconcile()` call) still gets the engine's own internal default, which mirrors the Session Config parser's default of `10`. Bounds: positive integer (≥ 1); malformed, absent, or non-positive values fall back to `10`. |

### Never-always-on invariant

Generated rules carry a `globs:` frontmatter key (path-scoped conditional loading) and are **never** emitted with `always-on: true`. The engine throws if a proposal would produce an always-on rule — this is an FA3 invariant enforced in `scripts/lib/reconcile/emitter.mjs`. Background: always-on rules accumulate in the coordinator context regardless of path scope and count toward the instruction-budget ceiling (`instruction-budget.ceiling`, issue #687 / see [Instruction Budget](#instruction-budget-687) above). Allowing the reconciler to generate always-on rules would be a vector for unchecked instruction-budget growth.

### Cross-references

- Engine: `scripts/lib/reconcile/` (eligibility, emitter, renderer, idempotency, engine)
- Session-end Phase 3.6.8: `skills/session-end/SKILL.md` — gated on `reconcile.enabled: true`
- Resolver: `scripts/lib/config/reconcile.mjs`
- `/reconcile` command: `skills/reconcile/SKILL.md` (on-demand invocation)
- Epic #693 (reconciliation engine umbrella), FA3 #696 (advisory delivery), FA4 #697 (guardrails + this config block)
- Issue #741.1 (`min-rule-days` born-dead floor) / #741.2 (`min-insight-chars` placeholder gate)
- Instruction-budget guard: [Instruction Budget](#instruction-budget-687) (`instruction-budget.ceiling`, issue #687) — the never-always-on invariant protects this ceiling from reconciler-driven growth
- Rule-authoring cross-reference: [`docs/rule-authoring.md`](rule-authoring.md#learning-type-taxonomy-ttl--provenance-standard-issue-723-b6--733) § "Learning Type-Taxonomy, TTL & Provenance Standard" — the type-taxonomy registry these config keys tune

**Used by:** `scripts/lib/config/reconcile.mjs` (parser), `scripts/lib/reconcile/engine.mjs` (engine), `skills/session-end/SKILL.md` Phase 3.6.8.

## STATE.md Schema §Recommendations (v1.1)

> Added by Epic #271 Phase A (issues #272–#275). **Additive** — `schema-version` remains `1`. Absence of all 5 fields is a valid `schema-version: 1` STATE.md meaning "no recommendation available" (pre-v1.1 compatibility). Readers MUST treat missing fields identically to explicit nulls.

Session-end Phase 3.7a is the **only writer** of these fields. Session-start Phase 1.5 is the reader (renders a one-line banner on `status: completed`). Phase B Mode-Selector (planned) will consume these fields as its primary input.

### Fields

| Field | Type | Value range | Description |
|-------|------|-------------|-------------|
| `recommended-mode` | string | `housekeeping` \| `feature` \| `deep` \| `discovery` \| `evolve` \| `plan-retro` | v0 heuristic output: suggested mode for the next session. |
| `top-priorities` | integer[] | 0–5 entries | Carried-over issue IIDs, pre-sorted (priority::critical/high first, FIFO tiebreak). |
| `carryover-ratio` | float | `0.00`–`1.00` | `carryover_count / planned_issues` (0 when planned=0). Rounded to 2 decimals. |
| `completion-rate` | float | `0.00`–`1.00` | `completed_issues / planned_issues`. Rounded to 2 decimals. |
| `rationale` | string | ≤ 120 chars, single line | Which v0 rule branch fired (e.g. `"v0: completion <50% → retro"`). |

### Example frontmatter

```yaml
---
schema-version: 1
session-type: deep
branch: main
issues: [272, 273, 274, 275]
started_at: 2026-04-24T18:10:00+02:00
status: completed
current-wave: 5
total-waves: 5
recommended-mode: feature
top-priorities: [278, 283, 285]
carryover-ratio: 0.00
completion-rate: 1.00
rationale: "v0: default clean completion"
---
```

### v0 heuristic (deterministic)

Evaluated in order; first match wins:

1. `completion_rate < 0.50` → `plan-retro` (rationale: `v0: completion <50% → retro`)
2. `carryover_ratio >= 0.30` → `deep` (rationale: `v0: carryover ≥30% → deep`)
3. otherwise → `feature` (rationale: `v0: default clean completion`)

Implementation: `scripts/lib/recommendations-v0.mjs` → `computeV0Recommendation()`. Deterministic — same inputs always produce same output. Phase B will replace this with a learnings-driven selector; the contract (5 fields, same types) stays stable.

### Backward compatibility

- Pre-v1.1 STATE.md files (produced by sessions before Epic #271 shipped) simply do not contain these fields. The parser returns `null` from `parseRecommendations`; the banner silently no-ops.
- `schema-version` is NOT bumped to `1.1` in the frontmatter — the existing `schema-version: 1` remains canonical. The v1.1 label is documentation-only, describing the additive surface.
- Idle Reset (session-start Phase 1.5, `scripts/state-md-idle-reset.mjs`) copies these fields into the `## Previous Session` body block of STATE.md as a human-readable block and KEEPS them in the frontmatter: they are the handoff the Phase 7.5 Mode-Selector reads after the reset (#1560). Deleting them, as the reset did before #1560, left the selector at confidence 0 after every clean `/close`. The next session-end Phase 3.7a overwrites them.

### Reader behavior

The banner renders with one of the following shapes:

- **All 5 fields present, `top-priorities` non-empty:**
  ```
  📋 Previous session recommended: deep — v0: carryover ≥30% → deep (completion: 85%, carryover: 40%)
    Suggested issues: #272, #273, #274
  ```
- **All 5 fields present, `top-priorities` empty:** banner line only (no "Suggested issues" line).
- **Partial fields (1–4 present):** banner still renders; missing numeric fields display as `—`; WARN event `state-md-partial-recommendation` written to `.orchestrator/metrics/sweep.log`.
- **`top-priorities` type-mismatch** (not an array): field treated as null; WARN `state-md-type-mismatch` written to sweep.log; other fields still render.
- **Unknown `recommended-mode`:** banner shows `(unknown-mode)` instead of the string.
- **Pre-v1.1 STATE.md (no fields at all):** silent no-op, no banner, no WARN.

### Consumer cross-reference

- **Writer:** `skills/session-end/SKILL.md` § Phase 3.7a "Compute and Write Recommendations" (runs after Phase 3.7 sessions.jsonl write, before Phase 3.4 `status: completed` setting).
- **Reader:** `skills/session-start/SKILL.md` § Phase 1.5 "Recommendations Banner" (renders on `status: completed` branch only).
- **Archival:** `skills/session-start/references/phase-1-5-session-continuity.md` § Idle Reset rule 6 (keeps the fields in the frontmatter, prepends a readable block to `## Previous Session`).
- **Mode-Selector:** `skills/session-start/phase-7-5-mode-selector.md` reads these fields through `buildLiveSignals()` (`scripts/lib/build-live-signals.mjs`) as its primary input.

## Frontend-Slop Hook (#684) — deprecated

> **Deprecated since 5.8.0 (#1121), removal in the next major.** Behaviour is unchanged. When `enabled: true`, the hook writes one line per run to stderr: `ℹ frontend-slop-hook is deprecated, removal in the next major — #1121`. Reason (#1121, measured for PRD 2026-08-22 framework-verschlankung): `orchestrator.frontend_slop.warning` fired 0 times in 27,530 events, and this repo runs the block with `enabled: false`. Do not enable it in new repos.

Opt-in configuration for the frontend-slop detector hook. When enabled, the `PostToolUse` hook runs the deterministic frontend-slop detector (`scripts/lib/frontend-detect/detect.mjs`) on a UI file right after it is edited and surfaces findings as a `hookSpecificOutput.additionalContext` roll-up. **Warn-only / non-blocking** — it never blocks an edit. The Hook Runtime Profile Control gate (below) also applies, so the hook can be silenced via the standard profile env-vars even when `enabled: true`. Default OFF — opt-in by design (unlike `loop-guard`, which defaults on). Epic #684 P1.

All fields live under a top-level `frontend-slop-hook` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`):

```yaml
frontend-slop-hook:
  enabled: false           # opt-in; PostToolUse warn-only / non-blocking
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `frontend-slop-hook.enabled` | boolean | `false` | Master toggle for the frontend-slop PostToolUse hook. Only an explicit `enabled: true` enables it; any other value (or an absent block) resolves to disabled. When `true`, the hook fires after `Edit`/`Write`/`MultiEdit` on UI files, runs the deterministic detector, and emits findings as `additionalContext` (warn-only, never blocks). Profile-gate also applies. Issue #684. |

**Used by:** `hooks/post-tooluse-frontend-slop.mjs` (parser/loader: `scripts/lib/config/frontend-slop-hook.mjs`).

**Cross-reference:** detector rule markers (`<!-- rule:<id> -->`) live in `rules/opt-in-stack/frontend.md` (Absolute Bans / Motion / Layout sections). Mirrors the opt-in / default-on contrast against `loop-guard`.

## Loop Guard (#619)

Always-on `PostToolUse` guard that maintains a ring buffer of recent `{tool, argsHash}` pairs per session, and per subagent within a session (keyed on the payload's `agent_id`, #2435), and injects an `additionalContext` loop-warning when the same (tool + args) call recurs `threshold` or more times within the last `window` tool calls. `collaborationwait_agent`, `SubagentHandback` and `Yield` repeat by design and never enter that ring (#2435). On Claude Code it also runs on `PostToolUseFailure` (#2434): a failed call never reaches `PostToolUse`, so failures are counted on a separate ring keyed on the tool plus the normalised error line, and the same failure `threshold` times inside the last `window` failed calls (15-minute TTL) warns once; the same `threshold`/`window` keys apply. Warn-only / non-blocking — it never stops a tool call, it only surfaces a hint. The Hook Runtime Profile Control gate (below) also applies, so the hook can be silenced via the standard profile env-vars even when `enabled: true`. Default ON — the contrast case for `frontend-slop-hook` (above), which defaults off.

All fields live under a top-level `loop-guard` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
loop-guard:
  enabled: true                        # on by default; warn-only, non-blocking; profile-gate also applies
  threshold: 3                         # identical (tool+argsHash) calls within window before a loop-warning fires
  window: 5                            # ring-buffer size (recent tool calls tracked per session and subagent)
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `loop-guard.enabled` | boolean | `true` | Master toggle. Only an explicit `enabled: false` disables the hook — any other value (or an absent `enabled` line inside a present block) leaves it on. |
| `loop-guard.threshold` | integer (≥ 2) | `3` | Number of identical `{tool, argsHash}` calls within `window` before a loop-warning fires. Non-integer or below-minimum values fall back to the default. |
| `loop-guard.window` | integer (≥ 2) | `5` | Ring-buffer size — how many recent tool calls are tracked per session. Non-integer or below-minimum values fall back to the default. Self-healing clamp: a `window` smaller than `threshold` is silently widened to `threshold` (a shorter ring could never recur `threshold` times, so the guard would never fire). |

**Used by:** `hooks/loop-guard.mjs`, `scripts/lib/config/loop-guard.mjs` (`_parseLoopGuard`). Issue #619.

## Stop Gate (#2513)

Opt-in `Stop` hook that runs checks when a headless run wants to stop, and keeps Claude working while they are red. It runs only when `stop-gate.enabled: true` AND nobody can answer in the session: CI markers, or `CLAUDE_CODE_ENTRYPOINT=sdk-*` (`claude -p`, as autopilot starts its runs) — the same test as `isInteractiveSession()` in `scripts/lib/telemetry/consent.mjs`. Interactive sessions and every other harness (no Claude Code entrypoint) are never gated. Successor of #366.

On a stop the hook runs the commands in order and stops at the first red one:

- **green** → exit 0, Claude stops, the attempt counter is deleted;
- **red** → exit 2: the last 80 lines (at most 8,000 characters) of output go to stderr, which Claude reads before it tries again, plus the sentence "If a check is wrong or you can't reach something, don't work around it. Say what's blocking you." stdout carries a one-line `systemMessage`;
- **red for the `max-attempts`-th time** in this session → exit 0 with a `systemMessage` "stop-gate: [blocked] '<command>' still failing after N tries (exit X) …", the event `orchestrator.stop_gate.blocked` in the events ledger, and the counter is reset. The `systemMessage` reaches the user (or the `stream-json` output), not Claude.

**The judged agent cannot switch the gate off through a file (#2514).** When the instruction file at `HEAD` arms the gate, that committed text alone decides, block and `*-command` values together; an uncommitted edit changes nothing, so commit a config change before the run that should use it. The working copy decides only when `HEAD` does not arm the gate or git cannot be read. A counter value the gate never writes counts as 0. `stop-gate` is a safety hook: project settings and `owner.yaml` cannot disable it. Not covered: a commit that changes the config, edits to what the commands run (package scripts, tests, a check script), an older green worktree of the same repository, a changed counter within its valid range, a deleted counter, or a counter path that cannot be written, which ends the run at the first red stop and is reported as `[blocked]`. Project settings that take effect before the gate starts are not measured (named in the file header). Deleting the counter between stops prolongs the loop, so give an unattended run its own limit (`--max-turns` or a timeout).

**Which tree is checked.** After `EnterWorktree` (or a `cd` into a linked worktree of the same repository) the commands run in that worktree. Config and counter stay at the directory the session started in. A `cd` into another repository changes nothing: the start directory is checked. The same holds for a worktree created with `worktree.useRelativePaths`, which the gate does not recognise.

**Native Windows** (not measured on a host): `npm` and `npx` start without a shell. A program that exists only as a `.cmd`/`.bat` shim, such as pnpm from `npm i -g`, does not start; the gate then reports "stop-gate: not run (cannot start 'pnpm': … shim …)" and lets Claude stop.

The counter lives in `.orchestrator/runtime/stop-gate/<session-id>.json` (gitignored with `.orchestrator/runtime/`). If the gate cannot judge — config unreadable, a referenced `*-command` empty, a program that does not start, no session id in the payload — it lets Claude stop (exit 0) with one stderr line and a `systemMessage` "stop-gate: not run (…)" on stdout, so a misconfigured gate shows up in `claude -p` output. If the counter cannot be written, the gate also lets Claude stop (exit 0, `systemMessage` "stop-gate: [blocked] … counter not writable …" and the same event), because an unwritten counter would never reach `max-attempts`. It never exits 1: Claude Code treats that as a broken hook in every session.

Entries may only name `test-command`, `typecheck-command` or `lint-command`; each resolves to its Session Config value. A literal command line is refused fail-open (exit 0, `systemMessage` "stop-gate: not run (literal commands are not allowed, use test-command|typecheck-command|lint-command)") and is not run: the hook starts commands outside Claude's permission check and sandbox, and the gate must not become a command surface beyond the ones `.claude/rules/security.md` § Session Config Command Trust lists. A check that is none of the three goes into a script that one of them names.

The resolved commands run as argv without a shell (`spawnInGroup`, process-group kill on timeout). Each is split on whitespace; quotes are not interpreted. A command that needs a shell (quotes, `|`, `&&`, `;`, redirects, globs, `$`, `VAR=value` prefix) is refused as a configuration error — put it in a script and name the script.

```yaml
stop-gate:
  enabled: false                       # opt-in; also needs a headless run
  commands:                            # or a single `command: test-command`
    - test-command                     # resolves to the Session Config value
    - typecheck-command
  max-attempts: 3
  timeout-seconds: 600                 # budget for all commands of one stop
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `stop-gate.enabled` | boolean | `false` | Only an explicit `true` arms the gate. |
| `stop-gate.command` | string | — | One entry (`test-command`, `typecheck-command` or `lint-command`). Ignored when `commands` lists any. |
| `stop-gate.commands` | list of strings | `[test-command]` | Entries run in order. Only `test-command`, `typecheck-command` and `lint-command`, each resolved to its Session Config value; any other entry is refused (see above). |
| `stop-gate.max-attempts` | integer (1–10) | `3` | Red stops per session before the gate lets Claude stop. `3` means two retries. Values above 10 are capped at 10: each attempt may take up to 1,710 s, so without a cap one entry could hold a session almost without bound. |
| `stop-gate.timeout-seconds` | integer (≥ 1) | `600` | Time budget for all commands of one stop; a command that runs past it counts as red (exit 124). Capped at 1,710 s, below the hook's `timeout: 1800` in `hooks/hooks.json`, because a hook killed by the harness renders no decision. |

Only the `## Session Config` section is read: an example block elsewhere in CLAUDE.md does not arm the gate. Inside the block, an unindented line ends it — except a YAML comment such as `#- lint-command`. A line that reads as a markdown heading (`#` then a space and text, e.g. `# note`) ends the block even inside a ``` fence, because fence lines are dropped before parsing; indent such a comment. Kill switch: `SO_DISABLED_HOOKS=stop-gate` in the launch environment.

**Used by:** `hooks/stop-gate.mjs`, `scripts/lib/config/stop-gate.mjs` (`_parseStopGate`). Issues #2513, #2514.

## Orphan Reaper (#1425 / #1432)

Watchdog against orphaned descendants of quality-gate commands. On **2026-09-20** four orphaned `tsgo --noEmit` processes from another repo on the same host — two with PPID 1, 86–588 % CPU, up to 8.0 GB RSS each — drove the machine to 13 % free memory and a 67.4 load average. Part A of the PRD stops them at the source (process-group kill in the gate); this block configures part B, the net that catches what still escapes.

The scan itself lives in `scripts/lib/orphan-reaper.mjs`. Two hooks TRIGGER it — `hooks/post-tool-batch-wave-signal.mjs` (PostToolBatch, the only hook with measurably high frequency *during* a wave) and `hooks/on-stop.mjs` (Stop + SubagentStop, which lands exactly when gate children have just finished). Neither runs the scan inline: one `ps` round-trip out of Node was measured at ~47 ms, which alone would exceed `max-hook-latency-ms`. The hook does one config read plus one `stat` of the throttle marker (`.orchestrator/tmp/reaper-last-scan`, shared by both hooks and gitignored), then hands the work to a DETACHED, `unref()`-ed child that owns the kill, the audit and the event.

**Default OFF, and deliberately so.** Unlike `loop-guard`, this signal can send signals to processes, so it ships inert. `.claude/rules/host-resources.md` HR-101 binds it: a warning class above ~10 % is a broken instrument to be re-aimed, not obeyed — measure the firing rate over `false-alarm-window` decisions in the JSONL audit BEFORE arming `mode: kill`. HR-105 binds the other half: a rate nothing records is unfalsifiable, which is why every decision (including a withdrawn one) is appended to `.orchestrator/metrics/reaper-audit.jsonl`.

```yaml
reaper:
  enabled: false                       # default OFF; only an explicit `true` arms the watchdog
  mode: report                         # report (decide + audit only) | kill (send signals)
  min-age-seconds: 300
  min-scan-interval-seconds: 30
  kill-grace-ms: 10000
  verify-wait-ms: 500
  max-hook-latency-ms: 50
  false-alarm-window: 50
```

| Field | Type | Default | Provenance / Description |
|-------|------|---------|--------------------------|
| `reaper.enabled` | boolean | `false` | Master toggle. Only an explicit `enabled: true` arms it; `false` means the hooks do no `stat` and no spawn at all. |
| `reaper.mode` | `report` \| `kill` | `report` | `report` runs the scan in dry-run (decide + audit, no signal); `kill` arms the signal path (PRD Stufe 2, after calibration). An unrecognised value falls back to `report` — never to `kill`. |
| `reaper.min-age-seconds` | integer (≥ 0) | `300` | the host watchdog's hard limit for `tsgo`; the 2026-09-20 orphans were 7–17 min old, well above it. Self-healing clamp: a value below `min-scan-interval-seconds` is widened to it, because a process younger than one scan period can be born and reaped between two scans. |
| `reaper.min-scan-interval-seconds` | integer (≥ 1) | `30` | the host watchdog's normal scan cadence. The throttle that keeps a `PostToolBatch` storm from taxing every tool call. |
| `reaper.kill-grace-ms` | integer (≥ 0) | `10000` | `DEFAULT_KILL_GRACE_MS` from `process-group.mjs:52` — repo convention, not newly invented. SIGTERM → grace → SIGKILL. |
| `reaper.verify-wait-ms` | integer (≥ 0) | `500` | Wait before reading the effect back. Without it the 2026-09-20 check falsely reported "still alive" measuring immediately after `kill -9` (PRD B6: a sent signal proves nothing). |
| `reaper.max-hook-latency-ms` | integer (≥ 1) | `50` | Ceiling the TRIGGER may delay a hook by — the config read, the marker `stat` and the detached spawn, measured with `performance.now()` in `maybeTriggerOrphanScan()`. Overrunning it writes ONE stderr WARN line and nothing else: no event (a `PostToolBatch`-class hook emitting per fire is the always-on signal HR-101 calls a broken instrument) and no abort (the child is already detached by then). The scan itself is not covered — that is the point of spawning detached. |
| `reaper.false-alarm-window` | integer (≥ 1) | `50` | Rolling window of audit decisions the HR-101 10 % false-alarm rate is judged over — a window in DECISIONS, not calendar time, so the rate has a population on quiet hosts too. Reaches the scan as `--false-alarm-window` on the detached child's argv and becomes `runOrphanScan`'s `falseAlarmWindow`; the CLI refuses `0`, which `falseAlarmRate()` would read as “every firing ever recorded” rather than as a window. |

**Used by:** `hooks/post-tool-batch-wave-signal.mjs`, `hooks/on-stop.mjs` (both via `maybeTriggerOrphanScan()` from `scripts/lib/orphan-reaper/trigger.mjs`), `scripts/lib/orphan-reaper.mjs`, `scripts/lib/config/reaper.mjs` (`_parseReaper`). the internal process-group-kill and orphan-reaper PRD (2026-09-20, not in the public mirror), Epic #1425, issue #1432.

## Gate Timeout — Path B (#1425 A3)

The quality gate has two execution paths. Path A (`scripts/lib/quality-gate.mjs`) has always had a 900 000 ms cap. Path B — `scripts/run-quality-gate.mjs` → `scripts/lib/gates/gate-{baseline,incremental,full,per-file}.mjs` — had **no timeout at all**, which is how a wedged `tsgo` two levels down could run unbounded and be reparented to PPID 1. This block sets the committed ceiling for path B so both paths may run equally long.

```yaml
gate:
  timeout-path-b-ms: 900000            # 15 min; same cap as GATE_TIMEOUT_MS on path A
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `gate.timeout-path-b-ms` | integer (> 0) | `900000` | Per-command wall-clock ceiling for gate path B. A zero or negative value falls back to the default rather than being honoured — an instant-kill ceiling is worse than the uncapped state this key exists to fix. |

**Precedence, highest first:** `SO_GATE_TIMEOUT_MS` (operator override, per run) > `gate.timeout-path-b-ms` (committed) > `900000`. `run-quality-gate.mjs` resolves the three and publishes the ANSWER to the gate sub-script as the distinct env var `GATE_TIMEOUT_MS` — writing it back into `SO_GATE_TIMEOUT_MS` would make a committed default indistinguishable from an operator decision for every process further down the tree. The gate's own outer wrapper ceiling is derived from the same resolved number plus a 60 s reserve, so the inner per-command kill always fires first and the gate can still print its JSON envelope.

**Used by:** `scripts/run-quality-gate.mjs`, `scripts/lib/gates/gate-{baseline,incremental,full,per-file}.mjs`, `scripts/lib/config/gate.mjs` (`_parseGate`). PRD §4 A3, Epic #1425, issue #1432.

## Config Protection (#622)

`PreToolUse` `Edit`/`Write` guard that intercepts edits to a small allow-list of quality-gate config files (eslint, vitest, tsconfig, prettier, commitlint, gitleaks) and warns — or, in `strict` mode, blocks — when an edit LOOSENS a gate (a threshold lowered, a disable/ignore directive added, a rule removed, a gitleaks allowlist widened, tsconfig strictness relaxed). The edit-tool analogue of the test-the-mock gate-cheating anti-pattern (see `.claude/rules/testing.md`). First-time creation of a config file, tightening edits, and neutral edits are always allowed regardless of mode.

All fields live under a top-level `config-protection` object in `CLAUDE.md` or `AGENTS.md`; the hook reads both. For example:

```yaml
config-protection:
  enabled: true                        # ignored since #2209 part 2; switch off host-locally via SO_DISABLED_HOOKS
  mode: warn                           # warn (stderr + event, exit 0) | strict (block loosening edits via deny envelope, exit 0); only tightens, see below
allow-config-weakening: false          # ignored since #2209; top-level, NOT nested under config-protection
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `config-protection.enabled` | boolean | `true` | **Ignored since #2209 part 2**, like `allow-destructive-ops` since #2089: the key still parses, but an agent-writable instruction file may not switch the guard off. With `false`, a loosening edit is still judged by `mode`, and the hook prints one stderr line saying the key was ignored. To switch the guard off, the operator sets `SO_DISABLED_HOOKS=config-protection` (or `SO_HOOK_PROFILE=minimal\|off`) in the launch environment; `owner.yaml` cannot, because `config-protection` is a safety hook (see [Hook Runtime Profile Control](#hook-runtime-profile-control-211)). |
| `config-protection.mode` | `warn` \| `strict` | `warn` | `warn` emits a stderr message + an event, exit code 0 (never blocks). `strict` blocks the loosening `Edit`/`Write`/`MultiEdit` with a PreToolUse deny envelope on stdout, exit code 0 (#906). Any value other than `strict` resolves to `warn`. **A checked-in mode can only tighten (#2371):** on every host the mode is strict when `CLAUDE.md` or `AGENTS.md` sets it, in the working copy or in the committed state (`HEAD`) (#2416). An `Edit`/`Write` after which neither file in the working copy is strict, although one was, counts as a loosening itself. So a new `AGENTS.md` next to a strict `CLAUDE.md` does not need the mode. If `AGENTS.md` is generated from `CLAUDE.md`, the guard does not see the generator lower the second file; downgrading is host-local via `SO_CONFIG_PROTECTION_MODE=warn` in the launch environment (`owner.yaml` cannot, and neither can the same value in the `env` of the project's or the user's `.claude/settings*.json`, not even after it is deleted there again, #2398/#2408). |
| `allow-config-weakening` | boolean | `false` | Top-level key (NOT nested under `config-protection`). **Ignored since #2209**, like `allow-destructive-ops` since #2089: the instruction file is agent-writable, so it may not disarm the guard. With `true`, a loosening edit is still judged by `mode`, and the hook prints one stderr line saying the key was ignored. |

**Used by:** `hooks/config-protection.mjs`, `scripts/lib/config/config-protection.mjs` (`_parseConfigProtection`, `_isConfigWeakeningAllowed`). Issue #622.

## Instruction Budget (#687)

Always-on directive-budget banner. At session-start Phase 4 the probe (`scripts/lib/instruction-budget-guard.mjs`, `checkInstructionBudget`) sums the structural directives (bullets, ordered items, headings ≥ depth 2 — fenced code and YAML frontmatter excluded) across the always-on `.claude/rules/*.md` files (membership delegated to `rule-loader.mjs`; glob-scoped rules excluded) and renders a **warn-only / non-blocking** banner when the total **exceeds** `ceiling`. It is a *growth-ratchet*: the current baseline (~457 structural directives across 11 always-on rules) sits under the default ceiling of `480`, so the banner is silent today and only fires when NEW always-on directives push the count over the ceiling — "mechanism over discipline". Default ON (this is a guard, not an opt-in feature) — set `enabled: false` or `mode: off` to silence it.

**Two axes, not one (#931a).** Since the byte dimension shipped in #877 it was measured but never judged: `overBudget` followed from the directive count alone, and the banner text never named a byte. It now reads `overDirectiveBudget || overByteBudget`, and the banner names only the axis that actually broke (re-sorting the top-files list by bytes when bytes were the trigger, because the count ordering points at the wrong file).

| Key | Default | Meaning |
|---|---|---|
| `instruction-budget.ceiling` | `480` | Structural-directive ceiling. Baseline ~457, i.e. +5% headroom. |
| `instruction-budget.byte-ceiling` | `121000` | Byte ceiling over the same always-on corpus. Re-baselined 2026-08-22 at 115,730 B + 5% (first calibration 2026-07-30: 114000 over 108,589 B) — the two axes are calibrated alike so neither is accidentally the stricter one. |
| `instruction-budget.generated-byte-ceiling` | `95000` | Byte ceiling over the machine-generated rules (#1308 replay). |
| `instruction-budget.path-scoped-byte-ceiling` | `124000` | Byte ceiling over all path-scoped rules; the `/reconcile` writer's budget pre-flight reads the same value (#1316, #1419). |

These are the module defaults and stay unchanged. This repo's own block sets `273 / 72000 / 81000 / 124000` since 2026-11-10 (#2000): the always-on corpus halved on 2026-10-12, so the defaults no longer fire on its growth. Derivation and firing rates: the RE-CALIBRATED 2026-11-10 paragraph in `scripts/lib/instruction-budget-guard.mjs`.

Why both: a 9 KB prose rule carrying three bullets is nearly invisible to the directive count while consuming real prompt payload. Why the headroom rather than the measured value: a ceiling that reddens the current state is switched off within a session and then measures nothing.

**The defaults are this plugin's own ratchet — calibrate per repo (#1995).** All four defaults were derived from the session-orchestrator repo's own rule corpus. Measured 2026-11-09 over 32 consumer repos with `.claude/rules/`, none of which set an `instruction-budget:` block, the "over budget" line fired in 15 (47 %) at every start, 12 of them on the path-scoped axis alone, where "consolidate generated rules" cannot help. An axis therefore counts as **calibrated** only when the repo's own block sets its key explicitly. A calibrated axis over its ceiling warns as before. An uncalibrated axis over a plugin default — or the path-scoped axis near it — prints one `⚠ Instruction budget not calibrated for this repo` line naming the measured values and the command that prints a matching block:

```bash
node "<plugin>/scripts/instruction-budget-calibrate.mjs" [--repo-root <dir>] [--json]
```

The CLI only reads. Each printed value is the measured value plus max(5 %, one medium always-on rule — 6,113 B / 32 directives, `verification-before-completion.md`), and the path-scoped value additionally keeps the corpus under the 90 % near-threshold. The block goes into the `## Session Config` of the file the loader reads — `CLAUDE.md` whenever it exists, else `AGENTS.md` (a `CLAUDE.md` stub shadows a block kept only in `AGENTS.md`); the CLI names that file on stderr and as `hostFile` in `--json`. The loader reads only the **first** `instruction-budget:` block, so pasting a second one below an existing block changes nothing: when the file already has one, the CLI, the banner line and the `/reconcile` refusal all say to **replace** it and list the keys the existing block sets (`--json`: `existingBlock: { keys }`, else `null`). From then on the guard measures this repo's own growth, and the `/reconcile` writer budgets against the same values. The writer still refuses a batch that grows an uncalibrated axis over its default, but its `hint` then names the calibrate CLI instead of "never raise the ceiling", and the refusal carries `calibrated: false`. `computeInstructionBudget()` and its `over*` flags are unchanged.

All fields live under a top-level `instruction-budget` object inside the `## Session Config` block of your host file (`CLAUDE.md` or `AGENTS.md`):

```yaml
instruction-budget:
  enabled: true            # default on (growth-ratchet guard)
  ceiling: 480             # structural-directive ceiling
  mode: warn               # warn (surface banner) | off (silent no-op)
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `instruction-budget.enabled` | boolean | `true` | Master toggle. `false` → the Phase 4 probe returns `null` (no banner). Default on because this is a structural-drift guard, not an opt-in feature. Issue #687. |
| `instruction-budget.ceiling` | integer | `480` | Structural-directive ceiling. The banner fires only when the always-on count **strictly exceeds** this. The default `480` is an operator-chosen ratchet just above the ~457 baseline, leaving headroom for normal edits while catching unchecked growth. A config value `≤ 0` falls back to the default. |
| `instruction-budget.mode` | `warn` \| `off` | `warn` | `warn` surfaces the banner alongside the other Phase 4 banners; `off` is a silent no-op (equivalent to `enabled: false`). Any value other than `off` resolves to `warn`. |

**Behaviour on config-load failure:** if no instruction file is found (or it is unreadable), the probe falls back to `{ enabled: true, ceiling: 480, 'byte-ceiling': 121000, mode: warn }` with no axis calibrated, and still computes — graceful, like the other session-start probes. The wrapper never throws.

**Why a ratchet, not in-repo glob-respecting injection:** the Claude Code harness injects ALL `.claude/rules/*.md` into the coordinator context regardless of each rule's `globs:` frontmatter (`rule-loader.mjs` governs only the PER-WAVE surface). The repo cannot make the harness respect `globs:` for coordinator injection — see "Instruction-Budget Mechanism — Coordinator-Injection Verdict" (#687; archived in the private Meta-Vault). The directive-budget ratchet is therefore the one in-repo, mechanism-over-discipline lever; physically trimming/merging rule files is tracked separately in #688.

**Used by:** session-start Phase 4 (`skills/session-start/SKILL.md`). Probe: `scripts/lib/instruction-budget-guard.mjs`.

## Hook Runtime Profile Control (#211)

Control which hooks run, and how hard the destructive guard blocks, without editing a settings file. Since #1881 the profile can be set per host in `owner.yaml` as well as per process in the environment.

### Sources

| Source | Keys | Notes |
|--------|------|-------|
| Environment | `SO_HOOK_PROFILE`, `SO_DISABLED_HOOKS` (comma-separated hook names) | Highest. An unknown `SO_HOOK_PROFILE` is ignored with one stderr warning. A value that comes from the `env` of the project's `.claude/settings.json` / `.claude/settings.local.json` (the process sees exactly the value one of those files sets) counts like `owner.yaml`, because an agent can write those files (#2398): `SO_DISABLED_HOOKS` loses its safety hook names, and `SO_HOOK_PROFILE` counts only when it is `strict`/`full`. A settings file that exists but cannot be read as JSON (after decoding a BOM or UTF-16) counts as setting the value. The same holds for the user settings `settings.json` / `settings.local.json` in `CLAUDE_CONFIG_DIR` (else `~/.claude`), and a value once seen from any of these files stays ignored for the rest of the session even after it is deleted from the file, because Claude Code keeps the key in later hook processes (#2408; remembered per `CLAUDE_CODE_SESSION_ID` as a key + value-hash marker under the temp dir, never the value). One stderr line names the variable and the file. Set the switch in the launch environment of the process instead. |
| `owner.yaml` (host-local, never committed) | `hooks.profile` (`strict`, `full`, `standard`, `relaxed`), `hooks.disabled` (list of hook names) | See [docs/owner-config-schema.md](./owner-config-schema.md). An invalid `hooks` section is dropped. Under profile `standard` the Codex shell route (`apply_patch` heredoc) also runs only the guards that are switched on (measured 2026-11-02, see [codex-setup.md](codex-setup.md) § apply_patch). owner.yaml can relax, never disarm: `minimal`, `off` and the safety hooks below are env-only, because an agent can append to the file. |
| Default | — | `standard` |

The profile comes from the first source that names one. The disabled lists of the environment and `owner.yaml` are unioned; a listed hook is off under every profile.

Safety hooks, which only `SO_DISABLED_HOOKS` / `SO_HOOK_PROFILE=minimal|off` in the launch environment can switch off: `pre-bash-destructive-guard`, `enforce-scope`, `enforce-commands`, `pre-bash-sessions-ledger-guard`, `pre-edit-sessions-ledger-guard`, `config-protection`, `pre-task-scope-disjoint`, `codex-apply-patch-guard`, `stop-gate`.

### Profile bundles

| Profile | Enabled hooks | Destructive guard |
|---------|---------------|-------------------|
| `strict` | All hooks (`full` is the pre-#1881 name and stays an alias) | Every rule at its policy severity |
| `standard` | All hooks except `pre-bash-templates-first` and `pre-tool-state-md-path-guard` (default) | `worktree-remove-unsafe` warns when it cannot measure the target; a measured hit (valuable ignored state) and `--force` still block |
| `relaxed` | Same hooks as `standard` | As `standard`, and every rule or case of class `recoverable` warns and runs instead of being denied: the rules with that class in `.orchestrator/policy/blocked-commands.json`, and two measured cases, a truncating redirect `[echo\|printf\|:\|true …] > <relative path>` onto one tracked file whose bytes equal its HEAD blob (plain index entry, no filter or line-ending attribute), and `git reset --hard` (optionally `HEAD`, `-q`) run from the repository top level on a tree without changes to tracked files and without a merge or rebase in progress. The two cases count only when the whole command line is that one plain statement: no quotes, `$`, backslash, chaining, wrapper or env prefix; the same action written any other way is denied as under `standard`. Every `irreversible` case stays denied, including `git-hooks-missing-in-worktree`. Each softened verdict emits a `warned` event with `case`, `target_class`, `rule_class`. The case list is defined by `hooks/pre-bash-destructive-guard.mjs`; rule class: `class` field in `.orchestrator/policy/blocked-commands.json` (absent = `irreversible`). To count them: `node scripts/guard-friction-census.mjs [--repo-root <path>]… [--days 14] [--json]` (#2090), which keeps events from before these fields apart as `unmeasured` |
| `minimal` | `on-session-start`, `pre-bash-destructive-guard` only | as `standard` |
| `off` | No hooks | — |

Why `standard` is the default (#1881): over 7 days on the maintainer's host (2026-10-31, 185,316 tool calls) the hooks denied 792 calls. `pre-bash-templates-first` (146) is a quality nudge, not a protection. Of the 136 `worktree-remove-unsafe` denials, 110 had a target the guard could not measure (a variable, a missing directory); only that case now warns, while the 8 measured hits and the 18 forced removals still block. The STATE.md path guard (6) stops a STATE.md written to `.orchestrator/`, which `/close` then misses; `standard` trades that check for fewer interruptions. `strict` keeps all three.

### Examples

```bash
# Disable all hooks for a quick one-shot run
SO_HOOK_PROFILE=off claude ...

# Keep only the safety guard active
SO_HOOK_PROFILE=minimal claude ...

# Every guard at full strength (the pre-#1881 default)
SO_HOOK_PROFILE=strict claude ...

# Disable only the typecheck-on-save hook, keep everything else
SO_DISABLED_HOOKS=post-edit-validate claude ...

# Disable two hooks independently
SO_DISABLED_HOOKS=enforce-scope,enforce-commands claude ...
```

### Hook name reference

| Hook name | hooks.json event |
|-----------|-----------------|
| `on-session-start` | SessionStart |
| `pre-bash-destructive-guard` | PreToolUse/Bash |
| `enforce-commands` | PreToolUse/Bash |
| `enforce-scope` | PreToolUse/Edit\|Write |
| `post-edit-validate` | PostToolUse/Edit\|Write |
| `post-bash-write-verify` | PostToolUse/Bash |
| `on-stop` | Stop + SubagentStop |

### Implementation

Each hook handler imports `shouldRunHook` from `hooks/_lib/profile-gate.mjs` at the top level and calls `process.exit(0)` immediately when gated off. The exit is silent (no stdout, no stderr), so Claude Code sees an allow as if the hook had never run.

## Clank Event Bus (events.mjs / on-stop.mjs)

The internal Clank Event Bus webhook is controlled by two environment variables:

| Variable | Purpose |
|----------|---------|
| `CLANK_EVENT_SECRET` | Bearer token. **Required** — if absent, no POST is made. |
| `CLANK_EVENT_URL` | Target base URL. **Required** — if absent, no POST is made (no personal-domain default). |

Both variables must be set for the fire-and-forget POST to fire. Setting only `CLANK_EVENT_SECRET` without `CLANK_EVENT_URL` is a safe no-op.

## Express Path (#214)

Codified coordinator-direct flow for housekeeping and simple single-issue sessions. When the express path activates, session-start Phase 8.5 skips session-plan's full wave decomposition and runs all tasks directly as the coordinator — no subagents dispatched, no inter-wave checkpoints.

**Relationship to § Session Shapes (2026-09-09).** The 1-wave `coordinator-direct` plan session-plan emits when the express path is active is the SAME shape `resolveSessionShape({sessionType: 'housekeeping'})` now resolves for EVERY housekeeping session, express-path gate or not — a single coordinator-direct "Housekeeping" wave running the maintenance loop (drift-check, sweep, generated-rules-expiring, evolve, reconcile, dialectic, memory-cleanup, backlog-refinement, quality-sweep, adopted-material). Express path is the ACTIVATION GATE that decides whether the coordinator runs those tasks inline right now (its 3 conditions below); the housekeeping shape decides the wave STRUCTURE, and is unconditional for the type since the former 3/4/6+-wave role-combination mapping was retired 2026-09-09 for every session type. Housekeeping therefore has no "full 5-wave flow" left to fall back to — see the corrected condition-matrix note below.

> **Historical context:** The 13 coordinator-direct sessions documented in the project `CLAUDE.md` (2026-04 series: vault-mirror GH#31, phased-rollout #307, v3.2.0 release, Architecture-DDD-Trio, etc.) were running this pattern implicitly without a codified path. Issue #214 codifies it so that future housekeeping sessions gain the express path automatically without needing to know to opt in manually.

All fields live under a top-level `express-path` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
express-path:
  enabled: true   # default true; set false to always run session-plan's full decomposition flow
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `express-path.enabled` | boolean | `true` | When `true`, session-start Phase 8.5 evaluates the express-path activation conditions. When `false`, the evaluation is skipped and session-plan always runs its full decomposition flow — for a housekeeping session that flow still resolves to the same 1-wave shape (§ Session Shapes), since `express-path.enabled` only gates whether the coordinator runs it INLINE right now, not the wave count. |

### Activation conditions

All three conditions must be true simultaneously for the express path to activate:

1. `express-path.enabled: true` (default)
2. Session type is `housekeeping` (confirmed in session-start Phase 8 Q&A)
3. Agreed issue scope is ≤ 3 issues AND no parallel agents are required

**When any condition is false, session-plan runs its full decomposition flow as before** — the express-path check is a transparent no-op on the PLAN, not on the wave shape. For `feature` and `deep` sessions this was always their own resolved shape (3 and 5 waves respectively, per § Session Shapes) and is unaffected by this gate. For a `housekeeping` session that fails the gate (≥4 issues, or parallel agents required), the older documentation here described a fallback to "the full 5-wave flow" — that fallback no longer exists: `resolveSessionShape({sessionType: 'housekeeping'})` returns the same 1-wave coordinator-direct maintenance-loop shape unconditionally, so the practical difference the gate still makes is whether the coordinator executes that one wave INLINE (gate passed) or session-plan emits it as a normal — still 1-wave, still coordinator-direct — plan for wave-executor to run (gate failed).

### What changes when express path is active

- **session-start:** After Phase 8 Q&A, Phase 8.5 runs `node scripts/express-path.mjs` (the canonical caller — it makes the decision and records `orchestrator.express_path.evaluated` on refusal as well as activation, #1146), which emits the `"Express path activated — N tasks, coordinator-direct, no inter-wave checks."` banner. Tasks are then executed directly as the coordinator. session-plan is called but receives the express-path signal.
- **session-plan:** Detects the banner in conversation context and emits a minimal 1-wave `coordinator-direct` plan (0 agents dispatched). Skips all role decomposition, complexity scoring, and wave splitting.
- **STATE.md:** Activation is logged in the `## Deviations` section for traceability.
- **Inter-wave checkpoints:** Skipped entirely — no Discovery → Impl-Core → Quality pipeline.

### When to disable

Set `express-path.enabled: false` when:

- You want session-plan to emit housekeeping's maintenance-loop wave as a normal wave-executor plan instead of running it inline as the coordinator — the wave STRUCTURE is unchanged either way (§ Session Shapes), only whether it runs inline or through the wave-executor dispatch/checkpoint machinery.
- The session involves ≥ 4 issues (the scope check already prevents activation, but disabling makes the intent explicit).
- You are running an automated `/autopilot` loop and want a predictable inline-vs-dispatched execution path across session types.

### Condition matrix

| Session type | Issue count | `express-path.enabled` | Parallel agents? | Activates? |
|---|---|---|---|---|
| `housekeeping` | 1–3 | `true` | No | **Yes** |
| `housekeeping` | 4+ | `true` | No | No — scope too large |
| `housekeeping` | 1–3 | `false` | No | No — opted out |
| `feature` | 1–3 | `true` | No | No — not housekeeping |
| `housekeeping` | 1–3 | `true` | Yes | No — parallel agents required |

**Related skills and files:**
- `scripts/express-path.mjs` — the CLI Phase 8.5 runs; `scripts/lib/express-path.mjs` holds the decision + its `orchestrator.express_path.evaluated` record
- `skills/session-start/SKILL.md` — Phase 8.5: Express Path Evaluation (activation logic + banner)
- `skills/session-plan/SKILL.md` — Express Path Short-Circuit section (1-wave plan emission)
- GitLab issue `#214` (foundation and codification)

## Autopilot Multi-Story (#431) — removed

The `autopilot` block and its single field `autopilot.bg-isolation` are **gone**, not
deprecated. Their only reader was `scripts/autopilot-multi.mjs`, retired together with <!-- path-check: historical -->
`commands/autopilot-multi.md` by the 2026-09-06 360°-Audit (§ 5A: 0 telemetry, 0 fleet <!-- path-check: historical -->
invocations in 90 days, no runtime consumer).

Verified 2026-09-06 at `e4674109`:
`rg -n "bg-isolation|bgIsolation|deconflict-paths" scripts hooks tests` returns nothing;
`scripts/parse-config.mjs` never parsed an `autopilot` key at all; `scripts/autopilot.mjs`
has no `--multi-story` mode. Documenting the field as functional would therefore have been
the exact failure the audit found elsewhere — a key an operator can set and no code can
read. <!-- path-check: historical -->

**If your Session Config still carries an `autopilot:` block, delete it.** It is inert: no
parser reads it, so removing it changes no behaviour. Single-story `/autopilot` is
unaffected and takes no Session Config block.

## Review-Checks

After the final commit, `/close` runs the following commands from the repository root.
Without checker files it skips both and reports `not configured`. Both accept `--repo <path>`
(default current directory), `--base <ref>` (default `refs/remotes/origin/main`), `--json` and `--help`.

```sh
node scripts/review-checks.mjs run
node scripts/review-checks.mjs approvability --json
```

### Files and path matching

Each `.orchestrator/review/checks/*.md` file defines one check. Its filename without
`.md` is the name. The Markdown body supplies the review task. For example,

```markdown
---
include: ["*.mjs", "hooks/**"]
exclude: ["tests/**"]
channel: codex
timeoutSec: 600
maxDiffBytes: 200000
---
Check that a failed hook reports the failure and preserves the caller's exit status.
```

`include` must be a nonempty list and `channel` must be `codex` or `responses`.
`exclude` defaults to an empty list. The example shows the default timeout in seconds and
the default size limit in bytes for the entire patch. A check runs once when at least
one path matches its include list and escapes its exclude list. Checks run sequentially.
Both channels treat the diff as untrusted data.

`channel: codex` gives Codex the task and the diff as text, in an empty folder and without
access to commands, files, the web, connected apps or subagents. A check therefore judges the diff
without the rest of the repo. It runs on Codex's default model, because your `config.toml`
and the repo's `AGENTS.md` are not loaded. An `AGENTS.md` in your own Codex home does reach the
reviewer, no switch turns it off, so keep personal rules there that must not steer a review out of
it. Tested on macOS with codex-cli 0.179.0, not on Linux or Windows. A Codex version that does not
know one of the switches ends the check as `error` with the reason `config` or `exit-<n>`.

`channel: agy` is not available for review checks. If a check names it, `run` starts nothing,
names the check on stderr and exits with 2. Set `codex` or `responses` instead. An invalid check
or rules file and an unreadable HEAD are reported first, as `invalid-checks`, `invalid-rules` or
`git-unavailable` with exit 0; nothing starts then either. Run records from 5.26.0
no longer count as evidence, so run the checks again.

`channel: responses` sends the check text and the diff to the OpenAI Responses API, for
example when OpenAI refuses an organization's key for Codex. It needs `model:` in the
frontmatter (`codex` rejects that field) and `OPENAI_API_KEY` in the environment. It is
tested only against simulated answers, no real request has been sent yet.

- **Nothing is sent without your consent, given outside the repository.** Without it the check
  ends as `error` with the reason `no-consent`. No Session Config key and no check file can
  agree, and there is no environment variable for it. There are two ways:
  - On your machine, list the repository in `~/.config/session-orchestrator/owner.yaml`
    ([schema](owner-config-schema.md)). Every repository inside a listed folder counts too, so
    never list a folder you clone into; your whole home directory does not count. A linked
    worktree needs its own entry. A file that `SO_CONFIG_HOME`, `XDG_CONFIG_HOME` or `HOME`
    points to does not count here, and an invalid section means no consent.

    ```yaml
    review-checks:
      responses-repos:
        - ~/work/my-repo
    ```

  - In CI, pass the switch in the job. It needs no `owner.yaml`:

    ```sh
    node scripts/review-checks.mjs run --base "$BASE_SHA" --allow-paid-responses
    ```

    `/close` never passes it. Outside CI, use `owner.yaml`: a script in a repository that
    passes the switch would agree for everyone who clones it.
- **It is billed per token, not covered by a subscription.** Each `run` sends one request
  per matching check, and `/close` starts `run` by itself in a listed repository too. A second `run` on the same commit
  is billed again.
- **Fixed limits, not settable in a check file:** at most 3 requests per `run`, no retry,
  100,000 bytes of task and diff per request (else `input-too-large`), and 25,000 output
  tokens per request, reasoning included.
- **Only checks that are already merged are sent.** The check file must stand in the merge
  base with the same bytes, else the result is `check-not-in-base`. A merge request can
  therefore not bring its own paid check. A cloned repository can, because it brings its own
  merged state; only the consent above stops that one. This trusts `--base`: naming an unmerged branch
  there sends that branch's checks. With `core.autocrlf=true` the bytes differ and the
  check is refused.
- **The content of the whole diff leaves your machine,** including files that `exclude`
  names; `exclude` only decides whether the check runs. The request sets `store: false` and gives
  the model no tools. It always goes to `api.openai.com`; there is no setting for a regional
  endpoint.
- **A failed check names a reason:** the ones above, `request-limit`, `no-api-key`,
  `request-failed`, `http-<status>`, `failed`, `incomplete` (each with OpenAI's code when it
  has one, such as `incomplete-max_output_tokens`), `refused` or `invalid-output`. Node ends a
  request after 300 seconds without response headers, whatever `timeoutSec` says. The run record holds
  `usage` (input and output tokens) whenever OpenAI reported it, also for a failed check.

All path lists use case-sensitive Node `path.matchesGlob` patterns on Git paths.
A pattern containing `/` starts at the repository root. Other patterns gain a `**/`
prefix, so `*.mjs` also matches `src/lib/a.mjs`. Native globstars skip hidden segments.
The comparison includes deleted paths and both sides of renames.

<!-- path-check: example -->
The optional `.orchestrator/review/approvability.md` accepts only three YAML frontmatter
fields. Their defaults are `neverApprove: []`, `maxChangedLines: 400` and
`minBlockingSeverity: medium`. Severity increases from `low` through `medium` and
`high` to `critical`. These files require no Session Config keys.
Rules and check files also count while they are untracked: the check for a dirty worktree sees
tracked files only. A symlink at `.orchestrator/`
or `.orchestrator/review/` is refused as `invalid-rules`.

### Decision order

`approvability` never calls a model. The first matching rule decides.

1. Return `skipped` for a missing base, a base name that a tag or several refs carry
   (`ambiguous-base`; write a tag as `refs/tags/<tag>`), no unique merge base, failed Git measurement,
   empty diff or invalid rule or checker file.
2. Return `needs-human` for staged or unstaged tracked changes.
3. Return `needs-human` for changes to `.orchestrator/review/**`, `.gitlab-ci.yml`,
   `.github/workflows/**`, `CODEOWNERS`, `package-lock.json`, `pnpm-lock.yaml`,
   `yarn.lock`, `.npmrc`, `.husky/**`, `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`,
   `CLAUDE.local.md`, `GEMINI.md`, `copilot-instructions.md`, `.mcp.json`, `.github/instructions/**`,
   the folders `.agents/`, `.claude/`, `.codex/`, `.cursor/`, `.gemini/` and `.pi/` at any depth, submodules (160000)
   or symlinks (120000). These built-in protections also cover hidden descendants and ignore case.
4. Return `needs-human` for a `neverApprove` match. Unlike checker `include` patterns,
   these globs also match hidden files and directories (`private/**` covers `private/.env`).
5. Return `needs-human` for a binary file or when additions plus deletions exceed the line limit.
6. Recompute the expected checks from the diff. If none apply (including a repository
   without checker files), return `needs-human` with reason code `no-applicable-checks`:
   missing evidence never yields `would-approve`. Otherwise require a valid run for
   this HEAD, merge base and rules hash, with exactly one successful row per expected
   check and matching channel and file hash. Otherwise return `needs-human`.
7. Return `needs-human` for a finding at or above the severity threshold.
8. Return `needs-human` with reason code `uncovered-paths` when a changed path matches
   no checker (`include` without `exclude`). Partial coverage is missing evidence for the
   uncovered paths, so `would-approve` requires every changed path to be covered.
9. Return `would-approve`.

### JSON and event contract

The run record carries `schema_version: 2`, the verdict `schema_version: 1`. Both carry `head`, `merge_base`, `base_ref` and
`rules_sha256`. Hashes cover the full file bytes. An absent rule file uses the SHA-256
of the empty string. An unavailable commit ID is `null`.

- `run` atomically replaces the gitignored `.orchestrator/review/runs/<head>.json`.
  Each entry in `checks` has `name`, `file_sha256`, `channel`, `status` and `findings`.
  A finding has `severity`, `file`, one-based `line`, `title` and `why`. Status is
  `ok`, `error` (including invalid output or nonzero exit), `timeout` or `too-large`
  (no model call). CLI JSON replaces each findings array with `findings_count`.
  Codex errors include a short `reason` such as `not-installed`, `org-blocked`, `auth`,
  `rate-limit`, `model-not-found`, `sandbox`, `config`, `signal`, `exit-<n>`, `invalid-output`
  or `unknown`. Codex may echo the prompt or diff, so matches near the end of stderr
  are only hints. The runner discards stderr. A timeout has no `reason`.
  An unmeasurable run prints the skipped verdict.
- `approvability --json` and `orchestrator.review_checks.completed` add `verdict`,
  `dirty`, arrays `reasons` and `reason_codes`, and integer counts `findings_count`
  and `blocking_findings` for verified results. Neither contains prompts or finding text.
  Every verdict exits 0. Invocation and record write errors exit 2. `run` also exits 2 when a
  check names channel `agy`.

The Session Summary and fleet handover under **Vollzogen** show
`Review-Checks: <verdict> @ <sha8> (<reason_codes>)`. This recommendation never blocks
close or push. Local processes can alter run files. The lead must compare the full
`head` to the MR SHA and retains sole merge authority under LSO ADR-002.

## Wave Reviewers

Opt-in inter-wave architecture/QA/PRD audit dispatch. When configured, wave-executor's `### 5a. Persona-reviewer dispatch` step (Impl-Core and Impl-Polish waves only — Discovery, Quality, and Finalization are skipped) fans out the named code-oriented reviewer agents in parallel with read-only scope after the wave's own work completes. Findings are **advisory only** — a `WARN` or `FAIL` never blocks the wave; it is surfaced in the wave progress summary and fed into the next wave's agent assignments, or logged as an overridden Deviation (#730/H5) when not actioned.

All fields live under a top-level `wave-reviewers` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
wave-reviewers:
  enabled: false            # opt-in inter-wave architecture/QA/PRD audits
  reviewers: []             # ["architect-reviewer", "qa-strategist", "analyst"]
  mode: warn                # warn | strict | off
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `wave-reviewers.enabled` | boolean | `false` | Master toggle. Absent, `false`, or an empty `reviewers` array all resolve to the same no-op — the dispatch step is skipped entirely and the wave loop proceeds exactly as before. |
| `wave-reviewers.reviewers` | string[] | `[]` | Reviewer agent names to dispatch in parallel. Plugin-provided values: `architect-reviewer`, `qa-strategist`, `analyst`. Custom reviewer agents under `agents/` are also valid if their `name` frontmatter matches. Each name is dispatched via `Agent({ subagent_type: "session-orchestrator:<reviewer-name>", ... })` with read-only scope. |
| `wave-reviewers.mode` | string (`warn` \| `strict` \| `off`) | `warn` | Parsed but currently only `enabled` + a non-empty `reviewers` array gate the dispatch step in `skills/wave-executor/wave-loop.md`; `mode` is reserved for future escalation behaviour (e.g. blocking on `FAIL`). |

**Deprecated alias:** `persona-reviewers` is accepted as a backward-compatible alias. When only `persona-reviewers` is present, its values are used and a deprecation WARN is emitted to stderr; when both keys are present, `wave-reviewers` wins and the WARN still fires. Issue #461/#478.

**Distinct from `persona-gate-wave`** (below): `wave-reviewers` dispatches code-oriented reviewer agents (`architect-reviewer`, `qa-strategist`, `analyst`) that judge implementation correctness; `persona-gate-wave` dispatches catalog domain/buyer/audit personas from `.claude/personas/` that judge audience fit. The two keys are independent and may both be configured on the same project without conflict.

**Used by:** `scripts/lib/config/wave-reviewers.mjs` (`_parseWaveReviewers`), `scripts/lib/config.mjs`, `skills/wave-executor/wave-loop.md` § 5a.

## Persona-Gate Wave (#458)

Opt-in mid-wave hook that dispatches a `/persona-panel`-style review after a configured wave completes (Quality or Impl-Polish). Distinct from `wave-reviewers` (which targets code-oriented reviewer agents like `architect-reviewer` and `qa-strategist`): `persona-gate-wave` dispatches catalog personas from `.claude/personas/` — domain-experts, buyer-personas, and auditors. The two keys are independent; a project may configure both on the same wave without conflict.

When enabled, wave-executor runs `### 3b. Persona-Gate Hook` after the wave's STATE.md update and before the progress summary. The consolidated panel verdict is written to a JSON sidecar under `.orchestrator/persona-panel/<iso>-<runId>.json` (validated against `agents/schemas/persona-panel-sidecar.schema.json`). On `mode: 'strict'` with a non-PROCEED verdict, the operator is prompted via `AskUserQuestion` to proceed, revise the remaining waves, or abort the session.

All fields live under a top-level `persona-gate-wave` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
persona-gate-wave:
  enabled: false               # opt-in; default false preserves existing behavior
  after: quality               # quality | impl-polish — wave name after which to fire
  threshold: "all"             # "M-of-N" | "all" | "N-of-N" — passed to parseThreshold
  personas: []                 # list of persona names from .claude/personas/; empty = all catalog
  dispatch-model: opus              # alias or full model ID — default 'opus'
  mode: off                    # off | warn | strict
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `persona-gate-wave.enabled` | boolean | `false` | Master toggle. When `false` (or the block is absent), the hook is skipped entirely — wave-executor proceeds from `### 3a` to `### 4` without dispatching personas. |
| `persona-gate-wave.after` | string (`quality` \| `impl-polish`) | `quality` | The wave role after which the hook fires. The hook runs once per session, immediately after the named wave's STATE.md update. |
| `persona-gate-wave.threshold` | string | `"all"` | Voting threshold passed to `parseThreshold()` from `scripts/lib/persona-panel/threshold.mjs`. Accepts `"all"`, `"any"`, or `"M-of-N"` where `1 ≤ M ≤ N ≤ 20`. Example: `"6-of-6"` requires every persona to vote PASS; `"4-of-6"` allows two dissenters. |
| `persona-gate-wave.personas` | string[] | `[]` | Roster of persona names to dispatch. Each entry must match `^[a-z0-9-]{1,64}$` and refer to a persona file under `.claude/personas/<name>.md`. When the list is empty (default), every persona in the catalog is dispatched. |
| `persona-gate-wave.dispatch-model` | string | `opus` | Model used for each persona agent dispatch. Accepts the same shape as agent frontmatter `model:` — one of `inherit` \| `sonnet` \| `opus` \| `haiku` \| `fable`, or a full model ID like `claude-opus-5-5`. Default is the alias `opus`, which tracks the current Opus; pin a full ID only for a named reproducibility need. |
| `persona-gate-wave.mode` | string (`off` \| `warn` \| `strict`) | `off` | Behaviour on consolidator result. `off` skips dispatch entirely even when `enabled: true` (silent no-op). `warn` consolidates and logs findings under a `Persona-gate:` bullet in the wave progress update without blocking. `strict` consolidates and on any non-PROCEED verdict prompts the operator via `AskUserQuestion` to proceed-as-is, revise remaining waves, or abort. |

**Validation:**
- An `enabled: true` + `mode: off` combination is degenerate — `parseSessionConfig` emits a single stderr WARN at load time so the operator can spot the configuration drift, but the hook itself is a no-op.
- `threshold` is parsed via `parseThreshold()` at config-load time; a malformed spec (e.g. `"21-of-21"`, `"5/5"`, empty string) raises a precise error before wave-executor even starts.

### When to enable

The canonical use case is the **Buyer-Panel pattern** from a flagship product's W5 hard-gate: six buyer personas evaluate UI/UX work at the end of every Quality wave, with `threshold: "6-of-6"`, `mode: 'strict'`, and `after: 'quality'`. Any dissent pauses the session and surfaces the dissenters' rationale via `AskUserQuestion` before commit — UI changes that would dilute a target persona's experience are caught before they ship.

Enable when:
- Domain or audience perspective is load-bearing for the work (UX, marketing pages, on-boarding flows, persona-specific feature releases).
- Code-level review (`wave-reviewers`) is insufficient — the question is "does this work serve persona X?", not "is the implementation correct?".
- A small, stable set of persona files (2–10) live under `.claude/personas/` and the catalog rarely changes mid-session.

Leave disabled (default) when:
- The project has no persona files or the work is purely infrastructural.
- The wave's deliverable is server-side / backend-only and persona evaluation would be noise.

**Related skills and files:**
- `skills/persona-panel/SKILL.md` — standalone `/persona-panel` command for ad-hoc panel runs (not gated on `persona-gate-wave.enabled`).
- `skills/persona-panel/SKILL.md` — full skill spec (catalog format, consolidation modes, sidecar shape).
- `skills/wave-executor/wave-loop.md` § 3b — the wave-executor hook contract.
- `agents/schemas/persona-panel-sidecar.schema.json` — sidecar JSON Schema enforced before write.

## Skill Evolution (#646)

Opt-in configuration for the Skill Self-Evolution Foundation (Epic #643, Sub-issue #646). Controls whether `/evolve` surfaces skill health signals for operator review only (`advisory`) or additionally applies deterministic repairs to local config artifacts behind an evidence gate (`autonomous-gated`). The default is `off` — no behavior change for repos that omit this block.

All fields live under a top-level `skill-evolution` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
skill-evolution:
  autonomy: off            # off | advisory | autonomous-gated — default off (opt-in)
  evidence-floor: 0.5      # float 0.0..1.0 — min evidence before autonomous-gated repair acts
  judge: false             # opt-in session-end LLM-judge for advisory L3; default false
  judge-budget-tokens: 8000 # token budget for the L3 judge dispatch; default 8000
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `skill-evolution.autonomy` | string (`off` \| `advisory` \| `autonomous-gated`) | `off` | Master autonomy mode. `off`: feature inactive, no skill-health signals surfaced. `advisory`: `/evolve` surfaces a session-end skill-health summary (D-token rollup, telemetry gaps, A/B experiment deltas) for operator review — no automated edits. `autonomous-gated`: surfaces the advisory summary AND applies repairs that clear the `evidence-floor` gate to the repo's own local config artifacts (Session Config fields, local skill overrides). Plugin-level and remote skill repairs are always MR-only regardless of this setting. |
| `skill-evolution.evidence-floor` | float | `0.5` | Minimum evidence score (0.0..1.0) required before an `autonomous-gated` repair is applied without operator confirmation. Repairs below the floor are surfaced as advisory suggestions only. Bounds: `0.0 ≤ value ≤ 1.0`. Out-of-range values silently fall back to the default. Only evaluated when `autonomy: autonomous-gated`. |
| `skill-evolution.judge` | boolean | `false` | When `true`, session-end (Phase 3.6.6) dispatches a bounded **read-only** haiku LLM-judge that reads the transcript tail and emits advisory per-skill `applied`/`completed` judgments (L3). The judge RETURNS JSON; the coordinator writes the `.orchestrator/metrics/skill-judgments.jsonl` sidecar (#614-safe — the read-only agent never writes its own sidecar). Adds one subagent call per session-end when enabled. Advisory only — every judgment carries a schema-enforced `advisory: true` and provably cannot reach a C2 repair gate. |
| `skill-evolution.judge-budget-tokens` | integer | `8000` | Token budget for the L3 judge dispatch (`runSkillJudge`). The budget gate fires BEFORE dispatch: if the built prompt's estimated input exceeds this, the judge is skipped (`status: budget-exceeded`) rather than truncated. Non-positive or non-integer values silently fall back to `8000`. Only evaluated when `judge: true`. |

**Used by:** `skills/evolve/SKILL.md` (skill-health summary step), `scripts/lib/config/skill-evolution.mjs` (parser), `scripts/lib/skill-judge.mjs` (L3 judge), `scripts/lib/skill-judgments-schema.mjs` (sidecar schema), `skills/session-end/SKILL.md` § Phase 3.6.6 (judge dispatch + coordinator-write).

**Cross-reference:** "Skill Self-Evolution Foundation (OpenSpace-inspired)" (#643; archived in the private Meta-Vault), Sub-issue #646.

**Parity note.** The `skill-evolution:` key is documented in `docs/session-config-template.md` as a **standalone `## Skill Evolution` section** outside the `## Session Config` block — intentionally parity-exempt from `claude-md-drift-check` Check-6. Adding it as a column-0 key inside `## Session Config` would hard-fail every repo with `drift-check.mode: hard` that has not yet adopted the feature.

A repair needs a target file and replacement content. If either is missing or the target has uncommitted changes, the MR opener returns advice without creating a branch. Otherwise it commits in a temporary worktree, checks for owner leakage, runs slopcheck for added packages and pushes before opening a draft. It removes the worktree on exit.

**Root instruction-file activation capture (#652).** This repo's own `## Skill Evolution` block records why the feature was armed (`autonomy: autonomous-gated`) here specifically: the engine was activated for this repo (#652) after the C2 engine (#647/#651) plus the H1 `evidence_kind` guard (session-3) made autonomous-apply safe. Under that gate, the engine may auto-apply ONLY the `command-count` drift shape on the root instruction file, behind the quadruple condition (autonomy ∧ safe-posture ∧ gate-green ∧ evidence ≥ evidence-floor) AND only for `filesystem-fact`-sourced candidates. Plugin-level, local-skill, and remote-skill repair targets are ALWAYS MR-only regardless of this setting.

## Dispatcher Autonomy (#679)

Opt-in configuration for the cross-repo free-repo dispatcher autonomy gate (Epic #673, Sub-issue #679). Controls whether the `/dispatcher` flow runs in advisory mode (surfaces ranked candidates for operator review only) or applies dispatch decisions behind a confidence gate. The default is `off` — fail-closed, no behavior change for repos that omit this block.

All fields live under a top-level `dispatcher-autonomy` object in your Session Config host file (`CLAUDE.md` or `AGENTS.md`), for example:

```yaml
dispatcher-autonomy:
  autonomy: off            # off | advisory | autonomous-gated — default off (fail-closed)
  confidence-floor: 0.5    # float 0.0..1.0 — min confidence before an autonomous-gated dispatch acts
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `dispatcher-autonomy.autonomy` | string (`off` \| `advisory` \| `autonomous-gated`) | `off` | Master autonomy mode. `off`: dispatcher inactive, no cross-repo candidate routing. `advisory`: the dispatcher surfaces ranked free-repo candidates for operator review — no automated dispatch. `autonomous-gated`: surfaces the advisory ranking AND routes dispatches that clear the `confidence-floor` gate. Fail-closed: any invalid/empty value resolves to `off`. |
| `dispatcher-autonomy.confidence-floor` | float | `0.5` | Minimum confidence score (0.0..1.0) required before an `autonomous-gated` dispatch is routed without operator confirmation. Candidates below the floor are surfaced as advisory suggestions only. Bounds: `0.0 ≤ value ≤ 1.0`. Out-of-range values silently fall back to the default. Only evaluated when `autonomy: autonomous-gated`. |

**Used by:** `scripts/lib/config/dispatcher-autonomy.mjs` (parser + `resolveDispatcherAutonomy` resolver), `skills/dispatcher/SKILL.md` (cross-repo dispatch flow).

**Host-local override (#653 pattern).** The effective `autonomy` enum is resolved at config-load time with precedence (highest first): `SO_DISPATCHER_AUTONOMY` env-var > `owner.yaml` `dispatcher.autonomy` (host-local, never committed) > committed `dispatcher-autonomy.autonomy` > `off`. An invalid/empty value at any tier falls through to the next tier — mirroring the `vault-dir` / `baseline-path` host-path resolution layer (`scripts/lib/config/host-paths.mjs`). This keeps a per-host autonomy posture out of the committed Session Config. The pure parser keeps the raw committed value for `claude-md-drift-check` raw-value parity; only the final `loadConfig()` object carries the resolved enum.

**Cross-reference:** "Cross-Repo Vault-Status Mirror + Autopilot Dispatcher" (#673; archived in the private Meta-Vault), Sub-issue #679.

**Parity note.** The `dispatcher-autonomy:` key is documented in `docs/session-config-template.md` as a **standalone `## Dispatcher Autonomy` section** outside the `## Session Config` block — intentionally parity-exempt from `claude-md-drift-check` Check-6 (session-config-parity). Adding it as a column-0 key inside `## Session Config` would hard-fail every repo with `drift-check.mode: hard` that has not yet adopted the feature.

**Root instruction-file adoption capture (#681).** This repo's own `## Dispatcher Autonomy` block is the one-time capture of #681 (dogfooded here), committed with `autonomy: off` — fail-closed, identical to this repo's de-facto state before adoption. Its committed PRESENCE is itself the never-re-ask marker: session-start Phase 1.1's migration trigger checks for the block's existence and will not re-prompt, regardless of the value inside. See the Host-local override paragraph above (#653 pattern) for the full env > `owner.yaml` > committed > `off` precedence chain that lets a machine opt this repo into `advisory`/`autonomous-gated` without editing the committed block.

## Quality Autonomy (#2391) — owner.yaml only

How far the housekeeping `quality-sweep` step may act on what it finds. **Host-local only:** there is no Session Config key, because the autonomy a session may take is the operator's posture on this machine, and a committed key would let an agent that can edit the instruction file raise its own autonomy.

```yaml
# ~/.config/session-orchestrator/owner.yaml
quality:
  autonomy: propose   # report | propose | act — default propose
```

| Value | Effect |
|---|---|
| `report` | The sweep writes a summary and its event. No issue, no fix. |
| `propose` (default) | One issue per new finding, label `quality-sweep`, priority from the CVE deadlines (critical or known-exploited 24 h, high 72 h, medium 30 days). |
| `act` | Like `propose`, and the safe class is fixed in the same session: patch and minor bumps, a CVE fix where a fixed version exists (through a capped override if needed), lint autofix, dead code the tool proves unused. Each fix needs green gates and the normal review before merge. Major upgrades and architecture refactors always become issues with a migration plan. |

**Precedence:** env `SO_QUALITY_AUTONOMY` > `owner.yaml` `quality.autonomy` > `propose`. An unknown value at a tier is ignored with a warning and the next tier decides; the resolver never throws. Check the effective value with `node scripts/quality-sweep-emit.mjs --show-autonomy` (prints the value and its source; warnings go to stderr).

**Ceiling.** `quality:` is a registered optional owner.yaml section: an invalid required section (`owner`, `tone`, `efficiency`, `hardware-sharing`) discards the rest of the file but keeps a valid `quality:`. Any key other than `autonomy` drops the section on its own. When the owner.yaml value is lost — unparseable file, missing YAML parser, dropped `quality:` section — `propose` applies, which is wider than an intended `report`; `--show-autonomy` prints the loader's errors as warnings, so check it after editing the file.

**Used by:** `scripts/lib/config/quality-autonomy.mjs` (`resolveQualityAutonomy`), `scripts/quality-sweep-emit.mjs`, `skills/session-start/references/quality-sweep.md` (the step's procedure).

## Defaults

If no `## Session Config` section exists in the platform config host file (`CLAUDE.md` or `AGENTS.md`), skills use 6 agents, 5 waves, and the field-specific defaults listed above. A bare `/session` defaults to `deep` independently of Session Config.
