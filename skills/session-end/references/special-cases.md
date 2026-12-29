# Special Cases: Custom Phases (2.5) and Fleet Close (4.5)

> Sub-file of the session-end skill. Read § 2.5 only when `custom-phases` is set, § 4.5 only with fleet integration (`flotte: true`). `${CLAUDE_PLUGIN_ROOT}` is the absolute path from the Plugin root line of `SKILL.md`.

## § 2.5 Custom phases (#637)

Each record is `{ name, when, command, mode, review }`, parsed by `scripts/lib/config/custom-phases.mjs`; unsafe records were already dropped at parse time. Example: [translation check at session close](../../../docs/session-config-reference.md#example-translation-check-at-session-close).

#### Step 1 — Read + filter by `when`

Read `custom-phases` from `$CONFIG` and the `session-type` from STATE.md frontmatter (`feature | deep | housekeeping | none`):

- If `session-type === 'housekeeping'`: keep phases with `when ∈ {housekeeping, both}`.
- Otherwise (`feature`/`deep`/any other): keep phases with `when ∈ {session-end, both}`.

If no phases remain after filtering, continue with Phase 2.6.

#### Step 2 — Run each phase in declaration order

- `mode === 'off'` ⇒ skip silently (do not run the command).
- Otherwise run `command` via Bash with two environment variables prefixed to the invocation, single-quoted and never interpolated into `command` (#2121): `SO_SESSION_START_REF='<STATE.md session-start-ref>'` (only when it is a full 40- or 64-hex SHA, else empty) and `SO_SESSION_ID='<STATE.md session label>'` (the semantic label, not the raw ledger id). `command` itself cannot reference them (`$` is rejected at parse time); the repo's script reads them.
- Phase 2.5 runs BEFORE the Phase 4 commit. A script that needs "what did this session change" compares the ref against the WORKING TREE plus untracked files (`git diff --name-only "$SO_SESSION_START_REF"` and `git ls-files --others --exclude-standard`), and treats an empty ref as "not measurable", never as "nothing changed".
- Capture the **exit code** and the **last ~10 lines of stdout** as the report summary. Do NOT inline the full output.
- After each run (not for `mode: off`) record it: `node "${CLAUDE_PLUGIN_ROOT}/scripts/emit-event.mjs" --type orchestrator.custom_phase.completed --payload '{"name":"<name>","mode":"<mode>","exit_code":<code>}'`.
- If `review` is set, read that file after the command as the review step and note its path in the report.

#### Step 3 — Route by `mode`

- `mode === 'warn'` (default): record name, exit code and summary for the report. Never block the close, even on a non-zero exit.
- `mode === 'hard'`, exit code `0` ⇒ continue; record `<name>: pass (mode=hard)`.
- `mode === 'hard'`, exit code `≠ 0` ⇒ **BLOCK the close**. Present the phase name + captured summary and ask:
  - On Claude Code: AskUserQuestion with options:
    1. "Fix and retry Phase 2.5" (Recommended) — exit close, let the user investigate.
    2. "Warn + carryover and close" — file a carryover issue (labels `carryover`, `priority::high`) titled `[Carryover] custom-phase '<name>' (mode=hard) exited <code>` capturing the phase name + captured summary for a follow-up session, log the Deviation entry, then continue the close.
    3. "Override and close" — proceed, log a Deviation entry in STATE.md `## Deviations`:
       `- [<ISO timestamp>] Phase 2.5: custom-phase '<name>' (mode=hard) exited <code>, overridden by user.`
       In addition, emit the `orchestrator.finding.overridden` event given in `SKILL.md` Phase 2.5; it feeds the `override_ratio` metric (#730/H5).
    4. "Abort close" — exit close without writing.
  - On Codex CLI / Cursor IDE: same options as a numbered Markdown list.

A `hard`-fail (whether overridden or not) ALWAYS appends its result line to STATE.md `## Deviations`; `warn`-mode results do not.

#### Step 4 — Surface to closing report

Pass each phase result `(name, mode, exitCode, summary, review?)` forward to the Phase 6 Final Report "Custom Phases" line.

## § 4.5 Fleet close

**Only a pipeline or release train left.** If the session has no other work left, apply `skills/_shared/fleet-protocol.md` § Rücklauf an den Navigator (Pflicht) with the wait case `zug-<name>`: exactly one report in this `/close` turn. Report it even when the waiting answer before `/close` already did: every waiting turn triggered by an input (`/close` is one) reports once (#1611). Turns woken by `/loop`, a Monitor event, an own background agent or shell, or ScheduleWakeup do not report. Write no handover or train manifest: a coordinator only acts on one written with the waiting answer before `/close` (same file, Übergabe und Zug-Manifest).

**Queue marks on the own handover (#1639).** Whether or not a train is left, re-check the newest own handover or train manifest in the fleet folder. Fleet-protocol § Flotten-Ordner und Session-Name gives `<name>`, `<cwd>` and `<startedAt>`; `<repo>` and the CLI are the ones of fleet-protocol Schritt 1a:

`node "${CLAUDE_PLUGIN_ROOT}/scripts/handover-queue-check.mjs" --name <name> --fleet-dir <cwd>/.orchestrator/runtime/fleet --since <startedAt> --apply --repo <repo> [--navigator-cli <koordinator-cli>]`

- It files every open point that still lacks a `queue:#`/`issue:#` mark and writes the id into the file. This edits the existing file and is not the forbidden new handover.
- Always pass `--since`: it keeps a predecessor's file of the same session name out (names repeat across days).
- Exit 3 with `Pflichtabschnitt fehlt`: add the missing sections (`keine` is allowed) and run the check again.
- Only for points that remain unmarked (e.g. the CLI is unreachable): name `Übergabe ohne Queue-IDs: <n> Punkte` with the listed points in the session summary.
- It never blocks the close. Without fleet integration or without an own file it is a silent no-op (exit 0).
