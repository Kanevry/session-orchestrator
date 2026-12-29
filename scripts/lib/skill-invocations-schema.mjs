/**
 * skill-invocations-schema.mjs — schema module for skill-invocation selection records.
 *
 * Mirrors subagents-schema.mjs style: Zod-free, custom ValidationError, validate /
 * normalize / append / read functions. No top-level side effects.
 *
 * Part of epic #645 (A — L1 telemetry: skill-invocation selection).
 *
 * Canonical schema (schema_version: 1):
 *   timestamp         ISO 8601 string — when the skill was selected
 *   event             'selected' — the selection event
 *   skill             string — the skill or command name, never its arguments
 *   session_id        string | null — the session that invoked the skill
 *   schema_version    1 (integer)
 *
 * Optional:
 *   phase             string | null — orchestration phase if derivable from context
 *   trigger           'typed' (a slash command was typed) | 'model' (the Skill tool
 *                     was called). Absent = unknown: a row from before the field, or
 *                     a skill's own self-report (session-start, session-end,
 *                     wave-executor). One use can leave several rows — a typed
 *                     command whose skill is then called or reports itself — so
 *                     never add typed rows to the others. A typed row is no proof
 *                     of work: readers that take a row as activity skip it
 *                     ({@link isTypedInvocation}). Ceiling: scripts type commands
 *                     too, so 'typed' does not prove a person.
 *
 * Default JSONL path: .orchestrator/metrics/skill-invocations.jsonl
 */

import { readFile, appendFile, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync as fsReadFileSync } from 'node:fs';
import path from 'node:path';
import { resolveLedgerPath } from './ledger-path.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Current skill-invocation record schema version. */
export const CURRENT_SCHEMA_VERSION = 1;

/** Allowed event values. */
export const VALID_EVENTS = Object.freeze(['selected']);

/** Allowed values of the optional `trigger` field. */
export const VALID_TRIGGERS = Object.freeze(['typed', 'model']);

/**
 * True for a row written because a slash command was typed.
 *
 * @param {unknown} row
 * @returns {boolean}
 */
export function isTypedInvocation(row) {
  return row?.trigger === 'typed';
}

/** Default JSONL path for skill invocation records. */
export const DEFAULT_SKILL_INVOCATIONS_PATH = '.orchestrator/metrics/skill-invocations.jsonl';

/**
 * Absolute path of the skill-invocations ledger for a writer or reader rooted
 * at `root` (#1722): the main checkout's copy when `root` is a linked worktree
 * of a repo that ignores the ledger, otherwise `<root>/` + the default path.
 *
 * @param {string} [root]  repo root; default `getProjectDir()`
 * @returns {string}
 */
export function defaultSkillInvocationsPath(root) {
  return resolveLedgerPath(DEFAULT_SKILL_INVOCATIONS_PATH, root);
}

// ---------------------------------------------------------------------------
// ValidationError
// ---------------------------------------------------------------------------

export class ValidationError extends Error {
  /**
   * @param {string} message
   * @param {string|undefined} field — optional field name that triggered the error
   */
  constructor(message, field) {
    super(message);
    this.name = 'ValidationError';
    this.field = field;
  }
}

// ---------------------------------------------------------------------------
// Validate
// ---------------------------------------------------------------------------

/**
 * Validate a skill-invocation record. Throws ValidationError on any constraint
 * violation. Does NOT mutate the input.
 *
 * Required fields: timestamp, event, skill, schema_version.
 * Optional: session_id, phase, trigger.
 *
 * @param {object} entry
 * @returns {object} the entry (unchanged) — validation is side-effect-free
 * @throws {ValidationError}
 */
export function validateSkillInvocation(entry) {
  if (!entry || typeof entry !== 'object') {
    throw new ValidationError('skill-invocation record must be a non-null object');
  }

  // schema_version
  if (entry.schema_version !== CURRENT_SCHEMA_VERSION) {
    throw new ValidationError(
      `schema_version must be ${CURRENT_SCHEMA_VERSION}, got: ${entry.schema_version}`,
      'schema_version',
    );
  }

  // timestamp
  if (typeof entry.timestamp !== 'string' || !entry.timestamp.trim()) {
    throw new ValidationError('timestamp must be a non-empty ISO 8601 string', 'timestamp');
  }
  if (Number.isNaN(Date.parse(entry.timestamp))) {
    throw new ValidationError(
      `timestamp is not a valid ISO 8601 date: ${entry.timestamp}`,
      'timestamp',
    );
  }

  // event
  if (!VALID_EVENTS.includes(entry.event)) {
    throw new ValidationError(
      `event must be one of ${VALID_EVENTS.join('|')}, got: ${entry.event}`,
      'event',
    );
  }

  // skill
  if (typeof entry.skill !== 'string' || !entry.skill.trim()) {
    throw new ValidationError('skill must be a non-empty string', 'skill');
  }

  // session_id (optional)
  if (
    entry.session_id !== undefined &&
    entry.session_id !== null &&
    typeof entry.session_id !== 'string'
  ) {
    throw new ValidationError('session_id must be a string or null', 'session_id');
  }

  // phase (optional)
  if (
    entry.phase !== undefined &&
    entry.phase !== null &&
    typeof entry.phase !== 'string'
  ) {
    throw new ValidationError('phase must be a string or null', 'phase');
  }

  // trigger (optional)
  if (entry.trigger !== undefined && !VALID_TRIGGERS.includes(entry.trigger)) {
    throw new ValidationError(`trigger must be one of ${VALID_TRIGGERS.join('|')}`, 'trigger');
  }

  return entry;
}

