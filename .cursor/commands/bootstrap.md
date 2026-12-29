---
description: "Use to set up a repository for session-orchestrator: Session Config, instruction file, bootstrap.lock. Tiers fast (demo), standard (MVP), deep (production). Triggers: /bootstrap, or a missing setup reported by the bootstrap gate."
argument-hint: "[--fast|--standard|--deep] [--no-interview] [--upgrade <tier>]"
disable-model-invocation: true
---

# /bootstrap

Use the Session Orchestrator skill definition at `skills/bootstrap/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
