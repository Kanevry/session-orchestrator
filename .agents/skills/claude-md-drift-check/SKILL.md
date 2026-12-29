---
name: claude-md-drift-check
description: "Use to find claims in CLAUDE.md, AGENTS.md, rules and docs that no longer match the repository: paths, counts, issue references, Session Config keys, expired rules. Prints JSON; runs at session-end when enabled."
metadata:
  user-invocable: "false"
  model: haiku
---

# claude-md-drift-check

> **Portable mirror — generated, do not edit.** The canonical workflow lives at
> [`skills/claude-md-drift-check/SKILL.md`](../../../skills/claude-md-drift-check/SKILL.md); read that file for the full instructions.
> This mirror carries only agentskills.io-spec-legal frontmatter so harnesses that
> discover skills under `.agents/skills/` can find and route to the skill.
>
> Regenerate with `node scripts/generate-agents-skills.mjs`.

Read the linked document in full and follow its complete workflow, including prechecks and stop conditions. Resolve its link relative to this SKILL.md, not the project working directory. The plugin root is three directories above this file. Resolve package paths such as `skills/` and `scripts/` from that root and relative links in the canonical document from its own directory. Keep the user’s project as the target of project operations.
