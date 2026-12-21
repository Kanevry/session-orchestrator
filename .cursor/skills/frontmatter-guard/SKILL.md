---
name: frontmatter-guard
description: "Use before dispatching an agent to write Obsidian notes, including vault-mirror. Add the vault's canonical YAML frontmatter schema to the agent prompt when the task or file scope calls for it. Skip injection if the schema is missing."
disable-model-invocation: true
---

# frontmatter-guard

Canonical skill: `skills/frontmatter-guard/SKILL.md`

Read that file and follow it exactly. Resolve relative links against `skills/frontmatter-guard/`, not this wrapper.

Cursor has no Skill tool. Treat "invoke the frontmatter-guard skill" as: Read `skills/frontmatter-guard/SKILL.md`.
