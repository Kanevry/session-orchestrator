/**
 * session-lock/tombstones.mjs — reclaim tombstones beside `session.lock`: find
 * a live one, restore it, and sweep the lock manager's own leftovers.
 *
 * Split out of session-lock.mjs (#990), which re-exports the public symbols.
 * `reclaimIfNotLive()` itself lives in ./acquire-release.mjs: it calls
 * `acquireGuarded()`, which needs the helpers below, so keeping it here would
 * make the two modules import each other.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isPidAliveOnHost, tryAcquireFileLock, releaseFileLock } from '../file-lock.mjs';
import { hostnamesMatch, lockHostCandidate } from '../host-identity.mjs';
import { isLockLive, lockPathFor, parseLock, readLock } from './staleness.mjs';
import { PRIMARY_WRITE_MIN_AGE_MS } from './primary-write.mjs';
import { isSameLockGeneration } from './owner-proof.mjs';

/**
 * The lock manager's own transient files beside `session.lock` (#1505.3): the
 * `writeLockAtomic()` tmp (6 random bytes), the `createSessionLockExclusive()`
 * tmp and the `reclaimIfNotLive()` tombstone (8 random bytes each). The primary
 * mutex is `session.lock.write` (no leading dot); its legacy dot-prefixed
 * spelling is recognized too. File-lock's exact tmpPrefix-generated siblings
 * are `.session.lock.write.tmp.create.tmp.<16hex>`,
 * `.session.lock.write.tmp.acquire.create.tmp.<16hex>` and, on takeover,
 * `.session.lock.write.tmp.<12hex>`. `.write.acquire` is recognized but kept.
 * Anchored and exact so `session.lock` itself — or any foreign file — can
 * never match.
 */
const LOCK_LEFTOVER_RE = /^(?:\.session\.lock\.(?:tmp\.[0-9a-f]{12}|create\.tmp\.[0-9a-f]{16}|reclaim\.[0-9a-f]{16}|write\.tmp\.(?:[0-9a-f]{12}|(?:acquire\.)?create\.tmp\.[0-9a-f]{16}))|\.?session\.lock\.write(?:\.acquire)?)$/;

/**
 * Minimum age for the legacy primary tmp/reclaim family in
 * {@link sweepLockLeftovers}; the .write family has its own two-second,
 * dead-PID rule. Each lives inside ONE synchronous call (write → rename/link → unlink),
 * milliseconds long. Ceiling (BV-004): the age is taken from the later of
 * mtime and ctime, because a tombstone is a RENAMED lock whose mtime is the
 * old lock's last write; rename updates ctime (measured 2026-10-03 on APFS;
 * ext4/xfs do too). On a filesystem whose rename touches neither, a tombstone
 * could look old mid-reclaim — the tombstone content check below still keeps
 * every live one. Revisit if a `reclaimed` event is followed by a lost
 * link-back on such a filesystem.
 */
export const LOCK_LEFTOVER_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * Unique tombstone name beside the lock — matches {@link LOCK_LEFTOVER_RE}, so a
 * tombstone a killed process leaves behind is swept by `sweepLockLeftovers()`.
 * Used by stale reclaim and repair of a corrupt primary.
 * @param {string} lockFile
 * @returns {string}
 */
export function tombstonePathFor(lockFile) {
  return path.join(path.dirname(lockFile), `.session.lock.reclaim.${crypto.randomBytes(8).toString('hex')}`);
}

/**
 * Find a live owner whose primary may have been lost during reclaim (#2141).
 * For mutation decisions, call under the primary mutation mutex. Use the same
 * exact names and regular-file rule as sweepLockLeftovers(), without its age floor.
 */
export function readLiveReclaimTombstone(lockFile) {
  return liveReclaimTombstones(lockFile).next().value ?? null;
}

export function* liveReclaimTombstones(lockFile) {
  const dir = path.dirname(lockFile);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith('.session.lock.reclaim.') ||
        !LOCK_LEFTOVER_RE.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    const lock = parseLock(raw);
    if (isLockLive(lock)) yield { file, lock };
  }
}

