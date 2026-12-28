/**
 * session-lock/owner-proof.mjs — build, compare, write and load the proof that
 * a caller owns the session lock.
 *
 * Split out of session-lock.mjs (#990), which re-exports the public symbols.
 * The four proof functions stay together in this file on purpose: they share
 * one field triple and one fail-closed contract. Imports from ./staleness.mjs
 * only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomicSync } from '../io.mjs';
import { nowIso } from './staleness.mjs';

/**
 * Where the durable lock-ownership proof lives, relative to the repo root
 * (#987 Part 1). `.orchestrator/runtime/` is machine-local, gitignored state —
 * the proof must survive across hook subprocesses of the SAME logical session
 * but never travel via VCS.
 */
export const OWNER_PROOF_RELPATH = '.orchestrator/runtime/lock-owner-proof.json';

/**
 * Extract an ownership-proof object from a lock — the field-name translation
 * layer `isLockOwnedByProof()` expects. Intended usage: a caller that just
 * created/observed a lock IT WROTE (the `lock` returned by
 * `acquire()`/`forceAcquire()`, or a `readLock()`/`readLockDetailed()` taken
 * immediately after) calls this ONCE at genesis time and persists the
 * RESULT — not the raw lock — as its durable "I own this" evidence. Later,
 * a different process invocation (e.g. a subsequent hook subprocess in the
 * same logical session) can present that persisted proof to
 * `isLockOwnedByProof()` against whatever lock is on disk AT THAT TIME.
 *
 * Pure, no-throw. Returns `null` (never a partial object) when any of the
 * three required fields is missing or the wrong type — a caller cannot
 * construct a proof from a lock it cannot fully observe.
 *
 * @param {object|null} lock
 * @returns {{ pid: number, host: string, startedAt: string } | null}
 */
export function buildLockOwnerProof(lock) {
  if (!lock || typeof lock !== 'object') return null;
  const { pid, host, started_at: startedAt } = lock;
  if (typeof pid !== 'number') return null;
  if (typeof host !== 'string' || host.length === 0) return null;
  if (typeof startedAt !== 'string' || startedAt.length === 0) return null;
  return { pid, host, startedAt };
}

/**
 * Verify that a caller genuinely owns a lock, using a SECOND identity factor
 * beyond the (non-unique) session_id / semantic_session_id.
 *
 * WHY THIS EXISTS (#906-class bug, this session's root-cause finding): the
 * semantic session id (`<branch>-<date>-<mode>-<n>`) is NOT globally unique
 * — the id-counter can hand out the SAME id to two different session
 * processes on the same day (live-observed collisions this session:
 * `main-2026-07-29-deep-1` and `main-2026-07-29-session-1`, each assigned
 * twice). `hooks/on-session-end.mjs`'s `ownBySemanticStrict` path currently
 * decides lock ownership from that colliding id alone and can delete a
 * LIVE, foreign session's lock as a result. `release()`'s pre-existing
 * `existing.session_id !== sessionId` check (acquire-release.mjs) is a TOCTOU re-read
 * guard — it re-derives the exact same potentially-colliding key, so it
 * catches "the lock changed between my two reads" but NOT "the lock I'm
 * looking at was never mine to begin with". This function is the missing
 * proof.
 *
 * FACTOR CHOICE — pid + host + started_at, never session_id:
 *   - `host` is required first: liveness/identity cannot be asserted across
 *     machines anyway (see `isPidAliveOnHost`), so a lock written on a
 *     DIFFERENT host is rejected outright, no further comparison needed.
 *   - `pid` alone is not unique on a long-lived host — the OS recycles PIDs
 *     once the original process exits — so it cannot carry the proof by
 *     itself.
 *   - `started_at` is the actual discriminator: its ISO-8601-with-
 *     milliseconds value is knowable ONLY to a caller that was PRESENT at
 *     lock-creation time (it wrote the lock itself, or read it back
 *     immediately after `acquire()`/`forceAcquire()` returned). A same-day
 *     semantic-id collision from an unrelated process has, with
 *     overwhelming probability, a DIFFERENT millisecond `started_at` — this
 *     is exactly the discriminator the id-collision case lacks.
 *   - Combined, `pid + host + started_at` is a proof of PRESENCE AT GENESIS,
 *     not a re-assertion of the same collidable name.
 *
 * FAIL-CLOSED CONTRACT: any missing/malformed field on EITHER side (the
 * live lock or the caller's proof) returns `false`. This function must
 * never answer "true" when it cannot actually confirm ownership — silently
 * defaulting to permissive on incomplete data is the exact fail-open shape
 * this session exists to close (see the `console.log + process.exit()`
 * stdout-truncation rule and the exit-code-to-JSON-migration rule in this
 * repo's reconciled learnings for the same failure class in other guards).
 *
 * @param {object|null} lock  The CURRENT on-disk lock (e.g. from `readLock()`).
 * @param {{ pid: number, host: string, startedAt: string }|null} proof
 *   Typically the return value of `buildLockOwnerProof()` captured at
 *   genesis time. NEVER re-derive this from `process.pid`/`os.hostname()`
 *   at check-time — the checking process is very likely a DIFFERENT
 *   subprocess (each hook invocation is its own process) than the one that
 *   originally wrote the lock.
 * @returns {boolean} true only when pid, host, AND started_at all match
 *   exactly between `lock` and `proof`.
 */
