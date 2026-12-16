#!/usr/bin/env node
// Exit codes: 0 = scanned, no leakage; 1 = leakage found, a guard disabled, or the scan
// could not run; 2 = not measured (0 files scanned, no verdict either way, #2289). Exit 2
// wins over FAIL lines printed before the file count is known (e.g. owner patterns unavailable).

import { readFileSync, readdirSync, statSync, existsSync, realpathSync, lstatSync, openSync, fstatSync, closeSync, readSync, constants } from 'node:fs';
import { join, extname, relative, basename, sep, resolve, dirname, isAbsolute } from 'node:path';
import { argv } from 'node:process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
// eslint-disable-next-line no-restricted-imports -- import leaf (#1244): consumer repos copy this scanner standalone for their own pre-commit, so it cannot depend on native-command.mjs (#1864)
import { execFileSync } from 'node:child_process';

function canonicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
const isMain =
  argv[1] !== undefined &&
  canonicalPath(resolve(argv[1])) === canonicalPath(fileURLToPath(import.meta.url));

const publicText = argv[2] === '--public-text';
const pluginRoot = argv[2] && !publicText ? canonicalPath(resolve(argv[2])) : argv[2];
const includeUntracked = argv.slice(3).includes('--include-untracked');
// --public-export (#1631): the root is a curated public snapshot. Adds the path check against
// the export policy and implies --require-owner-patterns (a public tree is never scanned blind).
const publicExport = argv.slice(3).includes('--public-export');
const requireOwnerPatterns = argv.slice(3).includes('--require-owner-patterns') || publicExport;
// --require-confidential-names (#2238): the scan publishes something, so CP11 must have a
// usable list. Unconfigured and inert become `CP11 DISABLED` (fail closed); an explicit
// `[]` stays the operator's visible opt-out. The CALLER decides when a scan publishes
// (export, curated release); this standalone file never reads Session Config.
const requireConfidentialNames = argv.slice(3).includes('--require-confidential-names') || publicExport;
const packedIndex = argv.indexOf('--packed-files');
const packedInventoryPath = packedIndex >= 0 ? argv[packedIndex + 1] : null;
if (isMain && packedIndex >= 0 && (!packedInventoryPath || packedInventoryPath.startsWith('--'))) {
  console.error('packed-files requires an inventory path'); process.exit(1);
}
if (isMain && !pluginRoot) {
  console.error('Usage: check-owner-leakage.mjs <plugin-root> [--include-untracked] [--require-owner-patterns] [--require-confidential-names] [--public-export] [--packed-files <inventory.json>]  (exit 0 clean, 1 leak/guard/error, 2 not measured)');
  console.error('       check-owner-leakage.mjs --public-text  (strict publishing scan on stdin)');
  process.exit(1);
}

// Host policy stays outside source and package; this file remains standalone.

// Mirror no-follow-open.mjs's sync fallback: vendored scanners carry this file
// alone, so importing the shared helper would break their pre-commit check.
function openReadNoFollow(filename) {
  if (typeof constants.O_NOFOLLOW === 'number' && typeof constants.O_NONBLOCK === 'number') {
    return openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  }
  const before = lstatSync(filename, { bigint: true });
  if (before.isSymbolicLink()) throw Object.assign(new Error('unsafe'), { code: 'ELOOP' });
  if (!before.isFile()) throw Object.assign(new Error('unsafe'), { code: 'ERR_NOT_REGULAR_FILE' });
  // Same residual lstat/open race as the shared helper; Windows has no FIFOs
  // here. Bigint preserves Windows file IDs above 2^53 for the identity check.
  const fd = openSync(filename, 'r');
  try {
    const after = fstatSync(fd, { bigint: true });
    if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino) {
      throw Object.assign(new Error('unsafe'), { code: 'ERR_FILE_CHANGED' });
    }
  } catch (err) {
    closeSync(fd);
    throw err;
  }
  return fd;
}

// Public-export policy (#1631, #1594). Lives here, not in scripts/lib/github-export.mjs,
// because vendored copies carry this file alone; the export CLI imports it from here.
export const PUBLIC_EXPORT_POLICY_FILE = '.orchestrator/policy/public-export.json';

const PUBLIC_EXPORT_POLICY_KEYS = ['version', 'rationale', 'include', 'exclude'];

/** Exact repo-relative file, or dir prefix ending in `/`; no globs, no absolute paths, no `.`/`..` segments. */
function isValidPolicyPath(p) {
  return typeof p === 'string' && p !== '' && !p.startsWith('/') && !/[*?[\]{}\\]/.test(p) && ![...p].some((c) => c.charCodeAt(0) < 32)
    && !p.replace(/\/$/, '').split('/').some((part) => !part || part === '.' || part === '..');
}

/**
 * Validate a public-export policy document.
 * Each `exclude[].path` and `include[].path` is an exact repo-relative file, or a
 * directory prefix ending in `/` — no globs, no absolute paths, no `.`/`..` segments.
 * `exclude` is required and non-empty. The version names the shape (#1594):
 * - version 1 = deny-only: no `include`; every path not excluded is public.
 * - version 2 = allow-list: `include` required and non-empty; only included paths are
 *   public, minus the excludes.
 * The allow-list needs its own version because validators before #1594 accept
 * `version: 1` and ignore unknown keys: an older exporter would read an allow-list
 * policy as deny-only and publish everything. They refuse `version !== 1`, so a
 * version-2 policy stops them (fail-closed). Unknown top-level keys are refused for the
 * same reason — a key this validator does not understand must not be silently dropped.
 * @param {unknown} policy parsed JSON
 * @returns {{ ok: true, excludes: string[], includes: string[]|null } | { ok: false, reason: string }}
 */
