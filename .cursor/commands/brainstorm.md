---
description: "Use when you have a feature idea but scope or UX is still ambiguous. A design dialogue in 3 to 5 rounds, then a spec file; no code until you approve the design. Skip to /plan feature when the scope is clear."
argument-hint: "[topic-or-feature-slug]"
disable-model-invocation: true
---

# /brainstorm

Use the Session Orchestrator skill definition at `skills/brainstorm/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
