#!/usr/bin/env node
/**
 * promote-vault-strict.mjs — promotes vault-integration mode: warn → strict
 * for eligible repos that pass the #305 DoD (≤5% invalid learnings + sessions).
 *
 * Usage:
 *   node scripts/promote-vault-strict.mjs [--repo <path>] [--apply] [--no-baseline]
 *
 * Flags:
 *   --repo <path>    Process only the given repo path (overrides ELIGIBLE_REPOS list)
 *   --apply          Commit only clean tracked targets in their own checkout (DEFAULT: dry-run)
 *   --no-baseline    Skip the baseline template at ~/Projects/projects-baseline/…
 *
 * Exit codes:
 *   0  All repos processable (committed, already-strict, or no-config skips)
 *   1  One or more unrecoverable errors occurred
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { getCrossRepoProjects, getConfinementRoot, resolveCrossRepoEntry } from './lib/config/cross-repo.mjs';
import { _parseVaultIntegration } from './lib/config/vault-integration.mjs';
import { configEditTarget } from './lib/config/edit-target.mjs';
import { validatePathInsideProject } from './lib/path-utils.mjs';
import { instructionPreference, resolveProjectParents } from './lib/platform.mjs';
import { expandTilde, resolveInstructionFile } from './lib/common.mjs';
import { spawnSync } from './lib/native-command.mjs';

const COMMIT_MSG = 'chore(orchestrator): Promote vault-integration to strict mode — refs #305';

// ---------------------------------------------------------------------------
// Arg parsing
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);

const helpFlag = args.includes('--help') || args.includes('-h');
if (helpFlag) {
  process.stdout.write(`Usage: promote-vault-strict.mjs [--repo <path>] [--apply] [--no-baseline]

Options:
  --repo <path>    Process only the given repo path (overrides ELIGIBLE_REPOS list)
  --apply          Commit only clean tracked targets in their own checkout (default: dry-run)
  --no-baseline    Skip the baseline template

Exit codes:  0 success  1 error
`);
  process.exit(0);
}

let options;
try {
  options = parseArgs({ args, options: {
    repo: { type: 'string', multiple: true },
    apply: { type: 'boolean' },
    'no-baseline': { type: 'boolean' },
  } }).values;
  if (options.repo && (options.repo.length !== 1 || !options.repo[0].trim())) {
    throw new Error('expected one --repo path');
  }
} catch (err) {
  process.stderr.write('promote-vault-strict: ' + err.message + '\n');
  process.exit(1);
}
const applyFlag = options.apply === true;
const dryRun = !applyFlag;
const noBaseline = options['no-baseline'];
const singleRepo = options.repo?.[0];

// ---------------------------------------------------------------------------
// Vault-integration mode replacement
// ---------------------------------------------------------------------------

// The runtime accepts inline objects, indented keys and Markdown bullets.
// It also defaults a missing or invalid mode to warn. Require an explicit
// scalar and let that same parser prove that only the effective mode changes.
function promotion(content) {
  const config = _parseVaultIntegration(content);
  if (config.mode === 'strict') return { status: 'already-strict' };
  if (config.mode !== 'warn' || !content.includes('vault-integration:')) return { status: 'no-config' };

  const lines = content.split('\n');
  const mode = /(^\s+(?:-\s+)?(?:\*\*)?mode(?:\*\*:|:(?:\*\*)?)|[{,]\s*mode\s*:)\s*(['"]?)warn\2(?=\s*(?:$|[#},]))/i;
  for (const [i, line] of lines.entries()) {
    if (!line.includes('vault-integration') && !/^\s/.test(line)) continue;
    const updated = line.replace(mode, (value) => value.replace(/warn/i, 'strict'));
    if (updated === line) continue;
    const candidate = lines.with(i, updated).join('\n');
    if (isDeepStrictEqual(_parseVaultIntegration(candidate), { ...config, mode: 'strict' })) {
      return { status: 'would-change', content: candidate, lineNumber: i + 1 };
    }
  }
  return { status: 'no-config' };
}

// ---------------------------------------------------------------------------
// Git helpers
// ---------------------------------------------------------------------------

// A caller inside a hook can inherit another checkout and index even with -C.
function checkoutGit(repoDir) {
  function run(args, env) {
    const result = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', timeout: 15_000, env });
    if (result.status !== 0) throw new Error(result.stderr?.trim() || 'git ' + args[0] + ' failed');
    return result.stdout.replace(/\r?\n$/, '');
  }
  const local = new Set(run(['rev-parse', '--local-env-vars'], process.env).split(/\r?\n/));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !local.has(key.toUpperCase())));
  const git = (args) => run(args, env);
  if (realpathSync(git(['rev-parse', '--show-toplevel'])) !== realpathSync(repoDir)) {
    throw new Error('expected the root of a Git checkout');
  }
  return git;
}

// ---------------------------------------------------------------------------
// Process a single target (repo or standalone file)
// ---------------------------------------------------------------------------

/**
 * @typedef {{ repo: string, configFile: string | null, status: string, commitSha: string, lineNumber: number | null }} RepoResult
 */

