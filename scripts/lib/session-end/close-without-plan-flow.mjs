/**
 * close-without-plan-flow.mjs — the whole `/close` without an own plan in one
 * call (GitLab #2321): write the `closed-without-plan` record, read this
 * session's Claude session registry entry, run the queue-mark re-check on the
 * own handover, and pick the closing sentence.
 *
 * Before, `skills/close/SKILL.md` spelled this out as five prose steps the model
 * had to derive and chain itself (pre-check, `--record-without-plan`, a `jq` over
 * `sessions/*.json` under the active Claude config directory, `handover-queue-check.mjs --apply`, the sentence
 * rules). Measured 2026-11-28: every one of 14 `closed-without-plan` records that
 * day carried `foreign` — this is the normal fleet close, not an edge case.
 *
 * What stays with the model: the report to the navigator (fleet-protocol
 * § Rücklauf an den Navigator) and ending the answer with `closing_sentence`.
 * `--decline-own` carries the model's decision on `ownership-unproven` and
 * lets a legacy misplaced plan proceed when it predates this session.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveClaudeConfigDir } from '../claude-config-dir.mjs';
import { fleetIntegrationEnabled } from '../fleet-protocol.mjs';
import { readJsonlFile } from '../io.mjs';
import { spawnSync } from '../native-command.mjs';
import { resolveEventsLedgerRoot } from '../platform.mjs';
import { findRecordedSession, isUuid } from '../session-close-backfill.mjs';
import { readProcessLocalSessionIds } from '../session-identity/own-session.mjs';
import { activeDir, handBackSessionMode, readRegistryStrict, registryEntryLiveness } from '../session-registry.mjs';
import { readRealEnd, recordCloseWithoutPlan } from './close-without-plan.mjs';

export const SENTENCE_READY = 'Bereit zum Schließen.';
export const SENTENCE_WAIT = 'Ich warte auf den nächsten Auftrag.';

/** Verdicts that are a `close-ohne-plan` stop: record, registry, queue check. */
const WITHOUT_PLAN_VERDICTS = new Set(['foreign', 'no-state', 'unexpected-status']);

// A function, not a constant: computed at load time it is a side effect that keeps
// the edition bundler from folding this module into an existing shared chunk, and
// the edition is at its file limit (#2451, `MAX_FILES` in openai-skills/claude-full.mjs).
const queueCheckScript = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'handover-queue-check.mjs');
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
 * Every file of the Claude Code session registry. `entry` is null when the
 * file does not parse to an object; `pid` is the entry's own, else the one the
 * file name carries, else null. Never throws.
 *
 * @param {{ env: object, home?: string }} opts
 * @returns {Array<{ pid: number|null, entry: object|null }>|null}  null when the directory cannot be listed
 */
function readClaudeRegistry({ env, home }) {
  // CLAUDE_CONFIG_DIR only when absolute, else ~/.claude (undefined home → default).
  const sessionsDir = path.join(resolveClaudeConfigDir(env, home).dir, 'sessions');
  let names;
  try {
    names = readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
  } catch {
    return null;
  }
  return names.map((f) => {
    let entry = null;
    try {
      const parsed = JSON.parse(readFileSync(path.join(sessionsDir, f), 'utf8'));
      if (parsed && typeof parsed === 'object') entry = parsed;
    } catch { /* a half-written or foreign file: entry stays null */ }
    const filePid = /^\d+$/.test(f.slice(0, -5)) ? Number(f.slice(0, -5)) : null;
    return { pid: Number.isSafeInteger(entry?.pid) ? entry.pid : filePid, entry };
  });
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
  const files = readClaudeRegistry({ env, home });
  if (!files) return { found: false, reason: 'registry-unreadable' };
  const complete = [];
  let incomplete = 0;
  for (const { pid, entry } of files) {
    if (entry?.sessionId !== id) continue;
    const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() ? entry.cwd : null;
    const startedAt = Number.isFinite(entry.startedAt) || (typeof entry.startedAt === 'string' && entry.startedAt.trim())
      ? entry.startedAt
      : null;
    if (!cwd || startedAt === null) {
      incomplete++;
      continue;
    }
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id.slice(0, 8);
    complete.push({ pid, name, cwd, startedAt });
  }
  if (complete.length === 0) return { found: false, reason: incomplete > 0 ? 'entry-incomplete' : 'not-found' };
  const pick = complete.length === 1 && incomplete === 0 ? complete : complete.filter((e) => isAlive(e.pid));
  if (pick.length !== 1) return { found: false, reason: 'ambiguous' };
  const { name, cwd, startedAt } = pick[0];
  return { found: true, name, cwd, startedAt };
}

