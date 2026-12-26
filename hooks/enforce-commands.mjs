#!/usr/bin/env node
/**
 * enforce-commands.mjs — PreToolUse hook: blocks dangerous Bash commands.
 *
 * Node.js port of hooks/enforce-commands.sh. Part of v3.0.0 migration
 * (Epic #124, issue #138). ESM, Node 20+, no external dependencies beyond stdlib.
 *
 * Decision flow (8 gates, early-exit):
 *   G1 tool filter — Bash and PowerShell tools are gated
 *   G2 command present + string
 *   G3 wave-scope.json exists
 *   G3c (#2586) a dispatched subagent removes or overwrites the wave's own
 *      control files → deny, under `warn` too and before G4; `off` skips it
 *   G4 command-guard gate enabled
 *   G5 enforcement != "off"
 *   G6 blocked pattern match against .blockedCommands[], or
 *      fallback safety list when .blockedCommands is empty
 *   G7 strict → deny; warn → stderr + allow; otherwise allow
 *
 * DECISION CHANNEL (post-#906): a deny is signalled by the single nested
 *   PreToolUse JSON envelope emitDeny() writes to stdout, with exit **0** —
 *   NOT by exit 2. The docs forbid the mixed form ("Exit 2 … Claude Code
 *   ignores stdout and any JSON in it"), which silently discarded the reason
 *   and surfaced to the operator as a crash. Do not reintroduce `exit 2` here.
 *   Corollary: exit 0 alone no longer distinguishes allow from deny — the
 *   envelope's presence does, and a malformed envelope fails OPEN.
 *
 * SECURITY-REQ-01: try/catch on main(). emitDeny on any unhandled error —
 *   fail-closed, never a bare exit 1. Null-guard readStdin() return.
 * SECURITY-REQ-07: FALLBACK_BLOCKED includes 'git push -f' and 'drop table'
 *   (short form + case variant gaps in the original Bash fallback list).
 * SECURITY-REQ-08: scope file read exactly once per invocation.
 */

import { shouldRunHook } from './_lib/profile-gate.mjs';
// Static for the SAME reason profile-gate.mjs is (#993, see the late-binding
// block below): a leaf predicate with ZERO repo imports (node:fs + node:url
// only) that decides whether this hook runs at all. Everything carrying a
// transitive repo graph stays late-bound inside bootstrap().
import { isMainModule } from '../scripts/lib/is-main-module.mjs';

// Static for the same reason: `command-hash.mjs` imports node builtins only.
// `command_hash` is a keyed host-local HMAC since #1880 (it was an unsalted
// sha256 prefix, reversible by dictionary); the foreign_session_ignored
// payload carries it instead of the raw command since 2026-09-19 (#1140).
import { hashCommand } from './_lib/command-hash.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// #993 — late-bound repo dependencies
//
// These used to be STATIC imports. A SyntaxError in any of them failed at ESM
// LINK time, before the first statement here ran: node exited 1 with 0 bytes on
// stdout, and the `main().catch(...)` handler at the bottom of this file was
// structurally unreachable (it only covers runtime errors inside `main()`).
// Under the exit-0 PreToolUse protocol (#906) that crash is, on the only
// decision-bearing channel, INDISTINGUISHABLE from an explicit `emitAllow()` —
// the guard failed open and SILENTLY. This is the sibling defect #992 fixed for
// pre-bash-destructive-guard; #993 generalises the same repair here.
//
// Binding them late (dynamic `import()` inside `bootstrap()`, below) turns that
// link-time crash into a catchable runtime error, which is what makes the
// GUARD INACTIVE banner in `_lib/guard-source-loader.mjs` reachable at all.
//
// `profile-gate.mjs` stays static on purpose — it has ZERO imports of its own
// and gates whether this hook runs at all.
// ---------------------------------------------------------------------------
/** @type {typeof import('../scripts/lib/io.mjs').readStdin} */ let readStdin;
/** @type {typeof import('../scripts/lib/io.mjs').isShellCommandTool} */ let isShellCommandTool;
/** @type {typeof import('../scripts/lib/io.mjs').emitAllow} */ let emitAllow;
/** @type {typeof import('../scripts/lib/io.mjs').emitDeny} */ let emitDeny;
/** @type {typeof import('../scripts/lib/io.mjs').emitWarn} */ let emitWarn;
let readJson;
// #1504 point 6 — bound from scope-gate below.
let resolveScopeContext;
let canonicalizeGrantPrefix;
let extractBashWriteTargets;
let pathMatchesPattern;
/** @type {typeof import('../scripts/lib/session-identity/own-session.mjs').readProcessLocalSessionIds} */
let readProcessLocalSessionIds;
/** @type {typeof import('../scripts/lib/session-identity/own-session.mjs').classifyManifestSession} */
let classifyManifestSession;
/** @type {typeof import('../scripts/lib/session-identity/own-session.mjs').classifyCaller} */
let classifyCaller;
/**
 * The `command-blocker.mjs` namespace, imported DIRECTLY (not via the
 * hardening.mjs barrel — which does not carry the `headFallback` recovery, and
 * which transitively imports command-blocker via scope-gate.mjs, so it fails
 * anyway when command-blocker breaks). Mirrors the direct binding in
 * pre-bash-destructive-guard / sessions-ledger-guard. Held as ONE object so the
 * required-export list lives in exactly one place: the `requires` array on the
 * `blocker` spec passed to `armGuard`.
 *
 * @type {Record<string, Function>|null}
 */
