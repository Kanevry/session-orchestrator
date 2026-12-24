/**
 * session-schema/constants.mjs — pure data constants for session schema.
 *
 * Extracted from scripts/lib/session-schema.mjs (W1A3 split).
 * Leaf module — no imports from siblings or parent.
 *
 * Exports: CURRENT_SESSION_SCHEMA_VERSION, SESSION_KEY_ALIASES,
 *          WAVE_KEY_ALIASES, VALID_SESSION_TYPES, VALID_SESSION_PROFILES,
 *          REQUIRED_FIELDS, AGENT_SUMMARY_FIELDS, OPTIONAL_FIELDS,
 *          OUTCOME_SOURCES, OUTCOME_OBSERVED_VALUES
 */

// ---------------------------------------------------------------------------
// Version
// ---------------------------------------------------------------------------

/**
 * Current session-record schema version. New writes are stamped with this
 * value by validateSession. Records read without `schema_version` are tagged
 * as 0 (pre-versioning legacy) by normalizeSession.
 *
 * Bumped 1 -> 2 via issue #372 (2026-07-02): gate evidence — 135/135
 * production entries in .orchestrator/metrics/sessions.jsonl validate
 * cleanly against the accepted-version set in validator.mjs. The bump is
 * additive-only; no required-field or shape change accompanies it.
 */
export const CURRENT_SESSION_SCHEMA_VERSION = 2;

// ---------------------------------------------------------------------------
// Key aliases (safe renames — no value transformation)
// ---------------------------------------------------------------------------

/**
 * Safe key aliases — same-shape renames only (no value transformation).
 * Applied by normalizeSession on read so legacy records can be consumed by
 * canonical-key consumers without rewriting the file.
 *
 * Identity is frozen so callers can do strict-equality checks on the object
 * reference across re-imports.
 */
export const SESSION_KEY_ALIASES = Object.freeze({
  type: 'session_type',
  mode: 'session_type',
  closed_issues: 'issues_closed',
  new_issues: 'issues_created',
  issues_filed: 'issues_created',
  issues_planned: 'planned_issues',
  files_changed: 'total_files_changed',
  // No `agents_total` alias (#1699): session-record-repair.mjs lets the agent_summary sum win over it
  // and flags a disagreement; an alias here would make normalize/migrate prefer agents_total instead.
  snapshots: 'snapshots_created',
  learnings: 'learnings_added',
  waves_total: 'total_waves',
  waves_completed: 'total_waves',
  head_ref: 'branch',
  isolation_override: 'isolation',
});

/**
 * Safe per-wave key aliases (legacy -> canonical) — the `waves[]` counterpart of
 * SESSION_KEY_ALIASES, same-shape renames only. Applied by normalizeWaveKeys
 * (normalizer.mjs) on read AND by scripts/emit-session.mjs on write (#1390 P1).
 *
 * The canonical spelling is `agent_count_*` (skills/session-end/
 * metrics-collection.md). The ledger carried 23 sessions in that spelling and
 * exactly one, `main-2026-09-18-session-1` (5 waves), in the de-underscored
 * `agents_*` spelling (measured 2026-09-19 @ 8f6ac022 over
 * .orchestrator/metrics/sessions.jsonl) — a consumer reading
 * `w.agent_count_completed` got `undefined` for every one of its waves.
 */
export const WAVE_KEY_ALIASES = Object.freeze({
  agents_planned: 'agent_count_planned',
  agents_started: 'agent_count_started',
  agents_completed: 'agent_count_completed',
});

// ---------------------------------------------------------------------------
// Enums / required field lists
// ---------------------------------------------------------------------------

/**
 * Closed set of valid session_type values.
 *
 * `unknown` (GitLab #1234, added 2026-09-06) is NOT a fourth session MODE — it is
 * the absence of a measurement, and it exists so a reconstructed record can say
 * so instead of guessing. Measured 2026-09-06 over the 90-day fleet corpus: all
 * 1.656 `abandoned` records carry `_session_type_inferred: true` + `total_waves: 0`
 * and NO organically written `abandoned` record exists anywhere — i.e. every one
 * of them was labelled `housekeeping` by `scripts/lib/session-close-backfill.mjs`
 * because the enum left it no alternative, and that guess is what produced the
 * fleet-wide "27 % close rate" figure (the real rate is 21,3 %).
 *
 * Only `synthesizeRecord()` in `scripts/lib/session-close-backfill.mjs` writes it,
 * and only for records it also flags `_session_type_inferred` + `_synthetic`.
 * A live session never becomes `unknown`: `/session` still resolves one of the
 * three modes, and `scripts/lib/wave-sizing.mjs` (which THROWS on a fourth value)
 * is only ever fed the live type, never a ledger record.
 *
 * Telemetry preserves this sentinel. A measured type outside the known
 * vocabulary goes to `other` instead (scripts/lib/telemetry/schema.mjs).
 */
