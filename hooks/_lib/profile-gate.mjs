/**
 * profile-gate.mjs — runtime hook control: which hooks run, and how hard the
 * destructive guard blocks.
 *
 * Issue #211; profiles reworked in #1881.
 *
 * Sources, highest first:
 *   1. env `SO_HOOK_PROFILE` / `SO_DISABLED_HOOKS` (comma-separated names)
 *   2. host-local owner.yaml `hooks.profile` / `hooks.disabled`
 *      (`~/.config/session-orchestrator/owner.yaml`, never committed)
 *   3. the default profile `standard`
 * The disabled lists of env and owner.yaml are unioned; a listed name is off
 * under every profile.
 *
 * ## owner.yaml can relax, never disarm
 *
 * owner.yaml is a plain file an agent can append to, and it takes effect on the
 * next tool call. So it may only choose a profile in OWNER_PROFILES and disable
 * hooks outside SAFETY_HOOKS; anything else from owner.yaml is ignored here (and
 * rejected by owner-yaml validation, so the operator sees a WARN). Switching a
 * safety hook off, or `minimal`/`off`, stays with the env of the process the
 * operator launched. Without this, `hooks: {profile: off}` appended by one Bash
 * call turned the destructive guard off for every later call (review 2026-10-31).
 *
 * ## The project settings file is not the launch environment (#2398)
 *
 * Claude Code hands the `env` object of `<project>/.claude/settings.json` and
 * `settings.local.json` to every hook process, and in bypassPermissions mode an
 * agent writes those files without a prompt. So an `SO_*` switch whose value
 * comes from there is treated like an owner.yaml value: it may not weaken a
 * safety hook. A key counts as project-sourced when one of the two files sets
 * it AND the process sees exactly that value; a different value in the launch
 * environment wins as host-local. A settings file that exists but cannot be read
 * as JSON (a BOM and UTF-16 are decoded first) may set anything, so a value that
 * would weaken a safety hook is then ignored as well (fail-closed). A missing
 * file sets nothing. Project-sourced, `SO_DISABLED_HOOKS` loses its
 * SAFETY_HOOKS names, and `SO_HOOK_PROFILE` is ignored unless it is `strict` /
 * `full` (a profile can only weaken or keep, never tighten past strict). Each
 * ignored variable prints one stderr line per process (name and file, no value).
 *
 * The user settings (`settings*.json` in `CLAUDE_CONFIG_DIR`, else `~/.claude`)
 * are as agent-writable and follow the same rules (#2408).
 *
 * ## The harness keeps a deleted key (#2408)
 *
 * Claude Code keeps a settings `env` key in later hook processes after the key
 * is deleted from the file (measured on Claude Code 2.1.336, 2026-12-04). That
 * needs no intent: an agent that tries a switch and later removes its settings
 * edit while tidying up would leave it armed for the session. So a hit is
 * remembered per session (`CLAUDE_CODE_SESSION_ID`): one file per key and value
 * under `<os.tmpdir()>/session-orchestrator-settings-env/<sha256(session)>/`,
 * named by the key and the SHA-256 of the value (never the value), mode 0600 in
 * 0700 dirs. A later hook process of the session that sees the same value with
 * no file setting it still ignores it. Written only on a hit, read only when a
 * weakening value is set that no file sets.
 *
 * `SO_CONFIG_PROTECTION_MODE=warn` is recorded by shouldRunHook() in every hook
 * process, not only on the protected edit that config-protection judges.
 *
 * BV-004 ceiling: not recognised are (a) a switch written and deleted inside one
 * tool call, so no hook ran while the file held it; (b) a process without
 * `CLAUDE_CODE_SESSION_ID` — nothing is remembered, the #2398 behaviour; (c) an
 * agent that deletes the memory files or moves `TMPDIR` / the session id through
 * the settings `env`. In the other direction, an operator's host-local value
 * equal to a remembered one stays ignored for the rest of that session, also
 * after `--resume`. Like every guard here this is an accident guard for a
 * cooperating agent, not a containment boundary (SECURITY.md, "What the guards
 * are, and are not"). Revisit when Claude Code drops removed keys or exposes
 * the setting's source.
 *
 * Profiles:
 *   strict   — every hook, every destructive-guard rule at its policy severity.
 *              `full` is the pre-#1881 name of this profile and stays an alias.
 *   standard — DEFAULT. strict without the hooks in STANDARD_OFF_HOOKS; the
 *              destructive-guard cases in RELAXED_WARN_RULES warn instead of block.
 *   relaxed  — German "locker" (#2090). The hooks of standard; additionally every
 *              destructive-guard rule/case of class `recoverable` warns instead of
 *              block. Class `irreversible` (data git cannot bring back) still
 *              blocks. Relaxes, never disarms, so owner.yaml may choose it.
 *   minimal  — only on-session-start + pre-bash-destructive-guard (rules as in standard)
 *   off      — no hooks enabled
 *
 * Why `standard` is the default (#1881, measured 2026-10-31 over 7 days of
 * transcripts on the owner's host: 792 PreToolUse denials in 185,316 tool
 * calls): templates-first (146) is a quality nudge, not a protection. Of the
 * 136 worktree-remove-unsafe denials 110 had a target the guard could not
 * measure; only that case warns, a measured hit (valuable ignored state: 8,
 * `--force`: 18) still blocks. The STATE.md path guard (6) prevents a misplaced
 * STATE.md that /close then misses; the owner chose fewer interruptions over
 * that check. strict keeps all three.
 *
 * An unknown env profile is ignored with one stderr warning (owner.yaml or the
 * default then decides). An invalid owner.yaml `hooks` section is dropped by
 * `loadOwnerConfig()` (stderr WARN there), so the default decides.
 *
 * Rule classes (#2090): each policy rule carries `class` — `irreversible` or
 * `recoverable`. A missing or unknown class reads as `irreversible`, so a rule
 * that never declared one cannot become relaxed by accident. effectiveSeverity()
 * is the one place deciding block vs warn per profile and class.
 *
 * Usage in each hook handler (at the very top, before any other logic):
 *   import { shouldRunHook } from './_lib/profile-gate.mjs';
 *   if (!shouldRunHook('on-session-start')) process.exit(0);
 *
 * ## No static repo imports (#992)
 *
 * The destructive guard imports this module statically and binds every other
 * repo module late, so a broken module cannot crash it at ESM link time (exit 1
 * = fail OPEN). This module therefore imports only `node:` builtins and loads
 * owner.yaml through a synchronous `require()` inside a try: a broken
 * `owner-yaml.mjs` means "no host override", never a dead guard.
 */

