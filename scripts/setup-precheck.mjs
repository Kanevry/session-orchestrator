#!/usr/bin/env node
/**
 * Setup pre-check CLI (#2230): what the repo has, per item, with a reason.
 * Read-only unless `--apply` (stage 0: local defaults, no question).
 */
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { runSetupPrecheck, RUNTIME_IGNORE_PATTERNS, STAGE0_SKIP } from './lib/setup-precheck.mjs';
import { resolveInstructionFile } from './lib/common.mjs';
import {
  isDispatcherAutonomyBlockPresent, renderDispatcherAutonomyBlock, writeDispatcherAutonomyBlock,
} from './lib/config/dispatcher-autonomy-capture.mjs';
import { pluginRuleTargets, syncBootstrapRules } from './lib/baseline-archetypes.mjs';
import { detectPlatform, resolveConfigFile } from './lib/platform.mjs';
import { spawnSync } from './lib/native-command.mjs';

/** `git` in `cwd`; never throws. `LC_ALL=C` keeps the messages matched below stable. */
function git(cwd, args, timeout = 30_000) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout, env: { ...process.env, LC_ALL: 'C' } });
  return {
    ok: r.status === 0,
    out: String(r.stdout ?? '').trim(),
    err: String(r.stderr || r.error?.message || '').trim().split('\n')[0],
  };
}

/**
 * A file name for git, never a pattern: `a[1].md` would also match `a1.md`.
 * Not GIT_LITERAL_PATHSPECS: `git commit` hands it on to the project's own hooks,
 * whose patterns would then match nothing.
 */
const literal = (file) => `:(literal)${file}`;

/** The block stage 0 appends to a `.gitignore` with this content; '' when nothing is missing. */
function ignoreBlock(content, existed) {
  const present = new Set(content.split(/\r?\n/));
  const base = existed ? [] : ['node_modules/', '.env', '.env.local', '.env.*.local'];
  const missing = [...base, ...RUNTIME_IGNORE_PATTERNS].filter((p) => !present.has(p));
  return missing.length > 0 ? `# session-orchestrator runtime artifacts and hook logs\n${missing.join('\n')}\n` : '';
}

function sessionConfigBlock({ root, items }) {
  const by = Object.fromEntries(items.map((i) => [i.key, i]));
  // An unrecognised remote is not "no remote": leave the key out and let the
  // readers detect it.
  const vcs = by.vcs?.status === 'detected' ? by.vcs.value.split(' ')[0] : by.vcs?.value;
  // `skip` is the gate's "no check" value; an absent key would fall back to npm.
  // The reason is a comment, which the config parser strips.
  const command = (key) =>
    by[key]?.status === 'detected'
      ? `${key}-command: ${by[key].value}`
      : `${key}-command: skip   ${STAGE0_SKIP} ${String(by[key]?.reason ?? 'not measured').replace(/[\r\n]+/g, ' ')}`;
  return `## Session Config

project-name: ${basename(root).replace(/[^\w.-]/g, '-')}
${vcs ? `vcs: ${vcs}\n` : ''}persistence: true
enforcement: warn   # strict | warn | off
waves: 5
agents-per-wave: 6
${command('test')}
${command('typecheck')}
${command('lint')}
recent-commits: 20
stale-branch-days: 7
`;
}

/** Files that mark a folder as one project, so `git init` there is safe. */
const PROJECT_FILES = [
  'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'composer.json', 'Gemfile', 'pom.xml',
  'build.gradle', 'build.gradle.kts', 'Package.swift', 'Makefile', 'index.html', 'AGENTS.md', 'CLAUDE.md',
];

/**
 * Why `git init` must not run in `root` on its own, or null. A collection folder
 * (`~/Projects`) holds other repositories and must never become one itself.
 */
