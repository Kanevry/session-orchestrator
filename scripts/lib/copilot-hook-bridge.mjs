// GitHub Copilot CLI 1.0.129 native preToolUse (#2423). PascalCase events
// have a different contract and collapse apply_patch and edit into one tool.
import { join, resolve } from 'node:path';
import { readStdin, writeStdoutLineSync } from './io.mjs';
import { isMainModule } from './is-main-module.mjs';
import { spawnSync } from './native-command.mjs';
import { guardEnv, guardRefusal } from './opt-in-guard.mjs';
import { dotGitAncestor } from './platform.mjs';

export const COPILOT_GUARDS = Object.freeze({
  bash: { tool: 'Bash', field: 'command', handler: 'pre-bash-destructive-guard.mjs' },
  create: { tool: 'Write', field: 'path', handler: 'enforce-scope.mjs' },
  edit: { tool: 'Edit', field: 'path', handler: 'enforce-scope.mjs' },
  apply_patch: { tool: 'apply_patch', field: 'toolArgs', handler: 'codex-apply-patch-guard.mjs' },
});
const root = resolve(import.meta.dirname, '../..');

function settings() {
  const quote = p => "'" + join(root, p).replaceAll("'", "'\\''") + "'";
  const bash = '/bin/sh ' + quote('hooks/run-node.sh') +
    ' --fail-closed ' + quote('scripts/lib/copilot-hook-bridge.mjs');
  const matcher = Object.keys(COPILOT_GUARDS).join('|');
  return { version: 1, hooks: { preToolUse: [{ type: 'command', bash, matcher, timeoutSec: 30 }] } };
}

function deny(reason) {
  const line = JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: reason });
  if (!writeStdoutLineSync(line).ok) process.exitCode = 2;
}

export { guardRefusal };

async function main() {
  if (process.argv[2] === '--print-settings') {
    console.log(JSON.stringify(settings(), null, 2));
    return;
  }
  const input = await readStdin({ timeoutMs: 2000 });
  if (typeof input?.toolName !== 'string' || !Object.hasOwn(COPILOT_GUARDS, input.toolName) ||
      typeof input.sessionId !== 'string' || !input.sessionId) return deny('Unexpected Copilot CLI preToolUse input.');
  // The host can run the hook at the repository root while the shell starts
  // in a subdirectory. The shared redirect policy resolves paths from the root.
  const cwd = process.cwd();
  if (input.cwd !== cwd || (dotGitAncestor(cwd) || cwd) !== cwd) {
    return deny('Run guarded Copilot CLI tools at the project root.');
  }
  const { tool, field, handler } = COPILOT_GUARDS[input.toolName];
  const value = field === 'toolArgs' ? input.toolArgs : input.toolArgs?.[field];
  if (typeof value !== 'string' || !value) return deny('Missing Copilot CLI tool input: ' + field);
  const payload = {
    hook_event_name: 'PreToolUse', session_id: input.sessionId, tool_call_id: input.toolCallId, cwd,
    tool_name: tool, tool_input: field === 'path' ? { file_path: value } : { command: value },
  };
  const env = guardEnv(root);
  // Copilot timeouts fail open. Keep this deadline well inside timeoutSec.
  const child = spawnSync(process.execPath, [join(root, 'hooks', handler)], {
    input: JSON.stringify(payload), env, timeout: 15000, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'],
  });
  if (child.error || child.status !== 0) return deny('Session Orchestrator could not run ' + handler);
  // Abstain on success. Never grant a tool on the host's behalf.
  const reason = guardRefusal(child.stdout, handler);
  if (reason) return deny(reason);
}

if (isMainModule(import.meta.url)) {
  main().catch(() => deny('Session Orchestrator could not process the Copilot CLI hook.'));
}
