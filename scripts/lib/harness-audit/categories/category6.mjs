/**
 * category6.mjs — Category 6: Config Hygiene (weight: 8)
 *
 * Checks: claude-md-line-count, no-dead-branch-refs, v2-features-section,
 *         github-mirror-sync
 *
 * Stdlib only: node:fs, node:path, node:child_process.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { safeRead, lineCount, pass, fail } from './helpers.mjs';
import { resolveInstructionFile } from '../../common.mjs';
import { instructionPreference } from '../../platform.mjs';
import { listRemotes } from '../../vcs-repo-spec.mjs';
import { _extractConfigSection, _parseKV } from '../../config/section-extractor.mjs';
import { parseSourceCommitTrailer } from '../../github-export.mjs';
import { execFileSync } from '../../native-command.mjs';

export function runCategory6(root) {
  const checks = [];

  // CLAUDE.md (Claude Code / Cursor) and AGENTS.md (Codex CLI) are transparent
  // aliases — see skills/_shared/instruction-file-resolution.md. Resolve once
  // and reuse. relPath stays repo-relative for scorecard output.
  const instr = resolveInstructionFile(root, { prefer: instructionPreference(root) });
  const instrPath = instr?.path ?? join(root, 'CLAUDE.md');
  const instrRel = instr ? (instr.kind === 'agents' ? 'AGENTS.md' : 'CLAUDE.md') : 'CLAUDE.md';

  // c6.1 claude-md-line-count
  {
    const p = instrPath;
    const relPath = instrRel;
    const text = instr ? safeRead(p) : null;
    if (!text) {
      checks.push(fail('claude-md-line-count', 3, relPath,
        { lineCount: 0 },
        'CLAUDE.md (or AGENTS.md alias) missing'));
    } else {
      const count = lineCount(text);
      if (count <= 250) {
        checks.push(pass('claude-md-line-count', 3, 3, relPath,
          { lineCount: count },
          `${relPath} is ${count} lines (≤ 250)`));
      } else {
        checks.push(fail('claude-md-line-count', 3, relPath,
          { lineCount: count },
          `${relPath} is ${count} lines (> 250 limit)`));
      }
    }
  }

  // c6.2 no-dead-branch-refs
  {
    const p = instrPath;
    const relPath = instrRel;
    const text = instr ? safeRead(p) : null;
    if (!text) {
      checks.push(fail('no-dead-branch-refs', 3, relPath,
        { deadRefsFound: [] },
        'CLAUDE.md (or AGENTS.md alias) missing'));
    } else {
      const deadPatterns = ['windows-native-v3', 'legacy-bash-v2', 'feat/v3-'];
      const textLower = text.toLowerCase();
      const deadRefsFound = deadPatterns.filter((pat) => textLower.includes(pat.toLowerCase()));
      if (deadRefsFound.length === 0) {
        checks.push(pass('no-dead-branch-refs', 3, 3, relPath,
          { deadRefsFound: [] },
          `${relPath} contains no dead branch refs`));
      } else {
        checks.push(fail('no-dead-branch-refs', 3, relPath,
          { deadRefsFound },
          `${relPath} contains dead branch refs: ${deadRefsFound.join(', ')}`));
      }
    }
  }

  // c6.3 plugin-narrative-section — plugin-repo-specific heading check. Consumer
  // repos never have this section, so we skip-as-pass when the audit target is
  // NOT the session-orchestrator plugin repo. Plugin repo is detected by the
  // presence of skills/session-start/SKILL.md (unique to this plugin).
  //
  // Accepts any of: `## Current State` (canonical since v3.x), `## v2.0 Features`
  // (legacy plugin pre-v3), or `## v<major>.<minor> Features` (future-proofed
  // version-pinned headings). Pre-v3.0 the plugin pinned a specific v2.0 heading;
  // post-v3.0 the canonical heading is `## Current State` (the session-narrative
  // anchor). The check is intentionally version-agnostic so the rubric does not
  // need updating for every release.
  {
    const relPath = instrRel;
    const isPluginRepo = existsSync(join(root, 'skills/session-start/SKILL.md'));
    const text = instr ? safeRead(instrPath) : null;
    const hasNarrativeAnchor = text && (
      text.includes('## Current State') ||
      /## v\d+\.\d+ Features/.test(text)
    );
    if (!isPluginRepo) {
      checks.push(pass('plugin-narrative-section', 2, 2, relPath,
        { isPluginRepo: false, skipped: true },
        'consumer repo — plugin-specific heading check skipped'));
    } else if (!text) {
      checks.push(fail('plugin-narrative-section', 2, relPath,
        { isPluginRepo: true, present: false },
        'CLAUDE.md (or AGENTS.md alias) missing'));
    } else if (hasNarrativeAnchor) {
      checks.push(pass('plugin-narrative-section', 2, 2, relPath,
        { isPluginRepo: true, present: true },
        `${relPath} contains plugin-narrative anchor heading`));
    } else {
      checks.push(fail('plugin-narrative-section', 2, relPath,
        { isPluginRepo: true, present: false },
        `${relPath} missing plugin-narrative anchor (## Current State or ## v<n>.<n> Features)`));
    }
  }

  // c6.4 github-mirror-sync — warns when local commits have not reached the
  // repo's "github" remote (GitLab-primary / GitHub-mirror setups). A repo
  // with no github remote is not required to mirror anything, so that state
  // is skip-as-pass (full points) rather than a failure. Every git call is
  // wrapped defensively — an unfetched tracking ref or any other git-edge-case
  // degrades to skip-as-pass so the audit never crashes or hard-fails on
  // ambient repo state it can't inspect.
  //
  // TWO states are deliberately NOT skip-as-pass (#1039), and the rule that
  // separates them from the rest is a single question: could the git call have
  // returned null because the thing it asked about is legitimately ABSENT?
  //
  //   1. A FAILED remote query. Until #1039 the remote list came from a bare
  //      `git remote` whose every failure mode collapsed to `null`, so a root
  //      that is not a git repository — or a host without git on PATH — scored
  //      2 of 2 with the message "no github mirror remote configured". The audit
  //      rewarded its own blindness. The remote list now comes from
  //      `listRemotes`, whose contract separates ABSENCE (`ok:true, remotes:[]`
  //      — a legitimate repo state) from QUERY FAILURE (`ok:false`, every reason
  //      satisfying `isQueryFailure`). Absence keeps full points.
  //   2. An unmeasurable AHEAD-COUNT (see the fold at the `rev-list` call). The
  //      two `rev-parse --verify --quiet` folds above stay skip-as-pass because
  //      their null genuinely means "ref not fetched"; `rev-list` has no such
  //      state left once the ref is verified, so its null means git failed.
  //
  // Both are a `fail`, because a check that could not measure has not passed —
  // and because the audit's own `checks_passed` counter
  // (`scripts/harness-audit.mjs`) counts `status === 'pass'`, so recording an
  // unmeasurable check as a pass inflates the number that summarises audit trust.
  //
  // Mirror-branch resolution tries two strategies, in order:
  //   1. `github/HEAD` symbolic ref — only populated by an explicit
  //      `git remote set-head github -a` (or an equivalent fetch). A normal
  //      push to `github` does NOT set this ref, so a freshly
  //      bootstrapped repo that has only ever pushed never resolves here.
  //   2. Local current branch fallback — resolve the local branch name via
  //      `git rev-parse --abbrev-ref HEAD`, then verify the mirror actually
  //      has a matching tracking ref (`github/<local-branch>`). This covers
  //      the common post-bootstrap case: first push to `github` done,
  //      `set-head` never run.
  // Only skip-as-pass when neither strategy resolves an existing tracking ref
  // (or there is no github remote at all).
  {
    const checkId = 'github-mirror-sync';
    const relPath = '.git';

    const runGit = (args) => {
      try {
        // A local refs/replace/* object must not hide unpushed commits from aheadCount (SO#1925).
        return execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' } }).trim();
      } catch {
        return null;
      }
    };

    const remotes = listRemotes({ repoRoot: root });
    const hasGithubRemote = remotes.ok && remotes.remotes.some((r) => r.name === 'github');

    if (!remotes.ok) {
      // `ok:false` from listRemotes ⟺ the query itself failed (its contract
      // emits only isQueryFailure reasons: not-a-git-repo / git-unavailable /
      // git-error). A repo with no remotes is `ok:true` with an empty list and
      // takes the skip-as-pass branch below, exactly as before.
      checks.push(fail({
        checkId, maxPoints: 2, path: relPath,
        evidence: { hasGithubRemote: null, remoteQuery: remotes.reason },
        message: `git remote query failed (${remotes.reason}) — github mirror sync not measurable`,
      }));
    } else if (!hasGithubRemote) {
      checks.push(pass({
        checkId, points: 2, maxPoints: 2, path: relPath,
        evidence: { hasGithubRemote: false, remoteCount: remotes.remotes.length },
        message: 'no github mirror remote configured — skipped',
      }));
    } else {
      // Strategy 1: github/HEAD symbolic ref.
      const headAbbrevRef = runGit(['rev-parse', '--abbrev-ref', 'github/HEAD']);
      const headBranch = headAbbrevRef ? headAbbrevRef.replace(/^github\//, '') : null;
      const headVerified = headBranch !== null &&
        runGit(['rev-parse', '--verify', '--quiet', `github/${headBranch}`]) !== null;

      let mirrorBranch = headVerified ? headBranch : null;
      let resolvedVia = mirrorBranch ? 'github-head' : null;

      // Strategy 2: local current-branch fallback, only tried when strategy 1
      // didn't resolve a verified tracking ref.
      if (!mirrorBranch) {
        const localBranch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
        const localVerified = localBranch !== null &&
          runGit(['rev-parse', '--verify', '--quiet', `github/${localBranch}`]) !== null;
        if (localVerified) {
          mirrorBranch = localBranch;
          resolvedVia = 'local-branch-fallback';
        }
      }

      if (!mirrorBranch) {
        checks.push(pass({
          checkId, points: 2, maxPoints: 2, path: relPath,
          evidence: { hasGithubRemote: true, mirrorBranch: null },
          message: 'github mirror ref not fetched locally — skipped',
        }));
      } else {
        // The SECOND #1039 fold, and it is NOT symmetric with the one above —
        // which is why the `rev-parse` folds stay skip-as-pass and this one does
        // not. Up there, a null means the ref is simply absent: `git rev-parse
        // --verify --quiet github/<branch>` exits 1 SILENTLY for an unfetched
        // mirror ref, a legitimate repo state. Down here there is no legitimate
        // absence left to express — `mirrorBranch` was already proven to exist by
        // that very --verify, and `git rev-list --count <existing>..HEAD` exits 0
        // with an integer or 128 with a fatal (measured 2026-08-19 in this repo:
        // `HEAD~1..HEAD` → exit 0 "1"; `PLACEHOLDER-missing..HEAD` → exit 128).
        // So a null here means git FAILED, not that the answer is "nothing", and
        // booking it 2/2 was the same "the audit rewarded its own blindness"
        // shape the remote-query branch above was fixed for.
        //
        // Both NaN shapes are folded into one `fail` on purpose. A successful
        // `rev-list --count` always prints an integer, so non-numeric output is
        // git not honouring its own contract — equally unmeasurable, and
        // splitting it off would leave the identical fail-open standing behind a
        // smaller trigger. `aheadCountQuery` records which of the two occurred.
        // `mirror: curated` (#1631): the published commit is a snapshot, not an
        // ancestor of HEAD, so `github/<branch>..HEAD` would count the whole private
        // history. Count from the snapshot's `Source-Commit` trailer instead; a
        // mirror that carries no trailer yet is still a plain ancestor (pre-export).
        const instrText = instr ? safeRead(instrPath) : null;
        const curated = instrText !== null && _parseKV(_extractConfigSection(instrText)).get('mirror') === 'curated';
        let aheadBase = `github/${mirrorBranch}`;
        let revListOut;
        if (curated) {
          const mirrorCommit = runGit(['cat-file', 'commit', `github/${mirrorBranch}`]);
          aheadBase = (mirrorCommit !== null && parseSourceCommitTrailer(mirrorCommit)) || aheadBase;
          revListOut = mirrorCommit === null ? null : runGit(['rev-list', '--count', `${aheadBase}..HEAD`]);
        } else {
          revListOut = runGit(['rev-list', '--count', `${aheadBase}..HEAD`]);
        }
        const aheadCount = revListOut !== null ? Number.parseInt(revListOut, 10) : NaN;
        const curatedEvidence = curated ? { mirrorMode: 'curated', aheadBase } : {};
        const pushHint = curated
          ? 'Run /close on main — session-end § 4.4 publishes the curated snapshot with its checks (never push the export by hand)'
          : 'To mirror, set mirror: github in Session Config and run /close on main';

        if (Number.isNaN(aheadCount)) {
          const aheadCountQuery = revListOut === null ? 'git-error' : 'unparseable-output';
          checks.push(fail({
            checkId, maxPoints: 2, path: relPath,
            evidence: { hasGithubRemote: true, mirrorBranch, resolvedVia, aheadCount: null, aheadCountQuery, ...curatedEvidence },
            message:
              `unable to determine ahead-count vs github/${mirrorBranch} (${aheadCountQuery}) — ` +
              'mirror drift not measurable',
          }));
        } else if (aheadCount === 0) {
          checks.push(pass({
            checkId, points: 2, maxPoints: 2, path: relPath,
            evidence: { hasGithubRemote: true, mirrorBranch, resolvedVia, aheadCount, ...curatedEvidence },
            message: `HEAD is fully mirrored to github/${mirrorBranch}`,
          }));
        } else {
          checks.push(pass({
            checkId, points: 1, maxPoints: 2, path: relPath,
            evidence: { hasGithubRemote: true, mirrorBranch, resolvedVia, aheadCount, ...curatedEvidence },
            message: `${aheadCount} local commit(s) not pushed to github mirror (github/${mirrorBranch}). ${pushHint}`,
          }));
        }
      }
    }
  }

  return checks;
}
