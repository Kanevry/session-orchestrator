# Bootstrap Fast Template

> Scaffold instructions for the Fast tier.
> Called from `skills/bootstrap/SKILL.md` Phase 3 when `CONFIRMED_TIER = fast`.

## What Fast Tier Creates

| File | Purpose |
|------|---------|
| `AGENTS.md` (every platform) | Project instruction file with `## Session Config` |
| `.gitignore` | Platform-appropriate minimal ignore rules |
| `README.md` | One-line stub with project name and description |
| `.orchestrator/bootstrap.lock` | Gate marker — committed to git |

Intentionally absent: `package.json`, frameworks, tests, CI config. The feature that follows brings its own stack.

Maintain the inherited `BOOTSTRAP_FILES` array and append every newly created
relative file at creation. Preserve existing owner files and never reset this
array when Fast is inherited by Standard or Deep.

## Step 1: Ensure Git Repo is Initialized

```bash
cd "$REPO_ROOT"
if [[ ! -d ".git" ]]; then
  git init
  echo "Git repo initialized."
fi
```

## Step 2: Generate AGENTS.md

**If `PATH_TYPE = public`:**

Defer entirely to `skills/bootstrap/public-fallback.md` — "Public Path — Fast Tier" section. That file is the single source of truth for Public-path instruction-file generation (claude init path for Claude Code, its `CLAUDE.md` output renamed to `AGENTS.md`; `_minimal` template synthesis for Codex/Cursor; Session Config injection). Do not duplicate its logic here.

