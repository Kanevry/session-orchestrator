/**
 * session-lock/acquire-release.mjs — take, force-take, reclaim and release the
 * session lock.
 *
 * Split out of session-lock.mjs (#990), which re-exports the public symbols.
 * Top of the split: no sibling submodule imports this one.
 *
 * Decision deferred: acquire() reports a stale or corrupt lock and never
 * clears it; the caller decides (design principles: session-lock.mjs header).
 */

import fs from 'node:fs';
import { classifyMode } from '../exclusivity-matrix.mjs';
import {
  DEFAULT_TTL_HOURS,
  heartbeatAgeMinutes,
  isLockLive,
  lockAgeHours,
  lockPathFor,
  parseLock,
  readLock,
  readLockDetailed,
} from './staleness.mjs';
import {
  PRIMARY_WRITE_RETRY_MS,
  buildLock,
  createSessionLockExclusive,
  hasUsableSessionId,
  mutatePrimaryLock,
  refreshTombstoneLock,
  writeLockAtomic,
} from './primary-write.mjs';
import { isLockOwnedByProof, isSameLockGeneration, writeOwnerProof } from './owner-proof.mjs';
import { clearReleaseMarker } from './release-marker.mjs';
import {
  liveReclaimTombstones,
  readLiveReclaimTombstone,
  restoreOwnedReclaimTombstone,
  restoreUnjudgeableTombstone,
  sweepLockLeftovers,
  tombstonePathFor,
  writeReclaimPrimaryExclusive,
} from './tombstones.mjs';

/**
 * Atomically acquire the session lock.
 *
 * Local-lock only. Exclusivity between sessions is decided by
 * `scripts/session-mode-gate.mjs` (#2337, #2341), not here.
 *
 * @param {object} args
 * @param {string} args.sessionId
 * @param {string} args.mode
 * @param {number} [args.ttlHours]
 * @param {string} [args.repoRoot]
 * @param {string} [args.semanticSessionId]
 *   Optional always-semantic session id (e.g., `<branch>-<date>-<mode>-<n>`).
 *   When `sessionId` is a UUID (Claude Code path) and a semantic id is also
 *   known, pass it here to be persisted alongside the UUID. Schema v2.
 * @param {boolean} [args.quiet=false]
 *   When true, the unknown-mode classify path SKIPS the `console.warn`-to-stderr
 *   while still defaulting the caller-class to 'parallel-ok'. Added for #592
 *   MED-2: the SessionStart hook (lock-bootstrap.mjs) must keep stderr empty,
 *   and previously pre-sanitised the mode locally to dodge this warn. This flag
 *   lets callers opt into silent unknown-mode handling without duplicating the
 *   mode-mapping logic. PURELY ADDITIVE — default (warn) behaviour is unchanged,
 *   and the raw `mode` is still persisted on the lock body either way.
 *
 * Returns one of:
 *   { ok: true, lock, exclusivityClass?, ownerProof }
 *       — lock created or restored from the caller's live reclaim tombstone.
 *         `ownerProof` reports the owner-proof rewrite that
 *         follows every successful lock write (#1541, see withOwnerProof()):
 *         `{ ok: true }` or `{ ok: false, reason }` — never thrown.
 *   { ok: false, reason: 'active', existingLock, ageHours, exclusivityClass? }
 *       — local lock held: its last_heartbeat is within ttl_hours. A readable
 *         live reclaim tombstone can supply `existingLock` if the primary is
 *         absent, corrupt or expired (#2141, #2145). `ageHours`
 *         is the age from `started_at` (null when unparseable). `existingLock`
 *         is null, `ageHours` null, only when a lost create race found the
 *         winner's lock already gone.
 *   { ok: false, reason: 'stale-heartbeat', existingLock, ageHours, heartbeatAgeMinutes, exclusivityClass? }
 *       — local lock stale: its last_heartbeat is older than ttl_hours. This is
 *         the ONLY stale reason (#1137). It replaced the `stale-pid-dead` /
 *         `stale-pid-alive` pair, which claimed a PID verdict the lock cannot
 *         support: the recorded `pid` is the ephemeral hook / `node -e`
 *         subprocess, dead within ~1s of genesis (measured 2026-08-23: 7 of 7
 *         recorded pids dead, INCLUDING the currently heartbeating session's
 *         own lock), so `stale-pid-alive` was unreachable same-host and every
 *         stale lock rendered as "confirmed dead" in the recovery AUQ.
 *   { ok: false, reason: 'corrupt', existingLock: null, exclusivityClass? }
 *       — a lock file is present but fails parseLock() (invalid JSON, or not
 *         the six-field lock shape), with no live reclaim tombstone.
 *         The SessionStart bootstrap reclaims it
 *         with one stderr WARN. Before 2026-10-02 this case answered 'active'
 *         with `existingLock: null` on every attempt and wedged the repo.
 *   { ok: false, reason: 'unreadable', existingLock: null, error, exclusivityClass? }
 *       — the lock path exists but cannot be read (EACCES, or a directory at
 *         the path: EISDIR). Nothing was written and the path is left as it
 *         is; the SessionStart bootstrap reports it (stderr WARN + a
 *         `orchestrator.session.lock.read_anomaly` event) instead of reclaiming
 *         it. Until #1494 this answered 'active' / existingLock:null silently.
 *   { ok: false, reason: 'missing-session-id' }
 *       — no usable `sessionId` given; NOTHING was written. Same reason string
 *         and same predicate as forceAcquire() (see its docblock for why an
 *         ownerless lock is worse than no lock). No `exclusivityClass`: the
 *         call never reached classification.
 *   { ok: false, reason: 'fs-error', error, exclusivityClass? }
 *       — filesystem failure
 *   { ok: false, reason: 'busy' }
 *       — session.lock.write or its .acquire guard stayed held for the bounded
 *         retry budget; no primary owner/liveness conclusion can be drawn
 *
 * `exclusivityClass` is the caller's own class, on every shape that got as far
 * as classification.
 *
 * The caller (session-start) decides whether to invoke forceAcquire() after
 * obtaining user consent.
 */
