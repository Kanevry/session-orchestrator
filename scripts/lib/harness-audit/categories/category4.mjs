/**
 * category4.mjs — Category 4: Persistence Health (weight: 10)
 *
 * Checks: state-md-schema, sessions-jsonl-recent, learnings-prunable,
 *         vault-sync-validator, orphaned-session-lock
 *
 * Stdlib + intra-repo helpers only (node:fs, node:path, ./helpers.mjs,
 * ../../platform.mjs, ../../sessions-canonical.mjs,
 * ../../config/section-extractor.mjs).
 */

import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { parseFrontmatter, safeRead, parseJsonl, pass, fail } from './helpers.mjs';
import { resolveInstructionFile } from '../../common.mjs';
import { instructionPreference, resolveEventsLedgerRoot } from '../../platform.mjs';
import { resolveLedgerPath } from '../../ledger-path.mjs';
import { canonicalizeSessions, isMeasuredSession } from '../../sessions-canonical.mjs';
import { findSessionConfigBlock } from '../../config/section-extractor.mjs';
import { isValidLockTtlHours } from '../../session-lock-shape.mjs';

// Default session-lock TTL in hours — mirrors DEFAULT_TTL_HOURS in
// scripts/lib/session-lock.mjs. Inlined to keep this category stdlib-only
// (no import of the session-lock barrel into the audit path). Exported
// (additive-only) so tests/lib/lock-ttl-parity.test.mjs can cross-reference
// this value against the SSOT and fail loudly on drift.
export const DEFAULT_LOCK_TTL_HOURS = 4;

/**
 * Heartbeat-based liveness for a parsed session.lock — a self-contained mirror
 * of session-lock.mjs `isLockLive` (which is the SSOT for the semantics). A lock
 * is live when (now - last_heartbeat) < ttl_hours. A lock without
 * `last_heartbeat` is not live — no `started_at` fallback since the #595 sunset
 * (2026-10-02), same as the SSOT. Nor is one stamped more than 5 minutes in the
 * future (#1494 — the SSOT's FUTURE_HEARTBEAT_TOLERANCE_MS). Returns false for
 * malformed input (→ treated as an orphaned lease).
 *
 * Exported (additive-only) so tests/lib/lock-ttl-parity.test.mjs can drive both
 * this mirror and the SSOT with identical fixtures and assert identical verdicts.
 *
 * @param {object|null} lock
 * @param {number} nowMs
 * @returns {boolean}
 */
export function lockIsLive(lock, nowMs) {
  if (!lock || typeof lock !== 'object') return false;
  if (typeof lock.last_heartbeat !== 'string' || lock.last_heartbeat.length === 0) return false;
  const ms = Date.parse(lock.last_heartbeat);
  if (Number.isNaN(ms)) return false;
  if (ms > nowMs + 5 * 60 * 1000) return false;
  const ttlHours = typeof lock.ttl_hours === 'number' ? lock.ttl_hours : DEFAULT_LOCK_TTL_HOURS;
  return isValidLockTtlHours(ttlHours) && (nowMs - ms) < ttlHours * 3600 * 1000;
}