**`claude init` overwrite guard:** `public-fallback.md` Fast Tier runs `claude init` only when
neither `AGENTS.md` nor a legacy `CLAUDE.md` exists (including empty files and links). This prevents
overwriting project-specific customisations on re-runs (issue #108).

After `public-fallback.md` completes AGENTS.md generation, continue to Step 2b to verify the Session Config block.

**If `PATH_TYPE = private`:**

For Standard/Deep inheritance, `private-contract.md` already rendered the
instruction file and stack into the repo. Preserve those files and continue
to Step 2b; use its quality-gate command mapping for missing Session Config
fields. Preserve the rendered README and `.gitignore` in subsequent Fast steps.
For a standalone Fast tier, no archetype is selected: use `public-fallback.md`'s
minimal Fast instruction-file generation and report `source: plugin-template`.

**Step 2b: Verify Session Config block.** After writing or updating AGENTS.md, check for the sentinel string `## Session Config`:

```bash
# A new tool call may have lost the directory selected in Step 1.
[[ -n "${REPO_ROOT:-}" ]] && CDPATH= cd -P -- "$REPO_ROOT" || exit 2
REPO_ROOT="$PWD"
[[ ! -L AGENTS.md && ( ! -e AGENTS.md || ( -f AGENTS.md && -r AGENTS.md ) ) ]] || exit 2
if [[ -f AGENTS.md ]] && grep -qx -e '## Session Config' -e $'## Session Config\r' AGENTS.md; then
  echo "Session Config block confirmed."
else
  # The existing German title also marks an installed rules block.
  _add_rules=yes
  if grep -qE "^## (Hard Rules|Harte Regeln)" AGENTS.md 2>/dev/null; then _add_rules=no; fi
  node --input-type=module - "${CLAUDE_PLUGIN_ROOT}" "$_add_rules" "${PATH_TYPE:-public}" "${CONFIRMED_ARCHETYPE:-}" <<'NODE' || exit 2
import { pathToFileURL } from 'node:url';
const [, , plugin, rules, pathType, archetype] = process.argv;
const { appendBootstrapInstructions, baselineGateLines } = await import(pathToFileURL(plugin + '/scripts/lib/baseline-archetypes.mjs').href);
try {
  const commands = pathType === 'private' && archetype
    ? baselineGateLines(JSON.parse(process.env.BOOTSTRAP_CONTRACT), archetype)
    : ['test-command: <detect per package-manager>', 'typecheck-command: <detect>', 'lint-command: <detect>'];
  const config = `
## Session Config

project-name: <PROJECT_NAME>
vcs: <VCS>
persistence: true
enforcement: warn   # strict | warn | off
waves: 5
agents-per-wave: 6
${commands.join('\n')}
recent-commits: 20
stale-branch-days: 7
skill-evolution:
  autonomy: off            # off | advisory | autonomous-gated — opt-in self-evolution (default off)
`;
  appendBootstrapInstructions(process.cwd(), { rules: rules === 'yes', config });
} catch (error) {
  console.error(error?.next ?? 'Check the instruction file and refresh any private bootstrap selection.');
  process.exitCode = 2;
}
NODE
fi
```

Private Standard and Deep use the exported `BOOTSTRAP_CONTRACT` from Select. Step 6.5 reads the catalog again for a new policy. If the source changes, compare the policy and Session Config before running gates. Preserve owner edits.

If `## Session Config` is present, confirm the 7 mandatory fields (per issue #182, enforced by `scripts/lib/config-schema.mjs`) plus `project-name` and `vcs` are present. Mandatory: `test-command`, `typecheck-command`, `lint-command`, `agents-per-wave`, `waves`, `persistence`, `enforcement`. If any are missing, append them.

**Config file selection by platform:** `AGENTS.md` on every platform (Claude Code, Codex CLI, Cursor IDE, Pi). Bootstrap writes no `CLAUDE.md` and no symlink to one. Claude Code reads `AGENTS.md` directly from v2.1.277 (v2.1.281 for Amazon Bedrock and telemetry-disabled sessions; before that those sessions read `CLAUDE.md` only). Where both files exist, Claude Code loads only `CLAUDE.md`, so a legacy `CLAUDE.md` is never kept beside `AGENTS.md`: consolidate into `AGENTS.md` (`git mv CLAUDE.md AGENTS.md`).

**Step 2c: Instruction-file budget lint.** After Step 2b confirms/repairs the Session Config block, run the raw-file-property lint against the freshly written instruction file:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/claude-md-budget-lint.mjs" --repo-root "$REPO_ROOT" --require-provenance --mode warn --json
```

`--mode warn` is deliberate at Anlage-time — the lint informs, the operator decides; it never blocks the scaffold. Interpret the JSON `violations[]`:
- `max-lines` — the instruction file is already over the lean-root ceiling. The ceiling's SSOT is the exported constant `DEFAULT_MAX_LINES` in `scripts/lib/claude-md-budget-lint.mjs` (read it, do not memorise it; `= 80` as of 2026-08-03), overridable per run with `--max-lines`. The budget counts **non-exempt effective lines**, not the raw `wc -l`: the runtime-critical `## Session Config` block is excluded, because it is machine-parsed configuration rather than trimmable prose and applying a raw-line ceiling to it was structurally unreachable (#959 — the ceiling was re-derived in these units at the same time). Recommend trimming to pointers per the lean-root convention (delegate detail to `README.md` / `.orchestrator/steering/` / `.claude/rules/*.md` — see this plugin's own root instruction file for a worked example of the pointer pattern; it **passes** this lint, 61 non-exempt of 209 raw lines against the ceiling of 80, measured 2026-08-03 at HEAD `730ee9d` — re-run the command above rather than trusting that number).
- `max-line-chars` — a single line exceeds the char ceiling (400 default); surface the line number for a quick manual wrap.
- `provenance-header` — line 1 lacks a `<!-- source: ...` attribution. On the `claude init` path (Public Fast Tier, Claude Code) this is a WARN only, never a hard failure — `claude init` output is not plugin-authored and has no reason to carry the plugin's provenance convention.

Report any violations to the user as part of the bootstrap summary; do not block or retry on them.

## Step 3: Generate .gitignore

Detect the platform from existing files in the repo root (best-effort, repo may be empty):

```bash
# Detection order — first match wins
if ls *.py pyproject.toml setup.py 2>/dev/null | head -1 | grep -q .; then STACK="python"
elif ls *.ts *.js package.json 2>/dev/null | head -1 | grep -q .; then STACK="node"
else STACK="generic"; fi
```

If absent, write `.gitignore` with the appropriate content and append `.gitignore`
to `BOOTSTRAP_FILES`. Preserve an existing file.

**Generic (no stack detected):**
```gitignore
# OS
.DS_Store
Thumbs.db

# Editor
.vscode/
.idea/
*.swp
*.swo

# Logs
*.log

# Environment
.env
.env.local
.env.*.local

# Session Orchestrator — per-session STATE only. The surrounding directories are
# NOT ignored: `/bootstrap` and `/bootstrap --sync-rules` vendor rule files into
# `.claude/rules/` (plus `.claude/loop.md`), and those are project content that
# belongs in review, in CI and in every clone. Ignoring the whole tree left them
# untracked and one `git clean -fdx` from gone.
.claude/STATE.md
.claude/wave-scope.json
.claude/filescopes/
.claude/metrics/
.claude/worktrees/
.claude/*.lock
.claude/settings.local.json
.codex/STATE.md
.cursor/STATE.md
```

**Node/TypeScript (append to generic):**
```gitignore
# Node
node_modules/
dist/
build/
.next/
coverage/
*.tsbuildinfo
```

**Python (append to generic):**
```gitignore
# Python
__pycache__/
*.py[cod]
*.egg-info/
.venv/
dist/
build/
.pytest_cache/
.mypy_cache/
.ruff_cache/
```

`.orchestrator/bootstrap.lock` must be committed, so keep the `.orchestrator/` directory eligible for version control.

<!-- @include _shared-template.md#store-lock-ignore -->
**Then ignore runtime artifacts and hook logs**, whether `.gitignore` was just written or already existed. Execute the bash block in [`_shared-template.md#store-lock-ignore`](_shared-template.md). It appends missing patterns for store locks, runtime locks and state, and the three exact hook-log paths. The block is idempotent and leaves a symlinked `.gitignore` alone. `bootstrap.lock`, `policy/`, `steering/` and the project ledgers stay versioned. Standard and Deep inherit this through their Fast steps.

## Step 3a: Install Canonical Rules

Vendor the canonical always-on rules from the plugin's `rules/` library into `$REPO_ROOT/.claude/rules/`. `rules/` is the single source of truth for every distributable rule — never `cp` a rule file from anywhere else.

`syncBootstrapRules` calls the canonical `scripts/lib/rules-sync.mjs` writer.
Standalone Fast uses ordinary plugin rules without private archetype selection;
inherited Fast passes the confirmed contract ID and records all created paths.

For an archetype exclusion, the writer removes only previous plugin copies. Required basenames stay selected.
The writer handles selected rules as follows.
- Missing → create
- Exists, plugin-owned (the `<!-- source: session-orchestrator plugin ... -->` header is on line 1, or is the first line after a line-1 frontmatter's closing `---` — `isPluginOwnedContent()`, #1449) and identical to what the sync would write → skip silently
- Exists, plugin-owned and stale → overwrite (the plugin copy is canonical)
- Exists WITHOUT that header → preserved untouched (a repo-private rule the operator authored)

Shell:
```bash
mkdir -p "$REPO_ROOT/.claude"
export PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT}" REPO_ROOT CONFIRMED_ARCHETYPE
RULES_RESULT=$(node --input-type=module <<'NODE'
import { pathToFileURL } from 'node:url';
const { syncBootstrapRules } = await import(pathToFileURL(`${process.env.PLUGIN_ROOT}/scripts/lib/baseline-archetypes.mjs`).href);
const result = await syncBootstrapRules({ repoRoot: process.env.REPO_ROOT,
  archetype: process.env.CONFIRMED_ARCHETYPE || undefined, minimal: !process.env.CONFIRMED_ARCHETYPE });
process.stdout.write(`${JSON.stringify(result)}\n`);
if (result.status === 'error') process.exitCode = 2;
NODE
) || exit 2
printf '%s\n' "$RULES_RESULT"
while IFS= read -r _file; do BOOTSTRAP_FILES+=("$_file"); done \
  < <(printf '%s\n' "$RULES_RESULT" | jq -r '.created[]' | tr -d '\r')
if [[ ! -e "$REPO_ROOT/.claude/loop.md" && ! -L "$REPO_ROOT/.claude/loop.md" ]]; then
  cp "${CLAUDE_PLUGIN_ROOT}/templates/_shared/loop.md" "$REPO_ROOT/.claude/loop.md"
  BOOTSTRAP_FILES+=(.claude/loop.md)
fi
```

The command prints a JSON report and exits non-zero on any error. At standalone
Fast tier the lock and selected ID are absent. The writer infers `docs-vault`
only if all three Session Config gate commands are each a lone `echo` of one
word or one quoted text. With an
unknown archetype, only allowlisted rules are skipped by the filter.
Report excluded plugin copies in `removed[]` to the operator. If
`archetype.source` is `inferred`, name the detected archetype (`archetype.id`)
and the rules it leaves out (`archetype-excluded` in `skipped[]`), also when
`removed[]` is empty; a wrong detection is fixed by setting the archetype in
`.orchestrator/bootstrap.lock`.
Inherited Fast delivers private required targets through the same writer.

Surface `errors[]` and `sanitizer[]` to the operator. `sanitizer[]` (issue #1098) carries `{file, line, kind, text}` records for citations that read fine inside the plugin repo and dangle once vendored (`repo-local-path`, `unresolvable-see-also`); the CLI also prints each to stderr as `rules-sync: sanitizer <kind> <file>:<line> — <text>`. **Report it, do not act on it automatically** — it never rewrites content and never changes the exit code, so a human decides whether the citation is a leak.

Why: PSA-003 destructive-command safeguards require every consumer repo to carry the parallel-sessions rule. See issue #155. The `loop.md` vendor gives bare `/loop` a repo-aware maintenance prompt (issue #633 Hebel 3).

Why one writer (issue #1060): a literal `cp` from a second source directory bypasses the pre-write validator AND lands a file carrying no provenance header. On the next `--sync-rules` a headerless file is classified as a repo-private override and preserved forever, so the plugin can never update it again — and whichever rival copy is smaller silently wins.

## Step 4: Generate README.md

If absent, write the stub below and append `README.md` to `BOOTSTRAP_FILES`.
Preserve an existing README.

```markdown
# <REPO_NAME>

<One-sentence description — same as used in AGENTS.md.>
```

Keep it minimal. One heading, one sentence. The feature that follows will expand it.

## Step 5: Create .orchestrator Directory and bootstrap.lock

```bash
mkdir -p "$REPO_ROOT/.orchestrator"
```

Write `.orchestrator/bootstrap.lock` **atomically** (mktemp + mv prevents a corrupt lock if the
process is interrupted mid-write):

```bash
_LOCK_CREATED=false
[[ -e "$REPO_ROOT/.orchestrator/bootstrap.lock" || -L "$REPO_ROOT/.orchestrator/bootstrap.lock" ]] || _LOCK_CREATED=true
_LOCK_TMP=$(mktemp "$REPO_ROOT/.orchestrator/bootstrap.lock.XXXXXX")
cat > "$_LOCK_TMP" << LOCK
# .orchestrator/bootstrap.lock
version: 1
tier: fast
archetype: null
timestamp: <current ISO 8601 UTC — e.g., 2026-04-16T09:30:00Z>
source: <claude-init | plugin-template>
plugin-version: <session-orchestrator plugin version — read from ${CLAUDE_PLUGIN_ROOT}/.claude-plugin/plugin.json .version field>
bootstrapped-at: <current ISO 8601 UTC — same value as timestamp; distinct field for age-validation probe>
LOCK
mv "$_LOCK_TMP" "$REPO_ROOT/.orchestrator/bootstrap.lock"
if [[ "$_LOCK_CREATED" = true ]]; then BOOTSTRAP_FILES+=(.orchestrator/bootstrap.lock); fi
```

Set `source`:
- `claude-init` if the instruction file contained `## Session Config` before Step 2b's sentinel check (i.e., `claude init` populated it)
- `plugin-template` if the sentinel was absent and the fallback path wrote the block

## Step 5b: Dispatcher Autonomy `off` (no question)

Write the committed block before the commit (#2230). A block that exists stays as it is.

```bash
export PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT}" REPO_ROOT
node --input-type=module <<'NODE' || exit 2
import { pathToFileURL } from 'node:url';
const from = (rel) => import(pathToFileURL(`${process.env.PLUGIN_ROOT}/scripts/lib/${rel}`).href);
const { writeDispatcherAutonomyBlock } = await from('config/dispatcher-autonomy-capture.mjs');
const { resolveInstructionFile } = await from('common.mjs');
const { detectPlatform, resolveConfigFile } = await from('platform.mjs');
const root = process.env.REPO_ROOT;
const prefer = resolveConfigFile(detectPlatform(root)) === 'AGENTS.md' ? 'agents' : 'claude';
const file = resolveInstructionFile(root, { prefer })?.path;
if (file) {
  const result = writeDispatcherAutonomyBlock({ claudeMdPath: file, autonomy: 'off' });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (result.error) process.exitCode = 1;
}
NODE
```

## Step 6: Initial Git Commit

Stage all created files and commit:

```bash
cd "$REPO_ROOT"
# Add only the files bootstrap created — no sweeping -u/-A to avoid catching pre-existing files
for _f in ${BOOTSTRAP_FILES[@]+"${BOOTSTRAP_FILES[@]}"}; do
  [[ -f "$_f" && ! -L "$_f" ]] && git add -- "$_f"
done
git commit -m "chore: bootstrap (fast)"
```

The commit message is fixed — do not vary it. It is the artifact that documents bootstrap provenance in `git log`.

## Step 7: Report Created Files

After the commit succeeds, output a concise summary:

```
Bootstrap (fast) complete. Created:
  AGENTS.md                             — Session Config with project-name, vcs
  .gitignore                            — <stack>-appropriate minimal rules
  README.md                             — one-line stub
  .claude/rules/parallel-sessions.md   — vendored PSA rule (issue #155)
  .orchestrator/bootstrap.lock          — version: 1, tier: fast
Committed: "chore: bootstrap (fast)"
```

Then return control to `SKILL.md` Phase 5.
