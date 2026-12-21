---
name: frontmatter-guard
description: Use before dispatching an agent to write Obsidian notes, including vault-mirror. Add the vault's canonical YAML frontmatter schema to the agent prompt when the task or file scope calls for it. Skip injection if the schema is missing.
metadata:
  user-invocable: "false"
  model: inherit
---

# frontmatter-guard

> **Portable mirror — generated, do not edit.** The canonical workflow lives at
> [`skills/frontmatter-guard/SKILL.md`](../../../skills/frontmatter-guard/SKILL.md); read that file for the full instructions.
> This mirror carries only agentskills.io-spec-legal frontmatter so harnesses that
> discover skills under `.agents/skills/` can find and route to the skill.
>
> Regenerate with `node scripts/generate-agents-skills.mjs`.

Read the linked document in full and follow its complete workflow, including prechecks and stop conditions. Resolve its link relative to this SKILL.md, not the project working directory. The plugin root is three directories above this file. Resolve package paths such as `skills/` and `scripts/` from that root and relative links in the canonical document from its own directory. Keep the user’s project as the target of project operations.
