/**
 * vault-note.mjs — the `- vault-note:` provenance line: who may carry it, and the
 * one-time migration that adds it to EXISTING generated rules (#2168, follow-up of #1135).
 *
 * Two halves, one predicate:
 *
 *  - {@link loadVaultNoteContext} + {@link isPublicNotePath} are the gate the
 *    reconcile engine applies to a NEW rule (`engine.mjs`, step 4) — the vault
 *    must be configured, the owner policy must load, and the note path must
 *    match neither a personal home path (`matchOwnerPath`) nor any private slug
 *    (the FULL `privateSlugs` list, vault-clear slugs included: tracked rules
 *    are public). The migration uses the same two functions, so a migrated rule
 *    and a freshly rendered one pass the identical check.
 *  - {@link planVaultNoteMigration} / {@link applyVaultNoteMigration} back the
 *    CLI `scripts/reconcile-vault-notes.mjs`. The engine never rewrites a rule
 *    that is already on disk (#1135), so before this migration only rules born
 *    after !471 carried the line.
 *
 * Migration contract:
 *  - Unit = one provenance PAIR (`- learning-id:` line inside the LAST
 *    `## Provenance` section). A consolidated rule carries many pairs; each one
 *    gets its own line, directly after its `- learning-id:` line — the place
 *    `renderRule` puts it — and the line itself comes from the renderer's own
 *    builder (`renderVaultNoteLine`).
 *  - Fixed order: rule files by file name (code-point order), then pairs in
 *    document order. The byte ceiling cuts this list as a PREFIX: once a pair
 *    does not fit, it and every later pair are `cut`, so a rerun after space is
 *    freed continues exactly where the cut fell.
 *  - Ceiling: `generated-byte-ceiling` (Session Config, else the guard's
 *    default), never raised. Every generated rule is also path-scoped here, so
 *    the plan also stays under `path-scoped-byte-ceiling` — that can only make
 *    the cut stricter. Both "before" and "after" are the guard's own
 *    measurement (`computeInstructionBudget().bySurface`), the "after" taken on
 *    a temporary copy of the rules directory carrying the planned content.
 *  - Note path: the pair's `learning-id` is looked up in `learnings.jsonl` and
 *    its archive ({@link loadMigrationLearnings}), resolved with the engine's
 *    `resolveLearningNotePath`, and must name a note that EXISTS in the vault.
 *  - Idempotent: a pair whose next line already is `- vault-note:` is `present`
 *    and never touched, so a second run plans zero writes.
 *  - Fail-closed: when the vault is configured but the owner policy does not
 *    load, the plan carries `status: 'policy-unavailable'` and selects nothing.
 */

import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expandTilde } from '../common.mjs';
import { parseSessionConfig, readConfigFile } from '../config.mjs';
import {
  DEFAULT_GENERATED_BYTE_CEILING,
  DEFAULT_PATH_SCOPED_BYTE_CEILING,
  computeInstructionBudget,
  listMachineGeneratedRules,
  loadInstructionBudgetConfig,
} from '../instruction-budget-guard.mjs';
import { atomicWriteWithBackup } from '../io.mjs';
import { resolveLedgerPath } from '../ledger-path.mjs';
import { parseLearningsText } from '../learnings/io.mjs';
import { archivePathFor } from '../learnings/store-role.mjs';
import { inspectOwnerPatterns, matchOwnerPath } from '../validate/check-owner-leakage.mjs';
import { resolveLearningNotePath } from '../vault-mirror/process.mjs';
import { DEFAULT_LEARNINGS_PATH, defaultLoadLearnings } from './backlog.mjs';
import { renderVaultNoteLine } from './renderer.mjs';
import { assertSweepable } from './rule-expiry-sweep.mjs';

/** Order of the migration list, stated in every plan so a report can quote it. */
export const MIGRATION_ORDER = 'rule file name (code-point order), then provenance pairs in document order';

