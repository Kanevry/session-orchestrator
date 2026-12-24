#!/usr/bin/env node
/**
 * on-session-end.mjs — SessionEnd hook: emit orchestrator.session.ended.
 *
 * Symmetric counterpart to on-session-start.mjs's `orchestrator.session.started`.
 * Fires when the Claude Code / Codex session terminates (clear | logout |
 * prompt_input_exit | other). Emits ONE canonical lifecycle event via emitEvent()
 * so downstream consumers (convergence-monitor, tmux telemetry-stats,
 * gitlab-portfolio) can bound a session window from events.jsonl alone — previously
 * `session.started` had no terminal partner.
 *
 * JSONL format (`.orchestrator/metrics/events.jsonl`):
 *   {"timestamp":<ISO>,"event":"orchestrator.session.ended","session_id":"...","semantic_session_id":"...","reason":"<reason>","duration_ms":<int>}
 *   (`session_id` / `semantic_session_id` are omitted when unresolvable — #1068 AC1.
 *    `duration_ms` likewise: it is written ONLY when the ending session IS the
 *    one `current-session.json` records AND a start timestamp parsed. A
 *    fabricated `0` reads as a measured zero-length session and is
 *    indistinguishable from one — 1082 of 1498 fleet records (72,2 %) carried
 *    exactly that zero, measured 2026-09-02. Omit, never fabricate.)
 *
 * Exit codes: 0 always (informational hook — must never block session teardown).
 * stdin: optional JSON { hook_event_name:"SessionEnd", session_id?, reason?, cwd? }.
 *
 * Registered SYNC (no `async` flag) in hooks.json/hooks-codex.json — mirrors on-stop.mjs.
 * A terminal event must be persisted BEFORE teardown, so we deliberately do NOT
 * fire-and-forget: emitEvent's appendFile is sub-millisecond and its webhook is itself
 * fire-and-forget, so the synchronous window does not meaningfully delay teardown.
 *
 * Codex (#1919): hooks-codex.json wires this file on SessionEnd since codex-cli
 * 0.160 (measured firing on 0.160.1, 2026-11-02, payload `{session_id,
 * transcript_path (null when ephemeral), cwd, hook_event_name, reason:"other"}`,
 * no `source` key). Codex caps a SessionEnd hook at 3 s, so the manifest says
 * `timeout: 3` and the telemetry flush takes a Codex-specific ceiling
 * (resolveTelemetryFlushTimeoutMs). CEILING, accepted deliberately: the
 * abandoned-session backfill stays unconditional, so a one-shot `codex exec`
 * run (reason "other") now runs it at its end too. Revisit if Codex starts
 * sending a reason that distinguishes a clean exec exit.
 */

