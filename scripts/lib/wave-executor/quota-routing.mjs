/**
 * quota-routing.mjs — route a wave role by MEASURED quota (#2485, MR-1).
 *
 * Five parts, one module:
 *   1. {@link resolveQuotaFilePath} — where the quota state file is. Host-local
 *      only: env `SO_QUOTA_FILE` > owner.yaml `paths.quota-file`. There is no
 *      Session Config key and no command: the file is written by an external
 *      operator tool (not part of this plugin) and only READ here.
 *   2. {@link readQuotaFile} — reads and validates the file. Anything it cannot
 *      vouch for (missing, not a regular file, too large, unparseable, unknown
 *      `schema-version`, Claude channel absent or stale) yields `quota: null`,
 *      which means "no quota" — exactly today's routing.
 *   3. {@link decideRoute} — pure: role × quota → `{ target, reason }`.
 *   4. {@link routeRoles} — reads once, decides every role, writes the switch
 *      records; the entry point of `scripts/quota-route.mjs`.
 *   5. {@link sessionStartQuotaLine} — the same read and the same decision as
 *      one banner line for `hooks/on-session-start.mjs`; writes no switch record.
 *
 * File schema, version 1 (provider-neutral, one entry per channel):
 *
 *   {
 *     "schema-version": 1,
 *     "channels": {
 *       "claude": { "rest_pct": 11, "measured_at": "2026-12-15T19:44:00Z" },
 *       "agy":    { "rest_pct": 80, "measured_at": "2026-12-15T19:01:00Z",
 *                   "reset_at": "2026-12-22T11:18:51Z" },
 *       "codex":  { "measured_at": "2026-12-15T19:01:00Z",
 *                   "konten": [{ "id": "k1", "rest_pct": 40, "reset_at": "…" }] }
 *     }
 *   }
 *
 * `reset_at` (end of the weekly window) and `codex` are optional: a file
 * without them routes as it did before they existed. `reset_at` yields the
 * pace (`behind_pct`, see {@link behindClockPct}) that decides a routine role.
 * `codex` carries one rest per account and is read for DISPLAY only.
 *
 * `measured_at` sits PER CHANNEL, not once at the top: the sources are
 * measured by different tools at different times (#2485 cites Claude 19:44 and
 * Codex 19:01 the same evening). One top-level stamp would have to carry the
 * oldest reading to stay honest and would then discard a fresh one along with
 * the stale. Unknown channel keys are ignored. Account ids and any other free
 * text of the file stay in the reader: only numbers, normalized timestamps and
 * this module's own reason words reach output or the ledger.
 *
 * CEILING (BV-004): one remaining percentage per channel and a file as input.
 * For Codex that is the best measured account, enough to show and not enough
 * to route: one number cannot say WHICH account has room. Nor does the file
 * say which window (5-hour or weekly) a rest belongs to. REVISIT TRIGGER:
 * routing to Codex (a later change, needs the account), a channel whose
 * 5-hour and weekly rest must be told apart, or a second writer of the file.
 *
 * @module scripts/lib/wave-executor/quota-routing
 */

import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

import { emitEvent, emitEventOnce, sessionAttribution } from '../events.mjs';
import { hostAllowsAgy } from '../owner-yaml.mjs';
import { AGY_TEST_ROLES, NEVER_FOREIGN_ROLES, isNeverForeignRole, normalizeRole } from './dispatch-common.mjs';

/** Host-local env override for the file path; beats owner.yaml `paths.quota-file`. */
export const QUOTA_FILE_ENV = 'SO_QUOTA_FILE';

/** The only schema this reader understands. A file with any other version is not read. */
export const QUOTA_SCHEMA_VERSION = 1;

/**
 * Oldest channel measurement still trusted. Under fleet load the Claude rest
 * moved from braking (11) to full stop (6) within one evening (#2485), so an
 * hour-old reading can already sit on the wrong side of the threshold. A writer
 * that runs at least every 30 minutes keeps a margin. Older = not measured.
 */
export const QUOTA_MAX_AGE_MS = 60 * 60 * 1000;

/** A stamp further in the future than this is invalid (clock skew allowance). */
export const QUOTA_MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * Length of the quota window `reset_at` closes. CEILING (BV-004): the file does
 * not carry the length; 7 days is the weekly window of every channel measured
 * today. REVISIT TRIGGER: a channel whose `reset_at` closes another window —
 * then the file must name the length per channel.
 */
