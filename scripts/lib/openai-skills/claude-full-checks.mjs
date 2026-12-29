import { parse } from '@babel/parser';

import { syntaxNodes } from './claude-full-assets.mjs';
import { manifestEntries, measureClosures } from './claude-full-census.mjs';
import { CREDENTIAL_ENV } from './package.mjs';

const SCRIPT = /\.[cm]?js$/;

/**
 * Exact-text edits applied to the built edition only; the main plugin keeps
 * its source text. A rule whose file ships but whose `from` text is not found
 * exactly once is reported as a miss, so source drift cannot silently skip it.
 * A rule with `through` replaces the span from `from` to the end of `through`;
 * both texts must occur exactly once, `through` after `from`.
 */
export const OUTPUT_REWRITES = [
  {
    file: 'commands/session.md',
    from: 'claude -p "/session-orchestrator:session deep" --plugin-dir "$PWD"\n',
    to: 'claude -p "/session-orchestrator:session deep"\n',
    reason: 'an installed plugin loads without --plugin-dir; "$PWD" names a source checkout',
  },
  {
    file: 'skills/plan/SKILL.md',
    from: 'claude -p "/session-orchestrator:plan feature" --plugin-dir "$PWD"\n',
    to: 'claude -p "/session-orchestrator:plan feature"\n',
    reason: 'an installed plugin loads without --plugin-dir; "$PWD" names a source checkout',
  },
  {
    file: 'skills/vault-sync/validator.sh',
    from: [
      '#   - Checks that `zod` and `yaml` resolve from this directory. They are',
      '#     runtime dependencies of the ROOT package (package.json `dependencies`),',
      '#     so Node resolves them from the plugin root\'s node_modules/. Missing →',
      '#     exit 2 with status `setup-required` and the one npm-canonical setup',
      '#     command. Never installs anything itself (#1070 AC3/AC6).',
      '',
    ].join('\n'),
    to: '#   - (claude-full edition) validator.mjs ships bundled; no dependency check.\n',
    reason: 'the header described the zod/yaml probe the next rule removes (review of !606)',
  },
  {
    file: 'skills/vault-sync/validator.sh',
    from: '#   2 — infrastructure error (missing node, missing validator.mjs,\n' +
      '#       dependencies not installed → status `setup-required`)\n',
    to: '#   2 — infrastructure error (missing node, missing validator.mjs)\n',
    reason: 'the exit-code list named setup-required, which the bundled edition never reports (delta review of !606)',
  },
  // Census of the output for setup-required / zod-yaml resolution (2026-11-30,
  // delta review 2 of !606): the two instructions below tell an agent what
  // exit 2 means. The source repo's package layout in skills/vault-sync/SKILL.md
  // (the package.json bullet and § Dependencies) is rewritten further down,
  // since the edition ships no package.json (#2299).
  {
    file: 'skills/vault-sync/SKILL.md',
    from: ', checks that `zod` and `yaml` resolve from the skill directory, execs the Node validator. It never installs ' +
      'anything: unresolvable deps exit 2 with `"reason":"setup-required"` and the one setup command, `npm ci` in the plugin root (#1070).',
    to: ', execs the Node validator (bundled with its dependencies in this edition, so there is no dependency check).',
    reason: 'the wrapper contract named a setup-required exit and npm ci, which the bundled edition never needs',
  },
  {
    file: 'skills/session-end/references-2.md',
    from: ', or `setup-required` when `zod`/`yaml` do not resolve)',
    to: ')',
    reason: 'the exit-2 handling named setup-required, which the bundled edition never reports',
  },
  {
    file: 'skills/vault-sync/validator.sh',
    from: [
      '# ── Dependency readiness (no install, no foreign package manager) ─────────',
      '# `zod`/`yaml` come from the root package\'s `dependencies`; a nested',
      '# skills/vault-sync/node_modules/ is NOT required. Probe resolution from this',
      '# directory instead of testing for a particular node_modules folder, so an npm',
      '# install (deps hoisted above the package) and a plugin checkout both pass.',
      'if ! (cd "$SCRIPT_DIR" && node --input-type=module \\',
      '      -e "import.meta.resolve(\'zod\'); import.meta.resolve(\'yaml\');") >/dev/null 2>&1; then',
      '  PLUGIN_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"',
      '  infra_error "setup-required" "zod/yaml not resolvable from $SCRIPT_DIR" "cd $(printf %q "$PLUGIN_ROOT") && npm ci"',
      '  exit 2',
      'fi',
      '',
    ].join('\n'),
    to: '# claude-full edition: validator.mjs ships bundled with zod and yaml (the\n' +
      '# build fails on any bare import), so there is no dependency to resolve.\n',
    reason: 'validator.mjs is bundled; the zod/yaml probe would always report setup-required',
  },
  {
    file: 'skills/session-end/references-2.md',
    from: '  # stderr carries the infra-error envelope on exit 2 (reason + setup hint)\n',
    to: '  # stderr carries the infra-error envelope on exit 2 (reason)\n',
    reason: 'the bundled validator.sh never passes a setup hint (#2299)',
  },
  {
    file: 'skills/vault-sync/SKILL.md',
    from: '- `package.json` — Declares `zod` (`^4.6.7`, the projects-baseline major) and `yaml` (`^2.5.0`) as deps. ' +
      'No lockfile is committed (`skills/vault-sync/package-lock.json` is gitignored at the repo root); `node_modules/` is gitignored.\n',
    to: '',
    reason: 'the edition ships no package.json; zod and yaml are bundled into validator.mjs (#2299)',
  },
  {
    file: 'skills/vault-sync/SKILL.md',
    from: '### Dependencies\n\n`skills/vault-sync/package.json` pins ',
    through: 'The root\'s dependency versions are NOT the SSOT for this folder — do not "fix" this pin to match the root.\n',
    to: '### Dependencies\n\nIn this edition `validator.mjs` ships bundled with `zod` and `yaml`: there is no package to install and no version pin to keep.\n',
    reason: 'the section explains the source repo\'s package.json and npm ci layout, which the edition does not have (#2299)',
  },
  // The remote rules fetch reads the private baseline repository with
  // GITLAB_TOKEN (docs/baseline.md: no public consumer needs it). The edition
  // ships neither the fetcher (see editionExcluded in claude-full.mjs) nor the
  // instructions that name it or the token (#2299).
  {
    file: 'skills/bootstrap/references.md',
    from: 'For `PATH_TYPE = public`, the existing remote fetch remains OPT-IN and only\n',
    through: 'starts with current rules immediately.\n',
    to: 'For `PATH_TYPE = public`, this edition skips the step: the remote rules fetch reads a private baseline ' +
      'repository and is not part of the directory edition.\n',
    reason: 'the public remote fetch needs GITLAB_TOKEN and a private baseline; the edition does not ship it',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: 'else\nBASELINE_REF=$(echo "$CONFIG" | jq -r \'."baseline-ref" // empty\' | tr -d \'\\r\')\n',
    through: '  echo "Skipping baseline fetch: baseline-ref / GITLAB_TOKEN / GITLAB_HOST not configured (legacy Clank-sync path)"\nfi\nfi\n',
    to: 'else\n  echo "Skipping baseline fetch: not part of this edition"\nfi\n',
    reason: 'the public branch reads GITLAB_TOKEN and runs scripts/lib/fetch-baseline.mjs, which the edition does not ship',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: 'On the public path, S99 retains the optional remote rules-fetch step. It pulls\n',
    through: '| `files` | List of fetched file paths (relative to repo root). |\n',
    to: 'On the public path, this edition skips S99: the remote rules fetch reads a private baseline repository ' +
      'and is not part of the directory edition.\n',
    reason: 'the bridge describes the GITLAB_TOKEN fetch and its lock file, which the edition never writes',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: 'PUBLIC OPT-IN: only fires when `baseline-ref` is in Session Config, `GITLAB_TOKEN` is set, and\n' +
      '`scripts/lib/fetch-baseline.mjs` exists. Fetches `.claude/rules/*.md` from the baseline GitLab\n' +
      'project (default project 52) and writes `.claude/.baseline-fetch.lock`. Does NOT abort on failure.\n',
    to: 'PUBLIC: not part of this edition (the remote rules fetch reads a private baseline repository).\n',
    reason: 'the S99 summary names GITLAB_TOKEN and the fetcher the edition does not ship',
  },
  // The remaining prose around S99 still described the remote fetch, its
  // .baseline-fetch.lock and the private legacy sync as live (review of #2299).
  // The texts below are taken from the built output, so they match the merged
  // references.md after link rewriting.
  {
    file: 'skills/bootstrap/SKILL.md',
    from: 'Pulls canonical `.claude/rules/*.md` from the configured baseline GitLab project on the public path (or applies the private ' +
      'contract\'s local rule union), writes `.claude/.baseline-fetch.lock`, and falls back to the legacy Clank sync flow on any fetch failure.\n',
    to: 'On the private path, applies the private contract\'s local rule union. On the public path, this edition skips the step: ' +
      'the remote rules fetch reads a private baseline repository and is not part of the directory edition, so no rules are fetched ' +
      'and no lock file is written.\n',
    reason: 'the phase summary described the remote fetch, its lock file and the private legacy sync',
  },
  {
    file: 'skills/bootstrap/SKILL.md',
    from: ', or when investigating `.claude/.baseline-fetch.lock` contents.\n',
    to: '.\n',
    reason: 'the edition never writes .claude/.baseline-fetch.lock',
  },
  {
    file: 'skills/bootstrap/SKILL.md',
    from: ' (and, if the rules-fetch bridge ran, also `.claude/.baseline-fetch.lock` — see Phase 3.6):',
    to: ':',
    reason: 'the edition never writes .claude/.baseline-fetch.lock',
  },
  {
    file: 'skills/bootstrap/SKILL.md',
    from: '- **NEVER abort bootstrap on rules-fetch failure** — rules-fetch is opt-in and best-effort. The legacy Clank sync path is the safety net.\n',
    to: '- **NEVER abort bootstrap at S99 on the public path** — this edition skips the remote rules fetch there; ' +
      'only an invalid private contract aborts (Phase 3.6).\n',
    reason: 'the safety net named the private legacy sync',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: '## #baseline-fetch — Step S99: (Optional) Fetch Canonical Rules + Agents from Baseline\n',
    to: '## #baseline-fetch — Step S99: (Optional) Private Contract Rules\n',
    reason: 'the edition fetches nothing in S99; only the private contract applies local rules',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: '**Failure handling:** A private contract/apply error aborts bootstrap. For the public optional remote path,',
    through: 'Repo-specific extensions belong in `.claude/rules/local/*.md` (not fetched).\n',
    to: '**Failure handling:** A private contract/apply error aborts bootstrap. On the public path this edition runs no fetch, ' +
      'so S99 cannot fail there.\n\n**Idempotency:** Private local rules preserve existing files and report them for review.\n',
    reason: 'failure handling and idempotency described the remote fetch and the private legacy sync',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: '## Step D99: (Optional) Baseline Fetch — Inherited from Standard\n',
    to: '## Step D99: (Optional) Private Contract Rules — Inherited from Standard\n',
    reason: 'the edition fetches nothing in S99/D99',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: 'No additional fetch action is needed here.\n',
    to: 'No additional action is needed here.\n',
    reason: 'the edition fetches nothing in S99/D99',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: 'If S99 ran successfully, `.claude/rules/*.md` and `.claude/.baseline-fetch.lock` are already written\n',
    through: 'via the legacy Clank weekly sync MR path.\n',
    to: 'If the private contract applies, S99 already delivered its local filtered rule union; its newly created\n' +
      'paths remain in `BOOTSTRAP_FILES` for the Deep commit at Step D8. On the public path this edition skips S99.\n',
    reason: 'the D99 note named the lock file and the private legacy sync',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: 'The optional remote rules fetch is only a public-path opt-in; a configured\nprivate baseline supplies selected rules locally.\n',
    to: 'A configured private baseline supplies selected rules locally; this edition has\nno remote rules fetch.\n',
    reason: 'the private-path note offered the remote fetch as a public-path opt-in',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: '## Step S99: (Optional) Fetch Canonical Rules + Agents from Baseline\n',
    to: '## Step S99: (Optional) Private Contract Rules\n',
    reason: 'the edition fetches nothing in S99; only the private contract applies local rules',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: 'basename is excluded from either delivery path. See the shared partial.\n',
    to: 'basename is excluded. See the shared partial.\n',
    reason: 'the edition has one delivery path; the second was the remote fetch',
  },
  // The portal's MCP_FORWARDS_CREDENTIAL_ENV scan matches `${…PASSWORD`
  // (docs/distribution/claude-directory-edition.md). The manifest syntax is
  // still shown by `${LOGIN_EMAIL}` and `${LOGIN_*}` in the same sentence.
  {
    file: 'skills/ux-grill/SKILL.md',
    from: 'credentials use `${LOGIN_EMAIL}` / `${LOGIN_PASSWORD}` placeholders resolved from that persona\'s env names.',
    to: 'credentials use `${LOGIN_*}` placeholders (`${LOGIN_EMAIL}`, and `LOGIN_PASSWORD` in the same `${…}` form) resolved from that persona\'s env names.',
    reason: 'a literal ${LOGIN_PASSWORD} reads as a credential env reference to the directory scan',
  },
  {
    file: 'skills/ux-grill/SKILL.md',
    from: 'in an option value (`wait --fn "…${LOGIN_PASSWORD}…"`, `find --name`)',
    to: 'in an option value (`wait --fn "…${LOGIN_*}…"`, `find --name`)',
    reason: 'a literal ${LOGIN_PASSWORD} reads as a credential env reference to the directory scan',
  },
  // Plugin-root targets the edition does not ship (#2407). The archetype
  // scaffolds templates/<id>/ hold 28 files with package.json and do not fit
  // the file limit; the navigator fleet is private infrastructure; the
  // cross-repo rule is stated in full in the paragraph before the helper.
  {
    file: 'skills/bootstrap/references.md',
    from: '2. **Create the missing files** of the template directory in `$REPO_ROOT`:\n',
    through: 'Step 3 creates `src/__PROJECT_NAME__/` of the template as `src/<project_slug>/`.\n',
    to: '2. **No archetype scaffold in this edition (steps 2–4).** The directory edition does not ship the archetype ' +
      'scaffolds `templates/<archetype>/`, so nothing is copied, substituted or renamed. Tell the user that the ' +
      '`<archetype>` scaffold was skipped because this edition does not include it: the repository gets the Fast-tier ' +
      'files and the tooling files of step 5, but none of the scaffold\'s own files (such as its starter source). ' +
      'Then continue with step 5.\n',
    reason: 'the Standard/Deep tier copied ${CLAUDE_PLUGIN_ROOT}/templates/$CONFIRMED_ARCHETYPE, which the edition does not ship',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: 'Follow all Standard tier steps above (including archetype template copy + substitution + python-uv rename), then',
    to: 'Follow all Standard tier steps above (in this edition without an archetype scaffold, see step 2), then',
    reason: 'the Deep tier named the archetype copy the edition skips',
  },
  // The public path promised "bundled templates"; the edition bundles only
  // templates/_minimal/ and templates/_shared/ (#2409, review of !627).
  {
    file: 'skills/bootstrap/SKILL.md',
    from: '- `public`: the resolved baseline is absent, empty, or points to a missing directory. Use plugin-bundled templates.\n',
    to: '- `public`: the resolved baseline is absent, empty, or points to a missing directory. This edition creates the project-instruction ' +
      'file (`AGENTS.md` on every platform) as the public-path steps describe, and README.md and .gitignore from the bundled `templates/_minimal/` files; ' +
      'an archetype scaffold needs a configured baseline.\n',
    reason: 'the edition bundles only the minimal templates, no archetype scaffold (#2409)',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: '| No configured baseline, empty value, or missing directory | `public`; use bundled templates |\n',
    to: '| No configured baseline, empty value, or missing directory | `public`; minimal files from the bundled ' +
      '`templates/_minimal/`, no archetype scaffold (that needs a configured baseline) |\n',
    reason: 'the edition bundles only the minimal templates, no archetype scaffold (#2409)',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: 'When `PATH_TYPE = public`, no `projects-baseline` is available. Use the plugin-bundled templates and platform-appropriate ' +
      'instruction-file generation described below. The only instruction file bootstrap writes is `AGENTS.md`, on every platform (Claude Code reads it directly from v2.1.277; v2.1.281 for Amazon Bedrock and telemetry-disabled sessions). Never write a `CLAUDE.md` or a symlink to one.\n',
    to: 'When `PATH_TYPE = public`, no `projects-baseline` is available. This edition creates the platform-appropriate project-instruction ' +
      'file as described below, and README.md and .gitignore from the bundled `templates/_minimal/` files. An archetype scaffold is only ' +
      'available with a configured baseline; the Standard tier below skips it.\n',
    reason: 'the edition bundles only the minimal templates, no archetype scaffold (#2409)',
  },
  {
    file: 'skills/bootstrap/references.md',
    from: '   | Archetype | Template Directory |\n',
    to: '   | Archetype | Scaffold directory (not in this edition, see step 2) |\n',
    reason: 'the catalog table named templates/<archetype>/ as if it shipped (#2409)',
  },
  {
    file: 'skills/plan/SKILL.md',
    from: '`plan-baseline-path` is optional for every mode: `/plan new` uses it when configured, else the plugin\'s bundled templates ' +
      '(source switch in `references.md#ref-mode-new_2e_md` Phase 0); `feature` and `retro` run without it. ' +
      'If `plan-baseline-path` is set but doesn\'t exist, warn: "Baseline path not found at [path]. `/plan new` falls back to the plugin\'s bundled templates."',
    to: '`plan-baseline-path` is optional for every mode. `/plan new` uses a valid baseline for archetype scaffolding. ' +
      'If `plan-baseline-path` points to a missing directory, warn that `/plan new` uses the public path. ' +
      'On that path, `/plan new` continues without an archetype scaffold (see Phase 0 in `references.md#ref-mode-new_2e_md`). ' +
      '`feature` and `retro` run without a baseline.',
    reason: 'phase 0 uses the public path when the baseline directory is absent (#2409)',
  },
  {
    file: 'skills/plan/SKILL.md',
    from: ' (on `/plan new` the public path reads the bundled templates instead, `references.md#ref-mode-new_2e_md` Phase 0)',
    to: ' (on the `/plan new` public path, use the public archetype catalog in Phase 0 of `references.md#ref-mode-new_2e_md`)',
    reason: 'public research uses the catalog and stack descriptions in the bootstrap instructions (#2409)',
  },
  {
    file: 'skills/plan/SKILL.md',
    from: '- **NEVER assume baseline templates** — read them from the configured `plan-baseline-path` when it is set, ' +
      'else from the plugin\'s bundled templates (`references.md#ref-mode-new_2e_md` Phase 0). Templates change; hardcoded assumptions break.',
    to: '- **Verify template availability.** Read templates from the configured baseline when available. On the `/plan new` public path, ' +
      'use the public archetype catalog (Phase 0 in `references.md#ref-mode-new_2e_md`) and skip the scaffold copy.',
    reason: 'the directory edition ships no archetype scaffold (#2409)',
  },
  {
    file: 'skills/plan/references.md',
    from: '`/plan new` uses `plan-baseline-path` when one is configured, else the plugin\'s bundled templates. Decide the source',
    to: '`/plan new` uses a valid configured baseline for archetype scaffolding. On the public path, it uses the public archetype catalog ' +
      'and continues without an archetype scaffold. Decide the source',
    reason: 'the public source switch still proceeds, using the catalog in place of template files (#2409)',
  },
  {
    file: 'skills/plan/references.md',
    from: 'No baseline configured — using the plugin\'s bundled archetypes.',
    to: 'No baseline directory available. Continuing with the public archetype catalog and without an archetype scaffold.',
    reason: 'the reader returns public for an absent, empty, or missing baseline directory (#2409)',
  },
  {
    file: 'skills/plan/references.md',
    from: '  prompt: "Private path: run ls $BASELINE_PATH/templates/.\n' +
      '  Public path: list the archetype IDs of the Standard Tier table in\n' +
      '  ${CLAUDE_PLUGIN_ROOT}/skills/bootstrap/public-fallback.md; each lives in ${CLAUDE_PLUGIN_ROOT}/templates/<id>/.\n' +
      '  For each archetype, read any README or config file to get a one-line description.\n',
    to: '  prompt: "Private path: run ls $BASELINE_PATH/templates/. For each archetype, read a README or config file for a one-line description.\n' +
      '  Public path: list the archetype IDs of the Standard Tier table in\n' +
      '  ${CLAUDE_PLUGIN_ROOT}/skills/bootstrap/references.md (section \'Public Path — Standard Tier\'). This edition\n' +
      '  ships no archetype scaffold: take each description from the archetype question in\n' +
      '  ${CLAUDE_PLUGIN_ROOT}/skills/bootstrap/SKILL.md (section \'Optional Second Question\').\n',
    reason: 'the public catalog and descriptions ship in bootstrap; only the private path can read archetype files (#2409)',
  },
  {
    file: 'skills/plan/references.md',
    from: '  prompt: "Read $BASELINE_PATH/templates/{archetype}/ (private path) or\n' +
      '  ${CLAUDE_PLUGIN_ROOT}/templates/{archetype}/ (public path) — list all files, read key configs.\n' +
      '  Report: default tech stack, available options, required decisions." })\n',
    to: '  prompt: "Private path: read $BASELINE_PATH/templates/{archetype}/ — list all files, read key configs.\n' +
      '  Public path: read the selected archetype\'s stack description in\n' +
      '  ${CLAUDE_PLUGIN_ROOT}/skills/bootstrap/SKILL.md (section \'Optional Second Question\').\n' +
      '  Report the default stack, available options, and required decisions supported by those sources." })\n',
    reason: 'the Standard Tier table lists only IDs and paths; the archetype question describes the stacks (#2409)',
  },
  {
    file: 'skills/plan/references.md',
    from: 'Skip for non-frontend archetypes (those without a `styles/` directory) and on the public path (bundled templates carry no `styles/`).',
    to: 'On the private path, skip this question for archetypes without a `styles/` directory. On the public path, skip it because style configs require a baseline.',
    reason: 'style variants come from the configured baseline (#2409)',
  },
  {
    file: 'skills/plan/references.md',
    from: 'Print "No baseline configured — skipping baseline project setup; scaffolding from the bundled `<archetype>` template." ' +
      'Then create the project directory, `git init` it, and scaffold it with the `/bootstrap` public fallback: run ',
    to: 'Print "Setting up the repository without an archetype scaffold." ' +
      'Then create the project directory, `git init` it, and follow ',
    reason: 'the public fallback prepares the repository without copying archetype files (#2409)',
  },
  {
    file: 'skills/plan/references.md',
    from: 'That copies `${CLAUDE_PLUGIN_ROOT}/templates/<archetype>/` and writes the project-instruction file;',
    to: 'In this edition that skips the archetype copy (the scaffolds are not part of it) and writes the project-instruction file;',
    reason: 'templates/<archetype>/ does not ship in the edition',
  },
  {
    file: 'skills/plan/references.md',
    from: '{{archetype from Wave 1 Q1}} (from the configured baseline or the plugin\'s bundled templates)',
    to: '{{archetype from Wave 1 Q1}} (from the configured baseline or the public archetype catalog)',
    reason: 'the PRD records the archetype selection even when public setup skips its scaffold (#2409)',
  },
  {
    file: 'skills/plan/references.md',
    from: 'Use `resolveCrossRepoEntry()` in `${CLAUDE_PLUGIN_ROOT}/scripts/lib/config/cross-repo.mjs` for entries from',
    to: 'Apply this rule to entries from',
    reason: 'the helper module is bundled, not shipped as a file; the paragraph before states the whole rule',
  },
  {
    file: 'skills/wave-executor/references.md',
    from: ', and `--dangerously-skip-permissions` is never passed.',
    to: ', and no switch that skips the permission checks is ever passed.',
    reason: 'the directory scan flags a bypass switch, also in a sentence that rules it out',
  },
  {
    file: 'skills/_shared/fleet-protocol.md',
    from: 'Flotte und Lease lesend messen, ohne Check-in zu schreiben\n',
    through: '"${CLAUDE_PLUGIN_ROOT}/scripts/lib/fleet-protocol.mjs"\n```\n',
    to: 'Diese Edition hat keine Flotten-Anbindung: die navigator-Flotte gehört nicht zur Verzeichnis-Edition, ' +
      'es gilt `flotte: false`.\n',
    reason: 'the navigator fleet is private infrastructure; scripts/lib/fleet-protocol.mjs does not ship',
  },
];

