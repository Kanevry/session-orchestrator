#!/usr/bin/env node
/**
 * fix-history.mjs — which files does this repository repair again and again (#2469)?
 *
 * Collects the `fix` and `revert` commits on the main branch and says for each
 * whether the bug had already reached main or was caught in its own branch.
 * `/reconcile` calls it and offers the files repaired on main more than once as
 * places for a check.
 *
 * How a fix is judged: `git blame` on its parent names the commit that wrote each
 * line the fix changes or removes. "On main" means that commit was on main before
 * the merge that brought the fix. The larger share of the lines decides, a tie
 * counts as main. A fix that only adds lines changes none, so its origin is
 * unknown, and so is the origin of a fix committed straight to main: a squash, a
 * rebase and a fast-forward look the same there and hide what the branch did.
 *
 * Read-only: no network, no hook, no diff driver and no script of the repository.
 *
 * Ceiling (BV-004): blame names who wrote a line last, not who wrote the bug.
 *   - A line the branch only moved, re-indented or cherry-picked counts as its own.
 *   - A merge that brings many branches at once is one repair per file, so repeats
 *     are undercounted there.
 *   - A `git pull` that merged on main, or a fast-forward to a branch that merged
 *     main, turns the first-parent line around: main's own commits of that stretch
 *     look like a branch.
 *   - A renamed file starts a new count and a deleted one is not listed. Binary
 *     files and names Git has to quote are skipped. Generated files count.
 *   - Very many changed places in one file can exceed the command length on
 *     Windows; that fix is then unknown.
 * Revisit when a check proposed from this list turns out to sit on a wrong origin.
 */

import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { writeStdoutLineSync } from './lib/io.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { spawnSync } from './lib/native-command.mjs';
import { gitEnv } from './lib/quality-pulse/tier.mjs';
import { isTestLikePath } from './lib/tests-src-ratio.mjs';

const TIME_LIMIT_MS = 60_000;
const MAX_FIXES = 500;
/** Below this a count says more about chance than about the repository. */
const MIN_FIXES = 5;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const LISTED_FILES = 10;
const LISTED_COMMITS = 5;

const FIX_RE = /^(?:(?:fix|revert)(?:\([^)]*\))?!?:|Revert ")/i;
const CONVENTIONAL_RE = /^(?:[a-z]+(?:\([^)]*\))?!?: |Revert ")/i;
/** Files that change along with a fix and are not the thing repaired. Tests are left out as well. */
const COMPANION_RE = /(?:^|\/)docs\/|(?:^|\/)(?:CHANGELOG[^/]*|README[^/]*|package-lock\.json|npm-shrinkwrap\.json|[^/]*\.lock|[^/]*-lock\.ya?ml|bun\.lockb|go\.sum)$|\.snap$/i;

const USAGE = `Usage: node scripts/fix-history.mjs [--ref <branch>] [--json]

Lists the files the main branch had to repair more than once, and says for each fix
whether the bug was already on main or was caught in its own branch. Read-only.
Tests, docs, changelog and lock files do not count. Several fixes in one merge are one repair.
It looks at the newest ${MAX_FIXES} fixes and stops after ${TIME_LIMIT_MS / 1000} seconds.

  --ref <branch>    the main branch (default: origin/HEAD, then main, then master)
  --json            everything as JSON on stdout, with every commit
  --help            this text

"state" is one of:
  measured            the numbers below it are counted
  too-little-history  fewer than ${MIN_FIXES} fixes to judge, so there is no number
  not-measurable      shallow or partial clone, squash merges, no Conventional Commits, or git failed

Exit codes: 0 answered (any state), 2 usage error`;

class UsageError extends Error {}
/** Ends the measurement with a state instead of numbers. */
class NoNumbers extends Error {
  constructor(state, reason) {
    super(reason);
    this.state = state;
  }
}
const notMeasurable = (reason) => new NoNumbers('not-measurable', reason);
const tooLittle = (reason) => new NoNumbers('too-little-history', reason);

/**
 * Settings of the repository that would start a program or change the output are
 * switched off here; each call adds the flags for its own command.
 */
