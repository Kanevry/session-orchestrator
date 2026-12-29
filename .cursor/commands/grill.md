---
description: "Use when a plan, design or PRD needs a stress test before any build. Questions one decision at a time, checked against the code, and challenges weak assumptions. Triggers \"grill me\", \"stress-test this plan\", \"poke holes in my design\"."
argument-hint: "[file-path-or-topic]"
---

# /grill

Use the Session Orchestrator skill definition at `skills/grill/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
