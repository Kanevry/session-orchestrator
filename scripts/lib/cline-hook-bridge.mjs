// Cline CLI 3.0.77 file hooks (#2423). VS Code and SDK plugins have different contracts.
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { readStdin } from './io.mjs';
import { isMainModule } from './is-main-module.mjs';
import { spawnSync } from './native-command.mjs';
import { guardEnv, guardRefusal } from './opt-in-guard.mjs';

export const CLINE_GUARDS = Object.freeze({
  run_commands: { tool: 'Bash', field: 'commands', handler: 'pre-bash-destructive-guard.mjs' },
  editor: { tool: 'Edit', field: 'path', handler: 'enforce-scope.mjs' },
  apply_patch: { tool: 'apply_patch', field: 'input', handler: 'codex-apply-patch-guard.mjs' },
});
const root = resolve(import.meta.dirname, '../..');
const cancel = { cancel: true, errorMessage: 'Session Orchestrator guard refused this call or failed.' };

// Exit 2 alone does not stop Cline. If the launcher is missing, crashes or
// prints unexpected output, the shell itself must still return control JSON.
function printHook() {
  const quote = (p) => "'" + join(root, p).replaceAll("'", "'\\''") + "'";
  const runner = '/bin/sh ' + quote('hooks/run-node.sh') +
    ' --fail-closed ' + quote('scripts/lib/cline-hook-bridge.mjs');
  console.log(`#!/bin/sh
if decision=$(${runner}) && [ "$decision" = '{}' ]; then
  printf '%s\\n' '{}'
else
  printf '%s\\n' '${JSON.stringify(cancel)}'
fi`);
}

async function check() {
  const payload = await readStdin();
  const call = payload?.tool_call;
  if (payload?.hookName !== 'tool_call' || typeof call?.name !== 'string' || !call.name) return cancel;
  if (!Object.hasOwn(CLINE_GUARDS, call.name)) return {};

  const cwd = process.cwd();
  const roots = payload.workspaceRoots;
  if (!Array.isArray(roots) || roots.length !== 1 || roots[0] !== cwd) return cancel;
  const { tool, field, handler } = CLINE_GUARDS[call.name];
  const input = call.input?.[field];
  const values = tool === 'Bash' ? input : [input];
  if (!Array.isArray(values) || !values.length) return cancel;

  // One decision covers the entire batch. Bound the total time, including
  // all shell guards, so a long list cannot outlive the host's hook timeout.
  const deadline = performance.now() + 15000;
  for (const value of values) {
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0 || typeof value !== 'string' || !value.trim()) return cancel;
    const child = spawnSync(process.execPath, [join(root, 'hooks', handler)], {
      input: JSON.stringify({
        hook_event_name: 'PreToolUse', session_id: payload.taskId, tool_call_id: call.id,
        cwd, tool_name: tool, tool_input: field === 'path' ? { file_path: value } : { command: value },
      }),
      env: guardEnv(root), timeout, stdio: ['pipe', 'pipe', 'inherit'], encoding: 'utf8',
    });
    if (child.error || child.status !== 0) return cancel;
    if (guardRefusal(child.stdout, handler)) return cancel;
  }
  return {};
}

if (isMainModule(import.meta.url)) {
  if (process.argv[2] === '--print-hook') printHook();
  else console.log(JSON.stringify(await check().catch(() => cancel)));
}
