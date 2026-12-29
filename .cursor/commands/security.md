---
description: "Use for the security state of a repo or host: active guards, dependency advisories, install and publish settings, agent setup. Triggers: /security, \"npm audit is red\", \"Sicherheitsstatus\", \"Abhängigkeiten prüfen\". Not a code scanner."
argument-hint: "[status|deps|posture|agent-setup|review] [--ref <commit>]"
---

# /security

Use the Session Orchestrator skill definition at `skills/security/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
