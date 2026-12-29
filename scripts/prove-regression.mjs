#!/usr/bin/env node
/**
 * prove-regression.mjs — does this test catch the bug it was written for?
 *
 * Runs the test files as they are at the head commit twice: on the base commit's
 * code, where at least one test of each file has to fail, and on the head commit's
 * code, where all of them have to pass. A test that is green on both sides proves
 * nothing about the fix, and nobody sees that from a green suite.
 *
 * Both sides run in a throwaway clone with the same linked node_modules, so an
 * aborted run leaves a temporary folder and nothing in the repository. A failure
 * that comes from this setup shows on the head side too: exit 3, not a verdict
 * about the test.
 *
 * On the base only a failed expectation is proof. A test that crashes there may
 * just call something the fix adds: Vitest hands a missing export to the test as
 * `undefined` and reports nothing. So a crash, a timeout or a file that does not
 * load is exit 3, and the message says which. For a bug that shows as a crash,
 * write the test with an expectation, such as `expect(() => …).not.toThrow()`.
 *
 * Ceiling (BV-004): Vitest only, one node_modules at the repository root, and
 * committed files only. Anything else the fix adds can still fail an expectation
 * on the base, such as a constant, an error class or a script the test starts, and
 * so can an `Error('expected …')` the code itself throws. Read the messages under
 * "Fail on base". Revisit when a repository with another runner or per-package
 * node_modules asks for it.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { writeStdoutLineSync } from './lib/io.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { spawnSync } from './lib/native-command.mjs';

const RUN_TIMEOUT_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 120_000;
const LIST_LIMIT = 20;

const USAGE = `Usage: node scripts/prove-regression.mjs --base <ref> [--head <ref>] [--with <path>]... [--json] <test file>...

Shows that a test catches the bug: it fails on the base commit and passes on the head commit.

  --base <ref>   commit without the fix
  --head <ref>   commit with the fix and the test (default: HEAD)
  --with <path>  also take this file or folder from the head commit, such as a fixture or test helper
                 the test needs. Never name the fixed code itself. Repeatable
  --json         the result as JSON on stdout
  --help         this text

Exit codes: 0 proven, 1 not proven, 2 usage error, 3 not measurable`;

class UsageError extends Error {}
class NotMeasurable extends Error {}

/** The first non-empty line of a message, without color codes, short enough for a list. */
function firstLine(text, limit = 200) {
  // eslint-disable-next-line no-control-regex
  const line = String(text ?? '').replace(/\u001b\[[0-9;]*m/g, '').split('\n').find((l) => l.trim() !== '');
  return (line ?? '').trim().slice(0, limit);
}

/**
 * Read one side out of a Vitest JSON report. Vitest takes file names as filters
 * and may run others that contain them, so only the named files count.
 *
 * @param {any} report
 * @param {string} tree the work tree the run used
 * @param {string[]} files the named test files, relative to the repository root
 * @returns {Array<{ file: string, broken: string | null, tests: Array<{ name: string, status: string, message: string }> }>}
 */
export function readSide(report, tree, files) {
  if (!Array.isArray(report?.testResults)) throw new NotMeasurable('the test run wrote no usable report');
  const nameOf = (r) => path.relative(tree, r.name).split(path.sep).join('/');
  return files.map((file) => {
    const [r, second] = report.testResults.filter((x) => nameOf(x) === file);
    if (!r) return { file, broken: 'Vitest did not run this file', tests: [] };
    // One result per Vitest project: taking either could hide a failure in the other.
    if (second) return { file, broken: 'it runs in more than one Vitest project', tests: [] };
    const tests = (r.assertionResults ?? []).map((t) => ({ name: t.fullName, status: t.status, message: firstLine(t.failureMessages?.[0], 2000) }));
    // Failed without a single failed test: the file did not load, or a hook threw.
    const broken = r.status === 'failed' && !tests.some((t) => t.status === 'failed') ? firstLine(r.message) || 'failed before any test' : null;
    return { file, broken, tests };
  });
}

/**
 * Did a test fail because an expectation did not hold? Chai and node:assert name
 * their error AssertionError. Snapshots and DOM matchers throw a plain Error, and
 * so does Vitest for `.resolves`, `.rejects` and `expect.poll`. `toThrow` wraps
 * the crash of a missing function in an AssertionError; that stays a crash.
 */
const atAssertion = (message) => !/\bis not a (?:function|constructor)\b/.test(message)
  && /^(?:\w*AssertionError\b|Error: (?:Snapshot |expect\(|expected |promise (?:rejected|resolved) ))/.test(message);

/**
 * Compare both sides, file by file. Each named file has to prove its worth: one
 * good file must not hide another that catches nothing. The test file is the same
 * on both sides, so its tests come in the same order; a name alone may occur twice.
 *
 * @param {ReturnType<typeof readSide>} base
 * @param {ReturnType<typeof readSide>} head
 */
export function judge(base, head) {
  const files = head.map((h, i) => {
    const b = base[i];
    const seen = new Map();
    const pairs = h.tests.map((t) => {
      const nth = seen.get(t.name) ?? 0;
      seen.set(t.name, nth + 1);
      return { name: t.name, head: t, base: b.tests.filter((x) => x.name === t.name)[nth] };
    });
    const passed = pairs.filter((p) => p.head.status === 'passed');
    const failedOnBase = passed.filter((p) => p.base?.status === 'failed').map((p) => ({ name: p.name, message: p.base.message }));
    const proving = failedOnBase.filter((t) => atAssertion(t.message));
    const crashedOnBase = failedOnBase.filter((t) => !atAssertion(t.message));
    const greenOnBoth = passed.filter((p) => p.base?.status === 'passed').map((p) => p.name);
    const missedOnBase = passed.filter((p) => p.base?.status !== 'passed' && p.base?.status !== 'failed');
    const failedOnHead = pairs.filter((p) => p.head.status === 'failed').map((p) => ({ name: p.name, message: p.head.message }));
    let verdict = 'proven';
    let reason = 'fails on the base commit and passes on the head commit';
    if (h.broken) [verdict, reason] = ['not-measurable', `no result on the head commit: ${h.broken}`];
    else if (failedOnHead.length > 0) [verdict, reason] = ['not-measurable', 'a test fails on the head commit, because of the fix or because the clone lacks a file git ignores'];
    else if (passed.length === 0) [verdict, reason] = ['not-measurable', 'no test ran on the head commit'];
    else if (b.broken) [verdict, reason] = ['not-measurable', `no result on the base commit, so no expectation was reached there: ${b.broken}`];
    else if (proving.length === 0 && crashedOnBase.length > 0) [verdict, reason] = ['not-measurable', 'fails on the base commit, but at no expectation; it may only miss something the fix adds'];
    else if (proving.length === 0 && missedOnBase.length > 0) [verdict, reason] = ['not-measurable', `did not run on the base commit: ${missedOnBase[0].name}`];
    else if (proving.length === 0) [verdict, reason] = ['not-proven', 'no test fails on the base commit'];
    return { file: h.file, verdict, reason, proving, crashedOnBase, greenOnBoth, failedOnHead };
  });
  const verdict = ['not-proven', 'not-measurable'].find((v) => files.some((f) => f.verdict === v)) ?? 'proven';
  return { verdict, files };
}

/** The environment without git's repository variables: they outrank `-C` and would point into another repository. */
function childEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|PREFIX|COMMON_DIR|OBJECT_DIRECTORY)$/.test(name)));
}