export function acquire(opts = {}) {
  if (!hasUsableSessionId(opts.sessionId)) return { ok: false, reason: 'missing-session-id' };
  return mutatePrimaryLock(opts.repoRoot, () => acquireGuarded(opts), PRIMARY_WRITE_RETRY_MS);
}

/** Caller holds the primary mutation mutex; also used by reclaim's fallback. */
function acquireGuarded({ sessionId, mode, ttlHours = DEFAULT_TTL_HOURS, repoRoot, semanticSessionId, quiet = false } = {}) {
  // -------------------------------------------------------------------------
  // Ownerless-lock guard. Measured 2026-09-11 in a tmp repoRoot:
  //   acquire({sessionId: undefined}) -> {ok:true}, lockfile written with NO
  //   `session_id` key at all; acquire({sessionId: ''}) -> {ok:true}, lockfile
  //   written with `"session_id": ""`. Both are the exact "present but owned by
  //   nobody" state forceAcquire()'s docblock below describes: every reader
  //   compares such a lock against its own id, finds no match, classifies it
  //   FOREIGN — and foreign is the classification that SKIPS enforcement.
  //   The guard lived only on forceAcquire(), the rare path (explicit
  //   stale-lock takeover); acquire() is the primary one. The production
  //   caller hooks/_lib/lock-bootstrap.mjs gates empty ids upstream, but the
  //   prose path skills/session-start/references/phase-1-2-session-lock.md
  //   calls acquire() straight from the coordinator LLM with no gate at all.
  // Placed FIRST, before classifyMode and before any fs work: nothing is
  // written. `exclusivityClass` is deliberately absent from this shape — the
  // caller's class is a property of a call that got far enough to be
  // classified, and this one did not.
  // -------------------------------------------------------------------------
  if (!hasUsableSessionId(sessionId)) {
    return { ok: false, reason: 'missing-session-id' };
  }

  // #1505.3: remove what a SIGKILLed writer or reclaimer left beside the lock.
  // Result-neutral and best-effort: it never reads or touches `session.lock`.
  try { sweepLockLeftovers({ repoRoot }); } catch { /* never blocks acquire */ }

  const lockFile = lockPathFor(repoRoot);

  // -------------------------------------------------------------------------
  // Safe classifyMode wrapper — unknown modes default to 'parallel-ok' (most
  // permissive) rather than propagating an exception into the try/catch below
  // where it would be silently turned into an 'fs-error'. A console.warn is
  // emitted for visibility UNLESS the caller passes `quiet: true` (#592 MED-2 —
  // lets lock-bootstrap.mjs keep stderr empty without pre-mapping the mode).
  // This call is intentionally OUTSIDE the main try/catch so that only
  // fs-errors reach the catch block.
  // -------------------------------------------------------------------------
  let callerClass;
  try {
    callerClass = classifyMode(mode);
  } catch {
    if (quiet !== true) {
      console.warn(
        `acquire: unknown mode "${mode}" — defaulting exclusivityClass to "parallel-ok". ` +
        'Add the mode to exclusivity-matrix.mjs if intentional.',
      );
    }
    callerClass = 'parallel-ok';
  }

  // -------------------------------------------------------------------------
  // Local lock check.
  // -------------------------------------------------------------------------
  try {
    // Classify an existing lock into the correct failure result. Shared by the
    // up-front readLock() check AND the create-race EEXIST-loser path below so
    // both report identical active / stale-heartbeat reasons.
    const classifyExisting = (existing) => {
      // Heartbeat-first liveness (#744): isLockLive is the SOLE active gate.
      // A dead recorded PID must NOT veto a fresh last_heartbeat — the pid on
      // a session.lock is the ephemeral hook subprocess PID, not the semantic
      // session's own PID (Epic #583, W1-D1 + W1-D4 consensus). Likewise,
      // isTtlExpired measures age from started_at, which wrongly flags a
      // long-running-but-heartbeating session as expired. Both bugs together
      // produced the #744 incident: a live heartbeating session was
      // misclassified 'stale-pid-dead' mid-wave.
      if (isLockLive(existing)) {
        // ageHours is the figure the Phase-1.2 "active" prompt renders
        // ("started <ageHours>h ago"); it was missing from this shape, so the
        // prompt printed a value nothing had computed (#1494).
        return {
          ok: false,
          reason: 'active',
          existingLock: existing,
          ageHours: lockAgeHours(existing),
          exclusivityClass: callerClass,
        };
      }

      // Heartbeat expired — ONE stale reason, derived from the same signal the
      // active gate above used (#1137). The former two-way split asked
      // isPidAliveOnHost(existing.pid) and reported 'stale-pid-dead' /
      // 'stale-pid-alive'; that question has no answer the lock can give,
      // because `pid` is the short-lived writer subprocess, not the session.
      // Same-host it was therefore ~always 'dead' (7/7 measured, live sessions
      // included) and 'stale-pid-alive' was structurally unreachable. The
      // ageHours + heartbeatAgeMinutes fields carry the evidence instead, so a
      // recovery prompt can state the measured heartbeat age rather than a
      // liveness verdict.
      return {
        ok: false,
        reason: 'stale-heartbeat',
        existingLock: existing,
        ageHours: lockAgeHours(existing),
        heartbeatAgeMinutes: heartbeatAgeMinutes(existing),
        exclusivityClass: callerClass,
      };
    };

    // A file that is present but fails parseLock() — invalid JSON, or JSON
    // without the six-field lock shape — gets its OWN reason instead of
    // collapsing into the vanished-race branch below. It used to: readLock()
    // returned null, the create-or-fail hit EEXIST on the file still there,
    // the re-read was null again, and every attempt answered
    // `active` / `existingLock: null` — which the bootstrap cannot reclaim, so
    // one damaged file blocked every new session in the repo for good.
    // Primary writers normally publish a complete body via tmp+link or
    // tmp+rename. The #2141 exclusive write fallback can leave a partial
    // primary, with the live body still in the tombstone. Check that before
    // reporting a reclaimable 'corrupt' result. The caller decides what to
    // do with a corrupt primary (see the decision-deferred module header).
    // Ceiling (BV-004): a future writer emitting a body that fails
    // isLockShape() would be classified corrupt too. Revisit if the lock
    // schema ever changes a required field's type or name.
    const corrupt = () => ({ ok: false, reason: 'corrupt', existingLock: null, exclusivityClass: callerClass });

    // A lock path that exists but cannot be read — EACCES, or a DIRECTORY at
    // the path (EISDIR) — gets its own reason too (#1494, #599). It used to
    // fall through to the create-or-fail, hit EEXIST and answer
    // 'active' / existingLock:null, which nobody reports: the bootstrap
    // neither forced nor warned, and every session ran without a lock, with
    // no trace. Never reclaimed — what sits there was not written by a lock
    // writer, and a directory may hold content nobody here created (PSA-003).
    const unreadable = (error) => ({ ok: false, reason: 'unreadable', existingLock: null, error, exclusivityClass: callerClass });

    const existing = readLockDetailed({ repoRoot });

    if (existing.status === 'ok' && isLockLive(existing.lock)) return classifyExisting(existing.lock);
    if (existing.status === 'unreadable') return unreadable(existing.error);
    const tombstone = readLiveReclaimTombstone(lockFile);
    if (tombstone !== null) {
      if (tombstone.lock.session_id !== sessionId) {
        return classifyExisting(tombstone.lock);
      }
      const lock = refreshTombstoneLock(tombstone.lock, mode, ttlHours, semanticSessionId);
      const restored = restoreOwnedReclaimTombstone(tombstone, lock, lockFile, repoRoot, existing);
      if (restored.ok) return withOwnerProof({ ...restored, exclusivityClass: callerClass }, repoRoot);
      if (restored.reason === 'active') return classifyExisting(restored.existingLock);
      return { ...restored, exclusivityClass: callerClass };
    }
    if (existing.status === 'ok') return classifyExisting(existing.lock);
    if (existing.status === 'corrupt') return corrupt();
    // 'absent' → create below.

    // No existing lock — create one with a TOCTOU-safe create-or-fail (#590).
    // Two concurrent SessionStart hooks can both reach this branch having each
    // observed readLock() === null; linkSync guarantees exactly one wins.
    const lock = buildLock({ sessionId, mode, ttlHours, semanticSessionId });
    const createResult = createSessionLockExclusive(lockFile, lock);

    if (createResult.ok) {
      return withOwnerProof({ ok: true, lock, exclusivityClass: callerClass }, repoRoot);
    }
    if (createResult.reason === 'fs-error') {
      return { ok: false, reason: 'fs-error', error: createResult.error, exclusivityClass: callerClass };
    }

    // reason === 'exists' — we lost the create race. Re-read the now-present
    // lock and classify it exactly as if we had seen it on the up-front check.
    const raced = readLockDetailed({ repoRoot });
    if (raced.status === 'ok') return classifyExisting(raced.lock);
    if (raced.status === 'corrupt') return corrupt();
    if (raced.status === 'unreadable') return unreadable(raced.error);
    // The EEXIST winner's lock vanished before we could re-read it (ENOENT).
    // Defensive fallback: report 'active' so the caller defers rather than
    // racing again — mirrors tryAcquireStateLock's vanish-race handling (a
    // lost-then-vanished race resolves conservatively).
    return { ok: false, reason: 'active', existingLock: null, ageHours: null, exclusivityClass: callerClass };
  } catch (err) {
    return { ok: false, reason: 'fs-error', error: err.message, exclusivityClass: callerClass };
  }
}

