---
description: "Use to search a project for quality problems with probes that fit its stack (code, infra, UI, docs, tests), sort the findings with the user and file the confirmed ones as issues. Triggers: /discovery, \"find quality issues\". Also runs at session-end."
argument-hint: "[all|code|infra|ui|arch|session|audit|vault|feature] [--since <git-ref>] [--full]"
---

# /discovery

Read `skills/discovery/SKILL.md` under the Session Orchestrator package root given in your system prompt and follow it exactly.

Arguments: $@

When the file references the ARGUMENTS placeholder, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.
