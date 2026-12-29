---
name: gitlab-ops
description: "VCS reference for GitLab and GitHub: glab/gh CLI, project ID/path, labels, issue and MR templates. Triggers: \"create a GitLab issue\", \"list open MRs\", \"apply priority label\", \"resolve project ID\", \"carryover issue template\"."
metadata:
  user-invocable: "false"
  tags: reference, vcs, gitlab, github, issues
  model: haiku
  model-preference: sonnet
  model-preference-codex: gpt-6.3-astra
  model-preference-cursor: claude-sonnet-4-6
---

# gitlab-ops

> **Portable mirror — generated, do not edit.** The canonical workflow lives at
> [`skills/gitlab-ops/SKILL.md`](../../../skills/gitlab-ops/SKILL.md); read that file for the full instructions.
> This mirror carries only agentskills.io-spec-legal frontmatter so harnesses that
> discover skills under `.agents/skills/` can find and route to the skill.
>
> Regenerate with `node scripts/generate-agents-skills.mjs`.

Read the linked document in full and follow its complete workflow, including prechecks and stop conditions. Resolve its link relative to this SKILL.md, not the project working directory. The plugin root is three directories above this file. Resolve package paths such as `skills/` and `scripts/` from that root and relative links in the canonical document from its own directory. Keep the user’s project as the target of project operations.
