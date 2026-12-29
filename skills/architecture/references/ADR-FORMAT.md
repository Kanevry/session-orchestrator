# ADR Format

Architecture Decision Records live in `docs/adr/` with sequential numbering: `0001-slug.md`, `0002-slug.md`, and so on. Create `docs/adr/` only when the first ADR is needed.

## Template

```md
# {Short title of the decision}

Status: accepted

{1–3 sentences: the context, the decision, and why.}
```

Keep it short. One paragraph is enough when it records *what* was decided and *why*.

## Optional sections

Add these only when they carry real value:

- **Considered Options:** rejected alternatives worth remembering so they are not re-proposed.
- **Consequences:** non-obvious downstream effects.

## When a decision changes

An outdated ADR is **never deleted**.

1. Write a new ADR with the next sequential number and mention the replaced approach under **Considered Options**.
2. Update the outdated ADR's `Status:` line to link directly to the new record:
   `Status: superseded by [ADR-NNNN](./NNNN-slug.md)`

## Numbering

Scan `docs/adr/` for the highest existing number and increment by one.

## When to offer an ADR

Offer an ADR only when all three hold:

1. **Hard to reverse:** changing course later carries real cost.
2. **Surprising without context:** a future reader would ask why it was done this way.
3. **Real trade-off:** genuine alternatives existed and were rejected for specific reasons.

Skip easy-to-reverse or obvious choices.

### What qualifies

- **Architectural shape:** monorepo vs polyrepo, event-sourced write model, read projections.
- **Cross-context integration:** async domain events instead of synchronous HTTP.
- **High-lock-in technology:** database, message bus, auth provider, deployment target.
- **Scope and ownership limits:** which context owns which data and what other contexts must not touch.
- **Deliberate deviations:** manual SQL instead of an ORM so nobody later "fixes" an intentional choice.
- **Invisible constraints:** compliance rules or partner latency limits not evident in code.
- **Non-obvious rejections:** why a plausible alternative was ruled out.
