---
description: Use /sunset-review to find unused or stale skills, agents and commands. Compare dispatch starts with static references and report candidates for investigation, demotion or retirement in Markdown and JSON. Review quarterly. Never delete anything automatically.
argument-hint: "[--kind skill|agent|command] [--window-days N]"
---

# /sunset-review

Use the Session Orchestrator skill definition at `skills/sunset-review/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
