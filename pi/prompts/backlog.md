---
description: "Use for /backlog [repo], \"refine the backlog\", \"is the backlog ready for agents\", or \"Backlog aufräumen\". Measures with scripts/backlog-refine.mjs and applies approved changes via gitlab-ops. Not for defects or dashboards."
argument-hint: "[path | group/name] [--host <host>]"
---

# /backlog

Read `skills/backlog/SKILL.md` under the Session Orchestrator package root given in your system prompt and follow it exactly.

Arguments: $@

When the file references the ARGUMENTS placeholder, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.