const TEMPLATE = join('templates', 'shared', 'CLAUDE.md.template');

/** @returns {RepoResult} */
function processRepo(repoDir, { apply, template = false }) {
  const names = template ? [TEMPLATE] : ['CLAUDE.md', 'AGENTS.md'];
  const repo = template ? join(repoDir, TEMPLATE) : repoDir;
  const prefer = instructionPreference(repoDir);
  let configFile = template ? (existsSync(repo) ? repo : null) : resolveInstructionFile(repoDir, { prefer })?.path ?? null;
  let lineNumber = null;
  const result = (status, commitSha = '') => ({ repo, configFile, status, commitSha, lineNumber });
  if (!configFile) {
    if (template) process.stderr.write('promote-vault-strict: WARN baseline template not found: ' + repo + '\n');
    return result('no-config-file');
  }

  try {
    // Bootstrap may link CLAUDE.md to AGENTS.md. Preview, edit and commit
    // the same root file. A template has exactly one permitted location.
    const target = configEditTarget(configFile, repoDir);
    const path = relative(realpathSync(repoDir), target.path);
    if (!names.includes(path)) throw new Error('unexpected instruction link target');
    configFile = join(repoDir, path);
    const content = readFileSync(target.path, 'utf8');
    const update = promotion(content);
    if (update.status !== 'would-change') return result(update.status);
    lineNumber = update.lineNumber;
    if (!apply) {
      process.stdout.write('  ' + configFile + ':' + lineNumber + ': mode: warn → mode: strict\n');
      return result('would-change');
    }

    // Only the tracked, clean target belongs in this commit. Leave all
    // other staged work alone, including work staged before this invocation.
    const git = checkoutGit(repoDir);
    git(['ls-files', '--error-unmatch', '--', path]);
    if (git(['status', '--porcelain=v1', '--', path])) throw new Error('pending changes to the target');
    target.write(update.content);
    git(['commit', '--only', '-m', COMMIT_MSG, '--', path]);
    const sha = git(['rev-parse', '--short', 'HEAD']);
    process.stdout.write('  committed ' + sha + ' in ' + repoDir + (template ? ' (baseline template)' : '') + '\n');
    return result('committed', sha);
  } catch (err) {
    process.stderr.write('promote-vault-strict: ERROR ' + configFile + ': ' + err.message + '\n');
    return result('error');
  }
}

// ---------------------------------------------------------------------------
// Summary table
// ---------------------------------------------------------------------------

/**
 * Render a Markdown table from results.
 * @param {RepoResult[]} results
 */
