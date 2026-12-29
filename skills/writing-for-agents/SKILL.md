---
name: writing-for-agents
description: Use when creating, editing, or pruning skills, agents, AGENTS.md, or CLAUDE.md. Keeps agent instructions short, checkable, and free of duplicates, stale caches, and no-ops.
user-invocable: true
argument-hint: "[file-path]"
model: inherit
---

# Writing for Agents

Rules for writing and pruning skills, sub-agents, `AGENTS.md`, `CLAUDE.md`, and companion reference docs. Every sentence must change what an agent would otherwise do.

## Context pointers and budgets

Every instruction spends one of two budgets:

- **Context load:** tokens always loaded on every turn (skill descriptions, `AGENTS.md`, `CLAUDE.md`).
- **Cognitive load:** what a human must remember to type or pick.

A **context pointer** names out-of-context material and states when to open it. A skill `description` and a link in `AGENTS.md` are both context pointers.

- Front-load the trigger words.
- Keep one trigger per distinct branch; collapse synonyms.
- Keep skill descriptions to 250 characters or fewer.
- Cut facts the body already states.
- When a required file is skipped in practice, sharpen its pointer before inlining its body.

## Information hierarchy

Rank material by how often a run needs it:

1. **In-file steps:** ordered actions every run takes.
2. **In-file reference:** short rules checked on demand during every run.
3. **Disclosed companion file:** branch-specific detail loaded only when its pointer fires.

Keep each concept's definition, rules, and caveats under one heading. Push branch-only detail into a companion file so top-level steps stay short and visible.

State when to read a companion file, and never summarise its contents in the main text. A summary lets the agent follow the summary and skip the file.

## Steps and completion criteria

End each step with a clear, checkable done condition. Vague bounds ("understand the codebase") invite rushing toward visible later steps.

- **Sharpen the bound first:** make done observable ("list every caller with file and line").
- **Require exhaustiveness where needed:** "account for every changed file" drives deeper checks than "list changes".
- **Split by sequence** only when visible later steps still cause rushing despite a sharp bound. Splitting only hides later steps across a real context boundary (a hand-off or sub-agent).

## Leading words and positive framing

Reuse one sharp pretrained word across pointers, steps, and prompts instead of repeating a multi-sentence explanation. Pick an existing word before coining a new one; a coined term costs definition tokens.

Write what the agent should do, not what to avoid. Naming a banned action puts that action into active context.

- State the target behaviour directly ("write one-line comments", "read the file first").
- Reserve prohibitions for hard safety limits that cannot be stated positively, and pair each ban with the allowed path.

## Pruning pass

Audit every sentence before finishing a new or edited document:

1. **No-ops:** ask whether the agent already behaves this way by default. If a sentence changes nothing, delete the whole sentence rather than trimming words. Test disagreements by running the document, not debating.
2. **Duplicates:** keep each rule in one single source of truth and link to it elsewhere.
3. **Environment caches:** drop facts the agent can check directly in `package.json`, config files, directory listings, or `--help`. Record only unwritten conventions, trade-offs, and non-obvious gotchas.
4. **Outdated text (sediment):** remove instructions for removed commands, old paths, or retired workflows. Verify every named skill, command, file, and flag with `ls` and `grep`.
5. **Incident guards:** a passage with an issue number, date, or measurement guards against a real past failure. Keep the guard and drop the story around it. If you are unsure what a guard protects, keep it.

## Skill and agent mechanics

- **Skill frontmatter:** state `user-invocable: true` or `false` explicitly in every `skills/<name>/SKILL.md` (an omitted key still shows up in the command picker).
- **Model-invoked skills** omit `disable-model-invocation` and carry trigger branches in `description`. Use only when the agent or another skill must reach the skill on its own.
- **User-only skills** set `disable-model-invocation: true` with a short human-facing `description` to pay zero context load.
- **Agents:** follow `docs/agent-authoring.md` for required frontmatter fields (`name`, `description`, `model`, `effort`, `color`), tool tiers, and single-line descriptions.
- **Rules:** follow `docs/rule-authoring.md` for scoped rule frontmatter.
- **File budget:** keep companion files to a minimum; one self-contained `SKILL.md` is the default.
