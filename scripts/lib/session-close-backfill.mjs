/**
 * session-close-backfill.mjs — SessionEnd close-through backfill (Epic #724 C1).
 *
 * Fleet-wide only ~27% of started sessions ever reach a /close (this repo: 137
 * distinct `orchestrator.session.started` events vs 36 sessions.jsonl records).
 * When a session terminates without running /close, no session record is ever
 * written — the work is invisible to every downstream sessions.jsonl consumer.
 *
 * This module reconstructs a MINIMAL `status: 'abandoned'` stub from the
 * `.orchestrator/metrics/events.jsonl` breadcrumbs the lifecycle hooks already
 * emit, and appends it through the SAME validate + round-trip + append path the
 * normal writer (`scripts/emit-session.mjs`) uses. It is invoked best-effort
 * from `hooks/on-session-end.mjs` and by the one-time historical migration CLI
 * `scripts/backfill-abandoned-sessions.mjs`.
 *
 * A second, sibling export — `backfillCompletedFromStateMd` — closes a
 * different gap (#429): `skills/close/SKILL.md`'s Pre-Check treats STATE.md
 * `status: completed` as proof the session-end writer already ran and refuses
 * to invoke it again. When that status was set by hand (or by any path that
 * never reached Phase 3.7), no sessions.jsonl record is EVER written — the
 * Pre-Check keeps blocking the only thing that would normally create one.
 * `backfillCompletedFromStateMd` reads STATE.md directly, and when its status
 * is `completed` with no matching sessions.jsonl record, backfills one tagged
 * `status: 'completed'` + `_backfill_source: 'state-md-completed'` (never
 * `'abandoned'` — the session itself claims to have finished normally).
 *
 * ── ID BRIDGE ────────────────────────────────────────────────────────────────
 *   Legacy sessions.jsonl records are keyed by semantic ids; native records
 *   use the harness UUID with a separate `semantic_session_id` label.
 *   events.jsonl carries the harness UUID on `session.started` / `stop` / `ended`.
 *   The bridge is the `orchestrator.session.lock.acquired` event, which is the
 *   only record carrying BOTH `session_id` (UUID) and `semantic_session_id`.
 *   Only ~1/3 of sessions ever emit a lock.acquired, so when the bridge is
 *   missing we fall back to a synthetic id + `_synthetic_session_id: true`.
 *
 * ── SAFETY POSTURE ──────────────────────────────────────────────────────────
 *   - No-throw: every path returns a structured `{ action, ... }` result; the
 *     hook must never be pushed past its teardown timeout by an exception.
 *   - Dedupe: never double-write a session already present in sessions.jsonl.
 *   - Supersede (#1068 AC3/AC4): the ONE exception to that dedupe — an
 *     authoritative `state-md-completed` record may be appended for an identity
 *     whose only entry is a backfilled `abandoned` STUB, carrying
 *     `supersedes: <stub id>`. Append-only: the stub is kept verbatim and
 *     readers take the NEWEST record for an id as the canonical one.
 *   - Liveness guard: never backfill over a FOREIGN live session.lock (PSA).
 *   - TOCTOU marker: an atomic `openSync(..., 'wx')` claim file keyed by the
 *     final id serialises concurrent backfill attempts (mirrors the
 *     on-session-start registry-slot claim, #587).
 *   - dryRun: computes + validates the stub without touching disk (used by the
 *     migration CLI's `--dry-run` default).
 *
 * Plain Node ESM. Named exports. DI-friendly via `deps` (mirrors enumerate.mjs).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { appendJsonl as defaultAppendJsonl } from './common.mjs';
import { parseSessionId } from './session-id.mjs';
import { readLock as defaultReadLock, isLockLive as defaultIsLockLive, DEFAULT_TTL_HOURS } from './session-lock.mjs';
import { validateSession as defaultValidateSession } from './session-schema/validator.mjs';
import { serializeSessionLineChecked as defaultSerialize } from './session-schema.mjs';
import { resolveStateMdPath as defaultResolveStateMdPath } from './state-md/frontmatter-mutators.mjs';
import { parseStateMd as defaultParseStateMd } from './state-md/yaml-parser.mjs';
import { canonicalizeSessions } from './sessions-canonical.mjs';
import { measureDelegatedBreadth } from './session-breadth.mjs';
import { explainEventsLedgerRoot, resolveEventsLedgerRoot } from './platform.mjs';
// Already in the hook import set (`emitEvent` lives there): the rotation-aware
// reader adds no new file to the SessionStart/SessionEnd hook graph.
import { eventsFilePath, scanEventsBackwards } from './events.mjs'; // eventsFilePath: #1514, the repo's one ledger
// Leaf constants module (no imports of its own) and ALREADY in the hook import
// set via session-schema/validator.mjs — importing it here adds no new file to
// the SessionStart/SessionEnd hook graph. The profile enum must not be
// re-literalled: `VALID_SESSION_PROFILES` is its SSOT (GitLab #1252).
import { VALID_SESSION_PROFILES } from './session-schema/constants.mjs';
// #1835: leaf module, stdlib only — counts what a stub did, decides when that counts as measured.
import { emptyWorkCounts, countWorkEvent, addSkillCalls, workEvidenceFor, isNoRunEvidence, NO_RUN_ACTION, SO_RUN_EVENT, SO_RUN_SKILLS, SKILL_HOOK_PLATFORMS } from './session-schema/work-evidence.mjs';
// #1835 MITTEL-A: a Skill tool call writes no event, only a skill-invocations row.
import { DEFAULT_SKILL_INVOCATIONS_PATH, isTypedInvocation } from './skill-invocations-schema.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * The three real session MODES — deliberately NOT the schema's VALID_SESSION_TYPES,
 * which since GitLab #1234 also carries `unknown`. This set answers a narrower
 * question: "is `gathered.mode` a MEASUREMENT?". `unknown` must never pass it, or
 * an events record carrying `mode: 'unknown'` would be recorded as a measured type
 * (`_session_type_inferred` absent) when it is the opposite.
 */
const MEASURED_SESSION_MODES = new Set(['feature', 'deep', 'housekeeping']);

/**
 * The first candidate that is a measured session mode, else null.
 * @param {...unknown} candidates  in order of precedence
 * @returns {string|null}
 */
export function firstMeasuredMode(...candidates) {
  return candidates.find((mode) => MEASURED_SESSION_MODES.has(mode)) ?? null;
}

/**
 * session_type written when nothing in events.jsonl measured the mode
 * (GitLab #1234). Always paired with `_session_type_inferred` + `_synthetic`.
 */
const UNMEASURED_SESSION_TYPE = 'unknown';

const EVENT_STARTED = 'orchestrator.session.started';
const EVENT_LOCK_ACQUIRED = 'orchestrator.session.lock.acquired';
/**
 * `orchestrator.session.shape_resolved` (`scripts/lib/session-shape.mjs`) — the
 * ONLY event emitted AFTER the operator picked a mode, so it is the only
 * measurement of what this session actually was. `lock.acquired.mode` fires at
 * SessionStart, BEFORE `/session <type>` is typed, which is why nearly every
 * abandoned stub carried `_session_type_inferred: true`; and no other event
 * carries `session_profile` at all, so an abandoned ultradeep run was
 * indistinguishable from an abandoned deep one.
 */
const EVENT_SHAPE_RESOLVED = SO_RUN_EVENT;
/**
 * `orchestrator.fleet.checkin` (`scripts/fleet-checkin.mjs`): the `modus` a
 * lead-guided session declared (#2432). Such a session often never resolves a
 * shape, and its lock carries only the provisional mode `session`. Measured
 * 2026-12-25 over the event ledgers of one host: where a session had both a
 * check-in type and a shape, they agreed in 125 of 125.
 */
const EVENT_FLEET_CHECKIN = 'orchestrator.fleet.checkin';
// Both names for one generation (GitLab #1234): `hooks/on-stop.mjs` now emits
// `orchestrator.turn.stopped` as the canonical name and keeps the legacy
// `orchestrator.session.stopped` (with `deprecated: true`) beside it until
// 2027-03-06. A terminal-event probe must accept EITHER, or every session that
// closes after the legacy name is dropped silently loses its attested end and
// falls back to the flagged `lastEventMs` estimate.
const EVENT_STOPPED = 'orchestrator.session.stopped';
const EVENT_TURN_STOPPED = 'orchestrator.turn.stopped';
const EVENT_ENDED = 'orchestrator.session.ended';

const SESSIONS_REL = ['.orchestrator', 'metrics', 'sessions.jsonl'];
const BACKFILL_LOG_REL = ['.orchestrator', 'metrics', 'session-close-backfill.log'];

/**
 * Which outcomes reach the side-log (#1513). Only EVENTS — `backfilled`,
 * `would-backfill`, `error` and any other non-skip action — are written; every
 * `skipped-*` outcome is the steady state of a session close and stays out.
 * Measured in the Meta-Vault 2026-10-03: 5.786 lines / 723 KB, 86 %
 * `skipped-already-recorded`, one commit-worthy diff per close. The skips lose
 * nothing: on-session-end emits every outcome, skips included, as a queryable
 * event (#1068 AC2), and an injected `log` callback still receives them all.
 *
 * @param {unknown} action
 * @returns {boolean}
 */
