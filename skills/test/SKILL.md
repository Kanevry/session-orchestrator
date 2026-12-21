---
name: test
description: Agentic end-to-end test orchestrator — drive web/macOS flows, evaluate UX rubric, reconcile issues
user-invocable: true
argument-hint: "[e2e|ux] [scope|profile-name] [--target-kind live|production-build|dev-server] [--target-url <url>] [--since <git-ref>] [--full]"
model: inherit
---
# Test

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Claude Code replaces this with the plugin's absolute path when it loads this file. Where it appears unreplaced — in a file this skill reads with the Read tool, or on Codex, Cursor or Pi — the plugin root is the directory that contains this skill's `skills/` folder (two levels above the folder of this SKILL.md). Write that absolute path literally into every command that starts a plugin script: the Bash tool has no plugin variable, and shell variables do not survive between tool calls.

The user invoked `/test` with: **$ARGUMENTS** (the raw arguments). Claude Code inserts this text literally wherever the placeholder appears, so this file names the result of the mode choice "the test arguments" instead of reusing the placeholder.

On Claude Code read `${CLAUDE_PLUGIN_ROOT}/.claude-plugin/plugin.json` as `pluginManifest`. Use its name for both `Skill` calls below. On other harnesses keep native routing. If the tool or exact registration is unavailable or ambiguous, read the corresponding file from this same installation. Never substitute another installation.

Default to the raw test arguments. Check only a leading `ux` or `e2e`, once:

1. From the confirmed project root, use `loadProfiles()` in the plugin's `scripts/lib/profiles/registry.mjs` to check `.orchestrator/policy/test-profiles.json`. For a valid registry, use `getProfile(reg.profiles, token)` to match the exact top-level key. Only `FILE_NOT_FOUND` confirms absence. Stop on broken links, invalid data, unreadable paths or any uncertainty.
2. If the key exists, or `ux` has any `--` flag (including `--dry-run`), skip both shortcuts. Keep the raw arguments and the flag precedence below. With two bare positional arguments, stop and ask for `/test --profile <name>` or `/ux-grill [url|manifest]`.
3. Only for a confirmed absent file or an unmatched key in a valid registry, apply one shortcut:

- `ux`: invoke `${pluginManifest.name}:ux-grill` with the raw arguments after that token (file fallback `skills/ux-grill/SKILL.md` with that text). Stop here and skip everything below.
- `e2e`: the test arguments are the raw arguments without that first token.

Run agentic end-to-end tests against the current project or a named target.

This skill resolves a test target and profile, dispatches the appropriate driver (Playwright for web, Peekaboo for macOS), invokes the `ux-evaluator` agent against the captured artifacts, and reconciles findings with the open issue tracker. All logic lives in `skills/test-runner/SKILL.md` — this file is the user-facing entry point only.

## Invocation

The test arguments carry the recognised flags (`--target`, `--target-kind`, `--target-url`, `--profile`, `--dry-run`, `--since`, `--full`) and an optional bare scope token. Parse it per § Argument Validation, resolve per § Argument Precedence Resolution, and only then hand the eight-argument § Handoff Contract to `skills/test-runner/SKILL.md`, which owns all further resolution, driver dispatch, evaluation, and issue reconciliation.

Example: `/test --profile smoke --target-kind live --target-url https://example.com` requests a live run at that URL; `LIVE RUN` is granted only when per-page visited-URL evidence confirms it was driven. Missing evidence or a different visited origin yields the dev-server header and a report explaining the mismatch.

## Argument Validation

Parse the test arguments after mode selection. `--profile ux` and `--profile e2e` always request profiles.

Recognized flags and positional arguments:

- `--target <name>` — explicit target name (e.g. `your-target-app`, `your-mobile-app`). Sets `explicit_target = true`.
- `--target-kind live|production-build|dev-server` — requested run kind; pass as `target_kind`. Capture evidence grants the final kind and header. Only these three values are recognized. An unrecognized value (or a missing value) resolves to `dev-server unknown`; do not consume a following flag as its value. With no flag, preserve an explicit operator statement for this run; otherwise use `dev-server`.
- `--target-url <url>` — requested navigation URL; pass as `target_url`. Takes precedence over a URL in the request or Playwright config. A missing value is `unknown`; do not consume a following flag as its value. The test-runner applies its localhost/preview and unknown safety rules before dispatch, then verifies actual visited URLs before granting the report label; the flag alone does not configure Playwright's base URL.
- `--profile <name>` — explicit profile name (e.g. `smoke`, `full`, `a11y`, `onboarding`). Sets `explicit_profile = true`.
- `--dry-run` — resolve target and profile, print the dispatch plan, but do NOT invoke any driver or create any issues. Sets `dry_run = true`.
- `--since <git-ref>` — restrict test execution to files changed since the given git ref. Sets `since_ref = <git-ref>`.
- `--full` — explicit full-repo scan. Sets `full_scan = true`.
- `[scope]` — any unrecognized positional token is treated as a profile name (same as `--profile <scope>`).

