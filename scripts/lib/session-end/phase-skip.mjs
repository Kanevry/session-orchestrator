/**
 * session-end/phase-skip.mjs — tail skip-plan aggregator (Issue #724).
 *
 * The session-end Phase 3.6.x tail (3.6.3 Memory-Proposals, 3.6.4 Expired-Sweep,
 * 3.6.5 Auto-Dream, 3.6.6 Skill-Judge, 3.6.7 Auto-Dialectic, 3.6.8 Reconcile) is
 * the close-out abort-attractor: six phases, each ~50 lines of coordinator prose,
 * that in the overwhelming majority of sessions do nothing (no proposals queued,
 * nothing expired, under cadence, judge off, reconcile off). This aggregator
 * computes — side-effect-free — WHICH of them should actually run, so the
 * coordinator loads only the detail procedure for the `run: true` phases and
 * emits a one-line `skippedReport` for the rest.
 *
 * FOUR phases are still LIVE and decided here: 3.6.3, 3.6.4, 3.6.6, 3.6.8.
 * TWO are RETIRED (2026-09-09) and always emit a `run: false` entry with
 * `inputSource: 'retired'`: 3.6.5 Auto-Dream and 3.6.7 Auto-Dialectic. Both
 * nudges are now computed once at SESSION-START by the `maintenance-due` probe
 * (`scripts/lib/maintenance-due-banner.mjs`), which runs the same
 * `shouldDispatchAutoDream` / `shouldDispatchAutoDialectic` signals and
 * recommends `/session housekeeping`. Measured across three consumer repos the
 * close-time nudges fired (`orchestrator.dialectic.nudge_decided`,
 * `decided: true`, sessions_since 23/8/6) and were never acted on — computing
 * them at every close was pure cost. The plan SHAPE is unchanged (still six
 * entries, same ids, same order) so every reader keeps working.
 *
 * Each of the four live phases already ships a mechanical fast-path in its own lib
 * (a config kill-switch, an `existsSync` short-circuit, or a cadence/trigger
 * decision). This module WRAPS those existing signals — it never re-implements
 * their logic. Config gates run FIRST as the cheap short-circuit (no disk touch),
 * then the input-detection helpers run only when the config gate passed.
 *
 * Side-effect-free contract:
 *   - reads only (existsSync / read helpers); writes NOTHING.
 *   - reconcile runs with `dryRun: true` so the candidate sidecar is never written.
 *   - the sweep runs with `dryRun: true` (its default) so the store is untouched.
 *
 * Never-throws contract (mirrors the banner-probe posture): a failure while
 * probing a single phase degrades to `run: true` (fail-open) with a
 * `probe-error: …` reason — when in doubt, RUN the phase rather than silently
 * lose it. `planTailPhases` itself never throws to its caller.
 *
 * Plain Node ESM, no external deps — Node 20+ stdlib + the six read-only signal
 * helpers only.
 *
 * @typedef {Object} PhaseDecision
 * @property {string}  phase       - the phase id, e.g. '3.6.3'.
 * @property {boolean} run         - true → coordinator runs the detail procedure.
 * @property {string}  reason      - human-readable reason for the decision.
 * @property {string}  inputSource - which signal drove the decision
 *   ('config-gate' | 'proposals.jsonl' | 'sweep-dry-run' |
 *    'skill-invocations.jsonl' | 'reconcile-dry-run' | 'learnings.jsonl' |
 *    'retired' | 'probe-error'). `'retired'` is emitted only by the two
 *    permanently-skipped phases 3.6.5 / 3.6.7 — no signal was consulted at all.
 * @property {string[]} [targets] - 3.6.8 only, RUN decisions only: the effective
 *   reconcile write-targets (issue #1099). Additive — absent on every other phase.
 * @property {string|null} [baselineRoot] - 3.6.8 only, RUN decisions only: the
 *   resolved projects-baseline root, or null when `baseline` is not in effect.
 *
 * @typedef {Object} TailPlan
 * @property {PhaseDecision[]} plan
 * @property {string} skippedReport
 */

import { existsSync } from 'node:fs';

import { collectProposals } from '../memory-proposals/collector.mjs';
import { sweepExpiredLearnings } from '../learnings/expiry-sweep.mjs';
import { readSkillInvocations, defaultSkillInvocationsPath, isTypedInvocation } from '../skill-invocations-schema.mjs';
import { resolveLedgerPath } from '../ledger-path.mjs';
import { runReconcileFromPhaseSkip, resolveEffectiveTargets } from '../reconcile/engine.mjs';

