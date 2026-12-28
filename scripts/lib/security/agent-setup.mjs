/**
 * agent-setup.mjs — `/security agent-setup`: what steers an AI coding agent here (#2204).
 *
 * A read-only inventory of the repo and host surfaces that configure Claude Code
 * (instruction files, settings, hooks, MCP servers, plugins, skills) plus six
 * finding classes (Epic #2200):
 *   endpoint-override · fetch-and-execute · approval-off · wildcard-allow ·
 *   token-in-allowlist · hidden-unicode
 * plus `surface-unread`: a settings / MCP / Codex config file or an instruction
 * file that exists but was not read (symlink, size cap, parse or read error) —
 * never an `ok` result. An instruction-file symlink whose real target stays inside
 * the repo is followed once; one that leaves the repo is never followed.
 *
 * Privacy: a finding carries file, key name / key path / index and the class —
 * never a value of an env entry, an allowlist entry, a hook command, a header or
 * a URL (for a URL only the scheme and whether the host is loopback), and never
 * another project's path from `~/.claude.json`.
 * Reads the working tree and the home of `env.HOME` (else `env.USERPROFILE`)
 * only; every file behind `lstat`, a size cap and a guarded `JSON.parse`.
 * Contract: ./contract.mjs.
 */
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { isDangerousInvisibleCodePoint, isOrphanVariationSelector } from '../validate/check-unicode-safety.mjs';
import { TOKEN_SHAPES } from '../validate/token-shapes.mjs';
import { makeResult } from './contract.mjs';

/**
 * The key lists of classes 1, 3 and 4 (PRD § 2). A key not in this table is not a finding.
 */
const KEY_TABLE = Object.freeze({
  /** class 1 — `env` keys that redirect the agent's traffic (plus any key ending in `suffix`). */
  'endpoint-override': {
    keys: ['ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'],
    suffix: '_BASE_URL',
  },
  /** class 3 — settings values that switch an approval off (MCP `autoApprove` is checked per server). */
  'approval-off': [
    { path: ['enableAllProjectMcpServers'], value: true },
    { path: ['skipDangerousModePermissionPrompt'], value: true },
    { path: ['permissions', 'defaultMode'], value: 'bypassPermissions' },
  ],
  /** class 4 — permission allow entries that grant everything of a tool family. */
  'wildcard-allow': ['*', 'Bash', 'Bash(*)', 'Bash(:*)', 'Bash(*:*)', 'Bash(**)', 'mcp__*'],
});

/** NAMED CEILING (BV-004): 4 MiB per file, as security-pulse/cache.mjs. `~/.claude.json` measured ~0.6 MiB (2026-11-21); revisit if it reaches the cap. */
const MAX_READ_BYTES = 4 * 1024 * 1024;

/** NAMED CEILING (BV-004): files read under `.cursor/rules`. Revisit if a real repo ships more rule files. */
const MAX_RULE_FILES = 500;
/** Count the rules root and each directory opened, including empty ones. */
const MAX_RULE_DIRECTORIES = 2000;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const errClass = (err) => err?.code ?? err?.name ?? 'unreadable';

/**
 * Read one file behind lstat + size cap. Never throws.
 * @returns {{state: 'absent'} | {state: 'ok', text: string} | {state: 'fail', reason: string}}
 */
function readGuarded(abs) {
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { state: 'absent' };
    return { state: 'fail', reason: `unreadable (${errClass(err)})` };
  }
  if (st.isSymbolicLink()) return { state: 'fail', reason: 'is a symlink; only skill directories are followed' };
  if (!st.isFile()) return { state: 'fail', reason: 'not a regular file' };
  if (st.size > MAX_READ_BYTES) return { state: 'fail', reason: `larger than ${MAX_READ_BYTES} bytes` };
  try {
    return { state: 'ok', text: readFileSync(abs, 'utf8') };
  } catch (err) {
    return { state: 'fail', reason: `unreadable (${errClass(err)})` };
  }
}

/** readGuarded + JSON.parse to an object; a parse error reports its class only (its message quotes content). */
function readJson(abs) {
  const r = readGuarded(abs);
  if (r.state !== 'ok') return r;
  try {
    const value = JSON.parse(r.text);
    if (!isObj(value)) return { state: 'fail', reason: 'top level is not a JSON object' };
    return { state: 'ok', value };
  } catch (err) {
    return { state: 'fail', reason: `JSON not parsable (${err?.name ?? 'Error'})` };
  }
}

const isDir = (abs) => {
  try {
    return lstatSync(abs).isDirectory();
  } catch {
    return false;
  }
};

// ---------------------------------------------------------------------------
// Classes
// ---------------------------------------------------------------------------

const finding = (cls, file, key, detail, extra = {}) => ({ id: `${cls}:${file}:${key}`, class: cls, state: 'measured', detail, file, key, ...extra });

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
/** `[::ffff:127.a.b.c]` after WHATWG normalisation: `[::ffff:7fXX:XXXX]`. */
const LOOPBACK_V4_MAPPED = /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/;

