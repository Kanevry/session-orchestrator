---
name: npm-publish
user-invocable: false
model: sonnet
description: Use when publishing this package to npm — a version release (npm publish), verifying the registry/pi.dev listing, or diagnosing npm auth failures (E403 2FA/token errors). Default route B (trusted publishing from the GitHub mirror, no npm token), `--stage` route C (write token in .env.local via a temp userconfig, owner approves on npmjs.com; Bypass-2FA only for the `--direct` route, which ends 2027-01-01), the leakage gate before every publish, post-publish verification and marker/badge upkeep. Trigger on "publish to npm", "npm release", "E403 publish error".
---

# npm-publish — token auth, and the calls the script cannot make

> **The release itself is `/release` → `scripts/release.mjs`.** That script mechanizes the whole sequence: version surfaces, CHANGELOG gate, drift sweep, tag/registry collision, CI, leakage gate, publish, the target-confirmed npm receipt boundary, tag-after-receipt, push to both remotes (under `mirror: curated` the GitHub side gets the verified export snapshot as main and the tag on that snapshot, never the release commit — `docs/github-mirror-protection.md` § Releases under `mirror: curated`), GitHub-release handling, and live-site poll. This skill does not restate it.
>
> What lives here is the half a script cannot own: the **token setup**, the **auth failure diagnosis**, and the **judgement calls** — which version, what a leak means, when to abort rather than repair.

## Why this skill exists

npm requires 2FA **or** a granular access token with "Bypass 2FA" for every direct publish (policy active since 2025; legacy tokens were removed Nov 2025 — only granular tokens exist). The default `--publish` is route B (§ Route B) and needs no npm token at all. The staged route (`--publish --stage`, § Route C): its token needs write permission and the package scope, not Bypass-2FA, and the owner approves with 2FA on npmjs.com. The rest of this section and the next apply to the `--direct` route. The failure mode is confusing: `npm publish` fails with **E403 and NO OTP prompt** when the account either has no 2FA enrolled or the supplied token lacks the bypass flag. Three dead ends verified empirically: plain `npm publish` (E403), `--auth-type=web` (no web flow exists for publish), PTY-forced publish (same E403). The ONLY non-interactive direct path is a correctly-configured granular token.

## Token requirements (`--direct` route; all four mandatory there)

The staged route (`--stage`, § Route C) needs items 1, 2 and 4; it does not need Bypass-2FA (item 3).

Create at https://www.npmjs.com/settings/<user>/tokens → Generate New Token → **Granular Access Token**:

1. **Permissions: Read and write** (Packages and scopes).
2. **Packages: "All packages"** for a FIRST publish (the package does not exist yet, so per-package selection cannot include it). After the first publish, re-create scoped to the single package — least privilege.
3. **"Bypass two-factor authentication (2FA)" enabled** — this is the checkbox whose absence produces the E403-without-prompt. npm shows a red security warning here and recommends Trusted Publishing for CI/CD; for interactive operator-assisted releases the short-lived bypass token is acceptable.
4. **Short expiration** — write tokens default to 7 days (90 max). Take the default.

## Auth resolution order

1. `NPM_TOKEN` in `.env.local` at the repo root (gitignored — verify with `git check-ignore .env.local` before writing; also confirm no `.env` pattern in the `files` whitelist of package.json). `scripts/release.mjs` refuses to read the token if that ignore check fails.
2. Interactive fallback: operator runs `npm publish --access public` in a real terminal (only works when account 2FA is enrolled — OTP prompt appears).

`release --check` verifies the token before any publish: `npm-token-live` (`npm whoami`) proves it authenticates, `npm-token-publish` reads `npm token list --json`, finds the token in use by its abbreviated `npm_xxxx...xxxx` form, and goes red when it lacks `bypass_2fa`, write `permissions`, a matching `scopes` entry, or has passed `expiry`/been `revoked` — the 5.13.0 EOTP case, where `whoami` was green. `npm token list` works with a granular token; `npm profile get` does not (npm 11.19.1, 2026-10-21).

**Never** put the token in the tracked `.npmrc` (it holds `ignore-scripts=true` per SEC-020 and is committed), never persist it into `~/.npmrc`, never echo it into logs.

## The three judgement calls

The script gates mechanics. These three are yours, and it will not make them for you.