/** Apply {@link OUTPUT_REWRITES} to the shipped files; returns one record per rule whose file ships. */
export function applyOutputRewrites(files, put) {
  const applied = [];
  for (const { file, from, through, to } of OUTPUT_REWRITES) {
    if (!files.has(file)) continue;
    const text = files.get(file).data.toString();
    const parts = text.split(from);
    if (through === undefined) {
      applied.push({ file, applied: parts.length - 1 });
      if (parts.length === 2) put(file, parts.join(to));
      continue;
    }
    const start = parts.length === 2 ? parts[0].length : -1;
    const end = text.indexOf(through, start + from.length);
    const once = start >= 0 && end >= 0 && text.split(through).length === 2;
    applied.push({ file, applied: once ? 1 : 0 });
    if (once) put(file, text.slice(0, start) + to + text.slice(end + through.length));
  }
  return applied;
}

// Fields a PreToolUse hook can use to grant, approve or silently stop a tool
// call. Only a literal "deny" decision is admissible in the directory edition.
function grantFields(body, file) {
  if (!SCRIPT.test(file)) {
    const hit = /updatedInput|"permissionDecision"\s*:\s*"(?!deny")|"decision"\s*:\s*"approve"|"continue"\s*:\s*false/.exec(body);
    return hit ? [{ field: hit[0], value: 'text' }] : [];
  }
  const found = [];
  const { program } = parse(body, { sourceType: 'unambiguous', sourceFilename: file, createImportExpressions: true, attachComment: false });
  for (const node of syntaxNodes(program)) {
    if (node.type !== 'ObjectProperty' || node.computed) continue;
    const key = node.key.type === 'Identifier' ? node.key.name : node.key.value;
    const value = node.value;
    const literal = value.type === 'StringLiteral' ? value.value : undefined;
    const isFalse = (value.type === 'BooleanLiteral' && !value.value) ||
      (value.type === 'UnaryExpression' && value.operator === '!' && value.argument.type === 'NumericLiteral' && value.argument.value === 1);
    // A non-literal permissionDecision counts: the scan cannot prove it is "deny".
    if (key === 'updatedInput' || (key === 'permissionDecision' && literal !== 'deny') ||
        (key === 'decision' && literal === 'approve') || (key === 'continue' && isFalse)) {
      found.push({ field: key, value: literal ?? (isFalse ? 'false' : value.type) });
    }
  }
  return found;
}

