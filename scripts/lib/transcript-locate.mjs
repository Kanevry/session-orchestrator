/**
 * transcript-locate.mjs — find THIS session's Claude Code transcript by its own UUID (#2320).
 *
 * Claude Code stores a transcript under the project folder of the directory the
 * session was STARTED in, usually the main checkout. A session that works in a
 * worktree passes the worktree as its project root, so the path derived from it
 * misses the file. This module tries that derived path first and then scans the
 * project folders for a file named exactly `<uuid>.jsonl`.
 *
 * Imported only by the CLIs `scripts/fleet-checkin.mjs` and
 * `scripts/issue-balance.mjs`. Keep it out of
 * `scripts/lib/context-threshold.mjs` and every hook-loaded module: a scan of
 * all project folders does not belong on a per-tool-call path, and a new import
 * there drifts `hooks/_lib/hook-import-set.json`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveClaudeConfigDir } from './claude-config-dir.mjs';
import { isNativeUuid } from './fleet-protocol.mjs';
import { encodeProjectDir } from './skill-evidence-window.mjs';

/**
 * Real path of `p` when it resolves to a regular file (symlinks followed), else null.
 * @param {string} p
 * @returns {{ real: string, mtimeMs: number } | null}
 */
function regularFile(p) {
  try {
    const real = fs.realpathSync(p);
    const st = fs.statSync(real);
    return st.isFile() ? { real, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

/**
 * Locate this session's own transcript. The file name is ALWAYS exactly
 * `<uuid>.jsonl` — never the newest transcript and never a peer's.
 *
 * Config root: `resolveClaudeConfigDir` — `CLAUDE_CONFIG_DIR` when absolute, else
 * `<homedir>/.claude` (a relative value is ignored, #1519).
 *
 * @param {object} opts
 * @param {unknown} opts.uuid  this process's native session UUID
 * @param {string} opts.projectRoot  the working copy the derived path is built from
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.homedir]
 * @returns {{ path: string, source: 'derived' | 'scan' } | null}
 */
export function locateOwnTranscript({ uuid, projectRoot, env = process.env, homedir = os.homedir() }) {
  if (!isNativeUuid(uuid)) return null;
  const configRoot = resolveClaudeConfigDir(env, homedir).dir;
  const projectsDir = path.join(configRoot, 'projects');
  const fileName = `${uuid}.jsonl`;

  const derived = path.join(projectsDir, encodeProjectDir(projectRoot), fileName);
  if (regularFile(derived)) return { path: derived, source: 'derived' };

  let entries;
  try {
    entries = fs.readdirSync(projectsDir);
  } catch {
    return null;
  }
  // Keyed by real path: a lead session's UUID can sit in two project folders
  // that are the same file (same inode), which is one hit, not two.
  /** @type {Map<string, number>} */
  const hits = new Map();
  for (const entry of entries) {
    const file = regularFile(path.join(projectsDir, entry, fileName));
    if (file) hits.set(file.real, file.mtimeMs);
  }
  // BV-004 ceiling: several DIFFERENT files with our own UUID (not measured so
  // far; only same-inode duplicates were) resolve to the newest mtime, which is
  // the one this session is still appending to. Revisit if a check-in ever
  // reports a context that contradicts the live session.
  let best = null;
  for (const [real, mtimeMs] of hits) {
    if (best === null || mtimeMs > best.mtimeMs) best = { real, mtimeMs };
  }
  return best === null ? null : { path: best.real, source: 'scan' };
}
