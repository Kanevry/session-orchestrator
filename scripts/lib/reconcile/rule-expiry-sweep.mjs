/**
 * reconcile/rule-expiry-sweep.mjs — the missing REMOVAL half of the
 * generated-rule TTL (issue #1377).
 *
 * `scripts/lib/rule-loader.mjs` filters an expired machine-generated rule out
 * of injection at READ time. Nothing ever removed one from disk, so an expired
 * consolidated file stays tracked, keeps costing bytes against the
 * `generated-byte-ceiling`, and keeps reading as live corpus to every human and
 * every grep — while the loader silently stops shipping it. This module is the
 * mechanical sweep that closes the gap.
 *
 * ## Why removing PROSE is not the same as removing a PAIR
 *
 * `/reconcile` dedupes exclusively on the `## Provenance` bullets —
 * `defaultReadMaterializedProvenance` in `./engine.mjs` scans
 * `.claude/rules/*.md` for `learning-key:` / `learning-id:` markers and treats
 * any match as "already materialized" (#484, #1242). Two consequences fix the
 * design of this file:
 *
 *   - Removing an entry's PROSE is invisible to dedupe. Safe.
 *   - Removing its PAIR (or the whole FILE) makes `/reconcile` re-propose the
 *     learning on the next run. Expensive, and silently so.
 *
 * Therefore: **a pair is NEVER deleted while its file survives.** Sweeping an
 * expired entry deletes its prose block and converts the pair to the
 * `markers only` shape already present in the corpus — a same-line HTML
 * comment appended to the `- learning-id:` bullet. The backticked id stays
 * regex-visible to the dedupe scan, which is the whole point.
 *
 * ## Fail-open, twice
 *
 * Entries carry NO date of their own. A per-entry date is recoverable only via
 * the pair's `learning-id` → `.orchestrator/metrics/learnings.jsonl`
 * `expires_at`. Measured 2026-09-17 @ 9e8146b4: 87 of 92 unique ids in the
 * corpus resolve, 5 do not. So:
 *
 *   1. **Unresolvable id → the entry is KEPT** and counted in
 *      `unresolvedPairIds`. A sweep that guessed would delete prose on no
 *      evidence, and a file with any unresolved pair is never deleted.
 *   1b. **Unrecognised counter sentence → `action: 'keep'` + a `skipped`
 *      record (`no-counter-sentence`), and NO write of any kind** — not a
 *      rewrite, not a raise, not a delete. Every write here moves the
 *      frontmatter `expires-at` and the body sentence that restates it; when
 *      only the header moves, the file ships a header contradicting a body
 *      sentence that forbids exactly that correction (GH#70, reported from a
 *      German-language consumer corpus 2026-09-20). Recognising a second
 *      spelling ({@link COUNTER_FORMS}) is the narrow half of that fix; the
 *      refusal is the half that holds for the third language too. A file
 *      with NO counter sentence is not refused (#1875): with nothing in the
 *      body to restate the header, no write can contradict it.
 *   2. **Ambiguous file → `action: 'keep'` + a `skipped` record.** The
 *      entry↔pair mapping is POSITIONAL: the k-th `### ` heading belongs to the
 *      k-th non-`markers only` pair. That 1:1 mapping holds in only 3 of the 7
 *      live files (measured 2026-09-17: measurement-discipline 12/12,
 *      process-contracts 6/6, toolchain-and-build 10/10; guard-design 8≠11,
 *      identity-and-locks 9≠10, test-hygiene 7≠8,
 *      review-and-adapter-contracts 9≠12 — several learnings were merged into
 *      one prose entry there). Where it does not hold, this module reports
 *      `no-1to1-mapping` and touches nothing. It never guesses which paragraph
 *      belongs to which learning.
 *
 * ## Header recompute is ONE-DIRECTIONAL: raised, never lowered
 *
 * A consolidated file's frontmatter `expires-at` plus the body sentence
 * ``**`expires-at` <D> = the EARLIEST of the <N> absorbed dates**`` must not
 * outlive its shortest-lived content. The two directions of a
 * header-vs-content discrepancy are NOT symmetric, so they are handled
 * differently:
 *
 *   - **Header EARLIER than the earliest absorbed date → RAISED, and that raise
 *     is itself a rewrite trigger** (`action: 'rewrite'`,
 *     `reason: 'header-raise'`). Left alone, the cliff has no way back:
 *     `scripts/lib/rule-loader.mjs` drops a file whose header has passed out of
 *     injection even though not one absorbed entry expired, while the surviving
 *     `learning-key`/`learning-id` markers keep `/reconcile` treating those
 *     learnings as materialized — so the substance goes dark silently and is
 *     never re-proposed. Measured 2026-09-18 (`--json`, live corpus): 3 of 7
 *     files are in that state (`identity-and-locks` 2026-10-01 vs 2026-10-02,
 *     `process-contracts` 2026-10-04 vs 2026-10-27, `toolchain-and-build`
 *     2026-10-01 vs 2026-10-16), i.e. 31.5 kB of corpus that would fall dark
 *     with nothing expired.
 *   - **Header LATER than the earliest absorbed date → NEVER lowered**, only
 *     reported via the per-plan `advisory` field. Lowering on every run would
 *     shorten a healthy file's TTL — killing an entry early — on the very first
 *     live invocation, which is the direction that destroys substance rather
 *     than preserving it.
 *
 * The raise is MINIMAL: exactly the frontmatter `expires-at:` line and the
 * `COUNTER_RE` body sentence change; every other byte of the file is left
 * untouched (see {@link rewriteHeaderOnly}). It needs no entry↔pair mapping —
 * it compares the frontmatter date against dates read out of `learnings.jsonl`
 * by id — so a `no-1to1-mapping` file gets it too, exactly like the advisory
 * (see {@link headerAdvisory}); that file's `skipped` record refers to the
 * PROSE sweep, which still touches nothing there.
 *
 * `reason` rather than a novel `action` value, deliberately: the CLI
 * (`scripts/sweep-expired-rules.mjs`) aggregates its human summary line and its
 * `applied` counters over the three actions `rewrite`/`delete`/`keep` only, so a
 * fourth action name would make a header raise invisible in exactly the preview
 * an operator reads before `--apply`. A raise IS a write; it is counted as one.
 *
 * Measured 2026-09-18 (`node scripts/sweep-expired-rules.mjs --json`, 7 files
 * scanned, 0 expired, 0 skipped): **3 of the 7 carry a discrepancy**, all three
 * in the header-EARLIER direction and therefore all three raises —
 * `identity-and-locks` 2026-10-01 → 2026-10-02, `process-contracts` 2026-10-04
 * → 2026-10-27, `toolchain-and-build` 2026-10-01 → 2026-10-16. The other four
 * agree with their content. (An earlier reading on 2026-09-17 listed six
 * discrepancies including three header-LATER ones; the corpus has been
 * hand-consolidated since, so re-measure rather than trusting either list.)
 *
 * Before the advisory moved above the skip branch it reached only the 3
 * 1:1-mappable files, which structurally excluded the four merged-prose files —
 * `test-hygiene` among them, i.e. the instrument could not report the very
 * defect its docblock named.
 *
 * Two populations, stated because they are not the same:
 *   - `newExpiresAt` (D) for an expired-entries rewrite = the earliest
 *     `expires_at` over resolvable pairs that have not passed the sweep cutoff,
 *     including markers-only pairs. Excluding dates before the cutoff keeps
 *     the prose just swept from immediately expiring the rewritten file.
 *   - `newAbsorbedCount` (N) = the number of pairs REMAINING IN THE FILE.
 *     Measured 2026-09-17: all 7 live sentences carry the TOTAL pair count
 *     (15/9/13/17/16/10/12), markers-only pairs included — an absorbed date
 *     stays absorbed after its prose is gone. Since this module never removes a
 *     pair from a surviving file, N is stable across a rewrite by construction;
 *     it is re-emitted from the parse rather than copied so it cannot drift if
 *     the pair population ever does change.
 *
 * ## Deleting a whole file
 *
 * A file is deleted only when it has ZERO kept and ZERO unresolved pairs — i.e.
 * every substantive entry expired. Because the delete DOES remove provenance
 * pairs, every pair's `learning_key` is stamped via `markCandidateProcessed`
 * BEFORE the unlink (`docs/rule-authoring.md` § Consolidated rules). Stamping
 * after the delete would leave a window in which `/reconcile` sees neither the
 * file nor a terminal candidate record and re-proposes the whole file's worth
 * of learnings.
 *
 * Dry-run is the default and writes NOTHING. {@link applyRuleExpirySweep} is
 * the only write path.
 *
 * @module scripts/lib/reconcile/rule-expiry-sweep
 */