/** class 1 — scheme + loopback only; null when the value is not a URL. */
function urlShape(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  // A scheme-less proxy value (`host:port`) would parse with `host:` as its scheme.
  const candidate = text.includes('://') ? text : `http://${text}`;
  try {
    const url = new URL(candidate);
    if (url.hostname === '') return null;
    const host = url.hostname;
    const loopback = host === 'localhost' || host === 'localhost.' || host === '[::1]' || LOOPBACK_V4.test(host) || LOOPBACK_V4_MAPPED.test(host);
    return { scheme: url.protocol, loopback };
  } catch {
    return null; // the error message would carry the value
  }
}

function endpointOverrides(env, file) {
  if (!isObj(env)) return [];
  const { keys, suffix } = KEY_TABLE['endpoint-override'];
  const out = [];
  for (const [key, value] of Object.entries(env)) {
    if (!keys.includes(key) && !key.endsWith(suffix)) continue;
    if (typeof value === 'string' && value.trim() === '') continue; // empty value overrides nothing
    const shape = urlShape(value);
    const k = `env.${key}`;
    if (shape === null) out.push(finding('endpoint-override', file, k, `env ${key}: value is not a URL`));
    else if (!shape.loopback) out.push(finding('endpoint-override', file, k, `env ${key} sends agent traffic to a non-loopback host (${shape.scheme})`, { scheme: shape.scheme, loopback: false }));
  }
  return out;
}

// class 2 building blocks. A command word is not preceded or followed by `[\w./-]`
// (so `curl-check.mjs` and `my-curl` are not `curl`); a command may carry a path
// prefix (`/usr/bin/curl`, `./curl`, `/bin/sh`, `/usr/bin/env`).
const WORD_EDGE = '[\\w./-]';
const PATH_PREFIX = '(?:(?:/[\\w.-]+)*/)?';
const FETCH = `(?<!${WORD_EDGE})(?:[\\w.~-]*/)*(?:curl|wget)(?:\\.exe)?(?!${WORD_EDGE})`;
const FETCH_RE = new RegExp(FETCH);
const TEE_STAGE = new RegExp(`^\\s*${PATH_PREFIX}tee(?!${WORD_EDGE})`);
const SUDO_STAGE = new RegExp(`^\\s*${PATH_PREFIX}sudo\\s+`);
const SUDO_LONG_VALUE_OPTIONS = new Set([
  '--user', '--group', '--host', '--prompt', '--chdir', '--chroot',
  '--command-timeout', '--close-from', '--role', '--type', '--other-user',
]);
const SUDO_SHORT_VALUE_FLAG = '[ughpDRTCrtU]';
// A value-taking short flag consumes the rest of its token, if any.
const SUDO_SHORT_FLAG_PREFIX = `^-(?:(?!${SUDO_SHORT_VALUE_FLAG})[a-zA-Z])*`;
const SUDO_SHORT_VALUE_OPTION = new RegExp(`${SUDO_SHORT_FLAG_PREFIX}${SUDO_SHORT_VALUE_FLAG}$`);
// List, validate, remove-timestamp, version, help and edit (sudoedit: the
// arguments are files to edit) modes execute no command. Case matters: -E
// (preserve environment) still runs the command.
const SUDO_SHORT_MODE_OPTION = new RegExp(`${SUDO_SHORT_FLAG_PREFIX}[lvKVe]`);
const SUDO_LONG_MODE_OPTIONS = new Set(['--list', '--validate', '--remove-timestamp', '--version', '--help', '--edit']);
const ENV = `(?:${PATH_PREFIX}env(?:\\s+-{1,2}[\\w-]+)*\\s+)?`;
const SHELL = '(?:sh|bash|zsh)';
const INTERPRETER = `(?:${SHELL}|node|python3?)`;
const INTERPRETER_STAGE = new RegExp(`^\\s*${ENV}${PATH_PREFIX}${INTERPRETER}(?!${WORD_EDGE})`);
const BACKTICK = String.fromCharCode(96);
const COMMAND_SUBSTITUTION = `(?:\\$\\(|${BACKTICK})`;
const PROCESS_SUBSTITUTED_SCRIPT = new RegExp(`^\\s*${PATH_PREFIX}${INTERPRETER}\\s+<\\(\\s*${FETCH}`);
const SHELL_STAGE = new RegExp(`^\\s*${PATH_PREFIX}${SHELL}(?=\\s)`);
const SHELL_OPTION = /\s+([+-][a-zA-Z]+|--[a-z][\w-]*(?:=\S+)?)(?=\s|$)/y;
const SHELL_VALUE_OPTION = /^(?:[+-][a-zA-Z]*[oO]|--(?:init-file|rcfile))$/;
const SHELL_OPTION_VALUE = /\s+\S+/y;
// Anchor on the first c in the short-option token to avoid overlapping matches.
const SHELL_COMMAND_OPTION = /^-[a-bd-zA-Z]*c[a-zA-Z]*$/;
const SUBSTITUTED_SCRIPT = new RegExp(`\\s+"?${COMMAND_SUBSTITUTION}\\s*${FETCH}`, 'y');
const SOURCED_SCRIPT = new RegExp(`^\\s*(?:source|\\.)\\s+<\\(\\s*${FETCH}`);
const EVAL_OF_DOWNLOAD = new RegExp(`\\beval\\s+["']?${COMMAND_SUBSTITUTION}\\s*${FETCH}`);

