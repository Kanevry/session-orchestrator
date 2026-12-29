#!/usr/bin/env node
// Optional pre-push router: 0 verified, 1 blocked, 2 SO_GATE_HOSTS invalid or none of its
// hosts could run the gate (blocked, no local fallback), 10 transport/readiness fallback.
import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { readConfigFile } from './config/io.mjs';
import { _parseRemoteHosts } from './config/remote-hosts.mjs';
import { isMainModule } from './is-main-module.mjs';
import { admitSuiteCounts, gateDurationsFromEnvelope, joinGateKillFields } from './gates/gate-helpers.mjs';
import { resolveWaveNumber } from './quality-gate-wave.mjs';
import { spawnSync } from './native-command.mjs';

const log = (message) => process.stderr.write(`pre-push: ${message}\n`);

// offload sync creates a snapshot commit even for a clean source. Check out the
// pushed SHA again and reject extra source files before invoking the real gate.
// A nonce-bound receipt separates command failures from offload's overlapping
// transport exit codes. No receipt is ever interpreted as a passing gate.
// `node` in the result is the WRAPPER's Node version, carried into the Full Gate
// receipt (#1897). Ceiling (BV-004): the gate is `npm run quality-gate` spawned
// with the same env/PATH, so it resolves the same `node`; an npm script that
// pinned another interpreter would be recorded under the wrong version.
// REVISIT TRIGGER: a gate host whose npm runs scripts under a node other than PATH's.
//
// With `stages` (#2448, the snapshot probe's mirror smoke) the verified checkout runs those
// commands in order instead of the gate and stops at the first that fails. `stage` names the last
// one started: a failed checkout or install must never read as a failed last stage. A node_modules
// symlink goes first, because `npm ci` would empty the directory it points at.
function remoteCommand(sha, nonce, stages = null) {
  const body = stages === null ? `
      const gate = spawnSync('npm', ['run', '--silent', 'quality-gate'],
        { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (gate.stdout) writeSync(1, gate.stdout);
      if (gate.stderr) writeSync(2, gate.stderr);
      result.exit_code = gate.status;
      try { result.report = JSON.parse(gate.stdout); } catch {}` : `
      const { lstatSync, unlinkSync } = require('node:fs');
      if (lstatSync('node_modules', { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync('node_modules');
      for (const { name, argv } of ${JSON.stringify(stages)}) {
        const run = spawnSync(argv[0], argv.slice(1), { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
        if (run.stdout) writeSync(1, run.stdout);
        if (run.stderr) writeSync(2, run.stderr);
        result.stage = name;
        result.exit_code = run.status;
        result.output = ((run.stdout ?? '') + '\\n' + (run.stderr ?? '')).slice(-16384);
        if (run.status !== 0) break;
      }`;
  return `
    const { spawnSync } = require('node:child_process');
    const { writeSync } = require('node:fs');
    const sha = ${JSON.stringify(sha)}, nonce = ${JSON.stringify(nonce)};
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        if (/(PROJECT_DIR|PLUGIN_ROOT|RULES_DIR)$/.test(key) ||
            /^GIT_/.test(key) && !/^GIT_(AUTHOR_|COMMITTER_|EDITOR$|ASKPASS$|SSH$|SSH_COMMAND$|TERMINAL_PROMPT$|EXEC_PATH$)/.test(key)) delete env[key];
      }
    const git = (...args) => spawnSync('git', args, { env, encoding: 'utf8' });
    let result = { nonce, sha, node: process.version, exit_code: 1, report: null };
    const checkout = git('checkout', '--quiet', '--detach', sha);
    const head = git('rev-parse', 'HEAD');
    const tracked = git('status', '--porcelain', '--untracked-files=no');
    const extras = git('ls-files', '--others', '--exclude-standard', '--exclude=node_modules');
    if (checkout.status === 0 && head.status === 0 && head.stdout.trim() === sha &&
        tracked.status === 0 && !tracked.stdout.trim() && extras.status === 0 && !extras.stdout.trim()) {${body}
    }
    writeSync(1, '\\nSO_PRE_PUSH_RESULT=' + JSON.stringify(result) + '\\n');
    process.exit(result.exit_code === 0 ? 0 : 1);
  `;
}

