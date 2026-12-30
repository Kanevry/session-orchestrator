#!/usr/bin/env node
/** Acceptance contract (#2312): approved criteria as a versioned file, and the `/goal` line that runs until they pass. */
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CONTRACT_DIR,
  EXIT,
  approvalProblems,
  approvalState,
  approveContract,
  brokenStateOf,
  checkBudgetSeconds,
  checkPaths,
  checkTimeoutSeconds,
  criteriaWithoutBrokenState,
  FOREGROUND_BUDGET_S,
  GATE_CHECK,
  draftContract,
  gateArgv,
  goalFileName,
  goalLine,
  goalRecord,
  isDraftedWiringCheck,
  isCommitSha,
  isValidContractId,
  parseVersionFileName,
  refusedRecord,
  resultFileName,
  resultLines,
  reviewHash,
  reviseContract,
  sourceCriteriaOf,
  sourceDrift,
  sourceRelPath,
  verifyContract,
  verifyRecord,
  versionFileName,
  versionLabel,
  wiringSearchWithoutGrep,
} from './lib/acceptance-contract.mjs';
import { probeOracle } from './lib/acceptance-oracle.mjs';
import { writeJsonAtomicSync } from './lib/io.mjs';
import { resolveLedgerRoot } from './lib/ledger-path.mjs';
import { resolveNativeCommand, spawnNativeSync } from './lib/native-command.mjs';
import { dotGitAncestor, verifiedMainCheckout } from './lib/platform.mjs';
import { spawnInGroup } from './lib/process-group.mjs';

const HELP = `Usage: node scripts/acceptance-contract.mjs <verb> --id <id> [options]

Turn approved acceptance criteria into an acceptance contract, a versioned file
under ${CONTRACT_DIR}/<id>/vNNN.json, and print the /goal line that keeps a
session working until every required criterion passes (LM-008). The line is
printed, never started. Commit the file: its check commands are executable
configuration and go through review. /goal ending is not proof: run verify
yourself afterwards; only its exit 0 counts.

Verbs:
  draft   --from <MVP.md|prd.md>   Write v001 from the MVP.md "MVP Scope (IN)" items
                                   (MVP-NNN) or the PRD "3. Acceptance Criteria"
                                   gherkin blocks (<area>-<n>; without that section the
                                   "5.A Acceptance Criteria (EARS)" bullets) plus its "Wiring" rows
                                   (wiring-<piece>). A wiring row starts as required with
                                   check grep -nF -e <anchor> -- <file> (10 s); one without
                                   anchor, with a path outside the repo or with its own
                                   check: stays unset. Wiring rows without an MVP item or
                                   gherkin block are refused. Every other criterion starts at
                                   level "unset": set required/optional, and give each
                                   required criterion check.argv (run without a shell)
                                   or external.issue (its [Abnahme] issue; "pending" until
                                   that issue exists), then approve. Beside check.argv,
                                   check.broken names the state the check must catch:
                                   {"state": "<in words>", "edits": [{"path", "find",
                                   "replace"} or {"path", "remove": true}]}; find is
                                   replaced everywhere in the file. A wiring grep has one
                                   already (the file without its anchor). A built-in required
                                   GATES criterion runs the project's full quality gate
                                   with its Session Config (check.gate "full-gate").
                                   The source must lie inside the repository: copy a PRD
                                   from elsewhere in first.
  approve --by <role> --evidence <ref> [--expect <review>]
                                   Record the approval of the latest (or --rev) file.
                                   Refuses an unset level, a required criterion without
                                   check or external, a pending external issue, criteria
                                   that no longer match the source, an already approved
                                   version, and (with --expect) a file whose review hash
                                   differs from the one the approver saw in status.
                                   The tool records the approval and the repo HEAD
                                   (approval.commit); it cannot authenticate it. A check path
                                   that is untracked or has uncommitted changes is named in a
                                   warning on stderr: verify will mark it. So is a
                                   required check without check.broken.
  revise                           Copy the latest version to the next one, unapproved.
                                   An approved file is never rewritten.
  verify                           Run every required check without a shell and print one
                                   line per criterion plus the summary line
                                   "ACCEPTANCE <id> vNNN <sha8>: ... verdict <MET|NOT-MET|UNPROVEN|EXTERNAL-PENDING>".
                                   A passing argv check then runs twice more in a temporary
                                   copy of the work tree, with and without its broken state.
                                   Only a check that turns red on that state alone is PASS;
                                   any other is UNPROVEN with oracle=<reason>. Files git
                                   ignores are missing in the copy, except node_modules.
                                   A check line ends in changed-since-approval when a path in
                                   its argv that was in approval.commit changed since,
                                   added-since-approval when a path that was not in that commit
                                   exists now, or paths-not-measurable when that cannot be told;
                                   the verdict stays the same. A drafted wiring grep is never
                                   marked: its file is meant to change. A "note:" line names each
                                   criterion that no longer matches the source, or says that the
                                   source is not readable; the verdict stays the same. Every run, a refused one too,
                                   replaces vNNN.verify.json (per-criterion result, no check
                                   output): beside the contract, or in the main checkout when
                                   verify runs in a linked worktree.
  goal-line                        Print the /goal line for the approved version and record
                                   when it was issued in vNNN.goal.json, beside vNNN.verify.json.
  status                           Show versions, approval, hash and review hash prefixes,
                                   drift against the source, and what blocks approval.

Options:
  --id <id>          Contract id: lower-case letters, digits, hyphens
  --rev <n>          A specific contract version instead of the latest
  --repo-root <dir>  Repository root (default: cwd)
  --json             Machine-readable output
  --help, --version  Help, plugin version

Exit codes:
  0  done; for verify: verdict MET
  1  bad arguments, or an acceptance contract that fails validation
  2  I/O error (unreadable file, broken JSON)
  3  verify: NOT-MET (a required check failed, timed out or did not start)
  4  verify: EXTERNAL-PENDING (all checks pass, external criteria open)
  5  verify/goal-line: version not approved, or changed after approval
  6  verify: UNPROVEN (all checks pass, but at least one was not seen red on a broken state,
     or the full gate ran no real command)

Example:
  node scripts/acceptance-contract.mjs draft --id login --from MVP.md
  node scripts/acceptance-contract.mjs approve --id login --by owner --evidence "queue:#123"
  node scripts/acceptance-contract.mjs goal-line --id login
`;

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERBS = new Set(['draft', 'approve', 'revise', 'verify', 'goal-line', 'status']);

