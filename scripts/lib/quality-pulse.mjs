/**
 * quality-pulse.mjs — when did this repo last get each quality check, and is
 * the next one due? (#2390, part T1 of the quality-cadence work)
 *
 * Read-only. Writes nothing, emits nothing. The output contract is versioned
 * ({@link QUALITY_PULSE_SCHEMA_VERSION}) because fleet readers parse it.
 *
 * ## Check kinds and their sources
 *
 * | kind            | a run is                                                       | source |
 * |-----------------|----------------------------------------------------------------|--------|
 * | `security-deps` | an `orchestrator.security.command` record with `mode` deps or status and `status` ok or findings | `events.jsonl` across rotations |
 * | `discovery`     | a `selected` row for skill `discovery`                         | `skill-invocations.jsonl` |
 * | `repo-audit`    | a `.orchestrator/metrics/repo-audit-*.json` sidecar, or a `selected` row for skill `repo-audit` — the newer wins | sidecars + `skill-invocations.jsonl` |
 * | `architecture`  | a `selected` row for skill `architecture`                      | `skill-invocations.jsonl` |
 * | `quality-sweep` | a {@link QUALITY_SWEEP_EVENT} record                           | `events.jsonl` across rotations |
 *
 * A `/security` run with status `degraded` or `skipped` is not counted: its
 * checks did not all run, so it has not proven the dependencies were looked at.
 * Skill names match exactly after the plugin prefix, so `public-audit` is not
 * `repo-audit`. Known blind spot: a skill the harness runs without the Skill
 * tool (a typed slash command on some harnesses, a probe embedded in
 * session-end) leaves no row, so its run is invisible here.
 *
 * ## Three states (ADR-004: not found is not absent)
 *
 * `due` is `true`, `false` or `null`. `null` carries a `reason`: a source that
 * is absent although the check needs it, unreadable, a scan that ran out of
 * budget, or a history cut by rotation pruning before any run was found. Only a
 * source that was read in full and holds no run gives `last_run: null` with
 * `due: true`. Every check uses the repo's size-tier interval; an unmeasurable
 * tier makes every interval `null` and every check whose verdict depends on it
 * `due: null`. A history cut by rotation pruning still proves "no run" when
 * every cut ends before the interval (#2393).
 *
 * ## Gate durations (#2392)
 *
 * `gate_durations` compares the newest Full Gate run of each check with the
 * median of the up to ten runs before it, from `gate_durations` on
 * `orchestrator.quality_gate.passed` (written by `run-quality-gate.mjs` and the
 * remote pre-push gate). See `gateDurationTrend` for which runs count.
 *
 * @module scripts/lib/quality-pulse
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

import { eventsFilePath, scanEventsBackwards } from './events.mjs';
import { resolveLedgerPath } from './ledger-path.mjs';
import { SECURITY_COMMAND_EVENT } from '../security-emit.mjs';
import {
  QUALITY_SWEEP_EVENT,
  TIER_INTERVAL_DAYS,
  countTrackedCodeLines,
  tierForCount,
} from './quality-pulse/tier.mjs';

/** Version of the output contract. Bump on any breaking change to its shape. */
export const QUALITY_PULSE_SCHEMA_VERSION = 1;

/** Every check kind, in output order. */
export const CHECK_KINDS = Object.freeze(['security-deps', 'discovery', 'repo-audit', 'architecture', 'quality-sweep']);

/**
 * This module asks "when was the LAST record ever?", a question about every
 * line written, so no finite window bounds it (read by
 * `events-retention-banner.mjs`, #1401).
 */
export const REQUIRED_EVENTS_WINDOW_DAYS = null;

/**
 * Wall-clock budget per events walk. NAMED CEILING (BV-004): the pulse is a
 * CLI, not a session-start probe, and this repo's whole retained ledger
 * (~30 MB across two archives, 2026-12-02) is a filtered substring scan. Running
 * out reports `due: null`, reason `events-scan-truncated`. REVISIT TRIGGER: a
 * repo where that reason shows up — the question then needs an index.
 */
export const EVENTS_SCAN_BUDGET_MS = 3000;

