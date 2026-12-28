/**
 * session-lock/primary-write.mjs — the primary mutation mutex and the two
 * writers of `session.lock`, plus the lock body they write.
 *
 * Split out of session-lock.mjs (#990), which re-exports the public symbols.
 * Imports from ./staleness.mjs only.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isValidLockTtlHours } from '../session-lock-shape.mjs';
import { tryAcquireFileLock, releaseFileLock } from '../file-lock.mjs';
import { sleepSync, writeJsonAtomicSync } from '../io.mjs';
import { recordHostAlias, stableHostname } from '../host-identity.mjs';
import { DEFAULT_TTL_HOURS, lockPathFor, nowIso } from './staleness.mjs';

/**
 * Serialize every primary-lock mutation (#2073) using the existing file-lock
 * primitive. A same-host dead-PID `.write` mutex is recovered only after its
 * mtime is at least two seconds old, checked under file-lock's `.acquire`.
 * Live, foreign and malformed mutexes stay busy. Heartbeat/enrichment take one
 * attempt; acquire, force and release retry for at most 100ms in 5ms steps.
 *
 * BV-004: `.write.acquire` is NEVER stolen, even after a crash: the lower
 * primitive's never-steal boundary remains. That residue requires quiescing
 * ALL writers before explicitly removing the exact abandoned sibling. A
 * recycled PID conservatively keeps a dead writer's mutex busy. Revisit on a
 * persistent `busy` after a crash or cleanup failure on a supported filesystem.
 * Mixed-version writers which ignore this protocol are not serialized; all
 * processes sharing a checkout must be upgraded together.
 * The reaper holds this same mutex while re-evaluating and archiving the
 * primary lock. Its later event write runs outside the critical section.
 *
 * @template T
 * @param {string|undefined} repoRoot
 * @param {() => T} mutate synchronous critical section; never calls this helper again
 * @param {number} [retryMs=0] bounded contention budget; heartbeat never waits
 * @returns {T|{ok: false, reason: string, error?: string}}
 */
export function mutatePrimaryLock(repoRoot, mutate, retryMs = 0) {
  const guardPath = `${lockPathFor(repoRoot)}.write`;
  try {
    // #2458: Use monotonic time for the deadline, wall time for lock age.
    const deadline = performance.now() + retryMs;
    // An attempt count independently bounds reentrant contention. No callback
    // runs until we own .write.
    const attempts = Math.ceil(retryMs / PRIMARY_WRITE_POLL_MS) + 1;
    for (let attempt = 0; ; attempt += 1) {
      const guard = tryAcquireFileLock(guardPath, {
        staleCheck: 'pid',
        minStaleAgeMs: PRIMARY_WRITE_MIN_AGE_MS,
        tmpPrefix: '.session.lock.write.tmp',
      });
      if (guard.acquired) break;
      if (guard.reason === 'fs-error') return { ok: false, reason: 'fs-error', error: guard.error };
      const remaining = deadline - performance.now();
      if (remaining <= 0 || attempt + 1 >= attempts) return { ok: false, reason: 'busy' };
      sleepSync(Math.min(PRIMARY_WRITE_POLL_MS, remaining));
    }
    try {
      return mutate();
    } finally {
      // A conforming contender cannot replace this mutex while our PID is
      // alive (a paused process is alive too; a killed one cannot later run
      // this finally). Avoid taking .acquire again: even brief contention on
      // cleanup could otherwise strand our LIVE .write in a long-lived caller.
      releaseFileLock(guardPath, { ownerGuard: false });
    }
  } catch (err) {
    return { ok: false, reason: 'fs-error', error: err.message };
  }
}

export const PRIMARY_WRITE_MIN_AGE_MS = 2000;
export const PRIMARY_WRITE_RETRY_MS = 100;
const PRIMARY_WRITE_POLL_MS = 5;

// Each hook invocation has its own Node process. Several failed mutations in
// one invocation (bootstrap, reaper, heartbeat) share a single diagnostic.
let reportedAcquireGuard;

