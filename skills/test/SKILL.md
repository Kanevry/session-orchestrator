---
name: test
description: Agentic end-to-end test orchestrator — drive web/macOS flows, evaluate UX rubric, reconcile issues
user-invocable: true
argument-hint: "[e2e|ux] [scope|profile-name] [--target-kind live|production-build|dev-server] [--target-url <url>] [--since <git-ref>] [--full]"
model: inherit
---

# Test

> **Plugin root:** `${CLAUDE_PLUGIN_ROOT}`. Where unreplaced (Read tool, Codex, Cursor, Pi), resolve two levels above this file's directory and write that absolute path literally in commands.

Raw arguments: **$ARGUMENTS** ("the test arguments" after mode choice). On Claude Code read `${CLAUDE_PLUGIN_ROOT}/.claude-plugin/plugin.json` as `pluginManifest` for the `ux-grill` call; never use another installation.

## Mode Shortcut (`ux` / `e2e`)

Check only a leading `ux` or `e2e`, once:
1. From the confirmed project root, call `loadProfiles()` (`scripts/lib/profiles/registry.mjs`) on `.orchestrator/policy/test-profiles.json` and `getProfile(reg.profiles, token)` for an exact key. Only `FILE_NOT_FOUND` confirms absence; stop on broken links, invalid data, unreadable paths, or uncertainty.
2. Skip shortcuts if the key exists, or if `ux` has any `--` flag (including `--dry-run`). Two bare positional arguments: stop and ask for `/test --profile <name>` or `/ux-grill [url|manifest]`.
3. Only when absent or unmatched:
   - `ux`: call `${pluginManifest.name}:ux-grill` via `Skill` with args after `ux` (fallback: read `skills/ux-grill/SKILL.md`). Stop here.
   - `e2e`: drop that leading token; keep the rest as the test arguments.

## Invocation

Parse per § Argument Validation, resolve per § Argument Precedence Resolution, then pass § Handoff Contract to `skills/test-runner/SKILL.md`.

## Argument Validation

`--profile ux` and `--profile e2e` always request profiles. Recognized flags:
- `--target <name>` → `target`, `explicit_target = true`
- `--target-kind live|production-build|dev-server` → `target_kind`. Invalid/missing value forces `dev-server` and `target_url = "unknown"` (never consume next flag). Absent: keep explicit operator statement, else `undefined`.
- `--target-url <url>` → `target_url`. Missing value → `unknown` (never consume next flag).
- `--profile <name>` → `profile`, `explicit_profile = true`
- `--dry-run` → `dry_run = true`
- `--since <git-ref>` → `since_ref`
- `--full` → `full_scan = true`
- `[scope]` → bare positional treated as `profile`

If BOTH `--since` and `--full` are present, stop:
```
Error: Cannot use --since with --full. Provide one, not both.
```

For any unrecognized `--*` flag, print and continue with valid args:
```
Unknown flag '<flag>'. Recognized flags: --target <name>, --target-kind live|production-build|dev-server, --target-url <url>, --profile <name>, --dry-run, --since <git-ref>, --full.
```

## Argument Precedence Resolution

First match wins per variable:
1. Explicit `--target` / `--profile`
2. Bare positional token → `profile`
3. Session Config `test-runner.default-profile` → `profile`
4. Neither resolved → run § Profile Selection

Unset variables stay `undefined` for `skills/test-runner/SKILL.md`.

## Profile Selection

Run only when steps 1–3 produced neither `target` nor `profile`:

```
AskUserQuestion({
  questions: [{
    question: "Which test profile should be run?",
    header: "Profil",
    options: [
      { label: "smoke (Recommended)", description: "Quick sanity pass — key flows, axe critical/serious, console errors. Fastest; run first." },
      { label: "full", description: "All checks at full depth — slower, used before release." },
      { label: "a11y", description: "Accessibility-focused pass — axe-core exhaustive scan." },
      { label: "onboarding", description: "Onboarding step-count + Liquid Glass conformance checks." }
    ],
    multiSelect: false
  }]
})
```

Set selection as `profile`.

## Handoff Contract

Read `skills/test-runner/SKILL.md` under the plugin root and follow it — do NOT call via `Skill` (`disable-model-invocation: true`); substitute the absolute plugin path for `${CLAUDE_PLUGIN_ROOT}`. Pass these eight arguments in context (do not reconstruct them in test-runner):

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
