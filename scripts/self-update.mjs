#!/usr/bin/env node
/**
 * Bring every LOCAL install of Session Orchestrator to the newest version in
 * one command: this clone, the Claude Code plugin, and the Codex plugin.
 *
 * WHY THIS EXISTS: an update was three independent manual acts, and the
 * second one has a silent hole. Measured 2026-10-02 (5.3.0 → 5.4.0, Claude
 * Code 2.1.287): `claude plugin update` succeeded but left the cache WITHOUT
 * node_modules — `claude plugin list --json` carried
 * `noteDetails: [{type: "dependencies-refused"}]` because package.json sets
 * `overrides`. Hooks survive that (no static third-party imports), skill
 * scripts and the MCP server do not. This script reads that state back and
 * installs the runtime dependencies itself.
 *
 * Steps (each skipped when its harness is not installed on this host):
 *   1. repo    — `git fetch <remote>` + `git merge --ff-only <remote>/<branch>`
 *                for the upstream `main` is configured to track (falls back to
 *                origin/main when none is set, #1846), then `npm ci --ignore-scripts`
 *                when HEAD moved or the successful install marker is missing.
 *   2. claude  — `npm pack` this clone and extract it into STAGE_DIR, then
 *                marketplace update + plugin update, then verify version and
 *                runtime dependencies in the reported installPath. The
 *                marketplace must read STAGE_DIR, not this clone: a directory
 *                marketplace on the working checkout copied ALL of it into the
 *                plugin cache — 7557 files instead of 1164, `.env.local`
 *                (NPM_TOKEN) and `.orchestrator/` included (#1515, measured
 *                2026-10-03). The step refuses, naming the remove + add
 *                commands, while ANY directory marketplace reads this clone
 *                or the installed source risks copying environment files (#2452).
 *                GitHub/npm sources update as before, with a one-line hint.
 *   3. codex   — only if the plugin is already installed in Codex (under any
 *                marketplace): re-run scripts/codex-install.mjs, which
 *                installs from the same packed STAGE_DIR (#1518), never from
 *                this clone. Any personal-marketplace `@local` install fails
 *                read-only with the cleanup steps, wherever its source points
 *                (#1608): codex-install would remove it.
 *
 * Never deletes an old plugin cache directory: the running session still
 * loads it until the harness restarts.
 *
 * Exit codes: 0 all steps ok/skipped · 1 usage error · 2 a step failed.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { commandOnPath, spawnNativeSync, windowsShimOnly } from './lib/native-command.mjs';
import { fileURLToPath } from 'node:url';

import { resolveClaudeConfigDir } from './lib/claude-config-dir.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { resolveStageDir, stagePackage } from './lib/plugin-package-stage.mjs';
import { envCopyRisk } from './lib/runtime-readiness.mjs';

const SO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Codex install id; the Claude id is read from the installed entry, because
// the marketplace name is whatever the host registered (`kanevry` per
// .claude-plugin/marketplace.json, `session-orchestrator` on older hosts).
const PLUGIN_ID = 'session-orchestrator@kanevry';
const PLUGIN_NAME = 'session-orchestrator';
const COMMAND_TIMEOUT_MS = 300_000;
// `codex plugin list --available --json` is 2.56 MB on a host with several
// marketplaces (measured 2026-10-02); the 1 MiB default fails with ENOBUFS.
const MAX_BUFFER = 64 * 1024 * 1024;
/** Written into `node_modules` only after `npm ci` succeeded (GH#88). */
const INSTALLED_MARKER = '.so-self-update-installed';
/** Host-local copy of the packed package; the marketplace reads this, never the clone. */
const STAGE_DIR = resolveStageDir();

// Re-exported: tests/scripts/self-update.test.mjs and older callers import it from here.
export { resolveClaudeConfigDir };

const CLAUDE_CONFIG = resolveClaudeConfigDir();
const KNOWN_MARKETPLACES = path.join(CLAUDE_CONFIG.dir, 'plugins', 'known_marketplaces.json');

const realOrResolved = (p) => { try { return realpathSync(p); } catch { return path.resolve(p); } };

/**
 * Registered Claude Code marketplaces from `known_marketplaces.json`, read
 * defensively: a missing or unparseable file yields `null`, never a throw.
 * @param {string} file
 * @returns {Array<{name: string, source: string | undefined, path: string | undefined}> | null}
 */
