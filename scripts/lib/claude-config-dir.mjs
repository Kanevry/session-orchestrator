/**
 * claude-config-dir.mjs — the one rule for where Claude Code keeps its config
 * (`sessions/`, `projects/`, `plugins/`): `CLAUDE_CONFIG_DIR` when absolute,
 * else `<home>/.claude`. Moved unchanged out of `scripts/self-update.mjs` so
 * libraries need not import a CLI (#2320/#2321 review).
 */

import os from 'node:os';
import path from 'node:path';

/**
 * Claude Code config dir: CLAUDE_CONFIG_DIR when absolute, else ~/.claude. A
 * relative value is ignored like a relative XDG_CACHE_HOME — resolved against
 * whatever cwd this script runs in, it would point the marketplace guard at a
 * file that does not exist and let the update run unguarded (#1519).
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [home]
 * @returns {{dir: string, ignored: string | null}}
 */
export function resolveClaudeConfigDir(env = process.env, home = os.homedir()) {
  const raw = (env.CLAUDE_CONFIG_DIR || '').trim();
  if (path.isAbsolute(raw)) return { dir: raw, ignored: null };
  return { dir: path.join(home, '.claude'), ignored: raw || null };
}
