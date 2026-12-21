// Qwen Code 0.27.3 and 0.30.6 PreToolUse. Keep tool IDs local to this host (#2423).
import { join, resolve } from 'node:path';
import { emitDeny, readStdin } from './io.mjs';
import { isMainModule } from './is-main-module.mjs';
import { spawnSync } from './native-command.mjs';
import { guardEnv, guardRefusal, usesProjectDirectory } from './opt-in-guard.mjs';

export const QWEN_GUARDS = Object.freeze({
  run_shell_command: { tool: 'Bash', field: 'command', handler: 'pre-bash-destructive-guard.mjs' },
  write_file: { tool: 'Write', field: 'file_path', handler: 'enforce-scope.mjs' },
  edit: { tool: 'Edit', field: 'file_path', handler: 'enforce-scope.mjs' },
});
const root = resolve(import.meta.dirname, '../..');

// Print a fragment for review. Qwen launches the command in the consumer's
// workspace, so both files must be anchored to this trusted install.
function settings() {
  const quote = (p) => "'" + join(root, p).replaceAll("'", "'\\''") + "'";
  const matcher = '^(' + Object.keys(QWEN_GUARDS).join('|') + ')$';
  // A missing runner exits 127 on macOS. Older Qwen versions only block on 2.
  const command = '/bin/sh ' + quote('hooks/run-node.sh') +
    ' --fail-closed ' + quote('scripts/lib/qwen-hook-bridge.mjs') + ' || exit 2';
  const hook = { type: 'command', command, timeout: 10, onFailure: 'block' };
  return { hooks: { PreToolUse: [{ matcher, hooks: [hook] }] } };
}

async function main() {
  if (process.argv[2] === '--print-settings') {
    console.log(JSON.stringify(settings(), null, 2));
    return;
  }
  const payload = await readStdin();
  if (payload?.hook_event_name !== 'PreToolUse' || typeof payload.tool_name !== 'string'
      || !Object.hasOwn(QWEN_GUARDS, payload.tool_name)) {
    return emitDeny('Unexpected Qwen Code hook event or tool. Check the PreToolUse matcher.');
  }
  const { tool, field, handler } = QWEN_GUARDS[payload.tool_name];
  const value = payload.tool_input?.[field];
  if (typeof value !== 'string' || value.length === 0) return emitDeny('Missing Qwen Code tool input.');
  if (tool === 'Bash' && !usesProjectDirectory(payload.tool_input.directory, process.cwd())) {
    return emitDeny('Run guarded Qwen Code shell commands in the project directory.');
  }
  // Carry session and host context through. Empty output leaves Qwen in charge
  // of permissions. Never grant a tool just because the SO guard abstained.
  const child = spawnSync(process.execPath, [join(root, 'hooks', handler)], {
    input: JSON.stringify({ ...payload, tool_name: tool }),
    env: guardEnv(root),
    timeout: 5000,
    stdio: ['pipe', 'pipe', 'inherit'],
    encoding: 'utf8',
  });
  if (child.error || child.status !== 0) return emitDeny('Session Orchestrator guard unavailable.');
  const reason = guardRefusal(child.stdout, handler);
  if (reason) return emitDeny(reason);
  if (child.stdout) process.stdout.write(child.stdout);
}

if (isMainModule(import.meta.url)) {
  main().catch(() => emitDeny('Session Orchestrator could not read the Qwen Code hook.'));
}
