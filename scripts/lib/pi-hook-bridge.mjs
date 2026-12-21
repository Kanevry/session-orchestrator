/**
 * pi-hook-bridge.mjs — map Pi extension events onto the existing hook handlers.
 *
 * Pi exposes native extension events such as `tool_call` and `session_start`.
 * The session-orchestrator hooks already speak the Claude/Codex stdin contract:
 * `{ hook_event_name, tool_name, tool_input, ... }`. This bridge keeps that
 * contract stable by normalising Pi payloads before spawning the existing
 * `hooks/*.mjs` commands listed in hooks/hooks-pi.json.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { resolvePluginRoot } from './plugin-root.mjs';
import { UUID_RE } from './session-identity/uuid.mjs';
import { resolveGitBash, spawnSync } from './native-command.mjs';

export const PI_TO_CANONICAL_EVENT = Object.freeze({
  session_start: 'SessionStart',
  session_shutdown: 'SessionEnd',
  tool_call: 'PreToolUse',
  tool_result: 'PostToolUse',
  agent_end: 'Stop',
});

const TOOL_NAME_MAP = Object.freeze({
  bash: 'Bash',
  edit: 'Edit',
  write: 'Write',
  multiedit: 'MultiEdit',
  multi_edit: 'MultiEdit',
  read: 'Read',
  grep: 'Grep',
  find: 'Find',
  ls: 'LS',
});

/**
 * @param {string|undefined} toolName
 * @returns {string|undefined}
 */