import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);

/** Hook names enabled in the "minimal" profile. */
const MINIMAL_HOOKS = new Set([
  'on-session-start',
  'pre-bash-destructive-guard',
]);

/** Hooks the "standard" profile leaves off (they run under strict). */
export const STANDARD_OFF_HOOKS = Object.freeze([
  'pre-bash-templates-first',
  'pre-tool-state-md-path-guard',
]);

/**
 * Destructive-guard cases (`<rule id>` or `<rule id>/<case>`) that warn instead
 * of block under every profile but strict.
 */
export const RELAXED_WARN_RULES = Object.freeze([
  'worktree-remove-unsafe/unmeasurable',
]);

/** Profiles owner.yaml may choose (`minimal` and `off` switch safety hooks off). */
export const OWNER_PROFILES = Object.freeze(['strict', 'full', 'standard', 'relaxed']);

/** Policy rule classes; anything else normalizes to `irreversible` (#2090). */
export const RULE_CLASSES = Object.freeze(['irreversible', 'recoverable']);

/**
 * Hooks owner.yaml cannot disable: they stop an agent from destroying data,
 * escaping its wave scope or loosening a quality gate. The launch environment
 * can; the project settings file cannot (#2398).
 */
export const SAFETY_HOOKS = Object.freeze([
  'pre-bash-destructive-guard',
  'enforce-scope',
  'enforce-commands',
  'pre-bash-sessions-ledger-guard',
  'pre-edit-sessions-ledger-guard',
  'config-protection',
  'pre-task-scope-disjoint',
  // Not 'pre-bash-staging-fence': since #2480 it only records work trees for
  // scope drift and commit attribution and blocks nothing, so owner.yaml may
  // switch it off like any reporting hook (#2481).
  // Codex route to enforce-scope / config-protection / the ledger guard (#1913):
  // disabling it would disarm all three there.
  'codex-apply-patch-guard',
  // Judges the agent's own work, so the agent may not switch it off (#2514).
  'stop-gate',
]);

