import { readBlock } from './block-reader.mjs';

/**
 * vault-sync.mjs — Parser for the top-level `vault-sync:` YAML block.
 *
 * Ported from config-yaml-parser.sh (v2).
 */

/**
 * Parse the top-level `vault-sync:` YAML block from markdown content.
 * The block can appear anywhere (inside or outside ## Session Config).
 * Defaults: enabled=false, mode="warn", vault-dir=null, exclude=[].
 * @param {string} content — full file contents
 * @returns {{enabled: boolean, mode: string, "vault-dir": string|null, exclude: string[]}}
 */
export function _parseVaultSync(content) {
  const { values } = readBlock(content, 'vault-sync');

  return {
    enabled: values.enabled?.toLowerCase() === 'true',
    // `hard` is the older name of `strict`, as in drift-check.mjs (#217).
    mode: values.mode === 'hard' ? 'strict' : values.mode ?? 'warn',
    'vault-dir': values['vault-dir'] ?? null,
    exclude: values.exclude ?? [],
  };
}