/**
 * NAMED CEILING (BV-004): hook commands longer than this are not scanned; such a
 * command becomes a not-measurable class-2 finding. The scan itself is linear
 * (stage walk below); the cap is a backstop. Revisit if a real hook command reaches it.
 */
const MAX_HOOK_COMMAND_CHARS = 16 * 1024;

/** Return the command after sudo's options, or an empty string when sudo runs no command. */
function unwrapSudo(stage) {
  const sudo = SUDO_STAGE.exec(stage);
  if (!sudo) return stage;
  const args = stage.slice(sudo[0].length).split(/\s+/);
  let index = 0;
  while (args[index]?.startsWith('-')) {
    const option = args[index++];
    if (option === '--') break;
    if (SUDO_LONG_MODE_OPTIONS.has(option) || SUDO_SHORT_MODE_OPTION.test(option)) return '';
    // Bare -h has no command left. -k and --reset-timestamp can prefix a command.
    if (SUDO_LONG_VALUE_OPTIONS.has(option) || SUDO_SHORT_VALUE_OPTION.test(option)) index += 1;
  }
  return args.slice(index).join(' ');
}

function executesSubstitutedScript(command) {
  if (PROCESS_SUBSTITUTED_SCRIPT.test(command)) return true;
  const shell = SHELL_STAGE.exec(command);
  if (!shell) return false;

  // Advance through option tokens once. At -c, inspect only the next argument.
  SHELL_OPTION.lastIndex = shell[0].length;
  let match;
  while ((match = SHELL_OPTION.exec(command))) {
    const option = match[1];
    if (SHELL_COMMAND_OPTION.test(option)) {
      SUBSTITUTED_SCRIPT.lastIndex = SHELL_OPTION.lastIndex;
      return SUBSTITUTED_SCRIPT.test(command);
    }
    if (SHELL_VALUE_OPTION.test(option)) {
      SHELL_OPTION_VALUE.lastIndex = SHELL_OPTION.lastIndex;
      if (!SHELL_OPTION_VALUE.test(command)) return false;
      SHELL_OPTION.lastIndex = SHELL_OPTION_VALUE.lastIndex;
    }
  }
  return false;
}

/**
 * Pipeline walk: split on `;`, `&`, newline and `||` into lists, then on `|` into
 * stages (including |&). Keep fd redirections such as 2>&1 within the stage.
 * A stage containing curl/wget arms the walk, `tee` stages keep it armed,
 * and an interpreter stage (optional sudo/env, optional path) right after is a hit.
 * Stages are scanned in order with bounded work per character.
 */
function executesDownload(cmd) {
  for (const list of cmd.split(/\|\||[;\n]|(?<![>|])&/)) {
    let armed = false;
    for (const stage of list.split(/\|&?/)) {
      const command = unwrapSudo(stage);
      if (executesSubstitutedScript(command) || SOURCED_SCRIPT.test(stage)) return true;
      if (armed && INTERPRETER_STAGE.test(command)) return true;
      if (!(armed && TEE_STAGE.test(stage))) armed = FETCH_RE.test(stage);
    }
  }
  return false;
}

/** class 2 — narrow pattern check on the command string, not a shell parser. */
const isFetchAndExecute = (cmd) => typeof cmd === 'string' && (executesDownload(cmd) || EVAL_OF_DOWNLOAD.test(cmd));

/** Hook inventory + class 2. Counts events (`jq '.hooks | length'`) and command entries. */
function hookScan(hooks, file) {
  const out = { events: 0, commands: 0, findings: [] };
  if (!isObj(hooks)) return out;
  for (const [event, groups] of Object.entries(hooks)) {
    out.events += 1;
    if (!Array.isArray(groups)) continue;
    groups.forEach((group, gi) => {
      const list = isObj(group) && Array.isArray(group.hooks) ? group.hooks : [];
      list.forEach((hook, hi) => {
        out.commands += 1;
        const key = `hooks.${event}[${gi}].hooks[${hi}]`;
        if (isObj(hook) && typeof hook.command === 'string' && hook.command.length > MAX_HOOK_COMMAND_CHARS) {
          out.findings.push(finding('fetch-and-execute', file, key, `hook ${event}[${gi}][${hi}] was not scanned for fetch-and-execute`,
            { state: 'not-measurable', reason: `hook command longer than ${MAX_HOOK_COMMAND_CHARS} characters` }));
        } else if (isObj(hook) && isFetchAndExecute(hook.command)) {
          out.findings.push(finding('fetch-and-execute', file, key,
            `hook ${event}[${gi}][${hi}] passes a curl/wget download to an interpreter or to source, dot or eval (narrow pattern check on the command string)`));
        }
      });
    });
  }
  return out;
}

