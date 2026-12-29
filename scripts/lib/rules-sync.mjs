/**
 * rules-sync.mjs — #191
 * Syncs canonical rules from the plugin's rules/ library into a consumer repo's .claude/rules/.
 *
 * Stdlib-only, cross-platform, no Zod, no third-party parsers. ESM module.
 * Preserves local rules — files carrying the plugin provenance header in
 * neither accepted position (see `isPluginOwnedContent`).
 */

import { existsSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validateRuleContent,
  scanVendoringLeaks,
  isPluginOwnedContent,
} from './validate-vendored-rules.mjs';
import { isMainModule } from './is-main-module.mjs';
import { resolveInstructionFile } from './common.mjs';
import { atomicWriteWithBackup } from './io.mjs';
import { _extractConfigSection, _parseKV, GATE_COMMAND_KEYS } from './config/section-extractor.mjs';
import { detectStubCommand } from './gates/echo-stub-detect.mjs';

// The vendoring sanitizer (issue #1098) lives in validate-vendored-rules.mjs —
// it has that module's shape ("judge one rule file → findings") and its
// standalone CLI needs it too. Re-exported here so importers that predate the
// move (and this file's own tests) keep resolving it from rules-sync.mjs.
//
// isPluginOwnedContent (#1449) — the ownership predicate below — lives there
// for the same reason as PLUGIN_HEADER_PREFIX's copy: this module imports
// validate-vendored-rules.mjs, so defining it here and importing it back into
// the validator's provenance probe would make the two modules import each
// other. Re-exported so the ownership rule is reachable from the sync module.
export { scanVendoringLeaks, isPluginOwnedContent };

// Exported (issue #722 Epic A Wave 2) for external consumers (e.g. tests).
// NOT imported by validate-vendored-rules.mjs — this module imports
// validateRuleContent FROM that file (see the pre-write gate below), so
// importing this constant back there would create a module-load cycle; it
// keeps its own textually-identical copy instead.
export const PLUGIN_HEADER_PREFIX = '<!-- source: session-orchestrator plugin';

/**
 * Parses the _index.md file and returns an array of entries for each
 * requested category. Each entry's `relPath` is relative to pluginRoot.
 *
 * Each entry may include an allowlist or an exclusion list. Keep both
 * fields so syncRules can reject conflicts before changing any files.
 *
 * @param {string} indexContent - raw content of rules/_index.md
 * @param {string[]} categories - e.g. ['always-on']
 * @returns {Array<{relPath: string, archetypes: string[]|null, notArchetypes: string[]|null}>}
 */
function parseIndex(indexContent, categories) {
  const entries = [];

  for (const category of categories) {
    // Match the section header for this category
    const sectionRe = new RegExp(`^##\\s+${escapeRegex(category)}[^\\n]*$`, 'm');
    const sectionMatch = sectionRe.exec(indexContent);
    if (!sectionMatch) continue;

    const sectionStart = sectionMatch.index + sectionMatch[0].length;
    // Everything until the next ## heading (or end of file)
    const nextSectionMatch = /^##\s+/m.exec(indexContent.slice(sectionStart));
    const sectionEnd =
      nextSectionMatch !== null
        ? sectionStart + nextSectionMatch.index
        : indexContent.length;

    const sectionBody = indexContent.slice(sectionStart, sectionEnd);

    // Extract bullet items: - `always-on/some-file.md` — description [archetypes: a, b]
    const bulletRe = /^-\s+`([^`]+\.md)`([^\n]*)$/gm;
    let match;
    while ((match = bulletRe.exec(sectionBody)) !== null) {
      const relPath = `rules/${match[1]}`;
      const rest = match[2] ?? '';
      entries.push({
        relPath,
        archetypes: parseArchetypeList(/\[archetypes:\s*([^\]]*)\]/i.exec(rest)),
        notArchetypes: parseArchetypeList(/\[not-archetypes:\s*([^\]]*)\]/i.exec(rest)),
      });
    }
  }

  return entries;
}

function parseArchetypeList(match) {
  return match ? match[1].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : null;
}

function listManifestCategories(indexContent) {
  const categories = [];
  const headingRe = /^##\s+([^\n]+)$/gm;
  let headingMatch;
  while ((headingMatch = headingRe.exec(indexContent)) !== null) {
    const headingText = headingMatch[1].trim();
    const category = headingText.split(/\s+/)[0];
    const sectionStart = headingMatch.index + headingMatch[0].length;
    const nextSectionMatch = /^##\s+/m.exec(indexContent.slice(sectionStart));
    const sectionEnd =
      nextSectionMatch !== null
        ? sectionStart + nextSectionMatch.index
        : indexContent.length;
    const sectionBody = indexContent.slice(sectionStart, sectionEnd);
    const bulletRe = /^-\s+`([^`]+\.md)`/gm;
    let bulletMatch;
    while ((bulletMatch = bulletRe.exec(sectionBody)) !== null) {
      const rel = bulletMatch[1];
      if (rel.includes('<')) continue;
      categories.push(category);
      break;
    }
  }
  return categories;
}

