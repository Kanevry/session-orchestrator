#!/usr/bin/env node
/**
 * config-protection.mjs — PreToolUse Edit|Write|MultiEdit guard (ecc-analysis / #622).
 *
 * The edit-tool analogue of the test-the-mock gate-cheating anti-pattern.
 * Intercepts Edit/Write on a small allow-list of quality-gate config files
 * (eslint / vitest / tsconfig / prettier / commitlint / gitleaks) and WARNs —
 * or, in `strict` mode, BLOCKS — when an edit LOOSENS a quality gate:
 *   1. a coverage/threshold number is lowered;
 *   2. a disable/ignore directive (eslint-disable, @ts-ignore, prettier-ignore,
 *      …) is ADDED (count increase, not mere presence);
 *   3. a lint rule is removed or turned off (error/warn → off/0/false);
 *   4. a `.gitleaks.toml` allowlist is widened (new allowlist/regex/path/stopword
 *      entries);
 *   5. tsconfig strictness is relaxed (strict flags flipped true→false, removed,
 *      or skipLibCheck added true).
 *
 * First-time creation (no prior file), tightening, neutral/comment-only edits,
 * non-config files, and unparseable content are ALWAYS allowed. The guard is
 * warn-by-default advisory — a low-false-positive line/regex heuristic, NOT an
 * exhaustive AST gate (YAGNI). Fail-open on any internal error: a legit edit is
 * never blocked by a guard bug.
 *
 * Edit/MultiEdit are compared WHOLE-FILE, not slice-only: the on-disk file
 * (still pre-edit at PreToolUse time) is read as old, the supplied slice
 * replacement(s) are applied in order to synthesise new, and detectLoosening
 * runs over the full contents. This defeats slice-boundary bypasses where the
 * key name / rule lives outside the caller-chosen old_string→new_string window
 * (e.g. `old_string:"90" new_string:"10"` or deleting a whole threshold line).
 *
 * Decision precedence:
 *   1. shouldRunHook('config-protection') gate — exit 0 when disabled. This is
 *      the only OFF switch, and it is host-local: `SO_DISABLED_HOOKS` /
 *      `SO_HOOK_PROFILE=minimal|off` in the launch environment (not from the
 *      project settings file, #2398).
 *   2. heuristic → warn (stderr + event) | strict-block (event + deny envelope).
 *      `allow-config-weakening: true` and `config-protection.enabled: false` in
 *      the Session Config are IGNORED (#2209, same reasoning as
 *      `allow-destructive-ops` in #2089): the instruction file is
 *      agent-writable, so it may not disarm this guard. When a key is set and an
 *      edit loosens a gate, one stderr line says it was ignored; the verdict
 *      does not change.
 *   3. mode (#2371): a checked-in `config-protection.mode` can only tighten.
 *      It is strict when CLAUDE.md or AGENTS.md sets it, in the working copy or
 *      in the committed state (HEAD), on every host (#2416). An Edit/Write that
 *      leaves neither working-copy file strict, where one was, is itself judged
 *      as a loosening. Downgrading is host-local only:
 *      `SO_CONFIG_PROTECTION_MODE=warn` in the launch environment. The same
 *      value from the `env` of `.claude/settings*.json` is ignored with one
 *      stderr line (#2398): an agent can write that file.
 *
 * Exit code is ALWAYS 0 (post-#906). A strict-mode block is signalled solely by
 * the nested PreToolUse deny envelope emitDeny() writes to stdout — the docs
 * forbid the old stdout-JSON + `exit 2` mixed form ("Exit 2 … Claude Code
 * ignores stdout and any JSON in it"), which discarded the reason and looked
 * like a crash to the operator. Do not reintroduce `exit 2` here.
 */

import { projectSettingsSource, shouldRunHook, warnProjectSourcedIgnored } from './_lib/profile-gate.mjs';
import { isMainModule } from '../scripts/lib/is-main-module.mjs';

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { emitAllow, emitDeny } from '../scripts/lib/io.mjs';
import { emitEvent } from '../scripts/lib/events.mjs';
import { normalizeMsysPath } from '../scripts/lib/command-blocker.mjs';
import { getProjectDir } from '../scripts/lib/platform.mjs';
import { maskSource } from '../scripts/lib/js-mask.mjs';
import { hookProgram } from '../scripts/lib/program-lookup.mjs';
import { spawnSync } from '../scripts/lib/native-command.mjs';
import {
  _parseConfigProtection,
  _isConfigWeakeningAllowed,
} from '../scripts/lib/config/config-protection.mjs';

/** #2209 — the Session Config key that used to disarm the guard and now only warns. */
const IGNORED_KEY_WARNING =
  '⚠ config-protection: `allow-config-weakening: true` in the Session Config of the ' +
  'instruction file (CLAUDE.md / AGENTS.md) is ignored — an agent-writable file may not ' +
  'disarm this guard, so it keeps judging.\n';

