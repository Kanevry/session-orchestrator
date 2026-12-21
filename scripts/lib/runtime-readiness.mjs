/**
 * runtime-readiness.mjs — #1848
 *
 * Does the plugin install this code runs from actually have its runtime
 * dependencies? Could a directory marketplace copy environment files, or
 * has a plugin cache already received them? (#2452)
 *
 * ## Why this exists
 *
 * The Codex marketplace short form (`codex plugin marketplace add …` +
 * `codex plugin add session-orchestrator@<marketplace>`) copies the plugin into
 * `~/.codex/plugins/cache/<marketplace>/<name>/<version>` WITHOUT
 * `node_modules`. Codex reports the plugin installed and enabled, the
 * dependency-free MCP server works, and yet every script importing a runtime
 * dependency fails (`ERR_MODULE_NOT_FOUND 'js-yaml'`, `'zod'`) or — worse —
 * degrades silently (`loadOwnerConfig()` → `reason: 'yaml-parser-missing'`).
 * Each plugin update creates a NEW cache directory, so a manual repair does
 * not survive the next update. This module makes the gap visible.
 *
 * ## Constraints (load-bearing)
 *
 *  - ZERO third-party imports, only `node:*` throughout the import closure
 *    (including sh-quote and claude-config-dir): it must load in a cache with no
 *    `node_modules`. A test walks the whole import closure.
 *  - NO process spawning: the SessionStart probe runner imports it, and a
 *    session-start probe that spawns runs in every on-session-start hook test.
 *    The import probes and the repair live in `scripts/runtime-readiness.mjs`.
 *  - `checkRuntimeReadinessBanner()` never throws (Phase 4 banner contract,
 *    see `scripts/lib/owner-config-banner.mjs`).
 *
 * Presence check, not a version check — like `missingRuntimeDeps()` in
 * `scripts/self-update.mjs`, but with Node's ancestor walk-up, because a
 * clone inside a workspace can resolve its deps from a parent `node_modules`.
 *
 * @module scripts/lib/runtime-readiness
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveClaudeConfigDir } from './claude-config-dir.mjs';
import { shellQuote } from './sh-quote.mjs';

const PLUGIN_NAME = 'session-orchestrator';

/** How many missing names the one-line banner spells out before "…". */
const BANNER_NAME_LIMIT = 4;

/**
 * List names only. A matching directory or symlink is itself a copy risk.
 * The configured root can be the load worktree pointer. Never follow links
 * encountered inside it.
 * @param {string} dir
 * @param {{ deep?: boolean }} [opts]
 * @returns {string[]}
 */
