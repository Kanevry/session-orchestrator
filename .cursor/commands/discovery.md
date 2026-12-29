---
description: "Use to search a project for quality problems with probes that fit its stack (code, infra, UI, docs, tests), sort the findings with the user and file the confirmed ones as issues. Triggers: /discovery, \"find quality issues\". Also runs at session-end."
argument-hint: "[all|code|infra|ui|arch|session|audit|vault|feature] [--since <git-ref>] [--full]"
---

# /discovery

Use the Session Orchestrator skill definition at `skills/discovery/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
