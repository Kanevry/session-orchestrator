/**
 * mirror-issues-banner.mjs — the mirror blind spot (#1022, #2574)
 *
 * `skills/gitlab-ops/SKILL.md` § VCS Auto-Detection picks EXACTLY ONE platform
 * via if/else. In a repo whose `origin` is GitLab and whose `github` remote is
 * a public mirror, no code path ever reads issues or pull requests from the
 * mirror — so external contributions against the mirror are structurally
 * invisible to every session. This probe asks the OTHER side.
 *
 * The VCS family is HARD-PINNED to `'github'`, never auto-detected. No new
 * Session Config key is used: `resolveRepoSpec({ vcs: 'github' })` derives the
 * `gh -R` spec from `git remote`, and {@link isPrimaryRemote} stays silent when
 * GitHub is the primary remote (#1128).
 *
 * Queries open issues and external open pull requests concurrently via
 * `Promise.all` (#2574):
 *  - Bot PRs (`author.is_bot === true`, `*[bot]`, `app/*`) and own PRs (author
 *    login matching the owner segment of `repoSpec`, case-insensitive) are
 *    excluded; unreadable authors count as external, never as own.
 *  - Unanswered items (no comment — or review on PRs — from OWNER, MEMBER,
 *    COLLABORATOR, or the repo owner) are listed first with age in whole days.
 *  - Hitting `--limit` (raw count before filtering, per kind) renders
 *    `"mindestens N"`; a PR list that ended there with none from outside is
 *    reported with `count: 0`, never as clean.
 *  - If only one query fails, the other side's result stays intact and the
 *    banner names which side could not be read; a failed query never looks
 *    empty. If both fail, returns {@link degradedResult}.
 *  - External titles and texts are data only and never enter `message`.
 *
 * Plain-JS — no Zod dependency. Never throws.
 *
 * Mirrors the Phase 4 banner contract (`scripts/lib/loop-readiness-banner.mjs`):
 * returns `null` or `{ severity, message, ... }`.
 */

import { promisify } from 'node:util';
import {
  resolveRepoSpec as _resolveRepoSpec,
  resolvePreferredRemote,
  detectVcsFamily,
  readConfiguredVcs,
  listRemotes,
  classifyRemoteFamily,
} from './vcs-repo-spec.mjs';
import { hookProgram } from './program-lookup.mjs';
import { execFile as _execFile } from './native-command.mjs';

const runFile = promisify(_execFile);
const execFileAsync = (cmd, args, options) => runFile(hookProgram(cmd, options.cwd), args, options);

/** Default timeout in ms for each `gh` invocation. Mirrors `ci-status-banner.mjs:20`. */
export const DEFAULT_TIMEOUT_MS = 8000;

/** Default `--limit` passed to `gh issue list` and `gh pr list`. */
export const DEFAULT_LIMIT = 50;

/** Hard-pinned mirror VCS family (never auto-detected). */
const MIRROR_VCS = 'github';

/** Max item numbers named per kind (issues / PRs) before summarising. */
const MESSAGE_ITEM_CAP = 5;

const MS_PER_DAY = 86_400_000;

const ISSUE_JSON_FIELDS = 'number,title,author,createdAt,comments';
const PR_JSON_FIELDS = 'number,title,author,createdAt,comments,reviews';

const MAINTAINER_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/**
 * Closed set of `degraded` reasons. A degraded result means "the mirror was
 * NOT completely read" — never "the mirror is clean".
 *
 * @type {readonly ['cli-missing','timeout','parse-error','auth-error','query-failed']}
 */
export const DEGRADED_REASONS = Object.freeze([
  'cli-missing',
  'timeout',
  'parse-error',
  'auth-error',
  'query-failed',
]);

/** Preference order when both queries fail with different reasons. */
const DEGRADED_PRIORITY = ['cli-missing', 'auth-error', 'timeout', 'query-failed', 'parse-error'];

/**
 * Run `cmd` with a timeout race. Mirrors `ci-status-banner.mjs:30-38`.
 *
 * The timer is cleared and `unref`ed so a fast success does not hold the event
 * loop open for the full budget (`.claude/rules/testing.md` § Async & Timeout
 * Patterns). KNOWN LIMIT, inherited from the shared pattern and NOT fixed
 * here: losing the race abandons the `gh` child process rather than killing
 * it — a hung `gh` is left orphaned.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, execFile?: Function }} [opts]
 * @returns {Promise<{ stdout?: string, stderr?: string }>}
 */
