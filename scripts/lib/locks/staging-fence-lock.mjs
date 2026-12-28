/**
 * locks/staging-fence-lock.mjs — staging-fence commit-mutex protocol
 * (PSA-004 sub-mode C, issue #552).
 *
 * Unused since #2480: the staging-fence write path and Sub-mode C of
 * wave-scope-commit-guard were removed. Kept only because
 * `scripts/lib/locks/index.mjs` and `scripts/lib/session-lock.mjs` promise these
 * names to package consumers until 6.0.0; remove together with those re-exports then.
 *
 * Formerly held around the wave-scope-commit-guard cross-fence check. Two sibling
 * wave-agents that both pass through the per-agent guard race to acquire this
 * lock; the winner inspects ALL fence files, the loser polls until the winner
 * releases. Without the mutex the check is TOCTOU-vulnerable: agent A reads
 * agent B's fence file BEFORE B writes agent B's last `git add` intent, and
 * both proceed to `git commit` with overlapping staged paths.
 *
 * Implementation reuses the same tmp+linkSync cross-process pattern as the
 * STATE.md lock (delegated to the shared file-lock primitive). The two lockfiles
 * are distinct so STATE.md writes never contend with commit-guard checks.
 *
 * Dependency edges point locks/staging-fence-lock → { file-lock, locks/lock-body },
 * NEVER → session-lock.mjs, so there is no import cycle.
 */

import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { releaseFileLock, tryAcquireFileLock } from '../file-lock.mjs';
import { stableHostname } from '../host-identity.mjs';
import { nowIso, delay } from './lock-body.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

// Unused since #2480 removed Sub-mode C. Kept for consumers until 6.0.0.
/** @deprecated since #2480, removed in 6.0.0. */
export const STAGING_FENCE_LOCK_PATH = '.orchestrator/staging-fence/.commit.lock';
/** @deprecated since #2480, removed in 6.0.0. */
export const DEFAULT_STAGING_FENCE_LOCK_TIMEOUT_MS = 10000;
/** @deprecated since #2480, removed in 6.0.0. */
export const STAGING_FENCE_LOCK_POLL_MS = 100;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const warnedFunctions = new Set();

function warnDeprecatedOnce(name) {
  if (warnedFunctions.has(name)) return;
  warnedFunctions.add(name);
  console.warn(`[session-orchestrator] ${name} is deprecated since #2480 and will be removed in 6.0.0.`);
}

/**
 * Resolve the absolute path to the staging-fence commit lock file.
 * @param {string|undefined} repoRoot
 * @returns {string}
 */
function stagingFenceLockPathFor(repoRoot) {
  return path.join(repoRoot ?? process.cwd(), STAGING_FENCE_LOCK_PATH);
}

/**
 * Build a fresh staging-fence lock body. Same shape as buildStateLockBody so
 * the parseLockBody parser works identically — there is no need for a
 * second parser.
 *
 * @param {{ holder?: string }} args
 * @returns {{ pid: number, host: string, acquiredAt: string, holder: string }}
 */
function buildStagingFenceLockBody({ holder }) {
  return {
    pid: process.pid,
    // `host` raw + `host_id` normalised (#1072) — see buildStateLockBody.
    host: os.hostname(),
    host_id: stableHostname(),
    acquiredAt: nowIso(),
    holder: typeof holder === 'string' && holder.length > 0 ? holder : `pid-${process.pid}`,
  };
}

/**
 * Single-pass acquire attempt for the staging-fence lock. Mirrors
 * tryAcquireStateLock — only the lockfile path + tmp prefix differ.
 *
 * Returns:
 *   { ok: true, lock }                          — acquired
 *   { ok: false, reason: 'held', existingLock } — live holder; caller polls
 *   { ok: false, reason: 'fs-error', error }    — filesystem failure
 */
function tryAcquireStagingFenceLock(lockFile, body) {
  // Delegates to the shared file-lock primitive (issue #630). Structurally
  // identical to tryAcquireStateLock — only the tmp prefix + WARN messages
  // differ. Behavior preserved EXACTLY: pretty body (indent 2), PID staleCheck,
  // console.warn channel, override prefix `.staging-fence.lock.tmp`,
  // ENOENT-on-read collapsed into `held`/existingLock:null.
  const attempt = tryAcquireFileLock(lockFile, {
    staleCheck: 'pid',
    holder: body.holder,
    indent: 2,
    tmpPrefix: '.staging-fence.lock.tmp',
    warnMessage: (reason, _lp, existing) =>
      existing === null
        ? 'stale staging-fence.lock (unparseable contents) overridden'
        : `stale staging-fence.lock from PID ${existing.pid} overridden`,
  });

  if (attempt.acquired) return { ok: true, lock: attempt.body };
  if (attempt.reason === 'fs-error') return { ok: false, reason: 'fs-error', error: attempt.error };
  return { ok: false, reason: 'held', existingLock: attempt.existing ?? null };
}

// ---------------------------------------------------------------------------
// Exported API
// ---------------------------------------------------------------------------

/**
 * Acquire the staging-fence commit-lock. Polls every STAGING_FENCE_LOCK_POLL_MS
 * until the lock is acquired or the timeout expires. Same semantics as
 * acquireStateLock.
 *
 * @deprecated since #2480, removed in 6.0.0.
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs=10000]
 * @param {string} [opts.repoRoot]
 * @param {string} [opts.holder]
 * @param {number} [opts.pollMs]
 */
export async function acquireStagingFenceLock(opts = {}) {
  warnDeprecatedOnce('acquireStagingFenceLock');
  return acquireFenceLock(opts);
}

