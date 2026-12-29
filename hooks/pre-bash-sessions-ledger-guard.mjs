#!/usr/bin/env node
/**
 * pre-bash-sessions-ledger-guard.mjs — PreToolUse Bash hook: blocks a DIRECT
 * shell write into the sessions ledger (`.orchestrator/metrics/sessions.jsonl`).
 *
 * ## Why this exists (GitLab #958, finding 3)
 *
 * W1/D4 proved the root cause of the malformed ledger record: it was composed
 * by the coordinator from a Markdown template and appended straight to
 * `sessions.jsonl`, bypassing `scripts/emit-session.mjs` — the validating
 * writer that would have refused it. Piping that record into emit-session.mjs
 * exits 1 and leaves the file untouched, so it cannot have taken the sanctioned
 * path.
 *
 * `skills/session-end/session-metrics-write.md` already says, in prose:
 * "Hand-composing JSON and appending it directly to `sessions.jsonl` is
 * forbidden." A prose prohibition did not stop it. This hook is the mechanism.
 *
 * ## What is ALLOWED, and why it needs no name allowlist
 *
 * The guard fires on WRITE INTENT (`>`/`>>`, `tee`, `dd of=`, `cp`/`mv`
 * destination), not on command names. The three sanctioned writers —
 * `scripts/emit-session.mjs`, `scripts/backfill-sessions.mjs`,
 * `scripts/migrate-sessions-jsonl.mjs`, `scripts/backfill-abandoned-sessions.mjs`
 * — all open the file from inside Node (append / atomic tmp+rename); none of
 * them is invoked through a shell redirect into the ledger. They are therefore
 * allowed STRUCTURALLY: their command strings contain no ledger write-intent
 * for the matcher to see.
 *
 * That is a deliberate design choice over a script-name allowlist. A name
 * allowlist in a shell string is trivially spoofable — the name can sit in a
 * comment (`echo '…' >> ledger # emit-session.mjs`), in an unrelated argument
 * (`echo emit-session.mjs >> ledger`), or inside the quoted payload being
 * appended. "Does this command redirect bytes into the ledger" is a property of
 * the command's STRUCTURE that no amount of name-dropping can fake, and that
 * the sanctioned writers structurally never have. There is nothing to spoof
 * because there is no name being matched.
 *
 * The one true positive this costs is `node scripts/emit-session.mjs … >> …
 * sessions.jsonl` — piping the writer's `{"action":"appended"}` receipt INTO
 * the ledger. That is a bug, and denying it is correct.
 *
 * ## The repair CLI (GitLab #385) — allowed by EXACT MATCH, not structurally
 *
 * `repair-invalid-sessions.mjs --apply` is a FIFTH sanctioned writer, but it
 * is allowed by a different mechanism than the four above: it mutates the
 * ledger through `repairRecord()` (`scripts/lib/session-record-repair.mjs`)
 * from inside Node, so structurally it is identical to the four writers — no
 * ledger write-intent for the matcher to see — EXCEPT that this hook's OWN
 * matcher independently resolves its `node <script> --apply` argv shape as an
 * ledger-mutating verb (`findWriteVerbTarget`'s `verb === 'node'` branch,
 * #1005) and denies it on sight. Before this hook had any opinion on the
 * subject at all, the guard was therefore denying its own validating writer —
 * the fix-it CLI for a corrupted ledger record could never run, which is the
 * #385 deadlock.
 *
 * The fix (`REPAIR_APPLY_CANONICAL_COMMAND`, see below) is an EXACT STRING
 * comparison against the trimmed command — not a name check, and not
 * equivalent to the spoofable name allowlist rejected above. The distinction
 * that matters: a name allowlist matches a SUBSTRING anywhere in the command
 * (a comment, an argument, a quoted payload), so an attacker can smuggle the
 * name into a command that does something else entirely. An exact-command
 * comparison has no such position to smuggle into — the command either IS,
 * in its entirety, `node scripts/repair-invalid-sessions.mjs --apply`, or it
 * is not, and ANY addition (a flag, a wrapper, a second command chained
 * after it, a subshell) breaks the match and falls through to the existing
 * deny logic unchanged (`sonst weiter DENY` — see the #385 tests). There is
 * still nothing to spoof, for the same reason the four structural writers
 * have nothing to spoof: allowing this ONE exact invocation grants nothing an
 * attacker did not already have. `repairRecord()` validates every record it
 * writes the same way `emit-session.mjs` does, so a caller who can already
 * invoke arbitrary Bash could run this repair CLI directly, or edit
 * `session-record-repair.mjs` itself, without ever touching this hook — the
 * hook's protection scope is shell-redirect writes that BYPASS validation,
 * and this command never does that.
 *
 * #1577/#1656 widen this by a CLOSED grammar, not a pattern: the same command
 * with exactly one explicit `--repo-root <ABS>` (either side of `--apply`),
 * and the same two shapes with this plugin's own absolute script path. The
 * root is judged on its own (Git top-level, ledger present, not the Vault) —
 * see `allowsRepairApply`. Every other deviation still falls through to DENY.
 *
 * ## Path scope
 *
 * A write target counts as the ledger when its BASENAME is `sessions.jsonl`,
 * in any directory — including a tmp-repo fixture. Not "every .jsonl": exactly
 * the ledger's own filename. Matching the basename rather than the full
 * `.orchestrator/metrics/sessions.jsonl` suffix closes the
 * `cd .orchestrator/metrics && echo … >> sessions.jsonl` hole. Tmp ledgers are
 * guarded too, at no cost: test fixtures write them from Node (`writeFileSync`),
 * which this shell-command hook never sees.
 *
 * ## How the command is read (GitLab #958 follow-up, security review 2×MED)
 *
 * The first cut used a redirect REGEX over the raw string plus a per-character
 * "is this index quoted?" mask. Both halves leaked, and both leaks were
 * demonstrated to write the ledger:
 *
 *   - MED-1 — the mask modelled only `'…'` and `"…"`. One apostrophe from a
 *     shell COMMENT (`# don't forget the record`), a HERE-DOC body (`it's
 *     fine`) or an ANSI-C literal (`$'a\'b'`) left it stuck in "single" for the
 *     rest of the command, and the real `>>` after it was skipped. English
 *     prose is full of apostrophes, so `# don't …` is the EXPECTED shape of the
 *     accident this guard exists to catch, not an adversarial construction.
 *   - MED-2 — the regex captured ONE quoting run, so a target assembled from
 *     several (`"$PWD"/…/sessions.jsonl`, `.orchestrator/metrics/"sessions.jsonl"`,
 *     `My\ Repo/…/sessions.jsonl`, `"."/…/sessions.jsonl`) was captured wrong
 *     and its tail never examined. Two of those four contain no variable at all.
 *
 * Both classes are STATICALLY resolvable, so "a PreToolUse hook cannot know the
 * target" never covered them. The regex + mask are gone. {@link scanCommand} is
 * a single quote-aware pass that understands comments, here-doc bodies,
 * `$'…'` / `$"…"`, backslash escapes, fd duplication (`2>&1` contributes no
 * target) and multi-run words — it returns the RESOLVED redirect targets, so
 * all four MED-2 forms reduce to the same basename. The same pass emits a
 * sanitized command (comments and here-doc bodies removed, output redirect
 * operators, their fd number AND their targets elided) for the
 * `tee`/`dd`/`cp`/`mv` matcher.
 *
 * ## Why this scanner is NOT redundant with `tokenizeCommand` (#965 follow-up)
 *
 * #965 taught the shared lexer comments, here-doc bodies and `$'…'`, which
 * removes the ORIGINAL reason this pass existed. It is kept anyway, because two
 * things it produces are structurally absent from `tokenizeCommand` — measured,
 * not assumed:
 *
 *   1. **The `balanced` flag.** `tokenizeCommand('echo "x')` returns tokens
 *      shaped `{text, quoted}` — there is no third field, and its unterminated-
 *      quote path deliberately fails OPEN (flush + mark quoted) so a wedged
 *      lexer cannot block every Bash call. That is right for a lexer serving
 *      nine rules; it is wrong here, where `findLedgerWrite` must fail CLOSED.
 *      The signal is destroyed inside the lexer, so no consumer can recover it.
 *   2. **Redirect-target elision.** `tokenizeCommand` emits the redirect TARGET
 *      as an ordinary token by design (its docblock: dropping it "would have
 *      silently changed rm-allowlist verdicts"). Feeding the raw command to the
 *      `cp`/`mv` branch therefore picks the wrong destination:
 *      `cp foo …/sessions.jsonl > /dev/null` resolves dest=`/dev/null` and
 *      ALLOWS, where the sanitized form resolves dest=`…/sessions.jsonl` and
 *      denies. Deleting the sanitizer re-opens a proven ledger write path.
 *
 * ## Wrapper + segment parsing is the LIB's, not a local copy (#991)
 *
 * This module used to carry three near-twins of shared machinery: a local
 * `splitSegments`, a local `resolveVerb`, and a FLAGBLIND `VERB_PREFIXES` set.
 * The copies drifted, and the drift was fail-OPEN: `VERB_PREFIXES` skipped only
 * the wrapper WORD and never its arguments, so `sudo -u root tee -a <ledger>`
 * resolved to the verb `-u`, `tee` was never in verb position, and the write
 * was ALLOWED. All fourteen wrapper spellings in the test table were measured
 * ALLOW before this change — the guard reported a safety it did not provide.
 *
 * They are gone. `splitChainSegments` and `resolveSegmentVerb` now come from
 * `scripts/lib/command-blocker.mjs` — the same primitives
 * hooks/pre-bash-destructive-guard.mjs consumes, imported DIRECTLY from the
 * source module for the reason stated there: the `hardening.mjs` barrel
 * deliberately does not re-export the #982/#983 primitives, and one import edge
 * keeps this hook's dependency graph unambiguous. The deleted `VERB_PREFIXES`
 * was a strict SUBSET of the lib's `WRAPPER_UNWRAP` table (6 ⊂ 9), so the
 * switch ADDS `doas`/`timeout`/`stdbuf` plus flag-awareness and removes nothing.
 *
 * `resolveSegmentVerb` additionally reports `wrapperArgs` — the value-taking
 * wrapper flags consumed on the way to the verb. One of those operands is
 * itself a WRITE: `/usr/bin/time -o <file>` TRUNCATES `<file>` (BSD time(1):
 * "If file exists and the -a flag is not specified, the file will be
 * overwritten"), while the verb is whatever `time` goes on to run. The target
 * is therefore invisible in both `verb` and `args`, which is why
 * `/usr/bin/time -o <ledger> npm test` was allowed and now denies.
 * `resolveSegmentVerb` itself supplies the file-vs-option semantics: each
 * write-destination operand is flagged `writesFile: true` from its per-wrapper
 * `fileArgFlags` table (#996.1), so this guard keys on that flag directly and no
 * longer keeps a local `<wrapper>:<flag>` pair list that had to track the lexer's
 * grammar by hand. The bash
 * KEYWORD `time` is unaffected: it rejects the flag outright
 * (`bash -c 'time -o x echo hi'` → "-o: command not found"), so only
 * `/usr/bin/time`, `command time` and `env time` can carry it at all.
 *
 * Fail-CLOSED on an unbalanced quote: if the scan ends mid-quote the command is
 * one bash itself would reject with a syntax error, so denying it when it
 * mentions the ledger costs ~0 in false positives and removes "leave the lexer
 * confused" as a bypass strategy. This is the one place the guard is closed
 * rather than open, and it is closed because the alternative is a silent skip.
 *
 * ## Interpreter eval payloads (GitLab #1408)
 *
 * The blind spot this file used to NAME became the habitual shape. On
 * 2026-09-19 a coordinator appended its own `sessions.jsonl` record with
 * `node --input-type=module -e "… appendFileSync('.orchestrator/metrics/
 * sessions.jsonl', JSON.stringify(rec) + '\n')"`; `emit-session.mjs` never ran
 * that session, and the record landed with `ended_at` instead of `completed_at`
 * and four required fields missing. Measured over 58 transcripts of this repo:
 * 438 Bash commands mention the ledger, the SHELL write shapes above occurred
 * **0 times**, and 46 are interpreter one-liners. Fleet-wide: 40 interpreter
 * write calls, 38 with the ledger path as the FIRST argument. The guard was
 * aimed at a shape nobody uses.
 *
 * What is covered now: ONE predicate (`findInterpreterLedgerWrite`), hung off
 * the SAME per-segment loop as every other matcher here, so scoping is per
 * STATEMENT — `node -e '<read>' ; echo ok` allows, `cmd && node -e '<append>'`
 * denies on the second statement alone. It takes the eval-flag operand
 * (`-e`/`--eval`/`-p`/`--print`, `python -c`, `perl -e`, `ruby -e`,
 * `deno eval`, in separated / attached / bundled (`node -pe`) / `=`-joined
 * spelling) and denies iff a write call from a CLOSED list (`appendFile(Sync)`, `writeFile(Sync)`,
 * `createWriteStream`; Python `open(…, 'a'|'w'|'x'|…)`; Ruby `File.write` /
 * `IO.write` / `File.open`; Perl's two `open` forms) has the literal basename
 * `sessions.jsonl` in its FIRST ARGUMENT TEXT.
 *
 * The first-argument scoping is load-bearing, not an optimisation: keying on
 * mere co-occurrence denies all three of the ledger READS measured in this
 * repo's transcripts (each reads the ledger and writes
 * `.orchestrator/tmp/session-entry.json` before piping into
 * `emit-session.mjs`), and denies `readFileSync('…/sessions.jsonl')` +
 * `writeFileSync('/tmp/x')` in one one-liner.
 *
 * KNOWN LIMITS — these stay limits, deliberately (BV-004):
 *   - The path held in a VARIABLE: `const p = '…/sessions.jsonl';
 *     appendFileSync(p, …)`. No constant propagation here; the first-argument
 *     text carries no basename.
 *   - A here-doc-fed interpreter (`node <<'EOF' … EOF`) — the body is skipped
 *     upstream by `scanCommand`, so no payload reaches this predicate.
 *   - An invoked SCRIPT FILE (`node tools/append.mjs`) — the ledger name is not
 *     in the command string at all.
 *   - A write API outside the closed list (`fs.open` + `write`, a stream from a
 *     helper, `Deno.writeTextFile`), and Python kwargs-only `open(file=…,
 *     mode='a')`.
 *   REVISIT TRIGGER: re-run the transcript census (`rg` for interpreter
 *   one-liners naming the ledger). If a shape from the four bullets above
 *   appears in ANY real transcript, widen the predicate then — not before. A
 *   guard widened against imagined shapes buys false positives at full price.
 *
 * ## What this does NOT catch (stated plainly — the bounds are the contract)
 *
 *   - Indirection through a variable: `>> "$LEDGER"`, `tee "$LEDGER"`,
 *     `exec 3>"$LEDGER"; echo x >&3`. A PreToolUse hook sees the unexpanded
 *     string; the target is genuinely unknowable here.
 *   - A target whose BASENAME only exists after expansion:
 *     `>> $(echo sessions.jsonl)`, `>> "$dir/$name"`, a glob or brace form.
 *     What matters is whether the literal `sessions.jsonl` survives in the
 *     command string — the DIRECTORY half may expand freely and is still
 *     denied (`"$PWD"/…/sessions.jsonl`, `$HOME/…/sessions.jsonl`,
 *     `"$(pwd)/…/sessions.jsonl"` and `exec 3> …/sessions.jsonl` all deny;
 *     verified, not assumed).
 *   - Since #1665 a `$(…)` / backtick substitution — quoted or not, nested
 *     double quotes included — is parsed as its own command line, so
 *     `echo "$(echo x >> …/sessions.jsonl)"` and
 *     `echo "$(node -e "…appendFileSync('…/sessions.jsonl',…)")"` deny. Three
 *     substitution shapes stay out: a `case` pattern's `)` inside a body ends
 *     it early; a body nested past MAX_PAYLOAD_DEPTH is marked, not judged;
 *     and a double-quoted body this lexer cannot parse is allowed with an
 *     `unparsed-substitution` notice instead of failing closed (a real
 *     `printf '… "x" …'` description denied before that rule).
 *   - A directory destination reached by `cd`: `cp /tmp/sessions.jsonl .` inside
 *     the metrics directory. Only a destination that spells
 *     `.orchestrator/metrics` is judged.
 *   - In-place editors: `sed -i`, `perl -i`, `ed`, an interactive editor.
 *   - A write performed by a SCRIPT FILE the command invokes
 *     (`node tools/append.mjs`) — the ledger name never appears in the command
 *     string at all, so nothing here can see it. Interpreter EVAL payloads
 *     (`node -e`, `python3 -c`) used to sit in this bullet too; since #1408 they
 *     are covered — see "Interpreter eval payloads" below for the exact bound.
 *   - A here-doc-fed interpreter (`node <<'EOF' … EOF`): here-doc BODIES are
 *     skipped as the data they are, so the payload never reaches the matcher.
 *   - A shell `-c` payload the segment does not NAME a shell for. Since
 *     2026-09-20 a `-c` operand following a `bash`/`sh`/`zsh`/`dash`/`ksh`/`su`
 *     TOKEN is re-entered by the same matcher (`bash -c '… >> …/sessions.jsonl'`
 *     and `xargs -I{} sh -c '…'` both deny), but three shapes stay out:
 *     `ssh host '… >> …/sessions.jsonl'` (a REMOTE ledger — not this repo's
 *     file, so out of scope by nature, not by omission); a payload whose shell
 *     is only reachable through expansion (`"$SHELL" -c …`, `eval "$CMD"`);
 *     and a payload nested past MAX_PAYLOAD_DEPTH (2) — that cut is marked, not
 *     silent, when the dropped payload mentions the ledger (#998 item 2).
 *     This bullet REPLACES the one #1408 deleted (it named
 *     `bash -c '… >> …/sessions.jsonl'` as uncovered, which was true, and the
 *     replacement bullet narrowed the claim to script files and here-docs while
 *     the hole stayed open — a guard may have limits, it may not misstate them).
 *     REVISIT TRIGGER: re-run the transcript census for interpreter one-liners
 *     naming the ledger; widen only if one of these three shapes appears in a
 *     REAL transcript.
 *   - Obfuscation: `eval`, `base64 -d | sh`, a here-doc-fed shell. Here-doc
 *     BODIES are skipped as the data they are — `bash <<EOF … EOF` therefore
 *     hides its payload from this matcher by construction.
 *   - `sponge`, `install`, `rsync`, `awk > file` and other less common write
 *     verbs (a redirect inside an `awk` program string is quoted data here).
 *   - The Write/Edit/MultiEdit tools — a different PreToolUse matcher entirely,
 *     guarded by `hooks/pre-edit-sessions-ledger-guard.mjs` (#1443), not this
 *     hook's surface.
 *   - The #385 repair-apply subshell/backtick deny (`unwrapSubshellLayers`)
 *     only unwraps a command that IS, in its entirety, one wrapped run. A
 *     wrapper inside a larger command —
 *     `x=$(node scripts/repair-invalid-sessions.mjs --apply)` — is no longer a
 *     gap since #1665: the substitution body reaches the general matcher and
 *     denies there.
 *
 * This is a guard against the accident that actually happened, not a
 * containment boundary. Determined circumvention is out of scope by design.
 *
 * ## Fail-open on internal error
 *
 * A crash allows the command (exit 0, empty stdout) and warns on stderr,
 * matching every sibling Bash guard in this repo. This is a nudge on a
 * developer machine, not a security boundary: a wedged guard that blocks every
 * Bash call is strictly worse than a missed enforcement, and the visibility
 * half of #958 (the session-start ledger-integrity banner) catches what slips
 * through. Under the #906 exit-0 protocol, "fail-open" is literally exit 0 with
 * no stdout envelope — the harness reads no decision and proceeds.
 *
 * A LOAD failure is a distinct class since #993: the repo dependencies (`io.mjs`,
 * `command-blocker.mjs`) are bound LATE (dynamic `import()` in `bootstrap()`), so
 * a link-time SyntaxError in either becomes a catchable runtime error that
 * banners GUARD INACTIVE on stderr instead of the pre-#993 exit-1 / 0-byte crash
 * that disarmed the guard invisibly under the exit-0 protocol. The
 * `command-blocker` half additionally recovers its COMMITTED source via
 * `git show HEAD:` (banner: DEGRADED, guard still armed against HEAD) — the whole
 * mechanism lives in `_lib/guard-source-loader.mjs` (`armGuard`).
 *
 * ## Override
 *
 *   SO_DISABLED_HOOKS=pre-bash-sessions-ledger-guard   (session-level)
 *   SO_HOOK_PROFILE=minimal|off
 *
 * Deliberately session-level and not in-command: an in-command escape hatch
 * would be one more string for a hurried agent to paste, i.e. the discipline
 * failure this hook exists to replace.
 */

