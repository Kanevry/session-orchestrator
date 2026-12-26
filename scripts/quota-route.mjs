#!/usr/bin/env node
/**
 * quota-route.mjs — ask, per role, where a wave dispatch should go given the
 * measured quota (#2485). The coordinator runs it before dispatching a role;
 * see skills/wave-executor/references/wave-loop-dispatch.md § Agent-Type Resolution.
 *
 * Reads only: the quota file named by env SO_QUOTA_FILE or owner.yaml
 * `paths.quota-file`, and the repo's Session Config `agent-mapping`. Executes
 * nothing, contacts nothing.
 *
 * Usage:
 *   node scripts/quota-route.mjs --repo-root <path> --role <role> [--role <role> ...]
 *     [--docs-task <audience>:<source>[,<source>...] ...] [--json]
 *
 * Exit codes (per .claude/rules/cli-design.md): 0 decided (every target,
 * `hold` included), 1 input error, 2 internal error.
 */

import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { parseSessionConfig } from './lib/config.mjs';
import { readConfigFile } from './lib/config/io.mjs';
import { loadOwnerConfig, resolveOwnerYamlPath } from './lib/owner-yaml.mjs';
import { DOCS_AUDIENCES, DOCS_SOURCES, readAgentMapping, routeRoles } from './lib/wave-executor/quota-routing.mjs';

const HELP = `Usage: quota-route.mjs --repo-root <path> --role <role> [--role <role> ...]
         [--docs-task <audience>:<source>[,<source>...] ...] [--json]

Decides, per role, where a wave dispatch goes given the measured quota
(quota file from env SO_QUOTA_FILE, else owner.yaml paths.quota-file) and the
repo's agent-mapping. An explicitly mapped role is never moved; the agy model is
the first agy:<model> the mapping names, else owner.yaml quota-routing.agy-model;
without either, with an invalid Session Config, or without
foreign-dispatch.allow: [agy] in this account's own owner.yaml, nothing goes foreign.

Targets:
  unchanged  route exactly as today (also: no quota file, or it is unusable)
  claude     never-foreign role, Claude has quota
  foreign    dispatch over the agy:<model> in the answer
  hold       never-foreign role at Claude's full stop: wait, do not move it

Flags:
  --role <role>       REQUIRED, repeatable. Plan role (docs, migration, Impl-Core, ...); case is ignored.
  --repo-root <path>  REQUIRED. Repo whose Session Config is read and whose event
                      ledger is written (<path>/.orchestrator/metrics/events.jsonl).
  --docs-task <a>:<s> Repeatable, one per docs task of the wave: its audience
                      (user, dev, vault) and allowed-sources (diff, git-log,
                      session-memory, affected-files), e.g. dev:diff,git-log.
                      docs goes foreign only when every docs task is dev on
                      diff/git-log/affected-files; without one it stays unchanged.
  --json              Print the result as one JSON object.
  --help, -h          Print this help.

Exit codes:
  0 decided (any target, hold included)
  1 input error (no --role or --repo-root, empty value, malformed --docs-task)
  2 internal error
`;

const argv = process.argv.slice(2);
const jsonMode = argv.includes('--json');

function fail(message, code) {
  process.stderr.write(`quota-route: ${message}\n`);
  if (jsonMode) process.stdout.write(JSON.stringify({ ok: false, error: message }) + '\n');
  process.exit(code);
}

if (argv.includes('--help') || argv.includes('-h')) {
  process.stdout.write(HELP);
  process.exit(0);
}

let values;
try {
  ({ values } = parseArgs({
    args: argv,
    options: {
      role: { type: 'string', multiple: true },
      'repo-root': { type: 'string' },
      'docs-task': { type: 'string', multiple: true },
      json: { type: 'boolean' },
    },
    strict: true,
  }));
} catch (err) {
  fail(err.message, 1);
}

const roles = (values.role ?? []).map((r) => r.trim());
if (roles.length === 0 || roles.some((r) => r === '')) fail('--role <role> is required and must not be empty', 1);
// Required: config and ledger must come from the same repo, not one from the cwd
// and the other from an inherited SO_PROJECT_DIR.
if (!values['repo-root']?.trim()) fail('--repo-root <path> is required and must not be empty', 1);
const repoRoot = resolve(values['repo-root']);

// One docs task: `<audience>:<source>[,<source>...]`. A malformed value is an
// input error, never a silent drop: a dropped vault task would let docs leave.
const docsTaskValues = values['docs-task'] ?? [];
const docsTasks = docsTaskValues.length === 0 ? null : docsTaskValues.map((raw) => {
  const m = /^([a-z]+):([a-z,-]+)$/.exec(raw.trim());
  const sources = m ? m[2].split(',').filter(Boolean) : [];
  if (!m || !DOCS_AUDIENCES.includes(m[1]) || sources.length === 0 || !sources.every((s) => DOCS_SOURCES.includes(s))) {
    fail(`--docs-task must be <audience>:<source>[,<source>...] with audience ${DOCS_AUDIENCES.join('|')} and sources from ${DOCS_SOURCES.join(', ')}: ${raw}`, 1);
  }
  return { audience: m[1], sources };
});

try {
  let ownerConfig = null;
  try {
    ownerConfig = loadOwnerConfig({ path: resolveOwnerYamlPath(process.env) }).config;
  } catch {
    ownerConfig = null;
  }
  // The session's own config parse reports a broken file; here it only means
  // that no role moves (reason `session-config-invalid`).
  const agentMapping = await readAgentMapping(() => readConfigFile(repoRoot, { strict: true }), parseSessionConfig);
  const result = await routeRoles({
    roles,
    agentMapping,
    docsTasks,
    env: process.env,
    ownerConfig,
    repoRoot,
  });
  if (result.diagnostic) process.stderr.write(`${result.diagnostic}\n`);
  if (jsonMode) {
    process.stdout.write(JSON.stringify({ ok: true, quota: result.quota, decisions: result.decisions }) + '\n');
  } else {
    for (const d of result.decisions) {
      const via = d.channel ? ` via ${d.channel}:${d.model}` : '';
      process.stdout.write(`${d.role}: ${d.target}${via} (${d.reason})\n`);
    }
  }
} catch (err) {
  fail(`internal error: ${err?.message ?? String(err)}`, 2);
}
