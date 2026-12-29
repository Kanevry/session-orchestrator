---
description: "Use to open a tmux layout that follows STATE.md, the CI and events.jsonl beside the session, read-only. Triggers: \"tmux layout\", \"split panes for ci watch\", \"show me state-md tail and ci\", /tmux-layout."
---

# /tmux-layout

Use the Session Orchestrator skill definition at `skills/tmux-layout/SKILL.md`.

Arguments: $ARGUMENTS

Read that skill file and follow it exactly. When it references `$ARGUMENTS`, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.

Cursor has no Skill tool. When the skill says to invoke another skill, Read `skills/<skill-name>/SKILL.md` and follow it. Supporting files (`soul.md`, phase docs) live in that same `skills/<skill-name>/` directory.
