#!/usr/bin/env node
/**
 * on-stop.mjs — consolidated Stop + SubagentStop hook.
 *
 * Replaces hooks/on-stop.sh and hooks/on-subagent-stop.sh. Handles both Claude Code
 * hook events in a single file, discriminating by the `hook_event_name` field first,
 * then falling back to presence of `agent_type` (SubagentStop) vs absence (Stop).
 *
 * Part of v3.0.0 Windows-native migration. Issue #141.
 *
 * Exit codes: 0 always (informational hooks must never block) — including when
 * node_modules is absent: zx is imported lazily and a missing package degrades
 * to one rate-limited stderr line instead of an ERR_MODULE_NOT_FOUND stack on
 * every turn end (GH Kanevry/session-orchestrator#63).
 *
 * JSONL format (`.orchestrator/metrics/events.jsonl`) — emitted via the canonical
 * `emitEvent()` so the JSONL record and the optional Clank webhook always carry the
 * SAME dotted event name (was: bare `stop`/`subagent_stop` in JSONL vs dotted in webhook):
 *   Stop:        {"timestamp":<ISO>,"event":"orchestrator.turn.stopped","session_id":"...","semantic_session_id":"...","wave":<int|null>,"branch":"...","commit":"...","duration_ms":<int>,"duration_source":"session-lock"}
 *                + the SAME payload under the DEPRECATED legacy name (one generation, removal 2027-03-06):
 *                {"timestamp":<ISO>,"event":"orchestrator.session.stopped",…same fields…,"deprecated":true}
 *                (`session_id` / `semantic_session_id` are omitted when unresolvable — #1068 AC1.
 *                 `duration_ms` + `duration_source` are omitted TOGETHER when no OWNED
 *                 session.lock is readable — never a fabricated 0, see K5 below.)
 *   SubagentStop: {"timestamp":<ISO>,"event":"orchestrator.agent.stopped","agent":"<name>","agent_id":"...",
 *                  "agent_type_meta":"...","tool_use_id":"...","transcript_found":true,
 *                  "duration_ms":<int>,"duration_source":"meta-birthtime","status":"done"}
 *                (#1190 — every key after `event` is OPTIONAL and OMITTED when the
 *                 measurement could not be made; `agent` too. See docs/events-schema.md.)
 *   Both records also carry `"reaper_trigger":"<reason>"` whenever `reaper.enabled`
 *   is true — the orphan-reaper trigger outcome of this fire (#1489, see
 *   `reaperTriggerField`); omitted when the reaper is disabled.
 */

