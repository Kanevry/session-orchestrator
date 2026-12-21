#!/usr/bin/env node
/**
 * stop-gate.mjs — Stop hook that keeps a HEADLESS run working while its checks
 * are red (#2513, successor of #366).
 *
 * Separate from `on-stop.mjs` on purpose: that hook is telemetry and always
 * exits 0; this one is a gate. Pattern from Anthropic's "Rethinking Claude Code
 * best practices" (2026-12-16): run the checks on Stop, exit 2 with the output
 * on stderr while they fail, let Claude stop after a bounded number of tries.
 *
 * Runs only when BOTH hold, otherwise exits 0 at once without spawning:
 *   (a) `stop-gate.enabled: true` in `## Session Config` (default off), and
 *   (b) nobody can answer in this session: `isInteractiveSession()` is false
 *       (CI markers or `CLAUDE_CODE_ENTRYPOINT=sdk-*`, i.e. `claude -p` as
 *       autopilot starts it). Interactive sessions on the M4 run no heavy gates.
 *
 * Exit codes (Claude Code Stop contract, code.claude.com/docs/en/hooks):
 *   0 — Claude may stop: checks green, gate inactive, attempts used up, or an
 *       error inside this hook.
 *   2 — Claude must not stop; it reads stderr and tries again.
 *   Never 1: any other code counts as a broken hook, Claude stops without a
 *   retry and the harness reports the hook as failed in EVERY session. A gate
 *   that cannot run therefore fails OPEN with one stderr line.
 *
 * On exit 2 stdout carries a one-line `systemMessage` JSON (never
 * `continue: false`, which would override exit 2 and end the turn). Claude Code
 * reads a Stop exit 2 with BLANK stdout and `No such file` / `can't open` in
 * stderr as a missing hook script and downgrades it to non-blocking — test
 * output contains those words routinely, so stdout must never be blank there.
 *
 * Attempts are counted per session in
 * `.orchestrator/runtime/stop-gate/<session-uuid>.json`. Green deletes the
 * file; the `max-attempts`-th red stop exits 0 with a `systemMessage` and
 * resets it. `stop_hook_active` is deliberately not used to reset the count:
 * whether it stays true after the tool calls of a continuation is not measured,
 * and a reset there would make the loop unbounded (the harness's own
 * 8-continuation cap resets on every tool call).
 *
 * Entries name only `test-command` / `typecheck-command` / `lint-command`; a
 * literal command line is a configuration error (fail open), so the gate adds
 * no command surface of its own. The resolved commands run as argv
 * (`spawnInGroup([exe, ...args])`, `shell: false`), never through `sh -c` —
 * the #366 PRD named that as the RCE fix. A resolved command with shell
 * syntax is refused as a configuration error, because without a shell `&&` or
 * `|` would reach the program as a plain argument and burn every attempt.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { isMainModule } from '../scripts/lib/is-main-module.mjs';
import { getProjectDir } from '../scripts/lib/platform.mjs';
import { writeJsonAtomicSync } from '../scripts/lib/io.mjs';
import { isInteractiveSession } from '../scripts/lib/telemetry/consent.mjs';
import { _extractConfigSection, _parseKV, GATE_COMMAND_KEYS } from '../scripts/lib/config/section-extractor.mjs';
import { _parseStopGate } from '../scripts/lib/config/stop-gate.mjs';
import { shouldRunHook } from './_lib/profile-gate.mjs';
import { rawPayloadSessionId } from './_lib/hook-root.mjs';

/**
 * Hard ceiling for one stop, below the `timeout` of this hook in hooks.json
 * (1800 s). A hook killed at that timeout renders no decision and Claude stops,
 * so the hook must end first; 90 s cover the kill ladder of a timed-out command
 * (SIGTERM, 10 s grace, SIGKILL, verify) and the write of the counter.
 */
