/**
 * cursor-hook-bridge.mjs — map Cursor IDE hook events onto existing handlers.
 *
 * Cursor emits native events (`beforeShellExecution`, `preToolUse`, …) with its
 * own stdin JSON and reads `{ permission, user_message, agent_message }` back.
 * Existing Session Orchestrator hooks speak the Claude/Codex contract:
 * `{ hook_event_name, tool_name, tool_input, ... }` plus an exit-0
 * `hookSpecificOutput.permissionDecision` envelope (#906).
 *
 * This bridge is the Cursor counterpart of `pi-hook-bridge.mjs`. It closes the
 * #919 silent-no-op: without it, `enforce-commands.mjs` sees no `tool_name ===
 * "Bash"` on a Cursor payload and writes 0 bytes / exit 0, so the command runs.
 *
 * Usage (`.cursor/hooks.json`):
 *   sh hooks/run-node.sh scripts/lib/cursor-hook-bridge.mjs --event beforeShellExecution
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { matcherMatches, readHookDecision, spawnHookShell } from './pi-hook-bridge.mjs';
import { resolvePluginRoot } from './plugin-root.mjs';
import { isMainModule } from './is-main-module.mjs';

export const CURSOR_TO_CANONICAL_EVENT = Object.freeze({
  sessionStart: 'SessionStart',
  sessionEnd: 'SessionEnd',
  beforeShellExecution: 'PreToolUse',
  afterShellExecution: 'PostToolUse',
  preToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse',
  afterFileEdit: 'PostToolUse',
  postToolUseFailure: 'PostToolUseFailure',
  stop: 'Stop',
  subagentStart: 'SubagentStart',
  subagentStop: 'SubagentStop',
});

export const CURSOR_BLOCKING_EVENTS = Object.freeze([
  'beforeShellExecution',
  'preToolUse',
  'beforeMCPExecution',
  'subagentStart',
]);

const TOOL_NAME_MAP = Object.freeze({
  shell: 'Bash',
  bash: 'Bash',
  write: 'Write',
  tabwrite: 'Write',
  strreplace: 'Edit',
  edit: 'Edit',
  multiedit: 'MultiEdit',
  read: 'Read',
  tabread: 'Read',
  delete: 'Write',
  task: 'Agent',
});

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * @param {string|undefined} toolName
 * @returns {string|undefined}
 */
export function mapCursorToolName(toolName) {
  if (typeof toolName !== 'string' || toolName.length === 0) return undefined;
  const key = toolName.toLowerCase();
  return TOOL_NAME_MAP[key] ?? toolName;
}

/**
 * @param {unknown} value
 * @returns {string|undefined}
 */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/**
 * @param {string} cursorEventName
 * @param {Record<string, unknown>} event
 * @returns {string|undefined}
 */
function inferCursorToolName(cursorEventName, event) {
  if (cursorEventName === 'beforeShellExecution' || cursorEventName === 'afterShellExecution') {
    return 'Bash';
  }
  if (cursorEventName === 'afterFileEdit') {
    return mapCursorToolName(typeof event.tool_type === 'string' ? event.tool_type : 'Write');
  }
  const raw = firstString(
    typeof event.tool_name === 'string' ? event.tool_name : undefined,
    typeof event.toolName === 'string' ? event.toolName : undefined,
    typeof event.tool_type === 'string' ? event.tool_type : undefined,
    typeof event.toolType === 'string' ? event.toolType : undefined,
  );
  return mapCursorToolName(raw);
}

/**
 * @param {Record<string, unknown>} event
 * @returns {Record<string, unknown>}
 */