/**
 * Basenames of the manifest rules that carry an archetype tag, so a sync may
 * leave them out of a repo. `null` when the manifest is unreadable.
 * @param {string} pluginRoot
 * @returns {Set<string>|null}
 */
export function readScopedRuleBasenames(pluginRoot) {
  let content;
  try {
    content = readFileSync(join(pluginRoot, 'rules', '_index.md'), 'utf8');
  } catch {
    return null;
  }
  return new Set(parseIndex(content, listManifestCategories(content))
    .filter((entry) => entry.archetypes || entry.notArchetypes)
    .map((entry) => basename(entry.relPath)));
}

/**
 * Only declared IDs select private baseline contracts. An inferred rule
 * profile may have no corresponding contract.
 */
export function resolveDeclaredArchetype(repoRoot, explicitArchetype) {
  if (explicitArchetype?.trim()) return explicitArchetype.trim().toLowerCase();

  let lockContent;
  try {
    lockContent = readFileSync(join(repoRoot, '.orchestrator', 'bootstrap.lock'), 'utf8');
  } catch {
    return null;
  }

  const m = /^archetype:(.*)$/m.exec(lockContent);
  if (!m) return null;

  let value = m[1].replace(/\s+#.*$/, '').trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  return !value || value.toLowerCase() === 'null' ? null : value.toLowerCase();
}

/** A fresh scaffold uses "skip" until its real commands are known. */
function hasDocsCommands(repoRoot) {
  const file = resolveInstructionFile(repoRoot);
  if (!file) return false;
  try {
    const config = _parseKV(_extractConfigSection(readFileSync(file.path, 'utf8')));
    // Only a lone `echo` of one word or one quoted text counts; a chained
    // command still runs something.
    return GATE_COMMAND_KEYS.every((key) => detectStubCommand(config.get(key)).kind === 'echo');
  } catch {
    return false;
  }
}

/**
 * Resolve the explicit ID, then the lock, then the target's Session Config.
 * @param {string} repoRoot
 * @param {string|null} [explicitArchetype]
 * @returns {{archetype: string|null, known: boolean}}
 */
export function resolveArchetype(repoRoot, explicitArchetype) {
  const archetype = describeArchetype(repoRoot, explicitArchetype).id;
  return { archetype, known: archetype !== null };
}

/**
 * Same resolution as `resolveArchetype`, plus where the ID came from.
 * @param {string} repoRoot
 * @param {string|null} [explicitArchetype]
 * @returns {{id: string|null, source: 'explicit'|'lock'|'inferred'|'unknown'}}
 */
export function describeArchetype(repoRoot, explicitArchetype) {
  const declared = resolveDeclaredArchetype(repoRoot, explicitArchetype);
  if (declared) return { id: declared, source: explicitArchetype?.trim() ? 'explicit' : 'lock' };
  return hasDocsCommands(repoRoot)
    ? { id: 'docs-vault', source: 'inferred' }
    : { id: null, source: 'unknown' };
}

/**
 * Escapes a string for use in a RegExp.
 * @param {string} s
 * @returns {string}
 */
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * True when the consumer's file is its own, so a sync never touches it.
 * Throws ENOENT when there is no such file.
 * @param {string} path
 * @returns {boolean}
 */
function isLocalRule(path) {
  return !lstatSync(path).isFile() || !isPluginOwnedContent(readFileSync(path, 'utf8'));
}

/**
 * Drops `names` from the ` · `-separated lines under `## See Also` (#2594).
 * Only an entry that is exactly the name (backticks allowed) goes. An entry
 * with extra text stays, and so does a line that would lose its last entry:
 * an empty section would be worse than a name the drift check notes.
 * @param {string} content
 * @param {Set<string>} names
 * @returns {string}
 */
function dropSeeAlsoNames(content, names) {
  const lines = content.split('\n');
  const heading = lines.findIndex((line) => /^##\s+See Also\s*$/i.test(line));
  if (names.size === 0 || heading === -1) return content;
  for (let i = heading + 1; i < lines.length && !/^#{1,6}\s/.test(lines[i]); i++) {
    const eol = lines[i].endsWith('\r') ? '\r' : '';
    const entries = lines[i].slice(0, lines[i].length - eol.length).split(' · ');
    const kept = entries.filter((entry) => !names.has(entry.trim().replace(/^`(.*)`$/, '$1')));
    if (kept.length > 0 && kept.length < entries.length) lines[i] = kept.join(' · ') + eol;
  }
  return lines.join('\n');
}

/**
 * Syncs canonical rules from the plugin's rules/ library into a consumer repo.
 *
 * When `validate` is true (the default — issue #722 Epic A Wave 2),
 * validateRuleContent() runs as a pre-write gate on every source file before
 * it is copied. A file with any error-severity violation (frontmatter-not-at-top,
 * globs-paths-mismatch, missing provenance header, unfilled placeholder) is
 * recorded in `errors[]`
 * and its write is skipped entirely — it is never added to
 * written/skipped/preserved. Warn-severity violations (zero-match-globs,
 * foreign-glob) do NOT block the write; they are collected into the
 * additive `warnings[]` array instead. `requireProvenance` (default `true`)
 * is forwarded to that gate call — pass `false` only for test fixtures that
 * intentionally exercise unprovenanced content.
 *
 * An allowlist skips unknown and nonmatching archetypes. An exclusion
 * list skips only matching archetypes and removes previous plugin copies.
 * Both lists on the same entry invalidate the manifest before any changes.
 * Copies do not name a rule left out by an exclusion list under `## See Also`,
 * unless it is required or the repo has its own file of that name (#2594).
 * Every other byte equals the source.
 * When `categories` is null/omitted, sync every `_index.md` category that has
 * at least one concrete bullet entry. This keeps `/bootstrap --sync-rules`
 * ready for future opt-in categories without requiring CLI changes.
 *
 * `requiredBasenames` optionally adds explicitly required manifest entries,
 * regardless of category or archetype scope. The caller supplies this data;
 * this synchronous writer performs no external lookup. Every requested name
 * must resolve uniquely in the full manifest before ANY file is written.
 * Source validation, provenance, local overrides and dry-run still apply.
 *
 * Vendoring sanitizer (issue #1098): every source file that reaches the write
 * decision is additionally scanned by `scanVendoringLeaks()`, and its findings
 * are collected into the additive `sanitizer[]` array. This runs in
 * **report-only mode, always** — it never rewrites content, never skips a
 * write, and never contributes to `errors[]`. That default is deliberate and
 * matches the existing CLI contract: `rules-sync.mjs`'s exit code is driven by
 * `errors[]` alone, so adding `sanitizer[]` extends the JSON envelope without
 * changing any exit code or write decision an existing caller depends on.
 * Silent stripping was rejected outright — it would change a rule's meaning at
 * vendoring time, invisibly to author and consumer alike. There is no opt-out
 * flag because the scan is read-only and free relative to the file read it
 * piggybacks on.
 *
 * @param {{
 *   pluginRoot: string,
 *   repoRoot: string,
 *   categories?: string[]|null,
 *   dryRun?: boolean,
 *   validate?: boolean,
 *   requireProvenance?: boolean,
 *   archetype?: string|null,
 *   requiredBasenames?: string[]|null
 * }} opts
 * @returns {{
 *   written: string[],
 *   removed: string[],
 *   skipped: Array<string|{file: string, reason: string}>,
 *   preserved: string[],
 *   errors: Array<{file: string, reason: string}>,
 *   warnings: Array<{file: string, reason: string}>,
 *   sanitizer: Array<{file: string, line: number, kind: string, text: string}>,
 *   archetype: {id: string|null, source: 'explicit'|'lock'|'inferred'|'unknown'}
 * }}
 */
export function syncRules({
  pluginRoot,
  repoRoot,
  categories = null,
  dryRun = false,
  validate = true,
  requireProvenance = true,
  archetype = null,
  requiredBasenames = null,
} = {}) {
  const written = [];
  const removed = [];
  const skipped = [];
  const preserved = [];
  const errors = [];
  const warnings = [];
  const sanitizer = [];
  const result = {
    written, removed, skipped, preserved, errors, warnings, sanitizer,
    archetype: { id: null, source: 'unknown' },
  };

  if (!pluginRoot || typeof pluginRoot !== 'string') {
    errors.push({ file: '_index.md', reason: 'pluginRoot not provided' });
    return result;
  }
  if (!repoRoot || typeof repoRoot !== 'string') {
    errors.push({ file: '_index.md', reason: 'repoRoot not provided' });
    return result;
  }

  const indexPath = join(pluginRoot, 'rules', '_index.md');
  if (!existsSync(indexPath)) {
    errors.push({ file: '_index.md', reason: `_index.md not found at ${indexPath}` });
    return result;
  }

  let indexContent;
  try {
    indexContent = readFileSync(indexPath, 'utf8');
  } catch (err) {
    errors.push({ file: '_index.md', reason: `failed to read _index.md: ${err.message}` });
    return result;
  }

  const manifestCategories = listManifestCategories(indexContent);
  const fullManifest = parseIndex(indexContent, manifestCategories);
  for (const { relPath, archetypes, notArchetypes } of fullManifest) {
    if (archetypes && notArchetypes) {
      errors.push({ file: relPath, reason: 'archetypes and not-archetypes are mutually exclusive' });
    }
  }

  const selectedCategories = Array.isArray(categories) ? categories : manifestCategories;
  const entries = Array.isArray(categories) ? parseIndex(indexContent, categories) : fullManifest;
  const required = new Set();
  if (requiredBasenames !== null) {
    if (!Array.isArray(requiredBasenames)) {
      errors.push({ file: '_index.md', reason: 'requiredBasenames must be an array of unique manifest basenames' });
    } else {
      for (const name of requiredBasenames) {
        if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.md$/.test(name) || required.has(name)) {
          errors.push({ file: '_index.md', reason: 'invalid or duplicate required basename' });
          continue;
        }
        required.add(name);
        const matching = fullManifest.filter((entry) => basename(entry.relPath) === name);
        if (matching.length !== 1) {
          errors.push({ file: name, reason: 'required basename must resolve uniquely in _index.md' });
        } else if (!entries.some((entry) => entry.relPath === matching[0].relPath)) {
          entries.push(matching[0]);
        }
      }
    }
  }
  if (errors.length > 0) return result;

  // Resolvability for the See-Also sanitizer is judged against the FULL
  // manifest, not `selectedCategories`: an archetype-scoped rule is a
  // legitimate citation target in every repo whose archetype matches, so
  // narrowing this to the current selection would report false leaks.
  const manifestBasenames = new Set(
    fullManifest.map((e) => basename(e.relPath)),
  );

  if (entries.length === 0) {
    // No sources resolved — could be empty categories or malformed index
    for (const cat of selectedCategories.length > 0 ? selectedCategories : ['<none>']) {
      errors.push({
        file: `rules/${cat}/*.md`,
        reason: `no sources resolved for category '${cat}' in _index.md`,
      });
    }
    return result;
  }

  const targetDir = join(repoRoot, '.claude', 'rules');
  result.archetype = describeArchetype(repoRoot, archetype);
  const targetArchetype = result.archetype.id;
  const targetBasenames = new Map();
  const excluded = new Set();

  // Names to leave out of `## See Also`. Read from the full manifest, not from
  // `entries`: runs with different categories must write the same text.
  const isExcluded = (entry) => Boolean(targetArchetype && entry.notArchetypes?.includes(targetArchetype));
  const omittedNames = new Set(
    fullManifest.filter(isExcluded).map((entry) => basename(entry.relPath)).filter((name) => {
      const deliveredByOther = fullManifest.some((entry) => basename(entry.relPath) === name &&
        !isExcluded(entry) && (!entry.archetypes || entry.archetypes.includes(targetArchetype)));
      if (required.has(name) || deliveredByOther) return false;
      try {
        return !isLocalRule(join(targetDir, name));
      } catch (err) {
        // An unreadable file is still there, so its name stays.
        return err.code === 'ENOENT';
      }
    }),
  );

  for (const entry of entries) {
    const { relPath, archetypes } = entry;
    const fileName = basename(relPath);
    if (!required.has(fileName)) {
      if (isExcluded(entry)) {
        skipped.push({ file: relPath, reason: 'archetype-excluded' });
        excluded.add(fileName);
        continue;
      }
      if (archetypes && (!targetArchetype || !archetypes.includes(targetArchetype))) {
        skipped.push({
          file: relPath,
          reason: targetArchetype ? 'archetype-mismatch' : 'archetype-unknown',
        });
        continue;
      }
    }

    const srcPath = join(pluginRoot, relPath);
    const targetPath = join(targetDir, fileName);
    if (targetBasenames.has(fileName)) {
      errors.push({
        file: relPath,
        reason: `duplicate target filename '${fileName}' also used by ${targetBasenames.get(fileName)}`,
      });
      continue;
    }
    targetBasenames.set(fileName, relPath);

    if (!existsSync(srcPath)) {
      errors.push({ file: relPath, reason: `source file not found: ${srcPath}` });
      continue;
    }

    let srcContent;
    try {
      srcContent = readFileSync(srcPath, 'utf8');
    } catch (err) {
      errors.push({ file: relPath, reason: `failed to read source: ${err.message}` });
      continue;
    }

    // Vendoring sanitizer (issue #1098) — report-only, never mutates
    // srcContent. Deliberately placed BEFORE the validation gate so a file
    // that fails validation still reports its leaks in one pass.
    sanitizer.push(
      ...scanVendoringLeaks({ content: srcContent, relPath, pluginRoot, manifestBasenames }),
    );

    // Pre-write validation gate (issue #722 Epic A Wave 2). Runs BEFORE the
    // existsSync(targetPath) write-decision branch below, so a validation
    // failure skips the write regardless of whether the target already
    // exists, is stale, or is missing.
    if (validate) {
      const validation = validateRuleContent({
        content: srcContent,
        relPath,
        requireProvenance,
        targetRoot: repoRoot,
      });
      const errorViolations = validation.violations.filter((v) => v.severity === 'error');
      if (errorViolations.length > 0) {
        errors.push({
          file: relPath,
          reason: `validation-failed: ${errorViolations.map((v) => v.rule).join(', ')}`,
        });
        continue;
      }
      const warnViolations = validation.violations.filter((v) => v.severity === 'warn');
      for (const v of warnViolations) {
        warnings.push({ file: relPath, reason: `${v.rule}: ${v.message}` });
      }
    }

    const newContent = dropSeeAlsoNames(srcContent, omittedNames);

    let targetContent = null;
    try {
      // A link or a folder is the consumer's own, also when the link is dead or
      // points at a plugin copy: writing through it would change a file elsewhere.
      if (!lstatSync(targetPath).isFile()) {
        preserved.push(fileName);
        continue;
      }
      targetContent = readFileSync(targetPath, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') {
        errors.push({ file: targetPath, reason: `failed to read target: ${err.message}` });
        continue;
      }
    }

    if (targetContent !== null) {
      // Ownership accepts BOTH header positions (#1449): line 1 (the format
      // every copy vendored before #1449 carries, frontmatter or not) and the
      // first non-blank line after a line-1 frontmatter (the current format).
      // So an old-format copy is rewritten into the new format below, never
      // preserved; only a file with no header in either position is local.
      if (!isPluginOwnedContent(targetContent)) {
        preserved.push(fileName);
        continue;
      }

      if (targetContent === newContent) {
        // Already up to date
        skipped.push(fileName);
        continue;
      }
    }

    // Missing, or a stale plugin copy. Atomic: a half-written copy has no header,
    // and the next sync would keep it as a local rule for good.
    if (!dryRun) {
      const write = atomicWriteWithBackup(targetPath, newContent);
      if (!write.ok) {
        errors.push({ file: targetPath, reason: `failed to write: ${write.error}` });
        continue;
      }
    }
    written.push(fileName);
  }

  // A different applicable entry may still need the same flat target.
  for (const fileName of excluded) {
    if (targetBasenames.has(fileName)) continue;
    const targetPath = join(targetDir, fileName);
    try {
      // A missing file throws ENOENT here: nothing to remove, nothing to report.
      if (isLocalRule(targetPath)) {
        preserved.push(fileName);
        continue;
      }
      // Only remove copies inside the consumer's own rules directory.
      if (lstatSync(dirname(targetDir)).isSymbolicLink() || lstatSync(targetDir).isSymbolicLink()) {
        warnings.push({ file: targetPath, reason: 'refusing removal through a symlink' });
        continue;
      }
      if (!dryRun) unlinkSync(targetPath);
      removed.push(fileName);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        errors.push({ file: targetPath, reason: `failed to remove excluded rule: ${err.message}` });
      }
    }
  }

  return result;
}

