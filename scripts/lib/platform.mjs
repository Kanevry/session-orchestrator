/**
 * platform.mjs — platform detection for session-orchestrator (Node.js port of platform.sh)
 * ESM-importable. Uses only Node built-ins. No external dependencies.
 *
 * Exports:
 *   - lazy memoized accessors (#1153 P5): getPlatform, getPluginRoot, getProjectDir,
 *     getStateDir, getConfigFile (+ test-only _resetPlatformCache)
 *   - plain constants (no filesystem work): SO_SHARED_DIR, SO_OS, SO_IS_WINDOWS,
 *     SO_IS_WSL, SO_PATH_SEP
 *   - pure resolvers: detectPlatform, resolvePluginRoot, resolveProjectDir,
 *     resolveSessionRoot, resolveStateDir, resolveConfigFile
 *
 * NOTHING in this module touches the filesystem at import time.
 */

import { existsSync, readFileSync, realpathSync, statSync, lstatSync, opendirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolvePluginRoot as _resolvePluginRootRobust } from './plugin-root.mjs';

/**
 * A symlink before '..' must be traversed before any lexical join/resolve.
 * Preserve ordinary aliases and paths for not-yet-created projects. Never
 * fall back to the lexical sibling if a parent segment cannot be resolved.
 * @param {string} input
 * @returns {string}
 */
export function resolveProjectParents(input) {
  const separator = path.sep === '\\' ? /[\\/]/u : '/';
  if (!input.split(separator).includes('..')) return input;
  try { return realpathSync.native(input); }
  catch (err) {
    throw new Error(
      `Cannot resolve project path with a parent segment. "${input}" contains ".." ` +
      `(${err?.code ?? 'unresolvable'}); fix the *_PROJECT_DIR variable or path that supplies it.`,
      { cause: err }
    );
  }
}

const VALID_PLATFORMS = new Set(['claude', 'codex', 'cursor', 'pi']);

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function _isFile(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}

function _isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

/**
 * @param {string|undefined} value
 * @returns {"claude"|"codex"|"cursor"|"pi"|null}
 */
function _validPlatform(value) {
  const platform = (value || '').trim();
  if (!VALID_PLATFORMS.has(platform)) return null;
  return /** @type {"claude"|"codex"|"cursor"|"pi"} */ (platform);
}

/**
 * @param {Record<string, string|undefined>} env
 * @param {string} envName
 */
function _hasEnvValue(env, envName) {
  return (env[envName] || '').trim() !== '';
}

/**
 * Absolute home directory, or null when the host cannot report one.
 * os.homedir() reads $HOME on POSIX and %USERPROFILE% on Windows.
 *
 * @returns {string|null}
 */
function _homeDir() {
  try {
    const home = os.homedir();
    return home ? path.resolve(home) : null;
  } catch {
    return null;
  }
}

/**
 * True when `dir` is the home directory itself or one of its ancestors
 * ("/", "/Users", "C:\\", …). Unrelated branches of the tree (e.g. "/opt")
 * are neither — they are walked normally.
 *
 * @param {string} dir
 * @param {string|null} home
 * @returns {boolean}
 */
function _isHomeOrAbove(dir, home) {
  if (home === null) return false;
  if (dir === home) return true;
  // The filesystem root already ends in the separator ("/", "C:\\") — appending
  // a second one ("//") would make it match nothing and silently exempt the one
  // directory that is an ancestor of every home.
  const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep;
  return home.startsWith(prefix);
}

/**
 * Walk up the directory tree from startDir looking for marker, bounded by the
 * project the walk started in.
 *
 * Two boundaries, both load-bearing (#1139) — a marker outside the project can
 * never describe the project:
 *
 *  1. **Repo root.** The first ancestor holding `.git` is the LAST directory
 *     inspected (inclusive — a marker at the repo root is still found). `.git`
 *     is a directory in a normal clone and a FILE in a worktree or submodule,
 *     so existence is checked, not the kind.
 *  2. **Home directory.** os.homedir() and its ancestors are never inspected —
 *     even when no repo root was found (cwd outside every checkout). This is
 *     what stops a stray `~/.pi` / `~/.cursor/rules` / `~/CLAUDE.md` from being
 *     adopted by every markerless directory on the host: before this boundary
 *     existed, 63 of 84 telemetry records from Claude Code sessions reported
 *     `platform=pi` because the walk reached `$HOME` and found `~/.pi` there.
 *
 * Named ceiling (BV-004): when a checkout's root IS the home directory (a
 * dotfiles repo at `$HOME`), boundary 2 wins over boundary 1 and no marker is
 * detected there — deliberate, because that false positive is silent and
 * host-wide while the false negative degrades to the documented default
 * ('claude' for detectPlatform, cwd for resolveProjectDir). Revisit if a
 * repo-at-$HOME layout ever has to carry orchestrator state.
 *
 * Terminates correctly on Windows ("C:\\") and POSIX ("/") via the
 * parent === dir fixpoint.
 *
 * @param {string} startDir   Absolute directory to begin walking from
 * @param {string} marker     Relative sub-path to look for inside each candidate dir
 * @param {'file'|'dir'|'any'} kind  What to check for existence
 * @param {boolean} [localOnly]  Stop at the supplied project root, even without .git
 * @returns {string|null}  The directory that contains marker, or null
 */
function walkUpFor(startDir, marker, kind, localOnly = false) {
  let dir = path.resolve(startDir);
  const home = _homeDir();

  const check = (candidate) => {
    if (!existsSync(candidate)) return false;
    if (kind === 'file') return _isFile(candidate);
    if (kind === 'dir')  return _isDir(candidate);
    return true; // 'any'
  };

  for (;;) {
    if (_isHomeOrAbove(dir, home)) break;          // boundary 2 — never inspected
    if (check(path.join(dir, marker))) return dir;
    if (localOnly || existsSync(path.join(dir, '.git'))) break; // supplied or detected root
    const parent = path.dirname(dir);
    if (parent === dir) break;                     // filesystem root reached
    dir = parent;
  }

  return null;
}

// ---------------------------------------------------------------------------
// detectPlatform
// ---------------------------------------------------------------------------

