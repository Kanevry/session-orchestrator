/**
 * auto-dream.mjs — Memory-maintenance signals and proposal I/O (issue #502).
 *
 * Provides the due signal used by session-start's maintenance-due probe and
 * the I/O used by /memory-cleanup --dry-run / --apply-pending. The former
 * session-end Phase 3.6.5 nudge was retired in #1288. The manual skill writes
 * `.orchestrator/pending-dream.md` atomically and applies a reviewed proposal;
 * the maintenance probe does not generate proposals or dispatch a cleanup.
 *
 * Decision inputs (PRD F2.2 acceptance criteria):
 *   - memory-cleanup-threshold (default 5) — sessions since last cleanup
 *   - memory-cleanup-soft-limit (default 180) — MEMORY.md line ceiling
 *   - kill-switch: threshold === 0 → never trigger
 *
 * Proposal-emit min-confidence filter (issue #566): the `auto-dream.min-confidence`
 * key (default 0.5) is PARSED in `scripts/lib/config/auto-dream.mjs`, but its FILTER
 * BEHAVIOR lives in `collectProposals()` (`scripts/lib/memory-proposals/collector.mjs`
 * ~L319). Accepted trade-off (#589 MED-2): filter co-located with the queue it filters;
 * renaming to a `memory.proposals.*` key would break #566's naming. Phase 3.6.3.
 *
 * No external deps — Node 20+ stdlib only.
 */

import { readFile, unlink, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { atomicWriteText, envelopeToError } from './io.mjs';

import { readCanonicalSessions, isMeasuredSession } from './sessions-canonical.mjs';
import { resolveEventsLedgerRoot } from './platform.mjs';

/**
 * Tolerated skew (ms) between the system clock (`generated_at`) and filesystem
 * timestamps (MEMORY.md mtime) in the #788 drift check. Windows was measured
 * stamping mtimes up to 1 ms AFTER the clock reading that preceded the write.
 * Ceiling (BV-004): a real MEMORY.md write within this window after the sidecar
 * is indistinguishable from skew and is not refused. Revisit if a measured skew
 * above the tolerance appears or a writer needs sub-5-ms freshness.
 */
const CLOCK_SKEW_TOLERANCE_MS = 5;

// ---------------------------------------------------------------------------
// Signal reader — MEMORY.md size + sessions-since-last-cleanup
// ---------------------------------------------------------------------------

/**
 * Read decision signals used by `shouldDispatchAutoDream`.
 *
 * Returns:
 *   - memoryLines: line count of MEMORY.md (0 if absent).
 *   - lastCleanupAt: max `memory_cleanup_at` ISO timestamp across sessions.jsonl
 *     (null if no entry carries the field).
 *   - sessionsSinceCleanup: count of sessions.jsonl entries with `started_at >
 *     lastCleanupAt` (or total entries when lastCleanupAt is null).
 *   - sessionsFilePath: resolved path to sessions.jsonl (for diagnostics).
 *   - deadIndexLinks: count of the MEMORY.md links {@link listDeadIndexLinks}
 *     reports (#1801); null when MEMORY.md is absent — not measured is not
 *     "zero dead links". Advisory only: it never feeds the trigger.
 *
 * Schema-additive: `memory_cleanup_at` is read but never assumed present.
 *
 * @param {object} args
 * @param {string} args.repoRoot   Absolute path to the repo root.
 * @param {string} args.memoryDir  Absolute path to the memory dir (use resolveMemoryDir() from './memory-paths.mjs').
 * @returns {Promise<{memoryLines:number, lastCleanupAt:string|null, sessionsSinceCleanup:number, sessionsFilePath:string, deadIndexLinks:number|null}>}
 */
export async function readDreamSignals({ repoRoot, memoryDir }) {
  const memoryPath = path.join(memoryDir, 'MEMORY.md');
  const sessionsFilePath = path.join(resolveEventsLedgerRoot(repoRoot), '.orchestrator', 'metrics', 'sessions.jsonl');

  // 1. Line count of MEMORY.md (missing → 0)
  let memoryLines = 0;
  let deadIndexLinks = null;
  if (existsSync(memoryPath)) {
    const raw = await readFile(memoryPath, 'utf8');
    memoryLines = raw.length === 0 ? 0 : raw.split('\n').length;
    deadIndexLinks = findDeadIndexLinks(raw, memoryDir).length;
  }

  // 2. Read sessions.jsonl entries to compute lastCleanupAt + sessionsSinceCleanup
  //
  // #1209: migrated from a hand-rolled parse loop to `readCanonicalSessions`
  // — the raw file is APPEND-ONLY (a physical session can carry more than one
  // LINE: crash-recovery re-appends, #1068 stub/supersede pairs), and the
  // hand-rolled loop counted every line. `sessionsSinceCleanup` is a CADENCE
  // count ("how many sessions since the last cleanup"), so counting a
  // duplicated line twice inflated it — this migration LOWERS the count,
  // which is the fix, not a side effect. `canonicalizeSessions` also drops
  // lines with no `session_id` (they cannot be deduplicated, so they were
  // never a countable "session" to begin with); the existing fixtures below
  // were given synthetic `session_id` values so their asserted counts still
  // reflect the same intended scenario post-migration.
  let lastCleanupAt = null;
  let sessionsSinceCleanup = 0;

  const entries = readCanonicalSessions({ filePath: sessionsFilePath });

  // Count only canonical measured work (#1584), including legacy waves and
  // known non-synthetic abandoned sessions; synthetic completed stubs do not
  // advance maintenance cadence or supply a cleanup anchor.
  const realEntries = entries.filter(isMeasuredSession);

  // Find the most recent memory_cleanup_at timestamp across all REAL entries.
  for (const entry of realEntries) {
    const ts = entry.memory_cleanup_at;
    if (typeof ts === 'string' && ts.length > 0) {
      if (lastCleanupAt === null || ts > lastCleanupAt) {
        lastCleanupAt = ts;
      }
    }
  }

  // Count REAL entries newer than the last cleanup (or total REAL entries
  // when no cleanup ever ran).
  if (lastCleanupAt === null) {
    sessionsSinceCleanup = realEntries.length;
  } else {
    for (const entry of realEntries) {
      const startedAt = entry.started_at;
      if (typeof startedAt === 'string' && startedAt > lastCleanupAt) {
        sessionsSinceCleanup += 1;
      }
    }
  }

  return { memoryLines, lastCleanupAt, sessionsSinceCleanup, sessionsFilePath, deadIndexLinks };
}

/**
 * Longest MEMORY.md line the dead-link scan reads (#1801). Ceiling (BV-004): a
 * longer line is skipped whole, so a dead link on it goes uncounted — an
 * under-count, never a false alarm. An index entry is one short
 * `- [Title](file.md) — hook` line; revisit if a real index carries longer ones.
 */
const MAX_INDEX_LINE_CHARS = 4096;

/**
 * One inline link `[text](target "title")` (#1801): group 1 = `<angle target>`,
 * group 2 = bare target; the optional title is `"…"`, `'…'` or `(…)`. No
 * sub-pattern can cross `[`, `]` or a line break, so the scan stays linear in
 * the line length — it runs synchronously in every SessionStart hook.
 */
const INDEX_LINK_RE =
  /\[[^[\]\n]*\]\(\s*(?:<([^<>\n]+)>|([^\s()<>[\]]+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^()\n]*\)))?\s*\)/g;

