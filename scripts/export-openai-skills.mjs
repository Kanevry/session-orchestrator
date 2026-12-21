#!/usr/bin/env node
/**
 * export-openai-skills.mjs — build or check the OpenAI skills-only package (#1931)
 * or, with --target claude, the Claude directory edition (#2285), or with
 * --target agent-plugin the vendor-neutral Agent Plugins 1.0.0 package (#2421),
 * or with --target agy-workflow the full edition reshaped for Antigravity (#2425).
 *
 * Data on stdout, diagnostics on stderr. Exit 0 ok, 1 violations or bad
 * arguments, 2 system error. Rationale and skill selection:
 * docs/distribution/openai-skills-only.md, docs/distribution/claude-directory-edition.md.
 */

import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { isMainModule } from './lib/is-main-module.mjs';
import {
  AGENT_PLUGIN_OUT_DIR,
  DEFAULT_OUT_DIR,
  DEFAULT_REPO_ROOT,
  ExportRefusedError,
  PLUGIN_NAME,
  assertReplaceableZip,
  assertSafeOutDir,
  buildPackage,
  collectPackageFiles,
  claudeNameProblem,
  claudeRepoProblem,
  displayNameProblem,
  TARGETS,
  selectSkills,
  validatePackage,
} from './lib/openai-skills/package.mjs';
import { writeZip } from './lib/openai-skills/zip.mjs';

const CLAUDE_OUT_DIR = join('.orchestrator', 'tmp', 'claude-edition');
// agy-workflow lives in its own module (loaded lazily, like claude-full); the
// package targets list stays the one package.mjs validates against.
const ALL_TARGETS = [...TARGETS, 'agy-workflow'];

const HELP = `Usage: node scripts/export-openai-skills.mjs [--target openai|claude|claude-full|agent-plugin|agy-workflow] [--census [--bundle-probe [<dir>]]] [--name <name>] [--repo <owner>/<name>] [--display-name <text>] [--with-mcp] [--out <dir>] [--zip] [--check [<path>] [--match-source]] [--json]

Builds the skills-only package for the OpenAI plugin directory (ChatGPT, Codex):
one plugin root "${PLUGIN_NAME}/" with an Agent Plugins 1.0.0 plugin.json and the
allowlisted skills (scripts/lib/openai-skills/allowlist.json). No hooks, no MCP
configuration, no scripts.

With --with-mcp, plugin.json and mcp.json use Agent Plugins 1.1.0. The package
declares the read-only documentation server (server/mcp/) with OpenAI auth
type "none" and includes review cases and release notes. Use the same flag
for --check. These commands do not upload, submit or publish the package.
See docs/distribution/openai-remote-mcp.md.

With --target claude it builds the Claude directory edition instead: a Claude
Code plugin root "<name>/" with .claude-plugin/plugin.json, a root .mcp.json that
declares the same remote server once (type "http"), README.md, LICENSE, the icon
and the same skills. No hooks, no scripts, no bin/, no package.json or lockfile
(docs/distribution/claude-directory-edition.md). Its default --out is
<repo>/${CLAUDE_OUT_DIR}. A check needs the same --target, --name, --repo
and --display-name.

With --target agent-plugin it builds the vendor-neutral Agent Plugins 1.0.0
package: plugin.json without any vendor "extensions", the root mcp.json with the
same remote server, the same skills, and a root mcp_config.json that declares
that server once more for Antigravity (which reads mcp.json only behind a flag).
No icon, no hooks, no scripts. MCP is always on; --with-mcp and --repo are
refused. Its default --out is <repo>/${AGENT_PLUGIN_OUT_DIR}. A check needs the
same --target.

With --target agy-workflow it builds the claude-full edition and reshapes it
for Antigravity (agy): the root plugin.json, mcp.json and mcp_config.json of
agent-plugin, agent tools as YAML lists, SKILL.md bodies above 24000 bytes
split into continued-<n>.md files, trigger: manual on the rule files directly
under rules/, commands as skills, and no hooks/hooks.json. Directory output
only; --repo is passed through. Its default --out is
<repo>/.orchestrator/tmp/agy-workflow; <out>/${PLUGIN_NAME} is only replaced
when it is an earlier agy-workflow export.

Options:
  --target <t>     openai (default), claude, claude-full (full directory, default
                   .orchestrator/tmp/claude-full), agent-plugin, or agy-workflow
  --smoke          Compare full-edition hook commands with source hooks
  --census         Measure claude-full and print JSON to stdout
  --bundle-probe [<dir>]
                   With --census, measure bundled entries in an empty output
                   directory (default: <repo>/.orchestrator/tmp/claude-full-probe)
  --name <name>    Plugin name of the claude edition (default ${PLUGIN_NAME});
                   kebab-case, at most 64 characters, no reserved name
  --repo <o>/<n>   GitHub repository the claude, claude-full or agy-workflow edition is published
                   in; sets repository and supportUrl, adds
                   .claude-plugin/marketplace.json (named after the repository)
                   and the README install lines (claude-full replaces the public
                   mirror's install lines; the plugin name stays)
  --display-name <text>
                   Shown name of the claude edition (plugin.json, README heading),
                   at most 64 characters
  --with-mcp       Build or check the variant with the remote documentation server
                   (openai only; claude and agent-plugin always carry it)
  --out <dir>      Output directory, relative to the working directory
                   (default: <repo>/${DEFAULT_OUT_DIR}, gitignored). Refused
                   when it equals or contains the repo or your home directory.
                   An existing <out>/${PLUGIN_NAME} or .zip is only replaced
                   when it is an earlier export.
  --zip            Also write <out>/${PLUGIN_NAME}.zip (deterministic, one root);
                   without --zip a stale zip of an earlier export is removed
  --check [path]   Validate a build directory or .zip instead of building
                   (default: <out>/${PLUGIN_NAME}); lists every violation
  --match-source   With --check for OpenAI, also require the same files and
                   contents as a fresh export from this source tree
  --json           Machine-readable output on stdout
  -h, --help       Show this help

Exit codes: 0 ok, 1 violations or bad arguments, 2 system error.`;

