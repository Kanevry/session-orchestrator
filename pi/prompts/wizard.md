---
description: Generate a bash script that guides a person through manual setup steps (domain, account, keys, .env.local, CI secrets). Use when only the human can act and the agent must never see secret values.
argument-hint: "[setup-goal]"
---

# /wizard

Read `skills/wizard/SKILL.md` under the Session Orchestrator package root given in your system prompt and follow it exactly.

Arguments: $@

When the file references the ARGUMENTS placeholder, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.
