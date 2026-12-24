/**
 * mr-opener.mjs — Open a merge/pull request for an MR-tier repair candidate
 * (Epic #643 Skill Self-Evolution Foundation / issue #647 — C2 auto-repair engine).
 *
 * MR-tier candidates are `plugin-skill` / `local-skill` targets. Per the
 * blast-radius classifier (`blast-radius-classifier.mjs`), these are ALWAYS
 * routed through a merge request — never applied autonomously. This module
 * carries the candidate's diff onto a real branch and opens a draft MR/PR.
 *
 * DESIGN: heavy REUSE of existing modules. The ONE net-new primitive is the
 * git add/commit/push triple. Everything else delegates:
 *   - `validateMrInputs` / `buildMrBody` / `maybeCreateDraftMR`  ← mr-draft.mjs
 *   - VCS auto-detect (`bin: 'glab'|'gh'|null`)                  ← vcs-detector.mjs
 *   - owner-leakage gate (CLI script, scans TRACKED files)       ← check-owner-leakage.mjs
 *   - conditional slopcheck gate (`classifyPackages`)            ← slopcheck.mjs
 *
 * CONTRACT: NEVER throws. Every failure path degrades to an advisory or blocked
 * result. glab/gh absence or dry-run → `advisory`. Gate failure → `blocked`.
 *
 * SECURITY: all subprocess invocations use execFile arg-vectors (shell:false) —
 * never shell-string interpolation (RCE surface). Branch/title/description are
 * validated via `validateMrInputs` (newline/null-byte guard) before use.
 *
 * DEPENDENCY-INJECTION: every external seam is injectable via `opts` so the
 * whole flow is testable without real git/glab/gh:
 *   - opts.execFile   — promisified execFile for glab/gh mr-create (mr-draft seam)
 *   - opts.git        — async ({ args, cwd }) => { stdout } git runner
 *   - opts.leakageScan— async ({ repoRoot }) => { ok, exitCode } owner-leakage gate
 *   - opts.slopcheck  — async (pkgs, { repoRoot }) => Array<{classification}>
 *   - opts.vcsDetect  — ({ config, projectRoot }) => { bin } VCS detector
 *   - opts.createMr   — async (loop, draftOpts) => { created, mrUrl } MR opener
 *   - opts.log        — (level, msg) => void diagnostic logger
 *   - opts.resolveRepoSpecFn — optional passthrough to the createMr seam's own
 *     -R/--repo host-pinning resolver (#872); undefined lets createMr fall
 *     back to its own real-resolveRepoSpec default.
 */

import { promisify } from 'node:util';
import { lstat, mkdtemp, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateMrInputs,
  buildMrBody,
  maybeCreateDraftMR,
  MrDraftError,
} from '../autopilot/mr-draft.mjs';
import { detectVcsCommand } from '../tmux-layout/vcs-detector.mjs';
import { classifyPackages } from '../slopcheck.mjs';
import { execFile as execFileCb, spawnSync } from '../native-command.mjs';

const realExecFile = promisify(execFileCb);

/** Absolute path to the owner-leakage CLI scanner (a script, not an importable fn). */
const OWNER_LEAKAGE_SCRIPT = fileURLToPath(
  new URL('../validate/check-owner-leakage.mjs', import.meta.url),
);

/**
 * @typedef {Object} RepairCandidate
 * @property {string} id          Deterministic short hash (idempotency key).
 * @property {string} target_path Repo-relative path the repair targets.
 * @property {string} [proposed_change] Human-readable description of the fix.
 * @property {string} [rationale] Why this candidate exists.
 * @property {string} [source_ref] Back-reference into the source feeder.
 */

/**
 * @typedef {Object} RepairDiff
 * @property {string} [content] Full new file content to write at target_path.
 * @property {string} [raw] Unified diff for package detection.
 * @property {string} [reason] Why the file change could not be built.
 */

/**
 * @typedef {Object} OpenRepairMrResult
 * @property {boolean} ok
 * @property {'mr-opened'|'advisory'|'blocked'} action
 * @property {string} [mrUrl]
 * @property {string} [reason]
 * @property {{ ownerLeakage: 'pass'|'fail', slopcheck?: 'pass'|'fail'|'skipped' }} [gate]
 */