const MS_PER_DAY = 86_400_000;
const SKILL_LEDGER = '.orchestrator/metrics/skill-invocations.jsonl';
const METRICS_DIR = '.orchestrator/metrics';
const SIDECAR_RE = /^repo-audit-(\d+)\.json$/;
const SECURITY_MODES = new Set(['deps', 'status']);
const SECURITY_COMPLETED = new Set(['ok', 'findings']);

/** @param {unknown} ts @param {number} now @returns {number|null} epoch ms, never in the future */
function pastMs(ts, now) {
  const ms = typeof ts === 'string' ? Date.parse(ts) : NaN;
  return Number.isFinite(ms) && ms <= now ? ms : null;
}

/**
 * Does a history cut leave the interval intact (#2393 M2)?
 *
 * A gap is a rotation tombstone whose archive is gone; `last_ts` is the newest
 * record that archive held. When every gap ends STRICTLY before the interval
 * started, everything since was read, so a walk that found no run has proven
 * that none ran in the interval. A gap reaching into the interval, an unknown
 * or unparsable end, or an unknown interval proves nothing.
 *
 * @param {object[]} gaps from {@link scanEventsBackwards}
 * @param {number} now
 * @param {number|null} intervalDays
 */
function gapsBeforeInterval(gaps, now, intervalDays) {
  if (intervalDays === null) return false;
  const start = now - intervalDays * MS_PER_DAY;
  return gaps.every((gap) => {
    const end = typeof gap?.last_ts === 'string' ? Date.parse(gap.last_ts) : NaN;
    return Number.isFinite(end) && end < start;
  });
}

/**
 * Last matching record in the rotated events ledger.
 *
 * The walk goes on past a source it cannot read, so a hit can come from an
 * OLDER archive while the newer live file was unreadable: that hit is only a
 * lower bound, and `unreadable` says so — `row()` then keeps a fresh hit
 * `false` but turns a stale one `null`, never `true`.
 *
 * Without a hit, a cut history still proves "no run in the interval" when every
 * cut ends before it ({@link gapsBeforeInterval}). Unparsable lines are only
 * reported (`malformed`), not judged: the `maintenance-due` banner reads the
 * same ledger without judging them, and a pulse `null` beside a banner "due"
 * never runs step 9 headless (#2393).
 *
 * NAMED CEILING (BV-004): a HIT is not checked against the gaps. The walk
 * stops at it, so it only passed tombstones of newer files, and a pruned
 * archive is always older than the file whose tombstone names it. REVISIT
 * TRIGGER: an `unindexed-archive` gap (a renamed archive) newer than a hit.
 *
 * @param {number|null} intervalDays the size-tier interval, `null` when unknown
 * @returns {{ok: true, lastMs: number|null, unreadable: string|null, malformed: number}
 *   | {ok: false, reason: string, malformed: number}}
 */
function lastEvent(repoRoot, now, event, accept, intervalDays) {
  let lastMs = null;
  const scan = scanEventsBackwards({
    filePath: eventsFilePath(repoRoot),
    budgetMs: EVENTS_SCAN_BUDGET_MS,
    filter: event,
    onRecord: (rec) => {
      if (rec?.event !== event || !accept(rec)) return false;
      const ms = pastMs(rec.timestamp, now);
      if (ms === null) return false; // a future-dated line proves nothing
      lastMs = ms;
      return true;
    },
  });
  const malformed = scan.malformed_lines;
  if (lastMs !== null) {
    return { ok: true, lastMs, unreadable: scan.unreadable.length > 0 ? 'events-unreadable' : null, malformed };
  }
  if (scan.unreadable.length > 0) return { ok: false, reason: 'events-unreadable', malformed };
  if (scan.sources.length === 0) return { ok: false, reason: 'events-absent', malformed };
  if (scan.truncated) return { ok: false, reason: 'events-scan-truncated', malformed };
  if (scan.gaps.length > 0 && !gapsBeforeInterval(scan.gaps, now, intervalDays)) {
    return { ok: false, reason: 'events-history-cut', malformed };
  }
  return { ok: true, lastMs: null, unreadable: null, malformed };
}