// ---------------------------------------------------------------------------
// Normalize
// ---------------------------------------------------------------------------

/**
 * Normalize a skill-invocation record read from disk. Applies defaults for
 * optional fields so callers can treat legacy and new entries uniformly.
 * Does NOT throw — malformed entries are passed through unchanged.
 *
 * @param {object} entry
 * @returns {object} entry with optional fields defaulted to null / CURRENT_SCHEMA_VERSION
 */
export function normalizeSkillInvocation(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  return {
    ...entry,
    schema_version: entry.schema_version ?? CURRENT_SCHEMA_VERSION,
    session_id: entry.session_id ?? null,
    phase: entry.phase ?? null,
  };
}

// ---------------------------------------------------------------------------
// Append
// ---------------------------------------------------------------------------

/**
 * Append a single skill-invocation record to a JSONL file.
 *
 * Steps:
 *   1. Stamp schema_version if missing.
 *   2. Normalize (apply optional-field defaults).
 *   3. Validate — throws ValidationError on bad input.
 *   4. Serialize to JSON + newline.
 *   5. mkdir(dirname, recursive: true).
 *   6. appendFile (POSIX append <= PIPE_BUF is atomic for typical JSONL lines).
 *
 * @param {string} filePath — absolute path to target .jsonl file
 * @param {object} entry — candidate skill-invocation record
 * @returns {Promise<object>} the validated + normalized entry that was written
 * @throws {ValidationError} when the entry fails schema validation
 */
export async function appendSkillInvocation(filePath, entry) {
  const stamped = {
    ...entry,
    schema_version: entry?.schema_version ?? CURRENT_SCHEMA_VERSION,
  };
  const normalized = normalizeSkillInvocation(stamped);
  const validated = validateSkillInvocation(normalized);
  const line = JSON.stringify(validated) + '\n';
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, line, 'utf8');
  return validated;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

/**
 * Read all valid skill-invocation records from a JSONL file. Malformed lines
 * are skipped with a stderr warning — never throws.
 *
 * @param {string} filePath — absolute path to target .jsonl file
 * @returns {Promise<object[]>} array of normalized skill-invocation records
 */
export async function readSkillInvocations(filePath) {
  if (!existsSync(filePath)) return [];
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    process.stderr.write(`[skill-invocations-schema] WARN: could not read ${filePath}: ${err?.message ?? err}\n`);
    return [];
  }
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  const entries = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      entries.push(normalizeSkillInvocation(parsed));
    } catch {
      process.stderr.write(`[skill-invocations-schema] WARN: skipping malformed JSONL line: ${line.slice(0, 120)}\n`);
    }
  }
  return entries;
}

let warnedAboutCountSkillInvocationsBySession = false;

/**
 * Count the `selected` rows per `session_id` (#1835). A Skill call is a tool
 * call (`hooks/skill-invocation-telemetry.mjs`, PreToolUse `Skill`), so a
 * session that has a row was doing something even when no turn completed —
 * measured 2026-10-27: a session cleared before its first Stop left only
 * lifecycle events in events.jsonl but two rows here. A typed command is no tool
 * call and is not counted.
 *
 * Reads synchronously and never throws.
 * A missing file is a readable zero (the hook creates it on the first Skill
 * call); a file that exists but cannot be read is `readable: false`, and the
 * caller must then treat the session's activity as not measured.
 *
 * @deprecated Use `countSkillInvocationsAcrossFiles` in `session-close-backfill.mjs`.
 * @param {string} filePath — absolute path, e.g. {@link defaultSkillInvocationsPath}
 * @param {(p: string, enc: string) => string} [readFileSync] — test seam
 * @returns {{counts: Map<string, number>, readable: boolean}}
 */
export function countSkillInvocationsBySession(filePath, readFileSync = fsReadFileSync) {
  if (!warnedAboutCountSkillInvocationsBySession) {
    warnedAboutCountSkillInvocationsBySession = true;
    console.warn('countSkillInvocationsBySession is deprecated. Use countSkillInvocationsAcrossFiles from scripts/lib/session-close-backfill.mjs.');
  }
  const counts = new Map();
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    return { counts, readable: err?.code === 'ENOENT' };
  }
  for (const line of String(raw).split('\n')) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row === null || typeof row !== 'object' || row.event !== 'selected' || isTypedInvocation(row)) continue;
    if (typeof row.session_id !== 'string' || row.session_id === '') continue;
    counts.set(row.session_id, (counts.get(row.session_id) ?? 0) + 1);
  }
  return { counts, readable: true };
}
