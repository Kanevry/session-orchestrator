# GLOSSARY.md Format

`GLOSSARY.md` holds domain terms only — no implementation details, specs, or scratch notes. Create it only when the first domain term is resolved. If an existing `CONTEXT.md` (or `CONTEXT-MAP.md`) is already present, read and respect it.

## Structure

```md
# {Context Name}

{One or two sentences describing what this context covers.}

## Language

**Order**:
{One or two sentences stating what this concept is.}
_Avoid_: Purchase, transaction

**Invoice**:
A payment request for an **Order**, sent to its **Customer** after delivery.
_Avoid_: Bill, payment request

**Customer**:
A person or organisation that places an **Order**.
_Avoid_: Client, buyer, account
```

## Rules

- **Pick one canonical term.** List rejected synonyms under `_Avoid_`.
- **Keep definitions tight.** One or two sentences stating what the concept *is*, not how code implements it.
- **Bold related glossary terms inline.** Let the sentence express the relationship instead of maintaining a separate section.
- **Qualify generic nouns inside a context.** When a word like `action`, `event`, `status`, or `type` would mean two things in one context, qualify it with its owner (**Message Action**). Leave it bare when the context already qualifies it.
- **Keep out general programming terms.** Include only concepts specific to this project's domain.
- **Add subheadings only when natural clusters emerge.** Otherwise use a flat list.

## Single vs multi-context repos

- **Single context (most repos):** one `GLOSSARY.md` at the repo root.
- **Multiple contexts:** one `GLOSSARY-MAP.md` at the root linking each context's `GLOSSARY.md` and stating how contexts interact:

```md
# Glossary Map

## Contexts

- [Ordering](./src/ordering/GLOSSARY.md): receives and tracks customer orders
- [Billing](./src/billing/GLOSSARY.md): issues invoices and tracks payments

## Relationships

- **Ordering → Billing**: Ordering emits `OrderPlaced`; Billing issues an **Invoice**.
```

Resolution order: read `GLOSSARY-MAP.md` (or existing `CONTEXT-MAP.md`), else root `GLOSSARY.md` (or existing `CONTEXT.md`). If none exists, create root `GLOSSARY.md` lazily when the first term lands.
