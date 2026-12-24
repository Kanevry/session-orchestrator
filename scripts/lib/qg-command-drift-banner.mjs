/**
 * qg-command-drift-banner.mjs — session-start banner probe for *-command changes.
 *
 * A Session Config `test-command` / `lint-command` / `typecheck-command` is code
 * that runs in the quality gate (`.claude/rules/security.md` § Session Config
 * Command Trust). This probe warns when such a value CHANGED and may not have
 * been reviewed yet, never merely because it differs from this plugin's own npm
 * commands (#2322: that comparison fired on 7 of 8 fleet repos — HR-101).
 *
 * Four findings, one line each:
 *   (a) uncommitted — the working-copy value differs from `HEAD:<config file>`;
 *   (b) recent      — a change to a `*-command` line reached the first-parent
 *                     history within {@link RECENT_CHANGE_DAYS};
 *   (c) foreign PM  — the first package manager called in the command differs
 *                     from the repo's canonical one (`package.json`
 *                     `packageManager`, else the lockfile);
 *   (d) ignored     — an indented top-level `*-command` line the parser skips,
 *                     so the gate runs another command (#2534).
 *
 * THREE return states (#1031 follow-up), the `ci-status-banner.mjs` contract:
 *   - `null`                       — read and measured, nothing to report
 *                                    (including "no Session Config file").
 *   - `{severity:'warn', message}` — one line per finding.
 *   - `{severity:'warn', message, degraded}` — something could not be measured
 *     and there is no other finding: `config-unreadable` (file present but not
 *     readable), `config-outside-repo` (symlink target outside the repo) or
 *     `git-unreadable` (no repo, unborn HEAD, timeout, git error). The
 *     loader reasons (`script-missing`, `spawn-failed`, `parse-error`) come first.
 *     A failed git read is never reported as "no change"; next to other
 *     findings it becomes an extra line naming the unchecked part.
 *
 * Config values are read from the raw file text with the same section/KV
 * parser `parseSessionConfig` uses, but WITHOUT its default substitution — an
 * absent key must not turn into `npm test` and then "change" or "call npm".
 *
 * @see #2322, #525, #526, #1031
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix, relative, sep } from 'node:path';

import { resolveCliConfigPath } from './common.mjs';
import { _coerceString } from './config/coercers.mjs';
import {
  _extractConfigSection,
  _parseKV,
  collectIgnoredGateLines,
  GATE_COMMAND_KEYS as COMMAND_KEYS,
} from './config/section-extractor.mjs';
import { execFileSync } from './native-command.mjs';
import { detectPlatform, resolveConfigFile } from './platform.mjs';
import { loadCommandsFromSessionConfigDetailed } from './quality-gate.mjs';

/**
 * Window for finding (b), in days.
 *
 * NAMED CEILING (BV-004): a fixed 7-day window. A change older than that is
 * assumed to have been seen in a review or a session start. REVISIT TRIGGER:
 * a reviewed change still warning for days (shorten) or an unreviewed change
 * found after the window (lengthen or key on the last reviewed SHA).
 */
export const RECENT_CHANGE_DAYS = 7;

/**
 * Per-call git timeout in ms. A healthy call takes ~10 ms; the two sequential
 * calls are bounded at 2x this value.
 *
 * NAMED CEILING (BV-004): a hung git can hold the probe for up to 3000 ms.
 * The probe runner never scores that as `timeout`: a synchronous probe's own
 * time counts as blocked loop time and is excluded from its `work_ms`. A hung
 * git shows up as `git-unreadable` instead. REVISIT TRIGGER: `git-unreadable`
 * in a repo whose git is readable.
 */
const GIT_TIMEOUT_MS = 1500;

