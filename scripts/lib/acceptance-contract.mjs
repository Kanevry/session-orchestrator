/**
 * acceptance-contract.mjs — approved acceptance criteria as a versioned file,
 * and the `/goal` line that keeps a session working until every required
 * criterion passes (#2312).
 *
 * The acceptance contract is a JSON file under
 * `.orchestrator/acceptance/<id>/vNNN.json`. It stays tracked in consumer repos
 * (bootstrap ignores only runtime patterns under `.orchestrator/`) and private in
 * this repo's public export (only `policy/` and `steering/` are exported). The
 * result of the last `verify` of a version sits beside it as
 * `vNNN.verify.json` (#2348, {@link verifyRecord}), and the record of the last
 * printed `/goal` line as `vNNN.goal.json` (#2351, {@link goalRecord}). Both are
 * runtime output, ignored by git here and by bootstrap in consumer repos; in a
 * linked worktree the CLI writes them into the main checkout. The contract's
 * check commands are executable configuration and go through MR review like
 * the Session Config gate commands (security.md § Session Config Command Trust).
 *
 * Approval records a SHA-256 over the canonical acceptance contract (criteria,
 * levels, check argv, timeouts, external issue references, bound). A file
 * edited after approval no longer matches and `verify` refuses it: a change
 * needs `revise` (a new version) and a new approval. The text of a criterion is
 * approved where it lives (the PRD in `/plan`, the MVP.md Scope Change Log);
 * the acceptance contract approves how each criterion is checked.
 *
 * Ceiling (BV-004): the approval is RECORDED, not authenticated. Anyone who can
 * write the file can write `approval` too; the protection is review of the
 * tracked file. `approval.by`, `at`, `evidence` and `commit` are outside the
 * hash (#2316 point 3): editing them is not refused, because they record who
 * and when, not what is approved. Revisit when an approval surface with a click record exists
 * (an owner-queue decision that carries the sha8): then approve from that record.
 *
 * `/goal` (LM-008) judges the transcript and runs no tools, so a summary line
 * can be typed without a run. The emitted condition therefore asks for a line
 * with a fresh run id and the approval's sha8, and the only proof of MET is a
 * deterministic `verify` exit 0 that the session runs itself after the goal
 * ends. This module prints the `/goal` line; it never starts a goal.
 *
 * A passing argv check counts only when it was seen red on the broken state its
 * criterion names (`check.broken`, #2519): `verify` creates that state in a
 * disposable copy (`acceptance-oracle.mjs`). Otherwise the criterion is
 * UNPROVEN and the verdict is never MET.
 *
 * No I/O here except through injected functions; the CLI is
 * `scripts/acceptance-contract.mjs`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { receiptWorthy } from './gate-receipt.mjs';

/**
 * Version 2 (#2519) adds `check.broken`. A plugin from before it knows only
 * version 1 and refuses a version 2 contract, instead of running its checks
 * without the probe. Version 1 stays readable; its checks name no broken state.
 */
export const SCHEMA_VERSION = 2;
const READABLE_SCHEMAS = Object.freeze([1, SCHEMA_VERSION]);
export const CONTRACT_DIR = '.orchestrator/acceptance';
export const LEVELS = Object.freeze(['unset', 'required', 'optional']);
export const DEFAULT_BOUND = Object.freeze({ turns: 20, minutes: 60 });
export const DEFAULT_CHECK_TIMEOUT_S = 300;
/**
 * Default timeout of the GATES check (#2316): the 900 s per-command ceiling of
 * the gate itself (`DEFAULT_GATE_TIMEOUT_MS`, scripts/lib/process-group.mjs).
 * The full gate of this repo took 310–325 s, so 300 s booked a green gate as
 * timeout. Ceiling (BV-004): a repo whose `gate.timeout-path-b-ms` exceeds
 * 900 000 still needs `timeout_s` raised by hand in the draft; revisit when one
 * reports a GATES timeout under such a setting.
 */
export const DEFAULT_GATE_TIMEOUT_S = 900;
/** Timeout of a drafted § Wiring grep (#2467): it runs in milliseconds, and 300 s each would push a few rows past {@link FOREGROUND_BUDGET_S}. */
export const WIRING_CHECK_TIMEOUT_S = 10;
/** The built-in gate check: the project's full quality gate (test, typecheck, lint). */
export const GATE_CHECK = 'full-gate';
export const GATES_CRITERION_ID = 'GATES';
/** `/goal` accepts a condition of at most 4000 characters (docs/reference/loop-and-monitor-routing.md). */
export const GOAL_CONDITION_MAX = 4000;
/**
 * The Bash tool of Claude Code ends a foreground call after 600 s. A verify run
 * whose timeouts add up to more is told to run in the background instead.
 */
export const FOREGROUND_BUDGET_S = 540;

/** Exit codes of `verify` and of the CLI. Documented in the CLI `--help`. */
export const EXIT = Object.freeze({
  MET: 0,
  INPUT: 1,
  SYSTEM: 2,
  NOT_MET: 3,
  EXTERNAL_PENDING: 4,
  NOT_APPROVED: 5,
  UNPROVEN: 6,
});

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ISSUE_REF_RE = /^(?:[\w.-]+(?:\/[\w.-]+)*)?#\d+$/;
/** Placeholder for an [Abnahme] issue that `/plan` creates only in Phase 6.4. */
export const PENDING_ISSUE = 'pending';

/** @param {unknown} id */
export function isValidContractId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

/** `v001.json` for version 1. */
export function versionFileName(version) {
  return `v${String(version).padStart(3, '0')}.json`;
}

/** `v001` for version 1. */
export function versionLabel(version) {
  return `v${String(version).padStart(3, '0')}`;
}

/** `v001.verify.json` for version 1: the result of the last `verify` of that version (#2348). */
export function resultFileName(version) {
  return `v${String(version).padStart(3, '0')}.verify.json`;
}

/** `v001.goal.json` for version 1: the record of the last `/goal` line printed for that version (#2351). */
export function goalFileName(version) {
  return `v${String(version).padStart(3, '0')}.goal.json`;
}

