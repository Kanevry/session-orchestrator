/**
 * close-without-plan-flow.mjs — the whole `/close` without an own plan in one
 * call (GitLab #2321): write the `closed-without-plan` record, read this
 * session's Claude session registry entry, run the queue-mark re-check on the
 * own handover, and pick the closing sentence.
 *
 * Before, `skills/close/SKILL.md` spelled this out as five prose steps the model
 * had to derive and chain itself (pre-check, `--record-without-plan`, a `jq` over
 * `~/.claude/sessions/*.json`, `handover-queue-check.mjs --apply`, the sentence
 * rules). Measured 2026-11-28: every one of 14 `closed-without-plan` records that
 * day carried `foreign` — this is the normal fleet close, not an edge case.
 *
 * What stays with the model: the report to the navigator (fleet-protocol
 * § Rücklauf an den Navigator) and ending the answer with `closing_sentence`.
 * `--decline-own` carries the model's decision on `ownership-unproven` and
 * lets a legacy misplaced plan proceed when it predates this session.
 */

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveClaudeConfigDir } from '../claude-config-dir.mjs';
import { fleetIntegrationEnabled } from '../fleet-protocol.mjs';
import { spawnSync } from '../native-command.mjs';
import { readProcessLocalSessionIds } from '../session-identity/own-session.mjs';
import { recordCloseWithoutPlan } from './close-without-plan.mjs';

export const SENTENCE_READY = 'Bereit zum Schließen.';
export const SENTENCE_WAIT = 'Ich warte auf den nächsten Auftrag.';

/** Verdicts that are a `close-ohne-plan` stop: record, registry, queue check. */
const WITHOUT_PLAN_VERDICTS = new Set(['foreign', 'no-state', 'unexpected-status']);

const QUEUE_CHECK_SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'handover-queue-check.mjs');
// Below the Bash tool's 120 s default, so a slow queue never kills the whole call.
const QUEUE_CHECK_TIMEOUT_MS = 90_000;

/**
 * True when `pid` names a live process (`kill(pid, 0)`; EPERM is alive, it
 * only belongs to another user). pid <= 0 is never a process of its own:
 * `kill(0, 0)` would signal this process group and read as alive.
 *
 * @param {number|null} pid
 * @returns {boolean}
 */
function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * This session's own entry of the Claude Code session registry
 * (`<claude-config-dir>/sessions/<pid>.json` with `sessionId` equal to the native
 * id; `skills/_shared/fleet-protocol.md` § Flotten-Ordner und Session-Name).
 * `name` falls back to the first eight characters of `sessionId`, as that
 * section prescribes. Never throws.
 *
 * Several complete entries with the same `sessionId` (a resumed session leaves
 * its predecessor's file behind): only the one whose pid (`pid` field, else
 * the file name) is still alive counts. Its `startedAt` bounds the handover
 * search, so an older entry would hand a predecessor's handover over as this
 * session's. Zero or several live ones → `ambiguous`. An incomplete entry of
 * the same id also forces the liveness check: it may be this session's own,
 * so a single complete one beside it counts only while its pid is alive.
 * CEILING (BV-004): a file that does not parse names no id and cannot force
 * that check, so a lone complete predecessor beside an unparseable own file is
 * still taken. Revisit when the registry writer is seen leaving such files.
 *
 * @param {object} [opts]
 * @param {object} [opts.env=process.env]
 * @param {string} [opts.home]  home dir for the `~/.claude` default
 * @param {(pid: number|null) => boolean} [opts.isAlive]  injectable liveness probe
 * @returns {{ found: true, name: string, cwd: string, startedAt: number|string }
 *   | { found: false, reason: 'no-native-id'|'registry-unreadable'|'not-found'|'entry-incomplete'|'ambiguous' }}
 */