export function readKnownMarketplaces(file) {
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return Object.entries(raw).map(([name, v]) => ({
    name,
    source: typeof v?.source?.source === 'string' ? v.source.source : undefined,
    path: typeof v?.source?.path === 'string' ? v.source.path : undefined,
  }));
}

/**
 * Names of the `directory` marketplaces that read `dir` (realpath-compared) —
 * whatever they are called.
 * @param {ReturnType<typeof readKnownMarketplaces>} known
 * @param {string} dir
 * @returns {string[]}
 */
export function directoryMarketplacesOn(known, dir) {
  const target = realOrResolved(dir);
  return (known ?? [])
    .filter((m) => m.source === 'directory' && m.path && realOrResolved(m.path) === target)
    .map((m) => m.name);
}

/**
 * Pick the session-orchestrator entry from `claude plugin list --json`.
 * Accepts both the bare-array and the `{plugins: [...]}` shape.
 * @param {unknown} listJson
 * @returns {{version?: string, installPath?: string, enabled?: boolean, noteDetails?: Array<{type?: string}>} | null}
 */
export function findClaudeEntry(listJson) {
  const entries = Array.isArray(listJson) ? listJson : listJson?.plugins;
  if (!Array.isArray(entries)) return null;
  const ours = (e) => typeof e?.id === 'string' && e.id.startsWith(`${PLUGIN_NAME}@`);
  return entries.find((e) => ours(e) && e?.scope === 'user')
    ?? entries.find(ours)
    ?? null;
}

/**
 * Runtime dependencies of the package at `dir` that have no directory under
 * `dir/node_modules`. A presence check, not a version check: its job is to
 * catch the harness having skipped the install entirely.
 * @param {string} dir
 * @returns {string[]}
 */
export function missingRuntimeDeps(dir) {
  const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return Object.keys(pkg.dependencies ?? {})
    .filter((name) => !existsSync(path.join(dir, 'node_modules', name)));
}

function parseArguments(argv) {
  const opts = { dryRun: false, json: false, skipPull: false, help: false };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--skip-pull') opts.skipPull = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw Object.assign(new Error(`Unknown argument '${arg}'. Run with --help.`), { usage: true });
  }
  return opts;
}

const HELP = `Usage: node scripts/self-update.mjs [--dry-run] [--skip-pull] [--json]

Update this clone, the Claude Code plugin and (if installed) the Codex plugin
to the newest Session Orchestrator, and verify each one afterwards.

  --dry-run    Print what would run; change nothing
  --skip-pull  Leave the clone as it is (e.g. right after a release)
  --json       Print the per-step result as JSON
`;

export function makeRunner({ dryRun, json }) {
  const log = (line) => { if (!json) process.stdout.write(`${line}\n`); };
  /** Run a command; read-only queries also run under --dry-run. */
  function run(cmd, args, { cwd = SO_ROOT, mutates = true, env } = {}) {
    const shown = `${cmd} ${args.join(' ')}`;
    if (dryRun && mutates) {
      log(`  [dry-run] ${shown}${cwd === SO_ROOT ? '' : `   (in ${cwd})`}`);
      return { ok: true, stdout: '' };
    }
    const r = spawnNativeSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS, maxBuffer: MAX_BUFFER });
    if (r.error) return { ok: false, detail: `${shown}: ${r.error.message}` };
    if (r.status !== 0) {
      return { ok: false, detail: `${shown} exited ${r.status}: ${(r.stderr || r.stdout || '').trim().slice(-400)}` };
    }
    return { ok: true, stdout: r.stdout };
  }
  return { run, log };
}

function repoVersion(root = SO_ROOT) {
  return JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
}

/**
 * The line `main` is configured to follow (#1846). Read from config, not from
 * `main@{upstream}`, because a remote name may contain `/`. In this repo's
 * clone `origin` is a diverged public snapshot line and `main` tracks `gitlab`.
 * Ceiling: only `refs/heads/<x>` merge refs map to `<remote>/<x>`; anything
 * else (no upstream, a local `.` upstream, a non-branch ref) falls back to
 * `origin/main`, the pre-#1846 behaviour — revisit if a clone tracks a tag.
 */