/**
 * Newest `selected` row per wanted skill name, read in full.
 *
 * An unparsable line is COUNTED in `malformed`, as {@link scanEventsBackwards}
 * counts its own (#2393 N3): it may have been the run, so a skill with no row
 * found is not "never run" while one exists.
 *
 * @param {string} file
 * @param {string[]} names skill names without plugin prefix
 * @returns {{ok: true, last: Map<string, number>, malformed: number} | {ok: false, reason: string}}
 */
function lastSkillRuns(file, names, now) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'skill-ledger-absent' : 'skill-ledger-unreadable' };
  }
  const wanted = new Set(names);
  const last = new Map();
  let malformed = 0;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      malformed += 1;
      continue;
    }
    if (row?.event !== 'selected' || typeof row.skill !== 'string') continue;
    const skill = row.skill.includes(':') ? row.skill.slice(row.skill.indexOf(':') + 1) : row.skill;
    // Only this plugin's skills or bare names: another plugin's `discovery` is a different check.
    if (!wanted.has(skill) || (row.skill.includes(':') && !row.skill.startsWith('session-orchestrator:'))) continue;
    const ms = pastMs(row.timestamp, now);
    if (ms !== null && ms > (last.get(skill) ?? -Infinity)) last.set(skill, ms);
  }
  return { ok: true, last, malformed };
}

/**
 * Newest repo-audit sidecar: `generated_at`, else the unix stamp in the name.
 * Reads the repo's own metrics dir and, in a linked worktree of a repo that
 * ignores it, the main checkout's — the skill writes where it runs.
 *
 * @returns {{ok: true, lastMs: number|null} | {ok: false, reason: string}}
 */
function lastSidecar(repoRoot, now) {
  const dirs = [...new Set([path.join(path.resolve(repoRoot), METRICS_DIR), resolveLedgerPath(METRICS_DIR, repoRoot)])];
  let lastMs = null;
  for (const dir of dirs) {
    let names;
    try {
      names = readdirSync(dir);
    } catch (err) {
      if (err?.code === 'ENOENT') continue; // no metrics dir: no sidecar was ever written there
      return { ok: false, reason: 'sidecar-dir-unreadable' };
    }
    for (const name of names) {
      const m = SIDECAR_RE.exec(name);
      if (!m) continue;
      let ms = null;
      try {
        ms = pastMs(JSON.parse(readFileSync(path.join(dir, name), 'utf8'))?.generated_at, now);
      } catch {
        /* unparsable body — fall back to the stamp in the name */
      }
      if (ms === null) {
        const stamp = Number(m[1]);
        // Seconds per the skill contract; a 13-digit stamp is already ms.
        const fromName = m[1].length >= 13 ? stamp : stamp * 1000;
        ms = fromName <= now ? fromName : null;
      }
      if (ms !== null && ms > (lastMs ?? -Infinity)) lastMs = ms;
    }
  }
  return { ok: true, lastMs };
}

/**
 * One check row from its last run and the readability of its sources.
 *
 * @param {object} p
 * @param {number|null} p.lastMs newest run found in the readable sources
 * @param {string|null} p.unreadable reason when a source could not be read, else null
 * @param {number|null} p.intervalDays
 * @param {string} p.source
 * @param {number} p.now
 * @param {number} [p.malformed] unparsable lines in the source; shown when > 0
 */
function row({ lastMs, unreadable, intervalDays, source, now, malformed = 0 }) {
  const ageDays = lastMs === null ? null : Math.round(((now - lastMs) / MS_PER_DAY) * 10) / 10;
  const base = {
    last_run: lastMs === null ? null : new Date(lastMs).toISOString(),
    age_days: ageDays,
    interval_days: intervalDays,
    source,
    ...(malformed > 0 ? { malformed_lines: malformed } : {}),
  };
  // A source that could not be read may hold a newer run: only "not due yet"
  // survives that, because a fresher hidden run cannot make a fresh run stale.
  if (intervalDays === null) {
    return { ...base, due: null, reason: unreadable ?? 'size-tier-unmeasurable' };
  }
  const due = lastMs === null ? true : now - lastMs >= intervalDays * MS_PER_DAY;
  if (unreadable !== null && due) return { ...base, due: null, reason: unreadable };
  return { ...base, due };
}

