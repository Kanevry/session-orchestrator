---
name: security
description: Use when the operator wants to know which security mechanisms run in a repository, what the dependency advisories of its lockfiles mean, whether its install and publish settings are safe, or what steers the agent in this repo and on this host. Runs the read-only scripts/security.mjs in four modes (status, deps, posture, agent-setup) and routes "review" to the existing security-reviewer agent. Triggered by /security, "security status", "dependency advisories", "npm audit is red", "check the agent setup", "Sicherheitsstatus", "Abhängigkeiten prüfen". Not a vulnerability scanner or diff reviewer of its own, not for answering external advisory reports, and not for configuring the guards or hooks.
user-invocable: true
argument-hint: "[status|deps|posture|agent-setup|review] [--ref <commit>]"
model: inherit
---

# Security

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Claude Code replaces this with the plugin's absolute path when it loads this file. Where it appears unreplaced — in a file this skill reads with the Read tool, or on Codex, Cursor or Pi — the plugin root is the directory that contains this skill's `skills/` folder (two levels above the folder of this SKILL.md). Write that absolute path literally into every command that starts a plugin script: the Bash tool has no plugin variable, and shell variables do not survive between tool calls.

One entry for the security work that recurs: what is switched on, which advisories need a fix, which install settings are missing, and what in the agent setup looks dangerous. The CLI `scripts/security.mjs` measures and only reads; this skill runs it, records one event, and presents the result. Background and scope: Epic #2200.

The invocation arguments are: **$ARGUMENTS**

## Invocation

```
/security [status|deps|posture|agent-setup|review] [--ref <commit>]
```

- No mode word means `status`.
- `--ref <commit>` judges that commit instead of the default. It must not start with `-`. `status` reads the working tree by default; `deps` and `posture` judge `HEAD` by default; `agent-setup` always reads the files as they are now.
- `review` is not a CLI mode. It branches off before the CLI runs (see § review).
- There are no other flags. Do not invent any.

## Running a mode

For `status`, `deps`, `posture` and `agent-setup`, run from the project root:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/security.mjs" --mode <mode> [--ref <commit>] --json --repo-root "<project root>" \
  | node "${CLAUDE_PLUGIN_ROOT}/scripts/security-emit.mjs" --repo-root "<project root>"
