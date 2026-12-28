#!/usr/bin/env node
/**
 * hook-runtime-diff.mjs — differential oracle for the plugin hooks (#2516).
 *
 * Runs every hook of `hooks/hooks.json` with the corpus under
 * `tests/fixtures/hook-corpus/` twice, once per side, and compares five
 * channels: stdout, stderr, exit (status, signal and the decision read from
 * stdout), events (every `.orchestrator/metrics/*.jsonl` line) and state (every
 * other file below the project's `.orchestrator/`; some hooks write nothing
 * else). A side is a runtime plus a plugin tree, so the same comparison answers
 * "Node against Bun" and "this tree against that one".
 *
 * Claude Code starts most of these hooks through `hooks/dispatch.mjs <route>`,
 * all in one process. So every case of such a route also runs through the
 * dispatcher (`--hook dispatch`: only those runs). What a check said or wrote on
 * its own must be found again in the dispatcher's answer: a check the dispatcher
 * skips on both sides is equal in every channel (#2590).
 *
 *   npm run test:hook-runtime -- --a node --b bun
 *   node scripts/hook-runtime-diff.mjs --a node --b node --b-root <other tree>
 *   node scripts/hook-runtime-diff.mjs --b bun --case runtime-project-env-file
 *   node scripts/hook-runtime-diff.mjs --mutant deny-dropped     (must exit 1)
 *   node scripts/hook-runtime-diff.mjs --held-out <dir> --b bun  (counts and hashes only)
 *
 * Exit 0: measured, no deviation. 1: at least one deviation. 2: not a valid
 * measurement (usage, no second side named, coverage gap, corpus case that no
 * longer behaves as declared, a channel no case ever filled, a Bun below the
 * supported version, a hook that timed out or crashed on either side, an answer
 * of a check that the dispatcher lost).
 *
 * What makes a result worth anything here:
 *   - Each run gets its own empty project, HOME, TMPDIR and config directories.
 *     Both sides use the SAME path one after the other, so no path has to be
 *     normalised away between them.
 *   - The environment is an allow-list. This script is started from live
 *     sessions whose ids, plugin root and webhook keys must not reach a hook.
 *   - Hooks start through `run-node.sh` WITHOUT `--fail-closed`: the launcher
 *     and its runtime options are the production ones, but a crash keeps its own
 *     status instead of being mapped to the block status 2.
 *   - NORMALIZERS lists everything rewritten before the comparison, and the
 *     header prints it. Only what differs between two runs of the SAME runtime
 *     belongs there. A difference between runtimes is a finding.
 *
 * Not covered: SessionStart, SessionEnd and Stop (listed in every report).
 * Their output depends on the host and on time budgets, not on one payload.
 */

import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { hashCommand } from '../hooks/_lib/command-hash.mjs';
import { CHECK_FAILED, checksOf, expandManifest, ROUTES } from '../hooks/dispatch.mjs';
import { bunRuntimeWarning } from '../hooks/on-session-start.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { spawn, spawnSync } from './lib/native-command.mjs';
import { hookProgram } from './lib/program-lookup.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
export const CORPUS_DIR = 'tests/fixtures/hook-corpus';
export const SESSION_ID = '00000000-0000-4000-8000-000000002516';
const NOT_COVERED = ['SessionStart', 'SessionEnd', 'Stop'];
const CHANNELS = ['stdout', 'stderr', 'exit', 'events', 'state'];
const RUN_TIMEOUT_MS = 20_000;
/** What a plugin tree needs to run its hooks; used for copies (mutants, broken tree). */
const TREE_PARTS = ['hooks', 'scripts', 'package.json', '.orchestrator/policy'];
const BROKEN_FILE = 'scripts/lib/command-blocker.mjs';

export const ISO_TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)/g;
const VOLATILE_KEY = /^(?:timestamp|ts|pid|.*_ms)$/;
const NORMALIZERS = [
  'plugin root of the side -> <PLUGIN>',
  'ISO timestamps -> <TIME>',
  'JSON keys timestamp, ts, pid, *_ms dropped in events and state',
  'single check against dispatcher only: work slot -> <SLOT>, 16-digit hashes -> <HASH>',
];

export class InvalidRun extends Error {}

// ---------------------------------------------------------------------------
// Routes and corpus
// ---------------------------------------------------------------------------

/** One entry per (event, matcher, hook file) of hooks.json, in file order; the checks of hooks/dispatch.mjs one by one. */
export function readRoutes(root) {
  const manifest = expandManifest(JSON.parse(readFileSync(path.join(root, 'hooks/hooks.json'), 'utf8')));
  const routes = new Map();
  for (const [event, groups] of Object.entries(manifest.hooks)) {
    for (const group of groups) {
      for (const { command } of group.hooks) {
        const hook = /\/hooks\/([\w-]+)\.mjs"/.exec(command)?.[1];
        if (!hook) continue;
        const matcher = group.matcher ?? '';
        routes.set(`${event}|${matcher}|${hook}`, { event, matcher, hook });
      }
    }
  }
  return [...routes.values()];
}

export function matches(matcher, tool) {
  return matcher === '' || matcher === '*' || new RegExp(`^(?:${matcher})$`).test(tool ?? '');
}