import { promises as fs, lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { shouldRunHook } from './_lib/profile-gate.mjs';

import { emitEvent, emitEventOnce } from '../scripts/lib/events.mjs';
import { detectPlatform, getProjectDir, resolveSessionRoot, resolveStateDir } from '../scripts/lib/platform.mjs';
import { execFileSync } from '../scripts/lib/native-command.mjs';
import { hookProgram } from '../scripts/lib/program-lookup.mjs';
import {
  ledgerTokenFor,
  removeOwnDispatchLedger,
  sweepStaleDispatchLedgers,
} from '../scripts/lib/wave-dispatch-ledger.mjs';
import {
  backfillAbandonedSession,
  backfillCompletedFromStateMd,
} from '../scripts/lib/session-close-backfill.mjs';
import {
  readLockDetailed,
  release,
  loadOwnerProof,
  OWNER_PROOF_RELPATH,
  isLockOwnedByProof,
} from '../scripts/lib/session-lock.mjs';
import { NO_RUN_ACTION } from '../scripts/lib/session-schema/work-evidence.mjs';
import { parseSessionId } from '../scripts/lib/session-id.mjs';
import { parseStateMd } from '../scripts/lib/state-md/yaml-parser.mjs';
import { DEFAULT_STATE_MD_SIZE_CEILING_BYTES, resolveStateMdPath } from '../scripts/lib/state-md/frontmatter-mutators.mjs';
import { readProcessLocalSessionIds } from '../scripts/lib/session-identity/own-session.mjs';
import { readTailWindow } from '../scripts/lib/tail-window.mjs';
import { isMainModule } from '../scripts/lib/is-main-module.mjs';
import { deregisterSelf, logSweepEvent } from '../scripts/lib/session-registry.mjs';
import { readConfigFile, parseSessionConfig } from '../scripts/lib/config.mjs';
import { flush } from '../scripts/lib/telemetry/sync.mjs';
import { attemptLockReconciliation } from './_lib/lock-reconcile.mjs';
import { atomicMutateJson } from './_lib/atomic-json.mjs';
import { resolveOwnLockRoot } from './_lib/hook-root.mjs';

/** Budget for the one `git rev-parse` the ledger cleanup spends (SessionEnd timeout: 10 s). */
const LEDGER_ROOT_GIT_TIMEOUT_MS = 1500;

/**
 * #2020 — remove this session's `wave-dispatch-scopes.<token>.json`/`.lock`
 * and sweep other sessions' leftovers older than `LEDGER_SWEEP_MAX_AGE_MS`.
 *
 * The root is resolved EXACTLY as `hooks/pre-task-scope-disjoint.mjs` anchors
 * the ledger: payload `cwd` (else `$CLAUDE_PROJECT_DIR`, else `process.cwd()`)
 * through `git rev-parse --show-toplevel` into `resolveSessionRoot()`. The lock
 * root and the launch root are added because the dispatch-time `cwd` may differ
 * from the ending one; removing the OWN-token file at each is safe by name.
 * Ceiling: a ledger written under a repo the session `cd`ed into and left is
 * not reached here — the 7-day sweep of that repo's next SessionEnd takes it.
 *
 * The sweep spares the token of each root's `session.lock` holder. Never
 * throws; every failure leaves files in place.
 *
 * @param {object|null} input SessionEnd payload
 * @param {string} lockRoot
 * @param {string} projectRoot
 * @returns {{ removed: string[], swept: string[] }}
 */
export function cleanupDispatchLedgers(input, lockRoot, projectRoot) {
  const removed = [];
  const swept = [];
  try {
    const cwd = typeof input?.cwd === 'string' && input.cwd !== ''
      ? input.cwd
      : (process.env.CLAUDE_PROJECT_DIR || process.cwd());
    let toplevel = '';
    try {
      toplevel = execFileSync(hookProgram('git', cwd), ['rev-parse', '--show-toplevel'], {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: LEDGER_ROOT_GIT_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      }).trim();
    } catch { /* no git here — resolveSessionRoot falls back like the writer */ }
    const roots = new Set([resolveSessionRoot(cwd, toplevel), lockRoot, projectRoot]
      .filter((r) => typeof r === 'string' && r !== ''));
    const rawId = input?.session_id;
    for (const root of roots) {
      removed.push(...removeOwnDispatchLedger(root, rawId));
      const keepTokens = [];
      if (typeof rawId === 'string' && rawId !== '') keepTokens.push(ledgerTokenFor(rawId));
      const lock = readLockDetailed({ repoRoot: root });
      if (lock.status === 'ok' && typeof lock.lock?.session_id === 'string') {
        keepTokens.push(ledgerTokenFor(lock.lock.session_id));
      } else if (lock.status !== 'absent') {
        continue; // an unreadable lock may name a live session: no sweep at this root
      }
      swept.push(...sweepStaleDispatchLedgers(root, { keepTokens }));
    }
  } catch { /* best-effort — never block teardown */ }
  return { removed, swept };
}

/** SessionEnd reasons after which the session continues or was cleared on purpose — never 'abandoned'. */
const ABANDON_BACKFILL_SKIP_REASONS = new Set(['clear', 'resume']);

/** #2442 — the one event of the learning-loop step (a plain literal for the events census). */
const LEARNING_LOOP_EVENT = 'orchestrator.learning_loop.reported';

/**
 * A completed foreign override may have been skipped by writeStateMd (#1640).
 * Check only the active harness's regular file. Both the native process id and
 * the file's raw id must match stdin. No label, ledger or other harness fallback.
 */
function activePlanBehindOverride(root, selected, rawSessionId) {
  const override = process.env.SO_STATE_DIR?.trim();
  if (!override || selected !== path.resolve(root, override, 'STATE.md')) return null;
  const dir = path.resolve(root, resolveStateDir());
  const file = path.join(dir, 'STATE.md');
  if (file === selected || !readProcessLocalSessionIds().includes(rawSessionId)) return null;
  try {
    if (!lstatSync(dir).isDirectory() || !lstatSync(file).isFile()) return null;
    const { text, cut, size } = readTailWindow(file, DEFAULT_STATE_MD_SIZE_CEILING_BYTES, { noFollow: true });
    if (cut || Buffer.byteLength(text) !== size) return null;
    const active = parseStateMd(text)?.frontmatter;
    return active?.status === 'active' && active['session-id'] === rawSessionId ? active : null;
  } catch {
    return null;
  }
}

/**
 * #2442 — the ending session's type, read ONLY from a STATE.md that provably
 * belongs to it. STATE.md is repo-global and outlives its session (one from
 * 03.12. was still `status: active` on 12.12.), so its `session-type` speaks
 * for this session only when its `session-id` equals the RAW stdin id, or —
 * for a STATE.md without `session-id` — its `session` label equals the
 * attested semantic id. Never the fallback `sessionId` of `resolveSession()`:
 * that one is taken from the very file whose ownership is in question (F-A).
 *
 * CEILING (BV-004): a deep session with `/clear` and without `/close` gets NO
 * report. STATE.md keeps the raw id from before the `/clear` (only `/close`
 * 3.4 re-stamps it), and on-session-start.mjs mints a NEW semantic label on
 * `/clear` (it reuses the old one only for the same raw id; `resolveSemanticSessionId`
 * takes max+1 over all sources including STATE.md `session:`), so neither id
 * links the new raw id to the old STATE.md — it reads `foreign-state-md`.
 * A label fallback cannot close this: the labels never match. Revisit trigger:
 * a continuation key in `current-session.json` (#2450).
 *
 * Three outcomes, never a guess: `measured` + `session_type`, or `unmeasurable`
 * + `reason` (`no-own-id`, `no-state-md`, `unparseable-state-md`,
 * `state-md-without-id`, `foreign-state-md`, `no-session-type`).
 * `orchestrator.session.shape_resolved` is not read: it existed for 39 of 173
 * started sessions (since 2026-11-11), and reading the ledger costs budget.
 *
 * @param {string} root
 * @param {{rawSessionId: string|null, semanticSessionId: string|null}} ids
 * @returns {{state: 'measured', session_type: string}|{state: 'unmeasurable', reason: string}}
 */
export function detectOwnSessionType(root, { rawSessionId, semanticSessionId }) {
  if (!rawSessionId && !semanticSessionId) return { state: 'unmeasurable', reason: 'no-own-id' };
  let raw, selected;
  try {
    selected = resolveStateMdPath(root);
    raw = readFileSync(selected, 'utf8');
  } catch {
    return { state: 'unmeasurable', reason: 'no-state-md' };
  }
  let fm = parseStateMd(raw)?.frontmatter;
  if (!fm || typeof fm !== 'object') return { state: 'unmeasurable', reason: 'unparseable-state-md' };
  const fileRaw = typeof fm['session-id'] === 'string' ? fm['session-id'].trim() : '';
  const fileLabel = typeof fm.session === 'string' ? fm.session.trim() : '';
  let own;
  if (fileRaw !== '') own = fileRaw === rawSessionId;
  else if (fileLabel !== '') own = fileLabel === semanticSessionId;
  else return { state: 'unmeasurable', reason: 'state-md-without-id' };
  if (!own) {
    const active = rawSessionId && fileRaw && fm.status === 'completed'
      ? activePlanBehindOverride(root, selected, rawSessionId)
      : null;
    if (!active) return { state: 'unmeasurable', reason: 'foreign-state-md' };
    fm = active;
  }
  const type = typeof fm['session-type'] === 'string' ? fm['session-type'].trim() : '';
  if (type === '') return { state: 'unmeasurable', reason: 'no-session-type' };
  return { state: 'measured', session_type: type };
}

/**
 * Kill timeout and soft deadline of the learning-loop child — the HARD limit of
 * step (c3), `{ killMs, budgetMs }`, per harness SessionEnd cap. Every hook
 * run already spends ~100 ms on its own Node start and module load (64-85 ms
 * over 15 runs on the M4 at load 3.2, 2026-12-12), up to 500 ms on stdin,
 * ~845 ms (median) on the backfill and the flush
 * ({@link resolveTelemetryFlushTimeoutMs}: 700 ms on Codex, 2 s elsewhere):
 *   - Codex, cap 3 s (`hooks/hooks-codex.json`): kill 500 ms, sum ~2.65 s; the
 *     flush's margin shrinks by the same 500 ms in the worst case.
 *   - Cursor, cap 5 s (`hooks/hooks-cursor.json`): kill 1000 ms, sum ~4.45 s.
 *   - Claude and Pi, cap 10 s (`hooks/hooks.json`, `hooks/hooks-pi.json`):
 *     kill 3 s, sum ~6.45 s, which leaves the backfill tail several seconds.
 * CEILING (BV-004): the remaining steps (event appends, lock release,
 * registry) are not itemised; they share what the sum leaves, ~350 ms on
 * Codex. Revisit on a measured Codex SessionEnd overrun.
 * The soft deadline sits below the kill (150 / 200 / 500 ms), so a slow run
 * still writes a partial report. Measured on the M4 at load 3.8-4.4
 * (2026-12-12): 96-132 ms for the whole child, 77-83 ms of it Node start plus
 * module load — a 4x margin on Codex only, which is why the others get more.
 *
 * The harness comes from `detectPlatform()` (SO_PLATFORM first, which the
 * Cursor hook bridge sets to `cursor`), not from SO_PLATFORM alone as in the
 * flush: that one never needed to tell Cursor apart. CEILING (BV-004): a
 * Cursor run without SO_PLATFORM, CURSOR_RULES_DIR or a `.cursor/rules`
 * ancestor of the cwd reads `claude` and gets the 3 s kill; revisit on a
 * measured Cursor SessionEnd overrun.
 *
 * @param {string} [platform] `claude` | `codex` | `cursor` | `pi`
 * @returns {{killMs: number, budgetMs: number}}
 */
export function resolveLearningLoopTimeouts(platform = detectPlatform()) {
  if (platform === 'codex') return { killMs: 500, budgetMs: 350 };
  if (platform === 'cursor') return { killMs: 1000, budgetMs: 800 };
  return { killMs: 3000, budgetMs: 2500 };
}
const TAIL_RUNNER_PATH = fileURLToPath(new URL('../scripts/lib/session-end/tail-runner.mjs', import.meta.url));

/**
 * Run `tail-runner.mjs --learning-loop-report` as a child and return the event
 * fields. Out of process on purpose: the kill timeout preempts (an in-process
 * deadline cannot interrupt synchronous file work), a load failure stays in
 * the child, and the module's import graph (reconcile engine, validators that
 * launch `git`) stays out of this hook's (`hooks/_lib/hook-import-set.json`).
 * Errors are distinct: `timeout`, `exit-<code>`, `spawn-failed`,
 * `unparseable-output`, or the runner's own refusal reason. Never throws.
 *
 * @param {{root: string, rawSessionId: string|null, semanticSessionId: string|null}} ctx
 * @returns {object}
 */
function runLearningLoopChild({ root, rawSessionId, semanticSessionId }) {
  const { killMs, budgetMs } = resolveLearningLoopTimeouts();
  let out;
  try {
    out = execFileSync(process.execPath, [
      TAIL_RUNNER_PATH, '--learning-loop-report', '--repo-root', root,
      '--session-id', String(rawSessionId ?? ''),
      ...(semanticSessionId ? ['--semantic-session-id', semanticSessionId] : []),
      '--budget-ms', String(budgetMs),
    ], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: killMs,
      killSignal: 'SIGKILL',
    });
  } catch (err) {
    if (err?.code === 'ETIMEDOUT' || err?.signal === 'SIGKILL') return { ran: false, error: 'timeout' };
    if (Number.isInteger(err?.status)) return { ran: false, error: `exit-${err.status}` };
    return { ran: false, error: 'spawn-failed' };
  }
  let res;
  try {
    res = JSON.parse(String(out).trim().split('\n').pop());
  } catch {
    return { ran: false, error: 'unparseable-output' };
  }
  if (res?.ran !== true) return { ran: false, error: typeof res?.reason === 'string' ? res.reason : 'unparseable-output' };
  return {
    ran: true,
    steps: res.steps,
    skipped_steps: res.skipped_steps,
    failed_steps: res.failed_steps,
    report_path: res.report_path,
    budget_ms: budgetMs,
    kill_ms: killMs,
  };
}

