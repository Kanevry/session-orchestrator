import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from '../native-command.mjs';

/**
 * The profile, passed with `sandbox-exec -p`. The same text lives in
 * `agy-sandbox.sb` beside this module for reading and comparing; a test keeps
 * both identical. It is inlined here because reading the file at run time makes
 * it a shipped asset, and one more file breaks the claude-full edition's
 * 505-file limit with --repo (measured 506, #2549).
 */
export const AGY_SANDBOX_PROFILE_TEXT = `; Limit what an agy run writes and which conversations it reads (#2549, #2589).
; WORKTREE is the writable checkout (RUN_TMP for report runs), RUN_TMP is
; private to this run, STATE is its own agy state folder (--gemini_dir), READ is
; the checkout it may read. GEMINI is the shared ~/.gemini, SHARED the
; antigravity-cli folder in it, both as real paths. Measure again when agy
; changes. LSO agy.sh has its own version of this profile.
(version 1)
(allow default)
(deny file-write*)
(allow file-write*
  (subpath (param "WORKTREE"))
  (subpath (param "RUN_TMP"))
  (subpath (param "STATE"))
  (subpath "/dev"))
; The conversation is filed from these folders after the run. A run must not
; swap one for a link. Renaming is file-write-unlink in Seatbelt.
(deny file-write-unlink
  (literal (param "STATE"))
  (literal (string-append (param "STATE") "/antigravity-cli"))
  (literal (string-append (param "STATE") "/antigravity-cli/conversations"))
  (literal (string-append (param "STATE") "/antigravity-cli/brain"))
  (literal (string-append (param "STATE") "/antigravity-cli/log")))
; Every rule here goes by path, so a clone or a second name could carry a closed
; file past it. Measured 2026-12-25: a clone of a whole foreign folder did.
(deny file-clone)
(deny file-link)
(allow file-link
  (subpath (param "WORKTREE"))
  (subpath (param "RUN_TMP"))
  (subpath (param "STATE")))
; Other reads stay open. The two rules below do not repeat file-write*: the
; self-test writes into a run folder and would then pass without the deny above.
(deny file-read-data
  (require-all
    (require-any (subpath (param "GEMINI")) (subpath (param "SHARED")))
    (require-not (literal (string-append (param "SHARED") "/antigravity-oauth-token")))
    (require-not (literal (string-append (param "SHARED") "/antigravity-oauth-token-unified")))
    (require-not (literal (string-append (param "SHARED") "/installation_id")))
    (require-not (literal (string-append (param "SHARED") "/settings.json")))
    (require-not (subpath (string-append (param "GEMINI") "/config")))
    (require-not (literal (string-append (param "GEMINI") "/GEMINI.md")))
    (require-not (literal (string-append (param "GEMINI") "/antigravity-ide/installation_id")))))
; Folders, state and stream logs of other runs, here and in LSO.
(deny file-read-data
  (require-all
    (require-any
      (regex "/so-foreign[^/]*/")
      (regex "/[^/]+[.]agy-state[^/]*/")
      (regex "/[^/]+[.]log[.]jsonl$")
      (regex "/agy-(lauf|lauf-tmp|arbeit)[.][^/]+/")
      (regex "/agy-antwort[.][^/]+$"))
    (require-not (subpath (param "READ")))
    (require-not (subpath (param "WORKTREE")))
    (require-not (subpath (param "RUN_TMP")))
    (require-not (subpath (param "STATE")))))
; A program in the profile must not make macOS start something outside it
; (#2577, measured in LSO on 2026-12-23: /usr/bin/open started an app that
; wrote outside, and sockets such as tmux's were reachable). This also refuses
; the run's own Unix sockets in these places. TCP, DNS, Mach services and
; sockets elsewhere stay open, because agy needs the network.
(deny lsopen)
(deny job-creation)
(deny appleevent-send)
(deny network-outbound
  (remote unix-socket (subpath (param "HOME")))
  (remote unix-socket (subpath "/private/tmp"))
  (remote unix-socket (subpath "/private/var/folders"))
  (remote unix-socket (path-literal "/private/var/run/docker.sock")))
`;
/** Absolute on purpose: the child env's PATH must not choose the confining binary. */
export const AGY_SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const executable = AGY_SANDBOX_EXEC;

class BadSandboxPath extends Error {
  constructor() {
    super('agy-sandbox-bad-path');
  }
}

function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) ||
      value.includes('\0') || /[\r\n]/.test(value)) throw new BadSandboxPath();
  return path.resolve(value);
}

/** Real path; for a missing one, that of its nearest existing parent. A deny rule on an alias protects nothing. */
export function canonical(value) {
  let base = absolute(value);
  const missing = [];
  while (!fs.existsSync(base) && path.dirname(base) !== base) {
    missing.unshift(path.basename(base));
    base = path.dirname(base);
  }
  return absolute(path.join(fs.realpathSync(base), ...missing));
}

