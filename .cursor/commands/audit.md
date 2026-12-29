---
description: "Quality scan: code, repository baseline check, harness score, public site discoverability, SEO check of a site, audit the tests, prune the test suite, is this test worth adding. \"Tests prüfen\", \"Repo prüfen\", \"SEO prüfen\"."
argument-hint: "[code|repo|harness|tests|public] [args...]"
---

# /audit

Use the Session Orchestrator skill definition at `skills/audit/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
