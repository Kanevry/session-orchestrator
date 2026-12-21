/**
 * session-end/tail-runner.mjs — the APPLY half of the Phase 3.6.x tail.
 *
 * `phase-skip.mjs` decides WHICH tail phases should run and is side-effect-free
 * by contract. Until now nothing was the other half for 3.6.4: the
 * Expired-Learnings Sweep was coordinator PROSE, so the dry-run decision was
 * computed on every close and the apply path was never mechanically reached.
 * Census (2026-09-09, `rg -n sweepExpiredLearnings scripts/ hooks/ skills/
 * tests/`): the only call sites were the definition itself, the `dryRun: true`
 * probe in `phase-skip.mjs`, the standalone CLI, and tests — no session-end
 * caller applied anything. Measured consequence across three consumer repos:
 * 0 sweeps ever applied, 628 learnings resident in the active stores.
 *
 * This module closes that gap and nothing else. It is deliberately NOT a
 * general tail executor:
 *
 *   - **3.6.3 Memory-Proposals** — AUQ-gated (the operator approves each
 *     proposal before it is written); `.claude/rules/ask-via-tool.md` AUQ-004
 *     puts the tool out of reach of anything but the coordinator thread.
 *   - **3.6.5 Auto-Dream** and **3.6.7 Auto-Dialectic** — both NUDGES that end
 *     in a subagent dispatch (memory-cleanup, `dialectic-deriver`); a library
 *     function cannot dispatch an agent.
 *   - **3.6.6 Skill-Judge** — needs a live LLM dispatch for the judgement.
 *   - **3.6.8 Reconcile** — the write is operator-approved per proposal (AUQ),
 *     which is the whole never-always-on firewall of Epic #693.
 *
 * So {@link runTailPhases} exists as the SEAM (one dispatch table, one result
 * shape) rather than as an abstraction over six phases that will never all be
 * mechanical. A future phase that becomes mechanical is added here; the five
 * above stay coordinator-executed by design, not by omission.
 *
 * Never-throws contract, and its DIRECTION is the opposite of `phase-skip.mjs`.
 * The planner fails OPEN (probe error → run the phase, because losing a phase
 * silently is worse than running it needlessly). A runner that writes to disk
 * must fail CLOSED: any error yields `{ran: false, reason: 'error'}` and the
 * close proceeds. Session close is the one thing that must never be blocked by
 * a best-effort maintenance sweep — a store that stays unswept for one more
 * session costs nothing; a close that aborts loses the session record.
 *
 * Second job since #2442: {@link runLearningLoopReport}, the read-only report
 * `hooks/on-session-end.mjs` writes at the end of every deep session. It
 * shares this module (not a new file) because it is the same tail, run
 * without `/close`: it counts what 3.6.4 and the housekeeping loop would act
 * on, and applies nothing.
 *
 * Plain Node ESM, no external deps.
 *
 * @typedef {Object} SweepResult
 * @property {boolean} ran            - true only when the store was actually rewritten.
 * @property {string}  [reason]       - why it did not run ('plan-skip' | 'no-plan' |
 *                                      'store-role-inbox' | 'error').
 * @property {string}  [error]        - error message, `reason === 'error'` only.
 * @property {number}  [scanned]      - entries read from the active store (ran only).
 * @property {number}  [archived]     - entries moved to the archive sidecar (ran only).
 * @property {number}  [malformed]    - unparseable store lines kept verbatim, never
 *                                      archived (ran only; a measured `0` when none).
 * @property {string}  [archivePath]  - the archive sidecar written to (ran only).
 */

import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { isMainModule } from '../is-main-module.mjs';

import { SKIPPED_STORE_ROLE_INBOX, sweepExpiredLearnings } from '../learnings/expiry-sweep.mjs';
import { resolveLearningsPaths } from './phase-skip.mjs';

/** Event name — a plain string literal so the events-schema census can see it. */
const SWEEP_EVENT = 'orchestrator.learnings.sweep_applied';

/** Payload marker for the producer, so the ledger separates it from the CLI. */
const SWEEP_SOURCE = 'session-end-3.6.4';