export const HOOK_BUDGET_SECONDS = 1800 - 90;
const TAIL_LINES = 80;
const TAIL_CHARS = 8000;
const LITERAL_REFUSED = 'literal commands are not allowed, use test-command|typecheck-command|lint-command';
const BLOCKED_SENTENCE = "If a check is wrong or you can't reach something, don't work around it. Say what's blocking you.";
// Characters that only a shell gives meaning to. Refused instead of passed
// through as literal arguments (see the file header).
const SHELL_SYNTAX = /[|&;<>()$`\\"'*?[\]{}\n]/;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** Thrown for a condition that makes the gate unable to judge; the caller fails open. */
class StopGateConfigError extends Error {}

/**
 * Read stdin to EOF; parsed JSON or null.
 * @returns {Promise<object|null>}
 */
function readStdinJson() {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => resolve(null), 5_000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      const raw = chunks.join('').trim();
      if (!raw) return resolve(null);
      try { resolve(JSON.parse(raw)); } catch { resolve(null); }
    });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(null); });
    process.stdin.resume();
  });
}

/**
 * The Session Config host file: CLAUDE.md, else AGENTS.md. Null when neither
 * exists (nothing configured, gate off). A file that exists but cannot be read
 * throws, so the caller reports it instead of treating it as "off".
 *
 * @param {string} projectDir
 * @returns {string|null}
 */
function readConfigFile(projectDir) {
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const file = path.join(projectDir, name);
    if (existsSync(file)) return readFileSync(file, 'utf8');
  }
  return null;
}

/**
 * Turn one configured entry into argv. Only `test-command` / `typecheck-command`
 * / `lint-command` are accepted; each resolves to that Session Config value.
 * A literal command line is refused: `.claude/rules/security.md` § Session
 * Config Command Trust lists the sanctioned command surfaces, and a new one
 * here would run outside Claude's permission check and sandbox (#2513, review
 * note 467630 M1).
 *
 * Splits on whitespace only; quoting is not interpreted (same rule as
 * `commandArgv` in scripts/lib/ux-grill/offload.mjs). A check that needs a
 * shell belongs in a script in the repo, named here.
 *
 * @param {string} entry
 * @param {Map<string, string>} kv  Session Config key/values
 * @returns {{ label: string, argv: string[] }}
 */
export function entryArgv(entry, kv) {
  if (!GATE_COMMAND_KEYS.includes(entry)) throw new StopGateConfigError(LITERAL_REFUSED);
  const source = kv.get(entry);
  if (typeof source !== 'string' || source.trim() === '') {
    throw new StopGateConfigError(`'${entry}' has no value in Session Config`);
  }
  const argv = source.trim().split(/\s+/);
  if (SHELL_SYNTAX.test(source) || ENV_ASSIGNMENT.test(argv[0]) || argv.some((t) => t.startsWith('~'))) {
    throw new StopGateConfigError(`'${source}' needs a shell (quotes, pipes, &&, redirects, globs, VAR=); put it in a script`);
  }
  return { label: source.trim(), argv };
}

/** @param {string} text */
function tail(text) {
  const lines = String(text ?? '').trim().split('\n').slice(-TAIL_LINES).join('\n');
  if (lines === '') return '(no output)';
  return lines.length > TAIL_CHARS ? lines.slice(-TAIL_CHARS) : lines;
}

/** @param {string} file */
function readAttempts(file) {
  try {
    const n = JSON.parse(readFileSync(file, 'utf8'))?.attempts;
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Decide one Stop. Returns the exit code and what to print; never throws for
 * a red check, throws StopGateConfigError (or anything else) when it cannot judge.
 *
 * @param {object|null} input  Stop hook payload
 * @param {{ env?: NodeJS.ProcessEnv, projectDir?: string }} [ctx]
 * @returns {Promise<{ code: 0|2, stdout?: string, stderr?: string }>}
 */
export async function decideStop(input, { env = process.env, projectDir = getProjectDir() } = {}) {
  const content = readConfigFile(projectDir);
  if (content === null) return { code: 0 };
  const cfg = _parseStopGate(content);
  if (!cfg.enabled) return { code: 0 };
  if (isInteractiveSession(env)) return { code: 0 };

  const sessionId = rawPayloadSessionId(input);
  if (!sessionId) throw new StopGateConfigError('Stop payload carries no session id; attempts cannot be bounded');

  const kv = _parseKV(_extractConfigSection(content));
  const checks = cfg.commands.map((entry) => entryArgv(entry, kv));

  // Loaded only past both gates: the disabled path runs on every Stop of every
  // session and must stay cheap.
  const { projectCommandEnv, spawnInGroup } = await import('../scripts/lib/process-group.mjs');

  const budgetMs = Math.min(cfg.timeoutSeconds, HOOK_BUDGET_SECONDS) * 1000;
  const startedAt = Date.now();
  let failure = null;
  for (const check of checks) {
    const remainingMs = budgetMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      failure = { label: check.label, exitCode: 124, output: `stop-gate: time budget of ${budgetMs / 1000} s used up before this check` };
      break;
    }
    const r = await spawnInGroup(check.argv, {
      cwd: projectDir,
      env: { ...projectCommandEnv(env), SO_BOUNDED_WORKERS: '1' },
      timeoutMs: remainingMs,
      repoRoot: projectDir,
      sessionId,
    });
    // No pid: the program never started (ENOENT, EACCES). Not a red check.
    if (r.pid === -1) {
      throw new StopGateConfigError(`cannot start '${check.argv[0]}': ${tail(r.fullOutput).split('\n').pop()}`);
    }
    if (r.exitCode !== 0) {
      failure = { label: check.label, exitCode: r.exitCode, output: r.fullOutput, timedOut: r.timedOut };
      break;
    }
  }

  const counterFile = path.join(projectDir, '.orchestrator', 'runtime', 'stop-gate', `${sessionId}.json`);
  if (!failure) {
    rmSync(counterFile, { force: true });
    return { code: 0 };
  }

  const attempts = readAttempts(counterFile) + 1;
  if (attempts >= cfg.maxAttempts) {
    rmSync(counterFile, { force: true });
    return {
      code: 0,
      stdout: JSON.stringify({
        systemMessage: `stop-gate: '${failure.label}' still failing after ${attempts} tries (exit ${failure.exitCode}); Claude stopped with the check red.`,
      }),
    };
  }
  // writeJsonAtomicSync creates the directory and never throws; it returns an
  // envelope. An unwritten counter would make every red stop attempt 1, so the
  // gate would hold Claude forever: let it stop instead.
  const written = writeJsonAtomicSync(counterFile, { attempts, updated: new Date().toISOString() }, { tmpPrefix: '.tmp-stop-gate', mode: 0o600 });
  if (!written.ok) {
    return {
      code: 0,
      stdout: JSON.stringify({ systemMessage: `stop-gate: counter not writable (${written.error}), letting Claude stop` }),
    };
  }
  const why = failure.timedOut ? 'timed out' : `exited ${failure.exitCode}`;
  return {
    code: 2,
    stdout: JSON.stringify({ systemMessage: `stop-gate: '${failure.label}' ${why} (attempt ${attempts}/${cfg.maxAttempts})` }),
    stderr: `stop-gate: '${failure.label}' ${why} — attempt ${attempts} of ${cfg.maxAttempts}. Last output:\n${tail(failure.output)}\n\n${BLOCKED_SENTENCE}\n`,
  };
}

async function main() {
  let result;
  try {
    result = await decideStop(await readStdinJson());
  } catch (err) {
    // Fail open (see header): exit 1 would mark the hook broken in every session.
    // stderr alone is invisible in `claude -p` on exit 0; the systemMessage
    // makes a misconfigured gate show up in the run's output.
    const reason = err?.message ?? String(err);
    process.stderr.write(`stop-gate: not run (${reason})\n`);
    result = { code: 0, stdout: JSON.stringify({ systemMessage: `stop-gate: not run (${reason})` }) };
  }
  if (result.stdout) process.stdout.write(`${result.stdout}\n`);
  if (result.stderr) process.stderr.write(result.stderr);
  return result.code;
}

// Entry guard (#1393): a bare import() must neither run main() nor exit the
// importer; the profile gate sits inside for the same reason.
if (isMainModule(import.meta.url)) {
  if (!shouldRunHook('stop-gate')) process.exit(0);
  main().then((code) => process.exit(code), () => process.exit(0));
}
