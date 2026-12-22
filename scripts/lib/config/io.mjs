/**
 * io.mjs — Shared Session Config file IO.
 *
 * Holds the shared `readConfigFile` primitive so that both the orchestrator
 * (config.mjs) and the per-section parsers (e.g. config/cross-repo.mjs) can
 * import it without forming a cycle. Only Node built-ins are loaded
 * up front. The lazy platform resolver has no dependency on config parsers.
 *
 * Extracted from config.mjs to break the length-2 cycle
 * config.mjs ⇄ config/cross-repo.mjs (issue #664).
 */

import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Read the first nonempty instruction file. An existing file without a
 * Session Config still wins. Throw when neither file can be used.
 * @param {string} projectRoot — absolute path to project root
 * @param {{ strict?: boolean }} [opts] — strict: a file that is there but cannot
 *   be read throws its own error (with `code`) instead of counting as absent
 * @returns {Promise<string>} file contents as string (CRLF-tolerant)
 */
export async function readConfigFile(projectRoot, { strict = false } = {}) {
  // Use the same host detection as the CLI and MCP without loading platform
  // helpers for callers that only parse text. Keep path overrides CLI-only.
  const { detectPlatform, resolveConfigFile } = await import('../platform.mjs');
  const names = ['CLAUDE.md', 'AGENTS.md'];
  if (resolveConfigFile(detectPlatform(projectRoot)) === 'AGENTS.md') names.reverse();
  for (const name of names) {
    const file = join(projectRoot, name);
    try {
      const info = await stat(file);
      if (info.isFile() && info.size > 0) return await readFile(file, 'utf8');
    } catch (error) {
      if (strict && error.code !== 'ENOENT') throw error;
      // Preserve the alternate-file fallback on an inaccessible file.
    }
  }
  throw new Error(`config.mjs: neither CLAUDE.md nor AGENTS.md found in '${projectRoot}'`);
}
