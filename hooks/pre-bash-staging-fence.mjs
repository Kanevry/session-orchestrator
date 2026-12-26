#!/usr/bin/env node
/**
 * pre-bash-staging-fence.mjs — PreToolUse work-tree recorder (#1659).
 * The historical name keeps hook registrations and profile settings stable.
 *
 * G1 accepts Bash and Monitor. G2 requires a non-empty command string.
 * recordWorkTrees emits orchestrator.session.work_tree before git commits
 * for coordinators and wave agents alike. The hook always allows the call,
 * including on recorder errors. It writes no staging intents.
 *
 * Fence-Schreibpfad entfernt (#2480): G4 las eine Umgebungsvariable, die kein Prozess setzt; ein Umschalten auf Payload-agent_id hätte einen Commit-Blocker ohne Eigen-Erkennung und ohne Aufräumen eingeschaltet.
 */

import { isShellCommandTool, readStdin, emitAllow } from '../scripts/lib/io.mjs';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { shouldRunHook } from './_lib/profile-gate.mjs';
import { isMainModule } from '../scripts/lib/is-main-module.mjs';
import { execFileSync } from '../scripts/lib/native-command.mjs';
import { hookProgram } from '../scripts/lib/program-lookup.mjs';

/** git GLOBAL flags (before the subcommand) that consume the NEXT token. */
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env',
]);

// ---------------------------------------------------------------------------
// Work-tree recorder (#1659)
// ---------------------------------------------------------------------------

/**
 * Cheap pre-filter for the work-tree recorder. A bounded lookahead skipped
 * `git -C <long path> -c … commit` (#1670 item 6). Only a hit pays for the
 * tokenizer and a git spawn. False positives (`echo "git commit"`) resolve to
 * no commit statement and record nothing.
 *
 * @param {string} command
 * @returns {boolean}
 */
function mayCommit(command) {
  return /\bcommit\b/.test(command) && /\bgit\b/.test(command);
}

/** Timeout for the one `git rev-parse` per commit tree (hook budget is 5 s). */
const RECORDER_GIT_TIMEOUT_MS = 2000;

/** Directory-changing verbs whose effect the walker does not model (#1659). */
const DIR_UNKNOWN_VERBS = new Set(['pushd', 'popd', 'chdir']);
/** Builtins that change the directory when invoked as `builtin <name>` (#1659). */
const DIR_CHANGE_BUILTINS = new Set(['cd', 'pushd', 'popd', 'chdir']);

/**
 * Expand a `cd`/`-C` operand against the current directory. Returns null when
 * the operand cannot be resolved without a shell (`$VAR`, `~user`, `-`), so
 * the caller records nothing rather than a guessed tree.
 *
 * @param {string} base - absolute current directory
 * @param {string} operand
 * @returns {string|null}
 */
function resolveDirOperand(base, operand) {
  if (operand === '~') return os.homedir();
  if (operand.startsWith('~/')) return path.join(os.homedir(), operand.slice(2));
  if (operand === '-' || operand.startsWith('~') || operand.includes('$') || operand.includes('`')) return null;
  return path.resolve(base, operand);
}

/**
 * Effective directories of every `git commit` statement in a command.
 *
 * Walks the chain segments in order, tracking the directory the shell would be
 * in: a `cd <dir>` statement moves it (relative to the previous one), and each
 * `-C <dir>` global flag of the commit statement composes on top, as git does.
 * A `cd` whose operand is unresolvable (`cd "$WT"`) makes the directory
 * UNKNOWN for the rest of the command — later commits are not recorded rather
 * than misattributed to the launch tree. So does any directory change the
 * walker does not model (`pushd`, `popd`, `chdir`, `builtin cd`).
 *
 * NAMED CEILINGS (BV-004): subshell scope is not modelled — `(cd x && git
 * commit); git commit` attributes the second commit to `x` too; a commit nested
 * in `bash -c "…"` is not recorded. REVISIT if a session's commits are found
 * missing from `orchestrator.session.work_tree` for one of these shapes.
 *
 * @param {string} command
 * @param {string} startDir - absolute directory the command starts in
 * @param {{ tokenizeCommand: Function, splitChainSegments: Function,
 *           resolveSegmentVerb: Function }} lib
 * @returns {string[]} distinct absolute directories
 */
