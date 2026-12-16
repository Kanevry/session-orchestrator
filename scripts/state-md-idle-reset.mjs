#!/usr/bin/env node
/** session-start Phase 1.5 Idle Reset (#1560): rewrite a completed STATE.md to idle, under the STATE.md lock; with --release-ended-owner also the active plan of an ended session (#2451). */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path, { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { isMainModule } from './lib/is-main-module.mjs';
import { classifyCloseState } from './lib/session-end/close-precheck.mjs';
import { ownerLiveSign, resolveForeignPlanOwner } from './lib/session-end/close-without-plan-flow.mjs';
import { liveForeignOwner, resolveStateMdWriteTarget } from './lib/state-md/frontmatter-mutators.mjs';
import { resetStateMdToIdle, resetStateMdToIdleOnDisk } from './lib/state-md/idle-reset.mjs';

const HELP = `Usage: node scripts/state-md-idle-reset.mjs [--repo-root <dir>] [--release-ended-owner | --owner-status] [--json]

Reset the repo's STATE.md to idle when its status is completed (session-start
Phase 1.5, Idle Reset rules 1-7): status idle, current-wave 0, Wave History
demoted into Previous Session, Deviations emptied, scope-baseline-* keys
deleted. The five recommendation keys stay in the frontmatter so the Phase 7.5
Mode-Selector can read them. Any other status is a no-op; reasons:
status-not-completed, unparseable, missing (no or empty STATE.md),
foreign-state-md (only another platform's foreign STATE.md exists, #1618).

With --release-ended-owner an active plan of ANOTHER session is reset
the same way, but only when that session provably ended: a byte-identical copy
goes to .orchestrator/runtime/state-archive/ first, and without a confirmed copy
nothing changes (#2451). No-op reasons then: owner-live, owner-unknown (not
measurable counts as unknown), plan-own, plan-legacy (no session-id),
plan-unprovable (this process has no native id), plan-paused (a paused plan
waits for a user and is never released). The branch field is not read. Exit 2: archive-failed,
state-changed (the file changed meanwhile).

  --repo-root <dir>  Repository root holding the state dir (default: cwd)
  --release-ended-owner  Also reset an active plan whose owner session ended
  --owner-status     Read only. Report status, ownership, owner, guard and path
                     without locking, archiving or resetting STATE.md.
  --json             Emit {"changed", "reason", "path"} instead of one line; with
                     --release-ended-owner also "owner" {state, reason,
                     session_id}, "archive" and "sha256" once known.
                     With --owner-status emit the five fields listed above.
  --help             Show this help
  --version          Show the plugin version

Example: node scripts/state-md-idle-reset.mjs --json
Exit codes: 0 status, reset or no-op, 1 bad CLI arguments (Node also exits 1 when this
              script fails to load; STATE.md is unchanged then),
            2 I/O error, --repo-root not a directory, or a write the
              STATE.md guards or the release refused
`;

/** Reasons under which writeStateMd or the release refused a wanted write. */
const REFUSED = new Set(['size-ceiling', 'frontmatter-unsafe', 'archive-failed', 'state-changed']);

/** Where {@link archiveStateMd} keeps the copies of released plans, under the repo root. */
const STATE_ARCHIVE_DIR = path.join('.orchestrator', 'runtime', 'state-archive');

/**
 * Writes `raw` to a new file under {@link STATE_ARCHIVE_DIR}, reads it back and
 * compares the hash. `wx` never overwrites an existing copy; a copy that cannot
 * be confirmed is removed again.
 *
 * CEILING (BV-004): nobody sweeps the copies, and a write guard that keeps
 * refusing after the copy adds one per session start. Revisit when a checkout
 * holds more than a handful of them.
 *
 * @param {string} repoRoot
 * @param {string} sessionId  a UUID: the caller archives only for an `ended`
 *   owner, which `resolveForeignPlanOwner` never answers for another id shape
 * @param {Buffer} raw
 * @returns {{archive: string, sha256: string}}
 * @throws {Error} when no confirmed copy exists
 */
function archiveStateMd(repoRoot, sessionId, raw) {
  const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const sha256 = hash(raw);
  const dir = path.join(repoRoot, STATE_ARCHIVE_DIR);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const archive = path.join(dir, `${sessionId}_${stamp}_${sha256.slice(0, 12)}.md`);
  let confirmed = false;
  let mine = true;
  try {
    writeFileSync(archive, raw, { flag: 'wx', mode: 0o600, flush: true });
    confirmed = hash(readFileSync(archive)) === sha256;
  } catch (error) {
    mine = error?.code !== 'EEXIST';
    throw error;
  } finally {
    if (!confirmed && mine) {
      try { unlinkSync(archive); } catch { /* never created, or not removable */ }
    }
  }
  if (!confirmed) throw new Error(`copy differs from STATE.md: ${archive}`);
  return { archive, sha256 };
}

/**
 * The release of an `active` foreign plan whose owner ended (#2451). Runs under the
 * STATE.md lock: classify the file, measure its owner, and only for `ended`
 * archive the exact bytes and hand back the idle rewrite. The measurement stays
 * inside the lock: 121 to 218 ms per run on the real ledgers (2026-12-12),
 * against a 10 s lock timeout.
 *
 * @param {string} repoRoot
 * @param {string} statePath
 * @param {string} contents  what `writeStateMd` read from `statePath`
 * @returns {Promise<{contents?: string, reason?: string, owner?: object, archive?: string, sha256?: string}>}
 *   `contents` only when the plan may be rewritten; otherwise `reason`
 */
export async function releaseEndedPlan(repoRoot, statePath, contents) {
  const raw = readFileSync(statePath);
  // Not the file writeStateMd judged, or bytes a UTF-8 round trip would lose.
  if (!raw.equals(Buffer.from(contents, 'utf8'))) return { reason: 'state-changed' };
  const precheck = classifyCloseState({ repoRoot, stateDir: path.relative(repoRoot, path.dirname(statePath)) });
  if (precheck.ownership !== 'foreign') return { reason: `plan-${precheck.ownership}` };
  if (precheck.status === 'paused') return { reason: 'plan-paused' };
  const found = await resolveForeignPlanOwner(precheck, { repoRoot });
  if (!found) return { reason: 'state-changed' };
  const owner = { ...found, session_id: precheck.stateSessionId };
  if (owner.state !== 'ended') return { reason: `owner-${owner.state}`, owner };
  let copy;
  try {
    copy = archiveStateMd(repoRoot, precheck.stateSessionId, raw);
  } catch (error) {
    process.stderr.write(`⚠ resetStateMdToIdleOnDisk: no confirmed copy of ${statePath}, nothing changed — ${error.message}\n`);
    return { reason: 'archive-failed', owner };
  }
  // The owner may have come back while its ledgers were read.
  const live = await ownerLiveSign(owner.session_id);
  if (live) return { reason: 'owner-live', owner: { ...owner, state: 'live', reason: live }, ...copy };
  // A writer outside the lock (an Edit of STATE.md) during the measurement.
  if (!readFileSync(statePath).equals(raw)) return { reason: 'state-changed', owner, ...copy };
  return { contents: resetStateMdToIdle(contents, { allowActive: true }).contents, owner, ...copy };
}

async function readOwnerStatus(repoRoot) {
  const { path: statePath } = resolveStateMdWriteTarget(repoRoot, { completedHandoff: true });
  const precheck = classifyCloseState({ repoRoot, stateDir: path.relative(repoRoot, path.dirname(statePath)) });
  const { status, ownership, stateSessionId } = precheck;
  const found = await resolveForeignPlanOwner(precheck, { repoRoot });
  const owner = found ? { ...found, session_id: stateSessionId } : null;
  const guard = owner ? await liveForeignOwner(stateSessionId) : null;
  return { status, ownership, owner, guard, path: statePath };
}

async function main() {
  let options;
  try {
    options = parseArgs({
      options: {
        'repo-root': { type: 'string' },
        'release-ended-owner': { type: 'boolean' },
        'owner-status': { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean' },
        version: { type: 'boolean' },
      },
      allowPositionals: false,
    }).values;
  } catch (error) {
    process.stderr.write(`state-md-idle-reset: ${error.message}\n`);
    process.exit(1);
  }

  if (options['owner-status'] && options['release-ended-owner']) {
    process.stderr.write('state-md-idle-reset: --owner-status cannot be combined with --release-ended-owner\n');
    process.exit(1);
  }

  if (options.help) {
    process.stdout.write(HELP);
  } else if (options.version) {
    process.stdout.write(
      `${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\n`,
    );
  } else {
    const repoRoot = resolve(options['repo-root'] ?? process.cwd());
    // The STATE.md lock would otherwise create <repoRoot>/.orchestrator/ for a
    // root that does not exist and report a harmless-looking `missing`.
    let rootStat;
    try {
      rootStat = statSync(repoRoot, { throwIfNoEntry: false });
    } catch {
      rootStat = undefined; // EACCES / ELOOP: an I/O error, exit 2 below
    }
    if (!rootStat?.isDirectory()) {
      process.stderr.write(`state-md-idle-reset: --repo-root is not a directory: ${repoRoot}\n`);
      process.exit(2);
    }
    let result;
    try {
      if (options['owner-status']) {
        const report = await readOwnerStatus(repoRoot);
        const { status, ownership, owner, guard } = report;
        process.stdout.write(
          options.json
            ? `${JSON.stringify(report)}\n`
            : `${status ?? 'unknown'} (${ownership ?? 'unknown'}): ${report.path}`
              + `${owner ? ` — owner ${owner.session_id}: ${owner.state} (${owner.reason})` : ''}`
              + `${guard ? ` — guard: ${guard}` : ''}\n`,
        );
        return;
      }
      const opts = options['release-ended-owner'] ? { releasePlan: releaseEndedPlan } : {};
      result = await resetStateMdToIdleOnDisk(repoRoot, opts);
    } catch (error) {
      process.stderr.write(`state-md-idle-reset: ${error.message}\n`);
      process.exit(2);
    }
    const { changed, path, reason = null, ...release } = result;
    process.stdout.write(
      options.json
        ? `${JSON.stringify({ changed, reason, path, ...release })}\n`
        : `${changed ? 'reset to idle' : `unchanged (${reason})`}: ${path}`
          + `${release.owner ? ` — owner ${release.owner.session_id}: ${release.owner.state} (${release.owner.reason})` : ''}`
          + `${release.archive ? ` — copy: ${release.archive}` : ''}\n`,
    );
    if (REFUSED.has(reason)) process.exit(2);
  }
}

if (isMainModule(import.meta.url)) await main();