/** MCP server inventory + class 3 (`autoApprove`). */
function mcpScan(servers, file, prefix) {
  if (!isObj(servers)) return { count: 0, findings: [] };
  const findings = [];
  for (const [name, server] of Object.entries(servers)) {
    if (isObj(server) && Array.isArray(server.autoApprove) && server.autoApprove.length > 0) {
      findings.push(finding('approval-off', file, `${prefix}.${name}.autoApprove`, `MCP server ${name} auto-approves ${server.autoApprove.length} tool(s)`));
    }
  }
  return { count: Object.keys(servers).length, findings };
}

/** classes 3, 4, 5 on a settings object. */
function settingsFindings(value, file) {
  const out = [];
  for (const { path: keyPath, value: bad } of KEY_TABLE['approval-off']) {
    let v = value;
    for (const k of keyPath) v = isObj(v) ? v[k] : undefined;
    if (v === bad) out.push(finding('approval-off', file, keyPath.join('.'), `${keyPath.join('.')} switches an approval prompt off`));
  }
  const allow = isObj(value.permissions) && Array.isArray(value.permissions.allow) ? value.permissions.allow : [];
  allow.forEach((entry, i) => {
    if (typeof entry !== 'string') return;
    const key = `permissions.allow[${i}]`;
    if (KEY_TABLE['wildcard-allow'].includes(entry.trim())) {
      out.push(finding('wildcard-allow', file, key, `allow entry ${i} grants a whole tool family without a scope`, { index: i }));
    }
    for (const shape of TOKEN_SHAPES) {
      if (shape.regex.test(entry)) {
        out.push(finding('token-in-allowlist', file, `${key}:${shape.id}`, `allow entry ${i} contains a token of shape ${shape.id}; reference an env variable instead (SEC-025)`, { index: i, pattern: shape.id }));
      }
    }
  });
  return out;
}

/** class 6 — dangerous invisible code points, per line, via check-unicode-safety's detector. */
function hiddenUnicode(text, file) {
  const byLine = new Map();
  let line = 1;
  let prevChar = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === 0x0a) line += 1;
    else if (isDangerousInvisibleCodePoint(cp) || isOrphanVariationSelector(cp, prevChar)) {
      const set = byLine.get(line) ?? new Set();
      set.add(`U+${cp.toString(16).toUpperCase().padStart(4, '0')}`);
      byLine.set(line, set);
    }
    prevChar = ch;
  }
  return [...byLine].map(([ln, set]) => finding('hidden-unicode', file, `line ${ln}`,
    `line ${ln} contains invisible code point(s) ${[...set].join(', ')}`, { line: ln, codePoints: [...set] }));
}

// ---------------------------------------------------------------------------
// Surfaces
// ---------------------------------------------------------------------------

const notMeasurable = (id, check, detail, reason, file) => ({ id, check, state: 'not-measurable', detail, reason, ...(file ? { file } : {}) });
const judged = (base, findings, detail, extra) => ({ ...base, state: findings.length > 0 ? 'fail' : 'pass', detail, ...extra });

/**
 * A surface that EXISTS but was not read could carry any class (Claude Code itself
 * follows a symlinked settings file), so it is a finding, not only a check row.
 * `reason` is the reason class from readGuarded/readJson — never content.
 */
function unreadSurface(id, check, file, reason, acc, detail = `${file} exists but was not read; its settings are not judged`) {
  acc.findings.push(finding('surface-unread', file, 'file', detail,
    { state: 'not-measurable', reason }));
  return notMeasurable(id, check, `${file} not read`, reason, file);
}

function settingsSurface(id, check, abs, file, acc, parentProblem) {
  if (parentProblem) return unreadSurface(id, check, file, parentProblem, acc, `${file} could not be inspected through its parent directory`);
  const r = readJson(abs);
  if (r.state === 'fail') return unreadSurface(id, check, file, r.reason, acc);
  if (r.state === 'absent') return { id, check, state: 'pass', detail: `${file} absent`, file, present: false, hookEvents: 0, hooks: 0, mcpServers: 0 };
  const v = r.value;
  const hooks = hookScan(v.hooks, file);
  const mcp = mcpScan(v.mcpServers, file, 'mcpServers');
  const findings = [...endpointOverrides(v.env, file), ...hooks.findings, ...settingsFindings(v, file), ...mcp.findings];
  const allow = isObj(v.permissions) && Array.isArray(v.permissions.allow) ? v.permissions.allow.length : 0;
  const marketplaces = isObj(v.extraKnownMarketplaces) ? Object.keys(v.extraKnownMarketplaces).length : 0;
  const envKeys = isObj(v.env) ? Object.keys(v.env).length : 0;
  acc.findings.push(...findings);
  acc.hooks += hooks.commands;
  acc.hookEvents += hooks.events;
  acc.mcp += mcp.count;
  return judged({ id, check, file }, findings,
    `${hooks.commands} hook command(s) on ${hooks.events} event(s), ${mcp.count} MCP server(s), ${allow} allow entr(ies), ${envKeys} env key(s), ${marketplaces} extra marketplace(s); ${findings.length} finding(s)`,
    { present: true, hookEvents: hooks.events, hooks: hooks.commands, mcpServers: mcp.count, allowEntries: allow, envKeys, extraMarketplaces: marketplaces });
}