export function isLoggedBackfillAction(action) {
  return typeof action === 'string' && !action.startsWith('skipped-');
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A skip outcome when `repoRoot` sits in a LINKED worktree with no main
 * checkout to map the ledger to (`git init --separate-git-dir`, a bare repo's
 * worktree, stale worktree metadata): the resolver falls back to the worktree
 * itself, and this writer would append into ITS `sessions.jsonl` again — the
 * #1660 incident class. Says so on stderr in one line (#1666). `undefined`
 * otherwise: write as before. The skip is a `skipped-*` action, so the
 * breadcrumb log stays out of the worktree too.
 *
 * @param {string} repoRoot
 * @returns {{ action: string, reason: string } | undefined}
 */
function unresolvedLedgerSkip(repoRoot) {
  const { resolved, reason } = explainEventsLedgerRoot(repoRoot);
  if (resolved) return undefined;
  process.stderr.write(`session-close-backfill: skipped, sessions ledger not written into the worktree: ${reason}\n`);
  return { action: 'skipped-ledger-root-unresolved', reason };
}

/**
 * True when `s` is an RFC 9562 UUID session id (any version 1-8, variant `10xx`).
 *
 * Delegates to `parseSessionId()` so the repo has exactly ONE UUID contract
 * (`UUID_RE` in `scripts/lib/session-id.mjs`). This module previously carried a
 * private, LOOSER copy that constrained neither the version nor the variant
 * nibble, so a 36-char lookalike such as
 * `xxxxxxxx-xxxx-0xxx-cxxx-xxxxxxxxxxxx` was classified as a harness UUID here
 * while `hooks/on-session-start.mjs` — which gates on `parseSessionId()` —
 * rejected it. The disagreement is exactly the ID-bridge this module depends
 * on: a value the writer refused to use as a raw id was still treated here as
 * one, sending the record down the UUID branch (lock-bridge + synthetic-id
 * mint) instead of the semantic branch.
 */
export function isUuid(s) {
  return parseSessionId(s)?.format === 'uuid';
}

/**
 * Filesystem-safe marker filename for an arbitrary session id. Exported for the
 * `/close`-without-plan writer (#1762), which claims the SAME marker so the two
 * writers can never record one session twice.
 */
export function markerName(id) {
  const cleaned = String(id).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  return `.backfilled-${cleaned}.marker`;
}

/**
 * Give a TOCTOU marker back after the ledger append failed (#1609): a marker
 * without its record would keep the candidate from ever being backfilled.
 * Best-effort — a failed unlink leaves the old behaviour, never throws.
 */
function releaseMarker(markerPath) {
  try {
    fs.unlinkSync(markerPath);
  } catch {
    /* best-effort */
  }
}

/**
 * Read a JSONL file into an array of parsed objects. Missing file (ENOENT) →
 * [] silently; an unreadable one (EACCES/EISDIR/…) → [] with a stderr WARN
 * (#1210 — ENOENT and other read failures are different facts, same split as
 * `sessions-canonical.mjs` `readCanonicalSessions`). Each malformed line is
 * skipped rather than aborting the whole read. Never throws.
 */
function readJsonlSafe(readFileSync, filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      process.stderr.write(
        `⚠ readJsonlSafe: cannot read ${filePath} ` +
          `(${err?.code ?? '?'}: ${err?.message ?? String(err)}) — ` +
          'treating as EMPTY, counts below are floors\n',
      );
    }
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      // A parsed `null`/array/scalar line is valid JSON but no record: kept, it
      // made every `ev.event` read throw and the backfill return `error`.
      if (isPlainRecord(parsed)) out.push(parsed);
    } catch {
      /* skip malformed line */
    }
  }
  return out;
}

/** True for a non-null, non-array object — the only shape a ledger record has. */
function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Normalise any parseable timestamp to canonical ISO-8601 UTC ms form. */
function canonicalIso(value, fallbackMs) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  const fb = Number.isFinite(fallbackMs) ? fallbackMs : Date.now();
  return new Date(fb).toISOString();
}

/**
 * Walk events.jsonl and gather everything known about one session, bridging
 * UUID ↔ semantic id via lock.acquired. Returns provenance used to synthesize
 * the record (never throws).
 *
 * @param {Array<object>} events
 * @param {{ sessionId: string|null, semanticSessionId: string|null }} ids
 */
function collectSessionEvents(events, { sessionId, semanticSessionId }) {
  const uuids = new Set();
  const nativeId = isUuid(sessionId) ? sessionId : null;
  if (nativeId) uuids.add(nativeId);

  let mode = null;
  let checkinMode = null;
  let semanticFromLock = null;
  // #1167 — the SECOND semantic bridge. `orchestrator.session.ended` carries
  // `semantic_session_id` alongside the raw UUID since #1068 AC1, but nothing
  // read it: a session that LOST the lock-acquire race emits no lock.acquired,
  // so the lock bridge above resolved null and the caller fell through to the
  // synthetic-id mint — writing a SECOND `abandoned` stub for a session the
  // SessionEnd hook had already recorded under its semantic id. Measured
  // 2026-09-02 @ c3ab480: 8 such duplicate pairs in sessions.jsonl.
  let semanticFromEvents = null;
  // Plan-time shape measurement (see EVENT_SHAPE_RESOLVED). Latest wins — a
  // session may re-resolve its shape, and the last resolution is the one it ran.
  // "Latest" is only decidable for a record that CARRIES a parseable timestamp:
  // an undated one has no place in the order, so it may never displace a dated
  // reading (the earlier `Number.isNaN(ts) => ordered` inverted exactly that and
  // let an undated record win over a later, well-dated one).
  let shapeSessionType = null;
  let shapeSessionProfile = null;
  let shapeTs = null;
  // True while the readings above come from an UNDATED record — kept only for
  // lack of a dated one, and surfaced so the caller can mark it low-confidence.
  let shapeUndated = false;
  // #1975: any matched shape_resolved — the mark of an SO run, dated or not.
  let soRunSeen = false;

  // First pass — bridge the UUID set + carry mode + semantic id. lock.acquired
  // is the original bridge; session.ended is the #1167 addition;
  // shape_resolved is the plan-time type/profile measurement.
  for (const ev of events) {
    const isLock = ev.event === EVENT_LOCK_ACQUIRED;
    const isEnded = ev.event === EVENT_ENDED && typeof ev.semantic_session_id === 'string';
    const isShape = ev.event === EVENT_SHAPE_RESOLVED;
    const isCheckin = ev.event === EVENT_FLEET_CHECKIN;
    if (!isLock && !isEnded && !isShape && !isCheckin) continue;
    const matchesUuid = nativeId && ev.session_id === nativeId;
    // A label can be reused. Once a native UUID is known, a same-label event
    // from another UUID must not expand the session whose work we recover.
    const matchesSemantic = !nativeId && (
      (semanticSessionId && ev.semantic_session_id === semanticSessionId) ||
      (sessionId && ev.semantic_session_id === sessionId)
    );
    if (!matchesUuid && !matchesSemantic) continue;
    if (typeof ev.session_id === 'string') uuids.add(ev.session_id);
    if (isLock) {
      if (typeof ev.mode === 'string') mode = ev.mode;
      if (typeof ev.semantic_session_id === 'string') semanticFromLock = ev.semantic_session_id;
    } else if (isEnded) {
      semanticFromEvents = ev.semantic_session_id;
    } else if (isCheckin) {
      // Latest wins; a free-text `modus` never displaces a real type.
      checkinMode = firstMeasuredMode(ev.modus, checkinMode);
    }
    if (isShape) {
      soRunSeen = true;
      const ts = typeof ev.timestamp === 'string' ? Date.parse(ev.timestamp) : NaN;
      if (!Number.isNaN(ts)) {
        // Dated record: ordinary latest-wins.
        if (shapeTs === null || ts >= shapeTs) {
          // A plan replaces both readings. The emitter omits the profile
          // when a session switches from ultradeep to an ordinary plan.
          shapeUndated = false;
          shapeTs = ts;
          shapeSessionType = typeof ev.session_type === 'string' ? ev.session_type : null;
          shapeSessionProfile = typeof ev.session_profile === 'string' ? ev.session_profile : null;
        }
      } else if (shapeTs === null && !shapeUndated) {
        // Undated record: usable only while NO dated record has been seen, and
        // never as a tie-breaker between two of them.
        const hasType = typeof ev.session_type === 'string';
        const hasProfile = typeof ev.session_profile === 'string';
        if (hasType) shapeSessionType = ev.session_type;
        if (hasProfile) shapeSessionProfile = ev.session_profile;
        if (hasType || hasProfile) shapeUndated = true;
      }
    }
  }

  // Second pass — started + terminal timestamps from every matched UUID.
  let startedAt = null;
  let branch = null;
  let project = null;
  let lastTerminalMs = null;
  let earliestMs = null;
  // lastEventMs (#731): max timestamp over ALL matched events (not just the
  // terminal STOPPED/ENDED subset lastTerminalMs tracks) — the dead-by-age
  // relaxation needs "when did we last hear from this candidate at all",
  // since a session that never emitted a terminal event is exactly the
  // abandoned case this module exists to reconstruct.
  let lastEventMs = null;
  // #1835: the platform of session.started and the work-event counts, read from
  // the same matched events the record is built from (no extra pass).
  // `firstStartSource` is the `native_source` of the FIRST matched start: Claude
  // Code writes another `session.started` with the same raw id on compact/resume,
  // and the hook path stops reading at the active file once any start is there —
  // a non-fresh first start means the session's beginning may sit unread in an
  // archive, so the evidence is omitted rather than read as `empty`.
  let platform = null;
  let firstStartSource;
  const workCounts = emptyWorkCounts();

  for (const ev of events) {
    if (typeof ev.session_id !== 'string' || !uuids.has(ev.session_id)) continue;
    countWorkEvent(workCounts, ev.event);
    const ts = typeof ev.timestamp === 'string' ? Date.parse(ev.timestamp) : NaN;
    if (!Number.isNaN(ts)) {
      earliestMs = earliestMs === null ? ts : Math.min(earliestMs, ts);
      lastEventMs = lastEventMs === null ? ts : Math.max(lastEventMs, ts);
    }

    if (ev.event === EVENT_STARTED) {
      if (typeof ev.timestamp === 'string') startedAt = ev.timestamp;
      if (typeof ev.branch === 'string' && ev.branch.length > 0) branch = ev.branch;
      if (typeof ev.project === 'string') project = ev.project;
      if (typeof ev.platform === 'string' && ev.platform.length > 0) platform = ev.platform;
      if (firstStartSource === undefined) {
        firstStartSource = typeof ev.native_source === 'string' ? ev.native_source : null;
      }
    } else if (ev.event === EVENT_STOPPED || ev.event === EVENT_TURN_STOPPED || ev.event === EVENT_ENDED) {
      if (!Number.isNaN(ts)) {
        lastTerminalMs = lastTerminalMs === null ? ts : Math.max(lastTerminalMs, ts);
      }
      if (typeof ev.branch === 'string' && ev.branch.length > 0 && !branch) branch = ev.branch;
    }
  }

  return {
    uuids,
    mode,
    checkinMode,
    shapeSessionType,
    shapeSessionProfile,
    shapeUndated,
    soRunSeen,
    semanticFromLock,
    semanticFromEvents,
    startedAt,
    branch,
    project,
    lastTerminalMs,
    earliestMs,
    lastEventMs,
    platform,
    workCounts,
    firstStartSource: firstStartSource ?? null,
  };
}

/**
 * Events-ledger window for the #1401 census (`events-retention-banner.mjs`):
 * `null` — {@link gatherSessionEvents} reads back as far as a candidate's own
 * `session.started`, however old, so no day count bounds it. A cut history
 * leaves the candidate's oldest events unread: its record then lists
 * `started_at` among `_backfill_incomplete_fields` — the same answer as before
 * this reader existed, never a guessed time.
 */
export const REQUIRED_EVENTS_WINDOW_DAYS = null;

/**
 * Every record of the ledger — rotated archives included — whose raw line
 * contains `id`, oldest first. A backward scan in the existing rotation-aware
 * reader (`scanEventsBackwards`), reversed: one scan's order is global, so the
 * file order {@link collectSessionEvents} depends on survives.
 *
 * @param {string} eventsPath
 * @param {string} id
 * @param {number|null} deadlineMs — deadline in ms on `clock`; `null` = unbounded
 * @param {() => number} clock — same clock that set the deadline
 * @returns {{records: Array<object>, lostFields: string[]}|null} `null` when the
 *   deadline had passed before the scan or cut it short, or a recoverable cut
 *   lies in the session's window — a partial history is never handed on as a
 *   whole one. `lostFields` names the record fields a PERMANENTLY pruned archive
 *   inside the window may have changed (see {@link windowGapVerdict}).
 */
