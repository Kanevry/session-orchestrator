/**
 * github-export.mjs — curated public GitHub mirror as ONE snapshot commit (#1631, #1594).
 *
 * GitLab keeps the full private repository. The public GitHub mirror (`mirror: curated`)
 * receives, per export, a single SQUASH commit whose tree is the source tree reduced by
 * `.orchestrator/policy/public-export.json` — only paths under its `include` allow-list
 * (when present), minus every `exclude` path — and whose parent is ALWAYS the
 * public GitHub main — verified against the remote itself (`git ls-remote`), never
 * trusted from the local tracking ref alone. Nothing but that one new commit sits
 * between the public main and the export, so nothing private can ride along: no older
 * snapshot built under an older policy, no forged or stale export ref, no private
 * commit from the source history.
 *
 * Plumbing only, on a temp index — the real index, working tree and HEAD are untouched:
 *   GIT_INDEX_FILE=<tmp> read-tree <source>^{tree}
 *   → update-index --force-remove (paths matched by the SAME matcher the leakage
 *     checker uses, so the two can never disagree on what "not exported" means)
 *   → hash-object and update-index --cacheinfo for the public CHANGELOG.md
 *   → write-tree → commit-tree -p <verified github main> (trailer `Source-Commit: <sha>`)
 *   → update-ref refs/heads/github-export <new> <old-or-zero>   (compare-and-swap)
 *
 * `refs/heads/github-export` is only the output slot: overwritten each run, never read
 * as a parent. Every git call runs with GIT_NO_REPLACE_OBJECTS=1, and the export refuses
 * outright when `refs/replace/*` or `info/grafts` exist — either would let the checks read
 * a different object graph than the one `git push` sends.
 *
 * The git runner is injectable so tests and callers can wrap it; the snapshot check is
 * injectable so plumbing tests do not depend on a host owner-pattern policy. The default
 * snapshot check runs the strict leakage scan and refuses when a public file still cites
 * a path the export removed, so the curated tree cannot turn GitHub's validate-plugin red.
 */

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PUBLIC_EXPORT_POLICY_FILE,
  isPublicExportExcluded,
  validatePublicExportPolicy,
} from './validate/check-owner-leakage.mjs';
import { scanSkillScriptPaths } from './validate/check-skill-script-paths.mjs';
import { checkSkillLinks } from './validate/check-skill-links.mjs';
import { spawnSync } from './native-command.mjs';
import { publicChangelog, unreleasedHeadings } from './public-changelog.mjs';

export const EXPORT_REF = 'refs/heads/github-export';
export const MIRROR_REMOTE = 'github';
export const MIRROR_REF = 'refs/remotes/github/main';
export const SOURCE_COMMIT_TRAILER = 'Source-Commit';

const LEAKAGE_SCRIPT = fileURLToPath(new URL('./validate/check-owner-leakage.mjs', import.meta.url));
const CHANGELOG = 'CHANGELOG.md';
const PARSE_CONFIG_SCRIPT = fileURLToPath(new URL('../parse-config.mjs', import.meta.url));
const MIRROR_VALUES = ['none', 'github', 'curated'];

/**
 * @typedef {{ status: number|null, stdout: string, stderr: string }} GitResult
 * @typedef {(args: string[], opts?: { env?: Record<string,string|undefined>, input?: string }) => GitResult} GitRunner
 */

/**
 * Default git runner: never throws, returns status + output.
 * @param {string} cwd
 * @returns {GitRunner}
 */