let blocker = null;

/**
 * Module labels `armGuard` recovered from HEAD because the working-tree copy
 * failed (parse error OR shape check). Non-empty ⇒ this hook is armed against
 * COMMITTED source. Surfaced on the visible stdout channel by {@link flushNotices}
 * (#1001) — the stderr DEGRADED banner alone is discarded under the exit-0
 * protocol, which made a degraded ALLOW indistinguishable from a healthy one.
 *
 * @type {string[]}
 */
let degradedLabels = [];

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');

/** This hook's name — threaded into the guard banner (#993: no hard-wired literal). */
const HOOK_NAME = 'enforce-commands';

/**
 * The consequence block spliced VERBATIM into the DEGRADED and GUARD INACTIVE
 * banners (#993), naming the enforcement this hook's outage stops applying.
 */
const GUARD_CONSEQUENCE = {
  degraded: [
    '    Consequence: command enforcement IS still armed, but it is evaluating the',
    '    COMMITTED (HEAD) command-blocker — any uncommitted change to it is NOT in effect.',
  ],
  inactive: [
    '    Consequence: blocked Bash commands (rm -rf, git push --force, git reset',
    '    --hard, and the wave blockedCommands list) are NOT being screened. This is',
    '    a BROKEN GUARD, not a policy decision — do not route around it, repair it.',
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
 * Bind every repo dependency late, making a load failure VISIBLE (GUARD INACTIVE
 * banner) instead of a silent exit-1 / 0-byte disarm. Throws on any load failure;
 * the entry-point catch banners.
 *
 * `hardening.mjs` is bound (no headFallback — it carries relative imports) for
 * `extractBashWriteTargets` / `pathMatchesPattern` (and `scope-gate.mjs` for
 * `findOwnScopeFile`, #1504 point 6); the two
 * command-matching primitives come from the direct `blocker` namespace, which is
 * the only entry that opts into the `git show HEAD:` recovery. Because hardening
 * transitively imports command-blocker (via scope-gate.mjs), a broken command-blocker
 * fails hardening FIRST (it arms before the headFallback entry) — so that case
 * degrades straight to GUARD INACTIVE, git or no git.
 *
 * @returns {Promise<void>}
 */
async function bootstrap() {
  const lib = (...seg) => pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', ...seg)).href;

  const { armGuard } = await import('./_lib/guard-source-loader.mjs');
  const { modules, degraded } = await armGuard(
    {
      io: { specifier: lib('io.mjs') },
      platform: { specifier: lib('platform.mjs') },
      common: { specifier: lib('common.mjs') },
      hardening: { specifier: lib('hardening.mjs') },
      // #1504 point 6 — `findOwnScopeFile`. Already reachable through the
      // hardening barrel, so no new module edge.
      scopeGate: { specifier: lib('scope-gate.mjs') },
      blocker: {
        specifier: lib('command-blocker.mjs'),
        headFallback: true,
        requires: [
          'commandMatchesBlocked', 'suggestForCommandBlock', 'neutralizeQuotedJq',
          'tokenizeCommand', 'splitChainSegments', 'resolveSegmentVerb', 'extractDeleteTargets',
        ],
      },
      // #1153 P1. Bound through the same loader as every other repo dependency,
      // so a SyntaxError in the identity module banners GUARD INACTIVE instead
      // of link-crashing this hook into a silent fail-open (#993).
      sessionIdentity: { specifier: lib('session-identity/own-session.mjs') },
    },
    {
      hookName: HOOK_NAME,
      repoRoot: PLUGIN_ROOT,
      projectDir: bannerProjectDir(),
      consequence: GUARD_CONSEQUENCE,
    }
  );

  ({ readStdin, emitAllow, emitDeny, emitWarn, isShellCommandTool } = modules.io);
  ({ readJson } = modules.common);
  ({ extractBashWriteTargets, pathMatchesPattern } = modules.hardening);
  ({ resolveScopeContext, canonicalizeGrantPrefix } = modules.scopeGate);
  ({ readProcessLocalSessionIds, classifyManifestSession, classifyCaller } = modules.sessionIdentity);
  blocker = modules.blocker;
  degradedLabels = degraded;
}

/**
 * Flush the aggregated allow-with-notice channel (#1001).
 *
 * Notices raised during gate evaluation accumulate in `notices` and are emitted
 * ONCE, here, on the VISIBLE stdout channel via `emitWarn` (allow-with-notice) —
 * else a plain `emitAllow`. Both exit 0 and never return, so this is always the
 * LAST statement on an allow path.
 *
 * Why aggregate instead of `emitWarn`-ing inline at the degraded site: `emitWarn`
 * is `@returns never` (scripts/lib/io.mjs), so an inline call before the G6
 * blocked-pattern loop would exit BEFORE any pattern was matched — turning every
 * would-be DENY into an ALLOW-with-notice for the whole degraded session. A deny,
 * when it fires, exits via `emitDeny` and these notices are simply dropped: DENY
 * wins, and armGuard's stderr banner remains for CI/debug.
 *
 * @param {string[]} notices
 * @returns {never}
 */
function flushNotices(notices) {
  return notices.length > 0 ? emitWarn(notices.join('\n')) : emitAllow();
}

// Fallback safety list — applied when scope.blockedCommands is empty.
// v3 additions (#138, SECURITY-REQ-07) cover the short-form git push and the
// lowercase SQL variant the former Bash version missed.
// 'git checkout --' (#1925 point 4) is the live policy pattern: the matcher reads it as
// an argv spec and denies whole-tree AND per-file discard plus the `git restore` forms
// (#1917). The former 'git checkout -- .' was a literal and covered only the first.
const FALLBACK_BLOCKED = [
  'rm -rf',
  'git push --force',
  'git push -f',
  'git reset --hard',
  'DROP TABLE',
  'drop table',
  'git checkout --',
];

async function main() {
  const input = await readStdin();
  if (!input) return emitAllow();

  // G1 — Bash, Monitor and PowerShell are gated
  if (!isShellCommandTool(input.tool_name) && input.tool_name !== 'PowerShell') return emitAllow();

  // G2 — command must be a non-empty string
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || command.length === 0) return emitAllow();

  // #1001 — aggregated allow-with-notice channel, opened only AFTER G1/G2 (a
  // non-Bash tool call or an empty command is not this hook's business, and must
  // stay a bare allow so the notice does not ride every unrelated tool call).
  // Flushed ONCE at the end of whichever allow path is taken; see flushNotices
  // for why an inline emitWarn here would disarm the G6 deny below.
  const notices = [];
  // A guard armed from HEAD (working-tree module unparseable or shape-invalid) is
  // a visible-channel concern: the DEGRADED banner rides stderr only, which exit 0
  // discards. armGuard already fired that banner once per session; surface it on
  // stdout too so a degraded ALLOW is not silently indistinguishable from a
  // healthy one.
  if (degradedLabels.length > 0) {
    notices.push(
      `${HOOK_NAME}: DEGRADED — guard module(s) loaded from HEAD, not your working tree ` +
        `(${degradedLabels.join(', ')}); uncommitted changes to them are NOT in effect. See #992.`
    );
  }

  // Coordinator control state and isolated-agent write targets may live in
  // different working copies; the shared guard context resolves both.
  const ownIds = new Set(readProcessLocalSessionIds({ hookInput: input }));
  const context = resolveScopeContext({ cwd: input.cwd, ownIds, classify: classifyManifestSession });
  if (context.error) return emitDeny('Scope coordinator cannot be resolved', context.error);
  const projectRoot = context.writeRoot;
  const located = context;
  const scopePath = located.path ?? located.foreignPath;
  if (!scopePath) return flushNotices(notices);

  // SECURITY-REQ-08: read scope file exactly once; use the parsed object
  // for all subsequent gate checks.
  let scope;
  try {
    scope = await readJson(scopePath);
  } catch {
    scope = {};
  }
  // G3b (#1153 P1) — is this manifest even MINE?
  //
  // `wave-scope.json` lives in the WORKING COPY, not in the session, so two live
  // sessions sharing one checkout read the SAME file. Before this gate, session
  // A's `blockedCommands` decided session B's Bash calls, with a deny reason
  // pointing at a wave plan B does not own (#1082, the sibling defect
  // hooks/enforce-scope.mjs Gate 3b closed for Edit/Write under #1123).
  //
  // Deliberately AFTER the parse block: a corrupt manifest folds to `{}`, hence
  // no ids, hence `'unknown'` — and keeps being enforced. `'own'` and
  // `'unknown'` fall through completely unchanged; a legacy manifest without a
  // `session` field stays enforced. Only what is PROVABLY foreign stands down.
  //
  // IDENTITY TIER: `readProcessLocalSessionIds` (hook payload +
  // `CLAUDE_CODE_SESSION_ID`) and deliberately NOT `readOwnSessionIds`, whose
  // third tier is the repo-global `session.lock` — one file shared by every
  // session in the checkout, which made a peer's manifest classify as `'own'`
  // (#1194).
  //
  // CEILING (BV-004): on a harness that exports no session env var and puts no
  // `session_id` in the hook payload both tiers are empty, so this gate is
  // permanently `'unknown'` = enforce = pre-#1153 behaviour there. Codex CLI
  // does send `session_id` (measured 2026-10-20, codex-cli 0.160.1, #1691), so a
  // manifest bound to another id classifies `'foreign'` there. Pi 1.10.0 supplies the ID
  // via its session manager (#2075). Cursor forwards session aliases only.
  // Neither bridge infers identity from the shared lock.
  {
    // `ownIds` is the process-local set built above G3.
    const { verdict, manifestIds } = classifyManifestSession(scope, ownIds);
    if (verdict === 'foreign') {
      // Observability only, and deliberately NOT emitWarn: this branch is hit on
      // every Bash call of the non-owning session, so a stderr line per call
      // would be noise. Once per (hook, manifest state, own session), not per
      // call (#2441). Awaited before the allow — flushNotices() exits the
      // process, which would discard a pending append.
      try {
        const { emitEventOnce } = await import('../scripts/lib/events.mjs');
        await emitEventOnce(
          'orchestrator.scope.foreign_session_ignored',
          {
            hook: HOOK_NAME,
            manifest: scopePath,
            manifest_session: manifestIds,
            own_session: [...ownIds],
            wave: scope.wave,
            command_hash: hashCommand(command),
          },
          {
            repoRoot: context.manifestRoot,
            onceKey: `${HOOK_NAME}|${scopePath}|${JSON.stringify([...ownIds].sort())}`,
            onceFile: scopePath,
          },
        );
      } catch { /* observability is best-effort — never blocks the decision */ }
      return flushNotices(notices);
    }
  }

  // ADVERSARIAL CEILING: `wave-scope.json` is a file ANY process in this working
  // copy can write, so writing a foreign id into it is a per-file kill switch for
  // this session's own gate. Accepted because "no manifest" already means allow
  // (G3), so a foreign manifest grants nothing an `rm` would not — but the change
  // MUST stay visible: see post-bash-write-verify's control-file notice (#938),
  // which is the only thing that distinguishes this from a legitimate peer wave.

  const enforcement = scope.enforcement || 'strict';
  const blockedCommands = Array.isArray(scope.blockedCommands)
    ? scope.blockedCommands
    : [];
  const gateOn = scope?.gates?.['command-guard'] !== false;

  // G3c (#2586) — the shell twin of enforce-scope's #1361: a wave agent must not
  // remove or rewrite the files that carry its own limits. A subagent shares the
  // coordinator's session id, so `--clean` cannot refuse it; only the payload's
  // `agent_id` can. Denied under `warn` too, because wave-scope-commit-guard
  // blocks on the same manifest there, and before G4, because the path guard
  // reads it as well. Cheap tests first: only a subagent's command that names a
  // control file is parsed, so an error in here cannot deny any other call.
  //
  // Not on Codex: a main thread without `agent_id` is measured there only for
  // `codex exec` 0.160.1 (docs/codex-setup.md, "Measured payload"), not for the
  // TUI. If that sent one, this would lock `/close` out of its own cleanup.
  // Revisit once a TUI payload is measured for both the main thread and a subagent.
  if (
    enforcement !== 'off' && (process.env.SO_PLATFORM || '').trim() !== 'codex'
    && isShellCommandTool(input.tool_name)
    && classifyCaller(input) === 'subagent' && WAVE_CONTROL_NAME_RE.test(command)
    && touchesWaveControl(command, context.manifestRoot, input.cwd)
  ) {
    return emitDeny(
      'The wave scope files belong to the coordinator; a wave agent must not remove or overwrite them',
      'Leave these files alone. If you need a path outside your scope, report it to the coordinator; build fixtures in a temp directory.',
    );
  }

  // bash-write-guard (#800) — OPT-IN, WARN-ONLY, default OFF.
  //
  // INVERTED DEFAULT (deliberate divergence from the command-guard convention
  // above, where a MISSING gates entry means ENABLED): this gate runs ONLY when
  // `gates['bash-write-guard'] === true` is EXPLICITLY set. Conservative shell-
  // write parsing carries a real false-positive risk (quoting, `>$VAR`, process
  // substitution, pipes), so it stays off unless a wave opts in. It never denies
  // and never changes the exit path — it only writes advisory stderr lines — so
  // it is safe to run before the command-guard gate/enforcement early-returns.
  // Skipped under enforcement:off (nothing is enforced there). See #800.
  if (isShellCommandTool(input.tool_name) && enforcement !== 'off' && scope?.gates?.['bash-write-guard'] === true) {
    runBashWriteGuard(command, scope, projectRoot, input.cwd);
  }

  // G4 — gate disabled → allow
  if (!gateOn) return flushNotices(notices);
  // G5 — enforcement "off" → allow
  if (enforcement === 'off') return flushNotices(notices);

  // #1900 — refuse PowerShell before POSIX analysis. A cmdlet allowlist cannot
  // establish safety because module autoload can execute additional code.
  if (input.tool_name === 'PowerShell') {
    const reason = 'session-orchestrator: commands from the PowerShell tool cannot be checked against the wave-scope rules because they can only read POSIX shell syntax. Run the command through the Bash tool (Git Bash) instead.';
    if (enforcement === 'strict') return emitDeny(reason);
    notices.push(reason);
    return flushNotices(notices);
  }

  // G6 — determine which list to check
  const useFallback = blockedCommands.length === 0;
  const patternsToCheck = useFallback ? FALLBACK_BLOCKED : blockedCommands;

  // #2412: once, for the whole line only, as in pre-bash-destructive-guard; a
  // pattern that names a brace itself still reads the line as written.
  const readable = blocker.neutralizeQuotedJq(command);
  for (const pattern of patternsToCheck) {
    if (blocker.commandMatchesBlocked(/[{}]/.test(pattern) ? command : readable, pattern)) {
      const prefix = useFallback
        ? 'Blocked by fallback safety list'
        : 'Blocked command';
      const reason = `${prefix}: '${pattern}' found in command`;
      const suggestion = blocker.suggestForCommandBlock(pattern);
      if (enforcement === 'strict') {
        return emitDeny(reason, suggestion);
      }
      // Aggregated, not inline: when the guard is DEGRADED the notice list is
      // non-empty and both lines ride ONE envelope (a second emitWarn would be
      // unreachable — emitWarn never returns). Undegraded, notices is empty and
      // this stays the single-line warn it has always been.
      notices.push(`${reason} — ${suggestion}`);
      return flushNotices(notices);
    }
  }

  // G7 — no match → allow
  return flushNotices(notices);
}

/** Text a command must contain before G3c parses it (also matches wave-scope-binding.mjs). */
const WAVE_CONTROL_NAME_RE = /wave-scope|filescopes/;
/** Root-relative control paths: the manifest, and `filescopes/` with everything in it. */
const WAVE_CONTROL_PATH_RE = /^\.(?:claude|codex|cursor|pi)\/(?:wave-scope\.json|filescopes)(?:\/|$)/;
const SCOPE_BINDING_RE = /(?:^|[\\/])wave-scope-binding\.mjs$/;

/** A word whose value the shell decides: a variable, a substitution, a glob or `~`. */
const UNREADABLE_PATH_RE = /[$`*?{]|^~/;

/**
 * One statement's tokens as shell text again, so the target extractors can read
 * it on its own. A word with a substitution becomes a literal: the lexer lists
 * the substitution's body as statements of its own. A here-doc body is left out:
 * it is data, never a target.
 *
 * @param {Array<object>} tokens
 * @returns {string}
 */
function statementText(tokens) {
  const literal = (text) => `'${text.replaceAll("'", "'\\''")}'`;
  let heredocs = 0;
  return tokens.flatMap((token) => {
    if (token.redirect?.mode === 'heredoc') {
      heredocs++;
      return [];
    }
    if (token.substitutions?.length > 0) return [literal(token.text)];
    if (token.parts) {
      return [token.parts.map(({ text, quote }) => {
        if (quote === 'none') return text;
        return quote === 'double' ? `"${text.replace(/["\\]/g, '\\$&')}"` : literal(text);
      }).join('')];
    }
    if (!token.quoted) return [token.text];
    // A quoted token without parts is a here-doc body, one per operator.
    if (heredocs > 0) {
      heredocs--;
      return [];
    }
    return [literal(token.text)];
  }).join(' ');
}

