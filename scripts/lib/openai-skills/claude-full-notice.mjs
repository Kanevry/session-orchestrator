import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const LICENSE_FILE = /^(?:licen[cs]e|copying|notice|third[-_]party|3rd[-_]party)/i;
// Third-party lists a package keeps outside its root. BV-004: zx bundles its
// own dependencies into build/*.cjs and lists their licenses only here
// (measured 2026-12-02 on the installed zx). Revisit when another bundled
// package pre-bundles its dependencies.
const NESTED_LISTS = ['build/3rd-party-licenses'];
// A metafile input in a plugin namespace (`claude-full-require:…`, `zx:prefix`)
// is no file path, even when its text names a node_modules directory.
const NAMESPACED = /^[a-z][\w-]*:/;

/**
 * Packages whose code esbuild bundled into the output, from the metafile inputs.
 * @param {string} repoRoot  Absolute repository root the metafile paths are relative to.
 * @param {Array<{metafile: {inputs: object}} | undefined>} builds
 * @returns {string[]} Package directories relative to repoRoot, sorted.
 */
export function bundledPackages(repoRoot, builds) {
  const dirs = new Set();
  for (const input of builds.flatMap((b) => Object.keys(b?.metafile.inputs ?? {}))) {
    if (NAMESPACED.test(input)) continue;
    const match = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input.replaceAll('\\', '/'));
    if (match) dirs.add(relative(repoRoot, resolve(repoRoot, match[1])).replaceAll('\\', '/'));
  }
  return [...dirs].sort();
}

function licenseFiles(root) {
  const top = readdirSync(root).filter((f) => LICENSE_FILE.test(f) && statSync(join(root, f)).isFile()).sort();
  return [...top, ...NESTED_LISTS.filter((f) => existsSync(join(root, f)) && statSync(join(root, f)).isFile())];
}

/**
 * The output NOTICE: the repository's own NOTICE first, then every bundled
 * package with its license texts. A package without a readable license file is
 * returned in `missing`, which fails the build.
 * @param {string} repoRoot
 * @param {string[]} packages  From {@link bundledPackages}.
 * @param {string | null} ownNotice  The repository NOTICE text, if shipped.
 * @returns {{ text: string, packages: Array<{name: string, version: string, license: string, files: string[]}>, missing: string[] }}
 */
export function noticeText(repoRoot, packages, ownNotice) {
  const sections = [];
  const listed = [];
  const missing = [];
  for (const dir of packages) {
    const root = join(repoRoot, dir);
    let manifest = {};
    try {
      manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    } catch { /* listed by directory name below */ }
    const name = typeof manifest.name === 'string' ? manifest.name : dir.split('node_modules/').pop();
    const version = typeof manifest.version === 'string' ? manifest.version : 'unknown';
    const license = typeof manifest.license === 'string' ? manifest.license : 'unknown';
    let files;
    let texts = [];
    try {
      files = licenseFiles(root);
      texts = files.map((f) => `--- ${f} ---\n\n${readFileSync(join(root, f), 'utf8').trimEnd()}\n`);
    } catch {
      files = [];
    }
    if (!files.length) missing.push(dir);
    listed.push({ name, version, license, files });
    sections.push(`${name}@${version} (${license})\n\n${texts.join('\n')}`);
  }
  const parts = ownNotice ? [ownNotice.trimEnd() + '\n'] : [];
  if (sections.length) {
    const rule = '='.repeat(80);
    parts.push(`${rule}\nBundled Packages\n${rule}\n\n` +
      'The scripts of this edition are bundled with esbuild. They contain code from\n' +
      'the following packages, each under the license text reproduced here.\n\n' +
      sections.join('\n' + '-'.repeat(80) + '\n\n'));
  }
  return { text: parts.join('\n'), packages: listed, missing };
}