function gitRunner(repo, deadline) {
  const env = { ...gitEnv(), GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  const fixed = [
    '--no-pager', '--no-replace-objects', '--literal-pathspecs', '-C', repo,
    '-c', `core.hooksPath=${os.devNull}`, '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false',
    '-c', 'log.showSignature=false', '-c', 'blame.ignoreRevsFile=',
  ];
  return (args, input) => {
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, timedOut: true, out: '' };
    const r = spawnSync('git', [...fixed, ...args], { encoding: 'utf8', input, timeout: left, killSignal: 'SIGKILL', maxBuffer: MAX_OUTPUT_BYTES, env });
    return { ok: r.status === 0 && !r.error, timedOut: r.error?.code === 'ETIMEDOUT', out: r.stdout ?? '' };
  };
}

function must(result, what) {
  if (result.ok) return result.out;
  throw notMeasurable(result.timedOut ? `${what} took too long` : `${what} failed`);
}

function mainRef(git, wanted) {
  const commit = (ref) => {
    const r = git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
    return r.ok ? r.out.trim() : null;
  };
  if (wanted !== undefined) {
    const head = commit(wanted);
    if (!head) throw new UsageError(`no commit '${wanted}'`);
    return { ref: wanted, head };
  }
  for (const ref of ['refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master']) {
    const head = commit(ref);
    if (head) return { ref: ref.replace(/^refs\/(?:remotes|heads)\//, ''), head };
  }
  throw notMeasurable('no main branch found; name it with --ref');
}

/** @returns {Map<string, { sha: string, parents: string[], date: string, subject: string }>} newest first */
function readGraph(git, head) {
  const out = must(git(['log', '-z', '--date-order', '--format=%H%x1f%P%x1f%cs%x1f%s', head, '--']), 'reading the history');
  return new Map(out.split('\0').filter(Boolean).map((record) => {
    const [sha, parents, date, ...subject] = record.split('\x1f');
    return [sha, { sha, parents: parents.split(' ').filter(Boolean), date, subject: subject.join(' ') }];
  }));
}

/** Everything reachable from `start` that `seen` does not hold yet; `visit` runs once per commit. */
function walk(graph, start, seen, visit) {
  const stack = [...start];
  while (stack.length > 0) {
    const sha = stack.pop();
    const commit = graph.get(sha);
    if (!commit || seen.has(sha)) continue;
    visit(sha);
    stack.push(...commit.parents);
  }
}

/**
 * When did each commit reach main? `at` gives the place on `line`, main's
 * first-parent line from the oldest commit on, of the commit that brought it.
 */
function arrivals(graph, head) {
  const line = [];
  for (let sha = head; graph.has(sha); [sha] = graph.get(sha).parents) line.push(sha);
  line.reverse();
  const at = new Map();
  line.forEach((sha, place) => walk(graph, [sha], at, (found) => at.set(found, place)));
  return { at, line };
}

/**
 * Read `git diff-tree --stdin -p -U0`: per commit the files and the old line
 * ranges. The hunk header says how many lines follow, and they are skipped by that
 * count: a removed line `-- x` looks like a file header.
 *
 * @param {string} text
 * @returns {Map<string, Array<{ from: string | null, to: string | null, ranges: Array<[number, number]> }>>}
 */
export function readPatch(text) {
  const commits = new Map();
  const lines = text.split('\n');
  const name = (line) => {
    // Git ends a name that holds a blank with a tab, and quotes one that holds a control character or a quote.
    const raw = line.slice(4).replace(/\t$/, '');
    return raw === '/dev/null' || raw.startsWith('"') ? null : raw.slice(2);
  };
  let files = null;
  let file = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[0-9a-f]{40,64}$/.test(line)) {
      files = [];
      commits.set(line, files);
    } else if (line.startsWith('--- ')) {
      file = { from: name(line), to: null, ranges: [] };
      files.push(file);
    } else if (line.startsWith('+++ ')) {
      file.to = name(line);
    } else {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
      if (!hunk) continue;
      const removed = Number(hunk[2] ?? 1);
      if (removed > 0) file.ranges.push([Number(hunk[1]), Number(hunk[1]) + removed - 1]);
      for (let skip = removed + Number(hunk[3] ?? 1); skip > 0; i += 1) if (!lines[i + 1]?.startsWith('\\')) skip -= 1;
    }
  }
  return commits;
}

