#!/usr/bin/env node
/**
 * quality-sweep-emit.mjs — records one `orchestrator.quality_sweep.completed`
 * event at the end of the housekeeping `quality-sweep` step (#2391), and tells
 * that step which `quality.autonomy` applies on this host.
 *
 * The sweep itself is skill prose (`skills/session-start/references/quality-sweep.md`):
 * it runs `/security deps`, discovery probes, `/repo-audit` and the quality
 * pulse, files or fixes what it found, then calls this CLI with its counters.
 * The record is what `maintenance-due-banner.mjs` (`quality-sweep` signal) and
 * `scripts/quality-pulse.mjs` read as "a sweep ran" — the only evidence that
 * counts (`.claude/rules/verification-before-completion.md`).
 *
 *   node scripts/quality-sweep-emit.mjs --mode propose --found 4 \
 *     --issues-created 2 --fixed 0 --skipped 2 --skipped-reason duplicate
 *   node scripts/quality-sweep-emit.mjs --show-autonomy --json
 *
 * Payload, COUNTS AND CLOSED SETS ONLY (the ledger may be POSTed to a
 * webhook, same posture as `security-emit.mjs`): `mode`, `found`,
 * `issues_created`, `fixed`, `skipped`, `skipped_reasons` (codes from
 * {@link SKIP_REASONS}, deduplicated and sorted). No package name, advisory id,
 * path or issue text can reach the record.
 *
 * Validation is by hand, not zod: the two sibling emitters (`emit-event.mjs`,
 * `security-emit.mjs`) validate by hand, and a top-level zod import would turn
 * a plugin copy without `node_modules` into an import crash instead of a
 * usage message.
 *
 * Exit codes (`.claude/rules/cli-design.md`):
 *   0  event recorded (or `--show-autonomy` / `--help` printed)
 *   1  usage or input error — bad flag, bad counter, a payload that
 *      contradicts its mode, or no git checkout to record into; nothing written
 *   2  system error — the event write failed
 */

import { resolve } from 'node:path';
import { isMainModule } from './lib/is-main-module.mjs';
import { hookProgram } from './lib/program-lookup.mjs';
import { spawnSync } from './lib/native-command.mjs';
import { gitEnv, QUALITY_SWEEP_EVENT } from './lib/quality-pulse/tier.mjs';
import { QUALITY_AUTONOMY_VALUES, resolveQualityAutonomy } from './lib/config/quality-autonomy.mjs';

/**
 * Why a finding got neither a new issue nor a fix. A closed set, so the
 * record stays free of finding text and the reasons stay countable.
 *
 * Every finding ends in exactly ONE bucket — a new issue, a fix, or skipped —
 * so `issues_created + fixed + skipped === found`. A major bump, a refactor, a
 * CVE without a fixed version or a safe fix whose gates went red is therefore
 * not "skipped": it becomes an issue and counts in `issues_created`.
 */
export const SKIP_REASONS = Object.freeze([
  'declined', // the operator dropped it when asked (interactive sessions only)
  'duplicate', // an open issue already carries the finding's fingerprint
  'false-positive', // the session checked it against the code and it does not hold
  'mode-report', // quality.autonomy is `report`: summary only
  'parked', // raised as an owner question instead of filed (public tracker, owner class)
]);

const COUNTERS = /** @type {const} */ ([
  ['found', '--found'],
  ['issues_created', '--issues-created'],
  ['fixed', '--fixed'],
  ['skipped', '--skipped'],
]);

const USAGE = `quality-sweep-emit — record one ${QUALITY_SWEEP_EVENT} event

USAGE
  node scripts/quality-sweep-emit.mjs --mode <mode> --found <n> --issues-created <n>
       --fixed <n> --skipped <n> [--skipped-reason <code>]... [--repo-root <path>] [--json]
  node scripts/quality-sweep-emit.mjs --show-autonomy [--json]

FLAGS
  --mode <mode>             ${QUALITY_AUTONOMY_VALUES.join(' | ')} — the autonomy the sweep ran with
  --found <n>               findings the sweep saw, duplicates included;
                            must equal issues-created + fixed + skipped
  --issues-created <n>      new issues filed (0 under report)
  --fixed <n>               findings fixed in this session (only under act)
  --skipped <n>             findings that got neither a new issue nor a fix
  --skipped-reason <code>   why; repeat per code. Required when --skipped > 0.
                            ${SKIP_REASONS.join(', ')}
  --repo-root <path>        checkout whose ledger receives the event (default: the
                            git top level of the current directory)
  --show-autonomy           print the effective quality.autonomy and its source
                            (SO_QUALITY_AUTONOMY > owner.yaml quality.autonomy > propose);
                            records nothing
  --json                    machine-readable output on stdout
  -h, --help                show this help

EXIT CODES
  0  recorded (or printed)   1  usage or input error, nothing written   2  write failed
`;