**1. Which version is the right one.** Semver per `.claude/rules/development.md` § Package Lifecycle & Versioning: patch = fixes/docs/internal refactor; minor = additive and backwards-compatible; major = removed or renamed exports, or changed runtime behaviour — and a major never merges without a migration guide and a `BREAKING CHANGE:` footer. The script validates the *shape* `X.Y.Z` and nothing about whether the number matches the diff. Read the CHANGELOG entry you just wrote and ask whether a consumer pinning `^` would be broken by it; if yes, the bump is a major regardless of how small the diff looks. The one exception is in the rule: only an optional outside connection got a stricter default.

**2. What a leak means when one is found.** A hit from the leakage gate is not a pattern to silence. Decide which of two it is: a real leak (fix `package.json` `files`, re-pack, re-check) or genuine over-matching (fix `LEAKAGE_PATTERNS` in `scripts/release.mjs` **with a test**). There is no third option, and neither is "publish anyway and clean it up in the next version" — an npm publish is not revocable, and unpublishing burns the version number permanently. Operator handling detail: `docs/distribution/npm-publish-checklist.md` § 3.

**3. When to abort instead of repair.** Abort — do not patch forward — when the failure is upstream of the target-confirmed npm receipt: a red preflight row, a lagging `github` mirror (under `mirror: curated`: github/main is not yet the snapshot of the release commit — run `/close` first), CI not green on the exact commit **on either platform** (`--check` carries both `ci-green-on-head` for GitLab and `ci-green-on-head-github` for the mirror, whose macOS matrix leg has no GitLab equivalent), a dead token, or a publish that did not issue the target receipt. These are cheap to fix and re-run from the top. Repair-in-place is only appropriate *after* that receipt, where the version is already immutable: registry availability (`--reconcile`), a missing GitHub release, or a lagging site deploy can be reconciled because npm already has the correct artifact. When `--publish` reports **Post-publish reconciliation required**, **do not rerun `--publish`**; repair the listed state directly. `skills/release/SKILL.md` § Abort criteria is the operative list.

## Failure-mode table

The E403/EOTP rows describe the `--direct` route; the staged route (`--stage`) does not need Bypass-2FA, and the default route B uses no token.

| Symptom | Cause | Fix |
|---|---|---|
| `E403 ... Two-factor authentication or granular access token with bypass 2fa enabled is required` — no OTP prompt | Account has no 2FA enrolled AND token (if any) lacks Bypass-2FA | Create granular token with all four requirements above, or enroll 2FA |
| Same E403 despite a fresh token | Token created without the Bypass-2FA checkbox, or Read-only, or package-scoped on a first publish | Re-create: RW + All packages + Bypass-2FA |
| `EOTP` from `npm publish` while `npm whoami` is green | Granular token without Bypass-2FA (5.13.0) | Re-create with Bypass-2FA; `release --check` row `npm-token-publish` now catches it before the publish |
| `npm whoami` silent or non-zero | Token expired, or `.env.local` missing | Re-create the token; do not proceed — the preflight fails this row on purpose |
| `E404` on `npm view <pkg>@<target>` after a target-confirmed publish receipt (npm answered HTTP 202) | The upload is **accepted, not yet available**. npm scans every new publish before it becomes installable: "typically around five minutes", "up to 15 minutes or more" at peak or depending on content/size, no service guarantee; the outcome may be published, **held for manual review**, or **blocked** (GitHub changelog 2026-07-28, read 2026-10-08, npm CLI 11.19.0). 5.10.0 stayed 404 for more than 25 minutes. A 404 alone does **not** tell you which of these applies — the package token cannot see the scan state | Let the script finish its tag/push/GitHub/site tail, then run `node scripts/release.mjs --reconcile --target <target>` (read-only, resumable; exit 0 only once installable). While still `pending`, check the owner-visible side: npm says a blocked package's publisher "may receive a notification with the option to appeal" — look at the npm account notifications/e-mail of the publishing account and the package page on npmjs.com. Do **not** rerun `--publish` and do not declare it blocked from the 404 |
| `ENEEDAUTH` | No login/token at all | Token flow above, or `npm login` |
| OTP prompt appears but flow is non-interactive (`!`-prefix, script) | No TTY for the prompt | Use the token flow, or a real terminal |

