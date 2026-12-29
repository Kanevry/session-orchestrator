# Session Start — Sub-File Reference

Moved out of `skills/session-start/SKILL.md` (#2402) so that file stays under Pi's 51,200-byte read limit. Every path below is relative to `skills/session-start/`, and each one is also named inline at its phase in `SKILL.md`.

## Sub-File Reference

| File | Purpose |
|------|---------|
| `soul.md` | Identity and communication principles |
| `references/operations-contract.md` | Explicit time-bounded operations route: preflight, authorization, native execution, evidence and close-out |
| (inline) Phase 1.05 | Skill-Invocation Self-Report (#1199) — mirrors session-end Phase 0.6 |
| `references/phase-1-1-dispatcher-autonomy-capture.md` | Phase 1.1 full procedural body — one-time-per-repo dispatcher-autonomy capture; committed-block presence guard (`isDispatcherAutonomyBlockPresent`), the AUQ definition from `scripts/lib/config/dispatcher-autonomy-capture.mjs`, and the `writeDispatcherAutonomyBlock` write |
| `references/phase-1-2-session-lock.md` | Phases 1.2 + 1.2.1 full procedural bodies — Worktree promotion of Phase 0.5 (`enterWorktree()` parameters, result, failure); Session Lock Acquire: `acquire()` call, active/stale/cross-host AUQ flows, `forceAcquire()` on user consent, deviation note wiring; plus Phase 1.2.1 Peer-Guard (`findPeers` STATE.md surface, Worktree-Promotion AUQ, SOFT-GATE + fail-open) |
| `references/phase-1-5-session-continuity.md` | Phase 1.5 full procedural body — STATE.md branch-staleness check, the `active`/`paused`/`completed` status branches, Recommendations Banner (Epic #271 Phase A), Idle Reset (preserves `## What Not To Retry`), Snapshot Recovery (#196), Current-Task Banner (#184); every surfaced record wrapped in the #621 HISTORICAL guard |
| `references/phase-1-7-vault-status-board.md` | Phase 1.7 full procedural body — Vault Live-Status Board (#674/#716): `sweepBoard()` from `scripts/lib/vault-status/board-writer.mjs`; gated on `vault-integration.enabled: true`; marks this repo `in-progress` + host-wide staleness sweep via `enumerateCandidates()` (`scripts/lib/dispatcher/enumerate.mjs`), so a crashed session in ANY repo renders `force-closed` from any repo's session-start; generator-marked + idempotent; never touches `_overview.md`; non-blocking (falls back to single-repo `mirrorBoard()` on enumeration failure) |
| `presentation-format.md` | Phase 8 output templates and AskUserQuestion examples |
| `phase-2-5-docs-planning.md` | Phase 2.5 full procedural body — docs-orchestrator config, audience detection, AUQ confirmation, result block emission, non-overlap rules |
| (inline) Phase 2.6 | Steering docs gate + load — reads `.orchestrator/steering/{product,tech,structure}.md`; silent no-op when directory absent |
| `references/phase-2-7-portfolio-snapshot.md` | Phase 2.7 full procedural body — GitLab Portfolio Snapshot: dry-run aggregation banner; gated on `gitlab-portfolio.enabled: true` + `vault-integration.enabled: true`; dispatches `scripts/lib/gitlab-portfolio/cli.mjs --dry-run`; 8s timeout; never blocks session-start |
| [`references/phase-4-ssot-environment-check.md`](phase-4-ssot-environment-check.md) | Phase 4 checks SSOT freshness, Baseline quality commands, Pencil and plugin freshness. Read the banner reference through sessions-integrity, then continue with the next file. |
| [`references/phase-4-banner-details.md`](phase-4-banner-details.md) | Phase 4 continues from owner-config through instruction-file. Read before Phase 4.5. |
| `phase-4-5-resource-health.md` | Phase 4.5 full procedural body — resource probe, adaptive thresholds table, AUQ presentation, session-plan cap handoff |
| `references/phase-6-5-forced-reads.md` | Phases 6.5.1 + 6.5.2 full procedural bodies — the two forced-read STATE.md continuity slots: `## What Not To Retry` (`readWhatNotToRetry`, #623) and `## Open Questions` (`readOpenQuestions`, #772), both rendered unconditionally and wrapped via `wrapHistorical` from `scripts/lib/historical-guard.mjs` |
| `references/phase-6-6-project-intelligence.md` | Phase 6.6 full procedural body — active-learnings surface from `.orchestrator/metrics/learnings.jsonl`, cap+rank via `learnings-surface-top-n`, grouping by type, and the Surface health block |
| `references/phase-6-6-1-vault-pointers.md` | Phase 6.6.1 full procedural body — Vault Pointers (#2169): topic from the invocation or the top candidate issues, one `scripts/print-vault-pointers.mjs` run (≤5 pointers, ≤600 chars, 5 s limit, silent on any failure), the candidates-only usage rules, and the `orchestrator.vault.pointers_shown` event; gated on `vault-integration.briefing-search: true` |
| `references/phase-6-7-memory-banner-telemetry-consent.md` | Phase 6.7 full procedural body — Memory Banner: `renderMemoryBanner` from `scripts/lib/memory-banner.mjs` (#505); silent no-op when `memory.banner.enabled: false` or `persistence: false` |
| `references/phase-6-7-memory-banner-telemetry-consent.md` § Phase 6.8 | Phase 6.8 full procedural body — Telemetry Consent (one-time, #845): `resolveConsent()` from `scripts/lib/telemetry/consent.mjs` decides `prompt`; when true, ONE consent-neutral `AskUserQuestion` (no `(Recommended)` on either option) → `grantConsent()`/`denyConsent()`; silent no-op when `persistence: false`, headless/CI, already-decided, fleet-enabled (`owner.yaml telemetry.enabled`), or env-overridden (`SO_TELEMETRY_DISABLED=1`/`DO_NOT_TRACK`); host-local one-time guarantee via `~/.config/session-orchestrator/telemetry.json` |
| `references/quality-sweep.md` | Phase 7 step 9 full procedure — quality sweep of the housekeeping loop (#2391) |
| `phase-7-1-premise-check.md` | Phase 7.1 full procedural body — claim extraction, one-grep-per-claim verification, verdict table, emission block format |
| `phase-7-5-mode-selector.md` | Phase 7.5 full procedural body — buildLiveSignals, selectMode invocation, banner rendering, AUQ ordering protocol, graceful no-op rules, accuracy learning write |
| `phase-8-5-express-path.md` | Phase 8.5 full procedural body — activation conditions, banner, coordinator-direct execution, STATE.md logging, condition examples table |