// git log -G uses POSIX ERE. Match all three column-zero spellings
// (`key: value`, `- key: value`, `- **key:** value`), excluding children (#2515).
const COMMAND_NAME = `(${COMMAND_KEYS.join('|')})`;
const COMMAND_LINE = `^((-[[:space:]]+)?${COMMAND_NAME}:[[:space:]]|-[[:space:]]+[*][*][[:space:]]*${COMMAND_NAME}[[:space:]]*:[*][*])`;

/** Lockfile → package manager, in precedence order. */
const LOCKFILES = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['package-lock.json', 'npm'],
  ['yarn.lock', 'yarn'],
  ['bun.lockb', 'bun'],
  ['bun.lock', 'bun'],
];

/** First command token → the package manager it calls. */
const TOKEN_PM = Object.freeze({
  npm: 'npm',
  npx: 'npm',
  pnpm: 'pnpm',
  pnpx: 'pnpm',
  yarn: 'yarn',
  bun: 'bun',
  bunx: 'bun',
});

const TRUST_LINE =
  'Verify the changes are intentional. See .claude/rules/security.md § Session Config Command Trust (Quality-Gate Command Injection) for the trust model.';

/**
 * Build the degraded return state.
 *
 * @param {string} reason — a `CONFIG_READ_DEGRADED_REASONS` member from
 *   `quality-gate.mjs`, or `config-unreadable` | `config-outside-repo` |
 *   `git-unreadable`.
 * @returns {{severity: 'warn', message: string, degraded: string}}
 */
function degradedBanner(reason) {
  return {
    severity: 'warn',
    message: `⚠ Session Config command drift could not be checked (${reason})`,
    degraded: reason,
  };
}

/**
 * The repo-relative path git must look at for the config file: the file the
 * loader reads, with symlinks resolved (e.g. a tracked `CLAUDE.md -> AGENTS.md`,
 * where `HEAD:CLAUDE.md` is the link text, not the config).
 *
 * NAMED CEILING (BV-004): relative to `realpath(repoRoot)`, assumed to be the
 * git toplevel (session-start passes the project root). REVISIT TRIGGER: a
 * caller passing a sub-directory root.
 *
 * @param {string} repoRoot
 * @param {string} configPath
 * @returns {string|null} POSIX-style repo-relative path, or null when the
 *   target lies outside the repo.
 */
function resolveGitPath(repoRoot, configPath) {
  const rel = relative(realpathSync(repoRoot), realpathSync(configPath));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return rel.split(sep).join('/');
}

/**
 * Read the three `*-command` values from config text, without defaults.
 *
 * @param {string} text
 * @returns {Record<string, string|null>}
 */
function readCommands(text) {
  const kv = _parseKV(_extractConfigSection(text));
  return Object.fromEntries(COMMAND_KEYS.map((k) => [k, _coerceString(kv, k, undefined)]));
}

/**
 * The repo's canonical package manager: `package.json` `packageManager`
 * (name before `@`), else the first lockfile present.
 *
 * NAMED CEILING (BV-004): with several lockfiles the first in `LOCKFILES`
 * order wins. REVISIT TRIGGER: a repo with two lockfiles reporting the wrong
 * manager.
 *
 * @param {string} repoRoot
 * @returns {{pm: string, source: string}|null} null when not measurable.
 */
export function detectPackageManager(repoRoot) {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
    const field = typeof pkg?.packageManager === 'string' ? pkg.packageManager.trim() : '';
    const name = field.split('@')[0];
    if (name) return { pm: name, source: 'package.json packageManager' };
  } catch {
    // No or unreadable package.json: fall through to the lockfiles.
  }
  for (const [file, pm] of LOCKFILES) {
    if (existsSync(join(repoRoot, file))) return { pm, source: file };
  }
  return null;
}

/**
 * Find the first package manager in a command chain, allowing assignments,
 * `env`, `corepack` and executable paths at the head of each segment.
 * CEILING (BV-004): static words and &&, ||, ; only. Revisit when a real
 * gate calls a manager through shell expansion, pipelines or an env option
 * that consumes a separate argument.
 *
 * @param {string} command
 * @returns {string|null}
 */
