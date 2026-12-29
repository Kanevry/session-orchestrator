---
description: "Gate, audit, or prune tests under a coverage guard with written evidence and caught mutations. Triggers: /test-audit, \"audit the tests\", \"prune the test suite\", \"remove low-value tests\", \"test diet\", \"is this test worth adding\"."
argument-hint: "[gate|audit|campaign] [scope] [--goal \\\"<goal>\\\"]"
disable-model-invocation: true
---

# /test-audit

Use the Session Orchestrator skill definition at `skills/test-audit/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