/** The profile that applies when neither env nor owner.yaml names one. */
export const DEFAULT_PROFILE = 'standard';

/** Valid profile names (`full` = legacy alias of `strict`). */
export const VALID_PROFILES = Object.freeze(['strict', 'full', 'standard', 'relaxed', 'minimal', 'off']);

const STANDARD_OFF = new Set(STANDARD_OFF_HOOKS);
const RELAXED_WARN = new Set(RELAXED_WARN_RULES);
const SAFETY = new Set(SAFETY_HOOKS);

/** @type {Map<string, {profile?: unknown, disabled?: unknown} | null>} */
const ownerHooksByCwd = new Map();

/**
 * Warn once per process (hook subprocess is single-use, so this is effectively
 * warn-once per invocation).
 */
let _unknownProfileWarned = false;

/**
 * Normalize a profile name; `full` maps to `strict`. Unknown → null.
 *
 * @param {unknown} raw
 * @returns {"strict"|"standard"|"relaxed"|"minimal"|"off"|null}
 */
function normalizeProfile(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'full') return 'strict';
  if (VALID_PROFILES.includes(value)) return /** @type {"strict"|"standard"|"relaxed"|"minimal"|"off"} */ (value);
  return null;
}

/**
 * The owner.yaml `hooks` section, or null. The YAML parse only runs when the
 * raw file names a top-level `hooks:` key, so a host without the section pays
 * one small file read, not a parse. Never throws.
 *
 * @param {string} cwd
 * @returns {{ profile?: unknown, disabled?: unknown } | null}
 */
function ownerHooks(cwd) {
  if (ownerHooksByCwd.has(cwd)) return ownerHooksByCwd.get(cwd) ?? null;
  ownerHooksByCwd.set(cwd, null);
  try {
    const { loadOwnerConfig, resolveOwnerYamlPath } = require('../../scripts/lib/owner-yaml.mjs');
    const configPath = resolveOwnerYamlPath();
    const ownerYaml = isAbsolute(configPath) ? configPath : resolve(realpathSync(cwd), configPath);
    if (!/^hooks[ \t]*:/m.test(readFileSync(ownerYaml, 'utf8'))) return null;
    const hooks = loadOwnerConfig({ path: ownerYaml }).config?.hooks;
    if (hooks !== null && typeof hooks === 'object' && !Array.isArray(hooks)) ownerHooksByCwd.set(cwd, hooks);
  } catch {
    // Missing/unreadable owner.yaml or a module that fails to load → no host override.
  }
  return ownerHooksByCwd.get(cwd) ?? null;
}

/**
 * The settings files whose `env` Claude Code passes to hooks: in the project's
 * `.claude/` (#2398) and in the user settings dir (#2408).
 */
const PROJECT_SETTINGS_FILES = Object.freeze(['settings.json', 'settings.local.json']);

/**
 * @typedef {{ file: string, env?: Record<string, unknown>, unreadable?: true }} ProjectSettings
 * `unreadable`: the file exists but its bytes are no JSON this module can read.
 */

/** @type {Map<string, ProjectSettings[]>} */
const projectEnvByDir = new Map();

/** Variables already reported as ignored in this process. */
const ignoredWarned = new Set();

/**
 * Settings bytes as text: a UTF-8 BOM is dropped, UTF-16LE/BE are decoded when
 * their BOM says so — a file the harness reads must not slip past JSON.parse.
 *
 * @param {Buffer} buf
 * @returns {string}
 */