export function commandPackageManager(command) {
  const tokens = command.match(/&&|\|\||[;&|]|(?:"(?:\\.|[^"\\])*"|'[^']*'|\\[\s"'&|;]|[^\s"'&|;])+/g) ?? [];
  const separators = new Set(['&&', '||', ';']);
  const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
  const basename = (token) => {
    const word = token.replace(/^(["'])([\s\S]*)\1$/, '$2');
    const name = posix.basename(word.replaceAll('\\', '/'));
    const windowsPath = word.includes('\\') || /^[A-Za-z]:\//.test(word);
    return windowsPath ? name.replace(/\.(?:cmd|exe|bat)$/i, '') : name;
  };

  for (let i = 0; i < tokens.length;) {
    let head = i;
    while (i < tokens.length && !separators.has(tokens[i])) i++;
    const end = i++;
    while (head < end && assignment.test(tokens[head])) head++;
    if (head < end && basename(tokens[head]) === 'env') {
      head++;
      while (head < end && (tokens[head].startsWith('-') || assignment.test(tokens[head]))) head++;
    }
    if (head < end && basename(tokens[head]) === 'corepack') head++;
    if (head < end) {
      const pm = basename(tokens[head]);
      if (Object.hasOwn(TOKEN_PM, pm)) return TOKEN_PM[pm];
    }
  }
  return null;
}

/**
 * Run one git call synchronously; return `{ok, exited, stdout}`, never throw.
 *
 * Synchronous on purpose (#2322 review MED-1): with async `execFile` a timer
 * that fires late — the event loop blocked by a sibling probe — killed a child
 * that had already exited 0 and resolved with EMPTY stdout as success, so a
 * clean repo read "HEAD: (not set)" and a real recent commit vanished. A sync
 * call is not exposed to the loop; each costs ~10 ms next to the loader's own
 * `spawnSync`. A timeout or kill throws, so it can only ever become
 * `git-unreadable`, never an empty `ok`.
 *
 * @param {string[]} args
 * @param {string} cwd
 * @returns {{ok: boolean, exited: boolean, stdout: string}} `exited`: git ran
 *   to completion and returned a non-zero exit code (false on timeout, kill or
 *   spawn failure).
 */
function git(args, cwd) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, exited: true, stdout };
  } catch (err) {
    return { ok: false, exited: typeof err?.status === 'number' && !err?.signal, stdout: '' };
  }
}

/**
 * Check the Session Config `*-command` keys for unreviewed changes.
 *
 * At most two synchronous git calls on the config file the loader reads
 * (symlinks resolved, path relative to the repo toplevel): `git show
 * HEAD:<path>` and one `git log --first-parent -m -G` over the last
 * {@link RECENT_CHANGE_DAYS} days. The window uses first-parent commit dates
 * and checks merge commits against their first parent. For a `--no-ff` merge,
 * the merge commit's date marks when the change reached the checked-out history.
 * NAMED CEILING (BV-004): a fast-forward pull preserves the original commit
 * date, so an older change outside the window stays invisible. Revisit on the
 * first reported fast-forward pull that brings in a changed gate command line.
 * Marked `async` for the probe runner's contract; the body does not yield.
 *
 * @param {object} [opts]
 * @param {string} [opts.repoRoot] — project root (defaults to process.cwd()).
 * @param {Date} [opts.now] — clock for the (b) window (defaults to `new Date()`).
 * @returns {Promise<null | {severity: 'warn', message: string, degraded?: string}>}
 */