export function envFileNames(dir, { deep = false } = {}) {
  const files = [];
  function visit(relative) {
    let entries;
    try {
      entries = readdirSync(relative ? path.join(dir, relative) : dir, { withFileTypes: true });
    } catch (err) {
      if (!relative && err.code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const { name } = entry;
      const file = path.join(relative, name);
      // Case-folded: `.ENV.local` is the same file on macOS and Windows.
      if (name.toLowerCase().startsWith('.env') && name !== '.env.example') files.push(file);
      if (deep && entry.isDirectory() && name !== '.git' && name !== 'node_modules') visit(file);
    }
  }
  visit('');
  return files.sort();
}

// Keep untrusted names on one line in the terminal and the model's context.
const printable = (s) => s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');

/** Shared refusal reason for local install paths. Never open a matched file. */
export function envCopyRisk(dir) {
  try {
    // A configured install source has to exist, unlike an optional cache.
    if (!existsSync(dir)) return printable(`cannot check ${dir} for environment files (missing or unreadable)`);
    const files = envFileNames(dir, { deep: true });
    return files.length
      ? printable(`${dir} contains environment files that would be copied into the plugin cache (${files.join(', ')})`)
      : null;
  } catch (err) {
    return printable(`cannot check ${err.path ?? dir} for environment files (${err.code ?? 'unreadable'})`);
  }
}

/** @typedef {{ kind: 'marketplace'|'cache', dir: string, files: string[] }} EnvFinding */

/**
 * CEILING (BV-004): inspect only the plugin root at every session start.
 * Install paths scan deeply. Not seen here: a marketplace of source type `file`
 * or one named only in settings.json, a cache moved by
 * CLAUDE_CODE_PLUGIN_CACHE_DIR, a cache version that is itself a symlink, and
 * secrets under another name (`prod.env`). Whether Claude Code copies on those
 * routes is not measured. Revisit if a nested copy turns up in a cache, or a
 * host uses one of them.
 * @param {{ env?: NodeJS.ProcessEnv, home?: string }} [opts]
 * @returns {{ findings: EnvFinding[], unreadable: string[] }}
 */
export function findEnvFileCopies({ env = process.env, home } = {}) {
  const findings = [];
  const unreadable = new Set();
  const seen = new Set();
  // Keep checking independent sources after a bad registry, manifest or cache.
  function inspect(file, read) {
    try {
      return read();
    } catch (err) {
      if (err.code !== 'ENOENT') unreadable.add(file);
      return undefined;
    }
  }
  function json(file) {
    const value = inspect(file, () => JSON.parse(readFileSync(file, 'utf8')));
    if (value === undefined) return;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    unreadable.add(file);
  }
  function check(kind, dir) {
    const key = `${kind}:${dir}`;
    if (seen.has(key)) return;
    seen.add(key);
    const files = inspect(dir, () => envFileNames(dir));
    if (files?.length) findings.push({ kind, dir, files });
  }
  function subdirs(dir) {
    const entries = inspect(dir, () => readdirSync(dir, { withFileTypes: true })) ?? [];
    return entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name));
  }

  const claude = inspect('CLAUDE_CONFIG_DIR', () => resolveClaudeConfigDir(env, home).dir);
  const known = claude && json(path.join(claude, 'plugins', 'known_marketplaces.json'));
  for (const entry of Object.values(known ?? {})) {
    const source = entry?.source;
    if (source?.source !== 'directory' || typeof source.path !== 'string') continue;
    const file = path.join(source.path, '.claude-plugin', 'marketplace.json');
    const manifest = json(file);
    if (!manifest) continue;
    if (!Array.isArray(manifest.plugins)) {
      unreadable.add(file);
      continue;
    }
    for (const plugin of manifest.plugins) {
      if (plugin?.name !== PLUGIN_NAME || typeof plugin.source !== 'string' || path.isAbsolute(plugin.source)) continue;
      const dir = inspect(file, () => path.resolve(source.path, plugin.source));
      if (dir) check('marketplace', dir);
    }
  }
  const codex = inspect('CODEX_HOME', () => {
    const raw = env.CODEX_HOME ?? '';
    // Keep a valid absolute profile literal, including trailing spaces. This
    // warning also checks legacy padded settings. It never launches a plugin.
    const profile = path.isAbsolute(raw) ? raw : raw.trim();
    if (!path.isAbsolute(profile)) return path.join(home ?? os.homedir(), '.codex');
    // Joining link/.. lexically can report files in the wrong profile.
    return profile.split(path.sep).includes('..') ? realpathSync.native(profile) : profile;
  });
  for (const base of new Set([claude, codex])) {
    if (!base) continue;
    for (const market of subdirs(path.join(base, 'plugins', 'cache'))) {
      for (const version of subdirs(path.join(market, PLUGIN_NAME))) check('cache', version);
    }
  }
  return { findings, unreadable: [...unreadable] };
}

/** Typed failure of `checkRuntimeDeps()`; `code` is machine-readable. */
export class ReadinessError extends Error {
  /**
   * @param {'package-json-unreadable'|'package-json-invalid'} code
   * @param {string} message
   * @param {{ cause?: unknown }} [options]
   */
  constructor(code, message, options) {
    super(message, options);
    this.name = 'ReadinessError';
    this.code = code;
  }
}

/**
 * Absolute root of the plugin install this module belongs to.
 * @returns {string}
 */
export function ownPluginRoot() {
  return path.resolve(import.meta.dirname, '..', '..');
}

/**
 * Whether bare specifier `name` resolves from `root`: Node looks in
 * `<dir>/node_modules/<name>` for `dir` = root and every ancestor. Scoped
 * names (`@babel/parser`) are a nested path, which `path.join` handles.
 * @param {string} root
 * @param {string} name
 * @returns {boolean}
 */
