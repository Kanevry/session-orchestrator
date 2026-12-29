---
name: prototype
description: Build throwaway code to answer one design, flow, look, or feasibility question. Use when testing a state flow, comparing three UI layouts, or spiking technical feasibility before planning.
user-invocable: true
argument-hint: "[question]"
model: inherit
---

# Prototype

Throwaway code that answers **one** question. The question is fixed before writing a single line and decides the form.

## 1. Fix the question and pick one form

State the single question in one sentence and confirm it if the user is present. Choose the matching form:

| Question | Form |
|---|---|
| Does this flow or state model work? | **One clickable HTML file** — plain HTML, CSS, and JS in one file; opens directly in a browser with no server or bundler; uses domain labels, renders current state after every click, and offers free-play buttons plus 2–3 short walkthrough scenarios. |
| What should this look like? | **Three clearly different surfaces** — three structurally different layouts and information hierarchies (not colour tweaks), switchable cleanly; actions are read-only or stubbed. |
| Can this library, API, or algorithm do X? | **One small script** — runs with a single command against the real target and prints a clear pass or fail observation. |

If the prompt asks two questions, split them and prototype only the riskier one first.

## 2. Keep it isolated and throwaway

- Place all prototype files in their own git-ignored folder (for example `.orchestrator/tmp/prototype-<slug>/` when `.orchestrator/tmp/` is already ignored). Check `.gitignore` before writing; if the folder is not ignored, pick an ignored scratch path or stop and ask.
- Keep state in memory. Skip tests, persistence, abstractions, and error handling beyond what lets the prototype run.
- Put the question at the top of the file or page so the prototype can be judged without extra context.
- Never develop prototype code further or promote it into production. When an answer holds, rewrite it cleanly during `/plan` → `/session` → `/go`.

## 3. Capture one sentence and stop

Once the user has tried the prototype and settled the question:

1. Record the verdict as **one sentence** in the PRD or the spec in `docs/specs/`. With neither, give it in your answer.
2. Delete the prototype folder or leave it git-ignored; never commit prototype files to the main branch.
3. Hand back to `/grill` (if other decisions remain open) or `/session-orchestrator:plan` (when ready to specify the build).
