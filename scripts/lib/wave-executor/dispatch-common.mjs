/**
 * dispatch-common.mjs — shared base for the two foreign-dispatch adapters:
 * `foreign-dispatch.mjs` (`agy` and `codex` channels) and
 * `remote-dispatch.mjs` (remote-host channel, `offload`). Two adapters, one
 * base (#1204).
 *
 * These six symbols moved here because each one is an enforcement point or a
 * budget constant that must NOT diverge between the two channels: the
 * `never_foreign` role lock, the run-id path-segment validator, the
 * SIGTERM→SIGKILL child runner, and the two dispatch-budget constants. Before
 * this module existed, `remote-dispatch.mjs` imported all five from
 * `foreign-dispatch.mjs` directly — a file for local CLIs acting as a shared
 * base for a channel that has nothing to do with them. Both adapters now
 * import from here instead, so neither exports something the other must reach
 * through.
 *
 * Revisit-Trigger: if a THIRD dispatch channel ever needs a different budget
 * default or a different never-foreign list, split the constant per-channel
 * at that point rather than overriding it at the call site — a call-site
 * override would silently diverge from the one enforcement point this module
 * exists to be.
 */

import { StringDecoder } from 'node:string_decoder';
import { DEFAULT_MAX_OUTPUT_BYTES, registerExitCleanup } from '../process-group.mjs';

/**
 * Re-exported, not re-declared: the value lives in `process-group.mjs` since
 * 773a994b, but this module exported it in 5.3.x and the package ships
 * `scripts/` with no `exports` map — so a deep importer still links against
 * this name. One definition, two import paths.
 */
export { DEFAULT_KILL_GRACE_MS } from '../process-group.mjs';

/**
 * Roles that may NEVER run on a foreign model. The first seven are the
 * operator's routing policy `tools/routing/routing.yaml` § never_foreign,
 * copied verbatim (read 2026-08-25).
 * The next three are Session Config `agent-mapping` keys
 * (`AGENT_MAPPING_ROLES` in scripts/lib/config.mjs) that name locked work
 * under another spelling: `security` is the security review, `db` the
 * migration work, `compliance` the compliance review. A coordinator may pass
 * the mapping key as the role, and isNeverForeignRole() compares names only,
 * so without them `security: agy:<model>` would pass the lock on every
 * foreign channel (#2485, note 472941; lead decision 2026-12-19).
 * tests/lib/wave-executor/dispatch-common.test.mjs classifies every
 * agent-mapping key against the lock.
 * The last eight name review and judgment work (#2509, #2485 note 478253
 * point 3; scope: lead decision 2026-12-24): a verdict stays on Claude, for
 * every user of the plugin and on `ssh:` too. Append only: quota-routing.mjs
 * takes element 0 as the stand-in for a locked role.
 * One literal on purpose: a second frozen constant spread into this one
 * grew the claude-full edition from 505 to 506 files (MAX_FILES 505).
 * BV-004 (#1154 P7): parity of the policy part is checked only when an
 * explicit routing YAML is supplied (SO_ROUTING_POLICY_PATH in
 * dispatch-common.test.mjs). Revisit at #1150 release or consumer adoption and
 * run that check with the real policy.
 * @type {readonly string[]}
 */
export const NEVER_FOREIGN_ROLES = Object.freeze([
  'impl-core',
  'security-review',
  'migration',
  'release',
  'secrets',
  'incident',
  'refactor-crosscut',
  'security',
  'db',
  'compliance',
  'review',
  'reviews',
  'reviewer',
  'merge',
  'verdict',
  'judge',
  'judgment',
  'judgement',
]);

/**
 * Roles the `agy:` channel refuses (`agy-test-role-unsupported`). Lives here,
 * not in foreign-dispatch.mjs, because the quota router
 * (`quota-routing.mjs`, #2485) must not send what the adapter refuses.
 * docs/session-config-template.md:710 maps test to test-writer.
 * skills/wave-executor/references/wave-loop-dispatch.md (§ Third branch,
 * paragraph Model selection; the Resolution chain below § Structured
 * Reasoning) names Quality (test-writing) separately from Quality review.
 * Match the full label too, without excluding the rest of the Quality wave.
 * BV-004 (#2483): Without shared directories the agy sandbox cannot find
 * node_modules or the repo's globalSetup. --add-dir would grant write access.
 * Revisit after a real run proves that read-only paths or a private
 * runtime can supply the dependencies without exposing the parent checkout.
 * @type {readonly string[]}
 */
export const AGY_TEST_ROLES = Object.freeze(['test', 'test-writer', 'test-writing', 'quality (test-writing)']);

/** Default wall-clock budget for one foreign dispatch, in seconds.
 * This is a FLOOR, not a suggestion: measured 2026-08-23, `cursor-grok-4.6-high`
 * ran 2 of 3 hard-test tasks past a 540 s cap (recorded as DNF). Lowering this
 * manufactures timeouts and reads as model failure. */
export const DEFAULT_TIMEOUT_SEC = 900;

/** A runId names a directory and a log file. Anything outside this alphabet —
 * or the two relative-path literals the alphabet happens to admit — can escape
 * the parent it is joined to. */
