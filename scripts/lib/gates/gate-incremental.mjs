#!/usr/bin/env node
// gate-incremental.mjs — incremental quality gate handler
// Runs typecheck (full project) + targeted tests for changed/specified files.
// Always exits 0; emits a single JSON object to stdout.
//
// Required env: TYPECHECK_CMD, TEST_CMD
// Optional env: FILES (comma-separated), SESSION_START_REF

import { performance } from 'node:perf_hooks';
import {
  runCheck,
  resolveTestFiles,
  partitionTestFileArgs,
  extractErrorLinesJson,
  commandKillFields,
} from './gate-helpers.mjs';

const typecheckCmd = process.env.TYPECHECK_CMD;
const testCmd = process.env.TEST_CMD;
const files = process.env.FILES ?? '';
const sessionStartRef = process.env.SESSION_START_REF ?? '';

/**
 * Per-command wall-clock ceiling, published by `scripts/run-quality-gate.mjs`
 * as `GATE_TIMEOUT_MS` (#1425 A3 / #1432). It carries the ALREADY-RESOLVED
 * value — operator override `SO_GATE_TIMEOUT_MS` > Session Config
 * `gate.timeout-path-b-ms` > 900 000 — so this script only has to read it.
 *
 * Absent or non-numeric (this gate invoked directly, not through the wrapper)
 * → the option is OMITTED, and `runCheck` falls back to `resolveGateTimeoutMs()`
 * exactly as before. An empty object is deliberate: passing `timeoutMs:
 * undefined` would NOT trigger that fallback in every spread order.
 */
const CHECK_OPTS = (() => {
  const raw = Number((process.env.GATE_TIMEOUT_MS || '').trim());
  const opts = Number.isFinite(raw) && raw > 0 ? { timeoutMs: raw } : {};
  // GATE_LEDGER_ROOT (#1425 A4, W5 fix-pass): the wrapper publishes the ledger
  // root it resolved (--ledger-root > repo root) so the gate-process register
  // is written where the WRAPPER decided, not where this sub-script happens to
  // run. Without it every runCheck() here defaulted to process.cwd(), and a test
  // that spawned this script from the checkout wrote real lines into the live
  // .orchestrator/runtime/gate-processes.jsonl — the reaper's kill population.
  const ledgerRoot = (process.env.GATE_LEDGER_ROOT || "").trim();
  if (ledgerRoot && ledgerRoot.startsWith("/")) opts.repoRoot = ledgerRoot;
  return opts;
})();

if (!typecheckCmd) {
  process.stderr.write('TYPECHECK_CMD must be set\n');
  process.exit(1);
}
if (!testCmd) {
  process.stderr.write('TEST_CMD must be set\n');
  process.exit(1);
}

/** Lines that name a failed test or sum up: vitest, jest, pytest, go test, TAP. */
const FAILED_TEST_LINE = /^\s*(?:(?:--- )?FAIL(?:ED)?\b|[×✗\u2716●]\s|not ok\b|Tests?\b.*\bfailed)/;
const ERROR_LINE = /^\s*\w*Error:/;

const start = performance.now();

// A skipped test run spawned nothing: `{ status: 'skip' }`, no kill keys.
let testResult = { status: 'skip' };
let testReason = null;
let rejectedFiles = [];
let errors = [];

// --- typecheck (always runs unless cmd is "skip") ---
const tcResult = await runCheck(typecheckCmd, CHECK_OPTS);
if (tcResult.status === 'fail') {
  errors = errors.concat(extractErrorLinesJson(tcResult.fullOutput ?? tcResult.output, /error TS\d+/));
}

// --- test (scoped to changed/specified files) ---
if (testCmd !== 'skip') {
  const testFiles = await resolveTestFiles(files, sessionStartRef);
  if (testFiles.length > 0) {
    // File names are data: runCheck passes them as arguments, never as shell
    // text. A name this platform cannot pass safely is reported, not dropped.
    const { accepted, rejected } = partitionTestFileArgs(testFiles);
    rejectedFiles = rejected;
    if (rejected.length > 0) {
      process.stderr.write(`warn: ${rejected.length} test file name(s) not passed to the test command: ${JSON.stringify(rejected)}\n`);
    }
    if (accepted.length > 0) {
      testResult = await runCheck(testCmd, { ...CHECK_OPTS, fileArgs: accepted });
    }
    if (rejected.length > 0) {
      // A test file that never ran cannot count as passed or skipped: the step
      // goes red and names the files in rejected_files.
      testResult = { ...testResult, status: 'fail' };
      testReason = accepted.length > 0 ? 'test-files-rejected' : 'all-test-files-rejected';
    }
  } else if (!files && !sessionStartRef) {
    // No FILES or SESSION_START_REF supplied: run the full test suite
    testResult = await runCheck(testCmd, CHECK_OPTS);
  } else {
    // Files/ref supplied but no test files found — skip
    process.stderr.write('warn: No test files found for incremental run; skipping tests\n');
  }
  if (testResult.status === 'fail') {
    // The failing test's own line often scrolled out of the output tail.
    // Names first: a passing test may log more `Error:` lines than the list holds.
    const named = extractErrorLinesJson(testResult.fullOutput, FAILED_TEST_LINE);
    const messages = extractErrorLinesJson(testResult.fullOutput, ERROR_LINE);
    const tail = named.length > 0 ? [] : extractErrorLinesJson(testResult.output, /(fail|error)/i);
    errors = errors.concat(tail.length > 0 ? tail : [...named, ...messages].slice(0, 20));
  }
}

const duration_seconds = Math.round((performance.now() - start) / 1000);

const result = {
  variant: 'incremental',
  duration_seconds,
  // Each command object also carries its INNER kill ladder (`timed_out`,
  // `kill_signals`, `survivors` pids) when `runCheck` spawned it — omitted for
  // skip/stub (#1457). `run-quality-gate.mjs` joins them into its event.
  typecheck: { status: tcResult.status, ...commandKillFields(tcResult) },
  test: {
    status: testResult.status,
    ...(testReason ? { reason: testReason } : {}),
    ...commandKillFields(testResult),
  },
  // Stub map, same shape as gate-full: a command `runCheck` recognised as a
  // stub (`echo …`/`true`) spawned nothing, so `joinGateKillFields` may count
  // it as measured instead of declaring the whole inner ladder unknown.
  stubbed: {
    ...(tcResult.stubbed ? { typecheck: tcResult.stubbed } : {}),
    ...(testResult.stubbed ? { test: testResult.stubbed } : {}),
  },
  errors,
  ...(rejectedFiles.length > 0 ? { rejected_files: rejectedFiles } : {}),
};

process.stdout.write(JSON.stringify(result) + '\n');
process.exit(0);