export function validatePublicExportPolicy(policy) {
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) || (policy.version !== 1 && policy.version !== 2)) return { ok: false, reason: 'policy must be an object with version 1 (deny-only) or 2 (allow-list)' };
  const unknownKey = Object.keys(policy).find((key) => !PUBLIC_EXPORT_POLICY_KEYS.includes(key));
  if (unknownKey !== undefined) return { ok: false, reason: 'unknown top-level key in policy (allowed: version, rationale, include, exclude)' };
  if (policy.version === 1 && policy.include !== undefined) return { ok: false, reason: 'include requires version 2 (an exporter that knows only version 1 would ignore it)' };
  if (policy.version === 2 && policy.include === undefined) return { ok: false, reason: 'version 2 requires an include allow-list' };
  if (!Array.isArray(policy.exclude) || policy.exclude.length === 0) return { ok: false, reason: 'exclude must be a non-empty array' };
  const excludes = [];
  for (const entry of policy.exclude) {
    if (!isValidPolicyPath(entry?.path)) return { ok: false, reason: 'invalid exclude path (exact file or dir prefix ending in "/", no globs)' };
    excludes.push(entry.path);
  }
  let includes = null;
  if (policy.include !== undefined) {
    if (!Array.isArray(policy.include) || policy.include.length === 0) return { ok: false, reason: 'include, when present, must be a non-empty array' };
    includes = [];
    for (const entry of policy.include) {
      if (!isValidPolicyPath(entry?.path)) return { ok: false, reason: 'invalid include path (exact file or dir prefix ending in "/", no globs)' };
      includes.push(entry.path);
    }
  }
  return { ok: true, excludes, includes };
}

/**
 * Read and validate `<root>/.orchestrator/policy/public-export.json`.
 * @param {string} root
 * @returns {{ ok: true, excludes: string[], includes: string[]|null } | { ok: false, reason: string }}
 */
export function loadPublicExportPolicy(root) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(join(root, PUBLIC_EXPORT_POLICY_FILE), 'utf8'));
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? `${PUBLIC_EXPORT_POLICY_FILE} missing` : `${PUBLIC_EXPORT_POLICY_FILE} unreadable or not JSON` };
  }
  return validatePublicExportPolicy(parsed);
}

/**
 * True when a repo-relative path is kept out of the public export: it falls under an
 * exclude entry, OR an allow-list is given (`includes` non-null) and the path falls
 * under none of its entries. A directory prefix matches only at a path boundary:
 * `docs/audits/` matches `docs/audits/x.md` but never the sibling `docs/auditsX.md`.
 * @param {string} relPath forward-slash repo-relative path
 * @param {string[]} excludes
 * @param {string[]|null} includes allow-list, or null for deny-only. Required: a caller
 *   that forgets it would silently export every non-excluded path, so `undefined` throws
 *   (the single-entry matcher in `scripts/lib/snapshot-probe.mjs` passes `null`).
 * @returns {boolean}
 * @throws {TypeError} when `includes` is undefined
 */
export function isPublicExportExcluded(relPath, excludes, includes) {
  if (includes === undefined) throw new TypeError('isPublicExportExcluded: includes must be passed: an array or null');
  const norm = relPath.replace(/\\/g, '/');
  const matches = (p) => (p.endsWith('/') ? norm.startsWith(p) : norm === p);
  if (excludes.some(matches)) return true;
  return Array.isArray(includes) && !includes.some(matches);
}
export const VAULT_CLEAR_SLUGS = new Set();

