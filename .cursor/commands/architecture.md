---
description: Use when asked to improve architecture, refactor shallow modules, find deepening opportunities, consolidate coupled code, or make a codebase more testable and AI-navigable. Also updates GLOSSARY.md and ADRs.
---

# /architecture

Use the Session Orchestrator skill definition at `skills/architecture/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