/**
 * Does the command run `wave-scope-binding.mjs --clean` on, or delete, move or
 * write a control file of, the wave whose manifest lives in `root` (#2586)?
 *
 * Only the wave's OWN files count: a fixture in another directory, or the state
 * dir of an isolated agent checkout, stays writable. So the statements are read
 * in order, each with the directory that `cd`, `pushd` and `popd` left behind; a
 * subshell gives it back. After `cd "$TMP"` the directory is unknown: a relative
 * target there is allowed, `--clean` is not.
 *
 * NAMED CEILING (BV-004): an accident guard, like its siblings (`SECURITY.md`).
 * Not seen: `cp` onto the manifest, a path in a variable or glob, deleting the
 * whole state dir, `find -delete`, `--clean` inside `bash -c '…'`, `node -e`,
 * script files and a script a shell reads from stdin. A `cd` inside `bash -c '…'`
 * is not followed, a `cd x &` counts although it leaves the directory as it was,
 * and a `$( … )` body is read with the directory the line ends in.
 * Revisit when one of these shows up in a real wave.
 *
 * @param {string} command
 * @param {string} root — the checkout holding the governing manifest
 * @param {unknown} cwd — hook input `cwd`, the base of relative targets
 * @returns {boolean}
 */
function touchesWaveControl(command, root, cwd) {
  /** @type {string|null} null = unknown */
  let base = typeof cwd === 'string' && path.isAbsolute(cwd) ? cwd : root;
  let lineEnd; // the directory the line ends in; every `$( … )` body starts there
  const subshells = [];
  const pushed = [];
  const realRoot = canonicalizeGrantPrefix(root);
  const absolute = (file) => (base === null && !path.isAbsolute(file) ? null : path.resolve(base ?? root, file));

  const isControl = (target) => {
    // `null` is a delete operand the parser could not resolve (a variable).
    const file = typeof target === 'string' ? absolute(target) : null;
    if (file === null) return false;
    // The directory by its real path, the last name as written: `rm` acts on a
    // symlink itself, and `/var` against `/private/var` must still compare equal.
    const real = path.join(canonicalizeGrantPrefix(path.dirname(file)), path.basename(file));
    return WAVE_CONTROL_PATH_RE.test(path.relative(realRoot, real).split(path.sep).join('/'));
  };

  const cleansOwn = (segment) => {
    if (!/^(?:node|bun|wave-scope-binding\.mjs)(?:\.exe)?$/.test(blocker.resolveSegmentVerb(segment).verb ?? '')) return false;
    const script = segment.findIndex((token) => SCOPE_BINDING_RE.test(token.text));
    const args = script === -1 ? [] : segment.slice(script + 1).map((token) => token.text);
    if (!args.includes('--clean')) return false;
    const at = args.findLastIndex((arg) => /^--state-dir(?:=|$)/.test(arg));
    const dir = at === -1 ? '' : args[at].slice('--state-dir='.length) || args[at + 1];
    // A missing or unreadable value may be this wave's state dir: refuse.
    if (!dir || UNREADABLE_PATH_RE.test(dir) || absolute(dir) === null) return true;
    return isControl(path.join(dir, 'wave-scope.json'));
  };

  const touches = (statement) => {
    if (!statement.some((token) => WAVE_CONTROL_NAME_RE.test(token.text))) return false;
    const text = statementText(statement);
    return blocker.splitChainSegments(blocker.tokenizeCommand(text)).some(cleansOwn)
      // Without a cwd a leading `$PWD/` comes back relative, and isControl resolves it.
      || extractBashWriteTargets(text).some(isControl)
      || blocker.extractDeleteTargets(text).some((entry) => isControl(entry.target));
  };

  const follow = (statement) => {
    if (!statement.some((token) => /^(?:cd|pushd|popd)$/.test(token.text))) return;
    // In a pipeline it runs in a subshell and moves nothing.
    if (statement.some((token) => !token.quoted && token.text === '|')) return;
    // The split peels `{`, `then` and the like off the command word.
    const [segment = []] = blocker.splitChainSegments(statement);
    const { verb, index } = blocker.resolveSegmentVerb(segment);
    if (verb === 'popd' && pushed.length > 0) base = pushed.pop();
    if (verb !== 'cd' && verb !== 'pushd') return;
    if (verb === 'pushd') pushed.push(base);
    const dir = segment.slice(index + 1).find((token) => token.parts && !/^-./.test(token.text))?.text;
    base = !dir || dir === '-' || UNREADABLE_PATH_RE.test(dir) ? null : absolute(dir);
  };

  let statement = [];
  for (const token of [...blocker.tokenizeCommand(command), { text: ';', quoted: false }]) {
    if (token.quoted || (token.operator === undefined && !/^(?:;|&&?|\|\|)$/.test(token.text))) {
      statement.push(token);
      continue;
    }
    if (touches(statement)) return true;
    follow(statement);
    statement = [];
    if (token.subshellSide === 'open') subshells.push(base);
    else if (token.subshellSide === 'close' && subshells.length > 0) base = subshells.pop();
    else if (token.operator === 'substitution') {
      if (lineEnd === undefined) lineEnd = base;
      base = lineEnd;
    }
  }
  return false;
}

