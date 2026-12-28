#!/usr/bin/env node
/**
 * issue-balance.mjs — print this session's issue balance for the session-end
 * Phase 6 Final Report (#1947). Logic: `scripts/lib/issue-balance.mjs`.
 *
 * Usage:
 *   node scripts/issue-balance.mjs --record <file> [--close-results <file>]
 *        [--session-id <id>] [--raw-session-id <id>] [--vcs gitlab|github]
 *        [--no-repo] [--json] [--repo-root <dir>]
 *        [--done <n>] [--followups <n>] [--finding-session]
 *   node scripts/issue-balance.mjs --rest <items.json> [--rounds-run <n>]
 *        [--skip <reason>] [--raw-session-id <id>] [--repo-root <dir>]
 *   node scripts/issue-balance.mjs --budget [--session-type <type>] [--repo-root <dir>]
 *
 *   --record          JSON file holding the in-memory session record
 *                     (the one Phase 3.7 appends to sessions.jsonl)
 *   --close-results   stdout of `issue-close-strip-labels.mjs --close`
 *                     (one JSON object per line); a missing file falls back
 *                     to `issues_closed` of the record, a malformed one is
 *                     reported "nicht messbar"
 *   --no-repo         skip the "Repo heute" VCS read
 *   --done            wave checkpoint: issues finished so far (none closed yet)
 *   --followups       how many of the created issues are follow-ups; more than
 *                     were created, or no measured total: not printed, with a
 *                     warning on stderr
 *   --finding-session discovery/audit/ux-grill: a plus balance gets no hint
 *   --rest            JSON array of rests (#2174); prints the plan as JSON.
 *                     Reads `issue-budget.rest-waves` and, with the raw session
 *                     id, this session's context against
 *                     `context-threshold.prepare-k` (no limit when
 *                     `context-threshold.enabled: false`).
 *   --budget          session-start: print the effective issue budget (#2174),
 *                     always as one line of text
 *   --session-type    with --budget: the type of the session that is starting.
 *                     STATE.md may still name the previous session's type then.
 *
 * Exit codes: 0 printed (any measurement state), 1 bad arguments or an
 * unreadable --rest file.
 * Never exits non-zero for an unmeasurable value — that is reported in the line.
 */

import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { isMainModule } from './lib/is-main-module.mjs';
import { reconcileIssueBudget } from './lib/issue-budget-reconcile.mjs';
import {
  computeIssueBalance,
  fetchRepoToday,
  formatIssueBalance,
  formatIssueBudget,
  readCloseResults,
  planRestWave,
} from './lib/issue-balance.mjs';
import { _parseContextThreshold } from './lib/config/context-threshold.mjs';
import { resolveInstructionFile } from './lib/common.mjs';
import { measureContext } from './lib/context-threshold.mjs';
import { loadIssueBudgetConfig, resolveMaxPerSession } from './lib/issue-budget.mjs';
import { locateOwnTranscript } from './lib/transcript-locate.mjs';

/** `undefined` → null; anything but a non-negative integer → NaN. */
function count(value) {
  if (value === undefined) return null;
  return /^\d+$/.test(value) ? Number(value) : NaN;
}

/** Plan the rest wave (#2174). @returns {number} exit code */
function restPlan({ repoRoot, values }) {
  let items;
  try {
    items = JSON.parse(readFileSync(values.rest, 'utf8'));
  } catch {
    items = null;
  }
  const roundsRun = count(values['rounds-run']) ?? 0;
  if (!Array.isArray(items) || !items.every((i) => i && typeof i === 'object') || Number.isNaN(roundsRun)) {
    process.stderr.write('issue-balance: --rest needs a JSON array of objects, --rounds-run an integer >= 0\n');
    return 1;
  }
  let markdown = '';
  try {
    const file = resolveInstructionFile(repoRoot);
    if (file) markdown = readFileSync(file.path, 'utf8');
  } catch { /* defaults */ }
  const transcript = locateOwnTranscript({ uuid: values['raw-session-id'], projectRoot: repoRoot });
  const measurement = measureContext(transcript?.path);
  const threshold = _parseContextThreshold(markdown);
  const budget = loadIssueBudgetConfig(repoRoot);
  const plan = planRestWave({
    items,
    restWaves: budget['rest-waves'],
    smallFindings: budget['small-findings'],
    roundsRun,
    skip: values.skip ?? null,
    context: {
      tokens: measurement.status === 'measured' ? measurement.tokens : null,
      prepareK: threshold.enabled ? threshold['prepare-k'] : null,
    },
  });
  process.stdout.write(`${JSON.stringify(plan)}\n`);
  return 0;
}