async function execWithTimeout(cmd, args, opts = {}) {
  const { cwd, timeoutMs = DEFAULT_TIMEOUT_MS, execFile = execFileAsync } = opts;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  try {
    return await Promise.race([
      execFile(cmd, args, { cwd, env: process.env }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Map a failed `gh` invocation onto a {@link DEGRADED_REASONS} member.
 *
 * @param {unknown} err
 * @returns {'cli-missing'|'timeout'|'auth-error'|'query-failed'}
 */
function classifyFailure(err) {
  const code = err && typeof err === 'object' ? /** @type {any} */ (err).code : undefined;
  if (code === 'ENOENT') return 'cli-missing';

  const message = err instanceof Error ? err.message : String(err ?? '');
  if (message === 'timeout') return 'timeout';

  const stderr = err && typeof err === 'object' ? String(/** @type {any} */ (err).stderr ?? '') : '';
  const haystack = `${message}\n${stderr}`.toLowerCase();
  // Rate limit BEFORE the auth check (#1034 item 2): GitHub answers a primary
  // or secondary rate limit with HTTP 403, so the `http 403` test below would
  // otherwise tell the operator to re-authenticate when waiting is the fix. A
  // 403 without rate-limit wording (expired token, missing scope) stays
  // `auth-error`, and so does an UNAUTHENTICATED rate limit, whose fix is to
  // log in. `abuse detection` is GitHub's older wording for the secondary limit.
  const rateLimited = haystack.includes('rate limit') || haystack.includes('abuse detection');
  if (rateLimited && !haystack.includes('authenticated requests get a higher')) return 'query-failed';
  if (
    haystack.includes('gh auth login') ||
    haystack.includes('not logged in') ||
    haystack.includes('authentication') ||
    haystack.includes('http 401') ||
    haystack.includes('http 403')
  ) {
    return 'auth-error';
  }
  return 'query-failed';
}

/**
 * Build the degraded result. Distinct from `null` on purpose: `null` in the
 * banner contract reads as "all clear", which a failed query has NOT
 * established.
 *
 * @param {string} repoSpec
 * @param {string} reason
 * @returns {{ severity: 'warn', message: string, repoSpec: string, degraded: string }}
 */
function degradedResult(repoSpec, reason) {
  return {
    severity: 'warn',
    message:
      `⚠ mirror-issues: Mirror ${repoSpec} konnte nicht abgefragt werden (${reason}) ` +
      `— Zustand unbekannt, nicht "sauber".`,
    repoSpec,
    degraded: reason,
  };
}

/** Pick one degraded reason when both queries fail. */
function pickDegradedReason(first, second) {
  if (first === second) return first;
  for (const reason of DEGRADED_PRIORITY) {
    if (first === reason || second === reason) return reason;
  }
  return first;
}

/** Extract lowercased owner (segment before the last `/`, excluding host). */
function extractOwner(repoSpec) {
  if (typeof repoSpec !== 'string') return null;
  const parts = repoSpec.replace(/\/+$/, '').split('/');
  if (parts.length < 2) return null;
  const owner = parts[parts.length - 2].trim().toLowerCase();
  return owner.length > 0 ? owner : null;
}

/** Normalise a gh author login; null when unreadable. */
function authorLogin(author) {
  if (!author || typeof author !== 'object') return null;
  if (typeof author.login !== 'string') return null;
  const login = author.login.trim().toLowerCase();
  return login.length > 0 ? login : null;
}

/** True for bot authors (`is_bot`, `*[bot]`, or `app/*`). */
function isBotAuthor(author) {
  if (!author || typeof author !== 'object') return false;
  if (author.is_bot === true) return true;
  const login = authorLogin(author);
  return login !== null && (login.endsWith('[bot]') || login.startsWith('app/'));
}

/** True when author matches repo owner (case-insensitive); unreadable -> false. */
function isOwnerAuthor(author, owner) {
  if (!owner) return false;
  const login = authorLogin(author);
  return login !== null && login === owner;
}

/** True when a comment or review counts as a maintainer reply. */
function isMaintainerReply(reply, owner) {
  if (!reply || typeof reply !== 'object') return false;
  if (
    typeof reply.authorAssociation === 'string' &&
    MAINTAINER_ASSOCIATIONS.has(reply.authorAssociation.trim().toUpperCase())
  ) {
    return true;
  }
  return isOwnerAuthor(reply.author, owner);
}

/** True when an issue or PR already has a reply from us. */
function hasMaintainerAnswer(entry, owner, includeReviews) {
  const comments = Array.isArray(entry.comments) ? entry.comments : [];
  if (comments.some((c) => isMaintainerReply(c, owner))) return true;
  if (includeReviews) {
    const reviews = Array.isArray(entry.reviews) ? entry.reviews : [];
    if (reviews.some((r) => isMaintainerReply(r, owner))) return true;
  }
  return false;
}

/** Whole non-negative days since `createdAt`, or null when unparseable. */
function computeAgeDays(createdAt, nowMs) {
  if (typeof createdAt !== 'string' || !createdAt.trim()) return null;
  const createdMs = Date.parse(createdAt);
  if (!Number.isFinite(createdMs)) return null;
  const diff = nowMs - createdMs;
  return diff <= 0 ? 0 : Math.floor(diff / MS_PER_DAY);
}

/** Filter, annotate, and sort raw gh entries (unanswered first, oldest first). */
function parseItems(raw, { owner, nowMs, excludeOwnAndBots, includeReviews }) {
  const items = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const number = Number(entry.number);
    if (!Number.isFinite(number)) continue;
    if (excludeOwnAndBots && (isBotAuthor(entry.author) || isOwnerAuthor(entry.author, owner))) {
      continue;
    }
    items.push({
      number,
      title: String(entry.title ?? ''),
      // An issue we opened ourselves waits for nobody.
      answered: isOwnerAuthor(entry.author, owner) || hasMaintainerAnswer(entry, owner, includeReviews),
      ageDays: computeAgeDays(entry.createdAt, nowMs),
    });
  }
  items.sort((a, b) => {
    if (a.answered !== b.answered) return a.answered ? 1 : -1;
    if (!a.answered) {
      const aAge = a.ageDays ?? -1;
      const bAge = b.ageDays ?? -1;
      if (aAge !== bAge) return bAge - aAge;
    }
    return 0;
  });
  return items;
}

/** Run one `gh <kind> list` query and parse its JSON array. Never throws. */
async function queryGhList(kind, repoSpec, limit, fields, execOpts) {
  let stdout;
  try {
    const result = await execWithTimeout(
      'gh',
      [
        kind,
        'list',
        '-R',
        repoSpec,
        '--state',
        'open',
        '--limit',
        String(limit),
        '--json',
        fields,
      ],
      execOpts,
    );
    stdout = String(result?.stdout ?? '');
  } catch (err) {
    return { ok: false, reason: classifyFailure(err) };
  }

  try {
    const parsed = JSON.parse(stdout);
    if (!Array.isArray(parsed)) return { ok: false, reason: 'parse-error' };
    return { ok: true, raw: parsed };
  } catch {
    return { ok: false, reason: 'parse-error' };
  }
}

/** Render one `#N` reference (with whole-day age for unanswered items). Never includes titles. */
function formatItemRef(item) {
  if (!item.answered && item.ageDays !== null) {
    const unit = item.ageDays === 1 ? 'Tag' : 'Tage';
    return `#${item.number} (${item.ageDays} ${unit})`;
  }
  return `#${item.number}`;
}

/** Render one kind's summary (up to {@link MESSAGE_ITEM_CAP} numbers). */
function formatKindSummary(items, truncated, singular, plural) {
  const countText = truncated ? `mindestens ${items.length}` : String(items.length);
  const noun = items.length === 1 ? singular : plural;
  const unansweredCount = items.filter((i) => !i.answered).length;
  const unansweredNote = unansweredCount > 0 ? ` (${unansweredCount} ohne Antwort)` : '';
  const named = items.slice(0, MESSAGE_ITEM_CAP).map(formatItemRef).join(', ');
  const rest = items.length - Math.min(items.length, MESSAGE_ITEM_CAP);
  const tail = rest > 0 ? ` (+${rest} weitere)` : '';
  return `${countText} ${noun}${unansweredNote}: ${named}${tail}`;
}

/**
 * Render the single-line German banner message. External titles and texts
 * never enter this string — only numbers, day counts, and closed reasons.
 */
function formatMessage(
  repoSpec,
  { issues, issuesTruncated, issuesFailed, pulls, pullsTruncated, pullsFailed },
) {
  const parts = [];
  if (issuesFailed) {
    parts.push(`Issues nicht lesbar (${issuesFailed})`);
  } else if (issues.length > 0) {
    parts.push(formatKindSummary(issues, issuesTruncated, 'offenes Issue', 'offene Issues'));
  } else if (pullsFailed) {
    parts.push('keine offenen Issues');
  }

  if (pullsFailed) {
    parts.push(`PRs nicht lesbar (${pullsFailed})`);
  } else if (pulls.length > 0) {
    parts.push(formatKindSummary(pulls, pullsTruncated, 'offener PR', 'offene PRs'));
  } else if (pullsTruncated) {
    // Only bots and own PRs up to the limit: what lies behind it is unread, not absent.
    parts.push('PRs nur zum Teil gelesen, bis zum Limit keiner von außen');
  } else if (issuesFailed) {
    parts.push('keine PRs von außen');
  }

  const hasItems = issues.length > 0 || pulls.length > 0;
  const suffix =
    issuesFailed || pullsFailed
      ? hasItems
        ? 'Zustand unvollständig, nicht "sauber".'
        : 'Zustand unbekannt, nicht "sauber".'
      : 'kein anderer Codepfad dieser Session liest sie.';

  return `⚠ mirror-issues: Mirror ${repoSpec} — ${parts.join('; ')} — ${suffix}`;
}

/**
 * Is the remote this probe would query the repo's PRIMARY remote (#1128)?
 *
 * `true` when GitHub is provably the primary family — Session Config `vcs:`
 * chose it in a GitLab/GitHub tie (see `detectVcsFamily`), or every remote is
 * GitHub-family (a remote on an unclassified host may be a self-hosted
 * primary, so it keeps the probe querying) — or when the GitHub-preferred
 * remote is the very remote the primary detection names (sole remote,
 * `origin` fallback). `false` when either side could not be measured, which
 * keeps the pre-#1128 behaviour rather than inventing an all-clear.
 *
 * @param {string} repoRoot
 * @param {Function|undefined} gitRun DI for tests; `undefined` = real git.
 * @returns {Promise<boolean>}
 */
async function isPrimaryRemote(repoRoot, gitRun) {
  const git = gitRun ? { gitRun } : {};
  const configured = await readConfiguredVcs(repoRoot);
  const primary = detectVcsFamily({ repoRoot, ...git, preferVcs: configured });
  if (!primary.ok) return false;
  if (primary.vcs === MIRROR_VCS) {
    // A primary on a host without a family signal (`code.example.org`) is not
    // classified, so GitHub can look like the only family while a self-hosted
    // primary sits next to it (review of !646). GitHub counts as primary only
    // when Session Config says so or EVERY remote is GitHub-family; otherwise
    // the probe queries as before #1128 — a silent null would read as clean.
    if (String(configured ?? '').trim().toLowerCase() === MIRROR_VCS) return true;
    const listed = listRemotes({ repoRoot, ...git });
    return listed.ok && listed.remotes.every((remote) => classifyRemoteFamily(remote)?.family === MIRROR_VCS);
  }
  const mirror = resolvePreferredRemote({ repoRoot, ...git, vcs: MIRROR_VCS });
  return mirror.ok && mirror.name === primary.name;
}

/**
 * Check the GitHub mirror for open issues and external pull requests.
 *
 * Return contract:
 *  - `null` when no mirror remote resolves, when it resolves to the PRIMARY
 *    remote (#1128), or when BOTH queries succeeded with zero open issues and
 *    zero external PRs (measured and clean).
 *  - `{ severity:'warn', message, repoSpec, count, issues, pulls, unanswered }`
 *    when both queries succeeded and at least one issue or external PR is open.
 *  - Partial failure (exactly one query failed): keeps the readable side's
 *    array, omits the failed side's array (never looks empty), sets `degraded`,
 *    `count`, and `unanswered` from the readable side, and names the unreadable
 *    part in `message`.
 *  - Both failed: `{ severity:'warn', message, repoSpec, degraded }`.
 *
 * Never throws.
 *
 * @param {{ repoRoot?: string, timeoutMs?: number, limit?: number }} [opts]
 * @param {{ execFile?: Function, resolveRepoSpec?: Function, gitRun?: Function, now?: () => number }} [deps] DI for tests only.
 * @returns {Promise<null | { severity: 'warn', message: string, repoSpec: string, count?: number, issues?: Array<{number:number,title:string}>, pulls?: Array<{number:number,title:string}>, unanswered?: number, degraded?: string }>}
 */
export async function checkMirrorIssues(opts = {}, deps = {}) {
  try {
    const { repoRoot, timeoutMs = DEFAULT_TIMEOUT_MS, limit = DEFAULT_LIMIT } = opts ?? {};
    if (!repoRoot || typeof repoRoot !== 'string') return null;

    const { execFile = execFileAsync, resolveRepoSpec = _resolveRepoSpec, gitRun, now = Date.now } = deps ?? {};

    // Step 1 — resolve mirror spec from `git remote`. Undefined = no mirror, no spawn.
    let repoSpec;
    try {
      repoSpec = resolveRepoSpec({ repoRoot, vcs: MIRROR_VCS });
    } catch {
      return null;
    }
    if (!repoSpec || typeof repoSpec !== 'string') return null;

    // Step 1b — primary tracker is never a mirror (#1128).
    if (await isPrimaryRemote(repoRoot, gitRun)) return null;

    // Step 2 — query issues and PRs concurrently.
    const execOpts = { cwd: repoRoot, timeoutMs, execFile };
    const [issuesRes, pullsRes] = await Promise.all([
      queryGhList('issue', repoSpec, limit, ISSUE_JSON_FIELDS, execOpts),
      queryGhList('pr', repoSpec, limit, PR_JSON_FIELDS, execOpts),
    ]);

    // Step 3 — both failed -> degradedResult.
    if (!issuesRes.ok && !pullsRes.ok) {
      return degradedResult(repoSpec, pickDegradedReason(issuesRes.reason, pullsRes.reason));
    }

    const owner = extractOwner(repoSpec);
    const nowMs = now();

    const issuesItems = issuesRes.ok
      ? parseItems(issuesRes.raw, { owner, nowMs, excludeOwnAndBots: false, includeReviews: false })
      : null;
    const pullsItems = pullsRes.ok
      ? parseItems(pullsRes.raw, { owner, nowMs, excludeOwnAndBots: true, includeReviews: true })
      : null;

    const issuesTruncated = issuesRes.ok && issuesRes.raw.length >= limit;
    const pullsTruncated = pullsRes.ok && pullsRes.raw.length >= limit;

    // Step 4 — both read to the end and nothing open -> measured and clean.
    if (issuesItems?.length === 0 && pullsItems?.length === 0 && !pullsTruncated) {
      return null;
    }

    const toPublic = (item) => ({ number: item.number, title: item.title });
    const issues = issuesItems ? issuesItems.map(toPublic) : undefined;
    const pulls = pullsItems ? pullsItems.map(toPublic) : undefined;
    const count = (issues?.length ?? 0) + (pulls?.length ?? 0);
    const unanswered =
      (issuesItems ? issuesItems.filter((i) => !i.answered).length : 0) +
      (pullsItems ? pullsItems.filter((i) => !i.answered).length : 0);
    const degraded = !issuesRes.ok
      ? issuesRes.reason
      : !pullsRes.ok
        ? pullsRes.reason
        : undefined;

    return {
      severity: 'warn',
      message: formatMessage(repoSpec, {
        issues: issuesItems ?? [],
        issuesTruncated,
        issuesFailed: issuesRes.ok ? null : issuesRes.reason,
        pulls: pullsItems ?? [],
        pullsTruncated,
        pullsFailed: pullsRes.ok ? null : pullsRes.reason,
      }),
      repoSpec,
      count,
      ...(issues !== undefined ? { issues } : {}),
      ...(pulls !== undefined ? { pulls } : {}),
      unanswered,
      ...(degraded !== undefined ? { degraded } : {}),
    };
  } catch {
    // Defensive catch-all: a banner must never break session-start.
    return null;
  }
}

export default checkMirrorIssues;
