// scripts/lib/load-worktree.mjs
//
// The load worktree (#2338): a dedicated worktree of this repo, detached at the
// current release tag, that the plugin marketplace source points at. Since
// #2346 the configured path is a symlink (the pointer) to one worktree per tag
// under `<path>.tags/`, switched in one rename once the new tree is complete.
// Every
// Claude session on the host loads hooks and skills from the marketplace
// source; pointing it at the main checkout meant a `git switch` or a broken
// intermediate state there broke or weakened guards host-wide. Only the release
// path moves the load worktree, so sessions load released code only.
//
// Shared by the CLI `scripts/load-worktree.mjs` and the release tails in
// `scripts/release.mjs`. Never throws: every failure is a returned
// `{ ok: false, action: 'refused', reason }`.

import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { isPidAliveOnHost, releaseFileLock, tryAcquireFileLock } from './file-lock.mjs';
import { renameSyncWithRetry } from './io.mjs';
import { spawnSync } from './native-command.mjs';
import { loadOwnerConfig, resolveOwnerYamlPath } from './owner-yaml.mjs';
import { envCopyRisk } from './runtime-readiness.mjs';
import { shellQuote } from './sh-quote.mjs';

/** Env var naming the load worktree; beats owner.yaml `paths.load-worktree`. */
export const LOAD_WORKTREE_ENV = 'SO_LOAD_WORKTREE';

/** Only plain release tags qualify; prereleases (`v5.18.1-probe.0`) never get loaded. */
const RELEASE_TAG_RE = /^v\d+\.\d+\.\d+$/;

/** `npm ci` in the load worktree may take a while on a cold cache. */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * git's repo-pointing variables outrank `-C <path>`; an inherited GIT_DIR
 * (e.g. from a hook) would aim every call below at the wrong repository.
 */
function gitEnv(env) {
  const out = { ...env };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY']) delete out[k];
  return out;
}

function defaultRun(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
  return { status: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? (res.error ? String(res.error.message) : '') };
}

/** Expand a leading `~` (as `paths.projects-root` does); trims; '' → null. */
function expandHome(value) {
  const v = (value || '').trim();
  if (!v) return null;
  if (v === '~') return homedir();
  if (v.startsWith('~/')) return join(homedir(), v.slice(2));
  return v;
}

/**
 * Resolve the configured load-worktree path: `--path` flag > env
 * `SO_LOAD_WORKTREE` (whitespace-only = unset) > owner.yaml
 * `paths.load-worktree`. Returns null when nothing is configured.
 *
 * @param {{ flag?: string, env?: Record<string, string|undefined>, ownerConfig?: object }} [opts]
 *   `ownerConfig` omitted → owner.yaml is loaded from the host-local config dir of `env`
 * @returns {{ path: string, source: 'flag'|'env'|'owner.yaml' } | null}
 */
export function resolveLoadWorktreePath({ flag, env = process.env, ownerConfig } = {}) {
  const fromFlag = expandHome(flag);
  if (fromFlag) return { path: fromFlag, source: 'flag' };
  const fromEnv = expandHome(env[LOAD_WORKTREE_ENV]);
  if (fromEnv) return { path: fromEnv, source: 'env' };
  let owner = ownerConfig;
  if (owner === undefined) {
    try {
      owner = loadOwnerConfig({ path: resolveOwnerYamlPath(env) }).config;
    } catch {
      owner = undefined;
    }
  }
  const raw = owner?.paths?.['load-worktree'];
  const fromOwner = typeof raw === 'string' ? expandHome(raw) : null;
  return fromOwner ? { path: fromOwner, source: 'owner.yaml' } : null;
}

/** realpath of `p`, or of its deepest existing ancestor joined with the rest. */
function realish(p) {
  let cur = resolve(p);
  const rest = [];
  for (;;) {
    if (existsSync(cur)) {
      try {
        // .native returns the filesystem's own spelling of each component, so a
        // case-variant path on macOS/Windows resolves to the canonical one.
        return join(realpathSync.native(cur), ...rest);
      } catch {
        return join(cur, ...rest);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return join(cur, ...rest);
    rest.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ''));
    cur = parent;
  }
}