/**
 * #2209 part 2 — the checked-in master toggle is ignored too. Names the
 * host-local way: the launch environment, which the guarded agent cannot reach
 * (owner.yaml cannot switch a safety hook off, see hooks/_lib/profile-gate.mjs).
 */
const IGNORED_ENABLED_WARNING =
  '⚠ config-protection: `config-protection.enabled: false` in the Session Config of the ' +
  'instruction file (CLAUDE.md / AGENTS.md) is ignored — an agent-writable file may not ' +
  'switch this guard off. The operator switches it off host-locally with ' +
  'SO_DISABLED_HOOKS=config-protection in the launch environment.\n';

// ---------------------------------------------------------------------------
// Protected-file allow-list (matched against protectedConfigName(file_path))
// ---------------------------------------------------------------------------

/**
 * Exact basenames that are always protected.
 * package.json + pyproject.toml are deliberately EXCLUDED — they change for
 * many non-gate reasons and would be a false-positive magnet (#622 scope).
 */
const PROTECTED_EXACT = new Set([
  'vitest.config.base.ts',
  '.gitleaks.toml',
  'gitleaks.toml',
]);

/**
 * Regex matchers for the protected basenames with variant extensions.
 * Kept anchored + linear-time (no nested quantifiers) — ReDoS-safe.
 */
const PROTECTED_PATTERNS = [
  /^eslint\.config\.(?:js|mjs|cjs|ts|mts|cts)$/,
  /^\.eslintrc(?:\..+)?$/, // .eslintrc, .eslintrc.json, .eslintrc.js, .eslintrc.cjs, …
  /^vitest\.config\.(?:ts|js|mjs)$/,
  /^tsconfig.*\.json$/, // tsconfig.json, tsconfig.base.json, tsconfig.build.json, …
  /^\.prettierrc(?:\..+)?$/, // .prettierrc, .prettierrc.json, .prettierrc.js, …
  /^prettier\.config\.(?:js|cjs|mjs)$/,
  /^commitlint(?:\.ci)?\.config\.(?:js|cjs|mjs|ts)$/, // + the strict CI config (commitlint.ci.config.mjs)
];

/**
 * The basename the allow-list judges for a target path: the name of the file
 * the filesystem would actually open. On win32 the Windows spellings of one
 * file (NTFS stream suffix, trailing dots/spaces) are reduced by the shared
 * `normalizeMsysPath` rule; on darwin/win32 the name is case-folded, as those
 * volumes fold case by default (same rule as the destructive guard's
 * FOLD_PATH_CASE). Linux keeps the name byte-exact, so two files that differ
 * only in case stay two files there.
 *
 * @param {string} filePath
 * @param {string} [platform]
 * @returns {string}
 */
export function protectedConfigName(filePath, platform = process.platform) {
  const plain = normalizeMsysPath(filePath, platform);
  const base = platform === 'win32' ? path.win32.basename(plain) : path.basename(plain);
  return platform === 'darwin' || platform === 'win32' ? base.toLowerCase() : base;
}

/**
 * @param {string} name — a protectedConfigName() result
 * @returns {boolean}
 */
function isProtectedName(name) {
  if (PROTECTED_EXACT.has(name)) return true;
  return PROTECTED_PATTERNS.some((re) => re.test(name));
}

/**
 * Classify a target: a protected config file (`configName`), one of the
 * project's instruction files (`instructionFiles`), or neither. For a config
 * file the lexical name is tried first, then the realpath, which names the
 * file actually reached (a symlink, or a case spelling the lexical fold does
 * not cover). A target that reaches an instruction file and no config file is
 * an instruction file whatever it is called (#2373): a config-named link to
 * CLAUDE.md is judged for the mode it carries, while CLAUDE.md linked to a
 * config file keeps the config checks.
 *
 * @param {string} filePath
 * @param {string} root — getProjectDir()
 * @returns {Promise<{ configName: string|null, instructionFiles: string[] }>}
 */
async function classifyTarget(filePath, root) {
  const real = await realpathOrNull(filePath);
  const realName = real === null ? null : protectedConfigName(real);
  const reachesConfig = realName !== null && isProtectedName(realName);
  const instructionFiles = reachesConfig ? [] : await resolveInstructionFiles(filePath, root, real);
  const lexical = protectedConfigName(filePath);
  if (instructionFiles.length > 0) return { configName: null, instructionFiles };
  if (isProtectedName(lexical)) return { configName: lexical, instructionFiles };
  return { configName: reachesConfig ? realName : null, instructionFiles };
}

// ---------------------------------------------------------------------------
// Session Config source + effective mode (#2371)
// ---------------------------------------------------------------------------

/** The instruction files that can set the mode. The stop gate takes the first non-empty one. */
const INSTRUCTION_FILES = ['CLAUDE.md', 'AGENTS.md'];