// Mirrors the zero-import private-config-dir resolver because vendored copies carry this file alone.
const POLICY_KEYS = ['usernamePrefixes', 'privateHosts', 'eventsHosts', 'privateDomains', 'packageScopes', 'privateSlugs', 'vaultClearSlugs', 'personalNames', 'publicEmails', 'publicUrls'];
const POLICY_LIMIT_BYTES = 65536; // At most 256 literals per class; revisit only with measured larger policies.
let ownerCache;
let compiledOwnerState;
let compiledOwnerRules;
function policySource(env = process.env) {
  const own = (env.SO_CONFIG_HOME || '').trim();
  const xdg = (env.XDG_CONFIG_HOME || '').trim();
  const dir = own || (xdg ? join(xdg, 'session-orchestrator') : join(homedir(), '.config', 'session-orchestrator'));
  return (env.SO_OWNER_PATTERNS_FILE || '').trim() || join(dir, 'owner-patterns.json');
}
// #1629: a refused DIRECTORY is a host-setup fault (umask 000 leaves the dir 0777), not a
// leak — it carries the dir so the one-time warning can name it instead of a bare CP1.
function unsafeDir(dir, st) {
  return Object.assign(new Error('unsafe-dir'), { dir, why: st.isSymbolicLink() ? 'a symlink' : !st.isDirectory() ? 'not a directory' : `mode ${(st.mode & 0o777).toString(8)}, writable by group/others` });
}
function checkedHostFile(filename) {
  if (!isAbsolute(filename)) throw new Error('unsafe');
  // Windows has no POSIX mode bits: Node reports 0o666 (0o444 read-only) for every
  // file and directory, so the group/other-write and 0600 checks below would refuse
  // EVERY policy file there (measured on Windows 11, #1612). They apply on POSIX only;
  // the symlink, hard-link, repo-ancestor and size checks still apply everywhere.
  // Ceiling (BV-004): Windows ACLs are not inspected — revisit if the policy file
  // ever carries secrets rather than private names. Because ownership cannot be
  // judged there either (lstat reports uid 0 for every junction and symlink), any
  // link in the ancestor chain is refused on win32 (#1901 4a).
  const posixModes = process.platform !== 'win32';
  // Canonical OS aliases (/tmp on macOS) are allowed above the private source parent.
  let cursor = dirname(filename);
  const parent = lstatSync(cursor);
  if (!parent.isDirectory() || parent.isSymbolicLink() || (posixModes && (parent.mode & 0o022))) throw unsafeDir(cursor, parent);
  const canonicalParent = realpathSync(cursor);
  // Reject repo-local data even if ignored; walk every ancestor for a .git marker.
  cursor = canonicalParent;
  while (true) {
    if (existsSync(join(cursor, '.git'))) throw new Error('unsafe');
    const next = dirname(cursor); if (next === cursor) break; cursor = next;
  }
  // Reject user-controlled intermediate symlinks; OS-owned /var and /tmp aliases are
  // trusted on POSIX only — win32 reports uid 0 for every link, so none is trusted there.
  cursor = dirname(filename);
  while (cursor !== dirname(cursor)) {
    const st = lstatSync(cursor);
    if ((st.isSymbolicLink() && (!posixModes || st.uid !== 0)) || (posixModes && st.uid !== 0 && (st.mode & 0o022))) throw unsafeDir(cursor, st);
    cursor = dirname(cursor);
  }
  const st = lstatSync(filename);
  if (!st.isFile() || st.isSymbolicLink() || (posixModes && (st.mode & 0o7777) !== 0o600) || st.nlink !== 1 || (typeof process.getuid === 'function' && st.uid !== process.getuid())) throw new Error('unsafe');
  if (st.size > POLICY_LIMIT_BYTES) throw new Error('invalid');
  // Refuse final symlinks: private owner policy must come from the validated file (#1749).
  const fd = openReadNoFollow(filename);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.ino !== st.ino || opened.dev !== st.dev || (posixModes && (opened.mode & 0o7777) !== 0o600) || opened.size > POLICY_LIMIT_BYTES) throw new Error('unsafe');
    const raw = readFileSync(fd, 'utf8');
    if (Buffer.byteLength(raw) > POLICY_LIMIT_BYTES) throw new Error('invalid');
    return raw;
  } finally { closeSync(fd); }
}
// Redacted label for a refused directory: env-var name or `~`-relative, never the raw path
// (a custom SO_CONFIG_HOME may carry private names). Ancestors render as `<label>/..`.
function configDirLabel(dir, filename, env) {
  const patterns = (env.SO_OWNER_PATTERNS_FILE || '').trim(), own = (env.SO_CONFIG_HOME || '').trim(), xdg = (env.XDG_CONFIG_HOME || '').trim();
  const [base, label] = patterns ? [dirname(filename), 'dirname($SO_OWNER_PATTERNS_FILE)'] : own ? [own, '$SO_CONFIG_HOME'] : xdg ? [join(xdg, 'session-orchestrator'), '$XDG_CONFIG_HOME/session-orchestrator'] : [homedir(), '~'];
  const rel = relative(base, dir);
  if (!rel) return label;
  return rel.split(sep).every((part) => part === '..') || label === '~' && !rel.startsWith('..') ? `${label}/${rel.split(sep).join('/')}` : 'an ancestor directory of the owner policy';
}
const warnedUnsafeDirs = new Set();
function warnUnsafeConfigDir(err, filename, env) {
  if (warnedUnsafeDirs.has(err.dir)) return;
  warnedUnsafeDirs.add(err.dir);
  const label = configDirLabel(err.dir, filename, env);
  // chmod cannot repair a symlink or a non-directory — name the fix that works.
  const fix = err.why === 'a symlink' ? `replace the symlink ${label} with a real directory (mode 700)`
    : err.why === 'not a directory' ? `replace ${label} with a real directory (mode 700)`
    : err.dir === dirname(filename) ? `chmod 700 ${label}` : `chmod go-w ${label}`;
  console.error(`WARN owner-patterns: unsafe config directory ${label} (${err.why}); owner policy not loaded, so every segment fails closed as CP1 — not a leak. Fix: ${fix}`);
}
export function inspectOwnerPatterns({ filePath, env = process.env, refresh = false } = {}) {
  const filename = filePath ?? policySource(env);
  if (!refresh && ownerCache?.filename === filename) return ownerCache.result;
  let result;
  try {
    // #1613: Windows PowerShell 5.1 (`Set-Content -Encoding utf8`) writes a UTF-8 BOM,
    // which JSON.parse rejects — strip it so such a policy is not read as invalid.
    const raw = checkedHostFile(filename);
    const policy = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    if (!policy || Array.isArray(policy) || policy.version !== 1 || Object.keys(policy).some((key) => key !== 'version' && !POLICY_KEYS.includes(key))) throw new Error('invalid');
    for (const key of POLICY_KEYS) {
      if (!Object.hasOwn(policy, key)) policy[key] = [];
      if (!Array.isArray(policy[key]) || policy[key].length > 256 || policy[key].some((v) => typeof v !== 'string' || !v.trim() || v.length > 256 || v !== v.trim() || [...v].some((c) => c.charCodeAt(0) < 32))) throw new Error('invalid');
    }
    if (policy.vaultClearSlugs.some((slug) => !policy.privateSlugs.some((s) => s.toLowerCase() === slug.toLowerCase()))) throw new Error('invalid');
    if (!POLICY_KEYS.slice(0, 6).concat('personalNames').some((key) => policy[key].length)) throw new Error('invalid');
    result = { status: 'ok', policy };
  } catch (err) {
    if (err.message === 'unsafe-dir') {
      // Fail-closed unchanged: an unsafe directory never supplies (or waives) a policy.
      result = { status: 'unsafe', reason: 'unsafe-config-dir' };
      warnUnsafeConfigDir(err, filename, env);
    } else {
      result = { status: err.code === 'ENOENT' ? 'missing' : err.message === 'unsafe' || err.code === 'ELOOP' ? 'unsafe' : 'invalid', reason: err.code ?? (err.message === 'unsafe' ? 'unsafe-source' : 'invalid-source') };
    }
  }
  ownerCache = {filename, result};
  VAULT_CLEAR_SLUGS.clear();
  for (const slug of result.policy?.vaultClearSlugs ?? []) VAULT_CLEAR_SLUGS.add(slug.toLowerCase());
  return result;
}
function countMatches(re, value) { return (value.match(re) || []).length; }

function literalRegex(values, flags = '', prefix = '', suffix = '') {
  return new RegExp(values.length ? prefix + '(?:' + values.map(escapeRegex).join('|') + ')' + suffix : '(?!)', flags);
}
function currentOwnerRules() {
  const state = inspectOwnerPatterns();
  if (compiledOwnerState === state) return compiledOwnerRules;
  const rules = compileOwnerRules(state.policy);
  const { policy } = rules;
  compiledOwnerRules = {
    ...state, ...rules,
    CP6_INPROCESS_PATTERNS: rules.CP6_PATTERNS.filter((_, i) => !VAULT_CLEAR_SLUGS.has(policy.privateSlugs[i].toLowerCase())),
    redactionPatterns: POLICY_KEYS.filter((key) => !key.startsWith('public')).flatMap((key) => policy[key].map((value) => literalRegex([value], 'i'))),
  };
  compiledOwnerState = state;
  return compiledOwnerRules;
}