function recordsMentioning(eventsPath, id, deadlineMs, clock) {
  let budgetMs;
  if (deadlineMs !== null) {
    budgetMs = deadlineMs - clock();
    if (!(budgetMs > 0)) return null;
  }
  const newestFirst = [];
  const { truncated, unreadable, gaps } = scanEventsBackwards({
    filePath: eventsPath,
    filter: id,
    budgetMs,
    onRecord: (record) => {
      // Same guard as readJsonlSafe: a `null` line must not abort the history read.
      if (isPlainRecord(record)) newestFirst.push(record);
      return false;
    },
  });
  // #1505.5b: a source the walk could not read cut the history exactly like a
  // deadline does — its records are simply absent — so it defers the candidate
  // the same way. Ceiling (BV-004): a PERMANENTLY unreadable archive defers its
  // candidates on every run (`skipped-history-unread`, visible, never a record
  // dated NOW).
  if (truncated || (Array.isArray(unreadable) && unreadable.length > 0)) return null;
  const verdict = windowGapVerdict(gaps, newestFirst);
  if (verdict.defer) return null;
  return { records: newestFirst.reverse(), lostFields: verdict.lostFields };
}

/**
 * What a pruned/unindexed archive (`gaps` of {@link scanEventsBackwards}) means
 * for the session whose found records are `records` (#1512).
 *
 * The walk reports every gap of the WHOLE ledger, mostly far older than the
 * candidate; deferring on any of them would skip the candidate forever. So a
 * gap counts only when its `[first_ts, last_ts]` intersects the session's
 * window `[earliest, latest]` timestamp of the records the walk found.
 *
 * A counted gap's KIND then decides. `unindexed-archive` — the file still sits
 * in `_archive/` under a name the walk does not index — can resolve (a rename
 * puts it back), so it DEFERS (`skipped-history-unread`). `missing-archive` —
 * pruned, its bytes gone — never resolves, so deferring would skip the candidate
 * on every run forever; the record is written instead, naming in `lostFields`
 * what the lost span may have held: `session_type` and `session_profile` (the
 * LAST `shape_resolved` decides both) always, `completed_at` when the gap reaches past the latest found
 * record. An unknown kind defers (fail toward not writing a wrong record).
 *
 * Fail direction (BV-004): a gap missing either bound, or a session with no
 * dated record, is NOT counted — an unbounded gap would intersect every later
 * session and recreate the defer-forever bug. Such a candidate is written as
 * before #1512, its unread start listed in `_backfill_incomplete_fields`.
 * Likewise a gap that ate the session's START lies just before the earliest
 * found record and stays outside the window — same incomplete-start answer.
 * Symmetrically a gap that starts AFTER the newest found record (it ate the
 * session's END) is not counted either, so a `shape_resolved` or stop event
 * lost there goes unnamed in `lostFields`; revisit if a backfilled record's
 * `completed_at` is later contradicted by a recovered archive.
 * Ceiling: an `unindexed-archive` nobody renames back defers its candidate on
 * every run, visibly. Revisit if tombstones without `first_ts`/`last_ts` still
 * appear in ledgers, or if `skipped-history-unread` persists across many runs.
 *
 * @param {Array<{kind?: string, first_ts?: string|null, last_ts?: string|null}>|undefined} gaps
 * @param {Array<object>} records
 * @returns {{defer: boolean, lostFields: string[]}}
 */
function windowGapVerdict(gaps, records) {
  const none = { defer: false, lostFields: [] };
  if (!Array.isArray(gaps) || gaps.length === 0) return none;
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of records) {
    const ts = typeof r?.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
    if (Number.isNaN(ts)) continue;
    lo = Math.min(lo, ts);
    hi = Math.max(hi, ts);
  }
  if (lo > hi) return none;
  const lost = new Set();
  for (const g of gaps) {
    const first = typeof g?.first_ts === 'string' ? Date.parse(g.first_ts) : NaN;
    const last = typeof g?.last_ts === 'string' ? Date.parse(g.last_ts) : NaN;
    if (Number.isNaN(first) || Number.isNaN(last)) continue;
    if (!(first <= hi && last >= lo)) continue;
    if (g.kind !== 'missing-archive') return { defer: true, lostFields: [] };
    lost.add('session_type');
    lost.add('session_profile'); // same latest-wins `shape_resolved` record
    if (last > hi) lost.add('completed_at');
  }
  return { defer: false, lostFields: [...lost] };
}

/**
 * {@link collectSessionEvents} over the ACTIVE events.jsonl, and — when that
 * holds no `session.started` for the candidate — over the whole rotated ledger.
 *
 * #1498: `planSessions` reads every archive since #1414, but this core read only
 * the active file, so a candidate whose events had rotated away gathered
 * nothing: no `lastEventMs`, hence never dead-by-age and skipped behind a live
 * foreign lock on every run — or, without a lock, written with `started_at` and
 * `completed_at` set to NOW. The active read stays first and cheap; the scan
 * runs only for such a candidate, and once its record is written the CLI's
 * sessions.jsonl pre-filter skips it on every later run.
 *
 * Cost (#1498 review): ≈0.55-0.8 ms per MB of ledger per such candidate —
 * measured 2026-10-02: 25 candidates over a synthetic 58 MB ledger of six
 * sources took 1.17-1.20 s, active reads included, at load average ~20; the
 * review measured +0.80-0.87 s for the scans alone at 60 MB and load ~7. That
 * does not fit the 10 s SessionStart hook unbounded, so a caller may pass
 * `deadlineMs`: ONE deadline on `clock` shared by every candidate of a run. A
 * scan the deadline skipped or cut returns `historyUnread: true` instead of a
 * partial answer, and the caller defers the candidate — never the active-file
 * answer, which for such a candidate is a record dated NOW (see above) that the
 * dedupe would then keep forever.
 *
 * One filtered scan keeps the order exact: a native UUID appears on every event
 * of its session. Without one, the semantic label is scanned for the UUID
 * bridge, then that UUID's events. Named ceiling (BV-004): a label bridging to
 * SEVERAL UUIDs would need several scans merged without a shared order, so it
 * keeps the active-file answer — revisit if a backfill record shows
 * `started_at` among its incomplete fields while the archive holds it.
 *
 * @param {object[]} eventRows — active ledger, also used for delegated breadth
 * @param {string} eventsPath
 * @param {{ sessionId: string|null, semanticSessionId: string|null }} ids
 * @param {number|null} [deadlineMs=null] — shared scan deadline in ms on `clock`, or null
 * @param {() => number} [clock=Date.now] — reused for both the bridge and the history scan
 * @returns {ReturnType<typeof collectSessionEvents> & { historyUnread?: true, historyLostFields?: string[] }}
 */
function gatherSessionEvents(eventRows, eventsPath, ids, deadlineMs = null, clock = Date.now) {
  const gathered = collectSessionEvents(eventRows, ids);
  if (gathered.startedAt !== null) return gathered;
  try {
    let uuid = isUuid(ids.sessionId) ? ids.sessionId : null;
    let bridgeLost = [];
    if (uuid === null) {
      const label = ids.semanticSessionId || ids.sessionId;
      if (!label) return gathered;
      const bridge = recordsMentioning(eventsPath, label, deadlineMs, clock);
      if (bridge === null) return { ...gathered, historyUnread: true };
      bridgeLost = bridge.lostFields;
      const bridged = collectSessionEvents(bridge.records, ids).uuids;
      if (bridged.size !== 1) return gathered;
      [uuid] = bridged;
    }
    const history = recordsMentioning(eventsPath, uuid, deadlineMs, clock);
    if (history === null) return { ...gathered, historyUnread: true };
    // Empty only when the scan found no source at all — e.g. a reader seam the
    // filesystem does not back; the active answer stands.
    if (history.records.length === 0) return gathered;
    const collected = collectSessionEvents(history.records, ids);
    // #1512: a permanently pruned archive inside the window — written, with
    // what it may have held named instead of deferring forever.
    const lostFields = [...new Set([...bridgeLost, ...history.lostFields])];
    return lostFields.length > 0 ? { ...collected, historyLostFields: lostFields } : collected;
  } catch {
    return gathered;
  }
}

/**
 * Determine whether a candidate should be treated as dead-by-age DESPITE a
 * live FOREIGN session.lock (#731 — the historical migration CLI blocks
 * itself: every run happens FROM an active session, so the current lock is
 * always live and shadows every candidate regardless of how old it is).
 *
 * True when EITHER:
 *   - `assumeDeadBeforeMs` is set and the candidate's last known event
 *     strictly PREDATES it (operator-supplied cutoff, CLI `--assume-dead-before`).
 *   - `relaxDeadByAge` is set and the candidate's last known event is older
 *     than the lock's own default TTL window (`DEFAULT_TTL_HOURS`) — a
 *     session that stopped emitting events longer ago than a lock can even
 *     stay live cannot legitimately be "blocked" by that unrelated lock.
 *
 * Both conditions require a resolvable `lastEventMs` — an unknown last-event
 * time (gap in events.jsonl) never unlocks the relaxation, erring toward the
 * existing conservative (block) behaviour. NOT exported: internal to the
 * liveness guard below; default caller behaviour (both params absent) always
 * returns false, i.e. identical to pre-#731 behaviour.
 *
 * @param {{ relaxDeadByAge: boolean, assumeDeadBeforeMs: number|null, lastEventMs: number|null, nowMs: number }} args
 * @returns {boolean}
 */
function isCandidateDeadByAge({ relaxDeadByAge, assumeDeadBeforeMs, lastEventMs, nowMs }) {
  if (typeof lastEventMs !== 'number' || Number.isNaN(lastEventMs)) return false;
  if (
    typeof assumeDeadBeforeMs === 'number' &&
    !Number.isNaN(assumeDeadBeforeMs) &&
    lastEventMs < assumeDeadBeforeMs
  ) {
    return true;
  }
  if (relaxDeadByAge === true) {
    const ttlMs = DEFAULT_TTL_HOURS * 3600 * 1000;
    if (nowMs - lastEventMs > ttlMs) return true;
  }
  return false;
}

/**
 * `selected` skill-invocation rows per session_id over several ledger files,
 * de-duplicated by row CONTENT across files (#1841): a repo that tracks the
 * ledger and committed a session's rows has the SAME row in the main checkout
 * and the worktree, and summing counted it twice. Per identity key (timestamp,
 * skill, session_id, event) the count is the MAX over the files, so distinct
 * rows still add up and a row repeated inside ONE file still counts per copy.
 * Ceiling (BV-004): two genuinely separate calls with an identical key that
 * landed one per file collapse to one. Revisit when a ledger writer can emit
 * such twins (e.g. a coarser timestamp than milliseconds).
 * Rows are filtered exactly like `countSkillInvocationsBySession`: a typed
 * command is no activity (a lone `/close` is not work) and is in no count. It
 * still reaches `soRunIds`, because typing `/session` starts a run. A missing
 * file (ENOENT) is a readable zero; any other read error marks the result
 * unreadable but the remaining files are still counted. Never throws on I/O.
 *
 * @param {string[]} filePaths
 * @param {(p: string, enc: string) => string} [readFileSync]
 * `soRunIds` (#1975) — the session ids with at least one row whose skill is in
 * `SO_RUN_SKILLS` (`/session` or session-start was invoked). Rows with a null
 * `session_id` (session-start's own Phase 1.05 self-report) join nothing.
 * `present` — at least one of the files exists and was read (ENOENT everywhere
 * is no measurement of "no Skill call", see `isNoRunEvidence`).
 *
 * @returns {{ counts: Map<string, number>, readable: boolean, present: boolean, soRunIds: Set<string> }}
 */