/**
 * Force-acquire the lock, unconditionally replacing any existing lock.
 * Call only after the user has explicitly authorised stale-lock takeover.
 *
 * Returns:
 *   { ok: true, lock, replacedLock?, ownerProof }   — lock written (replacedLock present if one was overwritten;
 *                                                     ownerProof as on acquire(), #1541)
 *   { ok: false, reason: 'missing-session-id' }     — no usable `sessionId` given; NOTHING was written
 *   { ok: false, reason: 'fs-error', ... }          — filesystem failure
 *   { ok: false, reason: 'busy' }                   — mutation mutex held; retry later
 *
 * Optional expectedLock binds an automatic live refresh to the observed
 * session_id + pid/host/started_at generation; mismatch returns active without
 * writing. Omit it only for an explicitly authorized unconditional force-take.
 *
 * The `missing-session-id` guard is not cosmetic. `buildLock` assigns
 * `session_id: sessionId` verbatim, and `JSON.stringify` DROPS an `undefined`
 * value — so a `forceAcquire()` without a sessionId used to write a lock file
 * carrying no `session_id` key at all. Such a lock is present but owned by
 * nobody: every reader compares it against its own id, finds no match, and
 * classifies it as FOREIGN — and foreign is precisely the classification that
 * skips enforcement. The same failure class is why the wave scope manifest
 * forbids `"session_id": ""` and requires the key be omitted instead.
 *
 * The result SHAPE (not a throw) is deliberate and matches the callers: the
 * only production call site, `hooks/_lib/lock-bootstrap.mjs`, branches on
 * `acquireResult.ok !== true` and bails non-blocking; a throw there would be
 * swallowed by its `catch` and reported as the same `null`, i.e. it would add
 * no information while breaking the direct `forceAcquire()` calls documented in
 * `skills/session-start/references/phase-1-2-session-lock.md`.
 *
 * `onlyIfNotLive: true` (#1494) turns the unconditional overwrite into a
 * single-winner takeover of a stale or corrupt lock: a lock that is live when
 * it is moved aside is put back, and every lost race returns a fresh
 * `acquire()` result instead of `ok: true` — see `reclaimIfNotLive()`. The
 * SessionStart bootstrap passes it for its `stale-heartbeat` / `corrupt`
 * reclaims; the operator-approved force-take of a LIVE lock (Phase 1.2) omits it.
 *
 * @param {{ sessionId: string, mode: string, ttlHours?: number, repoRoot?: string, semanticSessionId?: string, onlyIfNotLive?: boolean, expectedLock?: object }} args
 */
