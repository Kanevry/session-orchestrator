// OpenCode V2 server plugin. Plugin.define is an identity function in
// @opencode/plugin 2.6.4. A plain definition also works without installing the SDK.
import { join, resolve } from 'node:path';
import { execFile } from './native-command.mjs';
import { guardEnv, guardRefusal, usesProjectDirectory } from './opt-in-guard.mjs';

export const OPENCODE_GUARDS = Object.freeze({
  shell: { tool: 'Bash', field: 'command', handler: 'pre-bash-destructive-guard.mjs' },
  write: { tool: 'Write', field: 'path', handler: 'enforce-scope.mjs' },
  edit: { tool: 'Edit', field: 'path', handler: 'enforce-scope.mjs' },
  patch: { tool: 'apply_patch', field: 'patchText', handler: 'codex-apply-patch-guard.mjs' },
});

const root = resolve(import.meta.dirname, '../..');

// OpenCode embeds Bun. Use the existing Node launcher and keep the server
// responsive while a guard runs. Only fixed install paths go on the command line.
function invoke(handler, directory, payload) {
  if (process.platform === 'win32') throw new Error('The OpenCode guard requires POSIX.');
  const launcher = join(root, 'hooks/run-node.sh');
  const args = ['--fail-closed', join(root, 'hooks', handler)];
  const env = guardEnv(root);
  return new Promise((complete, fail) => {
    const child = execFile(launcher, args, { cwd: directory, env, timeout: 15000 }, (err, stdout) => {
      if (err) fail(err);
      else complete(stdout);
    });
    child.stdin.on('error', fail);
    child.stdin.end(JSON.stringify(payload) + '\n');
  });
}

export default {
  id: 'session-orchestrator',
  async setup(ctx) {
    const { directory, project } = ctx.location;
    await ctx.tool.hook('execute.before', async (event) => {
      if (!Object.hasOwn(OPENCODE_GUARDS, event.tool)) return;
      const { tool, field, handler } = OPENCODE_GUARDS[event.tool];
      const value = event.input?.[field];
      if (typeof value !== 'string' || !value) throw new Error('Missing OpenCode tool input: ' + field);
      // The SO redirect policy resolves relative targets from the project
      // root (#994). A different workdir would judge the wrong file.
      if (directory !== project.directory ||
          (event.tool === 'shell' && !usesProjectDirectory(event.input.workdir, directory))) {
        throw new Error('Run guarded OpenCode tools at the project root without a different workdir.');
      }
      const payload = {
        hook_event_name: 'PreToolUse', session_id: event.sessionID, tool_call_id: event.id,
        cwd: directory,
        tool_name: tool, tool_input: field === 'path' ? { file_path: value } : { command: value },
      };
      const stdout = await invoke(handler, directory, payload).catch(() => {
        throw new Error('Session Orchestrator could not run ' + handler);
      });
      const reason = guardRefusal(stdout, handler);
      if (reason) throw new Error(reason);
    });
  },
};