export const QUOTA_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** A state file is a few hundred bytes; anything larger is not read. */
export const QUOTA_MAX_FILE_BYTES = 64 * 1024;

/**
 * Claude rest (percent) below which Claude counts as scarce and routine roles
 * go foreign. Anchors from #2485: the fleet braked at 11 and stopped fully at
 * 6; 15 starts shifting work four points before braking. Start value: re-measure
 * if the fleet brakes despite a fresh pre-brake reading of at least 15.
 * Check channels.claude.rest_pct and measured_at in the quota file or its
 * producer's history. Unchanged routes leave no decision event (#2510).
 */
export const CLAUDE_SCARCE_PCT = 15;

/**
 * Claude rest (percent) at or below which never-foreign roles hold: the
 * fleet's full stop (#2485: "Voll-Halt bei 6"). Between this and
 * {@link CLAUDE_SCARCE_PCT} they stay on Claude — holding them at 14 would stop
 * implementation waves while the fleet itself still runs. They never move to a
 * foreign channel at any rest ("warten statt ausweichen").
 *
 * CEILING (BV-004): 6 is one evening's operator rule (#2485, 2026-12-15), not
 * a measured optimum, and a reading may be up to {@link QUOTA_MAX_AGE_MS} old.
 * REVISIT TRIGGER: the operator's full-stop value changes, or a never-foreign
 * dispatch is cut off by the Claude limit although its
 * `orchestrator.quota_route.decided` record (target `claude`, written below
 * {@link CLAUDE_SCARCE_PCT}) shows `claude_rest_pct` above 6 — then raise this
 * to that reading.
 *
 * Only never-foreign roles hold, planned review and judgment work included
 * (#2509). Every other role (`impl-polish`, `quality`, …) stays `unchanged` at the full stop and keeps using the Claude rest
 * the held roles wait for; stopping the whole fleet is the operator's job.
 */
export const CLAUDE_FULL_STOP_PCT = 6;

/**
 * agy rest (percent) a routine role needs to go foreign. Below it the foreign
 * account is about to stop too and moving work there trades one stop for
 * another. Start value, not measured: re-measure when a foreign run ends on the
 * agy limit although its record shows `agy_rest_pct` of 20 or more.
 */
export const AGY_MIN_PCT = 20;

/**
 * "Clearly more rest elsewhere" (#2485): with Claude not yet scarce and agy's
 * pace unknown (`behind_pct` null), routine roles still go foreign when agy has
 * at least this many points more. A known pace decides alone instead. Start
 * value, not measured: re-measure once ten `agy-ahead` records exist — if their
 * diffs were mostly rejected in review, the early shift costs more than it saves.
 */
export const AGY_MARGIN_PCT = 40;

/**
 * Roles that may go foreign by quota. Only roles whose result is a diff:
 * `dispatchForeign` counts an empty diff as a failure (wave-loop-dispatch.md
 * § Third branch, point 3), so a read-only role (discovery) would fail every
 * time on this channel. `docs` is the documentation role of agent-mapping
 * and the session plan, and the only diff-producing role foreign dispatch has
 * actually carried (ledger census: docs, test, test-writer). Test roles are
 * excluded by {@link AGY_TEST_ROLES}; `db`, `security` and `compliance` are in
 * NEVER_FOREIGN_ROLES (#2485). Every other role stays `unchanged` — including
 * `impl` and `impl-polish`, which no caller passes foreign today.
 * CEILING (BV-004): one routine role. REVISIT TRIGGER: a role string such as
 * `impl-polish` passed to dispatchForeign with a reviewed diff — then add it.
 * @type {readonly string[]}
 */
export const ROUTINE_ROLES = Object.freeze(['docs']);

/** `audience` values of a docs-orchestrator task (skills/docs-orchestrator/SKILL.md Phase 3). */
export const DOCS_AUDIENCES = Object.freeze(['user', 'dev', 'vault']);

/** `allowed-sources` values of a docs-orchestrator task (same table). */
export const DOCS_SOURCES = Object.freeze(['diff', 'git-log', 'session-memory', 'affected-files']);

/** The sources a docs task may carry and still leave Claude: repo content only. */
const FOREIGN_DOCS_SOURCES = Object.freeze(['diff', 'git-log', 'affected-files']);