const SAFE_RUN_ID = /^[A-Za-z0-9._-]+$/;

/**
 * @param {unknown} runId
 * @returns {boolean} true when the id is safe to use as a path segment.
 */
export function isSafeRunId(runId) {
  const s = String(runId ?? '');
  if (s === '.' || s === '..') return false; // admitted by SAFE_RUN_ID, still an escape
  return SAFE_RUN_ID.test(s);
}

/** session-plan writes `Impl-Core`, the role lists are lowercase. */
export function normalizeRole(role) {
  return String(role ?? '').trim().toLowerCase();
}

/**
 * Compares word parts, not the literal spelling (#2562). A role is split at
 * every separator and at every camel-case boundary, and is locked as soon
 * as a locked name appears in it as a run of WHOLE parts: `Security_Review`,
 * `impl core`, `SecurityReview`, `db-migration` and `security-reviewer` are
 * locked, `dbt-models` is not. Parts are joined before comparing, so
 * `securityreview` is locked too.
 *
 * A role without any name in it (missing, empty, only separators) is locked:
 * nobody can tell what work it stands for, and every caller has a role to pass.
 *
 * Pass the role as the plan spells it: {@link normalizeRole} lowercases it, and
 * `DbMigration` then has no word boundary left.
 *
 * `Release/Finalization`, the last wave of the ultradeep shape
 * (scripts/lib/session-shape.mjs), is locked on purpose: it names the release.
 * CEILING (BV-004): inflected or misspelled names (`migrations`, `secret`,
 * `reviewing`, `reviewers`) pass, and so does `codereview` without a word
 * boundary. Only the name is read: a review handed over as `Quality` passes.
 * Revisit when a plan is seen using one.
 *
 * @param {string} role
 * @returns {boolean} true when the role is locked to Claude.
 */
export function isNeverForeignRole(role) {
  const parts = String(role ?? '')
    // Lookarounds, because one capital can sit between two boundaries: `waveAReview`.
    .replace(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g, ' ')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (parts.length === 0) return true;
  const runs = new Set(parts.flatMap((_, i) => parts.slice(i).map((_part, n) => parts.slice(i, i + n + 1).join(''))));
  return NEVER_FOREIGN_ROLES.some((locked) => runs.has(locked.replaceAll('-', '')));
}

// Grow on demand, then overwrite the oldest bytes in place. A stream of
// tiny writes must not retain a Buffer object per chunk or copy the entire
// tail on each append. Decode the rotated bytes only once, at settlement.
function createCaptureTail(limit) {
  let buffer = Buffer.alloc(0);
  let cursor = 0;
  let captureTruncated = false;
  function append(text) {
    if (!text) return;
    const chunk = Buffer.from(text);
    const end = cursor + chunk.length;
    if (end > limit) captureTruncated = true;
    if (end > buffer.length && buffer.length < limit) {
      const grown = Buffer.alloc(Math.min(limit, Math.max(end, 2 * buffer.length)));
      buffer.copy(grown);
      buffer = grown;
    }
    if (chunk.length >= limit) {
      chunk.copy(buffer, 0, chunk.length - limit);
      cursor = limit;
    } else {
      const written = chunk.copy(buffer, cursor);
      cursor = written === chunk.length ? end : chunk.copy(buffer, 0, written);
    }
  }
  function read() {
    const tail = captureTruncated
      ? Buffer.concat([buffer.subarray(cursor), buffer.subarray(0, cursor)])
      : buffer.subarray(0, cursor);
    // The byte cut may land inside a code point. Skip continuation bytes.
    let start = 0;
    while (start < tail.length && (tail[start] & 0xc0) === 0x80) start++;
    return { capture: tail.toString('utf8', start), captureTruncated };
  }
  return { append, read };
}

/** How long output may still arrive after the child itself has ended (#2551). */
export const EXIT_DRAIN_MS = 2_000;

/**
 * Run the child process, capturing stdout+stderr merged, with a hand-rolled
 * SIGTERM timeout that ESCALATES to SIGKILL. `spawnFn` is the DI seam so tests
 * never touch a real model CLI.
 *
 * The escalation is the difference between a bounded dispatch and a hung wave:
 * this function resolves only once the child has ended or failed to start, so a
 * child that ignores SIGTERM never lets the promise settle. The callers pass
 * `DEFAULT_KILL_GRACE_MS` from `process-group.mjs`.
 *
 * `close` waits for everyone who holds stdout. A process in its own session
 * (setsid) can hold it for as long as it likes, out of reach of the group kill,
 * so {@link EXIT_DRAIN_MS} after the child's own end the result is what has
 * been captured so far (#2551).
 *
 * `input`, when a string, is written to the child's stdin, which is then
 * closed (the `codex` channel takes its prompt there, #2485). Without it stdin
 * is left exactly as the spawn options set it up.
 *
 * `reapGroup` kills what is left of the child's process group as soon as the
 * child exits (#2549): a run may leave a background process behind that keeps
 * writing while the caller measures. Opt-in, because the remote channel's
 * wrapper owns its own children. It cannot reach a process that opened its own
 * session (setsid); a caller that needs more must take the write path away.
 * `leftoverKilled` tells that there was something to kill (#2592).
 *
 * @returns {Promise<{capture: string, captureTruncated: boolean, started: boolean,
 *   exitCode: number|null, signal: string|null,
 *   timerFired: boolean, killSignals: string[], leftoverKilled: boolean, errorCode: string|null}>}
 */