class CliError extends Error {
  constructor(message, code = EXIT.INPUT, extra = {}) {
    super(message);
    this.code = code;
    Object.assign(this, extra);
  }
}

function parse(argv) {
  try {
    return parseOptions(argv);
  } catch (error) {
    throw new CliError(error.message, EXIT.INPUT);
  }
}

function parseOptions(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      id: { type: 'string' },
      from: { type: 'string' },
      by: { type: 'string' },
      evidence: { type: 'string' },
      expect: { type: 'string' },
      rev: { type: 'string' },
      'repo-root': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
      version: { type: 'boolean' },
    },
    allowPositionals: true,
  });
  return { values, positionals };
}

function contractDir(repoRoot, id) {
  return join(repoRoot, CONTRACT_DIR, id);
}

function listVersions(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map(parseVersionFileName).filter((v) => v !== null).sort((a, b) => a - b);
}

function readContract(repoRoot, id, wanted) {
  const dir = contractDir(repoRoot, id);
  const versions = listVersions(dir);
  if (versions.length === 0) throw new CliError(`no acceptance contract "${id}" under ${CONTRACT_DIR}/`);
  const version = wanted ?? versions.at(-1);
  if (!versions.includes(version)) throw new CliError(`acceptance contract "${id}" has no version ${version} (have ${versions.join(', ')})`);
  const path = join(dir, versionFileName(version));
  let contract;
  try {
    contract = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new CliError(`cannot read ${relative(repoRoot, path)}: ${error.message}`, EXIT.SYSTEM);
  }
  if (contract.version !== version || contract.id !== id) {
    throw new CliError(`${relative(repoRoot, path)} names id "${contract.id}" version ${contract.version}; the path says "${id}" version ${version}`);
  }
  return { contract, path, versions };
}