/**
 * Pull the decision for one phase id out of a `planTailPhases()` result.
 *
 * Accepts three shapes so callers need no adapter: the full
 * `{plan, skippedReport}` envelope, a bare `PhaseDecision[]`, or a single
 * `PhaseDecision` object. Anything else → `null` (treated as "no plan").
 *
 * @param {object|Array|undefined} plan
 * @param {string} phase
 * @returns {object|null}
 */
function findPhaseDecision(plan, phase) {
  if (!plan) return null;
  const list = Array.isArray(plan) ? plan : Array.isArray(plan.plan) ? plan.plan : null;
  if (list) return list.find((d) => d && d.phase === phase) ?? null;
  return plan.phase === phase ? plan : null;
}

/**
 * Emit the one sweep record. Best-effort by construction: a telemetry failure
 * never changes the caller's return value.
 *
 * The shape (lazy `events.mjs` import, explicit `repoRoot`, silent catch) is
 * copied from `_emitEvaluated` in `scripts/lib/express-path.mjs`. Both halves
 * are load-bearing: the lazy import keeps `platform.mjs`'s load-time filesystem
 * walk-up out of the static graph of a module the planner imports, and the
 * refusal to emit WITHOUT an explicit `repoRoot` prevents the `SO_PROJECT_DIR`
 * fallback from writing a synthetic record into whatever tree the ambient env
 * happens to resolve to (#941 — that mistake once landed a test record in the
 * operator's real fleet ledger).
 *
 * @param {{repoRoot: string, scanned: number, archived: number, malformed: number}} ctx
 * @returns {Promise<void>}
 */
async function emitSweepApplied({ repoRoot, scanned, archived, malformed }) {
  if (typeof repoRoot !== 'string' || repoRoot.trim() === '') {
    process.stderr.write(
      `tail-runner: skipped ${SWEEP_EVENT} — no repoRoot given; ` +
        'refusing the ambient SO_PROJECT_DIR destination (#941).\n',
    );
    return;
  }
  try {
    const { emitEvent, sessionAttribution } = await import('../events.mjs');
    await emitEvent(
      SWEEP_EVENT,
      { scanned, archived, malformed, source: SWEEP_SOURCE, ...sessionAttribution(repoRoot) },
      { repoRoot },
    );
  } catch {
    // Best-effort telemetry — the sweep already happened and its result is
    // authoritative whether or not the ledger accepted the record.
  }
}

/**
 * Phase 3.6.4 — apply the Expired-Learnings Sweep the planner decided on.
 *
 * Runs ONLY when the plan's 3.6.4 decision says `run === true`. Any other
 * shape (skip decision, phase absent, no plan at all) returns without touching
 * disk — the planner owns the decision, this function owns the write, and a
 * runner that re-derives the decision would be free to disagree with it.
 *
 * @param {object} args
 * @param {string} args.repoRoot            Absolute repo root.
 * @param {object|Array} [args.plan]        `planTailPhases()` result, its `plan`
 *                                          array, or the bare 3.6.4 decision.
 * @param {Date|number} [args.now]          Injectable clock (grace-window maths).
 * @param {number} [args.graceDays]         Override the 14-day grace window.
 * @param {boolean} [args.emit=true]        Set false to suppress the ledger record.
 * @returns {Promise<SweepResult>}          Never throws.
 */
export async function runExpiredSweep({ repoRoot, plan, now, graceDays, emit = true } = {}) {
  try {
    const decision = findPhaseDecision(plan, '3.6.4');
    if (!decision) return { ran: false, reason: 'no-plan' };
    if (decision.run !== true) {
      return { ran: false, reason: 'plan-skip', planReason: decision.reason };
    }
    if (typeof repoRoot !== 'string' || repoRoot.trim() === '') {
      return { ran: false, reason: 'error', error: 'runExpiredSweep: repoRoot is required' };
    }

    const { filePath, archivePath } = resolveLearningsPaths(repoRoot);
    const res = await sweepExpiredLearnings({
      filePath,
      archivePath,
      now,
      dryRun: false,
      ...(graceDays === undefined ? {} : { graceDays }),
    });

    // Inbox role (#1516): the sweep wrote nothing, so this is not a run and
    // emits no sweep_applied — that record's presence claims a rewrite.
    if (res?.skipped === SKIPPED_STORE_ROLE_INBOX) return { ran: false, reason: SKIPPED_STORE_ROLE_INBOX };

    const scanned = res?.scanned ?? 0;
    const archived = res?.archived ?? 0;
    // The sweep result omits `malformed` when the read found none, so absent IS
    // a measured 0 here — carried as a number like its two siblings (HR-105).
    const malformed = res?.malformed ?? 0;
    if (emit) await emitSweepApplied({ repoRoot, scanned, archived, malformed });

    return { ran: true, scanned, archived, malformed, archivePath: res?.archivePath ?? archivePath };
  } catch (err) {
    // Fail CLOSED (see the module header): a maintenance sweep must never be
    // able to block a session close.
    return { ran: false, reason: 'error', error: err && err.message ? err.message : String(err) };
  }
}

