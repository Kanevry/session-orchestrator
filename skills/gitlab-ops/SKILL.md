---
name: gitlab-ops
user-invocable: false
tags: [reference, vcs, gitlab, github, issues]
model: haiku
model-preference: sonnet
model-preference-codex: gpt-6.3-astra
model-preference-cursor: claude-sonnet-4-6
description: >
  VCS reference for GitLab and GitHub: glab/gh CLI, project ID/path, labels, issue and MR
  templates. Triggers: "create a GitLab issue", "list open MRs", "apply priority label",
  "resolve project ID", "carryover issue template".
---

# VCS Operations Reference

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Claude Code replaces this with the plugin's absolute path when it loads this file. Where it appears unreplaced — in a file this skill reads with the Read tool, or on Codex, Cursor or Pi — the plugin root is the directory that contains this skill's `skills/` folder (two levels above the folder of this SKILL.md). Write that absolute path literally into every command that starts a plugin script: the Bash tool has no plugin variable, and shell variables do not survive between tool calls.

## VCS Auto-Detection

```bash
REMOTE_URL=$(git remote get-url origin 2>/dev/null)
if echo "$REMOTE_URL" | grep -q "github.com"; then
  VCS=github    # use `gh`
else
  VCS=gitlab    # use `glab`
fi
```

Session Config overrides: `vcs: github|gitlab`, `gitlab-host: <host>`. Respect `issue-budget` in Session Config (enforced by `hooks/pre-bash-issue-budget.mjs`).

## How Other Skills Reference This

Consuming skills MUST NOT duplicate VCS auto-detection or `glab`/`gh` syntax. Include this block verbatim and pass only skill-specific parameters (labels, templates):

> **VCS Reference:** Detect the VCS platform per the "VCS Auto-Detection" section of the gitlab-ops skill.
> Use CLI commands per the "Common CLI Commands" section. For GitLab API operations, see "Canonical Project Identity."

Add any missing command variant here first, then reference it.

## Canonical Project Identity

GitLab REST endpoints accept a URL-encoded `namespace/project` path. Select the host and path explicitly; never derive a numeric ID from `glab repo view`, `projects?search=`, or `:id` placeholders (they can hit the wrong project after a rename, fork, or scaffold).

Encode once per sequence and reuse without re-encoding:

```bash
GITLAB_HOST="<selected GitLab hostname>"
GROUP_PATH="<selected group path>"
PROJECT_NAME="<selected project name>"
PROJECT_PATH="$GROUP_PATH/$PROJECT_NAME"
ENCODED_PROJECT_PATH="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$PROJECT_PATH")"
```

Use the same path-first shape for cross-project links:

```bash
TARGET_PROJECT_PATH="<target namespace>/<target project>"
TARGET_ENCODED_PROJECT_PATH="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$TARGET_PROJECT_PATH")"
```

Pass `--hostname "$GITLAB_HOST"` on every `glab api` call. GitHub uses an `owner/repo` slug; `gh repo` takes it positionally and rejects `-R`:

```bash
gh repo view --json nameWithOwner -q '.nameWithOwner'
```

### Canonical enumeration pattern

Paginate group project/issue listings via `x-next-page` until empty, and dedupe by project ID:

```bash
page=1
while [ -n "$page" ]; do
  resp=$(glab api --hostname "$GITLAB_HOST" "groups/<group-id>/projects?simple=true&include_subgroups=true&per_page=100&page=$page" --include)
  # parse $resp and dedupe by project id
  page=$(printf '%s\n' "$resp" | awk -F': *' 'tolower($1)=="x-next-page"{sub(/\r/,"",$2); print $2}')
done
```

**Silent-zero guard:** `membership=true` can hide projects in a group. If a known-large group returns suspiciously few items, retry without `membership` (use `include_subgroups=true` alone). Treat a zero/one-page count on a known-large group as an auth/pagination bug, not an empty group.

## Label Taxonomy