/**
 * #2442 (owner decision queue #19400) — the learning loop's mechanical steps at
 * the end of every DEEP session, as a report: reconcile backlog count, rule and
 * learnings sweep dry runs, and the code analyzers of `/evolve analyze`, written
 * to `.orchestrator/tmp/learning-loop/<id>.json` by `runLearningLoopReport()`
 * (`scripts/lib/session-end/tail-runner.mjs`). Nothing becomes a rule here.
 *
 * The type counts only from a STATE.md this session owns by its raw id
 * ({@link detectOwnSessionType}). CEILING (BV-004): a deep session with
 * `/clear` and without `/close` gets no report — STATE.md carries the raw id
 * from before the `/clear` and the start hook mints a new label, so the end
 * reads `foreign-state-md`. Revisit trigger: a continuation key in
 * `current-session.json` (#2450). The child gets a hard kill per harness
 * ({@link resolveLearningLoopTimeouts}: Codex 500 ms, Cursor 1000 ms,
 * otherwise 3000 ms).
 *
 * Skipped without a record for `clear`/`resume` (the logical session goes on;
 * its real end reports). Every other end emits ONE
 * `orchestrator.learning_loop.reported` with the detection state, once per raw
 * id AND outcome (`emitEventOnce`). A new event on purpose: `reconcile.completed` and
 * `evolve.completed` have readers (maintenance-due banner, instruction-budget
 * guard) that a report must not satisfy.
 *
 * The report runs in a child process (`runLearningLoopChild`), only for a
 * measured deep session. Never throws.
 *
 * @param {{root: string, reason: string, rawSessionId: string|null, semanticSessionId: string|null}} ctx
 * @returns {Promise<void>}
 */
async function reportLearningLoop({ root, reason, rawSessionId, semanticSessionId }) {
  if (ABANDON_BACKFILL_SKIP_REASONS.has(reason)) return;
  const started = Date.now();
  let payload;
  try {
    const detected = detectOwnSessionType(root, { rawSessionId, semanticSessionId });
    if (detected.state !== 'measured') {
      payload = { detection: 'unmeasurable', detection_reason: detected.reason, ran: false };
    } else if (detected.session_type !== 'deep') {
      payload = { detection: 'measured', session_type: detected.session_type, ran: false };
    } else {
      payload = {
        detection: 'measured',
        session_type: 'deep',
        ...runLearningLoopChild({ root, rawSessionId, semanticSessionId }),
      };
    }
  } catch {
    payload = { ran: false, error: 'exception' };
  }
  // The outcome joins the once-key: a session that first ended before its
  // STATE.md existed, or whose deep run timed out, and that ends again later
  // still gets its record of the later outcome.
  const outcome = [payload.session_type ?? payload.detection_reason, payload.ran ? 'ran' : payload.error ?? 'not-run'].join('/');
  try {
    await emitEventOnce(LEARNING_LOOP_EVENT, {
      ...(rawSessionId ? { session_id: rawSessionId } : {}),
      ...(semanticSessionId ? { semantic_session_id: semanticSessionId } : {}),
      ...payload,
      duration_ms: Date.now() - started,
    }, rawSessionId ? { onceKey: `learning-loop|${rawSessionId}|${outcome}` } : {});
  } catch { /* telemetry never blocks the hook (#1183) */ }
}

// ---------------------------------------------------------------------------
// stdin reading (inline — SessionEnd hooks exit 0 always, never deny)
// ---------------------------------------------------------------------------

/**
 * Read stdin to EOF and parse as JSON. Returns null on empty / parse failure / timeout.
 * @returns {Promise<object|null>}
 */
