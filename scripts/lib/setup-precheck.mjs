/**
 * setup-precheck.mjs — shared read-only setup measurement (#2230, first cut).
 *
 * Reports, per item, what a repo has (git, VCS remote, package manager and the
 * test/typecheck/lint commands) so callers can ask little and never fall back
 * to an assumed npm. Composes the existing detectors; writes nothing (stage 0,
 * which writes, lives in `scripts/setup-precheck.mjs --apply`).
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { detectVcsFamily } from './vcs-repo-spec.mjs';
import { detectPackageManager, defaultQualityGateCommands } from './package-manager.mjs';
import { resolveInstructionFile } from './common.mjs';
import { detectPlatform, resolveConfigFile } from './platform.mjs';
import { _extractConfigSection } from './config/section-extractor.mjs';

/** @typedef {{ key: string, status: 'detected'|'skipped'|'unknown', value: string|null, reason: string }} PrecheckItem */

const SCRIPT_KEYS = ['test', 'typecheck', 'lint'];

/** Comment stage 0 puts behind its own `skip`, so it can be told from the owner's. */
export const STAGE0_SKIP = '# no check:';

/**
 * Runtime artifacts stage 0 adds to `.gitignore`: the same list as the
 * `store-lock-ignore` block of `skills/bootstrap/_shared-template.md`, kept equal
 * by `tests/skills/bootstrap-store-lock-ignore.test.mjs`. A copy, because reading
 * the template at run time ships it twice in the Claude directory edition, which
 * sits at its file limit (#2299).
 */
export const RUNTIME_IGNORE_PATTERNS = Object.freeze([
  '.orchestrator/metrics/events.jsonl',
  '.orchestrator/metrics/subagents.jsonl',
  '.orchestrator/metrics/skill-invocations.jsonl',
  '.orchestrator/metrics/*.jsonl.lock*', '.file.lock.*',
  '.orchestrator/metrics/*.jsonl.bak-*',
  '.orchestrator/session.lock', '.orchestrator/.session.lock.*',
  '.orchestrator/runtime/',
  '.orchestrator/current-session.json', '.orchestrator/.current-session.*',
  '.orchestrator/host.json*',
  '.orchestrator/state.lock*', '.orchestrator/.state.lock.*',
  '.orchestrator/rules.lock*',
  '.orchestrator/wave-dispatch-scopes.*', '.orchestrator/.wave-dispatch-scopes.*',
  '.orchestrator/wave-transcript-tail.lock*', '.orchestrator/.wave-transcript-tail.lock.*',
  '.orchestrator/metrics/proposals-write.lock*', '.orchestrator/metrics/.proposals-write.lock.*',
  '.orchestrator/staging-fence/',
  '.orchestrator/tmp/',
  '.orchestrator/metrics/*.jsonl.bak.*', '.orchestrator/metrics/*.jsonl.tmp-*', '.orchestrator/metrics/.*.tmp.*',
  '.orchestrator/metrics/*.jsonl.[0-9]*', '.orchestrator/metrics/*.jsonl.archive-*', '.orchestrator/metrics/_archive/',
  '.orchestrator/pending-dream.md',
  '.orchestrator/dialectic-pending.md', '.orchestrator/dialectic-last-run', '.orchestrator/consumed/',
  '.orchestrator/promoted-from.json',
  '.orchestrator/welcome-banner-pending',
  '.orchestrator/debug/',
  '.orchestrator/eval/',
  '.orchestrator/acceptance/*/*.verify.json*', '.orchestrator/acceptance/*/*.goal.json*',
  '.orchestrator/metrics/verification-failures/',
  '.orchestrator/metrics/ux-grill/', '.orchestrator/metrics/test-runs/',
  '.orchestrator/review/runs/',
  '.orchestrator/metrics/repo-audit-*.json',
  '.orchestrator/metrics/proposals-summary-*.json',
  '.orchestrator/metrics/.backfilled-*.marker',
  '.orchestrator/*.log', '.orchestrator/metrics/*.log',
  '.claude/wave-scope.json', '.claude/filescopes/',
  '.codex/wave-scope.json', '.codex/filescopes/',
  '.cursor/wave-scope.json', '.cursor/filescopes/',
  '.pi/wave-scope.json', '.pi/filescopes/',
]);

function readScripts(repoRoot) {
  const path = join(repoRoot, 'package.json');
  if (!existsSync(path)) return { exists: false, scripts: {} };
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const scripts =
    parsed && typeof parsed.scripts === 'object' && parsed.scripts ? parsed.scripts : {};
  return { exists: true, scripts };
}

function probe(key, fn) {
  try {
    return { key, ...fn() };
  } catch (error) {
    return {
      key,
      status: 'unknown',
      value: null,
      reason: `probe failed: ${error?.message ?? String(error)}`,
    };
  }
}