const ALIAS_SHAPE = /^[A-Za-z0-9._-]+$/;

/**
 * Resolve the `SO_GATE_HOSTS` override (#1626) against the offload host registry.
 *
 * The registry rule mirrors offload's own `load_host`:
 * `${OFFLOAD_CONFIG_DIR:-$HOME/.config/remote-offload}/hosts/<alias>.env` must be a
 * regular file. The alias shape is checked BEFORE any path is built, so `/` and
 * `..` can never reach the filesystem.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ hosts: string[], source: 'override' } | { error: string } | null}
 *   null when the override is unset (whitespace-only counts as unset).
 */
export function resolveGateHostOverride(env = process.env) {
  const raw = (env.SO_GATE_HOSTS || '').trim();
  if (!raw) return null;
  const configDir = (env.OFFLOAD_CONFIG_DIR || '').trim() || join((env.HOME || '').trim() || homedir(), '.config/remote-offload');
  const registry = join(configDir, 'hosts');
  const hosts = raw.split(',').map((alias) => alias.trim()).filter(Boolean);
  for (const alias of hosts) {
    let known = false;
    if (ALIAS_SHAPE.test(alias) && alias !== '.' && alias !== '..') {
      try { known = statSync(join(registry, `${alias}.env`)).isFile(); } catch { known = false; }
    }
    if (!known) {
      return { error: `SO_GATE_HOSTS names unknown or invalid host '${alias}' — no regular file ${alias}.env in ${registry}. Push blocked (no local fallback).` };
    }
  }
  return hosts.length ? { hosts, source: 'override' } : { error: `SO_GATE_HOSTS='${raw}' contains no host alias. Push blocked.` };
}

/** The `gate-ready=<value>` token of an `offload doctor --brief` run (stdout or stderr), or null. */
function gateReadyToken(doctor) {
  return /\bgate-ready=(\S+)/.exec(`${doctor.stdout ?? ''}\n${doctor.stderr ?? ''}`)?.[1] ?? null;
}

/**
 * Gate readiness of one host (#1627). doctor's exit code also covers headless
 * readiness, which a gate does not need: a Windows host reports `gate-ready=yes` with
 * exit 1 because `headless-ready=NO`. The token decides when present; an offload
 * without it keeps the old exit-code rule. A spawn error (timeout) is not ready.
 *
 * @param {{ error?: Error, status: number | null, stdout?: string, stderr?: string }} doctor
 * @returns {boolean}
 */
export function gateReady(doctor) {
  if (doctor.error) return false;
  const token = gateReadyToken(doctor);
  return token === null ? doctor.status === 0 : token === 'yes';
}

/** A finite number, never `null`: `null < 10` is true in JS, and a missing measurement is not zero. */
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

/**
 * Gate capacity of one host from `offload status -H <alias> --json` (#2173):
 * `{ free: true }` when its `gate` class has a free slot and `last_5` is below
 * the host's own `batch_last_max`; `{ free: false }` when measured and not
 * free; `{ measured: false }` when the probe failed, timed out, printed no JSON,
 * or reported a `grund` / non-numeric value (an unreachable host prints nulls).
 * Ceiling (BV-004): `batch_last_max` is offload's batch admission threshold, the
 * only per-host load limit `status` reports; offload itself admits a gate by
 * cpu_idle, not by load. REVISIT TRIGGER: offload reports a gate load limit.
 * Ceiling (BV-004, #2190 item 4): on a WSL host `last_5` is the WSL VM's own
 * load, not the Windows host's — a busy Windows side reads as a free host. The
 * host-side figure exists only behind the host knob `RO_HOST_PROBE=windows`
 * (offload #689), which `status --json` does not fold into `last_5`.
 * REVISIT TRIGGER: `status --json` reporting the Windows-host load, or a gate on
 * a WSL host timing out while its `last_5` read free.
 *
 * @param {string} alias
 * @returns {{ measured: false } | { measured: true, free: boolean, load: number, max: number, slots: number }}
 */