function mainUpstream(run, root) {
  const read = (key) => {
    const r = run('git', ['config', '--get', key], { cwd: root, mutates: false });
    return r.ok ? r.stdout.trim() : '';
  };
  const remote = read('branch.main.remote');
  const merge = read('branch.main.merge');
  if (remote && remote !== '.' && merge.startsWith('refs/heads/')) {
    return { remote, ref: `${remote}/${merge.slice('refs/heads/'.length)}`, configured: true };
  }
  return { remote: 'origin', ref: 'origin/main', configured: false };
}

// The marker belongs to a successful install at one revision. A manual pull
// can change HEAD independently. Avoid reading a symlink, pipe or oversized file.
function installedAt(marker, revision) {
  try {
    const stat = lstatSync(marker);
    return stat.isFile() && stat.size <= 66 && readFileSync(marker, 'utf8').trim() === revision;
  } catch {
    return false;
  }
}

/**
 * The repo step. `ctx.root` exists for tests (a tmp clone); production passes nothing.
 */
export function updateRepo({ run: invoke, log }, opts, ctx = {}) {
  const { root = SO_ROOT } = ctx;
  // A package under node_modules would otherwise update its enclosing project.
  // Linked worktrees have a .git file, so a directory check would reject them.
  if (!existsSync(path.join(root, '.git'))) {
    return { step: 'repo', status: 'failed', detail: 'Run update:local from the plugin clone. Update npm installations with npm.' };
  }
  // --skip-pull still lets the plugin steps run, so it also requires the clone.
  if (opts.skipPull) return { step: 'repo', status: 'skipped', detail: '--skip-pull' };
  // A hook's repository-local variables override cwd. Keep transport settings
  // and use the same clean environment for every query, fetch, merge and ci.
  const local = invoke('git', ['rev-parse', '--local-env-vars'], { cwd: root, mutates: false });
  if (!local.ok) return { step: 'repo', status: 'failed', detail: local.detail };
  const keys = new Set(local.stdout.trim().split(/\r?\n/));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !keys.has(key.toUpperCase())));
  const run = (cmd, args, options) => invoke(cmd, args, { ...options, env });
  const top = run('git', ['rev-parse', '--show-toplevel'], { cwd: root, mutates: false });
  if (!top.ok || !top.stdout.trim() || realOrResolved(top.stdout.replace(/\r?\n$/, '')) !== realOrResolved(root)) {
    return { step: 'repo', status: 'failed', detail: 'The Git working tree must be rooted at the plugin clone.' };
  }
  const before = run('git', ['rev-parse', 'HEAD'], { cwd: root, mutates: false });
  if (!before.ok) return { step: 'repo', status: 'failed', detail: before.detail };
  const branch = run('git', ['branch', '--show-current'], { cwd: root, mutates: false }).stdout?.trim();
  if (branch !== 'main') {
    return { step: 'repo', status: 'failed', detail: `clone is on '${branch}', not main — switch or use --skip-pull` };
  }
  const up = mainUpstream(run, root);
  log(`repo: fetching ${up.remote} and fast-forwarding main to ${up.ref}`
    + (up.configured ? ' (configured upstream)' : ' (no upstream configured for main — falling back to origin/main)'));
  for (const [cmd, args] of [['git', ['fetch', up.remote]], ['git', ['merge', '--ff-only', up.ref]]]) {
    const r = run(cmd, args, { cwd: root });
    if (!r.ok) return { step: 'repo', status: 'failed', detail: r.detail };
  }
  const after = run('git', ['rev-parse', 'HEAD'], { cwd: root, mutates: false });
  if (!after.ok) return { step: 'repo', status: 'failed', detail: after.detail };
  const revision = after.stdout.trim();
  const moved = before.stdout !== after.stdout;
  // GH#88: `moved` and a present `node_modules` say nothing about whether the
  // last `npm ci` finished — after a failed one the next run saw HEAD unmoved
  // and reported "already current". The marker exists only after a successful
  // install: removed before `npm ci` runs, written after it succeeds. A clone
  // installed before this marker existed pays one extra `npm ci`.
  const installedMarker = path.join(root, 'node_modules', INSTALLED_MARKER);
  if (moved || !installedAt(installedMarker, revision)) {
    if (!opts.dryRun) {
      try {
        rmSync(installedMarker, { force: true });
      } catch (err) {
        // A marker that survives a failed install would hide that failure.
        return { step: 'repo', status: 'failed', detail: `cannot remove install marker ${installedMarker}: ${err.message}` };
      }
    }
    // npm_config_ignore_scripts can override the clone's .npmrc (GH#96, SEC-020).
    const r = run('npm', ['ci', '--ignore-scripts'], { cwd: root });
    if (!r.ok) return { step: 'repo', status: 'failed', detail: r.detail };
    if (!opts.dryRun) {
      try {
        mkdirSync(path.dirname(installedMarker), { recursive: true });
        writeFileSync(installedMarker, `${revision}\n`, 'utf8');
      } catch (err) {
        log(`repo: warning — npm ci succeeded but the install marker could not be written (${err.message}); the next run installs again`);
      }
    }
  }
  return { step: 'repo', status: 'ok', detail: `${repoVersion(root)}${moved ? ' (updated)' : ' (already current)'}` };
}