/** Default macOS and Windows filesystems ignore case; compare paths folded there. */
const CASE_INSENSITIVE = process.platform === 'darwin' || process.platform === 'win32';
const fold = (p) => (CASE_INSENSITIVE ? p.toLowerCase() : p);
const samePath = (a, b) => fold(a) === fold(b);
const within = (child, parent) => {
  const c = fold(child);
  const q = fold(parent);
  return c === q || c.startsWith(q.endsWith(sep) ? q : q + sep);
};

/** Stable JSON for deep comparison (key order does not count). */
function canonical(v) {
  return JSON.stringify(sortKeys(v));
}

/** Deep copy with object keys in sorted order; arrays keep their order. */
function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  }
  return v;
}

/**
 * Whether node_modules already holds what `lockText` pins. `hiddenText` is
 * node_modules/.package-lock.json, which npm writes only after a successful
 * install (a killed `npm ci` leaves none, so the next run repairs it). The
 * root entry `packages[""]` and the top-level `version` are skipped: they carry
 * the package version, which changes on every release tag. A root dependency
 * change still shows up as a `node_modules/*` entry. Entries the lockfile marks
 * optional may be missing (npm skips other platforms' binaries).
 *
 * @param {string} lockText — package-lock.json at the target tag
 * @param {string|null} hiddenText — node_modules/.package-lock.json, or null when absent
 * @returns {boolean}
 */
export function installMatchesLockfile(lockText, hiddenText) {
  if (typeof hiddenText !== 'string') return false;
  let want;
  let have;
  try {
    want = JSON.parse(lockText)?.packages;
    have = JSON.parse(hiddenText)?.packages;
  } catch {
    return false;
  }
  if (!want || typeof want !== 'object' || !have || typeof have !== 'object') return false;
  for (const [key, entry] of Object.entries(want)) {
    if (key === '') continue;
    if (Object.hasOwn(have, key)) {
      if (canonical(entry) !== canonical(have[key])) return false;
    } else if (!(entry?.optional || entry?.devOptional)) {
      return false;
    }
  }
  return Object.keys(have).every((key) => key === '' || Object.hasOwn(want, key));
}

/** Newest plain `vX.Y.Z` tag of the repo, or null. */
export function newestReleaseTag(repoRoot, { runImpl = defaultRun, env = process.env } = {}) {
  const res = runImpl('git', ['-C', repoRoot, 'tag', '-l', 'v*', '--sort=-v:refname'], { env: gitEnv(env) });
  if (res.status !== 0) return null;
  return res.stdout.split('\n').map((t) => t.trim()).find((t) => RELEASE_TAG_RE.test(t)) ?? null;
}

/** Directory next to the pointer that holds one worktree per release tag. */
export function tagWorktreesDir(pointer) {
  return `${pointer}.tags`;
}

/**
 * Replace the pointer symlink in one step: a fresh symlink in the same
 * directory is renamed over it (rename(2) swaps the directory entry, so a
 * reader resolves either the old target or the new one, never a mix).
 * Ceiling (BV-004): on Windows a junction is used, and renaming over an
 * existing one is not atomic there (it may fail with EPERM); the load worktree
 * is a macOS-host feature today. Revisit when a Windows host loads the plugin
 * from it.
 * @returns {string|null} null on success, else the error message
 */
