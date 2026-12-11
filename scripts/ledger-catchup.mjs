#!/usr/bin/env node
/**
 * ledger-catchup.mjs — fast-forward a checkout whose versioned ledgers carry
 * local-only lines, and re-append those lines through the validators (#1726).
 *
 * ## Why this exists
 *
 * In fleet repos that VERSION `.orchestrator/metrics/*.jsonl`, the main
 * checkout collects lines appended by local sessions (and, since #1514, by
 * worktree sessions for `events`/`sessions`). A `git merge --ff-only` then
 * refuses, and the hand route (save, reset, ff, re-append) is closed on
 * purpose: `hooks/pre-bash-sessions-ledger-guard.mjs` denies every shell write
 * into a file named `sessions.jsonl`, including backup copies. This command is
 * that hand route as one Node process: it never writes a ledger through the
 * shell, and every re-appended line passes the ledger's own validator first.
 *
 * ## Validators per ledger (measured 2026-11-30 on 85e53632)
 *
 * | ledger                    | validator (same function the sanctioned writer uses) |
 * |---------------------------|-------------------------------------------------------|
 * | sessions.jsonl            | `serializeSessionLineChecked` (emit-session.mjs)      |
 * | events.jsonl              | `validateEventRecord` (events.mjs `emitEvent`)        |
 * | subagents.jsonl           | `normalizeSubagent` + `validateSubagent` (appendSubagent) |
 * | skill-invocations.jsonl   | `normalizeSkillInvocation` + `validateSkillInvocation` |
 * | learnings.jsonl           | `validateLearning` (appendLearning), under the store lock |
 * | learnings-inbox.jsonl     | `validateLearning` (appendLearning's inbox route), under its lock |
 * | any other `*.jsonl`       | NONE — the line must parse as a plain JSON object     |
 *
 * Every `learnings*.jsonl` is appended under `withLearningsLock` on that
 * file, the lock its own writers take (io.mjs `appendLearning`,
 * `rewriteAsInbox`). Other ledgers have no append lock in their writers
 * (plain `appendFile`), so none is taken here.
 *
 * Deliberate deviation from "call the writer": the high-level appenders
 * (`emitEvent`, `appendLearning`, `appendSubagent`, emit-session's `main`)
 * BUILD a record — they stamp the current session/wave, a fresh timestamp or
 * `expires_at`, normalise fields, or POST a webhook. Replaying an existing line
 * through them would change it. So each line is gated by the writer's
 * validator (with the writer's own stamping/normalisation applied to the
 * COPY that is validated) and the ORIGINAL bytes are appended. That keeps the
 * exact-line dedupe meaningful and a rerun idempotent. Leniency: the lenient
 * reader-side options (`validateSubagent` without `strictDuration`), because
 * these lines were already accepted once and the strict mode is documented as
 * new-records-only.
 *
 * ## Guard interaction
 *
 * The sessions-ledger guard judges SHELL write intent. This process writes
 * from inside Node, so `node scripts/ledger-catchup.mjs --apply` carries no
 * write intent for the guard — the same structural allowance the four
 * sanctioned sessions writers rely on. The backup never lands in the working
 * tree: it goes to `<git-common-dir>/so-ledger-catchup/<timestamp>-<pid>/`,
 * as JSON arrays named `<ledger>.local-lines.json` (not `.jsonl`).
 *
 * ## Named ceiling (BV-004)
 *
 * A writer that appends between the last unchanged-check and the reset can
 * still lose that one line. The command narrows the window three ways: it
 * refuses while any session lock of the repository (main checkout or a linked
 * worktree — worktree sessions write `events`/`sessions` here) has a fresh
 * heartbeat; it re-reads every ledger right before resetting and aborts on any
 * change; and it resets only after the backup was read back. A writer that
 * holds no session lock (a bare script run by hand) is not seen. Revisit
 * trigger: a catch-up whose closing account fails, or a line reported lost.
 *
 * Exit codes: see `--help`.
 */

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { parseArgs as nodeParseArgs } from 'node:util';

import { spawnSync } from './lib/native-command.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { isLockLive, readLockDetailed } from './lib/session-lock.mjs';
import { serializeSessionLineChecked } from './lib/session-schema.mjs';
import { validateEventRecord } from './lib/events-schema.mjs';
import {
  CURRENT_SCHEMA_VERSION as SUBAGENT_SCHEMA_VERSION,
  normalizeSubagent,
  validateSubagent,
} from './lib/subagents-schema.mjs';
import {
  CURRENT_SCHEMA_VERSION as SKILL_INVOCATION_SCHEMA_VERSION,
  normalizeSkillInvocation,
  validateSkillInvocation,
} from './lib/skill-invocations-schema.mjs';
import {
  CURRENT_SCHEMA_VERSION as LEARNING_SCHEMA_VERSION,
  deriveExpiresAt,
  validateLearning,
} from './lib/learnings/schema.mjs';
import { withLearningsLock } from './lib/learnings/io.mjs';
import { resolveStoreRole } from './lib/learnings/store-role.mjs';

const TOOL = 'ledger-catchup';
const METRICS_DIR = '.orchestrator/metrics';
const LEDGER_RE = /^\.orchestrator\/metrics\/[^/]+\.jsonl$/;
const BACKUP_SUBDIR = 'so-ledger-catchup';

export const EXIT = Object.freeze({
  OK: 0,
  REFUSED: 1,
  SYSTEM: 2,
  REJECTED_LINES: 3,
  ACCOUNT_MISMATCH: 4,
});