/**
 * Validate the sweep counters into the event payload. Pure; never throws.
 *
 * @param {{mode?: unknown, found?: unknown, issues_created?: unknown, fixed?: unknown,
 *   skipped?: unknown, skipped_reasons?: unknown}} raw
 * @returns {{ok: true, payload: {mode: string, found: number, issues_created: number,
 *   fixed: number, skipped: number, skipped_reasons: string[]}} | {ok: false, errors: string[]}}
 */
export function buildSweepPayload(raw) {
  const errors = [];
  const mode = typeof raw?.mode === 'string' ? raw.mode.trim().toLowerCase() : '';
  if (!QUALITY_AUTONOMY_VALUES.includes(mode)) {
    errors.push(`mode must be one of ${QUALITY_AUTONOMY_VALUES.join(', ')}, got ${JSON.stringify(raw?.mode ?? null)}`);
  }

  /** @type {Record<string, number>} */
  const counts = {};
  for (const [key] of COUNTERS) {
    const v = raw?.[key];
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN;
    if (!Number.isSafeInteger(n) || n < 0) errors.push(`${key} must be a whole number ≥ 0, got ${JSON.stringify(v ?? null)}`);
    else counts[key] = n;
  }

  const reasonsIn = raw?.skipped_reasons ?? [];
  const reasons = [];
  if (!Array.isArray(reasonsIn)) {
    errors.push('skipped_reasons must be a list');
  } else {
    for (const r of reasonsIn) {
      if (typeof r === 'string' && SKIP_REASONS.includes(r)) {
        if (!reasons.includes(r)) reasons.push(r);
      } else {
        errors.push(`unknown skipped reason ${JSON.stringify(r)} (allowed: ${SKIP_REASONS.join(', ')})`);
      }
    }
  }
  reasons.sort();

  if (errors.length === 0) {
    // Contradictions the prose can produce and a reader could not untangle.
    const sum = counts.issues_created + counts.fixed + counts.skipped;
    if (sum !== counts.found) {
      errors.push(`issues_created + fixed + skipped (${sum}) must equal found (${counts.found}): every finding ends in exactly one bucket`);
    }
    if (mode === 'report' && counts.issues_created > 0) errors.push('mode report files no issues, but issues_created > 0');
    if (mode !== 'act' && counts.fixed > 0) errors.push(`only mode act fixes, but mode ${mode} has fixed > 0`);
    if (counts.skipped > 0 && reasons.length === 0) errors.push('skipped > 0 needs at least one --skipped-reason');
    if (counts.skipped === 0 && reasons.length > 0) errors.push('a skipped reason was given, but skipped is 0');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    payload: {
      mode,
      found: counts.found,
      issues_created: counts.issues_created,
      fixed: counts.fixed,
      skipped: counts.skipped,
      skipped_reasons: reasons,
    },
  };
}

/**
 * The checkout's top level — the same root `scripts/quality-pulse.mjs` reads,
 * so writer and readers agree on the ledger (`eventsFilePath` then maps a
 * linked worktree to its main checkout for both). `null` when git cannot say.
 *
 * @param {string} dir
 * @returns {string|null}
 */