const PROVENANCE_HEADING = '## Provenance';
const LEARNING_ID_RE = /^- learning-id:\s*`([^`]+)`/;
const LEARNING_KEY_RE = /^- learning-key:\s*`([^`]+)`/;
const VAULT_NOTE_PREFIX = '- vault-note:';

/**
 * Resolve where `- vault-note:` paths may point for this repo, and with which
 * privacy patterns. Never throws.
 *
 * @param {string} repoRoot
 * @returns {Promise<
 *   | { status: 'ok', vault: { repoRoot: string, vaultDir: string, vaultName: string|null|undefined }, privateSlugPatterns: RegExp[] }
 *   | { status: 'no-session-config' | 'vault-off', vault: null, privateSlugPatterns: null }
 *   | { status: 'policy-unavailable', policyStatus: string, vault: null, privateSlugPatterns: null }
 * >}
 */
export async function loadVaultNoteContext(repoRoot) {
  let integration;
  try {
    integration = parseSessionConfig(await readConfigFile(repoRoot))['vault-integration'];
  } catch {
    // Reconcile also runs in repositories without Session Config.
    return { status: 'no-session-config', vault: null, privateSlugPatterns: null };
  }
  if (!integration?.enabled || integration.mode === 'off' || !integration['vault-dir']) {
    return { status: 'vault-off', vault: null, privateSlugPatterns: null };
  }
  try {
    const owner = inspectOwnerPatterns({ refresh: true });
    if (owner.status !== 'ok') {
      return { status: 'policy-unavailable', policyStatus: owner.status, vault: null, privateSlugPatterns: null };
    }
    return {
      status: 'ok',
      vault: {
        repoRoot,
        vaultDir: expandTilde(integration['vault-dir']),
        vaultName: integration['vault-name'],
      },
      // Tracked rules use the full CP6 list, including vault-clear slugs.
      privateSlugPatterns: owner.policy.privateSlugs.map(
        (slug) => new RegExp(`\\b${RegExp.escape(slug)}\\b`, 'i'),
      ),
    };
  } catch {
    return { status: 'policy-unavailable', policyStatus: 'error', vault: null, privateSlugPatterns: null };
  }
}

/**
 * Learnings a rule's `learning-id` may name: the archive beside the store, then
 * the live store on top (a live record wins on the same id). A generated rule
 * outlives its learning — on 2026-12-16 111 of the 124 pairs in this repo named
 * an id that only the archive still held — so the live store alone would leave
 * almost every rule without a note. Superseded / merged tombstones are left out,
 * exactly as the expiry sweep's index does (`rule-expiry-sweep.mjs`
 * `loadExpiryIndex`): their content lives in a winner, not under their own note.
 *
 * @param {string} repoRoot
 * @returns {Array<Record<string, unknown>>}
 */
export function loadMigrationLearnings(repoRoot) {
  let archive = [];
  try {
    const archivePath = archivePathFor(resolveLedgerPath(DEFAULT_LEARNINGS_PATH, repoRoot));
    archive = parseLearningsText(readFileSync(archivePath, 'utf8')).entries.filter((entry) =>
      !Object.hasOwn(entry, '_superseded_by') &&
      !Object.hasOwn(entry, '_merged_into') &&
      entry._archive_reason !== 'superseded' &&
      entry._archive_reason !== 'merged',
    );
  } catch {
    // No archive (or unreadable): the live store alone decides.
  }
  return [...archive, ...defaultLoadLearnings(repoRoot)];
}

/**
 * May this vault-relative note path appear in a tracked rule?
 *
 * @param {string} notePath
 * @param {RegExp[]} privateSlugPatterns
 * @returns {boolean}
 */
export function isPublicNotePath(notePath, privateSlugPatterns) {
  return !matchOwnerPath(notePath) && !privateSlugPatterns.some((pattern) => pattern.test(notePath));
}

/**
 * Find every provenance pair in the LAST `## Provenance` section. Untrusted
 * learning text above it can contain look-alike lines; only the final section is
 * machine-written (same reading as `rule-links.mjs`).
 *
 * @param {string[]} lines
 * @returns {Array<{ idLine: number, learningId: string, learningKey: string|null, present: boolean }>}
 */
function findProvenancePairs(lines) {
  const start = lines.lastIndexOf(PROVENANCE_HEADING);
  if (start === -1) return [];
  const pairs = [];
  let pendingKey = null;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^#{1,2} /.test(lines[i])) break;
    const key = LEARNING_KEY_RE.exec(lines[i]);
    if (key) {
      pendingKey = key[1].trim();
      continue;
    }
    const id = LEARNING_ID_RE.exec(lines[i]);
    if (!id) continue;
    pairs.push({
      idLine: i,
      learningId: id[1].trim(),
      learningKey: pendingKey,
      present: (lines[i + 1] ?? '').startsWith(VAULT_NOTE_PREFIX),
    });
    pendingKey = null;
  }
  return pairs;
}

/**
 * Content of `original` with `line` inserted after each selected pair's id line.
 *
 * @param {string} original
 * @param {Array<{ idLine: number, line: string }>} inserts
 * @returns {string}
 */
function withInsertedLines(original, inserts) {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(eol);
  // Bottom-up, so earlier indices stay valid.
  for (const { idLine, line } of [...inserts].sort((a, b) => b.idLine - a.idLine)) {
    lines.splice(idLine + 1, 0, line);
  }
  return lines.join(eol);
}

/**
 * True when `.claude/rules` itself is a symlink. cpSync would then copy the
 * link, so the temporary copy would point at the real directory and every
 * planned write would land there (review of fe137940). The migration plans and
 * writes nothing in that case.
 */
function rulesDirIsSymlink(rulesDir) {
  try {
    return lstatSync(rulesDir).isSymbolicLink();
  } catch {
    return false;
  }
}

/** The guard's own measurement of a rules directory: generated + path-scoped bytes. */
function measure(repoRoot, rulesDir, ceilings) {
  const { bySurface } = computeInstructionBudget({
    repoRoot,
    rulesDir,
    generatedByteCeiling: ceilings.generated,
    pathScopedByteCeiling: ceilings.pathScoped,
  });
  return { generated: bySurface.generated.bytes, pathScoped: bySurface.pathScoped.bytes };
}

/**
 * Measure the planned state on a temporary copy of the rules directory, so the
 * after-figure is the guard's number rather than an addition. The rule-loader's
 * expiry warnings for the temporary copy are dropped: they would name temp paths.
 */
function measurePlanned(repoRoot, rulesDir, ceilings, nextContents) {
  const tmp = mkdtempSync(join(tmpdir(), 'vault-note-migration-'));
  const copy = join(tmp, 'rules');
  const write = process.stderr.write;
  try {
    cpSync(rulesDir, copy, { recursive: true });
    // Never write through a copy that is itself a link to the real directory.
    if (lstatSync(copy).isSymbolicLink()) throw new Error('rules copy is a symlink; refusing to measure');
    for (const [file, content] of nextContents) {
      // cpSync copies a symlink as a symlink, and writeFileSync would follow it
      // into the real target (dereference: true does not help, measured). Drop
      // the copied entry first so the dry run never writes outside the copy.
      rmSync(join(copy, file), { force: true });
      writeFileSync(join(copy, file), content);
    }
    process.stderr.write = (chunk, ...rest) =>
      String(chunk).startsWith('[rule-loader]') && String(chunk).includes(tmp) ? true : write.call(process.stderr, chunk, ...rest);
    return measure(repoRoot, copy, ceilings);
  } finally {
    process.stderr.write = write;
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Plan the migration. Reads, never writes `.claude/rules/`.
 *
 * @param {object} opts
 * @param {string} opts.repoRoot
 * @param {Array<Record<string, unknown>>} [opts.learnings] - injected corpus; default: {@link loadMigrationLearnings}.
 * @returns {Promise<object>} plan — see the CLI's `--json` output for the shape.
 */
export async function planVaultNoteMigration({ repoRoot, learnings } = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    throw new TypeError('planVaultNoteMigration: repoRoot is required');
  }
  const rulesDir = join(repoRoot, '.claude', 'rules');
  const listing = listMachineGeneratedRules({ rulesDir });
  const context = await loadVaultNoteContext(repoRoot);

  let budgetCfg = {};
  try {
    budgetCfg = loadInstructionBudgetConfig(repoRoot);
  } catch {
    // Fall back to the guard's defaults, exactly as `checkInstructionBudget` does.
  }
  const ceilings = {
    generated:
      typeof budgetCfg['generated-byte-ceiling'] === 'number'
        ? budgetCfg['generated-byte-ceiling']
        : DEFAULT_GENERATED_BYTE_CEILING,
    pathScoped:
      typeof budgetCfg['path-scoped-byte-ceiling'] === 'number'
        ? budgetCfg['path-scoped-byte-ceiling']
        : DEFAULT_PATH_SCOPED_BYTE_CEILING,
  };
  const before = measure(repoRoot, rulesDir, ceilings);

  const byId = new Map();
  // Later records win: the archive comes first, the live store last.
  for (const learning of Array.isArray(learnings) ? learnings : loadMigrationLearnings(repoRoot)) {
    if (learning && learning.id !== undefined && learning.id !== null) byId.set(String(learning.id), learning);
  }

  const files = new Map();
  const entries = [];
  const fileNames = listing.rules.map((rule) => rule.file).sort();
  const dirIsLink = rulesDirIsSymlink(rulesDir);
  for (const file of fileNames) {
    if (dirIsLink) {
      entries.push({ file, learningId: null, learningKey: null, status: 'skipped', reason: 'rules directory is a symlink' });
      continue;
    }
    let original;
    try {
      // Plan nothing --apply would refuse: a symlinked rule or one outside the
      // rules directory is skipped here, before its content enters the plan.
      assertSweepable(join(rulesDir, file), rulesDir, file);
    } catch (err) {
      entries.push({ file, learningId: null, learningKey: null, status: 'skipped', reason: `rule not writable in place (${err?.message ?? 'error'})` });
      continue;
    }
    try {
      original = readFileSync(join(rulesDir, file), 'utf8');
    } catch (err) {
      entries.push({ file, learningId: null, learningKey: null, status: 'skipped', reason: `rule unreadable (${err?.code ?? 'error'})` });
      continue;
    }
    files.set(file, { original });
    for (const pair of findProvenancePairs(original.split(original.includes('\r\n') ? '\r\n' : '\n'))) {
      const entry = { file, learningId: pair.learningId, learningKey: pair.learningKey, idLine: pair.idLine };
      entries.push(entry);
      if (pair.present) {
        Object.assign(entry, { status: 'present', reason: 'already carries a vault-note line' });
        continue;
      }
      if (pair.learningId === 'n/a') {
        Object.assign(entry, { status: 'skipped', reason: 'learning-id is n/a' });
        continue;
      }
      if (context.status === 'policy-unavailable') {
        Object.assign(entry, { status: 'skipped', reason: `owner privacy policy unavailable (${context.policyStatus})` });
        continue;
      }
      if (context.status !== 'ok') {
        Object.assign(entry, { status: 'skipped', reason: `no vault (${context.status})` });
        continue;
      }
      const learning = byId.get(pair.learningId);
      if (!learning) {
        Object.assign(entry, { status: 'skipped', reason: 'learning in neither learnings.jsonl nor its archive' });
        continue;
      }
      const notePath = resolveLearningNotePath(learning, context.vault);
      if (notePath === null) {
        Object.assign(entry, { status: 'skipped', reason: 'no note this learning owns (path occupied or no source record)' });
        continue;
      }
      // Privacy first: a private path never reaches the entry, so neither the
      // text output nor --json can print it (security review note 460108).
      if (!isPublicNotePath(notePath, context.privateSlugPatterns)) {
        Object.assign(entry, { status: 'skipped', reason: 'note path matches the owner privacy policy' });
        continue;
      }
      entry.notePath = notePath;
      if (!existsSync(join(context.vault.vaultDir, notePath))) {
        Object.assign(entry, { status: 'skipped', reason: 'note does not exist in the vault' });
        continue;
      }
      const line = renderVaultNoteLine(notePath);
      if (line === null) {
        Object.assign(entry, { status: 'skipped', reason: 'note path is not a vault-note path' });
        continue;
      }
      // countContentBytes joins body lines with '\n': one inserted line adds its
      // bytes plus one joiner. The after-figure below is re-measured by the guard.
      Object.assign(entry, { status: 'candidate', line, bytes: Buffer.byteLength(line, 'utf8') + 1 });
    }
  }

  // Prefix cut against both ceilings (strict `>` in the guard ⇒ equal still fits).
  const candidates = entries.filter((e) => e.status === 'candidate');
  let selectedCount = 0;
  let cumulative = 0;
  for (const entry of candidates) {
    if (
      before.generated + cumulative + entry.bytes > ceilings.generated ||
      before.pathScoped + cumulative + entry.bytes > ceilings.pathScoped
    ) {
      break;
    }
    cumulative += entry.bytes;
    selectedCount += 1;
  }

  const nextContentsFor = (count) => {
    const inserts = new Map();
    for (const entry of candidates.slice(0, count)) {
      if (!inserts.has(entry.file)) inserts.set(entry.file, []);
      inserts.get(entry.file).push(entry);
    }
    return new Map([...inserts].map(([file, list]) => [file, withInsertedLines(files.get(file).original, list)]));
  };

  // The guard has the last word: drop from the tail until its own measurement fits.
  let after = before;
  let nextContents = new Map();
  while (selectedCount > 0) {
    nextContents = nextContentsFor(selectedCount);
    after = measurePlanned(repoRoot, rulesDir, ceilings, nextContents);
    if (after.generated <= ceilings.generated && after.pathScoped <= ceilings.pathScoped) break;
    selectedCount -= 1;
    nextContents = new Map();
    after = before;
  }

  candidates.forEach((entry, index) => {
    if (index < selectedCount) {
      entry.status = 'selected';
    } else {
      entry.status = 'cut';
      entry.reason = 'does not fit under the byte ceiling';
    }
  });

  const requestedBytes = candidates.reduce((sum, e) => sum + e.bytes, 0);
  return {
    ok: listing.ok,
    status: context.status === 'ok' ? 'ok' : context.status,
    order: MIGRATION_ORDER,
    budget: {
      ceilings,
      before,
      free: { generated: ceilings.generated - before.generated, pathScoped: ceilings.pathScoped - before.pathScoped },
      requestedBytes,
      selectedBytes: after.generated - before.generated,
      after,
    },
    entries: entries.map(({ idLine: _idLine, ...rest }) => rest),
    writes: [...nextContents].map(([file, nextContent]) => ({
      file,
      originalContent: files.get(file).original,
      nextContent,
    })),
  };
}

/**
 * Execute a plan. THE ONLY WRITE PATH. Refuses everything when the plan is not
 * `status: 'ok'` (fail-closed). A file changed since planning is refused, not
 * overwritten.
 *
 * @param {{ status: string, writes: Array<{ file: string, originalContent: string, nextContent: string }> }} plan
 * @param {{ repoRoot: string }} ctx
 * @returns {{ written: string[], errors: Array<{ file: string, error: string }> }}
 */
export function applyVaultNoteMigration(plan, { repoRoot } = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    throw new TypeError('applyVaultNoteMigration: repoRoot is required');
  }
  if (plan?.status !== 'ok') return { written: [], errors: [] };
  const rulesDir = join(repoRoot, '.claude', 'rules');
  const written = [];
  const errors = [];
  const dirIsLink = rulesDirIsSymlink(rulesDir);
  for (const { file, originalContent, nextContent } of plan.writes ?? []) {
    const abs = join(rulesDir, file);
    try {
      if (dirIsLink) throw new Error('rules directory is a symlink');
      assertSweepable(abs, rulesDir, file);
      if (readFileSync(abs, 'utf8') !== originalContent) {
        throw new Error('rule changed since planning — rerun the dry run');
      }
      const res = atomicWriteWithBackup(abs, nextContent, { tmpPrefix: '.vault-note-migration' });
      if (!res.ok) throw new Error(res.error);
      written.push(file);
    } catch (err) {
      errors.push({ file, error: err?.message ?? String(err) });
    }
  }
  return { written, errors };
}