export function isLockOwnedByProof(lock, proof) {
  if (!lock || typeof lock !== 'object') return false;
  if (!proof || typeof proof !== 'object') return false;

  const { pid: lockPid, host: lockHost, started_at: lockStartedAt } = lock;
  const { pid: proofPid, host: proofHost, startedAt: proofStartedAt } = proof;

  if (typeof lockPid !== 'number' || typeof proofPid !== 'number') return false;
  if (typeof lockHost !== 'string' || lockHost.length === 0) return false;
  if (typeof proofHost !== 'string' || proofHost.length === 0) return false;
  if (typeof lockStartedAt !== 'string' || lockStartedAt.length === 0) return false;
  if (typeof proofStartedAt !== 'string' || proofStartedAt.length === 0) return false;

  return lockPid === proofPid && lockHost === proofHost && lockStartedAt === proofStartedAt;
}

export function isSameLockGeneration(expected, actual) {
  return actual?.session_id === expected?.session_id &&
    isLockOwnedByProof(actual, buildLockOwnerProof(expected));
}

/**
 * Persist the ownership proof of a just-written lock to
 * `.orchestrator/runtime/lock-owner-proof.json` (#987 Part 1 — proof
 * persistence at lock genesis; Part 2, the on-session-end consumption side,
 * is a separate change).
 *
 * Callers: `acquire()` / `forceAcquire()` on every `ok: true` lock write
 * (#1541, via withOwnerProof()), `updateHeartbeat()` after a tombstone
 * restore, and `bootstrapLock()` (hooks/_lib/lock-bootstrap.mjs) again
 * immediately after its enriched-lock write. In every case the `lock`
 * argument describes the on-disk lock, so the proof it yields will verify
 * via `isLockOwnedByProof()` against any later re-read of that same lock.
 *
 * Envelope shape (schema_version 1):
 *   {
 *     schema_version: 1,
 *     proof: { pid, host, startedAt },   // the ONLY field ever compared
 *     lock_session_id,                   // forensic-only
 *     semantic_session_id,               // forensic-only
 *     repo_root,                         // forensic-only
 *     written_at,                        // forensic-only
 *   }
 *
 * INVARIANT: only `proof` may ever participate in an ownership comparison.
 * `lock_session_id` / `semantic_session_id` rotate per session and the
 * semantic form COLLIDES across same-day sessions — trusting them is exactly
 * the #906-class bug this proof exists to close. Consumers go through
 * `loadOwnerProof()`, which strips the envelope and returns the triple alone.
 *
 * No-throw. When the lock cannot yield a full proof (missing/mistyped
 * pid/host/started_at), this is a deliberate no-op: nothing is written and
 * `{ ok: false, reason: 'unproovable-lock' }` is returned — a partial proof
 * on disk would be a fail-open artifact.
 *
 * @param {{ repoRoot?: string, lock: object|null }} args
 * @returns {{ ok: true, path: string }
 *          |{ ok: false, reason: 'unproovable-lock' }
 *          |{ ok: false, reason: 'fs-error', error: string }}
 */
export function writeOwnerProof({ repoRoot, lock } = {}) {
  try {
    const proof = buildLockOwnerProof(lock);
    if (proof === null) {
      return { ok: false, reason: 'unproovable-lock' };
    }

    const root = repoRoot ?? process.cwd();
    const proofFile = path.join(root, OWNER_PROOF_RELPATH);
    const envelope = {
      schema_version: 1,
      proof,
      lock_session_id: typeof lock.session_id === 'string' ? lock.session_id : null,
      semantic_session_id:
        typeof lock.semantic_session_id === 'string' ? lock.semantic_session_id : null,
      repo_root: root,
      written_at: nowIso(),
    };

    const w = writeJsonAtomicSync(proofFile, envelope, { tmpPrefix: '.lock-owner-proof.tmp' });
    if (!w.ok) return w;
    return { ok: true, path: proofFile };
  } catch (err) {
    return { ok: false, reason: 'fs-error', error: err?.message ?? String(err) };
  }
}

/**
 * Load the persisted ownership proof written by `writeOwnerProof()` and
 * return the inner `{ pid, host, startedAt }` triple — nothing else from the
 * envelope ever escapes (the forensic fields must not leak into comparisons,
 * see the INVARIANT on `writeOwnerProof()`).
 *
 * FAIL-CLOSED, never throws: a missing file, unreadable file, malformed
 * JSON, an envelope without a `proof` object, or a proof with any
 * missing/mistyped field all return `null`. A `null` proof presented to
 * `isLockOwnedByProof()` yields `false` — the consumer degrades to
 * "cannot prove ownership", never to "assume ownership".
 *
 * Note the proof carries no self-expiry: a stale proof from a PREVIOUS
 * session is harmless by construction, because the triple it holds (its
 * millisecond `started_at` above all) will not match any newer lock —
 * `isLockOwnedByProof()` rejects it. See the stale-proof test in
 * tests/lib/session-lock.test.mjs.
 *
 * @param {{ repoRoot?: string }} args
 * @returns {{ pid: number, host: string, startedAt: string } | null}
 */
export function loadOwnerProof({ repoRoot } = {}) {
  try {
    const proofFile = path.join(repoRoot ?? process.cwd(), OWNER_PROOF_RELPATH);
    const raw = fs.readFileSync(proofFile, 'utf8');
    const envelope = JSON.parse(raw);
    if (!envelope || typeof envelope !== 'object') return null;

    const p = envelope.proof;
    if (!p || typeof p !== 'object') return null;
    if (typeof p.pid !== 'number') return null;
    if (typeof p.host !== 'string' || p.host.length === 0) return null;
    if (typeof p.startedAt !== 'string' || p.startedAt.length === 0) return null;

    return { pid: p.pid, host: p.host, startedAt: p.startedAt };
  } catch {
    return null;
  }
}
