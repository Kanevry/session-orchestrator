---
name: sunset-review
description: >
  Use /sunset-review to find unused or stale skills, agents and commands.
  Compares telemetry and static references, reporting investigate, demote or
  retire candidates in Markdown and JSON. Quarterly; never auto-deletes.
user-invocable: true
argument-hint: "[--kind skill|agent|command] [--window-days N]"
model: inherit
---

# Sunset Review Skill

Find which skills, agents, and commands are still used and which are candidates to **Demote** or **Retire**. Advisory only: **never delete anything automatically.**

Distinct from `/repo-audit` (baseline compliance) and `/harness-audit` (plugin health).

## Invocation

Parse `$ARGUMENTS` before Phase 1 (ignore unknown args):

- `--kind skill|agent|command` — limit the walk to one kind.
- `--window-days N` — override the 90-day default (`DEFAULT_WINDOW_DAYS` in `scripts/lib/sunset/walker.mjs`).

## Data Contract (Read Before Trusting Any Verdict)

The read-only walker (`scripts/lib/sunset/walker.mjs`) obeys these constraints:

1. **Measure coverage from the oldest entry — never assume a fixed span.** Read `meta.coverageDays` and the earliest timestamps (`meta.telemetrySources.earliestTs`, `skillInvocationsEarliestTs`) directly from the ledgers. **Mandatory guardrail:** when measured `coverageDays < windowDays`, every `Retire` verdict is downgraded to `Investigate` and `meta.lowConfidence` is `true`. Never propose retirement on sub-window data.
2. **Not counted does not mean not used.** `skill-invocations.jsonl` holds model calls (#645) and, only in newer data, commands typed on Claude Code; `signals.triggers` shows both apart. Treat a zero in old data as missing evidence, not as proof of disuse.
3. **Automation types commands too.** Scheduled jobs, CI pipelines, hooks, scripts, and headless runs (`claude -p`) invoke commands and skills outside interactive chat. Check automated callers before calling an item unused.
4. **Three signals count for any removal proposal:**
   - **Last day of use** (`lastDispatch` / latest recorded timestamp),
   - **Number of repositories** using or referencing the item (one repo's ledger is not the whole fleet), and
   - **The word of the user** (a rarely used item may still be load-bearing).
5. **Only `event === "start"` counts in `subagents.jsonl`.** `agent_type` is `null` on every `stop` event; a stop event must never mark an agent cold.
6. **Zero differs from near-zero.** Never-dispatched (`0`) is distinct from single-dispatch (`n = 1`, Demote candidate).

## Verdict Tiers

| Verdict | Meaning | Action |
|---|---|---|
| **Active** | Agent dispatch > 1, OR user-invocable / command-linked skill, OR command targeting a live skill, OR >= 2 non-boilerplate refs | Keep |
| **Investigate** | Measured `coverageDays < windowDays` (low confidence), OR conflicting signals — **default-safe** | Manual review |
| **Demote** | Single dispatch (`n = 1`), OR single cross-ref without command linkage | Consider downgrading docs/tier |
| **Retire** | `dispatch === 0` AND `nonBoilerplateRefs === 0` AND `coverageDays >= windowDays` | Propose only after checking last use, repo count, automation, and the user |

## Phases

### Phase 1 — Resolve Window
Use `--window-days N` if passed; otherwise default to `90` (`DEFAULT_WINDOW_DAYS`).

### Phase 2 — Run the Walker (JSON)
From the plugin checkout:

```bash
node scripts/lib/sunset/walker.mjs --json --window-days 90 > /tmp/sunset-walk.json
```

Exit `0` = walk done (cold findings are not errors). Exit `1` = bad args / missing surface dir. Exit `2` = system error. Optional `--kind agent|skill|command`.

### Phase 3 — Classify & Present
- Group `items[]` in order: Retire → Demote → Investigate → Active.
- Lead with measured coverage (`meta.coverageDays`, earliest entry date, and `meta.lowConfidence`). If low-confidence, state plainly that all `Retire` candidates were downgraded to `Investigate`.
- For every Retire/Demote candidate, show `reasons[]`, `signals{}`, last day of use, and note that repo breadth, automated callers, and user confirmation decide removal.

### Phase 4 — Emit Report & Sidecar
Ensure `.orchestrator/metrics` exists and write:
- **Markdown report:** `.orchestrator/metrics/sunset-review-<unix-timestamp>.md`
- **JSON sidecar:** the walker's full JSON output alongside it.

**Skill Health (advisory):** include a `## Skill Health` section from `scoreSkillHealth()` (`scripts/lib/skill-health/score.mjs`) over the L2 join (`scripts/lib/skill-health/join.mjs`) plus optional L3 judgments (`item.signals.judge`). List skills meeting `MIN_SAMPLES_FOR_VERDICT` (~20) with verdict and diagnosis; collapse the rest into `"Insufficient signal (N skills)"`. If none qualify, write `"Skill Health: insufficient signal across all skills (no action)"`.
- **Firewall:** health data never edits skill files and never escalates toward Retire/Demote — it only annotates or downgrades Active → Investigate.

### Phase 5 — Record Last Run (Quarterly)
The walker is stateless. After writing the report, write the ISO timestamp to `.orchestrator/metrics/sunset-review-last-run.json`.

## Draft-Issue Creation (AUQ-004)

Creating removal or demotion issues is **coordinator-only via `AskUserQuestion`** (`.claude/rules/ask-via-tool.md`, AUQ-004). Inside a subagent, return the candidate list to the coordinator. Never auto-file issues or auto-delete files.

## See Also

- `scripts/lib/sunset/walker.mjs` · `skills/repo-audit/SKILL.md`
- `.claude/rules/cli-design.md` · `.claude/rules/ask-via-tool.md`
