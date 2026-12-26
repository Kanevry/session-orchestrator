---
name: ux-grill
user-invocable: true
argument-hint: "[url | manifest-path]"
description: Use when a running web app's UX has to be audited reproducibly rather than by feel — a deterministic mechanical pass over routes and viewports (axe, target size, horizontal overflow, page title, scripted journeys) followed by a screenshot-grounded interrogation of the operator, journey by journey, with two persona lenses from the target repo's manifest. Triggered by "grill the UX", "roast the dashboard", "UX-Audit", "/ux-grill". Bootstraps its own manifest from a loopback URL on the first run, so it never requires a hand-written file to start.
model: inherit
---

# UX-Grill Skill

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Claude Code replaces this with the plugin's absolute path when it loads this file. Where it appears unreplaced — in a file this skill reads with the Read tool, or on Codex, Cursor or Pi — the plugin root is the directory that contains this skill's `skills/` folder (two levels above the folder of this SKILL.md). Write that absolute path literally into every command that starts a plugin script: the Bash tool has no plugin variable, and shell variables do not survive between tool calls.

> Two stages, hard boundary. **Stufe 1** measures — a Node pass over routes and requested journey states at each viewport that calls `agent-browser` and writes JSON, with no model in the loop. **Stufe 2** grills — the `/grill` loop applied to journeys, where every claim carries a screenshot path. Severity is never a judgment here; it comes out of `schema.mjs`.

## Invocation

The user invoked `/ux-grill` with arguments: **$ARGUMENTS**. Parse them before anything else — exactly one positional argument is recognised:

- **An absolute `http(s)` URL** (e.g. `http://127.0.0.1:3100`) → bootstrap path (§ 0.2). The target repo has no manifest yet; ask for the env names, crawl the navigation and write one. The URL must be loopback — anything else is refused before a browser starts.
- **A file path** (ends in `.md`, or resolves to an existing file) → treat it as the manifest path, repo-relative to the target repo.
- **Empty** → the manifest at `DEFAULT_MANIFEST_PATH` (`.orchestrator/ux-manifest.md` <!-- path-check: example -->). If that file does not exist, say so and name the bootstrap form `/ux-grill <url>` — do not invent a manifest from nothing.
- **Anything else** → stop with: `ux-grill: argument must be a loopback URL or a manifest path (default .orchestrator/ux-manifest.md)`.

Examples:
- `/ux-grill` — runs against the target repo's existing manifest
- `/ux-grill http://127.0.0.1:3100` — first run: AUQ for env names, crawl, write the manifest, propose journeys and personas, stop
- `/ux-grill .orchestrator/ux-manifest.md` — explicit manifest path

**No CI, no HARD-GATE.** Stufe 1 is built CI-shaped (deterministic, exit-coded, LLM-free) but is deliberately not wired into any pipeline — the PRD's dose argument. `/ux-grill` gates nothing: it writes measurement artefacts, an optional dossier and — only through `reconcile.mjs` <!-- path-check: planned #1327 --> — issues. It never commits, never pushes, never edits product code.

## Soul Reference

Read `soul.md` in this skill directory before anything else. It defines WHO you are — the UX Interrogator — the persona-lens discipline, and the six tactics in their UX form. The rubric you measure against is `rubric-v2.md`; read it before Phase 1 so you can read `findings.jsonl` without guessing what a `checkId` means.

## When to use

- A web app is running on loopback and the operator wants its UX improved systematically, not by single impressions
- The same audit has to be re-runnable later, so that "did this get better?" is answerable by fingerprint diff rather than memory
- Mobile and desktop need judging against the SAME journeys, with the viewport verified rather than assumed
- Journeys exist (or can be written) as executable `agent-browser` command lines

## When NOT to use