/** Body of acquireStagingFenceLock without the warning, so the wrapper warns only for itself (#2482). */
async function acquireFenceLock({
  timeoutMs = DEFAULT_STAGING_FENCE_LOCK_TIMEOUT_MS,
  repoRoot,
  holder,
  pollMs = STAGING_FENCE_LOCK_POLL_MS,
}) {
  const lockFile = stagingFenceLockPathFor(repoRoot);
  const body = buildStagingFenceLockBody({ holder });
  // #2458: Use monotonic time for the deadline, wall time for lock age.
  const deadline = performance.now() + (typeof timeoutMs === 'number' && timeoutMs >= 0
    ? timeoutMs
    : DEFAULT_STAGING_FENCE_LOCK_TIMEOUT_MS);
  const effectivePollMs = typeof pollMs === 'number' && pollMs > 0
    ? pollMs
    : STAGING_FENCE_LOCK_POLL_MS;

  for (;;) {
    const attempt = tryAcquireStagingFenceLock(lockFile, body);
    if (attempt.ok) return attempt;
    if (attempt.reason === 'fs-error') return attempt;

    if (performance.now() >= deadline) {
      return {
        ok: false,
        reason: 'timeout',
        existingLock: attempt.existingLock ?? null,
      };
    }
    await delay(effectivePollMs);
  }
}

/**
 * Release the staging-fence commit-lock IFF the holder matches.
 *
 * `busy` (#1349) means the shared `${lockFile}.acquire` guard stayed taken past
 * its budget; the lock file is left untouched for its stale policy.
 *
 * @deprecated since #2480, removed in 6.0.0.
 * @param {object} [opts]
 * @param {string} [opts.repoRoot]
 * @param {string} [opts.holder]
 * @returns {{ ok: true } | { ok: false, reason: 'not-found'|'not-owner'|'busy'|'fs-error', error?: string }}
 */
export function releaseStagingFenceLock(opts = {}) {
  warnDeprecatedOnce('releaseStagingFenceLock');
  return releaseFenceLock(opts);
}

/** Body of releaseStagingFenceLock without the warning, so the wrapper warns only for itself (#2482). */
function releaseFenceLock({ repoRoot, holder }) {
  const lockFile = stagingFenceLockPathFor(repoRoot);

  // Consolidated onto releaseFileLock (#1349); the `pid` staleCheck makes the
  // takeover race unreachable today — if this lock ever moves to a lease mode,
  // the shared guard is what keeps release safe.
  // An empty holder falls through to releaseFileLock's PID + host owner check,
  // exactly as the inline sequence did.
  return releaseFileLock(lockFile, { holder });
}

/**
 * High-level wrapper: acquire the staging-fence commit-lock, run `fn`,
 * release on completion or throw. Always releases — even if `fn` throws —
 * before re-raising.
 *
 * No Session Config short-circuit is provided. Unlike the STATE.md lock
 * (which is bypassed when `state-md-lock.enabled: false`), this lock guards
 * a single small read-modify-write on a hidden runtime directory and has
 * no performance cost worth opting out of. If the lock genuinely needs to
 * be disabled, callers can skip the wrapper entirely.
 *
 * Throws when:
 *   - acquireStagingFenceLock fails (timeout or fs-error) → labelled Error.
 *   - `fn` throws → the original error is re-thrown after release.
 *
 * @deprecated since #2480, removed in 6.0.0.
 * @param {string|undefined} repoRoot
 * @param {() => (T | Promise<T>)} fn
 * @param {object} [opts]
 * @param {number} [opts.timeoutMs]
 * @param {string} [opts.holder]
 * @param {number} [opts.pollMs]
 * @returns {Promise<T>}
 * @template T
 */
export async function withStagingFenceLock(repoRoot, fn, opts = {}) {
  warnDeprecatedOnce('withStagingFenceLock');
  if (typeof fn !== 'function') {
    throw new TypeError('withStagingFenceLock: fn must be a function');
  }

  const holder = typeof opts.holder === 'string' && opts.holder.length > 0
    ? opts.holder
    : `pid-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

  const acquireResult = await acquireFenceLock({
    repoRoot,
    timeoutMs: opts.timeoutMs,
    holder,
    pollMs: opts.pollMs,
  });

  if (!acquireResult.ok) {
    const reason = acquireResult.reason;
    const extra = reason === 'timeout' && acquireResult.existingLock
      ? ` (held by ${acquireResult.existingLock.holder}, pid=${acquireResult.existingLock.pid})`
      : reason === 'fs-error' && acquireResult.error
        ? `: ${acquireResult.error}`
        : '';
    const err = new Error(`withStagingFenceLock: acquire failed (${reason})${extra}`);
    err.code = `STAGING_FENCE_LOCK_${reason.toUpperCase().replace(/-/g, '_')}`;
    throw err;
  }

  let result;
  let caughtError = null;
  try {
    result = await fn();
  } catch (err) {
    caughtError = err;
  } finally {
    // WARN only where OUR lock is left behind: 'fs-error' and 'busy' (the
    // shared guard stayed taken — #1349). 'not-found'/'not-owner' stay silent.
    const releaseResult = releaseFenceLock({ repoRoot, holder });
    if (!releaseResult.ok && releaseResult.reason === 'fs-error') {
      console.warn(
        `withStagingFenceLock: release failed (fs-error: ${releaseResult.error ?? 'unknown'})`,
      );
    } else if (!releaseResult.ok && releaseResult.reason === 'busy') {
      console.warn(
        'withStagingFenceLock: release failed (busy: acquire guard held) — .commit.lock left for its stale policy',
      );
    }
  }

  if (caughtError !== null) throw caughtError;
  return result;
}
