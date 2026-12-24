# Bootstrap Gate

> Single source of truth for the bootstrap gate check.
> Referenced by: plan, session-start, wave-executor, session-end, discovery, evolve.

## Purpose

Every session-orchestrator skill runs this gate check silently at the start of Phase 0. When the gate is open, execution continues with zero overhead. When the gate is closed, the bootstrap skill is invoked before any other work begins.

<HARD-GATE>
If GATE_CLOSED, you MUST invoke `skills/bootstrap/SKILL.md`. Do NOT:
- Fall back to "pragmatic paths"
- Create files, directories, or code without running bootstrap first
- Interpret the user's request as permission to skip structure setup
- Rationalize that "the user clearly wants X, so structure can come later"
- Proceed to Phase 1 of any skill while the gate is closed

There is no bypass. There is no exception for urgent requests, demo repos, or spike work.
The ONLY valid next action when GATE_CLOSED is invoking the bootstrap skill and waiting for it to complete.
In session-start that action is stage 0 (below), which is a bootstrap, not a bypass.
</HARD-GATE>

## Stage 0 (session-start only, #2230)

`/session` in an unconfigured repo does not interview. It runs
`node "${CLAUDE_PLUGIN_ROOT}/scripts/setup-precheck.mjs" --apply --repo-root "$PWD"`: Session Config
from the measurement (`*-command: skip` with the reason where there is no check), dispatcher `off`,
ignore lines, rules, a `fast` lock, and a commit of what it wrote. A file that already existed is
appended to; the lines are committed too when that file was committed and unchanged before, else they
stay uncommitted and the output names the file: commit it, never stash it (the Session Config is in it). Exit 1 (`refused`, with the reason) stops the start; do not
bootstrap around it. Where `${CLAUDE_PLUGIN_ROOT}` appears unreplaced (a file read with the Read tool,
Codex, Cursor, Pi), write the plugin root literally: the folder two levels above this file's folder.

## Gate Check Algorithm

Execute these three checks in order. Any single failure = GATE_CLOSED.

```
1. Read $REPO_ROOT/AGENTS.md (canonical on every platform). A non-empty AGENTS.md alone opens this check.
   - If both AGENTS.md and a legacy CLAUDE.md exist, the config file is the one the resolver picks
     (CLAUDE.md on Claude Code / Cursor, AGENTS.md on Codex CLI / Pi; never both, see
     skills/_shared/instruction-file-resolution.md).
   - If only a non-empty legacy CLAUDE.md exists, it is the config file (gate stays open; migration hint
     `git mv CLAUDE.md AGENTS.md`).
   - If neither file exists → GATE_CLOSED (reason: no-claude-md)
   - If the resolved file is zero-length (empty) → GATE_CLOSED (reason: no-claude-md)

2. Grep the config file for the exact string "## Session Config".
   - If the section heading is absent → GATE_CLOSED (reason: no-session-config)

3. Read $REPO_ROOT/.orchestrator/bootstrap.lock.
   - If the file does not exist → GATE_CLOSED (reason: no-bootstrap-lock)
   - If the file has no line starting with "version:" or none starting with "tier:" → GATE_CLOSED (reason: invalid-lock)
   - The gate does not parse the file as YAML; it only looks for those two line starts.

All three pass → GATE_OPEN. Return silently. No output, no logging.
```

### Implementation (Bash reference)

