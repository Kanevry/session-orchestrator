---
description: "Use to set up a repository for session-orchestrator: Session Config, instruction file, bootstrap.lock. Tiers fast (demo), standard (MVP), deep (production). Triggers: /bootstrap, or a missing setup reported by the bootstrap gate."
argument-hint: "[--fast|--standard|--deep] [--no-interview] [--upgrade <tier>]"
---

# /bootstrap

Read `skills/bootstrap/SKILL.md` under the Session Orchestrator package root given in your system prompt and follow it exactly.

Arguments: $@

When the file references the ARGUMENTS placeholder, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.
