/**
 * session-lock/heartbeat.mjs — refresh and enrich the owner's own lock.
 *
 * Split out of session-lock.mjs (#990), which re-exports the public symbols.
 */

import { isLockLive, lockPathFor, nowIso, readLock, readLockDetailed } from './staleness.mjs';
import { hasUsableSessionId, mutatePrimaryLock, writeLockAtomic } from './primary-write.mjs';
import { isSameLockGeneration, writeOwnerProof } from './owner-proof.mjs';
import { readLiveReclaimTombstone, restoreOwnedReclaimTombstone } from './tombstones.mjs';

/**
 * Refresh the owner's heartbeat under the shared primary mutation mutex.
 * Primary refresh and revival use tmp+rename after their owner check inside
 * the mutex. A live owned reclaim tombstone can restore a missing, corrupt
 * or expired primary. Returns false on contention, lack of a recoverable
 * owner record, or I/O failure. Never throws.
 *
 * #2073's former gaps among protocol participants:
 * (a) force-take cannot interleave with a heartbeat's read/write;
 * (b) revival never moves a lock out of the primary path;
 * (c) a killed reviver leaves the old primary intact (atomic tmp+rename);
 * (d) expiry crossing the TTL boundary cannot enable a concurrent takeover;
 * (e) hard-link errors return fs-error without changing the primary: this is
 * an I/O boundary, not a closed concurrency claim on no-hardlink filesystems.
 * On filesystems without hard links every mutation fails with fs-error.
 * A crash can leave .write.acquire behind: see mutatePrimaryLock's recovery
 * boundary. Hook callers report a persistent acquisition guard when the
 * heartbeat fails. The reaper also needs the mutex before archiving, even
 * after a blocked heartbeat ages past its TTL. A mixed-version writer that
 * ignores the mutex can still interfere; revisit on mixed-version starts.
 *
 * @param {{ repoRoot?: string, sessionId: string }} opts
 * @returns {boolean}
 */
export function updateHeartbeat({ repoRoot, sessionId } = {}) {
  if (!hasUsableSessionId(sessionId)) return false;
  const lockFile = lockPathFor(repoRoot);
  const readTarget = () => {
    const primary = readLockDetailed({ repoRoot });
    if (primary.status === 'unreadable') return null;
    const tombstone = isLockLive(primary.lock) ? null : readLiveReclaimTombstone(lockFile);
    const lock = tombstone?.lock ?? primary.lock;
    return lock?.session_id === sessionId ? { lock, primary, tombstone } : null;
  };
  try {
    // Avoid creating a guard or directory when no owned record is recoverable.
    const observed = readTarget();
    if (observed === null) return false;
    return mutatePrimaryLock(repoRoot, () => {
      const current = readTarget();
      if (current === null) return false;
      if ((observed.tombstone || current.tombstone) && !isSameLockGeneration(observed.lock, current.lock)) {
        return false;
      }
      const lock = { ...current.lock, last_heartbeat: nowIso() };
      if (current.tombstone === null) return writeLockAtomic(lockFile, lock).ok;
      const restored = restoreOwnedReclaimTombstone(current.tombstone, lock, lockFile, repoRoot, current.primary);
      if (restored.ok) writeOwnerProof({ repoRoot, lock: restored.lock });
      return restored.ok;
    }) === true;
  } catch {
    return false;
  }
}

/**
 * Enrich the owner's primary lock and persist its proof in the same mutation
 * pass (#2073). The bootstrap must not carry an earlier read across an await
 * and then overwrite a successor. No callback is exposed to callers, so this
 * helper cannot recursively acquire the mutex or run asynchronous work in it.
 *
 * @param {{ repoRoot?: string, sessionId: string, semanticSessionId?: string, claudePid?: number }} opts
 * @returns {object} success carries the actual written lock and proof result
 */
export function enrichOwnedSessionLock({ repoRoot, sessionId, semanticSessionId, claudePid } = {}) {
  if (!hasUsableSessionId(sessionId)) return { ok: false, reason: 'missing-session-id' };
  return mutatePrimaryLock(repoRoot, () => {
    const baseLock = readLock({ repoRoot });
    if (baseLock === null) return { ok: false, reason: 'no-lock' };
    if (baseLock.session_id !== sessionId) return { ok: false, reason: 'session-mismatch' };
    const lock = {
      ...baseLock,
      // Keep a concurrent prior heartbeat; enrichment must never age it back
      // to started_at after the session has already refreshed its lease.
      last_heartbeat: baseLock.last_heartbeat ?? baseLock.started_at,
      semantic_session_id: typeof semanticSessionId === 'string' && semanticSessionId.length > 0
        ? semanticSessionId : baseLock.session_id,
      ...(typeof claudePid === 'number' ? { claude_pid: claudePid } : {}),
    };
    const written = writeLockAtomic(lockPathFor(repoRoot), lock);
    if (!written.ok) return written;
    const proof = writeOwnerProof({ repoRoot, lock });
    return { ok: true, lock, ownerProof: proof };
  });
}