/**
 * Why the docs tasks of one routing call must stay off agy, or null when they
 * may go (#2485). Only a `dev` task whose `allowed-sources` hold nothing but
 * repo content may leave Claude: user and vault drafts, and session memory
 * (which the dev prompt template also lists, audience-mapping.md), carry
 * private material. Fail-closed: no task declared blocks, a declaration count
 * that differs from the number of docs roles in the call blocks (an undeclared
 * task must not ride along with a declared dev task), and one blocked task
 * blocks the role, because a decision is made per role, not per task.
 *
 * CEILING (BV-004): the lock trusts the audience and sources the coordinator
 * declares; it does not read the brief that is finally sent. REVISIT TRIGGER:
 * a foreign docs dispatch whose brief carries a source its declaration left out.
 *
 * @param {ReadonlyArray<{ audience?: string, sources?: readonly string[] }>|null|undefined} docsTasks
 * @param {number|null} [docsRoleCount] — docs roles in the same call; null skips the count (one role asked alone)
 * @returns {string|null} the `unchanged` reason, or null
 */
export function docsForeignBlock(docsTasks, docsRoleCount = null) {
  if (!Array.isArray(docsTasks) || docsTasks.length === 0) return 'docs-task-undeclared';
  if (docsRoleCount !== null && docsTasks.length !== docsRoleCount) return 'docs-task-count-mismatch';
  for (const task of docsTasks) {
    if (task?.audience !== 'dev') return 'docs-audience-not-dev';
    const sources = Array.isArray(task.sources) ? task.sources : [];
    if (sources.length === 0) return 'docs-sources-undeclared';
    if (sources.includes('session-memory')) return 'docs-sources-carry-session-memory';
    if (!sources.every((s) => FOREIGN_DOCS_SOURCES.includes(s))) return 'docs-source-unknown';
  }
  return null;
}

/** An agy model id as the adapter's ledger accepts it. */
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Reason word of a pace decision; {@link sessionStartQuotaLine} words it for people. */
const BEHIND_CLOCK = 'agy-behind-clock';

/** agy would get the work, but this account's owner.yaml does not allow it; the banner says so in words. */
const NEEDS_CONSENT = 'agy-needs-host-consent';

function expandHome(value) {
  const v = typeof value === 'string' ? value.trim() : '';
  if (!v) return null;
  if (v === '~') return homedir();
  if (v.startsWith('~/')) return path.join(homedir(), v.slice(2));
  return v;
}

/**
 * Resolve the quota file path. Env `SO_QUOTA_FILE` (whitespace-only = unset) >
 * owner.yaml `paths.quota-file`. A relative value is never read: `path` is then
 * null with the source set, so {@link routeRoles} can say so once.
 *
 * @param {{ env?: Record<string, string|undefined>, ownerConfig?: object|null }} [opts]
 * @returns {{ path: string|null, source: 'env'|'owner.yaml' } | null} null = not configured
 */
export function resolveQuotaFilePath({ env = process.env, ownerConfig } = {}) {
  const fromEnv = expandHome(env?.[QUOTA_FILE_ENV]);
  if (fromEnv) return { path: path.isAbsolute(fromEnv) ? fromEnv : null, source: 'env' };
  let raw;
  try {
    raw = ownerConfig?.paths?.['quota-file'];
  } catch {
    raw = undefined;
  }
  const fromOwner = expandHome(raw);
  if (!fromOwner) return null;
  return { path: path.isAbsolute(fromOwner) ? fromOwner : null, source: 'owner.yaml' };
}

/**
 * How far a channel is behind the clock: the share of the window that has
 * passed minus the share of the quota that is used, in rounded points.
 * Positive = less used than time passed, so quota would expire unused.
 *
 * agy's `rest_pct` is the weekly rest and `reset_at` the weekly end. Only when
 * the 5-hour rest is below 20 does the writer put the smaller of the two there.
 * That value is then below {@link AGY_MIN_PCT}, so agy gets no work whatever
 * the pace says. This is the external writer's behaviour, not checked here.
 *
 * @param {number} rest — validated `rest_pct`
 * @param {unknown} resetAt
 * @param {number} nowMs
 * @returns {number|null} null when `reset_at` is missing, unparseable, without a
 *   time zone (it would be read as local time), not in the future, or further
 *   away than {@link QUOTA_WINDOW_MS}
 */
function behindClockPct(rest, resetAt, nowMs) {
  const zoned = typeof resetAt === 'string' && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/.test(resetAt);
  const left = zoned ? Date.parse(resetAt) - nowMs : NaN;
  if (!(left > 0 && left <= QUOTA_WINDOW_MS)) return null;
  const elapsedPct = 100 * (1 - left / QUOTA_WINDOW_MS);
  return Math.round(elapsedPct - (100 - rest)) + 0; // + 0 turns -0 into 0
}

