/**
 * The one place that starts `glab`/`gh` for its callers (#1178).
 *
 * A call is never retried automatically: a create that timed out may already
 * have reached the server, and a second try would file the issue twice.
 */

import { execFileSync } from '../native-command.mjs';

/** Generous limit for one CLI call; a call that hits it is a failure. */
const TIMEOUT_MS = 120_000;

/**
 * Run a CLI command and return { ok, stdout, stderr }. Never throws.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {typeof execFileSync} [execFile] injectable executor (tests)
 * @returns {{ ok: boolean, stdout: string, stderr: string }}
 */
export function runCli(cmd, args, execFile = execFileSync) {
  try {
    const stdout = execFile(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TIMEOUT_MS,
      // With the default SIGTERM, Node waits on for a child that ignores it.
      killSignal: 'SIGKILL',
    });
    return { ok: true, stdout: String(stdout ?? ''), stderr: '' };
  } catch (err) {
    let stderr =
      err && err.stderr ? String(err.stderr) : err && err.message ? String(err.message) : 'unknown error';
    if (err?.code === 'ETIMEDOUT') {
      // Partial output must not hide why the call failed.
      const partial = err.stderr ? `\n${err.stderr}` : '';
      stderr = `${cmd} timed out after ${TIMEOUT_MS / 1000} s; the call may still have taken effect${partial}`;
    }
    const stdout = err && err.stdout ? String(err.stdout) : '';
    return { ok: false, stdout, stderr };
  }
}
