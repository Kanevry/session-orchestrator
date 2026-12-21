import { readHookDecision } from './pi-hook-bridge.mjs';

/**
 * Start an opt-in tool guard in its own project. An agent can launch another
 * client in a different repository. Do not select the parent agent's scope,
 * cache or session. Preserve operator policies and hook profiles.
 */
export function guardEnv(pluginRoot) {
  const env = { ...process.env, PLUGIN_ROOT: pluginRoot };
  for (const host of ['CLAUDE', 'CODEX', 'CURSOR', 'PI']) {
    delete env[host + '_PROJECT_DIR'];
    delete env[host + '_PLUGIN_ROOT'];
  }
  for (const key of ['SO_PLATFORM', 'CURSOR_RULES_DIR', 'CODEX_THREAD_ID', 'CLAUDE_CODE_SESSION_ID']) {
    delete env[key];
  }
  return env;
}

// The command policy resolves relative redirections from the project root.
export function usesProjectDirectory(directory, root) {
  if (directory === undefined || directory === '.' || directory === './' || directory === root) return true;
  // Accept /project/ and /project/. without collapsing a possible symlink followed by "..".
  return typeof directory === 'string' && directory.startsWith(root + '/') &&
    directory.slice(root.length + 1).split('/').every(part => part === '' || part === '.');
}

// The bundled guards return one decision, a warning, or empty output.
// Never forward a damaged reply or expose its contents to the host.
export function guardRefusal(stdout, handler) {
  if (!stdout.trim()) return null;
  const invalid = 'Unreadable decision from ' + handler;
  let envelope;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    return invalid;
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return invalid;
  // A guard speaks one protocol. Conflicting or partial declarations have no safe precedence.
  if (Object.hasOwn(envelope, 'permissionDecision') && Object.hasOwn(envelope, 'hookSpecificOutput')) return invalid;
  const decision = readHookDecision(envelope);
  if (decision.deny) return decision.reason || 'Blocked by ' + handler;
  if (decision.decision === 'allow') return null;
  // emitWarn emits exactly one nonempty headline.
  if (Object.keys(envelope).length === 1 && typeof envelope.systemMessage === 'string' && envelope.systemMessage.trim()) return null;
  return invalid;
}