/**
 * Detect the host IDE/CLI platform.
 *
 * Detection order:
 * 1. Trimmed allowlisted SO_PLATFORM explicit override
 * 2. Compatibility env vars: CLAUDE_PLUGIN_ROOT → "claude", CODEX_PLUGIN_ROOT → "codex",
 *    CURSOR_RULES_DIR → "cursor", PI_PLUGIN_ROOT → "pi"
 * 3. Harness shell marker: CODEX_THREAD_ID → "codex", even when Claude Code
 *    markers are present too
 * 4. Local MCP connection identified as a Codex client, if supplied.
 * 5. Filesystem walk from CWD looking for marker dirs:
 *    .claude-plugin → "claude", .codex-plugin → "codex", .cursor/rules → "cursor",
 *    .pi → "pi"
 * 6. Default: "claude"
 *
 * Step 3 exists because step 5 describes the REPO, not the harness: an agent
 * Bash shell usually lacks the step-2 plugin-root vars, and a repo that ships
 * both .claude-plugin and .codex-plugin resolved a Codex shell as "claude"
 * (#1636). CODEX_THREAD_ID is set by Codex CLI for its exec_command shells
 * (0.160.0 binary strings; ~/.codex/sessions transcripts of 2026-10 read it as
 * their own thread id).
 *
 * Only Codex's marker decides, by design:
 * - Claude Code's shell markers (CLAUDECODE, CLAUDE_CODE_ENTRYPOINT) do NOT:
 *   a harness started by hand from a Claude Code shell (e.g. cursor-agent or pi)
 *   inherits them and has no evidenced marker of its own, so it would read
 *   "claude" where the walk answers "cursor"/"pi". Foreign dispatch is immune:
 *   it passes only its channel's allowlist (AGY_ENV_ALLOWLIST or
 *   CODEX_ENV_ALLOWLIST in wave-executor/foreign-dispatch.mjs).
 *   Claude hooks still decide at step 2 via CLAUDE_PLUGIN_ROOT.
 * - CLAUDE_CODE_SESSION_ID never decides: every nested harness inherits it (the
 *   #1636 trigger).
 * - Cursor and pi have no evidenced shell marker (CURSOR_PLUGIN_ROOT is set by
 *   our own hook bridge, not by Cursor) and stay on steps 2/4.
 *
 * Named ceiling (BV-004): the dominant nesting here is Codex launched FROM a
 * Claude Code shell (lead/headless runs), so CODEX_THREAD_ID wins over Claude
 * markers. The reverse nesting — Claude, Cursor or pi launched from a Codex
 * shell — inherits CODEX_THREAD_ID and reads "codex". For Claude that means
 * agent-shell scripts cannot close its .claude/STATE.md via
 * markStateMdCompletedOnDisk (WARN "session-id is not this process's",
 * state-md/frontmatter-mutators.mjs:249), the /close pre-check
 * (scripts/close-precheck.mjs run without --state-dir, resolving via
 * resolveStateDir in scripts/lib/session-end/close-precheck.mjs) reads
 * .codex/STATE.md, answers `no-state` and stops with "No active session
 * found" instead of running session-end, and scripts/tmux-layout.mjs watches
 * the wrong state dir. Its hooks are
 * unaffected (step 2, CLAUDE_PLUGIN_ROOT). Revisit on a measured
 * mis-detection of that kind, or when a harness exports a marker naming itself
 * as the innermost one.
 *
 * @param {string} [projectRoot] For a selected project, check markers only
 *   there. Host signals retain precedence. Otherwise walk up from cwd.
 * @param {{codexMcpClient?: boolean, env?: Record<string, string|undefined>}} [options]
 *   codexMcpClient: local stdio hint for session_config only. env: the
 *   environment to read, default process.env.
 * @returns {"claude"|"codex"|"cursor"|"pi"}
 */
export function detectPlatform(projectRoot, { codexMcpClient = false, env = process.env } = {}) {
  const explicitPlatform = _validPlatform(env.SO_PLATFORM);
  if (explicitPlatform) return explicitPlatform;

  if (_hasEnvValue(env, 'CLAUDE_PLUGIN_ROOT')) return 'claude';
  if (_hasEnvValue(env, 'CODEX_PLUGIN_ROOT')) return 'codex';
  if (_hasEnvValue(env, 'CURSOR_RULES_DIR')) return 'cursor';
  if (_hasEnvValue(env, 'PI_PLUGIN_ROOT')) return 'pi';

  // Step 3 — the one harness shell marker that may decide. See the JSDoc above
  // for why Claude's own markers deliberately do not.
  if (_hasEnvValue(env, 'CODEX_THREAD_ID')) return 'codex';
  if (codexMcpClient === true) return 'codex';

  const cwd = projectRoot ?? process.cwd();
  const marker = (name) => walkUpFor(cwd, name, 'dir', projectRoot !== undefined);
  if (marker('.claude-plugin')) return 'claude';
  if (marker('.codex-plugin')) return 'codex';
  if (marker(path.join('.cursor', 'rules'))) return 'cursor';
  if (marker('.pi')) return 'pi';

  // Signal-free fallback, deliberate rather than inherited: Claude Code is the
  // only harness that drives this code through `hooks.json` without exporting a
  // platform env var, so it is the harness that actually reaches this line.
  // The bundled Codex MCP server can receive no host variables at all. The
  // connection hint above handles this case without changing other readers.
  // No config key for this (BV-001) — SO_PLATFORM already overrides it.
  return 'claude';
}

// ---------------------------------------------------------------------------
// resolvePluginRoot
// ---------------------------------------------------------------------------

/**
 * Resolve the absolute path to the session-orchestrator plugin directory.
 *
 * Delegates to `scripts/lib/plugin-root.mjs` which implements native PLUGIN_ROOT,
 * explicit-platform compatibility precedence, remaining compatibility roots, and
 * import-meta/cwd walking. The optional platform argument retains the legacy Cursor fast path.
 *
 * Returns empty string (never throws) to preserve backward compat with callers
 * that check for a falsy return value.
 *
 * @param {"claude"|"codex"|"cursor"|"pi"} [platform]
 * @returns {string}  Absolute path, or empty string if nothing found
 */
