# Phase 5: Issue Cleanup

> Sub-file of the session-end skill (#1157 — agentskills.io: SKILL.md core < 500 lines, procedure in `references/`). Extracted VERBATIM from `skills/session-end/SKILL.md`; `SKILL.md` keeps a one-line stub naming this phase and its gate condition.

## Phase 5: Issue Cleanup

> **VCS Reference:** Use CLI commands per the "Common CLI Commands" section of the gitlab-ops skill.

1. **Close resolved issues — one command strips, closes and verifies (#308):** run the CLI ONCE with every resolved issue ID, `--vcs` taken from Session Config. An `[Abnahme]` issue is never in that list: it closes only on oracle evidence (`plan-verification.md` § 1.1b, #1678).

   ```bash
   mkdir -p .orchestrator/tmp
   node "${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-close-strip-labels.mjs" --close --vcs <gitlab|github> <iid> [<iid> ...] \
     > .orchestrator/tmp/<sid>-close.jsonl; close_rc=$?
   cat .orchestrator/tmp/<sid>-close.jsonl; echo "close exit=$close_rc"
   ```

   The stdout goes to `.orchestrator/tmp/<sid>-close.jsonl` (same `<sid>` as step 3b.3, which reads it for the issue balance); stderr stays on the terminal. Redirect, never pipe: `| tee` would make `$?` the exit of `tee`, and `${PIPESTATUS[0]}` is empty in zsh (`.claude/rules/bash-harness-pitfalls.md` § 6). `close_rc` is the close CLI's own exit code — non-zero still means an ID did not verify as closed. If no issue was resolved, the CLI is not run; step 3b.3 must omit `--close-results` even if a file from an earlier close with the same `<sid>` exists, so it falls back to `issues_closed` of the session record.

   For each ID, in this order, it strips every `status:*` label (a closed issue carrying `status:in-progress` or `status:ready` skews dashboard filters and discovery heuristics), closes the issue, then re-reads it. It prints one JSON line per ID — `{"id","stripped","closed","state"}`, plus `stripError` / `error` when a step failed — and exits 1 when any ID did not verify as closed. Pass `-R <spec>` only to override the repo; without it the repo resolves from the git remotes (#839). Do not hand-roll `stripStatusLabels` + `glab issue close` instead: that two-step prose path was skipped often enough that 339 closed issues still carried `status:in-progress` (measured 2026-09-19).

   **Read the JSON, not just the exit code.** `closed: true` means the platform itself reported `state: closed` on the re-read. Every line with `closed: false` is a finding for the Phase 6 Final Report, quoting its `error`. Never report that issue as done. Stripping is non-fatal: a failed strip is printed to stderr, recorded as `stripError`, and the close still runs. List those IDs in the Final Report so the label can be removed by hand. Stripping is idempotent: an issue without `status:*` labels gets no update call.

   Then add the closing note per issue with the note command from the "Common CLI Commands" section of the gitlab-ops skill (the CLI posts no notes).

2. **Update in-progress issues**: ensure labels reflect actual state using the issue update command
3. **File the last Phase 1.85 plan — the only filing list (#769, #2174).** Every `issue` item, whatever its `source`, is filed here exactly once; no other step files one. What the plan does not contain is not filed: neither what the gate dropped nor what the rest wave finished. A candidate found after that plan (Phase 2 onwards) that has no issue yet joins the list first; what Phase 2 or 3.2 already filed itself (a failed check, "Warn + carryover and close", a broken-window issue) stays off it, or it would be filed twice. Re-run § 1.85 step 2 with `--skip "found after the follow-up wave"`.
   - **`checklist` items first:** read the origin issue, add one `- [ ] <title>` line per item under `## Folgepunkte` in its description, skip a line that is already there, write it back and re-read it. If the issue is closed, or writing or re-reading fails, set the item's `disposition: "collector"`; step 3b then carries it.
   - **Template by source:**
     - `partially-done` (1.2) → `[Carryover] <task>` (labels `priority::<original>`, `status:ready`).
     - `spiral-failed` (1.6) → fire the deferred `createSpiralCarryoverIssue({ taskDescription, kind, context, priority: 'high', vcs })` (idempotent task-hash dedup — payload comes from the candidate's `_spiral` annotation set in Phase 1.6 step 5).
     - `discovery` → the template under "Discovery Issue Creation" below.
     - Everything else (`emergent`, `review`, `question`, …) → a **normal** issue with its own `priority::` label and `status:ready`, NOT the `[Carryover]` template.
     - `not-started` (1.3) with its own issue is a `keep` item: nothing new, that issue stays `status:ready`. Without one → `[Carryover] <task>`, like `partially-done`.
   - **`issue-budget.small-findings: collect`:** the hook refuses an issue with `priority::low` or without a priority label. Before filing such an `issue` item: a security or confidential finding is created with `--confidential` (on GitHub, which has no confidential issues: a private security advisory), never put into an open list; an unclassified item gets its class and priority first and is planned again; an owner decision or requested work with a low priority gets a line `Planned: <reason>` in its description. An item that is small after that becomes `disposition: "collector"` (step 3b).
   - **Dropped middle-band items:** file NO `[Carryover]` duplicate; the origin issue stays open and unchanged. Record each drop in the Phase 6 Final Report under `### Dropped at Handover Gate` with its origin-issue reference and a reason slot.
   - **Fail-open / gate skipped:** when Phase 1.65 skipped fail-open, the carry-list is ALL candidates (status quo) and there is no drop-list.
   - **Mark answered open questions `[x]` durably — run this after step 3b (#769):** then, on the completed side of the Quality Gate, persist each answered open question captured in-memory at Phase 1.65 Step 4 to STATE.md via the lock-guarded sibling helper (PSA-005). Writing this only after the filing is the load-bearing correctness invariant: an earlier Quality-Gate abort leaves every question `- [ ]` on disk, so it correctly re-surfaces via `readOpenQuestions().filter(!answered)` on re-close — the `[x]` mark now reflects a COMPLETED handover, never a mid-close state a later abort would invalidate. The work an answer implies may be an `issue` (this step) or a `collector` line (step 3b); after 3b both exist:

     ```js
     import { markOpenQuestionAnsweredOnDisk } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/state-md.mjs';
     // answeredQuestions captured in Phase 1.65 Step 4 (in-memory, un-persisted until now)
     for (const { question, answer } of answeredQuestions) {
       await markOpenQuestionAnsweredOnDisk(repoRoot, question, answer); // "- [ ] Q" → "- [x] Q → Antwort: <answer>"
     }
     ```

     Fail-open: a `markOpenQuestionAnsweredOnDisk` failure is non-fatal — log a WARN and proceed with the close; the question simply stays `- [ ]` and roundtrips to the next session.

3b. **Drain the issue-budget overflow — exactly ONE collector artefact (issue-budget):** when this session's budget file (`budgetStatePath(repoRoot, accountingSessionId)` → `.orchestrator/runtime/issue-budget/<hash>.json`, #1141) has a non-empty `overflow[]`, the session hit its `issue-budget.max-per-session` cap and every over-cap creation was PARKED rather than filed. Fold the whole list into a single artefact so nothing is silently dropped. The same single collector also carries the `collector` items of the § 1.85 plan, so the step runs when EITHER `overflow[]` is non-empty OR such an item exists.

    **Ordering (load-bearing):** run this as the LAST issue-creating action of Phase 5, after step 3, and re-read the counter file at that moment. Step 3 can itself push new entries into `overflow[]`; draining early would leave them unfiled.

    ```js
    import { readFileSync } from 'node:fs';
    import {
      readBudgetState,
      budgetStatePath,
      resolveIssueBudgetSessionId,
    } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-budget.mjs';

    // `sessionId` is the physical raw lock/registry identity from session-start.
    const rawSessionId = sessionId;
    let currentSession = null;
    try {
      currentSession = JSON.parse(
        readFileSync(`${repoRoot}/.orchestrator/current-session.json`, 'utf8'),
      );
    } catch { /* no verified semantic accounting bridge */ }
    const accountingSessionId = resolveIssueBudgetSessionId(rawSessionId, currentSession);
    const state = readBudgetState(repoRoot, accountingSessionId);
    // { sessionId, count, exempt, overflow: [...] }
    ```

    `accountingSessionId` may be semantic only after
    `currentSession.session_id === rawSessionId`; this is budget accounting, not
    lock/registry ownership. When that proof is absent it remains the raw id.
    A host rotation that changes both raw and semantic values has no guaranteed
    budget continuity.

    - **The plan's `collector` items share this collector (#1947, #2174).** Each becomes one checklist line instead of its own issue. Build the body with the pure function and file `plan.collector` once; file nothing from `plan.single` (`issue` items belong to step 3), except a confidential or security finding that was routed here by mistake: create it alone as in step 3, confidential:

      ```js
      import { planBacklogCollector } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-balance.mjs';
      const plan = planBacklogCollector({
        sessionId: accountingSessionId,
        findings: collectorItems,    // ONLY `disposition: "collector"`, incl. those step 3 re-routed (+ source, file?, line?)
        overflow: state.overflow,    // issue-budget overflow[] — same collector
        overflowPath: budgetStatePath(repoRoot, accountingSessionId),
        thisRepo,                    // repo spec; foreign-repo overflow entries keep their description out
      });
      // plan.stop !== null → stop, see below
      // plan.collector === null → no collector item and no overflow: file no collector
      ```

      **`plan.stop` is set → stop the close here.** At least one parked entry is confidential, or nothing shows that it is open (entries that an older version parked carry no mark). Print `plan.stop` and nothing else about it: no title, no text, no command, neither in the chat nor in an issue, a note or the Final Report. Create no collector, add nothing to an existing one, write no vault note and leave `overflow` as it is. The operator opens the file, creates each confidential entry alone as a confidential issue (on GitHub: a private security advisory) and removes it from the file, and sets `"confidential": false` on each entry that may be public. Then run step 3b again. Never set that mark yourself.

      `planBacklogCollector` renders the overflow entries by exactly the rules below, so the collector body is code, not hand-assembled. Old issues are never closed automatically (explicitly rejected in #1947).
    - **Checklist heading for issues and notes.** Use `## Folgepunkte, niedrig und mittel (gebündelt, #1947)` if any collected finding is medium, otherwise `## LOW-Folgepunkte (gebündelt, #1947)`. When adding to an existing checklist, include earlier findings in that decision and update the heading in place. Overflow alone needs no findings heading.
    - **`issue-budget.overflow: collect-issue` (default)** — first search open issues for `[Backlog-Sammel] <accountingSessionId>`. If one exists, append the new lines to its description, set the count in the title to the sum and re-read it. Otherwise create exactly ONE issue:
      - Title: `[Backlog-Sammel] <accountingSessionId>, <N> zurückgestellte Punkte` (`N` = `collector` items + overflow entries; `plan.collector.title`)
      - Labels: `type::backlog`, `priority::low`
      - Body (`plan.collector.body`): a findings checklist when there are `collector` items, then a Markdown checklist with one `- [ ]` line per `overflow[]` entry (`title` when present, otherwise the truncated `command`, plus its `at` timestamp). Since #1314 an entry may also carry `description`, `repo` and `truncated`; older entries have only `title`/`command`/`at` and render exactly as before.
        - `description` present → put it under the line as a collapsed `<details><summary>Beschreibung</summary>` block, verbatim. If `truncated: true`, append `(gekürzt)` to the summary.
        - `truncated: true` and NO `description` (the body file was over 1 MiB and was not read) → add an indented line `Beschreibung zu groß, nicht übernommen`.
        - `descriptionUnresolved: 'cwd-changed'` → add an indented line `Beschreibung nicht aufgelöst (cd in der Kette)`; the raw `command` still names the file.
        - `repo` present and NOT this repo → render ONLY the title line, `Ziel: <repo>`, and `Beschreibung zurückgehalten (Ziel-Repo abweichend) — liegt im Budget-Zustand`. Never put that entry's `description` into this repo's collector: it would silently change the content's visibility. The counter file keeps it until the overflow reset.
        - `repo` present → add an indented line `Ziel: <repo>` under the entry. All entries stay in the ONE collector in this repo (no second collector per foreign repo): the cap is per session, and a second create would itself need an exemption; the `Ziel:` line is what the operator re-files against.
      - This collector issue is itself EXEMPT from the cap (`[Backlog-Sammel]` is in the exemption list in `scripts/lib/issue-budget.mjs`), so it always lands even at count == max.
    - **`issue-budget.overflow: vault-note`** — create no issue. Check `vault/00-inbox/<accountingSessionId>-backlog-sammel.md` (relative to `vault-integration.vault-dir`). If it exists, read it and append only new entries under the matching headings. Preserve its frontmatter and earlier entries. Only if the note is absent, create it with valid vault frontmatter and `plan.collector.body`. Re-read the note to verify the entries.
    - Once the collector contains all entries (never after a `plan.stop`), reset `overflow` to `[]` in the counter file and record the collector issue ID / note path in the Phase 6 Final Report under `### Zurückgestellt (issue-budget)`.
    - **Never exempt-by-accident:** the cap never applied to `priority::critical`, the carryover class (`[Carryover]`, SPIRAL/FAILED, `type::carryover`), or `broken-window` closure issues, so nothing on the Phase 1.65 carry-list can ever appear in `overflow[]`. The promises at Phase 1.8 ("SPIRAL / FAILED agent carryover … non-deselectable") and the Critical Rule "ALWAYS create issues for unfinished PLANNED work" stay intact by construction.
    - Fail-open: a missing or malformed counter file means "no overflow" — log a WARN and continue the close.
    - **3b.2 — Reconcile the record against the ledger (#1163 follow-up):** the drain answers "what did the cap park?"; this answers the prior question "did the cap ever run?". Call `reconcileIssueBudget` from `scripts/lib/issue-budget-reconcile.mjs` on the **in-memory session record** — the one Phase 3.7 is about to append to `.orchestrator/metrics/sessions.jsonl`, not a record read back from it. `issues_created` has NO code producer anywhere in this repo: it is the coordinator's own hand-assembled count, which is exactly why cross-checking it against a mechanically-written ledger is meaningful — the two halves have independent producers.

      ```js
      import {
        reconcileIssueBudget,
        emitIssueBudgetReconciled,
        formatIssueBudgetReconcileWarn,
      } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-budget-reconcile.mjs';

      const reconcile = reconcileIssueBudget({
        repoRoot,
        record: sessionRecord,          // in-memory, pre-write (Phase 3.7 appends it later)
        sessionId: accountingSessionId, // semantic key
        rawSessionId,                   // raw lock/registry key — BOTH are summed, never preferred
        config: config['issue-budget'],
      });
      await emitIssueBudgetReconciled(repoRoot, reconcile);
      console.log(formatIssueBudgetReconcileWarn(reconcile));
      ```

      `reconcile.verdict` is one of `match` (everything the record claims is accounted for), `no-ledger` (`recorded > 0` and no counter file existed under EITHER key — the hook never charged a single create, so the cap was silently OFF; measured once at 26 recorded creations with no counter file), `escaped` (a ledger exists but `recorded > charged + exempt`), or `stale-record` (the ledger has spend and the record claims none — there the RECORD is the suspect half). `emitIssueBudgetReconciled` writes `orchestrator.issue_budget.reconciled` to `.orchestrator/metrics/events.jsonl`; `formatIssueBudgetReconcileWarn(result)` renders one info line on `match` and a path-quoting warning otherwise — print it in the Phase 6 Final Report under `### Zurückgestellt (issue-budget)`. Never throws, never blocks the close.

      **Two ordering constraints, both load-bearing:**
      1. **After the drain.** The drain resets `overflow[]` to `[]` and files the collector issue (itself exempt) — reconciling before it would read an overflow count that is about to change and miss the collector's own exempt charge.
      2. **Before `reapStaleBudgetFiles`.** The reap deletes counter files; THIS session's file is exempt by age, but a session whose accounting key flipped mid-session has spend under a second key that is NOT exempt. Reaping first can therefore remove the very file this check reads, turning a real `escaped` into a false `no-ledger`.

    - **Then reap stale counter files (#1151):** the per-session split (#1141) writes one file per accounting session and nothing ever deleted them, so `.orchestrator/runtime/issue-budget/` grew without bound in every working copy. After the drain, sweep files older than 14 days; THIS session's file is exempt regardless of age, and the call is best-effort (it never throws, so it can never abort the close).

      ```js
      import { reapStaleBudgetFiles } from '${CLAUDE_PLUGIN_ROOT}/scripts/lib/issue-budget.mjs';

      const { removed } = reapStaleBudgetFiles({ repoRoot, sessionId: accountingSessionId });
      if (removed.length) console.log(`issue-budget: reaped ${removed.length} stale counter file(s) (> 14 d)`);
      ```

    - **3b.3 — Issue balance of this session (#1947):** after the reconcile, measure what this session added to and removed from the backlog. Write the in-memory session record to `.orchestrator/tmp/`, then run the command below. Add `--close-results .orchestrator/tmp/<sid>-close.jsonl` only if the step-1 close CLI ran during THIS `/close` invocation. File existence alone is not evidence of a current result: a repeated close with the same `<sid>` can leave an old file. Without the option, the script falls back to `issues_closed` of the session record.

      ```bash
      node "${CLAUDE_PLUGIN_ROOT}/scripts/issue-balance.mjs" --record .orchestrator/tmp/<sid>-record.json \
        --session-id <accountingSessionId> \
        --raw-session-id <rawSessionId> --vcs <gitlab|github> --followups <n>
      ```

      `--followups` = how many of the issues created in this session are follow-ups of its own work (the `issue` items of the last § 1.85 plan that were filed, plus any filed earlier). Add `--finding-session` when the session's purpose was finding (discovery, audit, ux-grill): it may end in plus without the hint. The line then reads e.g. `+2 angelegt (davon Folgepunkte: 2), −5 geschlossen, Saldo −3`. A plus balance adds `⚠ mehr angelegt als erledigt`; it never blocks.

      It prints one line, e.g. `Issues dieser Session: +7 angelegt, −3 geschlossen, Saldo +4 (Repo heute: +11) — Grundgesamtheit: …; gemessen <ISO>`. Sources, in order: created = `issues_created` of the record, else the issue-budget ledger (`count + exempt`, both keys); closed = the close CLI's `closed: true` lines (platform re-read), else — when `--close-results` is omitted or that file does not exist — `issues_closed`; a file that exists but is unreadable or malformed is `nicht messbar`, never a fallback; "Repo heute" = ONE `glab api`/`gh api` read of issues updated since local midnight, 10 s timeout (`--no-repo` skips it). Each value is measured, `kein Wert (…)` or `nicht messbar (…)` — never print an unmeasured value as `0`. Copy the line verbatim into the Phase 6 Final Report under `### New Issues Created`. Never blocks the close; exit is 0 in every measurement state.

#### Discovery Issue Creation (if discovery ran in Phase 1.5)

Step 3 files these like every other `issue` item of the last § 1.85 plan; nothing is filed here. Template:

- Title: `[Discovery] <description>` (truncated to 70 chars)
- Body: `**Probe:** <probe>\n**File:** <file>:<line>\n**Severity:** <severity>\n**Confidence:** <confidence>%\n**Recommendation:** <recommendation>`
- Labels: `type:discovery`, `priority::<severity>`

Log each created issue ID for the Final Report and update the `discovery_stats.issues_created` count.

4. **Gap issues for newly-discovered problems:** step 3 files them as well; nothing is filed here. MED/LOW review findings the plan marks `report` are recorded in the Final Report (#617).
5. **Update milestones**: if milestone progress changed