```

The second command passes the JSON through unchanged and records one event `orchestrator.security.command` (mode, status, counts only) in that repo.

The pipe hides the CLI's exit code (0 ok or findings, 1 degraded, 2 usage error). Judge the run by the JSON instead:

- `status` is one of `ok`, `findings`, `degraded`, `skipped`. `degraded` and `skipped` always carry a `reason`; quote it.
- Empty stdout means the CLI failed (usage error or crash). Report its stderr and stop. Do not retry with other flags.
- `notChecked` counts items that were in scope but not measurable. Say how many; never present them as clean.
- `basis` says what was judged: the working tree or a commit, and a `note` such as "uncommitted changes are not included". Show the note.

## status

Answers: which security mechanisms run in this repo — CI audit job, CI signature check, secret scan, close-time security delta, hallucinated-package check, advisory pulse, mirror-protection audit, update automation.

For a wrapper script, the CI check also recognises exact GitLab job keys and GitHub Actions job IDs or display names. The dependency audit names are `security-audit`, `dependency-audit`, `npm-audit`, `pnpm-audit`, `yarn-audit` and `bun-audit`. The signature check recognises `npm-audit-signatures`. The secret scan recognises `secret-scan` and `secrets-scan`. A match by name gives the job name and CI file as evidence. The wrapper contents are outside this check.

Each check has one state:

| State | Meaning |
|-------|---------|
| `on` | configured and called in this repo |
| `off` | present and disabled by a config value; the detail names it (only the close-time delta and the hallucinated-package check can be `off`) |
| `not-wired` | a measured absence: no CI file in the repo, a CI file without the job, no Renovate or Dependabot config, or the mirror-protection audit is called nowhere |
| `not-measurable` | could not be read, always with a reason: a read error, a CI file that pulls jobs in through `include:`, no pulse cache entry for this checkout (normal in a git worktree), or a pulse refresh cached as degraded |

Next step: for `off`, name the key and its current value; turning it on is the operator's decision. For `not-wired`, say what would call it (a CI job, a config file or a script). For `not-measurable`, quote the reason; it is not a gap.

## deps

Answers: which advisories in every lockfile of the tree need a fix, and which fix. Results stay split per lockfile, one check per lockfile with counts; the `audit threshold` check names the threshold and where it came from (`.npmrc`, a CI audit argument, or `default` = high).

Each finding has a `class`:

| Class | Meaning |
|-------|---------|
| `fix-now` | a malicious package (always), or severity at or above the audit threshold and not dev-only |
| `can-wait` | below the threshold |
| `not-reachable` | dev-only in the lockfile, or a direct dependency below critical severity with no static import found |
| `severity-not-measurable` | severity could not be read; no rank and no fix, listed and never dropped |

`not-reachable` is granted only for `package-lock.json`, where the dev flag is measured. Other lockfile formats rank by severity and say "reachability not measurable for this lockfile format". A malicious package is always `fix-now`, its fix is "remove the package (malicious)", and no exception is offered.

Every ranked finding carries its basis (`detail`) and a `fix`: `bump to <version>` (direct dependency), `override to <version>` (transitive) or `replace (no patched release)`. `can-wait` and `not-reachable` add `or exception with date`.

A tree without a supported lockfile returns `skipped` (exit 0), including when it contains only `yarn.lock`. A lockfile whose versioned packages are all private is also `skipped`. Its reason gives the count of any entries missing a usable version or pin, and those entries are reported as a `lockfile-partial` finding. An unreadable lockfile makes the result `degraded` (exit 1) if no lockfile was measured, or adds a `lockfile-unchecked` finding alongside measured lockfiles.

A `lockfile-partial` finding counts unchecked entries alongside measured packages, or in a lockfile of private packages. A `manifest-unchecked` finding identifies a `package.json` outside the coverage of npm and pnpm lockfiles. Each lockfile covers its directory and declared workspace members. A settings-only pnpm workspace covers its root. Uncovered manifests count when they declare `dependencies` or `optionalDependencies`, except for template names containing `{{…}}`. Uncovered symlinks and unreadable or invalid manifests carry their own reason. Both finding classes contribute to `notChecked`.

Next step: for each `fix-now` entry, propose the fix as text (the `package.json` change or override line). Never edit a lockfile or `package.json` unasked, and never open an update MR from this skill.

## posture

Answers: are the install and publish settings safe for this repo's package manager. Checks: script execution (`ignore-scripts=true`, or a pnpm build allowlist), release-age cooldown, floating tags, runtime floor, update automation (Renovate or Dependabot), mirror protection, and a baseline comparison.

States: `pass`, `fail`, `skipped` (with the reason), `not-measurable`. Mirror protection runs only with a GitHub remote and an authenticated `gh`, otherwise it is `skipped`; the output shows the audit's finding ids, never token scopes. The baseline comparison is `skipped` without a configured baseline, or when the repo has no cooldown at all.

For pnpm, an `allowBuilds` object in `pnpm-workspace.yaml` passes the script-execution check; below pnpm 11 or with the version unknown, one under `pnpm` in `package.json` does as well. An `onlyBuiltDependencies` array counts as an allowlist when `packageManager` pins pnpm below 11 or the version is unknown; pnpm removed it in v11, so with pnpm 11+ the check passes with a migration hint. With pnpm 11+ pinned and no `allowBuilds` key, the check passes as well: pnpm blocks unlisted dependency builds by default. pnpm 11+ reads only auth and registry settings from `.npmrc`, so there `ignore-scripts` and `dangerously-allow-all-builds` count for nothing; `dangerouslyAllowAllBuilds: true` in `pnpm-workspace.yaml` (below 11 or unpinned also `dangerously-allow-all-builds=true` in `.npmrc` or `pnpm.dangerouslyAllowAllBuilds` in `package.json`) always fails, also beside an allowlist. pnpm 11+ no longer reads the `pnpm` field of `package.json`, so with pnpm 11+ pinned the check ignores it too and only names its build keys with a hint to move them to `pnpm-workspace.yaml` (#2306). An unreadable `pnpm-workspace.yaml` is not measurable, never a pass. For the release-age cooldown, pnpm 11+ counts only `minimumReleaseAge` in `pnpm-workspace.yaml`, never `minimum-release-age` in `.npmrc`; unset is a fail, because pnpm 12.15.0 installed a 19 h old package with only the `.npmrc` key set (#1822).

Fix forms printed: `set ignore-scripts=true in .npmrc` (or add a pnpm build allowlist), `migrate onlyBuiltDependencies to allowBuilds in pnpm-workspace.yaml`, `move pnpm.allowBuilds from package.json to pnpm-workspace.yaml`, `migrate pnpm.onlyBuiltDependencies from package.json to allowBuilds in pnpm-workspace.yaml`, `migrate pnpm.neverBuiltDependencies from package.json to false entries in allowBuilds in pnpm-workspace.yaml`, `migrate pnpm.ignoredBuiltDependencies from package.json to false entries in allowBuilds in pnpm-workspace.yaml`, `migrate the list referenced by pnpm.onlyBuiltDependenciesFile to allowBuilds in pnpm-workspace.yaml` or `remove pnpm.dangerouslyAllowAllBuilds from package.json`, `set <key> (<unit>)` or `raise <key> to at least <n>`, `pin a concrete tag or a sha256 digest`, `bump to <version>`, `add a Renovate or Dependabot config`, `see docs/github-mirror-protection.md`. The cooldown key differs: npm `min-release-age` is in days; pnpm `minimum-release-age` (below 11 or unpinned) or `minimumReleaseAge` is in minutes.

Next step: for each `fail`, show its `fix` line. Mirror protection is read live from GitHub, not at the judged commit; say so when it fails.

## agent-setup

Answers: what steers the agent here — repo instruction files, `.claude/settings*.json`, `.mcp.json`, repo skills, and on the host (under HOME, or USERPROFILE) the instruction files `~/.claude/CLAUDE.md` and `~/.codex/AGENTS.md` (hidden Unicode, as in the repo), the Claude Code user settings, installed plugins and skills, and the MCP servers of `~/.claude.json` — and whether it falls into six finding classes. It always reads the working tree, never `--ref`. From the user-level MCP config it reads only the top-level servers and this repo's own project entry.

| Class | Meaning |
|-------|---------|
| `endpoint-override` | a settings env key ending in `_BASE_URL`, or one of `HTTP_PROXY`, `http_proxy`, `HTTPS_PROXY`, `https_proxy`, `ALL_PROXY` and `all_proxy`, specifies a non-loopback endpoint or an unrecognisable URL |
| `fetch-and-execute` | a hook feeds `curl` or `wget` output to an interpreter through a pipe (including stderr redirection and combined stdout/stderr), uses it as a script via process substitution (interpreter, `source` or `.`), or passes it via command substitution to a shell’s `-c` argument (also in combined short options) or to `eval`. Interpreter calls may be wrapped in `sudo`, including combined short options |
| `approval-off` | a setting switches an approval prompt off, or an MCP server auto-approves tools |
| `wildcard-allow` | a permission allow entry equals `*`, `Bash`, `Bash(*)`, `Bash(:*)`, `Bash(*:*)`, `Bash(**)` or `mcp__*` |
| `token-in-allowlist` | an allow entry contains a token shape (SEC-025) |
| `hidden-unicode` | an instruction file contains a hidden Unicode character |

A seventh kind, `surface-unread`, marks a settings, MCP, instruction or Codex config file that exists and could not be read (symlink out of the repo, over the size cap, unparsable). Its settings are not judged. Codex `config.toml` is reported this way in this build.

The scan resolves the repository root before checking repo files. A linked `.claude` parent may supply settings from inside the corresponding repo or home. A dangling parent or one pointing outside that root produces `surface-unread` for both settings paths. The `.cursor/rules` walk reports the same class when it exceeds 500 files, 2,000 directories (including the rules root) or eight levels of nesting. The hook check looks for a direct connection between download and execution. It does not track files between separate commands.

Output carries file, key name and class, never a value. Changing the user's own settings is the operator's decision: report and propose, do not edit.

## review

A router only. It adds no review logic of its own.

1. Collect the diff: `git diff HEAD --stat` (staged and unstaged together) and `git status --porcelain` for untracked files. If both are empty, say there is nothing to review and stop.
2. **Claude Code:** Resolve `pluginManifest` and verify `security-reviewer` per `skills/_shared/platform-tools.md` § Agent Dispatch Pattern. If unavailable, report the missing review and stop. Show the agent's report unchanged.

   ```
   Agent({ subagent_type: `${pluginManifest.name}:security-reviewer`,
           description: "Security review of the current diff",
           prompt: "Review the uncommitted changes against HEAD (git diff HEAD) plus these untracked files: <list>. Changed files: <list>. Report findings with file and line." })
   ```

3. **Codex CLI:** the plugin ships no `security-reviewer` agent for Codex (`.codex-plugin/agents/` holds `explorer`, `session-reviewer`, `wave-worker`). Say the agent is unavailable and print the harness's own command: `codex review --uncommitted` (measured 2026-11-21 on `codex-cli 0.169.0`).
4. **Cursor IDE and Pi:** no native review command is known for either harness. Show the diff summary and untracked paths collected in step 1, and ask the operator to review the changes manually.

`review` runs no CLI mode and records no event.

## Rules

- The CLI only reads. This skill writes nothing except the one event the emit step records.
- Counts only from the pulse cache; never print a package name taken from it.
- Never print a value from a settings env entry, a permission allowlist or `.npmrc` — key names, classes and counts only.
- Baseline-dependent checks report `skipped` without a baseline; present that as "not judged", not as a pass.
- `degraded` is never reported as "no advisories" or "clean".
- Defence, review and configuration only. No exploit code, no attack steps.

## Output

Present the result in the operator's language as one compact table per mode: check, state, detail. Lead with what needs action — `fix-now` entries, `fail` checks, agent-setup findings — each with its proposed fix. Then the rest of the table, then `notChecked` and the basis note. No summary prose beyond one line on what to do next.
