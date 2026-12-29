---
name: remote-offload
description: "Use when this machine is short of memory or CPU, or a wave has heavy build, test, audit or UI roles: routes them to a declared SSH host instead of starting fewer agents. Triggers: \"offload\", \"remote host\", \"auslagern\"."
metadata:
  user-invocable: "false"
  tags: reference, remote, offload, wave-executor, resource-gate
  model: haiku
  model-preference: sonnet
  model-preference-codex: gpt-6.3-astra
  model-preference-cursor: claude-sonnet-4-6
---

# remote-offload

> **Portable mirror — generated, do not edit.** The canonical workflow lives at
> [`skills/remote-offload/SKILL.md`](../../../skills/remote-offload/SKILL.md); read that file for the full instructions.
> This mirror carries only agentskills.io-spec-legal frontmatter so harnesses that
> discover skills under `.agents/skills/` can find and route to the skill.
>
> Regenerate with `node scripts/generate-agents-skills.mjs`.

Read the linked document in full and follow its complete workflow, including prechecks and stop conditions. Resolve its link relative to this SKILL.md, not the project working directory. The plugin root is three directories above this file. Resolve package paths such as `skills/` and `scripts/` from that root and relative links in the canonical document from its own directory. Keep the user’s project as the target of project operations.