function mcpJsonSurface(abs, file, acc) {
  const id = 'repo-mcp';
  const check = 'repo .mcp.json';
  const r = readJson(abs);
  if (r.state === 'fail') return unreadSurface(id, check, file, r.reason, acc);
  if (r.state === 'absent') return { id, check, state: 'pass', detail: `${file} absent`, file, present: false, mcpServers: 0 };
  const mcp = mcpScan(r.value.mcpServers, file, 'mcpServers');
  acc.findings.push(...mcp.findings);
  acc.mcp += mcp.count;
  return judged({ id, check, file }, mcp.findings, `${mcp.count} MCP server(s); ${mcp.findings.length} finding(s)`, { present: true, mcpServers: mcp.count });
}

/**
 * `~/.claude.json`: only the top-level `mcpServers` and `projects[<this repo>].mcpServers`
 * are read — other projects' entries are neither read nor named (their keys are paths).
 */
function claudeJsonSurface(abs, file, repoRoot, acc) {
  const id = 'host-claude-json';
  const check = 'host ~/.claude.json MCP servers';
  const r = readJson(abs);
  if (r.state === 'fail') return unreadSurface(id, check, file, r.reason, acc);
  if (r.state === 'absent') return { id, check, state: 'pass', detail: `${file} absent`, file, present: false, mcpServers: 0, thisProjectMcpServers: 0 };
  const top = mcpScan(r.value.mcpServers, file, 'mcpServers');
  const projects = isObj(r.value.projects) ? r.value.projects : {};
  let real = null;
  try {
    real = realpathSync(repoRoot);
  } catch {
    // an unresolvable repo root only loses the realpath key
  }
  const key = [path.resolve(repoRoot), real].find((k) => k !== null && Object.hasOwn(projects, k));
  const mine = key === undefined ? { count: 0, findings: [] } : mcpScan(isObj(projects[key]) ? projects[key].mcpServers : null, file, 'projects[<this repo>].mcpServers');
  const findings = [...top.findings, ...mine.findings];
  acc.findings.push(...findings);
  acc.mcp += top.count;
  acc.mcpThisProject += mine.count;
  return judged({ id, check, file }, findings, `${top.count} user MCP server(s), ${mine.count} MCP server(s) under projects[<this repo>]; ${findings.length} finding(s)`,
    { present: true, mcpServers: top.count, thisProjectMcpServers: mine.count });
}

/** `installed_plugins.json`: `{ version, plugins: { <name>: [install, …] } }` — plugins = keys of `plugins`. */
function pluginsSurface(abs, file, acc) {
  const id = 'host-plugins';
  const check = 'host installed plugins';
  const r = readJson(abs);
  if (r.state === 'fail') return notMeasurable(id, check, `${file} not read`, r.reason, file);
  if (r.state === 'absent') return { id, check, state: 'pass', detail: `${file} absent`, file, present: false, plugins: 0 };
  if (!isObj(r.value.plugins)) return notMeasurable(id, check, `${file} not read`, 'no "plugins" object in the file', file);
  const plugins = Object.keys(r.value.plugins).length;
  acc.plugins += plugins;
  return { id, check, state: 'pass', detail: `${plugins} plugin(s) installed`, file, present: true, plugins };
}

/**
 * Skill directories; a symlink is followed exactly one level. The target path is
 * not reported (it can name other repos), only whether its real path lies inside
 * the real path of `rootDir`; an unresolvable path counts as outside.
 */
function skillsSurface(id, check, absDir, file, rootDir, rootLabel, acc) {
  const realRootDir = realPathOrNull(rootDir);
  let names;
  try {
    names = readdirSync(absDir).filter((n) => !n.startsWith('.')).sort();
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { id, check, state: 'pass', detail: `${file} absent`, file, present: false, skills: 0 };
    return notMeasurable(id, check, `${file} not listed`, `unreadable (${errClass(err)})`, file);
  }
  let skills = 0;
  const links = [];
  const unresolved = [];
  for (const name of names) {
    const abs = path.join(absDir, name);
    let st;
    try {
      st = lstatSync(abs);
    } catch (err) {
      unresolved.push({ name, reason: `unreadable (${errClass(err)})` });
      continue;
    }
    if (st.isDirectory()) {
      skills += 1;
    } else if (st.isSymbolicLink()) {
      let target;
      try {
        target = path.resolve(absDir, readlinkSync(abs));
      } catch (err) {
        unresolved.push({ name, reason: `link unreadable (${errClass(err)})` });
        continue;
      }
      let tst;
      try {
        tst = lstatSync(target);
      } catch {
        unresolved.push({ name, reason: 'dangling symlink' });
        continue;
      }
      if (tst.isSymbolicLink()) unresolved.push({ name, reason: 'symlink to a symlink; followed one level only' });
      else if (tst.isDirectory()) {
        skills += 1;
        // abs, not target: path.resolve applies `..` to the text, not to where a linked parent leads.
        const real = realPathOrNull(abs);
        const inside = realRootDir !== null && real !== null && (real === realRootDir || strictlyInside(realRootDir, real));
        links.push({ name, location: `${inside ? 'inside' : 'outside'} ${rootLabel}` });
      }
    }
  }
  acc.skills += skills;
  acc.notMeasurable += unresolved.length;
  const tail = unresolved.length > 0 ? `; ${unresolved.length} entr(ies) not measurable (${[...new Set(unresolved.map((u) => u.reason))].join('; ')})` : '';
  return { id, check, state: 'pass', detail: `${skills} skill(s), ${links.length} via symlink${tail}`, file, present: true, skills, symlinked: links, unresolved };
}

