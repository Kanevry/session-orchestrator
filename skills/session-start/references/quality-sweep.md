# Housekeeping step: quality sweep (#2391)

The last step of the housekeeping maintenance loop. It turns the scattered quality checks — dependency CVEs, outdated packages, complexity, dead code, architectural friction, repo compliance — into one pass that leaves a record. It has no command of its own: it runs inside `/session housekeeping`.

## When it runs

Only when the `quality-sweep` signal of the session-start `maintenance-due` probe is due: no `orchestrator.quality_sweep.completed` record within the repo's size-tier interval (30 days under 5,000 tracked code lines, 14 up to 50,000, 7 above; `scripts/lib/quality-pulse/tier.mjs`). Check it fresh before starting:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/quality-pulse.mjs" --json
```

`checks["quality-sweep"].due` decides: `true` → run the step; `false` → skip it and report `quality-sweep: not due (last <date>)`; `null` → the ledger could not be read (`reason` says why) — report it and run the step only if the operator asks. A step that did not run is reported as skipped, never as done.

## Autonomy

How far the step may act is the host-local preference `quality.autonomy` — env `SO_QUALITY_AUTONOMY` > `owner.yaml` `quality.autonomy` > `propose`. There is no Session Config key. Read it once:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/quality-sweep-emit.mjs" --show-autonomy --json
```

Show any stderr warning (an unknown value was ignored) to the operator.

| `autonomy` | Effect |
|---|---|
| `report` | Summary and event only. No issue, no fix. |
| `propose` (default) | One issue per new finding. |
| `act` | Like `propose`, and the **safe class** below is fixed in this session. |

## Procedure