```bash
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"

# Detect config file. AGENTS.md is canonical on every platform; CLAUDE.md is a legacy fallback.
# Both present: Claude Code / Cursor read CLAUDE.md (Claude Code loads only CLAUDE.md then),
# Codex CLI / Pi read AGENTS.md. Never both.
if [[ -s "$REPO_ROOT/AGENTS.md" && -s "$REPO_ROOT/CLAUDE.md" ]]; then
  if [[ "${SO_PLATFORM:-}" == "codex" || "${SO_PLATFORM:-}" == "pi" ]]; then
    CONFIG_FILE="$REPO_ROOT/AGENTS.md"
  else
    CONFIG_FILE="$REPO_ROOT/CLAUDE.md"
  fi
elif [[ -s "$REPO_ROOT/CLAUDE.md" && ! -s "$REPO_ROOT/AGENTS.md" ]]; then
  CONFIG_FILE="$REPO_ROOT/CLAUDE.md"   # legacy repo: hint `git mv CLAUDE.md AGENTS.md`
else
  CONFIG_FILE="$REPO_ROOT/AGENTS.md"
fi

# Check 1: config file exists and non-empty (a non-empty AGENTS.md alone passes)
if [[ ! -s "$CONFIG_FILE" ]]; then
  GATE_STATUS="CLOSED"; GATE_REASON="no-claude-md"
# Check 2: Session Config section present
elif ! grep -q "^## Session Config" "$CONFIG_FILE"; then
  GATE_STATUS="CLOSED"; GATE_REASON="no-session-config"
# Check 3: bootstrap.lock exists and has required keys
elif [[ ! -f "$REPO_ROOT/.orchestrator/bootstrap.lock" ]]; then
  GATE_STATUS="CLOSED"; GATE_REASON="no-bootstrap-lock"
elif ! grep -q "^version:" "$REPO_ROOT/.orchestrator/bootstrap.lock" \
  || ! grep -q "^tier:" "$REPO_ROOT/.orchestrator/bootstrap.lock"; then
  GATE_STATUS="CLOSED"; GATE_REASON="invalid-lock"
else
  GATE_STATUS="OPEN"
fi
```

## Gate Result Handling

**GATE_OPEN:** Continue immediately with the skill's original Phase 0 / Phase 1. No message to the user.

**GATE_CLOSED:** (session-start runs stage 0 above instead) Read `skills/bootstrap/SKILL.md` and execute the bootstrap flow completely. Do not proceed to the original skill until bootstrap reports completion and `.orchestrator/bootstrap.lock` exists with valid `version` and `tier` keys. Then re-run the gate check once to confirm, and continue.

## `.orchestrator/bootstrap.lock` Schema

The lock file is committed to git. It is a permanent, per-repo marker — not session-ephemeral.

```yaml
# .orchestrator/bootstrap.lock
version: 1
tier: fast | standard | deep
archetype: static-html | node-minimal | nextjs-minimal | python-uv | <baseline-archetype> | null
timestamp: 2026-04-16T09:30:00Z   # ISO 8601 UTC, set at bootstrap time
source: projects-baseline | plugin-template | claude-init
```

| Field | Required | Description |
|-------|----------|-------------|
| `version` | yes | Lock file schema version. Currently always `1`. |
| `tier` | yes | Bootstrap intensity used: `fast`, `standard`, or `deep`. |
| `archetype` | yes | Template archetype applied. `null` for Fast tier (no stack). |
| `timestamp` | yes | ISO 8601 UTC timestamp of when bootstrap ran. |
| `source` | yes | How the instruction file (`AGENTS.md`) was generated: `projects-baseline` (private path), `plugin-template` (public path, Codex/Cursor/Pi), or `claude-init` (public path, Claude Code; the generated `CLAUDE.md` is renamed to `AGENTS.md`). |

**Why a dedicated lock file, not STATE.md:** STATE.md is session-ephemeral and reset between sessions. The bootstrap marker is a one-time, permanent repository property. `bootstrap.lock` is committed to git and persists across all sessions and users.

## Idempotency

A repo that has already been bootstrapped passes the gate on every subsequent invocation with zero overhead. The gate check reads three files and performs two grep operations — negligible cost.

`/bootstrap --retroactive` exists for repos that predate the gate (have `AGENTS.md`, or a legacy `CLAUDE.md`, + Session Config but no `bootstrap.lock`). It writes the lock without re-scaffolding. Documented in `skills/bootstrap/SKILL.md`.

## Auto-Skill Dispatch (opt-in, default: off)

When the gate is OPEN and Session Config has `auto-skill-dispatch: true`, the calling skill SHOULD invoke `skills/using-orchestrator/SKILL.md` once before its Phase 1 to detect implicit slash-command intent in the user's first message. The meta-skill is a no-op when the flag is `false` (default), so call sites without the flag see zero behavior change.

Cross-reference: `skills/using-orchestrator/SKILL.md`.