/**
 * Every case of the corpus. A file is a list of cases, or `{ setups, cases }`
 * where a case names a shared setup instead of repeating it.
 */
export function readCorpus(dir) {
  const cases = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const data = JSON.parse(readFileSync(path.join(dir, file), 'utf8'));
    for (const entry of Array.isArray(data) ? data : data.cases) {
      const setup = typeof entry.setup === 'string' ? data.setups[entry.setup] : entry.setup;
      cases.push({ ...entry, setup, file });
    }
  }
  const seen = new Set();
  for (const { id } of cases) {
    if (seen.has(id)) throw new InvalidRun(`corpus: duplicate case id ${id}`);
    seen.add(id);
  }
  return cases;
}

const expectOf = (entry, hook) => (typeof entry.expect === 'object' ? entry.expect[hook] : entry.expect) ?? 'allow';

/**
 * Pair each case with the dispatcher route that hooks.json starts for its event
 * and tool, and count the cases per route of ROUTES. The dispatcher runs every
 * check of the route, so a case written for some of them says nothing about the
 * others: without a declared deny its `expect` is null, compared but not judged.
 */
function planDispatch(cases, root) {
  const { hooks } = JSON.parse(readFileSync(path.join(root, 'hooks/hooks.json'), 'utf8'));
  const runs = [];
  const reached = new Map(Object.keys(ROUTES).map((name) => [name, 0]));
  for (const entry of cases) {
    const commands = (hooks[entry.event] ?? []).filter((g) => matches(g.matcher ?? '', entry.tool)).flatMap((g) => g.hooks.map((h) => h.command));
    for (const [name, { checks }] of Object.entries(ROUTES)) {
      if (!commands.some((command) => checksOf(command) === checks)) continue;
      reached.set(name, reached.get(name) + 1);
      const declared = checks.map(({ file }) => path.basename(file, '.mjs'))
        .filter((hook) => entry.hooks === '*' || entry.hooks.includes(hook)).map((hook) => expectOf(entry, hook));
      runs.push({ entry, hook: `dispatch ${name}`, expect: declared.find((e) => e !== 'allow') ?? (declared.length === checks.length ? 'allow' : null) });
    }
  }
  return { runs, reached };
}

/** Pair each case with the hooks it runs on, and record which routes it reaches. */
function planRuns(cases, routes, onlyHook) {
  const runs = [];
  const reached = new Map(routes.map((r) => [r, 0]));
  for (const entry of cases) {
    const hit = routes.filter((r) => r.event === entry.event && matches(r.matcher, entry.tool)
      && (entry.hooks === '*' || entry.hooks.includes(r.hook)));
    if (hit.length === 0) throw new InvalidRun(`corpus: case ${entry.id} reaches no hook of hooks.json`);
    // The checks of a dispatcher route come from its own table: one that is gone there would only leave fewer runs.
    const gone = entry.hooks === '*' ? undefined : entry.hooks.find((hook) => !hit.some((r) => r.hook === hook));
    if (gone) throw new InvalidRun(`corpus: case ${entry.id} names ${gone}, which hooks.json does not start for it`);
    for (const route of hit) reached.set(route, reached.get(route) + 1);
    for (const hook of new Set(hit.map((r) => r.hook))) {
      if (onlyHook && hook !== onlyHook) continue;
      runs.push({ entry, hook, expect: expectOf(entry, hook) });
    }
  }
  return { runs, reached };
}

/** A hook can deny when its source calls emitDeny; such a hook needs both kinds of case. */
function coverageGaps(root, runs, reached) {
  const gaps = [];
  for (const [route, count] of reached) {
    if (count === 0) gaps.push(`route ${route.event} ${route.matcher || '*'} ${route.hook}: no case`);
  }
  for (const hook of new Set([...reached.keys()].map((r) => r.hook))) {
    const canDeny = /\bemitDeny\(/.test(readFileSync(path.join(root, 'hooks', `${hook}.mjs`), 'utf8'));
    for (const kind of canDeny ? ['allow', 'deny'] : ['allow']) {
      if (!runs.some((r) => r.hook === hook && r.expect === kind)) gaps.push(`hook ${hook}: no ${kind} case`);
    }
  }
  return gaps;
}

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

const SLOT_DIRS = ['project', 'home', 'tmp', 'config', 'navigator', 'vault', 'registry'];

/** Allow-list environment; nothing of the calling session gets through but PATH. */
export function sandboxEnv(slot, side) {
  return {
    PATH: process.env.PATH,
    LC_ALL: 'C',
    TZ: 'UTC',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, OS: process.env.OS } : {}),
    HOME: path.join(slot, 'home'),
    USERPROFILE: path.join(slot, 'home'),
    TMPDIR: path.join(slot, 'tmp'),
    SO_CONFIG_HOME: path.join(slot, 'config'),
    SO_HOST_ALIASES_FILE: path.join(slot, 'config/host-aliases.json'),
    NAVIGATOR_CONFIG_DIR: path.join(slot, 'navigator'),
    SO_VAULT_DIR: path.join(slot, 'vault'),
    SO_SESSION_REGISTRY_DIR: path.join(slot, 'registry'),
    SO_TELEMETRY_DISABLED: '1',
    DO_NOT_TRACK: '1',
    SO_DISABLE_UPDATE_CHECK: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_OPTIONAL_LOCKS: '0', // a guard's `git status` in a path that stayed real must not refresh that index
    CLAUDE_CODE_SESSION_ID: SESSION_ID,
    CLAUDE_PROJECT_DIR: path.join(slot, 'project'),
    CLAUDE_PLUGIN_ROOT: side.root,
    SO_NODE_BIN: side.bin,
  };
}

