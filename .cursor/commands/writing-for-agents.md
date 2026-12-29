---
description: Use when creating, editing, or pruning skills, agents, AGENTS.md, or CLAUDE.md. Keeps agent instructions short, checkable, and free of duplicates, stale caches, and no-ops.
argument-hint: "[file-path]"
---

# /writing-for-agents

Use the Session Orchestrator skill definition at `skills/writing-for-agents/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