export function countSkillInvocationsAcrossFiles(filePaths, readFileSync = fs.readFileSync) {
  const maxPerKey = new Map(); // key → { sessionId, n }
  const soRunIds = new Set();
  let readable = true;
  let present = false;
  for (const filePath of filePaths) {
    let raw;
    try {
      raw = readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code !== 'ENOENT') readable = false;
      continue;
    }
    present = true;
    const perFile = new Map();
    for (const line of String(raw).split('\n')) {
      if (line.trim() === '') continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (row === null || typeof row !== 'object' || row.event !== 'selected') continue;
      if (typeof row.session_id !== 'string' || row.session_id === '') continue;
      if (SO_RUN_SKILLS.includes(row.skill)) soRunIds.add(row.session_id);
      if (isTypedInvocation(row)) continue;
      const key = JSON.stringify([row.timestamp ?? null, row.skill ?? null, row.session_id, row.event]);
      const entry = perFile.get(key) ?? { sessionId: row.session_id, n: 0 };
      entry.n += 1;
      perFile.set(key, entry);
    }
    for (const [key, entry] of perFile) {
      const prev = maxPerKey.get(key);
      if (!prev || entry.n > prev.n) maxPerKey.set(key, entry);
    }
  }
  const counts = new Map();
  for (const { sessionId, n } of maxPerKey.values()) counts.set(sessionId, (counts.get(sessionId) ?? 0) + n);
  return { counts, readable, present, soRunIds };
}

/**
 * Skill calls of the session's single raw id, read from skill-invocations.jsonl
 * (#1835 MITTEL-A: a session cleared before its first Stop left only lifecycle
 * events, yet two Skill tool calls). Read at most once per backfill call, and
 * skipped only when the record cannot carry evidence anyway (not exactly one
 * raw id, or no start found); `workEvidenceFor` makes every other decision.
 *
 * Two files, merged by row content (`countSkillInvocationsAcrossFiles`): the
 * skill hook writes through `resolveLedgerPath`, which stays in a linked
 * worktree when that repo does NOT git-ignore the ledger, while the events
 * always go to the main checkout (`eventsFilePath`). So the events root and
 * this checkout's own root are both read; a committed tracked ledger puts the
 * same row in both, which must count once (#1841). Joining on
 * the roots directly avoids `defaultSkillInvocationsPath`, whose
 * `resolveLedgerRoot` spawns `git check-ignore` per SessionStart/SessionEnd.
 * Ceiling (BV-004, #1726 family): in a repo that does not ignore the ledger, a
 * stub of ANOTHER worktree's session is backfilled without that worktree's
 * skill rows. Revisit when a stub from such a repo reads `empty` while its
 * worktree's skill-invocations.jsonl holds rows for its raw id.
 * Never throws.
 *
 * `soRun` (#1975): a `SO_RUN_SKILLS` row of this raw id was read. `false`
 * only when a ledger exists, was read, and the session's platform registers
 * the skill hook (`SKILL_HOOK_PLATFORMS`); otherwise `null` (unknown), which
 * `isNoRunEvidence` never reads as no-run.
 *
 * @returns {{ n: number, readable: boolean, soRun: boolean|null }}
 */
function skillCallsFor(readFileSync, repoRoot, gathered) {
  try {
    if (!(gathered.uuids instanceof Set) || gathered.uuids.size !== 1 || typeof gathered.startedAt !== 'string') {
      return { n: 0, readable: true, soRun: null };
    }
    const [uuid] = gathered.uuids;
    const paths = backfillLedgerPaths(repoRoot, DEFAULT_SKILL_INVOCATIONS_PATH);
    const { counts, readable, present, soRunIds } = countSkillInvocationsAcrossFiles(paths, readFileSync);
    if (!readable) return { n: 0, readable: false, soRun: null };
    const n = counts.get(uuid) ?? 0;
    if (soRunIds.has(uuid)) return { n, readable: true, soRun: true };
    const measured = present && SKILL_HOOK_PLATFORMS.includes(gathered.platform);
    return { n, readable: true, soRun: measured ? false : null };
  } catch {
    return { n: 0, readable: false, soRun: null };
  }
}

function backfillLedgerPaths(repoRoot, relativePath) {
  const roots = [...new Set([resolveEventsLedgerRoot(repoRoot), path.resolve(repoRoot)])];
  return roots.map(root => path.join(root, relativePath));
}

/**
 * Set `record.breadth` from the delegation ledgers (#2164). Never throws.
 *
 * @param {object} record  needs `raw_session_id`, `started_at`, `completed_at`
 * @param {string} repoRoot
 * @param {object[]|undefined} eventRows  parsed active events ledger; omitted → read here
 * @param {string|null} platform
 */
export function addBackfillBreadth(record, repoRoot, eventRows, platform) {
  if (!record.raw_session_id) return;
  try {
    const measured = measureDelegatedBreadth({
      // ledger-root: backfillLedgerPaths resolves both roots
      subagentPaths: backfillLedgerPaths(repoRoot, '.orchestrator/metrics/subagents.jsonl'),
      eventRows,
      eventsFile: eventsFilePath(repoRoot),
      sessionId: record.raw_session_id,
      platform,
      startedAt: record.started_at,
      completedAt: record.completed_at,
    });
    // BV-004: scanning the transcript costs too much in the hook. Revisit when
    // a ledger supplies peak context without reading the transcript.
    record.breadth = { ...measured, coordinator_peak_context_k: null };
  } catch { /* Missing breadth must never prevent a backfill. */ }
}

/**
 * Build a backfilled stub record. Required fields with no events source are
 * defaulted to empty/zero and enumerated in `_backfill_incomplete_fields`;
 * the mode → session_type coercion sets `_session_type_inferred`.
 *
 * `status` / `backfillSource` are parameterized (#429 — the STATE.md
 * `status: completed` backfill below reuses this exact synthesis, just with
 * a different terminal status and provenance tag). Defaults reproduce the
 * original `backfillAbandonedSession` behaviour exactly for existing callers.
 *
 * `supersedes` (#1068 AC3, default `null`) stamps the id of the backfill STUB
 * this record replaces. It is emitted only when non-null, so every existing
 * record shape is byte-identical to before.
 */
