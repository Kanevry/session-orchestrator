/**
 * session-lock/staleness.mjs — read the session lock and judge its liveness.
 *
 * Split out of session-lock.mjs (#990), which re-exports the public symbols.
 * Leaf of the split: imports no sibling submodule.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hostnamesMatch, lockHostCandidate } from '../host-identity.mjs';
import { isLockShape, isValidLockTtlHours } from '../session-lock-shape.mjs';

export const DEFAULT_TTL_HOURS = 4;
export const LOCK_PATH = '.orchestrator/session.lock';

/**
 * How far in the future a `last_heartbeat` may lie and still count as live
 * (#1494). Every heartbeat is stamped by `Date.now()` on the writing host, so
 * on one host it is never ahead of the clock unless that clock was stepped
 * backwards (NTP at boot, a manual change) — the tolerance absorbs such a step
 * and cross-host skew on a shared checkout. Ceiling (BV-004): a clock stepped
 * back by more than 5 minutes makes every live lock written just before it read
 * as stale, and the next SessionStart reclaims it. Revisit if a `reclaimed`
 * event follows a clock step on a host whose previous session was still running.
 *
 * Exported as the ONE copy of this tolerance (#1505.1/.2): the session registry
 * (`session-registry.mjs` `_ageMinutes`) and the lock reaper (`lock-reaper.mjs`
 * `ageHoursOf`, `currentSessionAgeHours`) apply the same future-stamp rule.
 */
export const FUTURE_HEARTBEAT_TOLERANCE_MS = 5 * 60 * 1000;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

// isPidAliveOnHost lives in file-lock.mjs (#630) and is re-exported by the
// session-lock.mjs barrel. It is a SAME-HOST PID liveness probe (POSIX signal-0). It is
// NOT the discovery-path liveness check — since Epic #583 the discovery
// decision tree uses heartbeat-age via {@link isLockLive} instead, because the
// `pid` recorded on a session.lock is the *ephemeral hook subprocess* PID.
// Primary-session liveness never consults it: `acquire()` stopped doing so in
// #744/#1137 and `checkStale()` in #1151. The leftover sweep does use it for
// the short-lived .write mutex/tmp bodies, whose PID IS the actual writer.
// File-lock's stale-override path and lock-reaper.mjs also use it; see
// file-lock.mjs for the full @forensic + PID-recycle trade-off note.

/**
 * Resolve the absolute path to the lock file.
 * @param {string|undefined} repoRoot
 * @returns {string}
 */
export function lockPathFor(repoRoot) {
  return path.join(repoRoot ?? process.cwd(), LOCK_PATH);
}

/**
 * Return the current time as an ISO-8601 string.
 * @returns {string}
 */
export function nowIso() {
  return new Date().toISOString();
}

/**
 * Determine whether a lock's TTL has expired.
 * @param {{ started_at: string, ttl_hours: number }} lock
 * @returns {boolean}
 */
function isTtlExpired(lock) {
  const age = Date.now() - Date.parse(lock.started_at);
  return age > lock.ttl_hours * 3600 * 1000;
}

/**
 * Compute the age of a lock in fractional hours.
 * Returns null if started_at is unparseable.
 * @param {{ started_at: string }} lock
 * @returns {number|null}
 */
export function lockAgeHours(lock) {
  const ts = Date.parse(lock.started_at);
  if (Number.isNaN(ts)) return null;
  return (Date.now() - ts) / (3600 * 1000);
}

/**
 * Compute the age of a lock's heartbeat in fractional minutes.
 *
 * This is the diagnostic counterpart to `isLockLive()` — the SAME quantity the
 * liveness rule thresholds against, surfaced as a number so callers (the
 * Phase-1.2 stale-lock AUQ, recovery diagnostics) can report WHY a lock was
 * classified stale instead of asserting a PID verdict the lock cannot support
 * (#1137). Reads `last_heartbeat` only, like `isLockLive()`: a lock without one
 * has no heartbeat age, so this returns `null` rather than an age invented from
 * `started_at` (#595, 2026-10-02 — the v1 fallback is gone).
 *
 * @param {{ last_heartbeat?: string }} lock
 * @returns {number|null} minutes since the last heartbeat, or null when the lock
 *   carries no parseable `last_heartbeat`.
 */
export function heartbeatAgeMinutes(lock) {
  if (!lock || typeof lock !== 'object') return null;
  if (typeof lock.last_heartbeat !== 'string' || lock.last_heartbeat.length === 0) return null;
  const ts = Date.parse(lock.last_heartbeat);
  if (Number.isNaN(ts)) return null;
  return (Date.now() - ts) / (60 * 1000);
}