/**
 * Rewrite `.orchestrator/runtime/lock-owner-proof.json` for a lock this module
 * has JUST written, and report the outcome on the result (#1541).
 *
 * Invariant: proof = current lock. Before #1541 only the SessionStart bootstrap
 * wrote the proof, so a lock taken on the prose path (Phase 1.2 `acquire()`
 * after a `/close` in the same conversation, or a force-take / reclaim) left
 * the PREVIOUS lock's proof on disk — and `release()` answered
 * `proof-mismatch` for the session's own lock at its next `/close`.
 *
 * Called only on the `ok: true` paths, directly after the lock write, with the
 * same `repoRoot` the lock path was resolved from (both fall back to
 * `process.cwd()`), so the proof lands beside the lock it describes. The
 * bootstrap's own later writeOwnerProof() on the enriched lock yields the same
 * triple (enrichment never touches pid/host/started_at) — idempotent.
 *
 * Never throws and never turns `ok: true` into a failure: the lock IS held, and
 * a missing proof only degrades `/close` to the session_id-only release.
 *
 * The primary mutation mutex encloses lock AND proof writes, including
 * bootstrap enrichment, so conforming force-takes cannot interleave proofs.
 * BV-004: legacy writers which ignore the mutex may still leave a stale proof;
 * a mismatched proof refuses release, never grants it. Revisit when migrating
 * legacy writers or after a release-proof-mismatch in a mixed-version checkout.
 *
 * Known limit: the proof is one file per repo and identifies the process that
 * last wrote the lock, never the conversation. Twins sharing one raw
 * session_id (two terminals resuming the same conversation) are therefore
 * indistinguishable to it — either can release after the other force-took.
 *
 * @param {{ ok: true, lock: object }} result
 * @param {string|undefined} repoRoot
 * @returns {object} the same result object, with `ownerProof` set
 */
