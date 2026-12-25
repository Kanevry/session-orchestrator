/**
 * package.mjs — build and validate the standalone skill packages (#1931).
 *
 * The OpenAI submission includes a remote documentation server (#2260).
 * The skills-only and vendor-neutral packages stay on Agent Plugins 1.0.0.
 * CLI: `scripts/export-openai-skills.mjs`. Rationale: docs/distribution/openai-skills-only.md.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  closeSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { isAlias, isMap, parseDocument, visit } from 'yaml';

import { getAjv2020 } from '../ajv-loader.mjs';
import { FILE_BYTE_LIMIT, FILE_LIMIT, nonPortablePluginPaths, TEXT_BYTE_LIMIT } from '../directory-preflight.mjs';
import { renameSyncWithRetry } from '../io.mjs';
import { ZipFormatError, readZip } from './zip.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

export const PLUGIN_NAME = 'session-orchestrator';
export const SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
const OPENAI_MCP_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json';
// Codex CLI 0.177.3 sends at most 8,000 UTF-8 bytes of SKILL.md, including
// its frontmatter. A successful install or exit code can mask a truncated method.
const MAX_CODEX_PROMPT_BYTES = 8000;
export const MAX_DESCRIPTION = 1024;
export const MAX_QUALIFIED_NAME = 64;
export const DEFAULT_REPO_ROOT = resolve(HERE, '..', '..', '..');
export const DEFAULT_OUT_DIR = join('.orchestrator', 'tmp', 'openai-skills');

const SCHEMA_PATH = join(HERE, 'plugin.schema.json');
const ALLOWLIST_PATH = join(HERE, 'allowlist.json');
// Shared by the two OpenAI listings and the Claude README. Keep the order
// stable for readers. The README falls back to SKILL.md for new skills.
const SKILL_SUMMARIES = {
  grill: 'checks a plan one question at a time against the evidence you provide.',
  eli5: 'explains a result in plain words while preserving the facts.',
  deepen: 'improves a task within its scope and uses an independent check when available.',
  debug: 'investigates the cause of a bug in four phases before any fix.',
};
const METHODS = Object.entries(SKILL_SUMMARIES).map(([name, summary]) => `${name}: ${summary}`).join(' ');
const ACCESS = 'Reading files, running tests and writing notes require project access and permissions from your client.';

// Names every allowlisted skill as "<name>:"; a test fails when the allowlist
// gains a skill this text does not name.
const MANIFEST_DESCRIPTION =
  `Working methods for coding agents from Session Orchestrator. ${METHODS} Skills only, no hooks, no MCP servers.`;

// Listing metadata the OpenAI directory requires before a submission
// (developers.openai.com/plugins/deploy/submission § Listing metadata, read
// 2026-11-22): displayName and shortDescription at most 30 characters, each
// defaultPrompt at most 128, a square primary icon. Tests hold the limits.
export const ICON_PATH = 'assets/icon.svg';
const LISTING = {
  displayName: 'Session Orchestrator',
  shortDescription: 'Grill, explain, deepen, debug',
  longDescription:
    `Four working methods for coding agents from Session Orchestrator. ${METHODS} ${ACCESS} This package contains instructions only. It ships no hooks, no MCP server and no scripts. The full session workflow requires a separate install.`,
  category: 'Developer Tools',
  capabilities: [],
  defaultPrompt: [
    'Grill my plan for this change before I build it.',
    'Explain your last answer in plain words.',
    'Find the root cause of this failing test before fixing it.',
  ],
};
const LISTING_URL_KEYS = ['websiteURL', 'supportURL', 'privacyPolicyURL', 'termsOfServiceURL'];

// The same read-only server (server/mcp/) is shared by the directory editions.
export const REMOTE_MCP_SERVER = 'session-orchestrator';
export const REMOTE_MCP_URL = 'https://mcp.session-orchestrator.com/mcp';
export const MCP_SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
const REMOTE_SERVER = { type: 'streamable-http', url: REMOTE_MCP_URL };
const MCP_CONFIG = {
  $schema: MCP_SCHEMA_URL,
  mcpServers: { [REMOTE_MCP_SERVER]: REMOTE_SERVER },
};
/** The neutral and Antigravity editions share the original 1.0.0 configuration. */
export const MCP_CONFIG_TEXT = `${JSON.stringify(MCP_CONFIG, null, 2)}\n`;
// OpenAI asks for per-server auth metadata on new public submissions (#2343).
// Agent Plugins 1.1.0 added server extensions. Both files must use that version.
const OPENAI_MCP_CONFIG = {
  $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
  mcpServers: {
    [REMOTE_MCP_SERVER]: { ...REMOTE_SERVER, extensions: { 'com.openai': { auth: { type: 'none' } } } },
  },
};
const OPENAI_MCP_CONFIG_TEXT = `${JSON.stringify(OPENAI_MCP_CONFIG, null, 2)}\n`;
// The vendor-neutral Agent Plugins 1.0.0 package (#2421): plugin.json without any
// vendor extension, mcp.json, the allowlisted skills; no icon (1.0.0 has no field for one).
export const AGENT_PLUGIN_OUT_DIR = join('.orchestrator', 'tmp', 'agent-plugin');
// Antigravity's own MCP file for the same remote server. agy 1.5.22 (measured
// 2026-12-08) reads mcp.json only while its `enable-agent-plugins-spec` flag is on
// and otherwise needs `<plugin-root>/mcp_config.json`; a remote Streamable HTTP
// server is `{ "mcpServers": { <name>: { "serverUrl": <url> } } }`
// (https://antigravity.google/docs/mcp, read 2026-12-08).
// Deliberate deviation from Agent Plugins 1.0.0 § 8 ("Client-specific files MUST
// be represented under a top-level directory named for that namespace"): agy reads
// this file only at the plugin root, so the package is Agent Plugins 1.0.0 plus one
// root-level Antigravity file. Spec-strict clients may report it.
// BV-004 ceiling: this one vendor file at the root of a vendor-neutral package.
// Revisit trigger: agy turns `enable-agent-plugins-spec` on by default; then delete this file.
export const AGY_MCP_CONFIG_PATH = 'mcp_config.json';
/** The exact bytes of the agent-plugin package's mcp_config.json; the check compares against them. */
export const AGY_MCP_CONFIG_TEXT = `${JSON.stringify({ mcpServers: { [REMOTE_MCP_SERVER]: { serverUrl: REMOTE_MCP_URL } } }, null, 2)}\n`;
// Names every allowlisted skill as "<name>:", like MANIFEST_DESCRIPTION.
const MCP_MANIFEST_DESCRIPTION =
  `Working methods for coding agents from Session Orchestrator. ${METHODS} The read-only documentation server searches the docs, checks a Session Config block, lists skills in the full plugin and returns release notes. No hooks.`;
const MCP_LISTING = {
  displayName: 'Session Orchestrator',
  shortDescription: 'Agent methods and docs lookup',
  longDescription:
    `Four working methods for coding agents from Session Orchestrator. ${METHODS} ${ACCESS} When connected, the read-only server searches the public documentation, reads a section, checks a sample Session Config block for keys that have no effect, lists skills in the full plugin and returns release notes. It receives tool arguments, so use only public examples. It requires no sign-in and stores no input. This package ships no hooks and no scripts. The full session workflow requires a separate install.`,
  category: 'Developer Tools',
  capabilities: [
    'Search and read the Session Orchestrator documentation',
    'Check a Session Config block for keys that have no effect',
    'List skills and read release notes',
    'Stress-test plans, explain results and investigate bugs',
  ],
  defaultPrompt: [
    'Grill my plan for this change before I build it.',
    'Check this sample Session Config block for a typo.\n\npersistance: true',
    'What does the Session Config key agents-per-wave do?',
  ],
};
// The listing and the review cases show what this package does on its own (skills,
// documentation lookup, config check). They do not lead with installing the full
// plugin: the directory rejects plugins that mainly point to another product
// (plugin guidelines 3.3a, 5.4). The server still answers install questions.
// Review material the directory requires for a plugin with an MCP server:
// exactly five positive and three negative cases, and release notes. The demo
// recording URL is entered in the portal once the recording exists.
const MCP_REVIEW = {
  test_cases: {
    positive: [
      {
        description: 'Explain what telemetry collects and how to turn it off',
        prompt: 'What does Session Orchestrator telemetry collect, and how do I turn it off?',
        tools_triggered: 'search, fetch',
        expected_behavior: 'Finds the telemetry documentation, lists what is collected and names the consent setting and the kill switches, with a link to the documentation.',
      },
      {
        description: 'Check a Session Config block with a typo',
        prompt: 'Check this Session Config block:\n\npersistance: true\nwaves: 5\nenforcement: warn',
        tools_triggered: 'check_session_config',
        expected_behavior: 'Reports that the key "persistance" has no effect and suggests "persistence"; names the starter keys left at their default.',
      },
      {
        description: 'Find the skill of the full plugin for a task',
        prompt: 'Which Session Orchestrator skill audits the UX of a running web app?',
        tools_triggered: 'list_skills',
        expected_behavior: 'Names ux-grill and explains that running it requires the full plugin.',
      },
      {
        description: 'Latest version and changes',
        prompt: 'What is the latest Session Orchestrator version and what changed in it?',
        tools_triggered: 'get_release_notes',
        expected_behavior: 'Returns the latest released version with its date, a summary of its release notes and a link to the changelog.',
      },
      {
        description: 'Explain a configuration key',
        prompt: 'What does the Session Config key agents-per-wave do in Session Orchestrator?',
        tools_triggered: 'search, fetch',
        expected_behavior: 'Finds the reference section for agents-per-wave and explains the key from it, citing the documentation link.',
      },
    ],
    // Near misses: each resembles a tool (docs search, config check) but is about
    // something else, so no tool of this plugin may fire. Measured 2026-11-23 with
    // Codex 0.169, two runs each: zero calls to the server.
    negative: [
      {
        description: 'Documentation of another product',
        prompt: 'Search the React documentation for how useEffect cleanup works.',
      },
      {
        description: 'A configuration file that is not a Session Config block',
        prompt:
          'Check this GitHub Actions workflow for mistakes:\n\nname: ci\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: npm test',
      },
      {
        description: 'Unrelated request',
        prompt: 'What will the weather be in Vienna tomorrow?',
      },
    ],
  },
  commerce: false,
  commerce_description: 'This plugin does not sell products or process payments.',
};
const mcpReleaseNotes = (version) =>
  `Session Orchestrator ${version} includes debug, deepen, eli5 and grill. The read-only documentation server configuration explicitly declares that no sign-in is required.`;