- A CI-shaped end-to-end run over an existing test profile → `/test` (driver + `agents/ux-evaluator.md`). `ux-evaluator` is deliberately NOT reused here: Stufe 1 is LLM-free by construction.
- A plan, PRD or design needs stress-testing before it is built → `/grill`. There is no running app to measure yet.
- Per-wave design drift against the design source → `design-reviewer` (SO#1300 B4). That checks whether the built thing matches the design; `/ux-grill` checks whether a person gets through the journey.
- A native macOS app → out of scope in v2; web only.
- A non-loopback target → refused, not degraded. Both `loadManifest()` and `collect()` assert it.

## Offload host — one command

When this machine must not build, serve or drive a browser (a fleet rule, a loaded host, or no `agent-browser`), run Stufe 1 on a remote-offload host instead. App and browser then share the host, so the loopback rule holds for real:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/ux-grill-offload.mjs" --repo <target repo> --app-dir <app dir, e.g. website> --host m5 [--out <dir>]
```

What the one command does:

- It reads the admission from `offload status --json`. A full or blocked class stops at once with exit 2 and the reason.
- It builds a `git archive` image of `--ref` (default `HEAD`). The target checkout itself is only read. The image carries the existing manifest and ledger from `--out` (default: the target repo), so `compareRuns` sees earlier runs.
- The host checks that `agent-browser` is on its `PATH` and meets the minimum version before preparing or starting the app. If it is missing, too old or its version is unreadable, both commands exit 2 and the caller relays the host's error message on stderr.
- On the host it runs `npm ci` and the build, then serves the app on loopback as a child of the offload job. For Next.js that is `next start -H localhost`, because `-H 127.0.0.1` loops next-intl's unprefixed pages into 307s. When no manifest exists yet, it bootstraps one from a deterministic crawl of the landing page. Then it runs `collect` and `compareRuns`.
- If Stufe 1 produces no usable route check, state check or journey outcome, both commands exit 2 with skip counts by reason on stderr. The caller receives only the error in this case. A run with at least one measurement returns the usual JSON summary and copies the manifest, new ledger lines and run directory into `--out`, preserving any existing manifest. Both offload jobs are cleaned up afterwards.

Limits of the offload path:

- It never files issues. Phase 4 and `reconcileFindings` stay with you.
- It carries no credentials. A manifest with `env-file` or `login-command` is refused (`needs-credentials`); run those on a machine that holds the env file.
- Public build variables can be passed with repeatable `--build-env KEY=VALUE` (for example `--build-env NEXT_PUBLIC_SITE_URL=https://www.example.org`). Only `NEXT_PUBLIC_*` keys without `SECRET`, `TOKEN`, `PASSWORD` or `PRIVATE` are accepted; they reach build and server start, not `npm ci`.
- A non-Next app needs `--start "<cmd with {port}>"`.
- The port is part of the manifest hash. A later run reuses the manifest's port and stops (`port-busy`) rather than changing it.

Without `offload` on `PATH` the command says so and exits 2.

## Phase 0: Target + Stufe 1

### 0.1 Resolve the argument

Per § Invocation above: a loopback URL selects the bootstrap path, a file path or empty selects `DEFAULT_MANIFEST_PATH` from `scripts/lib/ux-grill/manifest.mjs`.

### 0.2 Bootstrap (URL, no manifest yet)

This path exists because the predecessor skill died of its absence: a tool that presupposes a hand-written manifest is never started.

1. **Ask ONCE, up to three questions in a single `AskUserQuestion` call** — the env FILE name and the two login env NAMES. Never a value; the manifest and everything downstream carry names only. The env file may also live outside the repo (absolute or `~/` path, owned by the operator, mode 0600 — `env-file-unsafe` otherwise); a repo-relative name that is a symlink out of the repo, or lies under a directory that is, is judged by that outside rule, and a symlinked file is then refused (#2327). A step with a substituted credential reaches `agent-browser` over stdin, never argv (#2298).

```
AskUserQuestion({
  questions: [
    { question: "Which env file of the target repo holds the login credentials?",
      header: "Env-Datei",
      options: [
        { label: ".env.local (Recommended)", description: "The usual dev file. Cost: none — only the NAME is stored; values stay in the gitignored file." },
        { label: ".env.e2e.local", description: "A separate e2e file, where one exists. Same storage contract." },
        { label: "Ohne Login", description: "No credentials at all — personas stay empty and only the unauthenticated navigation is crawled. Cost: journeys behind the login are invisible." },
        { label: "Other / describe below", description: "Name a different file — e.g. a private file outside the repo (`~/.config/<app>/ux.env`, mode 0600), which keeps the credentials out of the work tree and its copies." } ],
      multiSelect: false },
    { question: "Which env variable holds the login e-mail?",
      header: "Mail-Env",
      options: [
        { label: "TEST_USER_EMAIL (Recommended)", description: "The most common name in the env file you picked. Cost: none — the NAME is stored, the value never is." },
        { label: "LOGIN_EMAIL", description: "Use when the target repo names it that way." },
        { label: "Other / describe below", description: "Name the variable yourself; read it from the env file first." } ],
      multiSelect: false },
    { question: "Which env variable holds the password?",
      header: "Pass-Env",
      options: [
        { label: "TEST_USER_PASSWORD (Recommended)", description: "Pairs with the e-mail name above. Same storage contract: only the NAME reaches the manifest." },
        { label: "LOGIN_PASSWORD", description: "Use when the target repo names it that way." },
        { label: "Other / describe below", description: "Name the variable yourself." } ],
      multiSelect: false }
  ]
})
```

2. **Crawl.** The runner first awaits `assertAgentBrowserVersion()` from `scripts/lib/ux-grill/collect.mjs`: below 0.43.0 it stops with `agent-browser 0.43.0 or newer is required`, an unreadable `agent-browser --version` stops as unmeasurable (#2327). Open an `agent-browser` session of your own (`session id --scope worktree --prefix uxgrill` — never the shared default daemon), log in with the named credentials when they were given — through a short ESM runner in `.orchestrator/tmp/` that reads the values with `loadEnvForBootstrap({repoRoot, envFile})` from `scripts/lib/ux-grill/manifest.mjs` (same resolution and private-file check as `loadManifest`, including `~/`) and types each one with `runCredentialStep({session, baseUrl, argv: ['fill', <selector>, <value>]})` from `scripts/lib/ux-grill/collect.mjs` (stdin, never argv; `baseUrl` is the confirmed loopback URL and required — the helper reads the page URL first and answers `ok: false` without typing when the page has left that origin, #2330). Only `fill`, never `type` or any other verb; never print the env map or the step's answer — the runner prints only `ok` true/false. Never put a value on a Bash command line (argv is readable via `ps`, and the command would land in the transcript; SEC-008, #2298). Take the `snapshot` only once the page has left the login page (the runner compares `get url --json` with the login URL); if a credential step answered `ok: false` or the page is still the login page, the runner prints `ok=false` and the crawl stops, because the accessibility tree of the login page shows the value of the e-mail field (#2327). Then `snapshot`, and collect the links inside the `navigation` landmark plus the visible links on the landing screen. Each discovered route becomes `{path, title}`.
3. **Write.** `buildBootstrapManifest({baseUrl, build, envFile, loginEnvEmail, loginEnvPassword, routes})` → `writeBootstrapManifest({repoRoot, text})`. The writer starts `journeys[]` empty; personas carry exactly one entry, or none under "ohne Login" (step 6 adds to both). The writer REFUSES to overwrite (`ManifestError` code `manifest-exists`) — do not work around it.
4. **Propose journeys and personas.** Read, where present, the target repo's PRD (`docs/prd/`, `PRD.md`), `docs/design/context.md` and the crawled navigation. Propose **3 to 5 journeys** (name, start route, goal in one sentence) and **2 to 3 personas** (name, `goal`). If the crawl logged in, say which of the personas that login is. Every proposal names its source: file and heading, or navigation label and route. Invent nothing: where the sources support fewer, propose fewer. If none of the three gives anything, say so and ask for a user's most important goal. The answer is then the source (`user, <date>`): propose only what it supports, then step 5. If that is nothing, put the goal into the login persona's `goal` (without login: the body notes), then step 6.
5. **Confirm in ONE question.** List the proposals with their sources in chat first, then raise one `AskUserQuestion`:

```
AskUserQuestion({
  questions: [{
    question: "Which of the proposed journeys and personas go into the UX manifest?",
    header: "Journeys",
    options: [
      { label: "All of them (Recommended)", description: "<journey names> · <persona names>. Cost: one edit of the new manifest; the next run measures the journeys whose steps a snapshot shows, the rest only goes into the body notes." },
      { label: "Personas only", description: "The goals are written, `journeys[]` stays empty. Cost: the next run measures routes but no journey." },
      { label: "None", description: "The manifest stays as crawled, apart from the login. Cost: journeys and goals are written by hand." },
      { label: "Other / describe below", description: "Keep some, rename or add one." }
    ],
    multiSelect: false
  }]
})
```

6. **Write what was confirmed** into the manifest with Edit. Here and in step 7, put every text value and step line in YAML single quotes (`- 'click "form #save"'`; double a `'` inside): an unquoted ` #` starts a comment and cuts the line. The login persona keeps its name (routes refer to it) and gets the `goal` of the persona step 4 matched to it; further personas carry `name` and `goal` only. Set `persona` on a journey only when that persona has both login env names; otherwise omit it and name the persona in the body notes. A journey enters `journeys[]` (name, persona, start, `steps[]`, `success`, `max-steps`) only when every step names a control seen in a `snapshot` of its screen (a quoted CSS selector or `find role`, never an `@e…` reference, valid only for that snapshot), apart from a closing `wait --url` or `wait --text` when the last click saves or loads (`success` is read once after each step; count the wait in `max-steps`), and `success` is not already true on the start page. Snapshot only; click nothing that writes. Any other confirmed journey goes into the body notes with its source: empty or guessed steps get filed as a `high` `journey-failed`.
7. **Write the login.** Whatever the answer was, do it if the crawl logged in, or the next run starts signed out. `login-command: {persona, steps, success}`, with `steps` repeating the crawl's sign-in, quoted as here: `open /login`, `fill "<selector>" "${LOGIN_EMAIL}"`, the same for the password (`LOGIN_PASSWORD` in the same `${…}` form), `click "<selector>"`, then `wait --url "<pattern>"` or `wait --text "<text>"` for the signed-in page, because `success` is read once, right after the last step. Only the placeholders, never a value. `success` is a regular expression (`/dashboard`, not the `**` form of `wait --url`) for a URL or fixed interface text shown only when signed in, never the account's name or e-mail. Without such a `success` or the selectors, leave `login-command` out.
8. **END the run with a hint, not an error.** First read the manifest back with `loadManifest` (never print its `envMap`), compare each value with what you meant to write (the check accepts a line YAML cut off), check the step lines with `assertStepArgv(splitStepLine(line), {baseUrl})` from `collect.mjs` and compile every `success` with `new RegExp`. Name the file, the additions and what needs a person: journeys noted without steps, a missing `login-command`, `guarded-url-envs` (env NAMES whose values must be loopback). Then stop.

### 0.3 Load (manifest exists)

`loadManifest({repoRoot, manifestPath})` returns `{frontmatter, body, envMap, manifestHash, path}`. Two `ManifestError` codes are exit-2 refusals and must be reported verbatim, with no retry and no fallback:

| code | message to print | exit |
|---|---|---|
| `base-url-not-loopback` | `base-url must be loopback` | 2 |
| `guarded-env-not-loopback` | `guarded env <NAME> must be loopback` | 2 |

Both name a variable and never its value. A guarded env pointing at production is exactly the case where echoing the value would leak a live endpoint into a run record.

### 0.4 Stufe 1 — one Bash call, coordinator-direct

Hash `rubric-v2.md` first (`rubric_hash` records rubric changes, and `collect()` requires `rubricHash` as a caller-supplied argument). Run the mechanical pass as **exactly one** Bash invocation from the coordinator thread. Write a short ESM runner in `.orchestrator/tmp/` that imports `loadManifest` from `scripts/lib/ux-grill/manifest.mjs` and `collect` from `scripts/lib/ux-grill/collect.mjs`, then calls `collect({repoRoot, manifest, envMap, rubricHash})`. If the result has `exitCode: 2`, write its `message` and each distinct `message` in `skipped[]` to stderr, set `process.exitCode` to 2 and stop before comparison or reconciliation. Otherwise print `{runId, runDir, findings, runRecord, skipped, skipSummary}` as JSON on stdout.

Three properties of this step are load-bearing:

- **No dispatched agent runs Stufe 1.** It is deterministic and LLM-free; an agent would add cost, non-determinism and a transcript for nothing.
- **Working files live in `.orchestrator/tmp/`**, never `/tmp` (does not survive a resume) and never an untracked path that the owner-leakage gate would scan.
- **A `CollectError` is a stop, not a warning.** After the manifest checks and before any session, `collect()` reads `agent-browser --version`: below 0.43.0 it throws `agent-browser-too-old` (`agent-browser 0.43.0 or newer is required`), an unreadable reply `agent-browser-version-unreadable` — the credential `batch` path is measured on 0.43.0 only (#2327). `base-url-unreachable` means the first login or route open failed before any successful open, so every later measurement would be meaningless; or, in a run with a `login-command`, that the base URL no longer opens before a later viewport, and then the earlier measurements of that run are lost too.

The manifest may set an optional top-level `login-command` mapping: `{persona: <name>, steps: [<agent-browser command lines>], success?: <regex>}`. After every successful `applyViewport`, before visiting routes, Stufe 1 runs those steps in the same browser session; credentials use `${LOGIN_EMAIL}` / `${LOGIN_PASSWORD}` placeholders resolved from that persona's env names. Before each subsequent login it tries to clear local and session storage for the open page’s origin, then clears session cookies and stops with `login-failed` if cookie clearing fails (#2354). Login and journey steps pass the same `splitStepLine` / `assertStepArgv` checks before session creation, then again before and after single-pass credential substitution. A step with a substituted value runs as a one-item `agent-browser batch` on stdin, never as argv (#2298). Right before it, `get url --json` is read in the same session and the page must be on the base-url origin (#2330): a click on a link or an app redirect can move the page away between steps. A foreign or opaque page (`about:blank`, `data:`) stops the step without typing with the fixed reason `page is not on the base-url origin`, an unreadable answer with `page origin unreadable` — login aborts with `login-failed` naming the step, a journey is skipped as `measure-failed`; the URL is never shown. A login through an identity provider on another origin (another port, another subdomain, `localhost` instead of `127.0.0.1`) is therefore no longer supported and aborts with `login-failed`. A credential-bearing `open` is exempt, since it navigates to its own checked URL. A run with credentials — the manifest has a `login-command`, or any login or journey step holds a `${LOGIN_*}` placeholder — refuses `wait --fn` in every login step, journey step and `wait` entry before the browser starts, with `step-fn-with-credentials` naming the login, the journey or the `wait` entry and the step number but not the script (#2332): page script could read a field after the `fill` and send it away, or schedule a navigation between the URL read and the typing. A run without credentials keeps `--fn`. No other allowed verb runs page script (`eval` is not in the list; `open javascript:` fails the origin check). An app redirect firing between the read and the typing is still not caught. A `${LOGIN_*}` placeholder may stand only in a positional value of `fill`, `type`, `keyboard`, `select` or `open`; in an option value (`wait --fn "…${LOGIN_PASSWORD}…"`, `find --name`) or with any other verb (`click`) the run aborts before the browser starts with `step-credential-not-allowed`, naming the journey or login and the step but no value. A token containing a credential placeholder that resolves to a leading `-` is refused before execution (`step-credential-option`). Options are a positive list per verb (`STEP_OPTIONS`, #2326): only `find --name <n>` / `--exact` and `wait --url` / `--load` / `--text` / `--fn` (not in a run with credentials) / `--state <visible|hidden|attached|detached>`; any other token with a leading `-`, a `--x=value` spelling, a missing option value and a bare `--` abort with `step-option-not-allowed`, naming the verb, the journey, the login or the `wait` entry and the step number (`wait step N`, #2331) but no token. A value with a leading `-` is refused the same way, quoted or not (`fill "#betrag" "-5"`, `press -`), because agent-browser reads it as an option. Every positional token of `open` must be an absolute URL or a `/`-rooted path on the base-url origin, before and after substitution, and runs as that checked absolute URL: a `/`-rooted path is resolved against base-url, since `agent-browser` prepends `https://` to any token without a scheme (a raw `/x` would open host `x`, and a schemeless `host/path` is refused for the same reason). Commands never go through a shell. Journey names, route paths, viewport names and a quoted `success` pattern reach error messages and skip labels without control characters (C0, DEL, C1, ANSI sequences, bidi format characters; #2331); finding locators and skip scopes keep the values as before, so fingerprints do not change. Login takes no screenshots; its first unsuccessful open result aborts with `base-url-unreachable` and a fixed, secret-free message. Other command errors, rejected login steps, credential-resolver errors and a failed optional success regex abort with `login-failed` without exposing their text. A successful login open consumes the first-open state, so a subsequent route failure is a `route-unreachable` skip. Only one login persona is supported per run; route-specific persona switching is unsupported. Revisit that limit when a second login persona is needed.

Set `success` on `login-command` because without it Stufe 1 cannot verify sign-in and a spent one-time code can silently leave it measuring the login page.

Add `measure: [{after-step: 2, state: question-2, primary: ["#continue"]}]` to a journey to run the route checks at the scroll position after step 2. Step numbers start at 1. Each number and state name must be unique within the journey. Names must not contain `|`, state names no `/`. States can set the same optional `title-pattern` and `primary` as routes. Each CSS selector in `primary` names an action that must fit in the viewport with its visible center unobstructed. Use `login-command` for credentials. Measured journeys reject credential placeholders because saved HTML may include typed values.

An optional top-level `wait` list contains wait-only step lines, run after opening a route or journey and before measuring each requested state. Wait for an app signal such as `wait "[data-slot=skeleton]" --state hidden` or `wait --text "Order summary"`. An embedded PDF viewer in a blob frame can keep loading resources indefinitely, so `networkidle` may never occur. `wait --fn "<js>"` works only in a run without credentials; with a `login-command` or a `${LOGIN_*}` step use `wait --url`, `--load`, `--text` or `<selector> --state hidden` (#2332). Each command has a 120-second limit; a readiness failure skips that route, state or journey with the existing `measure-failed` reason. `seed-command` is not executed. The browser closes in `finally`, including after login failures, and login repeats on every run.

Then compare and reconcile, in the same runner. Call `compareRuns` from `scripts/lib/ux-grill/compare.mjs`. It reads ledger history with the same `manifest_hash` and `build` from newest to oldest. For each measurement scope, it carries earlier findings forward across consecutive runs that skipped that scope. It passes those findings to `compareFingerprints` and returns finding arrays `new`, `persisting`, `fixed`, `unmeasured` plus numeric `counts` for `new`, `persisting`, `fixed`. It internally patches the run record with those counts; the runner must **not** call `updateRunRecordCompare` again or pass finding arrays as counts. Comparison still runs when the `rubric_hash` differs. `rubricChanged` is set if the latest matching run or any older run contributing findings across a gap has a different hash. Render `fixed` as **fixed-or-rubric-changed** in that case. Previous findings in skipped scopes, or on a route that ended on another page than before, become `unmeasured`, never `fixed`. Then call `reconcileFindings` from `scripts/lib/ux-grill/reconcile.mjs`, which wraps `triageDecision` / `createFinding` / `updateFinding` from `scripts/lib/test-runner/issue-reconcile.mjs` and builds each issue's text with `buildIssueTitle` / `buildUxGrillIssueBody`. When `pencil.file` is set, the optional coverage step is `scripts/lib/ux-grill/pencil-coverage.mjs`; unreachable Pen.app is a `pencil-unavailable` skip, never an error.

### 0.5 Read the artefacts — and only them

Read `findingsPath(repoRoot, runId)` (`findings.jsonl`), the run record appended to `UX_GRILL_LEDGER`, and the `skipped[]` array. Screenshots sit under `runDirPath(repoRoot, runId)`; findings reference them relatively.

`route_coverage` counts the manifest routes that produced a measurement (`measured` of `declared`) and gives each `last_measured` (`null` = never in this ledger). A route that ended on another path (read after its waits) carries `redirected_to` (path only, or `off-origin`; `redirects` lists it per viewport) and does not count as measured there; `redirected` counts the routes that redirected and were measured on no viewport. A redirect that fires later is not seen. `viewport_modes` says how each viewport was emulated: `width-only` resized the window and emulated no device (after a `device:` viewport in the same run the phone's user agent stays, the pixel ratio does not); `ignored_device` names a `device:` that `viewport:` overrode. Older records carry neither field.

The run record's `journeys[]` lists `{name, viewport, steps, result}` for every journey and viewport. Older records may omit it. The name is complete and `steps` counts executed steps. A journey that reaches success after a step is `passed` even if it exceeds its budget. A measured journey that never reaches success, including one without a success pattern, is `failed`. A `skipped` journey can have zero steps, including when its viewport was unavailable. If `success` already matches the URL or body after the start page's waits, `skipped[]` records `already-satisfied`. No step runs and previous findings for that journey and viewport remain `unmeasured`. Either the pattern is too broad (choose more specific text or a URL that only appears after the intended action), or an earlier viewport or journey already created that state (sign-in, storage).

**Stufe 2 reads the manifest and the Stufe-1 artefacts, never the product specification.** The judge sees the artefact, not the intent — a screen that only makes sense once you have read the PRD has already failed the user who has not.

## Phase 1: Journey Map

For each journey in the manifest, lay out its steps from the step screenshots as four lines — **understand** (what does the screen say is possible), **decide** (can the right action be chosen), **act** (can it be performed without a wrong click), **recover** (what happens after a wrong turn). One line each; the screenshot path belongs on the line it describes.

Then table the mechanical findings PER ROUTE OR STATE. They are context for the journey map, never questions:

| checkId | severity | locator | screenshot |
|---|---|---|---|
| `target-size-floor` | high | `/dashboard\|mobile\|button:nth-of-type(3)` | `screenshots/dashboard-mobile-full.png` <!-- path-check: example --> |

A mechanical finding is NEVER raised as an `AskUserQuestion`. It was measured; there is nothing for the operator to decide about its existence, and an AUQ that decides nothing is an interrupt spent on nothing (AUQ-001, AUQ-005).

## Phase 2: The Grill Loop

Walk the journeys one at a time. A **journey finding** is one of exactly four things:

1. a `journey-failed` or `journey-step-count` finding from Stufe 1,
2. a contradiction between two screens of one journey (an empty state that says "nothing here" beside a banner that says "create your first invoice"),
3. a persona-lens observation — `skills/persona-panel/presets/designer-lens.md` § Evaluation Criteria, narrowed by the manifest persona's `goal`,
4. a catalogue item from `rubric-v2.md` § Stufe 2 that a screenshot actually shows.

Per finding, **exactly one** `AskUserQuestion` call (a lead-guided run asks none, § Lead-guided runs):

```
AskUserQuestion({
  questions: [{
    question: "The onboarding AVV step reports success but writes nothing — 6 steps, no persisted state. Is the step required?",
    header: "AVV-Schritt",
    options: [
      { label: "Fix the silent failure (Recommended)", description: "screenshots/onboarding-avv-step-4.png shows the success toast on an unsaved form. Cost: one backend write path; blocks the journey until it lands." },
      { label: "Remove the step", description: "Drops the AVV from onboarding entirely. Cost: the legal requirement moves elsewhere and needs its own home." },
      { label: "Leave, file as known", description: "Cost: the next user hits the same dead end; the finding persists in the next run." },
      { label: "Other / describe below", description: "Resolve it a different way — describe how." }
    ],
    multiSelect: false
  }]
})
```

**Rules, every question:** option 1 is `(Recommended)` with its cost named; the screenshot path stands IN the description, so the operator can judge without opening the run directory (AUQ-002); the persona lens is named when the finding comes from one; `header` stays at 12 codepoints where the language allows; `Other / describe below` is always present.

**Subagents ask nothing.** `AskUserQuestion` does not exist inside a dispatched agent (AUQ-004). The whole grill loop is coordinator-side, which is also why Stufe 1 — the part that COULD be dispatched — deliberately needs no judgment.

**Budget.** Read `efficiency.output-level` from `owner.yaml` and apply the matching block in `soul.md` § Output Levels. The AUQ budget is separate and harder: at most one question per journey finding, and mechanical findings never become questions at all. **Stop** when every journey is walked, when the operator says it is enough, or when the remaining findings need a product decision no screenshot can inform — the last case goes to Phase 3 as an open question, not to a fifth AUQ.

## Lead-guided runs

When the run is lead-guided or headless (detection, duties, owner classes and the decision-line format: `skills/_shared/lead-guided-mode.md`), nobody answers and no `AskUserQuestion` is raised anywhere in this skill. The run never ends waiting:

- **§ 0.2 Bootstrap**: take the recommended env names only when they occur in the named env file (`grep -c '^NAME=' <file>`, never its values); otherwise take "Ohne Login" and name the missing names as an open question. Writing the manifest is the run's own file, not an owner-class act. Step 5 takes "All of them" and records the decision line; with no source at all, park the goal question as open and leave `journeys[]` empty.
- **Phase 2**: per journey finding, take the option you would have marked `(Recommended)` and write one line, `Entscheidung (autonom, Lead-geführt): <finding> → <disposition>; verworfen: <other options>; Grund: <screenshot path + one sentence>`. A finding whose recommended disposition is owner class (removing a step or feature, a legal requirement, pricing, anything shown to customers beyond a fix) is parked per the shared doc, not decided, and the loop continues with the next finding.
- **Phase 4**: take the recommended hand-off. For a public target repo that is the vault dossier, as stated there. High findings are filed through `reconcileFindings` as usual; the batched medium/low AUQ takes its recommended option, within `issue-budget:`.
- **Recap**: list every decision line under `### Autonome Entscheidungen`, and every parked question under **Open questions**, each as a statement (`Offen: <topic> — <what is missing>, <who decides>`), never ending in a question mark. End with the report.

## Phase 3: Recap

Plain text, in this order:

- **Resolved decisions** — each journey finding and how the operator settled it.
- **Contradictions surfaced** — the primary output. Two screens of ONE journey that cannot both be true, with BOTH screenshot paths. If none: say so plainly; a run that surfaces none either had a coherent product or was not grilling hard enough.
- **Open questions** — genuine unknowns; no confident guess in their place.
- **Mechanical summary** — counts by severity from `countBySeverity()`, the provisional count (`target-size-*` on a `build: dev` manifest), with `target_size_exempt.partial: true` the note that some listed targets may be large enough because their check was cut short, the `new | persisting | fixed | unmeasured` split (`fixed-or-rubric-changed` when `rubricChanged`), and one row per `what` from `skipSummary`, including its reasons and the number of skips. Print the `message` of any matching `skipped[]` entry that has one with its row; `skipSummary` does not carry it. Include the optional `pencil-unavailable` skip if reported by the coverage step. The run record retains every raw skip and its scope. Report a skipped mobile viewport as unmeasured. Report a `width-only` mobile viewport as a width check, never as the named device. Give `route_coverage` as "M of N routes measured on at least one viewport, R redirected", name every viewport that was skipped, and list every route that is unmeasured or carries `redirected_to`, with its `last_measured` and `redirected_to`; if the run has a login and no route that needs it was measured, say so in the first line.

## Phase 4: Hand-off

```
AskUserQuestion({
  questions: [{
    question: "UX-Grill complete. Where should the result land?",
    header: "Hand-off",
    options: [
      { label: "Dossier in the target repo (Recommended)", description: "Writes docs/audits/YYYY-MM-DD-ux-grill.md beside the code it describes. Cost: one file, committed with the repo." },
      { label: "Dossier in the vault", description: "For a PUBLIC target repo — findings naming routes and personas stay out of the public tree. Cost: further from the code." },
      { label: "Issues only", description: "No prose file; high findings filed, medium/low batched. Cost: the contradictions live only in the issue bodies." },
      { label: "Done — nothing written", description: "The interrogation itself was the value. Cost: the run artefacts remain, the judgments do not." }
    ],
    multiSelect: false
  }]
})
```

The dossier path is `docs/audits/YYYY-MM-DD-ux-grill.md` <!-- path-check: example --> in the TARGET repo. When that repo is public, take the vault option instead — route names, persona goals and a live dev endpoint are not public artefacts.

**Issue creation runs through `reconcileFindings` in `reconcile.mjs` only, never `glab` or `gh` directly** — the fingerprint dedupe lives there, and a hand-filed issue is a duplicate the next run cannot recognise. Severity routing is adopted verbatim from `skills/test-runner/SKILL.md` § Severity Routing and § Batched AUQ Triage; read it there rather than expecting a second copy here. Three deltas apply:

1. Stufe 1 never emits `critical` — no measured ux-grill violation is release-blocking on its own — so the auto-create lane is `high` alone.
2. `medium` and `low` go into ONE batched AUQ for the whole run, not one per route or state.
3. The cap is Session Config `issue-budget:` (`max-per-session`, `mode`, `overflow`). When the budget is reached, stop filing and report the remainder in the dossier — do not spend the overflow on `low` findings.

A `provisional: true` finding is never auto-filed. Reproduce it against a `build: prod` manifest first, or carry it in the dossier as provisional.

## Secrets

The manifest carries env NAMES; values live in the env file — a private 0600 file outside the repo, or the target repo's gitignored one — and go nowhere else, not even into a process argv. `resolvePersonaCredentials()` in `scripts/lib/ux-grill/manifest.mjs` states the contract in its own JSDoc warning: the object it returns carries SECRET VALUES and must never be serialised into a run record, a findings file, a dossier, an issue body or a log line — it is handed to the browser login step and dropped. The same holds for everything you author in Phase 3 and Phase 4: a dossier, an AUQ description and an issue body may say `LOGIN_PASSWORD`, never what it is set to. The acceptance test is a grep of the run directory for the password value returning zero hits.

## Anti-Patterns

- **Raising a mechanical finding as an AUQ** — it was measured; asking about it spends an interrupt on a settled fact
- **Judging severity** — severity comes from `SEVERITY_BY_CHECK` / `severityForAxeImpact` in `schema.mjs`; a model verdict on impact was measured at 56% consistency and has no place here
- **Reading the product spec before judging** — Stufe 2 sees the artefact, never the intent; the spec would tell you what the screen MEANT to say
- **Hiding a skip** — report `apply-failed`, `device-mismatch` and other skipped viewport checks as unmeasured
- **Filing issues directly with `glab`** — bypasses the fingerprint dedupe, so the next run files the same finding again
- **Auto-filing a `provisional` finding** — a dev build is not a geometry measurement basis
- **Using the shared `agent-browser` daemon** — two sessions then contaminate each other's captures; always `session id --scope worktree --prefix uxgrill`
- **Dispatching an agent for Stufe 1** — it is deterministic; an agent adds cost and non-determinism and removes nothing

## See Also

- `skills/ux-grill/rubric-v2.md` — checks, severity table, fingerprint contract, skip reasons
- `skills/grill/SKILL.md` — the phase skeleton and AUQ discipline this mirrors
- `skills/test-runner/SKILL.md` — severity routing and batched AUQ triage, adopted not duplicated
- `skills/persona-panel/presets/designer-lens.md` — the persona lens, narrowed by the manifest's `personas[].goal`
- `templates/_shared/ux-manifest.template.md` — the manifest a target repo commits
- `.claude/rules/ask-via-tool.md` — AUQ-001..006, the budget this skill spends carefully
- `.claude/rules/security.md` — env-name-only discipline for credentials