- **`priority::<level>` is canonical** (scoped `::`, supersedes #727; checked 2026-07-25: issues are not mirrored to GitHub and GitHub treats `::` as a normal string).
- **`area:` / `type:` / `status:` / `from:` stay single-colon** (each axis is its own migration; `status` had 5 conflicts on the instance).
- **Readers accept both forms** via `normalizeLabel()` in `scripts/lib/label-scope.mjs`; only writes are canonical.

### Priority Labels
- `priority::critical` — blocking production or users
- `priority::high` — important, schedule this sprint
- `priority::medium` — plan for next sprint
- `priority::low` — backlog, nice-to-have

### Status Labels
- `status:ready` — defined, ready to pick up
- `status:in-progress` — actively worked on
- `status:review` — MR/PR open, awaiting review
- `status:blocked` — waiting on external dependency

**Closed issues carry no `status:*` label (#1876).** Closing via `node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-close-strip-labels.mjs" --close` strips them, but `Closes #N` on an MR merge bypasses it. After any merge that closes issues, run `node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-close-strip-labels.mjs" --strip-closed --apply` (without `--apply` it dry-runs; with `--apply` it strips only `status:*`, re-reads, exits 1 if any remain, and reports non-closed issues in `skipped`). Count by status only with `--opened`.

### Area Labels
- `area:frontend` | `area:backend` | `area:database`
- `area:ai` | `area:security` | `area:testing`
- `area:ci` | `area:infrastructure` | `area:compliance`
- `area:skills` | `area:vcs` | `area:harness`

### Type Labels
- `bug` | `feature` | `enhancement` | `refactor`
- `chore` | `documentation` | `epic` | `discovery` | `carryover` | `broken-window`
- `carryover` — auto-created for 2×SPIRAL or FAILED tasks (`scripts/lib/spiral-carryover.mjs`).
- `broken-window` — knowingly-broken shipment with due date, filed by session-end Phase 2.6 (#730/H5; `createBrokenWindowIssue`).

### Provenance Labels
- `from:<agent>` — apply to agent-created issues/MRs (e.g. `from:discovery`, `from:reconcile`).

## Issue Linking (`blocks` / `is_blocked_by`)

GitLab `blocks` / `is_blocked_by` links (`glab api --silent --hostname "$GITLAB_HOST" -X POST "projects/${ENCODED_PROJECT_PATH}/issues/${ISSUE_IID}/links" -f target_project_id="$TARGET_ENCODED_PROJECT_PATH" -f target_issue_iid="$OTHER_ISSUE_IID" -f link_type="$LINK_TYPE"`) require Premium/Ultimate. On Free/Core this returns **HTTP 403** — a license gate, not an auth error.

**Fallback (Free/Core GitLab and GitHub):**
1. On GitLab, link with `link_type=relates_to` using the same endpoint. If `relates_to` succeeds where `blocks` 403s, the license gate is confirmed.
2. Add an ordering note to both issue bodies, e.g. `⚠ Ordering: first #<blocker_iid>, then this issue — blocks link unavailable`. GitHub uses this body note too.

## Common CLI Commands

**Target flag rule:** Every repo-scoped `glab`/`gh` call carries `-R <OWNER>/<REPO>` (or `GROUP/SUBGROUP/REPO` / URL on `glab`, from `resolveRepoSpec()` in `scripts/lib/vcs-repo-spec.mjs`). Without it, ambient cwd remotes hit the wrong repo in worktrees, `/autopilot`, or forks. Exactly four probed exceptions:
1. `glab api` / `gh api` (no `--repo`; pin host with `--hostname` from `resolveRepoHost()`).
2. `gh repo <*>` (rejects `-R`; takes repo positionally).
3. `glab repo` calls already naming the repo positionally.
4. `gh pr checks|view|diff|ready|merge|comment` — `-R` is valid ONLY with a `<number>|<url>|<branch>` positional (`gh pr checks -R <OWNER>/<REPO> --watch` fails; never rely on `--help`, which omits this).

### GitLab (glab)

```bash
# Issues
glab issue list -R <OWNER>/<REPO> --per-page 50                            # All open issues
glab issue list -R <OWNER>/<REPO> --label "status:ready" --per-page 10     # Ready to work on
glab issue list -R <OWNER>/<REPO> --label "priority::high" --per-page 10   # High priority
glab issue list -R <OWNER>/<REPO> --closed --per-page 10                   # Recently closed
glab issue view -R <OWNER>/<REPO> <IID>                                    # View issue details
glab issue view -R <OWNER>/<REPO> <IID> --comments                         # With comments
glab issue create -R <OWNER>/<REPO> --title "title" --label "priority::high,status:ready"
glab issue update -R <OWNER>/<REPO> <IID> --label "status:in-progress"     # ADDS; see caveat below
glab issue update -R <OWNER>/<REPO> <IID> --unlabel "status:in-progress"   # removes named label(s)
glab issue close -R <OWNER>/<REPO> <IID>                                   # then re-read to verify state=closed
glab issue note -R <OWNER>/<REPO> <IID> -m "Comment text"                  # Add comment

# MRs
glab mr list -R <OWNER>/<REPO>                                             # Open MRs
glab mr create -R <OWNER>/<REPO> --fill --draft                            # Create draft MR
glab mr merge -R <OWNER>/<REPO> <MR_IID>                                   # Merge MR

# Pipelines
glab pipeline list -R <OWNER>/<REPO> --per-page 5                          # Recent pipelines
glab pipeline status -R <OWNER>/<REPO> <ID>                                # Pipeline details

# API (no --repo; encoded endpoint + --hostname pin the target)
glab api --hostname "$GITLAB_HOST" "projects/${ENCODED_PROJECT_PATH}/issues?state=opened&per_page=50"
glab api --hostname "$GITLAB_HOST" "projects/${ENCODED_PROJECT_PATH}/milestones?state=active"
```

- **Label update caveat:** Measured 2026-09-19 (`glab 1.117.0`): `glab issue update --label` ADDS and `--unlabel` REMOVES (re-check after upgrades; `glab mr update` help matches, unmeasured). On the raw REST API, `PUT .../issues/:iid` with `labels=` REPLACES the entire set; prefer `add_labels=` / `remove_labels=`.
- **Close verification:** After `glab issue close`, re-read with `glab issue view` and confirm `state: closed`.
- **Commit-body close-keyword footgun:** `close`/`closes`/`closed`/`fix`/`fixes`/`fixed`/`resolve`/`resolves`/`resolved` + `#N` anywhere in a commit body auto-closes `#N`, even when negated ("does NOT close #N"). For non-closing references always write `refs #N`, `part of #N`, or `siehe #N`.
- **`-f` vs `-F` on `glab api`:** Prefer `-f` (`--raw-field`, literal string) over `-F` (`--field`, expands `@file` and coerces `true`/`false`/`null`/numbers, which breaks values starting with `@`).

### GitHub (gh)

```bash
# Issues
gh issue list -R <OWNER>/<REPO> --limit 50                                 # All open issues
gh issue list -R <OWNER>/<REPO> --label "status:ready" --limit 10          # Ready to work on
gh issue list -R <OWNER>/<REPO> --label "priority::high" --limit 10        # High priority
gh issue list -R <OWNER>/<REPO> --state closed --limit 10                  # Recently closed
gh issue view -R <OWNER>/<REPO> <NUMBER>                                   # View issue details
gh issue view -R <OWNER>/<REPO> <NUMBER> --comments                        # With comments
gh issue create -R <OWNER>/<REPO> --title "title" --label "priority::high,status:ready"
gh issue edit -R <OWNER>/<REPO> <NUMBER> --add-label "status:in-progress"
gh issue close -R <OWNER>/<REPO> <NUMBER>
gh issue comment -R <OWNER>/<REPO> <NUMBER> --body "Comment text"          # Add comment

# PRs
gh pr list -R <OWNER>/<REPO> --state open                                  # Open PRs
gh pr create -R <OWNER>/<REPO> --fill --draft                              # Create draft PR
gh pr merge -R <OWNER>/<REPO> <NUMBER>                                     # Merge PR

# Workflows
gh run list -R <OWNER>/<REPO> --limit 5                                    # Recent workflow runs
gh run view -R <OWNER>/<REPO> <RUN_ID>                                     # Run details

# API (no --repo; endpoint path + --hostname pin the target)
gh api "repos/{owner}/{repo}/issues?state=open&per_page=50"
gh api "repos/{owner}/{repo}/milestones?state=open"
```

## Merge Request / PR Template

Keep MR/PR bodies short — at most 10 lines. If the repo has its own MR/PR template, read it first (see Template-First Enforcement).

```markdown
## Change (before → after)
<smallest diff, tree, or 1–3 line before/after showing what changed>

## Reversibility
<two-way (revert commit) | one-way (<why, blast radius>)>

## Checked
- `<command>` → <before / after result or evidence>
```

## Issue Templates

### Bug Template
```
## Description
What happens vs. what should happen.

## Steps to Reproduce
1.
2.

## Root Cause (if known)

## Acceptance Criteria
- [ ]
```

### Feature Template
```
## Goal
What should be achieved and why.

## Tasks
- [ ]

## Acceptance Criteria
- [ ]

## Session Type
[housekeeping|feature|deep]
```

### Carryover Template (from /close)
```
## [Carryover] Original Task Description

### What was completed
- [completed items]

### What remains
- [ ] [remaining task 1]
- [ ] [remaining task 2]

### Context for next session
[relevant context, file paths, decisions made]

### Revisit-Trigger
[concrete, checkable condition that reopens this — never "later"/"low prio"/"TBD"]

### Open Questions
_(optional — include only when unanswered questions remain in STATE.md `## Open Questions`; omit otherwise)_
- [ ] [unanswered question 1] (source: W<N>/<agent>, prio: high|medium|low)

### Original Issue
Relates to #ORIGINAL_IID
```

`### Revisit-Trigger` is mandatory for `/close` carryovers. Machine-triaged SPIRAL/FAILED carryovers (`scripts/lib/spiral-carryover.mjs`) are a separate template without a trigger field.

### Discovery Finding

```markdown
## [Discovery] <finding title>

**Probe:** <probe_name>
**Severity:** <priority::critical|high|medium|low>
**Category:** <code|infra|ui|arch|session|audit|vault|feature>

### Finding
<description of the problem>

### Evidence
- **File:** `<file_path>` · **Line:** <line_number>
- **Code:**
  ```
  <matched_text with surrounding context>
  ```

### Impact
<why this matters — severity rationale>

### Recommended Fix
<concrete fix suggestion>

### Acceptance Criteria
- [ ] <specific, verifiable condition>
- [ ] Quality gates pass after fix
```

Labels: `type:discovery`, `priority::<level>`, `area:<inferred>`, `status:ready`

## Template-First Enforcement (PSA-005 + #519)

Under the `strict` hook profile (#1881; off in `standard`), `hooks/pre-bash-templates-first.mjs` blocks `gh|glab pr|mr|issue create|new` (exit 2) until the session reads a matching template configured in `.orchestrator/policy/templates-policy.json`:

- GitHub: `.github/pull_request_template.md` / `.github/ISSUE_TEMPLATE*`
- GitLab: `.gitlab/merge_request_templates/Default.md` / `.gitlab/issue_templates/*` <!-- path-check: example -->

**To satisfy or bypass:**
1. Read the matching template first, then rerun `create`.
2. Or run `/templates-ack [reason]` (`commands/templates-ack.md`), the only sanctioned writer of the session acknowledgement — never write it by hand.

If it still blocks after reading a matching template, file a bug against `hooks/pre-bash-templates-first.mjs` with the command, session ID, and template path.

- Helpers: `hooks/_lib/transcript-history.mjs` · sister hook: `hooks/pre-bash-destructive-guard.mjs`.
