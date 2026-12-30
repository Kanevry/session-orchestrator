import { readBlock } from './block-reader.mjs';

/**
 * drift-check.mjs — Parser for the top-level `drift-check:` YAML block.
 *
 * Ported from config-yaml-parser.sh (v2).
 *
 * SCOPE NOTE — this file parses FLAGS ONLY; it implements no check. The
 * `check-command-count` flag below toggles the `command-count` surface in
 * `skills/claude-md-drift-check/checker.mjs`, which is where the counting lives.
 *
 * `command-count` STAYS on `ls commands/*.md | wc -l` on purpose. The checker is
 * GENERIC over any consumer repo, where a slash command still IS a
 * `commands/*.md` file. The 2026-09-16 command→skill fold (#1370) is a fact
 * about THIS plugin — 24 command files folded into their same-named
 * `skills/<name>/SKILL.md` behind `user-invocable: true` (absent counts as true, #1515) — so
 * teaching the shared checker that union would mis-measure every repo that never
 * folded. `scripts/site-numbers.mjs` `countCommands()` carries the union for this
 * plugin's own tile, and names the divergence in its docblock.
 *
 * CONSEQUENCE for THIS repo, left deliberately visible rather than papered over:
 * a prose claim of the shape "N commands" / "N slash commands" in a
 * drift-check-scanned doc is compared against the `commands/` listing (2 after
 * the fold), so such a claim must either be dropped or reworded off the
 * `\b(\d+)\s+(?:\/)?commands?\b` pattern the checker matches.
 */

/**
 * Parse the top-level `drift-check:` YAML block from markdown content.
 * Mirrors the shell parse_drift_check() in config-yaml-parser.sh.
 * Defaults: enabled=false, mode="warn",
 * include-paths=["CLAUDE.md","AGENTS.md","_meta/**\/*.md"] (CLAUDE.md and
 * AGENTS.md are transparent aliases per
 * skills/_shared/instruction-file-resolution.md),
 * all ten per-check flags default to true.
 * @param {string} content — full file contents
 * @returns {{enabled: boolean, mode: string, "include-paths": string[], "check-path-resolver": boolean, "check-project-count-sync": boolean, "check-issue-reference-freshness": boolean, "check-session-file-existence": boolean, "check-command-count": boolean, "check-session-config-parity": boolean, "check-vault-dir-parity": boolean, "check-generated-rule-staleness": boolean, "check-rule-scoping": boolean, "check-docs-parity": boolean}}
 */
export function _parseDriftCheck(content) {
  // CLAUDE.md and AGENTS.md are transparent aliases per
  // skills/_shared/instruction-file-resolution.md. Both are included so
  // drift-check covers the project-instruction file regardless of which
  // platform created it.
  const DEFAULT_INCLUDE_PATHS = ['CLAUDE.md', 'AGENTS.md', '_meta/**/*.md'];
  const { values } = readBlock(content, 'drift-check');
  const includePaths = values['include-paths'] ?? [];
  // Per-check flags are opt-out: only an explicit `false` disables one.
  const check = (key) => values[key]?.toLowerCase() !== 'false';

  return {
    enabled: values.enabled?.toLowerCase() === 'true',
    // Enum: strict|warn|off. `hard` is a legacy alias for `strict`,
    // normalized here. This is the drift-check half of the #217 enum
    // migration (vault-sync moved hard→strict on 2026-04-21; drift-check
    // was forgotten, so a committed `mode: strict` silently fell back to
    // the `warn` default and the narrative-drift gate ran unenforced).
    mode: values.mode === 'hard' ? 'strict' : values.mode ?? 'warn',
    'include-paths': includePaths.length > 0 ? includePaths : DEFAULT_INCLUDE_PATHS,
    'check-path-resolver': check('check-path-resolver'),
    'check-project-count-sync': check('check-project-count-sync'),
    'check-issue-reference-freshness': check('check-issue-reference-freshness'),
    'check-session-file-existence': check('check-session-file-existence'),
    'check-command-count': check('check-command-count'),
    'check-session-config-parity': check('check-session-config-parity'),
    'check-vault-dir-parity': check('check-vault-dir-parity'),
    'check-generated-rule-staleness': check('check-generated-rule-staleness'),
    'check-rule-scoping': check('check-rule-scoping'),
    'check-docs-parity': check('check-docs-parity'),
  };
}