/**
 * Run every MECHANICAL phase of the session-end tail.
 *
 * Today that is exactly one — 3.6.4. See the module header for why 3.6.3 and
 * 3.6.5–3.6.8 stay coordinator-executed (AUQ-gated per
 * `.claude/rules/ask-via-tool.md` AUQ-004, or requiring a subagent dispatch a
 * library function cannot make). The keyed return shape is the seam: a caller
 * reads `result['3.6.4']` today and keeps compiling when a second phase lands.
 *
 * @param {object} args — forwarded verbatim to {@link runExpiredSweep}.
 * @returns {Promise<Record<string, SweepResult>>} Never throws.
 */
export async function runTailPhases({ repoRoot, plan, now, graceDays, emit } = {}) {
  return { '3.6.4': await runExpiredSweep({ repoRoot, plan, now, graceDays, emit }) };
}

// ---------------------------------------------------------------------------
// #2442 — the learning-loop REPORT at the end of a deep session
// ---------------------------------------------------------------------------

/**
 * Default soft deadline of {@link runLearningLoopReport}, measured from its
 * first line; the CLI entry takes `--budget-ms`.
 *
 * The HARD limit is the caller's: `hooks/on-session-end.mjs` runs this module
 * as a child process and kills it (`resolveLearningLoopTimeouts()`: 500 ms on
 * Codex with `--budget-ms 350`, 1000 ms on Cursor with 800, 3 s elsewhere
 * with 2500). The deadline sits
 * below the kill, so a slow run still writes a partial report instead of
 * being killed mid-way.
 *
 * CEILING (BV-004): checked BETWEEN steps, not a preemption — each step is
 * near-synchronous file work. Each step is bounded by its input instead (the
 * ledgers are read as a {@link LEARNING_LOOP_TAIL_BYTES} tail), so one step
 * overruns by at most its own cost; the steps after it are skipped and named
 * in `skipped_steps`. Revisit when `skipped_steps` shows up in
 * `orchestrator.learning_loop.reported` records.
 */
export const LEARNING_LOOP_BUDGET_MS = 350;

/** The rule sweep's horizon — the same 7 days the housekeeping loop uses (#1779). */
const LEARNING_LOOP_RULES_HORIZON_DAYS = 7;

/**
 * Bytes read from the END of each evolve input ledger. NAMED CEILING (BV-004):
 * the evolve analyzers then see only the most recent records (events.jsonl at
 * ~300 B/record: ~3,500 records). `/evolve analyze` still reads the whole files;
 * this report is a pointer to it, not its replacement.
 */
const LEARNING_LOOP_TAIL_BYTES = 1024 * 1024;

/**
 * The analyzer types of `skills/evolve/references/evolve-analyze-mode.md`
 * Step 3.2 that are PROSE heuristics (the coordinator applies them by reading),
 * so no hook can run them. Only types 7-9 are code.
 */
const EVOLVE_PROSE_ANALYZERS = Object.freeze([
  'fragile-file', 'effective-sizing', 'recurring-issue',
  'scope-guidance', 'deviation-pattern', 'stagnation-class-frequency',
]);

/**
 * Parse the JSON lines in the last {@link LEARNING_LOOP_TAIL_BYTES} of `file`.
 * A missing file is `[]`; a cut first line and unparseable lines are dropped.
 *
 * @param {string} file
 * @param {(file: string, maxBytes: number) => {text: string, partialFirstLine: boolean}} readTailWindow
 * @returns {object[]}
 */
