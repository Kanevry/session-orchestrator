#!/usr/bin/env node
/**
 * loop-guard.mjs — PostToolUse + PostToolUseFailure hook that detects runaway tool loops.
 *
 * Issue #619 (ecc-analysis). Lean, warn-only, NON-BLOCKING. Maintains a
 * per-session ring buffer of the last `window` (~5) {tool, argsHash} pairs and
 * injects an `additionalContext` loop-warning when the same (tool+argsHash)
 * recurs >= `threshold` (3) times inside that window. After firing, the ring is
 * reset (cooldown) so the next `threshold` identical calls are needed to
 * re-warn. NO cost / rate-table logic — that is explicitly out of scope.
 *
 * Failed calls (#2434): Claude Code delivers a failed call ONLY on
 * PostToolUseFailure, so on PostToolUse the guard never saw the costliest
 * loop — one failing command, retried. Wired on that event too, a failure is
 * counted on a separate `failures` ring keyed on tool + failureSignature()
 * (normalised error line, not the call's arguments); `threshold` equal
 * signatures inside the last `window` failures (FAILURE_TTL_MS) warn once. Not
 * counted: interrupts, failures without a line that carries a strong marker
 * (with or without output), and lines that only count (`0 failed`, a runner
 * total such as `Tests  1 failed`). Claude Code only: no other harness
 * delivers the `error` text (scripts/lib/validate/check-hooks-symmetry.mjs).
 *
 * Decision flow:
 *   1. shouldRunHook('loop-guard') gate — exit 0 when disabled via profile.
 *   2. Read JSON payload from stdin (null-on-failure; never throws).
 *   3. Session Config gate: read CLAUDE.md/AGENTS.md `loop-guard.enabled` —
 *      exit 0 when explicitly false.
 *   4. Key the ring buffer on session_id (fallback parent_session_id, then
 *      'default') plus the payload's agent_id when the call comes from a
 *      subagent (#2435): parallel wave agents of one session no longer share
 *      (and overwrite) one ring. Both rings live in that file, so the failure
 *      ring is per agent too. Tools that repeat by design (REPEAT_BY_DESIGN)
 *      never enter the success ring. The ring hashes tool_input via sha256
 *      (first 16 hex chars; a tmp file compared only with itself). The event carries the keyed
 *      host-local mark `hashCommand('args:' + JSON.stringify(tool_input))`
 *      instead: an unsalted digest of `{"command":…}` is reversible by
 *      dictionary (#1915, same class as `command_hash` #1880).
 *   5. Read → push → truncate to `window` → atomic write. On fire, emit
 *      additionalContext + an orchestrator.loop.warning event, then reset the
 *      ring (cooldown).
 *   6. Output: hookSpecificOutput JSON on fire; nothing otherwise.
 *
 * Exit codes: 0 always (informational, never blocking).
 */

import { shouldRunHook } from './_lib/profile-gate.mjs';
import { isMainModule } from '../scripts/lib/is-main-module.mjs';

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { getProjectDir } from '../scripts/lib/platform.mjs';
import { emitEvent } from '../scripts/lib/events.mjs';
import { hashCommand } from './_lib/command-hash.mjs';
import { writeJsonAtomicSync } from '../scripts/lib/io.mjs';
import { _parseLoopGuard } from '../scripts/lib/config/loop-guard.mjs';

// ---------------------------------------------------------------------------
// stdin reading (inline null-on-failure — PostToolUse hooks never throw)
// ---------------------------------------------------------------------------

/**
 * Read stdin to EOF (best-effort). Returns parsed JSON or null on failure.
 * Uses a 5 s timeout consistent with the Claude Code hook contract.
 *
 * @returns {Promise<object|null>}
 */
function readStdinJson() {
  return new Promise((resolve) => {
    if (process.stdin.readableEnded || process.stdin.closed) {
      resolve(null);
      return;
    }
    const chunks = [];
    const timer = setTimeout(() => { resolve(null); }, 5_000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      const raw = chunks.join('').trim();
      if (!raw) { resolve(null); return; }
      try { resolve(JSON.parse(raw)); } catch { resolve(null); }
    });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(null); });
    process.stdin.resume();
  });
}

