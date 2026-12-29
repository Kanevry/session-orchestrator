---
name: public-audit
description: >
  Audit public website discoverability from an explicit manifest: redirects,
  metadata, JSON-LD, sitemaps, robots, crawler responses and HTML bytes.
  Bounded deterministic HTTP checks only; no login, browser or ranking claims.
user-invocable: true
disable-model-invocation: true
argument-hint: "[--manifest <file>] [--json] [--out <file>] [--max-requests-per-host <1..5>]"
model: inherit
---

# Public Audit

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in commands.

Measure public technical discoverability of a user-configured site (stage O of #2108; stage L stays open). Read [soul.md](soul.md) before execution and [rubric-v1.md](rubric-v1.md) when interpreting results.

## Input and execution

Use the selected manifest or default `.orchestrator/public-audit.md`. <!-- path-check: example -->
Read [references/manifest.md](references/manifest.md) to prepare or fix input. If absent, draft an example from the user's known site and page types and obtain missing required values first. Never guess domains, crawl to discover pages, or infer IndexNow keys.

Run `scripts/lib/public-audit/cli.mjs` from the audited project: <!-- path-check: planned #2108 -->

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/public-audit/cli.mjs" --manifest <file> --json
```

Flags: omit `--json` for readable text; `--out <file>` writes only that path; `--max-requests-per-host` accepts `1..5` (default `5` per normalized hostname, never higher); `--help` prints usage without reading a manifest or making requests.

Keep configured homepage/schema and explicitly listed localized llms requests ahead of other page types and auxiliary resources. Redirects, failed requests, and changed User-Agent share the host budget. Treat budget exhaustion as an expected incomplete result — never rerun or raise limits.

## Interpretation and delivery

Read [references/measurement-contract.md](references/measurement-contract.md) for state, provenance, and parser limits. Separate error findings, opportunities, successful observations, and incomplete observations. Preserve URLs, timestamps, page types, reasons, and source refs. Label sitemap counts as observed subsets when `complete` is false; a missing request is never zero or success.

Exit codes: `0` complete without error findings (opportunities allowed), `1` error findings, `2` invalid input/output, `3` incomplete without error findings (exit `1` can coexist with incomplete observations). JSON stdout holds JSON only; diagnostics go to stderr.

A crawler User-Agent GET proves only that response — never crawler identity, indexing, or AI recommendation. Never fetch shipped crawler source URLs.

## Boundaries

Use the shared Node HTTP(S) transport with public DNS validation pinned on every connection and redirect (allowed hosts never permit private destinations). Never use browser automation, global fetch, login, cookies, auth headers, paid APIs, model calls, or env-file reads. Report findings only: no site edits, issue creation, live campaigns, broader scanning, account connections, ranking/indexation/rich-result claims, stage L, auto sitemap bootstrap, run comparisons, or metric ledgers.
