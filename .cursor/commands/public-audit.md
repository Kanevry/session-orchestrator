---
description: "Audit public website discoverability from an explicit manifest: redirects, metadata, JSON-LD, sitemaps, robots, crawler responses and HTML bytes. Bounded deterministic HTTP checks only; no login, browser or ranking claims."
argument-hint: "[--manifest <file>] [--json] [--out <file>] [--max-requests-per-host <1..5>]"
disable-model-invocation: true
---

# /public-audit

Use the Session Orchestrator skill definition at `skills/public-audit/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