function git(cwd, args) {
  const when = '2026-01-01T00:00:00Z';
  const r = spawnSync('git', ['-c', 'user.name=corpus', '-c', 'user.email=corpus@example.org', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when,
    },
  });
  if (r.status !== 0) throw new InvalidRun(`git ${args.join(' ')} failed: ${r.stderr ?? r.error?.message}`);
}

export function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), typeof content === 'string' ? content : JSON.stringify(content));
  }
}

/** Replace {{PROJECT}}, {{HOME}}, {{TMP}} and {{PLUGIN}} in every string of a case. */
export function fill(value, slot, side) {
  const at = {
    PROJECT: path.join(slot, 'project'), HOME: path.join(slot, 'home'), TMP: path.join(slot, 'tmp'), PLUGIN: side.root,
  };
  const walk = (v) => {
    if (typeof v === 'string') return v.replace(/\{\{(PROJECT|HOME|TMP|PLUGIN)\}\}/g, (_m, key) => at[key]);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [walk(k), walk(x)]));
    return v;
  };
  return walk(value);
}

/**
 * Build the project of one case. `head` is committed first, `files` is the
 * working tree on top of it, `git` holds further git calls. Without `head` the
 * project is a plain directory. Templates are built once per slot and copied.
 */
export function projectTemplate(work, setup) {
  const key = createHash('sha256').update(JSON.stringify(setup)).digest('hex').slice(0, 16);
  const dir = path.join(work, 'templates', key);
  if (existsSync(dir)) return dir;
  mkdirSync(dir, { recursive: true });
  if (setup.head) {
    git(dir, ['init', '-q', '-b', 'main']);
    writeFiles(dir, setup.head);
    git(dir, ['add', '-A', '-f']);
    git(dir, ['commit', '-q', '--allow-empty', '-m', 'base']);
  }
  writeFiles(dir, setup.files ?? {});
  for (const rel of setup.removed ?? []) rmSync(path.join(dir, rel), { force: true });
  for (const args of setup.git ?? []) git(dir, args);
  return dir;
}

export function resetSlot(slot) {
  rmSync(slot, { recursive: true, force: true });
  for (const dir of SLOT_DIRS) mkdirSync(path.join(slot, dir), { recursive: true });
  // A fixed key instead of the random one a hook would create, so that the
  // command hash in the event lines is compared and not normalised away.
  writeFileSync(path.join(slot, 'config/command-hash.key'), Buffer.alloc(32, 'corpus'), { mode: 0o600 });
}

function copyTree(from, to) {
  for (const part of TREE_PARTS) {
    if (existsSync(path.join(from, part))) cpSync(path.join(from, part), path.join(to, part), { recursive: true });
  }
}

/**
 * A committed copy of the plugin tree whose working copy of `file` (the lexer) does not
 * load. It throws instead of holding a syntax error: the guards quote the load
 * error in their banner, and the wording of a syntax error belongs to the engine
 * (Node "Unexpected token ';'", Bun "Unexpected ;").
 */
export function brokenTree(work, side, file = BROKEN_FILE) {
  const dir = path.join(work, `broken-${side.name}`, path.basename(file));
  if (!existsSync(dir)) {
    copyTree(side.root, dir);
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['add', '-A', '-f']);
    git(dir, ['commit', '-q', '-m', 'tree']);
    writeFileSync(path.join(dir, file), "throw new Error('broken on purpose');\n");
  }
  return dir;
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

/** Only the decision: deny, allow, or how the process died. */
function decisionOf({ status, signal, stdout }) {
  if (signal) return `signal ${signal}`;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const out = JSON.parse(line);
      if (out.hookSpecificOutput?.permissionDecision) return out.hookSpecificOutput.permissionDecision;
      if (out.decision) return out.decision;
    } catch { /* not an envelope */ }
  }
  return status === 2 ? 'deny' : 'allow';
}

/** `hook` is a file name without `.mjs`, or `dispatch <route>`. */
function launch(side, hook, stdin, env, cwd) {
  const [file, ...route] = hook.split(' ');
  return finished(spawn('/bin/sh', [path.join(side.root, 'hooks/run-node.sh'), path.join(side.root, 'hooks', `${file}.mjs`), ...route], spawnOptions(env, cwd)), stdin);
}

export const spawnOptions = (env, cwd) => ({ cwd, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: RUN_TIMEOUT_MS, killSignal: 'SIGKILL' });