export function createGitRunner(cwd) {
  return (args, { env, input } = {}) => {
    const res = spawnSync('git', args, {
      cwd,
      // Replace refs would let every check below read a different graph than push sends.
      env: { ...process.env, ...(env ?? {}), GIT_NO_REPLACE_OBJECTS: '1' },
      input,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
    return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? (res.error ? String(res.error.message) : '') };
  };
}

/**
 * Last `Source-Commit:` trailer value of a raw commit object (`git cat-file commit`).
 * @param {string} commitBody
 * @returns {string|null} full hex sha or null
 */
export function parseSourceCommitTrailer(commitBody) {
  const re = new RegExp(`^${SOURCE_COMMIT_TRAILER}: ([0-9a-f]{40,64})\\s*$`, 'gm');
  let last = null;
  for (const m of commitBody.matchAll(re)) last = m[1];
  return last;
}

/** @param {GitRunner} git @param {string} rev */
function resolveCommit(git, rev) {
  const res = git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
  return res.status === 0 ? res.stdout.trim() : null;
}

/** @param {GitRunner} git */
function isAncestor(git, ancestor, descendant) {
  return git(['merge-base', '--is-ancestor', ancestor, descendant]).status === 0;
}

/** @param {GitRunner} git @param {string} treeish */
function listTree(git, treeish) {
  const res = git(['ls-tree', '-r', '-z', '--name-only', treeish]);
  if (res.status !== 0) throw new Error(`git ls-tree failed for ${treeish}`);
  return res.stdout.split('\0').filter(Boolean);
}

/**
 * Public files that still cite a path the export removed, judged by the SAME two
 * validate-plugin modules the GitHub CI runs (`check-skill-script-paths` for inline-code
 * citations, `check-skill-links` for relative links), executed on the snapshot tree.
 *
 * A citation counts only when the export itself created the dangling reference: its
 * target is not exported (excluded, or outside the `include` allow-list) AND it EXISTS
 * in the source commit — as a tracked file, or as a directory containing tracked files.
 * A cited path that exists nowhere in the source (e.g. git-ignored runtime files such as
 * `.orchestrator/STATE.md`) was not removed by the export, so it is not counted; a source
 * tree that passes validate-plugin therefore cannot produce a snapshot that fails it.
 * Without `sourceFiles` every non-exported target counts (the stricter pre-#1594 rule).
 * A tool error in the path scan counts as a finding (fail closed).
 * @param {string} root snapshot work tree
 * @param {string[]} excludes
 * @param {string[]|null} includes allow-list; null = deny-only. Required: undefined throws.
 * @param {string[]|null} [sourceFiles=null] `git ls-tree -r --name-only <source>` list
 * @returns {string[]} `file:line → cited` entries
 */
export function findExcludedCitations(root, excludes, includes, sourceFiles = null) {
  requireIncludes('findExcludedCitations', includes);
  const inSource = sourceFiles ? sourceExistence(sourceFiles) : () => true;
  const removedByExport = (rel) => isPublicExportExcluded(rel, excludes, includes) || isPublicExportExcluded(`${rel}/`, excludes, includes);
  const hit = (rel) => {
    const norm = rel.replace(/\/+$/, '');
    return removedByExport(norm) && inSource(norm);
  };
  const out = [];
  const paths = scanSkillScriptPaths({ pluginRoot: root });
  if (paths.toolError) out.push('path-check tool error — citations not measurable');
  for (const f of paths.findings) {
    if (f.severity !== 'warn' && hit(f.path)) out.push(`${f.file}:${f.line} → ${f.path}`);
  }
  for (const f of checkSkillLinks(root).findings) {
    const target = relative(root, resolve(dirname(join(root, f.file)), f.target.split('#')[0])).split('\\').join('/');
    if (hit(target)) out.push(`${f.file}:${f.line} → ${f.target}`);
  }
  return out;
}

/** Extensions the code-path counter reads (#2232 item 3). Markdown stays with {@link findExcludedCitations}. */
export const CODE_CITATION_EXTENSIONS = ['.mjs', '.cjs', '.js', '.ts', '.json', '.sh', '.yml', '.yaml', '.toml'];
// A path-shaped token: not glued to a word, dot, slash or dash on its left (so a URL
// host part or the middle of `a/b/c` never starts one); an optional `./` is dropped.
const CODE_PATH_TOKEN = /(?<![\w./-])(?:\.\/)?([\w.-]+(?:\/[\w.-]+)*\/?)/g;

/**
 * Mentions of non-exported source paths in exported CODE files (#2232 item 3): a
 * MEASUREMENT for the dry run, never a refusal. Kept apart from
 * {@link findExcludedCitations}, whose every finding refuses the export.
 *
 * Match rule, per line: every path-shaped token (`CODE_PATH_TOKEN`; trailing `/` and
 * `.` stripped) that contains a `/` (a trailing one counts: `notes/`) or, once
 * stripped, a `.` (`CLAUDE.md`), has no `..` segment, and names a path the
 * export removed WHOLLY: a tracked file that is not exported, or a tracked directory
 * with no exported file below it. Counted once per (file, line, path); `kind` is
 * `excluded` when the policy's `exclude` list removes it, else `not-included` (outside
 * the `include` allow-list). The policy file itself is skipped — it names every
 * excluded path by design.
 *
 * Ceiling (BV-004): this is a text match, not a resolver. It misses paths built at
 * run time (`join('docs', 'prd')`, template literals), bare directory names without
 * `/` or `.` (`tests`), relative `../` forms, and paths containing `:` or spaces. It
 * also counts a concept mention that happens to equal a tracked root file name
 * (`CLAUDE.md`, `AGENTS.md` dominate `not-included` on 2026-11-27), which is why
 * the two kinds are reported apart. Revisit when the counter becomes a gate: then it
 * needs annotations like `check-skill-script-paths` and a resolver for relative paths.
 * @param {Iterable<{ file: string, line: number, text: string }>} lines exported code lines
 * @param {string[]} excludes
 * @param {string[]|null} includes allow-list; null = deny-only. Required: undefined throws.
 * @param {string[]} sourceFiles `git ls-tree -r --name-only <source>` list
 * @returns {{ file: string, line: number, path: string, kind: 'excluded'|'not-included' }[]}
 */
export function findExcludedCodeCitations(lines, excludes, includes, sourceFiles) {
  requireIncludes('findExcludedCodeCitations', includes);
  const fileSet = new Set(sourceFiles);
  const dirs = new Set();
  const liveDirs = new Set();
  for (const f of sourceFiles) {
    const live = !isPublicExportExcluded(f, excludes, includes);
    for (let i = f.indexOf('/'); i !== -1; i = f.indexOf('/', i + 1)) {
      dirs.add(f.slice(0, i));
      if (live) liveDirs.add(f.slice(0, i));
    }
  }
  const kindOf = (rel) => {
    const removed = fileSet.has(rel) ? isPublicExportExcluded(rel, excludes, includes) : dirs.has(rel) && !liveDirs.has(rel);
    if (!removed) return null;
    const probe = fileSet.has(rel) ? rel : `${rel}/`;
    return isPublicExportExcluded(probe, excludes, null) ? 'excluded' : 'not-included';
  };
  const out = [];
  for (const { file, line, text } of lines) {
    if (file === PUBLIC_EXPORT_POLICY_FILE) continue;
    const seen = new Set();
    for (const m of text.matchAll(CODE_PATH_TOKEN)) {
      const rel = m[1].replace(/[/.]+$/, '');
      if (seen.has(rel) || !(m[1].includes('/') || rel.includes('.')) || rel.split('/').includes('..')) continue;
      seen.add(rel);
      const kind = kindOf(rel);
      if (kind) out.push({ file, line, path: rel, kind });
    }
  }
  return out;
}

/**
 * Lines of the exported code files of a tree, read from the object store with one
 * `git grep` (no work tree). Null when git grep fails: "not measurable", never zero.
 * @param {GitRunner} git @param {string} tree
 * @returns {{ file: string, line: number, text: string }[]|null}
 */
function readTreeCodeLines(git, tree) {
  const res = git(['grep', '-I', '-n', '--no-color', '-e', '', tree, '--', ...CODE_CITATION_EXTENSIONS.map((e) => `*${e}`)]);
  if (res.status === 1 && res.stdout === '') return [];
  if (res.status !== 0) return null;
  const lines = [];
  const prefix = `${tree}:`;
  for (const raw of res.stdout.split('\n')) {
    const m = raw.startsWith(prefix) ? /^([^:]+):(\d+):(.*)$/.exec(raw.slice(prefix.length)) : null;
    if (m) lines.push({ file: m[1], line: Number(m[2]), text: m[3] });
  }
  return lines;
}

/**
 * Code-path citation counter for the export stats (#2232): per kind, or null when the
 * snapshot or source tree is unreadable.
 * @param {GitRunner} git @param {string} tree snapshot tree @param {string} sourceSha
 * @param {string[]} excludes @param {string[]|null} includes
 * @returns {{ excluded: number, notIncluded: number }|null}
 */
function countCodeCitations(git, tree, sourceSha, excludes, includes) {
  const lines = readTreeCodeLines(git, tree);
  if (!lines) return null;
  let sourceFiles;
  try {
    sourceFiles = listTree(git, sourceSha);
  } catch {
    return null;
  }
  // A measurement must never stop an export or a release: any throw reads as "not measurable".
  let hits;
  try {
    hits = findExcludedCodeCitations(lines, excludes, includes, sourceFiles);
  } catch {
    return null;
  }
  const excluded = hits.filter((h) => h.kind === 'excluded').length;
  return { excluded, notIncluded: hits.length - excluded };
}

/**
 * Existence predicate over a source file list: true for a tracked file, or for a
 * directory that contains at least one tracked file.
 * @param {string[]} files
 * @returns {(rel: string) => boolean}
 */
function sourceExistence(files) {
  const fileSet = new Set(files);
  const dirSet = new Set();
  for (const f of files) {
    for (let i = f.indexOf('/'); i !== -1; i = f.indexOf('/', i + 1)) dirSet.add(f.slice(0, i));
  }
  return (rel) => fileSet.has(rel) || dirSet.has(rel);
}

/**
 * Default snapshot check: materialise the snapshot commit in a temporary detached
 * worktree, run `check-owner-leakage.mjs --public-export` over it, then
 * {@link findExcludedCitations} against the source commit's file list (`sourceSha`, or
 * the snapshot's `Source-Commit` trailer). The worktree is always removed. Only the
 * leakage checker's own (already redacted) FAIL and WARN lines are surfaced; citation findings
 * name public files and the removed paths they cite.
 * @param {{ git: GitRunner, commit: string, excludes: string[], includes: string[]|null, sourceSha?: string }} ctx `includes` required (null = deny-only)
 * @returns {{ ok: boolean, reason?: string, findings?: string[], warnings: string[] }}
 */
export function defaultSnapshotCheck({ git, commit, excludes, includes, sourceSha }) {
  requireIncludes('defaultSnapshotCheck', includes);
  const dir = mkdtempSync(join(tmpdir(), 'so-github-export-'));
  const wt = join(dir, 'tree');
  let added = false;
  try {
    const add = git(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', '--quiet', wt, commit]);
    if (add.status !== 0) return { ok: false, reason: 'temporary worktree for the leakage scan could not be created', warnings: [] };
    added = true;
    const res = spawnSync(process.execPath, [LEAKAGE_SCRIPT, wt, '--public-export'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const findings = (res.stdout ?? '').split('\n').filter((l) => l.startsWith('  FAIL:'));
    const warnings = (res.stderr ?? '').split(/\r?\n/).filter((line) => /^WARN(?: owner-patterns| validate\/confidential-names)?: /.test(line));
    if (res.status !== 0) return { ok: false, reason: `leakage scan failed (${findings.length} finding(s))`, findings, warnings };
    // Source file list read once; an unreadable source fails closed.
    const body = sourceSha ? null : git(['cat-file', 'commit', commit]);
    const source = sourceSha ?? (body.status === 0 ? parseSourceCommitTrailer(body.stdout) : null);
    if (!source) return { ok: false, reason: `snapshot commit carries no ${SOURCE_COMMIT_TRAILER} — citations not measurable`, warnings };
    let sourceFiles;
    try {
      sourceFiles = listTree(git, source);
    } catch {
      return { ok: false, reason: 'source tree unreadable — citations not measurable', warnings };
    }
    const citations = findExcludedCitations(wt, excludes, includes, sourceFiles);
    if (citations.length > 0) {
      return { ok: false, reason: `${citations.length} public file citation(s) point into excluded paths (validate-plugin would fail on GitHub)`, findings: citations, warnings };
    }
    return { ok: true, warnings };
  } finally {
    if (added) git(['worktree', 'remove', '--force', wt]);
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Replace refs or grafts make every read disagree with what `git push` sends. @param {GitRunner} git */
function graphIntegrityProblem(git) {
  const replaceRefs = git(['for-each-ref', '--format=%(refname)', 'refs/replace/']);
  if (replaceRefs.status !== 0 || replaceRefs.stdout.trim() !== '') return 'refs/replace/* present — remove replace refs before exporting';
  const grafts = git(['rev-parse', '--path-format=absolute', '--git-path', 'info/grafts']);
  if (grafts.status !== 0 || existsSync(grafts.stdout.trim())) return 'info/grafts present — remove grafts before exporting';
  return null;
}

/**
 * `includes` decides between allow-list and deny-only, so it has no default: a caller
 * that forgets it would otherwise get deny-only (the wider tree) without noticing.
 * @param {string} fn caller name for the message
 * @param {unknown} includes
 */
function requireIncludes(fn, includes) {
  if (includes === undefined) throw new TypeError(`${fn}: includes must be passed: an array or null`);
}

/**
 * Exclude list and optional include allow-list from the SOURCE commit's policy file.
 * @param {GitRunner} git @param {string} sourceSha
 * @returns {{ ok: true, excludes: string[], includes: string[]|null } | { ok: false, reason: string }}
 */
export function readSourcePolicy(git, sourceSha) {
  const res = git(['show', `${sourceSha}:${PUBLIC_EXPORT_POLICY_FILE}`]);
  if (res.status !== 0) return { ok: false, reason: `${PUBLIC_EXPORT_POLICY_FILE} missing in source commit` };
  try {
    return validatePublicExportPolicy(JSON.parse(res.stdout));
  } catch {
    return { ok: false, reason: `${PUBLIC_EXPORT_POLICY_FILE} is not JSON` };
  }
}

/**
 * Write the curated snapshot TREE of a source commit: the source tree minus every path
 * the policy does not export (excluded, or outside the `include` allow-list), via a temp index (`read-tree` → `update-index --force-remove` →
 * `write-tree`). Only the root CHANGELOG gets a replacement blob. No commit, ref
 * or real index is touched. The written tree is checked independently of removal.
 * Shared by `buildGithubExport` and the snapshot probe (#1712), so the tree the probe
 * tests is by construction the tree the export publishes.
 * @param {{ git: GitRunner, sourceSha: string, excludes: string[], includes: string[]|null }} opts `includes` required (null = deny-only)
 * @returns {{ ok: true, tree: string, sourceFiles: number, removed: string[] } | { ok: false, reason: string }}
 */
export function writeSnapshotTree({ git, sourceSha, excludes, includes }) {
  requireIncludes('writeSnapshotTree', includes);
  const fail = (reason) => ({ ok: /** @type {const} */ (false), reason });
  const tmp = mkdtempSync(join(tmpdir(), 'so-github-export-idx-'));
  const env = { GIT_INDEX_FILE: join(tmp, 'index') };
  let tree;
  let sourceFiles;
  let removed;
  try {
    if (git(['read-tree', `${sourceSha}^{tree}`], { env }).status !== 0) return fail('read-tree of the source failed');
    const ls = git(['ls-files', '-z', '--cached'], { env });
    if (ls.status !== 0) return fail('listing the temp index failed');
    const all = ls.stdout.split('\0').filter(Boolean);
    sourceFiles = all.length;
    removed = all.filter((p) => isPublicExportExcluded(p, excludes, includes));
    if (removed.length > 0) {
      const rm = git(['update-index', '--force-remove', '-z', '--stdin'], { env, input: removed.join('\0') + '\0' });
      if (rm.status !== 0) return fail('removing excluded paths from the temp index failed');
    }
    if (all.includes(CHANGELOG) && !removed.includes(CHANGELOG)) {
      // Read the committed blob, never a dirty worktree or a symlink target.
      const entry = git(['ls-files', '--stage', '--', CHANGELOG], { env });
      const mode = /^(100644|100755) /.exec(entry.stdout)?.[1];
      if (entry.status !== 0 || !mode) return fail('CHANGELOG.md is not a regular file');
      const blob = git(['cat-file', 'blob', `${sourceSha}:${CHANGELOG}`]);
      if (blob.status !== 0) return fail('source CHANGELOG.md unreadable');
      let input;
      try {
        input = publicChangelog(blob.stdout);
      } catch {
        return fail('could not rewrite CHANGELOG.md');
      }
      if (input !== blob.stdout) {
        const hash = git(['hash-object', '-w', '--stdin'], { env, input });
        if (hash.status !== 0) return fail('writing the public CHANGELOG.md blob failed');
        const update = git(['update-index', '--cacheinfo', mode, hash.stdout.trim(), CHANGELOG], { env });
        if (update.status !== 0) return fail('replacing CHANGELOG.md in the temp index failed');
      }
    }
    const wt = git(['write-tree'], { env });
    if (wt.status !== 0) return fail('write-tree failed');
    tree = wt.stdout.trim();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // Post-check on the written tree itself, independent of the removal step above.
  const survivors = listTree(git, tree).filter((p) => isPublicExportExcluded(p, excludes, includes));
  if (survivors.length > 0) return fail(`${survivors.length} non-exported path(s) survived in the snapshot tree`);
  return { ok: true, tree, sourceFiles, removed };
}

/**
 * Read the new titles from the curated blob so an excluded changelog can never
 * supply public text. The comparison base is the last published SOURCE commit,
 * even when its mirror predates the reference rewrite.
 * @param {GitRunner} git @param {string} tree @param {string|null} parentSource
 */
function snapshotBody(git, tree, parentSource) {
  const current = git(['cat-file', 'blob', `${tree}:${CHANGELOG}`]);
  if (current.status !== 0) return '';
  const headings = unreleasedHeadings(current.stdout);
  if (!headings.length) return '';
  const previous = parentSource && git(['cat-file', 'blob', `${parentSource}:${CHANGELOG}`]);
  const seen = new Set(previous?.status === 0 ? unreleasedHeadings(publicChangelog(previous.stdout)) : []);
  const added = headings.filter((heading) => !seen.has(heading));
  const lines = added.slice(0, 8).map((heading) => `- ${heading}`);
  if (added.length > 8) lines.push(`- and ${added.length - 8} more (see CHANGELOG.md)`);
  return lines.join('\n');
}

/**
 * Scan exactly what commit-tree will receive, including the overflow line.
 * The scanner resolves CP11 asynchronously, so the synchronous export uses its
 * stdin mode. Never forward the body, arbitrary scanner output or stderr.
 * @param {GitRunner} git @param {string} tree @param {string} sourceSha @param {string|null} parentSource
 * @returns {{ ok: true, message: string } | { ok: false, reason: string }}
 */
function checkedSnapshotMessage(git, tree, sourceSha, parentSource) {
  let body;
  try {
    body = snapshotBody(git, tree, parentSource);
  } catch {
    return { ok: false, reason: 'could not read snapshot headings' };
  }
  if (body) {
    const scan = spawnSync(process.execPath, [LEAKAGE_SCRIPT, '--public-text'], { input: body, encoding: 'utf8' });
    const verdict = scan.stdout?.trim();
    if (scan.status !== 0 || verdict !== 'OK') {
      const detail = /^CP\d+ (?:line \d+|disabled)$/.test(verdict) ? ` (${verdict})` : '';
      return { ok: false, reason: `snapshot body leakage check failed${detail}` };
    }
  }
  const subject = `Public snapshot of ${sourceSha.slice(0, 12)}`;
  const trailer = `${SOURCE_COMMIT_TRAILER}: ${sourceSha}`;
  return { ok: true, message: [subject, body, trailer].filter(Boolean).join('\n\n') + '\n' };
}

/**
 * The anchor (`ls-remote`) is read through the FETCH URL, but `git push` goes to the
 * push URL (`remote.<name>.pushurl`, `url.*.pushInsteadOf`). If they differ, the
 * verified main describes a different repository than the one that receives the push.
 * URLs are compared, never printed.
 * @param {GitRunner} git @param {string} remote
 * @returns {string|null} problem, or null when both resolve to the same URL
 */
export function pushUrlProblem(git, remote) {
  const fetchUrl = git(['remote', 'get-url', remote]);
  const pushUrl = git(['remote', 'get-url', '--push', remote]);
  if (fetchUrl.status !== 0 || pushUrl.status !== 0) return `remote '${remote}' URLs not readable`;
  if (fetchUrl.stdout.trim() !== pushUrl.stdout.trim()) {
    return `the push URL of '${remote}' differs from its fetch URL (pushurl or pushInsteadOf) — the verified main would not describe the push target`;
  }
  return null;
}

/**
 * Public GitHub main: the tracking ref, required to equal the remote's real main.
 * @param {GitRunner} git @param {string} remote @param {string} mirrorRef
 * @returns {{ ok: true, sha: string } | { ok: false, reason: string }}
 */
function verifiedPublicMain(git, remote, mirrorRef) {
  const mirrorSha = resolveCommit(git, mirrorRef);
  if (!mirrorSha) return { ok: false, reason: `${mirrorRef} does not resolve — fetch ${remote} first` };
  const ls = git(['ls-remote', remote, 'refs/heads/main']);
  const remoteSha = ls.status === 0 ? (ls.stdout.split('\n').find((l) => l.endsWith('\trefs/heads/main')) ?? '').split('\t')[0] : '';
  if (!remoteSha) return { ok: false, reason: `git ls-remote ${remote} refs/heads/main failed — public main not verifiable` };
  if (remoteSha !== mirrorSha) return { ok: false, reason: `${mirrorRef} does not match ${remote}'s main — fetch ${remote} first` };
  return { ok: true, sha: mirrorSha };
}

/**
 * Re-verify a snapshot commit BY SHA right before it is pushed (session-end § 4.4 runs
 * this through `github-export.mjs --verify <sha> --source <sha>`). Binding the check to
 * the sha — and pushing that sha, not a ref name — closes the window in which the export
 * ref could be swapped after the scan. Objects are immutable by sha once replace refs
 * and grafts are ruled out.
 * @param {{ git: GitRunner, sha: string, source: string, remote?: string, mirrorRef?: string }} opts
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function verifyExportCommit({ git, sha, source, remote = MIRROR_REMOTE, mirrorRef = MIRROR_REF }) {
  const bad = (reason) => ({ ok: /** @type {const} */ (false), reason });
  const integrity = graphIntegrityProblem(git);
  if (integrity) return bad(integrity);
  const commit = resolveCommit(git, sha);
  const sourceSha = resolveCommit(git, source);
  if (!commit || commit !== sha) return bad('the export sha is not a full commit sha');
  if (!sourceSha) return bad(`source '${source}' does not resolve to a commit`);
  const pushProblem = pushUrlProblem(git, remote);
  if (pushProblem) return bad(pushProblem);
  const main = verifiedPublicMain(git, remote, mirrorRef);
  if (!main.ok) return bad(main.reason);
  const parents = git(['rev-list', '--parents', '-n', '1', commit]).stdout.trim().split(' ').slice(1);
  if (parents.length !== 1 || parents[0] !== main.sha) return bad('the export commit is not one commit directly on the public main');
  const body = git(['cat-file', 'commit', commit]);
  if (body.status !== 0 || parseSourceCommitTrailer(body.stdout) !== sourceSha) return bad(`the export commit's ${SOURCE_COMMIT_TRAILER} is not the source`);
  const policy = readSourcePolicy(git, sourceSha);
  if (!policy.ok) return bad(policy.reason);
  const survivors = listTree(git, commit).filter((p) => isPublicExportExcluded(p, policy.excludes, policy.includes));
  if (survivors.length > 0) return bad(`${survivors.length} non-exported path(s) in the export commit`);
  const snap = writeSnapshotTree({ git, sourceSha, excludes: policy.excludes, includes: policy.includes });
  if (!snap.ok) return bad(snap.reason);
  const tree = git(['rev-parse', `${commit}^{tree}`]);
  if (tree.status !== 0 || tree.stdout.trim() !== snap.tree) return bad('the export tree differs from the curated source tree');
  const parent = git(['cat-file', 'commit', main.sha]);
  if (parent.status !== 0) return bad('parent commit unreadable');
  const expected = checkedSnapshotMessage(git, snap.tree, sourceSha, parseSourceCommitTrailer(parent.stdout));
  if (!expected.ok) return bad(expected.reason);
  if (body.stdout.slice(body.stdout.indexOf('\n\n') + 2) !== expected.message) return bad('the export message differs from the checked snapshot message');
  return { ok: true };
}

/**
 * Build (or confirm) the curated public snapshot.
 *
 * @param {object} opts
 * @param {GitRunner} opts.git
 * @param {string} [opts.source='HEAD']
 * @param {string} [opts.exportRef=EXPORT_REF] output ref only — never read as a parent
 * @param {string} [opts.remote=MIRROR_REMOTE] remote whose `refs/heads/main` is the public main
 * @param {string} [opts.mirrorRef=MIRROR_REF] local tracking ref that must equal the remote main
 * @param {boolean} [opts.dryRun=false]
 * @param {(ctx: { git: GitRunner, commit: string, excludes: string[], includes: string[]|null, sourceSha: string }) => { ok: boolean, reason?: string, findings?: string[], warnings?: string[] }} [opts.snapshotCheck]
 * `stats.codeCitations` counts code-file mentions of removed paths
 * ({@link findExcludedCodeCitations}); null = not measurable. It never refuses.
 * @returns {{ status: 'created'|'unchanged'|'dry-run'|'refused', sha?: string, reason?: string, findings?: string[], stats?: object, warnings?: string[] }}
 */
export function buildGithubExport({
  git,
  source = 'HEAD',
  exportRef = EXPORT_REF,
  remote = MIRROR_REMOTE,
  mirrorRef = MIRROR_REF,
  dryRun = false,
  snapshotCheck = defaultSnapshotCheck,
}) {
  const refuse = (reason, extra = {}) => ({ status: /** @type {const} */ ('refused'), reason, ...extra });

  const integrity = graphIntegrityProblem(git);
  if (integrity) return refuse(integrity);

  const sourceSha = resolveCommit(git, source);
  if (!sourceSha) return refuse(`source '${source}' does not resolve to a commit`);

  // The policy is read from the SOURCE commit, so what is excluded matches what is exported.
  const policy = readSourcePolicy(git, sourceSha);
  if (!policy.ok) return refuse(policy.reason);
  const { excludes, includes } = policy;

  // A push URL that differs from the fetch URL makes the anchor below meaningless for
  // the push. Publishing refuses; a dry-run publishes nothing, so it only reports it.
  const pushProblem = pushUrlProblem(git, remote);
  if (pushProblem && !dryRun) return refuse(pushProblem);

  // The parent is ALWAYS the public GitHub main, anchored on the remote itself: a stale,
  // rolled-back or hand-moved tracking ref must never decide what becomes the base.
  const main = verifiedPublicMain(git, remote, mirrorRef);
  if (!main.ok) return refuse(main.reason);
  const parentSha = main.sha;
  const exportOld = resolveCommit(git, exportRef);
  const warnings = pushProblem ? [pushProblem] : [];

  // The published snapshot must describe an older state of the same source line.
  const parentBody = git(['cat-file', 'commit', parentSha]);
  if (parentBody.status !== 0) return refuse('parent commit unreadable');
  const parentSource = parseSourceCommitTrailer(parentBody.stdout);
  if (parentSource && !(resolveCommit(git, parentSource) && isAncestor(git, parentSource, sourceSha))) {
    return refuse(`the parent's ${SOURCE_COMMIT_TRAILER} is not an ancestor of the source`);
  }

  // One selection path for export and snapshot probe (#1712); the helper post-checks
  // the written tree for surviving excluded paths.
  const snap = writeSnapshotTree({ git, sourceSha, excludes, includes });
  if (!snap.ok) return refuse(snap.reason);
  const { tree: newTree, sourceFiles: sourceCount, removed } = snap;

  const parentTree = git(['rev-parse', `${parentSha}^{tree}`]).stdout.trim();
  const diff = git(['diff-tree', '-r', '--name-only', '-z', parentTree, newTree]);
  const stats = {
    sourceFiles: sourceCount,
    excludedFiles: removed.length,
    snapshotFiles: sourceCount - removed.length,
    changedVsParent: diff.stdout.split('\0').filter(Boolean).length,
    // Measurement only (#2232): read before every return below, never a refusal.
    codeCitations: countCodeCitations(git, newTree, sourceSha, excludes, includes),
  };

  // Nothing to publish: the public main already carries this tree. The export ref is
  // left alone; the caller pushes nothing.
  if (newTree === parentTree) {
    if (dryRun) return { status: 'dry-run', sha: parentSha, stats: { ...stats, unchanged: true }, warnings };
    return { status: 'unchanged', sha: parentSha, stats };
  }

  const checked = checkedSnapshotMessage(git, newTree, sourceSha, parentSource);
  if (!checked.ok) return refuse(checked.reason);
  const ct = git(['commit-tree', newTree, '-p', parentSha, '-F', '-'], { input: checked.message });
  if (ct.status !== 0) return refuse('commit-tree failed');
  const newCommit = ct.stdout.trim();

  const check = snapshotCheck({ git, commit: newCommit, excludes, includes, sourceSha });
  warnings.push(...(check.warnings ?? []));
  if (!check.ok) return refuse(check.reason ?? 'snapshot check failed', { findings: check.findings, stats, warnings });

  if (dryRun) return { status: 'dry-run', sha: newCommit, stats, warnings };

  if (git(['update-ref', exportRef, newCommit, exportOld ?? '0'.repeat(sourceSha.length)]).status !== 0) {
    return refuse(`update-ref ${exportRef} lost a compare-and-swap race`, { warnings });
  }
  return { status: 'created', sha: newCommit, stats, warnings };
}

/**
 * The repo's `mirror` Session Config value, read the way session-end § 4.4 reads it:
 * `parse-config.mjs` run inside the repo, `mirror` taken from its JSON (`null` = key absent).
 * Unreadable config, non-JSON output and unknown values are refusals, never a default.
 * @param {string} repoRoot
 * @returns {{ ok: true, mirror: 'none'|'github'|'curated'|null } | { ok: false, reason: string }}
 */
export function readMirrorSetting(repoRoot) {
  const res = spawnSync(process.execPath, [PARSE_CONFIG_SCRIPT], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0) return { ok: false, reason: "Session Config unreadable — 'mirror' not evaluated" };
  let mirror;
  try {
    mirror = JSON.parse(res.stdout).mirror ?? null;
  } catch {
    return { ok: false, reason: 'parse-config output is not JSON' };
  }
  if (mirror !== null && !MIRROR_VALUES.includes(mirror)) {
    return { ok: false, reason: `unknown 'mirror: ${mirror}' (expected none | github | curated)` };
  }
  return { ok: true, mirror };
}

/**
 * Fail-closed guard for every PLAIN push of source refs to the mirror (`git push github
 * HEAD`/`main`, i.e. `mirror` absent or `github`). The working tree's Session Config can
 * predate `mirror: curated` — any branch or checkout cut before the repo adopted the
 * curated export has no `mirror` key and would publish the full private history. So the
 * policy file decides, not the key: when HEAD or origin's main (read live via
 * `ls-remote`, fetched when the object is not local) carries
 * `.orchestrator/policy/public-export.json`, the repo publishes curated only and the
 * plain push is refused. Without an `origin` remote there is no upstream to consult, so
 * a `github` remote is pushed to only when `mirror: github` is set explicitly
 * (`explicitGithub`); an absent key is "could not tell". "Could not tell" (origin
 * unreadable, its main not fetchable) refuses as well.
 * @param {{ git: GitRunner, upstream?: string, explicitGithub?: boolean }} opts
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function plainPushGuard({ git, upstream = 'origin', explicitGithub = false }) {
  const adopted = (where) => ({
    ok: /** @type {const} */ (false),
    reason: `${where} carries ${PUBLIC_EXPORT_POLICY_FILE} — this repo publishes to GitHub only as a curated export; set 'mirror: curated' (or merge ${upstream}'s main) instead of pushing source history`,
  });
  if (git(['cat-file', '-e', `HEAD:${PUBLIC_EXPORT_POLICY_FILE}`]).status === 0) return adopted('HEAD');
  const remotes = git(['remote']);
  if (remotes.status !== 0) return { ok: false, reason: 'git remote failed — upstream policy unknown' };
  const names = remotes.stdout.split('\n');
  if (!names.includes(upstream)) {
    if (!names.includes(MIRROR_REMOTE) || explicitGithub) return { ok: true };
    return { ok: false, reason: `no '${upstream}' remote — the upstream export policy cannot be checked; set 'mirror: github' explicitly to push source history to '${MIRROR_REMOTE}'` };
  }
  const ls = git(['ls-remote', upstream, 'refs/heads/main']);
  if (ls.status !== 0) return { ok: false, reason: `cannot read ${upstream}'s main — upstream export policy unknown` };
  const sha = (ls.stdout.split('\n').find((l) => l.endsWith('\trefs/heads/main')) ?? '').split('\t')[0];
  if (!sha) return { ok: true };
  if (!resolveCommit(git, sha)) git(['fetch', '--quiet', '--no-tags', upstream, 'refs/heads/main']);
  if (resolveCommit(git, sha) !== sha) return { ok: false, reason: `${upstream}'s main ${sha.slice(0, 12)} is not available locally — upstream export policy unknown` };
  if (git(['cat-file', '-e', `${sha}:${PUBLIC_EXPORT_POLICY_FILE}`]).status === 0) return adopted(`${upstream}'s main`);
  return { ok: true };
}
