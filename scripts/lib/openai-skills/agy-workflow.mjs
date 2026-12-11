/**
 * agy-workflow.mjs — reshape the full Claude edition (claude-full) into a
 * plugin that Antigravity (`agy`) loads without dropping parts of it (#2425).
 *
 * Measured with agy 1.5.22 (2026-12-08) on the unchanged claude-full output:
 * every agent is rejected because `tools` is a string instead of a YAML list,
 * SKILL.md bodies above 24 000 bytes are cut, rules without a `trigger` are
 * rejected, commands are never loaded. The transforms below are pure (text or
 * file list in, text or change plan out); only {@link buildAgyWorkflow} touches
 * the file system.
 */

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { parseAgentFrontmatter } from '../agent-frontmatter.mjs';
import { renameSyncWithRetry } from '../io.mjs';
import { AGY_MCP_CONFIG_PATH, collectPackageFiles, DEFAULT_REPO_ROOT, ExportRefusedError, PLUGIN_NAME, SCHEMA_URL,
  assertSafeOutDir } from './package.mjs';

export const AGY_WORKFLOW_OUT_DIR = join('.orchestrator', 'tmp', 'agy-workflow');
// agy 1.5.22 truncates a SKILL.md body (bytes after the closing `---`) above
// this size; confirmed again by `agy validate --strict` on 2026-12-08.
// Revisit when agy raises or drops the limit.
export const AGY_BODY_LIMIT = 24000;
export const CONTINUED_HEADING = '## Continued in other files';

const bytes = (text) => Buffer.byteLength(text, 'utf8');

/**
 * Split a Markdown file into its frontmatter block and body. `head` runs up to
 * and including the line break after the closing `---`; `head + body` is the
 * input, byte for byte.
 * @param {string} text
 * @returns {{ head: string, frontmatter: string, body: string } | null} null without a frontmatter block on line 1
 */
export function splitFrontmatter(text) {
  const open = /^---[ \t]*\r?\n/.exec(text);
  if (!open) return null;
  const close = /^---[ \t]*(?:\r?\n|$)/m;
  const rest = text.slice(open[0].length);
  const m = close.exec(rest);
  if (!m) return null;
  const end = open[0].length + m.index + m[0].length;
  return { head: text.slice(0, end), frontmatter: rest.slice(0, m.index), body: text.slice(end) };
}

/**
 * Byte offsets of the lines in `text` that start with `prefix`, skipping lines
 * inside ``` or ~~~ fenced code blocks.
 * @param {string} text
 * @param {string} prefix e.g. '## '
 * @returns {number[]}
 */
function headingOffsets(text, prefix) {
  const offsets = [];
  let fence = null;
  let pos = 0;
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const end = nl === -1 ? text.length : nl + 1;
    const line = text.slice(pos, end);
    const marker = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      // A closing fence: the same character, at least as long, nothing after it.
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && line.trim() === marker[1]) fence = null;
    } else if (marker) {
      fence = marker[1];
    } else if (line.startsWith(prefix)) {
      offsets.push(pos);
    }
    pos = end;
  }
  return offsets;
}

/** Cut `text` at `offsets` into consecutive pieces; the pieces join to `text`. */
function cutAt(text, offsets) {
  const points = [0, ...offsets.filter((o) => o > 0), text.length];
  const pieces = [];
  for (let i = 0; i < points.length - 1; i++) pieces.push(text.slice(points[i], points[i + 1]));
  return pieces;
}

const titleOf = (section) => section.slice(3, section.indexOf('\n') === -1 ? undefined : section.indexOf('\n')).trim();

/**
 * The section appended to a shortened SKILL.md body: per file, the H2 titles
 * it carries.
 * @param {Array<{ name: string, titles: string[] }>} files
 * @param {boolean} newlineFirst whether the kept body lacks a final line break
 */
function continuedSection(files, newlineFirst) {
  const lines = files.map(({ name, titles }) => `- [${name}](${name}): ${titles.join('; ')}`);
  return `${newlineFirst ? '\n' : ''}\n${CONTINUED_HEADING}\n\nThese sections are part of this skill. Read the file before acting on any of them.\n\n${lines.join('\n')}\n`;
}

