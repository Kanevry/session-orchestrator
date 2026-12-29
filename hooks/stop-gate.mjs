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
 * Runs only when BOTH hold, otherwise exits 0 without running a check (a
 * headless stop costs one git read of the config at HEAD, #2514):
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
 * file; the `max-attempts`-th red stop exits 0 with a `[blocked]`
 * `systemMessage` plus the event `orchestrator.stop_gate.blocked`, and resets
 * it. `stop_hook_active` is deliberately not used to reset the count:
 * whether it stays true after the tool calls of a continuation is not measured,
 * and a reset there would make the loop unbounded (the harness's own
 * 8-continuation cap resets on every tool call).
 *
 * The judged agent may not disarm the gate through a file it can write (#2514,
 * same reasoning as #2209):
 *   - Config: when the instruction file at HEAD arms the gate, that text alone
 *     decides (block and `*-command` values). The working copy decides only
 *     when HEAD does not arm it. Whole text, not key by key: commands have no
 *     order of strictness, and a broken extra entry in the working copy would
 *     make the gate fail open.
 *   - Counter: a value this gate never writes (not 1..max-attempts - 1) counts
 *     as 0. It is read BEFORE the checks run, so a check that wipes the file
 *     cannot restart the count.
 *   - Tree: config and counter stay at the launch root. The payload `cwd` only
 *     moves WHERE the checks run, and only into a linked worktree of the same
 *     repository; a `cd` into another repository changes nothing.
 *   - Switch: `stop-gate` is one of SAFETY_HOOKS, so project settings and
 *     owner.yaml cannot disable it, only the launch environment.
 * The loop ends because every red stop raises the count by one or lets Claude
 * go, as long as nothing resets the counter between two stops (see below).
 *
 * NAMED CEILINGS (BV-004):
 *   - Committing a changed config moves HEAD. There is no session-start commit
 *     the agent cannot rewrite: `head_sha` exists only in the events ledger
 *     inside the repo. Revisit when a start commit is recorded outside it.
 *   - What the command runs stays editable: package.json scripts, the tests, a
 *     check script (deleting it reads as "cannot start" and fails open, with a
 *     `systemMessage`). Same for an older, green worktree of this repository.
 *   - Writing `max-attempts - 1` into the counter saves tries, but the last
 *     stop still runs the checks and reports `[blocked]`. Deleting the file
 *     between two stops prolongs the loop; only the run's own limits
 *     (`--max-turns`, a timeout around `claude -p`) end that.
 *   - A counter path that cannot be written (a file or folder in its place, no
 *     write permission) ends the run at the first red stop, because the tries
 *     cannot be bounded. That end is reported as `[blocked]` too.
 *   - A worktree with relative back-pointers (`worktree.useRelativePaths`) is
 *     not recognised, see `linkedWorktreeSpot`; the launch root is checked.
 *   - Git unreadable (no repo, broken `.git`): the working copy decides.
 *   - Harness settings that act before this file runs (`disableAllHooks`, an
 *     `env` entry for CLAUDE_CODE_ENTRYPOINT in project settings): not measured.
 *
 * Entries name only `test-command` / `typecheck-command` / `lint-command`; a
 * literal command line is a configuration error (fail open), so the gate adds
 * no command surface of its own. The resolved commands run as argv
 * (`spawnInGroup([exe, ...args])`, `shell: false`), never through `sh -c` —
 * the #366 PRD named that as the RCE fix. A resolved command with shell
 * syntax is refused as a configuration error, because without a shell `&&` or
 * `|` would reach the program as a plain argument and burn every attempt.
 *
 * Native Windows: `npm`/`npx` start shell-free through
 * scripts/lib/native-command.mjs. A program present only as a `.cmd`/`.bat`
 * shim (pnpm from `npm i -g`) cannot start without cmd.exe; the gate fails open
 * and says so (#1743). Not measured on a Windows host.
 */

import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

import { isMainModule } from '../scripts/lib/is-main-module.mjs';
import { resolveInstructionFile } from '../scripts/lib/common.mjs';
import { getProjectDir, linkedWorktreeSpot } from '../scripts/lib/platform.mjs';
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
/** Bound for reading the config at HEAD; generous, because a timeout falls back to the working copy. */
const GIT_READ_TIMEOUT_MS = 10_000;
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
 * The first non-empty instruction file, or null if absent. CLAUDE.md before AGENTS.md:
 * only Claude Code registers this hook, and `SO_PLATFORM` could come from settings an
 * agent can write.
 * Let the caller report read errors instead of treating them as "off".
 *
 * @param {string} projectDir
 * @returns {string|null}
 */
function readConfigFile(projectDir) {
  const file = resolveInstructionFile(projectDir);
  return file ? readFileSync(file.path, 'utf8') : null;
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

/**
 * Red stops counted so far. The gate deletes the file at `maxAttempts`, so a
 * higher value is not its own and must not end the loop (#2514).
 *
 * @param {string} file
 * @param {number} maxAttempts
 */
function readAttempts(file, maxAttempts) {
  try {
    const n = JSON.parse(readFileSync(file, 'utf8'))?.attempts;
    return Number.isInteger(n) && n > 0 && n < maxAttempts ? n : 0;
  } catch {
    return 0;
  }
}

function clearCounter(file) {
  try {
    // A directory may have taken the counter's place.
    rmSync(file, { force: true, recursive: true });
  } catch { /* Cleanup must never change the check result. */ }
}

/**
 * The instruction text that governs this stop: HEAD when it arms the gate, else
 * the working copy (see the file header).
 *
 * @param {string} projectDir
 * @returns {Promise<string|null>}
 */
async function governingConfig(projectDir) {
  const { committedInstructionText } = await import('./config-protection.mjs');
  const committed = committedInstructionText(projectDir, GIT_READ_TIMEOUT_MS);
  return _parseStopGate(committed).enabled ? committed : readConfigFile(projectDir);
}

/**
 * Record a red end in the events ledger. Names the config key, not the command
 * line: the record may leave the host over the webhook.
 *
 * @param {string} projectDir
 * @param {object} payload
 */
async function recordBlocked(projectDir, payload) {
  try {
    const { emitEvent } = await import('../scripts/lib/events.mjs');
    await emitEvent('orchestrator.stop_gate.blocked', payload, { repoRoot: projectDir });
  } catch { /* best-effort: the systemMessage already carries the evidence */ }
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
  // First: an interactive session must not pay for the git read below.
  if (isInteractiveSession(env)) return { code: 0 };
  const content = await governingConfig(projectDir);
  if (content === null) return { code: 0 };
  const cfg = _parseStopGate(content);
  if (!cfg.enabled) return { code: 0 };

  const sessionId = rawPayloadSessionId(input);
  if (!sessionId) throw new StopGateConfigError('Stop payload carries no session id; attempts cannot be bounded');

  const kv = _parseKV(_extractConfigSection(content));
  const checks = cfg.commands.map((entry) => ({ entry, ...entryArgv(entry, kv) }));

  const counterFile = path.join(projectDir, '.orchestrator', 'runtime', 'stop-gate', `${sessionId}.json`);
  const attempts = readAttempts(counterFile, cfg.maxAttempts) + 1;
  // The tree the session works in after EnterWorktree (see the file header).
  const workDir = linkedWorktreeSpot(input?.cwd, projectDir) || projectDir;

  // Loaded only past both gates: the disabled path runs on every Stop of every
  // session and must stay cheap.
  const { projectCommandEnv, spawnInGroup } = await import('../scripts/lib/process-group.mjs');

  const budgetMs = Math.min(cfg.timeoutSeconds, HOOK_BUDGET_SECONDS) * 1000;
  const startedAt = Date.now();
  let failure = null;
  for (const check of checks) {
    const remainingMs = budgetMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      failure = { entry: check.entry, label: check.label, exitCode: 124, output: `stop-gate: time budget of ${budgetMs / 1000} s used up before this check`, timedOut: true };
      break;
    }
    const r = await spawnInGroup(check.argv, {
      cwd: workDir,
      env: { ...projectCommandEnv(env), SO_BOUNDED_WORKERS: '1' },
      timeoutMs: remainingMs,
      repoRoot: projectDir,
      sessionId,
    });
    // No pid: the program never started (ENOENT, EACCES). Not a red check.
    if (r.pid === -1) {
      const { commandMissingReason, windowsShimOnly } = await import('../scripts/lib/native-command.mjs');
      const reason = windowsShimOnly(check.argv[0], { env, cwd: workDir })
        ? commandMissingReason(check.argv[0], { env, cwd: workDir })
        : tail(r.fullOutput).split('\n').pop();
      throw new StopGateConfigError(`cannot start '${check.argv[0]}': ${reason}`);
    }
    if (r.exitCode !== 0) {
      failure = { entry: check.entry, label: check.label, exitCode: r.exitCode, output: r.fullOutput, timedOut: r.timedOut };
      break;
    }
  }

  if (!failure) {
    clearCounter(counterFile);
    return { code: 0 };
  }

  const endRed = async (why) => {
    await recordBlocked(projectDir, {
      session_id: sessionId,
      check: failure.entry,
      exit_code: failure.exitCode,
      attempts,
      timed_out: failure.timedOut,
    });
    return {
      code: 0,
      stdout: JSON.stringify({
        systemMessage: `stop-gate: [blocked] '${failure.label}' still failing after ${attempts} ${attempts === 1 ? 'try' : 'tries'} (exit ${failure.exitCode})${why}; Claude stopped with the check red.`,
      }),
    };
  };
  if (attempts >= cfg.maxAttempts) {
    clearCounter(counterFile);
    return endRed('');
  }
  // writeJsonAtomicSync creates the directory and never throws; it returns an
  // envelope. An unwritten counter would make every red stop attempt 1, so the
  // gate would hold Claude forever: let it stop instead.
  const written = writeJsonAtomicSync(counterFile, { attempts, updated: new Date().toISOString() }, { tmpPrefix: '.tmp-stop-gate', mode: 0o600 });
  if (!written.ok) return endRed(`, counter not writable (${written.error})`);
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
