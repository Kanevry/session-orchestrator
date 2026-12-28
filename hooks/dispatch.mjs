/**
 * dispatch.mjs — runs every check of one hook event in ONE process (#2092).
 *
 * `hooks/hooks.json` starts `dispatch.mjs <route>`; {@link ROUTES} names the
 * checks. Every other harness manifest still starts the hook files one by one,
 * so a check stays an ordinary hook file with an exported `runHook()`.
 *
 * Each check gets its own world: a fresh `process.stdin` with the raw payload,
 * captured stdout and stderr, and a `process.exit` that ends the check instead
 * of the process. The FIRST result counts; whatever a `catch` or `finally`
 * still writes or decides after it is dropped, as if the process were gone.
 *
 * Checks run one after the other and all of them run, also after a deny, as
 * they did as separate processes. A guard that does not load, crashes, exits
 * with anything but 0 or 2, or passes its time limit denies the call.
 *
 * NAMED CEILING (BV-004): one thread. A check stuck in synchronous code holds
 * up all checks after it and its own time limit cannot fire; then only the
 * harness limit in `hooks.json` ends the run (`onFailure: block` on the guard
 * routes). `process.abort()` or a native crash takes every check down.
 * REVISIT TRIGGER: a hook run that hits the harness limit.
 *
 * Static imports stay minimal on purpose: `io.mjs` may be the broken module the
 * guards survive through their HEAD fallback and that the import probe reports.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import { format } from 'node:util';

import { isMainModule } from '../scripts/lib/is-main-module.mjs';
import { shouldRunHook } from './_lib/profile-gate.mjs';

/**
 * @typedef {object} Check
 * @property {string} name     what `shouldRunHook` and SO_DISABLED_HOOKS call it
 * @property {string} file     hook file in `hooks/`
 * @property {number} timeout  seconds
 * @property {string[]|null} tools  tools it runs for; null = every tool of the route
 * @property {() => Promise<{runHook: () => Promise<unknown>}>} load
 */

const SHELL = Object.freeze(['Bash', 'Monitor']);

function check(name, timeout, load, { file = `${name}.mjs`, tools = null } = {}) {
  return Object.freeze({ name, file, timeout, tools: tools && Object.freeze(tools), load });
}

// The specifiers are literals so that the directory build and the import-set
// crawl see them.
const destructiveGuard = check('pre-bash-destructive-guard', 10, () => import('./pre-bash-destructive-guard.mjs'));
const enforceCommands = check('enforce-commands', 10, () => import('./enforce-commands.mjs'));
const stateMdGuard = check('pre-tool-state-md-path-guard', 5, () => import('./pre-tool-state-md-path-guard.mjs'));

function route(event, guard, checks) {
  return Object.freeze({ event, guard, checks: Object.freeze(checks) });
}

/**
 * Checks per route, in the order they run. `guard`: a check that fails denies.
 * The destructive guard stays first: its deadline counts from process start.
 *
 * @type {Readonly<Record<string, {event: string, guard: boolean, checks: readonly Check[]}>>}
 */
export const ROUTES = Object.freeze({
  'pre-shell': route('PreToolUse', true, [
    destructiveGuard,
    check('pre-bash-staging-fence', 5, () => import('./pre-bash-staging-fence.mjs')),
    check('pre-bash-memory-propose-audit', 5, () => import('./pre-bash-memory-propose-audit.mjs')),
    check('pre-bash-sessions-ledger-guard', 5, () => import('./pre-bash-sessions-ledger-guard.mjs')),
    stateMdGuard,
    check('pre-bash-templates-first', 5, () => import('./pre-bash-templates-first.mjs')),
    check('pre-bash-issue-budget', 5, () => import('./pre-bash-issue-budget.mjs')),
    enforceCommands,
  ]),
  'pre-powershell': route('PreToolUse', true, [destructiveGuard, enforceCommands]),
  'pre-edit': route('PreToolUse', true, [
    check('enforce-scope', 10, () => import('./enforce-scope.mjs')),
    check('config-protection', 5, () => import('./config-protection.mjs')),
    check('pre-edit-sessions-ledger-guard', 5, () => import('./pre-edit-sessions-ledger-guard.mjs')),
    stateMdGuard,
  ]),
  'post-tool': route('PostToolUse', false, [
    check('post-edit-validate', 5, () => import('./post-edit-validate.mjs'), { tools: ['Edit', 'Write'] }),
    check('frontend-slop-hook', 5, () => import('./post-tooluse-frontend-slop.mjs'), {
      file: 'post-tooluse-frontend-slop.mjs', tools: ['Edit', 'Write', 'MultiEdit'],
    }),
    check('post-edit-import-probe', 5, () => import('./post-edit-import-probe.mjs'), { tools: ['Edit', 'Write', 'MultiEdit'] }),
    check('post-bash-write-verify', 5, () => import('./post-bash-write-verify.mjs'), { tools: [...SHELL] }),
    check('loop-guard', 5, () => import('./loop-guard.mjs')),
    check('post-tool-context-threshold', 5, () => import('./post-tool-context-threshold.mjs')),
  ]),
  'post-batch': route('PostToolBatch', false, [
    check('post-tool-batch-wave-signal', 5, () => import('./post-tool-batch-wave-signal.mjs')),
    check('operator-steer', 5, () => import('./operator-steer.mjs')),
  ]),
});

