#!/usr/bin/env node
/**
 * cursor-install.mjs — Install Session Orchestrator Cursor surface into a project.
 *
 * Links rules, slash-command wrappers, skill wrappers, and writes `.cursor/hooks.json`
 * so `/session` is a native Cursor command and hooks fire through the payload bridge.
 *
 * Usage:
 *   node cursor-install.mjs [TARGET]
 *
 *   TARGET — path to the project to install into (default: process.cwd())
 *
 * Exit codes:
 *   0 — success
 *   1 — missing or conflicting rules, invalid TARGET, or linked Cursor directories
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  statSync,
  lstatSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CURSOR_TO_CANONICAL_EVENT } from './lib/cursor-hook-bridge.mjs';
import { shellQuote as shQuote } from './lib/sh-quote.mjs';

const __filename = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(__filename);
const SO_ROOT = path.dirname(SCRIPT_DIR);

const ARGS = process.argv.slice(2);

if (ARGS.includes('-h') || ARGS.includes('--help')) {
  process.stdout.write(
    [
      'Usage: node scripts/cursor-install.mjs [TARGET]',
      '',
      'Install the Session Orchestrator Cursor surface into a project.',
      '',
      '  TARGET      path to the project to install into (default: the current directory)',
      '  -h, --help  show this help',
      '',
    ].join('\n')
  );
  process.exit(0);
}

// An unrecognised flag must not be read as TARGET: the old code resolved
// `--help` to a directory name and reported "Target directory does not exist".
const UNKNOWN = ARGS.find((a) => a.startsWith('-'));
if (UNKNOWN) {
  process.stderr.write(`ERROR: unknown option: ${UNKNOWN}\nRun with --help for usage.\n`);
  process.exit(1);
}

const TARGET = ARGS[0] ?? process.cwd();

if (!existsSync(TARGET) || !statSync(TARGET).isDirectory()) {
  process.stderr.write(`ERROR: Target directory does not exist: ${TARGET}\n`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Print banner
// ---------------------------------------------------------------------------

process.stdout.write('Session Orchestrator — Cursor IDE Setup\n');
process.stdout.write('========================================\n');
process.stdout.write('\n');
process.stdout.write(`Source: ${SO_ROOT}/.cursor/rules/\n`);
process.stdout.write(`Target: ${TARGET}/.cursor/rules/\n`);
process.stdout.write('\n');

const SOURCE_RULES_DIR = path.join(SO_ROOT, '.cursor', 'rules');

if (!existsSync(SOURCE_RULES_DIR) || !statSync(SOURCE_RULES_DIR).isDirectory()) {
  process.stderr.write(`ERROR: Source rules not found at ${SOURCE_RULES_DIR}/\n`);
  process.exit(1);
}

// Check every destination before linking or pruning. A linked parent can
// redirect writes to another project, even when each leaf is new.
for (const name of ['', 'rules', 'commands', 'skills']) {
  const dir = path.join(TARGET, '.cursor', name);
  const entry = lstatSync(dir, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) {
    process.stderr.write(`ERROR: expected a local directory at ${dir} (no symlinks)\n`);
    process.exit(1);
  }
}

function resolvesTo(installed, source) {
  try {
    return statSync(installed).isFile() && path.relative(realpathSync(installed), realpathSync(source)) === '';
  } catch {
    // Includes dangling links and loops. Leave the existing entry untouched.
    return false;
  }
}

// The installed rule locates commands, skills and scripts through its real path.
// A copied rule resolves to the consumer, while a link to a different install
// would mix two packages. Preserve either one and stop before the first write.
const locatorName = '000-session-orchestrator.mdc';
const packageRule = path.join(SOURCE_RULES_DIR, locatorName);
const installedRule = path.join(TARGET, '.cursor', 'rules', locatorName);
if (!lstatSync(packageRule, { throwIfNoEntry: false })?.isFile()) {
  process.stderr.write(`ERROR: Missing package rule at ${packageRule}. Check the installation.\n`);
  process.exit(1);
}
if (lstatSync(installedRule, { throwIfNoEntry: false }) && !resolvesTo(installedRule, packageRule)) {
  process.stderr.write(
    `ERROR: ${installedRule} must resolve to this package's ${packageRule}.\n` +
    'Check which installation to use before retrying. No files were changed.\n',
  );
  process.exit(1);
}

function _isSymlink(p) {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

function _isFile(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}

function _isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function linkPath(source, dest, label) {
  mkdirSync(path.dirname(dest), { recursive: true });
  if (_isSymlink(dest)) {
    // existsSync follows the link: false means it points at nothing.
    const state = existsSync(dest) ? 'symlink exists' : 'dangling symlink — not replacing';
    process.stdout.write(`  SKIP: ${label} (${state})\n`);
    return 'skip';
  }
  if (existsSync(dest)) {
    process.stdout.write(`  SKIP: ${label} (file exists — not overwriting)\n`);
    return 'skip';
  }
  symlinkSync(source, dest);
  process.stdout.write(`  LINK: ${label}\n`);
  return 'link';
}

let ruleLinks = 0;

const TARGET_RULES_DIR = path.join(TARGET, '.cursor', 'rules');
mkdirSync(TARGET_RULES_DIR, { recursive: true });

const entries = readdirSync(SOURCE_RULES_DIR);
for (const filename of entries) {
  if (!filename.endsWith('.mdc')) continue;
  const mdcFile = path.join(SOURCE_RULES_DIR, filename);
  if (!_isFile(mdcFile)) continue;
  const result = linkPath(mdcFile, path.join(TARGET_RULES_DIR, filename), filename);
  if (result === 'link') ruleLinks += 1;
}

const SOURCE_COMMANDS_DIR = path.join(SO_ROOT, '.cursor', 'commands');
const TARGET_COMMANDS_DIR = path.join(TARGET, '.cursor', 'commands');
let commandLinks = 0;
if (_isDir(SOURCE_COMMANDS_DIR)) {
  mkdirSync(TARGET_COMMANDS_DIR, { recursive: true });
  for (const filename of readdirSync(SOURCE_COMMANDS_DIR)) {
    if (!filename.endsWith('.md')) continue;
    const source = path.join(SOURCE_COMMANDS_DIR, filename);
    if (!_isFile(source)) continue;
    const result = linkPath(source, path.join(TARGET_COMMANDS_DIR, filename), `commands/${filename}`);
    if (result === 'link') commandLinks += 1;
  }
}

const SOURCE_SKILLS_DIR = path.join(SO_ROOT, '.cursor', 'skills');
const TARGET_SKILLS_DIR = path.join(TARGET, '.cursor', 'skills');
let skillLinks = 0;
if (_isDir(SOURCE_SKILLS_DIR)) {
  mkdirSync(TARGET_SKILLS_DIR, { recursive: true });
  for (const name of readdirSync(SOURCE_SKILLS_DIR)) {
    const source = path.join(SOURCE_SKILLS_DIR, name);
    if (!_isDir(source)) continue;
    const result = linkPath(source, path.join(TARGET_SKILLS_DIR, name), `skills/${name}`);
    if (result === 'link') skillLinks += 1;
  }
}

/**
 * Remove the links an earlier install left for a wrapper this plugin no longer
 * ships (#1501 item 6: 05c0264f dropped `commands/navigator.md` and
 * `skills/navigator`, and every installed project kept a dead link). An entry is
 * removed only when the package no longer ships that name and the dangling
 * link matches the exact path we install. A link to another filename can be
 * a project override, even when it points into this package.
 * @param {'rules'|'commands'|'skills'} kind
 */