async function readStdinJson() {
  return new Promise((resolve) => {
    const chunks = [];
    // 500 ms cap (aligned with on-session-start.mjs) — the SessionEnd hook
    // budget is ~5 s and a 4 s stdin wait is tail-risk with no upside: the
    // harness delivers stdin immediately or not at all.
    const timer = setTimeout(() => { process.stdin.destroy(); resolve(null); }, 500);

    if (process.stdin.readableEnded) { clearTimeout(timer); resolve(null); return; }

    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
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

/**
 * Resolve this session's id + duration + semantic id. A stdin session_id wins
 * ONLY when it parses as a UUID; otherwise fall back to
 * `.orchestrator/current-session.json` (written by on-session-start.mjs).
 * duration_ms is only computed when the ENDING session is the one recorded in
 * current-session.json — never fabricated for a mismatched / unknown session.
 * Not measurable ⇒ `durationMs: null`, and the caller then OMITS the key
 * entirely (#1193 W5 F1, the last site of the omit-never-fabricate class this
 * session removed from `session.stopped` and `agent.stopped`).
 *
 * #1091 / Kanevry#66 — WRITER/READER SYMMETRY. `on-session-start.mjs`
 * (`resolveSessionId`, :316-317) accepts a stdin raw id only when
 * `parseSessionId(fromStdin)?.format === 'uuid'` and otherwise mints a
 * `randomUUID()`; `current-session.json`, `session.lock` and the host registry
 * are therefore ALWAYS keyed by a UUID. This reader used to accept ANY
 * non-empty stdin string, so a harness that passed a non-UUID id
 * (`{"session_id":"not-a-uuid"}`) resolved a key that matches nothing written
 * at start: the raw-ID ownership compare below (:330) fails, the lock is
 * neither released nor reconciled, and it LEAKS until its TTL expires. Same
 * for `deregisterSelf()`, whose registry file is named after the id
 * `registerSelf()` used. Mirroring the writer's rule here makes the fallback
 * (which reads exactly those artifacts) the single source of the identity.
 * The ownership compare itself stays an exact string `===` — this changes
 * WHICH id is compared, never HOW.
 *
 * `semanticSessionId` is read from current-session.json (present since #587):
 * it is the SEMANTIC id (`<branch>-<date>-<mode>-<n>`) that sessions.jsonl is
 * keyed by, and the id the backfill (C1 #724) uses when the stdin session_id is
 * a harness UUID with no lock.acquired bridge. It is never a lock-release
 * ownership identity; only the raw/native `sessionId` may release a live lock.
 *
 * #863 defect (c) — `semanticSessionId` is gated by the SAME "ending session
 * IS the recorded one" check as `durationMs` above. `current-session.json` is
 * a single repo-global file: it always reflects whichever session most
 * recently ran SessionStart, which may be a DIFFERENT, still-live session
 * when multiple windows share this repo. An unrelated/mismatched ending
 * session therefore resolves `semanticSessionId: null` rather than inheriting
 * another live session's backfill identity.
 *
 * #1193 W4a review F-A — `isRecordedSession` is computed from the RAW stdin
 * UUID, NEVER from the resolved `sessionId`. The old order was
 * `if (sessionId === null) sessionId = recordedId;` followed by
 * `sessionId === recordedId`, which is SELF-FULFILLING: whenever stdin carried
 * no session_id (or a non-UUID one), the fallback assigned the file's own id
 * and the compare then trivially succeeded. Reproduced twice 2026-09-02 —
 * peer-owned `current-session.json` (`last_wave: 3`) plus stdin
 * `{"reason":"other"}` emitted `wave.completed` for the PEER's wave and wrote
 * `last_wave_completed: 3` into the PEER's file, after which the peer's own
 * SessionEnd stayed silent. The same vacuous predicate had always gated
 * `durationMs` and `semanticSessionId`, so the #863 guard was hollow on that
 * path too. One root fix (BV-003) for all three consumers: a `null` raw id
 * means "not attestable" ⇒ `false`.
 *
 * WHY `sessionId` STILL FALLS BACK while the predicate does not. The two are
 * deliberately asymmetric. `sessionId` is the hook's ACTOR identity — the id
 * `deregisterSelf()` and the lock-release ownership compare use, and its
 * current-session.json fallback is a named contract pinned by
 * `tests/hooks/on-session-end.test.mjs` ("falls back to current-session.json
 * session_id when stdin omits it"). `isRecordedSession` is an OWNERSHIP
 * ASSERTION about a repo-global file; an assertion may never be derived from
 * the very value it is asserting about. So the fallback stays for the emitted
 * `session_id` field, and every claim that speaks FOR the recorded session
 * (`duration_ms`, `semantic_session_id`, the final `wave.completed`) is gated
 * on the strict raw compare instead. Precedent: `hooks/on-stop.mjs`
 * `resolveStopDuration()`, which refuses the resolved id for the same reason.
 *
 * @param {object|null} input
 * @param {string} projectRoot
 * @returns {Promise<{sessionId: string|null, semanticSessionId: string|null, durationMs: number|null, isRecordedSession: boolean, rawStdinId: string|null}>}
 */
async function resolveSession(input, projectRoot) {
  const fromStdin = input?.session_id ?? input?.sessionId ?? null;
  // UUID-only, exactly as the writer decides it (see the docblock above).
  const rawStdinId = parseSessionId(fromStdin)?.format === 'uuid' ? fromStdin : null;
  let sessionId = rawStdinId;

  let recordedId = null;
  let semanticSessionId = null;
  let startedAtMs = null;
  try {
    const raw = await fs.readFile(
      path.join(projectRoot, '.orchestrator', 'current-session.json'),
      'utf8',
    );
    const parsed = JSON.parse(raw);
    if (typeof parsed.session_id === 'string' && parsed.session_id.length > 0) {
      recordedId = parsed.session_id;
    }
    if (typeof parsed.semantic_session_id === 'string' && parsed.semantic_session_id.length > 0) {
      semanticSessionId = parsed.semantic_session_id;
    }
    if (typeof parsed.timestamp === 'string') {
      const t = Date.parse(parsed.timestamp);
      if (!Number.isNaN(t)) startedAtMs = t;
    }
  } catch { /* missing or unparseable is fine */ }

  // Actor-identity fallback ONLY — see the docblock's asymmetry note. This
  // value must NEVER feed the ownership predicate below.
  if (sessionId === null) sessionId = recordedId;

  // Only trust the recorded start time when the ending session IS the recorded
  // one — decided on the RAW stdin id, so an absent/non-UUID id is `false`
  // rather than self-fulfilling (F-A).
  const isRecordedSession = rawStdinId !== null && rawStdinId === recordedId;
  const durationMs = startedAtMs !== null && isRecordedSession
    ? Math.max(0, Date.now() - startedAtMs)
    : null;

  // #863 defect (c) — same guard as durationMs above: only surface the
  // recorded semantic id when THIS ending session is genuinely the one
  // current-session.json describes. See the docblock above for the exact
  // contamination scenario this closes.
  const resolvedSemanticSessionId = isRecordedSession ? semanticSessionId : null;

  // `rawStdinId` is returned so a LATER read of current-session.json can
  // re-verify ownership against the same identity (W4c Q1-LOW-TOCTOU) instead
  // of trusting an attestation made against an earlier read of the file.
  return {
    sessionId,
    semanticSessionId: resolvedSemanticSessionId,
    durationMs,
    isRecordedSession,
    rawStdinId,
  };
}

/**
 * POST budget for the close-time telemetry flush (ms).
 *
 * NAMED CEILING, and the reason it is BELOW the module default POST_TIMEOUT_MS
 * (3000): the two timeouts fail differently.
 *
 *   - This one expiring is LOSSLESS. `flush()` catches the abort and routes the
 *     record into the bounded offline queue; the daily fallback
 *     (`shouldDailyFlush`) drains it on a later session.
 *   - The HARNESS timeout expiring is LOSSY. Claude Code kills the hook process
 *     mid-flight, so the enqueue never runs and the record is simply gone —
 *     which is the exact failure #1138 exists to remove.
 *
 * So the internal bound must stay comfortably under the harness bound, not
 * merely below it. Budget (hooks/hooks.json `SessionEnd.timeout: 10` s, raised
 * from 5 with this change): up to 500 ms stdin + a backfill measured at a
 * ~845 ms median (its TAIL, not its median, is what would collide) + lock
 * release + deregistration, then this 2 s. That leaves several seconds of slack
 * for the backfill tail while still covering a normal round-trip many times
 * over.
 *
 * Revisit if the hooks.json SessionEnd timeout changes — the pin lives in
 * tests/hooks/on-session-end.test.mjs.
 */
const TELEMETRY_FLUSH_TIMEOUT_MS = 2000;

/**
 * Codex caps SessionEnd at 3 s; 500 ms stdin + ~845 ms backfill MEDIAN + 700 ms
 * flush stays under it. The backfill tail is unmeasured (the live run of
 * 2026-11-02 shows the hook finishing within the run's last second, not its
 * duration); a tail overrun loses only this telemetry record, because the lock
 * release and the deregistration run before the flush. hooks-codex.json therefore registers this file with
 * `timeout: 3`, and the internal flush bound must stay below that harness bound
 * for the same reason as above (an internal timeout queues, a harness kill loses).
 */
const CODEX_TELEMETRY_FLUSH_TIMEOUT_MS = 700;

/**
 * The telemetry-flush bound for the platform this hook runs on.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {number} milliseconds
 */
export function resolveTelemetryFlushTimeoutMs(env = process.env) {
  return env.SO_PLATFORM === 'codex' ? CODEX_TELEMETRY_FLUSH_TIMEOUT_MS : TELEMETRY_FLUSH_TIMEOUT_MS;
}

/**
 * Read `persistence` from the repo's Session Config. Defaults to `true` — the
 * same default `scripts/lib/config.mjs` applies — so an unreadable or absent
 * CLAUDE.md (or its Codex alias AGENTS.md) never silently disables the flush.
 *
 * @param {string} projectRoot
 * @returns {Promise<boolean>}
 */
async function readPersistence(projectRoot) {
  try {
    const md = await readConfigFile(projectRoot);
    return parseSessionConfig(md).persistence !== false;
  } catch {
    return true;
  }
}

/**
 * Characters kept from `flush()`'s raw `reason` in the event record.
 *
 * NAMED CEILING (BV-004): `flush()` may return `build-error: <message>`, i.e.
 * unbounded free text, into a stream whose purpose is aggregation. 200 mirrors
 * the sibling bound in `scripts/lib/session-start-probes.mjs`; the banner
 * re-bounds to 120 and strips control bytes on its own side, because the ledger
 * is an untrusted string source for anything that renders it.
 * REVISIT TRIGGER: a legitimate `flush()` reason longer than 200 characters.
 */
const FLUSH_REASON_MAX_CHARS = 200;

/**
 * Reduce a `flush()` result to the three-field breadcrumb the event carries.
 * Harness refusals produce `skipped` with `non-interactive` or
 * `unverified-harness` in both reason fields.
 *
 * `reason` is the FULL reason (length-bounded, see FLUSH_REASON_MAX_CHARS) and
 * `reason_class` is its head token — the part before the first `:` — so an
 * aggregation by class stays possible without destroying the detail.
 *
 * #1392, the defect this shape replaces: `reason` used to BE the head token
 * (`String(res?.reason ?? 'unknown').split(':')[0]`). All five sandbox
 * refusals `scripts/lib/telemetry/sync.mjs` produces (`sandbox:temp-root`,
 * `sandbox:probe-failed`, …) were therefore written as bare `sandbox`, while
 * the one reader — `scripts/lib/telemetry-flush-health-banner.mjs` — requires
 * `reason.startsWith('sandbox:')`. The banner could not fire on any record this
 * emitter ever wrote, and a mute instrument looks exactly like a healthy
 * channel (HR-105). The cut is irrecoverable at the reader, so the fix belongs
 * here: persist the full reason, carry the class beside it.
 *
 * @param {{sent?: boolean, queued?: boolean, reason?: string}|null|undefined} res
 * @returns {{outcome: 'sent'|'queued'|'gated'|'skipped', reason: string, reason_class: string}}
 */
export function classifyFlush(res) {
  const reason = String(res?.reason ?? 'unknown').slice(0, FLUSH_REASON_MAX_CHARS);
  const reasonClass = reason.split(':')[0];
  if (res?.sent === true) return { outcome: 'sent', reason, reason_class: reasonClass };
  if (res?.queued === true) return { outcome: 'queued', reason, reason_class: reasonClass };
  if (reasonClass === 'gated') return { outcome: 'gated', reason, reason_class: reasonClass };
  return { outcome: 'skipped', reason, reason_class: reasonClass };
}

/**
 * #1138 — the MECHANICAL telemetry flush.
 *
 * Until now the close-time flush existed only as prose in
 * `skills/session-end/SKILL.md` § Phase 3.45, i.e. it ran only when the
 * coordinator LLM happened to execute that phase. Measured 2026-08-23: 588
 * session closes across 13 repos produced 82 ingest records (~14%). A hook is
 * the only caller that fires on EVERY close, including the ones that never
 * reach `/close` at all.
 *
 * Strictly best-effort: never throws, and bounded by resolveTelemetryFlushTimeoutMs().
 * The consent gate lives INSIDE `flush()` (`resolveConsent()` is its first
 * statement) — this function deliberately does not re-implement it, so there is
 * exactly one place where "may we send?" is decided.
 *
 * Always emits `orchestrator.telemetry.flush` with `{ outcome, reason,
 * reason_class }` and NOTHING else — no payload, no anon_id. Per
 * `.claude/rules/host-resources.md`
 * HR-105, a mechanism whose firing rate nothing records cannot be falsified;
 * this event is what makes the flush rate measurable next time.
 *
 * @param {string} projectRoot
 * @returns {Promise<void>}
 */
async function flushTelemetry(projectRoot, rawSessionId) {
  let result;
  try {
    result = (await readPersistence(projectRoot))
      ? classifyFlush(await flush({
        rawSessionId,
        metricsDir: path.join(projectRoot, '.orchestrator', 'metrics'),
        timeoutMs: resolveTelemetryFlushTimeoutMs(),
      }))
      // `persistence: false` means this session leaves no durable local trace;
      // a telemetry ping is a durable record too, so it honours the same switch.
      // `reason_class` is spelled out on BOTH non-flush() branches so every
      // record of this event carries the same three keys — a consumer grouping
      // by class must not have to treat "absent" as a fourth class.
      : { outcome: 'skipped', reason: 'persistence-disabled', reason_class: 'persistence-disabled' };
  } catch {
    result = { outcome: 'skipped', reason: 'error', reason_class: 'error' };
  }

  // `result` is passed through verbatim: it holds EXACTLY
  // {outcome, reason, reason_class}, so no payload field can leak into the
  // event by accident.
  try {
    await emitEvent('orchestrator.telemetry.flush', result);
  } catch { /* observability is best-effort */ }
}

/**
 * #1068 AC2 — emit ONE canonically queryable outcome per backfill attempt.
 *
 * Until now a backfill result reached exactly one place:
 * `.orchestrator/metrics/session-close-backfill.log`, a side-log no lifecycle
 * consumer reads and no staleness/integrity check joins against. The event
 * stream is where every other lifecycle fact already lives, so the outcome goes
 * there too — carrying IDENTITY (`session_id` raw UUID + the record id the
 * backfill acted on + the attested semantic id), ACTION, and, when the action
 * was an error, its REASON. The side-log is unchanged and remains the verbose
 * copy; this is the queryable one.
 *
 * `kind` distinguishes the two backfill classes, which share the log file and
 * would otherwise be indistinguishable in aggregate: `'abandoned'`
 * (`backfillAbandonedSession`) vs `'state-md-completed'`
 * (`backfillCompletedFromStateMd`).
 *
 * Every id key is OMITTED when unknown — never `""`, never a guess (#1068 AC1).
 * Best-effort throughout: observability must never block teardown.
 *
 * @param {'abandoned'|'state-md-completed'} kind
 * @param {{action?: string, sessionId?: string|null, supersedes?: string, error?: string}|null|undefined} result
 * @param {{sessionId: string|null, semanticSessionId: string|null}} ids
 * @returns {Promise<void>}
 */
async function emitBackfillOutcome(kind, result, { sessionId, semanticSessionId }) {
  try {
    const recordId = typeof result?.sessionId === 'string' ? result.sessionId : null;
    await emitEvent('orchestrator.session.backfill_completed', {
      kind,
      action: typeof result?.action === 'string' ? result.action : 'unknown',
      ...(sessionId !== null ? { session_id: sessionId } : {}),
      ...(semanticSessionId !== null ? { semantic_session_id: semanticSessionId } : {}),
      ...(recordId !== null ? { record_id: recordId } : {}),
      ...(typeof result?.supersedes === 'string' ? { supersedes: result.supersedes } : {}),
      ...(typeof result?.error === 'string' ? { reason: result.error } : {}),
    });
  } catch { /* observability is best-effort */ }
}

/**
 * Emit `orchestrator.wave.final_refused` — the SIBLING event to
 * `orchestrator.wave.completed` for every refusal path inside
 * {@link emitFinalWaveCompleted} (#1201 Part B / Discovery D8). Deliberately
 * a separate event name rather than `orchestrator.wave.completed` carrying
 * `emitted:false`: existing consumers of `.completed` treat every row as a
 * finished wave, and overloading it would silently corrupt that count.
 *
 * Wrapped in its OWN try/catch — independent of the caller's outer
 * try/catch — so a telemetry failure on ONE refusal path can never surface
 * as a failure of teardown, matching the best-effort contract every other
 * emit in this SessionEnd hook already carries.
 *
 * @param {{sessionId: string|null, semanticSessionId: string|null}} ids
 * @param {'not-recorded'|'clear'|'resume'|'unreadable'|'session-id-mismatch'|'no-wave'|'already-completed'|'exception'} reason
 * @param {number} [waveNumber] - only when `last_wave` was resolved to a
 *        positive number before the refusal (currently only `already-completed`).
 * @returns {Promise<void>}
 */
async function emitFinalRefused({ sessionId, semanticSessionId }, reason, waveNumber) {
  try {
    await emitEvent('orchestrator.wave.final_refused', {
      ...(sessionId !== null ? { session_id: sessionId } : {}),
      ...(semanticSessionId !== null ? { semantic_session_id: semanticSessionId } : {}),
      reason,
      ...(typeof waveNumber === 'number' ? { wave_number: waveNumber } : {}),
      emitted_by: 'on-session-end',
    });
  } catch { /* best-effort — a refusal record must never itself block teardown */ }
}

/**
 * Emit the FINAL `orchestrator.wave.completed` of the session (#1193).
 *
 * `hooks/post-tool-batch-wave-signal.mjs` closes wave N-1 only at an N-1→N
 * transition, so the LAST wave of every session never received a completion —
 * measured fleet-wide 2026-09-02 as 296 gaps over 296 wave runs (1018 started
 * vs 722 completed), i.e. EXACTLY one missing final completion per run. The
 * comment that claimed the coordinator emitted it at session close described a
 * step that never existed. SessionEnd is that emitter.
 *
 * Deliberately SessionEnd-only: `on-stop.mjs` is not mirrored, so the ledger
 * keeps the closed-vs-abandoned split measurable.
 *
 * Idempotent via the `last_wave_completed` high-water mark, written by both
 * emitters and preserved across clear/compact by `on-session-start.mjs`.
 * Emits nothing when `last_wave` is absent or 0 — an Express-Path or
 * coordinator-direct session never batched, and zero waves is the correct
 * reading there, not a gap.
 *
 * OWNERSHIP-GATED (#1193 review F1). `.orchestrator/current-session.json` is a
 * single repo-global file describing whichever session most recently ran
 * SessionStart — routinely a DIFFERENT, still-live session when two windows
 * share this working copy. Emitting unguarded would (a) close a PEER's live
 * wave with a completion the peer never reached, and (b) write
 * `last_wave_completed` into the peer's file, so the peer's own SessionEnd then
 * stays silent — preserving the very #1193 gap this closes, on the wrong
 * session. So this reuses the SAME `isRecordedSession` predicate
 * `resolveSession()` applies to `durationMs` and `semanticSessionId` (#863
 * defect (c)); when it is false, nothing is emitted and nothing is written.
 *
 * REASON-GATED for `/clear` AND `resume` (#1193 review F2 + W4c Q3-MED-2). The
 * SessionEnd matcher is empty, so `/clear` fires this hook mid-wave while the
 * LOGICAL session continues (`hooks/on-session-start.mjs:383` preserves
 * `last_wave` / `last_wave_completed` across exactly that). A `resume` is the
 * SAME class — start preserves the marker across a resume of the same logical
 * session just as it does across a clear — and resume is the MORE common of the
 * two (fleet n = 1498 `session.ended`, 2026-09-02: 12 resume vs 9 clear).
 * Closing the live wave on either is premature, and the preserved marker would
 * then suppress the real completion later. Fleet `session.ended` reasons, re-measured
 * 2026-09-02 over every repo's `.orchestrator/metrics/events.jsonl` under
 * `~/Projects` (glob written as a path segment on purpose — a literal star
 * followed by a slash would close this comment), except
 * A consumer repo, 2026-09 — n = 1335: 1286 other, 27 completed, 12 resume,
 * 8 clear, 1 error, 1 close. (Same denominator and date as the
 * `session.ended` row in `docs/audits/2026-09-02-fleet-instruments.md`; the two
 * disagreed by ~150 before W4a F-F because each counted a different repo set.)
 *
 * Strictly best-effort: never throws, never blocks teardown.
 *
 * SIX silent refusal paths (#1201 Part B / Discovery D8 — one more than the
 * issue's original five) previously returned with no trace anywhere: per
 * `.claude/rules/host-resources.md` § HR-105, a refusal that writes nothing
 * is unfalsifiable. Every refusal now emits a SIBLING event,
 * `orchestrator.wave.final_refused`, via {@link emitFinalRefused} — never
 * `orchestrator.wave.completed` itself with an `emitted:false` flag, because
 * that event's consumers treat every row as a finished wave (D8's explicit
 * recommendation). Each emit is wrapped in its OWN try/catch inside
 * `emitFinalRefused` so telemetry can never block teardown, on top of this
 * function's own outer catch (which now also emits `reason: 'exception'`,
 * best-effort).
 *
 * @param {string} projectRoot
 * @param {{sessionId: string|null, semanticSessionId: string|null,
 *          isRecordedSession: boolean, reason: string,
 *          rawStdinId: string|null}} ctx
 * @returns {Promise<{emitted: true, wave_number: number}|{emitted: false, reason: string}>}
 *          The return value is informational only — every branch has already
 *          persisted its own outcome via `orchestrator.wave.completed` or
 *          `orchestrator.wave.final_refused` by the time this resolves.
 */
async function emitFinalWaveCompleted(
  projectRoot,
  { sessionId, semanticSessionId, isRecordedSession, reason, rawStdinId },
) {
  const ids = { sessionId, semanticSessionId };
  try {
    // F1 — never speak for a session current-session.json does not describe.
    if (!isRecordedSession) {
      await emitFinalRefused(ids, 'not-recorded');
      return { emitted: false, reason: 'not-recorded' };
    }
    // F2 — `/clear` ends the HARNESS session, not the logical one. `resume` is
    // the SAME class (W4c Q3-MED-2): `on-session-start.mjs` preserves
    // `last_wave` / `last_wave_completed` across a resume of the same logical
    // session exactly as it does across a clear, and resume is the MORE common
    // of the two (fleet n=1498, 2026-09-02: 12 resume vs 9 clear).
    if (reason === 'clear' || reason === 'resume') {
      await emitFinalRefused(ids, reason);
      return { emitted: false, reason };
    }
    const sessionFile = path.join(projectRoot, '.orchestrator', 'current-session.json');
    let parsed = null;
    try {
      parsed = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
    } catch {
      // absent or malformed → nothing attestable to close
      await emitFinalRefused(ids, 'unreadable');
      return { emitted: false, reason: 'unreadable' };
    }

    // W4c Q1-LOW-TOCTOU — `isRecordedSession` was attested against the FIRST
    // read of this file (in `resolveSession()`); the values acted on below come
    // from this SECOND read. Re-verify ownership here rather than inheriting a
    // stale attestation. A genuine swap BETWEEN the two reads is not testable
    // without a seam, and none is added for it — the peer-id case pins the
    // re-check, and this predicate is what makes the window harmless.
    if (rawStdinId === null || parsed?.session_id !== rawStdinId) {
      await emitFinalRefused(ids, 'session-id-mismatch');
      return { emitted: false, reason: 'session-id-mismatch' };
    }

    const lastWave = parsed?.last_wave;
    if (typeof lastWave !== 'number' || !(lastWave > 0)) {
      await emitFinalRefused(ids, 'no-wave');
      return { emitted: false, reason: 'no-wave' };
    }
    // W4c Q3-MED-3(iii) / Q3-LOW-4 — strictly ABOVE the high-water mark, not
    // merely different from it: a marker AHEAD of `last_wave` (written by the
    // batch hook's explicit `wave-complete{N}` branch) means this wave is
    // already closed, and a non-integer marker (`'3'`, `null`) counts as
    // ABSENT rather than as "different".
    const marker = Number.isInteger(parsed?.last_wave_completed) ? parsed.last_wave_completed : 0;
    if (!(lastWave > marker)) {
      await emitFinalRefused(ids, 'already-completed', lastWave);
      return { emitted: false, reason: 'already-completed' };
    }

    await emitEvent('orchestrator.wave.completed', {
      ...(sessionId !== null ? { session_id: sessionId } : {}),
      ...(semanticSessionId !== null ? { semantic_session_id: semanticSessionId } : {}),
      wave_number: lastWave,
      reason: 'session-end',
      emitted_by: 'on-session-end',
    });

    // Monotone, exactly as the batch hook's `maxWave()` — the mark may only
    // ever rise, whichever of the three writers gets here last (W4c Q3-MED-3).
    const markResult = await atomicMutateJson(sessionFile, {}, (current) => ({
      ...current,
      last_wave_completed: Number.isInteger(current?.last_wave_completed)
        && current.last_wave_completed > lastWave
        ? current.last_wave_completed
        : lastWave,
    }), 'ose');
    // The wave.completed EVENT above already fired regardless — this only
    // withholds the shared-file high-water mark on a non-ENOENT failure.
    if (!markResult.ok) {
      console.error(`on-session-end: last_wave_completed mark skipped (${markResult.reason})`);
    }
    return { emitted: true, wave_number: lastWave };
  } catch {
    // best-effort — a SessionEnd hook must never block teardown
    await emitFinalRefused(ids, 'exception');
    return { emitted: false, reason: 'exception' };
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const input = await readStdinJson();
  const projectRoot = getProjectDir();
  // #1605 — this session's own `session.lock` and `current-session.json` sit
  // where on-session-start.mjs wrote them: the launch dir, or the entered
  // worktree after a /clear, compact or resume there — found by the lock that
  // carries this session's raw id, never re-derived. Identity, the final wave,
  // the abandoned-backfill and the lock release read there; the STATE.md
  // self-heal (a2) and the telemetry flush keep the launch dir.
  const lockRoot = resolveOwnLockRoot(input, projectRoot);

  const reason =
    typeof input?.reason === 'string' && input.reason.length > 0 ? input.reason : 'other';
  const { sessionId, semanticSessionId, durationMs, isRecordedSession, rawStdinId } =
    await resolveSession(input, lockRoot);

  // Single emission path: emitEvent writes the canonical {timestamp, event, ...payload}
  // JSONL record AND fires the optional Clank webhook with the SAME event name.
  //
  // #1068 AC1 — the terminal event carries the raw UUID *and* the semantic id
  // whenever the latter is ATTESTED, so a lifecycle outcome is joinable by
  // identity from events.jsonl alone (previously only `session.lock.acquired`
  // carried both, and only ~1/3 of sessions emit one). The key is OMITTED, never
  // written as `""` or `null`, when `resolveSession()` could not attest it —
  // "identity unresolved" must stay visibly unresolved rather than become a
  // guessed id (#1068 AC1's explicit "niemals eine geratene ID"). Note the
  // attestation bar is the #863 defect (c) guard inside `resolveSession()`: an
  // ending session that is NOT the one current-session.json describes resolves
  // `semanticSessionId: null` and therefore emits no key here.
  // #1193 — close the last wave BEFORE the terminal session event, so the
  // ledger's wave lifecycle is balanced within the session's own window. Gated
  // on the SAME `isRecordedSession` attestation as the identity keys above, and
  // skipped for `reason === 'clear'` and `reason === 'resume'` alike — both end
  // the HARNESS session while the LOGICAL one continues; see the emitter's docblock.
  //
  // #1201 Part B — the return is `{emitted:true, wave_number}` or
  // `{emitted:false, reason}`, but it is intentionally NOT branched on here:
  // both outcomes already persisted themselves (`orchestrator.wave.completed`
  // or the sibling `orchestrator.wave.final_refused`) before this call
  // resolves, so nothing downstream in this hook needs to react to it.
  await emitFinalWaveCompleted(lockRoot, {
    sessionId,
    semanticSessionId,
    isRecordedSession,
    reason,
    rawStdinId,
  });

  // #1183 — a malformed record throws EventValidationError BEFORE any side
  // effect (scripts/lib/events.mjs); this hook must never abort on that, so
  // the emit is wrapped rather than left to propagate.
  try {
    await emitEvent('orchestrator.session.ended', {
      ...(sessionId !== null ? { session_id: sessionId } : {}),
      ...(semanticSessionId !== null ? { semantic_session_id: semanticSessionId } : {}),
      reason,
      // Omit-never-fabricate: only a MEASURED span is written. `null` here means
      // the ending session is not the recorded one (or no start time parsed) —
      // absence must stay absence, not become a zero-length session.
      ...(Number.isFinite(durationMs) && durationMs >= 0 ? { duration_ms: durationMs } : {}),
    });
  } catch { /* telemetry never blocks the hook (#1183) */ }

  // -------------------------------------------------------------------------
  // C1 (#724) — Close-through backfill + deterministic lock release.
  // Both are STRICTLY best-effort: a SessionEnd hook must never block teardown
  // nor exceed its timeout. All work is local fs (no network); backfill itself
  // never throws (returns a structured result). We still wrap in try/catch as a
  // belt-and-suspenders guard against an unexpected import-time failure.
  // -------------------------------------------------------------------------

  // (a) Backfill a status:'abandoned' stub when this session never reached /close.
  //     Dedupe + foreign-live-lock + TOCTOU-marker guards live in the lib.
  //     Dead-by-age relaxation (relaxDeadByAge/assumeDeadBeforeMs, #731 — used by the
  //     historical migration CLI) is NEVER passed here: a foreign lock that is live
  //     at hook-time is, by definition, a real active session, not stale history.
  //     `ownSessionIsEnding` (#1376) rides the SAME `isRecordedSession`
  //     attestation as `duration_ms` / `semantic_session_id` above, for the
  //     same reason: it is a claim made ON BEHALF of the recorded session, and
  //     a foreign terminating window that inherited this repo's
  //     `current-session.json` identity (#863 defect (b)) must never make it.
  //     With the attestation false the core keeps its blanket own-live-lock
  //     skip, so the #863 behaviour is preserved exactly where #863 applied.
  //
  //     SKIPPED for `reason` `clear` / `resume` (E3, audit 2026-10-12): both end the
  //     HARNESS session while the logical one continues (`/clear`, interactive
  //     `/resume`) — it is not abandoned. Measured basis: this call ran on EVERY
  //     SessionEnd and produced 2493 synthetic 'abandoned' records, 59.1 % of all
  //     session records fleet-wide (D1, 2026-10-12). Both strings are documented
  //     SessionEnd reasons (code.claude.com/docs/en/hooks, retrieved 2026-10-12).
  //     One guard at the call site (BV-003); every other reason still backfills.
  //     Revisit-Trigger: a later measurement shows clear/resume sessions that
  //     never got a /close record -> drop or narrow this skip.
  try {
    const piOpenOnly = rawStdinId !== null && input?.pi_event_name === 'session_shutdown'
      && input.pi_open_only === true && detectPlatform() === 'pi';
    // Even an unused tab switched via /resume needs a durable no-run verdict
    // for the next startup scan. Never write an abandoned row for a resume.
    const skip = ABANDON_BACKFILL_SKIP_REASONS.has(reason);
    if (!skip || piOpenOnly) {
      const res = await backfillAbandonedSession({
        piOpenOnly,
        dryRun: skip,
        repoRoot: lockRoot,
        sessionId,
        semanticSessionId,
        ownSessionIsEnding: isRecordedSession,
      });
      if (!skip || res.action === NO_RUN_ACTION) {
        await emitBackfillOutcome('abandoned', res, { sessionId, semanticSessionId });
      }
    }
  } catch { /* best-effort — never block teardown */ }

  // (a2) #429 — STATE.md `status: completed` self-heal. Orthogonal to (a)
  //      above and to THIS session's own id: it reads STATE.md directly and
  //      repairs a PAST session whose `status: completed` was set (by hand or
  //      otherwise) without session-end's Phase 3.7 ever writing the matching
  //      sessions.jsonl record — the exact state `skills/close/SKILL.md`'s
  //      Pre-Check then reads as "already finalized" forever after. Cheap
  //      no-op on the overwhelmingly common path (STATE.md status is
  //      'active'/'paused'/'idle', or the record already exists).
  try {
    const res = await backfillCompletedFromStateMd({ repoRoot: projectRoot });
    await emitBackfillOutcome('state-md-completed', res, { sessionId, semanticSessionId });
  } catch { /* best-effort — never block teardown */ }

  // (b) Deterministic lock release — ONLY a lock whose raw/native session_id
  //     exactly matches this ending session's raw/native sessionId. Semantic
  //     IDs remain lifecycle/backfill metadata and persisted proofs remain an
  //     additional delete defense, but neither can heal a raw-ID mismatch.
  //
  //     A mismatch routes only through reconciliation. The reaper independently
  //     never touches a live lease, a cross-host lease, or a lease whose
  //     recorded PID is still alive on this host; this retains dead/stale-lock
  //     recovery without granting a SessionEnd hook foreign-lock ownership.
  try {
    // readLockDetailed (additive, see its JSDoc in session-lock.mjs) replaces
    // readLock() here so an unreadable/corrupt lock file is DISTINGUISHABLE
    // from a genuinely absent one, instead of both collapsing to the same
    // `null`. Only 'absent' is treated as "nothing to release/reconcile" —
    // 'unreadable'/'corrupt' is an anomaly worth a breadcrumb, since a lock we
    // cannot even parse is neither released nor reconciled below, and used to
    // silently look identical to "no lock, all clear".
    const lockDetail = readLockDetailed({ repoRoot: lockRoot });

    if (lockDetail.status === 'unreadable' || lockDetail.status === 'corrupt') {
      try {
        await emitEvent('orchestrator.session.lock.read_anomaly', {
          session_id: sessionId,
          status: lockDetail.status,
          ...(lockDetail.status === 'unreadable' ? { error: lockDetail.error } : {}),
        });
      } catch { /* observability is best-effort */ }
    } else if (lockDetail.status === 'ok') {
      const lock = lockDetail.lock;
      const ownByRawId = sessionId !== null && lock.session_id === sessionId;

      if (ownByRawId) {
        // The proof is deliberately passed to release() only after this raw-ID
        // check. release() validates a supplied proof against its fresh on-disk
        // read, preserving it as a second defense for the raw-owned path without
        // allowing proof equality to establish ownership by itself.
        const proof = loadOwnerProof({ repoRoot: lockRoot });

        // Defense-in-depth (#987): when a persisted proof exists, hand it to
        // release() so the delete is double-gated (session_id match AND
        // proof match) at the fs layer too. `proof` is `null` whenever
        // loadOwnerProof() could not prove ownership (pre-#987 sessions,
        // failed proof write) — release() gates on `proof != null` (#989) and
        // degrades to the session_id-only path for that case, so passing it
        // through unguarded is correct.
        // A 'proof-mismatch' result flows into the existing release_failed
        // breadcrumb below (releaseResult.reason surfaces verbatim).
        const releaseResult = release({
          sessionId,
          repoRoot: lockRoot,
          proof,
        });
        // release() has a no-throw contract (always returns a structured
        // result). A matched ownership that still fails to delete — an
        // fs-error, or an unexpected non-delete outcome other than the benign
        // "already gone" race (reason: 'no-lock') — must surface as a
        // breadcrumb instead of vanishing into the catch below.
        const benignAlreadyGone = releaseResult.ok === true && releaseResult.reason === 'no-lock';
        if (!benignAlreadyGone && (!releaseResult.ok || releaseResult.deleted !== true)) {
          try {
            await emitEvent('orchestrator.session.lock.release_failed', {
              session_id: sessionId,
              reason: releaseResult.ok
                ? (releaseResult.reason ?? 'not-deleted')
                : (releaseResult.reason ?? 'fs-error'),
              caller: 'on-session-end',
            });
          } catch { /* observability is best-effort */ }
        } else {
          // #952 (A) — SUCCESS breadcrumb. Until now ONLY the failure path
          // emitted: a release that actually worked left zero trace, so
          // "the hook-lock vanished somewhere in the start chain" (#914
          // residual 3) was forensically undecidable — an absent lock could
          // equally mean "we released it cleanly at SessionEnd" or "something
          // else deleted it". Both REACHED outcomes now emit, distinguished by
          // `outcome`:
          //   'deleted'      — we unlinked it ourselves (the normal close).
          //   'already-gone' — ownership matched, but the lock had ALREADY
          //                    vanished between readLock() and release()
          //                    (release() reason 'no-lock'). This is the
          //                    forensically INTERESTING one: a third party
          //                    removed our lock while we still held it, which
          //                    IS the #914 disappearance class. Staying silent
          //                    on it would leave exactly that signal unobservable.
          //
          // `end_reason` (not `reason`) deliberately: the sibling
          // `…lock.release_failed` event above uses `reason` for the FAILURE
          // reason, so reusing the key for the SessionEnd reason
          // (clear|logout|prompt_input_exit|other) inside the same
          // `orchestrator.session.lock.*` namespace would make any consumer
          // roll-up over `.reason` mix "clear" with "fs-error".
          //
          // Emitted at the CALL-SITE, never inside release(): session-lock.mjs
          // deliberately carries no dependency on events.mjs, and release() is
          // synchronous while emitEvent() is async. `caller` keeps the two
          // release call-sites (this hook and the autopilot worktree pipeline)
          // distinguishable in the single stream.
          try {
            await emitEvent('orchestrator.session.lock.released', {
              session_id: sessionId,
              lock_session_id: lock.session_id,
              ...(semanticSessionId !== null ? { semantic_session_id: semanticSessionId } : {}),
              end_reason: reason,
              caller: 'on-session-end',
              outcome: benignAlreadyGone ? 'already-gone' : 'deleted',
              verified: releaseResult.verified === true,
            });
          } catch { /* observability is best-effort */ }

          // #987 hygiene — the successful own release consumed the genesis
          // proof; remove it best-effort. A leftover would be harmless (its
          // millisecond started_at cannot match any FUTURE lock, so it
          // self-invalidates), this just avoids the stale artifact. ENOENT
          // (no proof was ever written) lands in the same swallow.
          // Only when the proof still describes the lock we released: since
          // #1541 every acquire() rewrites it, so a successor that acquired
          // during the awaited emit above owns a fresh proof we must not
          // remove. A narrow window between this read and the unlink remains.
          try {
            if (isLockOwnedByProof(lock, loadOwnerProof({ repoRoot: lockRoot }))) {
              await fs.unlink(path.join(lockRoot, OWNER_PROOF_RELPATH));
            }
          } catch { /* best-effort — a leftover proof is self-invalidating */ }
        }
      } else {
        // A raw-ID mismatch never grants release ownership. Reconciliation is
        // the only remaining cleanup path; it no-ops for a live lock and safely
        // reaps only eligible dead/stale locks.
        await attemptLockReconciliation({ repoRoot: lockRoot, sessionId, lock });
      }
    }
    // 'absent' — no lock file at all; nothing to release or reconcile
    // (mirrors the pre-existing `if (lock)` guard's false branch).
  } catch { /* best-effort — never block teardown */ }

  // (c) #1047 — host-registry deregistration, the symmetric partner of
  //     on-session-start.mjs's registerSelf(). This used to live in
  //     hooks/on-stop.mjs, which fires at TURN end, so every assistant turn
  //     deleted the entry of a still-live session; on-stop.mjs now refreshes
  //     the entry (heartbeat) and teardown happens here, at the real end.
  //
  //     Keyed by `sessionId` ONLY, never by `semanticSessionId`: the registry
  //     file is named after the id registerSelf() was called with, and in the
  //     `generated-uuid-fallback-collision` path (on-session-start.mjs) the
  //     semantic candidate names ANOTHER session's entry — deregistering by it
  //     would delete a foreign live session. Ownership is therefore structural
  //     here, not a check.
  //
  //     Bridge coverage, measured 2026-08-17 and updated for #1919 (2026-11-02):
  //       hooks.json         SessionStart + SessionEnd        -> registers, deregisters
  //       hooks-pi.json      session_start + session_shutdown -> registers, deregisters
  //                          (session_shutdown maps to THIS file)
  //       hooks-codex.json   SessionStart + SessionEnd        -> registers, deregisters
  //                          (SessionEnd wired since codex-cli 0.160, #1919;
  //                          before that an entry persisted until sweepZombies())
  //       hooks-cursor.json  afterFileEdit + beforeShellExecution only
  //                          -> never registers, so nothing to leak
  //     A crash or Ctrl-C still leaves the entry to sweepZombies() at the next
  //     SessionStart, up to the sweep threshold (`thresholdMin`, default 60 min;
  //     longer while its `claude_pid` runs, at most the lock TTL), on every
  //     platform; no platform-detecting second teardown branch exists by design.
  //
  //     The `sessionId` guard is not decoration: deregisterSelf() throws
  //     TypeError on a null/empty id, and "no id resolvable" is a normal
  //     degraded state (no stdin id, no current-session.json), not a failure
  //     worth a sweep.log breadcrumb.
  if (sessionId) {
    try {
      await deregisterSelf(sessionId);
    } catch (err) {
      // Deregistration failed — observability breadcrumb to sweep.log, never a
      // throw and never stderr: the hook must not block teardown.
      logSweepEvent({ event: 'deregister-failed', session_id: sessionId, error: err?.message ?? String(err) });
    }
  }

  // (c2) #2020 — the dispatch-scope ledgers of pre-task-scope-disjoint.mjs.
  //      AFTER (b): the sweep spares the token of whatever lock still stands.
  //      AFTER (c): its git call may take up to LEDGER_ROOT_GIT_TIMEOUT_MS, and
  //      Codex caps SessionEnd at 3 s (hooks-codex.json), so it must not stand
  //      between the lock release and the deregistration. Before (d), which
  //      may touch the network.
  cleanupDispatchLedgers(input, lockRoot, projectRoot);

  // (c3) #2442 — the learning-loop report of a deep session. Local file work
  //      in a child killed after resolveLearningLoopTimeouts().killMs, so it sits before (d)
  //      like every other local step. Reads the lock root: that is where this
  //      session's own STATE.md and ledgers are.
  await reportLearningLoop({ root: lockRoot, reason, rawSessionId: rawStdinId, semanticSessionId });

  // (d) #1138 — mechanical telemetry flush. Deliberately LAST: it is the only
  //     step here that may touch the network, so every local-fs guarantee above
  //     (backfill, lock release, deregistration) is already durable before the
  //     hook spends any of its remaining budget on a POST.
  await flushTelemetry(projectRoot, rawStdinId);
}

// Exit 0 always — informational hook must never block session teardown.
// Entry guard (#1298 P7): run only as the node script every harness execs
// (`sh run-node.sh <this file>`); a bare `import()` must not tear down the
// live repo's session state.
if (isMainModule(import.meta.url)) {
  // #1393: the profile gate sits INSIDE the entry guard — at module top level
  // its `process.exit(0)` exited every process that merely imported this hook.
  if (!shouldRunHook('on-session-end')) process.exit(0);
  main()
    .catch(() => {})
    .finally(() => process.exit(0));
}