export function readOwnClaudeRegistryEntry({ env = process.env, home, isAlive = pidAlive } = {}) {
  const id = readProcessLocalSessionIds({ env })[0] ?? null;
  if (!id) return { found: false, reason: 'no-native-id' };
  // CLAUDE_CONFIG_DIR only when absolute, else ~/.claude (undefined home → default).
  const { dir } = resolveClaudeConfigDir(env, home);
  const sessionsDir = path.join(dir, 'sessions');
  let names;
  try {
    names = readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return { found: false, reason: 'registry-unreadable' };
  }
  const complete = [];
  let incomplete = 0;
  for (const f of names) {
    let entry;
    try {
      entry = JSON.parse(readFileSync(path.join(sessionsDir, f), 'utf8'));
    } catch {
      continue; // a half-written or foreign file is not this session's entry
    }
    if (entry?.sessionId !== id) continue;
    const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd : null;
    const startedAt = Number.isFinite(entry.startedAt) || (typeof entry.startedAt === 'string' && entry.startedAt.trim())
      ? entry.startedAt
      : null;
    if (!cwd || startedAt === null) {
      incomplete++;
      continue;
    }
    const filePid = /^\d+$/.test(f.slice(0, -5)) ? Number(f.slice(0, -5)) : null;
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id.slice(0, 8);
    complete.push({ pid: Number.isSafeInteger(entry.pid) ? entry.pid : filePid, name, cwd, startedAt });
  }
  if (complete.length === 0) return { found: false, reason: incomplete > 0 ? 'entry-incomplete' : 'not-found' };
  const pick = complete.length === 1 && incomplete === 0 ? complete : complete.filter((e) => isAlive(e.pid));
  if (pick.length !== 1) return { found: false, reason: 'ambiguous' };
  const { name, cwd, startedAt } = pick[0];
  return { found: true, name, cwd, startedAt };
}

/**
 * Run `handover-queue-check.mjs --apply --json` for the own handover as a child
 * process. The script runs `main()` on import and exports nothing, so it
 * cannot run in-process. Exit 3 is a result, not an error.
 *
 * @param {{ name: string, cwd: string, startedAt: number|string }} entry
 * @param {{ repo: string, navigatorCli?: string, env?: object }} opts
 * @returns {{ exit: number|null, file: string|null, unmarked: number|null, error?: string }}
 */
export function runQueueCheck(entry, { repo, navigatorCli, env = process.env }) {
  const args = [
    QUEUE_CHECK_SCRIPT, '--name', entry.name,
    '--fleet-dir', path.join(entry.cwd, '.orchestrator', 'runtime', 'fleet'),
    '--since', String(entry.startedAt), '--apply', '--repo', repo, '--json',
  ];
  if (navigatorCli) args.push('--navigator-cli', navigatorCli);
  const r = spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: QUEUE_CHECK_TIMEOUT_MS });
  let parsed;
  try {
    parsed = JSON.parse((r.stdout || '').trim().split('\n').pop() || 'null');
  } catch {
    parsed = null; // exit 2/4 print no JSON
  }
  const out = {
    exit: typeof r.status === 'number' ? r.status : null,
    file: typeof parsed?.file === 'string' ? parsed.file : null,
    unmarked: Number.isInteger(parsed?.unmarked) ? parsed.unmarked : null,
  };
  if (r.error) out.error = r.error.code ?? r.error.message;
  else if (out.exit !== 0 && out.exit !== 3) out.error = (r.stderr || '').trim().split('\n').pop() || `exit ${out.exit}`;
  // The child decides fleet integration from its own env; agree with it.
  if (parsed?.fleet === false) return { skipped: 'no-fleet' };
  return out;
}

/**
 * Closing sentence per `skills/close/SKILL.md` § `/close` ohne Plan — a
 * positive list: `Bereit zum Schließen.` only on `already-finalized`, `no-state`,
 * `unexpected-status`, or a `foreign` or explicitly declined
 * `ownership-unproven` STATE.md with `status: completed`, and only when the
 * queue check found an own handover (`file` not null) with exit 0.
 * Every other case (no handover, exit 3/2/4, a spawn error, any `skipped`,
 * a foreign active/paused plan) waits.
 *
 * @param {{ verdict: string, status?: string|null }} precheck
 * @param {{ exit?: number|null, file?: string|null, skipped?: string }} queueCheck
 * @param {boolean} [declined=false]  explicit decline of `ownership-unproven`
 * @returns {string}
 */
