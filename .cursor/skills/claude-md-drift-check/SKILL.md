---
name: claude-md-drift-check
description: "Use to find claims in CLAUDE.md, AGENTS.md, rules and docs that no longer match the repository: paths, counts, issue references, Session Config keys, expired rules. Prints JSON; runs at session-end when enabled."
disable-model-invocation: true
---

# claude-md-drift-check

Canonical skill: `skills/claude-md-drift-check/SKILL.md`

Read that file and follow it exactly. Resolve relative links against `skills/claude-md-drift-check/`, not this wrapper.

Cursor has no Skill tool. Treat "invoke the claude-md-drift-check skill" as: Read `skills/claude-md-drift-check/SKILL.md`.
