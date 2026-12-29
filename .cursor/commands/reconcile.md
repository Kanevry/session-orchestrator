---
description: Use when running /reconcile to reconcile learnings into checks or .claude/rules/ entries, propose rules from learnings, or preview generated rules. On-demand version of session-end Phase 3.6.8.
argument-hint: "[--dry-run]"
---

# /reconcile

Use the Session Orchestrator skill definition at `skills/reconcile/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