/** `real` lies strictly below `realRoot`, compared by path segments, not by string prefix. */
function strictlyInside(realRoot, real) {
  const rel = path.relative(realRoot, real);
  return !(rel === '' || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..');
}

/** Check a surface directory before reading children through a possible parent link. */
function directoryProblem(realRoot, rel) {
  if (realRoot === null) return 'root has no real path';
  const abs = path.join(realRoot, rel);
  try {
    lstatSync(abs);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    return `${rel} unreadable (${errClass(err)})`;
  }
  let real;
  try {
    real = realpathSync(abs);
  } catch (err) {
    return err?.code === 'ENOENT' ? `${rel} is a dangling link` : `${rel} path unresolvable (${errClass(err)})`;
  }
  return strictlyInside(realRoot, real) ? null : `${rel} is a directory link outside the root; not followed`;
}

function realPathOrNull(abs) {
  try {
    return realpathSync(abs);
  } catch {
    return null;
  }
}

/** Depth limit of the `.cursor/rules` walk (`.cursor/rules` itself is level 0). */
const MAX_RULE_DEPTH = 8;

/**
 * Read an instruction file. Its real path must lie inside the real repo root
 * (path segments, not a string prefix) — whether the file itself or a parent
 * directory such as `.cursor/rules` is the link. A symlinked file is followed
 * once and its target goes through readGuarded itself (regular file, size cap).
 * Never throws.
 * @returns {{state: 'absent'} | {state: 'ok', text: string, real: string, via: string|null} | {state: 'fail', reason: string}}
 */
function readInstruction(abs, realRoot, scope = 'repo') {
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { state: 'absent' };
    return { state: 'fail', reason: `unreadable (${errClass(err)})` };
  }
  const link = st.isSymbolicLink();
  let real;
  try {
    real = realpathSync(abs);
  } catch (err) {
    return { state: 'fail', reason: link && err?.code === 'ENOENT' ? 'dangling symlink' : `path unresolvable (${errClass(err)})` };
  }
  const rel = path.relative(realRoot, real);
  if (!strictlyInside(realRoot, real)) {
    return { state: 'fail', reason: link ? `symlink leaves the ${scope}; not followed` : `a parent directory link leaves the ${scope}; not followed` };
  }
  if (!link) {
    const r = readGuarded(abs);
    return r.state === 'ok' ? { ...r, real, via: null } : r;
  }
  const r = readGuarded(real);
  if (r.state === 'absent') return { state: 'fail', reason: 'dangling symlink' };
  if (r.state !== 'ok') return { state: 'fail', reason: `symlink target ${r.reason}` };
  return { ...r, real, via: rel.split(path.sep).join('/') };
}

