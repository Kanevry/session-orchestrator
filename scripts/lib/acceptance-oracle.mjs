/**
 * acceptance-oracle.mjs — is a green acceptance check able to turn red? (#2519)
 *
 * `acceptance-contract.mjs verify` accepts a passing check as evidence only when
 * the same check fails once the state it guards is broken. The contract names
 * that state in `check.broken` (`state` in words, `edits` that create it). A
 * check such as `true` stays green and proves nothing; `verify` says so.
 *
 * The broken state is created in a disposable copy, never in the checkout:
 * sessions may load their hooks from it. The copy holds what git would show (the
 * tracked and untracked files as they are on disk) with the same HEAD, plus a
 * link to `node_modules`. The check runs twice, in a broken and in an unbroken
 * copy of the same moment, so a check that is red in every copy is not mistaken
 * for one that found the broken state. A run that was killed or cut off gave no
 * answer and never counts as red.
 *
 * Ceilings (BV-004), each ends as "unproven", never as "proven":
 * - Files git ignores are not copied (build output, `.env*`), apart from
 *   `node_modules` beside the repository root and the contract's root. Revisit
 *   when a real contract checks build output.
 * - A check that names the checkout by absolute path never sees the copy.
 *
 * Two more limits: the copy of a killed `verify` stays in the temp directory, and
 * the copy protects the checkout from the edits, not from the check. A check that
 * writes through `node_modules` or an absolute link does so here as it did when
 * it ran in the checkout.
 */

import {
  constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { runReason } from './acceptance-contract.mjs';
import { spawnNativeSync } from './native-command.mjs';

const MAX_LIST_BYTES = 64 * 1024 * 1024;

function git(cwd, args, env) {
  const r = spawnNativeSync('git', args, { cwd, encoding: 'utf8', env, maxBuffer: MAX_LIST_BYTES });
  if (r.status !== 0) throw new Error(`git ${args[0]}: ${String(r.stderr || r.error?.message || '').trim().split('\n').at(-1)}`);
  return r.stdout;
}

/**
 * Copy the work tree that holds `repoRoot` twice into a new private temp directory.
 * The second copy is taken from the first, so a parallel session that edits the
 * checkout meanwhile cannot make the two differ.
 * @returns {{dir: string, broken: string, plain: string}} the temp directory and the two counterparts of `repoRoot`
 */
function copyTwice(repoRoot, env) {
  const top = git(repoRoot, ['rev-parse', '--show-toplevel'], env).replace(/\r?\n$/, '');
  const prefix = git(repoRoot, ['rev-parse', '--show-prefix'], env).replace(/\r?\n$/, '');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'so-oracle-')));
  try {
    const tree = join(dir, 'tree');
    // Same HEAD without copying objects. No template: no git hook runs in the copy.
    git(dir, ['clone', '-q', '--shared', '--no-checkout', '--template=', '--origin', 'origin', top, tree], env);
    git(tree, ['remote', 'remove', 'origin'], env);
    // A Set: an unmerged path is listed once per stage.
    for (const rel of new Set(git(top, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], env).split('\0'))) {
      if (!rel) continue;
      const from = join(top, rel);
      const stat = lstatSync(from, { throwIfNoEntry: false });
      if (!stat || stat.isDirectory()) continue; // deleted on disk, or a submodule
      const to = join(tree, rel);
      mkdirSync(dirname(to), { recursive: true });
      if (stat.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
      else if (stat.isFile()) copyFileSync(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
    }
    if (spawnNativeSync('git', ['rev-parse', '-q', '--verify', 'HEAD'], { cwd: tree, env }).status === 0) {
      git(tree, ['read-tree', 'HEAD'], env); // the index `clone --no-checkout` leaves empty
    }
    // `node_modules/` in .gitignore matches a directory, not the link made below.
    mkdirSync(join(tree, '.git', 'info'), { recursive: true });
    writeFileSync(join(tree, '.git', 'info', 'exclude'), 'node_modules\n');
    const root = join(tree, prefix);
    for (const [from, to] of [[join(top, 'node_modules'), join(tree, 'node_modules')], [join(repoRoot, 'node_modules'), join(root, 'node_modules')]]) {
      if (existsSync(from) && !lstatSync(to, { throwIfNoEntry: false })) symlinkSync(realpathSync(from), to, 'junction');
    }
    const second = join(dir, 'plain');
    cpSync(tree, second, { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    return { dir, broken: root, plain: join(second, relative(tree, root)) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Create the broken state. False when an edit finds nothing to change: the
 * state the contract names was then never created.
 */
function applyEdits(root, dir, edits) {
  for (const edit of edits) {
    const target = resolve(root, edit.path);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    // A link in the tree (node_modules, or a tracked one) must not lead the write out of the copy.
    if (!stat?.isFile() || !realpathSync(target).startsWith(dir + sep)) return false;
    if (edit.remove) {
      unlinkSync(target);
      continue;
    }
    // One character per byte: every byte the edit does not name stays as it was.
    const bytes = (s) => Buffer.from(s, 'utf8').toString('latin1');
    const text = readFileSync(target, 'latin1');
    if (!text.includes(bytes(edit.find))) return false;
    writeFileSync(target, text.split(bytes(edit.find)).join(bytes(edit.replace)), 'latin1');
  }
  return true;
}

/**
 * Why a run in a copy gave no answer, or null. Being killed or cut off is none:
 * the exit code is then a stand-in. Codes 129 to 159 are how a shell or npm
 * reports that the program below it was killed.
 */
function noAnswer(r) {
  const killed = r.exitSignal || (r.exitCode > 128 && r.exitCode < 160);
  return runReason(r) ?? (killed ? 'signal' : r.overflow ? 'overflow' : null);
}

/**
 * Does this check, which just passed in the checkout, fail on its broken state?
 * @param {{argv: string[]}} check
 * @param {{state: string, edits: object[]}|null} broken from `brokenStateOf`
 * @param {{repoRoot: string, env: object, run: (cwd: string) => Promise<object>}} deps `run` runs the check in `cwd`; its result carries `exitSignal` and `overflow`
 * @returns {Promise<{proven: boolean, reason: null|string, detail?: string}>} reasons: docs/reference/loop-and-monitor-routing.md
 */
export async function probeOracle(check, broken, { repoRoot, env, run }) {
  const unproven = (reason, detail) => ({ proven: false, reason, ...(detail ? { detail } : {}) });
  if (!broken) return unproven('no-broken-state');
  const roots = [repoRoot, realpathSync(repoRoot)];
  if (check.argv.some((a) => roots.some((r) => a.includes(r)))) return unproven('absolute-path');

  let copy;
  try {
    copy = copyTwice(repoRoot, env);
    if (!applyEdits(copy.broken, copy.dir, broken.edits)) return unproven('edit-not-applicable');
    const red = await run(copy.broken);
    const redReason = noAnswer(red);
    if (redReason) return unproven(`probe-${redReason}`);
    if (red.exitCode === 0) return unproven('stayed-green');
    const green = await run(copy.plain);
    const greenReason = noAnswer(green);
    if (greenReason) return unproven(`probe-${greenReason}`);
    return green.exitCode === 0 ? { proven: true, reason: null } : unproven('red-without-edits');
  } catch (error) {
    return unproven('no-copy', error.message);
  } finally {
    if (copy) rmSync(copy.dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
