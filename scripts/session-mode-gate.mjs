#!/usr/bin/env node
/**
 * session-mode-gate.mjs — admit a session type against the other live sessions
 * (#2337). See `--help`.
 *
 * The SessionStart hook runs before the type is chosen, so every entry starts as
 * `session`. This records the type in this session's own registry entry and
 * judges the peers from the registry, the one place every session writes.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { classifyMode, EXCLUSIVITY_MATRIX, PROVISIONAL_MODES } from './lib/exclusivity-matrix.mjs';
import { activeDir, heartbeat, isHarnessGone, isRegistryEntryLive, readRegistryStrict, registerSelf, repoPathHash } from './lib/session-registry.mjs';
import { readProcessLocalSessionIds } from './lib/session-identity/own-session.mjs';
import { hostnamesMatch, lockHostCandidate } from './lib/host-identity.mjs';
import { listWorktreesChecked } from './lib/worktree/listing.mjs';
import { dotGitAncestor } from './lib/platform.mjs';

const HELP = `Usage: node scripts/session-mode-gate.mjs --mode <mode> [--repo-root <dir>] [--running | --release]

Checks <mode> (housekeeping, feature, deep, bootstrap, memory-cleanup) against
the other live sessions of the repository and its worktrees and, when nothing
blocks, records it in this session's own registry entry. Run by the coordinator,
never by a subagent: a subagent carries the coordinator's session id.

--running is for a session already at work (after a resume or /clear): it
records <mode> only if no session type is recorded, keeps it even when a peer conflicts,
and its EXCLUSIVE_BLOCKED is a report, not a refusal.

Identity is the native process id (CLAUDE_CODE_SESSION_ID / CODEX_THREAD_ID).
bootstrap and memory-cleanup keep a type this session already recorded.
--release gives a recorded <mode> back; any other recorded type stays.

Prints one JSON object: { outcome: "PASS_THROUGH" | "EXCLUSIVE_BLOCKED",
blockingSession?, indeterminate? }. A blocked start leaves no record of <mode>.
"indeterminate" lists what could not be measured or recorded (also a stderr
WARN); the outcome is then fail-open and must be reported.
Exit codes: 0 evaluated, 1 bad arguments.
`;

/** Modes that run inside a session and must not replace its recorded type. */
const NESTED_MODES = ['bootstrap', 'memory-cleanup'];

function fail(error) {
  process.stderr.write(`session-mode-gate: ${error.message}\n`);
  process.exit(1);
}

/** The two directions of "exclusive": the peer is, or the caller is. */
function conflicts(callerClass, peerMode) {
  if (callerClass === 'always-ok') return false;
  if (EXCLUSIVITY_MATRIX.exclusive.includes(peerMode)) return true;
  return callerClass === 'exclusive' && EXCLUSIVITY_MATRIX['parallel-ok'].includes(peerMode);
}

/** `/clear` mints a new session id in the same process: that entry is this window. */
function sameProcess(entry, mine) {
  return Number.isSafeInteger(mine?.claude_pid) && entry.claude_pid === mine.claude_pid
    && hostnamesMatch(lockHostCandidate(entry), lockHostCandidate(mine) ?? hostname());
}