import path from 'node:path';
import {
  promises as fs,
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';

import { promisify } from 'node:util';
import { execFile } from '../scripts/lib/native-command.mjs';
import { hookProgram } from '../scripts/lib/program-lookup.mjs';
import { shouldRunHook } from './_lib/profile-gate.mjs';
import { readTailWindow } from '../scripts/lib/tail-window.mjs';
import { AGENT_ID_RE, resolveSubagentSidecar } from './_lib/subagent-paths.mjs';

import { attributionForRecord, emitEvent } from '../scripts/lib/events.mjs';
import { detectPlatform, getProjectDir, resolveSessionRoot } from '../scripts/lib/platform.mjs';
import { rawPayloadSessionId, resolveOwnLockRoot } from './_lib/hook-root.mjs';
import { findOwnScopeFile } from '../scripts/lib/scope-gate.mjs';
import { ownWaveFields } from './_lib/own-wave.mjs';
import {
  classifyManifestSession,
  readProcessLocalSessionIds,
} from '../scripts/lib/session-identity/own-session.mjs';
import { parseSessionId } from '../scripts/lib/session-id.mjs';
import { isMainModule } from '../scripts/lib/is-main-module.mjs';
import { heartbeat, logSweepEvent } from '../scripts/lib/session-registry.mjs';
import {
  loadOwnerProof,
  readLock,
  release,
  updateHeartbeat,
} from '../scripts/lib/session-lock.mjs';
import { readCodexExecMarker } from '../scripts/lib/codex/rollout-meta.mjs';
import { maybeTriggerOrphanScan } from '../scripts/lib/orphan-reaper/trigger.mjs';

// ---------------------------------------------------------------------------
// stdin reading (inline — no io.mjs because Stop hooks exit 0 always, never deny)
// ---------------------------------------------------------------------------

/**
 * Read stdin to EOF and parse as JSON. Returns null on empty or parse failure.
 * @returns {Promise<object|null>}
 */
async function readStdinJson() {
  return new Promise((resolve) => {
    const chunks = [];
    const timer = setTimeout(() => {
      process.stdin.destroy();
      resolve(null);
    }, 8000); // generous guard; contract says 5s (Stop) / 3s (SubagentStop)

    if (process.stdin.readableEnded) {
      clearTimeout(timer);
      resolve(null);
      return;
    }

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

// ---------------------------------------------------------------------------
// discriminate hook event type
// ---------------------------------------------------------------------------

/**
 * Determine whether the parsed stdin represents a Stop or SubagentStop event.
 * Precedence: hook_event_name field → presence of agent_type field → default Stop.
 * @param {object|null} input
 * @returns {"stop"|"subagent_stop"}
 */
function discriminate(input) {
  if (!input) return 'stop';
  const name = input.hook_event_name;
  if (typeof name === 'string') {
    if (name === 'SubagentStop') return 'subagent_stop';
    return 'stop';
  }
  // Fallback: SubagentStop always provides agent_type; Stop does not.
  if (typeof input.agent_type === 'string') return 'subagent_stop';
  return 'stop';
}

// ---------------------------------------------------------------------------
// dependency degradation (GH Kanevry/session-orchestrator#63)
// ---------------------------------------------------------------------------
//
// zx is loaded LAZILY. A static `import { $ } from '../scripts/lib/zx.mjs'` fails at MODULE LOAD
// time when node_modules is absent (interrupted install, EPERM sandbox, half-
// synced plugin cache), so the harness prints a 10-frame ERR_MODULE_NOT_FOUND
// stack on EVERY turn end with no hint that `npm install` is the fix. This
// mirrors the missing-`node` degradation in hooks/run-node.sh (§5): one
// actionable stderr line per 6h window, then carry on with reduced features.

/** Rate-limit window for the dependencies-missing warning — mirrors run-node.sh's 6h TTL. */
const DEP_WARN_TTL_MS = 6 * 60 * 60 * 1000;

/** Plugin root (the directory that owns package.json / node_modules). */
const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');

/**
 * Marker path for the dependencies-missing warning. Deliberately a DIFFERENT
 * name from run-node.sh's `session-orchestrator-node-missing-*`: sharing one
 * marker would let a missing-node warning mask a missing-deps warning (and
 * vice versa), leaving the operator with half a diagnostic.
 * @returns {string}
 */
function depWarnMarkerPath() {
  // `||` alone falls back only on falsy values — a whitespace-only TMPDIR is
  // truthy and would yield a garbage path (see .claude/rules/development.md).
  const tmpDir = (process.env.TMPDIR || '').trim() || '/tmp';
  const user = (process.env.USER || '').trim() || 'uid';
  return path.join(tmpDir, `session-orchestrator-deps-missing-${user}`);
}

/**
 * Print ONE actionable stderr line telling the operator to run `npm install`,
 * at most once per DEP_WARN_TTL_MS. Marker mtime is the clock, exactly like
 * run-node.sh's `find -mmin +360` check. Best-effort throughout: a marker we
 * cannot stat is treated as expired (warn), a marker we cannot write means the
 * next invocation warns again — noisier, never silent-broken.
 */
function warnDependenciesMissingOnce() {
  const marker = depWarnMarkerPath();
  try {
    if (Date.now() - statSync(marker).mtimeMs < DEP_WARN_TTL_MS) return;
  } catch { /* missing / unreadable marker → treat as expired */ }
  try { writeFileSync(marker, ''); } catch { /* best-effort */ }
  process.stderr.write(
    `session-orchestrator: dependencies missing — run 'npm install' in ${PLUGIN_ROOT}. `
    + 'Hook features degraded (this warning is rate-limited to once per 6h).\n',
  );
}

/**
 * Check the plugin dependency lazily. Returns false when the package is not installed (after
 * emitting the rate-limited advisory). Any OTHER import failure is re-thrown —
 * a corrupt zx install is not a missing-dependency problem and must not be
 * mislabelled as one.
 * @returns {Promise<boolean>}
 */
async function dependenciesAvailable() {
  try {
    await import('../scripts/lib/zx.mjs');
    return true;
  } catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    warnDependenciesMissingOnce();
    return false;
  }
}

// ---------------------------------------------------------------------------
// git helpers
// ---------------------------------------------------------------------------

/**
 * Returns { commit, branch } from the git repo at projectRoot, or null values
 * if git is unavailable, zx is not installed, or the directory is not a git repo.
 * @param {string} projectRoot — working directory for git commands
 * @returns {Promise<{commit:string|null, branch:string|null}>}
 */
async function gitInfo(projectRoot) {
  if (!await dependenciesAvailable()) return { commit: null, branch: null };
  const opts = projectRoot ? { cwd: projectRoot } : {};
  try {
    const git = hookProgram('git', projectRoot);
    const run = promisify(execFile);
    const commitResult = await run(git, ['rev-parse', 'HEAD'], opts);
    const branchResult = await run(git, ['rev-parse', '--abbrev-ref', 'HEAD'], opts);
    return {
      commit: commitResult.stdout.trim() || null,
      branch: branchResult.stdout.trim() || null,
    };
  } catch {
    return { commit: null, branch: null };
  }
}

// ---------------------------------------------------------------------------
// wave-scope.json helpers
// ---------------------------------------------------------------------------

/**
 * Read the wave number from THIS session's wave-scope manifest at the session
 * root — the same root and the same `.pi` > `.cursor` > `.codex` > `.claude`
 * precedence the scope guards use (#1504 point 4). A peer's manifest in the
 * same working copy is skipped; a peer-only result is "no own wave" → `null`.
 * Returns `null` too when the manifest is absent, holds no positive safe
 * integer (waves are 1-indexed, same guard as `hooks/_lib/own-wave.mjs`), or
 * cannot be parsed: an unknown wave is null, never 0 (HR-105, #2493). `emitEvent`'s
 * envelope fill may still replace that `null` with a wave it proves as own.
 *
 * @param {string} sessionRoot  `resolveSessionRoot(input.cwd)`
 * @param {object|null} input   the hook payload (its `session_id` is ours)
 * @returns {Promise<number|null>}
 */
async function readWaveNumber(sessionRoot, input) {
  const ownIds = new Set(readProcessLocalSessionIds({ hookInput: input }));
  const { path: scopePath } = findOwnScopeFile(sessionRoot, ownIds, classifyManifestSession);
  if (scopePath === null) return null;
  try {
    const obj = JSON.parse(await fs.readFile(scopePath, 'utf8'));
    return Number.isSafeInteger(obj?.wave) && obj.wave > 0 ? obj.wave : null;
  } catch {
    return null; // unreadable or unparseable — no wave known
  }
}

// ---------------------------------------------------------------------------
// event handlers
// ---------------------------------------------------------------------------

/**
 * Resolve this session's id + its attested semantic id. A stdin payload id wins
 * ONLY when it parses as a UUID. If Claude Code did not pass one (Codex /
 * Cursor paths, or older harnesses) — or passed something that is not a UUID —
 * fall back to `.orchestrator/current-session.json` which on-session-start.mjs
 * writes.
 *
 * #1091 / Kanevry#66 — WRITER/READER SYMMETRY, same defect class as
 * `hooks/on-session-end.mjs`: `on-session-start.mjs` accepts a stdin raw id
 * only when `parseSessionId(fromStdin)?.format === 'uuid'` and otherwise mints
 * a `randomUUID()`, so every artifact this hook then addresses by id (the host
 * registry entry, `session.lock`) is keyed by a UUID. Passing a non-UUID stdin
 * string through meant `heartbeat()` and `updateHeartbeat()` addressed a key
 * that was never written: the registry entry silently went un-refreshed (and
 * aged into the zombie sweep) while the lock heartbeat no-oped on an ownership
 * mismatch.
 *
 * `semanticSessionId` (#1068 AC1) is read from the SAME file and is deliberately
 * gated on the resolved id BEING the recorded one — `current-session.json` is a
 * single repo-global file describing whichever session most recently ran
 * SessionStart, so an unrelated window's turn-end must not inherit a live
 * peer's semantic identity (the #863 defect (c) contamination shape, mirrored
 * here from `hooks/on-session-end.mjs`).
 *
 * @param {object|null} input
 * @param {string} projectRoot
 * @returns {Promise<{sessionId: string|null, semanticSessionId: string|null}>}
 */
async function resolveSessionId(input, projectRoot) {
  const fromStdin = input?.session_id ?? input?.sessionId ?? null;
  const rawStdinId = parseSessionId(fromStdin)?.format === 'uuid' ? fromStdin : null;
  let sessionId = rawStdinId;

  let recordedId = null;
  let semanticSessionId = null;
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
  } catch { /* missing or unparseable is fine */ }

  // Actor-identity fallback ONLY — `sessionId` drives the registry heartbeat and
  // the lock heartbeat, both of which need an id even when stdin carried none.
  if (sessionId === null) sessionId = recordedId;

  // W4a review F-A, second site of the same defect (census: exactly 2, both in
  // hooks/, `grep -rn "= recordedId;" hooks/ scripts/` 2026-09-02). Comparing
  // the RESOLVED id against `recordedId` is self-fulfilling: the line above may
  // have just copied one into the other, so an id-less or non-UUID turn-end
  // always read as "I am the recorded session" and inherited a live PEER's
  // semantic identity — the exact #863 defect (c) contamination this gate
  // exists to refuse. Decided on the RAW stdin UUID instead.
  const isRecordedSession = rawStdinId !== null && rawStdinId === recordedId;
  return {
    sessionId,
    semanticSessionId: isRecordedSession ? semanticSessionId : null,
  };
}

/**
 * Resolve an elapsed span for this Stop event — and WHICH span depends on the
 * source, which is why `duration_source` ships beside the number (W4a F-C).
 *
 *   `session-lock`   — SESSION-elapsed, measured at this turn's end. Stop fires
 *                      once per TURN, and `started_at` is stamped once per
 *                      SESSION, so this number GROWS MONOTONICALLY across the
 *                      turns of one session: the last Stop of a 3-hour session
 *                      reports ~3 hours, not the length of its final turn.
 *   `stdin-start-ms` — TURN-elapsed, the only first-party measurement of the
 *                      turn itself. Measured today: the harness never sends it,
 *                      so this source has never appeared in the fleet stream.
 *
 * Consumers must therefore not aggregate the two: summing `session-lock` spans
 * over a session double-counts, where summing `stdin-start-ms` spans would not.
 *
 * OWNERSHIP-GATED, on the raw stdin `session_id` only. A lock in this working
 * copy may name a PEER session (two windows share one checkout routinely), and
 * a working-copy artefact is not a process-local identity witness — so the
 * lock's `session_id` must match the id the STOPPING session was handed on
 * stdin. `resolveSessionId()`'s resolved id is deliberately NOT used here: it
 * falls back to `current-session.json`, which is exactly the foreign-identity
 * inheritance this guard exists to refuse.
 *
 * Returns an object to SPREAD into the payload: `{}` when nothing is
 * attestable, so `duration_ms` and `duration_source` are omitted together
 * rather than written as a fabricated 0 (K5).
 *
 * `start_ms` is honoured first when the harness ever starts sending it — it is
 * the only first-party measurement of the turn itself; measured today it is
 * never present.
 *
 * @param {object|null} input parsed stdin payload
 * @param {string} projectRoot
 * @returns {{duration_ms?: number, duration_source?: string}}
 */
function resolveStopDuration(input, projectRoot) {
  if (typeof input?.start_ms === 'number' && Number.isFinite(input.start_ms)) {
    const ms = Date.now() - input.start_ms;
    if (Number.isFinite(ms) && ms >= 0) {
      return { duration_ms: Math.round(ms), duration_source: 'stdin-start-ms' };
    }
  }

  const stdinId = input?.session_id ?? input?.sessionId ?? null;
  if (typeof stdinId !== 'string' || stdinId.length === 0) return {};

  try {
    const lock = readLock({ repoRoot: projectRoot });
    if (lock === null || lock.session_id !== stdinId) return {};
    const startedAt = Date.parse(lock.started_at);
    if (Number.isNaN(startedAt)) return {};
    const ms = Date.now() - startedAt;
    if (!Number.isFinite(ms) || ms < 0) return {};
    return { duration_ms: Math.round(ms), duration_source: 'session-lock' };
  } catch {
    return {}; // best-effort — an unreadable lock measures nothing
  }
}

/**
 * The orphan-reaper trigger outcome as an optional record key (#1489).
 *
 * `reaper_trigger` carries the reason `maybeTriggerOrphanScan()` returned for
 * THIS hook fire — `throttled` | `spawned` | `spawned-unthrottled` | `error` —
 * on the record this hook emits anyway, so no new record type and no per-fire
 * event exist (HR-101). `spawned-unthrottled` is the case it is here for: a
 * throttle marker the trigger cannot stamp (a planted link or directory, a
 * read-only tmp dir) makes every fire spawn a scan, and until now that outcome
 * was discarded in `main()` — a defeated throttle nothing recorded (HR-105).
 * Recording the healthy reasons too gives that count its denominator: the
 * share of armed fires that ran unthrottled, from events.jsonl alone (HR-106).
 *
 * OMITTED when the reaper is disabled (the default): that is configuration,
 * not a measurement, and stamping it would touch every record on every host.
 *
 * @param {{reason?: unknown}|null|undefined} trigger
 * @returns {{reaper_trigger?: string}}
 */
function reaperTriggerField(trigger) {
  const reason = trigger?.reason;
  if (typeof reason !== 'string' || reason === 'disabled') return {};
  return { reaper_trigger: reason };
}

/**
 * Release the lock of a one-shot `codex exec` run at its Stop (#1889).
 *
 * Until #1919 this plugin wired no Codex SessionEnd handler, so without this a
 * `codex exec` run left its `.orchestrator/session.lock` behind until the Codex
 * TTL expired. Since codex-cli 0.160 hooks-codex.json also runs
 * on-session-end.mjs at SessionEnd, which releases the same lock; this Stop
 * release stays as the earlier, version-independent path, and the double
 * release is benign (SessionEnd then finds the lock `absent`). A leaked lock
 * keeps the NEXT run in the same checkout from acquiring one
 * (measured 2026-11-02: three later starts logged `session.started` without
 * `lock.acquired`). A one-shot run has exactly one turn, so its Stop IS its
 * end. Releases only when ALL hold — anything else is a no-release that falls
 * back to the heartbeat and the TTL:
 *   - the harness is Codex and the payload names itself `Stop` (a SubagentStop
 *     payload never reaches `handleStop`, and an unnamed one never releases);
 *   - line 0 of `transcript_path` is a `session_meta` record whose
 *     `payload.source` is the STRING `"exec"` (`readCodexExecMarker`);
 *   - `release()` proves ownership against the RAW stdin `session_id` (plus
 *     the persisted owner proof when one exists, as on-session-end.mjs does).
 *
 * Returns the additive record fields (Codex only — `{}` on every other
 * harness) and whether the lock was actually deleted.
 *
 * @param {object|null} input
 * @param {string} projectRoot  the root that holds this session's lock
 * @returns {Promise<{ fields: {codex_exec?: boolean, lock_released?: boolean}, released: boolean }>}
 */
async function releaseCodexExecLock(input, projectRoot) {
  if (detectPlatform() !== 'codex') return { fields: {}, released: false };
  const marker = readCodexExecMarker(input?.transcript_path);
  if (!marker.exec) return { fields: { codex_exec: false }, released: false };

  const rawId = input?.session_id;
  if (input?.hook_event_name !== 'Stop' || typeof rawId !== 'string' || rawId.length === 0) {
    return { fields: { codex_exec: true, lock_released: false }, released: false };
  }

  let result;
  try {
    result = release({ sessionId: rawId, repoRoot: projectRoot, proof: loadOwnerProof({ repoRoot: projectRoot }) });
  } catch (err) {
    result = { ok: false, reason: 'fs-error', error: err?.message ?? String(err) };
  }
  const released = result.ok === true && result.deleted === true;
  if (!released && result.reason !== 'no-lock') {
    process.stderr.write(`[on-stop] WARN: codex exec run did not release session.lock (${result.reason ?? 'unknown'}); it expires by TTL.\n`);
    // Same breadcrumb and payload shape as the on-session-end.mjs call site.
    try {
      await emitEvent('orchestrator.session.lock.release_failed', {
        session_id: rawId,
        reason: result.reason ?? (result.ok ? 'not-deleted' : 'fs-error'),
        caller: 'on-stop',
      });
    } catch { /* observability is best-effort */ }
  }
  return { fields: { codex_exec: true, lock_released: released }, released };
}

/**
 * Handle a Stop event. Reads wave from scope file + git info, appends JSONL.
 * @param {object|null} input
 * @param {{reason?: string}|null} [reaperTrigger]  `maybeTriggerOrphanScan()` result.
 */
async function handleStop(input, reaperTrigger = null) {
  // Two roots, by writer (#1511 point b). `current-session.json` and
  // `session.lock` (session id, lock heartbeat, duration) are read where
  // on-session-start.mjs wrote them: the launch dir, or — after EnterWorktree
  // and a /clear, compact or resume there (#1605) — the entered worktree, found
  // by the lock carrying this session's raw id (`resolveOwnLockRoot`). The wave
  // and the commit/branch describe the tree the session WORKS in — after
  // EnterWorktree that is the session root, not the launch checkout.
  const projectRoot = resolveOwnLockRoot(input, getProjectDir());
  const sessionRoot = resolveSessionRoot(input?.cwd);

  const wave = await readWaveNumber(sessionRoot, input);
  const { commit, branch } = await gitInfo(sessionRoot);

  const { sessionId, semanticSessionId } = await resolveSessionId(input, projectRoot);

  // v3.1.0 multi-session registry (#169), corrected in #1047 — REFRESH the
  // registry entry here; never remove it.
  //
  // Stop fires at TURN end, not session end (see the file docblock). The
  // original #169 wiring called deregisterSelf() here, so every assistant turn
  // deleted this session's registry entry while the session was still live:
  // measured on this host as 1 surviving entry (dead PID) against 12 live
  // sockets, with sweep.log recording deletions of sessions aged 72/335/351/369
  // minutes. Epic #583 fixed exactly this class for `.orchestrator/session.lock`
  // (release → updateHeartbeat, below); the host registry never got the same
  // correction. Deregistration now lives in hooks/on-session-end.mjs, which
  // fires at the real end of the session.
  //
  // CODEX NOTE — since #1919 (codex-cli 0.160 minimum) `hooks-codex.json`
  // wires SessionEnd to on-session-end.mjs, so a Codex session now deregisters
  // and releases its lock at its real end, like Claude Code. Before that, the
  // entry persisted until sweepZombies() reaped it at the next SessionStart
  // (up to `thresholdMin`, default 60 min) and an interactive session's lock
  // leaked until the Codex lock TTL (0.5 h, set in on-session-start.mjs). That
  // path remains what a crash or Ctrl-C takes on every platform, and it is
  // safe precisely BECAUSE the heartbeat below advances, so a live session
  // never ages into the sweep. Do NOT add a platform-detecting deregister
  // branch here; that is the two-teardown-paths shape Epic #583 removed from
  // the lock.
  // The ONE documented exception is a one-shot `codex exec` run (#1889): its
  // single Stop is its end, so `releaseCodexExecLock()` releases the lock it
  // owns. The discriminator is MEASURED, not inferred (2026-11-02, codex-cli
  // 0.160.1): no env marker reaches the hook and the Stop payload carries none,
  // but line 0 of the rollout named by `transcript_path` is a `session_meta`
  // record whose `payload.source` is the string "exec" — 42 of 104 rollouts on
  // the measuring host, every one an `originator: codex_exec` run; subagent
  // threads carry an object there, Codex Desktop "vscode". This releases the
  // lock only, owner-proven on the raw stdin id — it is not a deregister branch.
  // `codex exec resume` appends to the same rollout (line 0 stays "exec") and
  // is again one process with one turn, so its Stop is still its end. CEILING:
  // an interactive `codex resume` of an exec thread (unmeasured) would release
  // at its first Stop; see scripts/lib/codex/rollout-meta.mjs.
  // (pi is unaffected: hooks-pi.json maps session_shutdown to on-session-end.mjs.
  //  Cursor is unaffected: it wires no SessionStart, so it never registers.)
  //
  // Failures are logged to sweep.log for observability but never re-thrown
  // (hook must remain silent and non-blocking).
  if (sessionId) {
    try {
      // heartbeat() logs lock skips itself and returns { skipped: 'lock' }.
      // A missing or invalid entry returns null — a SILENT no-op that
      // would otherwise make the loss permanent for the rest of the session
      // (e.g. after a zombie sweep, or a harness UUID rotation with no fresh
      // SessionStart). We do NOT re-register here: this hook has no access to
      // the entry's platform / mode / host_class, and a re-registration would
      // reset started_at to now — fabricating a session age instead of
      // reporting one. Emit an observability breadcrumb instead, so the miss
      // is visible in sweep.log rather than invisible. One line per turn while
      // the entry is absent; that volume IS the signal, and the next
      // SessionStart's registerSelf() ends it.
      // #1605 B4 — `work_root` follows the session into an entered worktree,
      // so a relocating SessionStart of another session sees it working there.
      const refreshed = await heartbeat(sessionId, { workRoot: path.resolve(sessionRoot) });
      if (refreshed === null) {
        logSweepEvent({
          event: 'heartbeat-missing',
          session_id: sessionId,
          error: 'no registry entry to refresh at turn end',
        });
      }
    } catch (err) {
      // Refresh failed at the fs layer — emit an observability breadcrumb to
      // sweep.log. Do NOT throw, do NOT write to stderr: the hook is
      // informational-only.
      logSweepEvent({ event: 'heartbeat-failed', session_id: sessionId, error: err?.message ?? String(err) });
    }
  }

  // K5 — `duration_ms` was literally 0 in 8.127 of 8.127 fleet
  // `orchestrator.session.stopped` records (measured 2026-09-02): the old
  // expression fell back to a hard 0 because the harness never sends
  // `start_ms`. A fabricated 0 is the exact failure class
  // `scripts/lib/telemetry/subagents-schema.mjs:20-35` documents — it reads as
  // a MEASURED zero-length session and is indistinguishable from one. So the
  // span now comes from the session.lock's `started_at`, and BOTH keys are
  // omitted when it cannot be measured. Read BEFORE the #1889 release below,
  // which deletes the lock this reads.
  const duration = resolveStopDuration(input, projectRoot);

  // #1889 — a one-shot `codex exec` run releases its own lock here; every
  // other Stop (and every exec Stop that could not release) refreshes it.
  const codexExec = await releaseCodexExecLock(input, projectRoot);

  // Epic #583 W5-F1c — refresh session.lock heartbeat on every turn-end.
  // Augments PostToolBatch's heartbeat (closes W4-Q3 H2 cadence finding:
  // a session with no PostToolBatch activity would otherwise go heartbeat-stale).
  // Best-effort: never throws, never blocks the Stop hook.
  if (sessionId && !codexExec.released) {
    try {
      if (!updateHeartbeat({ sessionId, repoRoot: projectRoot })) {
        const { reportStaleAcquireGuard } = await import('../scripts/lib/session-lock.mjs');
        await reportStaleAcquireGuard(projectRoot);
      }
    } catch { /* best-effort */ }
  }

  // Single emission path: emitEvent writes the canonical {timestamp, event, ...payload}
  // JSONL record AND fires the optional Clank webhook with the SAME event name — no
  // more bare-`stop` (JSONL) vs dotted-`stopped` (webhook) divergence.
  // #1068 AC1 — carry the attested semantic id alongside the raw UUID so a
  // turn-end outcome is joinable by identity from events.jsonl alone. Omitted
  // (never `""`/`null`) when unattested: an unresolved identity stays visibly
  // unresolved rather than becoming a guessed id.
  // #1183 — a malformed record throws EventValidationError BEFORE any side
  // effect (scripts/lib/events.mjs); this hook must never abort on that, so
  // the emit is wrapped rather than left to propagate.
  //
  // ── THE RENAME (GitLab #1234) ──────────────────────────────────────────────
  // `orchestrator.session.stopped` is a TURN counter with a session's name. The
  // Stop hook fires once per ASSISTANT TURN, not once per session: measured
  // 2026-09-06 over 90 days, 15.538 records against 2.016 distinct
  // `session.started` ids = 7,7 per session, with 184 for a single id. Six
  // consumers read it as a session-lifecycle signal and are wrong by that factor.
  //
  // So the same payload now leaves under BOTH names for one generation:
  //   - `orchestrator.turn.stopped`    — the correct name, what new readers use.
  //   - `orchestrator.session.stopped` — unchanged shape PLUS `deprecated: true`,
  //     so an existing reader keeps working and a NEW reader can tell at a glance
  //     that it picked the legacy name.
  // Removal of the legacy name: 2027-03-06 (docs/events-schema.md).
  //
  // The SubagentStop branch (`orchestrator.agent.stopped`) is deliberately NOT
  // renamed — it is a different event and its per-agent cardinality is correct.
  const stoppedPayload = {
    ...(sessionId !== null ? { session_id: sessionId } : {}),
    ...(semanticSessionId !== null ? { semantic_session_id: semanticSessionId } : {}),
    wave,
    ...(branch !== null ? { branch } : {}),
    ...(commit !== null ? { commit } : {}),
    ...duration,
    ...reaperTriggerField(reaperTrigger),
    ...codexExec.fields,
  };

  try {
    await emitEvent('orchestrator.turn.stopped', stoppedPayload);
  } catch { /* telemetry never blocks the hook (#1183) */ }

  try {
    await emitEvent('orchestrator.session.stopped', { ...stoppedPayload, deprecated: true });
  } catch { /* telemetry never blocks the hook (#1183) */ }
}

/**
 * Handle a SubagentStop event. Extracts agent name, emits orchestrator.agent.stopped.
 * Returns an optional additionalContext string (v2.1.163+) to feed back to the
 * coordinator turn. Currently always returns null (no inline warning from this
 * handler) — the slot is reserved for future SubagentStop feedback.
 * @param {object|null} input
 * @param {{reason?: string}|null} [reaperTrigger]  `maybeTriggerOrphanScan()` result.
 * @returns {Promise<string|null>} additionalContext or null
 */
async function handleSubagentStop(input, reaperTrigger = null) {
  /** @type {Record<string, unknown>} */
  const payload = {};

  // `agent` — the #1190 headline fix. The harness sends the EMPTY STRING, which
  // `?? 'unknown'` never caught: 89.991 of 103.763 fleet records (86,7%,
  // measured 2026-09-02) carry `agent: ""`. Trim, and emit the key ONLY when a
  // real value remains — an unmeasured type stays visibly unmeasured rather
  // than becoming `""` or a guessed `'unknown'`.
  //
  // Clamped with the SAME regex as `agent_type_meta` below (Q1-LOW-F3): this is
  // the identical value class from a different source, it lands in the ledger
  // and travels the optional Clank webhook, and it was the only unclamped
  // string in this payload. A mismatch OMITS the key — never a truncation,
  // which would look like a measured (but wrong) agent type.
  const rawAgent = firstNonEmptyString(input, ['agent_type', 'subagent_type']);
  const agent = rawAgent !== null && AGENT_TYPE_META_RE.test(rawAgent) ? rawAgent : null;
  if (agent !== null) payload.agent = agent;

  // `agent_id` — reader shape copied from hooks/subagent-telemetry.mjs (both
  // naming conventions the harness may use). Charset-guarded before it is ever
  // interpolated into a path (same precedent, resolveSubagentTranscriptPath)
  // AND before it is emitted: an unbounded, unvalidated id (`../../etc/passwd`,
  // or a 10 KB blob) would otherwise land verbatim in the ledger and travel
  // over the optional Clank webhook unredacted. A rejected id is OMITTED — the
  // same omission contract every other field in this payload uses — never
  // sanitised into a different id that looks measured.
  const rawAgentId = firstNonEmptyString(input, ['agent_id', 'subagent_id']);
  const agentId = rawAgentId !== null && AGENT_ID_RE.test(rawAgentId) ? rawAgentId : null;
  if (agentId !== null) payload.agent_id = agentId;

  // Sidecar-derived fields. Every derivation is individually wrapped: a failure
  // omits its own field and nothing else, and this function must never throw —
  // a throw here would skip the emit and lose the record that already works.
  // Consolidated derivation (#1196): hooks/_lib/subagent-paths.mjs now also
  // rejects the literal 'unknown' agentId — this file's own AGENT_ID_RE-only
  // check (above, for the emitted `agent_id` field) never did.
  const sidecar = resolveSubagentSidecar({ transcriptPath: input?.transcript_path, agentId });
  if (sidecar !== null) {
    const transcriptPath = sidecar.transcript;
    const metaPath = sidecar.meta;

    let transcriptFound = false;
    try {
      transcriptFound = existsSync(transcriptPath);
      payload.transcript_found = transcriptFound;
    } catch { /* probe failed — omit rather than assert `false` */ }

    try {
      // `sidecar_missing` — the DENOMINATOR for every meta-derived field below
      // (#1289 Befund 2). `agent_type_meta` and `tool_use_id` come from the same
      // read, so they co-occur perfectly (measured 2026-09-16 over
      // `.orchestrator/metrics/events.jsonl`: 15.291 `orchestrator.agent.stopped`
      // records, 542 with `agent_type_meta`, 542 with `tool_use_id`,
      // both/only-meta/only-tool = 542/0/0). That made the low presence rate look
      // like a producer defect in the KEY, when 1000/1000 sidecars on this host
      // carry `agentType`. This flag makes "no sidecar found" visible in the
      // record instead of indistinguishable from "sidecar found, field absent".
      //
      // WHAT THIS KEY IS NOT: a sidecar-LOOKUP failure rate. Re-measured
      // 2026-09-16 over 15.457 `orchestrator.agent.stopped` records (5086
      // `transcript_found:false` vs 553 `true`), the false mass is the #939/#949
      // PHANTOM-STOP class — no subagent ever existed, so there is nothing for
      // the lookup to find:
      //   - 0 of 5077 distinct false `agent_id`s have a sidecar ANYWHERE on this
      //     host (`find ~/.claude/projects -path '*/subagents/agent-*.jsonl'` →
      //     8626 ids), and 0 have a `SubagentStart` record (2176 starts in
      //     `.orchestrator/metrics/subagents.jsonl`);
      //   - 0 records carrying a valid `agent_id` got a null resolver result;
      //   - the two classes are perfectly bimodal on the type field:
      //     `false` + no `agent` 5086, `true` + typed 553, off-diagonal 0.
      // `agent` (the harness `agent_type`) is therefore the ready-made
      // discriminator — no further key is needed. Do NOT "repair" the derivation
      // in hooks/_lib/subagent-paths.mjs to chase this rate: it already resolves
      // 553/553 of the real stops, and a widened one would only start resolving
      // onto a FOREIGN agent's sidecar. This misreading has now cost three
      // investigations (#939, the 2026-08-11 ledger re-run, #1289 Befund 2).
      //
      // Present ONLY when true, like every other optional key in this payload;
      // its own probe is inside this try, so a failed `existsSync` omits it and
      // nothing else (a telemetry fault must never change a decision).
      if (!existsSync(metaPath)) payload.sidecar_missing = true;
      // One small read, one parse, two fields. `description` is operator prose
      // and is deliberately NOT carried: this payload also travels over the
      // optional Clank webhook unredacted.
      const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      // Both fields are CHARSET+LENGTH CLAMPED before they enter the payload,
      // for the same reason `agent_id` above is: this record is appended to the
      // ledger AND travels over the optional Clank webhook UNREDACTED, and
      // meta.json is written by the harness, not by us. An oversized or
      // structured value would land verbatim in both. A rejected value is
      // OMITTED, never truncated into a shorter value that still looks measured.
      if (typeof meta?.toolUseId === 'string' && TOOL_USE_ID_RE.test(meta.toolUseId.trim())) {
        payload.tool_use_id = meta.toolUseId.trim();
      }
      // A SECOND witness for the type — never merged into `agent`, so the
      // empty-`agent_type` rate stays measurable. NO FALLBACK MERGE, deliberately:
      // `payload.agent` already carries the harness's `input.agent_type`, and
      // filling one from the other would erase exactly the signal this pair
      // exists to produce.
      //
      // REPORTING RULE: the presence rate of this key is only meaningful against
      // the events whose SIDECAR WAS FOUND — "present on N of M events without
      // `sidecar_missing`", never N of all `orchestrator.agent.stopped` records.
      // Measured against all events the rate reads as a producer defect in this
      // block; against its real denominator it is a lookup-failure rate.
      if (typeof meta?.agentType === 'string' && AGENT_TYPE_META_RE.test(meta.agentType.trim())) {
        payload.agent_type_meta = meta.agentType.trim();
      }
    } catch { /* absent or corrupt sidecar meta — omit both fields */ }

    try {
      // meta.json carries no spawn timestamp; the harness writes the file AT
      // spawn, so its birthtime IS the spawn moment. `duration_source` puts
      // that provenance in the record instead of implying a measured span.
      const span = spanFromBirthtime(Date.now(), statSync(metaPath).birthtimeMs);
      if (span !== null) {
        payload.duration_ms = span;
        payload.duration_source = 'meta-birthtime';
      }
    } catch { /* stat failed — omit both keys (never a fabricated 0) */ }

    if (transcriptFound) {
      const status = readStatusFromTranscriptTail(transcriptPath);
      if (status !== null) payload.status = status;
    }
  }

  // #1183 — a malformed record throws EventValidationError BEFORE any side
  // effect (scripts/lib/events.mjs); this hook must never abort on that, so
  // the emit is wrapped rather than left to propagate.
  // A fresh object via spread (like the Stop record above), never
  // Object.assign onto a parsed payload: spread defines keys, so no `__proto__`
  // key can reach the prototype setter (CWE-1321, semgrep
  // prototype-pollution-object-assign).
  // `wave` / `wave_role` (#2218) — the wave this agent ran in, from THIS
  // session's own wave-scope manifest. Unknown is `wave: null` with `wave_role`
  // omitted (never `wave: 0`, HR-105). Set by the producer so the role travels
  // with the wave; for a `null`, emitEvent's envelope fill still runs (it reads
  // the project dir, not the agent's cwd) and replaces it with a wave it can
  // prove, without a role.
  let waveFields = { wave: null };
  try { waveFields = ownWaveFields(input); } catch { /* telemetry never blocks the hook */ }

  // `session_id` fallback (#2496). The envelope fill writes the session keys
  // only when a process-local id equals the lock at the attribution root, so a
  // worktree or a session without its own lock left 78 of 225 stops (2026-12-12
  // .. 12-17) unattributed. The SubagentStop payload names the coordinator's own
  // session (the same id `subagent-telemetry.mjs` records as
  // `parent_session_id`), so it is used — but ONLY when the envelope proves
  // nothing: a payload session key suppresses the envelope's
  // `semantic_session_id` fill (events.mjs rule 1), and a proven stop must keep
  // both keys exactly as before.
  let sessionFallback = {};
  try {
    const proven = attributionForRecord(getProjectDir());
    const ownId = rawPayloadSessionId(input);
    if (proven.session_id === undefined && proven.semantic_session_id === undefined && ownId !== null) {
      sessionFallback = { session_id: ownId };
    }
  } catch { /* telemetry never blocks the hook — omit rather than guess */ }

  try {
    await emitEvent('orchestrator.agent.stopped', {
      ...sessionFallback, ...payload, ...waveFields, ...reaperTriggerField(reaperTrigger),
    });
  } catch { /* telemetry never blocks the hook (#1183) */ }
  return null;
}

// ---------------------------------------------------------------------------
// SubagentStop payload derivations (#1190)
// ---------------------------------------------------------------------------

/**
 * Harness tool-use ids, measured on-disk 2026-09-02 in a real sidecar meta.json:
 * `toolu_01Xj6qZ3ApsVfomhByNftmxj` (25 chars, alphanumeric + one underscore).
 */
const TOOL_USE_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Agent types carry a plugin qualifier, so the COLON is part of the real shape —
 * measured in the same file: `session-orchestrator:code-implementer` (37 chars).
 * A `tool_use_id`-identical charset would have rejected every plugin-qualified
 * agent type in this repo, i.e. silently removed the field it clamps.
 */
const AGENT_TYPE_META_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * Upper bound on a `meta-birthtime` span, in ms. NAMED CEILING (BV-004): 7 days.
 *
 * No subagent runs for a week — the longest recorded here is minutes — so a
 * span above this is not a long agent, it is a birthtime the filesystem did not
 * supply. Node documents `birthtimeMs` as unavailable on filesystems that do
 * not record it (overlayfs and some CI images among them), where it surfaces as
 * 0 / 1970-01-01; the old `>= 0` lower bound accepted that verbatim and would
 * ship a ~55-YEAR span stamped `duration_source: 'meta-birthtime'` — a
 * fabricated measurement of exactly the class K5 removed.
 *
 * REVISIT TRIGGER: if a legitimately long-running agent class ever appears
 * (a background agent measured in hours-to-days), raise this — but raise it to
 * a measured bound, never remove it.
 */
const META_BIRTHTIME_MAX_SPAN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Span between a birthtime and now, or `null` when the birthtime is not a
 * usable measurement.
 *
 * Rejects a non-positive `birthtimeMs` (the "filesystem records no birthtime"
 * signal) and any span outside `(0, META_BIRTHTIME_MAX_SPAN_MS)`. `null` means
 * "omit both keys" at the call site — never a fabricated number.
 *
 * Pure, and separate from the call site so the two out-of-band cases are
 * testable without a filesystem that can forge a birthtime.
 *
 * @param {number} nowMs
 * @param {number} birthtimeMs
 * @returns {number|null} rounded span in ms, or null
 */
function spanFromBirthtime(nowMs, birthtimeMs) {
  if (!Number.isFinite(birthtimeMs) || birthtimeMs <= 0) return null;
  const span = nowMs - birthtimeMs;
  if (!Number.isFinite(span) || span < 0 || span > META_BIRTHTIME_MAX_SPAN_MS) return null;
  return Math.round(span);
}

/** Tail window for the STATUS scan — sidecars measured at 113–528 KB. */
const STATUS_TAIL_BYTES = 64 * 1024;

/**
 * STATUS literals an agent reports at the START of a line (optionally bold).
 *
 * LINE-ANCHORED on purpose — the rationale and the measurement are at
 * `scripts/lib/wave-transcript-tail.mjs:105-112`: a free-floating
 * `/STATUS: partial/` fires on any agent that merely QUOTES the marker
 * (2 of 2 live hits in that measurement were quotations, 0 were reports).
 * NOT imported from that module because the two alternations are DIFFERENT
 * literal sets, not two copies of one: the tailer's `STATUS_RE` matches only
 * `partial|blocked|failed` (it classifies a single `status-partial` attention
 * pattern), while this hook records the agent's SELF-REPORTED status and must
 * therefore also match `done` and `no-tests-needed`. Importing its constant
 * would silently drop the two success literals. (Import cost is NOT the reason —
 * measured 2026-09-02 as equal.)
 */
const AGENT_STATUS_RE = /^[ \t*_]*STATUS:\s*(done|partial|blocked|failed|no-tests-needed)\b/im;

/**
 * Pick the first non-empty trimmed string among `keys` on `input`.
 * @param {object|null|undefined} input
 * @param {string[]} keys
 * @returns {string|null}
 */
function firstNonEmptyString(input, keys) {
  for (const k of keys) {
    const v = input?.[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/**
 * Read the LAST `STATUS_TAIL_BYTES` of an agent transcript and return the most
 * recent line-anchored STATUS literal, or null when none is present.
 *
 * Never reads the whole file: measured sidecar sizes are 113–528 KB and this
 * hook fires on every SubagentStop. Absence means NOT FOUND, never success —
 * measured 2026-09-02, only 1 of 4 live sidecars carried a STATUS token in its
 * last 64 KiB, so the miss is the common path.
 *
 * @param {string} transcriptPath
 * @returns {string|null}
 */
function readStatusFromTranscriptTail(transcriptPath) {
  try {
    const window = readTailWindow(transcriptPath, STATUS_TAIL_BYTES);
    const lines = window.text.split('\n');
    if (window.partialFirstLine) lines.shift();

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch { continue; }
      const content = rec?.message?.content;
      if (!Array.isArray(content)) continue;
      for (let j = content.length - 1; j >= 0; j -= 1) {
        const block = content[j];
        if (typeof block?.text !== 'string') continue;
        const m = AGENT_STATUS_RE.exec(block.text);
        if (m) return m[1].toLowerCase();
      }
    }
    return null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const input = await readStdinJson();
  const eventType = discriminate(input);

  // Orphan-reaper trigger (#1432 B4) — SubagentStop is the PRD's second trigger
  // point: it lands exactly when gate children have just finished and their PIDs
  // are still known. Placed BEFORE the branch dispatch (unlike the PostToolBatch
  // hook, which triggers last) because both branches below may throw — a
  // `handleStop` failure must not silently disarm the watchdog. The cost is one
  // config read plus one stat, bounded by `reaper.max-hook-latency-ms` (50 ms),
  // and the scan itself runs in a detached child. Its outcome rides on the
  // record either branch emits anyway (`reaper_trigger`, see reaperTriggerField).
  // Rooted at the SESSION root (#1492 point 2): the gate ledger the scan reads
  // lives in the tree the gate ran in — an entered worktree, not the launch dir.
  const reaperTrigger = await maybeTriggerOrphanScan({ projectDir: resolveSessionRoot(input?.cwd) });

  if (eventType === 'subagent_stop') {
    const additionalContext = await handleSubagentStop(input, reaperTrigger);
    // v2.1.163+: emit hookSpecificOutput for SubagentStop path.
    // If handleSubagentStop returns a non-empty context string, feed it back
    // to the coordinator turn. Currently returns null (no inline warning from
    // this handler), but the slot is live for future SubagentStop feedback.
    // terminalSequence is a Stop-only field — not emitted for SubagentStop.
    if (typeof additionalContext === 'string' && additionalContext.length > 0) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SubagentStop',
          additionalContext,
        },
      }));
    }
  } else {
    // terminalSequence must be emitted even when handleStop() throws (e.g.
    // emitEvent's fs.appendFile fails on a full / read-only disk). Wrap the
    // Stop branch in try/finally so the desktop notification is always sent
    // (unless the user switched it off, #1936 — stopNotificationEnabled()).
    // SubagentStop is intentionally outside this block — it must never emit
    // terminalSequence.
    try {
      await handleStop(input, reaperTrigger);
    } finally {
      // terminalSequence is only meaningful for Stop (session-level) events.
      // GH#85: never on Codex. Its `stop.command.output` schema (codex-cli
      // 0.160.1) sets `additionalProperties: false` and does not know the
      // field, so the whole output was rejected and the hook shown as failed.
      // Codex gets an empty stdout, which its schema accepts.
      const platform = detectPlatform();
      if (platform !== 'codex' && await stopNotificationEnabled()) {
        process.stdout.write(buildTerminalSequenceJson(platform));
      }
    }
  }
}