function synthesizeRecord({ recordId, synthetic, gathered, nowMs, status = 'abandoned', backfillSource = 'events-jsonl', supersedes = null, rawSessionId = null, skillCalls = { n: 0, readable: false } }) {
  const startedIso = canonicalIso(gathered.startedAt, gathered.earliestMs ?? nowMs);
  const startedMs = Date.parse(startedIso);
  // completed_at is events-attested, never the backfill-run wall-clock (#914 R1).
  // A fabricated `nowMs` produced ~64h of phantom runtime on real records
  // (e.g. main-2026-07-18-session-2: started 2026-07-18, "completed" 2026-07-21).
  // Precedence, all events-derived — the schema requires a string, so `null`
  // is not an option (session-schema/validator.mjs rejects non-string):
  //   1. lastTerminalMs — a real STOPPED/ENDED event: the true end.
  //   2. lastEventMs — last life-sign; an ESTIMATE (flagged), never the run time.
  //   3. startedIso — no post-start event at all → duration 0 (flagged).
  let completedEstimated = false;
  let completedMs;
  if (Number.isFinite(gathered.lastTerminalMs)) {
    completedMs = gathered.lastTerminalMs;
  } else if (Number.isFinite(gathered.lastEventMs)) {
    completedMs = gathered.lastEventMs;
    completedEstimated = true;
  } else {
    completedMs = startedMs;
    completedEstimated = true;
  }
  // Guard the same monotonic invariant as before: never earlier than started_at.
  const completedIso = new Date(Math.max(startedMs, completedMs)).toISOString();

  // Precedence: the plan-time shape beats the lock's SessionStart `mode`.
  // `lock.acquired` fires BEFORE the operator types `/session <type>`, so its
  // mode is at best a carry-over from the previous session; `shape_resolved` is
  // emitted the moment the confirmed mode became an execution plan, i.e. it is
  // the only MEASUREMENT of what this session was. Any session that reached
  // plan time is therefore no longer `_session_type_inferred`.
  // An unknown value in either source is IGNORED, never written — the record
  // then stays `unknown` + inferred rather than carrying an unvalidatable type.
  let sessionType = UNMEASURED_SESSION_TYPE;
  let inferred = true;
  if (gathered.shapeSessionType && MEASURED_SESSION_MODES.has(gathered.shapeSessionType)) {
    sessionType = gathered.shapeSessionType;
    // A shape record with a missing/unparseable timestamp is taken only for
    // lack of a dated one, and it cannot be proven to be the LAST resolution —
    // so the type is used but stays flagged `_session_type_inferred: true`.
    inferred = gathered.shapeUndated === true;
  } else {
    const declared = firstMeasuredMode(gathered.mode, gathered.checkinMode);
    if (declared) {
      sessionType = declared;
      inferred = false;
    }
  }

  // `session_profile` — WRITTEN ONLY WHEN MEASURED. Absent is not empty: a
  // `null`/`''` on the record would read as "measured, no profile", which is
  // exactly the honesty defect the enum-plus-omission contract exists to avoid
  // (VALID_SESSION_PROFILES, session-schema/constants.mjs).
  const sessionProfile =
    typeof gathered.shapeSessionProfile === 'string'
      && VALID_SESSION_PROFILES.includes(gathered.shapeSessionProfile)
      ? gathered.shapeSessionProfile
      : null;

  const startedFound = typeof gathered.startedAt === 'string';
  const branchFound = typeof gathered.branch === 'string' && gathered.branch.length > 0;

  const incomplete = ['total_waves', 'waves', 'agent_summary', 'total_agents', 'total_files_changed'];
  if (!startedFound) incomplete.push('started_at');
  if (!branchFound) incomplete.push('branch');
  // completed_at was estimated from lastEventMs (or defaulted to started_at) —
  // no terminal event was found, so mark it incomplete so downstream duration
  // consumers can tell an events-attested end apart from an estimate (#914 R1).
  if (completedEstimated) incomplete.push('completed_at');
  // #1512: fields a permanently pruned archive inside the session window may
  // have held (`windowGapVerdict`), named rather than deferring forever.
  for (const f of gathered.historyLostFields ?? []) if (!incomplete.includes(f)) incomplete.push(f);

  const record = {
    session_id: recordId,
    session_type: sessionType,
    started_at: startedIso,
    completed_at: completedIso,
    total_waves: 0,
    waves: [],
    agent_summary: { complete: 0, partial: 0, failed: 0, spiral: 0 },
    total_agents: 0,
    total_files_changed: 0,
    status,
    // Issue #773 — a backfilled stub never ran (or cannot be proven to have
    // run) Phase 1.65, so its carryover is genuinely UNKNOWN. Emit `null` (not
    // 0) so downstream effectiveness consumers can tell "not measured" apart
    // from "measured zero" — 0 here would resurrect the very carryover=0
    // blind spot #773 exists to close.
    effectiveness: { carryover: null },
    _backfill_source: backfillSource,
    _backfill_incomplete_fields: incomplete,
  };
  if (branchFound) record.branch = gathered.branch;
  if (sessionProfile) record.session_profile = sessionProfile;
  // #1835 — the total_* zeros above are placeholders (listed as incomplete), so
  // an empty restart and a stub that ran 86 agents looked identical. The event
  // counts are the measurement; written ONLY when the session's history was read
  // whole and its platform emits turn stops (`workEvidenceFor` decides). Absent
  // means "not measured" — never null, 0 or {}.
  // One raw id only: a semantic label bridging several would sum their counts
  // into one record, which the census cannot attribute.
  const historyWhole = startedFound
    && gathered.uuids instanceof Set && gathered.uuids.size === 1
    && gathered.historyUnread !== true
    && !(Array.isArray(gathered.historyLostFields) && gathered.historyLostFields.length > 0)
    // An unreadable skill ledger hides tool calls: the absence of work is unprovable.
    && skillCalls?.readable === true;
  const counts = { ...gathered.workCounts };
  addSkillCalls(counts, skillCalls?.n);
  const evidence = workEvidenceFor({
    platform: gathered.platform,
    counts,
    complete: historyWhole,
    firstStartSource: gathered.firstStartSource,
  });
  if (evidence !== null) record.work_evidence = evidence;
  if (inferred) {
    record._session_type_inferred = true;
    // GitLab #1234 — BACKFILLER HONESTY, half landed 2026-09-06.
    //
    // `session_type` above is now `'unknown'`, not the old `'housekeeping'`
    // DEFAULT that nothing in events.jsonl ever said. Measured 2026-09-06, all
    // 1.656 `abandoned` records in the 90-day fleet window carry
    // `_session_type_inferred: true` + `total_waves: 0`, and NO organically
    // written `abandoned` record exists anywhere — that `housekeeping` guess is
    // what produced the "27 % close rate" figure that turned out to be an
    // artefact (the real rate is 21,3 %). VALID_SESSION_TYPES was widened with
    // `unknown` in `scripts/lib/session-schema/constants.mjs` to make this
    // sayable; historical records keep their `housekeeping` label verbatim
    // (sessions.jsonl is append-only), so a reader wanting the honest
    // population filters with `isMeasuredSession` rather than on the type.
    //
    // The OTHER half is deliberately NOT landed: `status` stays `'abandoned'`
    // even though `'unresolved'` is the honest word and the schema now accepts
    // it. Six executable phantom-stub filters key on the literal `abandoned`
    // (census + revisit trigger in `scripts/lib/session-schema/validator.mjs`
    // § SESSION_STATUS) and none of them is in this change's file scope —
    // flipping the emitter first would make every new stub invisible to all six
    // and re-open the #834 phantom-in-signal class fleet-wide. Repoint those
    // filters onto one both-accepting predicate, then flip this one line.
    //
    // `_synthetic: true` still carries the claim no enum can: this record was
    // COMPOSED. Its absence proves nothing: a stub whose type came from the
    // plan, the lock or a check-in lacks it. Use `isMeasuredSession`.
    record._synthetic = true;
  }
  if (synthetic) record._synthetic_session_id = true;
  if (completedEstimated) record._completed_at_estimated = true;
  // #1068 AC3/AC4 — forensic supersede marker. sessions.jsonl is append-only,
  // so the stub itself cannot be stamped `superseded_by`; the FORWARD pointer
  // lives on the newer record instead, and the stub survives verbatim (AC4:
  // "historische Stub-Provenance bleibt erhalten"). Readers resolve one
  // canonical state per id by taking the NEWEST record for that id.
  if (typeof supersedes === 'string' && supersedes.length > 0) record.supersedes = supersedes;
  // #1167 — the harness UUID this record was reconstructed from, when known.
  // Additive and optional (the schema validates unknown keys pass-through, see
  // session-schema/validator.mjs `_validateOptionalFields`): it is the ONLY key
  // that lets a reader join a semantic record back to its raw uuid. Measured
  // 2026-09-02 @ c3ab480: 0 of 286 existing records carry it, which is exactly
  // why the two backfill writers could not see each other's work.
  if (typeof rawSessionId === 'string' && rawSessionId.length > 0) record.raw_session_id = rawSessionId;
  return record;
}

/**
 * Terminal statuses that mark a ledger record as a BACKFILLED STUB rather than
 * an authoritative close (#1068 AC3).
 *
 * `abandoned` is what `backfillAbandonedSession` writes when a session never
 * reached `/close`, i.e. a reconstruction, never a self-reported outcome.
 * `closed-without-plan` is what `session-end/close-without-plan.mjs` writes when
 * `/close` stops without its own plan (#1762): a 0-wave placeholder for raw id
 * X that a later completed session of the same X must be able to supersede —
 * as a canonical member it made this backfill answer `skipped-already-recorded`
 * and the completed session was never written. The abandoned path's HARD
 * dedupe (`checkAlreadyRecorded`) still treats both as recorded, so neither
 * writer stacks a second placeholder. `completed` is deliberately NOT a member — including
 * the `state-md-completed` backfill, whose status IS the session's own truth
 * claim. That exclusion is also what makes supersede idempotent: the record
 * appended by a supersede is `completed`, so a second run classifies it as
 * canonical and skips instead of superseding its own predecessor forever.
 */
const BACKFILL_STUB_STATUSES = new Set(['abandoned', 'closed-without-plan']);

/**
 * True when a sessions.jsonl record is a backfilled stub this module may
 * SUPERSEDE — reconstructed provenance (`_backfill_source`) AND a stub status.
 * Both are required: a hand-written `abandoned` record with no backfill
 * provenance is somebody's deliberate statement and is never superseded on our
 * own initiative.
 *
 * Named for the decision it makes, not for the record class, because
 * `sessions-staleness-banner.mjs` asks a DIFFERENT question about the same
 * records — `isNonAnchorStub()` there accepts EITHER marker, since a record
 * only needs to be doubtful to be disqualified as a time anchor, where this
 * one must be proven reconstructed before it may be overwritten. Both are
 * module-local on purpose; they must not be shared.
 *
 * @param {unknown} record
 * @returns {boolean}
 */
function isSupersedableStub(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (typeof record._backfill_source !== 'string') return false;
  return BACKFILL_STUB_STATUSES.has(record.status);
}

/**
 * How far a caller-supplied `started_at` may drift from a legacy-label record's
 * own `started_at` before the two are judged to name DIFFERENT sessions (#1368).
 *
 * Six hours is deliberately wider than any plausible write-lag and narrower
 * than a day, because the legacy label the drift gate corroborates
 * (`<branch>-<YYYY-MM-DD>-<mode>-<n>`) ALREADY carries the date: two records
 * that share a label and sit inside the same six-hour window are the same
 * session, and two that share a label across a day boundary cannot exist,
 * because the label's date component would differ.
 */
export const STARTED_AT_DRIFT_TOLERANCE_MS = 6 * 3600 * 1000;

/**
 * Find the newest ledger record for one physical session. Shared by the close
 * precheck and backfill dedupe; no file I/O or mutation.
 *
 * Native identity wins over the attribution label. A conflicting native UUID
 * vetoes a label match. Legacy records without a native join remain readable.
 *
 * `started_at` is a CORROBORATING SIGNAL on the legacy-label path, never an
 * identity key (#1368). The two timestamps being compared are written by
 * different producers at different moments — STATE.md's is written by hand
 * when the coordinator initialises the file (measured 2026-09-13: 48 minutes
 * after the lock's own `started_at`), while the ledger's comes from the
 * `session.started` event or from STATE.md itself. Demanding an
 * EXACT-millisecond match therefore vetoed a correct label match on the only
 * path that can reach it, which is what made `/close`'s #429 pre-check report
 * "no matching record" for a session that WAS recorded. Only a drift larger
 * than {@link STARTED_AT_DRIFT_TOLERANCE_MS} now vetoes — a window, not an
 * off-switch, so two genuinely different same-label sessions still fail to
 * match.
 *
 * @param {object[]} records parsed JSONL records, in append order
 * @param {{sessionId?: string|null, semanticSessionId?: string|null, startedAt?: string|null}} ids
 * @returns {object|null} existing record, or null when no identity matches
 */
export function findRecordedSession(records, { sessionId = null, semanticSessionId = null, startedAt = null } = {}) {
  // Identity strength cannot resurrect an overwritten/superseded stub. Use
  // the canonical reader, while retaining append order across surviving keys.
  const canonical = new Set(canonicalizeSessions(records));
  const nativeId = isUuid(sessionId) ? sessionId : isUuid(semanticSessionId) ? semanticSessionId : null;
  const label = semanticSessionId || sessionId;
  const startMs = typeof startedAt === 'string' ? Date.parse(startedAt) : NaN;
  let legacyMatch = null;
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (!canonical.has(record)) continue;
    if (!record || typeof record !== 'object' || Array.isArray(record)
      || typeof record.session_id !== 'string' || !record.session_id) continue;
    const nativeKeys = [record.session_id, record.raw_session_id].filter(isUuid);
    if (nativeId && nativeKeys.length > 0) {
      if (nativeKeys.every((id) => id === nativeId)) return record;
      continue;
    }
    if (!label || (record.session_id !== label && record.semantic_session_id !== label)) continue;
    // A backfill's fallback timestamp is explicitly unmeasured; treating it as
    // a conflicting start would defeat idempotence on the very next close.
    const incompleteStart = Array.isArray(record._backfill_incomplete_fields)
      && record._backfill_incomplete_fields.includes('started_at');
    const recordStart = !incompleteStart && typeof record.started_at === 'string' ? Date.parse(record.started_at) : NaN;
    if (Number.isFinite(startMs) && Number.isFinite(recordStart)
      && Math.abs(startMs - recordStart) > STARTED_AT_DRIFT_TOLERANCE_MS) continue;
    legacyMatch ??= record;
  }
  return legacyMatch;
}

