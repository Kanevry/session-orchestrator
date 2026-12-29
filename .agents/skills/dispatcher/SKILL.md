---
name: dispatcher
description: "Use to find the next repository worth working on: ranks the free ones by backlog, staleness and readiness, claims the chosen one and routes to its session. Triggers: \"what should I work on next\", \"pick the next project\", /dispatcher."
metadata:
  user-invocable: "true"
  argument-hint: "[--dry-run] [--repo <name>]"
  model: sonnet
---

# dispatcher

> **Portable mirror — generated, do not edit.** The canonical workflow lives at
> [`skills/dispatcher/SKILL.md`](../../../skills/dispatcher/SKILL.md); read that file for the full instructions.
> This mirror carries only agentskills.io-spec-legal frontmatter so harnesses that
> discover skills under `.agents/skills/` can find and route to the skill.
>
> Regenerate with `node scripts/generate-agents-skills.mjs`.

Read the linked document in full and follow its complete workflow, including prechecks and stop conditions. Resolve its link relative to this SKILL.md, not the project working directory. The plugin root is three directories above this file. Resolve package paths such as `skills/` and `scripts/` from that root and relative links in the canonical document from its own directory. Keep the user’s project as the target of project operations.

`$ARGUMENTS` means the trailing user input after the selected command skill, or an empty string when absent. Preserve flags, quoted text, and Unicode as data. Do not perform global substitution in the command document, shell expansion on the argument string, or execution of that string as shell code. Pass command arguments through structured tool parameters or safely quoted individual arguments.
