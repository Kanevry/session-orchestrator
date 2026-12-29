# Install, Upgrade, Uninstall

Everything the README's short install block leaves out: the full requirement
matrix, the per-harness install commands with their caveats, how an upgrade is
detected and performed, and exactly what remains in your repository after an
uninstall.

- [Requirements](#requirements)
- [Install](#install)
- [Platform support](#platform-support)
- [Upgrade](#upgrade)
- [Uninstall](#uninstall)
- [Add-on: lead-session-orchestrator](#add-on-lead-session-orchestrator)

## Requirements

“Required” means the core workflow needs it. “Feature requirement” means you
need it only when using the named feature. Install Node packages with npm; the
committed lockfile is `package-lock.json`. Do not run `pnpm install` in this
checkout. <!-- sources: package.json:26; scripts/check-package-manager.mjs:140-158,193-235 -->

**Support tiers.** macOS and Linux are checked before every release. Windows gets
less testing. It runs, but there is no native acceptance path before each release;
bugs reported against it get fixed. The dated measurements below are evidence of
what worked on the machines named, not a guarantee.

On native Windows, install [Git for Windows](https://gitforwindows.org/) for
the plugin's `sh` hook wrappers. [Claude Code](https://code.claude.com/docs/en/setup)
can use PowerShell without Git Bash. These wrappers still need `sh`. Claude Code
starts the plugin's local MCP server directly with Node, without Bash, jq or
`scripts/windows-setup.mjs`. <!-- sources: .claude-plugin/plugin.json:15-17; hooks/hooks.json:14; hooks/run-node.sh:1-29 -->

Measured on 2026-10-14 with Windows 11 (10.0.26200), Node 24.14.0, Windows
PowerShell 5.1, Git for Windows 2.55 and Claude Code 2.1.296:
<!-- sources: scripts/ci/windows-smoke.mjs:2-3,53-89,101-150; .claude-plugin/plugin.json:15-17 -->

- `claude --plugin-dir <checkout> mcp list` reported the Node MCP server as
  connected. <!-- sources: .claude-plugin/plugin.json:15-17 -->
- All 31 configured hook commands exited 0 through Git Bash, each in under
  1.5 seconds; the destructive guard denied a hard reset. <!-- sources: hooks/hooks.json:1-270; scripts/ci/windows-smoke.mjs:101-150 -->
- Quality gates captured UTF-8 output and correct exit codes, reported a missing
  command as `fail`, and ended the process tree on timeout with `taskkill /T /F`.
  Survivor reporting uses measured PIDs, or `null` when measurement is unavailable.
  The process table is read with PowerShell 7 when it is installed
  (`%ProgramFiles%\PowerShell\7\pwsh.exe`), otherwise with Windows PowerShell
  5.1, which sufficed on the measurement machine. On one external Windows 11 host
  5.1 crashed or timed out; survivors are then reported as not measurable
  (`null`), never as zero (#1859).
  <!-- sources: scripts/ci/windows-smoke.mjs:53-89; scripts/lib/process-group.mjs:1010-1040; scripts/lib/win-process-tree.mjs -->
- Plugin validation passed 239 checks with 0 failures; the native
  `scripts/ci/windows-smoke.mjs` probes passed 49/49 on the measurement machine;
  an external host reported 45 to 48 of 49 on 5.13.0, caused by the process-table
  query (#1859).
  <!-- sources: scripts/validate-plugin.mjs:1-37; scripts/ci/windows-smoke.mjs:18-25 -->

The SessionStart hook timeout is 10 s (it was 5 s; #1859). Configured gate
commands (`test-command`, `typecheck-command`, `lint-command`) run through
`cmd.exe` on Windows, so POSIX forms such as `VAR=1 cmd` or `2>/dev/null` fail
(closed). Write gate commands that work in `cmd.exe`, for example a
`package.json` script (GH#80 point 3).
<!-- sources: hooks/hooks.json; scripts/lib/process-group.mjs:1042-1044; scripts/lib/gates/gate-helpers.mjs:446 -->

The contributor test suite does not pass on Windows yet: 19,651 passed and 881
failed natively (2026-10-14), almost all of them POSIX assumptions inside the
tests (`sh`, `/` separators, symlinks); tracked in #1613. The 18 test files named in GH#81 now pass natively (#1860). The full suite runs on
GitLab only: the GitHub mirror carries no `tests/` directory. GitHub Actions runs
the product checks above in the informational `test-windows-smoke` job
(`windows-latest`, non-blocking for now): `npm run test:mirror`, then
`scripts/ci/windows-smoke.mjs`.

Not yet measured: a complete Claude Code run with model calls, and Codex CLI /
Cursor / Pi on native Windows. WSL counts as Linux.
<!-- sources: .github/workflows/test.yml:88-133; scripts/ci/windows-smoke.mjs:2-3 -->

### Core and installation

| Dependency | Status / version | Without it, you cannot... |
|---|---|---|
| **Node.js** | Required, **>=24.0.0**. Check `node --version`. | Run the ES-module scripts and Node hooks. <!-- sources: package.json:25-27,64-78; hooks/run-node.sh:22-29 --> |
| **Git and a git repository** | Required. | Read session-start repository state or use git-based workflow operations. <!-- sources: hooks/on-session-start.mjs:605-612; scripts/lib/quality-gate.mjs:403-468 --> |
| **A coding agent** | Required: Claude Code, Codex CLI, Cursor IDE or Pi; use the matching setup guide below. | Load commands, skills and platform integration. <!-- sources: package.json:4,112-121; .claude-plugin/plugin.json:5; scripts/codex-install.mjs:1-18; scripts/cursor-install.mjs:3-9; scripts/pi-install.mjs:1-18 --> |
| **Codex CLI version** | Feature requirement for the Codex route: **0.160 or later**, **0.177.1 or later with a ChatGPT account**, as documented in its setup guide. | Use the documented marketplace installation route. <!-- source: docs/codex-setup.md:7-8,37-56 --> |
| **Claude Code plugin support** | Required for the Claude Code route; **no minimum version is declared** in `package.json` or `.claude-plugin/plugin.json`. Before 2.1.119 Claude Code may load none of the hooks, because it does not know one of the hook events. | Use `/plugin` installation and the Claude Code hooks. <!-- sources: package.json:25-27; .claude-plugin/plugin.json:1-19; hooks/hooks.json:6-18 --> |
| **POSIX sh** | Required for shell-wrapped hooks; Claude Code on Windows uses `sh` from Git for Windows. | Launch the configured hook wrappers, including scope and destructive-command guards. <!-- sources: hooks/hooks.json:14,49,69; hooks/run-node.sh:1-29 --> |
| **npm** | Required for the Cursor install, for clone-based dependency setup and manual dependency repair; expose it on the harness PATH. | Install missing packages, run npm scripts or update a local clone. <!-- sources: package.json:64-78; scripts/self-update.mjs:200,299; mcp/servers.json:8 --> |
| **Runtime Node packages** | Required, installed from `package.json`: `@babel/parser`, `ajv`, `js-yaml`, `mdast-util-to-string`, `remark-parse`, `unified`, `yaml`, `zod`, `zx`. | Load scripts importing these parsers, validators and utilities. No separate global installation is needed. <!-- source: package.json:94-104 --> |
| **Development Node packages** | Contributor requirement: `@commitlint/cli`, `@commitlint/config-conventional`, `@eslint/js`, `@vitest/coverage-v8`, `esbuild`, `eslint`, `husky`, `lint-staged`, `prettier`, `remark`, `vite`, `vitest`. | Run the build, lint, test, coverage, formatting and git-hook tools from the checkout. Runtime-only installs can omit them. <!-- sources: package.json:76-93,105-118 --> |
| **pnpm** | Optional, for consumer projects whose quality commands use it; this plugin checkout is npm-canonical. | Run those consumer quality commands. It is not required to install this plugin. <!-- sources: scripts/check-package-manager.mjs:140-158,193-235; .claude/rules/development.md:36-37 --> |
| **tsgo** | Optional, for a consumer project's TypeScript gate. Not declared as a dependency here. | Run a consumer gate configured to use `tsgo`; this repo's typecheck uses `node --check` instead, plus `tsc --noEmit` over the so-hud hook logic (`mods/so-hud/tsconfig.check.json`). That step uses the `typescript` package npm installs as a transitive dev peer; without it (no `npm ci`) `npm run typecheck` fails rather than skipping. <!-- sources: package.json:73,80-103; scripts/typecheck.mjs:10,30,48-74; package-lock.json:4305-4311 --> |

### Dependencies for individual features

| Dependency | Status / scope | Without it, you cannot... |
|---|---|---|
| **Bash** | Required for the default launcher in `mcp/servers.json`. Claude Code starts its MCP server with Node. | Start the shell MCP server. The [native Node MCP setup](#native-windows-mcp-opt-in) avoids Bash for that server. <!-- sources: mcp/servers.json:4-8; .claude-plugin/plugin.json:15-17; scripts/windows-setup.mjs:7-29 --> |
| **jq** | [Installation and affected skill steps](./USER-GUIDE.md#prerequisites) | Merge legacy learnings, use the shell grounding helper or tmux event and GitLab CI panes, or run snippets that invoke jq. <!-- sources: scripts/compute-grounding-injection.sh:31-33; scripts/migrate-legacy-learnings.sh:67-79; scripts/lib/tmux-layout/layouts.mjs:152; scripts/lib/tmux-layout/vcs-detector.mjs:133 --> |
| **GitLab and authenticated glab** | Optional GitLab integration; only needed for repositories using GitLab. | Use GitLab API-backed issue and merge-request operations. GitLab is not needed for a GitHub repository. <!-- sources: scripts/lib/vault-backfill/glab.mjs:29,53; scripts/lib/autopilot/mr-draft.mjs:144 --> |
| **GitHub and authenticated gh** | Optional GitHub integration; only needed for repositories using GitHub. | Use GitHub API-backed issue, pull-request and protection-audit operations. <!-- sources: scripts/lib/autopilot/mr-draft.mjs:167; scripts/github-protection-audit.mjs:248-279 --> |
| **A Markdown notes vault (`vault-dir` / `SO_VAULT_DIR`)** | Optional: enable it in Session Config with `vault-integration.enabled: true` and `vault-integration.vault-dir`. `SO_VAULT_DIR`, a `vault-dirs:` entry in your host-local `owner.yaml` that matches the working directory, or `paths.vault-dir` there (in that order) overrides the committed path on one machine. | Run `/portfolio` (with `gitlab-portfolio` enabled it exits with an error), mirror session and learning records into the vault at `/close` and `/evolve`, keep the live-status board `01-projects/_active-sessions.md`, or get the untracked-vault-files note at `/close`. <!-- sources: scripts/lib/config/host-paths.mjs:38; scripts/lib/config.mjs:88-89,114-133; skills/portfolio/SKILL.md:34,39; scripts/lib/gitlab-portfolio/cli.mjs:193-199,211-216; skills/vault-mirror/SKILL.md:26-32,277-279; skills/session-start/SKILL.md:117-119; skills/session-start/references/phase-1-7-vault-status-board.md:7,42; skills/session-end/SKILL.md:321,323; skills/session-end/references/phase-3-documentation-updates.md:208; skills/session-end/references/phase-3-7e-vault-orphans.md:11 --> |
| **npx, Playwright and browser binaries** | Feature requirement for web end-to-end tests; install Playwright in the **target project**. | Run the web test driver. It refuses to download a missing Playwright package implicitly; install the target's browser binaries explicitly. <!-- sources: scripts/lib/playwright-driver/runner.mjs:89,258-271,301 --> |
| **@axe-core/playwright** | Optional package in the web test target. | Collect axe accessibility violations; that check is skipped when the package is absent. <!-- source: scripts/lib/playwright-driver/runner.mjs:61-80,224 --> |
| **peekaboo, macOS 15+ and UI permissions** | Feature requirement for native macOS UI tests; Screen Recording and Accessibility permissions are required. | Drive native UI tests and capture their screenshots / accessibility tree. Other platforms skip this driver. <!-- sources: skills/peekaboo-driver/SKILL.md:49-58,63-84 --> |
| **offload and a configured remote host** | Optional remote wave execution and remote pre-push gate. | Dispatch those jobs to the declared host. The coordinator invokes `offload`; its transport setup belongs to that external tool. <!-- sources: scripts/lib/wave-executor/remote-dispatch.mjs:45-47,180-184; scripts/lib/pre-push-remote-gate.mjs:58-70 --> |
| **tmux** | Optional session side-channel layout. | Create the tmux panes used to observe session progress. <!-- source: scripts/lib/tmux-layout/tmux-shell.mjs:24,64 --> |
| **ps** | Feature requirement for process and resource probes on supported POSIX hosts. | Collect the process snapshots used by resource monitoring and orphan detection. <!-- sources: scripts/lib/resource-probe/probe-platform.mjs:167; scripts/lib/orphan-reaper/ps-snapshot.mjs:164 --> |
| **sysctl, memory_pressure and vm_stat (macOS); cat (Linux); tasklist (Windows)** | Optional host resource probes, using the OS-specific tools. | Collect the corresponding swap, memory-pressure and process measurements; unsupported or failed probes return unknown. <!-- sources: scripts/lib/resource-probe/probe-platform.mjs:115-128,245-299 --> |
| **du** | Feature requirement for project hygiene size measurements. | Measure directories in that hygiene check. <!-- source: scripts/lib/project-hygiene.mjs:284 --> |
| **tar** | Feature requirement for package staging and vault-consolidation backups. | Extract the npm package during staging or create a consolidation backup. <!-- sources: scripts/lib/plugin-package-stage.mjs:129; scripts/lib/vault-consolidate-fs.mjs:294 --> |
| **awk, grep, sed and sort** | Feature requirement for the shell documentation-consistency check. | Run that check's text extraction and comparison pipeline. <!-- sources: scripts/check-doc-consistency.sh:5,117-139 --> |

The Node and shell binaries must be visible to the agent process, not just your
interactive terminal. Hook shells do not read your shell startup files; use
`SO_NODE_BIN=/absolute/path/to/node` if Node cannot be resolved on the inherited
PATH. The file must be named `node`, `nodejs`, `node<version>` or `bun` (also
with `.exe`) and lie outside the project and `node_modules`; any other value is
skipped. On native Windows, [Codex hooks](./codex-setup.md) use `commandWindows`
through `cmd.exe` and require `node` on PATH. <!-- sources: hooks/run-node.sh:5-18,22-29; hooks/codex-win.cjs -->

### Bun as the hook runtime (opt-in) <!-- Bun als Hook-Laufzeit -->

Claude Code runs several hooks per tool call, and most of a hook's time is the
start of its runtime. Bun starts faster than Node. To run the hooks on it,
export an absolute path before you start Claude Code:

```sh
export SO_NODE_BIN="$HOME/.bun/bin/bun"
```

- Use Bun 1.5.0 or newer. Older versions are not supported: files of the project
  may switch the guards off, and the warning at session start may not appear.
- The launcher sets `BUN_OPTIONS` for every hook. Under any file name, Bun then
  starts without `.env` loading, without `bunfig.toml` and without automatic
  package installs, so hooks read the same configuration as under Node. Your own
  `BUN_OPTIONS` still reaches the project commands that a hook starts
  (typecheck after an edit, Stop gate).
- Unset the variable and start a new session to go back to Node.

**What is checked.** `npm run test:hook-runtime -- --a node --b bun` in a source
checkout runs every tool-call, subagent, batch and directory-change hook with
the same inputs on both runtimes. It compares stdout, stderr, the exit status
with the decision, the event lines and the state files. SessionStart, SessionEnd
and Stop hooks are listed as not covered. The check reads the Claude Code hook
manifest; the manifests of the other harnesses are not measured with Bun.
One known difference: when a guard exits before it has read its whole input,
the warning of the Codex `apply_patch` adapter names "(EPIPE)" under Node but
not under Bun, because Bun reports no broken pipe. The decision is the same.

**Not tested with Bun yet.** For shell and edit calls, Claude Code now starts one
process per event (`hooks/dispatch.mjs`). No complete comparison of that process
on Bun exists. Node stays the default: Bun is used only if you set `SO_NODE_BIN`.

**What is not supported.** Do not bundle the hooks or compile them to a single
executable (`bun build`, `bun compile`). The guards find their rule files
relative to their own location and lose them in a bundle. The MCP server starts
with the Node on your PATH and ignores `SO_NODE_BIN` in Claude Code. Native
Windows is not measured.
<!-- sources: hooks/run-node.sh; hooks/on-session-start.mjs (BUN_MIN_VERSION); scripts/hook-runtime-diff.mjs; hooks/codex-apply-patch-guard.mjs (EPIPE warning); .claude-plugin/plugin.json:15-17 -->

## Install

### Native Windows MCP (opt-in)

Use this only for clients that load the installed plugin's `mcp/servers.json`.
Claude Code launches Node directly. The Cursor project installer alone does
not create this plugin cache. Native Windows end-to-end operation for Codex
CLI and Cursor remains unverified.
<!-- sources: .claude-plugin/plugin.json:15-17; mcp/servers.json:4-8; scripts/windows-setup.mjs:7-29 -->

On Codex, run `codex plugin list --json` and find the enabled
`session-orchestrator` entry. Use its exact `marketplaceName` and `version`
under `$env:CODEX_HOME` (default `$HOME\.codex`). Replace the example path
below. Run these commands from the updated checkout in Windows PowerShell
5.1 or PowerShell 7. <!-- sources: scripts/runtime-readiness.mjs:145-178; scripts/windows-setup.mjs:9-27 -->

The Node helpers that invoke a CLI, including `runtime-readiness.mjs --codex`
and `--claude`, look for native executables such as `codex.exe` or `claude.exe` on a trusted PATH
outside the project. A `.cmd` shim alone can work in a terminal and still fail
these checks. Use `--root` with the verified installation path to check the
files directly. Only check trusted installations, as the probe imports plugin
code. <!-- sources: scripts/lib/native-command.mjs:16-54; scripts/runtime-readiness.mjs:208-247 -->

```powershell
$plugin = 'C:\Users\YOU\.codex\plugins\cache\kanevry\session-orchestrator\VERSION'
node scripts/runtime-readiness.mjs --root "$plugin" --json
if ($LASTEXITCODE -eq 0) { node scripts/windows-setup.mjs "$plugin" }
```

Run the setup script from the updated checkout, targeting the installed plugin
inside `plugins/cache`. A directory marketplace can copy its `.git` directory
into the cache. In this case setup requires one enabled installation in
`codex plugin list --json` matching the current profile, marketplace, plugin
name and version. Git worktree files remain protected. On Windows the check
needs a native Codex executable on PATH. A `codex.cmd` shim alone is insufficient.

Setup changes only the installed plugin's MCP command to the current native
Node executable and the absolute
`scripts/mcp-server.mjs` path, preserving other servers and keeping the original
configuration in `mcp/servers.json.before-windows-setup`. Restart the agent to load it.
To roll back, inspect the backup first and restore its original contents to
`mcp/servers.json`. Remove `mcp/servers.json.before-windows-setup` before running setup again.
Reinstalling the plugin replaces this local
configuration; run setup again for the new install path. This opt-in avoids
accidentally selecting Windows' `bash.exe` WSL launcher. The native server has
the same two read-only tools and needs neither Bash nor jq.
<!-- sources: scripts/windows-setup.mjs:7-34; mcp/servers.json:4-8; scripts/mcp-server.mjs:111-154 -->

If you pinned a standalone server in the active Codex profile's `config.toml`,
check `codex mcp get session-orchestrator --json` after an update. Inspect
`transport.args` for an old cache path. Back up the file before updating the
path or removing that override to restore bundled discovery. Preserve custom
environment settings and keep the project's working directory.
For Codex, recheck `node scripts/runtime-readiness.mjs --codex` and review
hook approvals after changing the installed files.

### Claude Code marketplace installation and other platforms

In Claude Code, add the Kanevry marketplace before installation. Then start
a new Claude Code session or run `/reload-plugins` to load the plugin.

Windows package staging launches npm through its JavaScript entrypoint, so Node
and npm must be installed together or npm must be on an absolute PATH.
In Windows PowerShell 5.1, run the commands joined with `&&` below one at a
time and stop on any error. If your shell does not expand `~` in a path, write
`$HOME` instead. [PowerShell 7](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_pipeline_chain_operators)
and Git Bash support the `&&` chains as written.

What you install by hand depends on the harness. All of them need Node.js 24 or
later with npm. In Claude Code there is no further install step: current
versions fetch the plugin's Node packages themselves (older ones did not, so
[check once](#claude-code-check-the-node-dependencies)). Pi installs the plugin
from npm with one command. Cursor IDE takes one npm command and one setup
command per project. The Codex CLI path runs from a clone and includes an
`npm install` step, the DeepSeek Harness preview an `npm ci` step.

| Platform | Install |
|---|---|
| **Claude Code** | `/plugin marketplace add Kanevry/session-orchestrator` then `/plugin install session-orchestrator@kanevry` (run both inside Claude Code). [Start your first session](#first-session-in-claude-code). |
| **Codex CLI** | `git clone https://github.com/Kanevry/session-orchestrator.git ~/Projects/session-orchestrator && cd ~/Projects/session-orchestrator && npm install && node scripts/codex-install.mjs` |
| **Cursor IDE** | `mkdir ~/.so-cursor && npm i --prefix ~/.so-cursor --ignore-scripts session-orchestrator`, then once per project `node ~/.so-cursor/node_modules/session-orchestrator/scripts/cursor-install.mjs /path/to/your/project`. Keep `~/.so-cursor` in place. From a clone instead: [Cursor setup](cursor-setup.md#from-a-clone) |
| **Pi** | `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`, then `pi install npm:session-orchestrator` ; dev fallback: `git clone https://github.com/Kanevry/session-orchestrator.git ~/Projects/session-orchestrator && cd ~/Projects/session-orchestrator && npm install && node scripts/pi-install.mjs /path/to/your/project --settings-only` |

Open the run for your version and look for **Verify public npm install** to see the clean Node.js 24 install and Bash guard result. [Public check runs](https://github.com/Kanevry/session-orchestrator/actions/workflows/publish.yml)

Select your version on npm to view its source commit and build workflow under Provenance when available. [npm package](https://www.npmjs.com/package/session-orchestrator)

### Claude Lite, standalone Codex or the full plugin?

Claude Lite and standalone Codex include `debug`, `deepen`, `eli5` and `grill`.
The Claude Lite plugin ships without hooks. The full plugin for Claude Code
adds subagents for parallel work and local hooks such as `SessionStart`
and `PreToolUse`.
In Claude Code, use the `debug` command from your Claude Lite README.
For a plugin named `session-orchestrator-lite`, run `/session-orchestrator-lite:debug`.
In Codex, pick the skill from the intended plugin. The skills-only export
omits the docs server. To run `session`, `go` or `close`,
[install the full plugin](#claude-code-marketplace-installation-and-other-platforms).

### Which MCP tools does the OpenAI directory include for ChatGPT and Codex?

[Connect in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6b03edd3823c8191b9801ee570cb327b).
Try “Explain this plan with `eli5`.”

The ChatGPT package and local Codex build (`--target agent-plugin`)
include four skills (`debug`, `deepen`, `eli5` and `grill`). Five read-only tools
on the public docs server search and read docs, check the configuration, list
skills and show release notes.
The skills-only build (`--target openai` without `--with-mcp`) omits the docs server.
Connect directly to `https://mcp.session-orchestrator.com/mcp` for the
five read-only tools. The plugin supplies the skills. The separate local
MCP server uses stdio and provides `session_config` and `session_metrics`
for the current project.
These packages cannot run `session`, `go` or `close`.
[Set up the full plugin](https://session-orchestrator.com/#install).

Was kann unser ChatGPT-Plugin? Es bietet vier Skills und fünf Tools.
Nach der Installation ist es über MCP mit unserem Doku-Server verbunden.
Wer den Doku-Server direkt einbindet, erhält nur die fünf Werkzeuge.
Die vier Skills liefert das Plugin.
[Eine Session lokal starten (nur in der vollständigen Ausgabe)](https://session-orchestrator.com/de#install).

### Check a project from your agent

Im geöffneten Git-Projekt liest `session_config` die Projektkonfiguration
und `session_metrics` die Messwerte deiner Sitzungen. Beide MCP-Werkzeuge
laufen lokal. Der öffentliche MCP-Server kann deine Dateien nicht selbst öffnen.

In the intended Git project, ask your agent to list the local
`session-orchestrator` MCP tools. The plugin offers two read-only tools.
When using both editions in Claude Code, choose a Lite build with a different
plugin name. Look for `session_config` under the full plugin and `list_skills`
under Lite. If the [hosted documentation server](https://session-orchestrator.com/mcp)
already provides `list_skills`, skip manual setup. Use a name such as `so-docs`
when adding it separately.

- `session_config` reads the project's Session Config. Its text can include private settings.
- For a history table check that `session_metrics` lists `trends` under `view`.
  Request `{"view":"trends"}` for the six display columns in Markdown. The
  tool takes the last five measured sessions in append order and shows the
  newest completion first, with UTC dates and unknown cells blank. Fewer
  than two measurements produce a short notice.
- For counts and token coverage use `{"view":"summary"}` if advertised.
  Older versions can ignore unknown arguments and return full records.
  Skip any call whose view is missing from the installed tool's input schema.
- Use `{}` or `{"view":"full"}` only when you need the original JSONL and
  token summary. The full response can include session IDs, branch names and
  outcomes. The client can forward tool results to the model it uses.

The summary returns up to five measured sessions in append order. The
`sessions` rows include mode, status, UTC completion time, rounded elapsed
minutes and counts for waves, agents, files, input and output tokens.
`agentsWithTokens` counts agents with token observations. Zero coverage
can indicate partial totals. Unknown measurements stay `null`.
`excluded` counts unmeasured records after deduplication across the ledger.
`state` distinguishes a missing ledger, no readable records (`empty`),
only excluded records (`unmeasured`) and a `measured` window.
The JSON text and the structured result contain the same object.

### Local marketplace for contributors

Never register a checkout you work in. Claude Code copies the whole directory
into its plugin cache, including ignored files such as `.env.local`. From the
clone, prepare a separate, clean load worktree outside the repository.

```bash
git worktree add --detach /absolute/path/to/so-load HEAD
cd /absolute/path/to/so-load
npm ci --omit=dev --ignore-scripts
claude plugin marketplace add /absolute/path/to/so-load
claude plugin install session-orchestrator@kanevry
```

Keep local configuration and development work out of this tree. For a load
worktree pinned to a release tag, see `scripts/load-worktree.mjs`.

At session start, `runtime-readiness` checks the top level of this plugin's
local Claude marketplace sources and all its Claude and Codex cache versions.
It reports `.env*` names except `.env.example` and flags unreadable paths.
An unchanged finding is repeated once a week per repository, a new file at once.
It never reads environment file contents. Stop installing or updating from
the affected source. Switch to a clean load worktree or the packed copy
described below. Consult the owner before removing copies and rotate any
affected values.

### First session in Claude Code

Start a new Claude Code session in your project or run `/reload-plugins`.
Use the full [plugin command names](https://code.claude.com/docs/en/skills)
in the Claude Code prompt. Send each command separately.

1. In a new project, run `/session-orchestrator:bootstrap --fast --no-interview`.
   Check the test, typecheck and lint commands in `AGENTS.md`.
2. Run `/session-orchestrator:session feature` and describe the task.
3. Review the proposed plan. Run `/session-orchestrator:go` only when you agree.
4. When the work is done, run `/session-orchestrator:close` to verify and commit it.

`/session`, `/plan` and `/debug` belong to Claude Code itself (measured with 2.1.358, 2026-12-29):
type `/session-orchestrator:session housekeeping`, `/session-orchestrator:plan` and
`/session-orchestrator:debug`. If one of these returns `Unknown command`, check in
`/plugin` that the full Session Orchestrator plugin is installed and enabled.

### Headless Claude Code (`claude -p`): two commands need the namespaced form

`session` and `plan` are reserved terminal-only built-in names in non-interactive
sessions. Under `claude -p` the bare form answers `"/session isn't available in
this environment."` — that is the harness, not the plugin, and no frontmatter or
manifest field overrides it (claude 2.1.273, measured 2026-09-16). Use the
namespaced form:

```bash
claude -p "/session-orchestrator:session deep"
claude -p "/session-orchestrator:plan feature"
```

Use the same plugin prefix in [interactive Claude Code](#first-session-in-claude-code).

When loading a checkout with `claude -p --plugin-dir <checkout>`, select a
permission mode with `--permission-mode` for `/session-orchestrator:bootstrap`.
Without it, bootstrap ended without a result in the measured run (#2246, note
368397). That run covered only the `--plugin-dir` invocation.

### Claude Code: check the Node dependencies

Current Claude Code installs the plugin's Node dependencies itself during
`/plugin install`. Measured 2026-10-28 on macOS (Apple M4, Node 24.22.1) with
Claude Code 2.1.312 in an empty profile, against the slim snapshot the GitHub
mirror publishes for plugin 5.14.0: `claude plugin marketplace add
Kanevry/session-orchestrator` and `claude plugin install
session-orchestrator@kanevry` both exited 0, and 11 of 11 runtime packages
resolved from the install path. `/session-orchestrator:bootstrap --fast
--no-interview` wrote `.orchestrator/bootstrap.lock` and the `## Session
Config` block (149-223 s across five runs). `/session-orchestrator:session
feature ...` ended at a plan offering `/go` with no project file changed, after
the session asked one or two questions that the run answered with "1". The
questions were the scope of the change, a CI setup choice, or, in one run, the
Dispatcher Autonomy choice of session-start Phase 1.1. The model route was an
Anthropic-compatible endpoint (model `gpt-6-sol`). Without
`SO_TELEMETRY_DISABLED=1` the first session stopped at the one-time telemetry
consent question instead, because the hook of 5.14.0 asked it in headless
`claude -p` runs too. Fixed in 5.16.0 (#1872): the hook no longer asks in CI or
when `CLAUDE_CODE_ENTRYPOINT` starts with `sdk` (as in `claude -p`). In 2 of 5
runs the plugin's SEC-008 detector reported that a command the model chose had printed the session's own
`CLAUDE_CODE_MESSAGING_TOKEN`. That token belonged to the throwaway session and
ended with it; the cause is tracked in #1873, and those two runs are not
counted as clean. Older Claude Code versions did not install the dependencies,
so check once. First locate the installed plugin:

```bash
claude plugin list --json
```

Find the enabled `session-orchestrator@kanevry` entry, then replace the
placeholder below with its `installPath` value. The command installs only when
the dependencies are missing:

```bash
cd "/absolute/installPath/from/the/list" && { [ -d node_modules/js-yaml ] && echo "dependencies present, nothing to do" || npm install; }
```

If it ran `npm install`, restart Claude Code. If the entry is missing or
disabled, resolve it through `/plugin` first. Use the path reported for that
entry; another cached version or a nested dependency is not the installed
plugin.

From the release after 5.14.0 on, the plugin ships `scripts/runtime-readiness.mjs`
(#1848), which does the same check without guessing. It reads one install:
declared runtime dependencies (Node's `node_modules` lookup), two import probes
in a fresh child process, and the owner-config source. Exit 0 means ready, 3 not
ready, 1 usage or target error, 2 system error (also when the import probe
itself crashed while every dependency is present). It installs nothing unless
you pass `--repair`, which runs `npm ci` (or `npm install` without a lockfile)
with `--ignore-scripts`, and with `--omit=dev` only for a plugin install: in a
git checkout it keeps the dev dependencies, so vitest and eslint survive.
The report also names the running Node.js version and warns when it is older than
the plugin needs (from the release after 5.28.0 on); the exit code stays the same.
`--codex` and `--claude` pick the enabled install and stop when there is more
than one:

```bash
node <installPath>/scripts/runtime-readiness.mjs [--root <dir> | --codex | --claude] [--repair] [--json]
```

From 5.21.0 on, the npm package also exposes the same check as a command, with
the same options and exit codes: `npx session-orchestrator doctor`, or
`session-orchestrator doctor` after a global install.

Session start also runs a `runtime-readiness` banner probe (24 probes now). It
warns at every start when the install the harness loaded lacks runtime
dependencies, so a new version cache is re-checked automatically. It installs
nothing.

### Re-running the install smoke (maintainers)

`scripts/install-smoke.mjs` (#1764) repeats the measurement above from an empty
throwaway profile. Rerun it after each release:

```bash
node scripts/install-smoke.mjs --harness <claude|codex|codex-clone> --model <id> [--repair] [--json] [--out <file>]
```

With a local `--source`, all three paths stop before installation or copying
if the directory scan finds environment files or cannot finish.

Credentials come only from `SMOKE_ANTHROPIC_BASE_URL` / `SMOKE_ANTHROPIC_API_KEY`
(Claude Code) or `SMOKE_OPENAI_BASE_URL` / `SMOKE_OPENAI_API_KEY` (Codex), and
the endpoint must be Anthropic- or OpenAI-compatible. The smoke installs from
the GitHub mirror, runs the readiness check, `/bootstrap --fast
--no-interview`, and one feature session. It answers a session's questions with
"1" (up to 3), but not after the plugin's SEC-008 detector reported a secret in
a command output. It sets `SO_TELEMETRY_DISABLED=1` in the profile. It passes
only when the session ends at a plan offering `/go`, has changed no project file
(committed or not) since bootstrap, and shows a successful tool call that opened
the session skill. A `secret-hygiene` step fails the run when the detector fired.
A model that writes the requested file without planning fails the smoke; that is
recorded as model behaviour (see [Codex setup](codex-setup.md)). A readiness
step that finds missing dependencies stays failed even after `--repair` fixed
them: the documented install path alone was not runnable, and the `repair`
step records separately that the repair works.

**The smoke is not a sandbox.** The profile, caches and temp files live in a
throwaway directory, but the model steps run with
`--dangerously-skip-permissions` (Claude Code) or
`--dangerously-bypass-approvals-and-sandbox` (Codex) as your OS user. A tool
call can read or change any file you can reach by absolute path. Whoever
answers the model calls and the plugin source you install therefore act with
your rights. Run it only against an endpoint and a source you trust, or as a
separate OS user or in a VM. The model key is kept out of every tool call's
environment, but a deliberate read of the key file is not prevented.

**Last run: 2026-10-29, plugin 5.16.0** (macOS on Apple M4, Node 24.22.1, from
the GitHub mirror, `--keep`). Every install step passed on all three paths:

- **Claude Code 2.1.312:** `marketplace add` and `install` exited 0, readiness
  reported 11 of 11 dependencies. Bootstrap and session were not measurable:
  the model endpoint answered 429 (`claude-sonnet-4-6`, credentials cooling
  down), and two other Claude model ids returned 503 and 404.
- **Codex CLI 0.160.1, short form:** the new cache had 0 of 11 dependencies,
  and `--repair` brought it to 11 of 11 in 3.7 s. Bootstrap passed. The
  session failed: model `gpt-6-sol` wrote `CONTRIBUTING.md` before any plan
  was approved. After the first `codex exec` the cache had no `node_modules`
  again (#1878). Measured on 2026-11-02 with codex-cli 0.160.1 and plugin
  5.17.0 from `--ref main`: the first `codex exec` rebuilds the version
  directory once from a fresh marketplace clone under
  `<CODEX_HOME>/.tmp/marketplaces/`, which has no `node_modules`. This happened
  even when the exec failed with 401. A repair made after that exec survived the
  next exec. The smoke therefore checks readiness again right after the
  bootstrap call, the first model call, and before the session step
  (`readiness-after`, and `repair-after` with `--repair`). Without model steps
  that check is recorded as skipped.
- **Codex CLI 0.160.1, clone path:** 11 of 11 dependencies, and bootstrap
  passed. The session failed: after three answered questions there was no
  plan offering `/go` (model `gpt-6-sol`).

Cursor and Pi were not re-run: Cursor needs a login, and Pi is not installed
on the test host. The last passing model session is the 2026-10-28 run on
5.14.0 described above and in [Codex setup](codex-setup.md).

Setup guides: [Codex](codex-setup.md) · [Cursor IDE](cursor-setup.md) ·
[Pi](pi-setup.md). Per-IDE notes on which instruction file each harness reads:
[instruction-file-resolution](../skills/_shared/instruction-file-resolution.md).

### Optional: so-hud (Claude Code)

On Claude Code, `/plugin install so-hud@kanevry` adds a status line and gates
that refuse secret-printing commands and ask before pushes to `main`, merges,
releases, publishes and deploys ([so-hud](../mods/so-hud/README.md)).

### DeepSeek Harness (local checkout)

Install Node.js 24+, pnpm, and the DeepSeek Harness CLI (`@deepseek-ai/dsh`).
From the Session Orchestrator checkout, run:

```sh
npm ci
dsh plugin --profile web add .
```

Start or restart `dsh web` from your target project. In the same Harness
conversation, run `/session feature <task>` for planning, review the plan,
then use `/go` to approve execution and `/close` to verify and close the session.
Each command queues the existing Session Orchestrator workflow for the active
agent. The workflow uses the active model and the tools and approvals in your
Harness profile. The checkout remains the source of the workflow files.

The adapter covers command dispatch. Session Orchestrator's host-specific
hooks and native session-ID integration are not installed in DeepSeek Harness. That includes the destructive-command guard and the file-scope guard.
If ownership cannot be proven, `/close` uses the existing ownership check and
confirmation flow.

Tested so far: Windows 11, `dsh 0.2.2-rc.5`, model `deepseek-flash`, the web
preset, and direct execution by the coordinator. Nested process launches needed
workarounds there. That was a local checkout before the release: the three
commands have not yet been run in the web preset from a published version. Other
platforms and models are not tested. This integration is a preview.

## Platform support

The full plugin supports local hooks in Claude Code. Cursor IDE uses slash
commands and Pi uses prompt templates. Session Orchestrator runs wave tasks
sequentially in Cursor IDE and Pi.

In Claude Code unterstützt die Vollversion lokale Hooks und parallele
Agenten. Bei Cursor und Pi führt Session Orchestrator die Aufgaben einer
Welle nacheinander aus.

| | Claude Code | Codex CLI | Cursor IDE | Pi |
|---|---|---|---|---|
| Commands | Native slash commands | Skills (`$session-orchestrator:<name>`) | Native slash commands | Prompt templates |
| Parallel agents | Yes | Yes | One after another | One after another |
| Destructive-command guard | Hook | Hook | Bridge for supported commands | Bridge for supported commands |
| File-scope guard | Hook (blocks in `strict`) | `apply_patch` hook (blocks in `strict`) | Bridge (blocks in `strict`) | Bridge (blocks in `strict`) |
| Quality gates | Full | Full | Full | Full |
| Lead Inbox pane (add-on) | Yes (mod) | Sessions are led; the pane runs in Claude Code | Not documented | Not documented |

DeepSeek Harness is not in this table. Its adapter only dispatches commands: no destructive-command guard and no file-scope guard run there, so `/go` and `/close` rely on the model and on the approvals in your Harness profile.

All four share skills, commands and scripts. Each reports different hook
events. In Codex, approve the hooks in `/hooks`.
The [patch adapter](codex-setup.md#which-pretooluse-guards-run-on-codex--the-reason-corrected)
checks supported `apply_patch` edits against the active wave's file list.
Outside that list, `strict` blocks the edit, `warn` reports it and `off` skips
the scope check. Other ways of writing files can bypass this check.
On Codex the agents use `gpt-6.3-astra`; change the `model` line in
`.codex-plugin/agents/*.toml` if you have no access to it. Event-coverage
limits: [Cursor](cursor-setup.md), [Pi](pi-setup.md).

### GitHub Copilot CLI guard probe (opt-in)

We tested [GitHub Copilot CLI 1.0.129](https://github.com/github/copilot-cli/releases/tag/v1.0.129)
on macOS with a local model. This probe covers the CLI's native `preToolUse` event.
VS Code, the cloud agent, and PowerShell remain unverified.

From a trusted full installation with Node.js 24+ and `/bin/sh`, print the configuration.

```sh
node scripts/lib/copilot-hook-bridge.mjs --print-settings
```

Check both absolute paths. Save the JSON in a new `session-orchestrator.json` in one [hook directory](https://docs.github.com/en/copilot/reference/hooks-reference).

- For your CLI profile, use `$COPILOT_HOME/hooks/` (default `~/.copilot/hooks/`).
- For one repository, use `.github/hooks/` at its root. **Review the repository configuration before trusting the folder.** Prompt mode skips repository hooks in an untrusted folder. A warning about skipped hooks means the guard is inactive.

Keep the paths local. Regenerate the file if the installation moves. Remove only your registration to disable the bridge.

Start Copilot at the repository root. The bridge rejects a different tool working directory.
`bash` uses the destructive-command guard. `create` and `edit` use the scope guard.
`apply_patch` sends the full patch through the shared multi-file guard. Scope checks require
an existing wave manifest, such as `.claude/wave-scope.json`.

Inspect the tool result and the file effect even if Copilot exits successfully.
**Copilot can run a tool after its hook times out.** The bridge stops its guard child after 15 seconds
to return a denial before Copilot's 30-second timeout. The host can still time out first if startup stalls.

### OpenCode V2 guard probe (opt-in)

With [OpenCode CLI 2.6.4](https://github.com/anomalyco/opencode/releases/tag/v2.6.4)
on macOS, start at the project root. Use Node 24+, `/bin/sh` and a trusted full plugin
or npm installation that ships the bridge. Create the local
[`.opencode/plugins/session-orchestrator.js`](https://opencode.ai/docs/plugins/)
file and replace the example URL with the bridge's absolute file URL on the server.

```js
export { default } from "file:///absolute/path/to/session-orchestrator/scripts/lib/opencode-hook-bridge.mjs";
```

Start a fresh session. The plugin checks `shell` commands and applies the current file
scope to `write`, `edit` and `patch`. It does not create the wave scope file. Check the
tool result and file changes. A blocked tool can still yield CLI exit 0. Remove this
registration and start a fresh session to disable it.

### Qwen Code guard probe (opt-in)

This experiment covers three tools on POSIX. From a trusted full plugin or npm package with
Node.js 24+ and `/bin/sh`, print the configuration and check both absolute paths.

```sh
node scripts/lib/qwen-hook-bridge.mjs --print-settings
```

Append the entry to `hooks.PreToolUse`, preserving existing hooks. Choose one location.

- For one project, use `.qwen/settings.json`. **Run `qwen` interactively in that folder first.**
  Review and approve the exact hook. Qwen Code 0.30.6 skips unapproved project hooks
  in non-interactive sessions, so commands can run unchecked.
- For all projects in one profile, use `~/.qwen/settings.json`. Only add trusted commands here.

Keep machine-specific paths local. Regenerate the entry if the install moves.
Remove just that entry to disable it.

Start at the project root. The Bash guard checks `run_shell_command` and refuses
a different shell `directory`. The scope guard checks `edit` and `write_file`
against an existing `.claude/wave-scope.json`. The bridge does not create a wave.
On macOS we verified that [Qwen Code 0.30.6](https://github.com/QwenLM/qwen-code/blob/v0.30.6/docs/users/features/hooks.md#block-the-action-when-a-hook-fails)
blocks a timed-out hook with the included `onFailure: "block"` setting.
On 0.27.3, a host timeout can still let a tool run.

### Cline CLI guard probe (opt-in)

On macOS with Node 24+ and `/bin/sh`, print the hook from a trusted Session
Orchestrator install. Review both absolute paths before using it.

```sh
node scripts/lib/cline-hook-bridge.mjs --print-hook
```

In one trusted project, save the output as `.cline/hooks/PreToolUse.sh`
and run `chmod +x .cline/hooks/PreToolUse.sh`. Preserve existing hooks.
Start Cline CLI at the project root. Keep the script local, regenerate it
if the installation moves and remove just that script to disable it.

The [bridge for Cline CLI 3.0.77](research/harness-integration-matrix-2026-12.md#cline-cli-pretooluse-probe)
checks every command in `run_commands`, the `editor` path against an existing
wave scope and native `apply_patch` input against the Codex patch guards.
A denial cancels the run. Exit 2 alone does not block a tool. Use the printed
wrapper and verify a local file effect. VS Code uses a different hook.

## Upgrade

```text
/plugin update session-orchestrator@kanevry     # Claude Code
```

Restart the harness afterwards. Then check that the plugin directory (the
`installPath` from `claude plugin list --json`) has a `node_modules/`: since
Claude Code 2.1.287 the harness refuses to install dependencies for a package
whose `package.json` sets `overrides` — releases up to and including 5.4.0 do —
and reports it only as `noteDetails: [{"type": "dependencies-refused"}]` in that
JSON (measured 2026-10-02). Later releases dropped the `overrides` block. If
`node_modules/` is missing, run `npm ci --omit=dev` in that directory (older
versions), or `node <installPath>/scripts/runtime-readiness.mjs --repair` once
your installed version ships it.

**From a trusted plugin clone on `main`**, run `npm --ignore-scripts run update:local`.
Use this form even on the first update. The running updater was loaded before
the pull and an older copy can inherit settings that enable install scripts.
For an npm installation, update the package with npm instead. Run
`npm run update:local -- --skip-pull` only from a clone or linked worktree
already at the intended revision with its dependencies installed.

The updater (`scripts/self-update.mjs`) fast-forwards the clone, installs
dependencies with `npm ci --ignore-scripts` when needed, packs it with `npm pack`
into `~/.cache/session-orchestrator/plugin-package/` (`$XDG_CACHE_HOME` if set),
updates the Claude Code marketplace and plugin from that packed copy, installs
missing runtime dependencies in the plugin directory, and re-runs the Codex
installer if the plugin is installed in Codex (it installs from the same packed
copy). To update from this clone, register the packed copy.
The Claude step refuses while any `directory` marketplace reads this clone.
Even when run from another worktree, `update:local` refuses if the installed
plugin's directory source outside the packed copy contains environment files
or cannot be read. It scans subdirectories too, skipping `.git` and
`node_modules`. If Claude Code's own marketplace list cannot be read, the step
says so and goes on without this check. The refusal prints the exact `claude plugin marketplace remove <name>` and
`claude plugin marketplace add ~/.cache/session-orchestrator/plugin-package`
commands. GitHub and npm sources update as before.
`--dry-run` shows the refusal too. Old cache folders are never deleted,
because the running session still uses them until the restart. On Cursor, run
`npm i --prefix ~/.so-cursor --ignore-scripts session-orchestrator@latest`,
then the setup command again in each project. For a Cursor clone and the Pi clone
fallback, upgrade with `git pull` and `npm install` in your clone followed by the
same install script you originally ran. Manage npm-installed Pi packages through Pi's package manager. For Codex,
follow the [refresh instructions](codex-setup.md#refresh-and-explicit-cache-invalidation)
for your marketplace source, then reload the skill picker or restart Codex.

### Is my installed version the latest Session Orchestrator release?

For npm installs, compare the version loaded by your client with the current
version on [npm](https://www.npmjs.com/package/session-orchestrator). To see
what changed, read the [changelog](https://github.com/Kanevry/session-orchestrator/blob/main/CHANGELOG.md)
for that version.

The documentation server can lag behind. Without a version, `get_release_notes`
returns the latest release covered by this server. Check `version` and
`corpus_built_at` in the [server status](https://mcp.session-orchestrator.com/healthz).

### How you learn that you are behind

Session-start tells you when the running copy is behind:
`scripts/lib/plugin-update-banner.mjs` compares the version of the code **that
is actually loaded** against the published npm version and warns in the
session-start banner (minor or major; patch-only updates stay silent). It fails
silent: offline, a non-2xx response, or a malformed answer produces *no
statement*, never a false "up to date".

### Across a major version

**[migration-v5.md](migration-v5.md)** covers the current release: the
agent-status reader API changes and close-time discovery is enabled by default.
If upgrading from before v4, also follow **[migration-v4.md](migration-v4.md)**
for the removed skills, commands and scripts and their replacements.
[migration-v3.md](migration-v3.md) documents the older v2 → v3 path and the
shape both guides follow (what changes · prerequisites · per-platform steps ·
what stays · known issues · rollback).

## Uninstall

Remove the plugin through your harness's own plugin manager: `/plugin` in Claude
Code (marketplace entry `session-orchestrator@kanevry`), `codex plugin remove`
on Codex CLI ([codex-setup.md](codex-setup.md)), or Pi's package manager for an
npm-installed Pi package. On Cursor and the Pi clone fallback, delete the files
the installer wrote into your project. On Cursor, delete `~/.so-cursor` last: the
links in every project point into it.

### What stays behind in your repo

None of it is removed by uninstalling, and all of it is plain text you can
delete by hand:

- `.orchestrator/`: `bootstrap.lock`, `metrics/` (your session and learning JSONL records), `policy/`, `steering/`, `runtime/`, `peers/`, `session.lock`
- `STATE.md` under your harness's state directory (`.claude/STATE.md` on Claude Code; see [Platform support](#platform-support)) <!-- path-check: example -->
- The `## Session Config` block you added to your instruction file
- `.claude/rules/*.md` if you vendored the rule library via `/bootstrap --sync-rules`

Deleting `.orchestrator/metrics/` deletes your session history. Telemetry
requires explicit consent ([telemetry.md](telemetry.md)). The session-start
update check (`scripts/lib/plugin-update-banner.mjs`) makes an anonymous `GET`
to the npm registry to compare your installed version against the latest
release. Successful results are cached for 24 hours per repo; failed checks can
retry at the next session start. Set `SO_DISABLE_UPDATE_CHECK=1` (or
`DO_NOT_TRACK=1`) to turn it off.

### What stays behind on your machine

- `~/.config/session-orchestrator/` (or `$XDG_CONFIG_HOME/session-orchestrator`, or `SO_CONFIG_HOME`): the per-machine list of running sessions (`sessions/`), saved telemetry consent (`telemetry.json`) and `owner.yaml` if you created one. Delete the folder by hand.

## Add-on: lead-session-orchestrator

Running three or four sessions side by side? Then a job shows up that no single
session can do: deciding which one goes next, and answering the questions they
all ask you at the same time. That is what
[lead-session-orchestrator](https://www.npmjs.com/package/lead-session-orchestrator)
is for. One lead session sits above your sessions, prepares the decisions and
puts them into one queue for you. Session-orchestrator makes one session good
(plan, waves, gates, handover); lead-session-orchestrator keeps several of them
in line.

What you get on top:

- **One inbox instead of a row of terminals.** Open questions from every session land in one queue; in Claude Code the Inbox mod shows it in a side pane.
- **Written rules for what needs no asking.** A signed authority file per repository lists what is free, what needs your yes and what never happens. Anything not on the list asks you.
- **Checks before a run and before a merge.** Busy repository, low disk or memory, a pipeline that is not green on this exact commit: the lead refuses. It also refuses when it cannot measure.
- **A trail you can check.** Decisions and merges go into an append-only, hash-chained log.

### Start with the Inbox

Use Node.js 24 or newer and Claude Code 2.1.296 or newer. The Inbox runs as a
Claude Code mod (early access, without a sandbox). It works without GitLab,
a signing key or a running lead.

```sh
npm i -g lead-session-orchestrator
lso setup
lso doctor
```

Setup registers the package marketplace and enables the Inbox for your user.
To preview the changes, run `lso setup --dry-run` before `lso setup`. Once the
required Inbox checks pass, open a new Claude Code tab and type `/inbox`.

### Coordinate several sessions

Optionally run `lso setup --lead-home ~/lead`. In `~/lead/CLAUDE.md`, fill in
“Your fleet” with your projects and load limits. Start the lead tab from
your terminal.

```sh
cd ~/lead && claude --plugin-dir "$(npm root -g)/lead-session-orchestrator/mods/lead"
```

Type `/lead` in that tab. New Session Orchestrator sessions check in while
the lead is active. Sessions already open keep working independently.

For GitLab coordination on one Mac, see the [configuration guide](https://unpkg.com/lead-session-orchestrator@0.6.0/docs/configuration.md)
for Git, authenticated `glab` and signed authority files. Installing the Inbox
grants no approval to push or merge. See the [walkthrough](https://session-orchestrator.com/lead#start)
and the [published package](https://www.npmjs.com/package/lead-session-orchestrator).