function withOwnerProof(result, repoRoot) {
  const w = writeOwnerProof({ repoRoot, lock: result.lock });
  result.ownerProof = w.ok ? { ok: true } : { ok: false, reason: w.reason };
  // #1651: the session holds a lock again, so its earlier "released on
  // purpose" marker no longer describes it. This is the one junction every
  // ok:true write of acquire()/forceAcquire() passes. Never throws.
  clearReleaseMarker({ repoRoot, sessionId: result.lock?.session_id });
  return result;
}

export function forceAcquire(opts = {}) {
  if (!hasUsableSessionId(opts.sessionId)) return { ok: false, reason: 'missing-session-id' };
  return mutatePrimaryLock(opts.repoRoot, () => forceAcquireGuarded(opts), PRIMARY_WRITE_RETRY_MS);
}

/** Caller holds the primary mutation mutex. */
function forceAcquireGuarded({ sessionId, mode, ttlHours = DEFAULT_TTL_HOURS, repoRoot, semanticSessionId, onlyIfNotLive = false, expectedLock } = {}) {
  if (!hasUsableSessionId(sessionId)) {
    return { ok: false, reason: 'missing-session-id' };
  }
  if (onlyIfNotLive === true) {
    return reclaimIfNotLive({ sessionId, mode, ttlHours, repoRoot, semanticSessionId });
  }
  try {
    const lockFile = lockPathFor(repoRoot);
    const primary = readLockDetailed({ repoRoot });
    const canRestore = primary.status === 'absent' || primary.status === 'corrupt';
    const tombstone = expectedLock !== undefined && canRestore
      ? readLiveReclaimTombstone(lockFile)
      : null;
    const replacedLock = primary.lock ?? tombstone?.lock ?? null;
    // Bootstrap's live same-session/predecessor decision was made before an
    // await. Require that exact owner generation under the mutex; explicit
    // operator force-takes omit expectedLock and stay unconditional.
    if (expectedLock !== undefined && (
      !isSameLockGeneration(expectedLock, replacedLock) ||
      (tombstone !== null && replacedLock.session_id !== sessionId)
    )) {
      return { ok: false, reason: 'active', existingLock: replacedLock };
    }
    const lock = tombstone === null
      ? buildLock({ sessionId, mode, ttlHours, semanticSessionId })
      : refreshTombstoneLock(tombstone.lock, mode, ttlHours, semanticSessionId);
    const writeResult = tombstone === null
      ? writeLockAtomic(lockFile, lock)
      : restoreOwnedReclaimTombstone(tombstone, lock, lockFile, repoRoot, primary);
    if (!writeResult.ok) return writeResult;

    const result = { ok: true, lock: writeResult.lock ?? lock };
    if (replacedLock !== null) result.replacedLock = replacedLock;
    return withOwnerProof(result, repoRoot);
  } catch (err) {
    return { ok: false, reason: 'fs-error', error: err.message };
  }
}