function pruneDeadLinks(kind) {
  const sourceDir = path.join(SO_ROOT, '.cursor', kind);
  const targetDir = path.join(TARGET, '.cursor', kind);
  if (!_isDir(targetDir)) return;
  for (const name of readdirSync(targetDir)) {
    const dest = path.join(targetDir, name);
    if (!_isSymlink(dest) || existsSync(dest)) continue;
    if (existsSync(path.join(sourceDir, name))) continue;
    // linkPath writes this absolute path verbatim. Resolving '..' can turn a local override into a match.
    const pointsTo = readlinkSync(dest);
    if (pointsTo === path.join(sourceDir, name)) {
      unlinkSync(dest);
      process.stdout.write(`  PRUNE: ${kind}/${name} (dangling link into ${sourceDir})\n`);
    } else {
      process.stdout.write(`  WARN: ${kind}/${name} (dangling link, left alone: ${pointsTo})\n`);
    }
  }
}

for (const kind of ['rules', 'commands', 'skills']) pruneDeadLinks(kind);

/** Events whose hooks are guards (hooks/hooks-cursor.json wires --fail-closed hooks there). */
const FAIL_CLOSED_EVENTS = Object.freeze(['beforeShellExecution', 'preToolUse']);

function renderHooksJson(soRoot) {
  const runNode = shQuote(path.join(soRoot, 'hooks', 'run-node.sh'));
  const bridge = shQuote(path.join(soRoot, 'scripts', 'lib', 'cursor-hook-bridge.mjs'));
  const guards = JSON.parse(readFileSync(path.join(soRoot, 'hooks', 'hooks-cursor.json'), 'utf8')).hooks;
  const hooks = {};
  for (const eventName of Object.keys(CURSOR_TO_CANONICAL_EVENT)) {
    // The guard events must not run unchecked when node is missing:
    // --fail-closed makes run-node.sh exit 2 (stderr diagnostic, no stdout)
    // instead of 0, as hooks/hooks-codex.json does. Only the guards fail closed
    // (SECURITY.md); subagentStart runs telemetry only and keeps the graceful
    // degrade. NAMED CEILING (BV-004): no Cursor run in this repo measures how
    // Cursor treats exit 2 with empty stdout (block or ignore). Revisit when a
    // live Cursor probe shows the call still runs on exit 2.
    const failClosed = FAIL_CLOSED_EVENTS.includes(eventName) ? ' --fail-closed' : '';
    // The entry carries failClosed when one of its hooks asks for it (#2210).
    // Cursor reads this file only, not hooks-cursor.json, and one entry runs
    // every hook of the event.
    const blocksOnFailure = (guards[eventName] ?? []).some((group) => group.hooks.some((hook) => hook.failClosed === true));
    hooks[eventName] = [
      {
        command: `sh ${runNode}${failClosed} ${bridge} --event ${eventName}`,
        ...(blocksOnFailure ? { failClosed: true } : {}),
      },
    ];
  }
  return `${JSON.stringify({ version: 1, hooks }, null, 2)}\n`;
}