/** Lines of one file the fix changed: how many were on main, how many the branch wrote itself. */
function blameFile(git, at, fix, file) {
  const [parent] = fix.parents;
  const place = at.get(fix.sha);
  // The parent itself was on main already, so every line was.
  if (at.get(parent) < place) return { onMain: file.ranges.reduce((sum, [a, b]) => sum + b - a + 1, 0), ownBranch: 0 };
  // Blame stops at the state of main before the merge, which keeps it fast.
  const r = git(['blame', '--porcelain', '--no-textconv', ...file.ranges.map(([a, b]) => `-L${a},${b}`), `${fix.mainBefore}..${parent}`, '--', file.from]);
  if (!r.ok) return { failed: true, timedOut: r.timedOut };
  const origins = [...r.out.matchAll(/^([0-9a-f]{40,64}) \d+ \d+/gm)].map((m) => m[1]);
  const onMain = origins.filter((sha) => at.get(sha) < place).length;
  return { onMain, ownBranch: origins.length - onMain };
}

const originOf = ({ onMain, ownBranch }) => (onMain >= ownBranch ? 'on-main' : 'own-branch');

/**
 * @param {{ repo: string, ref?: string, timeLimitMs?: number }} opts
 * @returns {object} `state` and `reason`; the numbers only when `state` is `measured`
 */
export function fixHistory({ repo, ref, timeLimitMs = TIME_LIMIT_MS }) {
  const deadline = Date.now() + timeLimitMs;
  let main = {};
  try {
    // From the top: blame and ls-tree read paths relative to the folder they start in.
    const top = must(gitRunner(repo, deadline)(['rev-parse', '--show-toplevel']), 'finding a git work tree');
    const git = gitRunner(top.replace(/\r?\n$/, ''), deadline);
    main = mainRef(git, ref);
    if (must(git(['rev-parse', '--is-shallow-repository']), 'reading the repository').trim() !== 'false') {
      throw notMeasurable('shallow clone: the older history is missing');
    }
    // Blame would fetch the missing file contents one by one.
    if (git(['config', '--get-regexp', '^(remote\\..*\\.(promisor|partialclonefilter)|extensions\\.partialclone)$']).ok) {
      throw notMeasurable('partial clone: old file contents are missing');
    }
    return { state: 'measured', reason: null, ...main, ...measure(git, main.head) };
  } catch (error) {
    if (!(error instanceof NoNumbers)) throw error;
    return { state: error.state, reason: error.message, ...main };
  }
}

