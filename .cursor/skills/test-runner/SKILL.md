---
name: test-runner
description: "Orchestrate agentic e2e tests: resolve target and profile, run playwright or peekaboo drivers, dispatch read-only ux-evaluator, reconcile issues via issue-reconcile.mjs, and write report.md + JSONL roll-up. Never uses Playwright MCP."
disable-model-invocation: true
---

# test-runner

Canonical skill: `skills/test-runner/SKILL.md`

Read that file and follow it exactly. Resolve relative links against `skills/test-runner/`, not this wrapper.

Cursor has no Skill tool. Treat "invoke the test-runner skill" as: Read `skills/test-runner/SKILL.md`.
