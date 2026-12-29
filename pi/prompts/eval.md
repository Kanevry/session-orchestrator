---
description: "Use to score how the last completed session was run, against a fixed rubric with evidence per dimension and no overall score, or to check a stored evaluation again. Triggers: /eval, \"evaluate this session\", \"eval report\"."
argument-hint: "[--session <id>] [--no-write] [--verify <run-id>]"
---

# /eval

Read `skills/eval/SKILL.md` under the Session Orchestrator package root given in your system prompt and follow it exactly.

Arguments: $@

When the file references the ARGUMENTS placeholder, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.
