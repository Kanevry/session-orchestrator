---
description: "Use to audit the UX of a running web app: a mechanical pass over routes and viewports, then questions journey by journey, based on screenshots. Needs only a local URL. Triggers: \"grill the UX\", \"roast the dashboard\", \"UX-Audit\", /ux-grill."
argument-hint: "[url | manifest-path]"
---

# /ux-grill

Use the Session Orchestrator skill definition at `skills/ux-grill/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