/**
 * Split a SKILL.md whose body exceeds `limit` bytes at H2 boundaries (outside
 * fenced code). SKILL.md keeps the frontmatter, the text before the first H2
 * and as many leading sections as fit together with the
 * {@link CONTINUED_HEADING} section; the rest goes to `continued-1.md`, … in
 * the same directory, each at most `limit` bytes. An H2 section larger than
 * `limit` is split at its H3 boundaries. Lossless: the kept body followed by
 * every continued file is the original body, byte for byte.
 *
 * @param {string} text the whole SKILL.md
 * @param {{ label?: string, limit?: number }} [opts] `label` names the skill in errors
 * @returns {null | { skill: string, kept: string, continuedSection: string, continued: Array<{ name: string, text: string, titles: string[] }> }}
 *   null when the body fits
 * @throws {ExportRefusedError} when a piece cannot be brought under `limit`
 */
export function splitSkillBody(text, { label = 'SKILL.md', limit = AGY_BODY_LIMIT } = {}) {
  const parts = splitFrontmatter(text) ?? { head: '', body: text };
  const { head, body } = parts;
  if (bytes(body) <= limit) return null;
  const [preamble, ...sections] = cutAt(body, headingOffsets(body, '## '));
  const firstIsSection = body.startsWith('## ');
  /** @type {Array<{ text: string, title: string|null, part: number }>} */
  const units = [{ text: firstIsSection ? '' : preamble, title: null, part: 0 }];
  for (const section of firstIsSection ? [preamble, ...sections] : sections) {
    const title = titleOf(section);
    if (bytes(section) <= limit) {
      units.push({ text: section, title, part: 0 });
      continue;
    }
    const pieces = cutAt(section, headingOffsets(section, '### '));
    pieces.forEach((piece, part) => {
      if (bytes(piece) > limit) {
        throw new ExportRefusedError(`${label}: section "## ${title}" has a part of ${bytes(piece)} bytes without a ### boundary below the agy limit of ${limit} bytes; split it in the source`);
      }
      units.push({ text: piece, title, part });
    });
  }
  if (bytes(units[0].text) > limit) {
    throw new ExportRefusedError(`${label}: the text before the first ## heading is ${bytes(units[0].text)} bytes, above the agy limit of ${limit} bytes`);
  }
  const pack = (rest) => {
    const files = [];
    let current = [];
    for (const unit of rest) {
      if (current.length && bytes(current.map((u) => u.text).join('')) + bytes(unit.text) > limit) {
        files.push(current);
        current = [];
      }
      current.push(unit);
    }
    if (current.length) files.push(current);
    return files.map((group, i) => {
      const titles = [];
      for (const u of group) {
        const shown = group.some((g) => g.title === u.title && g.part === 0) ? u.title : `${u.title} (continued)`;
        if (u.title !== null && !titles.includes(shown)) titles.push(shown);
      }
      return { name: `continued-${i + 1}.md`, text: group.map((u) => u.text).join(''), titles };
    });
  };
  for (let k = units.length - 1; k >= 1; k--) {
    const kept = units.slice(0, k).map((u) => u.text).join('');
    const continued = pack(units.slice(k));
    const section = continuedSection(continued, kept !== '' && !kept.endsWith('\n'));
    if (bytes(kept) + bytes(section) <= limit) return { skill: head + kept + section, kept, continuedSection: section, continued };
  }
  throw new ExportRefusedError(`${label}: the text before the first ## heading plus the "${CONTINUED_HEADING}" section exceeds the agy limit of ${limit} bytes`);
}

const PLAIN_TOOL = /^[A-Za-z][A-Za-z0-9_.()*:/-]*$/;
const YAML_KEYWORD = /^(?:y|yes|n|no|true|false|on|off|null)$/i;

/** One YAML block-list item: plain when unambiguous, otherwise single-quoted. */
function yamlItem(value) {
  if (PLAIN_TOOL.test(value) && !value.endsWith(':') && !YAML_KEYWORD.test(value)) return value;
  return `'${value.replace(/'/g, "''")}'`;
}

/** Split a comma list at depth 0, so `Bash(a, b)` stays one entry. */
function splitTools(raw) {
  const items = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '(') depth++;
    else if (raw[i] === ')') depth = Math.max(0, depth - 1);
    else if (raw[i] === ',' && depth === 0) {
      items.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  items.push(raw.slice(start));
  return items.map((s) => s.trim()).filter(Boolean);
}

/**
 * Rewrite an agent's `tools:` frontmatter line as a YAML block list (agy reads
 * `tools` as `[]string`). Every element stays as written; all other lines stay.
 * Text without frontmatter or without a one-line `tools` value is returned as is.
 * @param {string} text agent Markdown
 * @returns {string}
 */
