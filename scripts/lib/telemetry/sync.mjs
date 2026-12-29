/**
 * telemetry/sync.mjs — batch build + offline-tolerant sync for anonymous usage
 * telemetry (Epic #841, Issue #844 / S3 FA3; PRD
 * docs/prd/2026-07-20-anonymous-usage-telemetry.md §3-FA3).
 *
 * This module is the SEND path. It ties together the W2 primitives:
 *   - consent.mjs  — resolveConsent (the outermost gate), telemetry.json read/write
 *   - schema.mjs   — buildUsagePing + projectUsagePing (whitelist projection)
 *   - anon-id.mjs  — ensureAnonId (lazy mint + 90-day rotation)
 *   - queue.mjs    — the bounded NDJSON offline queue
 *
 * ── Outermost-seam gating (load-bearing privacy invariant) ───────────────────
 * `flush()` checks consent first. When `resolveConsent()` returns
 * `send !== true` the function returns immediately — nothing below the gate is
 * reachable: no fetch, no queue write, and NO anon-ID minting. The anon-ID is
 * minted lazily inside `buildBatch()`, which `flush()` calls ONLY after the gate
 * has passed. This makes "no ID exists until an affirmative-consent send is
 * actually attempted" a structural guarantee, not a discipline.
 * Even with consent, only an interactive Claude Code session may proceed to
 * the sandbox probe, batch build and queue access.
 *
 * ── Fire-and-forget, never-throw ─────────────────────────────────────────────
 * A flush never throws and never blocks a session beyond the POST timeout. On
 * any send failure (network, timeout, non-2xx) the batch lands in the host-local
 * queue (bounded, oldest-dropped) and the session closes with zero user-facing
 * error.
 *
 * Node ESM. Networking uses the Stdlib HTTP helper.
 */

import { httpRequest } from '../http-request.mjs';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

import {
  telemetrySendBlockReason,
  resolveConsent,
  readTelemetryState,
  writeTelemetryState,
  TELEMETRY_JSON_PATH,
} from './consent.mjs';
import { buildUsagePing, projectUsagePing, normalizeSessionProfile, loadRoster, filterRosterNames, isUsagePingVersion } from './schema.mjs';
import { ensureAnonId } from './anon-id.mjs';
import { peekAll, enqueue, clear, queueStats } from './queue.mjs';
import { loadOwnerConfig } from '../owner-yaml.mjs';
import { readJsonlFile } from '../io.mjs';
import { readEventsWithRotations } from '../events.mjs';
import { resolveEventsLedgerRoot } from '../platform.mjs';
import { resolveLedgerPath } from '../ledger-path.mjs';
import { isTypedInvocation } from '../skill-invocations-schema.mjs';
import { readCanonicalSessions } from '../sessions-canonical.mjs';
import { readProcessLocalSessionIds } from '../session-identity/own-session.mjs';
import { resolvePrivateConfigDir } from '../config/private-config-dir.mjs';
import { parseStateMd, readSessionProfile } from '../state-md.mjs';
import { UUID_RE } from '../session-id.mjs';
import { resolveStateMdWriteTarget } from '../state-md/frontmatter-mutators.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Public ingest endpoint. Overridable per-process via SO_TELEMETRY_ENDPOINT (tests/staging). */
export const TELEMETRY_ENDPOINT = 'https://telemetry.session-orchestrator.com/v1/records';

/** Fire-and-forget POST timeout (ms). */
export const POST_TIMEOUT_MS = 3000;

/** Daily-fallback horizon: only flush a backlog older than this. */
const DAILY_FLUSH_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Resolve the effective ingest endpoint (env override wins). */
function resolveEndpoint(env) {
  const override = (env?.SO_TELEMETRY_ENDPOINT || '').trim();
  return override || TELEMETRY_ENDPOINT;
}

/**
 * The default network sender: one POST carrying the whole batch array as the
 * JSON body (the server accepts arrays), with a wall-clock timeout. Resolves
 * on a 2xx status, rejects on anything else (which routes the caller into the
 * offline queue).
 *
 * @param {object} opts
 * @param {NodeJS.ProcessEnv} opts.env
 * @param {number} opts.timeoutMs
 * @returns {(batches: object[]) => Promise<void>}
 */