function swapPointer(pointer, target) {
  const tmp = `${pointer}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    symlinkSync(target, tmp, process.platform === 'win32' ? 'junction' : 'dir');
    renameSyncWithRetry(tmp, pointer);
    return null;
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // nothing of ours left to remove
    }
    return err instanceof Error ? err.message : String(err);
  }
}

/** Report abandoned swap links while leaving every directory entry in place. */
function warnAboutLeftoverPointers(pointer) {
  const parent = dirname(pointer);
  const prefix = `${basename(pointer)}.tmp-`;
  for (const entry of readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isSymbolicLink() || !entry.name.startsWith(prefix)) continue;
    const owner = /^([1-9]\d*)-[0-9a-f]{8}$/.exec(entry.name.slice(prefix.length));
    if (owner && isPidAliveOnHost(Number(owner[1]))) continue;
    const path = shellQuote(join(parent, entry.name));
    console.warn(`load-worktree: leftover temporary pointer ${path}; once confirmed abandoned, remove the link by hand: unlink ${path}`);
  }
}

/**
 * Point the load worktree at `tag` (#2346): build a separate worktree for the
 * tag, then switch a symlink to it in one rename.
 *
 * Layout: `path` is the POINTER, a symlink the plugin marketplace source names.
 * Each tag gets its own worktree at `<path>.tags/<tag>`, detached at the tag.
 * Hooks reach `js-yaml` through scripts/lib/owner-yaml.mjs, so
 * `npm ci --ignore-scripts` runs THERE, before the switch, when the tag's
 * package-lock.json pins other dependencies than that tree's
 * node_modules/.package-lock.json records ({@link installMatchesLockfile}).
 * Only a complete tree is ever pointed at: every lookup through the pointer
 * during a release resolves either the complete old tree or the complete new
 * one (whether the harness resolves a session's plugin path once or per file
 * is not measured here), and a build that fails midway leaves the pointer where it was; a rerun reuses the half-built tag
 * worktree and finishes it. Nothing is deleted: the previous tag worktree
 * stays, and the result carries a `hint` with the command that removes it.
 *
 * - no pointer yet → tag worktree added (or a leftover one reused), pointer created
 * - pointer at another tag worktree → new tag worktree, pointer switched ('moved')
 * - pointer already at the tag, install complete → unchanged
 * - refused: a directory at the pointer path (the layout before #2346), a
 *   pointer into anything but `<path>.tags/`, a leftover tag worktree that is
 *   dirty, on a branch, foreign or at another commit, a live tree whose install
 *   is incomplete (npm ci would delete node_modules under running sessions),
 *   paths inside the repo or another worktree, under `.claude/worktrees/`,
 *   relative paths, unknown tags
 * - failed: worktree add, npm ci or the switch failed; the pointer is unchanged
 *
 * @param {string} repoRoot — any checkout of the repo
 * @param {{ path: string, tag?: string, dryRun?: boolean, env?: Record<string, string|undefined>,
 *   runImpl?: (cmd: string, args: string[], opts?: object) => { status: number, stdout: string, stderr: string } }} opts
 * @returns {{ ok: boolean, path: string, tag: string|null, action: 'created'|'moved'|'unchanged'|'refused'|'failed',
 *   reason?: string, install?: string, plan?: string[], tree?: string, previous?: string|null, hint?: string }}
 */
export function advanceLoadWorktree(repoRoot, { path, tag, dryRun = false, env = process.env, runImpl = defaultRun } = {}) {
  const genv = gitEnv(env);
  const git = (args, cwd = repoRoot) => runImpl('git', ['-C', cwd, ...args], { env: genv });
  const refuse = (reason, t = tag ?? null) => ({ ok: false, path, tag: t, action: 'refused', reason });

  if (typeof path !== 'string' || !isAbsolute(path)) return refuse(`load-worktree path ${JSON.stringify(path)} is not absolute`);
  // Never realpath the pointer itself: that would follow the symlink into the
  // tag worktree it names. Resolve its parent and keep the basename.
  const pointer = join(realish(dirname(resolve(path))), basename(resolve(path)));
  const tagsDir = tagWorktreesDir(pointer);
  const scanned = (p) => fold(p).split(sep).some((seg, i, all) => seg === '.claude' && all[i + 1] === 'worktrees');
  if (scanned(pointer) || scanned(tagsDir)) {
    return refuse('path lies under .claude/worktrees/ — eight readdir scanners read that directory; pick a sibling path');
  }

  const commonRes = git(['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const topRes = git(['rev-parse', '--show-toplevel']);
  if (commonRes.status !== 0 || topRes.status !== 0) return refuse(`${repoRoot} is not a git checkout`);
  const commonDir = realish(commonRes.stdout.trim());
  const roots = [realish(topRes.stdout.trim())];
  if (commonDir.endsWith(`${sep}.git`)) roots.push(dirname(commonDir));
  if ([pointer, tagsDir].some((p) => roots.some((r) => within(p, r)))) {
    return refuse('path lies inside the repository checkout — the load worktree must be a separate directory');
  }
  const listed = git(['worktree', 'list', '--porcelain']);
  const worktrees = listed.status === 0
    ? listed.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => realish(l.slice('worktree '.length)))
    : [];
  const insideOther = (p) => worktrees.some((wt) => !samePath(wt, p) && within(p, wt));

  let pointerStat;
  try {
    pointerStat = lstatSync(pointer);
  } catch {
    pointerStat = null;
  }
  if (pointerStat && !pointerStat.isSymbolicLink()) {
    return refuse(`${pointer} is a directory, not the pointer symlink: the load worktree layout before #2346. `
      + 'Nothing was changed. Move without a gap in which sessions start without hooks: run again with --path '
      + '<new pointer path>, point the marketplace source and paths.load-worktree (or SO_LOAD_WORKTREE) at that '
      + 'pointer — otherwise the next release creates a new pointer here and the source stays behind — and only then '
      + 'remove this directory '
      + `(git worktree remove ${pointer}) once no session loads from it`);
  }
  if (insideOther(pointer)) return refuse('path lies inside another worktree of this repository — pick a separate directory');

  const wanted = tag ?? newestReleaseTag(repoRoot, { runImpl, env });
  if (!wanted) return refuse('no release tag vX.Y.Z found');
  if (!RELEASE_TAG_RE.test(wanted)) return refuse(`${wanted} is not a release tag vX.Y.Z`, wanted);
  const tagRes = git(['rev-parse', '--verify', '--quiet', `refs/tags/${wanted}^{commit}`]);
  if (tagRes.status !== 0) return refuse(`tag ${wanted} does not exist in this repository`, wanted);
  const tagCommit = tagRes.stdout.trim();
  const tree = join(tagsDir, wanted);
  if (insideOther(tree)) return refuse(`${tree} lies inside another worktree of this repository`, wanted);

  const advance = () => advanceTagWorktree({ path, pointer, tree, wanted, tagCommit, commonDir, git, runImpl, env, dryRun });
  if (dryRun) return advance();

  // Serialize from inspection of the tag tree and hidden lockfile through the
  // pointer swap. The lock is a sibling because the tree may not exist yet.
  try {
    mkdirSync(tagsDir, { recursive: true });
  } catch (err) {
    return refuse(`cannot create ${tagsDir}: ${err.message}`, wanted);
  }
  const lockPath = `${tree}.lock`;
  const holder = randomBytes(16).toString('hex');
  const lock = tryAcquireFileLock(lockPath, { holder });
  if (!lock.acquired) {
    if (lock.reason !== 'held') return refuse(`cannot acquire tag worktree lock ${lockPath}: ${lock.error ?? lock.reason}`, wanted);
    const recovery = lock.existing ? '' : ` If an abandoned acquisition guard remains, verify its owner has exited and run unlink ${shellQuote(`${lockPath}.acquire`)}.`;
    return refuse(`tag worktree lock is held at ${lockPath}; retry after the other advance finishes.${recovery}`, wanted);
  }
  try {
    return advance();
  } finally {
    const released = releaseFileLock(lockPath, { holder });
    if (!released.ok) console.warn(`load-worktree: could not release tag worktree lock ${lockPath}: ${released.error ?? released.reason}`);
  }
}

