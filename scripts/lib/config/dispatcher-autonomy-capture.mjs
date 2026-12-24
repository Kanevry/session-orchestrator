/**
 * dispatcher-autonomy-capture.mjs — One-time per-repo capture of the
 * `dispatcher-autonomy:` preference (Epic #673 / issue #681).
 *
 * The committed `dispatcher-autonomy:` block is written once per repo:
 *   (a) bootstrap   — writes `autonomy: off` without asking (#2230).
 *   (b) migration   — first session-start on a repo whose committed block is
 *                     still absent; asks EXACTLY ONCE.
 *
 * The guard is the RAW PRESENCE of the committed block, not the RESOLVED value:
 * `_parseDispatcherAutonomy()` returns `autonomy: 'off'` for BOTH "block absent"
 * AND "block present with autonomy: off" — so the resolved value cannot
 * distinguish first-run from a deliberate `off`. This module therefore detects
 * presence via the shared bold-tolerant `hasBlockHeader()` helper
 * (block-header.mjs) — the same matcher the parser now uses (#830).
 * Block presence IS the never-re-ask marker — there is no separate state file.
 *
 * The committed instruction file is `CLAUDE.md` on Claude Code / Cursor IDE and
 * `AGENTS.md` on Codex CLI — transparent aliases (see
 * `skills/_shared/instruction-file-resolution.md`); every reference to `CLAUDE.md`
 * below resolves to `AGENTS.md` on those platforms.
 *
 * The writer writes ONLY the committed default (autonomy enum + confidence-floor).
 * Host-local overrides (env `SO_DISPATCHER_AUTONOMY`, owner.yaml
 * `dispatcher.autonomy`) NEVER land in CLAUDE.md / AGENTS.md — they stay host-local
 * so a machine may differ from the committed default. See
 * `scripts/lib/config/dispatcher-autonomy.mjs` `resolveDispatcherAutonomy()`.
 *
 * Pure, no-throw, zero-coupling helpers. The coordinator drives the
 * AskUserQuestion call; this module only provides the question definition,
 * the presence guard, the block renderer, and the idempotent writer.
 *
 * Consumers:
 *   - `skills/bootstrap/SKILL.md`      (Phase 3.5.1 — writes `off`, no question)
 *   - `skills/session-start/SKILL.md`  (Phase 1.1  — migration capture)
 */

import { readFileSync } from 'node:fs';
import { configEditTarget } from './edit-target.mjs';

import { hasBlockHeader } from './block-header.mjs';
import { preprocessBlockLinesNoDash } from './block-preprocess.mjs';

const ALLOWED_AUTONOMY = ['off', 'advisory', 'autonomous-gated'];
const DEFAULT_CONFIDENCE_FLOOR = 0.5;

/**
 * The display-only tail of an option LABEL, stripped before the enum match.
 *
 * The label and the stored value were the SAME string, which made the label
 * unchangeable: `skills/session-start/SKILL.md` Phase 1.1 (and, until #2230,
 * `skills/bootstrap/SKILL.md` Phase 3.5.1) hands the SELECTED LABEL straight to
 * writeDispatcherAutonomyBlock(), and coerceAutonomy() falls back to 'off' on
 * any value outside the enum. Putting AUQ-003's `(Recommended)` marker into the
 * label would therefore have written `autonomy: off` for an operator who picked
 * `advisory` — a silent downgrade, fail-closed and therefore invisible.
 *
 * Measured before this split (renderDispatcherAutonomyBlock, 2026-08-22):
 *   'advisory'                => autonomy: advisory
 *   'Advisory (surface only)' => autonomy: off      ← the downgrade
 *
 * Anchored at the end, so it can only ever strip a suffix. The enum values
 * themselves are untouched and stay greppable.
 */
const RECOMMENDED_SUFFIX = /\s*\((?:Recommended|Empfohlen|Default)\)\s*$/u;

/**
 * Coordinator-facing AUQ question definition for the one-time capture.
 * Mirrors the shape of `getInterviewQuestions()` entries in owner-interview.mjs:
 *   { question, header, options: [{ label, description }], multiSelect }
 *
 * Each label BEGINS with its ALLOWED_AUTONOMY value; option 1 additionally
 * carries the `(Recommended)` marker AUQ-003 puts in the label. `coerceAutonomy()`
 * strips that marker, so the selected label still maps to the enum value written
 * by writeDispatcherAutonomyBlock() — see the comment on RECOMMENDED_SUFFIX for
 * why the two halves must not be the same string.
 * Option 1 (`off`) is the recommended, fail-closed default.
 *
 * @returns {{ question: string, header: string, options: Array<{ label: string, description: string }>, multiSelect: boolean }}
 */
export function getDispatcherAutonomyQuestion() {
  return {
    question:
      'When /dispatcher looks across your repos for the next one to work on, how may it treat this repo?',
    header: 'Dispatcher',
    options: [
      {
        label: 'off (Recommended)',
        description:
          'Nothing changes: this repo is never offered and never started for you. Safe default — you keep picking the work.',
      },
      {
        label: 'advisory',
        description:
          'This repo may appear in the ranked suggestions, so you can compare it against the others. You still start each session.',
      },
      {
        label: 'autonomous-gated',
        description:
          'Work may start here without asking, but only when the ranking beats the confidence floor written next to this setting.',
      },
    ],
    multiSelect: false,
  };
}