/**
 * @param {string[]} argv
 * @param {{ repoRoot?: string }} [options]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, { repoRoot = DEFAULT_REPO_ROOT } = {}) {
  let args;
  try {
    const probeArg = argv.indexOf('--bundle-probe');
    if (probeArg !== -1 && (argv[probeArg + 1] === undefined || argv[probeArg + 1].startsWith('-'))) {
      argv = [...argv];
      argv[probeArg] = '--bundle-probe=';
    }
    args = parseArgs({
      args: argv,
      options: {
        out: { type: 'string' },
        zip: { type: 'boolean', default: false },
        'with-mcp': { type: 'boolean', default: false },
        target: { type: 'string', default: 'openai' },
        smoke: { type: 'boolean', default: false },
        census: { type: 'boolean', default: false },
        'bundle-probe': { type: 'string' },
        name: { type: 'string' },
        repo: { type: 'string' },
        'display-name': { type: 'string' },
        check: { type: 'boolean', default: false },
        'match-source': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    process.stderr.write(`export-openai-skills: ${err.message}\n${HELP}\n`);
    return 1;
  }
  const { values, positionals } = args;
  if (values.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const target = values.target;
  const probeDir = values['bundle-probe'];
  if (probeDir !== undefined && !values.census) {
    process.stderr.write('export-openai-skills: --bundle-probe requires --census\n');
    return 1;
  }
  if (positionals.length > (values.check ? 1 : 0)) {
    process.stderr.write(`export-openai-skills: unexpected argument(s): ${positionals.join(' ')}\n`);
    return 1;
  }
  if (values['match-source'] && (!values.check || target !== 'openai')) {
    process.stderr.write('export-openai-skills: --match-source requires --check and the openai target\n');
    return 1;
  }
  if (values['match-source'] && positionals[0] === '') {
    process.stderr.write('export-openai-skills: empty --check path (omit the path to check the default directory)\n');
    return 1;
  }
  if (values.check && values.zip) {
    process.stderr.write('export-openai-skills: --check and --zip are mutually exclusive\n');
    return 1;
  }

  if (!ALL_TARGETS.includes(target)) {
    process.stderr.write(`export-openai-skills: --target must be one of ${ALL_TARGETS.join(', ')}\n`);
    return 1;
  }
  if (values.smoke && (target !== 'claude-full' || values.census)) {
    process.stderr.write('export-openai-skills: --smoke requires a claude-full build\n');
    return 1;
  }
  if (values.census) {
    if (target !== 'claude-full') {
      process.stderr.write('export-openai-skills: --census applies to --target claude-full only\n');
      return 1;
    }
    try {
      const { censusClaudeFull } = await import('./lib/openai-skills/claude-full-census.mjs');
      const census = censusClaudeFull(repoRoot);
      if (probeDir !== undefined) {
        const { bundleClaudeFull, CLAUDE_FULL_PROBE_DIR } = await import('./lib/openai-skills/claude-full-bundle.mjs');
        census.bundle_probe = await bundleClaudeFull({
          repoRoot,
          outDir: probeDir ? resolve(probeDir) : resolve(repoRoot, CLAUDE_FULL_PROBE_DIR),
          census,
        });
      }
      process.stdout.write(`${JSON.stringify(census, null, 2)}\n`);
      return 0;
    } catch (err) {
      process.stderr.write(`export-openai-skills: ${err.stack ?? err}\n`);
      return 2;
    }
  }
  // The full edition keeps the plugin's manifest name; only --repo applies to it.
  for (const option of ['name', 'display-name']) {
    if (target !== 'claude' && values[option] !== undefined) {
      process.stderr.write(`export-openai-skills: --${option} applies to --target claude only\n`);
      return 1;
    }
  }
  if ((target === 'openai' || target === 'agent-plugin') && values.repo !== undefined) {
    process.stderr.write('export-openai-skills: --repo applies to --target claude, claude-full and agy-workflow only\n');
    return 1;
  }
  // Checked before anything is built or written.
  const repoProblem = values.repo === undefined ? null : claudeRepoProblem(values.repo);
  if (repoProblem) {
    process.stderr.write(`export-openai-skills: ${repoProblem}\n`);
    return 1;
  }
  if (target === 'claude' && values['with-mcp']) {
    process.stderr.write('export-openai-skills: --with-mcp applies to --target openai only; the claude edition always declares the remote server\n');
    return 1;
  }
  if (target === 'agent-plugin' && values['with-mcp']) {
    process.stderr.write('export-openai-skills: --with-mcp applies to --target openai only; the agent-plugin package always declares the remote server\n');
    return 1;
  }
  if (target === 'agy-workflow') {
    if (values.check || values.zip || values['with-mcp']) {
      process.stderr.write('export-openai-skills: agy-workflow supports directory output only (no --check, --zip or --with-mcp)\n');
      return 1;
    }
    try {
      const { buildAgyWorkflow, AGY_WORKFLOW_OUT_DIR } = await import('./lib/openai-skills/agy-workflow.mjs');
      const outDir = values.out === undefined ? resolve(repoRoot, AGY_WORKFLOW_OUT_DIR) : resolve(values.out);
      const result = await buildAgyWorkflow(repoRoot, outDir, { repo: values.repo });
      process.stdout.write(values.json ? JSON.stringify(result, null, 2) + '\n' :
        `${result.ok ? 'ok' : 'violations'}: ${result.root} (${result.total_files} files)\n`);
      return result.ok ? 0 : 1;
    } catch (err) {
      process.stderr.write(`export-openai-skills: ${err.message}\n`);
      return err instanceof ExportRefusedError ? 1 : 2;
    }
  }
  // BV-004: hook output and token placeholders follow in wave 3 of #2299.
  if (target === 'claude-full') {
    if (values.check || values.zip || values['with-mcp']) {
      process.stderr.write('export-openai-skills: claude-full supports directory output only\n');
      return 1;
    }
    try {
      const { buildClaudeFull } = await import('./lib/openai-skills/claude-full.mjs');
      const outDir = values.out === undefined ? resolve(repoRoot, '.orchestrator/tmp/claude-full') : resolve(values.out);
      const result = await buildClaudeFull(repoRoot, outDir, { smoke: values.smoke, repo: values.repo });
      if (result.files_over_limit > 0) {
        process.stderr.write(`claude-full: ${result.total_files} files exceed the ${result.max_files}-file limit by ${result.files_over_limit}.\n`);
      }
      process.stdout.write(values.json ? JSON.stringify(result, null, 2) + '\n' :
        `${result.ok ? 'ok' : 'violations'}: ${outDir} (${result.total_files} files)\n`);
      return result.ok ? 0 : 1;
    } catch (err) {
      process.stderr.write(`export-openai-skills: ${err.message}\n`);
      return err instanceof ExportRefusedError ? 1 : 2;
    }
  }
  const name = values.name ?? PLUGIN_NAME;
  const { repo, 'display-name': displayName } = values;
  // Checked before the name becomes a directory name.
  const problem =
    (target === 'claude' ? claudeNameProblem(name) : null) ??
    (displayName === undefined ? null : displayNameProblem(displayName));
  if (problem) {
    process.stderr.write(`export-openai-skills: ${problem}\n`);
    return 1;
  }

  // Like --check's path, an explicit --out is relative to the caller's cwd.
  const mcp = values['with-mcp'] || target === 'agent-plugin';
  const opts = { mcp, target, name, repo, displayName };
  const defaultOut = target === 'claude' ? CLAUDE_OUT_DIR : target === 'agent-plugin' ? AGENT_PLUGIN_OUT_DIR : DEFAULT_OUT_DIR;
  const outDir = values.out === undefined ? resolve(DEFAULT_REPO_ROOT, defaultOut) : resolve(values.out);

  try {
    if (values.check) {
      const checkPath = positionals[0] ? resolve(positionals[0]) : join(outDir, name);
      if (!existsSync(checkPath)) {
        process.stderr.write(`export-openai-skills: nothing to check at ${checkPath}\n`);
        return 1;
      }
      const expectedFiles = values['match-source'] ? collectPackageFiles({ repoRoot, ...opts }) : undefined;
      const violations = await validatePackage(checkPath, { ...opts, expectedFiles });
      if (values.json) {
        process.stdout.write(`${JSON.stringify({ ok: violations.length === 0, target: checkPath, violations }, null, 2)}\n`);
      } else if (violations.length === 0) {
        process.stdout.write(`ok: ${checkPath} — 0 violations\n`);
      } else {
        for (const v of violations) process.stdout.write(`${v.code}\t${v.path}\t${v.message}\n`);
        process.stderr.write(`export-openai-skills: ${violations.length} violation(s) in ${checkPath}\n`);
      }
      return violations.length === 0 ? 0 : 1;
    }

    const skills = selectSkills();
    assertSafeOutDir(outDir);
    const zipTarget = join(outDir, `${name}.zip`);
    // Checked before building, so a refusal leaves nothing half-written.
    const zipExists = assertReplaceableZip(zipTarget, opts);
    mkdirSync(outDir, { recursive: true });
    const { root, files } = buildPackage({ outDir, skills, ...opts });
    let zipPath = null;
    if (values.zip) {
      zipPath = zipTarget;
      writeFileSync(zipPath, writeZip(files.map((f) => ({ path: `${name}/${f.path}`, data: f.data }))));
    } else if (zipExists) {
      // A zip from an earlier build would no longer match the directory.
      unlinkSync(zipTarget);
    }
    // A build is only reported as ok after it passed its own check.
    const violations = await validatePackage(zipPath ?? root, { skills, ...opts });
    const result = { ok: violations.length === 0, root, zip: zipPath, mcp: mcp || target === 'claude', ...(target === 'claude' ? { target, name, ...(repo ? { repo } : {}), ...(displayName ? { displayName } : {}) } : {}), ...(target === 'agent-plugin' ? { target } : {}), skills, files: files.map((f) => f.path), violations };
    if (values.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`built ${root} (${files.length} files, skills: ${skills.join(', ')})\n`);
      if (zipPath) process.stdout.write(`zip ${zipPath}\n`);
      for (const v of violations) process.stdout.write(`${v.code}\t${v.path}\t${v.message}\n`);
    }
    return violations.length === 0 ? 0 : 1;
  } catch (err) {
    if (err instanceof ExportRefusedError) {
      process.stderr.write(`export-openai-skills: ${err.message}\n`);
      return 1;
    }
    process.stderr.write(`export-openai-skills: ${err.stack ?? err}\n`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