/**
 * The fast half of the owner measurement: Claude registry pids and heartbeat.
 *
 * @param {string} id
 * @param {{ env?: object, home?: string, isAlive?: (pid: number|null) => boolean }} [opts]
 * @returns {Promise<{ live: string|null, files: Array<object>|null, mine: Array<object>,
 *   beatNames: string[]|null, hasBeat: boolean }>}  `live` is the reason of a positive sign
 */
async function probeOwnerProcess(id, { env = process.env, home, isAlive = pidAlive } = {}) {
  const files = readClaudeRegistry({ env, home });
  const mine = (files ?? []).filter((f) => f.entry?.sessionId === id);
  let beatNames = null;
  try {
    // Listed here, not only via readRegistryStrict(): that one reads a missing
    // directory as "no entries" and skips a corrupt entry silently.
    beatNames = readdirSync(activeDir());
  } catch { /* stays null: not measured */ }
  const hasBeat = beatNames?.includes(`${id}.json`) ?? false;
  let live = null;
  if (mine.some((f) => isAlive(f.pid))) live = 'claude-pid-alive';
  else if (hasBeat) {
    const beat = (await readRegistryStrict()).find((e) => e.session_id === id);
    if (registryEntryLiveness(beat).state === 'live') live = 'heartbeat-fresh';
  }
  return { live, files, mine, beatNames, hasBeat };
}

/**
 * Is there a positive sign of life of session `id` right now? For the re-check
 * right before a write that {@link resolveForeignPlanOwner} allowed.
 *
 * @param {string} id
 * @returns {Promise<string|null>}  `claude-pid-alive` | `heartbeat-fresh` | null
 */
export async function ownerLiveSign(id) {
  return (await probeOwnerProcess(id)).live;
}

/** True for a foreign STATE.md whose plan is still open: the one case that asks for its owner. */
function isForeignOpenPlan(precheck) {
  return precheck?.verdict === 'foreign' && (precheck.status === 'active' || precheck.status === 'paused');
}

/**
 * Is the session that owns a foreign open plan still there (#2451)? A plan
 * whose owner ended without closing it stays `active` forever and would keep
 * every other session in this checkout from `Bereit zum Schließen.`.
 *
 * `live` on one positive signal: a Claude registry entry of this id with a live
 * pid (also a session resumed after its ledger record), or a fresh heartbeat.
 * `ended` only when every measurement was made and agrees: the ledger holds a
 * record of exactly this native id (never matched over the label), no Claude
 * registry file can be this id on a live pid, the heartbeat registry holds no
 * file for it, and the events ledger proves its real end ({@link readRealEnd}),
 * not older than the plan's last write. A silent heartbeat is not an end (an idle
 * session beats only at turn ends), and its absence alone proves nothing either:
 * `sweepZombies` removes it after 60 silent minutes. Everything else is `unknown`.
 * Reads only, never throws.
 *
 * CEILING (BV-004): only `.claude/STATE.md` is judged. The directory names the
 * platform, and for a Codex, Cursor or Pi owner there is no pid registry to ask,
 * so theirs stays `unknown`. Likewise a session that came back after its end
 * under another CLAUDE_CONFIG_DIR, wrote no start and no turn event and stayed
 * silent for 60 minutes is not seen here. Revisit when those
 * platforms expose a live-session registry, or when sessions with several config
 * dirs share a checkout.
 *
 * @param {object} precheck  result of `classifyCloseState`
 * @param {object} opts
 * @param {string} opts.repoRoot
 * @param {object} [opts.env=process.env]  for the Claude config dir; the
 *   heartbeat registry resolves from `process.env`
 * @param {string} [opts.home]
 * @param {(pid: number|null) => boolean} [opts.isAlive]  injectable liveness probe
 * @returns {Promise<{ state: 'ended'|'live'|'unknown', reason: string }|null>}
 *   null when the pre-check is not a foreign `active`/`paused` plan
 */
export async function resolveForeignPlanOwner(precheck, { repoRoot, env = process.env, home, isAlive = pidAlive } = {}) {
  if (!isForeignOpenPlan(precheck)) return null;
  const unknown = (reason) => ({ state: 'unknown', reason });
  try {
    const id = precheck.stateSessionId;
    if (path.basename(path.dirname(precheck.statePath)) !== '.claude') return unknown('non-claude-state-dir');
    if (!isUuid(id)) return unknown('no-native-owner-id');

    const { live, files, mine, beatNames, hasBeat } = await probeOwnerProcess(id, { env, home, isAlive });
    if (live) return { state: 'live', reason: live };

    if (!files) return unknown('claude-registry-unreadable');
    if (mine.some((f) => f.pid === null)) return unknown('owner-pid-unknown');
    // A file that names no session could be the owner's, unless its pid is gone.
    if (files.some((f) => typeof f.entry?.sessionId !== 'string' && (f.pid === null || isAlive(f.pid)))) {
      return unknown('claude-entry-unreadable');
    }
    if (!beatNames) return unknown('heartbeat-registry-unreadable');
    if (hasBeat) return unknown('heartbeat-entry-present');

    let records;
    try {
      records = readJsonlFile(
        path.join(resolveEventsLedgerRoot(repoRoot), '.orchestrator', 'metrics', 'sessions.jsonl'), { skipInvalid: true },
      );
    } catch {
      return unknown('ledger-unreadable');
    }
    if (!findRecordedSession(records, { sessionId: id })) return unknown('no-ledger-record');
    const end = readRealEnd(repoRoot, id);
    if (end.reason) return unknown(end.reason);
    // NaN (no usable end time) fails the comparison and stays unknown.
    if (!(end.endedMs >= statSync(precheck.statePath).mtimeMs)) return unknown('plan-newer-than-end');
    return { state: 'ended', reason: 'recorded-and-not-running' };
  } catch {
    return unknown('internal-error');
  }
}