function git(cwd, args) {
  // No hooks: a post-checkout hook of the project would run in a clone that lives for a minute.
  // No maintenance either: it runs on in the background and would write while the clone is removed.
  const r = spawnSync('git', ['-C', cwd, '-c', `core.hooksPath=${os.devNull}`, '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, env: childEnv() });
  return { ok: r.status === 0, out: (r.stdout ?? '').replace(/\r?\n$/, ''), err: firstLine(r.stderr || r.error?.message) };
}

function commitOf(repo, ref) {
  const r = git(repo, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  if (!r.ok) throw new UsageError(`no commit '${ref}'`);
  return r.out;
}

/** Run the tests on one commit's code in a throwaway clone and return Vitest's report. */
function runSide({ repo, parent, name, sha, headSha, files, extra }) {
  const tree = path.join(parent, name);
  const report = path.join(parent, `${name}.json`);
  const link = path.join(tree, 'node_modules');
  // A clone, not a work tree: that one shares refs and config with the repository, and an aborted run
  // would leave it registered there. `--shared` copies no objects.
  for (const [cwd, args] of [
    [parent, ['clone', '--quiet', '--shared', '--no-checkout', '--template=', '--origin', 'origin', repo, tree]],
    [tree, ['remote', 'remove', 'origin']],
    [tree, ['checkout', '--quiet', '--detach', sha]],
  ]) {
    const made = git(cwd, args);
    if (!made.ok) throw new NotMeasurable(`cannot create a clone: ${made.err}`);
  }
  try {
    if (sha !== headSha) {
      const taken = git(tree, ['checkout', '--quiet', headSha, '--', ...files, ...extra]);
      if (!taken.ok) throw new UsageError(`cannot take the files from the head commit: ${taken.err}`);
    }
    // Committed, because a test may ask for a clean status, and on both sides, because one may read the
    // last commit: a difference that is not the fix must not make a test fail on the base alone.
    const kept = git(tree, ['-c', 'user.name=prove-regression', '-c', 'user.email=prove-regression@example.org', '-c', 'commit.gpgSign=false',
      'commit', '--quiet', '--allow-empty', '--message', 'test: take the test files from the head commit']);
    if (!kept.ok) throw new NotMeasurable(`cannot commit in the clone: ${kept.err}`);
    if (existsSync(link)) throw new NotMeasurable('node_modules is part of the commit');
    // `node_modules/` in .gitignore matches a folder, not this link; a test may ask for a clean status.
    mkdirSync(path.join(tree, '.git', 'info'), { recursive: true });
    writeFileSync(path.join(tree, '.git', 'info', 'exclude'), 'node_modules\n');
    symlinkSync(path.join(repo, 'node_modules'), link, 'junction');
    const run = spawnSync(process.execPath, [
      path.join(link, 'vitest', 'vitest.mjs'), 'run', '--reporter=json', `--outputFile=${report}`, ...files,
    ], { cwd: tree, encoding: 'utf8', timeout: RUN_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, env: childEnv() });
    if (run.error?.code === 'ETIMEDOUT') throw new NotMeasurable(`the tests on ${name} ran longer than ${RUN_TIMEOUT_MS / 60_000} minutes`);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(report, 'utf8'));
    } catch {
      throw new NotMeasurable(`the tests on ${name} wrote no report: ${firstLine(run.stderr) || `exit ${run.status ?? run.signal}`}`);
    }
    const side = readSide(parsed, realpathSync(tree), files);
    if (run.status !== 0 && parsed.testResults.every((r) => r.status === 'passed')) {
      throw new NotMeasurable(`Vitest ended with ${run.status ?? run.signal} on ${name} although every test passed: ${firstLine(run.stderr)}`);
    }
    return side;
  } finally {
    // The link first: only then can removing the clone never reach the real node_modules.
    try {
      unlinkSync(link);
    } catch (error) {
      if (error.code !== 'ENOENT') console.error(`cannot remove ${link}: ${error.message}`);
    }
  }
}

/**
 * @param {{ repo: string, base: string, head?: string, files: string[], extra?: string[] }} opts
 *   paths relative to the repository root
 */
export function proveRegression({ repo, base, head = 'HEAD', files, extra = [] }) {
  const baseSha = commitOf(repo, base);
  const headSha = commitOf(repo, head);
  if (baseSha === headSha) throw new UsageError('--base and --head are the same commit');
  for (const file of files) {
    if (!git(repo, ['cat-file', '-e', `${headSha}:${file}`]).ok) throw new UsageError(`'${file}' is not in the head commit; commit the test first`);
  }
  if (!existsSync(path.join(repo, 'node_modules', 'vitest', 'vitest.mjs'))) {
    throw new NotMeasurable('no Vitest in node_modules of the repository root; install the dependencies first');
  }
  // A test's snapshots belong to it: with the old ones it would pass on the old code.
  const snapshots = files.map((file) => path.posix.join(path.posix.dirname(file), '__snapshots__', `${path.posix.basename(file)}.snap`))
    .filter((file) => git(repo, ['cat-file', '-e', `${headSha}:${file}`]).ok);
  const parent = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'so-prove-')));
  try {
    const side = (name, sha) => runSide({ repo, parent, name, sha, headSha, files, extra: [...extra, ...snapshots] });
    return { base: baseSha, head: headSha, ...judge(side('base', baseSha), side('head', headSha)) };
  } finally {
    rmSync(parent, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function format(result) {
  const label = (verdict) => verdict.toUpperCase().replace('-', ' ');
  const list = (title, entries) => (entries.length === 0 ? [] : [
    `  ${title} (${entries.length}):`,
    ...entries.slice(0, LIST_LIMIT).map((e) => `    ${e.name ?? e}${e.message ? `\n      ${firstLine(e.message)}` : ''}`),
    ...(entries.length > LIST_LIMIT ? [`    … ${entries.length - LIST_LIMIT} more, see --json`] : []),
  ]);
  return [
    `${label(result.verdict)}: base ${result.base.slice(0, 12)}, head ${result.head.slice(0, 12)}`,
    ...result.files.flatMap((f) => [
      `${f.file}: ${label(f.verdict)}, ${f.reason}`,
      ...list('Fail on base, pass on head', f.proving),
      ...list('Crash on base, pass on head', f.crashedOnBase),
      ...list('Pass on both, so they say nothing about the fix', f.greenOnBoth),
      ...list('Fail on head', f.failedOnHead),
    ]),
  ].join('\n');
}

function main() {
  let json = false;
  try {
    let parsed;
    try {
      parsed = parseArgs({
        allowPositionals: true,
        options: {
          base: { type: 'string' }, head: { type: 'string' }, with: { type: 'string', multiple: true },
          json: { type: 'boolean' }, help: { type: 'boolean' },
        },
      });
    } catch (error) {
      throw new UsageError(error.message);
    }
    const { values, positionals } = parsed;
    if (values.help) {
      writeStdoutLineSync(USAGE);
      return 0;
    }
    json = values.json === true;
    if (!values.base) throw new UsageError('--base is missing');
    if (positionals.length === 0) throw new UsageError('no test file named');
    const top = git(process.cwd(), ['rev-parse', '--show-toplevel']);
    if (!top.ok) throw new UsageError('not inside a git repository');
    const repo = realpathSync(top.out);
    const cwd = realpathSync(process.cwd());
    const inRepo = (file) => {
      const rel = path.relative(repo, path.resolve(cwd, file)).split(path.sep).join('/');
      if (rel === '' || rel.startsWith('../') || path.isAbsolute(rel)) throw new UsageError(`'${file}' is outside the repository`);
      return rel;
    };
    const result = proveRegression({
      repo, base: values.base, head: values.head, files: positionals.map(inRepo), extra: (values.with ?? []).map(inRepo),
    });
    writeStdoutLineSync(json ? JSON.stringify(result, null, 2) : format(result));
    return { proven: 0, 'not-proven': 1, 'not-measurable': 3 }[result.verdict];
  } catch (error) {
    // Exit 1 is a verdict on the test, so an error of this script must not end with it.
    if (!(error instanceof UsageError) && !(error instanceof NotMeasurable)) console.error(error.stack);
    if (json) writeStdoutLineSync(JSON.stringify({ verdict: error instanceof UsageError ? 'usage' : 'not-measurable', reason: error.message }));
    console.error(error instanceof UsageError ? `${error.message}\n\n${USAGE}` : `NOT MEASURABLE: ${error.message}`);
    return error instanceof UsageError ? 2 : 3;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main();
