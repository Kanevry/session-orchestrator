import { existsSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix, relative, resolve, sep } from 'node:path';

import { parse } from '@babel/parser';

import { TEXT_BYTE_LIMIT } from '../directory-preflight.mjs';
import { execFileSync } from '../native-command.mjs';
import { listRepoFiles } from '../validate/repo-files.mjs';
import { CLAUDE_MANIFEST_PATH, CLAUDE_MCP_PATH } from './package.mjs';

const MANIFESTS = [
  'hooks/hooks.json',
  CLAUDE_MANIFEST_PATH,
  'monitors.json',
  'monitors/monitors.json',
  CLAUDE_MCP_PATH,
];
const INSTRUCTION_DIRS = ['skills', 'agents', 'commands'];
const INSTRUCTION_FILE = /^(skills|agents|commands)\//;
const SOURCE_FILE = /\.(?:mjs|cjs|js)$/;
const ENTRY_PATH = String.raw`(?:scripts|hooks)/[\w./-]+\.(?:mjs|js|sh)(?![\w./-])`;
const ENTRY_REFERENCE = new RegExp(String.raw`(?<![\w.-])(${ENTRY_PATH})`, 'g');
const RELATIVE_PATH = /(?<![\w./-])(?:\.\.\/)+(?:scripts|hooks)\/[\w./-]*/g;
const CLAUDE_ROOT = String.raw`\$\{CLAUDE_PLUGIN_ROOT\}`;
const ROOTED_PATH = String.raw`(?:["']?${CLAUDE_ROOT}["']?)/${ENTRY_PATH}`;
const IMPORT_PATH = String.raw`(?:${CLAUDE_ROOT}/|(?:\.\.?/)+)?${ENTRY_PATH}`;
const EXECUTABLE_FORMS = [
  ['node', new RegExp(String.raw`(?<![\w.-])node\s+(?:--[\w-]+(?:=[^\s]+)?\s+)*(${ROOTED_PATH})`, 'dg')],
  // Read a script path literally, including spaces, quotes and dollar signs (#2258).
  // Capture the path last, as instructionReferences needs its offset in the source.
  ['script-heredoc', new RegExp(String.raw`^[ \t]*IFS= read -r [A-Za-z_]\w* <<'([A-Za-z_]\w*)'\r?\n(${CLAUDE_ROOT}/${ENTRY_PATH})\r?\n\1[ \t]*\r?$`, 'dgm')],
  ['quoted-root', new RegExp(String.raw`("${CLAUDE_ROOT}"/${ENTRY_PATH})`, 'dg')],
  // `bash "${CLAUDE_PLUGIN_ROOT}/scripts/x.sh"` and the Windows-safe
  // `import(pathToFileURL('${CLAUDE_PLUGIN_ROOT}/scripts/lib/x.mjs').href)` run
  // the file as surely as `node …` does (#2407).
  ['shell', new RegExp(String.raw`(?<![\w.-])(?:bash|sh)\s+(${ROOTED_PATH})`, 'dg')],
  ['pathToFileURL', new RegExp(String.raw`\bpathToFileURL\(\s*(['"])(${CLAUDE_ROOT}/${ENTRY_PATH})\1`, 'dg')],
  ['import()', new RegExp(String.raw`(?<![\w$.])import\s*\(\s*(['"\x60])(${IMPORT_PATH})\1\s*(?=[,)])`, 'dg')],
  ['from', new RegExp(String.raw`\bfrom\s+(['"])(${IMPORT_PATH})\1`, 'dg')],
  ['import', new RegExp(String.raw`\bimport\s+(['"])(${IMPORT_PATH})\1`, 'dg')],
  // Runners pass PLUGIN_ROOT to inline Node scripts. Count the same literal
  // import in the standalone census and in the published edition (#2453).
  ['pathToFileURL', new RegExp(String.raw`\bpathToFileURL\(\s*\x60(\$\{process\.env\.PLUGIN_ROOT\}/${ENTRY_PATH})\x60`, 'dg')],
];

function* manifestCommands(node) {
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'command' && typeof value === 'string') yield value;
    else if (key === 'args' && Array.isArray(value)) {
      yield* value.filter((arg) => typeof arg === 'string');
    } else yield* manifestCommands(value);
  }
}

export function manifestEntries(body) {
  const entries = new Set();
  for (const command of manifestCommands(JSON.parse(body))) {
    for (const [, path] of command.matchAll(ENTRY_REFERENCE)) entries.add(posix.normalize(path));
  }
  return [...entries].sort();
}