/** Feed a started process its stdin and resolve with its status, signal and output. */
export function finished(child, stdin) {
  return new Promise((resolve) => {
    const out = { stdout: [], stderr: [] };
    child.stdout.on('data', (d) => out.stdout.push(d));
    child.stderr.on('data', (d) => out.stderr.push(d));
    child.on('error', (err) => resolve({ status: null, signal: err.code ?? 'spawn-error', stdout: '', stderr: '' }));
    child.on('close', (status, signal) => resolve({
      status, signal, stdout: Buffer.concat(out.stdout).toString('utf8'), stderr: Buffer.concat(out.stderr).toString('utf8'),
    }));
    child.stdin.on('error', () => { /* a hook may exit before it reads stdin */ });
    child.stdin.end(stdin);
  });
}

export function stdinOf(entry, project) {
  if (typeof entry.stdin === 'string') return entry.stdin;
  return JSON.stringify({
    session_id: SESSION_ID,
    transcript_path: path.join(project, 'transcript.jsonl'),
    cwd: project,
    hook_event_name: entry.event,
    ...(entry.tool ? { tool_name: entry.tool, tool_input: entry.input ?? {} } : {}),
    ...entry.payload,
  });
}

/** JSON without its volatile keys; anything else is compared as raw text. */
export function stable(text) {
  try {
    return JSON.stringify(JSON.parse(text, (k, v) => (VOLATILE_KEY.test(k) ? undefined : v)));
  } catch {
    return text;
  }
}

/** What the hooks left below `.orchestrator/`: ledger lines, and every other file. */
export function readTraces(project) {
  const dir = path.join(project, '.orchestrator');
  const events = [];
  const state = [];
  for (const rel of existsSync(dir) ? readdirSync(dir, { recursive: true }).sort() : []) {
    const file = path.join(dir, rel);
    if (!statSync(file).isFile()) continue;
    const text = readFileSync(file, 'utf8');
    if (/^metrics[\\/][^\\/]+\.jsonl$/.test(rel)) {
      for (const line of text.split('\n').filter(Boolean)) events.push(`${path.basename(rel)} ${stable(line)}`);
    } else {
      state.push(`${rel} ${stable(text)}`);
    }
  }
  return { events: events.join('\n'), state: state.join('\n') };
}

/** So much of each text survives when the dispatcher shortens several long ones (`joinTexts` in hooks/dispatch.mjs). */
const KEPT_TEXT = 1000;

/** What one run said, field by field as the dispatcher merges them, and the trace lines it added. */
function answerOf(stdout, stderr, added) {
  let out = null;
  try { out = JSON.parse(stdout); } catch { /* no envelope */ }
  const specific = out?.hookSpecificOutput;
  return {
    deny: specific?.permissionDecision === 'deny' ? specific.permissionDecisionReason ?? '' : '',
    block: out?.decision === 'block' ? out.reason ?? '' : '',
    context: specific?.additionalContext ?? '',
    message: out?.systemMessage ?? '',
    stderr,
    traces: added,
  };
}

/** The fields of a check's own answer, and those of them the dispatcher's answer does not hold. */
function findAgain(own, dispatched) {
  const given = Object.keys(own).filter((field) => own[field].length > 0);
  const lost = given.filter((field) => (field === 'traces'
    ? !own.traces.every((line) => dispatched.traces.includes(line))
    : !dispatched[field].includes(own[field].slice(0, KEPT_TEXT))));
  return { given, lost };
}