/**
 * @param {unknown} entry
 * @param {number} nowMs
 * @returns {{ rest_pct: number, behind_pct: number|null, measured_at: string, age_ms: number } | string}
 *   the channel, or the reason it is unusable
 */
function readChannel(entry, nowMs) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return 'missing';
  const rest = entry.rest_pct;
  if (typeof rest !== 'number' || !Number.isFinite(rest) || rest < 0 || rest > 100) return 'invalid-rest';
  const at = typeof entry.measured_at === 'string' ? Date.parse(entry.measured_at) : NaN;
  if (!Number.isFinite(at)) return 'invalid-time';
  const age = nowMs - at;
  if (age < -QUOTA_MAX_FUTURE_SKEW_MS) return 'future-time';
  if (age > QUOTA_MAX_AGE_MS) return 'stale';
  // Normalized: Date.parse accepts trailing free text, which must not reach the ledger.
  return {
    rest_pct: rest,
    behind_pct: behindClockPct(rest, entry.reset_at, nowMs),
    measured_at: new Date(at).toISOString(),
    age_ms: Math.max(0, age),
  };
}

/**
 * The Codex channel: the measured account with the most rest. All accounts
 * share the channel's `measured_at`. The account id is dropped here on purpose.
 *
 * @param {unknown} entry
 * @param {number} nowMs
 * @returns {{ rest_pct: number, behind_pct: number|null, measured_at: string, age_ms: number } | null}
 *   null when no account is measured
 */
function readBestAccount(entry, nowMs) {
  if (!Array.isArray(entry?.konten)) return null;
  const measured = entry.konten
    .map((k) => readChannel({ rest_pct: k?.rest_pct, reset_at: k?.reset_at, measured_at: entry.measured_at }, nowMs))
    .filter((c) => typeof c !== 'string');
  return measured.reduce((best, c) => (best === null || c.rest_pct > best.rest_pct ? c : best), null);
}

/**
 * Read the quota file. Never throws.
 *
 * `quota` is null whenever the Claude channel cannot be vouched for — then the
 * caller routes exactly as today. A missing or stale agy channel keeps
 * `quota` but sets `quota.agy` to null (routine roles then stay unchanged).
 * `quota.codex` is the best measured Codex account or null; a Codex gap is
 * never a `reason`, because no route depends on it.
 *
 * @param {string} filePath — absolute path from {@link resolveQuotaFilePath}
 * @param {{ now?: () => number }} [opts]
 * @returns {{ quota: { claude: object, agy: object|null, codex: object|null } | null, reason: string|null }}
 *   `reason` names why `quota` is null (or why agy is null), else null
 */
export function readQuotaFile(filePath, { now = Date.now } = {}) {
  let text;
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!st) return { quota: null, reason: 'file-missing' };
    // A FIFO or device would block the coordinator on read.
    if (!st.isFile()) return { quota: null, reason: 'not-a-file' };
    if (st.size > QUOTA_MAX_FILE_BYTES) return { quota: null, reason: 'file-too-large' };
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return { quota: null, reason: 'file-unreadable' };
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return { quota: null, reason: 'json-invalid' };
  }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { quota: null, reason: 'json-invalid' };
  if (doc['schema-version'] !== QUOTA_SCHEMA_VERSION) return { quota: null, reason: 'schema-version-unknown' };
  const channels = doc.channels;
  if (channels === null || typeof channels !== 'object' || Array.isArray(channels)) {
    return { quota: null, reason: 'channels-missing' };
  }
  const nowMs = now();
  const claude = readChannel(Object.hasOwn(channels, 'claude') ? channels.claude : null, nowMs);
  if (typeof claude === 'string') return { quota: null, reason: `claude-${claude}` };
  const agy = readChannel(Object.hasOwn(channels, 'agy') ? channels.agy : null, nowMs);
  const codex = readBestAccount(Object.hasOwn(channels, 'codex') ? channels.codex : null, nowMs);
  return {
    quota: { claude, agy: typeof agy === 'string' ? null : agy, codex },
    reason: typeof agy === 'string' ? `agy-${agy}` : null,
  };
}

/**
 * What the repo's agent-mapping allows the router. An explicit mapping always
 * wins: a mapped role is never moved. The agy model is the first `agy:<model>`
 * the mapping names for any role. If absent, {@link resolveAgyRouting} checks
 * the host default in owner.yaml.
 *
 * @param {object|null|undefined} mapping — Session Config `agent-mapping`
 * @returns {{ agyModel: string|null, mappedRoles: string[] }}
 */
