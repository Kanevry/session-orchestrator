# Session ledger diagnosis and repair

The session ledger is `.orchestrator/metrics/sessions.jsonl`. Diagnose schema
failures separately from records that vault-mirror cannot render. Repairing a
ledger is a write operation; a guard allowance does not authorize repairing a
consumer's history. Obtain a separate task before applying repairs to a real
consumer or vault ledger.

## Missing metrics are unknown

`validateSession` accepts an absent or `null` `effectiveness`. All three mirror
renderers accept that same shape and display unknown metrics as `n/a` (or the
existing table placeholder). A measured zero remains zero. Optional missing
subfields likewise remain unknown; neither rendering nor repair invents issue
counts or completion rates. A malformed non-object `effectiveness`, including
an array, still fails rendering.

Legacy V2 and V3 records can render while failing the canonical writer schema.
V2 lacks canonical aggregate fields; V3 uses scalar `waves` instead of the
required array. Those are separate schema defects, not evidence that missing
`effectiveness` needs a migration. An already schema-valid historical line is
preserved byte-for-byte by the repair helper, with one exception (#1705): a
valid record whose `completed_at` copies a valid, monotonic `ended_at` but is
still listed in `_backfill_incomplete_fields` is healed (status `repaired`,
counted `healed_valid`, defect `completed_at_flag_stale`; the prior list is kept
once in `_backfill_incomplete_fields_raw`).

## Read-only diagnosis

Use the installed plugin's actual absolute script path and the actual project
root. These examples use generic paths:

```sh
node /opt/plugin/scripts/check-sessions-integrity.mjs --repo-root /work/repo --json
node /opt/plugin/scripts/repair-invalid-sessions.mjs --dry-run --repo-root /work/repo --json
```

The integrity command and session-start banner evaluate validation and the real
mirror render path independently. The banner reports `schemaInvalid` and
`mirrorSkipped`; a render-only failure is not proof of a schema failure or of
how a record was written. A schema-invalid record that still renders produces
a warning; a mirror skip produces an alert. Abandoned session filtering applies
to this banner population.

Repair dry-run reports schema defects, projected repairs, and the lines that
would remain unrepairable. It is a repairability preview, not an integrity
verdict: exit 0 alone does not prove that every record currently validates and
renders. Compare named lines and defect classes, accounting for banner filters
and renderer-only failures rather than expecting all totals to be identical.
Dry-run writes nothing and is the CLI default. The CLI can diagnose a metrics
directory outside a Git repository; the new guard allowance for apply cannot.

## Abandoned stubs: what they did

A backfilled `abandoned` stub carries `total_waves`, `total_agents` and
`total_files_changed` as placeholder zeros, listed in
`_backfill_incomplete_fields`. Counting `status: "abandoned"` therefore mixes
empty restarts with sessions that ran agents and then ended without `/close`
(#1835). Count with the read-only census instead:

```sh
node /opt/plugin/scripts/session-ledger-census.mjs --repo-root /work/repo --json
```

It sorts every stub into `empty`, `conversation`, `dispatched` or
`unmeasured`:
- `empty` is measured: no turn stop, no agent stop, no wave completion, no
  event beyond start/end bookkeeping, and no Skill call in
  `skill-invocations.jsonl`.
- `conversation` means turn stops or other activity, such as tool-call events
  or Skill calls.
- `dispatched` means an agent or wave event.

It prints the close and abort rates over all records next to the same rates
without the `empty` stubs. The close rate counts `isMeasuredSession` records.

A stub written since #1835 carries the measurement in its optional
`work_evidence` field: `{ platform, turn_stops, agent_stops, wave_completions,
activity_events }`. These are event counts, not wave or agent counts. Turn
stops are the larger of `orchestrator.turn.stopped` and the pre-2026-09-06 name
`orchestrator.session.stopped`. An older stub is classified by joining the
events ledger.

A stub stays `unmeasured`, which is not zero work, when any of these holds:
- its history is cut;
- its first `session.started` is not a fresh start (`native_source`
  `startup` or `clear`; a `compact` or `resume` start reuses the raw id);
- one label maps to several raw ids;
- its platform writes no turn stops (only `claude` and `codex` do so far).

A turn cut off before its Stop hook leaves no trace in either ledger when
its tool calls fired no hook event, and its stub still reads `empty`. Only the
transcript would show those calls.

The census writes nothing. `--stubs` lists every stub with its class and the
reason it stayed `unmeasured`.

## Apply and recovery

The repair CLI retains its existing contract: before replacing the file it
creates a mandatory `<file>.bak-<stamp>` backup, writes replacement content to
a temporary file, and atomically renames it over the target. It verifies the
result against validation and, for the canonical ledger path, integrity. Failed
post-verification restores the backup byte-for-byte. Repairable rows retain
their position; valid rows (except the stale-flag heal above) and unrepairable
rows retain their original bytes.
Duplicate IDs are observed, never deduplicated. Repeating a successful repair
preserves ledger bytes; `--apply` still creates a backup and atomically replaces
the file.

The CLI restricts targets to `<repo-root>/.orchestrator/metrics/`, resolving
parent symlinks for containment. Its broader CLI flags do not broaden the
guard's apply allowance.

| Exit | Meaning |
| --- | --- |
| 0 | Completed; no unrepairable remainder reported (dry-run may propose repairs) |
| 1 | Argument or target error |
| 2 | System or I/O error |
| 3 | Post-verification failed; backup restored, no repairs kept |
| 4 | Repairable lines handled; unrepairable lines remain unchanged |

Exit 3 takes precedence over exit 4. Inspect the summary and retained backup
before deciding on further work; never bypass the ledger guard to force a repair.

## Guarded apply commands

The existing exact relative form remains supported:

```sh
node scripts/repair-invalid-sessions.mjs --apply
```

The additional allowance accepts only the installed plugin's canonical absolute
repair script, with `--apply` followed by mandatory `--repo-root` and the
absolute current Git top-level:

```sh
node /opt/plugin/scripts/repair-invalid-sessions.mjs --apply --repo-root /work/repo
node '/opt/plugin with spaces/scripts/repair-invalid-sessions.mjs' --apply --repo-root '/work/repo with spaces'
```

Use literal path values, with simple single quotes for spaces. Do not place
`$PWD`, environment expansions, command substitutions, escaping, redirections,
pipes, chained commands, or shell wrappers in the tool command. Additional
flags (including `--file`, `--json`, or `--dry-run`), reordered arguments,
alternative Node spellings, and foreign script paths do not qualify.

The script and all path components must exist at canonical absolute paths
without symlinks. The measured Git top-level for the hook process and payload
working directory must agree. The measured root must also contain both physical
working directories; a local `core.worktree` setting that reports a root
elsewhere grants no apply allowance. The hook's project resolver, including
launcher-provided context, must resolve to that same root. The explicit root
must exactly equal the measured realpath: no trailing slash, `..`, subdirectory
or another checkout. Omitting `--repo-root` is denied: a child CLI without the
hook's launcher variables could otherwise select a nested `CLAUDE.md` root.
Git discovery/configuration overrides,
a symlinked `.git` marker, context disagreement, or a failed Git measurement
deny the additional allowance. A sandbox Git error is a denial, not evidence
that the native target context works.

For synthetic mirror or repair probes, set `SO_VAULT_DIR` to a fresh temporary
directory before running the probe and let child processes inherit it. Apply
tests belong only on disposable ledgers with isolated configuration. Native
path and process behavior requires a suitable native runner; sandbox results
do not establish macOS acceptance.

The absolute repair allowance denies `--repo-root` equal to or inside the
realpath-resolved vault directory. The existing resolver gives precedence to
`SO_VAULT_DIR`, owner configuration (`vault-dirs`, then `paths.vault-dir`), then
the committed `vault-dir`. A measurable configured vault takes precedence over
the fallback. If resolution has no value, fails, or cannot be canonicalized,
only the realpath-resolved `<canonical HOME>/Projects/vault` and its descendants
are denied. Prefix neighbors such as `vault-x` and other `vault` segments under
`Projects` are not fallback targets. If the fallback also cannot be measured,
it adds no denial; the other absolute-allowance checks still apply.

This check applies only to the absolute repair allowance. The exact relative
repair exception is unchanged; the check is not a general vault-write boundary.
Vault ledgers remain forbidden repair targets under this runbook, regardless
of whether a command receives a guard allowance.

## Catching up a checkout with local ledger lines (#1726)

In a repo that versions `.orchestrator/metrics/*.jsonl`, the main checkout
collects lines no commit carries: local sessions append there, and since #1514
worktree sessions write `events.jsonl` and `sessions.jsonl` into the main
checkout too (`resolveEventsLedgerRoot`; the other ledgers follow
`resolveLedgerPath`, #1722). A `git merge --ff-only` then refuses, and the hand
route is closed on purpose: the sessions-ledger guard denies every shell write
into a file named `sessions.jsonl`, backups included.

`scripts/ledger-catchup.mjs` is that route as one Node process. It does not
fetch; fetch first. Without `--apply` it only prints the plan:

```sh
node scripts/ledger-catchup.mjs --repo-root /work/repo
node scripts/ledger-catchup.mjs --repo-root /work/repo --apply
```

Start it from outside the repository, for example from the lead repo's
session: a session working in the same repository holds a live session lock
there, and the command refuses while one exists.

It refuses (exit 1, nothing changed) on other dirty or staged files, a ledger
change that is not a pure append, no fast-forward, a detached HEAD, a live
session lock in the checkout or any of its linked worktrees, or an unfinished
earlier run. An untracked ledger that the upstream does not create is left
untouched. With `--apply` it
backs up the local lines to `<git-common-dir>/so-ledger-catchup/<stamp>/`
(JSON arrays, never `.jsonl`, never in the working tree), resets the ledgers,
fast-forwards, and re-appends every line that the upstream did not add itself,
after the ledger's validator accepted it (session, event, subagent,
skill-invocation and learnings schema; any other ledger: a JSON object).
Rejected lines go to `rejected.json` in the backup folder (exit 3). A failed
merge restores the ledgers and keeps lines appended after the reset (exit 2).

**The way back.** A finished run writes `result.json` into its backup folder.
A run that stops after the merge (exit 4: a lock timeout, a closing account
that does not add up) leaves the lines only in the backup, and every later run
refuses with the folder named. Finish it with:

```sh
node scripts/ledger-catchup.mjs --repo-root /work/repo --resume /work/repo/.git/so-ledger-catchup/<stamp>
```

`--resume` repeats only the re-append and the closing account from the backup.
It is idempotent: lines that are already back are not appended twice. Like a
normal run, it refuses when the backup holds learnings lines and this host's
learnings store role is not `writer` (#1516). It never merges: if the earlier
run stopped between the reset and the merge, the lines come back but the
checkout stays on its old commit. The report then says so (`merge_pending` in
`--json`) and names the next step: a normal `--apply` run with the `--onto`
from the backup (#2356).

Whether these ledgers should be versioned in the main checkout at all stays
the owner question in #1726.
