/**
 * Public release notes (#2474). Work on the original Markdown at parser offsets
 * so a rewrite never reformats a link, a code span or even a line ending.
 */
import { createRequire } from 'node:module';

// github-export also supplies Git plumbing to commands that run before npm ci.
const require = createRequire(import.meta.url);
function parse(text) {
  const { unified } = require('unified');
  const { default: remarkParse } = require('remark-parse');
  return unified().use(remarkParse).parse(text);
}

/**
 * Rewrite GitLab references in prose only. Keep GH issues, escaped punctuation,
 * numeric entities and already public MR references intact.
 * @param {string} text
 * @returns {string}
 */
export function publicChangelog(text) {
  const parts = [];
  let cursor = 0;
  function visit(node) {
    if (node.type === 'link' || node.type === 'linkReference') return;
    if (node.type === 'text') {
      const { start, end } = node.position;
      const raw = text.slice(start.offset, end.offset);
      const rewritten = raw.replace(/(?<![\w&\\/])#(\d+)\b/g, 'GL-$1').replace(/(?<![\w\\!])!(\d+)\b/g, 'GL!$1');
      if (rewritten !== raw) {
        parts.push(text.slice(cursor, start.offset), rewritten);
        cursor = end.offset;
      }
    }
    node.children?.forEach(visit);
  }
  visit(parse(text));
  return parts.join('') + text.slice(cursor);
}

/**
 * First bold title of each top-level Unreleased item, in document order.
 * Use the public Markdown so links and inline code keep their original spelling.
 * @param {string} text
 * @returns {string[]}
 */
export function unreleasedHeadings(text) {
  const headings = [];
  const raw = (node) => text.slice(node.position.start.offset, node.position.end.offset);
  let active = false;
  for (const block of parse(text).children) {
    if (block.type === 'heading' && block.depth <= 2) {
      if (active) break;
      active = /^##[ \t]+\[Unreleased\](?:\s|$)/.test(raw(block));
    }
    if (!active || block.type !== 'list') continue;
    for (const item of block.children) {
      const first = item.children[0];
      if (first?.type !== 'paragraph') continue;
      const title = first.children.find((child) => child.type === 'strong' && raw(child).startsWith('**'));
      if (title) headings.push(raw(title).slice(2, -2).replace(/\s*[\r\n]+\s*/g, ' ').trim());
    }
  }
  return headings;
}
