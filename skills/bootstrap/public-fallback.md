# Bootstrap Public Fallback

> Support file for `skills/bootstrap/SKILL.md`.
> Defines the Private vs. Public path decision and the Public path scaffold logic for all tiers.

## Step 1: Detect PATH_TYPE (Silent — No User Interaction)

Run the dependency-free local contract reader. It uses the existing configuration
resolvers, with precedence `SO_BASELINE_PATH` → matching named baseline →
`owner.yaml` `paths.baseline-path` → committed Session Config. Paths resolve
host-locally and are never written into the contract result.

```bash
BOOTSTRAP_CONTRACT=$(node "${CLAUDE_PLUGIN_ROOT}/scripts/baseline-archetypes.mjs" --repo "$REPO_ROOT") || exit 2
PATH_TYPE=$(printf '%s' "$BOOTSTRAP_CONTRACT" | node --input-type=module -e '
let input = ""; for await (const chunk of process.stdin) input += chunk;
process.stdout.write(JSON.parse(input).status);
')
export BOOTSTRAP_CONTRACT PATH_TYPE
```

| Reader outcome | Bootstrap behavior |
|----------------|--------------------|
| No configured baseline, empty value, or missing directory | `public`; use bundled templates |
| Existing baseline with valid reduced schema v1 export | `private`; retain `archetypes` and `selected` |
| Existing baseline directory without its `scripts/archetype-manifest.mjs` exporter (`reason: producer-missing`) | Abort with the sanitized reason and its `message`; tell the user which interface is missing and offer the two ways forward: migrate the baseline to the exporter contract ([`docs/baseline.md`](../../docs/baseline.md) § How bootstrap finds it) or unset the configured baseline path (`SO_BASELINE_PATH` / matching `owner.yaml` `baselines` entry / `paths.baseline-path` / `plan-baseline-path`) to run the public path. This is the user's decision — never silently downgrade to public. <!-- path-check: example --> |
| Existing baseline with invalid export, unsafe source (symlink, path escape), or producer failure | Abort; report the sanitized error reason |
| Valid private contract but no matching repository markers | `private`, `selected: null`; require selection for Standard/Deep |

Lookup is offline and read-only. A broken configured contract never silently
switches to a public archetype. `producer-missing` is the one reason with a
documented migration path (migrate or unconfigure, above); even then the public
path runs only after the user unsets the configured baseline. Missing
directories retain the established public fallback. Never guess a baseline path or fetch one automatically.

## Private Path

Read and execute [`private-contract.md`](private-contract.md): use its selection,
staged scaffold, command/CI expectations, and S99 rule projection. Keep
`CONFIRMED_ARCHETYPE` as the validated contract ID throughout the tier flow.
The optional remote rules fetch is only a public-path opt-in; a configured
private baseline supplies selected rules locally.

---

## Public Path

When `PATH_TYPE = public`, no `projects-baseline` is available. Use the plugin-bundled templates and platform-appropriate instruction-file generation described below. The only instruction file bootstrap writes is `AGENTS.md`, on every platform (Claude Code reads it directly from v2.1.277; v2.1.281 for Amazon Bedrock and telemetry-disabled sessions). Never write a `CLAUDE.md` or a symlink to one.

For each file newly created by these steps, append its relative filename to the
existing `BOOTSTRAP_FILES` array. This includes instruction files, minimal
README/gitignore files and each copied template file. Preserve the accumulated
array through inherited tiers; never append a directory or an existing owner
file just because it is present.

### Detect Platform

Use the active harness to choose the platform branch below. Use `PLATFORM = codex` on Codex and `PLATFORM = cursor` on Cursor. The default branch is `PLATFORM = claude`.

---

### Public Path — Fast Tier

#### If `PLATFORM = claude`

