import { readBlock } from './block-reader.mjs';

/**
 * wave-reviewers.mjs — Parser for the `wave-reviewers` / `persona-reviewers` sub-block.
 *
 * Supports the backward-compat shim: if only `persona-reviewers` is present, its values
 * are used and the `deprecated` flag is set; the caller (config.mjs) emits the WARN.
 * See issue #461, #478.
 *
 * Fields: enabled (boolean), reviewers (string[]), mode (string enum), deprecated (boolean).
 * Defaults: { enabled: false, reviewers: [], mode: 'warn', deprecated: false }.
 */

/**
 * Parse a `wave-reviewers:` or `persona-reviewers:` YAML block from markdown content.
 *
 * Dual-key shim:
 *   - `wave-reviewers` wins when present (even if both present).
 *   - `persona-reviewers` is accepted as a deprecated alias; the `deprecated` flag is set;
 *     the caller (config.mjs) emits the WARN to stderr.
 *   - If both are present, `wave-reviewers` wins and `deprecated` is still true.
 *
 * @param {string} content — full CLAUDE.md / AGENTS.md file content
 * @returns {{ enabled: boolean, reviewers: string[], mode: string, deprecated: boolean }}
 */
export function _parseWaveReviewers(content) {
  const current = readBlock(content, 'wave-reviewers');
  const legacy = readBlock(content, 'persona-reviewers');

  // New key wins; fall back to old key only when new is absent
  const { values } = current.present ? current : legacy;

  return {
    enabled: values.enabled?.toLowerCase() === 'true',
    reviewers: values.reviewers ?? [],
    mode: values.mode ?? 'warn',
    deprecated: legacy.present,
  };
}