function commitDirs(command, startDir, lib) {
  const out = new Set();
  let cwd = startDir;
  const tokens = lib.tokenizeCommand(command);
  // No paren stripping here: since #1667 the shared tokenizer turns subshell
  // parens into statement breaks and appends `$( )`/backtick bodies as their
  // own statements. A hand strip on top only ever changed `((git commit))`
  // — arithmetic, not a commit — into a recorded commit (#1670).
  //
  // Those hoisted bodies sit AFTER every outer statement, behind the first
  // `operator: 'substitution'` separator, so walking them in stream order would
  // judge `cd sub && echo $(git commit); cd ../other` against `other`. Walk the
  // outer statements first; the bodies then run in the start directory only
  // when no outer statement moved it, and in an UNKNOWN directory otherwise
  // (not recorded rather than misattributed).
  const cut = tokens.findIndex((t) => t.operator === 'substitution');
  const outer = cut < 0 ? tokens : tokens.slice(0, cut);
  const hoistedSegments = cut < 0 ? [] : lib.splitChainSegments(tokens.slice(cut));
  const outerSegments = lib.splitChainSegments(outer);
  let moved = false;
  const segments = [...outerSegments, null, ...hoistedSegments];
  for (const segment of segments) {
    if (segment === null) {
      // Boundary between the outer statements and the hoisted bodies.
      cwd = moved ? null : startDir;
      continue;
    }
    if (segment.length === 0) continue;
    const { verb, index } = lib.resolveSegmentVerb(segment);
    if (index < 0) continue;

    // A directory change the walker does not model (`pushd`, `popd`, zsh's
    // `chdir`, `builtin cd …`) makes the directory UNKNOWN, like an
    // unresolvable `cd` operand — never misattributed to the old tree (#1659).
    if (!segment[index].quoted && (DIR_UNKNOWN_VERBS.has(verb)
      || (verb === 'builtin' && index + 1 < segment.length && DIR_CHANGE_BUILTINS.has(segment[index + 1].text)))) {
      cwd = null;
      moved = true;
      continue;
    }

    if (verb === 'cd' && !segment[index].quoted) {
      moved = true;
      if (cwd === null) continue;
      let operand = null;
      for (let j = index + 1; j < segment.length; j++) {
        const t = segment[j];
        if (!t.quoted && t.text.startsWith('-') && t.text !== '-') continue; // -P / -L
        operand = t.text;
        break;
      }
      cwd = operand === null ? os.homedir() : resolveDirOperand(cwd, operand);
      continue;
    }

    if (verb !== 'git' || cwd === null) continue;
    let dir = cwd;
    let i = index + 1;
    while (i < segment.length) {
      const tok = segment[i];
      if (tok.quoted || !tok.text.startsWith('-') || tok.text === '-') break;
      if (GIT_GLOBAL_VALUE_FLAGS.has(tok.text)) {
        if (tok.text === '-C' && i + 1 < segment.length && dir !== null) {
          dir = resolveDirOperand(dir, segment[i + 1].text);
        }
        i += 2;
        continue;
      }
      i += 1;
    }
    if (i < segment.length && !segment[i].quoted && segment[i].text === 'commit' && dir !== null) {
      out.add(dir);
    }
  }
  return [...out];
}

