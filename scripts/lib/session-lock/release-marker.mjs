/**
 * session-lock/release-marker.mjs — the "released on purpose" markers (#1651).
 *
 * Split out of session-lock.mjs (#990), which re-exports the public symbols.
 * Imports from ./staleness.mjs only.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomicSync } from '../io.mjs';
import { stableHostname } from '../host-identity.mjs';
import { isSafeSessionId } from '../fleet-protocol.mjs';
import { nowIso } from './staleness.mjs';

/**
 * Directory of the "released on purpose" markers (#1651), relative to the repo
 * root — one `<raw session_id>.json` per session that gave its lock back via
 * `scripts/release-session-lock.mjs`. Gitignored like the owner proof beside it.
 */
export const RELEASE_MARKER_RELDIR = '.orchestrator/runtime/lock-released';

/**
 * Absolute path of the release marker for `sessionId`, or null when the id is
 * not a safe single file-name component (#1651). The id comes from a lock file
 * or a CLI flag, so it is validated before it reaches a path: no separator, no
 * `.`/`..`, at most 128 chars of `[A-Za-z0-9._-]`.
 *
 * @param {string|undefined} repoRoot
 * @param {unknown} sessionId
 * @returns {string|null}
 */
function releaseMarkerPath(repoRoot, sessionId) {
  if (!isSafeSessionId(sessionId)) return null;
  return path.join(repoRoot ?? process.cwd(), RELEASE_MARKER_RELDIR, `${sessionId}.json`);
}

/**
 * Record that `sessionId` deliberately released its own lock (#1651), so the
 * SessionStart bootstrap does not re-create it on a `compact` or `resume` of
 * that same raw session — a headless run may be using the slot. Atomic
 * (tmp+rename). Never throws.
 *
 * Ceiling (BV-004): markers are never pruned — one small file per released
 * session id. Revisit if `.orchestrator/runtime/lock-released/` grows past a
 * few hundred entries.
 *
 * `reason` (optional, #1747) records why the lock was given back; the
 * SessionStart bootstrap writes `'lead-yield'` and honours such a marker only
 * while a fleet lead's lease is active. Absent = an explicit release.
 *
 * @param {{ repoRoot?: string, sessionId: string, reason?: string }} args
 * @returns {{ ok: true, path: string } | { ok: false, reason: string, error?: string }}
 */
export function writeReleaseMarker({ repoRoot, sessionId, reason } = {}) {
  try {
    const file = releaseMarkerPath(repoRoot, sessionId);
    if (file === null) return { ok: false, reason: 'unsafe-session-id' };
    const w = writeJsonAtomicSync(
      file,
      {
        schema_version: 1,
        session_id: sessionId,
        released_at: nowIso(),
        host: stableHostname(),
        ...(typeof reason === 'string' ? { reason } : {}),
      },
      { tmpPrefix: '.lock-released.tmp' },
    );
    if (!w.ok) return { ok: false, reason: 'fs-error', error: w.error };
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, reason: 'fs-error', error: err?.message ?? String(err) };
  }
}

/**
 * True when a release marker for `sessionId` exists (#1651). Never throws; an
 * unsafe id or any fs error reads as "no marker", i.e. the pre-#1651 behaviour.
 *
 * @param {{ repoRoot?: string, sessionId: string }} args
 * @returns {boolean}
 */
export function hasReleaseMarker({ repoRoot, sessionId } = {}) {
  try {
    const file = releaseMarkerPath(repoRoot, sessionId);
    return file !== null && fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The release marker body for `sessionId`, or null when it is absent, unsafe,
 * not a regular file or not a JSON object (#1747). Never throws. Existence
 * alone is {@link hasReleaseMarker}; this reader only adds the `reason`.
 *
 * @param {{ repoRoot?: string, sessionId: string }} args
 * @returns {{ reason?: unknown } & Record<string, unknown> | null}
 */
export function readReleaseMarker({ repoRoot, sessionId } = {}) {
  try {
    const file = releaseMarkerPath(repoRoot, sessionId);
    if (file === null || !fs.lstatSync(file).isFile()) return null;
    const body = JSON.parse(fs.readFileSync(file, 'utf8'));
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

/**
 * Remove the release marker for `sessionId` (#1651). Best-effort, never throws.
 *
 * @param {{ repoRoot?: string, sessionId: string }} args
 * @returns {void}
 */
export function clearReleaseMarker({ repoRoot, sessionId } = {}) {
  try {
    const file = releaseMarkerPath(repoRoot, sessionId);
    if (file !== null) fs.rmSync(file, { force: true });
  } catch { /* best-effort */ }
}
