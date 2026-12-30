import { readBlock } from './block-reader.mjs';

/**
 * vault-mirror-quality.mjs — Parser for the top-level `vault-mirror:` YAML block,
 * extracting the nested `quality:` sub-block (PRD F1.2 / issue #504).
 *
 * Returns the consumer-facing shape `{ quality: { "min-narrative-chars": int, "min-confidence": float } }`.
 * Tolerant parser: malformed values fall back to defaults and are listed by
 * `collectBlockIssues()` in block-reader.mjs.
 *
 * Consumer: `scripts/vault-mirror.mjs` (I4's code).
 */

/**
 * Parse the top-level `vault-mirror:` YAML block from markdown content, extracting
 * the nested `quality:` sub-block. Independent of the `## Session Config` section
 * boundary (mirrors `_parseEventsRotation` / `_parseVaultStaleness` design).
 *
 * Defaults:
 *   quality.min-narrative-chars: 400 (integer ≥ 0)
 *   quality.min-confidence:      0.5 (float in [0.0, 1.0])
 *
 * @param {string} content — full file contents
 * @returns {{ quality: { "min-narrative-chars": number, "min-confidence": number } }}
 */
export function _parseVaultMirrorQuality(content) {
  const { values } = readBlock(content, 'vault-mirror');

  return {
    quality: {
      'min-narrative-chars': parseInt(values['quality.min-narrative-chars'] ?? '400', 10),
      'min-confidence': parseFloat(values['quality.min-confidence'] ?? '0.5'),
    },
  };
}