export function closingSentence(precheck, queueCheck, declined = false) {
  const v = precheck?.verdict;
  const verdictReady = v === 'already-finalized' || v === 'no-state' || v === 'unexpected-status'
    || ((v === 'foreign' || (declined && v === 'ownership-unproven')) && precheck?.status === 'completed');
  const handedOver = !queueCheck?.skipped && queueCheck?.exit === 0 && typeof queueCheck?.file === 'string';
  return verdictReady && handedOver ? SENTENCE_READY : SENTENCE_WAIT;
}

/**
 * The `--without-plan-close` flow of `scripts/close-precheck.mjs`.
 *
 * `already-finalized` writes no record (session-end already wrote the real
 * one) but still runs registry + queue check: SKILL.md demands an own handover
 * with exit 0 before `Bereit zum Schließen.` there too.
 * `ownership-unproven` requires an explicit decline. CEILING (BV-004): the
 * combined flow skips a misplaced legacy plan when its age cannot be proved
 * from its mtime and the session's own start evidence. Revisit when a legacy
 * plan with missing timestamps has a reliable source of ownership evidence.
 *
 * @param {object} opts
 * @param {string} opts.repoRoot
 * @param {object} opts.precheck  result of `classifyCloseState`
 * @param {string} opts.repo  owner-queue repo name
 * @param {string} [opts.navigatorCli]
 * @param {boolean} [opts.declineOwn=false]
 * @param {object} [opts.env=process.env]
 * @param {(precheck: object) => Promise<object>} [opts.record]  the record writer; injectable
 *   so the CLI writes once when `--record-without-plan` is also given
 * @returns {Promise<object>}  the `without_plan` object
 */
export async function closeWithoutPlan({
  repoRoot, precheck, repo, navigatorCli, declineOwn = false, env = process.env, record,
} = {}) {
  const verdict = precheck?.verdict;
  const misplacedOwnership = precheck?.misplacedState?.ownership;
  const legacyPlan = misplacedOwnership === 'legacy';
  if (misplacedOwnership === 'own' || (legacyPlan && !declineOwn)) return { skipped: 'misplaced-plan' };
  const finalized = verdict === 'already-finalized';
  const declined = declineOwn && verdict === 'ownership-unproven';
  if (!finalized && !declined && !WITHOUT_PLAN_VERDICTS.has(verdict)) {
    return { skipped: typeof verdict === 'string' ? verdict : 'unknown' };
  }

  let rec;
  if (finalized) {
    rec = { written: false, reason: 'already-finalized' };
  } else {
    // A throw below the writer must not cost the closing sentence: a second
    // `/close` (already-recorded) needs one just the same.
    try {
      rec = record
        ? await record(precheck)
        : await recordCloseWithoutPlan({ repoRoot, precheck, requireOlderLegacyPlan: legacyPlan, env });
    } catch {
      rec = { written: false, reason: 'internal-error' };
    }
  }
  if (legacyPlan && (rec.reason === 'misplaced-plan' || rec.reason === 'no-native-id')) {
    return { skipped: 'misplaced-plan' };
  }
  if (legacyPlan && rec.reason === 'internal-error') return { skipped: 'internal-error' };

  const registry = readOwnClaudeRegistryEntry({ env });
  let queueCheck;
  if (!fleetIntegrationEnabled({ env })) queueCheck = { skipped: 'no-fleet' };
  else if (!registry.found) queueCheck = { skipped: 'no-registry-entry' };
  else queueCheck = runQueueCheck(registry, { repo, navigatorCli, env });

  return {
    record: rec,
    registry,
    queue_check: queueCheck,
    wait_case: 'close-ohne-plan',
    closing_sentence: closingSentence(precheck, queueCheck, declined),
  };
}
