import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

import { instructionReferences } from './claude-full-census.mjs';

const markdown = unified().use(remarkParse);

// Test suites and their fixtures exercise the source tree; they never run in
// an installed plugin.
export const TEST_PATH = /(?:^|\/)(?:tests|__tests__)\/|\.(?:test|spec)\.[^/]*$/;

// _shared has no SKILL.md. Only these documents can lose their individual
// paths. Other shared files are opened directly by installed skills.
const SHARED_REFERENCES = new Set([
  'skills/_shared/research-evidence.md',
  'skills/_shared/private-capability-context.md',
  'skills/_shared/lead-guided-mode.md',
]);

function referenceSection(skill, file) {
  const path = posix.relative(skill, file);
  const anchor = 'ref-' + path.replace(/[^a-zA-Z0-9-]/gu, (ch) => '_' + ch.codePointAt(0).toString(16) + '_');
  return { file, anchor, dest: skill + '/references.md', header: '<a id="' + anchor + '"></a>\n\n## ' + path + '\n\n' };
}

// Check the final text independently of the Markdown edits. This also catches
// stale paths in code spans, link labels and fences that the parser skipped.
export function sharedReferenceViolations(file, body, files) {
  const violations = [];
  for (const match of body.matchAll(/(?<![\w@./-])([\w@./-]+\.md)\b(?:#([\w.-]+))?/g)) {
    const [specifier, path, anchor] = match;
    const name = posix.basename(path);
    const source = 'skills/_shared/' + name;
    const target = path === name && SHARED_REFERENCES.has(source) ? source
      : path.startsWith('skills/') ? posix.normalize(path) : posix.join(posix.dirname(file), path);
    if (posix.basename(posix.dirname(path)) !== '_shared' && posix.dirname(target) !== 'skills/_shared') continue;
    if (SHARED_REFERENCES.has(source)) {
      // The merge keeps each original basename as its section heading.
      const { header } = referenceSection('skills/_shared', source);
      if (path === name && body.startsWith(header, match.index - header.indexOf(name))) continue;
    } else if (/^references(?:-\d+)?\.md$/.test(name)) {
      if (anchor && posix.dirname(target) === 'skills/_shared' && files.get(target)?.data.includes('<a id="' + anchor + '"></a>')) continue;
    } else continue;
    violations.push({ file, line: body.slice(0, match.index).split('\n').length, specifier, target });
  }
  return violations;
}

// A path token at the start of a code span, plus whatever follows it.
const MENTION = /^([\w@./-]+)(.*)$/s;

// Resolution order: the document's directory, the repo root, then the skill
// root (reference documents under references/ name siblings of SKILL.md).
function mergedTarget(merged, file, path) {
  const relativeTarget = merged.get(posix.join(posix.dirname(file), path));
  if (relativeTarget) return { target: relativeTarget, base: 'relative' };
  const rootedTarget = merged.get(posix.normalize(path));
  if (rootedTarget) return { target: rootedTarget, base: 'rooted' };
  const skillTarget = file.startsWith('skills/') && merged.get(posix.join(file.split('/').slice(0, 2).join('/'), path));
  return skillTarget ? { target: skillTarget, base: 'skill_root' } : null;
}

// Looser than mergedTarget, for counting only: any .md token in the value
// that resolves, is relative to skills/, or shares a basename with a merged
// file of the same skill.
function namesMerged(merged, file, value) {
  const skill = file.split('/').slice(0, 2).join('/') + '/';
  return [...value.matchAll(/[\w@./-]+\.md\b/g)].some(([path]) => mergedTarget(merged, file, path) ||
    merged.has(posix.join('skills', path)) ||
    [...merged.keys()].some((key) => key.startsWith(skill) && posix.basename(key) === posix.basename(path)));
}

// Keep the source text, including fences, labels, titles and whitespace.
// mdast positions identify actual links, reference definitions and code spans.
// BV-004: a code span is rewritten when its whole value is a merged file path,
// optionally followed by a " § Section" label (kept, still readable in the
// merged file) or a #fragment (replaced by the section anchor, as for links).
// Left as written and counted in `stats.remaining` (10 sites, 2026-11-30):
// `path:line` / `path:label` (a line number does not survive the merge),
// paths after other text, paths relative to skills/, and bare basenames of
// files in a subdirectory (ambiguous by construction). Revisit when that
// count grows or one of these forms gets an unambiguous resolution.
function rewriteLinks(body, file, output, merged, files, stats) {
  const from = posix.dirname(file);
  const to = posix.dirname(output);
  // Only the referring document moved. Resolve against its original directory.
  function relocatedPath(path) {
    if (from === to || !path || /^(?:\/|skills\/|[a-z][\w+.-]*:)/i.test(path)) return null;
    const target = posix.join(from, path);
    return files.has(target) && !merged.has(target) && !TEST_PATH.test(target) ? posix.relative(to, target) : null;
  }
  const pending = [[markdown.parse(body), false]];
  const edits = [];
  while (pending.length) {
    const [node, inLink] = pending.pop();
    const linkLike = ['link', 'linkReference'].includes(node.type);
    if (node.children) pending.push(...node.children.map((child) => [child, inLink || linkLike]));
    if (node.type === 'code' && stats) {
      for (const [path] of node.value.matchAll(/[\w@./-]+\.md\b/g)) {
        if (mergedTarget(merged, file, path)) stats.fenced++;
      }
    }
    // A code span inside link text is a label; the link destination is rewritten.
    if (node.type === 'inlineCode' && !inLink) {
      const value = node.value.trim();
      const mention = MENTION.exec(value);
      const relocated = mention && relocatedPath(mention[1]);
      const found = !relocated && mention && mention[1].endsWith('.md') && mergedTarget(merged, file, mention[1]);
      const fragment = mention && /^#[^\s]*$/.exec(mention[2])?.[0];
      const raw = body.slice(node.position.start.offset, node.position.end.offset);
      const at = found || relocated ? raw.indexOf(mention[1] + (fragment ?? ''), raw.match(/^`+/)[0].length) : -1;
      if (at >= 0 && (!mention[2] || fragment || /^\s+§/.test(mention[2]))) {
        const start = node.position.start.offset + at;
        if (relocated) {
          edits.push({ start, end: start + mention[1].length, url: relocated });
          continue;
        }
        const { target, base } = found;
        const path = base === 'rooted' ? target.dest : posix.relative(to, target.dest);
        edits.push({ start, end: start + mention[1].length + (fragment?.length ?? 0), url: path + '#' + target.anchor });
        if (stats) stats[base]++;
      } else if (stats && (found || namesMerged(merged, file, value))) {
        stats.remaining.push({ file, line: node.position.start.line, value });
      }
      continue;
    }
    if (!['link', 'image', 'definition'].includes(node.type)) continue;
    const href = node.url.split(/[?#]/, 1)[0];
    let decoded;
    try { decoded = decodeURIComponent(href); } catch { continue; }
    const target = merged.get(posix.join(from, decoded)) ?? merged.get(decoded);
    const path = target ? posix.relative(to, target.dest) : relocatedPath(decoded);
    if (!path) continue;
    const start = node.children?.at(-1)?.position.end.offset ?? node.position.start.offset;
    const tail = body.slice(start, node.position.end.offset);
    const opener = node.type === 'definition' ? /^\s*\[(?:\\.|[^\]\\])*\]:\s*/ : /\]\(\s*/;
    const match = opener.exec(tail);
    if (!match) continue;
    const offset = match.index + match[0].length;
    const angle = tail[offset] === '<';
    const destStart = offset + Number(angle);
    // The parsed URL can contain unescaped spaces, entities or escapes. Take
    // the raw destination boundary from the source, preserving its delimiters.
    let end = destStart;
    let depth = 0;
    for (; end < tail.length; end++) {
      const ch = tail[end];
      if (ch === '\\') { end++; continue; }
      if (angle) { if (ch === '>') break; }
      else if (/\s/.test(ch) || (ch === ')' && depth-- === 0)) break;
      else if (ch === '(') depth++;
    }
    const suffix = target ? '#' + target.anchor : node.url.slice(href.length);
    const url = path.split('/').map(encodeURIComponent).join('/') + suffix;
    edits.push({ start: start + destStart, end: start + end, url });
    // Some skills display the path itself as the link label, also in backticks.
    const label = node.children?.[0];
    if ((!target || SHARED_REFERENCES.has(target.file)) && node.children?.length === 1 && label.value === href) {
      const start = label.position.start.offset;
      const end = label.position.end.offset;
      edits.push({ start, end, url: body.slice(start, end).replace(href, url) });
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    body = body.slice(0, edit.start) + edit.url + body.slice(edit.end);
  }
  return body;
}

// Inline node -e examples execute in the user's project. Resolve their imports
// against the installed plugin while preserving the surrounding shell quoting.
function rewriteImports(body, output, files) {
  body = body.replace(/(```(?:bash|sh)\n(?:(?!```)[\s\S])*?node --input-type=module -e ["']\n)((?:(?!```)[\s\S])*?)(?=\n["'])/g,
    (_, head, script) => head + script.replace(/import (\{[^}]+\}) from (['"])\.\/(scripts\/[^'"]+)\2/g,
      (line, names, quote, path) => files.has(path)
        ? 'const ' + names + ' = await import((await import(' + quote + 'node:url' + quote +
          ')).pathToFileURL(process.env.CLAUDE_PLUGIN_ROOT + ' + quote + '/' + path + quote + '))'
        : line));
  for (const [index, { specifier, path }] of [...instructionReferences(body)].sort(([a], [b]) => b - a)) {
    if (!/^\.\.?\//.test(specifier) || !files.has(path)) continue;
    const start = index - (specifier.length - path.length);
    body = body.slice(0, start) + posix.relative(posix.dirname(output), path) + body.slice(index + path.length);
  }
  return body;
}

/**
 * Write skills, agents and commands into the full edition. Reference
 * documents merge into `<skill>/references*.md`; links and code-span
 * mentions of them are rewritten to the merged anchors. Test subtrees are
 * dropped, and files in `handledSeparately` are bundled or copied verbatim by the caller.
 * @returns {{ split_violations: object[], backticks: { relative: number, rooted: number, skill_root: number, remaining: object[], fenced: number } }}
 */
export function copyInstructions(repoRoot, files, write, handledSeparately = new Set()) {
  const merged = new Map();
  const groups = new Map();
  const documents = new Map();
  for (const file of files) {
    if (!/^(skills|agents|commands)\//.test(file) || TEST_PATH.test(file) || handledSeparately.has(file)) continue;
    const data = readFileSync(join(repoRoot, file));
    if (!file.endsWith('.md')) {
      write(file, data);
      continue;
    }
    documents.set(file, data.toString());
    const skill = file.split('/').slice(0, 2).join('/');
    if (skill === 'skills/_shared') {
      if (!SHARED_REFERENCES.has(file)) continue;
    } else if (!file.startsWith('skills/') || file === skill + '/SKILL.md' || !files.has(skill + '/SKILL.md')) continue;
    const section = referenceSection(skill, file);
    merged.set(file, section);
    if (!groups.has(skill)) groups.set(skill, []);
    groups.get(skill).push(section);
  }
  function render(file, stats) {
    const dest = merged.get(file)?.dest ?? file;
    return rewriteLinks(rewriteImports(documents.get(file), dest, files), file, dest, merged, files, stats);
  }
  // Splitting one skill can lengthen links in another. Only move boundaries
  // forward into new parts, and measure the actual UTF-8 after every change.
  // BV-004: a split part targets 250000 bytes, 12144 below the 256 KiB
  // per-file limit (262144) since ce2f6e97; the reason for the margin is not
  // recorded. Ceiling: one reference section above 250000 cannot be split and
  // is reported. Revisit when a section approaches it or the limit changes.
  const splitSkills = new Set();
  let changed;
  do {
    changed = false;
    for (const [skill, sections] of groups) {
      let bytes = 0;
      let part = 1;
      const sizes = sections.map(s => Buffer.byteLength(s.header + render(s.file)));
      if (sizes.reduce((a, b) => a + b + 2, -2) > 262144) splitSkills.add(skill);
      if (!splitSkills.has(skill)) continue;
      sections.forEach((section, i) => {
        if (bytes && bytes + 2 + sizes[i] > 250000) { part++; bytes = 0; }
        const dest = skill + '/references' + (part === 1 ? '' : '-' + part) + '.md';
        if (section.dest !== dest) { section.dest = dest; changed = true; }
        bytes += (bytes ? 2 : 0) + sizes[i];
      });
    }
  } while (changed);
  // Count only in this final pass; the sizing loop above renders repeatedly.
  const backticks = { relative: 0, rooted: 0, skill_root: 0, remaining: [], fenced: 0 };
  const parts = new Map();
  for (const file of documents.keys()) {
    const section = merged.get(file);
    if (!section) { write(file, render(file, backticks)); continue; }
    if (!parts.has(section.dest)) parts.set(section.dest, []);
    parts.get(section.dest).push(section.header + render(file, backticks));
  }
  const split_violations = [];
  for (const [dest, bodies] of parts) {
    const body = bodies.join('\n\n');
    const bytes = Buffer.byteLength(body);
    if (splitSkills.has(posix.dirname(dest)) && bytes > 250000) {
      split_violations.push({ file: dest, bytes, reason: 'individual reference section exceeds split limit' });
    }
    write(dest, body);
  }
  return { split_violations, backticks };
}