function depInstalled(root, name) {
  let dir = path.resolve(root);
  for (;;) {
    if (existsSync(path.join(dir, 'node_modules', name, 'package.json'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Declared runtime dependencies of the package at `root` and which of them
 * do not resolve.
 * @param {string} root plugin root (contains package.json)
 * @returns {{ root: string, version: string|null, declared: string[], missing: string[] }}
 * @throws {ReadinessError} package.json unreadable or not a JSON object
 */
export function checkRuntimeDeps(root) {
  const abs = path.resolve(root);
  const file = path.join(abs, 'package.json');
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (cause) {
    throw new ReadinessError('package-json-unreadable', `cannot read ${file}: ${cause?.code ?? cause?.message}`, { cause });
  }
  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch (cause) {
    throw new ReadinessError('package-json-invalid', `${file} is not valid JSON`, { cause });
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new ReadinessError('package-json-invalid', `${file} is not a JSON object`);
  }
  const deps = pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
  const declared = Object.keys(deps);
  return {
    root: abs,
    version: typeof pkg.version === 'string' ? pkg.version : null,
    declared,
    missing: declared.filter((name) => !depInstalled(abs, name)),
  };
}

/**
 * A directory marketplace can copy its .git directory too. Check the physical
 * layout before consulting Codex. A path or marker alone cannot prove activation.
 * @param {string} root
 * @param {{env?: NodeJS.ProcessEnv, home?: string}} [options]
 * @returns {string|null}
 */
export function codexGitCopyPath(root, { env = process.env, home = os.homedir() } = {}) {
  // The list command receives the unmodified profile path. Never match a sibling.
  const profile = env.CODEX_HOME || path.join(home, '.codex');
  try {
    if (!path.isAbsolute(profile) || !lstatSync(path.join(root, '.git'), { throwIfNoEntry: false })?.isDirectory()) return null;
    const cache = path.join(realpathSync.native(profile), 'plugins', 'cache');
    const dir = realpathSync.native(root);
    const relative = path.relative(cache, dir);
    const parts = relative.split(path.sep);
    if (path.isAbsolute(relative) || parts.length !== 3 || parts[0] === '..' || parts[1] !== PLUGIN_NAME) return null;
    const manifestFile = path.join(dir, '.codex-plugin', 'plugin.json');
    const packageFile = path.join(dir, 'package.json');
    if (realpathSync(manifestFile) !== manifestFile || realpathSync(packageFile) !== packageFile) return null;
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const pkg = JSON.parse(readFileSync(packageFile, 'utf8'));
    // The Codex build suffix belongs to the manifest only (plugin-contract.mjs).
    const stamp = /^([^+]+)\+codex\.\d{14}$/.exec(parts[2]);
    if (!stamp || pkg.name !== PLUGIN_NAME || pkg.version !== stamp[1]) return null;
    if (manifest.name !== PLUGIN_NAME || manifest.version !== parts[2]) return null;
    return dir;
  } catch {
    return null;
  }
}

/**
 * The command that installs the runtime dependencies in `root`. `npm ci`
 * needs a lockfile (the npm-registry package ships none → `npm install`).
 * `--ignore-scripts` is mandatory (SEC-020): no lifecycle script runs.
 * `--omit=dev` only for a plugin install: in a git checkout (`.git` dir or
 * worktree file) `npm ci --omit=dev` would wipe vitest and eslint, so a
 * checkout gets the full install. A verified active Codex cache is an install.
 * @param {string} root
 * @param {boolean} [activeCodexCopy]
 * @returns {{ cwd: string, argv: string[] }}
 */
export function repairCommand(root, activeCodexCopy = false) {
  const cwd = path.resolve(root);
  const locked = existsSync(path.join(cwd, 'package-lock.json')) || existsSync(path.join(cwd, 'npm-shrinkwrap.json'));
  const checkout = !activeCodexCopy && lstatSync(path.join(cwd, '.git'), { throwIfNoEntry: false });
  return { cwd, argv: ['npm', locked ? 'ci' : 'install', ...(checkout ? [] : ['--omit=dev']), '--ignore-scripts'] };
}

/**
 * One copy-pasteable POSIX shell line for a `repairCommand()` result. The
 * path is single-quoted (`shellQuote`), because the banner shows this line to
 * a model as the thing to run: a `$(…)` in a path must stay literal.
 * @param {{ cwd: string, argv: string[] }} cmd
 * @returns {string}
 */
export function formatRepairCommand(cmd) {
  return `cd ${shellQuote(cmd.cwd)} && ${cmd.argv.join(' ')}`;
}

/**
 * @param {string} root
 * @param {{env?: NodeJS.ProcessEnv, home?: string}} context
 */
function dependencyWarning(root, context) {
  try {
    const deps = checkRuntimeDeps(root);
    if (deps.missing.length === 0) return null;
    const names = deps.missing.slice(0, BANNER_NAME_LIMIT).join(', ')
      + (deps.missing.length > BANNER_NAME_LIMIT ? ', …' : '');
    // SessionStart never launches Codex. Defer the active-install check to the doctor.
    const repair = codexGitCopyPath(deps.root, context)
      ? `node ${shellQuote(path.join(deps.root, 'scripts', 'runtime-readiness.mjs'))} --root ${shellQuote(deps.root)} --repair`
      : formatRepairCommand(repairCommand(deps.root));
    const message = `⚠ runtime-readiness: ${deps.missing.length} of ${deps.declared.length} runtime dependencies `
      + `missing in ${deps.root} (${names}) — skills and scripts importing them fail. `
      + `Repair: ${repair} `
      + '(repeat after every plugin update: each version gets a new cache dir).';
    return { message, missing: deps.missing, root: deps.root };
  } catch (err) {
    const code = err instanceof ReadinessError ? err.code : 'unexpected';
    return {
      depsUnreadable: true,
      message: `⚠ runtime-readiness: could not read ${root}/package.json (${code}) — runtime dependencies `
        + 'not checked, which is not the same as installed.',
      missing: [],
      root,
    };
  }
}

function envWarning(findings, unreadable) {
  let remaining = BANNER_NAME_LIMIT;
  const details = findings.map(({ kind, dir, files }) => {
    const names = files.slice(0, remaining);
    remaining -= names.length;
    if (files.length > names.length) names.push('…');
    return `${kind} ${dir} (${names.join(', ')})`;
  });
  const kinds = new Set(findings.map((f) => f.kind));
  const advice = [];
  if (findings.length) advice.push('Only file names were read, never contents.');
  if (kinds.has('marketplace')) {
    advice.push('Installing or updating from that marketplace directory copies these files into the plugin cache: '
      + 'switch the source to a clean load worktree or the packed copy first (docs/install.md).');
  }
  if (kinds.has('cache')) {
    advice.push('Copies in the cache may hold live credentials: ask the owner before removing them, and rotate the values.');
  }
  if (unreadable.length) {
    details.push(`could not read ${unreadable.join(', ')}`);
    advice.push('What could not be read was not checked, which is not the same as clean.');
  }
  const title = findings.length ? 'environment files in plugin directories' : 'environment file check incomplete';
  return printable(`⚠ runtime-readiness: ${title} — ${details.join(' / ')}. ${advice.join(' ')}`);
}

/**
 * Never throws. Only a complete, clean check is silent. Keep the two failure
 * signals independent so the probe can still report the measurement it has.
 * @param {{ root?: string, env?: NodeJS.ProcessEnv, home?: string }} [opts]
 */
export function checkRuntimeReadinessBanner({ root = ownPluginRoot(), env, home } = {}) {
  const deps = dependencyWarning(root, { env, home });
  const { findings, unreadable } = findEnvFileCopies({ env, home });
  const lines = [];
  if (deps) lines.push(printable(deps.message));
  if (findings.length || unreadable.length) lines.push(envWarning(findings, unreadable));
  if (!lines.length) return null;
  return {
    severity: 'warn',
    message: lines.join('\n'),
    root: deps?.root ?? root,
    missing: deps?.missing ?? [],
    envCopies: findings,
    ...(deps?.depsUnreadable || unreadable.length ? { degraded: true } : {}),
    ...(deps?.depsUnreadable ? { depsUnreadable: true } : {}),
    ...(unreadable.length ? { envUnreadable: unreadable } : {}),
  };
}