export function runChild(cmd, args, options, {
  spawnFn, timeoutMs, killGraceMs, maxCaptureBytes = DEFAULT_MAX_OUTPUT_BYTES, killFn = process.kill,
  registerCleanup = registerExitCleanup, input,
  reapGroup = false,
}) {
  return new Promise((resolve) => {
    const limit = Number.isSafeInteger(maxCaptureBytes) && maxCaptureBytes >= 0
      ? maxCaptureBytes : DEFAULT_MAX_OUTPUT_BYTES;
    const tail = createCaptureTail(limit);
    /** @type {string[]} */
    const killSignals = [];
    let child;
    try {
      child = spawnFn(cmd, args, options);
    } catch (err) {
      tail.append(`spawn failed: ${err && err.message}`);
      resolve({
        ...tail.read(),
        started: false,
        exitCode: null,
        signal: null,
        timerFired: false,
        killSignals,
        leftoverKilled: false,
        errorCode: (err && err.code) || null,
      });
      return;
    }

    let timerFired = false;
    let settled = false;
    let exited = false;
    let leftoverKilled = false;
    // A failed spawn can also return a ChildProcess without a PID and emit error later.
    const groupTarget = options?.detached === true && process.platform !== 'win32' &&
      Number.isInteger(child.pid) && child.pid > 1 ? -child.pid : null;
    const unregister = groupTarget === null ? null : registerCleanup(() => {
      if (!settled && !exited) killFn(groupTarget, 'SIGKILL');
    });
    let errorCode = null;
    /** @type {ReturnType<typeof setTimeout>|null} */
    let graceTimer = null;
    /** @type {ReturnType<typeof setTimeout>|null} */
    let drainTimer = null;

    const stdout = new StringDecoder('utf8');
    const stderr = new StringDecoder('utf8');
    child.stdout?.on('data', (chunk) => {
      if (!settled) tail.append(stdout.write(chunk));
    });
    child.stderr?.on('data', (chunk) => {
      if (!settled) tail.append(stderr.write(chunk));
    });

    const send = (signal) => {
      if (settled) return; // the process group ID may already have been reused
      killSignals.push(signal);
      if (groupTarget !== null) {
        try {
          killFn(groupTarget, signal);
          return;
        } catch {
          if (settled) return;
          // Fall back to the direct child if the group is unavailable.
        }
      }
      try {
        child.kill(signal);
      } catch {
        /* already gone */
      }
    };

    const timer = setTimeout(() => {
      timerFired = true;
      send('SIGTERM');
      if (settled) return;
      // SIGTERM is a request; SIGKILL is not. A child that installs a handler
      // and declines to exit would otherwise hang this promise forever.
      graceTimer = setTimeout(() => send('SIGKILL'), killGraceMs);
      graceTimer.unref?.();
    }, timeoutMs);

    const finish = (exitCode, signal, started) => {
      if (settled) return;
      settled = true;
      unregister?.();
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (drainTimer) clearTimeout(drainTimer);
      tail.append(stdout.end());
      tail.append(stderr.end());
      resolve({ ...tail.read(), started, exitCode, signal, timerFired, killSignals, leftoverKilled, errorCode });
    };

    child.on('error', (err) => {
      errorCode = (err && err.code) || null;
      if (settled) return;
      tail.append(`\nchild error: ${err && err.message}`);
      finish(null, null, Number.isInteger(child.pid));
    });
    // On `exit`, not `close`: a process in its own session can hold stdout open
    // and delay `close` for seconds, while the emptied group's ID is free for
    // reuse. A surviving member keeps the ID taken, so right after the exit this
    // reaches our group or nobody (ESRCH).
    // After a timeout this replaces the pending SIGKILL, which would come late.
    child.on('exit', (code, signal) => {
      if (settled) return;
      exited = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if ((reapGroup || timerFired) && groupTarget !== null) {
        // The child itself is already reaped here, so a delivered signal had another receiver.
        try {
          killFn(groupTarget, 'SIGKILL');
          leftoverKilled = true;
        } catch { /* nothing left */ }
      }
      // After a busy event loop the timer fires before the pipes are read, so
      // give them one more turn.
      drainTimer = setTimeout(() => setImmediate(() => {
        finish(code, signal ?? null, true);
        child.stdout?.destroy?.();
        child.stderr?.destroy?.();
      }), EXIT_DRAIN_MS);
    });
    child.on('close', (code, signal) => finish(code, signal ?? null, true));

    if (typeof input === 'string') {
      // A child that exits before reading everything breaks the pipe (EPIPE).
      // Unhandled, that error would end the coordinator; the child's own exit
      // code already reports the failure.
      child.stdin?.on('error', () => {});
      child.stdin?.end(input);
    }
  });
}