function lineAt(body, index) {
  return body.slice(0, index).split('\n').length;
}

// BV-004: recognition follows literal syntax. Hook output and token placeholders
// are handled in wave 3 of #2299.
export function instructionReferences(body, patterns = EXECUTABLE_FORMS) {
  const forms = new Map();
  for (const [form, pattern] of patterns) {
    for (const match of body.matchAll(pattern)) {
      const specifier = match.at(-1);
      const tail = specifier.match(ENTRY_REFERENCE)[0];
      const index = match.indices.at(-1)[0] + specifier.lastIndexOf(tail);
      if (!forms.has(index)) forms.set(index, { form, specifier, path: posix.normalize(tail) });
    }
  }
  return forms;
}

function scanInstructions(file, body, entries, { proseOnly, relativeImports, bundledSkills, hookPaths }) {
  const forms = instructionReferences(body);
  // Skip only the import declaration at this offset. The same file can also
  // load that path at run time, and export-from has the same textual form.
  const imports = new Set();
  if (bundledSkills?.has(file)) {
    for (const node of parseProgram(body, file).body) {
      if (node.type !== 'ImportDeclaration' || !/^\.\.?\//.test(node.source.value)) continue;
      const path = posix.join(posix.dirname(file), node.source.value);
      if (!path.startsWith('scripts/') || hookPaths.has(path)) continue;
      const offset = node.source.value.search(ENTRY_REFERENCE);
      if (offset >= 0) imports.add(node.source.start + 1 + offset);
    }
  }
  for (const [index, { form, path }] of forms) {
    if (form === 'from' && imports.has(index)) continue;
    entries.add(path);
  }
  for (const match of body.matchAll(ENTRY_REFERENCE)) {
    if (!forms.has(match.index)) {
      proseOnly.push({ file, line: lineAt(body, match.index), path: match[1] });
    }
  }
  for (const match of body.matchAll(RELATIVE_PATH)) {
    const [path] = match;
    const index = match.index + path.match(/^(?:\.\.\/)+/)[0].length;
    const form = forms.get(index)?.form ?? (body.slice(match.index - 2, match.index) === '](' ? 'markdown-link' : 'path');
    relativeImports.push({ file, line: lineAt(body, match.index), path, form });
  }
}

function literalSpecifier(node) {
  if (node?.type === 'StringLiteral') return node.value;
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
  return null;
}

function parseProgram(body, file) {
  return parse(body, {
    sourceType: 'unambiguous',
    sourceFilename: file,
    createImportExpressions: true,
    attachComment: false,
  }).program;
}

function moduleSpecifiers(body, file) {
  const specifiers = new Set();
  const pending = [parseProgram(body, file)];
  while (pending.length) {
    const node = pending.pop();
    if (node.type.endsWith('Declaration') || node.type === 'ImportExpression') {
      const specifier = literalSpecifier(node.source);
      if (/^\.\.?\//.test(specifier ?? '')) specifiers.add(specifier);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) pending.push(...value.filter((child) => child?.type));
      else if (value?.type) pending.push(value);
    }
  }
  return [...specifiers];
}

const IMPORT_KINDS = { ImportDeclaration: 'import', ExportAllDeclaration: 'export-from', ExportNamedDeclaration: 'export-from', ImportExpression: 'import()' };

/**
 * List module specifiers in shipped JavaScript that an installed plugin
 * without node_modules cannot resolve: static import / export-from,
 * import() and require() with a literal argument. Node builtins resolve
 * with or without the `node:` prefix. Only syntax counts, so a string
 * literal that merely contains `require("…")` text is ignored.
 * @returns {{ specifier: string, kind: string }[]}
 */
export function bareImports(body, file) {
  const found = [];
  const pending = [parseProgram(body, file)];
  while (pending.length) {
    const node = pending.pop();
    let kind = IMPORT_KINDS[node.type];
    let specifier = kind ? literalSpecifier(node.source) : null;
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require') {
      kind = 'require';
      specifier = literalSpecifier(node.arguments[0]);
    }
    if (specifier !== null && !/^\.\.?\//.test(specifier) && !isBuiltin(specifier)) found.push({ specifier, kind });
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) pending.push(...value.filter((child) => child?.type));
      else if (value?.type) pending.push(value);
    }
  }
  return found;
}

