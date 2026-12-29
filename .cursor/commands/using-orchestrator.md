---
description: "Signpost for \"what do I do next?\": inspects repo state and recommends one command. Also handles opt-in implicit slash-command intent dispatch when auto-skill-dispatch: true in Session Config (no-op when false)."
---

# /using-orchestrator

Use the Session Orchestrator skill definition at `skills/using-orchestrator/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