const DISPATCH_COMMAND = /\bdispatch\.mjs" ([\w-]+)$/;

/**
 * The checks a manifest command stands for.
 *
 * @param {unknown} command
 * @returns {readonly Check[]|null} null when the command does not start this file
 */
export function checksOf(command) {
  const name = typeof command === 'string' ? DISPATCH_COMMAND.exec(command)?.[1] : undefined;
  return name && Object.hasOwn(ROUTES, name) ? ROUTES[name].checks : null;
}

/**
 * A manifest with every dispatch entry replaced by one entry per check, for
 * readers that ask which hook file runs on which event and matcher.
 *
 * @param {{hooks?: Record<string, any>}} manifest
 * @returns {{hooks: Record<string, any>}}
 */
export function expandManifest(manifest) {
  const hooks = {};
  for (const [event, groups] of Object.entries(manifest.hooks ?? {})) {
    hooks[event] = !Array.isArray(groups) ? groups : groups.flatMap((group) => {
      const byMatcher = new Map();
      const add = (matcher, hook) => byMatcher.set(matcher, [...(byMatcher.get(matcher) ?? []), hook]);
      for (const hook of group.hooks ?? []) {
        const checks = checksOf(hook.command);
        if (!checks) add(group.matcher, hook);
        for (const { file, timeout, tools } of checks ?? []) {
          const command = hook.command.replace(DISPATCH_COMMAND, () => `${file}"`);
          add(tools?.join('|') ?? group.matcher, { type: hook.type, command, timeout });
        }
      }
      return byMatcher.size === 0 ? [group] : [...byMatcher].map(([matcher, list]) => ({ ...group, matcher, hooks: list }));
    });
  }
  return { ...manifest, hooks };
}

// ---------------------------------------------------------------------------
// One check's world
// ---------------------------------------------------------------------------

/** Longest wait for the harness to close stdin; the same 5 s as io.mjs `readStdin`. */
const STDIN_TIMEOUT_MS = 5000;
const STDIN_CHUNK = 65_536;

/** Thrown by the replaced `process.exit`: unwinds a check that has ended. */
class ExitSignal extends Error {
  constructor() {
    super('hook check ended');
    this.name = 'ExitSignal';
  }
}

const real = { exit: process.exit.bind(process), writeSync: fs.writeSync };

/** @type {AsyncLocalStorage<object>} The check a piece of code belongs to, also after it ended. */
const context = new AsyncLocalStorage();
let current = null;
const activeRun = () => context.getStore() ?? current;

/** The first result counts. */
function settle(run, result) {
  if (run.result) return;
  run.result = result;
  run.finished();
}

/** Write all of `text` to `fd`, bypassing the capture. False when the reader is gone. */
function writeAll(fd, text) {
  const buf = Buffer.from(text, 'utf8');
  for (let offset = 0; offset < buf.length;) {
    try {
      offset += real.writeSync(fd, buf, offset, buf.length - offset);
    } catch (err) {
      if (err?.code !== 'EAGAIN' && err?.code !== 'EINTR') return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    }
  }
  return true;
}