/**
 * Parse lock file contents into an object. Returns null on any parse error.
 *
 * Schema v2 (Epic #583, W2-I3): adds `last_heartbeat` (optional, populated by
 * `updateHeartbeat()`) + `semantic_session_id` (optional, populated when the
 * `session_id` field carries a UUID and the caller wants to preserve the
 * always-semantic id alongside it).
 *
 * A lock WITHOUT `last_heartbeat` (#595 sunset, 2026-10-02) is returned as-is:
 * its heartbeat is no longer filled in from `started_at`, and it is deliberately not
 * rejected either. It stays VISIBLE — `readLockDetailed()` reports `ok` and
 * `acquire()` classifies it `stale-heartbeat` (heartbeat age `null`), which
 * lets the SessionStart bootstrap reclaim it — while `isLockLive()` reads it
 * as not live. Rejecting it here would make it `corrupt`: still reclaimable
 * (`acquire()` reports `corrupt` since 2026-10-02 — until then the
 * create-or-fail hit EEXIST and the vanished-race branch answered `active`
 * with `existingLock: null` on every attempt, wedging the repo), but invisible
 * to every `readLock()` caller, which would lose its session_id, host and
 * started_at. No writer has produced such a lock since Epic #583:
 * `buildLock()`, the hook bootstrap and `updateHeartbeat()` all set
 * `last_heartbeat`.
 *
 * @param {string} raw
 * @returns {object|null}
 */