function probeGateLoad(alias) {
  const status = spawnSync('offload', ['status', '-H', alias, '--json'],
    { encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024 });
  if (status.error || status.status !== 0) return { measured: false };
  let parsed;
  try { parsed = JSON.parse(status.stdout); } catch { return { measured: false }; }
  const gate = parsed?.klassen?.gate;
  const load = parsed?.last_5;
  const max = parsed?.batch_last_max;
  if (!finite(load) || !finite(max) || !finite(gate?.frei) || (gate?.grund ?? null) !== null || (parsed?.last_grund ?? null) !== null) {
    return { measured: false };
  }
  return { measured: true, free: gate.frei > 0 && load < max, load, max, slots: gate.frei };
}

/**
 * Order the configured gate hosts by load (#2173): the first host, in config
 * order, with a free gate slot and load below its threshold moves to the front;
 * the rest keep their order as fall-through routes. When no host qualifies, or
 * none could be measured, the order stays as configured (today's behaviour) and
 * one stderr line says so. Never blocks a push: an unmeasurable probe only
 * skips that host for the front slot.
 *
 * @param {Array<{ alias: string }>} hosts
 * @param {(message: string) => void} logFn
 * @returns {Array<{ alias: string }>}
 */
function orderHostsByLoad(hosts, logFn) {
  const seen = [];
  for (let i = 0; i < hosts.length; i++) {
    const result = probeGateLoad(hosts[i].alias);
    if (result.measured && result.free) {
      logFn(`gate host ${hosts[i].alias} chosen by load (last_5 ${result.load} < ${result.max}, ${result.slots} free gate slots).`);
      return [hosts[i], ...hosts.slice(0, i), ...hosts.slice(i + 1)];
    }
    seen.push(result.measured ? `${hosts[i].alias} busy (last_5 ${result.load}/${result.max}, ${result.slots} free gate slots)` : `${hosts[i].alias} unmeasured`);
  }
  if (hosts.length > 0) logFn(`no gate host has a free gate slot below its load threshold (${seen.join('; ')}) — keeping the configured order.`);
  return hosts;
}

/**
 * Did the remote gate re-run its timeout-only failures clean (#1673)? Checked
 * here on the report's own fields, not on `rerun.status` alone: zero failures,
 * no timeout, no signal sent, no survivor, and exactly the first run's failing
 * files — no more, no fewer.
 */
function cleanRerun(test) {
  const rerun = test?.rerun;
  if (rerun?.status !== 'pass' || rerun.failed !== 0 || rerun.timed_out !== false) return false;
  if (!Array.isArray(rerun.kill_signals) || rerun.kill_signals.length !== 0) return false;
  if (!Array.isArray(rerun.survivors) || rerun.survivors.length !== 0) return false;
  const failedFiles = Array.isArray(test.failed_files) ? test.failed_files : [];
  const files = Array.isArray(rerun.files) ? rerun.files : [];
  return failedFiles.length > 0 && files.length === failedFiles.length &&
    new Set(files).size === files.length && failedFiles.every((f) => files.includes(f));
}