export async function checkQgCommandDrift(opts = {}) {
  const repoRoot = opts.repoRoot ?? process.cwd();
  const now = opts.now instanceof Date ? opts.now : new Date();

  // Compare the file the gate's CLI actually selects, including its override.
  const configPath = resolveCliConfigPath(repoRoot, resolveConfigFile(detectPlatform(repoRoot)));
  if (!configPath) return null;
  let gitPath;
  try {
    gitPath = resolveGitPath(repoRoot, configPath);
  } catch {
    return degradedBanner('config-unreadable');
  }
  if (gitPath === null) return degradedBanner('config-outside-repo');

  // A config `parse-config.mjs` rejects makes the gate fall back to its
  // defaults; report that failed read (#1031) before measuring any change.
  let detailed;
  try {
    detailed = loadCommandsFromSessionConfigDetailed(repoRoot);
  } catch {
    return degradedBanner('parse-error');
  }
  if (!detailed || typeof detailed !== 'object') return degradedBanner('parse-error');
  if (typeof detailed.degraded === 'string' && detailed.degraded) {
    return degradedBanner(detailed.degraded);
  }

  let working;
  let ignored;
  try {
    const text = readFileSync(configPath, 'utf8');
    working = readCommands(text);
    ignored = collectIgnoredGateLines(text);
  } catch {
    return degradedBanner('config-unreadable');
  }

  const since = new Date(now.getTime() - RECENT_CHANGE_DAYS * 86_400_000).toISOString();
  const show = git(['show', `HEAD:${gitPath}`], repoRoot);
  const log = git(
      [
        'log',
        '--first-parent',
        '-m',
        '-n',
        '1',
        `--since=${since}`,
        '--format=%h%x09%cs',
        '-G',
        COMMAND_LINE,
        '--',
        gitPath,
      ],
      repoRoot,
    );

  const lines = [];
  const unchecked = [];

  // (d) Skipped by the parser, so (a)-(c) never see these values.
  for (const { line, key } of ignored) {
    lines.push(`  ${key}: line ${line} is indented and therefore ignored; start it in column zero`);
  }

  // (a) Working copy vs HEAD. `show` exiting non-zero while `log` works means
  // the file is not in HEAD — every value in it is unreviewed. A `show`
  // timeout, or both failing (no repo, unborn HEAD), is not measured.
  if (show.ok || (show.exited && log.ok)) {
    const head = show.ok ? readCommands(show.stdout) : null;
    for (const key of COMMAND_KEYS) {
      const headVal = head ? head[key] : null;
      if (working[key] === headVal) continue;
      if (!head && working[key] === null) continue;
      const fmt = (v) => (v === null ? '(not set)' : `"${v}"`);
      lines.push(`  ${key}: ${fmt(working[key])} ← uncommitted change (HEAD: ${head ? fmt(headVal) : `${gitPath} not in HEAD`})`);
    }
  } else {
    unchecked.push('uncommitted changes');
  }

  // (b) A recent commit touched a *-command line. Two git calls cannot name
  // the key, so this is one line for the file.
  if (log.ok) {
    const [sha, date] = log.stdout.trim().split('\t');
    if (sha) {
      lines.push(`  *-command line changed in commit ${sha} (${date}), within the last ${RECENT_CHANGE_DAYS} days`);
    }
  } else {
    unchecked.push(`commits of the last ${RECENT_CHANGE_DAYS} days`);
  }

  // (c) Command calls another package manager than the repo's. Only keys the
  // file sets explicitly are checked.
  const canonical = detectPackageManager(repoRoot);
  if (canonical) {
    for (const key of COMMAND_KEYS) {
      if (working[key] === null) continue;
      const pm = commandPackageManager(working[key]);
      if (pm && pm !== canonical.pm) {
        lines.push(`  ${key}: "${working[key]}" ← calls ${pm}, repo package manager is ${canonical.pm} (${canonical.source})`);
      }
    }
  }

  if (lines.length === 0) return unchecked.length > 0 ? degradedBanner('git-unreadable') : null;
  if (unchecked.length > 0) lines.push(`  not checked (git unreadable): ${unchecked.join(', ')}`);

  return {
    severity: 'warn',
    message: ['⚠ Session Config drift (*-command keys):', ...lines, TRUST_LINE].join('\n'),
  };
}
