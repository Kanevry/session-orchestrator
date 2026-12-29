---
description: "Use to tidy the agent memory files of a project: merge duplicates, fix broken links and contradictions, shorten MEMORY.md. After big refactors, every five sessions, or when MEMORY.md passes 200 lines. Trigger: /memory-cleanup."
argument-hint: "[--dry-run | --apply-pending]"
---

# /memory-cleanup

Read `skills/memory-cleanup/SKILL.md` under the Session Orchestrator package root given in your system prompt and follow it exactly.

Arguments: $@

When the file references the ARGUMENTS placeholder, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.
