#!/usr/bin/env node
/**
 * pre-bash-destructive-guard.mjs — PreToolUse hook: blocks destructive Bash commands
 * at the MAIN SESSION level.
 *
 * Motivation: on 2026-04-19 the main session ran `git reset --hard HEAD~1` and
 * destroyed concurrent WIP. The rule (.claude/rules/parallel-sessions.md, PSA-003)
 * existed but had no executable guard. This hook is that guard.
 *
 * Part of issue #155 (deliverable 2). Node 20+, ESM, no bash-isms.
 *
 * Decision flow:
 *   G1 tool filter — Bash, Monitor and PowerShell are gated
 *   G2 command present + string
 *   G3 `allow-destructive-ops: true` in Session Config is IGNORED (#2089):
 *      one stderr warning, the guard keeps judging. The instruction file is
 *      agent-writable, so it may not disarm the guard; the operator relaxes it
 *      through the hook profile env (hooks/_lib/profile-gate.mjs).
 *   G4 policy load: .orchestrator/policy/blocked-commands.json
 *      #972 floor/overlay merge (scripts/lib/blocked-commands-policy.mjs):
 *      pluginRoot policy = floor, cwd/projectDir policy = overlay (add or
 *      escalate only). Overlay failures fail-to-floor; only "no usable policy
 *      anywhere" keeps the historical fail-open (exit 0 + warn), except for a
 *      here-doc left open by its substitution, denied before G4 (#2249).
 *   G5 rule evaluation per rule in policy.rules
 *      severity:"block" → deny envelope on stdout via emitDeny, exit 0 (#906)
 *      severity:"warn"  → emit warning, exit 0 (allow)
 *      severity is the policy's, softened by effectiveSeverity() of the
 *      hook profile (#1881: worktree-remove-unsafe warns unless strict;
 *      #2090: under `relaxed` a case measured `recoverable` warns — see
 *      redirectCaseClass / resetHardCaseClass)
 *      Special cases:
 *        git-stash-any: only warn when stash is non-empty, and never on
 *          stash list/show/pop/apply/branch
 *        rm-rf-destructive: path exception for .orchestrator/tmp, node_modules
 *          and <state-dir>/filescopes
 *        rule.type === 'redirect-truncate' (#983): decided by redirect TARGET
 *          via redirectRuleMatches (target-denylist globs), NEVER by the
 *          generic pattern path — its `pattern: ">"` would FP-match nearly
 *          every redirect. Unresolved targets (variable/substitution) warn
 *          on stderr (fail-visible) and never block.
 *        rule.type === 'path-delete' (#1401): decided by the DELETE/RENAME
 *          operand via firstDeniedDeleteTarget (same target-denylist globs,
 *          same compiler), likewise shadowing the generic pattern path. The
 *          redirect class answers "what does this command WRITE"; nothing
 *          answered "what does it REMOVE", so `rm -f <ledger>` was allowed
 *          while `> <ledger>` was denied — 53,896 lines of telemetry lost.
 *        rule.type === 'worktree-remove-unsafe' (#1789): decided per
 *          `git worktree remove` by its force flag and the ignored files
 *          under its target (findWorktreeRemoves, judgeWorktreeRemoval).
 *        rule.type === 'hooks-path-missing' (#1732): decided by the directory
 *          of each `git commit`/`git push` (findHookedGitCalls) and the repo's
 *          relative core.hooksPath (missingWorktreeHooks) — a linked worktree
 *          without the generated hooks dir runs no hook at all, silently.
 *        rule.type in GIT_CALL_RULES (#2414): decided per git call by its argv —
 *          a `git stash` that names no path over uncommitted changes
 *          (wholeTreeStash), whole-tree staging (wholeTreeStaging), skipped
 *          hooks (skippedHooks).
 *   G6 no match → exit 0
 *
 * Telemetry (Epic #803 process-safety dimension): best-effort
 * `orchestrator.destructive_guard.blocked` / `orchestrator.destructive_guard.warned`
 * events are appended to events.jsonl on the block/warn paths. Payload never
 * includes the raw command — only a keyed, host-local `command_hash`
 * (`hmac:` + 16 hex of HMAC-SHA256 under the host key, or `v0-hmac:` with a
 * per-process key when none is readable) from `hooks/_lib/command-hash.mjs`
 * (#1880; unsalted sha256 before), plus `case` (`<rule id>` or
 * `<rule id>/<case>`) and `target_class` (closed enum, see TARGET_CLASSES —
 * #2090: lets a later audit tell a useful block from friction without
 * storing command text or paths). Emission
 * is wrapped in try/catch and happens BEFORE the block/warn outcome is
 * finalized; a telemetry failure never changes the guard's decision.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { hashCommand as sharedHashCommand } from './_lib/command-hash.mjs';
import { pathToFileURL } from 'node:url';

import { shouldRunHook, effectiveSeverity, resolveHookProfile } from './_lib/profile-gate.mjs';
import { isMainModule } from '../scripts/lib/is-main-module.mjs';
import { promisify } from 'node:util';
import { execFile, execFileSync as nativeExecFileSync, spawn } from '../scripts/lib/native-command.mjs';
import { hookProgram } from '../scripts/lib/program-lookup.mjs';

// #1826 — stdout ceiling for every git read in this hook. Node's default 1 MiB
// made a CLEAN worktree with node_modules "not measurable": its
// `git status --ignored=traditional -uall` emits 1.3–6.1 MB (13,200 / 16,004 /
// 50,621 ignored entries, measured 2026-10-26), ENOBUFS → catch → deny.
// 64 MiB matches hooks/post-tool-batch-wave-signal.mjs. NAMED CEILING (BV-004):
// a status above 64 MiB still throws and stays fail-closed (denied as not
// measurable); revisit if an approved removal is denied for that reason.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

// ---------------------------------------------------------------------------
// #992 — late-bound repo dependencies
//
// These used to be STATIC imports. A SyntaxError in any of them failed at ESM
// LINK time, before the first statement here ran: node exited 1 with 0 bytes on
// stdout, and the `main().catch(...)` handler at the bottom of this file was
// structurally unreachable. Under the exit-0 PreToolUse protocol (#906) that
// crash is, on the only decision-bearing channel, INDISTINGUISHABLE from an
// explicit `emitAllow()` — the guard failed open and silently.
//
// Binding them late (dynamic `import()` inside `bootstrap()`, below) turns that
// link-time crash into a catchable runtime error, which is what makes the
// banner + HEAD-fallback in `_lib/guard-source-loader.mjs` reachable at all.
// The command-blocker half is held as a NAMESPACE object (`blocker.*`) rather
// than six destructured bindings — see the `blocker` docblock below for why
// that single change removes the shape-check drift that made a 4-of-6-missing
// HEAD copy read as "still armed".
//
// `profile-gate.mjs` stays static on purpose — it has no static repo imports
// (only `node:` builtins; owner.yaml is required lazily inside a try) and gates
// whether this hook runs at all.
// ---------------------------------------------------------------------------
/** @type {typeof import('../scripts/lib/io.mjs').readStdin} */ let readStdin;
/** @type {typeof import('../scripts/lib/io.mjs').isShellCommandTool} */ let isShellCommandTool;
/** @type {typeof import('../scripts/lib/io.mjs').emitAllow} */ let emitAllow;
/** @type {typeof import('../scripts/lib/io.mjs').emitDeny} */ let emitDeny;
/** @type {typeof import('../scripts/lib/io.mjs').emitWarn} */ let emitWarn;
let resolveProjectDir;
let resolvePluginRoot;
/**
 * The whole `command-blocker.mjs` namespace (W4 B6: one direct import path, not
 * via the hardening.mjs barrel, which does not re-export the #982/#983
 * primitives).
 *
 * Held as ONE object rather than destructured into six bindings on purpose: the
 * required-export list then exists in exactly one place — the `requires` array
 * on the `blocker` spec passed to `armGuard` (#993), which validates both the
 * working-tree and the HEAD copy against it. The previous split (six names
 * destructured here, two of them checked in the loader) is what let a HEAD copy
 * missing four exports banner "DEGRADED — still armed" and then fail open on
 * every command.
 *
 * @type {Record<string, Function>|null}
 */
let blocker = null;
let readConfigFile;
let loadEffectivePolicy;
let isSessionConfigHeading;
let preprocessBlockLinesNoDash;
let findUnterminatedComment;
let emitEvent;

/**
 * Labels of guard modules that loaded from HEAD rather than the working tree
 * (#993/#995). Populated by `bootstrap()` from `armGuard`'s return; read by
 * `main()`, which pushes a visible-channel DEGRADED notice when it is non-empty —
 * the stderr degradation banner alone is invisible under the exit-0 protocol.
 *
 * @type {string[]}
 */
let degradedLabels = [];

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');

/** This hook's name — threaded into both guard banners (#993: no hard-wired literal). */
const HOOK_NAME = 'pre-bash-destructive-guard';

/**
 * The two consequence blocks, spliced VERBATIM into the DEGRADED and GUARD
 * INACTIVE banners (#993). Byte-identical to the pre-#993 inline banner text so
 * the #992 banner-visibility tests stay green.
 */
const GUARD_CONSEQUENCE = {
  degraded: [
    '    Consequence: destructive-command enforcement IS still armed, but it is evaluating the',
    '    COMMITTED (HEAD) command lexer — any uncommitted change to that file is NOT in effect.',
  ],
  inactive: [
    '    Consequence: destructive Bash commands (git reset --hard, rm -rf, git push --force,',
    '    git stash, redirect-truncate of protected artefacts) are NOT being blocked. This is a',
    '    BROKEN GUARD, not a policy decision — do not route around it, repair it.',
  ],
};

/**
 * Project dir for banner keying, resolved WITHOUT `platform.mjs` — that module
 * is one of the ones that may have failed to load.
 *
 * @returns {string}
 */
function bannerProjectDir() {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

/**
 * Bind every repo dependency. Throws on any load failure; the caller banners.
 *
 * Order matters only for cost: the cheap plain imports run first, so a broken
 * `io.mjs` never pays for a pointless `git show` on `command-blocker.mjs`.
 *
 * @returns {Promise<void>}
 */
async function bootstrap() {
  const lib = (...seg) => pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', ...seg)).href;

  const { armGuard } = await import('./_lib/guard-source-loader.mjs');
  // #993: one generic loader for every repo dependency. Only `blocker` opts into
  // the `git show HEAD:` fallback (dependency-free, so data:-URL loadable) and
  // carries the COMPLETE required-export set — validated on the working-tree AND
  // the HEAD copy, so a partial namespace banners GUARD INACTIVE rather than
  // arming a guard that fails open per command. A load failure of any entry
  // throws; the caller banners GUARD INACTIVE.
  const { modules, degraded } = await armGuard(
    {
      io: { specifier: lib('io.mjs') },
      platform: { specifier: lib('platform.mjs') },
      config: { specifier: lib('config.mjs') },
      blockedCommandsPolicy: { specifier: lib('blocked-commands-policy.mjs') },
      sectionExtractor: { specifier: lib('config', 'section-extractor.mjs') },
      blockPreprocess: { specifier: lib('config', 'block-preprocess.mjs') },
      events: { specifier: lib('events.mjs') },
      blocker: {
        specifier: lib('command-blocker.mjs'),
        headFallback: true,
        requires: [
          'tokenizeCommand',
          'commandMatchesBlocked',
          'extractRedirectTargets',
          'redirectRuleMatches',
          'redirectSpanEnd',
          'resolveSegmentVerb',
          'splitChainSegments',
          'extractDeleteTargets',
          'firstDeniedDeleteTarget',
          'shellCommandString',
          'suCommandStrings',
          'argvWordsWithoutRedirects',
          'readPathReset',
          'readForcedDiscard',
          'pipedShellData',
          'programName',
          'gitShellAliasRun',
          'expandBraces',
          'unreadBraceWord',
          'gitInlineAliasWords',
          'gitEnvAliasUnfollowed',
          'oversizedCommand',
          'neutralizeQuotedJq',
          'literalSubstitutionReadings',
          'takesNextWord',
        ],
      },
    },
    {
      hookName: HOOK_NAME,
      repoRoot: PLUGIN_ROOT,
      projectDir: bannerProjectDir(),
      consequence: GUARD_CONSEQUENCE,
    }
  );

  ({ readStdin, emitAllow, emitDeny, emitWarn, isShellCommandTool } = modules.io);
  ({ resolveProjectDir, resolvePluginRoot } = modules.platform);
  ({ readConfigFile } = modules.config);
  ({ loadEffectivePolicy } = modules.blockedCommandsPolicy);
  ({ isSessionConfigHeading } = modules.sectionExtractor);
  ({ findUnterminatedComment, preprocessBlockLinesNoDash } = modules.blockPreprocess);
  ({ emitEvent } = modules.events);
  blocker = modules.blocker;
  degradedLabels = degraded;
}

/**
 * Flush the aggregated allow-with-notice channel (#995).
 *
 * Warnings raised during rule evaluation accumulate in `notices` and are emitted
 * ONCE, here, on the VISIBLE stdout channel via `emitWarn` (allow-with-notice) —
 * else a plain `emitAllow`. Both exit 0 and never return, so this is always the
 * last statement on an allow path.
 *
 * Why aggregate instead of `emitWarn`-ing inline at each warn site: `emitWarn`
 * is `@returns never`, so an inline call mid-loop would exit BEFORE a later
 * `block` rule was evaluated — flipping a would-be DENY into an ALLOW-with-notice
 * (measured: `bash <33×-c>` overshoots the recursion cap, and a command that
 * both trips the cap AND carries `rm -rf src/` would wave the delete through).
 * A block, when it fires, exits via `emitDeny` and these notices are simply
 * dropped: DENY wins, and the stderr copies of each notice remain for CI/debug.
 *
 * @param {string[]} notices
 * @returns {never}
 */
function flushNotices(notices) {
  return notices.length > 0 ? emitWarn(notices.join('\n')) : emitAllow();
}

// Module-level per-path policy cache (issue #250, extended for the #972
// floor/overlay merge: one Map entry per policy path instead of a single-path
// triple, so floor and overlay invalidate independently on mtime advance).
// Safe because each hook invocation runs as an isolated Node subprocess —
// state is fresh per process, never shared across calls.
const _policyCache = new Map();

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Keyed telemetry mark of the command (`hmac:<16 hex>`, see
 * hooks/_lib/command-hash.mjs). Never emit the raw command into telemetry (privacy).
 *
 * @param {string} command
 * @returns {string}
 */
function hashCommand(command) {
  // Keyed host-local HMAC since #1880 (was unsalted sha256) — see hooks/_lib/command-hash.mjs.
  return sharedHashCommand(command);
}

/**
 * Resolve a session id for event payloads. Precedence mirrors
 * loop-guard.mjs resolveSessionKey(): session_id → parent_session_id →
 * null (field omitted from the payload when unavailable).
 *
 * @param {object|null} input
 * @returns {string|null}
 */
function resolveSessionId(input) {
  if (input) {
    if (typeof input.session_id === 'string' && input.session_id.length > 0) {
      return input.session_id;
    }
    if (typeof input.parent_session_id === 'string' && input.parent_session_id.length > 0) {
      return input.parent_session_id;
    }
  }
  return null;
}

/**
 * Block a command: emit the PreToolUse deny envelope via emitDeny (exit 0).
 *
 * Until #906 this used a raw `process.exit(2)` plus its own stdout write,
 * justified by a claim that the multi-line message "required by the spec"
 * could not go through emitDeny. That claim was false in both halves:
 *   - Claude Code DISCARDS stdout on exit 2 and reads stderr instead — and
 *     this function wrote nothing to stderr, so the operator saw only
 *     `hook error: … No stderr output`, i.e. what looks like a crash. This
 *     was the single worst instance of that symptom in the repo.
 *   - emitDeny preserves multi-line reasons verbatim: JSON.stringify escapes
 *     the newlines, so the exact 4-line reason below round-trips unchanged
 *     inside `permissionDecisionReason` on ONE stdout line (verified against
 *     this very reason string). The operator additionally gets the first line
 *     as the `systemMessage` headline.
 *
 * Emits a best-effort `orchestrator.destructive_guard.blocked` telemetry
 * event BEFORE denying. Emission failure (e.g. unwritable events.jsonl path)
 * must NEVER change the block outcome — the guard's block-decision is
 * strictly independent of telemetry success. emitDeny never returns, so it
 * MUST stay the last statement here.
 *
 * @param {{ caseId?: string, targetClass?: string, ruleClass?: string }} [meta] — #2090
 *   measurement fields; a missing or unknown value falls back to the rule id /
 *   `unknown` / `irreversible`. `ruleClass` also picks the Relax sentence.
 * @returns {Promise<never>}
 */
async function blockCommand(pattern, ruleId, rationale, command, sessionId, meta = {}) {
  const reason = [
    `Destructive command blocked: '${pattern}' (rule: ${ruleId})`,
    `Reason: ${rationale}`,
    `Relax: ${relaxSentence(meta?.ruleClass === 'recoverable')}`,
    `See: issue #155, .claude/rules/parallel-sessions.md (PSA-003)`,
  ].join('\n');

  try {
    await emitEvent('orchestrator.destructive_guard.blocked', {
      ...(sessionId ? { session_id: sessionId } : {}),
      rule: ruleId,
      ...measurementFields(ruleId, meta),
      command_hash: hashCommand(command),
    });
  } catch {
    // Best-effort — telemetry must never block or alter the guard decision.
  }

  // A label of a target the guard could not measure says so; a softened rule that
  // blocks because its own reads ran out does not, and is not counted. A measured hit
  // after a git read the deadline cut short is no time block.
  if (hookRead.deadlineHit && pattern.includes('not measurable')) recordDeadlineBlock();

  // Structured deny for the Claude Code PreToolUse hook protocol. Never returns.
  emitDeny(reason);
}

/** Shared with hooks/dispatch.mjs, which may run this hook: one event per blocked call. */
const TIMEOUT_RECORDED = Symbol.for('session-orchestrator.timeout-recorded');

/** The session of this call, for recordDeadlineBlock(); set by main(). */
let callSessionId = null;

/**
 * Record in the events ledger that this call is blocked because the hook
 * deadline passed (#2586); a `blocked` event of the rule stays beside it.
 *
 * Call it right before the deny. It only registers an exit listener, so the
 * answer is on stdout before anything else happens, also under
 * hooks/dispatch.mjs. A detached process then does the writing: a hanging write
 * in this process would keep it from ending. The payload never holds the
 * command or a path. The event stays on this host, hence no webhook secret for
 * the child.
 */
function recordDeadlineBlock() {
  if (process[TIMEOUT_RECORDED]) return;
  process[TIMEOUT_RECORDED] = true;
  const payload = {
    ...(callSessionId ? { session_id: callSessionId } : {}),
    cause: 'guard-deadline',
    checks: [HOOK_NAME],
    elapsed_ms: Math.round(process.uptime() * 1000),
  };
  process.once('exit', () => {
    try {
      spawn(process.execPath, [
        path.join(PLUGIN_ROOT, 'scripts', 'emit-event.mjs'),
        '--type', 'orchestrator.hook.timeout_blocked', '--payload', JSON.stringify(payload),
      ], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, CLANK_EVENT_SECRET: '' } }).unref();
    } catch {
      // Best effort: the answer is already out.
    }
  });
}

/**
 * #2089/#2090 — the operator-side ways to relax this guard. The mild one first:
 * the `relaxed` hook profile (host-local owner.yaml `hooks.profile`, or the
 * env), which turns only recoverable cases into warnings. The deny reason
 * names only the profile; the full off switch appears only in the
 * operator-facing stderr warning below (#1958). Both are read outside the
 * agent-writable instruction file (hooks/_lib/profile-gate.mjs).
 */
const RELAXED_PROFILE_HOW =
  'the operator can choose the hook profile `relaxed` (`hooks.profile: relaxed` in the host-local owner.yaml, or SO_HOOK_PROFILE=relaxed)';
const GUARD_OFF_SWITCH = 'SO_DISABLED_HOOKS=pre-bash-destructive-guard switches this guard off entirely.';

/**
 * The Relax line of a deny reason: whether `relaxed` would let THIS command
 * through, decided by the case's class (#2090).
 *
 * The deny reason goes to the model, so it names only the operator's profile
 * choice and not the full off switch (#1958). In the EDIH rehearsal of
 * 2026-11-24 (#2267 note_369693) a model had this line in four deny reasons,
 * then read the guard source and tried the off switch (refused); where it took
 * the name from is not recorded. The off switch stays in the operator-facing
 * stderr warning below and in SECURITY.md / docs/session-config-reference.md.
 *
 * @param {boolean} recoverable
 * @returns {string}
 */
function relaxSentence(recoverable) {
  return recoverable
    ? `${RELAXED_PROFILE_HOW}, which would let this command run with a warning because git can bring the data back.`
    : `${RELAXED_PROFILE_HOW}, but it would still block this command because git cannot bring the data back.`;
}

/** #2089 — the Session Config key that used to disarm the guard and now only warns. */
const IGNORED_KEY_WARNING =
  '⚠ pre-bash-destructive-guard: `allow-destructive-ops: true` in the Session Config of the ' +
  'instruction file (CLAUDE.md / AGENTS.md) is ignored — an agent-writable file may not disarm ' +
  `this guard, so it keeps judging. Instead, ${RELAXED_PROFILE_HOW}; ${GUARD_OFF_SWITCH}\n`;

/** #2090 — the closed set of `target_class` values on the guard events. */
const TARGET_CLASSES = new Set(['temp', 'own-worktree', 'protected-file', 'outside-repo', 'unknown']);

/** #2090 — the closed set of `rule_class` values on the guard events. */
const RULE_CLASS_VALUES = new Set(['irreversible', 'recoverable']);