function writeNew(path, contract) {
  if (existsSync(path)) throw new CliError(`${path} exists; an existing version is never rewritten`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(contract, null, 2)}\n`, { flag: 'wx' });
}

function writeApproved(path, contract) {
  writeFileSync(path, `${JSON.stringify(contract, null, 2)}\n`);
}

/** POSIX single-quote a word for the printed /goal line (paths may hold `"`, `$` or spaces). */
function shellQuote(word) {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

function verifyCommandFor(repoRoot, id, version) {
  const script = join(PLUGIN_ROOT, 'scripts', 'acceptance-contract.mjs');
  return ['node', script, 'verify', '--id', id, '--rev', String(version), '--repo-root', repoRoot].map(shellQuote).join(' ');
}

/** The repo's Session Config as JSON for the GATES check, or the reason it could not be read. */
function sessionConfigJson(repoRoot) {
  const r = spawnNativeSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'parse-config.mjs')], { cwd: repoRoot, encoding: 'utf8' });
  if (r.status === 0 && r.stdout.trim()) return { config: r.stdout.trim() };
  return { error: `parse-config exit ${r.status}: ${String(r.stderr || r.error?.message || '').trim().split('\n').at(-1)}` };
}

/** The argv a check runs. An argv array runs without a shell; on Windows npm/npx resolve to their JS entry. */
function checkArgv(check, repoRoot) {
  if (check.gate === GATE_CHECK) {
    const { config, error } = sessionConfigJson(repoRoot);
    if (error) return { error };
    return { argv: gateArgv({ execPath: process.execPath, pluginRoot: PLUGIN_ROOT, config }) };
  }
  try {
    const { cmd, args } = resolveNativeCommand(check.argv[0], check.argv.slice(1), { cwd: repoRoot });
    return { argv: [cmd, ...args] };
  } catch (error) {
    // Only Windows looks the program up here; native Windows has no grep (#2468).
    const argv = error.code === 'ENOENT' ? wiringSearchWithoutGrep(check.argv) : null;
    return argv ? { argv } : { error: error.message };
  }
}

async function runCheck(check, timeoutMs, repoRoot, env = process.env) {
  const resolved = checkArgv(check, repoRoot);
  if (resolved.error) return { exitCode: 1, durationMs: 0, error: resolved.error };
  // spawnInGroup runs an argv array without a shell, as its own process group,
  // killed as a group on timeout (#1427).
  const r = await spawnInGroup(resolved.argv, { cwd: repoRoot, timeoutMs, env });
  return {
    exitCode: r.exitCode,
    durationMs: r.durationMs,
    timedOut: r.timedOut,
    exitSignal: r.exitSignal,
    overflow: r.overflow,
    // spawnInGroup also uses exit 1 for a launch failure. Only pid -1 proves the check never ran.
    error: r.error ?? (r.pid === -1 ? 'check could not start' : null),
    survivors: r.survivors,
    leftoverGroup: r.leftoverGroup,
    output: r.output,
    fullOutput: r.fullOutput, // `output` is a tail and may miss the gate's result line
  };
}

/** Today's criteria of the acceptance contract's source, or null when the source is gone or unreadable. */
function sourceCriteria(repoRoot, contract, includeIssue) {
  const path = contract.source?.path;
  if (typeof path !== 'string' || !path) return null;
  let text;
  try {
    text = readFileSync(resolve(repoRoot, path), 'utf8');
  } catch {
    return null;
  }
  return sourceCriteriaOf(text, contract.source.kind === 'prd' ? 'prd' : 'mvp', { includeIssue }).criteria;
}

/**
 * Every git child must answer for `cwd`: an ambient `GIT_DIR` (e.g. when run
 * from inside a git hook) outranks it, so head, ignore checks and diffs would
 * describe different repositories. Same rule as `scripts/lib/ledger-path.mjs`.
 */
function gitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
}

/** True when git would ignore `relPath` in `repoRoot`; null when git cannot tell (no repo). */
function gitIgnores(repoRoot, relPath) {
  const r = spawnNativeSync('git', ['check-ignore', '--no-index', '-q', relPath], { cwd: repoRoot, encoding: 'utf8', env: gitEnv() });
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  return null;
}

/** `git rev-parse HEAD` of `repoRoot`, or null (no repo, no commit yet). */
function gitHead(repoRoot) {
  const r = spawnNativeSync('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', env: gitEnv() });
  const sha = r.status === 0 ? String(r.stdout).trim() : '';
  return isCommitSha(sha) ? sha : null;
}