async function runSide(ctx, side, slot, { entry, hook }) {
  const tree = entry.plugin === 'broken-lexer' ? { ...side, root: brokenTree(ctx.work, side) } : side;
  if (!ctx.sharedProject || side.name === 'a') resetSlot(slot);
  const filled = fill(entry, slot, tree);
  const project = path.join(slot, 'project');
  const template = projectTemplate(ctx.work, filled.setup ?? {});
  if (!ctx.sharedProject || side.name === 'a') {
    // Same mtimes on both sides: some hooks key a marker on the time of a project file.
    cpSync(template, project, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  }
  writeFiles(path.join(slot, 'home'), filled.home ?? {});
  const env = { ...sandboxEnv(slot, tree), ...filled.env };
  if (entry.runtimeLink) {
    // The same runtime behind a link: a file called `node` can be Bun, so the
    // launcher must not tell the two apart by name. It skips names outside its list (#2525).
    env.SO_NODE_BIN = path.join(slot, 'home', entry.runtimeLink);
    rmSync(env.SO_NODE_BIN, { force: true });
    symlinkSync(side.bin, env.SO_NODE_BIN);
  }
  const linesOf = ({ events, state }) => `${events}\n${state}`.split('\n').filter(Boolean);
  const atStart = new Set(linesOf(readTraces(project)));
  for (const step of filled.before ?? []) {
    await launch(tree, hook, stdinOf({ ...filled, ...step }, project), env, project);
  }
  const raw = await launch(tree, hook, stdinOf(filled, project), env, filled.cwd ?? project);
  const roots = new Set([tree.root, realpathSync(tree.root)]);
  const norm = (text) => [...roots].reduce((t, root) => t.replaceAll(root, '<PLUGIN>'), text).replace(ISO_TIME, '<TIME>');
  const decision = decisionOf(raw);
  const traces = readTraces(project);
  // Two runs of one case can have different slots; the comparison of the sides never does.
  // A ledger hash covers text that names the slot, so it differs with it (command_hash, event-once marks).
  // Ceiling: two events of one case that differ in the hash only count as one here. Revisit when a case needs both.
  const anySlot = (text) => norm(text).replaceAll(slot, '<SLOT>').replace(/\b[0-9a-f]{16}\b/g, '<HASH>');
  return {
    decision,
    answer: answerOf(anySlot(raw.stdout), anySlot(raw.stderr), linesOf(traces).filter((line) => !atStart.has(line)).map(anySlot)),
    // The dispatcher answers for a check that failed and exits 0; only a broken tree may have one.
    died: Boolean(raw.signal) || ![0, 2].includes(raw.status) || (!entry.plugin && CHECK_FAILED.test(raw.stderr)),
    stdout: norm(raw.stdout),
    stderr: norm(raw.stderr),
    exit: `status ${raw.status}, decision ${decision}`,
    events: norm(traces.events),
    state: norm(traces.state),
  };
}

/** Run all pairs, `jobs` at a time, each worker with its own slot. */
async function compareAll(ctx, sides, runs, onResult) {
  const queue = runs.entries();
  let failed = false;
  const worker = async (n) => {
    const slot = path.join(ctx.work, `slot-${n}`);
    for (const [, run] of queue) {
      if (failed) return;
      try {
        const a = await runSide(ctx, sides[0], slot, run);
        const b = await runSide(ctx, sides[1], slot, run);
        onResult({ run, a, b, channels: CHANNELS.filter((c) => a[c] !== b[c]) });
      } catch (err) {
        failed = true;
        // Without err.message for a held-out command: it could quote the command.
        throw new InvalidRun(`case ${run.entry.id} / ${run.hook} could not be run${run.entry.file ? `: ${err.message}` : ''}`);
      }
    }
  };
  // Settled, not all: the caller removes the work directory, so no worker may still write to it.
  const ended = await Promise.allSettled(Array.from({ length: ctx.jobs }, (_x, n) => worker(n)));
  const error = ended.find((e) => e.status === 'rejected');
  if (error) throw error.reason;
}

// ---------------------------------------------------------------------------
// Mutants
// ---------------------------------------------------------------------------

const GUARD = 'pre-bash-destructive-guard';

function replaceOnce(file, from, to) {
  const source = readFileSync(file, 'utf8');
  if (source.split(from).length !== 2) throw new InvalidRun(`mutant: anchor not found exactly once in ${path.basename(file)}: ${from}`);
  writeFileSync(file, source.replace(from, () => to));
}

/**
 * Known-bad trees. Each must turn its own channel red; `only` says that no
 * other channel may move with it. `rules-missing` is what bundling a guard does:
 * the rule file is looked up beside the module and is not there (PRD, H2).
 */
export const MUTANTS = {
  'rules-missing': {
    channel: 'stdout',
    apply: (dir) => rmSync(path.join(dir, '.orchestrator/policy/blocked-commands.json')),
  },
  'deny-dropped': {
    channel: 'exit',
    apply: (dir) => replaceOnce(path.join(dir, 'scripts/lib/io.mjs'), 'export function emitDeny(reason, suggestion, opts = {}) {',
      'export function emitDeny(reason, suggestion, opts = {}) {\n  process.exit(0);'),
  },
  'event-suppressed': {
    channel: 'events',
    only: true,
    apply: (dir) => replaceOnce(path.join(dir, 'hooks', `${GUARD}.mjs`), '({ emitEvent } = modules.events);', 'emitEvent = async () => {};'),
  },
  'stderr-only': {
    channel: 'stderr',
    only: true,
    apply: (dir) => replaceOnce(path.join(dir, 'hooks', `${GUARD}.mjs`), `if (!shouldRunHook('${GUARD}')) process.exit(0);`,
      `if (!shouldRunHook('${GUARD}')) process.exit(0);\n  process.stderr.write('mutant\\n');`),
  },
  // Every hook file still denies on its own; only the process Claude Code starts does not.
  'dispatch-deny-dropped': {
    channel: 'exit',
    hook: 'dispatch',
    apply: (dir) => replaceOnce(path.join(dir, 'hooks/dispatch.mjs'), "if (specific.permissionDecision === 'deny') denials.push(", 'if (false) denials.push('),
  },
};

// ---------------------------------------------------------------------------
// Held-out commands
// ---------------------------------------------------------------------------

/**
 * Real paths of this host -> the sandbox. Guards ask git about the paths a
 * command names, and a replay should not open the repositories of the host:
 * home, volume and temp roots are moved. Temp goes to the sandbox TMPDIR,
 * because the guards treat a temp target apart. Other absolute paths (`/opt`,
 * `/usr`) stay real; git only reads there.
 */
// Replaced anywhere, also inside a longer path (`/data/srv/x`): a glued option (`env -C/root/repo`) or `//srv/x`
// must not leave a real repository for a guard to open. Too much only hides a path, too little opens one.
const PATH_END = String.raw`(?=[/\s'"\`;|&),}]|$)`;
const HOST_TEMP = new RegExp(`\\/(?:private\\/)?(?:tmp|var\\/tmp|var\\/folders\\/[^/\\s]+\\/[^/\\s]+\\/T)${PATH_END}`, 'g');
const HOST_HOME = new RegExp(`\\/(?:(?:Users|home|Volumes|mnt)(?=\\/)|(?:srv|root)${PATH_END})`, 'g');
function detachPaths(command, home) {
  return command.replaceAll(home, '{{HOME}}')
    .replace(HOST_HOME, '{{HOME}}')
    .replace(HOST_TEMP, '{{TMP}}');
}

/**
 * Distinct Bash and Monitor commands of the transcripts below `dir`, newest
 * `days` only. Nothing is executed: a command is only the text handed to the
 * hooks. The directory is a required argument: there is no default, so nobody
 * reads real transcripts by leaving an option out.
 *
 * A case id is the keyed mark the hooks use in telemetry (host-local key, not
 * reversible by guessing). Ids are sorted, so `--limit` takes a sample that
 * depends neither on date nor on project.
 */
export function heldOutCases(dir, days, { now = Date.now(), home = os.homedir() } = {}) {
  const since = now - days * 86_400_000;
  const commands = new Map();
  let calls = 0;
  let files = 0;
  let unreadable = 0;
  for (const rel of readdirSync(dir, { recursive: true }).filter((f) => f.endsWith('.jsonl'))) {
    const file = path.join(dir, rel);
    if (statSync(file).mtimeMs < since) continue;
    const ids = new Set();
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { unreadable += 1; continue; } // e.g. past the string limit
    files += 1;
    for (const line of text.split('\n')) {
      if (!line.includes('"tool_use"')) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record.timestamp && Date.parse(record.timestamp) < since) continue;
      for (const block of Array.isArray(record.message?.content) ? record.message.content : []) {
        if (block.type !== 'tool_use' || !['Bash', 'Monitor'].includes(block.name) || ids.has(block.id)) continue;
        if (typeof block.input?.command !== 'string') continue;
        ids.add(block.id);
        calls += 1;
        commands.set(`${block.name}\0${block.input.command}`, { tool: block.name, command: block.input.command });
      }
    }
  }
  const cases = [...commands.values()].map(({ tool, command }) => ({
    id: hashCommand(command), event: 'PreToolUse', tool, input: { command: detachPaths(command, home) }, hooks: '*',
  })).sort((x, y) => (x.id < y.id ? -1 : 1));
  return { calls, cases, files, unreadable };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export function resolveRuntime(value) {
  const bin = path.isAbsolute(value) ? value : hookProgram(value);
  if (!existsSync(bin)) throw new InvalidRun(`runtime not found: ${value}`);
  return bin;
}

/**
 * Asked through the launcher, with no other runtime in reach: a runtime the
 * launcher skips (name or place, #2525) would otherwise be replaced by the node
 * on PATH in every run, and the comparison would end green without measuring it.
 */
function versionOf(side) {
  const script = "console.log(process.versions.bun ? 'bun ' + process.versions.bun : 'node ' + process.versions.node)";
  const r = spawnSync('/bin/sh', [path.join(side.root, 'hooks/run-node.sh'), '--require-node', '-e', script], {
    encoding: 'utf8', cwd: '/', env: { PATH: '', SO_NODE_BIN: side.bin, SO_NODE_SEARCH_DIRS: '/nonexistent', NVM_DIR: '/nonexistent' },
  });
  if (r.status !== 0) throw new InvalidRun(`runtime does not start through hooks/run-node.sh: ${side.bin}\n${r.stderr ?? ''}`);
  return r.stdout.trim();
}

export function treeState(root) {
  const run = (...args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' }).stdout?.trim() ?? '';
  const sha = run('rev-parse', 'HEAD');
  return sha ? `${sha}${run('status', '--porcelain', '--', 'hooks', 'scripts', '.orchestrator/policy') ? ' (dirty)' : ''}` : 'no git';
}

const clip = (text, max = 600) => (text.length > max ? `${text.slice(0, max)}… [${text.length} characters]` : text);
const indent = (text) => text.split('\n').map((l) => `      ${l}`).join('\n');

const USAGE = `Usage: hook-runtime-diff.mjs [--a <runtime>] [--b <runtime>] [--a-root <dir>] [--b-root <dir>]
  [--hook <name>] [--case <id> ...] [--allow-old-bun] [--jobs N] [--work-dir <dir>] [--shared-project] [--list]
  [--mutant ${Object.keys(MUTANTS).join('|')}]
  [--held-out <dir> [--days 7] [--limit N]]`;

async function main(argv) {
  const { values: opt } = parseArgs({
    args: argv,
    options: {
      a: { type: 'string', default: 'node' }, b: { type: 'string' },
      'a-root': { type: 'string', default: REPO_ROOT }, 'b-root': { type: 'string' },
      corpus: { type: 'string', default: path.join(REPO_ROOT, CORPUS_DIR) },
      hook: { type: 'string' }, case: { type: 'string', multiple: true, default: [] }, 'allow-old-bun': { type: 'boolean', default: false },
      jobs: { type: 'string', default: '1' }, 'work-dir': { type: 'string' },
      'shared-project': { type: 'boolean', default: false }, list: { type: 'boolean', default: false },
      mutant: { type: 'string' }, 'held-out': { type: 'string' },
      days: { type: 'string', default: '7' }, limit: { type: 'string' }, help: { type: 'boolean', default: false },
    },
  });
  const say = (line) => process.stdout.write(`${line}\n`);
  if (opt.help) { say(USAGE); return 0; }
  const mutant = opt.mutant === undefined ? null : MUTANTS[opt.mutant];
  const jobs = Number(opt.jobs);
  if (mutant === undefined || !Number.isInteger(jobs) || jobs < 1) throw new InvalidRun(USAGE);

  // Without a second side a run compares the runtime with itself and ends green.
  // A held-out run has no corpus exception: `--hook` or `--case` narrow it, they do not name a side.
  if (opt.b === undefined && !opt['b-root'] && !mutant && !opt.list && (opt['held-out'] || (!opt.hook && opt.case.length === 0))) {
    throw new InvalidRun(`name the second side with --b <runtime> or --b-root <dir>\n${USAGE}`);
  }

  const rootA = realpathSync(opt['a-root']);
  const base = opt['work-dir'] ?? os.tmpdir();
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const work = realpathSync(mkdtempSync(path.join(base, 'hook-diff-')));
  try {
    let rootB = realpathSync(opt['b-root'] ?? rootA);
    if (mutant) {
      rootB = path.join(work, 'mutant');
      copyTree(rootA, rootB);
      mutant.apply(rootB);
    }
    const sides = [
      { name: 'a', bin: resolveRuntime(opt.a), root: rootA },
      { name: 'b', bin: resolveRuntime(opt.b ?? 'node'), root: rootB },
    ];
    const routes = readRoutes(rootA).filter((r) => !NOT_COVERED.includes(r.event));
    const heldOut = opt['held-out'] ? heldOutCases(opt['held-out'], Number(opt.days)) : null;
    let cases = heldOut?.cases ?? readCorpus(opt.corpus);
    if (heldOut && opt.limit) cases = cases.slice(0, Number(opt.limit));
    // The mutants are about the judge, not about breadth: the hand-written cases suffice.
    if (mutant && !heldOut) cases = cases.filter((c) => c.file === 'core.json');
    for (const id of opt.case) if (!cases.some((c) => c.id === id)) throw new InvalidRun(`no corpus case ${id}`);
    if (opt.case.length) cases = cases.filter((c) => opt.case.includes(c.id));
    const onlyHook = mutant ? mutant.hook ?? GUARD : opt.hook;
    const { runs, reached } = planRuns(cases, routes, onlyHook);
    // A tree from before the dispatcher can only be compared hook by hook. A tree
    // whose hooks.json starts a dispatcher it does not have is broken, not old.
    const hasDispatcher = ({ name, root }) => {
      if (existsSync(path.join(root, 'hooks/dispatch.mjs'))) return true;
      if (readFileSync(path.join(root, 'hooks/hooks.json'), 'utf8').includes('dispatch.mjs')) throw new InvalidRun(`side ${name}: hooks.json starts hooks/dispatch.mjs, which is missing`);
      return false;
    };
    const dispatched = (!onlyHook || onlyHook === 'dispatch') && sides.map(hasDispatcher).every(Boolean)
      ? planDispatch(cases, rootA) : null;
    runs.push(...dispatched?.runs ?? []);
    if (runs.length === 0) throw new InvalidRun('no case to run');
    const full = !heldOut && !onlyHook && opt.case.length === 0;

    for (const side of sides) {
      const tooOld = bunRuntimeWarning(/^bun (.+)$/.exec(versionOf(side))?.[1], '--no-env-file');
      if (tooOld && !opt['allow-old-bun']) throw new InvalidRun(`side ${side.name}: ${tooOld} (--allow-old-bun measures anyway)`);
      say(`side ${side.name}: ${versionOf(side)} | CLAUDE_PLUGIN_ROOT=${mutant && side.name === 'b' ? `<mutant ${opt.mutant}>` : side.root} | ${mutant && side.name === 'b' ? 'copy' : treeState(side.root)} | node_modules ${existsSync(path.join(side.root, 'node_modules')) ? 'present' : 'absent'}`);
    }
    say(`normalised before comparing (${NORMALIZERS.length}): ${NORMALIZERS.join('; ')}`);
    say(`not covered: ${NOT_COVERED.join(', ')}`);
    say(`routes (${routes.length}), ${new Set(routes.map((r) => r.hook)).size} hook files:`);
    for (const [route, count] of reached) say(`  ${route.event} ${route.matcher || '*'} ${route.hook}: ${count} cases`);
    say(`through hooks/dispatch.mjs: ${dispatched ? [...dispatched.reached].map(([name, count]) => `${name} ${count} cases`).join(', ') : 'not compared'}`);
    if (heldOut) say(`held-out: ${heldOut.files} transcripts (${heldOut.unreadable} unreadable), ${heldOut.calls} calls, ${heldOut.cases.length} distinct commands, ${cases.length} compared`);
    const gaps = full ? coverageGaps(rootA, runs, reached) : [];
    if (full) for (const [name, count] of dispatched?.reached ?? []) if (count === 0) gaps.push(`dispatcher route ${name}: no case`);
    for (const gap of gaps) say(`COVERAGE GAP ${gap}`);
    if (opt.list) return gaps.length ? 2 : 0;

    const filled = Object.fromEntries(CHANNELS.map((c) => [c, 0]));
    const red = Object.fromEntries(CHANNELS.map((c) => [c, 0]));
    const stale = [];
    let deviations = 0;
    const died = { a: 0, b: 0 };
    /** Case -> hook or dispatcher route -> its answer. Side a suffices: a loss on one side only is a deviation. */
    const answers = new Map(cases.map((entry) => [entry, new Map()]));
    await compareAll({ work, jobs, sharedProject: opt['shared-project'] }, sides, runs, ({ run, a, b, channels }) => {
      answers.get(run.entry).set(run.hook, a.answer);
      for (const c of CHANNELS) if (a[c] !== '') filled[c] += 1;
      if (a.died) died.a += 1;
      if (b.died) died.b += 1;
      // Held-out: hook and keyed mark only, like DEVIATION; the exit text could carry command output.
      if (a.died || b.died) say(`DIED ${run.hook} | case ${run.entry.id}${heldOut ? '' : ` | a ${a.exit} | b ${b.exit}`}`);
      if (!heldOut && run.expect !== null && a.decision !== run.expect) stale.push(`${run.entry.id} / ${run.hook}: declared ${run.expect}, side a gave ${a.decision}`);
      if (channels.length === 0) return;
      deviations += 1;
      for (const c of channels) red[c] += 1;
      say(`DEVIATION ${run.hook} | case ${run.entry.id} | channels ${channels.join(', ')}`);
      if (heldOut) return; // hash and channel names only, never command text or hook output
      say(`    input: ${clip(run.entry.stdin ?? JSON.stringify(run.entry.input ?? run.entry.payload ?? {}), 300)}`);
      for (const c of channels) say(`    ${c} a:\n${indent(clip(a[c]))}\n    ${c} b:\n${indent(clip(b[c]))}`);
    });

    let lostAnswers = 0;
    let compared = 0;
    for (const [name, { checks }] of dispatched ? Object.entries(ROUTES) : []) {
      for (const check of checks.map(({ file }) => path.basename(file, '.mjs'))) {
        let shown = 0;
        for (const [{ id, plugin }, byHook] of answers) {
          const single = byHook.get(check);
          const whole = byHook.get(`dispatch ${name}`);
          if (!single || !whole) continue;
          compared += 1;
          // In a broken tree the guards share one stderr banner per session: the first one writes it.
          const { given, lost } = findAgain(plugin ? { ...single, stderr: '' } : single, whole);
          if (given.length > 0) shown += 1;
          if (lost.length === 0) continue;
          lostAnswers += 1;
          say(`LOST dispatch ${name} | case ${id} | ${check}: ${lost.join(', ')}`);
          if (heldOut) continue; // field names only, never command text or hook output
          for (const field of lost) {
            const missing = field === 'traces' ? single.traces.filter((line) => !whole.traces.includes(line)).join('\n') : single[field];
            say(`    ${field}, check alone:\n${indent(clip(missing))}\n    ${field}, dispatcher:\n${indent(clip([whole[field]].flat().join('\n')))}`);
          }
        }
        // Without such a case nothing above can notice that the dispatcher skips this check.
        if (full && shown === 0) {
          gaps.push(`dispatcher route ${name}: no case with an answer of ${check}`);
          say(`COVERAGE GAP ${gaps.at(-1)}`);
        }
      }
    }
    for (const line of stale) say(`STALE CASE ${line}`);
    say(`channels with content on side a: ${CHANNELS.map((c) => `${c} ${filled[c]}`).join(', ')}`);
    say(`deviations per channel: ${CHANNELS.map((c) => `${c} ${red[c]}`).join(', ')}`);
    const unmeasured = full ? CHANNELS.filter((c) => filled[c] === 0) : [];
    for (const c of unmeasured) say(`NOT MEASURED channel ${c}: no case produced content`);
    say(`hooks that timed out or ended with a status other than 0 or 2: a ${died.a}, b ${died.b}`);
    if (dispatched) say(`answers of single checks missing from the dispatcher's: ${compared ? lostAnswers : 'not compared, no single check ran'}`);
    say(`result: ${runs.length} comparisons, ${deviations} deviations`);
    if (mutant) {
      const others = CHANNELS.filter((c) => c !== mutant.channel && red[c] > 0);
      const caught = red[mutant.channel] > 0 && !(mutant.only && others.length > 0);
      say(`mutant ${opt.mutant}: ${caught ? `caught in channel ${mutant.channel}` : `NOT caught in channel ${mutant.channel} (red: ${others.join(', ') || 'none'})`}`);
      if (!caught) return 2;
    }
    // Two hooks that die the same way are equal in every channel, but nothing was decided.
    if (stale.length || gaps.length || unmeasured.length || lostAnswers > 0 || died.a + died.b > 0) return 2;
    return deviations ? 1 : 0;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`hook-runtime-diff: ${err instanceof InvalidRun || err.code?.startsWith('ERR_PARSE_ARGS') ? err.message : err.stack}\n`);
    process.exitCode = 2;
  }
}
