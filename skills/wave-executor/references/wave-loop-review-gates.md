# Wave Loop — Quality gates and reviewers (Review steps 4–6)

> Resolve `SKILL.md`, `circuit-breaker.md` and `../_shared/…` in the original instructions from the wave-executor skill directory. Follow Markdown links relative to this file.
> Continue [Review Agent Outputs](wave-loop-review.md) after step 3e. Follow the conditions for each gate and reviewer.

4. **Run incremental verification** (per the quality-gates skill at `skills/quality-gates/SKILL.md`, based on the wave's role):

   **Shared-lib touch auto-promotion (#555 FL-3)** — before selecting the role-based gate variant below, check whether this wave touched files under `scripts/lib/`, `hooks/`, or `.husky/`. If so, auto-promote the inter-wave gate from Quality-Lite (Incremental) to Full Gate (typecheck + test + lint). Rationale: an Impl wave that touches shared code has a wider blast radius than the agent can predict — deep-1647 inter-wave 3→4 caught 2 such regressions only because the Lite step happened to run the full test suite. Auto-promotion makes that coverage deterministic without imposing per-session cost on waves that don't touch shared code (W1-D5 chose Option B over the always-full Option A on this exact tradeoff).

   ```js
   import { detectSharedLibTouch } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/quality-gate.mjs';

   const touchResult = detectSharedLibTouch({
     repoRoot: process.cwd(),
     sinceRef: SESSION_START_REF,
     promoteWhenTouched: ['scripts/lib/', 'hooks/', '.husky/'],
   });

   if (touchResult.touched && (waveRole === 'Impl-Core' || waveRole === 'Impl-Polish')) {
     console.log(
       `ℹ Quality-Lite auto-promoted to Full Gate — wave touched shared code: ` +
       `${touchResult.paths.join(', ')} (#555 FL-3)`,
     );
     // Run Full Gate (typecheck + test + lint) instead of the role-default Incremental.
   } else {
     // Existing role-based selection (Discovery: none, Impl-*: Incremental, Quality: Full, Finalization: git status).
   }
   ```

   `detectSharedLibTouch` never throws — on any git failure (invalid sinceRef, detached HEAD, missing repo) it returns `{ touched: false, paths: [] }`, so a probe failure silently falls back to the role-default Incremental rather than blocking the wave. When `waveRole === 'Quality'`, the gate is **already Full** — no further promotion possible, no double-promotion. When `waveRole === 'Discovery'` or `'Finalization'`, this check is skipped entirely (the role's verification semantics don't include a test gate to promote).

   **Baseline cache check (#258, #724)** — before running Incremental quality checks for this wave, consult the session-start Baseline cache. If the cache is still valid and the diff since `$SESSION_START_REF` is narrow (<50 files), skip Incremental for this wave and note the skip in the wave progress update. **The Quality wave is exempt from the skip**: pass the current wave's `waveRole` so `shouldSkipIncremental` hard-returns `skip: false` (reason `quality-wave-full-gate-mandate`) BEFORE any cache/diff logic runs — the Quality-wave Full Gate is mechanically un-skippable (#724 C6). Run that Full Gate as `run-quality-gate.mjs --variant full-gate --receipt` (#1897): a receipt for the identical content tree may answer it, visibly as `reused_from` in the envelope and the event; the baseline cache never does.

   ```js
   // import at the top of the wave-executor runtime
   import { shouldSkipIncremental } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/quality-gates-cache.mjs';

   // waveRole is this wave's role: Discovery | Impl-Core | Impl-Polish | Quality | Finalization.
   // When waveRole === 'Quality', shouldSkipIncremental hard-returns skip=false so the Full Gate
   // ALWAYS runs — the cache short-circuit applies only to the Impl waves.
   const skip = shouldSkipIncremental({ repoRoot: process.cwd(), sessionStartRef: SESSION_START_REF, waveRole });
   if (skip.skip) {
     console.log(`ℹ Incremental quality check skipped — ${skip.reason} (${skip.changedFileCount} files changed).`);
     // proceed to next wave without running Incremental
   } else {
     // run the role-specific quality check as before (per role-specific rules below).
     // For the Quality wave, skip.reason === 'quality-wave-full-gate-mandate' and the Full Gate runs.
   }
   ```

   `shouldSkipIncremental` never throws — on any error (git failure, unreadable cache) it returns `skip: false` so Incremental runs. Full Gate at session-end is NEVER skipped, and after the Quality wave is likewise NEVER skipped — as of #724 the Quality-wave mandate is enforced MECHANICALLY via the `waveRole` parameter (not prose): see the close-safety invariant in `skills/quality-gates/SKILL.md § Baseline Cache (#258)`.

   - After **Discovery**: no verification needed (read-only)
   - After **Impl-Core**: Incremental quality checks per quality-gates (test changed files, typecheck)
   - After **Impl-Polish**: Incremental quality checks + integration verification
   - **Integration verification (#2466)**, after every implementing wave: for each `Wiring:` line of the wave's tasks run `grep -nF '<anchor>' <file>` (the line's `check:` command when it names one). Each hit is the proof. Lines of a Wiring-Lock task that has not run yet are skipped; a `Wiring: none — … wired by Wiring-Lock task <id>` line is checked after that task's wave instead. Each miss, and each `UNWIRED:` an agent reported, goes into the next implementing wave as a task with that file in its scope; when a Wiring-Lock task in that wave already owns the file, the line is added to that task instead of a new one. After the last implementing wave it goes to session-end Phase 1.2 as partially done. Do not mark a miss as done, and do not wire it in a Quality or Finalization agent outside its scope.
   - **Simplification pass** (at the start of the Quality wave, before test/review agents):
     1. Identify all files changed in this session: `git diff --name-only $SESSION_START_REF..HEAD`
     2. Partition the list into **production files** (exclude `*.test.*`, `*.spec.*`, `__tests__/`) and **test files** (exactly that excluded set). Both branches below are independent: skip a branch when its partition is empty; skip the pass entirely only when BOTH partitions are empty — then proceed directly to test/review agents.
     3. Dispatch 1-2 simplification agents with:
        - Changed file list (production files only — exclude `*.test.*`, `*.spec.*`, `__tests__/`)
        - Reference: `slop-patterns.md` from the discovery skill directory — include the actual patterns in the agent prompt
        To include the patterns: read `skills/discovery/slop-patterns.md` and paste the full content into the agent prompt under a "## Slop Patterns Reference" heading. Do NOT ask the agent to read the file itself — include it inline so the agent has zero-dependency context.
        - Reference: project's CLAUDE.md (or AGENTS.md on Codex CLI) conventions
        - Instruction: "Review each changed file for AI-generated code patterns. Apply targeted simplifications: remove unnecessary try-catch around non-throwing operations, delete over-documentation (params that repeat the name, returns that say 'the result'), replace re-implemented stdlib functions with standard alternatives, simplify redundant boolean logic (if/else returning true/false, double negation, explicit boolean comparisons). Do NOT change functionality. Do NOT touch files you weren't given. Do NOT commit."
        - Tools: Read, Edit, Grep, Glob
        - Model: sonnet
     4. **Test-consolidation branch** — in the SAME dispatch round as step 3, dispatch exactly 1 test-consolidation agent with:
        - File list: the test partition from step 2 (this session's changed test files) plus their immediate neighbours (sibling test files covering the same module — resolve via the production file's basename, e.g. `foo.mjs` → `tests/**/foo*.test.mjs`)
        - Instruction: "Consolidate this test corpus. (a) Merge duplicated tests that differ only in input/expected values into ONE parameterized test (table-driven / `it.each`). (b) DELETE any test that fails the falsification check — ask for each test: *would this test go RED if a real bug were introduced in the code it claims to cover?* If no, it catches nothing; remove it. (c) DELETE getter/setter tests, framework-behaviour tests, and prose-presence tests (assertions that a doc/skill file merely CONTAINS a phrase) — see `.claude/rules/testing.md` § 'Test Quality — False-Positive Prevention' and § 'When NOT to Write Tests'. Do NOT touch production files. Do NOT commit."
        - **Contract**: the set of bugs the suite catches may only stay the same or GROW. Never delete a test that is the sole falsifier of a real behaviour — when in doubt, keep and report it. Deletions are a SUCCESS outcome, not a regression: a net-negative test LOC with an unchanged bug-catch set is the intended result of this branch.
        - **Report**: the agent MUST emit `test_delta: {added, removed, consolidated, net_loc}` in its report so the coordinator can record the pass's effect.
        - Tools: Read, Edit, Grep, Glob
        - Model: sonnet
     5. After the simplification and test-consolidation agents complete, proceed to Quality test/review agents
   - **Review panel = primary bug-catch mechanism (Quality wave)**: the Quality wave's central verification instrument is a multi-persona review panel — `security-reviewer`, `qa-strategist`, `architect-reviewer` — dispatched read-only (Read/Grep/Glob/Bash, no Edit/Write) and scoped to the FULL session diff `$SESSION_START_REF..HEAD`, not to a single wave's file scope. Test-writing in this wave is need-gated, not default (see `SKILL.md` § "Agent Prompt Best Practices" point 5): an agent writes a test only for a bug it can name.
     Rationale — 2026-07 evidence: the HIGH/MED product bugs actually caught in this repo's sessions came from panel review (argument injection in a base-branch value, a fail-open config gate, a never-wired max-proposals cap, a glob-metacharacter bypass), not from growth of the test corpus. Panel breadth over the full diff also catches coordinator-written code, which per-wave agent scopes never cover.
   - After **Quality**: Full Gate quality checks per quality-gates (typecheck + test + lint, must all pass)
     (Full Gate is NEVER skipped regardless of cache state — this is the close-safety invariant. As of #724 this mandate is MECHANICAL, not prose-only: the Baseline cache check above passes `waveRole: 'Quality'`, so `shouldSkipIncremental` hard-returns `skip: false` before any cache/diff logic. A targeted/incremental pass is necessary but NOT sufficient — the Quality-wave completion requires the full typecheck + test + lint run.)
   - After **Finalization**: final git status check

#### Auto-Fix Protocol (#521)

When `verification-auto-fix.enabled: true`, the inter-wave Quality-Gate uses
`runQualityGateWithRetry()` to dispatch up to `max-retries` (default 2)
fixer-agent attempts before aborting.

Per attempt:
1. Run quality-gate (lint, typecheck, test in order).
2. On failure, collect: failure output, corrective_context from
   `.orchestrator/current-session.json`, changed files since last green SHA.
3. Dispatch code-implementer fixer-subagent with the bundle.
4. Re-run quality-gate.
5. After max-retries → write `.orchestrator/metrics/verification-failures/<ts>.json`
   diagnostics bundle and abort the wave.

See `SKILL.md` § "Inter-Wave Quality-Gate (with Auto-Fix Loop — #521)" for
the full invocation pattern.

##### STATE.md Deviation — Auto-Fix Result

After `runQualityGateWithRetry()` returns:

- **If `result.ok === true`:** No deviation entry — quality gate passed, wave proceeds normally.
- **If `result.attempts > 1` and `result.ok === true`:** Append ONE entry to `## Deviations` in `<state-dir>/STATE.md`:
  ```
  - [<ISO 8601 UTC>] Wave N auto-fix succeeded after N attempts (max-retries config: M). Failed gate(s): <gate-names>. Final pass on attempt N.
  ```
- **If `result.ok === false`:** Append ONE entry to `## Deviations` in `<state-dir>/STATE.md`:
  ```
  - [<ISO 8601 UTC>] Wave N auto-fix exhausted retries after N attempts (max-retries config: M). Failed gate: <gate-name>. Diagnostics bundle: <bundlePath>. Coordinator to review bundle and decide: fix manually, disable auto-fix and retry, or abort wave.
  ```

Use `appendDeviationOnDisk(repoRoot, isoTimestamp, message)` from `scripts/lib/state-md.mjs`.
This is a **coordinator-only** write — fixer-subagents do not write STATE.md. The lock library
ensures atomicity if multiple coordinator-level deviations land in the same wave.

---

5a. **Persona-reviewer dispatch** (opt-in, gated by `wave-reviewers` config):
   - Read `wave-reviewers` from Session Config. If the key is absent or the array is empty → skip this step entirely (no-op).
   - Applicable waves: **Impl-Core** and **Impl-Polish** only. Skip for Discovery, Quality, and Finalization waves.
   - Review in parallel with read-only scope. On Claude Code verify each plugin `reviewerName` per `skills/_shared/platform-tools.md` § Agent Dispatch Pattern. Report unavailable reviews as pending. Plugin example:
     ```
     // Dispatch all configured reviewers in parallel (Promise.all semantics)
     Agent({
       description: "Persona review — <reviewer-name> — Wave N",
       prompt: "<include: wave scope, changed files list, relevant plan section>",
       subagent_type: `${pluginManifest.name}:${reviewerName}`,
       run_in_background: false   // deliberately blocking — see below
     })
     ```
   - **`run_in_background: false` here is deliberate, not an oversight.** Reviewers are dispatched AFTER the quality gate and are NOT in the session plan's agent list, so [wave-loop-preflight.md](wave-loop-preflight.md) § Started-Set Verification has no expected-set to check them against and the launch ack — the only thing a background dispatch returns — is explicitly not countable. There is also no consumer for early results: the next step needs ALL reviewer verdicts before it can act (`skills/persona-panel/SKILL.md` § "background dispatch would add turn-juggling with no consumer for early results"; `skills/session-start/SKILL.md` names persona-panel among the keep-false skills).
   - Each reviewer returns its findings in its final message. The coordinator writes each reviewer's returned findings to `.orchestrator/audits/wave-reviewer-<wave>-<reviewer-name>.md`.
   - **Findings are ADVISORY**: reviewer output never blocks the subsequent wave. After all dispatched reviewers complete:
     - If any reviewer reports **WARN**: surface the findings to the user in the wave progress summary. Feed actionable items into the next wave's agent assignments (step 3 — Adapt Plan). If a WARN/FAIL finding is surfaced but NOT converted into a fix task for the next wave, append ONE line to `## Deviations` via `appendDeviationOnDisk(repoRoot, isoTimestamp, message)` (#730/H5): `- [<ISO 8601 UTC>] Wave N reviewer finding overridden (not actioned): <one-line finding>.` — session-end Phase 2.6 (Broken-Window Budget) walks these entries at close.
     - If any reviewer reports **FAIL**: surface the findings prominently in the wave progress summary with a `[REVIEWER FAIL]` prefix. Still proceed to step 5 (session-reviewer) — do not halt wave execution.
     - If all reviewers report **PASS** or produce no findings: log a one-line note and continue.
   - **Default behaviour unchanged**: when `wave-reviewers` is absent or `[]`, this step is a no-op and the wave loop proceeds exactly as before.
   - Supported reviewer names (plugin-provided): `architect-reviewer`, `qa-strategist`, `analyst`. Custom reviewer agents in `agents/` are also valid if their `name` frontmatter matches.

5. **Session-reviewer dispatch** (after Impl-Core, Impl-Polish, and Quality waves only):
   - When integrating reviewer findings, follow the receiving-review protocol — see `.claude/rules/receiving-review.md` for the 6-step pattern (READ → UNDERSTAND → VERIFY → EVALUATE → RESPOND → IMPLEMENT) and the forbidden-phrase list.
   - After **Impl-Core** and **Impl-Polish** waves, review the wave output. On Claude Code verify `session-reviewer` per `skills/_shared/platform-tools.md` § Agent Dispatch Pattern. If unavailable, report the pending review. Otherwise dispatch:
     ```
     Agent({
       description: "Review wave N output",
       prompt: "<include: session plan, wave results, changed files list, acceptance criteria>",
       subagent_type: `${pluginManifest.name}:session-reviewer`,
       run_in_background: false   // deliberately blocking — same reason as step 5a
     })
     ```
   - **`run_in_background: false` here is deliberate**, for the same reason as step 5a: the session-reviewer runs after the quality gate, is not in the session plan's agent list (so Started-Set Verification has no signal for it), and its verdict is needed whole before step 3 (Adapt Plan) can consume it.
   - The session-reviewer checks changed files against the plan and reports PASS/WARN/FAIL per category (implementation, tests, TypeScript, security, silent failures, test depth, type design, issues).
   - A finding blocks only with its `repro:` line, a command that fails while the defect exists, or `repro: n/a — <reason>` (#2519). Read the command before you run it. If it passes on the current tree, the defect is already gone or was never shown: do not plan a fix for it. Hand the line to the fixing agent as its check. A finding without the line is a follow-up.
   - If the session-reviewer reports **WARN or FAIL** findings: add fix tasks to the next wave's agent assignments (feed into step 3 — Adapt Plan). If a WARN/FAIL finding is surfaced but NOT converted into a fix task for the next wave, append ONE line to `## Deviations` via `appendDeviationOnDisk(repoRoot, isoTimestamp, message)` (#730/H5): `- [<ISO 8601 UTC>] Wave N reviewer finding overridden (not actioned): <one-line finding>.` — session-end Phase 2.6 (Broken-Window Budget) walks these entries at close.
   - After the **Quality** wave: dispatch the session-reviewer with **full session scope** (all files changed since session start, not just the current wave). Use `git diff --name-only $SESSION_START_REF..HEAD` to provide the complete changed files list.
   - Include `SESSION_START_REF` (captured in Pre-Wave 1) in the session-reviewer prompt so it can compute the full changed files list independently.
   - **Relationship to session-end Phase 1.8:** Wave-level session-reviewer runs provide incremental feedback during execution. Session-end Phase 1.8 runs a final comprehensive review of ALL changes. Both are complementary — wave reviews catch issues early, session-end review is the final quality gate.
   - **Discovery** and **Finalization** waves: skip session-reviewer dispatch — Discovery is read-only and Finalization is a final git status check only.
   - This is complementary to the incremental verification in step 4 — the session-reviewer provides deeper analysis (security, silent failures, test depth, type design) that automated checks do not cover.
5b. **Design review on UI touch (#1452)** — after Impl-Core and Impl-Polish; default on, advisory. `$DR` = `node "${CLAUDE_PLUGIN_ROOT}/scripts/design-review.mjs"`; pass `--since <session-start-ref> --since-time <started_at>` (STATE.md, only when it is this session's, see session-end § 2.7) to every call.
   - `$DR detect --files-from <this wave's files_changed> --json`. `touched: false` → skip. `reviewable: false` → `$DR record --status not-reviewable --reason "<reviewable_reason>"`, report it, done.
   - Capture the touched routes with `skills/test-runner/SKILL.md` Phases 1–2 (1440 and 390). Skip surfaces with `rounds[route] == max_rounds`.
   - When the test profile resolves to macOS (`peekaboo-driver`), do not dispatch the driver: its permission probe asks the operator (AskUserQuestion) before it fails, and 5b never waits for an answer. Record `$DR record --status not-reviewable --reason "macOS capture skipped in 5b: peekaboo-driver would ask for permissions"`, report it, and continue the wave (lead decision 2026-11-30, #2065 point 5).
   - If the target cannot be resolved or the capture fails for any reason, `$DR record --status not-reviewable --reason "<what failed>"`, report it, and continue the wave: the design review never halts a wave.
   - `designer` in `detect` → `$DR critique --image <page-top 1440> --viewport 1440x900 --image <page-top 390> --viewport 390x844 [--section-image <png> --section-viewport <WxH>] --value "<what the page is for>" --json` (Bash timeout 540000 ms: each shot may take up to 240 s (`DEFAULT_CRITIQUE_TIMEOUT_MS`) and at most 2 run at once (`CRITIQUE_CONCURRENCY`), so up to 4 shots take at most 480 s; pass at most 4 shots per call, and put further section shots into another call); `reviewer: "none"` or no `designer` → test-runner Phase 3 (`ux-evaluator`), no Phase 4.
   - The CLI passes `--role first-view` for `--image` and `--role section` for `--section-image`, so a section is judged without the page value sentence. An older `designer` that rejects `--role` is rerun without it; the output then carries `role_fallback` (a `WARNING` line when sections were sent). Copy it into the wave progress update and do not act on value-sentence findings for section shots. `verdict` is agentic-designer's rule-derived verdict (`answer.verdict`), not the model's own (`modelVerdict`).
   - Show verdict and findings in the wave progress update. Only when `act_on_verdicts: true` do they create work (critique `actions`; ux-evaluator findings → next-wave tasks); otherwise nothing is planned from them (agentic-designer#85).
   - `$DR record --status reviewed --surface <route> --reviewer <designer|ux-evaluator> --verdict <v> --run-dir <RUN_DIR> --findings <n> --wave <N>`, whatever the verdict. A refused third round or `limit_reached` with open findings → owner decision (lead-guided: Open Question) only when `act_on_verdicts: true` (`limit_action: "owner-decision"`). With `act_on_verdicts` off (the default, `limit_action: "record-only"`) the findings are recorded only: no owner decision, no Open Question.
6. **Pencil design review** (after Impl-Core and Impl-Polish roles only, if `pencil` configured in Session Config):
   a. Check Pencil app state: `mcp__pencil__get_app_state`. If the configured `.pen` file is not open, open it through the `mcp__pencil__execute` surface (an Open/activate call on `filePath` — `.pen` files are encrypted, so never `Read`/`Grep` them; follow the tool's own input schema, which the Pencil MCP server instructions describe as "be aware of the .pen schema and the instructions for the execute tool"). If that also fails → skip with note "Pencil review skipped — .pen file unavailable."
   b. Get design structure: `mcp__pencil__execute` with a **Get visitor** scoped to `filePath: "<pencil-path>"` at depth 1 (top-level frames) or depth 2 (frame children) — find frames relevant to this wave's UI work. Read the execute tool's input schema for the exact visitor shape before calling; do not guess it.
   c. Render relevant frames: there is no direct screenshot tool on the current surface — use `mcp__pencil__browser` to view/capture each frame matching the wave's UI tasks (`filePath` plus the frame's node id).
   d. Read the actual UI files changed in this wave (from agent outputs).
   e. **Compare**: layout structure, component hierarchy, visual elements (headings, buttons, inputs, cards), responsive behavior.
   f. **Report** in wave progress:
      `- Design: [ALIGNED / MINOR DRIFT / MAJOR MISMATCH] — [specific findings]`
   g. **Act on results**:
      - ALIGNED → proceed to next wave
      - MINOR DRIFT → add fix tasks to next wave (no pause)
      - MAJOR MISMATCH → **PAUSE wave execution**:
        1. Report specific mismatches to user
        2. AskUserQuestion: "Continue as-is", "Revise plan for remaining waves", "Abort session"
           > If AskUserQuestion is unavailable (Codex CLI), present as numbered list.
        3. If "Revise" → re-run session-plan for remaining waves only
        4. If "Abort" → mark remaining waves as DEFERRED, proceed to session-end

   Always use the `filePath` parameter on Pencil MCP calls. Only review frames relevant to the current wave, not the entire file. The live tool names (`mcp__pencil__get_app_state`, `mcp__pencil__execute`, `mcp__pencil__browser`) have one definition in code — `PENCIL_TOOL_NAMES` in `scripts/lib/ux-grill/pencil-coverage.mjs`; the pre-2026 tool surface it replaced no longer exists (dead names enumerated in that module's JSDoc).

Return to [Review Agent Outputs](wave-loop-review.md) at step 7, Capture wave metrics, before adapting the plan.