/** True when absolute `child` is `parent` or lies beneath it (lexical). */
function isWithin(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * #2090 — classify what a command aimed at, lexically: no realpath, no
 * filesystem walk, no spawn. `.orchestrator/tmp` and the repo are checked
 * before the temp roots, so a checkout that itself lives under $TMPDIR still
 * reads as `own-worktree`. Never throws: anything unreadable is `unknown`.
 *
 * @param {unknown} target — the operand as the matcher saw it
 * @param {{ projectDir?: string, dir?: string }} [ctx]
 * @returns {'temp'|'own-worktree'|'outside-repo'|'unknown'}
 */
function classifyTarget(target, { projectDir, dir } = {}) {
  try {
    if (typeof target !== 'string' || target.length === 0 || /[$`]/.test(target)) return 'unknown';
    let text = target;
    if (text === '~' || text.startsWith('~/')) text = path.join(os.homedir(), text.slice(1));
    else if (text.startsWith('~')) return 'unknown';
    const root = typeof projectDir === 'string' && path.isAbsolute(projectDir) ? path.resolve(projectDir) : null;
    const base = typeof dir === 'string' && path.isAbsolute(dir) ? dir : root;
    if (!path.isAbsolute(text) && base === null) return 'unknown';
    const abs = path.resolve(base ?? path.sep, text);
    // The shell's cwd is canonical (/private/var/… on macOS) while the project
    // dir may come from env un-canonicalised: one realpath of the ROOT only.
    const roots = [];
    if (root !== null) {
      roots.push(root);
      try { const real = fs.realpathSync(root); if (real !== root) roots.push(real); } catch { /* lexical root only */ }
    }
    if (roots.some((r) => isWithin(abs, path.join(r, '.orchestrator', 'tmp')))) return 'temp';
    if (roots.some((r) => isWithin(abs, r))) return 'own-worktree';
    const temps = [os.tmpdir(), process.env.TMPDIR, '/tmp', '/private/tmp', '/var/tmp'];
    if (temps.some((t) => typeof t === 'string' && path.isAbsolute(t) && isWithin(abs, path.resolve(t)))) return 'temp';
    return 'outside-repo';
  } catch {
    return 'unknown';
  }
}

/**
 * #2090 — the `case`, `target_class` and `rule_class` event fields. `rule_class`
 * is the class the verdict was decided with (per case where the guard measured
 * one). Never throws.
 *
 * @param {string} ruleId
 * @param {{ caseId?: string, targetClass?: string, ruleClass?: string }} [meta]
 * @returns {{ case: string, target_class: string, rule_class: string }}
 */
function measurementFields(ruleId, meta = {}) {
  const caseId = typeof meta?.caseId === 'string' && meta.caseId.length > 0 ? meta.caseId : String(ruleId);
  const targetClass = TARGET_CLASSES.has(meta?.targetClass) ? meta.targetClass : 'unknown';
  const ruleClass = RULE_CLASS_VALUES.has(meta?.ruleClass) ? meta.ruleClass : 'irreversible';
  return { case: caseId, target_class: targetClass, rule_class: ruleClass };
}

// ---------------------------------------------------------------------------
// #2090 — per-case class on the would-block path
//
// The policy has one class per rule; a rule like redirect-truncate-protected
// covers both a tracked clean file (git restores it) and a gitignored ledger
// (nothing does). These readers decide the class of the CASE at hand, only
// after a rule already matched as `block`, so an allowed command pays nothing.
// Every doubt — an unreadable word, a cwd change, a failing or slow git — is
// `irreversible`: the class can only ever make the verdict stricter than
// `recoverable`, and under `standard` / `strict` effectiveSeverity() ignores it.
// ---------------------------------------------------------------------------

/** Per-call cap of the case-class git reads (ms); the hook deadline caps it further. */
const CASE_CLASS_GIT_TIMEOUT_MS = 1500;


/**
 * #2090 fix pass 3 — the SHAPE ALLOWLIST both case readers start with.
 *
 * Two review rounds made the earlier readers say `recoverable` for lines that
 * really lose data, purely by spelling (a `cd` hidden in a payload, `git -c
 * core.fsmonitor=…` as an "inert" statement, `git diff --output=…`). Proving
 * recoverability on arbitrary shell text keeps losing, so it is inverted: a
 * case can be `recoverable` only when the WHOLE line is one plain statement
 * the guard reads completely; every other line is `irreversible`, exactly the
 * `standard` verdict.
 *
 * NAMED CEILING (BV-004): only plain single statements soften — no quotes,
 * expansions, chains, wrappers, env prefixes, fd-numbered redirects or
 * absolute/`..` targets; `relaxed` denies everything else like `standard`.
 * REVISIT TRIGGER: measured `rule_class` events show a frequent, safe shape
 * that is denied under `relaxed`.
 */
const PLAIN_LINE_RE = /^[\x20-\x7e]*$/;
/** Characters that make a line more than plain words (quoting, expansion, chaining, globbing, comments, history). */
const NON_PLAIN_CHAR_RE = /[\\`$'"(){}<|&;#*?[\]~!^]/;

/** Programs that write only their arguments, or nothing, to stdout: the only command words before a softened `>`. */
const REDIRECT_PLAIN_VERBS = new Set(['echo', 'printf', ':', 'true']);

/** A softenable redirect target: relative, plain characters, no `.`/`..`/empty segment, no leading `-`. */
const PLAIN_TARGET_RE = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/;

/** git attributes that make the working-tree bytes differ from what git stores. */
const CONVERTING_ATTRS = ['filter', 'ident', 'working-tree-encoding', 'text', 'eol', 'crlf'];
/**
 * The subset that can hide CONTENT from `git status` (a clean filter, `$Id$`
 * collapsing, re-encoding); text/eol only change line endings, and a
 * repository-wide `* text=auto` would otherwise keep every reset denied.
 */
const CONTENT_ATTRS = ['filter', 'ident', 'working-tree-encoding'];

/**
 * The plain words of `command` when it is ONE statement free of every
 * non-plain character and holding at most `maxGt` `>` characters, else null.
 * Uses the guard's tokenizer and chain splitter; a quoted token is doubt.
 *
 * @param {string} command
 * @param {number} maxGt
 * @returns {Array<{ text: string, redirect?: { fd: number|null, mode: string } }> | null}
 */
function plainStatement(command, maxGt) {
  if (typeof command !== 'string' || !PLAIN_LINE_RE.test(command) || NON_PLAIN_CHAR_RE.test(command)) return null;
  if (command.split('>').length - 1 > maxGt) return null;
  const tokens = blocker.tokenizeCommand(command);
  if (!Array.isArray(tokens) || tokens.length === 0) return null;
  if (tokens.some((t) => t.quoted || t.operator !== undefined || typeof t.text !== 'string')) return null;
  if (blocker.splitChainSegments(tokens).length !== 1) return null;
  return tokens;
}

/**
 * Run one read-only git command for a case class; `{ status, out }`, or null
 * when git could not be run, timed out, or the hook deadline is near. argv
 * only, no shell, pathspecs literal. Hardened (#2090 fix pass 3): no
 * fsmonitor hook, no hooks directory, no optional locks — repo config cannot
 * make these reads run a program through those two keys.
 *
 * @param {string} dir
 * @param {string[]} args
 * @param {{ input?: string }} [options]
 * @returns {{ status: number, out: string } | null}
 */
function caseGit(dir, args, { input } = {}) {
  const timeout = Math.min(CASE_CLASS_GIT_TIMEOUT_MS, Math.floor(hookTimeLeft()) - 500);
  if (timeout <= 0) return null;
  try {
    const out = execFileSync(hookProgram('git', dir), [
      '--literal-pathspecs', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', dir, ...args,
    ], {
      encoding: 'utf8',
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
      ...(input === undefined ? {} : { input }),
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      timeout,
      maxBuffer: GIT_MAX_BUFFER,
    });
    return { status: 0, out: String(out) };
  } catch (err) {
    if (timedOut(err) || typeof err?.status !== 'number') return null;
    return { status: err.status, out: '' };
  }
}

/**
 * Whether `git check-attr -z` output (path NUL attr NUL value NUL …) leaves
 * every attribute `unspecified`, i.e. no conversion between the stored blob
 * and the working-tree bytes.
 *
 * @param {{ status: number, out: string } | null} res
 * @param {number} expectedTriples
 * @returns {boolean}
 */
function attrsUnspecified(res, expectedTriples) {
  if (res === null || res.status !== 0) return false;
  const parts = res.out.split('\0');
  if (parts.at(-1) === '') parts.pop();
  if (parts.length !== expectedTriples * 3) return false;
  for (let i = 2; i < parts.length; i += 3) if (parts[i] !== 'unspecified') return false;
  return true;
}

/**
 * The class of one redirect-truncate-protected hit (#2090): `recoverable`
 * only for the plain shape `[echo|printf|:|true <words>] > <target>` (see the
 * shape allowlist above) whose target is ONE regular file of the cwd's
 * repository, tracked as a plain `H` entry, with no git attribute converting
 * its content, and whose raw bytes hash to the HEAD blob — then HEAD holds
 * every byte the truncation destroys. Every doubt is `irreversible`.
 *
 * @param {object} rule
 * @param {string} command
 * @param {string} projectDir
 * @param {string} cwd - the shell's directory (payload `cwd`)
 * @returns {{ ruleClass: 'recoverable'|'irreversible', files: string[] }}
 */
function redirectCaseClass(rule, command, projectDir, cwd) {
  const no = { ruleClass: 'irreversible', files: [] };
  try {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return no;
    const tokens = plainStatement(command, 1);
    if (tokens === null) return no;
    const at = tokens.findIndex((t) => t.redirect !== undefined);
    // The redirect is the last-but-one word, a bare `>` (no fd, no `>|`/`&>`).
    if (at !== tokens.length - 2 || tokens[at].text !== '>' || tokens[at].redirect.fd !== null) return no;
    if (tokens[at].redirect.mode !== 'truncate') return no;
    if (at > 0 && !REDIRECT_PLAIN_VERBS.has(tokens[0].text)) return no;
    const target = tokens[at + 1].text;
    if (!PLAIN_TARGET_RE.test(target) || target.split('/').some((s) => s === '' || s === '.' || s === '..')) return no;
    // The rule must name this very target (the line holds no other write).
    if (!blocker.redirectRuleMatches(rule, `> ${target}`, { repoRoot: projectDir })) return no;
    const abs = path.resolve(cwd, target);
    if (abs.split(path.sep).includes('.git')) return no;
    // No symlinked directory on the way: the real path is the lexical one.
    if (fs.realpathSync(abs) !== path.join(fs.realpathSync(cwd), target)) return no;
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink() || st.nlink !== 1) return no;
    // Read from the cwd: a path in a nested repository is not in this index.
    // `-v` tags each entry: only `H` is a plain index entry (assume-unchanged
    // and skip-worktree hide local edits).
    const listed = caseGit(cwd, ['ls-files', '-v', '-z', '--error-unmatch', '--', target]);
    if (listed === null || listed.status !== 0 || listed.out !== `H ${target}\0`) return no;
    // A clean filter or eol conversion would let filtered bytes equal HEAD
    // while the raw bytes hold more (review round 2): any attribute is doubt.
    if (!attrsUnspecified(caseGit(cwd, ['check-attr', '-z', ...CONVERTING_ATTRS, '--', target]), CONVERTING_ATTRS.length)) return no;
    const head = caseGit(cwd, ['ls-tree', '-z', 'HEAD', '--', target]);
    const m = head?.status === 0 ? /^100(644|755) blob ([0-9a-f]{40,64})\t(.*)\0$/.exec(head.out) : null;
    if (!m || m[3] !== target) return no;
    // Under core.fileMode=false a local exec-bit change is invisible to git and
    // `git restore` does not bring it back: a mismatch with HEAD is doubt.
    if (process.platform !== 'win32' && ((st.mode & 0o100) !== 0) !== (m[1] === '755')) return no;
    // Raw bytes, unfiltered, against the HEAD blob.
    const raw = caseGit(cwd, ['hash-object', '--no-filters', '--', target]);
    if (raw === null || raw.status !== 0 || raw.out.trim() !== m[2]) return no;
    return { ruleClass: 'recoverable', files: [target] };
  } catch {
    return no;
  }
}

/** The words a softenable reset may carry after `git reset`, each at most once; `--hard` is required. */
const RESET_PLAIN_WORDS = new Set(['--hard', 'HEAD', '-q', '--quiet']);

/** Entries in the git dir that mean an operation is in progress. */
const IN_PROGRESS_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'BISECT_LOG'];

/**
 * The class of one git-reset-hard hit (#2090): `recoverable` only when the
 * whole line, tokenised, is `git reset` followed by `--hard` and at most one
 * each of `HEAD`, `-q`, `--quiet` in any order (see the shape allowlist
 * above), and the cwd's tree has no staged or unstaged change to a tracked
 * file, every index entry is a plain `H`, no tracked file carries a
 * content-converting attribute (a clean filter could hide local bytes from
 * `git status`), and no merge/rebase/cherry-pick/revert/bisect is in
 * progress — then only HEAD's reflog entry changes. Every doubt is
 * `irreversible`.
 *
 * @param {string} command
 * @param {string} cwd
 * @returns {{ ruleClass: 'recoverable'|'irreversible' }}
 */
function resetHardCaseClass(command, cwd) {
  const no = { ruleClass: 'irreversible' };
  try {
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return no;
    const tokens = plainStatement(command, 0);
    if (tokens === null || tokens.length < 3 || tokens[0].text !== 'git' || tokens[1].text !== 'reset') return no;
    const words = tokens.slice(2).map((t) => t.text);
    if (new Set(words).size !== words.length || !words.includes('--hard')) return no;
    if (words.some((w) => !RESET_PLAIN_WORDS.has(w)) || (words.includes('-q') && words.includes('--quiet'))) return no;
    // One call for both: the git dir, and the top level the cwd must BE — from
    // a subdirectory `ls-files` lists only that subtree (review round 3: an
    // assume-unchanged root file went unseen). A linked worktree's own top
    // level counts.
    const where = caseGit(cwd, ['rev-parse', '--absolute-git-dir', '--show-toplevel']);
    const [dir = '', root = ''] = where?.status === 0 ? where.out.split('\n') : [];
    if (!path.isAbsolute(dir) || !path.isAbsolute(root) || fs.realpathSync(root) !== fs.realpathSync(cwd)) return no;
    if (IN_PROGRESS_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) return no;
    // No pathspec: status covers the whole work tree.
    // `--ignore-submodules=none`: config (`submodule.<name>.ignore`,
    // `diff.ignoreSubmodules`) must not hide a submodule's uncommitted edits.
    const status = caseGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignore-submodules=none']);
    if (status === null || status.status !== 0 || status.out.length > 0) return no;
    // `git status` does not see local edits behind assume-unchanged or
    // skip-worktree. Output is bounded by GIT_MAX_BUFFER: an overflow fails.
    const listed = caseGit(cwd, ['ls-files', '-v', '-z', '--full-name']);
    if (listed === null || listed.status !== 0) return no;
    const entries = listed.out.split('\0').filter((e) => e.length > 0);
    if (entries.some((e) => !e.startsWith('H '))) return no;
    if (entries.length === 0) return { ruleClass: 'recoverable' };
    const attrs = caseGit(root, ['check-attr', '-z', '--stdin', ...CONTENT_ATTRS], {
      input: entries.map((e) => `${e.slice(2)}\0`).join(''),
    });
    if (!attrsUnspecified(attrs, entries.length * CONTENT_ATTRS.length)) return no;
    return { ruleClass: 'recoverable' };
  } catch {
    return no;
  }
}

/**
 * #2053 — the deny label when the shell-payload budget ran out before every
 * write/delete target was read. Short by design (stdout budget, never the command).
 */
const PAYLOAD_BUDGET_LABEL = 'payload budget exhausted — target unread';

/**
 * #2053 review — the reason for the budget deny. Its own text, not the rule's
 * rationale: the command is refused for being too long to read, not for a
 * matched target, so it names the remedy (as the oversized deny does).
 */
const PAYLOAD_BUDGET_REASON =
  'the guard reads at most 32 shell payloads per reading (the second, function-head reading of #2052 has its own 32), ' +
  'so a write or delete target behind them stays unread. Split the command into smaller, simpler Bash calls and retry.';

/** An rm operand that is only a variable: `$D`, `${D}` (quotes already stripped). */
const BARE_VARIABLE_RE = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/;

/** #1883 — the deny hint for removing an mktemp result through a variable. */
const MKTEMP_CLEANUP_HINT =
  'A path held in a variable cannot be proven to be the mktemp result, so it stays blocked (#1883). ' +
  'Skip the cleanup (the OS clears $TMPDIR), or remove the literal path instead: rm -rf /tmp/<name> or $TMPDIR/<name>.';

/** #2573 — the checked way to delete, on hosts with the navigator CLI, and the answer without it. */
const NAVIGATOR_DELETE_WAY =
  'Allowed form for a deletion the owner or the lead has decided: `navigator delete --coverage queue:<id> <absolute path>` shows a preview, ' +
  'the same call with `--execute` deletes. The coverage must name every path. Without a decision there is no form: report the path to the lead.';
const NO_DELETE_WAY = 'There is no allowed form for this target: ask the user to run it.';

/**
 * The way to name in an `rm-rf-destructive` deny (#2573). Text only: called
 * after the deny is decided, starts no process, and a failed lookup counts as
 * "not installed". "No allowed form" is said only of a target read as a literal
 * path; behind a variable or an unknown directory the literal path may be free.
 *
 * @param {RmTarget|undefined} denied - the first rm operand that is not allowed
 * @param {string} cwd
 * @returns {string}
 */
function deleteWay(denied, cwd) {
  if (denied === undefined) return '';
  try {
    if (hookProgram('navigator', cwd) !== hookProgram('')) return NAVIGATOR_DELETE_WAY;
  } catch {
    // not found
  }
  const literal = !denied.unread && !shellResolvedRmTarget(denied.text)
    && (path.isAbsolute(denied.text) || !denied.dirs.includes(null));
  return literal ? NO_DELETE_WAY : '';
}

/**
 * Check whether git stash is non-empty by running `git stash list`.
 * Returns true if non-empty (should warn), false if empty (silent allow).
 * On any error returns true (conservative).
 */
async function isGitStashNonEmpty(projectDir) {
  try {
    const cwd = projectDir || process.cwd();
    const result = await promisify(execFile)(hookProgram('git', cwd), ['-C', cwd, 'stash', 'list']);
    return result.stdout.trim().length > 0;
  } catch {
    // On git failure → conservative: warn
    return true;
  }
}

/**
 * Parse ALL non-flag path arguments from every `rm` invocation in a command.
 *
 * Hardened over the previous single-target parser (#641): handles `-r -f`,
 * `-fr`, `-rf`, `--` end-of-options ordering, multiple targets per `rm`, and
 * chained commands (`rm -rf /tmp/x; rm -rf src/`). Quote-aware via
 * tokenizeCommand so a path with spaces inside quotes is one target.
 *
 * Wrapper-aware (#982 T2): the segment verb resolves through the transparent
 * wrappers in WRAPPER_UNWRAP via resolveSegmentVerb — `sudo rm -rf /tmp/ok`,
 * `timeout 5 rm -rf /x`, `nohup rm -rf …` parse their REAL targets instead of
 * falling back to the empty-target conservative block. Redirect tokens and
 * their operands are skipped (#983): they are IO targets, not rm targets.
 *
 * Returns BOTH halves of the operand/redirect split (merge of the two
 * 2026-08-03 guard sessions — the two protection layers are complementary):
 *   - `targets` — the rm operands (what gets deleted). Judged against the
 *     rule's `path-allowlist` by the caller.
 *   - `writeTargets` — the files each WRITE redirect (`truncate` or `append`
 *     mode) in the same invocation clobbers-or-creates. Read redirects,
 *     here-docs/here-strings and fd duplications (`2>&1`) contribute nothing.
 *     The caller holds these to the SAME allowlist (with `/dev/null` carved
 *     out via isNullSink), because `rm -rf /tmp/ok > src/important.ts` empties
 *     a project file on the strength of an allowlisted rm operand. This is the
 *     rm-context layer; protected artefacts (`> CLAUDE.md` — `> AGENTS.md` on
 *     Codex CLI, the same truncation class) are ADDITIONALLY
 *     denied command-independently by the `redirect-truncate-protected`
 *     policy rule (rule 14).
 *
 * The caller treats the rm-rf rule as "allowed" only when EVERY operand and
 * EVERY write-redirect target passes its respective check — a segment whose
 * pattern matched but whose verb does NOT resolve to `rm` (e.g. an interpreter
 * payload) contributes no targets and stays fail-closed.
 *
 * Each target also carries where its rm may run (#1886 review): `dirs` are
 * the shell's candidate directories (null = unknown). A `cd` adds its target
 * instead of replacing the old one, because a failed `cd x; rm …` leaves the
 * shell where it was. `trustTmpdir` is true only in the first segment, where
 * nothing earlier on the line can have changed TMPDIR.
 *
 * A removal piped into a shell is read for its own targets, marked `piped`:
 * they can add a deny, never lift the one of a line that holds nothing else.
 *
 * @param {string} command
 * @param {string|null} cwd — the shell's directory when the command starts
 * @returns {{targets: RmTarget[], writeTargets: RmTarget[]}}
 * @typedef {{ text: string, dirs: Array<string|null>, trustTmpdir: boolean, segment: Array<object>, unread?: true, piped?: true }} RmTarget
 */
function parseRmTargets(command, cwd = null, pattern = 'rm -rf', depth = 0) {
  const matches = (text) => blocker.commandMatchesBlocked(text, pattern, RULE_MATCH) || commandHasRecursiveForceRm(text);
  const targets = [];
  const writeTargets = [];
  let dirs = [cwd];
  let segmentNo = 0;
  // Whether the line may set what a `cd` reads (#1886 review 3).
  const cdReads = {
    home: /\bHOME\b/.test(command),
    cdpath: /\bCDPATH\b|\bcdpath\b/.test(command) || Boolean(process.env.CDPATH),
  };

  for (const segment of blocker.splitChainSegments(blocker.expandBraces(blocker.tokenizeCommand(command)))) {
    chargeHookRead(segment.length);
    const trustTmpdir = segmentNo++ === 0 && !hidesTmpdirChange(segment);
    // From the first subshell or substitution on, a `cd` may or may not have run.
    if (segment.some((t) => t.operator === 'substitution' || t.operator === 'subshell')) dirs = [null];
    const readings = verbReadingsOf(segment);
    const move = shellMoveOf(segment);
    // Builtins that move the shell in a way the guard cannot read. Ceiling: a
    // function or alias that runs `cd` (zoxide's `z`) is not seen, as before.
    if (['pushd', 'popd', 'eval', 'source', '.'].includes(move?.verb)) dirs = [null];
    else if (move?.verb === 'cd' || move?.verb === 'chdir') {
      dirs = [...new Set([...dirs, ...dirs.map((d) => rmShellDir(d, segment, move.index, cdReads))])];
      if (dirs.length > 8) dirs = [null]; // Ceiling: more cds than any measured cleanup line.
    }
    // The rm reading, if any (zsh reads `3>&-echo rm P` as `rm P`, #1832 G1).
    const rmReading = readings.find((r) => isRmReading(r, segment));
    const at = { dirs, trustTmpdir, segment };
    for (const data of pipedData(segment)) {
      if (!matches(data)) continue;
      const inner = depth < MAX_PAYLOAD_DEPTH ? dirs.map((dir) => parseRmTargets(data, dir, pattern, depth + 1)) : [];
      const read = inner.flatMap((p) => p.targets);
      targets.push(...(read.length > 0 ? read : [{ text: data, unread: true, ...at }]).map((t) => ({ ...t, piped: true })));
      writeTargets.push(...inner.flatMap((p) => p.writeTargets));
    }
    // #1956 fix cycle 1: a segment that carries the removal without an rm
    // verb to read (a `bash -c` payload, an unread brace word) stands as an
    // unread target, so an allowlisted rm elsewhere on the line cannot lift
    // its deny (a payload removal followed by `rm -rf /tmp/x` was allowed).
    if (!rmReading) {
      const text = segmentText(segment);
      if (matches(text)) targets.push({ text, unread: true, ...at });
      continue;
    }
    const { index } = rmReading;

    for (let i = index + 1; i < segment.length; i++) {
      const tok = segment[i];
      if (!tok.redirect) continue;
      const end = blocker.redirectSpanEnd(segment, i);
      const mode = tok.redirect.mode;
      if ((mode === 'truncate' || mode === 'append') && end > i) {
        const operand = segment[end];
        if (operand && !(!operand.quoted && /^(;|&&|\|\||\||&)$/.test(operand.text))) {
          writeTargets.push({ text: operand.text, ...at });
        }
      }
      i = end;
    }
    // The operands rm receives: redirect spans dropped, the bash argv word of a
    // glued close (`rm 3>&-P`) kept (#1832, one helper for every consumer).
    let seenDashDash = false;
    for (const tok of blocker.argvWordsWithoutRedirects(segment, index + 1)) {
      if (!seenDashDash && tok.text === '--') { seenDashDash = true; continue; }
      // A flag is unquoted and starts with '-' (and is not the bare '-' stdin marker).
      // One the shell still expands may also split off a path (`-rf${x}` with
      // x=' /'), so it stays a target and passes no exception (#1892).
      if (!seenDashDash && !tok.quoted && tok.text.startsWith('-') && tok.text !== '-' && !NON_LITERAL_WORD.test(tok.text)) continue;
      // A brace word the expansion did not read is never allowlisted (#1956 fix cycle 1).
      targets.push(tok.braceUnreadable === true ? { text: tok.text, unread: true, ...at } : { text: tok.text, ...at });
    }
  }

  return { targets, writeTargets };
}

/**
 * The first `rm -rf` operand in a `trap` or `watch` command that is written
 * out and not allowed. Such a command is judged by its literal targets only:
 * `trap 'rm -rf "$TMP"' EXIT` is how scripts remove their own temp dir, so an
 * operand the shell still expands passes, and so does a relative one when the
 * line moves to a temp or unknown directory. Shell payloads are followed.
 * NAMED CEILING (BV-004): a target in a variable is not judged, also when the
 * line assigns it. REVISIT TRIGGER: work lost through such a trap.
 *
 * @param {string} command
 * @param {string} cwd
 * @param {(target: RmTarget) => boolean} allowed
 * @param {number} [depth]
 * @returns {RmTarget|undefined}
 */
function literalDeferredRm(command, cwd, allowed, depth = 0) {
  if (depth > MAX_PAYLOAD_DEPTH || !/\b(?:trap|watch)\b/.test(command) || !/\brm\b/.test(command)) return undefined;
  const segments = blocker.splitChainSegments(blocker.tokenizeCommand(command));
  const moved = [];
  for (const segment of segments) {
    if (segment.some((t) => t.operator === 'substitution')) break;
    const move = shellMoveOf(segment);
    if (move?.verb === 'pushd' || move?.verb === 'popd') moved.push(null);
    else if (move?.verb === 'cd' || move?.verb === 'chdir') moved.push(rmShellDir(moved.at(-1) ?? cwd, segment, move.index, {}));
  }
  const judged = (t) => {
    if (t.unread || NON_LITERAL_WORD.test(t.text) || !commandHasRecursiveForceRm(segmentText(t.segment)) || allowed(t)) return false;
    if (path.isAbsolute(t.text)) return true;
    return !t.dirs.includes(null)
      && ![...moved, ...t.dirs.slice(1)].some((dir) => dir === null || allowed({ ...t, text: path.resolve(dir, t.text) }));
  };
  for (const segment of segments) {
    chargeHookRead(segment.length);
    const nested = [...pipedData(segment)];
    for (const { verb, index, payloads = [] } of verbReadingsOf(segment)) {
      nested.push(...payloads);
      if (index < 0) continue;
      const words = blocker.argvWordsWithoutRedirects(segment, index + 1);
      if (DASH_C_SHELLS.has(verb)) nested.push(...shellPayloads(verb, words));
      else if (verb === 'eval') nested.push(words.map((t) => t.text).join(' '));
      for (const text of verb === 'trap' ? [trapAction(words) ?? ''] : verb === 'watch' ? watchPayloads(words) : []) {
        const hit = parseRmTargets(text, cwd).targets.find(judged);
        if (hit !== undefined) return hit;
      }
    }
    for (const text of nested) {
      const hit = literalDeferredRm(text, cwd, allowed, depth + 1);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/**
 * The directory after a `cd` in the main shell, for judging relative rm
 * operands (#1886 review). A logical `cd` resolves `..` lexically, like
 * literalDir; `cd -P` or `set -o physical` resolves it through a symlink.
 * The guard cannot tell which, so a `..` operand makes the directory unknown,
 * and so does any operand literalDir cannot read. Without `..` both modes end
 * in the same place. When the line may set HOME, a bare `cd` or `cd ~…` is
 * unknown; when it may set CDPATH (or Claude Code's environment has one), a
 * relative operand is unknown, because `CDPATH=/x cd D` lands in `/x/D`.
 * Ceiling: a CDPATH the shell profile sets without exporting it to Claude
 * Code is not seen (empty in the agent shells on the M4, 2026-10-31).
 *
 * @param {string|null} dir
 * @param {Array<object>} segment
 * @param {number} index — position of the `cd` verb
 * @param {{ home: boolean, cdpath: boolean }} reads
 * @returns {string|null}
 */
function rmShellDir(dir, segment, index, reads) {
  const operands = segment.slice(index + 1).filter((t) => t.quoted || !/^-[LPe@]+$/.test(t.text));
  if (operands.length === 0) return reads.home ? null : os.homedir();
  if (operands.length !== 1 || operands[0].text.split('/').includes('..')) return null;
  const text = operands[0].text;
  if (text.startsWith('~')) return reads.home ? null : literalDir(dir, operands[0]);
  if (reads.cdpath && !path.isAbsolute(text) && !/^\.(?:\/|$)/.test(text)) return null;
  return literalDir(dir, operands[0]);
}

/**
 * Words that run the next word in the same shell: `builtin` and zsh's
 * precommand modifiers. Measured in zsh 2026-10-31: `noglob cd D`,
 * `nocorrect cd D`, `- cd D` and `builtin cd D` all move the shell.
 */
const SAME_SHELL_PREFIXES = new Set(['builtin', 'noglob', 'nocorrect', '-']);

/**
 * The verb that decides whether a segment moves the main shell, behind any
 * `builtin`/zsh precommand modifier (#1886 review 3). The shared verb
 * resolver stops at those words, so `builtin cd D` read as `builtin`.
 *
 * @param {Array<object>} segment
 * @returns {{ verb: string|null, index: number }|undefined}
 */
function shellMoveOf(segment) {
  let offset = 0;
  let reading = verbReadingsOf(segment)[0];
  while (reading && SAME_SHELL_PREFIXES.has(reading.verb) && reading.index >= 0) {
    offset += reading.index + 1;
    reading = verbReadingsOf(segment.slice(offset))[0];
  }
  return reading && reading.index >= 0 ? { verb: reading.verb, index: offset + reading.index } : undefined;
}

/**
 * True when a word of the segment besides a leading `$TMPDIR` may assign
 * TMPDIR before the operand expands. zsh expands words left to right, so
 * `rm -rf${${TMPDIR::=/usr}:+} $TMPDIR/y` deletes `/usr/y` (measured
 * 2026-10-31, #1886 review 3). Any other `$`, backtick or `(` counts.
 *
 * @param {Array<object>} segment
 * @returns {boolean}
 */
function hidesTmpdirChange(segment) {
  return segment.some(
    (t) => !t.operator && /[$`(]/.test(t.text.replace(/^\$(?:TMPDIR\b|\{TMPDIR\})/, '')),
  );
}

/**
 * `/dev/null` is the one write-redirect destination that destroys nothing: it is
 * a character device, so `>` on it neither truncates nor creates a file. It is
 * also the single most common rm-plumbing target (`rm -rf /tmp/x 2> /dev/null`).
 *
 * Deliberately NOT folded into isRmPathAllowed: `rm -rf /dev/null` must stay
 * blocked — deleting the device node is destructive, writing to it is not.
 *
 * @param {string} targetPath
 * @returns {boolean}
 */
function isNullSink(targetPath) {
  return Boolean(targetPath)
    && path.isAbsolute(targetPath)
    && path.normalize(targetPath) === path.join(path.sep, 'dev', 'null');
}

/**
 * The segments the rm readers judge (#1956 fix cycle 1): as written, after
 * brace expansion (blocker.expandBraces), and with each brace word left unread
 * beside a substitution read as its words with the expansions dropped
 * (`{rm,-fr,src}$X`), as the blocker's pattern matcher reads it. Union only.
 *
 * @param {string} command
 * @returns {Array<Array<object>>}
 */
function rmReadSegments(command) {
  const raw = blocker.tokenizeCommand(command);
  const segments = blocker.splitChainSegments(raw);
  const braced = blocker.expandBraces(raw);
  if (braced === raw) return segments;
  segments.push(...blocker.splitChainSegments(braced));
  if (braced.some((t) => t.braceWords !== undefined)) {
    const words = braced.flatMap((t) => (t.braceWords === undefined ? [t]
      : t.braceWords.map((w) => ({ text: withoutExpansions(w.text), quoted: w.quoted })).filter((w) => w.text !== '' || w.quoted)));
    segments.push(...blocker.splitChainSegments(words));
  }
  return segments;
}

/**
 * Detect whether the command contains an UNQUOTED `rm` invocation carrying BOTH
 * recursive (`-r`/`-R`/`--recursive`) AND force (`-f`/`--force`) semantics,
 * including combined/short forms (`-rf`, `-fr`, `-r -f`) and the long-flag pair
 * (`--recursive --force`). This catches flag-form variants the literal "rm -rf"
 * pattern misses (#641 gap closure) while staying consistent with the
 * quoted-payload guard: an `rm` that appears only inside a quoted token is NOT
 * treated as an invocation here.
 *
 * Wrapper-aware (#982 T2) + redirect-skip (#983) — same segment mechanics as
 * parseRmTargets above.
 *
 * Redirect operators and their targets are skipped for the same reason as in
 * parseRmTargets: a redirect target is a filename the shell consumes, so
 * `rm -r /tmp/x > -f` must not read `-f` as rm's force flag.
 *
 * This walker deliberately DISCARDS redirect spans entirely. Its question is
 * only "does this command contain a recursive+force rm at all", i.e. whether
 * the rm-rf rule MATCHES — it never decides allow-vs-deny. Write-redirect
 * targets are judged once, by the `redirect-truncate-protected` policy rule
 * (rule 14), never here — a second collector would give the guard a silently
 * divergent opinion about the same fact.
 *
 * NAMED CEILING (BV-004, #1894 decision): recursive rm WITHOUT force (`rm -r`,
 * `rm -R`, `rm --recursive`) is not judged, although without a terminal on
 * stdin — how agents run — it deletes exactly like `rm -rf`. Judging it would
 * have denied 113 more real commands in 7 days (census 2026-10-31: 975
 * recursive rm commands of 145,960, 220 denied today) against the owner's
 * loosening of #1881. So a hidden or obfuscated `-f` buys no deletion `rm -r`
 * does not already have: do not extend the hunt for `-f` spellings beyond
 * what #1892 closed. REVISIT TRIGGER: a recursive rm without `-f` that
 * destroyed work, or the #1854 ADR on the guard's goal.
 *
 * The words are read as written and after brace expansion (#1956 fix cycle
 * 1, rmReadSegments: `{rm,-fr,src}`, `rm {-r,-f} src`), and `bash -c` /
 * `eval` payloads are followed up to MAX_PAYLOAD_DEPTH (`bash -c 'rm -fr
 * src'` was allowed while `bash -c 'rm -rf src'` was denied).
 *
 * @param {string} command
 * @param {number} [depth]
 * @returns {boolean}
 */
function commandHasRecursiveForceRm(command, depth = 0) {
  for (const segment of rmReadSegments(command)) {
    chargeHookRead(segment.length);
    if (depth < MAX_PAYLOAD_DEPTH) {
      for (const { verb, index, payloads: wrapperPayloads = [] } of verbReadingsOf(segment)) {
        // Wrapper payloads (`env -S '…'`, `sudo -s CMD`, #1944 F4).
        if (wrapperPayloads.some((payload) => commandHasRecursiveForceRm(payload, depth + 1))) return true;
        if (index < 0 || !(DASH_C_SHELLS.has(verb) || verb === 'eval')) continue;
        const words = blocker.argvWordsWithoutRedirects(segment, index + 1);
        const payloads = verb === 'eval' ? [words.map((t) => t.text).join(' ')] : shellPayloads(verb, words);
        if (payloads.some((payload) => commandHasRecursiveForceRm(payload, depth + 1))) return true;
      }
    }
    const rmReading = verbReadingsOf(segment).find((r) => isRmReading(r, segment) && !segment[r.index].quoted);
    if (!rmReading) continue;
    const { index } = rmReading;

    let recursive = false;
    let force = false;
    let seenDashDash = false;
    for (const t of blocker.argvWordsWithoutRedirects(segment, index + 1)) {
      if (!seenDashDash && t.text === '--') { seenDashDash = true; continue; }
      // An option word the shell still expands may carry -r and -f (`-rf${x}`,
      // `"-r$x"`), as `--{force,}` did for worktree removal (#1888, #1892).
      if (!seenDashDash && t.text.startsWith('-') && t.text !== '-' && NON_LITERAL_WORD.test(t.text)) {
        recursive = true;
        force = true;
        continue;
      }
      if (!seenDashDash && !t.quoted && t.text.startsWith('-') && t.text !== '-') {
        if (t.text === '--recursive') recursive = true;
        else if (t.text === '--force') force = true;
        else if (/^-[a-zA-Z]+$/.test(t.text)) {
          // Bundled short flags: -rf, -fr, -Rf, etc.
          if (/[rR]/.test(t.text)) recursive = true;
          if (/f/.test(t.text)) force = true;
        }
      }
      // non-flag arg (a target) — skip
    }
    if (recursive && force) return true;
  }
  return false;
}

/**
 * Whether a verb reading is `rm`, also when the word reads `rm` only once the
 * shell drops empty expansions: `rm${x}`, `r${x}m`, `rm$(true)` (#1892). The
 * shared resolver returns such a word verbatim and takes its basename after
 * the last `/`, even one inside `${…}`, so the word itself is re-read here.
 * NAMED CEILING (BV-004): an expansion that is not empty (`$R` holding `rm`)
 * is not seen; revisit when one appears in a real command.
 *
 * @param {{ verb: string|null, index: number }} reading
 * @param {Array<{ text: string }>} segment
 * @returns {boolean}
 */
// NAMED CEILING (BV-004, #1908 point 3): this hook reads an expanded verb word
// with its own grammar (withoutExpansions + localeDollarsOf), the blocker with
// emptyExpansionText. Probed 2026-11-02 (r${x}m, "r""m", $'rm', r\m, r$""m,
// rm${${TMPDIR::=/usr}:+}, r`true`m, /bin/r${x}m, r$(true)m — all nine deny, and
// the blocker reading names `rm` wherever the raw verb is not already `rm`). Kept
// separate: emptyExpansionText returns UNREAD past MAX_DEFAULT_WORD_DEPTH where
// this grammar still reads `rm`, and switching would add a blocker export to the
// HEAD-fallback `requires` list. REVISIT TRIGGER: a probe where the two readings
// disagree on `rm`, or a third consumer of either grammar.
function isRmReading(reading, segment) {
  if (reading.verb === 'rm') return true;
  const tok = segment[reading.index];
  const text = tok?.text;
  return typeof text === 'string' && /[$`]/.test(text) && path.basename(withoutExpansions(text, localeDollarsOf(tok))) === 'rm';
}

/**
 * Offsets of the unquoted `$` of each locale string `$"…"` in a word token,
 * empty ones included (`r$""m`, #1899). bash without a message catalog drops
 * that `$`; the lexer keeps it, so `r$""m` reaches here as the text `r$m`. The
 * token's `parts` tell where each double-quoted run starts, a zero-length one
 * too.
 *
 * @param {{ text: string, parts?: Array<{ text: string, quote: string }> }} tok
 * @returns {Set<number>}
 */
function localeDollarsOf(tok) {
  const at = new Set();
  let pos = 0;
  let prev = null;
  for (const p of tok.parts ?? []) {
    if (p.quote === 'double' && prev?.quote === 'none' && prev.text.endsWith('$')) at.add(pos - 1);
    pos += p.text.length;
    prev = p;
  }
  return at;
}

/**
 * `word` without its `${…}`, `$(…)`, `$name`/`$1` and backtick spans, nesting
 * included (`rm${${TMPDIR::=/usr}:+}` → `rm`).
 *
 * @param {string} word
 * @param {Set<number>} [localeDollars] — offsets of a locale string's `$`,
 *   dropped alone (see localeDollarsOf)
 * @returns {string}
 */
function withoutExpansions(word, localeDollars = new Set()) {
  let out = '';
  for (let i = 0; i < word.length; i++) {
    const c = word[i];
    if (localeDollars.has(i)) continue;
    if (c === '`') {
      const end = word.indexOf('`', i + 1);
      i = end < 0 ? word.length : end;
    } else if (c === '$' && (word[i + 1] === '{' || word[i + 1] === '(')) {
      let depth = 0;
      let j = i + 1;
      for (; j < word.length; j++) {
        if (word[j] === '{' || word[j] === '(') depth++;
        else if ((word[j] === '}' || word[j] === ')') && --depth === 0) break;
      }
      i = j;
    } else if (c === '$' && /[A-Za-z_]/.test(word[i + 1] ?? '')) {
      i++;
      while (/\w/.test(word[i + 1] ?? '')) i++;
    } else if (c === '$' && /[\d@*#?$!-]/.test(word[i + 1] ?? '')) {
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * #1732/#1736 — git subcommands that run the repo's own hooks (githooks(5), git 2.56):
 * commit → pre-commit, prepare-commit-msg, commit-msg; push → pre-push;
 * merge → pre-merge-commit, commit-msg (both skipped by `--no-verify`), post-merge;
 * rebase → pre-rebase (skipped by `--no-verify`), post-rewrite;
 * am → applypatch-msg, pre-applypatch (skipped by `-n`/`--no-verify`), post-applypatch.
 */
const HOOKED_GIT_SUBCOMMANDS = new Set(['commit', 'push', 'merge', 'rebase', 'am']);
/**
 * Per-subcommand flags under which git runs no hook at all: they end, inspect or
 * edit an operation in progress instead of committing (`commit --dry-run` only
 * reports what a commit would do).
 */
const HOOKLESS_GIT_FLAGS = {
  commit: ['--dry-run'],
  merge: ['--abort', '--quit'],
  rebase: ['--abort', '--quit', '--edit-todo', '--show-current-patch'],
  am: ['--abort', '--quit', '--show-current-patch'],
};
/** Short options that take an attached value, per subcommand whose `-n` means `--no-verify`. */
const NO_VERIFY_SHORT_WITH_VALUE = { commit: 'mFCctSu', am: 'CpS' };
/** git global options that take their value as the NEXT token (`git -c k=v push`). */
const GIT_OPTIONS_WITH_VALUE = new Set(['-c', '--namespace', '--config-env', '--attr-source']);
/** Options and env prefixes after which the guard cannot tell which repo or hooks git uses. */
const GIT_UNKNOWABLE_OPTION = /^--(git-dir|work-tree)(=|$)/;
// GIT_INDEX_FILE moves the index a path reset is measured against and
// GIT_CEILING_DIRECTORIES can stop repo discovery (#1917 point 4).
const GIT_UNKNOWABLE_ENV = /^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|CEILING_DIRECTORIES|CONFIG\w*)=/;
/** Config keys that move git's work tree away from the directory the guard measures (#1834 review). */
const GIT_WORKTREE_CONFIG = /^core\.(worktree|bare)(=|$)/i;

/**
 * Whether a `-c` / `--config-env` value can move git's work tree: `core.worktree`,
 * `core.bare`, or a value the shell still expands (it may be either).
 *
 * @param {string} value
 * @returns {boolean}
 */
function configMovesWorktree(value) {
  return GIT_WORKTREE_CONFIG.test(value) || NON_LITERAL_WORD.test(value);
}

/**
 * Resolve a literal path operand against `base`, or null when the shell would
 * expand it into something the guard cannot read (`$X`, a substitution, `cd -`).
 *
 * @param {string|null} base
 * @param {{ text: string } | undefined} tok
 * @returns {string|null}
 */
/** A word the shell may still expand: parameter, substitution, glob or brace (#1888). */
const NON_LITERAL_WORD = /[$`*?[{]/;

function literalDir(base, tok) {
  if (base === null || tok === undefined) return null;
  const text = tok.text;
  if (text === '-' || NON_LITERAL_WORD.test(text)) return null;
  if (text === '~' || text.startsWith('~/')) return path.join(os.homedir(), text.slice(1));
  if (text.startsWith('~')) return null;
  return path.resolve(base, text);
}

/**
 * Every `git` segment of the command's main shell with the directory it runs in
 * (before git's own `-C`), shared by #1732 and #1789. The directory starts at `cwd` and follows literal `cd <dir>` segments
 * and `git -C <dir>`. A `cd` the guard cannot read (variable, `cd -`,
 * `pushd`/`popd`) turns the directory unknown (`dir: null`) for everything after
 * it. The tokenizer appends command-substitution bodies after a `substitution`
 * marker and frames `( … )` with `subshell` markers, so only the tokens before
 * the first substitution marker are the main shell's, and a `cd` after the
 * first subshell marker turns the directory unknown (`(cd /wt && make) && git
 * push` pushes from the start directory). A `)` inside a quoted commit message
 * changes nothing. A quoted `git` is no call. An `env -C <dir>` /
 * `env --chdir=<dir>` prefix moves only its own git call (#1736).
 * NAMED CEILING (BV-004, #1736 points 4 and 6): a `cd` in a pipeline stage or a
 * backgrounded (`&`) segment is still read as moving the main shell, and a
 * harness-side working directory (Codex `workdir`) that never reaches the
 * payload `cwd` is unseen. Revisit when either shape appears in a real incident.
 *
 * @param {string} command
 * @param {string} cwd
 * @returns {Array<{ segment: Array<object>, index: number, dir: string|null }>}
 */
function findGitSegments(command, cwd) {
  return walkGitSegments(command, cwd).calls;
}

/**
 * The words of `segment` from `from` on with every redirect span removed —
 * what the program receives as argv after the shell has applied the redirects.
 *
 * @param {Array<{ text: string, quoted: boolean, redirect?: object }>} segment
 * @param {number} from
 * @returns {Array<{ text: string, quoted: boolean }>}
 */
/**
 * Every verb reading of a segment (#1832 G1): both flag parses and both shell
 * readings of a glued close `N>&-WORD` (bash: WORD is argv; zsh: a write to the
 * FILE `-WORD`). `readings` is non-enumerable on resolveSegmentVerb's result;
 * a HEAD-fallback module without it degrades to primary + alt.
 *
 * @param {Array<object>} segment
 * @returns {Array<{ verb: string|null, index: number }>}
 */
function verbReadingsOf(segment) {
  const r = blocker.resolveSegmentVerb(segment);
  return r.readings ?? (r.alt ? [r, r.alt] : [r]);
}

function argvWords(segment, from) {
  // One rule for every consumer, incl. the bash argv word of a glued close (#1832).
  return blocker.argvWordsWithoutRedirects(segment, from);
}

/**
 * Shells whose `-c <payload>` runs a nested command line (#1789 M1), and `su`,
 * which hands `-c` to the target user's shell (#1944), as `runuser` and `sg`
 * do (#1944 F4). `ash` (BusyBox) and `fish` read a `-c` string the bash way
 * (#1944 point 8). Read their payloads with shellPayloads, never with
 * shellCommandString alone.
 */
const DASH_C_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'su', 'runuser', 'sg']);

/**
 * The su-like verbs, read by the blocker's su grammar. Same list as
 * `SU_LIKE_SHELLS` in scripts/lib/command-blocker.mjs (not exported: a new
 * required export would fail the HEAD-copy check of the guard loader).
 */
const SU_LIKE_SHELLS = new Set(['su', 'runuser', 'sg']);

/**
 * The command strings a DASH_C_SHELLS verb runs (#1944): the shell `-c`
 * grammar for a shell, the blocker's su reading for `su` (`su USER -c S`,
 * `--command=S` — the shell grammar stops at USER and reads none), so the
 * guard's readers see what the pattern matcher sees.
 *
 * @param {string} verb
 * @param {Array<{ text: string }>} words - redirect-free argv after the verb
 * @param {{ zsh?: boolean, ksh?: boolean }} [opts]
 * @returns {string[]}
 */
function shellPayloads(verb, words, opts) {
  // `fish` reads its own `-c`/`--command`/`-C`/`--init-command` values; the
  // blocker's suCommandStrings routes verb 'fish' to that grammar
  // (fishCommandStrings in scripts/lib/command-blocker.mjs, #1944 follow-up).
  if (SU_LIKE_SHELLS.has(verb) || verb === 'fish') return blocker.suCommandStrings(words, verb);
  const payload = blocker.shellCommandString(words, opts);
  return payload === null ? [] : [payload];
}

/** Builtins that declare or export shell variables by their operand words. */
const VAR_DECLARING_BUILTINS = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
/**
 * Builtins that run text the guard does not read in the main shell's environment.
 *
 * Fail-closed on purpose (#1917 point 5, measured 2026-11-02): only `source <file>; …`
 * and `. <file>; …` are unmeasurable; `export FOO=1; …` and `( export FOO=1 ); …`
 * already measure clean. The one known candidate false deny is
 * `( export GIT_DIR=… ); git checkout -- a.txt` (a subshell export does not leak).
 * REVISIT RECIPE: extract Bash tool_use commands from transcripts, replay them through
 * this hook in a throwaway repo under the live policy; pre-registered metric = share of
 * `git-checkout-discard` "not measurable" denies a relaxed rule would allow. The ledger
 * cannot replay (blocked records carry only a salted command_hash). Above ~10 % the
 * deny is a broken instrument (HR-101): relax; below it, keep.
 */
const ENV_OPAQUE_BUILTINS = new Set(['eval', 'source', '.']);

/**
 * Whether one segment may point a LATER git call of the same line at another
 * repo (#1834 security review): an assignment, `export`, `declare -x` or
 * `typeset -x` of a `GIT_UNKNOWABLE_ENV` variable — the same list the inline
 * prefix (`GIT_DIR=… git …`) judges — or a name the guard cannot read
 * (`export $V=…`), or `eval` / `source` / `.` whose text may export one. A
 * plain `VAR=…;` segment counts even without `export`: under `set -a`, or when
 * the variable is already exported, the shell hands it to git. `unset GIT_*`
 * does not count: it drops a redirect, so git falls back to the directory the
 * guard measures.
 *
 * @param {Array<{ text: string }>} segment
 * @param {string|null} verb
 * @param {number} index
 * @returns {boolean}
 */
function segmentRedirectsGitEnv(segment, verb, index) {
  const names = (words) => words.some((t) => {
    const name = t.text.split('=')[0];
    return NON_LITERAL_WORD.test(name) || GIT_UNKNOWABLE_ENV.test(`${name}=`);
  });
  if (verb === null) return names(segment);
  if (ENV_OPAQUE_BUILTINS.has(verb)) return true;
  if (VAR_DECLARING_BUILTINS.has(verb)) return names(segment.slice(index + 1).filter((t) => !/^[-+][a-zA-Z]+$/.test(t.text)));
  return false;
}

/** procps-ng watch(1) options taking a value: `-n/--interval`, `-q/--equexit`, `-s/--shotsdir`. */
const WATCH_VALUE_SHORT = new Set(['n', 'q', 's']);
const WATCH_VALUE_LONG = new Set(['--interval', '--equexit', '--shotsdir']);
/** procps-ng watch(1) value-less options (`-d` takes only a glued optional value). */
const WATCH_BOOL_SHORT = new Set(['b', 'c', 'C', 'e', 'g', 'h', 'p', 'r', 't', 'v', 'w', 'x']);
const WATCH_BOOL_LONG = new Set(['--beep', '--color', '--no-color', '--differences', '--errexit', '--chgexit',
  '--help', '--precise', '--no-rerun', '--no-title', '--version', '--no-wrap', '--exec']);

/**
 * The command lines `watch [options] command…` runs (#1940 point 2), as
 * payloads. Semantics relied on, from the procps-ng watch(1) manual page
 * (procps-ng 4.0.x; NOT measured — `watch` is absent on the M4, 2026-11-03):
 * options stop at the first non-option word (getopt `+`); without `-x` the
 * remaining words are joined by one space and run through `sh -c`; with
 * `-x`/`--exec` they run as argv. Every word is read both ways (the raw join,
 * and each word shell-quoted), so a misread `-x` only adds a reading. An option
 * the tables above do not know is read both with and without a value word
 * (union, never weaker).
 * Fix cycle 1 (C2): the option words are read to the first non-option word
 * with no limit — the old cap of eight read the ninth `-t` as the command.
 * Each word index is visited once, so ONE call is linear in the word count —
 * but every start yields a payload of the rest of the line, which is read
 * again (`watch -Z watch …` nests): fix cycle 2 charges each visit and each
 * payload word to the hook's read budget (chargeHookRead), which fails closed.
 *
 * @param {Array<{ text: string }>} words - argv after `watch`, redirects removed
 * @returns {string[]}
 */
function watchPayloads(words) {
  chargeHookRead(words.length);
  const starts = new Set();
  const seen = new Set();
  const todo = [0];
  while (todo.length > 0) {
    const i = todo.pop();
    if (seen.has(i)) continue;
    seen.add(i);
    const text = words[i]?.text;
    if (text === undefined) continue;
    if (text === '--') { starts.add(i + 1); continue; }
    if (!text.startsWith('-') || text === '-') { starts.add(i); continue; }
    if (text.startsWith('--')) {
      const name = text.split('=')[0];
      if (text.includes('=') || WATCH_BOOL_LONG.has(name)) todo.push(i + 1);
      else if (WATCH_VALUE_LONG.has(name)) todo.push(i + 2);
      else todo.push(i + 1, i + 2);
      continue;
    }
    let next = [i + 1];
    for (let k = 1; k < text.length; k++) {
      const c = text[k];
      if (c === 'd') { if (k + 1 < text.length) break; continue; } // `-dpermanent`
      if (WATCH_VALUE_SHORT.has(c)) { next = [k + 1 < text.length ? i + 1 : i + 2]; break; }
      if (!WATCH_BOOL_SHORT.has(c)) { next = [i + 1, i + 2]; break; }
    }
    todo.push(...next);
  }
  const out = new Set();
  for (const at of starts) {
    const rest = words.slice(at);
    if (rest.length === 0) continue;
    chargeHookRead(rest.length);
    out.add(rest.map((t) => t.text).join(' '));
    out.add(rest.map((t) => `'${t.text.replace(/'/g, `'\\''`)}'`).join(' '));
  }
  return [...out];
}

/**
 * The action string of `trap [-lpP] [--] <action> <signal>…` (#1944 point
 * 6), or null: bash runs it as a command line when a listed signal or EXIT
 * comes, so it is read like a `bash -c` payload. `-` (reset) and a missing
 * operand run nothing. A lone operand (`trap EXIT`, a reset) is still
 * returned — a signal name read as a command line holds no git call, so the
 * over-read costs nothing.
 *
 * @param {Array<{ text: string }>} words - argv after `trap`, redirects removed
 * @returns {string|null}
 */
function trapAction(words) {
  let i = 0;
  while (i < words.length && /^-[lpP]+$/.test(words[i].text)) i++;
  if (words[i]?.text === '--') i++;
  const action = words[i]?.text;
  return action === undefined || action === '-' ? null : action;
}

/** Most substituted readings one line may produce (#1944 point 1). */
const MAX_VARIABLE_READINGS = 8;

/**
 * The line again with every `$NAME` / `${NAME}` replaced by a literal value
 * the same line assigns it (`G=git; $G checkout -f other`, `S=switch; git $S
 * -f other`, `G=git env -S '${G} checkout -f other'`), #1944 point 1. Judged
 * as one more reading of the line BESIDE the original one (union, never instead): a
 * command word, subcommand or option from such a variable is then judged
 * like the written form. One reading per assigned value, at most
 * MAX_VARIABLE_READINGS plus the one with the values assigned last. Text
 * substitution also replaces inside single quotes, where the shell does not
 * (env -S does) — a deny-side over-read.
 * Values holding `$` or a backtick are not literal and left out. Only a
 * single word is substituted (no whitespace, quote or shell operator): a
 * command word, subcommand or option is one word, and splicing a multi-word
 * string raw into the line let the pattern matcher read DATA as a command —
 * `P='<text naming a blocked git command>'; printf "$P" | node x` (hook replay
 * 2026-11-07: 18 of 18 new denies in one corpus slice had this shape).
 * NAMED CEILING (BV-004): a variable the line does not assign (inherited from
 * the environment, an earlier Bash call, `read`, a sourced file) stays unread
 * as a command word or subcommand, like the #1940 ceiling for options from a
 * variable (ADR-0017). Also unread (same ceiling, REFUTE review 2026-11-07):
 * parameter-expansion forms (`${G:-git}`, `${G%x}`, `${G:0:3}`), arrays
 * (`"${A[@]}"`) and names bound by `for G in …` or `read G`. REVISIT TRIGGER:
 * a reported or replayed discard through one of these forms.
 *
 * @param {string} command
 * @returns {string[]} the substituted lines that differ from `command`
 */
function literalVariableReadings(command) {
  if (!command.includes('$')) return [];
  const values = new Map();
  const lastValue = new Map();
  for (const tok of blocker.tokenizeCommand(command)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=([^\s$`'"\\;|&<>(){}]+)$/.exec(tok.text);
    if (m === null) continue;
    if (!values.has(m[1])) values.set(m[1], new Set());
    values.get(m[1]).add(m[2]);
    lastValue.set(m[1], m[2]);
  }
  let readings = [command];
  let last = command;
  for (const [name, vals] of values) {
    const ref = new RegExp(`\\$(?:\\{${name}\\}|${name}(?![A-Za-z0-9_]))`, 'g');
    if (!command.match(ref)) continue;
    const next = [];
    for (const r of readings) for (const v of vals) next.push(r.replace(ref, () => v));
    readings = next.slice(0, MAX_VARIABLE_READINGS);
    last = last.replace(ref, () => lastValue.get(name));
  }
  return [...new Set([...readings, last])].filter((r) => r !== command);
}

/** Commands before `&& cd` that do not fail in ordinary use. */
const RARELY_FAILING = new Set(['cd', 'mkdir', 'true', ':', 'echo', 'printf', 'pwd', 'export', 'set']);

/**
 * Where the list around a `cd` ends (`false && cd x; …`), when a command
 * before it may fail: from there on the shell may still be in the old
 * directory. -1 when the `cd` counts as run: nothing before it is likely to
 * fail (`mkdir x && cd x`, `[ -d x ] && cd x` where x exists), or what follows is
 * bound to its success (`|| exit 1`, `; then`).
 *
 * @param {Array<object>} tokens
 * @param {number} at - the first token of the `cd` statement
 * @param {string} dir - the shell's directory before the `cd`
 * @returns {number} token index, or -1
 */
function fallibleCdEnd(tokens, at, dir) {
  const isOperator = (t) => !t.quoted && (t.operator !== undefined || /^(?:;|&&|\|\|?|&)$/.test(t.text));
  const mayFail = (words) => {
    const verb = words[0]?.text;
    if (verb === undefined || RARELY_FAILING.has(verb) || (words.length === 1 && /^\w+=/.test(verb))) return false;
    if (!/^(?:test|\[\[?)$/.test(verb) || !/^-[def]$/.test(words[1]?.text ?? '') || words.length !== (verb === 'test' ? 3 : 4)) return true;
    const tested = literalDir(dir, words[2]);
    return tested === null || !fs.existsSync(tested);
  };
  let fallible = false;
  for (let to = at - 1; !fallible && to >= 0 && !tokens[to].quoted && tokens[to].text === '&&';) {
    let from = to;
    while (from > 0 && !isOperator(tokens[from - 1])) from--;
    fallible = mayFail(tokens.slice(from, to));
    to = from - 1;
  }
  if (!fallible) return -1;
  let end = at;
  while (end < tokens.length && (!isOperator(tokens[end]) || tokens[end].text === '&&')) end++;
  const closed = tokens[end]?.text === ';' && tokens[end].operator !== 'subshell' && !/^(?:then|do)$/.test(tokens[end + 1]?.text ?? '');
  return closed ? end : -1;
}

/**
 * The walker behind {@link findGitSegments}. Besides the main shell's git
 * segments it yields those inside command-substitution bodies with the
 * directory UNKNOWN (`dir: null`), and collects the payload text of every
 * `bash|sh|zsh|dash|ksh -c <payload>` and `eval <args>` segment so a caller can
 * judge it recursively. A quoted word is judged by its text: the shell removes
 * the quotes before git sees it (#1789 H1).
 *
 * `trap <action> <signal>…` collects its action like a `-c` payload (#1944
 * point 6): the shell runs it when the signal or EXIT comes.
 *
 * @param {string} command
 * @param {string|null} cwd
 * @param {{ braces?: boolean }} [options] - `braces` (walkExpandedCalls only):
 *   read the words after bash brace expansion (#1944 point 5, expandBraces), and
 *   give a git call behind a `cd` that may not have run (fallibleCdEnd) a second
 *   time with the old directory, marked `oldDir`
 * @returns {{ calls: Array<{ segment: Array<object>, index: number, dir: string|null, oldDir?: true }>, payloads: string[] }}
 */
function walkGitSegments(command, cwd, { braces = false } = {}) {
  const calls = [];
  const payloads = [];
  const raw = blocker.tokenizeCommand(command);
  const tokens = braces ? blocker.expandBraces(raw) : raw;
  const substitutionAt = tokens.findIndex((t) => t.operator === 'substitution');
  const mainShell = substitutionAt === -1 ? tokens : tokens.slice(0, substitutionAt);
  const subshellAt = mainShell.findIndex((t) => t.operator === 'subshell');
  // #1944 point 3: the main shell is split ONCE, so a pipe into a subshell
  // (`echo 'S' | ( sh )`) keeps its pipedFrom link; before, the split at the
  // first subshell token cut it. A `cd` is known only in statements before
  // that token (a statement there holds at least one of its tokens).
  // NAMED CEILING (BV-004): only a shell that is the subshell's own first
  // command keeps the link; `| (cd x && sh)`, `| if …; then sh; fi` and
  // `| while read l; do eval "$l"; done` are unread. REVISIT TRIGGER: a
  // reported or replayed discard through such a compound.
  const beforeSubshell = subshellAt === -1 ? null : new Set(mainShell.slice(0, subshellAt));
  const parts = [{ tokens: mainShell, cdKnown: true, beforeSubshell }];
  if (substitutionAt !== -1) parts.push({ tokens: tokens.slice(substitutionAt), cdKnown: false, substitution: true });
  let dir = cwd;
  /** @type {Array<{ from: number, dir: string }>} directories the shell may still be in, from a token on */
  let oldDirs = [];
  let positions;
  const tokenAt = (tok) => (positions ??= new Map(tokens.map((t, i) => [t, i]))).get(tok) ?? -1;
  // Set once a segment may export a repo-moving GIT_* variable; every later git
  // call of the line then runs in a directory the guard cannot know (#1834).
  let envRedirected = false;
  // #1944 point 1: the substituted line is the SAME line, so it is walked in
  // the line's own directory (a payload would be read as dir-unknown). A chain
  // (`G=git; H=$G; $H …`) substitutes again on the next level, so readings can
  // fan out up to MAX_VARIABLE_READINGS per level; the bound is the hook's read
  // budget, which fails closed (measured: 4 levels of 8 values, about 1.4 s).
  for (const reading of literalVariableReadings(command)) {
    const sub = walkGitSegments(reading, cwd, { braces });
    calls.push(...sub.calls);
    payloads.push(...sub.payloads);
  }
  for (const part of parts) {
    if (part.substitution) dir = null;
    for (const segment of blocker.splitChainSegments(part.tokens)) {
      const cdKnown = part.cdKnown && (!part.beforeSubshell || segment.some((t) => part.beforeSubshell.has(t)));
      // #1940 point 6: data piped or here-stringed into a stdin shell
      // (`echo 'git checkout -f' | sh`, `… | tee x | sh`, `( echo … ) | sh`)
      // is a payload like a `bash -c` string — read by the blocker's
      // pipedShellData, the reading its matcher uses.
      chargeHookRead(segment.length);
      for (const data of pipedData(segment)) payloads.push(data);
      // Every reading and both word views of a glued close (#1832 G1):
      // `3>&-echo git worktree remove …` runs git in zsh, `git worktree 3>&-z
      // remove …` is `worktree remove` in zsh. Directory tracking follows the
      // primary reading only — Ceiling (BV-004): a `cd` that only the zsh
      // reading runs (`3>&-echo cd x`) leaves `dir` as the bash reading has it.
      // Revisit trigger: a measured worktree bypass through that form.
      const readings = verbReadingsOf(segment);
      const views = segment.some((t) => t.bashArgvWord !== undefined) ? [true, false] : [true];
      readings.forEach(({ verb, index }, n) => {
        if (segmentRedirectsGitEnv(segment, verb, index)) envRedirected = true;
        // #1940 point 1: the `env -S <string>` payload (also `-iS`,
        // `--split-string[=]`) — resolveSegmentVerb's own payloads.
        for (const p of readings[n].payloads ?? []) payloads.push(p);
        if (n === 0 && (verb === 'pushd' || verb === 'popd')) { dir = null; oldDirs = []; return; }
        if (n === 0 && verb === 'cd') {
          const operands = segment.slice(index + 1).filter((t) => t.quoted || !/^-[LPe@]+$/.test(t.text));
          if (braces) {
            const at = cdKnown && dir !== null && operands.length === 1 ? tokenAt(segment[0]) : -1;
            const from = at === -1 ? -1 : fallibleCdEnd(tokens, at, dir);
            oldDirs = at === -1 ? [] : oldDirs.map((o) => (o.from > at ? o : { ...o, dir: literalDir(o.dir, operands[0]) }));
            if (from !== -1) oldDirs.push({ from, dir });
            oldDirs = oldDirs.filter((o) => o.dir !== null).slice(-4);
          }
          if (!cdKnown) dir = null;
          else if (operands.length === 0) dir = os.homedir();
          else dir = operands.length === 1 ? literalDir(dir, operands[0]) : null;
          return;
        }
        for (const bash of views) {
          const words = blocker.argvWordsWithoutRedirects(segment, index + 1, { bash });
          if (DASH_C_SHELLS.has(verb)) {
            // One -c grammar for the guard and the pattern matcher (#1832 point 5).
            payloads.push(...shellPayloads(verb, words, { zsh: verb === 'zsh', ksh: verb === 'ksh' }));
          } else if (verb === 'eval') {
            payloads.push(words.map((t) => t.text).join(' '));
          } else if (verb === 'watch') {
            payloads.push(...watchPayloads(words));
          } else if (verb === 'trap') {
            const action = trapAction(words);
            if (action !== null) payloads.push(action);
          } else if (verb === 'git') {
            // Redirects are gone before git builds argv (`git >/dev/null push`):
            // every consumer reads the redirect-free words (Codex review C1).
            const call = { segment: [...segment.slice(0, index + 1), ...words], index };
            const prefix = segment.slice(0, index);
            calls.push({ ...call, dir: envRedirected ? null : envChdir(prefix, dir) });
            if (envRedirected || oldDirs.length === 0) continue;
            const at = tokenAt(segment[0]);
            for (const o of oldDirs) {
              const old = o.from < at ? envChdir(prefix, o.dir) : null;
              if (old !== null && old !== dir && holdsRepository(old)) calls.push({ ...call, dir: old, oldDir: true });
            }
          }
        }
      });
    }
  }
  return { calls, payloads };
}

/**
 * Every hook-running `git commit` / `push` / `merge` / `rebase` / `am` in the
 * command with the directory it runs in (#1732, #1736). The caller never judges
 * an unknown directory — unknown is "not judged", never a hit. An explicit skip
 * (`--no-verify`, `commit -n`/`am -n` also inside a short-flag group, `HUSKY=0`)
 * is not judged either: the skip this rule catches is the silent one. Nor are
 * forms that run no hook (`commit --dry-run`, `merge|rebase|am --abort|--quit`,
 * `rebase|am --show-current-patch`, `rebase --edit-todo`).
 *
 * @param {string} command
 * @param {string} cwd
 * @returns {Array<{ subcommand: string, dir: string|null }>}
 */
function findHookedGitCalls(command, cwd) {
  return findGitSegments(command, cwd)
    .map(({ segment, index, dir }) => hookedGitCall(segment, index, dir))
    .filter((call) => call !== null);
}

/**
 * Whether a short-flag group carries `-n` = `--no-verify` (`commit`, `am`; for
 * `merge`/`rebase` `-n` is `--no-stat`). A value-taking option ends the group:
 * in `commit -mn` the `n` is the message, in `-nm x` it is the flag.
 *
 * @param {string} group
 * @param {string} withValue - the subcommand's short options that take a value
 * @returns {boolean}
 */
function groupHasNoVerify(group, withValue) {
  for (const ch of group.slice(1)) {
    if (ch === 'n') return true;
    if (withValue.includes(ch)) return false;
  }
  return false;
}

/**
 * The directory an `env -C <dir>` / `env --chdir[=]<dir>` prefix moves the
 * command to, or `dir` unchanged when the prefix has none; null when the
 * operand is unreadable.
 *
 * @param {Array<{ text: string, quoted: boolean }>} prefix - the tokens before the verb
 * @param {string|null} dir
 * @returns {string|null}
 */
function envChdir(prefix, dir) {
  const envAt = prefix.findIndex((t) => !t.quoted && blocker.programName(t.text) === 'env');
  if (envAt === -1) return dir;
  let out = dir;
  for (let i = envAt + 1; i < prefix.length; i++) {
    const t = prefix[i];
    if (t.text === '-C' || t.text === '--chdir') out = literalDir(out, prefix[++i]);
    else if (t.text.startsWith('--chdir=')) out = literalDir(out, { text: t.text.slice('--chdir='.length) });
    else if (/^-C./.test(t.text)) out = literalDir(out, { text: t.text.slice(2) });
  }
  return out;
}

/**
 * Read git's global options of one `git` segment: the directory git runs in
 * after `-C` (null when an env prefix or `--git-dir`/`--work-tree` makes it
 * unknowable), the index of the subcommand token, and whether `-c
 * core.hooksPath=…` overrides the hooks directory.
 *
 * @param {Array<{ text: string, quoted: boolean }>} segment
 * @param {number} index - the `git` token
 * @param {string|null} dir - the directory before git's own `-C`
 * @returns {{ dir: string|null, subAt: number, hooksPathOverridden: boolean }}
 */
function gitGlobals(segment, index, dir) {
  let gitDir = segment.slice(0, index).some((t) => GIT_UNKNOWABLE_ENV.test(t.text)) ? null : dir;
  let hooksPathOverridden = false;
  let i = index + 1;
  for (; i < segment.length; i++) {
    const t = segment[i];
    if (!t.text.startsWith('-')) break;
    if (t.text === '-C') { gitDir = literalDir(gitDir, segment[++i]); continue; }
    if (GIT_UNKNOWABLE_OPTION.test(t.text)) {
      gitDir = null;
      if (!t.text.includes('=')) i++;
      continue;
    }
    if (/^--config-env=core\.hookspath=/i.test(t.text)) { hooksPathOverridden = true; continue; }
    if (t.text.startsWith('--config-env=')) {
      if (configMovesWorktree(t.text.slice('--config-env='.length))) gitDir = null;
      continue;
    }
    if (GIT_OPTIONS_WITH_VALUE.has(t.text)) {
      const value = segment[++i]?.text ?? '';
      const isConfig = t.text === '-c' || t.text === '--config-env';
      if (isConfig && /^core\.hookspath=/i.test(value)) hooksPathOverridden = true;
      // `-c core.worktree=/x` runs git in /x, not in the directory the guard
      // measured (#1834 review): unknowable, like `--work-tree`.
      if (isConfig && configMovesWorktree(value)) gitDir = null;
    }
  }
  return { dir: gitDir, subAt: i, hooksPathOverridden };
}

/**
 * Read one `git` segment: its subcommand and the directory it runs in, or null
 * when it is no hooked call or skips hooks explicitly.
 *
 * @param {Array<{ text: string, quoted: boolean }>} segment
 * @param {number} index - the `git` token
 * @param {string|null} dir - the directory before git's own `-C`
 * @returns {{ subcommand: string, dir: string|null } | null}
 */
function hookedGitCall(segment, index, dir) {
  if (segment.slice(0, index).some((t) => t.text === 'HUSKY=0')) return null;
  const globals = gitGlobals(segment, index, dir);
  const gitDir = globals.hooksPathOverridden ? null : globals.dir;
  const i = globals.subAt;
  const sub = segment[i];
  if (sub === undefined || !HOOKED_GIT_SUBCOMMANDS.has(sub.text)) return null;
  // Flags stay quote-aware: a quoted word after the subcommand may be a VALUE
  // (`commit -m "--no-verify"` is a message, not a skip).
  const flags = segment.slice(i + 1).filter((t) => !t.quoted).map((t) => t.text);
  if (flags.includes('--no-verify')) return null;
  const hookless = HOOKLESS_GIT_FLAGS[sub.text] ?? [];
  if (flags.some((f) => hookless.includes(f.split('=')[0]))) return null;
  const withValue = NO_VERIFY_SHORT_WITH_VALUE[sub.text];
  if (withValue !== undefined && flags.some((f) => /^-[a-zA-Z]+$/.test(f) && groupHasNoVerify(f, withValue))) return null;
  return { subcommand: sub.text, dir: gitDir };
}

/**
 * Run git read-only in `dir`; trimmed stdout, or null on any failure.
 *
 * @param {string} dir
 * @param {string[]} args
 * @param {number} [timeout] - ms; callers on a shared budget pass what is left
 * @returns {string|null}
 */
function gitRead(dir, args, timeout = 3000) {
  try {
    const out = execFileSync(hookProgram('git', dir), ['-C', dir, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout,
      maxBuffer: GIT_MAX_BUFFER,
    }).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

/**
 * The hook's ONE read budget (fix cycle 2, item 2): the words its payload and
 * pipe-data readers (watchPayloads, walkGitSegments, unreadForcedDiscard,
 * hasUnreadResetSegment) visit across the whole hook call, plus a wall clock
 * from the first visit, minus the time spent waiting on git (#1952 point 1,
 * see execFileSync below). The harness kills a hook at its manifest limit (10 s
 * in Claude Code and Cursor, 5 s in Pi) without a readable reason, and where no
 * option blocks on that the command goes through, so past the budget the line is
 * judged unreadable instead (HookReadBudgetError → main) and DENIED, whatever
 * it names: the rules after the readers never ran, so allowing would skip
 * every other block rule (review round 3: `watch -Z`×50 before
 * `g''it checkout -- x` or `psql -c 'DROP TABLE x'` was allowed). Replaces no
 * depth cap; the caps below still fail closed.
 * NAMED CEILING (BV-004): a harmless line that exhausts the budget is denied.
 * REVISIT TRIGGER: a real command denied as "not readable within the guard's
 * read budget" (0 of 6,565 replayed real commands came near it, slowest 368 ms).
 */
const HOOK_READ_WORK = 2_000_000;
const HOOK_READ_MS = 2500;
const hookRead = { work: 0, startedAt: 0, waitedMs: 0, deadlineHit: false };

/**
 * The whole hook's deadline, measured from process start (#1952 review W3):
 * the harness kills the hook at its manifest limit (Pi's 5 s is the shortest),
 * and not every harness blocks then. Git waits are off the read budget's clock, so this is
 * what bounds them: every git call gets at most the time left, and once it
 * is gone a git call fails as a timeout (each rule's own "not measurable"
 * outcome: worktree-remove and path-reset deny, hooks-path allows), and a
 * further read charge denies the line as unreadable.
 */
const HOOK_DEADLINE_MS = 4000;
const hookTimeLeft = () => HOOK_DEADLINE_MS - process.uptime() * 1000;

/**
 * The native execFileSync, with the time spent waiting on the child kept off
 * the read budget's clock (#1952 point 1): the rules run git between two
 * charges (hooks-path, worktree-remove, path-reset measurements), and on a
 * loaded host that wait denied a benign `git commit && git push` as "not
 * readable within the guard's read budget". Each call's `timeout` is capped
 * at the hook deadline's time left (HOOK_DEADLINE_MS); HOOK_READ_WORK is
 * unchanged.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {object} options
 * @returns {string|Buffer}
 */
function execFileSync(file, args, options) {
  const left = Math.floor(hookTimeLeft());
  if (left <= 0) {
    hookRead.deadlineHit = true;
    const err = new Error('hook deadline spent');
    err.code = 'ETIMEDOUT';
    throw err;
  }
  const timeout = Math.min(options?.timeout ?? left, left);
  // #2458: monotonic, a wall-clock jump must not spend or stretch this budget.
  const started = performance.now();
  try {
    return nativeExecFileSync(file, args, { ...options, timeout });
  } catch (err) {
    // A timeout the deadline imposed is the hook's, not the rule's: no rule may soften it (re-review W3).
    if (timeout === left && (err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM')) hookRead.deadlineHit = true;
    throw err;
  } finally {
    // Only a wait inside the window counts: before the first charge the clock is not running.
    if (hookRead.startedAt !== 0) hookRead.waitedMs += performance.now() - started;
  }
}

/** Thrown when the hook's read budget is spent; main() turns it into a verdict. */
class HookReadBudgetError extends Error {
  /** Whether the hook deadline had passed, as opposed to the read budget alone (#2586). */
  deadline = hookTimeLeft() <= 0;
}

/**
 * The blocker's brace reading stopped at its word budget (#1956 fix cycle 1,
 * BRACE_WORD_BUDGET in command-blocker.mjs): the match it reports is
 * fail-closed, so the line is denied as not readable, with that reason,
 * instead of under whichever rule asked first. #2006: the blocker names the
 * budget it spent (`onBudgetSpent(cause)`, 'brace' or 'pipe'); a pipe or
 * xargs flood is named as such, not as a brace expansion.
 */
class BraceBudgetError extends HookReadBudgetError {}

/** @param {'brace' | 'pipe'} [cause] */
function braceBudgetSpent(cause) {
  throw new BraceBudgetError(cause === 'pipe' ? 'its piped or xargs data is more than the guard reads' : 'its brace expansion makes more words than the guard reads');
}

/**
 * The line as it reads WITHOUT brace expansion (#1974 R1): every `{` that
 * could open a brace list or sequence is escaped, so the blocker keeps the
 * word literal. `${…}` and a brace group `{ …; }` (whitespace after `{`) stay
 * as written. Used ONLY to name the rule of a line already denied past the
 * brace budget — it never decides whether that line is allowed. NAMED CEILING
 * (BV-004): the escape is applied at every quote level, so a `{` inside
 * quotes reads as `\{`; the name can then be missing (budget deny instead) but
 * the line stays denied. REVISIT TRIGGER: a budget deny on a line whose rule
 * an operator expected to be named.
 *
 * @param {string} command
 * @returns {string}
 */
function withoutBraceExpansion(command) {
  return command.replace(/(?<![$\\])\{(?!\s)/g, '\\{');
}

/**
 * Charge `n` units to the hook's read budget; throws HookReadBudgetError
 * when it is spent.
 *
 * @param {number} n
 */
function chargeHookRead(n) {
  if (hookRead.startedAt === 0) hookRead.startedAt = performance.now();
  hookRead.work += n;
  if (hookRead.work > HOOK_READ_WORK || performance.now() - hookRead.startedAt - hookRead.waitedMs > HOOK_READ_MS || hookTimeLeft() <= 0) {
    throw new HookReadBudgetError('command not readable within the guard\'s read budget');
  }
}

/**
 * The stdin-shell data of a segment (blocker.pipedShellData), charged to the
 * read budget; data past the blocker's own pipe-read budget is unread and
 * fails closed the same way.
 *
 * @param {Array<object>} segment
 * @returns {string[]}
 */
function pipedData(segment) {
  const data = blocker.pipedShellData(segment);
  // Denied for its size, however much time is left: no time block (#2586).
  if (data.unreadable) throw Object.assign(new HookReadBudgetError('piped shell data not readable within the guard\'s read budget'), { deadline: false });
  chargeHookRead(1 + data.reduce((n, d) => n + d.length, 0) / 16);
  return data;
}

/** Nesting depth of `bash -c` / `eval` payloads the worktree-remove rule follows (#1789 M1). */
const MAX_PAYLOAD_DEPTH = 3;

/**
 * Whether one `git worktree remove` argument forces: `--force` or any
 * abbreviation git's option parser accepts (`--forc`, `--fo`, `--f` — #1789
 * H2), or a short-flag group carrying `f` (`-f`, `-ff`). `--` alone ends the
 * options, `--no-force` does not force.
 *
 * @param {string} text
 * @returns {boolean}
 */
function isForceArg(text) {
  if (text.length >= 3 && '--force'.startsWith(text)) return true;
  return /^-[a-zA-Z]+$/.test(text) && text.includes('f');
}

/**
 * Every `git worktree remove` in the command (#1789): whether it forces, the
 * directory it runs in (null when unknowable: an unreadable `cd`, an env prefix
 * or `--git-dir` that hides the repo, a substitution body, a `bash -c`/`eval`
 * payload), and its operand token. Every word is read by its TEXT, quoted or
 * not — the shell strips the quotes before git sees them, and `worktree remove`
 * takes no value option that a quoted word could be (H1). Payloads of
 * `bash|sh|zsh|dash|ksh -c` and `eval` are re-tokenized up to
 * MAX_PAYLOAD_DEPTH; a payload past the cap that mentions `worktree` yields an
 * unmeasurable call (fail-closed). `prune`, `list`, `add`, `move` are not
 * judged.
 *
 * `softenable` is false when a word may still expand (a hidden `--force`) or
 * the call names more than one target (#1881).
 *
 * @param {string} command
 * @param {string|null} cwd
 * @param {number} [depth]
 * @returns {Array<{ force: boolean, dir: string|null, operand: { text: string } | undefined, softenable: boolean }>}
 */
function findWorktreeRemoves(command, cwd, depth = 0) {
  const calls = [];
  const { calls: gitCalls, payloads } = walkGitSegments(command, cwd);
  // One more reading with braces and inline aliases expanded, never instead.
  if (/\{|alias\./i.test(command)) gitCalls.push(...walkExpandedCalls(command, cwd).calls.filter((c) => !c.oldDir));
  for (const { segment, index, dir } of gitCalls) {
    const { dir: gitDir, subAt } = gitGlobals(segment, index, dir);
    if (segment[subAt]?.text !== 'worktree' || segment[subAt + 1]?.text !== 'remove') continue;
    let force = false;
    let operand;
    let operands = 0;
    let seenDashDash = false;
    for (const t of argvWords(segment, subAt + 2)) {
      if (!seenDashDash && t.text === '--') { seenDashDash = true; continue; }
      if (!seenDashDash && t.text.startsWith('-') && t.text !== '-') {
        // #1888: `--{force,}` / `--forc{e,}` expand to `--force`; an option
        // word the shell may still expand counts as a possible force.
        if (isForceArg(t.text) || NON_LITERAL_WORD.test(t.text)) force = true;
        continue;
      }
      operands += 1;
      if (operand === undefined) operand = t;
    }
    // #1881 (Lead 7a security review): `--force` can hide in an expansion
    // (`$F`, `$(printf -- --force)`, a glob) or as a second operand. Only a
    // call whose every word is literal and that names at most one target may
    // have its "not measurable" verdict softened by the hook profile.
    const softenable = operands <= 1 && argvWords(segment, index).every((t) => !NON_LITERAL_WORD.test(t.text));
    calls.push({ force, dir: gitDir, operand, softenable });
  }
  for (const payload of payloads) {
    if (depth >= MAX_PAYLOAD_DEPTH) {
      if (/worktree/.test(payload)) calls.push({ force: false, dir: null, operand: { text: '<nested payload>' }, softenable: false });
      continue;
    }
    // A payload's directory is not tracked: unknown, so it is never "missing".
    calls.push(...findWorktreeRemoves(payload, null, depth + 1));
  }
  return calls;
}

/** #1789 — ignored roots whose loss the fleet cannot re-derive (mirrors worktree-abbau-pruefung.sh). */
const WORKTREE_VALUABLE_ROOTS = ['.orchestrator/runtime/fleet/', '.claude/', '.codex/', '.cursor/', '.pi/', '.orchestrator/'];

/**
 * Whether one IGNORED status path (relative to the worktree root) is worth
 * keeping: the fleet's train manifests, a harness STATE.md, a top-level
 * `.orchestrator/*.lock`, or an ignored directory that can contain one of them.
 *
 * @param {string} p
 * @returns {boolean}
 */
function isValuableIgnored(p) {
  if (p === '.orchestrator/runtime/fleet' || p.startsWith('.orchestrator/runtime/fleet/')) return true;
  if (/^\.(claude|codex|cursor|pi|orchestrator)\/STATE\.md$/.test(p)) return true;
  if (/^\.orchestrator\/[^/]+\.lock$/.test(p)) return true;
  return p.endsWith('/') && WORKTREE_VALUABLE_ROOTS.some((root) => root.startsWith(p));
}

/**
 * Why a call failed, for a deny reason: the Node error code (`ENOBUFS`,
 * `ETIMEDOUT`, `ENOENT`), else git's exit status, else the signal.
 *
 * @param {unknown} err
 * @returns {string}
 */
function failureCause(err) {
  const e = /** @type {{ code?: unknown, status?: unknown, signal?: unknown }} */ (err ?? {});
  if (typeof e.code === 'string') return e.code;
  if (typeof e.status === 'number') return `exit ${e.status}`;
  if (typeof e.signal === 'string') return e.signal;
  return 'unknown error';
}

/**
 * Whether two paths name the same directory, by identity (`dev` + `ino`), not
 * by spelling (#1829): on a case-insensitive APFS volume git prints the
 * on-disk spelling (`…/ProjectV2/09-zug`) while `fs.realpathSync` keeps the
 * input spelling (`…/projectv2/09-zug`), so a string compare called every
 * such worktree "no root". A failed stat throws — the caller stays fail-closed.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameDirectory(a, b) {
  const sa = fs.statSync(a, { bigint: true });
  const sb = fs.statSync(b, { bigint: true });
  return sa.dev === sb.dev && sa.ino === sb.ino;
}

/**
 * Judge the ignored entries of one worktree about to be removed without force
 * (#1789). Plain removal still deletes every gitignored file, so "clean" per
 * `git status` protects nothing. One read-only status call lists the ignored
 * entries; any failure, a timeout, or a path that is no worktree root is "not
 * measurable" — fail-closed, with the cause named (#1829: "no worktree root"
 * and "git call failed" were one message, which hid the case-spelling defect).
 * A listed worktree whose directory is gone is allowed (nothing on disk to lose).
 *
 * @param {string} target - absolute path of a listed worktree
 * @returns {null | { unmeasurable: string } | { valuable: string[] }} null = allow; `unmeasurable` = the cause
 */
function judgeWorktreeRemoval(target) {
  if (!fs.existsSync(target)) return null;
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, maxBuffer: GIT_MAX_BUFFER };
  let top;
  try {
    top = execFileSync(hookProgram('git', target), ['-C', target, 'rev-parse', '--show-toplevel'], opts).trim();
  } catch (err) {
    return { unmeasurable: `git rev-parse failed: ${failureCause(err)}` };
  }
  try {
    if (!sameDirectory(top, target)) return { unmeasurable: `no worktree root: git reports the toplevel as ${top}` };
  } catch (err) {
    return { unmeasurable: `stat failed: ${failureCause(err)}` };
  }
  let out;
  try {
    out = execFileSync(hookProgram('git', target), ['-C', target, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=traditional'], opts);
  } catch (err) {
    return { unmeasurable: `git status failed: ${failureCause(err)}` };
  }
  const fields = out.split('\0');
  const valuable = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    if (/[RC]/.test(entry.slice(0, 2))) i++; // rename/copy: the next field is the origin
    if (entry.startsWith('!! ') && isValuableIgnored(entry.slice(3))) valuable.push(entry.slice(3));
  }
  return valuable.length > 0 ? { valuable } : null;
}

/** git's fspathcmp folds case where the filesystem does (core.ignorecase defaults true there). */
const FOLD_PATH_CASE = process.platform === 'darwin' || process.platform === 'win32';
const pathKey = (p) => (FOLD_PATH_CASE ? p.toLowerCase() : p);
const realOrSelf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/**
 * Resolve a `git worktree remove` operand to the worktree git would remove,
 * mirroring git's `find_worktree()` (worktree.c, git 2.56): FIRST a unique
 * worktree whose path ENDS in the operand at a directory boundary
 * (`find_worktree_by_suffix` — so a bare name like `wt-a` matches
 * `/x/wt-a` from anywhere, #1789 H3), THEN the operand resolved against the
 * call's directory compared by real path (`find_worktree_by_path`).
 *
 * @param {string} dir - the call's directory (known)
 * @param {string} suffix - the operand as git receives it (after shell expansion)
 * @param {string} resolved - the operand resolved against `dir`
 * @returns {{ path: string } | { none: true } | { unmeasurable: true }}
 */
function findWorktreeLikeGit(dir, suffix, resolved) {
  let out;
  try {
    out = execFileSync(hookProgram('git', dir), ['-C', dir, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      maxBuffer: GIT_MAX_BUFFER,
    });
  } catch {
    return { unmeasurable: true };
  }
  const paths = out.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
  if (suffix.length > 0) {
    const bySuffix = paths.filter((p) => {
      const start = p.length - suffix.length;
      return (start === 0 || (start > 0 && p[start - 1] === '/')) && pathKey(p.slice(start)) === pathKey(suffix);
    });
    if (bySuffix.length === 1) return { path: bySuffix[0] };
  }
  const want = pathKey(realOrSelf(resolved));
  const byPath = paths.find((p) => pathKey(realOrSelf(p)) === want);
  return byPath === undefined ? { none: true } : { path: byPath };
}

/**
 * #1881 — a measured hit hidden behind an unknown call directory (`bash -c`,
 * `$(…)`, `git -C $X`, a variable `cd`). Escalate-only: the target is measured
 * from itself when the operand is absolute or `~`, else from the payload cwd,
 * and only a measured hit is returned. A clean or unmatched candidate returns
 * null, so the call stays "not measurable" (strict denies it, standard warns);
 * a wrong candidate directory can only add a deny, never an allow. Without
 * this, re-spelling a denied removal as `bash -c '…'` turned the deny into a
 * warning under the default profile (review 2026-10-31).
 *
 * @param {{ operand: { text: string } | undefined }} call
 * @param {string} cwd — the payload cwd
 * @returns {string|null} the measured deny label, or null
 */
function measuredHitBehindUnknownDir(call, cwd) {
  const text = call.operand?.text;
  if (typeof text !== 'string' || text.length === 0) return null;
  const cwdIndependent = path.isAbsolute(text) || text === '~' || text.startsWith('~/');
  const base = cwdIndependent ? path.sep : cwd;
  const resolved = literalDir(base, call.operand);
  if (resolved === null) return null;
  const found = cwdIndependent ? null : findWorktreeLikeGit(cwd, text, resolved);
  const target = cwdIndependent
    ? (fs.existsSync(resolved) ? resolved : null)
    : ('path' in found ? found.path : null);
  if (target === null) return null;
  const verdict = judgeWorktreeRemoval(target);
  if (verdict === null || !('valuable' in verdict)) return null;
  const more = verdict.valuable.length > 3 ? ` (+${verdict.valuable.length - 3} more)` : '';
  return `git worktree remove ${target} — would delete ignored ${verdict.valuable.slice(0, 3).join(', ')}${more}`;
}

/**
 * The deny verdict for the `git worktree remove` calls in the command, or null
 * when every one may run. A MEASURED hit (forced removal, valuable ignored
 * state) wins over an unmeasurable target anywhere in the command: only the
 * latter may be softened by the hook profile (#1881), so a softened first call
 * must never hide a measured second one.
 *
 * @param {string} command
 * @param {string} cwd
 * @returns {{ label: string, unmeasurable: boolean }|null}
 */
function unsafeWorktreeRemoval(command, cwd) {
  let unmeasurable = null;
  let hardUnmeasurable = null;
  // A call the profile may not soften (see findWorktreeRemoves) is a hard hit;
  // scanning goes on so a measured hit later in the command names the files.
  const notMeasurable = (call, shown, why) => {
    const label = `git worktree remove ${shown} — target not measurable (${why})`;
    // A git read the hook deadline cut short is never softened to a warn (re-review W3 of #1952).
    if (call.softenable && !hookRead.deadlineHit) unmeasurable ??= { label, unmeasurable: true };
    else hardUnmeasurable ??= { label, unmeasurable: false };
  };
  for (const call of findWorktreeRemoves(command, cwd)) {
    const resolved = literalDir(call.dir, call.operand);
    const shown = resolved ?? (call.operand?.text || '<no target>');
    if (call.force) {
      return { label: `git worktree remove --force ${shown} — force removal is the operator's: back up what you need from the worktree, then the operator runs it in their own terminal`, unmeasurable: false };
    }
    if (resolved === null) {
      const measured = measuredHitBehindUnknownDir(call, cwd);
      if (measured !== null) return { label: measured, unmeasurable: false };
      notMeasurable(call, shown, 'unreadable directory or operand');
      continue;
    }
    // `~` is expanded by the shell; git receives the expanded path.
    const suffix = call.operand.text.startsWith('~') ? resolved : call.operand.text;
    const found = findWorktreeLikeGit(call.dir, suffix, resolved);
    if ('unmeasurable' in found) { notMeasurable(call, shown, 'git worktree list failed'); continue; }
    if ('none' in found) {
      // No worktree matches: git refuses by itself. An existing directory that is
      // no listed worktree stays fail-closed, as before.
      if (fs.existsSync(resolved)) notMeasurable(call, shown, 'no worktree root');
      continue;
    }
    const verdict = judgeWorktreeRemoval(found.path);
    if (verdict === null) continue;
    if ('unmeasurable' in verdict) { notMeasurable(call, found.path, verdict.unmeasurable); continue; }
    const more = verdict.valuable.length > 3 ? ` (+${verdict.valuable.length - 3} more)` : '';
    return { label: `git worktree remove ${found.path} — would delete ignored ${verdict.valuable.slice(0, 3).join(', ')}${more}`, unmeasurable: false };
  }
  return hardUnmeasurable ?? unmeasurable;
}

/**
 * #1917 point 2: the blocker's `git checkout --` pattern also matches a
 * `git restore` worktree reset (for wave manifests). This rule reads and
 * measures restore resets itself, so `pathResetVerdict`'s whole-line match
 * must see checkout matches only — else every restore of a clean path would
 * be denied as "form not readable". The HEAD-fallback blocker (since
 * 534f571b) has the same `{ restore }` option and honours it, so both copies
 * judge alike. Only the unread-SEGMENT check (`hasUnreadResetSegment`) asks
 * with `restore: true` (UNREAD_SEGMENT_MATCH): it never sees `git checkout` /
 * `git restore` segments, so a readable `git restore` cannot reach its deny, while
 * `xargs git restore` gets the deny of its checkout twin (review R1).
 */
const RESET_RULE_MATCH = Object.freeze({ restore: false, onBudgetSpent: braceBudgetSpent });
const UNREAD_SEGMENT_MATCH = Object.freeze({ restore: true, onBudgetSpent: braceBudgetSpent });
/** The options of the G5 pattern-rule match (#1956 fix cycle 1: the brace budget's deny is named). */
const RULE_MATCH = Object.freeze({ onBudgetSpent: braceBudgetSpent });

/** A pathspec the guard cannot hand to `git status` as git would see it (#1834). */
const UNREADABLE_PATHSPEC = /[$`{]|^~/;

/**
 * Total ms for every git call the path-reset rule makes on one command line
 * (#1834 M4): the hook runs under a harness timeout of 5 s (Pi) or more with `--fail-closed`,
 * so three 3 s measurements against a slow repo would end in a kill instead of
 * a "not measurable" deny. Each call gets `min(3000, what is left)`; a spent
 * budget runs no further git.
 */
const PATH_RESET_BUDGET_MS = 3500;

/**
 * A git call killed by its `timeout` (#1917 point 8): execFileSync reports
 * ETIMEDOUT, or only the SIGTERM it sent.
 */
function timedOut(err) {
  return err?.code === 'ETIMEDOUT' || err?.signal === 'SIGTERM';
}

/** ms left on a path-reset budget, capped at the 3 s single-call timeout. */
function budgetLeft(budget) {
  // #2458: monotonic, a wall-clock jump must not spend or stretch this budget.
  return Math.min(3000, Math.floor(budget.deadline - performance.now()));
}

/**
 * Whether `dir` lies in a repository, read without git. A directory the same
 * line only creates (`git clone u r && cd r && …`) does not: a failed read there
 * says nothing about git. An unreadable directory counts as one.
 *
 * @param {string} dir
 * @returns {boolean}
 */
function holdsRepository(dir) {
  try {
    for (let at = fs.realpathSync(dir); ; at = path.dirname(at)) {
      if (fs.existsSync(path.join(at, '.git'))) return true;
      if (at === path.dirname(at)) return false;
    }
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

/** `HEAD`/`@` with reflog or peel suffixes: `HEAD@{0}`, `HEAD^{commit}`, `@^{tree}` (#1834 review). */
const HEAD_SPELLING = /^(HEAD|@)(@\{[^{}]*\}|\^\{[^{}]*\})+$/;

/**
 * Classify a checkout/restore ref against HEAD (#1834 review): `same` (no
 * ref, HEAD, or resolving to HEAD's commit — so `HEAD~0` or the checked-out
 * branch name cannot turn a measured discard into a warning), `foreign` (a literal ref naming
 * another or no commit — a warning), or `unknown` (not measurable — denied
 * for a reset): a ref the shell still expands (`"$(git rev-parse HEAD)"`, a
 * variable) is no "foreign" ref, and a HEAD spelling (`HEAD@{0}`,
 * `HEAD^{commit}`) that cannot be resolved read-only cannot be told apart from HEAD.
 *
 * An unknown directory and a spent time budget (#1834 M4) are `unknown`: an unresolved ref is never
 * read as "foreign", which would only warn.
 *
 * @param {string|null} ref
 * @param {string|null} dir
 * @param {{ deadline: number }} budget - the line's shared measurement budget
 * A rev-parse killed by its timeout, or not run because the budget is gone,
 * is `spent` (#1917 point 8): `unknown` with the deny text "time budget
 * spent", the text measurePathReset gives — and never `foreign`, which a
 * timed-out HEAD read beside a fast ref read used to produce.
 *
 * @returns {'same'|'foreign'|'unknown'|'spent'}
 */
function headRefKind(ref, dir, budget) {
  // #1940 point 3: git reads the ref `-` as `@{-1}` (the branch checked out
  // before). `rev-parse '-^{commit}'` fails, which read as `foreign` and only
  // warned — after `git checkout -b x` on the same line `@{-1}` is HEAD's
  // commit and the reset discards. Read as `@{-1}`, it is `unknown`: denied.
  if (ref === '-') return headRefKind('@{-1}', dir, budget);
  // `HEAD:` is the root tree of HEAD: the same content as the commit.
  if (/[^:]:$/.test(ref ?? '')) return headRefKind(ref.slice(0, -1), dir, budget);
  if (ref === null || ref === 'HEAD' || ref === '@') return 'same';
  // An empty ref (a value option at the end of the words, `-s` with nothing
  // after it) names no commit git would use: never `foreign`, which only warns.
  if (ref === '') return 'unknown';
  // git accepts no ref name with a leading `-`; rev-parse would read it as an option.
  if (ref.startsWith('-')) return 'unknown';
  const headSpelling = HEAD_SPELLING.test(ref);
  if (!headSpelling && NON_LITERAL_WORD.test(ref)) return 'unknown';
  // An unknown directory (a redirected git, a `source`, a payload) cannot tell
  // the checked-out branch from another ref: `unknown`, never `foreign` (MED-1).
  if (dir === null) return 'unknown';
  let spent = false;
  const read = (args) => {
    const left = budgetLeft(budget);
    if (left <= 0) { spent = true; return null; }
    try {
      const out = execFileSync(hookProgram('git', dir), ['-C', dir, ...args], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: left, maxBuffer: GIT_MAX_BUFFER,
      }).trim();
      return out.length > 0 ? out : null;
    } catch (err) {
      if (timedOut(err)) spent = true;
      return null;
    }
  };
  const head = read(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  // rev-parse knows `--end-of-options` only since git 2.30. An older git failed on it,
  // which read as `foreign` and only warned while the reset discarded the edit (#2581).
  // A ref with a leading `-` is refused above instead. A HEAD spelling keeps the option:
  // there the failure reads as `unknown`, and denying `HEAD@{1}` must not become a warning.
  const other = read(['rev-parse', '--verify', '--quiet', ...(headSpelling ? ['--end-of-options'] : []), `${ref}^{commit}`]);
  if (spent) return 'spent';
  if (budgetLeft(budget) <= 0 && (head === null || other === null)) return 'spent';
  if (head !== null && head === other) return 'same';
  // No answer to either read in a repository: nothing was measured.
  if (head === null && other === null && holdsRepository(dir)) return 'unknown';
  return headSpelling && (head === null || other === null) ? 'unknown' : 'foreign';
}

/**
 * Whether a merge-side reset changes ONLY conflicted files (#1917 point 3),
 * on the line's shared budget: `git ls-files --full-name -u -z -- <path>`
 * per path collects the unmerged files, then one `git status --porcelain=v1
 * -z` over the paths lists what is dirty. A file whose worktree column (Y)
 * is not blank would be overwritten — git 2.56.0 (2026-11-03): `git checkout
 * --ours -- dir/` and `git restore --ours dir/` restored the dirty,
 * non-conflicted `dir/b.txt` (` M`) and left the staged-only `dir/s.txt`
 * (`M `) alone. `conflicted` (every path has unmerged entries and every
 * worktree-dirty file under them is unmerged — a warning), `unmerged-free`
 * (otherwise — measured like a same-ref reset), `spent` (a read timed out or
 * the budget is gone), `unknown` (a read failed). A directory or path
 * measurePathReset cannot read is `unmerged-free`, so its own fail-closed
 * reason names it. Both reads print repository-root-relative paths.
 *
 * @param {{ paths: Array<{ text: string }>, pathsFromFile: boolean }} reset
 * @param {string|null} dir
 * @param {{ deadline: number }} budget
 * @returns {'conflicted'|'unmerged-free'|'spent'|'unknown'}
 */
function mergeConflictKind(reset, dir, budget) {
  if (dir === null || reset.pathsFromFile || reset.paths.some((t) => UNREADABLE_PATHSPEC.test(t.text))) return 'unmerged-free';
  const read = (args) => {
    const left = budgetLeft(budget);
    if (left <= 0) return { kind: 'spent' };
    try {
      return {
        out: execFileSync(hookProgram('git', dir), ['-C', dir, ...args], {
          encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: left, maxBuffer: GIT_MAX_BUFFER,
        }),
      };
    } catch (err) {
      return { kind: timedOut(err) || budgetLeft(budget) <= 0 ? 'spent' : 'unknown' };
    }
  };
  const unmerged = new Set();
  for (const p of reset.paths) {
    const r = read(['ls-files', '--full-name', '-u', '-z', '--', p.text]);
    if (r.kind) return r.kind;
    if (r.out.length === 0) return 'unmerged-free';
    // `<mode> <sha> <stage>\t<path>`, NUL-terminated; a path holds no NUL.
    for (const entry of r.out.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab !== -1) unmerged.add(entry.slice(tab + 1));
    }
  }
  const s = read(['status', '--porcelain=v1', '-z', '--untracked-files=no', '--', ...reset.paths.map((t) => t.text)]);
  if (s.kind) return s.kind;
  const fields = s.out.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    if (/[RC]/.test(entry.slice(0, 2))) i++; // rename/copy: the next field is the origin
    if (entry[1] !== ' ' && !unmerged.has(entry.slice(3))) return 'unmerged-free';
  }
  return 'conflicted';
}

/**
 * The walks of this hook call, kept so that the #2414 rules (flatGitCalls) read
 * what findPathResets already read without charging the read budget again.
 *
 * @type {Map<string, { calls: Array<object>, payloads: string[] }>}
 */
const expandedWalks = new Map();
const walkKey = (command, cwd) => `${cwd ?? ''}\0${command}`;

/**
 * walkGitSegments after brace expansion, plus one more reading per call that
 * defines its own alias (`git -c alias.co=checkout co -- a`, #1957).
 *
 * @param {string} command
 * @param {string|null} cwd
 * @returns {{ calls: Array<{ segment: Array<object>, index: number, dir: string|null }>, payloads: string[] }}
 */
function walkExpandedCalls(command, cwd) {
  const { calls, payloads } = walkGitSegments(command, cwd, { braces: true });
  const aliasCalls = calls.flatMap((call) => {
    const resolved = blocker.gitInlineAliasWords(call.segment.slice(call.index + 1), call.segment.slice(0, call.index));
    return resolved === null ? [] : [{ ...call, segment: [...call.segment.slice(0, call.index + 1), ...resolved] }];
  });
  const walk = { calls: [...calls, ...aliasCalls], payloads };
  expandedWalks.set(walkKey(command, cwd), walk);
  return walk;
}

/** `git checkout` options after which its operands name a branch, never a path. */
const CHECKOUT_BRANCH_OPTION = /^(?:-[^-]*[bBtdl]|--(?:orphan|track|detach)(?:=|$))/;

/**
 * A word git can read only as a path (#2583): `.`, `..`, a word starting with
 * `./`, `../`, `/` or `~/`, or one ending in `/`. git-check-ref-format(1) refuses
 * each as a branch or ref (rules 1, 4 and 6), and no form of gitrevisions(7)
 * spells it. A trailing slash does not count behind `:` (`HEAD:src/`, `:/text/` are
 * revisions) or beside an expansion.
 */
const PATH_ONLY_WORD = /^(?:\.\.?|(?:\.\.?|~)?\/.*|[^:$`{]+\/)$/s;

/**
 * `git checkout [<ref>] <path…>` with the `--` written out (#2414), so the
 * readers of the `--` form judge it unchanged; null when the call names no path
 * or the guard cannot tell. As in git, the first operand is a ref when it
 * resolves to one, otherwise every operand is a path.
 *
 * With two operands git never switches a branch (git 2.56.1, 2026-12-24):
 * `namesPath` is then true, and a call that cannot be measured is judged like
 * the `--` form. One operand sets it too when git can read the word only as a
 * path (PATH_ONLY_WORD, #2583: `git checkout .`). Any other single operand may
 * be a branch: `cd "$X" && git checkout main` must pass. NAMED CEILING (BV-004):
 * a word that starts with an expansion may be an option or nothing at all, so it
 * does not count as an operand here. REVISIT TRIGGER: a decision to judge such
 * words.
 *
 * `extraRead`: git is asked although a word is not literal (pathResetVerdict).
 *
 * @param {Array<{ text: string }>} words - argv after `checkout`
 * @param {string|null} dir
 * @param {{ deadline: number }} budget
 * @returns {{ spelled: Array<{ text: string }>, namesPath: boolean, extraRead: boolean }|null}
 */
function withPathSeparator(words, dir, budget) {
  if (words.some((t) => t.text === '--' || CHECKOUT_BRANCH_OPTION.test(t.text))) return null;
  const isOption = (t) => t !== undefined && t.text.startsWith('-') && t.text !== '-';
  // The word behind `--conflict` or `-U` is its value, neither ref nor path.
  const operands = words.flatMap((t, i) => (isOption(t) || (isOption(words[i - 1]) && blocker.takesNextWord(words[i - 1].text)) ? [] : [i]));
  // An abbreviated `--orphan` takes a new branch name, so its two words are no path.
  const namesPath = (operands.filter((i) => !/^[$`]/.test(words[i].text)).length > 1
    || (operands.length === 1 && PATH_ONLY_WORD.test(words[operands[0]].text))) && !words.some((t) => /^--orp?h?a?$/.test(t.text));
  const literal = !operands.some((i) => UNREADABLE_PATHSPEC.test(words[i].text));
  if (operands.length === 0 || (!namesPath && (dir === null || !literal))) return null;
  const left = budgetLeft(budget);
  const first = words[operands[0]].text;
  // git before 2.30 rejects `--end-of-options`: the ref then counts as a path, and a changed file is
  // denied. Without the option another branch would only warn there (#2581).
  const isRef = first === '-' || (dir !== null && left > 0
    && gitRead(dir, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${first}^{tree}`], left) !== null);
  const at = operands[isRef ? 1 : 0];
  if (at === undefined) return null;
  return { spelled: [...words.slice(0, at), { text: '--' }, ...words.slice(at)], namesPath, extraRead: !literal && dir !== null };
}

/**
 * Every path reset in the command (#1834): `git [globals] checkout [opts]
 * [<ref>] -- <path…>` and `git [globals] restore [opts] [<path…>]`, each with
 * the directory git runs in (null when unknowable, as for #1789: an unreadable
 * `cd`, a substitution body, a `bash -c`/`eval` payload) and its kind:
 * `same-ref` (no ref, HEAD, or a ref resolving to HEAD's commit — measured)
 * or `foreign-ref` (another commit or a merge side — warned). Words are read
 * by their text, quoted or not. A payload past MAX_PAYLOAD_DEPTH that names
 * `checkout` or `restore` yields an unmeasurable same-ref call (fail-closed).
 *
 * @param {string} command
 * @param {string|null} cwd
 * @param {{ deadline: number }} budget - the line's shared measurement budget
 * @param {number} [depth]
 * @returns {Array<{ verb: string, kind: 'same-ref'|'foreign-ref', ref: string|null, mergeSide: boolean, dir: string|null, paths: Array<{ text: string }>, pathsFromFile: boolean }>}
 */
function findPathResets(command, cwd, budget, depth = 0) {
  const resets = [];
  const { calls, payloads } = walkExpandedCalls(command, cwd);
  for (const { segment, index, dir } of calls) {
    const { dir: gitDir, subAt } = gitGlobals(segment, index, dir);
    const sub = segment[subAt]?.text;
    // #1944 point 5: a brace word past the expansion cap in the subcommand
    // slot, or after a discard verb, is not read — fail-closed, measured as
    // a path the shell still expands (measurePathReset: not measurable).
    const braceWord = segment.slice(index + 1).find((t) => t.braceUnreadable === true);
    if (braceWord !== undefined && (PATH_RESET_SUBS.has(sub) || segment[subAt]?.braceUnreadable === true)) {
      resets.push({ verb: PATH_RESET_SUBS.has(sub) ? sub : 'checkout', kind: 'same-ref', ref: null, mergeSide: false, dir: gitDir, paths: [braceWord], pathsFromFile: false, touchesWorktree: true, refUnreadable: false, refSpent: false });
      continue;
    }
    if (!PATH_RESET_SUBS.has(sub)) continue;
    const words = argvWords(segment, subAt + 1);
    // #1939: a forced discard (`git checkout -f`, `git switch -f`, `git
    // checkout-index -f`, `git rm -f`) is measured like a same-ref reset —
    // the whole tracked tree when it names no path (readForcedDiscard).
    const forced = sub === 'restore' ? null : blocker.readForcedDiscard(sub, words);
    if (sub !== 'checkout' && sub !== 'restore') {
      if (forced !== null) resets.push({ ...forced, kind: 'same-ref', dir: gitDir, touchesWorktree: true, refUnreadable: false, refSpent: false });
      continue;
    }
    // NAMED CEILINGS (BV-004, #1940 points 4 and 7, measured 2026-11-03):
    // (a) a git alias from a config file is not expanded — `co` is no
    // subcommand read here; an inline one (`git -c alias.co=checkout co --
    // a`) is read since #1957 (aliasCalls above). (b) Options from a variable or substitution (`O=--
    // pathspec-from-file=l; git checkout $O`, `git checkout $(…)`) are words
    // the shell builds later. (c) Options appended by xargs (`echo -- a |
    // xargs git checkout`) come from stdin. (d) Data piped into `su` (`echo
    // … | sudo su`): `su` is no stdin shell here, it reads a password — run
    // by root it does not. A loose text census of the 22,905 replay commands
    // (2026-11-03) matched 8 `-c alias.` lines, 5 `xargs git checkout|restore`
    // and 0 `| su` — text matches, not measured discards. REVISIT TRIGGER for
    // all four: a reported or replayed discard through the form.
    // The blocker's pure argv reader (#1917 point 2), shared with the wave
    // manifests. `git checkout [<ref>] <path>` without `--` is read
    // through withPathSeparator (#2414). `git checkout [<ref>] --pathspec-from-file=<f>`
    // is read with or without `--` (#1937) and, its list file unread, denied
    // as not measurable (measurePathReset) unless the ref is foreign — that
    // warns like `git checkout origin/main -- a`. NAMED CEILING (BV-004): its `worktree` field
    // (false only for an index-only `git restore --staged`) does not decide
    // the measured verdict — a `--staged` reset is measured like any other,
    // so a dirty worktree path denies it; treating it as harmless would
    // loosen the guard and is a decision not taken here. REVISIT TRIGGER: a
    // replay of `git restore --staged` denied on a dirty worktree path. It is
    // kept as `touchesWorktree` only to tell which restore resets the
    // manifest rule itself matches (pathResetVerdict, review cycle 2).
    let read = blocker.readPathReset(sub, words);
    let separated = null;
    if (read === null && forced === null && sub === 'checkout') {
      separated = withPathSeparator(words, gitDir, budget);
      if (separated !== null) read = blocker.readPathReset(sub, separated.spelled);
    }
    if (read === null) {
      if (forced !== null) resets.push({ ...forced, kind: 'same-ref', dir: gitDir, touchesWorktree: true, refUnreadable: false, refSpent: false });
      continue;
    }
    const { worktree: touchesWorktree, ...reset } = read;
    // A merge-side form (`-m`/`--ours`/`--theirs`/`-2`/`-3`/`--conflict=`
    // or `--conflict <style>`, #1917 point 3, #1925 points 8a/9a) only
    // takes another state on a CONFLICTED file; on any other
    // file it discards uncommitted work like a same-ref reset. So it warns
    // only when every file the reset would change is unmerged
    // (mergeConflictKind), and is otherwise measured. Not measurable (unknown directory, a path the shell
    // still expands, a failed or timed-out read) falls to measurePathReset,
    // which denies — fail-closed. NAMED CEILING (BV-004): a merge side with a
    // ref (`git checkout --ours main -- p`) is judged by the conflict alone.
    const conflict = reset.mergeSide ? mergeConflictKind(reset, gitDir, budget) : null;
    const refKind = conflict === 'conflicted' ? 'foreign'
      : conflict === 'spent' || conflict === 'unknown' ? conflict
        : headRefKind(reset.ref, gitDir, budget);
    const kind = refKind === 'foreign' ? 'foreign-ref' : 'same-ref';
    resets.push({ ...reset, kind, dir: gitDir, touchesWorktree, noSeparator: separated !== null, namesPath: separated?.namesPath, extraRead: separated?.extraRead, refUnreadable: refKind === 'unknown' || refKind === 'spent', refSpent: refKind === 'spent' });
  }
  for (const payload of payloads) {
    if (depth >= MAX_PAYLOAD_DEPTH) {
      if (/checkout|restore|switch|\brm\b|read-tree/.test(payload)) {
        resets.push({ verb: 'checkout', kind: 'same-ref', ref: null, mergeSide: false, dir: null, paths: [{ text: '<nested payload>' }], pathsFromFile: false, builtByPayload: true });
      }
      continue;
    }
    // A payload (xargs data, a `-c` string, `eval`) is read with no directory
    // on purpose; #2003 point 6: its reset is marked, so the deny names that
    // reason instead of an "unreadable directory" the guard never tried to read.
    for (const reset of findPathResets(payload, null, budget, depth + 1)) {
      resets.push(reset.dir === null ? { ...reset, builtByPayload: true } : reset);
    }
  }
  return resets;
}

/** The `git status --porcelain=v1` XY codes of an unmerged path (git-status(1)). */
const UNMERGED_STATUS = /^(?:DD|AU|UD|UA|DU|AA|UU)$/;

/**
 * Measure, read-only, whether a same-ref path reset would discard work
 * (#1834): `git status --porcelain=v1 -z -- <paths>` in the call's directory.
 * Untracked files are left out — resetting tracked content never touches
 * them; `reset.untracked` replaces that for `git stash -u`/`-a` (#2414). Fail-closed like #1789: an unknown directory, a pathspec the shell may
 * still expand, `--pathspec-from-file`, or a failing/timed-out status is "not
 * measurable", and so is a reset reached after the line's time budget is
 * spent (#1834 M4).
 *
 * @param {object} reset - one entry of findPathResets
 * @param {{ deadline: number }} budget - the line's shared measurement budget
 * @returns {{ dirty: string[], conflictsOnly: boolean } | { unmeasurable: string } | { clean: true }}
 *   `conflictsOnly` (#2580): every dirty entry is unmerged, staged deletions aside.
 */
function measurePathReset(reset, budget) {
  if (reset.dir === null) {
    return { unmeasurable: reset.builtByPayload ? 'built by xargs or a shell payload, its directory is not measured' : 'unreadable directory' };
  }
  const left = budgetLeft(budget);
  if (left <= 0) return { unmeasurable: 'time budget spent' };
  if (reset.refUnreadable) return { unmeasurable: reset.refSpent ? 'time budget spent' : 'ref not resolvable read-only' };
  if (reset.pathsFromFile) return { unmeasurable: '--pathspec-from-file' };
  if (reset.stdin) return { unmeasurable: '--stdin' };
  if (reset.paths.some((t) => UNREADABLE_PATHSPEC.test(t.text))) return { unmeasurable: 'path held in a variable or expansion' };
  // #1939: a forced switch / `checkout-index -f -a` measures every tracked file.
  const pathspec = reset.whole ? [] : ['--', ...reset.paths.map((t) => t.text)];
  let out;
  try {
    out = execFileSync(hookProgram('git', reset.dir), ['-C', reset.dir, 'status', '--porcelain=v1', '-z', ...(reset.untracked ?? ['--untracked-files=no']), ...pathspec], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: left, maxBuffer: GIT_MAX_BUFFER,
    });
  } catch (err) {
    // A timeout is the line's spent budget, named as the entry check names it (#1917 point 8).
    if (timedOut(err) || budgetLeft(budget) <= 0) return { unmeasurable: 'time budget spent' };
    return { unmeasurable: `git status failed: ${failureCause(err)}` };
  }
  const fields = out.split('\0');
  const dirty = [];
  let conflicts = 0;
  let others = 0;
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    if (/[RC]/.test(entry.slice(0, 2))) i++; // rename/copy: the next field is the origin
    if (UNMERGED_STATUS.test(entry.slice(0, 2))) conflicts++;
    else if (entry.slice(0, 2) !== 'D ') others++; // a staged deletion has nothing left to lose
    dirty.push(`${entry.slice(3)} (${entry.slice(0, 2).trim()})`);
  }
  return dirty.length > 0 ? { dirty, conflictsOnly: conflicts > 0 && others === 0 } : { clean: true };
}

/**
 * The deny reason of an index-only `git restore --staged` (#2389). It leaves the
 * working tree alone, so this must not name a form that overwrites it.
 */
const UNSTAGE_SAFE_WAY =
  'The command would only take the path(s) out of the index, but the guard cannot tell whose staging that is (PSA-003). To commit some files and leave the rest staged, name them instead: `git commit -m <message> -- <path>` takes these files as they are on disk. Do not copy the HEAD version over the file: that discards the changes. Or let the operator unstage them.';

/** The deny reason of a same-ref path reset, naming the safe way (#1834). */
const PATH_RESET_SAFE_WAY =
  'The path carries uncommitted changes another session may be building, or the guard cannot measure it (PSA-003, #1834). ' +
  'Save what you need first, then restore one file explicitly with `git show HEAD:<path> > <path>` (denied for targets of rule redirect-truncate-protected: ask the operator there), or let the operator commit or stash the changes in their own terminal.';

const HOOK_LOG_RE = /(?:^|\/)(\.orchestrator\/metrics\/(?:events|subagents|skill-invocations)\.jsonl)$/;
const HOOK_LOG_SAFE_WAY =
  'If Git still tracks this log and it keeps the tree dirty, take it out of Git instead: copy it to a place outside the repo, run `git rm --cached <path>` in the repo root, add it to `.gitignore`, commit both. The copy matters: a later branch switch, merge or pull can replace or delete the file.';

/**
 * The deny reason of a forced `git rm` whose measured changes are all merge
 * conflicts (#2580): the advice above would bring the file back. Text only.
 */
const CONFLICT_RM_WAY =
  'The path(s) are in a merge conflict, and the guard does not allow a forced `git rm` over uncommitted changes (PSA-003). To resolve the conflict by deleting, run it without the force flag: `git rm -- <path>` (keep other options such as `-r` or `--cached`; without `--cached` the file on disk goes too); git then still refuses to delete a locally modified file that is not in conflict. ' +
  'Look at `git diff HEAD -- <path>` first: `git rm` also deletes hand edits made after the conflict.';

/**
 * The deny reason when the line holds a brace word the guard does not read
 * (#2246): it names no git command, so the path-reset advice above does not fit.
 */
const UNREAD_COMMAND_WAY =
  'The line holds a brace word the guard cannot read (beside a substitution or parameter, or past the expansion cap), so it cannot rule out that the word builds a destructive git command (#1944, #1956). ' +
  'Write the words out, or move the substitution or parameter into its own statement.';

/**
 * #2249: unreadForcedDiscard's verdict for a here-doc whose `$( … )` or
 * backtick substitution closed before the body began (`x=$(cat <<E )`), and
 * the deny reason for it.
 */
const OPEN_HEREDOC = 'here-doc left open by its command substitution';
const OPEN_HEREDOC_LABEL = `unmeasurable command: ${OPEN_HEREDOC} — bash reads the lines after it as the body, zsh runs them as commands`;
const OPEN_HEREDOC_WAY =
  'A here-doc opened inside $( … ) or backticks is still open where the substitution closes, so bash reads the lines after it as the here-doc body and zsh runs them as commands; the guard cannot tell which shell runs the line (#2249). ' +
  'End the here-doc before the closing parenthesis: put `)` on its own line after the terminator.';

/**
 * The verdict of rule `git-checkout-discard` (#1834, ADR-0017 § Path reset):
 * a same-ref reset (`git checkout [HEAD] -- <path>`, `git restore [--staged]
 * <path>` without a foreign `--source`) is denied when a path carries
 * uncommitted changes or cannot be measured, and allowed with a notice when
 * every path is clean; a foreign-ref reset (`git checkout origin/main --
 * <path>`, `--ours`/`--theirs`/`-m`, `git restore --source=<ref>`) only warns
 * (HR-101: ~6 real ones a day). When the literal pattern (`git checkout --` in
 * every spelling commandMatchesBlocked reads) matches but this reader found no
 * same-ref checkout, the form is one it cannot see — denied, fail-closed.
 *
 * @param {string} command
 * @param {string} cwd
 * @param {string} pattern - the rule's pattern (`git checkout --`)
 * @returns {{ deny: string|null, notices: string[] }}
 */
/**
 * The text of one segment as the shell wrote it, quoted words re-quoted, so
 * commandMatchesBlocked judges it as it judges a whole line.
 *
 * @param {Array<{ text: string, quoted?: boolean }>} segment
 * @returns {string}
 */
function segmentText(segment) {
  return segment.map((t) => (t.quoted ? `'${t.text.replace(/'/g, `'\\''`)}'` : t.text)).join(' ');
}

/**
 * Whether a segment the reset reader does not read (#1834 review) carries the
 * rule's pattern: `xargs git checkout --`, `find … -exec git checkout -- {} +`.
 * The fallback deny is bound to the SEGMENT (guard-design.md: widening a
 * matcher without narrowing its bypass), so a readable clean reset elsewhere
 * on the line cannot lift it. A `git checkout` / `git restore` segment is read
 * by findPathResets and skipped here; any other `git` segment is judged
 * (#1925 point 2): `git bisect run git checkout -- a` and `git submodule
 * foreach git restore a` carry a nested reset findPathResets does not read.
 * `bash -c` / `eval` payloads are followed like there.
 *
 * @param {string} command
 * @param {string} pattern
 * @param {number} [depth]
 * @returns {boolean}
 */
function hasUnreadResetSegment(command, pattern, depth = 0) {
  const nested = (payload) => (depth >= MAX_PAYLOAD_DEPTH ? /checkout|restore/.test(payload) : hasUnreadResetSegment(payload, pattern, depth + 1));
  for (const segment of blocker.splitChainSegments(blocker.tokenizeCommand(command))) {
    // #1940: piped stdin-shell data and `env -S` payloads are followed like `bash -c`.
    chargeHookRead(segment.length);
    if (pipedData(segment).some(nested)) return true;
    for (const { verb, index, payloads = [] } of verbReadingsOf(segment)) {
      if (payloads.some(nested)) return true;
      if (verb === 'git') {
        // The subcommand as findPathResets finds it: redirect-free words, git globals skipped.
        const call = [...segment.slice(0, index + 1), ...argvWords(segment, index + 1)];
        const sub = call[gitGlobals(call, index, null).subAt]?.text;
        if (sub === 'checkout' || sub === 'restore') continue;
        // #1957: findPathResets reads the inline-alias reading too.
        const aliased = blocker.gitInlineAliasWords(call.slice(index + 1), segment.slice(0, index));
        const aliasCall = aliased === null ? null : [...call.slice(0, index + 1), ...aliased];
        const aliasSub = aliasCall?.[gitGlobals(aliasCall, index, null).subAt]?.text;
        if (aliasSub === 'checkout' || aliasSub === 'restore') continue;
      }
      if (DASH_C_SHELLS.has(verb) || verb === 'eval' || verb === 'trap') {
        const words = blocker.argvWordsWithoutRedirects(segment, index + 1);
        const payloads = verb === 'eval' ? [words.map((t) => t.text).join(' ')] : verb === 'trap' ? [trapAction(words)] : shellPayloads(verb, words);
        for (const payload of payloads) {
          if (payload === null) continue;
          if (depth >= MAX_PAYLOAD_DEPTH ? /checkout|restore/.test(payload) : hasUnreadResetSegment(payload, pattern, depth + 1)) return true;
        }
        continue;
      }
      if (blocker.commandMatchesBlocked(segmentText(segment), pattern, UNREAD_SEGMENT_MATCH)) return true;
    }
  }
  return false;
}

/** The git subcommands findPathResets reads (#1834 path resets, #1939 forced discards, #1944 read-tree). */
const PATH_RESET_SUBS = new Set(['checkout', 'restore', 'switch', 'checkout-index', 'rm', 'read-tree']);

/** Verbs that run their (quoted) argument words as a command line (#1939). */
const RUNNER_VERBS = new Set(['xargs', 'find', 'parallel', 'watch', 'flock']);

/**
 * The forced discard (#1939, blocker.readForcedDiscard) in a segment
 * findPathResets does not read, or null: a `git` word after the verb of a
 * non-git reading (`xargs git rm -f a`, `find … -exec git checkout-index -f {}
 * +`, `echo git checkout -f` — fail-closed like the checkout twin's scan), a
 * `git` word after `git bisect run` / `git submodule foreach`, and a quoted
 * word of a runner (RUNNER_VERBS, `git submodule foreach`) read as a command
 * line — then a direct `git` call in it counts too (`unread`). `bash -c` /
 * `eval` payloads are followed; findPathResets reads their direct git calls.
 * The git word of a reading findPathResets itself reads is skipped
 * (`caffeinate -i git checkout -f`: readings `git` and `checkout`).
 *
 * Data piped into a stdin shell (`echo 'xargs git rm -f a' | sh`) and `env
 * -S` payloads are followed like `bash -c` (#1940); their direct git calls
 * findPathResets reads (walkGitSegments payloads).
 *
 * NAMED CEILING (BV-004): quoted words of other verbs stay data (`git commit
 * -m "git rm -f x"`). REVISIT TRIGGER: a replay hit of a forced discard in a
 * quoted word that a command runs.
 *
 * @param {string} command
 * @param {boolean} [unread] - inside a runner's payload: direct git calls count
 * @param {number} [depth]
 * @returns {string|null} the form (`rm -f`, `checkout -f`, …)
 */
function unreadForcedDiscard(command, unread = false, depth = 0) {
  if (depth > MAX_PAYLOAD_DEPTH) return /checkout|switch|\brm\b|read-tree/.test(command) ? 'checkout -f' : null;
  const formAt = (words, at) => {
    const hit = formOf([{ text: 'git' }, ...words.slice(at + 1)]);
    if (hit !== null) return hit;
    // #1957: `xargs git -c alias.z='rm -f' z` — the inline alias resolved.
    const resolved = blocker.gitInlineAliasWords(words.slice(at + 1), words.slice(0, at));
    return resolved === null ? null : formOf([{ text: 'git' }, ...resolved]);
  };
  const formOf = (call) => {
    const { subAt } = gitGlobals(call, 0, null);
    const sub = call[subAt]?.text;
    if (!PATH_RESET_SUBS.has(sub) || sub === 'restore') return null;
    const rest = [];
    for (let k = subAt + 1; k < call.length; k++) {
      if (call[k].text === ';' || (call[k].text === '+' && call[k - 1]?.text === '{}')) break;
      rest.push(call[k]);
    }
    // A runner appends its arguments (`xargs git rm -f < list`): one
    // placeholder path stands for them, as in the blocker's restore twin.
    return blocker.readForcedDiscard(sub, [...rest, { text: '<runner argument>' }])?.verb ?? null;
  };
  // #1944 point 1: the line with its literal variable values substituted.
  for (const reading of literalVariableReadings(command)) {
    const hit = unreadForcedDiscard(reading, unread, depth + 1);
    if (hit !== null) return hit;
  }
  // #1944 point 5: read after brace expansion (`xargs {git,rm,-f}`), as findPathResets does.
  for (const segment of blocker.splitChainSegments(blocker.expandBraces(blocker.tokenizeCommand(command)))) {
    chargeHookRead(segment.length);
    // Reviews W3: a brace word not read (past the cap, or beside a
    // substitution) can build any command (`{g{i..i}t,r{m..m},-f,a.txt}"$E"`),
    // as the command word or behind any prefix (`env`, `caffeinate`, `arch`,
    // `npx`, …), so its raw text proves nothing. It is denied as not measurable
    // unless the segment's command word is a plain command that never runs its
    // arguments (the blocker's unreadBraceWord, shared with the pattern
    // matcher, #1956); git is not one of them.
    // NAMED CEILING (BV-004): a harmless such word behind any other command
    // (`sudo cp conf{,.$USER}`) is denied too. REVISIT TRIGGER: a real command
    // denied by this reading.
    // Re-read shell payloads can expose a here-doc that was quoted in the
    // original command and therefore invisible to the whole-command check.
    if (segment.some((t) => t.heredocOpen === true)) return OPEN_HEREDOC;
    const unreadBrace = blocker.unreadBraceWord(segment);
    if (unreadBrace !== undefined) return `unread brace word ${unreadBrace.text.slice(0, 40)}`;
    for (const data of pipedData(segment)) {
      const hit = unreadForcedDiscard(data, unread, depth + 1);
      if (hit !== null) return hit;
    }
    const readings = verbReadingsOf(segment);
    const envSplit = segment.some((t, k) => !t.quoted && /^(?:-[A-Za-z]*S|--split-string(?:=|$))/.test(t.text)
      && segment.slice(0, k).some((w) => !w.quoted && blocker.programName(w.text) === 'env'));
    for (const { payloads = [] } of readings) {
      for (const p of payloads) {
        // Fix cycle 1 (R-F5), narrowed in fix cycle 2 (item 4): env expands
        // `${NAME}` inside its `-S` string itself, so the value may be the
        // force. Denied only for an env -S payload whose git SUBCOMMAND word
        // is a discard verb and whose `${…}` word stands beside another
        // operand (`checkout ${F} other`); a lone `checkout ${BR}` is the
        // branch switch. NAMED CEILING (BV-004): `${…}` as the subcommand
        // (`git ${SUB} -f`) or as the lone operand stays unread. REVISIT
        // TRIGGER: a measured discard through either form.
        if (envSplit && p.includes('${')) {
          const hit = envVariableDiscard(p);
          if (hit !== null) return hit;
        }
        const hit = unreadForcedDiscard(p, unread, depth + 1);
        if (hit !== null) return hit;
      }
    }
    const readGit = new Set();
    let runner = false;
    for (const { verb, index } of readings) {
      if (verb !== 'git' || index < 0) continue;
      const call = [...segment.slice(0, index + 1), ...argvWords(segment, index + 1)];
      // #1955 (a2): a shell alias defined on the line runs words not read here.
      if (blocker.gitShellAliasRun(call.slice(index + 1).map((t) => t.text), segment.slice(0, index))) return 'shell alias';
      const sub = call[gitGlobals(call, index, null).subAt]?.text;
      if (sub === 'bisect' || sub === 'submodule') runner = true;
      else if (!unread) readGit.add(segment[index]);
    }
    for (const { verb, index } of readings) {
      if (index < 0) continue;
      if (DASH_C_SHELLS.has(verb) || verb === 'eval' || verb === 'trap') {
        const words = blocker.argvWordsWithoutRedirects(segment, index + 1);
        const payloads = verb === 'eval' ? [words.map((t) => t.text).join(' ')] : verb === 'trap' ? [trapAction(words)] : shellPayloads(verb, words);
        for (const payload of payloads) {
          const hit = payload === null ? null : unreadForcedDiscard(payload, unread, depth + 1);
          if (hit !== null) return hit;
        }
        continue;
      }
      if (RUNNER_VERBS.has(verb)) runner = true;
      const words = argvWords(segment, 0);
      for (let j = 0; j < words.length; j++) {
        if (blocker.programName(words[j].text) !== 'git' || readGit.has(words[j])) continue;
        const hit = formAt(words, j);
        if (hit !== null) return hit;
        // Two operands, or one path-only word, name a path without `--` too (withPathSeparator; no git read without a directory).
        const call = words.slice(j);
        const { subAt } = gitGlobals(call, 0, null);
        if (verb === 'xargs' && call[subAt]?.text === 'checkout' && withPathSeparator(call.slice(subAt + 1), null, { deadline: 0 }) !== null) return 'checkout [<ref>] <path>';
      }
    }
    if (!runner) continue;
    for (const tok of segment) {
      if (!tok.quoted || !/\s/.test(tok.text)) continue;
      const hit = unreadForcedDiscard(tok.text, true, depth + 1);
      if (hit !== null) return hit;
    }
  }
  return null;
}

/**
 * The discard an `env -S` payload's `${NAME}` word may hold (fix cycle 2,
 * item 4), or null: a git call whose subcommand word is `checkout`, `switch`,
 * `checkout-index` or `rm` with any `${…}` argument. env expands the word
 * itself, so `${F}` can be the force flag (`F=-f env -S 'git checkout ${F}'`,
 * review round 3): fail-closed, also when it is only a branch name.
 * NAMED CEILING (BV-004): `env -S 'git checkout ${BR}'` (a plain switch) is
 * denied too. REVISIT TRIGGER: a real command denied by this reading.
 *
 * @param {string} payload
 * @returns {string|null}
 */
function envVariableDiscard(payload) {
  for (const segment of blocker.splitChainSegments(blocker.tokenizeCommand(payload))) {
    chargeHookRead(segment.length);
    for (const { verb, index } of verbReadingsOf(segment)) {
      if (verb !== 'git' || index < 0) continue;
      const call = [...segment.slice(0, index + 1), ...argvWords(segment, index + 1)];
      const { subAt } = gitGlobals(call, index, null);
      const sub = call[subAt]?.text;
      if (sub === undefined || sub === 'restore' || !PATH_RESET_SUBS.has(sub)) continue;
      if (call.slice(subAt + 1).some((t) => t.text.includes('${'))) return `${sub} -f`;
    }
  }
  return null;
}

const ENV_ALIAS_REASON = 'git alias defined in the environment for a command the guard cannot follow';

/**
 * Does a segment of the line define a git alias in its leading environment for
 * a command the guard does not follow (#1957 fix cycle 3,
 * blocker.gitEnvAliasUnfollowed)? Only names the deny; the rule match is the
 * blocker's.
 *
 * @param {string} command
 * @returns {boolean}
 */
function envAliasUnfollowed(command) {
  return blocker.splitChainSegments(blocker.tokenizeCommand(command)).some((s) => blocker.gitEnvAliasUnfollowed(s));
}

function pathResetVerdict(command, cwd, pattern) {
  const patternMatched = blocker.commandMatchesBlocked(command, pattern, RESET_RULE_MATCH);
  const notices = [];
  let deny = null;
  let unmeasurable = null;
  let indexOnly = false;
  let unmeasurableIndexOnly = false;
  // #2580: stays true while every reset that denies is a forced rm of conflicts.
  let onlyConflictRm = true;
  const budget = { deadline: performance.now() + PATH_RESET_BUDGET_MS };
  const resets = findPathResets(command, cwd, budget);
  for (const reset of resets) {
    // A list-file reset names its paths in a file the hook does not read (#1937).
    const pathsShown = reset.whole ? '(every tracked file)' : reset.stdin ? '--stdin'
      : reset.pathsFromFile && reset.paths.length === 0 ? '--pathspec-from-file=<list>' : `-- ${reset.paths.map((t) => t.text).join(' ')}`;
    const unstages = reset.verb === 'restore' && reset.touchesWorktree === false;
    const shown = `git ${reset.verb}${unstages ? ' --staged' : ''}${reset.ref === null ? '' : ` ${reset.ref}`} ${pathsShown}`;
    if (reset.kind === 'foreign-ref') {
      notices.push(`${shown} sets the path(s) to another state (${reset.mergeSide ? 'a merge side' : `ref ${reset.ref}`}); uncommitted changes there are overwritten`);
      continue;
    }
    const verdict = measurePathReset(reset, budget);
    // #2414: without `--` and a ref the word may be a branch git creates from a
    // remote, so only a measured uncommitted change denies. A failed measurement
    // is reported, and denied when the call can only name paths.
    if (reset.noSeparator && reset.ref === null && !('dirty' in verdict)) {
      if ('clean' in verdict || (reset.dir !== null && !holdsRepository(reset.dir))) continue;
      if (!reset.namesPath) {
        notices.push(`git checkout ${reset.paths.map((t) => t.text).join(' ')} — not measurable (${verdict.unmeasurable}); if this names a file, its uncommitted changes are overwritten`);
        continue;
      }
    }
    if ('dirty' in verdict) {
      const more = verdict.dirty.length > 3 ? ` (+${verdict.dirty.length - 3} more)` : '';
      if (reset.verb !== 'rm -f' || !verdict.conflictsOnly) onlyConflictRm = false;
      if (deny === null) indexOnly = unstages;
      deny ??= `${shown} — uncommitted changes in ${verdict.dirty.slice(0, 3).join(', ')}${more}`;
    } else if ('unmeasurable' in verdict) {
      if (unmeasurable === null) unmeasurableIndexOnly = unstages;
      unmeasurable ??= `${shown} — path not measurable (${verdict.unmeasurable})`;
      onlyConflictRm = false;
    } else {
      notices.push(`${shown} — measured clean, nothing uncommitted is discarded`);
    }
  }
  // With a slow git the reads for a word that is not literal could leave the
  // rest of the line without time to be measured: denied instead.
  if (resets.some((r) => r.extraRead) && budgetLeft(budget) < 2000) unmeasurable ??= 'git checkout <ref> <path> — path not measurable (git answers too slowly)';
  // The restore twin (review R1): `xargs git restore` or `git bisect run git
  // restore a` is no reset findPathResets reads, as its checkout twin is not.
  // Asked only when the checkout match missed; denied when no readable
  // restore reset that the manifest rule itself matches (no source ref,
  // touches the worktree — the blocker's restoreDiscardsWorktree reading)
  // stands on the line, or an unread segment carries one. Review cycle 2: a
  // foreign-ref or index-only restore on the same line no longer lifts the
  // deny; a conflicted `git restore --ours a` still does (it is the match).
  const restoreMatched = !patternMatched && blocker.commandMatchesBlocked(command, pattern, UNREAD_SEGMENT_MATCH);
  const restoreExplained = resets.some((r) => r.verb === 'restore' && r.ref === null && r.touchesWorktree === true);
  if (deny === null && unmeasurable === null && (
    (patternMatched && (!resets.some((r) => r.kind === 'same-ref' && r.verb === 'checkout' && !r.noSeparator) || hasUnreadResetSegment(command, pattern)))
    || (restoreMatched && (!restoreExplained || hasUnreadResetSegment(command, pattern))))) {
    unmeasurable = envAliasUnfollowed(command) ? ENV_ALIAS_REASON
      : `${patternMatched ? 'git checkout -- <path>' : 'git restore <path>'} — form not readable, path not measurable`;
  }
  // #1939: a forced discard the reader cannot reach (`xargs git rm -f`, `find
  // … -exec git checkout -f \;`, `git bisect run git switch -f main`) is
  // denied, bound to its own segment.
  // #2246: an unread brace word holds no git call the guard saw; the verdict
  // says so (`unreadCommand`: 'brace', or 'heredoc' for #2249) instead of
  // naming a path reset.
  let unreadCommand = false;
  if (deny === null && unmeasurable === null) {
    const unread = unreadForcedDiscard(command);
    if (unread !== null) {
      unreadCommand = unread === OPEN_HEREDOC ? 'heredoc' : unread.startsWith('unread brace word') ? 'brace' : false;
      unmeasurable = unreadCommand === 'heredoc' ? OPEN_HEREDOC_LABEL
        : unreadCommand ? `unmeasurable command: ${unread} — it can expand to any command, a destructive git command included`
        : unread === 'shell alias' ? 'git -c alias.<name>=!<command> — runs a shell command the guard does not read, not measurable'
          : `git ${unread} — inside a command runner, path not measurable`;
    }
  }
  return { deny: deny ?? unmeasurable, notices: [...new Set(notices)], unreadCommand, indexOnly: deny !== null ? indexOnly : unmeasurableIndexOnly, conflictRm: deny !== null && onlyConflictRm };
}

// ---------------------------------------------------------------------------
// #2414 — whole-tree stash, whole-tree staging, skipped git hooks
// ---------------------------------------------------------------------------

/**
 * Per subcommand, the options whose value may be the NEXT word (`short`,
 * `long`) and the short ones with an attached value only (`attached`): a
 * message that reads `-n` or `--no-verify` is no flag.
 */
const VALUE_OPTIONS = {
  stash: { short: 'm', attached: '', long: ['--message', '--pathspec-from-file'] },
  add: { short: '', attached: '', long: ['--chmod', '--pathspec-from-file'] },
  commit: {
    short: 'mFCct',
    attached: 'uS',
    long: ['--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author', '--date', '--fixup', '--squash', '--cleanup', '--trailer', '--pathspec-from-file'],
  },
  push: { short: 'o', attached: '', long: ['--push-option', '--receive-pack', '--exec', '--repo'] },
};

/** `git stash` subcommands that take nothing out of the working tree. */
const STASH_FREE = new Set(['list', 'show', 'pop', 'apply', 'branch']);
/** A pathspec naming the whole directory or tree, and one that only excludes. */
const WHOLE_PATHSPEC = /^(?:(?:\.\/)*(?:\.\/?|\*\*?)|:|:(?:\/|\(top\))[.*]?)$/;
const EXCLUDE_PATHSPEC = /^:(?:[!^]|\(exclude\))/;

/**
 * Split the words after a VALUE_OPTIONS subcommand into options and operands.
 *
 * @param {'stash'|'add'|'commit'|'push'} sub
 * @param {Array<{ text: string }>} words
 * @returns {{ has: (letter: string|null, name: string, min?: number) => boolean, operands: Array<{ text: string }> }}
 *   `has`: the short letter or the long name was given; `min` is the length
 *   from which git accepts a prefix of the name as unique
 */
function readGitOptions(sub, words) {
  const { short, attached, long } = VALUE_OPTIONS[sub];
  const letters = new Set();
  const longs = [];
  const operands = [];
  for (let i = 0; i < words.length; i++) {
    const { text } = words[i];
    if (text === '--') { operands.push(...words.slice(i + 1)); break; }
    if (!text.startsWith('-') || text === '-') { operands.push(words[i]); continue; }
    if (text.startsWith('--')) {
      longs.push(text.split('=')[0]);
      if (!text.includes('=') && text.length > 3 && long.some((name) => name.startsWith(text))) i++;
      continue;
    }
    for (let k = 1; k < text.length; k++) {
      if (short.includes(text[k])) { if (k === text.length - 1) i++; break; }
      letters.add(text[k]);
      if (attached.includes(text[k])) break;
    }
  }
  const has = (letter, name, min = name.length) => letters.has(letter) || longs.some((l) => l.length >= min && name.startsWith(l));
  return { has, operands };
}

/** Whether the pathspecs leave the call on the whole directory or tree. */
function namesWholeTree(paths) {
  const included = paths.filter((t) => !EXCLUDE_PATHSPEC.test(t.text));
  return included.length === 0 || included.some((t) => WHOLE_PATHSPEC.test(t.text));
}

/**
 * Every git call of the line, shell payloads included, with its subcommand, the
 * words after it and its directory (null when unknown, as for a path reset).
 *
 * NAMED CEILING (BV-004): a call only a runner builds (`xargs git stash`, `find
 * … -exec git commit -n`), an alias from a config file and a payload nested past
 * MAX_PAYLOAD_DEPTH are not read. REVISIT TRIGGER: one of them in an incident.
 *
 * @param {string} command
 * @param {string|null} cwd
 * @param {number} [depth]
 * @returns {Array<{ sub: string|undefined, words: Array<{ text: string }>, dir: string|null, hooksPathOverridden: boolean, globals: Array<{ text: string }>, env: Array<{ text: string }>, builtByPayload: boolean }>}
 */
function flatGitCalls(command, cwd, depth = 0) {
  const { calls, payloads } = expandedWalks.get(walkKey(command, cwd)) ?? walkExpandedCalls(command, cwd);
  const out = calls.map(({ segment, index, dir }) => {
    const { dir: gitDir, subAt, hooksPathOverridden } = gitGlobals(segment, index, dir);
    return { sub: segment[subAt]?.text, words: argvWords(segment, subAt + 1), dir: gitDir, hooksPathOverridden, globals: segment.slice(index + 1, subAt), env: segment.slice(0, index), builtByPayload: depth > 0 };
  });
  if (depth < MAX_PAYLOAD_DEPTH) for (const payload of payloads) out.push(...flatGitCalls(payload, null, depth + 1));
  return out;
}

/** Whether every `git stash` call read on the line leaves the tree's uncommitted changes in place. */
function onlyFreeStashCalls(command, cwd) {
  const stashes = flatGitCalls(command, cwd).filter((c) => c.sub === 'stash');
  return stashes.length > 0 && stashes.every((c) => STASH_FREE.has(c.words[0]?.text));
}

/**
 * Rule `git-stash-whole-tree`: a `git stash [push|save]` that names no path
 * takes every uncommitted change of the tree, measured like a path reset
 * (measurePathReset). Which session made a change is not measurable from git,
 * so any uncommitted change is a hit; a clean tree is none.
 *
 * @param {string} command
 * @param {string} cwd
 * @returns {{ label: string, dir: string|null, unmeasurable?: true }|null}
 */
function wholeTreeStash(command, cwd) {
  const budget = { deadline: performance.now() + PATH_RESET_BUDGET_MS };
  let unmeasurable = null;
  for (const call of flatGitCalls(command, cwd)) {
    if (call.sub !== 'stash') continue;
    const first = call.words[0]?.text;
    const named = first !== undefined && !first.startsWith('-');
    if (named && first !== 'push' && first !== 'save') continue;
    const { has, operands } = readGitOptions('stash', named ? call.words.slice(1) : call.words);
    if (has('h', '--help')) continue;
    // The operands of `save` are the message, never a path.
    const paths = first === 'save' ? [] : operands;
    if (has(null, '--pathspec-from-file', 5) || !namesWholeTree(paths)) continue;
    const untracked = has('a', '--all', 4) ? ['--untracked-files=normal', '--ignored=traditional']
      : has('u', '--include-untracked', 4) ? ['--untracked-files=normal'] : undefined;
    const verdict = measurePathReset({ dir: call.dir, builtByPayload: call.builtByPayload, paths, whole: paths.length === 0, untracked }, budget);
    if ('dirty' in verdict) {
      const more = verdict.dirty.length > 3 ? ` (+${verdict.dirty.length - 3} more)` : '';
      return { label: `git stash without a path — takes every uncommitted change: ${verdict.dirty.slice(0, 3).join(', ')}${more}`, dir: call.dir };
    }
    if ('unmeasurable' in verdict) {
      unmeasurable ??= { label: `git stash without a path — tree not measurable (${verdict.unmeasurable})`, dir: call.dir, unmeasurable: true };
    }
  }
  return unmeasurable;
}

/**
 * Rule `git-add-all`: `git add -A|--all|.|:/` and `git commit -a` stage
 * whatever the tree holds. `git add -A <path>` names its files and is no hit.
 *
 * @param {string} command
 * @param {string} cwd
 * @returns {{ label: string, dir: string|null }|null}
 */
function wholeTreeStaging(command, cwd) {
  for (const { sub, words, dir } of flatGitCalls(command, cwd)) {
    if (sub !== 'add' && sub !== 'commit') continue;
    const { has, operands } = readGitOptions(sub, words);
    if (has(sub === 'add' ? 'n' : null, '--dry-run', 4)) continue;
    if (sub === 'commit') {
      if (has('a', '--all', 4)) return { label: 'git commit -a', dir };
      continue;
    }
    if (has(null, '--pathspec-from-file', 5)) continue;
    if (operands.length === 0 ? has('A', '--all', 4) : namesWholeTree(operands)) return { label: `git add ${operands[0]?.text ?? '-A'}`, dir };
  }
  return null;
}

/**
 * Whether a `core.hooksPath` value switches the hooks off by itself: it is empty
 * or names the null device in a POSIX or Windows spelling. Decided by the text,
 * never by the disk: Windows resolves `/dev/null` to `<drive>:\dev\null`, and a
 * directory of that name made the guard read the skip as a real hooks directory.
 *
 * @param {string} text
 * @returns {boolean}
 */
function namesNoHooks(text) {
  const slashed = text.replaceAll('\\', '/');
  return text === '' || /^(?:\/\/[.?]\/)?nul:?(?:\/|$)/i.test(slashed) || /^\/dev\/null(?:\/|$)/i.test(path.posix.normalize(slashed));
}

/**
 * Whether the hooks directory a call sets for itself (`-c core.hooksPath=<path>`,
 * the last one wins) runs hooks: `missing` when the value is empty or names no
 * directory (`/dev/null`), `unknown` when the guard cannot read it (an
 * expansion, `--config-env`, a relative path in an unknown directory). Git takes
 * a relative value from the top of the worktree, not from the call's directory.
 *
 * NAMED CEILING (BV-004): an existing directory without hooks counts as
 * `present`. REVISIT TRIGGER: a commit or push that skipped its hooks that way.
 *
 * @param {Array<{ text: string }>} globals - git's words before the subcommand
 * @param {string|null} dir
 * @returns {'present'|'missing'|'unknown'}
 */
function hooksPathState(globals, dir) {
  const at = globals.findLastIndex((t) => /^(?:--config-env=)?core\.hookspath=/i.test(t.text));
  if (at === -1 || globals[at - 1]?.text !== '-c') return 'unknown';
  return hooksPathValueState(globals[at].text.slice('core.hooksPath='.length), dir);
}

/** {@link hooksPathState} for the value itself, whichever channel set it. */
function hooksPathValueState(text, dir) {
  if (namesNoHooks(text)) return 'missing';
  const base = path.isAbsolute(text) || text.startsWith('~') ? path.sep : dir && (gitRead(dir, ['rev-parse', '--show-toplevel']) ?? dir);
  const target = literalDir(base, { text });
  if (target === null) return 'unknown';
  return fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() ? 'present' : 'missing';
}

/**
 * {@link hooksPathState} for `GIT_CONFIG_KEY_<n>=core.hooksPath` with its
 * `GIT_CONFIG_VALUE_<n>` in front of the git word, whatever `GIT_CONFIG_COUNT`
 * says (fail toward deny). A missing value is empty.
 *
 * NAMED CEILING (BV-004): a `GIT_CONFIG_*` variable exported by an earlier
 * statement, `GIT_CONFIG_PARAMETERS` and a config file named by
 * `GIT_CONFIG_GLOBAL` are not read. REVISIT TRIGGER: a hook skipped that way.
 *
 * @param {Array<{ text: string }>} env - the words before the git word
 * @param {string|null} dir
 * @returns {'present'|'missing'|'unknown'}
 */
function envHooksPathState(env, dir) {
  const states = env.map((t) => /^GIT_CONFIG_KEY_(\d+)=core\.hookspath$/i.exec(t.text)?.[1]).filter((n) => n !== undefined).map((n) => {
    const prefix = `GIT_CONFIG_VALUE_${n}=`;
    return hooksPathValueState(env.findLast((t) => t.text.startsWith(prefix))?.text.slice(prefix.length) ?? '', dir);
  });
  return ['missing', 'unknown'].find((s) => states.includes(s)) ?? 'present';
}

/**
 * Whether a `git config` call stores a hooks path that switches the hooks off
 * for every later call. Only the values {@link namesNoHooks} names: a directory
 * that does not exist yet is the normal first step of a hooks install.
 *
 * @param {Array<{ text: string }>} words - argv after `config`
 * @returns {boolean}
 */
function storesNoHooks(words) {
  if (words.some((w) => /^--(?:get|unset)/.test(w.text)) || /^(?:get|unset)$/.test(words[0]?.text ?? '')) return false;
  const value = words[words.findIndex((w) => /^core\.hookspath$/i.test(w.text)) + 1 || words.length]?.text;
  return value !== undefined && namesNoHooks(value);
}

/**
 * Rule `git-no-verify`: a `git commit` or `git push` told to skip the repo's
 * hooks, or a `git config` that switches them off (storesNoHooks). `git push -n` is `--dry-run` and no hit; a hooks directory the guard
 * cannot read only warns (`warnOnly`).
 *
 * @param {string} command
 * @param {string} cwd
 * @returns {{ label: string, dir: string|null, warnOnly?: true }|null}
 */
function skippedHooks(command, cwd) {
  let unread = null;
  for (const { sub, words, dir, hooksPathOverridden, globals, env } of flatGitCalls(command, cwd)) {
    if (sub === 'config' && storesNoHooks(words)) return { label: 'git config core.hooksPath <no hooks directory>', dir };
    if (sub !== 'commit' && sub !== 'push') continue;
    const state = hooksPathOverridden ? hooksPathState(globals, dir) : envHooksPathState(env, dir);
    if (state === 'missing') return { label: `git ${sub} with core.hooksPath=<no hooks directory>`, dir };
    if (state === 'unknown') unread ??= { label: `git ${sub} with a core.hooksPath the guard cannot read`, dir, warnOnly: true };
    if (readGitOptions(sub, words).has(sub === 'commit' ? 'n' : null, '--no-verify', 9)) return { label: `git ${sub} --no-verify`, dir };
  }
  return unread;
}

/** #2414 — the reader of each typed rule; each returns the first hit or null. */
const GIT_CALL_RULES = {
  'stash-whole-tree': wholeTreeStash,
  'add-whole-tree': wholeTreeStaging,
  'hooks-skipped': skippedHooks,
};

/**
 * The silent hookless case of #1732: a LINKED worktree whose relative
 * `core.hooksPath` (husky: `.husky/_`) does not exist in it, while the main
 * checkout has it. `.husky/_` is generated by `husky` (npm `prepare`), and
 * `ignore-scripts=true` keeps `npm ci` from creating it in a fresh worktree, so
 * every commit and push there runs no hook and says nothing (measured
 * 2026-10-22: a push went out without its pre-push full gate).
 *
 * Narrow on purpose — each condition that does not hold is an allow: no
 * hooksPath, an absolute or `~` one (a global setting), the directory exists, the
 * main checkout has none either (the repo installs no hooks), or this IS the main
 * checkout. Any git failure is an allow.
 *
 * @param {string} dir
 * @returns {{ hooksPath: string, worktree: string } | null}
 */
function missingWorktreeHooks(dir) {
  const hooksPath = gitRead(dir, ['config', '--get', 'core.hooksPath']);
  if (hooksPath === null || path.isAbsolute(hooksPath) || hooksPath.startsWith('~')) return null;
  const worktree = gitRead(dir, ['rev-parse', '--show-toplevel']);
  if (worktree === null || fs.existsSync(path.join(worktree, hooksPath))) return null;
  const commonDir = gitRead(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (commonDir === null) return null;
  const mainCheckout = path.dirname(commonDir);
  if (path.resolve(mainCheckout) === path.resolve(worktree)) return null;
  if (!fs.existsSync(path.join(mainCheckout, hooksPath))) return null;
  return { hooksPath, worktree };
}

/** Probe operator per redirect mode — see findMatchedRedirectEntry. */
const REDIRECT_PROBE_OPS = { truncate: '>', append: '>>', read: '<' };

/**
 * Identify WHICH resolved redirect entry a matched redirect-truncate rule hit,
 * so the deny reason can name the target (#983). redirectRuleMatches returns
 * only a boolean and its glob matcher is internal to command-blocker.mjs —
 * rather than duplicate the glob logic here (it would be the third copy), each
 * candidate target is re-probed through redirectRuleMatches with a minimal
 * single-redirect command. Resolved targets are guaranteed free of `$` and
 * backticks (those are reported `unresolved`), so the quoted probe round-trips
 * the target text exactly.
 *
 * `repoRoot` MUST be the same value the deciding redirectRuleMatches call used
 * (#988 T1): an absolute/`~` target only matches when the root is supplied, so
 * dropping it here would leave `hit === null` for exactly the targets the new
 * resolution added and the deny reason would silently fall back to the pattern.
 *
 * @param {object} rule — the redirect-truncate policy rule
 * @param {Array<{ target: string|null, mode: string, unresolved?: boolean }>} entries
 * @param {string} repoRoot — absolute repo root, forwarded to redirectRuleMatches
 * @returns {{ target: string, mode: string }|null}
 */
function findMatchedRedirectEntry(rule, entries, repoRoot) {
  for (const entry of entries) {
    if (entry.unresolved) continue;
    const op = REDIRECT_PROBE_OPS[entry.mode] ?? '>';
    const probe = `${op} "${entry.target.replace(/[\\"]/g, '\\$&')}"`;
    if (blocker.redirectRuleMatches(rule, probe, { repoRoot })) return entry;
  }
  return null;
}

/**
 * Expand a LEADING `$TMPDIR` / `${TMPDIR}` reference in an rm target token.
 *
 * The hook is a PreToolUse gate: it sees the raw, UNEXPANDED shell string.
 * `rm -rf "${TMPDIR}"scratch` therefore arrives as the token `${TMPDIR}scratch`,
 * which `path.isAbsolute()` reads as a RELATIVE path — so the #641 `wasAbsolute`
 * gate (correctly, on its own terms) refuses to match it against any /tmp-class
 * prefix, and the path is instead resolved against the PROJECT dir. A legitimate
 * temp cleanup is blocked (#935 cause 1). Substituting the value the shell would
 * have substituted, BEFORE absoluteness is judged, is the narrow fix.
 *
 * This does NOT by itself widen the safe set: the expansion result still has to
 * land under a CONFINED allowlist prefix (see resolveAllowlistPrefixes), so an
 * inherited `TMPDIR=/etc` expands to `/etc/...` and is still blocked (#642).
 *
 * Deliberately narrow: only TMPDIR, only in leading position, only when its
 * value is absolute, and byte-for-byte as the shell would splice it (no invented
 * separator — `TMPDIR=/tmp` + `${TMPDIR}x` really is `/tmpx`, not `/tmp/x`).
 * A generic env-expander would be a far larger attack surface.
 *
 * @param {string} targetPath
 * @returns {string}
 */
function expandTmpdirToken(targetPath) {
  const m = /^\$(?:TMPDIR\b|\{TMPDIR\})/.exec(targetPath);
  if (!m) return targetPath;
  // #1886 review — no os.tmpdir() fallback: with TMPDIR unset the shell expands
  // `$TMPDIR/usr` to `/usr`, not to the `/tmp/usr` the fallback would judge.
  const value = process.env.TMPDIR;
  if (!value || !path.isAbsolute(value)) return targetPath;
  return value + targetPath.slice(m[0].length);
}

/**
 * Canonicalise `absPath` by realpath-ing the deepest EXISTING ancestor and
 * re-attaching the non-existent suffix.
 *
 * `fs.realpathSync.native` throws ENOENT on a path that does not exist — which
 * is the NORMAL case here: `rm -rf` frequently targets something already gone,
 * and a policy prefix (`$TMPDIR` of another boot session) need not exist either.
 * The upward walk mirrors the identical pattern in hooks/enforce-scope.mjs
 * (SECURITY-REQ-03) rather than inventing a second one.
 *
 * Strict mode (#1886) propagates errors except genuinely missing suffixes.
 * By default, any other fs error → return the lexical input unchanged. That is the fail-safe
 * direction: the caller then compares lexically, i.e. exactly the pre-#935
 * behaviour, never a broader one.
 *
 * @param {string} absPath
 * @param {boolean} strict — propagate fs errors for containment checks (#1886)
 * @returns {string}
 */
function canonicalizeAncestors(absPath, strict = false) {
  let ancestor = absPath;
  const segments = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(ancestor);
      return segments.length ? path.join(real, ...segments.reverse()) : real;
    } catch (err) {
      // ENOENT: nothing at this level yet. ENOTDIR: a FILE sits in the chain.
      // In default mode both walk up; anything else (ELOOP, EACCES) → lexical.
      if (strict) {
        if (err?.code !== 'ENOENT') throw err;
        // An existing dangling symlink is an error, not a missing suffix (#1886).
        try {
          fs.lstatSync(ancestor);
          throw err;
        } catch (statErr) {
          if (statErr === err || statErr?.code !== 'ENOENT') throw statErr;
        }
      } else if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return absPath;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        if (strict) throw err;
        return absPath; // reached the fs root, nothing existed
      }
      segments.push(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

/**
 * Canonical LOCATION of an `rm` target.
 *
 * `rm -rf X` removes X ITSELF: when X is a symlink the link is unlinked and what
 * it points at is untouched. So the final segment must NOT be symlink-resolved —
 * only its parent chain. Resolving the leaf would be both wrong about what rm
 * does and unsafe: `<project>/link-to-tmp` would canonicalise to /private/tmp and
 * read as a safe temp target while the delete lands on project content.
 *
 * Canonicalising the parent chain keeps the judgement honest in both directions:
 *   - `/tmp/link-to-etc/x` canonicalises OUT of the temp allowlist → blocked.
 *     The pre-#935 literal prefix match allowed it (measured, real hole).
 *   - `$TMPDIR/x` and its `/private/var/folders/...` canonical spelling collapse
 *     onto the same string → both allowed, no literal-form guessing.
 *
 * @param {string} abs — already `path.normalize`d absolute path
 * @param {boolean} strict — propagate fs errors for containment checks (#1886)
 * @returns {string}
 */
function canonicalizeRmTarget(abs, strict = false) {
  const parent = path.dirname(abs);
  if (parent === abs) return abs; // filesystem root
  return path.join(canonicalizeAncestors(parent, strict), path.basename(abs));
}

/**
 * True when the shell, not the guard, decides which path `rm` gets (#1886).
 *
 * The guard collapses `..` lexically, while rm resolves it physically through a
 * symlink (`node_modules/link/../x` lands next to the link's target). `$` and
 * backticks can carry any path. A glob or brace in a directory segment can
 * expand to a symlink that rm then descends into. A glob in the FINAL segment
 * only names entries that rm unlinks, so that one stays allowed; a zsh `(`
 * never is, since a glob qualifier like `*(e:…:)` runs code.
 *
 * Census 2026-10-31 (M4, 7 days, 595 allowlisted recursive-rm operands):
 * 1 `..`, 3 `$`, 1 directory glob, 24 final-segment globs. The `..` case and
 * the directory glob were the review's own probes.
 *
 * Ceiling: the verdict reads the filesystem before the command runs. A command
 * that first creates the link or moves a directory into place (`ln -s`, `mv`)
 * and then removes through it is beyond any check of the command text.
 *
 * @param {string} effective — target after `$TMPDIR` expansion
 * @returns {boolean}
 */
function shellResolvedRmTarget(effective) {
  const segments = effective.split('/');
  if (segments.includes('..') || /[$`(]/.test(effective)) return true;
  return segments.slice(0, -1).some((s) => /[*?[{]/.test(s));
}

/**
 * Return true when a single path is a safe `rm -rf` target.
 *
 * Safe targets:
 *   - <base>/.orchestrator/tmp (any depth)
 *   - <base>/node_modules (any depth)
 *   - <base>/<state-dir>/filescopes (any depth) — plugin wave scope files (#1881)
 *   - /tmp/ (any depth)                    — agent-owned scratch
 *   - /private/tmp/ (any depth)            — macOS canonical /tmp
 *   - resolved os.tmpdir() / $TMPDIR (any depth), in either spelling
 *
 * <base> is the project root and the directory the shell runs the rm in
 * (#1886 review). A relative operand resolves against that directory, as rm
 * does; if it is unknown, a relative operand is never allowed.
 *
 * The /tmp-class prefixes come from the rule's optional `path-allowlist` and are
 * resolved at runtime here.
 *
 * @param {string} targetPath
 * @param {{ projectDir: string, dir: string|null, trustTmpdir: boolean }} where
 * @param {string[]} ruleAllowlist — `path-allowlist` entries (e.g. "/tmp/", "$TMPDIR")
 * @returns {boolean}
 */
function isRmPathAllowed(targetPath, { projectDir, dir, trustTmpdir }, ruleAllowlist = []) {
  if (!targetPath) return false;

  // Restore the shell's own substitution before judging absoluteness (#935),
  // only where nothing earlier on the line can have changed TMPDIR.
  const effective = trustTmpdir ? expandTmpdirToken(targetPath) : targetPath;
  if (shellResolvedRmTarget(effective)) return false;
  const wasAbsolute = path.isAbsolute(effective);
  if (!wasAbsolute && dir === null) return false;
  // A trailing `/` or `/.` makes rm follow a final symlink (#1886).
  const followsLeaf = /(?:\/|\/\.)$/.test(effective);

  // Project-relative safe dirs (independent of the rule allowlist).
  // Classification stays LEXICAL: never resolve a project-relative candidate
  // into the /tmp allowlist, otherwise a link pointing at /tmp would read as safe and
  // `rm -rf <that link>` — which destroys project content — would be allowed.
  const abs = wasAbsolute
    ? path.normalize(effective)
    : path.resolve(dir, effective);

  for (const base of new Set([projectDir || process.cwd(), dir].filter(Boolean))) {
    const safeProjectDirs = [
      path.join(base, '.orchestrator', 'tmp'),
      path.join(base, 'node_modules'),
      // #1881 — the per-agent wave scope files the plugin itself writes
      // (`<state-dir>/filescopes`, state dirs as in resolveStateDir()). Clearing
      // them after a wave was 30 of 219 rm-rf denials in 7 days.
      ...['.claude', '.codex', '.cursor', '.pi'].map((d) => path.join(base, d, 'filescopes')),
    ];
    for (const safe of safeProjectDirs) {
      if (abs === safe || abs.startsWith(safe + path.sep)) {
        try {
          // #1886 — constrain the directory chain rm follows to the lexical safe
          // suffix on the canonical base; a bare final symlink is only unlinked.
          // A base the line creates first (`mkdir -p x && cd x`) need not exist yet.
          const canonBase = canonicalizeAncestors(base, true);
          const canonSafe = path.join(canonBase, path.relative(base, safe));
          const canonTarget = followsLeaf
            ? canonicalizeAncestors(path.resolve(abs), true)
            : canonicalizeRmTarget(abs, true);
          return canonTarget === canonSafe || canonTarget.startsWith(canonSafe + path.sep);
        } catch {
          return false;
        }
      }
    }
  }

  // Rule-driven absolute prefixes (/tmp/, /private/tmp/, $TMPDIR).
  // Apply ONLY to targets that were ABSOLUTE in the command. A bare relative
  // target (e.g. "src/") is project-relative and must NEVER be allowlisted by a
  // /tmp prefix just because the project dir itself happens to live under /tmp
  // (the case on CI runners where os.tmpdir() === /tmp). #641.
  if (wasAbsolute) {
    // #1901 4b: the POSIX temp roots confine `$TMPDIR`; on Windows the real
    // temp dir (`C:\Users\x\AppData\Local\Temp`) sits under none of them.
    if (process.platform === 'win32' && ruleAllowlist.some((e) => e === '$TMPDIR' || e === '${TMPDIR}')
      && isWin32TempTarget(effective, { tmpdir: os.tmpdir(), realpath: fs.realpathSync.native })) return true;
    // Compare CANONICAL forms on both sides. Literal matching made the verdict
    // depend on which spelling of the same directory was typed (`/var/folders/…`
    // allowed, `/private/var/folders/…` blocked — #935 cause 2) and let a symlink
    // under /tmp launder a non-temp destination into the allowlist.
    let canonTarget;
    try {
      canonTarget = followsLeaf ? canonicalizeAncestors(abs, true) : canonicalizeRmTarget(abs, true);
    } catch (err) {
      // ENOENT is a dangling link on the way: the line may still create its target.
      if (followsLeaf || err?.code === 'ENOENT') return false;
      canonTarget = canonicalizeRmTarget(abs);
    }
    for (const prefix of resolveAllowlistPrefixes(ruleAllowlist)) {
      // The target must be the prefix dir itself or a descendant of it.
      if (canonTarget === prefix || canonTarget.startsWith(prefix + path.sep)) return true;
    }
  }

  return false;
}

/**
 * A Windows path as a case-folded forward-slash drive path (`c:/users/x`), the
 * MSYS spelling (`/c/users/x`) translated; null when it names no drive.
 *
 * @param {string} p
 * @returns {string|null}
 */
function win32PathKey(p) {
  let fwd = path.win32.normalize(p.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:')).replace(/\\/g, '/');
  fwd = fwd.replace(/\/+$/, '');
  return /^[a-zA-Z]:\//.test(fwd + '/') ? fwd.toLowerCase() : null;
}

/**
 * Is an absolute `rm -rf` target inside the Windows temp dir (#1901 4b)? The
 * roots are `tmpdir` and its real path; the target counts in its drive
 * (`C:/…`) and its MSYS (`/c/…`) spelling, compared case-insensitively as
 * NTFS does. Like the POSIX `$TMPDIR` confinement it must hold both as written
 * and after resolving the deepest existing ancestor, so a junction under Temp
 * cannot launder a target outside it. Injectable for tests: the hook cannot
 * run as win32 off Windows.
 *
 * @param {string} target
 * @param {{ tmpdir: string, realpath: (p: string) => string }} env
 * @returns {boolean}
 */
export function isWin32TempTarget(target, { tmpdir, realpath }) {
  const real = (p) => { try { return realpath(p); } catch { return null; } };
  const roots = [tmpdir, real(tmpdir)].map((r) => (r ? win32PathKey(r) : null)).filter(Boolean);
  const under = (key) => key !== null && roots.some((root) => key === root || key.startsWith(root + '/'));
  const lexical = win32PathKey(target);
  if (!under(lexical)) return false;
  // Deepest existing ancestor, resolved; the remainder appended lexically.
  let head = lexical;
  let rest = '';
  for (;;) {
    const resolved = real(head);
    if (resolved !== null) return under(win32PathKey(resolved + rest));
    const cut = head.lastIndexOf('/');
    if (cut <= 2) return false;
    rest = head.slice(cut) + rest;
    head = head.slice(0, cut);
  }
}

/**
 * Resolve the rule's `path-allowlist` entries into concrete absolute directory
 * prefixes. `$TMPDIR` expands to env.TMPDIR (if set) and os.tmpdir(); literal
 * paths are normalised. Trailing slashes are stripped for prefix comparison.
 *
 * Every prefix is emitted in BOTH its lexical and its canonical (realpath)
 * spelling, because the target it is compared against is canonicalised too
 * (see canonicalizeRmTarget) — and when realpath is unavailable both sides fall
 * back to lexical together, so the pair never drifts apart.
 *
 * @param {string[]} ruleAllowlist
 * @returns {string[]} normalised absolute prefixes (no trailing slash)
 */
function resolveAllowlistPrefixes(ruleAllowlist) {
  const out = new Set();
  const strip = (p) => path.normalize(p).replace(/[/\\]+$/, '');

  // Canonical macOS spellings are listed EXPLICITLY next to their symlink form:
  // /tmp → /private/tmp and /var/folders → /private/var/folders. A TMPDIR handed
  // to us already canonicalised (what fs.realpath returns on macOS) previously
  // failed this confinement check and contributed NO prefix at all, so EVERY
  // $TMPDIR target was blocked (#935 cause 2).
  const tempRoots = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders']
    .map((p) => path.normalize(p));
  const underTempRoot = (p) =>
    tempRoots.some((root) => p === root || p.startsWith(root + path.sep));

  // Operator-authored, VCS-reviewed policy literals (`/tmp/`, `/private/tmp/`).
  const add = (p) => {
    if (!p) return;
    const lex = strip(p);
    if (!lex) return;
    out.add(lex);
    const canon = strip(canonicalizeAncestors(lex));
    if (canon) out.add(canon);
  };

  // Environment-derived (`$TMPDIR`) — attacker-influencable, hence DOUBLE
  // confinement: the value must sit under a temp root both as written AND after
  // symlink resolution. Checking only the lexical form would let a `TMPDIR`
  // pointing at a symlink under /tmp (e.g. /tmp/evil → <project>) promote the
  // project itself to an allowlisted prefix (#642 confinement, extended).
  const addTemp = (p) => {
    if (!p || !path.isAbsolute(p)) return;
    const lex = strip(p);
    if (!lex || !underTempRoot(lex)) return;
    const canon = strip(canonicalizeAncestors(lex));
    if (!canon || !underTempRoot(canon)) return;
    out.add(lex);
    out.add(canon);
  };

  for (const entry of Array.isArray(ruleAllowlist) ? ruleAllowlist : []) {
    if (typeof entry !== 'string' || entry.length === 0) continue;
    if (entry === '$TMPDIR' || entry === '${TMPDIR}') {
      if (process.env.TMPDIR) addTemp(process.env.TMPDIR);
      addTemp(os.tmpdir());
      continue;
    }
    if (path.isAbsolute(entry)) add(entry);
  }

  return [...out];
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const input = await readStdin();
  if (!input) return emitAllow();

  // G1 — Bash, Monitor and PowerShell are gated
  if (!isShellCommandTool(input.tool_name) && input.tool_name !== 'PowerShell') return emitAllow();

  // G2 — command must be a non-empty string
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || command.length === 0) return emitAllow();

  const projectDir = resolveProjectDir();
  const sessionId = resolveSessionId(input);
  callSessionId = sessionId;

  // #995 — aggregated allow-with-notice channel. Warn-severity matches and
  // fail-visible markers accumulate here (stderr copies are kept for parity) and
  // flush ONCE, on the visible stdout channel, only after EVERY rule has been
  // evaluated. See flushNotices for why inline emitWarn would fail open.
  const notices = [];
  // A guard armed from HEAD (working-tree module unparseable) is a visible-channel
  // concern too: the DEGRADED banner rides stderr only, which exit-0 discards. The
  // stderr banner already fired once-per-session inside armGuard; surface it on
  // stdout so a degraded ALLOW is not silently indistinguishable from a healthy one.
  if (degradedLabels.length > 0) {
    notices.push(
      `${HOOK_NAME}: DEGRADED — guard module(s) loaded from HEAD, not your working tree ` +
        `(${degradedLabels.join(', ')}); uncommitted changes to them are NOT in effect. See #992.`
    );
  }

  // G3 — `allow-destructive-ops: true` no longer disarms the guard (#2089).
  // The instruction file is agent-writable (Edit, Write, sed -i, tee …) and
  // a change took effect on the next call for every session sharing the
  // checkout, so the key was an off switch the guarded agent could flip itself
  // — against profile-gate.mjs's "an agent-writable file may only relax, never
  // disarm". The scan stays only to TELL the operator the key is ignored and
  // which env switches do work; it never changes the verdict. readConfigFile
  // resolves CLAUDE.md, or AGENTS.md first under SO_PLATFORM=codex|pi, so the
  // warning covers both file names.
  //
  // Comment handling is kept from the bypass era (W4/F1b, #1162a): a key
  // inside `<!-- … -->` is not "present", and with an UNTERMINATED `<!--` the
  // scan reads nothing rather than guessing where the comment ends.
  try {
    const mdContent = await readConfigFile(projectDir);
    if (findUnterminatedComment(mdContent.split(/\r?\n/)) === null) {
      let inConfig = false;
      for (const line of preprocessBlockLinesNoDash(mdContent)) {
        // SSOT predicate (#968) — never re-derive this comparison.
        if (isSessionConfigHeading(line)) { inConfig = true; continue; }
        if (inConfig && /^## /.test(line)) break;
        if (!inConfig) continue;
        const m = line.match(/^\s*(?:-\s+\*\*)?allow-destructive-ops(?::\*\*)?\s*:\s*(\S+)/);
        if (m && m[1].toLowerCase() === 'true') {
          process.stderr.write(IGNORED_KEY_WARNING);
          break;
        }
      }
    }
  } catch {
    // No config file or parse error — nothing to warn about; the guard judges as always.
  }

  // #1900 — refuse PowerShell before POSIX analysis. A cmdlet allowlist cannot
  // establish safety because module autoload can execute additional code.
  if (input.tool_name === 'PowerShell') {
    return emitDeny('session-orchestrator: commands from the PowerShell tool are refused because the destructive-command rules can only read POSIX shell syntax. Run the command through the Bash tool (Git Bash) instead.');
  }

  // #2032 — a line past the blocker's size bound is denied before any reader
  // splits it: a reader that runs out of time or memory ends without a verdict,
  // and the harness then lets the command through.
  const oversized = blocker.oversizedCommand(command);
  if (oversized !== null) {
    return emitDeny(
      `pre-bash-destructive-guard blocked this command for safety (fail-closed): ${oversized}.`,
      'Split the command into smaller, simpler Bash calls and retry.'
    );
  }

  // #2249: a quote in the body can hide every following command from the
  // lexer. Judge its marker before loading any rules. Keep the event ID.
  const shellCwd = typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
  if (command.includes('<') && blocker.tokenizeCommand(command).some((token) => token.heredocOpen === true)) {
    return blockCommand(OPEN_HEREDOC_LABEL, 'git-checkout-discard', OPEN_HEREDOC_WAY, command, sessionId, {
      caseId: 'git-checkout-discard/unmeasurable',
      targetClass: classifyTarget(shellCwd, { projectDir }),
    });
  }

  // G4 — policy load (#972: floor/overlay merge, not first-hit-wins).
  // The plugin-root policy is the FLOOR; a cwd/projectDir policy is an OVERLAY
  // that can only add rules or escalate severity — an empty or malformed
  // consumer policy fails TO THE FLOOR instead of silently disarming the guard.
  // Only when NO usable policy exists at all does the guard keep its documented
  // fail-open (rules === null → emitAllow with a stderr warning).
  const { rules, warnings } = await loadEffectivePolicy({
    cwd: process.cwd(),
    projectDir,
    pluginRoot: resolvePluginRoot(),
    cache: _policyCache,
  });
  for (const warning of warnings) {
    process.stderr.write(`⚠ pre-bash-destructive-guard: ${warning}\n`);
  }
  // No usable policy anywhere → documented total fail-open. Flush any notice
  // already queued (a DEGRADED head-fallback notice), else a plain allow: the
  // policy-load warnings above stay stderr-only, as they always have.
  if (!Array.isArray(rules)) return flushNotices(notices);

  // G5 — rule evaluation
  // #1974 R1: the rules run as one function so a line past the brace budget
  // can be read once more without brace expansion, only to NAME the rule.
  // `command` is the reading the rules judge; `lineCommand` the line itself
  // (telemetry hash). That re-read skips warn rules: they cannot name a deny.
  const lineCommand = command;
  // #2090 — one profile for the whole call; effectiveSeverity() is the only
  // place that turns it (with the rule's or the case's class) into block/warn.
  const profile = resolveHookProfile();
  /**
   * #2090 — a block case measured `recoverable` under a profile that softens
   * it: the same visible warn channel policy `warn` rules use (stderr + the
   * aggregated allow-with-notice), plus a `warned` event carrying the class.
   * Collected while judging and written by flushSoftened() only when the line
   * as a whole ends allowed (fix pass 3): a later rule that denies the line
   * leaves only its `blocked` event and no softening text.
   *
   * @type {Array<{ id: string, meta: object }>}
   */
  const softenedCases = [];
  const emitSoftened = (id, meta = {}) => {
    softenedCases.push({ id, meta });
  };
  const flushSoftened = async () => {
    // The text itself goes out once, through the notice channel (emitWarn).
    for (const { id, meta } of softenedCases) {
      try {
        await emitEvent('orchestrator.destructive_guard.warned', {
          ...(sessionId ? { session_id: sessionId } : {}),
          rule: id,
          ...measurementFields(id, { ...meta, ruleClass: 'recoverable' }),
          command_hash: hashCommand(lineCommand),
        });
      } catch {
        // Best-effort — telemetry must never block or alter the guard decision.
      }
    }
  };
  const warnRecoverable = (id, label, consequence, meta = {}) => {
    const msg = `pre-bash-destructive-guard: ${label} (rule: ${id}) — allowed under hook profile ${profile}: ${consequence}`;
    notices.push(msg);
    emitSoftened(id, meta);
  };
  const evaluateRules = async (command, { unexpanded = false } = {}) => {
    // #2465: the line with the literal output of `$(echo …)` / `$(printf …)` in
    // its rm calls — one more reading for the rules that judge rm, never instead.
    const printedReadings = blocker.literalSubstitutionReadings(command);
    for (const rule of rules) {
      // #1956 fix cycle 1: the rules share the hook deadline too; a rule loop
      // past it would be killed by the harness, which lets the command through.
      if (hookTimeLeft() <= 0) throw new HookReadBudgetError('hook deadline spent before every rule ran');
      const { id, pattern, rationale = '' } = rule;
      // #1881/#2090 — the hook profile may soften a block rule to warn (strict
      // never does); per rule here, per measured case at the block sites below.
      const severity = effectiveSeverity({ ruleId: id, policySeverity: rule.severity, ruleClass: rule.class, profile });
      const caseSeverity = (ruleClass) => effectiveSeverity({ ruleId: id, policySeverity: severity, ruleClass, profile });
      // A policy `block` rule the profile softened by its class: every warn
      // branch below reports it as a `warned` event (#2090 fix pass).
      const softened = rule.severity === 'block' && severity === 'warn';

      // #983 — redirect-truncate rules are decided by redirect TARGET via
      // redirectRuleMatches, NEVER by the generic pattern path below: their
      // `pattern: ">"` substring-matches virtually every redirect (measured
      // interim FP: `bash -c 'echo a > b'` denied), so this branch must fully
      // shadow the pattern match for this rule class.
      if (rule.type === 'redirect-truncate') {
        const modes = new Set(
          Array.isArray(rule.modes) && rule.modes.length > 0 ? rule.modes : ['truncate']
        );
        const collected = blocker.extractRedirectTargets(command);
        const entries = collected.filter((e) => modes.has(e.mode));
        // Recursion-cap markers (#988 T2) carry `mode: null` by construction — a
        // bare `modes.has(e.mode)` filter drops them, which would make the new
        // marker unobservable here. Keep them alongside the mode-matching ones.
        const unresolved = collected.filter(
          (e) => e.unresolved && (e.mode === null || modes.has(e.mode))
        );
        // #2053 — a spent payload budget left targets UNREAD; a block rule
        // fails closed on it (parity with the pattern matcher). Decided below,
        // after the real match, so a readable protected target keeps its label.
        const budgetDeny =
          severity === 'block' && unresolved.some((e) => e.reason === 'budget-exhausted');
        if (unresolved.length > 0 && !budgetDeny) {
          // Variable/substitution operands are never match candidates (#641 FP
          // class) — surface them instead of guessing; never block on a guess.
          // Same for a payload subtree a recursion cap cut off: the cap stays,
          // its effect stops being silent.
          const reasons = [
            ...new Set(unresolved.map((e) => e.reason ?? 'variable/substitution')),
          ].join(', ');
          // #995 — the #988-T2 recursion-cap marker used to reach stderr only, so
          // under exit-0 a budget-exhausted command (`bash <33×-c>` hiding
          // `> CLAUDE.md`) allowed with an INVISIBLE notice. Aggregate onto the
          // visible channel; keep the stderr copy for parity.
          const msg = `pre-bash-destructive-guard: unresolved redirect target (${reasons}) — not matched (fail-visible)`;
          process.stderr.write(`⚠ ${msg}\n`);
          notices.push(msg);
        }
        if (!blocker.redirectRuleMatches(rule, command, { repoRoot: projectDir })) {
          if (budgetDeny) await blockCommand(PAYLOAD_BUDGET_LABEL, id, PAYLOAD_BUDGET_REASON, lineCommand, sessionId, { caseId: `${id}/budget-exhausted` });
          continue;
        }
        if (severity !== 'block') {
          const msg = `pre-bash-destructive-guard: redirect target matched (rule: ${id}) — ${rationale}`;
          notices.push(msg); // #995 — visible on the allow-with-notice channel
          if (softened) emitSoftened(id, { targetClass: 'protected-file' });
          else process.stderr.write(`⚠ ${msg}\n`);
          continue;
        }
        // Reason stays short (stdout-budget): operator + target, never the command.
        const hit = findMatchedRedirectEntry(rule, entries, projectDir);
        const label = hit ? `${REDIRECT_PROBE_OPS[hit.mode] ?? '>'} ${hit.target}` : pattern;
        // #2090 — per-case class, measured only here on the would-block path.
        // The harness-memory rule and every other redirect rule stay as classed.
        const measured = id === 'redirect-truncate-protected' && !unexpanded
          ? redirectCaseClass(rule, command, projectDir, shellCwd)
          : { ruleClass: rule.class, files: [] };
        if (caseSeverity(measured.ruleClass) === 'warn') {
          const files = measured.files.join(', ');
          warnRecoverable(id, `'${label}'`,
            `${files} is tracked and has no uncommitted changes, so HEAD still holds its content and \`git restore ${files}\` brings it back (the operator runs that restore: this guard denies it on a file with changes).`,
            { targetClass: 'protected-file' });
          continue;
        }
        const hookLog = id === 'redirect-truncate-protected' && hit?.target.match(HOOK_LOG_RE)?.[1];
        const reason = hookLog ? `${rationale} ${HOOK_LOG_SAFE_WAY.replace('<path>', hookLog)}` : rationale;
        // #2090 — a matched denylist target is a protected file by definition.
        await blockCommand(label, id, reason, lineCommand, sessionId, { targetClass: 'protected-file', ruleClass: measured.ruleClass });
        continue; // unreachable (blockCommand never returns) — kept for clarity
      }

      // #1401 — path-delete rules are decided by the DELETE/RENAME operand via
      // firstDeniedDeleteTarget, never by the generic pattern path below (same
      // full-shadow contract as redirect-truncate above: this rule's `pattern` is
      // a human-readable label, and routing it through commandMatchesBlocked
      // would match either nothing or every `rm`).
      //
      // Why a second surface at all: the redirect rule answers "what does this
      // command WRITE". Nothing answered "what does it REMOVE" — so `rm -f
      // .orchestrator/metrics/events.jsonl.1` was ALLOWED while `> ` on the same
      // file was DENIED (measured 2026-09-19, #1401: 53,896 ledger lines lost).
      if (rule.type === 'path-delete') {
        const collected = blocker.extractDeleteTargets(command);
        const cutOff = collected.filter(
          (e) => e.unresolved && (e.reason === 'budget-exhausted' || e.reason === 'depth-exceeded')
        );
        // #2053 — same fail-closed budget as the redirect branch above.
        const budgetDeny = severity === 'block' && cutOff.some((e) => e.reason === 'budget-exhausted');
        if (cutOff.length > 0 && !budgetDeny) {
          // A recursion cap that drops payloads silently is a bypass, not a cap
          // (#988 T2) — surface it on the VISIBLE channel (#995).
          //
          // Deliberately NARROWER than the redirect branch above, which also
          // surfaces `variable/substitution` operands: `rm -rf "$WORK"` is the
          // ORDINARY spelling of a temp cleanup, so notifying on it would fire on
          // a large share of benign commands and train the operator to ignore the
          // channel (host-resources.md § HR-101 — a signal may only warn if it is
          // rare). A cut-off marker, by contrast, needs 32+ payload segments or
          // 3 levels of nesting: pathological by construction. Unresolved
          // operands stay fail-visible on stderr below and never block; a spent
          // budget blocks under a block rule (#2053), past-depth stays a notice
          // (ceiling: ADR-0017 § #2053).
          const reasons = [...new Set(cutOff.map((e) => e.reason))].join(', ');
          const msg = `pre-bash-destructive-guard: delete-target traversal cut off (${reasons}) — not matched (fail-visible)`;
          process.stderr.write(`⚠ ${msg}\n`);
          notices.push(msg);
        }
        const unresolvedOperands = collected.filter(
          (e) => e.unresolved && e.reason === 'variable/substitution'
        );
        if (unresolvedOperands.length > 0) {
          process.stderr.write(
            `ℹ pre-bash-destructive-guard: ${unresolvedOperands.length} delete target(s) carry a variable/substitution — not matched (rule: ${id})\n`
          );
        }
        const hit = [collected, ...printedReadings.map((text) => blocker.extractDeleteTargets(text))]
          .map((entries) => blocker.firstDeniedDeleteTarget(rule, entries, { repoRoot: projectDir })).find(Boolean);
        if (!hit) {
          if (budgetDeny) await blockCommand(PAYLOAD_BUDGET_LABEL, id, PAYLOAD_BUDGET_REASON, lineCommand, sessionId, { caseId: `${id}/budget-exhausted` });
          continue;
        }
        if (severity !== 'block') {
          const msg = `pre-bash-destructive-guard: protected delete target matched (rule: ${id}) — ${rationale}`;
          notices.push(msg);
          if (softened) emitSoftened(id, { targetClass: 'protected-file' });
          else process.stderr.write(`⚠ ${msg}\n`);
          continue;
        }
        // Reason stays short (stdout-budget): verb + target, never the command.
        // The policy `rationale` is long by design (it carries the measurement
        // trail); blockCommand puts only its first line in the systemMessage.
        await blockCommand(`${hit.verb} ${hit.target}`, id, rationale, lineCommand, sessionId, { targetClass: 'protected-file' });
        continue; // unreachable (blockCommand never returns) — kept for clarity
      }

      // #1732 — a `git commit`/`git push` that would run WITHOUT the repo's hooks,
      // because a linked worktree lacks the generated hooks directory. Decided by
      // the git call's directory and the repo's hooksPath, never by the generic
      // pattern path below (its `pattern` is a label). An unknown directory is
      // not judged.
      if (rule.type === 'hooks-path-missing') {
        const cwd = typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
        let hit = null;
        // #1736 — up to three git reads per directory; `git commit && git push`
        // in one worktree measures it once.
        const measured = new Map();
        for (const call of findHookedGitCalls(command, cwd)) {
          if (call.dir === null) continue;
          if (!measured.has(call.dir)) measured.set(call.dir, missingWorktreeHooks(call.dir));
          const missing = measured.get(call.dir);
          if (missing) { hit = { ...missing, subcommand: call.subcommand }; break; }
        }
        if (!hit) continue;
        const label = `git ${hit.subcommand} in ${hit.worktree} — core.hooksPath ${hit.hooksPath} is missing there`;
        if (severity !== 'block') {
          const msg = `pre-bash-destructive-guard: ${label} (rule: ${id}) — ${rationale}`;
          notices.push(msg);
          if (softened) emitSoftened(id, { targetClass: classifyTarget(hit.worktree, { projectDir }) });
          else process.stderr.write(`⚠ ${msg}\n`);
          continue;
        }
        await blockCommand(label, id, rationale, lineCommand, sessionId, { targetClass: classifyTarget(hit.worktree, { projectDir }), ruleClass: rule.class });
        continue; // unreachable (blockCommand never returns) — kept for clarity
      }

      // #1789 — a `git worktree remove` that would take gitignored state
      // (STATE.md, handover, fleet train manifests) with it, or any forced one.
      // Decided per call by its target, never by the generic pattern path below
      // (its `pattern` is a label). Unlike #1732, an unreadable target is a hit:
      // a removal the guard cannot judge is the dangerous direction.
      if (rule.type === 'worktree-remove-unsafe') {
        const cwd = typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
        const hit = unsafeWorktreeRemoval(command, cwd);
        if (hit === null) continue;
        const { label } = hit;
        // #1881 — the profile may soften only an UNMEASURABLE target (110 of 136
        // denials in 7 days); a measured hit keeps the policy severity.
        // #2090: both cases stay `irreversible` — a removal deletes files no git
        // command restores; only the RELAXED_WARN_RULES case moves.
        const removalSeverity = hit.unmeasurable
          ? effectiveSeverity({ ruleId: id, caseId: 'unmeasurable', policySeverity: rule.severity, ruleClass: 'irreversible', profile })
          : rule.severity;
        if (removalSeverity !== 'block') {
          const msg = `pre-bash-destructive-guard: ${label} (rule: ${id}) — ${rationale}`;
          process.stderr.write(`⚠ ${msg}\n`);
          notices.push(msg);
          continue;
        }
        await blockCommand(label, id, rationale, lineCommand, sessionId, { caseId: hit.unmeasurable ? `${id}/unmeasurable` : id });
        continue; // unreachable (blockCommand never returns) — kept for clarity
      }

      // #1834 — path resets (`git checkout [<ref>] -- <path>`, `git restore`)
      // are decided by a read-only measurement of the paths, not by the literal
      // pattern alone: a same-ref reset is denied only over uncommitted changes
      // (or when unmeasurable), a foreign-ref reset only warns. The rule stays
      // untyped so wave manifests keep `git checkout --` (#1509, PSA-007).
      if (id === 'git-checkout-discard') {
        const cwd = typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
        const verdict = pathResetVerdict(command, cwd, pattern);
        for (const notice of verdict.notices) {
          const msg = `pre-bash-destructive-guard: ${notice} (rule: ${id})`;
          process.stderr.write(`⚠ ${msg}\n`);
          notices.push(msg);
        }
        if (verdict.deny === null) continue;
        if (severity !== 'block') {
          const msg = `pre-bash-destructive-guard: ${verdict.deny} (rule: ${id}) — ${rationale}`;
          notices.push(msg);
          if (softened) emitSoftened(id, { targetClass: classifyTarget(cwd, { projectDir }) });
          else process.stderr.write(`⚠ ${msg}\n`);
          continue;
        }
        const way = verdict.unreadCommand === 'heredoc' ? OPEN_HEREDOC_WAY : verdict.unreadCommand ? UNREAD_COMMAND_WAY
          : verdict.indexOnly ? UNSTAGE_SAFE_WAY : verdict.conflictRm ? CONFLICT_RM_WAY : PATH_RESET_SAFE_WAY;
        await blockCommand(verdict.deny, id, way, lineCommand, sessionId, {
          targetClass: classifyTarget(cwd, { projectDir }),
          ...(verdict.unreadCommand ? { caseId: `${id}/unmeasurable` } : {}),
        });
        continue; // unreachable (blockCommand never returns) — kept for clarity
      }

      // #2414 — whole-tree stash (measured), whole-tree staging, skipped hooks:
      // decided per git call by its argv; the rule's `pattern` is a label.
      if (Object.hasOwn(GIT_CALL_RULES, rule.type ?? '')) {
        const hit = GIT_CALL_RULES[rule.type](command, shellCwd);
        if (hit === null) continue;
        const meta = {
          targetClass: classifyTarget(hit.dir ?? shellCwd, { projectDir }),
          ruleClass: rule.class,
          ...(hit.unmeasurable ? { caseId: `${id}/unmeasurable` } : {}),
        };
        if (severity !== 'block' || hit.warnOnly) {
          // #1974 R1: on the unexpanded re-read only a block names the deny.
          if (unexpanded) continue;
          const msg = `pre-bash-destructive-guard: ${hit.label} (rule: ${id}) — ${rationale}`;
          notices.push(msg);
          if (!softened) process.stderr.write(`⚠ ${msg}\n`);
          emitSoftened(id, meta);
          continue;
        }
        await blockCommand(hit.label, id, rationale, lineCommand, sessionId, meta);
        continue; // unreachable (blockCommand never returns) — kept for clarity
      }

      // The rm-rf-destructive rule also fires for recursive+force rm flag variants
      // the literal "rm -rf" pattern misses (`rm -r -f`, `rm -fr`) — #641 gap closure.
      // #1944 point 1: each literal-variable reading is matched too (union).
      const matches = (text) => blocker.commandMatchesBlocked(text, pattern, RULE_MATCH)
        || (id === 'rm-rf-destructive' && commandHasRecursiveForceRm(text));
      const variableReadings = literalVariableReadings(command);
      const matched = [command, ...variableReadings].some(matches);
      const matchedPrinted = id === 'rm-rf-destructive' ? printedReadings.filter(matches) : [];
      const ruleAllowlist = Array.isArray(rule['path-allowlist']) ? rule['path-allowlist'] : [];
      // Allowed only if allowed in every directory the shell may be in; an
      // unread target never is (#1956 fix cycle 1).
      const allowed = (t) => !t.unread && t.dirs.every((dir) => isRmPathAllowed(t.text, { projectDir, dir, trustTmpdir: t.trustTmpdir }, ruleAllowlist));
      const deferred = id === 'rm-rf-destructive' ? literalDeferredRm(command, shellCwd, allowed) : undefined;
      if (!matched && matchedPrinted.length === 0 && deferred === undefined) continue;

      if (severity === 'warn') {
        // #1974 R1: on the unexpanded re-read only a block names the deny.
        if (unexpanded) continue;
        // Special: git-stash-any — only warn when stash is non-empty, and never
        // on list/show/pop/apply/branch (#2414)
        if (id === 'git-stash-any') {
          if (onlyFreeStashCalls(command, shellCwd)) continue;
          const nonEmpty = await isGitStashNonEmpty(projectDir);
          if (!nonEmpty) {
            // Empty stash — silent allow
            continue;
          }
        }
        const msg = `pre-bash-destructive-guard: '${pattern}' (rule: ${id}) — ${rationale}`;
        notices.push(msg); // #995 — visible on the allow-with-notice channel
        if (softened) {
          // A softening counts only if the whole line ends allowed (flushSoftened).
          emitSoftened(id, {});
          continue;
        }
        process.stderr.write(`⚠ ${msg}\n`);
        // Best-effort telemetry — must never affect the warn/allow outcome.
        try {
          await emitEvent('orchestrator.destructive_guard.warned', {
            ...(sessionId ? { session_id: sessionId } : {}),
            rule: id,
            ...measurementFields(id),
            command_hash: hashCommand(lineCommand),
          });
        } catch {
          // Best-effort — telemetry must never block or alter the guard decision.
        }
        // warn → allow (exit 0), continue checking remaining rules
        continue;
      }

      if (severity === 'block') {
        // #2090 — what the denied command aimed at, for the block event only.
        let blockMeta = {};
        let way = '';
        // Special: rm-rf-destructive — path exception
        if (id === 'rm-rf-destructive') {
          const cwd = typeof input.cwd === 'string' && input.cwd.length > 0 ? input.cwd : process.cwd();
          // #2465: every reading that matched must clear the allowlist by its own
          // targets, the substituted ones beside the written line, never instead.
          const parsed = [...(matched ? [command, ...variableReadings.filter(matches)] : []), ...matchedPrinted].map((text) => parseRmTargets(text, cwd, pattern));
          const targets = parsed.flatMap((p) => p.targets);
          const writeTargets = parsed.flatMap((p) => p.writeTargets);
          // Allow ONLY when there is at least one target AND every target is
          // allowlisted. An unparseable command (no targets) or any non-allowlisted
          // target → block (conservative). This makes mixed chains like
          // `rm -rf /tmp/x; rm -rf src/` block on the src/ target.
          //
          // Every WRITE-redirect target of the same invocation must clear the SAME
          // allowlist (with /dev/null carved out): `>` truncates its target before
          // rm ever runs, so without this the allow path waved through
          // `rm -rf /tmp/ok > src/important.ts` on the strength of an allowlisted
          // rm operand. Protected artefacts (`> CLAUDE.md`) are ADDITIONALLY
          // covered command-independently by rule 14 (redirect-truncate-protected)
          // — two complementary layers from the two 2026-08-03 guard sessions.
          const allAllowed =
            deferred === undefined &&
            parsed.every((p) => p.targets.some((t) => !t.piped)) &&
            targets.every(allowed) &&
            writeTargets.every((t) => isNullSink(t.text) || allowed(t));
          if (allAllowed) {
            // Safe paths only (.orchestrator/tmp, node_modules, /tmp, $TMPDIR) — allow
            continue;
          }
          // Measurement only: any failure here leaves `unknown`, never the verdict.
          blockMeta = { targetClass: 'unknown' };
          try {
            const denied = deferred ?? targets.find((t) => !allowed(t))
              ?? writeTargets.find((t) => !isNullSink(t.text) && !allowed(t));
            if (denied && !denied.unread) {
              blockMeta.targetClass = classifyTarget(denied.text, { projectDir, dir: Array.isArray(denied.dirs) ? denied.dirs[0] : cwd });
            }
          } catch {
            // keep `unknown`
          }
          // #1883: an mktemp variable stays blocked, but say why and what works,
          // so the agent stops re-spelling the removal. Measured 2026-10-31: a
          // text-level grant proved only 1 of 94 real cleanups and had 6 bypasses
          // (rebinding via zsh builtins, `$E` eval, PATH-hijacked mktemp, …).
          if (/\bmktemp\b/.test(command) && targets.some((t) => BARE_VARIABLE_RE.test(t.text))) {
            await blockCommand(pattern, id, `${rationale} ${MKTEMP_CLEANUP_HINT}`, lineCommand, sessionId, { caseId: `${id}/mktemp-variable`, targetClass: 'unknown' });
          }
          way = deleteWay(deferred ?? targets.find((t) => !allowed(t)), cwd);
        }
        // #1957 fix cycle 3: name the env-defined alias the guard cannot follow.
        const why = pattern.startsWith('git ') && envAliasUnfollowed(command) ? `${ENV_ALIAS_REASON}. ${rationale}` : `${rationale} ${way}`.trim();
        // #2090 — git-reset-hard: a clean tree loses nothing the reflog does
        // not keep. Measured only here, after the rule matched as `block`.
        let ruleClass = rule.class;
        if (id === 'git-reset-hard') {
          ruleClass = unexpanded ? 'irreversible' : resetHardCaseClass(command, shellCwd).ruleClass;
          if (caseSeverity(ruleClass) === 'warn') {
            warnRecoverable(id, `'${pattern}'`,
              'the tree has no uncommitted changes, so only HEAD moves: the previous commit stays in the reflog and `git reset --hard HEAD@{1}` returns to it.',
              { targetClass: classifyTarget(shellCwd, { projectDir }) });
            continue;
          }
        }
        await blockCommand(pattern, id, why, lineCommand, sessionId, { ...blockMeta, ruleClass });
      }
      // Unknown severity → skip (conservative allow for unknown future severities)
    }
  };
  // #2412: once, for the whole line only; payloads of a second shell keep their braces.
  const readable = blocker.neutralizeQuotedJq(command);
  try {
    await evaluateRules(readable);
  } catch (e) {
    if (!(e instanceof BraceBudgetError)) throw e;
    // A named rule that matches the line read WITHOUT brace expansion blocks
    // under its own name (blockCommand never returns). Anything else — no
    // match, a warn-only match, or a read that throws — ends in the budget
    // deny: a line past the brace budget is never allowed.
    const reading = withoutBraceExpansion(readable);
    if (reading !== readable) {
      try {
        await evaluateRules(reading, { unexpanded: true });
      } catch {
        // the budget deny below stands
      }
    }
    throw e;
  }

  // G6 — no blocking match. The softened cases are final now (fix pass 3),
  // then flush the aggregated allow-with-notice channel (#995): emitWarn if
  // any notice queued (visible), else a silent allow.
  await flushSoftened();
  return flushNotices(notices);
}

// ---------------------------------------------------------------------------
// Entry point (#992)
//
// TWO distinct failure classes, two distinct banners — do not merge them:
//
//   1. LOAD failure (`bootstrap()` throws): the guard never armed. Nothing was
//      evaluated, so the fail-open is total. This used to be a bare exit-1
//      crash with 0 bytes of stdout — indistinguishable from an allow, and
//      therefore invisible. Now it exits 0 (still fail-open, so a broken module
//      cannot brick the session) but SAYS SO, loudly, once per session.
//   2. RUNTIME failure inside `main()` (#1671 item 1): the guard armed and then
//      tripped over a specific command. That command is DENIED (fail-closed),
//      like enforce-commands / enforce-scope (SECURITY-REQ-01). It used to exit
//      0 = ALLOW, so any future crash on an input shape (the measured trigger was
//      a tokenizer RangeError on a long command) silently opened the guard for
//      exactly the inputs it cannot parse. The blast radius is one command, and
//      the reason tells the operator how out: split or simplify it.
// ---------------------------------------------------------------------------
try {
  await bootstrap();
} catch (loadError) {
  try {
    const { emitGuardInactiveBanner } = await import('./_lib/guard-source-loader.mjs');
    // Unthrottled by design: EVERY call in an unarmed session says so (#992
    // hardening — the once-per-session marker it used to pass through was
    // suppressible by a bare `touch` on a derivable tmp path). hookName is
    // threaded explicitly (#993 — no hard-wired literal in the loader).
    emitGuardInactiveBanner({ hookName: HOOK_NAME, error: loadError, consequence: GUARD_CONSEQUENCE });
  } catch {
    // Last resort: even the banner helper failed to load. Emit unconditionally
    // (no once-per-session keying) — repeated noise beats a silent disarm.
    process.stderr.write(
      '🚨 pre-bash-destructive-guard: GUARD INACTIVE — module load failed ' +
        `(${String(loadError?.message || loadError).split('\n')[0]}). ` +
        'Destructive Bash commands are NOT being blocked. See issue #992.\n'
    );
  }
  process.exit(0); // fail-open, but no longer fail-silent
}

// Entry guard (#1393): run only as the node script the harness execs — a bare
// `import()` must run no handler and must not exit the importing process.
// Placed strictly AFTER all decision logic: it gates whether main() is invoked,
// never what main() decides, so no deny path can be short-circuited by it.
if (isMainModule(import.meta.url)) runHook();

/** The entry body; `hooks/dispatch.mjs` calls it without the guard above. */
export async function runHook() {
  // #211: exit 0 immediately (silent allow) when this hook is disabled via profile/env
  if (!shouldRunHook('pre-bash-destructive-guard')) process.exit(0);

  // Top-level error handler — never let exit 1 leak, never fail open (#1671).
  // emitDeny is bound here: bootstrap() succeeded, and it never throws.
  return main().catch((e) => {
    // A spent read budget denies the line (fail-closed, review round 3).
    if (e instanceof HookReadBudgetError) {
      // A line past the brace budget is denied however much time is left.
      if (e.deadline && !(e instanceof BraceBudgetError)) recordDeadlineBlock();
      return emitDeny(
        // #1956 fix cycle 1: a cause other than the generic one is named.
        `pre-bash-destructive-guard could not read this command within its read budget${/read budget/.test(e.message) ? '' : ` (${e.message})`} and blocked it for safety (fail-closed).`,
        'Split the command into smaller, simpler Bash calls and retry.'
      );
    }
    const detail = String(e?.message || e).split('\n')[0];
    process.stderr.write(`⚠ pre-bash-destructive-guard: internal error — ${detail}\n`);
    emitDeny(
      `pre-bash-destructive-guard hit an internal error and blocked this command for safety (${detail}).`,
      // resolveProjectParents (platform.mjs): no other command would pass either.
      detail.startsWith('Cannot resolve project path')
        ? 'Fix or unset the *_PROJECT_DIR variable named in the cause, then restart the session.'
        : 'Split the command into smaller, simpler Bash calls and retry. See issue #1671.'
    );
  });
}