export function routingFromMapping(mapping) {
  const entries = Object.entries(mapping ?? {});
  const agy = entries.find(([, v]) => typeof v === 'string' && v.startsWith('agy:'));
  return { agyModel: agy ? agy[1].slice('agy:'.length).trim() : null, mappedRoles: entries.map(([k]) => k) };
}

/**
 * The repo's agent-mapping for {@link resolveAgyRouting}, shared by the wave
 * CLI and the session-start hook. `null` = no config file or no mapping, so the
 * host default may apply. `false` = the file is there but does not parse or
 * cannot be read: the repo may pin `docs` to Claude in it, so nothing is moved.
 * @param {() => Promise<string>} readText — rejects when no config file exists,
 *   with a `code` when one is there but unreadable (`readConfigFile` strict)
 * @param {(text: string) => object} parse — throws on an invalid Session Config
 * @returns {Promise<object|null|false>}
 */
export async function readAgentMapping(readText, parse) {
  let text;
  try {
    text = await readText();
  } catch (error) {
    return error?.code ? false : null;
  }
  try {
    return parse(text)['agent-mapping'] ?? null;
  } catch {
    return false;
  }
}

/**
 * Prefer the first repo agy entry. An invalid entry blocks the host fallback,
 * and so does an invalid Session Config (`false`, see {@link readAgentMapping}).
 * Without the host's consent there is no model, whoever names one: neither
 * `quota-file` nor `agy-model` agrees to anything ({@link hostAllowsAgy}).
 * @param {object|null|undefined|false} agentMapping
 * @param {object|null|undefined} ownerConfig
 * @param {string} [platform] — the agy sandbox requires macOS
 * @param {string} [ownerYaml] — another file for {@link hostAllowsAgy}, for tests
 * @returns {{ agyModel: string|null, mappedRoles: string[], agyModelSource: 'agent-mapping'|'owner.yaml'|null, configInvalid?: true, needsMacos?: true, needsConsent?: true }}
 */
export function resolveAgyRouting(agentMapping, ownerConfig, platform = process.platform, ownerYaml) {
  if (agentMapping === false) return { agyModel: null, mappedRoles: [], agyModelSource: null, configInvalid: true };
  const { agyModel, mappedRoles } = routingFromMapping(agentMapping);
  const candidate = agyModel ?? ownerConfig?.['quota-routing']?.['agy-model'];
  const model = typeof candidate === 'string' ? candidate.trim() : '';
  if (!MODEL_RE.test(model)) return { agyModel: null, mappedRoles, agyModelSource: null };
  if (platform !== 'darwin') return { agyModel: null, mappedRoles, agyModelSource: null, needsMacos: true };
  if (!hostAllowsAgy(ownerYaml)) return { agyModel: null, mappedRoles, agyModelSource: null, needsConsent: true };
  return { agyModel: model, mappedRoles, agyModelSource: agyModel === null ? 'owner.yaml' : 'agent-mapping' };
}

/**
 * Decide where one role goes. Pure: no I/O, no clock.
 *
 * Targets:
 *   - `unchanged` — route exactly as today (agent-mapping as configured). Also
 *     the answer whenever there is no quota.
 *   - `claude`    — a never-foreign role with enough Claude quota; stated so
 *     the caller never sends it elsewhere.
 *   - `foreign`   — dispatch over `agy:<model>` (`channel`, `model` set).
 *   - `hold`      — a never-foreign role at Claude's full stop: wait, do not
 *     move it elsewhere.
 *
 * A routine role goes foreign when Claude is scarce. Otherwise agy's pace
 * decides alone when it is known (behind the clock → foreign, on or ahead of it
 * → `unchanged`, so agy is spared); only without a pace does
 * {@link AGY_MARGIN_PCT} decide.
 *
 * @param {string} role
 * @param {{ claude: { rest_pct: number }, agy: { rest_pct: number, behind_pct?: number|null }|null } | null} quota
 * A `docs` role that would go foreign stays `unchanged` unless every docs task
 * of the call passes {@link docsForeignBlock}; the quota reasons come first, so
 * the lock only ever turns a `foreign` answer into `unchanged`.
 *
 * @param {{ agyModel?: string|null, mappedRoles?: readonly string[], docsTasks?: ReadonlyArray<{ audience?: string, sources?: readonly string[] }>|null, docsRoleCount?: number|null }} [opts]
 *   — `agyModel`/`mappedRoles`/`configInvalid`/`needsMacos`/`needsConsent` from {@link resolveAgyRouting}; `docsTasks` from the coordinator;
 *   `docsRoleCount` from {@link routeRoles}
 * @returns {{ target: 'unchanged'|'claude'|'foreign'|'hold', reason: string, channel?: 'agy', model?: string }}
 */
