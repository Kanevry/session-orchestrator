/**
 * plugin-root.mjs — Robust plugin root resolution with layered fallback.
 *
 * Issue #212: manual installs may not have CLAUDE_PLUGIN_ROOT set. This module
 * provides a deterministic, testable resolution strategy so hook handlers and
 * scripts never silently fall back to an empty path or wrong directory.
 *
 * TIER ORDER — SINGLE SOURCE OF TRUTH (stops at first success):
 *   1.   PLUGIN_ROOT native env var
 *   2-5. Compatibility roots: the one matching an explicit SO_PLATFORM first,
 *        then the rest in legacy Claude → Codex → Cursor → Pi order
 *   6.   Walk up from import.meta.url looking for package.json whose
 *        name === "session-orchestrator". The built Claude edition ships no
 *        package.json, so .claude-plugin/plugin.json with that name counts here
 *        too, and only here (#2581): otherwise level 7 could take a project of
 *        the same name for the plugin.
 *   7.   Walk up from process.cwd() looking for the package.json marker only
 *   8.   Scan the client plugin caches (marketplace install, no env, cwd outside
 *        any checkout — GH Kanevry/session-orchestrator#64)
 *
 * `mcp/servers.json`'s bash bootstrap follows this order for the tiers it has and
 * cites this block. What it shares with this function: tier 1, then tiers 2-5
 * with the same SO_PLATFORM reordering (trimmed, allowlisted claude / codex /
 * cursor / pi; anything else keeps the legacy order), env values trimmed, the
 * absolute `CODEX_HOME` rule (see `_pluginCacheBases`), the
 * `package.json{name === "session-orchestrator"}` test in the cache scan (the
 * shell runs the same `JSON.parse` via `node -e`), and the cache ordering
 * (highest numeric release directory first, then directory mtime).
 *
 * Where the shell differs, stated exactly:
 *   - It accepts an env root only when it contains `scripts/mcp-server.sh` and
 *     otherwise tries the next variable; this function accepts any existing
 *     directory and stops there.
 *   - Tier 6 (walk up from `import.meta.url`) is replaced by the global npm
 *     install: `<npm root -g, run from />/session-orchestrator`, with the same
 *     script and package.json checks. No module is imported for it.
 *   - Tier 7 (walk up from `process.cwd()`) has NO shell counterpart, on
 *     purpose: the MCP server is started in the user's project, and a file in
 *     that project must never be taken as the plugin and executed. The shell
 *     therefore also has no `git rev-parse --show-toplevel` candidate and no
 *     cwd-relative module resolution.
 *   - The `platformHint` argument has no shell counterpart; only SO_PLATFORM.
 * When either side's order changes, change both.
 *
 * Throws PluginRootResolutionError when all resolution levels fail.
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const COMPATIBILITY_ROOTS = [
  ['claude', 'CLAUDE_PLUGIN_ROOT'],
  ['codex', 'CODEX_PLUGIN_ROOT'],
  ['cursor', 'CURSOR_RULES_DIR'],
  ['pi', 'PI_PLUGIN_ROOT'],
];

// ---------------------------------------------------------------------------
// PluginRootResolutionError
// ---------------------------------------------------------------------------

/**
 * Thrown when all resolution levels fail. Callers may inspect
 * `error.triedPaths` to understand what was attempted.
 */