export function parseLock(raw) {
  try {
    const obj = JSON.parse(raw);
    // The six-field predicate lives in ONE place (#1153 P7) — see
    // `../session-lock-shape.mjs` for the other consumer and the fail-open
    // drift this sharing prevents.
    // semantic_session_id stays undefined when absent — callers that need it
    // should fall back to session_id.
    return isLockShape(obj) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * Determine whether a lock is "live" based on its last_heartbeat freshness
 * relative to TTL. Replaces PID-liveness as the primary discovery-time
 * liveness check (Epic #583, W1-D1 + W1-D4 consensus): the writer-process
 * PID is the *hook* PID, not the session PID, so PID-liveness incorrectly
 * filtered out locks whose semantic owner (the Claude harness process) was
 * still alive.
 *
 * Liveness rule: a lock is live when (now - last_heartbeat) < ttl_hours.
 *
 * No `started_at` fallback (#595 sunset, 2026-10-02): a lock with no
 * `last_heartbeat` is NOT live — nothing is heartbeating it, so it must not
 * hold the repo for a TTL window counted from its start. The rule is mirrored
 * in `scripts/lib/harness-audit/categories/category4.mjs` `lockIsLive()`, and
 * `tests/lib/lock-ttl-parity.test.mjs` holds the two to identical verdicts.
 * See `skills/_shared/state-ownership.md` § Schema v1 Sunset.
 *
 * A heartbeat stamped more than {@link FUTURE_HEARTBEAT_TOLERANCE_MS} in the
 * future is NOT live either (#1494): `now - heartbeat` went negative, stayed
 * below every TTL, and such a lock — a hand edit, a clock stepped backwards —
 * held the repo until the wall clock caught up, a year for a year-ahead stamp.
 * Same rule as the orphan-reaper's throttle marker (#1487,
 * `orphan-reaper/scan-throttle.mjs` `shouldScanNow`), plus a tolerance: a
 * marker in the future only costs one extra scan, a lock misread as dead is
 * taken over while its owner still runs.
 *
 * @param {{ last_heartbeat: string, ttl_hours?: number }} lock
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isLockLive(lock, nowMs = Date.now()) {
  if (!lock || typeof lock !== 'object') return false;
  if (typeof lock.last_heartbeat !== 'string' || lock.last_heartbeat.length === 0) return false;
  const heartbeatMs = Date.parse(lock.last_heartbeat);
  if (Number.isNaN(heartbeatMs)) return false;
  if (heartbeatMs > nowMs + FUTURE_HEARTBEAT_TOLERANCE_MS) return false;
  const ttlHours = typeof lock.ttl_hours === 'number' ? lock.ttl_hours : DEFAULT_TTL_HOURS;
  if (!isValidLockTtlHours(ttlHours)) return false;
  const ttlMs = ttlHours * 3600 * 1000;
  return (nowMs - heartbeatMs) < ttlMs;
}

/**
 * Read the lock file without modifying it.
 * Returns the parsed lock object, or null if absent or unparseable.
 * Never throws.
 *
 * BACK-COMPAT CONTRACT (load-bearing — grep-verified 2026-07-29):
 *   A bare `grep -rn "readLock("` over scripts/ + hooks/ reports 14 hits, but
 *   6 of those are comment/JSDoc mentions, not calls. Filtering them out —
 *   `grep -rn "readLock(" --include='*.mjs' scripts/ hooks/ | grep -v
 *   "scripts/lib/session-lock.mjs" | grep -vE ':\s*(\*|//)' | wc -l` → 8 real
 *   production call sites across 6 files (lock-reaper, peer-discovery,
 *   session-close-backfill, session-discovery, sessions-staleness-banner,
 *   vault-status/board-writer). The tests/ figure has the same caveat: of the
 *   45 raw hits, ~11 are comments and 3 are local same-named test doubles.
 *   Counting raw grep hits as call sites OVERSTATES the surface — the number
 *   is smaller than first briefed, but every one of those 8 relies on the
 *   "absent/unreadable/corrupt all collapse to null" contract below, so the
 *   conclusion is unchanged. This function's signature and null behaviour
 *   MUST stay byte-for-byte identical — the discriminated read that
 *   distinguishes those three cases is the NEW, additive `readLockDetailed()`
 *   below; `readLock()` is now a thin projection of it back onto the legacy
 *   contract (RCR-007: changing the 59-call-site contract itself would be a
 *   public-API break, not a same-scope fix).
 *
 * @param {{ repoRoot?: string }} [opts]
 * @returns {{ session_id: string, started_at: string, mode: string, pid: number, host: string, ttl_hours: number } | null}
 */
export function readLock(opts = {}) {
  const detailed = readLockDetailed(opts);
  return detailed.status === 'ok' ? detailed.lock : null;
}

/**
 * Read the lock file and DISCRIMINATE why it might not yield a usable lock —
 * additive alongside `readLock()` (see its back-compat contract note above),
 * which collapses every non-ok case to `null`. That collapse is exactly how
 * a vanished/unreadable lock has read as "no lock" instead of "anomaly"
 * throughout this session's investigation (#906-class incident).
 *
 * Four discriminated outcomes:
 *   - `{ status: 'absent' }` — the file does not exist (ENOENT). This is the
 *     ONLY case that should be treated as "no lock, proceed as if free".
 *   - `{ status: 'unreadable', error }` — the file exists but could not be
 *     read (e.g. EACCES, EISDIR). Distinct from `absent` on purpose: an
 *     unreadable lock is an ANOMALY a caller may want to surface, not a
 *     green light to acquire.
 *   - `{ status: 'corrupt', raw }` — the file was read but its contents
 *     failed `parseLock()` (invalid JSON, or valid JSON missing the required
 *     shape). `raw` is included so a caller can log/diagnose without a
 *     second read.
 *   - `{ status: 'ok', lock }` — the file was read and parsed successfully.
 *
 * Never throws.
 *
 * @param {{ repoRoot?: string }} [opts]
 * @returns {
 *   { status: 'absent' } |
 *   { status: 'unreadable', error: string } |
 *   { status: 'corrupt', raw: string } |
 *   { status: 'ok', lock: object }
 * }
 */
export function readLockDetailed(opts = {}) {
  const lockFile = lockPathFor(opts.repoRoot);
  let raw;
  try {
    raw = fs.readFileSync(lockFile, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 'absent' };
    }
    return { status: 'unreadable', error: err.message };
  }

  const lock = parseLock(raw);
  if (lock === null) {
    return { status: 'corrupt', raw };
  }
  return { status: 'ok', lock };
}

/**
 * Inspect the lock file and compute staleness metadata.
 *
 * @param {{ repoRoot?: string }} [opts]
 * @returns {{
 *   exists: boolean,
 *   lock: object|null,
 *   ageHours: number|null,
 *   ttlExpired: boolean,
 *   heartbeatAgeMinutes: number|null,
 *   host: string|null,
 *   sameHost: boolean,
 *   isLive: boolean
 * }}
 */
export function checkStale({ repoRoot } = {}) {
  const lock = readLock({ repoRoot });

  if (lock === null) {
    return {
      exists: false,
      lock: null,
      ageHours: null,
      ttlExpired: false,
      heartbeatAgeMinutes: null,
      host: null,
      sameHost: false,
      isLive: false,
    };
  }

  const ageHours = lockAgeHours(lock);
  const ttlExpired = isTtlExpired(lock);
  // #1072: alias-aware, not a raw os.hostname() comparison — this machine's
  // hostname flips spelling, which made `sameHost` false for its own lock.
  const sameHost = hostnamesMatch(lockHostCandidate(lock), os.hostname());
  // NO `pidAlive` FIELD (#1151). #1137 kept it as an always-null shape stub;
  // nothing ever read it — measured @ f0766e1, zero production readers
  // repo-wide. Probing isPidAliveOnHost(lock.pid) answered a question about the
  // ephemeral writer subprocess, not the session: 2026-08-23, 7 of 7 recorded
  // pids were dead, including the lock of the session that was heartbeating at
  // that very moment, so a `false` here read as "the session is dead" and was
  // wrong every time. `isLive` is the verdict and `heartbeatAgeMinutes` the
  // magnitude behind it. `isPidAliveOnHost` itself stays exported —
  // file-lock.mjs and lock-reaper.mjs are legitimate callers, where the pid IS
  // the process being asked about.
  // Heartbeat-based liveness (#744) — the SAME check acquire()'s
  // classifyExisting uses as its sole active gate, surfaced here so callers of
  // checkStale() (recovery-flow diagnostics) can observe it directly.
  const isLive = isLockLive(lock);

  return {
    exists: true,
    lock,
    ageHours,
    ttlExpired,
    heartbeatAgeMinutes: heartbeatAgeMinutes(lock),
    host: lock.host,
    sameHost,
    isLive,
  };
}