const HELP = `Usage: node scripts/ledger-catchup.mjs --repo-root <checkout> [--onto <ref>] [--apply] [--json]
       node scripts/ledger-catchup.mjs --repo-root <checkout> --resume <backup-dir> [--json]

Fast-forward a checkout whose versioned ledgers (.orchestrator/metrics/*.jsonl)
carry lines that exist only locally, then re-append those lines through each
ledger's validator. Default is a DRY RUN: it prints the plan and changes nothing.

The command does not fetch. Fetch first (git -C <checkout> fetch) so --onto
points at the commit you want.

Run it from OUTSIDE the repository (e.g. from another repo's session): a
session working in the same repository holds a live session lock there, and
the command refuses while one exists.

Options:
  --repo-root <path>  Top level of the checkout to catch up (required).
  --onto <ref>        Target commit. Default: the current branch's upstream
                      (@{upstream}); no upstream -> refused.
  --apply             Perform the catch-up. Without it nothing is written.
  --resume <dir>      Finish a catch-up that stopped after its backup (no
                      result.json in <dir>): re-runs steps 4 and 5 from the
                      backup. Idempotent; lines already back are not
                      appended twice. <dir> must lie in this repository's
                      <git-common-dir>/so-ledger-catchup/. Refused like a
                      normal run when learnings lines are in the backup and
                      the store role is not "writer". If the earlier run
                      stopped before its merge, the lines come back but the
                      checkout stays put; the report says so and names the
                      next step: a normal --apply run with the backed-up
                      --onto.
  --json              One JSON object on stdout instead of the text report.
  --help, -h          Show this help.
  --version           Print the version.

Refused (exit 1, nothing changed) when:
  - a tracked file outside .orchestrator/metrics/*.jsonl is modified;
  - anything is staged in the index, or HEAD is detached;
  - a tracked ledger change is not a pure append (the working copy does not
    start byte-for-byte with the HEAD blob, or the HEAD blob lacks a final
    newline);
  - HEAD is not an ancestor of --onto (no fast-forward);
  - an untracked or gitignored non-ledger file sits where --onto adds a file
    (a gitignored ledger there is backed up and re-appended like an
    untracked one);
  - a session lock of this repository (main checkout or any linked worktree)
    has a fresh heartbeat, or cannot be read;
  - learnings.jsonl has local lines and this host's learnings store role is
    not "writer" (#1516);
  - an earlier run left a backup folder without result.json: finish it with
    --resume <that folder> first.

An untracked ledger that --onto does not create is left untouched.

--apply, in order:
  1. Back up every local line (tracked: the bytes after the HEAD blob;
     untracked: the whole file) to
       <git-common-dir>/so-ledger-catchup/<timestamp>-<pid>/<ledger>.local-lines.json
     (a JSON array; untracked originals are kept there as
     <ledger>.untracked-original) and read the backup back.
  2. Re-check that no ledger changed, then reset tracked ledgers to their HEAD
     bytes and move untracked ledgers into the backup folder (never deleted
     before the copy was verified).
  3. git merge --ff-only <onto>. On failure every ledger gets its pre-run
     bytes back, plus anything appended to it after the reset; the command
     exits 2. A file that no longer starts with its HEAD bytes is not touched
     (exit 4, backup kept).
  4. Per backed-up line: among the lines --onto added to the ledger (counted
     per occurrence) -> skipped; otherwise validated and appended unchanged;
     rejected by the validator -> written to rejected.json in the backup folder.
  5. Closing account per ledger: backed up = appended + already present +
     rejected, and the file must equal the post-merge content plus the
     appended lines. Then result.json marks the backup finished.

Validators: sessions.jsonl (session schema), events.jsonl (event schema),
subagents.jsonl, skill-invocations.jsonl, learnings.jsonl and
learnings-inbox.jsonl (their schemas).
Every other ledger has no validator: a line must parse as a JSON object.

Output names no line content, only counts, repo-relative paths and the backup
folder.

Exit codes:
  0  dry run without refusals, nothing to do, or caught up cleanly
  1  refused, or bad arguments; nothing changed
  2  system error (git or file I/O); after a failed merge the ledgers are
     restored and the backup folder is kept
  3  caught up, but some lines were rejected by their validator; they are in
     <backup>/rejected.json
  4  closing account does not add up, a restore could not be verified, or
     the run stopped after the merge; the lines are in the backup folder
     named in the report: run --resume <that folder>

Examples:
  git -C /work/repo fetch origin
  node scripts/ledger-catchup.mjs --repo-root /work/repo
  node scripts/ledger-catchup.mjs --repo-root /work/repo --apply --json
`;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

class Refusal extends Error {
  constructor(code, detail) {
    super(detail);
    this.code = code;
  }
}

class SystemError extends Error {}

/** Environment for git children: an ambient GIT_DIR/GIT_WORK_TREE must not redirect them. */
function gitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  return env;
}

/**
 * Run git in `root`. Returns `{status, stdout, stderr}`; stdout as Buffer when
 * `buffer` is set.
 */