function initRefusal(root) {
  // git saw no repository here, so this entry is broken or a link: `git init`
  // would write through it, possibly outside the project.
  if (lstatSync(join(root, '.git'), { throwIfNoEntry: false })) {
    return 'not a git repository, but a .git entry is already there. Repair or remove it, then run /session again';
  }
  const entries = readdirSync(root, { withFileTypes: true });
  const isRepo = (path) => existsSync(join(root, path, '.git'));
  // Two levels: collection folders often group their repositories (`group/app`).
  const children = (e) => {
    if (!e.isDirectory() || e.name === 'node_modules') return [];
    try {
      return readdirSync(join(root, e.name), { withFileTypes: true })
        .filter((c) => c.isDirectory() || c.isSymbolicLink()).map((c) => `${e.name}/${c.name}`);
    } catch {
      return []; // unreadable: judged by what is visible
    }
  };
  const nested = entries.filter((e) => e.isDirectory() || e.isSymbolicLink())
    .flatMap((e) => [e.name, ...children(e)]).find(isRepo);
  const empty = entries.every((e) => ['.DS_Store', '.claude', '.orchestrator'].includes(e.name));
  if (!nested && (empty || PROJECT_FILES.some((file) => existsSync(join(root, file))))) return null;
  const why = nested ? `it contains another repository (${nested}/)` : 'it is not empty and has no project file';
  return `not a git repository, and ${why}. If this folder is one project, run: git -C "${root}" init`;
}

const hasConfigHeading = (content) => /^## Session Config\r?$/m.test(content);
const hasSessionConfig = (path) =>
  statSync(path, { throwIfNoEntry: false })?.isFile() === true && hasConfigHeading(readFileSync(path, 'utf8'));

const validLock = (lock) => /^version:/m.test(lock) && /^tier:/m.test(lock);

/** The first destination that is a link or the wrong kind, so nothing is written outside `root`. */
function unsafeDestination(root, configPath) {
  const rules = join(root, '.claude', 'rules');
  const check = ([path, directory]) => {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat || (directory ? stat.isDirectory() : stat.isFile())) return null;
    return `${path.slice(root.length + 1)} is a link or not a regular ${directory ? 'directory' : 'file'}`;
  };
  // `CLAUDE.md -> AGENTS.md` is a common alias: fine while it stays in the repo.
  const inside = statSync(configPath, { throwIfNoEntry: false })?.isFile() && realpathSync(configPath).startsWith(root + sep);
  const targets = [
    ...(inside ? [] : [[configPath]]), [join(root, '.gitignore')],
    [join(root, '.orchestrator'), true], [join(root, '.orchestrator', 'bootstrap.lock')],
    [join(root, '.claude'), true], [rules, true],
  ];
  for (const target of targets) {
    const problem = check(target);
    if (problem) return problem;
  }
  // Only the files stage 0 writes; the owner's other rules, folders and links are not touched.
  for (const name of pluginRuleTargets()) {
    const problem = check([join(rules, name)]);
    if (problem) return problem;
  }
  return null;
}

// The trailing paths keep whatever else the owner has staged out of this commit.
const commitHint = (files) => {
  const names = files.map((file) => {
    if (/^[\w./-]+$/.test(file)) return file;
    const name = /[*?[\\]|^:/.test(file) ? literal(file) : file;
    return `'${name.replaceAll("'", "'\\''")}'`;
  }).join(' ');
  return `git add -- ${names} && git commit -m "chore: bootstrap (defaults)" -- ${names}`;
};

/**
 * Whose lines are open in `file` (the instruction file or `.gitignore`): 'none',
 * 'setup' when they are exactly what stage 0 appends to the committed version, or
 * 'mixed'. Stage 0 keeps no record, so its text is rendered again; a repo whose
 * checks or remote changed since then reads as 'mixed', which never commits too
 * much (BV-004: revisit if stage 0 ever records what it wrote).
 */
function openSetupLines(root, file) {
  const path = join(root, file);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile() || git(root, ['check-ignore', '-q', '--', file]).ok) return 'none';
  const plain = (text) => text.replace(/\r\n/g, '\n').trim();
  const committed = git(root, ['show', `HEAD:${file}`]);
  const before = committed.ok ? plain(committed.out) : '';
  const now = plain(readFileSync(path, 'utf8'));
  if (now === before) return 'none';
  const expected = plain(file === '.gitignore' ? ignoreBlock(before, committed.ok) : [
    hasConfigHeading(before) ? '' : sessionConfigBlock({ root, items: runSetupPrecheck({ repoRoot: root }).items }),
    isDispatcherAutonomyBlockPresent(before) ? '' : renderDispatcherAutonomyBlock({ autonomy: 'off' }),
  ].join(''));
  if (!expected) return 'none'; // the setup's lines are committed; what is open is the owner's
  // Tracked, but hidden from `git diff` by the owner (assume-unchanged, skip-worktree).
  const hidden = !['', `H ${file}`].includes(git(root, ['ls-files', '-v', '--', literal(file)]).out);
  return !hidden && now.startsWith(before) && now.slice(before.length).trim() === expected ? 'setup' : 'mixed';
}

