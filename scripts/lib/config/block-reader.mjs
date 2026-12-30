/**
 * block-reader.mjs — one reader for the config blocks listed in `SCHEMAS`.
 *
 * Reads the first `<block>:` of a document against its schema and returns what
 * it could not read as data (`unparsed`: line, block, key, reason) instead of
 * dropping it. Never prints: hooks load this module on every tool call. The one
 * place that prints is `scripts/parse-config.mjs`. Entries carry schema key
 * names and fixed reasons only, never text or values from the document.
 *
 * Not a YAML parser. One nesting level, one-line flow collections, no anchors,
 * no multi-line scalars. Revisit when a block needs more than that.
 */

import { matchBlockHeader } from './block-header.mjs';
import { findUnterminatedComment, normalizeBoldSubkeys } from './block-preprocess.mjs';
import { htmlCommentSkipper } from './section-extractor.mjs';

const BOOLEAN = /^(?:true|false)$/i;
const MODE = /^(?:strict|warn|off)$/;
const PATH = 'path'; // free text; empty, `none` and `null` mean "not set"
const LIST = 'list'; // `- item` lines or `[a, b]`; repeated keys add up
const CSV = 'csv'; // LIST, also written `a, b`; a repeated key replaces
const MAP = 'map'; // sub-keys, listed in the schema as `<key>.<sub-key>`

const REVIEWERS = { enabled: BOOLEAN, mode: MODE, reviewers: CSV };

const SCHEMAS = {
  'config-protection': { enabled: BOOLEAN, mode: /^(?:strict|warn)$/i },
  'wave-reviewers': REVIEWERS,
  'persona-reviewers': REVIEWERS,
  'vault-sync': { enabled: BOOLEAN, mode: /^(?:strict|hard|warn|off)$/, 'vault-dir': PATH, exclude: LIST },
  'drift-check': {
    enabled: BOOLEAN,
    mode: /^(?:strict|hard|warn|off)$/,
    'include-paths': LIST,
    'check-path-resolver': BOOLEAN,
    'check-project-count-sync': BOOLEAN,
    'check-issue-reference-freshness': BOOLEAN,
    'check-session-file-existence': BOOLEAN,
    'check-command-count': BOOLEAN,
    'check-session-config-parity': BOOLEAN,
    'check-vault-dir-parity': BOOLEAN,
    'check-generated-rule-staleness': BOOLEAN,
    'check-rule-scoping': BOOLEAN,
    'check-docs-parity': BOOLEAN,
  },
  'vault-mirror': {
    quality: MAP,
    'quality.min-narrative-chars': /^\d+$/,
    'quality.min-confidence': {
      test: (value) => /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) && Number(value) <= 1,
    },
  },
};

const PAIR = /^([a-zA-Z0-9_-]+):\s*(.*)$/;
const ITEM = /^-(?:\s+(.*))?$/;
/** A list item that is itself a collection. */
const NESTED = /^(?:\[.*\]|\{.*\}|-\s.*|[a-zA-Z0-9_-]+:(?:\s.*)?)$/;

// ---------------------------------------------------------------------------
// Scalars and one-line collections
// ---------------------------------------------------------------------------

/** Index of the quote closing the one at `start`, or -1. */
function closingQuote(text, start) {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') i++;
    else if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") i++;
      else return i;
    }
  }
  return -1;
}

/**
 * Walk `text` once, outside quotes: where a trailing comment starts (`end`),
 * the commas outside brackets, and whether quotes and brackets close (`open`).
 * A quote opens at the start of the text; inside a collection (`nested`) also
 * after `[`, `{`, `,` and `:`. Anywhere else it is an ordinary character.
 */