/**
 * Detect whether the committed `dispatcher-autonomy:` block is present in the
 * given CLAUDE.md / AGENTS.md content. This is the one-time-capture guard:
 * absent → ask, present → never re-ask.
 *
 * SOURCE-OF-TRUTH ALIGNMENT: this guard mirrors the block-header detection of
 * `_parseDispatcherAutonomy()` in dispatcher-autonomy.mjs EXACTLY — both now call
 * the shared `matchBlockHeader()` matcher (block-header.mjs). `hasBlockHeader()`
 * splits on `/\r?\n/` and tests each line, so `\r` and trailing whitespace are
 * eaten by the `\s*$` tail and the identical set of inputs matches.
 *
 * PARSER PARITY, both halves (#1222): the parser preprocesses its content with
 * `preprocessBlockLines()` — it STRIPS `<!-- … -->` HTML comments and is
 * fence-BLIND. This guard therefore preprocesses too, with
 * `preprocessBlockLinesNoDash()` (comment-strip only; the full
 * `preprocessBlockLines` additionally de-dashes bold sub-keys, which this
 * whole-file presence scan has no use for), and stays fence-blind as well. Before
 * that, a block commented OUT (`<!--\ndispatcher-autonomy:\n  autonomy: off\n-->`)
 * parsed to DEFAULTS while being reported PRESENT — so the one-time capture AUQ
 * never fired and the operator was never asked. The two halves must move
 * together: teach one about comments or fences and the other follows in
 * lock-step, or the guard and the parser disagree again.
 * Verified-equivalent edge cases:
 *   - CRLF line endings (`dispatcher-autonomy:\r\n`) → PRESENT (`\s*$` eats the `\r`).
 *   - Trailing spaces / tabs on the header line → PRESENT (`\s*$`).
 *   - Header glued to a leading BOM (a U+FEFF byte-order-mark immediately
 *     preceding `dispatcher-autonomy:`) → ABSENT, because `^...` requires column-0
 *     and the BOM occupies it — IDENTICAL to the parser, which also rejects it.
 *     (A BOM at file START with the header on a
 *     LATER line is unaffected; the block is always appended to the end of an
 *     existing file, so the BOM never touches the header in practice.)
 *   - Header inside a ``` fenced code block → PRESENT. This is DELIBERATE: the
 *     parser does not track fences and would treat such a header as a real block,
 *     so the guard must agree. The never-re-ask marker is "the parser would see a
 *     block", not "a human would call it config". If the parser is ever taught to
 *     skip fences, update this guard in lock-step.
 *   - Header present but BODY malformed (garbage non-yaml lines) → PRESENT. A
 *     malformed block is the operator's to fix, never a re-prompt trigger — the
 *     parser tolerantly falls back to defaults, and capture must not re-ask.
 *   - Header inside a `<!-- … -->` comment → ABSENT (#1222), matching the parser.
 *   - Header inside a comment that is never closed (a stray `<!--` with no
 *     `-->`) → PRESENT. `stripHtmlCommentBlocks()` returns the lines UNFILTERED
 *     in that case, so nothing silently vanishes, and the parser — which uses the
 *     same helper — sees the header too. Unlike `_isConfigWeakeningAllowed()` in
 *     config-protection.mjs, this scan does NOT invert that direction: there the
 *     scanned line ARMS a bypass, so ambiguity must mean "not armed"; here the
 *     only cost of a stray PRESENT is one un-asked question, while diverging from
 *     the parser would re-open exactly the bug this fix closes.
 *
 * No-throw: null / non-string / empty → false.
 *
 * @param {unknown} claudeMdContent — full CLAUDE.md / AGENTS.md file contents
 * @returns {boolean}
 */
export function isDispatcherAutonomyBlockPresent(claudeMdContent) {
  if (typeof claudeMdContent !== 'string' || claudeMdContent.length === 0) return false;
  const preprocessed = preprocessBlockLinesNoDash(claudeMdContent).join('\n');
  return hasBlockHeader(preprocessed, 'dispatcher-autonomy');
}

/**
 * Coerce a candidate autonomy value to a valid lowercase enum, falling back to
 * 'off' when unset/empty/whitespace/invalid (fail-closed). Mirrors the
 * fail-closed posture of resolveDispatcherAutonomy().
 *
 * @param {unknown} value
 * @returns {string} one of ALLOWED_AUTONOMY
 */
function coerceAutonomy(value) {
  if (value === null || value === undefined) return 'off';
  const normalized = String(value).toLowerCase().replace(RECOMMENDED_SUFFIX, '').trim();
  return ALLOWED_AUTONOMY.includes(normalized) ? normalized : 'off';
}

/**
 * Clamp a candidate confidence-floor to the closed interval [0.0, 1.0],
 * falling back to the default when unset/non-finite.
 *
 * @param {unknown} value
 * @returns {number} float in [0.0, 1.0]
 */