// The Claude directory edition (#2285, docs/distribution/claude-directory-edition.md):
// a Claude Code plugin root with the same skills and the same remote server, and
// nothing the directory refuses from an organization that is not Verified (hooks,
// scripts, bin/, package.json with a lockfile, a local MCP server). Rules read
// 2026-11-25 on claude.com/docs/plugins/pre-submission-checklist and
// code.claude.com/docs/en/plugins-reference.
export const TARGETS = ['openai', 'claude', 'claude-full', 'agent-plugin'];
export const CLAUDE_MANIFEST_PATH = '.claude-plugin/plugin.json';
export const CLAUDE_MCP_PATH = '.mcp.json';
const CLAUDE_MANIFEST_SCHEMA = 'https://json.schemastore.org/claude-code-plugin-manifest.json';
// Recognises an earlier export before a rebuild replaces it; `metadata` is free-form.
const CLAUDE_EDITION_MARKER = { generator: 'session-orchestrator/export-openai-skills', edition: 'claude-directory' };
const CLAUDE_TOP_LEVEL = ['.claude-plugin', '.mcp.json', 'LICENSE', 'README.md', 'assets', 'skills'];
const CLAUDE_MANIFEST_KEYS = new Set([
  '$schema', 'name', 'displayName', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords',
  'icon', 'documentationUrl', 'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl', 'metadata',
]);
const CLAUDE_URL_KEYS = ['homepage', 'documentationUrl', 'supportUrl', 'privacyPolicyUrl', 'termsOfServiceUrl'];
/** The exact bytes of the edition's .mcp.json: the remote server, declared once, `type: "http"`. */
export const CLAUDE_MCP_TEXT = `${JSON.stringify({ mcpServers: { [REMOTE_MCP_SERVER]: { type: 'http', url: REMOTE_MCP_URL } } }, null, 2)}\n`;
const MIN_README_WORDS = 40;
// A credential read from the user's environment (scan code MCP_FORWARDS_CREDENTIAL_ENV).
// Ceiling: names shaped like a credential; a plain `$HOME` or `$PWD` passes.
export const CREDENTIAL_ENV = /\$\{?[A-Za-z_][A-Za-z0-9_]*(TOKEN|API_?KEY|SECRET|PASSWORD|CREDENTIALS?)\b/i;
// Checklist § Manifest and plugin name: kebab-case, at most 64, no reserved name.
const CLAUDE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const RESERVED_NAME = /^(?:(?:claude|anthropics?|cc-plugin)-.*|claude|anthropics?|claude-code|claude-mods|official|plugin|mcp|test)$/;
// The edition as the content of its own GitHub repository (--repo):
// a marketplace manifest beside plugin.json, so `/plugin marketplace add <owner>/<repo>` works.
export const CLAUDE_MARKETPLACE_PATH = '.claude-plugin/marketplace.json';
const CLAUDE_MARKETPLACE_SCHEMA = 'https://json.schemastore.org/claude-code-marketplace.json';
// GitHub limits: owner at most 39, repository at most 100 characters.
const GITHUB_REPO = /^([A-Za-z0-9._-]{1,39})\/([A-Za-z0-9._-]{1,100})$/;
const MAX_DISPLAY_NAME = 64;
const SKILL_ORDER = Object.keys(SKILL_SUMMARIES);
const COUNT_WORDS = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

/**
 * README of the Claude edition. The skill list comes from the shipped skills,
 * never from fixed text; `--check` compares the whole file.
 *
 * @param {{ skills: Array<{ name: string, description: string }>, displayName: string, name: string, repo?: string }} opts
 * @returns {string}
 */
function claudeReadme({ skills, displayName, name, repo }) {
  const rank = (s) => (SKILL_ORDER.includes(s) ? SKILL_ORDER.indexOf(s) : SKILL_ORDER.length);
  const ordered = [...skills].sort((a, b) => rank(a.name) - rank(b.name) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const list = ordered.map((s) => {
    const summary = SKILL_ORDER.includes(s.name) ? SKILL_SUMMARIES[s.name] : s.description;
    return `- **${s.name}** ${summary} Run \`/${name}:${s.name}\`.`;
  }).join('\n');
  const count = COUNT_WORDS[skills.length] ?? String(skills.length);
  const install = repo
    ? `## Install

In Claude Code 2.1.275 or later:

\`\`\`
/plugin install ${name} --marketplace ${repo}
\`\`\`

In earlier versions, add the marketplace first:

\`\`\`
/plugin marketplace add ${repo}
/plugin install ${name}@${marketplaceNameOf(repo)}
\`\`\`

`
    : '';
  return `# ${displayName}

${count} working method${skills.length === 1 ? '' : 's'} for coding agents, taken from the open-source Session Orchestrator plugin, plus a read-only documentation server.

## Skills

${list}
${skills.some((s) => s.name === 'debug') ? '\nUse the full command above. The built-in /debug command in Claude Code inspects the session debug log.\n' : ''}
${install}${CLAUDE_README_TAIL}`;
}

/** @returns {Array<{name: string, description: string}>} the README's skill list, read from the packaged files */
function readmeSkillsOf(files, skills) {
  return skills.map((skill) => {
    const fm = parseSkillFrontmatter(files.get(`skills/${skill}/SKILL.md`)?.toString('utf8') ?? '');
    return { name: skill, description: fm.ok ? String(fm.data.get('description') ?? '').trim() : '' };
  });
}

/** @returns {string} the shown name of the packaged manifest, '' when it is unreadable (reported on its own) */
function shownNameOf(files) {
  try {
    return String(JSON.parse(files.get(CLAUDE_MANIFEST_PATH)?.toString('utf8') ?? '')?.displayName ?? '');
  } catch {
    return '';
  }
}

const CLAUDE_README_TAIL = `## Documentation server

The plugin declares one remote MCP server, ${REMOTE_MCP_URL}, with no sign-in. Its tools search and read the Session Orchestrator documentation, list the skills of the full plugin, return release notes and check a Session Config block for keys that have no effect. Every tool only reads. A catalog result does not tell you which skills are installed here. Use only public examples.

What the server receives: the arguments of each tool call, that is search terms, a section id, a skill filter, a version, and the Session Config block you hand to the config check. It does not store or log them and keeps no database. For rate limiting it counts requests per address in memory for at most 60 seconds. Privacy policy: ${new URL('/privacy', REMOTE_MCP_URL).href}

## What this plugin does not contain

No hooks, no scripts, no executables, no local MCP server and no package install. ${ACCESS} The full session workflow (planning, waves, quality gates and close-out) requires a separate install from https://github.com/Kanevry/session-orchestrator.

## License

MIT, see LICENSE.
`;

// An SVG can carry script; the icon is the one non-Markdown file in the package.
// Ceiling: a blocklist for the plain forms only (a namespaced <svg:script> or an
// entity-coded "javascript:" passes). Enough while the icon is this repo's own
// tracked file; switch to an element allowlist once an icon can come from elsewhere.
const SVG_ACTIVE_CONTENT = /<script|<foreignObject|javascript:|\son[a-z]+\s*=/i;

/**
 * Whether `text` is an SVG document: after prolog, doctype and comments the
 * first element is `<svg`. A scan with indexOf, so a hostile icon in a checked
 * package cannot make it backtrack.
 *
 * @param {string} text
 * @returns {boolean}
 */
function startsWithSvgElement(text) {
  let i = 0;
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end === -1) return false;
      i = end + 3;
    } else if (text.startsWith('<?', i)) {
      const end = text.indexOf('?>', i + 2);
      if (end === -1) return false;
      i = end + 2;
    } else if (text.startsWith('<!', i)) {
      // A `>` inside a quoted DOCTYPE identifier does not end the declaration.
      let end = i + 2;
      for (let quote = ''; end < text.length && (quote || text[end] !== '>'); end += 1) {
        if (quote) quote = text[end] === quote ? '' : quote;
        else if (text[end] === '"' || text[end] === "'") quote = text[end];
      }
      if (end === text.length) return false;
      // The first unquoted `>` may sit inside a DOCTYPE subset, where an entity can carry
      // any text, `<svg ` too (#2567). Only an empty subset is accepted.
      if (/\[(?!\s*\]\s*$)/.test(text.slice(i, end))) return false;
      i = end + 1;
    } else {
      return /^<svg[\s/>]/i.test(text.slice(i, i + 5));
    }
  }
}
const LISTING_REQUIRED = ['displayName', 'shortDescription', 'longDescription', 'developerName', 'category'];

const HOOKS_SEGMENT = /^hooks(\.json)?$/i;
const MCP_SEGMENT = /^\.?mcp([_-]?servers)?\.json$/i;
const FORBIDDEN_KEY = /^(hooks|mcpservers|mcp_servers)$/i;
// SKILL.md frontmatter keys the Claude directory accepts only from Verified
// organisations: the portal validation of 2026-11-26 refused `color` in
// skills/debug/SKILL.md. Ceiling: a blocklist of the one key measured, since
// the directory's allowlist is not published; revisit when the portal refuses
// another key or documents the list.
const VERIFIED_ONLY_SKILL_KEYS = new Set(['color']);
/** C0 controls and DEL; a NUL truncates the name in C-based extractors. */
const hasControlChar = (name) => [...name].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

/** The export refused to touch something it cannot prove it created. Exit 1, not 2. */
export class ExportRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ExportRefusedError';
  }
}

/**
 * @typedef {{ from: string, to: string, sections: string[] | null }} Include
 *   a declared file from outside the skill directory: `from` is repo-relative,
 *   `to` is relative to the skill directory, `sections` names the `## `
 *   headings to carry (null = the whole file)
 */