// NOTE (2026-09-09): `shouldDispatchAutoDream` / `shouldDispatchAutoDialectic`
// are deliberately NOT imported here any more — 3.6.5 and 3.6.7 are retired and
// the two signals are computed once at session-start by the `maintenance-due`
// probe. Re-adding either import is the regression this module's test suite
// guards against.

// ---------------------------------------------------------------------------
// Shared path resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the learnings store + archive sidecar paths for a repo.
 *
 * Exported because `session-end/tail-runner.mjs` (the APPLY counterpart to the
 * 3.6.4 dry-run decision below) must sweep exactly the pair this decision
 * probed. Two hand-written `path.join(repoRoot, '.orchestrator', 'metrics', …)`
 * recipes are one rename away from the planner deciding on one store while the
 * runner rewrites another.
 *
 * @param {string} repoRoot
 * @returns {{filePath: string, archivePath: string}}
 */
export function resolveLearningsPaths(repoRoot) {
  // #1722: each store resolves on its own — a linked worktree of a repo that
  // ignores them maps to the main checkout, a versioned one stays local.
  return {
    filePath: resolveLedgerPath('.orchestrator/metrics/learnings.jsonl', repoRoot),
    archivePath: resolveLedgerPath('.orchestrator/metrics/learnings-archive.jsonl', repoRoot),
  };
}

// ---------------------------------------------------------------------------
// Decision constructors
// ---------------------------------------------------------------------------

/**
 * @param {string} phase
 * @param {boolean} run
 * @param {string} reason
 * @param {string} inputSource
 * @returns {PhaseDecision}
 */
function decision(phase, run, reason, inputSource) {
  return { phase, run, reason, inputSource };
}

/** Skip decision. */
function mkSkip(phase, reason, inputSource) {
  return decision(phase, false, reason, inputSource);
}

/** Run decision. */
function mkRun(phase, reason, inputSource) {
  return decision(phase, true, reason, inputSource);
}

/**
 * Fail-open decision for a probe that threw. Runs the phase (never silently
 * loses it) and stamps a `probe-error: …` reason.
 */
function mkProbeError(phase, err) {
  const msg = err && err.message ? err.message : String(err);
  return decision(phase, true, `probe-error: ${msg}`, 'probe-error');
}

/** Phase ids retired on 2026-09-09 — kept in the plan, never decided. */
const RETIRED_PHASES = new Set(['3.6.5', '3.6.7']);

/** The reason string every retired phase carries, verbatim. */
const RETIRED_REASON = 'retired 2026-09-09 — replaced by session-start maintenance-due probe';

/**
 * Permanent skip for a retired phase. No signal is read and no config key is
 * consulted — not even a kill-switch, because there is nothing left to switch.
 *
 * @param {string} phase
 * @returns {PhaseDecision}
 */
function mkRetired(phase) {
  return mkSkip(phase, RETIRED_REASON, 'retired');
}

// ---------------------------------------------------------------------------
// Config / platform helpers
// ---------------------------------------------------------------------------

/** persistence is off only when explicitly `false`; absent → treated as on. */
function isPersistenceOff(cfg) {
  return cfg && cfg.persistence === false;
}

// ---------------------------------------------------------------------------
// Per-phase deciders — each wraps an EXISTING signal helper, config-gate first.
// ---------------------------------------------------------------------------

/**
 * 3.6.3 Memory-Proposals Collection (#501). Config gate (persistence,
 * memory.proposals.enabled) → then `collectProposals` (existsSync short-circuit
 * on proposals.jsonl → empty queue).
 */
async function decideMemoryProposals({ repoRoot, cfg }) {
  const phase = '3.6.3';
  try {
    if (isPersistenceOff(cfg)) return mkSkip(phase, 'persistence=false', 'config-gate');
    if (cfg?.memory?.proposals?.enabled === false) {
      return mkSkip(phase, 'memory.proposals.enabled=false', 'config-gate');
    }
    const { queue, stats } = await collectProposals({
      repoRoot,
      minConfidence: cfg?.['auto-dream']?.['min-confidence'],
    });
    if (!Array.isArray(queue) || queue.length === 0) {
      return mkSkip(phase, `proposals empty (queued=${stats?.queued ?? 0})`, 'proposals.jsonl');
    }
    return mkRun(phase, `${queue.length} proposal(s) queued`, 'proposals.jsonl');
  } catch (err) {
    return mkProbeError(phase, err);
  }
}

/**
 * 3.6.4 Expired-Learnings Sweep (Epic #723 B4). No config gate — best-effort,
 * non-blocking. `sweepExpiredLearnings` runs in `dryRun: true` (writes nothing):
 * archived === 0 → nothing to move → skip.
 */