function clampConfidenceFloor(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_CONFIDENCE_FLOOR;
  const f = Number(value);
  if (!Number.isFinite(f)) return DEFAULT_CONFIDENCE_FLOOR;
  if (f < 0) return 0;
  if (f > 1) return 1;
  return f;
}

/**
 * Render the canonical standalone `## Dispatcher Autonomy` H2 block + fenced
 * yaml. The standalone-H2 placement is MANDATORY: it keeps
 * claude-md-drift-check Check-6 (Session-Config-parity) green. Promoting the
 * block into `## Session Config` would hard-fail drift-check on every repo
 * lacking the key.
 *
 * Validates `autonomy` against the enum (fall back to 'off') and clamps
 * `confidenceFloor` to [0, 1]. Writes ONLY the committed default — never the
 * host-local override.
 *
 * @param {{ autonomy?: unknown, confidenceFloor?: unknown }} [opts]
 * @returns {string} the rendered block (leading newline, trailing newline)
 */
export function renderDispatcherAutonomyBlock({ autonomy, confidenceFloor = DEFAULT_CONFIDENCE_FLOOR } = {}) {
  const safeAutonomy = coerceAutonomy(autonomy);
  const safeFloor = clampConfidenceFloor(confidenceFloor);

  return [
    '',
    '## Dispatcher Autonomy',
    '',
    '> **Parity-exempt section.** This H2 is intentionally placed outside the `## Session Config` block so that the `claude-md-drift-check` Check-6 parity scanner (which extracts only column-0 keys inside the `## Session Config` block) does not flag repos that have not yet adopted this feature. Issue #679 / #681.',
    '',
    'Opt-in configuration for the cross-repo free-repo dispatcher autonomy gate (Epic #673). The default is `off` — fail-closed. The effective `autonomy` resolves with host-local precedence `SO_DISPATCHER_AUTONOMY` env > `owner.yaml` `dispatcher.autonomy` > committed > `off` (#653 pattern).',
    '',
    '```yaml',
    'dispatcher-autonomy:',
    `  autonomy: ${safeAutonomy}            # off | advisory | autonomous-gated — default off (fail-closed)`,
    `  confidence-floor: ${safeFloor}    # float 0.0..1.0`,
    '```',
    '',
    'Read by: `scripts/lib/config/dispatcher-autonomy.mjs` (parser + resolver), `skills/dispatcher/SKILL.md` (cross-repo dispatch flow). Issue: #681.',
    '',
  ].join('\n');
}

/**
 * Idempotently append the committed `dispatcher-autonomy:` block to CLAUDE.md.
 *
 * Behaviour:
 *   - block ABSENT  → append the rendered block → { written: true, path }.
 *   - block PRESENT → no-op → { written: false, reason: 'already-present' }.
 *   - IO failure    → { written: false, error: <message> } (no-throw).
 *
 * Block presence IS the never-re-ask marker, so a second invocation after a
 * successful write is a safe no-op. A defensive double-write guard re-checks
 * absence against the freshly-read file content immediately before writing (the
 * content read here is the source of truth, not a stale caller-supplied value).
 * This guard fires for a PARTIAL/MALFORMED existing block too: if a (even
 * garbage-bodied) `dispatcher-autonomy:` header already exists, the writer
 * returns `already-present` and never appends a second block — a malformed block
 * is the operator's to repair, not ours to duplicate. The no-op is therefore
 * idempotent against concurrent sessions (parallel writers) AND against
 * hand-edited malformed blocks.
 *
 * @param {{ claudeMdPath: string, autonomy?: unknown, confidenceFloor?: unknown }} opts
 * @returns {{ written: boolean, path?: string, reason?: string, error?: string }}
 */
export function writeDispatcherAutonomyBlock({ claudeMdPath, autonomy, confidenceFloor } = {}) {
  if (typeof claudeMdPath !== 'string' || claudeMdPath.length === 0) {
    return { written: false, error: 'writeDispatcherAutonomyBlock requires a claudeMdPath' };
  }

  let raw, target;
  try {
    target = configEditTarget(claudeMdPath);
    raw = readFileSync(target.path);
  } catch (err) {
    return { written: false, error: `read failed: ${err && err.message ? err.message : String(err)}` };
  }

  const content = raw.toString('utf8');
  // Defensive double-write guard: re-check absence against the freshly-read
  // content before writing.
  if (isDispatcherAutonomyBlockPresent(content)) {
    return { written: false, reason: 'already-present' };
  }

  const block = renderDispatcherAutonomyBlock({ autonomy, confidenceFloor });
  // Ensure exactly one separating newline between existing content and the block.
  const separator = content.endsWith('\n') ? '' : '\n';
  // Appended to the bytes as read: the file may not be UTF-8 (#2570).
  const next = Buffer.concat([raw, Buffer.from(`${separator}${block}`)]);

  try {
    target.write(next);
  } catch (err) {
    return { written: false, error: `write failed: ${err && err.message ? err.message : String(err)}` };
  }

  return { written: true, path: claudeMdPath };
}
