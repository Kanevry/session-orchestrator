/**
 * Lesende, begrenzte Strukturkarte eines Git-Teilbaums zur Orientierung (#1471).
 * Pilot: nicht in Plan/Dispatch eingebunden; Messplan in #1471 Note 435216.
 * NAMED CEILING (BV-004): Nur exportierte Top-Level-Symbole, statische Analyse.
 * Der JS-Mapper erfasst `export const` nur mit Funktionswert; Wertkonstanten
 * (`export const X = Object.freeze([…])`) fehlen in der Karte. Ungetrackte
 * Dateien gehen nur mit ihrem Pfad in `dirty_digest` ein, nicht mit dem Inhalt.
 * Die Karte ist eine Hypothese. Revisit nach dem Messlauf aus dem Messplan.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync,
} from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { isMainModule } from './lib/is-main-module.mjs';
import { extractSemanticSlices, languageFromPath } from './lib/language-mappers/index.mjs';
import { execFileSync } from './lib/native-command.mjs';

const DEFAULT_FILES = 400;
const DEFAULT_BYTES = 8_000_000;
const DEFAULT_OUTPUT = 60_000;
const SCHEMA = 'structure-map/1';
const deniedSegments = new Set(['node_modules', 'vendor', 'dist', 'build', '.git']);

function git(root, ...args) {
  return execFileSync('git', ['--no-optional-locks', '--literal-pathspecs', '-C', root, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
}

function repoRoot(root) {
  const top = git(root, 'rev-parse', '--show-toplevel').toString().replace(/\r?\n$/, '');
  return realpathSync(top);
}

function isOutside(root, target) {
  const rel = path.relative(root, target);
  return rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel);
}

export function validateIncludes(root, includes) {
  if (!Array.isArray(includes) || includes.length === 0) {
    throw new TypeError('includes must be a non-empty array of relative paths');
  }
  const base = realpathSync(root);
  for (const include of includes) {
    if (typeof include !== 'string' || !include || include.includes('\0') ||
        path.win32.isAbsolute(include) || /^[a-z]:/i.test(include) || include.split(/[\\/]/).includes('..')) {
      throw new TypeError(`invalid include (expected a relative path without ..): ${include}`);
    }
    // Check existing prefixes too, e.g. outside-link/missing.
    let prefix = base;
    for (const part of path.normalize(include).split(path.sep).filter(Boolean)) {
      prefix = path.join(prefix, part);
      let resolved;
      try {
        resolved = realpathSync(prefix);
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') break;
        throw new TypeError(`cannot resolve include ${include}: ${error.message}`, { cause: error });
      }
      if (isOutside(base, resolved)) throw new TypeError(`include outside repository: ${include}`);
    }
  }
}

function parserId() {
  let version = 'unknown';
  try {
    const manifest = new URL('../node_modules/@babel/parser/package.json', import.meta.url);
    version = JSON.parse(readFileSync(manifest, 'utf8')).version ?? version;
  } catch {
    // The pilot can still report coverage without an installed Babel parser.
  }
  return `language-mappers/@babel/parser@${version}`;
}

function provenance(root, includes) {
  let head;
  try {
    head = git(root, 'rev-parse', '--verify', '--quiet', 'HEAD').toString().trim();
  } catch (error) {
    if (error.status !== 1) throw error;
    head = 'none';
  }
  const hash = createHash('sha256');
  hash.update(git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...includes));
  const diff = ['--no-ext-diff', '--binary', '--', ...includes];
  if (head === 'none') {
    // Without a HEAD, cover staged additions and subsequent worktree edits.
    hash.update(git(root, 'diff', '--cached', ...diff));
    hash.update(git(root, 'diff', ...diff));
  } else {
    hash.update(git(root, 'diff', 'HEAD', ...diff));
  }
  return {
    head, dirty_digest: hash.digest('hex'), parser: parserId(),
    includes: [...includes], generated_at: new Date().toISOString(),
  };
}

export function provenanceFor({ root = process.cwd(), includes = ['.'] } = {}) {
  const base = repoRoot(root);
  validateIncludes(base, includes);
  return provenance(base, includes);
}

function denied(file) {
  const parts = file.split('/');
  const name = parts.at(-1);
  return parts.some((part) => deniedSegments.has(part)) || file.startsWith('tests/fixtures/') ||
    name === '.env' || name.startsWith('.env.') || /\.(zip|tgz|tar|gz|7z|pem|key|p12)$/i.test(name);
}

function positiveInt(value, flag) {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError(`${flag} requires a positive integer`);
  return value;
}

// Pin the inspected file and bound the read even if it grows after lstat.
function readCandidate(target, stat) {
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) {
      throw new Error(`file changed before reading: ${target}`);
    }
    const buffer = Buffer.alloc(stat.size);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length);
      if (!count) break;
      length += count;
    }
    return buffer.subarray(0, length);
  } finally {
    closeSync(fd);
  }
}

export async function buildStructureMap({
  root = process.cwd(), includes = ['.'], maxFiles = DEFAULT_FILES, maxBytes = DEFAULT_BYTES,
} = {}) {
  maxFiles = positiveInt(maxFiles, '--max-files');
  maxBytes = positiveInt(maxBytes, '--max-bytes');
  const base = repoRoot(root);
  validateIncludes(base, includes);
  const source = provenance(base, includes);
  const listing = git(base, 'ls-files', '-z', '--', ...includes).toString();
  const candidates = [...new Set(listing.split('\0').filter(Boolean))].sort();
  const coverage = {
    tracked: candidates.length, parsed: 0, unparseable: 0, unsupported: {},
    skipped_symlink: 0, skipped_outside: 0, skipped_denied: 0,
    not_read: 0, truncated: false, bytes_read: 0,
  };
  const files = [];
  const unparseable_files = [];
  for (const file of candidates) {
    if (denied(file)) {
      coverage.skipped_denied++;
      continue;
    }
    const target = path.join(base, file);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    if (!stat) {
      coverage.not_read++;
      continue;
    }
    if (stat.isSymbolicLink()) {
      coverage.skipped_symlink++;
      continue;
    }
    const resolved = realpathSync(target);
    if (isOutside(base, resolved)) {
      coverage.skipped_outside++;
      continue;
    }
    // A formerly tracked directory may have been replaced by an internal link.
    if (path.relative(target, resolved) !== '') {
      coverage.skipped_symlink++;
      continue;
    }
    if (!stat.isFile()) {
      coverage.not_read++;
      continue;
    }
    const lang = languageFromPath(file);
    if (!lang || lang === 'md') {
      const ext = lang === 'md' ? '.md' : path.extname(file).toLowerCase();
      coverage.unsupported[ext] = (coverage.unsupported[ext] ?? 0) + 1;
      continue;
    }
    // Past a cap, stop READING but keep classifying: the files above were
    // counted without reading, so only a file that would be parsed lands in
    // not_read and the coverage denominator stays exact (review !651).
    if (coverage.truncated || coverage.parsed + coverage.unparseable >= maxFiles ||
        stat.size > maxBytes - coverage.bytes_read) {
      coverage.truncated = true;
      coverage.not_read++;
      continue;
    }
    const content = readCandidate(resolved, stat);
    coverage.bytes_read += content.length;
    try {
      const slices = await extractSemanticSlices(file, content.toString('utf8'));
      const exports = slices.filter((s) => s.exported === true && s.isNested !== true)
        .map(({ name, kind, line }) => ({ name, kind, line }));
      files.push({ path: file, exports });
      coverage.parsed++;
    } catch (error) {
      coverage.unparseable++;
      if (unparseable_files.length < 20) {
        unparseable_files.push(`${file}: ${String(error.message ?? error).slice(0, 120)}`);
      }
    }
  }
  return { schema: SCHEMA, provenance: source, coverage, files, unparseable_files };
}

export function renderText(artifact, maxOutput = DEFAULT_OUTPUT) {
  maxOutput = positiveInt(maxOutput, '--max-output');
  const { provenance: p, coverage: c, files } = artifact;
  const unsupported = Object.entries(c.unsupported).sort();
  const count = unsupported.reduce((total, [, n]) => total + n, 0);
  const extensions = unsupported.map(([ext, n]) => `${ext} ${n}`).join(', ');
  const skipped = c.skipped_symlink + c.skipped_outside + c.skipped_denied;
  const lines = [
    `structure-map ${p.head.slice(0, 12)} dirty:${p.dirty_digest.slice(0, 12)} parsed ${c.parsed}/${c.tracked}` +
    ` unparseable ${c.unparseable} unsupported ${count} (${extensions}) skipped ${skipped} not_read ${c.not_read}` +
    (c.truncated ? ' TRUNCATED' : ''),
  ];
  if (c.parsed + c.unparseable === 0) lines.push('0 Dateien gelesen');
  for (const file of files) {
    const symbols = file.exports.map(({ name, kind, line }) => `${name}(${kind}:${line})`);
    lines.push(`${file.path}: ${symbols.join(', ')}`);
  }
  const text = lines.join('\n');
  if (text.length <= maxOutput) return text;
  const marker = `… output truncated at ${maxOutput} chars (--max-output)`;
  if (maxOutput <= marker.length + 1) return marker;
  return text.slice(0, maxOutput - marker.length - 1) + '\n' + marker;
}

export async function main(argv) {
  try {
    const { values } = parseArgs({ args: argv, options: {
      root: { type: 'string' }, include: { type: 'string', multiple: true },
      'max-files': { type: 'string' }, 'max-bytes': { type: 'string' }, 'max-output': { type: 'string' },
      json: { type: 'boolean' }, check: { type: 'string' },
    } });
    const root = values.root ?? process.cwd();
    const includes = values.include ?? ['.'];
    const maxFiles = positiveInt(values['max-files'] ?? DEFAULT_FILES, '--max-files');
    const maxBytes = positiveInt(values['max-bytes'] ?? DEFAULT_BYTES, '--max-bytes');
    const maxOutput = positiveInt(values['max-output'] ?? DEFAULT_OUTPUT, '--max-output');
    if (values.check !== undefined) {
      const base = repoRoot(root);
      validateIncludes(base, includes);
      const artifact = JSON.parse(readFileSync(values.check, 'utf8'));
      if (artifact?.schema !== SCHEMA) throw new TypeError(`expected ${SCHEMA} artifact`);
      const previous = artifact.provenance;
      validateIncludes(base, previous?.includes);
      const current = provenance(base, previous.includes);
      const changed = ['head', 'dirty_digest', 'parser'].filter((key) => previous[key] !== current[key]);
      if (changed.length === 0) return 0;
      console.error(`structure-map: changed ${changed.join(', ')}`);
      return 1;
    }
    const artifact = await buildStructureMap({ root, includes, maxFiles, maxBytes });
    if (!values.json) {
      console.log(renderText(artifact, maxOutput));
      return 0;
    }
    // JSON cannot be clipped and stay JSON: an explicit --max-output is a hard
    // limit there, and exceeding it is a refusal, never a silent oversize.
    const json = JSON.stringify(artifact);
    if (values['max-output'] !== undefined && json.length > maxOutput) {
      throw new TypeError(`--json output is ${json.length} chars, above --max-output ${maxOutput}; narrow --include or raise --max-output`);
    }
    console.log(json);
    return 0;
  } catch (error) {
    console.error(`structure-map: ${error.message}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