function git(root, args, { buffer = false } = {}) {
  const r = spawnSync('git', ['-C', root, ...args], {
    env: gitEnv(),
    encoding: buffer ? 'buffer' : 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.error) throw new SystemError(`git ${args[0]} could not run: ${r.error.message}`);
  return { status: r.status, stdout: r.stdout, stderr: buffer ? String(r.stderr) : r.stderr };
}

function gitOk(root, args) {
  const r = git(root, args);
  if (r.status !== 0) throw new SystemError(`git ${args.join(' ')} failed: ${String(r.stderr).trim()}`);
  return r.stdout.trim();
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** Git blob id of `buf` in the repo's object format, without asking git to read the blob. */
function blobId(buf, objectFormat) {
  const algo = objectFormat === 'sha256' ? 'sha256' : 'sha1';
  return createHash(algo).update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

/** Split JSONL text into lines; empty lines carry no record and are not counted. */
function splitLines(text) {
  return text.split('\n').filter((l) => l.length > 0);
}

function readOrNull(abs) {
  try {
    return readFileSync(abs);
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw new SystemError(`cannot read ${abs}: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Validators keyed by ledger basename. Each takes the parsed object and throws
 * (or returns a reason string) when the line must not be appended.
 * @type {Record<string, (obj: object) => (string|null)>}
 */
const VALIDATORS = {
  'sessions.jsonl': (obj) => {
    serializeSessionLineChecked(obj);
    return null;
  },
  'events.jsonl': (obj) => {
    const v = validateEventRecord(obj);
    return v.valid ? null : v.errors.join('; ');
  },
  'subagents.jsonl': (obj) => {
    validateSubagent(normalizeSubagent({ ...obj, schema_version: obj.schema_version ?? SUBAGENT_SCHEMA_VERSION }));
    return null;
  },
  'skill-invocations.jsonl': (obj) => {
    validateSkillInvocation(normalizeSkillInvocation({ ...obj, schema_version: obj.schema_version ?? SKILL_INVOCATION_SCHEMA_VERSION }));
    return null;
  },
  'learnings.jsonl': validateLearningLine,
  'learnings-inbox.jsonl': validateLearningLine,
};

/** appendLearning stamps created_at / expires_at when absent; validate the same stamped copy. */
function validateLearningLine(obj) {
  const createdAt = typeof obj.created_at === 'string' && obj.created_at ? obj.created_at : new Date().toISOString();
  const expiresAt =
    typeof obj.expires_at === 'string' && obj.expires_at ? obj.expires_at : deriveExpiresAt(createdAt, obj.type);
  validateLearning({ ...obj, created_at: createdAt, expires_at: expiresAt, schema_version: obj.schema_version ?? LEARNING_SCHEMA_VERSION });
  return null;
}

/** Ledgers whose writers append under `withLearningsLock` (learnings/io.mjs). */
const LEARNINGS_LOCKED_RE = /^learnings(?:-[a-z-]+)?\.jsonl$/;

/** Name of the validator applied to a ledger, for the report. */
function validatorName(base) {
  return Object.hasOwn(VALIDATORS, base) ? 'schema' : 'json-object';
}

/**
 * Judge one line. Returns null when it may be appended, else the reason.
 * The reason is a validator message and stays inside the backup folder.
 */
function judgeLine(base, line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch (err) {
    return `not JSON: ${err.message}`;
  }
  if (!isPlainObject(obj)) return 'not a JSON object';
  const v = VALIDATORS[base];
  if (!v) return null;
  try {
    return v(obj);
  } catch (err) {
    return String(err?.message ?? err);
  }
}

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/**
 * Parse `git status --porcelain=v1 -z`. Rename/copy entries carry a second
 * path; any staged entry is refused before that matters, but the parser still
 * skips it correctly.
 */
function parseStatus(raw) {
  const fields = raw.split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.length < 4) continue;
    const xy = f.slice(0, 2);
    entries.push({ x: xy[0], y: xy[1], path: f.slice(3) });
    if (xy[0] === 'R' || xy[0] === 'C') i++;
  }
  return entries;
}

function worktreeRoots(root) {
  const out = gitOk(root, ['worktree', 'list', '--porcelain']);
  return out
    .split('\n')
    .filter((l) => l.startsWith('worktree '))
    .map((l) => l.slice('worktree '.length));
}

/**
 * Live sessions anywhere in this repository: worktree sessions write events
 * and sessions into the main checkout, so the main lock alone is not enough.
 */
function lockRefusals(root) {
  const out = [];
  for (const wt of worktreeRoots(root)) {
    if (!existsSync(wt)) continue;
    const d = readLockDetailed({ repoRoot: wt });
    const rel = path.relative(root, wt) || '.';
    if (d.status === 'ok' && isLockLive(d.lock)) out.push({ code: 'live-session', detail: `a live session holds ${rel}` });
    else if (d.status === 'unreadable' || d.status === 'corrupt') {
      out.push({ code: 'session-lock-unreadable', detail: `session lock of ${rel} is ${d.status}` });
    }
  }
  return out;
}

/** Backup folders with a manifest but no result.json: a run that did not finish. */
function unfinishedBackups(commonDir) {
  const base = path.join(commonDir, BACKUP_SUBDIR);
  if (!existsSync(base)) return [];
  return readdirSync(base)
    .sort()
    .map((name) => path.join(base, name))
    .filter((dir) => existsSync(path.join(dir, 'manifest.json')) && !existsSync(path.join(dir, 'result.json')));
}

/**
 * #1516: learnings lines are appended only on a host whose learnings store role
 * is "writer". Shared by planCatchup and resumeCatchup (#2356).
 * @returns {{ code: string, detail: string } | null}
 */
function storeRoleRefusal(root, ledgers) {
  if (!ledgers.some((l) => l.base === 'learnings.jsonl' && l.lines.length > 0)) return null;
  // ledger-root: this command works on the versioned files of the checkout it was given, never a mapped copy
  const role = resolveStoreRole({ storePath: path.join(root, METRICS_DIR, 'learnings.jsonl') }).role;
  if (role === 'writer') return null;
  return { code: 'learnings-store-role', detail: `learnings store role on this host is "${role}", not "writer"` };
}

/**
 * Build the catch-up plan. Never writes.
 * @param {{ repoRoot: string, onto?: string }} opts
 */
export function planCatchup({ repoRoot, onto }) {
  const refusals = [];
  const refuse = (code, detail) => refusals.push({ code, detail });

  let root;
  try {
    root = realpathSync(repoRoot);
  } catch {
    throw new Refusal('bad-repo-root', 'repo root does not exist');
  }
  const top = git(root, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) throw new Refusal('not-a-repo', 'repo root is not inside a git work tree');
  if (realpathSync(top.stdout.trim()) !== root) {
    throw new Refusal('not-top-level', 'repo root is not the top level of its work tree');
  }

  const commonDir = gitOk(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const objectFormat = git(root, ['rev-parse', '--show-object-format']).stdout.trim() || 'sha1';

  const branchRef = git(root, ['symbolic-ref', '-q', 'HEAD']);
  const branch = branchRef.status === 0 ? branchRef.stdout.trim().replace(/^refs\/heads\//, '') : null;
  if (!branch) refuse('detached-head', 'HEAD is detached');

  const head = gitOk(root, ['rev-parse', '--verify', 'HEAD^{commit}']);

  let ontoSpec = onto;
  if (!ontoSpec) {
    const up = git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
    if (up.status !== 0 || !up.stdout.trim()) {
      throw new Refusal('no-upstream', 'no --onto given and the current branch has no upstream');
    }
    ontoSpec = up.stdout.trim();
  }
  const ontoRes = git(root, ['rev-parse', '--verify', '--quiet', `${ontoSpec}^{commit}`]);
  if (ontoRes.status !== 0) throw new Refusal('bad-onto', `--onto does not name a commit: ${ontoSpec}`);
  const ontoSha = ontoRes.stdout.trim();

  const upToDate = ontoSha === head;
  let fastForward = true;
  if (!upToDate) {
    const anc = git(root, ['merge-base', '--is-ancestor', head, ontoSha]);
    if (anc.status === 1) fastForward = false;
    else if (anc.status !== 0) throw new SystemError(`git merge-base failed: ${anc.stderr.trim()}`);
  }
  if (!fastForward) refuse('not-fast-forward', `HEAD is not an ancestor of ${ontoSpec}`);
  const behind = upToDate ? 0 : Number(gitOk(root, ['rev-list', '--count', `${head}..${ontoSha}`]));

  const upstreamChanged = new Set(
    upToDate ? [] : splitLines(gitOk(root, ['diff', '--name-only', '--no-renames', head, ontoSha]))
  );
  const upstreamAdded = new Set(
    upToDate ? [] : splitLines(gitOk(root, ['diff', '--name-only', '--no-renames', '--diff-filter=A', head, ontoSha]))
  );

  // Not gitOk(): its trim() would eat the leading space of the first " M" entry.
  const st = git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (st.status !== 0) throw new SystemError(`git status failed: ${st.stderr.trim()}`);
  const statusRaw = st.stdout;
  const ledgers = [];
  for (const e of parseStatus(statusRaw)) {
    const isLedger = LEDGER_RE.test(e.path);
    if (e.x === '?' && e.y === '?') {
      // An untracked ledger the merge does not touch stays as it is.
      if (!upstreamAdded.has(e.path)) continue;
      if (isLedger) ledgers.push({ path: e.path, tracked: false });
      else refuse('untracked-collision', `untracked file would be overwritten by ${ontoSpec}: ${e.path}`);
      continue;
    }
    if (e.x === '!') continue;
    if (e.x !== ' ') {
      refuse('staged', `staged change in the index: ${e.path}`);
      continue;
    }
    if (!isLedger) {
      refuse('dirty', `modified file outside ${METRICS_DIR}/*.jsonl: ${e.path}`);
      continue;
    }
    if (e.y !== 'M') {
      refuse('not-append', `ledger change is not a modification (${e.y}): ${e.path}`);
      continue;
    }
    ledgers.push({ path: e.path, tracked: true });
  }

  // A gitignored file never shows in `status`, and `git merge` overwrites an
  // ignored file that --onto adds. An ignored ledger there is planned like an
  // untracked one; any other ignored file in the way refuses.
  const seen = new Set(ledgers.map((l) => l.path));
  for (const rel of upstreamAdded) {
    if (seen.has(rel) || !existsSync(path.join(root, rel))) continue;
    if (LEDGER_RE.test(rel)) ledgers.push({ path: rel, tracked: false });
    else refuse('ignored-collision', `ignored file would be overwritten by ${ontoSpec}: ${rel}`);
  }

  // Per ledger: read once; the same buffer is backed up and re-checked later.
  for (const l of ledgers) {
    const abs = path.join(root, l.path);
    const buf = readOrNull(abs);
    if (buf === null) {
      refuse('vanished', `ledger disappeared while planning: ${l.path}`);
      l.lines = [];
      continue;
    }
    l.base = path.basename(l.path);
    l.validator = validatorName(l.base);
    l.upstreamChanges = upstreamChanged.has(l.path);
    l.preHash = sha256(buf);
    l.preBuf = buf;
    if (l.tracked) {
      const headBlob = gitOk(root, ['rev-parse', `${head}:${l.path}`]);
      const sizeOut = gitOk(root, ['cat-file', '-s', headBlob]);
      const headSize = Number(sizeOut);
      const prefix = buf.subarray(0, headSize);
      if (buf.length < headSize || blobId(prefix, objectFormat) !== headBlob) {
        refuse('not-append', `working copy does not start with the HEAD content: ${l.path}`);
        l.lines = [];
        continue;
      }
      if (headSize > 0 && prefix[headSize - 1] !== 0x0a) {
        refuse('not-append', `HEAD content does not end with a newline: ${l.path}`);
        l.lines = [];
        continue;
      }
      l.headSize = headSize;
      l.lines = splitLines(buf.subarray(headSize).toString('utf8'));
    } else {
      l.lines = splitLines(buf.toString('utf8'));
    }
  }

  const roleRefusal = storeRoleRefusal(root, ledgers);
  if (roleRefusal) refuse(roleRefusal.code, roleRefusal.detail);

  for (const r of lockRefusals(root)) refuse(r.code, r.detail);
  for (const dir of unfinishedBackups(commonDir)) {
    refuse('unfinished-backup', `an earlier run stopped after its backup; run --resume ${dir}`);
  }

  return {
    root,
    commonDir,
    branch,
    head,
    ontoSpec,
    ontoSha,
    upToDate,
    fastForward,
    behind,
    ledgers: ledgers.filter((l) => l.lines !== undefined),
    refusals,
  };
}

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

function backupName(base) {
  return base.replace(/\.jsonl$/, '');
}

function makeBackupDir(commonDir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(commonDir, BACKUP_SUBDIR, `${stamp}-${process.pid}`);
  mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  return dir;
}

function writePrivate(file, data) {
  writeFileSync(file, data, { mode: 0o600 });
  chmodSync(file, 0o600);
}

/** `a + b` with a newline between them when `a` does not end in one and `b` is not empty. */
function joinBytes(a, b) {
  if (b.length === 0) return a;
  const sep = a.length > 0 && a[a.length - 1] !== 0x0a ? Buffer.from('\n') : Buffer.alloc(0);
  return Buffer.concat([a, sep, b]);
}

/**
 * After a failed merge: give every ledger its pre-run bytes back, keeping
 * whatever a writer appended after the reset. A tracked file that no longer
 * starts with its HEAD bytes is left alone and reported. Returns the paths
 * that could not be restored and verified.
 */
function restoreAll(root, ledgers) {
  const failed = [];
  for (const l of ledgers) {
    const abs = path.join(root, l.path);
    try {
      const cur = readOrNull(abs);
      let want;
      if (l.tracked) {
        const headPart = l.preBuf.subarray(0, l.headSize);
        if (cur === null || cur.length < l.headSize || !cur.subarray(0, l.headSize).equals(headPart)) {
          failed.push(l.path);
          continue;
        }
        want = joinBytes(l.preBuf, cur.subarray(l.headSize));
      } else {
        want = joinBytes(readFileSync(l.originalCopy), cur ?? Buffer.alloc(0));
      }
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, want);
      const now = readOrNull(abs);
      if (now === null || !now.equals(want)) failed.push(l.path);
    } catch {
      failed.push(l.path);
    }
  }
  return failed;
}

function appendLines(abs, lines) {
  if (lines.length === 0) return;
  const cur = readOrNull(abs);
  const sep = cur !== null && cur.length > 0 && cur[cur.length - 1] !== 0x0a ? '\n' : '';
  mkdirSync(path.dirname(abs), { recursive: true });
  appendFileSync(abs, sep + lines.join('\n') + '\n', 'utf8');
}

/** Marks a backup folder finished; a folder without it blocks the next run. */
function writeResult(backupDir, status, results) {
  writePrivate(path.join(backupDir, 'result.json'), JSON.stringify({ status, results }, null, 2) + '\n');
}

function writeRejected(backupDir, rejected) {
  if (rejected.length > 0) writePrivate(path.join(backupDir, 'rejected.json'), JSON.stringify(rejected, null, 2) + '\n');
}

/**
 * Execute a plan that has no refusals.
 * @param {object} plan — from {@link planCatchup}
 * @param {{ afterReset?: () => void, afterMerge?: () => void }} [seams] — test
 *   seams called right after the reset and right after a successful merge
 * @returns {Promise<{exitCode: number, backupDir: string|null, results: object[], error?: string, note?: string}>}
 */
export async function applyCatchup(plan, seams = {}) {
  const { root, ledgers } = plan;
  if (plan.upToDate) return { exitCode: EXIT.OK, backupDir: null, results: [], note: 'already up to date' };

  const backupDir = makeBackupDir(plan.commonDir);

  // (1) Back up and read back. A failure here has reset nothing; result.json
  // is written once the manifest exists so the folder does not block reruns.
  for (const l of ledgers) {
    l.linesFile = `${backupName(l.base)}.local-lines.json`;
    const file = path.join(backupDir, l.linesFile);
    writePrivate(file, JSON.stringify(l.lines, null, 0));
    const back = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(back) || back.length !== l.lines.length || back.some((x, i) => x !== l.lines[i])) {
      throw new SystemError(`backup read-back failed for ${l.path}; nothing reset (backup: ${backupDir})`);
    }
    if (!l.tracked) {
      l.originalCopy = path.join(backupDir, `${l.base}.untracked-original`);
      copyFileSync(path.join(root, l.path), l.originalCopy);
      chmodSync(l.originalCopy, 0o600);
      if (sha256(readFileSync(l.originalCopy)) !== l.preHash) {
        throw new SystemError(`copy of untracked ${l.path} differs; nothing reset (backup: ${backupDir})`);
      }
    }
  }
  writePrivate(
    path.join(backupDir, 'manifest.json'),
    JSON.stringify(
      {
        tool: TOOL,
        head: plan.head,
        onto: plan.ontoSha,
        ledgers: ledgers.map((l) => ({
          path: l.path,
          tracked: l.tracked,
          local_lines: l.lines.length,
          lines_file: l.linesFile,
          pre_sha256: l.preHash,
        })),
      },
      null,
      2
    ) + '\n'
  );

  // (2) Unchanged since planning? Then reset / move aside.
  for (const l of ledgers) {
    const now = readOrNull(path.join(root, l.path));
    if (now === null || sha256(now) !== l.preHash) {
      writeResult(backupDir, 'aborted-before-reset', []);
      throw new Refusal('changed-during-run', `ledger changed after planning: ${l.path}; nothing reset (backup: ${backupDir})`);
    }
  }
  // (2+3) Reset, then fast-forward. Any failure in between restores every
  // ledger, keeping lines that arrived after the reset.
  let mergeOk;
  try {
    for (const l of ledgers) {
      const abs = path.join(root, l.path);
      if (l.tracked) writeFileSync(abs, l.preBuf.subarray(0, l.headSize));
      else unlinkSync(abs); // verified copy sits in the backup folder (step 1)
    }
    seams.afterReset?.();
    // --no-overwrite-ignore: backstop for an ignored file the plan did not see.
    mergeOk = git(root, ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', plan.ontoSha]).status === 0;
  } catch {
    mergeOk = false;
  }
  if (!mergeOk) {
    const failed = restoreAll(root, ledgers);
    if (failed.length > 0) {
      return {
        exitCode: EXIT.ACCOUNT_MISMATCH,
        backupDir,
        results: [],
        error: `merge failed and restore could not be verified for: ${failed.join(', ')}`,
      };
    }
    writeResult(backupDir, 'restored-after-failed-merge', []);
    return { exitCode: EXIT.SYSTEM, backupDir, results: [], error: 'git merge --ff-only failed; ledgers restored' };
  }

  // (4+5) Re-append and close the account. HEAD part per ledger: the bytes the
  // merge started from; dedupe only against what --onto added after them.
  for (const l of ledgers) l.headText = l.tracked ? l.preBuf.subarray(0, l.headSize).toString('utf8') : '';
  return finishReappend(root, backupDir, ledgers, 'caught-up', seams);
}

/**
 * Resume a run that stopped after its backup: steps 4 and 5 from the backup.
 * @param {{ repoRoot: string, backupDir: string }} opts
 */
export async function resumeCatchup({ repoRoot, backupDir }) {
  let root;
  try {
    root = realpathSync(repoRoot);
  } catch {
    throw new Refusal('bad-repo-root', 'repo root does not exist');
  }
  const commonDir = gitOk(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  let dir;
  try {
    dir = realpathSync(backupDir);
  } catch {
    throw new Refusal('bad-backup', 'backup folder does not exist');
  }
  const base = existsSync(path.join(commonDir, BACKUP_SUBDIR)) ? realpathSync(path.join(commonDir, BACKUP_SUBDIR)) : null;
  if (base === null || path.dirname(dir) !== base) {
    throw new Refusal('bad-backup', `backup folder is not inside this repository's ${BACKUP_SUBDIR}/`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    throw new Refusal('bad-backup', 'backup folder has no readable manifest.json');
  }
  if (manifest?.tool !== TOOL || !Array.isArray(manifest.ledgers) || typeof manifest.head !== 'string') {
    throw new Refusal('bad-backup', 'manifest.json is not a ledger-catchup manifest');
  }
  const locks = lockRefusals(root);
  if (locks.length > 0) throw new Refusal(locks[0].code, locks[0].detail);
  // The HEAD the backup was cut from must still be in this branch's history.
  const anc = git(root, ['merge-base', '--is-ancestor', manifest.head, 'HEAD']);
  if (anc.status !== 0) throw new Refusal('history-moved', 'the backed-up HEAD is no longer an ancestor of HEAD');

  const ledgers = [];
  for (const m of manifest.ledgers) {
    if (typeof m.path !== 'string' || !LEDGER_RE.test(m.path) || typeof m.lines_file !== 'string') {
      throw new Refusal('bad-backup', 'manifest.json names an invalid ledger entry');
    }
    const lines = JSON.parse(readFileSync(path.join(dir, path.basename(m.lines_file)), 'utf8'));
    if (!Array.isArray(lines) || lines.some((x) => typeof x !== 'string')) {
      throw new Refusal('bad-backup', `backup of ${m.path} is not an array of lines`);
    }
    let headText = '';
    if (m.tracked) {
      const blob = git(root, ['cat-file', 'blob', `${manifest.head}:${m.path}`], { buffer: true });
      if (blob.status !== 0) throw new SystemError(`cannot read ${m.path} at the backed-up HEAD`);
      headText = blob.stdout.toString('utf8');
    }
    const b = path.basename(m.path);
    ledgers.push({ path: m.path, base: b, tracked: m.tracked === true, validator: validatorName(b), lines, headText });
  }
  const roleRefusal = storeRoleRefusal(root, ledgers);
  if (roleRefusal) throw new Refusal(roleRefusal.code, roleRefusal.detail);
  const res = await finishReappend(root, dir, ledgers, 'resumed', {});
  // #2356: a run that stopped between the reset and the merge left HEAD on the
  // backed-up commit. The re-append brings the lines back but does not move the
  // checkout to --onto, so a normal run is still needed; say so.
  if (typeof manifest.onto === 'string') {
    const anc = git(root, ['merge-base', '--is-ancestor', manifest.onto, 'HEAD']);
    if (anc.status !== 0) {
      res.mergePending = manifest.onto;
      // Exit 1 = not an ancestor; anything else (e.g. the object is gone) = not checkable.
      if (anc.status !== 1) res.mergeUnverified = true;
    }
  }
  return res;
}

/** Steps 4 and 5, then result.json when everything balanced. */
async function finishReappend(root, backupDir, ledgers, status, seams) {
  const results = [];
  const rejected = [];
  try {
    seams.afterMerge?.();
    await reappendAll(root, ledgers, results, rejected);
  } catch (err) {
    writeRejected(backupDir, rejected);
    return {
      exitCode: EXIT.ACCOUNT_MISMATCH,
      backupDir,
      results,
      error: `re-append failed after the merge: ${err?.message ?? err}`,
    };
  }
  writeRejected(backupDir, rejected);
  if (results.some((r) => !r.balanced)) {
    writePrivate(path.join(backupDir, 'result.partial.json'), JSON.stringify(results, null, 2) + '\n');
    return { exitCode: EXIT.ACCOUNT_MISMATCH, backupDir, results };
  }
  writeResult(backupDir, status, results);
  return { exitCode: rejected.length > 0 ? EXIT.REJECTED_LINES : EXIT.OK, backupDir, results };
}

/** Multiset of non-empty lines. */
function countLines(text) {
  const m = new Map();
  for (const line of splitLines(text)) m.set(line, (m.get(line) ?? 0) + 1);
  return m;
}

/** Steps 4 and 5 for every ledger; fills `results` and `rejected`. */
async function reappendAll(root, ledgers, results, rejected) {
  for (const l of ledgers) {
    const abs = path.join(root, l.path);
    const snapshot = readOrNull(abs);
    const snapText = snapshot === null ? '' : snapshot.toString('utf8');
    // Lines present now minus the HEAD part the backup was cut from: what
    // --onto added (and, on a resume, what an earlier pass re-appended). A
    // local line identical to one in the HEAD part is therefore kept.
    const available = countLines(snapText);
    for (const [line, n] of countLines(l.headText)) {
      const left = (available.get(line) ?? 0) - n;
      if (left > 0) available.set(line, left);
      else available.delete(line);
    }

    const toAppend = [];
    let present = 0;
    let rej = 0;
    for (const line of l.lines) {
      const n = available.get(line) ?? 0;
      if (n > 0) {
        available.set(line, n - 1);
        present++;
        continue;
      }
      const reason = judgeLine(l.base, line);
      if (reason === null) toAppend.push(line);
      else {
        rejected.push({ ledger: l.path, reason, line });
        rej++;
      }
    }
    if (LEARNINGS_LOCKED_RE.test(l.base)) await withLearningsLock(abs, () => appendLines(abs, toAppend));
    else appendLines(abs, toAppend);

    // (5) Closing account.
    const finalBuf = readOrNull(abs) ?? Buffer.alloc(0);
    const sep = snapText.length > 0 && !snapText.endsWith('\n') && toAppend.length > 0 ? '\n' : '';
    const expected = snapText + (toAppend.length > 0 ? sep + toAppend.join('\n') + '\n' : '');
    const balanced = l.lines.length === toAppend.length + present + rej && finalBuf.toString('utf8') === expected;
    results.push({
      path: l.path,
      tracked: l.tracked,
      validator: l.validator,
      backed_up: l.lines.length,
      appended: toAppend.length,
      already_present: present,
      rejected: rej,
      balanced,
    });
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCli(argv) {
  try {
    const { values } = nodeParseArgs({
      args: argv,
      options: {
        'repo-root': { type: 'string' },
        onto: { type: 'string' },
        apply: { type: 'boolean', default: false },
        resume: { type: 'string' },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    return { values };
  } catch (err) {
    return { error: err.message };
  }
}

function planView(plan) {
  return {
    branch: plan.branch,
    head: plan.head,
    onto: plan.ontoSpec,
    onto_sha: plan.ontoSha,
    up_to_date: plan.upToDate,
    fast_forward: plan.fastForward,
    behind: plan.behind,
    ledgers: plan.ledgers.map((l) => ({
      path: l.path,
      tracked: l.tracked,
      local_lines: l.lines.length,
      upstream_changes: Boolean(l.upstreamChanges),
      validator: l.validator ?? null,
    })),
    refusals: plan.refusals,
  };
}

function renderText(out) {
  const lines = [];
  const p = out.plan;
  if (p) {
    lines.push(
      `${TOOL}: ${p.branch ?? '(detached)'} ${p.head.slice(0, 8)} -> ${p.onto} ${p.onto_sha.slice(0, 8)}` +
        (p.up_to_date ? ' (up to date)' : `, ${p.behind} commit(s) behind, fast-forward: ${p.fast_forward ? 'yes' : 'no'}`)
    );
    if (p.ledgers.length === 0) lines.push('  no ledger with local lines');
    for (const l of p.ledgers) {
      lines.push(
        `  ${l.path}  ${l.tracked ? 'tracked' : 'untracked'}  local lines: ${l.local_lines}  ` +
          `changed upstream: ${l.upstream_changes ? 'yes' : 'no'}  validator: ${l.validator}`
      );
    }
    for (const r of p.refusals) lines.push(`  REFUSED (${r.code}): ${r.detail}`);
  }
  for (const r of out.refusals ?? []) lines.push(`${TOOL}: REFUSED (${r.code}): ${r.detail}`);
  if (out.results) {
    for (const r of out.results) {
      lines.push(
        `  ${r.path}: backed up ${r.backed_up} = appended ${r.appended} + already present ${r.already_present}` +
          ` + rejected ${r.rejected}${r.balanced ? '' : '  ACCOUNT DOES NOT ADD UP'}`
      );
    }
  }
  if (out.backup_dir) lines.push(`  backup: ${out.backup_dir}`);
  if (out.message) lines.push(out.message);
  return lines.join('\n') + '\n';
}

const MESSAGES = (res) => {
  // #2356: a resume that found the merge still missing must not say "Caught up".
  // The next step names the backed-up --onto, not the upstream: the stopped run may have had its own --onto.
  const next = res.mergePending ? `run a normal catch-up (--apply --onto ${res.mergePending}) next.` : '';
  const pending = !res.mergePending
    ? ''
    : res.mergeUnverified
      ? ` Could not check whether the checkout is on ${res.mergePending.slice(0, 12)} (git merge-base failed): ${next}`
      : ` The checkout is not on ${res.mergePending.slice(0, 12)} yet: ${next}`;
  const done = pending ? 'Lines restored' : 'Caught up';
  return {
    [EXIT.OK]: res.note ? `Nothing to do: ${res.note}.` : `${done}.${pending}`,
    [EXIT.SYSTEM]: 'Merge failed; ledgers restored, backup kept.',
    [EXIT.REJECTED_LINES]: `${done}; rejected lines are in rejected.json in the backup folder.${pending}`,
    [EXIT.ACCOUNT_MISMATCH]: `Stopped with lines only in the backup; inspect it, then run --resume ${res.backupDir}.`,
  };
};

export async function main(argv = process.argv.slice(2)) {
  const { values, error } = parseCli(argv);
  if (error) {
    process.stderr.write(`[${TOOL}] ${error}\nRun with --help for usage.\n`);
    return EXIT.REFUSED;
  }
  if (values.help) {
    process.stdout.write(HELP);
    return EXIT.OK;
  }
  if (values.version) {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    process.stdout.write(`${pkg.version}\n`);
    return EXIT.OK;
  }
  const emit = (out, code) => {
    out.exit_code = code;
    process.stdout.write(values.json ? JSON.stringify(out) + '\n' : renderText(out));
    return code;
  };
  if (!values['repo-root']) {
    process.stderr.write(`[${TOOL}] --repo-root is required\nRun with --help for usage.\n`);
    return EXIT.REFUSED;
  }

  if (values.resume !== undefined) {
    if (values.apply || values.onto) {
      process.stderr.write(`[${TOOL}] --resume takes neither --apply nor --onto\nRun with --help for usage.\n`);
      return EXIT.REFUSED;
    }
    let res;
    try {
      res = await resumeCatchup({ repoRoot: path.resolve(values['repo-root']), backupDir: path.resolve(values.resume) });
    } catch (err) {
      const code = err instanceof Refusal ? EXIT.REFUSED : EXIT.SYSTEM;
      process.stderr.write(`[${TOOL}] ${err instanceof Refusal ? `refused (${err.code}): ` : ''}${err.message}\n`);
      return emit({ mode: 'resume', refusals: err instanceof Refusal ? [{ code: err.code, detail: err.message }] : [], error: err.message }, code);
    }
    if (res.error) process.stderr.write(`[${TOOL}] ${res.error} (backup: ${res.backupDir})\n`);
    return emit(
      {
        mode: 'resume',
        results: res.results,
        backup_dir: res.backupDir,
        error: res.error,
        merge_pending: res.mergePending ?? null,
        message: MESSAGES(res)[res.exitCode],
      },
      res.exitCode
    );
  }

  let plan;
  try {
    plan = planCatchup({ repoRoot: path.resolve(values['repo-root']), onto: values.onto });
  } catch (err) {
    if (err instanceof Refusal) {
      process.stderr.write(`[${TOOL}] refused (${err.code}): ${err.message}\n`);
      return emit({ mode: values.apply ? 'apply' : 'dry-run', refusals: [{ code: err.code, detail: err.message }] }, EXIT.REFUSED);
    }
    process.stderr.write(`[${TOOL}] ${err.message}\n`);
    return EXIT.SYSTEM;
  }

  const view = planView(plan);
  const mode = values.apply ? 'apply' : 'dry-run';
  if (plan.refusals.length > 0) {
    process.stderr.write(`[${TOOL}] refused: ${plan.refusals.map((r) => r.code).join(', ')}; nothing changed\n`);
    return emit({ mode, plan: view, message: 'Refused; nothing changed.' }, EXIT.REFUSED);
  }
  if (!values.apply) {
    return emit({ mode, plan: view, message: 'Dry run: nothing changed. Re-run with --apply to catch up.' }, EXIT.OK);
  }

  let res;
  try {
    res = await applyCatchup(plan);
  } catch (err) {
    const code = err instanceof Refusal ? EXIT.REFUSED : EXIT.SYSTEM;
    process.stderr.write(`[${TOOL}] ${err.message}\n`);
    return emit({ mode, plan: view, error: err.message }, code);
  }
  if (res.error) process.stderr.write(`[${TOOL}] ${res.error} (backup: ${res.backupDir})\n`);
  const message = MESSAGES(res)[res.exitCode];
  return emit(
    { mode, plan: view, results: res.results, backup_dir: res.backupDir, error: res.error, message },
    res.exitCode
  );
}

if (isMainModule(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`[${TOOL}] unexpected error: ${err?.stack ?? err}\n`);
      process.exitCode = EXIT.SYSTEM;
    }
  );
}