function compileOwnerRules(input = {}) {
  const policy = Object.fromEntries(POLICY_KEYS.map((key) => [key, input[key] ?? []]));
  const insensitiveToken = (token) => [...token].map((c) => /[a-z]/i.test(c) ? '[' + c.toLowerCase() + c.toUpperCase() + ']' : escapeRegex(c)).join('');
  const prefix = policy.usernamePrefixes.map(insensitiveToken).join('|') || '(?!)';
  return {
    policy,
    CP1_CANON: new RegExp('/Users/(?:' + prefix + ')[a-z.]*(/|\\b)'),
    CP1_BARE: new RegExp('^(?:' + prefix + ')[a-z]*$'),
    SCANNER_REGEX_QUOTE_BLANK_G: new RegExp('(Users.)(?:' + prefix + ')(\\[)', 'g'),
    CP2: literalRegex(policy.privateHosts, '', '\\b', '\\b'),
    CP3: literalRegex(policy.eventsHosts, '', '\\b', '\\b'),
    CP3_G: literalRegex(policy.eventsHosts, 'g', '\\b', '\\b'),
    CP4: literalRegex(policy.packageScopes, '', '@', '/[A-Za-z0-9*_-]+'),
    CP5_WITH_GOTZ: /DEFAULT_GITLAB_HOST/,
    CP5_EXPORT: /\bexport\b.*\bconst\b.*\bDEFAULT_GITLAB_HOST\b/,
    CP6_PATTERNS: policy.privateSlugs.map((slug) => literalRegex([slug], 'i', '\\b', '\\b')),
    CP7: literalRegex(policy.privateDomains), CP7_G: literalRegex(policy.privateDomains, 'g'),
    CP10_PATTERNS: policy.personalNames.map((name) => literalRegex([name], '', '(?:~|/Users/[^/]+|/home/[^/]+)/Projects/', '(\\/|\\b)')),
  };
}
function getPackedFiles() {
  // npm's JSON inventory is bounded; filenames alone never constitute a content scan.
  // Refuse final symlinks: a redirected inventory could change which shipped files are scanned (#1749).
  const inventoryFd = openReadNoFollow(packedInventoryPath);
  let raw;
  try {
    const stat = fstatSync(inventoryFd);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('invalid-inventory');
    raw = readFileSync(inventoryFd, 'utf8');
    if (Buffer.byteLength(raw) > 16 * 1024 * 1024) throw new Error('inventory-too-large');
  } finally { closeSync(inventoryFd); }
  const inventory = JSON.parse(raw);
  const files = Array.isArray(inventory) && inventory.length === 1 ? inventory[0]?.files : null;
  if (!Array.isArray(files) || !files.length || files.length > 20000) throw new Error('invalid-inventory');
  const root = pluginRoot;
  return [...new Set(files.map((entry) => {
    const name = entry?.path;
    if (typeof name !== 'string' || !name || name.length > 4096 || isAbsolute(name) || name.split('/').some((part) => part === '..' || part === '.' || !part) || (name.includes('\\') || [...name].some((c) => c.charCodeAt(0) < 32))) throw new Error('unsafe-inventory');
    let current = root;
    for (const part of name.split('/')) { current = join(current, part); if (lstatSync(current).isSymbolicLink()) throw new Error('unsafe-inventory'); }
    if (!lstatSync(current).isFile()) throw new Error('invalid-inventory-entry');
    return current;
  }))];
}

const HOMOGLYPH_SLASHES = /[⁄∕／⧸╱]/g; // ⁄ ∕ ／ ⧸ ╱
const HOMOGLYPH_DASHES =
  /[‐‑‒–—―−﹘﹣－]/g; // ‐ ‑ ‒ – — ― − ﹘ ﹣ －

const ZERO_WIDTH_FORMAT = new RegExp(
  '(?:' +
    ['\\u0009', '\\u00ad', '\\u200b', '\\u200c', '\\u200d', '\\u2060', '\\ufeff'].join('|') +
    ')',
  'gu',
);

function printableAsciiFromCodePoint(cp) {
  return cp >= 0x20 && cp <= 0x7e ? String.fromCharCode(cp) : null;
}

function decodePercent(s) {
  let out = s.replace(/%u([0-9a-fA-F]{4})/g, (_m, hex) => {
    const cp = parseInt(hex, 16);
    const ch = printableAsciiFromCodePoint(cp);
    return ch === null ? _m : ch;
  });
  out = out.replace(/%([0-9a-fA-F]{2})/g, (_m, hex) => {
    const cp = parseInt(hex, 16);
    const ch = printableAsciiFromCodePoint(cp);
    return ch === null ? _m : ch;
  });
  return out;
}

function decodeUnicodeEscapes(s) {
  return s.replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => {
    const cp = parseInt(hex, 16);
    const ch = printableAsciiFromCodePoint(cp);
    return ch === null ? _m : ch;
  });
}

function decodeHtmlEntities(s) {
  return s
    .replace(/&sol;/gi, '/')
    .replace(/&period;/gi, '.')
    .replace(/&(?:dash|hyphen);/gi, '-')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      const ch = printableAsciiFromCodePoint(parseInt(hex, 16));
      return ch === null ? _m : ch;
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      const ch = printableAsciiFromCodePoint(parseInt(dec, 10));
      return ch === null ? _m : ch;
    });
}