async function main() {
  const { values } = parseArgs({
    options: {
      mode: { type: 'string' },
      'repo-root': { type: 'string' },
      release: { type: 'boolean' },
      running: { type: 'boolean' },
      help: { type: 'boolean' },
    },
    allowPositionals: false,
  });
  if (values.help) return process.stdout.write(HELP);

  const mode = values.mode ?? '';
  const callerClass = classifyMode(mode);
  const repoRoot = path.resolve(values['repo-root'] || process.cwd());
  // Contradicting inherited ids prove nothing: record under neither.
  const ids = readProcessLocalSessionIds();
  const sessionId = ids.length === 1 ? ids[0] : undefined;
  const gaps = new Set();
  const readEntries = async () => {
    try {
      return await readRegistryStrict({ onUnreadable: () => gaps.add('registry-entry-unreadable') });
    } catch {
      gaps.add('registry-unread');
      return [];
    }
  };
  const record = async (value) => {
    try {
      let written = sessionId ? await heartbeat(sessionId, { mode: value }) : null;
      for (let i = 0; written?.skipped && i < 2; i += 1) {
        await sleep(150);
        written = await heartbeat(sessionId, { mode: value });
      }
      if (written && !written.skipped) return true;
      // No entry: swept while the window sat idle, or this ran before the async
      // SessionStart hook, which later keeps the type it finds. Without the hook's
      // process id the entry counts as live for 15 minutes after a turn (BV-004:
      // revisit if a tool process can prove the harness pid).
      if (sessionId && written === null && !PROVISIONAL_MODES.includes(value)
        && !existsSync(path.join(activeDir(), `${sessionId}.json`))) {
        await registerSelf({
          sessionId, projectRoot: repoRoot, sessionRoot: repoRoot, workRoot: repoRoot, mode: value,
          platform: sessionId === process.env.CLAUDE_CODE_SESSION_ID?.trim() ? 'claude' : 'codex',
        });
        return true;
      }
    } catch { /* reported below */ }
    gaps.add(sessionId ? 'mode-not-recorded' : 'no-session-id');
    return false;
  };
  const report = (result) => {
    if (gaps.size > 0) {
      result.indeterminate = [...gaps];
      process.stderr.write(`session-mode-gate: WARN indeterminate (${result.indeterminate.join(', ')})\n`);
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  };

  const before = (await readEntries()).find((e) => e.session_id === sessionId);
  const held = before && typeof before.mode === 'string' && !PROVISIONAL_MODES.includes(before.mode)
    ? before.mode
    : null;

  if (values.release) {
    const released = held === mode && await record(PROVISIONAL_MODES[0]);
    return report({ released });
  }

  const nested = held !== null && NESTED_MODES.includes(mode);
  // Already admitted as an exclusive session: nothing left to decide.
  if (nested && EXCLUSIVITY_MATRIX.exclusive.includes(held)) return report({ outcome: 'PASS_THROUGH' });

  const listed = await listWorktreesChecked({ cwd: repoRoot });
  if (!listed.ok) gaps.add('worktrees-unlisted');
  const family = new Map([repoRoot, ...listed.worktrees.map((w) => w.path)].map((p) => [repoPathHash(p), p]));
  // A session started in a subfolder hashes that folder; its checkout is the peer's place.
  const checkoutOf = (e) => family.get(e.repo_path_hash) ?? (typeof e.session_root === 'string'
    ? family.get(repoPathHash(dotGitAncestor(e.session_root) || e.session_root)) : undefined);
  const findBlocker = async () => {
    const entries = await readEntries();
    const mine = entries.find((e) => e.session_id === sessionId);
    return entries.find((e) => e.session_id !== sessionId && checkoutOf(e)
      && conflicts(callerClass, e.mode) && isRegistryEntryLive(e) && !isHarnessGone(e) && !sameProcess(e, mine));
  };

  let blocker;
  if (values.running) {
    // Already at work: its type must be visible whatever the peers say. A
    // recorded type wins over <mode>, which a resumed plan may have left behind.
    // A nested mode still standing was never released; it is no session type.
    if (!nested && (held === null || NESTED_MODES.includes(held))) await record(mode);
    blocker = await findBlocker();
  } else {
    // Judge first: a claim that is about to be refused must never be readable.
    blocker = await findBlocker();
    if (!blocker && !nested) {
      // Write, then judge again: of two simultaneous starts at least one sees the other.
      await record(mode);
      blocker = await findBlocker();
      if (blocker) await record(held ?? PROVISIONAL_MODES[0]);
    }
  }
  if (!blocker) return report({ outcome: 'PASS_THROUGH' });

  return report({
    outcome: 'EXCLUSIVE_BLOCKED',
    blockingSession: {
      sessionId: blocker.session_id,
      mode: blocker.mode,
      worktreePath: checkoutOf(blocker),
      pid: blocker.claude_pid ?? blocker.pid,
      host: blocker.host ?? hostname(),
      startedAt: blocker.started_at,
    },
  });
}

main().catch(fail);