const targetHooksPath = path.join(TARGET, '.cursor', 'hooks.json');
let hooksWritten = 0;
if (_isSymlink(targetHooksPath) || existsSync(targetHooksPath)) {
  process.stdout.write('  SKIP: hooks.json (file exists — not overwriting)\n');
} else {
  mkdirSync(path.dirname(targetHooksPath), { recursive: true });
  writeFileSync(targetHooksPath, renderHooksJson(SO_ROOT), 'utf8');
  process.stdout.write('  WRITE: hooks.json\n');
  hooksWritten = 1;
}

process.stdout.write('\n');
const unresolved = ['bootstrap.md', 'session.md'].filter((file) =>
  !resolvesTo(path.join(TARGET_COMMANDS_DIR, file), path.join(SOURCE_COMMANDS_DIR, file)),
);
if (unresolved.length) {
  for (const file of unresolved) {
    process.stdout.write(`Check .cursor/commands/${file} before starting. Expected a command file from this package.\n`);
  }
} else {
  process.stdout.write(`Done! ${ruleLinks} rules linked, ${commandLinks} commands, ${skillLinks} skills, ${hooksWritten} hooks.json written.\n`);
  process.stdout.write('\nNext steps:\n');
  process.stdout.write('  1. Reload Cursor or start a new agent chat.\n');
  process.stdout.write('  2. Run /bootstrap once per project, then /session.\n');
}
