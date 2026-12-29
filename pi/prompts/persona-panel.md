---
description: "Use to have several personas (domain experts, buyers, compliance) review one file or output in parallel and merge their verdicts by vote, hard gate or summary. Triggers: \"persona review\", /persona-panel <target-path>."
argument-hint: "<target> [--personas <names,...>] [--mode <voting|hard-gate|summary>] [--threshold <M-of-N|all|any>] [--grounding <off|re-derive>] [--compare <baseline>] [--audience <text>] [--dry-run]"
---

# /persona-panel

Read `skills/persona-panel/SKILL.md` under the Session Orchestrator package root given in your system prompt and follow it exactly.

Arguments: $@

When the file references the ARGUMENTS placeholder, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.
