#!/usr/bin/env node
/**
 * Check the evidence for public claims (#2473).
 * Usage: node scripts/lib/validate/check-public-claims.mjs [<plugin-root>]
 * Exit 1 on any FAIL. ABSENT counts towards neither total in validate-plugin.
 */
import { existsSync, globSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../is-main-module.mjs';

const pass = (detail) => ({ state: 'PASS', detail });
const fail = (detail) => ({ state: 'FAIL', detail });
const absent = (surface) => ({ state: 'ABSENT', detail: `${surface} unavailable` });

/** @param {{ pluginRoot: string }} opts */
export function inspectPublicClaims({ pluginRoot }) {
  const file = (rel) => path.join(pluginRoot, rel);
  const exists = (rel) => existsSync(file(rel));
  const read = (rel) => readFileSync(file(rel), 'utf8');
  const json = (rel) => JSON.parse(read(rel));

  // The original multi-file searches need one matching line across the group.
  // In particular, /go can live in either commands/ or skills/.
  function match(pattern, ...files) {
    for (const rel of files) {
      if (!exists(rel)) continue;
      const lines = read(rel).split(/\r?\n/);
      const index = lines.findIndex((line) => pattern.test(line));
      if (index >= 0) return pass(`${rel}:${index + 1} ${lines[index].trim()}`);
    }
    return fail(`missing ${pattern} in ${files.join(', ')}`);
  }

  function requireFiles(...files) {
    for (const rel of files) {
      if (!statSync(file(rel), { throwIfNoEntry: false })?.isFile()) return fail(`missing file ${rel}`);
    }
    return pass(files.join(', '));
  }

  // Only article content counts as evidence. Some exports omit the entire site.
  const trust = 'site/trust/index.html';
  const onTrustPage = (verify) => () => {
    if (!exists(trust)) return absent(trust);
    const body = read(trust).replace(/<!--[\s\S]*?-->/g, '').match(/<main\b[^>]*>([\s\S]*?)<\/main>/)?.[1];
    if (!body) return fail(`missing main in ${trust}`);
    const text = body.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
    return verify({ body, text });
  };

  const claims = [
    {
      id: 'C1', claim: 'MIT license (LICENSE + package.json)',
      check() {
        if (json('package.json').license !== 'MIT') return fail('expected MIT in package.json license');
        return match(/MIT License/, 'LICENSE');
      },
    },
    {
      id: 'C2', claim: 'four harnesses: claude/codex/cursor manifests + pi package entry',
      check() {
        if (!json('package.json').pi) return fail('missing package.json pi entry');
        const manifests = requireFiles('.claude-plugin/plugin.json', '.codex-plugin/plugin.json', '.cursor-plugin/plugin.json');
        if (manifests.state === 'FAIL') return manifests;
        if (!exists('pi/')) return absent('pi/');
        return requireFiles('pi/extensions/session-orchestrator.ts');
      },
    },
    {
      id: 'C3', claim: 'commands /session /go /close exist',
      check: () => requireFiles('commands/session.md', 'skills/go/SKILL.md', 'skills/close/SKILL.md'),
    },
    {
      id: 'C4', claim: 'tests run between rounds (test-command in quality gate)',
      check: () => match(/test-command/, 'scripts/lib/quality-gate.mjs', 'skills/quality-gates/SKILL.md'),
    },
    {
      id: 'C5', claim: 'notes written into the repo (STATE.md writer)',
      check: () => match(/^ {2}writeStateMd,|export (async )?function writeStateMd/, 'scripts/lib/state-md.mjs',
        ...globSync('scripts/lib/state-md/*.mjs', { cwd: pluginRoot }).sort()),
    },
    {
      id: 'C6', claim: 'plan agreed before execution (/go after plan)',
      check: () => match(/has approved the session plan/, 'commands/go.md', 'skills/go/SKILL.md'),
    },
    {
      id: 'C7', claim: 'on-by-default network: exactly two paths named in SECURITY.md',
      check: () => match(/two connections are on by default/, 'SECURITY.md'),
    },
    {
      id: 'C7b', claim: 'security pulse sends lockfile package names to OSV (must be disclosed)',
      check: () => match(/filtered out\) to OSV/, 'SECURITY.md'),
    },
    {
      id: 'C8', claim: 'telemetry only after consent',
      check: () => match(/consent/i, 'docs/telemetry.md'),
    },
    {
      id: 'C9', claim: 'install line marketplace name kanevry',
      check() {
        if (json('.claude-plugin/marketplace.json').name !== 'kanevry') return fail('expected marketplace name kanevry');
        return match(/session-orchestrator@kanevry/, 'README.md');
      },
    },
    // C10 (site numbers match the repo) is deliberately NOT here: validate-plugin
    // runs in every vitest globalSetup, and every MR that adds a test file would
    // turn it red, while the numbers are refreshed by `site-numbers.mjs --write`
    // in the release flow (release.mjs --set-version). Ceiling: between releases
    // the site may trail the repo. Revisit if the site has to be exact per merge.
    {
      id: 'C11', claim: 'npm provenance on publish (Route B)',
      check() {
        const evidence = match(/provenance/, '.github/workflows/publish.yml', 'package.json');
        return evidence.state === 'FAIL' && !exists('.github/') ? absent('.github/') : evidence;
      },
    },
    {
      id: 'C12', claim: 'SECURITY.md promise 48h / 7 days (still stated)',
      check: () => match(/48 hours/, 'SECURITY.md'),
    },
    {
      id: 'C13', claim: 'trust and README use the same canonical data disclosure',
      check: onTrustPage(({ body }) => {
        // flow.en describes the commands. Until the policy has a data disclosure,
        // use the messaging decision or its public copy in exports without docs/prd/.
        const decision = 'docs/prd/2026-12-14-roter-faden-aussenwirkung.md';
        const line = body.match(/<p class="lede">([^<]+)<\/p>/)?.[1];
        const canon = json('.orchestrator/policy/messaging.json').canon;
        const expected = canon.dataFlow?.en ?? (exists(decision)
          ? read(decision).match(/^\| Datenflusszeile \| ([^|]+) \|/m)?.[1]
          : read('site/llms-full.txt').match(/Does it send data anywhere\? (.+?) In detail:/)?.[1]);
        if (!expected || line !== expected) return fail(`${trust} differs from the canonical data disclosure`);
        if (!read('README.md').split(/\r?\n/).includes(line)) return fail('README.md data disclosure differs');
        return pass(line);
      }),
    },
    {
      id: 'C14', claim: 'trust matches the reporting link and response goal in SECURITY.md',
      check: onTrustPage(({ body }) => {
        const policy = read('SECURITY.md');
        const goal = policy.match(/^\*\*Response time:\*\* (.+)$/m)?.[1];
        if (!goal || body.match(/<q>([^<]+)<\/q>/)?.[1] !== goal) return fail('response time differs from SECURITY.md');
        const url = policy.match(/\[open a private report\]\(([^)]+)\)/)?.[1];
        if (!url || !body.includes(`href="${url}"`)) return fail('private report link differs from SECURITY.md');
        return pass(goal);
      }),
    },
    {
      id: 'C15', claim: 'trust describes every Claude Code hook event exactly once',
      check: onTrustPage(({ body }) => {
        const registered = Object.keys(json('hooks/hooks.json').hooks).sort();
        const listed = [...body.matchAll(/<th scope="row"><code>([^<]+)<\/code><\/th>/g)].map((m) => m[1]).sort();
        if (!listed.length || listed.length !== registered.length || listed.some((name, i) => name !== registered[i])) {
          return fail(`events on page: ${listed.join(', ')} vs hooks/hooks.json: ${registered.join(', ')}`);
        }
        return pass(registered.join(', '));
      }),
    },
    {
      id: 'C16', claim: 'trust identifies the two checks and their opt-outs',
      check: onTrustPage(({ body, text }) => {
        const policy = read('SECURITY.md').replace(/\s+/g, ' ');
        const switches = [
          ['update', 'SO_DISABLE_UPDATE_CHECK=1', read('docs/install.md')],
          ['security', 'SO_SECURITY_PULSE_REFRESH=off', policy],
        ];
        for (const [label, setting, source] of switches) {
          if (!policy.includes(setting.split('=')[0]) || !source.includes(setting)) return fail(`undocumented switch: ${setting}`);
          if (!text.includes(`Turn off the ${label} check with ${setting}.`)) return fail(`expected ${setting} for the ${label} check`);
        }
        for (const flag of ['DO_NOT_TRACK', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) {
          if (!body.includes(`<code>${flag}=1</code>`) || !policy.includes(flag)) return fail(`missing shared flag ${flag}`);
        }
        if (!text.includes('filters out private packages before sending package names and versions to OSV')) {
          return fail('missing OSV disclosure or private package exclusion');
        }
        for (const fact of ['public npm registry', '24 hours per repository', 'release index', 'CISA KEV feed', 'open private vulnerability reports']) {
          if (!text.includes(fact) || !policy.includes(fact)) return fail(`expected "${fact}" on ${trust} and in SECURITY.md`);
        }
        return pass('SECURITY.md, docs/install.md');
      }),
    },
    {
      id: 'C17', claim: 'trust names a release published with provenance and the workflow signature check',
      check: onTrustPage(({ body }) => {
        const version = read('CHANGELOG.md').match(/Release (\d+\.\d+\.\d+) went out this way with provenance/)?.[1];
        if (!version || !body.includes(`https://www.npmjs.com/package/session-orchestrator/v/${version}">version ${version}</a> with npm provenance`)) {
          return fail('provenance version differs from CHANGELOG.md');
        }
        if (!body.includes('<code>npm audit signatures</code>')) return fail(`missing npm audit signatures on ${trust}`);
        if (!exists('.github/')) return absent('.github/');
        const workflow = '.github/workflows/publish.yml';
        const signatures = match(/^\s*run: npm audit signatures\s*$/, workflow);
        if (signatures.state === 'FAIL') return signatures;
        return match(/^\s*npm publish --provenance --access public\s*$/, workflow);
      }),
    },
    {
      id: 'C18', claim: 'trust names the sole maintainer and the versioning policy',
      check: onTrustPage(({ text }) => {
        const { author } = json('.orchestrator/policy/messaging.json').canon;
        if (!text.includes(`${author} is the sole maintainer.`) || !read('site/llms-full.txt').includes(`Maintained by one person, ${author},`)) {
          return fail('maintainer differs from messaging.json or site/llms-full.txt');
        }
        if (!text.includes('follows semantic versioning')) return fail(`missing semantic versioning on ${trust}`);
        return match(/adheres to \[Semantic Versioning\]/, 'CHANGELOG.md');
      }),
    },
    {
      id: 'C19', claim: 'trust describes the local runtime and limits of the hooks',
      check: onTrustPage(({ text }) => {
        const policy = read('SECURITY.md');
        const node = policy.match(/requires Node (\d+)\+/)?.[1];
        if (!node || !text.includes(`Node.js ${node} or later`)) return fail('Node requirement differs from SECURITY.md');
        if (!text.includes('help catch accidents') || !text.includes('cannot isolate an agent')) return fail('missing hook limits');
        return match(/accident guards for a cooperating agent/, 'SECURITY.md');
      }),
    },
    {
      id: 'C20', claim: 'trust gives documented configuration, hook and removal instructions',
      check: onTrustPage(({ body }) => {
        const config = 'docs/session-config-reference.md';
        const install = 'docs/install.md';
        for (const [source, terms] of [
          [config, ['## Session Config', 'CLAUDE.md', 'AGENTS.md', 'SO_HOOK_PROFILE=off']],
          [install, ['/plugin', 'codex plugin remove']],
        ]) {
          const doc = read(source);
          for (const term of terms) {
            if (!body.includes(`<code>${term}</code>`) || !doc.includes(term)) return fail(`expected ${term} on ${trust} and in ${source}`);
          }
        }
        return pass(`${config}, ${install}`);
      }),
    },
  ];

  const results = claims.map(({ id, claim, check }) => {
    try {
      return { id, claim, ...check() };
    } catch (error) {
      return { id, claim, ...fail(error.message) };
    }
  });
  const passed = results.filter((r) => r.state === 'PASS').length;
  const failed = results.filter((r) => r.state === 'FAIL').length;
  return { ok: failed === 0, results, passed, failed };
}

/** @param {string} pluginRoot */
export function runCheckPublicClaims(pluginRoot) {
  console.log('--- Check: public claims against repository evidence (#2473) ---');
  const report = inspectPublicClaims({ pluginRoot });
  for (const { id, claim, state, detail } of report.results) {
    const excerpt = detail.split(/\r?\n/, 1)[0].slice(0, 120);
    console.log(`  ${state}: ${id} ${claim} :: ${excerpt}`);
  }
  console.log('');
  console.log(`Results: ${report.passed} passed, ${report.failed} failed`);
  return report.ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = runCheckPublicClaims(path.resolve(process.argv[2] || process.cwd()));
}