/**
 * Classify what sessions.jsonl already holds for this identity (#1068 AC3/AC4).
 *
 * Reads the (small) sessions.jsonl exactly once and returns one of:
 *   { kind: 'absent' }                                — nothing recorded yet
 *   { kind: 'canonical', matchedId }                  — an authoritative record exists
 *   { kind: 'stub', matchedId, stubId }               — only a backfilled stub exists
 *
 * "Newest wins" is the reading rule: sessions.jsonl is APPEND-ONLY, so a
 * superseding record can never rewrite the stub in place — it is appended
 * after it, and the LAST record for an id is therefore the current one. This
 * function reads the same way (last match, not first), so a stub that has
 * already been superseded classifies as `canonical` and is never superseded
 * twice.
 *
 * @param {Function} readFileSync
 * @param {string} sessionsPath
 * @param {{recordId: string, sessionId: string|null, semanticSessionId?: string|null, startedAt?: string|null}} ids
 */
function classifyExisting(readFileSync, sessionsPath, { recordId, sessionId, semanticSessionId = recordId, startedAt = null }) {
  const sessionRecords = readJsonlSafe(readFileSync, sessionsPath);
  const newest = findRecordedSession(sessionRecords, { sessionId, semanticSessionId, startedAt });
  if (!newest) return { kind: 'absent' };
  if (isSupersedableStub(newest)) {
    return { kind: 'stub', matchedId: newest.session_id, stubId: newest.session_id };
  }
  return { kind: 'canonical', matchedId: newest.session_id };
}

/**
 * Dedupe against sessions.jsonl. Returns a `skipped-already-recorded` result
 * when `recordId` (or a UUID `sessionId` written directly as a key) is already
 * present, else `null`.
 *
 * HARD dedupe by design — it is the guard for `backfillAbandonedSession`, whose
 * output is itself a stub: replacing one stub with another buys nothing and
 * would re-append on every SessionEnd. The supersede path (#1068 AC3) belongs
 * to the AUTHORITATIVE writer only; see `classifyExisting` + its use in
 * `backfillCompletedFromStateMd`.
 */
function checkAlreadyRecorded(readFileSync, sessionsPath, { recordId, sessionId }) {
  const existing = classifyExisting(readFileSync, sessionsPath, { recordId, sessionId });
  if (existing.kind === 'absent') return null;
  return { action: 'skipped-already-recorded', sessionId: existing.matchedId };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Backfill an abandoned session record into sessions.jsonl from events.jsonl.
 *
 * Never throws. Returns one of:
 *   { action: 'backfilled', sessionId, record, deadByAge? }        — written to disk
 *   { action: 'would-backfill', sessionId, record, deadByAge? }    — dryRun only, not written
 *   { action: 'skipped-no-identifier' }                — neither id known
 *   { action: 'skipped-already-recorded', sessionId }  — already in sessions.jsonl
 *   { action: 'skipped-own-live-lock', sessionId }     — candidate IS this live session (#863)
 *   { action: 'skipped-foreign-live-lock', sessionId, lockSessionId }
 *   { action: 'skipped-marker-exists', sessionId }     — lost the TOCTOU claim
 *   { action: 'error', error, sessionId? }             — any failure, swallowed
 *
 * `deadByAge: true` is present on `backfilled` / `would-backfill` ONLY when a
 * foreign live lock was present AND bypassed via `relaxDeadByAge` /
 * `assumeDeadBeforeMs` (#731) — it never appears on the default path, so
 * callers can distinguish "genuinely no conflicting lock" from "we relaxed
 * past one" without re-deriving the guard logic.
 *
 * @param {object} args
 * @param {string}  args.repoRoot                 absolute project root
 * @param {string|null} [args.sessionId]          harness UUID (SessionEnd stdin) or semantic id
 * @param {string|null} [args.semanticSessionId]  semantic id when already known (current-session.json)
 * @param {number|string} [args.now]              ms-since-epoch (test seam) or ISO string
 * @param {boolean} [args.dryRun=false]           compute + validate only, no marker/write
 * @param {boolean} [args.relaxDeadByAge=false]
 *   #731 — when true, a FOREIGN live lock no longer blocks a candidate whose
 *   last known event (`lastEventMs`) is older than `DEFAULT_TTL_HOURS`
 *   (session-lock.mjs SSOT). Purely additive: default `false` reproduces the
 *   original always-block behaviour EXACTLY. Intended for the one-time
 *   historical migration CLI only — `hooks/on-session-end.mjs` must NEVER
 *   pass this (a hook-time foreign lock is by definition a real, active
 *   session, not stale history).
 * @param {boolean} [args.piOpenOnly=false] — paired Pi shutdown with no agent or tool activity.
 * @param {boolean} [args.ownSessionIsEnding=false]
 *   #1376 — the caller IS the session this candidate names, and it is tearing
 *   itself down right now. An OWN lock that is still live means "this session
 *   is RUNNING" only when the asker is somebody else: at `SessionEnd` the
 *   ending session's own heartbeat is by construction fresh (it was refreshed
 *   minutes ago, TTL 4h), so the `skipped-own-live-lock` branch below rejected
 *   every unclosed session's own stub and the ledger never got one. Pass
 *   `true` ONLY from `hooks/on-session-end.mjs`, and ONLY inside the
 *   `isRecordedSession` guard that already gates `duration_ms` /
 *   `semantic_session_id` — a FOREIGN terminating window that inherited this
 *   session's semantic id from the shared `current-session.json` (#863 defect
 *   (b)) must never set it. The migration CLI and the SessionStart recovery
 *   path (`scripts/backfill-abandoned-sessions.mjs`) NEVER pass it: there the
 *   candidate's live own lock genuinely means a running session.
 *   The FOREIGN-live-lock guard is untouched by this flag.
 * @param {number|null} [args.assumeDeadBeforeMs=null]
 *   #731 — operator-supplied cutoff (ms-since-epoch). A candidate whose
 *   `lastEventMs` strictly predates this value bypasses a foreign live lock
 *   regardless of `relaxDeadByAge`. Corresponds to the CLI's
 *   `--assume-dead-before <ISO>` flag.
 * @param {number|null} [args.archiveScanDeadlineMs=null]
 *   #1498 — deadline in ms on `archiveScanClock` for the ROTATED ledger; one value
 *   shared by every candidate of a run (see `gatherSessionEvents`). A candidate
 *   whose history the deadline left unread returns `skipped-history-unread`
 *   and is retried by the next run. `null` (CLI, SessionEnd) = unbounded.
 * @param {() => number} [args.archiveScanClock=Date.now]
 *   Epoch ms for existing callers. SessionStart passes its monotonic clock
 *   alongside the deadline (#2463). Record timestamps still use `now`.
 * @param {object}  [args.deps]                   DI overrides (fs, appendJsonl, readLock, …)
 * @returns {Promise<object>}
 */
export async function backfillAbandonedSession({
  repoRoot,
  sessionId = null,
  semanticSessionId = null,
  now = Date.now(),
  dryRun = false,
  relaxDeadByAge = false,
  ownSessionIsEnding = false,
  piOpenOnly = false,
  assumeDeadBeforeMs = null,
  archiveScanDeadlineMs = null,
  archiveScanClock = Date.now,
  deps = {},
} = {}) {
  const {
    readFileSync = fs.readFileSync,
    appendJsonl = defaultAppendJsonl,
    readLock = defaultReadLock,
    isLockLive = defaultIsLockLive,
    openSync = fs.openSync,
    closeSync = fs.closeSync,
    validateSession = defaultValidateSession,
    serializeSessionLineChecked = defaultSerialize,
    log = null,
  } = deps;

  const nowMs = resolveNowMs(now);
  const result = await run();
  logBreadcrumb(result);
  return result;

  async function run() {
    try {
      if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
        return { action: 'error', error: 'repoRoot must be a non-empty string' };
      }
      if (!sessionId && !semanticSessionId) {
        return { action: 'skipped-no-identifier' };
      }
      const unresolved = unresolvedLedgerSkip(repoRoot);
      if (unresolved) return unresolved;

      const eventsPath = eventsFilePath(repoRoot);
      const sessionsPath = path.join(resolveEventsLedgerRoot(repoRoot), ...SESSIONS_REL);

      // -- Resolve the SEMANTIC record id (sessions.jsonl key) ----------------
      // Two-phase so the common SessionEnd path stays cheap: when the id is
      // already known WITHOUT scanning events (semanticSessionId given, or
      // sessionId is itself a semantic id), dedupe against the tiny
      // sessions.jsonl FIRST and short-circuit if the record already exists —
      // avoiding the two-pass walk over an events.jsonl that can be MBs. The
      // events read is deferred to the branches that genuinely need it: the
      // UUID→semantic lock bridge, the synthetic-id mint, and record synthesis.
      // (When sessionId is a non-UUID semantic id, the ORIGINAL lock-bridge
      //  branch resolved to that SAME id — collectSessionEvents only sets
      //  semanticFromLock=sessionId in that case — so resolving it early is
      //  behaviour-identical, just cheaper.)
      let recordId = null;
      let synthetic = false;
      if (semanticSessionId) {
        recordId = semanticSessionId;
      } else if (sessionId && !isUuid(sessionId)) {
        // sessionId is already a semantic id (Claude Code generated-semantic path).
        recordId = sessionId;
      }

      // -- Cheap dedupe FIRST when the id needs no events scan -----------------
      if (recordId !== null) {
        const dupe = checkAlreadyRecorded(readFileSync, sessionsPath, { recordId, sessionId });
        if (dupe) return dupe;
      }

      // -- Read events (needed to synthesize, and to bridge UUID→semantic) ----
      const eventRows = readJsonlSafe(readFileSync, eventsPath);
      const gathered = gatherSessionEvents(
        eventRows, eventsPath, { sessionId, semanticSessionId }, archiveScanDeadlineMs, archiveScanClock,
      );
      // Deferred, never answered from the active file alone: for this candidate
      // that answer is a record dated NOW, which the dedupe keeps forever.
      if (gathered.historyUnread) {
        return { action: 'skipped-history-unread', sessionId: recordId ?? sessionId };
      }

      // Pi observes an opening with no agent or tool activity in this specific
      // process. Require its own start and no conflicting work evidence. This
      // read-only verdict must survive even a peer's live lock (#1975).
      if (piOpenOnly === true && gathered.platform === 'pi' && gathered.uuids.has(sessionId)
        && gathered.startedAt && !gathered.historyLostFields?.length
        && Object.values(gathered.workCounts).every((count) => count === 0)) {
        const skills = skillCallsFor(readFileSync, repoRoot, gathered);
        if (skills.readable && skills.n === 0) return { action: NO_RUN_ACTION, sessionId: recordId };
      }

      // -- Resolve a deferred id from the lock bridge or a synthetic mint ------
      if (recordId === null) {
        // Prefer the lock bridge (it also carries `mode`), then the #1167
        // session.ended bridge. Only when NEITHER attests a semantic id do we
        // mint a synthetic one — that fallback was the duplicate-stub source.
        if (gathered.semanticFromLock || gathered.semanticFromEvents) {
          recordId = gathered.semanticFromLock || gathered.semanticFromEvents;
        } else {
          // No semantic bridge — mint a synthetic id. Both components are STABLE
          // across re-runs so dedupe/marker suppress a double write (idempotency
          // is load-bearing for the one-time CLI, #724 C1):
          //   - date  ← the session's own started_at (immutable in events), not
          //             run-time now, so a migration run on any day is stable.
          //   - suffix← sha256 of the source UUID, not random.
          const branchSlug = (gathered.branch || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '-');
          const date = canonicalIso(gathered.startedAt, gathered.earliestMs ?? nowMs).slice(0, 10);
          const suffix = crypto.createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 8);
          recordId = `${branchSlug}-${date}-abandoned-${suffix}`;
          synthetic = true;
        }

        // Dedupe once the events-derived id is known.
        const dupe = checkAlreadyRecorded(readFileSync, sessionsPath, { recordId, sessionId });
        if (dupe) return dupe;
      }

      // Dedupe rejected any foreign native identity above. Do not now reuse
      // that session's semantic key: canonical readers collapse by session_id.
      // Keep the existing legacy key convention unless the key is occupied.
      const semanticRecordId = recordId;
      if (isUuid(sessionId) && recordId !== sessionId
        && readJsonlSafe(readFileSync, sessionsPath).some((record) => record?.session_id === recordId)) {
        recordId = sessionId;
      }

      // -- Liveness guard — never overwrite a FOREIGN live lock, and never ----
      // record OUR OWN live lock as 'abandoned' (#863 defect 1). Before this
      // fix, the guard below only ever ran when `foreign` was true — the
      // "this candidate IS the currently-live session" branch fell straight
      // through to synthesis + append, backfilling a session as 'abandoned'
      // mere seconds after it started (observed on-disk: main-2026-07-21-
      // session-2, started 13:58:28.189Z, recorded abandoned 13:58:31.065Z).
      //
      // deadByAge (#731): set when a foreign live lock was present but the
      // candidate qualified for relaxation — surfaced on the final result so
      // callers (the migration CLI's summary) can count relaxed backfills.
      let deadByAge = false;
      let lock = null;
      try {
        lock = readLock({ repoRoot });
      } catch {
        lock = null;
      }
      if (lock) {
        const ownByUuid = Boolean(sessionId) && lock.session_id === sessionId;
        const ownBySemantic =
          (Boolean(semanticSessionId) && lock.semantic_session_id === semanticSessionId) ||
          (Boolean(recordId) && lock.semantic_session_id === recordId) ||
          // #863 (d) — lock-shape trap: some on-disk locks store the semantic
          // id directly in `session_id` with no separate `semantic_session_id`
          // field at all (the "generated-semantic" acquisition path in
          // on-session-start.mjs mints `session_id === the semantic id`, and
          // bootstrapLock's v2 enrichment step — which would otherwise add
          // `semantic_session_id` — never ran for that lock). Without this
          // fallback, ownBySemantic is dead code for that shape and a
          // genuinely-own lock is misclassified `foreign`, which can then be
          // wrongly bypassed by the dead-by-age relaxation below despite
          // being live right now.
          (Boolean(semanticSessionId) && lock.session_id === semanticSessionId) ||
          (Boolean(recordId) && lock.session_id === recordId);
        const own = ownByUuid || ownBySemantic;
        const foreign = !own;

        // #863 defect 1 — an OWN lock that is still live means this session
        // is actively running right now; it must never be recorded
        // 'abandoned'. Runs BEFORE the foreign-live-lock guard below (which
        // only ever fires when `foreign` is true). A STALE own lock
        // (isLockLive === false) falls through unchanged — this is a
        // liveness gate, not a blanket own-session off-switch.
        //
        // #1376 — "own + live" is a RUNNING session only when the caller is
        // NOT that session's own teardown. At SessionEnd the ending session's
        // heartbeat is still fresh by construction, so without
        // `ownSessionIsEnding` this branch swallowed the stub of every session
        // that never reached /close — the exact gap the close-through backfill
        // exists to close. The caller carries the attestation (see the param
        // docblock); this module never re-derives it, because the only signal
        // available here — the lock's own liveness — is what is being
        // qualified.
        if (own && isLockLive(lock, nowMs) && !ownSessionIsEnding) {
          return { action: 'skipped-own-live-lock', sessionId: recordId };
        }

        if (foreign && isLockLive(lock, nowMs)) {
          const relaxed = isCandidateDeadByAge({
            relaxDeadByAge,
            assumeDeadBeforeMs,
            lastEventMs: gathered.lastEventMs,
            nowMs,
          });
          if (!relaxed) {
            return { action: 'skipped-foreign-live-lock', sessionId: recordId, lockSessionId: lock.session_id };
          }
          deadByAge = true;
        }
      }

      // -- Synthesize + validate (round-trip gate) BEFORE any disk mutation ---
      const skillCalls = skillCallsFor(readFileSync, repoRoot, gathered);
      const record = synthesizeRecord({
        recordId,
        synthetic,
        gathered,
        nowMs,
        skillCalls,
        rawSessionId: isUuid(sessionId) ? sessionId : null,
      });
      if (recordId !== semanticRecordId) record.semantic_session_id = semanticRecordId;
      // #1975 — a session that never ran SO (no /session or session-start
      // skill call, no shape_resolved, no agent, no wave; measured evidence
      // only) is not an aborted run: no stub. The outcome event is the durable
      // mark the SessionStart path and the census read (`isNoRunEvidence` owns
      // the rule; dry-run reports it the same way).
      if (isNoRunEvidence(record.work_evidence, { shapeResolved: gathered.soRunSeen === true, soRunSkill: skillCalls.soRun })) {
        return { action: NO_RUN_ACTION, sessionId: recordId };
      }
      addBackfillBreadth(record, repoRoot, eventRows, gathered.platform);
      let validated;
      try {
        validated = validateSession(record);
        serializeSessionLineChecked(record);
      } catch (err) {
        return { action: 'error', error: `validation: ${err?.message ?? String(err)}`, sessionId: recordId };
      }

      if (dryRun) {
        return {
          action: 'would-backfill',
          sessionId: recordId,
          record: validated,
          ...(deadByAge ? { deadByAge: true } : {}),
        };
      }

      // -- TOCTOU marker — atomic create-or-fail keyed by the CANDIDATE -------
      // #1592: the marker guards the ledger it sits beside — the MAIN
      // checkout's, shared by every worktree. A linked worktree has no
      // `.orchestrator/metrics/` since #1584, hence the mkdir.
      // #1609: keyed by the raw UUID when known, never by `recordId`: which id a
      // run records under (semantic, or the UUID when the semantic key is
      // occupied) depends on the ledger it read, so two racing runs of one
      // candidate claimed different markers and both appended. A legacy marker
      // (keyed by the record id) still counts as a lost claim, but only without a
      // key switch: once the semantic key is occupied and we record under our own
      // UUID, the semantic marker belongs to the session occupying that key.
      const markerDir = path.dirname(sessionsPath);
      const markerKey = isUuid(sessionId) ? sessionId : semanticRecordId;
      const markerPath = path.join(markerDir, markerName(markerKey));
      try {
        fs.mkdirSync(markerDir, { recursive: true });
      } catch {
        /* the openSync below reports the real failure */
      }
      if (recordId === semanticRecordId && recordId !== markerKey
        && fs.existsSync(path.join(markerDir, markerName(recordId)))) {
        return { action: 'skipped-marker-exists', sessionId: recordId };
      }
      try {
        const fd = openSync(markerPath, 'wx');
        closeSync(fd);
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          return { action: 'skipped-marker-exists', sessionId: recordId };
        }
        // Any other fs error on the marker → refuse to write without the guard.
        return { action: 'error', error: `marker: ${err?.message ?? String(err)}`, sessionId: recordId };
      }

      // -- Write via the shared append path -----------------------------------
      try {
        await appendJsonl(sessionsPath, validated);
      } catch (err) {
        releaseMarker(markerPath);
        return { action: 'error', error: `append: ${err?.message ?? String(err)}`, sessionId: recordId };
      }
      return {
        action: 'backfilled',
        sessionId: recordId,
        record: validated,
        ...(deadByAge ? { deadByAge: true } : {}),
      };
    } catch (err) {
      // Absolute backstop — the hook must never see an exception from here.
      return { action: 'error', error: err?.message ?? String(err) };
    }
  }

  /** Best-effort JSONL breadcrumb (project-local; never cascades). */
  function logBreadcrumb(res) {
    try {
      if (typeof log === 'function') {
        log(res);
        return;
      }
      if (typeof repoRoot !== 'string' || repoRoot.length === 0) return;
      if (!isLoggedBackfillAction(res.action)) return;
      // #1592: one breadcrumb log beside the one ledger, not one per worktree.
      const logPath = path.join(resolveEventsLedgerRoot(repoRoot), ...BACKFILL_LOG_REL);
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(
        logPath,
        JSON.stringify({
          timestamp: new Date(nowMs).toISOString(),
          action: res.action,
          session_id: res.sessionId ?? null,
          ...(res.error ? { error: res.error } : {}),
        }) + '\n',
        'utf8'
      );
    } catch {
      /* never let logging cascade into the caller */
    }
  }
}