/**
 * Record `(tree, start_ref)` for every tree a `git commit` in this command
 * targets, as an `orchestrator.session.work_tree` event (#1659).
 *
 * Runs for coordinators and wave agents alike. Recording is best-effort
 * and leaves the allow decision unchanged. The reader dedupes (first record
 * per tree wins), so no ledger read happens on this path.
 *
 * Cost on a command without a commit: one or two linear word tests.
 *
 * Ceiling (BV-004, #1670 item 4): the record is written BEFORE the commit runs,
 * because this is a PreToolUse hook. When a sibling guard or a pre-commit hook
 * then refuses the commit, the session owns a recorded tree with no commit of
 * its own. The reader (`session-commit-files.mjs`) diffs `start_ref..HEAD`
 * inside the tree: that is empty only while HEAD there stays at start_ref. Any
 * later HEAD move in that tree (a foreign commit, pull, rebase, switch) is then
 * attributed to this session, the same over-report plan-verification.md
 * § Multi-tree tells /close to check against the tree's reflog. Closing it would
 * need a PostToolUse confirmation step, a new hook surface. Revisit when a
 * consumer treats a recorded tree as proof that the session committed there.
 *
 * @param {object} input - the hook payload
 * @param {string} command
 * @returns {Promise<void>}
 */
async function recordWorkTrees(input, command) {
  try {
    if (!mayCommit(command)) return;
    const sessionId = typeof input?.session_id === 'string' ? input.session_id.trim() : '';
    if (sessionId === '') return;
    const payloadCwd = typeof input?.cwd === 'string' ? input.cwd.trim() : '';
    const startDir = path.isAbsolute(payloadCwd) ? payloadCwd : process.cwd();

    const lib = await import('../scripts/lib/command-blocker.mjs');
    // #2032: a line past the size bound is not split; no tree is recorded.
    if (lib.oversizedCommand(command) !== null) return;
    const dirs = commitDirs(command, startDir, lib);
    if (dirs.length === 0) return;

    const pairs = new Map();
    for (const dir of dirs) {
      let lines;
      try {
        lines = execFileSync(hookProgram('git', dir), ['-C', dir, 'rev-parse', '--show-toplevel', 'HEAD'], {
          encoding: 'utf8',
          timeout: RECORDER_GIT_TIMEOUT_MS,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).split('\n');
      } catch {
        continue; // not a repo, dir gone, or unborn HEAD — nothing to anchor on
      }
      const top = (lines[0] || '').trim();
      const head = (lines[1] || '').trim();
      if (top === '' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head)) continue;
      let tree = top;
      try { tree = realpathSync(top); } catch { /* keep git's spelling */ }
      if (!pairs.has(tree)) pairs.set(tree, head);
    }
    if (pairs.size === 0) return;

    const { emitEvent } = await import('../scripts/lib/events.mjs');
    const { SESSION_WORK_TREE_EVENT } = await import('../scripts/lib/events-schema.mjs');
    for (const [tree, startRef] of pairs) {
      try {
        await emitEvent(SESSION_WORK_TREE_EVENT, {
          session_id: sessionId,
          tree,
          start_ref: startRef,
        });
      } catch (err) {
        process.stderr.write(
          `⚠ pre-bash-staging-fence: work-tree record not written — ${err?.message || err}\n`,
        );
      }
    }
  } catch (err) {
    process.stderr.write(
      `⚠ pre-bash-staging-fence: work-tree recorder failed — ${err?.message || err}\n`,
    );
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const input = await readStdin();
  if (!input) return emitAllow();

  // G1 — Bash and Monitor are gated.
  if (!isShellCommandTool(input.tool_name)) return emitAllow();

  // G2 — command must be a non-empty string.
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || command.length === 0) return emitAllow();

  // #1659 — record (tree, start_ref) before any `git commit`, in every session
  // context. Side effect only: it cannot change the decision below.
  await recordWorkTrees(input, command);
  return emitAllow();
}

// Entry guard (#1393): run only as the node script the harness execs — a bare
// `import()` must run no handler and must not exit the importing process.
if (isMainModule(import.meta.url)) runHook();

/** The entry body; `hooks/dispatch.mjs` calls it without the guard above. */
export async function runHook() {
  if (!shouldRunHook('pre-bash-staging-fence')) process.exit(0);

  // Internal errors must never block the shell call (#1679 point 3).
  return main().catch((e) => {
    process.stderr.write(
      `⚠ pre-bash-staging-fence: internal error — ${e?.message || e}\n`,
    );
    process.exit(0);
  });
}
