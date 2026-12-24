#!/usr/bin/env node
/**
 * run-quality-gate.mjs — Run quality gate checks and output structured JSON results.
 * Port of run-quality-gate.sh (issue #218). Preserves all 4 variants and the same
 * CLI surface / JSON output shape / exit codes.
 *
 * Usage:
 *   node scripts/run-quality-gate.mjs --variant <variant> [options]
 *
 * Flags:
 *   --variant <v>            Required. baseline | incremental | full-gate | per-file
 *   --config <json-or-file>  Config JSON string or path to JSON file
 *                            (from parse-config output). When omitted, command
 *                            defaults from the policy file or built-in defaults apply.
 *   --files <f1,f2,...>      Comma-separated file list (incremental + per-file).
 *   --session-start-ref <r>  Git ref for diff base (incremental, to find changed files).
 *   --ledger-root <path>     Repo root the telemetry event is pinned to (and the
 *                            root session attribution is read from). Only the
 *                            pre-push hook passes it; see the emission block below.
 *   --receipt                full-gate only (#1897): read a receipt for the same
 *                            content tree and gate definition instead of running
 *                            the suite again (envelope and event carry
 *                            `reused_from`), and write one after a green run on
 *                            an unchanged tree. See scripts/lib/gate-receipt.mjs.
 *                            On a local miss and a clean tree it also asks the
 *                            navigator gate-run ledger (gate `so:full-gate`,
 *                            LSO#961) and records each real run there (`gruen`
 *                            only after three real passes; a skipped check
 *                            records nothing); without navigator (absent,
 *                            SO_NAVIGATOR_BIN=off) output and exit code are
 *                            unchanged.
 *                            Opt-in: the Quality wave and session-end pass it
 *                            (in the working copy; their records carry no
 *                            provenance and never answer pre-push, ceiling C12).
 *                            With a usable `--ledger-root` (a git repo), the
 *                            receipt store is that repo's, not the cwd's.
 *   --receipt-check          full-gate only: read-only probe for the pre-push
 *                            reader. On a CLEAN tree, looks up a `pushed-tree`
 *                            receipt (ceiling C12) under the any-node gate
 *                            definition (ceiling C9) and, on a hit, publishes it
 *                            like `--receipt` reuse (exit 0).
 *                            On any miss: one stderr line, no stdout, no event,
 *                            nothing run or written, exit 10. Never asks
 *                            navigator (ceiling C11).
 *   --receipt-record         full-gate only, write-only: the pre-push hook's
 *                            local fallback in its temp clone. Never reads a
 *                            receipt and never touches navigator; always runs
 *                            the suite. After a green run on an unchanged clean
 *                            tree it writes a `pushed-tree` receipt (with the
 *                            any-node key) into the `--ledger-root` store — only
 *                            when that store belongs to a DIFFERENT checkout
 *                            than the cwd; otherwise it warns and writes
 *                            nothing. Combined with `--receipt` or
 *                            `--receipt-check`: usage error, exit 1.
 *   --pushed-sha <sha>       40- or 64-hex commit id; the emitted
 *                            `orchestrator.quality_gate.*` event carries it as
 *                            `pushed_sha`. Any other value is warned and ignored.
 *   -h, --help               Show this help and exit.
 *
 * Exit codes:
 *   0 — pass (or informational; non-blocking variants always exit 0)
 *   1 — script error (bad arguments, missing dependencies)
 *   2 — gate failed (full-gate only: typecheck/test/lint errors)
 *  10 — `--receipt-check` miss (no receipt, dirty tree, or any error)
 * 124 — the gate sub-script exceeded the wall-clock ceiling and its whole
 *       process GROUP was killed (SIGTERM→SIGKILL). Same value coreutils
 *       `timeout(1)` uses. Applies to EVERY variant, including the otherwise
 *       non-blocking ones: a killed gate measured nothing, so reporting it as
 *       0 would be a false green (Epic #1425 A3).
 *
 * The gate sub-scripts in scripts/lib/gates/ are NOT reimplemented here; they are
 * invoked via spawnInGroup() using argv (a detached group on POSIX) with the
 * required env vars.
 *
 * References:
 *   scripts/run-quality-gate.sh                  — original shell orchestrator
 *   scripts/lib/quality-gates-policy.mjs         — loadQualityGatesPolicy, resolveCommand
 *   scripts/lib/common.mjs                       — die, warn, findProjectRoot
 *   scripts/lib/gates/gate-{baseline,incremental,full,per-file}.mjs
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { die, warn } from './lib/common.mjs';
import { loadQualityGatesPolicy, resolveCommand } from './lib/quality-gates-policy.mjs';
import { emitEvent, sessionAttribution } from './lib/events.mjs';
import { getProjectDir } from './lib/platform.mjs';
import {
  admitSuiteCounts,
  collectDebugArtifacts,
  gateDurationsFromEnvelope,
  joinGateKillFields,
  publishGateOutcome,
  resolveGateTimeoutMs,
} from './lib/gates/gate-helpers.mjs';
import { buildCommandSignature, spawnInGroup } from './lib/process-group.mjs';
import { resolveWaveNumber } from './lib/quality-gate-wave.mjs';
import { readProcessLocalSessionIds } from './lib/session-identity/own-session.mjs';
import { resolveOwnLockRootFor } from './lib/own-lock-root.mjs';
import { admitRerunSkipped, gateKillFields } from './lib/quality-gate.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { resolveStage0Skips, runSetupPrecheck } from './lib/setup-precheck.mjs';
import { spawn } from './lib/native-command.mjs';
import {
  contentTree,
  createNavigatorLedger,
  findReceipt,
  gateDefinition,
  gateDefinitionAnyNode,
  gateDefinitionCanonical,
  headState,
  isForeignReceiptStore,
  isStandaloneCheckout,
  PUSHED_TREE_CONTEXT,
  ledgerKey,
  receiptStorePath,
  navigatorGateDef,
  navigatorVerdict,
  writeReceipt,
} from './lib/gate-receipt.mjs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));
const GATES_DIR = join(__dirname, 'lib', 'gates');

/** The plugin's own version, part of a receipt's gate definition (#1897). */
function pluginVersion() {
  try {
    return String(JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

const VALID_VARIANTS = ['baseline', 'incremental', 'full-gate', 'per-file'];

/**
 * Ceiling on the gate sub-script's captured stdout. A gate writes one JSON line
 * (5-line command tails + ≤50 debug artifacts), so this is effectively
 * unreachable — it exists only so a pathological gate cannot be killed
 * mid-write by the default 1 MiB spawnSync cap.
 */
const GATE_STDOUT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * Head-room between the ceiling the gate's OWN commands run under
 * (`resolveGateTimeoutMs()`, applied per command inside `runCheck`) and the one
 * this wrapper applies to the gate sub-script as a whole.
 *
 * The inner cap must fire FIRST: it kills exactly the wedged command and still
 * lets the gate print its JSON envelope, name the failing check on stderr and
 * exit 2. This outer cap is the backstop for the case the inner one cannot
 * reach — a gate wedged outside `runCheck`, or a kill ladder that left a
 * survivor holding the pipe open.
 *
 * Named ceiling (BV-004): 60 s. It only has to cover one full SIGTERM→grace→
 * SIGKILL→verify ladder (`DEFAULT_KILL_GRACE_MS` 10 s + 0.5 s verify + 1 s
 * deadline slack ≈ 11.5 s) plus the gate's own JSON write. Revisit if the grace
 * period is ever raised past ~45 s.
 */
const GATE_OUTER_TIMEOUT_RESERVE_MS = 60_000;

const DEFAULT_TEST_CMD = 'npm test';
const DEFAULT_TYPECHECK_CMD = 'npm run typecheck';
const DEFAULT_LINT_CMD = 'npm run lint';

// Gate sub-script mapping
const GATE_SCRIPT = {
  baseline:    join(GATES_DIR, 'gate-baseline.mjs'),
  incremental: join(GATES_DIR, 'gate-incremental.mjs'),
  'full-gate': join(GATES_DIR, 'gate-full.mjs'),
  'per-file':  join(GATES_DIR, 'gate-per-file.mjs'),
};


// ---------------------------------------------------------------------------
// Command resolution — policy-file-first (#183), then config, then defaults
// ---------------------------------------------------------------------------

/**
 * Resolve a command string from:
 *   1. quality-gates policy file (.orchestrator/policy/quality-gates.json)
 *   2. Session Config passed via --config (JSON string or file path)
 *   3. Built-in default
 *
 * Mirrors extract_command() in run-quality-gate.sh.
 *
 * @param {object|null} policy
 * @param {"test"|"typecheck"|"lint"} policyKey
 * @param {string} configKey   e.g. "test-command"
 * @param {object|null} configJson  parsed --config JSON (or null)
 * @param {string} defaultCmd
 * @returns {string}
 */
function extractCommand(policy, policyKey, configKey, configJson, defaultCmd) {
  // 1. Policy file takes precedence
  const fromPolicy = resolveCommand(policy, policyKey, '');
  if (fromPolicy) return fromPolicy;

  // 2. Session Config
  if (configJson !== null && typeof configJson === 'object') {
    const val = configJson[configKey];
    if (val && typeof val === 'string' && val !== 'null') return val;
  }

  // 3. Built-in default
  return defaultCmd;
}

/**
 * The gate-definition inputs of a run in `repoRoot` (#1897) — the single
 * source `main()` and the pre-push reader both hash, so their keys cannot
 * drift apart. Commands resolve policy file → `configJson` → built-in default.
 *
 * @param {{ repoRoot: string, configJson?: object|null, variant?: string, node?: string }} opts
 * @returns {{ variant: string, typecheck: string, test: string, lint: string, node: string, plugin: string }}
 */
export function resolveDefinitionInputs({ repoRoot, configJson = null, variant = 'full-gate', node = process.version }) {
  const policy = loadQualityGatesPolicy(repoRoot);
  const configured = {
    typecheck: extractCommand(policy, 'typecheck', 'typecheck-command', configJson, DEFAULT_TYPECHECK_CMD),
    test: extractCommand(policy, 'test', 'test-command', configJson, DEFAULT_TEST_CMD),
    lint: extractCommand(policy, 'lint', 'lint-command', configJson, DEFAULT_LINT_CMD),
  };
  // A policy file's `skip` is the owner's; only the Session Config can carry stage 0's.
  const measured = resolveStage0Skips({ repoRoot, commands: configured });
  const pick = (key) => (resolveCommand(policy, key, '') ? configured[key] : measured[key]);
  return {
    variant,
    typecheck: pick('typecheck'),
    test: pick('test'),
    lint: pick('lint'),
    node,
    plugin: pluginVersion(),
  };
}

/** A full commit id (SHA-1 or SHA-256), the only `--pushed-sha` accepted. */
const PUSHED_SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

/** Exit code of a `--receipt-check` miss. */
const RECEIPT_CHECK_MISS_EXIT = 10;

/**
 * Lift the suite counts out of a gate sub-script's JSON stdout envelope (#954).
 *
 * This function is the ENVELOPE ADAPTER only. The numeric admission policy —
 * which triples count as a measurement and which are refused — lives once in
 * {@link admitSuiteCounts} (`scripts/lib/gates/gate-helpers.mjs`, #967 item 2),
 * shared with `suiteCountsFromOutput` in `scripts/lib/quality-gate.mjs`. Before
 * that split, the same `counts` field was written under two different policies
 * and a consumer had to know both to read one number.
 *
 * The four rejections that stay here are envelope-shaped, not numeric:
 *
 *   1. stdout is absent or not parseable JSON;
 *   2. `test` is not an object. Every variant emits `test` as an object since
 *      #1457 pkt 12, but only `gate-full.mjs` puts counts in it —
 *      `gate-{baseline,incremental,per-file}.mjs` publish `{ status, …kill
 *      ladder }` only, which {@link admitSuiteCounts} refuses for lack of a
 *      finite `passed` / `total`;
 *   3. the test gate was skipped (`status` neither `pass` nor `fail`);
 *   4. the test COMMAND was detected as a stub (`echo …` / no-op) — a stub's
 *      output parses to 0/0, which would be a fabricated zero.
 *
 * `failed` is NO LONGER derived here. Since #967 item 1 `gate-full.mjs`
 * publishes it explicitly, so the whole `test` object is handed through and
 * `admitSuiteCounts`'s `passed + failed === total` check becomes a real guard
 * against producer/consumer envelope drift instead of an identity that a local
 * `total - passed` derivation could never fail.
 *
 * Never throws — a malformed envelope yields `null`.
 *
 * @param {string} stdout — the gate sub-script's captured stdout.
 * @returns {{ passed: number, failed: number, total: number }|null}
 */
function suiteCountsFromGateStdout(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const test = parsed.test;
  if (test === null || typeof test !== 'object' || Array.isArray(test)) return null;
  if (test.status !== 'pass' && test.status !== 'fail') return null;
  if (parsed.stubbed && typeof parsed.stubbed === 'object' && parsed.stubbed.test) return null;

  return admitSuiteCounts(test);
}

/**
 * Lift `test.failed_files` out of a gate sub-script's JSON stdout envelope.
 *
 * Envelope adapter, same posture as {@link suiteCountsFromGateStdout}: it
 * decides only whether a NAMED-FILE measurement exists, never what the names
 * mean. `null` — never `[]` — for every non-measurement, so the caller OMITS
 * the key instead of publishing an empty array that reads as "no file failed".
 *
 * Only `gate-full.mjs` publishes the key, and only when the runner printed a
 * file-level summary; every other variant's `test` object carries only
 * `status` and the kill ladder.
 *
 * Never throws.
 *
 * @param {string} stdout — the gate sub-script's captured stdout.
 * @returns {string[]|null}
 */
function failedFilesFromGateStdout(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const files = parsed?.test?.failed_files;
  if (!Array.isArray(files) || files.length === 0) return null;
  const named = files.filter((f) => typeof f === 'string' && f.trim());
  return named.length > 0 ? named : null;
}

/**
 * Lift `test.rerun` (`{ files, status }`) out of a gate sub-script's JSON
 * stdout envelope (#1673). Only `gate-full.mjs` publishes it, and only when it
 * re-ran timeout-only failures. `null` for every other case. Never throws.
 *
 * @param {string} stdout — the gate sub-script's captured stdout.
 * @returns {{ files: string[], status: 'pass'|'fail' }|null}
 */
function rerunFromGateStdout(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const rerun = parsed?.test?.rerun;
  if (!rerun || !Array.isArray(rerun.files) || (rerun.status !== 'pass' && rerun.status !== 'fail')) return null;
  const files = rerun.files.filter((f) => typeof f === 'string' && f.trim());
  return files.length > 0 ? { files, status: rerun.status } : null;
}

/**
 * Lift `test.rerun_skipped` — why a red test step got NO serial re-run
 * (#1673 telemetry) — out of a gate sub-script's JSON stdout envelope, through
 * the shared `admitRerunSkipped()` rule. `null` when absent, inadmissible or
 * unparseable. Never throws.
 *
 * @param {string} stdout — the gate sub-script's captured stdout.
 * @returns {string|null}
 */
function rerunSkippedFromGateStdout(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  try {
    return admitRerunSkipped(JSON.parse(stdout)?.test?.rerun_skipped);
  } catch {
    return null;
  }
}

/**
 * The reporting variants — they exit 0 even after a failing check, so their
 * event NAME never carries the check verdict (#1459). `full-gate` exits non-zero
 * on a failing check, so the name already says it there.
 */
const REPORTING_VARIANTS = new Set(['baseline', 'incremental', 'per-file']);

/**
 * Did any check of a reporting-variant envelope fail? (#1487 point 3)
 *
 * Three states, never two — the same absent-is-not-zero contract as `counts`:
 *   - `true`  — `typecheck` or `test` carries `status: 'fail'` (a killed command
 *               is published as `fail` too, see `runCheck`);
 *   - `false` — both command objects are present, neither is stubbed, at least
 *               one actually `pass`ed and none failed — the envelope MEASURED
 *               that nothing failed;
 *   - `null`  — the envelope is unparseable or a command object is missing or
 *               carries an unknown status, a command is a stub (echo/noop
 *               reports `pass` without running), or both were skipped. The
 *               caller then OMITS the key: a
 *               default `false` would read as "measured green" for a run that
 *               measured nothing.
 *
 * Never throws.
 *
 * @param {string} stdout — the gate sub-script's captured stdout.
 * @returns {boolean|null}
 */
function checkFailedFromGateStdout(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  const statuses = ['typecheck', 'test'].map((name) => parsed?.[name]?.status);
  if (statuses.includes('fail')) return true;
  if (parsed?.stubbed?.typecheck || parsed?.stubbed?.test) return null;
  if (!statuses.every((st) => st === 'pass' || st === 'skip')) return null;
  return statuses.includes('pass') ? false : null;
}

/**
 * Name every skipped check and why (#2230). A run in which NO check ran gets
 * `verdict: 'skipped'`: nothing was verified, so it never counts as passed.
 * An envelope without a skip is returned byte for byte.
 *
 * @param {string} stdout   the gate envelope about to be published
 * @param {{typecheck: string, test: string, lint: string}} commands  as resolved
 * @param {string} repoRoot
 * @param {Record<string, unknown>|null} configJson  to name a replaced stage-0 `skip`
 * @returns {{ stdout: string, nothingRan: boolean, notes: string[] }}
 */
function annotateSkippedChecks(stdout, commands, repoRoot, configJson) {
  const replaced = ['typecheck', 'test', 'lint']
    .filter((name) => configJson?.[`${name}-command`] === 'skip' && commands[name] !== 'skip');
  // A command from the policy file replaced nothing that stage 0 wrote.
  const policy = replaced.length > 0 ? loadQualityGatesPolicy(repoRoot) : null;
  const notes = replaced
    .filter((name) => !resolveCommand(policy, name, ''))
    .map((name) => `${name}: stage 0 wrote "skip", a script exists now, ran "${commands[name]}"`);
  const unchanged = { stdout, nothingRan: false, notes };
  let envelope;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    return unchanged;
  }
  const names = ['typecheck', 'test', 'lint'].filter((name) => envelope?.[name]?.status);
  const skipped = names.filter((name) => envelope[name].status === 'skip');
  if (skipped.length === 0 && notes.length === 0) return unchanged;
  const measured = new Map(runSetupPrecheck({ repoRoot }).items.map((i) => [i.key, i]));
  envelope.skipped_checks = Object.fromEntries(
    skipped.map((name) => {
      if (commands[name] !== 'skip') return [name, 'not run for this file selection'];
      const item = measured.get(name);
      // The owner's own `skip` is named here only, not warned about on every run.
      const why = item?.status === 'detected'
        ? `: a "${name}" script exists, config says skip`
        : item ? `: ${item.reason}` : '';
      return [name, `no check (${name}-command is "skip")${why}`];
    }),
  );
  const nothingRan = names.length > 0 && skipped.length === names.length;
  if (nothingRan) envelope.verdict = 'skipped';
  if (notes.length > 0) envelope.notes = notes;
  return { stdout: `${JSON.stringify(envelope)}\n`, nothingRan, notes };
}

/**
 * Validate and resolve the `--ledger-root` flag (see the telemetry block below).
 *
 * Only the pre-push hook passes this, and it hands over a path the gate then
 * WRITES to — so a typo must not silently create an `.orchestrator/metrics/`
 * tree somewhere arbitrary. The check is therefore two-part: the value must be
 * an existing DIRECTORY, and it must already contain an `.orchestrator/`
 * directory — the marker of a root this harness has already been initialised in.
 *
 * The alternative check (`git rev-parse --show-toplevel` with cwd = that path,
 * compared against the value) is rejected on cost: it spawns a process on every
 * gate run to prove a property two `statSync` calls already prove. The one case
 * it accepts and this one rejects — a git root that has never run the
 * orchestrator — is precisely the case with no ledger to pin to.
 *
 * A bad value NEVER crashes the gate: it warns once on stderr and returns
 * `null`, which restores the previous resolution
 * (`CLAUDE_PROJECT_DIR ?? CODEX_PROJECT_DIR ?? repoRoot`) at the call sites.
 * The gate's exit code is the authoritative output; telemetry is best-effort.
 *
 * @param {string} value — raw flag value (`''` when the flag was not passed).
 * @returns {string|null} absolute, validated root — or `null` to fall back.
 */
function resolveLedgerRoot(value) {
  const raw = (value || '').trim();
  if (!raw) return null;
  const abs = resolve(raw);
  try {
    if (statSync(abs).isDirectory() && statSync(join(abs, '.orchestrator')).isDirectory()) {
      return abs;
    }
  } catch { /* falls through to the warn below */ }
  warn(
    `--ledger-root '${raw}' is not an initialised project root ` +
    '(existing directory containing .orchestrator/) — falling back to the default ' +
    'telemetry destination.',
  );
  return null;
}

/**
 * The checkout holding THIS session's lock, or `null` when no lock carries a
 * process-local session id (#1730 Pkt 3). The id comes from the process-local
 * witness only, never from `session.lock` itself — a peer may own that.
 *
 * @param {string} cwd
 * @returns {string|null}
 */
function ownLockRegisterRoot(cwd) {
  for (const sessionId of readProcessLocalSessionIds({ env: process.env, hookInput: null })) {
    const { root, source } = resolveOwnLockRootFor({ sessionId, cwd });
    if (source !== 'none') return root;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main — the CLI body. Guarded below so a bare `import()` runs none of it.
// ---------------------------------------------------------------------------

async function main() {
  // Argument parsing
  const argv = process.argv.slice(2);

  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(
      'Usage: run-quality-gate.mjs --variant <variant> [--config <json-or-file>] ' +
      '[--files <file1,file2,...>] [--session-start-ref <ref>] [--ledger-root <path>] [--receipt] ' +
      '[--receipt-check | --receipt-record] [--pushed-sha <sha>]\n\n' +
      'Variants: baseline, incremental, full-gate, per-file\n\n' +
      'Options (full-gate only):\n' +
      '  --receipt          reuse a green run on the same content tree and gate definition; record one\n' +
      '  --receipt-check    read-only: on a clean tree, publish a pushed-tree receipt under the\n' +
      '                     any-node gate definition (exit 0), otherwise exit 10; never runs the suite\n' +
      '  --receipt-record   write-only (pre-push temp clone): always run the suite, never read a\n' +
      '                     receipt or navigator; after a green run on a clean tree write a pushed-tree\n' +
      '                     receipt into a --ledger-root store of another checkout\n' +
      '  --pushed-sha <sha> 40/64-hex commit id carried as `pushed_sha` in the gate event\n\n' +
      'The test command\'s exit code decides the verdict; when it exits 0 while its output counts\n' +
      'failed tests, the full gate reports that as one stderr line and as `test.failed_despite_pass`.\n\n' +
      'Exit codes:\n' +
      '  0 — pass (non-blocking variants always exit 0)\n' +
      '  1 — script error (bad arguments, missing dependencies, --receipt-record with\n' +
      '      --receipt or --receipt-check)\n' +
      '  2 — gate failed (full-gate only)\n' +
      '  10 — --receipt-check miss (no receipt, dirty tree, or any error); nothing ran\n' +
      '  124 — gate timed out; its process group was killed (SIGTERM→SIGKILL)\n',
    );
    process.exit(0);
  }

  let variant = '';
  let config = '';
  let files = '';
  let sessionStartRef = '';
  let ledgerRootArg = '';
  let receipt = false;
  let receiptCheck = false;
  let receiptRecord = false;
  let pushedShaArg = '';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case '--variant':
        if (i + 1 >= argv.length) die('Missing value for --variant');
        variant = argv[++i];
        break;
      case '--config':
        if (i + 1 >= argv.length) die('Missing value for --config');
        config = argv[++i];
        break;
      case '--files':
        if (i + 1 >= argv.length) die('Missing value for --files');
        files = argv[++i];
        break;
      case '--session-start-ref':
        if (i + 1 >= argv.length) die('Missing value for --session-start-ref');
        sessionStartRef = argv[++i];
        break;
      case '--ledger-root':
        if (i + 1 >= argv.length) die('Missing value for --ledger-root');
        ledgerRootArg = argv[++i];
        break;
      case '--receipt':
        receipt = true;
        break;
      case '--receipt-check':
        receiptCheck = true;
        break;
      case '--receipt-record':
        receiptRecord = true;
        break;
      case '--pushed-sha':
        if (i + 1 >= argv.length) die('Missing value for --pushed-sha');
        pushedShaArg = argv[++i];
        break;
      default:
        die(`Unknown argument: ${arg}`);
    }
  }

  if (!variant) die('Missing required argument: --variant');
  if (!VALID_VARIANTS.includes(variant)) {
    die(`Invalid variant: '${variant}' (allowed: ${VALID_VARIANTS.join(', ')})`);
  }
  // `--receipt-record` is write-only; beside a reader, a read could answer the
  // run it exists to force (#1897 F2), so the mix is a usage error.
  if (receiptRecord && (receipt || receiptCheck)) {
    die(`--receipt-record cannot be combined with ${receipt ? '--receipt' : '--receipt-check'}`);
  }
  if (receiptRecord && variant !== 'full-gate') {
    warn(`--receipt-record applies to full-gate only; ignored for '${variant}'`);
    receiptRecord = false;
  }
  if (receipt && variant !== 'full-gate') {
    warn(`--receipt applies to full-gate only; ignored for '${variant}'`);
    receipt = false;
  }
  if (receiptCheck && variant !== 'full-gate') {
    warn(`--receipt-check applies to full-gate only; ignored for '${variant}'`);
    receiptCheck = false;
  }
  // The read-only probe never writes, so it overrides a `--receipt` beside it.
  if (receiptCheck) receipt = false;
  let pushedSha = null;
  if (pushedShaArg !== '') {
    if (PUSHED_SHA.test(pushedShaArg)) pushedSha = pushedShaArg;
    else warn(`--pushed-sha '${pushedShaArg}' is not a 40- or 64-hex commit id; ignored`);
  }

  const repoRoot = process.cwd();

  // Parse --config (JSON string or file path)
  let configJson = null;
  if (config) {
    if (existsSync(config)) {
      try {
        // Windows PowerShell 5.1 `Set-Content -Encoding utf8` writes a BOM, which
        // JSON.parse rejects; the gate then ran the npm defaults instead (#1612).
        configJson = JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, ''));
      } catch (err) {
        warn(`Could not parse config file '${config}': ${err.message}; using defaults`);
      }
    } else {
      try {
        configJson = JSON.parse(config);
      } catch {
        warn('Config is neither a valid file path nor valid JSON; using defaults');
      }
    }
  }

  // One derivation for the commands AND the receipt key (#1897).
  const definitionInputs = resolveDefinitionInputs({ repoRoot, configJson, variant });
  const TYPECHECK_CMD = definitionInputs.typecheck;
  const TEST_CMD      = definitionInputs.test;
  const LINT_CMD      = definitionInputs.lint;

  // ---------------------------------------------------------------------------
  // Gate dispatch — shell-out to existing gate-*.mjs sub-scripts
  // ---------------------------------------------------------------------------

  const gatePath = GATE_SCRIPT[variant];

  if (!existsSync(gatePath)) {
    die(`Gate script not found: ${gatePath}`);
  }

  // Resolved BEFORE the spawn (it used to sit beside the telemetry block below):
  // the gate-process ledger the spawn writes is pinned to the same root as the
  // event, for the same reason — see the spawn's `repoRoot` comment.
  const ledgerRoot = resolveLedgerRoot(ledgerRootArg);

  // `npm_config_loglevel` is INHERITED by every descendant, and the pre-push hook
  // invokes this script as `npm run --silent quality-gate` — which sets it to
  // `silent`. That level then reached the gate's own children: `npm pack
  // --dry-run` emitted ZERO `npm notice` lines instead of 818 (measured
  // 2026-08-22), so the release leakage test saw an empty listing, and several
  // validate-plugin/e2e tests that shell out to npm went red the same way. Every
  // one of them passes under a bare `npm test` and fails only INSIDE the gate,
  // which is the hardest shape to diagnose and cost an hour of chasing phantoms.
  //
  // Pinned rather than deleted: an explicit level makes the gate's children
  // independent of how the gate itself was invoked. `--silent` still does its real
  // job — keeping THIS process's stdout to the single JSON envelope — because the
  // children's output is captured by `runCheck`, never streamed.
  /**
   * Per-command wall-clock ceiling for PATH B (#1425 A3 / #1432).
   *
   * Precedence, highest first:
   *   1. `SO_GATE_TIMEOUT_MS` — the OPERATOR override. It is inherited by every
   *      descendant, so a gate child that re-derives the ceiling gets the same
   *      answer; `resolveGateTimeoutMs()` already reads it.
   *   2. Session Config `gate.timeout-path-b-ms` — the COMMITTED default.
   *   3. `DEFAULT_GATE_TIMEOUT_MS` (900 000), via `resolveGateTimeoutMs()`.
   *
   * Published to the gate sub-script as `GATE_TIMEOUT_MS` — a DIFFERENT name from
   * the operator override on purpose: writing the resolved value back into
   * `SO_GATE_TIMEOUT_MS` would make a committed default indistinguishable from an
   * operator decision for every process further down the tree.
   */
  const configuredGateTimeoutMs = (() => {
    const block = configJson !== null && typeof configJson === 'object' ? configJson.gate : null;
    const raw = block && typeof block === 'object' ? block['timeout-path-b-ms'] : undefined;
    return Number.isFinite(raw) && raw > 0 ? raw : null;
  })();
  const operatorTimeoutOverride = (process.env.SO_GATE_TIMEOUT_MS || '').trim() !== '';
  const commandTimeoutMs = operatorTimeoutOverride || configuredGateTimeoutMs === null
    ? resolveGateTimeoutMs()
    : configuredGateTimeoutMs;

  // Gate-process REGISTER root: `--ledger-root` > project-dir env > this
  // session's own lock root > cwd. The env rung stays ahead of the lock so a
  // sandboxed test that only sets CLAUDE_PROJECT_DIR never writes register lines
  // into the checkout. The lock rung is #1730 Pkt 3: a Bash child gets no
  // CLAUDE_PROJECT_DIR (measured 2026-10-22), so a session whose lock sits in a
  // linked worktree while its shell cwd is the main checkout (or the reverse)
  // wrote the register at the cwd, and the reapers — which read at the session
  // root — never saw it. `source: 'none'` (no lock carries our id) keeps cwd.
  const gateLedgerRoot =
    ledgerRoot ?? process.env.CLAUDE_PROJECT_DIR ?? process.env.CODEX_PROJECT_DIR ??
    ownLockRegisterRoot(repoRoot) ?? repoRoot;

  const env = {
    ...process.env,
    npm_config_loglevel: 'notice',
    TYPECHECK_CMD,
    TEST_CMD,
    LINT_CMD,
    GATE_TIMEOUT_MS: String(commandTimeoutMs),
    // Same resolution the wrapper uses for its OWN spawn (`--ledger-root` > repo
    // root): the gate sub-scripts pass it to runCheck() so every register line of
    // one gate run lands in ONE ledger (#1425 A4, W5 fix-pass).
    GATE_LEDGER_ROOT: gateLedgerRoot,
    FILES: files,
    SESSION_START_REF: sessionStartRef,
  };

  // The gate sub-script runs as the LEADER OF ITS OWN PROCESS GROUP under a
  // wall-clock ceiling (Epic #1425 A3). Before this, `spawnSync('node', [gatePath])`
  // had NO timeout at all and no group semantics: a wedged `tsgo` or vitest worker
  // two levels down was reparented to PPID 1 and kept its memory (2026-09-20: four
  // such orphans, up to 8.0 GB RSS each, host at 13 % free).
  //
  // stdout is PIPED (not inherited) so the suite counts the gate already computed
  // can be lifted straight off its JSON envelope into telemetry (#954) instead of
  // travelling as prose through the STATE.md header. Both skill readers select
  // the last matching flat event by semantic_session_id + wave_number; there is
  // no platform field on the payload. Count fallback (wave-loop step 7: this
  // wave's own gate output; session end: the STATE.md header) is limited to
  // pre-#954 sessions, gates outside the event wrapper, or missing wave
  // attribution (see docs/events-schema.md).
  // The envelope is re-emitted
  // verbatim below, so the stdout contract is unchanged — a gate sub-script writes
  // exactly one JSON line at the very end (its own child commands are captured by
  // `runCheck`), so nothing streamed before and nothing streams now.
  //
  // stderr stays INHERITED, and that is why `spawnFn` is overridden here rather
  // than left at its default: `spawnInGroup` merges stdout and stderr into one
  // capture, which would interleave the gate's failure disclosure (hundreds of
  // lines, #1149) into the single JSON document every consumer parses off stdout.
  // Handing it a child with `stderr: 'inherit'` leaves `child.stderr` null, the
  // module's own `child.stderr?.on(…)` a no-op, and the gate's warnings live on
  // the operator's terminal exactly as before.
  // argv preserves spaces and apostrophes on POSIX and Windows.
  const gateCommand = [process.execPath, gatePath];
  // Derived from the SAME resolved per-command ceiling published as
  // `GATE_TIMEOUT_MS` above — not from `resolveGateTimeoutMs()` a second time.
  // The outer cap must stay strictly ABOVE the inner one so the inner kill fires
  // first and the gate can still print its envelope; re-deriving here would leave
  // the outer cap at the 900 000 default while a committed
  // `gate.timeout-path-b-ms` above it made the inner cap the later of the two.
  const gateTimeoutMs = commandTimeoutMs + GATE_OUTER_TIMEOUT_RESERVE_MS;

  // Receipt (#1897, opt-in `--receipt`): a green Full Gate on the same content
  // tree and gate definition stands in for this run. The stored envelope is
  // published with `reused_from` and nothing is spawned; the event below carries
  // the same field, so the reuse is never silent. Its debug-artifact scan is
  // redone: it depends on `--session-start-ref`, which is not in the key.
  //
  // Navigator gate-run ledger (LSO#961): only on a local miss AND a clean tree
  // (`ledgerKey`), so the SO-local store keeps answering first and a dirty tree
  // never spawns navigator. A navigator hit has no stored envelope; it is
  // synthesized from the three commands — truthful, because only three real
  // passes are ever written as `gruen` (`navigatorVerdict`). Without navigator
  // every byte below is what it was. Ceilings: scripts/lib/gate-receipt.mjs.
  //
  // Store root (ceiling C10): with a `--ledger-root` that is a git repo (the
  // pre-push hook's real checkout) receipts live in ITS store, because the
  // tree under test is a temp clone whose `.git` is deleted on exit. The
  // content tree, the navigator key and the spawn stay on the cwd `repoRoot`.
  const storeRoot = ledgerRoot !== null && receiptStorePath(ledgerRoot) !== null ? ledgerRoot : repoRoot;

  // `--receipt-check` (pre-push reader): any-node key, clean tree only, never
  // navigator (C9, C11). A miss — any error included — exits 10 before
  // anything is published, emitted, spawned or written.
  let checkHit = null;
  if (receiptCheck) {
    let reason;
    try {
      const tree = contentTree(repoRoot);
      if (tree === null) reason = 'no content tree';
      else if (headState(repoRoot)?.tree !== tree) reason = 'working tree is not clean';
      else {
        checkHit = findReceipt({
          repoRoot: storeRoot, tree, definition: gateDefinitionAnyNode(definitionInputs), anyNode: true, context: PUSHED_TREE_CONTEXT,
        });
        if (!checkHit) reason = `no pushed-tree receipt for content tree ${tree.slice(0, 12)}`;
      }
    } catch (err) {
      checkHit = null;
      reason = `error: ${err?.message ?? err}`;
    }
    if (!checkHit) {
      process.stderr.write(`ℹ receipt check missed: ${reason} (#1897)\n`);
      process.exit(RECEIPT_CHECK_MISS_EXIT);
    }
  }

  // `--receipt-record` (pre-push temp clone, #1897 F2/M1): no read of any kind
  // — neither the SO store nor navigator — so it can never pass a push the probe
  // rejected; it only mints a `pushed-tree` record (C12) after the run, and only
  // on a clean tree whose store belongs to a FOREIGN checkout (the real repo).
  // In the working copy itself the store root is the cwd, and a working-copy
  // run must not mint a pushed-tree record (F1).
  let recordTree = null;
  if (receiptRecord) {
    let reason = null;
    try {
      const tree = contentTree(repoRoot);
      if (tree === null) reason = 'no content tree';
      else if (headState(repoRoot)?.tree !== tree) reason = 'working tree is not clean';
      // A1 (#1897 review): a linked worktree shares its main checkout's store,
      // so compare STORES and require a standalone cwd repo. Ceiling C12: a
      // second full clone used as a working copy still passes both checks.
      else if (!isStandaloneCheckout(repoRoot)) reason = 'cwd is a linked worktree, not a standalone clone';
      else if (!isForeignReceiptStore(storeRoot, repoRoot)) reason = 'no --ledger-root store of another checkout';
      else recordTree = tree;
    } catch (err) {
      reason = `error: ${err?.message ?? err}`;
    }
    if (recordTree === null) warn(`--receipt-record writes no receipt: ${reason} (#1897)`);
  }

  const receiptDefinition = receipt ? gateDefinition(definitionInputs) : null;
  const treeBefore = receipt ? contentTree(repoRoot) : null;
  const found = receipt ? findReceipt({ repoRoot: storeRoot, tree: treeBefore, definition: receiptDefinition }) : null;
  const navigator = receipt && !found ? createNavigatorLedger() : null;
  const navKey = navigator?.enabled ? ledgerKey(repoRoot, treeBefore) : null;
  const navGateDef = navKey ? navigatorGateDef(gateDefinitionCanonical(definitionInputs)) : null;
  const navHit = navKey ? navigator.read({ key: navKey, gateDef: navGateDef }) : null;
  let reusedFrom = null;
  let reusedEnvelope = null;
  if (checkHit) {
    reusedFrom = { tree: checkHit.tree, at: checkHit.at, host: checkHit.host, key: 'any-node' };
    reusedEnvelope = checkHit.envelope;
  } else if (found) {
    reusedFrom = { tree: found.tree, at: found.at };
    reusedEnvelope = found.envelope;
  } else if (navHit) {
    reusedFrom = { tree: navKey.tree, at: navHit.eintrag.zeit, source: 'navigator', entry_sha256: navHit.entry_sha256 };
    reusedEnvelope = {
      variant,
      typecheck: { status: 'pass', command: TYPECHECK_CMD },
      test: { status: 'pass', command: TEST_CMD },
      lint: { status: 'pass', command: LINT_CMD },
      stubbed: {},
    };
  }
  if (reusedFrom) {
    const via = reusedFrom.source === 'navigator' ? ' in the navigator gate-run ledger' : '';
    process.stderr.write(`ℹ Full Gate not re-run: receipt${via} for content tree ${reusedFrom.tree.slice(0, 12)} from ${reusedFrom.at} (#1897)\n`);
  }
  // The navigator `zeit` is the run start (ceiling C5).
  const startedAt = Date.now();
  // Monotonic twin of `startedAt` for every measured duration (#2197, #2266): a
  // wall-clock step during a gate must not bend the event or the navigator record.
  const startedMono = performance.now();

  const result = reusedFrom !== null ? {
    pid: 0,
    exitCode: 0,
    timedOut: false,
    survivors: [],
    killSignals: [],
    fullOutput: `${JSON.stringify({ ...reusedEnvelope, debug_artifacts: collectDebugArtifacts(sessionStartRef), reused_from: reusedFrom })}\n`,
  } : await spawnInGroup(gateCommand, {
    cwd: repoRoot,
    env,
    timeoutMs: gateTimeoutMs,
    maxOutputBytes: GATE_STDOUT_MAX_BUFFER_BYTES,
    // The ledger is what the orphan reaper (#1425 B) reads to tell its OWN gate
    // processes from every other `node` on the host, so it is pinned to the same
    // root the telemetry is — under the pre-push hook the tree the gate runs in
    // is deleted seconds later, and the record with it.
    repoRoot: gateLedgerRoot,
    commandSignature: buildCommandSignature(gateCommand),
    // The OWNER the ledger records, from the PROCESS-LOCAL witness only — the same
    // rule `scripts/lib/quality-gate.mjs` follows for the gate commands it spawns
    // (`.claude/rules/identity-and-locks.md`: rank witnesses, never union them).
    // `.orchestrator/session.lock` is deliberately NOT consulted: it is a
    // repo-GLOBAL artefact any session in this working copy may hold, so reading
    // it would stamp a PEER's id onto our own gate process and point the orphan
    // reaper (#1425 B) at the wrong owner. No witness → `null`, which the ledger
    // records as "owner unknown" — the state every record carried before this.
    sessionId: [...readProcessLocalSessionIds({ env: process.env, hookInput: null })][0] ?? null,
    // stdin is IGNORED, not inherited. A gate sub-script reads no stdin, but a
    // DETACHED child is in its own process group and is therefore not the
    // terminal's foreground group: the first read from an inherited TTY earns it
    // SIGTTIN, which stops the whole group until the outer ceiling kills it. An
    // ignored stdin turns that hang into an immediate EOF.
    spawnFn: (command, args, options) => spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'inherit'] }),
  });

  // `pid: -1` is `spawnInGroup`'s spawn-failure channel (it never rejects).
  if (result.pid === -1) {
    die(`Failed to run gate script: ${result.fullOutput.trim()}`);
  }

  // On timeout the child was KILLED before it could write its envelope, so its
  // capture is at best a partial JSON document. Publishing that would hand every
  // stdout consumer a parse error where a named failure belongs; publishing the
  // partial text AND an envelope would break the one-document contract. So the
  // capture goes to stderr, where the operator can still read it, and stdout
  // carries a complete `gate-timeout` envelope instead.
  //
  // The DECISION lives in `publishGateOutcome` (gate-helpers.mjs) and only the
  // WRITES live here: this branch needs a real 16-minute gate to reach, so while
  // the decision was inline it was pinned by nothing.
  const outcome = publishGateOutcome({ result, variant, timeoutMs: gateTimeoutMs });
  const gateStdout = result.timedOut ? '' : result.fullOutput;
  if (outcome.stderr) process.stderr.write(outcome.stderr);
  const published = annotateSkippedChecks(outcome.stdout ?? '', definitionInputs, repoRoot, configJson);
  if (published.stdout) process.stdout.write(published.stdout);
  for (const note of published.notes) warn(note);
  if (published.nothingRan) warn('quality gate SKIPPED, not passed: no check ran (see skipped_checks)');
  for (const line of outcome.warnings) warn(line);

  // Write a receipt only for a green run on a tree that did not change while
  // the suite ran — a peer session or the gate itself writing a file in between
  // would otherwise confirm content that was never tested. The navigator ledger
  // records every real run on a clean tree (red ones too), under the same
  // unchanged-tree rule; a reuse is never written there (ceiling C1).
  if (receipt && reusedFrom === null && treeBefore !== null) {
    let envelope;
    try { envelope = JSON.parse(gateStdout); } catch { envelope = null; }
    const localCandidate = outcome.exitCode === 0 && !result.timedOut && envelope !== null;
    if ((localCandidate || (navKey !== null && navigator.available())) && contentTree(repoRoot) === treeBefore) {
      if (localCandidate) {
        const sessionId = [...readProcessLocalSessionIds({ env: process.env, hookInput: null })][0] ?? null;
        writeReceipt({ repoRoot: storeRoot, tree: treeBefore, definition: receiptDefinition, envelope, sessionId });
      }
      const ergebnis = navKey ? navigatorVerdict({ envelope, exitCode: outcome.exitCode, timedOut: result.timedOut }) : null;
      if (ergebnis) {
        navigator.write({ key: navKey, gateDef: navGateDef, ergebnis, zeit: new Date(startedAt).toISOString(), dauerMs: Math.round(performance.now() - startedMono) });
      }
    }
  }

  // `--receipt-record`: the same green + unchanged-tree rule, plus the any-node
  // key and the `pushed-tree` provenance only this writer sets locally (C9, C12).
  if (recordTree !== null && reusedFrom === null) {
    let envelope;
    try { envelope = JSON.parse(gateStdout); } catch { envelope = null; }
    if (outcome.exitCode === 0 && !result.timedOut && envelope !== null && contentTree(repoRoot) === recordTree) {
      const sessionId = [...readProcessLocalSessionIds({ env: process.env, hookInput: null })][0] ?? null;
      writeReceipt({
        repoRoot: storeRoot,
        tree: recordTree,
        definition: gateDefinition(definitionInputs),
        definitionAnyNode: gateDefinitionAnyNode(definitionInputs),
        context: PUSHED_TREE_CONTEXT,
        envelope,
        sessionId,
      });
    }
  }

  // Quality-gate telemetry — one canonical event per gate run via emitEvent
  // (single emission path). `sessionAttribution` is the shared helper in
  // events.mjs (#941); this CLI wrapper runs against the CWD `repoRoot`, so the
  // bare emitEvent destination (SO_PROJECT_DIR default) is correct here.
  //
  // EXCEPT under the pre-push hook, which is the one caller that runs the gate in
  // a tree that is about to be DELETED. `.husky/pre-push` materialises the tracked
  // tree into a temp dir and deliberately scrubs every `*PROJECT_DIR` name before
  // invoking the gate there, so `getProjectDir()` resolves to that temp tree (it
  // carries both a CLAUDE.md (or AGENTS.md) and a .git) and the record lands in
  // `<tmp>/.orchestrator/metrics/events.jsonl`, which the hook's EXIT trap then
  // removes. Measured 2026-09-06: a pre-push run that BLOCKED a push left no
  // `orchestrator.quality_gate.failed` line in this repo's ledger at all — the
  // gate failure was, by construction, the one event that could never be recorded.
  //
  // `--ledger-root` is that hook's channel for handing back the root it already
  // knows (`git rev-parse --show-toplevel`, read BEFORE it cds). It pins ONLY the
  // telemetry destination and the attribution root — every other path the gate
  // resolves stays inside the tree actually under test, which is the whole point
  // of the materialisation. Absent (every other caller) → unchanged behaviour:
  // `emitEvent`'s own default resolution.
  //
  // It is an ARGV FLAG and not an env var, and that is load-bearing. Measured
  // 2026-09-06 with the env-var form: `SO_GATE_LEDGER_ROOT=$tmp npx vitest run
  // tests/scripts/run-quality-gate.test.mjs -t "telemetry emission"` → `8 failed |
  // 1 passed`. The chain was: hook exports the var → `npm run quality-gate` →
  // `gate-full.mjs` spawns `npm test` → every vitest worker inherits it → the
  // suite's own gate spawns spread `...process.env`, so the pinned root outranked
  // their per-test project dir and the gate's telemetry tests wrote to the hook's
  // root. The gate that releases 4.0.0 would have blocked on itself. An env var is
  // inherited by every descendant; a flag reaches exactly one process.
  //
  // Best-effort: a telemetry failure must NEVER alter the gate's authoritative
  // exit code — which is why the counts parse also lives inside this try.
  const exitCode = outcome.exitCode;
  try {
    const counts = suiteCountsFromGateStdout(gateStdout);
    // The names behind `counts.failed`. Absent, never `[]` — see
    // `failedFilesFromGateStdout`.
    const failedFiles = failedFilesFromGateStdout(gateStdout);
    // The serial re-run of timeout-only failures (#1673): which files it named
    // and how it ended, so the rate of load-rescued gates stays measurable.
    const rerun = rerunFromGateStdout(gateStdout);
    // …and, when nothing was re-run, why not — a re-run that ran is never a skip.
    const rerunSkipped = rerun ? null : rerunSkippedFromGateStdout(gateStdout);
    // Wave-scope sidecar is read from the SAME project dir the event lands in
    // (emitEvent's own destination precedence), so a tmp-scoped run cannot pick
    // up the host repo's live wave. Mirrors the hook's projectDir resolution.
    const waveNumber = resolveWaveNumber(
      ledgerRoot ?? process.env.CLAUDE_PROJECT_DIR ?? process.env.CODEX_PROJECT_DIR ?? repoRoot,
    );
    // `timed_out` / `survivors` / `kill_signals`: the OUTER ladder (the gate
    // sub-script as a whole, #1439 — same builder as the library emitter)
    // OR-joined with the INNER per-command ladders the envelope publishes
    // (#1457). Keys omitted when the inner ladder was not measured and the
    // outer one did not fire — see `joinGateKillFields`.
    const killFields = joinGateKillFields({ outer: gateKillFields(result), gateStdout });
    // A killed gate is `failed` in every variant (#1459, owner decision
    // 2026-10-01). The reporting variants (baseline / incremental / per-file)
    // exit 0 even when a command was killed, so the exit code alone would
    // record that run as `passed`. Their exit code stays 0 on purpose: it has
    // never carried the check verdict there (a failing check exits 0 too).
    const failed = exitCode !== 0 || killFields.timed_out === true;
    // #1487 point 3 (owner decision, option a): the reporting variants keep
    // `.passed` and their exit code, but carry the check verdict as a field.
    const checkFailed = REPORTING_VARIANTS.has(variant) ? checkFailedFromGateStdout(gateStdout) : null;
    // Per-check run times (#2392). A receipt replays an OLD envelope, so its
    // times are not this run's: omitted, like `duration_ms` below.
    let gateDurations = null;
    if (!reusedFrom) {
      try {
        gateDurations = gateDurationsFromEnvelope(JSON.parse(gateStdout));
      } catch { /* no JSON envelope — nothing measured */ }
    }
    await emitEvent(
      `orchestrator.quality_gate.${failed ? 'failed' : published.nothingRan ? 'skipped' : 'passed'}`,
      {
        variant,
        exit_code: exitCode,
        // A reuse ran no gate here: no run time and no host of its own; the
        // origin stays in `reused_from` (#2197). Absent means "not measured", never 0.
        ...(reusedFrom ? {} : { duration_ms: Math.max(0, Math.round(performance.now() - startedMono)), host: 'local' }),
        ...killFields,
        ...(checkFailed !== null ? { check_failed: checkFailed } : {}),
        ...(gateDurations ? { gate_durations: gateDurations } : {}),
        ...(counts ? { counts } : {}),
        ...(failedFiles ? { failed_files: failedFiles } : {}),
        ...(rerun ? { rerun } : {}),
        ...(rerunSkipped ? { rerun_skipped: rerunSkipped } : {}),
        ...(waveNumber !== null ? { wave_number: waveNumber } : {}),
        ...(reusedFrom ? { reused_from: reusedFrom } : {}),
        ...(pushedSha !== null && variant === 'full-gate' ? { pushed_sha: pushedSha } : {}),
        // The ids come from the SAME root the line lands in (#2005). `repoRoot`
        // is the cwd; with a null `ledgerRoot` the destination is
        // `getProjectDir()`, which follows CLAUDE_PROJECT_DIR. Reading the lock
        // at the cwd instead stamped one checkout's session onto a record in
        // another checkout's ledger. Pinning the destination to `repoRoot`
        // instead would have been the wrong half to move: the suite sandboxes
        // telemetry through CLAUDE_PROJECT_DIR while its cwd is the real repo.
        ...sessionAttribution(ledgerRoot ?? getProjectDir()),
      },
      // `{}` is byte-identical to omitting the argument (`opts.repoRoot ??
      // getProjectDir()`), so the default path is untouched.
      ledgerRoot ? { repoRoot: ledgerRoot } : {},
    );
  } catch { /* best-effort telemetry — gate result is authoritative */ }

  process.exit(exitCode);
}

// Entry guard (#1440 C1): run only as the node script `npm run quality-gate` /
// the pre-push hook exec — a bare `import()` must parse no argv, spawn no gate
// and never `process.exit` the importing process.
if (isMainModule(import.meta.url)) {
  await main();
}
