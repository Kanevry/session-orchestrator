---
description: Generate a bash script that guides a person through manual setup steps (domain, account, keys, .env.local, CI secrets). Use when only the human can act and the agent must never see secret values.
argument-hint: "[setup-goal]"
---

# /wizard

Use the Session Orchestrator skill definition at `skills/wizard/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
