---
description: "Use to tidy the agent memory files of a project: merge duplicates, fix broken links and contradictions, shorten MEMORY.md. After big refactors, every five sessions, or when MEMORY.md passes 200 lines. Trigger: /memory-cleanup."
argument-hint: "[--dry-run | --apply-pending]"
---

# /memory-cleanup

Use the Session Orchestrator skill definition at `skills/memory-cleanup/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
