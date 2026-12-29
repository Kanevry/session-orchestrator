---
name: npm-publish
description: "Use to publish this package to npm, verify the registry or pi.dev listing, or fix npm auth errors (E403, 2FA, token). Covers trusted publishing, the staged route and the leakage gate. Triggers: \"publish to npm\", \"npm release\"."
metadata:
  user-invocable: "false"
  model: sonnet
---

# npm-publish

> **Portable mirror — generated, do not edit.** The canonical workflow lives at
> [`skills/npm-publish/SKILL.md`](../../../skills/npm-publish/SKILL.md); read that file for the full instructions.
> This mirror carries only agentskills.io-spec-legal frontmatter so harnesses that
> discover skills under `.agents/skills/` can find and route to the skill.
>
> Regenerate with `node scripts/generate-agents-skills.mjs`.

Read the linked document in full and follow its complete workflow, including prechecks and stop conditions. Resolve its link relative to this SKILL.md, not the project working directory. The plugin root is three directories above this file. Resolve package paths such as `skills/` and `scripts/` from that root and relative links in the canonical document from its own directory. Keep the user’s project as the target of project operations.