export class PluginRootResolutionError extends Error {
  /**
   * @param {string} message
   * @param {string[]} triedPaths  Directories / env vars that were checked
   */
  constructor(message, triedPaths = []) {
    super(message);
    this.name = 'PluginRootResolutionError';
    this.triedPaths = triedPaths;
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Return true when `dir` is an existing directory.
 * @param {string} dir
 * @returns {boolean}
 */
function _isDir(dir) {
  try { return statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * Return a trimmed allowlisted platform or null.
 * @param {string|undefined} value
 * @returns {"claude"|"codex"|"cursor"|"pi"|null}
 */
function _validPlatform(value) {
  const platform = (value || '').trim();
  if (!COMPATIBILITY_ROOTS.some(([name]) => name === platform)) return null;
  return /** @type {"claude"|"codex"|"cursor"|"pi"} */ (platform);
}

/**
 * Resolve one environment path, recording why it was skipped.
 * @param {string} envName
 * @param {string[]} tried
 * @returns {string|null}
 */
function _envDirectory(envName, tried) {
  const rawValue = process.env[envName];
  const value = (rawValue || '').trim();

  if (!value) {
    tried.push(rawValue === undefined
      ? `${envName} (not set)`
      : `${envName} (empty after trim)`);
    return null;
  }

  if (_isDir(value)) return value;
  tried.push(`${envName}=${value} (not a directory)`);
  return null;
}

/**
 * Order compatibility roots by explicit platform, then an optional caller hint,
 * while retaining the legacy Claude → Codex → Cursor → Pi order for the rest.
 * @param {string|undefined} platformHint
 * @returns {Array<[string, string]>}
 */
function _orderedCompatibilityRoots(platformHint) {
  const preferredPlatform = _validPlatform(process.env.SO_PLATFORM) ?? _validPlatform(platformHint);
  if (!preferredPlatform) return COMPATIBILITY_ROOTS;

  const matching = COMPATIBILITY_ROOTS.filter(([platform]) => platform === preferredPlatform);
  const remaining = COMPATIBILITY_ROOTS.filter(([platform]) => platform !== preferredPlatform);
  return [...matching, ...remaining];
}

/**
 * Return true when `dir` contains a package.json whose `name` field equals
 * `"session-orchestrator"`. Silently returns false on any read/parse error.
 *
 * @param {string} dir  Candidate directory to inspect
 * @returns {boolean}
 */
function _isPluginRoot(dir) {
  return _manifestNamesPlugin(path.join(dir, 'package.json'));
}

/**
 * `_isPluginRoot`, or the plugin manifest of the built Claude edition (#2581).
 * Only for this module's own ancestors, never for the cwd or a cache.
 *
 * @param {string} dir  Candidate directory to inspect
 * @returns {boolean}
 */
function _isOwnRoot(dir) {
  return _isPluginRoot(dir) || _manifestNamesPlugin(path.join(dir, '.claude-plugin', 'plugin.json'));
}

/**
 * @param {string} file  JSON manifest to read
 * @returns {boolean} true when its `name` is "session-orchestrator"
 */
function _manifestNamesPlugin(file) {
  try {
    if (!existsSync(file)) return false;
    return JSON.parse(readFileSync(file, 'utf8')).name === 'session-orchestrator';
  } catch {
    return false;
  }
}

/**
 * Walk up the directory tree from `startDir`, testing each directory with
 * `isRoot`. Returns the matching directory path or `null`.
 *
 * Terminates at the filesystem root ("/", "C:\\", etc.) or when the parent
 * path stops changing (guard against edge cases).
 *
 * @param {string} startDir  Absolute directory to begin walking from
 * @param {(dir: string) => boolean} [isRoot]  Marker test
 * @returns {string|null}
 */
function _walkUp(startDir, isRoot = _isPluginRoot) {
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;

  while (dir !== root) {
    if (isRoot(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break; // safety guard
    dir = parent;
  }

  // Check root itself
  if (isRoot(root)) return root;

  return null;
}

/**
 * Base directories under which a client keeps its plugin cache.
 *
 * Measured 2026-08-28 on codex-cli 0.141.0 and Claude Code: an installed
 * plugin is COPIED (not symlinked) to
 * `<base>/plugins/cache/<marketplace>/<plugin-name>/<version>/`, e.g.
 * `~/.codex/plugins/cache/local/session-orchestrator/<version>+codex.<stamp>/`
 * and `~/.claude/plugins/cache/session-orchestrator/session-orchestrator/3.13.0/`.
 *
 * Cursor is deliberately absent: no cache layout was measured for it on this
 * host (`~/.cursor/plugins/cache` did not exist), and a guessed path would
 * resolve nothing while implying coverage. Add it once a real install is seen.
 *
 * Use an absolute Codex profile literally. Trimming a trailing space can
 * select a different profile. Blank or relative settings use the default
 * so the cache is never taken from the launch directory. Keep this in
 * sync with the bash bootstrap in `mcp/servers.json`.
 *
 * @returns {string[]} Absolute base directories, most-specific client first
 */
function _pluginCacheBases() {
  const home = os.homedir();
  const profile = process.env.CODEX_HOME;
  const codexHome = profile && path.isAbsolute(profile) ? profile : path.join(home, '.codex');
  return [codexHome, path.join(home, '.claude')];
}

/**
 * Scan the client plugin caches for an installed copy of this plugin.
 *
 * This is the only level that can succeed for a marketplace install launched
 * outside any checkout. Measured 2026-08-28 by probing a registered MCP server
 * from `/tmp` (codex-cli 0.141.0): the child process received NO plugin-root
 * environment variable (`CLAUDE_PLUGIN_ROOT`, `CODEX_PLUGIN_ROOT`,
 * `PLUGIN_ROOT` and `CODEX_HOME` were all unset), its `PWD` was the launch
 * directory, and `HOME` was set — so every earlier level is blind while the
 * installed copy sits at a well-known path under `HOME`.
 * See GH Kanevry/session-orchestrator#64.
 *
 * BV-004 ceiling: only x.y.z release directory names are version-ranked; a SemVer
 * build suffix (`5.19.0+codex.20261113130433`) is ignored for the rank. Prerelease
 * and custom names share the mtime fallback. Revisit-Trigger:
 * a client requires precedence between suffixed versions. Equal ranks and equal
 * mtimes keep the first candidate in scan order.
 *
 * @param {string[]} tried  Diagnostic accumulator, appended to on failure
 * @returns {string|null} Absolute path to the newest cached plugin copy
 */
function _scanPluginCaches(tried) {
  const bases = _pluginCacheBases();
  let best = null;
  let bestVersion = '';
  let bestMtimeMs = -Infinity;

  for (let base of bases) {
    // Match the MCP launcher and doctor. A lexical join of link/.. can select a sibling profile.
    if (base.split(path.sep).includes('..')) {
      try { base = realpathSync.native(base); } catch { continue; }
    }
    const cacheDir = path.join(base, 'plugins', 'cache');
    if (!_isDir(cacheDir)) continue;

    let marketplaces;
    try { marketplaces = readdirSync(cacheDir); } catch { continue; }

    for (const marketplace of marketplaces) {
      const pluginDir = path.join(cacheDir, marketplace, 'session-orchestrator');
      if (!_isDir(pluginDir)) continue;

      let versions;
      try { versions = readdirSync(pluginDir); } catch { continue; }

      for (const version of versions) {
        const candidate = path.join(pluginDir, version);
        // The directory NAME is not proof — a foreign package may sit under a
        // `session-orchestrator/` marketplace folder. The package.json marker is.
        if (!_isPluginRoot(candidate)) continue;
        let mtimeMs;
        try { mtimeMs = statSync(candidate).mtimeMs; } catch { continue; }
        // SemVer build metadata (`+codex.<stamp>`, how Codex names its cache copy) does not
        // change precedence, so it is dropped before ranking.
        const plain = version.replace(/\+[0-9A-Za-z.-]*$/, '');
        const release = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(plain) ? plain : '';
        const order = release.localeCompare(bestVersion, 'en', { numeric: true });
        if (order > 0 || (order === 0 && mtimeMs > bestMtimeMs)) {
          best = candidate;
          bestVersion = release;
          bestMtimeMs = mtimeMs;
        }
      }
    }
  }

  if (!best) {
    const globs = bases.map((base) => path.join(base, 'plugins', 'cache', '*', 'session-orchestrator', '*'));
    tried.push(`plugin caches (${globs.join(', ')}) — no package.json{name:session-orchestrator} found`);
  }
  return best;
}

// ---------------------------------------------------------------------------
// resolvePluginRoot
// ---------------------------------------------------------------------------

/**
 * Resolve the absolute path to the session-orchestrator plugin directory.
 *
 * Tier order is defined ONCE in this file's top docblock (§ TIER ORDER),
 * which also lists where `mcp/servers.json`'s bash bootstrap differs. Do not restate
 * it here — a second copy is what let the two drift.
 *
 * @param {string} [platformHint] Optional compatibility hint for wrapper callers
 * @returns {string} Absolute path to the plugin root
 * @throws {PluginRootResolutionError} When all resolution levels fail
 */
export function resolvePluginRoot(platformHint) {
  const tried = [];

  // Level 1: native root identifies location only; platform detection is separate.
  const nativeRoot = _envDirectory('PLUGIN_ROOT', tried);
  if (nativeRoot) return nativeRoot;

  // Levels 2-5: prefer the compatibility root matching explicit SO_PLATFORM.
  for (const [, envName] of _orderedCompatibilityRoots(platformHint)) {
    const compatibilityRoot = _envDirectory(envName, tried);
    if (compatibilityRoot) return compatibilityRoot;
  }

  // Level 6: walk up from this file's location
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const byImportMeta = _walkUp(thisDir, _isOwnRoot);
  if (byImportMeta) return byImportMeta;
  tried.push(`walk from import.meta.url (${thisDir}) — no package.json or .claude-plugin/plugin.json{name:session-orchestrator} found`);

  // Level 7: walk up from cwd
  const byCwd = _walkUp(process.cwd());
  if (byCwd) return byCwd;
  tried.push(`walk from cwd (${process.cwd()}) — no package.json{name:session-orchestrator} found`);

  // Level 8: client plugin caches — the marketplace-install case, where no env
  // var is provided and the cwd is outside every checkout (#64).
  const byPluginCache = _scanPluginCaches(tried);
  if (byPluginCache) return byPluginCache;

  throw new PluginRootResolutionError(
    'Could not resolve session-orchestrator plugin root. ' +
    'Set PLUGIN_ROOT, CLAUDE_PLUGIN_ROOT, CODEX_PLUGIN_ROOT, CURSOR_RULES_DIR, or PI_PLUGIN_ROOT ' +
    'to the plugin directory, ensure a package.json with name "session-orchestrator" exists in an ' +
    'ancestor of the cwd or this script, or (re)install the plugin through your client\'s marketplace ' +
    'so a cached copy exists. Attempted: ' + tried.join('; '),
    tried,
  );
}
