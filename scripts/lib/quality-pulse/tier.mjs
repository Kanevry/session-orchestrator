/**
 * tier.mjs — the ONE definition of a repo's size tier and of the quality-sweep
 * event (#2390). `scripts/lib/quality-pulse.mjs` and the `quality-sweep`
 * signal of the `maintenance-due` banner (#2391) both import it, because two
 * copies of the line count or the thresholds would disagree at the boundaries.
 *
 * A leaf on purpose: no ledger reader and no writer in its import closure, so
 * a session-start probe can import it and stay a reader.
 *
 * @module scripts/lib/quality-pulse/tier
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { classifyPath } from '../tests-src-ratio.mjs';
import { hookProgram } from '../program-lookup.mjs';
import { spawnSync } from '../native-command.mjs';

/**
 * The event a completed quality sweep leaves behind (emitter:
 * `scripts/quality-sweep-emit.mjs`, #2391). The issue text names
 * `orchestrator.quality-sweep.completed`, but `ORCHESTRATOR_EVENT_RE` in
 * `scripts/lib/events-schema.mjs` rejects a hyphen in the domain segment, so
 * the name uses an underscore like `orchestrator.backlog.refine_completed`.
 */
export const QUALITY_SWEEP_EVENT = 'orchestrator.quality_sweep.completed';

/**
 * Size-tier boundaries in tracked code lines.
 *
 * NAMED CEILING (BV-004): `small` below 5,000 lines (one sweep a month is
 * enough when the whole repo fits in a few hours of reading), `medium` up to
 * 50,000 (every two weeks), `large` above (weekly). The numbers come from the
 * issue (#2390), not from a measured defect rate. REVISIT TRIGGER: a fleet
 * census where the `quality-sweep` row is due on more than ~1 session start in
 * 10 of repos that sweep on schedule (HR-101), or a sweep in a `large` repo
 * that regularly finds nothing — then re-aim the interval, never only widen it.
 */
export const SMALL_MAX_LINES = 4_999;
export const MEDIUM_MAX_LINES = 50_000;

/** The longest interval any tier can have — what the events ledger must cover. */
export const MAX_TIER_INTERVAL_DAYS = 30;

/** Interval in days per tier. None may exceed {@link MAX_TIER_INTERVAL_DAYS}, the banner's events window. */
export const TIER_INTERVAL_DAYS = Object.freeze({ small: MAX_TIER_INTERVAL_DAYS, medium: 14, large: 7 });

/**
 * Paths the size count leaves out although `classifyPath` calls them code:
 * build output, vendored code and generated or minified files. Lockfiles and
 * data files never reach this filter, because `classifyPath` counts only code
 * extensions. Known blind spot: a generated file without one of these markers
 * counts. REVISIT TRIGGER: a repo whose tier flips because of a committed
 * generated file — add its marker here.
 */
const NOT_AUTHORED_RE = /(^|\/)(dist|build|vendor|node_modules|generated|__generated__)\/|\.min\.[^./]+$|\.generated\.[^./]+$/;

/**
 * Tier for a line count.
 *
 * @param {number} lines tracked code lines
 * @returns {'small'|'medium'|'large'}
 */
export function sizeTierFor(lines) {
  if (lines <= SMALL_MAX_LINES) return 'small';
  if (lines <= MEDIUM_MAX_LINES) return 'medium';
  return 'large';
}

/**
 * The child must answer for `root`: an ambient `GIT_DIR` outranks `-C`.
 * Exported for the pulse CLI's own `git rev-parse` (#2393), so a call from a
 * git hook, where `GIT_DIR` is set, never names another repo's top level.
 */
export function gitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  return env;
}

/** Physical lines of a buffer, same rule as `countPhysicalLines` in tests-src-ratio. */
function physicalLines(buf) {
  if (buf.length === 0) return 0;
  let n = 0;
  let i = -1;
  while ((i = buf.indexOf(10, i + 1)) !== -1) n += 1;
  return buf[buf.length - 1] === 10 ? n : n + 1;
}