export function canonicalizeLine(line, { preserveDashes = false } = {}) {
  let s = String(line);
  s = s.replace(ZERO_WIDTH_FORMAT, '');
  for (let i = 0; i < 12; i++) {
    const before = s;
    s = s.replace(ZERO_WIDTH_FORMAT, '');
    s = decodePercent(s);
    s = decodeUnicodeEscapes(s);
    s = decodeHtmlEntities(s);
    if (s === before) break; // fixpoint reached
  }
  s = s.replace(HOMOGLYPH_SLASHES, '/').replace(HOMOGLYPH_DASHES, '-');
  s = s.replace(/\\/g, '/');
  if (!preserveDashes) s = s.replace(/-+/g, '/');
  s = s.replace(/\/{2,}/g, '/');
  return s;
}

const CP8 = /(?:\b10(?:\.\d{1,3}){3}|\b192\.168(?:\.\d{1,3}){2}|\b172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})/;

const CP8_ALLOWLIST = new Set(['tests/scripts/export-hw-learnings.test.mjs']);

export function matchOwnerPath(line) {
  return matchCanonicalOwnerPath(canonicalizeLine(line), currentOwnerRules()) ? `CP1 (${HOME_PATH_LABEL})` : null;
}

const HOME_PATH_LABEL = 'personal home path — canonicalized';
function matchCanonicalOwnerPath(canon, { CP1_CANON, SCANNER_REGEX_QUOTE_BLANK_G }) {
  const residue = canon.replace(SCANNER_REGEX_QUOTE_BLANK_G, '$1__REGEXQUOTE__$2');
  return CP1_CANON.test(residue);
}

const CP10_ALLOWLIST = new Set([
  'tests/scripts/vault-consolidate.test.mjs',
  'tests/scripts/migrate-vault-paths.test.mjs',
  'tests/lib/migrate-vault-paths-pure.test.mjs',
  'tests/lib/cli-flags.test.mjs',
  'tests/lib/config/vault-integration.test.mjs',
  'tests/skills/claude-md-drift-check/checker.test.mjs',
  'scripts/migrate-vault-paths.mjs',
  'scripts/vault-consolidate.mjs',
]);

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const CP11_DIRECT_SIBLING_URLS = new Set(
  ['../config/host-paths.mjs', './confidential-names.mjs', '../owner-yaml.mjs'].map(
    (spec) => new URL(spec, import.meta.url).href,
  ),
);

function isMissingDirectSibling(err) {
  return typeof err?.url === 'string' && CP11_DIRECT_SIBLING_URLS.has(err.url);
}

/** CP11 reason when a publishing scan finds no list (#2238). Names the regenerate command, never a path. */
const CP11_REQUIRED_REASON =
  "no confidential-names list is configured, and this scan publishes (run 'node scripts/confidential-names.mjs generate', then set paths.confidential-names-file in owner.yaml)";

/**
 * Build the CP11 patterns from the host-local confidential-names list.
 * @param {{ loadOwnerConfig?: Function, required?: boolean }} [opts] `required` (#2238): a scan
 *   that publishes; every "no list" outcome except the explicit `[]` opt-out becomes `disabledReason`.
 * @returns {Promise<{ patterns: RegExp[], disabledReason?: string, inertWarn?: string }>}
 */
export async function getConfidentialNamePatterns({ loadOwnerConfig, required = false } = {}) {
  let helpers;
  try {
    helpers = {
      hostPaths: await import('../config/host-paths.mjs'),
      confidentialNames: await import('./confidential-names.mjs'),
      ownerYaml: await import('../owner-yaml.mjs'),
    };
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' && isMissingDirectSibling(err)) {
      const envNamesPath = process.env.SO_CONFIDENTIAL_NAMES_FILE;
      if (typeof envNamesPath === 'string' && envNamesPath.trim() !== '') {
        return {
          patterns: [],
          disabledReason:
            'CP11 configured via SO_CONFIDENTIAL_NAMES_FILE but the confidential-names helpers are not resolvable (standalone copy) — failing closed',
        };
      }
      if (required) {
        return { patterns: [], disabledReason: 'confidential-names helpers are not resolvable (standalone copy), and this scan publishes — failing closed' };
      }
      return {
        patterns: [],
        inertWarn: 'CP11 inert — confidential-names helpers not resolvable (standalone copy)',
      };
    }
    return { patterns: [], disabledReason: `confidential-names helpers failed to load (${err?.name ?? 'Error'})` };
  }

  try {
    const { resolveHostPath } = helpers.hostPaths;
    const { inspectConfidentialNames } = helpers.confidentialNames;
    let owner;
    try {
      owner = (loadOwnerConfig ?? helpers.ownerYaml.loadOwnerConfig)();
    } catch {
      return {
        patterns: [],
        disabledReason:
          'CP11 could not determine whether a confidential-names file is configured (owner config loader failed) — failing closed',
      };
    }

    let namesPath = resolveHostPath('confidential-names-file', '', {
      env: process.env,
      ownerConfig: owner.config,
    });

    if (typeof namesPath !== 'string' || namesPath.trim() === '') {
      if (owner.reason === 'yaml-parser-missing') {
        return {
          patterns: [],
          disabledReason:
            "owner.yaml exists but 'js-yaml' is not installed, so a configured confidential-names-file cannot be resolved (run 'npm install')",
        };
      }
      if (owner.reason === 'unparseable') {
        return {
          patterns: [],
          disabledReason:
            'owner.yaml exists but could not be parsed, so a configured confidential-names-file cannot be resolved',
        };
      }
      const droppedPaths = owner.droppedSections?.find(({ section }) => section === 'paths');
      if (droppedPaths) {
        if (droppedPaths.rawKeys.includes('confidential-names-file')) {
          return {
            patterns: [],
            disabledReason:
              'owner.yaml has an invalid paths: section, so a configured confidential-names-file cannot be resolved',
          };
        }
        if (required) return { patterns: [], disabledReason: CP11_REQUIRED_REASON };
        return {
          patterns: [],
          inertWarn:
            "CP11 inactive — owner.yaml's paths: section was dropped as invalid, but it configures no confidential-names-file",
        };
      }
      if (required) return { patterns: [], disabledReason: CP11_REQUIRED_REASON };
      return { patterns: [] }; // (b) the ~99% default — inactive, silent.
    }

    // Vendored scanners with absolute paths can run without the shared path module.
    if (namesPath.startsWith('~')) {
      const { expandTilde } = await import('../common.mjs');
      namesPath = expandTilde(namesPath);
    }
    const { status, names } = inspectConfidentialNames({ namesPath });
    if (status === 'missing') {
      return { patterns: [], disabledReason: 'a confidential-names-file is configured but does not exist' };
    }
    if (status === 'malformed') {
      return {
        patterns: [],
        disabledReason: 'the configured confidential-names-file is unreadable or not a JSON array of names',
      };
    }
    if (status === 'all-dropped') {
      return {
        patterns: [],
        disabledReason:
          'every entry in the configured confidential-names-file was rejected as invalid or oversized',
      };
    }
    if (status !== 'ok') {
      // 'empty' — the operator's `[]` opt-out. A scan that publishes stays green
      // but says CP11 is off, so "not checked" never reads as "clean" (#2238).
      if (required) {
        return { patterns: [], inertWarn: 'CP11 deliberately off — the confidential-names-file is an empty list, and this scan publishes' };
      }
      return { patterns: [] };
    }
    return { patterns: names.map((name) => new RegExp(`\\b${escapeRegex(name)}\\b`, 'i')) };
  } catch (err) {
    return { patterns: [], disabledReason: `confidential-names resolution failed (${err?.name ?? 'Error'})` };
  }
}