/** Publish a restored primary under .write. Readers can see a partial body during wx. */
export function writeReclaimPrimaryExclusive(lockFile, raw) {
  try {
    fs.writeFileSync(lockFile, raw, { flag: 'wx' });
    return { ok: true };
  } catch (err) {
    if (err.code === 'EEXIST') return { ok: false, reason: 'exists' };
    return { ok: false, reason: 'fs-error', error: err.message };
  }
}

/**
 * Move the observed corrupt or expired primary aside under .write before
 * create-or-fail. Recheck the displaced file: a legacy writer may have
 * replaced or revived it. Link it back only if the primary path is empty.
 */
function retirePrimaryForRestore(lockFile, observed) {
  const displaced = tombstonePathFor(lockFile);
  try {
    if (!fs.lstatSync(lockFile).isFile()) {
      return { ok: false, reason: 'fs-error', error: 'Session lock is not a regular file' };
    }
    // direct-rename:ok move to a unique tombstone before revalidation, never a write
    fs.renameSync(lockFile, displaced);
  } catch (err) {
    if (err.code === 'ENOENT') return { ok: true };
    throw err;
  }
  const raw = fs.lstatSync(displaced).isFile() ? fs.readFileSync(displaced, 'utf8') : null;
  const moved = observed.status === 'ok' && raw !== null ? parseLock(raw) : null;
  const canRetire = observed.status === 'corrupt'
    ? raw === observed.raw
    : isSameLockGeneration(observed.lock, moved) && !isLockLive(moved);
  if (canRetire) {
    try { fs.unlinkSync(displaced); } catch { /* safe for the leftover sweep */ }
    return { ok: true };
  }
  try {
    fs.linkSync(displaced, lockFile);
    // Keep the displaced file for the sweep or the restored owner's release.
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  return { ok: false, reason: 'exists' };
}

/** The caller has checked ownership under .write and supplied the refreshed lock. */
export function restoreOwnedReclaimTombstone(tombstone, lock, lockFile, repoRoot, observed) {
  const ready = observed.status === 'absent' ? { ok: true } : retirePrimaryForRestore(lockFile, observed);
  const written = ready.ok
    ? writeReclaimPrimaryExclusive(lockFile, JSON.stringify(lock, null, 2) + '\n')
    : ready;
  if (written.reason === 'fs-error') return written;

  const primary = readLock({ repoRoot });
  if (primary === null) {
    return { ok: false, reason: 'fs-error', error: 'Could not verify restored session lock' };
  }
  if (!written.ok || !isSameLockGeneration(lock, primary)) {
    return { ok: false, reason: 'active', existingLock: primary };
  }
  try {
    // A name from readdir of the lock directory, never caller input.
    const tombFile = tombstone.file;
    if (fs.lstatSync(tombFile).isFile() &&
        isSameLockGeneration(tombstone.lock, parseLock(fs.readFileSync(tombFile, 'utf8')))) {
      fs.unlinkSync(tombFile);
    }
  } catch { /* the owner can clean it on release */ }
  return { ok: true, lock: primary };
}

/**
 * Put an unreadable tombstone back at the lock path (a directory cannot be
 * hard-linked, and renaming a directory never replaces a file). If the path is
 * taken by then, it stays under the tombstone name.
 * @param {string} tomb
 * @param {string} lockFile
 * @returns {boolean} `true` when the tombstone name must be KEPT (not unlinked).
 */
export function restoreUnjudgeableTombstone(tomb, lockFile) {
  let keepTomb = true;
  try {
    // Kept raw (#1865): best-effort put-back of a directory, never a write.
    // direct-rename:ok best-effort put-back of a directory, never a write
    if (fs.lstatSync(tomb).isDirectory()) fs.renameSync(tomb, lockFile);
    else { fs.linkSync(tomb, lockFile); keepTomb = false; }
  } catch { /* stays at the tombstone name */ }
  return keepTomb;
}

/**
 * Remove the lock manager's own leftovers beside `session.lock` (#1505.3) —
 * files named exactly like {@link LOCK_LEFTOVER_RE}, regular files only (lstat:
 * a symlink, directory or anything else is never followed nor removed), last
 * touched more than {@link LOCK_LEFTOVER_MIN_AGE_MS} ago. A tombstone is
 * removed only on the decision its killed reclaimer would have taken itself:
 * readable and not a live lock. An unreadable one is kept, as
 * `reclaimIfNotLive()` keeps it. Unlinking a tombstone removes only that NAME —
 * when it is still a hard link to the primary lock's inode (killed between
 * link-back and unlink), `session.lock` keeps its content.
 *
 * The `.write` mutex and its exact tmp siblings instead require a readable
 * same-host dead-PID body and mtime >=2s; age alone never suffices. Mutex
 * recovery goes through file-lock's .acquire, with the age rechecked there,
 * so a young successor and the currently held mutation guard are kept.
 * `.write.acquire` itself is NEVER removed, whatever its owner or age.
 *
 * Never throws; a file that vanished or cannot be removed is skipped.
 *
 * @param {{ repoRoot?: string, nowMs?: number }} [opts]
 * @returns {{ removed: string[] }} basenames removed
 */
export function sweepLockLeftovers({ repoRoot, nowMs = Date.now() } = {}) {
  const removed = [];
  let dir;
  let names;
  try {
    dir = path.dirname(lockPathFor(repoRoot));
    names = fs.readdirSync(dir);
  } catch {
    return { removed };
  }
  for (const name of names) {
    if (!LOCK_LEFTOVER_RE.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.lstatSync(full);
      if (!st.isFile()) continue;
      if (/^\.?session\.lock\.write\.acquire$/.test(name)) continue;
      const writeMutex = /^\.?session\.lock\.write$/.test(name);
      if (writeMutex || name.startsWith('.session.lock.write.tmp.')) {
        if (!(nowMs - st.mtimeMs >= PRIMARY_WRITE_MIN_AGE_MS)) continue;
        let body;
        try { body = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
        if (!body || !Number.isSafeInteger(body.pid) || body.pid <= 0 || body.pid > 0x7fffffff ||
            !hostnamesMatch(lockHostCandidate(body), os.hostname()) || isPidAliveOnHost(body.pid)) continue;
        if (writeMutex) {
          const recovered = tryAcquireFileLock(full, {
            staleCheck: 'pid', minStaleAgeMs: PRIMARY_WRITE_MIN_AGE_MS,
            tmpPrefix: '.session.lock.write.tmp',
          });
          if (!recovered.acquired) continue;
          // The recovered body now names this live PID, so a conforming
          // writer cannot replace it before this immediate cleanup.
          if (!releaseFileLock(full, { ownerGuard: false }).ok) continue;
        } else {
          // Tmp names are unique and immutable once written. Check identity
          // again so an observed replacement is never unlinked by the sweep.
          const current = fs.lstatSync(full);
          if (!current.isFile() || current.ino !== st.ino || current.dev !== st.dev ||
              current.mtimeMs !== st.mtimeMs) continue;
          fs.unlinkSync(full);
        }
        removed.push(name);
        continue;
      }
      // A future mtime/ctime (clock stepped back) yields a negative age: kept.
      if (!(nowMs - Math.max(st.mtimeMs, st.ctimeMs) > LOCK_LEFTOVER_MIN_AGE_MS)) continue;
      if (name.startsWith('.session.lock.reclaim.')) {
        let raw;
        try { raw = fs.readFileSync(full, 'utf8'); } catch { continue; }
        const moved = parseLock(raw);
        if (moved !== null && isLockLive(moved, nowMs)) continue;
      }
      fs.unlinkSync(full);
      removed.push(name);
    } catch { /* vanished or unremovable — best-effort */ }
  }
  return { removed };
}