/** A setup whose commit failed earlier: say how to finish it. */
function pendingCommit(root, configName) {
  const untracked = (paths) => git(root, ['ls-files', '--others', '--exclude-standard', '--', ...paths.map(literal)]).out;
  const lock = '.orchestrator/bootstrap.lock';
  if (!untracked([lock])) return null;
  const files = untracked([lock, ...pluginRuleTargets().map((name) => `.claude/rules/${name}`)]).split('\n');
  const mixed = [];
  for (const file of [configName, '.gitignore']) {
    const open = openSetupLines(root, file);
    if (open !== 'none') (open === 'setup' ? files : mixed).push(file);
  }
  const note = mixed.length > 0 ? ` (check and commit yourself, may hold your own changes: ${mixed.join(', ')})` : '';
  return `setup files are not committed yet${note}: ${commitHint(files)}`;
}

/**
 * Commit exactly `files`. On failure they are taken out of the index again, so
 * the owner's next commit cannot pick them up unnoticed. `failed` names the files
 * git refused to add while others went through.
 */
function commitOwnFiles(root, files) {
  // A path the owner already has in the index is theirs.
  const mine = files.filter((file) => git(root, ['diff', '--cached', '--quiet', '--', literal(file)]).ok);
  if (mine.length === 0) return { commit: null, staged: [], failed: [] };
  if (!git(root, ['symbolic-ref', '-q', 'HEAD']).ok) return { commit: null, reason: 'HEAD is detached', staged: mine, failed: [] };
  // An ignored path is refused here and stays local.
  const failed = [];
  const staged = mine.filter((file) => {
    const added = git(root, ['add', '--', literal(file)]);
    if (!added.ok && !/ignored by/i.test(added.err)) failed.push({ file, why: added.err || 'git add failed' });
    return added.ok;
  });
  if (staged.length === 0) {
    return { commit: null, ...(failed.length > 0 ? { reason: failed[0].why, staged: mine } : { staged }), failed: [] };
  }
  // Commit hooks run the project's own checks and can take minutes.
  const done = git(root, ['commit', '-q', '-m', 'chore: bootstrap (defaults)', '--', ...staged.map(literal)], 600_000);
  if (done.ok) return { commit: git(root, ['rev-parse', '--short', 'HEAD']).out, staged, failed };
  git(root, ['reset', '-q', '--', ...staged.map(literal)]);
  return { commit: null, reason: done.err || 'git commit failed', staged, failed };
}

/**
 * Stage 0 (#2230): make an unconfigured repo usable with local defaults and no
 * question. Writes the Session Config, the dispatcher block (`off`), the runtime
 * ignore lines, the canonical rules and the bootstrap lock, then commits what it
 * wrote. A file the owner already had is appended to; it goes into the commit only
 * when it was committed and unchanged before, else it stays uncommitted. A
 * configured repo is returned untouched.
 *
 * @param {{ repoRoot?: string }} [opts]
 * @returns {Promise<{ status: 'applied'|'applied-uncommitted'|'already-configured'|'refused',
 *   repoRoot: string, reason?: string, items: import('./lib/setup-precheck.mjs').PrecheckItem[],
 *   created: string[], extended: string[], appended: string[], done: string[], skipped: string[], commit: string|null,
 *   undo?: string }>}
 */
