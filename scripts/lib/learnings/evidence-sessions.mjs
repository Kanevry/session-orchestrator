import { isRealSession } from '../session-schema/filters.mjs';
import { isMeasuredSession, readCanonicalSessions } from '../sessions-canonical.mjs';
import { normalizeEvidenceSessionId } from './schema.mjs';

/**
 * Read the explicit Step 3.1 ledger once per /evolve run. The analyzer supplies
 * the sessions supporting each finding. A ledger match verifies the session's
 * existence, not the finding. Only the operator's selected records reach this
 * step. The caller still owns the generation-checked sidecar write (#2437).
 */
export function createEvidenceRecorder(sessionsPath) {
  const physical = new Map();
  // A prior confirmation may name an older row whose label has since
  // been replaced or reused. Reserve all its measured identities locally.
  const aliases = new Map();
  const eligible = row => isRealSession(row) && isMeasuredSession(row) && row._synthetic_session_id !== true;
  function remember(id, raw) {
    if (!aliases.has(id)) aliases.set(id, new Set());
    aliases.get(id).add(raw);
  }
  function onDiscarded(row) {
    const id = normalizeEvidenceSessionId(row.session_id);
    const raw = normalizeEvidenceSessionId(row.raw_session_id);
    if (id && raw && eligible(row)) remember(id, raw);
  }
  if (typeof sessionsPath === 'string' && sessionsPath.trim()) {
    for (const row of readCanonicalSessions({ filePath: sessionsPath, onDiscarded })) {
      const id = normalizeEvidenceSessionId(row.session_id);
      if (!id) continue;
      // Absent history cannot refute a prior confirmation. A canonical record
      // that explicitly fails the eligibility checks can, including on replay.
      if (!eligible(row)) {
        physical.set(id, null);
        continue;
      }
      // Different semantic IDs may refer to a single harness session. Use its
      // raw ID only as a local join key, never as an additional confirmation.
      const previous = physical.get(id);
      if (previous === null) continue;
      const key = normalizeEvidenceSessionId(row.raw_session_id) ?? id;
      // Canonical labels can still coincide after case and space normalization.
      if (previous && previous !== key) remember(id, previous);
      physical.set(id, key);
    }
  }

  return function recordEvidence(learning, { newMechanical = false, supportingSessionIds = [] } = {}) {
    if (learning.scope === 'public') return { learning, added: 0 };
    const prior = newMechanical === true ? [] : learning.evidence_sessions;
    // Existing manual/legacy rows keep their absent field. Never repair malformed
    // evidence implicitly, which could turn an invalid list into an eligible one.
    if (!Array.isArray(prior)) return { learning, added: 0 };
    const confirmed = [];
    const claimed = new Set();
    // Apply the same rule to fresh and existing evidence. Otherwise a single
    // pass can expose a candidate that the very next replay would retract.
    function claim(id, key) {
      const keys = [key, ...(aliases.get(id) ?? [])];
      if (keys.some(k => claimed.has(k))) return;
      confirmed.push(id);
      for (const k of keys) claimed.add(k);
    }
    for (const raw of prior) {
      const id = normalizeEvidenceSessionId(raw);
      if (!id) return { learning, added: 0 };
      const key = physical.get(id);
      if (key !== null) claim(id, key ?? id);
    }
    const before = confirmed.length;
    if (Array.isArray(supportingSessionIds)) {
      for (const raw of supportingSessionIds) {
        const id = normalizeEvidenceSessionId(raw);
        const key = physical.get(id);
        if (key) claim(id, key);
      }
    }
    return {
      learning: { ...learning, evidence_sessions: confirmed },
      added: confirmed.length - before,
    };
  };
}
