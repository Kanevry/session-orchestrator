<!-- source: session-orchestrator plugin (canonical: templates/_shared/ux-manifest.template.md) -->
---
# ux-grill manifest — copy to `.orchestrator/ux-manifest.md` in the target repo.
#
# Every value below is a PLACEHOLDER. Replace them; never paste a credential,
# a token or a production host into this file — it is tracked by git.

# REQUIRED. Must be loopback (127.0.0.1 / localhost / [::1]). A non-loopback
# base-url aborts the mechanical run with "base-url must be loopback".
base-url: http://127.0.0.1:3100

# REQUIRED. `dev` or `prod`. A dev build is not a geometry measurement basis,
# so target-size findings from it are marked `provisional: true`.
build: dev

# The env file that holds the VALUES for every env NAME named below. Omit it
# if no run needs credentials or guarded endpoints. Two forms:
#   - an absolute or `~/` path OUTSIDE the repo (recommended — a file in the
#     work tree travels with every copy of it): must be a regular file owned
#     by you with mode 0600 (`chmod 600`), else `env-file-unsafe`; refused on
#     Windows;
#   - a filename relative to the repo root of a GITIGNORED file. If it, or a
#     directory on its path, is a symlink out of the repo, the outside rule
#     applies; a symlinked file itself is then refused — name the target by
#     its absolute path instead.
env-file: .env.e2e.local

# Env NAMES whose values must point at loopback. Use this for every endpoint
# the app talks to (API base, database URL, storage) so a stray production
# value cannot be written to by a seed or a journey. The value is checked but
# never printed.
guarded-url-envs:
  - APP_API_BASE_URL
  - APP_DATABASE_URL

# Optional seed-command metadata. Stufe 1 does NOT execute it; arrange
# deterministic test data separately before the run.
seed-command: npm run seed:e2e

# Evaluation personas. Credentials are env NAMES only — the values live in
# `env-file`. Use `personas: []` for an app that needs no login.
personas:
  - name: solo-operator
    login-env-email: LOGIN_EMAIL_SOLO
    login-env-password: LOGIN_PASSWORD_SOLO
    goal: Get from the dashboard to a finished document without help.
  - name: accountant
    login-env-email: LOGIN_EMAIL_ACCOUNTANT
    login-env-password: LOGIN_PASSWORD_ACCOUNTANT
    goal: Review a client's numbers and export them.

# Optional top-level login: omit for unauthenticated runs. Replace the selectors
# and success regex with this app's login flow; credential placeholders resolve
# through the chosen persona's env NAMES above, never literal values.
# Keep the absolute login URL on the same origin when changing base-url.
# Runs after every successful viewport setup, before routes, in the same session.
# One login persona per run; route-specific persona switching is unsupported.
# Revisit when a second login persona is needed, using a separate run meanwhile.
login-command:
  persona: solo-operator
  steps:
    - open http://127.0.0.1:3100/login
    - fill "#email" "${LOGIN_EMAIL}"
    - fill "#password" "${LOGIN_PASSWORD}"
    - click "#sign-in"
    - wait --url "**/dashboard"
  success: /dashboard

# Optional top-level readiness: wait-only agent-browser command lines after each
# successful route open / journey start open, before measurement / journey steps,
# and again before each state a journey asks for with `measure`.
# Choose app-specific readiness. Do not wait for network idle: an embedded PDF
# viewer can keep loading indefinitely, and a skeleton may still be visible.
# Every command has a 120-second limit; failure skips with `measure-failed`.
# A run with credentials (a `login-command`, or a `${LOGIN_*}` step) refuses
# `wait --fn <js>` anywhere with `step-fn-with-credentials` (#2332): page script
# could read a typed value and send it away. Wait for an element to go away
# with `--state hidden` instead.
wait:
  - wait "[data-slot=skeleton]" --state hidden

# Routes to measure. `title-pattern` is a regular expression matched against
# the page title. `frame` is optional and only used by the Pencil coverage
# step (`desktop` | `mobile` | `both` | `none`). `primary` is an optional list of
# CSS selectors, e.g. `primary: ["#save"]`: each names a main action that must
# fit in the viewport and must not be covered.
routes:
  - path: /dashboard
    title-pattern: ^Dashboard
    persona: solo-operator
    frame: both
  - path: /documents/new
    title-pattern: ^New document
    persona: solo-operator