// ---------------------------------------------------------------------------
// terminal notification
// ---------------------------------------------------------------------------

/**
 * Whether this Stop sends the desktop notification (#1936). A per-user choice,
 * not a repo property: env `SO_STOP_NOTIFICATION` > owner.yaml
 * `notifications.stop` > on. Someone who runs many sessions in parallel and
 * reads open work from an inbox gets two banners (OSC 9 + OSC 777) per Stop
 * per session; switching the whole hook off via `hooks.disabled` would also
 * drop the session bookkeeping above.
 *
 * owner-yaml.mjs is imported lazily inside try: a broken module or a missing
 * js-yaml costs the switch, never the notification (pre-#1936 behaviour).
 *
 * @returns {Promise<boolean>}
 */
async function stopNotificationEnabled() {
  try {
    const { loadOwnerConfig, parseSwitch } = await import('../scripts/lib/owner-yaml.mjs');
    const fromEnv = parseSwitch(process.env.SO_STOP_NOTIFICATION);
    if (fromEnv !== undefined) return fromEnv;
    return parseSwitch(loadOwnerConfig().config?.notifications?.stop) ?? true;
  } catch {
    return true;
  }
}

/**
 * Display label per harness, keyed exactly like PLATFORM_UPDATE_INSTRUCTIONS in
 * `scripts/lib/plugin-update-banner.mjs`.
 * @type {Record<string, string>}
 */