function readJsonlTail(file, readTailWindow) {
  let win;
  try {
    win = readTailWindow(file, LEARNING_LOOP_TAIL_BYTES);
  } catch {
    return [];
  }
  const lines = win.text.split('\n');
  if (win.partialFirstLine) lines.shift();
  const out = [];
  for (const line of lines) {
    if (line.trim() === '') continue;
    try {
      const rec = JSON.parse(line);
      if (rec && typeof rec === 'object' && !Array.isArray(rec)) out.push(rec);
    } catch { /* torn or foreign line — not this report's to repair */ }
  }
  return out;
}

/**
 * The mechanical half of the learning loop, as a REPORT (#2442, owner decision
 * queue #19400): at the end of a deep session, count what the housekeeping loop
 * would act on, and write it to one ignored file. Nothing here decides or
 * writes a learning, a rule or a ledger — the lead decides what becomes a rule.
 *
 * Steps, in this order, each read-only:
 *   - `reconcile`       — {@link import('../reconcile/backlog.mjs').countReconcileBacklog}
 *   - `rules_sweep`     — `planRuleExpirySweep` (the plan only; `applyRuleExpirySweep` is never loaded)
 *   - `learnings_sweep` — `sweepExpiredLearnings({ dryRun: true })` (no write, no lock)
 *   - `evolve`          — the three CODE analyzers of `/evolve analyze` (types 7-9)
 *     over the tails of events/sessions/autopilot/skill-judgments ledgers; the
 *     six prose analyzers are listed as not run. No LLM.
 *
 * The report lands in `<ledger root>/.orchestrator/tmp/learning-loop/<id>.json`:
 * `.orchestrator/tmp/` is gitignored here and in every bootstrapped repo
 * (`skills/bootstrap/_shared-template.md` § store-lock-ignore), while
 * `.orchestrator/metrics/*.jsonl` is versioned in consumer repos. The ledger
 * root maps a linked worktree to its main checkout, so the report outlives the
 * worktree. Keyed by session id and overwritten, so a session that ends twice
 * leaves one file. CEILING (BV-004): nothing deletes old reports — one small
 * JSON file per deep session. Revisit when the directory passes 1,000 files.
 *
 * Never throws. The caller owns the decision whether this session is deep and
 * the `orchestrator.learning_loop.reported` emit; this returns the counts.
 *
 * @param {object} args
 * @param {string} args.repoRoot           absolute root of the ending session
 * @param {string} args.sessionId          raw session id (file name + report field)
 * @param {string|null} [args.semanticSessionId]
 * @param {number} [args.budgetMs]         deadline, default {@link LEARNING_LOOP_BUDGET_MS}
 * @param {Date|number} [args.now]         injectable clock
 * @param {boolean} [args.write=true]      false: compute only, write no file
 * @returns {Promise<{ran: boolean, reason?: string, steps?: object, skipped_steps?: string[],
 *   failed_steps?: string[], evolve_candidates?: number, report_path?: string|null,
 *   duration_ms?: number, budget_ms?: number}>}
 */
