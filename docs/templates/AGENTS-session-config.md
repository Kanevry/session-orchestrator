# Session Orchestrator — AGENTS.md Template

Add this section to your project's `AGENTS.md` file for Codex session orchestration.
The format is identical to the `## Session Config` section in `CLAUDE.md` for Claude Code.

---

## Session Config

agents-per-wave: 6
waves: 5
recent-commits: 20
persistence: true
enforcement: warn
isolation: auto
max-turns: auto
learning-expiry-days: 30

### VCS
vcs: github
mirror: none

### Quality
test-command: npm test
typecheck-command: npm run typecheck
lint-command: npm run lint

### Discovery
discovery-on-close: false
discovery-probes: [all]
discovery-severity-threshold: low
discovery-confidence-threshold: 60

---

## Available Commands

Start with these seven entry points when the Session Orchestrator plugin is installed.

- `/session-orchestrator:session [housekeeping|feature|deep]` — Start a development session with project analysis
- `/go` — Execute the agreed session plan in waves with parallel agents
- `/close` — End session with verification, quality gates, and commits
- `/session-orchestrator:plan [new|feature|retro]` — Plan a project, feature, or retrospective
- `/audit [code|repo|harness|tests|public]` — Choose a quality check
- `/test [e2e|ux]` — Run end-to-end tests or review a web app's UX
- `/learn [analyze|rules|retro]` — Find lessons, propose rules or point to `/session-orchestrator:plan retro`

All existing commands still work, including these two.

- `/discovery [scope]` — Run quality probes to detect issues (also via `/audit code`)
- `/evolve [analyze|review|list]` — Extract and manage cross-session learnings (also via `/learn` for analysis)

## Platform Notes

- Session state is stored in `.codex/` (transient) and `.orchestrator/metrics/` (shared knowledge)
- Agent roles: explorer (read-only), wave-worker (implementation), session-reviewer (quality gate)
- Hooks require `features.hooks = true` in `.codex/config.toml`
