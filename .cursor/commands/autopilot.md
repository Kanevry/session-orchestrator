---
description: "Being phased out — use built-in /goal and /loop instead (no counterpart for the 10 kill-switches). Runs an autonomous session loop (session-start to session-end) via Mode-Selector with 10 kill-switches and autopilot.jsonl."
argument-hint: "[--headless] [--verbose] [--max-sessions=N] [--max-hours=H] [--confidence-threshold=0.X] [--max-tokens=N] [--dry-run]"
---

# /autopilot

Use the Session Orchestrator skill definition at `skills/autopilot/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