import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { atomicWriteWithBackup } from '../io.mjs';
import { resolveLedgerPath } from '../ledger-path.mjs';
import { parseLearningsText } from '../learnings/io.mjs';
import { archivePathFor } from '../learnings/store-role.mjs';
import { listMachineGeneratedRules } from '../instruction-budget-guard.mjs';
import { isRuleExpired, parseGlobsFrontmatter, ruleExpiryInstantMs } from '../rule-loader.mjs';
import { markCandidateProcessed } from './idempotency.mjs';
import { isUntrustedEndLine } from './sanitize.mjs';

/** Repo-relative learnings store — the only source of a per-entry date. */
export const DEFAULT_LEARNINGS_PATH = '.orchestrator/metrics/learnings.jsonl';

/** Event emitted on `--apply` only, AFTER the writes succeeded. */
export const RULE_EXPIRY_SWEEP_EVENT = 'orchestrator.rules.expiry_sweep_applied';

/**
 * `outcome` written on the candidate records stamped before a file delete.
 *
 * A new member of an ADDITIVE field: the ReconcileCandidate typedef documents
 * that nothing branches on `outcome` (terminality is `processed_at` alone), so
 * an unknown value round-trips unchanged. It is distinct from `'written'` on
 * purpose — the file WAS written once and is now gone, and a census over the
 * store must be able to tell "materialized" from "materialized then swept".
 */
export const SWEPT_OUTCOME = 'expired-swept';

/**
 * Repo-relative manifest naming the rule files a repo copies into OTHER repos
 * and the ones it keeps local on purpose (#2445). Only a baseline repo carries
 * it; everywhere else it is absent.
 */
export const DISTRIBUTION_MANIFEST = 'templates/archetypes.json';

const MS_PER_DAY = 86_400_000;

/**
 * `skipped`/`keep` reasons {@link keepManifestRules} sets. A plan carrying one
 * of them is a file the sweep will never delete on any host, so the
 * maintenance banner must not recommend the sweep for it (HR-106).
 */
export const MANIFEST_KEEP_REASONS = Object.freeze([
  'distributed',
  'baseline-local',
  'distribution-manifest-unreadable',
]);

/**
 * The `.claude/rules/` paths {@link DISTRIBUTION_MANIFEST} names, each with the
 * reason the sweep must not delete it (#2445). In a repo that carries the
 * manifest, its contract requires every listed rule file on disk (measured
 * 2026-12-11 in a baseline repo: a fully expired source was deleted and its
 * `contracts:check` went red; the validator also reports a missing
 * baseline-local rule and every unlisted rule as an orphan). Removing such a
 * rule is a manifest change, not this sweep's job.
 *
 * Lists: `rulePolicy.globalSources`, `rulePolicy.conditional[].sources` and
 * `archetypes[].ruleSources` (reason `distributed`, copied into consumer
 * repos); `rulePolicy.baselineLocalRules[].path` (reason `baseline-local`,
 * kept on purpose in this repo).
 *
 * @param {string} repoRoot
 * @returns {{readable: boolean, paths: Map<string, string>}} `readable: true`
 *   with an empty map when the manifest is absent (behaviour unchanged).
 *   `readable: false` when it is present but cannot be read, is not JSON, has
 *   no `rulePolicy` object or no `globalSources` array: the caller then cannot
 *   tell a listed file from an unlisted one and must refuse every delete.
 */
