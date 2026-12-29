import { isUtf8 } from 'node:buffer';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, chmodSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';

import { TEXT_BYTE_LIMIT } from '../directory-preflight.mjs';
import { listRepoFiles } from '../validate/repo-files.mjs';
import { assertSafeOutDir, CLAUDE_MARKETPLACE_PATH, claudeMarketplaceText, claudeRepoProblem, ExportRefusedError, githubUrl, ICON_PATH,
  marketplaceNameOf } from './package.mjs';
import { bareImports, censusClaudeFull, instructionReferences, manifestEntries, measureClosures } from './claude-full-census.mjs';
import { compileEntries } from './claude-full-bundle.mjs';
import { analyzeAssets, restoreSourceUrls } from './claude-full-assets.mjs';
import { vendorPartitions } from './claude-full-vendor.mjs';
import { foldPrivateChunks, groupSharedChunks } from './claude-full-chunks.mjs';
import { RUNNER_API, UX_GRILL_API, copyInstructions, rewriteDocumentLinks, sharedReferenceViolations, TEST_PATH } from './claude-full-skills.mjs';
import { applyOutputRewrites, credentialEnvText, directoryRefusals, hookGrantViolations, mcpClosure, mcpLaunchEntries } from './claude-full-checks.mjs';
import { bundledPackages, noticeText } from './claude-full-notice.mjs';

import { smokeHooks } from './claude-full-smoke.mjs';

// BV-004: automated review requires at most 512 files and text files
// under 256 KiB (#2299). With --repo the output includes and counts
// .claude-plugin/marketplace.json (#2410). After removing redundant skill
// entries, merging shared references and avoiding calls at module load
// (#2453, #2585), --repo ships 485 files (measured 2026-12-24). The
// 7-file margin between 505 and 512 covers what a publication repo adds beside
// the output (.gitignore, workflow files).
// Revisit when the portal changes either limit or a build exceeds 505: then
// shrink the output, do not raise this toward 512.
const MAX_FILES = 505;
const forbidden = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|uv\.lock|\.env[^/]*)$|^(?:bin|site)\//;
const manifests = new Set(['hooks/hooks.json', '.claude-plugin/plugin.json', 'monitors.json', 'monitors/monitors.json', '.mcp.json']);
// Plugin-root data a hook reads through a runtime path join, which the asset
// analysis cannot resolve. Without the floor policy the destructive guard is
// fail-open (found by the smoke's deny case, #2299). BV-004: listed by hand;
// revisit when a smoke case shows another guard silent only in the output.
const pluginRootData = new Set(['.orchestrator/policy/blocked-commands.json']);
// The directory validator requires a README (README_MISSING) and the listing a
// license. Both ship from the repo: already public text, no edition wording.
// /backlog requires its contract before the first run. Frozen eval rubrics
// link to the standard by file path and must keep their original bytes.
const rootDocs = new Set(['README.md', 'LICENSE', 'docs/backlog-refinement.md', 'docs/eval/aiat-llm-eval-v1.md']);
// Plugin-root files that bootstrap reads or copies by path (#2399): the
// Hard Rules block, the loop body and the minimal public templates (the
// CLAUDE.md template also yields AGENTS.md on Codex). The rule
// files come from rules/_index.md (see ruleFiles). BV-004: listed by hand;
// `plugin_root_unshipped` fails the build when a shipped instruction names
// another plugin-root file the output lacks. The archetype scaffolds under
// templates/<id>/ do not ship (28 files with package.json, over the limit).
const bootstrapTemplates = new Set(['templates/_shared/harte-regeln.md', 'templates/_shared/loop.md',
  'templates/_minimal/CLAUDE.md.tmpl', 'templates/_minimal/README.md.tmpl', 'templates/_minimal/gitignore.tmpl']);