**Conflict check:** If BOTH `--since` and `--full` are present, stop immediately and report:

```
Error: Cannot use --since with --full. Provide one, not both.
```

Do NOT proceed with test execution when this conflict is present.

If the test arguments contain an unrecognized flag (i.e. starts with `--` but is not one of the above), inform the user:

```
Unknown flag '<flag>'. Recognized flags: --target <name>, --target-kind live|production-build|dev-server, --target-url <url>, --profile <name>, --dry-run, --since <git-ref>, --full.
```

Then continue with the remaining valid arguments.

## Argument Precedence Resolution

Resolve `target` and `profile` using the following precedence (highest → lowest). Stop at the first rule that produces a value for each variable.

1. **Explicit flags** — `--target <name>` sets `target`; `--profile <name>` sets `profile`. Highest priority. Both may be provided together.
2. **Profile from policy, target explicit** — if only `--target <name>` is provided (no `--profile`), pass `target` to the test-runner skill; the skill resolves the profile from `.orchestrator/policy/test-profiles.json` or its default.
3. **Target from policy, profile explicit** — if only `--profile <name>` is provided (no `--target`), pass `profile` to the test-runner skill; the skill resolves the target via convention-based detection.
4. **Positional token as profile** — if a bare positional argument (no `--` prefix) is present in the test arguments, treat it as `profile`. The test-runner skill resolves the target via convention.
5. **Session Config default** — if the Session Config block contains `test-runner.default-profile`, use that value for `profile`. Target is still resolved by the skill via convention.
6. **Interactive AUQ** — if no target or profile could be resolved from steps 1–5, proceed to the Profile Selection section below before invoking the skill.

## Profile Selection

**Only execute this section when steps 1–5 above produced neither `target` nor `profile`.**

Present the user with a structured choice via `AskUserQuestion`:

```
AskUserQuestion({
  questions: [{
    question: "Which test profile should be run?",
    header: "Profil",
    options: [
      { label: "smoke (Recommended)", description: "Quick sanity pass — key flows, axe critical/serious, console errors. The fastest of the four; run it first." },
      { label: "full", description: "All checks at full depth — slower, used before release." },
      { label: "a11y", description: "Accessibility-focused pass — axe-core exhaustive scan." },
      { label: "onboarding", description: "Onboarding step-count + Liquid Glass conformance checks." }
    ],
    multiSelect: false
  }]
})
```

Set the user's selection as `profile`. The test-runner skill will resolve the target from convention.

## Invoke Test-Runner Skill

**Invoke the test-runner skill** `${pluginManifest.name}:test-runner` (file fallback `skills/test-runner/SKILL.md`). Follow its instructions precisely.

Always run Phase 0 (bootstrap gate). For `dry_run=true` stop at the Phase 1 plan. Otherwise follow all phases in order. Keep driver artifacts in the run directory, outside the coordinator context.

Pass the following handoff contract to the skill entry point.

## Handoff Contract

The eight named arguments below are the canonical contract between this skill and `skills/test-runner/SKILL.md`. The skill reads them from context; do NOT reconstruct them inside the skill.

| Argument | Type | Value |
|---|---|---|
| `target` | `string \| undefined` | Resolved target name, or `undefined` if not yet known (skill resolves via convention) |
| `target_kind` | `string \| undefined` | Requested recognized `--target-kind` value (subject to capture evidence); `undefined` if absent. Invalid/missing flag value forces `dev-server` with `target_url = "unknown"` |
| `target_url` | `string \| undefined` | URL from `--target-url`, or `undefined` if absent; `unknown` for a missing value or invalid target kind |
| `profile` | `string \| undefined` | Resolved profile name, or `undefined` if not yet known (skill applies `test-runner.default-profile` or `smoke`) |
| `dry_run` | `boolean` | `true` if `--dry-run` was passed; `false` otherwise |
| `explicit_target` | `boolean` | `true` if `--target` was present in the test arguments; `false` otherwise |
| `explicit_profile` | `boolean` | `true` if `--profile` was present in the test arguments; `false` otherwise |
| `since_ref` | `string \| undefined` | Git ref from `--since <git-ref>`, or `undefined` if not provided |

The skill is the single source of truth for all further resolution, driver dispatch, evaluation, and issue reconciliation. Do NOT re-implement profile logic, driver selection, or issue triage here.