/** @returns {boolean} whether `p` is a relative POSIX path to a Markdown file without `..` or empty segments */
const isSafeMdPath = (p) =>
  typeof p === 'string' && p.endsWith('.md') && !p.startsWith('/') && !p.includes('\\') && !/^[A-Za-z]:/.test(p) &&
  p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');

/**
 * The reviewed allowlist: skill names and, per skill, the declared files from
 * outside its directory that the export carries (`include`).
 *
 * @param {{ allowlistPath?: string }} [opts]
 * @returns {Array<{ name: string, includes: Include[] }>} sorted by name
 * @throws {TypeError} on a malformed allowlist
 */
export function loadAllowlist({ allowlistPath = ALLOWLIST_PATH } = {}) {
  const data = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  if (!data || !Array.isArray(data.skills)) throw new TypeError(`${allowlistPath}: "skills" must be an array`);
  return data.skills
    .map((s) => {
      const name = String(s.name);
      const raw = s.include ?? [];
      if (!Array.isArray(raw)) throw new TypeError(`${allowlistPath}: ${name}: "include" must be an array`);
      const includes = raw.map((inc) => {
        const where = `${allowlistPath}: ${name}: include ${JSON.stringify(inc)}`;
        if (!inc || !isSafeMdPath(inc.from) || !isSafeMdPath(inc.to)) {
          throw new TypeError(`${where}: "from" and "to" must be relative .md paths without ".."`);
        }
        if (inc.from.startsWith(`skills/${name}/`)) throw new TypeError(`${where}: "from" is inside the skill itself`);
        const sections = inc.sections ?? null;
        if (sections !== null && (!Array.isArray(sections) || sections.length === 0 || !sections.every((t) => typeof t === 'string' && t.trim() !== ''))) {
          throw new TypeError(`${where}: "sections" must be a non-empty array of heading titles`);
        }
        return { from: inc.from, to: inc.to, sections };
      });
      return { name, includes };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * The reviewed skill selection.
 *
 * @param {{ allowlistPath?: string }} [opts]
 * @returns {string[]} skill directory names, sorted
 */
export function selectSkills(opts = {}) {
  return loadAllowlist(opts).map((s) => s.name);
}

/**
 * The declared includes per skill.
 *
 * @param {{ allowlistPath?: string }} [opts]
 * @returns {Record<string, Include[]>}
 */
export function selectIncludes(opts = {}) {
  return Object.fromEntries(loadAllowlist(opts).map((s) => [s.name, s.includes]));
}

/**
 * Cut the named level-2 sections out of a Markdown file. A section runs from
 * its `## <title>` line to the next `#` or `##` heading outside a code
 * fence; `###` subsections stay inside it. Deterministic: same input, same
 * bytes.
 *
 * @param {string} text
 * @param {string[]} titles in output order
 * @param {string} label source path, for error messages
 * @returns {string}
 * @throws {Error} when a title is not found exactly once
 */
export function extractSections(text, titles, label) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const heads = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (/^(```|~~~)/.test(line)) fence = !fence;
    else if (!fence && /^#{1,2} /.test(line)) heads.push({ i, level: line.indexOf(' '), title: line.slice(line.indexOf(' ') + 1).trim() });
  });
  const parts = titles.map((t) => {
    const hits = heads.filter((h) => h.level === 2 && h.title === t.trim());
    if (hits.length !== 1) throw new Error(`${label}: section "## ${t}" found ${hits.length} times, expected exactly once`);
    const next = heads.find((h) => h.i > hits[0].i);
    return lines.slice(hits[0].i, next ? next.i : lines.length).join('\n').trimEnd();
  });
  return `# Excerpt: ${titles.join(', ')}\n\n${parts.join('\n\n')}\n`;
}

/**
 * Apply a skill's declared includes to its exported files: add each included
 * file at `skills/<name>/<to>` and rewrite every mention of its repo path
 * (`from`) in the skill's Markdown files to the path inside the skill. Only
 * the exported copy changes; the source tree stays as it is.
 *
 * @param {string} name skill name
 * @param {Array<{path: string, data: Buffer}>} skillFiles the skill's files (mutated in place)
 * @param {Include[]} includes
 * @param {string} repoRoot
 * @throws {Error} when an include target collides with a skill file or the skill never mentions `from`
 */
function applyIncludes(name, skillFiles, includes, repoRoot) {
  for (const inc of includes) {
    const target = `skills/${name}/${inc.to}`;
    // Case-folded: on a case-insensitive volume (APFS) "skill.md" overwrites SKILL.md.
    const fold = (p) => p.normalize('NFC').toLowerCase();
    if (skillFiles.some((f) => fold(f.path) === fold(target))) throw new Error(`${target}: include target collides with a file of the skill`);
    let mentions = 0;
    for (const f of skillFiles) {
      if (!f.path.endsWith('.md')) continue;
      // split/join, not String.replace: a replacement string would read "$" patterns.
      const parts = f.data.toString('utf8').split(inc.from);
      if (parts.length === 1) continue;
      mentions += parts.length - 1;
      f.data = Buffer.from(parts.join(inc.to));
    }
    // A declaration nothing points at is stale; it would ship an orphan file.
    if (mentions === 0) throw new Error(`skills/${name}: include "${inc.from}" is declared but the skill never mentions it`);
    const sourcePath = join(repoRoot, ...inc.from.split('/'));
    if (lstatSync(sourcePath).isSymbolicLink()) throw new Error(`${inc.from}: include source is a symlink, refusing to package`);
    const source = readFileSync(sourcePath, 'utf8');
    const text = inc.sections ? extractSections(source, inc.sections, inc.from) : source;
    skillFiles.push({ path: target, data: Buffer.from(text) });
  }
}

/**
 * Normalise an npm repository field to a browsable URL string.
 *
 * @param {unknown} repo
 * @returns {string|undefined}
 */
function repositoryUrl(repo) {
  const raw = typeof repo === 'string' ? repo : repo && typeof repo === 'object' ? repo.url : undefined;
  if (typeof raw !== 'string' || raw === '') return undefined;
  return raw.replace(/^git\+/, '').replace(/\.git$/, '');
}

/**
 * Root `plugin.json` per Agent Plugins 1.0.0, from the repo's metadata SSOTs:
 * version/homepage/license/repository from `package.json`, author from
 * `.claude-plugin/plugin.json` (package.json carries none).
 *
 * @param {{ repoRoot?: string, mcp?: boolean, target?: string }} [opts] `mcp`: the variant with the remote
 *   documentation server; `target: 'agent-plugin'`: the same manifest without `extensions`
 * @returns {Record<string, unknown>}
 */
export function buildManifest({ repoRoot = DEFAULT_REPO_ROOT, mcp = false, target = 'openai' } = {}) {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const claudePlugin = JSON.parse(readFileSync(join(repoRoot, '.claude-plugin', 'plugin.json'), 'utf8'));
  /** @type {Record<string, unknown>} */
  const manifest = {
    $schema: target === 'openai' && mcp ? OPENAI_MCP_PLUGIN_SCHEMA : SCHEMA_URL,
    name: PLUGIN_NAME,
    version: pkg.version,
    description: mcp ? MCP_MANIFEST_DESCRIPTION : MANIFEST_DESCRIPTION,
  };
  const a = claudePlugin.author;
  if (a && typeof a === 'object') {
    manifest.author = Object.fromEntries(
      ['name', 'email', 'url'].filter((k) => typeof a[k] === 'string').map((k) => [k, a[k]]),
    );
  }
  if (typeof pkg.homepage === 'string') manifest.homepage = pkg.homepage;
  const repository = repositoryUrl(pkg.repository);
  if (repository) manifest.repository = repository;
  if (typeof pkg.license === 'string') manifest.license = pkg.license;
  // Vendor-neutral: no OpenAI listing, review cases or release notes.
  if (target === 'agent-plugin') return manifest;
  // The four listing URLs have one source: the Codex manifest of the full plugin.
  const codex = JSON.parse(readFileSync(join(repoRoot, '.codex-plugin', 'plugin.json'), 'utf8')).interface ?? {};
  manifest.extensions = {
    'com.openai': {
      interface: {
        ...(mcp ? MCP_LISTING : LISTING),
        developerName: manifest.author?.name ?? codex.developerName,
        ...Object.fromEntries(LISTING_URL_KEYS.filter((k) => typeof codex[k] === 'string').map((k) => [k, codex[k]])),
        // The privacy and terms pages of this variant describe the server and are served by it.
        ...(mcp ? { privacyPolicyURL: new URL('/privacy', REMOTE_MCP_URL).href, termsOfServiceURL: new URL('/terms', REMOTE_MCP_URL).href } : {}),
        composerIcon: `./${ICON_PATH}`,
        logo: `./${ICON_PATH}`,
      },
      ...(mcp ? { review: MCP_REVIEW, publication: { release_notes: mcpReleaseNotes(pkg.version) } } : {}),
    },
  };
  return manifest;
}

/**
 * Why `name` cannot be the plugin name of the Claude edition, or null when it can.
 * Checked before the name becomes a directory name.
 *
 * @param {unknown} name
 * @returns {string|null}
 */
export function claudeNameProblem(name) {
  if (typeof name !== 'string' || !CLAUDE_NAME.test(name)) {
    return `plugin name ${JSON.stringify(name)} must be lowercase letters, digits and hyphens, at most 64, starting and ending with a letter or digit`;
  }
  if (RESERVED_NAME.test(name)) return `plugin name "${name}" is reserved by the Claude plugin directory`;
  return null;
}

/**
 * Why `repo` cannot be the edition's GitHub repository, or null when it can.
 * The marketplace name derived from it must be usable as well.
 *
 * @param {unknown} repo
 * @returns {string|null}
 */
export function claudeRepoProblem(repo) {
  const m = typeof repo === 'string' ? GITHUB_REPO.exec(repo) : null;
  if (!m || m.slice(1).some((seg) => /^[.-]/.test(seg)) || /\.git$/i.test(repo)) {
    return `repo ${JSON.stringify(repo)} must be <owner>/<name> with letters, digits, ".", "_" and "-", without a leading "." or "-" and without ".git"`;
  }
  const problem = claudeNameProblem(marketplaceNameOf(repo));
  return problem ? `repo "${repo}" gives no usable marketplace name: ${problem}` : null;
}

/**
 * Why `displayName` cannot be shown as the edition's name, or null when it can.
 *
 * @param {unknown} displayName
 * @returns {string|null}
 */
export function displayNameProblem(displayName) {
  if (typeof displayName !== 'string' || displayName.trim() !== displayName || displayName === '' || displayName.length > MAX_DISPLAY_NAME || /[\p{C}\p{Zl}\p{Zp}]/u.test(displayName)) {
    return `display name ${JSON.stringify(displayName)} must be 1 to ${MAX_DISPLAY_NAME} characters without control characters or surrounding spaces`;
  }
  return null;
}

/**
 * Marketplace name of the edition's repository: the repository name in kebab-case.
 *
 * @param {string} repo `<owner>/<name>`
 * @returns {string}
 */
export function marketplaceNameOf(repo) {
  return repo.split('/')[1].toLowerCase().replace(/[._-]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * The exact text of the edition's `.claude-plugin/marketplace.json`, derived from
 * the plugin manifest alone, so a check can compare bytes: one plugin, the
 * repository root, and no component keys that could add hooks or servers.
 *
 * @param {Record<string, any>} m the edition's plugin manifest
 * @param {string} repo `<owner>/<name>`
 * @returns {string}
 */
export function claudeMarketplaceText(m, repo) {
  const entry = { name: m.name, source: './', description: m.description, author: m.author, homepage: m.homepage, repository: m.repository, license: m.license, keywords: m.keywords, category: 'productivity' };
  // An owner name is required by the marketplace schema; fall back to the GitHub owner.
  const owner = m.author ?? { name: repo.split('/')[0] };
  return `${JSON.stringify({ $schema: CLAUDE_MARKETPLACE_SCHEMA, name: marketplaceNameOf(repo), owner, metadata: { description: m.description, version: m.version }, plugins: [entry] }, null, 2)}\n`;
}

/** @returns {string} the browsable URL of the edition's repository */
export const githubUrl = (repo) => `https://github.com/${repo}`;

/**
 * `.claude-plugin/plugin.json` of the Claude directory edition. Same metadata
 * sources as {@link buildManifest}; the listing URLs of the server variant.
 * `repo` points `repository` and `supportUrl` at the edition's own repository.
 *
 * @param {{ repoRoot?: string, name?: string, repo?: string, displayName?: string }} [opts]
 * @returns {Record<string, unknown>}
 */
export function buildClaudeManifest({ repoRoot = DEFAULT_REPO_ROOT, name = PLUGIN_NAME, repo, displayName } = {}) {
  const problem = (repo === undefined ? null : claudeRepoProblem(repo)) ?? (displayName === undefined ? null : displayNameProblem(displayName));
  if (problem) throw new ExportRefusedError(problem);
  const base = buildManifest({ repoRoot, mcp: true });
  const codex = JSON.parse(readFileSync(join(repoRoot, '.codex-plugin', 'plugin.json'), 'utf8')).interface ?? {};
  const listing = base.extensions['com.openai'].interface;
  return {
    $schema: CLAUDE_MANIFEST_SCHEMA,
    name,
    displayName: displayName ?? listing.displayName,
    version: base.version,
    description: base.description,
    ...(base.author ? { author: base.author } : {}),
    ...(base.homepage ? { homepage: base.homepage } : {}),
    ...(repo ? { repository: githubUrl(repo) } : base.repository ? { repository: base.repository } : {}),
    ...(base.license ? { license: base.license } : {}),
    keywords: ['skills', 'planning', 'debugging', 'documentation', 'mcp'],
    icon: `./${ICON_PATH}`,
    ...(typeof codex.websiteURL === 'string' ? { documentationUrl: codex.websiteURL } : {}),
    ...(repo ? { supportUrl: `${githubUrl(repo)}/issues` } : typeof codex.supportURL === 'string' ? { supportUrl: codex.supportURL } : {}),
    privacyPolicyUrl: listing.privacyPolicyURL,
    termsOfServiceUrl: listing.termsOfServiceURL,
    metadata: CLAUDE_EDITION_MARKER,
  };
}

/**
 * Problems of a Claude edition manifest: unknown keys, missing metadata, URLs
 * that are not https.
 *
 * @param {Record<string, unknown>} m
 * @param {{ name: string, repo?: string, displayName?: string }} expected
 * @returns {Array<{code: string, message: string}>}
 */
function claudeManifestProblems(m, { name, repo, displayName }) {
  const out = [];
  const expected = { ...(repo ? { repository: githubUrl(repo), supportUrl: `${githubUrl(repo)}/issues` } : {}), ...(displayName ? { displayName } : {}) };
  for (const [k, want] of Object.entries(expected)) {
    if (m[k] !== want) out.push({ code: 'manifest-schema', message: `${k} ${JSON.stringify(m[k])} differs from the expected "${want}"` });
  }
  const shownProblem = displayNameProblem(m.displayName);
  if (shownProblem) out.push({ code: 'manifest-schema', message: shownProblem });
  for (const k of Object.keys(m)) if (!CLAUDE_MANIFEST_KEYS.has(k)) out.push({ code: 'manifest-schema', message: `unexpected key "${k}"` });
  if (m.name !== name) out.push({ code: 'manifest-schema', message: `name ${JSON.stringify(m.name)} differs from the expected "${name}"` });
  const nameProblem = claudeNameProblem(m.name);
  if (nameProblem) out.push({ code: 'manifest-schema', message: nameProblem });
  const missing = ['version', 'description', 'license', 'displayName'].filter((k) => typeof m[k] !== 'string' || m[k].trim() === '');
  if (typeof m.author?.name !== 'string' || m.author.name.trim() === '') missing.push('author.name');
  if (missing.length > 0) out.push({ code: 'listing-incomplete', message: `manifest lacks ${missing.join(', ')}` });
  const noUrl = CLAUDE_URL_KEYS.filter((k) => !/^https:\/\/[^\s@]+$/.test(typeof m[k] === 'string' ? m[k] : ''));
  if (noUrl.length > 0) out.push({ code: 'listing-incomplete', message: `manifest lacks an HTTPS URL for ${noUrl.join(', ')}` });
  return out;
}

/**
 * Report differing JSON keys in manifest order, treating arrays as single values.
 * @param {unknown} actual
 * @param {unknown} expected
 * @param {string} [path]
 * @returns {string[]}
 */
function manifestDifferencePaths(actual, expected, path = '') {
  if (isDeepStrictEqual(actual, expected)) return [];
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)
    || !expected || typeof expected !== 'object' || Array.isArray(expected)) return [path];

  const prefix = path ? `${path}.` : '';
  const keys = new Set([...Object.keys(expected), ...Object.keys(actual).sort()]);
  return [...keys].flatMap((key) => {
    const keyPath = /^[\w$]+$/.test(key) ? `${prefix}${key}` : `${path}[${JSON.stringify(key)}]`;
    if (!Object.hasOwn(actual, key) || !Object.hasOwn(expected, key)) return [keyPath];
    return manifestDifferencePaths(actual[key], expected[key], keyPath);
  });
}

// Opening a FIFO for a package check can block forever, even before a read.
class NonRegularFileError extends ExportRefusedError {
  constructor(path) {
    super(`expected a regular file at ${path}`);
    this.path = path;
  }
}

/**
 * All files below `dir`, as POSIX paths relative to `dir`, sorted. Symlinks
 * are reported, never followed.
 *
 * @param {string} dir
 * @param {{ skipTopLevel?: string[] }} [opts] entry names left out directly below `dir`
 * @returns {Array<{path: string, abs: string, isSymlink: boolean}>}
 */
function listTree(dir, { skipTopLevel = [] } = {}) {
  const out = [];
  const walk = (abs) => {
    for (const name of readdirSync(abs).sort()) {
      if (abs === dir && skipTopLevel.includes(name)) continue;
      const child = join(abs, name);
      const st = lstatSync(child);
      const rel = relative(dir, child).split(sep).join('/');
      if (st.isSymbolicLink()) out.push({ path: rel, abs: child, isSymlink: true });
      else if (st.isDirectory()) walk(child);
      else if (!st.isFile()) throw new NonRegularFileError(rel);
      else out.push({ path: rel, abs: child, isSymlink: false });
    }
  };
  walk(dir);
  return out;
}

/**
 * The package as a flat file list (POSIX paths relative to the plugin root).
 *
 * @param {{ repoRoot?: string, skills?: string[], includes?: Record<string, Include[]>, mcp?: boolean, target?: string, name?: string, repo?: string, displayName?: string }} [opts]
 *   `target: 'claude'`: the Claude directory edition (always with the remote server);
 *   `repo` adds its marketplace.json, `displayName` replaces the shown name
 * @returns {Array<{path: string, data: Buffer}>}
 */
export function collectPackageFiles({ repoRoot = DEFAULT_REPO_ROOT, skills = selectSkills(), includes = selectIncludes(), mcp = false, target = 'openai', name = PLUGIN_NAME, repo, displayName } = {}) {
  const json = (obj) => Buffer.from(`${JSON.stringify(obj, null, 2)}\n`);
  const files = [];
  /** @type {Record<string, any>|undefined} */
  let claudeManifest;
  if (target === 'claude') {
    claudeManifest = buildClaudeManifest({ repoRoot, name, repo, displayName });
    const license = join(repoRoot, 'LICENSE');
    if (lstatSync(license).isSymbolicLink()) throw new Error('LICENSE: symlink in source, refusing to package');
    files.push(
      { path: CLAUDE_MANIFEST_PATH, data: json(claudeManifest) },
      { path: CLAUDE_MCP_PATH, data: Buffer.from(CLAUDE_MCP_TEXT) },
      { path: 'LICENSE', data: readFileSync(license) },
    );
    if (repo) files.push({ path: CLAUDE_MARKETPLACE_PATH, data: Buffer.from(claudeMarketplaceText(claudeManifest, repo)) });
  } else if (target === 'agent-plugin') {
    const manifest = buildManifest({ repoRoot, mcp: true, target });
    // Kiro uses these terms to activate a Power (https://kiro.dev/docs/powers/create/).
    // Only name the product. The manifest-only call for agy-workflow stays unchanged.
    if (skills.length > 0) manifest.keywords = [PLUGIN_NAME, PLUGIN_NAME.replaceAll('-', ' ')];
    files.push(
      { path: 'plugin.json', data: json(manifest) },
      { path: 'mcp.json', data: Buffer.from(MCP_CONFIG_TEXT) },
      { path: AGY_MCP_CONFIG_PATH, data: Buffer.from(AGY_MCP_CONFIG_TEXT) },
    );
  } else {
    files.push({ path: 'plugin.json', data: json(buildManifest({ repoRoot, mcp })) });
    if (mcp) files.push({ path: 'mcp.json', data: Buffer.from(OPENAI_MCP_CONFIG_TEXT) });
  }
  if (target !== 'agent-plugin') {
    const icon = join(repoRoot, ICON_PATH);
    // realpath, not lstat: a symlinked assets/ directory reaches a foreign file as well.
    if (realpathSync(icon) !== join(realpathSync(repoRoot), ICON_PATH)) throw new Error(`${ICON_PATH}: symlink in source, refusing to package`);
    files.push({ path: ICON_PATH, data: readFileSync(icon) });
  }
  for (const name of skills) {
    const src = join(repoRoot, 'skills', name);
    const skillFiles = [];
    for (const f of listTree(src)) {
      if (f.isSymlink) throw new Error(`skills/${name}/${f.path}: symlink in source skill, refusing to package`);
      skillFiles.push({ path: `skills/${name}/${f.path}`, data: readFileSync(f.abs) });
    }
    applyIncludes(name, skillFiles, includes[name] ?? [], repoRoot);
    files.push(...skillFiles);
  }
  if (claudeManifest) {
    const listed = readmeSkillsOf(new Map(files.map((f) => [f.path, f.data])), skills);
    files.push({ path: 'README.md', data: Buffer.from(claudeReadme({ skills: listed, displayName: claudeManifest.displayName, name, repo })) });
  }
  return files.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

/** @returns {string} the manifest path inside the plugin root */
const manifestPathOf = (target) => (target === 'claude' ? CLAUDE_MANIFEST_PATH : 'plugin.json');

/** @returns {boolean} true when `manifest` is the manifest this exporter writes for `target` */
function isOurManifest(manifest, { target = 'openai', name = PLUGIN_NAME } = {}, mcpData) {
  if (!manifest || typeof manifest !== 'object' || manifest.name !== name) return false;
  if (target === 'claude') {
    const m = manifest.metadata;
    return manifest.$schema === CLAUDE_MANIFEST_SCHEMA && m?.generator === CLAUDE_EDITION_MARKER.generator && m?.edition === CLAUDE_EDITION_MARKER.edition;
  }
  if (target === 'agent-plugin') return manifest.$schema === SCHEMA_URL && !Object.hasOwn(manifest, 'extensions');
  if (target !== 'openai') return false;
  // Only the OpenAI remote edition uses 1.1.0. A matching name and schema
  // alone are insufficient to delete another publisher's package.
  if (manifest.$schema === OPENAI_MCP_PLUGIN_SCHEMA) {
    return Boolean(manifest.extensions?.['com.openai']?.interface) && mcpData?.toString('utf8') === OPENAI_MCP_CONFIG_TEXT;
  }
  // Older skills-only exports even predate the listing and its extensions.
  return manifest.$schema === SCHEMA_URL;
}

/**
 * Whether `dir` is recognisably an earlier export: a real directory whose top
 * level is exactly `plugin.json` + `skills/`, with our schema URL and name.
 * For the Claude edition: exactly its six top-level entries and our marker.
 * For agent-plugin: exactly mcp.json, mcp_config.json, plugin.json, skills/ and no `extensions`.
 *
 * @param {string} dir
 * @param {{ target?: string, name?: string }} [opts]
 * @returns {boolean}
 */
export function isPreviousExportDir(dir, { target = 'openai', name = PLUGIN_NAME } = {}) {
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    if (target === 'claude') {
      if (readdirSync(dir).sort().join('\0') !== CLAUDE_TOP_LEVEL.join('\0')) return false;
      for (const d of ['.claude-plugin', 'assets', 'skills']) if (!lstatSync(join(dir, d)).isDirectory()) return false;
      if (!lstatSync(join(dir, ...CLAUDE_MANIFEST_PATH.split('/'))).isFile()) return false;
      return isOurManifest(JSON.parse(readFileSync(join(dir, ...CLAUDE_MANIFEST_PATH.split('/')), 'utf8')), { target, name });
    }
    if (target === 'agent-plugin') {
      if (readdirSync(dir).sort().join('\0') !== ['mcp.json', AGY_MCP_CONFIG_PATH, 'plugin.json', 'skills'].join('\0')) return false;
      if (!lstatSync(join(dir, 'plugin.json')).isFile() || !lstatSync(join(dir, 'skills')).isDirectory()) return false;
      return isOurManifest(JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8')), { target, name });
    }
    // Exports before the listing icon (#1931) had no assets/ directory.
    const top = readdirSync(dir).sort().join('\0');
    // The remote variant (#2260) adds mcp.json.
    if (!['plugin.json\0skills', 'assets\0plugin.json\0skills', 'assets\0mcp.json\0plugin.json\0skills'].includes(top)) return false;
    if (top.startsWith('assets') && !lstatSync(join(dir, 'assets')).isDirectory()) return false;
    if (!lstatSync(join(dir, 'plugin.json')).isFile() || !lstatSync(join(dir, 'skills')).isDirectory()) return false;
    const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'));
    const mcpPath = join(dir, 'mcp.json');
    if (manifest.$schema === OPENAI_MCP_PLUGIN_SCHEMA) {
      if (!lstatSync(mcpPath).isFile()) return false;
      return isOurManifest(manifest, { target, name }, readFileSync(mcpPath));
    }
    return isOurManifest(manifest, { target, name });
  } catch {
    return false;
  }
}

/**
 * Whether `zipPath` is recognisably an earlier export: a readable archive with
 * the single root `<name>/` and our manifest.
 *
 * @param {string} zipPath
 * @param {{ target?: string, name?: string }} [opts]
 * @returns {boolean}
 */
export function isPreviousExportZip(zipPath, { target = 'openai', name = PLUGIN_NAME } = {}) {
  try {
    if (!lstatSync(zipPath).isFile()) return false;
    const entries = readZip(readFileSync(zipPath));
    if (!entries.every((e) => e.path.startsWith(`${name}/`))) return false;
    // An agent-plugin zip carries the same $schema and name; its mcp_config.json tells it
    // apart. Not "openai requires extensions": exports before 5ce9d91d (#1931) had none.
    const hasAgyConfig = entries.some((e) => e.path === `${name}/${AGY_MCP_CONFIG_PATH}`);
    if ((target === 'openai' && hasAgyConfig) || (target === 'agent-plugin' && !hasAgyConfig)) return false;
    const manifest = entries.find((e) => e.path === `${name}/${manifestPathOf(target)}`);
    const mcpData = entries.find((e) => e.path === `${name}/mcp.json`)?.data;
    return Boolean(manifest?.data) && isOurManifest(JSON.parse(manifest.data.toString('utf8')), { target, name }, mcpData);
  } catch {
    return false;
  }
}

/**
 * Throw unless an existing `zipPath` is an earlier export that may be
 * replaced or removed.
 *
 * @param {string} zipPath
 * @param {{ target?: string, name?: string }} [opts]
 * @returns {boolean} whether the file exists
 * @throws {ExportRefusedError}
 */
export function assertReplaceableZip(zipPath, { target = 'openai', name = PLUGIN_NAME } = {}) {
  if (!existsSync(zipPath) && !isSymlinkPath(zipPath)) return false;
  if (!isPreviousExportZip(zipPath, { target, name })) {
    throw new ExportRefusedError(`refusing to replace ${zipPath}: it is not an earlier ${name} export; move it away or pick another --out`);
  }
  return true;
}

/** @returns {boolean} */
function isSymlinkPath(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Resolve symlinks in the longest existing prefix of `p`. */
function realish(p) {
  const abs = resolve(p);
  let head = abs;
  const tail = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) return abs;
    tail.unshift(basename(head));
    head = parent;
  }
  // `.native` returns the on-disk case on case-insensitive volumes (APFS);
  // the JS implementation keeps the caller's case, so /USERS/x would slip past.
  return join(realpathSync.native(head), ...tail);
}

/**
 * Refuse an output directory that equals or contains a guarded root (the
 * repo checkout, the user's home directory): a build there would place its
 * plugin root beside, or in the worst case over, the user's own files.
 *
 * @param {string} outDir
 * @param {{ guardedRoots?: string[] }} [opts]
 * @throws {ExportRefusedError}
 */
export function assertSafeOutDir(outDir, { guardedRoots = [DEFAULT_REPO_ROOT, homedir()] } = {}) {
  const out = realish(outDir);
  for (const g of guardedRoots) {
    const guarded = realish(g);
    const rel = relative(out, guarded);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      throw new ExportRefusedError(`refusing --out ${outDir}: it equals or contains ${g}`);
    }
  }
}

/**
 * Track names and file metadata, including empty directories. Reading payloads
 * would needlessly load the entire export. A rename changes the root's ctime.
 * @param {string} path
 * @param {boolean} [root]
 * @returns {unknown[]}
 */
function exportSnapshot(path, root = true) {
  const stat = lstatSync(path, { bigint: true });
  const stamp = [stat.dev, stat.ino, stat.mode];
  if (!root) stamp.push(stat.ctimeNs, stat.mtimeNs, stat.size);
  if (stat.isDirectory()) {
    return [stamp, ...readdirSync(path).sort().map((name) => [name, exportSnapshot(join(path, name), false)])];
  }
  if (root || !stat.isFile()) throw new ExportRefusedError(`unexpected entry in previous export at ${path}`);
  return stamp;
}

/**
 * Check the destination before building and again on publication. Only remove
 * the verified backup. A new occupant blocks both publication and restoration.
 * This is a best-effort check. Concurrent builds must use separate outputs.
 * @param {string} root
 * @param {string} label
 * @param {(path: string) => boolean} matches
 * @param {{ fs?: { renameSync: Function }, nested?: boolean }} [options]
 */
export function prepareExportSwap(root, label, matches, { fs, nested = false } = {}) {
  const present = () => lstatSync(root, { throwIfNoEntry: false });
  const exists = present();
  if (exists && !matches(root)) {
    throw new ExportRefusedError(`refusing to replace ${root}: it is not an earlier ${label} export; move it away or pick another --out`);
  }
  const previous = exists && exportSnapshot(root);
  const changed = () => new ExportRefusedError(`refusing to replace ${root}: target changed during export`);
  const unchanged = (path) => isDeepStrictEqual(exportSnapshot(path), previous) && matches(path);
  const moveToRoot = (source) => {
    // POSIX rename can silently overwrite a newly created empty directory.
    if (present()) throw changed();
    renameSyncWithRetry(source, root, { fs });
  };
  const name = basename(root);
  mkdirSync(dirname(root), { recursive: true });
  const staging = mkdtempSync(join(dirname(root), `.${name}.${nested ? 'agy-' : ''}build-`));
  const owner = lstatSync(staging, { bigint: true });
  const staged = nested ? join(staging, name) : staging;
  const ownsStage = () => {
    const current = lstatSync(staging, { bigint: true, throwIfNoEntry: false });
    return current?.dev === owner.dev && current.ino === owner.ino;
  };
  let candidate;
  let published = false;
  const publish = () => {
    if (!ownsStage()) throw changed();
    candidate = exportSnapshot(staged);
    const install = () => {
      moveToRoot(staged);
      published = true;
      if (!isDeepStrictEqual(exportSnapshot(root), candidate)) throw changed();
    };
    if (!previous) return install();
    if (!unchanged(root)) throw changed();
    const trash = mkdtempSync(join(dirname(root), `.${name}.old-`));
    const parked = join(trash, name);
    try {
      renameSyncWithRetry(root, parked, { fs });
    } catch (err) {
      rmdirSync(trash);
      throw err;
    }
    try {
      if (!unchanged(parked)) throw changed();
      install();
    } catch (err) {
      try {
        moveToRoot(parked);
      } catch (restoreErr) {
        throw new Error(`replacing ${root} failed and the earlier export could not be moved back; it is at ${parked}`, { cause: restoreErr });
      }
      rmdirSync(trash);
      throw err;
    }
    if (!unchanged(parked)) throw new Error(`published ${root}; refusing to remove changed backup at ${parked}`);
    rmSync(parked, { recursive: true });
    rmdirSync(trash);
  };
  const cleanup = () => {
    // Successful rename releases the source name, even if a later check fails.
    if (!ownsStage()) return;
    if (published) {
      if (nested && !readdirSync(staging).length) rmdirSync(staging);
      return;
    }
    // A failed rename may have lost its source to another writer.
    if (candidate && lstatSync(staged, { throwIfNoEntry: false })) {
      try {
        if (!isDeepStrictEqual(exportSnapshot(staged), candidate)) return;
      } catch {
        return; // Cannot establish ownership. Preserve the directory and original error.
      }
    }
    rmSync(staging, { recursive: true, force: true });
  };
  return { staged, publish, cleanup };
}

/**
 * Write the plugin root directory `<outDir>/<name>/`. The root is built
 * in a fresh temp sibling and renamed into place, so stale files from an
 * earlier allowlist never ship. An existing root is only replaced when it is
 * an earlier export ({@link isPreviousExportDir}); anything else is refused.
 *
 * If the swap fails, restore the previous export when the path is still free.
 * If another writer has occupied it, keep the backup for manual recovery.
 *
 * @param {{ outDir: string, repoRoot?: string, skills?: string[], includes?: Record<string, Include[]>, mcp?: boolean, target?: string, name?: string, repo?: string, displayName?: string, fs?: { renameSync: Function } }} opts
 *   `fs` replaces `renameSync` (test seam, as in {@link renameSyncWithRetry})
 * @returns {{ root: string, files: Array<{path: string, data: Buffer}> }}
 * @throws {ExportRefusedError}
 */
export function buildPackage({ outDir, repoRoot = DEFAULT_REPO_ROOT, skills = selectSkills(), includes = selectIncludes(), mcp = false, target = 'openai', name = PLUGIN_NAME, repo, displayName, fs }) {
  const files = collectPackageFiles({ repoRoot, skills, includes, mcp, target, name, repo, displayName });
  const root = join(outDir, name);
  const { staged, publish, cleanup } = prepareExportSwap(root, name, (dir) => isPreviousExportDir(dir, { target, name }), { fs });
  try {
    for (const f of files) {
      const target = join(staged, ...f.path.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, f.data);
    }
    publish();
  } finally {
    cleanup();
  }
  return { root, files };
}

/**
 * Parse the SKILL.md frontmatter block as YAML, the way the directory's own
 * reader does. A line-based reader misjudges blank-line continuations, quoted
 * keys, duplicate keys and comments; a YAML parser does not.
 *
 * Anchors and aliases are refused outright: an alias can stand in for a value
 * defined elsewhere, and no skill needs either.
 *
 * @param {string} text the whole SKILL.md
 * @returns {{ ok: true, data: Map<unknown, unknown>, body: string } | { ok: false, missing: boolean, error: string }}
 */
function parseSkillFrontmatter(text) {
  const normalised = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalised);
  if (!m) return { ok: false, missing: true, error: 'no frontmatter block' };
  const doc = parseDocument(m[1], { uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length > 0) return { ok: false, missing: false, error: doc.errors[0].message.split('\n')[0] };
  let anchored = false;
  visit(doc, (_key, node) => {
    if (isAlias(node) || node?.anchor) {
      anchored = true;
      return visit.BREAK;
    }
    return undefined;
  });
  if (anchored) return { ok: false, missing: false, error: 'anchors and aliases are not allowed' };
  if (!isMap(doc.contents)) return { ok: false, missing: false, error: 'frontmatter is not a mapping' };
  return { ok: true, data: doc.toJS({ mapAsMap: true }), body: normalised.slice(m[0].length) };
}

/**
 * Validate package entries. Pure apart from the schema validator, which the
 * caller supplies (see {@link loadManifestValidator}).
 *
 * @param {Array<{path: string, data: Buffer|null, isDirectory?: boolean, isSymlink?: boolean}>} entries
 *   paths relative to the archive/build container (each starting with the plugin root segment)
 * @param {{ skills: string[], validateManifest: (m: unknown, openaiMcp?: boolean) => string[], includes?: Record<string, Include[]>, mcp?: boolean, target?: string, name?: string, repo?: string, displayName?: string, expectedClaudeManifest?: Record<string, unknown>, expectedFiles?: ReturnType<typeof collectPackageFiles> }} ctx
 *   `includes`: the declared includes per skill; each must be present in a
 *   shipped skill, and the skill must point at it, not at the repo path.
 *   `mcp`: the remote variant; exactly one root `mcp.json` naming our server is
 *   required, and every other MCP configuration stays a violation.
 *   `target: 'claude'`: the Claude directory edition; `.claude-plugin/plugin.json`,
 *   exactly one root `.mcp.json`, README and LICENSE, plus the directory scan's
 *   file-count, file-size and credential rules. `name`: the expected plugin name.
 *   `repo`: exactly the marketplace.json this exporter writes is required; without
 *   it any marketplace.json is a violation. `displayName`: the expected shown name.
 *   `expectedClaudeManifest`: the canonical Claude manifest from the exporter.
 *   `expectedFiles`: optionally compare the validated payload to this export.
 *   `target: 'agent-plugin'`: the vendor-neutral package; implies `mcp`, requires the
 *   root mcp_config.json as well, and refuses any manifest `extensions` and the icon.
 * @returns {Array<{code: string, path: string, message: string}>}
 */
export function validateEntries(entries, { skills, validateManifest, includes = {}, mcp: mcpOpt = false, target = 'openai', name = PLUGIN_NAME, repo, displayName, expectedClaudeManifest, expectedFiles }) {
  const claude = target === 'claude';
  const neutral = target === 'agent-plugin';
  const mcp = mcpOpt || neutral;
  const pluginName = name; // the loop over skills below shadows `name`
  const manifestPath = manifestPathOf(target);
  const mcpPath = claude ? CLAUDE_MCP_PATH : 'mcp.json';
  const mcpText = claude ? CLAUDE_MCP_TEXT : neutral ? MCP_CONFIG_TEXT : OPENAI_MCP_CONFIG_TEXT;
  /** @type {Array<{code: string, path: string, message: string}>} */
  const v = [];
  const add = (code, path, message) => v.push({ code, path, message });
  const allowed = new Set(skills);

  const roots = new Set();
  const seen = new Set();
  /** @type {Set<object>} */
  const skip = new Set();
  for (const e of entries) {
    if (hasControlChar(e.path)) {
      add('bad-entry-name', JSON.stringify(e.path), 'entry name contains a NUL or control character');
      skip.add(e);
      continue;
    }
    // Case-folded: a case-insensitive file system collapses the copies on extraction.
    const key = e.path.replace(/\/$/, '').normalize('NFC').toLowerCase();
    if (seen.has(key)) {
      add('duplicate-entry', e.path, 'entry name occurs more than once; extractors disagree on which copy wins');
      skip.add(e);
      continue;
    }
    seen.add(key);
    if (isAbsolute(e.path) || /^[A-Za-z]:/.test(e.path) || e.path.includes('\\')) {
      add('path-escape', e.path, 'absolute or backslash path');
      continue;
    }
    if (e.path.split('/').some((seg) => seg === '..')) {
      add('path-escape', e.path, 'path contains ".." segment');
      continue;
    }
    roots.add(e.path.split('/')[0]);
  }
  if (roots.size !== 1) add('root-count', '.', `expected exactly one plugin root, found ${roots.size}: ${[...roots].sort().join(', ')}`);
  const [root] = [...roots];
  if (root !== undefined && entries.some((e) => e.path === root && !e.isDirectory)) add('root-count', root, 'plugin root is a file, not a directory');

  /** @type {Map<string, Buffer>} */
  const files = new Map();
  for (const e of entries) {
    if (skip.has(e)) continue;
    const segs = e.path.split('/');
    if (segs[0] !== root || segs.includes('..') || isAbsolute(e.path)) continue;
    const rel = segs.slice(1).join('/').replace(/\/$/, '');
    if (rel === '') continue;
    if (e.isSymlink) {
      add('symlink', e.path, 'symlinks are not allowed in the package');
      continue;
    }
    if (segs.slice(1).some((s) => HOOKS_SEGMENT.test(s))) add('hooks-present', e.path, 'lifecycle hooks make the plugin ineligible');
    const isRemoteConfig = (mcp || claude) && rel === mcpPath && !e.isDirectory;
    if (!isRemoteConfig && segs.slice(1).some((s) => MCP_SEGMENT.test(s))) {
      add('mcp-config-present', e.path, mcp || claude ? `the only MCP configuration allowed is the root ${mcpPath}` : 'MCP configuration is excluded from skills-only packages');
    }
    if (e.isDirectory) continue;
    files.set(rel, e.data ?? Buffer.alloc(0));
    if (rel === manifestPath) continue;
    if (isRemoteConfig) {
      // Byte-for-byte what this exporter writes: one server, our URL, no headers, no auth.
      // Bytes, not parsed values: JSON.parse keeps the last of two duplicate keys, so a
      // second server or a foreign URL hidden behind a duplicate would compare equal.
      if ((e.data ?? Buffer.alloc(0)).toString('utf8') !== mcpText) {
        add('mcp-config-unexpected', e.path, `${mcpPath} must declare exactly the server "${REMOTE_MCP_SERVER}" at ${REMOTE_MCP_URL}`);
      }
      continue;
    }
    if (neutral && rel === AGY_MCP_CONFIG_PATH) {
      // Byte-for-byte, for the same reason as mcp.json above.
      if ((e.data ?? Buffer.alloc(0)).toString('utf8') !== AGY_MCP_CONFIG_TEXT) {
        add('mcp-config-unexpected', e.path, `${AGY_MCP_CONFIG_PATH} must declare exactly the server "${REMOTE_MCP_SERVER}" at ${REMOTE_MCP_URL}`);
      }
      continue;
    }
    if (claude && (rel === 'README.md' || rel === 'LICENSE' || (repo && rel === CLAUDE_MARKETPLACE_PATH))) continue;
    if (rel === ICON_PATH && !neutral) {
      const svg = (e.data ?? Buffer.alloc(0)).toString('utf8');
      if (!startsWithSvgElement(svg)) add('icon-not-svg', e.path, 'the icon does not start with an <svg> element');
      else if (SVG_ACTIVE_CONTENT.test(svg)) add('icon-active-content', e.path, 'the icon carries script, an event handler or foreign content');
      continue;
    }
    const m = /^skills\/([^/]+)\/.+$/.exec(rel);
    if (!m || !allowed.has(m[1])) add('not-allowlisted', e.path, 'file does not belong to an allowlisted skill');
    // Skills are instructions; any other file type is a way to ship code or config.
    else if (!rel.endsWith('.md')) add('not-allowed-file-type', e.path, 'only Markdown files are allowed inside a skill directory');
  }

  const manifestBuf = files.get(manifestPath);
  if (!manifestBuf) {
    add('manifest-missing', `${root ?? '.'}/${manifestPath}`, `${manifestPath} missing`);
  } else {
    let manifest;
    try {
      manifest = JSON.parse(manifestBuf.toString('utf8'));
    } catch (err) {
      add('manifest-invalid', `${root}/${manifestPath}`, `not JSON: ${err.message}`);
    }
    if (manifest !== undefined && (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest))) {
      add('manifest-invalid', `${root}/${manifestPath}`, 'not a JSON object');
    } else if (manifest) {
      // Recursive, so `extensions.<namespace>.mcpServers` counts as well. For the
      // Claude edition this keeps the server declared once: in .mcp.json, never inline.
      const walk = (node, at) => {
        if (!node || typeof node !== 'object') return;
        for (const [k, val] of Object.entries(node)) {
          const where = `${at}/${k}`;
          if (FORBIDDEN_KEY.test(k)) {
            if (/^hooks$/i.test(k)) add('hooks-present', `${root}/${manifestPath}`, `manifest declares "${where}"`);
            else add('mcp-config-present', `${root}/${manifestPath}`, `manifest declares "${where}"`);
          }
          walk(val, where);
        }
      };
      walk(manifest, '');
      if (claude) {
        const problems = claudeManifestProblems(manifest, { name, repo, displayName });
        for (const p of problems) add(p.code, `${root}/${manifestPath}`, p.message);
        if (problems.length === 0 && expectedClaudeManifest) {
          const paths = manifestDifferencePaths(manifest, expectedClaudeManifest);
          if (paths.length > 0) {
            const shown = paths.slice(0, 5).join(', ');
            const remaining = paths.length > 5 ? ` +${paths.length - 5}` : '';
            add('manifest-unexpected', `${root}/${manifestPath}`, `${manifestPath} differs from the one this exporter writes (${shown}${remaining})`);
          }
        }
        const marketplace = files.get(CLAUDE_MARKETPLACE_PATH);
        // Byte-for-byte, as for .mcp.json: an entry can otherwise carry hooks or servers of its own.
        if (repo && marketplace && marketplace.toString('utf8') !== claudeMarketplaceText(expectedClaudeManifest ?? manifest, repo)) {
          add('marketplace-unexpected', `${root}/${CLAUDE_MARKETPLACE_PATH}`, `${CLAUDE_MARKETPLACE_PATH} differs from the one this exporter writes for ${repo}`);
        }
        const ref = manifest.icon;
        if (typeof ref !== 'string' || !files.has(ref.replace(/^\.\//, ''))) add('icon-missing', `${root}/${manifestPath}`, `"icon" names ${JSON.stringify(ref)}, a file the package does not carry`);
      } else {
        for (const msg of validateManifest(manifest, target === 'openai' && mcp)) add('manifest-schema', `${root}/plugin.json`, msg);
      }
      if (neutral && Object.hasOwn(manifest, 'extensions')) {
        const namespaces = manifest.extensions && typeof manifest.extensions === 'object' ? Object.keys(manifest.extensions).join(', ') : '';
        add('vendor-extension-present', `${root}/plugin.json`, `the vendor-neutral package carries no "extensions" (found: ${namespaces || 'empty'})`);
      }
      // The generic schema checks the type of each member. Kiro also uses
      // the strings to trigger activation. Reject empty entries and empty lists.
      if (neutral && skills.length > 0 && (
        !manifest.keywords?.length ||
        (Array.isArray(manifest.keywords) && manifest.keywords.some((k) => typeof k === 'string' && !k.trim()))
      )) {
        add('keywords-missing', `${root}/plugin.json`, 'Kiro Powers need a non-empty list of non-blank activation keywords');
      }
      const listing = claude || neutral ? undefined : manifest.extensions?.['com.openai']?.interface;
      if (!claude && !neutral) {
        // A package without any listing lacks all of these fields (#2254).
        const missing = LISTING_REQUIRED.filter((k) => typeof listing?.[k] !== 'string' || listing[k].trim() === '');
        if (missing.length > 0) add('listing-incomplete', `${root}/plugin.json`, `listing lacks ${missing.join(', ')}`);
      }
      if (mcp && !neutral) {
        // A plugin with an MCP server needs all four listing URLs and the review cases.
        const noUrl = LISTING_URL_KEYS.filter((k) => !/^https:\/\/[^\s@]+$/.test(listing?.[k] ?? ''));
        if (noUrl.length > 0) add('listing-incomplete', `${root}/plugin.json`, `listing lacks an HTTPS URL for ${noUrl.join(', ')}`);
        const review = manifest.extensions?.['com.openai']?.review;
        const cases = review?.test_cases;
        const count = (list) => (Array.isArray(list) ? list.length : 0);
        if (count(cases?.positive) !== 5 || count(cases?.negative) !== 3) {
          add('review-incomplete', `${root}/plugin.json`, `review needs exactly 5 positive and 3 negative test cases, found ${count(cases?.positive)} and ${count(cases?.negative)}`);
        }
        const notes = manifest.extensions?.['com.openai']?.publication?.release_notes;
        if (typeof notes !== 'string' || notes.trim() === '') add('review-incomplete', `${root}/plugin.json`, 'publication.release_notes missing');
      }
      for (const key of ['composerIcon', 'logo']) {
        const ref = listing?.[key];
        if (typeof ref === 'string' && !files.has(ref.replace(/^\.\//, ''))) add('icon-missing', `${root}/plugin.json`, `"${key}" names "${ref}", a file the package does not carry`);
      }
    }
  }

  if ((mcp || claude) && !files.has(mcpPath)) add('mcp-config-missing', `${root ?? '.'}/${mcpPath}`, `root ${mcpPath} missing`);
  if (neutral && !files.has(AGY_MCP_CONFIG_PATH)) add('mcp-config-missing', `${root ?? '.'}/${AGY_MCP_CONFIG_PATH}`, `root ${AGY_MCP_CONFIG_PATH} missing`);

  if (claude) {
    // The directory scan's rules (checklist § README and license, § Files in the plugin folder).
    for (const path of nonPortablePluginPaths(entries.map((e) => e.path))) {
      add('bad-entry-name', path, 'Claude plugin paths must be portable and use consistent capitalization');
    }
    const readme = files.get('README.md');
    const words = readme ? readme.toString('utf8').replace(/^(```|~~~)[\s\S]*?^\1/gm, '').split(/\s+/).filter((w) => /\w/.test(w)).length : 0;
    if (words < MIN_README_WORDS) add('readme-missing', `${root ?? '.'}/README.md`, `README has ${words} words outside code blocks (min ${MIN_README_WORDS})`);
    if (repo && !files.has(CLAUDE_MARKETPLACE_PATH)) add('marketplace-missing', `${root ?? '.'}/${CLAUDE_MARKETPLACE_PATH}`, `${CLAUDE_MARKETPLACE_PATH} missing`);
    if (readme && readme.toString('utf8') !== claudeReadme({ skills: readmeSkillsOf(files, skills), displayName: displayName ?? shownNameOf(files), name, repo })) {
      // Byte-for-byte: any other text could send a user to a foreign marketplace, server or command.
      add('readme-unexpected', `${root ?? '.'}/README.md`, 'README differs from the one this exporter writes for these skills, names and repository');
    }
    if (files.size > FILE_LIMIT) add('too-many-files', root ?? '.', `${files.size} files (max ${FILE_LIMIT})`);
    for (const [rel, buf] of files) {
      const limit = rel === ICON_PATH ? FILE_BYTE_LIMIT : TEXT_BYTE_LIMIT;
      if (buf.length >= limit) add('file-too-large', `${root}/${rel}`, `${buf.length} bytes (must be under ${limit})`);
      if (!isUtf8(buf) || buf.includes(0)) add('not-text', `${root}/${rel}`, 'this edition requires UTF-8 text without NUL bytes');
      const hit = CREDENTIAL_ENV.exec(buf.toString('utf8'));
      if (hit) add('credential-env', `${root}/${rel}`, `reads "${hit[0]}" from the environment; ask for it through userConfig instead`);
    }
  }

  const shipped = [...files.keys()].map((p) => /^skills\/([^/]+)\//.exec(p)?.[1]).filter(Boolean);
  if (shipped.length === 0) add('no-skills', `${root ?? '.'}/skills`, 'at least one skill is required');
  const skillNames = new Set([...allowed, ...shipped]);
  for (const name of [...skillNames].sort()) {
    const skillPath = `${root ?? '.'}/skills/${name}/SKILL.md`;
    const buf = files.get(`skills/${name}/SKILL.md`);
    if (!buf) {
      add('skill-md-missing', skillPath, 'SKILL.md missing');
      continue;
    }
    if (!claude && buf.length > MAX_CODEX_PROMPT_BYTES) {
      add('skill-prompt-too-large', skillPath,
        `Codex can truncate this skill (${buf.length} bytes including frontmatter, max ${MAX_CODEX_PROMPT_BYTES}). Shorten SKILL.md or move examples into a local reference.`);
    }
    const text = buf.toString('utf8');
    const fm = parseSkillFrontmatter(text);
    if (!fm.ok) {
      if (fm.missing) add('frontmatter-missing', skillPath, fm.error);
      else add('frontmatter-invalid', skillPath, `SKILL.md frontmatter is not valid YAML for this package: ${fm.error}`);
      continue;
    }
    for (const key of fm.data.keys()) {
      const k = String(key);
      if (claude && VERIFIED_ONLY_SKILL_KEYS.has(k)) add('frontmatter-verified-only', skillPath, `SKILL.md frontmatter key "${k}" is accepted by the Claude directory only from Verified organisations`);
      if (!FORBIDDEN_KEY.test(k)) continue;
      if (/^hooks$/i.test(k)) add('hooks-present', skillPath, `SKILL.md frontmatter declares "${k}"`);
      else add('mcp-config-present', skillPath, `SKILL.md frontmatter declares "${k}"`);
    }
    const rawName = fm.data.get('name');
    const rawDesc = fm.data.get('description');
    const fmName = typeof rawName === 'string' ? rawName.trim() : '';
    const desc = typeof rawDesc === 'string' ? rawDesc.trim() : '';
    if (fmName === '') add('frontmatter-name', skillPath, 'frontmatter "name" missing or not a string');
    else if (fmName !== name) add('frontmatter-name', skillPath, `frontmatter name "${fmName}" differs from directory "${name}"`);
    if (typeof rawDesc === 'string' && /[\r\n]/.test(rawDesc)) add('frontmatter-description-multiline', skillPath, 'frontmatter "description" must be a single line once parsed');
    else if (desc === '') add('frontmatter-description', skillPath, 'frontmatter "description" missing or not a string');
    else if (desc.length > MAX_DESCRIPTION) add('description-too-long', skillPath, `description has ${desc.length} chars (max ${MAX_DESCRIPTION})`);
    const qualified = `${pluginName}:${fmName || name}`;
    if (qualified.length > MAX_QUALIFIED_NAME) add('qualified-name-too-long', skillPath, `"${qualified}" has ${qualified.length} chars (max ${MAX_QUALIFIED_NAME})`);
    if (fm.body.trim() === '') add('empty-body', skillPath, 'SKILL.md body is empty');
    for (const inc of allowed.has(name) ? (includes[name] ?? []) : []) {
      if (!files.has(`skills/${name}/${inc.to}`)) add('include-missing', `${root}/skills/${name}/${inc.to}`, `declared include of "${inc.from}" is missing`);
      for (const [rel, buf] of files) {
        if (rel.startsWith(`skills/${name}/`) && rel.endsWith('.md') && buf.toString('utf8').includes(inc.from)) {
          add('include-unrewritten', `${root}/${rel}`, `still points at "${inc.from}", a file the package does not carry; expected "${inc.to}"`);
        }
      }
    }
  }
  if (expectedFiles && v.length === 0) {
    const expected = new Map(expectedFiles.map((f) => [f.path, f.data]));
    if (root !== pluginName) add('source-mismatch', root, 'plugin root differs from the source export');
    for (const path of new Set([...files.keys(), ...expected.keys()])) {
      if (!isDeepStrictEqual(files.get(path), expected.get(path))) {
        add('source-mismatch', `${root}/${path}`, 'file missing, unexpected or different from the source export');
      }
    }
  }
  return v;
}

/**
 * The target selects the schema, never an untrusted input manifest. The only
 * accepted OpenAI mcp.json is byte-identical to the schema-checked value below.
 *
 * @returns {Promise<(m: unknown, openaiMcp?: boolean) => string[]>} error messages, empty when valid
 */
export async function loadManifestValidator() {
  const ajv = await getAjv2020({ allErrors: true, strict: false });
  const standard = ajv.compile(JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')));
  const compileRemote = () => {
    const schema = JSON.parse(readFileSync(join(HERE, 'mcp-1.1.0.schema.json'), 'utf8'));
    if (!ajv.validate(schema, OPENAI_MCP_CONFIG)) throw new Error(`OpenAI mcp.json violates Agent Plugins 1.1.0: ${ajv.errorsText()}`);
    return ajv.compile(JSON.parse(readFileSync(join(HERE, 'plugin-1.1.0.schema.json'), 'utf8')));
  };
  let remote;
  return (m, openaiMcp = false) => {
    const validate = openaiMcp ? (remote ??= compileRemote()) : standard;
    return validate(m) ? [] : (validate.errors ?? []).map(
      (e) => `${e.instancePath || '/'} ${e.message}${e.params?.additionalProperty ? `: "${e.params.additionalProperty}"` : ''}`,
    );
  };
}

/**
 * Read a built package directory (the container holding the plugin root, or
 * the plugin root itself) into entries for {@link validateEntries}.
 *
 * @param {string} dir
 * @returns {Array<{path: string, data: Buffer|null, isSymlink: boolean}>}
 */
export function readPackageDir(dir) {
  const abs = resolve(dir);
  // A plugin root has plugin.json (or .claude-plugin/plugin.json) at top; validate it as the single root.
  let base = abs;
  let prefix = '';
  for (const manifest of ['plugin.json', CLAUDE_MANIFEST_PATH]) {
    try {
      lstatSync(join(abs, ...manifest.split('/')));
      base = dirname(abs);
      prefix = `${relative(base, abs)}/`;
      break;
    } catch {
      /* not this layout; a container directory when neither matches */
    }
  }
  const scanRoot = prefix ? abs : base;
  // A clone of the published edition carries git metadata (`.git/`, or a
  // `.git` file in a worktree) at its top; the directory reads the repository
  // through GitHub and never sees it (#2300). Only that one top-level name.
  return listTree(scanRoot, { skipTopLevel: ['.git'] }).map((f) => ({
    path: `${prefix}${f.path}`,
    data: f.isSymlink ? null : readFileSync(f.abs),
    isSymlink: f.isSymlink,
  }));
}

/**
 * Validate a build directory or a `.zip` file.
 *
 * @param {string} pkgPath
 * @param {{ skills?: string[], includes?: Record<string, Include[]>, mcp?: boolean, target?: string, name?: string, repo?: string, displayName?: string, expectedFiles?: ReturnType<typeof collectPackageFiles> }} [opts]
 * @returns {Promise<Array<{code: string, path: string, message: string}>>}
 */
export async function validatePackage(pkgPath, { skills = selectSkills(), includes = selectIncludes(), mcp = false, target = 'openai', name = PLUGIN_NAME, repo, displayName, expectedFiles } = {}) {
  const validateManifest = await loadManifestValidator();
  const expectedClaudeManifest = target === 'claude' ? buildClaudeManifest({ name, repo, displayName }) : undefined;
  const ctx = { skills, validateManifest, includes, mcp, target, name, repo, displayName, expectedClaudeManifest, expectedFiles };
  try {
    const stat = lstatSync(pkgPath);
    if (stat.isDirectory()) return validateEntries(readPackageDir(pkgPath), ctx);
    if (!stat.isFile()) throw new NonRegularFileError(pkgPath);
    if (!/\.zip$/i.test(pkgPath) && !hasZipMagic(pkgPath)) {
      return [{ code: 'zip-malformed', path: pkgPath, message: 'not a directory and not a zip archive' }];
    }
    return validateEntries(readZip(readFileSync(pkgPath)), ctx);
  } catch (err) {
    if (err instanceof NonRegularFileError) return [{ code: 'not-regular-file', path: err.path, message: err.message }];
    if (err instanceof ZipFormatError) return [{ code: 'zip-malformed', path: pkgPath, message: err.message }];
    throw err;
  }
}

/** @returns {boolean} whether the file starts with a local-header or empty-archive signature */
function hasZipMagic(file) {
  const head = Buffer.alloc(4);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, head, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  return head.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04])) || head.equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
}