export async function runLearningLoopReport({
  repoRoot,
  sessionId,
  semanticSessionId = null,
  budgetMs = LEARNING_LOOP_BUDGET_MS,
  now,
  write = true,
} = {}) {
  // `started` is the wall-clock fallback for report timestamps; the budget and
  // duration_ms run on the monotonic clock so a clock jump neither skips steps
  // nor stretches the run (#2463 A).
  const started = Date.now();
  const t0 = performance.now();
  try {
    if (typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot)) return { ran: false, reason: 'no-repo-root' };
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) {
      return { ran: false, reason: 'no-session-id' };
    }
    const deadline = t0 + budgetMs;
    const nowMs = now instanceof Date ? now.getTime() : typeof now === 'number' ? now : started;
    const steps = {};
    const details = {};
    const skipped = [];
    const failed = [];
    const step = async (name, fn) => {
      if (performance.now() > deadline) { skipped.push(name); return; }
      try {
        const res = await fn();
        steps[name] = res.counts;
        if (res.detail !== undefined) details[name] = res.detail;
      } catch (err) {
        failed.push(name);
        details[name] = { error: String(err?.message ?? err).slice(0, 300) };
      }
    };

    await step('reconcile', async () => {
      const { countReconcileBacklog } = await import('../reconcile/backlog.mjs');
      const c = countReconcileBacklog({ repoRoot, now: nowMs });
      return { counts: { eligible: c.eligible, already_materialized: c.alreadyMaterialized, backlog: c.backlog } };
    });

    await step('rules_sweep', async () => {
      const { planRuleExpirySweep } = await import('../reconcile/rule-expiry-sweep.mjs');
      const plan = await planRuleExpirySweep({
        repoRoot, now: nowMs, horizonDays: LEARNING_LOOP_RULES_HORIZON_DAYS, includeCurrentExpiry: true,
      });
      const count = (action) => plan.plans.filter((p) => p.action === action).length;
      // Names and meaning of `summarize()` in scripts/sweep-expired-rules.mjs:
      // `files_scanned` counts the planned files (unreadable ones and ones
      // without provenance are only in `skipped`), `header_raises` is a SUBSET
      // of `rewrites`.
      return {
        counts: {
          horizon_days: LEARNING_LOOP_RULES_HORIZON_DAYS,
          files_scanned: plan.plans.length,
          expired_entries: plan.plans.reduce((n, p) => n + p.expiredPairIds.length, 0),
          rewrites: count('rewrite'),
          header_raises: plan.plans.filter((p) => p.reason === 'header-raise').length,
          deletes: count('delete'),
          skipped: plan.skipped.length,
        },
        detail: {
          // Legacy expired counts use the horizon. Only the local report
          // separates current expiry from that selection, never the webhook.
          plans: plan.plans.map((p) => ({
            file: p.file, action: p.action, reason: p.reason ?? null,
            expired: p.expiredPairIds.length, current: p.currentExpiry ?? null,
          })),
          skipped: plan.skipped,
        },
      };
    });

    await step('learnings_sweep', async () => {
      const { filePath, archivePath } = resolveLearningsPaths(repoRoot);
      const res = await sweepExpiredLearnings({ filePath, archivePath, now: nowMs, dryRun: true });
      return { counts: { scanned: res?.scanned ?? 0, would_archive: res?.archived ?? 0, malformed: res?.malformed ?? 0 } };
    });

    let candidates = [];
    await step('evolve', async () => {
      const [{ readTailWindow }, { eventsFilePath }, { resolveEventsLedgerRoot }, { resolveLedgerPath },
        { detectHardwarePatterns }, autopilotEff, autonomy] = await Promise.all([
        import('../tail-window.mjs'), import('../events.mjs'), import('../platform.mjs'), import('../ledger-path.mjs'),
        import('../hardware-pattern-detector.mjs'), import('../evolve/autopilot-effectiveness.mjs'),
        import('../evolve/autonomy-verdict.mjs'),
      ]);
      const events = readJsonlTail(eventsFilePath(repoRoot), readTailWindow);
      const sessions = readJsonlTail(path.join(resolveEventsLedgerRoot(repoRoot), '.orchestrator', 'metrics', 'sessions.jsonl'), readTailWindow);
      const autopilotRuns = readJsonlTail(resolveLedgerPath('.orchestrator/metrics/autopilot.jsonl', repoRoot), readTailWindow);
      const judgments = readJsonlTail(resolveLedgerPath('.orchestrator/metrics/skill-judgments.jsonl', repoRoot), readTailWindow);
      const nowIso = new Date(nowMs).toISOString();
      const byType = {
        'hardware-pattern': detectHardwarePatterns({ events }),
        'autopilot-effectiveness': autopilotEff.analyze(autopilotRuns, sessions, { now: nowIso }),
        'autonomy-verdict': autonomy.analyze(autopilotRuns, sessions, judgments, { now: nowIso }),
      };
      candidates = Object.entries(byType).flatMap(([type, list]) => list.map((c) => ({ analyzer: type, candidate: c })));
      return {
        counts: { analyzers_run: Object.keys(byType).length, candidates: candidates.length },
        detail: {
          inputs: { events: events.length, sessions: sessions.length, autopilot_runs: autopilotRuns.length, skill_judgments: judgments.length, tail_bytes: LEARNING_LOOP_TAIL_BYTES },
          analyzers_run: Object.keys(byType),
          analyzers_not_run: EVOLVE_PROSE_ANALYZERS,
          analyzers_not_run_why: 'prose heuristics, applied only by /evolve analyze',
          thresholds: 'DEFAULT_THRESHOLDS (Session Config resource-thresholds not read here)',
        },
      };
    });

    let reportPath = null;
    if (write) {
      const [{ resolveEventsLedgerRoot }, { writeJsonAtomic }] = await Promise.all([
        import('../platform.mjs'), import('../io.mjs'),
      ]);
      const ledgerRoot = resolveEventsLedgerRoot(repoRoot);
      const rel = path.join('.orchestrator', 'tmp', 'learning-loop', `${sessionId}.json`);
      const abs = path.join(ledgerRoot, rel);
      const report = {
        schema_version: 1,
        generated_at: new Date().toISOString(),
        session_id: sessionId,
        ...(semanticSessionId ? { semantic_session_id: semanticSessionId } : {}),
        session_type: 'deep',
        note: 'Report only. Nothing was written to learnings, rules or any ledger. ' +
          'The lead decides what becomes a rule: /evolve analyze, /reconcile, sweep-expired-rules --apply.',
        steps,
        skipped_steps: skipped,
        failed_steps: failed,
        details,
        evolve_candidates: candidates,
        evolve_output: candidates.length === 0
          ? 'empty — the three code analyzers produced no candidate'
          : `${candidates.length} candidate(s) from the code analyzers`,
        budget_ms: budgetMs,
        duration_ms: Math.round(performance.now() - t0),
      };
      await writeJsonAtomic(abs, report);
      reportPath = rel.split(path.sep).join('/');
    }

    return {
      ran: true,
      steps,
      skipped_steps: skipped,
      failed_steps: failed,
      evolve_candidates: candidates.length,
      report_path: reportPath,
      duration_ms: Math.round(performance.now() - t0),
      budget_ms: budgetMs,
    };
  } catch (err) {
    return { ran: false, reason: 'error', error: String(err?.message ?? err).slice(0, 300), duration_ms: Math.round(performance.now() - t0) };
  }
}