export function decideRoute(role, quota, {
  agyModel = null, mappedRoles = [], docsTasks = null, docsRoleCount = null, configInvalid = false, needsMacos = false, needsConsent = false,
} = {}) {
  if (!quota) return { target: 'unchanged', reason: 'no-quota' };
  const r = normalizeRole(role);
  const claudeRest = quota.claude.rest_pct;
  const scarce = claudeRest < CLAUDE_SCARCE_PCT;

  // The role as given: lowercased, `DbMigration` has no word boundary left (#2562).
  if (isNeverForeignRole(role)) {
    return claudeRest <= CLAUDE_FULL_STOP_PCT
      ? { target: 'hold', reason: `never-foreign-role-claude-full-stop (claude ${claudeRest} <= ${CLAUDE_FULL_STOP_PCT})` }
      : { target: 'claude', reason: 'never-foreign-role' };
  }
  if (AGY_TEST_ROLES.includes(r)) return { target: 'unchanged', reason: 'test-role-not-on-agy' };
  if (!ROUTINE_ROLES.includes(r)) return { target: 'unchanged', reason: 'not-routine-role' };
  if (configInvalid) return { target: 'unchanged', reason: 'session-config-invalid' };
  if (mappedRoles.includes(r)) return { target: 'unchanged', reason: 'role-mapped-explicitly' };

  const agyRest = quota.agy?.rest_pct;
  const behind = quota.agy?.behind_pct;
  const paceKnown = typeof behind === 'number';
  if (!scarce && paceKnown && behind <= 0) {
    return { target: 'unchanged', reason: `agy-not-behind-clock (agy ${agyRest}, behind ${behind} <= 0)` };
  }
  const agyAhead = typeof agyRest === 'number' && agyRest - claudeRest >= AGY_MARGIN_PCT;
  if (!scarce && !paceKnown && !agyAhead) return { target: 'unchanged', reason: 'claude-quota-ok' };
  if (typeof agyRest !== 'number') return { target: 'unchanged', reason: 'agy-unmeasured' };
  if (agyRest < AGY_MIN_PCT) return { target: 'unchanged', reason: `agy-quota-low (agy ${agyRest} < ${AGY_MIN_PCT})` };
  if (needsMacos) return { target: 'unchanged', reason: 'agy-needs-macos' };
  if (needsConsent) return { target: 'unchanged', reason: NEEDS_CONSENT };
  if (typeof agyModel !== 'string' || !MODEL_RE.test(agyModel)) {
    return { target: 'unchanged', reason: 'agy-model-unknown' };
  }
  if (r === 'docs') {
    const blocked = docsForeignBlock(docsTasks, docsRoleCount);
    if (blocked) return { target: 'unchanged', reason: blocked };
  }
  let reason = `agy-ahead (agy ${agyRest} - claude ${claudeRest} >= ${AGY_MARGIN_PCT})`;
  if (scarce) reason = `claude-scarce (claude ${claudeRest} < ${CLAUDE_SCARCE_PCT}, agy ${agyRest})`;
  else if (paceKnown) reason = `${BEHIND_CLOCK} (agy ${agyRest}, behind ${behind} > 0)`;
  return { target: 'foreign', reason, channel: 'agy', model: agyModel };
}

/**
 * One record per `foreign` or `hold` decision, and per `claude` decision below
 * {@link CLAUDE_SCARCE_PCT}: role, target, reason, quota before.
 */
export const QUOTA_ROUTE_DECIDED_EVENT = 'orchestrator.quota_route.decided';

/** At most once per session and scope (whole file, or only agy): configured but unusable. */
export const QUOTA_ROUTE_UNAVAILABLE_EVENT = 'orchestrator.quota_route.unavailable';

/**
 * Locate and read the configured file.
 * @returns {{ located: object|null, quota: object|null, reason: string|null }}
 */
function readConfiguredQuota({ env, ownerConfig, now }) {
  const located = resolveQuotaFilePath({ env, ownerConfig });
  if (!located) return { located, quota: null, reason: null };
  if (!located.path) return { located, quota: null, reason: 'path-relative' };
  return { located, ...readQuotaFile(located.path, { now }) };
}