import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { shouldRunHook } from './_lib/profile-gate.mjs';
import { isMainModule } from '../scripts/lib/is-main-module.mjs';
import { spawnSync } from '../scripts/lib/native-command.mjs';
import { hookProgram } from '../scripts/lib/program-lookup.mjs';

// ---------------------------------------------------------------------------
// #993 — late-bound repo dependencies
//
// `io.mjs` (readStdin/emitAllow/emitDeny) and `command-blocker.mjs`
// (tokenizeCommand/resolveSegmentVerb/splitChainSegments) used to be STATIC
// imports. A SyntaxError in either failed at ESM LINK time, before the first
// statement here ran: node exited 1 with 0 bytes on stdout, and the
// `main().catch(...)` handler at the bottom of this file was structurally
// unreachable. Under the exit-0 PreToolUse protocol (#906) that crash is, on the
// only decision-bearing channel, INDISTINGUISHABLE from an explicit
// `emitAllow()` — the guard failed open and silently.
//
// This hook is fail-open BY DESIGN (a nudge, not a boundary — see the module
// docblock), so a silent disarm is a smaller loss here than in the
// destructive-guard. It is still a loss: the #958 corruption class stops being
// caught with no sign it stopped. Binding these late (dynamic `import()` inside
// `bootstrap()`) turns the link-time crash into a catchable runtime error, which
// is what makes the GUARD INACTIVE banner in `_lib/guard-source-loader.mjs`
// reachable at all.
//
// `command-blocker.mjs` is held as a NAMESPACE object (`blocker.*`) rather than
// three destructured bindings on purpose: the required-export list then exists in
// exactly one place — the `requires` array on the `blocker` spec passed to
// `armGuard` — which validates BOTH the working-tree copy and the HEAD copy
// against it, so a partial namespace banners GUARD INACTIVE instead of arming a
// guard that fails open per command.
//
// `profile-gate.mjs` stays static on purpose — it has ZERO imports of its own and
// gates whether this hook runs at all.
// ---------------------------------------------------------------------------
/** @type {typeof import('../scripts/lib/io.mjs').readStdin} */ let readStdin;
/** @type {typeof import('../scripts/lib/io.mjs').isShellCommandTool} */ let isShellCommandTool;
/** @type {typeof import('../scripts/lib/io.mjs').emitAllow} */ let emitAllow;
/** @type {typeof import('../scripts/lib/io.mjs').emitDeny} */ let emitDeny;
/** @type {typeof import('../scripts/lib/io.mjs').emitWarn} */ let emitWarn;
/**
 * The whole `command-blocker.mjs` namespace (#991: one direct import path, not
 * via the hardening.mjs barrel, which deliberately does NOT re-export the
 * #982/#983 primitives). Held as ONE object rather than destructured so the
 * required-export set lives only on the `blocker` spec's `requires` array (#993).
 *
 * @type {Record<string, Function>|null}
 */
let blocker = null;

/**
 * Module labels `armGuard` recovered from HEAD because the working-tree copy
 * failed (parse error OR shape check). Non-empty ⇒ this hook is analysing
 * commands with the COMMITTED lexer. Surfaced on the visible stdout channel by
 * {@link flushNotices} (#1001) — the stderr DEGRADED banner alone is discarded
 * under the exit-0 protocol, which made a degraded ALLOW indistinguishable from
 * a healthy one.
 *
 * @type {string[]}
 */
let degradedLabels = [];

const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..');

/** This hook's name — threaded into the guard banners (#993: no hard-wired literal). */
const HOOK_NAME = 'pre-bash-sessions-ledger-guard';

/**
 * Consequence prose spliced VERBATIM into the DEGRADED and GUARD INACTIVE banners
 * (#993). This hook is fail-open by design, so the `inactive` text says so plainly
 * rather than borrowing the destructive-guard's "do not route around it" framing.
 */
const GUARD_CONSEQUENCE = {
  degraded: [
    '    Consequence: ledger-write enforcement IS still armed, but it is evaluating the',
    '    COMMITTED (HEAD) command lexer — any uncommitted change to that file is NOT in effect.',
  ],
  inactive: [
    '    Consequence: a direct write into .orchestrator/metrics/sessions.jsonl',
    '    (>, >>, tee, dd of=, cp/mv destination, or an interpreter payload such as',
    '    node -e / python -c — #1408) is NOT being blocked. This hook is a',
    '    fail-open nudge, not a security boundary — but repair it so the #958 corruption',
    '    class stays caught.',
  ],
};

/**
 * Project dir for banner keying, resolved WITHOUT any repo module — those are the
 * ones that may have failed to load.
 *
 * @returns {string}
 */