/**
 * Count the tracked code lines of a checkout.
 *
 * Universe: `git ls-files`, kept when `classifyPath` (the TV-003 recipe) calls
 * the path code, minus {@link NOT_AUTHORED_RE}. Test code counts: it is code the
 * sweep reads too. A tracked file missing from the working tree is skipped and
 * counted in `skipped`.
 *
 * `stopAbove` ends the count as soon as the total passes it. The banner passes
 * {@link MEDIUM_MAX_LINES}: past that line the tier is `large` whatever follows,
 * so a large repo costs a fraction of its size. Measured 2026-12-02 on this
 * repo (1,777 code files, 693,867 lines): a full count took 52–56 ms warm and
 * 288 ms cold.
 *
 * @param {object} opts
 * @param {string} opts.repoRoot
 * @param {number} [opts.stopAbove] stop once the count exceeds this
 * @returns {{ok: true, lines: number, complete: boolean, files: number, skipped: number}
 *   | {ok: false, reason: 'not-a-git-repo'|'git-failed'}}
 *   `complete: false` ⇒ `lines` is a lower bound that already exceeds `stopAbove`.
 *   `files` counts the code files read, `skipped` the ones missing on disk;
 *   {@link tierForCount} turns both into a tier.
 */
export function countTrackedCodeLines({ repoRoot, stopAbove = Infinity }) {
  let res;
  try {
    res = spawnSync(hookProgram('git', repoRoot), ['-C', repoRoot, 'ls-files', '-z'], {
      env: gitEnv(),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    return { ok: false, reason: 'git-failed' };
  }
  if (res.status !== 0 || typeof res.stdout !== 'string') {
    const notRepo = typeof res.stderr === 'string' && /not a git repository/i.test(res.stderr);
    return { ok: false, reason: notRepo ? 'not-a-git-repo' : 'git-failed' };
  }
  let lines = 0;
  let files = 0;
  let skipped = 0;
  for (const rel of res.stdout.split('\0')) {
    if (rel === '' || classifyPath(rel) === null || NOT_AUTHORED_RE.test(rel)) continue;
    let buf;
    try {
      buf = readFileSync(path.join(repoRoot, rel));
    } catch {
      skipped += 1;
      continue;
    }
    files += 1;
    lines += physicalLines(buf);
    if (lines > stopAbove) return { ok: true, lines, complete: false, files, skipped };
  }
  return { ok: true, lines, complete: true, files, skipped };
}

/**
 * Largest share of tracked code files that may be missing from the working
 * tree (sparse checkout, deleted but not staged) before the count no longer
 * measures the repo (#2393 N1).
 *
 * A missing file can only make the count SMALLER, so the error always points
 * to a smaller tier with a longer interval. With at most 5 % of the files
 * missing, only a repo within a few percent above a boundary can drop, and then
 * by one tier (7 → 14 or 14 → 30 days). Above that the number is a guess.
 * NAMED CEILING (BV-004): the share counts files, not lines; a few missing
 * large files weigh more than their share. REVISIT TRIGGER: a repo whose tier
 * reads `null` with this reason although its checkout is complete, or one
 * that flips tier when its sparse checkout is widened.
 */
export const MAX_SKIPPED_SHARE = 0.05;

/**
 * The size tier a count supports, or why it supports none. The ONE rule the
 * pulse and the `maintenance-due` banner both apply, so the two cannot disagree
 * about the interval (#2393: a pulse `null` beside a banner "due" never runs
 * step 9 headless).
 *
 * `large` survives missing files: they can only add lines. A count stopped at
 * `stopAbove` (`complete: false`) is a lower bound past the medium boundary and
 * is `large` for the same reason.
 *
 * @param {ReturnType<typeof countTrackedCodeLines>} size
 * @returns {{tier: 'small'|'medium'|'large', reason: null}
 *   | {tier: null, reason: 'not-a-git-repo'|'git-failed'|'tracked-files-missing'}}
 */
export function tierForCount(size) {
  if (!size?.ok) return { tier: null, reason: size?.reason ?? 'git-failed' };
  const tier = sizeTierFor(size.lines);
  if (tier === 'large' || size.complete === false) return { tier: 'large', reason: null };
  const seen = (size.files ?? 0) + (size.skipped ?? 0);
  if (seen > 0 && (size.skipped ?? 0) / seen > MAX_SKIPPED_SHARE) {
    return { tier: null, reason: 'tracked-files-missing' };
  }
  return { tier, reason: null };
}