/** Full commit SHA (SHA-1 or SHA-256), the only `approval.commit` shape handed to git (#2349 point 2). */
export function isCommitSha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40,64}$/.test(value);
}

/** Parse `v001.json` → 1; anything else (including `v001.verify.json`) → null. */
export function parseVersionFileName(name) {
  const m = /^v(\d{3,})\.json$/.exec(name);
  return m ? Number(m[1]) : null;
}

/**
 * A source document as the contract stores it: relative to the repository, with
 * forward slashes, spelled as on disk. `draft` and the `/close` lookup both use
 * it, so `docs/PRD/a.md` on a case-insensitive disk, another Unicode form or a
 * linked directory still name the same source (#2519). Null when the document
 * lies outside the repository. A file that does not exist keeps its spelling.
 * @param {(path: string) => string} realpath `realpathSync.native`, which also corrects the spelling
 */
export function sourceRelPath(repoRoot, path, realpath) {
  const typed = resolve(repoRoot, path);
  let rel;
  try {
    rel = relative(realpath(repoRoot), realpath(typed));
  } catch {
    rel = relative(resolve(repoRoot), typed);
  }
  rel = rel.split('\\').join('/');
  return rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel) ? null : rel;
}

/** JSON with object keys sorted at every depth — the input of every hash here. */
export function canonicalJson(value) {
  return JSON.stringify(sortKeysDeep(value));
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .filter((k) => value[k] !== undefined)
        .sort()
        .map((k) => [k, sortKeysDeep(value[k])]),
    );
  }
  return value;
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * SHA-256 over everything the approval vouches for. `approval` itself is
 * excluded, so recording it does not change the hash.
 */
export function contractHash(contract) {
  const { schema, id, version, source, criteria, bound } = contract;
  return sha256(canonicalJson({ schema, id, version, source, criteria, bound }));
}

/**
 * The hash the owner reviews before approval (`/plan` § 5.3). It equals
 * `contractHash` except that every `external.issue` counts as the same value:
 * the [Abnahme] issues exist only after Phase 6.4, and filling in their numbers
 * must not invalidate the review. `approve --expect` compares against this.
 */
export function reviewHash(contract) {
  const criteria = (contract.criteria ?? []).map((c) => (c && c.external ? { ...c, external: { issue: '*' } } : c));
  return contractHash({ ...contract, criteria });
}

/**
 * Differences between the criteria texts of the acceptance contract and those
 * the source yields today. Only `{id, text}` count, so a status note appended to
 * an MVP item is no drift (HR-101). Two kinds of criteria are not from the
 * parsed source and are never "no longer in the source": the built-in GATES, and
 * external criteria added by hand for rows of the PRD's External Acceptance
 * table (the parser leaves that table out). Empty array = in step.
 *
 * Ceiling (#2316 point 5): a source criterion that is switched to `external`
 * and later struck from the source reports no drift, because nothing in the
 * file tells it apart from a hand-added External Acceptance row. Telling them
 * apart needs a new field in the contract; revisit when the first contract
 * shows such a case.
 * @returns {string[]}
 */
export function sourceDrift(contract, sourceCriteria) {
  const mine = new Map(contract.criteria.filter((c) => c.id !== GATES_CRITERION_ID).map((c) => [c.id, c]));
  const theirs = new Map(sourceCriteria.map((c) => [c.id, c.text]));
  const out = [];
  for (const [id, text] of theirs) {
    if (!mine.has(id)) out.push(`${id}: in the source, missing here`);
    else if (mine.get(id).text !== text) out.push(`${id}: text differs from the source`);
  }
  for (const [id, c] of mine) if (!theirs.has(id) && !c.external) out.push(`${id}: no longer in the source`);
  return out;
}

// ---------------------------------------------------------------- sources

const MVP_ITEM_RE = /^\s*[-*]\s*\[([ xX])\]\s*\*\*(MVP-\d{3,})\s*[—–-]\s*(.+?)\*\*\s*(.*)$/;

/**
 * Criteria from the `## MVP Scope (IN)` section of an MVP.md
 * (projects-baseline `templates/shared/MVP.md.template`):
 * `- [ ] **MVP-001 — Name** — acceptance criterion`. An `_Erfüllt, wenn …_`
 * clause is the criterion when present; trailing status notes `_(…)_` are cut.
 * Ticked items are kept and marked `doneInSource` — nothing is dropped silently.
 * @returns {{id: string, text: string, doneInSource?: true}[]}
 */
export function criteriaFromMvp(markdown) {
  const section = sectionBody(markdown, /^##\s+MVP Scope \(IN\)\s*$/im, /^##\s+/m);
  if (section === null) return [];
  const out = [];
  for (const line of section.split(/\r?\n/)) {
    const m = MVP_ITEM_RE.exec(line);
    if (!m) continue;
    const name = m[3].trim();
    let rest = m[4].replace(/^\s*[—–-]\s*/, '');
    const fulfilled = /_(Erfüllt, wenn[^_]+)_/.exec(rest);
    if (fulfilled) rest = fulfilled[1];
    else rest = rest.replace(/\s*_\([^)]*\)_.*$/, '');
    const criterion = rest.replace(/^[*_]+|[*_]+$/g, '').trim();
    out.push({
      id: m[2],
      text: criterion ? `${name}: ${criterion}` : name,
      ...(m[1].toLowerCase() === 'x' ? { doneInSource: true } : {}),
    });
  }
  return out;
}

/**
 * Criteria from `## 3. Acceptance Criteria` of a PRD in the template form of
 * `skills/plan/prd-feature-template.md`: every fenced gherkin block is one
 * criterion. Ids are `<area-slug>-<n>` per `###` heading, so a scenario added
 * to one area does not renumber another. The `Oracle:` line under a block is
 * kept as text — it is not a command. `### External Acceptance` and anything
 * after it are not criteria for a goal run. A PRD without that section (the full
 * template, `prd-full-template.md`) is read from its § 5.A EARS statements instead.
 * @returns {{id: string, text: string, area: string|null, oracle?: string}[]}
 */