/**
 * Single-winner takeover of a stale or corrupt lock — `forceAcquire({
 * onlyIfNotLive: true })` (#1494).
 *
 * Under the primary mutation mutex, liveness is checked BEFORE any move.
 * A stale or corrupt regular lock is moved to a unique tombstone and judged
 * there, then replaced create-or-fail. Missing, unreadable or LIVE primaries
 * are classified by acquireGuarded() without moving them. Fallbacks stay in
 * the same critical section instead of recursively acquiring the mutex.
 *
 * BV-004: read-only observers can briefly see an absent stale/corrupt primary
 * between its move and create; conforming writers cannot enter that window.
 * A killed reclaimer leaves an abandoned mutex and the old stale tombstone;
 * .write can be recovered after its writer dies and the two-second floor;
 * .write.acquire requires quiescing writers as documented by mutatePrimaryLock.
 * Legacy writers that ignore the mutex can still interfere with the move or
 * link-back. Revisit if a mixed-version start loses a live lock.
 *
 * @param {{ sessionId: string, mode: string, ttlHours: number, repoRoot?: string, semanticSessionId?: string }} args
 * @returns {object} forceAcquire()'s `{ ok: true, lock, replacedLock? }` or
 *   `fs-error` shape, or — on a lost race — the result of a fresh `acquire()`.
 */
