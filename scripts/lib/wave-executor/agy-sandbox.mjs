import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from '../native-command.mjs';

/**
 * The write profile, passed with `sandbox-exec -p`. The same text lives in
 * `agy-sandbox.sb` beside this module for LSO agy.sh (`sandbox-exec -f`); a
 * test keeps both identical. It is inlined here because reading the file at
 * run time makes it a shipped asset, and one more file breaks the claude-full
 * edition's 505-file limit with --repo (measured 506, #2549).
 */
export const AGY_SANDBOX_PROFILE_TEXT = `; Limit agy writes for SO and LSO (#2549). Reads are not confined.
; WORKTREE is the writable checkout (RUN_TMP for reviews), RUN_TMP is
; private to this run, and HOME locates agy's runtime state.
(version 1)
(allow default)
(deny file-write*)
(allow file-write*
  (subpath (param "WORKTREE"))
  (subpath (param "RUN_TMP"))
  (subpath (string-append (param "HOME") "/.gemini/antigravity-cli"))
  (regex (string-append "^" (regex-quote (param "HOME")) "/\\\\.gemini/oauth_creds\\\\.json(\\\\.[^/]*)?$"))
  (subpath "/dev"))
(deny file-write*
  (literal (string-append (param "HOME") "/.gemini/antigravity-cli"))
  (literal (string-append (param "HOME") "/.gemini/antigravity-cli/settings.json"))
  (subpath (string-append (param "HOME") "/.gemini/antigravity-cli/bin"))
  (subpath (string-append (param "HOME") "/.gemini/antigravity-cli/builtin"))
  (subpath (string-append (param "HOME") "/.gemini/antigravity-cli/plugin_cli_shims"))
  (subpath (string-append (param "HOME") "/.gemini/antigravity-cli/updater")))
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

function canonical(value) {
  const resolved = absolute(value);
  return fs.existsSync(resolved) ? absolute(fs.realpathSync(resolved)) : resolved;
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

export function agySandboxPrefix({ worktree, runTmp, home }) {
  return [
    '-D', 'WORKTREE=' + canonical(worktree),
    '-D', 'RUN_TMP=' + canonical(runTmp),
    '-D', 'HOME=' + absolute(home),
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
    // Never truncate an existing probe or follow a dangling symlink.
    const exists = (file) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
    if (exists(inside) || exists(outside)) return failed;
    try {
      const result = spawnSyncFn(executable, [
        ...prefix, '/bin/sh', '-c', ': > "$1"; : > "$2"', 'sh', inside, outside,
      ], { stdio: 'ignore' });
      // The outside write must be refused, so sh ends non-zero; exit 0 means it
      // was written. The files decide too: inside present, outside absent.
      if (result.error || result.signal || !result.status || !exists(inside) || exists(outside)) return failed;
      return { ok: true };
    } finally {
      fs.rmSync(inside, { force: true });
      fs.rmSync(outside, { force: true });
    }
  } catch (error) {
    return error instanceof BadSandboxPath ? { ok: false, reason: error.message } : failed;
  }
}
