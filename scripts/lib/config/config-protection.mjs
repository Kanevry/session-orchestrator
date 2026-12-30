import { matchBlockHeader } from './block-header.mjs';
import { readBlock } from './block-reader.mjs';
import { findUnterminatedComment, preprocessBlockLines, preprocessBlockLinesNoDash } from './block-preprocess.mjs';
import { isSessionConfigHeading } from './section-extractor.mjs';

/**
 * config-protection.mjs — Parser for the top-level `config-protection:` YAML
 * block (ecc-analysis / issue #622).
 *
 * Drives the PreToolUse Edit|Write guard that intercepts edits to a small
 * allow-list of quality-gate config files (eslint / vitest / tsconfig /
 * prettier / commitlint / gitleaks) and WARNs — or, in `strict` mode, blocks —
 * when an edit LOOSENS a gate (threshold lowered, disable/ignore directive
 * added, rule removed, gitleaks allowlist widened, tsconfig strictness
 * relaxed). The edit-tool analogue of the test-the-mock gate-cheating
 * anti-pattern. First-time creation, tightening, and neutral edits are always
 * allowed. A `allow-config-weakening: true` Session Config line no longer
 * bypasses the guard (#2209, like `allow-destructive-ops` in #2089); the hook
 * only reports that it was ignored. The same holds for `enabled: false` since
 * #2209 part 2: it still parses, but the hook only reports it as ignored —
 * switching the guard off is host-local (`SO_DISABLED_HOOKS`).
 *
 * Returns `{ enabled, mode }`.
 * Tolerant parser: malformed values fall back to defaults and are listed by
 * `collectBlockIssues()` in block-reader.mjs.
 *
 * Consumer: `hooks/config-protection.mjs`.
 */

/** Valid `mode` values. Unknown values fall back to the default. */
const VALID_MODES = new Set(['warn', 'strict']);
const DEFAULT_MODE = 'warn';

/**
 * Parse the top-level `config-protection:` YAML block from markdown content.
 * Independent of the `## Session Config` section boundary (mirrors the other
 * config parsers in this directory — tolerant, defaults-on-malformed).
 *
 * Defaults:
 *   enabled: true
 *   mode:    'warn'   (warn → stderr + event + exit 0; strict → block, exit 2)
 *
 * @param {string} content — full file contents
 * @returns {{ enabled: boolean, mode: 'warn'|'strict' }}
 */
export function _parseConfigProtection(content) {
  if (typeof content !== 'string' || !content.includes('config-protection')) {
    return { enabled: true, mode: DEFAULT_MODE };
  }

  const { values } = readBlock(content, 'config-protection');
  const legacy = parseLegacy(content);

  // The stricter reading wins. `enabled: false` therefore needs both readers.
  return {
    enabled: legacy.enabled || values.enabled?.toLowerCase() !== 'false',
    mode: legacy.mode === 'strict' || values.mode?.toLowerCase() === 'strict' ? 'strict' : DEFAULT_MODE,
  };
}

/**
 * The line-by-line reading this module used before block-reader.mjs, unchanged
 * in its results. It exists only so that a file the shared reader takes
 * differently cannot end up with a weaker guard than before.
 *
 * Ceiling: two readings of one block on every guarded edit, and a block only
 * this one reads as strict stays strict. Remove it once a minor release has
 * reported such lines through `parse-config.mjs`; then `values` alone decides.
 *
 * @param {string} content — full file contents
 * @returns {{ enabled: boolean, mode: 'warn'|'strict' }}
 */
function parseLegacy(content) {
  let inBlock = false;
  let enabled = true;
  let mode = DEFAULT_MODE;

  for (const rawLine of preprocessBlockLines(content)) {
    const line = rawLine.replace(/\r$/, '');
    if (!inBlock) {
      inBlock = line.includes('config-protection') && matchBlockHeader(line, 'config-protection');
      continue;
    }
    if (line.length > 0 && !/^\s/.test(line)) break;

    // Same cut as `/\s*#.*$/`, in linear time: `.` does not cross these characters.
    const lastBreak = Math.max(line.lastIndexOf('\r'), line.lastIndexOf('\u2028'), line.lastIndexOf('\u2029'));
    const hash = line.indexOf('#', lastBreak + 1);
    const clean = (hash === -1 ? line : line.slice(0, hash)).trimEnd();

    const kvMatch = clean.match(/^\s+([a-zA-Z_-]+):\s*(.*)/);
    if (!kvMatch) continue;

    let v = kvMatch[2].trim();
    if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) v = v.slice(1, -1);
    else if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1);
    v = v.toLowerCase();

    // Default is true → only flip to false on explicit "false".
    if (kvMatch[1] === 'enabled') enabled = v !== 'false';
    else if (kvMatch[1] === 'mode') mode = VALID_MODES.has(v) ? v : DEFAULT_MODE;
  }

  return { enabled, mode };
}

/**
 * Detect the former per-session bypass `allow-config-weakening: true`. This is a
 * top-level Session Config line (NOT inside the `config-protection:` block),
 * mirroring `allow-destructive-ops`. Line-scoped within the `## Session Config`
 * section, exactly like `pre-bash-destructive-guard.mjs`'s ignored-key scan.
 * Since #2209 a `true` here grants nothing: the hook uses it only to print that
 * the key was ignored. The fail-closed comment handling below is kept so the
 * warning is not printed for a commented-out key.
 *
 * @param {string} content — full file contents
 * @returns {boolean} true when the key is explicitly set to `true`
 */
export function _isConfigWeakeningAllowed(content) {
  if (typeof content !== 'string' || content.length === 0) return false;

  // HTML-comment stripping ONLY (`preprocessBlockLinesNoDash`), never the full
  // `preprocessBlockLines`: bold-subkey normalisation would make
  // `- **allow-config-weakening:** true` arm the bypass, and
  // `tests/lib/config/config-protection.test.mjs` pins the opposite — only the
  // plain form is the supported bypass. Fail-closed beats markdown tolerance there.
  // The comment strip is the OTHER direction and is mandatory (W4/F1): with a raw
  // `content.split(/\r?\n/)` a COMMENTED-OUT `<!--\nallow-config-weakening: true\n-->`
  // inside `## Session Config` ARMED the bypass — commenting a key out is the most
  // ordinary way to disable it and must never enable it (same class as #1162a).
  //
  // UNTERMINATED `<!--` — the fail-closed direction INVERTS for a bypass scan.
  // `stripHtmlCommentBlocks` returns the lines UNFILTERED when a comment is never
  // closed, which is right for a block PARSER (nothing may silently vanish) and
  // wrong here: it hands the commented-out bypass line straight back and re-arms
  // the guard's own off switch. For this scan "I cannot tell where the comments
  // end" must mean NOT ARMED — the bypass is opt-in, so refusing to grant it is
  // the safe reading in every ambiguous document.
  if (findUnterminatedComment(content.split(/\r?\n/)) !== null) return false;

  const lines = preprocessBlockLinesNoDash(content);
  let inConfig = false;
  for (const line of lines) {
    if (isSessionConfigHeading(line)) { inConfig = true; continue; }
    if (inConfig && /^## /.test(line)) break;
    if (inConfig) {
      const m = line.match(/^\s*(?:-\s+\*\*)?allow-config-weakening(?::\*\*)?\s*:\s*(\S+)/);
      if (m && m[1].toLowerCase() === 'true') return true;
    }
  }
  return false;
}