async function decideExpiredSweep({ repoRoot }) {
  const phase = '3.6.4';
  try {
    const { filePath, archivePath } = resolveLearningsPaths(repoRoot);
    if (!existsSync(filePath)) return mkSkip(phase, 'learnings.jsonl absent', 'learnings.jsonl');
    const res = await sweepExpiredLearnings({ filePath, archivePath, dryRun: true });
    if (!res || res.archived === 0) {
      return mkSkip(phase, `nothing archive-eligible (scanned=${res?.scanned ?? 0})`, 'sweep-dry-run');
    }
    const plural = res.archived === 1 ? 'y' : 'ies';
    return mkRun(phase, `${res.archived} entr${plural} archive-eligible`, 'sweep-dry-run');
  } catch (err) {
    return mkProbeError(phase, err);
  }
}

/**
 * 3.6.6 Skill-Applied Judge (#645 L3). Config gate (judge default OFF,
 * persistence) → then the judged-set emptiness check via
 * `readSkillInvocations` (mirrors runSkillJudge's `empty-input` gate: no
 * selected skill this session → nothing to judge → skip). This computes the
 * judged set the coordinator would compute anyway; it does NOT re-implement the
 * judge (runSkillJudge needs a live dispatch, which is not side-effect-free).
 * Typed commands are not judged: the `/close` that runs this phase would
 * otherwise make the set non-empty every time.
 *
 * `sessionId === null/undefined` (noSessionFilter) deliberately falls to the
 * BROADER match — every entry in skill-invocations.jsonl counts toward
 * `judged`, regardless of which session recorded it. This can over-count (a
 * `run: true` decision when the true current-session set would have been
 * empty), which is the fail-open direction: worst case the coordinator loads
 * the 3.6.6 detail procedure for nothing, since the REAL `runSkillJudge` self-
 * gates on its own empty-input check when it actually runs. It never
 * under-counts into a false skip.
 */
async function decideSkillJudge({ repoRoot, cfg, sessionId }) {
  const phase = '3.6.6';
  try {
    if (cfg?.['skill-evolution']?.judge !== true) {
      return mkSkip(phase, 'disabled (skill-evolution.judge=false)', 'config-gate');
    }
    if (isPersistenceOff(cfg)) return mkSkip(phase, 'persistence=false', 'config-gate');
    const invPath = defaultSkillInvocationsPath(repoRoot);
    const entries = await readSkillInvocations(invPath);
    const noSessionFilter = sessionId === null || sessionId === undefined;
    const judged = new Set(
      entries
        .filter((e) => (noSessionFilter || e.session_id === sessionId) && !isTypedInvocation(e))
        .map((e) => e.skill)
        .filter((s) => typeof s === 'string' && s.trim().length > 0),
    );
    if (judged.size === 0) {
      return mkSkip(phase, 'empty-input (no selected skills this session)', 'skill-invocations.jsonl');
    }
    return mkRun(phase, `${judged.size} selected skill(s) to judge`, 'skill-invocations.jsonl');
  } catch (err) {
    return mkProbeError(phase, err);
  }
}

/**
 * 3.6.8 Reconciliation Rule Proposals (#696). Config gate (persistence,
 * reconcile.enabled default OFF, learnings.jsonl present) → then `runReconcile`
 * with `dryRun: true` (SKIPs the candidate-sidecar merge — no write) and the
 * operator confidence-floor delivery gate. 0 proposals above floor → skip.
 * runReconcile never throws; an engine `error` is treated fail-open (run).
 *
 * Target resolution (#1099) happens HERE — the layer where config → host-path
 * resolution already lives — and deliberately only on the RUN branch: a WARN
 * about an unusable baseline root in a session that had nothing to propose
 * anyway would fire on almost every session and teach the operator to ignore it
 * (`.claude/rules/host-resources.md` § HR-101). A `baseline` target that cannot
 * be written is dropped BEFORE the coordinator surfaces the approval AUQ, so the
 * operator is never asked to approve a write to a destination that cannot exist.
 */