export function resolvePluginRoot(platform) {
  const plt = platform ?? detectPlatform();

  // Preserve the legacy explicit Cursor fast path without changing Claude/Codex/Pi ordering.
  const compatibilityHint = plt === 'cursor' ? plt : undefined;

  try {
    return _resolvePluginRootRobust(compatibilityHint);
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// resolveProjectDir
// ---------------------------------------------------------------------------

/**
 * Resolve the absolute path to the current project root.
 *
 * Detection order (mirrors platform.sh):
 * 1. CLAUDE_PROJECT_DIR → CODEX_PROJECT_DIR → CURSOR_PROJECT_DIR → PI_PROJECT_DIR env vars
 *    (CLAUDE wins when multiple are set — matches .sh order)
 * 2. Walk CWD up looking for platform config file (CLAUDE.md / AGENTS.md) or .git;
 *    on claude/cursor finally for AGENTS.md (an AGENTS.md-only repo, #2387)
 * 3. Default: process.cwd()
 *
 * @param {"claude"|"codex"|"cursor"|"pi"} [platform]
 * @returns {string}  Absolute path
 */
export function resolveProjectDir(platform) {
  const plt = platform ?? detectPlatform();

  // 1. Env-var fast path
  if (process.env.CLAUDE_PROJECT_DIR)  return resolveProjectParents(process.env.CLAUDE_PROJECT_DIR);
  if (process.env.CODEX_PROJECT_DIR)   return resolveProjectParents(process.env.CODEX_PROJECT_DIR);
  if (process.env.CURSOR_PROJECT_DIR)  return resolveProjectParents(process.env.CURSOR_PROJECT_DIR);
  if (process.env.PI_PROJECT_DIR)      return resolveProjectParents(process.env.PI_PROJECT_DIR);

  // 2. Walk up from CWD
  const cwd = process.cwd();
  const configFile = (plt === 'codex' || plt === 'pi') ? 'AGENTS.md' : 'CLAUDE.md';

  const byConfig = walkUpFor(cwd, configFile, 'file');
  if (byConfig) return byConfig;

  const byGit = walkUpFor(cwd, '.git', 'any');
  if (byGit) return byGit;

  // #2387: an AGENTS.md-only project without .git is canonical on Claude Code
  // too. Walked AFTER .git so a nested AGENTS.md below a CLAUDE.md/.git root
  // never re-roots an existing project.
  if (configFile === 'CLAUDE.md') {
    const byAgents = walkUpFor(cwd, 'AGENTS.md', 'file');
    if (byAgents) return byAgents;
  }

  // 3. Default
  return cwd;
}

// ---------------------------------------------------------------------------
// resolveSessionRoot (#1492)
// ---------------------------------------------------------------------------

/**
 * Basename of a worktree the HARNESS creates for an `isolation: "worktree"`
 * subagent: `agent-` + the agent id. Measured 2026-10-02 over this host's
 * transcripts: 13481 `.claude/worktrees/agent-<hex>` hits, every agent id of the
 * form `a` + 16 hex (`agent-a00828908cdd83bd8`). A worktree a SESSION enters
 * (`EnterWorktree`, `claude --worktree <name>`) lives in the same directory under
 * a chosen name (`landing-produktschau`, `s71-politur`), so the name is the only
 * discriminator the path offers.
 */
const HARNESS_AGENT_WORKTREE_RE = /^agent-[0-9a-f]{8,}$/;

/**
 * The first non-blank launch-dir env var, in `resolveProjectDir()` order, or `''`.
 * Trimmed: a whitespace-only value is truthy and would otherwise win
 * (`development.md` § Error Handling, env-var fallback whitespace trap).
 *
 * The ONE definition of "the launch dir the harness states": the clamp in
 * {@link resolveSessionRoot} and the relocation trace in `hooks/enforce-scope.mjs`
 * must read the same chain, so a second copy of it is a second definition.
 *
 * @returns {string}
 */
export function launchDirFromEnv() {
  for (const name of ['CLAUDE_PROJECT_DIR', 'CODEX_PROJECT_DIR', 'CURSOR_PROJECT_DIR', 'PI_PROJECT_DIR']) {
    const value = (process.env[name] || '').trim();
    if (value !== '') return resolveProjectParents(value);
  }
  return '';
}

/**
 * The nearest directory at or above `cwd` holding a `.git` entry — a directory,
 * or the FILE a linked worktree carries — or `''` when none does. Git's own repo
 * discovery walks up looking for exactly this entry, so where git answers, both
 * agree (measured 2026-10-02: same answer, 0.017 ms here vs 4.57 ms for a
 * `git rev-parse --show-toplevel` spawn). Existence only — the entry is not
 * validated, which git would do.
 *
 * Not `walkUpFor(cwd, '.git', 'any')`: its home-directory boundary exists for
 * PLATFORM markers (#1139); a repo whose root is `$HOME` is still a repo root.
 *
 * @param {string} cwd
 * @returns {string}
 */
export function dotGitAncestor(cwd) {
  for (let dir = path.resolve(resolveProjectParents(cwd)); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return '';
  }
}

/**
 * `<P>` when `root` is a harness subagent worktree `<P>/.claude/worktrees/agent-<hex>`
 * whose parent `<P>` is itself a working copy; otherwise `root` unchanged.
 *
 * @param {string} root
 * @returns {string}
 */
function _liftHarnessAgentWorktree(root) {
  if (!HARNESS_AGENT_WORKTREE_RE.test(path.basename(root))) return root;
  const worktreesDir = path.dirname(root);
  if (path.basename(worktreesDir) !== 'worktrees') return root;
  const stateDir = path.dirname(worktreesDir);
  if (path.basename(stateDir) !== '.claude') return root;
  const parent = path.dirname(stateDir);
  return existsSync(path.join(parent, '.git')) ? parent : root;
}

/**
 * The NATIVE realpath, or the resolved spelling when the path does not exist.
 *
 * `realpathSync.native`, not the JS `realpathSync`: on a case-insensitive
 * volume (APFS default) the JS form resolves symlinks but keeps the CALLER's
 * letter case, so `/users/me/repo` stayed `/users/…` beside the git-found
 * `/Users/…`, `path.relative` answered `../../users/…` and the clamp was
 * skipped (#1504 point 8, measured 2026-10-03 on a home dir typed lowercase:
 * JS `/users/<me>`, native `/Users/<me>`). Every comparison in the clamp chain
 * goes through this one function — mixing the two forms re-opens the split.
 *
 * @param {string} p
 * @returns {string}
 */
function _canonical(p) {
  try { return realpathSync.native(p); } catch { return path.resolve(p); }
}

/**
 * Is `child` a STRICT descendant of `parent` (never `parent` itself)? Both sides
 * canonical, so macOS `/tmp` vs `/private/tmp` cannot split one directory in two.
 *
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
function _isStrictlyInside(child, parent) {
  const rel = path.relative(_canonical(parent), _canonical(child));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * The SESSION ROOT (#1492) — the working copy whose control files belong to the
 * session a hook fires in: `wave-scope.json`, the `filescopes/` manifests, the
 * `.orchestrator/` dispatch ledger. One resolver for every hook that reads them
 * (enforce-scope, enforce-commands, post-bash-write-verify,
 * pre-task-scope-disjoint). The event records are written via
 * `eventsFilePath(<session root>)` (`scripts/lib/events.mjs`), which maps a
 * linked worktree to its main checkout — ONE ledger per repo (owner decision on
 * #1514 point 1), so a worktree session's events stay readable after the
 * worktree is gone.
 *
 * NOT the launch dir whenever the session works elsewhere: `$CLAUDE_PROJECT_DIR`
 * stays on the dir the session was LAUNCHED in after it enters a worktree
 * (docs/en/hooks § "Worktrees are different"), while the coordinator writes
 * `wave-scope.json` into that worktree. Read from the launch dir, the manifest
 * was absent and every scope gate allowed everything for the whole session,
 * silently (#1492, measured in session main-2026-10-02-session-21); preferred
 * for the dispatch ledger it also gave every worktree session of one launch dir
 * ONE shared ledger and the wave key `w?` (measured on be6a2e3e).
 *
 * NOT the payload `cwd` itself: it follows the session's `cd` (docs/en/hooks
 * § "cwd follows Claude"), and a `cd sub` must not move the session's state into
 * `<root>/sub` — a second, empty ledger whose collisions were allowed (#1489 Pkt 6).
 *
 * NEVER ABOVE the launch dir: a session launched in a repo SUBDIRECTORY (a
 * monorepo package, a project under a git-tracked `$HOME`) keeps its manifest
 * there. The repo root above it holds none, so resolving to it switched every
 * scope gate off (review HIGH-1 on 4fdbc469, measured DENY → ALLOW).
 *
 * Precedence:
 *   1. no payload `cwd` → `resolveProjectDir()`, the pre-#1492 answer unchanged;
 *   2. the repo root of `cwd` — `toplevel` when the caller already holds
 *      `git rev-parse --show-toplevel` of it, else the nearest `.git` ancestor
 *      (`dotGitAncestor`), which answers the same without a spawn, so neither a
 *      timed-out git (review MED on 63f35e8c) nor a hot-path budget can send a
 *      worktree session back to the launch dir — lifted to `<P>` when it is a
 *      harness subagent worktree `<P>/.claude/worktrees/agent-<hex>` (below),
 *      then replaced by the launch dir from env (`launchDirFromEnv`) when it
 *      lies strictly ABOVE it;
 *   3. the launch dir from env (`CLAUDE_PROJECT_DIR` → `CODEX_PROJECT_DIR` →
 *      `CURSOR_PROJECT_DIR` → `PI_PROJECT_DIR`), only when `cwd` is in no repo;
 *   4. `cwd`.
 *
 * The clamp reads the SAME launch-dir chain as rung 3, not `$CLAUDE_PROJECT_DIR`
 * alone. The Cursor and Pi bridges delete `CLAUDE_PROJECT_DIR` and set their
 * own `*_PROJECT_DIR` to the payload `cwd` on every call (`cursor-hook-bridge.mjs`,
 * `pi-hook-bridge.mjs`); a clamp on `$CLAUDE_PROJECT_DIR` alone therefore never
 * fired there, and a Cursor/Pi workspace in a repo SUBDIRECTORY climbed to the
 * repo root, found no manifest and allowed every write (review HIGH-1 on
 * b57e572c, measured end-to-end through `cursor-hook-bridge.mjs`: DENY at
 * ff3e43b5 → ALLOW). For a Claude session nothing changes — `$CLAUDE_PROJECT_DIR`
 * is first in the chain. For a bridge session the answer is the payload `cwd`
 * whenever it sits in a repo, which is exactly what the bridges resolved before
 * #1492 (`resolveProjectDir()` → their `*_PROJECT_DIR` → the payload `cwd`).
 * The clamp does not ask whether `cwd` lies inside the launch dir: an
 * `isolation: "worktree"` agent's `cwd` never does, and it must clamp too (see
 * THE LIFT).
 *
 * THE LIFT. An `isolation: "worktree"` subagent's hook payload carries the
 * worktree the harness made for it, `<P>/.claude/worktrees/agent-<hex>`. That
 * worktree is a repo root of its own and holds no manifest, so rung 2 alone
 * would disarm scope enforcement for every such agent. The harness puts it under
 * the LAUNCH checkout, so `<P>` is what `$CLAUDE_PROJECT_DIR` resolved to before
 * #1492 — the lift keeps exactly that, and the clamp keeps it for a launch in a
 * subdirectory of `<P>`. It is keyed on the PATH SHAPE, never on which candidate
 * holds a manifest: a root picked because a control file is readable there
 * would let any directory that lacks one become the deciding root.
 *
 * Ceilings (BV-004):
 *  - An agent of a session that ENTERED a worktree lands, via this lift, on the
 *    launch root, where that session has no manifest (measured: session
 *    0d5e4fc3, 2026-09-25 — cwd `<main>/.claude/worktrees/landing-produktschau`,
 *    agent worktreePath `<main>/.claude/worktrees/agent-acd5bfd0aa590e2e8`).
 *    This function alone does not close that; `resolveScopeContext()` in
 *    `scope-gate.mjs` does (#1504, d99e6be1): for an isolated agent without a
 *    local manifest it searches the repo's registered worktrees
 *    (`registeredWorktreeRoots`) for the manifest bound to the own session id.
 *  - Rung 2 is `cd`-relocatable: a session whose `cwd` sits in ANOTHER repo (a
 *    submodule, a nested or sibling checkout) is checked against that repo's
 *    manifest — usually none, so its gates allow — where the launch dir's
 *    manifest used to apply. Same relocation `pre-task-scope-disjoint` has
 *    keyed its ledger on since #1489. Revisit if an `orchestrator.scope.*`
 *    record or a review ever shows an out-of-scope write made after such a `cd`.
 *  - A session worktree NAMED like a harness one (`agent-` + 8 or more hex) is
 *    lifted to its parent — the pre-#1492 launch-dir behaviour for that one
 *    session, not a new failure. Revisit if the harness changes its naming.
 *  - The Cursor bridge hands over a launch dir separate from the payload `cwd`
 *    (`resolveCursorLaunchDir` in cursor-hook-bridge.mjs: the workspace root
 *    that contains the event cwd), so a Cursor command run in a subdirectory
 *    is clamped to that root. When the event carries no workspace root and the
 *    hook process dir does not contain the event cwd, no launch dir is set and
 *    the payload `cwd` decides, as before #1492. With nested workspace roots,
 *    or a root that is a repo subdirectory, the deepest root decides which
 *    manifest applies; no rule picks the right manifest in both layouts.
 *  - A Pi bridge session follows its payload `cwd`, as it did before #1492: the
 *    Pi bridge hands over no launch dir distinct from that `cwd`, so a session
 *    whose `cwd` moves into a subdirectory without a manifest is unenforced
 *    there. Not a new failure — the pre-#1492 bridge answer. Revisit when the
 *    Pi bridge hands over a stable workspace root — then clamp on that.
 *
 * @param {string|undefined} cwd       the hook payload's `cwd`
 * @param {string} [toplevel]          `git rev-parse --show-toplevel` of `cwd`, `''` when unknown
 * @returns {string}  Absolute path
 */
export function resolveSessionRoot(cwd, toplevel = '') {
  if (typeof cwd !== 'string' || cwd.trim() === '') return resolveProjectDir();
  const repoRoot = (typeof toplevel === 'string' ? toplevel : '') || dotGitAncestor(cwd);
  if (!repoRoot) return launchDirFromEnv() || cwd;
  const root = _liftHarnessAgentWorktree(repoRoot);
  const launch = launchDirFromEnv();
  return launch !== '' && _isStrictlyInside(launch, root) ? launch : root;
}

/** Read small Git metadata after rejecting nonregular or symlink entries. */
function readWorktreeMetadata(file) {
  const info = lstatSync(file);
  if (!info.isFile() || info.size > 8192) throw new TypeError('Invalid worktree metadata');
  return readFileSync(file, 'utf8').trim();
}

function worktreeBinding(root) {
  const text = readWorktreeMetadata(path.join(root, '.git'));
  const match = /^gitdir: (.+)$/.exec(text);
  if (!match) throw new TypeError('Invalid worktree pointer');
  const gitDir = _canonical(path.resolve(root, match[1]));
  const commonDir = _canonical(path.resolve(gitDir, readWorktreeMetadata(path.join(gitDir, 'commondir'))));
  if (path.dirname(gitDir) !== path.join(commonDir, 'worktrees')) throw new TypeError('Invalid worktree admin directory');
  const backPointer = _canonical(readWorktreeMetadata(path.join(gitDir, 'gitdir')));
  if (backPointer !== _canonical(path.join(root, '.git'))) throw new TypeError('Worktree pointer mismatch');
  return { gitDir, commonDir };
}

/**
 * Verified Claude harness agent checkout, or null for every ordinary checkout.
 * Keeps resolveSessionRoot's lifecycle contract unchanged (#1504 items 1–2).
 * @param {string} cwd
 * @returns {{writeRoot: string, commonDir: string}|null}
 */
export function isolatedAgentCheckout(cwd) {
  const root = typeof cwd === 'string' ? dotGitAncestor(cwd) : '';
  if (!root || _liftHarnessAgentWorktree(root) === root) return null;
  try {
    const binding = worktreeBinding(root);
    const launchRoot = _liftHarnessAgentWorktree(root);
    const dotGit = path.join(launchRoot, '.git');
    const launchCommon = lstatSync(dotGit).isDirectory()
      ? _canonical(dotGit) : worktreeBinding(launchRoot).commonDir;
    if (binding.commonDir !== launchCommon) return null;
    return { writeRoot: _canonical(root), commonDir: binding.commonDir };
  } catch { return null; }
}

/**
 * Enumerate reciprocal worktree roots in one Git admin directory, without a
 * recursive scan. Ceiling: 256 entries / 8 KiB metadata; revisit if a real repo
 * exceeds this. An incomplete enumeration is an error, never a clean absence.
 * @param {string} commonDir
 * @returns {{roots: string[], error: string|null}}
 */
export function registeredWorktreeRoots(commonDir) {
  const roots = new Set();
  let dir;
  try {
    dir = opendirSync(path.join(commonDir, 'worktrees'));
    let count = 0;
    for (let entry; (entry = dir.readSync()) !== null;) {
      if (++count > 256) return { roots: [], error: 'worktree-limit' };
      if (!entry.isDirectory()) continue;
      const admin = path.join(commonDir, 'worktrees', entry.name);
      try {
        const pointer = readWorktreeMetadata(path.join(admin, 'gitdir'));
        if (!path.isAbsolute(pointer) || path.basename(pointer) !== '.git') continue;
        const root = _canonical(path.dirname(pointer));
        const binding = worktreeBinding(root);
        if (binding.commonDir === commonDir && binding.gitDir === _canonical(admin)) roots.add(root);
      } catch { /* stale or invalid registration cannot lend authority */ }
    }
    return { roots: [...roots], error: null };
  } catch { return { roots: [], error: 'worktree-discovery-unreadable' }; }
  finally { if (dir) dir.closeSync(); }
}

/**
 * Does git's boolean parser read this raw config value as false? Spellings
 * measured against `git config --bool` (#1981, 2026-11-08, git 2.56): the empty
 * value, `false`/`no`/`off`, and an integer zero with any sign, base prefix or
 * unit (`00`, `-0`, `0x0`, `0k`). Any of these may carry balanced double quotes.
 * An unterminated quote, or anything else, is not false.
 *
 * @param {string} raw  the value with its comment already removed
 * @returns {boolean}
 */
function _gitReadsFalse(raw) {
  const value = raw.replace(/^[ \t\r]+|[ \t\r]+$/g, '');
  if (value.split('"').length % 2 === 0) return false;
  return /^(?:|false|no|off|[-+]?(?:0+|0x0+)[kmg]?)$/i.test(value.replaceAll('"', ''));
}

/**
 * Does this Git config text make the repository bare? Reads the `[core]`
 * sections only; the last `bare` wins, as in git. Fails towards bare: only a
 * value {@link _gitReadsFalse} accepts (or no key at all) answers `false`.
 *
 * Ceiling (BV-004): `include.path` is not followed, and `\` continuation lines
 * are not joined. A continuation inside `[core]` answers bare for the whole
 * file, because the next line may not be a key at all, so a checkout whose
 * `[core]` holds one loses the #1977 grant although git reads it as non-bare.
 * Two forms read as non-bare where git reads bare: a continuation in ANOTHER
 * section that swallows a later `[core]` header, and two headers on one line.
 * Revisit if a bare repo with an included `core.bare` or such a checkout
 * reports #1977.
 *
 * @param {string} text
 * @returns {boolean}
 */
function _configSetsBare(text) {
  let inCore = false;
  let bare = false;
  for (const line of text.split(/\r?\n/)) {
    // `[\s\S]`, not `.`: a stray CR survives the split, and `.` would drop the whole key.
    const header = /^\s*\[([^\]]*)\]([\s\S]*)$/.exec(line);
    if (header) inCore = header[1].trim().toLowerCase() === 'core';
    if (!inCore) continue;
    const body = (header ? header[2] : line).replace(/[#;][\s\S]*$/, '');
    if (body.endsWith('\\')) return true;
    const setting = /^\s*bare\s*(?:=([\s\S]*))?$/i.exec(body);
    if (setting) bare = setting[1] === undefined || !_gitReadsFalse(setting[1]);
  }
  return bare;
}

/**
 * Is `commonDir` the Git directory of a repository with a working copy? Needs a
 * `HEAD` file, an `objects` directory and a config that leaves `bare` unset or
 * false. Measured 2026-11-08: a real repo's config is 8647 bytes, past the 8 KiB
 * of {@link readWorktreeMetadata}, hence the separate cap. Over the cap answers
 * `false`; revisit if a real config reaches it. Never throws.
 *
 * @param {string} commonDir
 * @returns {boolean}
 */
function _isNonBareRepository(commonDir) {
  try {
    if (!lstatSync(path.join(commonDir, 'HEAD')).isFile()) return false;
    if (!lstatSync(path.join(commonDir, 'objects')).isDirectory()) return false;
    const config = path.join(commonDir, 'config');
    const info = lstatSync(config);
    if (!info.isFile() || info.size > 1024 * 1024) return false;
    return !_configSetsBare(readFileSync(config, 'utf8'));
  } catch { return false; }
}

/**
 * The main checkout of the linked worktree holding `dir`, for a caller that
 * GRANTS something based on the answer (#1977), or `''`.
 *
 * Unlike {@link _mainCheckoutOfLinkedWorktree}, which trusts the `.git` file's
 * forward pointer and is fine for routing a ledger, this goes through
 * `worktreeBinding`: the admin dir must sit in `<common>/worktrees/` and its
 * `gitdir` file must name this very worktree. A `.git` file aimed at another
 * repo's admin dir therefore fails on the back-pointer. A main checkout INSIDE
 * the worktree is refused too: a fabricated `<wt>/x/.git/worktrees/y` satisfies
 * both checks, and `<wt>/x` can encode to the harness name of a sibling repo.
 * The common dir must also be a repository with a working copy
 * ({@link _isNonBareRepository}), so the two pointer files alone answer nothing
 * and a bare repo named `.git` is not taken for a checkout. Spawn-free; never
 * throws.
 *
 * Ceilings (BV-004): whoever can create a complete repository with reciprocal
 * pointers OUTSIDE the worktree still gets that repository's answer, because
 * nothing on disk tells a fabricated repository from a real one. If that path
 * encodes like a foreign repo (`encodeProjectDir` maps `/` and `.` to `-`), the
 * grant lands on the foreign repo's folder: the encoder's own name collision.
 * The answer names a repository only as far as that location is not writable by
 * the caller. A worktree with relative back-pointers (`worktree.useRelativePaths`)
 * answers `''`, so its callers grant nothing extra. Revisit if a session in such
 * a worktree reports #1977, or if a caller grants more than a memory folder.
 *
 * @param {string} dir
 * @returns {string}  Absolute canonical path, or `''`
 */
export function verifiedMainCheckout(dir) {
  const root = typeof dir === 'string' && dir !== '' ? dotGitAncestor(dir) : '';
  if (!root) return '';
  try {
    const { commonDir } = worktreeBinding(root);
    if (path.basename(commonDir) !== '.git' || !_isNonBareRepository(commonDir)) return '';
    const main = path.dirname(commonDir);
    return _isStrictlyInside(main, root) ? '' : main;
  } catch { return ''; }
}

/**
 * Canonical git common dir of the working copy holding `dir` (any depth), or
 * `''`: the identity of a repository across its main checkout and its linked
 * worktrees (#1981). A linked worktree must pass `worktreeBinding`, so a forged
 * `.git` file names no repository. Spawn-free; never throws.
 *
 * Ceiling (BV-004): a submodule and a worktree with relative back-pointers
 * answer `''`, so a caller comparing identities treats them as unrelated.
 * Revisit if either needs to share a session lock with its parent checkout.
 *
 * @param {string} dir
 * @returns {string}
 */
export function repositoryCommonDir(dir) {
  const root = typeof dir === 'string' && dir !== '' ? dotGitAncestor(dir) : '';
  if (!root) return '';
  try {
    const dotGit = path.join(root, '.git');
    return lstatSync(dotGit).isDirectory() ? _canonical(dotGit) : worktreeBinding(root).commonDir;
  } catch { return ''; }
}

/**
 * The spot in ANOTHER working copy of the launch root's repository that matches
 * the launch root — `<cwd's linked worktree>/<launchRoot relative to its own
 * checkout>` — or `''` (#1605). The one candidate a lifecycle hook may move a
 * session's own state (`session.lock`, `current-session.json`) to after
 * `EnterWorktree`, where `$CLAUDE_PROJECT_DIR` still names the launch checkout.
 *
 * Non-empty ONLY when ALL hold:
 *  - `cwd` is absolute and sits in a LINKED worktree whose `.git` pointer is
 *    confirmed by git's back-pointer (`worktreeBinding`), so a copied or forged
 *    `.git` file (`gitdir: <main>/.git/worktrees/<name>`) lends no authority;
 *  - that worktree is not a harness subagent worktree (`agent-<hex>`, the shape
 *    `resolveSessionRoot` lifts) and not the launch root's own checkout;
 *  - its common dir is the launch checkout's (its own `.git` directory for a
 *    main checkout, the verified binding for a linked one) — same repository;
 *  - the mapped spot exists as a directory.
 * A main checkout is never an answer: its `.git` is a directory, which
 * `worktreeBinding` rejects. Spawn-free; never throws.
 *
 * Ceiling (BV-004): a launch in a subdirectory the worktree lacks (untracked in
 * the launch checkout) answers `''`, so that session keeps the launch root.
 * Revisit when a session launched in such a subdirectory reports #1605.
 *
 * @param {string|undefined} cwd       the hook payload's `cwd`
 * @param {string} launchRoot          the launch root (`resolveProjectDir()`)
 * @returns {string}  Absolute path, or `''`
 */
export function linkedWorktreeSpot(cwd, launchRoot) {
  if (typeof cwd !== 'string' || cwd.trim() === '' || !path.isAbsolute(cwd)) return '';
  if (typeof launchRoot !== 'string' || launchRoot === '') return '';
  const cwdCopy = dotGitAncestor(cwd);
  const launchCopy = dotGitAncestor(launchRoot);
  if (!cwdCopy || !launchCopy || _liftHarnessAgentWorktree(cwdCopy) !== cwdCopy) return '';
  try {
    const target = worktreeBinding(cwdCopy);
    if (_canonical(cwdCopy) === _canonical(launchCopy)) return '';
    const launchDotGit = path.join(launchCopy, '.git');
    const launchCommon = lstatSync(launchDotGit).isDirectory()
      ? _canonical(launchDotGit) : worktreeBinding(launchCopy).commonDir;
    if (target.commonDir !== launchCommon) return '';
    const spot = path.join(cwdCopy, path.relative(launchCopy, launchRoot));
    return statSync(spot).isDirectory() ? spot : '';
  } catch { return ''; }
}

// ---------------------------------------------------------------------------
// resolveEventsLedgerRoot (#1514 point 1)
// ---------------------------------------------------------------------------

/** Repo root holding a `.git` entry → its main checkout ('' = none). Per process. */
const _mainCheckoutMemo = new Map();

/**
 * The MAIN checkout of the linked git worktree rooted at `root` (whose `.git`
 * is a FILE), or `''` when `root` is no linked worktree of a non-bare repo or
 * its git metadata cannot be read.
 *
 * SPAWN-FREE, so it is safe on the hook hot path (every default `emitEvent()`):
 * git's own on-disk layout answers it. A linked worktree's `.git` file reads
 * `gitdir: <X>` (X = `<common>/worktrees/<name>`), and `<X>/commondir` names the
 * common dir relative to X. Only a common dir named `.git` counts — its parent
 * is the main checkout. A submodule (`gitdir:` into `.git/modules/<name>`, no
 * `commondir` file) and a bare repo's worktree (common dir `repo.git`) fall
 * through to `''`. Never throws.
 *
 * @param {string} root  a directory holding a `.git` entry
 * @returns {string}
 */
function _mainCheckoutOfLinkedWorktree(root) {
  if (_mainCheckoutMemo.has(root)) return _mainCheckoutMemo.get(root);
  let main = '';
  try {
    const dotGit = path.join(root, '.git');
    if (statSync(dotGit).isFile()) {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
      if (match) {
        const gitDir = path.resolve(root, match[1]);
        const commonDir = path.resolve(gitDir, readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
        if (path.basename(commonDir) === '.git' && commonDir !== gitDir) main = path.dirname(commonDir);
      }
    }
  } catch {
    main = ''; // unreadable metadata, no `commondir` (a submodule) — the caller falls back
  }
  _mainCheckoutMemo.set(root, main);
  return main;
}

/**
 * `dir` mapped from a linked worktree to the SAME relative spot in its main
 * checkout (a launch in a worktree's subdirectory keeps its subdirectory), or
 * `''` when `dir` sits in no linked worktree.
 *
 * @param {string} dir  absolute
 * @returns {string}
 */
function _inMainCheckout(dir) {
  const ancestor = dotGitAncestor(dir);
  if (!ancestor) return '';
  const main = _mainCheckoutOfLinkedWorktree(ancestor);
  return main ? path.join(main, path.relative(ancestor, dir)) : '';
}

/**
 * Root of the runtime state (`<root>/.orchestrator/runtime/…`) for the checkout
 * holding `dir`: its git toplevel, mapped to the main checkout for a linked
 * worktree — never a subdirectory (#1730 Pkt 5). Unlike
 * {@link resolveEventsLedgerRoot}, which keeps a launch subdirectory on
 * purpose, a writer running in `wt/sub` and a reader holding the repo root
 * must name the SAME file. A non-git `dir` is returned resolved, unchanged.
 * Spawn-free, never throws.
 *
 * @param {string} dir
 * @returns {string}  Absolute path
 */
export function resolveRuntimeStateRoot(dir) {
  const abs = path.resolve(dir);
  const top = dotGitAncestor(abs);
  if (!top) return abs;
  return _inMainCheckout(top) || top;
}

/**
 * The root of the ONE events ledger (`<root>/.orchestrator/metrics/events.jsonl`)
 * — owner decision on #1514 point 1: "Event-Ledger immer im Haupt-Checkout".
 *
 * Precedence:
 *   1. the launch dir from env ({@link launchDirFromEnv}, `path.resolve`d) —
 *      mapped to the main checkout when it IS a linked worktree. A session
 *      LAUNCHED in a worktree (headless, offload, Codex) hands its hooks
 *      `$CLAUDE_PROJECT_DIR` = the worktree; without the mapping its hooks wrote
 *      the worktree's ledger while its scripts (rung 2) wrote the main one;
 *   2. when `cwd` sits in a LINKED git worktree, that repo's main checkout.
 *      Measured 2026-10-03: a Bash-tool command does NOT get
 *      `$CLAUDE_PROJECT_DIR`, and after `EnterWorktree` its cwd is the
 *      worktree — without this rung a coordinator-run script (`scope-echo
 *      --verify`, `materialize-wave-scope`) wrote and read the worktree's
 *      ledger while the hooks wrote the launch dir's;
 *   3. {@link getProjectDir} — the pre-#1514 answer, unchanged for a plain
 *      repo, a bare repo's worktree, a submodule and a non-git directory.
 *
 * Spawn-free (see {@link _mainCheckoutOfLinkedWorktree}). Deliberately NOT
 * folded into `resolveProjectDir()`: every other consumer of the project dir
 * (config, STATE.md, manifests) keeps its answer.
 *
 * `repoRoot` given: the same mapping applied to that root — for a caller that
 * holds a repo root and wants THE ledger of that repo.
 *
 * Fallback to the unmapped root (decided on #1592, behaviour unchanged): it is
 * the right answer for a plain checkout (it IS the main one), a non-git
 * directory, a submodule and a bare repo's worktree (no main checkout exists).
 * The one lossy case is a linked worktree whose git metadata is unreadable or
 * stale (main checkout moved/deleted before `git worktree repair`): its ledger
 * then stays local. Not fail-closed on purpose: this runs on every hook event,
 * and every writer and reader resolves through this same function, so both
 * sides still agree on one file — no split. Ceiling: such a worktree's records
 * stay out of the main ledger until merged by hand. Revisit when a
 * `.orchestrator/metrics/sessions.jsonl` inside a linked worktree is found
 * growing after #1584.
 *
 * @param {string} [repoRoot]  an explicit root to map (skips the env/cwd rungs)
 * @param {string} [cwd=process.cwd()]
 * @returns {string}  Absolute path
 */
export function resolveEventsLedgerRoot(repoRoot, cwd = process.cwd()) {
  if (typeof repoRoot === 'string' && repoRoot.trim() !== '') {
    const root = path.resolve(repoRoot);
    return _inMainCheckout(root) || root;
  }
  const launchRaw = launchDirFromEnv();
  if (launchRaw !== '') {
    const launch = path.resolve(launchRaw);
    return _inMainCheckout(launch) || launch;
  }
  const ancestor = dotGitAncestor(path.resolve(cwd));
  const main = ancestor ? _mainCheckoutOfLinkedWorktree(ancestor) : '';
  return main || getProjectDir();
}

/**
 * Why the linked worktree rooted at `root` has NO main checkout to map to, or
 * `''` when it is no linked worktree or maps fine (#1666). A linked worktree
 * is recognised by its `.git` FILE pointing at a gitdir that carries a
 * `commondir` file — a submodule's gitdir has none, so a submodule stays `''`
 * (it is its own repo, its root IS the right ledger root). Spawn-free, never
 * throws.
 *
 * @param {string} root  a directory holding a `.git` entry
 * @returns {string}
 */
function _unmappedLinkedWorktreeReason(root) {
  if (_mainCheckoutOfLinkedWorktree(root)) return '';
  try {
    const dotGit = path.join(root, '.git');
    if (!statSync(dotGit).isFile()) return '';
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'));
    if (!match) return '';
    const gitDir = path.resolve(root, match[1]);
    if (!existsSync(gitDir)) return `linked worktree git metadata unreadable (${gitDir} missing)`;
    if (!existsSync(path.join(gitDir, 'commondir'))) return ''; // a submodule
    return 'linked worktree whose common git dir is not named .git (separate-git-dir or bare repo): no main checkout';
  } catch {
    return '';
  }
}

/**
 * {@link resolveEventsLedgerRoot} plus whether it reached a MAIN checkout (#1666).
 *
 * `resolved: false` only when the directory the resolver mapped sits in a
 * LINKED git worktree that has no main checkout to map to (`git init
 * --separate-git-dir`, a bare repo's worktree, stale worktree metadata) — the
 * resolver then falls back to the worktree itself. A plain checkout, a
 * submodule and a non-git directory report `resolved: true`: their root is the
 * right ledger root. Readers keep using {@link resolveEventsLedgerRoot}; a
 * WRITER of a tracked-by-accident ledger (the session-close backfill, #1660)
 * consults this and refuses to write into the worktree.
 *
 * @param {string} [repoRoot]  same as {@link resolveEventsLedgerRoot}
 * @param {string} [cwd=process.cwd()]
 * @returns {{ root: string, resolved: boolean, reason: string }}
 */
export function explainEventsLedgerRoot(repoRoot, cwd = process.cwd()) {
  const root = resolveEventsLedgerRoot(repoRoot, cwd);
  let mapped;
  if (typeof repoRoot === 'string' && repoRoot.trim() !== '') mapped = path.resolve(repoRoot);
  else if (launchDirFromEnv() !== '') mapped = path.resolve(launchDirFromEnv());
  else mapped = path.resolve(cwd);
  const ancestor = dotGitAncestor(mapped);
  const reason = ancestor ? _unmappedLinkedWorktreeReason(ancestor) : '';
  return { root, resolved: reason === '', reason };
}

// ---------------------------------------------------------------------------
// resolveStateDir
// ---------------------------------------------------------------------------

/**
 * Return the platform-native transient state directory name.
 *
 * | Platform | Result   |
 * |----------|----------|
 * | claude   | .claude  |
 * | codex    | .codex   |
 * | cursor   | .cursor  |
 * | pi       | .pi      |
 *
 * @param {"claude"|"codex"|"cursor"|"pi"} [platform]
 * @returns {".claude"|".codex"|".cursor"|".pi"}
 */
export function resolveStateDir(platform) {
  const plt = platform ?? detectPlatform();
  switch (plt) {
    case 'codex':  return '.codex';
    case 'cursor': return '.cursor';
    case 'pi':     return '.pi';
    default:       return '.claude';
  }
}

// ---------------------------------------------------------------------------
// resolveConfigFile
// ---------------------------------------------------------------------------

/**
 * Return the platform config file name.
 *
 * | Platform | Result    |
 * |----------|-----------|
 * | codex    | AGENTS.md |
 * | pi       | AGENTS.md |
 * | others   | CLAUDE.md |
 *
 * @param {"claude"|"codex"|"cursor"|"pi"} [platform]
 * @returns {"CLAUDE.md"|"AGENTS.md"}
 */
export function resolveConfigFile(platform) {
  const plt = platform ?? detectPlatform();
  return (plt === 'codex' || plt === 'pi') ? 'AGENTS.md' : 'CLAUDE.md';
}

/**
 * The `prefer` value for `resolveInstructionFile()` (common.mjs) on the active
 * host: which instruction file wins when a repo has both.
 *
 * @param {string} [projectRoot]
 * @param {{ env?: NodeJS.ProcessEnv }} [opts]
 * @returns {'claude' | 'agents'}
 */
export function instructionPreference(projectRoot, opts) {
  return resolveConfigFile(detectPlatform(projectRoot, opts)) === 'AGENTS.md' ? 'agents' : 'claude';
}

// ---------------------------------------------------------------------------
// Lazy, memoized accessors (#1153 P5)
// ---------------------------------------------------------------------------
//
// These five values used to be `export const … = detect…()` evaluated at MODULE
// LOAD, so every one of the ~31 static importers — including the hottest
// deny-capable hooks, which run on every single tool call — paid a filesystem
// walk-up (statSync/existsSync per ancestor directory, twice over for
// resolvePluginRoot) merely for importing this module, whether or not it ever
// read the value.
//
// They are now computed on FIRST USE and memoized. Call the getter at the point
// of use, never at a module's top level — a top-level `const X = getProjectDir()`
// re-creates the exact cost this change removes.

/**
 * Memo slots. `undefined` is the miss sentinel — `''` is a legitimate
 * resolvePluginRoot() result and must not re-trigger resolution.
 * @type {{platform: ("claude"|"codex"|"cursor"|"pi")|undefined, pluginRoot: string|undefined, projectDir: string|undefined, stateDir: string|undefined, configFile: string|undefined}}
 */
const _cache = {
  platform: undefined,
  pluginRoot: undefined,
  projectDir: undefined,
  stateDir: undefined,
  configFile: undefined,
};

/**
 * How the operator types one of this plugin's commands on the current host.
 * Claude Code has its own `/session`, `/plan` and `/debug` (measured with
 * 2.1.358, 2026-12-29), so a printed hint needs the plugin prefix there.
 * Ceiling: a script the agent starts without CLAUDE_PLUGIN_ROOT in a project
 * that also has `.cursor/rules` gets the Cursor form (see detectPlatform).
 * @param {string} command  e.g. `session housekeeping`
 * @param {"claude"|"codex"|"cursor"|"pi"} [platform]
 * @returns {string}
 */
export function typedCommand(command, platform = getPlatform()) {
  if (platform === 'claude') return `/session-orchestrator:${command}`;
  if (platform === 'codex') return `$session-orchestrator:${command}`;
  return `/${command}`;
}

/**
 * Host platform, detected once per process.
 * @returns {"claude"|"codex"|"cursor"|"pi"}
 */
export function getPlatform() {
  if (_cache.platform === undefined) {
    _cache.platform = detectPlatform();
  }
  return _cache.platform;
}

/**
 * Absolute path to the session-orchestrator plugin directory, resolved once.
 * @returns {string}  Absolute path, or empty string if unresolvable.
 */
export function getPluginRoot() {
  if (_cache.pluginRoot === undefined) {
    _cache.pluginRoot = resolvePluginRoot(getPlatform());
  }
  return _cache.pluginRoot;
}

/**
 * Absolute path to the current project root, resolved once.
 * @returns {string}
 */
export function getProjectDir() {
  if (_cache.projectDir === undefined) {
    _cache.projectDir = resolveProjectDir(getPlatform());
  }
  return _cache.projectDir;
}

/**
 * Platform-native state directory name (".claude" | ".codex" | ".cursor" | ".pi").
 * @returns {string}
 */
export function getStateDir() {
  if (_cache.stateDir === undefined) {
    _cache.stateDir = resolveStateDir(getPlatform());
  }
  return _cache.stateDir;
}

/**
 * Platform config file name ("CLAUDE.md" | "AGENTS.md").
 * @returns {string}
 */
export function getConfigFile() {
  if (_cache.configFile === undefined) {
    _cache.configFile = resolveConfigFile(getPlatform());
  }
  return _cache.configFile;
}

/**
 * Test-only: drop every memoized value so the next getter re-detects.
 * Production code must never call this — the values are process-stable.
 * @returns {void}
 */
export function _resetPlatformCache() {
  _cache.platform = undefined;
  _cache.pluginRoot = undefined;
  _cache.projectDir = undefined;
  _cache.stateDir = undefined;
  _cache.configFile = undefined;
  _mainCheckoutMemo.clear();
}

// The deprecated `export let SO_PLATFORM / SO_PLUGIN_ROOT / SO_PROJECT_DIR /
// SO_STATE_DIR / SO_CONFIG_FILE` live bindings (#1153 P5) are GONE. They were
// `undefined` until the matching getter had run in the process, which made
// every bare read a silent wrong answer. Every consumer now calls the getter
// (getPlatform(), getProjectDir(), …). A re-introduction is caught by the
// named-export assertion in tests/lib/platform.test.mjs — do not add them back.

// ---------------------------------------------------------------------------
// Plain constants — no filesystem work, safe to evaluate at load
// ---------------------------------------------------------------------------

/** Shared orchestrator directory name — always ".orchestrator" */
export const SO_SHARED_DIR = '.orchestrator';

// --- v3 OS / Windows exports ---

/** Current OS identifier: process.platform ("darwin" | "linux" | "win32" | ...) */
export const SO_OS = process.platform;

/** True when running on Windows (native) */
export const SO_IS_WINDOWS = process.platform === 'win32';

/** True when running inside WSL (Windows Subsystem for Linux) */
export const SO_IS_WSL = process.env.WSL_DISTRO_NAME !== undefined;

/** Native path segment separator ("/" on POSIX, "\\" on Windows) */
export const SO_PATH_SEP = path.sep;