async function applySetupDefaults({ repoRoot = process.cwd() } = {}) {
  const result = { status: 'refused', repoRoot, items: [], created: [], extended: [], appended: [], done: [], skipped: [], commit: null };
  const refuse = (reason) => ({ ...result, reason });
  if (!existsSync(repoRoot)) return refuse('directory does not exist');

  let root = realpathSync(resolve(repoRoot));
  const top = git(root, ['rev-parse', '--show-toplevel']);
  // Only "no repository here" may lead to `git init`; a bare repository or a
  // refused ownership is git saying no.
  if (!top.ok && !/not a git repository/i.test(top.err)) return refuse(`git cannot use this folder: ${top.err}`);
  if (top.ok) root = realpathSync(top.out);
  result.repoRoot = root;
  const home = existsSync(homedir()) ? realpathSync(homedir()) : resolve(homedir());
  if (root === parse(root).root || root === home) {
    return refuse('this is the home or filesystem root, not a project folder');
  }

  // The same detection parse-config reads the Session Config with.
  const prefer = resolveConfigFile(detectPlatform(root)) === 'AGENTS.md' ? 'agents' : 'claude';
  const found = resolveInstructionFile(root, { prefer });
  const configPath = found?.path ?? join(root, 'AGENTS.md');
  const lockPath = join(root, '.orchestrator', 'bootstrap.lock');
  const ignorePath = join(root, '.gitignore');
  const configExisted = existsSync(configPath);
  // The file the lines land in: with `CLAUDE.md -> AGENTS.md` git sees the change in AGENTS.md.
  const configName = configExisted ? relative(root, realpathSync(configPath)).split(sep).join('/') : basename(configPath);
  const hasConfig = hasSessionConfig(configPath);
  const lock = statSync(lockPath, { throwIfNoEntry: false })?.isFile() ? readFileSync(lockPath, 'utf8') : null;
  if (hasConfig && lock !== null && validLock(lock)) {
    const pending = top.ok ? pendingCommit(root, configName) : null;
    return { ...result, status: 'already-configured', ...(pending ? { reason: pending } : {}) };
  }
  // Never a second Session Config: with both files the plugin reads only one,
  // and it does not follow an `@AGENTS.md` import.
  if (!hasConfig && found?.other && hasSessionConfig(found.other)) {
    return refuse(
      `the Session Config is in ${basename(found.other)}, but the plugin reads ${basename(configPath)} when both exist. ` +
        'Merge them into one file, then run /session again',
    );
  }
  const unsafe = unsafeDestination(root, configPath);
  if (unsafe) return refuse(unsafe);
  if (lock !== null && !validLock(lock)) return refuse('.orchestrator/bootstrap.lock exists but is invalid');

  if (!top.ok) {
    const refusal = initRefusal(root);
    if (refusal) return refuse(refusal);
    const init = git(root, ['init', '-q']);
    if (!init.ok) return refuse(`git init failed: ${init.err}`);
    result.initialized = true;
    result.done.push('git repository initialized');
  }
  result.items = runSetupPrecheck({ repoRoot: root }).items;

  const { created, appended } = result;
  // Measured before the first write: only then is every new line in the file ours.
  // `H` is a tracked file without assume-unchanged or skip-worktree; those hide
  // the owner's own lines from `git diff`.
  const unchanged = [configName, '.gitignore'].filter((file) =>
    git(root, ['ls-files', '-v', '--', literal(file)]).out === `H ${file}` && git(root, ['diff', '--quiet', 'HEAD', '--', literal(file)]).ok);
  if (!hasConfig) {
    const content = configExisted ? readFileSync(configPath, 'utf8') : '';
    const block = sessionConfigBlock({ root, items: result.items });
    const lead = content ? `${content.endsWith('\n') ? '' : '\n'}\n` : '';
    appendFileSync(configPath, `${lead}${block}`);
    result.done.push(`Session Config in ${configName}`);
    (configExisted ? appended : created).push(configName);
  }
  // Without this block session-start asks one question on the first run.
  if (writeDispatcherAutonomyBlock({ claudeMdPath: configPath, autonomy: 'off' }).written) {
    result.done.push('dispatcher autonomy: off');
    if (hasConfig) appended.push(configName);
  }

  try {
    const ignoreExisted = existsSync(ignorePath);
    const current = ignoreExisted ? readFileSync(ignorePath, 'utf8') : '';
    const block = ignoreBlock(current, ignoreExisted);
    if (block) {
      const lead = current && !current.endsWith('\n') ? '\n' : '';
      appendFileSync(ignorePath, `${lead}${block}`);
      (ignoreExisted ? appended : created).push('.gitignore');
    }
  } catch (error) {
    result.skipped.push(`.gitignore: ${error.message}`);
  }

  try {
    const rules = await syncBootstrapRules({ repoRoot: root, minimal: true });
    created.push(...(rules.created ?? []));
    // Older copies of plugin rules the repo already had: replaced in place, left for the owner to commit.
    const updated = (rules.written ?? []).filter((name) => !created.includes(`.claude/rules/${name}`));
    if (updated.length > 0) result.done.push(`plugin rules updated, not committed: ${updated.join(', ')}`);
    if (rules.removed?.length > 0) result.done.push(`plugin rules removed, not committed: ${rules.removed.join(', ')}`);
    if (rules.status === 'error') result.skipped.push('rules: not installed, run /bootstrap --sync-rules');
  } catch (error) {
    result.skipped.push(`rules: ${error.message}`);
  }

  if (lock === null) {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const now = new Date().toISOString();
    mkdirSync(join(root, '.orchestrator'), { recursive: true });
    writeFileSync(
      lockPath,
      `# .orchestrator/bootstrap.lock\nversion: 1\ntier: fast\narchetype: null\ntimestamp: ${now}\nsource: plugin-template\nplugin-version: ${version}\nbootstrapped-at: ${now}\n`,
      { flag: 'wx' },
    );
    created.push('.orchestrator/bootstrap.lock');
  }

  const ours = [...new Set(appended)].filter((file) => unchanged.includes(file));
  const { commit, reason, staged, failed } = commitOwnFiles(root, [...created, ...ours]);
  result.commit = commit;
  result.extended = commit ? ours.filter((file) => staged.includes(file)) : [];
  result.appended = [...new Set(appended)].filter((file) => !result.extended.includes(file));
  if (reason) result.reason = `not committed (${reason}). To commit: ${commitHint(staged)}`;
  if (failed.length > 0) {
    result.skipped.push(`not committed, git add failed: ${failed.map(({ file, why }) => `${file} (${why})`).join(', ')}`);
  }
  // After our own `git init` the new repository holds nothing but this setup.
  result.undo = result.initialized
    ? 'delete the created files and the new .git folder'
    : commit ? `git revert ${commit}` : 'delete the created files';
  const left = commit && !result.initialized ? failed.map(({ file }) => file).filter((file) => created.includes(file)) : [];
  if (left.length > 0) result.undo += `, and delete ${left.join(', ')}`;
  if (result.appended.length > 0) result.undo += `, and remove the appended lines from ${result.appended.join(', ')}`;

  for (const item of result.items) {
    if (['test', 'typecheck', 'lint'].includes(item.key) && item.status !== 'detected') {
      result.skipped.push(`${item.key} check: ${item.reason}`);
    }
    if (item.key === 'vcs' && item.value === 'none') result.skipped.push('push and issue tracker: no git remote');
    if (item.key === 'vcs' && item.status === 'unknown') result.skipped.push(`vcs: unknown (${item.reason}), key left out`);
  }
  return { ...result, status: reason ? 'applied-uncommitted' : 'applied' };
}