/**
 * Backfill a `status: 'completed'` session record from STATE.md when STATE.md
 * itself already carries `status: completed` but sessions.jsonl has no
 * matching record (#429).
 *
 * ── THE GAP THIS CLOSES ──────────────────────────────────────────────────
 *   `skills/close/SKILL.md`'s Pre-Check treats `STATE.md status: completed` as
 *   PROOF that the session-end skill's Phase 3.7 writer already ran, and
 *   stops before invoking it — including when `status: completed` was set by
 *   hand (or by any path that never reached Phase 3.7). The session then has
 *   no record in sessions.jsonl, permanently: nothing else ever re-drives the
 *   write, because the Pre-Check keeps refusing to invoke session-end for as
 *   long as STATE.md says `completed`. This function is the mechanical
 *   self-heal — every SessionEnd hook firing checks the invariant
 *   "STATE.md completed ⇒ a record exists" and repairs it once, regardless of
 *   which session's hook happens to run next.
 *
 * ── WHY `status: 'completed'`, NOT `'abandoned'` ─────────────────────────
 *   `backfillAbandonedSession` (above) marks its stub `abandoned` because a
 *   session that never reached `/close` is, by definition, unfinished. This
 *   case is the opposite: STATE.md's own `status: completed` is a truth claim
 *   the session made about itself — only the LEDGER write failed to run. The
 *   record is tagged `_backfill_source: 'state-md-completed'` (never
 *   `'events-jsonl'`) so a later reader can tell the two backfill classes
 *   apart at a glance.
 *
 * ── DATA SOURCE ──────────────────────────────────────────────────────────
 *   Required numeric counters (`total_waves`, `total_agents`,
 *   `total_files_changed`, `agent_summary`) are derived ONLY from
 *   events.jsonl via the same `collectSessionEvents` + `synthesizeRecord`
 *   machinery `backfillAbandonedSession` uses — never from STATE.md's own
 *   body sections (Wave History, etc.), which this module deliberately never
 *   parses. Schema `REQUIRED_FIELDS` forbids `null` on these (non-negative
 *   number, `session-schema/validator.mjs`), so "otherwise null" is realized
 *   as "otherwise 0, flagged in `_backfill_incomplete_fields`" — the same
 *   contract the abandoned path already carries and the same reason it exists.
 *
 *   A native `session-id` in STATE.md seeds event correlation directly and
 *   keys the new record; `session` is retained as `semantic_session_id`.
 *   Legacy STATE.md without a native UUID keeps its semantic record key and
 *   needs a lock.acquired/session.ended bridge to recover UUID-scoped events.
 *   Without either identity route, timestamps fall back to `now` and are
 *   flagged incomplete rather than fabricated from STATE.md body prose.
 *
 * Never throws. Returns one of:
 *   { action: 'backfilled', sessionId, record }              — written to disk
 *   { action: 'superseded', sessionId, record, supersedes }   — written, replacing a stub (#1068 AC3)
 *   { action: 'would-backfill', sessionId, record }           — dryRun only
 *   { action: 'would-supersede', sessionId, record, supersedes } — dryRun only
 *   { action: 'skipped-no-state-md' }                — no STATE.md at any candidate path
 *   { action: 'skipped-unparseable-state-md' }        — frontmatter did not parse
 *   { action: 'skipped-not-completed', status }       — STATE.md status isn't 'completed'
 *   { action: 'skipped-no-session-id' }               — completed but no `session:` field
 *   { action: 'skipped-already-recorded', sessionId } — sessions.jsonl already has it
 *   { action: 'skipped-key-occupied', sessionId }     — identity absent, but a canonical
 *                                                       non-stub record of a DIFFERENT session
 *                                                       already holds this key (#1388 P8)
 *   { action: 'skipped-marker-exists', sessionId }    — lost the TOCTOU claim
 *   { action: 'error', error, sessionId? }             — any failure, swallowed
 *
 * @param {object} args
 * @param {string} args.repoRoot            absolute project root
 * @param {number|string} [args.now]        ms-since-epoch (test seam) or ISO string
 * @param {boolean} [args.dryRun=false]      compute + validate only, no marker/write
 * @param {object} [args.deps]               DI overrides (fs, appendJsonl, resolveStateMdPath, …)
 * @returns {Promise<object>}
 */
