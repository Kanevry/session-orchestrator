/**
 * process-group.mjs — process-GROUP spawn/kill, identity re-verification and the
 * gate-process ledger (Epic #1425: A4, plus the primitives A1/A2 and B3 build on).
 *
 * Why a group and not a child: `spawn(cmd, { shell: true })` makes the SHELL the
 * child. `child.kill()` signals that shell only, and its own children —
 * `tsgo --noEmit`, vitest workers — are reparented to PID 1 and keep running.
 * That is the 2026-09-20 incident: four orphaned `tsgo` processes, two at
 * PPID 1, up to 8.0 GB RSS each, host at 13% free memory. `detached: true`
 * makes the shell a process-group LEADER (`child.pid === pgid`, setsid), so
 * `process.kill(-pgid, sig)` reaches every descendant that did not setsid away.
 *
 * Windows uses a non-detached hidden child and taskkill /T with CIM readback.
 *
 * Measured on this host (Darwin 25.6.0, 2026-09-21) and load-bearing here:
 *  - `process.kill(-pgid, 'SIGTERM')` does NOT terminate a grandchild that
 *    installs `trap "" TERM`; SIGKILL to the group does. Hence the ladder.
 *  - `close` fires only once EVERY group member has closed the shared pipe, so
 *    a surviving grandchild hangs the promise. Hence the hard deadline.
 *  - `maxBuffer` does not exist on async `spawn` (22 MB ran through unbounded).
 *    Hence the hand-rolled byte cap, which reproduces the spawnSync/ENOBUFS
 *    contract the existing gate tests pin ("21 MiB → exitCode 1").
 *  - A detached child SURVIVES its parent's exit with PPID 1 unless someone
 *    kills the group. Hence {@link installExitHandler}.
 */

import { StringDecoder } from 'node:string_decoder';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { NOT_A_REGULAR_FILE, appendNoFollow } from './orphan-reaper/no-follow-append.mjs';
import { readTailWindow } from './tail-window.mjs';
import { killWindowsProcessTree } from './win-process-tree.mjs';
import { spawn } from './native-command.mjs';

/**
 * Grace period between SIGTERM and SIGKILL, in ms — the repo's one definition,
 * used by the gate's group ladder here and by `wave-executor/foreign-dispatch.mjs`
 * and `remote-dispatch.mjs` through `runChild` (`dispatch-common.mjs`).
 *
 * `child.kill('SIGTERM')` is a REQUEST: a child that installs a handler and
 * ignores it never ends, and `runChild` resolves only once the child has ended
 * or failed to start — so without escalation a wedged model CLI hangs
 * `dispatchForeign` forever and takes the whole wave with it. SIGKILL is not
 * catchable, so the escalation always terminates.
 *
 * Named ceiling (BV-004): 10 s is enough for a cooperative child to flush its
 * stream-json tail and exit. Revisit if a well-behaved CLI is ever
 * measured needing longer than that to shut down — raise the constant, never
 * drop the escalation.
 */
export const DEFAULT_KILL_GRACE_MS = 10_000;

/** Append-only ledger of every gate process THIS repo's orchestrator started.
 * Gitignored via `.gitignore:125` (`.orchestrator/runtime/`), verified with
 * `git check-ignore --no-index -v`. */
export const GATE_PROCESS_LEDGER_RELPATH = '.orchestrator/runtime/gate-processes.jsonl';

/**
 * How long to wait after SIGKILL before reading liveness back.
 *
 * Named ceiling (BV-004): 500 ms. On 2026-09-20 the hand-run cleanup routine
 * measured immediately after `kill -9` and reported "still alive" for processes
 * that were already gone — a signal is asynchronous, the reap is not instant.
 * Revisit if a survivor is ever observed clearing later than this; raising it
 * costs only the timeout path.
 */
export const DEFAULT_VERIFY_WAIT_MS = 500;

/**
 * Step between GROUP probes during the SIGTERM grace window (#1708).
 *
 * Named ceiling (BV-004): 100 ms — a group that obeys SIGTERM is released at
 * most this long after it is gone, instead of after the full `killGraceMs`.
 * 100 probes over the 10 s default are a few hundred µs of syscalls. Revisit if
 * the ladder ever runs against many groups at once and the probing is measured
 * as load; raising the step only lengthens the early exit.
 */
const GRACE_PROBE_STEP_MS = 100;

/** Byte cap on captured stdout+stderr. Mirrors the 16 MiB `maxBuffer` the
 * synchronous gate used, because async `spawn` has no `maxBuffer` at all. */
export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Ledger entries older than this are not candidates for anything. */
export const DEFAULT_LEDGER_MAX_AGE_MS = 24 * 3600 * 1000;

/** Wall-clock ceiling for one gate command. Same 15 min as the synchronous
 * path's `GATE_TIMEOUT_MS`, per the PRD parameter table (`gate.timeout-path-b-ms`),
 * so both gate paths are allowed exactly as long. */
export const DEFAULT_GATE_TIMEOUT_MS = 900_000;

/** Lines of the tail returned as `output` (the full capture is `fullOutput`). */
const OUTPUT_TAIL_LINES = 50;

/** Signals whose default disposition terminates the process; on these the exit
 * handler must kill our groups before we go away. */
const EXIT_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/**
 * @typedef {object} GateProcessRecord
 * @property {number} pid           PID of the group leader (the shell).
 * @property {number} pgid          Process-group id — equals `pid` under `detached: true`.
 * @property {number} startTime     `Date.now()` at spawn. The identity anchor against PID recycling.
 * @property {string} commandSignature  Stable short form of the command — see {@link buildCommandSignature}.
 * @property {string|null} sessionId    Owning session, or null when unknown.
 * @property {string} recordedAt    ISO-8601 of `startTime`.
 */

/**
 * Groups this process started and has not yet reaped: pgid → its `killFn`.
 * Keyed by pgid so a double-register is idempotent. The stored `killFn` is the
 * one the caller passed, which is why the exit handler never reaches
 * `process.kill` for a group a test spawned through an injected seam.
 *
 * @type {Map<number, {killFn: (target: number, signal: string) => unknown, platform: string, spawnSyncFn?: Function, snapshotFn?: Function, child: object, spawnedAtMs: number, verifyTree: boolean}>}
 */
const LIVE_GROUPS = new Map();

let exitHandlerInstalled = false;

/**
 * Synchronous cleanup callbacks registered via `registerExitCleanup()`, run on
 * the exit path after the live groups are killed.
 *
 * @type {Set<() => void>}
 */
const EXIT_CLEANUPS = new Set();

/**
 * Default liveness probe: signal 0 tells us whether a PID exists without
 * touching it. `ESRCH` = gone. `EPERM` = alive but not ours — reported as ALIVE
 * on purpose, because "I may not signal it" is not "it is dead", and a survivor
 * misreported as dead is exactly the false green this module exists to prevent.
 *
 * @param {number} pid
 * @returns {boolean}
 */
function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** @param {number} ms @returns {Promise<void>} */
function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** @param {number} target @param {string} signal @returns {unknown} */
function defaultKill(target, signal) {
  return process.kill(target, signal);
}