function git(repoRoot, args) {
  return spawnNativeSync('git', args, { cwd: repoRoot, encoding: 'utf8', env: gitEnv() });
}

/** One sentence per required check whose green result verify will not count (#2519). */
function oracleWarnings(contract) {
  return criteriaWithoutBrokenState(contract).map((id) => `${id}: check.broken names no broken state; verify will report it as UNPROVEN`);
}

/**
 * The check's path-like argv elements that git does not ignore, or the state
 * when there is nothing to compare: `none` (no path, or only ignored ones) or
 * `not-measurable` (git cannot answer).
 */
function reviewedPaths(check, repoRoot) {
  const paths = check?.gate === undefined ? checkPaths(check?.argv, repoRoot) : [];
  if (paths.length === 0) return { state: 'none' };
  const ignored = git(repoRoot, ['-c', 'core.quotePath=false', 'check-ignore', '--', ...paths]);
  if (ignored.status === 1) return { paths };
  if (ignored.status !== 0) return { state: 'not-measurable' };
  const out = new Set(String(ignored.stdout).split(/\r?\n/).filter(Boolean));
  const kept = paths.filter((p) => !out.has(p));
  return kept.length ? { paths: kept } : { state: 'none' };
}

/** Is `relPath` (relative to `repoRoot`) in the tree of `commit`? */
function inCommit(repoRoot, commit, relPath) {
  return git(repoRoot, ['cat-file', '-e', `${commit}:./${relPath}`]).status === 0;
}

/** Does any of `paths` differ from `commit` (a tracked change or an untracked file)? null when git cannot tell. */
function differsFrom(repoRoot, commit, paths) {
  if (paths.length === 0) return false;
  const specs = paths.map((p) => `:(literal)${p}`);
  const diff = git(repoRoot, ['diff', '--quiet', commit, '--', ...specs]);
  if (diff.status === 1) return true;
  if (diff.status !== 0) return null;
  const others = git(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...specs]);
  if (others.status !== 0) return null;
  return Boolean(others.stdout);
}

/**
 * Did a path named in this check's argv change since the approval commit (#2315)?
 * `none` when the check names no path (GATES, inline code); `not-measurable`
 * when no commit was recorded, the recorded value is no commit SHA (#2349 point
 * 2: it is outside the hash and never reaches git unchecked) or git cannot
 * answer — never a silent "unchanged".
 *
 * A path that was not in the approval commit and exists now is
 * `added-since-approval` (#2349 point 1): in the /plan order the test stubs are
 * written after approval, so marking them `changed` would fire on almost every
 * contract (HR-101). A path that was in the commit and differs now is
 * `changed-since-approval` and outranks an added one. Paths git ignores
 * (`node_modules/…`, build output) are left out, like paths outside the repo:
 * they are not reviewed content, and counting them would mark the check on
 * every run.
 *
 * Ceiling (BV-004): an added path is not compared with anything — the contract
 * stores no blob hash, and adding one would change its storage (RCR-007). A
 * stub filled in after approval and a weakened stub therefore look alike;
 * revisit when a real contract shows an added test that was weakened.
 */
function pathDriftFor(check, repoRoot, commit) {
  const measured = reviewedPaths(check, repoRoot);
  if (measured.state === 'none') return 'none';
  if (!isCommitSha(commit) || measured.state) return 'not-measurable';
  if (git(repoRoot, ['cat-file', '-e', `${commit}^{commit}`]).status !== 0) return 'not-measurable';
  const existed = measured.paths.filter((p) => inCommit(repoRoot, commit, p));
  const changed = differsFrom(repoRoot, commit, existed);
  if (changed === null) return 'not-measurable';
  if (changed) return 'changed-since-approval';
  const added = differsFrom(repoRoot, commit, measured.paths.filter((p) => !existed.includes(p)));
  if (added === null) return 'not-measurable';
  return added ? 'added-since-approval' : 'unchanged';
}

/**
 * Warnings for check paths that verify will mark right after this approval
 * (#2349 point 1): untracked or not yet committed, or with uncommitted changes.
 * A warning only; the approval stands.
 */