/** Launch-environment variable that downgrades the mode host-locally (#2371). */
const MODE_ENV = 'SO_CONFIG_PROTECTION_MODE';

/**
 * A path in the form two spellings of one file share: Windows spellings
 * reduced, case folded where the volume folds it (same rule as protectedConfigName).
 * @param {string} p
 * @returns {string}
 */
function foldPath(p) {
  // Normalize the raw spelling first: on win32 path.resolve would turn an MSYS
  // `/c/repo` into `<current drive>:\c\repo` before the normalizer sees it.
  const plain = path.resolve(normalizeMsysPath(p, process.platform));
  return process.platform === 'darwin' || process.platform === 'win32' ? plain.toLowerCase() : plain;
}

/** CRLF → LF, the form the Edit tool matches slices in. @param {string} s @returns {string} */
function toLf(s) {
  return s.replaceAll('\r\n', '\n');
}

/** @param {string} p @returns {Promise<string|null>} */
async function realpathOrNull(p) {
  try { return await fs.realpath(p); } catch { return null; }
}

/**
 * All root instruction names that would see the proposed content.
 * A CLAUDE.md or AGENTS.md in a subdirectory counts only when a root
 * instruction name resolves to it (#2373). A link to a missing file needs no
 * match: creating a file cannot end a strict mode. Hardlinks have no path to
 * follow (shell-created, outside this accident guard's scope).
 * @param {string} filePath
 * @param {string} root
 * @param {string|null} real
 * @returns {Promise<string[]>}
 */
async function resolveInstructionFiles(filePath, root, real) {
  const lexical = foldPath(filePath);
  const matches = [];
  for (const name of INSTRUCTION_FILES) {
    const slot = path.join(root, name);
    if (foldPath(slot) === lexical) {
      matches.push(name);
    } else if (real !== null) {
      const slotTarget = await realpathOrNull(slot);
      if (slotTarget !== null && foldPath(slotTarget) === foldPath(real)) matches.push(name);
    }
  }
  return matches;
}

/**
 * Both instruction files of the working copy. An unreadable file counts as empty.
 * @param {string} root
 * @returns {Promise<string[]>}
 */
function instructionTexts(root) {
  return Promise.all(INSTRUCTION_FILES.map((name) => fs.readFile(path.join(root, name), 'utf8').catch(() => '')));
}

/** @param {string[]} texts @returns {boolean} true when one of them sets `mode: strict` */
function anyStrict(texts) {
  return texts.some((text) => _parseConfigProtection(text).mode === 'strict');
}

/**
 * Child env for git: an ambient `GIT_DIR` / `GIT_*` outranks `-C` (same filter
 * as scripts/lib/ledger-path.mjs).
 * @returns {Record<string, string>}
 */
function gitEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith('GIT_')) env[key] = value;
  }
  return env;
}

/**
 * CLAUDE.md at HEAD, else AGENTS.md if that is empty or absent; '' when neither
 * can be read. Used by hooks/stop-gate.mjs (#2514).
 * @param {string} root
 * @param {number} [timeout] ms
 * @returns {string}
 */
export function committedInstructionText(root, timeout) {
  return committedInstructionTexts(root, timeout).find((text) => text !== '') ?? '';
}

/**
 * Both instruction files at HEAD. [] on any git failure (no git, no repo, no
 * commit, timeout).
 * They come from ONE `git cat-file --batch --follow-symlinks` call, bounded at
 * 1 s by default (hook budget 5 s, hooks/hooks.json), so a committed symlink
 * (e.g. CLAUDE.md → AGENTS.md) is read as the file it names, not as its link text.
 * @param {string} root
 * @param {number} [timeout] ms
 * @returns {string[]}
 */
function committedInstructionTexts(root, timeout = 1000) {
  const r = spawnSync(
    hookProgram('git', root),
    ['-C', root, 'cat-file', '--batch', '--follow-symlinks'],
    {
      env: gitEnv(),
      input: INSTRUCTION_FILES.map((name) => `HEAD:./${name}\n`).join(''),
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    }
  );
  return r.status === 0 && Buffer.isBuffer(r.stdout) ? parseCatFileBatch(r.stdout) : [];
}

/**
 * Split `git cat-file --batch --follow-symlinks` output into one text per
 * request, in request order: a found blob yields its content; `missing`, a
 * non-blob object and the symlink outcomes `dangling` / `loop` / `notdir` /
 * `symlink` (a link leaving the tree) yield ''. Sizes are byte counts, so the
 * output is sliced as a Buffer.
 * @param {Buffer} out
 * @returns {string[]}
 */