/** A `process.version` shape, the only remote Node version a receipt records. */
const NODE_VERSION = /^v\d+\.\d+\.\d+$/;
const TREE_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * Record a verified green remote Full Gate as a receipt (#1897) in the store of
 * `ledgerRoot` — the real checkout; `tree` is the hook's temp clone, deleted on
 * exit. Keyed on `<sha>^{tree}`, never HEAD: offload adds a snapshot commit.
 * The definition is resolved from the pushed tree's own runner with the REMOTE
 * Node version, plus the any-node key and the `pushed-tree` provenance (the
 * remote checked out exactly the SHA on a clean tracked tree) that the pre-push
 * reader requires (ceilings C9, C12 in gate-receipt.mjs). Both modules load
 * lazily, so the blocking verdict never
 * depends on their import graph. `writeReceipt` refuses a non-receipt-worthy
 * envelope itself. Never throws: a failed write costs a later re-run, nothing else.
 *
 * @returns {Promise<boolean>} whether a receipt was written
 */
async function recordRemoteReceipt({ tree, sha, ledgerRoot, node, report, alias }) {
  try {
    if (typeof node !== 'string' || !NODE_VERSION.test(node)) return false;
    const rev = spawnSync('git', ['-C', tree, 'rev-parse', '--verify', '--quiet', `${sha}^{tree}`], { encoding: 'utf8' });
    const treeHash = rev.status === 0 ? String(rev.stdout).trim() : '';
    if (!TREE_ID.test(treeHash)) return false;
    const { resolveDefinitionInputs } = await import('../run-quality-gate.mjs');
    const { gateDefinition, gateDefinitionAnyNode, PUSHED_TREE_CONTEXT, writeReceipt } = await import('./gate-receipt.mjs');
    const inputs = resolveDefinitionInputs({ repoRoot: tree, configJson: null, variant: 'full-gate', node });
    return writeReceipt({ repoRoot: ledgerRoot, tree: treeHash, definition: gateDefinition(inputs),
      definitionAnyNode: gateDefinitionAnyNode(inputs), context: PUSHED_TREE_CONTEXT, envelope: report, host: alias });
  } catch {
    return false;
  }
}

/**
 * Verdict on a `stages` run (#2448). Only the nonce- and SHA-bound receipt of a finished last
 * stage is a verdict: 0 green, 1 red. Everything else is code 2 with a `reason`. Exit 126 and
 * above (not startable, killed by a signal) and a null status say nothing about the tree.
 *
 * @returns {{ code: 0 | 1 | 2, exitCode: number | null, output: string, reason: string | null }}
 */
function stagesVerdict({ run, receipt, nonce, sha, stages }) {
  const none = (reason) => ({ code: 2, exitCode: null, output: '', reason });
  const exit = `offload exit ${run.status ?? run.error?.code ?? run.signal}`;
  if (run.error || !Number.isInteger(run.status)) return none(`the run did not finish (${exit})`);
  if (receipt?.nonce !== nonce || receipt.sha !== sha) {
    return none(`${run.status === 5 ? 'timed out' : 'no proof of the run'} (${exit})`);
  }
  if (receipt.stage !== stages.at(-1).name) {
    return none(receipt.stage ? `stage '${receipt.stage}' failed (exit ${receipt.exit_code})` : 'the host did not reach a clean checkout of the commit');
  }
  const exitCode = receipt.exit_code;
  if (!Number.isInteger(exitCode) || exitCode >= 126) return none(`stage '${receipt.stage}' did not finish (exit ${exitCode})`);
  if ((exitCode === 0) !== (run.status === 0)) return none(`receipt exit ${exitCode} contradicts ${exit}`);
  return { code: exitCode === 0 ? 0 : 1, exitCode, output: receipt.output ?? '', reason: null };
}

/**
 * Run the full quality gate for `sha` on a remote host via offload (the body of the
 * pre-push router, #1712). Exit-code contract of `code`: 0 verified, 1 blocked,
 * 2 SO_GATE_HOSTS invalid or none of its hosts could run the gate, 10 fallback.
 *
 * @param {object} opts
 * @param {string} opts.tree checkout offload syncs (its basename names the host repo)
 * @param {string} opts.sha commit the remote gate must check out and verify
 * @param {string} opts.ledgerRoot repo root for events and wave attribution
 * @param {NodeJS.ProcessEnv} [opts.env] source of the SO_GATE_HOSTS override
 * @param {boolean} [opts.emit=true] emit `orchestrator.quality_gate.*` — false for
 *   callers whose `sha` is not a pushed commit (snapshot probe)
 * @param {boolean} [opts.recordReceipt=false] write a Full Gate receipt into `ledgerRoot`'s
 *   store after a verified green run (#1897) — only the pre-push caller; the snapshot
 *   probe's `sha` is no pushed commit and keeps the default
 * @param {string} [opts.jobPrefix='pre-push'] offload job name prefix
 * @param {(message: string) => void} [opts.log]
 * @param {{ write: (chunk: string) => unknown }} [opts.stdout=process.stdout] sink for the remote
 *   run's stdout — a caller that owns its own stdout (snapshot probe `--json`) routes it elsewhere
 * @param {{ write: (chunk: string) => unknown }} [opts.stderr=process.stderr] sink for the remote run's stderr
 * @param {Array<{ name: string, argv: string[] }>|null} [opts.stages=null] run these commands in the
 *   verified checkout instead of the gate (#2448); the last one carries the verdict. Code 1 then means
 *   that stage ran and failed; any run without that proof is code 2 with a `reason`. No event and no
 *   Full Gate receipt is written. The result adds `job`, `exitCode`, `output` and `reason`.
 * @returns {Promise<{ code: number, passed: boolean, alias: string | null, report: object | null, hostSource: string,
 *   job?: string, exitCode?: number | null, output?: string, reason?: string | null }>}
 */
export async function runRemoteGate({ tree, sha, ledgerRoot, env = process.env, emit = true, recordReceipt = false, jobPrefix = 'pre-push', log: logFn = log,
  stdout = process.stdout, stderr = process.stderr, stages = null }) {
  let hosts;
  let hostSource = 'config';
  const done = (code) => ({ code, passed: false, alias: null, report: null, hostSource });
  const override = resolveGateHostOverride(env);
  if (override?.error) {
    logFn(override.error);
    return done(2);
  }
  if (override) {
    hosts = override.hosts.map((alias) => ({ alias }));
    hostSource = 'override';
    logFn(`gate host order from SO_GATE_HOSTS (host_source: override): ${override.hosts.join(', ')}.`);
  } else {
    try {
      hosts = _parseRemoteHosts(await readConfigFile(tree)).filter((host) => host['roles-allowed'].includes('test'));
    } catch {
      logFn('remote configuration unavailable — using local gate (host_source: fallback).');
      return done(10);
    }
    // SO_GATE_HOSTS above stays exact; only the configured order is load-aware (#2173).
    hosts = orderHostsByLoad(hosts, logFn);
  }
  for (const { alias } of hosts) {
    logFn(`checking remote readiness (${alias}).`);
    const doctor = spawnSync('offload', ['doctor', '-H', alias, '--brief', '--no-probe'],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 });
    if (doctor.error?.code === 'ENOENT') {
      // Name why every remote route is gone before the fallback/blocked line below (#1743).
      // Native Windows always lands here: offload is a bash script, Node starts no offload.exe.
      logFn('offload cannot start (not on PATH; native Windows has no offload.exe) — no remote route.');
      break;
    }
    if (!gateReady(doctor)) {
      const token = gateReadyToken(doctor);
      logFn(`remote ${alias} not ready (exit ${doctor.status ?? doctor.error?.code}${token ? `, gate-ready=${token}` : ''}) — trying next route.`);
      continue;
    }
    const nonce = randomUUID();
    const job = `${jobPrefix}-${nonce}`;
    const what = stages === null ? 'full quality gate' : stages.map((stage) => stage.name).join(' + ');
    const startedMs = performance.now();
    logFn(`running ${what} remotely on ${alias} (host_source: ${hostSource}) against ${stages === null ? 'pushed SHA' : 'commit'} ${sha}.`);
    // No --link-modules: offload snapshots a linked node_modules symlink into its commit (.gitignore's
    // `node_modules/` matches directories only), and the `git checkout <sha>` in remoteCommand then
    // deletes it, so vitest/eslint exit 127 and the gate reports them as "fail" (push blocked).
    const run = spawnSync('offload', ['run', '-H', alias, tree, '--job', job,
      // A `stages` run installs for itself, from the verified commit's lockfile.
      '--klasse', 'gate', '--rm', '--timeout', '1800', ...(stages === null ? [] : ['--no-install']),
      '--', 'node', '-e', remoteCommand(sha, nonce, stages)],
    // RO_ADMISSION_WAIT=0 (#2186): offload >= 1.8.0 would otherwise wait up to 600 s for a gate
    // slot per busy host inside this 1860-s budget; refusing at once (exit 10) lets the loop try the
    // next route. Older offload ignores the variable and refuses at once anyway.
    // Ceiling (BV-004, #2190 item 6): offload reads the host file AFTER the environment, so a
    // `RO_ADMISSION_WAIT=` line in `hosts/<alias>.env` would beat this 0 (measured 2026-11-23: in
    // none of the 5 host files). The proof-carrying fix is offload's `--nicht-warten`, which an
    // older offload rejects as an unknown option — unverifiable from here, so not passed.
    // REVISIT TRIGGER: a host file setting RO_ADMISSION_WAIT, or the minimum offload version
    // being raised to one with `--nicht-warten`.
    { encoding: 'utf8', timeout: 1_860_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, RO_ADMISSION_WAIT: '0' } });
    // Wall time of the remote run including transport, on a monotonic clock (#2197).
    const durationMs = Math.max(0, Math.round(performance.now() - startedMs));
    stdout.write(run.stdout ?? '');
    stderr.write(run.stderr ?? '');
    const receipts = (run.stdout ?? '').split(/\r?\n/).filter((line) => line.startsWith('SO_PRE_PUSH_RESULT='));
    let receipt;
    try { if (receipts.length === 1) receipt = JSON.parse(receipts[0].slice('SO_PRE_PUSH_RESULT='.length)); } catch { /* unknown blocks */ }
    if (receipts.length === 0 && !run.error && [2, 4, 8, 10, 255].includes(run.status)) {
      logFn(`remote ${alias} transport/readiness failure (exit ${run.status}) — trying next route.`);
      continue;
    }
    if (stages !== null) {
      const verdict = stagesVerdict({ run, receipt, nonce, sha, stages });
      logFn(`remote ${what} on ${alias}: ${verdict.reason ?? (verdict.code === 0 ? 'passed' : 'FAILED')} (job ${job}).`);
      return { ...verdict, passed: verdict.code === 0, alias, report: null, hostSource, job };
    }
    const report = receipt?.report;
    const stubbedChecks = Object.keys(report?.stubbed ?? {});
    if (stubbedChecks.length > 0) logFn(`remote gate contains stubbed checks: ${stubbedChecks.join(', ')} — Push blocked.`);
    const passed = !run.error && run.status === 0 && receipt?.nonce === nonce && receipt.sha === sha &&
      receipt.exit_code === 0 && report?.variant === 'full-gate' && report.test?.status === 'pass' &&
      // `failed` stays the first, parallel run's count; it is acceptable only when
      // the gate re-ran exactly those timeout-only failures clean (#1673).
      stubbedChecks.length === 0 && !(report.test.failed > 0 && !cleanRerun(report.test)) &&
      report.test.suite_died !== true &&
      ['pass', 'skip'].includes(report.typecheck?.status) && ['pass', 'skip'].includes(report.lint?.status) &&
      ![report.test, report.typecheck, report.lint].some((check) => check.timed_out === true);
    if (emit) try {
      const { emitEvent, sessionAttribution } = await import('./events.mjs');
      // Lazy like events.mjs: the shared admission rule lives in quality-gate.mjs,
      // whose import graph the blocking verdict above must not depend on. A failed
      // import costs only `rerun_skipped`, never the whole event.
      const admitRerunSkipped = await import('./quality-gate.mjs')
        .then((m) => m.admitRerunSkipped, () => () => null);
      const counts = admitSuiteCounts(report?.test);
      const hasRerun = Array.isArray(report?.test?.rerun?.files) && report.test.rerun.files.length > 0;
      // Why a red test step got no re-run (#1673) — never beside a re-run that ran.
      const rerunSkipped = hasRerun ? null : admitRerunSkipped(report?.test?.rerun_skipped);
      const waveNumber = resolveWaveNumber(ledgerRoot);
      // Per-check run times measured on the remote host (#2392); `host` says which.
      const gateDurations = gateDurationsFromEnvelope(report);
      await emitEvent(`orchestrator.quality_gate.${passed ? 'passed' : 'failed'}`, {
        variant: 'full-gate', exit_code: passed ? 0 : 1, remote_host: alias, host: alias, host_source: hostSource, duration_ms: durationMs,
        pushed_sha: sha, ...sessionAttribution(ledgerRoot),
        ...joinGateKillFields({ outer: {}, gateStdout: JSON.stringify(report) }),
        ...(counts ? { counts } : {}),
        ...(gateDurations ? { gate_durations: gateDurations } : {}),
        ...(waveNumber !== null ? { wave_number: waveNumber } : {}),
        ...(report?.test?.failed_files?.length ? { failed_files: report.test.failed_files } : {}),
        ...(hasRerun ? { rerun: { files: report.test.rerun.files, status: report.test.rerun.status } } : {}),
        ...(rerunSkipped ? { rerun_skipped: rerunSkipped } : {}),
      }, { repoRoot: ledgerRoot });
    } catch { /* telemetry cannot change the blocking verdict */ }
    if (passed && recordReceipt) await recordRemoteReceipt({ tree, sha, ledgerRoot, node: receipt.node, report, alias });
    logFn(`remote quality gate ${passed ? 'passed' : 'FAILED — Push blocked'} (${alias}).`);
    // A deadline hit under load is no test failure: name the host override, not only the bypass (#2173).
    if (!passed && (report?.error === 'gate-timeout' || report?.test?.rerun_skipped === 'gate-timeout' ||
      [report?.test, report?.typecheck, report?.lint].some((check) => check?.timed_out === true))) {
      logFn(`a check hit its deadline on ${alias} — retry on a less loaded host: SO_GATE_HOSTS=<alias> git push (offload status -H <alias> --json shows last_5 and free gate slots).`);
    }
    // No report at all (killed host, offload budget exhausted, empty run) is the case the hint
    // above cannot see, and the one where the host's load is the likeliest cause (#2190 item 5).
    if (!passed && !report) {
      logFn(`remote gate on ${alias} returned no report (exit ${run.status ?? run.error?.code ?? run.signal}) — if the host was loaded, retry on a less loaded one: SO_GATE_HOSTS=<alias> git push (offload status -H <alias> --json shows last_5 and free gate slots).`);
    }
    return { code: passed ? 0 : 1, passed, alias, report: report ?? null, hostSource };
  }
  if (hostSource === 'override') {
    // An explicit override names where the gate may run; silently falling back to the
    // local host is the case the override exists to prevent (#1626).
    logFn(`no SO_GATE_HOSTS route could run the gate (${hosts.map((h) => h.alias).join(', ')}) — Push blocked (no local fallback).`);
    return done(2);
  }
  logFn('remote routes unavailable — local fallback (host: local, host_source: fallback; an origin MR branch takes the partial gate, #1642).');
  return done(10);
}

async function main() {
  const [tree, sha, ledgerRoot] = process.argv.slice(2);
  const r = await runRemoteGate({ tree, sha, ledgerRoot, recordReceipt: true });
  return r.code;
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
