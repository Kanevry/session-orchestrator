---
name: persona-panel
user-invocable: true
argument-hint: "<target> [--personas <names,...>] [--mode <voting|hard-gate|summary>] [--threshold <M-of-N|all|any>] [--grounding <off|re-derive>] [--compare <baseline>] [--audience <text>] [--dry-run]"
tags: [review, personas, content, quality, multi-agent]
model: inherit
description: >
  Use this skill when you need multi-persona parallel content review — domain experts, buyer
  personas, compliance reviewers, or custom catalog entries reviewing a target file or output.
  Dispatches N persona agents in parallel, consolidates verdicts via a configurable mode
  (voting-quorum, hard-gate-threshold, or coordinator-summary), and writes a timestamped sidecar
  to .orchestrator/persona-panel/. Invoked via /persona-panel <target-path>.
---

# Persona Panel Skill

## Invocation

The user invoked `/persona-panel` with arguments: **$ARGUMENTS**. Parse them before doing anything else — including before the Phase 0 bootstrap gate's side effects.

**Positional argument (required):**

- `<target>` — file path, directory, or range to review. Must be resolvable via `validatePathInsideProject` against the current project root (Phase 2). Relative paths are resolved from the project root. Globs are accepted (e.g. `src/app/api/*.ts`).

**Recognized flags:**