// ---------------------------------------------------------------------------
// Net-new primitive: git runner (injectable)
// ---------------------------------------------------------------------------

// A parent hook can pin git to the original checkout even when cwd changes.
function repairEnv() {
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) {
    delete env[key];
  }
  return env;
}

/**
 * Default git runner — execFile arg-vector, shell:false. Never interpolates a
 * shell string. Resolves `{ stdout }`; rejects on non-zero exit (the caller
 * wraps this in try/catch and degrades to advisory).
 *
 * @param {{ args: string[], cwd: string }} arg0
 * @returns {Promise<{ stdout: string }>}
 */
async function defaultGit({ args, cwd }) {
  const { stdout } = await realExecFile('git', args, {
    cwd,
    // Status must not refresh the user's index. Literal paths stay off for commit
    // and push: their hooks inherit the environment and may use patterns.
    env: {
      ...repairEnv(),
      ...(['status', 'add'].includes(args[0]) ? { GIT_LITERAL_PATHSPECS: '1' } : {}),
      ...(args[0] === 'status' ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
    },
    shell: false,
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
  return { stdout: stdout ?? '' };
}

/**
 * Default owner-leakage gate — spawns the CLI scanner against the committed
 * worktree. Exit 0 passes the gate and exit 2 means zero files were scanned.
 * Spawn errors (e.g. ENOENT) set `spawnError` for the caller's diagnostic.
 *
 * @param {{ repoRoot: string }} arg0
 * @returns {Promise<{ ok: boolean, exitCode: number, spawnError?: boolean }>}
 */
async function defaultLeakageScan({ repoRoot }) {
  const result = spawnSync('node', [OWNER_LEAKAGE_SCRIPT, repoRoot], {
    env: repairEnv(),
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) {
    // Scanner could not run at all — surface as a spawn error, not a leak.
    return { ok: false, exitCode: -1, spawnError: true };
  }
  return { ok: result.status === 0, exitCode: result.status ?? -1 };
}

// ---------------------------------------------------------------------------
// Package-add detection (slopcheck gate trigger)
// ---------------------------------------------------------------------------

/**
 * Detect newly-ADDED package dependencies in a raw unified diff. Only lines that
 * START with a single `+` (added) within a manifest hunk are considered. Returns
 * a `{ name, registry }[]` for slopcheck. Pure prose/config diffs → [].
 *
 * Supported manifests: package.json (npm), requirements.txt (pip),
 * Cargo.toml (cargo). Detection is intentionally conservative — when in doubt
 * it emits nothing (slopcheck then reports 'skipped').
 *
 * @param {string|undefined} rawDiff
 * @returns {Array<{ name: string, registry: 'npm'|'pip'|'cargo' }>}
 */
export function detectAddedPackages(rawDiff) {
  if (typeof rawDiff !== 'string' || rawDiff.length === 0) return [];

  const pkgs = [];
  const seen = new Set();
  let registry = null; // active manifest registry, set by the +++ file header

  const add = (name, reg) => {
    const key = `${reg}:${name}`;
    if (name && !seen.has(key)) {
      seen.add(key);
      pkgs.push({ name, registry: reg });
    }
  };

  for (const line of rawDiff.split('\n')) {
    // File header sets the active registry for subsequent + lines.
    if (line.startsWith('+++ ') || line.startsWith('diff --git')) {
      if (/package\.json\b/.test(line)) registry = 'npm';
      else if (/requirements\.txt\b/.test(line)) registry = 'pip';
      else if (/Cargo\.toml\b/.test(line)) registry = 'cargo';
      else registry = null;
      continue;
    }
    // Only consider added lines (single leading '+', not the '+++' header).
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    if (registry === null) continue;

    const added = line.slice(1).trim();
    if (added.length === 0) continue;

    if (registry === 'npm') {
      // npm dependency line: "name": "^1.2.3"  (scope-aware).
      const m = added.match(/^"(@?[a-z0-9~][\w.~/-]*)"\s*:/i);
      if (m) add(m[1], 'npm');
    } else if (registry === 'pip') {
      // requirements line: name==1.2.3 / name>=1.0 / name (skip comments).
      if (added.startsWith('#')) continue;
      const m = added.match(/^([A-Za-z0-9][\w.-]*)/);
      if (m) add(m[1], 'pip');
    } else if (registry === 'cargo') {
      // Cargo.toml dependency line: name = "1.2.3" (skip table headers).
      if (added.startsWith('[')) continue;
      const m = added.match(/^([A-Za-z0-9][\w-]*)\s*=/);
      if (m) add(m[1], 'cargo');
    }
  }

  return pkgs;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Map a `vcsDetect().bin` value ('glab'|'gh'|null) to the loop.vcs token
 * ('gitlab'|'github') that maybeCreateDraftMR expects.
 * @param {string|null|undefined} bin
 * @returns {'gitlab'|'github'|null}
 */
function binToVcs(bin) {
  if (bin === 'glab') return 'gitlab';
  if (bin === 'gh') return 'github';
  return null;
}

/**
 * Normalise the caller-supplied `vcs` argument OR detector result into a
 * `{ bin, vcs }` pair. The explicit `vcs` arg wins; otherwise we auto-detect.
 * @param {*} vcsArg            Caller arg: 'gitlab'|'github'|'glab'|'gh'|undefined.
 * @param {Function} vcsDetect  detectVcsCommand seam.
 * @param {string} repoRoot
 * @returns {{ bin: 'glab'|'gh'|null, vcs: 'gitlab'|'github'|null }}
 */
function resolveVcs(vcsArg, vcsDetect, repoRoot) {
  if (vcsArg === 'gitlab' || vcsArg === 'glab') return { bin: 'glab', vcs: 'gitlab' };
  if (vcsArg === 'github' || vcsArg === 'gh') return { bin: 'gh', vcs: 'github' };

  // Auto-detect via the seam. Pass vcs through Session-Config-shaped `config`.
  let detected;
  try {
    detected = vcsDetect({ config: {}, projectRoot: repoRoot }) ?? {};
  } catch {
    detected = {};
  }
  const bin = detected.bin === 'glab' || detected.bin === 'gh' ? detected.bin : null;
  return { bin, vcs: binToVcs(bin) };
}

/**
 * Build a safe MR title + body from the candidate. Title is validated for
 * newline/null-byte safety via validateMrInputs before any subprocess use.
 * @param {RepairCandidate} candidate
 * @returns {{ title: string, description: string }}
 */
function buildCandidateMrBody(candidate) {
  const proposed = candidate.proposed_change || 'skill repair';
  const built = buildMrBody({
    issueTitle: `Auto-repair: ${proposed}`,
    issueIid: candidate.source_ref ?? candidate.id ?? 'unknown',
    parentRunId: `repair/${candidate.id ?? 'unknown'}`,
    worktreePath: candidate.target_path ?? '(unknown)',
  });
  // Validate the user/feeder-derived title before it reaches any execFile.
  validateMrInputs(built.title, '');
  return built;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// Check each component, including dangling links that realpath cannot resolve.
async function hasSymlink(root, rel) {
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  }
  return false;
}

/**
 * Open a draft merge/pull request for an MR-tier repair candidate.
 *
 * 1. Validate inputs and return a preview for dry runs.
 * 2. Require a file change, a clean target and a VCS client.
 * 3. Commit from HEAD in a temporary worktree, with the hooks of the user's checkout.
 *    A hook that needs untracked files such as node_modules fails there; that ends as advice.
 * 4. Scan the committed worktree for owner leakage.
 * 5. Run slopcheck for added packages.
 * 6. Push from the worktree and open the draft from the original repo.
 * Always remove the temporary worktree on exit.
 *
 * NEVER throws — every error path degrades to advisory or blocked.
 *
 * @param {{ candidate: RepairCandidate, diff: RepairDiff, repoRoot: string, dryRun?: boolean, vcs?: string }} arg0
 * @param {object} [opts] dependency-injection seams (see module JSDoc).
 * @returns {Promise<OpenRepairMrResult>}
 */
export async function openRepairMr(
  { candidate, diff, repoRoot, dryRun = false, vcs } = {},
  opts = {},
) {
  const log = (level, message) => {
    try {
      if (typeof opts.log === 'function') opts.log(level, message);
    } catch {
      // Diagnostics must not change the result.
    }
  };

  // Seam resolution — real implementations are the defaults; opts override.
  const git = typeof opts.git === 'function' ? opts.git : defaultGit;
  const leakageScan =
    typeof opts.leakageScan === 'function' ? opts.leakageScan : defaultLeakageScan;
  const slopcheck = typeof opts.slopcheck === 'function' ? opts.slopcheck : classifyPackages;
  const vcsDetect = typeof opts.vcsDetect === 'function' ? opts.vcsDetect : detectVcsCommand;
  const createMr = typeof opts.createMr === 'function' ? opts.createMr : maybeCreateDraftMR;

  // --- Input guard (never throw) ---
  if (!candidate || typeof candidate !== 'object' || typeof candidate.id !== 'string') {
    log('error', 'mr-opener: missing/invalid candidate');
    return { ok: false, action: 'advisory', reason: 'invalid candidate input' };
  }
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) {
    log('error', 'mr-opener: missing repoRoot');
    return { ok: false, action: 'advisory', reason: 'invalid repoRoot input' };
  }
  const safeDiff = diff && typeof diff === 'object' ? diff : {};

  // Branch name derived from the candidate id (validated for arg safety).
  const branch = `repair/${candidate.id}`;
  try {
    validateMrInputs(branch, '');
  } catch (err) {
    log('error', `mr-opener: unsafe branch name — ${err.message}`);
    return { ok: false, action: 'advisory', reason: 'unsafe branch name derived from candidate id' };
  }

  // Validate the candidate-derived MR title up front (newline/null-byte guard)
  // so a malformed candidate fails fast as advisory — BEFORE any git work. The
  // authoritative title/body is built later by the createMr seam.
  try {
    buildCandidateMrBody(candidate);
  } catch (err) {
    const msg = err instanceof MrDraftError ? err.message : String(err?.message ?? err);
    log('error', `mr-opener: MR body build failed — ${msg}`);
    return { ok: false, action: 'advisory', reason: `MR body validation failed: ${msg}` };
  }

  // -----------------------------------------------------------------------
  // Step 1 — dry-run preview. No push, no MR. Best-effort leakage pre-check.
  // -----------------------------------------------------------------------
  if (dryRun === true) {
    // The leakage scanner only inspects TRACKED files, so a true pre-commit
    // scan is not feasible without a commit. We mark the gate 'pass' optimistically
    // for the preview and let the real path run the authoritative scan.
    log('info', `mr-opener: dry-run preview for ${branch} — no MR opened`);
    return {
      ok: true,
      action: 'advisory',
      reason: 'dry-run preview — no MR opened',
      gate: { ownerLeakage: 'pass' },
    };
  }

  const target = candidate.target_path;
  if (typeof safeDiff.content !== 'string' || typeof target !== 'string' || !target.trim()) {
    const detail = safeDiff.reason ? `: ${safeDiff.reason}` : '';
    return { ok: true, action: 'advisory', reason: `no file change ready${detail}` };
  }

  let worktree;
  let stage = 'status';
  try {
    const rel = path.relative(repoRoot, path.resolve(repoRoot, target));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, action: 'blocked', reason: 'target_path escapes repo' };
    }
    const { stdout } = await git({ args: ['status', '--porcelain', '--', rel], cwd: repoRoot });
    if (stdout.trim()) {
      return { ok: true, action: 'advisory', reason: `uncommitted changes in ${rel}` };
    }

    const { bin, vcs: resolvedVcs } = resolveVcs(vcs, vcsDetect, repoRoot);
    if (bin === null || resolvedVcs === null) {
      log('info', 'mr-opener: no glab/gh available — advisory only');
      return {
        ok: true,
        action: 'advisory',
        reason: 'glab/gh not installed — advisory only',
      };
    }

    stage = 'rev-parse';
    const ask = async (cwd, ...args) => (await git({ args: ['rev-parse', ...args], cwd })).stdout.replace(/\r?\n$/, '');
    // repoRoot may be a folder below the git root.
    const file = path.join(await ask(repoRoot, '--show-prefix'), rel);
    const top = (await ask(repoRoot, '--show-toplevel')) || repoRoot;
    // A relative core.hooksPath (husky) does not exist in a fresh worktree, and git skips missing hooks silently.
    const hooks = await ask(top, '--git-path', 'hooks');
    const withHooks = hooks ? ['-c', `core.hooksPath=${path.resolve(top, hooks)}`] : [];

    stage = 'worktree add';
    worktree = await mkdtemp(path.join(tmpdir(), 'so-repair-'));
    await git({ args: ['worktree', 'add', '-B', branch, worktree, 'HEAD'], cwd: repoRoot });

    stage = 'write';
    if (await hasSymlink(worktree, file)) {
      return { ok: false, action: 'blocked', reason: 'target_path contains a symbolic link' };
    }
    const write = typeof opts.writeFile === 'function' ? opts.writeFile : writeFile;
    await write(path.join(worktree, file), safeDiff.content, 'utf8');
    stage = 'add';
    await git({ args: ['add', '--', file], cwd: worktree });
    stage = 'commit';
    const commitMsg = `fix(skill-evolution): auto-repair ${rel}`;
    await git({ args: [...withHooks, 'commit', '-m', commitMsg], cwd: worktree });

    stage = 'publish';
    return await publishRepair({
      candidate, safeDiff, branch, repoRoot, worktree, withHooks, resolvedVcs,
      git, leakageScan, slopcheck, createMr, log, opts,
    });
  } catch (err) {
    const detail = err?.stderr?.trim?.() || err?.message || String(err);
    const hint = stage === 'commit' && !err?.stderr?.trim?.() ? ' (check commit hooks)' : '';
    const reason = `git ${stage} failed${hint}: ${detail}`;
    log('error', `mr-opener: ${reason}`);
    return { ok: true, action: 'advisory', reason };
  } finally {
    if (worktree) {
      try {
        await git({ args: ['worktree', 'remove', '--force', worktree], cwd: repoRoot });
      } catch (err) {
        log('warn', `mr-opener: cannot remove ${worktree}: ${err?.message ?? err}`);
      }
      // A failed add or a test runner can leave an empty directory.
      await rmdir(worktree).catch(() => {});
    }
  }
}

async function publishRepair({
  candidate, safeDiff, branch, repoRoot, worktree, withHooks, resolvedVcs,
  git, leakageScan, slopcheck, createMr, log, opts,
}) {
  // Step 4 — GATE owner-leakage (always). Runs AFTER commit, BEFORE push.
  // -----------------------------------------------------------------------
  let leak;
  try {
    leak = await leakageScan({ repoRoot: worktree });
  } catch (err) {
    log('error', `mr-opener: leakage scan threw — ${err?.message ?? err}`);
    // Fail-closed on scan error: we cannot prove the diff is clean → block.
    return {
      ok: false,
      action: 'blocked',
      reason: 'owner-leakage scan failed to run',
      gate: { ownerLeakage: 'fail' },
    };
  }
  if (!leak || leak.ok !== true) {
    let reason = 'owner-leakage detected';
    if (leak?.spawnError) reason = 'owner-leakage scan failed to run';
    else if (leak?.exitCode === 2) reason = 'owner-leakage not measured (0 files scanned)';
    log('warn', `mr-opener: owner-leakage gate failed (${reason})`);
    return {
      ok: false,
      action: 'blocked',
      reason,
      gate: { ownerLeakage: 'fail' },
    };
  }

  // -----------------------------------------------------------------------
  // Step 5 — GATE slopcheck (CONDITIONAL — only when the diff ADDS a package).
  // -----------------------------------------------------------------------
  let slopStatus = 'skipped';
  const addedPkgs = detectAddedPackages(safeDiff.raw);
  if (addedPkgs.length > 0) {
    let classified;
    try {
      classified = await slopcheck(addedPkgs, { repoRoot });
    } catch (err) {
      log('error', `mr-opener: slopcheck threw — ${err?.message ?? err}`);
      // slopcheck itself never throws, but the seam might be mocked to. Fail-closed.
      return {
        ok: false,
        action: 'blocked',
        reason: 'slopcheck failed to run',
        gate: { ownerLeakage: 'pass', slopcheck: 'fail' },
      };
    }
    const hasSlop =
      Array.isArray(classified) && classified.some((c) => c?.classification === 'SLOP');
    if (hasSlop) {
      const slopName =
        classified.find((c) => c?.classification === 'SLOP')?.name ?? 'unknown';
      log('warn', `mr-opener: slopcheck gate failed — SLOP package '${slopName}'`);
      return {
        ok: false,
        action: 'blocked',
        reason: 'slop package',
        gate: { ownerLeakage: 'pass', slopcheck: 'fail' },
      };
    }
    slopStatus = 'pass';
  }

  const gate = { ownerLeakage: 'pass', slopcheck: slopStatus };

  // -----------------------------------------------------------------------
  // Step 6 — push + open the draft MR/PR. ENOENT/exec failure → advisory.
  // -----------------------------------------------------------------------
  try {
    await git({ args: [...withHooks, 'push', '--set-upstream', 'origin', branch], cwd: worktree });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      log('error', 'mr-opener: git push — binary not found — advisory only');
      return { ok: true, action: 'advisory', reason: 'git not installed — advisory only', gate };
    }
    log('error', `mr-opener: git push failed — ${err?.message ?? err}`);
    return {
      ok: true,
      action: 'advisory',
      reason: `git push failed: ${err?.message ?? 'unknown error'}`,
      gate,
    };
  }

  // Delegate MR creation to the mr-draft seam (collision check + draft create).
  // repoRoot is passed through so maybeCreateDraftMR's -R/--repo host-pinning
  // resolution (#872) resolves against THIS repo, not process.cwd() (which
  // may differ inside a dispatched agent/worktree context); resolveRepoSpecFn
  // is an optional passthrough seam for tests — undefined here simply means
  // maybeCreateDraftMR falls back to its own real-resolveRepoSpec default.
  let mrResult;
  try {
    mrResult = await createMr(
      {
        draftMrPolicy: 'on-loop-start',
        vcs: resolvedVcs,
        issueIid: candidate.source_ref ?? candidate.id,
        issueTitle: `Auto-repair: ${candidate.proposed_change || 'skill repair'}`,
        branchName: branch,
        parentRunId: `repair/${candidate.id}`,
        worktreePath: candidate.target_path ?? '(unknown)',
      },
      { execFile: opts.execFile, log, repoRoot, resolveRepoSpecFn: opts.resolveRepoSpecFn },
    );
  } catch (err) {
    const msg = err instanceof MrDraftError ? err.message : String(err?.message ?? err);
    log('error', `mr-opener: MR create threw — ${msg}`);
    return { ok: true, action: 'advisory', reason: `MR create failed: ${msg}`, gate };
  }

  // maybeCreateDraftMR returns { created, mrUrl?, existing?, error? } — never throws.
  if (mrResult && mrResult.created === true) {
    log('info', `mr-opener: draft MR opened — ${mrResult.mrUrl ?? '(no url)'}`);
    return { ok: true, action: 'mr-opened', mrUrl: mrResult.mrUrl ?? undefined, gate };
  }
  if (mrResult && mrResult.existing === true) {
    log('info', `mr-opener: existing MR found — ${mrResult.mrUrl ?? '(no url)'}`);
    return { ok: true, action: 'mr-opened', mrUrl: mrResult.mrUrl ?? undefined, gate };
  }

  // Not created (binary missing, collision-check error, or other) → advisory.
  const reason = mrResult?.error
    ? `MR not opened: ${mrResult.error}`
    : 'MR not opened — advisory only';
  log('info', `mr-opener: ${reason}`);
  return { ok: true, action: 'advisory', reason, gate };
}