/**
 * First executable `name` on a PATH value, as an absolute path, or null. Used
 * before a sandboxed start: under sandbox-exec a missing program is an exit
 * status, not ENOENT, and would otherwise read as a model failure.
 */
export function resolveOnPath(name, pathValue) {
  for (const dir of String(pathValue ?? '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch { /* not here */ }
  }
  return null;
}

/** agy 1.6.3 names its login file one way or the other, depending on when the login was made (#2598). */
const LOGIN_FILES = Object.freeze(['antigravity-cli/antigravity-oauth-token', 'antigravity-cli/antigravity-oauth-token-unified']);
/** What a run may use of the shared `~/.gemini`: login and settings, never a conversation. */
const SHARED_STATE = Object.freeze([
  ...LOGIN_FILES, 'antigravity-cli/installation_id', 'antigravity-cli/settings.json', 'config', 'GEMINI.md',
]);
const CONVERSATION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Check agy's login files by metadata; the content is never read. Every one
 * that exists has to pass: an open file beside a clean one gives the login
 * away just the same.
 *
 * @param {{ home: string, uid?: number }} args
 * @returns {{ ok: boolean, present: boolean }} `present` false: agy keeps its
 *   login elsewhere, in the macOS keychain for example. That is not an error.
 */
export function checkAgyLogin({ home, uid = process.getuid?.() }) {
  let found;
  try {
    found = LOGIN_FILES
      .map((name) => fs.lstatSync(path.join(home, '.gemini', name), { throwIfNoEntry: false }))
      .filter((stat) => stat !== undefined);
  } catch {
    return { ok: false, present: true }; // there, but not measurable: refuse like an open one
  }
  const safe = (stat) => stat.isFile() && stat.size > 0 && (stat.mode & 0o077) === 0 && stat.uid === uid;
  return { ok: found.every(safe), present: found.length > 0 };
}

/** Create the run's own agy state folder (#2589): empty, plus links to login and settings. */
export function createAgyState({ state, home }) {
  const own = path.join(state, 'antigravity-cli');
  for (const dir of [state, own, ...['conversations', 'brain', 'log'].map((name) => path.join(own, name))]) {
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  for (const name of SHARED_STATE) {
    const source = path.join(home, '.gemini', name);
    if (fs.existsSync(source)) fs.symlinkSync(source, path.join(state, name));
  }
}

/** Move one file or folder to a free path. False: not a plain one, the target exists, or it failed. */
function moveInto(source, target, kind) {
  try {
    const stat = fs.lstatSync(source);
    // A second hard link would leave the filed conversation writable from the worktree.
    if (kind === 'dir' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) return false;
    if (fs.lstatSync(target, { throwIfNoEntry: false })) return false;
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      if (kind === 'dir') fs.renameSync(source, target); // direct-rename:ok moves a folder, no write
      else {
        fs.linkSync(source, target); // unlike rename, never replaces a file
        fs.unlinkSync(source);
      }
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      fs.cpSync(source, target, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
      fs.rmSync(source, { recursive: true, force: true });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * File the run's conversation where agy keeps them, then drop the state folder
 * (#2589). It is kept so that what a run read can still be checked later.
 *
 * The run controls the content of `state`, so only plain files and folders named
 * by a conversation ID move, never a link and never over something existing: a
 * foreign `-wal` beside a database would be replayed into it.
 * CEILING (BV-004): links INSIDE a `brain/<id>` folder move along unchecked.
 * REVISIT TRIGGER: something that follows them.
 *
 * @returns {{ conversationId: string|null, left: string|null }} the ID to book
 *   (null when the shared folder already had it, because cleanup deletes what is
 *   booked) and the folder that still holds something.
 */
export function fileAgyState({ state, home, conversationId = null }) {
  const sealed = `${state}.sealed`;
  try {
    // Out of the path the profile allows first, like the worktree: a process
    // that survived the run can then no longer swap anything in here.
    fs.renameSync(state, sealed); // direct-rename:ok moves a folder, no write
  } catch {
    return { conversationId: null, left: state };
  }
  const own = path.join(sealed, 'antigravity-cli');
  const shared = path.join(home, '.gemini', 'antigravity-cli');
  const list = (name) => {
    try {
      const dirs = [own, path.join(own, name)];
      return dirs.every((dir) => fs.lstatSync(dir).isDirectory()) ? fs.readdirSync(dirs[1]) : [];
    } catch {
      return [];
    }
  };
  const taken = (part) => {
    try {
      return fs.lstatSync(path.join(shared, part), { throwIfNoEntry: false }) !== undefined;
    } catch {
      return true;
    }
  };
  const dbParts = (id) => ['.db', '.db-wal', '.db-shm'].map((end) => `conversations/${id}${end}`);
  const isTaken = (id) => [...dbParts(id), `brain/${id}`].some(taken);

  const databases = list('conversations').flatMap((name) => /^(.+)[.]db(?:-wal|-shm)?$/.exec(name)?.[1] ?? []);
  const ids = [...new Set([...databases, ...list('brain')])].filter((id) => CONVERSATION_ID.test(id));
  // agy names the ID only at the end, so an aborted run takes its newest own one.
  // Null: the run closed the folder. That must not end the dispatch without a record.
  const statOwn = (part) => {
    try {
      return fs.lstatSync(path.join(own, part), { throwIfNoEntry: false });
    } catch {
      return null;
    }
  };
  const changedAt = (id) => statOwn(dbParts(id)[0])?.mtimeMs ?? 0;
  let booked = conversationId ?? [...ids].sort((a, b) => changedAt(b) - changedAt(a))[0] ?? null;
  if (booked !== null && isTaken(booked)) booked = null;

  let complete = true;
  const move = (part, kind, target = part) => {
    if (statOwn(part) === undefined) return true;
    const moved = moveInto(path.join(own, part), path.join(shared, target), kind);
    complete &&= moved;
    return moved;
  };
  for (const id of ids) {
    if (isTaken(id)) {
      complete = false;
      continue;
    }
    const [db, ...journals] = dbParts(id);
    if (move(db, 'file')) for (const part of journals) move(part, 'file');
    move(`brain/${id}`, 'dir');
  }
  for (const name of list('log')) {
    // Two runs in the same second share the name, so the PID goes into it.
    const stem = /^(cli-[0-9_]+)[.]log$/.exec(name)?.[1];
    if (stem) move(`log/${name}`, 'file', `log/${stem}-${process.pid}.log`);
  }
  try {
    if (!complete) {
      // A renewed login is a file here instead of the link.
      for (const name of fs.readdirSync(own)) {
        if (name.startsWith('antigravity-oauth-token')) fs.rmSync(path.join(own, name), { force: true });
      }
      return { conversationId: booked, left: sealed };
    }
    fs.rmSync(sealed, { recursive: true, force: true });
    return { conversationId: booked, left: null };
  } catch {
    return { conversationId: booked, left: sealed };
  }
}

/**
 * @param {object} paths
 * @param {string} paths.worktree writable folder
 * @param {string} paths.runTmp the run's private temp folder, writable
 * @param {string} [paths.state] the run's agy state folder, writable
 * @param {string} [paths.readable] checkout the program reads but may not write
 * @param {string} paths.home the account's home: its `.gemini` is what gets closed
 */
export function agySandboxPrefix({ worktree, runTmp, state = runTmp, readable = worktree, home }) {
  const gemini = path.join(absolute(home), '.gemini');
  return [
    '-D', 'WORKTREE=' + canonical(worktree),
    '-D', 'RUN_TMP=' + canonical(runTmp),
    '-D', 'STATE=' + canonical(state),
    '-D', 'READ=' + canonical(readable),
    '-D', 'HOME=' + canonical(home),
    '-D', 'GEMINI=' + canonical(gemini),
    '-D', 'SHARED=' + canonical(path.join(gemini, 'antigravity-cli')),
    '-p', AGY_SANDBOX_PROFILE_TEXT,
  ];
}

export function agySandboxSelfTest({
  runTmp, home, outsidePath, spawnSyncFn = spawnSync, platform = process.platform,
}) {
  if (platform !== 'darwin') return { ok: false, reason: 'agy-sandbox-unsupported-platform' };
  if (!fs.existsSync(executable)) return { ok: false, reason: 'agy-sandbox-unavailable' };

  const failed = { ok: false, reason: 'agy-sandbox-selftest-failed' };
  try {
    const prefix = agySandboxPrefix({ worktree: runTmp, runTmp, home });
    const inside = path.join(absolute(runTmp), '.sandbox-selftest');
    const outside = absolute(outsidePath);
    // Stands for the stream log of another run; the listing is that of the real shared state.
    const bait = `${outside}.log.jsonl`;
    const leaks = [`${inside}.log`, `${inside}.list`];
    // Never truncate an existing probe or follow a dangling symlink.
    const exists = (file) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    if ([inside, outside, bait, ...leaks].some(exists)) return failed;
    try {
      fs.writeFileSync(bait, 'x', { flag: 'wx', mode: 0o600 });
      const result = spawnSyncFn(executable, [
        ...prefix, '/bin/sh', '-c', 'cat "$3" > "$1.log"; ls -a "$4" > "$1.list"; : > "$1"; : > "$2"',
        'sh', inside, outside, bait, path.join(home, '.gemini', 'antigravity-cli'),
      ], { stdio: 'ignore' });
      // The outside write must be refused, so sh ends non-zero; exit 0 means it
      // was written. The files decide too: inside present, outside absent.
      if (result.error || result.signal || !result.status || !exists(inside) || exists(outside)) return failed;
      // Both reads must have been tried and must have brought nothing.
      if (leaks.some((file) => !exists(file) || fs.statSync(file).size > 0)) return failed;
      return { ok: true };
    } finally {
      for (const file of [inside, outside, bait, ...leaks]) fs.rmSync(file, { force: true });
    }
  } catch (error) {
    return error instanceof BadSandboxPath ? { ok: false, reason: error.message } : failed;
  }
}