// ---------------------------------------------------------------------------
// config gate
// ---------------------------------------------------------------------------

/**
 * Read `loop-guard.*` from CLAUDE.md (or AGENTS.md) at the project root. Cheap
 * inline read — avoids importing the full config orchestrator from a hot hook
 * path. Default ON (enabled:true): a read failure resolves to the parser
 * defaults. Mirrors the isEnabled() shape in
 * hooks/post-subagent-discovery-validator.mjs.
 *
 * @returns {Promise<{ enabled: boolean, threshold: number, window: number }>}
 */
async function loadConfig() {
  const candidates = [
    path.join(getProjectDir(), 'CLAUDE.md'),
    path.join(getProjectDir(), 'AGENTS.md'),
  ];
  for (const file of candidates) {
    try {
      const content = await fs.readFile(file, 'utf8');
      return _parseLoopGuard(content);
    } catch {
      // missing or unreadable — try next candidate
    }
  }
  // No CLAUDE.md/AGENTS.md → parser defaults (enabled:true, threshold:3, window:5).
  return _parseLoopGuard('');
}

// ---------------------------------------------------------------------------
// ring-buffer helpers
// ---------------------------------------------------------------------------

/**
 * Resolve the ring-buffer storage directory. The env override is REQUIRED for
 * test isolation — without it, parallel test runs would share os.tmpdir() and
 * collide on session-id keys.
 *
 * @returns {string}
 */
function ringDir() {
  return process.env.SO_LOOP_GUARD_DIR || os.tmpdir();
}

/**
 * Resolve the session key for the ring buffer. Precedence:
 *   session_id → parent_session_id → 'default'.
 *
 * @param {object|null} input
 * @returns {string}
 */
function resolveSessionKey(input) {
  if (input) {
    if (typeof input.session_id === 'string' && input.session_id.length > 0) {
      return input.session_id;
    }
    if (typeof input.parent_session_id === 'string' && input.parent_session_id.length > 0) {
      return input.parent_session_id;
    }
  }
  return 'default';
}

/**
 * The ring key: session key plus the subagent's `agent_id` when the payload
 * carries one (#2435). Claude Code puts `agent_id` on every hook event fired
 * inside a subagent and omits it on the main thread (measured on 2.1.270, see
 * classifyCaller in scripts/lib/session-identity/own-session.mjs). Without a usable
 * `agent_id` the key stays the session key, so the main thread keeps its previous ring.
 *
 * @param {object|null} input
 * @returns {string}
 */
function resolveRingKey(input) {
  const sessionKey = resolveSessionKey(input);
  const agentId = input?.agent_id;
  if (typeof agentId !== 'string' || agentId.trim() === '') return sessionKey;
  return `${sessionKey}__agent_${agentId.trim().slice(0, 64)}`;
}

/**
 * Tools that repeat by design and never count as a loop on the success ring
 * (#2435). Measured 2026-12-11 over all orchestrator.loop.warning events of
 * this repo incl. _archive (22 warnings since 2026-09-29): 12 fell on these
 * three — waiting for a dispatched agent (Codex `collaborationwait_agent`, 6),
 * handing a subagent's result back (`SubagentHandback`, 4) and yielding the
 * turn (`Yield`, 2). Calling them again with the same arguments is the
 * protocol, not a runaway loop. Exact names only; extend after a measurement.
 */
const REPEAT_BY_DESIGN = new Set(['collaborationwait_agent', 'SubagentHandback', 'Yield']);

/**
 * Sanitize a session id to the safe filename charset [A-Za-z0-9_-]. Any other
 * character is replaced with '_'. Keeps the per-session ring files collision-
 * resistant without traversing directories.
 *
 * @param {string} sessionKey
 * @returns {string}
 */
function sanitizeSessionId(sessionKey) {
  return sessionKey.replace(/[^A-Za-z0-9_-]/g, '_');
}

/**
 * Absolute path to this session's ring-buffer file.
 *
 * @param {string} sessionKey
 * @returns {string}
 */