/** What was created and committed, and how to undo it: the first line a reader gets. */
function summaryLine({ status, reason, initialized, created, extended, appended, commit, undo }) {
  if (status === 'refused' || status === 'already-configured') return `setup: ${status}${reason ? ` — ${reason}` : ''}`;
  const rules = created.filter((file) => file.startsWith('.claude/rules/'));
  const files = created.filter((file) => !rules.includes(file));
  if (rules.length > 0) files.push(`.claude/rules/ (${rules.length} files)`);
  const extra = appended.length > 0 ? `; appended, not committed: ${appended.join(', ')}` : '';
  return `setup: ${status} — ${initialized ? 'git init, ' : ''}created ${files.join(', ') || 'nothing'}${extended.length > 0 ? `; appended to ${extended.join(', ')}` : ''}; ${commit ? `commit ${commit}` : 'not committed'}${extra}; undo: ${undo}`;
}

const HELP = `Usage: node scripts/setup-precheck.mjs [--repo-root <abs path>] [--json] [--apply]

Measure the repo setup: git, vcs, packageManager, test, typecheck, lint. Each
item is detected, skipped (with the reason) or unknown. Nothing is written
without --apply.

  --repo-root <dir>  Repository root (absolute; default: cwd)
  --apply            Set up an unconfigured repo with local defaults and commit
                     what it wrote. Asks nothing; a configured repo stays as is.
  --json             Print the result as ONE JSON line
  --help             Show this help

Exit codes: 0 check ran (skipped items are results, not errors), 1 --apply
refused (reason printed), 2 bad arguments
`;