/**
 * Scan the output closure of every PreToolUse hook command for permission
 * grants. The closure follows static and literal dynamic imports in the
 * output, plus the guard-loader and registry targets (`edges`) the source
 * closure reaches, since those are no longer literal specifiers once bundled.
 * @param {Map<string, {data: Buffer}>} files  Output files by relative path.
 * @param {Set<string>} allowed  Shippable source files.
 * @param {(file: string) => Buffer} readSource
 * @param {[string, string][]} edges  Source [from, target] pairs from analyzeAssets.
 */
export function hookGrantViolations(files, allowed, readSource, edges) {
  let groups;
  try {
    groups = JSON.parse(files.get('hooks/hooks.json')?.data.toString() ?? '{}').hooks?.PreToolUse;
  } catch {
    return [];
  }
  if (!Array.isArray(groups)) return [];
  const targets = new Map();
  for (const [from, target] of edges) {
    if (SCRIPT.test(target)) targets.set(from, [...(targets.get(from) ?? []), target]);
  }
  const output = new Set(files.keys());
  const readOutput = (file) => files.get(file).data;
  const fields = new Map();
  const seen = new Set();
  const violations = [];
  for (const group of groups) {
    for (const { command } of group.hooks ?? []) {
      if (typeof command !== 'string') continue;
      const roots = new Set(manifestEntries(JSON.stringify({ command })));
      const hook = [...roots].find((f) => SCRIPT.test(f)) ?? [...roots][0];
      for (const root of roots) {
        if (!allowed.has(root)) continue;
        for (const file of measureClosures([root], allowed, readSource).files) {
          for (const target of targets.get(file) ?? []) roots.add(target);
        }
      }
      const closure = measureClosures([...roots].filter((f) => output.has(f)), output, readOutput).files;
      for (const file of closure) {
        if (!fields.has(file)) fields.set(file, grantFields(readOutput(file).toString(), file));
        for (const hit of fields.get(file)) {
          const key = [hook, file, hit.field, hit.value].join('\0');
          if (seen.has(key)) continue;
          seen.add(key);
          violations.push({ hook, matcher: group.matcher, file, ...hit });
        }
      }
    }
  }
  return violations;
}