Run `claude init` to generate a base file, **but only if neither `AGENTS.md` nor a legacy `CLAUDE.md` already exists**.
Skipping when a file is present prevents `claude init` from overwriting project-specific
customisations on bootstrap re-runs or Upgrade Flow passes (issue #108). `claude init` writes
`CLAUDE.md`; bootstrap then renames it to `AGENTS.md` (the file-move is the only step that
touches the name, the content stays):

```bash
[[ -n "${REPO_ROOT:-}" ]] && CDPATH= cd -P -- "$REPO_ROOT" || exit 2
REPO_ROOT="$PWD"
for _file in AGENTS.md CLAUDE.md; do
  [[ ! -L "$_file" && ( ! -e "$_file" || -f "$_file" ) ]] || exit 2
done
if [[ ! -e "$REPO_ROOT/AGENTS.md" ]] && [[ ! -f "$REPO_ROOT/CLAUDE.md" ]]; then
  CLAUDE_INIT_STATUS=0
  claude init 2>/dev/null || CLAUDE_INIT_STATUS=$?
  if [[ -e CLAUDE.md || -L CLAUDE.md ]]; then
    # Leave incomplete output in place for inspection. Never replace a concurrent AGENTS.md.
    [[ "$CLAUDE_INIT_STATUS" == 0 && ! -L CLAUDE.md && -f CLAUDE.md && -s CLAUDE.md ]] || exit 2
    [[ ! -e AGENTS.md && ! -L AGENTS.md ]] && mv -n CLAUDE.md AGENTS.md && [[ ! -e CLAUDE.md ]] || exit 2
  fi
fi
```

If `claude init` exits 0 and produces a non-empty file, the renamed `AGENTS.md` is the base. Proceed to inject the Hard Rules block, then the Session Config block. A repo that already has only a legacy `CLAUDE.md` is left as is: the next block stops with exit 2 and prints the migration hint `git mv CLAUDE.md AGENTS.md`. Show it to the user (see `skills/_shared/instruction-file-resolution.md`).

**Inject `## Hard Rules` section** — append the canonical hard-rules content BEFORE the Session Config block, if neither title is present. `## Hard Rules` is current; `## Harte Regeln` is the pre-#2246 German title that existing consumer repos still carry, so accept both (a re-bootstrap must not duplicate the section):

```bash
[[ -n "${REPO_ROOT:-}" ]] && CDPATH= cd -P -- "$REPO_ROOT" || exit 2
REPO_ROOT="$PWD"
# With only a legacy CLAUDE.md, the writer below refuses and names the rename.
[[ ! -L AGENTS.md && ( ( -f AGENTS.md && -r AGENTS.md ) || ( ! -e AGENTS.md && -e CLAUDE.md ) ) ]] || exit 2
if ! grep -qE "^## (Hard Rules|Harte Regeln)" AGENTS.md 2>/dev/null; then
  node --input-type=module - "${CLAUDE_PLUGIN_ROOT}" <<'NODE' || exit 2
import { pathToFileURL } from 'node:url';
const { appendBootstrapInstructions } = await import(pathToFileURL(process.argv[2] + '/scripts/lib/baseline-archetypes.mjs').href);
try { appendBootstrapInstructions(process.cwd(), { rules: true }); }
catch (error) {
  if (error?.next) console.error(error.next);
  process.exitCode = 2;
}
NODE
fi
```

**Inject `## Session Config` section** — use Fast Step 2b to add a missing section. Resolve the following values for this repo:

```markdown
## Session Config

project-name: <REPO_NAME>
vcs: <detect: "gitlab" | "github" | "none" — see VCS detection below>
persistence: true
enforcement: warn   # strict | warn | off
waves: 5
agents-per-wave: 6
test-command: <detect per package-manager — e.g., "npm test">
typecheck-command: <detect — e.g., "npm run typecheck">
lint-command: <detect — e.g., "npm run lint">
recent-commits: 20
stale-branch-days: 7
```

Note: `plan-baseline-path` is intentionally omitted on the Public path. The 7 mandatory fields enforced by the Session Config validator (`scripts/lib/config-schema.mjs`, issue #182) are: `test-command`, `typecheck-command`, `lint-command`, `agents-per-wave`, `waves`, `persistence`, `enforcement`.

Use the template fallback only when init left neither instruction file. If it left incomplete output, stop for review. Keep an existing owner file and use Fast Step 2b for missing configuration.

#### If `PLATFORM = codex` or `PLATFORM = cursor` (also the fallback for Claude Code)

Use the minimal template to synthesize `AGENTS.md` on every platform:

1. Read `templates/_minimal/CLAUDE.md.tmpl` from the plugin root (the template file keeps its historical name; its output is written as `AGENTS.md`).
2. Substitute the following placeholders using repo context:

   | Placeholder | Source |
   |-------------|--------|
   | `{{PROJECT_TITLE}}` | `$REPO_NAME` (from `basename $(git rev-parse --show-toplevel)`) |
   | `{{PROJECT_DESCRIPTION}}` | One-sentence description derived from the user's first prompt — be concrete, not generic |
   | `{{STACK_LANGUAGE}}` | Detected from `ls` output: `*.py` / `pyproject.toml` → Python, `*.ts` / `*.js` / `package.json` → TypeScript, else "TBD" |
   | `{{STACK_PACKAGE_MANAGER}}` | `pnpm` for Node, `uv` for Python, else "TBD" |
   | `{{STACK_TEST_RUNNER}}` | `vitest` for Node, `pytest` for Python, else "TBD" |
   | `{{STACK_LINTER}}` | `eslint` for Node, `ruff` for Python, else "TBD" |
   | `{{CMD_DEV}}` | Infer from stack: `pnpm dev` / `uv run python src/main.py` / "TBD" |
   | `{{CMD_TEST}}` | `pnpm test` / `uv run pytest` / "TBD" |
   | `{{CMD_BUILD}}` | `pnpm build` / "N/A" / "TBD" |
   | `{{CMD_LINT}}` | `pnpm lint` / `uv run ruff check .` / "TBD" |
   | `{{CONVENTIONS}}` | Pull 3–5 lines from `git log -n 5 --oneline` if available, else "Follow existing project conventions." |
   | `{{HARD_RULES_TABLE}}` | Verbatim content of `templates/_shared/harte-regeln.md` (rules list, minus the provenance comment line and the `## Hard Rules` heading line — the template already carries the heading) |
   | `{{VCS}}` | See VCS detection below |
   | `{{PROJECT_NAME}}` | `$REPO_NAME` |
   | `{{PLAN_BASELINE_PATH}}` | Omit this entire line (remove the `plan-baseline-path: ...` line from output) |
   | `{{TEST_COMMAND}}` | Same as `{{CMD_TEST}}` |
   | `{{TYPECHECK_COMMAND}}` | `pnpm build` for TS, `false` otherwise |
   | `{{LINT_COMMAND}}` | Same as `{{CMD_LINT}}` |

3. Write the substituted output to `AGENTS.md` (Claude Code, Cursor, Codex CLI, Pi).

   Create the file with the harness's file-writing tool only if neither instruction file exists. Never append a template to an owner file. Never build it with a truncating shell redirect
   (`… > AGENTS.md`): the destructive guard denies `>` onto `AGENTS.md` and
   a legacy `CLAUDE.md` even when the file does not exist yet, and the denied call costs a
   turn (#2246).

**VCS detection:**

```bash
REMOTE_URL=$(git remote get-url origin 2>/dev/null || echo "")
if echo "$REMOTE_URL" | grep -q "gitlab"; then VCS="gitlab"
elif echo "$REMOTE_URL" | grep -q "github"; then VCS="github"
else VCS="none"; fi
```

Also substitute README and gitignore from `_minimal` templates. Leave a `README.md` or `.gitignore` that already exists as it is:

- Copy `templates/_minimal/README.md.tmpl` → `README.md`, substituting:
  - `{{PROJECT_TITLE}}` → `$REPO_NAME`
  - `{{PROJECT_DESCRIPTION}}` → one-sentence description from user prompt
  - `{{USAGE_INSTRUCTIONS}}` → "TBD — add usage instructions here."
  - `{{DEVELOPMENT_INSTRUCTIONS}}` → "TBD — add development instructions here."
  - `{{LICENSE}}` → "MIT" (default) — user may change
- Copy `templates/_minimal/gitignore.tmpl` → `.gitignore` as-is (no placeholders to substitute)

---

### Public Path — Standard Tier

1. **Resolve archetype** from `CONFIRMED_ARCHETYPE` (set by `intensity-heuristic.md` or user selection in Phase 2 of SKILL.md):

   | Archetype | Template Directory |
   |-----------|-------------------|
   | `static-html` | `templates/static-html/` |
   | `node-minimal` | `templates/node-minimal/` |
   | `nextjs-minimal` | `templates/nextjs-minimal/` |
   | `python-uv` | `templates/python-uv/` |

   If `CONFIRMED_ARCHETYPE` is `null` or unset, default to `node-minimal`.

   This table is the shared public archetype catalog: `/plan new` reads its IDs on the public path (`skills/plan/mode-new.md` Phase 0) — add or remove an archetype here, not there.

2. **Create the missing files** of the template directory in `$REPO_ROOT`:

   Never copy the directory over the repository and never walk the repository. Only a file that does not
   exist yet is created. Every existing file keeps its bytes, committed or not. The block at the end of
   step 3 does both steps: it reads the template, fills it in memory and then creates the missing files.
   It follows no link: a template link stops it, and nothing is written through a linked folder of the
   repository (issue #108 — CWE-22 symlink traversal). If it fails midway, it removes what it created.

3. **Substitute placeholders** in the template text, never in a file of the repository. These placeholders are used across archetype templates:

   | Placeholder | Source / Default |
   |-------------|-----------------|
   | `{{PROJECT_NAME}}` | `$REPO_NAME` (slugified: lowercase, hyphens for spaces) |
   | `{{PROJECT_TITLE}}` | `$REPO_NAME` (title-cased: first letter of each word capitalised) |
   | `{{PROJECT_DESCRIPTION}}` | One-sentence description from user prompt |
   | `{{DESCRIPTION}}` | Same as `{{PROJECT_DESCRIPTION}}` (alias used in some templates) |
   | `{{VCS}}` | `gitlab` / `github` / `none` (from VCS detection above) |
   | `{{LICENSE}}` | `MIT` (default — user may change after bootstrap) |
   | `{{USAGE_INSTRUCTIONS}}` | `TBD — add usage instructions here.` |
   | `{{DEVELOPMENT_INSTRUCTIONS}}` | `TBD — add development instructions here.` |
   | `{{STACK_LANGUAGE}}` | `Python` for python-uv, `TypeScript` for node/nextjs, `HTML/CSS/JS` for static-html |
   | `{{STACK_PACKAGE_MANAGER}}` | `uv` for python-uv, `pnpm` for node/nextjs, `none` for static-html |
   | `{{STACK_TEST_RUNNER}}` | `pytest` for python-uv, `vitest` for node/nextjs, `none` for static-html |
   | `{{STACK_LINTER}}` | `ruff` for python-uv, `eslint` for node/nextjs, `none` for static-html |
   | `{{CMD_DEV}}` | `uv run python src/main.py` for python-uv, `pnpm dev` for nextjs, `pnpm build` for node-minimal, `open index.html` for static-html |
   | `{{CMD_TEST}}` | `uv run pytest` for python-uv, `pnpm test` for node/nextjs, `(none)` for static-html |
   | `{{CMD_BUILD}}` | `(N/A)` for python-uv, `pnpm build` for node/nextjs, `(none)` for static-html |
   | `{{CMD_LINT}}` | `uv run ruff check .` for python-uv, `pnpm lint` for node/nextjs, `(none)` for static-html |
   | `{{CONVENTIONS}}` | Pull 3–5 lines from `git log -n 5 --oneline` if available, else `Follow existing project conventions.` |
   | `{{TEST_COMMAND}}` | Same value as `{{CMD_TEST}}` |
   | `{{TYPECHECK_COMMAND}}` | `pnpm build` for TS archetypes (node/nextjs), `false` for python-uv and static-html |
   | `{{LINT_COMMAND}}` | Same value as `{{CMD_LINT}}` |
   | `{{PLAN_BASELINE_PATH}}` | Remove the line entirely (Public path — no baseline) |

   Run the next three blocks in ONE Bash call and set `REPO_ROOT`, `REPO_NAME`, `CONFIRMED_ARCHETYPE`, `PROJECT_DESCRIPTION` and `VCS` at its start: shell variables do not survive between calls.

   Derive `PROJECT_TITLE` from `REPO_NAME` by title-casing (replace hyphens/underscores with spaces, capitalise each word):

   ```bash
   PROJECT_SLUG=$(echo "$REPO_NAME" | tr '[:upper:]' '[:lower:]' | tr ' ' '-')
   PROJECT_TITLE=$(echo "$REPO_NAME" | tr '_-' '  ' | awk '{for(i=1;i<=NF;i++) $i=toupper(substr($i,1,1)) tolower(substr($i,2)); print}')
   ```

   Set archetype-specific values before substitution:

   ```bash
   case "$CONFIRMED_ARCHETYPE" in
     python-uv)
       STACK_LANGUAGE="Python"; STACK_PKG="uv"; STACK_TEST="pytest"; STACK_LINT="ruff"
       CMD_DEV="uv run python src/main.py"; CMD_TEST="uv run pytest"
       CMD_BUILD="N/A"; CMD_LINT="uv run ruff check ."
       TYPECHECK_CMD="false"
       ;;
     nextjs-minimal)
       STACK_LANGUAGE="TypeScript"; STACK_PKG="pnpm"; STACK_TEST="vitest"; STACK_LINT="eslint"
       CMD_DEV="pnpm dev"; CMD_TEST="pnpm test"
       CMD_BUILD="pnpm build"; CMD_LINT="pnpm lint"
       TYPECHECK_CMD="pnpm build"
       ;;
     node-minimal)
       STACK_LANGUAGE="TypeScript"; STACK_PKG="pnpm"; STACK_TEST="vitest"; STACK_LINT="eslint"
       CMD_DEV="pnpm build"; CMD_TEST="pnpm test"
       CMD_BUILD="pnpm build"; CMD_LINT="pnpm lint"
       TYPECHECK_CMD="pnpm build"
       ;;
     static-html)
       STACK_LANGUAGE="HTML/CSS/JS"; STACK_PKG="none"; STACK_TEST="none"; STACK_LINT="none"
       CMD_DEV="open index.html"; CMD_TEST=""; CMD_BUILD=""; CMD_LINT=""
       TYPECHECK_CMD="false"
       ;;
   esac

   CONVENTIONS=$(git -C "$REPO_ROOT" log -n 5 --oneline 2>/dev/null | head -5 || echo "Follow existing project conventions.")
   ```

   Create the files:

   ```bash
   TMPL_DIR="${CLAUDE_PLUGIN_ROOT}/templates/$CONFIRMED_ARCHETYPE"
   CREATED_LIST=$(mktemp)
   python3 -I - "$TMPL_DIR" "$REPO_ROOT" "$CREATED_LIST" \
     "$PROJECT_SLUG" "$PROJECT_TITLE" "$PROJECT_DESCRIPTION" "$VCS" \
     "$STACK_LANGUAGE" "$STACK_PKG" "$STACK_TEST" "$STACK_LINT" \
     "$CMD_DEV" "$CMD_TEST" "$CMD_BUILD" "$CMD_LINT" \
     "$CONVENTIONS" "$TYPECHECK_CMD" <<'PYEOF' || exit 1
import os
import re
import sys

(tmpl_dir, repo_root, created_list,
 slug, title, description, vcs,
 stack_lang, stack_pkg, stack_test, stack_lint,
 cmd_dev, cmd_test, cmd_build, cmd_lint,
 conventions, typecheck_cmd) = sys.argv[1:]

values = {
    'PROJECT_NAME': slug, 'PROJECT_TITLE': title,
    'PROJECT_DESCRIPTION': description, 'DESCRIPTION': description,
    'VCS': vcs, 'LICENSE': 'MIT',
    'USAGE_INSTRUCTIONS': 'TBD — add usage instructions here.',
    'DEVELOPMENT_INSTRUCTIONS': 'TBD — add development instructions here.',
    'STACK_LANGUAGE': stack_lang, 'STACK_PACKAGE_MANAGER': stack_pkg,
    'STACK_TEST_RUNNER': stack_test, 'STACK_LINTER': stack_lint,
    'CMD_DEV': cmd_dev, 'CMD_TEST': cmd_test,
    'CMD_BUILD': cmd_build, 'CMD_LINT': cmd_lint,
    'CONVENTIONS': conventions, 'TEST_COMMAND': cmd_test,
    'TYPECHECK_COMMAND': typecheck_cmd, 'LINT_COMMAND': cmd_lint,
}


def fill(text):
    # A line with the baseline path goes away: the public path has none.
    lines = [line for line in text.splitlines(keepends=True) if '{{PLAN_BASELINE_PATH}}' not in line]
    return re.sub(r'\{\{([A-Z_]+)\}\}', lambda m: values.get(m.group(1), m.group(0)), ''.join(lines))


def is_free(relative):
    # A linked folder can point outside the repository: treat everything below it as taken.
    *folders, name = relative.split(os.sep)
    path = repo_root
    for folder in folders:
        path = os.path.join(path, folder)
        if os.path.islink(path) or (os.path.exists(path) and not os.path.isdir(path)):
            return False
    return not os.path.lexists(os.path.join(path, name))


# Read and fill the whole template before the first write.
template = []
for folder, folders, names in os.walk(tmpl_dir):
    folders.sort()
    for name in sorted(names + folders):
        source = os.path.join(folder, name)
        if os.path.islink(source):
            sys.exit('template holds a link, nothing written: ' + source)
        if name in folders:
            continue
        with open(source, encoding='utf-8', newline='') as fh:
            text = fill(fh.read())
        template.append((os.path.relpath(source, tmpl_dir).replace('__PROJECT_NAME__', slug), text))
if not template:
    sys.exit('no template files, nothing written: ' + tmpl_dir)

missing = [(relative, text) for relative, text in template if is_free(relative)]
created = []
try:
    for relative, text in missing:
        target = os.path.join(repo_root, relative)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        # 'x' refuses a file that appeared in the meantime.
        with open(target, 'x', encoding='utf-8', newline='') as fh:
            created.append(target)
            fh.write(text)
    with open(created_list, 'wb') as fh:
        fh.write(b''.join(os.fsencode(relative) + b'\0' for relative, _ in missing))
except BaseException:
    for target in created:
        os.remove(target)
    raise

done = {relative for relative, _ in missing}
for relative, _ in template:
    print(('created ' if relative in done else 'kept    ') + relative)
PYEOF
   while IFS= read -r -d '' file; do BOOTSTRAP_FILES+=("$file"); done < "$CREATED_LIST"
   ```

   Carry every `created` line over to `BOOTSTRAP_FILES` of the later calls, or the file is missing in the commit.

   Tell the user which files were kept. A kept `package.json` or `pyproject.toml` may lack the scripts the
   Session Config names: name the missing ones, do not add them.

4. **python-uv only: source directory.** Nothing to rename. Step 3 creates `src/__PROJECT_NAME__/` of the template as `src/<project_slug>/`.

5. **Tier-specific extensions:** After copying and substituting, continue with `standard-template.md` Standard-specific steps (S1–S6 for the matched archetype). Those steps write additional tooling files (`.editorconfig`, expanded README, etc.) and tier-gate correctly — they already know the archetype from `CONFIRMED_ARCHETYPE`.

---

### Public Path — Deep Tier

Follow all Standard tier steps above (including archetype template copy + substitution + python-uv rename), then continue with `deep-template.md` Deep-specific steps (D1–D6 for VCS-conditional CI, CODEOWNERS, CHANGELOG, issue templates, MR/PR template, branch protection).

The deep-template steps already reference `VCS` and `CONFIRMED_ARCHETYPE` — they integrate correctly without modification.

---

## Source Value for bootstrap.lock

After the Public path scaffold completes, set `source` for the lock file:

| Condition | `source` value |
|-----------|---------------|
| `claude init` ran successfully (Claude Code Fast path) | `claude-init` |
| Plugin template copied (any other case) | `plugin-template` |

This value is passed back to SKILL.md Phase 4 for writing `.orchestrator/bootstrap.lock`.