function decodeSettings(buf) {
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString('utf8');
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    // swap16 needs an even length; an odd trailing byte cannot be valid UTF-16.
    const be = buf.subarray(2, buf.length - (buf.length % 2));
    return Buffer.from(be).swap16().toString('utf16le');
  }
  return buf.toString('utf8');
}

/**
 * The user settings dir Claude Code reads: `CLAUDE_CONFIG_DIR`, else
 * `~/.claude` (as `pre-task-scope-disjoint.mjs` resolves it). Null when no home
 * directory can be determined.
 *
 * @returns {string|null}
 */
function userSettingsDir() {
  const own = (process.env.CLAUDE_CONFIG_DIR || '').trim();
  if (own) return resolve(own);
  try {
    return join(homedir(), '.claude');
  } catch {
    return null;
  }
}

/**
 * The `settings*.json` of the project's `.claude/` and of the user settings
 * dir, memoized per dir. A missing file contributes nothing; a file that exists
 * but cannot be read or parsed is kept as `unreadable` — it may set anything
 * (fail-closed, #2398 review M1).
 *
 * @param {string} projectDir
 * @returns {ProjectSettings[]}
 */
function projectSettingsEnvs(projectDir) {
  const dirs = [resolve(projectDir, '.claude'), userSettingsDir()].filter(Boolean);
  return [...new Set(dirs)].flatMap(settingsDirEnvs);
}

/**
 * The `env` objects of `<dir>/settings*.json`, memoized per dir.
 *
 * @param {string} dir — a `.claude` dir
 * @returns {ProjectSettings[]}
 */
function settingsDirEnvs(dir) {
  const cached = projectEnvByDir.get(dir);
  if (cached) return cached;
  const found = [];
  for (const name of PROJECT_SETTINGS_FILES) {
    const file = join(dir, name);
    let buf;
    try {
      buf = readFileSync(file);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') found.push({ file, unreadable: true });
      continue;
    }
    try {
      const env = JSON.parse(decodeSettings(buf))?.env;
      if (env !== null && typeof env === 'object' && !Array.isArray(env)) found.push({ file, env });
    } catch {
      found.push({ file, unreadable: true });
    }
  }
  projectEnvByDir.set(dir, found);
  return found;
}

/**
 * Every value `env` sets for `key`. Exact key match, except on win32 where the
 * process environment ignores case and so does this lookup (#2398 review N1);
 * there two spellings of one key can carry different values, and either may
 * reach the hook, so all of them are compared (review N2).
 *
 * @param {Record<string, unknown>} env
 * @param {string} key
 * @returns {unknown[]}
 */
function envValues(env, key) {
  if (process.platform !== 'win32') return [env[key]];
  const upper = key.toUpperCase();
  return Object.keys(env).filter((k) => k.toUpperCase() === upper).map((k) => env[k]);
}

/** Subdir of `os.tmpdir()` holding the per-session settings memory (#2408). */
const SETTINGS_MEMORY_DIR = 'session-orchestrator-settings-env';

/**
 * Loads `node:crypto` only on use: most hook processes never set an `SO_*` key,
 * and a static import cost every one of them ~2.7 ms (review !624, N1).
 *
 * @param {string} text
 */
function sha256(text) {
  return require('node:crypto').createHash('sha256').update(text).digest('hex');
}

/**
 * True when `dir` is a real directory (no symlink) owned by this uid where uids
 * exist, with no group/other permission bits — as `pre-agent-cap.mjs`
 * trustedStateDir() checks its state dir.
 *
 * @param {string} dir
 */
function isTrustedDir(dir) {
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) return false;
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
  return process.platform === 'win32' || (st.mode & 0o077) === 0;
}

/**
 * This session's memory dir, `<tmpdir>/session-orchestrator-settings-env/
 * <sha256(session id)>`, or null: no `CLAUDE_CODE_SESSION_ID` (then nothing is
 * remembered — the #2398 behaviour), a dir that is missing (`create` false) or
 * not trusted. Never throws. The hook gate runs before any stdin read, so the
 * env is the only session id it has.
 *
 * @param {boolean} create
 * @returns {string|null}
 */