function scan(text, nested) {
  const commas = [];
  const stack = [];
  let open = false;
  let prev = '';
  let i = 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) break;
    if ((ch === '"' || ch === "'") && (prev === '' || (nested && '[{,:'.includes(prev)))) {
      const close = closingQuote(text, i);
      if (close === -1) {
        // An unclosed quote must not swallow the comment behind it.
        const comment = text.slice(i).search(/\s#/);
        return { end: comment === -1 ? text.length : i + comment, commas, open: true };
      }
      i = close;
    } else if (ch === '[' || ch === '{') stack.push(ch === '[' ? ']' : '}');
    else if (ch === ']' || ch === '}') open = stack.pop() !== ch || open;
    else if (ch === ',' && stack.length === 0) commas.push(i);
    if (!/\s/.test(ch)) prev = ch;
  }
  return { end: i, commas, open: open || stack.length > 0 };
}

const withoutComment = (text, nested) => text.slice(0, scan(text, nested).end).trimEnd();

/** Remove surrounding quotes; `null` when they do not close. */
function unquote(text) {
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return text;
  // No quote in between: nothing to unescape, so `"C:\dir\"` stays a path.
  if (text.length > 1 && text.indexOf(quote, 1) === text.length - 1) return text.slice(1, -1);
  if (closingQuote(text, 0) !== text.length - 1) return null;
  const inner = text.slice(1, -1);
  return quote === "'"
    ? inner.replace(/''/g, "'")
    : inner.replace(/\\(["\\])/g, (pair, ch) => (ch === '"' ? '"' : pair));
}

/** Split at top-level commas; `null` when a quote or bracket does not close. */
function split(text) {
  const { end, commas, open } = scan(text, true);
  if (open) return null;
  const parts = [];
  let start = 0;
  for (const comma of [...commas, end]) {
    parts.push(text.slice(start, comma).trim());
    start = comma + 1;
  }
  return parts.filter(Boolean);
}

// ---------------------------------------------------------------------------
// Block body
// ---------------------------------------------------------------------------

/** Columns before the first character; a tab advances to the next multiple of 4. */
function indentOf(text) {
  let column = 0;
  for (const ch of text) {
    if (ch === '\t') column += 4 - (column % 4);
    else if (/\s/.test(ch)) column++;
    else break;
  }
  return column;
}

function bodyReader(schema, block, report) {
  const values = Object.create(null);
  const seen = new Set();
  const isKnown = (path) => Object.hasOwn(schema, path);
  /** Is this key read anywhere in the block, at whatever level? */
  const isKey = (key) => Object.keys(schema).some((path) => path === key || path.endsWith(`.${key}`));

  let base = null; // indentation of the first key
  let list = null; // list key whose `- item` lines may follow
  let map = null; // map key whose sub-keys may follow
  let foreign = null; // indentation of an unknown key whose children are skipped

  function addItem(line, path, text, inline) {
    const value = unquote(text);
    if (value === null) return report(line, path, 'unclosed quote');
    if (NESTED.test(text)) {
      report(line, path, 'nested collections are not supported');
      if (inline) return;
    }
    if (value) values[path].push(value);
  }

  function readList(line, path, rule, raw) {
    if (rule === CSV || !values[path]) values[path] = [];
    if (raw === '' || raw === '""' || raw === "''") {
      list = { path, indent: null };
      return;
    }

    let text = rule === CSV ? unquote(raw) ?? raw : raw;
    const bracketed = text.startsWith('[');
    if (rule === LIST && !bracketed) return report(line, path, 'expected a list');

    const closed = bracketed === text.endsWith(']');
    if (!closed) report(line, path, 'unclosed bracket');
    if (!closed && rule === LIST) return;
    if (bracketed) text = text.slice(1);
    if (text.endsWith(']') && (bracketed || !closed)) text = text.slice(0, -1);

    const parts = split(text);
    if (parts) for (const part of parts) addItem(line, path, part, true);
    else {
      report(line, path, 'unclosed quote or bracket');
      // Reviewers always tolerated this spelling: keep the names it yielded.
      if (rule === CSV) values[path] = text.split(',').map((part) => part.trim()).filter(Boolean);
    }
  }

  function readMap(line, path, raw) {
    if (raw === '') {
      map = { path, indent: null, child: null };
      return;
    }
    const parts = raw.startsWith('{') && raw.endsWith('}') ? split(raw.slice(1, -1)) : null;
    if (!parts) return report(line, path, raw.startsWith('{') ? 'unclosed quote or bracket' : 'expected sub-keys');
    for (const part of parts) {
      const pair = PAIR.exec(part);
      if (!pair) report(line, path, 'expected key: value');
      else if (isKnown(`${path}.${pair[1]}`)) readValue(line, `${path}.${pair[1]}`, pair[2]);
    }
  }

  function readScalar(line, path, rule, raw) {
    if (rule === PATH) {
      const value = unquote(raw);
      if (value === null) report(line, path, 'unclosed quote');
      else if (/^(?:\[.*\]|\{.*\})$/.test(raw)) report(line, path, 'expected a single value');
      // An unset spelling does not clear a directory given earlier.
      else if (value && value !== 'none' && value !== 'null') values[path] = value;
      return;
    }

    const value = unquote(raw);
    if (value !== null && rule.test(value)) {
      values[path] = value;
      return;
    }
    // `true#x` is one word in YAML, but was always read as `true` here.
    const short = unquote(raw.split('#', 1)[0].trimEnd());
    if (short !== null && rule.test(short)) {
      values[path] = short;
      report(line, path, 'missing space before #');
      return;
    }
    // An unreadable switch falls back to its default, even after a valid one.
    if (rule === BOOLEAN) delete values[path];
    report(line, path, 'invalid value');
  }

  function readValue(line, path, text) {
    const rule = schema[path];
    if (seen.has(path)) report(line, path, 'duplicate key');
    seen.add(path);
    const raw = withoutComment(text, rule === CSV || /^[[{]/.test(text));
    if (rule === LIST || rule === CSV) readList(line, path, rule, raw);
    else if (rule === MAP) readMap(line, path, raw);
    else readScalar(line, path, rule, raw);
  }

  function readRow(line, indent, text) {
    const item = ITEM.exec(text);
    if (item) {
      if (list) {
        list.indent ??= indent;
        if (indent !== list.indent) report(line, list.path, 'unexpected indentation');
        const value = withoutComment(item[1] ?? '', /^[[{]/.test(item[1] ?? ''));
        if (value) addItem(line, list.path, value, false);
      } else if (foreign === null) report(line, block, 'list item without a list key');
      return;
    }

    const pair = PAIR.exec(text);
    if (!pair) {
      if (foreign === null || indent <= foreign) report(line, list?.path ?? block, 'expected key: value');
      return;
    }
    list = null;
    base ??= indent;
    const key = pair[1];

    if (foreign !== null && indent > foreign) {
      if (isKey(key)) report(line, key, 'nested under an unknown key');
      return;
    }
    foreign = null;

    // Sub-keys written level with their map key are still its sub-keys.
    if (map && indent >= map.indent && isKnown(`${map.path}.${key}`)) {
      map.child ??= indent;
      if (indent === map.indent || indent !== map.child) {
        report(line, `${map.path}.${key}`, 'unexpected indentation');
      }
      readValue(line, `${map.path}.${key}`, pair[2]);
      return;
    }
    if (map && indent <= map.indent) map = null;

    if (!isKnown(key)) {
      if (isKey(key)) report(line, key, 'not under its parent key');
      if (withoutComment(pair[2], false) === '') foreign = indent;
      return;
    }
    if (indent !== base) report(line, key, 'unexpected indentation');
    readValue(line, key, pair[2]);
    if (map) map.indent ??= indent;
  }

  return { values, isKey, readRow };
}

// ---------------------------------------------------------------------------
// Block boundaries
// ---------------------------------------------------------------------------

/** Live lines with their 1-based numbers, in the order block-preprocess.mjs applies. */
function liveLines(content) {
  const raw = content.split(/\r?\n/);
  // Fail closed like `stripHtmlCommentBlocks`: an unclosed `<!--` hides nothing.
  const skip = findUnterminatedComment(raw) === null ? htmlCommentSkipper() : () => false;
  const lines = [];
  for (const [index, text] of normalizeBoldSubkeys(raw).entries()) {
    if (!skip(raw[index])) lines.push({ line: index + 1, text: text.replace(/\r$/, '') });
  }
  return lines;
}

function readLines(lines, block) {
  const unparsed = [];
  const report = (line, key, reason) => {
    unparsed.push({ line, block, key, reason });
  };
  const body = bodyReader(SCHEMAS[block], block, report);
  let phase = 'before'; // before | inside | tail (indented lines behind a note) | after
  let present = false;
  let noted = false;
  let blank = false;

  for (const { line, text } of lines) {
    if (text.includes(block) && matchBlockHeader(text, block)) {
      // The first block of a name counts.
      if (phase !== 'before') report(line, block, 'duplicate block');
      phase = phase === 'before' ? 'inside' : 'after';
      continue;
    }
    if (phase === 'before' || phase === 'after') continue;

    const trimmed = text.trimStart();
    const atMargin = trimmed.length === text.length;

    if (phase === 'tail') {
      if (!trimmed) continue;
      if (atMargin) {
        if (!/^(?:#|<!--)/.test(text)) phase = 'after';
        continue;
      }
      const key = PAIR.exec(trimmed)?.[1];
      if (key && body.isKey(key)) report(line, key, 'after the end of the block');
      continue;
    }

    if (!trimmed) {
      blank = true;
      if (!noted) present = true;
      continue;
    }
    const afterBlank = blank;
    blank = false;

    if (atMargin) {
      if (/^#(?!#)/.test(text)) {
        // Behind a blank line it is a heading and ends the block, which is the
        // usual layout. A key it cuts off is still reported from the tail.
        if (!afterBlank) {
          report(line, block, 'comment at line start');
          noted = true;
          continue;
        }
      }
      phase = /^(?:#|<!--)/.test(text) ? 'tail' : 'after';
      continue;
    }

    if (trimmed.startsWith('#') || (trimmed.startsWith('<!--') && trimmed.trimEnd().endsWith('-->'))) {
      if (!noted) present = true;
      continue;
    }
    present = true;
    body.readRow(line, indentOf(text), trimmed.trimEnd());
  }

  return { values: body.values, present, unparsed };
}

/**
 * Read the first `<block>:` anywhere in the document.
 *
 * `values` holds only keys that were read: scalars as strings, lists as arrays,
 * sub-keys flat as `quality.min-confidence`. Defaults are the caller's job.
 * `present` is false when the block is absent or a bare header.
 *
 * @param {string} content — full file contents
 * @param {string} block — a key of `SCHEMAS`
 * @returns {{ values: Record<string, any>, present: boolean, unparsed: Array<{ line: number, block: string, key: string, reason: string }> }}
 */
export function readBlock(content, block) {
  if (typeof content !== 'string' || !content.includes(block)) {
    return { values: Object.create(null), present: false, unparsed: [] };
  }
  return readLines(liveLines(content), block);
}

/**
 * Everything the reader could not read, over all blocks, in document order.
 * An unclosed `<!--` is not listed: `parse-config.mjs` already reports it.
 *
 * @param {string} content — full file contents
 * @returns {Array<{ line: number, block: string, key: string, reason: string }>}
 */
export function collectBlockIssues(content) {
  if (typeof content !== 'string' || content === '') return [];
  const lines = liveLines(content);
  return Object.keys(SCHEMAS)
    .filter((block) => content.includes(block))
    .flatMap((block) => readLines(lines, block).unparsed)
    .sort((a, b) => a.line - b.line);
}
