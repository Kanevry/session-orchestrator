---
description: "Use when you have an approved PRD or design spec and need a plan any agent can follow. Writes docs/plans/YYYY-MM-DD-<feature>.md with files, complete code and exact check commands per task. Rejects placeholders."
---

# /write-executable-plan

Use the Session Orchestrator skill definition at `skills/write-executable-plan/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