export const VALID_SESSION_TYPES = Object.freeze(['feature', 'deep', 'housekeeping', 'unknown']);

/**
 * CLOSED set of valid `session_profile` values — the SSOT for this enum
 * (GitLab #1252). `scripts/lib/telemetry/schema.mjs` re-exports this constant
 * rather than defining a second literal; `server/ingest/validate.mjs`
 * `SESSION_PROFILES` is a deliberate MIRROR (the server tree must not import
 * from `scripts/`) held in lockstep by `tests/telemetry/parity.test.mjs`.
 *
 * A profile names a WAVE-SHAPE variant on top of an UNCHANGED `session_type`:
 * an ultradeep session is `session_type: "deep"` PLUS
 * `session_profile: "ultradeep"` — never `session_type: "ultradeep"`.
 * PRD: docs/prd/2026-09-06-ultradeep-session-profile.md. Writer:
 * `commands/session.md` § "Argument alias: ultradeep" → STATE.md frontmatter
 * `session-profile`; wave shape: `skills/session-plan/SKILL.md`.
 *
 * DELIBERATELY NOT A MEMBER of VALID_SESSION_TYPES above: that set is consumed
 * by `scripts/lib/telemetry/schema.mjs` (an unlisted type → 'other') and by
 * `scripts/lib/wave-sizing.mjs` (an unlisted type → TypeError), where a new
 * MODE would be MISLABELLED rather than rejected. That reasoning is unchanged
 * by the `unknown` member: `unknown` is the absence of a measurement, not a
 * mode, and nothing dispatches on it.
 *
 * WHY A WHITELIST AND NOT A REGEX: the value is copied from repo-authored
 * STATE.md frontmatter, i.e. it is the only usage-ping field whose VALUE is
 * free text. Two Wave-1 reviewers reproduced the leak end-to-end (2026-09-06):
 * `session-profile: client-acme-private-repo` travelled verbatim to the ingest
 * server's `raw_json`. A shape regex does not close it — that string already
 * passes any lowercase-and-hyphens pattern. Only an enumeration of names that
 * are public BY CONSTRUCTION does. Adding a profile therefore means a reviewed
 * edit HERE and in the server mirror.
 */
export const VALID_SESSION_PROFILES = Object.freeze(['ultradeep']);

/**
 * CLOSED set of `outcome.source` values (#1824) — where the session's outcome
 * statement came from. Read by `readOutcome` / `setOutcome`
 * (scripts/lib/state-md.mjs) and by the record validator.
 *   issue    — the chosen issues' text
 *   mvp      — MVP.md Success Metrics
 *   vault    — the repo's vault `context.md`
 *   operator — named by the operator in the Phase 8 Focus answer
 *   contract — an operations contract (`references/operations-contract.md`
 *              of session-start), which carries its own outcome
 */
export const OUTCOME_SOURCES = Object.freeze(['issue', 'mvp', 'vault', 'operator', 'contract']);

/**
 * CLOSED set of `outcome.observed` values on a session record (#1824).
 * `not-measured` is the default and NEVER means achieved; `observed` only when
 * the observable named in STATE.md was actually checked in this session.
 */
export const OUTCOME_OBSERVED_VALUES = Object.freeze([
  'observed',
  'not-observable-in-session',
  'not-measured',
]);

/**
 * Required fields for a schema_version=1 record. Validated by validateSession
 * before any write reaches disk.
 */
export const REQUIRED_FIELDS = Object.freeze([
  'session_id',
  'session_type',
  'started_at',
  'completed_at',
  'total_waves',
  'waves',
  'agent_summary',
  'total_agents',
  'total_files_changed',
]);

/**
 * Required numeric counters inside the agent_summary object. All must be
 * non-negative numbers.
 */
