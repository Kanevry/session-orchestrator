# Instruction File Resolution

> Single source of truth for how skills, scripts, hooks, and commands locate the per-repo project-instruction file.
> `AGENTS.md` is the canonical project-instruction file. A legacy `CLAUDE.md` is still read. Pick one, never both, never merged.

## Why this rule exists

The session-orchestrator plugin is consumed by four platforms (see `skills/_shared/platform-tools.md`):

- **All platforms (Claude Code, Cursor IDE, Codex CLI, Pi)** — the canonical instruction file is `AGENTS.md` (owner directive 2026-12-01, #2387). Bootstrap writes only `AGENTS.md`: no `CLAUDE.md`, no symlink.
- **Legacy:** a repo with only `CLAUDE.md` is still read. The session-start probe `instruction-file` recommends `git mv CLAUDE.md AGENTS.md`, at most once per 7 days per repo.
- **Claude Code minimum version:** reading `AGENTS.md` directly requires v2.1.277; before v2.1.281 some sessions (Amazon Bedrock, telemetry disabled) read `CLAUDE.md` only (code.claude.com/docs/en/memory § AGENTS.md, measured 2026-12-06).

Downstream consumers that hardcode one of the two names silently exclude every repo using the other (issue #33). Every site that resolves the project-instruction file therefore goes through the rule below and accepts both names.

## Resolution rule (precedence)

Apply these steps in order against the repo root. Stop at the first hit. Never merge results from both files.

1. If `<repoRoot>/CLAUDE.md` exists **and is non-empty** (size > 0 bytes) → use it. `kind = 'claude'`. (`resolveInstructionFile()` keeps this CLAUDE.md-first order; it is what Claude Code loads when both files exist.)
2. Else if `<repoRoot>/AGENTS.md` exists **and is non-empty** → use it. `kind = 'agents'`.
3. Else → no instruction file detected. The caller decides how to handle this (gate-closed, warn, skip, etc.).

**Invariants:**

- **Both files present:** on Claude Code / Cursor the resolver reads `CLAUDE.md` (Claude Code loads only `CLAUDE.md` then; default setting `claude-md-or-agents-md`); on Codex CLI / Pi it reads `AGENTS.md`. Never merge, never read both.
- **A second file harms:** with both present Claude Code ignores `AGENTS.md`, so the migration hint recommends consolidating into `AGENTS.md` (`git mv CLAUDE.md AGENTS.md`), not keeping two.
- Active platform config readers prefer the native platform file when `SO_PLATFORM` is set (`AGENTS.md` for Codex CLI / Pi). Generic artifact resolution via `resolveInstructionFile()` keeps the `CLAUDE.md`-first order above. A reader that follows the active host calls `resolveInstructionFile(root, { prefer: instructionPreference(root) })`, with `instructionPreference()` from `scripts/lib/platform.mjs`.
- Byte-identical generated copies (this repo generates `AGENTS.md` from `CLAUDE.md`, see below) are harmless; flipping this repo to `AGENTS.md`-canonical is a separate follow-up (#2387 point 5).
- Empty files are treated as absent. A zero-byte placeholder must not block detection of the alias.
- Never read both files as sources. Never concatenate or cross-validate them — the SSOT is whichever the rule selects. The only comparison is the `instruction-file` probe's byte check, which reports a differing pair (Claude Code would ignore `AGENTS.md`) and never merges anything.
- The resolved kind (`claude` | `agents`) is part of the contract. Consumers that report paths in JSON output (e.g., `skills/claude-md-drift-check/checker.mjs`) must surface the resolved path so users on either platform can audit the result.

## Interaction with the root `AGENTS.md` this repo now ships

Since the cross-harness portable surface landed, this repo carries BOTH files at its root. That does not weaken the rule above — it is what makes the rule safe to hold while still serving foreign readers:

- **Our own readers still never read both.** `resolveInstructionFile()` picks exactly one (`CLAUDE.md` first when both exist), and every consumer listed below goes through it. Nothing merges, diffs, or cross-validates the two as sources.
- **The root `AGENTS.md` exists for FOREIGN readers**, not for ours. 7 of 8 surveyed harnesses (Codex CLI, Cursor, Copilot CLI, OpenCode, Amp, Kiro, …) read `AGENTS.md`. Claude Code reads `CLAUDE.md`; Copilot CLI and Cursor read both (Cursor per its rules help, checked 2026-10-21; the 2026-09-06 survey had it as `AGENTS.md` only). Without a root `AGENTS.md` this repo's `## Session Config` was unreachable from six of them.
- **It is byte-identical by construction, and generated.** `scripts/generate-agents-skills.mjs` copies `CLAUDE.md` verbatim; `--check` (wired into `scripts/validate-plugin.mjs`) fails CI on any divergence. **Never edit `AGENTS.md`** — edit `CLAUDE.md` and regenerate. A consumer repo may instead symlink it; both shapes are accepted by the drift gate.
- **Why a copy and not a symlink here:** `package.json` `files[]` does not publish `CLAUDE.md`, so a symlink would be DANGLING in the npm tarball; and `core.symlinks` defaults to false on Windows without Developer Mode, where git materialises the link as a 10-byte regular file containing the literal text `CLAUDE.md` — a pointer with no Session Config, which is precisely the failure this file guards against.
- **The invariant is "the two cannot disagree", not "exactly one file exists."** `claude-md-drift-check` Check 7 (`vault-dir-parity`) enforces it: alias-by-construction → parity satisfied; two independent files that diverge → error. Check 9's probe 2a uses the same predicate so a defect in `CLAUDE.md` is never reported twice.

## Reference implementations

### Bash one-liner (matches `skills/_shared/bootstrap-gate.md` style)

```bash
REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
if   [[ -s "$REPO_ROOT/CLAUDE.md" ]]; then CONFIG_FILE="$REPO_ROOT/CLAUDE.md";  CONFIG_KIND="claude"
elif [[ -s "$REPO_ROOT/AGENTS.md" ]]; then CONFIG_FILE="$REPO_ROOT/AGENTS.md";  CONFIG_KIND="agents"
else CONFIG_FILE=""; CONFIG_KIND=""
fi
```

`-s` (`size > 0 and exists`) collapses the existence + non-empty checks into a single test, matching the bootstrap gate convention.

### Node.js helper

Use `resolveInstructionFile(repoRoot)` from `scripts/lib/common.mjs`:

```js
import { resolveInstructionFile, findProjectRoot } from './scripts/lib/common.mjs';

const result = resolveInstructionFile(findProjectRoot());
// result is one of:
//   { path: '/abs/path/to/CLAUDE.md', kind: 'claude', other: '/abs/path/to/AGENTS.md' | null }
//   { path: '/abs/path/to/AGENTS.md', kind: 'agents', other: null }
//   null
```

Signature: `resolveInstructionFile(repoRoot?: string): { path: string, kind: 'claude' | 'agents', other: string | null } | null`. The additive `other` field is the path of the second, non-empty instruction file when both exist, else `null`; callers use it for the consolidation hint and still read only `path`. When `repoRoot` is omitted, it falls back to `findProjectRoot()` from the same module.

## Out of scope

These patterns are **explicitly NOT supported** to keep the SSOT clean. Adopting them would dilute the alias contract without solving a documented user problem.

- **Hierarchical / subdir `CLAUDE.md` overrides** (Warp pattern). Verification: `0 / 14` `01-projects/*` repos in the meta-vault use a subdir `CLAUDE.md`. Revisit only if a monorepo consumer files concrete demand.
- **`.cursorrules`** — Cursor IDE reads `AGENTS.md` (and `CLAUDE.md`) (see `skills/_shared/platform-tools.md` § Config File). No separate file.
- **`.windsurfrules` / `.clinerules` / `WARP.md` / arbitrary editor-local rule files.** Adding more aliases multiplies the surface and creates ambiguous precedence. Stick to the two-file alias.

## Sites consuming this rule

Every site that reads or references the project-instruction file links here instead of restating the precedence. The current surface (issue #33 sweep) covers:

- `skills/` — `claude-md-drift-check/`, `wave-executor/wave-loop.md`, `vault-mirror/SKILL.md`, `vault-sync/SKILL.md` + `validator.mjs`, `plan/{mode-new,mode-feature,SKILL}.md`, `session-end/{SKILL,drift-operations,phase-3-2-docs-verification}.md`, `session-start/{SKILL,phase-8-5-express-path,phase-2-5-docs-planning}.md`, `docs-orchestrator/SKILL.md`, `discovery/probes-session.md`, `evolve/SKILL.md`, `_shared/{bootstrap-gate,config-reading}.md`.
- `scripts/` — `lib/common.mjs` (this helper), any future readers of repo-root instruction files.
- `commands/` — any user-facing command help that names the config file.
- `hooks/` — `post-edit-validate.mjs` reads the config file for `typecheck-command`. `enforce-scope.mjs` uses the enforcement settings carried in `wave-scope.json`.
- `tests/` — `tests/skills/instruction-file-alias-coverage.test.mjs` enforces that every site listing `CLAUDE.md` also names `AGENTS.md` (or is on its documented exception list).

When adding a new consumer, update the sweep test exception list **only** if the omission of `AGENTS.md` is intentional (e.g., a banner string that names a specific platform). Default to mentioning both.