function measure(git, head) {
  const graph = readGraph(git, head);
  const commits = [...graph.values()].filter((c) => c.parents.length < 2);
  if (commits.length < MIN_FIXES) throw tooLittle(`fewer than ${MIN_FIXES} commits`);
  if (commits.filter((c) => CONVENTIONAL_RE.test(c.subject)).length * 2 < commits.length) {
    throw notMeasurable('most commits do not follow Conventional Commits, so fixes cannot be told apart');
  }
  const found = commits.filter((c) => FIX_RE.test(c.subject));
  if (found.length < MIN_FIXES) throw tooLittle(`fewer than ${MIN_FIXES} fixes`);

  const { at, line } = arrivals(graph, head);
  const chosen = found.slice(0, MAX_FIXES);
  const broughtBy = line.map(() => 0);
  for (const place of at.values()) broughtBy[place] += 1;
  // A merge that brings one commit may be a squash as well, so it shows no branch either.
  if (chosen.every((c) => broughtBy[at.get(c.sha)] <= 2)) {
    throw notMeasurable('no fix came in with other commits of its branch: with squash, rebase or direct commits that work is not visible');
  }

  const patch = readPatch(must(git(
    ['diff-tree', '--stdin', '--root', '-r', '-p', '-U0', '-M', '--inter-hunk-context=0', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'],
    `${chosen.map((c) => c.sha).join('\n')}\n`,
  ), 'reading the changes'));
  const today = new Set(must(git(['ls-tree', '-r', '-z', '--name-only', head]), 'reading the files').split('\0'));

  const fixes = [];
  let stoppedBy = found.length > chosen.length ? 'limit' : null;
  for (const commit of chosen) {
    const place = at.get(commit.sha);
    const fix = { ...commit, mainBefore: line[place - 1] };
    const direct = line[place] === commit.sha;
    const files = [];
    for (const file of patch.get(commit.sha) ?? []) {
      const name = file.to ?? file.from;
      if (!name || isTestLikePath(name) || COMPANION_RE.test(name)) continue;
      const blamed = direct || !file.from || file.ranges.length === 0 ? { onMain: 0, ownBranch: 0 } : blameFile(git, at, fix, file);
      files.push({ path: name, ...blamed });
      if (blamed.timedOut) break;
    }
    if (files.at(-1)?.timedOut) {
      stoppedBy = 'time';
      break;
    }
    const sum = (key) => files.reduce((total, f) => total + f[key], 0);
    let lines = null;
    let why = null;
    if (direct) why = 'committed straight to main';
    else if (files.length === 0) why = 'changes no file that counts here';
    else if (files.some((f) => f.failed)) why = 'git blame failed';
    else lines = { onMain: sum('onMain'), ownBranch: sum('ownBranch') };
    if (lines && lines.onMain + lines.ownBranch === 0) why = 'only adds lines';
    fixes.push({
      sha: commit.sha, date: commit.date, subject: commit.subject, broughtBy: line[place],
      origin: why ? 'unknown' : originOf(lines), ...(why ? { why } : { lines }),
      files: files.map((f) => ({ path: f.path, origin: f.onMain + f.ownBranch > 0 ? originOf(f) : 'unknown' })),
    });
  }
  const count = (origin) => fixes.filter((f) => f.origin === origin).length;
  if (count('unknown') + MIN_FIXES > fixes.length) {
    throw stoppedBy === 'time' ? notMeasurable('the time limit came first') : tooLittle(`fewer than ${MIN_FIXES} fixes whose origin git can name`);
  }

  const byFile = new Map();
  for (const { files, sha, date, subject, broughtBy: merge } of fixes) {
    for (const { path: file, origin } of files) {
      if (!today.has(file)) continue;
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push({ sha, date, subject, broughtBy: merge, origin });
    }
  }
  // Several fix commits of one merge are one repair: review rounds would count as repeats otherwise.
  const files = [...byFile].map(([file, list]) => ({
    path: file, repairs: new Set(list.filter((c) => c.origin === 'on-main').map((c) => c.broughtBy)).size, fixes: list.length, commits: list,
  })).filter((f) => f.repairs > 1)
    .sort((a, b) => b.repairs - a.repairs || b.fixes - a.fixes || (a.path < b.path ? -1 : 1));
  return {
    found: found.length, examined: fixes.length, stoppedBy,
    onMain: count('on-main'), ownBranch: count('own-branch'), unknown: count('unknown'),
    mixed: fixes.filter((f) => f.lines?.onMain > 0 && f.lines.ownBranch > 0).length,
    unknownWhy: Object.fromEntries([...new Set(fixes.map((f) => f.why).filter(Boolean))].map((why) => [why, fixes.filter((f) => f.why === why).length])),
    oldest: fixes.map((f) => f.date).sort()[0], files, fixes,
  };
}

/** A commit subject is foreign text: no control or text-direction characters reach the terminal. */
const plain = (text) => text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');

function format(r) {
  const at = r.head ? ` (${r.ref} at ${r.head.slice(0, 12)})` : '';
  if (r.state !== 'measured') return `${r.state === 'not-measurable' ? 'NOT MEASURABLE' : 'TOO LITTLE HISTORY'}${at}: ${r.reason}`;
  const cut = { limit: ', stopped at the limit', time: ', stopped by the time limit' }[r.stoppedBy] ?? '';
  return [
    `MEASURED${at}: the newest ${r.examined} of ${r.found} fixes, back to ${r.oldest}${cut}`,
    `  already on main: ${r.onMain}, caught in the own branch: ${r.ownBranch}, unknown: ${r.unknown}`,
    `    ${r.mixed} of them change lines of both kinds; the larger share decides`,
    ...Object.entries(r.unknownWhy).map(([why, n]) => `    unknown, ${why}: ${n}`),
    `Files repaired on main in more than one merge: ${r.files.length}${r.files.length > LISTED_FILES ? `, the first ${LISTED_FILES}` : ''}`,
    ...r.files.slice(0, LISTED_FILES).flatMap((f) => [
      `  ${plain(f.path)}: ${f.repairs} merges, ${f.fixes} fix commits in all`,
      ...f.commits.filter((c) => c.origin === 'on-main').slice(0, LISTED_COMMITS).map((c) => `    ${c.sha.slice(0, 12)} ${plain(c.subject)}`),
    ]),
  ].join('\n');
}

function main() {
  try {
    let values;
    try {
      ({ values } = parseArgs({
        options: { ref: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' } },
      }));
    } catch (error) {
      throw new UsageError(error.message);
    }
    if (values.help) {
      writeStdoutLineSync(USAGE);
      return 0;
    }
    const result = fixHistory({ repo: path.resolve('.'), ref: values.ref });
    writeStdoutLineSync(values.json ? JSON.stringify(result, null, 2) : format(result));
    return 0;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`${error.message}\n\n${USAGE}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main();
