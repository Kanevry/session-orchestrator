/**
 * learnings/schema.mjs — schema, validators, and migration for learnings entries.
 *
 * Extracted from scripts/lib/learnings.mjs (issue #358 Q3 follow-up).
 * Pure leaf module — imports only stdlib. No imports from sibling modules
 * (io.mjs, filters.mjs) or parent (../learnings.mjs). This breaks the
 * circular-import topology flagged by Q3 architect review. ("Pure leaf" refers
 * to the import graph, not side-effect purity: {@link normalizeDialects}
 * emits a deduped stderr WARN on a session_id/source_session conflict.)
 *
 * The parent ../learnings.mjs re-exports symbols from this module to
 * preserve the public API. Sibling modules (io.mjs, filters.mjs) import
 * directly from this file, NOT from ../learnings.mjs.
 *
 * Canonical schema (schema_version: 1) — ALL required fields:
 *   id            UUID v4 string (crypto.randomUUID())
 *   type          string — e.g. 'fragile-file', 'effective-sizing', 'recurring-issue'
 *   subject       string — pattern subject
 *   insight       string — human-readable description (NOT 'description'/'recommendation')
 *   evidence      string — data points supporting the pattern
 *   confidence    number [0, 1]
 *   source_session string — non-empty kebab-slug (e.g. 'main-2026-04-27-1942')
 *   created_at    ISO 8601 string
 *   expires_at    ISO 8601 string
 *   schema_version 1
 *
 * Extended fields (optional, defaulted on read):
 *   scope:                 'local' | 'private' | 'public'  (default: 'local')
 *   host_class:            string | null                   (default: null)
 *   anonymized:            boolean                         (default: false)
 *   anonymization_version: number | undefined              (bumped when redaction rules change)
 *   file_paths:            string[] | undefined            (repo-relative scope paths;
 *                                                           canonical rename of legacy `files`)
 *   updated_at:            ISO 8601 string | undefined      (canonical rename of legacy `last_seen`)
 *   evidence_sessions:     string[] | undefined            (optional corroborating session IDs)
 *     When present, surfacing requires three distinct nonempty IDs after trimming
 *     and lowercasing (#2437). Invalid lists, including `unknown` and `evolve-YYYY-MM-DD`
 *     source labels, stay hidden. An absent field preserves legacy visibility.
 *     `source_session` never supplies an implicit confirmation.
 *
 * Producer-dialect normalization (Epic #723 B2 — {@link normalizeDialects}):
 *   Legacy producers emitted `files`, a duplicate `session_id`, `last_seen`,
 *   and a literal `next_review: null`. normalizeDialects() renames/reconciles
 *   these on every read (normalizeLearning) and every migration
 *   (migrateLegacyLearning) so downstream code sees ONE canonical shape. See
 *   the function doc for the exact rules. Note: `evidence` MAY legally be an
 *   array in some legacy records and is deliberately NOT coerced (validateLearning
 *   does not type-check it), so the shape is preserved verbatim.
 */

import { randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const VALID_SCOPES = Object.freeze(['local', 'private', 'public']);

/**
 * Visit raw aliases before projection or export can drop their provenance.
 * They are privacy hints only and never increase the session evidence count.
 * @param {object} row
 * @param {(value: unknown) => void} add
 */
export function visitSessionAliases(row, add) {
  function collect(sample) {
    add(sample?.session);
    add(sample?.session_id);
    add(sample?.raw_session_id);
  }
  add(row.source_session);
  collect(row);
  for (const list of [row.sessions, row.evidence_sessions]) {
    if (Array.isArray(list)) list.forEach((value) => add(value));
  }
  if (Array.isArray(row.samples)) row.samples.forEach(collect);
  // A detector can store samples solely in the evidence suffix.
  const marker = ', samples=';
  const at = typeof row.evidence === 'string' ? row.evidence.indexOf(marker) : -1;
  if (at < 0) return;
  let samples;
  try {
    samples = JSON.parse(row.evidence.slice(at + marker.length));
  } catch {
    // Do not log malformed private evidence.
    return;
  }
  if (Array.isArray(samples)) samples.forEach(collect);
}

/** Same identity rule for recording and surfacing session evidence (#2437). */
export function normalizeEvidenceSessionId(raw) {
  if (typeof raw !== 'string') return null;
  const id = raw.trim().toLowerCase();
  if (!id || /[\s\p{Cc}\p{Cf}]/u.test(id)) return null;
  // /evolve permits these as source_session labels for unattributed or aggregate data.
  if (id === 'unknown' || /^evolve-\d{4}-\d{2}-\d{2}$/.test(id)) return null;
  return id;
}

/** Apply before ranking or stripping private session IDs for public export (#2437). */
export function hasSufficientSessionEvidence(entry) {
  if (!Object.hasOwn(entry, 'evidence_sessions')) return true;
  if (!Array.isArray(entry.evidence_sessions)) return false;
  const sessions = new Set();
  for (const raw of entry.evidence_sessions) {
    const id = normalizeEvidenceSessionId(raw);
    if (!id) return false;
    sessions.add(id);
  }
  return sessions.size >= 3;
}

/** A masking error must stop a rewrite, never demote a valid line to malformed. */
export class SessionMaskError extends RangeError {}

// Marks the placeholder row an ordinary read returns past the masking limit.
// A symbol: it survives object spread and never reaches the JSON on disk.
const WITHHELD = Symbol('learnings.withheld');

/**
 * Refuse a destructive write of placeholder rows: the text on disk is the only
 * copy (#2535). Ceiling: one such row stops every rewrite of its store until it
 * is shortened by hand. Revisit if a real store ever hits the limit.
 */
export function assertNoWithheldRows(rows) {
  const row = rows.find((entry) => entry?.[WITHHELD]);
  if (row) {
    throw new SessionMaskError(
      `Learning ${row.id} exceeds the session masking limit; refusing to overwrite it with a placeholder`
    );
  }
}

// Only use identifiers attached to this learning. A historical public twin
// may have lost its provenance, while the private row still supplies it.
export function sessionMask(rows) {
  const ids = new Set();
  const lengths = new Set();
  function add(value) {
    // Even a legacy source label that cannot count as a session can be quoted.
    const id = normalizeEvidenceSessionId(value) ??
      (typeof value === 'string' && /\s/u.test(value.trim()) ? value.trim().toLowerCase() : null);
    if (!id || id === '<redacted>') return;
    ids.add(id);
    // U+0130 can also arrive as the lowercased sequence "i" + U+0307.
    const extra = id.match(/i\u0307/g)?.length ?? 0;
    for (let n = id.length - extra; n <= id.length; n++) lengths.add(n);
  }
  for (const row of rows) visitSessionAliases(row, add);
  if (!ids.size) return (text) => text;
  // The number and length of v1 labels are unbounded. A generated regex
  // can fail to compile and would put its private pattern in the CLI error.
  const sizes = [...lengths].sort((a, b) => b - a);
  // Bound candidate checks and total substring work per learning, including
  // punctuation-heavy text with many distinct label lengths. Never truncate.
  let remaining = 4 * 1024 * 1024;
  const marker = '[redacted-session]';
  return (text, { identifier = false } = {}) => {
    if (typeof text !== 'string') return text;
    if (identifier && ids.has(text.trim().toLowerCase())) return marker;
    // Compound ids can include a private session as a delimited component.
    // Keep counters such as learning-3 and ordinary hyphenated detector text.
    const starts = identifier ? /(?<![\p{L}\p{M}\p{N}])\S/gu : /(?<![\p{L}\p{M}\p{N}_]-?)\S/gu;
    const continues = identifier ? /^[\p{L}\p{M}\p{N}]/u : /^-?[\p{L}\p{M}\p{N}_]/u;
    // Preserve hyphenated detector names (oom-kill, macos-arm64) and markers.
    let out = '', next = 0;
    for (const { index } of text.matchAll(starts)) {
      if (index < next) continue;
      const size = sizes.find((n) => {
        const end = index + n;
        remaining -= end > text.length ? 1 : n;
        if (remaining < 0) throw new SessionMaskError('Hardware export exceeded the session masking limit');
        if (end > text.length || continues.test(text.slice(end))) return false;
        const candidate = text.slice(index, end).toLowerCase();
        return ids.has(candidate) && !(identifier && /^\d+$/.test(candidate));
      });
      const skip = text.startsWith(marker, index) ? marker.length : 0;
      if (!size && !skip) continue;
      out += text.slice(next, index) + marker;
      next = index + Math.max(size ?? 0, skip);
    }
    return out + text.slice(next);
  };
}

// A generic writer can ingest this public row from the inbox, then hide
// its only copy of the original evidence. Mask the quoted labels while the
// reader still has them, before dropping the field. No host or env reads.
function protectLegacyHardware(row) {
  const mask = sessionMask([row]);
  function text(value) {
    if (typeof value !== 'string') return value;
    const safe = mask(value);
    // A replacement in an address or path can defeat whole-span redaction
    // later. Suppress the affected field rather than exposing the remainder.
    if (safe !== value && /[@/\\<>]|\.(?:local|lan|home|internal|corp)\b/iu.test(value)) {
      return '[redacted-session]';
    }
    return safe;
  }
  for (const key of ['subject', 'insight', 'host_class']) {
    if (Object.hasOwn(row, key)) row[key] = text(row[key]);
  }
  if (typeof row.evidence === 'string') {
    row.evidence = row.evidence.split(/(occurrences=\d+)/)
      .map((part, i) => i % 2 ? part : text(part)).join('');
  }
}

/** C3 v3 also masks copies of known session labels in hardware text (#2437). */
export const CURRENT_ANONYMIZATION_VERSION = 3;

/**
 * Type capability registry (Epic #723 I1, issue #733 Teil b) — the single
 * source of truth for every learning `type`'s TTL policy AND its three
 * cross-module capability axes. Before this registry existed, three modules
 * independently hand-maintained overlapping type lists that drifted out of
 * sync (`memory-proposals/schema.mjs` PROPOSAL_TYPES, `reconcile/eligibility.mjs`
 * CONVERT_TYPES, and this file's own LEARNING_TTL_DAYS) — e.g. `convention`,
 * `architecture-pattern`, and `design-pattern` were CONVERT-eligible in the
 * reconcile engine but had no TTL entry here and could never be proposed via
 * memory.propose(). Both consumer modules now DERIVE their type sets from
 * this registry instead of maintaining their own literal.
 *
 * Capability axes:
 *   - ttlDays:          `expires_at` retention window (see deriveExpiresAt below).
 *   - agentProposable:  may appear in `memory-proposals/schema.mjs` PROPOSAL_TYPES
 *                       (i.e. a wave-agent may `memory.propose()` this type).
 *   - ruleConvertible:  may appear in `reconcile/eligibility.mjs` CONVERT_TYPES
 *                       (i.e. the reconcile engine may convert this type into a
 *                       conditional `.claude/rules/*.md` rule proposal).
 *   - hostScoped:       this type's content is genuinely chip/OS-specific, so
 *                       `reconcile/emitter.mjs` may copy a record's `host_class`
 *                       through as the emitted rule's `host-class` activation
 *                       axis (issue #1090; derived set: that module's
 *                       HOST_SPECIFIC_TYPES). `false` for every general finding,
 *                       whose `host_class` merely records the machine it was
 *                       authored on and must never gate the rule.
 *
 * Every entry declares every axis explicitly — an omitted flag would read as
 * `undefined` (falsy) and silently opt a new type out of a capability without
 * anyone deciding that. Guarded by a test in
 * `tests/lib/learnings-schema-normalization.test.mjs`.
 */
export const LEARNING_TYPE_REGISTRY = Object.freeze({
  'mode-selector-accuracy':      Object.freeze({ ttlDays: 30, agentProposable: true,  ruleConvertible: false, hostScoped: false }),
  // hardware-pattern is the ONLY hostScoped type today: its content IS the
  // chip/OS, so gating the emitted rule by host-class is faithful rather than
  // an accidental one-machine restriction (#1090).
  'hardware-pattern':            Object.freeze({ ttlDays: 60, agentProposable: true,  ruleConvertible: false, hostScoped: true  }),
  'fragile-file':                Object.freeze({ ttlDays: 45, agentProposable: true,  ruleConvertible: true,  hostScoped: false }),
  'effective-sizing':            Object.freeze({ ttlDays: 45, agentProposable: true,  ruleConvertible: false, hostScoped: false }),
  'recurring-issue':             Object.freeze({ ttlDays: 45, agentProposable: true,  ruleConvertible: true,  hostScoped: false }),
  // workflow-pattern / proven-pattern: flipped ruleConvertible false->true
  // (issue #900) — the real corpus census showed a large volume of live
  // `workflow-pattern`/`proven-pattern` records (post type-alias-normalization,
  // see LEARNING_TYPE_ALIASES below) that carried usable file_paths but were
  // structurally unconvertible before this flip.
  'workflow-pattern':            Object.freeze({ ttlDays: 90, agentProposable: true,  ruleConvertible: true,  hostScoped: false }),
  'proven-pattern':              Object.freeze({ ttlDays: 90, agentProposable: true,  ruleConvertible: true,  hostScoped: false }),
  'anti-pattern':                Object.freeze({ ttlDays: 90, agentProposable: true,  ruleConvertible: true,  hostScoped: false }),
  'autopilot-effectiveness':     Object.freeze({ ttlDays: 90, agentProposable: true,  ruleConvertible: false, hostScoped: false }),
  // autonomy-verdict (#683): repo/scope readiness synthesis from autopilot
  // effectiveness plus skill-judge signals. 90d matches the operational
  // autopilot-effectiveness horizon it depends on. Analyzer-only — never
  // agent-proposable.
  'autonomy-verdict':            Object.freeze({ ttlDays: 90, agentProposable: false, ruleConvertible: false, hostScoped: false }),
  // domain-regression (#638): a sidecar-sourced regression flag (metric baseline→recent
  // delta) surfaced via /evolve extra-sources. 60d aligns with the moderate-decay tier
  // (hardware-pattern / default) — a regression signal should age out if it stops recurring.
  'domain-regression':           Object.freeze({ ttlDays: 60, agentProposable: true,  ruleConvertible: false, hostScoped: false }),
  // owner-preference: sidecar-synthesized owner decision patterns; analyzer-only.
  'owner-preference':            Object.freeze({ ttlDays: 60, agentProposable: false, ruleConvertible: false, hostScoped: false }),
  'convention':                  Object.freeze({ ttlDays: 90, agentProposable: true,  ruleConvertible: true,  hostScoped: false }),
  'architecture-pattern':        Object.freeze({ ttlDays: 90, agentProposable: true,  ruleConvertible: true,  hostScoped: false }),
  'design-pattern':              Object.freeze({ ttlDays: 90, agentProposable: true,  ruleConvertible: true,  hostScoped: false }),
  // fragile-pattern / stagnation-class-frequency: 0 live instances as of
  // 2026-07-02 (see reconcile/eligibility.mjs census) — CONVERT-eligible but
  // NOT agent-proposable (analyzer-synthesized classes, not agent-observed).
  'fragile-pattern':             Object.freeze({ ttlDays: 45, agentProposable: false, ruleConvertible: true,  hostScoped: false }),
  'stagnation-class-frequency':  Object.freeze({ ttlDays: 60, agentProposable: false, ruleConvertible: true,  hostScoped: false }),
});

/**
 * Free-form producer-dialect type names -> their canonical
 * {@link LEARNING_TYPE_REGISTRY} counterpart (issue #900). The real corpus
 * accumulated learnings stamped with type names that were never registered
 * (`gotcha`, `pattern`, ...) — these are semantically the SAME classes as
 * two registered types, just written with a different literal. Applied by
 * {@link normalizeDialects} on both the read funnel (`normalizeLearning`)
 * and the write/migration funnel (`migrateLegacyLearning`), so every
 * downstream consumer (TTL derivation, `CONVERT_TYPES` / `PROPOSAL_TYPES`
 * membership, reconcile eligibility) sees one canonical type space —
 * mirrors the existing `files` -> `file_paths` dialect-normalization
 * pattern one level up (type name instead of field name).
 *
 * INVARIANT (guarded by a test): no alias KEY may collide with a
 * `LEARNING_TYPE_REGISTRY` key — a collision would silently rewrite an
 * already-canonical type into a different one.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const LEARNING_TYPE_ALIASES = Object.freeze({
  gotcha: 'anti-pattern',
  pattern: 'proven-pattern',
});

/**
 * Per-type TTL policy (in days) for `expires_at` derivation. Derived from
 * {@link LEARNING_TYPE_REGISTRY} — see parent module documentation for tier
 * rationale and policy lookup contract.
 */
export const LEARNING_TTL_DAYS = Object.freeze({
  ...Object.fromEntries(
    Object.entries(LEARNING_TYPE_REGISTRY).map(([type, meta]) => [type, meta.ttlDays])
  ),
  default: 60,
});

/**
 * Derive an ISO 8601 `expires_at` timestamp from `created_at` + type-specific TTL.
 *
 * Policy lookup: `LEARNING_TTL_DAYS[type] ?? LEARNING_TTL_DAYS.default`.
 * If `createdAt` is missing or unparseable, falls back to `new Date()`
 * (so a derivable expiry is always returned — the caller never gets undefined).
 *
 * @param {string|undefined} createdAt — ISO 8601 string or any Date.parse-able input
 * @param {string|undefined} type — learning record type
 * @returns {string} ISO 8601 expires_at
 */
export function deriveExpiresAt(createdAt, type) {
  const ttlDays = LEARNING_TTL_DAYS[type] ?? LEARNING_TTL_DAYS.default;
  let baseMs = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
  if (!Number.isFinite(baseMs)) {
    baseMs = Date.now();
  }
  return new Date(baseMs + ttlDays * 86400 * 1000).toISOString();
}

/**
 * Current learnings-record schema version.
 *
 * History:
 *  - 0: legacy pre-versioning shape (no `schema_version` field). Still accepted
 *       on read for backward compatibility. Treated as implicit v0.
 *  - 1: current shape. All NEW appends are stamped with `schema_version: 1`.
 */
export const CURRENT_SCHEMA_VERSION = 1;

/** Legacy schema fields expected on every learning (pre-v1). */
const LEGACY_REQUIRED_FIELDS = Object.freeze([
  'id',
  'type',
  'subject',
  'insight',
  'evidence',
  'confidence',
  'source_session',
  'created_at',
  'expires_at',
]);

/**
 * ISO-8601 timestamp fields re-serialized (verlustfrei, same instant) during
 * dialect normalization. A value Date.parse cannot handle is left verbatim.
 */
const TIMESTAMP_FIELDS = Object.freeze(['created_at', 'updated_at', 'expires_at', 'next_review']);

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

/**
 * Validate a learning entry for writing. Enforces the privacy contract plus
 * basic shape checks on the legacy fields. Returns the (possibly normalized)
 * entry ready for JSONL serialization.
 *
 * Throws ValidationError on contract violations. Does NOT mutate input.
 *
 * @param {object} entry — candidate learning
 * @param {{ legacyTolerant?: boolean }} [opts] — the legacy-store tolerance. When `true`, a
 *   value `normalizeLearning()` already passes through UNCHECKED (or merely
 *   DEFAULTED, never validated) on read is no longer rejected here either:
 *   an out-of-enum `schema_version` (measured against a real consumer
 *   store: 3 live records carry `schema_version: 2`), the
 *   LEGACY_REQUIRED_FIELDS presence check, the `confidence` range/type check
 *   when NO `confidence` key is present, and the `scope`/`host_class`/
 *   `anonymized`/`file_paths` shape checks (measured live: a record whose `scope` held a
 *   file path — e.g. a repo-relative component path such as
 *   `src/components/sample/sticky-cta.tsx` (the measured value is not
 *   reproduced here) — a producer bug that wrote a file path into the scope
 *   column, which `normalizeLearning` never validates and therefore never
 *   rejects). A field that IS present keeps
 *   being validated regardless when its DATA TYPE can be silently corrupted
 *   by a JSON round-trip (a present-but-malformed `confidence` still throws
 *   — see io.mjs #662): this option relaxes "you must HAVE a valid value",
 *   never "if a round-trip could have silently mangled it, that's fine too".
 *   The privacy CONTRACT (`scope: 'public'` requiring `anonymized`/
 *   `host_class` to be consistent) is NEVER relaxed — it only ever fires for
 *   a record that genuinely claims `scope: 'public'`, which is exactly the
 *   case a round-trip must not silently launder. Default `false` — every
 *   existing direct caller (including `appendLearning`'s single-record write
 *   path) is unaffected.
 * @returns {object} normalized entry with scope/host_class/anonymized defaulted
 */
export function validateLearning(entry, { legacyTolerant = false } = {}) {
  if (!entry || typeof entry !== 'object') {
    throw new ValidationError('learning must be an object');
  }

  // schema_version: 0 (implicit/legacy), 1 (current). Both accepted.
  // `normalizeLearning()` never validates this value on read (any value
  // passes through as-is), so under legacyTolerant an ABSENT schema_version
  // (defaults to the valid `0`) or one already present with SOME value is
  // both fine — only a truly missing-AND-invalid combination cannot occur
  // (missing defaults to 0, which is always valid), so in practice this skips
  // the check whenever legacyTolerant is set and a non-legacy value survived
  // a prior read (e.g. `schema_version: 2`, measured live in production).
  const schemaVersion = entry.schema_version ?? 0;
  if (!legacyTolerant && schemaVersion !== 0 && schemaVersion !== 1) {
    throw new ValidationError(
      `schema_version must be 0 (legacy) or 1, got: ${schemaVersion}`
    );
  }

  if (!legacyTolerant) {
    for (const field of LEGACY_REQUIRED_FIELDS) {
      if (!(field in entry)) {
        throw new ValidationError(`learning missing required field: ${field}`);
      }
    }
  }

  // confidence carries its own type/range check in addition to the presence
  // loop above, so it needs its own legacyTolerant gate: skip ONLY when the
  // key is genuinely absent (mirrors the presence loop); a present-but-bad
  // value (wrong type, out of range, or `null` after a JSON round-trip
  // coerced a non-serializable value — see io.mjs #662) still throws under
  // legacyTolerant, same as under strict mode.
  if (!legacyTolerant || 'confidence' in entry) {
    if (typeof entry.confidence !== 'number' || entry.confidence < 0 || entry.confidence > 1) {
      throw new ValidationError(`confidence must be a number in [0, 1], got: ${entry.confidence}`);
    }
  }

  // scope/host_class/anonymized: `normalizeLearning()` only DEFAULTS an
  // absent value (`d.scope ?? 'local'`, etc.) on read — it never validates a
  // PRESENT one, so a corrupt legacy value round-trips silently today
  // (measured live in production: a record whose `scope` held a file path —
  // e.g. a repo-relative component path such as
  // `src/components/sample/sticky-cta.tsx` (the measured value is not
  // reproduced here) — evidently a producer bug that wrote a file path into
  // the scope column). All three checks are
  // therefore skipped under legacyTolerant. Unlike `confidence` (a number,
  // where `NaN`/`Infinity` are non-JSON-safe and silently become `null`
  // across a JSON round-trip — the #662 concern), a string/string-or-null/
  // boolean value round-trips through JSON byte-for-byte, so there is no
  // corresponding round-trip-corruption risk to guard against here.
  const scope = entry.scope ?? 'local';
  if (!legacyTolerant && !VALID_SCOPES.includes(scope)) {
    throw new ValidationError(`scope must be one of ${VALID_SCOPES.join('|')}, got: ${scope}`);
  }

  const hostClass = entry.host_class ?? null;
  if (!legacyTolerant && hostClass !== null && typeof hostClass !== 'string') {
    throw new ValidationError(`host_class must be string or null, got: ${typeof hostClass}`);
  }

  const anonymized = entry.anonymized ?? false;
  if (!legacyTolerant && typeof anonymized !== 'boolean') {
    throw new ValidationError(`anonymized must be boolean, got: ${typeof anonymized}`);
  }

  // file_paths (GitLab #1447): when present, an array of repo-relative path
  // strings — a bare string (`file_paths: "src/x.ts"`) is the producer slip
  // this rejects; every reader iterates it as a list. `null` reads as absent,
  // as in migrateLegacyLearning. Skipped under legacyTolerant like the shape
  // checks above: the read funnel passes the value through unchecked.
  const filePaths = entry.file_paths;
  if (!legacyTolerant && filePaths !== undefined && filePaths !== null) {
    if (!Array.isArray(filePaths)) {
      throw new ValidationError(`file_paths must be an array of repo-relative paths, got: ${typeof filePaths}`);
    }
    const badIndex = filePaths.findIndex((p) => !isRepoRelativePathEntry(p));
    if (badIndex !== -1) {
      throw new ValidationError(
        `file_paths[${badIndex}] must be a non-empty repo-relative path (not absolute, no '..' segment), got: ${JSON.stringify(filePaths[badIndex])}`
      );
    }
  }

  // Privacy contract — NEVER relaxed, legacyTolerant or not: an out-of-enum
  // `scope` (garbage or otherwise) is by definition not `'public'`, so this
  // pair only ever fires for a record that genuinely claims `scope: 'public'`
  // — exactly the case a round-trip must not silently launder.
  if (scope === 'public' && !anonymized) {
    throw new ValidationError(
      'scope=public requires anonymized=true (privacy contract violation)'
    );
  }
  if (scope === 'public' && hostClass === null) {
    throw new ValidationError(
      'scope=public requires host_class to be set (otherwise the entry cannot be grouped on export)'
    );
  }
  if (scope === 'public' && Object.hasOwn(entry, 'evidence_sessions') &&
      (!Array.isArray(entry.evidence_sessions) || entry.evidence_sessions.length > 0)) {
    throw new ValidationError('scope=public cannot contain private evidence_sessions');
  }

  const normalized = {
    ...entry,
    schema_version: schemaVersion,
    scope,
    host_class: hostClass,
    anonymized,
  };

  if (anonymized && normalized.anonymization_version === undefined) {
    normalized.anonymization_version = CURRENT_ANONYMIZATION_VERSION;
  }
  if (!anonymized && 'anonymization_version' in normalized) {
    delete normalized.anonymization_version;
  }

  return normalized;
}

// ---------------------------------------------------------------------------
// Migration
// ---------------------------------------------------------------------------

/** Module-level dedupe set for session_id↔source_session conflict warnings. */
const _warnedSessionIdConflict = new Set();
// Export warnings share an anonymous key, separate from ordinary per-id diagnostics.
const EXPORT_WARNING = Symbol('hardware export');

/**
 * Normalize known producer DIALECTS to the canonical schema shape. Deliberately
 * does NOT touch `schema_version`, `scope`, or the insight/subject alias chain —
 * schema_version stamping is a WRITE concern (migrateLegacyLearning /
 * appendLearning), and the alias chain lives in migrateLegacyLearning.
 *
 * Applied on BOTH the read funnel (normalizeLearning) and the migration/write
 * funnel (migrateLegacyLearning) so every reader and the backfill writer see a
 * single canonical shape. Pure except a deduped stderr WARN on a
 * session_id/source_session conflict (see below); idempotent; never throws;
 * non-objects (and arrays) pass through unchanged. Does NOT mutate its input.
 *
 * Dialect rules (Epic #723 B2 — census 2026-07-02; type-alias rule added
 * issue #900):
 *   - `type`         → canonical type — resolved via {@link LEARNING_TYPE_ALIASES}
 *                      (e.g. `gotcha` → `anti-pattern`, `pattern` → `proven-pattern`).
 *   - `files`        → `file_paths`  — verbatim value move; an empty array is
 *                      preserved as an empty `file_paths`; a canonical
 *                      `file_paths` already present wins (legacy `files` dropped).
 *   - `session_id`   → dropped when it EXACTLY duplicates `source_session`; on a
 *                      genuine conflict, `source_session` is canonical, BOTH keys
 *                      are kept, and the conflict is logged once per record id.
 *                      An orphan `session_id` (no source_session) is left as-is.
 *   - `last_seen`    → `updated_at` ONLY when `updated_at` is missing/null; when
 *                      both are present, both are preserved.
 *   - `next_review`  literal `null` → key dropped entirely (a real timestamp is
 *                      kept and re-serialized when `reserializeTimestamps`).
 *   - timestamps     re-serialized via `new Date(x).toISOString()` (same instant,
 *                      canonical millis + `Z`) when parseable; left verbatim
 *                      otherwise. Gated by `reserializeTimestamps` (default true):
 *                      the READ funnel + the backfill canonicalize timestamp
 *                      FORMAT, but `migrateLegacyLearning` passes `false` to keep
 *                      its existing byte-exact "does not overwrite an existing
 *                      expires_at" contract — a schema/alias migration must not
 *                      silently reformat a caller's timestamps.
 *
 * Documented NON-actions (invariants callers rely on):
 *   - `evidence_sessions[]` is an OPTIONAL array field — never collapsed here.
 *   - `evidence` may legally be an array in some legacy records — NOT coerced.
 *
 * @param {object} entry — raw record (possibly a producer dialect shape)
 * @param {{ reserializeTimestamps?: boolean, redactDiagnostics?: boolean }} [opts] — when false, timestamp
 *        fields are left byte-exact (used by migrateLegacyLearning).
 * @returns {object} record with dialects normalized (schema_version untouched)
 */
export function normalizeDialects(entry, { reserializeTimestamps = true, redactDiagnostics = false } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;

  const out = { ...entry };

  // type alias resolution (#900) — canonicalize free-form producer type names
  // (e.g. `gotcha`, `pattern`) to their LEARNING_TYPE_REGISTRY counterpart so
  // every downstream consumer (TTL derivation, CONVERT_TYPES / PROPOSAL_TYPES
  // membership, reconcile eligibility) sees one canonical type space.
  if (typeof out.type === 'string' && out.type in LEARNING_TYPE_ALIASES) {
    out.type = LEARNING_TYPE_ALIASES[out.type];
  }

  // files → file_paths (verbatim value move; canonical wins; empty array kept).
  if ('files' in out) {
    if (!('file_paths' in out)) {
      out.file_paths = out.files;
    }
    delete out.files;
  }

  // session_id reconciliation against the canonical source_session.
  if ('session_id' in out) {
    const hasSource =
      typeof out.source_session === 'string' && out.source_session.length > 0;
    if (hasSource && out.session_id === out.source_session) {
      // Exact duplicate — drop the redundant alias.
      delete out.session_id;
    } else if (hasSource && out.session_id !== out.source_session) {
      // Genuine conflict: source_session wins; keep BOTH; warn once per id.
      const warnKey = redactDiagnostics ? EXPORT_WARNING : out.id ?? '<unknown>';
      if (!_warnedSessionIdConflict.has(warnKey)) {
        _warnedSessionIdConflict.add(warnKey);
        console.error(
          redactDiagnostics
            ? '[learnings] WARN: session_id conflicts with source_session. Keeping both fields.'
            : `[learnings] WARN: session_id (${out.session_id}) conflicts with source_session (${out.source_session}) (id=${warnKey}); source_session wins, keeping both`
        );
      }
    }
    // No source_session present → leave the orphan session_id untouched.
  }

  // last_seen → updated_at only when updated_at is absent/null; else keep both.
  if ('last_seen' in out) {
    const updMissing = out.updated_at === undefined || out.updated_at === null;
    if (updMissing) {
      out.updated_at = out.last_seen;
      delete out.last_seen;
    }
  }

  // next_review literal null → drop the key entirely.
  if (out.next_review === null) {
    delete out.next_review;
  }

  // Timestamp re-serialization — canonicalize to millis + Z, same instant.
  // Skipped when the caller (migrateLegacyLearning) needs byte-exact timestamps.
  if (reserializeTimestamps) {
    for (const field of TIMESTAMP_FIELDS) {
      const v = out[field];
      if (typeof v === 'string' && v.length > 0) {
        const ms = Date.parse(v);
        if (Number.isFinite(ms)) {
          out[field] = new Date(ms).toISOString();
        }
      }
    }
  }

  return out;
}

/**
 * File extensions a path-like `scope` value must end in to be treated as a
 * repo-relative file path (GitHub #69 / GitLab #1446). Deliberately a closed
 * list: a looser "contains a slash and a dot" test would also swallow values
 * such as `infrastructure/docker-compose` or `node.js`.
 */
const PATH_SCOPE_EXT = /\.(mjs|cjs|js|jsx|ts|tsx|mts|cts|json|jsonl|md|mdx|ya?ml|toml|css|scss|html|vue|svelte|astro|py|rb|go|rs|swift|kt|java|sh|sql|prisma)$/i;

/**
 * Strict predicate: is `s` a repo-relative file path (at least one directory
 * segment, no `..`, no empty segment, a known source/doc extension)? Rejects
 * canonical scopes, absolute and home-relative paths, Windows drive paths,
 * URLs, and anything containing whitespace.
 *
 * @param {unknown} s — candidate `scope` value
 * @returns {boolean}
 */
function looksLikeRepoRelativePath(s) {
  if (typeof s !== 'string' || VALID_SCOPES.includes(s) || s.length > 512) return false;
  if (/\s/.test(s) || /^[/~]/.test(s) || /^[A-Za-z]:[\\/]/.test(s) || s.includes('://')) return false;
  const segs = s.split('/');
  if (segs.length < 2 || segs.includes('..') || segs.includes('')) return false;
  return PATH_SCOPE_EXT.test(segs[segs.length - 1]);
}

/**
 * Loose predicate for ONE `file_paths` entry (GitLab #1447): a non-empty string
 * that is not absolute (`/`, `\`, `~`, a Windows drive), not a URL, and has no
 * `..` segment. Deliberately looser than {@link looksLikeRepoRelativePath}:
 * root-level files (`package.json`), directories (`docs/prd`) and globs
 * (`skills/**`) are legitimate `file_paths` values.
 *
 * Exported because `scripts/memory-propose.mjs` gates `--file-paths` on the same
 * rule: a proposal this predicate rejects would be queued, approved, and then
 * refused by {@link validateLearning} at write time.
 *
 * @param {unknown} s — candidate entry
 * @returns {boolean}
 */
export function isRepoRelativePathEntry(s) {
  if (typeof s !== 'string' || s.trim() === '') return false;
  if (/^[/\\~]/.test(s) || /^[A-Za-z]:[\\/]/.test(s) || s.includes('://')) return false;
  return !s.split(/[\\/]/).includes('..');
}

const LEADING_DOT_SLASH = /^(?:\.\/)+/;

/** Non-canonical STRING scopes {@link migrateLegacyLearning} coerces to `'local'`. */
const LOCAL_ALIAS_SCOPES = new Set(['vault-tools', 'deep-sessions', 'wave-executor', 'coordinator']);

/** Non-canonical STRING scopes {@link migrateLegacyLearning} coerces to `'private'`. */
const PRIVATE_ALIAS_SCOPES = new Set(['project', 'repo']);

/**
 * Every word the migration reads as scope vocabulary. An array-scope entry
 * equal to one of these is a scope word, never a path — the same reading the
 * string branch gives it, so `['project']` is not turned into
 * `file_paths: ['project']`.
 */
const SCOPE_WORDS = new Set([...VALID_SCOPES, ...LOCAL_ALIAS_SCOPES, ...PRIVATE_ALIAS_SCOPES]);

/**
 * The repo-relative paths a broken `scope` value carries, or `null` when it is
 * not a path scope. A single string must pass the strict
 * {@link looksLikeRepoRelativePath} (a lone string may be a scope word); an
 * ARRAY is never scope vocabulary, so the loose per-entry predicate suffices
 * there — an empty array yields `[]`. A leading `./` run is stripped from each
 * path; case is kept (git paths are case-sensitive).
 *
 * @param {unknown} scope
 * @returns {string[] | null}
 */
function pathScopeEntries(scope) {
  if (looksLikeRepoRelativePath(scope)) return [scope.replace(LEADING_DOT_SLASH, '')];
  if (!Array.isArray(scope)) return null;
  const entries = scope.map((e) => (typeof e === 'string' ? e.replace(LEADING_DOT_SLASH, '') : e));
  return entries.every((e) => isRepoRelativePathEntry(e) && !SCOPE_WORDS.has(e)) ? entries : null;
}

/**
 * Migrate a legacy learning record to the canonical schema_version:1 shape.
 * Idempotent — calling it on an already-canonical record is a safe no-op.
 *
 * Alias precedence for insight: insight > description > recommendation > observation > lesson
 *
 * Producer dialects (`files`→`file_paths`, duplicate `session_id`, `last_seen`,
 * `next_review: null`) are normalized by {@link normalizeDialects}. Timestamp
 * FORMAT is deliberately NOT reformatted here (byte-exact contract preserved);
 * the read funnel + backfill canonicalize timestamps.
 *
 * Broken-consumer-record coercions (GitHub #69 / GitLab #1446 — measured in a
 * consumer store: 124 of 307 records failed strict validateLearning, 76 on
 * `scope`, 48 on `schema_version`). Applied AFTER normalizeDialects, because
 * coercing a path-like scope before the `files`→`file_paths` move would lose
 * the legacy `files` data. Only this MIGRATION path coerces — the read funnel
 * (normalizeLearning / normalizeDialects) stays pass-through by design:
 *   - path-like `scope` (a repo-relative file path a producer wrote into the
 *     scope column, see {@link looksLikeRepoRelativePath}) → appended to
 *     `file_paths` (copied, never mutated in place; created when absent/null;
 *     no duplicate) and `scope: 'private'`. A present non-array `file_paths`
 *     leaves the record untouched — it stays invalid and is counted. A
 *     leading `./` run is stripped first (GitLab #1447).
 *   - array-typed `scope` (GitLab #1447) → the same move when every entry is a
 *     repo-relative path ({@link isRepoRelativePathEntry}: root files, dirs and
 *     globs included); an empty array → `scope: 'private'`. An array holding an
 *     absolute path, a non-string or a scope word — canonical or one of the
 *     aliases below, e.g. `['project']` — stays untouched (invalid, counted);
 *     nothing is ever dropped.
 *   - `scope: 'project'` / `scope: 'repo'` → `'private'`.
 *   - `schema_version: '1'` (string) or `2` (number) → `1`.
 * Each rule's output never re-matches that rule, so the whole function stays
 * idempotent.
 *
 * The caller MUST still run validateLearning() on the result to confirm the
 * migrated record passes the full schema gate before writing.
 *
 * @param {object} entry — raw record from JSONL, possibly legacy shape
 * @returns {object} record with canonical field names (NOT validated)
 */
export function migrateLegacyLearning(entry) {
  if (!entry || typeof entry !== 'object') return entry;

  const out = { ...entry };

  if (!out.id) {
    out.id = randomUUID();
  }

  if (!out.subject && typeof out.name === 'string') {
    out.subject = out.name;
    delete out.name;
  } else if (out.subject && 'name' in out) {
    delete out.name;
  }

  if (!out.insight) {
    if (typeof out.description === 'string') {
      out.insight = out.description;
      delete out.description;
    } else if (typeof out.recommendation === 'string') {
      out.insight = out.recommendation;
      delete out.recommendation;
    } else if (typeof out.observation === 'string') {
      out.insight = out.observation;
      delete out.observation;
    } else if (typeof out.lesson === 'string') {
      out.insight = out.lesson;
      delete out.lesson;
    }
  } else {
    delete out.description;
    delete out.recommendation;
    delete out.observation;
    delete out.lesson;
  }

  if (!('evidence' in out)) {
    out.evidence = '';
  }

  if (out.scope && !VALID_SCOPES.includes(out.scope) && LOCAL_ALIAS_SCOPES.has(out.scope)) {
    out.scope = 'local';
  }

  if (
    (out.source_session === undefined || out.source_session === null || out.source_session === '')
    && Array.isArray(out.sessions)
    && out.sessions.length > 0
    && typeof out.sessions[0] === 'string'
    && out.sessions[0].length > 0
  ) {
    out.source_session = out.sessions[0];
  }

  if (!('expires_at' in out) && typeof out.created_at === 'string') {
    const createdMs = Date.parse(out.created_at);
    if (!Number.isNaN(createdMs)) {
      out.expires_at = new Date(createdMs + 30 * 86400 * 1000).toISOString();
    }
  }

  if (out.schema_version === undefined || out.schema_version === null) {
    out.schema_version = CURRENT_SCHEMA_VERSION;
  }

  // Normalize producer dialects (files→file_paths, session_id/last_seen/
  // next_review reconciliation) — schema_version is preserved by normalizeDialects.
  // reserializeTimestamps:false keeps migrateLegacyLearning's byte-exact timestamp
  // contract (it does schema/alias migration, not timestamp reformatting). The
  // READ funnel (normalizeLearning) and the backfill canonicalize timestamp format.
  const migrated = normalizeDialects(out, { reserializeTimestamps: false });

  // Broken-consumer-record coercions (GitHub #69 / GitLab #1446, #1447) — AFTER
  // normalizeDialects so a legacy `files` list has already become `file_paths`.
  const pathEntries = pathScopeEntries(migrated.scope);
  if (pathEntries !== null) {
    const existing = migrated.file_paths;
    if (existing === undefined || existing === null || Array.isArray(existing)) {
      // Copy: normalizeDialects' shallow copy still shares the caller's array.
      const filePaths = Array.isArray(existing) ? [...existing] : [];
      for (const p of pathEntries) {
        if (!filePaths.includes(p)) filePaths.push(p);
      }
      if (filePaths.length > 0) migrated.file_paths = filePaths;
      migrated.scope = 'private';
    }
    // Present but not an array → leave untouched; the record stays invalid.
  } else if (PRIVATE_ALIAS_SCOPES.has(migrated.scope)) {
    migrated.scope = 'private';
  }

  if (migrated.schema_version === '1' || migrated.schema_version === 2) {
    migrated.schema_version = CURRENT_SCHEMA_VERSION;
  }

  return migrated;
}

// Module-level dedupe sets for warnings (per-process).
const _warnedMissingSchemaVersion = new Set();
const _warnedMissingRequiredKeys = new Set();

/**
 * Normalize a learning entry read from disk. Applies defaults for the
 * extended fields so callers can treat legacy and new entries uniformly.
 * Ordinary reads never throw on a masking limit. Instead, withhold the row
 * from public surfaces. The explicit hardware export refuses before writing.
 *
 * @param {object} entry
 * @param {{redactDiagnostics?: boolean, strictHardwareMask?: boolean}} [options] Export-only checks.
 * @returns {object} entry with scope/host_class/anonymized defaulted
 */
export function normalizeLearning(entry, { redactDiagnostics = false, strictHardwareMask = false } = {}) {
  if (!entry || typeof entry !== 'object') return entry;

  // Normalize producer dialects (files→file_paths, session_id/last_seen/
  // next_review reconciliation, timestamp re-serialization) so every reader
  // sees the canonical scope key. schema_version behaviour is UNCHANGED:
  // normalizeDialects never touches it, and a missing version still reads as 0.
  const d = normalizeDialects(entry, { redactDiagnostics });

  let schemaVersion;
  if ('schema_version' in d && d.schema_version !== undefined) {
    schemaVersion = d.schema_version;
  } else {
    schemaVersion = 0;
    const warnKey = redactDiagnostics ? EXPORT_WARNING : d.id ?? '<unknown>';
    if (!_warnedMissingSchemaVersion.has(warnKey)) {
      _warnedMissingSchemaVersion.add(warnKey);
      console.error(
        redactDiagnostics
          ? '[learnings] WARN: record missing schema_version. Treating as version 0.'
          : `[learnings] WARN: record missing schema_version (id=${warnKey}); treating as schema_version=0 (pre-versioning legacy)`
      );
    }
  }

  const missing = LEGACY_REQUIRED_FIELDS.filter((f) => !(f in d));
  if (missing.length > 0) {
    const warnId = d.id ?? '<unknown>';
    const fields = missing.join(', ');
    const warnKey = redactDiagnostics ? EXPORT_WARNING : `${warnId}|${fields}`;
    if (!_warnedMissingRequiredKeys.has(warnKey)) {
      _warnedMissingRequiredKeys.add(warnKey);
      console.error(
        redactDiagnostics
          ? '[learnings] WARN: record missing required legacy fields.'
          : `[learnings] WARN: record missing required legacy field(s) [${fields}] (id=${warnId}); passing through unchanged`
      );
    }
  }

  const normalized = {
    ...d,
    schema_version: schemaVersion,
    scope: d.scope ?? 'local',
    host_class: d.host_class ?? null,
    anonymized: d.anonymized ?? false,
  };
  // A v1 public twin can predate the privacy check. Keep old stores readable
  // and rewritable without making an under-confirmed row look like legacy data.
  if (normalized.scope === 'public' && Object.hasOwn(normalized, 'evidence_sessions')) {
    if (hasSufficientSessionEvidence(normalized)) {
      if (normalized.type === 'hardware-pattern') {
        try {
          protectLegacyHardware(normalized);
        } catch (error) {
          if (!(error instanceof SessionMaskError) || strictHardwareMask) throw error;
          // A generic reader must not lose the row or publish unmasked text.
          const { id, type, scope, confidence, created_at, expires_at, schema_version, anonymized, anonymization_version } = normalized;
          return {
            [WITHHELD]: true,
            id, type, scope, confidence, created_at, expires_at, schema_version, anonymized, anonymization_version,
            host_class: '<redacted>', subject: '<redacted>', insight: '<redacted>', evidence: '<redacted>',
            source_session: '<redacted>', evidence_sessions: [],
          };
        }
      }
      delete normalized.evidence_sessions;
    } else normalized.evidence_sessions = [];
  }
  return normalized;
}