export const AGENT_SUMMARY_FIELDS = Object.freeze(['complete', 'partial', 'failed', 'spiral']);

/**
 * Optional fields — declared here so a field's status is STATED, never inferred
 * from the presence of an `if` in the validator. Seeded by the remote-agent
 * substrate (ADR-364 thin-slice) and grown additively since (#644, #724, #773,
 * #964). These are NOT in REQUIRED_FIELDS — older entries lacking them validate
 * cleanly. Validator: see `_validateOptionalFields` in validator.mjs.
 *
 * Exhaustive since #986: every optional key `validateSession` inspects is
 * declared here. tests/lib/session-schema/constants.test.mjs takes that census
 * from the validator itself (a Proxy records the keys it reads) and also pins
 * the declared-but-unchecked remainder (`session_start_ref`, `raw_session_id`,
 * `_repair_source`).
 */
export const OPTIONAL_FIELDS = Object.freeze([
  'agent_identity',
  'worktree_path',
  'parent_run_id',
  'lease_acquired_at',
  'lease_ttl_seconds',
  'expected_cost_tier',
  // Epic #644 — session-level token rollup fields (additive, v1-compatible).
  'total_token_input',
  'total_token_output',
  'subagents_with_tokens',
  // #1244 — cache buckets + cost estimate (additive, optional).
  'total_token_input_uncached',
  'total_token_cache_read',
  'total_token_cache_creation',
  'total_cost_usd',
  '_token_schema',
  // Epic #724 C1 — SessionEnd close-through backfill provenance fields.
  // `status` distinguishes normally-closed ('completed') from hook-backfilled
  // ('abandoned') records. The `_backfill_*` markers record how a stub was
  // synthesized when a session terminated without running /close. All are
  // additive-optional: pre-#724 records lacking them validate cleanly.
  'status',
  '_backfill_source',
  '_backfill_incomplete_fields',
  '_session_type_inferred',
  '_synthetic_session_id',
  // #1762 — the `/close` pre-check verdict (`foreign`, `no-state`, …) on a
  // `status: 'closed-without-plan'` record (session-end/close-without-plan.mjs).
  'close_reason',
  // #773 — Handover-Alignment-Gate telemetry (additive, v1-compatible).
  // Non-negative integers; absent = gate did not run / not measured.
  'open_questions_asked',
  'open_questions_answered',
  'open_questions_deferred',
  // #964 — `effectiveness` was shape-checked by `_validateOptionalFields` while
  // appearing in NEITHER list, so its status could only be inferred from an
  // `if`. It is OPTIONAL on the write path and stays that way: making it
  // required would retroactively invalidate the 10 existing records that lack
  // it, plus every `abandoned` stub the SessionEnd backfill (#724 C1) will ever
  // write. It is REQUIRED by the vault-mirror v1 renderer
  // (`RENDERABLE_SESSION_FIELDS_V1`, scripts/lib/vault-mirror/render-sessions.mjs)
  // — that is a strictly stronger, deliberately separate contract: "renderable
  // into a note a human reads" ⊃ "schema-valid". A record missing it is a clean
  // vault-mirror skip, NOT a malformed record.
  'effectiveness',
  // `session_profile` — a WAVE-SHAPE variant on top of an unchanged
  // `session_type`. Additive and optional on purpose: every historical record
  // lacking the field validates unchanged. Value set + the full rationale for
  // why it is NOT a VALID_SESSION_TYPES member: VALID_SESSION_PROFILES above.
  'session_profile',
  // #1339 P8 — HEAD sha at session start. Gives `/evolve analyze` an
  // attributable commit range instead of a time window that also catches
  // parallel sessions' commits. Absent = not measured. NOT guaranteed to be a
  // full sha: scripts/emit-session.mjs now writes only a full 40/64-hex sha or
  // an explicit `null` (a derived ref is adopted only in full form, and an
  // explicit short ref on the record is dropped with a WARN), but every record
  // before that derivation was hand-composed — 19 with a 40-char and 9 with a 7-char
  // value (measured 2026-09-19 @ 8f6ac022, jq over sessions.jsonl).
  // Consumers must accept a short sha or `null`, never assume a full one.
  'session_start_ref',
  // #1457 point 7 — four fields that were written and (two of them) shape-
  // checked while appearing in NEITHER list, the same "status only inferable
  // from an `if`" class as `effectiveness` above (#964). Each one has a live
  // writer:
  //   `total_tokens`, `matched_records` — merged from the #1436 subagents.jsonl
  //     rollup by scripts/emit-session.mjs (ROLLUP_KEYS) and produced by
  //     scripts/lib/session-token-rollup.mjs; validator.mjs checks both as
  //     non-negative integers.
  //   `raw_session_id` — the native harness uuid beside the semantic
  //     `session_id`, written by scripts/emit-session.mjs and by the SessionEnd
  //     backfill in scripts/lib/session-close-backfill.mjs.
  //   `_repair_source` — provenance marker every record repaired by
  //     scripts/lib/session-record-repair.mjs carries (#1443 F2), distinct from
  //     `_backfill_source`, which keeps the record's origin.
  'total_tokens',
  'matched_records',
  'raw_session_id',
  '_repair_source',
  // #1475 — how many of the session's cost-relevant subagent records were
  // priced, out of how many. Merged from the rollup by scripts/emit-session.mjs;
  // non-negative integers, priced ≤ total. `total_cost_usd` is omitted when
  // priced < total (some agent's cost is unknown) AND when total is 0 (nothing
  // to price — 1223 of 2093 ledger×session pairs, 31 fleet ledgers,
  // 2026-10-01), so the counters say which of the two it is.
  'cost_records_priced',
  'cost_records_total',
  // #1659 — `[{ tree, start_ref }]`: the work trees this session committed in,
  // from its own `orchestrator.session.work_tree` events. Written by
  // scripts/emit-session.mjs only when it adds something beyond
  // `session_start_ref` (≥2 trees, or one tree that is not the own checkout).
  // Shape (absolute `tree`, full hex `start_ref`) is enforced at that writer —
  // malformed entries are dropped with a WARN — not in validateSession().
  'session_work_trees',
  // #1470 Pkt 4/6 — what `total_cost_usd` is and which price table produced
  // the cost fields. Merged by scripts/emit-session.mjs from
  // scripts/lib/telemetry/pricing.mjs (`COST_BASIS`, `PRICING_TABLE_DATE`):
  // `cost_basis` only beside a written `total_cost_usd` or `coordinator_cost_usd`,
  // `pricing_table_date` beside the cost counters or `coordinator_cost_usd`. Absent on every record before #1470 — such a
  // cost is not thereby a verified payment either.
  'cost_basis',
  'pricing_table_date',
  // #2436 — `total_cost_usd` keeps its meaning: subagents only.
  // `coordinator_cost_usd` is the main session, priced from its own transcript;
  // null = tried and unknown, `coordinator_cost_reason` says why; absent = never
  // tried (older record, backfill, no own session ID). It is NOT inside
  // `total_cost_usd`. `overhead_cost_usd` IS inside it: the plugin's own agents.
  // Session cost = coordinator_cost_usd + total_cost_usd, only when both exist.
  'coordinator_cost_usd',
  'coordinator_cost_reason',
  'overhead_cost_usd',
  // #986 — shape-checked by `_validateOptionalFields` since before this list
  // existed, never declared until the census test made the gap visible.
  'discovery_stats',
  'review_stats',
  'platform',
  'branch',
  'base_branch',
  'notes',
  'duration_seconds',
  'issues_closed',
  'issues_created',
  // `express_path` (canonical boolean, legacy {activated} object tolerated) and
  // its forensic sidecar `_express_path_detail` written by `normalizeSession`.
  'express_path',
  '_express_path_detail',
  // #1824 — `{ statement, observable, source, observed }`: the goal behind the
  // session's tasks, derived by scripts/emit-session.mjs from the STATE.md
  // `outcome-*` frontmatter keys. Absent = the session named no outcome (every
  // record before #1824: 0 of 658 carried one, measured 2026-10-26 @ 6b6a1773).
  // Never coerced to an empty object; `observed` defaults to `not-measured`.
  'outcome',
  // #2291 — { made, hit, missed, unobserved }: the plan's predictions marked
  // against evidence at close. Absent = the plan carried none.
  'predictions',
  // #2164 — { max_concurrent_subagents, subagent_time_share, coordinator_peak_context_k, sources }.
  'breadth',
]);