// ── CLI ───────────────────────────────────────────────────────────────────────

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Detect direct execution: node scripts/lib/rules-sync.mjs
const isMain =isMainModule(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);

  function getArg(name) {
    const idx = args.indexOf(name);
    return idx !== -1 ? args[idx + 1] : undefined;
  }

  function getAllArgs(name) {
    const values = [];
    for (let i = 0; i < args.length; i++) {
      if (args[i] === name && args[i + 1]) values.push(args[i + 1]);
    }
    return values;
  }

  const repoRoot = getArg('--repo-root');
  const dryRun = args.includes('--dry-run');
  // Explicit archetype override (issue #722 Epic A Wave 3) — beats
  // .orchestrator/bootstrap.lock resolution inside syncRules().
  const archetype = getArg('--archetype') ?? null;
  const categoryArgs = [
    ...getAllArgs('--category'),
    ...(getArg('--categories') ?? '').split(','),
  ]
    .map((s) => s.trim())
    .filter(Boolean);
  const categories = categoryArgs.length > 0 ? categoryArgs : null;

  if (!repoRoot) {
    process.stderr.write('rules-sync: error: --repo-root <path> is required\n');
    process.exit(1);
  }

  // Plugin root is two directories up from scripts/lib/
  const pluginRoot = resolve(__dirname, '..', '..');

  const result = syncRules({ pluginRoot, repoRoot, dryRun, archetype, categories });

  process.stdout.write(JSON.stringify(result, null, 2) + '\n');

  // Vendoring sanitizer (issue #1098) — surfaced on stderr so the operator sees
  // it without parsing the JSON envelope. Report-only by construction: it never
  // enters errors[] and never changes the exit code below.
  for (const f of result.sanitizer) {
    process.stderr.write(`rules-sync: sanitizer ${f.kind} ${f.file}:${f.line} — ${f.text}\n`);
  }

  if (result.errors.length > 0) {
    process.exit(1);
  }
  process.exit(0);
}
