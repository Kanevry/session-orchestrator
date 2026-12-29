#!/usr/bin/env node
/**
 * check-plugin-monitors.mjs — Validate plugin monitor registration (#427).
 *
 * Checks:
 *   1. .claude-plugin/plugin.json is readable and valid JSON
 *   2. experimental.monitors is a non-empty string path (repo-root-relative)
 *   3. The referenced monitors file exists and is valid JSON
 *   4. Parsed JSON is an array with length >= 2
 *   5. Each entry has required fields (name, command, description) and unique name
 *   6. Required entries ("convergence-monitor", "wave-transcript-tail" #1114)
 *      and their watcher scripts exist on disk
 *   7. Each entry's command starts a shipped script under ${CLAUDE_PLUGIN_ROOT}
 *   8. Any `when` field is a non-empty string, and any `on-skill-invoke:<skill>`
 *      trigger resolves to an existing `skills/<skill>/SKILL.md`
 *
 * Usage:
 *   node scripts/lib/validate/check-plugin-monitors.mjs <plugin-root>
 */

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const pluginRoot = process.argv[2];
if (!pluginRoot) {
  console.error('Usage: check-plugin-monitors.mjs <plugin-root>');
  process.exit(1);
}

let passed = 0;
let failed = 0;

function pass(msg) { console.log(`  PASS: ${msg}`); passed += 1; }
function fail(msg) { console.log(`  FAIL: ${msg}`); failed += 1; }
function finish() {
  console.log('');
  console.log(`Results: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

const REQUIRED_MONITOR_NAMES = [
  'convergence-monitor',
  'wave-transcript-tail',
];
const REQUIRED_FIELDS = ['name', 'command', 'description'];
const REQUIRED_SCRIPTS = [
  'scripts/lib/convergence-monitor.mjs',
  'scripts/lib/wave-transcript-tail.mjs',
];

console.log('--- Check 1: .claude-plugin/plugin.json experimental.monitors ---');

const PLUGIN_JSON = join(pluginRoot, '.claude-plugin', 'plugin.json');

let pluginJson;
try {
  pluginJson = JSON.parse(readFileSync(PLUGIN_JSON, 'utf8'));
  pass('.claude-plugin/plugin.json is readable and valid JSON');
} catch (err) {
  fail(`cannot read .claude-plugin/plugin.json: ${err.message}`);
  finish();
}

const monitorsPath = pluginJson?.experimental?.monitors;
if (typeof monitorsPath === 'string' && monitorsPath.length > 0) {
  pass(`experimental.monitors is a string path: "${monitorsPath}"`);
} else {
  fail(
    `experimental.monitors must be a non-empty string path; ` +
    `got ${typeof monitorsPath} (${JSON.stringify(monitorsPath)})`,
  );
  finish();
}

const monitorsRel = monitorsPath.replace(/^\.\//, '');
const monitorsAbs = join(pluginRoot, monitorsRel);

if (existsSync(monitorsAbs)) {
  pass(`monitors file exists at ${monitorsRel}`);
} else {
  fail(`monitors file not found at ${monitorsRel} (resolved: ${monitorsAbs})`);
  finish();
}

let monitors;
try {
  monitors = JSON.parse(readFileSync(monitorsAbs, 'utf8'));
  pass(`${monitorsRel} is valid JSON`);
} catch (err) {
  fail(`${monitorsRel} is not valid JSON: ${err.message}`);
  finish();
}

if (Array.isArray(monitors) && monitors.length >= 2) {
  pass(`${monitorsRel} is an array with length ${monitors.length} (>= 2)`);
} else {
  fail(
    `${monitorsRel} must be an array with length >= 2; ` +
    `got ${Array.isArray(monitors) ? `array length ${monitors.length}` : typeof monitors}`,
  );
  finish();
}

let allEntriesValid = true;
for (let i = 0; i < monitors.length; i += 1) {
  const entry = monitors[i];
  if (!entry || typeof entry !== 'object') {
    fail(`monitors[${i}] is not an object`);
    allEntriesValid = false;
    continue;
  }
  for (const field of REQUIRED_FIELDS) {
    if (typeof entry[field] !== 'string' || entry[field].length === 0) {
      fail(`monitors[${i}] missing required field "${field}" (or not a non-empty string)`);
      allEntriesValid = false;
    }
  }
}
if (allEntriesValid) {
  pass(`all ${monitors.length} entries have required fields (name, command, description)`);
}

const names = monitors.map((m) => m?.name).filter((n) => typeof n === 'string');
const dups = names.filter((n, idx) => names.indexOf(n) !== idx);
if (dups.length === 0) {
  pass(`all ${names.length} monitor names are unique`);
} else {
  fail(`duplicate monitor names: ${[...new Set(dups)].join(', ')}`);
}

for (const required of REQUIRED_MONITOR_NAMES) {
  if (names.includes(required)) {
    pass(`monitors array contains required entry "${required}"`);
  } else {
    fail(`monitors array is missing required entry "${required}"`);
  }
}

for (const scriptRel of REQUIRED_SCRIPTS) {
  const abs = join(pluginRoot, scriptRel);
  if (existsSync(abs)) {
    pass(`watcher script exists: ${scriptRel}`);
  } else {
    fail(`watcher script missing: ${scriptRel} (resolved: ${abs})`);
  }
}

for (const { name, command } of monitors.filter((m) => typeof m?.command === 'string')) {
  const scriptRel = command.match(/\$\{CLAUDE_PLUGIN_ROOT\}"?\/([^\s"]+)/)?.[1];
  if (scriptRel && existsSync(join(pluginRoot, scriptRel))) {
    pass(`monitor "${name}" starts ${scriptRel}`);
  } else {
    fail(`monitor "${name}" starts no script the plugin ships: ${command}`);
  }
}

for (const entry of monitors.filter((m) => m && typeof m === 'object' && Object.hasOwn(m, 'when'))) {
  if (typeof entry.when !== 'string' || entry.when.trim() === '') {
    fail(`monitor "${entry.name}" has invalid "when" field: ${JSON.stringify(entry.when)}`);
    continue;
  }
  const skillMatch = entry.when.match(/^on-skill-invoke:([a-z0-9-]+)$/);
  if (skillMatch) {
    const skillRel = join('skills', skillMatch[1], 'SKILL.md');
    if (existsSync(join(pluginRoot, skillRel))) {
      pass(`monitor "${entry.name}" trigger "${entry.when}" resolves to ${skillRel}`);
    } else {
      fail(`monitor "${entry.name}" trigger "${entry.when}" targets missing skill: ${skillRel}`);
    }
  } else {
    pass(`monitor "${entry.name}" has valid "when" value: "${entry.when}"`);
  }
}

finish();