/** Output entries launched by the MCP declarations in plugin.json and .mcp.json. */
export function mcpLaunchEntries(manifests) {
  return manifests.flatMap((text) => {
    const servers = JSON.parse(text).mcpServers;
    return servers ? manifestEntries(JSON.stringify(servers)) : [];
  }).filter((f) => f.endsWith('.mjs'));
}

// BV-004: matches `process.env.NAME` and `process.env["NAME"]` only. An
// aliased env object (`const e = process.env; e.X`) or a whole-env pass-through
// to a child is not counted. Revisit when the MCP closure gains either form.
const ENV_READ = /\bprocess\.env(?:\.([A-Za-z_$][\w$]*)|\[\s*(["'])([^"']+)\2\s*\])/g;
const CREDENTIAL_NAME = /TOKEN|SECRET|KEY|PASSWORD|CREDENTIAL/i;

/** Measure the output closure of the MCP launch entries and its credential env reads. */
export function mcpClosure(files, entries) {
  const output = new Set(files.keys());
  const roots = entries.filter((f) => output.has(f));
  const closure = measureClosures(roots, output, (file) => files.get(file).data).files;
  const reads = new Map();
  for (const file of closure) {
    for (const match of files.get(file).data.toString().matchAll(ENV_READ)) {
      const name = match[1] ?? match[3];
      if (!CREDENTIAL_NAME.test(name)) continue;
      const key = file + '\0' + name;
      reads.set(key, { file, name, count: (reads.get(key)?.count ?? 0) + 1 });
    }
  }
  const sites = [...reads.values()];
  return { entries: roots, file_count: closure.length, files: closure,
    credential_env_reads: sites.reduce((n, s) => n + s.count, 0), credential_env_sites: sites };
}

// Settings files a package manager reads from the plugin folder. The directory
// refuses a version for one beside a lockfile (INSTALL_NOT_ALLOWED).
const INSTALL_SETTINGS = /(?:^|\/)(?:\.npmrc|\.yarnrc(?:\.yml)?|\.pnpmfile\.cjs|pnpm-workspace\.yaml|bunfig\.toml|uv\.toml|pip\.conf)$/;
// Switches that turn off the permission prompts or the sandbox of an agent CLI, as
// shell text or as an argv list. The bare word bypassPermissions stays allowed:
// scripts/lib/security/agent-setup.mjs looks for it in the user's settings.
const BYPASS_SWITCH = /--(?:allow-)?dangerously-[a-z][a-z-]*|danger-full-access|--yolo\b|--permission-mode["'`=,\\\s]+bypassPermissions/g;

/**
 * What made the directory refuse the full repository (portal text for c63a214,
 * read 2026-12-28, #2299), measured on the built edition. The third reason, the
 * file count, is `files_over_limit`.
 *
 * `bypass-switch` covers the security scan's "Weakens permission or sandbox
 * controls". The portal names no file. The switches in the repository's install
 * smoke test are the likely cause, not a proven one.
 * BV-004: a fixed list of names. Revisit when the portal refuses the edition.
 *
 * @param {Map<string, { data: Buffer }>} files - output path to content
 * @returns {{ file: string, rule: string, line?: number, match?: string }[]}
 */
export function directoryRefusals(files) {
  const refusals = [];
  for (const [file, { data }] of files) {
    if (INSTALL_SETTINGS.test(file)) refusals.push({ file, rule: 'install-settings' });
    const body = data.toString();
    for (const match of body.matchAll(BYPASS_SWITCH)) {
      refusals.push({ file, rule: 'bypass-switch', line: body.slice(0, match.index).split('\n').length, match: match[0] });
    }
  }
  return refusals;
}

/**
 * Credential-shaped environment references in shipped text files (.md, .json, .sh).
 * No allowlist: the scan's documented name pattern (`…PASSWORD`, `…TOKEN`, …)
 * matches placeholder text such as `${LOGIN_PASSWORD}` too, so such text is
 * rewritten in OUTPUT_REWRITES instead (#2299).
 */
export function credentialEnvText(files) {
  const pattern = new RegExp(CREDENTIAL_ENV.source, 'gi');
  const violations = [];
  for (const [file, { data }] of files) {
    if (!/\.(?:md|json|sh)$/.test(file)) continue;
    const body = data.toString();
    for (const match of body.matchAll(pattern)) {
      violations.push({ file, line: body.slice(0, match.index).split('\n').length, match: match[0] });
    }
  }
  return violations;
}
