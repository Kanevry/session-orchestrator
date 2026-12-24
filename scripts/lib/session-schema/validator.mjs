/**
 * session-schema/validator.mjs — ValidationError class + validateSession.
 *
 * Extracted from scripts/lib/session-schema.mjs (W1A3 split).
 * Imports: constants.mjs (leaf). No imports from siblings (normalizer,
 * timestamps, aliases) or parent barrel.
 *
 * Exports: ValidationError, validateSession
 * Module-private: isPlainObject, _validateSchemaVersion,
 *   _validateRequiredFields, _validateSessionId, _validateSessionType,
 *   _validateTimestamps, _validateWaves, _validateAgentSummary,
 *   _validateOptionalFields
 */

import {
  CURRENT_SESSION_SCHEMA_VERSION,
  VALID_SESSION_TYPES,
  REQUIRED_FIELDS,
  AGENT_SUMMARY_FIELDS,
  OUTCOME_SOURCES,
  OUTCOME_OBSERVED_VALUES,
} from './constants.mjs';

// ---------------------------------------------------------------------------
// Module-private enums + regex
// ---------------------------------------------------------------------------

/** Valid values for the optional `expected_cost_tier` field (ADR-364). */
const EXPECTED_COST_TIERS = Object.freeze(['quick', 'standard', 'deep']);

/**
 * Valid values for the optional `cost_basis` field (#1470 Pkt 4). Must contain
 * `COST_BASIS` from scripts/lib/telemetry/pricing.mjs — the value emit-session
 * writes beside `total_cost_usd`. There is deliberately no payment value: no
 * writer can see what was actually billed.
 */
const COST_BASES = Object.freeze(['api-list-equivalent']);

/** `pricing_table_date` (#1470 Pkt 6): a calendar date, `YYYY-MM-DD`. */
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** #1603: namespace/project#issue, allowing nested groups and ASCII path segments.
 * The final assertion requires the actual end of input, including after newlines.
 */