export function readManifestRulePaths(repoRoot) {
  const unreadable = { readable: false, paths: new Map() };
  let raw;
  try {
    raw = readFileSync(join(repoRoot, DISTRIBUTION_MANIFEST), 'utf8');
  } catch (err) {
    return err?.code === 'ENOENT' ? { readable: true, paths: new Map() } : unreadable;
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return unreadable;
  }
  const policy = doc?.rulePolicy;
  // `globalSources` is the one list every manifest carries; a policy without it
  // is a shape this reader does not know, and an empty map would let deletes run.
  if (policy === null || typeof policy !== 'object' || !Array.isArray(policy.globalSources)) {
    return unreadable;
  }
  const paths = new Map();
  const add = (list, reason) => {
    if (!Array.isArray(list)) return;
    for (const p of list) {
      if (typeof p === 'string') paths.set(p.replaceAll('\\', '/').replace(/^\.\//, ''), reason);
    }
  };
  add(policy.globalSources, 'distributed');
  for (const c of Array.isArray(policy.conditional) ? policy.conditional : []) add(c?.sources, 'distributed');
  const archetypes = doc.archetypes;
  const archetypeList = Array.isArray(archetypes)
    ? archetypes
    : archetypes !== null && typeof archetypes === 'object'
      ? Object.values(archetypes)
      : [];
  for (const a of archetypeList) add(a?.ruleSources, 'distributed');
  const local = Array.isArray(policy.baselineLocalRules) ? policy.baselineLocalRules : [];
  add(local.map((entry) => entry?.path), 'baseline-local');
  return { readable: true, paths };
}

/**
 * Turn every `delete` plan on a manifest-listed rule file into a byte-identical
 * `keep` (#2445), and report it under `skipped` so the dry run names it. The
 * stamp keys go too: nothing is removed, so no learning may be marked swept.
 * The manifest is read only when a delete is planned at all.
 *
 * @param {Array<object>} plans   mutated in place
 * @param {Array<{file: string, reason: string}>} skipped   appended to
 * @param {string} repoRoot
 */
function keepManifestRules(plans, skipped, repoRoot) {
  if (!plans.some((p) => p.action === 'delete')) return;
  const manifest = readManifestRulePaths(repoRoot);
  for (let i = 0; i < plans.length; i += 1) {
    const plan = plans[i];
    if (plan.action !== 'delete') continue;
    const reason = manifest.readable
      ? (manifest.paths.get(`.claude/rules/${plan.file.split(sep).join('/')}`) ?? null)
      : 'distribution-manifest-unreadable';
    if (reason === null) continue;
    const { stampKeys = [], reason: _deleteReason, ...rest } = plan;
    plans[i] = {
      ...rest,
      action: 'keep',
      reason,
      newExpiresAt: null,
      newAbsorbedCount: stampKeys.length,
      bytesAfter: rest.bytesBefore,
    };
    skipped.push({ file: plan.file, reason });
  }
}

const PAIR_KEY_RE = /^- learning-key:\s*`([^`]+)`/;
const PAIR_ID_RE = /^- learning-id:\s*`([^`]+)`(.*)$/;

/**
 * The recognised spellings of the body counter sentence, each with the date as
 * capture 1 and the absorbed-pair count as capture 2, in that order.
 *
 * The `d` flag is load-bearing: {@link spliceCounterLine} rewrites the line by
 * replacing exactly the two captured SPANS, so every other byte — the wording,
 * the language, any trailing clause — survives a rewrite untouched. That is why
 * a second language costs one entry here and no re-templating anywhere: a
 * template would silently translate a German sentence into English on the first
 * header raise.
 *
 * English is this repo's own form (all 7 live consolidated files, measured
 * 2026-09-20 @ 9b118cf6: `grep -n 'EARLIEST of the' .claude/rules/*.md` → 7
 * hits, `grep -rn 'FRUEHESTE\|FRÜHESTE' .claude/rules/` → 0). German is the
 * consumer-side form reported from a consumer repo (GH#70, 2026-09-20), where a
 * raise lifted the frontmatter and left the body sentence claiming the older
 * date — the sentence that literally forbids correcting it upward.
 *
 * @type {readonly RegExp[]}
 */
const COUNTER_FORMS = Object.freeze([
  // English, tolerant (#1875): `EARLIEST` / `Earliest` / `earliest`, both
  // `the` optional — this repo's `= the EARLIEST of the N absorbed dates` and a
  // consumer repo's hand-consolidated `= earliest of N absorbed dates` say the
  // same thing. An explicit alternation rather than an `(?i:…)` modifier group:
  // Node accepts the modifier, the repo's ESLint parser rejects it.
  /^\*\*`expires-at` (\S+) = (?:the )?(?:EARLIEST|[Ee]arliest) of (?:the )?(\d+) absorbed dates\*\*/d,
  /^\*\*`expires-at` (\S+) = das FR(?:UE|Ü)HESTE der (\d+) aufgenommenen Daten\*\*/d,
]);

/**
 * Detects a line that IS a counter sentence, recognised or not: a line opening
 * with bold `` **`expires-at` `` and carrying an `=` before the bold closes.
 *
 * This is what separates the two cases #1875 found behind one refusal: a file
 * with NO counter sentence (frontmatter `expires-at:` is its only restatement,
 * so a header write cannot contradict any body line) versus a file whose
 * sentence is PRESENT in a spelling {@link COUNTER_FORMS} cannot read (GH#70 —
 * a header write would contradict it, so the file is refused). Scanned over the
 * body only, outside the frontmatter and above `## Provenance`; the provenance
 * comment's plain-text "expires-at is the EARLIEST …" note and its
 * `- expires-at:` bullet are not bold-led and never match.
 *
 * Ceiling (BV-004): a counter sentence that does NOT open its line with that
 * bold token — inside a list item, a blockquote, or in plain text — reads as
 * ABSENT, so its file is processed and a header write could leave that line
 * stale. Every counter sentence measured so far (this repo's consolidated files
 * and a consumer repo's, 2026-11-01) is bold-led at line start. Revisit trigger:
 * the first consolidated file whose counter sentence is not.
 */
const COUNTER_PRESENT_RE = /^\*\*`expires-at`[^*]*=/;

const HEADING_PREFIX = '### ';
const PROVENANCE_HEADING = '## Provenance';

/**
 * Match one line against every recognised counter-sentence form.
 *
 * @param {string} line
 * @returns {{date: string, count: number, match: RegExpExecArray}|null}
 */
function matchCounterLine(line) {
  for (const form of COUNTER_FORMS) {
    const m = form.exec(line);
    if (m) return { date: m[1], count: Number(m[2]), match: m };
  }
  return null;
}

/**
 * Rewrite a counter-sentence line to a new date and count by splicing the two
 * captured spans, leaving every other byte — wording, language, trailing text —
 * exactly as authored.
 *
 * Splices BACK-TO-FRONT (count before date) so the earlier capture's indices
 * stay valid while the later text is replaced.
 *
 * @param {string} line   the line as it stands in the file
 * @param {string} date   `YYYY-MM-DD` to write
 * @param {number} count  the absorbed-pair count to write
 * @returns {string} the rewritten line, or `line` unchanged when no form matches
 */
function spliceCounterLine(line, date, count) {
  const hit = matchCounterLine(line);
  if (!hit) return line;
  const [dateStart, dateEnd] = hit.match.indices[1];
  const [countStart, countEnd] = hit.match.indices[2];
  return (
    line.slice(0, dateStart) +
    date +
    line.slice(dateEnd, countStart) +
    String(count) +
    line.slice(countEnd)
  );
}

/**
 * Parse a consolidated machine-generated rule file into its editable parts.
 *
 * PURE — takes and returns data, touches no disk. Line-based on purpose: the
 * rewrite is a line splice, and a round-trip through a Markdown AST would
 * reformat parts of the file this sweep has no business touching.
 *
 * @param {string} content raw file contents
 * @returns {{
 *   lines: string[],
 *   expiresAtLine: number,
 *   expiresAt: string|null,
 *   counterLine: number,
 *   counterDate: string|null,
 *   counterCount: number|null,
 *   counterUnrecognisedLine: number,
 *   entries: Array<{heading: string, start: number, end: number}>,
 *   provenanceLine: number,
 *   pairs: Array<{key: string, id: string, keyLine: number, idLine: number, markersOnly: boolean}>
 * }} Line indices are `-1` when absent.
 *   `counterUnrecognisedLine` is the first body line above `## Provenance` that
 *   {@link COUNTER_PRESENT_RE} reads as a counter sentence but no
 *   {@link COUNTER_FORMS} entry recognises, `-1` when there is none.
 */
export function parseConsolidatedRule(content) {
  const lines = String(content ?? '').split('\n');

  let expiresAtLine = -1;
  let expiresAt = null;
  let counterLine = -1;
  let counterDate = null;
  let counterCount = null;
  let counterUnrecognisedLine = -1;
  let provenanceLine = -1;
  let untrustedEndLine = -1;

  // Frontmatter is the FIRST `---`-delimited block only; an `expires-at:` in
  // the body (a learning quoting one) must never be mistaken for the header.
  let frontmatterEnd = -1;
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i] === '---') {
        frontmatterEnd = i;
        break;
      }
    }
  }
  for (let i = 1; i < frontmatterEnd; i += 1) {
    const m = /^expires-at:\s*(\S+)\s*$/.exec(lines[i]);
    if (m) {
      expiresAtLine = i;
      expiresAt = m[1];
      break;
    }
  }
  // The VALUE is taken the loader's way (quote-stripped): a hand-edited
  // `"2026-06-01"` would otherwise reach Date.parse with its quotes and be read
  // as LOCAL midnight — up to 26 h before the loader stops injecting the rule.
  // The line index above stays the rewrite anchor.
  if (expiresAtLine >= 0) {
    try {
      const loaderValue = parseGlobsFrontmatter(String(content ?? '')).meta['expires-at'];
      if (typeof loaderValue === 'string') expiresAt = loaderValue;
    } catch {
      // frontmatter the loader rejects — keep the raw value (fail-open downstream)
    }
  }

  const bodyStart = frontmatterEnd >= 0 ? frontmatterEnd + 1 : 0;
  for (let i = bodyStart; i < lines.length; i += 1) {
    const hit = matchCounterLine(lines[i]);
    if (hit) {
      if (counterLine === -1) {
        counterLine = i;
        counterDate = hit.date;
        counterCount = hit.count;
      }
      continue;
    }
    if (
      counterUnrecognisedLine === -1 &&
      provenanceLine === -1 &&
      COUNTER_PRESENT_RE.test(lines[i])
    ) {
      counterUnrecognisedLine = i;
    }
    if (untrustedEndLine === -1 && isUntrustedEndLine(lines[i])) untrustedEndLine = i;
    if (provenanceLine === -1 && lines[i] === PROVENANCE_HEADING) provenanceLine = i;
  }

  // Prose entries live between the frontmatter and the provenance block. The
  // hard stop is whichever comes first of the untrusted-content sentinel and
  // the `## Provenance` heading, so a `### ` heading inside the provenance
  // block (none today, but nothing forbids one) can never be read as an entry.
  const proseEnd = Math.min(
    ...[untrustedEndLine, provenanceLine, lines.length].filter((n) => n >= 0),
  );
  /** @type {Array<{heading: string, start: number, end: number}>} */
  const entries = [];
  for (let i = bodyStart; i < proseEnd; i += 1) {
    if (!lines[i].startsWith(HEADING_PREFIX)) continue;
    if (entries.length > 0) entries[entries.length - 1].end = i;
    entries.push({ heading: lines[i].slice(HEADING_PREFIX.length).trim(), start: i, end: proseEnd });
  }

  /** @type {Array<{key: string, id: string, keyLine: number, idLine: number, markersOnly: boolean}>} */
  const pairs = [];
  /** @type {{key: string, keyLine: number}|null} */
  let pendingKey = null;
  const pairScanStart = provenanceLine >= 0 ? provenanceLine + 1 : lines.length;
  for (let i = pairScanStart; i < lines.length; i += 1) {
    const keyMatch = PAIR_KEY_RE.exec(lines[i]);
    if (keyMatch) {
      pendingKey = { key: keyMatch[1].trim(), keyLine: i };
      continue;
    }
    const idMatch = PAIR_ID_RE.exec(lines[i]);
    if (!idMatch || !pendingKey) continue;
    pairs.push({
      key: pendingKey.key,
      id: idMatch[1].trim(),
      keyLine: pendingKey.keyLine,
      idLine: i,
      markersOnly: /markers only/.test(idMatch[2]),
    });
    pendingKey = null;
  }

  return {
    lines,
    expiresAtLine,
    expiresAt,
    counterLine,
    counterDate,
    counterCount,
    counterUnrecognisedLine,
    entries,
    provenanceLine,
    pairs,
  };
}