/**
 * Default GROUP liveness probe: signal 0 to `-pgid` asks whether ANY member of
 * the group still exists — unlike {@link defaultIsAlive}, which probes the
 * leader pid and so reads a group whose leader already exited as dead.
 * `ESRCH` = no member left. `EPERM` = a member exists that we may not signal:
 * reported as ALIVE, for the same reason as {@link defaultIsAlive} — the ladder
 * that follows then stops at EPERM and reports the group as a survivor instead
 * of the probe booking it as gone.
 *
 * @param {number} pgid
 * @returns {boolean}
 */
function defaultGroupAlive(pgid) {
  if (!isSignalablePgid(pgid)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Is `pgid` a value that may be NEGATED and handed to `kill(2)`?
 *
 * The only guard between a malformed ledger line and a POSIX broadcast. Three
 * values are catastrophic rather than merely wrong, and all three are ordinary
 * JSON numbers that reach here from a file on disk:
 *  - `1` → `kill(-1, sig)` signals EVERY process the user may signal.
 *  - `0` / `-0` → `kill(-0, sig)` signals the CALLER's own group (the session).
 *  - a negative pgid → the negation turns it POSITIVE, so the group-wide kill
 *    silently degrades into a single-PID kill of a stranger.
 * `1` is excluded and not merely `<= 0` because pgid 1 is launchd's group on
 * Darwin and init's on Linux — a real id, and never one of ours.
 *
 * @param {unknown} pgid
 * @returns {boolean}
 */
function isSignalablePgid(pgid) {
  return Number.isInteger(pgid) && /** @type {number} */ (pgid) > 1;
}

/**
 * Is a parsed ledger line a usable {@link GateProcessRecord}?
 *
 * Shared by {@link readGateProcessLedger} and {@link pruneGateProcessLedger} so
 * the reader and the pruner cannot disagree about what "usable" means — a line
 * the reader rejects but the pruner keeps would sit in the ledger forever.
 *
 * `typeof === 'number'` is not enough for a value that gets NEGATED and handed
 * to `kill(2)`: `1`, `0`, `-0`, `NaN` and a negative pgid are all numbers, and
 * the first two are a POSIX broadcast and a self-kill respectively
 * ({@link isSignalablePgid}). `commandSignature` is required for the same class
 * of reason: without it the reaper's identity check has nothing to compare a
 * `ps` row against but the row itself.
 *
 * @param {unknown} parsed
 * @returns {boolean}
 */
function isValidLedgerRecord(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  const r = /** @type {Record<string, unknown>} */ (parsed);
  return isSignalablePgid(r.pid)
    && isSignalablePgid(r.pgid)
    && typeof r.commandSignature === 'string' && r.commandSignature.length > 0
    && typeof r.startTime === 'number' && Number.isFinite(r.startTime);
}

/**
 * Stable, short, non-reversible signature of a command line.
 *
 * Shape: `<first token>:<16 hex of sha256(full command)>`. The leading token
 * stays readable so a `ps` row can be matched against it by name
 * ({@link verifyProcessIdentity}); the hash discriminates two invocations of the
 * same binary with different arguments without copying a command line — which
 * may carry paths or tokens — into a ledger.
 *
 * @param {string|string[]} cmd  Full command line or argv.
 * @returns {string} e.g. `npm:6f1c4e0a9b2d7e35`. Empty input yields `:<hash of "">`.
 */
export function buildCommandSignature(cmd) {
  const full = Array.isArray(cmd) ? JSON.stringify(cmd) : String(cmd ?? '');
  const firstToken = Array.isArray(cmd) ? (cmd[0] ?? '') : (full.trim().split(/\s+/)[0] ?? '');
  const hash = createHash('sha256').update(full, 'utf8').digest('hex').slice(0, 16);
  return `${firstToken}:${hash}`;
}

/**
 * The command-name half of a signature (everything before the final `:`).
 *
 * @param {string} signature
 * @returns {string}
 */
function signatureToken(signature) {
  const s = String(signature ?? '');
  const i = s.lastIndexOf(':');
  return i === -1 ? s : s.slice(0, i);
}

/**
 * Install the process-wide exit handler that kills every still-registered group
 * with SIGKILL. Idempotent — repeated calls install nothing further.
 *
 * `detached: true` buys a process group at the price of survival: measured
 * 2026-09-21, a detached child outlives its parent's exit with PPID 1. This
 * handler is what pays that price back.
 *
 * On `exit` the cleanup is synchronous (no async work is possible there).
 * On a terminating SIGNAL the cleanup runs, and the signal's default effect is
 * restored ONLY when this handler is the sole listener for it — named ceiling
 * (BV-004): with another listener present we clean up and leave the exit
 * decision to it, rather than exiting out from under it. Revisit if a host ever
 * needs us to terminate despite a foreign listener.
 *
 * @returns {void}
 */
export function installExitHandler() {
  if (exitHandlerInstalled) return;
  exitHandlerInstalled = true;

  process.once('exit', () => {
    killAllLiveGroupsSync();
    runExitCleanupsSync();
  });

  for (const signal of EXIT_SIGNALS) {
    const handler = () => {
      killAllLiveGroupsSync();
      if (process.listenerCount(signal) === 0) {
        // SIGKILL is sent, not awaited (#1723): a child can still write for a
        // few milliseconds while the callbacks remove its files, so a callback
        // that deletes a tree retries (snapshot-probe: removeTreeOnExit).
        // Only on this branch: with a foreign listener the process may live on,
        // and its own `exit` (if any) still runs the callbacks then.
        runExitCleanupsSync();
        // We were the only listener: restore the default disposition so the
        // process still dies from the signal it was sent.
        process.kill(process.pid, signal);
      }
    };
    process.once(signal, handler);
  }
}

/**
 * Register a synchronous callback that runs once when the process leaves via
 * `exit` or via a SIGINT/SIGTERM/SIGHUP this module handles — after SIGKILL was
 * sent to every live group (sent, not awaited: a child may still be writing
 * for a few milliseconds, #1723), before the signal is re-raised. Installs the exit handler
 * itself, so a process that never spawned a group is covered too.
 *
 * Use it for resources the caller created and would otherwise remove only in a
 * `finally` that a signal skips (e.g. its own `mkdtemp` directory, #1715).
 * Errors a callback throws are swallowed: the exit path must not throw.
 *
 * Named ceiling (BV-004): SIGKILL or any other uncatchable death runs no
 * callback, and an async callback's continuation never runs (the process is
 * already exiting). Revisit if a caller needs async teardown.
 *
 * @param {() => void} fn synchronous cleanup
 * @returns {() => void} unregister — call it once the caller cleaned up itself
 */
export function registerExitCleanup(fn) {
  if (typeof fn !== 'function') throw new TypeError('registerExitCleanup: fn must be a function');
  installExitHandler();
  // A wrapper per registration: the same fn registered twice stays two entries.
  const entry = () => fn();
  EXIT_CLEANUPS.add(entry);
  return () => {
    EXIT_CLEANUPS.delete(entry);
  };
}

/**
 * Run and drop every registered cleanup, each at most once, swallowing errors.
 *
 * @returns {void}
 */
function runExitCleanupsSync() {
  const entries = [...EXIT_CLEANUPS];
  EXIT_CLEANUPS.clear();
  for (const entry of entries) {
    try {
      entry();
    } catch {
      /* the exit path must never throw */
    }
  }
}

/**
 * SIGKILL every registered group, synchronously, swallowing every error.
 * Deliberately not exported: it is the exit path, not part of the interface.
 *
 * @returns {void}
 */
function killAllLiveGroupsSync() {
  for (const [pgid, entry] of LIVE_GROUPS) {
    if (!isSignalablePgid(pgid)) continue;
    try {
      if (entry.platform === 'win32') {
        const result = killWindowsProcessTree(pgid, entry);
        if (!result.ok) process.stderr.write(`process-group: Windows exit cleanup: ${result.error ?? `survivors ${result.survivors}`}\n`);
      } else entry.killFn(-pgid, 'SIGKILL');
    } catch {
      /* already gone, or not ours — nothing to do at exit time */
    }
  }
  LIVE_GROUPS.clear();
}

/**
 * Send SIGTERM → grace → SIGKILL to a whole process GROUP, then VERIFY.
 *
 * The verification is the point: `ok` is true only when nothing answers a
 * liveness probe after `verifyWaitMs`. An exit code or a sent signal proves
 * nothing (PRD B6), and a process that survives SIGKILL — e.g. one that
 * `setsid`-ed out of the group — is reported as a survivor, never booked as
 * success.
 *
 * Error semantics:
 *  - `invalid-pgid` — the id is not a signalable process group
 *    ({@link isSignalablePgid}). Checked FIRST, before `beforeSignal` and before
 *    any signal: `ok: false`, `signalsSent: []`, nothing is sent. The ledger is
 *    a file on disk, and `pgid: 1` in one line means `kill(-1, …)` — a POSIX
 *    broadcast to every process this user may signal.
 *  - `ESRCH` on the FIRST signal — the group was already gone. `ok: true`,
 *    `error: 'ESRCH'`, no escalation.
 *  - group gone DURING the grace window (#1708) — the group probe answered
 *    "gone" (`kill(-pgid, 0)` → ESRCH). `ok: true`, `signalsSent: ['SIGTERM']`,
 *    `error: null`: no SIGKILL, no verify wait. The probe can only REMOVE the
 *    escalation, never add a signal.
 *  - `ESRCH` on the escalation — proof of death, not a failure: `error` stays
 *    null and the ladder completes normally.
 *  - `EPERM` — a foreign process sits in the group and refused our signal. Stop
 *    signal, never a retry: `ok: false`, `error: 'EPERM'`, `survivors: [pgid]`.
 *
 * ## `beforeSignal` — the ladder is ABORTABLE, and that is load-bearing
 *
 * The ladder sleeps `killGraceMs` (10 s by default) between the two signals, and
 * a promise cannot be un-awaited. Without a gate consulted IMMEDIATELY BEFORE
 * each signal, the escalation fires ~10 s after the caller has moved on — at a
 * pgid the caller has already deregistered and the kernel may have recycled onto
 * a stranger. Two callers need exactly that gate, for the same reason:
 *  - {@link spawnInGroup} passes `() => !settled`, so a child that closed during
 *    the grace window never draws a late group-wide SIGKILL.
 *  - the orphan-reaper passes a fresh identity re-check (PRD B3), so a PID
 *    recycled between SIGTERM and SIGKILL is never escalated against.
 *
 * It may be async; a throw counts as REFUSAL (fail-closed — an unmeasurable gate
 * must never read as permission). An abort returns `aborted: '<signal>'`,
 * `ok: false`, and `signalsSent` carries only the signals actually attempted.
 * It is consulted only before a signal, never per grace step: the reaper's gate
 * runs a `ps` per call, and an abort at SIGKILL already ends the ladder.
 *
 * ## Grace window — ends early when the GROUP is gone (#1708)
 *
 * With a group probe (`groupAliveFn`), the grace is slept in
 * `GRACE_PROBE_STEP_MS` steps and the GROUP is probed after each one — the
 * group, not the leader: a grandchild with a TERM trap outlives its leader, and
 * that is the case escalation exists for. The clock (`nowFn`) bounds the grace
 * by a deadline, so delayed sleeps do not accumulate extra grace under load.
 * The requested-step sum also bounds the loop when a fake sleep advances no
 * clock. "Alive" is the fail-safe reading: only an explicit
 * `false` counts as gone; `true`, EPERM (a member we may not signal) and a
 * throwing probe keep waiting, i.e. fall back to today's full-grace path where
 * `beforeSignal` still gates SIGKILL. A recycled pgid can therefore only make
 * the probe say "alive". Named ceiling (BV-004): a zombie member (exited, not
 * yet reaped) still answers signal 0, so such a group waits the full grace —
 * the same as before #1708. Without a probe (`null`) one `sleepFn(killGraceMs)`
 * runs, unchanged.
 *
 * @param {number} pgid  Process-group id (positive; the negation happens here).
 * @param {object} [opts]
 * @param {(target: number, signal: string) => unknown} [opts.killFn]  Signal seam. Tests ALWAYS inject.
 * @param {string} [opts.platform]
 * @param {Function} [opts.spawnSyncFn]
 * @param {Function} [opts.snapshotFn]
 * @param {boolean} [opts.verifyTree] - Skip Windows CIM measurement for short-budget hooks.
 * @param {object} [opts.child] - Owned ChildProcess (Windows identity).
 * @param {number} [opts.spawnedAtMs] - Wall-clock timestamp immediately before spawn.
 * @param {number} [opts.killGraceMs]
 * @param {number} [opts.verifyWaitMs]
 * @param {(pid: number) => boolean} [opts.isAliveFn]  Liveness probe on the group leader.
 * @param {((pgid: number) => boolean)|null} [opts.groupAliveFn]  GROUP probe for the
 *   grace window. Defaults to {@link defaultGroupAlive} ONLY while `killFn` is the
 *   real one; with an injected `killFn` and no injected probe the grace is one
 *   unprobed sleep, so a test's fake pgid never reaches the real kernel.
 * @param {(ms: number) => Promise<void>} [opts.sleepFn]
 * @param {() => number} [opts.nowFn]  Grace-window clock in milliseconds; defaults to the monotonic `performance.now()`, so a
 *   wall-clock jump (NTP) can neither skip nor stretch the grace.
 * @param {((signal: string) => boolean|Promise<boolean>)|null} [opts.beforeSignal]  Consulted
 *   immediately before EVERY signal. Anything but `true` aborts the rest of the ladder.
 * @returns {Promise<{ok: boolean, signalsSent: string[], survivors: number[]|null,
 *   error: string|null, aborted: string|null}>}
 *   `signalsSent` records ATTEMPTS in order, including one that threw.
 */
export async function killProcessGroup(pgid, {
  killFn = defaultKill,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  verifyWaitMs = DEFAULT_VERIFY_WAIT_MS,
  isAliveFn = defaultIsAlive,
  groupAliveFn,
  sleepFn = defaultSleep,
  nowFn = () => performance.now(),
  beforeSignal = null,
  platform = process.platform,
  spawnSyncFn,
  snapshotFn,
  verifyTree = true,
  child,
  spawnedAtMs,
} = {}) {
  /** @type {string[]} */
  const signalsSent = [];

  // Fail-closed BEFORE anything else: an unsignalable id never reaches `killFn`,
  // not even through an injected seam, and `beforeSignal` is not consulted —
  // there is nothing to permit.
  if (!isSignalablePgid(pgid)) {
    return {
      ok: false, signalsSent, survivors: [], error: 'invalid-pgid', aborted: null,
    };
  }

  /** Fail-closed gate: only an explicit `true` permits the signal. */
  const permitted = async (signal) => {
    if (typeof beforeSignal !== 'function') return true;
    try {
      return (await beforeSignal(signal)) === true;
    } catch {
      return false;
    }
  };
  const aborted = (signal) => ({
    ok: false, signalsSent, survivors: [], error: null, aborted: signal,
  });

  if (platform === 'win32') {
    if (!(await permitted('taskkill'))) return aborted('taskkill');
    return killWindowsProcessTree(pgid, { spawnSyncFn, snapshotFn, child, spawnedAtMs, verifyTree });
  }

  if (!(await permitted('SIGTERM'))) return aborted('SIGTERM');

  signalsSent.push('SIGTERM');
  try {
    killFn(-pgid, 'SIGTERM');
  } catch (err) {
    const code = err?.code ?? null;
    if (code === 'ESRCH') {
      return { ok: true, signalsSent, survivors: [], error: 'ESRCH', aborted: null };
    }
    return {
      ok: false, signalsSent, survivors: [pgid], error: code === 'EPERM' ? 'EPERM' : null, aborted: null,
    };
  }

  const groupAlive = groupAliveFn ?? (killFn === defaultKill ? defaultGroupAlive : null);
  /** Only an explicit `false` is "gone"; a throwing probe reads as alive. */
  const groupGone = () => {
    try {
      return groupAlive(pgid) === false;
    } catch {
      return false;
    }
  };
  if (typeof groupAlive === 'function' && Number.isFinite(killGraceMs) && killGraceMs > 0) {
    const deadline = nowFn() + killGraceMs;
    for (let slept = 0; slept < killGraceMs;) {
      const remaining = deadline - nowFn();
      if (remaining <= 0) break;
      const step = Math.min(GRACE_PROBE_STEP_MS, killGraceMs - slept, remaining);
      await sleepFn(step);
      slept += step;
      if (groupGone()) {
        return { ok: true, signalsSent, survivors: [], error: null, aborted: null };
      }
    }
  } else {
    await sleepFn(killGraceMs);
  }

  // Escalate unless the GROUP probe proved the whole group gone: SIGTERM is a
  // REQUEST and a grandchild with a TERM trap ignores it (measured), so the
  // leader's exit proves nothing. SIGKILL on an already-dead group throws
  // ESRCH, which is the cheapest possible proof that the ladder worked.
  // Escalating never means "regardless of whether this pgid is still the
  // process we targeted", which is what `beforeSignal` re-decides here.
  if (!(await permitted('SIGKILL'))) return aborted('SIGKILL');

  signalsSent.push('SIGKILL');
  let escalationEsrch = false;
  try {
    killFn(-pgid, 'SIGKILL');
  } catch (err) {
    const code = err?.code ?? null;
    if (code === 'ESRCH') {
      escalationEsrch = true;
    } else {
      return {
        ok: false, signalsSent, survivors: [pgid], error: code === 'EPERM' ? 'EPERM' : null, aborted: null,
      };
    }
  }

  if (escalationEsrch) {
    return { ok: true, signalsSent, survivors: [], error: null, aborted: null };
  }

  await sleepFn(verifyWaitMs);
  const alive = isAliveFn(pgid) === true;
  return {
    ok: !alive,
    signalsSent,
    survivors: alive ? [pgid] : [],
    error: null,
    aborted: null,
  };
}

/**
 * Re-verify, immediately before signalling, that PID `pid` is still the process
 * the ledger recorded — the guard against PID recycling (PRD B3, Feature Area 3).
 *
 * PURE: `snapshotLine` is an ALREADY-PARSED `ps` row, so this function does no
 * I/O and is fully testable from text fixtures. `null` means the process is gone.
 *
 * Both checks must hold:
 *  1. Start time. macOS has no `etimes` and its `lstart` is locale-dependent, so
 *     the comparison runs over ELAPSED seconds: `nowMs - etimeSeconds*1000`
 *     against the recorded `startTime`, within `toleranceMs`.
 *  2. Command signature. The leading token of `expected.commandSignature` must
 *     prefix the observed `args` (an exact full-signature match also passes).
 *
 * Fail-closed: a row with no measurable `etimeSeconds` yields
 * `start-time-mismatch` with `observed.etimeSeconds === null`, so a caller can
 * tell "measured, and it differs" from "could not be measured" — both refuse
 * the signal, and only the second is an instrument gap.
 *
 * @param {number} pid
 * @param {{startTime: number, commandSignature: string}} expected
 * @param {object} [opts]
 * @param {{pid?: number, ppid?: number, rssKb?: number, etimeSeconds?: number|null, cpuPct?: number, args?: string|null}|null} [opts.snapshotLine]
 * @param {number} [opts.nowMs]
 * @param {string} [opts.platform]
 * @param {number} [opts.toleranceMs=2000]
 * @returns {{match: boolean, reason: string, observed: {etimeSeconds: number|null, args: string|null}}}
 */
export function verifyProcessIdentity(pid, expected, {
  snapshotLine = null,
  nowMs = Date.now(),
  toleranceMs = 2000,
  platform = process.platform,
} = {}) {
  if (platform === 'win32') return { match: false, reason: 'nicht messbar auf win32', observed: { etimeSeconds: null, args: null } };
  const gone = { match: false, reason: /** @type {const} */ ('gone'), observed: { etimeSeconds: null, args: null } };
  if (!snapshotLine || typeof snapshotLine !== 'object') return gone;
  // A row for a different PID describes a different process, not this one.
  if (snapshotLine.pid !== undefined && snapshotLine.pid !== null
    && Number(snapshotLine.pid) !== Number(pid)) return gone;

  const etimeSeconds = typeof snapshotLine.etimeSeconds === 'number' && Number.isFinite(snapshotLine.etimeSeconds)
    ? snapshotLine.etimeSeconds
    : null;
  const args = typeof snapshotLine.args === 'string' ? snapshotLine.args : null;
  const observed = { etimeSeconds, args };

  if (etimeSeconds === null) {
    return { match: false, reason: 'start-time-mismatch', observed };
  }
  const observedStart = nowMs - etimeSeconds * 1000;
  if (Math.abs(observedStart - Number(expected?.startTime)) > toleranceMs) {
    return { match: false, reason: 'start-time-mismatch', observed };
  }

  const wanted = String(expected?.commandSignature ?? '');
  const token = signatureToken(wanted);
  const argsFirstToken = (args ?? '').trim().split(/\s+/)[0] ?? '';
  const signatureOk = args !== null
    && token.length > 0
    && (argsFirstToken === token || buildCommandSignature(args) === wanted);
  if (!signatureOk) {
    return { match: false, reason: 'signature-mismatch', observed };
  }

  return { match: true, reason: 'ok', observed };
}

/**
 * Absolute path of the gate-process ledger for a repo.
 * The relpath lives in exactly one constant so no second site spells
 * `.orchestrator` by hand.
 *
 * @param {string} repoRoot
 * @returns {string}
 */
function ledgerPathFor(repoRoot) {
  return path.join(repoRoot, ...GATE_PROCESS_LEDGER_RELPATH.split('/'));
}

/**
 * Read the whole ledger without following a link and without blocking on a
 * FIFO: `readTailWindow`'s `noFollow` open with a window larger than any file,
 * so a regular ledger reads exactly as `readFileSync` read it. A plain
 * `readFileSync` FOLLOWED a symlinked ledger (a foreign file parsed as kill
 * candidates) and blocked for good in `open` on a planted FIFO — inside the
 * gate's own registration path (#1489). THROWS like `readFileSync`: ENOENT,
 * ELOOP for a symlink, `ERR_NOT_REGULAR_FILE` for a FIFO or directory.
 *
 * Named ceiling (BV-004): the file is read whole, as before — fine for a ledger
 * pruned to 24 h (one line per gate command); revisit if it ever stops being
 * pruned.
 *
 * @param {string} target
 * @returns {string}
 */
function readLedgerNoFollow(target) {
  return readTailWindow(target, Number.MAX_SAFE_INTEGER, { noFollow: true }).text;
}

/**
 * Append one {@link GateProcessRecord} to the gate-process ledger.
 *
 * Append-only JSONL: concurrent gate runs from parallel sessions each add their
 * own line and never rewrite a foreign one. Best-effort — a ledger write must
 * never fail a gate — but a failure prints one WARN line to stderr rather than
 * vanishing (a ledger that silently stops being written is indistinguishable
 * from a host with no gate processes).
 *
 * The write is {@link appendNoFollow}, never `appendFileSync(path)`: that
 * followed a symlinked ledger, so every gate registration landed in the link's
 * target, and its open of a planted FIFO blocked until a reader appeared — the
 * gate hung in its own registration path (#1489). A link, FIFO, directory or
 * hard-linked ledger is now refused with the same one WARN line.
 *
 * @param {string} repoRoot
 * @param {GateProcessRecord} record
 * @param {object} [opts]
 * @param {string} [opts.platform]
 * @param {(filePath: string, line: string) => void} [opts.appendFn]  Sink seam. When
 *   supplied, the parent directory is NOT created — the caller owns its sink, and
 *   mkdir on a synthetic repoRoot would materialise a directory in a test.
 * @returns {void}
 */
export function recordGateProcess(repoRoot, record, { appendFn, platform = process.platform } = {}) {
  // win32: no ledger. Its only reader is the orphan reaper, which is POSIX-only
  // (identity checks need `ps`), and the no-follow append has no Windows
  // equivalent (O_NOFOLLOW is undefined there). A warning here fired on EVERY
  // gate run on Windows (measured 2026-10-14, #1612) — noise, not a signal.
  // Readers still report `state: 'unreadable'` on win32, so nothing reads this
  // absence as an empty ledger. Revisit when a Windows reaper exists.
  if (platform === 'win32') return;
  const target = ledgerPathFor(repoRoot);
  try {
    if (!appendFn) mkdirSync(path.dirname(target), { recursive: true });
    const line = `${JSON.stringify(record)}\n`;
    if (appendFn) appendFn(target, line);
    else appendNoFollow(target, line);
  } catch (err) {
    process.stderr.write(
      `process-group: could not record gate process in ${GATE_PROCESS_LEDGER_RELPATH}: ${err?.message ?? String(err)}\n`,
    );
  }
}

/**
 * Read the gate-process ledger, tolerantly.
 *
 * Malformed lines are skipped AND COUNTED: a silently skipping JSONL parser
 * turns a partial read into a clean verdict, which is the exact failure mode a
 * reaper must not have. "Malformed" includes a line whose `pid`/`pgid` is not a
 * SIGNALABLE process-group id and one carrying no `commandSignature` — see the
 * inline note at the check. Entries older than `maxAgeMs` are filtered out and
 * counted separately — they are not candidates for anything, and their PIDs are
 * the most likely to have been recycled.
 *
 * A symlinked, FIFO or otherwise non-regular ledger yields NO records, like an
 * unreadable one ({@link readLedgerNoFollow}): never a link target's lines as
 * candidates, never a blocked open — no records name no process group to
 * signal. But it is not reported as empty (#1498): `state` tells the three
 * outcomes apart — `read`, `absent` (no ledger yet, the ordinary case) and
 * `unreadable` (refused or failed) — because the scan's `ledger-unreadable`
 * skip was unreachable while a refused ledger looked exactly like a clean one.
 *
 * @param {string} repoRoot
 * @param {object} [opts]
 * @param {(filePath: string) => string} [opts.readFn]  Reader seam; must throw or
 *   return '' for a missing file.
 * @param {number} [opts.nowMs]
 * @param {string} [opts.platform]
 * @param {number} [opts.maxAgeMs]
 * @returns {{records: GateProcessRecord[], malformedLines: number, expired: number,
 *   state: 'read'|'absent'|'unreadable', error?: string}}
 *   `records` are the fresh, parseable entries in source order; empty unless
 *   `state` is `read`.
 */
export function readGateProcessLedger(repoRoot, {
  readFn,
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_LEDGER_MAX_AGE_MS,
  platform = process.platform,
} = {}) {
  if (platform === 'win32') return { records: [], malformedLines: 0, expired: 0, state: 'unreadable', error: 'nicht messbar auf win32' };
  const target = ledgerPathFor(repoRoot);
  let raw;
  try {
    // No `existsSync` pre-check: it FOLLOWS a link, so a dangling symlink read
    // as "no ledger yet" while `appendNoFollow` refused it on every
    // registration (#1498 review). The no-follow open itself tells the cases
    // apart — ENOENT only when nothing is at the path.
    raw = readFn ? (readFn(target) ?? '') : readLedgerNoFollow(target);
  } catch (err) {
    // ENOENT: no ledger yet, or one that vanished (or a `readFn` reporting a
    // missing file). Anything else — ELOOP (a symlink, dangling or not),
    // ERR_NOT_REGULAR_FILE, EACCES — was refused.
    const state = err?.code === 'ENOENT' ? 'absent' : 'unreadable';
    return { records: [], malformedLines: 0, expired: 0, state };
  }

  /** @type {GateProcessRecord[]} */
  const records = [];
  let malformedLines = 0;
  let expired = 0;

  for (const line of String(raw).split('\n')) {
    if (line.trim().length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (!isValidLedgerRecord(parsed)) {
      malformedLines += 1;
      continue;
    }
    if (nowMs - parsed.startTime > maxAgeMs) {
      expired += 1;
      continue;
    }
    records.push(parsed);
  }

  return { records, malformedLines, expired, state: 'read' };
}

/**
 * Replace a regular file's contents atomically: write `<target>.tmp-<pid>` in
 * the same directory, then rename it over the target. Throws instead of
 * writing when the target is a symlink or not a regular file — the caller turns
 * that into its one WARN line.
 *
 * Why not `writeFileSync(target)`: that truncates first, so a kill between the
 * truncate and the write leaves the file empty, and it FOLLOWS a symlink — a
 * ledger linked to `events.jsonl` emptied the link's target (CWE-59, reproduced
 * 2026-10-01). `rename` replaces the directory entry itself, never a link's
 * target, and the `wx` flag refuses a pre-planted file or link at the tmp name.
 * The ONE copy (#1498): `orphan-reaper/reaper-audit.mjs` imports it for the
 * audit prune — both ledgers its scan housekeeping rewrites. It lives here, not
 * there, because this module imports nothing from `orphan-reaper/` beyond the
 * fs-only `no-follow-append.mjs`, so the graph stays acyclic, and every
 * importer of the audit module already loads this one.
 *
 * @param {string} target
 * @param {string} body
 * @param {{lstatSync: Function, writeFileSync: Function, renameSync: Function, unlinkSync: Function}} [io]
 *   fs seam for tests; defaults to `node:fs`.
 */
export function replaceRegularFile(target, body, io = { lstatSync, writeFileSync, renameSync, unlinkSync }) {
  if (!io.lstatSync(target).isFile()) throw new Error(NOT_A_REGULAR_FILE);
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    io.writeFileSync(tmp, body, { encoding: 'utf8', flag: 'wx' });
    io.renameSync(tmp, target); // direct-rename:ok no retry: wx tmp + injected fs seam, POSIX-only caller (win32 keeps no ledger)
  } catch (err) {
    // EEXIST: the tmp name belongs to someone else — never remove it.
    if (err?.code !== 'EEXIST') {
      try { io.unlinkSync(tmp); } catch { /* nothing was created */ }
    }
    throw err;
  }
}

/**
 * Drop expired and unusable lines from the ledger, rewriting it atomically.
 * "Unusable" is {@link isValidLedgerRecord}'s verdict — the same one
 * {@link readGateProcessLedger} applies, so nothing the reader skips survives
 * the pruner.
 *
 * Called once per gate command from {@link spawnInGroup}'s register path and
 * once per scan from the orphan reaper: an append-only ledger with no pruner
 * grows monotonically, and it had none until 2026-09-22.
 *
 * In-process fs only — never a shell `rm`/`mv` (PSA-003, and
 * `.orchestrator/metrics/**` deletions are a blocked-command rule for a reason).
 * The read is {@link readLedgerNoFollow} and the rewrite goes through
 * {@link replaceRegularFile}: a symlinked, FIFO or otherwise non-regular ledger
 * is refused with one WARN and left untouched — refused at the READ, so a link
 * target is never read and a FIFO never blocks the gate's registration path.
 *
 * Named ceiling (BV-004): read-filter-write is not atomic against a concurrent
 * append, so a line appended between the read and the write is lost. Acceptable
 * while the ledger is one line per gate command (tens per session) and its only
 * consumer is a best-effort reaper. Revisit — with an exclusive lock or an
 * append-only compaction sidecar — if the ledger ever gains a consumer that
 * must not miss an entry.
 *
 * @param {string} repoRoot
 * @param {object} [opts]
 * @param {number} [opts.nowMs]
 * @param {string} [opts.platform]
 * @param {number} [opts.maxAgeMs]
 * @param {{existsSync: Function, readFileSync: Function, writeFileSync: Function,
 *   lstatSync: Function, renameSync: Function, unlinkSync: Function}} [opts.fs]  fs seam;
 *   replaces `node:fs` wholesale, so a partial seam fails closed (WARN, 0).
 * @returns {number} Number of lines removed (expired + malformed). 0 when the
 *   ledger is absent, empty, unreadable, or not a regular file.
 */
export function pruneGateProcessLedger(repoRoot, {
  nowMs = Date.now(),
  maxAgeMs = DEFAULT_LEDGER_MAX_AGE_MS,
  platform = process.platform,
  fs: fsSeam,
} = {}) {
  // win32 keeps no ledger (see recordGateProcess), so there is nothing to prune.
  if (platform === 'win32') return 0;
  const io = fsSeam ?? {
    existsSync,
    readFileSync: readLedgerNoFollow,
    writeFileSync,
    lstatSync,
    renameSync,
    unlinkSync,
  };
  const target = ledgerPathFor(repoRoot);
  let raw;
  try {
    if (!io.existsSync(target)) return 0;
    raw = io.readFileSync(target, 'utf8');
  } catch (err) {
    // A refused ledger (ELOOP: a symlink; ERR_NOT_REGULAR_FILE: a FIFO, a
    // directory) gets the same one WARN the rewrite gives it; an unreadable or
    // vanished one stays silent, as before.
    if (err?.code === 'ELOOP' || err?.code === 'ERR_NOT_REGULAR_FILE') {
      process.stderr.write(`process-group: could not prune ${GATE_PROCESS_LEDGER_RELPATH}: ${NOT_A_REGULAR_FILE}\n`);
    }
    return 0;
  }

  const kept = [];
  let removed = 0;
  for (const line of String(raw).split('\n')) {
    if (line.trim().length === 0) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      removed += 1;
      continue;
    }
    if (!isValidLedgerRecord(parsed) || nowMs - parsed.startTime > maxAgeMs) {
      removed += 1;
      continue;
    }
    kept.push(line);
  }

  if (removed === 0) return 0;
  try {
    replaceRegularFile(target, kept.length > 0 ? `${kept.join('\n')}\n` : '', io);
  } catch (err) {
    process.stderr.write(
      `process-group: could not prune ${GATE_PROCESS_LEDGER_RELPATH}: ${err?.message ?? String(err)}\n`,
    );
    return 0;
  }
  return removed;
}

/**
 * Environment for a command of the PROJECT that a hook starts. `hooks/run-node.sh`
 * replaces BUN_OPTIONS so that Bun ignores the project's `.env` and `bunfig.toml`
 * inside a hook; the project's own command must read them again (#2516). It also
 * removes NODE_OPTIONS (#2525). Outside the launcher the markers are unset and the
 * values stay as they are. This is the only reader of the markers: a hook never
 * passes them to a Node child of its own.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function projectCommandEnv(env = process.env) {
  const restored = { ...env };
  for (const [marker, name] of [
    ['SO_INHERITED_BUN_OPTIONS', 'BUN_OPTIONS'],
    ['SO_INHERITED_NODE_OPTIONS', 'NODE_OPTIONS'],
  ]) {
    const inherited = env[marker];
    if (inherited === undefined) continue;
    delete restored[marker];
    if (inherited === '') delete restored[name];
    else restored[name] = inherited;
  }
  return restored;
}

/**
 * Spawn a command as the leader of its OWN process group and guarantee that the
 * whole group is gone when this promise settles.
 *
 * Timeout path: the group gets SIGTERM → `killGraceMs` → SIGKILL → verify
 * (`timedOut: true`, `exitCode: 124`).
 * Overflow path: the same ladder, triggered by the byte cap instead of the
 * clock (`overflow: true`, `exitCode: 1` — the contract the synchronous gate's
 * ENOBUFS behaviour already has).
 *
 * The promise resolves on `close` — which fires only when EVERY group member
 * has closed the shared pipe — or, if a member survives SIGKILL, on a hard
 * deadline of `killGraceMs + verifyWaitMs + 1000` measured from the start of the
 * kill ladder. Without that deadline one `setsid`-escaped grandchild hangs the
 * gate forever, which is the failure the whole module exists to prevent.
 *
 * The converse holds too: once this promise HAS settled, the ladder is
 * cancelled (`beforeSignal` in {@link killProcessGroup}). A cooperative child
 * that closes on SIGTERM would otherwise still draw a SIGKILL `killGraceMs`
 * later, at a pgid `finish()` already deregistered — the exact late signal at a
 * possibly-recycled group id this module exists to prevent.
 *
 * Normal-exit path (POSIX, #1704): `close` proves only that every member closed
 * the PIPE — a member that redirected its stdio away (`sleep 30 >/dev/null 2>&1 &`)
 * outlives a command that exited 0. On a normal close the GROUP is probed once
 * (`kill(-pgid, 0)`); gone → resolve at once, no added latency. Still alive →
 * the same ladder runs against it and the promise resolves only after it, so the
 * report is accurate: added latency at most `killGraceMs + verifyWaitMs + 1000`
 * (the same hard deadline). The finding goes into the additive `leftoverGroup`
 * field — never into `survivors`/`killSignals`, whose consumers read them as
 * "the run's own ladder fired / something outlived SIGKILL" (pre-push
 * `cleanRerun`, the gate envelopes) — and pass/fail is NOT changed:
 * measure first (HR-105), making it red is a later decision.
 *
 * @param {string|string[]} cmd  Shell command or [executable, ...args]. Executable configuration, not data —
 *   see `.claude/rules/security.md` § Session Config Command Trust.
 * @param {object} [opts]
 * @param {string} [opts.cwd]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {number|null} [opts.timeoutMs]  null disables the clock (the byte cap still applies).
 * @param {string} [opts.platform]
 * @param {Function} [opts.spawnSyncFn]
 * @param {Function} [opts.snapshotFn]
 * @param {boolean} [opts.verifyTree] - Skip Windows CIM measurement for short-budget hooks.
 * @param {number} [opts.killGraceMs]
 * @param {number} [opts.verifyWaitMs]
 * @param {number} [opts.maxOutputBytes]
 * @param {Function} [opts.spawnFn]  `(cmd, options) => ChildProcess`. Tests inject a fake.
 * @param {(target: number, signal: string) => unknown} [opts.killFn]  Tests ALWAYS inject.
 * @param {() => number} [opts.now]  Wall clock for the process ledger's start timestamp.
 * @param {(pid: number) => boolean} [opts.isAliveFn]
 * @param {((pgid: number) => boolean)|null} [opts.groupAliveFn]  Group probe for the
 *   normal-exit path and for the ladder's grace window (#1708). Defaults to
 *   {@link defaultGroupAlive} ONLY while `killFn` is the real one; with an injected
 *   `killFn` and no injected probe both probes are skipped, so a test's fake pid
 *   never reaches the real kernel.
 * @param {(ms: number) => Promise<void>} [opts.sleepFn]
 * @param {(record: GateProcessRecord) => void} [opts.onRegister]  Defaults to
 *   {@link recordGateProcess} when — and only when — `repoRoot` is given.
 * @param {string} [opts.repoRoot]
 * @param {string} [opts.commandSignature]  Defaults to {@link buildCommandSignature}.
 * @param {string|null} [opts.sessionId]
 * @returns {Promise<{exitCode: number, output: string, fullOutput: string, timedOut: boolean,
 *   overflow: boolean, killSignals: string[], survivors: number[]|null, pid: number, pgid: number,
 *   durationMs: number, ok?: boolean, error?: string|null,
 *   leftoverGroup: {pgid: number, signals: string[], survivors: number[]}|null}>}
 *   `exitCode` is 124 on timeout, 1 on overflow or spawn failure, else the child's own code.
 *   `output` is the last ~50 lines of `fullOutput`. `survivors` are PIDs still alive after
 *   SIGKILL + `verifyWaitMs` — a non-empty list is a REPORTED failure, never a silent one.
 *   `leftoverGroup` is null unless the group was still alive after a NORMAL close; then it
 *   carries the signals sent to it and what survived them.
 */
export function spawnInGroup(cmd, {
  cwd,
  env,
  timeoutMs = DEFAULT_GATE_TIMEOUT_MS,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  verifyWaitMs = DEFAULT_VERIFY_WAIT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  spawnFn = spawn,
  killFn = defaultKill,
  now = Date.now,
  isAliveFn = defaultIsAlive,
  groupAliveFn,
  sleepFn = defaultSleep,
  onRegister,
  repoRoot,
  commandSignature,
  sessionId = null,
  platform = process.platform,
  spawnSyncFn,
  snapshotFn,
  verifyTree = true,
} = {}) {
  installExitHandler();
  const groupAlive = groupAliveFn ?? (killFn === defaultKill ? defaultGroupAlive : null);

  return new Promise((resolve) => {
    const startedAt = now();
    const startedMono = performance.now();
    /** @type {number|null} */
    let pid = null;
    /** @type {number|null} */
    let pgid = null;
    /** @type {string[]} */
    const killSignals = [];
    let fullOutput = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let cleanupError = null;
    let capturedBytes = 0;
    let timedOut = false;
    let overflow = false;
    let settled = false;
    let ladderStarted = false;
    // The signal that ended the child, from `close` (#1673): `exitCode` maps a
    // signal end to 1, so without this field it reads like a normal failure.
    /** @type {string|null} */
    let exitSignal = null;
    /** @type {number[]|null} */
    let survivors = [];
    /** @type {{pgid: number, signals: string[], survivors: number[]}|null} */
    let leftoverGroup = null;
    /** @type {ReturnType<typeof setTimeout>|null} */
    let timeoutTimer = null;
    /** @type {ReturnType<typeof setTimeout>|null} */
    let deadlineTimer = null;

    const finish = (childExitCode) => {
      if (settled) return;
      settled = true;
      fullOutput += stdoutDecoder.end() + stderrDecoder.end();
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (pgid !== null) LIVE_GROUPS.delete(pgid);
      let exitCode;
      if (timedOut) exitCode = 124;
      else if (overflow) exitCode = 1;
      else if (typeof childExitCode === 'number') exitCode = childExitCode;
      else exitCode = 1;
      resolve({
        exitCode,
        output: fullOutput.split('\n').slice(-OUTPUT_TAIL_LINES).join('\n').trim(),
        fullOutput,
        timedOut,
        overflow,
        killSignals,
        exitSignal,
        survivors,
        leftoverGroup,
        pid: pid ?? -1,
        pgid: pgid ?? -1,
        durationMs: Math.round(performance.now() - startedMono),
        ...(platform === 'win32' && ladderStarted ? { ok: cleanupError === null && survivors?.length === 0, error: cleanupError } : {}),
      });
    };

    let child;
    let spawnedAtMs;
    try {
      // Configured strings keep shell semantics; internal argv bypasses quoting.
      const options = {
        cwd, env, shell: !Array.isArray(cmd),
        ...(platform === 'win32' ? { windowsHide: true } : { detached: true }),
        stdio: ['ignore', 'pipe', 'pipe'],
      };
      spawnedAtMs = Date.now();
      // nosemgrep: unsafe-shell-spawn
      child = Array.isArray(cmd) ? spawnFn(cmd[0], cmd.slice(1), options) : spawnFn(cmd, options);
    } catch (err) {
      fullOutput = `process-group: failed to spawn "${cmd}": ${err?.message ?? String(err)}`;
      finish(1);
      return;
    }

    pid = typeof child?.pid === 'number' ? child.pid : null;
    // Under `detached: true` the child calls setsid, so it IS its own group
    // leader and pgid === pid (measured 2026-09-21, Darwin 25.6.0).
    pgid = pid;

    if (pgid !== null) {
      LIVE_GROUPS.set(pgid, { killFn, platform, spawnSyncFn, snapshotFn, child, spawnedAtMs, verifyTree });
      /** @type {GateProcessRecord} */
      const record = {
        pid,
        pgid,
        startTime: startedAt,
        commandSignature: commandSignature ?? buildCommandSignature(cmd),
        sessionId: sessionId ?? null,
        recordedAt: new Date(startedAt).toISOString(),
      };
      const register = onRegister ?? (repoRoot ? (r) => recordGateProcess(repoRoot, r, { platform }) : null);
      if (register) {
        try {
          register(record);
        } catch {
          /* the ledger is an aid to the reaper, never a gate precondition */
        }
      }
      // Prune AFTER the append, once per gate command — the ledger is
      // append-only and had NO production pruner, so it grew monotonically
      // (measured 2026-09-22: 369 lines/day on this host). Only on the real
      // sink: with an injected `onRegister` the caller owns its storage and a
      // prune here would write a file the test never asked for. Cheap by
      // construction (the file holds one line per gate command) and wrapped,
      // because a pruner that throws must not fail the gate it is housekeeping
      // for.
      if (!onRegister && repoRoot) {
        try {
          pruneGateProcessLedger(repoRoot, { platform });
        } catch {
          /* housekeeping, never a gate precondition */
        }
      }
    }

    // Signals are recorded AT SEND TIME, not merged from the ladder's return
    // value: a cooperative child closes before `killProcessGroup` resolves, and
    // a `killSignals` filled after `resolve()` reports an empty ladder for the
    // very case the ladder worked.
    const trackingKill = (target, signal) => {
      killSignals.push(signal);
      return killFn(target, signal);
    };

    const runLadder = () => {
      if (ladderStarted || pgid === null) return;
      ladderStarted = true;
      // Hard deadline: `close` waits for EVERY group member to close the shared
      // pipe, so one survivor would hang this promise forever.
      deadlineTimer = setTimeout(() => {
        if (survivors?.length === 0 && pgid !== null) survivors = [pgid];
        finish(null);
      }, killGraceMs + verifyWaitMs + 1000);
      deadlineTimer.unref?.();

      killProcessGroup(pgid, {
        killFn: trackingKill,
        platform, spawnSyncFn, snapshotFn, child, spawnedAtMs, verifyTree,
        killGraceMs,
        verifyWaitMs,
        isAliveFn,
        groupAliveFn: groupAlive,
        sleepFn,
        // Cancel the ladder the moment this promise settles. `finish()` has by
        // then deleted the pgid from LIVE_GROUPS, so a SIGKILL arriving
        // `killGraceMs` later would be aimed at an id nobody here owns any more
        // — and the kernel may have recycled it onto a foreign group.
        beforeSignal: () => !settled,
      })
        .then((res) => {
          survivors = res.survivors;
          if (platform === 'win32') {
            killSignals.push(...res.signalsSent);
            cleanupError = res.error ?? (res.aborted ? `aborted: ${res.aborted}` : null);
            if (cleanupError) fullOutput += `\nprocess-group: ${cleanupError}\n`;
            finish(null);
          }
          if (!res.ok) finish(null);
        })
        .catch((err) => {
          if (platform === 'win32') {
            survivors = null;
            cleanupError = `nicht messbar auf win32: ${err}`;
            fullOutput += `\nprocess-group: ${cleanupError}\n`;
          }
          finish(null);
        });
    };

    // Normal-exit leftover (#1704): the leader closed, but the group still has a
    // member. Same ladder, same `beforeSignal` gate and hard deadline as
    // `runLadder`, but its own record: the run itself stays a normal exit.
    const reapLeftoverGroup = (childExitCode) => {
      // Marks the group as being reaped, so a timeout firing during the grace
      // window cannot start a second ladder (or flip the run to 124).
      ladderStarted = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      const record = { pgid, signals: [], survivors: [] };
      leftoverGroup = record;
      deadlineTimer = setTimeout(() => {
        if (record.survivors.length === 0) record.survivors = [pgid];
        finish(childExitCode);
      }, killGraceMs + verifyWaitMs + 1000);
      deadlineTimer.unref?.();

      killProcessGroup(pgid, {
        killFn: (target, signal) => {
          record.signals.push(signal);
          return killFn(target, signal);
        },
        platform, killGraceMs, verifyWaitMs, sleepFn,
        // The leader is already reaped, so the leader-pid probe would read the
        // group as dead; verify on the GROUP instead.
        isAliveFn: groupAlive,
        groupAliveFn: groupAlive,
        // Settled only via the hard deadline here; after that the pgid is
        // deregistered and may be recycled, so no further signal (see runLadder).
        beforeSignal: () => !settled,
      })
        .then((res) => {
          if (!settled) record.survivors = Array.isArray(res.survivors) ? [...res.survivors] : [pgid];
        })
        .catch(() => {
          if (!settled) record.survivors = [pgid];
        })
        .finally(() => finish(childExitCode));
    };

    const onChunk = (decoder, chunk) => {
      if (overflow) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const text = decoder.write(bytes);
      capturedBytes += bytes.length;
      fullOutput += text;
      if (capturedBytes > maxOutputBytes) {
        overflow = true;
        fullOutput += `\nprocess-group: output exceeded ${maxOutputBytes} bytes — killing process group.\n`;
        runLadder();
      }
    };
    child.stdout?.on('data', (chunk) => onChunk(stdoutDecoder, chunk));
    child.stderr?.on('data', (chunk) => onChunk(stderrDecoder, chunk));

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        runLadder();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    child.on('error', (err) => {
      fullOutput += `\nprocess-group: child error: ${err?.message ?? String(err)}`;
      finish(1);
    });
    child.on('close', (code, signal) => {
      exitSignal = typeof signal === 'string' ? signal : null;
      // Windows cleanup must finish readback even if taskkill already closed pipes.
      if (platform === 'win32' && ladderStarted) return;
      const childExitCode = typeof code === 'number' ? code : null;
      // POSIX only: Windows has no process group to probe (its tree cleanup is
      // a separate path) and keeps its behaviour. One synchronous probe — when
      // the group is gone, the caller pays nothing extra.
      // Named ceiling (BV-004): the probe runs right after the leader was
      // reaped; a pgid recycled onto a foreign session leader inside that gap
      // would be probed and laddered. Needs the pid space to wrap within
      // milliseconds; revisit with an identity check (verifyProcessIdentity on
      // a group member) if a leftover is ever reported for a foreign command.
      if (!settled && !ladderStarted && platform !== 'win32' && pgid !== null && groupAlive?.(pgid) === true) {
        reapLeftoverGroup(childExitCode);
        return;
      }
      finish(childExitCode);
    });
  });
}

/**
 * Test-only: the pgids this process currently has registered for exit-time
 * cleanup. Exported so a test can prove a group is deregistered after `close`
 * instead of asserting on module internals.
 *
 * @returns {number[]}
 */
export function _liveGroupPgids() {
  return [...LIVE_GROUPS.keys()];
}
