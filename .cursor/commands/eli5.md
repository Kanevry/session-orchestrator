---
description: "Use to say the last answer or a named topic again in plain words, without dropping a fact. Triggers: /eli5 [topic], or the user says an answer was too technical, too long, or unclear about what to do now."
argument-hint: "[topic]"
---

# /eli5

Use the Session Orchestrator skill definition at `skills/eli5/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