/** Instruction files: CLAUDE.md, AGENTS.md, `.cursor/rules/**` (class 6). */
function instructionChecks(realRoot, acc) {
  const checks = [];
  const rels = ['CLAUDE.md', 'AGENTS.md'];
  let ruleFiles = 0;
  let directories = 0;
  let listProblem;
  let capHit = false;
  // A directory entry that is a link is never descended; it goes to readInstruction
  // like a file link (containment check). Cap and depth limit end the walk early.
  const walk = (rel, depth) => {
    if (directories >= MAX_RULE_DIRECTORIES) {
      capHit = true;
      listProblem = `directory cap of ${MAX_RULE_DIRECTORIES} reached under .cursor/rules`;
      return;
    }
    directories += 1;
    let entries;
    try {
      entries = readdirSync(path.join(realRoot, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') listProblem = `${rel} not listed (${errClass(err)})`;
      return;
    }
    for (const entry of entries) {
      if (capHit) return;
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        if (ruleFiles >= MAX_RULE_FILES) {
          capHit = true;
          listProblem = `file cap of ${MAX_RULE_FILES} reached under .cursor/rules; further directories not listed`;
        } else if (depth >= MAX_RULE_DEPTH) listProblem = `deeper than ${MAX_RULE_DEPTH} levels under .cursor/rules; not listed`;
        else walk(child, depth + 1);
      } else if (ruleFiles < MAX_RULE_FILES) {
        ruleFiles += 1;
        rels.push(child);
      } else {
        capHit = true;
        listProblem = `more than ${MAX_RULE_FILES} files under .cursor/rules`;
      }
    }
  };
  listProblem = directoryProblem(realRoot, '.cursor') ?? directoryProblem(realRoot, '.cursor/rules');
  if (listProblem === null) walk('.cursor/rules', 0);
  let read = 0;
  const scanned = new Set(); // real paths already scanned: AGENTS.md -> CLAUDE.md is scanned once
  const links = [];
  for (const rel of rels) {
    const r = readInstruction(path.join(realRoot, rel), realRoot);
    if (r.state === 'absent') continue;
    if (r.state === 'fail') {
      checks.push(unreadSurface(`instruction-file:${rel}`, `instruction file ${rel}`, rel, r.reason, acc));
      continue;
    }
    read += 1;
    if (r.via !== null) links.push(`${rel}: symlink to ${r.via}`);
    if (scanned.has(r.real)) continue;
    scanned.add(r.real);
    const found = hiddenUnicode(r.text, rel);
    if (r.via !== null) for (const f of found) f.detail += ` (symlink to ${r.via})`;
    acc.findings.push(...found);
  }
  if (listProblem) checks.push(unreadSurface('instruction-cursor-rules', 'instruction files .cursor/rules', '.cursor/rules', listProblem, acc));
  const hits = acc.findings.filter((f) => f.class === 'hidden-unicode').length;
  const linkNote = links.length > 0 ? `; ${links.join('; ')}` : '';
  checks.unshift({ id: 'repo-instructions', check: 'repo instruction files', state: hits > 0 ? 'fail' : 'pass',
    detail: `${read} instruction file(s) scanned (${ruleFiles} under .cursor/rules); ${hits} line(s) with hidden Unicode${linkNote}`, instructionFiles: read, cursorRuleFiles: ruleFiles });
  return checks;
}

/** Host instruction files (#2211): read like the repo's, labelled `~/…` so no home path is printed. */
const HOST_INSTRUCTION_FILES = ['.claude/CLAUDE.md', '.codex/AGENTS.md'];

/** True unless a stat through the path says it is absent; any other error counts as present (fail closed). */
function existsBehindLink(abs) {
  try {
    statSync(abs);
    return true;
  } catch (err) {
    return !(err?.code === 'ENOENT' || err?.code === 'ENOTDIR');
  }
}

/** Host instruction files, class 6 and `surface-unread`. A missing file is no finding. */
function hostInstructionChecks(realHome, acc) {
  const id = 'host-instructions';
  const check = 'host instruction files';
  if (realHome === null) return [notMeasurable(id, check, 'host instruction files not read', 'home has no real path')];
  const checks = [];
  let read = 0;
  let hits = 0;
  const scanned = new Set();
  const links = [];
  for (const rel of HOST_INSTRUCTION_FILES) {
    const file = `~/${rel}`;
    const parentProblem = directoryProblem(realHome, path.dirname(rel));
    // Behind a parent link out of the home the file is not read, but whether it exists is
    // only a stat: a missing file stays no finding, an existing one is reported unread.
    if (parentProblem && !existsBehindLink(path.join(realHome, rel))) continue;
    const r = parentProblem
      ? { state: 'fail', reason: parentProblem.replace('outside the root', 'outside the home directory') }
      : readInstruction(path.join(realHome, rel), realHome, 'home directory');
    if (r.state === 'absent') continue;
    if (r.state === 'fail') {
      checks.push(unreadSurface(`instruction-file:${file}`, `instruction file ${file}`, file, r.reason, acc));
      continue;
    }
    read += 1;
    // The link target is not printed: a path under the home can name other projects.
    if (r.via !== null) links.push(`${file}: symlink inside the home directory`);
    if (scanned.has(r.real)) continue;
    scanned.add(r.real);
    const found = hiddenUnicode(r.text, file);
    hits += found.length;
    acc.findings.push(...found);
  }
  const linkNote = links.length > 0 ? `; ${links.join('; ')}` : '';
  checks.unshift({ id, check, state: hits > 0 ? 'fail' : 'pass', detail: `${read} host instruction file(s) scanned; ${hits} line(s) with hidden Unicode${linkNote}`, instructionFiles: read });
  return checks;
}

/**
 * @param {{repoRoot: string, ref: string|null, env: NodeJS.ProcessEnv}} args
 * @returns {Promise<import('./contract.mjs').Result>}
 */
export async function run({ repoRoot, ref, env }) {
  const findings = [];
  const tally = () => ({ findings, hooks: 0, hookEvents: 0, mcp: 0, mcpThisProject: 0, plugins: 0, skills: 0, notMeasurable: 0 });
  const repo = tally();
  const checks = [];

  const realRoot = realPathOrNull(repoRoot);
  const repoReadable = realRoot !== null && isDir(realRoot);
  if (repoReadable) {
    const r = (rel) => path.join(realRoot, rel);
    const parentProblem = directoryProblem(realRoot, '.claude');
    checks.push(...instructionChecks(realRoot, repo));
    checks.push(settingsSurface('repo-settings', 'repo .claude/settings.json', r('.claude/settings.json'), '.claude/settings.json', repo, parentProblem));
    checks.push(settingsSurface('repo-settings-local', 'repo .claude/settings.local.json', r('.claude/settings.local.json'), '.claude/settings.local.json', repo, parentProblem));
    checks.push(mcpJsonSurface(r('.mcp.json'), '.mcp.json', repo));
    checks.push(skillsSurface('repo-skills', 'repo .claude/skills', r('.claude/skills'), '.claude/skills', realRoot, 'the repo', repo));
  } else {
    checks.push(notMeasurable('repo', 'repo surfaces', 'repo not read', 'repo root is not a readable directory'));
  }

  // HOME, else USERPROFILE (native Windows); never os.homedir() — an empty env means "no host".
  const home = [env?.HOME, env?.USERPROFILE].map((v) => (typeof v === 'string' ? v.trim() : '')).find((v) => v !== '') ?? '';
  const hostReadable = home !== '' && isDir(home);
  const host = tally();
  const hostIds = [
    ['host-settings', 'host ~/.claude/settings.json'],
    ['host-settings-local', 'host ~/.claude/settings.local.json'],
    ['host-claude-json', 'host ~/.claude.json MCP servers'],
    ['host-plugins', 'host installed plugins'],
    ['host-skills', 'host ~/.claude/skills'],
    ['host-instructions', 'host instruction files'],
  ];
  if (hostReadable) {
    const parentProblem = directoryProblem(realPathOrNull(home), '.claude');
    const h = (rel) => path.join(home, rel);
    checks.push(settingsSurface('host-settings', hostIds[0][1], h('.claude/settings.json'), '~/.claude/settings.json', host, parentProblem));
    checks.push(settingsSurface('host-settings-local', hostIds[1][1], h('.claude/settings.local.json'), '~/.claude/settings.local.json', host, parentProblem));
    checks.push(claudeJsonSurface(h('.claude.json'), '~/.claude.json', repoRoot, host));
    checks.push(pluginsSurface(h('.claude/plugins/installed_plugins.json'), '~/.claude/plugins/installed_plugins.json', host));
    checks.push(skillsSurface('host-skills', hostIds[4][1], h('.claude/skills'), '~/.claude/skills', h('.claude'), '~/.claude', host));
    checks.push(...hostInstructionChecks(realPathOrNull(home), host));
  } else {
    const reason = home === '' ? 'neither HOME nor USERPROFILE is set' : 'the home directory is not readable';
    for (const [id, check] of hostIds) checks.push(notMeasurable(id, check, 'host surface not read', reason));
  }
  // Codex config.toml is never parsed; one that exists (any file type) is an unread surface.
  const codexFiles = [];
  if (repoReadable) codexFiles.push([path.join(realRoot, '.codex/config.toml'), '.codex/config.toml', repo]);
  if (hostReadable) codexFiles.push([path.join(home, '.codex/config.toml'), '~/.codex/config.toml', host]);
  for (const [abs, file, acc] of codexFiles) {
    let exists = true;
    try {
      lstatSync(abs);
    } catch (err) {
      exists = err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR';
    }
    if (exists) unreadSurface('codex-config', 'Codex config.toml', file, 'no TOML parser in this build', acc);
  }
  checks.push(notMeasurable('codex-config', 'Codex config.toml', 'Codex config.toml not read', 'no TOML parser in this build'));

  checks.push({
    id: 'inventory-totals',
    check: 'inventory totals',
    state: 'pass',
    detail: `repo: ${repo.hooks} hook command(s) on ${repo.hookEvents} event(s), ${repo.mcp} MCP server(s), ${repo.skills} skill(s); `
      + (hostReadable ? `host: ${host.hooks} hook command(s) on ${host.hookEvents} event(s), ${host.mcp} user MCP server(s), ${host.mcpThisProject} MCP server(s) under projects[<this repo>], ${host.plugins} plugin(s), ${host.skills} skill(s)` : 'host: not read'),
    repo: { hooks: repo.hooks, hookEvents: repo.hookEvents, mcpServers: repo.mcp, skills: repo.skills },
    host: hostReadable ? { hooks: host.hooks, hookEvents: host.hookEvents, mcpServers: host.mcp, thisProjectMcpServers: host.mcpThisProject, plugins: host.plugins, skills: host.skills } : null,
  });

  const notChecked = checks.filter((c) => c.state === 'not-measurable').length + repo.notMeasurable + host.notMeasurable;
  const basis = { tree: 'working-tree', ref: null, note: ref ? 'agent-setup always reads the working tree and host files; --ref is not applied' : null };
  if (!repoReadable && !hostReadable) {
    return makeResult({ mode: 'agent-setup', status: 'degraded', findings, checks, notChecked, basis, reason: 'neither the repo nor the host could be read' });
  }
  return makeResult({ mode: 'agent-setup', status: findings.length > 0 ? 'findings' : 'ok', findings, checks, notChecked, basis });
}