1. **Collect.** Run in this order and keep every finding with its source:
   1. `/security deps` — piped through `scripts/security-emit.mjs` as that skill describes; its `fix-now` entries carry the advisory and the fixed version.
   2. `/discovery` in embedded mode with scope `arch,infra,code`, keeping only the probes `dependency-security`, `outdated-dependencies`, `complexity-hotspots`, `dead-code` and `architectural-friction` (the scope arguments select categories, not single probes; drop the other probes' findings).
   3. `/repo-audit`.
   4. `node "${CLAUDE_PLUGIN_ROOT}/scripts/quality-pulse.mjs" --json` — which of the other checks are overdue; name them in the summary.

   A source that cannot run (a missing tool, no lockfile) is named in the summary with its reason; it is not a finding.
2. **Fingerprint and dedupe.** For each finding compute `computeFingerprint({ probe, file, severity, ruleId })` from `scripts/lib/discovery/triage-state.mjs`. All four fields must be non-empty, and `ruleId` must name the one thing the finding is about, or two findings in the same file collide:

   | Source | `probe` | `file` | `ruleId` |
   |---|---|---|---|
   | `/security deps` | `security-deps` | the lockfile | the finding's `id` (the advisory id) |
   | `outdated-dependencies`, `dependency-security` | the probe id | the manifest | the package name |
   | `complexity-hotspots`, `dead-code` | the probe id | the source file | the function or symbol name |
   | `architectural-friction` | the probe id | the source file | the two modules, `a→b` |
   | `/repo-audit` | `repo-audit` | the file the check names, else `.` | the check id |

   A finding is a **duplicate** when an open issue carries the line `quality-sweep-fingerprint: <hex>` in its body (list the open issues with label `quality-sweep` through the gitlab-ops skill's CLI and search their descriptions), or when `.orchestrator/metrics/discovery-triage.jsonl` marks the fingerprint `dismissed`, `accepted-as-known` or `promoted-to-#NNN`.
3. **Verify.** Check each remaining finding against the code before filing (`.claude/rules/receiving-review.md` RCR-003: probe output is a claim). One that does not hold is a `false-positive`.
4. **File** (`propose` and `act`). One issue per verified, new finding:
   - Labels: `quality-sweep` (create it once if the project lacks it), the repo's `type:`/`area:` labels as the gitlab-ops skill infers them, and a priority from the deadline below.
   - The body ends with `quality-sweep-fingerprint: <hex>` on its own line, so the next sweep finds it.
   - Append `{fingerprint, state: "promoted-to-#<iid>", issue_id: <iid>}` to the triage state with `appendTriageEntry` from the same module, so a later standalone `/discovery` shows it as tracked instead of filing it again.
   - A major upgrade or an architecture refactor gets a **migration plan** in the body: the breaking changes and the steps, looked up with `ref-docs` where it is available, never from memory. These never become an automatic fix.

   | Finding | Fix deadline | Priority label |
   |---|---|---|
   | CVE critical, or in a known-exploited list (KEV), or a malicious package | 24 hours | `priority::critical` if the project has it, else `priority::high` |
   | CVE high | 72 hours | `priority::high` |
   | CVE medium | 30 days | `priority::medium` |
   | everything else | — | `priority::low`, or `priority::medium` when the probe rated it high |

   Use the label spelling the project already uses (scoped `priority::x` or a legacy single-colon form).
5. **Fix the safe class** (`act` only). In this session, on a work branch of its own, with green gates (the project's test, typecheck and lint commands) and the normal review before merge — never pushed straight to the default branch. This is the one exception to the housekeeping mechanics in `skills/wave-executor/SKILL.md` (checks once at the end, no session-reviewer, one summarizing commit): those apply to the rest of the loop, not to sweep fixes:
   - patch and minor version bumps;
   - a CVE fix where a fixed version exists, through a version-capped override when the direct dependency cannot move;
   - lint autofix;
   - dead code the tool proves unused (no dynamic import, no public export of a published package).

   A safe fix whose gates go red is dropped and filed as an issue instead. Everything outside this list — majors, refactors, CVEs without a fixed version — is filed, never fixed.

   An `act` fix **ends as a merge request**. The sweep never merges, tags or releases on its own: the merge takes the project's normal route, and in a lead-guided run it is the coordinating session's decision, not the sweep's. In a lead-guided or headless run on a public tracker, pushing the branch and opening the merge request are external effects too: they are parked as an owner question like the issues (below), and the finding counts as skipped with `parked`.
6. **Record.** Every finding ends in exactly one bucket: a new issue, a fix, or skipped (`duplicate`, `false-positive`, `mode-report`, `declined`, `parked`). Then:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/quality-sweep-emit.mjs" --mode <autonomy> \
     --found <n> --issues-created <n> --fixed <n> --skipped <n> \
     [--skipped-reason <code>]...
   ```

   `found` must equal the sum of the three buckets; the CLI refuses (exit 1, nothing written) a record that does not add up, a fix outside `act`, or an issue under `report`. Exit 2 means the write failed — report it; the banner stays due. The record is the only evidence the step ran.

## Interactive, lead-guided, headless

- **Interactive:** under `propose`, one `AskUserQuestion` before the issues are created, showing the list (title, priority, fingerprint). A finding the operator drops counts as `declined`. `report` and `act` ask nothing extra; `act` fixes still go through the normal review.
- **Lead-guided or headless** (detection: [`../../_shared/lead-guided-mode.md`](../../_shared/lead-guided-mode.md)): no `AskUserQuestion`. Each decision is one line in the issue it concerns (or in the step's report when no issue exists), in that document's format.
- **Public tracker, nobody answering:** in a lead-guided or headless run an issue on a public tracker is an external effect. The findings stay in the report as one parked owner question; nothing is filed, pushed or opened as a merge request, and they count as skipped with `parked`. In an interactive run the question above decides, as on any tracker.
- **Security findings:** file them as confidential issues where the tracker supports it; never put an exploit path or a secret in an issue body.

## Report

One table: source, findings, new issues, fixed, skipped with reasons, plus the overdue checks from the pulse and every source that could not run. Then the emitter's output line.
