---
description: "Use when extracting lessons from sessions, turning approved lessons into rules or pointing to `/plan retro` for a retrospective."
argument-hint: "[analyze|rules|retro] [args...]"
---

# /learn

Use the Session Orchestrator skill definition at `skills/learn/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