const QUALIFIED_ISSUE_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?\/)+[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?#[1-9][0-9]*(?![\s\S])/;

/**
 * Valid values for the optional `status` field (Epic #724 C1).
 * `completed`  — record written by a normal /close flow.
 * `abandoned`  — stub backfilled by the SessionEnd hook because the session
 *                terminated without running /close.
 * `unresolved` — the HONEST label for that same stub: "never reached /close" is
 *                observed, but "abandoned" is an interpretation of it (a session
 *                may have finished its work and merely skipped /close, or been
 *                killed). GitLab #1234, added 2026-09-06.
 * `closed-without-plan` — the session ran `/close`, but the pre-check found no
 *                own plan to close (`close_reason` names the verdict: `foreign`,
 *                `no-state`, …), so session-end never ran. Written only for the
 *                closing session itself by
 *                `scripts/lib/session-end/close-without-plan.mjs` (#1762). It
 *                carries no wave data; it is not `completed`, so a later own
 *                plan under the same id is not read as `already-finalized`.
 *
 * CEILING (BV-004) — `unresolved` currently has NO writer, and the emitter must
 * not adopt it yet. Six EXECUTABLE phantom-stub filters key on the literal
 * `abandoned` and none is inside this change's file scope, so flipping the
 * emitter today would make every new stub invisible to all of them and re-open
 * the #834 phantom-in-signal class fleet-wide. Census measured 2026-09-06 via
 * `rg -n "status\s*(!==|===|!=|==)\s*[\"']abandoned[\"']" scripts hooks --glob '!*.test.mjs'`:
 *   scripts/lib/session-schema/filters.mjs:56  (isRealSession — the shared helper,
 *       imported by sessions-staleness-banner, auto-dream, dialectic-deriver,
 *       harness-audit/categories/category4, evolve/autopilot-effectiveness)
 *   scripts/lib/sessions-canonical.mjs:149,172
 *   scripts/lib/eval/session-resolve.mjs:79
 *   scripts/mcp-server.sh:195
 *   scripts/compute-grounding-injection.sh:74
 * Re-measured 2026-10-23 @ 311d3840 with the same `rg` (widened to
 * `abandoned|closed-without-plan`): five sites — session-schema/filters.mjs:61,
 * sessions-canonical.mjs:162,304, eval/session-resolve.mjs:88,
 * compute-grounding-injection.sh:75 (`rg -c "abandoned|status"
 * scripts/mcp-server.sh` → no match; that script no longer filters on status).
 * REVISIT TRIGGER: once those sites route through one predicate that accepts both
 * `abandoned` and `unresolved`, switch `synthesizeRecord()` in
 * `scripts/lib/session-close-backfill.mjs` to emit `unresolved` for inferred
 * records — a one-line change, which is exactly why this value lands now.
 */
const SESSION_STATUS = Object.freeze(['completed', 'abandoned', 'unresolved', 'closed-without-plan']);

/**
 * Canonical ISO-8601 UTC timestamp regex — accepts `YYYY-MM-DDTHH:MM:SSZ`
 * and `YYYY-MM-DDTHH:MM:SS.SSSZ` (exactly 3 fractional digits).
 *
 * Issue #540 defense-in-depth layer (b): block malformed timestamp strings
 * that `Date.parse` accepts as NaN OR (worse) accepts as valid but
 * non-canonical (e.g. `.3NZ`, `.3Z`, `.300000Z`). The strict regex closes
 * the gap left by `Date.parse` alone, which returned NaN for `.3NZ` in some
 * inputs and silently coerced others.
 */
const ISO_8601_UTC_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

// ---------------------------------------------------------------------------
// Error class
// ---------------------------------------------------------------------------

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

// ---------------------------------------------------------------------------
// Internal helper
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ---------------------------------------------------------------------------
// Sub-validators (module-private)
// ---------------------------------------------------------------------------
//
// Each helper throws ValidationError on the first violation it detects,
// preserving the original error message + ordering of the monolithic
// validateSession() body. Helpers are intentionally not exported; the
// public contract is validateSession() alone.

/**
 * Validate session entry's schema_version field.
 *
 * Accepted versions: 0 (legacy / pre-versioning), 1 (pre-#372 writes),
 * 2 (current writes per CURRENT_SESSION_SCHEMA_VERSION, bumped via #372),
 * 3 (ADR-364 follow-ups, commit eb820ca).
 *
 * Additive contract: as the schema evolves, older historical entries must remain readable.
 * #576 expanded this from `0 | 1` to `0 | 1 | 2 | 3` after discovering schema_version=3 entries
 * in production data (.orchestrator/metrics/sessions.jsonl line 11, session main-2026-05-24-0510-housekeeping).
 * #372 bumped CURRENT_SESSION_SCHEMA_VERSION from 1 to 2 — the accepted set here was already
 * wide enough (#576), so no change to ACCEPTED_VERSIONS was required for the bump itself.
 *
 * Cross-references:
 * - Issue: #576, #372
 * - Constant: CURRENT_SESSION_SCHEMA_VERSION in ./constants.mjs (current=2; bump when adding fields)
 * - PRD: docs/prd/<future-schema-evolution> when v4 is introduced
 *
 * @throws {ValidationError} when schema_version is set but not in [0, 1, 2, 3]
 */
function _validateSchemaVersion(entry) {
  if ('schema_version' in entry && entry.schema_version !== undefined) {
    const ACCEPTED_VERSIONS = [0, 1, 2, 3];
    if (!ACCEPTED_VERSIONS.includes(entry.schema_version)) {
      throw new ValidationError(
        `schema_version must be one of [0 (legacy), 1, 2, 3], got: ${entry.schema_version}`
      );
    }
  }
}

/**
 * Required-field gate for the WRITE path.
 *
 * #964 — the predicate is KEY PRESENCE (`field in entry`), deliberately NOT
 * value presence. An explicit `{ total_waves: null }` passes here and is then
 * rejected by the typed sub-validator below with a message that names the type
 * violation, which is the more useful diagnostic. The vault-mirror renderers
 * use the OTHER predicate (`entry[field] === null || undefined`) because a null
 * value is unrenderable even though it is well-formed. The two predicates agree
 * on every live record but are not the same test — do not "unify" them without
 * deciding which failure each side is supposed to report.
 *
 * The renderers' field LISTS are likewise a separate, strictly stronger
 * contract; the superset relationship between them is enforced mechanically in
 * tests/lib/vault-mirror/render-sessions.test.mjs, not by prose here.
 */
function _validateRequiredFields(entry) {
  for (const field of REQUIRED_FIELDS) {
    if (!(field in entry)) {
      throw new ValidationError(`session missing required field: ${field}`);
    }
  }
}

function _validateSessionId(entry) {
  if (typeof entry.session_id !== 'string' || entry.session_id.length === 0) {
    throw new ValidationError('session_id must be a non-empty string');
  }
}

function _validateSessionType(entry) {
  if (!VALID_SESSION_TYPES.includes(entry.session_type)) {
    throw new ValidationError(
      `session_type must be one of ${VALID_SESSION_TYPES.join('|')}, got: ${entry.session_type}`
    );
  }
}

function _validateTimestamps(entry) {
  if (typeof entry.started_at !== 'string') {
    throw new ValidationError('started_at must be an ISO timestamp string');
  }
  const startedMs = Date.parse(entry.started_at);
  if (Number.isNaN(startedMs)) {
    throw new ValidationError(`started_at is not a parsable timestamp: ${entry.started_at}`);
  }
  // Issue #540 defense-in-depth layer (b): strict canonical ISO-8601 UTC
  // format guard. `Date.parse` alone accepted malformed inputs like `.3NZ`
  // as NaN, but the failure mode is the same as a non-canonical accepted
  // shape. Require explicit `YYYY-MM-DDTHH:MM:SS[.SSS]Z`.
  if (!ISO_8601_UTC_MS_RE.test(entry.started_at)) {
    throw new ValidationError(
      `started_at must match ISO-8601 UTC ms format (YYYY-MM-DDTHH:MM:SS[.SSS]Z), got: ${entry.started_at}`
    );
  }
  // Date.parse normalizes impossible calendar dates; compare without mutating the record.
  const startedCanonical = entry.started_at.includes('.')
    ? entry.started_at : entry.started_at.replace(/Z$/, '.000Z');
  if (new Date(startedMs).toISOString() !== startedCanonical) {
    throw new ValidationError(`started_at must be a valid calendar timestamp, got: ${entry.started_at}`);
  }
  if (typeof entry.completed_at !== 'string') {
    throw new ValidationError('completed_at must be an ISO timestamp string');
  }
  const completedMs = Date.parse(entry.completed_at);
  if (Number.isNaN(completedMs)) {
    throw new ValidationError(`completed_at is not a parsable timestamp: ${entry.completed_at}`);
  }
  if (!ISO_8601_UTC_MS_RE.test(entry.completed_at)) {
    throw new ValidationError(
      `completed_at must match ISO-8601 UTC ms format (YYYY-MM-DDTHH:MM:SS[.SSS]Z), got: ${entry.completed_at}`
    );
  }
  // Date.parse normalizes impossible calendar dates; compare without mutating the record.
  const completedCanonical = entry.completed_at.includes('.')
    ? entry.completed_at : entry.completed_at.replace(/Z$/, '.000Z');
  if (new Date(completedMs).toISOString() !== completedCanonical) {
    throw new ValidationError(`completed_at must be a valid calendar timestamp, got: ${entry.completed_at}`);
  }
  if (completedMs < startedMs) {
    throw new ValidationError(
      `completed_at (${entry.completed_at}) must be >= started_at (${entry.started_at})`
    );
  }
}

function _validateWaves(entry) {
  // total_waves — non-negative number.
  if (typeof entry.total_waves !== 'number' || entry.total_waves < 0) {
    throw new ValidationError(
      `total_waves must be a non-negative number, got: ${entry.total_waves}`
    );
  }

  // waves — array, entries shape-checked.
  if (!Array.isArray(entry.waves)) {
    throw new ValidationError(`waves must be an array, got: ${typeof entry.waves}`);
  }
  for (let i = 0; i < entry.waves.length; i++) {
    const w = entry.waves[i];
    if (!isPlainObject(w)) {
      throw new ValidationError(`waves[${i}] must be an object`);
    }
    if (typeof w.wave !== 'number' || w.wave < 1) {
      throw new ValidationError(`waves[${i}].wave must be a number >= 1, got: ${w.wave}`);
    }
    if (typeof w.role !== 'string' || w.role.length === 0) {
      throw new ValidationError(`waves[${i}].role must be a non-empty string`);
    }
  }
}

function _validateAgentSummary(entry) {
  if (!isPlainObject(entry.agent_summary)) {
    throw new ValidationError('agent_summary must be an object');
  }
  for (const f of AGENT_SUMMARY_FIELDS) {
    if (!(f in entry.agent_summary)) {
      throw new ValidationError(`agent_summary missing required field: ${f}`);
    }
    const v = entry.agent_summary[f];
    if (typeof v !== 'number' || v < 0) {
      throw new ValidationError(`agent_summary.${f} must be a non-negative number, got: ${v}`);
    }
  }

  // total_agents / total_files_changed — non-negative numbers.
  if (typeof entry.total_agents !== 'number' || entry.total_agents < 0) {
    throw new ValidationError(
      `total_agents must be a non-negative number, got: ${entry.total_agents}`
    );
  }
  if (typeof entry.total_files_changed !== 'number' || entry.total_files_changed < 0) {
    throw new ValidationError(
      `total_files_changed must be a non-negative number, got: ${entry.total_files_changed}`
    );
  }
}

function _validateOptionalFields(entry) {
  if (entry.breadth !== undefined && entry.breadth !== null) {
    if (!isPlainObject(entry.breadth)) throw new ValidationError('breadth must be an object or null');
    const { max_concurrent_subagents: peak, subagent_time_share: share,
      coordinator_peak_context_k: context, sources } = entry.breadth;
    if (peak !== undefined && peak !== null && (!Number.isInteger(peak) || peak < 0)) {
      throw new ValidationError('breadth.max_concurrent_subagents must be a non-negative integer or null');
    }
    if (share !== undefined && share !== null && (!Number.isFinite(share) || share < 0 || share > 1)) {
      throw new ValidationError('breadth.subagent_time_share must be between 0 and 1 or null');
    }
    if (context !== undefined && context !== null && (!Number.isFinite(context) || context < 0)) {
      throw new ValidationError('breadth.coordinator_peak_context_k must be non-negative or null');
    }
    if (sources !== undefined && (!Array.isArray(sources) || sources.some((s) => typeof s !== 'string'))) {
      throw new ValidationError('breadth.sources must be an array of source names');
    }
  }

  if (entry.effectiveness !== undefined && entry.effectiveness !== null) {
    if (!isPlainObject(entry.effectiveness)) {
      throw new ValidationError('effectiveness must be an object or null');
    }
  }
  if (entry.discovery_stats !== undefined && entry.discovery_stats !== null) {
    if (!isPlainObject(entry.discovery_stats)) {
      throw new ValidationError('discovery_stats must be an object or null');
    }
  }
  if (entry.review_stats !== undefined && entry.review_stats !== null) {
    if (!isPlainObject(entry.review_stats)) {
      throw new ValidationError('review_stats must be an object or null');
    }
  }
  if (entry.platform !== undefined && entry.platform !== null) {
    if (typeof entry.platform !== 'string') {
      throw new ValidationError('platform must be a string or null');
    }
  }
  if (entry.branch !== undefined && entry.branch !== null) {
    if (typeof entry.branch !== 'string') {
      throw new ValidationError('branch must be a string or null');
    }
  }
  if (entry.base_branch !== undefined && entry.base_branch !== null) {
    if (typeof entry.base_branch !== 'string') {
      throw new ValidationError('base_branch must be a string or null');
    }
  }
  if (entry.notes !== undefined && entry.notes !== null) {
    if (typeof entry.notes !== 'string') {
      throw new ValidationError('notes must be a string or null');
    }
  }
  if (entry.duration_seconds !== undefined && entry.duration_seconds !== null) {
    if (typeof entry.duration_seconds !== 'number' || entry.duration_seconds < 0) {
      throw new ValidationError(
        `duration_seconds must be a non-negative number or null, got: ${entry.duration_seconds}`
      );
    }
  }
  if (entry.issues_closed !== undefined) {
    if (
      !Array.isArray(entry.issues_closed) ||
      entry.issues_closed.some((n) => typeof n !== 'number')
    ) {
      throw new ValidationError('issues_closed must be an array of numbers');
    }
  }
  if (entry.issues_created !== undefined) {
    if (!Array.isArray(entry.issues_created)) {
      throw new ValidationError('issues_created must be an array of numbers or qualified references group/repo#n');
    }
    entry.issues_created.forEach((issue, index) => {
      if (typeof issue !== 'number' &&
          !(typeof issue === 'string' && QUALIFIED_ISSUE_RE.test(issue))) {
        throw new ValidationError(
          `issues_created[${index}] must be a number or qualified reference group/repo#n`
        );
      }
    });
  }

  // ADR-364 optional additive fields — remote-agent substrate thin-slice.
  // All are nullable; null is treated as "not provided" and passes without
  // further checks. Only non-null present values are type/range validated.

  if (entry.agent_identity !== undefined && entry.agent_identity !== null) {
    if (typeof entry.agent_identity !== 'string' || entry.agent_identity.length === 0) {
      throw new ValidationError('agent_identity must be a non-empty string or null');
    }
  }
  if (entry.worktree_path !== undefined && entry.worktree_path !== null) {
    if (typeof entry.worktree_path !== 'string' || entry.worktree_path.length === 0) {
      throw new ValidationError('worktree_path must be a non-empty string or null');
    }
  }
  if (entry.parent_run_id !== undefined && entry.parent_run_id !== null) {
    if (typeof entry.parent_run_id !== 'string' || entry.parent_run_id.length === 0) {
      throw new ValidationError('parent_run_id must be a non-empty string or null');
    }
  }
  if (entry.lease_acquired_at !== undefined && entry.lease_acquired_at !== null) {
    if (typeof entry.lease_acquired_at !== 'string') {
      throw new ValidationError('lease_acquired_at must be an ISO 8601 timestamp string or null');
    }
    if (Number.isNaN(Date.parse(entry.lease_acquired_at))) {
      throw new ValidationError(
        `lease_acquired_at is not a parsable timestamp: ${entry.lease_acquired_at}`
      );
    }
    // Issue #540 defense-in-depth layer (b): strict canonical guard for the
    // ADR-364 optional lease timestamp. Matches the `started_at` / `completed_at`
    // policy enforced above.
    if (!ISO_8601_UTC_MS_RE.test(entry.lease_acquired_at)) {
      throw new ValidationError(
        `lease_acquired_at must match ISO-8601 UTC ms format (YYYY-MM-DDTHH:MM:SS[.SSS]Z), got: ${entry.lease_acquired_at}`
      );
    }
  }
  if (entry.lease_ttl_seconds !== undefined && entry.lease_ttl_seconds !== null) {
    if (!Number.isFinite(entry.lease_ttl_seconds) || entry.lease_ttl_seconds < 0) {
      throw new ValidationError(
        `lease_ttl_seconds must be a non-negative finite number or null, got: ${entry.lease_ttl_seconds}`
      );
    }
  }
  if (entry.expected_cost_tier !== undefined && entry.expected_cost_tier !== null) {
    if (!EXPECTED_COST_TIERS.includes(entry.expected_cost_tier)) {
      throw new ValidationError(
        `expected_cost_tier must be one of ${EXPECTED_COST_TIERS.join('|')} or null, got: ${entry.expected_cost_tier}`
      );
    }
  }

  // Epic #644 — session-level token rollup fields (additive, v1-compatible).
  // total_token_input / total_token_output: non-negative finite number or null.
  // Number.isFinite rejects NaN/Infinity (mirrors lease_ttl_seconds above) — a typeof-only
  // guard let NaN through because NaN < 0 is false (W4 session-review WARN, #644).
  if (entry.total_token_input !== undefined && entry.total_token_input !== null) {
    if (!Number.isFinite(entry.total_token_input) || entry.total_token_input < 0) {
      throw new ValidationError(
        `total_token_input must be a non-negative finite number or null, got: ${entry.total_token_input}`
      );
    }
  }
  if (entry.total_token_output !== undefined && entry.total_token_output !== null) {
    if (!Number.isFinite(entry.total_token_output) || entry.total_token_output < 0) {
      throw new ValidationError(
        `total_token_output must be a non-negative finite number or null, got: ${entry.total_token_output}`
      );
    }
  }
  // #1244 — cache buckets, cost estimate and the token-contract marker.
  // Same non-negative-finite-or-null contract as the two totals above;
  // total_cost_usd is fractional; null means "cost unknown" — at least one
  // subagent record could not be priced (#1475: unknown model, no model, or no
  // tokens; see cost_records_* below) — never 0.
  for (const field of [
    'total_token_input_uncached',
    'total_token_cache_read',
    'total_token_cache_creation',
    'total_cost_usd',
    'coordinator_cost_usd',
    'overhead_cost_usd',
    '_token_schema',
  ]) {
    const value = entry[field];
    if (value !== undefined && value !== null) {
      if (!Number.isFinite(value) || value < 0) {
        throw new ValidationError(
          `${field} must be a non-negative finite number or null, got: ${value}`
        );
      }
    }
  }

  // #2436 — the overhead is a share of the subagent cost; a reason explains a missing cost.
  if (
    Number.isFinite(entry.overhead_cost_usd) &&
    Number.isFinite(entry.total_cost_usd) &&
    entry.overhead_cost_usd > entry.total_cost_usd
  ) {
    throw new ValidationError(
      `overhead_cost_usd must not exceed total_cost_usd, got: ` +
        `${entry.overhead_cost_usd} > ${entry.total_cost_usd}`
    );
  }
  if (entry.coordinator_cost_reason !== undefined && entry.coordinator_cost_reason !== null) {
    if (typeof entry.coordinator_cost_reason !== 'string' || entry.coordinator_cost_reason.length === 0) {
      throw new ValidationError('coordinator_cost_reason must be a non-empty string or null');
    }
  }

  // subagents_with_tokens: non-negative integer (never null — it is always a count, defaulting to 0).
  if (entry.subagents_with_tokens !== undefined && entry.subagents_with_tokens !== null) {
    if (
      typeof entry.subagents_with_tokens !== 'number' ||
      !Number.isInteger(entry.subagents_with_tokens) ||
      entry.subagents_with_tokens < 0
    ) {
      throw new ValidationError(
        `subagents_with_tokens must be a non-negative integer, got: ${entry.subagents_with_tokens}`
      );
    }
  }

  // #1436 — the session-level token total and the rollup's record count, merged
  // by emit-session from subagents.jsonl. Same contract as subagents_with_tokens:
  // a non-negative integer, null/absent = not measured. Before this, neither was
  // checked and `total_tokens: "abc"` validated — the field the autopilot token
  // budget reads. #1475 adds the rollup's cost-coverage counters under the same
  // contract, plus the one relation between them: priced never exceeds total.
  for (const field of ['total_tokens', 'matched_records', 'cost_records_priced', 'cost_records_total']) {
    const value = entry[field];
    if (value !== undefined && value !== null) {
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new ValidationError(`${field} must be a non-negative integer, got: ${value}`);
      }
    }
  }
  if (
    Number.isInteger(entry.cost_records_priced) &&
    Number.isInteger(entry.cost_records_total) &&
    entry.cost_records_priced > entry.cost_records_total
  ) {
    throw new ValidationError(
      `cost_records_priced must not exceed cost_records_total, got: ` +
        `${entry.cost_records_priced} > ${entry.cost_records_total}`
    );
  }

  // #1470 Pkt 4/6 — what the cost figure is and which price table produced it.
  if (entry.cost_basis !== undefined && entry.cost_basis !== null) {
    if (!COST_BASES.includes(entry.cost_basis)) {
      throw new ValidationError(
        `cost_basis must be one of ${COST_BASES.join('|')} or null, got: ${entry.cost_basis}`
      );
    }
  }
  if (entry.pricing_table_date !== undefined && entry.pricing_table_date !== null) {
    if (
      typeof entry.pricing_table_date !== 'string' ||
      !ISO_DATE_RE.test(entry.pricing_table_date) ||
      // Round-trip, not Date.parse alone: V8 rolls 2026-02-30 over to March.
      Number.isNaN(Date.parse(`${entry.pricing_table_date}T00:00:00Z`)) ||
      new Date(`${entry.pricing_table_date}T00:00:00Z`).toISOString().slice(0, 10) !== entry.pricing_table_date
    ) {
      throw new ValidationError(
        `pricing_table_date must be an ISO date (YYYY-MM-DD) or null, got: ${entry.pricing_table_date}`
      );
    }
  }

  // Epic #724 C1 — SessionEnd close-through backfill provenance fields.
  // All additive-optional; null/absent passes without further checks so that
  // pre-#724 records (and every normally-closed record) validate cleanly.
  if (entry.status !== undefined && entry.status !== null) {
    if (!SESSION_STATUS.includes(entry.status)) {
      throw new ValidationError(
        `status must be one of ${SESSION_STATUS.join('|')} or null, got: ${entry.status}`
      );
    }
  }
  // #1762 — the `/close` pre-check verdict beside `status: closed-without-plan`.
  if (entry.close_reason !== undefined && entry.close_reason !== null) {
    if (typeof entry.close_reason !== 'string' || entry.close_reason.length === 0) {
      throw new ValidationError('close_reason must be a non-empty string or null');
    }
  }
  if (entry._backfill_source !== undefined && entry._backfill_source !== null) {
    if (typeof entry._backfill_source !== 'string' || entry._backfill_source.length === 0) {
      throw new ValidationError('_backfill_source must be a non-empty string or null');
    }
  }
  if (entry._backfill_incomplete_fields !== undefined && entry._backfill_incomplete_fields !== null) {
    if (
      !Array.isArray(entry._backfill_incomplete_fields) ||
      entry._backfill_incomplete_fields.some((f) => typeof f !== 'string')
    ) {
      throw new ValidationError('_backfill_incomplete_fields must be an array of strings or null');
    }
  }
  if (entry._session_type_inferred !== undefined && entry._session_type_inferred !== null) {
    if (typeof entry._session_type_inferred !== 'boolean') {
      throw new ValidationError('_session_type_inferred must be a boolean or null');
    }
  }
  if (entry._synthetic_session_id !== undefined && entry._synthetic_session_id !== null) {
    if (typeof entry._synthetic_session_id !== 'boolean') {
      throw new ValidationError('_synthetic_session_id must be a boolean or null');
    }
  }

  // Issue #773 — Handover-Alignment-Gate open-question telemetry (additive,
  // v1-compatible). Each field is a non-negative integer count surfaced by the
  // session-end Phase 1.65 gate: how many open questions were surfaced in the
  // triage AUQ (`_asked`), how many the operator answered (`_answered`), and how
  // many stayed unanswered / over-cap and roundtripped to the next session
  // (`_deferred`). Absent/null = the gate did not run or the session was not
  // measured (fail-open skip, headless, pre-#773 record) — never coerced to 0,
  // so "not measured" stays distinguishable from "zero questions". Same
  // non-negative-integer contract as subagents_with_tokens above.
  for (const field of ['open_questions_asked', 'open_questions_answered', 'open_questions_deferred']) {
    if (entry[field] !== undefined && entry[field] !== null) {
      if (
        typeof entry[field] !== 'number' ||
        !Number.isInteger(entry[field]) ||
        entry[field] < 0
      ) {
        throw new ValidationError(
          `${field} must be a non-negative integer, got: ${entry[field]}`
        );
      }
    }
  }

  // `express_path` — CANONICAL FORM IS BOOLEAN (`true` = the express path was
  // taken, `false` = it was offered and declined). Until now the field had no
  // arbiter at all: the ledger carried 20 booleans and 1 object
  // (`{activated, tasks, notes}`) and nothing in the schema knew the key, so
  // neither shape could be called wrong. See the rationale + the 2026-08-23
  // census in normalizer.mjs `_canonicalizeExpressPath`.
  //
  // The legacy `{activated: boolean, ...}` object is a BOUNDED read tolerance,
  // in the same spirit as `_validateSchemaVersion` accepting [0,1,2,3] while
  // only CURRENT_SESSION_SCHEMA_VERSION is ever written. It is bounded in two
  // ways: an object WITHOUT a boolean `activated` is refused (the tolerance
  // cannot grow into "any object"), and `normalizeSession` collapses the
  // legacy object to the canonical boolean on every read, so no consumer
  // downstream of the read path ever observes two shapes. Rejecting the legacy
  // object outright here would have cost exactly one historical record its
  // clean bill of health in `checkSessionsIntegrity` for zero benefit —
  // measured 2026-08-23: `validateSession` fails 0 of 271 records today.
  //
  // REVISIT TRIGGER: when no ledger record uses the object form any more, drop
  // the `isPlainObject` branch below and require a boolean outright.
  if (entry.express_path !== undefined && entry.express_path !== null) {
    const ep = entry.express_path;
    if (typeof ep !== 'boolean' && !(isPlainObject(ep) && typeof ep.activated === 'boolean')) {
      const shape = Array.isArray(ep) ? 'array' : typeof ep;
      throw new ValidationError(
        `express_path must be a boolean (canonical), null, or the legacy {activated: boolean} object, got: ${shape}`
      );
    }
  }

  // `session_profile` — optional wave-shape profile (PRD
  // docs/prd/2026-09-06-ultradeep-session-profile.md). Non-empty string or
  // null/absent; absent means "no profile" and is NOT coerced to a string.
  // Deliberately NOT validated against a closed set: unlike `session_type`,
  // no consumer branches on the value, so an unrecognised profile is a
  // readable record with an unknown shape rather than a silent mislabel.
  if (entry.session_profile !== undefined && entry.session_profile !== null) {
    if (typeof entry.session_profile !== 'string' || entry.session_profile.length === 0) {
      throw new ValidationError('session_profile must be a non-empty string or null');
    }
  }

  // `outcome` (#1824) — the goal behind the session's tasks. Optional; absent
  // or null = no outcome named, never coerced. When present it is all four
  // keys or rejected: a half object cannot be reported against.
  if (entry.outcome !== undefined && entry.outcome !== null) {
    const o = entry.outcome;
    if (
      !isPlainObject(o) ||
      typeof o.statement !== 'string' || o.statement.length === 0 ||
      typeof o.observable !== 'string' || o.observable.length === 0 ||
      !OUTCOME_SOURCES.includes(o.source) ||
      !OUTCOME_OBSERVED_VALUES.includes(o.observed)
    ) {
      throw new ValidationError(
        `outcome must be null or {statement, observable, source: ${OUTCOME_SOURCES.join('|')}, ` +
          `observed: ${OUTCOME_OBSERVED_VALUES.join('|')}}`
      );
    }
  }

  // `predictions` (#2291) — the plan's predictions marked at close. Optional;
  // absent or null = the plan carried none. A partial or non-summing object is
  // rejected: the hit rate is only readable when every prediction is accounted for.
  if (entry.predictions !== undefined && entry.predictions !== null) {
    const p = entry.predictions;
    const isCount = (n) => Number.isInteger(n) && n >= 0;
    if (
      !isPlainObject(p) ||
      ![p.made, p.hit, p.missed, p.unobserved].every(isCount) ||
      p.made === 0 ||
      p.hit + p.missed + p.unobserved !== p.made
    ) {
      throw new ValidationError(
        'predictions must be null or {made, hit, missed, unobserved} as integers >= 0 ' +
          'with made > 0 and hit + missed + unobserved === made'
      );
    }
  }

  // `_express_path_detail` — forensic sidecar written by `normalizeSession`
  // when it collapses a legacy object `express_path` onto its boolean. Holds
  // the pre-collapse object verbatim so the conversion stays reversible.
  // Same optional-object contract as `effectiveness` / `discovery_stats`.
  if (entry._express_path_detail !== undefined && entry._express_path_detail !== null) {
    if (!isPlainObject(entry._express_path_detail)) {
      throw new ValidationError('_express_path_detail must be an object or null');
    }
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Validate a session entry for writing. Throws ValidationError on any
 * required-field/type/range violation. Returns a NEW object (input is not
 * mutated) with `schema_version` stamped to CURRENT_SESSION_SCHEMA_VERSION
 * if absent. Does NOT apply SESSION_KEY_ALIASES — aliasing is the read-path
 * concern of normalizeSession.
 *
 * @param {object} entry
 * @returns {object} validated entry (new object)
 */
export function validateSession(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new ValidationError('session must be an object');
  }

  _validateSchemaVersion(entry);
  _validateRequiredFields(entry);
  _validateSessionId(entry);
  _validateSessionType(entry);
  _validateTimestamps(entry);
  _validateWaves(entry);
  _validateAgentSummary(entry);
  _validateOptionalFields(entry);

  // Return a NEW object — stamp schema_version if missing.
  return {
    ...entry,
    schema_version: entry.schema_version ?? CURRENT_SESSION_SCHEMA_VERSION,
  };
}