/**
 * Targets of the `[text](target)` links in a MEMORY.md body that point inside
 * `memoryDir` but not at an existing regular file (#1801), as written and in
 * document order. Skipped: links with a scheme (`https:`, `mailto:` …), pure
 * `#anchor` links, wiki links `[[name]]` (they carry no `(target)`), links in
 * an inline code span, and targets resolving outside `memoryDir` — those are
 * never stat-ed, so the scan is no existence oracle for arbitrary paths and
 * cannot hang the hook on a network mount. Each link counts on its own — two
 * index lines pointing at the same missing file are two lines to repair.
 *
 * Ceiling (BV-004): a code span is one backtick pair; a ``double-backtick``
 * span holding a link is still scanned. Revisit if an index quotes links so.
 *
 * @param {string} raw        MEMORY.md content.
 * @param {string} memoryDir  Directory the link targets resolve against.
 * @returns {string[]}
 */
function findDeadIndexLinks(raw, memoryDir) {
  const dead = [];
  for (const line of raw.split('\n')) {
    if (line.length > MAX_INDEX_LINE_CHARS) continue;
    // A space, not '': removing a span must not join `[x]` and `(y)` into a link.
    const prose = line.replace(/`[^`]*`/g, ' ');
    for (const m of prose.matchAll(INDEX_LINK_RE)) {
      const target = m[1] ?? m[2];
      if (target.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      let rel = target.split('#')[0];
      try {
        rel = decodeURIComponent(rel);
      } catch {
        /* malformed escape — judge the literal path */
      }
      const abs = path.resolve(memoryDir, rel);
      const fromDir = path.relative(memoryDir, abs);
      if (fromDir === '..' || fromDir.startsWith(`..${path.sep}`) || path.isAbsolute(fromDir)) continue;
      let isFile = false;
      try {
        isFile = statSync(abs).isFile();
      } catch {
        /* missing or unreadable target → dead */
      }
      if (!isFile) dead.push(target);
    }
  }
  return dead;
}

/**
 * Dead MEMORY.md index links in `memoryDir` (#1801) — the one definition behind
 * both the session-start count (`readDreamSignals().deadIndexLinks`) and the
 * /memory-cleanup repair list, so the banner and the repair never disagree.
 *
 * @param {string} memoryDir  Absolute path to the memory dir (use resolveMemoryDir() from './memory-paths.mjs').
 * @returns {string[]|null} Dead link targets as written, in document order;
 *   null when MEMORY.md is absent — not measured is not "no dead links".
 */
export function listDeadIndexLinks(memoryDir) {
  const memoryPath = path.join(memoryDir, 'MEMORY.md');
  if (!existsSync(memoryPath)) return null;
  return findDeadIndexLinks(readFileSync(memoryPath, 'utf8'), memoryDir);
}

// ---------------------------------------------------------------------------
// Decision function
// ---------------------------------------------------------------------------

/**
 * Decide whether session-start should report that memory cleanup is due.
 *
 * Rules (PRD F2.2):
 *   - threshold === 0 → never trigger (kill-switch).
 *   - memoryLines > softLimit → trigger (size-based).
 *   - sessionsSinceLastCleanup >= threshold → trigger (cadence-based).
 *
 * The function is read-only — it never writes any file. Callers may pass an
 * explicit `signals` object for testing; when omitted, readDreamSignals() is
 * invoked.
 *
 * @param {object} args
 * @param {string} args.repoRoot
 * @param {string} args.memoryDir
 * @param {number} [args.threshold=5]   memory-cleanup-threshold from config.
 * @param {number} [args.softLimit=180] memory-cleanup-soft-limit from config.
 * @param {object} [args.signals]       Pre-computed signals (skips disk reads).
 * @returns {Promise<{trigger:boolean, reason:string, signals:object}>}
 */
export async function shouldDispatchAutoDream({
  repoRoot,
  memoryDir,
  threshold = 5,
  softLimit = 180,
  signals,
} = {}) {
  // Kill-switch first — bail before any I/O.
  if (threshold === 0) {
    return {
      trigger: false,
      reason: 'kill-switch (memory-cleanup-threshold=0)',
      signals: signals ?? { memoryLines: 0, sessionsSinceCleanup: 0, lastCleanupAt: null },
    };
  }

  const resolved = signals ?? (await readDreamSignals({ repoRoot, memoryDir }));

  // Size-based trigger first — overrides cadence.
  if (resolved.memoryLines > softLimit) {
    return {
      trigger: true,
      reason: `memory-soft-limit-exceeded (lines=${resolved.memoryLines} > softLimit=${softLimit})`,
      signals: resolved,
    };
  }

  // Cadence-based trigger.
  if (resolved.sessionsSinceCleanup >= threshold) {
    return {
      trigger: true,
      reason: `cadence-threshold-met (sessions-since-cleanup=${resolved.sessionsSinceCleanup} >= threshold=${threshold})`,
      signals: resolved,
    };
  }

  return {
    trigger: false,
    reason: `under-thresholds (memory=${resolved.memoryLines}/${softLimit}, sessions=${resolved.sessionsSinceCleanup}/${threshold})`,
    signals: resolved,
  };
}

// ---------------------------------------------------------------------------
// pending-dream.md — atomic write / read / apply
// ---------------------------------------------------------------------------

/**
 * Resolve the canonical pending-dream sidecar path. The file lives under
 * `.orchestrator/pending-dream.md` relative to the repo root so it survives
 * across sessions while staying out of the vault-mirror scope.
 *
 * @param {string} repoRoot
 * @returns {string}
 */
function pendingDreamPath(repoRoot) {
  return path.join(repoRoot, '.orchestrator', 'pending-dream.md');
}

/**
 * Write the proposed dream diff to `.orchestrator/pending-dream.md` atomically.
 *
 * Caller supplies the body (a Markdown document containing the diff and any
 * narrative). This helper prepends a minimal YAML frontmatter block carrying
 * the metadata session-end's Final Report and the next session's --apply-pending
 * step both rely on.
 *
 * Atomicity: `atomicWriteText` (`<dir>/.<name>.tmp.<hex>`, then rename()). Same-fs rename is
 * atomic on POSIX — observers see either the previous file or the new one,
 * never a half-written intermediate.
 *
 * @param {object} args
 * @param {string} args.repoRoot
 * @param {string} args.diff                Complete-replacement MEMORY.md body, in exactly one
 *   fenced ```markdown block (never git-style unified-diff hunks) — see the
 *   Serialisation contract in `skills/memory-cleanup/SKILL.md`.
 * @param {string} [args.sourceSession]     Session id that produced the proposal.
 * @param {number} [args.memoryLinesBefore] MEMORY.md line count before.
 * @param {number} [args.proposedLinesAfter] MEMORY.md line count after the proposed diff.
 * @returns {Promise<{path:string, bytes:number}>}
 */
export async function writePendingDream({
  repoRoot,
  diff,
  sourceSession = null,
  memoryLinesBefore = null,
  proposedLinesAfter = null,
}) {
  if (typeof diff !== 'string' || diff.trim().length === 0) {
    throw new TypeError('writePendingDream: diff must be a non-empty string');
  }

  const target = pendingDreamPath(repoRoot);
  await mkdir(path.dirname(target), { recursive: true });

  const generatedAt = new Date().toISOString();
  const frontmatter = [
    '---',
    `generated_at: ${generatedAt}`,
    `source_session: ${JSON.stringify(sourceSession ?? 'unknown')}`,
    `memory_lines_before: ${JSON.stringify(memoryLinesBefore ?? null)}`,
    `proposed_lines_after: ${JSON.stringify(proposedLinesAfter ?? null)}`,
    '---',
    '',
  ].join('\n');

  const content = `${frontmatter}${diff}${diff.endsWith('\n') ? '' : '\n'}`;
  const res = await atomicWriteText(target, content, { tmpPrefix: `.${path.basename(target)}.tmp` });
  if (!res.ok) throw envelopeToError(res);

  return { path: target, bytes: res.bytes };
}

/**
 * Read `.orchestrator/pending-dream.md` if present. Returns the raw file body
 * (including frontmatter) so callers can decide how to parse it. Returns null
 * when the file is absent.
 *
 * @param {object} args
 * @param {string} args.repoRoot
 * @returns {Promise<string|null>}
 */
export async function readPendingDream({ repoRoot }) {
  const target = pendingDreamPath(repoRoot);
  if (!existsSync(target)) return null;
  return readFile(target, 'utf8');
}

/**
 * Internal: parse the YAML-style frontmatter block at the top of a
 * pending-dream.md file. Returns the parsed fields and the body that follows.
 *
 * The frontmatter is intentionally hand-rolled (no yaml dep) — it only carries
 * the three flat keys writePendingDream() emits.
 *
 * @param {string} content
 * @returns {{frontmatter: Record<string,string>, body: string}} an unclosed block has an empty body
 */
function parsePendingDream(content) {
  const lines = content.split('\n');
  if (lines[0] !== '---') {
    return { frontmatter: {}, body: content };
  }
  const frontmatter = {};
  let i = 1;
  while (i < lines.length && lines[i] !== '---') {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx > 0) {
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      frontmatter[key] = val;
    }
    i += 1;
  }
  // Skip the closing '---' and an optional blank separator line.
  let bodyStart = i + 1;
  if (lines[bodyStart] === '') bodyStart += 1;
  return { frontmatter, body: lines.slice(bodyStart).join('\n') };
}

/**
 * Internal: extract a fenced code block tagged as `diff` or `markdown` from
 * the body, returning its inner contents. When no fenced diff is present,
 * returns the full body verbatim — letting --dry-run drop a freeform proposal.
 *
 * @param {string} body
 * @returns {string}
 */
function extractDiffBlock(body) {
  const fenceMatch = body.match(/```(?:diff|markdown)?\n([\s\S]*?)```/);
  if (fenceMatch) return fenceMatch[1];
  return body;
}

/**
 * Internal: does the body carry text beside the block {@link extractDiffBlock}
 * takes out? The writer puts the whole proposal into one block or uses none. A
 * code sample inside an unwrapped proposal would otherwise replace MEMORY.md (#2602).
 *
 * @param {string} body
 * @returns {boolean}
 */
function hasTextBesideBlock(body) {
  const rest = body.replace(/```(?:diff|markdown)?\n[\s\S]*?```/, '');
  return rest !== body && rest.trim() !== '';
}

/**
 * Internal: detect whether an extracted block is a git-style unified diff
 * (hunks meant to be applied against an existing file) rather than a
 * complete-replacement Markdown body (issue #717).
 *
 * Detection is keyed on git-diff-SPECIFIC line signatures — deliberately NOT
 * a bare `^[+-]` / `^- ` matcher, because MEMORY.md legitimately contains
 * markdown bullets (`- [Title](file.md) — hook`) that such a naive matcher
 * would false-positive on.
 *
 * @param {string} block
 * @returns {boolean}
 */
function isGitStyleDiff(block) {
  return /^--- /m.test(block) || /^\+\+\+ /m.test(block) || /^@@ .* @@/m.test(block);
}

/**
 * Internal: count the code fences in a raw sidecar body, whatever their
 * language or indent: `extractDiffBlock()` ends at the next fence mark anywhere,
 * so an indented block inside the proposal would cut it off. More than one block is the multi-file / multi-hunk sidecar
 * signature (issue #717) — `extractDiffBlock()` only ever
 * consumes the FIRST fence, so a multi-fence body silently drops every
 * subsequent hunk/section if applied naively.
 *
 * @param {string} body
 * @returns {number}
 */
function countFencedBlocks(body) {
  return (body.match(/```/g) ?? []).length / 2;
}

/**
 * Internal: detect a fenced code block tagged with a language extractDiffBlock()
 * does not recognize (issue #720) — e.g. ```js, ```python. extractDiffBlock()'s
 * regex only matches `diff` / `markdown` / untagged (bare ``` immediately
 * followed by a newline) fences; any OTHER tag word sits between the opening
 * ``` and the required newline, so the match fails outright and
 * extractDiffBlock() falls back to returning the RAW body verbatim — literal
 * fence markers included — which would otherwise be written straight into
 * MEMORY.md unrefused.
 *
 * Detection is keyed on `extractedBlock === body` (extraction found nothing to
 * strip) AND the body containing an actual fence-opening line. The first half
 * of that conjunction alone is not sufficient: a genuinely fence-free freeform
 * body (issue #502's accepted verbatim-fallback contract) also has
 * `extractedBlock === body`, and must NOT be refused.
 *
 * @param {string} body
 * @param {string} extractedBlock
 * @returns {boolean}
 */
function hasUnrecognizedFence(body, extractedBlock) {
  return extractedBlock === body && /^```/m.test(body);
}

/**
 * Apply the pending dream by overwriting MEMORY.md with the body the
 * proposal carries, then deleting the sidecar.
 *
 * Behaviour (PRD F2.2):
 *   - Returns `{ applied: false, reason: 'missing' }` when no sidecar exists.
 *   - Returns `{ applied: false, reason: 'stale' }` when the sidecar is older
 *     than 14 days (caller should re-run --dry-run).
 *   - Returns `{ applied: false, reason: 'stale-index', driftMs }` (#788) when
 *     MEMORY.md's mtime is newer than the sidecar's `generated_at` — MEMORY.md
 *     was updated BETWEEN the producing --dry-run and this apply, so a
 *     complete-replacement write would clobber those interim edits. MEMORY.md
 *     is left untouched and the sidecar is PRESERVED so the caller can re-run
 *     --dry-run against the current MEMORY.md. A missing MEMORY.md never
 *     triggers this (nothing to clobber). Strict `>`: equal mtimes are clock
 *     resolution noise, not a drift signal.
 *   - Returns `{ applied: false, reason: 'unsupported-format' }` (#717) when
 *     the extracted block is a git-style diff (`isGitStyleDiff()`), the raw
 *     sidecar body contains more than one fenced block (`countFencedBlocks()`
 *     > 1), or the body contains a fence tagged with an unrecognized language
 *     (`hasUnrecognizedFence()`, issue #720 — e.g. ```js, ```python; only
 *     `diff` / `markdown` / untagged fences are recognized), or nothing to
 *     write, or a `generated_at` that is no date. MEMORY.md is left
 *     untouched and the sidecar is PRESERVED (not unlinked) so the proposal
 *     can be regenerated in the correct format.
 *   - On success: deletes the sidecar, returns line-count deltas.
 *
 * The proposal is expected to embed the *complete* replacement body of
 * MEMORY.md inside a single fenced ```` ```diff ```` or ```` ```markdown ````
 * block. Free-form bodies are accepted but treated as the full replacement
 * verbatim — the dry-run subagent owns the format; this helper is the
 * consumer, and it refuses formats it cannot safely apply (see above).
 *
 * @param {object} args
 * @param {string} args.repoRoot
 * @param {string} args.memoryDir
 * @param {number} [args.maxAgeDays=14]
 * @returns {Promise<{applied:boolean, reason?:string, ageDays?:number, driftMs?:number, linesBefore?:number, linesAfter?:number, path?:string}>}
 */
export async function applyPendingDream({ repoRoot, memoryDir, maxAgeDays = 14 }) {
  const target = pendingDreamPath(repoRoot);
  if (!existsSync(target)) {
    return { applied: false, reason: 'missing' };
  }

  const content = await readFile(target, 'utf8');
  const { frontmatter, body } = parsePendingDream(content);

  const memoryPath = path.join(memoryDir, 'MEMORY.md');

  // Staleness check — refuse if generated_at is older than maxAgeDays.
  const generatedAt = frontmatter.generated_at;
  if (typeof generatedAt === 'string' && generatedAt.length > 0) {
    const generatedMs = Date.parse(generatedAt);
    // Neither check below can run on a broken date.
    if (Number.isNaN(generatedMs)) return { applied: false, reason: 'unsupported-format' };
    const ageDays = (Date.now() - generatedMs) / (1000 * 60 * 60 * 24);
    if (ageDays > maxAgeDays) {
      return { applied: false, reason: 'stale', ageDays: Math.round(ageDays) };
    }

    // Drift check (#788) — refuse if MEMORY.md changed AFTER the producing
    // --dry-run. applyPendingDream is a complete-replacement write frozen on
    // the dry-run snapshot; an interim MEMORY.md edit would be silently
    // clobbered. A missing MEMORY.md has nothing to clobber.
    //
    // Resolution note: `generated_at` is `new Date().toISOString()`, truncated
    // to whole milliseconds, whereas statSync().mtimeMs carries sub-ms
    // (nanosecond) precision on APFS/ext4. Comparing them raw makes a
    // MEMORY.md written in the SAME millisecond as the sidecar (mtimeMs
    // fractionally > the floored generatedMs) look like drift. Floor mtimeMs
    // to the resolution `generated_at` actually has. The system clock and
    // the filesystem clock can also disagree by a millisecond (Windows), so
    // drift is signalled only beyond CLOCK_SKEW_TOLERANCE_MS: up to the
    // tolerance = clock noise, tolerance + 1 ms or later = a real write.
    if (existsSync(memoryPath)) {
      const memoryMtimeMs = statSync(memoryPath).mtimeMs;
      if (Math.floor(memoryMtimeMs) > generatedMs + CLOCK_SKEW_TOLERANCE_MS) {
        return { applied: false, reason: 'stale-index', driftMs: Math.round(memoryMtimeMs - generatedMs) };
      }
    }
  }

  let linesBefore = 0;
  if (existsSync(memoryPath)) {
    const raw = await readFile(memoryPath, 'utf8');
    linesBefore = raw.length === 0 ? 0 : raw.split('\n').length;
  }

  const extractedBlock = extractDiffBlock(body);

  // Guard (#717, extended #720): refuse formats this applier cannot safely
  // consume. A git-style diff (hunks), a multi-fence body, or a fence tagged
  // with a language extractDiffBlock() doesn't recognize (e.g. ```js) written
  // verbatim (fence markers included) as the new MEMORY.md would corrupt the
  // index / silently drop subsequent sections / pollute MEMORY.md with a
  // literal fence marker. Preserve the sidecar — do NOT write, do NOT unlink
  // — so the operator can regenerate a complete-body proposal via --dry-run.
  // An empty block would empty MEMORY.md.
  if (extractedBlock.trim() === '' || isGitStyleDiff(extractedBlock) || countFencedBlocks(body) > 1 || hasUnrecognizedFence(body, extractedBlock) || hasTextBesideBlock(body)) {
    return { applied: false, reason: 'unsupported-format' };
  }

  const newBody = extractedBlock.trimEnd() + '\n';
  await mkdir(path.dirname(memoryPath), { recursive: true });
  const res = await atomicWriteText(memoryPath, newBody, { tmpPrefix: '.MEMORY.md.tmp' });
  if (!res.ok) throw envelopeToError(res);

  const linesAfter = newBody.length === 0 ? 0 : newBody.split('\n').length;

  // Consume the sidecar — success leaves no pending file behind.
  await unlink(target);

  return { applied: true, linesBefore, linesAfter, path: memoryPath };
}