const PLATFORM_NOTIFY_LABELS = {
  claude: 'Claude Code',
  // No `codex` key: Stop emits no terminalSequence on Codex (GH#85).
  cursor: 'Cursor',
  pi:     'Pi',
};

/**
 * Emit a cross-platform desktop notification via the CC 2.1.141+ terminalSequence
 * output field. Supports OSC 9 (iTerm2, Windows Terminal, WezTerm, ConEmu) and
 * OSC 777 (Ghostty, urxvt, Warp). Both sequences are emitted together; unsupported
 * terminals silently ignore. Returns the JSON string to write to stdout.
 * Pure: the caller resolves the platform, so this stays unit-testable.
 * @param {string} [platform] - resolved harness key ('claude'|'codex'|'cursor'|'pi')
 * @returns {string}
 */
function buildTerminalSequenceJson(platform) {
  // #1254: the notification LABEL follows the harness the session runs on.
  // This is NOT in tension with the "Do NOT add a platform-detecting deregister
  // branch here" note above — that note is scoped to DEREGISTRATION (the
  // two-teardown-paths shape Epic #583 removed); a display label has no
  // teardown semantics at all. Keys mirror PLATFORM_UPDATE_INSTRUCTIONS in
  // scripts/lib/plugin-update-banner.mjs; unknown/undefined falls back to
  // 'Claude Code' (the same signal-free default detectPlatform() returns).
  const title = PLATFORM_NOTIFY_LABELS[platform] ?? 'Claude Code';
  const body  = 'Session stopped — your turn';
  const osc9   = `\x1b]9;${title}: ${body}\x07`;
  const osc777 = `\x1b]777;notify;${title};${body}\x07`;
  return JSON.stringify({ terminalSequence: osc9 + osc777 });
}

// Exit 0 always — informational hook must never block Claude.
// Entry guard (#1298 P7): run only as the node script every harness execs
// (`sh run-node.sh <this file>`); a bare `import()` must not run the Stop
// handler against the live repo.
if (isMainModule(import.meta.url)) {
  // #1393: the profile gate sits INSIDE the entry guard — at module top level
  // its `process.exit(0)` exited every process that merely imported this hook.
  if (!shouldRunHook('on-stop')) process.exit(0);
  main()
    .catch(() => {})
    .finally(() => process.exit(0));
}
