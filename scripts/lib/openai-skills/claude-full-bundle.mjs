import { copyFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { build, formatMessages } from 'esbuild';

import { TEXT_BYTE_LIMIT } from '../directory-preflight.mjs';
import { assertSafeOutDir } from './package.mjs';

export const CLAUDE_FULL_PROBE_DIR = join('.orchestrator', 'tmp', 'claude-full-probe');

const ROOT_RESOLVED = Symbol('root-resolved');
// A bare package name: no relative/absolute path, no `#` subpath import, no
// `node:` or plugin namespace prefix.
const BARE_SPECIFIER = /^[^./\\#][^:]*$/;
const IN_NODE_MODULES = /(?:^|[\\/])node_modules(?:[\\/]|$)/;
const outside = (rel) => rel.startsWith('..') || isAbsolute(rel);

/**
 * Bundle the root copy of a package that plugin source would otherwise pick
 * up from a nested node_modules. A skill with its own package.json
 * (skills/vault-sync) gets one on a host that installs it; esbuild's
 * directory walk then bundled that unlocked second copy instead of the tested
 * root one, and the duplicate outgrew the size limit (#2396). Every other
 * import keeps esbuild's own resolution untouched: a plugin-returned path
 * loses the package.json module type, which changes the CommonJS interop
 * code (measured: `__toESM(x,1)` became `__toESM(x)` in the zx glue).
 * Imports made from inside a node_modules tree are never redirected.
 * BV-004: a redirected import loses that module type too; for the zod/yaml
 * imports of skills/vault-sync the output stayed byte-identical (measured
 * 2026-12-02, same checkout with and without the nested copy). Revisit when
 * a new nested skill package imports a package that the root code does not.
 * @param {string} repoRoot  Absolute repository root.
 */
function rootPackages(repoRoot) {
  const rootModules = join(repoRoot, 'node_modules');
  return { name: 'root-packages', setup(builder) {
    builder.onResolve({ filter: BARE_SPECIFIER }, async ({ path, kind, importer, resolveDir, pluginData }) => {
      if (pluginData === ROOT_RESOLVED || kind === 'entry-point' || !resolveDir || isBuiltin(path)) return undefined;
      if (IN_NODE_MODULES.test(resolveDir)) return undefined;
      const local = await builder.resolve(path, { kind, importer, resolveDir, pluginData: ROOT_RESOLVED });
      // Only a copy inside the repository, outside its root node_modules, is
      // nested. A root node_modules that is a symlink (offload --link-modules)
      // resolves to a real path outside the repository and stays untouched.
      const inRepo = relative(repoRoot, local.path);
      if (local.errors.length || outside(inRepo) || !IN_NODE_MODULES.test(inRepo) || !outside(relative(rootModules, local.path))) return undefined;
      return builder.resolve(path, { kind, importer, resolveDir: repoRoot, pluginData: ROOT_RESOLVED });
    });
  } };
}

export function compileEntries(repoRoot, outDir, entryPoints, options = {}) {
  return build({
    absWorkingDir: repoRoot,
    entryPoints,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    minify: true,
    outbase: repoRoot,
    entryNames: '[dir]/[name]',
    outExtension: { '.js': '.mjs' },
    chunkNames: 'scripts/_chunks/[name]-[hash]',
    outdir: outDir,
    write: false,
    metafile: true,
    logLevel: 'silent',
    ...options,
    plugins: [...(options.plugins ?? []), rootPackages(repoRoot)],
  });
}

/** Measure the code emitted for the census entries and locate possible runtime assets. */
export async function bundleClaudeFull({ repoRoot: sourceRoot, outDir: destination, census }) {
  const repoRoot = realpathSync(sourceRoot);
  assertSafeOutDir(destination, { guardedRoots: [repoRoot] });
  mkdirSync(destination, { recursive: true });
  const outDir = realpathSync(destination);
  if (readdirSync(outDir).length) throw new Error(`Bundle probe needs an empty output directory: ${outDir}`);

  const entries = census.closure.by_entry.map(({ entry }) => entry).sort();
  const entryPoints = entries.filter((entry) => /\.(?:mjs|js)$/.test(entry));
  const shellEntries = entries.filter((entry) => entry.endsWith('.sh'));
  const files = [];
  let warnings = [];
  if (entryPoints.length) {
    const result = await compileEntries(repoRoot, outDir, entryPoints, { write: true });
    warnings = result.warnings;
    const requestedEntries = new Set(entryPoints);
    for (const [output, meta] of Object.entries(result.metafile.outputs)) {
      files.push({
        file: relative(outDir, resolve(repoRoot, output)),
        bytes: meta.bytes,
        entry: requestedEntries.has(meta.entryPoint),
      });
    }
  }
  for (const file of shellEntries) {
    const output = join(outDir, file);
    mkdirSync(dirname(output), { recursive: true });
    copyFileSync(join(repoRoot, file), output);
    files.push({ file, bytes: statSync(output).size, entry: true });
  }

  files.sort((a, b) => b.bytes - a.bytes || a.file.localeCompare(b.file));
  const sizes = files.map(({ file, bytes }) => ({ file, bytes }));
  const runtime_assets = [];
  for (const file of census.closure.files) {
    readFileSync(join(repoRoot, file), 'utf8').split('\n').forEach((line, index) => {
      if (/import\.meta\.url|readFileSync\(/.test(line)) runtime_assets.push(`${file}:${index + 1}`);
    });
  }
  const entry_files = files.filter(({ entry }) => entry).length;
  return {
    entry_files,
    chunk_files: files.length - entry_files,
    total_files: files.length,
    max_bytes: sizes[0] ?? null,
    over_256_kib: sizes.filter(({ bytes }) => bytes >= TEXT_BYTE_LIMIT),
    total_bytes: files.reduce((total, { bytes }) => total + bytes, 0),
    runtime_assets,
    warnings: {
      count: warnings.length,
      first_20: await formatMessages(warnings.slice(0, 20), { kind: 'warning', color: false }),
    },
  };
}