function collectToolInput(event) {
  const nested = objectOrEmpty(event.tool_input ?? event.arguments ?? event.args ?? event.input);
  const next = { ...nested };
  const command = firstString(
    typeof event.command === 'string' ? event.command : undefined,
    typeof next.command === 'string' ? next.command : undefined,
  );
  if (command) next.command = command;

  const filePath = firstString(
    typeof next.file_path === 'string' ? next.file_path : undefined,
    typeof event.file_path === 'string' ? event.file_path : undefined,
    typeof event.filePath === 'string' ? event.filePath : undefined,
    typeof event.path === 'string' ? event.path : undefined,
    typeof next.path === 'string' ? next.path : undefined,
  );
  if (filePath) {
    next.file_path = filePath;
    if (typeof next.path !== 'string') next.path = filePath;
  }

  if (typeof next.old_string !== 'string' && typeof next.oldText === 'string') {
    next.old_string = next.oldText;
  }
  if (typeof next.new_string !== 'string' && typeof next.newText === 'string') {
    next.new_string = next.newText;
  }

  return next;
}

/**
 * Build the hook stdin payload expected by existing session-orchestrator hooks.
 *
 * @param {string} cursorEventName
 * @param {Record<string, unknown>} [event]
 * @param {Record<string, unknown>} [ctx]
 * @returns {Record<string, unknown>}
 */
export function normalizeCursorHookPayload(cursorEventName, event = {}, ctx = {}) {
  const eventObject = objectOrEmpty(event);
  const ctxObject = objectOrEmpty(ctx);
  const toolName = inferCursorToolName(cursorEventName, eventObject);
  const toolInput = collectToolInput(eventObject);
  // The project dir is what the EVENT says it is: its own `cwd`, else its one
  // workspace root. The hook process cwd (`ctx.cwd`) is only a fallback — it
  // need not be the project, and a scope check resolved from the wrong dir
  // finds no manifest. Several roots without a `cwd` give no single answer, so
  // none is guessed.
  const roots = Array.isArray(eventObject.workspace_roots) ? eventObject.workspace_roots : [];
  const cwd = firstString(
    typeof eventObject.cwd === 'string' ? eventObject.cwd : undefined,
    roots.length === 1 && typeof roots[0] === 'string' ? roots[0] : undefined,
    typeof ctxObject.cwd === 'string' ? ctxObject.cwd : undefined,
    process.cwd(),
  );

  return {
    hook_event_name: CURSOR_TO_CANONICAL_EVENT[cursorEventName] ?? cursorEventName,
    cursor_event_name: cursorEventName,
    session_id: eventObject.session_id ?? eventObject.sessionId ?? ctxObject.sessionId,
    cwd,
    // A background agent is explicit. Absence of the flag says nothing about CLI -p.
    ...(cursorEventName === 'sessionStart' && eventObject.is_background_agent === true
      ? { headless_start: true } : {}),
    reason: eventObject.reason,
    tool_name: toolName,
    tool_input: toolInput,
    tool_call_id: eventObject.tool_call_id ?? eventObject.toolCallId,
    tool_response: eventObject.tool_response ?? eventObject.result ?? eventObject.output,
    is_error: eventObject.is_error ?? eventObject.isError,
    timestamp: eventObject.timestamp ?? new Date().toISOString(),
  };
}

/**
 * The LAUNCH dir of a Cursor event, handed to the hooks as `CURSOR_PROJECT_DIR`.
 * It differs from the payload `cwd` on purpose: the event `cwd` follows the
 * agent (a shell call may run in `<repo>/sub`), while `resolveSessionRoot()` in
 * `platform.mjs` clamps the session root to the launch dir whenever that dir
 * lies inside the repo. Handing it the event `cwd` would shrink the root to a
 * subdirectory that holds no scope manifest.
 *
 * Order:
 *  1. the workspace root that contains the event `cwd` (the deepest, if roots nest);
 *  2. the single workspace root — when the event has no `cwd`, or it contains it;
 *  3. `ctx.cwd` (the CLI passes an inherited `CURSOR_PROJECT_DIR` there, else its
 *     process cwd) — when the event has no `cwd`, or `ctx.cwd` contains it;
 *  4. `''`: no launch dir is known, so none is claimed and an inherited
 *     `CURSOR_PROJECT_DIR` stays as it is. Rungs 2 and 3 are skipped for a dir
 *     that does not contain the event `cwd`: for an event `cwd` outside any
 *     repo, `resolveSessionRoot()` would take that dir as the session root.
 *
 * Containment compares real paths (a symlinked spelling such as macOS `/tmp`
 * vs `/private/tmp` is the same dir); a path that does not exist is compared
 * as resolved.
 *
 * @param {Record<string, unknown>} [event]
 * @param {Record<string, unknown>} [ctx]
 * @returns {string}
 */