/**
 * Report a persistent acquisition guard after a failed lock operation (#2127).
 * Await this in the hook so its explicit process.exit cannot discard the event.
 * BV-004: use the same two-second mtime floor as the writer mutex. The guard
 * normally spans one synchronous file-lock pass (even our retry budget is only
 * 100ms). A paused writer can exceed two seconds, so age is evidence of delay
 * only. Revisit if healthy passes repeatedly cross this floor on a shared FS.
 * @param {string} repoRoot
 * @returns {Promise<boolean>} true when this guard received the hook's warning
 */
export async function reportStaleAcquireGuard(repoRoot) {
  try {
    const lockPath = lockPathFor(repoRoot);
    const mutexPath = lockPath + '.write';
    const guardPath = mutexPath + '.acquire';
    const ageMs = Math.floor(Date.now() - fs.lstatSync(guardPath).mtimeMs);
    if (ageMs < PRIMARY_WRITE_MIN_AGE_MS) return false;
    if (reportedAcquireGuard !== undefined) return reportedAcquireGuard === guardPath;
    // Claim before the first await so concurrent callers cannot emit twice.
    reportedAcquireGuard = guardPath;
    const guard = path.basename(guardPath);
    const mutex = path.basename(mutexPath);
    try {
      process.stderr.write(
        `⚠ session-lock: ${guard} is ${ageMs}ms old and blocks ${mutex}. ` +
        'session.lock heartbeats may be frozen. Quiesce all writers and verify abandonment before removing the guard.\n',
      );
    } catch { /* a closed stderr must not suppress the ledger event */ }
    try {
      const { emitEvent } = await import('../events.mjs');
      await emitEvent('orchestrator.session.lock.stale_acquire_guard', {
        guard, mutex, age_ms: ageMs,
      }, { repoRoot: path.resolve(repoRoot ?? process.cwd()) });
    } catch { /* diagnostics are best-effort */ }
    return true;
  } catch { /* a transient guard may already be gone */ }
  return false;
}

/**
 * Build a fresh lock object from caller-supplied fields.
 *
 * Schema v2 (Epic #583, W2-I3): `last_heartbeat` is seeded equal to
 * `started_at`. Callers MUST call `updateHeartbeat()` on a known cadence
 * (session-start, inter-wave, session-end) to keep the lock alive past TTL.
 *
 * @param {{ sessionId: string, mode: string, ttlHours: number, semanticSessionId?: string }} args
 * @returns {object}
 */
export function buildLock({ sessionId, mode, ttlHours, semanticSessionId }) {
  const startedAt = nowIso();
  // Writing a session lock is the one moment we KNOW the current os.hostname()
  // belongs to this machine — record it so a later reading under a different
  // spelling can still be recognised as the same host (#1072). Best-effort:
  // recordHostAlias never throws, and a failed write only costs the alias.
  recordHostAlias();
  const lock = {
    session_id: sessionId,
    started_at: startedAt,
    last_heartbeat: startedAt,
    ...lockMetadata(mode, ttlHours, semanticSessionId),
    pid: process.pid,
    // `host` stays the RAW hostname — it is an on-the-wire event field
    // (orchestrator.session.lock.acquired) and feeds the privacy-hash contract.
    // `host_id` is the additive normalised twin every comparison reads (#1072).
    host: os.hostname(),
    host_id: stableHostname(),
  };
  if (lock.semantic_session_id === undefined) delete lock.semantic_session_id;
  return lock;
}

function lockMetadata(mode, ttlHours, semanticSessionId) {
  return {
    // mode and ttl_hours are coerced here because acquire()/forceAcquire() take
    // them from hand-written callers (dispatcher claimRepo, the phase-1.2 prose)
    // unchecked: `mode: undefined` vanished from the JSON and `ttlHours: null`
    // or "4" had the wrong type, so the lock failed isLockShape() — and a lock
    // that fails the shape is reclaimed as 'corrupt' by the next session even
    // while its heartbeat is fresh. 'unknown' classifies like any unknown mode
    // (parallel-ok, see the acquire() wrapper).
    mode: typeof mode === 'string' && mode.trim().length > 0 ? mode : 'unknown',
    ttl_hours: isValidLockTtlHours(ttlHours) ? ttlHours : DEFAULT_TTL_HOURS,
    semantic_session_id: typeof semanticSessionId === 'string' && semanticSessionId.length > 0
      ? semanticSessionId : undefined,
  };
}