/**
 * Child-process entry for `hooks/on-session-end.mjs` (#2442). The hook runs the
 * report out of process so its kill timeout is a real hard limit, and so this
 * module's import graph (`phase-skip.mjs` → reconcile engine, and
 * `rule-expiry-sweep.mjs` → `sanitize.mjs` → validators) never joins the
 * hook's own. Output is JSON on stdout, always (`--json` is accepted for the
 * CLI convention): the counts of {@link runLearningLoopReport}, never the
 * candidates, which stay in the report file.
 *
 *   node scripts/lib/session-end/tail-runner.mjs --learning-loop-report \
 *     --repo-root <abs> --session-id <raw id> [--semantic-session-id <id>] [--budget-ms N] [--json]
 *
 * Exit codes: 0 report ran or was refused (see `ran`/`reason`); 1 usage error.
 */
if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const opts = {};
  let usage = argv[0] !== '--learning-loop-report' ? 'first argument must be --learning-loop-report' : null;
  for (let k = 1; k < argv.length && !usage; k += 1) {
    const flag = argv[k];
    if (flag === '--json') continue;
    const value = argv[k + 1];
    if (typeof value !== 'string' || value.startsWith('--')) { usage = `${flag} needs a value`; break; }
    k += 1;
    if (flag === '--repo-root') opts.repoRoot = value;
    else if (flag === '--session-id') opts.sessionId = value;
    else if (flag === '--semantic-session-id') opts.semanticSessionId = value;
    else if (flag === '--budget-ms' && Number.isSafeInteger(Number(value)) && Number(value) > 0) opts.budgetMs = Number(value);
    else usage = `unknown or invalid argument: ${flag}`;
  }
  if (usage) {
    process.stderr.write(`tail-runner: ${usage}\n`);
    process.exit(1);
  }
  const res = await runLearningLoopReport(opts);
  process.stdout.write(`${JSON.stringify(res)}\n`);
}