export function criteriaFromPrd(markdown) {
  let section = sectionBody(markdown, /^##\s+3\.\s+Acceptance Criteria\s*$/im, /^##\s+(?!#)/m);
  if (section === null) return criteriaFromEars(markdown);
  const ext = /^###\s+External Acceptance\b/im.exec(section);
  if (ext) section = section.slice(0, ext.index);
  const out = [];
  const perArea = new Map();
  const lines = section.split(/\r?\n/);
  let area = null;
  for (let i = 0; i < lines.length; i += 1) {
    const heading = /^###\s+(.+?)\s*$/.exec(lines[i]);
    if (heading) {
      area = heading[1];
      continue;
    }
    if (!/^```\s*gherkin\s*$/i.test(lines[i])) continue;
    const body = [];
    i += 1;
    while (i < lines.length && !/^```\s*$/.test(lines[i])) body.push(lines[i++].trim());
    let oracle = null;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (/^```/.test(lines[j]) || /^###\s/.test(lines[j])) break;
      const m = /^Oracle:\s*(.+)$/.exec(lines[j].trim());
      if (m) {
        oracle = m[1].trim();
        break;
      }
    }
    const text = body.filter(Boolean).join(' / ');
    if (!text) continue;
    const slug = slugify(area ?? 'ac');
    const n = (perArea.get(slug) ?? 0) + 1;
    perArea.set(slug, n);
    out.push({ id: `${slug}-${n}`, text, area, ...(oracle ? { oracle } : {}) });
  }
  return out;
}

// A template placeholder such as `{{system}}`; a real `{{ t('x') }}` (quotes, parens) is not one.
const EARS_PLACEHOLDER_RE = /\{\{[A-Za-z][\w -]*\}\}/;

/**
 * Criteria from `## 5.A Acceptance Criteria (EARS)` of a full PRD
 * (`skills/plan/prd-full-template.md`, #2468): every bullet is one criterion,
 * a continuation line indented under it is part of its text. Ids are
 * `<area-slug>-<n>` per `###` heading, as for § 3 gherkin blocks. The bold
 * pattern labels (`**Event-driven** …`) are not criteria, and a bullet that still
 * holds a template placeholder is the template's own line, not a criterion.
 * Only read when the PRD has no `## 3. Acceptance Criteria` (the full template's
 * § 3 is its personas), so one source never yields two criterion sets.
 * @returns {{id: string, text: string, area: string|null}[]}
 */
function criteriaFromEars(markdown) {
  const section = sectionBody(markdown, /^##\s+5\.A\s+Acceptance Criteria\b.*$/im, /^##\s+(?!#)/m);
  if (section === null) return [];
  const items = [];
  let area = null;
  let current = null;
  for (const line of section.split(/\r?\n/)) {
    const heading = /^###\s+(.+?)\s*$/.exec(line);
    if (heading) {
      area = heading[1];
      current = null;
      continue;
    }
    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (bullet) {
      current = { area, parts: [bullet[1].trim()] };
      items.push(current);
    } else if (current && /^\s+\S/.test(line)) current.parts.push(line.trim());
    else current = null;
  }
  const out = [];
  const perArea = new Map();
  for (const { area: a, parts } of items) {
    const text = parts.join(' ');
    if (EARS_PLACEHOLDER_RE.test(text)) continue;
    const slug = slugify(a ?? 'ac');
    const n = (perArea.get(slug) ?? 0) + 1;
    perArea.set(slug, n);
    out.push({ id: `${slug}-${n}`, text, area: a });
  }
  return out;
}

/**
 * Criteria from the `### Wiring` table of a PRD (#2467; `skills/plan/prd-feature-template.md`
 * under § 2, `prd-full-template.md` under § 4): one criterion per row whose check is `grep -nF -e <anchor> -- <file>`, so `verify` proves without a
 * shell that the piece got connected. Columns are read by position: Piece,
 * Wired into (file), Anchor, Reached by, Issue. The Issue column is left out of
 * text and id: `/plan` § 6.4 fills it after review, and it must not count as
 * drift. Ids come from the piece (`wiring-<slug>`), so an inserted row does not
 * renumber the others; a slug already taken gets the next free suffix (`-2`, …)
 * in row order. A row is the template's own only when Piece, file and anchor
 * are all whole `{{placeholder}}`s; a real `{{ t('x') }}` anchor stays a row. The
 * file and anchor cells take their first code span when they carry more text.
 * The grep runs in milliseconds, so it gets {@link WIRING_CHECK_TIMEOUT_S}.
 *
 * A row gets no check (level `unset`, for the approver) when grep cannot prove
 * it: an empty anchor (`grep ''` matches every line), a file that is absolute
 * or leaves the repository, or a row that names its own `check: <command>`.
 * Ceiling (BV-004): such a command is not turned into argv, because that would
 * need a shell parser; the approver writes its argv by hand. Revisit when a
 * real PRD carries such rows often enough to make that toil.
 * Only a reader of the current PRD asks for its Issue hints. A draft must
 * never sign them because /plan fills the column after review (#2468).
 * @returns {{id: string, text: string, wiring: true, wiringIssue?: string, check?: {argv: string[], timeout_s: number}}[]}
 */
export function wiringFromPrd(markdown, { reservedIds = [], includeIssue = false } = {}) {
  const section = sectionBody(markdown, /^###\s+Wiring\s*$/im, /^#{1,3}\s/m);
  if (section === null) return [];
  const out = [];
  const ids = new Set(reservedIds);
  // Everything up to the separator row is the header, so a piece named "Piece" is a row like any other.
  let body = false;
  let issueWidth = 0;
  for (const line of section.split(/\r?\n/)) {
    if (!/^\s*\|/.test(line)) continue;
    const raw = line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());
    if (raw.every((c) => /^:?-+:?$/.test(c) || c === '')) {
      body = true;
      continue;
    }
    if (!body) {
      issueWidth = raw[4] === 'Issue' ? raw.length : 0;
      continue;
    }
    if (raw.length < 3) continue;
    const issue = includeIssue && raw.length === issueWidth ? unticked(raw[4]) : '';
    const piece = unticked(raw[0]);
    const file = codeSpan(raw[1]);
    const anchor = codeSpan(raw[2]);
    const reachedBy = unticked(raw[3] ?? '');
    if ([piece, file, anchor].every((c) => /^\{\{[^}]*\}\}$/.test(c))) continue;
    if (!piece && !file) continue;
    const base = `wiring-${slugify(piece || file)}`;
    let id = base;
    for (let n = 2; ids.has(id); n += 1) id = `${base}-${n}`;
    ids.add(id);
    // Own checks are named after the anchor (Reached by or a later note column), never in it.
    // `check:` opens the cell or follows `;`, `,` or `(`, so "Health check: GET /health" is no own check.
    const ownCheck = raw.slice(3).some((c) => /(?:^|[;,(]\s*)`?check:\s*\S/i.test(c));
    const text = `Wiring: ${piece} → ${file} (anchor: ${anchor}${reachedBy ? `; reached by: ${reachedBy}` : ''})`;
    // Not provable by grep in the repo: stdin (`-`), an option, absolute, drive (`C:x`) or UNC paths, `..`.
    const greppable = anchor !== '' && file !== '' && !ownCheck && !file.startsWith('-') && !isAbsolute(file)
      && !/^[A-Za-z]:/.test(file) && !/^[\\/]{2}/.test(file) && !file.split(/[\\/]/).includes('..');
    out.push({
      id,
      text,
      wiring: true,
      ...(ISSUE_REF_RE.test(issue) ? { wiringIssue: issue } : {}),
      ...(greppable ? { check: { argv: ['grep', '-nF', '-e', anchor, '--', file], timeout_s: WIRING_CHECK_TIMEOUT_S } } : {}),
    });
  }
  return out;
}

/** @param {unknown} argv — the exact argv `draft` writes for a § Wiring row */
function isWiringGrep(argv) {
  return Array.isArray(argv) && argv.length === 6
    && argv[0] === 'grep' && argv[1] === '-nF' && argv[2] === '-e' && argv[4] === '--';
}

// Exit codes and output of `grep -nF`: 0 with `<line>:<text>`, 1 without a hit, 2 for an unreadable file.
// Ceiling (BV-004): an anchor with a line break and a file that is not UTF-8 can answer differently. A table
// row has no line break. Revisit when a check names a file in another encoding.
const TEXT_SEARCH = `const [text, file] = process.argv.slice(1);
let lines;
try { lines = require('node:fs').readFileSync(file, 'utf8').split('\\n'); }
catch (error) { console.error(file + ': ' + error.message); process.exit(2); }
if (lines.at(-1) === '') lines.pop();
const hits = lines.flatMap((line, i) => (line.includes(text) ? [i + 1 + ':' + line] : []));
if (hits.length > 0) console.log(hits.join('\\n'));
process.exitCode = hits.length > 0 ? 0 : 1;`;

/**
 * The same search through Node, for a host without `grep` (native Windows,
 * #2468), or null for any other check. The approved argv stays as it is.
 * @param {unknown} argv
 * @param {string} [execPath]
 * @returns {string[] | null}
 */
export function wiringSearchWithoutGrep(argv, execPath = process.execPath) {
  return isWiringGrep(argv) ? [execPath, '-e', TEXT_SEARCH, '--', argv[3], argv[5]] : null;
}

/**
 * Is this the grep check `draft` wrote for a § Wiring row? Only that shape is
 * exempt from path drift in `verify` (its file is meant to change after
 * approval). A check the approver wrote by hand for a wiring row keeps the
 * `changed-since-approval` mark like any other check.
 */
export function isDraftedWiringCheck(criterion) {
  return Boolean(criterion?.wiring) && isWiringGrep(criterion.check?.argv);
}

/**
 * The broken state `verify` holds against a passing check, or null when the
 * criterion names none. A drafted § Wiring grep needs no hand-written one: its
 * broken state is the file without the anchor.
 * @returns {{state: string, edits: object[]}|null}
 */
export function brokenStateOf(criterion) {
  if (criterion?.check?.broken) return criterion.check.broken;
  if (!isDraftedWiringCheck(criterion)) return null;
  const [, , , anchor, , path] = criterion.check.argv;
  return { state: `${path} without the anchor`, edits: [{ path, find: anchor, replace: '' }] };
}

/** Ids of the required argv checks that name no broken state: `verify` cannot count them as met. */
export function criteriaWithoutBrokenState(contract) {
  const criteria = Array.isArray(contract?.criteria) ? contract.criteria : [];
  return criteria.filter((c) => c?.level === 'required' && c.check?.argv && !brokenStateOf(c)).map((c) => c.id);
}

// A GFM code span: a run of backticks, content, the same run (`` a`b `` keeps its inner backtick).
const CODE_SPAN_RE = /^(`+)(?!`)([\s\S]*?[^`])\1(?!`)/;

/** A table cell without the code span the PRD template puts around it; GFM strips one space each side. */
function unticked(cell) {
  const s = cell.trim();
  const m = CODE_SPAN_RE.exec(s);
  if (!m || m[0].length !== s.length) return s;
  const inner = m[2];
  return /^ .* $/s.test(inner) && inner.trim() ? inner.slice(1, -1) : inner;
}

/**
 * A file or anchor cell: its leading code span, also when a note follows
 * (`` `src/a.ts` (new) ``). A cell that does not start with one is taken whole,
 * so a code span inside a note never becomes the file.
 */
function codeSpan(cell) {
  const s = cell.trim();
  const m = CODE_SPAN_RE.exec(s);
  return m ? unticked(m[0]) : s;
}

/**
 * Today's criteria of a source document: MVP items when it has any, else the
 * PRD's § 3 scenarios (or, without § 3, its § 5.A EARS statements) plus its § Wiring rows. `kind` pins the reading of a
 * source whose acceptance contract already exists. Shared by `draft` and the
 * drift check, so a wiring criterion is never reported as "no longer in the source".
 * @param {string} markdown
 * @param {'mvp'|'prd'} [kind]
 * @param {{includeIssue?: boolean}} [options] Current PRD hints for verification only.
 */
export function sourceCriteriaOf(markdown, kind, { includeIssue = false } = {}) {
  const mvp = kind === 'prd' ? [] : criteriaFromMvp(markdown);
  if (mvp.length || kind === 'mvp') return { kind: 'mvp', criteria: mvp };
  const features = criteriaFromPrd(markdown);
  // A feature area named "Wiring X" already owns wiring-x-1 (#2468).
  const wiring = wiringFromPrd(markdown, { reservedIds: features.map((c) => c.id), includeIssue });
  return { kind: 'prd', criteria: [...features, ...wiring] };
}

function slugify(text) {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return s || 'ac';
}

function sectionBody(markdown, startRe, endRe) {
  const start = startRe.exec(markdown);
  if (!start) return null;
  const rest = markdown.slice(start.index + start[0].length);
  const end = endRe.exec(rest);
  return end ? rest.slice(0, end.index) : rest;
}

// ---------------------------------------------------------------- lifecycle

/**
 * A fresh, unapproved v001. Every source criterion starts at level `unset`: no
 * source format carries a required/optional marker, so classification belongs
 * to whoever approves. The built-in GATES criterion (the project's full quality
 * gate) is added as required; the approver may lower it to optional. A
 * § Wiring row with a grep check (#2467, {@link wiringFromPrd}) also starts as
 * required: its check is already concrete.
 */
export function draftContract({ id, sourcePath, sourceKind, criteria }) {
  return {
    schema: SCHEMA_VERSION,
    id,
    version: 1,
    source: { path: sourcePath, kind: sourceKind },
    criteria: [
      {
        id: GATES_CRITERION_ID,
        text: 'The project quality gates (test, typecheck, lint from Session Config) pass.',
        level: 'required',
        check: { gate: GATE_CHECK, timeout_s: DEFAULT_GATE_TIMEOUT_S },
      },
      ...criteria.map((c) => ({ ...c, level: c.wiring && c.check ? 'required' : 'unset' })),
    ],
    bound: { ...DEFAULT_BOUND },
    approval: null,
  };
}

/**
 * Everything that keeps an acceptance contract from approval. Empty = approvable.
 * @returns {string[]}
 */
export function approvalProblems(contract) {
  const problems = [];
  if (!contract || typeof contract !== 'object') return ['acceptance contract is not an object'];
  if (!READABLE_SCHEMAS.includes(contract.schema)) problems.push(`schema must be ${READABLE_SCHEMAS.join(' or ')}`);
  else if (contract.schema === 1 && Array.isArray(contract.criteria) && contract.criteria.some((c) => c?.check?.broken !== undefined)) {
    problems.push(`check.broken needs schema ${SCHEMA_VERSION}: an older plugin would skip it without a word`);
  }
  if (!isValidContractId(contract.id)) problems.push('id must be lower-case letters, digits and hyphens');
  if (!Number.isInteger(contract.version) || contract.version < 1) problems.push('version must be an integer ≥ 1');
  if (contract.approval) problems.push(`version ${contract.version} is already approved; use revise for a change`);
  const bound = contract.bound ?? {};
  for (const key of ['turns', 'minutes']) {
    if (!Number.isInteger(bound[key]) || bound[key] < 1) problems.push(`bound.${key} must be an integer ≥ 1`);
  }
  if (!Array.isArray(contract.criteria) || contract.criteria.length === 0) {
    problems.push('criteria must be a non-empty array');
    return problems;
  }
  const seen = new Set();
  let required = 0;
  for (const c of contract.criteria) {
    const label = typeof c?.id === 'string' && c.id ? c.id : '(no id)';
    if (seen.has(label)) problems.push(`${label}: duplicate id`);
    seen.add(label);
    if (typeof c?.text !== 'string' || !c.text.trim()) problems.push(`${label}: text is empty`);
    if (!LEVELS.includes(c?.level) || c.level === 'unset') {
      problems.push(`${label}: level must be required or optional`);
      continue;
    }
    if (c.level !== 'required') continue;
    required += 1;
    const hasCheck = c.check !== undefined;
    const hasExternal = c.external !== undefined;
    if (hasCheck && hasExternal) problems.push(`${label}: give either check or external, not both`);
    if (!hasCheck && !hasExternal) {
      problems.push(`${label}: a required criterion needs check.argv, check.gate or external.issue`);
    }
    if (hasCheck) problems.push(...checkProblems(label, c.check));
    if (hasExternal && c.external?.issue === PENDING_ISSUE) {
      problems.push(`${label}: external.issue is still "${PENDING_ISSUE}"; create the [Abnahme] issue (/plan § 6.4) and fill in its number`);
    } else if (hasExternal && !(c.external && typeof c.external.issue === 'string' && ISSUE_REF_RE.test(c.external.issue))) {
      problems.push(`${label}: external must be {"issue": "#N"} — the [Abnahme] issue that carries this criterion`);
    }
  }
  if (required === 0) problems.push('at least one criterion must be required');
  return problems;
}

function checkProblems(label, check) {
  if (!check || typeof check !== 'object' || Array.isArray(check)) return [`${label}: check must be an object`];
  const out = [];
  const { argv, gate, timeout_s: timeout, broken } = check;
  if (gate !== undefined && argv !== undefined) out.push(`${label}: check takes either argv or gate`);
  else if (gate !== undefined) {
    if (gate !== GATE_CHECK) out.push(`${label}: check.gate must be "${GATE_CHECK}"`);
  } else if (!Array.isArray(argv) || argv.length === 0 || !argv.every((a) => typeof a === 'string')) {
    out.push(`${label}: check.argv must be a non-empty array of strings (it runs without a shell)`);
  } else if (!argv[0].trim()) {
    out.push(`${label}: check.argv[0] must name a program`);
  }
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1)) {
    out.push(`${label}: check.timeout_s must be an integer ≥ 1`);
  }
  if (broken !== undefined) {
    if (gate !== undefined) out.push(`${label}: check.broken goes with argv; the gate check takes none`);
    else out.push(...brokenProblems(label, broken));
  }
  return out;
}

/** A repo-relative file path: the edit is applied inside a copy and must not be able to leave it. */
function isInnerPath(path) {
  return typeof path === 'string' && path.trim() !== '' && !isAbsolute(path) && !/^[A-Za-z]:/.test(path)
    && !/^[\\/]/.test(path) && !path.split(/[\\/]/).includes('..');
}

function brokenProblems(label, broken) {
  const out = [];
  if (typeof broken?.state !== 'string' || !broken.state.trim()) out.push(`${label}: check.broken.state must say in words what is broken`);
  if (!Array.isArray(broken?.edits) || broken.edits.length === 0) return [...out, `${label}: check.broken.edits must be a non-empty array`];
  broken.edits.forEach((e, i) => {
    const at = `${label}: check.broken.edits[${i}]`;
    if (!isInnerPath(e?.path)) out.push(`${at}.path must be a file path inside the repository`);
    const replaces = typeof e?.find === 'string' && e.find !== '' && typeof e.replace === 'string' && e.replace !== e.find;
    const removes = e?.remove === true && e.find === undefined && e.replace === undefined;
    if (!removes && !(replaces && e.remove === undefined)) out.push(`${at} needs either find and a different replace, or "remove": true`);
  });
  return out;
}

/** Timeout of one check in seconds: its `timeout_s`, else the default of its kind. */
export function checkTimeoutSeconds(check) {
  return check.timeout_s ?? (check.gate === undefined ? DEFAULT_CHECK_TIMEOUT_S : DEFAULT_GATE_TIMEOUT_S);
}

/**
 * Sum of the timeouts of every check run of `verify`, in seconds. A check with a
 * broken state runs three times: in the checkout, broken, and unbroken in a copy.
 */
export function checkBudgetSeconds(contract) {
  return contract.criteria
    .filter((c) => c.level === 'required' && c.check)
    .reduce((sum, c) => sum + checkTimeoutSeconds(c.check) * (brokenStateOf(c) ? 3 : 1), 0);
}

/**
 * Record an approval. Throws with `.problems` when the contract is not
 * approvable, or when `expect` (the review hash prefix the owner saw) does not
 * match the file being approved.
 */
export function approveContract(contract, { by, evidence, expect, commit = null, now = new Date() }) {
  const problems = approvalProblems(contract);
  if (expect !== undefined) {
    const want = String(expect).trim().toLowerCase();
    if (!/^[0-9a-f]{8,64}$/.test(want)) problems.push('--expect must be the hex prefix (≥ 8) that status printed as review');
    else if (!reviewHash(contract).startsWith(want)) problems.push(`the file changed since review ${want}: review it again before approval`);
  }
  if (!by || !String(by).trim()) problems.push('approval needs --by (a role such as owner, not a personal name)');
  if (!evidence || !String(evidence).trim()) problems.push('approval needs --evidence (queue click, AUQ answer, issue note)');
  if (problems.length) {
    const err = new Error(`not approvable: ${problems.join('; ')}`);
    err.problems = problems;
    throw err;
  }
  return {
    ...contract,
    // `commit`, the repo HEAD at approval (#2315), lets verify see check paths changed since.
    approval: { by: String(by).trim(), at: now.toISOString(), evidence: String(evidence).trim(), sha256: contractHash(contract), commit },
  };
}

/**
 * Is this exact file content the approved one?
 * @returns {{ok: boolean, reason: null|'not-approved'|'changed-after-approval', sha256: string}}
 */
export function approvalState(contract) {
  const hash = contractHash(contract);
  if (!contract?.approval) return { ok: false, reason: 'not-approved', sha256: hash };
  if (contract.approval.sha256 !== hash) return { ok: false, reason: 'changed-after-approval', sha256: hash };
  return { ok: true, reason: null, sha256: hash };
}

/** The next version, unapproved, as the starting point for a change. */
export function reviseContract(contract) {
  return { ...JSON.parse(JSON.stringify(contract)), schema: SCHEMA_VERSION, version: contract.version + 1, approval: null };
}

/**
 * The argv of the built-in GATES check: this plugin's full gate with the
 * repo's own Session Config (`parse-config.mjs` output), like every other
 * full-gate caller (skills/quality-gates/SKILL.md). `--receipt` reuses a green
 * run on the same content tree.
 */
export function gateArgv({ execPath, pluginRoot, config }) {
  return [execPath, join(pluginRoot, 'scripts', 'run-quality-gate.mjs'), '--variant', 'full-gate', '--config', config, '--receipt'];
}

// ---------------------------------------------------------------- verify

/** Why a check run gave no answer of its own, or null when its exit code is one. */
export function runReason(r) {
  const survived = (r.survivors?.length ?? 0) + (r.leftoverGroup?.survivors?.length ?? 0);
  return r.timedOut ? 'timeout' : r.error ? 'spawn' : survived ? 'survivors' : null;
}

/**
 * Why a full gate that exited 0 proves nothing, or null when it does. The gate
 * also exits 0 when every command is `skip` or one is a placeholder (`echo ok`),
 * so its result is held to the standard a reusable green run has to meet.
 * @param {string|undefined} output what the gate printed; its result is one JSON line
 * @returns {null|{proven: false, reason: string, detail?: string}}
 */
export function gateGap(output) {
  for (const line of String(output ?? '').split(/\r?\n/).reverse()) {
    if (!line.startsWith('{')) continue;
    let envelope;
    try { envelope = JSON.parse(line); } catch { continue; }
    if (envelope?.variant !== 'full-gate') continue;
    if (receiptWorthy(envelope)) return null;
    const stubs = Object.keys(envelope.stubbed ?? {});
    return {
      proven: false,
      reason: 'gate-measured-nothing',
      detail: stubs.length > 0 ? `placeholder command for ${stubs.join(' and ')}` : 'no command ran',
    };
  }
  return { proven: false, reason: 'gate-result-missing' };
}

/**
 * Run every required check and judge the acceptance contract. Spawn errors,
 * timeouts and processes that survive the kill ladder are FAIL with a reason,
 * never a crash of `verify`. A passing argv check is PASS only when `probe` saw it
 * fail on its broken state, else UNPROVEN (#2519). The full gate needs a result
 * that shows a command ran, see {@link gateGap}.
 * @param {object} contract an approved acceptance contract (the caller checked `approvalState`)
 * @param {{
 *   run: (check: {argv?: string[], gate?: string}, timeoutMs: number) => Promise<{exitCode: number, durationMs: number, timedOut?: boolean, error?: string|null, survivors?: number[]|null, leftoverGroup?: {survivors: number[]}|null, output?: string, fullOutput?: string}>,
 *   probe?: (criterion: object) => Promise<{proven: boolean, reason: null|string, detail?: string}>,
 *   now?: () => Date,
 *   runId?: () => string,
 *   pathDrift?: (criterion: object) => 'unchanged'|'changed-since-approval'|'added-since-approval'|'not-measurable'|'none',
 * }} deps `pathDrift` tells whether the paths a check names changed since the
 *   approval (#2315); the caller measures it before the first check runs.
 */
export async function verifyContract(contract, {
  run, probe = async () => ({ proven: false, reason: 'no-probe' }), now = () => new Date(), runId = newRunId, pathDrift = () => 'none',
}) {
  const startedAt = now();
  const id = runId();
  const results = [];
  for (const c of contract.criteria) {
    if (c.level !== 'required') {
      results.push({ id: c.id, level: c.level, status: 'OPTIONAL' });
      continue;
    }
    if (c.external) {
      results.push({ id: c.id, level: c.level, status: 'EXTERNAL', issue: c.external.issue });
      continue;
    }
    const drift = pathDrift(c);
    const timeoutMs = checkTimeoutSeconds(c.check) * 1000;
    let r;
    try {
      r = await run(c.check, timeoutMs);
    } catch (error) {
      r = { exitCode: -1, durationMs: 0, error: error.message };
    }
    const reason = runReason(r);
    const pass = r.exitCode === 0 && reason === null;
    // The gate has no broken state: it runs the project's own commands, not a check of this contract.
    // It has to show that it ran something, though.
    const oracle = !pass ? null : c.check.gate === undefined ? await probe(c) : gateGap(r.fullOutput ?? r.output);
    results.push({
      id: c.id,
      level: c.level,
      status: !pass ? 'FAIL' : oracle && !oracle.proven ? 'UNPROVEN' : 'PASS',
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      ...(reason ? { reason } : {}),
      ...(r.error ? { error: r.error } : {}),
      ...(!pass && r.output ? { outputTail: String(r.output).split(/\r?\n/).slice(-20).join('\n') } : {}),
      drift,
      ...(oracle ? { oracle: oracle.proven ? 'proven' : oracle.reason } : {}),
      ...(oracle?.detail ? { oracleDetail: oracle.detail } : {}),
    });
  }
  const checked = results.filter((r) => ['PASS', 'FAIL', 'UNPROVEN'].includes(r.status));
  const passed = checked.filter((r) => r.status === 'PASS').length;
  const unproven = checked.filter((r) => r.status === 'UNPROVEN').length;
  const external = results.filter((r) => r.status === 'EXTERNAL').length;
  let verdict;
  if (passed + unproven < checked.length) verdict = 'NOT-MET';
  else if (unproven > 0) verdict = 'UNPROVEN';
  else if (external > 0) verdict = 'EXTERNAL-PENDING';
  else verdict = 'MET';
  const sha8 = contractHash(contract).slice(0, 8);
  const finishedAt = now();
  const summary = summaryLine({ contract, sha8, passed, checked: checked.length, unproven, external, verdict, run: id, at: finishedAt });
  const exitCode = EXIT[verdict.replace('-', '_')];
  return { results, passed, checked: checked.length, unproven, external, verdict, summary, exitCode, runId: id, sha8, startedAt, finishedAt };
}

function newRunId() {
  return randomUUID().replace(/-/g, '').slice(0, 8);
}

/** Schema of the result file `vNNN.verify.json`, documented in docs/reference/loop-and-monitor-routing.md (#2348). */
export const RESULT_SCHEMA_VERSION = 1;
const MAIN_CHECKOUT = Object.freeze({ kind: 'main', name: null });

function criterionResult(r) {
  if (r.status === 'OPTIONAL') return 'not-run';
  if (r.status === 'EXTERNAL') return 'external-pending';
  if (r.status === 'PASS') return 'met';
  if (r.status === 'UNPROVEN') return 'oracle-unproven';
  if (r.reason === 'timeout') return 'timeout';
  if (r.reason === 'spawn') return 'not-started';
  return 'not-met';
}

/**
 * The result file of one `verify` run (#2348). Built from a whitelist: no check
 * output and no error text, so nothing a check printed lands in it. `run_id`
 * and `sha8` are the values of the summary line, `finished_at` is its `at=`.
 */
export function verifyRecord({ contract, outcome, notes = [], checkout = MAIN_CHECKOUT, head = null }) {
  return {
    schema: RESULT_SCHEMA_VERSION,
    id: contract.id,
    version: contract.version,
    run_id: outcome.runId,
    sha8: outcome.sha8,
    approval_commit: contract.approval?.commit ?? null,
    checkout,
    head,
    started_at: outcome.startedAt.toISOString(),
    finished_at: outcome.finishedAt.toISOString(),
    verdict: outcome.verdict,
    refused: null,
    notes,
    criteria: outcome.results.map((r) => ({
      id: r.id,
      level: r.level,
      result: criterionResult(r),
      // A check that never started has no exit code; the 1 or -1 on its line is a stand-in.
      exit_code: r.reason === 'spawn' ? null : r.exitCode ?? null,
      reason: r.reason ?? null,
      duration_ms: r.durationMs ?? null,
      issue: r.issue ?? null,
      paths: r.drift ?? null,
      oracle: r.oracle ?? null,
    })),
  };
}

/**
 * The result file of a `verify` that refused the version and ran nothing
 * (`refused`: `not-approved`, `changed-after-approval` or `invalid`). It
 * replaces an earlier result of the same version, so a reader never shows a
 * MET for a file that has changed since.
 */
export function refusedRecord({ contract, refused, at = new Date(), runId = newRunId, notes = [], checkout = MAIN_CHECKOUT, head = null }) {
  const criteria = Array.isArray(contract.criteria) ? contract.criteria : [];
  return {
    schema: RESULT_SCHEMA_VERSION,
    id: contract.id,
    version: contract.version,
    run_id: runId(),
    sha8: typeof contract.approval?.sha256 === 'string' ? contract.approval.sha256.slice(0, 8) : null,
    approval_commit: contract.approval?.commit ?? null,
    checkout,
    head,
    started_at: at.toISOString(),
    finished_at: at.toISOString(),
    verdict: 'REFUSED',
    refused,
    notes,
    criteria: criteria.map((c) => ({
      id: typeof c?.id === 'string' ? c.id : null,
      level: typeof c?.level === 'string' ? c.level : null,
      result: 'not-run',
      exit_code: null,
      reason: null,
      duration_ms: null,
      issue: null,
      paths: null,
      oracle: null,
    })),
  };
}

/**
 * The argv elements of a check that look like paths inside the repo, as
 * repo-relative POSIX paths (#2315): no leading `-`, no whitespace, and a `/`,
 * a `\` or a file extension. Paths outside `repoRoot` (the node binary, `../x`)
 * are dropped.
 *
 * Ceiling (BV-004): `--flag=path` and paths inside a code string are not seen.
 * Revisit when a real contract names its test file that way.
 */
export function checkPaths(argv, repoRoot) {
  const root = resolve(repoRoot);
  const out = [];
  for (const arg of Array.isArray(argv) ? argv : []) {
    if (typeof arg !== 'string' || !arg || arg.startsWith('-') || /\s/.test(arg)) continue;
    if (!/[/\\]/.test(arg) && !/\.[A-Za-z0-9]{1,8}$/.test(arg)) continue;
    const rel = relative(root, isAbsolute(arg) ? arg : resolve(root, arg));
    if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) continue;
    const posix = rel.split('\\').join('/');
    if (!out.includes(posix)) out.push(posix);
  }
  return out;
}

/** The one line a `/goal` condition points at. */
export function summaryLine({ contract, sha8, passed, checked, unproven = 0, external, verdict, run, at }) {
  return `ACCEPTANCE ${contract.id} ${versionLabel(contract.version)} ${sha8}: `
    + `required ${passed}/${checked} pass, ${unproven ? `${unproven} oracle unproven, ` : ''}${external} external, verdict ${verdict} run=${run} at=${at.toISOString()}`;
}

/** Per-criterion lines printed before the summary. */
export function resultLines(results) {
  return results.map((r) => {
    if (r.status === 'OPTIONAL') return `OPTIONAL ${r.id}`;
    if (r.status === 'EXTERNAL') return `EXTERNAL ${r.id} — checked in ${r.issue}`;
    const drift = r.drift === 'changed-since-approval' || r.drift === 'added-since-approval'
      ? ` ${r.drift}`
      : r.drift === 'not-measurable' ? ' paths-not-measurable' : '';
    const oracle = r.status === 'UNPROVEN' ? ` oracle=${r.oracle}${r.oracleDetail ? ` (${r.oracleDetail})` : ''}` : '';
    const extra = `${r.reason ? ` reason=${r.reason}` : ''}${oracle}${drift}`;
    const head = `${r.status} ${r.id} exit=${r.exitCode} ${r.durationMs}ms${extra}`;
    return r.outputTail ? `${head}\n${r.outputTail.split('\n').map((l) => `    ${l}`).join('\n')}` : head;
  });
}

// ---------------------------------------------------------------- /goal line

/**
 * The `/goal` command for an approved acceptance contract. It is printed, never
 * started. A contract with an external criterion can never reach MET inside a
 * goal run; the line then stops at EXTERNAL-PENDING and names the issues.
 * @param {object} contract approved
 * @param {{verifyCommand: string}} opts the exact shell line that runs `verify` for this version
 * @returns {{line: string, condition: string, externalIssues: string[], background: boolean}}
 */
export function goalLine(contract, { verifyCommand }) {
  const sha8 = contractHash(contract).slice(0, 8);
  const ver = versionLabel(contract.version);
  const externalIssues = contract.criteria.filter((c) => c.level === 'required' && c.external).map((c) => c.external.issue);
  const target = externalIssues.length ? 'EXTERNAL-PENDING' : 'MET';
  const background = checkBudgetSeconds(contract) > FOREGROUND_BUDGET_S;
  const { turns, minutes } = contract.bound;
  const condition = [
    `Run \`${verifyCommand}\` after every change`,
    background
      ? '(its checks can outlast a 600 s tool call: run it in the background and wait for its exit)'
      : '(Bash timeout 600000 ms)',
    'and quote its last output line verbatim in your reply.',
    `Done only when that command, run in this turn, printed a line that starts with "ACCEPTANCE ${contract.id} ${ver} ${sha8}:",`,
    `says "verdict ${target}" and carries a run= id that appears nowhere earlier in the conversation;`,
    'a line from an earlier turn or typed without running the command does not count.',
    externalIssues.length ? `Criteria checked in ${externalIssues.join(', ')} stay open; do not try to close them.` : null,
    `Or stop after ${turns} turns or ${minutes} minutes and report the last verify output.`,
  ].filter(Boolean).join(' ');
  if (condition.length > GOAL_CONDITION_MAX) {
    throw new Error(`goal condition has ${condition.length} characters, /goal accepts at most ${GOAL_CONDITION_MAX}`);
  }
  return { line: `/goal ${condition}`, condition, externalIssues, background, target };
}

/** Schema of `vNNN.goal.json`, documented in docs/reference/loop-and-monitor-routing.md (#2351). */
export const GOAL_SCHEMA_VERSION = 1;

/**
 * The record of one printed `/goal` line (#2351). It proves only WHEN the line
 * was issued: `/goal` is native, and nothing here sees whether it was started,
 * is still running or has ended. `run_id` identifies this issue of the line; it
 * is not in the line and not a `verify` run id. `bound` is the turn and minute
 * limit exactly as the line states it, `target` the verdict its condition waits for.
 */
export function goalRecord({ contract, target, at = new Date(), runId = newRunId, checkout = MAIN_CHECKOUT, head = null }) {
  return {
    schema: GOAL_SCHEMA_VERSION,
    id: contract.id,
    version: contract.version,
    run_id: runId(),
    sha8: contractHash(contract).slice(0, 8),
    checkout,
    head,
    issued_at: at.toISOString(),
    bound: { turns: contract.bound.turns, minutes: contract.bound.minutes },
    target,
  };
}
