---
description: "Being phased out — use built-in /goal and /loop instead (no counterpart for the 10 kill-switches). Runs an autonomous session loop (session-start to session-end) via Mode-Selector with 10 kill-switches and autopilot.jsonl."
argument-hint: "[--headless] [--verbose] [--max-sessions=N] [--max-hours=H] [--confidence-threshold=0.X] [--max-tokens=N] [--dry-run]"
---

# /autopilot

Read `skills/autopilot/SKILL.md` under the Session Orchestrator package root given in your system prompt and follow it exactly.

Arguments: $@

When the file references the ARGUMENTS placeholder, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.