/** Marketplace name the packed copy registers under (its own marketplace.json). */
function packedMarketplaceName(root) {
  try {
    return JSON.parse(readFileSync(path.join(root, '.claude-plugin', 'marketplace.json'), 'utf8')).name || 'kanevry';
  } catch {
    return 'kanevry';
  }
}

/**
 * Windows: an npm global install leaves only a .cmd/.bat shim on PATH, which
 * spawnNativeSync cannot start. That is a failed update, not an absent CLI:
 * reporting `skipped` would end with exit 0 and "restart to load the new
 * version" although nothing was updated (#1743, review note 462440).
 * @param {string} bin
 */
const SHIM_ONLY = (bin) => `${bin} is installed only as a .cmd/.bat shim, which this updater cannot start without a shell; `
  + `update the plugin from ${bin} itself (#1743)`;

/**
 * The Claude Code step. `ctx` exists for tests (tmp config dir, tmp clone,
 * no PATH lookup); production passes nothing.
 */
export function updateClaude({ run, log }, opts, ctx = {}) {
  const {
    soRoot = SO_ROOT,
    stageDir = STAGE_DIR,
    knownMarketplacesFile = KNOWN_MARKETPLACES,
    ignoredConfigDir = CLAUDE_CONFIG.ignored,
    hasClaude = () => commandOnPath('claude'),
    claudeShimOnly = () => windowsShimOnly('claude'),
  } = ctx;
  const fail = (detail) => ({ step: 'claude', status: 'failed', detail });
  if (!hasClaude()) return claudeShimOnly() ? fail(SHIM_ONLY('claude')) : { step: 'claude', status: 'skipped', detail: 'claude not on PATH' };
  if (ignoredConfigDir) {
    log(`claude: ignoring relative CLAUDE_CONFIG_DIR '${ignoredConfigDir}' — reading ${knownMarketplacesFile}`);
  }
  const stage = () => stagePackage({
    soRoot, stageDir, run, log: (line) => log(`claude: ${line}`), dryRun: opts.dryRun,
  });

  const parseEntry = (r) => {
    if (!r.ok) return { error: r.detail };
    try { return { entry: findClaudeEntry(JSON.parse(r.stdout)) }; } catch (e) {
      return { error: `plugin list --json unparseable: ${e.message}` };
    }
  };
  // Installed-check first: with nothing installed there is nothing to guard,
  // and the refusal below would replace the host's stage dir for no install (#1519).
  const before = parseEntry(run('claude', ['plugin', 'list', '--json'], { mutates: false }));
  if (before.error) return fail(before.error);
  if (!before.entry) return { step: 'claude', status: 'skipped', detail: `${PLUGIN_NAME} not installed` };

  const known = readKnownMarketplaces(knownMarketplacesFile);
  const refuseSource = (leaking, reason) => {
    // Stage first so the `add` target named below exists.
    const staged = stage();
    const packedName = packedMarketplaceName(soRoot);
    // A marketplace already holding the packed copy's name (e.g. a GitHub
    // `kanevry`) would make `marketplace add <stage>` fail on the taken name.
    const sameName = known?.find((m) => m.name === packedName);
    const nameTaken = sameName && !leaking.includes(packedName)
      && !(sameName.source === 'directory' && sameName.path && realOrResolved(sameName.path) === realOrResolved(stageDir));
    const removes = [...leaking, ...(nameTaken ? [packedName] : [])]
      .map((n) => `claude plugin marketplace remove ${n}`).join(' && ');
    return fail(
      `directory marketplace ${leaking.map((n) => `'${n}'`).join(', ')} ${reason}. Re-register once: ${removes} && `
      + `claude plugin marketplace add ${stageDir} && claude plugin install ${PLUGIN_NAME}@${packedName}`
      + (staged.ok ? '' : ` (staging failed: ${staged.detail})`)
      + '\nAlternatively, use scripts/load-worktree.mjs to prepare a clean load worktree and register it.',
    );
  };
  const leaking = directoryMarketplacesOn(known, soRoot);
  if (leaking.length > 0) {
    return refuseSource(leaking, 'reads this clone — the plugin cache becomes a full copy incl. .env.local (#1515)');
  }

  const pluginId = before.entry.id;
  const marketplace = pluginId.slice(pluginId.indexOf('@') + 1);
  const reg = known?.find((m) => m.name === marketplace);
  const fromStage = reg?.source === 'directory' && !!reg.path && realOrResolved(reg.path) === realOrResolved(stageDir);

  if (fromStage) {
    const staged = stage();
    if (!staged.ok) return fail(staged.detail);
  } else {
    log(known
      ? `claude: marketplace '${marketplace}' reads ${reg?.path ?? reg?.source ?? 'an unknown source'}; to install this clone instead, register the packed copy at ${stageDir}`
      : `claude: ${knownMarketplacesFile} unreadable — cannot check the marketplace source; the packed-copy path is ${stageDir}`);
  }

  log(`claude: refreshing marketplace '${marketplace}' and plugin ${pluginId}`);
  for (const args of [['plugin', 'marketplace', 'update', marketplace], ['plugin', 'update', pluginId]]) {
    // The installed source can be another checkout. Recheck after the marketplace refresh.
    if (!fromStage && reg?.source === 'directory') {
      const risk = reg.path ? envCopyRisk(reg.path) : 'has no readable source path';
      if (risk) return refuseSource([marketplace], `is unsafe — ${risk}`);
    }
    const r = run('claude', args);
    if (!r.ok) return fail(r.detail);
  }
  const after = parseEntry(run('claude', ['plugin', 'list', '--json'], { mutates: false }));
  if (after.error) return fail(after.error);
  const entry = after.entry;
  if (!entry) return fail(`${pluginId} disappeared from plugin list after the update`);
  if (!entry.installPath || !existsSync(entry.installPath)) return fail(`installPath missing: ${entry.installPath}`);
  const missing = missingRuntimeDeps(entry.installPath);
  if (missing.length > 0) {
    const refused = (entry.noteDetails ?? []).some((n) => n?.type === 'dependencies-refused');
    log(`claude: ${missing.length} runtime deps missing${refused ? ' (harness refused the install)' : ''} — installing`);
    // The packed copy carries no .npmrc, so the repo's ignore-scripts=true
    // (SEC-020) has to travel as a flag.
    const r = run('npm', ['ci', '--omit=dev', '--ignore-scripts'], { cwd: entry.installPath });
    if (!r.ok) return fail(r.detail);
    const still = opts.dryRun ? [] : missingRuntimeDeps(entry.installPath);
    if (still.length > 0) return fail(`still missing after npm ci: ${still.join(', ')}`);
  }
  const want = repoVersion(soRoot);
  if (entry.version !== want && fromStage && !opts.dryRun) {
    // The source IS this clone's packed copy, so a different version means
    // the update did not take effect — not that a remote is behind.
    return fail(`update did not take effect: installed ${entry.version}, packed ${want}`);
  }
  const lag = entry.version !== want && !fromStage
    ? `; clone is ${want} — marketplace '${marketplace}' source is not at it yet` : '';
  return {
    step: 'claude',
    status: 'ok',
    detail: `${entry.version}${missing.length ? `, installed ${missing.length} missing deps` : ''}${lag}`,
  };
}

