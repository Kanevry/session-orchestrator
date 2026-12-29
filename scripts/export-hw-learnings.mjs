#!/usr/bin/env node
/**
 * export-hw-learnings.mjs — anonymize + render hardware-pattern learnings.
 *
 * Part of Sub-Epic #160 / Epic #157 v3.1.0 (C3). Issue #172.
 *
 * Reads `.orchestrator/metrics/learnings.jsonl`, filters to
 * `type: hardware-pattern AND scope: public`, anonymizes per the hard
 * requirements in issue #172, and writes a human-readable markdown doc.
 *
 * Default output target: Epic #774 (docs Public-Split) removed the prior
 * in-repo generated telemetry doc — the default `--output` path now resolves
 * to the private Meta-Vault (`<vault-dir>/01-projects/session-orchestrator/
 * research/hardware-patterns.md`), via the same `vault-integration.vault-dir`
 * resolution `scripts/archive-closed-prds.mjs` uses (findProjectRoot →
 * CLAUDE.md/AGENTS.md → parseSessionConfig; host-resolved: SO_VAULT_DIR env >
 * owner.yaml vault-dirs: cwd match > owner.yaml paths.vault-dir > committed
 * default, see `resolveVaultDir` in scripts/lib/config.mjs). Pass `--output <path>`
 * to override.
 *
 * Idempotent: running without new data rewrites the same file byte-for-byte
 * modulo the generated-at line.
 *
 * ## Anonymization pipeline (enforced; no opt-out)
 *
 * - Mask env-derived secret VALUES first (#1025, value-based — orthogonal to the
 *   form-based rules below; see the note above `maskSecretValues`)
 * - Strip all absolute paths (macOS, Linux system paths, Windows)
 * - Redact IPv4 addresses
 * - Redact GitHub/GitLab URLs containing org/repo paths
 * - Replace hostname references with `host_class` label — form-based for
 *   suffixed names, PLUS value-based for this host's own suffix-stripped
 *   `host_id` spellings (#1072 follow-up; see `redactLocalHostNames`)
 * - Redact email, git author, token patterns
 * - Mask known session labels. Review free text for identifying details before sharing.
 * - Round ram/cpu to 1 GB / 10% buckets
 *
 * ## Invocation
 *
 *   node scripts/export-hw-learnings.mjs                # default paths
 *   node scripts/export-hw-learnings.mjs --dry-run      # emit the current public report to stdout
 *   node scripts/export-hw-learnings.mjs --input X --output Y
 *   node scripts/export-hw-learnings.mjs --promote      # promote private→public + render
 *   node scripts/export-hw-learnings.mjs --promote --dry-run  # count candidates, show current public report
 *
 * npm script: `npm run share:hw-learnings`
 */

import { writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import {
  readLearnings,
  filterByType,
  normalizeLearning,
  validateLearning,
  ValidationError,
  rewriteLearnings,
  CURRENT_ANONYMIZATION_VERSION,
} from './lib/learnings.mjs';
import { withLearningsLock } from './lib/learnings/io.mjs';
import { hasSufficientSessionEvidence, sessionMask } from './lib/learnings/schema.mjs';
import { assertStoreRoleUsable, isCanonicalStore, resolveStoreRole } from './lib/learnings/store-role.mjs';
import { findProjectRoot, resolveInstructionFile, expandTilde, redactHomeDir } from './lib/common.mjs';
import { parseSessionConfig } from './lib/config.mjs';
import { instructionPreference } from './lib/platform.mjs';
import { createSecretValueMasker } from './lib/secret-masker.mjs';
import { stableHostname, readHostAliases } from './lib/host-identity.mjs';
import { emitEvent, sessionAttribution } from './lib/events.mjs';
import { isMainModule } from './lib/is-main-module.mjs';
import { resolveLedgerPath } from './lib/ledger-path.mjs';

const EXPORT_READ = Object.freeze({ redactDiagnostics: true, strictHardwareMask: true });

// Vault-relative default write target (Epic #774 — docs Public-Split removed
// the prior in-repo generated telemetry doc in favor of the private Meta-Vault).
const DEFAULT_VAULT_SUBPATH = path.join('01-projects', 'session-orchestrator', 'research', 'hardware-patterns.md');

/**
 * Resolve the default `--output` path when the CLI caller does not pass one
 * explicitly. Mirrors the vault-dir resolution `scripts/archive-closed-prds.mjs`
 * uses: findProjectRoot → CLAUDE.md/AGENTS.md → parseSessionConfig →
 * vault-integration.vault-dir (host-resolved: SO_VAULT_DIR env > owner.yaml
 * vault-dirs: cwd match > owner.yaml paths.vault-dir > committed default, see
 * `resolveVaultDir` in scripts/lib/config.mjs).
 *
 * @param {object} [opts]
 * @param {string} [opts.repoRoot] — override for findProjectRoot() (tests).
 * @param {{ env?: Record<string, string|undefined>, ownerConfig?: object }} [opts.hostPaths]
 *   — forwarded to parseSessionConfig (tests pass `{ env: {}, ownerConfig: undefined }`
 *   for hermetic, owner.yaml-free resolution — issue #653 bleed guard).
 * @returns {string|null} the resolved output path, or null when vault-dir is
 *   unconfigured/unresolvable or vault-integration is not enabled.
 */
export function resolveDefaultOutput({ repoRoot, hostPaths } = {}) {
  const root = repoRoot ?? findProjectRoot();
  const instr = resolveInstructionFile(root, { prefer: instructionPreference(root) });
  if (!instr) return null;

  let vi;
  try {
    const content = readFileSync(instr.path, 'utf8');
    const config = parseSessionConfig(content, hostPaths ? { hostPaths } : undefined);
    vi = config?.['vault-integration'];
  } catch {
    return null;
  }
  // #1506.4a: this default target IS the vault, so it obeys the off switch the
  // other vault writers obey (vault-backfill, board-writer, narrative-mirror:
  // `enabled !== true` → no vault write), already host-lowered by
  // parseSessionConfig (env SO_VAULT_INTEGRATION > owner.yaml > committed). An
  // explicit `--output` is the caller's own path and is not gated.
  if (vi?.enabled !== true) return null;
  const vaultDir = vi['vault-dir'];
  if (!vaultDir || typeof vaultDir !== 'string' || vaultDir.trim() === '') return null;

  // Expand a `~`-prefixed vault-dir (e.g. the committed Session Config default
  // `~/Projects/vault`) — this path does NOT route through vault-archive.mjs,
  // so it needs its own expansion seam (issue: architect review finding).
  return path.join(expandTilde(vaultDir), DEFAULT_VAULT_SUBPATH);
}

// ---------------------------------------------------------------------------
// Anonymization
// ---------------------------------------------------------------------------

// Unix absolute paths: covers macOS /Users, Linux home dirs, and Linux system
// paths (/root, /var, /opt, /tmp, /mnt, /srv, /etc, /usr, /proc, /run).
// Character class [^\s"'<>]+ after the root prefix captures path components
// including @, +, ~, spaces are explicitly excluded as path terminators.
const UNIX_PATH_RE = /(?:\/(?:Users|home|root|var|opt|tmp|mnt|srv|etc|usr|proc|run))[/A-Za-z0-9._@+~-][^\s"'<>]*/g;

// Windows paths: both backslash (`C:\Program Files\...`) and forward-slash
// normalized variants (`C:/Users/foo`). Spaces allowed in path components.
const WIN_PATH_RE = /[A-Z]:[/\\][^\s"'<>]*/g;

const ABS_PATH_RES = [UNIX_PATH_RE, WIN_PATH_RE];

// IPv4 address: four dot-separated octets, word-boundary anchored.
const IPV4_RE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g;

// GitHub / GitLab URLs that expose an org/repo path. Redact the full URL to
// avoid leaking username or private repo names. The pattern matches
// https://(github|gitlab).<tld>/<org>/<repo> (with optional trailing path).
const VCS_URL_RE = /https?:\/\/(?:github|gitlab)\.[^/\s]+\/[\w.-]+\/[\w.-][^\s"']*/g;

const EMAIL_RE = /[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// Token-shape heuristic: base64-ish/hex-ish runs ≥ 20 chars with at least one
// digit and one letter. Intentionally broad — it's better to over-redact.
const TOKEN_RE = /\b(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}\b/g;

// Common git-author patterns: "First Last <email@...>" or "Signed-off-by: X"
const GIT_AUTHOR_RE = /\b([A-Z][a-zA-Z-]+ ){1,3}<[^>]+>/g;
const SIGNED_OFF_RE = /Signed-off-by:[^\n]+/g;

// Bare hostname patterns (mDNS / private LAN TLDs that are user-chosen and
// identifying). Keeps `host_class` strings like 'macos-arm64-m3pro' safe —
// those never appear with a .local/.lan/.home suffix.
const HOSTNAME_RE = /\b[A-Za-z0-9]+(?:[-.][A-Za-z0-9]+)*\.(?:local|lan|home|internal|corp)\b/g;

/** Marker for every host-identifying redaction — form-based AND value-based. */
const HOSTNAME_MARKER = '<redacted-hostname>';

// ---------------------------------------------------------------------------
// Value-based host-identity redaction (#1072 follow-up)
// ---------------------------------------------------------------------------
//
// HOSTNAME_RE above is FORM-based and fires only on a name that still carries a
// `.local` / `.lan` / `.home` / `.internal` / `.corp` suffix. The session-lock
// body's `host_id` field is exactly the suffix-STRIPPED lowercase form that
// `stableHostname()` produces, so a `host_id` value reaching a learning passes
// through un-redacted. Measured on the reference host 2026-08-24, before this
// block existed:
//
//   anonymizeString('ferdinands-macbook-pro') → 'ferdinands-macbook-pro'  (no match)
//   anonymizeString('mac')                   → 'mac'                    (no match)
//
// Widening HOSTNAME_RE to bare labels is NOT the fix: once the suffix is gone a
// machine name is shape-identical to any other word, so a form rule broad
// enough to catch it would redact ordinary prose. The discriminating
// information is not the shape but the VALUE — and the values are known at
// runtime: `stableHostname(os.hostname())` plus every spelling this machine has
// recorded about ITSELF in the self-alias ledger (`readHostAliases()`, the
// #1072 lock-identity ledger). Exact strings, case-insensitive, word-boundary
// anchored: this host's identifiers precisely, which is the privacy contract.
//
// WHERE IT RUNS, AND WHY NOT BESIDE `maskSecretValues` — measured, because the
// obvious "all value-based rules go first" placement LEAKS. A secret is an
// opaque span nothing else owns; a hostname is routinely a SUBSTRING of a
// larger PII span that another rule owns. Two reachable cases, measured
// 2026-08-24 on the two orderings:
//
//   'ferdinand@Ferdinands-MacBook-Pro.local'
//     value-first → 'ferdinand@<redacted-hostname>'   ← email local-part leaks
//     host-slot   → '<redacted-email>'
//   '/Users/ferdinands-macbook-pro/Projects/secret-client/app.js'
//     value-first → '<redacted-path><redacted-hostname>/Projects/secret-client/app.js'
//     host-slot   → '<redacted-path>'
//
// The second is the sharper one: UNIX_PATH_RE's tail class is `[^\s"'<>]*`, so
// the ANGLE BRACKETS of an early marker truncate the path match and strand the
// rest of the path in the output. (`[REDACTED]`, the #1025 marker, is
// bracket-free — which is why that one is safe to run first.) Running LAST
// among the span rules can never lose a hostname in exchange: every rule here
// only ever replaces a span WITH the hostname inside it, so the name is gone
// either way.
//
// CEILING (BV-004): on a host whose stable name is an ordinary word — a Mac
// literally named `mac`, a Raspberry Pi named `pi` — every standalone
// occurrence of that word in an insight is redacted too. Accepted deliberately,
// and without a minimum-length floor: over-redaction in a PUBLIC export is the
// cheap direction, and a length floor would be a silent hole for exactly the
// short names that are most common. Revisit trigger: an exported document whose
// readability is measurably degraded by this collateral.

/** Optional trailing local-network suffix, so `mac.local` is consumed whole. */
const LOCAL_SUFFIX_GROUP = '(?:\\.(?:local|lan|home|localdomain|internal|corp))?';

/**
 * Escape regex metacharacters so a hostname is matched as a literal.
 * @param {string} s
 * @returns {string}
 */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Compile one alternation over the given names, or `null` when nothing is left
 * to match. Longest name first, because regex alternation is leftmost-first:
 * with `mac` ahead of `mac-pro`, the shorter name would win and strand `-pro`.
 *
 * @param {string[]} names — raw or normalised hostnames; normalised here.
 * @returns {RegExp|null}
 */
function compileHostNameRe(names) {
  const uniq = [
    ...new Set(names.map((n) => stableHostname(typeof n === 'string' ? n : '')).filter(Boolean)),
  ].sort((a, b) => b.length - a.length || a.localeCompare(b));
  if (uniq.length === 0) return null;
  return new RegExp(`\\b(?:${uniq.map(escapeRegExp).join('|')})${LOCAL_SUFFIX_GROUP}\\b`, 'gi');
}

/**
 * Lazily-built, process-wide alternation over THIS host's own names — the same
 * once-per-process shape as `_secretMasker` below, for the same reason:
 * `readHostAliases()` is a synchronous file read, and rebuilding per record
 * would put one read on EVERY insight and EVERY evidence string.
 *
 * Tests either pass `names` to {@link redactLocalHostNames} directly, or
 * re-import the module after `vi.resetModules()` to rebuild it against a
 * stubbed `SO_HOST_ALIASES_FILE` (the shape the #1025 block in
 * `tests/scripts/export-hw-learnings.test.mjs` already uses).
 *
 * @type {RegExp|null|undefined} `undefined` = not built yet; `null` = nothing to redact.
 */
let _localHostRe;

/**
 * Redact THIS machine's own hostnames — any recorded spelling, with or without
 * a local-network suffix — from a free-form string.
 *
 * Fail-soft: a non-string passes through by reference, and an unresolvable host
 * identity makes this the identity function. Redaction must never be the reason
 * an export dies.
 *
 * @param {string} s
 * @param {string[]} [names] — override the name set (tests). Omitted → this
 *   host's `os.hostname()` plus the self-alias ledger, resolved once.
 * @returns {string}
 */
export function redactLocalHostNames(s, names) {
  if (typeof s !== 'string' || s === '') return s;

  let re;
  if (Array.isArray(names)) {
    re = compileHostNameRe(names);
  } else {
    if (_localHostRe === undefined) {
      try {
        _localHostRe = compileHostNameRe([stableHostname(os.hostname()), ...readHostAliases()]);
      } catch {
        _localHostRe = null;
      }
    }
    re = _localHostRe;
  }

  return re ? s.replace(re, HOSTNAME_MARKER) : s;
}

// ---------------------------------------------------------------------------
// Value-based secret masking (#1025) — the SECOND half of the pipeline
// ---------------------------------------------------------------------------
//
// `anonymizeString` below is FORM-based: eight regexes over the SHAPE of a
// string. `createSecretValueMasker` is VALUE-based: it looks for the literal
// values of secret-NAMED env vars. The two are orthogonal and BOTH are needed —
// measured on four probe secrets:
//
//   AWS secret key (with slashes)   FORM: secret survives   VALUE: [REDACTED]
//   DB password (short, symbols)    FORM: secret survives   VALUE: [REDACTED]
//   GitLab PAT (token shape)        FORM: <redacted-token>  VALUE: [REDACTED]
//   all-letter passphrase           FORM: secret survives   VALUE: [REDACTED]
//
// The AWS key is the sharpest case: `/` is outside TOKEN_RE's character class,
// so the key breaks into runs of 13/7/18 characters — every one of them BELOW
// the 20-character floor, hence not a single match. Conversely the form catches
// tokens of FOREIGN hosts that were never in `process.env`, which the value
// masker cannot see. Neither subsumes the other.
//
// ORDER IS LOAD-BEARING: mask FIRST, anonymize SECOND. `[REDACTED]` is 8
// characters with no digit, so it passes through `anonymizeString` untouched
// (TOKEN_RE requires ≥20 chars AND a digit). The reverse order blinds the
// masker: a value that `anonymizeString` has already rewritten to
// `<redacted-token>` is no longer findable as a literal, so a secret that only
// the VALUE filter would catch — because the form leaves a residue rather than
// the whole span — can no longer be matched.

/**
 * Lazily-built, process-wide masker. `createSecretValueMasker` scans the whole
 * env and compiles one RegExp per needle, so it is built ONCE per process and
 * reused for every entry — never rebuilt per record.
 *
 * @type {{ mask: (text: string) => string, needleCount: number } | null}
 */
let _secretMasker = null;

/**
 * Learning entries handed to `anonymizeLearning` this process. Counts only
 * (#1028 residue 2) — mirrors `_maskedRecords` in
 * `scripts/lib/vault-mirror/process.mjs`.
 */
let _maskedRecords = 0;
/** String values this process that masking actually CHANGED. Counts only. */
let _maskHits = 0;

/**
 * Mask env-derived secret VALUES in a free-form string.
 *
 * Fail-soft: non-strings pass through by reference, and a zero-needle env makes
 * `mask` the identity — the masker must never be the reason an export dies.
 *
 * @param {string} s
 * @returns {string}
 */
function maskSecretValues(s) {
  if (typeof s !== 'string') return s;
  if (_secretMasker === null) _secretMasker = createSecretValueMasker(process.env);
  const masked = _secretMasker.mask(s);
  if (masked !== s) _maskHits++;
  return masked;
}

/**
 * Counts-only view of the masking that happened in this process (#1028
 * residue 2). FORCE-BUILDS the masker rather than reporting 0 for an unbuilt
 * one — same reasoning as `getMaskerStats()` in
 * `scripts/lib/vault-mirror/process.mjs`: at 0 anonymized entries the lazy
 * build in `maskSecretValues` above never fires, and a `needle_count: 0` from
 * that path would be indistinguishable from "this channel has no masking
 * wired at all" — the exact ambiguity the telemetry exists to remove.
 *
 * NEVER returns a needle, a prefix of one, or any masked text — only cardinals.
 *
 * @returns {{ needleCount: number, records: number, hits: number }}
 */
function getExportMaskerStats() {
  if (_secretMasker === null) _secretMasker = createSecretValueMasker(process.env);
  return { needleCount: _secretMasker.needleCount, records: _maskedRecords, hits: _maskHits };
}

/**
 * Emit this channel's `orchestrator.secret_masker.applied` record — the third
 * of the three masker channels (`vault-mirror`, `narrative-mirror`,
 * `export-hw-learnings`) to wire it (#1028 residue 2). Same core field set as
 * the sibling channels (`channel`, `needle_count`, `records`, `hits`,
 * `dry_run`), plus `session_id`/`semantic_session_id` via `sessionAttribution`
 * — matching the `narrative-mirror` channel's shape, since this CLI (like
 * `mirrorNarrative`) always resolves a concrete `repoRoot` to attribute
 * against, unlike the `vault-mirror` CLI's 2-arg `emitEvent` call.
 *
 * `repoRoot` is REQUIRED here rather than left to `emitEvent`'s own
 * cwd-derived default (#941/#1147) — a bare 2-arg call would attribute a run
 * to whatever directory the process happens to sit in rather than to the repo
 * whose `learnings.jsonl` was actually exported.
 *
 * Best-effort: never throws, never alters the export/promote result.
 *
 * @param {{ repoRoot: string, dryRun: boolean }} opts
 * @returns {Promise<void>}
 */
async function emitMaskerTelemetry({ repoRoot, dryRun }) {
  if (typeof repoRoot !== 'string' || repoRoot.length === 0) return;
  try {
    const stats = getExportMaskerStats();
    await emitEvent(
      'orchestrator.secret_masker.applied',
      {
        channel: 'export-hw-learnings',
        needle_count: stats.needleCount,
        records: stats.records,
        hits: stats.hits,
        dry_run: !!dryRun,
        ...sessionAttribution(repoRoot),
      },
      { repoRoot },
    );
  } catch {
    /* Best-effort telemetry — a broken ledger must never fail the export. */
  }
}

/**
 * Scrub a free-form string of PII / host-identifying content.
 * Order matters: author/signoff patterns first (they contain emails), then
 * emails, then paths/IPs/VCS-URLs, then hostnames, then tokens.
 * @param {string} s
 * @returns {string}
 */
export function anonymizeString(s) {
  if (typeof s !== 'string') return s;
  let out = s;
  out = out.replace(GIT_AUTHOR_RE, '<redacted-author>');
  out = out.replace(SIGNED_OFF_RE, '<redacted-signoff>');
  out = out.replace(EMAIL_RE, '<redacted-email>');
  // VCS URLs before generic path handling (they start with https://, not a path root)
  out = out.replace(VCS_URL_RE, '<VCS-URL>');
  for (const re of ABS_PATH_RES) out = out.replace(re, '<redacted-path>');
  out = out.replace(IPV4_RE, '<IP>');
  // Both host rules occupy the SAME slot — after every rule that owns a span a
  // hostname can sit inside (email domain, home directory, VCS URL), before
  // TOKEN_RE. The value rule runs first of the two so it consumes name+suffix
  // whole; see the "WHERE IT RUNS" measurement above for why neither may move
  // to the front of the chain.
  out = redactLocalHostNames(out);
  out = out.replace(HOSTNAME_RE, HOSTNAME_MARKER);
  out = out.replace(TOKEN_RE, '<redacted-token>');
  return out;
}

/**
 * Round to 1 GB bucket (nearest integer).
 */
export function bucketRamGb(gb) {
  if (typeof gb !== 'number' || Number.isNaN(gb)) return null;
  return Math.round(gb);
}

/**
 * Round to 10% bucket.
 */
export function bucketCpuPct(pct) {
  if (typeof pct !== 'number' || Number.isNaN(pct)) return null;
  return Math.round(pct / 10) * 10;
}

/**
 * Anonymize a single learning entry's free-form fields.
 * Projects only public hardware fields. Session IDs are host-correlated,
 * including the detector's serialized OOM samples (#2437).
 * Stamps `anonymized: true` and `anonymization_version` so the result passes
 * the privacy-contract check in `validateLearning` for scope=public entries.
 * @param {object} entry
 * @param {{sources?: object[]}} [options]
 * @returns {object} anonymized entry (safe for public export)
 */
export function anonymizeLearning(entry, { sources = [entry] } = {}) {
  const mask = sessionMask(sources);
  const e = normalizeLearning(entry, EXPORT_READ);
  // A nested object or array would bypass the string masker and be serialized verbatim.
  if (typeof e.subject !== 'string' || typeof e.insight !== 'string' ||
      (e.host_class !== null && typeof e.host_class !== 'string')) {
    throw new TypeError('Hardware export requires text for subject, insight and host class');
  }
  // #1028 residue 2: counted BEFORE the masking calls below, unconditionally —
  // "records handed to the masker choke-point" must not depend on whether this
  // particular entry's insight/evidence happened to contain a needle. Mirrors
  // `_maskedRecords++` in `scripts/lib/vault-mirror/process.mjs`.
  _maskedRecords++;
  // candidateToLearning appends raw samples to the aggregate. OOM samples
  // include the session ID. Keep the aggregate, never the serialized payload.
  const evidence = typeof e.evidence === 'string' ? e.evidence.split(', samples=', 1)[0] : '';
  const out = {
    id: mask(e.id, { identifier: true }),
    type: e.type,
    subject: mask(e.subject),
    confidence: e.confidence,
    created_at: e.created_at,
    expires_at: e.expires_at,
    schema_version: e.schema_version,
    scope: e.scope,
    host_class: mask(e.host_class),
    // #1025: value-mask BEFORE form-anonymize — see the ORDER IS LOAD-BEARING
    // note above `maskSecretValues`. This is the choke-point for BOTH write
    // paths (promoteHwLearnings and exportHwLearnings both route through here);
    // wiring at exportHwLearnings alone would leave the promote path unhardened.
    insight: mask(anonymizeString(maskSecretValues(e.insight))),
    // Keep detector counts intact even when a session is named "3".
    evidence: anonymizeString(maskSecretValues(evidence)).split(/(occurrences=\d+)/)
      .map((part, i) => i % 2 ? part : mask(part)).join(''),
    // Stamp after redaction so callers that write back through validateLearning
    // do not hit the scope=public contract check.
    anonymized: true,
    anonymization_version: CURRENT_ANONYMIZATION_VERSION,
  };
  // Removing the field on a pending entry would bypass the gate for legacy rows.
  if (!hasSufficientSessionEvidence(e)) out.evidence_sessions = [];
  // Round numeric buckets if present in anonymization samples
  if (Array.isArray(e.samples)) {
    out.samples = e.samples.map((s) => ({
      ...(Number.isInteger(s?.exit_code) ? { exit_code: s.exit_code } : {}),
      ...(Number.isInteger(s?.recent_starts_count) ? { recent_starts_count: s.recent_starts_count } : {}),
      ram_free_gb: bucketRamGb(s?.ram_free_gb),
      cpu_load_pct: bucketCpuPct(s?.cpu_load_pct),
    }));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/**
 * Group learnings by host_class, then by signal inside each host.
 * Returns a map keyed on host_class with ordered signal entries.
 */
export function groupByHost(entries) {
  const byHost = new Map();
  for (const e of entries) {
    const host = e.host_class ?? '<unknown>';
    let entry = byHost.get(host);
    if (!entry) {
      entry = { host_class: host, report_count: 0, signals: new Map() };
      byHost.set(host, entry);
    }
    entry.report_count += 1;
    const sig = (e.subject.split('::')[0]) || 'unknown';
    const sigBucket = entry.signals.get(sig) || { signal: sig, items: [] };
    sigBucket.items.push(e);
    entry.signals.set(sig, sigBucket);
  }
  return byHost;
}

/**
 * Render the grouped map as a human-readable markdown document.
 * Deterministic ordering: host_class alphabetical, signals alphabetical within.
 * @param {Map<string, object>} grouped
 * @param {string} generatedAt — ISO 8601 timestamp (caller-provided for determinism in tests)
 * @returns {string} markdown body
 */
export function renderMarkdown(grouped, generatedAt) {
  const lines = [];
  lines.push('# Hardware Pattern Telemetry');
  lines.push('');
  lines.push('> Hardware patterns marked public in the local store.');
  lines.push('> Review free text for identifying details before sharing this report.');
  lines.push('');
  lines.push(`_Generated: ${generatedAt}_`);
  lines.push('');

  const hosts = Array.from(grouped.keys()).sort();
  if (hosts.length === 0) {
    lines.push('_No public hardware-pattern learnings to report._');
    lines.push('');
    return lines.join('\n');
  }

  for (const host of hosts) {
    const h = grouped.get(host);
    lines.push(`## ${host} (${h.report_count} reports)`);
    lines.push('');
    const signals = Array.from(h.signals.keys()).sort();
    for (const sig of signals) {
      const bucket = h.signals.get(sig);
      const occurrences = bucket.items.reduce((n, e) => {
        const m = /occurrences=(\d+)/.exec(e.evidence || '');
        return n + (m ? parseInt(m[1], 10) : 1);
      }, 0);
      lines.push(`- **${sig}** — ${occurrences} occurrences across ${bucket.items.length} report${bucket.items.length === 1 ? '' : 's'}`);
      for (const item of bucket.items) {
        lines.push(`  - ${item.insight}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {
    dryRun: false,
    promote: false,
    // ledger-root: parse default, routed after parsing unless --input is explicit
    input: '.orchestrator/metrics/learnings.jsonl',
    output: undefined, // resolved lazily below (default = vault-dir target)
    generatedAt: new Date().toISOString(),
    // #1028 residue 2: resolved explicitly HERE, at the CLI boundary, so the
    // masker-telemetry emit in promoteHwLearnings/exportHwLearnings gets a
    // real repoRoot — those library functions deliberately never default it
    // themselves (see their opts.repoRoot doc for why).
    repoRoot: findProjectRoot(),
  };
  let inputExplicit = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--promote') out.promote = true;
    else if (a === '--input') { out.input = argv[++i]; inputExplicit = true; }
    else if (a === '--output') out.output = argv[++i];
    else if (a === '--generated-at') out.generatedAt = argv[++i];
    else if (a === '--help' || a === '-h') {
      process.stdout.write(
        'Usage: export-hw-learnings.mjs [--dry-run] [--promote] [--input FILE] [--output FILE]\n' +
        '\n' +
        '  (no flags)       Render already-public hardware-pattern entries to markdown.\n' +
        '  --promote        Review private notes first. Save eligible, redacted copies as\n' +
        '                   public entries in the local store after a backup, then render.\n' +
        '  --dry-run        Print already-public entries only. With --promote, also count\n' +
        '                   eligible copies. The store and report file stay unchanged.\n' +
        '                   Local telemetry may still record masking statistics.\n' +
        '  --input FILE     Read this learnings file instead of the default store.\n' +
        '  --output FILE    Override the default write target. Default: resolved from\n' +
        '                   vault-integration.vault-dir (see script header doc).\n' +
        '\n' +
        'Exit codes: 0 success, 1 export failed (incl. --promote without --dry-run on a\n' +
        '            host whose learnings-store role is inbox or invalid, #1516:\n' +
        '            nothing written),\n' +
        '            2 unknown argument.\n'
      );
      process.exit(0);
    } else {
      process.stderr.write(`unknown arg: ${a}\n`);
      process.exit(2);
    }
  }
  if (!out.output && !out.dryRun) {
    const resolved = resolveDefaultOutput();
    if (!resolved) {
      process.stderr.write(
        'export-hw-learnings: could not resolve vault-integration.vault-dir for the default ' +
        '--output path (no CLAUDE.md/AGENTS.md found, vault-integration.enabled is not true, ' +
        'or vault-dir is unset). ' +
        'Pass --output <path> explicitly.\n'
      );
      process.exit(1);
    }
    out.output = resolved;
  }
  // #1722: the DEFAULT input routes through the ledger resolver (main checkout
  // when cwd is a linked worktree that gitignores it); outside one the relative
  // default is kept verbatim. An explicit --input stays as given.
  if (!inputExplicit) {
    const routed = resolveLedgerPath(out.input, process.cwd());
    if (routed !== path.resolve(out.input)) out.input = routed;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Promotion pipeline (Part C)
// ---------------------------------------------------------------------------

/**
 * Promote scope=private hardware-pattern entries to scope=public after
 * anonymization. Creates a twin public entry; the original private entry is
 * preserved. Backs up the JSONL before writing.
 *
 * @param {object} opts
 * @param {string} opts.input — path to learnings.jsonl
 * @param {boolean} opts.dryRun — if true, do not write any files
 * @param {string} [opts.repoRoot] — repo whose ledger the masker-telemetry
 *   event (#1028 residue 2) is pinned to. EXPLICIT ONLY — never defaulted to
 *   `findProjectRoot()`/cwd inside this library function (#941/#1147: a
 *   silent cwd-derived default is exactly what let earlier callers, including
 *   plain test invocations, write into whichever repo the process happened to
 *   sit in). The CLI entrypoint below resolves and passes it explicitly;
 *   library callers that omit it simply get no masker-telemetry emit — see
 *   `emitMaskerTelemetry`'s own repoRoot guard.
 * @returns {Promise<{promoted: number, skipped: number, flags: string[]}>}
 */
export async function promoteHwLearnings(opts) {
  // The read → rewrite below runs under the store lock (#1447 point 8): an
  // append landing between them would vanish in the rename. A dry run writes
  // nothing and takes no lock. A lock not acquired throws LearningsLockError
  // (nothing written), which the CLI reports as `export failed: …`, exit 1.
  if (opts.dryRun) return promoteHwLearningsUnlocked(opts);
  // #1516 fail-closed: an invalid store role throws LearningsStoreRoleError
  // (CLI: `export failed: …`, exit 1) before anything is read, locked or emitted.
  assertStoreRoleUsable(opts.input);
  // #1516: on an inbox-role host the live store is never rewritten, and a
  // promoted twin keeps its private original's id, so the inbox rewrite would
  // drop it silently. Refuse before anything is read, locked or emitted.
  if (isCanonicalStore(opts.input) && resolveStoreRole({ storePath: opts.input }).role === 'inbox') {
    throw new Error(
      'store-role inbox: --promote rewrites learnings.jsonl, which this host never does — run it on the writer host'
    );
  }
  return withLearningsLock(opts.input, () => promoteHwLearningsUnlocked(opts));
}

/**
 * Body of {@link promoteHwLearnings}; the caller holds the store lock or runs
 * a dry run.
 *
 * @param {Parameters<typeof promoteHwLearnings>[0]} opts
 * @returns {Promise<{promoted: number, skipped: number, flags: string[]}>}
 */
async function promoteHwLearningsUnlocked(opts) {
  const repoRoot = opts.repoRoot;
  const { entries, malformed } = await readLearnings(opts.input, EXPORT_READ);

  // readLearnings already normalized these rows with private diagnostics.
  const hardware = filterByType(entries, 'hardware-pattern');
  const privateRows = hardware.filter((row) => row.scope === 'private');
  const hwPrivate = privateRows.filter(hasSufficientSessionEvidence);
  const hwPublicExisting = hardware.filter((row) => row.scope === 'public');

  const flags = [];
  const pending = privateRows.length - hwPrivate.length;
  if (pending) flags.push(`${pending} private hardware pattern(s) lack sufficient session evidence`);
  if (malformed.length > 0) {
    // Not promoted, and kept verbatim by the rewrite below (rewriteLearnings
    // re-reads them under the lock — #1489); a WARN, not a loss.
    flags.push(`${malformed.length} malformed line(s) in learnings.jsonl were not read (kept verbatim)`);
  }

  if (hwPrivate.length === 0) {
    // #1028 residue 2: emitted here too — a run that anonymizes 0 entries
    // still ran, and `getExportMaskerStats()` force-builds the masker so
    // `needle_count` is real even though `_maskedRecords` stays 0.
    await emitMaskerTelemetry({ repoRoot, dryRun: !!opts.dryRun });
    return { promoted: 0, skipped: hwPublicExisting.length, flags };
  }

  // Build promoted entries: anonymize + flip scope to public.
  // Validate EACH entry through validateLearning before any write — a contract
  // violation is a fatal error; we do not partial-write.
  // A public twin shares its private original's id. Compare the whole id
  // group before choosing a candidate, even across scopes and input order.
  const groups = Map.groupBy(entries, (row) => row.id);
  const promotedEntries = [];
  let conflicts = 0;
  for (const e of hwPrivate) {
    const group = groups.get(e.id);
    if (!group) continue;
    groups.delete(e.id);
    if (typeof e.id !== 'string' || !e.id.trim()) {
      conflicts++;
      continue;
    }
    const others = group.filter((row) => !isDeepStrictEqual(row, e));
    const anon = anonymizeLearning(e);
    // Re-keying breaks retry detection. Refuse an id that itself quotes
    // private evidence rather than persisting the label on a public row.
    if (anon.id !== e.id) {
      conflicts++;
      continue;
    }
    const candidate = {
      ...anon,
      // anonymizeLearning strips source_session (host-correlated), but
      // validateLearning requires it as a legacy field. Restore a redacted
      // placeholder so the validator accepts the promoted entry.
      source_session: '<redacted>',
      scope: 'public',
      anonymized: true,
      anonymization_version: CURRENT_ANONYMIZATION_VERSION,
    };
    if (others.length) {
      // Only a single matching public copy is an ordinary retry. Never
      // overwrite an older version or choose between conflicting originals.
      // A v2 twin differing only in version needs no migration or warning.
      const expected = others[0].anonymization_version === 2 ? { ...candidate, anonymization_version: 2 } : candidate;
      if (others.length !== 1 || !isDeepStrictEqual(others[0], expected)) conflicts++;
      continue;
    }
    if (!candidate.host_class) {
      throw new Error(
        'Cannot promote learning: host_class is not set (required for scope=public). ' +
        'Set host_class on the private entry before promoting.'
      );
    }
    // validateLearning throws ValidationError on any contract violation.
    // We let it propagate — no partial writes.
    validateLearning(candidate);
    promotedEntries.push(candidate);
  }

  if (conflicts) flags.push(`${conflicts} hardware pattern group(s) skipped due to missing or conflicting ids`);

  if (!opts.dryRun && promotedEntries.length) {
    // Never migrate older public copies as a side effect of adding a new twin.
    // The `.bak-<ISO>` backup (keep 3) is created inside rewriteLearnings (#721);
    // the script-level dryRun gate above is what suppresses it on a dry run.
    const allEntries = [...entries, ...promotedEntries];
    await rewriteLearnings(opts.input, allEntries, { preserveExisting: true, ...EXPORT_READ });
  }

  // #1028 residue 2: one masker-telemetry record per promote run.
  await emitMaskerTelemetry({ repoRoot, dryRun: !!opts.dryRun });

  return { promoted: promotedEntries.length, skipped: hwPublicExisting.length, flags };
}

/**
 * @param {object} opts
 * @param {string} opts.input — path to learnings.jsonl
 * @param {string} opts.output — write target
 * @param {boolean} opts.dryRun — if true, do not write any files
 * @param {string} opts.generatedAt — ISO timestamp for the rendered doc
 * @param {string} [opts.repoRoot] — see `promoteHwLearnings` opts.repoRoot doc.
 * @returns {Promise<{markdown: string, count: number, flags?: string[]}>}
 */
export async function exportHwLearnings(opts) {
  const repoRoot = opts.repoRoot;
  const { entries } = await readLearnings(opts.input, EXPORT_READ);
  const hardware = filterByType(entries, 'hardware-pattern');
  const sources = Map.groupBy(hardware, (row) => row.id);
  // A repeated public id can predate the retry guard. Count identical
  // copies once, and never pick a winner among conflicting versions.
  const hwPublic = [];
  let conflicts = 0;
  const byId = Map.groupBy(hardware.filter((row) => row.scope === 'public'), (row) => row.id);
  for (const [first, ...others] of byId.values()) {
    if (others.some((row) => !isDeepStrictEqual(row, first))) conflicts++;
    else if (hasSufficientSessionEvidence(first)) hwPublic.push(first);
  }
  const anonymized = hwPublic.map((e) => anonymizeLearning(e, {
    sources: e.id ? sources.get(e.id) : [e],
  }));
  const grouped = groupByHost(anonymized);
  const md = renderMarkdown(grouped, opts.generatedAt);
  if (!opts.dryRun) {
    await mkdir(path.dirname(opts.output), { recursive: true });
    await writeFile(opts.output, md, 'utf8');
  }
  // #1028 residue 2: one masker-telemetry record per export run, whether or
  // not any hardware-pattern entry was actually public (`hwPublic.length`
  // can legitimately be 0 — `getExportMaskerStats()` still force-builds the
  // masker so `needle_count` is a real measured value).
  await emitMaskerTelemetry({ repoRoot, dryRun: !!opts.dryRun });
  return {
    markdown: md, count: hwPublic.length,
    ...(conflicts ? { flags: [`${conflicts} conflicting public hardware group(s) omitted`] } : {}),
  };
}

// Run as CLI when invoked directly
const isMain =isMainModule(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));

  let saved = 0;
  const run = async () => {
    const promotion = opts.promote ? await promoteHwLearnings(opts) : null;
    if (promotion && !opts.dryRun) saved = promotion.promoted;
    const { markdown, count, flags: reportFlags = [] } = await exportHwLearnings(opts);
    for (const flag of reportFlags) process.stderr.write(`warning: ${flag}\n`);
    if (promotion) {
      const { promoted, skipped, flags } = promotion;
      process.stdout.write(opts.dryRun
        ? `[dry-run] ${promoted} eligible for promotion. Report shows already public entries only.\n`
        : `Promotion complete: ${promoted} promoted, ${skipped} already public (skipped).\n`
      );
      for (const f of flags) process.stdout.write(`  warning: ${f}\n`);
    }
    if (opts.dryRun) process.stdout.write(markdown);
    else process.stdout.write(`Wrote ${count} hardware-pattern learnings to ${opts.output}\n`);
  };

  run().catch((err) => {
    // The message can carry absolute store/output paths — never print the home dir.
    if (saved) process.stderr.write(`${saved} promotion(s) already saved. Retry the report without --promote.\n`);
    const message = err instanceof ValidationError ? 'Invalid learning. Check the local store.' : String(err?.message ?? err);
    process.stderr.write(`export failed: ${redactHomeDir(message)}\n`);
    process.exit(1);
  });
}
