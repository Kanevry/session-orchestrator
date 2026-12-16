# PRD Template — Full (8 Sections)

> Template for `/plan new` mode. Used by SKILL.md Phase 3 to generate project PRDs.
> Fill each `{{placeholder}}` with data gathered during the Q&A waves.
> Delete this instruction block before saving the final PRD.

---

# {{project-name}} — Product Requirements Document

**Date:** {{YYYY-MM-DD}}
**Author:** {{user}} + Claude (AI-assisted planning)
**Status:** Draft
**Appetite:** {{1w|2w|6w}}

## 1. Executive Summary

{{2-3 paragraph synthesis of the project: what it is, who it's for, and why it matters. Written in active voice.}}

## 2. Problem & Context

### Problem Statement
{{Core problem being solved — from Wave 1 Q4}}

### Context
{{Market context, user feedback, technical necessity — from Wave 1 Q3 + research}}

### Current State
{{How users currently solve this problem. Pain points.}}
{{Measured: one line per premise, `command` → result (date / SHA). A premise nobody measured is labelled `hypothesis`.}}

## 3. Target Audience & Personas

| Persona | Description | Primary Need | Usage Frequency |
|---------|-------------|--------------|-----------------|
| {{persona-1}} | {{description}} | {{need}} | {{daily/weekly/monthly}} |
| {{persona-2}} | {{description}} | {{need}} | {{daily/weekly/monthly}} |

{{1-2 paragraphs elaborating on primary persona}}

## User Stories

> Optional intent layer — emitted only when the Wave-1 story toggle is "yes". Leave blank or delete this section if §5/§5.A acceptance criteria already capture the intent. Stories are the "who/why"; acceptance criteria are the "verify".

### US-1 (→ {{Feature Area}})
**Als** {{Persona}} **möchte ich** {{Capability}}, **damit** {{Nutzen}}.
- ↳ AC: {{§5 / §5.A reference to ≥1 acceptance criterion}}

### US-2 (→ {{Feature Area}})
**Als** {{Persona}} **möchte ich** {{Capability}}, **damit** {{Nutzen}}.
- ↳ AC: {{§5 / §5.A reference to ≥1 acceptance criterion}}

## 4. Solution & Scope

### In-Scope (MVP)
- [ ] {{feature-1 — must-have for launch}}
- [ ] {{feature-2}}
- [ ] {{feature-3}}

### Explicitly Out-of-Scope
- {{excluded-1 — and why it's excluded}}
- {{excluded-2}}

### Walking Skeleton
{{The thinnest end-to-end path the first issue makes run on the production path: entry point → … → storage or output, each layer a stub at most (e.g. "nav entry → page → API route → one table row"). Every later scope item extends a layer that is already connected, instead of being connected afterwards.}}

### Wiring
> One row per piece that something else has to reach: route, page, component, endpoint, handler, job, hook, event, env var, config key, migration, flag, export. A piece that is built but not reachable is not done. A piece with no row is either out of scope or not needed.

| Piece | Wired into (file) | Anchor (text that must appear there) | Reached by | Issue |
|-------|-------------------|--------------------------------------|------------|-------|
| {{piece}} | `{{path where it is registered, mounted, imported or read}}` | `{{identifier, route path, key name}}` | {{user action or system trigger on the production path}} | {{sub-issue, filled in Phase 4}} |

Proof per row: `grep -nF '<anchor>' <file>` finds the line after implementation; an acceptance contract drafted from this PRD runs it per row (`plan/SKILL.md` § 5.2a). A row that needs more than that names its own check, which travels as `check: <command>` into the issue checklist and the agent's `Wiring:` line. The wiring belongs to the same sub-issue as the piece, never to a trailing "connect everything" issue.

### Future Phases
- Phase 2: {{what comes after MVP}}
- Phase 3: {{long-term vision}}

## 5. Success Criteria

| Metric | Baseline (measured) | Target | Measurement Method (the oracle, not the author) | Owner | Deadline |
|--------|---------------------|--------|-------------------------------------------------|-------|----------|
| {{metric-1}} | {{value + command, or "none yet"}} | {{specific target}} | {{how to measure}} | {{owner}} | {{date}} |
| {{metric-2}} | {{value + command, or "none yet"}} | {{specific target}} | {{how to measure}} | {{owner}} | {{date}} |

### External Acceptance
> Criteria whose oracle cannot run inside the implementing session. Each row becomes its own `[Abnahme]` issue (SKILL.md § 6.1).

| Criterion | Oracle | Owner | Not before | Pass condition | Fallback if it cannot run |
|-----------|--------|-------|------------|----------------|---------------------------|
| {{AC ref}} | {{command / observation}} | {{owner}} | {{YYYY-MM-DD}} | {{pass}} | {{fallback}} |

## 5.A Acceptance Criteria (EARS)

> Optional companion to Section 5 — translates each Feature Area's acceptance criteria into EARS-shaped statements for deterministic vitest stub generation by `/write-executable-plan`. Leave blank if Section 5's success metrics suffice.

### Feature Area 1 — {{name}}

**Ubiquitous** (always-true invariants — no trigger, no state):
- The {{system}} shall {{response}}.

**State-driven** (`While …`):
- While {{precondition}}, the {{system}} shall {{response}}.

**Event-driven** (`When …`):
- When {{trigger}}, the {{system}} shall {{response}}.

**Optional feature** (`Where …`):
- Where {{feature enabled}}, the {{system}} shall {{response}}.

**Unwanted behaviour** (`If … then …`):
- If {{unwanted condition}}, then the {{system}} shall {{response}}.

### Feature Area 2 — {{name}}

[repeat pattern]

### Edge Case / Error Handling

[repeat pattern, typically focused on Unwanted + Optional]

## 6. Technical Architecture

### Archetype
{{archetype from Wave 1 Q1}} (from the configured baseline or the plugin's bundled templates)

### Tech Stack
| Layer | Technology | Rationale |
|-------|-----------|-----------|
| Frontend | {{tech}} | {{why}} |
| Backend | {{tech}} | {{why}} |
| Database | {{tech}} | {{why}} |
| Auth | {{tech}} | {{why}} |
| Hosting | {{tech}} | {{why}} |

### Integrations
- {{integration-1}}: {{purpose}}
- {{integration-2}}: {{purpose}}

### Schema Sketch
{{High-level data model — key entities and relationships}}

## 7. Risks & Dependencies

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|------------|
| {{risk-1}} | High/Medium/Low | High/Medium/Low | {{mitigation}} |
| {{risk-2}} | High/Medium/Low | High/Medium/Low | {{mitigation}} |

### Dependencies
- {{dependency-1}}: {{status and impact if unavailable}}
- {{dependency-2}}: {{status and impact if unavailable}}

## 8. Post-Launch Plan

### Monitoring
- {{what to monitor and how}}

### Rollback Strategy
- {{how to rollback if issues arise}}

### Feedback Channels
- {{how users report issues / provide feedback}}

### First Week Checklist
- [ ] Deploy to production
- [ ] Verify monitoring dashboards
- [ ] Announce to target audience
- [ ] Collect initial feedback