function defaultSender({ env, timeoutMs }) {
  const endpoint = resolveEndpoint(env);
  return async (batches) => {
    const res = await httpRequest(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batches),
      timeoutMs,
      maxBytes: 64 * 1024,
    });
    if (!res.ok) {
      // The status travels ON the error: `flush` needs it to tell a TRANSPORT
      // failure (re-queue) from a SCHEMA rejection (evict — see
      // `isSchemaRejection`). A bare Error carries no such distinction, and
      // parsing the message string would be a second, drift-prone encoding.
      const err = new Error(`telemetry endpoint returned HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
  };
}

// ---------------------------------------------------------------------------
// Sandbox guard (GitLab #1234)
// ---------------------------------------------------------------------------

/**
 * THE BUG THIS EXISTS FOR: Wave-1 sandbox runs sent 6 production pings with a
 * wrong session_type on 2026-09-06.
 *
 * Six agent sandboxes executed `hooks/on-session-end.mjs` from the repo checkout
 * at 11:02:50–11:03:36Z. Each one resolved the OPERATOR's real `anon_id` and real
 * consent from `~/.config/session-orchestrator/telemetry.json` — because
 * `paths.mjs` computes that path from `homedir()` and does NOT honour
 * `SO_CONFIG_HOME` — while `owner.yaml` was unreachable inside the sandbox and
 * `sessions.jsonl` did not exist. Result: six real records on the ingest server,
 * attributed to a real person, carrying `session_type: "other"` and `fleet: 0`.
 * Same failure class as the d7-F2 registry leak: a bench harness whose SOURCE was
 * faked but whose DESTINATION was not.
 *
 * The guard refuses the send. It runs AFTER the consent gate (so the documented
 * outermost-seam invariant is untouched — see the module docblock) and BEFORE
 * `buildBatch()`, so a refused send performs no network call, no queue write and
 * NO anon-ID mint.
 *
 * Detection, three independent conditions — any ONE refuses:
 *
 *  (a) `SO_TELEMETRY_DISABLED` / `DO_NOT_TRACK` — already refused one layer up by
 *      `resolveConsent()`; re-asserted here so the guard is complete on its own
 *      and a future reordering cannot silently drop it.
 *  (b) CONFIG-HOME SPLIT — `SO_CONFIG_HOME` / `XDG_CONFIG_HOME` declares a config
 *      home, but the telemetry state is NOT read from inside it. That split IS
 *      the leak: the caller believes it redirected the identity, and it did not.
 *      A caller that redirects CONSISTENTLY (declared home + a `statePath`
 *      inside it) has actually isolated itself and is permitted.
 *  (c) TEMP-ROOT — `CLAUDE_PROJECT_DIR` (or the cwd) sits under the OS temp
 *      directory or `/tmp`, WHILE the identity is a real one. A real operator
 *      session runs from a real checkout.
 *
 * A FOURTH outcome is the guard's own failure: if any probe throws, the answer is
 * `sandbox: true` with `reason: 'sandbox:probe-failed'`. An environment the guard
 * cannot classify is treated as one it would have refused.
 *
 * (b) and (c) share one principle, and it is the whole design: **the guard
 * protects the DEFAULT host identity.** When the effective telemetry state path
 * is itself throwaway — inside the declared config home, or under a temp root —
 * there is no operator identity to leak and the send is permitted. That is what
 * keeps a properly-isolated harness (this repo's convention: a tmp `HOME`, see
 * `tests/_helpers/telemetry-isolation.mjs`) sendable, while the Wave-1 shape —
 * a redirect that the state reader ignored, so the REAL anon_id was used —
 * is refused.
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.statePath] — an explicit telemetry.json override, if any.
 * @param {string} [opts.cwd]
 * @returns {{ sandbox: boolean, reason: string|null }}
 */
export function detectSandbox({ env = process.env, statePath, cwd } = {}) {
  try {
    // (a) explicit opt-out env — belt to resolveConsent's braces.
    if (env?.SO_TELEMETRY_DISABLED === '1') return { sandbox: true, reason: 'sandbox:telemetry-disabled' };
    const dnt = (env?.DO_NOT_TRACK || '').trim();
    if (dnt !== '' && dnt !== '0' && dnt.toLowerCase() !== 'false') {
      return { sandbox: true, reason: 'sandbox:do-not-track' };
    }

    // The state path that will ACTUALLY be read — the identity at stake.
    const effectiveStatePath = realOrSelf(statePath || TELEMETRY_JSON_PATH);

    // (b) config-home split: a declared config home that the state path is not
    //     inside. `resolvePrivateConfigDir` returns the homedir default when
    //     nothing is declared, which is why the raw env vars are checked here —
    //     an undeclared default is not a split, it is the normal case.
    const declaredHome = (env?.SO_CONFIG_HOME || '').trim() || (env?.XDG_CONFIG_HOME || '').trim();
    if (declaredHome !== '') {
      const declaredDir = realOrSelf(resolvePrivateConfigDir({ env }));
      if (!isUnder(effectiveStatePath, declaredDir)) {
        return { sandbox: true, reason: 'sandbox:config-home-split' };
      }
    }

    // (c) temp-root project WHILE the identity is real. Compare REAL paths:
    //     macOS $TMPDIR is /var/folders/… symlinked to /private/var/folders/…,
    //     so a string prefix on the raw values misses every macOS sandbox.
    const tempRoots = [os.tmpdir(), '/tmp'].filter(Boolean).map(realOrSelf);
    const identityIsThrowaway = tempRoots.some((root) => isUnder(effectiveStatePath, root));
    if (!identityIsThrowaway) {
      const project = realOrSelf((env?.CLAUDE_PROJECT_DIR || '').trim() || cwd || process.cwd());
      if (tempRoots.some((root) => isUnder(project, root))) {
        return { sandbox: true, reason: 'sandbox:temp-root' };
      }
    }

    return { sandbox: false, reason: null };
  } catch {
    // A guard that throws must never become a guard that permits — and until
    // 2026-09-06 this catch said exactly that while doing the opposite
    // (`{ sandbox: false }`, i.e. PERMIT on probe failure). It now fails CLOSED.
    //
    // What is refused is one ping, and the batch is not lost: `flush` returns
    // `reason: 'sandbox:probe-failed'`, writes no queue mutation, and the next
    // session's flush re-probes from scratch. What the old branch risked is the
    // thing this guard exists to prevent — a real `anon_id` leaving an
    // environment the guard could not classify.
    return { sandbox: true, reason: 'sandbox:probe-failed' };
  }
}

/** True when `candidate` IS `root` or lies beneath it (both already realpath'd). */
function isUnder(candidate, root) {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * `fs.realpathSync` for a path that may not exist yet.
 *
 * Resolving the NEAREST EXISTING ANCESTOR and re-appending the remainder is the
 * load-bearing part, not a nicety: on macOS `$TMPDIR` is `/var/folders/…`, a
 * symlink to `/private/var/folders/…`. A plain `realpathSync` on a not-yet-created
 * `<tmp>/telemetry.json` throws, the raw `/var/folders/…` string is returned, and
 * it then fails to match the realpath'd `/private/var/folders/…` temp root — so
 * every comparison against a path that does not exist yet silently comes out
 * "not under the temp root". Measured while writing this guard's own tests.
 *
 * @param {string} p
 * @returns {string}
 */
function realOrSelf(p) {
  let abs = path.resolve(p);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(abs), ...tail);
    } catch {
      const parent = path.dirname(abs);
      if (parent === abs) return path.resolve(p); // reached the root, nothing exists
      tail.unshift(path.basename(abs));
      abs = parent;
    }
  }
}

// ---------------------------------------------------------------------------
// Batch build
// ---------------------------------------------------------------------------

/**
 * The canonical (#1167-deduplicated) session record most recently WRITTEN to
 * the ledger — ranked by `completed_at` (falling back to `started_at` when
 * absent), the closest analogue to "the last line of the file" once the reader
 * no longer trusts append order.
 *
 * `readCanonicalSessions` reorders its output to "first appearance of each
 * surviving id" (see sessions-canonical.mjs's own docstring) — it is NOT
 * append order — so a raw `records[records.length - 1]` (the pre-#1186 read)
 * silently picks the WRONG session once a `session_id` duplicate or a
 * `supersedes` collapse reshuffles the array. A record with neither timestamp
 * sorts last and is never chosen over a dated one.
 *
 * @param {Array<object>} records — canonical session records.
 * @param {{completedOnly?: boolean}} [opts] Daily catch-up ignores open rows.
 * @returns {object|null}
 */
function mostRecentSession(records, { completedOnly = false } = {}) {
  let best = null;
  let bestMs = -Infinity;
  for (const rec of records) {
    let ms = typeof rec?.completed_at === 'string' ? Date.parse(rec.completed_at) : NaN;
    if (!completedOnly && Number.isNaN(ms) && typeof rec?.started_at === 'string') ms = Date.parse(rec.started_at);
    if (ms > bestMs) {
      best = rec;
      bestMs = ms;
    }
  }
  return best;
}

/**
 * Read the session PROFILE (STATE.md frontmatter `session-profile`) for the repo
 * that owns `metricsDir`.
 *
 * The profile is a SECOND axis beside `session_type`: an ultradeep session is
 * `session_type: "deep"` PLUS `session_profile: "ultradeep"`. It deliberately
 * does NOT go through `normalizeSessionType`, which would flatten any unknown
 * value to `'other'` and destroy the only signal that distinguishes the 7-wave
 * form from an ordinary deep session.
 *
 * ABSENT IS NOT EMPTY. No STATE.md, no frontmatter, or no `session-profile` key
 * ⇒ `null` ⇒ the ping OMITS the field. A derived (ledger-less) ping therefore
 * carries no profile rather than an invented one.
 *
 * Never throws.
 *
 * @param {string} metricsDir — `<repoRoot>/.orchestrator/metrics`.
 * @param {string|null} [expectedId] Raw ID of the ledger row, when known.
 * @param {object} [expectedSession] Ledger label and mode for a potentially reused raw ID.
 * @returns {string|null}
 */
export function readSessionProfileForMetricsDir(metricsDir, expectedId = null, expectedSession) {
  try {
    // metricsDir is `<repoRoot>/.orchestrator/metrics` by construction (every
    // caller builds it that way); two levels up is the repo root.
    const repoRoot = path.resolve(metricsDir, '..', '..');
    // #1636: the write side's ownership rule — another platform's STATE.md not
    // proven to be this process's is no profile source (ABSENT IS NOT EMPTY:
    // null ⇒ the ping omits the field). Deliberately NO warnForeignStateMd line:
    // this runs inside flush, which the hooks call in-process at SessionEnd or
    // spawn detached with `stdio: 'ignore'` — the line would be hook noise or
    // lost, and an omitted optional field needs no operator action.
    const { path: stateMdPath, rejected } = resolveStateMdWriteTarget(repoRoot);
    if (rejected) return null;
    const contents = fs.readFileSync(stateMdPath, 'utf8');
    if (expectedId) {
      const state = parseStateMd(contents)?.frontmatter;
      if (state?.['session-id'] !== expectedId) return null;
      if (expectedSession) {
        const label = expectedSession.semantic_session_id ?? expectedSession.session_id;
        if (state.session && state.session !== label) return null;
        if (state['session-type'] && state['session-type'] !== expectedSession.session_type) return null;
      }
    }
    return readSessionProfile(contents);
  } catch {
    return null;
  }
}

/**
 * Events window this reader needs retained (#1401 part 3), in days — a CHOSEN
 * ceiling, not a derived value. `deriveSessionFromEvents` loads the whole
 * rotated ledger (no time filter) and keeps the latest matching
 * `orchestrator.session.started`, so what it needs retained is that one
 * record; 1 day is the assumed maximum age of that record when a flush reads
 * it. Nothing in this module bounds that age: `buildBatch`'s
 * `[now - DAILY_FLUSH_MS, now]` cutoff filters `skill-invocations.jsonl`, not
 * the events ledger. CEILING (BV-004): a latest `session.started` older than a
 * day at flush time (a session running longer than that) is found only if
 * retention happens to reach it; revisit if that becomes common. Read by
 * `scripts/lib/events-retention-banner.mjs`.
 *
 * @type {number}
 */
export const REQUIRED_EVENTS_WINDOW_DAYS = 1;

/**
 * Reconstruct the session facts a ping needs (`session_type`, `started_at`,
 * `completed_at`) from `<metricsDir>/events.jsonl` when `sessions.jsonl` has no
 * usable record.
 *
 * WHY THIS EXISTS: `buildBatch` keyed exclusively on `sessions.jsonl`, which is
 * written by `/close`. Measured 2026-09-06 (d8): the fleet's real close rate is
 * 21,3 % (429 clean closes / 2.016 distinct `session.started` ids over 90 days),
 * and THIS repo has no `sessions.jsonl` at all — so `sessionForPing` was `{}` and
 * every ping reported `session_type: "other"` / `duration_bucket: "<15m"` as if
 * measured. `events.jsonl` is written on every SessionStart, independent of
 * `/close`, so it is the source that survives a killed session.
 *
 * The latest start anchors this offline read. Its raw ID selects the plan and
 * last sign of activity, even if a peer also wrote to the ledger. An unmeasured
 * mode stays absent, so the caller emits 'unknown'. The ID remains local.
 *
 * Never throws.
 *
 * @param {string} metricsDir
 * @returns {{ session: object, source: 'derived'|'absent',
 *             ledger_complete: boolean|null, ledger_gaps: object[] }}
 *   `ledger_complete` is `null` — never `false` — when the read produced no
 *   verdict at all: an undetermined ledger is not a proven gap. TWO paths reach
 *   that third state (#1423): this function throwing, and the reader finding NO
 *   source (no active file, no archive, no legacy ring) — in the latter case
 *   `events: []` is the absence of a ledger, not a measured quiet window.
 *   `ledger_complete === false` additionally writes ONE stderr line naming the
 *   gap kinds, because a verdict nothing surfaces is a verdict nobody acts on.
 */
export function deriveSessionFromEvents(metricsDir) {
  const selected = readSessionWindow(metricsDir);
  warnPartialReconstruction(selected);
  const { session, source, ledger_complete, ledger_gaps } = selected;
  return { session, source, ledger_complete, ledger_gaps };
}

// #1423: report missing archives only for the selected reconstruction.
// A probe for a later resume can leave the canonical ledger in charge.
function warnPartialReconstruction({ ledger_complete, ledger_gaps }) {
  if (ledger_complete !== false) return;
  const kinds = [...new Set(ledger_gaps.map(gap => gap?.kind ?? 'unknown'))].sort();
  try {
    process.stderr.write(
      `⚠ telemetry: events ledger INCOMPLETE — ${ledger_gaps.length} gap(s) ` +
        `[${kinds.join(', ')}]; the session facts below are reconstructed from a PARTIAL read\n`,
    );
  } catch { /* A closed hook stream must not discard the gap verdict. */ }
}

/** Raw IDs only. A shared semantic label cannot settle a mismatch. */
function eventSessionId(record) {
  return typeof record?.session_id === 'string' ? record.session_id.trim() || null : null;
}

// Keep the join key inside this module. buildBatch also uses it to filter the
// skill ledger before projecting the usage ping.
function readSessionWindow(metricsDir, {
  nativeId = null, invocations = [], attested = false, after = -Infinity, through = Infinity,
} = {}) {
  // A harness can read a different repo offline. Bind its ID only when one
  // of the target repo's ledgers witnesses it. A skill call can survive a
  // missing events archive, even one containing the session's entire run.
  const isOwn = row => eventSessionId(row) === nativeId;
  const knownId = nativeId && (attested || invocations.some(isOwn)) ? nativeId : null;
  const bounded = Number.isFinite(after) || Number.isFinite(through);
  try {
    // #1407: read ACROSS rotation boundaries. This reconstruction is the ONLY
    // source of session facts whenever `sessions.jsonl` has no usable record,
    // and its sibling window is `DAILY_FLUSH_MS` (24 h) — so a rotation between
    // a session's start and its flush silently truncated it.
    //
    // CEILING (BV-004): the reader scans the active file AND every archive.
    // With no known ID it retains all events — up to ~60 MB at the default
    // `max-size-mb: 10` / `max-backups: 5`. Measured 2026-09-20 A/B in ONE
    // process on exactly that worst case (60 MB / 6 sources / 293,994 records,
    // host loadavg 11.2): median 25.5 ms → 215.8 ms, i.e. +190 ms, which is
    // 6.4 % of this path's `POST_TIMEOUT_MS` (3000). Acceptable for a
    // once-per-flush cold read. Revisit if `max-size-mb` is raised past ~100,
    // if `max-backups` grows, or if the flush budget drops below ~1 s.
    const ledger = readEventsWithRotations(undefined, {
      // #1514: the repo's one ledger (identity unless metricsDir is in a linked worktree).
      filePath: path.join(resolveEventsLedgerRoot(metricsDir), 'events.jsonl'),
      filter: knownId ? isOwn : undefined,
    });
    const events = ledger.events;
    // A missing archive is a GAP, never an empty window (#1407 AC-3). Carried
    // on EVERY return below, including the empty ones — that is precisely where
    // a deleted archive and a quiet period are otherwise indistinguishable.
    const ledgerVerdict = { ledger_complete: ledger.complete, ledger_gaps: ledger.gaps };
    if (!Array.isArray(events) || events.length === 0) {
      return { session: {}, sessionId: knownId, source: 'absent', ...ledgerVerdict };
    }

    // Once bound, a peer's start must never fill a missing measurement.
    const boundId = knownId ?? (nativeId && events.some(isOwn) ? nativeId : null);
    let start = null;
    let startedAt = null;
    let startMs = -Infinity;
    for (const ev of events) {
      if (ev?.event !== 'orchestrator.session.started') continue;
      if (boundId && eventSessionId(ev) !== boundId) continue;
      const ts = typeof ev.started_at === 'string' && Number.isFinite(Date.parse(ev.started_at))
        ? ev.started_at : ev.timestamp;
      const ms = typeof ts === 'string' ? Date.parse(ts) : NaN;
      if (ms > after && ms <= through && ms >= startMs) {
        start = ev;
        startedAt = ts;
        startMs = ms;
      }
    }

    const sessionId = boundId ?? eventSessionId(start);
    let lastTs = null;
    let lastMs = -Infinity;
    let plan = null;
    let planMs = -Infinity;
    let undatedPlan = null;
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      if ((start || boundId) && eventSessionId(ev) !== sessionId) continue;
      const ms = typeof ev.timestamp === 'string' ? Date.parse(ev.timestamp) : NaN;
      // An undated plan cannot be placed on either side of a known close.
      if (bounded && !(ms > after && ms <= through)) continue;
      // Older ledgers without IDs can only separate sequential sessions by
      // time. A keyed plan can predate a compact/resume of the same raw ID.
      if (!sessionId && ms < startMs) continue;
      if (ms >= lastMs) {
        lastMs = ms;
        lastTs = ev.timestamp;
      }
      if (ev.event !== 'orchestrator.session.shape_resolved') continue;
      if (ms >= planMs) {
        plan = ev;
        planMs = ms;
      } else if (Number.isNaN(ms)) {
        undatedPlan ??= ev;
      }
    }

    // A later plan without a profile clears an earlier ultradeep profile.
    // Undated plans are weaker than either dated plans or a measured mode.
    const text = value => typeof value === 'string' ? value.trim() || null : null;
    const mode = text(start?.session_type) ?? text(start?.mode);
    if (!plan && !mode) plan = undatedPlan;
    const sessionType = text(plan?.session_type) ?? mode;
    const profile = text(plan?.session_profile);
    if (startedAt === null && sessionType === null && profile === null) {
      return { session: {}, sessionId, source: 'absent', ...ledgerVerdict };
    }

    const session = {};
    if (sessionType !== null) session.session_type = sessionType;
    if (profile !== null) session.session_profile = profile;
    if (startedAt !== null) session.started_at = startedAt;
    // A recorded completion outranks a last sign of activity. Neither comes
    // from the wall clock (#914 R1).
    if (startedAt !== null && Number.isFinite(through)) session.completed_at = new Date(through).toISOString();
    else if (lastTs !== null && startedAt !== null && lastMs >= startMs) session.completed_at = lastTs;

    return { session, sessionId: sessionId ?? eventSessionId(plan), source: 'derived', ...ledgerVerdict };
  } catch {
    // No verdict was ever produced — `null`, not `false`: a measurement that
    // did not happen is not a measured zero.
    return { session: {}, sessionId: knownId, source: 'absent', ledger_complete: null, ledger_gaps: [] };
  }
}

/**
 * `skill-invocations.jsonl` for the metrics dir `metricsDir` (#1722): a
 * `<root>/.orchestrator/metrics` dir resolves through {@link resolveLedgerPath}
 * for `<root>` — the main checkout's ledger when `<root>` is a linked worktree
 * that ignores it, else the dir's own — and any other dir is read as given.
 *
 * @param {string} metricsDir
 * @returns {string}
 */
function skillInvocationsPathFor(metricsDir) {
  const parent = path.dirname(metricsDir);
  if (path.basename(metricsDir) === 'metrics' && path.basename(parent) === '.orchestrator') {
    return resolveLedgerPath('.orchestrator/metrics/skill-invocations.jsonl', path.dirname(parent));
  }
  return path.join(metricsDir, 'skill-invocations.jsonl');
}

// Canonical session_id is usually a human-readable label. Skill invocations
// and events carry the harness ID instead. Older sessions sometimes used the
// raw UUID in both ledgers.
function ledgerRawId(record) {
  const raw = typeof record?.raw_session_id === 'string' ? record.raw_session_id.trim() : '';
  if (raw) return raw;
  const id = eventSessionId(record);
  return id && UUID_RE.test(id) ? id : null;
}

// A SessionEnd hook attests its own ID. An environment variable alone can
// instead belong to the caller inspecting a different project offline. In
// that case require a local witness before preferring it to this repo's
// latest session.
function selectSessionWindow(dir, sessions, invocations, { rawSessionId, env, daily, discarded }) {
  const usable = row => typeof row?.started_at === 'string' && Number.isFinite(Date.parse(row.started_at))
    && !(Array.isArray(row._backfill_incomplete_fields) && row._backfill_incomplete_fields.includes('started_at'));
  const absent = { session: {}, source: 'absent', sessionId: null, ledger_complete: null, noWindow: true };
  const fromLedger = session => ({ session, sessionId: ledgerRawId(session), source: 'ledger', ledger_complete: null });
  // Legacy completion without a start. A discarded predecessor may only
  // shorten the window, never supply a mode, profile or skill.
  function selectRecord(closed) {
    if (!closed) return absent;
    const nativeId = ledgerRawId(closed);
    // As in findRecordedSession, two native UUIDs must agree.
    const id = eventSessionId(closed);
    if (nativeId && id && UUID_RE.test(id) && UUID_RE.test(nativeId) && id !== nativeId) return absent;
    const through = Date.parse(closed.completed_at);
    const sameClose = row => row !== closed && ledgerRawId(row) === nativeId
      && Date.parse(row.completed_at) === through && (row.session_id !== closed.session_id || usable(row) !== usable(closed));
    if (nativeId && (sessions.some(sameClose) || discarded.some(sameClose))) return absent;
    if (usable(closed)) return fromLedger(closed);
    if (!nativeId) return absent;
    const previous = mostRecentSession(
      sessions.concat(discarded).filter(row => ledgerRawId(row) === nativeId && Date.parse(row.completed_at) < through),
      { completedOnly: true },
    );
    const after = previous ? Date.parse(previous.completed_at) : -Infinity;
    return { ...readSessionWindow(dir, { nativeId, attested: true, after, through }), through };
  }
  // Startup and daily catch-up can inherit the active session’s ID.
  if (daily) {
    const closed = mostRecentSession(sessions, { completedOnly: true });
    return selectRecord(closed);
  }

  const target = rawSessionId || readProcessLocalSessionIds({ env })[0];
  // SessionEnd passes null without a usable stdin UUID. Require a local
  // witness in that case. Offline inspection omits the hook ID.
  if (rawSessionId === null && !target) return absent;
  // An undated row still witnesses its owner's ID even though it cannot
  // supply the time window.
  const matching = target ? sessions.filter(row => ledgerRawId(row) === target) : [];
  const own = mostRecentSession(matching);
  if (own) {
    // Resume reuses the harness ID. Only a later start can supersede a
    // recorded completion. Late skills or teardown events alone cannot.
    const after = Date.parse(own.completed_at);
    if (Number.isFinite(after)) {
      const resumed = readSessionWindow(dir, { nativeId: target, attested: true, after });
      if (usable(resumed.session)) return resumed;
    }
    return selectRecord(own);
  }
  const latest = mostRecentSession(sessions);
  if (!target && usable(latest)) return selectRecord(latest);

  // The replacement can lack a raw ID. A previously observed close of
  // this UUID still bounds the hook's event fallback.
  const prior = target && mostRecentSession(discarded.filter(row => ledgerRawId(row) === target), { completedOnly: true });
  const derived = readSessionWindow(dir, {
    nativeId: target, invocations, attested: Boolean(rawSessionId || matching.length || prior),
    after: prior ? Date.parse(prior.completed_at) : -Infinity,
  });
  if (prior && !usable(derived.session)) return absent;
  if (target && derived.sessionId === target) return derived;
  if (rawSessionId === null) return absent;
  return usable(latest) ? selectRecord(latest) : derived;
}

/**
 * Build ONE whitelist-projected usage-ping record from the local JSONL streams.
 *
 * Reads `<metricsDir>/sessions.jsonl` (via `readCanonicalSessions`, #1186 — the
 * #1167 newest-wins-per-`session_id` / `supersedes` collapse) +
 * `<metricsDir>/skill-invocations.jsonl`. The raw hook ID, or a locally witnessed
 * environment ID, selects the matching session. Offline reads use the latest
 * canonical session. Missing ledger records fall back to matching events.
 * A known raw ID scopes skills too. Without a start, use the past 24 hours.
 *
 * anon-ID handling (persist=true, the send path): `ensureAnonId` runs on the
 * telemetry.json record; a created/rotated ID is persisted via
 * `writeTelemetryState`. With `persist=false` (the CLI `show` preview) NOTHING is
 * minted or written — an existing ID is echoed, otherwise a placeholder string is
 * shown. This preserves the lazy-ID invariant even for `show`.
 *
 * INVARIANT: `flush()` calls this ONLY after the consent gate has passed, so the
 * (persisting) anon-ID mint is never reachable under `send !== true`.
 *
 * Never throws — an internal failure returns `{ record: null, reason }`.
 *
 * @param {object} [opts]
 * @param {string|null} [opts.rawSessionId] Local SessionEnd ID. Pass null for an unidentified end, omit for offline inspection.
 * @param {boolean} [opts.daily] Use the last completed session for a startup or daily catch-up.
 * @param {string} [opts.metricsDir]       Metrics dir (default `<cwd>/.orchestrator/metrics`).
 * @param {NodeJS.ProcessEnv} [opts.env]   Env source (default process.env).
 * @param {object} [opts.ownerConfig]      Parsed owner.yaml (default: loaded here).
 * @param {{skills: Set<string>, commands: Set<string>}} [opts.roster] Roster (default: loaded by schema).
 * @param {string} [opts.now]              ISO timestamp for sent_at + rotation clock.
 * @param {string} [opts.statePath]        telemetry.json path override (test injection).
 * @param {boolean} [opts.persist=true]    Mint+persist the anon-ID (false ⇒ preview only).
 * @returns {{ record: object|null, reason?: string }}
 */
export function buildBatch({
  rawSessionId,
  daily = false,
  metricsDir,
  env = process.env,
  ownerConfig,
  roster,
  now,
  statePath,
  persist = true,
  consentState,
} = {}) {
  try {
    // `dir` stays the caller's metrics dir: STATE.md and the events fallback
    // below derive their own roots from it.
    // ledger-root: the caller's dir as given; each ledger in it resolves below
    const dir = metricsDir || path.join(process.cwd(), '.orchestrator', 'metrics');
    const nowIso = now || new Date().toISOString();

    // #1722: each ledger resolves on its own, an explicit metricsDir included
    // (the SessionEnd flush hands over the LAUNCH dir's, which is a linked
    // worktree for a session started there; deriveSessionFromEvents maps the
    // events fallback the same way) — sessions via the one-ledger root
    // (#1514/#1584), skill-invocations via skillInvocationsPathFor().
    const discarded = [];
    const sessions = readCanonicalSessions({
      filePath: path.join(resolveEventsLedgerRoot(dir), 'sessions.jsonl'),
      onDiscarded: row => discarded.push(row),
    });
    // Typed commands stay on this machine: recording them must not widen the ping.
    const invocations = readJsonlFile(skillInvocationsPathFor(dir), { skipInvalid: true })
      .filter((row) => !isTypedInvocation(row));

    const selected = selectSessionWindow(dir, sessions, invocations, { rawSessionId, env, daily, discarded });
    warnPartialReconstruction(selected);
    const { session: sessionForPing, source: sessionRecordSource, sessionId } = selected;
    const start = Date.parse(sessionForPing.started_at);
    const end = selected.through ?? (daily || sessionRecordSource === 'ledger' ? Date.parse(sessionForPing.completed_at) : NaN);
    const cutoff = (Number.isNaN(Date.parse(nowIso)) ? Date.now() : Date.parse(nowIso)) - DAILY_FLUSH_MS;
    const windowStart = Number.isNaN(start) ? cutoff : start;
    const noWindow = selected.noWindow || (Number.isNaN(start) && (daily || Number.isFinite(selected.through)));
    const windowInvocations = noWindow ? [] : invocations.filter((rec) => {
      // Older records may only name a session label. Keep matching labels
      // and unkeyed calls in that window, never a different session's ID.
      const id = eventSessionId(rec);
      if (sessionId ? id !== sessionId : id && id !== sessionForPing.session_id) return false;
      const t = Date.parse(rec?.timestamp);
      return t >= windowStart && (Number.isNaN(end) || t <= end);
    });

    const cfg = ownerConfig ?? loadOwnerConfig().config;

    const ping = buildUsagePing({
      sessionRecord: sessionForPing,
      skillInvocations: windowInvocations,
      ownerConfig: cfg,
      env,
      now: nowIso,
      roster,
      consentState,
      sessionRecordSource,
      // Both backfill and direct event reconstruction own the type/profile
      // pair. Even a matching STATE.md can still describe a superseded plan.
      sessionProfile: !daily && sessionRecordSource === 'ledger' && sessionId
        && !sessionForPing._backfill_source && !sessionForPing.session_profile
        ? readSessionProfileForMetricsDir(dir, sessionId, sessionForPing) : null,
      ledgerComplete: selected.ledger_complete,
    });

    // Ingest rejects the entire batch for an unavailable version. Keep the
    // backlog intact until the installation is repaired. Preview stays usable.
    if (persist && ping.plugin_version === 'unknown') {
      return { record: null, reason: 'build-error: unavailable plugin version' };
    }

    const target = statePath || TELEMETRY_JSON_PATH;
    const { record: stateRecord } = readTelemetryState({ path: target });

    if (persist) {
      const { record: nextState, anon_id, created, rotated } = ensureAnonId(stateRecord, { now: nowIso });
      if (created || rotated) {
        writeTelemetryState(nextState, { path: target });
      }
      ping.anon_id = anon_id;
    } else {
      ping.anon_id =
        typeof stateRecord.anon_id === 'string' && stateRecord.anon_id.trim() !== ''
          ? stateRecord.anon_id
          : '(generated on first send)';
    }

    return { record: projectUsagePing(ping) };
  } catch (err) {
    return { record: null, reason: `build-error: ${err?.message ?? String(err)}` };
  }
}

// ---------------------------------------------------------------------------
// Transport-boundary normalisation (the queue is not a trusted producer)
// ---------------------------------------------------------------------------

/**
 * THE BUG THIS EXISTS FOR: a record written to the offline queue by an OLDER
 * client — one built before `session_profile` was whitelisted — carries whatever
 * `session-profile` that host's STATE.md held, e.g. a private repo name. `flush`
 * forwarded queued batches to the sender VERBATIM, so the builder-side whitelist
 * (`normalizeSessionProfile`, applied in `buildUsagePing`) was bypassed for every
 * record that had ever been queued. Two consequences, both live:
 *
 *   (a) PRIVACY — the private string reaches the wire on every later flush.
 *   (b) POISON QUEUE — the ingest server validates a batch ALL-OR-NOTHING, so
 *       the unknown profile 400s the whole batch; the new record is queued and
 *       the queue grows 1 → 2 → 3 … and never drains again.
 *
 * The fix is a boundary invariant, not a one-off patch: **a queued record can
 * never carry what a freshly built one cannot.** Recheck the fields, session
 * profile and names against the installed roster without moving names between
 * skills and commands. An older installation may have used a different roster.
 *
 * @param {unknown} batch A record as read back from the offline queue.
 * @param {{skills: Set<string>, commands: Set<string>}} [roster] Current installation.
 * @returns {object} The projected + normalised record safe to hand to the sender.
 */
export function sanitizeQueuedRecord(batch, roster = loadRoster()) {
  const record = projectUsagePing(batch);
  if ('session_profile' in record) {
    const profile = normalizeSessionProfile(record.session_profile);
    if (profile === null) delete record.session_profile;
    else record.session_profile = profile;
  }
  for (const key of ['skills', 'commands']) {
    if (record.record_kind === 'usage-ping' && record.schema_version === 1 && Array.isArray(record[key])) {
      record[key] = filterRosterNames(record[key], roster[key]);
    } else delete record[key];
  }
  return record;
}

/**
 * Does this send failure mean "the server refused this PAYLOAD" (evict) rather
 * than "the send did not get through" (re-queue)?
 *
 * `defaultSender` attaches `err.status`; an injected sender that throws a bare
 * Error carries no status and therefore always routes to the re-queue branch —
 * the pre-existing behaviour, unchanged.
 *
 * Only 400 (schema) and 422 (semantic) count. 408/429 and every 5xx are
 * transport-class and MUST re-queue: a rate-limited batch is not a bad batch.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
function isSchemaRejection(err) {
  const status = Number(err?.status);
  return status === 400 || status === 422;
}

// ---------------------------------------------------------------------------
// Flush
// ---------------------------------------------------------------------------

/**
 * Attempt to flush telemetry: gate on consent, build the batch, drain the
 * offline queue together with the new record in ONE send, and empty the queue on
 * success. Never throws, never blocks beyond `timeoutMs`.
 *
 * @param {object} [opts]
 * @param {NodeJS.ProcessEnv} [opts.env]   Env source (default process.env).
 * @param {number} [opts.timeoutMs]        POST timeout (default POST_TIMEOUT_MS).
 * @param {(batches: object[]) => Promise<void>} [opts.sender] Injected sender (default: network POST).
 * @param {string|null} [opts.rawSessionId] Local SessionEnd ID. Pass null for an unidentified end, omit for offline inspection.
 * @param {boolean} [opts.daily] Use the last completed session for a startup or daily catch-up.
 * @param {string} [opts.metricsDir]       Metrics dir override.
 * @param {string} [opts.statePath]        telemetry.json path override.
 * @param {string} [opts.queuePath]        queue path override.
 * @param {string} [opts.now]              ISO timestamp (sent_at, last_flush_at, rotation clock).
 * @param {object} [opts.ownerConfig]      Parsed owner.yaml (default: loaded here). Inject to
 *                                         isolate a test from the host's real owner.yaml fleet flag.
 * `reason` values: `gated` (consent), `non-interactive` (CI or SDK entrypoint),
 * `unverified-harness` (foreign harness marker or missing entrypoint),
 * `sandbox:*` (the sandbox guard refused — no network, no queue mutation, no
 * anon-ID mint), `debug`, `queued`, `sent`,
 * `rejected-evicted` (the server refused the payload with 400/422 — the batch is
 * dropped instead of re-queued forever), `no-record`, `build-error: …`.
 *
 * @returns {Promise<{ sent: boolean, queued: boolean, state: string, reason: string }>}
 */
export async function flush({
  env = process.env,
  timeoutMs = POST_TIMEOUT_MS,
  sender,
  rawSessionId,
  daily = false,
  metricsDir,
  statePath,
  queuePath,
  now,
  ownerConfig,
} = {}) {
  // Resolve owner.yaml once (injectable for hermetic tests). loadOwnerConfig reads the host's
  // real owner.yaml — a test asserting "consent absent" MUST inject {} or a real fleet flag
  // (telemetry.enabled: true) legitimately flips send=true.
  const cfg = ownerConfig ?? loadOwnerConfig().config;

  // OUTERMOST SEAM — the consent gate is the FIRST statement. When send !== true
  // nothing below (no fetch, no queue write, no anon-ID mint) is reachable.
  const consent = resolveConsent({
    env,
    ownerConfig: cfg,
    state: readTelemetryState({ path: statePath }).record,
    interactive: false,
  });
  if (consent.send !== true) {
    return { sent: false, queued: false, state: consent.state, reason: 'gated' };
  }

  const blocked = telemetrySendBlockReason(env);
  if (blocked) {
    return { sent: false, queued: false, state: consent.state, reason: blocked };
  }

  // SANDBOX GUARD — runs strictly between the consent gate and buildBatch, so a
  // refused send performs no network call, no queue write and no anon-ID mint.
  // See detectSandbox for the six production pings this exists to prevent.
  const sandbox = detectSandbox({ env, statePath });
  if (sandbox.sandbox) {
    return { sent: false, queued: false, state: consent.state, reason: sandbox.reason };
  }

  const nowIso = now || new Date().toISOString();

  // Build the batch (this lazily mints + persists the anon-ID — only reachable
  // here, i.e. strictly after the gate).
  const roster = loadRoster();
  const { record, reason } = buildBatch({
    roster,
    rawSessionId,
    daily,
    metricsDir,
    env,
    ownerConfig: cfg,
    statePath,
    now: nowIso,
    // The RESOLVED consent state is what `fleet` is derived from now — not a raw
    // owner.yaml read. See buildUsagePing's fleet block (d8 root cause a).
    consentState: consent.state,
  });
  if (!record) {
    return { sent: false, queued: false, state: consent.state, reason: reason || 'no-record' };
  }

  // Debug seam: print the exact payload, send nothing.
  if (env?.SO_TELEMETRY_DEBUG === '1') {
    process.stderr.write(`${JSON.stringify(record)}\n`);
    return { sent: false, queued: false, state: consent.state, reason: 'debug' };
  }

  // Drain the existing queue together with the new record in ONE send. Every
  // queued record is re-normalised at this boundary — see sanitizeQueuedRecord
  // for the privacy + poison-queue defect that made this necessary.
  const queuedBatches = peekAll({ path: queuePath })
    .map((entry) => sanitizeQueuedRecord(entry.batch, roster))
    // Older builds queued 'unknown' or unchecked manifest strings. Keep the
    // original version or omit the v1 ping. Never relabel a historical record.
    .filter((ping) => ping.record_kind !== 'usage-ping' || ping.schema_version !== 1 || isUsagePingVersion(ping.plugin_version));
  const batches = [...queuedBatches, record];

  const send = typeof sender === 'function' ? sender : defaultSender({ env, timeoutMs });

  try {
    await send(batches);
  } catch (err) {
    if (isSchemaRejection(err)) {
      // The server refused the PAYLOAD. Re-queueing would replay the identical
      // batch forever, which is the poison-queue class itself. Drop it.
      //
      // Named ceiling (BV-004): the ingest API validates a batch all-or-nothing
      // and returns no per-record index, so the rejected record cannot be
      // identified — the only bounded choice is to evict the WHOLE batch (the
      // queued records AND the new one). Revisit if the server ever reports
      // which entries failed; then evict only those.
      clear({ path: queuePath });
      return { sent: false, queued: false, state: consent.state, reason: 'rejected-evicted' };
    }
    // Transport failure → only the NEW record joins the queue (queued batches
    // remain in place since the queue was not cleared).
    enqueue(record, { path: queuePath, now: nowIso });
    return { sent: false, queued: true, state: consent.state, reason: 'queued' };
  }

  // 2xx → empty the queue and stamp last_flush_at (preserving the anon-ID that
  // buildBatch may have just persisted).
  clear({ path: queuePath });
  const { record: freshState } = readTelemetryState({ path: statePath });
  writeTelemetryState({ ...freshState, last_flush_at: nowIso }, { path: statePath });

  return { sent: true, queued: false, state: consent.state, reason: 'sent' };
}

// ---------------------------------------------------------------------------
// Daily-fallback predicate
// ---------------------------------------------------------------------------

/**
 * Whether a daily-fallback flush is due. Two independent ways to be due, both
 * requiring that more than 24h have passed since the last successful flush
 * (never-flushed counts as infinitely stale):
 *
 *   (a) RETRY — the offline queue is non-empty: earlier sends failed and the
 *       backlog deserves another attempt.
 *   (b) CATCH-UP — the queue is empty, but `<metricsDir>/sessions.jsonl` ends on
 *       a record whose `completed_at` is NEWER than `last_flush_at`: a session
 *       closed since the last successful send and produced no ping.
 *
 * (b) is the reason this predicate exists at all. While it was queue-only, the
 * "daily fallback" could ONLY re-send what had already failed to send — it could
 * never originate a ping. Measured 2026-08-23 (#1138): 588 session closes across
 * 13 repos produced 82 ingest records (~14%), because the ONE writer of the
 * queue is a failed `flush()`, and a `flush()` that never runs never fails.
 *
 * Cheap in the common case: the staleness gate is checked FIRST (one small
 * telemetry.json read), so a host that flushed within the last 24h returns
 * before touching either the queue or the session ledger.
 *
 * Never throws.
 *
 * @param {object} [opts]
 * @param {string} [opts.statePath]  telemetry.json path override.
 * @param {string} [opts.queuePath]  queue path override.
 * @param {string} [opts.metricsDir] Metrics dir for the (b) catch-up probe
 *                                   (default `<cwd>/.orchestrator/metrics`).
 * @param {number} [opts.now]        Reference time in epoch-ms (default Date.now()).
 * @returns {boolean}
 */
export function shouldDailyFlush({ statePath, queuePath, metricsDir, now = Date.now() } = {}) {
  try {
    // Staleness gate — shared by BOTH disjuncts, so it runs first and short-
    // circuits the two file probes below on every fresh host.
    const { record } = readTelemetryState({ path: statePath });
    const raw = record?.last_flush_at;
    const lastMs = typeof raw === 'string' && !Number.isNaN(Date.parse(raw)) ? Date.parse(raw) : 0;
    if (now - lastMs <= DAILY_FLUSH_MS) return false;

    // (a) Retry an existing backlog.
    const { count } = queueStats({ path: queuePath });
    if (count > 0) return true;

    // (b) Catch-up: a session completed after the last successful flush.
    //     Reuses buildBatch's reader (#1186: readCanonicalSessions +
    //     mostRecentSession) — same file, same #1167 dedupe, no second parser.
    //
    //     Deliberate simplification (named ceiling): this parses the WHOLE
    //     sessions.jsonl to look at its last record. At the observed ledger size
    //     (271 records / 292 KB in this repo, 2026-08-23) that is sub-millisecond
    //     and it only runs once the 24h gate above has already passed. Revisit
    //     with a tail-read if any repo's sessions.jsonl passes ~10 MB.
    const dir = metricsDir || path.join(resolveEventsLedgerRoot(process.cwd()), '.orchestrator', 'metrics');
    const sessions = readCanonicalSessions({ filePath: path.join(dir, 'sessions.jsonl') });
    const last = mostRecentSession(sessions, { completedOnly: true });
    const completedMs = Date.parse(last?.completed_at);
    return !Number.isNaN(completedMs) && completedMs > lastMs;
  } catch {
    return false;
  }
}
