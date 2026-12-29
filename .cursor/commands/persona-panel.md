---
description: "Use to have several personas (domain experts, buyers, compliance) review one file or output in parallel and merge their verdicts by vote, hard gate or summary. Triggers: \"persona review\", /persona-panel <target-path>."
argument-hint: "<target> [--personas <names,...>] [--mode <voting|hard-gate|summary>] [--threshold <M-of-N|all|any>] [--grounding <off|re-derive>] [--compare <baseline>] [--audience <text>] [--dry-run]"
---

# /persona-panel

Use the Session Orchestrator skill definition at `skills/persona-panel/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
