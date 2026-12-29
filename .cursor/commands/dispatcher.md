---
description: "Use to find the next repository worth working on: ranks the free ones by backlog, staleness and readiness, claims the chosen one and routes to its session. Triggers: \"what should I work on next\", \"pick the next project\", /dispatcher."
argument-hint: "[--dry-run] [--repo <name>]"
---

# /dispatcher

Use the Session Orchestrator skill definition at `skills/dispatcher/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