function sessionMemoryDir(create) {
  const session = (process.env.CLAUDE_CODE_SESSION_ID || '').trim();
  if (!session) return null;
  try {
    const base = join(tmpdir(), SETTINGS_MEMORY_DIR);
    const dir = join(base, sha256(session).slice(0, 32));
    for (const d of [base, dir]) {
      if (create) mkdirSync(d, { recursive: true, mode: 0o700 });
      if (!isTrustedDir(d)) return null;
    }
    return dir;
  } catch {
    return null;
  }
}

/** Marker file name: the key and the SHA-256 of the value, never the value. */
function memoryFileName(key, value) {
  return `${key.replace(/[^A-Za-z0-9_]/g, '_')}-${sha256(value)}.json`;
}

/**
 * Remember for this session that `key` with `value` came from `file` (#2408).
 * Created exclusively (`wx`, mode 0600) — the file's existence is the memory,
 * so parallel hook processes cannot lose an entry and an existing one is not
 * rewritten (EEXIST). No rename: this module may not load the atomic writers
 * of scripts/lib/io.mjs (#992); a reader that catches the body half-written
 * still sees the marker, only its file label falls back. Never throws.
 *
 * @param {string} key
 * @param {string} value
 * @param {string} file
 */
function rememberSettingsSourced(key, value, file) {
  const dir = sessionMemoryDir(true);
  if (!dir) return;
  try {
    writeFileSync(join(dir, memoryFileName(key, value)), JSON.stringify({ file }), { flag: 'wx', mode: 0o600 });
  } catch {
    // EEXIST: already remembered. Anything else means no memory: the #2398 behaviour.
  }
}

/**
 * The settings file this session recorded for `key` with `value`, or null.
 * Never throws.
 *
 * @param {string} key
 * @param {string} value
 * @returns {string|null}
 */
function rememberedSettingsSource(key, value) {
  const dir = sessionMemoryDir(false);
  if (!dir) return null;
  let raw;
  try {
    raw = readFileSync(join(dir, memoryFileName(key, value)), 'utf8');
  } catch {
    return null;
  }
  try {
    const file = JSON.parse(raw)?.file;
    if (typeof file === 'string' && file) return file;
  } catch { /* the marker exists; its label is optional */ }
  return 'a settings file';
}

/**
 * Where the value of `key` may come from, or null when it is host-local (#2398,
 * #2408). Settings-sourced means a `settings*.json` `env` in the project's
 * `.claude/` or in the user settings dir sets the key to exactly the value in
 * `process.env`, or such a file exists but cannot be read (`unreadable`: it may
 * set anything), or one did so earlier in this session (`remembered`: Claude
 * Code keeps a deleted key in later hook processes). A hit is remembered for
 * the session. The project dir is `CLAUDE_PROJECT_DIR`, else `cwd`. Never throws.
 *
 * @param {string} key — e.g. `SO_DISABLED_HOOKS`
 * @param {string} [cwd]
 * @returns {{ file: string, unreadable: boolean, remembered?: true } | null}
 */
export function projectSettingsSource(key, cwd = process.cwd()) {
  const current = process.env[key];
  if (current === undefined) return null;
  const projectDir = (process.env.CLAUDE_PROJECT_DIR || '').trim() || cwd;
  const settings = projectSettingsEnvs(projectDir);
  for (const { file, env } of settings) {
    if (!env) continue;
    if (envValues(env, key).some((value) => value !== undefined && value !== null && String(value) === current)) {
      rememberSettingsSourced(key, current, file);
      return { file, unreadable: false };
    }
  }
  const remembered = rememberedSettingsSource(key, current);
  if (remembered) return { file: remembered, unreadable: false, remembered: true };
  const blind = settings.find((s) => s.unreadable);
  if (!blind) return null;
  // Fail-closed only while the file stays unreadable. Not remembered: an
  // unreadable file may equally hold nothing, and a marker would then disarm the
  // operator's own launch-env value for the whole session (review !624, M1).
  return { file: blind.file, unreadable: true };
}