function renderTable(results) {
  const rows = results.map((r) => {
    const repoLabel = r.repo.replace(homedir(), '~');
    const configLabel = r.configFile ? r.configFile.replace(homedir(), '~') : '—';
    return [repoLabel, configLabel, r.status, r.commitSha || '—'];
  });

  const headers = ['repo', 'config-file', 'status', 'commit-sha'];
  const allRows = [headers, ...rows];

  // Column widths
  const widths = headers.map((_, ci) =>
    Math.max(...allRows.map((row) => row[ci].length))
  );

  const sep = widths.map((w) => '-'.repeat(w)).join(' | ');
  const header = headers.map((h, ci) => h.padEnd(widths[ci])).join(' | ');
  const body = rows.map((row) => row.map((cell, ci) => cell.padEnd(widths[ci])).join(' | ')).join('\n');

  return `${header}\n${sep}\n${body}`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// Keep the original confinement check. A join or tilde expansion can also
// erase a symlink before '..', so check the requested physical root as well.
function guardedProject(raw, root, entry) {
  const lexical = validatePathInsideProject(entry?.path ?? resolve(expandTilde(raw)), root);
  if (!lexical.ok) return lexical;
  let input = raw;
  if (raw.startsWith('~/')) input = homedir() + raw.slice(1);
  else if (entry?.kind === 'name') input = root + '/' + raw;
  try {
    const physical = resolveProjectParents(input);
    return physical === input ? lexical : validatePathInsideProject(physical, root);
  } catch {
    return { ok: false, reason: 'unresolved project path' };
  }
}

async function main() {
  process.stdout.write(
    `promote-vault-strict: ${dryRun ? 'DRY-RUN' : 'APPLY'} mode\n\n`
  );

  /** @type {RepoResult[]} */
  const results = [];

  if (singleRepo) {
    // Single-repo mode
    const singleRoot = getConfinementRoot();
    const singleGuard = guardedProject(singleRepo, singleRoot);
    if (!singleGuard.ok) {
      process.stderr.write(
        `promote-vault-strict: ERROR rejecting --repo path outside confinement root ${JSON.stringify(singleRoot)} ` +
        `for ${JSON.stringify(singleRepo)} (reason: ${singleGuard.reason})\n`
      );
      process.exit(1);
    }
    process.stdout.write(`Processing: ${singleGuard.lexicalPath}\n`);
    results.push(processRepo(singleGuard.lexicalPath, { apply: applyFlag }));
  } else {
    // Batch mode — load eligible repos from Session Config
    const eligibleRepos = await getCrossRepoProjects();

    if (eligibleRepos.length === 0) {
      process.stderr.write(
        'cross-repo: no projects configured (set cross-repo.projects in Session Config) — nothing to do.\n'
      );
      process.exit(0);
    }

    const batchRoot = getConfinementRoot();
    let baseline;
    for (const rawPath of eligibleRepos) {
      const entry = resolveCrossRepoEntry(rawPath, { projectsRoot: batchRoot, exists: () => false });
      const guard = guardedProject(rawPath, batchRoot, entry);
      if (!guard.ok) {
        process.stderr.write(
          `promote-vault-strict: WARN rejecting confined-path violation for ${JSON.stringify(rawPath)} (reason: ${guard.reason})\n`
        );
        continue;
      }
      process.stdout.write('Processing: ' + guard.lexicalPath + '\n');
      results.push(processRepo(guard.lexicalPath, { apply: applyFlag }));
      if (rawPath === 'projects-baseline' || rawPath.endsWith('/projects-baseline')) {
        baseline ??= guard.lexicalPath;
      }
    }

    // Reuse the confined, resolved batch entry. Never reconstruct it under HOME.
    if (!noBaseline && baseline) {
      process.stdout.write('Processing baseline: ' + join(baseline, TEMPLATE) + '\n');
      results.push(processRepo(baseline, { apply: applyFlag, template: true }));
    }
  }

  process.stdout.write('\n## Summary\n\n');
  process.stdout.write(renderTable(results));
  process.stdout.write('\n');

  // Exit code
  const hasError = results.some((r) => r.status === 'error');
  process.exit(hasError ? 1 : 0);
}

main().catch((err) => {
  process.stderr.write(`promote-vault-strict: unexpected error: ${err.message}\n`);
  process.exit(1);
});
