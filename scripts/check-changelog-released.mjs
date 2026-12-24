#!/usr/bin/env node
/**
 * Fails when a CHANGELOG section of an already released version would differ
 * from the one on the default branch (#2541).
 *
 * Usage: node scripts/check-changelog-released.mjs [<base-ref>]  (default origin/main)
 * Exit: 0 unchanged · 1 a released section differs · 2 nothing could be checked.
 *
 * It judges the merge of the base ref with HEAD, not HEAD alone: a branch that
 * forked before a release has no released section yet, and the 3-way merge
 * files its [Unreleased] lines under that section without a conflict.
 *
 * A deliberate correction of a published section names its version in a commit
 * trailer on the branch: `Changelog-Correction: 1.2.3`.
 *
 * Ceiling: the merge is judged when the pipeline runs, so a release landing
 * afterwards needs a new pipeline.
 */
import { spawnSync } from './lib/native-command.mjs';

const FILE = 'CHANGELOG.md';
const base = process.argv[2] || 'origin/main';
const git = (...args) => spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function unchecked(reason) {
  console.error(`[changelog-released] FAIL: ${reason} - nothing was checked`);
  process.exit(2);
}

function show(rev) {
  const res = git('show', `${rev}:${FILE}`);
  if (res.status !== 0) unchecked(`cannot read ${FILE} at ${rev}: ${(res.stderr || String(res.error)).trim()}`);
  return res.stdout;
}

/** Released sections by version: heading and body, with 1-based line numbers. */
function releasedSections(text) {
  const sections = new Map();
  let current = null;
  text.split('\n').forEach((line, index) => {
    if (line.startsWith('## ')) {
      const version = line.match(/^## \[(\d+\.\d+\.\d+[^\]]*)\]/)?.[1];
      current = version ? (sections.get(version) ?? []) : null;
      if (version) sections.set(version, current);
    }
    current?.push({ line, number: index + 1 });
  });
  return sections;
}

const released = releasedSections(show(base));
if (released.size === 0) unchecked(`${base} has no "## [x.y.z]" heading in ${FILE}`);

// Exit 1 of merge-tree means conflicts; the tree is written either way.
const merge = git('merge-tree', '--write-tree', '--name-only', '--no-messages', base, 'HEAD');
if (merge.status !== 0 && merge.status !== 1) {
  unchecked(`cannot merge ${base} with HEAD (shallow clone?): ${(merge.stderr || String(merge.error)).trim()}`);
}
const [tree, ...conflictedFiles] = merge.stdout.split('\n');
let candidate = show(tree);
let where = `the merge of ${base} and HEAD`;
// A conflicted CHANGELOG has to be resolved by hand first: judge HEAD, which may
// lack releases it has not merged yet.
const conflicted = merge.status === 1 && conflictedFiles.includes(FILE);
if (conflicted) {
  candidate = show('HEAD');
  where = 'HEAD';
}

const trailers = git('log', '--format=%(trailers:key=Changelog-Correction,valueonly)', `${base}..HEAD`);
const corrected = new Set(trailers.stdout?.split('\n').map((line) => line.trim()).filter(Boolean));

const actual = releasedSections(candidate);
let failed = false;
for (const [version, expected] of released) {
  const found = actual.get(version);
  if (!found && conflicted) continue;
  const length = Math.max(expected.length, found?.length ?? 0);
  let at = 0;
  while (at < length && expected[at]?.line === found?.[at]?.line) at++;
  if (at === length) continue;
  if (corrected.has(version)) {
    console.log(`[changelog-released] section [${version}] differs, named as a correction by a commit trailer`);
    continue;
  }
  failed = true;
  const difference = found?.[at]
    ? `line ${found[at].number} of ${where}: ${JSON.stringify(found[at].line)}`
    : `${where} lacks the line ${JSON.stringify(expected[at].line)}`;
  console.error(`[changelog-released] FAIL: section [${version}] is released and differs from ${base}; first difference, ${difference}`);
}

if (failed) {
  console.error(`[changelog-released] Fix: merge ${base} into the branch, move your lines from the released section to "## [Unreleased]", and leave the released text as it is on ${base}. For a deliberate correction, add the commit trailer "Changelog-Correction: <version>".`);
  process.exit(1);
}
console.log(`[changelog-released] OK: ${released.size} released sections match ${base} in ${where}`);
