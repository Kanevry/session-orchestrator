# Cursor IDE Setup Guide

Guide for using Session Orchestrator with Cursor IDE.

## Prerequisites

- [Cursor IDE](https://cursor.com) installed (version 1.7+ recommended for hooks support)
- Node.js 24+
- A project repository with git initialized

## Installation

Install the package once in its own folder:

```bash
mkdir ~/.so-cursor && npm i --prefix ~/.so-cursor --ignore-scripts session-orchestrator
```

Then run the setup once per project:

```bash
node ~/.so-cursor/node_modules/session-orchestrator/scripts/cursor-install.mjs /path/to/your/project
```

Keep `~/.so-cursor` in place, because the links in your projects point into it.
To update, run
`npm i --prefix ~/.so-cursor --ignore-scripts session-orchestrator@latest`,
then the setup command again in each project, and reload Cursor.

### As a Cursor plugin

The plugin includes slash commands, rules, skills, hooks and the MCP server. It is not listed in the Cursor Marketplace. To load it locally, run this from your project with the path to the package folder containing `.cursor-plugin/`.

```bash
cursor-agent --plugin-dir <folder>
```

This is for macOS, Linux and WSL. On Windows, the Cursor desktop app runs hook commands through PowerShell, which should not be able to read these commands, and Cursor would then block every command. That follows from the Cursor documentation and has not been tried. Work in WSL there. The per-project setup needs `sh` from Git for Windows on the PATH, and it has not been tried on native Windows either.

Use the plugin or the per-project setup, not both. If both are present, session start and similar events are recorded once, but the checks before a command run twice, so one new issue can count twice against the issue budget. We have not verified the plugin in Cursor itself.

### From a clone

If you already work from a clone, or want to change the plugin, use that instead:

```bash
git clone https://github.com/Kanevry/session-orchestrator.git ~/Projects/session-orchestrator
cd ~/Projects/session-orchestrator && npm install
node ~/Projects/session-orchestrator/scripts/cursor-install.mjs /path/to/your/project
```

To update, run `git pull && npm install` in the clone, then the last command again.

### What the installer writes

The installer links four Cursor-native surfaces into the target project:

| Surface | Path | What Cursor does with it |
|---|---|---|
| Rules | `.cursor/rules/*.mdc` | Always-on + intelligent-apply guidance |
| Commands | `.cursor/commands/*.md` | Slash commands (`/session`, `/go`, `/close`, …) |
| Skills | `.cursor/skills/<name>/SKILL.md` | Skill discovery; wrappers point at canonical `skills/` |
| Hooks | `.cursor/hooks.json` | Native hooks via `scripts/lib/cursor-hook-bridge.mjs` |

Working **in this repo** does not need the installer — those paths are committed. Reload Cursor (or start a new agent chat) after a pull so `/session` appears.

## Configuration

**Where Cursor picks up project instructions (documented, checked 2026-10-21).** Cursor reads a `CLAUDE.md` in the project root the same way it reads `AGENTS.md` and applies it to every conversation ([Cursor rules help](https://cursor.com/help/customization/rules), section "How does CLAUDE.md work in Cursor?"). Project rules in `.cursor/rules/` stay available for conditional rules. An earlier version of this page (2026-09-06) called native `CLAUDE.md` pickup unverified because the Cursor documentation of that time named only `.cursor/rules` and `AGENTS.md`.

Put the `## Session Config` block in `AGENTS.md`. If the project already has a `CLAUDE.md`, put it there: Cursor reads that file first. `scripts/cursor-install.mjs` and the orchestrator's own config parser (`scripts/parse-config.mjs`) read the block from the project-instruction file regardless of which client loaded it ([`skills/_shared/instruction-file-resolution.md`](../skills/_shared/instruction-file-resolution.md) defines the precedence).

Add a `## Session Config` section:

```markdown
## Session Config

test-command: npm test
typecheck-command: npm run typecheck
lint-command: npm run lint
agents-per-wave: 6
waves: 5
persistence: true
enforcement: warn
vcs: github
```

`agents-per-wave` is ignored on Cursor — tasks execute sequentially (no parallel Agent dispatch).

## Usage

- `/session [housekeeping|feature|deep]` — Start a session
- `/go` — Execute the agreed plan
- `/close` — End session with verification
- `/plan [new|feature|retro]` — Plan a project/feature
- `/discovery [scope]` — Run quality probes
- `/evolve [analyze|review|list]` — Manage learnings

Cursor has no Skill tool. Commands tell the agent to **Read** `skills/<name>/SKILL.md` and follow it.

## Key Differences from Claude Code

| Aspect | Claude Code | Cursor IDE |
|--------|------------|------------|
| Interactive choices | AskUserQuestion tool | Numbered Markdown lists |
| Agent dispatch | Agent() tool (parallel) | Sequential execution (no subagents) |
| State directory | .claude/ | .cursor/ |
| Config file | `AGENTS.md`; `CLAUDE.md` still supported | `AGENTS.md`; an existing `CLAUDE.md` is read first (Cursor rules help, checked 2026-10-21; see § Configuration) |
| Task tracking | TaskCreate/TaskUpdate | Text-based checklists |
| Pre-edit enforcement | PreToolUse hook (blocks) | `preToolUse` via cursor-hook-bridge (blocks) |
| Command enforcement | PreToolUse hook (blocks) | `beforeShellExecution` via cursor-hook-bridge (blocks) |
| Post-edit | PostToolUse | `afterFileEdit` is post-hoc (cannot unwrite) |
| Model | Claude via API | Model selected in Cursor settings |
| Plan mode | EnterPlanMode tool | Instruction-based |

### Startup context

The [Cursor startup hook](https://cursor.com/docs/agent/hooks) can receive `additional_context`. The bridge forwards only the model-facing text from a successful start hook. The operator banner and block reasons stay out of the model's startup context. The bridge tests cover its output. Delivery still depends on the client invoking the hook.

## Limitations

1. **No parallel agents** — All wave tasks execute sequentially. Sessions take longer than in Claude Code.
2. **afterFileEdit cannot prevent an edit** — it fires after the write. Scope blocking belongs on `preToolUse`.
3. **Model preference advisory** — The `model-preference-cursor` frontmatter in skills is advisory only. Select your model in Cursor settings.
4. **No Agent/Skill tools** — `pre-task-scope-disjoint` and `skill-invocation-telemetry` are not wired; commands Read skill files directly.
5. **Warnings on an allowed gating event** — when a gating hook warns but does not block (for example a guard demoted by the `relaxed` profile), the bridge (`scripts/lib/cursor-hook-bridge.mjs`) answers `permission: allow` together with the warning as `user_message`. Whether Cursor displays `user_message` on an allow is unmeasured; the repo documents no allow-specific Cursor response schema.

## Shared Knowledge

All platforms share knowledge via `.orchestrator/metrics/`:
- `sessions.jsonl` — Session history (all platforms write here with a `platform` field)
- `learnings.jsonl` — Cross-session intelligence

Switch freely between Claude Code, Codex, and Cursor on the same project — all benefit from accumulated learnings.

## Troubleshooting

- **`/session` missing**: Confirm `.cursor/commands/session.md` exists. Reload Cursor. If this is another project, run the setup command from [Installation](#installation) again
- **Rules not loading**: Ensure `.cursor/rules/` exists with `.mdc` files; `000-session-orchestrator.mdc` has `alwaysApply: true`
- **Hooks not firing**: Check `.cursor-plugin/hooks.json` in the plugin folder or `.cursor/hooks.json` for a per-project install. Open Cursor Settings → Hooks. Restart Cursor if it was open during install.
- **No import-probe warning after an edit**: Cursor wires the probe through `postToolUse` and `afterFileEdit`; it still needs an eligible file and ESLint with the project's `no-undef` rule enabled for C1. The bridge returns the warning as `additional_context`; whether Cursor displays that field on a non-blocking event is not measured (`scripts/lib/cursor-hook-bridge.mjs`). See [import-probe coverage and ESLint troubleshooting](USER-GUIDE.md#import-probe-warnings-and-missing-eslint).
- **`'node' not found` in hook PATH**: See README troubleshooting. `hooks/run-node.sh` resolves Homebrew/nvm Node.
- **State files not created**: Check `.cursor/` is writable
- **Installer exits 1 naming `.cursor/rules/000-session-orchestrator.mdc` or a linked directory**: The installer stops before writing if `.cursor`, `.cursor/rules`, `.cursor/commands` or `.cursor/skills` is a symlink (`expected a local directory at ... (no symlinks)`), or if `.cursor/rules/000-session-orchestrator.mdc` is a copy, dangles or points to another checkout (for example, an old link to a moved checkout). Remove the named file or symlink and run the setup command from [Installation](#installation) again.