/**
 * Record a configured but unusable file once per session, shared by the
 * session-start hook and the wave: whoever comes first gets the line.
 *
 * CEILING (BV-004): "once" holds when both sides know the same session id. The
 * hook passes the id of its payload, which is `CLAUDE_CODE_SESSION_ID` (Claude
 * Code) or the id in the session lock. A harness that sends the hook no id
 * gets a generated one, and the wave may then print a second line. REVISIT
 * TRIGGER: two such lines reported for one session.
 *
 * @returns {Promise<string|null>} the line to print, or null (already reported,
 *   or only agy failed). Never throws.
 */
async function reportUnusableOnce({ located, quota, reason, env, repoRoot, sessionId, now, emitOnceFn }) {
  if (!located || !reason) return null;
  const unusable = quota ? null : `quota-route: quota file unusable (${reason}); routing unchanged`;
  const given = sessionId ?? env?.CLAUDE_CODE_SESSION_ID;
  let session = typeof given === 'string' ? given.trim() : '';
  // Without any session id a constant key would silence the repo for good;
  // the UTC day bounds both that and a line per wave.
  if (!session) session = sessionAttribution(repoRoot)?.session_id ?? `no-session-${new Date(now()).toISOString().slice(0, 10)}`;
  try {
    const written = await emitOnceFn(
      QUOTA_ROUTE_UNAVAILABLE_EVENT,
      { reason, source: located.source, usable: quota !== null },
      // Not keyed on the cause: a file that flips between causes (stale, then
      // missing) must still print one line per session.
      { ...(repoRoot ? { repoRoot } : {}), onceKey: quota ? `${session}|agy` : session },
    );
    return written ? unusable : null;
  } catch {
    // Telemetry must never change a routing answer, nor hide why it is off.
    return unusable;
  }
}

/**
 * The quota as one line for the session-start banner, decided by the same
 * {@link decideRoute} the wave uses. Writes no {@link QUOTA_ROUTE_DECIDED_EVENT}:
 * that record is proof of a real wave decision. Never throws on quota problems.
 *
 * @param {object} args
 * @param {object|null} [args.agentMapping] — Session Config `agent-mapping`
 * @param {Record<string, string|undefined>} [args.env]
 * @param {object|null} [args.ownerConfig]
 * @param {string} [args.repoRoot] — absolute; pins the event ledger
 * @param {string} [args.sessionId] — the session's raw id
 * @param {{ now?: () => number, platform?: string, emitOnceFn?: Function, ownerYaml?: string }} [deps]
 * @returns {Promise<string|null>} null when not configured, or when this
 *   session already got the line about an unusable file
 */
export async function sessionStartQuotaLine(
  { agentMapping = null, env = process.env, ownerConfig, repoRoot, sessionId },
  { now = Date.now, platform = process.platform, emitOnceFn = emitEventOnce, ownerYaml } = {},
) {
  const read = readConfiguredQuota({ env, ownerConfig, now });
  const diagnostic = await reportUnusableOnce({ ...read, env, repoRoot, sessionId, now, emitOnceFn });
  const { quota } = read;
  if (!quota) return diagnostic ? `⚠ ${diagnostic}` : null;

  const pct = (channel) => (channel ? `${Math.round(channel.rest_pct * 10) / 10} %` : 'not measured');
  const role = ROUTINE_ROLES[0];
  // The banner answers for the one docs task that may leave Claude at all.
  const route = decideRoute(role, quota, {
    ...resolveAgyRouting(agentMapping, ownerConfig, platform, ownerYaml),
    docsTasks: [{ audience: 'dev', sources: FOREIGN_DOCS_SOURCES }],
  });
  // Every never-foreign role gets the same answer, so one stands for all.
  const holds = decideRoute(NEVER_FOREIGN_ROLES[0], quota).target === 'hold';
  let answer = `${holds ? role : 'routing'} unchanged (${route.reason})`;
  if (route.reason === NEEDS_CONSENT) {
    answer += ', agy is set up but not allowed on this machine; how to allow it: docs/session-config-reference.md in the plugin repository, "`agy:` needs your consent"';
  }
  if (route.target === 'foreign') {
    const points = quota.agy.behind_pct;
    const why = route.reason.startsWith(BEHIND_CLOCK)
      ? `${points} point${points === 1 ? '' : 's'} behind the clock`
      : route.reason;
    answer = `dev ${role} to ${route.channel} (${why})`;
  }
  if (holds) answer += `, never-foreign roles hold (claude <= ${CLAUDE_FULL_STOP_PCT} %)`;
  return `📊 Quota free: Claude ${pct(quota.claude)} · Codex ${pct(quota.codex)} · agy ${pct(quota.agy)} → ${answer}`;
}