async function decideReconcile({ repoRoot, cfg }) {
  const phase = '3.6.8';
  try {
    if (isPersistenceOff(cfg)) return mkSkip(phase, 'persistence=false', 'config-gate');
    if (cfg?.reconcile?.enabled !== true) {
      return mkSkip(phase, 'disabled (reconcile.enabled=false)', 'config-gate');
    }
    const learningsPath = resolveLearningsPaths(repoRoot).filePath;
    if (!existsSync(learningsPath)) {
      return mkSkip(phase, 'learnings.jsonl absent', 'learnings.jsonl');
    }
    const { proposals, summary, error } = await runReconcileFromPhaseSkip({
      repoRoot,
      ruleExpiryDays: cfg?.reconcile?.['rule-expiry-days'] ?? undefined,
      minRuleDays: cfg?.reconcile?.['min-rule-days'] ?? undefined,
      minInsightChars: cfg?.reconcile?.['min-insight-chars'] ?? undefined,
      maxProposalsPerRun: cfg?.reconcile?.['max-proposals-per-run'] ?? undefined,
      now: new Date(),
      dryRun: true, // never write the candidate sidecar from the aggregator
    });
    if (error) return mkProbeError(phase, new Error(error)); // fail-open on engine error
    const floor = cfg?.reconcile?.['confidence-floor'] ?? 0.5;
    const surfaced = (Array.isArray(proposals) ? proposals : []).filter(
      (p) => typeof p.confidence === 'number' && p.confidence >= floor,
    );
    if (surfaced.length === 0) {
      return mkSkip(
        phase,
        `0 proposals above confidence floor (eligible=${summary?.eligible ?? 0}, floor=${floor})`,
        'reconcile-dry-run',
      );
    }
    const { targets, baselineRoot } = resolveEffectiveTargets({
      targets: cfg?.reconcile?.targets,
      baselineRoot: cfg?.['plan-baseline-path'],
    });
    if (targets.length === 0) {
      return mkSkip(
        phase,
        `${surfaced.length} proposal(s) above floor but no writable target remains`,
        'config-gate',
      );
    }
    return {
      ...mkRun(
        phase,
        `${surfaced.length} proposal(s) above confidence floor → targets: ${targets.join(', ')}`,
        'reconcile-dry-run',
      ),
      targets,
      baselineRoot,
    };
  } catch (err) {
    return mkProbeError(phase, err);
  }
}

// ---------------------------------------------------------------------------
// Report builder
// ---------------------------------------------------------------------------

/**
 * Build the compact one-line skip report from a plan.
 *
 * @param {PhaseDecision[]} plan
 * @returns {string}
 */
export function buildSkippedReport(plan) {
  const parts = (Array.isArray(plan) ? plan : []).map((d) => {
    const verb = d.run ? 'RUN' : 'skipped';
    return `${d.phase} ${verb} (${d.reason})`;
  });
  return `Tail plan: ${parts.join(' · ')}`;
}

// ---------------------------------------------------------------------------
// Main aggregator
// ---------------------------------------------------------------------------

/**
 * Compute the run/skip plan for the six session-end Phase 3.6.x tail phase ids
 * — four decided from live signals, two permanently retired (see the module
 * header). The plan keeps all six entries, in id order, so readers that index
 * by phase id are unaffected by the retirement.
 *
 * NEVER throws — each live phase probe fail-opens to `run: true`, and the
 * top-level guard converts any unexpected error into an all-run plan so the
 * coordinator runs the full tail rather than silently skipping it. The two
 * retired phases stay `run: false` even on that error path: fail-open exists to
 * avoid LOSING a phase, and a retired phase has no procedure left to lose.
 *
 * @param {object} args
 * @param {string}  args.repoRoot   Absolute repo root.
 * @param {object}  args.config     Parsed Session Config object (from parse-config.mjs).
 * @param {string|null} [args.sessionId] Current session id (for the 3.6.6 judged-set filter).
 * @param {string}  [args.platform] ACCEPTED AND IGNORED since the 3.6.5 retirement
 *   (2026-09-09) — the platform gate existed only for the Auto-Dream memory dir.
 *   Kept in the signature because live callers still pass it.
 * @param {string}  [args.memoryDir] ACCEPTED AND IGNORED, same reason as `platform`.
 * @returns {Promise<TailPlan>}
 */
export async function planTailPhases({ repoRoot, config, sessionId } = {}) {
  const cfg = config ?? {};
  try {
    const plan = await Promise.all([
      decideMemoryProposals({ repoRoot, cfg }),
      decideExpiredSweep({ repoRoot }),
      mkRetired('3.6.5'),
      decideSkillJudge({ repoRoot, cfg, sessionId }),
      mkRetired('3.6.7'),
      decideReconcile({ repoRoot, cfg }),
    ]);
    return { plan, skippedReport: buildSkippedReport(plan) };
  } catch (err) {
    // Top-level fail-open guard: run the full LIVE tail rather than lose it
    // silently. Retired phases are never resurrected by an error.
    const msg = err && err.message ? err.message : String(err);
    const plan = ['3.6.3', '3.6.4', '3.6.5', '3.6.6', '3.6.7', '3.6.8'].map((p) =>
      RETIRED_PHASES.has(p) ? mkRetired(p) : decision(p, true, `probe-error: ${msg}`, 'probe-error'),
    );
    return { plan, skippedReport: buildSkippedReport(plan) };
  }
}