let values;
try {
  ({ values } = parseArgs({
    options: {
      json: { type: 'boolean' },
      apply: { type: 'boolean' },
      'repo-root': { type: 'string' },
      help: { type: 'boolean' },
    },
    allowPositionals: false,
  }));
  if (values['repo-root'] !== undefined && !isAbsolute(values['repo-root'])) {
    throw new Error('--repo-root must be an absolute path');
  }
} catch (error) {
  process.stderr.write(`setup-precheck: ${error.message}\n`);
  process.exit(2);
}

if (values.help) {
  process.stdout.write(HELP);
} else if (values.apply) {
  const result = await applySetupDefaults({ repoRoot: values['repo-root'] || process.cwd() });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    process.stdout.write(`${summaryLine(result)}\n`);
    if (result.status.startsWith('applied')) {
      if (result.reason) process.stdout.write(`${result.reason}\n`);
      const found = result.items.filter((i) => i.status === 'detected').map((i) => `${i.key} ${i.value}`);
      process.stdout.write(`detected: ${found.join(', ') || 'nothing'}\n`);
      process.stdout.write(`set up: ${result.done.join(', ') || 'nothing'}\n`);
      process.stdout.write(`skipped: ${result.skipped.join('; ') || 'nothing'}\n`);
    }
  }
  if (result.status === 'refused') process.exitCode = 1;
} else {
  const result = runSetupPrecheck({ repoRoot: values['repo-root'] || process.cwd() });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    // Human form: "not found" reads as a finding, not as the tool giving up; JSON keeps the enum.
    const label = (status) => (status === 'skipped' ? 'not found' : status);
    for (const item of result.items) {
      const detail =
        item.status === 'detected' ? (item.value ?? item.reason) : (item.reason ?? item.value);
      process.stdout.write(`${item.key}: ${label(item.status)} — ${detail}\n`);
    }
    const { detected, skipped, unknown } = result.summary;
    process.stdout.write(
      `summary: ${detected} detected, ${skipped} not found, ${unknown} unknown — read-only, nothing changed\n`,
    );
  }
}
