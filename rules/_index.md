# Rules Library — Canonical Index

Source of truth for `.claude/rules/` vendored into consumer repos via `/bootstrap --sync-rules`.

## Entry syntax (issue #722 Epic A Wave 3)

Each bullet is:

```
- `<category>/<file>.md` — description
- `<category>/<file>.md` — description [archetypes: archetype-a, archetype-b]
- `<category>/<file>.md` — description [not-archetypes: docs-vault, pkm-vault]
```

Use at most one trailing tag per entry. Combining both stops the sync before
any files change. Matching is case-insensitive. Known values include
`static-html`, `node-minimal`, `nextjs-minimal`, `python-uv`, `docs-vault`, `pkm-vault`, plus any
baseline project type (`nextjs-saas`, `express-service`, `docker-service`,
`monorepo-oss`, `swift-app`, `cli-tool`, `swift-menubar-app`,
`tauri-desktop`, `astro-content-site`, `go-service`).

- Untagged entries go to every repo.
- `[archetypes: a, b]` includes only matches. The sync reports
  `archetype-mismatch` or `archetype-unknown` for other repos.
- `[not-archetypes: docs-vault, pkm-vault]` excludes only matches (`archetype-excluded`).
  Repos with an unknown archetype still receive the rule.

The explicit archetype takes precedence over `.orchestrator/bootstrap.lock`.
If neither supplies an ID, the sync infers `docs-vault` only when all three
Session Config values for `test-command`, `typecheck-command` and `lint-command`
are each a lone `echo` of one word or one quoted text. A missing value, `skip`
or a chained command leaves the archetype unknown.

## always-on (vendored by default)

- `always-on/parallel-sessions.md` — PSA-001..007 multi-session discipline (detect / pause / destructive-ops / commit / STATE.md lock / grep-verification / subagent git-write ban)
- `always-on/commit-discipline.md` — atomic commits, stage-by-name, no `git add .`
- `always-on/npm-quality-gates.md` — the typecheck + test + lint triad before commit [not-archetypes: docs-vault, pkm-vault]
- `always-on/verification-before-completion.md` — VBC-001..005: no completion claim without fresh, quoted verification evidence
- `always-on/receiving-review.md` — RCR-001..009: the 6-step review-handling pattern, four-class finding triage, push-back posture
- `always-on/ask-via-tool.md` — AUQ-001..006: route before you ask; structured options over prose question lists
- `always-on/test-value.md` — TV-001..005: name the bug a test catches, or do not write it; deletion is a feature [not-archetypes: docs-vault, pkm-vault]
- `always-on/build-value.md` — BV-001..004: the seven-rung build ladder, the four protections never simplified away [not-archetypes: docs-vault, pkm-vault]
- `always-on/cross-session-messaging.md` — CSM-001..005: messaging is transport, not shared state; no permission laundering
- `always-on/loop-and-monitor.md` — LM-001..008: routing between `/goal`, Workflows, Channels, Monitor, `/loop`, and Routines (short form ≤ 4 kB; long form with filter examples in `docs/reference/loop-and-monitor-routing.md`, not vendored — #1624)
- `always-on/bash-harness-pitfalls.md` — seven false-green shell-harness failure classes (path-scoped via `globs:` + `paths:` frontmatter carrying identical lists — `paths:` is what Claude Code reads, `globs:` what `rule-loader.mjs` reads first; #1449)

## opt-in-stack (vendored on match)

- `opt-in-stack/backend.md` — server actions, API routes, Express services, AI provider abstraction, observability [archetypes: nextjs-saas, express-service, docker-service]
- `opt-in-stack/backend-data.md` — Supabase/Postgres, RLS performance, migrations, caching, N+1 prevention [archetypes: nextjs-saas]
- `opt-in-stack/frontend.md` — React/Next.js, component design, styling, accessibility, forms [archetypes: nextjs-saas, nextjs-minimal]
- `opt-in-stack/swift.md` — Swift 5.9+/SwiftUI, Swift Testing, networking, error handling, SPM [archetypes: swift-app, swift-menubar-app]
- `opt-in-stack/security-web.md` — CSRF, CSP/security headers, rate limiting, output encoding [archetypes: nextjs-saas, nextjs-minimal, express-service]

## opt-in-domain (vendored on match)

- `opt-in-domain/prompt-caching.md` — Anthropic prompt caching (breakpoint placement, TTL selection, pre-warming, verification) [archetypes: nextjs-saas, express-service, docker-service, monorepo-oss]

## Sync mechanism

Run `/bootstrap --sync-rules` to apply the manifest. Required basenames override
either tag. For a matching exclusion, sync removes previous plugin copies and
lists them in `removed[]`. A dry run only previews the removals. Sync updates
other selected plugin copies and preserves local overrides.

The `<!-- source: session-orchestrator plugin ... -->` header stands on the first line directly after the closing `---` of a rule's frontmatter, because Claude Code reads frontmatter only when it opens on line 1; only a rule without frontmatter carries it on line 1 (#1449). A consumer copy written in the older format (header on line 1, frontmatter after it) still counts as plugin-owned and gets the current format when selected. Category entries must not share a basename, because all synced files flatten into `.claude/rules/`.