function approvalPathWarnings(contract, repoRoot, commit) {
  if (!isCommitSha(commit)) return [];
  const out = [];
  for (const c of contract.criteria.filter((x) => x.level === 'required' && x.check && !isDraftedWiringCheck(x))) {
    const { paths = [] } = reviewedPaths(c.check, repoRoot);
    for (const p of paths) {
      if (!inCommit(repoRoot, commit, p)) {
        if (existsSync(join(repoRoot, p))) out.push(`${c.id}: check path ${p} is not in the approval commit (untracked or not committed); verify will mark it added-since-approval`);
      } else if (differsFrom(repoRoot, commit, [p])) {
        out.push(`${c.id}: check path ${p} has uncommitted changes; verify will mark it changed-since-approval`);
      }
    }
  }
  return out;
}

/** Versions newer than `version` whose approval holds (#2316 point 2). */
function newerApproved(repoRoot, id, version, versions) {
  const out = [];
  for (const v of versions.filter((n) => n > version)) {
    try {
      const c = JSON.parse(readFileSync(join(contractDir(repoRoot, id), versionFileName(v)), 'utf8'));
      if (approvalState(c).ok) out.push(v);
    } catch {
      // An unreadable newer file is reported by verify/status on that version itself.
    }
  }
  return out;
}

/**
 * Where a runtime file of contract `id` goes (#2351 point 1): the main checkout
 * when `repoRoot` is the top level of a linked worktree that ignores the file,
 * so a reader at the main checkout finds every run; else beside the contract.
 * {@link resolveLedgerRoot} (#1722) decides, and a mapped root is kept only when
 * it is the VERIFIED main checkout of the same repository (git's back-pointer,
 * `verifiedMainCheckout`), so a forged `.git` file cannot aim the write at
 * another directory. The relative part is fixed: a validated id and a file name
 * built from an integer version. A file the worktree or the main checkout does
 * not ignore stays local, as do a failed `git check-ignore` and a worktree with
 * relative back-pointers.
 */
function runtimePath(repoRoot, id, fileName) {
  const rel = `${CONTRACT_DIR}/${id}/${fileName}`;
  const root = resolveLedgerRoot(rel, repoRoot);
  if (root === repoRoot) return join(repoRoot, rel);
  let mapped;
  try {
    mapped = realpathSync.native(root);
  } catch {
    return join(repoRoot, rel);
  }
  // The main checkout must ignore the file too, or it would land there untracked.
  return mapped === verifiedMainCheckout(repoRoot) && gitIgnores(mapped, rel) === true ? join(mapped, rel) : join(repoRoot, rel);
}

/**
 * The measuring checkout may differ from the checkout that receives its record.
 * `main` only for a checkout whose `.git` is a directory; a directory without
 * git, or a worktree the tool cannot verify (relative back-pointers, a forged
 * `.git` file), is `unverified` (#2355).
 */
function runtimeProvenance(repoRoot) {
  const head = gitHead(repoRoot);
  if (!verifiedMainCheckout(repoRoot)) {
    const root = dotGitAncestor(repoRoot);
    let kind = 'unverified';
    try {
      if (root && statSync(join(root, '.git')).isDirectory()) kind = 'main';
    } catch {
      // `.git` vanished between the two reads: stays unverified.
    }
    return { checkout: { kind, name: null }, head };
  }
  const root = dotGitAncestor(repoRoot);
  let name = basename(root);
  try {
    name = basename(realpathSync.native(root));
  } catch {
    // Keep the worktree basename if the root disappears during measurement.
  }
  return { checkout: { kind: 'worktree', name }, head };
}

/** Repo-relative when inside `repoRoot`, absolute when mapped into the main checkout. */
function shownPath(repoRoot, path) {
  const rel = relative(repoRoot, path);
  return rel.startsWith('..') ? path : rel;
}

/**
 * Replace a runtime file (`vNNN.verify.json`, `vNNN.goal.json`) atomically
 * (tmp + rename in the same directory), mode 0644: it holds no check output. A
 * failed write is reported, never a change of the verdict or the exit code.
 * @returns {string|null} the path as {@link shownPath} prints it, or null when the write failed
 */