/**
 * Read the configured quota once and decide every role — the coordinator's
 * entry point (`scripts/quota-route.mjs`). Never throws on quota problems.
 *
 * Telemetry: a `foreign` or `hold` decision writes one
 * {@link QUOTA_ROUTE_DECIDED_EVENT} (the switch record #2485 asks for). A
 * `claude` decision writes one only while Claude is scarce: that reading is what
 * the revisit trigger of {@link CLAUDE_FULL_STOP_PCT} is judged on. `unchanged`
 * writes nothing. A file
 * that is configured but unusable writes {@link QUOTA_ROUTE_UNAVAILABLE_EVENT}
 * once per session (`emitEventOnce`) and only then returns a `diagnostic`
 * line; the session-start line shares that one record and may have used it. If only the agy channel fails, its record is kept apart and no line is
 * printed, so it cannot use up the one line a later Claude outage needs. If the
 * record cannot be written, the line is returned anyway. Not configured — the normal case of every other install —
 * is silent.
 *
 * @param {object} args
 * @param {string[]} args.roles
 * @param {object|null} [args.agentMapping] — Session Config `agent-mapping`
 * @param {Array<{ audience: string, sources: string[] }>|null} [args.docsTasks] — audience and
 *   allowed-sources of every docs task in the wave; see {@link docsForeignBlock}
 * @param {Record<string, string|undefined>} [args.env]
 * @param {object|null} [args.ownerConfig] — `loadOwnerConfig().config`
 * @param {string} [args.repoRoot] — absolute; pins the event ledger
 * @param {object} [deps]
 * @param {() => number} [deps.now]
 * @param {string} [deps.platform]
 * @param {string} [deps.ownerYaml] — see {@link resolveAgyRouting}
 * @param {Function} [deps.emitFn]
 * @param {Function} [deps.emitOnceFn]
 * @returns {Promise<{ quota: object, decisions: object[], diagnostic: string|null }>}
 */
export async function routeRoles(
  { roles, agentMapping = null, docsTasks = null, env = process.env, ownerConfig, repoRoot },
  { now = Date.now, platform = process.platform, emitFn = emitEvent, emitOnceFn = emitEventOnce, ownerYaml } = {},
) {
  const read = readConfiguredQuota({ env, ownerConfig, now });
  const { located, quota } = read;
  const summary = {
    configured: located !== null,
    source: located?.source ?? null,
    usable: quota !== null,
    reason: read.reason,
    claude_rest_pct: quota?.claude.rest_pct ?? null,
    agy_rest_pct: quota?.agy?.rest_pct ?? null,
    agy_behind_pct: quota?.agy?.behind_pct ?? null,
    codex_rest_pct: quota?.codex?.rest_pct ?? null,
  };
  const emitOpts = repoRoot ? { repoRoot } : {};
  const diagnostic = await reportUnusableOnce({ ...read, env, repoRoot, now, emitOnceFn });

  const normalized = roles.map(normalizeRole);
  const docsRoleCount = normalized.filter((r) => r === 'docs').length;
  const allowed = { ...resolveAgyRouting(agentMapping, ownerConfig, platform, ownerYaml), docsTasks, docsRoleCount };
  const decisions = [];
  for (const [i, role] of normalized.entries()) {
    const d = decideRoute(roles[i], quota, allowed);
    decisions.push({ role, ...d });
    const scarceClaude = d.target === 'claude' && quota.claude.rest_pct < CLAUDE_SCARCE_PCT;
    if (d.target !== 'foreign' && d.target !== 'hold' && !scarceClaude) continue;
    try {
      await emitFn(
        QUOTA_ROUTE_DECIDED_EVENT,
        {
          role,
          target: d.target,
          reason: d.reason,
          ...(d.channel ? { channel: d.channel, model: d.model, model_source: allowed.agyModelSource } : {}),
          claude_rest_pct: quota.claude.rest_pct,
          claude_measured_at: quota.claude.measured_at,
          agy_rest_pct: quota.agy?.rest_pct ?? null,
          agy_behind_pct: quota.agy?.behind_pct ?? null,
          agy_measured_at: quota.agy?.measured_at ?? null,
        },
        emitOpts,
      );
    } catch {
      /* telemetry must never change a routing answer */
    }
  }
  return { quota: summary, decisions, diagnostic };
}
