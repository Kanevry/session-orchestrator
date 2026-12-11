#!/usr/bin/env node
// scripts/load-worktree.mjs
//
// Keep the load worktree (#2338) at a release tag. The plugin
// marketplace source points at this worktree instead of the main checkout, so
// every session on the host loads released hooks and skills, never a working
// tree in the middle of a `git switch`. `scripts/release.mjs` calls the same
// logic after each release tail; this CLI is the manual path.
//
// USAGE:
//   node scripts/load-worktree.mjs [--path <abs>] [--tag vX.Y.Z] [--dry-run] [--json]
//
//   --path     load worktree path; default env SO_LOAD_WORKTREE (whitespace-only
//              = unset), then owner.yaml `paths.load-worktree`
//   --tag      release tag; default the newest plain vX.Y.Z tag
//   --dry-run  print the plan, change nothing
//   --json     one JSON line {ok, path, tag, action, reason?} on stdout
//
// Layout (#2346): the path is a POINTER symlink; each tag gets its own
// worktree at `<path>.tags/<tag>`, detached at the tag, with
// `npm ci --ignore-scripts` run there when the tag's pinned dependencies differ
// from its node_modules/.package-lock.json (hooks reach `js-yaml` through
// scripts/lib/owner-yaml.mjs). Only then is the pointer switched, in one
// rename, so each lookup through it resolves either the old tree or the new
// one (how often the harness resolves it per session is not measured). A failed
// build leaves the pointer unchanged; a rerun finishes it. Old tag worktrees
// are never deleted: the output names the command that removes the previous one.
// Refused: a directory at the path (the layout before #2346), a pointer into
// anything but `<path>.tags/`, a dirty, branch-bound, foreign or misplaced tag
// worktree, a live tree with an incomplete install, inside the repo, under
// `.claude/worktrees/`.
//
// EXIT CODES:
//   0  created, moved or unchanged (also a clean --dry-run)
//   1  refused or failed (the pointer is unchanged — see reason)
//   2  usage error
//   4  not configured (no --path, no SO_LOAD_WORKTREE, no paths.load-worktree) — nothing done

import { parseArgs } from 'node:util';
import { spawnSync } from './lib/native-command.mjs';
import { advanceLoadWorktree, resolveLoadWorktreePath } from './lib/load-worktree.mjs';

function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        path: { type: 'string' },
        tag: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    }));
  } catch (err) {
    console.error(`load-worktree: ${err.message}`);
    return 2;
  }
  if (values.help) {
    console.log('Usage: node scripts/load-worktree.mjs [--path <abs>] [--tag vX.Y.Z] [--dry-run] [--json]');
    console.log('Exit codes: 0 done/unchanged, 1 refused/error, 2 usage, 4 not configured.');
    return 0;
  }
  const emit = (result) => {
    if (values.json) console.log(JSON.stringify(result));
    else if (result.ok && result.plan) {
      console.log(`dry run — would be ${result.action}: ${result.path} at ${result.tag}`);
      for (const step of result.plan) console.log(`  plan: ${step}`);
    } else if (result.ok) {
      console.log(`load worktree ${result.action}: ${result.path} at ${result.tag}${result.install ? ` (npm ci: ${result.install})` : ''}`);
      if (result.hint) console.log(`  hint: ${result.hint}`);
    }
    if (!result.ok) console.error(`load-worktree ${result.action}: ${result.reason}`);
  };

  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status !== 0) {
    emit({ ok: false, path: null, tag: values.tag ?? null, action: 'refused', reason: 'not inside a git repository' });
    return 1;
  }
  const resolved = resolveLoadWorktreePath({ flag: values.path });
  if (!resolved) {
    emit({ ok: false, path: null, tag: values.tag ?? null, action: 'not-configured', reason: 'no load worktree configured (--path, SO_LOAD_WORKTREE or owner.yaml paths.load-worktree)' });
    return 4;
  }
  const result = advanceLoadWorktree(top.stdout.trim(), { path: resolved.path, tag: values.tag, dryRun: values['dry-run'] });
  emit(result);
  return result.ok ? 0 : 1;
}

process.exitCode = main(process.argv.slice(2));