export function runCategory4(root) {
  const checks = [];

  // c4.1 state-md-schema
  {
    const candidates = [
      join(root, '.claude/STATE.md'),
      join(root, '.codex/STATE.md'),
      join(root, '.cursor/STATE.md'),
      join(root, '.pi/STATE.md'),
    ];
    const found = candidates.find((p) => existsSync(p));
    const relPath = '.claude/STATE.md';
    if (!found) {
      checks.push(fail('state-md-schema', 3, relPath,
        { missingKeys: ['all'] },
        'STATE.md not found'));
    } else {
      const text = safeRead(found);
      const fm = text ? parseFrontmatter(text) : null;
      const requiredKeys = ['schema-version', 'session-type', 'branch', 'status', 'current-wave', 'total-waves'];
      const missingKeys = fm ? requiredKeys.filter((k) => !(k in fm)) : requiredKeys;
      if (missingKeys.length === 0) {
        checks.push(pass('state-md-schema', 3, 3, relative(root, found).split(sep).join('/'),
          { missingKeys: [] },
          'STATE.md has all required frontmatter keys'));
      } else {
        checks.push(fail('state-md-schema', 3, relative(root, found).split(sep).join('/'),
          { missingKeys },
          `STATE.md missing keys: ${missingKeys.join(', ')}`));
      }
    }
  }

  // c4.2 sessions-jsonl-recent
  {
    const p = join(resolveEventsLedgerRoot(root), '.orchestrator/metrics/sessions.jsonl');
    const text = safeRead(p);
    // ledger-root: display relPath for the finding, the read above is resolved
    const relPath = '.orchestrator/metrics/sessions.jsonl';
    if (!text) {
      checks.push(fail('sessions-jsonl-recent', 3, relPath,
        { latestCompletedAt: null, ageInDays: null },
        'sessions.jsonl missing'));
    } else {
      const lines = text.split('\n').filter((l) => l.trim().length > 0);
      if (lines.length === 0) {
        checks.push(fail('sessions-jsonl-recent', 3, relPath,
          { latestCompletedAt: null, ageInDays: null },
          'sessions.jsonl is empty'));
      } else {
        // Most-recent MEASURED session by completed_at, over the CANONICAL record
        // set (#1209b) — canonicalizeSessions() already collapses duplicate
        // `session_id` lines to the newest occurrence, drops the systemic
        // double-stub twin, and removes any record a surviving one
        // `supersedes`. A raw backward-scan-to-last-real-LINE (the pre-#1209b
        // approach) cannot see this: a duplicate id whose LAST occurrence was
        // retroactively corrected to a synthetic stub still let an
        // EARLIER, now-superseded raw line for the same identity count as
        // "recent". Max, not backward-scan, because canonical order is
        // first-appearance order per id, not completed_at order.
        //
        // `keepUnidentified: true` — unlike the bare `readCanonicalSessions()`
        // wrapper, this check has never required a `session_id` (it only ever
        // read `completed_at`/`status`), so silently dropping id-less records
        // would be a behaviour change this migration does not intend.
        const parsedLines = [];
        for (const line of lines) {
          try { parsedLines.push(JSON.parse(line)); } catch { /* skip malformed */ }
        }
        const records = canonicalizeSessions(parsedLines, { keepUnidentified: true });
        let lastObj = null;
        let lastMs = -Infinity;
        for (const rec of records) {
          if (!isMeasuredSession(rec)) continue;
          const ms = Date.parse(rec?.completed_at);
          if (Number.isFinite(ms) && ms > lastMs) {
            lastMs = ms;
            lastObj = rec;
          }
        }
        const completedAt = lastObj ? lastObj.completed_at : null;
        if (!completedAt) {
          checks.push(fail('sessions-jsonl-recent', 3, relPath,
            { latestCompletedAt: null, ageInDays: null },
            'Last sessions.jsonl entry has no completed_at'));
        } else {
          const ageMs = Date.now() - new Date(completedAt).getTime();
          const ageInDays = Math.floor(ageMs / (1000 * 60 * 60 * 24));
          if (ageInDays <= 30) {
            checks.push(pass('sessions-jsonl-recent', 3, 3, relPath,
              { latestCompletedAt: completedAt, ageInDays },
              `Last session completed ${ageInDays} day(s) ago`));
          } else {
            checks.push(fail('sessions-jsonl-recent', 3, relPath,
              { latestCompletedAt: completedAt, ageInDays },
              `Last session ${ageInDays} days ago (> 30 day threshold)`));
          }
        }
      }
    }
  }

  // c4.3 learnings-prunable
  {
    const p = resolveLedgerPath('.orchestrator/metrics/learnings.jsonl', root);
    const text = safeRead(p);
    // ledger-root: display relPath for the finding, the read above is resolved
    const relPath = '.orchestrator/metrics/learnings.jsonl';
    if (!text) {
      checks.push(fail('learnings-prunable', 2, relPath,
        { totalLines: 0, allHaveExpires: false, confidenceInRange: false },
        'learnings.jsonl missing'));
    } else {
      const { lines, validLines } = parseJsonl(text);
      const allHaveExpires = validLines.length > 0 && validLines.every((l) => typeof l.expires_at === 'string');
      const confidenceInRange = validLines.length > 0 && validLines.every((l) => typeof l.confidence === 'number' && l.confidence >= 0 && l.confidence <= 1);
      if (allHaveExpires && confidenceInRange) {
        checks.push(pass('learnings-prunable', 2, 2, relPath,
          { totalLines: lines, allHaveExpires, confidenceInRange },
          `All ${lines} learnings have expires_at and confidence in [0,1]`));
      } else {
        checks.push(fail('learnings-prunable', 2, relPath,
          { totalLines: lines, allHaveExpires, confidenceInRange },
          `learnings not fully prunable: allHaveExpires=${allHaveExpires}, confidenceInRange=${confidenceInRange}`));
      }
    }
  }

  // c4.4 vault-sync-validator
  {
    const relPath = 'skills/vault-sync/validator.mjs';
    const prefer = instructionPreference(root);
    const file = resolveInstructionFile(root, { prefer });
    const content = file ? safeRead(file.path) ?? '' : '';
    // Extract ## Session Config block via the SSOT (#968). The previous local
    // regex `/^## Session Config\s*\n([\s\S]*?)(?=^## |\s*$)/m` was not merely
    // a looser heading test — its `\s*$` lookahead (with /m, `$` matches at
    // every line end) truncated the body to the block's FIRST line. On this
    // repo's own CLAUDE.md (AGENTS.md is the same text) it captured 17 chars ("persistence: true") of 2877,
    // so `vault-integration.enabled: true` was invisible and this check
    // reported "not enabled — skip" at full 2/2 credit.
    const scBlock = findSessionConfigBlock(content)?.body ?? '';
    const vaultEnabledMatch = /vault-integration\.enabled:\s*true/i.exec(scBlock) ||
      /vault-integration:\s*\n\s+enabled:\s*true/im.exec(scBlock);
    const vaultEnabled = Boolean(vaultEnabledMatch);

    if (!vaultEnabled) {
      checks.push(pass('vault-sync-validator', 2, 2, relPath,
        { vaultEnabled: false, validatorPresent: null },
        'vault-integration not enabled — skip'));
    } else {
      const validatorPresent = existsSync(join(root, relPath));
      if (validatorPresent) {
        checks.push(pass('vault-sync-validator', 2, 2, relPath,
          { vaultEnabled: true, validatorPresent: true },
          'vault-integration enabled and validator.mjs present'));
      } else {
        checks.push(fail('vault-sync-validator', 2, relPath,
          { vaultEnabled: true, validatorPresent: false },
          'vault-integration enabled but skills/vault-sync/validator.mjs missing'));
      }
    }
  }

  // c4.5 orphaned-session-lock
  {
    const relPath = '.orchestrator/session.lock';
    const raw = safeRead(join(root, relPath));
    if (!raw) {
      // No lock present → no orphaned lease → healthy.
      checks.push(pass('orphaned-session-lock', 2, 2, relPath,
        { present: false, live: null },
        'No session.lock present (no orphaned lease)'));
    } else {
      let lock = null;
      try { lock = JSON.parse(raw); } catch { /* malformed → treated as stale */ }
      const live = lockIsLive(lock, Date.now());
      if (live) {
        checks.push(pass('orphaned-session-lock', 2, 2, relPath,
          { present: true, live: true },
          'session.lock is live (fresh heartbeat)'));
      } else {
        checks.push(fail('orphaned-session-lock', 2, relPath,
          { present: true, live: false },
          'stale session.lock (dead lease) — run scripts/lock-reaper.mjs'));
      }
    }
  }

  return checks;
}