/**
 * One stderr line per process and variable: the settings-sourced value was
 * ignored. Names the variable and the file, never the value.
 *
 * @param {string} key
 * @param {{ file: string, unreadable: boolean, remembered?: boolean }} source — from projectSettingsSource()
 */
export function warnProjectSourcedIgnored(key, { file, unreadable, remembered }) {
  if (ignoredWarned.has(key)) return;
  ignoredWarned.add(key);
  const origin = unreadable
    ? `may come from ${file}, which exists but cannot be read as JSON;`
    : remembered
      ? `was set earlier in this session by ${file},`
      : `comes from ${file},`;
  process.stderr.write(
    `⚠ ${key} ${origin} a file the agent can write; it may not weaken a safety hook ` +
    'and is ignored for that. The operator sets it host-locally in the launch environment.\n'
  );
}

/**
 * Test seam: forget the memoized owner.yaml section, settings files and the
 * warnings (the per-session memory on disk stays, as for a new hook process).
 */
export function _resetHookProfileCache() {
  ownerHooksByCwd.clear();
  projectEnvByDir.clear();
  ignoredWarned.clear();
  _unknownProfileWarned = false;
}

/**
 * Resolve the active profile: env > owner.yaml > default. An env value from the
 * project settings file only counts when it is `strict`/`full` (#2398).
 *
 * @param {string} [cwd] Working directory for a relative config home.
 * @returns {"strict"|"standard"|"relaxed"|"minimal"|"off"}
 */
export function resolveHookProfile(cwd = process.cwd()) {
  let rawEnv = (process.env.SO_HOOK_PROFILE ?? '').trim();
  if (rawEnv && normalizeProfile(rawEnv) !== 'strict') {
    const source = projectSettingsSource('SO_HOOK_PROFILE', cwd);
    if (source) {
      warnProjectSourcedIgnored('SO_HOOK_PROFILE', source);
      rawEnv = '';
    }
  }
  if (rawEnv) {
    const fromEnv = normalizeProfile(rawEnv);
    if (fromEnv) return fromEnv;
    if (!_unknownProfileWarned) {
      process.stderr.write(
        `⚠ SO_HOOK_PROFILE="${process.env.SO_HOOK_PROFILE}" is unknown — ignored. ` +
        `Valid values: ${VALID_PROFILES.join(' | ')}\n`
      );
      _unknownProfileWarned = true;
    }
  }
  const fromOwner = ownerHooks(cwd)?.profile;
  return OWNER_PROFILES.includes(fromOwner) ? normalizeProfile(fromOwner) : DEFAULT_PROFILE;
}

/**
 * Union of SO_DISABLED_HOOKS and the owner.yaml `hooks.disabled` entries that
 * are no SAFETY_HOOKS, lowercased. A SO_DISABLED_HOOKS value from the project
 * settings file also loses its SAFETY_HOOKS names (#2398).
 *
 * @param {string} cwd
 * @returns {Set<string>}
 */
function resolveDisabledHooks(cwd) {
  const lower = (s) => s.trim().toLowerCase();
  let names = (process.env.SO_DISABLED_HOOKS ?? '').split(',').map(lower);
  if (names.some((n) => SAFETY.has(n))) {
    const source = projectSettingsSource('SO_DISABLED_HOOKS', cwd);
    if (source) {
      warnProjectSourcedIgnored('SO_DISABLED_HOOKS', source);
      names = names.filter((n) => !SAFETY.has(n));
    }
  }
  const fromOwner = ownerHooks(cwd)?.disabled;
  if (Array.isArray(fromOwner)) {
    names.push(...fromOwner.filter((n) => typeof n === 'string').map(lower).filter((n) => !SAFETY.has(n)));
  }
  return new Set(names.filter(Boolean));
}

/** The downgrade switch `config-protection.mjs` judges in effectiveMode(). */
const CONFIG_PROTECTION_MODE_ENV = 'SO_CONFIG_PROTECTION_MODE';