/**
 * Run all setup probes. Never throws; a failing probe yields `status: 'unknown'`.
 *
 * @param {{ repoRoot?: string, gitRun?: Function }} [opts]
 * @returns {{ repoRoot: string, items: PrecheckItem[], summary: { detected: number, skipped: number, unknown: number } }}
 */
export function runSetupPrecheck({ repoRoot = process.cwd(), gitRun } = {}) {
  const items = [];

  items.push(
    probe('git', () => {
      if (!existsSync(repoRoot))
        return { status: 'skipped', value: 'no', reason: 'repo root does not exist' };
      // `.git` is a dir (checkout) or a file (linked worktree); walk up like git does.
      let dir = repoRoot;
      for (;;) {
        if (existsSync(join(dir, '.git')))
          return { status: 'detected', value: 'yes', reason: 'inside a git work tree' };
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      return { status: 'skipped', value: 'no', reason: 'not inside a git work tree' };
    }),
  );

  items.push(
    probe('vcs', () => {
      const res = detectVcsFamily({ repoRoot, ...(gitRun ? { gitRun } : {}) });
      if (res.ok)
        return {
          status: 'detected',
          value: `${res.vcs} (remote ${res.name})`,
          reason: `remote ${res.name} resolved via ${res.via}`,
        };
      if (res.reason === 'no-remotes') {
        return {
          status: 'skipped',
          value: 'none',
          reason: 'no git remote (local only, nothing to push)',
        };
      }
      return { status: 'unknown', value: null, reason: res.reason };
    }),
  );

  let pm = null;
  let pkg = { exists: false, scripts: {} };
  let pkgUnreadable = false;
  items.push(
    probe('packageManager', () => {
      try {
        pkg = readScripts(repoRoot);
      } catch (err) {
        pkgUnreadable = true;
        throw err;
      }
      if (!pkg.exists) return { status: 'skipped', value: null, reason: 'no package.json' };
      pm = detectPackageManager(repoRoot);
      if (!pm)
        return {
          status: 'skipped',
          value: null,
          reason: 'no lockfile and no packageManager field',
        };
      return { status: 'detected', value: pm, reason: 'from packageManager field or lockfile' };
    }),
  );

  for (const key of SCRIPT_KEYS) {
    items.push(
      probe(key, () => {
        if (pkgUnreadable) return { status: 'unknown', value: null, reason: 'package.json unreadable' };
        if (!pkg.exists) return { status: 'skipped', value: null, reason: 'no package.json' };
        if (typeof pkg.scripts[key] !== 'string') {
          return { status: 'skipped', value: null, reason: `no "${key}" script in package.json` };
        }
        // `npm init` writes a test script that only fails; it is not a check.
        if (/no test specified.*exit 1/.test(pkg.scripts[key])) {
          return { status: 'skipped', value: null, reason: `"${key}" script is the npm init placeholder` };
        }
        return {
          status: 'detected',
          // A script without a lockfile still is a check: npm can run it.
          value: defaultQualityGateCommands(pm ?? 'npm')[key].command,
          reason: `"${key}" script present`,
        };
      }),
    );
  }

  const summary = { detected: 0, skipped: 0, unknown: 0 };
  for (const item of items) summary[item.status] += 1;
  return { repoRoot, items, summary };
}

/**
 * A `skip` that stage 0 wrote must never hide a check that exists by now (#2230):
 * such a key gets the measured command back. A `skip` the owner wrote stays.
 *
 * @param {{ repoRoot: string, commands: Record<string, string> }} opts
 *   `commands` is `{ test, typecheck, lint }` as configured.
 * @returns {Record<string, string>}  the commands to run
 */
export function resolveStage0Skips({ repoRoot, commands }) {
  const skipped = SCRIPT_KEYS.filter((key) => commands[key] === 'skip');
  if (skipped.length === 0) return commands;
  try {
    const prefer = resolveConfigFile(detectPlatform(repoRoot)) === 'AGENTS.md' ? 'agents' : 'claude';
    const file = resolveInstructionFile(repoRoot, { prefer })?.path;
    if (!file) return commands;
    const lines = _extractConfigSection(readFileSync(file, 'utf8'));
    const measured = new Map(runSetupPrecheck({ repoRoot }).items.map((i) => [i.key, i]));
    const resolved = { ...commands };
    for (const key of skipped) {
      const line = lines.filter((l) => l.startsWith(`${key}-command:`)).at(-1) ?? '';
      const ours = new RegExp(`^${key}-command:\\s*skip\\s+${STAGE0_SKIP}`).test(line);
      if (ours && measured.get(key)?.status === 'detected') resolved[key] = measured.get(key).value;
    }
    return resolved;
  } catch {
    return commands;
  }
}