const TEXT_EXTS = new Set([
  '.md',
  '.mdx',
  '.mdc',
  '.mjs',
  '.cjs',
  '.js',
  '.ts',
  '.tsx',
  '.py',
  '.toml',
  '.json',
  '.jsonl',
  '.yml',
  '.yaml',
  '.sh',
  '.txt',
  '.html',
  '.xml',
  '.svg',
  '.css',
]);

const DOTFILE_ALLOWLIST = new Set(['.env.example', '.nvmrc', '.vault.yaml']);

const BINARY_SNIFF_BYTES = 8192;

/**
 * Cheap binary sniff for extensionless files (LICENSE, Dockerfile, .husky hooks,
 * fixture launchers): a NUL byte in the first 8 KB means binary, the same
 * heuristic git uses. An unreadable file counts as text so the scan loop
 * reports it as "file unreadable" instead of skipping it silently.
 * @param {string} filePath
 * @returns {boolean}
 */
function looksLikeText(filePath) {
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.alloc(BINARY_SNIFF_BYTES);
    const n = readSync(fd, buf, 0, BINARY_SNIFF_BYTES, 0);
    return !buf.subarray(0, n).includes(0);
  } catch {
    return true;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Formats that are binary by definition: never scanned, whatever their first bytes look like.
const BINARY_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.icns', '.pdf', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.zip', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.mp3', '.mp4', '.mov', '.webm', '.wav', '.ogg', '.wasm']);

function isTextFile(filePath) {
  const base = basename(filePath);
  if (DOTFILE_ALLOWLIST.has(base)) return true;
  const ext = extname(filePath);
  // A listed extension is text; any other file (no extension, or an unknown one such as .tmpl,
  // .template, .lock) is scanned unless it looks binary, so a new text format is never skipped.
  if (TEXT_EXTS.has(ext)) return true;
  return !BINARY_EXTS.has(ext.toLowerCase()) && looksLikeText(filePath);
}

function getTrackedFiles() {
  try {
    const args = ['ls-files', '-z', '--cached'];
    if (includeUntracked) args.push('--others', '--exclude-standard');
    const output = execFileSync('git', args, { cwd: pluginRoot, encoding: 'utf8' });
    const files = output
      .split('\0')
      .filter(Boolean)
      .map((f) => join(pluginRoot, f));
    if (files.length > 0) return files;
    // An empty listing at the worktree root still defines the Git scan scope.
    // An untracked subdirectory can be an export and needs its own inventory (#2289).
    // `--show-prefix` is empty exactly at the root, independent of how the path was
    // typed (a case variant on case-insensitive APFS defeats a path comparison).
    const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], { cwd: pluginRoot, encoding: 'utf8' });
    return prefix.trim() === '' ? files : walkDir(pluginRoot);
  } catch {
    return walkDir(pluginRoot);
  }
}

function walkDir(dir, acc = []) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    if (entry === '.git' || entry === 'node_modules') continue;
    const rel = relative(pluginRoot, full);
    if (rel === join('.orchestrator', 'audits') || rel.startsWith(join('.orchestrator', 'audits') + sep)) continue;
    let s;
    try {
      s = statSync(full);
    } catch {
      continue;
    }
    if (s.isDirectory()) {
      walkDir(full, acc);
    } else {
      acc.push(full);
    }
  }
  return acc;
}

function isAllowlisted(relPath, line, { policy, CP7_G }) {
  const norm = relPath.replace(/\\/g, '/');
  // Only published attribution files permit public URLs; email contacts work everywhere.
  const urlsAllowed = new Set(['README.md', '.claude-plugin/plugin.json', '.claude-plugin/marketplace.json', '.codex-plugin/plugin.json', '.cursor-plugin/plugin.json', 'site/index.html', 'site/de/index.html', 'site/impressum/index.html', 'site/datenschutz/index.html']).has(norm);
  let residue = line;
  for (const email of policy.publicEmails) residue = residue.replace(new RegExp(escapeRegex(email) + '(?![\\w-]|\\.[\\w])', 'g'), '');
  if (urlsAllowed) {
    for (const url of policy.publicUrls) residue = residue.replace(new RegExp(escapeRegex(url) + '(?![\\w-]|\\.[\\w])', 'g'), '');
  }
  // Preserve the single documented contract comment; no arbitrary line exemption.
  if (norm === 'tests/lib/events-default-url.test.mjs') {
    for (const host of policy.eventsHosts) {
      const contract = ' *   - No literal `' + host + '` URL appears anywhere in scripts/ or hooks/.';
      if (line === contract) return true;
    }
  }
  // The guide credits the homepage Person by @id (#1815): exactly these two lines, nothing else.
  if (norm === 'site/guide/index.html') {
    const trimmed = line.trim();
    for (const url of policy.publicUrls) {
      for (const key of ['author', 'publisher']) {
        if (trimmed === '"' + key + '": { "@id": "' + url + '/#person" },') return true;
      }
    }
  }
  return countMatches(CP7_G, line) > 0 && countMatches(CP7_G, residue) === 0;
}

