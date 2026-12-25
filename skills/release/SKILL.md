---
name: release
description: Cut a release — the order the steps must run in, and the criteria that abort a release
user-invocable: true
disable-model-invocation: true
argument-hint: "[X.Y.Z]"
model: inherit
---
# Release

The user wants to cut a release of this package. Optional argument — the target version: **$ARGUMENTS**.

**The mechanism is `scripts/release.mjs`.** It exists, it is executable, and its pure half is unit-tested (`tests/scripts/release.test.mjs`). This skill carries only the two things the script cannot carry: the **order**, and the **criteria that stop a release**. Do not restate the script's internals here — `node scripts/release.mjs --help` and the file header are the reference.

## Invocation

`$ARGUMENTS` is optional and holds the target version `X.Y.Z`. When it is empty, resolve the target from `package.json` and the CHANGELOG before step 2.

The flags this repo's release path uses — the operator-facing entry points, in the order they run:

- `node scripts/release.mjs --set-version X.Y.Z` — rewrite every version surface and sync `package-lock.json`.
- `node scripts/snapshot-probe.mjs --host <alias> --json` (or `--local`) — under `mirror: curated`, run what GitHub runs on the tree GitHub gets (the release commit's export) before anything is pushed; `--check` requires its receipt.
- `node scripts/release.mjs --check --json` — the preflight gate; every row must be green.
- `node scripts/release.mjs --publish` — route B (ADR-0018), the default since 2026-12-14 (#1923); `--trusted` is a no-op alias, refused beside `--stage` or `--direct`. The tag push starts the GitHub mirror’s trusted-publishing workflow in the `npm-publish` environment, which has no required reviewer. After confirming the npm receipt, the script checks the GitHub release, live site and **Verify public npm install** job. It polls the job for up to 25 minutes, retrying transient `gh` errors. Exit 0 requires a passing install job and a complete tail. A failed job or an unfinished tail exits 1. Exit 3 means npm has published the version and only the install result is outstanding. Inspect the Actions URL and run `--resume-tail --target X.Y.Z` from the checkout holding the release proof. The resumed tail reads the job after the live-site check unless the proof records a pass. For `awaiting-workflow` (exit 1), inspect the tag’s Actions run before resuming. See `skills/npm-publish/SKILL.md` § Route B.
- `node scripts/release.mjs --publish --stage` — route C: `npm stage publish`, proof, stop; the owner approves on npmjs.com with 2FA, then `--resume-tail --target X.Y.Z` runs the tail. `--publish --direct` is the old one-run token route, which npm ends on 2027-01-01; start that one in the background, never under a `timeout` wrapper (step 9). Route detail: `skills/npm-publish/SKILL.md` § Route C.
- `release --check` lists open release follow-ups in the advisory row `release-followups` (label `area:release`, titles with "next release"/"nächsten Release"); `not measurable` there is not zero, and the row never fails the check.
- `release --check` also lists GitHub-mirror security advisories still in `triage`/`draft` past the 7 days `SECURITY.md` promises, in the advisory row `security-advisories` (ghsa id, severity, age); `overdue` is a reminder, never a blocker (a release shipping the fix must stay possible), and `not measurable` (gh missing, no access, timeout) is not `none`.

`--skip-ci` marks the CI row green without checking anything and is **refused by the script** when combined with `--publish`; it is an inspection aid for `--check`, never a release path.

## Why the order is written down

`3.18.0` has a git tag, a GitHub release and a CHANGELOG entry — and the npm registry never saw it; a checklist line is not a mechanism.

Verify it yourself before trusting the paragraph above:

```bash
npm view session-orchestrator versions --json          # read 2026-08-19: 3.16.0, 3.17.0, 3.19.0, 3.20.0 — no 3.18.0
git for-each-ref --format='%(refname:short) %(creatordate:short)' refs/tags
gh release list --repo Kanevry/session-orchestrator --limit 12
```

The same reading shows the other half: the GitHub releases for 3.15/3.18/3.19/3.20 were all created on 2026-08-19 within a three-second window — 5 to 31 days after their tags. Every step that lives only in prose gets skipped and backfilled later.

## The order

1. **Preconditions.** Working tree clean, on `main`, `origin/main` level with `HEAD`, and the GitHub mirror current. The mirror is checked because the site deploy hangs off `github`, not `origin`. What "current" means follows Session Config `mirror` (`--check` row `github-mirror-mode` names it): under `mirror: github` (or unset), `github/main` equals `HEAD`; under `mirror: curated` (#1645), GitHub never receives `HEAD` — `github/main` is a squash snapshot whose `Source-Commit:` trailer must name `HEAD` (publish it with `/close` on `main`, session-end § 4.4). `docs/github-mirror-protection.md` § Releases under `mirror: curated`.
2. **Set the version.** `node scripts/release.mjs --set-version X.Y.Z` — rewrites every version surface, syncs `package-lock.json`, re-stamps the measured census on the site.
3. **Write the editorial half.** The dated `## [X.Y.Z] - YYYY-MM-DD` CHANGELOG entry, `[Unreleased]` folded, README highlights. The script does not write these; `--check` enforces them.
4. **Gate, commit.** Full quality gate, then commit. Do not push yet.
5. **Probe the export (under `mirror: curated`), before the push.** `node scripts/snapshot-probe.mjs --host <alias> --json` (or `--local`) — builds the curated tree of `HEAD` (the release commit) and runs on it what GitHub's `test` job runs. The question it answers: does what GitHub runs pass on what GitHub gets? Since the slim mirror (#1594) the policy carries an `include` list, GitHub gets no `tests/`, vitest or eslint config, and its `test` job runs `npm run test:mirror` (`scripts/ci/plugin-smoke.mjs`: manifests, syntax, runtime dependencies, SessionStart). The probe's `test` step runs the same smoke, in about a minute; validate-plugin is not a default step there, because it reads files the mirror does not carry. The full suite runs on GitLab (step 7). The probe needs no remote and no pushed commit. Run it here, not after the push: 5.13.0 found three blockers only after its first curated push (#1712), when the release commit was already on `main`, and the fixes took two more MRs (!223, !224). A red probe here is fixed before anything leaves this machine.
   - **Host:** `--host <alias>` runs `npm ci` and the smoke on that offload host, in a checkout of exactly the snapshot commit; this checkout writes the receipt, with `route: remote:<alias>` and the offload job name at the `test` step (#2448). `--local` runs the smoke here. Under a policy without an `include` list (the pre-#1594 mirror) `--host` runs the pre-push router's full gate instead. A missing measurement is neither red nor green: host unknown or not ready, admission or sync refused, `npm ci` failed, timeout or no proof of the run exit 2 and write no receipt. Exit 3 means the smoke ran on the snapshot and failed.
   - **Exporter version:** an allow-list policy (version 2) needs export code at or after commit 482cd32a. An older plugin root refuses it with a policy-version error and publishes nothing; run the export (and `/close`) with `PLUGIN_ROOT` set to a checkout at or after that commit, or install a plugin release that contains it.
   - **Receipt:** only a run with the citation step (`excluded-citations`: the export's own check for public files citing excluded paths) and a suite step writes one, at `.orchestrator/tmp/snapshot-probe/<tree>.json`. It is keyed by the snapshot **tree** plus a hash of the excluded paths: a commit that only edits excluded files keeps it valid, but adding, removing or renaming an excluded file, or any change to a public file or the export policy, invalidates it. `--check` row `snapshot-probe` reads it and never runs the probe itself.
   - **Directory preflight:** `node scripts/directory-preflight.mjs` measures the same curated tree against the mechanical rules of the Claude plugin directory scan (file count, text files over 256 KiB, binaries, an MCP server declared in `.mcp.json` and inline, line-ending rules without `eol=lf`, a lockfile beside `package.json`). Modes: `--mode off`, `warn` (default, report only, exit 0), `strict` (exit 3 on a blocking finding; holds stay a report because a reviewer decides them). It leaves the index and the working tree untouched and removes nothing. Nothing calls it automatically.
6. **Push** to **both** remotes — under `mirror: curated` the second "push" is the curated snapshot from `/close`, never a plain push of `main` (session-end § 4.4 refuses it).
   - **Lift the push block of `github` for this push, if one is set.** A checkout may carry a blocking `remote.github.pushurl` (#1631); it holds for every worktree of the clone, and while it is lifted nothing stops a hand-typed push. No script or hook lifts or restores it. While it is set, the snapshot export, the `--check` row `github-push-url` and the publish tail refuse. Lifting and restoring are manual steps of the operator who runs the release, in two short windows:
     1. Read `git config --get remote.github.pushurl` and write the value down; a shell variable is gone in the next shell. No output means there is no block and nothing to restore.
     2. First window, this step: `git config --unset remote.github.pushurl`, push the snapshot, then set the value back at once with `git config remote.github.pushurl <saved value>`.
     3. Second window, from just before step 8 until step 9 has ended: lift it the same way and set it back at once, also after a stop or a failure. `--resume-tail` and the hand path in § Tail interrupted need their own window when they still push to `github`.
   - **Read the directory scan back.** The Claude plugin directory scans each mirror commit on its own, about every 6 hours. Open the submission at `claude.ai/directory/manage` (signed-in publisher account), then its Versions tab and the new GitHub commit, and record the fetch line, the policy result and the codes of blocking rules in the tracking issue. Nothing notifies the publisher of a failed scan.
7. **CI green — on the commit that will be published, on BOTH platforms.** Not on its predecessor: a green pipeline from before step 4's commit is evidence about a different tree. And not on GitLab alone — `--check` carries two CI rows, `ci-green-on-head` (GitLab, via `origin`) and `ci-green-on-head-github` (the mirror). The GitLab pipeline is Linux-only and carries the full suite; the **macOS** matrix leg exists solely in `.github/workflows/test.yml`, i.e. on the operator's own platform, and since #1594 runs the mirror smoke there, not the suite. The github row self-disables (`skipped — no github remote`) in a checkout without a mirror, and fails on `unknown`/`degraded` exactly like the GitLab one — "could not read the mirror" is not "the mirror is green".
8. **Preflight.** `node scripts/release.mjs --check --json` — every row green. Run this after the release commit is pushed and its CI succeeds: the preflight requires a clean working tree, HEAD parity on both remotes (on GitHub under `mirror: curated`: the snapshot's `Source-Commit` trailer, row `head-pushed-github`) and green CI on that commit (on GitHub under `mirror: curated`: on the snapshot). It derives its target from `package.json`, so checking the pre-bump version instead produces registry- and tag-collision failures.
9. **Publish.** `node scripts/release.mjs --publish` — **start it in the background and do not wrap it in `timeout`.** No fixed number of seconds is enough: each `git push` of the tail re-runs the husky pre-push full gate (up to ~8 min per push under load), plus up to 120 s of live-site polling. The script sets no spawn timeout on purpose (a kill mid-`npm publish` or mid-push is the very failure the receipt boundary exists to avoid). For 5.13.0 a `timeout 580` killed the tail after the receipt: npm had the version, the tag was local only, no GitHub release (#1753).

   Once the receipt is target-confirmed the script prints `publish tail running for … (npm accepted it)`, defers SIGTERM, SIGINT and SIGHUP, and starts every further child in its own process group. GNU `timeout` signals the whole group, so without that a handler alone kept node alive while the `git push` child still died (measured 2026-10-24). Exit 124 from a `timeout` wrapper says nothing about the tail; read the outcome lines instead. Deferred signals are listed there as `deferred <SIGNAL> at <iso>; the tail ran to its end`. `kill -KILL <pid>` and `timeout -k` still kill it, and the tail then stops wherever it is (see § Tail interrupted). Claude Code 2.1.310 does not signal a Bash command at its tool timeout; it moves the command to the background (measured 2026-10-24).

   The target-confirmed npm receipt is the irreversible boundary. Before that receipt, any failure aborts normally. After it, never rerun `--publish`: the script writes the publish proof `.orchestrator/runtime/release-<target>.json` (checked archive sha256 + sha512 integrity, receipt time, commit, tag), and a registry availability timeout/query/wait failure is reconciliation while the script still tags, pushes `main` + tag to both remotes (under `mirror: curated`: `main` + tag to `origin`, the verified snapshot + a tag on that snapshot to `github`), handles the GitHub release, and polls the live site. If tag/push fails after the receipt, the dependent GitHub-release and site steps are skipped and the script returns structured reconciliation guidance instead. Add the GitHub release for the new tag (`gh release create`) as part of this step, not "later" — "later" is what produced the three-second backfill above.

   **Route B moves the boundary.** Under the default `--publish` (route B) the tag is pushed BEFORE npm has the version; the receipt is read afterwards from the registry (trusted-publisher marker, provenance, per-file content comparison). A failed run or a `mismatch` is fixed forward with a new patch version, never by re-tagging.

Steps 2–9 are one continuous act. A release left parked between step 6 and step 9 is exactly the `3.18.0` state: every surface says released, the registry disagrees.

## Abort criteria

**Before a target-confirmed npm publish receipt:** stop and report. Do not work around, do not "fix it after the publish" — an npm publish is not revocable.

| Signal | Why it stops the release |
|---|---|
| Any red row in `--check` | The preflight is the gate. A red row is a fact about this tree, not a formality. |
| `github/main` behind `origin/main` or `HEAD` (under `mirror: curated`: its `Source-Commit` trailer is not `HEAD`, or it carries none) | The mirror carries the site deploy and the GitHub release. Publishing over a lagging mirror is how the site falls a release behind. |
| `github-push-url` red: the push URL of `github` differs from its fetch URL (`pushurl`/`pushInsteadOf`, e.g. the #1631 push lock) | Every github check reads the fetch URL; the push would go elsewhere. The publish tail refuses it too, but on the token routes (`--stage`, `--direct`) only after npm publish — unrecoverable then. Step 6 says how the block is lifted and restored. |
| `snapshot-probe` red: no receipt for `HEAD`'s export tree, a red step, no suite step (`test`/`remote-gate`), no citation step, or a receipt for a different set of excluded paths | The exported tree differs from the private one; only running GitHub's checks on it proves the public mirror is green. A validate-plugin-only receipt ran no test. A public file citing an excluded path fails the real export inside the push window (5.21.0). The fix: `node scripts/snapshot-probe.mjs --host <alias> --json` or `--local` (the `test` step runs the mirror smoke under the slim policy). |
| `npm whoami` returns nothing or non-zero | The token is dead or absent. Publishing proceeds far enough to fail loudly *after* surfaces are committed. |
| `npm-token-publish` red: the token in use lacks write, scope or has expired — or, under `--direct`, lacks Bypass-2FA (read from `npm token list`) | `whoami` was green for 5.13.0 and publish still died with EOTP. Under the staged route (`--stage`, ADR-0018 C) the bypass flag is not needed; the default route B uses no token. See `skills/npm-publish/SKILL.md` § Token requirements and § Route C. |
| CI not green on the exact commit being published (`ci-green-on-head`) | Green-on-the-previous-commit is the silent-regression class this repo exists to catch. |
| GitHub mirror CI not green (`ci-green-on-head-github`) | The GitLab pipeline is Linux-only; the macOS matrix leg runs only on the mirror, and macOS is the operator's own platform. An `unknown`/`degraded` reading stops the release too — it means the mirror was never read. Only a checkout with no `github` remote passes this row, as `skipped`. |
| `--skip-ci` together with `--publish` | **Refused by the script** (`validateFlags`), not merely discouraged. `--skip-ci` marks the CI row green without checking anything; a green tick that verified nothing must never authorise an irreversible publish. It is an inspection aid for `--check`, never a release path. |
| Working tree dirty, or not on `main` | The published tarball would not correspond to any pushed commit. |

## After

`--publish` reports either **Release complete** or **Post-publish reconciliation required**. The latter means npm accepted the target release but registry propagation, tag/push, GitHub-release handling, or the live-site check still needs repair; a tag/push failure explicitly skips its dependent GitHub-release and site steps. **Do not rerun `--publish`**: reconcile the listed state directly, because a second publish cannot replace the immutable version. For staged or direct publication, check the registry with `node scripts/release.mjs --reconcile --target X.Y.Z [--json]` — read-only (no publish, tag, push or repo pack), bounded and resumable: it reports `installable` (exit 0) only when the exact version is served as `latest` with the proof's integrity AND a consumer download hashes to it, or `superseded` (exit 0: same checks pass, but `latest` already points at a later release); otherwise `pending` (rerun later), `failed` (integrity mismatch) or `proof-missing` (exit 1 — success is never inferred from `latest`). See `skills/npm-publish/SKILL.md` § Failure-mode table for why an accepted upload can stay unavailable. Exit `1` means a preflight/check failure or post-publish reconciliation is required; exit `2` remains a system/usage failure before the receipt.

The public documentation MCP has a separate corpus. After publication, optionally run `node scripts/release.mjs --verify-docs-mcp --target X.Y.Z [--json]` with the published version. Report freshness only on exit 0. Exit 1 means a mismatch or incomplete evidence. Never rerun `--publish` for a documentation mismatch.

After a complete release, `--publish` prints the remaining manual items (token rotation, async gallery indexing). Rotate the npm token — write tokens are short-lived by policy, and a token that transited a log or a chat is burned.

Codex homes do not follow a release by themselves. In every `CODEX_HOME` that should run the new version, refresh the plugin (rerun the installer, or the refresh steps for the short remote form) and approve `/hooks` there. The new files no longer match the approval of the previous version, and until then the hooks in that home do not run. Then check that the approval landed in that home: [docs/codex-setup.md](../../docs/codex-setup.md#hook-trust-after-every-update-in-every-codex-home).

## Tail interrupted

The tail after the receipt was killed (SIGKILL, `timeout -k`, a host crash) and `--publish` printed no outcome, or it ended with a `tag-and-push` reconciliation item. **Never rerun `--publish`.** Finish it with one command:

```
node scripts/release.mjs --resume-tail --target X.Y.Z
```

For trusted publication, `--resume-tail` can finish missing tag pushes to start the workflow. Once it confirms the trusted receipt, it handles the GitHub release and checks the live site, then polls the install job unless the proof already records a pass. The proof’s `installCheck` stores `state`, `url`, the observation time `at`, and any available `conclusion` or `reason`. Trusted `--reconcile` uses the recorded pass or checks the job once after verifying the receipt. It exits 0 only for a confirmed receipt with a passing install job, 1 for a failed job and 3 when the job was not measured (`installState` in `--json`: `passed`, `failed`, `not-measured`); the version stays `published` in all three.

For staged or direct publication, `--resume-tail` reads `commit` from `.orchestrator/runtime/release-X.Y.Z.json` (the HEAD at the receipt). Before it creates or pushes anything it runs `--reconcile`: a registry that serves different bytes than the proof records ends the run as `RESUME REFUSED`, and a registry that does not serve the version yet ends it as `RECONCILIATION` with nothing tagged (run it again later). Then it refuses unless that commit is contained in origin `main`. It creates the annotated tag on it if missing, pushes the tag to `origin` and, by mirror mode, to `github` (`curated`: onto github `main` when its `Source-Commit:` trailer names that commit), one push per remote. Then it runs the GitHub release and the live-site check. A tag that already exists is skipped, but only at the recorded commit (`curated`: only when the github tag's snapshot carries `Source-Commit:` of that commit); a tag at any other commit, local or remote, ends the run as `RESUME REFUSED` and nothing after it changes. A second run changes nothing. It never publishes and never pushes `main`, because the preflight already proved `main` on both remotes. Exit 0 means the tail is complete. Exit 1 with `RECONCILIATION` means a step failed (run it again); with `RESUME REFUSED` it means a person has to look.

Each push, fetch and `ls-remote` of a tail, in `--publish` and in `--resume-tail`, runs in its own process group with a 900 s deadline (`TAIL_CHILD_TIMEOUT_MS`; the pre-push gate takes ~2.5 min per remote). Its PID, which is also its process group, goes to stderr as `tail child pid <pid> (process group <pid>)`. At the deadline the group gets SIGTERM, then SIGKILL 10 s later while any process of the group is still alive (even after the push itself exited), and the push ends as a `timed out` reconciliation item. If the group still lives 5 s after SIGKILL, the item ends with `still alive after SIGKILL: process group <pid>`; list its processes with `ps -ax -o pid,pgid,command | awk '$2 == <pid>'`. To stop a push earlier: `kill -TERM -<pid>`. One exception: the `ls-remote` of the anchor check in `--publish` has no deadline.

Fallback, if `--resume-tail` refuses or the proof has no `commit`: catch up by hand in the order the script runs.

1. **Tag.** Read `commit` from `.orchestrator/runtime/release-X.Y.Z.json`. If `git tag -l vX.Y.Z` is empty, create the annotated tag on that commit (`git tag -a vX.Y.Z <commit> -m vX.Y.Z`). Push it to `origin` on its own (`git push origin vX.Y.Z`): the pre-push gate blocks one push that carries refs on more than one commit (#1787).
2. **GitHub.** Under `mirror: github` push `main`, then the tag, in two pushes. Under `mirror: curated` push a lightweight tag on the snapshot whose `Source-Commit:` trailer names that commit: `git push github <snapshot-sha>:refs/tags/vX.Y.Z`. Check its tree first, because the trailer alone can be copied and this push starts the npm publish: `git rev-parse <snapshot-sha>^{tree}` must name a green receipt `.orchestrator/tmp/snapshot-probe/<tree>.json` from step 5 of § The order. For a trusted publication whose proof has `handedOff.commit: null`, first write the full `<snapshot-sha>` there (under `mirror: github` the release commit); otherwise step 5 below ends in `proof-incomplete`. If the GitHub tag already exists, do not push it again: run the same trailer and tree check on the commit it points at and write that commit.
3. **GitHub release.** `gh release create vX.Y.Z --repo Kanevry/session-orchestrator --verify-tag --title vX.Y.Z --notes-file <the X.Y.Z CHANGELOG section>`. Check first with `gh release view vX.Y.Z --repo Kanevry/session-orchestrator`; the script's own step is idempotent and so is this check.
4. **Live site.** `https://session-orchestrator.com/llms.txt` must carry `Version: X.Y.Z` once the deploy is done.
5. **Registry and install check.** Run `node scripts/release.mjs --reconcile --target X.Y.Z`. For trusted publication, require a confirmed receipt and a passing install job. For a staged or direct release, require `installable` or `superseded`.

## See Also

- `scripts/release.mjs` — the mechanism; `SURFACES` and `LEAKAGE_PATTERNS` are the single sources of truth for version surfaces and the tarball leak classes.
- `skills/npm-publish/SKILL.md` — the human decisions: which version, what a leak means, when to abort instead of repair.
- `docs/distribution/npm-publish-checklist.md` — operator runbook and post-publish verification.