/**
 * Run `handover-queue-check.mjs --apply --json` for the own handover as a child
 * process. The script runs `main()` on import and exports nothing, so it
 * cannot run in-process. Exit 3 is a result, not an error.
 *
 * @param {{ name: string, cwd: string, startedAt: number|string }} entry
 * @param {{ repo: string, navigatorCli?: string, env?: object }} opts
 * @returns {{ exit: number|null, file: string|null, unmarked: number|null, error?: string,
 *   missingSections?: string[], infoLines?: number[], failed?: {line: number, error: string}[] }
 *   | { skipped: 'no-fleet' }}
 */
export function runQueueCheck(entry, { repo, navigatorCli, env = process.env }) {
  const args = [
    queueCheckScript(), '--name', entry.name,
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
  // Exit 3 can mean zero unmarked points. Keep repair locations, never the handover text.
  if (out.exit === 3 && parsed) {
    out.missingSections = parsed.missingSections;
    out.infoLines = parsed.info.map(({ line }) => line);
    out.failed = parsed.failed;
  }
  if (r.error) out.error = r.error.code ?? r.error.message;
  else if (out.exit !== 0 && out.exit !== 3) out.error = (r.stderr || '').trim().split('\n').pop() || `exit ${out.exit}`;
  // The child decides fleet integration from its own env; agree with it.
  if (parsed?.fleet === false) return { skipped: 'no-fleet' };
  return out;
}

/**
 * Closing sentence per `skills/close/SKILL.md` § `/close` ohne Plan — a
 * positive list: `Bereit zum Schließen.` only on `already-finalized`, `no-state`,
 * `unexpected-status`, a `foreign` or explicitly declined
 * `ownership-unproven` STATE.md with `status: completed`, or a `foreign`
 * active/paused one whose owner is `ended` (#2451), and only when the
 * queue check found an own handover (`file` not null) with exit 0.
 * Every other case (no handover, exit 3/2/4, a spawn error, any `skipped`,
 * a foreign active/paused plan of a `live` or `unknown` owner) waits.
 *
 * @param {{ verdict: string, status?: string|null }} precheck
 * @param {{ exit?: number|null, file?: string|null, skipped?: string }} queueCheck
 * @param {boolean} [declined=false]  explicit decline of `ownership-unproven`
 * @param {{ state: string }|null} [owner=null]  result of `resolveForeignPlanOwner`; without it an open foreign plan waits
 * @returns {string}
 */
export function closingSentence(precheck, queueCheck, declined = false, owner = null) {
  const v = precheck?.verdict;
  const verdictReady = v === 'already-finalized' || v === 'no-state' || v === 'unexpected-status'
    || ((v === 'foreign' || (declined && v === 'ownership-unproven')) && precheck?.status === 'completed')
    || (isForeignOpenPlan(precheck) && owner?.state === 'ended');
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

  // This close ends the session's work without Phase 3.8, so the type goes back
  // here (#2337). Contradicting inherited ids prove nothing: hand back neither.
  const ownIds = readProcessLocalSessionIds({ env });
  const modeProblem = ownIds.length === 1 ? await handBackSessionMode(ownIds[0]) : null;
  if (modeProblem) process.stderr.write(`close-without-plan: WARN session mode not reset: ${modeProblem}\n`);

  const registry = readOwnClaudeRegistryEntry({ env });
  let queueCheck;
  if (!fleetIntegrationEnabled({ env })) queueCheck = { skipped: 'no-fleet' };
  else if (!registry.found) queueCheck = { skipped: 'no-registry-entry' };
  else queueCheck = runQueueCheck(registry, { repo, navigatorCli, env });
  // After the queue check (up to 90 s), so the liveness reading is the freshest one.
  const owner = await resolveForeignPlanOwner(precheck, { repoRoot, env });

  return {
    record: rec,
    registry,
    queue_check: queueCheck,
    ...(owner ? { owner } : {}),
    wait_case: 'close-ohne-plan',
    closing_sentence: closingSentence(precheck, queueCheck, declined, owner),
  };
}