/**
 * bash-write-guard (#800) — advisory, side-effecting stderr warner.
 *
 * Extracts likely Bash write targets from `command`, relativises each against the
 * project root where possible, and WARNS (stderr only) for every target that is
 * NOT covered by the wave's allowedPaths. NEVER denies, NEVER changes the exit
 * code — v1 is warn-only by design (#800). No event infra is pulled in: this hook
 * has no emitEvent import, so warnings are plain stderr lines per the #800 contract.
 *
 * @param {string} command — raw Bash command string
 * @param {object} scope — parsed wave-scope.json
 * @param {string} projectRoot — absolute project root
 * @param {unknown} cwd — hook input `cwd` (the shell's working directory); resolves
 *   a `"$PWD/…"` target (#1793). Absent → the parser keeps it relative, never drops it.
 *   Unprovable expansions (after a `cd`, quote/escape ambiguity) stay unresolved.
 */
function runBashWriteGuard(command, scope, projectRoot, cwd) {
  const allowedPaths = Array.isArray(scope.allowedPaths) ? scope.allowedPaths : [];
  const targets = extractBashWriteTargets(command, { cwd: typeof cwd === 'string' ? cwd : undefined });
  for (const target of targets) {
    if (!targetInWaveScope(target, allowedPaths, projectRoot)) {
      process.stderr.write(`bash-write-guard: ${target} outside wave scope (warn-only, #800)\n`);
    }
  }
}

