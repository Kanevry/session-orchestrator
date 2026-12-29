---
description: Use when planning a new project or a feature, or looking back at a finished phase. Three modes, new, feature and retro. Research, structured questions, then a PRD or retro document and prioritized issues. Triggered by /plan.
argument-hint: "[new|feature|retro]"
disable-model-invocation: true
---

# /plan

Use the Session Orchestrator skill definition at `skills/plan/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
