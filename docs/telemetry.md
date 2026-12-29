# Telemetry

Session Orchestrator ships an **optional, strictly opt-in** anonymous
usage-telemetry client. This page is the transparency contract: exactly what
is collected, what is never collected, how consent works, every kill switch,
where the data goes, and how long it is kept. Nothing here is aspirational —
it is the locked v1 schema and consent precedence this plugin implements.

## TL;DR

- **Off by default.** Nothing is sent until you explicitly consent.
- **One prompt, ever.** An interactive session asks once, at most; the
  answer is saved locally and never asked again (until you reset it).
- **Trivial to turn off**, at any time, with an environment variable or a
  one-line CLI command — no restart, no config-file archaeology.
- **Usage pings are for interactive Claude Code sessions only.** The built-in
  Codex, Cursor and pi hooks suppress both the consent prompt and sending.
  The client uses the environment checks below to identify unattended runs.
- **Fully open source.** The client code and the ingest-server code both
  live in this repository — nothing is a black box.
- **Not the same thing as the local metrics used in marketing claims.** See
  [Relationship to `telemetry-claims.md`](#relationship-to-telemetry-claimsmd)
  below.

## Your data stays in your repo

Session Orchestrator runs locally, requires no account, and writes its records
as append-only JSONL under `.orchestrator/metrics/` in *your* repository:
sessions, learnings, events, subagent records. Those files are yours: readable,
greppable, deletable. The optional anonymous usage telemetry described on the
rest of this page is **off until you explicitly consent** and is a separate
channel from those local records — turning telemetry on or off changes nothing
about what is written locally, and deleting the local records sends nothing
anywhere.

Reported metrics describe *this* repository under its own conditions and will
not transfer unchanged to yours
([telemetry-claims.md](telemetry/telemetry-claims.md)).

## What we collect

When telemetry is enabled and a batch is flushed, the payload is built from
a strict field whitelist — nothing outside this list is ever included, and a
projection unit test enforces the drop of any non-whitelisted input field.

| Field | Meaning |
|---|---|
| `record_kind` | Always `"usage-ping"` for this record type. |
| `schema_version` | Currently `1`. Additive-only evolution within a version — see [Schema evolution](#schema-evolution). |
| `anon_id` | A random UUID, not derived from any machine identifier. Rotates every 90 days; the old ID is discarded, not linked to the new one. |
| `sent_at` | Timestamp of the flush. |
| `plugin_version` | The installed plugin's semver. |
| `platform` | One of `claude`, `codex`, `cursor`, `pi`, `other`. |
| `os` | Operating system family (e.g. `darwin`, `linux`, `win32`). |
| `arch` | CPU architecture (e.g. `arm64`, `x64`). |
| `node_major` | Major Node.js version in use. |
| `ci` | Boolean — whether the run was detected as a CI environment. |
| `fleet` | Boolean — **DEPRECATED since 2026-09-06, removal 2027-03-06.** Identical in value to `fleet_self_declared` for the whole deprecation generation; kept so the server's existing `fleet` column stays comparable across the rename. |
| `fleet_self_declared` | Boolean, optional — the client's own claim that this send came from an operator host. **Self-declared, and the name says so on purpose:** the authoritative classification is server-side (see below). Derived from the *resolved consent state* (`enabled-fleet` from an `owner.yaml` opt-in, or `enabled-env` from `SO_TELEMETRY=1`), no longer from a raw `owner.yaml` read. |
| `session_profile` | Optional — the STATE.md frontmatter `session-profile`, and **whitelisted profile names only** (today exactly `ultradeep`). Anything else — a value your repo invented, a client name, a typo — is **omitted from the ping entirely**: never sent verbatim, and never flattened to `other` either. A SECOND axis beside `session_type`, never a substitute for it: an ultradeep session is `session_type: "deep"` PLUS `session_profile: "ultradeep"`. **Absent when no profile is set or the profile is not on the whitelist** (the key is omitted, never `null`), including on derived pings, which never invent one. The whitelist is enforced twice — client-side before the send, and again server-side, which rejects a record carrying an unlisted profile rather than storing it. |
| `session_record` | Optional — WHICH source the session facts in this ping came from: `ledger` (a matching `sessions.jsonl` record), `derived` (reconstructed from `events.jsonl`), `absent` (neither). When `absent`, `session_type` is `unknown` and `duration_bucket` is **not a measurement**. |
| `ledger_complete` | Optional boolean — whether the `events.jsonl` read behind a reconstruction saw every rotation archive (`true`) or measured at least one gap (`false`, e.g. a deleted archive). A SECOND axis beside `session_record`, never a fourth provenance token: it says how whole the SOURCE was, not which source was used. **Absent when nothing was measured** — no read happened, the read threw, or the facts came straight from the ledger (that path never opens `events.jsonl`). The key is omitted, never `null` and never a stand-in `false`. |
| `session_type` | One of `housekeeping`, `feature`, `deep`, `other`, `unknown`. `other` means MEASURED but not one of the three modes; `unknown` means NOT MEASURED. Before 2026-09-06 both collapsed to `other`. |
| `duration_bucket` | One of `<15m`, `15-60m`, `1-3h`, `>3h` — a coarse bucket, never an exact duration. |
| `skills[]` | Names of invoked skills, filtered against the shipped plugin roster — any name not in that roster becomes `"other"`. Only calls by the model and a skill's own report count. Commands you type are logged locally (name only) and never sent. |
| `commands[]` | Names of model-invoked slash-commands, same filtering rule as `skills[]`. |

### How a name lands in `skills[]` or `commands[]`

Both buckets are fed from one local ledger of invocations
(`.orchestrator/metrics/skill-invocations.jsonl`), so a single classification
rule decides which bucket a name reaches — and it is deliberately biased
towards anonymizing rather than towards attributing:

- Shipped **skills** are recorded plugin-prefixed
  (`session-orchestrator:session-end`); shipped **commands** are recorded bare
  (`session`). The Skill tool surfaces a slash-command that has no backing
  `skills/` directory under the *prefixed* form too, so a prefixed name whose
  bare form is a shipped command is reported in `commands[]` under that bare
  name.
- A name is only ever reported as one of our commands when it carries the
  plugin prefix. A **bare** name is never credited to a command, even when it
  collides with one of our command names — a third-party or personal skill
  invoked bare as `test` would otherwise be reported as our `/test` command.
  Bare unknown names take the skills path and are reduced to `"other"`. The one
  exception is a name arriving in the ledger's `.command` **field**: that field
  is itself the "this is one of ours" provenance signal a bare `.skill` arrival
  lacks, so `buildUsagePing` prefixes every `.command` value before
  classification (`scripts/lib/telemetry/schema.mjs`). Without that step the
  `.command` producer would be wired but dead — every record it writes would
  silently become `"other"`.
- On a spelling collision (`memory-cleanup` exists as both a skill and a
  command) the skill roster wins, so exactly one bucket is credited. Counting
  distinct surfaces across `skills[]` and `commands[]` therefore never
  double-counts a single one.

## What we never collect

This list is a hard invariant, not a deferral:

- No repository names, no file paths, no git remotes.
- No prompts, no session transcripts, no free-form text of any kind. Every
  field on the wire is either a number, a boolean, or a value from a closed
  set this repository ships. The last free-text field, `session_profile`, was
  closed on 2026-09-06: it now carries whitelisted profile names only, and an
  unlisted value is dropped before the payload is built (and refused again by
  the server, so it cannot be stored even if some other client sent it).
- No command arguments — only whitelisted command/skill *names*, and only
  from the shipped roster (anything else is reduced to `"other"`).
- No hostnames.
- No IP addresses stored. The ingest server uses the requester's IP
  **transiently, in memory, only** to enforce a per-IP rate limit — it is
  never written to disk, and access logging is disabled on the telemetry
  vhost.
- No email addresses, no git author identity, no account identifiers.

If a skill or command name isn't part of the plugin's own shipped roster —
including any custom or third-party skill you've added locally — it never
leaves your machine; it is projected to `"other"` before the payload is
built.

## Consent & kill switches

Precedence, highest wins:

1. **`DO_NOT_TRACK`** — any non-empty value except `0`/`false` disables
   telemetry unconditionally. This is the industry-standard signal and
   overrides everything else, including a fleet force-enable.
2. **`SO_TELEMETRY_DISABLED=1`** — explicit per-shell disable.
3. **Runtime checks apply even with consent.** The client skips the
   prompt and sending if any of these conditions apply.
   - `CI` has a non-blank value other than `0` or `false`, or any of
     `GITHUB_ACTIONS`, `GITLAB_CI` and `CONTINUOUS_INTEGRATION` is non-blank.
   - `CLAUDE_CODE_ENTRYPOINT` is missing, blank or starts with `sdk`
     (such as `sdk-cli` under `claude -p`).
   - `SO_PLATFORM` is `codex`, `cursor` or `pi`.
   - Any of `CODEX_PLUGIN_ROOT`, `CODEX_THREAD_ID`, `CODEX_PROJECT_DIR`,
     `CURSOR_PLUGIN_ROOT`, `CURSOR_RULES_DIR`, `CURSOR_PROJECT_DIR`,
     `PI_PLUGIN_ROOT` and `PI_PROJECT_DIR` is non-blank.

   Even in Claude Code, a project path inherited from another client can
   suppress the prompt and sending. A launcher that strips all client
   markers but keeps a Claude Code entrypoint can hide the actual client.
4. **`SO_TELEMETRY=1`** — explicit per-shell force-enable (used for fleet
   testing without touching the consent file).
5. **`owner.yaml` `telemetry.enabled`** — host-local fleet-mode opt-in (see
   below); has no effect on a machine without that file.
6. **Saved consent** — `~/.config/session-orchestrator/telemetry.json`,
   written the first time you answer the consent prompt. Never inside any
   repository, never committed.
7. **First-run prompt** — shown at most once, when the runtime checks
   pass and no decision is on record.

On each session start, `hooks/on-session-start.mjs` checks the runtime
and calls `resolveConsent()` for eligible sessions. If a prompt is due,
the hook adds a one-line instruction to the session
via `hookSpecificOutput.additionalContext` — riding the same single stdout
envelope as the host banner. The skill phase that describes the question
(`skills/session-start/SKILL.md` § Phase 6.8) is the wording, not the trigger.
The CI check is `isCiEnv()`, deliberately **not** `isHeadless()`: a hook's
stdout is always a pipe, so `isHeadless()` would answer "headless" every time
and the prompt could never appear (#1138).

If the consent file is corrupt or unreadable, the client fails **closed**:
telemetry state degrades to "no consent" (nothing sent) rather than
guessing, with a one-line stderr hint pointing at the CLI below.

**CLI**

In `status --json`, `send` reports consent. `blocked_in_this_shell` shows
whether a runtime check in step 3 prevents this process from sending.

```bash
node scripts/telemetry.mjs status    # show current consent + kill-switch state
node scripts/telemetry.mjs enable    # opt in
node scripts/telemetry.mjs disable   # opt out
node scripts/telemetry.mjs show      # build a fresh local preview without sending
```

**Debug flag:** set `SO_TELEMETRY_DEBUG=1` to print the exact payload that
*would* be sent to stderr instead of sending it — useful for verifying the
whitelist projection yourself before ever trusting it.

**Fleet mode.** An operator running many repos on one host can set
`telemetry.enabled: true` (and optionally `telemetry.fleet: true`) in their
own `owner.yaml` — a host-local, never-committed file outside every repo —
to enable telemetry across all adopted repos without a per-repo prompt.
Records sent this way carry `fleet: true`. `DO_NOT_TRACK` and
`SO_TELEMETRY_DISABLED=1` still win over fleet mode in the same shell.

## Where it goes

Consented payloads are sent as a batched `POST` to:

```
https://telemetry.session-orchestrator.com/v1/records
```

This endpoint is operated by the plugin's maintainer. The server-side code
is open source in this same repository, under `server/ingest/` — a
dependency-light Node service that validates the payload against the
per-`record_kind` schema, stores it in SQLite, and rejects anything that
doesn't fit the schema (unknown `record_kind`, oversized body, or a schema
violation). There is no third-party analytics vendor in this path — no
Segment, no Mixpanel, no Google Analytics.

[When a ping is sent](#when-a-ping-is-sent) explains retries and queue limits.
The timeout covers the HTTP request. Preparing the ping and updating local
files take additional time.

At teardown, `hooks/on-session-end.mjs` tries to log the
`orchestrator.telemetry.flush` outcome, reason and reason class in the
local `events.jsonl`. This diagnostic excludes the payload and `anon_id`.

## The other thing that leaves the host: the update check

Telemetry is opt-in and sends nothing before consent. Two other outbound
requests are on by default, so they are documented here rather than somewhere an
egress audit would miss them: the update check (below) and the security-pulse
background refresher (Node release index, CISA KEV feed, lockfile package names
and versions to OSV, `gh` for GitHub remotes), described in
[SECURITY.md](../SECURITY.md) § Outbound network; the refresher has its own switch
(`SO_SECURITY_PULSE_REFRESH=off`) and also stays off when `DO_NOT_TRACK` or
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set (`scripts/lib/offline-flags.mjs`
is the one list both paths read). `SO_DISABLE_UPDATE_CHECK` affects only the
update check.

On **SessionStart**, `hooks/on-session-start.mjs` calls the plugin-update banner
(`scripts/lib/plugin-update-banner.mjs`), which asks npm whether a newer release
exists:

```
GET https://registry.npmjs.org/session-orchestrator/latest
```

What it is, precisely:

- **No payload and no identifier.** It is a plain `GET` of a constant, public
  URL — no body, no query string, no `anon_id`, no headers this plugin adds.
  npm sees a request for a public package's metadata, as `npm view` would.
- **At most once per 24 h after a successful answer.** The answer is cached
  (`plugin-latest.json`, `CACHE_TTL_MS = 24 h`); within the TTL no request is
  made. A failed request writes no cache, so the next session asks again. The
  request has a short timeout and every failure is silent.
- **Independent of telemetry consent.** It is not a ping and sends nothing about
  you — but it is still traffic, so it honours the offline flags below.

**Kill switches** (any one of them, set to anything other than empty / `0` /
`false`, turns the whole check off — not merely the request; the SessionStart
record then also omits `plugin_version_latest`):

- `SO_DISABLE_UPDATE_CHECK` — this probe's own switch.
- `DO_NOT_TRACK` — the standard flag, also honoured by the telemetry path.
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`.

## Retention

- **Raw records:** kept 24 months, then pruned. The retention window exists
  to support year-over-year product decisions (what to deepen, what to
  sunset) without keeping data indefinitely.
- **Aggregates:** kept indefinitely; aggregates carry no record-level
  identifiers by construction.
- **Anonymous ID rotation:** every 90 days, independent of retention — a
  rotated ID cannot be linked back to the one it replaced.

## When a ping is sent

Each attempt uses the same consent and sandbox checks.

1. **SessionEnd** requests a flush at teardown when persistence is enabled,
   even if the session never ran `/close`.
2. **SessionStart** requests a flush after startup backfill runs, even
   with an empty queue. Startup can skip backfill if disabled or short of
   time. The POST timeout is 1.5 seconds. Startup continues on failure.
3. The **daily fallback** runs on a `Skill` event if no flush has succeeded
   in the last 24 hours and either the queue is nonempty or a session has
   completed since the last success (#1138).

The startup retry covers sessions that end abruptly. A 90-day fleet
measurement on 2026-09-06 recorded 429 clean closes for 2,016 distinct
start IDs (21.3%).

Before each send, the client checks queued fields and `session_profile`
again. The running installation supplies the skill and command lists
for both new and queued pings. A name missing from its original list
becomes `other`, even if the name now appears in the other list. The
client omits unverifiable name fields from unknown record types and
schema versions.

Older Claude Full builds could record
`plugin_version: "unknown"` because they shipped without `package.json`. Claude Full
reads the version from its own plugin manifest. Older clients also accepted
unchecked version strings. Queued v1 usage pings must pass the same version
check as new pings, including the 32-character limit. The client skips
pings with invalid versions and keeps the original versions of the others.

If the current plugin version is unavailable, the client skips the send
and leaves the queue intact. The local preview can still show `unknown`.
Other invalid records can cause a batch rejection. On HTTP 400
or 422, the client reports `rejected-evicted` and clears the queue,
including valid entries. On success it also clears the queue. After a
transport failure it tries to append the new ping to the existing queue.
The queue holds up to 50 entries and 256 KiB, dropping the oldest first.

At **SessionEnd**, the hook identifies the ending session. If its ID is
missing or invalid, an environment ID must match local session, event or
skill records. Matching events can supply session details when the session
record is missing (`session_record: "derived"`).

**SessionStart** and the **daily fallback** select the latest completed
session in `sessions.jsonl`. If there is no completed record, or SessionEnd
cannot identify a session, the new ping reports `session_record: "absent"`,
`session_type: "unknown"` and empty skill and command lists. Queued
records remain subject to the same consent and filtering rules.

`show` builds an offline preview from current local data. It can select the
latest session when the environment has no local match, so the preview can
differ from a hook's ping.

### Sandbox guard

The sender refuses to send when it is not running in a real operator session.
This is not a nicety: on 2026-09-06 six agent sandboxes ran the SessionEnd hook
from a repo checkout and sent **six real pings to the production ingest server**,
minted against the operator's real `anon_id`, because `telemetry/paths.mjs`
resolves `~/.config/session-orchestrator/` from `homedir()` and does not honour
`SO_CONFIG_HOME` — faking the source never faked the destination.

A send is refused (no network, no queue write, no anon-ID mint) when **any** of:

- `SO_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK` is set;
- `SO_CONFIG_HOME` / `XDG_CONFIG_HOME` points somewhere other than the directory
  the telemetry state is actually read from (unless the caller redirected the
  state path too — that redirect succeeded, which is the opposite of the leak);
- `CLAUDE_PROJECT_DIR`, or the cwd, sits under the OS temp directory or `/tmp`.

The guard also **fails closed**: if any of its own probes throws, the send is
refused with `sandbox:probe-failed` rather than permitted. An environment the
guard could not classify is treated as one it would have refused; nothing is
lost, because the next session re-probes from scratch.

If you invoke any telemetry writer by hand, export `SO_TELEMETRY_DISABLED=1`.

## Server-side fleet attribution

The `fleet` flag on the wire is **self-declared and was measurably wrong**.
Until 2026-09-06 the client derived it as `ownerConfig?.telemetry?.enabled
=== true` — a statement about a FILE, not about a person. The operator's
second Mac has consent granted but no `telemetry:` block in `owner.yaml`,
so it declared itself external: **394 of 490 server records (80,4 %)**
counted the operator as an external user, and every week's
`fleet_vs_external` was wrong by that margin.

Two independent repairs, because the client alone cannot close this:

1. **Client-side** — `fleet_self_declared` is derived from the resolved
   consent state (`enabled-fleet` / `enabled-env`), so a host opted in via
   `SO_TELEMETRY=1` is no longer mistaken for an external install. The name
   states the limit: a sandbox, or a host whose `owner.yaml` is unreachable,
   still declares `false` however honest it is.
2. **Server-side (authoritative)** — set `SO_INGEST_FLEET_ANON_IDS` on the
   ingest server to a comma-separated list of the operator's own `anon_id`
   values. A matching record is **stored** as fleet regardless of what it
   claims. The allowlist can only PROMOTE, never demote: a host that honestly
   declares itself fleet stays fleet even if the operator forgot to list it.

```
SO_INGEST_FLEET_ANON_IDS=a3bb4907-…,c29cac99-…
```

The record survives verbatim in `raw_json`, including its own `fleet` /
`fleet_self_declared` claim, so the client's declaration and the server's
verdict remain separable forever and the disagreement rate stays measurable.
`fleet_vs_external` in the weekly digest reads the stored column, i.e. the
server verdict. **The allowlist applies at INSERT time**, so it cannot repair
rows already written — a `fleet_vs_external` computed over a range that
predates the change is known-wrong and re-running the digest will not fix it.

Unset by default: with no `SO_INGEST_FLEET_ANON_IDS`, storage takes the
client's word exactly as it did before.

## Schema evolution

The schema is **additive-only** within a given `schema_version`: new
optional fields may appear, but no field is ever repurposed or removed
without a version bump. The server accepts both the current and the
immediately previous `schema_version`, so a slightly-outdated client is
never hard-broken by a server-side schema update.

Unknown top-level fields are accepted by the server and preserved verbatim
inside `raw_json`, so an additive field round-trips through a server that
predates it — which is what makes a *rename* safe: emit both names for one
generation, then drop the old one.

**In flight now (added 2026-09-06, schema v1, additive):**

| Field | Status | Removal |
|---|---|---|
| `fleet_self_declared` | new name for `fleet` | — |
| `fleet` | deprecated alias, same value | **2027-03-06** |
| `session_record` | new (`ledger` \| `derived` \| `absent`) | — |
| `session_profile` | new (STATE.md `session-profile`, whitelisted names only; omitted when unset or unlisted) | — |
| `ledger_complete` | new 2026-09-21 (boolean; omitted when nothing was measured, incl. every `ledger`-sourced ping) | — |

Client-side the frozen whitelist is split in two: `USAGE_PING_FIELDS` (the
REQUIRED v1 contract, which `tests/telemetry/parity.test.mjs` asserts the
server independently requires field by field) and
`USAGE_PING_OPTIONAL_FIELDS`. `projectUsagePing` projects the UNION, so the
data-minimization tripwire still holds — a field must be on a reviewed list
before it can reach the wire.

## Relationship to `telemetry-claims.md`

This page describes the **opt-in, client-side usage-telemetry pipeline**
above. It is a distinct data flow from
[`docs/telemetry/telemetry-claims.md`](telemetry/telemetry-claims.md), which
documents the methodology behind the maintainer's separate **local, private**
metrics aggregates (`.orchestrator/metrics/*.jsonl`, gitignored, never
transmitted anywhere) used in marketing claims such as "645 orchestrated
sessions." Neither pipeline feeds the other.