function parseCatFileBatch(out) {
  const texts = [];
  let pos = 0;
  while (pos < out.length) {
    const nl = out.indexOf(0x0a, pos);
    if (nl === -1) break;
    const header = out.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    if (header.endsWith(' missing')) { texts.push(''); continue; }
    const found = header.match(/^[0-9a-f]+ (\S+) (\d+)$/);
    const special = header.match(/^(?:dangling|loop|notdir|symlink) (\d+)$/);
    const size = Number(found ? found[2] : special ? special[1] : NaN);
    if (!Number.isSafeInteger(size)) break; // unknown shape — stop reading, fail toward the working copy
    texts.push(found && found[1] === 'blob' ? out.subarray(pos, pos + size).toString('utf8') : '');
    pos += size + 1; // payload + trailing LF
  }
  return texts;
}

/**
 * The mode in effect: `warn` when the launch environment (not the project
 * settings file, #2398) downgrades it, else the stricter of the working copy
 * and HEAD. HEAD is read only when the working copy is not already strict. Any
 * git failure reads as "not strict", so the working copy alone decides.
 * @param {boolean} workingStrict
 * @param {string} root
 * @returns {{ mode: 'warn'|'strict', source: 'env'|'working-copy'|'head' }}
 */
function effectiveMode(workingStrict, root) {
  if ((process.env[MODE_ENV] || '').trim().toLowerCase() === 'warn') {
    // A value from an agent-writable settings file is no launch environment (#2398, #2408).
    const fromProject = projectSettingsSource(MODE_ENV, root);
    if (!fromProject) return { mode: 'warn', source: 'env' };
    warnProjectSourcedIgnored(MODE_ENV, fromProject);
  }
  if (workingStrict) return { mode: 'strict', source: 'working-copy' };
  if (anyStrict(committedInstructionTexts(root))) return { mode: 'strict', source: 'head' };
  return { mode: 'warn', source: 'working-copy' };
}

/** Stderr note when HEAD, not the file on disk, made the mode strict (#2371). */
const HEAD_STRICT_NOTE =
  '⚠ config-protection: the committed instruction file (HEAD) sets `config-protection.mode: strict`; ' +
  'a checked-in mode only tightens, so the working copy cannot lower it. The operator downgrades ' +
  `host-locally with ${MODE_ENV}=warn in the launch environment.\n`;

// ---------------------------------------------------------------------------
// stdin reading (inline null-on-failure — never throw; mirrors the
// post-tool-batch-wave-signal.mjs:55 pattern so a malformed payload allows)
// ---------------------------------------------------------------------------

/**
 * Read stdin to EOF (best-effort). Returns parsed JSON or null on failure.
 * @returns {Promise<object|null>}
 */
function readStdinJson() {
  return new Promise((resolve) => {
    if (process.stdin.readableEnded || process.stdin.closed) {
      resolve(null);
      return;
    }
    const chunks = [];
    const timer = setTimeout(() => { resolve(null); }, 5_000);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      const raw = chunks.join('').trim();
      if (!raw) { resolve(null); return; }
      try { resolve(JSON.parse(raw)); } catch { resolve(null); }
    });
    process.stdin.on('error', () => { clearTimeout(timer); resolve(null); });
    process.stdin.resume();
  });
}

// ---------------------------------------------------------------------------
// Loosening heuristic
// ---------------------------------------------------------------------------

/**
 * Disable/ignore directive TOKENS. Counted (not merely presence-checked) so an
 * edit only flags when it ADDS more directives than the old content had — prose
 * mentioning the word "disable" cannot trip the guard because we match the
 * directive token itself.
 */
const DISABLE_DIRECTIVES = [
  'eslint-disable-next-line',
  'eslint-disable-line',
  'eslint-disable',
  '@ts-nocheck',
  '@ts-ignore',
  '@ts-expect-error',
  'prettier-ignore',
  'biome-ignore',
];

/**
 * Count non-overlapping occurrences of `needle` in `haystack`.
 * Note: longer directives are checked before their substrings in the caller
 * (e.g. eslint-disable-next-line before eslint-disable) to avoid double-count
 * inflation; here we count the literal token globally.
 * @param {string} haystack
 * @param {string} needle
 * @returns {number}
 */
