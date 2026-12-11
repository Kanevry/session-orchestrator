#!/usr/bin/env node
/**
 * generate-pi-prompts.mjs — build Pi prompt-template wrappers for commands/*.md.
 *
 * Pi prompt templates expand `$@`; Session Orchestrator command files use the
 * cross-harness `$ARGUMENTS` placeholder. The generated wrapper keeps one
 * maintained command source while giving Pi a native prompt entry per command.
 *
 * `pi/prompts/` is generated from the UNION of two sources: every
 * `commands/*.md`, plus every skill whose frontmatter carries an explicit
 * `user-invocable: true`. The second source exists because the operator-facing
 * slash-command marker moved INTO the skill frontmatter when the command bodies
 * were folded into their same-named `skills/<name>/SKILL.md`. A name present in
 * both sources is a generator ERROR, not a precedence question — two documents
 * claiming one public `/name` is a merge that did not finish.
 *
 * Usage:
 *   node scripts/generate-pi-prompts.mjs
 *   node scripts/generate-pi-prompts.mjs --check
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isUserInvocableSkill } from './lib/user-invocable-skills.mjs';
import { listCommandFiles, listSkillDirs, parseFrontmatter } from './lib/plugin-surface.mjs';

const __filename = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(__filename);
const ROOT = path.dirname(SCRIPT_DIR);
const COMMANDS_DIR = path.join(ROOT, 'commands');
const SKILLS_DIR = path.join(ROOT, 'skills');
const PROMPTS_DIR = path.join(ROOT, 'pi', 'prompts');
const CHECK_ONLY = process.argv.includes('--check');
const DESCRIPTION_MAX = 1024;

/** @see generate-cursor-adapter.mjs — same allow-list, same reasoning. */
const YAML_SCALAR_LOOKALIKE = /^(?:true|false|yes|no|on|off|null|nan|[-+]?\.?inf|~)$/i;
const YAML_PLAIN_SAFE = /^[A-Za-z0-9_][A-Za-z0-9 _.,()/-]*$/;

/**
 * Render a frontmatter VALUE as YAML. `argument-hint`'s canonical authored form
 * (`[mode] [--flag]`) is a YAML flow SEQUENCE when emitted bare — GH#54, which
 * made Copilot CLI >= 1.0.65 silently drop the file.
 *
 * @param {unknown} value
 * @returns {string|null} the YAML scalar, or `null` when there is nothing to emit
 */
function yamlQuote(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value);
  if (text.trim() === '') return null;
  if (text !== text.trim()) return JSON.stringify(text);
  if (!YAML_PLAIN_SAFE.test(text)) return JSON.stringify(text);
  if (YAML_SCALAR_LOOKALIKE.test(text)) return JSON.stringify(text);
  if (/^\d/.test(text)) return JSON.stringify(text);
  return text;
}

function frontmatterLine(key, value) {
  if (value === undefined || value === '' || value === null) return null;
  return `${key}: ${value}`;
}

function clampDescription(text) {
  const collapsed = String(text || '').replace(/\s+/g, ' ').trim();
  if (collapsed.length <= DESCRIPTION_MAX) return collapsed;
  return collapsed.slice(0, DESCRIPTION_MAX - 1).trimEnd() + '…';
}

/**
 * Skills that declare themselves operator-facing slash commands.
 *
 * The predicate is `isUserInvocableSkill` from `scripts/lib/user-invocable-skills.mjs`
 * (absent key = invocable, as Claude Code reads it — #1515; values via `isUserInvocableValue`)
 * — the ONE normaliser for this marker, shared with the Cursor and Codex
 * generators and with every counter. A local copy here is how the quoted-value
 * disagreement arose (`"true"`: wrapper generated on two adapters, counted by
 * neither counter, crash on the third).
 *
 * @returns {string[]} skill names, sorted
 */
function userInvocableSkills() {
  return listSkillDirs(ROOT).filter((name) => {
    const file = path.join(SKILLS_DIR, name, 'SKILL.md');
    const fields = parseFrontmatter(readFileSync(file, 'utf8'));
    return isUserInvocableSkill(fields, file);
  });
}

/**
 * Skills a command file hands over to through Claude Code's Skill tool
 * ("Invoke `session-orchestrator:<name>` via the `Skill` tool"). Pi has no
 * Skill tool, so the wrapper has to name the skill file itself.
 *
 * Measured in the EDIH rehearsal of run 0 (2026-12-03, #2267, not a recorded
 * run): with the wrapper pointing only at `commands/session.md`, the model read
 * that file and planned on its own in 7 of 7 runs. That count includes two runs
 * with a system-prompt line mapping the Skill tool onto a file read. The
 * `/go` and `/close` wrappers, which point straight at a SKILL.md, worked in 4 of 4.
 *
 * @param {string} body command file content
 * @returns {string[]} skill names in order of first mention
 */
function skillToolHandoffs(body) {
  const names = [];
  const pattern = /Invoke\s+\*{0,2}`session-orchestrator:([a-z0-9-]+)`\s+via the\s+`?Skill`?\s+tool/gi;
  for (const match of String(body).matchAll(pattern)) {
    if (!names.includes(match[1])) names.push(match[1]);
  }
  return names;
}