export function measureClosures(entries, files, read) {
  const imports = new Map();
  const allFiles = new Set();
  const sizes = entries.map((entry) => {
    const seen = new Set();
    const pending = [entry];
    let closure_bytes = 0;
    while (pending.length) {
      const file = pending.pop();
      if (seen.has(file)) continue;
      seen.add(file);
      allFiles.add(file);
      const body = read(file);
      closure_bytes += body.length;
      if (!imports.has(file)) {
        const deps = SOURCE_FILE.test(file) ? moduleSpecifiers(body.toString('utf8'), file) : [];
        imports.set(file, deps.map((spec) =>
          posix.join(posix.dirname(file), spec.split(/[?#]/, 1)[0])).filter((dep) => files.has(dep)));
      }
      pending.push(...imports.get(file));
    }
    return { entry, closure_bytes };
  });
  sizes.sort((a, b) => b.closure_bytes - a.closure_bytes || a.entry.localeCompare(b.entry));
  return {
    file_count: allFiles.size,
    files: [...allFiles].sort(),
    by_entry: sizes,
    over_256_kib: sizes.filter(({ closure_bytes }) => closure_bytes >= TEXT_BYTE_LIMIT),
    top_10: sizes.slice(0, 10),
  };
}

function countFiles(entries, manifests, instructionFiles) {
  const unchanged = new Set([...entries, ...manifests, ...instructionFiles]);
  const merged = new Set([...entries, ...manifests]);
  const skills = new Set(instructionFiles.filter((file) => /^skills\/[^/]+\/SKILL\.md$/.test(file)).map(posix.dirname));
  for (const file of instructionFiles) {
    const skill = file.split('/').slice(0, 2).join('/');
    const reference = skills.has(skill) && file.endsWith('.md') && file !== `${skill}/SKILL.md`;
    merged.add(reference ? `${skill}/references.md` : file);
  }
  return { a: unchanged.size, b: merged.size };
}

/**
 * Measure the tracked working tree, using the filesystem for a non-Git fixture.
 * @param {string} root
 * @param {{ bundledSkills?: Set<string> }} [options] Only the directory build supplies its skill entry paths.
 */
export function censusClaudeFull(root, { bundledSkills } = {}) {
  const repoRoot = resolve(root);
  const files = new Set(listRepoFiles(repoRoot).map((file) => relative(repoRoot, file).split(sep).join('/')));
  const contents = new Map();
  const read = (file) => {
    if (!contents.has(file)) contents.set(file, readFileSync(join(repoRoot, file)));
    return contents.get(file);
  };
  const bySource = Object.fromEntries(INSTRUCTION_DIRS.map((dir) => [dir, new Set()]));
  const manifestSources = Object.fromEntries(MANIFESTS.map((file) => [file, files.has(file)
    ? manifestEntries(read(file).toString('utf8')) : []]));
  const instructionFiles = [...files].filter((file) =>
    INSTRUCTION_FILE.test(file) && !/(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json)$/.test(file));
  const proseOnly = [];
  const relativeImports = [];
  // Preserve existing entries named directly by hooks, including literal
  // import() calls that the runtime asset scan leaves to esbuild.
  const hookPaths = new Set();
  if (bundledSkills?.size) {
    for (const file of files) {
      if (!file.startsWith('hooks/') || !/\.(?:[cm]?js|sh)$/.test(file)) continue;
      for (const [, path] of read(file).toString('utf8').matchAll(ENTRY_REFERENCE)) hookPaths.add(posix.normalize(path));
    }
  }
  for (const file of instructionFiles) {
    if (!/\.(?:md|mjs|cjs|js|sh)$/.test(file)) continue;
    scanInstructions(file, read(file).toString('utf8'), bySource[file.split('/')[0]], { proseOnly, relativeImports, bundledSkills, hookPaths });
  }
  const candidates = new Set(Object.values(manifestSources).flat());
  for (const paths of Object.values(bySource)) {
    for (const path of paths) candidates.add(path);
  }
  const present = (paths) => [...paths].filter((path) => files.has(path)).sort();
  const entries = present(candidates);
  return {
    entries: {
      total: entries.length,
      manifests: Object.fromEntries(Object.entries(manifestSources).map(([file, paths]) => [file, present(paths)])),
      ...Object.fromEntries(Object.entries(bySource).map(([dir, paths]) => [dir, present(paths)])),
      unresolved: [...candidates].filter((path) => !files.has(path)).sort(),
    },
    prose_only: proseOnly,
    closure: measureClosures(entries, files, read),
    relative_imports: relativeImports,
    file_count: countFiles(entries, MANIFESTS.filter((file) => files.has(file)), instructionFiles),
    measured_at: existsSync(join(repoRoot, '.git'))
      ? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim()
      : null,
  };
}