## January 2027: the token route ends (#1906)

npm stops accepting a direct publish with a granular access token that bypasses 2FA in **January 2027** (banner on npmjs.com and on the token page, read 2026-11-01). The Bypass-2FA token route above (`--direct`: `NPM_TOKEN` in `.env.local`, the temp userconfig, `npm-token-publish` checking `bypass_2fa`) is that route. A token that is still valid on paper stops working on that date, not at its own expiry.

Three ways forward:

1. **Trusted Publishing (OIDC) from the GitHub mirror** — recommended. npm trusts the identity GitHub Actions issues to a named repository and workflow, so no npm token is stored anywhere. npm supports GitHub Actions, GitLab.com shared runners and CircleCI; our self-hosted GitLab is not supported (research 2026-11-01), so the publish has to run on the public mirror (`mirror: curated`). The workflow `.github/workflows/publish.yml` is armed on a pushed `v*` tag (job `guard`, then job `publish` gated by the GitHub environment `npm-publish`), and `node scripts/release.mjs --publish` hands the publish to it and verifies the result on the registry (§ Route B). Route B is the default of `--publish` since 2026-12-14 (#1923); the classic token route ends 2027-01-01. Two guards in the workflow must stay (SEC-020): the `guard` job fails unless the ref is a tag whose name equals `v` + the `package.json` version, and `npm audit signatures` runs before `npm publish`.
2. **Staged publishing** — a token with "Read and write (stage only)" uploads the version, and the owner approves it under "Staged Packages" on npmjs.com for every release. Works from here without the mirror; good as a bridge while option 1 is built.
3. **Interactive 2FA** — the operator runs `npm publish` in a terminal and types the OTP. No autonomous release any more.

`release --check` reports the configured route in the row `publish-route`: `token` when `.env.local` has an `NPM_TOKEN=` line (presence only, the value is never read into output), `trusted-publishing` when `publish.yml` exists and either grants `id-token: write` or `package.json` sets `publishConfig.provenance`, and `none` otherwise. A present token wins in the `--stage` and `--direct` modes, because those still publish with it. Under the default `--publish` (route B) the row judges the trusted route instead: green only when the workflow is armed and the mirror mode is known and not `none`; the trusted-publisher evidence is named in the detail but never decides. The `token` row is green until 2026-12-31 with the sunset in its detail and red from 2027-01-01 with "switch to trusted publishing (#1906)"; `none` is always red. `SO_RELEASE_NOW=<ISO date>` replaces the clock for a rehearsal.

**Decided (owner, queue #7906, 2026-11-02; ADR-0018 Accepted):** option 2 (staged publishing) is in force now as the bridge, option 1 (Trusted Publishing from the mirror) is due by 2026-12-15 with one rehearsed release. Option 3 stays rejected.

## Route C: staged publish, owner approval (`--publish --stage`)

Until 2026-12-14 this was the default of `--publish`; since #1923 it is the explicit switch `--stage`. `node scripts/release.mjs --publish --stage` runs every preflight row as before, then `npm stage publish <checked archive> --ignore-scripts --access public` through the temp userconfig, proves the staged version (the `+ session-orchestrator@X.Y.Z` line, or `npm stage list session-orchestrator --json` naming the version), writes `.orchestrator/runtime/release-X.Y.Z.json` with `staged: {at, stageId}`, prints the next steps and exits 0. Nothing is tagged or pushed. The token needs write permission and the package scope; **the Bypass-2FA flag is no longer required** (`npm-token-publish` reports `stage-capable`), and the `publish-route` row stays green after January 2027 for this route.

The session that ran `--publish --stage` then:

1. Files the approval as an owner action, text from the script output (`queue:<id>` into the release issue):

   ```
   owner-queue add --repo session-orchestrator --class owner-handlung --owner-only 2fa --ref 'session-orchestrator#<release-issue>' \
     --title 'Release X.Y.Z: staged version on npmjs.com approve (Staged packages, 2FA)' \
     --options 'Approve on npmjs.com|Reject (npm stage reject, 2FA)' --recommendation 'Approve on npmjs.com'
   ```

   The owner approves under "Staged packages" on npmjs.com (or `npm stage approve <stage-id>` in a real terminal; both prompt for 2FA). A rejected stage frees nothing: the version number stays used, the next release takes the next patch number.
2. After the click: `node scripts/release.mjs --resume-tail --target X.Y.Z`. It runs `--reconcile` first and refuses while the registry does not serve the proof's integrity (`pending` → run it again later), then tags the recorded commit, pushes the tags, creates the GitHub release and polls the site — exactly the tail of the direct route. **Run it after the approval, not before:** `--reconcile` polls the registry 20 times, 60 s apart, so a `--resume-tail` started before the click waits about 20 minutes and then ends with `RECONCILIATION` and nothing tagged. Never rerun `--publish` for that version; the preflight row `staged-proof-absent` turns red as long as the proof carries a `staged` block.

An exit 0 of `npm stage publish` that matches neither receipt signal still writes the proof, with `staged.confirmed: false` and the reason, and ends with exit 2: the version may be staged although the script could not prove it. Check `npm stage list session-orchestrator`; if the version is there, let the owner approve it and run `--resume-tail` (the registry check inside it is the real gate). A non-zero exit staged nothing and writes no proof; `--publish --stage` can be rerun.
3. Rotate the token as before (§ Post-publish).

`--publish --direct` keeps the pre-2027 route (direct `npm publish` with a Bypass-2FA token, tail in one run) for the time npm still accepts it; npm ends the classic token route on 2027-01-01 and its `publish-route` row turns red that day. The switch stays until then and is removed afterwards (#1923). **While the token in `.env.local` carries Bypass-2FA, `--direct` publishes with no owner step at all.** "Never unattended" (the owner's decision #7906) therefore holds only once the token is replaced by one without the bypass flag (write, scoped to the package); that swap is an owner action with a security key, filed as queue:8022. Until then `--direct` is the emergency route, not a routine one.

Ceilings, to be measured on the first real staged release: the stdout of `npm stage publish` and the JSON of `npm stage list` are documented as commands, not as shapes (npm 11.19.1, read 2026-11-02). The receipt therefore accepts either the `+ pkg@version` line (parity with `npm publish`) or any list object whose `version` equals the target; an exit 0 with neither is reported as "inspect `npm stage list`", never as success. Whether `npm stage publish` takes a tarball path like `npm publish` does is the second unmeasured point; if it refuses, nothing is staged and the preflight state is unchanged.

## Route B: trusted publishing from the GitHub mirror (the default, #1906, #1923)

`node scripts/release.mjs --publish` hands the publish to `.github/workflows/publish.yml` on the public mirror. It is the default since 2026-12-14 (#1923): 5.23.0 went out this way (GitHub Actions run 48876486867, jobs guard, publish and **Verify public npm install** green; `npm view session-orchestrator@5.23.0 dist.attestations` shows SLSA provenance). `--trusted` is still accepted as a no-op alias; `--stage` and `--direct` select the token routes and are refused together with it. The owner configured the npm Trusted Publisher on 2026-11-11 (ADR-0018).

**What the workflow does.** It runs on a pushed tag `v*` only; there is no manual dispatch. The script treats the workflow as armed only for a pure tag-push trigger: any other event, or a `push.branches`/`paths` key beside `tags`, counts as not armed. Job `guard` (no environment, so no review prompt) fails unless the tag equals `v` + the `package.json` version, then asks the registry for that version: HTTP 200 means the version is already on npm (a route C or `--direct` release whose tail pushed the tag afterwards) and the run ends without publishing; 404 starts the `publish` job; any other answer fails the run. Job `publish` is bound to the GitHub environment `npm-publish`, which admits only `v*` tags and runs without a required reviewer. Only this job has `id-token: write`, and every `uses:` in it must be pinned to a 40-hex commit SHA for the script to count the workflow as armed. It checks that npm is at least 11.5.1, runs `npm ci` and `npm audit signatures`, then `npm publish --provenance --access public`; a prerelease `X.Y.Z-<id>.N` gets `--tag <id>`, so `latest` never moves to it; only these two strict shapes publish (`<id>` lowercase, two or more characters, not `latest`, not range-shaped like `v1`/`vx`), and anything else (build metadata, npm loose forms such as `1.2.3beta.0`) fails the run before npm normalises the version. No npm token or secret exists anywhere in the workflow.

After publication, or when the version already exists, `install-check` waits up to fifteen minutes for the public registry to return the exact tagged version and for that version's tarball (`dist.tarball`) to answer HTTP 200, because the registry can serve the version metadata before the tarball is downloadable (#2212: in the measured case the tarball was still missing 6.5 minutes after the publish). It then installs that version in a fresh consumer directory and exercises the shipped Bash guard: a destructive test command must be denied, a harmless one must pass, and neither may report an internal error (the guard also denies when it crashes). The `pack-lifecycle` job in `.gitlab-ci.yml` runs the same check script on every merge request, against the shipped guard and a broken one (#2212).

**What the script does.** Preflight as usual, except the two npm token rows report `not used under route B (no npm token involved)`. No local `npm publish`. It writes the proof before the first push, tags, pushes `origin`, pushes the curated GitHub snapshot and the tag (the tag push on GitHub starts the workflow), then waits for the registry with a deadline (default 20 minutes; `SO_RELEASE_TRUSTED_WAIT_MS` overrides it with a positive integer in ms, anything else is an error). When the version appears it checks the trusted-publish receipt from public registry data (`scripts/lib/release-trusted.mjs`, no login): `_npmUser.trustedPublisher.id` is `github`, and the SLSA provenance names the repository `https://github.com/Kanevry/session-orchestrator`, the workflow `.github/workflows/publish.yml`, the ref `refs/tags/vX.Y.Z`, the snapshot commit the script pushed and a GitHub-hosted builder, and its subject sha512 equals `dist.integrity`; the downloaded tarball's sha512 must equal `dist.integrity` too (the fetcher refuses redirects and accepts only the exact tarball URL `.../session-orchestrator/-/session-orchestrator-X.Y.Z.tgz`). Content is compared per file (sha256 over the unpacked tarball), not by tarball checksum, because GitHub packs its own tarball. Receipt states: `pending` and `unreadable` keep waiting; `mismatch`, `content-mismatch` and `refused` (no expected commit recorded) are final; `confirmed` ends the wait. Then GitHub release and live site, as in the other routes.

After the trusted receipt is confirmed, the release command checks the tag’s **Verify public npm install** job. It polls for up to 25 minutes and retries transient `gh` errors within that window. The release proof at `.orchestrator/runtime/release-X.Y.Z.json` records the result in `installCheck`. Its fields are `state` (`passed`, `failed`, or `not-measured`), `url` and the observation time `at`, with `conclusion` or `reason` when available.

| Trusted publish or resumed tail | Exit | Next step |
|---|---|---|
| Tail complete, install job passed | 0 | Release complete. |
| Install job failed | 1 | Inspect the job conclusion at the Actions URL. |
| Another tail step is unfinished | 1 | Run `node scripts/release.mjs --resume-tail --target X.Y.Z` from the checkout that holds the proof. |
| Published, other tail steps complete, install job still unmeasured | 3 | Inspect the Actions URL and run `--resume-tail --target X.Y.Z` to wait for the result. A job that ended `cancelled` or `skipped` stays unmeasured until you re-run it on GitHub; do that first. |

On a trusted `--resume-tail`, the command checks the install job after the live-site step unless the proof already records `passed`. This also lets it finish releases whose older proofs lack `installCheck`. Trusted `--reconcile` verifies the receipt and uses the recorded pass or makes one fresh job check. A confirmed receipt yields `published`; the exit code follows the install job: 0 passed, 1 failed, 3 not measured (#2229). The output shows `installable yes` only for a passing install job. Without a confirmed receipt it shows `not measured` instead of `no`, except when the registry answered 404 (#2212); the exit code stays 1.

**The order differs from the other routes.** Under route B the tag is pushed BEFORE npm has the version (ADR-0018 accepts this). A failed run is fixed forward with a new patch version, never by re-tagging.

| Situation | What it means | What to do |
|---|---|---|
| Script ends `awaiting-workflow`, exit 1 | The trusted receipt was still unavailable at the deadline | Inspect the tag’s Actions run, then run `node scripts/release.mjs --resume-tail --target X.Y.Z`. Do not rerun `--publish` |
| Script ends `receipt-mismatch`, exit 1 (receipt state `mismatch`, `content-mismatch` or `refused`) | The registry serves something other than this tag, commit or content | Stop. Do not re-tag. Inspect the run and the version on npm; fix forward with a new patch version |
| Run fails at the npm check | The npm bundled with the runner's Node 24 is below 11.5.1 | Nothing was published. Fix the workflow, release a new patch version |
| Guard job fails | Tag and `package.json` version differ, or the registry answered neither 200 nor 404 | Nothing was published. Re-run the jobs once the cause is gone, or fix forward |
| Script ends `handoff-incomplete`, exit 1 | Tag or push failed, or `mirror: none` (no GitHub tag, so the workflow never runs) | Finish the pushes with `node scripts/release.mjs --resume-tail --target X.Y.Z`; nothing was published locally. When the proof has no `handedOff.commit` yet, the command resolves it: under `mirror: curated` github main, only if its `Source-Commit:` names the release commit and its tree is the export of that commit; under a plain mirror the release commit. If github main cannot be fetched, it ends `incomplete` with nothing pushed; run it again. Otherwise it refuses with nothing pushed; then follow `skills/release/SKILL.md` § Tail interrupted |
| Receipt `unreadable` | Registry data could not be read | Retry with `--reconcile` or `--resume-tail`; do not declare failure from this alone |

`--reconcile` and `--resume-tail` verify a trusted proof through the receipt, not through the tarball checksum; `--resume-tail` writes the confirmed receipt into the proof (`receiptAt`). Under `mirror: curated`, `--resume-tail` and `--reconcile` first check that the snapshot commit's `Source-Commit:` trailer names the release commit, before they push the GitHub tag or confirm a receipt. `--resume-tail` also refuses before any push when the `package.json` of the release commit (and, under curated, of the snapshot) does not carry version X.Y.Z. A pending receipt still pushes missing tags (the GitHub tag starts the workflow); the GitHub release and the site wait for a confirmed receipt. A plain `release --check` runs the route B preflight (like `--publish`) and its `publish-route` row adds the trusted-publisher evidence; `release --check --stage` checks the route C preflight with the token rows instead. The trusted-publisher evidence reads (verified by vX, not yet verified, or not measurable). It is evidence only, never a gate, because npm does not show the trusted-publisher configuration without a 2FA login.

Ceiling: the script does not verify the sigstore signature itself. It relies on TLS to `registry.npmjs.org`; consumers verify with `npm audit signatures`.

**Rehearsal without burning a release (#1906).** The first trusted publish confirms a new Trusted Publisher; npm drops one that stays unconfirmed (measured: about 47 h, queue:#9316). Rehearse with a prerelease, not with a real version:
1. **Precondition:** github main carries a `publish.yml` with the prerelease branch above (a tag push runs the workflow of the tagged commit; the old plain `npm publish` is refused by npm ≥ 11 for a prerelease). Check with `gh api 'repos/Kanevry/session-orchestrator/contents/.github/workflows/publish.yml?ref=main' --jq .content | base64 -d | grep -c 'dist_tag'`.
2. **Probe commit, on no branch:** in a scratch worktree detached at `github/main`, change only `version` in `package.json` and both version fields of `package-lock.json` to `X.Y.(Z+1)-probe.0`, commit.
3. **One tag push, lock lifted for it:** save `git config --get remote.github.pushurl`, `git config --unset remote.github.pushurl`, `git push github <sha>:refs/tags/vX.Y.(Z+1)-probe.0`, then set the saved value back at once. Push the tag alone: `.husky/pre-push` recognises such a version-only probe on a proven snapshot (`scripts/lib/mirror-probe.mjs`) and runs the mirror smoke gate, as for the snapshot; anything else on a `github` tag gets the full gate, which the slim tree fails.
4. The workflow publishes under dist-tag `probe` as soon as the tag passes the guard.
5. **Check:** `npm view session-orchestrator dist-tags` shows `latest` unchanged and `probe` on the new version; the registry document (not `npm view … _npmUser`, which is a display string) shows `_npmUser.trustedPublisher.id == "github"`: `curl -s https://registry.npmjs.org/session-orchestrator/<probe> | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d)._npmUser?.trustedPublisher?.id))'`.

`release.mjs` takes no part (it handles `X.Y.Z` only), so the provenance and content receipt of `scripts/lib/release-trusted.mjs` are not rehearsed; the first real route B release checks them. A failed probe costs a prerelease number, never a release.

Since 2026-12-14 route B is the default of `--publish` (#1923). Route B has carried real releases since 5.21.0.

**Open release follow-ups.** `release --check` carries an advisory row `release-followups`: open GitLab issues labelled `area:release` plus open issues whose title says "next release" or "nächsten Release" (case-insensitive), read with `glab issue list` (read-only, JSON, 20 s per query). It never fails `--check`. Three states: `N open — …`, `none open`, and `not measurable — …` (glab missing, unauthenticated, timed out or no GitLab remote); "not measurable" never means none.

## Advance the load worktree (#2338)

The plugin marketplace source should point at a **load worktree** instead of the main checkout. Every session on the host loads hooks and skills from that source, so pointing it at the main checkout means a `git switch` or a broken intermediate state there breaks or weakens guards host-wide.

- Configure the path host-locally: `owner.yaml` `paths.load-worktree`, or env `SO_LOAD_WORKTREE` (env wins). Never inside the repo, never under `.claude/worktrees/`. The marketplace source names this path.
- Layout (#2346): the path is a **pointer**, a symlink. Each release tag gets its own worktree next to it at `<path>.tags/<tag>`, detached at the tag. The new tree is built completely first (`git worktree add`, then `npm ci --ignore-scripts` there when its tag pins dependencies; hooks need `js-yaml`), and only then the pointer is switched in one rename. Each lookup through the pointer during a release resolves either the complete old tree or the complete new one; whether the harness resolves a session's plugin path once or per file is not measured. A build that fails leaves the pointer where it was; the same command again finishes it.
- Nothing is deleted. The previous tag worktree stays; the output prints `hint: … git worktree remove <path>` for it. Remove it by hand once no session uses it.
- Refused: a directory at the path (the layout before #2346: build the new pointer first with `--path <new path>`, point the marketplace source and `paths.load-worktree` (or `SO_LOAD_WORKTREE`) at it — otherwise the next release silently creates a fresh pointer at the old path while the marketplace source stays on an old tag — and only then remove the old directory with `git worktree remove <path>` — removing it first leaves the marketplace source pointing at nothing, and every session started in that window loads no hooks, the destructive guard included), a pointer into anything but `<path>.tags/`, a dirty or branch-bound tag worktree, an existing tag worktree with environment files (including ignored or nested files, even on the live tag or in a dry run, #2452), a live tree whose install is incomplete (`npm ci` there would delete `node_modules` under running sessions).
- `release.mjs` runs this after every tail that leaves the tag in place (`--direct`, route B, `--resume-tail`). It never fails the release: a refusal or any error prints one `WARN` with the manual command. Not configured → nothing happens.
- By hand: `node scripts/load-worktree.mjs --tag vX.Y.Z` (`--dry-run` shows the plan, `--json` one result line; exit 0 done, 1 refused or failed, 2 usage, 4 not configured).

## Post-publish — the human half

`--publish` attempts registry verification and polls the live site itself. A target-confirmed receipt plus a delayed registry result is a reconciliation outcome, not a failed publish or a retry instruction: the receipt is persisted as `.orchestrator/runtime/release-<target>.json`, and `--reconcile` resumes from it. The proof lives in the gitignored runtime dir of the checkout or worktree that ran `--publish`: run `--reconcile` from that same checkout, because any other checkout reports `proof-missing`. What still needs a person:

1. **Rotate/delete the token** at https://www.npmjs.com/settings/<user>/tokens. A token that ever transited a conversation, a screenshot, or any log is burned — rotate immediately.
2. **pi.dev gallery**: indexing is asynchronous — check https://pi.dev/packages later; do not block on it.
3. **Marker upkeep** on a first publish only (done in v3.16.0): README install matrix + npm badge, `site/index.html` install section, `docs/pi-setup.md` availability paragraph.
4. Update the release issue if the publish was part of tracked work.

## Security invariants

- `.env.local` is gitignored AND absent from the npm `files` whitelist — verify both before writing a token into it.
- Temp userconfig: `chmod 600`, deleted in a `finally` block immediately after publish.
- The leakage gate runs before EVERY publish, not only the first.
- npm's own recommendation for unattended CI/CD is **Trusted Publishing** (OIDC) — evaluate it if publishing ever moves into CI (ref: https://docs.npmjs.com/about-access-tokens).