/** Route exit, output and stdin of the running check to its own record. */
function installWorlds(payload) {
  process.exit = (code) => {
    const run = activeRun();
    if (!run) return real.exit(code);
    settle(run, { code: Number(code ?? process.exitCode ?? 0) });
    throw new ExitSignal();
  };

  const capture = (run, stream, chunk) => { if (!run.result) run[stream].push(Buffer.from(chunk)); };
  for (const stream of ['stdout', 'stderr']) {
    const target = process[stream];
    const write = target.write.bind(target);
    target.write = (chunk, encoding, done) => {
      const run = activeRun();
      if (!run) return write(chunk, encoding, done);
      capture(run, stream, typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8') : chunk);
      const callback = typeof encoding === 'function' ? encoding : done;
      if (callback) process.nextTick(callback);
      return true;
    };
  }

  // Under Bun `console` does not go through process.stdout.write.
  for (const [method, stream] of Object.entries({ log: 'stdout', info: 'stdout', debug: 'stdout', warn: 'stderr', error: 'stderr' })) {
    const print = console[method].bind(console);
    console[method] = (...args) => {
      if (activeRun()) process[stream].write(`${format(...args)}\n`);
      else print(...args);
    };
  }

  fs.writeSync = (fd, data, ...rest) => {
    const run = activeRun();
    if (!run || (fd !== 1 && fd !== 2)) return real.writeSync(fd, data, ...rest);
    let bytes;
    if (typeof data === 'string') {
      bytes = Buffer.from(data, rest[1] ?? 'utf8');
    } else {
      const { offset = 0, length } = typeof rest[0] === 'object' && rest[0] !== null ? rest[0] : { offset: rest[0], length: rest[1] };
      bytes = Buffer.from(data.buffer, data.byteOffset + (offset ?? 0), length ?? data.byteLength - (offset ?? 0));
    }
    capture(run, fd === 1 ? 'stdout' : 'stderr', bytes);
    return bytes.length;
  };
  // io.mjs holds `writeSync` as a named import.
  syncBuiltinESMExports();

  const stdin = process.stdin;
  Object.defineProperty(process, 'stdin', {
    configurable: true,
    enumerable: true,
    get() {
      const run = activeRun();
      return run ? (run.stdin ??= payloadStream(payload)) : stdin;
    },
  });

  const stray = (err) => {
    const run = activeRun();
    if (!run) {
      // An error of this file itself: without this exit Node would end with 0,
      // which allows the call. The launcher turns 1 into a deny on guard routes.
      writeAll(2, `session-orchestrator: hooks/dispatch.mjs crashed: ${firstLine(err)}\n`);
      real.exit(1);
    }
    if (!(err instanceof ExitSignal)) settle(run, { failure: `crashed: ${firstLine(err)}` });
  };
  process.on('uncaughtException', stray);
  process.on('unhandledRejection', stray);
}

const firstLine = (err) => String(err?.message || err).split('\n')[0];

/** The payload as the harness sent it, or the error that ended the read. */
function payloadStream({ raw, error }) {
  let offset = 0;
  return new Readable({
    read() {
      if (error) { this.destroy(error); return; }
      const chunk = raw.subarray(offset, offset + STDIN_CHUNK);
      offset += chunk.length;
      this.push(chunk.length > 0 ? chunk : null);
    },
  });
}

function readPayload() {
  return new Promise((resolve) => {
    const chunks = [];
    const end = (error) => {
      clearTimeout(timer);
      process.stdin.pause();
      resolve({ raw: Buffer.concat(chunks), error });
    };
    const timer = setTimeout(() => end(new Error(`stdin was not closed within ${STDIN_TIMEOUT_MS / 1000} s`)), STDIN_TIMEOUT_MS);
    process.stdin.on('data', (chunk) => chunks.push(chunk)).on('end', () => end(null)).on('error', end);
  });
}

/** Run one check to its first result. */
async function runCheck(entry) {
  const run = { stdout: [], stderr: [], stdin: null, result: null, finished: null };
  const done = new Promise((resolve) => { run.finished = resolve; });
  process.exitCode = 0; // Bun ignores `undefined` here
  current = run;
  const timer = setTimeout(() => settle(run, { failure: `did not finish within ${entry.timeout} s`, timedOut: true }), entry.timeout * 1000);
  context.run(run, async () => {
    // A check the profile switches off is not even loaded.
    if (!shouldRunHook(entry.name)) return;
    await (await entry.load()).runHook();
  }).then(
    () => settle(run, { code: Number(process.exitCode ?? 0) }),
    (err) => { if (!(err instanceof ExitSignal)) settle(run, { failure: `failed to load or crashed: ${firstLine(err)}` }); },
  );
  await done;
  clearTimeout(timer);
  process.exitCode = 0; // Bun ignores `undefined` here
  current = null;
  const text = (stream) => Buffer.concat(run[stream]).toString('utf8');
  return { ...run.result, stdout: text('stdout'), stderr: text('stderr') };
}

// ---------------------------------------------------------------------------
// One answer
// ---------------------------------------------------------------------------

/** Claude Code moves a longer string into a file and shows only its start. */
const HARNESS_TEXT_MAX = 10_000;
const HEADLINE_MAX = 200;
const CUT = '\n… [truncated]';

/**
 * Join the texts of several checks. One text passes unchanged; several share
 * HARNESS_TEXT_MAX, the short ones in full, so none pushes another out of view.
 */
function joinTexts(texts) {
  const gap = '\n\n';
  if (texts.length < 2 || texts.join(gap).length <= HARNESS_TEXT_MAX) return texts.join(gap);
  const out = [...texts];
  let room = HARNESS_TEXT_MAX - gap.length * (texts.length - 1);
  const shortestFirst = texts.map((_text, i) => i).sort((a, b) => texts[a].length - texts[b].length);
  shortestFirst.forEach((i, taken) => {
    const share = Math.floor(room / (texts.length - taken));
    if (out[i].length > share) out[i] = out[i].slice(0, share - CUT.length) + CUT;
    room -= out[i].length;
  });
  return out.join(gap);
}

function parseEnvelope(stdout) {
  if (stdout.trim() === '') return {};
  try {
    const value = JSON.parse(stdout);
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/** Finds in the stderr of a run that a check gave no usable answer; the exit code stays 0 then. */
export const CHECK_FAILED = /session-orchestrator: hook \S+ (?:did not finish|failed to load|crashed:|exited \S+ instead|wrote something other)/;

/** Why this check gave no usable answer, or null. Its texts are what {@link CHECK_FAILED} finds. */
function failureOf({ failure, code }, envelope) {
  if (failure) return failure;
  if (code !== 0 && code !== 2) return `exited ${code} instead of 0 or 2`;
  return code === 0 && envelope === null ? 'wrote something other than one JSON object' : null;
}

/**
 * Merge the checks' answers into one envelope.
 *
 * Merged fields: the deny decision with its reason, a top-level block with its
 * reason, additionalContext and systemMessage. NAMED CEILING (BV-004): any
 * other field is dropped; no bundled check writes one. REVISIT TRIGGER: a
 * bundled check that emits `updatedInput`, `ask` or `continue`.
 *
 * @returns {{envelope: object|null, denied: string, notes: string[]}}
 */
export function mergeAnswers({ event, guard }, answers) {
  const denials = [];
  const blocks = [];
  const contexts = [];
  const messages = [];
  const notes = [];
  const refuse = (reason) => {
    if (!guard) { blocks.push(reason); return; }
    denials.push(reason);
    const headline = reason.split('\n')[0];
    messages.push(`⛔ ${headline.length > HEADLINE_MAX ? `${headline.slice(0, HEADLINE_MAX - 1)}…` : headline}`);
  };
  for (const { file, ...answer } of answers) {
    if (answer.stderr) notes.push(answer.stderr.endsWith('\n') ? answer.stderr : `${answer.stderr}\n`);
    const envelope = parseEnvelope(answer.stdout);
    const failure = failureOf(answer, envelope);
    if (failure) {
      const text = `session-orchestrator: hook ${file} ${failure}`;
      if (guard) {
        refuse(`${text}, so the tool call is blocked. ${answer.timedOut
          ? 'Retry the call; an overloaded machine is the usual cause.'
          : 'Fix it from a terminal outside the session: finish updating the plugin checkout (an interrupted pull or '
            + 'a renamed module is the usual cause), or run the hook file with node to see the error.'}`);
      }
      notes.push(`${text}.\n`);
      continue;
    }
    // Exit 2: stderr is the reason and stdout is ignored, as in the harness.
    if (answer.code === 2) {
      refuse(answer.stderr.trim() || `session-orchestrator: hook ${file} blocked this call without a reason.`);
      continue;
    }
    const specific = envelope.hookSpecificOutput ?? {};
    if (specific.permissionDecision === 'deny') denials.push(String(specific.permissionDecisionReason ?? ''));
    if (envelope.decision === 'block') blocks.push(String(envelope.reason ?? ''));
    if (specific.additionalContext) contexts.push(String(specific.additionalContext));
    if (envelope.systemMessage) messages.push(String(envelope.systemMessage));
  }
  const envelope = {
    ...(denials.length > 0 || contexts.length > 0 ? {
      hookSpecificOutput: {
        hookEventName: event,
        ...(denials.length > 0 ? { permissionDecision: 'deny', permissionDecisionReason: joinTexts(denials) } : {}),
        ...(contexts.length > 0 ? { additionalContext: joinTexts(contexts) } : {}),
      },
    } : {}),
    ...(blocks.length > 0 ? { decision: 'block', reason: joinTexts(blocks) } : {}),
    ...(messages.length > 0 ? { systemMessage: joinTexts(messages) } : {}),
  };
  return { envelope: Object.keys(envelope).length > 0 ? envelope : null, denied: joinTexts([...denials, ...blocks]), notes };
}

/** The tool and the session a payload names, null for each it does not. */
function callOf({ raw }) {
  const text = (value) => (typeof value === 'string' ? value : null);
  try {
    const input = JSON.parse(raw.toString('utf8'));
    return { tool: text(input?.tool_name), sessionId: text(input?.session_id) };
  } catch {
    return { tool: null, sessionId: null }; // every check then judges the broken payload itself
  }
}

/**
 * Set on `process` by whoever records a time block first — this file or
 * `recordDeadlineBlock` of the destructive guard, which runs in this process
 * too — so that one blocked call gives one event.
 */
const TIMEOUT_RECORDED = Symbol.for('session-orchestrator.timeout-recorded');

/**
 * Record in the events ledger that a call was blocked because checks passed
 * their time limit (#2586). Call it only after the answer is written.
 *
 * A detached process does the writing: a hanging write in this process would
 * keep it from ending. Everything here is synchronous, so an abandoned check
 * gets no turn. The payload names checks, never the command or a path. The
 * event stays on this host, hence no webhook secret for the child.
 *
 * @param {string[]} checks
 * @param {string|null} sessionId
 */
function recordTimeout(checks, sessionId) {
  if (process[TIMEOUT_RECORDED]) return;
  process[TIMEOUT_RECORDED] = true;
  try {
    const { spawn } = createRequire(import.meta.url)('../scripts/lib/native-command.mjs');
    const payload = { ...(sessionId ? { session_id: sessionId } : {}), cause: 'check-timeout', checks, elapsed_ms: Math.round(process.uptime() * 1000) };
    spawn(process.execPath, [
      path.resolve(import.meta.dirname, '../scripts/emit-event.mjs'),
      '--type', 'orchestrator.hook.timeout_blocked', '--payload', JSON.stringify(payload),
    ], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, CLANK_EVENT_SECRET: '' } }).unref();
  } catch {
    // Best effort: the answer is already out.
  }
}

async function dispatch(name) {
  if (!name || !Object.hasOwn(ROUTES, name)) {
    writeAll(2, `session-orchestrator: dispatch.mjs knows no route "${name ?? ''}" (${Object.keys(ROUTES).join(', ')}).\n`);
    real.exit(2);
  }
  const chosen = ROUTES[name];
  const payload = await readPayload();
  const { tool, sessionId } = callOf(payload);
  installWorlds(payload);
  const answers = [];
  const timedOut = [];
  for (const entry of chosen.checks) {
    if (entry.tools && tool !== null && !entry.tools.includes(tool)) continue;
    const answer = await runCheck(entry);
    if (answer.timedOut) timedOut.push(entry.name);
    answers.push({ file: entry.file, ...answer });
  }
  const { envelope, denied, notes } = mergeAnswers(chosen, answers);
  if (notes.length > 0) writeAll(2, notes.join(''));
  let code = 0;
  if (envelope && !writeAll(1, `${JSON.stringify(envelope)}\n`) && denied) {
    writeAll(2, `${denied}\n`);
    code = 2; // no stdout left: the exit code is the only way to block
  }
  if (chosen.guard && timedOut.length > 0) recordTimeout(timedOut, sessionId);
  real.exit(code);
}

if (isMainModule(import.meta.url)) await dispatch(process.argv[2]);
