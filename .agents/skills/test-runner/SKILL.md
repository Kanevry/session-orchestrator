---
name: test-runner
description: "Orchestrate agentic e2e tests: resolve target and profile, run playwright or peekaboo drivers, dispatch read-only ux-evaluator, reconcile issues via issue-reconcile.mjs, and write report.md + JSONL roll-up. Never uses Playwright MCP."
metadata:
  user-invocable: "false"
  disable-model-invocation: "true"
  tags: test, orchestrator, e2e, ux
  model: sonnet
  model-preference: sonnet
  model-preference-codex: gpt-6.3-astra
  model-preference-cursor: claude-sonnet-4-6
---

# test-runner

> **Portable mirror — generated, do not edit.** The canonical workflow lives at
> [`skills/test-runner/SKILL.md`](../../../skills/test-runner/SKILL.md); read that file for the full instructions.
> This mirror carries only agentskills.io-spec-legal frontmatter so harnesses that
> discover skills under `.agents/skills/` can find and route to the skill.
>
> Regenerate with `node scripts/generate-agents-skills.mjs`.

Read the linked document in full and follow its complete workflow, including prechecks and stop conditions. Resolve its link relative to this SKILL.md, not the project working directory. The plugin root is three directories above this file. Resolve package paths such as `skills/` and `scripts/` from that root and relative links in the canonical document from its own directory. Keep the user’s project as the target of project operations.