/** Print the effective issue budget (#2174). @returns {number} exit code */
function budgetLine({ repoRoot, sessionType }) {
  const config = loadIssueBudgetConfig(repoRoot);
  if (sessionType) config['max-per-session'] = resolveMaxPerSession(config, sessionType);
  // The loader answers an unreadable file with its defaults and says nothing.
  let unreadable = false;
  try {
    const file = resolveInstructionFile(repoRoot);
    if (file) readFileSync(file.path, 'utf8');
  } catch {
    unreadable = true;
  }
  process.stdout.write(`${formatIssueBudget({ config, unreadable })}\n`);
  return 0;
}

/** @param {string[]} argv @returns {number} */
export function main(argv = process.argv.slice(2)) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        record: { type: 'string' },
        'close-results': { type: 'string' },
        'session-id': { type: 'string' },
        'raw-session-id': { type: 'string' },
        vcs: { type: 'string' },
        'no-repo': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        done: { type: 'string' },
        followups: { type: 'string' },
        'finding-session': { type: 'boolean', default: false },
        rest: { type: 'string' },
        'rounds-run': { type: 'string' },
        skip: { type: 'string' },
        budget: { type: 'boolean', default: false },
        'session-type': { type: 'string' },
        'repo-root': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
    }));
  } catch (err) {
    process.stderr.write(`issue-balance: ${err.message}\n`);
    return 1;
  }
  if (values.help) {
    process.stdout.write('Usage: issue-balance --record <file> [--close-results <file>] [--session-id <id>] [--raw-session-id <id>] [--vcs gitlab|github] [--no-repo] [--json] [--done n] [--followups n] [--finding-session] | --rest <file> [--rounds-run n] [--skip reason] | --budget [--session-type type]\n');
    return 0;
  }
  const repoRoot = values['repo-root'] ?? process.cwd();
  if (values.budget) return budgetLine({ repoRoot, sessionType: values['session-type'] });
  if (values.rest) return restPlan({ repoRoot, values });
  const done = count(values.done);
  const followups = count(values.followups);
  if (Number.isNaN(done) || Number.isNaN(followups)) {
    process.stderr.write('issue-balance: --done and --followups need an integer >= 0\n');
    return 1;
  }
  let record = null;
  if (values.record) {
    try {
      record = JSON.parse(readFileSync(values.record, 'utf8'));
    } catch {
      // An unreadable record must not read as "0 created": mark the field so.
      record = { issues_created: 'unreadable', issues_closed: 'unreadable' };
    }
  }
  const reconcile = reconcileIssueBudget({
    repoRoot,
    record,
    sessionId: values['session-id'] ?? null,
    rawSessionId: values['raw-session-id'] ?? null,
  });
  const now = new Date();
  const repoToday = values['no-repo'] ? null : fetchRepoToday({ repoRoot, vcs: values.vcs ?? null, now });
  const balance = computeIssueBalance({
    record,
    reconcile,
    closeResults: readCloseResults(values['close-results']),
    repoToday,
    now,
    done,
    followups,
    findingSession: values['finding-session'],
  });
  if (followups !== null && balance.followups === null) {
    const why = Number.isInteger(balance.created.value)
      ? `exceeds the ${balance.created.value} created issue(s)`
      : 'has no measured number of created issues to compare with';
    process.stderr.write(`issue-balance: --followups ${followups} ${why}, not printed\n`);
  }
  process.stdout.write(values.json ? `${JSON.stringify(balance)}\n` : `${formatIssueBalance(balance)}\n`);
  return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main();