export async function backfillCompletedFromStateMd({
  repoRoot,
  now = Date.now(),
  dryRun = false,
  deps = {},
} = {}) {
  const {
    readFileSync = fs.readFileSync,
    appendJsonl = defaultAppendJsonl,
    openSync = fs.openSync,
    closeSync = fs.closeSync,
    validateSession = defaultValidateSession,
    serializeSessionLineChecked = defaultSerialize,
    resolveStateMdPath = defaultResolveStateMdPath,
    parseStateMd = defaultParseStateMd,
    log = null,
  } = deps;

  const nowMs = resolveNowMs(now);
  const result = await run();
  logBreadcrumb(result);
  return result;

  async function run() {
    try {
      if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
        return { action: 'error', error: 'repoRoot must be a non-empty string' };
      }
      const unresolved = unresolvedLedgerSkip(repoRoot);
      if (unresolved) return unresolved;

      // -- Read + parse STATE.md ------------------------------------------------
      const stateMdPath = resolveStateMdPath(repoRoot);
      let raw;
      try {
        raw = readFileSync(stateMdPath, 'utf8');
      } catch {
        return { action: 'skipped-no-state-md' };
      }
      const parsed = parseStateMd(raw);
      if (parsed === null) {
        return { action: 'skipped-unparseable-state-md' };
      }

      const stateStatus = parsed.frontmatter?.status;
      if (stateStatus !== 'completed') {
        return { action: 'skipped-not-completed', status: stateStatus ?? null };
      }

      const semanticSessionId = parsed.frontmatter?.session;
      if (typeof semanticSessionId !== 'string' || semanticSessionId.length === 0) {
        return { action: 'skipped-no-session-id' };
      }
      const stateSessionId = parsed.frontmatter?.['session-id'];
      const nativeId = isUuid(stateSessionId) ? stateSessionId : isUuid(semanticSessionId) ? semanticSessionId : null;
      let recordId = nativeId ?? semanticSessionId;

      // -- Dedupe, or SUPERSEDE a backfill stub (#1068 AC3) ---------------------
      // This is the authoritative writer of the pair: STATE.md's own
      // `status: completed` is the session's truth claim about itself, and it
      // arrives with the native UUID or legacy semantic key. When the only
      // thing on file for that identity is a reconstructed `abandoned` stub,
      // the stub is a measurement this record refutes — so we append the fuller
      // record (carrying `supersedes: <stub id>`) instead of skipping. An
      // authoritative record already on file still short-circuits exactly as
      // before.
      const sessionsPath = path.join(resolveEventsLedgerRoot(repoRoot), ...SESSIONS_REL);
      const existing = classifyExisting(readFileSync, sessionsPath, {
        recordId,
        sessionId: nativeId,
        semanticSessionId,
        startedAt: parsed.frontmatter?.started_at,
      });
      if (existing.kind === 'canonical') {
        return { action: 'skipped-already-recorded', sessionId: existing.matchedId };
      }
      // Key-occupancy guard (#1380 P6) — the counterpart of the abandoned
      // path's occupied-key check. Identity can say `absent` (label drift
      // veto, conflicting native join) while a canonical, authoritative record
      // already holds `recordId`; canonical readers collapse by session_id
      // newest-wins, so appending here would displace that record with this
      // zero-counter one. `recordId` is already the native id whenever STATE.md
      // carries one, so there is no alternate key to fall back to: skip.
      if (existing.kind === 'absent'
        && canonicalizeSessions(readJsonlSafe(readFileSync, sessionsPath))
          .some((record) => record?.session_id === recordId && !isSupersedableStub(record))) {
        // Distinct action (#1388 P8): `skipped-already-recorded` above means
        // "this very session is already on file"; here identity said ABSENT and
        // a DIFFERENT session's record occupies the key. Sharing one string made
        // the two causes indistinguishable in the backfill_completed telemetry.
        return { action: 'skipped-key-occupied', sessionId: recordId };
      }
      const supersedes = existing.kind === 'stub' ? existing.stubId : null;
      // Preserve a matched stub's key for its append-only replacement. Without
      // event timestamps or a raw join on a legacy stub, a new UUID key would
      // leave two canonical sessions: its supersedes proof is unattestable.
      if (supersedes) recordId = supersedes;

      // -- Derive whatever is derivable from events.jsonl (never STATE.md body) -
      const eventsPath = eventsFilePath(repoRoot);
      const eventRows = readJsonlSafe(readFileSync, eventsPath);
      const gathered = gatherSessionEvents(eventRows, eventsPath, { sessionId: nativeId, semanticSessionId });

      // -- Synthesize + validate (round-trip gate) BEFORE any disk mutation ----
      const record = synthesizeRecord({
        recordId,
        synthetic: false,
        gathered,
        nowMs,
        skillCalls: skillCallsFor(readFileSync, repoRoot, gathered),
        status: 'completed',
        backfillSource: 'state-md-completed',
        supersedes,
        // #1167 — the abandoned path stamps this; so must the authoritative
        // one, or the join key exists on exactly the weaker half of the pair.
        // `gathered.uuids` is bridged from lock.acquired / session.ended, so it
        // normally holds EXACTLY the one uuid this semantic id ran under. Two
        // (or zero) means the bridge is ambiguous — omit rather than guess, the
        // same fail-quiet posture as `isUuid(sessionId) ? sessionId : null`.
        rawSessionId: gathered.uuids?.size === 1 ? [...gathered.uuids][0] : null,
      });
      if (nativeId && semanticSessionId !== nativeId) record.semantic_session_id = semanticSessionId;
      addBackfillBreadth(record, repoRoot, eventRows, gathered.platform);
      let validated;
      try {
        validated = validateSession(record);
        serializeSessionLineChecked(record);
      } catch (err) {
        return { action: 'error', error: `validation: ${err?.message ?? String(err)}`, sessionId: recordId };
      }

      if (dryRun) {
        return {
          action: supersedes ? 'would-supersede' : 'would-backfill',
          sessionId: recordId,
          record: validated,
          ...(supersedes ? { supersedes } : {}),
        };
      }

      // -- TOCTOU marker — atomic create-or-fail, own namespace so a concurrent
      // abandoned-path claim for the same id can never collide with this one. --
      // #1592: beside the shared ledger it guards (see backfillAbandonedSession).
      const markerPath = path.join(path.dirname(sessionsPath), markerName(`completed-${recordId}`));
      try {
        fs.mkdirSync(path.dirname(markerPath), { recursive: true });
      } catch {
        /* the openSync below reports the real failure */
      }
      try {
        const fd = openSync(markerPath, 'wx');
        closeSync(fd);
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          return { action: 'skipped-marker-exists', sessionId: recordId };
        }
        return { action: 'error', error: `marker: ${err?.message ?? String(err)}`, sessionId: recordId };
      }

      // -- Write via the shared append path -------------------------------------
      try {
        await appendJsonl(sessionsPath, validated);
      } catch (err) {
        releaseMarker(markerPath);
        return { action: 'error', error: `append: ${err?.message ?? String(err)}`, sessionId: recordId };
      }
      return {
        action: supersedes ? 'superseded' : 'backfilled',
        sessionId: recordId,
        record: validated,
        ...(supersedes ? { supersedes } : {}),
      };
    } catch (err) {
      // Absolute backstop — the hook must never see an exception from here.
      return { action: 'error', error: err?.message ?? String(err) };
    }
  }

  /** Best-effort JSONL breadcrumb (project-local; never cascades). Shares the
   * same log file as backfillAbandonedSession — the two are distinguishable
   * by `_backfill_source` on the eventual sessions.jsonl record, and by the
   * distinct action vocabulary above (`skipped-not-completed`,
   * `skipped-no-state-md`, …) in the breadcrumb itself. */
  function logBreadcrumb(res) {
    try {
      if (typeof log === 'function') {
        log(res);
        return;
      }
      if (typeof repoRoot !== 'string' || repoRoot.length === 0) return;
      if (!isLoggedBackfillAction(res.action)) return;
      // #1592: one breadcrumb log beside the one ledger, not one per worktree.
      const logPath = path.join(resolveEventsLedgerRoot(repoRoot), ...BACKFILL_LOG_REL);
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      fs.appendFileSync(
        logPath,
        JSON.stringify({
          timestamp: new Date(nowMs).toISOString(),
          action: res.action,
          session_id: res.sessionId ?? null,
          ...(res.error ? { error: res.error } : {}),
        }) + '\n',
        'utf8'
      );
    } catch {
      /* never let logging cascade into the caller */
    }
  }
}

/** Normalise the `now` arg (number ms | ISO string | undefined) → ms. */
function resolveNowMs(now) {
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string') {
    const ms = Date.parse(now);
    if (!Number.isNaN(ms)) return ms;
  }
  return Date.now();
}