export function refreshTombstoneLock(lock, mode, ttlHours, semanticSessionId) {
  return { ...lock, ...lockMetadata(mode, ttlHours, semanticSessionId), last_heartbeat: nowIso() };
}

/**
 * Atomically write a lock object to disk.
 * Uses a tmp file in a mkdtemp directory + rename to avoid a partial-write race.
 * @param {string} lockFile  Absolute path to the lock file.
 * @param {object} lock      Lock object to serialize.
 * @returns {{ ok: true } | { ok: false, reason: 'fs-error', error: string }}
 */
export function writeLockAtomic(lockFile, lock) {
  // Shared writer (#1865): same `<dir>/.session.lock.tmp.<12 hex>` sibling tmp,
  // plus the win32 rename retry and tmp cleanup on failure. Envelope is a
  // superset of the old one (adds `code`).
  return writeJsonAtomicSync(lockFile, lock, { tmpPrefix: '.session.lock.tmp' });
}

/**
 * Atomically create the session-lock file via tmp + hardlink (create-or-fail).
 *
 * TOCTOU fix (#590 Item 2): the previous fresh-acquire path used
 * `writeLockAtomic` (tmp + renameSync), which is last-writer-wins — two
 * concurrent SessionStart hooks that BOTH observed `readLock() === null` would
 * BOTH rename their tmp file over the lock and BOTH believe they acquired it.
 * `linkSync` is POSIX-atomic create-or-fail: exactly one concurrent caller wins
 * the create, every other caller gets EEXIST. This is the same idiom used by
 * the file-lock primitive (tryAcquireFileLock) backing the state-lock and
 * staging-fence-lock modules.
 *
 * Used by the no-existing-lock branch of {@link acquire} and by the
 * single-winner reclaim (`forceAcquire({ onlyIfNotLive: true })` →
 * `reclaimIfNotLive()`), which moves the old lock aside first and then needs
 * exactly this create-or-fail. All these operations hold the primary mutation
 * mutex (#2073). The overwrite paths (a plain `forceAcquire`, `updateHeartbeat()`)
 * keep using `writeLockAtomic` because they MUST replace an existing lock, not
 * fail on it.
 *
 * @param {string} lockFile  Absolute path to .orchestrator/session.lock.
 * @param {object} lock      Lock object to serialize.
 * @returns {{ ok: true } | { ok: false, reason: 'exists' } | { ok: false, reason: 'fs-error', error: string }}
 */
export function createSessionLockExclusive(lockFile, lock) {
  const dir = path.dirname(lockFile);
  let tmpFile;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const tmpSuffix = crypto.randomBytes(8).toString('hex');
    tmpFile = path.join(dir, `.session.lock.create.tmp.${tmpSuffix}`);
    fs.writeFileSync(tmpFile, JSON.stringify(lock, null, 2) + '\n', { encoding: 'utf8' });
  } catch (err) {
    if (tmpFile) {
      try { fs.unlinkSync(tmpFile); } catch { /* best-effort */ }
    }
    return { ok: false, reason: 'fs-error', error: err.message };
  }

  try {
    fs.linkSync(tmpFile, lockFile);
    return { ok: true };
  } catch (err) {
    if (err.code === 'EEXIST') {
      return { ok: false, reason: 'exists' };
    }
    return { ok: false, reason: 'fs-error', error: err.message };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch { /* best-effort */ }
  }
}

/**
 * A `sessionId` is usable only when it is a non-blank string. ONE predicate,
 * shared by acquire() and forceAcquire(), so the two entry points cannot drift
 * apart again — they did: the guard existed on forceAcquire() alone until
 * 2026-09-11, leaving the primary path able to write an ownerless lock.
 *
 * @param {unknown} sessionId
 * @returns {boolean}
 */
export function hasUsableSessionId(sessionId) {
  return typeof sessionId === 'string' && sessionId.trim().length > 0;
}