export function agentToolsAsList(text) {
  const parsed = parseAgentFrontmatter(text);
  const parts = splitFrontmatter(text);
  if (!parsed.ok || !parts) return text;
  let raw = parsed.frontmatter.tools;
  if (!raw || raw === '__BLOCK_SCALAR__') return text;
  const quoted = /^(['"])(.*)\1$/.exec(raw);
  if (quoted) raw = quoted[2];
  let items;
  try {
    items = raw.startsWith('[') ? JSON.parse(raw) : splitTools(raw);
  } catch {
    // A YAML flow list such as `[Read, Grep]` is not JSON; no source agent uses it.
    throw new ExportRefusedError(`tools in bracket form is not a JSON array: ${raw}; write it as "tools: Read, Grep"`);
  }
  const eol = parts.head.includes('\r\n') ? '\r\n' : '\n';
  const list = ['tools:', ...items.map((item) => `  - ${yamlItem(String(item))}`)].join(eol);
  const frontmatter = parts.frontmatter.replace(/^tools:[^\r\n]*/m, () => list);
  return parts.head.replace(parts.frontmatter, () => frontmatter) + parts.body;
}

// agy 1.5.22 skips an agent whose `model` is not one of its tier aliases
// ("flash_lite", "flash", "pro"; measured with `agy plugin validate --strict`,
// 2026-12-08). Claude tiers map to the agy tier of the same rank.
export const AGY_MODEL_TIERS = { opus: 'pro', sonnet: 'flash', haiku: 'flash_lite' };

/**
 * Map an agent's `model:` frontmatter line to an agy tier alias. Any other
 * value (`inherit`, a pinned model ID) loses the line, so the agent loads
 * with agy's default model instead of being skipped.
 * @param {string} text agent Markdown
 * @returns {{ text: string, dropped: string|null }} `dropped`: the removed value
 */
export function agentModelForAgy(text) {
  const parts = splitFrontmatter(text);
  const line = parts && /^model:[ \t]*([^\r\n]*?)[ \t]*(?:\r?\n|$)/m.exec(parts.frontmatter);
  if (!line) return { text, dropped: null };
  const value = line[1].replace(/^(['"])(.*)\1$/, '$2');
  const tier = Object.hasOwn(AGY_MODEL_TIERS, value) ? AGY_MODEL_TIERS[value] : null;
  const eol = line[0].endsWith('\r\n') ? '\r\n' : line[0].endsWith('\n') ? '\n' : '';
  const frontmatter = parts.frontmatter.slice(0, line.index) + (tier ? `model: ${tier}${eol}` : '') +
    parts.frontmatter.slice(line.index + line[0].length);
  return { text: parts.head.replace(parts.frontmatter, () => frontmatter) + parts.body, dropped: tier ? null : value };
}

const SOURCE_HEAD =/^<!-- source:[^\n]*-->[ \t]*\r?\n/;

/**
 * Give a rule `trigger: manual` (agy rejects a rule without a valid trigger).
 * An existing frontmatter gains or replaces the key; otherwise a new block goes
 * on line 1. A leading `<!-- source: … -->` line moves directly behind the
 * closing `---`.
 * @param {string} text rule Markdown
 * @returns {string}
 */
export function addManualTrigger(text) {
  const source = SOURCE_HEAD.exec(text);
  const rest = source ? text.slice(source[0].length) : text;
  const sourceLine = source ? source[0] : '';
  const parts = splitFrontmatter(rest);
  if (!parts) return `---\ntrigger: manual\n---\n${sourceLine}${rest}`;
  const lines = parts.frontmatter === '' ? [] : parts.frontmatter.split('\n');
  const at = lines.findIndex((line) => /^trigger:/.test(line));
  if (at === -1) lines.push('trigger: manual');
  else lines[at] = 'trigger: manual';
  return `---\n${lines.join('\n')}\n---\n${sourceLine}${parts.body}`;
}

/**
 * A command as a skill: frontmatter `name` and the command's `description`
 * (the raw YAML scalar, unchanged), body unchanged.
 * @param {string} name command file name without `.md`
 * @param {string} text command Markdown
 * @returns {string}
 * @throws {ExportRefusedError} without frontmatter or a one-line description
 */
export function commandToSkill(name, text) {
  const parsed = parseAgentFrontmatter(text);
  const parts = splitFrontmatter(text);
  const description = parsed.ok ? parsed.frontmatter.description : undefined;
  if (!parts || !description || description === '__BLOCK_SCALAR__') {
    throw new ExportRefusedError(`commands/${name}.md: needs frontmatter with a one-line description to become a skill`);
  }
  return `---\nname: ${name}\ndescription: ${description}\n---\n${parts.body}`;
}

/**
 * Plan the agy reshaping of a claude-full output.
 * @param {string[]} paths every file of the output, POSIX-relative to its root
 * @param {(path: string) => string} read file text by path
 * @param {{ limit?: number }} [opts]
 * @returns {{ writes: Map<string, string>, removes: string[], report: { agents: string[], agent_models_dropped: Array<{ agent: string, model: string }>, rules: string[], command_skills: string[], split_skills: Array<{ skill: string, files: string[] }> } }}
 * @throws {ExportRefusedError} on a name collision or an unsplittable skill
 */
export function planAgyChanges(paths, read, { limit = AGY_BODY_LIMIT } = {}) {
  const present = new Set(paths);
  const writes = new Map();
  const removes = new Set();
  const report = { agents: [], agent_models_dropped: [], rules: [], command_skills: [], split_skills: [] };
  const change = (path, before, after, list) => {
    if (after === before) return;
    writes.set(path, after);
    list?.push(path);
  };
  for (const path of [...paths].sort()) {
    if (/^agents\/[^/]+\.md$/.test(path)) {
      const before = read(path);
      let listed;
      try {
        listed = agentToolsAsList(before);
      } catch (err) {
        throw new ExportRefusedError(`${path}: ${err.message}`);
      }
      const model = agentModelForAgy(listed);
      if (model.dropped !== null) report.agent_models_dropped.push({ agent: path, model: model.dropped });
      change(path, before, model.text, report.agents);
    } else if (/^rules\/[^/]+\.md$/.test(path)) {
      const before = read(path);
      change(path, before, addManualTrigger(before), report.rules);
    } else if (path.startsWith('commands/')) {
      removes.add(path);
      const command = /^commands\/([^/]+)\.md$/.exec(path);
      if (!command) continue;
      const dir = `skills/${command[1]}/`;
      if (paths.some((p) => p.startsWith(dir)) || [...writes.keys()].some((p) => p.startsWith(dir))) {
        throw new ExportRefusedError(`commands/${command[1]}.md: ${dir} already exists; the command cannot become a skill`);
      }
      writes.set(`${dir}SKILL.md`, commandToSkill(command[1], read(path)));
      report.command_skills.push(command[1]);
    } else if (path === 'hooks/hooks.json') {
      // BV-004: hook registration does not ship. Payload, cwd and plugin root of a
      // hook run in agy are unmeasured, and a failing PreToolUse hook can block
      // every tool call; the adapter belongs to #2423. The hook scripts stay as
      // runtime assets. Revisit: when #2423 has an agy adapter or an agy run
      // proves payload and cwd.
      removes.add(path);
    }
  }
  const skills = [...new Set([...paths, ...writes.keys()])].filter((p) => /^skills\/[^/]+\/SKILL\.md$/.test(p)).sort();
  for (const path of skills) {
    const split = splitSkillBody(writes.get(path) ?? read(path), { label: path, limit });
    if (!split) continue;
    writes.set(path, split.skill);
    const dir = path.slice(0, -'SKILL.md'.length);
    for (const { name, text } of split.continued) {
      if (present.has(dir + name) || writes.has(dir + name)) {
        throw new ExportRefusedError(`${dir}${name} already exists; cannot split ${path}`);
      }
      writes.set(dir + name, text);
    }
    report.split_skills.push({ skill: path, files: split.continued.map(({ name }) => dir + name) });
  }
  return { writes, removes: [...removes].sort(), report };
}

/** Every file below `root`, POSIX-relative; refuses symlinks. */
function listFiles(root, prefix = '') {
  const files = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new ExportRefusedError(`${rel}: symlink in the claude-full output`);
    if (entry.isDirectory()) files.push(...listFiles(root, rel));
    else files.push(rel);
  }
  return files;
}

/**
 * Whether `dir` is an earlier agy-workflow export: a real directory with the
 * neutral root plugin.json (our schema and name, no `extensions`),
 * mcp_config.json and .claude-plugin/plugin.json, and neither
 * hooks/hooks.json nor commands/.
 * @param {string} dir
 * @returns {boolean}
 */
export function isPreviousAgyExport(dir) {
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    const manifest = JSON.parse(readFileSync(join(dir, 'plugin.json'), 'utf8'));
    if (manifest?.$schema !== SCHEMA_URL || manifest.name !== PLUGIN_NAME || Object.hasOwn(manifest, 'extensions')) return false;
    if (!lstatSync(join(dir, AGY_MCP_CONFIG_PATH)).isFile() || !lstatSync(join(dir, '.claude-plugin', 'plugin.json')).isFile()) return false;
    return !existsSync(join(dir, 'hooks', 'hooks.json')) && !existsSync(join(dir, 'commands'));
  } catch {
    return false;
  }
}

/**
 * Build the agy plugin into `<outDir>/session-orchestrator/`: the claude-full
 * output, built in a staging directory, reshaped by {@link planAgyChanges},
 * plus the root plugin.json, mcp.json and mcp_config.json of the agent-plugin
 * target. An existing root is only replaced when it is an earlier agy-workflow
 * export; the swap keeps the old export when it fails.
 * @param {string} repoRoot
 * @param {string} outDir
 * @param {{ repo?: string }} [opts] `repo` is passed to buildClaudeFull
 */
export async function buildAgyWorkflow(repoRoot, outDir, { repo } = {}) {
  assertSafeOutDir(outDir, { guardedRoots: [DEFAULT_REPO_ROOT, repoRoot, homedir()] });
  const root = join(outDir, PLUGIN_NAME);
  const exists = existsSync(root) || (() => { try { return lstatSync(root).isSymbolicLink(); } catch { return false; } })();
  if (exists && !isPreviousAgyExport(root)) {
    throw new ExportRefusedError(`refusing to replace ${root}: it is not an earlier agy-workflow export; move it away or pick another --out`);
  }
  mkdirSync(outDir, { recursive: true });
  const staging = mkdtempSync(join(outDir, `.${PLUGIN_NAME}.agy-build-`));
  try {
    const staged = join(staging, PLUGIN_NAME);
    const { buildClaudeFull } = await import('./claude-full.mjs');
    const claudeFull = await buildClaudeFull(repoRoot, staged, { repo });
    const paths = listFiles(staged);
    const { writes, removes, report } = planAgyChanges(paths, (p) => readFileSync(join(staged, p), 'utf8'));
    // The root manifests of the agent-plugin target, from the same function.
    // BV-004: the local stdio MCP server (scripts/mcp-server.mjs, declared in
    // .claude-plugin/plugin.json) stays out of mcp_config.json: it reads the
    // project from its cwd, which is unmeasured in agy. Revisit: when an agy run
    // proves the server's cwd or the server takes the project as an argument.
    const manifests = collectPackageFiles({ repoRoot, target: 'agent-plugin', skills: [], includes: {} });
    for (const { path, data } of manifests) {
      if (paths.includes(path) || writes.has(path)) throw new ExportRefusedError(`${path}: already in the claude-full output`);
      writes.set(path, data.toString('utf8'));
    }
    for (const path of removes) unlinkSync(join(staged, path));
    if (removes.some((p) => p.startsWith('commands/'))) rmEmptyDirs(join(staged, 'commands'));
    for (const [path, text] of writes) {
      const target = join(staged, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, text);
    }
    if (exists) {
      const trash = mkdtempSync(join(outDir, `.${PLUGIN_NAME}.agy-old-`));
      const parked = join(trash, PLUGIN_NAME);
      renameSyncWithRetry(root, parked);
      try {
        renameSyncWithRetry(staged, root);
      } catch (err) {
        try {
          renameSyncWithRetry(parked, root);
        } catch (restoreErr) {
          // Keep the trash dir: it now holds the only copy of the old export.
          throw new Error(`replacing ${root} failed and the earlier export could not be moved back; it is at ${parked}`, { cause: restoreErr });
        }
        rmSync(trash, { recursive: true, force: true });
        throw err;
      }
      rmSync(trash, { recursive: true, force: true });
    } else {
      renameSyncWithRetry(staged, root);
    }
    return {
      ok: claudeFull.ok, root, target: 'agy-workflow', total_files: listFiles(root).length,
      agy: { ...report, removed: removes, root_manifests: manifests.map((f) => f.path) },
      claude_full: claudeFull,
    };
  } finally {
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
}

/** Remove `dir` and its empty subdirectories, bottom-up; refuses if a file remains. */
function rmEmptyDirs(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) rmEmptyDirs(join(dir, entry.name));
  }
  rmdirSync(dir);
}
