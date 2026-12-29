# Domain-Model Grilling (reference)

> Reference material for `/architecture` — not a standalone skill or slash command. License and attribution live in the repo-root `NOTICE`.

Interview the user in rounds of at most four questions until domain terms and design decisions are settled. Ask together what is decidable now, each with a recommended answer; what depends on an open answer waits. Check the codebase yourself whenever code can answer a question.

## File structure

Single-context repo:

```
/
├── GLOSSARY.md
├── docs/adr/
│   └── 0001-example-decision.md
└── src/
```

Multi-context repo (`GLOSSARY-MAP.md` at the root points to each context):

```
/
├── GLOSSARY-MAP.md
├── docs/adr/                     ← system-wide decisions
└── src/
    ├── ordering/
    │   ├── GLOSSARY.md
    │   └── docs/adr/             ← context-specific decisions
    └── billing/
        ├── GLOSSARY.md
        └── docs/adr/
```

If an older `CONTEXT.md` or `CONTEXT-MAP.md` already exists, still read it. Create `GLOSSARY.md` or `docs/adr/` only when the first term or decision is ready to record.

## During the session

- **Challenge against the glossary:** when a word conflicts with `GLOSSARY.md` (or existing `CONTEXT.md`), flag the conflict immediately and ask which meaning holds.
- **Sharpen fuzzy language:** replace vague or overloaded words ("account") with exact domain terms (**Customer** vs **User**).
- **Qualify generic nouns:** when a generic noun (`action`, `event`, `status`, `type`) would mean two things in one context, qualify it with its owner (**Message Action**).
- **Test with concrete scenarios:** probe edge cases to pin down boundaries between related concepts.
- **Cross-reference with code:** check claims against the implementation and surface any mismatch right away.
- **Update `GLOSSARY.md` inline:** record each resolved term immediately per [CONTEXT-FORMAT.md](./CONTEXT-FORMAT.md). Keep `GLOSSARY.md` strictly to domain terms — never put implementation details, specs, or scratch notes there.
- **Offer ADRs sparingly:** propose a decision record only when all three criteria in [ADR-FORMAT.md](./ADR-FORMAT.md) hold. Never delete an outdated ADR; link it to its replacement instead.
