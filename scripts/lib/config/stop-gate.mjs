import { matchBlockHeader } from './block-header.mjs';
import { _extractConfigSection, _matchKVLine, GATE_COMMAND_KEYS } from './section-extractor.mjs';

/**
 * stop-gate.mjs — Parser for the `stop-gate:` block inside `## Session Config`
 * (#2513, successor of #366).
 *
 * Drives `hooks/stop-gate.mjs`: a Stop hook that runs the configured checks in
 * headless runs and keeps Claude working (exit 2) while they are red, for at
 * most `max-attempts` stops per session.
 *
 * Read from the `## Session Config` section only, not from the whole file like
 * `loop-guard:`: this block makes the hook EXECUTE commands, so an example
 * block in some other section of CLAUDE.md must never arm it.
 *
 * Shape:
 *   stop-gate:
 *     enabled: false            # opt-in
 *     command: test-command     # one entry, or a `commands:` list (below)
 *     commands:
 *       - test-command          # only `test-command` / `typecheck-command` /
 *       - lint-command          #   `lint-command`, resolved from Session Config
 *     max-attempts: 3
 *     timeout-seconds: 600      # budget for ALL commands of one stop
 *
 * Tolerant parser: malformed values fall back to defaults. Entries are
 * returned unresolved; the hook resolves the `*-command` references and
 * refuses any other entry (a literal command would be a new command surface,
 * see `.claude/rules/security.md` § Session Config Command Trust).
 */

/**
 * A line in column 0 that starts with `#` but is not a markdown heading
 * (`#`… then a space and text) is a YAML comment and must not end the block.
 * `# Heading` ends it, like any other unindented line. The two cannot be told
 * apart inside a ``` fence either, because `_extractConfigSection` drops the
 * fence lines; so a column-0 `# text` comment still ends the block — indent it.
 */
const MARKDOWN_HEADING = /^#{1,6}\s+\S/;

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_TIMEOUT_SECONDS = 600;
/** The entries used when the block names none. */
export const DEFAULT_COMMANDS = Object.freeze(['test-command']);

const MIN_MAX_ATTEMPTS = 1;
/**
 * Ceiling for `max-attempts`. Each attempt may take up to 1710 s (the hook's
 * time budget), so without a cap one config entry could hold a session almost
 * without bound. Larger values are capped, like `timeout-seconds` is in the
 * hook. Revisit if a user justifies more than 10.
 */
export const MAX_MAX_ATTEMPTS = 10;
const MIN_TIMEOUT_SECONDS = 1;

/**
 * @param {string} raw
 * @param {number} fallback
 * @param {number} min
 * @returns {number}
 */
function parseBoundedInt(raw, fallback, min) {
  if (!/^\d+$/.test(raw)) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * Parse the `stop-gate:` block of the `## Session Config` section.
 *
 * Defaults: `{ enabled: false, commands: ['test-command'], maxAttempts: 3, timeoutSeconds: 600 }`.
 * Only an explicit `enabled: true` arms the gate.
 *
 * @param {string} content — full CLAUDE.md / AGENTS.md contents
 * @returns {{ enabled: boolean, commands: string[], maxAttempts: number, timeoutSeconds: number }}
 */
export function _parseStopGate(content) {
  const result = {
    enabled: false,
    commands: [...DEFAULT_COMMANDS],
    maxAttempts: DEFAULT_MAX_ATTEMPTS,
    timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  };
  if (typeof content !== 'string' || content === '') return result;

  const lines = _extractConfigSection(content);
  let inBlock = false;
  let inList = false;
  /** @type {string[]} */
  const listed = [];
  let single = null;

  for (const line of lines) {
    if (!inBlock) {
      if (matchBlockHeader(line, 'stop-gate')) inBlock = true;
      continue;
    }
    if (line.trim() === '') continue;
    if (line.startsWith('#') && !MARKDOWN_HEADING.test(line)) continue;
    if (!/^\s/.test(line)) break;
    const clean = line.replace(/\s+#.*$/, '');
    // A comment-only line must not end the `commands:` list: the entries after
    // it would be dropped and the gate would report green on fewer checks.
    if (clean.trim() === '' || /^\s*#/.test(clean)) continue;

    // `commands:` opens a list of `- entry` items one level deeper.
    if (/^\s+(?:-\s+)?(?:\*\*)?commands:(?:\*\*)?\s*$/.test(clean)) {
      inList = true;
      continue;
    }
    // A nested gate definition is inert (#2515). Treating it as a literal
    // entry would cancel all checks, and ending the list would drop later ones.
    const pair = _matchKVLine(clean);
    if (pair && GATE_COMMAND_KEYS.includes(pair.key)) continue;
    const item = inList ? clean.match(/^\s+-\s+(.+?)\s*$/) : null;
    if (item && !pair) {
      listed.push(stripQuotes(item[1]));
      continue;
    }
    inList = false;

    if (!pair) continue;
    const { key, value } = pair;
    switch (key) {
      case 'enabled':
        result.enabled = value.toLowerCase() === 'true';
        break;
      case 'command':
        if (value) single = stripQuotes(value);
        break;
      case 'max-attempts':
        result.maxAttempts = Math.min(parseBoundedInt(value, DEFAULT_MAX_ATTEMPTS, MIN_MAX_ATTEMPTS), MAX_MAX_ATTEMPTS);
        break;
      case 'timeout-seconds':
        result.timeoutSeconds = parseBoundedInt(value, DEFAULT_TIMEOUT_SECONDS, MIN_TIMEOUT_SECONDS);
        break;
    }
  }

  const entries = listed.length > 0 ? listed : single ? [single] : [];
  if (entries.length > 0) result.commands = entries;
  return result;
}

/** @param {string} v */
function stripQuotes(v) {
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}