# Journeys are replayed verbatim: every entry of `steps` is one agent-browser
# command line, so the mechanical stage can count them without judging them.
#
# TRUST: each step line is split into an argv array and handed to the
# `agent-browser` binary (never to a shell) — but NOT verbatim: the first token
# must be one of the ALLOWLISTED UI verbs below, anything else aborts the run
# with `step-verb-not-allowed`.
#
#   back  check  click  dblclick  drag  fill  find  focus  forward  get
#   hover  is  keyboard  open  press  reload  scroll  scrollintoview
#   select  snapshot  type  uncheck  wait
#
# The denied half of the CLI is what the allowlist exists for: `upload` and
# `cookies set --curl` read arbitrary HOST FILES into the page, `download` and
# `pdf` write arbitrary host paths, `eval` can exfiltrate off-origin, `connect`
# retargets a foreign browser, and `close --all` kills every other agent's
# session on the machine. So the trust model is "allowlisted UI verbs", not
# "anything the CLI accepts" — whoever can commit this file can drive the
# BROWSER, not the host.
#
# Every location of an `open` step must be an absolute URL or a `/`-rooted
# path on the same origin as `base-url` (a path is resolved against
# `base-url` before it runs), else `step-open-off-origin`. Options
# are a positive list: only `find --name`/`--exact` and `wait --url`/`--load`/
# `--text`/`--fn` (not in a run with credentials)/`--state <selector state>`; any other `-` token aborts with
# `step-option-not-allowed`. A step may not carry `--session`: the run owns its
# session, and a step that retargets it aborts with `step-session-override`.
# Login lines use the same splitStepLine/assertStepArgv allowlist before session
# creation, then again before and after credential substitution; no shell is
# involved. A step with a substituted `${LOGIN_*}` value reaches agent-browser
# as a one-item `batch` on stdin, never as argv (readable via `ps`, #2298). Login takes no screenshots; a failed first login open aborts as
# `base-url-unreachable`, other command/success failures abort as `login-failed`
# with a secret-free message. The browser closes in finally; login repeats each run.
#
# `start` must resolve to the SAME ORIGIN as `base-url` (a path is the normal
# form). An off-origin `start` aborts with `journey-start-off-origin` — with a
# persona attached, an absolute foreign URL would type real credentials into a
# foreign page. The same rule holds for every `routes[].path`.
#
# `measure` is optional and runs the route checks after a step, for screens that
# have no address of their own. It is refused in a journey with `${LOGIN_*}` steps:
#   measure:
#     - after-step: 1      # counts from 1
#       state: empty-form  # unique name
#       primary: ["#save"]
journeys:
  - name: create-first-document
    persona: solo-operator
    start: /dashboard
    steps:
      - click "New document"
      - type "#title" "Placeholder title"
      - click "Save"
    success: /documents/
    max-steps: 6

# Viewports. Defaults to exactly these two when the key is absent.
#
# Every viewport is VERIFIED after it is applied: the page's viewport width must equal
# the expectation, else the viewport is skipped as `device-mismatch` rather than
# captured under a wrong label. The expectation is the `viewport:` width, the
# built-in width of a known `device:` name (iPhone 15/16 393, iPhone 16 Pro 402,
# iPhone 17 402, iPad 820, iPad Pro 1024, Pixel 9 412, Galaxy S25 360 — measured
# against agent-browser 0.37.1), or an explicit `expected-width:`. A `device:`
# outside that list NEEDS `expected-width:`, otherwise the viewport is skipped:
# an unknown device name leaves the previous device in place, so an unverified
# width is exactly how desktop captures end up labelled `mobile`.
viewports:
  - name: desktop
    viewport: 1440x900
  - name: mobile
    device: iPhone 15

# Optional design-coverage source.
pencil:
  file: design/app.pen
---

# UX Manifest — <REPO NAME>

> Per-repo UX truth: what a real user walks through, and what the mechanical
> stage is allowed to touch. Last verified: <YYYY-MM-DD> by <operator>

## Notes

Free-form notes below the frontmatter. They are preserved verbatim and are not
parsed — use them for context the fields cannot carry.

**Credentials never go in this file.** The frontmatter names env VARIABLES
(`login-env-email`, `login-env-password`, `guarded-url-envs`); their values are
read at run time from the gitignored file named by `env-file`. A value pasted
here is a secret in a tracked file, and the run itself will never print one:
guarded-env and persona errors name the variable, never its content. A
RELATIVE `env-file` must resolve inside the repo (`env-file-outside-repo`
otherwise — no `../` traversal); a file outside the repo is named by an
absolute or `~/` path and must be private (owned by you, mode 0600,
`env-file-unsafe` otherwise). A relative `env-file` that is a symlink out of
the repo, or sits under a directory that is, is judged as outside.

**Run artefacts can carry a credential even though findings cannot.** Three
classes: journey step screenshots (one is taken after EVERY step, including the
one right after `fill #pw ${LOGIN_PASSWORD}`), the text of `errors --json`, and
the `html` snippets inside axe JSON. They all live under
`.orchestrator/metrics/ux-grill/`, which `/ux-grill` adds to this repo's
`.gitignore` on bootstrap — keep that line, and never commit a run directory.

## Known exceptions

Findings that are known and deliberately accepted — with the reason and a
revisit trigger, so they are not re-filed every run.

| Finding | Why accepted | Revisit trigger |
|---------|--------------|-----------------|
| <…> | <…> | <…> |