function gitTopLevel(dir) {
  try {
    const r = spawnSync(hookProgram('git', dir), ['-C', dir, 'rev-parse', '--show-toplevel'], {
      env: gitEnv(),
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const top = r.status === 0 && typeof r.stdout === 'string' ? r.stdout.trim() : '';
    return top === '' ? null : top;
  } catch {
    return null;
  }
}

/**
 * Parse argv. Repeated `--skipped-reason` accumulates; every other flag may
 * appear once.
 *
 * @param {string[]} argv
 * @returns {{ok: true, flags: Record<string, any>} | {ok: false, error: string}}
 */
function parseArgv(argv) {
  const valueFlags = new Map([
    ['--mode', 'mode'],
    ['--repo-root', 'repoRoot'],
    ...COUNTERS.map(([key, flag]) => [flag, key]),
  ]);
  const flags = { skipped_reasons: [], json: false, help: false, showAutonomy: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') flags.json = true;
    else if (arg === '-h' || arg === '--help') flags.help = true;
    else if (arg === '--show-autonomy') flags.showAutonomy = true;
    else if (arg === '--skipped-reason' || valueFlags.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) return { ok: false, error: `${arg} needs a value` };
      i += 1;
      if (arg === '--skipped-reason') flags.skipped_reasons.push(value);
      else {
        const key = valueFlags.get(arg);
        if (flags[key] !== undefined) return { ok: false, error: `${arg} given twice` };
        flags[key] = value;
      }
    } else {
      return { ok: false, error: `unknown argument ${JSON.stringify(arg)}` };
    }
  }
  return { ok: true, flags };
}

/**
 * The host's effective `quality.autonomy`, with owner.yaml loader errors
 * first among the warnings: a lost owner.yaml value means `propose`, which can
 * be wider than the `report` the operator wrote.
 *
 * @param {{loadOwnerConfig?: () => {config: object|null, errors?: string[]}}} deps
 * @param {Record<string, string|undefined>} env
 * @returns {Promise<{autonomy: string, source: string, warnings: string[]}>}
 */
async function hostAutonomy(deps, env) {
  let loaded;
  try {
    loaded = deps.loadOwnerConfig
      ? deps.loadOwnerConfig()
      : (await import('./lib/owner-yaml.mjs')).loadOwnerConfig();
  } catch (err) {
    loaded = { config: null, errors: [`owner.yaml could not be loaded: ${err?.message ?? err}`] };
  }
  const resolved = resolveQualityAutonomy({ env, ownerConfig: loaded?.config ?? null });
  const loaderErrors = Array.isArray(loaded?.errors) ? loaded.errors : [];
  resolved.warnings.unshift(...loaderErrors.map((e) => `owner.yaml: ${e}`));
  return resolved;
}

/**
 * @param {string[]} argv
 * @param {{cwd?: string, env?: Record<string, string|undefined>,
 *   stdout?: {write: Function}, stderr?: {write: Function},
 *   topLevel?: (dir: string) => string|null,
 *   loadOwnerConfig?: () => {config: object|null, errors?: string[]},
 *   emit?: (type: string, payload: object, opts: {repoRoot: string}) => Promise<void>}} [deps]
 * @returns {Promise<{exitCode: number}>}
 */
export async function main(argv, deps = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    stdout = process.stdout,
    stderr = process.stderr,
    topLevel = gitTopLevel,
  } = deps;
  const diag = (msg) => stderr.write(`quality-sweep-emit: ${msg}\n`);

  const parsed = parseArgv(Array.isArray(argv) ? argv : []);
  if (!parsed.ok) {
    diag(`${parsed.error}\nRun with --help for usage.`);
    return { exitCode: 1 };
  }
  const { flags } = parsed;
  if (flags.help) {
    stdout.write(USAGE);
    return { exitCode: 0 };
  }

  if (flags.showAutonomy) {
    const resolved = await hostAutonomy(deps, env);
    for (const w of resolved.warnings) diag(`warning: ${w}`);
    stdout.write(flags.json ? `${JSON.stringify(resolved)}\n` : `${resolved.autonomy} (${resolved.source})\n`);
    return { exitCode: 0 };
  }

  const built = buildSweepPayload({
    mode: flags.mode,
    found: flags.found,
    issues_created: flags.issues_created,
    fixed: flags.fixed,
    skipped: flags.skipped,
    skipped_reasons: flags.skipped_reasons,
  });
  if (!built.ok) {
    diag(`nothing recorded:\n  - ${built.errors.join('\n  - ')}`);
    return { exitCode: 1 };
  }

  // #2497: the record must not claim more autonomy than this host grants. An
  // `act` record with fixes on a `propose` host made the ledger show changes
  // the host never allowed, and no reader could tell. A narrower mode (a
  // `report` run on a `propose` host) is a legitimate choice and passes.
  // Warnings go out on every path (#2505 N3): a broken owner.yaml falls back to
  // `propose`, and a record written next to it must not stay silent about that.
  const allowed = await hostAutonomy(deps, env);
  for (const w of allowed.warnings) diag(`warning: ${w}`);
  if (QUALITY_AUTONOMY_VALUES.indexOf(built.payload.mode) > QUALITY_AUTONOMY_VALUES.indexOf(allowed.autonomy)) {
    diag(`nothing recorded: mode ${built.payload.mode} is wider than this host's quality.autonomy ${allowed.autonomy} (${allowed.source}); run the sweep with the autonomy --show-autonomy prints`);
    return { exitCode: 1 };
  }

  const start = flags.repoRoot !== undefined ? resolve(cwd, flags.repoRoot) : cwd;
  const repoRoot = topLevel(start);
  if (repoRoot === null) {
    // A writer must not invent a ledger: a typo'd path would otherwise be
    // CREATED by the event writer's mkdir.
    diag(`nothing recorded: ${start} is not inside a git checkout`);
    return { exitCode: 1 };
  }

  try {
    const emit = deps.emit ?? (await import('./lib/events.mjs')).emitEvent;
    await emit(QUALITY_SWEEP_EVENT, built.payload, { repoRoot });
  } catch (err) {
    diag(`event write failed: ${err?.message ?? err}`);
    return { exitCode: 2 };
  }
  if (flags.json) stdout.write(`${JSON.stringify({ ok: true, event: QUALITY_SWEEP_EVENT, repo_root: repoRoot, ...built.payload })}\n`);
  else stdout.write(`recorded ${QUALITY_SWEEP_EVENT} (${built.payload.mode}: found ${built.payload.found}, issues ${built.payload.issues_created}, fixed ${built.payload.fixed}, skipped ${built.payload.skipped})\n`);
  return { exitCode: 0 };
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then(
    ({ exitCode }) => {
      // exitCode, not exit(): stdout on a macOS pipe is async and would be cut off.
      process.exitCode = exitCode;
    },
    (err) => {
      process.stderr.write(`quality-sweep-emit: unexpected error: ${err?.stack ?? err}\n`);
      process.exitCode = 2;
    },
  );
}
