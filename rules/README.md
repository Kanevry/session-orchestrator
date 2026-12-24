# Rules Library (deliverable)

This directory is the **deliverable rule library** — the coding-standard and
discipline rules that *consumer* repos adopt via `/bootstrap --sync-rules`
(sync logic: [`scripts/lib/rules-sync.mjs`](../scripts/lib/rules-sync.mjs)).

It is **not** the always-on rule set of *this* repository — those live in
[`.claude/rules/`](https://github.com/Kanevry/session-orchestrator/tree/main/.claude/rules). The two directories share the name
"rules" but play opposite roles: `rules/` ships rules **out** to other repos,
`.claude/rules/` is what this repo runs on day-to-day.

Every rule file here carries a
`<!-- source: session-orchestrator plugin (canonical: rules/<path>) -->` header.
In a rule with frontmatter it stands on the first line directly after the
closing `---` — the frontmatter itself must open on line 1, because Claude Code
reads a rule's frontmatter only there. A rule without frontmatter carries the
header on line 1. A path-scoped rule declares its file patterns twice, as
`globs:` and `paths:` with identical lists: `paths:` is the only key Claude Code
reads, `globs:` is what `rule-loader.mjs` reads first (#1449). On sync, plugin-sourced files are overwritten in the consumer while its
locally-authored rules are preserved (copy-on-write). The canonical manifest of
what vendors where is [`_index.md`](./_index.md).

## Structure

- **[`always-on/`](./always-on/)** — vendored by default. `docs-vault` and `pkm-vault` exclude `npm-quality-gates.md`, `test-value.md` and `build-value.md`.
- **[`opt-in-stack/`](./opt-in-stack/)** — vendored only when the consumer's resolved archetype matches (backend, frontend, Swift, web-security, …).
- **[`opt-in-domain/`](./opt-in-domain/)** — vendored on archetype match for a specific domain concern (e.g. prompt-caching).

An untagged entry is universal. Use `[archetypes: …]` to include only listed
archetypes or `[not-archetypes: …]` to exclude them. Sync removes plugin copies
of excluded rules and preserves local overrides.

## Authoring

New or changed rules follow the format in
[`../docs/rule-authoring.md`](../docs/rule-authoring.md) and must be registered
in [`_index.md`](./_index.md) to be vendored. Category entries must not share a
basename — all synced files flatten into the consumer's `.claude/rules/`.