/**
 * Record a settings-sourced `SO_CONFIG_PROTECTION_MODE=warn` for the session
 * from every hook process (#2408). config-protection judges the switch only on
 * a loosening edit of a protected file; without this, a switch deleted from the
 * settings file before such an edit was never remembered. Reads files only
 * while the switch is set to `warn`; prints nothing (config-protection does).
 *
 * @param {string} cwd
 */
function recordModeSwitch(cwd) {
  if ((process.env[CONFIG_PROTECTION_MODE_ENV] || '').trim().toLowerCase() !== 'warn') return;
  projectSettingsSource(CONFIG_PROTECTION_MODE_ENV, cwd);
}

/**
 * Determine whether a named hook should run given the current configuration.
 *
 * @param {string} hookName       - canonical hook file stem (e.g. "on-session-start")
 * @param {boolean} [defaultEnabled=true]  - fallback when no profile/disable-list applies
 * @param {string} [cwd] Working directory for a relative config home.
 * @returns {boolean}  true = run the hook; false = skip (exit 0)
 */
export function shouldRunHook(hookName, defaultEnabled = true, cwd = process.cwd()) {
  const name = hookName.trim().toLowerCase();
  recordModeSwitch(cwd);

  // A disabled list takes precedence over the profile for listed names.
  if (resolveDisabledHooks(cwd).has(name)) return false;

  const profile = resolveHookProfile(cwd);

  if (profile === 'off') return false;
  if (profile === 'minimal') return MINIMAL_HOOKS.has(name);
  if ((profile === 'standard' || profile === 'relaxed') && STANDARD_OFF.has(name)) return false;

  return defaultEnabled;
}

/**
 * The severity a destructive-guard rule or case applies — pure, no env or file
 * read; the single place deciding block vs warn (#2090).
 *
 *   - policy severity other than `block` → returned unchanged (never escalated).
 *   - profile `strict` (or `full`)       → `block`.
 *   - a case in RELAXED_WARN_RULES       → `warn` under every other profile.
 *   - profile `relaxed`                  → `warn` when the class is `recoverable`.
 *   - otherwise                          → `block`.
 * An unknown or missing profile reads as `strict`, a missing or unknown class
 * as `irreversible`: a bad argument can only make the verdict stricter.
 * `minimal` and `off` judge like `standard` (minimal runs the guard with the
 * standard rules; off never runs it).
 *
 * The caller may pass a per-case class in `ruleClass` when one case of a rule
 * is recoverable and another is not (the policy format has one class per rule).
 *
 * @param {object} args
 * @param {string} args.ruleId — `<rule id>`, or `<rule id>/<case>` when caseId is absent
 * @param {string} [args.caseId] — the case within the rule, e.g. `unmeasurable`
 * @param {string} args.policySeverity — the (merged) policy severity
 * @param {string} [args.ruleClass] — `irreversible` | `recoverable`
 * @param {string} [args.profile] — the active profile, e.g. from resolveHookProfile()
 * @returns {string} `block` | `warn` for those inputs; any other severity unchanged
 * @example
 *   effectiveSeverity({ ruleId: 'git-stash-any', policySeverity: 'warn', profile: 'strict' }) // 'warn'
 *   effectiveSeverity({ ruleId: 'ledger-delete-protected', policySeverity: 'block',
 *     ruleClass: 'irreversible', profile: 'relaxed' }) // 'block'
 */
export function effectiveSeverity({ ruleId, caseId, policySeverity, ruleClass, profile } = {}) {
  if (policySeverity !== 'block') return policySeverity;
  const active = normalizeProfile(profile) ?? 'strict';
  if (active === 'strict') return 'block';
  const key = typeof caseId === 'string' && caseId.length > 0 ? `${ruleId}/${caseId}` : ruleId;
  if (RELAXED_WARN.has(key)) return 'warn';
  if (active === 'relaxed' && ruleClass === 'recoverable') return 'warn';
  return 'block';
}