/**
 * Is a write target covered by the wave's allowedPaths? Reuses the same
 * `pathMatchesPattern` matcher the enforce-scope path gate uses (no bespoke
 * matching). Absolute targets inside the project root are relativised first;
 * both the relative and raw forms are tried so an in-scope target never warns.
 *
 * @param {string} target — verbatim write target from extractBashWriteTargets
 * @param {string[]} allowedPaths — wave allowedPaths union
 * @param {string} projectRoot — absolute project root
 * @returns {boolean}
 */
function targetInWaveScope(target, allowedPaths, projectRoot) {
  if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) return false;
  let rel = target;
  if (path.isAbsolute(target)) {
    const fromRoot = path.relative(projectRoot, target);
    if (fromRoot && !fromRoot.startsWith('..') && !path.isAbsolute(fromRoot)) {
      rel = fromRoot;
    }
  }
  const norm = rel.split(path.sep).join('/').replace(/^\.\//, '');
  return allowedPaths.some(
    (p) => pathMatchesPattern(norm, p) || pathMatchesPattern(target, p),
  );
}

// ---------------------------------------------------------------------------
// Entry point (#993)
//
// TWO distinct failure classes, two distinct handlers — do NOT merge them:
//
//   1. LOAD failure (`bootstrap()` throws): the guard never armed. Under the
//      exit-0 protocol a bare exit-1 crash with 0 bytes of stdout is, on the
//      only decision-bearing channel, indistinguishable from an allow. Now it
//      exits 0 (still fail-OPEN — a broken module must not brick the session,
//      and emitDeny itself may be the module that failed to load) but SAYS SO,
//      loudly: GUARD INACTIVE.
//   2. RUNTIME failure inside `main()`: pre-existing behaviour, unchanged. The
//      guard armed and then tripped over a specific command; that fails CLOSED
//      via emitDeny (SECURITY-REQ-01). The two paths MUST stay separate.
// ---------------------------------------------------------------------------
// Entry guard (#1393): run only when this file IS the script node was invoked
// with — every harness path execs it (`sh run-node.sh <this file>`). A bare
// `import()` (a probe, a test, a curious agent) must neither run main() nor
// tear the importing process down. The profile gate sits INSIDE the guard for
// that second reason: at module top level its `process.exit(0)` exited every
// process that merely imported this hook. bootstrap() is inside too — loading
// the guard sources is work a disabled hook and a bare importer must not do.
if (isMainModule(import.meta.url)) runHook();