/**
 * Read the archive and live `learnings.jsonl` into `id -> expires_at`,
 * counting malformed lines separately for each source.
 *
 * Malformed lines are COUNTED, never silently dropped: a leniently-skipping
 * JSONL parser turns a partial read into a clean verdict, and this sweep
 * DELETES prose on the strength of that verdict.
 *
 * Boundary (BV-004, #1685): the index reads the live store and archive, never the
 * sibling `learnings-inbox.jsonl` (#1516). An inbox-only id resolves as absent:
 * consolidated pairs stay unresolved/kept, a single-entry file falls back to
 * its own `expires-at`. Including the inbox would not be purely conservative —
 * a resolvable past `expires_at` would let `rewriteContent` remove a pair that
 * is kept today. Ceiling: an inbox record's later `expires_at` cannot delay a
 * single-entry delete. Revisit trigger: the first real inbox host, or a
 * generated rule citing an inbox-only learning-id.
 * The archive is admissible because each learning's own `expires_at` carries
 * the expiry evidence; live records override archived records with the same id.
 * Superseded/merged tombstones stay excluded because their content lives in a
 * winner; revisit pointer resolution if a rule section stays permanently
 * unresolved because it cites only a tombstone.
 *
 * @param {string} absPath
 * @returns {Promise<{expiryById: Map<string, string>, malformedLines: number, archiveMalformedLines: number}>}
 */