function renderWrapper(name, definitionPath, description, argumentHint, handoffs = []) {
  const frontmatter = [
    '---',
    frontmatterLine('description', yamlQuote(clampDescription(description))),
    frontmatterLine('argument-hint', yamlQuote(argumentHint)),
    '---',
  ].filter(Boolean).join('\n');

  const read = `Read \`${definitionPath}\` under the Session Orchestrator package root given in your system prompt and follow it exactly.`;
  const steps = handoffs.length === 0
    ? read
    : [
      `1. ${read}`,
      ...handoffs.map((skill, index) => `${index + 2}. Pi has no Skill tool. Where that file says to invoke \`session-orchestrator:${skill}\` via the Skill tool, read \`skills/${skill}/SKILL.md\` under the Session Orchestrator package root in full and follow it exactly. Do not make a plan of your own instead.`),
    ].join('\n');

  // Pi substitutes the placeholder in this wrapper too, so the wrapper never
  // spells it: with empty arguments the literal form rendered as "references ``".
  return `${frontmatter}

# /${name}

${steps}

Arguments: $@

When the file references the ARGUMENTS placeholder, substitute the arguments above. Keep all Session Orchestrator platform fallbacks intact.
`;
}

function renderPrompt(commandFile) {
  const commandPath = path.join(COMMANDS_DIR, commandFile);
  const commandName = commandFile.replace(/\.md$/, '');
  const body = readFileSync(commandPath, 'utf8');
  const fields = parseFrontmatter(body);
  return renderWrapper(commandName, `commands/${commandFile}`, fields.description, fields['argument-hint'], skillToolHandoffs(body));
}

/**
 * A `pi/prompts/<name>.md` wrapper for a skill that IS the slash command
 * (`user-invocable: true`). Same contract as {@link renderPrompt}, pointing at
 * the skill body instead of a command file.
 *
 * @param {string} skillName
 * @returns {string}
 */
function renderSkillPrompt(skillName) {
  const skillPath = path.join(SKILLS_DIR, skillName, 'SKILL.md');
  const fields = parseFrontmatter(readFileSync(skillPath, 'utf8'));
  const description = fields.description || `Session Orchestrator skill: ${skillName}`;
  return renderWrapper(skillName, `skills/${skillName}/SKILL.md`, description, fields['argument-hint']);
}

/**
 * The expected `pi/prompts/` set: every `commands/*.md` PLUS every skill marked
 * `user-invocable: true`.
 *
 * @returns {Map<string, string>} file name -> content, sorted by file name
 * @throws {Error} when one public name is claimed by both sources
 */
function expectedPrompts() {
  const prompts = new Map();
  for (const commandFile of listCommandFiles(ROOT)) {
    prompts.set(commandFile, renderPrompt(commandFile));
  }

  const collisions = [];
  for (const skillName of userInvocableSkills()) {
    const fileName = `${skillName}.md`;
    if (prompts.has(fileName)) {
      collisions.push(skillName);
      continue;
    }
    prompts.set(fileName, renderSkillPrompt(skillName));
  }
  if (collisions.length > 0) {
    throw new Error(
      `${collisions.length} public name(s) claimed by BOTH commands/ and a user-invocable skill: ${collisions.join(', ')}. `
      + 'Exactly one document may own a slash command — delete the commands/<name>.md whose body was folded into skills/<name>/SKILL.md, '
      + 'or drop `user-invocable: true` from the skill.',
    );
  }

  return new Map([...prompts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function checkPrompts(expected) {
  const failures = [];
  for (const [name, content] of expected) {
    const promptPath = path.join(PROMPTS_DIR, name);
    if (!existsSync(promptPath)) {
      failures.push(`${name}: missing`);
      continue;
    }
    const actual = readFileSync(promptPath, 'utf8');
    if (actual !== content) failures.push(`${name}: stale`);
  }

  const expectedNames = new Set(expected.keys());
  const actualNames = existsSync(PROMPTS_DIR)
    ? readdirSync(PROMPTS_DIR).filter((name) => name.endsWith('.md'))
    : [];
  for (const name of actualNames) {
    if (!expectedNames.has(name)) failures.push(`${name}: orphan`);
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      console.error(`FAIL: ${failure}`);
    }
    process.exit(1);
  }

  console.log(`pi prompts: ${expected.size} file(s) up to date`);
}

function writePrompts(expected) {
  mkdirSync(PROMPTS_DIR, { recursive: true });
  for (const name of readdirSync(PROMPTS_DIR)) {
    if (name.endsWith('.md') && !expected.has(name)) {
      rmSync(path.join(PROMPTS_DIR, name));
    }
  }
  for (const [name, content] of expected) {
    writeFileSync(path.join(PROMPTS_DIR, name), content, 'utf8');
  }
  console.log(`pi prompts: wrote ${expected.size} file(s)`);
}

let expected;
try {
  expected = expectedPrompts();
} catch (error) {
  // Loud and diagnosable: a source conflict must never degrade into a partial
  // write or a stack trace read as "some node thing went wrong".
  console.error(`FAIL: ${error.message}`);
  process.exit(1);
}
if (CHECK_ONLY) checkPrompts(expected);
else writePrompts(expected);