function safeDiagnosticPath(value, confidentialPatterns = []) {
  const rules = currentOwnerRules();
  const patterns = [...confidentialPatterns, ...rules.redactionPatterns];
  // Replace whole offending filename segments, retaining only safe location context.
  return value.split('/').map((segment) => {
    const forms = [segment, canonicalizeLine(segment, {preserveDashes:true}), canonicalizeLine(segment)];
    const privateSegment = forms.some((form) => isOwnerLeakySegment(form) ||
      patterns.some((re) => { re.lastIndex = 0; return re.test(form); }));
    return privateSegment ? '[REDACTED]' : segment;
  }).join('/');
}

let passed = 0;
let failed = 0;
/** Exit code of a run that scanned 0 files (#2289); see the header. */
const EXIT_NOT_MEASURED = 2;

function pass(msg) {
  console.log(`  PASS: ${msg}`);
  passed++;
}

function fail(msg) {
  console.log(`  FAIL: ${msg}`);
  failed++;
}

// The synchronous exporter pipes the body here before commit-tree. Resolve
// both host policies afresh, with the same requirements as --public-export.
async function runPublicTextScan() {
  const text = readFileSync(0, 'utf8');
  if (!text) {
    process.exitCode = 1;
    return;
  }
  const owner = inspectOwnerPatterns();
  const cp11 = await getConfidentialNamePatterns({ required: true });
  if (cp11.inertWarn) console.error(`WARN: ${cp11.inertWarn}`);
  if (owner.status !== 'ok' || cp11.disabledReason) {
    console.log(owner.status !== 'ok' ? 'CP1 disabled' : 'CP11 disabled');
    process.exitCode = 1;
    return;
  }
  const result = scanText(text, { ownerPolicy: owner.policy, confidentialPatterns: cp11.patterns });
  if (result.ok) {
    console.log('OK');
    return;
  }
  const { cp, line } = result.findings[0];
  console.log(`${cp} line ${line}`);
  process.exitCode = 1;
}

async function runScan() {
console.log('--- Check 11: owner-privacy leakage ---');

if (!existsSync(pluginRoot)) {
  fail('plugin root does not exist');
  console.log('');
  console.log(`Results: ${passed} passed, ${failed} failed`);
  process.exit(1);
}

const owner = inspectOwnerPatterns();
if (owner.status !== 'ok') {
  console.error(`WARN owner-patterns: ${owner.status} (${owner.reason ?? 'source-unavailable'}); host-specific rules unavailable`);
  if (owner.status !== 'missing' || requireOwnerPatterns) fail('<scan-wide> — CP1 (guard disabled): owner patterns unavailable');
}
const rules = currentOwnerRules();
const allFiles = packedInventoryPath ? getPackedFiles() : getTrackedFiles();
const textFiles = packedInventoryPath ? allFiles : allFiles.filter(isTextFile);

const SELF_EXCLUSIONS = new Set([
  'tests/lib/validate/check-owner-leakage.test.mjs',
  'tests/husky/pre-commit-owner-leakage.test.mjs',
  'tests/lib/memory-paths.test.mjs',
  'tests/lib/vault-mirror/namespace.test.mjs',
  'tests/lib/vault-relocation-rules.test.mjs',
  'tests/scripts/relocate-vault-corpus.test.mjs',
]);
const scanFiles = textFiles.filter((f) => {
  const rel = relative(pluginRoot, f).replace(/\\/g, '/');
  if (!packedInventoryPath && rel.startsWith('.orchestrator/audits/')) return false;
  // --public-export scans everything that ships: these self-exclusions exist for the
  // private repo's own CI, and a public snapshot must not carry their literals unscanned.
  if (!packedInventoryPath && !publicExport && SELF_EXCLUSIONS.has(rel)) return false;
  return true;
});

// #2289: nothing read is no verdict. Checked before any PASS line can print (the
// --public-export block below passes on "0 files" too); the Results line is
// deliberately not the parsed `N passed, N failed (N scanned files)` shape.
if (scanFiles.length === 0) {
  console.log(`  NOT MEASURED: 0 files scanned under the target (${allFiles.length} listed, none scannable text); no verdict`);
  console.log('');
  console.log(`Results: not measured, ${failed} failed (0 scanned files)`);
  process.exit(EXIT_NOT_MEASURED);
}

const cp11 = await getConfidentialNamePatterns({ required: requireConfidentialNames });
const cp11Patterns = cp11.patterns;
if (cp11.inertWarn) {
  console.error(`WARN: ${cp11.inertWarn}`);
}
if (cp11.disabledReason) {
  console.error(`CP11 DISABLED: ${cp11.disabledReason}`);
  fail(`<scan-wide> — CP11 (guard disabled): ${cp11.disabledReason}`);
}

// --public-export: path-based, because a content pattern cannot recognise e.g. a
// preference card or an audit report. Runs over ALL tracked files, not only text files.
if (publicExport) {
  const exportPolicy = loadPublicExportPolicy(pluginRoot);
  if (!exportPolicy.ok) {
    fail(`<scan-wide> — PX (public-export policy unavailable): ${exportPolicy.reason}`);
  } else {
    const leakedPaths = allFiles.map((f) => relative(pluginRoot, f).replace(/\\/g, '/')).filter((rel) => isPublicExportExcluded(rel, exportPolicy.excludes, exportPolicy.includes));
    for (const rel of leakedPaths) fail(`${safeDiagnosticPath(rel, cp11Patterns)} — PX (path excluded from public export)`);
    if (leakedPaths.length === 0) pass(`no public-export excluded path among ${allFiles.length} files`);
  }
}

const violations = [];

for (const filePath of scanFiles) {
  let content;
  try {
    if (packedInventoryPath) {
      // Refuse final symlinks: packed content must be opened within the validated inventory (#1749).
      const fd = openReadNoFollow(filePath);
      try {
        if (!fstatSync(fd).isFile() || realpathSync(filePath) !== filePath) throw new Error('unsafe-inventory');
        content = readFileSync(fd, 'utf8');
      } finally { closeSync(fd); }
    } else { content = readFileSync(filePath, 'utf8'); }
  } catch {
    fail(`${safeDiagnosticPath(relative(pluginRoot, filePath), cp11Patterns)} — file unreadable`);
    continue;
  }

  const relPath = relative(pluginRoot, filePath).replace(/\\/g, '/');
  for (const finding of scanLines(content, rules, cp11Patterns, relPath, !!packedInventoryPath)) {
    violations.push({ relPath, ...finding });
  }
}

if (violations.length === 0) {
  if (cp11.disabledReason) {
    console.log(`  (CP1–CP10 found no leakage across ${scanFiles.length} scanned files; CP11 did not run)`);
  } else {
    pass(`no owner-privacy leakage found across ${scanFiles.length} scanned files`);
  }
} else {
  for (const v of violations) {
    fail(`${safeDiagnosticPath(v.relPath, cp11Patterns)}:${v.line} — ${v.cp} (${v.label}): [REDACTED]`);
  }
}

console.log('');
console.log(`Results: ${passed} passed, ${failed} failed (${scanFiles.length} scanned files)`);
process.exit(failed === 0 ? 0 : 1);
}

