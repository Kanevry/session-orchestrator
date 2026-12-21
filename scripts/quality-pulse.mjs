#!/usr/bin/env node
/**
 * quality-pulse.mjs — read-only CLI over `scripts/lib/quality-pulse.mjs`
 * (#2390). Prints when each quality check last ran in this checkout and
 * whether the next one is due.
 *
 * Exit codes (`.claude/rules/cli-design.md`):
 *   0  pulse produced — also when a check reads `due: null` (not measurable),
 *      which is a reading, not a failure
 *   1  usage error
 *   2  unexpected error, no pulse printed
 */

import { isMainModule } from './lib/is-main-module.mjs';
import { CHECK_KINDS, DURATION_GATES, computeQualityPulse } from './lib/quality-pulse.mjs';
import { gitEnv } from './lib/quality-pulse/tier.mjs';
import { hookProgram } from './lib/program-lookup.mjs';
import { spawnSync } from './lib/native-command.mjs';

const USAGE = `quality-pulse — when did each quality check last run, and is it due? (read-only)

USAGE
  node scripts/quality-pulse.mjs [--json]

FLAGS
  --json      Print the pulse as JSON (schema_version 1).
  -h, --help  Show this help and exit.

CHECKS
  ${CHECK_KINDS.join(', ')}
  due: true | false | null (null = not measurable; the reason says why)

GATE DURATIONS
  ${DURATION_GATES.join(', ')}: newest Full Gate run against the median of up to
  10 before it; regression true | false | null (null under 5 runs)

EXIT CODES
  0  pulse produced   1  usage error   2  unexpected error (no pulse)
`;

/**
 * The checkout's top level, so a run from a subdirectory reads the repo's
 * ledgers rather than `<subdir>/.orchestrator/`. `null` when git cannot say
 * (not a git checkout, git missing or timed out). Runs with the `GIT_*`-free
 * env of the size count (#2393): from a git hook `GIT_DIR` would otherwise name
 * another repo's top level.
 *
 * @param {string} cwd
 * @returns {string|null}
 */
function gitTopLevel(cwd) {
  try {
    const r = spawnSync(hookProgram('git', cwd), ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      env: gitEnv(),
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const top = r.status === 0 && typeof r.stdout === 'string' ? r.stdout.trim() : '';
    return top === '' ? null : top;
  } catch {
    return null;
  }
}

/** @param {boolean|null} due */
const dueWord = (due) => (due === true ? 'due' : due === false ? 'ok' : 'unknown');

/**
 * @param {string[]} argv
 * @param {{cwd?: string, now?: () => Date, stdout?: {write: Function}, stderr?: {write: Function},
 *   topLevel?: (cwd: string) => string|null}} [deps]
 * @returns {{exitCode: number}}
 */
export function main(argv, deps = {}) {
  const {
    cwd = process.cwd(),
    now = () => new Date(),
    stdout = process.stdout,
    stderr = process.stderr,
    topLevel = gitTopLevel,
  } = deps;
  let json = false;
  for (const arg of Array.isArray(argv) ? argv : []) {
    if (arg === '--json') json = true;
    else if (arg === '-h' || arg === '--help') {
      stdout.write(USAGE);
      return { exitCode: 0 };
    } else {
      stderr.write(`quality-pulse: unknown argument ${JSON.stringify(arg)}\nRun with --help for usage.\n`);
      return { exitCode: 1 };
    }
  }

  const top = topLevel(cwd);
  const repoRoot = top ?? cwd;
  // Additive to schema_version 1: where the pulse looked, and why when git
  // could not name the checkout (then the cwd is read as the repo root).
  const pulse = {
    ...computeQualityPulse({ repoRoot, now: now() }),
    repo_root: repoRoot,
    ...(top === null ? { repo_root_note: 'git rev-parse --show-toplevel failed; using the current directory' } : {}),
  };
  if (json) {
    stdout.write(`${JSON.stringify(pulse, null, 2)}\n`);
    return { exitCode: 0 };
  }
  const skipped = pulse.skipped_files ? `, ${pulse.skipped_files} tracked files missing` : '';
  const size =
    pulse.size_tier === null
      ? `size tier unknown (${pulse.size_reason}${skipped})`
      : `size tier ${pulse.size_tier} (${pulse.code_lines} code lines${skipped})`;
  const lines = [`quality pulse ${pulse.measured_at} — ${repoRoot} — ${size}`];
  if (pulse.repo_root_note) lines.push(`  note: ${pulse.repo_root_note}`);
  for (const kind of CHECK_KINDS) {
    const c = pulse.checks[kind];
    const last = c.last_run === null ? 'never' : `${c.last_run.slice(0, 10)} (${c.age_days}d)`;
    const every = c.interval_days === null ? '' : ` every ${c.interval_days}d`;
    const why = c.reason ? ` — ${c.reason}` : '';
    lines.push(`  ${dueWord(c.due).padEnd(7)} ${kind.padEnd(14)} last ${last}${every}${why}`);
  }
  const gd = pulse.gate_durations;
  const newest = gd.newest_host !== undefined ? `; newest run on ${gd.newest_host ?? 'unknown host'}` : '';
  lines.push(`  gate durations (full gate, host ${gd.host ?? 'none'}${newest})`);
  for (const gate of DURATION_GATES) {
    const g = gd.gates[gate];
    const word = g.regression === true ? 'slower' : g.regression === false ? 'ok' : 'unknown';
    const when = g.latest_at ? ` on ${g.latest_at.slice(0, 10)}` : '';
    const nums = g.latest_seconds === null ? 'no run' : `last ${g.latest_seconds}s${when}, median ${g.median_seconds ?? '–'}s`;
    lines.push(`  ${word.padEnd(7)} ${gate.padEnd(14)} ${nums} over ${g.runs} runs${g.reason ? ` — ${g.reason}` : ''}`);
  }
  stdout.write(`${lines.join('\n')}\n`);
  return { exitCode: 0 };
}

if (isMainModule(import.meta.url)) {
  try {
    // exitCode, not exit(): stdout on a macOS pipe is async and would be cut off.
    process.exitCode = main(process.argv.slice(2)).exitCode;
  } catch (err) {
    process.stderr.write(`quality-pulse: unexpected error: ${err?.stack ?? err}\n`);
    process.exitCode = 2;
  }
}
