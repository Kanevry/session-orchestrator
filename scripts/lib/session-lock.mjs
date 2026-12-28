/**
 * session-lock.mjs — distributed session-lock with TTL (issue #330).
 *
 * Provides atomic acquire/release/inspect for a per-repo session.lock file
 * stored at `.orchestrator/session.lock`. Prevents concurrent deep sessions
 * from stomping each other's metrics writes and wave executor state.
 *
 * Design principles:
 *  - No-throw: every exported function catches filesystem errors and returns a
 *    structured failure object instead of propagating exceptions.
 *  - Atomic writes: acquire() writes to a temp file then renames, giving a
 *    single syscall that is either visible or not on POSIX systems.
 *  - Cross-host aware: PID liveness checks are skipped when the lock came from
 *    a different hostname (can't signal a remote process).
 *  - Decision deferred: acquire() reports stale locks but does NOT auto-clear
 *    them. session-start handles the recovery AUQ flow (W3-C3).
 *  - Owner-proof, not just id-match (#906-class fix): the semantic session id
 *    is NOT globally unique (the id-counter can hand out the same
 *    `<branch>-<date>-<mode>-<n>` to two different session processes on the
 *    same day). `buildLockOwnerProof()` / `isLockOwnedByProof()` verify
 *    ownership via a SECOND identity factor (pid + host + started_at)
 *    instead of trusting a session_id/semantic_session_id match alone. See
 *    their JSDoc for the fail-closed contract and factor-choice rationale.
 *
 * BARREL CONTRACT (#630 A1 barrel-preserving split, #990):
 *   Thin barrel — re-exports every public symbol of the split submodules.
 *   Import from here; helpers the submodules export only to each other are
 *   not part of the public API. Exception: modules that every hook call loads
 *   (hooks/dispatch.mjs routes) import the one submodule they need, because
 *   loading the whole barrel costs CPU time on each tool call.
 *
 * @see scripts/lib/session-lock/staleness.mjs       constants, isLockLive, readLock, readLockDetailed, checkStale
 * @see scripts/lib/session-lock/primary-write.mjs   mutatePrimaryLock, reportStaleAcquireGuard
 * @see scripts/lib/session-lock/owner-proof.mjs     buildLockOwnerProof, isLockOwnedByProof, writeOwnerProof, loadOwnerProof
 * @see scripts/lib/session-lock/release-marker.mjs  writeReleaseMarker, hasReleaseMarker, readReleaseMarker, clearReleaseMarker
 * @see scripts/lib/session-lock/tombstones.mjs      sweepLockLeftovers
 * @see scripts/lib/session-lock/acquire-release.mjs acquire, forceAcquire, release
 * @see scripts/lib/session-lock/heartbeat.mjs       updateHeartbeat, enrichOwnedSessionLock
 *
 *   Import edges point one way (no cycle): staleness ← primary-write,
 *   owner-proof, release-marker ← tombstones ← acquire-release, heartbeat.
 *
 *   It also re-exports the STATE.md write-lock from ./locks/state-md-lock.mjs.
 *   That module imports shared primitives from leaf modules to avoid a cycle.
 *   The staging mutex remains part of the public API until 6.0.0.
 *
 * No external dependencies — Node 20+ stdlib only.
 */

// isPidAliveOnHost moved into file-lock.mjs in #630 (the file-lock primitive
// owns it so the dependency edge points file-lock → io, never the reverse).
// Re-exported here so existing importers (agent-status historically,
// session-discovery's forensic note, memory-proposals historically, and any
// external caller) keep resolving `isPidAliveOnHost` from session-lock.mjs.
export { isPidAliveOnHost } from './file-lock.mjs';

// ---------------------------------------------------------------------------
// Re-exports — STATE.md write-lock (#630 split).
// ---------------------------------------------------------------------------

export {
  STATE_LOCK_PATH,
  DEFAULT_STATE_LOCK_TIMEOUT_MS,
  STATE_LOCK_POLL_MS,
  acquireStateLock,
  releaseStateLock,
  withStateMdLock,
} from './locks/state-md-lock.mjs';

// Staging mutex kept for consumers until 6.0.0 (#2480), unused in this repo.
export {
  STAGING_FENCE_LOCK_PATH,
  DEFAULT_STAGING_FENCE_LOCK_TIMEOUT_MS,
  STAGING_FENCE_LOCK_POLL_MS,
  acquireStagingFenceLock,
  releaseStagingFenceLock,
  withStagingFenceLock,
} from './locks/staging-fence-lock.mjs';

// ---------------------------------------------------------------------------
// Re-exports — session lock (#990 split).
// ---------------------------------------------------------------------------

export {
  DEFAULT_TTL_HOURS,
  LOCK_PATH,
  FUTURE_HEARTBEAT_TOLERANCE_MS,
  isLockLive,
  readLock,
  readLockDetailed,
  checkStale,
} from './session-lock/staleness.mjs';

export { mutatePrimaryLock, reportStaleAcquireGuard } from './session-lock/primary-write.mjs';

export {
  OWNER_PROOF_RELPATH,
  buildLockOwnerProof,
  isLockOwnedByProof,
  writeOwnerProof,
  loadOwnerProof,
} from './session-lock/owner-proof.mjs';

export {
  RELEASE_MARKER_RELDIR,
  writeReleaseMarker,
  hasReleaseMarker,
  readReleaseMarker,
  clearReleaseMarker,
} from './session-lock/release-marker.mjs';

export { LOCK_LEFTOVER_MIN_AGE_MS, sweepLockLeftovers } from './session-lock/tombstones.mjs';

export { acquire, forceAcquire, release } from './session-lock/acquire-release.mjs';

export { updateHeartbeat, enrichOwnedSessionLock } from './session-lock/heartbeat.mjs';