/**
 * Pure content scan. The caller supplies the host policy and CP11 patterns.
 * No filename exemptions or input fragments enter the result.
 * @param {string} text
 * @param {{ ownerPolicy?: object, confidentialPatterns?: RegExp[] }} [opts]
 * @returns {{ ok: boolean, findings: { cp: string, line: number }[] }}
 */
export function scanText(text, { ownerPolicy, confidentialPatterns = [] } = {}) {
  const rules = compileOwnerRules(ownerPolicy);
  const patterns = confidentialPatterns.map((re) => new RegExp(re.source, re.flags.replace(/[gy]/g, '')));
  const findings = scanLines(text, rules, patterns).map(({ cp, line }) => ({ cp, line }));
  return { ok: findings.length === 0, findings };
}

// Keep only static rule labels and line numbers. Even a different rule on the
// same line as a CP11 hit must never carry a confidential name into diagnostics.
function scanLines(content, rules, cp11Patterns, relPath = '', packed = false) {
  const { CP2, CP3, CP4, CP5_WITH_GOTZ, CP5_EXPORT, CP6_PATTERNS, CP7, CP3_G, CP7_G, CP10_PATTERNS, policy } = rules;
  const findings = [];
  const lines = content.split('\n');

  lines.forEach((line, idx) => {
    const report = (cp, label) => findings.push({ line: idx + 1, cp, label });
    const canon = canonicalizeLine(line);

    if (matchCanonicalOwnerPath(canon, rules)) report('CP1', HOME_PATH_LABEL);

    if (CP2.test(line) || CP2.test(canon)) {
      report('CP2', 'private host');
    }

    const cp3Decoded = countMatches(CP3_G, canon) > countMatches(CP3_G, line);
    if (CP3.test(line) || cp3Decoded) {
      if (cp3Decoded || !isAllowlisted(relPath, line, rules)) {
        report('CP3', 'private events host');
      }
    }

    if (CP4.test(line)) {
      report('CP4', 'private scope/ scope');
    }

    if (CP5_WITH_GOTZ.test(line) && policy.privateDomains.some((token) => line.includes(token.split('.')[0]))) {
      report('CP5', 'DEFAULT_GITLAB_HOST on owner line');
    } else if (CP5_EXPORT.test(line)) {
      report('CP5', 'DEFAULT_GITLAB_HOST exported const');
    }

    for (let i = 0; i < CP6_PATTERNS.length; i++) {
      if (CP6_PATTERNS[i].test(line)) {
        report('CP6', 'private slug');
        break; // one violation per line per slug is enough
      }
    }

    const cp7Decoded = countMatches(CP7_G, canon) > countMatches(CP7_G, line);
    if (CP7.test(line) || cp7Decoded) {
      if (cp7Decoded || !isAllowlisted(relPath, line, rules)) {
        report('CP7', 'private domain catch-all');
      }
    }

    if ((CP8.test(line) || CP8.test(canon)) && (packed || !CP8_ALLOWLIST.has(relPath))) {
      report('CP8', 'RFC1918 private IP');
    }

    if (packed || !CP10_ALLOWLIST.has(relPath)) {
      for (const re of CP10_PATTERNS) {
        if (re.test(line)) {
          report('CP10', '~/Projects/<name>/ personal segment');
          break;
        }
      }
    }

    if (cp11Patterns.length > 0 && cp11Patterns.some((re) => re.test(line))) {
      report('CP11', 'confidential name');
    }
  });
  return findings;
}

export function isOwnerLeakySegment(value) {
  if (typeof value !== 'string' || !value) return null;
  const rules = currentOwnerRules();
  if (rules.status !== 'ok' && (rules.status !== 'missing' || (process.env.SO_OWNER_PATTERNS_FILE || '').trim())) return 'CP1';
  if (matchOwnerPath(value) || rules.CP1_BARE.test(value)) return 'CP1';
  if (rules.CP6_INPROCESS_PATTERNS.some((re) => re.test(value))) return 'CP6';
  if (rules.CP10_PATTERNS.some((re) => re.test(value))) return 'CP10';
  return null;
}

if (isMain) {
  const scan = publicText ? runPublicTextScan : runScan;
  scan().catch((err) => {
    console.error('check-owner-leakage failed:', (['ENOENT','EACCES','EPERM','ELOOP','ENOTDIR','EISDIR'].includes(err?.code) ? err.code : ['unsafe-inventory','invalid-inventory','inventory-too-large','invalid-inventory-entry'].includes(err?.message) ? err.message : 'scan-error'));
    process.exit(1);
  });
}