function reclaimIfNotLive({ sessionId, mode, ttlHours, repoRoot, semanticSessionId }) {
  const lockFile = lockPathFor(repoRoot);
  const reacquire = () => acquireGuarded({ sessionId, mode, ttlHours, repoRoot, semanticSessionId, quiet: true });
  // Check liveness under the mutex before any move: a heartbeat may have
  // revived this lock since bootstrap's earlier stale decision. A conforming
  // reclaimer must never put a fresh LIVE primary into a tombstone. A corrupt
  // primary can be the partial result of a failed #2141 restore.
  const current = readLockDetailed({ repoRoot });
  if (current.status === 'absent' || current.status === 'unreadable' ||
      (current.status === 'ok' && isLockLive(current.lock)) ||
      readLiveReclaimTombstone(lockFile) !== null) return reacquire();
  const tomb = tombstonePathFor(lockFile);

  try {
    // Kept raw (#1865): a tombstone MOVE of a stale/corrupt lock, not a tmp+rename write;
    // ENOENT means "lost the race" and must not be retried or masked.
    // direct-rename:ok tombstone move of a stale/corrupt lock, not a tmp+rename write
    fs.renameSync(lockFile, tomb);
  } catch (err) {
    if (err && err.code === 'ENOENT') return reacquire();
    return { ok: false, reason: 'fs-error', error: err.message };
  }

  let keepTomb = false;
  try {
    let raw;
    try {
      raw = fs.readFileSync(tomb);
    } catch {
      // Unjudgeable — something unreadable replaced the stale file after
      // acquire() read it. Not ours to drop: put it back.
      keepTomb = restoreUnjudgeableTombstone(tomb, lockFile);
      return reacquire();
    }

    const moved = parseLock(raw.toString('utf8'));
    if (moved !== null && isLockLive(moved)) {
      keepTomb = true;
      let deferredRestore = false;
      try {
        fs.linkSync(tomb, lockFile);
      } catch (err) {
        // EEXIST can outlive the successor that caused it. Try wx if the
        // primary cannot be read as a lock, just as after other relink errors.
        if (err.code !== 'EEXIST' || readLock({ repoRoot }) === null) {
          const restored = writeReclaimPrimaryExclusive(lockFile, raw);
          if (restored.reason === 'fs-error') return restored;
        } else {
          deferredRestore = true;
        }
      }
      let result = reacquire();
      let primary = readLock({ repoRoot });
      // A successor seen after EEXIST can still disappear during classification.
      if (deferredRestore && primary === null) {
        const restored = writeReclaimPrimaryExclusive(lockFile, raw);
        if (restored.reason === 'fs-error') return restored;
        result = reacquire();
        primary = readLock({ repoRoot });
      }
      keepTomb = !(isSameLockGeneration(moved, primary) || isLockLive(primary));
      return result;
    }

    const lock = buildLock({ sessionId, mode, ttlHours, semanticSessionId });
    const created = createSessionLockExclusive(lockFile, lock);
    if (created.ok) {
      const result = { ok: true, lock };
      if (moved !== null) result.replacedLock = moved;
      return withOwnerProof(result, repoRoot);
    }
    if (created.reason === 'exists') return reacquire();
    return created;
  } finally {
    if (!keepTomb) {
      try { fs.unlinkSync(tomb); } catch { /* best-effort */ }
    }
  }
}

