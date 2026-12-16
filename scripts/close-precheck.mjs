#!/usr/bin/env node
/**
 * close-precheck.mjs — classify `<state-dir>/STATE.md` before `/close` hands
 * off to session-end (#1661). Logic: `lib/session-end/close-precheck.mjs`.
 *
 * Usage:
 *   node scripts/close-precheck.mjs [--repo-root <dir>] [--state-dir <dir>] [--confirm-own <token>] [--record-without-plan]
 *        [--without-plan-close --repo <repo> [--decline-own] [--navigator-cli <path>]]
 *
 * `--confirm-own` takes the 16-hex `confirmToken` of an `ownership-unproven`
 * result and confirms that STATE.md as this session's while unchanged (#1718).
 *
 * Prints one JSON object: `verdict`, `runsSessionEnd`, `ownership`, `status`,
 * `stateSessionId`, `ownSessionIds`, `statePath`, optional `reason`; with
 * `ownership-unproven` also `wouldRun`, `confirmToken`, `session`, `startedAt`,
 * including when ownership is explicitly declined;
 * with `no-state` / `foreign` and an open plan under `.orchestrator/STATE.md`
 * also `misplacedState` (`path`, `status`, `session`, `stateSessionId`,
 * `ownership`, #1790).
 * `--record-without-plan` (#1762): when the verdict does not hand off to
 * session-end, write this session's `status: closed-without-plan` record to
 * `sessions.jsonl` (`lib/session-end/close-without-plan.mjs`) and add its result
 * as `record` (`written`, `verified`, `reason`, `session_id`, `raw_session_id`, `path`,
 * and `misplaced_path` when a misplaced plan was found but does not suppress it).
 * Without the flag the output is unchanged.
 * `--without-plan-close` (#2321): the whole `/close` without an own plan in one
 * call (`lib/session-end/close-without-plan-flow.mjs`): on `foreign`, `no-state`,
 * `unexpected-status` (no own/legacy `misplacedState`) it writes the record,
 * reads this session's Claude registry entry, runs
 * `handover-queue-check.mjs --apply` on the own handover and adds
 * `without_plan: { record, registry, queue_check, wait_case, closing_sentence }`;
 * on a `foreign` active/paused plan also `owner: { state, reason }` (`ended`,
 * `live` or `unknown`, #2451): only `ended` lets `closing_sentence` be the ready one;
 * on `already-finalized` the same without a record; on every other verdict
 * `without_plan: { skipped }`. Needs `--repo`; `--navigator-cli` is passed on.
 * `--decline-own` (#2325) needs `--without-plan-close`. It also enables the
 * flow for `ownership-unproven` and legacy misplaced plans older than this session.
 * Exit 0 for every verdict (a stop is an answer, not an error; Claude Code
 * marks every non-zero exit as a tool failure) · 2 usage error.
 */

import { classifyCloseState, RUNS_SESSION_END } from './lib/session-end/close-precheck.mjs';
import { recordCloseWithoutPlan } from './lib/session-end/close-without-plan.mjs';
import { closeWithoutPlan } from './lib/session-end/close-without-plan-flow.mjs';

function parseArgs(argv) {
  const out = {
    repoRoot: process.cwd(), stateDir: undefined, confirmToken: undefined,
    recordWithoutPlan: false, withoutPlanClose: false, declineOwn: false, repo: undefined, navigatorCli: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--repo-root' || a === '--state-dir') {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value`);
      if (a === '--repo-root') out.repoRoot = v; else out.stateDir = v;
    } else if (a === '--confirm-own') {
      const v = argv[++i];
      if (!v || !/^[0-9a-f]{16}$/.test(v)) throw new Error('--confirm-own needs a 16-hex token');
      out.confirmToken = v;
    } else if (a === '--record-without-plan') {
      out.recordWithoutPlan = true;
    } else if (a === '--without-plan-close') {
      out.withoutPlanClose = true;
    } else if (a === '--decline-own') {
      out.declineOwn = true;
    } else if (a === '--repo' || a === '--navigator-cli') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${a} needs a value`);
      if (a === '--repo') out.repo = v; else out.navigatorCli = v;
    } else if (a === '--help' || a === '-h') {
      out.help = true;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (out.withoutPlanClose && !out.repo) throw new Error('--without-plan-close needs --repo');
  if (out.declineOwn && !out.withoutPlanClose) throw new Error('--decline-own needs --without-plan-close');
  if (!out.withoutPlanClose && (out.repo || out.navigatorCli)) throw new Error('--repo and --navigator-cli need --without-plan-close');
  return out;
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err) {
  process.stderr.write(`close-precheck: ${err.message}\n`);
  process.exit(2);
}
if (args.help) {
  process.stdout.write('Usage: node scripts/close-precheck.mjs [--repo-root <dir>] [--state-dir <dir>] [--confirm-own <token>] [--record-without-plan] [--without-plan-close --repo <repo> [--decline-own] [--navigator-cli <path>]]\n'
    + '  --decline-own needs --without-plan-close and allows a close on ownership-unproven or a legacy misplaced plan older than this session.\n');
  process.exit(0);
}

const result = classifyCloseState({ repoRoot: args.repoRoot, stateDir: args.stateDir, confirmToken: args.confirmToken });
const out = { ...result, runsSessionEnd: RUNS_SESSION_END.has(result.verdict) };
if (args.recordWithoutPlan && !out.runsSessionEnd) {
  // recordCloseWithoutPlan answers every expected failure with a reason, but a
  // throw from below it (ledger-root resolution, registry) must not cost the
  // caller the verdict: the verdict is what `/close` acts on, the record is
  // secondary.
  try {
    out.record = await recordCloseWithoutPlan({
      repoRoot: args.repoRoot, precheck: result, requireOlderLegacyPlan: args.declineOwn,
    });
  } catch {
    out.record = { written: false, reason: 'internal-error' };
  }
}
if (args.withoutPlanClose) {
  // With --record-without-plan as well, the flow reuses that record instead of
  // writing a second time (the second call would only answer already-recorded).
  const record = out.record !== undefined ? async () => out.record : undefined;
  try {
    out.without_plan = await closeWithoutPlan({
      repoRoot: args.repoRoot, precheck: result, repo: args.repo, navigatorCli: args.navigatorCli,
      declineOwn: args.declineOwn, record,
    });
  } catch {
    out.without_plan = { skipped: 'internal-error' };
  }
}
process.stdout.write(`${JSON.stringify(out)}\n`);
