---
name: vault-mirror
description: "Use to write session and learning records from the JSONL ledgers into the Meta-Vault as notes. Runs at session-end and after evolve, never touches hand-written notes. Triggers: \"mirror to vault\", \"sync session notes\", \"vault-mirror failed\"."
metadata:
  user-invocable: "false"
  model: haiku
---

# vault-mirror

> **Portable mirror — generated, do not edit.** The canonical workflow lives at
> [`skills/vault-mirror/SKILL.md`](../../../skills/vault-mirror/SKILL.md); read that file for the full instructions.
> This mirror carries only agentskills.io-spec-legal frontmatter so harnesses that
> discover skills under `.agents/skills/` can find and route to the skill.
>
> Regenerate with `node scripts/generate-agents-skills.mjs`.

Read the linked document in full and follow its complete workflow, including prechecks and stop conditions. Resolve its link relative to this SKILL.md, not the project working directory. The plugin root is three directories above this file. Resolve package paths such as `skills/` and `scripts/` from that root and relative links in the canonical document from its own directory. Keep the user’s project as the target of project operations.
