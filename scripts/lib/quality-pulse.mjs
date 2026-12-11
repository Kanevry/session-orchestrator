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
 * `due: null`.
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
  sizeTierFor,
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
 * Last matching record in the rotated events ledger.
 *
 * The walk goes on past a source it cannot read, so a hit can come from an
 * OLDER archive while the newer live file was unreadable: that hit is only a
 * lower bound, and `unreadable` says so — `row()` then keeps a fresh hit
 * `false` but turns a stale one `null`, never `true`.
 *
 * @returns {{ok: true, lastMs: number|null, unreadable: string|null} | {ok: false, reason: string}}
 */
function lastEvent(repoRoot, now, event, accept) {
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
  if (lastMs !== null) {
    return { ok: true, lastMs, unreadable: scan.unreadable.length > 0 ? 'events-unreadable' : null };
  }
  if (scan.unreadable.length > 0) return { ok: false, reason: 'events-unreadable' };
  if (scan.sources.length === 0) return { ok: false, reason: 'events-absent' };
  if (scan.truncated) return { ok: false, reason: 'events-scan-truncated' };
  if (scan.gaps.length > 0) return { ok: false, reason: 'events-history-cut' };
  return { ok: true, lastMs: null, unreadable: null };
}

/**
 * Newest `selected` row per wanted skill name, read in full.
 *
 * @param {string} file
 * @param {string[]} names skill names without plugin prefix
 * @returns {{ok: true, last: Map<string, number>} | {ok: false, reason: string}}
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
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row?.event !== 'selected' || typeof row.skill !== 'string') continue;
    const skill = row.skill.includes(':') ? row.skill.slice(row.skill.indexOf(':') + 1) : row.skill;
    // Only this plugin's skills or bare names: another plugin's `discovery` is a different check.
    if (!wanted.has(skill) || (row.skill.includes(':') && !row.skill.startsWith('session-orchestrator:'))) continue;
    const ms = pastMs(row.timestamp, now);
    if (ms !== null && ms > (last.get(skill) ?? -Infinity)) last.set(skill, ms);
  }
  return { ok: true, last };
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
 */
function row({ lastMs, unreadable, intervalDays, source, now }) {
  const ageDays = lastMs === null ? null : Math.round(((now - lastMs) / MS_PER_DAY) * 10) / 10;
  const base = {
    last_run: lastMs === null ? null : new Date(lastMs).toISOString(),
    age_days: ageDays,
    interval_days: intervalDays,
    source,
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
 *   size_reason?: string,
 *   checks: Record<string, {last_run: string|null, age_days: number|null,
 *     interval_days: number|null, due: boolean|null, reason?: string, source: string}>,
 * }}
 */
export function computeQualityPulse(opts = {}) {
  const repoRoot = typeof opts.repoRoot === 'string' && opts.repoRoot !== '' ? opts.repoRoot : process.cwd();
  const now = opts.now instanceof Date ? opts.now.getTime() : Number.isFinite(opts.now) ? opts.now : Date.now();

  const size = countTrackedCodeLines({ repoRoot });
  const tier = size.ok ? sizeTierFor(size.lines) : null;
  const intervalDays = tier === null ? null : TIER_INTERVAL_DAYS[tier];

  const security = lastEvent(
    repoRoot,
    now,
    SECURITY_COMMAND_EVENT,
    (rec) => SECURITY_MODES.has(rec.mode) && SECURITY_COMPLETED.has(rec.status),
  );
  const sweep = lastEvent(repoRoot, now, QUALITY_SWEEP_EVENT, () => true);
  const skills = lastSkillRuns(resolveLedgerPath(SKILL_LEDGER, repoRoot), ['discovery', 'repo-audit', 'architecture'], now);
  const sidecar = lastSidecar(repoRoot, now);

  const fromEvents = (r, source) =>
    row({ lastMs: r.ok ? r.lastMs : null, unreadable: r.ok ? r.unreadable : r.reason, intervalDays, source, now });
  const fromSkill = (name) =>
    row({
      lastMs: skills.ok ? (skills.last.get(name) ?? null) : null,
      unreadable: skills.ok ? null : skills.reason,
      intervalDays,
      source: `skill-invocations.jsonl (${name})`,
      now,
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
      unreadable: !sidecar.ok ? sidecar.reason : skills.ok ? null : skills.reason,
      intervalDays,
      source: auditSource,
      now,
    }),
    architecture: fromSkill('architecture'),
    'quality-sweep': fromEvents(sweep, `events.jsonl (${QUALITY_SWEEP_EVENT})`),
  };

  return {
    schema_version: QUALITY_PULSE_SCHEMA_VERSION,
    measured_at: new Date(now).toISOString(),
    size_tier: tier,
    code_lines: size.ok ? size.lines : null,
    ...(size.ok ? {} : { size_reason: size.reason }),
    checks,
  };
}