function writeRuntime(repoRoot, id, fileName, record, what) {
  const path = runtimePath(repoRoot, id, fileName);
  const res = writeJsonAtomicSync(path, record, { tmpPrefix: `.${fileName}.tmp`, mode: 0o644 });
  if (res.ok) return shownPath(repoRoot, path);
  process.stderr.write(`acceptance-contract: ${what} ${shownPath(repoRoot, path)} not written: ${res.error}\n`);
  return null;
}

function writeResult(repoRoot, id, version, record) {
  return writeRuntime(repoRoot, id, resultFileName(version), record, 'result file');
}

async function main(argv) {
  const { values, positionals } = parse(argv);
  if (values.help) return { text: HELP, code: 0 };
  if (values.version) {
    return { text: `${JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')).version}\n`, code: 0 };
  }
  const verb = positionals[0];
  if (!VERBS.has(verb) || positionals.length > 1) throw new CliError(`expected one verb: ${[...VERBS].join(', ')} (see --help)`);
  if (!isValidContractId(values.id)) throw new CliError('--id must be lower-case letters, digits and hyphens');
  const repoRoot = resolve(values['repo-root'] ?? process.cwd());
  if (!statSync(repoRoot, { throwIfNoEntry: false })?.isDirectory()) throw new CliError(`--repo-root is not a directory: ${repoRoot}`);
  let wanted;
  if (values.rev !== undefined) {
    wanted = Number(values.rev);
    if (!Number.isInteger(wanted) || wanted < 1) throw new CliError('--rev must be an integer ≥ 1');
  }
  const id = values.id;

  if (verb === 'draft') {
    if (!values.from) throw new CliError('draft needs --from <MVP.md|prd.md>');
    const sourcePath = resolve(repoRoot, values.from);
    // /close finds a contract by this path, and verify reads the source again from
    // any worktree. A path that leaves the repository does neither (#2519).
    const sourceRel = sourceRelPath(repoRoot, values.from, realpathSync.native);
    if (sourceRel === null) {
      throw new CliError(`${values.from} is outside the repository; copy it in (docs/prd/) and draft from the copy`);
    }
    let text;
    try {
      text = readFileSync(sourcePath, 'utf8');
    } catch (error) {
      throw new CliError(`cannot read ${values.from}: ${error.message}`, EXIT.SYSTEM);
    }
    const { kind, criteria } = sourceCriteriaOf(text);
    // Wiring rows alone are no acceptance contract: a draft of GATES plus wiring would approve without a single
    // feature criterion (#2467 review). A full PRD's criteria come from § 5.A (EARS) when it has no § 3 (#2468).
    const wiringRows = criteria.filter((c) => c.wiring).length;
    if (criteria.length === wiringRows) throw new CliError(`${values.from}: no "MVP Scope (IN)" items, no "3. Acceptance Criteria" gherkin blocks and no "5.A Acceptance Criteria (EARS)" statements found${wiringRows ? ` (${wiringRows} Wiring rows alone are not drafted)` : ''}`);
    if (listVersions(contractDir(repoRoot, id)).length) throw new CliError(`acceptance contract "${id}" exists; use revise for a change`);
    const path = join(contractDir(repoRoot, id), versionFileName(1));
    const relPath = relative(repoRoot, path).split('\\').join('/');
    // An ignored file escapes review, and review is what vouches for its commands.
    if (gitIgnores(repoRoot, relPath) === true) throw new CliError(`${relPath} would be ignored by git; an acceptance contract must be tracked`);
    const contract = draftContract({
      id,
      sourcePath: sourceRel,
      sourceKind: kind,
      criteria,
    });
    writeNew(path, contract);
    const rel = relative(repoRoot, path);
    return {
      json: { verb, id, version: 1, path: rel, criteria: criteria.length, wiring: wiringRows },
      text: `drafted ${rel} with ${criteria.length} criteria (${wiringRows ? `${wiringRows} Wiring rows; those with a grep check start required, ` : ''}every other level unset; set required/optional and checks, then approve)\n`,
      code: 0,
    };
  }

  const { contract, path, versions } = readContract(repoRoot, id, wanted);
  const rel = relative(repoRoot, path);

  const fromSource = sourceCriteria(repoRoot, contract, verb === 'verify');
  const drift = fromSource === null ? null : sourceDrift(contract, fromSource);

  if (verb === 'status') {
    const state = approvalState(contract);
    const problems = contract.approval ? [] : approvalProblems(contract);
    const review = reviewHash(contract);
    const driftLines = drift === null
      ? [`source ${contract.source?.path ?? '(none)'} not readable: drift not measured`]
      : drift.map((d) => `source drift: ${d}`);
    return {
      json: {
        verb, id, versions, version: contract.version, path: rel, approved: state.ok, reason: state.reason,
        sha256: state.sha256, review: review.slice(0, 12), drift, problems, withoutBrokenState: criteriaWithoutBrokenState(contract),
      },
      text: `${rel}: ${state.ok ? `approved by ${contract.approval.by} at ${contract.approval.at}` : state.reason}`
        + ` · sha ${state.sha256.slice(0, 8)} · review ${review.slice(0, 12)}\n`
        + [...driftLines, ...problems.map((p) => `to approve: ${p}`), ...oracleWarnings(contract)].map((l) => `  ${l}\n`).join(''),
      code: 0,
    };
  }

  if (verb === 'approve') {
    let approved;
    try {
      // Approval vouches for the criteria texts too: they must still be the source's,
      // and a source that cannot be read is not measured, so it is no pass (#2312 review N2).
      if (drift === null) {
        throw new Error(`source ${contract.source?.path ?? '(none)'} is not readable, so drift against it is not measured; restore it or revise the source path`);
      }
      if (drift.length) {
        const err = new Error(`criteria no longer match ${contract.source.path}: ${drift.join('; ')}`);
        err.problems = drift;
        throw err;
      }
      approved = approveContract(contract, { by: values.by, evidence: values.evidence, expect: values.expect, commit: gitHead(repoRoot) });
    } catch (error) {
      throw new CliError(error.message, EXIT.INPUT, { problems: error.problems });
    }
    writeApproved(path, approved);
    for (const w of [...approvalPathWarnings(approved, repoRoot, approved.approval.commit), ...oracleWarnings(approved)]) {
      process.stderr.write(`acceptance-contract: warning: ${w}\n`);
    }
    const budget = checkBudgetSeconds(approved);
    let note = budget > FOREGROUND_BUDGET_S ? `; checks may take ${budget} s, so verify runs in the background under /goal` : '';
    if (!approved.approval.commit) note += '; no commit to record, so verify cannot tell which check paths change after this approval';
    return {
      json: { verb, id, version: contract.version, path: rel, sha256: approved.approval.sha256, commit: approved.approval.commit, check_budget_s: budget },
      text: `approved ${rel} (sha256 ${approved.approval.sha256.slice(0, 8)})${note}; commit the file\n`,
      code: 0,
    };
  }

  if (verb === 'revise') {
    if (wanted !== undefined && wanted !== versions.at(-1)) throw new CliError(`revise starts from the latest version (${versions.at(-1)})`);
    const next = reviseContract(contract);
    const nextPath = join(contractDir(repoRoot, id), versionFileName(next.version));
    writeNew(nextPath, next);
    const nextRel = relative(repoRoot, nextPath);
    return {
      json: { verb, id, version: next.version, path: nextRel },
      text: `wrote ${nextRel} (unapproved; edit it, then approve)\n`,
      code: 0,
    };
  }

  // Capture HEAD before any verification check can change the checkout.
  const provenance = runtimeProvenance(repoRoot);
  // A refused verify still replaces the result file, so a reader never keeps
  // showing an older MET for a file that is no longer the approved one (#2348).
  const refuse = (refused, message, code) => {
    if (verb === 'verify') writeResult(repoRoot, id, contract.version, refusedRecord({ contract, refused, ...provenance }));
    throw new CliError(message, code, { reason: refused });
  };
  const state = approvalState(contract);
  if (!state.ok) {
    const why = state.reason === 'not-approved'
      ? `${rel} is not approved`
      : `${rel} changed after its approval; run revise and approve the new version`;
    refuse(state.reason, why, EXIT.NOT_APPROVED);
  }
  // The hash matches, but an approval set by hand skips approve's checks (#2316 point 4):
  // validate the structure again so a broken file is an input error, not a crash.
  const invalid = approvalProblems({ ...contract, approval: null });
  if (invalid.length) {
    refuse('invalid', `${rel} is approved but not a valid acceptance contract: ${invalid.join('; ')}`, EXIT.INPUT);
  }

  if (verb === 'goal-line') {
    const { line, externalIssues, background, target } = goalLine(contract, { verifyCommand: verifyCommandFor(repoRoot, id, contract.version) });
    // Records only that the line was issued, and when (#2351 point 2); /goal itself is native.
    const goalFile = writeRuntime(repoRoot, id, goalFileName(contract.version), goalRecord({ contract, target, ...provenance }), 'goal file');
    return { json: { verb, id, version: contract.version, line, externalIssues, background, goalFile }, text: `${line}\n`, code: 0 };
  }

  // verify
  const notes = [];
  const newer = newerApproved(repoRoot, id, contract.version, versions);
  if (newer.length) {
    notes.push(`${newer.map(versionLabel).join(', ')} approved and newer than ${versionLabel(contract.version)}; this run verifies ${versionLabel(contract.version)}`);
  }
  // MET speaks about the approved criteria. Say when the source has moved on since (#2519).
  if (drift === null) notes.push(`source ${contract.source?.path ?? '(none)'} not readable: drift not measured`);
  else notes.push(...drift.map((d) => `source drift: ${d}`));
  const commit = contract.approval.commit ?? null;
  // Measured before any check runs: a check may itself write the files it names.
  const pathChanges = new Map(
    contract.criteria
      .filter((c) => c.level === 'required' && c.check)
      // A wiring grep names the file the piece is wired into: that file is meant to change after approval (#2467).
      .map((c) => [c.id, isDraftedWiringCheck(c) ? 'none' : pathDriftFor(c.check, repoRoot, commit)]),
  );
  if ([...pathChanges.values()].includes('not-measurable')) {
    if (!commit) notes.push('the approval records no commit, so changes to check paths since approval are not measurable');
    else if (!isCommitSha(commit)) notes.push('approval.commit is not a commit SHA, so changes to check paths since approval are not measurable');
  }
  const outcome = await verifyContract(contract, {
    run: (check, t) => runCheck(check, t, repoRoot),
    probe: (c) => probeOracle(c.check, brokenStateOf(c), {
      // Without GIT_* and the caller's PWD, which would lead the check back to the checkout.
      repoRoot, env: gitEnv(), run: (cwd) => runCheck(c.check, checkTimeoutSeconds(c.check) * 1000, cwd, { ...gitEnv(), PWD: cwd }),
    }),
    pathDrift: (c) => pathChanges.get(c.id) ?? 'none',
  });
  // /close 1.2 needs the current Issue column. A renamed or ambiguous row
  // is no evidence for a hand-off. These notes never affect the verdict.
  for (const { id: failed, status } of outcome.results) {
    if (status !== 'FAIL') continue;
    const row = contract.criteria.find((c) => c.wiring && c.id === failed);
    const matches = row && fromSource?.filter((c) => c.wiring && c.text === row.text);
    if (matches?.length === 1 && matches[0].id === failed && matches[0].wiringIssue) {
      notes.push(`${failed}: current PRD issue ${matches[0].wiringIssue}`);
    }
  }
  const resultFile = writeResult(repoRoot, id, contract.version, verifyRecord({ contract, outcome, notes, ...provenance }));
  const { startedAt, finishedAt, ...rest } = outcome;
  return {
    json: {
      verb, id, version: contract.version, path: rel, ...rest,
      startedAt: startedAt.toISOString(), finishedAt: finishedAt.toISOString(), notes, resultFile,
    },
    // The summary stays the last line: the /goal condition quotes it.
    text: `${[...resultLines(outcome.results), ...notes.map((n) => `note: ${n}`), outcome.summary].join('\n')}\n`,
    code: outcome.exitCode,
  };
}

let result;
const json = process.argv.includes('--json');
try {
  result = await main(process.argv.slice(2));
} catch (error) {
  const code = error instanceof CliError ? error.code : EXIT.SYSTEM;
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: error.message, ...(error.problems ? { problems: error.problems } : {}), ...(error.reason ? { reason: error.reason } : {}) })}\n`);
  }
  process.stderr.write(`acceptance-contract: ${error.message}\n`);
  process.exit(code);
}
process.stdout.write(json && result.json ? `${JSON.stringify(result.json)}\n` : result.text);
process.exitCode = result.code;
