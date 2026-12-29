---
description: "Use for /backlog [repo], \"refine the backlog\", \"is the backlog ready for agents\", or \"Backlog aufräumen\". Measures with scripts/backlog-refine.mjs and applies approved changes via gitlab-ops. Not for defects or dashboards."
argument-hint: "[path | group/name] [--host <host>]"
---

# /backlog

Use the Session Orchestrator skill definition at `skills/backlog/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