/**
 * Installed session-orchestrator rows of the human `codex plugin list` table
 * (`PLUGIN  STATUS  VERSION  SOURCE`, columns padded with 2+ spaces). The id
 * carries whatever marketplace installed it — `session-orchestrator@local`
 * from the personal marketplace (#1608) — so the name must end at `@` or the
 * column gap: `session-orchestrator-foo@x` is a different plugin.
 * @param {string | undefined} listText
 * @returns {Array<{id: string, marketplace: string | undefined, source: string | undefined}>}
 */
function findCodexInstalls(listText) {
  const row = new RegExp(`^${PLUGIN_NAME}(?:@(\\S+))?\\s+installed\\b`);
  return (listText ?? '').split(/\r?\n/).flatMap((raw) => {
    const line = raw.trim();
    const m = row.exec(line);
    if (!m) return [];
    const cols = line.split(/\s{2,}/);
    return [{ id: cols[0], marketplace: m[1], source: cols.length > 2 ? cols.at(-1) : undefined }];
  });
}

/**
 * The Codex step. `ctx` exists for tests (tmp clone, no PATH lookup);
 * production passes nothing.
 */
export function updateCodex({ run, log }, opts, ctx = {}) {
  const { soRoot = SO_ROOT, hasCodex = () => commandOnPath('codex'), codexShimOnly = () => windowsShimOnly('codex') } = ctx;
  if (!hasCodex()) {
    return codexShimOnly()
      ? { step: 'codex', status: 'failed', detail: SHIM_ONLY('codex') }
      : { step: 'codex', status: 'skipped', detail: 'codex not on PATH' };
  }
  const list = run('codex', ['plugin', 'list'], { mutates: false });
  if (!list.ok) return { step: 'codex', status: 'failed', detail: list.detail };
  const installs = findCodexInstalls(list.stdout);
  if (installs.length === 0) {
    return { step: 'codex', status: 'skipped', detail: 'plugin not installed in Codex (install: node scripts/codex-install.mjs)' };
  }
  // `@local` comes from the personal marketplace
  // (~/.agents/plugins/marketplace.json), whose directory source Codex caches
  // whole, a checkout's .env.local included (#1518). codex-install would remove
  // `@local` — a re-registration the operator owns — so this step only names
  // the cleanup (same steps as codex-install's personal-marketplace hint),
  // wherever the source points: run from a worktree it is the main checkout,
  // not soRoot, and a source match would let codex-install remove it (#1608).
  const local = installs.find((i) => i.marketplace === 'local');
  if (local) {
    const link = local.source ? `the link '${local.source}'` : 'its source link';
    return {
      step: 'codex',
      status: 'failed',
      detail: `${local.id} is installed from the personal marketplace${local.source ? ` via '${local.source}'` : ''} `
        + `— its Codex cache copies the whole directory, a checkout's .env.local included (#1518). Clean up once: `
        + `(1) node scripts/codex-install.mjs (installs ${PLUGIN_ID} from the packed copy, then removes ${local.id}); `
        + `(2) remove that entry from ~/.agents/plugins/marketplace.json; (3) delete ${link} if it is a symlink; `
        + `(4) after restarting Codex, delete the old cache folders under ~/.codex/plugins/cache/local/.`,
    };
  }
  log('codex: re-running codex-install');
  const r = run(process.execPath, [path.join(soRoot, 'scripts', 'codex-install.mjs'), '--json']);
  if (!r.ok) return { step: 'codex', status: 'failed', detail: r.detail };
  if (opts.dryRun) return { step: 'codex', status: 'ok', detail: 'dry-run' };
  try {
    return { step: 'codex', status: 'ok', detail: JSON.parse(r.stdout).pluginVersion };
  } catch {
    return { step: 'codex', status: 'ok', detail: 'installed (version not reported)' };
  }
}