export function resolveCursorLaunchDir(event = {}, ctx = {}) {
  const eventObject = objectOrEmpty(event);
  const ctxObject = objectOrEmpty(ctx);
  const roots = (Array.isArray(eventObject.workspace_roots) ? eventObject.workspace_roots : [])
    .filter((root) => typeof root === 'string' && root.length > 0);
  const canonical = (dir) => {
    try { return realpathSync.native(dir); } catch { return path.resolve(dir); }
  };
  const eventCwd = typeof eventObject.cwd === 'string' && eventObject.cwd.length > 0
    ? canonical(eventObject.cwd)
    : '';
  const contains = (dir) => {
    const rel = path.relative(canonical(dir), eventCwd);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  };
  if (eventCwd) {
    let best = '';
    let bestDepth = -1;
    for (const root of roots) {
      const depth = canonical(root).length;
      if (contains(root) && depth > bestDepth) {
        best = path.resolve(root);
        bestDepth = depth;
      }
    }
    if (best) return best;
  }
  if (roots.length === 1 && (!eventCwd || contains(roots[0]))) return path.resolve(roots[0]);
  const ctxCwd = typeof ctxObject.cwd === 'string' ? ctxObject.cwd : '';
  if (ctxCwd && (!eventCwd || contains(ctxCwd))) return ctxCwd;
  return '';
}

/**
 * @param {string} pluginRoot
 * @returns {Record<string, unknown>}
 */