- `--personas <names,...>` — comma-separated subset of the active catalog (e.g. `physicist,ai-expert`). Names match catalog keys case-insensitively. By default, dispatch the full repo catalog or, when missing or empty, all three plugin presets.
- `--mode <voting|hard-gate|summary>` — consolidation mode; the short forms are aliases of the Phase 4 mode names `voting-quorum`, `hard-gate-threshold` and `coordinator-summary` respectively. Default: `voting-quorum`. `summary` emits an explicit WARN that this mode adds one additional LLM call.
- `--threshold <spec>` — quorum spec. Accepted forms: `M-of-N` where M and N are integers 1..20, `all`, or `any`. Parsed by `scripts/lib/persona-panel/threshold.mjs::parseThreshold()`. Default: `all` for `hard-gate-threshold`. For `voting-quorum`, see Phase 4 for the default when no threshold or quorum is given.
- `--quorum <M>` — integer M-of-N override for `voting-quorum` (see Phase 4).
- `--grounding <off|re-derive>` — Grounding-Review mode (#730 Epic H). `off` (default): personas evaluate the target as-is. `re-derive`: each persona independently re-derives supporting sources via Read/Grep/Glob instead of trusting a "Sources" section the target may already assert, and reports them as `derived_sources`. Advisory-only in v1 — never influences `final_verdict`. See `skills/persona-panel/persona-format.md` § "Grounding Mode (optional)".
- `--lines <start>-<end>` — restrict the review to a line range of the target (validated in Phase 2: start ≤ end, both positive integers).
- `--compare <baseline>` — compare two versions of one text instead of judging one (see § Compare Mode). Ignores `--personas`, `--mode`, `--threshold`, `--quorum` and `--grounding`.
- `--audience <text>` — audience line, required with `--compare`.
- `--dry-run` — resolve catalog and target, print the dispatch plan (persona names, models, target), do NOT call `Agent()`, do NOT write a sidecar. Exit 0 on success.

**Validation errors (all exit 1):**

- Missing `<target>`: `missing required arg <target>` — print the usage line and exit 1 without running any phase.
- Unknown flag (starts with `--` but not in the list above): `unknown flag: --<name>. Valid: --personas, --mode, --threshold, --quorum, --grounding, --compare, --audience, --lines, --dry-run`.
- `--mode` value not in enum: `invalid --mode value: '<value>'. Valid: voting, hard-gate, summary`.
- `--threshold` value fails `parseThreshold()`: echo the parser error verbatim, e.g. `invalid threshold 'foo': expected M-of-N (M,N integers 1..20), 'all', or 'any'`.
- `--grounding` value not in enum: `invalid --grounding value: '<value>'. Valid: off, re-derive`.
- `<target>` outside project root: `target path outside project: <path>`.

### Examples

```
/persona-panel src/app/api/invoices.ts
```
Dispatches the entire active catalog, consolidates votes and writes a sidecar.

```
/persona-panel src/app/api/invoices.ts --personas physicist,ai-expert
```
Only the `physicist` and `ai-expert` catalog entries are dispatched.

```
/persona-panel notes/draft.md --mode hard-gate --threshold all
```
Unanimous PASS yields a final PASS verdict. A single FAIL yields a final FAIL verdict.

```
/persona-panel src/ --dry-run
```
Prints the planned dispatch list and exits 0 without calling `Agent()` or writing a sidecar.

```
/persona-panel docs/design-doc.md --grounding re-derive
```
Each persona re-derives its own supporting sources rather than trusting a "Sources" section already present in the input document (for example, `docs/design-doc.md`), reporting them as `derived_sources`. Advisory-only — `final_verdict` is unaffected. <!-- path-check: example -->

## Overview

Persona Panel runs any number of catalog-defined personas in parallel against a single target
(file, document, or output range). Each persona agent produces a structured verdict. The
coordinator consolidates the verdicts into a final result using one of three configurable modes
and persists a sidecar record for audit and trend-tracking.

The repo catalog in `.claude/personas/` always takes precedence. Only `/persona-panel`
uses the three plugin presets when that directory is missing or empty. Wave gates
continue to call `loadCatalog()` without fallback.

## What a panel verdict can carry

Measured on 2026-11-25 with `claude-sonnet-5-5`: ten live product pages and twelve catalog personas, plus 120 real headline A/B tests. Plan, deviations and raw values: agents/vault `05-business/infra/model-radar/_data/persona-panel-eval-2026-11/PREREG.md`.

- **The absolute verdict does not separate good from mediocre.** 0 of 280 verdicts were `pass`, and `voting-quorum` returned BLOCKED in all 30 runs on unchanged live pages. The plan's own rule for a usable verdict was formally met; it had not excluded a constant result.
- **The order of versions carries a little.** The panel mean was lower for a page with one planted defect in 7 of 10 pages and never higher. A neutral rewording also moved it in 6 of 10 pages (2 lower, 4 higher).
- **Agreement is not independent evidence.** Four personas on one model counted as 1.6 to 1.8 votes. The consolidation notes name a uniform panel.
- **Personas added nothing to a plain forecast.** Forecasts without a persona hit 73 to 74 %, forms with three personas 62 to 68 %; only the first-person choice (62 %) was shown to be worse. A free-text reaction mapped to a scale hit 48 to 49 %.

So: use a panel for objections, wording and gaps, and read the rationales. Use Compare Mode to look for a defect between two versions of a text. Never use either for prices, purchase intent, conversion or "would a customer buy".

**A request to roast, tear apart or harshly critique a page, copy or text gets no absolute panel verdict.** Route it instead:

- Two versions of the text exist or can be made (the current one and a rewrite, or a version from git history) → § Compare Mode.
- A running web page or UI → `/ux-grill`.

Measured on 30.11.2026 (E4, issue #2361, decision in #2360): on 10 pages with one planted defect each, a plain reviewer with an independent refuter (P0+V) hit 8 of 10 defects gross (CI [0.49; 0.94]) with 0.20 false alarms per page on the control version. The PRD counts net hits (the pre-registration counted gross by mistake): a hit does not count if the same arm already objects to the same original sentence on the unchanged page. Net, P0+V hit 5 of 10 in all three draws, so rule F1 was not met. The sentence matcher failed against the hand reference on these pages (κ 0.45, true-positive rate 0.69, n = 197), so the two secondary measures that depend on it stayed unmeasured and rules F2 and F3 undecidable. Gross hits by arm: plain reviewer (P0) 9/10, P0+V 8/10, personas (PN) 6/10, PN+V 5/10, roast tone (R) 8/10, R+V 8/10. Net: P0 3/10, P0+V 5/10 — the refuter raises net hits. No cell of the calibration table reached 80 %; Brier 0.220 against 0.245 for a constant base rate, barely any resolution. Limits: hitting a planted defect is not the same as finding a real one (precision values are lower bounds), only 10 pages, in-sample, run on another machine than planned, no Codex arm, hand-written evaluation steps instead of G-Eval Auto-CoT. Personas and a roast tone did not beat a plain reviewer; hence the routing above.

## Compare Mode

`/persona-panel <target> --compare <baseline> --audience <text>` looks for a defect that makes one of two versions worse for an audience. No personas, no catalog, no sidecar.

1. Run Phase 0 and Phase 2 for both paths. Both must be single regular files inside the project; a directory, a glob or `--lines` is exit 1. A version from git history is first written to a file under `.orchestrator/tmp/`.
2. `--audience` is required, at most 2000 characters (exit 1). `--audience` without `--compare` is exit 1.
3. Read both files. `const [first, second] = buildComparePrompts({ baseline, target, audience })` from `scripts/lib/persona-panel/compare.mjs`, with the file CONTENTS, not the paths. A `TypeError` is exit 1 with its message. With `--dry-run`, print the paths and the audience and stop.
4. Dispatch both prompts as two `general-purpose` agents in one message, `model: sonnet`. Neither sees the other.
5. `resolveCompare(replyToFirst, replyToSecond)` gives `baseline-better`, `target-better`, `no-clear-difference` or `invalid`. Repeat an `invalid` comparison once, then report it as not measured (exit 1). Every other result is exit 0.
6. Report the result with both reasons. It is advisory and gates nothing.

Measured with this user prompt through `claude -p` (`claude-sonnet-5-5`, no tools, short system prompt, audience of four persona roles): 9 of 10 planted defects of one or two sentences found, none of 10 neutral rewordings reported. This run followed the planned one on the same pages and was not planned in advance; the planned German wording found 10 of 10 and none. The defects were obvious ones (a hidden price, a removed privacy statement, a benefit replaced by a slogan), so `no-clear-difference` means "no such defect found", not "equally good". Without a real difference the method still picked a side in 24 of 40 headline pairs. On screenshots it did not separate (area under the curve 0.58, 0.61 and 0.73, every interval includes 0.5); Compare Mode is for text.

## Bundled Presets

The plugin ships a PM/Designer/Engineer panel at `skills/persona-panel/presets/` (`pm-lens.md`,
`designer-lens.md`, `engineer-lens.md`; tier `domain-expert`). Each lens audits one assumption
dimension — value (PM), usability (Designer), feasibility (Engineer) — as three parallel
domain-expert personas rather than one reviewer working all three serially.

The panel loads these presets directly for repos without a catalog. To customize them,
open the `presets/` directory next to this installed `SKILL.md`. Copy the three files
into an empty `.claude/personas/` directory in the project and edit the copies there.
Keep any existing catalog intact.

**Build no further personas until E4 is refuted** (see E4 in
[What a panel verdict can carry](#what-a-panel-verdict-can-carry)): personas did not beat a
plain reviewer, so more of them add cost, not findings.

## Phase 0: Bootstrap Gate

Read `skills/_shared/bootstrap-gate.md` and execute the gate check. If the gate is CLOSED,
invoke `skills/bootstrap/SKILL.md` and wait for completion before proceeding. If the gate is
OPEN, continue to Phase 1.

<HARD-GATE>
Do NOT proceed past Phase 0 if GATE_CLOSED. There is no bypass. Refer to
`skills/_shared/bootstrap-gate.md` for the full HARD-GATE constraints.
</HARD-GATE>

## Phase 1: Catalog Discovery

Use `loadPanelCatalog` from `scripts/lib/persona-panel/catalog-loader.mjs` with the current
project root. An explicit `personasDir` disables fallback.

```js
const { catalog, source } = await loadPanelCatalog({ projectRoot });
```

**(a) Missing or (b) empty `.claude/personas/`** selects the three plugin presets.
Print exactly one catalog status line, including on `--dry-run`. For `source === 'plugin-presets'` print
```
persona-panel: kein eigener Katalog in .claude/personas/ — nutze die 3 Plugin-Presets (pm-lens, designer-lens, engineer-lens).
```

For `source === 'repo'` print
```
Catalog: [N] personas loaded from .claude/personas/. Tier breakdown: domain-expert [N], buyer-persona [N], compliance [N], custom [N].
```

For `--personas <names>`, lowercase the names and select only matching keys from the returned
`catalog` Map. This also selects presets (e.g. `--personas pm-lens,designer-lens`). Never merge
catalogs or retry a missing name against another source. Report the active set.

Count a `domain-expert` as an expert only when every criterion cites a rule, measurement or
file in the target repository. With `source: 'plugin-presets'`, say once
that the bundled personas cite no project files. Otherwise show the catalog entry's `sourceWarning` beside the name in
the active set and final report. Verify each citation against the resolved project files
and also mark missing or unsupported evidence **without source**. This advice never blocks
dispatch or changes the vote. Include user personas (`buyer-persona`) alongside experts
without requiring citations.

**(c) `--personas <name>` arg specified but `name` not found in catalog:**
```
Error (exit 1): Persona "<name>" not found in the active catalog.
Available personas: <list of names from catalog>.
```

**(d) Catalog errors:** Report the loader error and exit 1. Invalid personas, duplicate names,
path guard failures and read errors other than the missing default directory stop the run.
If the default directory contains Markdown persona files but none has a valid filename,
stop before fallback. Ignore `README.md` and hidden files when checking for misnamed personas.
Example for malformed YAML
```
Error (exit 1): Malformed YAML in .claude/personas/<filename>.md at line <N>: <error>.
Fix the frontmatter before running /persona-panel.
```

**Model validation (H2 security guard):** The catalog loader validates each persona's `model:`
field against `MODEL_ID_RE` + `ALLOWED_MODEL_ALIASES` from `scripts/lib/agent-frontmatter.mjs`
at load time. A persona with an invalid model string triggers failure mode (d) with an
informative message: "invalid model '<value>' — must be a Claude model ID or alias
(inherit|sonnet|opus|haiku)".

**`output_contract` structural pre-check (H3 security guard):** After YAML parse and before
AJV compile, the loader inspects each persona's `output_contract` object for forbidden keys:
`$ref`, `$defs`, `allOf`, `anyOf`. Any occurrence triggers failure mode (d). This structural
pre-check runs BEFORE `ajv.compile()`. The AJV compile call wraps in a 2-second AbortSignal
timeout to guard against pathological schema inputs.

## Phase 2: Target-Input-Resolution

Resolve the `<target-path>` argument against the project root.

1. Expand to absolute path (relative inputs are resolved from `git rev-parse --show-toplevel`).
2. Call `validatePathInsideProject(absolutePath, projectRoot)` from
   `scripts/lib/path-utils.mjs`. This function performs a two-phase lexical + realpath guard.
   - If the path resolves outside the project root: exit 1 with message
     "Target path escapes project root — /persona-panel only reviews files inside the repo."
3. Confirm the file exists and is readable. If not: exit 1 with "Target file not found: <path>".
4. If a range was specified (`--lines <start>-<end>`), validate that start ≤ end and both are
   positive integers.

Store the resolved absolute path as `$TARGET`.

## Phase 3: Parallel Dispatch

Dispatch one Agent per persona from the active catalog set.

**Model selection per persona:**
- If `persona.model` is a full Claude model ID (`MODEL_ID_RE`): use it as-is.
- If `persona.model` is `opus` or unset AND `persona.tier == 'domain-expert'`: use the alias
  `opus`, which tracks the current Opus — pin a full ID only for a named reproducibility need (empirically validated — Opus finds real problems Sonnet misses; see vault
  learning `[[persona-opus-finds-real-failing-cibadge]]`).
- Otherwise: use the persona's declared model alias.

**Agent dispatch contract:**
```
Agent({
  subagent_type: "general-purpose",
  model: <resolved model ID>,
  prompt: <buildPersonaPrompt(persona, $TARGET, targetContent, groundingMode, { contextBlocks })>,
  tools: ["Read", "Grep", "Glob"]
})
```

Use `buildPersonaPrompt(persona, target, targetContent, groundingMode)` from
`scripts/lib/persona-panel/persona-runner.mjs` to compose the prompt. The runner wraps
`evaluation_criteria` entries in `<persona-criteria>...</persona-criteria>` delimiters (security
M1: persona body is treated as data, not free-form instructions; see `persona-format.md` for the
full rationale).

**Mission and Context Files (#1857):** `buildPersonaPrompt` opens with "You are [role].
[Mission]." from the persona's `## Mission` section (`persona.mission`, parsed by the loader).
Before dispatch, resolve the `## Context Files` per persona with
`const { blocks: contextBlocks, skipped } = resolvePersonaContext(persona, { projectRoot, vaultDir })`
from `persona-runner.mjs` (`vaultDir` = the resolved `vault-integration.vault-dir`, or `null`) and
pass `{ contextBlocks }` as the fifth argument; the runner renders them as one
`<persona-context>` block marked as untrusted data. Report every `skipped` entry (source +
reason) in the panel summary — a persona that lost its sources judges with less background.
Limits and resolution rules: `persona-format.md` § Markdown Body.

**Grounding Mode (optional, `--grounding <off|re-derive>`, default `off`, #730 Epic H):** when
`re-derive`, `groundingMode='re-derive'` is passed to `buildPersonaPrompt`, which inserts a
`<grounding-instruction>` block before `<target-content>` instructing the persona to
independently re-derive supporting sources via Read/Grep/Glob rather than trusting a "Sources"
section the target may already assert, and to report them as `derived_sources` in its JSON
output. See `persona-format.md` § "Grounding Mode (optional)" for the full contract. v1 is
advisory-only: `diffGroundingSources()` in `consolidator.mjs` never influences `final_verdict`.

**Concurrency cap (security M2):** Maximum 20 personas per panel run. If the active set exceeds
20, emit a warning and truncate to the first 20 alphabetically:
```
Warning: Persona set truncated to 20 (cap). Omitted: <names>.
```

**run_in_background:** `false` for all agents. Do not proceed to Phase 4 until ALL agents
complete.

**Dispatch summary line (before dispatch):**
```
Dispatching [N] persona agents in parallel. Target: <$TARGET>. Mode: <consolidation-mode>.
```

## Phase 4: Konsolidierung (Consolidation)

After all agents complete, run consolidation via `scripts/lib/persona-panel/consolidator.mjs`.

**Three consolidation modes** (set by `--mode` arg, default: `voting-quorum`):

### `voting-quorum` (default)

Count the personas actually dispatched after selection and the cap as N.
Without an explicit `--threshold` or `--quorum`, use `majorityThreshold(N)` from
`scripts/lib/persona-panel/consolidator.mjs`. A strict majority needs floor(N / 2) + 1 passes,
so the three presets need two passes. An exact tie misses this default.
For `--quorum <M>`, use M-of-N. Parse explicit thresholds with `parseThreshold()`.

Use the consolidator's `final_verdict` in the sidecar. Unanimous pass yields `PROCEED`.
Meeting the threshold with dissent yields `PROCEED_WITH_FOLLOWUPS`. Fewer passes yield
`BLOCKED`. Record dissent even when the threshold is met.

### `hard-gate-threshold`

`threshold_met` requires a nonempty panel with unanimous `pass`. Any invalid persona output,
including a schema or parse error, counts as `fail`.

| Panel votes | `final_verdict` (library and sidecar) | Report and exit code |
| --- | --- | --- |
| At least one persona and all vote `pass` | `PROCEED` | pass, exit 0 |
| At least one `warn` and zero failures | `PROCEED_WITH_FOLLOWUPS` | warn, exit 0 with a warning line on stderr |
| At least one failure or an empty panel | `BLOCKED` | fail, exit 1 |

### `coordinator-summary`

LLM aggregate via coordinator. The coordinator reads all persona outputs and produces a
synthesized summary verdict.

**WARN (required — emit to BOTH stderr AND sidecar `consolidation.aggregator_warning`):**
```
Warning: coordinator-summary mode triggers an additional LLM call (the coordinator aggregation
step). This incurs extra token cost. Use voting-quorum or hard-gate-threshold for deterministic,
zero-extra-LLM-call consolidation.
```

For each persona output, parse the structured block (see `persona-format.md` Output Contract).
Validate that `verdict ∈ {"pass", "fail", "warn"}` — if a persona output lacks a valid verdict,
treat it as `"fail"` and record it in `dissenting_personas` with reason `"missing-verdict"`.

Emit a consolidation summary:
```
Consolidation ([mode]): [pass-count] pass / [fail-count] fail / [warn-count] warn — Final: <verdict>
Dissenting: <names> (if any)
Note: <each entry of `notes`> (if any)
```

## Phase 5: Sidecar-Persist + Report

Write the sidecar record and emit the final report.

### Sidecar Persistence

Always record the Phase 1 `source` as a top-level field, even when `--personas` selects a subset.

**Run ID generation (H1 security guard):**
```js
const runId = randomUUID().slice(0, 8); // format: [a-z0-9-]{8}
```
Validate: `runId` MUST match `/^[a-z0-9-]{1,64}$/`. Reject and regenerate if it does not.

**Timestamp format for filename:** `^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(\.\d+)?Z?$`
(filename-safe ISO — colons replaced with hyphens).

Example: `2026-05-20T14-30-00Z-a1b2c3d4.json`

**Path:** `.orchestrator/persona-panel/<isoTs>-<runId>.json`

Validate the sidecar target path with `validatePathInsideProject(sidecarAbsPath, projectRoot)`
(H1 path guard) before writing.

**Schema validation (security M3 — validate BEFORE write):**
Call `const checked = await validatePanelSidecar(sidecar)` from
`scripts/lib/persona-panel/persona-runner.mjs`. It validates new records against
`agents/schemas/persona-panel-sidecar.schema.json` (AJV 2020-12) and requires the catalog source.
If `checked.ok` is false or the call fails, print the errors to stderr and exit 1 without writing.

**Write the validated payload** with `await writeJsonAtomic(sidecarAbsPath, checked.parsed)`
from `scripts/lib/io.mjs` (atomic tmp-then-rename).

**Sidecar schema shape** for a single selected preset (synthetic example).

Use the actual model ID and the 16 hex digits returned by `computePromptHash()`.
Record one output per invocation, including timeouts and dispatch errors. Use the
consolidator's result for the tally and verdict. With grounding enabled, include
the reported `derived_sources` and the optional `consolidation.grounding_diff`.
See `agents/schemas/persona-panel-sidecar.schema.json` for the optional fields.

```json
{
  "schema_version": 1,
  "iso_timestamp": "2026-05-20T14-30-00Z",
  "run_id": "a1b2c3d4",
  "target": "/project/docs/draft.md",
  "source": "plugin-presets",
  "personas_invoked": [
    {
      "name": "pm-lens",
      "version": "1",
      "model": "example-model",
      "prompt_hash": "3fa2d176ae8f9254",
      "timestamp_start": "2026-05-20T14:29:30Z",
      "timestamp_end": "2026-05-20T14:30:00Z",
      "token_usage": { "input": 320, "output": 48, "cache_read": 0, "cache_creation": 0 }
    }
  ],
  "outputs": [
    {
      "persona_name": "pm-lens",
      "mode": "validated",
      "ok": true,
      "verdict": "pass",
      "rationale": "The draft names a measurable outcome for the onboarding change.",
      "recommendations": []
    }
  ],
  "consolidation": {
    "mode_used": "voting-quorum",
    "final_verdict": "PROCEED",
    "votes": { "pass": 1, "fail": 0, "warn": 0, "error": 0, "total": 1 },
    "threshold": "1-of-1",
    "threshold_met": true,
    "dissenting_personas": [],
    "tie_break_applied": true,
    "notes": []
  }
}
```

**Token-usage contract (H4):** Each `personas_invoked` entry records `token_usage` from the
Anthropic API response: `{ input, output, cache_read, cache_creation }`. Agents that do not
return usage data record all fields as `0`.

### Final Report

Emit to stdout:

```
## Persona Panel Report

Target: <$TARGET>
Personas: <N> invoked | Mode: <mode>
Final verdict: <PASS|FAIL|WARN>

| Persona | Tier | Verdict | Rationale (excerpt) |
|---------|------|---------|---------------------|
| <name>  | ...  | pass    | ...                 |
| <name>  | ...  | fail    | ...                 |

Dissenting: <names or "none">
Note: <each entry of `notes`, omit when empty>
Sidecar: .orchestrator/persona-panel/<filename>.json
```

If `final_verdict == "BLOCKED"` (fail): exit with code 1 so CI and wave-executor hooks can gate on the
result. If `final_verdict == "PROCEED_WITH_FOLLOWUPS"` (warn): exit 0 with a warning line on stderr. If
`final_verdict == "PROCEED"` (pass): exit 0.

## Critical Rules

- **NEVER** dispatch more than 20 personas per panel (security M2 cap).
- **NEVER** write a sidecar that fails schema validation — validate BEFORE write (security M3).
- **NEVER** skip `validatePathInsideProject` for the target path OR the sidecar output path (H1).
- **NEVER** use `run_in_background: true` for persona agents — the panel synthesis needs every reviewer's findings before Phase 4; background dispatch would add turn-juggling with no consumer for early results.
- **ALWAYS** validate `model:` fields from the catalog against `MODEL_ID_RE` + aliases (H2).
- **ALWAYS** run `output_contract` structural pre-check before `ajv.compile()` (H3).
- **ALWAYS** emit the `aggregator_warning` to BOTH stderr and sidecar when using
  `coordinator-summary` mode.
- **ALWAYS** treat missing persona verdict as `"fail"` — never silently skip or default to pass.
- Apply the tie rule for `voting-quorum` as documented in Phase 4.

## Anti-Patterns

- Dispatching with an empty catalog or masking repo validation errors with plugin presets.
- Using a single persona as a "quick check" — dispatch all catalog members unless `--personas`
  restricts deliberately. The value is the N-dimensional view.
- Ignoring dissenting personas in `voting-quorum` — record them in the sidecar even when the
  majority passes. They are the signal for trend-tracking (#459).
- Writing the sidecar before schema validation passes — invalid sidecars corrupt trend analysis.
- Calling `ajv.compile()` without the AbortSignal timeout — pathological schemas can block the
  event loop indefinitely.

## See Also

- `scripts/lib/persona-panel/threshold.mjs` — parseThreshold() for `--threshold` specs
- `agents/schemas/persona-panel-sidecar.schema.json` — sidecar JSON Schema (Draft 2020-12)
- `scripts/lib/persona-panel/catalog-loader.mjs` — loadPanelCatalog() for the panel and loadCatalog() for wave gates
- `scripts/lib/persona-panel/persona-runner.mjs` — buildPersonaPrompt() implementation
- `scripts/lib/persona-panel/consolidator.mjs` — consolidation logic (3 modes)
- `scripts/lib/persona-panel/compare.mjs` — Compare Mode prompts and result
- `skills/persona-panel/persona-format.md` — persona file format specification
- `skills/wave-executor/wave-loop.md` — Persona-Gate hook (Phase 5b/3b, added in #458)
- `scripts/lib/path-utils.mjs` — validatePathInsideProject()
- `scripts/lib/io.mjs` — writeJsonAtomic()
- `scripts/lib/agent-frontmatter.mjs` — MODEL_ID_RE, ALLOWED_MODEL_ALIASES
