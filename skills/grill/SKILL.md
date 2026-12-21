---
name: grill
description: Use when the user wants a plan, design, or PRD stress-tested before any build — relentlessly interrogates one decision at a time, grounds every question in the codebase, hunts contradictions against the domain language and the code, and challenges the load-bearing assumptions. Triggered by "grill me", "stress-test this plan", "poke holes in my design". Use on its own or before feature planning.
user-invocable: true
argument-hint: "[file-path-or-topic]"
model: inherit
---

# Grill Skill

## Invocation

Use the full name your client shows for `grill` in your chosen Session Orchestrator edition. Stress-test a settled plan, design or PRD before building it. **$ARGUMENTS** is a path, topic or empty. Read `soul.md` beside this file first for the Interrogator's tactics and communication rules. If unavailable, say so and apply the rules below to the supplied evidence.

For bugs, choose the `debug` skill from the same edition. The full Session Orchestrator plugin also offers `brainstorm` to narrow an ambiguous design, `plan` for a PRD and `write-executable-plan` for a build plan. If absent, explain the next step in plain language.

Never implement, scaffold or commit during a grill. Only the optional summary in Phase 4 may change the project.

## Phase 0: Target Acquisition

1. Read a specified file in full. For a topic or empty input, use the plan in the conversation. If you have no target, request a one- or two-sentence plan through the Phase 2 question route. In an unattended run, report the missing target and stop.
2. With project access, inspect the domain glossary, `CONTEXT.md`, `.orchestrator/steering/`, relevant decisions under `docs/adr/` and the affected code. Without access, rely on supplied evidence and mark code assumptions unverified.
3. In one or two sentences, state the target and the evidence you checked.

## Phase 1: Map the Decision Tree

Show a short ordered list of decisions that change what gets built. Resolve prerequisites before their dependents. Cite decisions already settled by code. Let the user reorder or add branches. Check four dimensions and ask about the first gap before moving on.

- **Value** — which problem would this solve?
- **Usability** — can the intended user do it?
- **Viability** — do the time, cost and business constraints fit?
- **Feasibility** — can the team build it?

## Phase 2: The Grill Loop

1. Resolve what the repository can answer. Cite the relevant file and line. Treat every claim, including your own first reading, as unverified until supported.
2. Apply the most useful of the Six Tactics. Check a glossary conflict, sharpen a fuzzy term, identify a code contradiction, test an edge case, challenge a critical assumption or run a pre-mortem. In a pre-mortem, classify the cause as tiger, paper tiger or elephant. Challenge only what the evidence warrants.
3. Ask **one question per turn** in the thread that reaches the user. A dispatched subagent returns questions to that thread. Unattended runs use the Selbst-Grill rules below.

   Give one sentence of reasoning before the question. Include everything needed to decide. Show the recommendation first with `(Recommended)`. Each option must explain its reason, cost and consequence. End with `Other / describe below`. Use a single choice unless multiple answers genuinely coexist.

   - Where available use one question tool call (Claude Code `AskUserQuestion`, normally `multiSelect: false`).
   - Otherwise show the same question as a numbered list. Ask for a number, multiple numbers if applicable, or a free-text answer. End the turn and wait. A missing tool alone never authorizes answering for the user.

   Example without a question tool

   > The PRD promises cancellation of one item. The code only cancels whole orders. Which scope should we support?
   >
   > 1. **Line item (Recommended)** keeps the promise and requires a partial refund path.
   > 2. **Whole order** reuses the current flow and requires revising the PRD.
   > 3. **Other / describe below**
   >
   > Reply with a number or describe your approach.

4. After each answer show **Resolved So Far** and **Still Open**. Surface contradictions immediately and resolve them before descending into the chosen branch.

Stop when the map is resolved, the user stops or remaining unknowns need runtime evidence.

## Lead-guided runs: Selbst-Grill

Use this route if the system contains `Steuerung dieser Session: Lead-geführt`, a question call is refused for that reason, the run is headless (`claude -p`, `codex exec`, scheduled job) or the brief explicitly delegates decisions. Never wait for answers in this mode.

- Follow Phases 0–2. Select your recommendation only with cited support from code, a repository document or a stated domain fact. Record unknowns for the owner and continue independent branches.
- Reserve external effects (publishing, sending, deploying, merging), money, accounts, deletion of others' work, permissions, keys, weaker controls and critical product decisions (pricing, legal, public contract, feature removal) for the owner. Use the exact owner-queue command only if steering supplies it. Otherwise list these as owner questions.
- Record each decision in the running summary and recap using `Entscheidung (autonom, Lead-geführt): <question> → <chosen>; verworfen: <rejected options>; Grund: <evidence>`.
- Open the recap with `Selbst-Grill (Lead-geführt): weaker than a grill with the owner; every resolution below is the session's own, backed by the cited evidence`. List the records under `### Autonome Entscheidungen`. End with a report.
- Choose summary only. Record that narrowing as its own decision. Mark the summary `Status: Selbst-Grill — decisions answered by the session, not by the owner`. Start planning only if requested in the brief, otherwise identify it as a next step.

## Phase 3: Resolved-Decisions Recap

Before any hand-off, summarize the decisions and rationale, each contradiction and its resolution, assumptions that held, changed or remain risky, and open questions. Make collisions with domain language, code and earlier answers visible.

## Phase 4: Hand-off

For an interactive grill use the Phase 2 question route. Offer summary plus planning first, summary only, planning only, or finish without either. If the client does not list `plan` from the full plugin, omit planning options and recommend summary alone. Without file access, offer the summary in the conversation or finish here.

Only on request, use today's local date and a lowercase hyphenated slug to write `docs/specs/YYYY-MM-DD-<slug>-grill.md`. Include the target and evidence, date and status, resolved decisions with rationale, contradictions surfaced, assumptions audited, open questions and out-of-scope items. State when a section is empty. Check the file before reporting it written.

On a planning hand-off confirm the choice and show the installed name for `plan` with the argument `feature`. Reference the saved file only if one was written.