async function loadExpiryIndex(absPath) {
  const expiryById = new Map();
  // Unlike the shared tolerant reader, a sweep needs evidence that the store
  // was actually read: an absent store must not become an empty expiry index.
  const { entries, malformed } = parseLearningsText(await readFile(absPath, 'utf8'));
  let archiveText = '';
  try {
    archiveText = await readFile(archivePathFor(absPath), 'utf8');
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const archive = parseLearningsText(archiveText);
  const archivedLearnings = archive.entries.filter((entry) =>
    !Object.hasOwn(entry, '_superseded_by') &&
    !Object.hasOwn(entry, '_merged_into') &&
    entry._archive_reason !== 'superseded' &&
    entry._archive_reason !== 'merged',
  );
  // Overlay the live store last: a reactivated learning may have a later expiry.
  for (const entry of [...archivedLearnings, ...entries]) {
    const id = entry?.id;
    const expiresAt = entry?.expires_at;
    if (typeof id === 'string' && id.length > 0 && typeof expiresAt === 'string') {
      expiryById.set(id, expiresAt);
    }
  }
  return { expiryById, malformedLines: malformed.length, archiveMalformedLines: archive.malformed.length };
}

/** `now` as epoch-ms, accepting a Date, a number, an ISO string, or nothing. */
function toEpochMs(now) {
  if (now instanceof Date) return now.getTime();
  if (typeof now === 'number' && Number.isFinite(now)) return now;
  if (typeof now === 'string' && Number.isFinite(Date.parse(now))) return Date.parse(now);
  return Date.now();
}

/** ISO date part (`YYYY-MM-DD`) of an `expires_at` value, for the header. */
function dateOnly(iso) {
  return String(iso).slice(0, 10);
}

/**
 * The earliest resolvable absorbed date on the file, as `YYYY-MM-DD`.
 *
 * Population: EVERY provenance pair whose `learning-id` resolves to a parseable
 * `expires_at`, markers-only pairs included — an absorbed date stays absorbed
 * after its prose is gone, which is exactly what the body sentence's `N` counts.
 * Unresolvable ids contribute nothing (they are reported separately as
 * `unresolvedPairIds`), so a file whose ids all fail to resolve yields `null`
 * rather than a guess.
 *
 * A pair already marked markers-only is excluded before the later of
 * `cutoffMs` and `nowMs`. Its prose is already gone, so its elapsed date protects nothing
 * — yet left in, it pins the raise target at or below a header that has already
 * passed, and `rule-loader.mjs` excludes the whole file forever (live
 * 2026-10-04: `guard-design.md` header 2026-10-04 pinned by markers-only
 * `d86c9b5f-…`, next absorbed date 2026-10-07). The pair itself stays in the
 * file and in `N` — it is still a dedupe marker. Expired SUBSTANTIVE pairs stay
 * in the population before a rewrite: raising past one would revive prose
 * not yet swept. For the rewritten header, substantive pairs are excluded
 * before `cutoffMs`, since the rewrite removes their prose at that cutoff.
 *
 * @param {ReturnType<typeof parseConsolidatedRule>} parsed
 * @param {Map<string, string>} expiryById
 * @param {number} cutoffMs  expiry cutoff (now minus grace plus horizon)
 * @param {number} nowMs  current time in epoch milliseconds
 * @param {{afterSweep?: boolean}} [options]
 * @returns {string|null}
 */
function earliestResolvableDate(parsed, expiryById, cutoffMs, nowMs, { afterSweep = false } = {}) {
  let earliest = null;
  for (const pair of parsed.pairs) {
    const date = expiryById.get(pair.id);
    const at = Date.parse(date ?? '');
    if (!Number.isFinite(at)) continue;
    const floor = pair.markersOnly ? Math.max(cutoffMs, nowMs) : cutoffMs;
    if (at < floor && (pair.markersOnly || afterSweep)) continue;
    if (earliest === null || date < earliest) earliest = date;
  }
  return earliest === null ? null : dateOnly(earliest);
}

/**
 * The date to RAISE a too-low header to, or `null` when there is nothing to do.
 *
 * One-directional by contract: returns a date only when the header expires
 * STRICTLY EARLIER than the earliest resolvable absorbed date. A header that
 * outlives its content is never lowered here — see the module header for why
 * the two directions are not symmetric.
 *
 * Already-expired markers-only pairs do not hold the target down (see
 * {@link earliestResolvableDate}); they stay in the file as dedupe markers and
 * keep counting toward `N`.
 *
 * @param {ReturnType<typeof parseConsolidatedRule>} parsed
 * @param {Map<string, string>} expiryById
 * @param {number} cutoffMs  expiry cutoff (now minus grace plus horizon)
 * @param {number} nowMs  current time in epoch milliseconds
 * @returns {string|null}
 */
function headerRaiseTarget(parsed, expiryById, cutoffMs, nowMs) {
  if (!parsed.expiresAt || parsed.expiresAtLine < 0) return null;
  const headerMs = Date.parse(parsed.expiresAt);
  if (!Number.isFinite(headerMs)) return null;
  const earliest = earliestResolvableDate(parsed, expiryById, cutoffMs, nowMs);
  if (earliest === null) return null;
  const earliestMs = Date.parse(earliest);
  if (!Number.isFinite(earliestMs) || earliestMs <= headerMs) return null;
  return earliest;
}

/**
 * The header-vs-content discrepancy, as a one-line advisory string.
 *
 * Population: EVERY provenance pair on the file whose `learning-id` resolves to
 * a parseable `expires_at`, markers-only pairs included — an absorbed date
 * stays absorbed after its prose is gone, which is exactly what the body
 * sentence's `N` counts. Unresolvable ids contribute nothing (they are reported
 * separately as `unresolvedPairIds`), so a file whose ids all fail to resolve
 * gets no advisory rather than a guessed one.
 *
 * The advisory dates the file as it stands, with expired substantive pairs
 * still included until their prose is swept. Like the raise target and the
 * expired-entries rewrite, it skips expired markers-only pairs so their dates
 * cannot pin the header at a point where the loader drops the file.
 *
 * @param {ReturnType<typeof parseConsolidatedRule>} parsed
 * @param {Map<string, string>} expiryById
 * @param {number} cutoffMs  expiry cutoff (now minus grace plus horizon)
 * @param {number} nowMs  current time in epoch milliseconds
 * @returns {string|undefined} undefined when there is nothing to report
 */
function headerAdvisory(parsed, expiryById, cutoffMs, nowMs) {
  if (!parsed.expiresAt) return undefined;
  const earliest = earliestResolvableDate(parsed, expiryById, cutoffMs, nowMs);
  if (earliest === null || earliest === parsed.expiresAt) return undefined;
  return `header expires-at ${parsed.expiresAt} != earliest resolvable absorbed date ${earliest}`;
}

/**
 * Update the frontmatter `expires-at:` and the `COUNTER_RE` sentence together,
 * shared by both rewrite paths. The `## Provenance` `- expires-at:` bullet is
 * deliberately NOT touched: it records the value AT GENERATION (renderer.mjs,
 * docs/rule-authoring.md § Provenance) and `backfill-learnings-from-vault.mjs`
 * reads it as such.
 *
 * @param {string[]} lines
 * @param {ReturnType<typeof parseConsolidatedRule>} parsed
 * @param {string} target
 */
function rewriteExpiryLines(lines, parsed, target) {
  if (parsed.expiresAtLine >= 0) lines[parsed.expiresAtLine] = `expires-at: ${target}`;
  if (parsed.counterLine >= 0) {
    lines[parsed.counterLine] = spliceCounterLine(
      lines[parsed.counterLine],
      target,
      parsed.pairs.length,
    );
  }
}

/**
 * Rewrite ONLY the two dated header lines — the frontmatter `expires-at:` and
 * the `COUNTER_RE` body sentence. Every other byte of the file is carried over
 * untouched; that byte-identity is the whole safety argument for making a raise
 * a rewrite trigger, and it is pinned by a test.
 *
 * @param {ReturnType<typeof parseConsolidatedRule>} parsed
 * @param {string} target  `YYYY-MM-DD` to raise the header to
 * @returns {string}
 */
function rewriteHeaderOnly(parsed, target) {
  const lines = [...parsed.lines];
  rewriteExpiryLines(lines, parsed, target);
  return lines.join('\n');
}

/**
 * Count words a frontmatter `description:` may use to enumerate its entries,
 * mapped to their value. German forms may carry an `-er`/`-en` inflection.
 *
 * `ein`/`eine`/`one` are deliberately absent: they double as the indefinite
 * article, and a rewrite always leaves at least one entry, so they could only
 * ever produce a false mismatch (live: `description: Eine Lead-gefuehrte
 * Session …`, measured 2026-11-11).
 */
const COUNT_WORDS = new Map([
  ['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6], ['seven', 7],
  ['eight', 8], ['nine', 9], ['ten', 10], ['eleven', 11], ['twelve', 12],
  ['zwei', 2], ['drei', 3], ['vier', 4], ['fünf', 5], ['fuenf', 5], ['sechs', 6],
  ['sieben', 7], ['acht', 8], ['neun', 9], ['zehn', 10], ['elf', 11],
  ['zwölf', 12], ['zwoelf', 12],
]);

/**
 * The first count word or bare number 2–99 in a description. Lookarounds keep
 * dates, versions and issue refs (`2026-11-11`, `5.18`, `#12`) from matching.
 *
 * Ceiling (BV-004): a hint, not a parser — it reads only the FIRST count token
 * and cannot tell "three lessons" from "the three places this repo …" or a
 * number counting something other than entries. Revisit trigger: a reported
 * false mismatch on a real rewrite, or a description language not listed.
 */
const COUNT_TOKEN_RE = new RegExp(
  `(?<![\\p{L}\\d#.\\-])(${[...COUNT_WORDS.keys()].join('|')})(?:er|en)?(?![\\p{L}\\d])` +
    '|(?<![\\p{L}\\d#.\\-])([2-9]|[1-9]\\d)(?![\\p{L}\\d.\\-])',
  'iu',
);

/**
 * The review hint for a rewrite that removes `### ` entries (#2023). The sweep
 * never rewrites `description:` — it is authored summary prose — so it reports
 * the removed headings and, when the description states a count that no longer
 * holds, that mismatch.
 *
 * @param {string} content          the file as it stands BEFORE the rewrite
 * @param {string[]} removedHeadings headings of the entries the rewrite drops
 * @param {number} remainingEntries `### ` entries left after the rewrite
 * @returns {{removedHeadings: string[], remainingEntries: number, countWord?: {found: string, value: number, remaining: number}}}
 */
function descriptionReview(content, removedHeadings, remainingEntries) {
  const review = { removedHeadings, remainingEntries };
  let description;
  try {
    description = parseGlobsFrontmatter(content).meta.description;
  } catch {
    return review; // frontmatter the loader rejects — headings alone still help
  }
  if (typeof description !== 'string') return review;
  const m = COUNT_TOKEN_RE.exec(description);
  if (!m) return review;
  const value = m[1] !== undefined ? COUNT_WORDS.get(m[1].toLowerCase()) : Number(m[2]);
  if (value === remainingEntries) return review;
  return { ...review, countWord: { found: m[0], value, remaining: remainingEntries } };
}

/**
 * The plan for a file with NO expired entry: a byte-identical `keep`, or — when
 * the header sits below the earliest absorbed date — a minimal `header-raise`
 * rewrite. Shared by both no-expiry branches (the `no-1to1-mapping` skip and
 * the ordinary nothing-expired case) because the raise needs no entry↔pair
 * mapping.
 *
 * @param {object} base        the common plan fields
 * @param {ReturnType<typeof parseConsolidatedRule>} parsed
 * @param {string|undefined} advisory
 * @param {string|null} raiseTo
 * @returns {object}
 */
function keepOrRaisePlan(base, parsed, advisory, raiseTo) {
  if (raiseTo === null) {
    return {
      ...base,
      action: 'keep',
      newExpiresAt: null,
      newAbsorbedCount: parsed.pairs.length,
      bytesAfter: base.bytesBefore,
      ...(advisory ? { advisory } : {}),
    };
  }
  const nextContent = rewriteHeaderOnly(parsed, raiseTo);
  return {
    ...base,
    action: 'rewrite',
    reason: 'header-raise',
    newExpiresAt: raiseTo,
    newAbsorbedCount: parsed.pairs.length,
    bytesAfter: Buffer.byteLength(nextContent, 'utf8'),
    nextContent,
    ...(advisory ? { advisory } : {}),
  };
}

/**
 * Plan the sweep over every machine-generated rule file. Reads only.
 *
 * @param {object} [opts]
 * @param {string} opts.repoRoot           absolute repo root (required —
 *   no `process.cwd()` fallback, so a caller cannot accidentally sweep the
 *   operator's live checkout by omitting it)
 * @param {Date|number|string} [opts.now]  injected clock
 * @param {number} [opts.graceDays=0]      days past expiry before an entry is
 *   swept. Default 0: unlike the learnings sweep, nothing re-stamps a rule
 *   file's `expires-at`, so there is no re-stamp window to protect.
 * @param {number} [opts.horizonDays=0]    sweep entries that expire within
 *   this many days of `now` (cutoff = now - grace + horizon). Default 0.
 * @param {string} [opts.learningsPath]    override the learnings store
 * @param {boolean} [opts.includeCurrentExpiry=false]  add currentExpiry to
 *   reliably mapped plans for the local deep-session report (#2442)
 * @returns {Promise<{plans: Array<object>, skipped: Array<{file: string, reason: string}>, malformedLines: number, archiveMalformedLines: number, ok: boolean}>}
 */
export async function planRuleExpirySweep(opts = {}) {
  const { repoRoot, now, graceDays = 0, horizonDays = 0, learningsPath } = opts;
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    throw new TypeError('planRuleExpirySweep: repoRoot is required');
  }
  if (!Number.isFinite(graceDays) || graceDays < 0) {
    throw new TypeError(`planRuleExpirySweep: graceDays must be a non-negative number, got ${graceDays}`);
  }

  if (!Number.isInteger(horizonDays) || horizonDays < 0) {
    throw new TypeError(`planRuleExpirySweep: horizonDays must be a non-negative integer, got ${horizonDays}`);
  }

  const nowMs = toEpochMs(now);
  // Claude Code ignores `expires-at`, so a housekeeping sweep must also remove
  // what would expire before the next sweep — the horizon moves the cutoff
  // FORWARD by that many days (#1779).
  const cutoffMs = nowMs - graceDays * MS_PER_DAY + horizonDays * MS_PER_DAY;
  const listed = listMachineGeneratedRules({ repoRoot });
  // Ohne generierte Regeln gibt es nichts zu pruefen: der Bestand wird dann
  // nicht gelesen, damit ein Repo ohne learnings.jsonl nicht mit ENOENT endet
  // (Housekeeping Schritt 3 ruft die CLI repo-unabhaengig auf).
  const { expiryById, malformedLines, archiveMalformedLines } =
    listed.rules.length === 0
      ? { expiryById: new Map(), malformedLines: 0, archiveMalformedLines: 0 }
      : await loadExpiryIndex(
          // #1722: the default store (and its archive beside it) follows the
          // ledger root; an explicit learningsPath stays repo-relative as before.
          learningsPath ? join(repoRoot, learningsPath) : resolveLedgerPath(DEFAULT_LEARNINGS_PATH, repoRoot),
        );
  const rulesDir = join(repoRoot, '.claude', 'rules');
  /** @type {Array<object>} */
  const plans = [];
  /** @type {Array<{file: string, reason: string}>} */
  const skipped = [];

  for (const rule of listed.rules) {
    const abs = join(rulesDir, rule.file);
    let content;
    try {
      content = readFileSync(abs, 'utf8');
    } catch {
      skipped.push({ file: rule.file, reason: 'unreadable' });
      continue;
    }

    const parsed = parseConsolidatedRule(content);
    const substantive = parsed.pairs.filter((p) => !p.markersOnly);

    if (parsed.provenanceLine === -1 || parsed.pairs.length === 0) {
      // Not a consolidated file (or no provenance block at all): this sweep has
      // no way to date its content, so it is out of its own remit.
      skipped.push({ file: rule.file, reason: 'no-provenance-block' });
      continue;
    }

    // The header advisory is computed HERE — over every RESOLVABLE pair on the
    // file, before any early `continue`. It has to be: the discrepancy it
    // reports needs no entry↔pair mapping (it compares the frontmatter date
    // against dates read out of `learnings.jsonl` by id), and while it sat
    // below the `no-1to1-mapping` skip the four merged-prose files — the ones
    // most likely to carry a stale header, `test-hygiene.md` among them — could
    // never receive one. Measured 2026-09-17: the advisory reached 3 of 7 files
    // where 6 of 7 have the discrepancy.
    const advisory = headerAdvisory(parsed, expiryById, cutoffMs, nowMs);
    const raiseTo = headerRaiseTarget(parsed, expiryById, cutoffMs, nowMs);

    // #2442: the horizon can select live entries. Keep the two clocks
    // separate using this same index snapshot. The SO header gate says
    // nothing about path matches or what a native harness has loaded.
    const currentExpiry = (expired, unresolved = 0) => opts.includeCurrentExpiry ? {
      currentExpiry: {
        header_expired: isRuleExpired(parsed.expiresAt, nowMs),
        expired, unexpired: substantive.length - expired - unresolved, unresolved,
      },
    } : {};

    if (
      parsed.counterLine === -1 &&
      parsed.counterUnrecognisedLine === -1 &&
      parsed.entries.length === 0 &&
      parsed.pairs.length === 1 &&
      substantive.length === 1 &&
      parsed.expiresAt !== null &&
      ruleExpiryInstantMs(parsed.expiresAt) !== null
    ) {
      // SINGLE-ENTRY file (#1513): one learning, one pair, no `### ` entries,
      // no counter sentence — the shape the reconciliation engine writes per
      // learning in consumer repos (measured 2026-10-03: all 21 generated rules
      // of the Meta-Vault). The fail-closed branch below skipped every one of
      // them as `no-counter-sentence`, so they stayed on disk forever after
      // expiry. Here the date is unambiguous — the file's own frontmatter
      // `expires-at`, the one `rule-loader.mjs` acts on — and there is no
      // body sentence to keep in agreement. The later of that date and the
      // learning's store `expires_at` (when it resolves) decides, so a
      // re-stamped learning never loses its rule. Expired → the same `delete`
      // as a fully expired consolidated file: the pair is stamped terminal
      // before the unlink, so `/reconcile` does not re-propose it.
      //
      // A counter sentence that is PRESENT but unreadable is excluded here
      // (GH#70, #1910): `counterLine === -1` alone also holds for a garbled
      // spelling, and this branch ends in `continue`, so keying on it let such
      // a file skip the fail-closed block below and reach `delete`. Such a file
      // falls through to that block, which refuses delete: a single-entry file
      // with a garbled counter and an expired date stays on disk until its
      // counter sentence is fixed or a COUNTER_FORMS entry recognises it.
      const pair = substantive[0];
      const storeAt = expiryById.has(pair.id) ? Date.parse(expiryById.get(pair.id)) : Number.NaN;
      // The file's own `expires-at` goes through the loader's predicate: a bare
      // date is inclusive (#1521), so the file is not deleted while
      // `rule-loader.mjs` still injects it on its last day.
      const fileAt = ruleExpiryInstantMs(parsed.expiresAt);
      const effectiveAt = Number.isFinite(storeAt) ? Math.max(storeAt, fileAt) : fileAt;
      const base = {
        file: rule.file,
        expiredPairIds: [],
        keptPairIds: [pair.id],
        unresolvedPairIds: expiryById.has(pair.id) ? [] : [pair.id],
        bytesBefore: Buffer.byteLength(content, 'utf8'),
        headings: 0,
        substantivePairs: 1,
        ...currentExpiry(Number(effectiveAt <= nowMs)),
      };
      if (effectiveAt <= cutoffMs) {
        plans.push({
          ...base,
          expiredPairIds: [pair.id],
          keptPairIds: [],
          unresolvedPairIds: [],
          action: 'delete',
          reason: 'single-entry-expired',
          newExpiresAt: null,
          newAbsorbedCount: 0,
          bytesAfter: 0,
          stampKeys: [pair.key],
        });
      } else {
        // #2021: keeping the file is insufficient when the loader still sees
        // its old, expired header. A re-stamped learning must raise it too.
        plans.push(keepOrRaisePlan(base, parsed, advisory, raiseTo));
      }
      continue;
    }

    if (parsed.counterUnrecognisedLine >= 0) {
      // FAIL-CLOSED (GH#70). Keyed on a counter sentence that is PRESENT but
      // unreadable, not on a recognised one being absent (#1875): a file with
      // no counter sentence at all has no body line a header write could
      // contradict, so it is swept like any other (see COUNTER_PRESENT_RE).
      //
      // Every write this module performs moves the frontmatter `expires-at`
      // AND the body sentence that restates it. When the sentence is in a
      // spelling {@link COUNTER_FORMS} does not recognise,
      // the header still moves and the sentence does not — and that sentence
      // literally says the date must not be corrected upward, so the file ships
      // a header contradicting its own body to every agent that loads it
      // (measured on a consumer's corpus: header 2026-11-01 beside a body
      // claiming 2026-10-19). A second regex alone only moves the defect to the
      // next language; refusing to write is what holds for ALL of them.
      //
      // The refusal covers `delete` too, not only the two rewrite triggers: the
      // counter sentence is part of the consolidated-rule contract
      // (`docs/rule-authoring.md` § Consolidated rules point 2), so a file
      // without a recognised one is a shape this sweep does not understand, and
      // `delete` is its most destructive action. Report it, touch nothing.
      skipped.push({ file: rule.file, reason: 'no-counter-sentence' });
      plans.push(
        keepOrRaisePlan(
          {
            file: rule.file,
            expiredPairIds: [],
            keptPairIds: substantive.map((p) => p.id),
            unresolvedPairIds: substantive.filter((p) => !expiryById.has(p.id)).map((p) => p.id),
            bytesBefore: Buffer.byteLength(content, 'utf8'),
            headings: parsed.entries.length,
            substantivePairs: substantive.length,
          },
          parsed,
          advisory,
          null, // never raise: the body sentence cannot be kept in agreement
        ),
      );
      continue;
    }

    if (parsed.entries.length !== substantive.length) {
      // FAIL-OPEN (decision 3): report, never guess — the PROSE sweep touches
      // nothing here. A skipped file still carries its advisory, and still gets
      // a too-low header raised: neither needs an entry↔pair mapping.
      skipped.push({ file: rule.file, reason: 'no-1to1-mapping' });
      plans.push(
        keepOrRaisePlan(
          {
            file: rule.file,
            expiredPairIds: [],
            keptPairIds: substantive.map((p) => p.id),
            unresolvedPairIds: substantive.filter((p) => !expiryById.has(p.id)).map((p) => p.id),
            bytesBefore: Buffer.byteLength(content, 'utf8'),
            headings: parsed.entries.length,
            substantivePairs: substantive.length,
          },
          parsed,
          advisory,
          raiseTo,
        ),
      );
      continue;
    }

    /** @type {Array<{pair: object, entry: object}>} */
    const expired = [];
    const kept = [];
    const unresolved = [];
    let expiredNow = 0;
    substantive.forEach((pair, idx) => {
      const entry = parsed.entries[idx];
      const raw = expiryById.get(pair.id);
      const at = raw !== undefined ? Date.parse(raw) : Number.NaN;
      // Expired once `now` reaches the date, as in the single-entry branch.
      if (at <= nowMs) expiredNow += 1; // NaN falls through to unresolved.
      if (!Number.isFinite(at)) {
        unresolved.push({ pair, entry }); // FAIL-OPEN (decision 2)
      } else if (at < cutoffMs) {
        expired.push({ pair, entry, expiresAt: raw });
      } else {
        kept.push(pair);
      }
    });

    const base = {
      file: rule.file,
      expiredPairIds: expired.map((e) => e.pair.id),
      keptPairIds: kept.map((p) => p.id),
      unresolvedPairIds: unresolved.map((u) => u.pair.id),
      ...currentExpiry(expiredNow, unresolved.length),
      bytesBefore: Buffer.byteLength(content, 'utf8'),
      headings: parsed.entries.length,
      substantivePairs: substantive.length,
    };

    if (expired.length === 0) {
      // Byte-identical, UNLESS the header sits below the earliest absorbed date
      // — that one direction is repaired (raised), never merely reported, or the
      // whole file falls out of injection with nothing expired. The opposite
      // direction stays an advisory. See the module header.
      plans.push(keepOrRaisePlan(base, parsed, advisory, raiseTo));
      continue;
    }

    if (kept.length === 0 && unresolved.length === 0) {
      plans.push({
        ...base,
        action: 'delete',
        newExpiresAt: null,
        newAbsorbedCount: 0,
        bytesAfter: 0,
        // EVERY pair on the file, not only the substantive ones — the delete
        // removes markers-only pairs too, and each is a dedupe marker.
        stampKeys: parsed.pairs.map((p) => p.key),
      });
      continue;
    }

    const earliest = earliestResolvableDate(parsed, expiryById, cutoffMs, nowMs, { afterSweep: true });
    const nextContent = rewriteContent({ parsed, expired, earliest, nowMs });
    plans.push({
      ...base,
      action: 'rewrite',
      reason: 'expired-entries',
      newExpiresAt: earliest,
      newAbsorbedCount: parsed.pairs.length,
      bytesAfter: Buffer.byteLength(nextContent, 'utf8'),
      nextContent,
      descriptionReview: descriptionReview(
        content,
        expired.map((e) => e.entry.heading),
        parsed.entries.length - expired.length,
      ),
    });
  }

  keepManifestRules(plans, skipped, repoRoot);
  return { plans, skipped, malformedLines, archiveMalformedLines, ok: listed.ok };
}

/**
 * Build the rewritten file contents: expired prose removed, expired pairs
 * converted to `markers only`, header + counter sentence recomputed.
 *
 * @param {{parsed: object, expired: Array<object>, earliest: string|null, nowMs: number}} args
 * @returns {string}
 */
function rewriteContent({ parsed, expired, earliest, nowMs }) {
  const lines = [...parsed.lines];
  const sweptOn = new Date(nowMs).toISOString().slice(0, 10);

  // Annotate the pairs FIRST (line indices are still the parsed ones), then
  // splice prose out back-to-front so earlier indices stay valid.
  for (const { pair, expiresAt } of expired) {
    // lead report 2026-11-10: the cutoff includes the horizon, so removal
    // before that cutoff does not prove the substance has already expired.
    const substance = Date.parse(expiresAt) > nowMs
      ? `expires ${dateOnly(expiresAt)} (within sweep horizon)`
      : `expired ${dateOnly(expiresAt)}`;
    lines[pair.idLine] =
      `${lines[pair.idLine]}  <!-- markers only (substance: ${substance}, prose swept ${sweptOn}) -->`;
  }

  if (earliest !== null) {
    rewriteExpiryLines(lines, parsed, earliest);
  }

  const blocks = expired.map((e) => e.entry).sort((a, b) => b.start - a.start);
  for (const entry of blocks) lines.splice(entry.start, entry.end - entry.start);

  return lines.join('\n');
}

/**
 * Refuse to write to (or unlink) anything that is not a regular file sitting
 * directly under the rules directory. Throws; the caller turns that into a
 * per-file `errors[]` entry and moves on to the next plan.
 *
 * Two independent checks, because they fail differently:
 *
 *  1. **`lstatSync` symlink check.** `writeFileSync` FOLLOWS a symlink and
 *     rewrites its TARGET, leaving the link intact — so a symlink tracked at
 *     `.claude/rules/<n>.md` pointing anywhere on the host turns this sweep
 *     into an arbitrary-file writer whose victim's `sha` changes with nothing
 *     in the rules directory to show for it. The atomic writer above is not a
 *     fix for that: `renameSync` would replace the LINK, silently discarding an
 *     operator's deliberate indirection. Same precedent as
 *     `.claude/rules/guard-design.md` § "a security fix that follows an
 *     unreviewed security fix" (*"`writeFileSync` followed symlinks"*).
 *  2. **Path confinement.** `p.file` arrives from
 *     `listMachineGeneratedRules()` today, but this function is exported and a
 *     hand-built plan carrying `../../victim.md` would `join()` cleanly out of
 *     the directory. `resolve()`-then-prefix is the check that survives a
 *     future second caller.
 *
 * @param {string} abs       joined absolute path
 * @param {string} rulesDir  the `.claude/rules` directory
 * @param {string} file      plan-relative name, for the message
 * @returns {void}
 */
export function assertSweepable(abs, rulesDir, file) {
  const confined = `${resolve(rulesDir)}${sep}`;
  const resolved = resolve(abs);
  if (!resolved.startsWith(confined)) {
    throw new Error(`refusing to touch ${file}: resolves outside ${rulesDir}`);
  }
  let stat;
  try {
    stat = lstatSync(abs);
  } catch (err) {
    throw new Error(`refusing to touch ${file}: ${err?.message ?? String(err)}`, { cause: err });
  }
  if (stat.isSymbolicLink()) {
    throw new Error(
      `refusing to touch ${file}: it is a symlink — a write would follow it to its target`,
    );
  }
  if (!stat.isFile()) {
    throw new Error(`refusing to touch ${file}: not a regular file`);
  }
}

/**
 * Execute a plan. THE ONLY WRITE PATH.
 *
 * Ordering is load-bearing for `action: 'delete'`: every provenance pair is
 * stamped terminal via `markCandidateProcessed` BEFORE the unlink. A crash
 * between the two leaves a stamped candidate and a live file (harmless — the
 * file still dedupes) rather than an unstamped learning with no file, which
 * `/reconcile` would re-propose.
 *
 * A plan carrying `reason: 'header-raise'` is an ordinary `action: 'rewrite'`
 * here — same guards, same atomic write, counted in `rewritten` — because it IS
 * a write to a tracked rule file; only its `nextContent` is narrower.
 *
 * Every rewrite and every delete passes {@link assertSweepable} first (regular
 * file, inside the rules directory, not a symlink), and every rewrite goes
 * through `atomicWriteWithBackup` rather than `writeFileSync`. A refusal is a
 * per-file `errors[]` entry and never aborts the remaining plans — but it DOES
 * make the CLI exit 2, so a refused write cannot pass as a clean sweep.
 *
 * @param {{plans: Array<object>}} plan the {@link planRuleExpirySweep} result
 * @param {{repoRoot: string, now?: Date|number|string}} ctx
 * @returns {{rewritten: string[], deleted: string[], stamped: number, errors: Array<{file: string, error: string}>}}
 */
export function applyRuleExpirySweep(plan, ctx = {}) {
  const { repoRoot, now } = ctx;
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    throw new TypeError('applyRuleExpirySweep: repoRoot is required');
  }
  const plans = Array.isArray(plan?.plans) ? plan.plans : [];
  const rulesDir = join(repoRoot, '.claude', 'rules');
  const processedAt = new Date(toEpochMs(now)).toISOString();

  const rewritten = [];
  const deleted = [];
  const errors = [];
  let stamped = 0;

  for (const p of plans) {
    const abs = join(rulesDir, p.file);
    try {
      if (p.action === 'rewrite' || p.action === 'delete') assertSweepable(abs, rulesDir, p.file);
      if (p.action === 'rewrite') {
        if (typeof p.nextContent !== 'string') {
          throw new Error('plan carries action "rewrite" but no nextContent');
        }
        // Atomic tmp+rename, never a bare writeFileSync: a crash mid-write
        // would leave a half-written RULE FILE tracked in git, and a torn
        // `## Provenance` block is a silently re-proposing corpus.
        const res = atomicWriteWithBackup(abs, p.nextContent, {
          tmpPrefix: '.rule-expiry-sweep',
        });
        if (!res.ok) throw new Error(res.error);
        rewritten.push(p.file);
      } else if (p.action === 'delete') {
        for (const key of p.stampKeys ?? []) {
          const res = markCandidateProcessed({
            learningKey: key,
            outcome: SWEPT_OUTCOME,
            processedAt,
            fallbackSlug: p.file.replace(/\.md$/, ''),
            repoRoot,
          });
          if (!res.written) {
            throw new Error(`stamp failed for learning-key ${key} — refusing to delete ${p.file}`);
          }
          stamped += 1;
        }
        unlinkSync(abs);
        deleted.push(p.file);
      }
    } catch (err) {
      errors.push({ file: p.file, error: err?.message ?? String(err) });
    }
  }

  return { rewritten, deleted, stamped, errors };
}