function bannerProjectDir() {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

/**
 * Bind every repo dependency. Throws on any load failure; the caller banners.
 *
 * `io` gets NO HEAD fallback (a missing export surfaces as a plain TypeError at
 * its single call site — no half-armed guard to protect against). `blocker` opts
 * into the `git show HEAD:` recovery (it is dependency-free — its only import is
 * `node:path`) and carries the COMPLETE required-export set, so a partial
 * namespace banners GUARD INACTIVE rather than arming a guard that fails open per
 * command.
 *
 * @returns {Promise<void>}
 */
async function bootstrap() {
  const lib = (...seg) => pathToFileURL(path.join(PLUGIN_ROOT, 'scripts', 'lib', ...seg)).href;

  const { armGuard } = await import('./_lib/guard-source-loader.mjs');
  const { modules, degraded } = await armGuard(
    {
      io: { specifier: lib('io.mjs') },
      blocker: {
        specifier: lib('command-blocker.mjs'),
        headFallback: true,
        requires: [
          'tokenizeCommand',
          'resolveSegmentVerb',
          'splitChainSegments',
          'shellCommandString',
          'suCommandStrings',
          'argvWordsWithoutRedirects',
          'pipedShellData',
          'oversizedCommand',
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
  blocker = modules.blocker;
  degradedLabels = degraded;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** The ledger's filename. A write target matches on basename equality. */
const LEDGER_BASENAME = 'sessions.jsonl';

/**
 * What a `$( … )` / backtick span becomes in `sanitized` (#1665) and in a
 * redirect word's `skeleton` (#1671): a visible `_` plus an invisible U+2063,
 * so a literal `_` in a file name is never mistaken for a substitution and
 * {@link mayNameLedgerDynamically} can treat exactly the spans as wildcards.
 */
const SUBST_PLACEHOLDER = '_\u2063';

/** The ledger's directory, repo-relative (#1671 dynamic-name rule). */
const LEDGER_DIR = '.orchestrator/metrics';

/** The repair CLI whose effective apply mode mutates the sessions ledger internally. */
const REPAIR_SCRIPT_BASENAME = 'repair-invalid-sessions.mjs';
const REPAIR_APPLY_MARKER = `${REPAIR_SCRIPT_BASENAME} --apply`;

/**
 * The ONE command string this guard treats as a sanctioned, exact-match
 * repair-apply invocation (GitLab #385).
 *
 * Without this exception the guard denied its OWN validating writer:
 * `repair-invalid-sessions.mjs --apply` mutates the ledger through
 * `repairRecord()` in `scripts/lib/session-record-repair.mjs` — the same
 * validated-write discipline this hook exists to enforce (mandatory `.bak`,
 * atomic rename, post-verification restore on failure) — yet the module
 * docblock's own "ALLOWED STRUCTURALLY" section (see the top of this file)
 * never named it, because the matcher below still resolves `node` as the verb
 * and denies on sight. The fix is deliberately an EXACT STRING match, not a
 * pattern: matching by verb/flags (as `findWriteVerbTarget` already does for
 * the deny case) cannot distinguish "the operator ran the sanctioned
 * runbook command" from "the operator ran something ADJACENT to it" — a
 * wrapper, an extra flag, a second command chained after it. `sonst weiter
 * DENY` (issue text): any deviation — chaining, piping, a wrapper, extra
 * arguments, a subshell, backticks — falls through UNCHANGED to the existing
 * deny logic below, which is why this constant is compared against the RAW,
 * merely-trimmed command string before any tokenizing/unwrapping happens.
 */
const REPAIR_APPLY_CANONICAL_COMMAND = `node scripts/${REPAIR_SCRIPT_BASENAME} --apply`;

/**
 * Every verb that IS the Node runtime (#1665). Debian/Ubuntu ship the binary as
 * `nodejs`, and a guard that recognised only `node` let
 * `nodejs scripts/repair-invalid-sessions.mjs --apply …` through. One set, read
 * by every place that asks "is this verb Node?" — the eval-payload family table
 * (`INTERPRETER_FAMILY`) carries the same two names.
 */
const NODE_VERBS = new Set(['node', 'nodejs']);
// Verbs that only print or search their operands — they never execute a script
// they name, so the non-node repair-runner rule (#1670) does not apply to them.
const TEXT_ONLY_VERBS = new Set(['echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'cat', 'head', 'tail', 'less', 'wc']);

/** This plugin's own repair script — the only sanctioned absolute operand (#1577). */
const REPAIR_ABSOLUTE_SCRIPT = path.join(PLUGIN_ROOT, 'scripts', REPAIR_SCRIPT_BASENAME);

/** Deny-message hint: every form the closed allowlist accepts (#385, #1577, #1656). */
const REPAIR_SANCTIONED_FORMS = [
  `  ${REPAIR_APPLY_CANONICAL_COMMAND}`,
  `  ${REPAIR_APPLY_CANONICAL_COMMAND} --repo-root <absolute-git-toplevel>`,
  `  node ${REPAIR_ABSOLUTE_SCRIPT} --apply --repo-root <absolute-git-toplevel>`,
  `  (--repo-root <path> may also precede --apply)`,
].join('\n');

/** A canonical, existing path with no symlink component (including parents). */
function isSymlinkFreeAbsolute(candidate) {
  if (typeof candidate !== 'string' || !path.isAbsolute(candidate) || path.resolve(candidate) !== candidate) return false;
  try {
    for (let current = candidate; ; current = path.dirname(current)) {
      if (lstatSync(current).isSymbolicLink()) return false;
      if (path.dirname(current) === current) break;
    }
    return realpathSync.native(candidate) === candidate;
  } catch {
    return false;
  }
}

/** Measurement failure never authorizes the new repair exception. */
function measuredGitRoot(cwd) {
  if (!isSymlinkFreeAbsolute(cwd)) return null;
  if (Object.keys(process.env).some((name) =>
    /^(?:GIT_DIR|GIT_WORK_TREE|GIT_COMMON_DIR|GIT_CONFIG.*|GIT_CEILING_DIRECTORIES|GIT_DISCOVERY_ACROSS_FILESYSTEM|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES)$/.test(name))) return null;
  try {
    const result = spawnSync(hookProgram('git', cwd), ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8', timeout: 2000, maxBuffer: 64 * 1024,
    });
    if (result.error || result.status !== 0) return null;
    const root = result.stdout?.trim();
    if (typeof root !== 'string' || !isSymlinkFreeAbsolute(root)) return null;
    // Local core.worktree can redirect Git's reported top-level away from cwd.
    // A measured root must physically contain this invocation, not merely be
    // the same redirected answer for both process and payload probes (#1577).
    const relative = path.relative(root, cwd);
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
    const marker = lstatSync(path.join(root, '.git'));
    return !marker.isSymbolicLink() && (marker.isDirectory() || marker.isFile()) ? root : null;
  } catch {
    return null;
  }
}

/** Conservative charset for an explicit `--repo-root` path (#1577/#1656). */
const REPAIR_ROOT_CHARSET = /^[A-Za-z0-9._/@+-]+$/;

/**
 * Parse the closed repair-apply grammar (#1577/#1656):
 *
 *   node <script> --apply
 *   node <script> --apply --repo-root <ABS>
 *   node <script> --repo-root <ABS> --apply
 *
 * Operands may be wrapped in one pair of simple quotes (a plugin root with a
 * space needs it); shell evaluation characters anywhere in the command fail
 * the parse, so double quotes cannot expand anything. Anything else — an
 * extra argument, `--repo-root=X`, a second `--repo-root`, chaining, a
 * wrapper, a trailing newline — is not this grammar.
 *
 * @param {string} command - the raw, untrimmed command
 * @returns {{ script: string, rawScript: string, root: string|null }|null}
 */
function parseRepairApply(command) {
  if (/[$`\\;|&<>()*?[\]{}~!#\r\n]/.test(command)) return null;
  const op = `("[^"]+"|'[^']+'|[^\\s'"]+)`;
  const sep = '[ \\t]+';
  const unquote = (value) => /^["']/.test(value) ? value.slice(1, -1) : value;
  const shapes = [
    { re: new RegExp(`^node${sep}${op}${sep}--apply$`), root: null },
    { re: new RegExp(`^node${sep}${op}${sep}--apply${sep}--repo-root${sep}${op}$`), root: 2 },
    { re: new RegExp(`^node${sep}${op}${sep}--repo-root${sep}${op}${sep}--apply$`), root: 2 },
  ];
  for (const shape of shapes) {
    const match = shape.re.exec(command);
    if (match) {
      return {
        rawScript: match[1],
        script: unquote(match[1]),
        root: shape.root === null ? null : unquote(match[shape.root]),
      };
    }
  }
  return null;
}

/**
 * Closed allowlist for the repair CLI beyond the bare #385 exact string
 * (#1577/#1656). The script is either the literal relative
 * `scripts/repair-invalid-sessions.mjs` or this hook's OWN plugin copy
 * (`PLUGIN_ROOT` comes from `import.meta.dirname`, which Node has already
 * realpath'd — env vars are never consulted for it); any other absolute path
 * to a file of that name, including a symlink to the real one, is DENY.
 *
 * Exactly one explicit `--repo-root <ABS>` is required here, and it is the
 * whole target identity: the CLI repairs that root and nothing else, so the
 * hook judges the root itself instead of demanding that hook cwd, payload cwd
 * and the CLI's default project dir agree. That agreement is what made the
 * repair unreachable from a consumer repo or a worktree (`getProjectDir()`
 * names the main checkout there, possibly on a foreign branch — #1656).
 * ABS must be in the conservative charset, absolute, canonical (no `..`, no
 * trailing slash, no symlink component), an existing directory that Git
 * itself reports as its own top-level, hold a regular-file
 * `.orchestrator/metrics/sessions.jsonl`, and lie outside the Vault.
 *
 * Repo modules load only inside this caught path: a broken optional resolver
 * must DENY this exception, not disarm the rest of the ledger guard (#993).
 *
 * @param {string} command - the raw, untrimmed command
 * @returns {Promise<boolean>}
 */
async function allowsRepairApply(command) {
  try {
    const parsed = parseRepairApply(command);
    if (!parsed || parsed.root === null) return false;
    const relative = parsed.rawScript === `scripts/${REPAIR_SCRIPT_BASENAME}`;
    if (!relative) {
      const script = parsed.script;
      if (script !== REPAIR_ABSOLUTE_SCRIPT ||
          !isSymlinkFreeAbsolute(script) || !lstatSync(script).isFile()) return false;
    }
    const root = parsed.root;
    if (!REPAIR_ROOT_CHARSET.test(root) || root.split('/').includes('..')) return false;
    if (!isSymlinkFreeAbsolute(root) || !lstatSync(root).isDirectory()) return false;
    if (measuredGitRoot(root) !== root) return false;
    // The target must already carry a regular-file ledger (#1577): a repo
    // without one is no repair target. EVERY component of the ledger path must
    // be symlink-free, not only the root: a scratch repo whose `.orchestrator/`
    // or `metrics/` links into the Vault would otherwise pass the Vault check
    // on the plain root while the script (realpathSync) repairs the Vault.
    const ledger = path.join(root, '.orchestrator', 'metrics', LEDGER_BASENAME);
    if (!isSymlinkFreeAbsolute(ledger) || !lstatSync(ledger).isFile()) return false;
    return !(await isVaultRepairRoot(root));
  } catch {
    return false;
  }
}

/**
 * Vault resolution failure has the Lead-authorized narrow fallback, rather
 * than disabling all absolute repairs. Keep optional config imports here so
 * they cannot disarm the ledger matcher or the relative exact exception.
 */
async function isVaultRepairRoot(root) {
  let vault;
  try {
    const { resolveVaultDir, readConfigFile } = await import('../scripts/lib/config.mjs');
    const { _parseVaultIntegration } = await import('../scripts/lib/config/vault-integration.mjs');
    const { expandTilde } = await import('../scripts/lib/common.mjs');
    let resolved;
    // An authoritative environment override does not need owner/committed IO.
    if (typeof process.env.SO_VAULT_DIR === 'string' && process.env.SO_VAULT_DIR.trim()) {
      resolved = resolveVaultDir(null);
    } else {
      const { loadOwnerConfig, validateOwnerSections } = await import('../scripts/lib/owner-yaml.mjs');
      const owner = loadOwnerConfig();
      const host = { env: process.env, ownerConfig: owner.config };
      if (!owner.source || owner.reason || !validateOwnerSections(host.ownerConfig).sections['vault-dirs'].valid) {
        throw new Error('Vault owner resolution unavailable');
      }
      resolved = resolveVaultDir(null, host);
      if (resolved.source !== 'match' && owner.droppedSections?.some(({ section }) => section === 'paths')) {
        throw new Error('Vault owner paths unavailable');
      }
      if (resolved.source === 'committed') {
        if (owner.source === 'defaults' && owner.errors?.length) throw new Error('Vault owner defaults are not measurable');
        const committed = _parseVaultIntegration(await readConfigFile(root))['vault-dir'];
        resolved = resolveVaultDir(committed, host);
      }
    }
    if (typeof resolved.value !== 'string' || !resolved.value.trim()) throw new Error('Vault path unavailable');
    vault = realpathSync.native(expandTilde(resolved.value));
  } catch {
    try {
      // Only HOME/Projects/vault is the fallback; similarly named or nested
      // vault segments elsewhere under Projects are ordinary repair targets.
      if (typeof process.env.HOME !== 'string' || !process.env.HOME.trim()) return false;
      const home = realpathSync.native(process.env.HOME);
      vault = realpathSync.native(path.join(home, 'Projects', 'vault'));
    } catch {
      return false;
    }
  }
  const relative = path.relative(vault, root);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

/**
 * How much of the offending target may appear in the deny reason.
 *
 * Load-bearing, not cosmetic. `emitDeny` clamps the whole reason to
 * DENY_REASON_MAX (#906) — so an unbounded target on the FIRST line pushes the
 * `emit-session.mjs` route, the override and the issue reference off the end,
 * and the operator gets a wall of characters with no instruction. Bounding the
 * target keeps the reason short enough that the actionable half always survives.
 */
const TARGET_ECHO_MAX = 200;

/** Verbs whose LAST non-flag argument is a write destination. */
const DEST_LAST_VERBS = new Set(['cp', 'mv']);

/**
 * How deep to follow a wrapper's command-string payload (`env -S '…'`).
 *
 * Payloads are the only recursion source here, and two levels covers every
 * shape a hurried agent produces while keeping the work bounded — a cap that
 * cannot be exhausted into a bypass because the OUTER command is still matched
 * on its own terms.
 */
const MAX_PAYLOAD_DEPTH = 2;

/**
 * How deep `scanCommand` follows nested `$(`, backticks and `(` subshells.
 * Stack safety, fail-CLOSED (#1665): unbounded recursion overflowed the stack,
 * and the fail-open crash handler turned that into an ALLOW. Past this cap the
 * scan counts as unparseable, which denies a ledger-naming command.
 */
const MAX_SCAN_NESTING = 256;

/** Unquoted characters that end a shell WORD. */
const WORD_END = new Set([';', '|', '&', '<', '>', '(', ')', '\n']);

/** `>&1`, `>&2`, `>&-`, `>&3-` duplicate a descriptor — no file target. */
const FD_DUP_RE = /^(?:\d+-?|-)$/;

/** An fd number written directly before its redirect operator (`2>`, `0<`). */
const FD_PREFIX_RE = /\d+(?=[<>])/y;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Does this path string name the sessions ledger?
 *
 * Basename equality, so `.orchestrator/metrics/sessions.jsonl`,
 * `/tmp/x/.orchestrator/metrics/sessions.jsonl` and a bare `sessions.jsonl`
 * (after a `cd`) all match, while `sessions.jsonl.bak`, `learnings.jsonl` and
 * `events.jsonl` do not.
 *
 * @param {string} target
 * @returns {boolean}
 */
function refersToLedger(target) {
  if (typeof target !== 'string' || target.length === 0) return false;
  // Normalise Windows-style separators before taking the basename so a
  // backslash-spelled path is not read as one long filename.
  const normalized = target.replace(/\\/g, '/');
  return path.posix.basename(normalized) === LEDGER_BASENAME;
}

/**
 * Is this path the ledger's own directory (`.orchestrator/metrics`, any prefix)?
 *
 * @param {string} dir
 * @returns {boolean}
 */
function isLedgerDirectory(dir) {
  const normalized = path.posix.normalize(`${dir.replace(/\\/g, '/')}/.`);
  return normalized === LEDGER_DIR || normalized.endsWith(`/${LEDGER_DIR}`);
}

/**
 * The directory a `cp`/`mv` call names with `-t DIR` / `--target-directory`
 * (separated, attached or bundled as in `-vt DIR`), or null. `S` ends a bundle:
 * the rest of that word is the backup suffix, not more flags; with nothing after
 * it, the next word is.
 *
 * @param {Array<{ text: string }>} args - tokens after the verb
 * @returns {string|null}
 */
function targetDirectoryOperand(args) {
  for (let i = 0; i < args.length && args[i].text !== '--'; i++) {
    const m = /^(?:-(?:(?![St])[A-Za-z])*t|--target-directory(?:=|$))(.*)$/s.exec(args[i].text);
    if (m) return m[1] || (args[i + 1]?.text ?? null);
    if (/^(?:-(?:(?![St])[A-Za-z])*S|--suffix)$/.test(args[i].text)) i += 1;
  }
  return null;
}

/**
 * Could a write target whose basename a command substitution (partly) decides
 * be the ledger (#1671)? `target` carries {@link SUBST_PLACEHOLDER} where each
 * substitution stood. True when the target's directory is the ledger directory
 * and the basename skeleton — each placeholder read as "any text" — can match
 * `sessions.jsonl`: `$(echo sessions).jsonl`, `sess$(echo ions).jsonl`, a bare
 * `$(…)`. `$(date).log` or `events-$(date).jsonl` cannot, and stay allowed.
 *
 * Ceiling: only the literal `.orchestrator/metrics/` spelling is known. A name
 * decided by a VARIABLE (`$F`), or a dynamic name after `cd` into the metrics
 * dir, is not judged. Measured still-ALLOW pre-existing forms (security review):
 * - parameter expansion: `${x}.jsonl`, `$x.jsonl` (no substitution placeholder)
 * - brace expansion: `{sessions,x}.jsonl`
 * - globs: `session?.jsonl`, `sessions.json[l]`
 * - ANSI-C hex escapes: `$'\x73essions'` (escape kept literal, not decoded)
 * - the `install` / `rsync` verbs (no write-verb branch)
 * - the prefilter needs the literal `.orchestrator/metrics/` spelling, so
 *   `.orchestrator/x/../metrics/$(…)` is never normalized or judged
 * Revisit trigger: a measured ledger write of any of these shapes, or a
 * sessions.jsonl corruption whose writer used one.
 *
 * @param {string} target
 * @returns {boolean}
 */
function mayNameLedgerDynamically(target) {
  if (typeof target !== 'string' || !target.includes(SUBST_PLACEHOLDER)) return false;
  const normalized = target.replace(/\\/g, '/');
  if (!isLedgerDirectory(path.posix.dirname(normalized))) return false;
  const skeleton = path.posix.basename(normalized)
    .split(SUBST_PLACEHOLDER)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${skeleton}$`).test(LEDGER_BASENAME);
}

/**
 * The write-target verdict every write-verb branch shares: the target itself
 * when it names the ledger, a fail-closed label when only a substitution could
 * decide that (#1671), else null.
 *
 * @param {string} target
 * @returns {string|null}
 */
function ledgerWriteHit(target) {
  if (refersToLedger(target)) return target;
  if (mayNameLedgerDynamically(target)) {
    return `${target.split(SUBST_PLACEHOLDER).join('$(…)')} (command substitution decides the target — not statically resolvable, denied fail-closed)`;
  }
  return null;
}

/**
 * Does this token name the repair CLI by its immediate script operand basename?
 *
 * @param {string} target
 * @returns {boolean}
 */
function refersToRepairScript(target) {
  if (typeof target !== 'string' || target.length === 0) return false;
  const normalized = target.replace(/\\/g, '/');
  return path.posix.basename(normalized) === REPAIR_SCRIPT_BASENAME;
}

/**
 * Strip exactly ONE layer of `$( … )`, backtick, or bare `( … )` wrapping from
 * `s`, when `s` (already trimmed) is wholly that one wrapped run. Returns
 * `null` when `s` is not wrapped, or when a bare-paren/`$(…)` wrapper's
 * interior has unbalanced parens (ambiguous — leave it alone rather than
 * unwrap something that was not really a single wrapped command).
 *
 * Deliberately narrow: this is NOT a general shell parser. It exists only to
 * answer "is this string exactly the canonical repair-apply command sitting
 * inside one layer of command-substitution/subshell syntax" (see
 * {@link unwrapSubshellLayers} and GitLab #385 test (c)). History: the shared
 * `blocker.tokenizeCommand` once glued a leading `$(`/`` ` ``/`(` onto the next
 * word (#385 measured `$(node` as one token), so the verb matcher never saw
 * `node` in a wrapped command. That is no longer true — `scanCommand` (#1665)
 * and the shared tokenizer (#1667, e6adbcc7) both split those spans. The unwrapping stays
 * because two checks in `main()` still need the wrapped command's interior as
 * a STRING: the absolute-operand regex and the dedicated "wrapped" deny text.
 *
 * @param {string} s - already-trimmed candidate
 * @returns {string|null} the unwrapped, trimmed interior, or null
 */
function unwrapSingleSubshellLayer(s) {
  const balanced = (inner) => {
    let depth = 0;
    for (const ch of inner) {
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth < 0) return false; }
    }
    return depth === 0;
  };
  if (s.length >= 4 && s.startsWith('$(') && s.endsWith(')')) {
    const inner = s.slice(2, -1);
    return balanced(inner) ? inner.trim() : null;
  }
  if (s.length >= 2 && s.startsWith('`') && s.endsWith('`')) {
    return s.slice(1, -1).trim();
  }
  if (s.length >= 2 && s.startsWith('(') && s.endsWith(')')) {
    const inner = s.slice(1, -1);
    return balanced(inner) ? inner.trim() : null;
  }
  return null;
}

/**
 * Repeatedly apply {@link unwrapSingleSubshellLayer} up to `maxDepth` times.
 * Bounded the same way payload recursion is bounded elsewhere in this file —
 * no realistic hand-typed command nests this deep, and the outer command is
 * still matched on its own terms regardless of how far this unwrapping gets.
 *
 * @param {string} command
 * @param {number} [maxDepth]
 * @returns {string}
 */
function unwrapSubshellLayers(command, maxDepth = 3) {
  let current = command.trim();
  for (let n = 0; n < maxDepth; n++) {
    const next = unwrapSingleSubshellLayer(current);
    if (next === null) break;
    current = next;
  }
  return current;
}

/**
 * Node's own `--help` output is the source of truth for the runtime-option
 * grammar. A hand-maintained option set is necessarily stale as Node adds
 * runtime flags (for example, Node 24's `--experimental-worker-inspection`).
 *
 * The parser only records option names and whether the help specification says
 * the option takes a value. Optional inline values such as `--inspect[=...]`
 * deliberately do not consume the next token: Node treats a separated token as
 * the script in that form. Aliases inherit the value-taking shape of the whole
 * help row (`--loader, --experimental-loader=...`).
 *
 * @returns {{ available: true, grammar: Map<string, { takesNextValue: boolean }> } |
 *   { available: false, reason: string }}
 */
function loadNodeOptionGrammar() {
  // The command under judgement starts `node`. When this hook itself runs on Bun
  // (SO_NODE_BIN, #2516), process.execPath would print Bun's help instead.
  const node = process.versions.bun ? hookProgram('node') : process.execPath;
  const result = spawnSync(node, ['--help'], {
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string') {
    return { available: false, reason: 'spawn-failed' };
  }
  if (!/^Usage: node \[options\]/m.test(result.stdout)) {
    return { available: false, reason: 'malformed-help' };
  }

  const grammar = new Map();
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('-')) continue;

    const specification = trimmed.split(/\s{2,}/, 1)[0];
    const aliases = specification.split(',').map((alias) => alias.trim());
    const names = aliases
      .map((alias) => /^(-{1,2}[A-Za-z0-9][A-Za-z0-9-]*)/.exec(alias)?.[1])
      .filter((name) => typeof name === 'string');
    if (names.length === 0) continue;

    const takesNextValue = aliases.some((alias) => {
      const equals = alias.indexOf('=');
      const optionalValue = alias.indexOf('[');
      return equals >= 0 && (optionalValue < 0 || equals < optionalValue);
    });
    for (const name of names) grammar.set(name, { takesNextValue });
  }

  // These stable Node help entries make a truncated or otherwise incomplete
  // output unavailable rather than an empty grammar that silently allows.
  if (!grammar.has('--version') || !grammar.has('--eval')) {
    return { available: false, reason: 'malformed-help' };
  }
  return { available: true, grammar };
}

/** Parsed lazily so ordinary non-Node Bash commands do not spawn a child process. */
let nodeOptionGrammar;

/**
 * Return Node's runtime-option grammar, loading it only when a Node command
 * actually presents an option token for resolution.
 *
 * @returns {{ available: true, grammar: Map<string, { takesNextValue: boolean }> } |
 *   { available: false, reason: string }}
 */
function getNodeOptionGrammar() {
  if (!nodeOptionGrammar) nodeOptionGrammar = loadNodeOptionGrammar();
  return nodeOptionGrammar;
}

/** Node modes in which a later token is not an executing script operand. */
const NODE_EVAL_OPTIONS = new Set(['-e', '--eval', '-p', '--print']);
const NODE_CHECK_OPTIONS = new Set(['-c', '--check']);

/**
 * Return the option name without an inline `=value` suffix.
 *
 * @param {string} text
 * @returns {string}
 */
function nodeOptionName(text) {
  const equals = text.indexOf('=');
  return equals > 0 ? text.slice(0, equals) : text;
}

/**
 * Resolve Node's actual script operand from tokens immediately following `node`.
 *
 * Values consumed by the runtime's own help-derived options are never candidates
 * for the script. Eval/print/check modes have no executing script operand for
 * this guard's contract, so their following tokens cannot activate the repair
 * mutation rule. Unknown options stop resolution rather than causing a later
 * argument to be searched.
 *
 * @param {Array<{ text: string, quoted: boolean }>} args
 * @returns {{ scriptIndex: number }|{ unavailable: true, reason: string }|null}
 */
function resolveNodeScriptOperand(args) {
  for (let i = 0; i < args.length;) {
    const text = args[i].text;
    const name = nodeOptionName(text);

    if (text === '--') return i + 1 < args.length ? { scriptIndex: i + 1 } : null;

    if (NODE_EVAL_OPTIONS.has(name)) return null;
    if ((text.startsWith('-e') || text.startsWith('-p')) && !text.startsWith('--') && text.length > 2) {
      return null;
    }
    if (NODE_CHECK_OPTIONS.has(name)) return null;

    if (!text.startsWith('-')) return { scriptIndex: i };

    const grammarState = getNodeOptionGrammar();
    if (!grammarState.available) return { unavailable: true, reason: grammarState.reason };

    const option = grammarState.grammar.get(name);
    if (option?.takesNextValue) {
      i += text.includes('=') ? 1 : 2;
      continue;
    }
    if (option) {
      i++;
      continue;
    }

    return null;
  }
  return null;
}

/**
 * Skip a quoted run that OPENS at `open`.
 *
 * @param {string} command
 * @param {number} open - index of the opening quote character
 * @param {boolean} escapes - true when `\` escapes the next char (double / ANSI-C)
 * @returns {number} index just past the closing quote, or -1 when never closed
 */
function skipQuotedRun(command, open, escapes) {
  const quote = command[open];
  for (let i = open + 1; i < command.length; i++) {
    const ch = command[i];
    if (escapes && ch === '\\' && i + 1 < command.length) { i++; continue; }
    if (ch === quote) return i + 1;
  }
  return -1;
}

/**
 * Read ONE shell word starting at `i`, resolving quoting and escapes to the
 * logical value bash would pass as an argument.
 *
 * This is the MED-2 fix: a word is a sequence of runs, not a single one, so
 * `"$PWD"/.orchestrator/metrics/sessions.jsonl`,
 * `.orchestrator/metrics/"sessions.jsonl"`, `My\ Repo/…/sessions.jsonl` and
 * `"."/…/sessions.jsonl` all resolve to a value whose basename is the ledger.
 *
 * #1670 — with `onSubstitution`, an unquoted OR double-quoted `$(…)` or backtick span is part of
 * the word instead of ending it at its `(`: `>> $(pwd)/…/sessions.jsonl` used to
 * read as the target `$`, after which the scanner took `(pwd)` for a subshell and
 * never judged the write. The span's raw text stands in the value, so the
 * basename is still the static last component (a span's `)` / backtick can never
 * end in `sessions.jsonl`). `dynamic` reports whether a span sits in that LAST
 * component, i.e. whether the basename is not statically known.
 *
 * @param {string} command
 * @param {number} i
 * @param {(bodyStart: number, stop: string) => number} [onSubstitution] - scans
 *   the body and returns the index just past its closing character, or -1
 * `native` is the skeleton with the backslashes Bash keeps inside "…" (it drops
 * one only before `$`, a backtick, `"`, another backslash and a newline). On
 * Windows they are path separators: `>> "C:\repo\…\sessions.jsonl"` writes the
 * ledger, while `value` runs the components together. Callers judge it as an
 * ADDITIONAL reading, so nothing `value` denied becomes allowed.
 *
 * @returns {{ value: string, skeleton: string, native: string, end: number, balanced: boolean, dynamic: boolean }}
 */
function readWord(command, i, onSubstitution) {
  let value = '';
  // `value` with every substitution replaced by SUBST_PLACEHOLDER (#1671).
  let skeleton = '';
  let native = '';
  let state = 'normal';
  let dynamic = false;
  const add = (text) => {
    value += text;
    skeleton += text;
    native += text;
    if (text.includes('/')) dynamic = false;
  };
  while (i < command.length) {
    const ch = command[i];

    if (state === 'single') {
      if (ch === "'") { state = 'normal'; i++; continue; }
      add(ch); i++; continue;
    }
    if (state === 'double' || state === 'ansi') {
      if (ch === (state === 'double' ? '"' : "'")) { state = 'normal'; i++; continue; }
      if (ch === '\\' && i + 1 < command.length) {
        if (state === 'double' && command[i + 1] === '\n') { i += 2; continue; }
        if (state === 'double' && !'$`"\\'.includes(command[i + 1])) native += ch;
        add(command[i + 1]); i += 2; continue;
      }
      // Bash expands `$(…)` and backticks inside "…" (never inside '…' or $'…'),
      // so a double-quoted span decides the name exactly like an unquoted one.
      if (!(state === 'double' && onSubstitution && ((ch === '$' && command[i + 1] === '(') || ch === '`'))) {
        add(ch); i++; continue;
      }
    }

    if (onSubstitution && ((ch === '$' && command[i + 1] === '(') || ch === '`')) {
      const isDollarParen = ch === '$';
      const end = onSubstitution(isDollarParen ? i + 2 : i + 1, isDollarParen ? ')' : '`');
      if (end === -1) return { value, skeleton, native, end: i, balanced: false, dynamic: true };
      value += command.slice(i, end);
      skeleton += SUBST_PLACEHOLDER;
      native += SUBST_PLACEHOLDER;
      dynamic = true;
      i = end;
      continue;
    }
    if (/\s/.test(ch) || WORD_END.has(ch)) break;
    if (ch === '\\' && command[i + 1] === '\n') { i += 2; continue; } // line continuation
    if (ch === '\\' && i + 1 < command.length) { add(command[i + 1]); i += 2; continue; }
    if (ch === "'") { state = 'single'; i++; continue; }
    if (ch === '"') { state = 'double'; i++; continue; }
    if (ch === '$' && command[i + 1] === "'") { state = 'ansi'; i += 2; continue; }
    if (ch === '$' && command[i + 1] === '"') { state = 'double'; i += 2; continue; }
    add(ch); i++;
  }
  return { value, skeleton, native, end: i, balanced: state === 'normal', dynamic };
}

/**
 * Skip a here-doc body starting at `from`, returning the index just past the
 * terminator line (or the end of input when the terminator never arrives).
 *
 * @param {string} command
 * @param {number} from
 * @param {string} delim
 * @param {boolean} stripTabs - `<<-` form: leading tabs on the terminator ignored
 * @returns {number}
 */
function skipHeredocBody(command, from, delim, stripTabs) {
  let i = from;
  while (i < command.length) {
    let lineEnd = command.indexOf('\n', i);
    if (lineEnd === -1) lineEnd = command.length;
    const raw = command.slice(i, lineEnd);
    const line = stripTabs ? raw.replace(/^\t+/, '') : raw;
    i = lineEnd + 1;
    if (line === delim) return Math.min(i, command.length);
  }
  return command.length;
}

/**
 * One quote-aware pass over the command.
 *
 * Returns every RESOLVED redirect target, plus a sanitized command for the
 * write-verb matcher: comments and here-doc bodies removed, output redirect
 * operators elided with their fd number and target. `$'…'` and `<` / `<<<`
 * stay as written: the shared lexer decodes the one and reads the others.
 * `balanced` is false when the scan ended inside an unterminated quote or
 * substitution — a command bash would reject, and the fail-closed trigger
 * (see docblock).
 *
 * #1665 — subshells, command substitutions and brace groups. The shared
 * tokenizer treats `(`, `$(`, `` ` ``, `{` as ordinary word characters, so
 * `true && (node -e …)` lexed `(node` as one word and every verb-keyed check
 * went blind inside ANY wrapper. This pass therefore parses them as spans:
 *
 *   - `$(…)` and `` `…` `` — quoted or not — are scanned recursively to their
 *     quote-aware closing `)` / backtick (a `"` inside the body opens a NEW
 *     quoting context, as in bash, and no longer ends the outer `"…"`). The
 *     body is returned in `substitutions` for the caller to judge as its own
 *     command line, and the span becomes SUBST_PLACEHOLDER (a `_`) in `sanitized`, so
 *     the surrounding WORD stays whole: `tee -a $(pwd)/…/sessions.jsonl` reads
 *     as `tee -a _/…/sessions.jsonl`, not as three statements.
 *   - a bare `( … )` subshell and a `{ … ; }` group (reserved words only —
 *     never `{}` or `${…}`/`{a,b}`) become `;` separators, which puts the inner
 *     command at the head of its own segment.
 *   - redirect targets inside any span land in the one shared `targets` list.
 *
 * Only DIRECT substitution bodies are returned; a body nested in a body is
 * found when the caller re-scans the outer one (bounded by MAX_PAYLOAD_DEPTH).
 * When a substitution inside double quotes cannot be parsed, the run falls back
 * to the plain quote skip and `unparsedSubstitution` is set: the body is NOT
 * judged and the command is NOT failed closed — the top-level command was
 * balanced, so bash may well run it (a mark, never a deny).
 *
 * NAMED CEILING (BV-004): a `case` pattern's `)` inside a substitution ends the
 * body early (the bash 3.2 reading). Revisit if a measured transcript command
 * carries a `case` inside `$(…)` next to the ledger.
 *
 * @param {string} command
 * @returns {{ targets: string[], unresolvedTargets: string[], sanitized: string,
 *   balanced: boolean, substitutions: string[], unparsedSubstitution: boolean }}
 */
function scanCommand(command) {
  const targets = [];
  // #1670 — redirect targets whose basename a substitution supplies (see readWord).
  const unresolvedTargets = [];
  const substitutions = [];
  const heredocs = [];
  let unparsedSubstitution = false;
  // MAX_SCAN_NESTING bookkeeping: current span depth, and whether any span hit
  // the cap. `tooDeep` overrides the quoted-run fallback in scanDouble, which
  // would otherwise downgrade the overflow to a mere `unparsed-substitution` mark.
  let nesting = 0;
  let tooDeep = false;

  /** Skip blanks and line continuations between a redirect operator and its word. */
  const skipBlanks = (j) => {
    for (;;) {
      if (command[j] === ' ' || command[j] === '\t') j++;
      else if (command[j] === '\\' && command[j + 1] === '\n') j += 2;
      else return j;
    }
  };

  const atWordStart = (idx) => idx === 0 || /[\s;|&()<>]/.test(command[idx - 1]);

  /**
   * Scan a substitution body from `bodyStart` to its `stop` character and record
   * the body in `subs`. Nested bodies go to a throwaway list (see above).
   *
   * @returns {number} index just past the closing character, or -1 when unbalanced
   */
  function substitution(bodyStart, stop, subs) {
    const inner = scanSpan(bodyStart, stop, []);
    if (!inner) return -1;
    subs.push(command.slice(bodyStart, inner.end - 1));
    return inner.end;
  }

  /**
   * A double-quoted run opening at `open`. Text is copied verbatim except that
   * each substitution becomes `_`.
   *
   * @returns {{ out: string, end: number } | null} null when never closed
   */
  function scanDouble(open, subs) {
    const saved = {
      targets: targets.length, unresolved: unresolvedTargets.length, heredocs: heredocs.slice(), subs: subs.length,
    };
    let out = '"';
    let i = open + 1;
    while (i < command.length) {
      const ch = command[i];
      if (ch === '"') return { out: out + '"', end: i + 1 };
      if (ch === '\\' && i + 1 < command.length) { out += ch + command[i + 1]; i += 2; continue; }
      const isDollarParen = ch === '$' && command[i + 1] === '(';
      if (isDollarParen || ch === '`') {
        const end = substitution(isDollarParen ? i + 2 : i + 1, isDollarParen ? ')' : '`', subs);
        if (end === -1) {
          // Unparseable body inside a quoted run: undo what the failed attempt
          // recorded, skip the run the plain way, and mark it (#1665).
          targets.length = saved.targets;
          unresolvedTargets.length = saved.unresolved;
          heredocs.splice(0, heredocs.length, ...saved.heredocs);
          subs.length = saved.subs;
          const plainEnd = skipQuotedRun(command, open, true);
          if (plainEnd === -1) return null;
          unparsedSubstitution = true;
          return { out: command.slice(open, plainEnd), end: plainEnd };
        }
        out += SUBST_PLACEHOLDER;
        i = end;
        continue;
      }
      out += ch;
      i++;
    }
    return null;
  }

  /**
   * Scan from `i` up to `stop` (`)` or a backtick), or to the end of input when
   * `stop` is null.
   *
   * @returns {{ out: string, end: number } | null} `end` is just past `stop`;
   *   null when the input ends first (or inside an unterminated quote)
   */
  function scanSpan(i, stop, subs) {
    if (nesting >= MAX_SCAN_NESTING) {
      tooDeep = true;
      return null;
    }
    nesting++;
    try {
      return scanSpanBody(i, stop, subs);
    } finally {
      nesting--;
    }
  }

  function scanSpanBody(i, stop, subs) {
    let out = '';
    while (i < command.length) {
      const ch = command[i];

      if (stop !== null && ch === stop) return { out, end: i + 1 };

      // A `#` in word position comments out the rest of the LINE. Without this,
      // one apostrophe in English prose desynced the whole scan (MED-1).
      if (ch === '#' && atWordStart(i)) {
        while (i < command.length && command[i] !== '\n') i++;
        continue;
      }

      if (ch === '\n') {
        out += '\n';
        i++;
        while (heredocs.length) {
          const { delim, stripTabs } = heredocs.shift();
          i = skipHeredocBody(command, i, delim, stripTabs);
        }
        continue;
      }

      if (ch === '\\' && i + 1 < command.length) { out += ch + command[i + 1]; i += 2; continue; }

      // ANSI-C `$'…'`: a backslash escapes the closing quote, which the old mask
      // did not know (MED-1). Copied as written: the shared lexer decodes it, so
      // `\n` and `\'` inside a payload keep their meaning.
      if (ch === '$' && command[i + 1] === "'") {
        const end = skipQuotedRun(command, i + 1, true);
        if (end === -1) return null;
        out += command.slice(i, end);
        i = end;
        continue;
      }
      // `$"…"` (locale string) is a double-quoted run without its `$`.
      if (ch === '"' || (ch === '$' && command[i + 1] === '"')) {
        const run = scanDouble(ch === '"' ? i : i + 1, subs);
        if (!run) return null;
        out += run.out;
        i = run.end;
        continue;
      }
      if (ch === "'") {
        const end = skipQuotedRun(command, i, false);
        if (end === -1) return null;
        out += command.slice(i, end);
        i = end;
        continue;
      }

      // Here-doc: remember the delimiter now, skip the body at the next newline.
      // `<<<` is a here-STRING, not a here-doc: consumed whole, or its last two
      // `<` would read as `<<` and the following lines as a body.
      if (command.startsWith('<<<', i)) { out += '<<<'; i += 3; continue; }
      if (ch === '<' && command[i + 1] === '<') {
        let j = i + 2;
        let stripTabs = false;
        if (command[j] === '-') { stripTabs = true; j++; }
        j = skipBlanks(j);
        const w = readWord(command, j);
        if (!w.balanced) return null;
        if (w.value) heredocs.push({ delim: w.value, stripTabs });
        out += ' ';
        i = Math.max(w.end, i + 2);
        continue;
      }

      // Redirection: `>` `>>` `>|` `N>` `&>` `&>>`, plus zsh's noclobber
      // overrides (#1795) `>!` `>>|` `>>!` `&>|` `&>!` and `>&|` `>&!` `>>&|`
      // `>>&!` — the `|`/`!` suffix is syntax, the target is the NEXT word (it
      // used to land on `!`, or on nothing). The leading fd digits belong to
      // the operator: left behind, the `2` of `cp a <ledger> 2>/dev/null` read
      // as cp's destination, and in front of a command as its verb.
      if (ch >= '0' && ch <= '9' && atWordStart(i)) {
        FD_PREFIX_RE.lastIndex = i;
        if (FD_PREFIX_RE.test(command)) { i = FD_PREFIX_RE.lastIndex; continue; }
      }
      if (ch === '>' || (ch === '&' && command[i + 1] === '>')) {
        let j = ch === '&' ? i + 2 : i + 1;
        if (command[j] === '>') j++;
        if (command[j] === '|' || command[j] === '!') j++;
        if (command[j] === '&' && (command[j + 1] === '|' || command[j + 1] === '!')) {
          j += 2;
        } else if (command[j] === '&') {
          const dup = readWord(command, j + 1);
          if (FD_DUP_RE.test(dup.value)) { out += ' '; i = Math.max(dup.end, j + 1); continue; }
          j += 1;
        }
        j = skipBlanks(j);
        // #1670 — a substitution inside the target belongs to the word; its body
        // is still recorded and judged as its own command line.
        const w = readWord(command, j, (bodyStart, stop) => substitution(bodyStart, stop, subs));
        if (!w.balanced) return null;
        if (w.value) targets.push(w.value, w.native.split(SUBST_PLACEHOLDER).join('$(…)'));
        // The basename comes from a substitution and the word mentions the
        // ledger — or (#1671) the substitution could spell part of its name in
        // the ledger directory: not statically resolvable, judged fail-closed.
        if (w.dynamic && !refersToLedger(w.value) &&
            (w.value.includes(LEDGER_BASENAME) || mayNameLedgerDynamically(w.skeleton) || mayNameLedgerDynamically(w.native))) {
          unresolvedTargets.push(w.value);
        }
        out += ' ';
        i = Math.max(w.end, j, i + 1);
        continue;
      }

      // #1665 — substitutions keep their word whole (placeholder), subshells and
      // brace groups open a new command position (separator). See the docblock.
      const isDollarParen = ch === '$' && command[i + 1] === '(';
      if (isDollarParen || ch === '`') {
        const end = substitution(isDollarParen ? i + 2 : i + 1, isDollarParen ? ')' : '`', subs);
        if (end === -1) return null;
        out += SUBST_PLACEHOLDER;
        i = end;
        continue;
      }
      if (ch === '(') {
        const inner = scanSpan(i + 1, ')', subs);
        if (!inner) return null;
        out += ` ; ${inner.out} ; `;
        i = inner.end;
        continue;
      }
      // A `)` nothing here is waiting for (a `case` pattern, a stray close).
      if (ch === ')') { out += ' ; '; i++; continue; }
      if (ch === '{' && atWordStart(i) && /\s/.test(command[i + 1] ?? '')) { out += ' ; '; i++; continue; }
      if (ch === '}' && atWordStart(i) && (i + 1 === command.length || /[\s;|&)`]/.test(command[i + 1]))) {
        out += ' ; ';
        i++;
        continue;
      }

      out += ch;
      i++;
    }
    return stop === null ? { out, end: i } : null;
  }

  const top = scanSpan(0, null, substitutions);
  return {
    targets,
    unresolvedTargets,
    sanitized: top ? top.out : '',
    balanced: top !== null && !tooDeep,
    substitutions,
    unparsedSubstitution,
  };
}

// ---------------------------------------------------------------------------
// Interpreter eval payloads (#1408)
//
// ONE predicate, hung off the EXISTING per-segment loop in findWriteVerbTarget.
// Deliberately NOT a Bash parser and deliberately NOT in command-blocker.mjs:
// that module has five other consumers, and a JS payload re-entered by its SHELL
// matcher would be misread as shell.
// ---------------------------------------------------------------------------

/**
 * Interpreter verbs whose eval payload is read, mapped to the DIALECT its code
 * is judged in. `node`/`bun`/`deno` share the `fs` API surface, so one dialect
 * covers all three.
 */
const INTERPRETER_FAMILY = new Map([
  ['node', 'js'],
  ['nodejs', 'js'],
  ['bun', 'js'],
  ['deno', 'js'],
  ['python', 'python'],
  ['python2', 'python'],
  ['python3', 'python'],
  ['perl', 'perl'],
  ['ruby', 'ruby'],
]);

/** Flags whose operand is CODE, not a script path — per dialect. */
const INTERPRETER_EVAL_FLAGS = {
  js: new Set(['-e', '--eval', '-p', '--print']),
  python: new Set(['-c']),
  perl: new Set(['-e', '-E']),
  ruby: new Set(['-e']),
};

/**
 * CLOSED list of write calls per dialect. Nothing outside it is matched — a
 * matcher keyed on "the payload mentions the ledger AND writes something" was
 * measured to false-positive on all three real read one-liners in this repo's
 * transcripts (they read the ledger and write `.orchestrator/tmp/…`).
 */
const INTERPRETER_WRITE_CALLS = {
  js: ['appendFileSync', 'appendFile', 'writeFileSync', 'writeFile', 'createWriteStream'],
  python: ['open'],
  perl: ['open'],
  ruby: ['File.write', 'IO.write', 'File.open'],
};

/**
 * Collect the eval-payload operands of one interpreter invocation.
 *
 * `deno` is the odd one: its eval mode is a SUBCOMMAND (`deno eval '<code>'`),
 * not a flag. Everything else takes `-e`/`-c`-style flags in three spellings —
 * separated (`-e '<code>'`), attached (`-e'<code>'`) and `=`-joined
 * (`--eval='<code>'`).
 *
 * A QUOTED `-e` token is still treated as the flag: bash passes `'-e'` and `-e`
 * identically, so skipping the quoted spelling would be a one-character bypass.
 *
 * @param {string} verb
 * @param {string} family
 * @param {Array<{ text: string, quoted: boolean }>} args - tokens after the verb
 * @returns {string[]}
 */
function collectCodeOperands(verb, family, args) {
  const operands = [];
  if (verb === 'deno') {
    const at = args.findIndex((a) => a.text === 'eval');
    if (at === -1) return operands;
    for (const a of args.slice(at + 1)) {
      if (!a.quoted && a.text.startsWith('-')) continue;
      operands.push(a.text);
      break;
    }
    return operands;
  }

  const flags = INTERPRETER_EVAL_FLAGS[family];
  if (!flags) return operands;
  for (let i = 0; i < args.length; i++) {
    const text = args[i].text;
    const eq = text.indexOf('=');
    if (eq > 0 && flags.has(text.slice(0, eq))) { operands.push(text.slice(eq + 1)); continue; }
    if (flags.has(text)) {
      if (i + 1 < args.length) { operands.push(args[i + 1].text); i++; }
      continue;
    }
    // Bundled short flags (`node -pe`, `python3 -uc`, `perl -lane`): the last
    // letter is the eval flag, its code the next word.
    if (/^-[A-Za-z0-9]{2,}$/.test(text) && flags.has(`-${text.at(-1)}`) && i + 1 < args.length) {
      operands.push(args[i + 1].text);
    }
    for (const flag of flags) {
      if (flag.length === 2 && !text.startsWith('--') && text.length > 2 && text.startsWith(flag)) {
        operands.push(text.slice(2));
        break;
      }
    }
  }
  return operands;
}

/**
 * Indices of the `(` that OPENS a call to `name` in `code`.
 *
 * Identifier-boundary aware on the left, so `appendFile` does not match inside
 * `appendFileSync` (which is a separate list entry) and `myWriteFile` is not a
 * `writeFile`. A receiver prefix is fine — `.` is not an identifier char, so
 * `fs.appendFileSync` and `require('fs').appendFileSync` both resolve.
 *
 * @param {string} code
 * @param {string} name
 * @returns {number[]}
 */
function findCallOpenings(code, name) {
  const out = [];
  for (let from = 0; ;) {
    const idx = code.indexOf(name, from);
    if (idx === -1) return out;
    from = idx + name.length;
    const before = idx > 0 ? code[idx - 1] : '';
    if (before && /[A-Za-z0-9_$]/.test(before)) continue;
    let j = from;
    while (j < code.length && (code[j] === ' ' || code[j] === '\t' || code[j] === '\n')) j++;
    if (code[j] === '(') out.push(j);
  }
}

/**
 * Split the argument list opening at `open` on TOP-LEVEL commas.
 *
 * Quote- and nesting-aware, single pass, no backtracking regex — this runs on
 * every Bash call of every session, and a path that can throw or hang reads as
 * NO decision under the exit-0 protocol, i.e. fail-OPEN in the wrong direction.
 * Returns `null` when the list never closes (judged as "no hit", never a throw).
 *
 * @param {string} code
 * @param {number} open - index of the opening `(`
 * @returns {string[]|null}
 */
function splitCallArgs(code, open) {
  const args = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (quote !== null) {
      if (ch === '\\' && i + 1 < code.length) { cur += ch + code[i + 1]; i++; continue; }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth++;
      if (depth > 1) cur += ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth--;
      if (depth === 0) { args.push(cur); return args; }
      cur += ch;
      continue;
    }
    if (ch === ',' && depth === 1) { args.push(cur); cur = ''; continue; }
    cur += ch;
  }
  return null;
}

/**
 * Does any operand after the first name a WRITE mode?
 *
 * `open(p, 'a')` / `open(p, mode='w')` / `File.open(p, 'a')` write; `open(p)`
 * and `open(p, 'r')` read. `+` counts (`'r+'` writes).
 *
 * @param {string[]} args
 * @returns {boolean}
 */
function hasWriteModeOperand(args) {
  for (let i = 1; i < args.length; i++) {
    const m = /^\s*(?:mode\s*=\s*)?(['"])([^'"]*)\1\s*$/.exec(args[i]);
    if (m && /[awx+]/.test(m[2])) return true;
  }
  return false;
}

/**
 * Judge ONE resolved write call. The FIRST-ARGUMENT scoping is load-bearing:
 * keying on mere co-occurrence of a write verb and the ledger basename anywhere
 * in the payload denies `readFileSync('…/sessions.jsonl')` +
 * `writeFileSync('/tmp/x')` in one one-liner — the shape all three measured
 * ledger READS in this repo's transcripts actually have.
 *
 * Perl is the exception, by its own grammar: `open(FH, '>>', $p)` puts the path
 * THIRD and `open(FH, ">>$p")` glues mode to path. A read open never carries a
 * `>`, so "the ledger is an operand AND some operand carries `>`" is exact
 * rather than a guess.
 *
 * @param {string} family
 * @param {string} name
 * @param {string[]} args
 * @returns {string|null} the offending argument text, or null
 */
function judgeInterpreterCall(family, name, args) {
  if (args.length === 0) return null;
  if (family === 'perl') {
    const hit = args.find((a) => a.includes(LEDGER_BASENAME));
    if (!hit) return null;
    return args.some((a) => a.includes('>')) ? hit : null;
  }
  if (!args[0].includes(LEDGER_BASENAME)) return null;
  if (family === 'python' || name === 'File.open') {
    return hasWriteModeOperand(args) ? args[0] : null;
  }
  return args[0];
}

/**
 * The #1408 predicate: does this interpreter invocation write the ledger from
 * INSIDE its eval payload?
 *
 * Called from the per-segment loop of {@link findWriteVerbTarget}, so scoping is
 * per STATEMENT: `node -e '<read>' ; echo ok` is judged on the statement that
 * hit, and `cmd && node -e '<append>'` denies on the second one alone.
 *
 * @param {string} verb - resolved segment verb (basename, wrappers already peeled)
 * @param {Array<{ text: string, quoted: boolean }>} args - tokens after the verb
 * @returns {string|null} the offending target, or null
 */
function findInterpreterLedgerWrite(verb, args) {
  const family = INTERPRETER_FAMILY.get(verb);
  if (!family) return null;
  for (const code of collectCodeOperands(verb, family, args)) {
    if (typeof code !== 'string' || !code.includes(LEDGER_BASENAME)) continue;
    for (const name of INTERPRETER_WRITE_CALLS[family]) {
      for (const open of findCallOpenings(code, name)) {
        const callArgs = splitCallArgs(code, open);
        if (!callArgs) continue;
        const hit = judgeInterpreterCall(family, name, callArgs);
        if (hit) return `${hit.trim()} (${name}(…) inside a ${verb} eval payload)`;
      }
    }
  }
  return null;
}

/**
 * Shells whose `-c <payload>` operand is a command line the shell EXECUTES.
 *
 * DELIBERATE DUPLICATE of the `DASH_C_SHELLS` set and its loose `-…c` scan from
 * scripts/lib/command-blocker.mjs (the -c GRAMMAR is shared, see below), which
 * still does not export the set nor its internal `dashCPayloads`. Change
 * one, change both. What IS shared since #1833: the shell grammar that reads
 * WHICH word is the command string — {@link dashCShellPayloads} calls the
 * exported `blocker.shellCommandString` over `blocker.argvWordsWithoutRedirects`,
 * and for the su-like verbs and `fish` `blocker.suCommandStrings(words, verb)` (#1944; all three on the `requires`
 * list in `bootstrap`), the call shape of `dashCPayloads`.
 */
const DASH_C_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'su', 'runuser', 'sg']);

/**
 * The su-like verbs of DASH_C_SHELLS, read by the blocker's su grammar
 * (`blocker.suCommandStrings(words, verb)`) and never by the shell grammar.
 * Same DELIBERATE-DUPLICATE contract as the set above: `SU_LIKE_SHELLS` in
 * scripts/lib/command-blocker.mjs is not exported. `fish` is routed to the
 * same export (its own `-c`/`--command` grammar) AND keeps the shell grammar,
 * as `dashCPayloads` does (#1944 sister gap).
 */
const SU_LIKE_SHELLS = new Set(['su', 'runuser', 'sg']);

/**
 * Collect the command lines a shell nested in this segment will EXECUTE, so
 * {@link findWriteVerbTarget} can re-enter the SAME matcher on them.
 *
 * `resolveSegmentVerb` reports WRAPPER payloads (`env -S '…'`) and this hook
 * has recursed on those since #982 — but a `bash -c` payload is not a wrapper
 * payload, and command-blocker's own `dedupedSegmentPayloads` (the piece that
 * adds them) is internal to that module. So the guard saw `bash -c` as the
 * verb `bash` with an inert quoted operand and ALLOWED, while the identical
 * unwrapped command DENIED — one word of bypass, measured 2026-09-20.
 *
 * Keyed on a shell TOKEN anywhere in the segment rather than on the resolved
 * verb: that is what reaches `xargs -I{} sh -c "…"` (verb `xargs`) and
 * `find … -exec sh -c "…" \;`, and it keeps `grep -c <pattern>` out, because
 * `grep` is not a shell name. Recursion is bounded by MAX_PAYLOAD_DEPTH, and a
 * payload that carries no write intent still ALLOWs — the false-positive floor
 * (`bash -c "jq . <ledger>"`, `bash -c "tail -1 <ledger> | jq ."`) is judged by
 * the same matcher as its unwrapped form, not by a second, weaker one.
 *
 * Per shell token the loose `-…c` + next-word scan is UNIONED with
 * command-blocker's shell grammar (`shellCommandString`, both the bash and the
 * zsh redirect view; `su`/`runuser`/`sg`/`fish` through `suCommandStrings(words, verb)`, as `dashCPayloads` reads them, #1944): `bash +c '…'`,
 * `bash -ce '…'`, `bash -c -e '…'` and `bash -c -- '…'` gave the loose scan the
 * wrong word or none and ALLOWED (#1833). Union, never replace.
 *
 * @param {Array<{ text: string, quoted: boolean }>} segment
 * @returns {string[]} distinct payload strings
 */
function dashCShellPayloads(segment) {
  const out = new Set();
  for (let i = 0; i < segment.length - 1; i++) {
    const tok = segment[i];
    const shell = tok.quoted ? null : path.basename(tok.text);
    if (shell === null || !DASH_C_SHELLS.has(shell)) continue;
    for (let j = i + 1; j < segment.length - 1; j++) {
      if (/^-[A-Za-z]*c$/.test(segment[j].text)) {
        out.add(segment[j + 1].text);
        break;
      }
    }
    if (SU_LIKE_SHELLS.has(shell) || shell === 'fish') {
      // #1944: `su USER -c S`, a glued `-cS`, `--command=S` and the login
      // shell's own cluster reading (runuser alike, `sg GROUP S` without `-c`,
      // fish's own `-c`/`--command`) — the blocker's one su grammar, called
      // with the REAL verb.
      for (const payload of blocker.suCommandStrings(blocker.argvWordsWithoutRedirects(segment, i + 1), shell)) out.add(payload);
      if (shell !== 'fish') continue;
    }
    for (const bash of [true, false]) {
      const payload = blocker.shellCommandString(blocker.argvWordsWithoutRedirects(segment, i + 1, { bash }), {
        zsh: shell === 'zsh',
        ksh: shell === 'ksh',
      });
      if (payload !== null) out.add(payload);
    }
  }
  return [...out];
}

/**
 * Find a non-redirect write verb (`tee`, `dd of=`, `cp`/`mv` destination)
 * whose target is the ledger.
 *
 * Runs on the TOKENIZED command, so quoting is handled by the lexer: a
 * `tee '.orchestrator/metrics/sessions.jsonl'` target is still seen, while a
 * `tee` appearing only inside a quoted payload is not in verb position.
 *
 * Takes the SANITIZED command from {@link scanCommand}, not the raw one. Since
 * #965 the reason is no longer comments/here-docs/`$'…'` — the shared lexer
 * handles those now — but REDIRECT ELISION: `tokenizeCommand` emits a redirect
 * target as an ordinary token, so on the raw string
 * `cp foo …/sessions.jsonl > /dev/null` resolves its destination to
 * `/dev/null` and allows. Measured; see the module docblock.
 *
 * Verb resolution is `resolveSegmentVerb`'s (#991) — flag-aware, so a wrapper's
 * OPTIONS are consumed with it and `sudo -u root tee -a <ledger>` reaches the
 * real verb instead of stopping at `-u`.
 *
 * DUAL PARSE (#1000). `resolveSegmentVerb` returns an optional `alt` reading —
 * the value-taking interpretation of an unknown dash-flag — whenever the two
 * readings disagree about the verb. Both are judged here and the FIRST hit wins,
 * which is the safe direction: guessing wrong in the boolean direction hid the
 * write verb behind an unrecognised flag, and two commands were MEASURED to slip
 * through that way (`nice --unknown 5 tee -a <ledger>` read the verb as `5`;
 * `env -Q x tee -a <ledger>` read it as `x`). Judging both cannot lose a deny
 * parse A already found — parse A is still evaluated first and unchanged.
 *
 * @param {string} command - sanitized command
 * @param {number} [depth] - payload recursion level (see MAX_PAYLOAD_DEPTH)
 * @param {string[]} [marks] - OUT-param accumulator for fail-visible markers
 *   (#998): analysis this pass could not complete, e.g. a payload dropped at the
 *   MAX_PAYLOAD_DEPTH cut. Threaded through the recursion so a mark raised in a
 *   nested payload reaches `main()`. Never affects the return value — the
 *   `string|null` contract is unchanged; marks add VISIBILITY, never a deny.
 * @returns {string|null} the offending target, or null
 */
function findWriteVerbTarget(command, depth = 0, marks = []) {
  for (const segment of blocker.splitChainSegments(blocker.tokenizeCommand(command))) {
    const resolved = blocker.resolveSegmentVerb(segment);
    const readings = [resolved, resolved.alt].filter(Boolean);
    // Payloads are deduped ACROSS readings: both readings usually report the same
    // `env -S '…'` operand, and recursing twice on one string only doubles work.
    const payloadSet = new Set();

    for (const { payloads, wrapperArgs } of readings) {
      for (const p of payloads) payloadSet.add(p);

      // A wrapper can write a file WITHOUT being the verb: `/usr/bin/time -o F`
      // truncates F while the verb is whatever time runs. Checked before the verb
      // dispatch because `time -o <ledger>` alone resolves to verb null. The
      // file-vs-option distinction is the LEXER's now (#996.1): resolveSegmentVerb
      // marks a write-destination operand `writesFile: true` from its per-wrapper
      // `fileArgFlags` table (command-blocker.mjs — the writesFile contract, the
      // `resolveSegmentVerb` return docblock), so a local `<wrapper>:<flag>` pair
      // list here is gone. The rationale it encoded — `stdbuf -o` is a BUFFERING
      // MODE, not a file, and `time -o` is the only wrapper flag that opens one —
      // lives beside that table (command-blocker.mjs, the WRAPPER_UNWRAP docblock).
      for (const wa of wrapperArgs) {
        if (wa.writesFile !== true) continue;
        const hit = typeof wa.value === 'string' ? ledgerWriteHit(wa.value) : null;
        if (hit) return hit;
      }
    }

    // A shell `-c` payload is a command line too, and until 2026-09-20 it was
    // the guard's one-word bypass: `bash -c "echo x >> <ledger>"` ALLOWED while
    // `echo x >> <ledger>` DENIED. See dashCShellPayloads for why this is keyed
    // on a shell token rather than the resolved verb.
    for (const p of dashCShellPayloads(segment)) payloadSet.add(p);

    // `env -S 'tee -a <ledger>'` hides a whole command line in one operand.
    // Recurse on the payload with the SAME matcher rather than a second,
    // weaker one — bounded by MAX_PAYLOAD_DEPTH. Kept BEFORE the verb dispatch
    // (pre-#1000 order), so which target a mixed command reports is unchanged.
    if (payloadSet.size > 0) {
      if (depth < MAX_PAYLOAD_DEPTH) {
        for (const payload of payloadSet) {
          const hit = findLedgerWrite(payload, depth + 1, marks);
          if (hit) return hit;
        }
      } else if ([...payloadSet].some((p) => typeof p === 'string' && p.includes(LEDGER_BASENAME))) {
        // The cut USED to be silent (#998 item 2): a payload nested past the cap
        // was dropped with no trace, so an operator could not tell "analysed and
        // clean" from "never looked at". Marked — but ONLY when the dropped
        // payload actually mentions the ledger. An unfiltered mark would turn
        // every ordinary deep-but-benign command into a warn envelope, which is
        // noise this accident-guard must not generate. Still no deny: raising the
        // cap into a deny is a policy change, not a visibility fix.
        marks.push('depth-exceeded');
      }
    }

    for (const { verb, index } of readings) {
      if (!verb) continue;
      // `index` is the verb position OF THIS READING — never mix it with the
      // other's (the lib docblock's positional-walk caveat).
      // Input redirects (`< file`, `<<< word`) are still in the segment; their
      // operand is no argument (`cp a <ledger> </dev/null` writes the ledger).
      const args = blocker.argvWordsWithoutRedirects(segment, index + 1);

      // #1408 — the write happens INSIDE an interpreter payload (`node -e`,
      // `python3 -c`, …), where there is no shell write intent to resolve. One
      // predicate, judged on THIS statement; see findInterpreterLedgerWrite.
      const interpreterTarget = findInterpreterLedgerWrite(verb, args);
      if (interpreterTarget) return interpreterTarget;

      // The repair CLI mutates the ledger from inside Node, so there is no
      // redirect target for the structural matcher to see. Match only its
      // effective apply contract at the resolved token seam: `node`, the
      // actual script operand after Node runtime options, a later exact
      // `--apply`, and no later exact `--dry-run`. The CLI remains the owner of
      // target semantics.
      //
      // NAMED CEILING (BV-004, #1671 item 4): the rule keys on the LITERAL
      // script basename in argv. Not recognised, and therefore allowed: a glob
      // as the script name (`repair-invalid-session?.mjs` — the shell expands
      // it), a symlink or copy under another name, the script run via `xargs`,
      // loaded as a module (`bun -e 'import(…)'`, `node --import <script>`), or
      // piped into node on stdin. Each needs either filesystem resolution or
      // payload evaluation this lexical guard does not do; the CLI itself stays
      // the owner of its apply semantics. REVISIT TRIGGER: a repair --apply
      // reaching the ledger through one of these shapes is observed.
      if (NODE_VERBS.has(verb)) {
        const script = resolveNodeScriptOperand(args);
        const hasRepairMention = args.some((arg) => refersToRepairScript(arg.text));
        const hasApply = args.some((arg) => arg.text === '--apply');
        const hasDryRun = args.some((arg) => arg.text === '--dry-run');

        if (script?.unavailable) {
          // The runtime-derived grammar is an enforcement dependency. If it is
          // unavailable, an ambiguous repair invocation must be visible and
          // denied rather than falling through to the hook's normal allow path.
          if (hasRepairMention && hasApply && !hasDryRun) {
            return `${REPAIR_APPLY_MARKER} (Node option grammar unavailable: ${script.reason}; denied fail-closed)`;
          }
        } else {
          const scriptToken = script && args[script.scriptIndex];
          const laterArgs = script ? args.slice(script.scriptIndex + 1) : [];
          if (
            scriptToken &&
            refersToRepairScript(scriptToken.text) &&
            laterArgs.some((arg) => arg.text === '--apply') &&
            !laterArgs.some((arg) => arg.text === '--dry-run')
          ) {
            return REPAIR_APPLY_MARKER;
          }
        }
      } else if (!TEXT_ONLY_VERBS.has(verb)) {
        // #1670 — the allowance is for `node` only (the closed grammar in
        // parseRepairApply). Any OTHER runtime or launcher that runs the repair
        // CLI — `bun`, `bun run`, `deno run -A`, `npx node`, `npm exec -- node`,
        // a node resolved via `$(which node)` (verb `_`) — mutates the ledger
        // just the same, and used to ALLOW because this branch only knew Node's
        // verb names: a broader bypass than `node` itself had. Rule: such a
        // segment is judged like a node repair-apply WITHOUT the allowance, i.e.
        // denied whenever the script operand is followed by `--apply` and no
        // `--dry-run`. Keyed on the operand rather than a runner list, because a
        // runner list cannot enumerate the next launcher. Verbs that only print
        // or search text (TEXT_ONLY_VERBS: `echo …`, `grep … --apply`) never run
        // the script and are exempt — they were false positives of this rule.
        const at = args.findIndex((arg) => refersToRepairScript(arg.text));
        const laterArgs = at === -1 ? [] : args.slice(at + 1);
        if (laterArgs.some((arg) => arg.text === '--apply') && !laterArgs.some((arg) => arg.text === '--dry-run')) {
          return `${REPAIR_APPLY_MARKER} (run by '${verb}', not node — only the node forms are sanctioned)`;
        }
      }

      if (verb === 'tee') {
        for (const arg of args) {
          if (!arg.quoted && arg.text.startsWith('-')) continue;
          const hit = ledgerWriteHit(arg.text);
          if (hit) return hit;
        }
        continue;
      }

      if (verb === 'dd') {
        for (const arg of args) {
          const m = /^of=(.*)$/.exec(arg.text);
          const hit = m ? ledgerWriteHit(m[1]) : null;
          if (hit) return hit;
        }
        continue;
      }

      if (DEST_LAST_VERBS.has(verb)) {
        const operands = args.filter((a) => a.quoted || !a.text.startsWith('-'));
        // `cp a b` writes b; `cp ledger backup` READS the ledger and must pass.
        const dest = operands.length >= 2 ? operands[operands.length - 1] : null;
        const targetDir = targetDirectoryOperand(args);
        // `cp -t DIR ledger` only reads the ledger. `mv -t DIR ledger` takes it
        // away from its writer and stays denied.
        const hit = dest && !(verb === 'cp' && targetDir !== null) ? ledgerWriteHit(dest.text) : null;
        if (hit) return hit;
        // A file named like the ledger, put INTO the ledger directory, replaces it.
        const dir = targetDir ?? dest?.text;
        if (dir && isLedgerDirectory(dir) && operands.some((o) => refersToLedger(o.text))) {
          return path.posix.join(dir, LEDGER_BASENAME);
        }
      }
    }
  }
  return null;
}

/**
 * Judge the command lines a stdin-reading shell runs from literal data (#1999
 * finding 6): `printf 'echo x >> <ledger>' | sh`, `sh <<< '…'`, a here-doc
 * into `sh`, `bash <(echo '…')` and `printf '"…"' | xargs sh -c`. The
 * blocker's `pipedShellData` reads that data; each line re-enters the SAME
 * matcher, bounded by MAX_PAYLOAD_DEPTH like every other payload.
 *
 * Reads the RAW command, not `scan.sanitized`: the sanitizer elides redirects
 * and here-doc bodies, which is exactly where a here-string or here-doc
 * script sits. The pipe-read context `pipedShellData` needs is attached by
 * `splitChainSegments` itself (`pipedFrom.pipeRead`), so nothing internal is
 * passed.
 *
 * Data the blocker marks `unreadable` (its pipe-read budget spent, an xargs
 * option it cannot resolve) fails CLOSED, as the unbalanced-quote case does:
 * this function is only reached past {@link findLedgerWrite}'s pre-filter, so
 * the command already mentions the ledger.
 *
 * @param {string} command - raw command line of this recursion level
 * @param {number} depth
 * @param {string[]} marks - OUT, see {@link findWriteVerbTarget}
 * @returns {string|null}
 */
function findPipedShellWrite(command, depth, marks) {
  for (const segment of blocker.splitChainSegments(blocker.tokenizeCommand(command))) {
    const data = blocker.pipedShellData(segment);
    if (data.unreadable) {
      return `${LEDGER_BASENAME} (data piped into a shell is not readable — denied fail-closed)`;
    }
    for (const line of data) {
      if (depth >= MAX_PAYLOAD_DEPTH) {
        if (line.includes(LEDGER_BASENAME) || line.includes(REPAIR_SCRIPT_BASENAME)) marks.push('depth-exceeded');
        continue;
      }
      const hit = findLedgerWrite(line, depth + 1, marks);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * The single matcher seam. Returns the offending write target, or null when the
 * command carries no direct ledger write.
 *
 * Deliberately NOT exported: this module runs `main()` on import, so a test that
 * imported the matcher would block on stdin. The fake-regression proof
 * neutralises this function in place and re-runs the spawned-hook tests.
 *
 * @param {string} command
 * @param {number} [depth] - payload recursion level (see MAX_PAYLOAD_DEPTH)
 * @param {string[]} [marks] - OUT-param accumulator for fail-visible markers
 *   (#998); see {@link findWriteVerbTarget}. Purely additive — the `string|null`
 *   return contract is unchanged and a mark never becomes a deny.
 * @returns {string|null}
 */
function findLedgerWrite(command, depth = 0, marks = []) {
  if (typeof command !== 'string' || command.length === 0) return null;
  // Cheap pre-filter: commands naming neither the ledger nor the internal repair
  // CLI cannot reach either deny path. #1671: judged with quotes and backslashes
  // stripped (`"sessions".jsonl`, `sessions\.jsonl` name the ledger to bash),
  // and a substitution in the ledger directory passes too — it may spell the name.
  // `slashed` reads the backslashes as Windows separators for that directory.
  // Line continuations are dropped first: bash joins the two halves of a name.
  const joined = command.replace(/\\\n/g, '');
  const unquoted = joined.replace(/["'\\]/g, '');
  const slashed = joined.replace(/["']/g, '').replace(/\\+/g, '/');
  if (
    !unquoted.includes(LEDGER_BASENAME) &&
    !unquoted.includes(REPAIR_SCRIPT_BASENAME) &&
    !([unquoted, slashed].some((c) => c.includes(`${LEDGER_DIR}/`)) && /\$\(|`/.test(command))
  ) return null;
  // #2032 — a line that names the ledger but is past the blocker's size bound
  // is denied before it is split: a reader that runs out of time or memory
  // ends without a verdict, which the harness reads as an allow.
  const oversized = blocker.oversizedCommand(command);
  if (oversized !== null) return `${LEDGER_BASENAME} (${oversized} — denied fail-closed)`;

  const scan = scanCommand(command);
  for (const target of scan.targets) {
    if (refersToLedger(target)) return target;
  }
  // Fail-CLOSED on an unbalanced quote (see docblock): the scan could not be
  // trusted past the break, and the command mentions the ledger. Bash would
  // reject it with a syntax error anyway, so the false-positive cost is ~0
  // while "confuse the lexer" stops being a bypass.
  if (!scan.balanced) {
    return `${LEDGER_BASENAME} (unbalanced quote — command not parseable, denied fail-closed)`;
  }
  // #1670 — same direction for a redirect target whose basename only a command
  // substitution decides (`> $(echo …/sessions.jsonl)`): the guard cannot know
  // what it names, and the word mentions the ledger.
  if (scan.unresolvedTargets.length > 0) {
    return `${scan.unresolvedTargets[0]} (command substitution decides the target — not statically resolvable, denied fail-closed)`;
  }
  if (scan.unparsedSubstitution) marks.push('unparsed-substitution');
  const direct = findWriteVerbTarget(scan.sanitized, depth, marks);
  if (direct) return direct;
  const piped = findPipedShellWrite(command, depth, marks);
  if (piped) return piped;
  // #1665 — every `$(…)` / backtick body, quoted or not, runs as its own
  // command line; judged by the SAME matcher, bounded like every other payload
  // recursion.
  for (const body of scan.substitutions) {
    if (depth >= MAX_PAYLOAD_DEPTH) {
      if (body.includes(LEDGER_BASENAME) || body.includes(REPAIR_SCRIPT_BASENAME)) marks.push('depth-exceeded');
      continue;
    }
    const hit = findLedgerWrite(body, depth + 1, marks);
    if (hit) return hit;
  }
  return null;
}

/**
 * Flush the aggregated allow-with-notice channel (#1001).
 *
 * Notices accumulate during matching and are emitted ONCE, here, on the VISIBLE
 * stdout channel via `emitWarn` (allow-with-notice) — else a plain `emitAllow`.
 * Both exit 0 and never return, so this is always the LAST statement on an allow
 * path.
 *
 * Why aggregate instead of `emitWarn`-ing inline: `emitWarn` is `@returns never`
 * (scripts/lib/io.mjs), so an inline call before `findLedgerWrite` would exit
 * BEFORE the matcher ran — turning every would-be DENY into an ALLOW-with-notice.
 * The deny path never reaches here and drops the notices by design: DENY wins,
 * and the stderr copies remain for CI/debug.
 *
 * @param {string[]} notices
 * @returns {never}
 */
function flushNotices(notices) {
  return notices.length > 0 ? emitWarn(notices.join('\n')) : emitAllow();
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const input = await readStdin();
  if (!input) return emitAllow();

  // G1 — Bash and Monitor are gated.
  if (!isShellCommandTool(input.tool_name)) return emitAllow();

  // G2 — command must be a non-empty string.
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || command.length === 0) return emitAllow();

  // #1001 — aggregated allow-with-notice channel, opened only AFTER G1/G2 (a
  // non-Bash call or an empty command is not this hook's business and stays a
  // bare allow). Flushed ONCE on the allow path; see flushNotices for why an
  // inline emitWarn here would disarm the G4 deny below.
  const notices = [];
  // A guard armed from HEAD is a visible-channel concern: the DEGRADED banner
  // rides stderr only, which exit 0 discards. armGuard already fired it once per
  // session; surface it on stdout so a degraded ALLOW is not silently
  // indistinguishable from a healthy one.
  if (degradedLabels.length > 0) {
    notices.push(
      `${HOOK_NAME}: DEGRADED — guard module(s) loaded from HEAD, not your working tree ` +
        `(${degradedLabels.join(', ')}); uncommitted changes to them are NOT in effect. See #992.`
    );
  }

  // #385 — the repair CLI's own sanctioned invocation is the ONE write this
  // guard must let through: it mutates the ledger via the SAME validated-write
  // discipline (`repairRecord()`, mandatory backup, atomic rename, post-verify
  // restore) this hook exists to enforce, not a hand-composed shell append.
  // Compared against the RAW, merely-trimmed command — before any
  // tokenizing/sanitizing — so the exception is exactly as narrow as the
  // string itself; "conservative" per the issue text means matching the
  // string, not a pattern that could also match something adjacent to it.
  const trimmedCommand = command.trim();
  if (trimmedCommand === REPAIR_APPLY_CANONICAL_COMMAND) {
    return flushNotices(notices);
  }
  // #1577/#1656 — the closed explicit-root grammar (relative script or this
  // plugin's own absolute copy). Judged on the RAW command: trailing
  // newlines/CR and every other addition fall outside it.
  if (await allowsRepairApply(command)) return flushNotices(notices);
  // Absolute repair candidates get their own DENY text. Whether the command
  // applies at all is the matcher's answer, as for the relative path: a raw
  // `--apply` search also hit comments, paths and `--apply --dry-run`.
  const unwrapped = unwrapSubshellLayers(trimmedCommand);
  const absoluteOperand = /^(?:node|nodejs)\s+("\/[^"]+"|'\/[^']+'|\/[^\s]+)/.exec(unwrapped)?.[1];
  const absoluteScript = absoluteOperand?.replace(/^["']|["']$/g, '');
  if (refersToRepairScript(absoluteScript) && findLedgerWrite(unwrapped)?.startsWith(REPAIR_APPLY_MARKER)) {
    emitDeny(
      `Direct write to the sessions ledger blocked: '${REPAIR_APPLY_MARKER}'\n` +
      `Absolute repair requires this plugin's own script (${REPAIR_ABSOLUTE_SCRIPT}), --apply and ` +
      `exactly one --repo-root <ABS>: an absolute Git top-level without symlinks, whitespace or ` +
      `shell characters that holds .orchestrator/metrics/sessions.jsonl. ` +
      `Vault roots and descendants are forbidden repair targets. ` +
      `Extra syntax or an unmeasurable Git context is denied (#1577, #1656).\n` +
      `Sanctioned forms:\n${REPAIR_SANCTIONED_FORMS}`
    );
    return;
  }
  // The SAME canonical command wrapped in one layer of command substitution /
  // backticks / a bare subshell is a DIFFERENT command — bash still executes
  // the repair mutation for the substitution's side effect, but it no longer
  // matches the exact sanctioned string, so `sonst weiter DENY` applies. When
  // this was written (#385) it also closed a real gap: the tokenizer then glued
  // a leading `$(`/`` ` ``/`(` onto `node`, so the verb matcher below missed a
  // wrapped command. Since #1665/#1667 the scanner and the shared tokenizer
  // split those spans; this branch keeps the wrapped form's own deny text.
  // #1656: not only the canonical string — ANY repair-apply invocation the
  // matcher recognizes once unwrapped (`(node scripts/… --apply --repo-root X)`,
  // `$(… --apply --json)`) was a silent ALLOW at HEAD for the same reason.
  if (
    unwrapped === REPAIR_APPLY_CANONICAL_COMMAND ||
    (unwrapped !== trimmedCommand && findLedgerWrite(unwrapped)?.startsWith(REPAIR_APPLY_MARKER))
  ) {
    emitDeny(
      [
        `Direct write to the sessions ledger blocked: '${REPAIR_APPLY_MARKER} (wrapped in a subshell/backticks — denied)'`,
        `The sanctioned repair invocation is allowed ONLY as one of these bare commands:`,
        REPAIR_SANCTIONED_FORMS,
        `Wrapping it in $(...), backticks, or a subshell is denied even though the`,
        `command is otherwise identical — see hooks/pre-bash-sessions-ledger-guard.mjs #385.`,
        `For intentional maintenance, the operator configures the environment they launch the session with.`,
      ].join('\n'),
    );
    return;
  }

  // G3 — matcher. No direct ledger write → allow.
  const marks = [];
  const target = findLedgerWrite(command, 0, marks);
  if (!target) {
    // Fail-VISIBLE (#998 item 2): the matcher completed without a hit, but part
    // of the command was never analysed. Say so rather than reporting a clean
    // allow. Still an ALLOW — this hook is an accident-guard, fail-open by
    // design, and a depth cut is not evidence of a write.
    if (marks.length > 0) {
      const msg =
        `${HOOK_NAME}: unresolved payload (${[...new Set(marks)].join(', ')}) — ` +
        `not analysed (fail-visible)`;
      process.stderr.write(`⚠ ${msg}\n`);
      notices.push(msg);
    }
    return flushNotices(notices);
  }

  // G4 — deny. emitDeny writes the envelope with fs.writeSync (#906/#914): a
  // console.log here would be dropped above the 64 KiB pipe buffer, and a
  // dropped envelope on this protocol reads as NO decision, i.e. fail-OPEN.
  const shown = target.length > TARGET_ECHO_MAX
    ? `${target.slice(0, TARGET_ECHO_MAX)}… (${target.length} chars)`
    : target;

  // #1442 — a repair-apply VARIANT (extra flag, wrapper, env prefix) reached
  // here because it is not the exact sanctioned string. Text only, no matching
  // change: name the one command that IS allowed, and say why the most common
  // re-spelling cannot work — this hook reads SO_DISABLED_HOOKS from its OWN
  // process env (hooks/_lib/profile-gate.mjs), never from the command text, and
  // a leading `VAR=val` token also breaks the exact match above.
  if (target.startsWith(REPAIR_APPLY_MARKER)) {
    emitDeny(
      [
        `Direct write to the sessions ledger blocked: '${shown}'`,
        `The sanctioned repair invocation is allowed ONLY as one of these bare commands:`,
        REPAIR_SANCTIONED_FORMS,
        `Any other variant — an extra flag, a wrapper, an env prefix — is denied.`,
        `An environment prefix INSIDE the command has no effect on this guard: it reads its`,
        `configuration from the environment of the whole session, never from the command text.`,
        `For intentional maintenance, the operator configures the environment they launch the session with.`,
        `See: GitLab #958, #1442, skills/session-end/session-metrics-write.md`,
      ].join('\n'),
    );
    return;
  }

  emitDeny(
    [
      `Direct write to the sessions ledger blocked: '${shown}'`,
      `The ledger is append-only through its validating writer:`,
      `  node scripts/emit-session.mjs --entry '<json>'    (or pipe the JSON on stdin)`,
      `After the writer succeeds, verify the record (read-only; does not repair):`,
      `  node scripts/check-sessions-integrity.mjs --session-id '<semantic-id>'`,
      `Hand-composing a record and appending it — with a shell redirect, or from`,
      `inside an interpreter (node -e / python -c) — skips schema validation. That is`,
      `exactly how the malformed records in GitLab #958 and #1408 landed.`,
      `For intentional maintenance, the operator configures the environment they launch the session with.`,
      `See: GitLab #958, skills/session-end/session-metrics-write.md`,
    ].join('\n'),
  );
}

// ---------------------------------------------------------------------------
// Entry point (#993)
//
// TWO distinct failure classes, two distinct handlers — do not merge them:
//   1. LOAD failure (`bootstrap()` throws): the guard never armed, nothing was
//      evaluated. This used to be a bare exit-1 crash with 0 bytes of stdout —
//      indistinguishable from an allow, and therefore invisible. Now it exits 0
//      (still fail-open, so a broken module cannot brick the session) but SAYS SO
//      via the GUARD INACTIVE banner, once loud on stderr.
//   2. RUNTIME failure inside `main()`: pre-existing fail-open behaviour,
//      unchanged (this hook is fail-open by design — see the module docblock).
// ---------------------------------------------------------------------------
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
      '🚨 pre-bash-sessions-ledger-guard: GUARD INACTIVE — module load failed ' +
        `(${String(loadError?.message || loadError).split('\n')[0]}). ` +
        'Direct shell writes to the sessions ledger are NOT being blocked. See issue #992.\n'
    );
  }
  process.exit(0); // fail-open, but no longer fail-silent
}

// Entry guard (#1393): run only as the node script the harness execs — a bare
// `import()` must run no handler and must not exit the importing process.
if (isMainModule(import.meta.url)) runHook();

/** The entry body; `hooks/dispatch.mjs` calls it without the guard above. */
export async function runHook() {
  // #211: exit 0 immediately (silent allow) when this hook is disabled via profile/env
  if (!shouldRunHook('pre-bash-sessions-ledger-guard')) process.exit(0);

  // Top-level error handler — fail-OPEN (see the module docblock). Never let a
  // non-zero exit leak: on this protocol exit 0 + empty stdout is "no decision".
  return main().catch((e) => {
    process.stderr.write(
      `⚠ pre-bash-sessions-ledger-guard: internal error — ${e?.message || e}\n`,
    );
    process.exit(0);
  });
}