function main(opts) {
  const io = makeRunner(opts);
  const results = [];
  // Order matters: the Codex installer installs FROM this clone, so the clone
  // must be current first. A failed repo step stops the chain for that reason.
  results.push(updateRepo(io, opts));
  if (results[0].status !== 'failed') {
    results.push(updateClaude(io, opts));
    results.push(updateCodex(io, opts));
  }
  const ok = results.every((r) => r.status !== 'failed');
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok, dryRun: opts.dryRun, results }, null, 2)}\n`);
  } else {
    io.log('');
    for (const r of results) io.log(`  ${r.status.padEnd(7)} ${r.step.padEnd(7)} ${r.detail}`);
    io.log(ok
      ? '\nRestart Claude Code / Codex to load the new version. Old cache folders stay until then — delete them only after the restart.'
      : '\nA step failed (a failed repo step skips the plugin steps). Fix it and re-run — every step is idempotent.');
  }
  return ok ? 0 : 2;
}

if (isMainModule(import.meta.url)) {
  try {
    const opts = parseArguments(process.argv.slice(2));
    if (opts.help) process.stdout.write(HELP);
    else process.exitCode = main(opts);
  } catch (error) {
    process.stderr.write(`ERROR: ${error.message}\n`);
    process.exitCode = error.usage ? 1 : 2;
  }
}