export function loadCursorHookManifest(pluginRoot = resolvePluginRoot()) {
  const manifestPath = path.join(pluginRoot, 'hooks', 'hooks-cursor.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Cursor hook manifest not found at ${manifestPath}`);
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

/**
 * @param {string} cursorEventName
 * @param {Record<string, unknown>} event
 * @param {string|undefined} canonicalToolName
 * @returns {string[]}
 */
function matcherTargets(cursorEventName, event, canonicalToolName) {
  const rawToolName = firstString(
    typeof event.tool_name === 'string' ? event.tool_name : undefined,
    typeof event.toolName === 'string' ? event.toolName : undefined,
    typeof event.tool_type === 'string' ? event.tool_type : undefined,
  );
  return [
    cursorEventName,
    typeof event.reason === 'string' ? event.reason : '',
    rawToolName ?? '',
    canonicalToolName ?? '',
    cursorEventName === 'beforeShellExecution' || cursorEventName === 'afterShellExecution' ? 'bash' : '',
    cursorEventName === 'beforeShellExecution' || cursorEventName === 'afterShellExecution' ? 'shell' : '',
  ].map((v) => v.toLowerCase());
}

/**
 * @param {Record<string, unknown>} manifest
 * @param {string} cursorEventName
 * @param {Record<string, unknown>} [event]
 * @returns {Array<Record<string, unknown>>}
 */
export function selectCursorHooks(manifest, cursorEventName, event = {}) {
  const hooksByEvent = objectOrEmpty(manifest.hooks);
  const entry = hooksByEvent[cursorEventName];
  const eventObject = objectOrEmpty(event);
  const canonicalToolName = inferCursorToolName(cursorEventName, eventObject);
  const targets = matcherTargets(cursorEventName, eventObject, canonicalToolName);
  const selected = [];

  if (entry && !Array.isArray(entry) && typeof objectOrEmpty(entry).script === 'string') {
    const script = objectOrEmpty(entry).script;
    selected.push({
      type: 'command',
      command: `sh "$CURSOR_PLUGIN_ROOT/hooks/run-node.sh" "$CURSOR_PLUGIN_ROOT/${script}"`,
    });
    return selected;
  }

  const matchers = Array.isArray(entry) ? entry : [];
  for (const matcherConfig of matchers) {
    const config = objectOrEmpty(matcherConfig);
    const matcher = typeof config.matcher === 'string' ? config.matcher : '';
    if (!matcherMatches(matcher, targets)) continue;
    const hooks = Array.isArray(config.hooks) ? config.hooks : [];
    for (const hook of hooks) {
      selected.push(objectOrEmpty(hook));
    }
  }

  return selected;
}

/**
 * @param {Record<string, unknown>} hook
 * @param {Record<string, unknown>} payload
 * @param {{ pluginRoot: string, cwd?: string, projectDir?: string, env?: NodeJS.ProcessEnv, nativeHost?: Parameters<typeof import('./pi-hook-bridge.mjs').hookShellLaunch>[1] }} options
 *   `projectDir` is the launch dir (see resolveCursorLaunchDir); `''` leaves
 *   `CURSOR_PROJECT_DIR` as inherited, omitted lets the payload `cwd` stand in.
 * @returns {{ command: string, status: number|null, stdout: string, stderr: string, blocked: boolean, reason: string|null }}
 */
export function runCursorHookCommand(hook, payload, options) {
  const command = typeof hook.command === 'string' ? hook.command : '';
  if (!command) {
    return { command, status: 0, stdout: '', stderr: '', blocked: false, reason: null };
  }

  const timeoutSeconds = Number.isFinite(hook.timeout) ? Number(hook.timeout) : 5;
  const cwd = options.cwd || (typeof payload.cwd === 'string' ? payload.cwd : process.cwd());
  const env = {
    ...process.env,
    ...options.env,
  };
  delete env.CLAUDE_PLUGIN_ROOT;
  delete env.CODEX_PLUGIN_ROOT;
  delete env.PI_PLUGIN_ROOT;
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CODEX_PROJECT_DIR;
  delete env.PI_PROJECT_DIR;
  env.CURSOR_PLUGIN_ROOT = options.pluginRoot;
  env.CURSOR_RULES_DIR = options.pluginRoot;
  env.PLUGIN_ROOT = options.pluginRoot;
  env.SO_PLATFORM = 'cursor';
  const projectDir = options.projectDir ?? (typeof payload.cwd === 'string' ? payload.cwd : '');
  if (projectDir) env.CURSOR_PROJECT_DIR = projectDir;

  // `hook.command` is a shell line from the repo-committed hooks.json, so a
  // shell is the intended interpreter — the same commit-gated trust class as
  // the `*-command` keys run by scripts/lib/quality-gate.mjs (see
  // .claude/rules/security.md § Session Config Command Trust). Nothing here
  // interpolates user or payload input into the command string; the payload
  // travels on stdin.
  // spawnHookShell: /bin/sh on Unix, Git Bash on Windows (#1743).
  const result = spawnHookShell(command, {
    cwd,
    env,
    input: JSON.stringify(payload) + '\n',
    encoding: 'utf8',
    timeout: timeoutSeconds * 1000,
  }, options.nativeHost);

  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const decision = readHookDecision(stdout);
  const isPreToolUse = payload.hook_event_name === 'PreToolUse';
  const infraFailure = Boolean(result.error) ||
    result.status === null ||
    (result.status !== 0 && result.status !== 2) ||
    decision.malformed;
  const blocked = result.status === 2 ||
    decision.deny ||
    (isPreToolUse && infraFailure);

  let reason = decision.reason;
  if (reason === null && blocked) {
    reason = result.error?.message
      || (decision.malformed
        ? `Hook stdout is not a parseable decision envelope (possible truncated output) — failing closed: ${command}`
        : '')
      || stdout.trim()
      || stderr.trim()
      || `Hook command blocked: ${command}`;
  }

  return {
    command,
    status: result.status,
    stdout,
    stderr,
    blocked,
    reason,
  };
}

/**
 * @param {string} cursorEventName
 * @param {Record<string, unknown>} [event]
 * @param {Record<string, unknown>} [ctx]
 * @param {{ pluginRoot?: string, manifest?: Record<string, unknown>, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<{ block: boolean, reason: string|null, payload: Record<string, unknown>, results: Array<object> }>}
 */
export async function runCursorHookEvent(cursorEventName, event = {}, ctx = {}, options = {}) {
  const pluginRoot = options.pluginRoot ?? resolvePluginRoot();
  const manifest = options.manifest ?? loadCursorHookManifest(pluginRoot);
  const payload = normalizeCursorHookPayload(cursorEventName, event, ctx);
  const hooks = selectCursorHooks(manifest, cursorEventName, event);
  const projectDir = resolveCursorLaunchDir(event, ctx);
  const results = [];

  for (const hook of hooks) {
    const result = runCursorHookCommand(hook, payload, {
      pluginRoot,
      cwd: typeof payload.cwd === 'string' ? payload.cwd : process.cwd(),
      projectDir,
      env: options.env,
    });
    results.push(result);
    if (result.blocked) {
      return {
        block: true,
        reason: result.reason,
        payload,
        results,
      };
    }
  }

  return {
    block: false,
    reason: null,
    payload,
    results,
  };
}

/**
 * NAMED CEILING (BV-004): the forwarded hint text is cut at this many
 * characters. Sized at twice `MAX_CONTEXT_CHARS` (1500) of
 * `hooks/post-bash-write-verify.mjs`, the largest single hint producer, so two
 * full hints pass whole. Revisit trigger: a hook whose hint is load-bearing past
 * the cut, or a Cursor-side limit measured lower than this.
 */
const MAX_CURSOR_HINT_CHARS = 3_000;

/**
 * The three post-hoc events whose output carries `additional_context`.
 * `afterShellExecution` is where `hooks/hooks-cursor.json` wires
 * `post-bash-write-verify.mjs`, the SEC-008 hint producer (#2075 N1).
 */
const POST_HOC_CONTEXT_EVENTS = Object.freeze(['afterFileEdit', 'afterShellExecution', 'postToolUse']);

/**
 * Collect the hint text of every hook result: the top-level `systemMessage`
 * and `hookSpecificOutput.additionalContext` of each JSON line on its stdout
 * (the Claude Code PostToolUse shape, e.g. `emitMessages` in
 * `hooks/post-bash-write-verify.mjs`). De-duplicated in first-seen order,
 * joined with a newline, bounded by `MAX_CURSOR_HINT_CHARS`.
 *
 * @param {Array<{ status?: number|null, stdout?: unknown }>|undefined} results
 * @param {{ modelOnly?: boolean }} [options] Keep the operator banner out of the model's startup context.
 * @returns {string}
 */
function collectCursorHints(results, { modelOnly = false } = {}) {
  /** @type {string[]} */
  const hints = [];
  const add = (value) => {
    if (typeof value !== 'string') return;
    const text = value.trim();
    if (text && !hints.includes(text)) hints.push(text);
  };
  for (const result of Array.isArray(results) ? results : []) {
    if (modelOnly && result?.status !== undefined && result.status !== 0) continue;
    const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
    for (const line of stdout.split('\n')) {
      if (!line.trim().startsWith('{')) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const out = objectOrEmpty(parsed);
      if (!modelOnly) add(out.systemMessage);
      add(objectOrEmpty(out.hookSpecificOutput).additionalContext);
    }
  }
  const joined = hints.join('\n');
  return joined.length > MAX_CURSOR_HINT_CHARS ? `${joined.slice(0, MAX_CURSOR_HINT_CHARS - 1)}…` : joined;
}

/**
 * Map a bridge result onto Cursor's hook stdout contract.
 *
 * sessionStart forwards only the hook's model-facing additionalContext
 * (#2075). Cursor documents additional_context for sessionStart and postToolUse.
 * Observing a bridge response does not prove delivery in every Cursor client.
 * Keep post-hoc warnings on their existing paths (#1799, #2075 N1).
 *
 * @param {string} cursorEventName
 * @param {{ block: boolean, reason: string|null, results?: Array<{ status?: number|null, stdout?: unknown }> }} result
 * @returns {Record<string, unknown>}
 */
export function toCursorHookOutput(cursorEventName, result) {
  const blocking = CURSOR_BLOCKING_EVENTS.includes(cursorEventName);
  if (result.block && blocking) {
    const reason = result.reason || 'Blocked by Session Orchestrator';
    return {
      permission: 'deny',
      user_message: reason,
      agent_message: reason,
    };
  }
  if (result.block && POST_HOC_CONTEXT_EVENTS.includes(cursorEventName)) {
    return {
      additional_context: result.reason || 'Session Orchestrator post-hoc warning',
    };
  }
  if (blocking) {
    // A non-blocking gating event still carries its hooks' warnings (emitWarn,
    // the `relaxed` profile's demoted block); a bare allow dropped them. The repo
    // documents no allow-specific Cursor response schema — `user_message` is the
    // field this bridge already sends on deny (header: Cursor reads
    // `{ permission, user_message, agent_message }`). That Cursor SHOWS it on an
    // allow is unmeasured; revisit when a live Cursor probe confirms or refutes it.
    const hints = collectCursorHints(result.results);
    return hints ? { permission: 'allow', user_message: hints } : { permission: 'allow' };
  }
  const startup = cursorEventName === 'sessionStart';
  if (startup && result.block) return {};
  if (startup || POST_HOC_CONTEXT_EVENTS.includes(cursorEventName)) {
    const hints = collectCursorHints(result.results, { modelOnly: startup });
    if (hints) return { additional_context: hints };
  }
  return {};
}

function readStdinSync() {
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/**
 * The answer for an event the bridge could not evaluate (plugin root, manifest,
 * payload or hook run failed). A gating event is denied with the reason, as
 * SECURITY.md requires of the guards; every other event gets the neutral `{}`,
 * since a post-hoc event has nothing left to stop.
 *
 * @param {string} cursorEventName
 * @param {string} reason
 * @returns {Record<string, unknown>}
 */
export function cursorFailureOutput(cursorEventName, reason) {
  if (CURSOR_BLOCKING_EVENTS.includes(cursorEventName)) {
    return { permission: 'deny', user_message: reason, agent_message: reason };
  }
  return {};
}

/**
 * The hook process cwd stand-in: Cursor's stated project dir when it set one,
 * else the process cwd. Used only when the event carries neither `cwd` nor a
 * single workspace root (see normalizeCursorHookPayload and
 * resolveCursorLaunchDir).
 *
 * @returns {string}
 */
function fallbackCwd() {
  return (process.env.CURSOR_PROJECT_DIR || '').trim() || process.cwd();
}

// Events whose hooks only keep records, count repeats or give quality hints. The
// plugin leaves them to a per-project install, or each would be recorded twice.
// A repository writes its own hooks.json, so nothing that protects may be here:
// afterShellExecution warns about secrets and writes outside the wave scope, and
// postToolUseFailure belongs to the issue budget, which beforeShellExecution charges on both paths.
const PROJECT_OBSERVERS = new Set([
  'sessionStart', 'sessionEnd', 'postToolUse', 'afterFileEdit', 'stop', 'subagentStart', 'subagentStop',
]);

/** The package this module belongs to. The plugin path never takes it from the environment, which a project hook can set. */
const OWN_PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Does the per-project install record this event? Only when the files it starts
 * exist: a checked-in hooks.json from another machine points nowhere.
 *
 * @param {string} projectDir
 * @param {string} eventName
 */
async function projectHandlesObserver(projectDir, eventName) {
  if (!PROJECT_OBSERVERS.has(eventName)) return false;
  try {
    const file = path.join(projectDir, '.cursor', 'hooks.json');
    if (!statSync(file).isFile()) return false;
    const config = JSON.parse(readFileSync(file, 'utf8'));
    const entries = config?.hooks?.[eventName];
    if (config?.version !== 1 || !Array.isArray(entries)) return false;
    // Load the shell lexer only when there are two hook configurations.
    const { tokenizeCommand } = await import('./command-blocker.mjs');
    const isFile = (name) => statSync(path.resolve(projectDir, name), { throwIfNoEntry: false })?.isFile() === true;
    return entries.some((entry) => {
      if (typeof entry?.command !== 'string') return false;
      // cursor-install quotes absolute paths, the source tree uses relative ones.
      // Check the invocation so a comment or another event cannot suppress this one.
      const words = tokenizeCommand(entry.command).map(({ text }) => text);
      const shim = words[0] === 'sh' && /(?:^|[/\\])run-node\.sh$/.test(words[1]);
      if (!shim && words[0] !== 'node') return false;
      const args = words.slice(shim ? 2 : 1);
      return args.length === 3 && /(?:^|[/\\])cursor-hook-bridge\.mjs$/.test(args[0])
        && args[1] === '--event' && args[2] === eventName
        && isFile(args[0]) && (!shim || isFile(words[1]));
    });
  } catch {
    return false;
  }
}

/**
 * @param {string} eventName
 */
async function main(eventName) {
  // A missing or unmapped event name: the bridge has no handler for it.
  // cursorFailureOutput denies it only when the name is a known gating event
  // (e.g. beforeMCPExecution, listed but unmapped); for any other name it
  // cannot tell whether Cursor gates on it, so it answers the neutral `{}` —
  // never an explicit allow — and says so on stderr. The installer writes only
  // mapped names, so this branch means a hand-edited hooks.json.
  if (!eventName || typeof CURSOR_TO_CANONICAL_EVENT[eventName] !== 'string') {
    const reason = `cursor-hook-bridge: missing or unknown --event ${eventName || '(none)'}`;
    process.stderr.write(`${reason}\n`);
    process.stdout.write(`${JSON.stringify(cursorFailureOutput(eventName, reason))}\n`);
    return;
  }

  const raw = readStdinSync();
  let event;
  try {
    event = raw.trim() ? JSON.parse(raw) : {};
  } catch (err) {
    const reason = `Cursor hook payload is not valid JSON: ${err instanceof Error ? err.message : err}`;
    process.stdout.write(`${JSON.stringify(cursorFailureOutput(eventName, reason))}\n`);
    return;
  }

  const cwd = fallbackCwd();
  const asPlugin = process.argv.includes('--plugin');
  // The same project the event is booked under; the process cwd can be the plugin folder.
  if (asPlugin && await projectHandlesObserver(resolveCursorLaunchDir(event, { cwd }) || cwd, eventName)) {
    process.stdout.write('{}\n');
    return;
  }
  const result = await runCursorHookEvent(eventName, objectOrEmpty(event), { cwd }, asPlugin ? { pluginRoot: OWN_PLUGIN_ROOT } : {});
  process.stdout.write(`${JSON.stringify(toCursorHookOutput(eventName, result))}\n`);
}

const isMain = isMainModule(import.meta.url);
if (isMain) {
  const eventIdx = process.argv.indexOf('--event');
  const eventName = eventIdx >= 0 ? (process.argv[eventIdx + 1] ?? '') : '';
  // Any failure past this point (plugin root, manifest, normalize, hook run)
  // must not turn into a silent allow on a gating event.
  main(eventName).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`cursor-hook-bridge: ${message}\n`);
    const reason = `Session Orchestrator hook bridge failed, so this call is blocked: ${message}`;
    process.stdout.write(`${JSON.stringify(cursorFailureOutput(eventName, reason))}\n`);
  });
}