/** The Full Gate's checks, in output order. There is no build gate: no Session Config key names one. */
export const DURATION_GATES = Object.freeze(['typecheck', 'test', 'lint']);

/** Fewer runs than this (the newest included) and a regression is not measurable (#2392). */
export const MIN_DURATION_RUNS = 5;
/** The newest run is compared with the median of at most this many runs before it. */
export const DURATION_BASELINE_RUNS = 10;
/**
 * A regression is a newest run MORE than 30 % AND at least 5 s above the
 * baseline median (#2392). NAMED CEILING (BV-004): both numbers come from the
 * issue, not from measured run-to-run noise. REVISIT TRIGGER: a gate whose
 * `regression` reads `true` on more than ~1 pulse in 10 without a code change
 * behind it (HR-101) — then re-aim the baseline, never only widen the margin.
 */
export const DURATION_REGRESSION_RATIO = 1.3;
export const DURATION_REGRESSION_MIN_SECONDS = 5;

const GATE_PASSED_EVENT = 'orchestrator.quality_gate.passed';

/** @param {number[]} xs non-empty */
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * How many comparable Full Gate records the trend reads, newest first, before
 * it stops (#2500 N2). NAMED CEILING (BV-004): 50 is about five baselines; a
 * check that ran fewer than {@link MIN_DURATION_RUNS} times among them (a
 * lint that is always `skip`) reads `fewer-than-5-runs` instead of walking the
 * whole ledger into the budget. REVISIT TRIGGER: a host whose checks read
 * `fewer-than-5-runs` although it gates daily — then the window is too short
 * for the host mix.
 */
export const DURATION_WINDOW_RECORDS = 50;

/**
 * Did the newest Full Gate run of each check get slower (#2392)?
 *
 * Which runs count, because only like may be compared:
 * - `orchestrator.quality_gate.passed` with `variant: 'full-gate'` and a
 *   `gate_durations` map: a failed run may have stopped early, and an
 *   incremental run tests only the changed files;
 * - no `reused_from` (a receipt ran nothing), no serial `rerun` and no
 *   `timed_out` (both are load, not code);
 * - one host: the one with the most records among the newest
 *   {@link DURATION_WINDOW_RECORDS}, ties to the newest (#2500 N1). M4, m5 and
 *   win-wsl differ by more than any margin here, and one machine can push
 *   under two aliases (`win-wsl` 155, `win-wsl-remote` 4 on 2026-12-17), so
 *   "the host of the newest run" made a rare alias null every gate.
 *   NAMED CEILING (BV-004): aliases of one machine are not merged. REVISIT
 *   TRIGGER: the rare alias becomes the majority, or host names get a canonical
 *   form.
 * - The majority host's newest run can be days old while another host gated
 *   since (a host change): `latest_at` dates the compared run and
 *   `newest_host` names the host of the newest comparable run when it differs,
 *   so a reader sees the age instead of taking it for fresh (#2501). REVISIT
 *   TRIGGER (#2503, readable from `quality-pulse --json`): a pulse that sets
 *   `newest_host` while a gate's `latest_at` is older than the repo's size-tier
 *   interval (`TIER_INTERVAL_DAYS`) — then the window, not the output, needs a
 *   time bound. ("Longer than one window" could not fire: the window counts
 *   records, and a new host wins it by its 25th run at the latest.)
 *
 * Three states per check: `regression` `true` or `false` from at least
 * {@link MIN_DURATION_RUNS} runs, else `null` with a reason.
 *
 * @param {string} repoRoot
 * @returns {{host: string|null, newest_host?: string|null, reason?: string, gates: Record<string, {runs: number,
 *   latest_seconds: number|null, latest_at: string|null, median_seconds: number|null,
 *   regression: boolean|null, reason?: string}>}}
 */
function gateDurationTrend(repoRoot) {
  const want = DURATION_BASELINE_RUNS + 1;
  /** @type {Array<{host: string|null, at: string|null, d: object}>} newest first */
  const window = [];
  const scan = scanEventsBackwards({
    filePath: eventsFilePath(repoRoot),
    budgetMs: EVENTS_SCAN_BUDGET_MS,
    filter: GATE_PASSED_EVENT,
    onRecord: (rec) => {
      if (rec?.event !== GATE_PASSED_EVENT || rec.variant !== 'full-gate') return false;
      const d = rec.gate_durations;
      if (d === null || typeof d !== 'object' || rec.reused_from || rec.rerun || rec.timed_out === true) return false;
      window.push({
        host: typeof rec.host === 'string' ? rec.host : null,
        at: typeof rec.timestamp === 'string' ? rec.timestamp : null,
        d,
      });
      return window.length >= DURATION_WINDOW_RECORDS;
    },
  });
  /** Counts per host in first-seen (newest-first) order, so a tie goes to the newest. */
  const perHost = new Map();
  for (const w of window) perHost.set(w.host, (perHost.get(w.host) ?? 0) + 1);
  let host = null;
  let most = 0;
  for (const [h, n] of perHost) {
    if (n > most) {
      host = h;
      most = n;
    }
  }
  /** @type {Record<string, number[]>} newest first */
  const runs = Object.fromEntries(DURATION_GATES.map((g) => [g, []]));
  /** @type {Record<string, string|null>} timestamp of each gate's newest compared run */
  const latestAt = Object.fromEntries(DURATION_GATES.map((g) => [g, null]));
  for (const w of window) {
    if (w.host !== host) continue;
    for (const g of DURATION_GATES) {
      if (runs[g].length < want && Number.isFinite(w.d[g]) && w.d[g] > 0) {
        if (runs[g].length === 0) latestAt[g] = w.at;
        runs[g].push(w.d[g]);
      }
    }
  }
  const newestHost = window.length > 0 ? window[0].host : null;
  const cut = scan.unreadable.length > 0
    ? 'events-unreadable'
    : scan.sources.length === 0
      ? 'events-absent'
      : scan.truncated
        ? 'events-scan-truncated'
        : null;
  const gates = {};
  for (const g of DURATION_GATES) {
    const r = runs[g];
    const latest = r.length > 0 ? r[0] : null;
    const base = r.length > 1 ? median(r.slice(1)) : null;
    const out = {
      runs: r.length,
      latest_seconds: latest,
      latest_at: latestAt[g],
      median_seconds: base === null ? null : Math.round(base * 1000) / 1000,
    };
    if (cut === 'events-unreadable') {
      // A newer run may sit in the source that could not be read.
      gates[g] = { ...out, regression: null, reason: cut };
    } else if (r.length < MIN_DURATION_RUNS) {
      // Fewer runs beside a cut history: the missing ones may sit in the pruned
      // archive. A walk that stopped at a full window never reaches a cut behind
      // it, so `gaps` only holds a cut inside the window — exactly where missing
      // runs can explain the count (#2500 review N4).
      const why = cut ?? (scan.gaps.length > 0 ? 'events-history-cut' : `fewer-than-${MIN_DURATION_RUNS}-runs`);
      gates[g] = { ...out, regression: null, reason: why };
    } else {
      gates[g] = {
        ...out,
        regression: latest > base * DURATION_REGRESSION_RATIO && latest - base >= DURATION_REGRESSION_MIN_SECONDS,
      };
    }
  }
  return {
    host,
    ...(newestHost !== host ? { newest_host: newestHost } : {}),
    ...(cut === null ? {} : { reason: cut }),
    gates,
  };
}

/**
 * Compute the quality pulse. Never throws for a missing or unreadable source;
 * that becomes `due: null` with a reason.
 *
 * @param {object} [opts]
 * @param {string} [opts.repoRoot] default `process.cwd()`
 * @param {Date|number} [opts.now] injectable clock
 * @returns {{
 *   schema_version: 1,
 *   measured_at: string,
 *   size_tier: 'small'|'medium'|'large'|null,
 *   code_lines: number|null,
 *   skipped_files?: number,
 *   size_reason?: string,
 *   checks: Record<string, {last_run: string|null, age_days: number|null,
 *     interval_days: number|null, due: boolean|null, reason?: string, source: string,
 *     malformed_lines?: number}>,
 *   gate_durations: ReturnType<typeof gateDurationTrend>,
 * }}
 */
export function computeQualityPulse(opts = {}) {
  const repoRoot = typeof opts.repoRoot === 'string' && opts.repoRoot !== '' ? opts.repoRoot : process.cwd();
  const now = opts.now instanceof Date ? opts.now.getTime() : Number.isFinite(opts.now) ? opts.now : Date.now();

  const size = countTrackedCodeLines({ repoRoot });
  const { tier, reason: sizeReason } = tierForCount(size);
  const intervalDays = tier === null ? null : TIER_INTERVAL_DAYS[tier];

  const security = lastEvent(
    repoRoot,
    now,
    SECURITY_COMMAND_EVENT,
    (rec) => SECURITY_MODES.has(rec.mode) && SECURITY_COMPLETED.has(rec.status),
    intervalDays,
  );
  const sweep = lastEvent(repoRoot, now, QUALITY_SWEEP_EVENT, () => true, intervalDays);
  const skills = lastSkillRuns(resolveLedgerPath(SKILL_LEDGER, repoRoot), ['discovery', 'repo-audit', 'architecture'], now);
  const sidecar = lastSidecar(repoRoot, now);

  /** Why the skill ledger cannot answer for `name`: unreadable, or no row found beside unparsable lines. */
  const skillGap = (name) =>
    !skills.ok ? skills.reason : skills.malformed > 0 && !skills.last.has(name) ? 'skill-ledger-malformed' : null;
  const skillMalformed = skills.ok ? skills.malformed : 0;

  const fromEvents = (r, source) =>
    row({
      lastMs: r.ok ? r.lastMs : null,
      unreadable: r.ok ? r.unreadable : r.reason,
      intervalDays,
      source,
      now,
      malformed: r.malformed,
    });
  const fromSkill = (name) =>
    row({
      lastMs: skills.ok ? (skills.last.get(name) ?? null) : null,
      unreadable: skillGap(name),
      intervalDays,
      source: `skill-invocations.jsonl (${name})`,
      now,
      malformed: skillMalformed,
    });

  const auditSkill = skills.ok ? (skills.last.get('repo-audit') ?? null) : null;
  const auditSidecar = sidecar.ok ? sidecar.lastMs : null;
  const auditLast = Math.max(auditSkill ?? -Infinity, auditSidecar ?? -Infinity);
  const auditSource =
    auditSidecar !== null && auditSidecar >= (auditSkill ?? -Infinity)
      ? 'repo-audit sidecar'
      : auditSkill !== null
        ? 'skill-invocations.jsonl (repo-audit)'
        : 'repo-audit sidecars + skill-invocations.jsonl (repo-audit)';

  const checks = {
    'security-deps': fromEvents(security, `events.jsonl (${SECURITY_COMMAND_EVENT}, mode deps|status)`),
    discovery: fromSkill('discovery'),
    'repo-audit': row({
      lastMs: Number.isFinite(auditLast) ? auditLast : null,
      unreadable: !sidecar.ok ? sidecar.reason : skillGap('repo-audit'),
      intervalDays,
      source: auditSource,
      now,
      malformed: skillMalformed,
    }),
    architecture: fromSkill('architecture'),
    'quality-sweep': fromEvents(sweep, `events.jsonl (${QUALITY_SWEEP_EVENT})`),
  };

  return {
    schema_version: QUALITY_PULSE_SCHEMA_VERSION,
    measured_at: new Date(now).toISOString(),
    size_tier: tier,
    code_lines: size.ok ? size.lines : null,
    ...(size.ok && size.skipped > 0 ? { skipped_files: size.skipped } : {}),
    ...(sizeReason === null ? {} : { size_reason: sizeReason }),
    checks,
    gate_durations: gateDurationTrend(repoRoot),
  };
}