/** The entry body; `hooks/dispatch.mjs` calls it without the guard above. */
export async function runHook() {
  // #211: exit 0 immediately (silent allow) when this hook is disabled via profile/env
  if (!shouldRunHook('enforce-commands')) process.exit(0);

  try {
    await bootstrap();
  } catch (loadError) {
    try {
      const { emitGuardInactiveBanner } = await import('./_lib/guard-source-loader.mjs');
      // hookName is threaded explicitly (#993 — no hard-wired literal in the loader).
      emitGuardInactiveBanner({ hookName: HOOK_NAME, error: loadError, consequence: GUARD_CONSEQUENCE });
    } catch {
      // Last resort: even the banner helper failed to load. Emit unconditionally —
      // repeated noise beats a silent disarm.
      process.stderr.write(
        '🚨 enforce-commands: GUARD INACTIVE — module load failed ' +
          `(${String(loadError?.message || loadError).split('\n')[0]}). ` +
          'Blocked Bash commands are NOT being screened. See issue #993.\n'
      );
    }
    process.exit(0); // fail-open, but no longer fail-silent
  }

  // SECURITY-REQ-01 (F-03): top-level try/catch — never let exit 1 leak.
  return main().catch((e) => {
    emitDeny('Internal hook error — request blocked for safety', `${e?.message || e}`);
  });
}