/**
 * Release the primary and live reclaim tombstones owned by the caller.
 * When a proof is supplied, only that generation (raw ID, PID, host and start
 * time) is eligible. An omitted or null proof retains raw-ID-only ownership.
 *
 * Tombstones are removed before the primary under .write, so a failed cleanup
 * can be retried while the owner still holds its primary. Post-delete
 * verification retries the primary unlink at most once, only for the same
 * generation, and checks for any remaining eligible live tombstones.
 *
 * @param {{ sessionId: string, repoRoot?: string, proof?: { pid: number, host: string, startedAt: string }|null }} args
 * @returns {{ ok: true, deleted: boolean, reason?: string, verified?: boolean }
 *   | { ok: false, reason: 'busy' }
 *   | { ok: false, reason: 'fs-error', error: string }}
 */
export function release(opts = {}) {
  // A read-only rejection avoids taking .write when there is nothing to release.
  try {
    const observed = readReleaseTargets(opts);
    if (!observed.primary && observed.tombstones.length === 0) {
      return { ok: true, deleted: false, reason: observed.reason };
    }
    return mutatePrimaryLock(opts.repoRoot, () => releaseGuarded(opts), PRIMARY_WRITE_RETRY_MS);
  } catch (err) {
    return { ok: false, reason: 'fs-error', error: err.message };
  }
}

function matchesReleaseOwner(lock, sessionId, proof) {
  return lock !== null && lock.session_id === sessionId &&
    (proof === undefined || proof === null || isLockOwnedByProof(lock, proof));
}

function readReleaseTargets({ sessionId, repoRoot, proof }) {
  const lock = readLock({ repoRoot });
  const primary = matchesReleaseOwner(lock, sessionId, proof) ? lock : null;
  const tombstones = [];
  let ownIdPresent = lock?.session_id === sessionId;
  for (const tombstone of liveReclaimTombstones(lockPathFor(repoRoot))) {
    if (tombstone.lock.session_id !== sessionId) continue;
    ownIdPresent = true;
    if (matchesReleaseOwner(tombstone.lock, sessionId, proof)) tombstones.push(tombstone.file);
  }
  const reason = ownIdPresent ? 'proof-mismatch' : (lock === null ? 'no-lock' : 'session-mismatch');
  return { primary, tombstones, reason };
}

/** Caller holds the primary mutation mutex. */
function releaseGuarded({ sessionId, repoRoot, proof }) {
  const lockFile = lockPathFor(repoRoot);
  const { primary, tombstones, reason } = readReleaseTargets({ sessionId, repoRoot, proof });
  if (primary === null && tombstones.length === 0) return { ok: true, deleted: false, reason };

  let deleted = false;
  for (const file of tombstones) {
    try {
      fs.unlinkSync(file);
      deleted = true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  // If tombstone cleanup took place, double-check the primary again before
  // unlinking it. Legacy writers do not hold our .write mutex.
  const deletePrimary = primary !== null &&
    (tombstones.length === 0 || isSameLockGeneration(primary, readLock({ repoRoot })));
  if (deletePrimary) {
    fs.unlinkSync(lockFile);
    deleted = true;
  }
  let after = readLock({ repoRoot });
  if (deletePrimary && isSameLockGeneration(primary, after)) {
    try { fs.unlinkSync(lockFile); } catch { /* verify after the bounded retry */ }
    after = readLock({ repoRoot });
  }

  const verified = !matchesReleaseOwner(after, sessionId, proof) &&
    !liveReclaimTombstones(lockFile).some(({ lock }) => matchesReleaseOwner(lock, sessionId, proof));
  return { ok: true, deleted, verified };
}
