# Pi Setup Guide

Guide for using Session Orchestrator with [Pi](https://pi.dev/docs/latest).

## Prerequisites

- Pi installed: `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`
- Node.js 24 or later for this repository's hook/runtime scripts
- A project repository with git initialized

## Installation

### Option 1: npm package (primary)

```bash
pi install npm:session-orchestrator
```

This is the primary install path — the package is published to npm (since v3.16.0, 2026-07-19) and carries the `pi-package` keyword for the [Pi packages gallery](https://pi.dev/packages) index; no local checkout required. The dev-fallback options below remain available for working against a local checkout.

The short git form for Pi packages is `pi install git:github.com/user/repo@ref`. Two separate questions were previously collapsed into one "unverified" verdict; they are split here because only one of them is still open (measured 2026-09-06, W1 d10):

- **Is the syntax real?** Yes — the `git:` short form, including the `@ref` suffix, is documented upstream. The 2026-08-28 line that called the *syntax* unverified was stale and is corrected here.
- **Does it work against THIS repo?** Still unverified. The `pi` CLI is not installed on the verifying host (`which pi` → not found; rechecked 2026-10-26 on macOS/Apple M4 during the plugin 5.13.0 install check), so no install attempt has been made against `github.com/Kanevry/session-orchestrator`. The npm form above remains the only *measured* install path.

Do not elevate the `git:` form to README as a recommended install line until it has been run against this repo and the result dated. Citing it as valid Pi syntax is fine; citing it as a verified install path for this package is not.

### Option 2: Project-local registration (dev fallback)

```bash
git clone https://github.com/Kanevry/session-orchestrator.git ~/Projects/session-orchestrator
cd ~/Projects/session-orchestrator
npm install
node scripts/pi-install.mjs /path/to/your/project --settings-only
```

This writes `/path/to/your/project/.pi/settings.json` with a `packages` entry pointing at the local checkout. Restart or reload Pi after registration.

If you want Pi's native package installer to do the registration as well:

```bash
cd /path/to/your/project
pi install ~/Projects/session-orchestrator -l
```

### Option 3: Global registration (dev fallback)

```bash
cd ~/Projects/session-orchestrator
node scripts/pi-install.mjs --global --settings-only
```

Global mode writes `~/.pi/agent/settings.json`; set `PI_AGENT_HOME` to write `settings.json` under that directory instead (`scripts/pi-install.mjs`).

## Configuration

Pi reads `AGENTS.md` and `CLAUDE.md` natively. For Session Orchestrator on Pi, prefer `AGENTS.md` when creating a new project file; existing `CLAUDE.md` files continue to work via the shared alias rule.

Add a `## Session Config` section:

```markdown
## Session Config

agents-per-wave: 6
waves: 5
persistence: true
enforcement: warn
test-command: npm test
typecheck-command: npm run typecheck
lint-command: npm run lint
```

### Smaller skill catalog for a dedicated session

If you use `/session`, `/go` and `/close` in a dedicated Pi profile, you can
[filter one package](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md#select-package-resources).
In the settings where you registered Session Orchestrator, replace only its
string entry in `packages` with the object below. Keep the original source and
version pin. For an existing object, change only `skills`.

```json
{
  "packages": [{
    "source": "npm:session-orchestrator",
    "skills": [
      "skills/session-start/SKILL.md",
      "skills/session-plan/SKILL.md",
      "skills/go/SKILL.md",
      "skills/wave-executor/SKILL.md",
      "skills/close/SKILL.md",
      "skills/session-end/SKILL.md"
    ]
  }]
}
```

Start a fresh session. Pi 1.10.0 with Session Orchestrator 5.24.0 alone
advertised 4 skill descriptions instead of 49. Pi kept all six workflow
skills available, two for explicit invocation only. The prompt templates and
hook extension stayed registered. Read each required file in full and run the same
quality checks. Other skills from this package lose automatic discovery and
their `/skill:name` commands. Restore the original entry to bring them back.

## What Loads

The package manifest in `package.json` exposes:

- `pi.extensions`: `./pi/extensions/session-orchestrator.ts`
- `pi.skills`: `./skills`
- `pi.prompts`: `./pi/prompts/*.md` generated from `commands/*.md` plus every skill whose `user-invocable` is `true` or absent (Claude Code's picker reading; `check-skills` requires the key to be stated)

The [Pi extension](../pi/extensions/session-orchestrator.ts) adds the absolute package root to Pi’s system prompt. It tells the model where to find commands and skills and to stop and report any guard denial. When unset, `CLAUDE_PLUGIN_ROOT` and `PI_PLUGIN_ROOT` point to this package and `SO_PLATFORM=pi` selects Pi. A different agent launched from Pi’s shell inherits these values and should set its own `SO_PLATFORM`.

The [bridge](../scripts/lib/pi-hook-bridge.mjs) translates the events in the [Pi hook manifest](../hooks/hooks-pi.json).

- **Session ID.** Each Pi runtime gets a fresh Session Orchestrator UUID at start. The matching shutdown consumes that UUID once. A scope or command manifest bound to another run is foreign. A manifest without a binding still applies.
- **Pi thread.** Pi 1.10.0 exposes a transcript UUID through `ctx.sessionManager.getSessionId()`. Compare `pi_thread_sha256` on local `orchestrator.session.started` events to find runs that opened the same thread, including restarts reported as `startup`. Two processes can open the same thread. The digest confers no lock ownership and does not merge close records. Missing or invalid UUIDs leave the field absent. The webhook omits the digest.
- **Transcript path.** The bridge omits `transcript_path`. Hooks that need a transcript cannot use it on Pi.

## Hook Coverage

The extension observes `agent_start` in memory. An opening that ends before any agent, tool or turn activity receives `skipped-no-run` when its own start is recorded and no work evidence conflicts. The next startup and historical backfill both honor this verdict. A missing shutdown, for example after a crash, cannot attest inactivity. The usual recovery rules still apply.

| Pi event | Session Orchestrator event | What happens |
|---|---|---|
| `session_start` | `SessionStart` | Records the session and can show a startup notice |
| `session_shutdown` | `SessionEnd` | Runs the end hook |
| `tool_call` | `PreToolUse` | Checks `bash`, `edit` and `write`. A block carries the reason |
| `tool_result` | `PostToolUse` | Checks imports after edits and writes. Bash output checks read text blocks from Pi when no earlier result field is present |
| `agent_end` | `Stop` | Records a turn stop. [Pi may still retry or process queued work](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md) |

On all five events the extension forwards short notices from non-blocking hooks to you. With a UI, Pi uses `ctx.ui.notify`. Lines starting with ⚠, ⛔ or 🚨 make the notice a warning. Other notices use the info level. Without a UI or a notification function, check stderr for the `[session-orchestrator]` prefix. The bridge sends a block reason once, even if a notice fails.

Only the top-level `systemMessage` reaches that channel. The extension leaves `hookSpecificOutput.additionalContext` out of the model’s input. For example, an [import probe](../hooks/post-edit-import-probe.mjs) failure can show you the affected file while the model gets none of the detailed diagnostic. Run the project’s lint and tests before continuing.

On 2026-12-18, five isolated Pi 1.10.0 runs used a local test provider and fixture hooks. RPC `--continue` reopened the same transcript. RPC reported both notifications. Print and JSON modes wrote the notices to stderr. The Bash result reached the test hook. Interactive UI delivery and a live model still need verification. The [Pi proof run protocol](edih-proof-runs.md) describes the separate live acceptance checks. This version has no mappings for `PostToolUseFailure`, `PostToolBatch`, `SubagentStart`, `SubagentStop` or `CwdChanged`.

## Usage

After reload, use the same commands:

- `/session [housekeeping|feature|deep]`
- `/go`
- `/close`
- `/plan [new|feature|retro]`
- `/discovery [scope]`
- `/evolve [analyze|review|list]`

## Differences From Claude Code And Codex

| Aspect | Claude Code | Codex | Pi |
|---|---|---|---|
| Package format | Claude plugin manifest | Codex plugin manifest | `package.json.pi` package |
| Config file | `AGENTS.md`; `CLAUDE.md` still supported | `AGENTS.md` | `AGENTS.md` preferred; `CLAUDE.md` supported |
| State directory | `.claude/` | `.codex/` | `.pi/` |
| Tool guard event | `PreToolUse` | `PreToolUse` | `tool_call` bridge |
| Agent dispatch | Native Agent tool | Codex subagents / typed roles | Sequential v1 |
| Hook hints and banners | See [Claude Code hooks](https://code.claude.com/docs/en/hooks) | See [Codex hooks](https://learn.chatgpt.com/docs/hooks) | Short notices via UI or stderr. No model-facing hook context |
| Session ID | Native | Native | [One UUID per Pi runtime, separate from the transcript UUID](#what-loads) |

## Troubleshooting

- **Prompts or skills not visible**: verify the project is trusted in Pi, then restart or reload.
- **Package not loaded**: confirm `.pi/settings.json` or `~/.pi/agent/settings.json` contains the local checkout path under `packages`.
- **Hooks not firing**: confirm `package.json` still has the `pi.extensions` entry and `hooks/hooks-pi.json` exists.
- **No import-probe warning after an edit** — Check Pi’s notifications or stderr. The [probe](../hooks/post-edit-import-probe.mjs) only checks eligible files. Its ESLint check needs a working installation and the project’s `no-undef` rule. Silence alone cannot confirm a clean edit. See [Hook Coverage](#hook-coverage).
- **Config ignored**: ensure the file has a `## Session Config` header in `AGENTS.md` or `CLAUDE.md`.
- **Runtime error from hooks**: run `npm install` in the Session Orchestrator checkout so hook dependencies are present.