// Both the bootstrap copy glob and the persona catalog reader need files
// on disk. A merged Markdown section cannot be read as a preset (#2491).
const verbatimInstructions = /^skills\/(?:(?:bootstrap\/templates\/agents|persona-panel\/presets)\/[^/]+|eval\/rubric-v\d+)\.md$/;
const RULE_ENTRY = /^-\s+`([^`<>]+\.md)`/gm;
/** Rule files listed in rules/_index.md, as repo paths. */
function ruleFiles(index) {
  return [...index.matchAll(RULE_ENTRY)].map((m) => 'rules/' + m[1]);
}
// `${CLAUDE_PLUGIN_ROOT}/<path>` in a shipped instruction: the path up to the
// first quote, space, shell variable or glob character. A `<placeholder>` in
// the path marks prose, not a file, and is skipped.
const PLUGIN_ROOT_PATH = /\$\{?CLAUDE_PLUGIN_ROOT\}?\/([^\s"'`)$*{}]+)/g;
// Plugin-root paths in shipped text that name a file of the reader's own
// plugin, not of this one: hook-development's hooks.json examples (#2407).
// BV-004: listed by hand as file and target; revisit when another authoring
// skill shows plugin-root examples.
const pluginRootExamples = new Set(['skills/hook-development/SKILL.md hooks/validate.mjs',
  'skills/hook-development/SKILL.md hooks/guard.mjs']);
