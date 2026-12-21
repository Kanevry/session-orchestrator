#!/usr/bin/env node
/** Read-only /close 1.1 lookup (#2468). Only the plan can supply the session link. */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseArgs } from 'node:util';
import {
  CONTRACT_DIR, approvalProblems, approvalState, isValidContractId, parseVersionFileName, sourceRelPath, versionFileName,
} from './lib/acceptance-contract.mjs';

const HELP = `Usage: node scripts/find-acceptance-contract.mjs [--from <prd-path>] [--id <id>]

Find the acceptance contract of a session, read-only, from the repository root.
Prints one JSON line:
  {"state":"match","id","version","sha256"}  one approved contract cites --from (or has --id)
  {"state":"none"}                           no contract cites --from
  {"state":"not-measured","reason"}          cannot tell; never read this as "none"
"skipped" lists contracts that could not be judged beside a match. One of them
may cite the same source.

Exit codes: 0 match or none, 1 not-measured.
`;

const unknown = (reason) => ({ state: 'not-measured', reason });

// Match the repository-relative path stored by draft. Never open the cited source.
function sourcePath(path) {
  if (typeof path !== 'string' || !path.trim() || /[\r\n]/.test(path)) return null;
  const slashes = path.replaceAll('\\', '/');
  if (slashes.split('/').includes('..')) return null;
  const rel = posix.normalize(slashes);
  return rel === '.' || rel.endsWith('/') || posix.isAbsolute(rel) || /^[a-z]:/i.test(rel) ? null : rel;
}

/** The latest contract of one folder, or the reason it cannot be judged. Null: the folder holds none. */
function latest(dir, entry) {
  if (entry.isSymbolicLink()) return { reason: 'invalid-store' };
  if (!entry.isDirectory()) return null;
  const folder = join(dir, entry.name);
  // Like verify without --rev. An older approval must never win over a draft.
  const versions = readdirSync(folder).map(parseVersionFileName).filter((v) => v !== null);
  if (!versions.length) return null;
  const version = versions.sort((a, b) => a - b).at(-1);
  if (!Number.isSafeInteger(version) || version < 1) return { reason: 'invalid-version' };
  if (versions.at(-2) === version) return { reason: 'ambiguous-version' };
  const file = join(folder, versionFileName(version));
  if (!lstatSync(file).isFile()) return { reason: 'invalid-file' };
  const contract = JSON.parse(readFileSync(file, 'utf8'));
  const path = contract?.source?.path;
  if (typeof path !== 'string' || !path) return { reason: 'invalid-source' };
  return { contract, path, version };
}

function lookup(values) {
  const id = values.id?.[0];
  const from = sourcePath(values.from?.[0]);
  if (values.id?.length > 1 || values.from?.length > 1) return unknown('ambiguous-input');
  if (values.id && !isValidContractId(id)) return unknown('invalid-id');
  if (values.from && !from) return unknown('invalid-source');
  if (!id && !from) return unknown('missing-session-reference');
  // As typed, and as draft stores it: spelled as on disk, links resolved.
  const cited = from ? [from, sourceRelPath('.', from, realpathSync.native)] : [];
  // Elsewhere an absent store would read as "this session has no contract".
  if (!existsSync('.git') && !existsSync(CONTRACT_DIR)) return unknown('not-repo-root');

  // Do not follow a link at any level of the contract store.
  let dir = '.';
  for (const part of CONTRACT_DIR.split('/')) {
    dir = join(dir, part);
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return id ? unknown('missing-id') : { state: 'none' };
    if (!stat.isDirectory()) return unknown('invalid-store');
  }

  let match;
  const skipped = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (id && entry.name !== id) continue;
    let found;
    try {
      found = latest(dir, entry);
    } catch {
      found = { reason: 'unreadable' };
    }
    if (!found) continue;
    // One broken contract must not hide the others (#2519). It stays visible,
    // because it may cite the same source.
    if (found.reason) {
      skipped.push({ id: entry.name, reason: found.reason });
      continue;
    }
    const { contract, path, version } = found;
    if (from && !cited.includes(path)) {
      if (id) return unknown('source-conflict');
      continue;
    }
    if (sourcePath(path) !== path) return unknown('invalid-source');
    if (!isValidContractId(entry.name) || contract.id !== entry.name || contract.version !== version) {
      return unknown('identity-mismatch');
    }
    if (match) return unknown('ambiguous-source');
    match = contract;
  }

  if (!match) {
    if (skipped.length) return { ...unknown(skipped[0].reason), skipped };
    return id ? unknown('missing-id') : { state: 'none' };
  }
  const state = approvalState(match);
  if (!state.ok) return unknown(state.reason);
  if (approvalProblems({ ...match, approval: null }).length) return unknown('invalid-contract');
  return { state: 'match', id: match.id, version: match.version, sha256: state.sha256, ...(skipped.length ? { skipped } : {}) };
}

let result;
let help = false;
try {
  const option = { type: 'string', multiple: true };
  const { values } = parseArgs({ args: process.argv.slice(2), options: { id: option, from: option, help: { type: 'boolean' } } });
  help = Boolean(values.help);
  if (!help) result = lookup(values);
} catch (error) {
  result = unknown(error.code?.startsWith('ERR_PARSE_ARGS') ? 'invalid-arguments' : 'unreadable');
}
process.stdout.write(help ? HELP : `${JSON.stringify(result)}\n`);
if (result?.state === 'not-measured') process.exitCode = 1;