export function mapPiToolName(toolName) {
  if (typeof toolName !== 'string' || toolName.length === 0) return undefined;
  const key = toolName.toLowerCase();
  return TOOL_NAME_MAP[key] ?? toolName;
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * Pi built-in tools use their native argument names (`path`, `oldText`,
 * `newText`). Existing Session Orchestrator hooks expect the Claude/Codex
 * shape (`file_path`, `old_string`, `new_string`). Normalize only by adding
 * canonical aliases; keep the original Pi fields intact for diagnostics.
 *
 * @param {string|undefined} toolName
 * @param {Record<string, unknown>} input
 * @returns {{ toolName: string|undefined, toolInput: Record<string, unknown> }}
 */
function normalizePiToolInput(toolName, input) {
  const next = { ...input };
  const lowerToolName = typeof toolName === 'string' ? toolName.toLowerCase() : '';

  if (typeof next.file_path !== 'string' && typeof next.path === 'string') {
    next.file_path = next.path;
  }

  if (lowerToolName === 'write') {
    return { toolName: 'Write', toolInput: next };
  }

  if (lowerToolName === 'edit') {
    if (Array.isArray(next.edits)) {
      const edits = next.edits.map((edit) => {
        const e = objectOrEmpty(edit);
        return {
          ...e,
          old_string: typeof e.old_string === 'string' ? e.old_string : e.oldText,
          new_string: typeof e.new_string === 'string' ? e.new_string : e.newText,
        };
      });
      next.edits = edits;
      if (edits.length === 1) {
        next.old_string = next.old_string ?? edits[0].old_string;
        next.new_string = next.new_string ?? edits[0].new_string;
        return { toolName: 'Edit', toolInput: next };
      }
      return { toolName: 'MultiEdit', toolInput: next };
    }

    next.old_string = typeof next.old_string === 'string' ? next.old_string : next.oldText;
    next.new_string = typeof next.new_string === 'string' ? next.new_string : next.newText;
    return { toolName: 'Edit', toolInput: next };
  }

  return { toolName: mapPiToolName(toolName), toolInput: next };
}

// A Pi manager identifies the transcript. Read it only on start for local
// correlation, independently of the physical runtime id (#2075).
function managerThreadId(ctx) {
  try {
    const id = ctx.sessionManager?.getSessionId?.();
    return typeof id === 'string' && UUID_RE.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

// Pi's Bash result is a list of content blocks. The output detector reads
// text. Keep images, tool metadata and other tools' data out of this fallback.
function bashResultText(content) {
  if (!Array.isArray(content)) return undefined;
  const text = content.filter(block => block?.type === 'text' && typeof block.text === 'string');
  return text.length ? text.map(block => block.text).join('\n') : undefined;
}

/**
 * Build the hook stdin payload expected by existing session-orchestrator hooks.
 *
 * @param {string} piEventName
 * @param {Record<string, unknown>} [event]
 * @param {Record<string, unknown>} [ctx]
 * @returns {Record<string, unknown>}
 */
export function normalizePiHookPayload(piEventName, event = {}, ctx = {}) {
  const eventObject = objectOrEmpty(event);
  const ctxObject = objectOrEmpty(ctx);
  const rawToolName = eventObject.toolName ?? eventObject.tool_name;
  const mappedToolName = mapPiToolName(typeof rawToolName === 'string' ? rawToolName : undefined);
  const rawToolInput = objectOrEmpty(eventObject.input ?? eventObject.args ?? eventObject.tool_input);
  const { toolName, toolInput } = normalizePiToolInput(
    typeof rawToolName === 'string' ? rawToolName : mappedToolName,
    rawToolInput,
  );
  const cwd = typeof ctxObject.cwd === 'string'
    ? ctxObject.cwd
    : (typeof eventObject.cwd === 'string' ? eventObject.cwd : process.cwd());

  const piThreadId = piEventName === 'session_start' ? managerThreadId(ctxObject) : undefined;

  return {
    hook_event_name: PI_TO_CANONICAL_EVENT[piEventName] ?? piEventName,
    ...(piThreadId ? { pi_thread_id: piThreadId } : {}),
    pi_event_name: piEventName,
    session_id: eventObject.sessionId ?? eventObject.session_id ?? ctxObject.sessionId,
    cwd,
    // Pi's ctx.mode distinguishes one-shot runs. RPC can have an interactive UI.
    ...(piEventName === 'session_start' && (ctxObject.mode === 'print' || ctxObject.mode === 'json')
      ? { headless_start: true } : {}),
    ...(piEventName === 'session_start' && ctxObject.mode === 'tui' && ctxObject.hasUI === true
      && typeof ctxObject.ui?.notify === 'function' ? { pi_tui: true } : {}),
    reason: eventObject.reason,
    tool_name: toolName,
    tool_input: toolInput,
    tool_call_id: eventObject.toolCallId ?? eventObject.tool_call_id,
    tool_response: eventObject.result ?? eventObject.toolResult ?? eventObject.tool_response
      ?? (piEventName === 'tool_result' && toolName === 'Bash' ? bashResultText(eventObject.content) : undefined),
    is_error: eventObject.isError ?? eventObject.is_error,
    timestamp: eventObject.timestamp ?? new Date().toISOString(),
  };
}

/**
 * @param {string} pluginRoot
 * @returns {Record<string, unknown>}
 */
export function loadPiHookManifest(pluginRoot = resolvePluginRoot()) {
  const manifestPath = path.join(pluginRoot, 'hooks', 'hooks-pi.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`Pi hook manifest not found at ${manifestPath}`);
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8'));
}

/**
 * @param {string} matcher
 * @param {string[]} targets
 * @returns {boolean}
 */
export function matcherMatches(matcher, targets) {
  if (!matcher || matcher === '*') return true;
  const normalizedTargets = targets.filter(Boolean).map((t) => t.toLowerCase());
  const alternatives = matcher.split('|').map((p) => p.trim().toLowerCase()).filter(Boolean);
  return alternatives.some((part) => normalizedTargets.includes(part));
}

/**
 * @param {string} piEventName
 * @param {Record<string, unknown>} event
 * @returns {string[]}
 */
function matcherTargets(piEventName, event) {
  const rawToolName = event.toolName ?? event.tool_name;
  const canonicalToolName = mapPiToolName(typeof rawToolName === 'string' ? rawToolName : undefined);
  const reason = typeof event.reason === 'string' ? event.reason : '';
  return [
    piEventName,
    reason,
    typeof rawToolName === 'string' ? rawToolName : '',
    canonicalToolName ?? '',
  ].map((v) => v.toLowerCase());
}

/**
 * @param {Record<string, unknown>} manifest
 * @param {string} piEventName
 * @param {Record<string, unknown>} [event]
 * @returns {Array<Record<string, unknown>>}
 */
export function selectPiHooks(manifest, piEventName, event = {}) {
  const hooksByEvent = objectOrEmpty(manifest.hooks);
  const matchers = Array.isArray(hooksByEvent[piEventName]) ? hooksByEvent[piEventName] : [];
  const targets = matcherTargets(piEventName, objectOrEmpty(event));
  const selected = [];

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
 * Substrings that identify a line as an *attempted* decision envelope even when
 * it no longer parses — the tell-tale of a truncated `emitDeny` payload.
 */
const DECISION_MARKERS = Object.freeze(['permissionDecision', 'hookSpecificOutput']);

/**
 * Decide whether an unparseable stdout line is corrupt hook PROTOCOL output
 * (fail closed) or merely human-facing chatter (fail open).
 *
 * The discriminator is deliberately narrow. "stdout is non-empty but nothing
 * parsed ⇒ block" — the obvious fail-closed rule — would turn every third-party
 * hook that prints a progress line or a debug trace into a permanent blocker,
 * because the Pi bridge spawns whatever the manifest points at. A line that
 * OPENS A JSON OBJECT, or that name-drops a decision field, is by contrast
 * malformed by its own protocol's standard; no legitimate log line looks like
 * that.
 *
 * `[` is deliberately NOT an opener here even though it opens a JSON array: a
 * decision envelope is always an object, so an array line can never be a
 * truncated one — while `[####----] 50%` is a perfectly ordinary progress bar.
 * Treating `[` as protocol output blocked that hook in an earlier cut of this
 * function; `tests/lib/pi-hook-bridge.test.mjs` pins the carve-out.
 *
 * @param {string} line  Trimmed, non-empty stdout line that failed JSON.parse.
 * @returns {boolean}
 */
function looksLikeBrokenEnvelope(line) {
  if (line.startsWith('{')) return true;
  return DECISION_MARKERS.some((marker) => line.includes(marker));
}

/**
 * Pull `{decision, reason}` out of ONE parsed envelope, accepting both
 * generations of the deny protocol.
 *
 * @param {unknown} parsed
 * @returns {{ decision: string|null, reason: string|null }}
 */
function decisionFromEnvelope(parsed) {
  const envelope = objectOrEmpty(parsed);
  const hookSpecific = objectOrEmpty(envelope.hookSpecificOutput);

  const decision = typeof hookSpecific.permissionDecision === 'string'
    ? hookSpecific.permissionDecision
    : (typeof envelope.permissionDecision === 'string' ? envelope.permissionDecision : null);

  const reason = typeof hookSpecific.permissionDecisionReason === 'string'
    ? hookSpecific.permissionDecisionReason
    : (typeof envelope.reason === 'string' ? envelope.reason : null);

  return { decision, reason };
}

/**
 * Extract the permission decision + reason from a hook's stdout, accepting BOTH
 * generations of the deny protocol.
 *
 * - **Current** (`scripts/lib/io.mjs#emitDeny`, exit 0):
 *   `{ hookSpecificOutput: { hookEventName, permissionDecision, permissionDecisionReason } }`
 * - **Legacy** (pre-#906 in-repo hooks, and third-party hooks outside this repo
 *   that still emit the deprecated flat shape): `{ permissionDecision, reason }`
 *
 * Legacy support is NOT optional: the bridge spawns whatever commands the Pi
 * manifest points at, including hooks this repo does not own. Dropping the flat
 * form would silently stop honouring their denies.
 *
 * Reading the reason out of the envelope also avoids the failure mode where the
 * caller falls through to `stdout.trim()` and surfaces the raw JSON string as
 * the human-readable block reason.
 *
 * ## Why this reads raw stdout, and why the FIRST envelope wins
 *
 * Since #906 every in-repo PreToolUse hook denies with **exit 0** plus this
 * envelope, so on the Pi lane `status === 2` no longer fires and the stdout read
 * is the ONLY surviving block signal. Two ways the previous last-parseable-line
 * scan dropped that signal:
 *
 * 1. **Anything printed after the envelope shadowed it.** `emitSystemMessage`,
 *    or any third-party hook's trailing JSON, became "the" decision line and the
 *    deny read as "no decision" ⇒ allow. Scanning forward and keeping the first
 *    line that actually carries a `permissionDecision` removes that shadowing:
 *    non-decision JSON lines are now skipped rather than mistaken for a verdict.
 * 2. **A truncated envelope parsed as nothing at all** ⇒ allow. `malformed`
 *    reports that case up to {@link runPiHookCommand}, which fails closed for
 *    PreToolUse. It stays set even when a later line does carry a decision:
 *    garbage interleaved with a verdict is a protocol violation, and a mangled
 *    line is exactly as likely to have been a deny as an allow.
 *
 * @param {unknown} input  Raw hook stdout (preferred), or an already-parsed
 *        envelope object. Non-string input skips the line scan and can never
 *        report `malformed`.
 * @returns {{ decision: string|null, reason: string|null, deny: boolean, malformed: boolean }}
 */
export function readHookDecision(input) {
  if (typeof input !== 'string') {
    const { decision, reason } = decisionFromEnvelope(input);
    return { decision, reason, deny: decision === 'deny', malformed: false };
  }

  let found = null;
  let malformed = false;

  for (const rawLine of input.split('\n')) {
    const line = rawLine.trim();
    if (line === '') continue;

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      if (looksLikeBrokenEnvelope(line)) malformed = true;
      continue;
    }

    if (found !== null) continue;
    const candidate = decisionFromEnvelope(parsed);
    if (candidate.decision !== null) found = candidate;
  }

  const decision = found?.decision ?? null;
  return {
    decision,
    reason: found?.reason ?? null,
    deny: decision === 'deny',
    malformed,
  };
}

/**
 * How a hook's shell line from a committed hooks manifest is launched. Unix
 * keeps Node's `shell: true` (/bin/sh). Windows runs it through Git Bash as
 * `bash -c <line>`: `shell: true` there is cmd.exe, which runs neither `sh`
 * nor `"$PI_PLUGIN_ROOT/…"` expansions (#1743). No Git Bash throws (code
 * ENOENT), never falls back to cmd.exe or the WSL launcher.
 * @param {string} command
 * @param {{platform?: string, env?: NodeJS.ProcessEnv, exists?: (file: string) => boolean, cwd?: string}} [nativeHost] Host overrides for platform regression tests.
 * @returns {{ file: string, args: string[], shell: boolean }}
 */
export function hookShellLaunch(command, nativeHost = {}) {
  const platform = nativeHost.platform ?? process.platform;
  if (platform !== 'win32') return { file: command, args: [], shell: true };
  return { file: resolveGitBash({ ...nativeHost, platform }), args: ['-c', command], shell: false };
}

/**
 * spawnSync a hook's shell line per `hookShellLaunch`. A launch that cannot be
 * resolved returns a spawnSync-shaped result carrying the error, so callers
 * treat it as an infrastructure failure (PreToolUse fails closed).
 * @param {string} command
 * @param {import('node:child_process').SpawnSyncOptions} spawnOptions
 * @param {Parameters<typeof hookShellLaunch>[1]} [nativeHost]
 */
export function spawnHookShell(command, spawnOptions, nativeHost = {}) {
  let launch;
  try {
    launch = hookShellLaunch(command, { cwd: spawnOptions.cwd, env: spawnOptions.env, ...nativeHost });
  } catch (error) {
    return { error, status: null, stdout: '', stderr: '' };
  }
  if (launch.shell) {
    // The one shell spawn for hook lines (Cursor and Pi): kept literal so the
    // semgrep rule unsafe-shell-spawn still sees it (#1743 review). The line
    // comes from a committed hooks manifest; the payload travels on stdin.
    // nosemgrep: unsafe-shell-spawn
    return spawnSync(command, { ...spawnOptions, shell: true });
  }
  return spawnSync(launch.file, launch.args, spawnOptions);
}

/**
 * @param {Record<string, unknown>} hook
 * @param {Record<string, unknown>} payload
 * @param {{ pluginRoot: string, cwd?: string, env?: NodeJS.ProcessEnv, nativeHost?: Parameters<typeof hookShellLaunch>[1] }} options
 * @returns {{ command: string, status: number|null, stdout: string, stderr: string, blocked: boolean, reason: string|null }}
 */
export function runPiHookCommand(hook, payload, options) {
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
  delete env.CURSOR_RULES_DIR;
  delete env.CLAUDE_PROJECT_DIR;
  delete env.CODEX_PROJECT_DIR;
  delete env.CURSOR_PROJECT_DIR;
  env.PI_PLUGIN_ROOT = options.pluginRoot;
  env.PLUGIN_ROOT = options.pluginRoot;
  env.SO_PLATFORM = 'pi';
  if (typeof payload.cwd === 'string') env.PI_PROJECT_DIR = payload.cwd;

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
  // Since #906 in-repo hooks deny with exit 0, so `status` alone carries no block
  // signal any more and `decision` is load-bearing on its own. `decision.malformed`
  // is therefore counted as an infrastructure failure: a hook whose decision
  // channel is corrupt has told us nothing, and for a PreToolUse guard "nothing"
  // must not read as "allow".
  const infraFailure = Boolean(result.error) ||
    result.status === null ||
    (result.status !== 0 && result.status !== 2) ||
    decision.malformed;
  // `status === 2` stays: legacy/third-party hooks still signal a block that way.
  // `decision.deny` covers both the current exit-0 envelope and the legacy flat form.
  const blocked = result.status === 2 ||
    decision.deny ||
    (isPreToolUse && infraFailure);

  let reason = decision.reason;
  if (reason === null && blocked) {
    // Prefer a diagnosis over echoing the corrupt payload: `stdout.trim()` on a
    // truncated envelope would surface the whole mangled JSON blob as the
    // operator-facing block reason.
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
 * Collect the operator warnings of the NON-blocking hook results: the top-level
 * `systemMessage` of each JSON line on stdout — the only carrier of
 * `scripts/lib/io.mjs#emitWarn` (exit 0, no `permissionDecision`), and the
 * channel the `relaxed` hook profile uses for a demoted block. A blocked
 * result is skipped: its text already travels as the block `reason`.
 * De-duplicated in first-seen order.
 *
 * @param {Array<{ stdout?: unknown, blocked?: boolean }>} results
 * @returns {string[]}
 */
export function collectPiWarnings(results) {
  /** @type {string[]} */
  const warnings = [];
  for (const result of Array.isArray(results) ? results : []) {
    if (result?.blocked) continue;
    const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
    for (const line of stdout.split('\n')) {
      if (!line.trim().startsWith('{')) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const message = objectOrEmpty(parsed).systemMessage;
      const text = typeof message === 'string' ? message.trim() : '';
      if (text && !warnings.includes(text)) warnings.push(text);
    }
  }
  return warnings;
}

/**
 * Show hook warnings to the Pi user. With a UI (`ctx.hasUI`, TUI and RPC mode)
 * each one goes through `ctx.ui.notify(text, "warning")`, Pi's fire-and-forget
 * notice; without one (print `-p` and JSON mode) it goes to stderr, prefixed
 * `[session-orchestrator]`, so stdout keeps only Pi's own output. API source:
 * upstream pi-mono `packages/coding-agent/docs/extensions.md` § ctx.hasUI and
 * § ctx.ui (main branch, read 2026-11-14) — not exercised against a running Pi
 * here (no `pi` binary on the verifying host).
 *
 * Severity: a text with a line that starts with a guard marker (`⚠` from
 * `io.mjs#emitWarn`, `⛔`, `🚨`) is a "warning"; anything else — e.g. the
 * SessionStart host/peer banner, which this channel now also carries — is
 * "info".
 *
 * Never throws: a failing notify or stderr write is swallowed (one best-effort
 * stderr line), so delivering a warning can never cost the caller its
 * decision.
 *
 * @param {string[]} warnings
 * @param {Record<string, unknown>} [ctx]  the Pi ExtensionContext
 * @param {{ write: (text: string) => unknown }} [stderr]
 * @returns {'notify'|'stderr'|'none'|'failed'}  the channel used (test seam)
 */
export function deliverPiWarnings(warnings, ctx = {}, stderr = process.stderr) {
  const tellFailure = (err) => {
    try {
      stderr.write(`[session-orchestrator] hook warning could not be shown: ${err instanceof Error ? err.message : String(err)}\n`);
    } catch { /* stderr itself is gone; nothing left to tell */ }
  };
  try {
    if (!Array.isArray(warnings) || warnings.length === 0) return 'none';
    const ui = objectOrEmpty(objectOrEmpty(ctx).ui);
    const viaNotify = objectOrEmpty(ctx).hasUI === true && typeof ui.notify === 'function';
    // Each item on its own: one bad text or one throwing notify must not drop
    // the warnings after it.
    let delivered = 0;
    for (const text of warnings) {
      try {
        if (viaNotify) ui.notify(text, piNoticeLevel(text));
        else stderr.write(`[session-orchestrator] ${text}\n`);
        delivered += 1;
      } catch (err) {
        tellFailure(err);
      }
    }
    if (delivered === 0) return 'failed';
    return viaNotify ? 'notify' : 'stderr';
  } catch (err) {
    tellFailure(err);
    return 'failed';
  }
}

/**
 * @param {string} text
 * @returns {'warning'|'info'}
 */
function piNoticeLevel(text) {
  return /^\s*(?:⚠|⛔|🚨)/mu.test(text) ? 'warning' : 'info';
}

// Pi 1.10 creates a new context per event. Its manager OBJECT stays with the
// runtime, while getSessionId() names a transcript other processes may open.
const piRuns = new WeakMap();

function piRuntime(ctx) {
  try {
    return objectOrEmpty(ctx?.sessionManager ?? ctx);
  } catch {
    return objectOrEmpty(ctx);
  }
}

export function notePiAgentStart(ctx) {
  const run = piRuns.get(piRuntime(ctx));
  if (run) run.active = true;
}

/**
 * Run all hooks configured for one Pi event. For `tool_call`, a blocking hook
 * returns a Pi-compatible `{ block, reason }` response to the extension.
 * `warnings` carries the non-blocking `systemMessage` texts
 * ({@link collectPiWarnings}); before it existed the bridge dropped them, so a
 * warn-only guard was invisible on Pi.
 *
 * @param {string} piEventName
 * @param {Record<string, unknown>} [event]
 * @param {Record<string, unknown>} [ctx]
 * @param {{ pluginRoot?: string, manifest?: Record<string, unknown>, env?: NodeJS.ProcessEnv }} [options]
 * @returns {Promise<{ block: boolean, reason: string|null, warnings: string[], payload: Record<string, unknown>, results: Array<object> }>}
 */
export async function runPiHookEvent(piEventName, event = {}, ctx = {}, options = {}) {
  const pluginRoot = options.pluginRoot ?? resolvePluginRoot();
  const manifest = options.manifest ?? loadPiHookManifest(pluginRoot);
  const payload = normalizePiHookPayload(piEventName, event, ctx);
  const hooks = selectPiHooks(manifest, piEventName, event);
  const results = [];
  const runtime = piRuntime(ctx);
  let run = piRuns.get(runtime);
  // A repeated start must not orphan the first lock. An unpaired shutdown
  // must not fall back to another process's current-session.json.
  if ((piEventName === 'session_start' && run) || (piEventName === 'session_shutdown' && !run)) {
    return { block: false, reason: null, warnings: [], payload, results };
  }
  if (piEventName === 'session_start' && hooks.length > 0) {
    run = { id: randomUUID(), active: false };
    piRuns.set(runtime, run);
  }
  if (run) {
    payload.session_id = run.id;
    if (piEventName === 'session_shutdown') {
      piRuns.delete(runtime);
      if (!run.active) payload.pi_open_only = true;
    } else if (piEventName !== 'session_start') {
      run.active = true;
    }
  }

  for (const hook of hooks) {
    const result = runPiHookCommand(hook, payload, {
      pluginRoot,
      cwd: typeof payload.cwd === 'string' ? payload.cwd : process.cwd(),
      env: options.env,
    });
    results.push(result);
    if (result.blocked) {
      return {
        block: true,
        reason: result.reason,
        warnings: collectPiWarnings(results),
        payload,
        results,
      };
    }
  }

  return {
    block: false,
    reason: null,
    warnings: collectPiWarnings(results),
    payload,
    results,
  };
}