function countOccurrences(haystack, needle) {
  if (!haystack || !needle) return 0;
  let count = 0;
  let idx = haystack.indexOf(needle);
  while (idx !== -1) {
    count += 1;
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return count;
}

/**
 * Count total disable/ignore directives in a text blob. Longer tokens are
 * removed (masked) before shorter substrings are counted so a single
 * `eslint-disable-next-line` is not also counted as `eslint-disable`.
 * @param {string} text
 * @returns {number}
 */
function countDisableDirectives(text) {
  if (!text) return 0;
  let working = text;
  let total = 0;
  // DISABLE_DIRECTIVES is ordered longest-prefix-first for the eslint family.
  for (const token of DISABLE_DIRECTIVES) {
    const n = countOccurrences(working, token);
    if (n > 0) {
      total += n;
      // Mask matched tokens so shorter substrings (eslint-disable) don't
      // re-count a longer match (eslint-disable-next-line). NUL is the sentinel
      // because it cannot occur inside a directive token.
      //
      // KEEP THE ESCAPED FORM below — never paste a raw NUL byte into this
      // source. One raw NUL makes the whole file BINARY to the grep family:
      // ugrep / `grep -I` (Claude Code's Grep tool) then skips it SILENTLY,
      // returning exit 1 with NO output even where matches exist, so this
      // security hook goes invisible to every grep-based audit — a live
      // deny-path census already missed the emitDeny call below exactly that
      // way. The escape is byte-identical at runtime; only the on-disk file
      // stays text.
      working = working.split(token).join('\u0000'.repeat(token.length));
    }
  }
  return total;
}

/**
 * Extract numeric threshold/coverage assignments as a map of key → number.
 * Matches both the named coverage keys (statements|branches|functions|lines|
 * global) and a generic (threshold|coverage|min<Word>) family, in `key: 70`
 * or `key = 70` form. Returns the LOWEST value seen per key (conservative).
 * @param {string} text
 * @returns {Map<string, number>}
 */
function extractThresholds(text) {
  const map = new Map();
  if (!text) return map;
  // Named coverage keys + generic threshold/coverage/min* keys.
  // Keys may be bare or quoted (`"lines": 80` in JSON), same form as tsconfigStrictState.
  const re = /["']?\b(statements|branches|functions|lines|global|threshold|coverage|min[A-Za-z]*)\b["']?\s*[:=]\s*(\d+(?:\.\d+)?)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const key = m[1].toLowerCase();
    const val = Number.parseFloat(m[2]);
    if (!Number.isFinite(val)) continue;
    const prev = map.get(key);
    if (prev === undefined || val < prev) map.set(key, val);
  }
  return map;
}

/**
 * ESLint's `minKeys` (`sort-keys`) says from which size on the rule applies: a
 * LOWER number is stricter, so lowering it is no loosening (#2084). Removing it
 * still counts. Other `min*` options stay judged: lowering `minItems` or
 * `minProperties` lets the newline rules pass code they reported before, and
 * lowering `min` (`id-length`) or `minimumDescriptionLength` relaxes the rule.
 * NAMED CEILING (BV-004): `.eslintrc.json` only; every other config stays judged
 * as before. Revisit when a strict-mode repo reports the same false block there.
 */
const LOWER_IS_STRICTER = new Set(['minkeys']);
const ESLINT_JSON_CONFIG = '.eslintrc.json';

/**
 * Count rule directives at a given "off" level vs "on" level. A net DECREASE in
 * the ON count (or net INCREASE in the OFF count) indicates a rule was removed
 * or downgraded. Returns { on, off }.
 *
 * Two token families are counted, both as ESLint rule *values*:
 *   1. Word severities (anywhere): 'error' | "error" | error | 'warn' | "warn"
 *      | warn → ON; 'off' | "off" | off → OFF.
 *   2. Numeric severities in VALUE position only (after a `:` or as the first
 *      element of a `[...]` rule-options array): 2 → ON (strong), 1 → ON (weak),
 *      0 → OFF. Restricting to value position (`: 0` / `[0`) avoids matching
 *      arbitrary digits elsewhere in the file (e.g. coverage thresholds, line
 *      numbers) as severities. This closes the 2→0 numeric-severity bypass that
 *      the word-only matcher missed.
 * This is a coarse line-level signal, not an AST parse.
 * @param {string} text
 * @returns {{ on: number, off: number }}
 */
function countRuleSeverities(text) {
  if (!text) return { on: 0, off: 0 };
  // Word severities (anywhere — quoted or bare).
  const wordOn =
    (text.match(/['"]?\berror\b['"]?/gi) || []).length +
    (text.match(/['"]?\bwarn\b['"]?/gi) || []).length;
  const wordOff =
    (text.match(/['"]?\boff\b['"]?/gi) || []).length;
  // Numeric severities in value position only: `: 2` / `: 0` (assignment) or
  // `[2` / `[ 0` (rule-options array head). `\b` after the digit prevents `10`
  // / `20` (coverage thresholds) from matching `1` / `2`.
  const numOn =
    (text.match(/[:[]\s*2\b/g) || []).length +
    (text.match(/[:[]\s*1\b/g) || []).length;
  const numOff =
    (text.match(/[:[]\s*0\b/g) || []).length;
  return { on: wordOn + numOn, off: wordOff + numOff };
}

/**
 * tsconfig strict-flag detector. Returns the set of strict flags currently set
 * to `true` and whether `skipLibCheck` is true.
 * @param {string} text
 * @returns {{ strictTrue: Set<string>, skipLibCheck: boolean }}
 */
const TSCONFIG_STRICT_FLAGS = [
  'strict',
  'noImplicitAny',
  'strictNullChecks',
  'noUnusedLocals',
  'noUnusedParameters',
  'noImplicitReturns',
];

function tsconfigStrictState(text) {
  const strictTrue = new Set();
  let skipLibCheck = false;
  if (!text) return { strictTrue, skipLibCheck };
  for (const flag of TSCONFIG_STRICT_FLAGS) {
    const re = new RegExp(`["']?\\b${flag}\\b["']?\\s*:\\s*(true|false)`, 'i');
    const m = text.match(re);
    if (m && m[1].toLowerCase() === 'true') strictTrue.add(flag);
  }
  const slc = text.match(/["']?\bskipLibCheck\b["']?\s*:\s*(true|false)/i);
  if (slc && slc[1].toLowerCase() === 'true') skipLibCheck = true;
  return { strictTrue, skipLibCheck };
}

/**
 * Count the gitleaks allowlist sections, the kinds of exemption in them and their
 * entries. Each is a number of its own: a new kind or section widens the allowlist
 * even when entries go at the same time. `global` holds the sections that apply to
 * every rule. Strings are read as a whole, so a `#` or `[` inside a regex is data.
 * NAMED CEILING (BV-004): an entry replaced by a wider one keeps the count.
 * @param {string} text
 * @returns {{ global: number, sections: number, kinds: number, entries: number }}
 */
function gitleaksAllowlistSignal(text) {
  const token = /^[ \t]*\[\[?([\w.\-"' \t]+)\]|^[ \t]*(["']?)([\w-]+)\2[ \t]*=|'''[\s\S]*?'''|"""[\s\S]*?"""|'[^'\n]*'|"(?:\\.|[^"\\\n])*"|#.*/gm;
  const count = { global: 0, sections: 0, kinds: 0, entries: 0 };
  let inAllowlist = false;
  let widens = false;
  for (const [match, section, , key] of (text ?? '').matchAll(token)) {
    if (section !== undefined) {
      const name = section.replace(/["' \t]/g, '');
      inAllowlist = /(?:^|\.)allowlists?$/.test(name);
      widens = false;
      if (inAllowlist) count.sections += 1;
      if (inAllowlist && !name.includes('.')) count.global += 1;
    } else if (key !== undefined) {
      // Counted in every section: a header can spell allowlist in a way this reader misses ("\u0061llowlist").
      const exempts = /^(?:regexes|paths|stopwords|commits)$/.test(key);
      if (exempts) count.kinds += 1;
      widens = inAllowlist && exempts;
    } else if (widens && !match.startsWith('#')) {
      count.entries += 1;
    }
  }
  return count;
}

/**
 * Compute the set of loosening reasons for an old→new content transition on a
 * protected config file. Returns an array of short reason codes (empty when
 * the edit is tightening / neutral). Fail-open: any internal error → [].
 *
 * @param {string} basename — a protectedConfigName() result
 * @param {string} oldContent
 * @param {string} newContent
 * @returns {string[]}
 */
function detectLoosening(basename, oldContent, newContent) {
  const reasons = [];
  try {
    const isGitleaks = /^\.?gitleaks\.toml$/.test(basename);
    // A commented-out setting is gone, and a word in a comment is no setting.
    // Directives (2.) live in comments, so they are counted in the full text.
    const code = (text) => (isGitleaks ? text : maskSource(text ?? '', { keepLiterals: true }));
    const oldCode = code(oldContent);
    const newCode = code(newContent);

    // 1. threshold lowered OR removed: iterate keys present in OLD (not just
    //    NEW) so a threshold that was present in old and is gone in new (the
    //    delete-the-line bypass) is flagged as loosening, not just a numeric
    //    decrease. A key absent from new is treated as value 0.
    const oldT = extractThresholds(oldCode);
    const newT = extractThresholds(newCode);
    for (const [key, oldVal] of oldT) {
      if (newT.has(key) && LOWER_IS_STRICTER.has(key) && basename === ESLINT_JSON_CONFIG) continue;
      const newVal = newT.has(key) ? newT.get(key) : 0;
      if (newVal < oldVal) {
        const shown = newT.has(key) ? newVal : 'removed';
        reasons.push(`threshold-lowered (${key}: ${oldVal}→${shown})`);
      }
    }

    // 2. added disable/ignore directive (count increase).
    const oldD = countDisableDirectives(oldContent);
    const newD = countDisableDirectives(newContent);
    if (newD > oldD) {
      reasons.push(`disable-directive-added (${oldD}→${newD})`);
    }

    // 3. rule removed / turned off: net decrease in ON severities or net
    //    increase in OFF severities. Only ESLint and commitlint have severities:
    //    elsewhere `tabWidth: 2` or `retry: 0` is a plain number.
    if (/^(?:\.?eslint|commitlint)/.test(basename)) {
      const oldS = countRuleSeverities(oldCode);
      const newS = countRuleSeverities(newCode);
      if (newS.on < oldS.on || newS.off > oldS.off) {
        reasons.push(`rule-relaxed (on ${oldS.on}→${newS.on}, off ${oldS.off}→${newS.off})`);
      }
    }

    // 4. widened gitleaks allowlist (only for gitleaks files).
    if (isGitleaks) {
      const oldG = gitleaksAllowlistSignal(oldContent);
      const newG = gitleaksAllowlistSignal(newContent);
      const wider = Object.keys(newG).filter((part) => newG[part] > oldG[part]);
      if (wider.length > 0) {
        reasons.push(`gitleaks-allowlist-widened (${wider.map((part) => `${part} ${oldG[part]}→${newG[part]}`).join(', ')})`);
      }
    }

    // 5. tsconfig strictness relaxed (only for tsconfig files).
    if (/^tsconfig.*\.json$/.test(basename)) {
      const oldTs = tsconfigStrictState(oldCode);
      const newTs = tsconfigStrictState(newCode);
      // A strict flag was true and is now NOT true (flipped false or removed).
      for (const flag of oldTs.strictTrue) {
        if (!newTs.strictTrue.has(flag)) {
          reasons.push(`tsconfig-strictness-relaxed (${flag})`);
        }
      }
      // skipLibCheck newly added as true.
      if (newTs.skipLibCheck && !oldTs.skipLibCheck) {
        reasons.push('tsconfig-skipLibCheck-added');
      }
    }
  } catch {
    // Fail-open — any parse error means we do NOT flag (no false block).
    return [];
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const input = await readStdinJson();
  // Malformed / empty payload → allow (never block a legit edit).
  if (!input) return emitAllow();

  const toolName = input.tool_name;
  if (toolName !== 'Edit' && toolName !== 'Write' && toolName !== 'MultiEdit') {
    return emitAllow();
  }

  const toolInput = input.tool_input;
  const filePath = toolInput?.file_path;
  if (typeof filePath !== 'string' || !filePath) return emitAllow();

  // Only scan protected quality-gate config files and the project's own
  // instruction files (#2371: they carry the mode) — everything else allows.
  const root = getProjectDir();
  const { configName, instructionFiles } = await classifyTarget(filePath, root);
  if (configName === null && instructionFiles.length === 0) return emitAllow();
  const basename = path.basename(filePath);

  // Resolve old vs new content.
  //
  // For Write the new content is supplied verbatim; for Edit/MultiEdit the
  // caller supplies slices and we reconstruct the WHOLE post-edit file. The
  // PreToolUse hook runs BEFORE the edit is applied, so the on-disk file still
  // holds the pre-edit (old) content — we read it as `fullOld` and synthesise
  // `fullNew` by applying the slice replacement(s). Comparing whole files (not
  // just the caller-chosen slices) defeats the slice-boundary bypass: a key
  // name or rule that lives OUTSIDE the slice is still seen by detectLoosening.
  let oldContent;
  let newContent;
  if (toolName === 'Write') {
    newContent = typeof toolInput.content === 'string' ? toolInput.content : '';
    try {
      oldContent = await fs.readFile(filePath, 'utf8');
    } catch {
      // ENOENT (or unreadable) → FIRST-TIME CREATION. Nothing to loosen in a
      // config file. An instruction file is judged by the texts read from the
      // root below: this spelling of its path may be one Node cannot open.
      if (instructionFiles.length === 0) return emitAllow();
      oldContent = '';
    }
  } else {
    // Edit / MultiEdit: reconstruct whole-file old vs new from the on-disk file.
    // The Edit tool reads a file with CRLF as LF, matches the slices against
    // that text and writes the line endings back (#2373, measured on Claude
    // Code 2.1.334), so the simulation compares LF text with LF slices too.
    let fullOld;
    try {
      fullOld = toLf(await fs.readFile(filePath, 'utf8'));
    } catch {
      // File does not exist yet → for a config file not a real edit target
      // (nothing to loosen). An instruction file is judged as for Write.
      if (instructionFiles.length === 0) return emitAllow();
      fullOld = '';
    }
    // Collect the sequential edits: Edit = one (old_string,new_string,replace_all)
    // entry; MultiEdit = an ordered edits[] array of the same shape.
    const edits =
      toolName === 'MultiEdit'
        ? (Array.isArray(toolInput.edits) ? toolInput.edits : [])
        : [{
            old_string: toolInput.old_string,
            new_string: toolInput.new_string,
            replace_all: toolInput.replace_all,
          }];

    let fullNew = fullOld;
    for (const e of edits) {
      const os = typeof e?.old_string === 'string' ? toLf(e.old_string) : '';
      const ns = typeof e?.new_string === 'string' ? toLf(e.new_string) : '';
      if (os === '') {
        // An empty old_string fills an empty or missing file with new_string;
        // anywhere else it has no defined anchor — skip. Only the instruction
        // file needs the fill (#2371): a MultiEdit can clear it and refill it.
        if (instructionFiles.length > 0 && fullNew === '') fullNew = ns;
        continue;
      }
      const at = fullNew.indexOf(os);
      // A stale slice is no evidence of loosening. Extend matching only for
      // a normalization confirmed in the Edit tool, as with CRLF above.
      if (at === -1) continue;
      // Literal replacement only: os may hold regex metacharacters and ns `$`
      // patterns, so neither goes through RegExp or String.replace.
      if (e.replace_all === true) {
        fullNew = fullNew.split(os).join(ns);
      } else {
        fullNew = fullNew.slice(0, at) + ns + fullNew.slice(at + os.length);
      }
    }
    oldContent = fullOld;
    newContent = fullNew;
  }

  // Read Session Config (mode + ignored-key checks) from CLAUDE.md / AGENTS.md.
  // Any read failure resolves to the parser defaults (enabled:true, mode:warn).
  const configTexts = await instructionTexts(root);

  // Heuristic. An instruction file is judged only for the mode it carries — the
  // config-file heuristics would read its prose ("error", "off", "lines: 80").
  // It loosens only when strict was set in one of the two and is in none after.
  // `earlier_writes`: the files the same Codex patch writes before this one
  // (hooks/codex-apply-patch-guard.mjs); two harmless halves can end strict.
  let reasons = [];
  if (instructionFiles.length === 0) {
    reasons = detectLoosening(configName, oldContent, newContent);
  } else if (anyStrict(configTexts)) {
    const after = [...configTexts];
    for (const write of [...(input.earlier_writes ?? []), { file_path: filePath, content: newContent }]) {
      const { instructionFiles: names } = await classifyTarget(write.file_path, root);
      for (const name of names) after[INSTRUCTION_FILES.indexOf(name)] = write.content;
    }
    if (!anyStrict(after)) reasons = ['config-protection.mode strict→warn'];
  }
  if (reasons.length === 0) return emitAllow(); // tightening / neutral

  // #2209 — neither `allow-config-weakening: true` (part 1) nor
  // `config-protection.enabled: false` (part 2) disarms the guard any more. The
  // instruction file is agent-writable, so each was an off switch the guarded
  // agent could flip itself (the #2089 reasoning for `allow-destructive-ops`).
  // Switching the guard off is host-local only: shouldRunHook() in the entry
  // guard at the bottom of this file reads the launch environment. The keys stay parsed only to TELL the operator they are
  // ignored, and only when it would have mattered (a loosening edit); they never
  // change the verdict.
  if (configTexts.some(_isConfigWeakeningAllowed)) process.stderr.write(IGNORED_KEY_WARNING);
  if (configTexts.some((text) => !_parseConfigProtection(text).enabled)) {
    process.stderr.write(IGNORED_ENABLED_WARNING);
  }

  // #2371 — HEAD is read only here: a protected target AND a loosening found.
  const effective = effectiveMode(anyStrict(configTexts), root);
  if (effective.source === 'head') process.stderr.write(HEAD_STRICT_NOTE);
  const blocked = effective.mode === 'strict';

  // Emit the event BEFORE any deny-exit (best-effort, try/catch).
  try {
    const sessionId =
      typeof input.session_id === 'string' && input.session_id ? input.session_id : null;
    await emitEvent('orchestrator.config.protection_warning', {
      ...(sessionId ? { session_id: sessionId } : {}),
      file: basename,
      reasons,
      action: blocked ? 'blocked' : 'warned',
    });
  } catch { /* best-effort — never let event emission block or crash the hook */ }

  const summary =
    `config-protection: edit to ${basename} appears to LOOSEN a quality gate ` +
    `[${reasons.join('; ')}]`;

  if (blocked) {
    // strict mode → block the edit via the deny envelope on stdout, exit 0
    // (never exit 2 — see the module docblock). Event already emitted above.
    return emitDeny(
      summary,
      instructionFiles.length === 0
        ? 'Keep the gate as it is or tighten it.'
        : 'Keep `config-protection.mode: strict` in CLAUDE.md or AGENTS.md. '
          + 'To move it, set it in the other file first.'
    );
  }

  // warn mode (default) → stderr warning + allow (exit 0). Event emitted above.
  process.stderr.write(`⚠ ${summary} (warn-only). See issue #622.\n`);
  return emitAllow();
}

// Fail-open on ANY uncaught error — a guard bug must never block a legit edit.
// Entry guard (#1393): run only when this file IS the script node was invoked
// with — every harness path execs it (`sh run-node.sh <this file>`). A bare
// `import()` (a probe, a test, a curious agent) must neither run main() nor
// tear the importing process down. The profile gate sits INSIDE the guard for
// that second reason: at module top level its `process.exit(0)` exited every
// process that merely imported this hook.
if (isMainModule(import.meta.url)) runHook();

/** The entry body; `hooks/dispatch.mjs` calls it without the guard above. */
export async function runHook() {
  if (!shouldRunHook('config-protection')) process.exit(0);
  return main().catch(() => { try { emitAllow(); } catch { process.exit(0); } });
}