// README links to repo files the edition does not ship (docs/, SECURITY.md)
// point at the public mirror instead: those paths are in the public export
// (.orchestrator/policy/public-export.json) and the README already links
// CHANGELOG and CONTRIBUTING there in this form (#2299). BV-004: one fixed
// mirror URL; revisit when the edition gets its own publication place that
// ships the docs (#2299 scope 5).
const PUBLIC_BLOB = 'https://github.com/Kanevry/session-orchestrator/blob/main/';
const README_LINK = /\]\((?:\.\/)?(?![a-z][a-z0-9+.-]*:)([^)#\s]+)([^)]*)\)/gi;
// The README's install lines for the public mirror's marketplace. With --repo
// they name the edition's own repository and marketplace instead (#2410).
// BV-004: the two lines are listed by hand; a README that lacks either one
// fails the build. Revisit when the README install section changes.
const MIRROR_INSTALL_LINES = ['/plugin marketplace add Kanevry/session-orchestrator', '/plugin install session-orchestrator@kanevry'];

/**
 * Replace the mirror's install lines (whole lines, each exactly once) with
 * those of `repo`.
 * @param {string} text README text
 * @param {string} name Plugin name in the install command
 * @param {string} repo `<owner>/<name>` of the edition's repository
 * @returns {string}
 * @throws {ExportRefusedError} when a line is missing or repeated
 */
function rewriteInstallLines(text, name, repo) {
  const lines = new Map([[MIRROR_INSTALL_LINES[0], `/plugin marketplace add ${repo}`],
    [MIRROR_INSTALL_LINES[1], `/plugin install ${name}@${marketplaceNameOf(repo)}`]]);
  const seen = new Map(MIRROR_INSTALL_LINES.map((line) => [line, 0]));
  const out = text.replace(/^[^\n]*$/gm, (line) => {
    const key = line.replace(/\r$/, '');
    if (!lines.has(key)) return line;
    seen.set(key, seen.get(key) + 1);
    return lines.get(key) + line.slice(key.length);
  });
  const wrong = [...seen].filter(([, n]) => n !== 1).map(([line, n]) => `"${line}" (${n}x)`);
  if (wrong.length) throw new ExportRefusedError('--repo needs each README install line exactly once: ' + wrong.join(', '));
  return out;
}

/**
 * Point relative README links whose target the edition does not ship, but
 * which the public mirror carries, at that mirror; anchors and titles stay.
 * Unshipped targets outside the mirror stay visible in `readme_unshipped_links`.
 * @param {string} text
 * @param {(target: string) => boolean} shipped
 * @param {(target: string) => boolean} inPublicExport Whether the target is tracked and included in the public export.
 * @returns {{ text: string, rewritten: string[] }}
 */
export function rewriteReadmeLinks(text, shipped, inPublicExport) {
  const rewritten = new Set();
  const out = text.replace(README_LINK, (match, target, rest) => {
    if (shipped(target) || target.split('/').includes('..') || !inPublicExport(target)) return match;
    rewritten.add(target);
    return `](${PUBLIC_BLOB}${target}${rest})`;
  });
  return { text: out, rewritten: [...rewritten].sort() };
}
// The Clank event bus is the owner's private infrastructure: the edition never
// reads its credentials or posts to it, so the webhook branch is dead code.
const define = { 'process.env.CLANK_EVENT_SECRET': 'undefined', 'process.env.CLANK_EVENT_URL': 'undefined' };
// Shippable files the edition leaves out. The remote baseline fetcher reads
// GITLAB_TOKEN and serves only the private baseline (docs/baseline.md); its
// instructions are rewritten in OUTPUT_REWRITES (#2299).
// The nested ignore file covers only node_modules and pnpm-lock.yaml, neither of which ships.
const editionExcluded = new Set(['scripts/lib/fetch-baseline.mjs', 'skills/vault-sync/.gitignore']);
// `network.hosts` in plugin.json is display-only (`claude plugin validate`
// lists it; it allows and limits nothing). Hosts the shipped code fetches by
// default or after consent, measured 2026-12-02 on the output: npm update
// check, Node release index, CISA KEV feed, OSV, opt-in telemetry, the GitHub
// API through `gh` for GitHub remotes, and the paid `responses` channel of
// scripts/review-checks.mjs (measured again 2026-12-28). A GitLab host is the user's own
// configuration and cannot be listed. BV-004: listed by hand; revisit when a
// new fetch site ships (rg "https://" over the output's scripts/).
const NETWORK_HOSTS = ['registry.npmjs.org', 'nodejs.org', 'www.cisa.gov', 'api.osv.dev',
  'telemetry.session-orchestrator.com', 'api.github.com', 'api.openai.com'];

// Their page scripts are template strings, which esbuild ships with every comment
// line and indentation. Dropping both keeps the bundled ux-grill modules small
// for TEXT_BYTE_LIMIT.
// BV-004: line based, for these two modules. A template there must not need its
// indentation or a line that starts with `//`. Revisit when the limit is near again.
const PAGE_SCRIPTS = ['scripts/lib/ux-grill/measures.mjs', 'scripts/lib/ux-grill/collect.mjs'];
const compactPageScripts = (text) => text.replace(/^[ \t]*\/\/.*\n/gm, '').replace(/^[ \t]+/gm, '');

function measure(files) {
  const breakdown = { scripts: 0, chunks: 0, skills: 0, agents: 0, commands: 0, assets: 0, manifests: 0 };
  const over_256_kib = [];
  let largest_file = null;
  for (const [file, { kind, data }] of files) {
    breakdown[kind]++;
    if (!largest_file || data.length > largest_file.bytes) largest_file = { file, bytes: data.length };
    if (data.length >= TEXT_BYTE_LIMIT) over_256_kib.push({ file, bytes: data.length, text: isUtf8(data) && !data.includes(0) });
  }
  return { total_files: files.size, breakdown, over_256_kib, largest_file };
}

/**
 * Build the full Claude directory edition into an empty `givenOutDir`.
 * `repo` (`<owner>/<name>`) makes it the content of its own GitHub repository:
 * marketplace.json, `repository`/`supportUrl` and the README install lines name
 * that repository; the plugin name stays. Without it the output is unchanged.
 * @param {string} givenRoot
 * @param {string} givenOutDir
 * @param {{ smoke?: boolean, repo?: string }} [options]
 */
export async function buildClaudeFull(givenRoot, givenOutDir, { smoke = false, repo } = {}) {
  const repoProblem = repo === undefined ? null : claudeRepoProblem(repo);
  if (repoProblem) throw new ExportRefusedError(repoProblem);
  // compileEntries works on realpaths; a symlinked root (macOS /var -> /private/var)
  // otherwise shifts every relocated import.meta.url by the symlink's depth.
  const repoRoot = realpathSync(givenRoot);
  const rel = relative(resolve(givenRoot), resolve(givenOutDir));
  const outDir = !rel.startsWith('..') && !isAbsolute(rel) ? join(repoRoot, rel) : resolve(givenOutDir);
  assertSafeOutDir(outDir, { guardedRoots: [repoRoot] });
  if (existsSync(outDir) && (!statSync(outDir).isDirectory() || readdirSync(outDir).length)) {
    throw new ExportRefusedError('claude-full needs an empty output directory: ' + outDir);
  }
  const tracked = new Set(listRepoFiles(repoRoot).map((f) => relative(repoRoot, f)));
  const allowed = new Set([...tracked].filter((f) => !forbidden.test(f) && !editionExcluded.has(f)));
  // Skill scripts import scripts/lib and packages relatively, and neither
  // ships unbundled. Bundle them like any other entry, at their own path.
  // BV-004: .cjs is not an entry form (no tracked one exists); it would be
  // copied verbatim and surface in bare_imports. Revisit when one is added.
  const skillScripts = new Set([...allowed].filter((f) => f.startsWith('skills/') && /\.m?js$/.test(f) && !TEST_PATH.test(f)));
  const census = censusClaudeFull(repoRoot, { bundledSkills: skillScripts });
  const files = new Map();
  const put = (file, data, kind) => files.set(file, { data: Buffer.from(data), kind });
  const copy = (file, kind) => put(file, readFileSync(join(repoRoot, file)), kind);
  const verbatim = [...allowed].filter((f) => verbatimInstructions.test(f));
  const { split_violations: reference_split_violations, backticks, runner: { libraries, rubric } } =
    copyInstructions(repoRoot, allowed, (file, data) => put(file, data, file.split('/')[0]),
      new Set([...skillScripts, ...verbatim]));
  for (const file of verbatim) copy(file, 'skills');
  const analyzed = new Set(census.closure.files);
  const helpers = [...libraries].sort().map((id) => 'scripts/lib/' + id + '.mjs');
  for (const file of helpers) {
    if (!allowed.has(file)) throw new ExportRefusedError('Missing runner module: ' + file);
  }
  for (const file of measureClosures(helpers, allowed, (f) => readFileSync(join(repoRoot, f))).files) analyzed.add(file);
  const { classes, targets, sources, relocations, dynamic, edges } = analyzeAssets(repoRoot, { closure: { files: [...analyzed] } }, tracked);
  for (const file of skillScripts) targets.add(file);
  // Keep the sidecar validator in the split graph with its existing Ajv
  // dependencies, and only while the panel guide imports it directly.
  const validator = 'scripts/lib/agent-output-schema.mjs';
  if (files.get('skills/persona-panel/SKILL.md')?.data.toString().includes('`' + validator + '`')) targets.add(validator);
  const additional = { a: [], b: [], c: [] };
  // A statically named subprocess can itself read plugin data. Follow its
  // import closure too, keeping the original census denominator in the report.
  for (const file of targets) {
    if (analyzed.has(file) || !allowed.has(file) || !/\.[cm]?js$/.test(file)) continue;
    const closure = measureClosures([file], allowed, (f) => readFileSync(join(repoRoot, f)));
    closure.files = closure.files.filter((f) => !analyzed.has(f));
    const extra = analyzeAssets(repoRoot, { closure }, tracked);
    dynamic.push(...extra.dynamic);
    edges.push(...extra.edges);
    for (const f of closure.files) analyzed.add(f);
    for (const f of extra.targets) targets.add(f);
    for (const [path, text] of extra.sources) sources.set(path, text);
    for (const key of Object.keys(additional)) additional[key].push(...extra.classes[key]);
  }
  const editionAssets = new Set(bootstrapTemplates);
  if (allowed.has('rules/_index.md')) {
    editionAssets.add('rules/_index.md');
    for (const file of ruleFiles(readFileSync(join(repoRoot, 'rules/_index.md'), 'utf8'))) editionAssets.add(file);
  }
  for (const file of editionAssets) if (allowed.has(file)) copy(file, 'assets');
  let pluginName;
  for (const file of allowed) {
    if (file === '.claude-plugin/plugin.json') {
      const manifest = JSON.parse(readFileSync(join(repoRoot, file), 'utf8'));
      if (manifest.experimental?.evals) delete manifest.experimental.evals;
      pluginName = manifest.name;
      manifest.network = { hosts: NETWORK_HOSTS };
      // The directory's ICON_MISSING check reads `icon` in plugin.json; the
      // lite edition passes with the same tracked SVG (validated 2026-11-30).
      if (allowed.has(ICON_PATH)) {
        manifest.icon = `./${ICON_PATH}`;
        copy(ICON_PATH, 'assets');
      }
      if (repo) {
        manifest.repository = githubUrl(repo);
        manifest.supportUrl = `${githubUrl(repo)}/issues`;
        // Generated from the final manifest; source './' with no component
        // keys, so Claude Code reads hooks, agents and servers from plugin.json.
        put(CLAUDE_MARKETPLACE_PATH, claudeMarketplaceText(manifest, repo), 'manifests');
      }
      put(file, JSON.stringify(manifest, null, 2) + '\n', 'manifests');
    } else if (manifests.has(file)) copy(file, 'manifests');
    else if (file.startsWith('monitors/') || pluginRootData.has(file) || rootDocs.has(file)) copy(file, 'assets');
  }
  if (repo && pluginName === undefined) throw new ExportRefusedError('--repo needs .claude-plugin/plugin.json');
  const entries = new Set(census.closure.by_entry.map(({ entry }) => entry).filter((f) => !editionExcluded.has(f)));
  for (const file of targets) {
    if (!allowed.has(file) || files.has(file)) continue;
    if (/\.(m?js|sh)$/.test(file)) entries.add(file);
    else copy(file, 'assets');
  }
  // An MCP server is its own process: bundle it alone, so chunk sharing never
  // loads hook code (and that code's environment reads) into the server.
  const mcpEntries = mcpLaunchEntries(['.claude-plugin/plugin.json', '.mcp.json']
    .filter((f) => allowed.has(f)).map((f) => readFileSync(join(repoRoot, f), 'utf8')));
  const js = [...entries].filter((f) => !f.endsWith('.sh') && !mcpEntries.includes(f));
  for (const file of entries) if (file.endsWith('.sh')) copy(file, 'scripts');

  let baseline;
  let lastBuild;
  let private_chunks;
  let shared_chunks;
  // esbuild hashes the path of a plugin-namespace module into its chunk name.
  // The directory stays repo-relative, so one commit built in two checkouts
  // ships the same file names (#2396).
  const sourcePlugin = { name: 'source-url', setup(builder) {
    builder.onResolve({ filter: /^claude-full:require:/ }, ({ path, resolveDir }) => ({
      path: JSON.stringify([relative(repoRoot, resolveDir), path.slice('claude-full:require:'.length)]), namespace: 'claude-full-require',
    }));
    builder.onLoad({ filter: /.*/, namespace: 'claude-full-require' }, ({ path }) => {
      const [dir, pkg] = JSON.parse(path);
      return { contents: 'export default () => require(' + JSON.stringify(pkg) + ');', resolveDir: resolve(repoRoot, dir) };
    });
    builder.onLoad({ filter: /\.[cm]?js$/ }, ({ path }) => {
      if (PAGE_SCRIPTS.some((file) => path === join(repoRoot, file))) {
        return { contents: compactPageScripts(sources.get(path) ?? readFileSync(path, 'utf8')), loader: 'js' };
      }
      return sources.has(path) ? { contents: sources.get(path), loader: 'js' } : undefined;
    });
  } };
  // Relocated source URLs and esbuild's CommonJS adapters, per output module.
  const finish = (file, data) => {
    const body = restoreSourceUrls(Buffer.from(data).toString(), file, relocations);
    // esbuild's CommonJS adapters use require for Node builtins.
    return body.includes('Dynamic require of') ? body.replace(/^(#![^\n]*\n)?/, (head) =>
      head + 'import {createRequire as __cfRequire} from "node:module";const require=__cfRequire(import.meta.url);\n') : body;
  };
  if (js.length) {
    const entryPoints = js.map((file) => ({ in: file, out: file.replace(/\.mjs$/, '') }));
    let result = await compileEntries(repoRoot, outDir, entryPoints, { plugins: [sourcePlugin], define });
    lastBuild = result;
    let outputs = new Map(result.outputFiles.map((file) => [file.path, file.contents]));
    function recordOutputs() {
      for (const [key, value] of files) if (value.kind === 'chunks' || (value.kind === 'scripts' && !key.endsWith('.sh'))) files.delete(key);
      relocations.clear();
      for (const file of js.filter((f) => f.endsWith('.js'))) {
        const companion = file + '.mjs';
        const meta = result.metafile.outputs[relative(repoRoot, join(outDir, companion))];
        const from = JSON.stringify('./' + companion.split('/').pop());
        const defaultExport = meta.exports.includes('default') ? 'export {default} from ' + from + ';' : '';
        put(file, 'export * from ' + from + ';' + defaultExport + '\n', 'scripts');
      }
      for (const [path, data] of outputs) {
        const file = relative(outDir, path);
        put(file, finish(file, data), entries.has(file) ? 'scripts' : 'chunks');
      }
    }
    recordOutputs();
    baseline = measure(files);
    if (baseline.total_files > MAX_FILES || baseline.over_256_kib.length) {
      await foldPrivateChunks(repoRoot, outDir, result, outputs, TEXT_BYTE_LIMIT - 1);
      recordOutputs();
      private_chunks = measure(files);
      await groupSharedChunks(repoRoot, outDir, result, outputs);
      recordOutputs();
      shared_chunks = measure(files);
      const cuts = vendorPartitions(repoRoot, result);
      if (cuts.entries.length) {
        result = await compileEntries(repoRoot, outDir, [...entryPoints, ...cuts.entries], {
          charset: 'utf8', plugins: [sourcePlugin, ...cuts.plugins], define,
        });
        lastBuild = result;
        outputs = new Map(result.outputFiles.map((file) => [file.path, file.contents]));
        await foldPrivateChunks(repoRoot, outDir, result, outputs, TEXT_BYTE_LIMIT - 1);
        await groupSharedChunks(repoRoot, outDir, result, outputs);
        // The auxiliary entry points request esbuild split boundaries. Only
        // their imported chunks belong in the plugin when the entry is unused.
        const imported = new Set(Object.values(result.metafile.outputs)
          .flatMap((m) => m.imports.filter((i) => !i.external).map((i) => resolve(repoRoot, i.path))));
        for (const cut of cuts.entries) {
          const file = join(outDir, cut.out + '.mjs');
          if (!imported.has(file)) outputs.delete(file);
        }
        recordOutputs();
      }
    }
  }
  let mcpBuild;
  if (mcpEntries.length) {
    mcpBuild = await compileEntries(repoRoot, outDir, mcpEntries.map((file) => ({ in: file, out: file.replace(/\.mjs$/, '') })),
      { splitting: false, plugins: [sourcePlugin], define });
    for (const { path, contents } of mcpBuild.outputFiles) put(relative(outDir, path), finish(relative(outDir, path), contents), 'scripts');
  }
  // Two additional ESM files. Literal lazy imports keep opt-in modules
  // dormant and prevent additional chunks or changes to hook/CLI closures.
  // The ux-grill modules are most of the code and have their own file, because
  // together they passed TEXT_BYTE_LIMIT (262,244 bytes, measured 2026-12-26).
  // `load` of the first file forwards to it, so the guides name one file only.
  // BV-004: a module that both files bundle is loaded twice. Revisit when the
  // two sides have to share state or compare classes.
  const runnerBuilds = [];
  if (libraries.size || rubric) {
    if (rubric && !files.has('scripts/lib/profiles/registry.mjs')) throw new ExportRefusedError('Missing bundled profile registry');
    const uxGrill = 'claude-full:ux-grill-api';
    const forward = { name: 'ux-grill-api', setup(builder) {
      builder.onResolve({ filter: /^claude-full:ux-grill-api$/ }, () => ({ path: './' + UX_GRILL_API.split('/').pop(), external: true }));
    } };
    const isUxGrill = (id) => id.startsWith('ux-grill/');
    const ids = [...libraries].sort();
    const direct = (id) => 'import("./scripts/lib/' + id + '.mjs")';
    const forwarded = (id) => 'import("' + uxGrill + '").then((api) => api.load("' + id + '"))';
    const loader = (list, target) => 'export function load(id) { switch (id) {' +
      list.map((id) => 'case "' + id + '": return ' + target(id) + ';').join('\n') +
      'default: throw new Error("Unknown runner module"); }}';
    const apis = [[RUNNER_API, loader(ids, (id) => (isUxGrill(id) ? forwarded(id) : direct(id))) + rubric]];
    if (ids.some(isUxGrill)) apis.push([UX_GRILL_API, loader(ids.filter(isUxGrill), direct)]);
    for (const [file, contents] of apis) {
      if (tracked.has(file) || files.has(file)) throw new ExportRefusedError('Reserved path: ' + file);
      const built = await compileEntries(repoRoot, outDir, [], {
        stdin: { contents, resolveDir: repoRoot }, charset: 'utf8', splitting: false, plugins: [forward, sourcePlugin], define,
      });
      runnerBuilds.push(built);
      put(file, finish(file, built.outputFiles[0].contents), 'scripts');
    }
  }
  const builds = [lastBuild, mcpBuild, ...runnerBuilds];
  // The repository NOTICE (attributions of shipped skill text) plus the
  // license texts of every package esbuild bundled into the scripts.
  const packages = bundledPackages(repoRoot, builds);
  const ownNotice = allowed.has('NOTICE') ? readFileSync(join(repoRoot, 'NOTICE'), 'utf8') : null;
  const notice = noticeText(repoRoot, packages, ownNotice);
  if (packages.length || ownNotice !== null) put('NOTICE', notice.text, 'assets');
  const output_rewrites = applyOutputRewrites(files, (file, text) => put(file, text, files.get(file).kind));
  let readme_rewritten_links = [];
  const document_violations = [];
  // Why the public-export policy could not be read: every unshipped README
  // link then stays relative and fails the build (review note 413775).
  let readme_policy_error = null;
  if (files.has('README.md')) {
    const { loadPublicExportPolicy, isPublicExportExcluded } = await import('../validate/check-owner-leakage.mjs');
    const policy = loadPublicExportPolicy(repoRoot);
    if (!policy.ok) readme_policy_error = policy.reason;
    const inPublic = target => tracked.has(target) && policy.ok && !isPublicExportExcluded(target, policy.excludes, policy.includes);
    const readme = rewriteReadmeLinks(files.get('README.md').data.toString(), target => files.has(target), inPublic);
    // Keep local destinations and frozen files intact. Only point to source
    // and documentation that the public snapshot actually contains.
    for (const [file, { kind, data }] of files) {
      if (!/^(?:docs|skills)\/.*\.md$/.test(file) || verbatimInstructions.test(file)) continue;
      const body = data.toString();
      if (!body.includes(']')) continue;
      const updated = rewriteDocumentLinks(body, file, file, files, target => {
        if (files.has(target) || !/^(?:docs|scripts)\/.*\.(?:md|mjs)$/.test(target)) return null;
        if (inPublic(target)) return PUBLIC_BLOB + target.split('/').map(encodeURIComponent).join('/');
        document_violations.push({ file, target });
        return null;
      });
      if (updated !== body) put(file, updated, kind);
    }
    readme_rewritten_links = readme.rewritten;
    put('README.md', repo ? rewriteInstallLines(readme.text, pluginName, repo) : readme.text, files.get('README.md').kind);
  } else if (repo) throw new ExportRefusedError('--repo needs a README.md with the install lines');
  for (const [file, { data }] of files) {
    const path = join(outDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { flag: 'wx' });
    if (entries.has(file)) chmodSync(path, statSync(join(repoRoot, file)).mode & 0o777);
  }
  const measured = measure(files);
  const reference_violations = [...document_violations];
  for (const [file, { kind, data }] of files) {
    const body = data.toString();
    if (kind === 'manifests') {
      for (const target of manifestEntries(body)) {
        if (!files.has(target)) reference_violations.push({ file, target });
      }
    } else if (['skills', 'agents', 'commands'].includes(kind) && /\.(?:md|[cm]?js|sh)$/.test(file)) {
      if (file.endsWith('.md')) reference_violations.push(...sharedReferenceViolations(file, body, files));
      for (const [index, { specifier, path }] of instructionReferences(body)) {
        const target = /^\.\.?\//.test(specifier) ? join(dirname(file), specifier) : path;
        if (!files.has(target)) reference_violations.push({ file, line: body.slice(0, index).split('\n').length, specifier, target });
      }
    }
  }
  // An installed plugin has no node_modules: every specifier must be
  // relative or a Node builtin. esbuild routes require() calls it leaves
  // external through its runtime shim, which the syntax scan cannot follow
  // after minification; the metafile lists them per source input.
  const bare_imports = [];
  for (const [file, { data }] of files) {
    if (!/\.[cm]?js$/.test(file)) continue;
    for (const found of bareImports(data.toString(), file)) bare_imports.push({ file, ...found });
  }
  for (const [input, { imports }] of builds.flatMap((b) => Object.entries(b?.metafile.inputs ?? {}))) {
    for (const { path, kind, external } of imports) {
      if (external && kind === 'require-call' && !/^\.\.?\//.test(path) && !isBuiltin(path)) {
        bare_imports.push({ file: input, specifier: path, kind: 'require (esbuild shim)' });
      }
    }
  }
  const unresolved = dynamic.filter(site => site.reason);
  const hookFiles = new Set();
  if (unresolved.length) {
    const queue = new Set(census.closure.by_entry.map(e => e.entry).filter(f => f.startsWith('hooks/')));
    for (const entry of queue) {
      if (hookFiles.has(entry)) continue;
      const deps = measureClosures([entry], allowed, f => readFileSync(join(repoRoot, f))).files;
      for (const f of deps) hookFiles.add(f);
      for (const [from, target] of edges) if (hookFiles.has(from) && /\.[cm]?js$/.test(target)) queue.add(target);
    }
  }
  const dynamic_unresolved = unresolved.map(s => ({ ...s, hook: hookFiles.has(s.file) }));
  const hook_grant_violations = hookGrantViolations(files, allowed, (f) => readFileSync(join(repoRoot, f)), edges);
  const mcp_closure = mcpClosure(files, mcpEntries);
  const credential_env = credentialEnvText(files);
  const directory_refusals = directoryRefusals(files);
  const output_rewrite_misses = output_rewrites.filter((r) => r.applied !== 1);
  // A shipped instruction that runs the rules writer needs every rule file
  // rules/_index.md lists; without them it ends with one "source file not
  // found" per rule and exit 2 (#2397). An index without entries ships no rule.
  const rulesIndex = files.get('rules/_index.md')?.data.toString();
  const listedRules = rulesIndex === undefined ? [] : ruleFiles(rulesIndex);
  const rulesShipped = listedRules.length > 0 && listedRules.every((file) => files.has(file));
  // `${CLAUDE_PLUGIN_ROOT}/<path>` named in a shipped instruction but missing
  // in the output (#2399, every hit fails the build since #2407): the cat/cp/
  // node call would fail in the installed plugin. A path ending in `/` before
  // a glob or quote only needs one shipped file below it. A path cut at a
  // shell variable (`templates/$ARCHETYPE`, `{archetype}`) names a directory
  // chosen at run time; any shipped sibling would satisfy its prefix, so it is
  // always reported (`dynamic: true`). BV-004: no dynamic path is verifiable;
  // revisit when a shipped instruction needs one, then list its values.
  const plugin_root_unshipped = [];
  for (const [file, { kind, data }] of files) {
    if (!['skills', 'agents', 'commands'].includes(kind) || !/\.(?:md|sh)$/.test(file)) continue;
    const body = data.toString();
    for (const match of body.matchAll(PLUGIN_ROOT_PATH)) {
      if (/[<>]/.test(match[1])) continue;
      const target = posix.normalize(match[1].replace(/[.,:;]+$/, ''));
      if (pluginRootExamples.has(file + ' ' + target)) continue;
      const line = body.slice(0, match.index).split('\n').length;
      if (/[${]/.test(body[match.index + match[0].length] ?? '')) {
        plugin_root_unshipped.push({ file, line, target, dynamic: true });
        continue;
      }
      const found = target.endsWith('/') ? [...files.keys()].some((f) => f.startsWith(target)) :
        files.has(target) || [...files.keys()].some((f) => f.startsWith(target + '/'));
      if (!found) plugin_root_unshipped.push({ file, line, target });
    }
  }
  const rules_sync_unshipped = rulesShipped ? [] : [...files]
    .filter(([file, { data }]) => /\.(?:md|sh)$/.test(file) && data.includes('syncBootstrapRules(')).map(([file]) => file);
  // Relative README links still pointing at a file the output lacks after the
  // mirror rewrite above (a target missing in the repo too): a dead link.
  const readme_unshipped_links = [...new Set([...(files.get('README.md')?.data.toString() ?? '')
    .matchAll(README_LINK)].map((m) => m[1]))].filter((target) => !files.has(target)).sort();
  const smokeResult = smoke ? smokeHooks(repoRoot, outDir) : {};
  return {
    reference_split_violations, dynamic_unresolved, dynamic_targets: dynamic.filter(s => !s.reason), ...smokeResult,
    ok: !reference_split_violations.length && !smokeResult.smoke_regressions && !smokeResult.smoke_grants?.length && !smokeResult.smoke_deny_gaps?.length &&
      !dynamic_unresolved.some(s => s.hook) && measured.total_files <= MAX_FILES && !measured.over_256_kib.length &&
      !reference_violations.length && !bare_imports.length && !hook_grant_violations.length &&
      !mcp_closure.credential_env_reads && !credential_env.length && !directory_refusals.length && !output_rewrite_misses.length && !notice.missing.length &&
      !readme_unshipped_links.length && !rules_sync_unshipped.length && !plugin_root_unshipped.length,
    hook_grant_violations, mcp_closure, credential_env, directory_refusals, output_rewrites, output_rewrite_misses, rules_sync_unshipped,
    plugin_root_unshipped,
    notice_packages: notice.packages.map(({ name, version, license }) => `${name}@${version} (${license})`),
    notice_missing: notice.missing,
    readme_unshipped_links, readme_rewritten_links, readme_policy_error,
    bare_imports, backtick_rewrites: { relative: backticks.relative, rooted: backticks.rooted, skill_root: backticks.skill_root },
    backtick_merged_mentions: backticks.remaining, fenced_merged_mentions: backticks.fenced,
    max_files: MAX_FILES, files_over_limit: Math.max(0, measured.total_files - MAX_FILES),
    ...measured, reference_violations, asset_classes: classes, additional_asset_sites: additional,
    excluded_assets: [...targets].filter((f) => forbidden.test(f)), edition_excluded: [...editionExcluded],
    relocated_source_urls: [...relocations.values()], baseline: baseline ?? measured, private_chunks, shared_chunks,
  };
}
