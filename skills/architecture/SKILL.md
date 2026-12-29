---
name: architecture
description: Use when asked to improve architecture, refactor shallow modules, find deepening opportunities, consolidate coupled code, or make a codebase more testable and AI-navigable. Also updates GLOSSARY.md and ADRs.
user-invocable: true
model: inherit
derived-from: mattpocock/skills@90ea8ee
license: MIT
upstream-url: https://github.com/mattpocock/skills/tree/main/improve-codebase-architecture
---

# Improve Codebase Architecture

Surface architectural friction and propose **deepening opportunities** that turn shallow modules into deep ones for testability and AI-navigability.

## Companion files

Read these before acting when their condition applies:

- [LANGUAGE.md](LANGUAGE.md) — required before Step 1; use its exact architecture terms and principles in every suggestion.
- [references/domain-model.md](./references/domain-model.md) — load before the first pass when the repo has no `GLOSSARY.md` (or legacy `CONTEXT.md`), or when existing terms are too thin to name seams.
- [references/CONTEXT-FORMAT.md](./references/CONTEXT-FORMAT.md) — format and rules for `GLOSSARY.md` (terms only, no implementation).
- [references/ADR-FORMAT.md](./references/ADR-FORMAT.md) — format and rules for `docs/adr/` records.
- [DEEPENING.md](DEEPENING.md) — dependency categories, seam discipline, and test replacement rules when deepening a cluster.
- [INTERFACE-DESIGN.md](INTERFACE-DESIGN.md) — parallel sub-agent design exploration when comparing alternative interfaces.

## Process

### 1. Explore

Read existing domain and decision docs first, if present:

- `GLOSSARY.md` (or `GLOSSARY-MAP.md` and each context's `GLOSSARY.md`)
- An existing `CONTEXT.md` (or `CONTEXT-MAP.md`), if the repo still uses that name
- Relevant ADRs in `docs/adr/` (and context-scoped `docs/adr/` directories)

Proceed silently when none exist; create them only when needed.

**Start with files that change often.** Inspect recent commit churn first (for example `git log --format= --name-only -n 100`) so weak spots are searched where change actually concentrates. Check quieter areas only after hot spots.

**Optional pre-pass — export inventory (mapper-supported projects only):**

Before dispatching the Explore sub-agent, read each known entry-point file (`index.ts`, `src/index.ts`, main export barrel) and call `extractSemanticSlices(filePath, content)` from `scripts/lib/language-mappers/index.mjs`. Pass raw file text as the second argument (not an options object; there is no slice-kind filter). Keep records with `exported === true` and inject them into the Explore prompt. Only run on extensions in `EXT_TO_LANG` (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.md`, `.mdx`, `.swift`, `.py`); `extractSemanticSlices` throws on unsupported extensions, so wrap in `try/catch` and skip silently on failure.

Dispatch an Explore sub-agent over the hot spots and surrounding code to locate:

- Concepts scattered across many small modules
- Shallow modules whose interface is nearly as complex as their implementation
- Pure helpers extracted only for tests while bugs live in how callers wire them
- Tightly coupled modules leaking across seams
- Untested areas or code that resists testing through its current interface

Apply the deletion test from [LANGUAGE.md](LANGUAGE.md) to every candidate.

### 2. Present candidates

List numbered deepening opportunities. For each, give:

- **Files** involved
- **Problem** causing friction
- **Solution** in plain English
- **Benefits** in leverage, locality, and test quality

Use `GLOSSARY.md` (or existing `CONTEXT.md`) terms for the domain and [LANGUAGE.md](LANGUAGE.md) terms for the architecture. Surface an ADR conflict only when the friction justifies revisiting that ADR, and mark the ADR number explicitly.

Stop before proposing interfaces and ask which candidate to explore.

### 3. Grilling loop

Walk constraints, dependencies (see [DEEPENING.md](DEEPENING.md)), module shape, seams, and surviving tests with the user.

Update docs inline as decisions settle:

- New or sharpened domain term → update `GLOSSARY.md` (or an existing `CONTEXT.md`) using [references/CONTEXT-FORMAT.md](./references/CONTEXT-FORMAT.md); create `GLOSSARY.md` only when the first term is resolved, keeping implementation details out.
- Candidate rejected for a load-bearing reason a future reviewer would need → offer an ADR per [references/ADR-FORMAT.md](./references/ADR-FORMAT.md).
- Comparing alternative interfaces → follow [INTERFACE-DESIGN.md](INTERFACE-DESIGN.md).

End your answer with one line: `Next: /session-orchestrator:plan feature` (Codex: `$` instead of `/`; Cursor, Pi: without the prefix) with the chosen candidate, or `Next: nothing` when the user declined all.