function ringPath(sessionKey) {
  return path.join(ringDir(), `so-loop-guard-${sanitizeSessionId(sessionKey)}.json`);
}

/**
 * Read the ring-buffer state. Starts fresh on any read/parse failure.
 *
 * @param {string} filePath
 * @returns {Promise<{ recent: Array<{tool: string, hash: string}>, lastWarn: object|null }>}
 */
async function readRing(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    // Non-object entries dropped here, for both rings: one `null` made every
    // later `e.tool` / `e.at` throw, and the hook went silent for good, since
    // the throwing path never rewrote the file (#2434 review).
    const entries = (v) => (Array.isArray(v) ? v.filter((e) => e !== null && typeof e === 'object') : []);
    const recent = entries(parsed?.recent);
    const failures = entries(parsed?.failures);
    const lastWarn = parsed && typeof parsed.lastWarn === 'object' ? parsed.lastWarn : null;
    return { recent, failures, lastWarn };
  } catch {
    return { recent: [], failures: [], lastWarn: null };
  }
}

// Lines Claude Code adds around a failed call's output (docs: hooks.md
// § PostToolUseFailure input): the `Exit code N` first line, the
// middle-truncation marker and its own timeout line. They say nothing about
// WHICH failure this is, so they never enter the signature.
const FRAMING_LINE = /^(exit code -?\d+|\.\.\. \[\d+ characters truncated\] \.\.\.|command timed out after .*)$/i;
// Strong failure markers only, after TokenEconomizer's ERR_RE (loopguard/state.py):
// a bare 'fail'/'error' substring also matches success summaries such as this
// repo's own vitest preamble `257 passed, 0 failed` — which would make every red
// `npm test` share one signature. Zero-count summary lines are skipped outright.
const ERROR_LINE = /\b\w*Error\b|\bTraceback\b|\bException\b|\bFAILED\b|\bFAIL\b|\bnot ok\b|\bassert|\bfatal:|ERR!|command not found|not found:|no such file|cannot find|permission denied|\bdenied\b|\bnot unique\b|did not match/i;
const ZERO_COUNT = /\b0 (failed|failures?|errors?)\b|\bpassed\b.*\b0 failed\b/i;
// Runner summaries that only COUNT failures (#2434 review): ERROR_LINE is
// case-insensitive, so `failed` in them is a marker, and vitest prints two of
// them (`❯ <file> (2 tests | 1 failed)`, `⎯ Failed Tests 1 ⎯`) BEFORE the
// failing test. Paths and numbers normalised, every red run then shared one
// signature. The same holds for its unhandled-error banner (`Vitest caught 1
// unhandled error …`), printed before the error itself. Shapes measured on
// vitest 5.1 (tests/fixtures/loop-guard/), and the jest, pytest and tsc
// totals of the same form.
const SUMMARY_LINE = /\(\d+ tests? \| \d+ failed\b|⎯+ failed (tests|suites) \d+ ⎯+|^(test files|tests)\s+\d+ failed\b|^errors\s+\d+ errors?\b|^vitest (caught|found) \d+ |^(test suites|tests|snapshots):\s+\d+ failed\b|^=+ .*\b\d+ (failed|errors?)\b.*=+$|^found \d+ errors?\b/i;
// A vitest/jest per-test header (` FAIL  <file> > <test>`, jest: ` FAIL <file>`).
// It names the test, not the failure: the error line beneath it does. Upper
// case only — the lower-case word belongs to the summaries above.
const RUNNER_HEADER = /^FAIL\s+\S/;
// Lines are cut to this length BEFORE any regex: the path pattern backtracks
// quadratically on a long run without `/` (100 000 chars: 4.6 s against the
// 5 s hook timeout; cut to 1 000: about 1 ms, #2434 review). A failure that
// differs only after 1 000 characters of one line is one failure here.
const MAX_LINE_CHARS = 1000;
// Failures older than this leave the ring (#2434). Ceiling: a wall-clock bound
// stands in for TE's per-turn reset, which needs a UserPromptSubmit hook. The
// per-agent keying of #2435 is done; revisit when a per-prompt reset is
// measured to matter (#2435 item 3).
const FAILURE_TTL_MS = 15 * 60 * 1000;

/**
 * The normalised identity of a failure (#2434), after TokenEconomizer's
 * `loopguard/state.py` failure signature: the first error-looking line of the
 * output that carries a strong marker (ERROR_LINE), lower-cased, with paths,
 * hex runs and numbers replaced, so the same failure from a reworded command,
 * another line number or a temp path still matches. Returns null when no line
 * carries a marker — a bare `Exit code 1` (grep without a match, `test -f`)
 * identifies nothing, and counting it would group unrelated calls.
 *
 * @param {unknown} error  the PostToolUseFailure `error` string
 * @returns {{ signature: string, line: string } | null}
 */
export function failureSignature(error) {
  if (typeof error !== 'string') return null;
  const lines = error
    .split(/\r?\n/)
    .map((l) => l.trim().slice(0, MAX_LINE_CHARS))
    .filter((l) => l.length > 0 && !FRAMING_LINE.test(l));
  if (lines.length === 0) return null;
  const marked = lines.filter((l) => ERROR_LINE.test(l) && !ZERO_COUNT.test(l) && !SUMMARY_LINE.test(l));
  if (marked.length === 0) return null;
  let line = marked[0];
  if (/^traceback\b/i.test(line)) {
    // A Python traceback opens with the same header line for every failure; its
    // identity is the closing `XxxError: …` line (replay over 641 transcripts,
    // #2434: the header alone merged unrelated tracebacks).
    line = marked[marked.length - 1];
  } else if (RUNNER_HEADER.test(line)) {
    // Header plus the first error line beneath it: the same assertion text in
    // two tests stays two failures, and so does one test failing differently.
    // A header alone (jest prints its assertion without a marker) names only a
    // file whose path is normalised away — it identifies nothing.
    const cause = marked.find((l) => !RUNNER_HEADER.test(l));
    if (!cause) return null;
    line = `${line} · ${cause}`;
  }
  const signature = line
    .toLowerCase()
    .replace(/(?:[a-z]:)?[\w.~-]*[/\\][^\s'"`:,)]*/g, '<p>')
    .replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{7,}\b/g, '<h>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
  return { signature, line };
}

/**
 * sha256(JSON.stringify(tool_input ?? {})) truncated to 16 hex chars.
 *
 * @param {*} toolInput
 * @returns {string}
 */
function hashArgs(toolInput) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(toolInput ?? {}))
    .digest('hex')
    .slice(0, 16);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const input = await readStdinJson();
  // No payload at all → nothing to track. Exit 0 (handled in finally).
  if (!input) return;

  const config = await loadConfig();
  if (config.enabled === false) return;

  const threshold = config.threshold;
  const window = config.window;

  const toolName = typeof input.tool_name === 'string' ? input.tool_name : null;
  // No tool_name → cannot key a loop signature. Skip silently.
  if (!toolName) return;

  const sessionKey = resolveSessionKey(input);
  const argsHash = hashArgs(input.tool_input);
  const filePath = ringPath(resolveRingKey(input));

  const ring = await readRing(filePath);

  // #2434: a failed call reaches only PostToolUseFailure, never PostToolUse.
  // It is counted on its own ring, keyed on the failure, not on the call: the
  // same command failing differently after each edit is progress, a reworded
  // command failing the same way is not (category split, development.md
  // § Guard & Threshold Design — the success ring's threshold stays untouched).
  if (input.hook_event_name === 'PostToolUseFailure') {
    if (input.is_interrupt === true) return;
    const failure = failureSignature(input.error);
    if (!failure) return;
    const failHash = crypto.createHash('sha256').update(failure.signature).digest('hex').slice(0, 16);
    const now = Date.now();
    let failures = [
      ...ring.failures.filter((e) => typeof e.at === 'number' && now - e.at < FAILURE_TTL_MS),
      { tool: toolName, hash: failHash, at: now },
    ];
    if (failures.length > window) failures = failures.slice(-window);
    const failCount = failures.filter((e) => e.tool === toolName && e.hash === failHash).length;
    const fire = failCount >= threshold;
    writeJsonAtomicSync(
      filePath,
      { recent: ring.recent, failures: fire ? [] : failures, lastWarn: fire ? { hash: failHash, atCount: failCount } : ring.lastWarn },
      { tmpPrefix: '.tmp-loop-guard', mode: 0o600 },
    );
    if (!fire) return;
    try {
      await emitEvent('orchestrator.loop.warning', {
        ...(sessionKey !== 'default' ? { session_id: sessionKey } : {}),
        kind: 'failure',
        tool: toolName,
        args_hash: hashCommand(`args:${JSON.stringify(input.tool_input ?? {})}`),
        count: failCount,
      });
    } catch { /* best-effort — hook must remain non-blocking */ }
    // Control characters stripped, as in post-tool-failure-corrective-context:
    // the error text is tool output and may carry attacker-chosen bytes.
    const shown = Array.from(failure.line, (c) => (c < ' ' || c === '\x7f' ? ' ' : c)).join('').slice(0, 120);
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUseFailure',
        additionalContext:
          `⚠ Same failure on \`${toolName}\` ${failCount}× in the last ${window} failed calls: "${shown}". ` +
          'Variations of this approach keep hitting the same error — re-read it and test a different hypothesis before the next attempt.',
      },
    }));
    return;
  }

  // #2435: a by-design repeat neither counts nor displaces real calls.
  if (REPEAT_BY_DESIGN.has(toolName)) return;

  // Push the current call, then truncate to the last `window` entries.
  ring.recent.push({ tool: toolName, hash: argsHash });
  if (ring.recent.length > window) {
    ring.recent = ring.recent.slice(-window);
  }

  // Count identical (tool+hash) signatures inside the window.
  const signature = `${toolName}:${argsHash}`;
  const count = ring.recent.filter((e) => `${e.tool}:${e.hash}` === signature).length;

  if (count >= threshold) {
    // FIRE: reset the ring (cooldown) so a 4th identical call right after a
    // fire does NOT re-warn — the next `threshold` identical calls are needed.
    const fired = { recent: [], failures: ring.failures, lastWarn: { hash: argsHash, atCount: count } };
    // mode 0o600: the ring holds the unsalted sha256 of tool_input in the shared
    // os.tmpdir(); keep it owner-only.
    writeJsonAtomicSync(filePath, fired, { tmpPrefix: '.tmp-loop-guard', mode: 0o600 });

    // Best-effort telemetry — must never block the hook.
    try {
      await emitEvent('orchestrator.loop.warning', {
        ...(sessionKey !== 'default' ? { session_id: sessionKey } : {}),
        kind: 'repeat',
        tool: toolName,
        args_hash: hashCommand(`args:${JSON.stringify(input.tool_input ?? {})}`),
        count,
      });
    } catch { /* best-effort — hook must remain non-blocking */ }

    const warning =
      `⚠ Possible tool loop on \`${toolName}\` — same call repeated ${count}× ` +
      `in the last ${window} tool calls. Re-evaluate before repeating.`;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: warning,
      },
    }));
    return;
  }

  // NOT warning: persist the updated ring and write nothing to stdout.
  writeJsonAtomicSync(filePath, { recent: ring.recent, failures: ring.failures, lastWarn: ring.lastWarn }, {
    tmpPrefix: '.tmp-loop-guard',
    mode: 0o600,
  });
}

// Exit 0 always — informational hook must never block Claude (#619).
// Entry guard (#1393): run only when this file IS the script node was invoked
// with — every harness path execs it (`sh run-node.sh <this file>`). A bare
// `import()` (a probe, a test, a curious agent) must neither run main() nor
// tear the importing process down. The profile gate sits INSIDE the guard for
// that second reason: at module top level its `process.exit(0)` exited every
// process that merely imported this hook.
if (isMainModule(import.meta.url)) runHook();

/** The entry body; `hooks/dispatch.mjs` calls it without the guard above. */
export async function runHook() {
  if (!shouldRunHook('loop-guard')) process.exit(0);
  return main().catch(() => {}).finally(() => process.exit(0));
}