function advanceTagWorktree({ path, pointer, tree, wanted, tagCommit, commonDir, git, runImpl, env, dryRun }) {
  const refuse = (reason) => ({ ok: false, path, tag: wanted, action: 'refused', reason });
  const tagsDir = dirname(tree);
  let previous = null;
  try {
    previous = resolve(dirname(pointer), readlinkSync(pointer));
  } catch (err) {
    if (err.code !== 'ENOENT') return refuse(`cannot read the pointer ${pointer}: ${err.message}`);
  }
  if (previous !== null && !samePath(dirname(previous), tagsDir)) {
    return refuse(`pointer ${pointer} points at ${previous}, outside ${tagsDir}: not a load worktree pointer; the pointer is unchanged`);
  }

  // Decide on dependency CONTENT, never on the lockfile blob: the blob carries
  // the package version and differs on every release tag.
  const lockRes = git(['show', `refs/tags/${wanted}:package-lock.json`]);
  const newLock = lockRes.status === 0 ? lockRes.stdout : null;
  const hiddenPath = join(tree, 'node_modules', '.package-lock.json');
  let hidden;
  try {
    hidden = existsSync(hiddenPath) ? readFileSync(hiddenPath, 'utf8') : null;
  } catch {
    hidden = null;
  }
  const needsInstall = newLock !== null && !installMatchesLockfile(newLock, hidden);

  const treeExists = existsSync(tree);
  if (treeExists) {
    const wtCommon = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], tree);
    const wtTop = git(['rev-parse', '--show-toplevel'], tree);
    if (wtCommon.status !== 0 || wtTop.status !== 0 || !samePath(realish(wtCommon.stdout.trim()), commonDir)) {
      const quotedTree = shellQuote(tree);
      return refuse(`${tree} exists but is not a worktree of this repository. From the repository run git worktree list --porcelain. `
        + `If this is an abandoned partial checkout and no session uses it, move it to a backup location (mv ${quotedTree} <backup-path>). `
        + 'Preview stale registrations with git worktree prune --dry-run --verbose --expire now. '
        + 'If all listed registrations are abandoned, run git worktree prune --verbose --expire now, then retry.');
    }
    if (!samePath(realish(wtTop.stdout.trim()), tree)) return refuse(`${tree} lies inside another worktree of this repository, not at its root`);
    const branch = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], tree);
    if (branch.status === 0) {
      return refuse(`${tree} is on branch '${branch.stdout.trim()}' — a tag worktree is detached; this looks like a working worktree`);
    }
    // git status omits ignored files even when this is already the live tree.
    const risk = envCopyRisk(tree);
    if (risk) return refuse(`${risk}. The pointer is unchanged.`);
    // --untracked-files=normal: status.showUntrackedFiles=no must not hide them.
    const status = git(['status', '--porcelain', '--untracked-files=normal'], tree);
    if (status.status !== 0) return refuse(`git status failed in ${tree}: ${status.stderr.trim().slice(0, 200)}`);
    if (status.stdout.trim()) {
      const quotedTree = shellQuote(tree);
      return refuse(`tag worktree ${tree} is dirty (uncommitted or untracked files). Inspect with git -C ${quotedTree} status --short `
        + `and git -C ${quotedTree} diff HEAD. Back up local changes and untracked files. `
        + `To repair an interrupted checkout, move untracked files out by hand and restore affected tracked paths with `
        + `git -C ${quotedTree} restore --source=HEAD --staged --worktree -- <paths>, then retry.`);
    }
    const head = git(['rev-parse', 'HEAD'], tree);
    if (head.stdout.trim() !== tagCommit) return refuse(`tag worktree ${tree} is not at ${wanted} — move or remove it by hand`);
  }

  if (treeExists && previous !== null && samePath(previous, tree)) {
    if (needsInstall) {
      return refuse(`the live tag worktree ${tree} has an incomplete install, and npm ci there would delete node_modules under running sessions; `
        + 'run npm ci --ignore-scripts in it by hand while no session starts');
    }
    return { ok: true, path, tag: wanted, action: 'unchanged', install: newLock === null ? 'skipped-no-lockfile' : 'not-needed', tree };
  }

  const action = previous === null ? 'created' : 'moved';
  const plan = [];
  if (!treeExists) plan.push(`git worktree add --detach ${tree} ${wanted}`);
  if (needsInstall) plan.push(`npm ci --ignore-scripts (in ${tree})`);
  plan.push(`point ${pointer} at ${tree} (symlink, one rename)`);
  if (dryRun) return { ok: true, path, tag: wanted, action, plan, install: needsInstall ? 'planned' : 'not-needed', tree };

  const failed = (reason, install) => ({
    ok: false, path, tag: wanted, action: 'failed', tree, ...(install ? { install } : {}),
    reason: `${reason}; the pointer is unchanged, rerun the same command to finish`,
  });
  if (!treeExists) {
    const added = git(['worktree', 'add', '--detach', tree, `refs/tags/${wanted}`]);
    if (added.status !== 0) return failed(`git worktree add failed: ${added.stderr.trim().slice(0, 300)}`);
    // A fresh tag bypassed the existing-tree check above. Inspect it before npm and publication.
    if (envCopyRisk(tree)) return refuse('New tag failed the environment file check. The pointer is unchanged.');
  }
  let install = newLock === null ? 'skipped-no-lockfile' : 'not-needed';
  if (needsInstall) {
    const res = runImpl('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: tree, env, timeout: INSTALL_TIMEOUT_MS });
    if (res.status !== 0) return failed(`npm ci failed in ${tree} (exit ${res.status})`, 'failed');
    install = 'ran';
  }
  try {
    warnAboutLeftoverPointers(pointer);
  } catch (err) {
    return failed(`cannot inspect temporary pointers beside ${pointer}: ${err.message}`, install);
  }
  const swapError = swapPointer(pointer, tree);
  if (swapError) return failed(`switching ${pointer} failed: ${swapError}`, install);
  const result = { ok: true, path, tag: wanted, action, install, tree, previous };
  if (previous && existsSync(previous)) {
    result.hint = `the previous tag worktree stays; remove it when no session uses it: git worktree remove ${previous}`;
  }
  return result;
}
