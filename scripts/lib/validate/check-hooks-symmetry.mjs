#!/usr/bin/env node
// scripts/lib/validate/check-hooks-symmetry.mjs
// Verify event-key + handler-file + per-event handler-set symmetry across
// hooks/{hooks,hooks-codex,hooks-cursor,hooks-pi}.json (Check 6: #942)
// Check 6 projects platform-native event namespaces onto the logical Claude
// events first, then refuses to report parity for any counterpart event that
// lands on no hooks.json event — whether that is one dropped projection or the
// whole namespace (a vacuum-true PASS — see Check 6).
// Exit 0 = all checks pass, 1 = any check fails
// Stdout: '  PASS: ...' / '  FAIL: ...' lines + 'Results: N passed, M failed'

import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { expandManifest } from '../../../hooks/dispatch.mjs';
import { CLINE_GUARDS } from '../cline-hook-bridge.mjs';
import { OPENCODE_GUARDS } from '../opencode-hook-bridge.mjs';
import { COPILOT_GUARDS } from '../copilot-hook-bridge.mjs';

// The pi and cursor projections are IMPORTED, not copied: the runtime bridges
// rewrite `hook_event_name` for every native event, so they are the source of
// truth for which native event becomes which Claude event (#953). A local
// literal here was a second copy — it could drift silently, and the validator
// would then certify a projection the runtime does not use.
import { CURSOR_TO_CANONICAL_EVENT } from '../cursor-hook-bridge.mjs';
import { PI_TO_CANONICAL_EVENT } from '../pi-hook-bridge.mjs';
import { QWEN_GUARDS } from '../qwen-hook-bridge.mjs';

const PLUGIN_ROOT = process.argv[2];
if (!PLUGIN_ROOT) {
  console.error('Usage: check-hooks-symmetry.mjs <plugin-root>');
  process.exit(1);
}

const HOOKS_DIR = join(PLUGIN_ROOT, 'hooks');

// Documented asymmetries — events expected to be missing from specific configs.
// Anything NOT in this list that's asymmetric → FAIL (drift).
const DOCUMENTED_ASYMMETRIES = {
  // Events from hooks.json/hooks-codex.json that are intentionally absent in hooks-cursor.json
  // UserPromptExpansion (typed slash commands → skill-invocation-telemetry): only Claude
  // Code has this event, so it is listed for Cursor, Pi and Codex alike. Revisit when one
  // of them reports a typed command by name.
  cursorMissingFromMain: ['SessionStart', 'SessionEnd', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch', 'Stop', 'SubagentStart', 'SubagentStop', 'CwdChanged', 'PreToolUse', 'UserPromptExpansion'],
  // Events unique to hooks-cursor.json (Cursor IDE-specific)
  cursorOnly: [
    'afterFileEdit',
    'afterShellExecution',
    'beforeShellExecution',
    'postToolUse',
    'postToolUseFailure',
    'preToolUse',
    'sessionEnd',
    'sessionStart',
    'stop',
    'subagentStart',
    'subagentStop',
  ],
  // Claude/Codex events with no Pi-native v1 mapping yet.
  piMissingFromMain: ['PostToolUseFailure', 'PostToolBatch', 'SubagentStart', 'SubagentStop', 'CwdChanged', 'UserPromptExpansion'],
  // Pi-native extension events that map onto Claude/Codex hook events.
  // Bound to the runtime constant (see the import comment): the projection this
  // validator checks hooks-pi.json against is the SAME object pi-hook-bridge.mjs
  // applies to live payloads, so the two cannot drift apart.
  piEventMap: PI_TO_CANONICAL_EVENT,
  // Bound to the runtime constant (see the import comment): the projection this
  // validator checks hooks-cursor.json against is the SAME object
  // cursor-hook-bridge.mjs applies to live payloads (#919 closed).
  cursorEventMap: CURSOR_TO_CANONICAL_EVENT,
  // Check 6 (#942): handlers wired on a Claude event but intentionally absent
  // from the SAME logical event on a counterpart manifest. Checks 1-3 compare
  // event KEYS and Check 4 handler EXISTENCE — a handler wired on only one
  // platform was structurally invisible to all four (the #942 blind spot:
  // post-bash-write-verify.mjs shipped Claude-only and nothing flagged it).
  // A handler missing on a shared event and NOT listed here → FAIL.
  handlerAsymmetries: {
    codex: {
      // WHY these stay unwired — corrected 2026-09-06 against the shipped
      // codex-cli 0.144.4 binary, because the previous rationale here was
      // measurably wrong and pointed at the wrong repair.
      //
      // REFUTED: "no Codex bridge delivers tool_name (grep scripts/lib/codex/
      // *.mjs -> 0 matches)". That grep measured OUR adapter code, not the
      // Codex payload contract. There is no bridge because none is needed:
      // `pre-tool-use.command.input`, embedded verbatim in the binary, lists
      // `tool_name` and `tool_input` among its REQUIRED fields (with `cwd`,
      // `hook_event_name`, `model`, `permission_mode`, `session_id`,
      // `tool_use_id`, `transcript_path`, `turn_id`). The output envelope is
      // `hookSpecificOutput.{hookEventName,permissionDecision,
      // permissionDecisionReason}` — byte-identical to what `emitDeny()`
      // writes, and Codex's own error strings show it enforces exactly that
      // shape ("PreToolUse hook returned permissionDecision:deny without a
      // non-empty permissionDecisionReason").
      //
      // 2026-09-06 (0.144.4) this block named the tool-name VOCABULARY as the
      // blocker: Codex's model-facing tools are `shell` / `exec_command` /
      // `unified_exec` / `apply_patch`, so a guard gating on
      // `tool_name === 'Bash'` would run, match nothing and allow everything
      // (#919-P2 class). For the SHELL tool that premise is refuted below; for
      // the Edit/Write/MultiEdit gates (apply_patch) it was measured later
      // (#1914, codex-cli 0.160.1, 2026-11-02): tool_name is "apply_patch",
      // tool_input is { command: "<raw patch>" }; see docs/codex-setup.md.
      //
      // REFUTED AGAIN for the shell tool (#1669), measured 2026-10-20 on
      // codex-cli 0.160.1 with a logging PreToolUse hook under `codex exec`:
      // a shell call arrives as `"tool_name":"Bash"` with
      // `"tool_input":{"command":"<string>"}`, and `matcher: "Bash"` fires.
      // The 2026-09-06 evidence (`strings -a <codex> | grep -c '"Bash"'` -> 0)
      // counted a JSON-quoted literal Rust never stores.
      //
      // DENY IS HONOURED (#1691), measured 2026-10-20 on codex-cli 0.160.1:
      // `codex exec` with pre-bash-destructive-guard as the only PreToolUse hook
      // and the prompt `printf x > CLAUDE.md` logged `Command blocked by
      // PreToolUse hook: Destructive command blocked: '> CLAUDE.md' (rule:
      // redirect-truncate-protected)` and left the file unchanged (the rule
      // protects CLAUDE.md and its Codex alias AGENTS.md alike); the control
      // run with `hooks.PreToolUse=[]` executed it and the file became `x`.
      // Measured payload: `session_id`, `turn_id`, `cwd` (= the session workdir,
      // also the hook's process cwd), `hook_event_name`, `model`,
      // `permission_mode`, `tool_name:"Bash"`, `tool_input.command`,
      // `tool_use_id`, `transcript_path: null`; PostToolUse adds
      // `tool_response: ""`. A real Codex session exports NO CLAUDE_* env.
      //
      // Every Bash hook was then fed that payload by hand under a clean env
      // (PATH + HOME only, SO_PLATFORM=codex, mkdtemp git repo) and wired only
      // where it enforces on it (2026-10-20): destructive-guard (deny on
      // `> CLAUDE.md`), sessions-ledger-guard (deny on `>>
      // .orchestrator/metrics/sessions.jsonl`), issue-budget (cap 1, second
      // create denied and parked), enforce-commands (`.codex/wave-scope.json`
      // `blockedCommands` → deny), memory-propose-audit (event appended,
      // observe-only by design), post-bash-write-verify (warn on an out-of-scope
      // write). They read `tool_input.command`, `cwd` and `session_id`; issue-budget also `tool_use_id`.
      // Wiring contract: tests/hooks/codex-bash-guards-wiring.test.mjs.
      //
      // post-bash-issue-budget-refund is no gap on this list: it runs on
      // PostToolUseFailure, an event hooks-codex.json does not carry, so a
      // failed create on Codex keeps its slot (over-count, the fail-closed
      // direction). Revisit when Codex gains a failure event.
      PreToolUse: [
        // pre-task-scope-disjoint (#1020): NOT ported by construction. The hook
        // matches the `Agent` dispatch tool, which this platform does not have —
        // Cursor IDE and Pi v1 have no parallel agent dispatch at all
        // (skills/session-plan/SKILL.md Platform Note), and Codex has no payload
        // adapter for it. A matcher that can never fire is not enforcement.
        // pre-auq-clarity (#1107): NOT ported by construction. The hook matches
        // the `AskUserQuestion` tool, which this platform does not have — it
        // renders a numbered Markdown list instead (docs/codex-setup.md:112,
        // docs/cursor-setup.md:86), and pi-hook-bridge's TOOL_NAME_MAP carries
        // no `askuserquestion` entry. A matcher on a tool that never fires is a
        // dead entry: maintenance cost that ASSERTS a protection it does not
        // provide. Revisit the day the platform gains the tool — the mechanical
        // witness for that day is the mapPiToolName assertion in
        // tests/hooks/pre-auq-clarity-wiring.test.mjs, which goes red then.
        'pre-auq-clarity.mjs',
        'pre-task-scope-disjoint.mjs',
        'pre-agent-cap.mjs', // #1959: same reason — matches the `Agent` dispatch tool
        'skill-invocation-telemetry.mjs',
        // enforce-scope, config-protection, pre-edit-sessions-ledger-guard (#1443)
        // and the EDIT side of pre-tool-state-md-path-guard (#1790): their NAMES stay
        // absent from the Codex set, because Codex writes files through `apply_patch`,
        // a tool name these Edit/Write/MultiEdit-gated hooks never match; wired
        // directly they would allow everything. Since #1913 they ARE enforced on
        // Codex through the adapter hooks/codex-apply-patch-guard.mjs (matcher
        // `apply_patch`), which runs each of them as a child process on a
        // synthesized Edit/Write payload per touched file; enforcing rows in
        // tests/hooks/codex-apply-patch-guards-wiring.test.mjs. The Bash side of the
        // STATE.md guard is wired directly (tests/hooks/codex-bash-guards-wiring.test.mjs).
        'enforce-scope.mjs',
        'config-protection.mjs',
        'pre-edit-sessions-ledger-guard.mjs',
        'pre-tool-state-md-path-guard.mjs',
        // pre-bash-templates-first (#1691): runs on the Codex payload but can
        // only DENY. Both allow routes are unreachable there: the template-Read
        // evidence needs `transcript_path` (hooks/pre-bash-templates-first.mjs:
        // 404-410), which was `null` in the 2026-10-20 run and set in the
        // 2026-11-02 runs (codex-cli 0.160.1; treat it as optional),
        // and `/templates-ack` writes an acknowledgement only under a `claude`
        // ancestor process (commands/templates-ack.md:18-23). Fed the Codex
        // payload with `.gitlab/issue_templates/bug.md` present, `glab issue
        // create` was denied with no way to satisfy it. A guard nobody can pass
        // is a blocker, not enforcement; gap registered, not faked.
        'pre-bash-templates-first.mjs',
      ],
      PostToolUse: [
        'post-edit-validate.mjs',
        'post-tooluse-frontend-slop.mjs',
        // post-edit-import-probe (#1224): same missing Edit/Write payload
        // adapter as post-edit-validate — the hook reads tool_name and
        // tool_input.file_path, neither of which any Codex bridge delivers.
        // A manifest entry would be a silent no-op, not enforcement.
        'post-edit-import-probe.mjs',
        // post-tool-context-threshold (#1960): NOT ported. It measures the
        // context from the Claude Code transcript (`transcript_path` + Claude
        // `message.usage` lines). Codex's `transcript_path` is optional
        // (codex-cli 0.160.1, see pre-bash-templates-first above) and its rollout
        // files carry no such lines — the hook would stay "nicht messbar" forever.
        'post-tool-context-threshold.mjs',
      ],
      SubagentStart: ['subagent-telemetry.mjs'],
      SubagentStop: ['subagent-telemetry.mjs', 'post-subagent-discovery-validator.mjs'],
      // stop-gate (#2513): NOT ported. It runs only where isInteractiveSession()
      // reads the run as unattended (CI markers or Claude Code's
      // CLAUDE_CODE_ENTRYPOINT=sdk-*), and it keeps Claude working through the
      // Claude Code Stop contract (exit 2 = continue). A real Codex session
      // exports no CLAUDE_* env (see above) and its Stop exit-2 behaviour is
      // unmeasured, so a manifest entry would be a dead entry. Revisit when
      // that contract is measured on this platform.
      Stop: ['stop-gate.mjs'],
    },
    pi: {
      // skill-invocation-telemetry: Pi has no Skill tool (pi-hook-bridge
      // TOOL_NAME_MAP) — the matcher can never fire.
      // pre-bash-templates-first + pre-bash-issue-budget (#946): status-quo
      // gaps predating #942. Operator decision 2026-07-31 — NOT ported, gap
      // registered instead; #946 tracks the port-or-justify follow-up.
      // pre-bash-sessions-ledger-guard (#958): NOT ported. Pi has a payload
      // adapter (pi-hook-bridge.mjs), so unlike codex/cursor this one is
      // portable — but wiring it is a separate decision with its own test
      // surface, and the operator's 2026-07-31 rule is that a gap gets
      // registered rather than faked. #958 tracks the port-or-justify.
      PreToolUse: [
        // pre-task-scope-disjoint (#1020): NOT ported by construction. The hook
        // matches the `Agent` dispatch tool, which this platform does not have —
        // Cursor IDE and Pi v1 have no parallel agent dispatch at all
        // (skills/session-plan/SKILL.md Platform Note), and Codex has no payload
        // adapter for it. A matcher that can never fire is not enforcement.
        // pre-auq-clarity (#1107): NOT ported by construction. The hook matches
        // the `AskUserQuestion` tool, which this platform does not have — it
        // renders a numbered Markdown list instead (docs/codex-setup.md:112,
        // docs/cursor-setup.md:86), and pi-hook-bridge's TOOL_NAME_MAP carries
        // no `askuserquestion` entry. A matcher on a tool that never fires is a
        // dead entry: maintenance cost that ASSERTS a protection it does not
        // provide. Revisit the day the platform gains the tool — the mechanical
        // witness for that day is the mapPiToolName assertion in
        // tests/hooks/pre-auq-clarity-wiring.test.mjs, which goes red then.
        'pre-auq-clarity.mjs',
        'pre-task-scope-disjoint.mjs',
        'pre-agent-cap.mjs', // #1959: same reason — matches the `Agent` dispatch tool
        'skill-invocation-telemetry.mjs',
        'pre-bash-sessions-ledger-guard.mjs', // #958
        'pre-bash-templates-first.mjs', // #946
        'pre-bash-issue-budget.mjs',    // #946
      ],
      PostToolUse: [
        // post-tool-context-threshold (#1960): NOT ported. It measures the
        // context from the Claude Code transcript (`transcript_path` + Claude
        // `message.usage` lines). pi-hook-bridge delivers no `transcript_path`
        // and Pi writes no Claude-shaped transcript — a silent no-op, not a limit.
        'post-tool-context-threshold.mjs',
      ],
      // stop-gate (#2513): see the codex entry; pi-hook-bridge's Stop
      // projection has no measured exit-2 continuation either.
      Stop: ['stop-gate.mjs'],
    },
    // Cursor is wired through scripts/lib/cursor-hook-bridge.mjs (#919 closed).
    // Remaining gaps are tools Cursor does not expose, not missing adapters.
    cursor: {
      PreToolUse: [
        // pre-task-scope-disjoint (#1020): NOT ported by construction. The hook
        // matches the `Agent` dispatch tool, which this platform does not have —
        // Cursor IDE and Pi v1 have no parallel agent dispatch at all
        // (skills/session-plan/SKILL.md Platform Note), and Codex has no payload
        // adapter for it. A matcher that can never fire is not enforcement.
        // pre-auq-clarity (#1107): NOT ported by construction. The hook matches
        // the `AskUserQuestion` tool, which this platform does not have — it
        // renders a numbered Markdown list instead (docs/codex-setup.md:112,
        // docs/cursor-setup.md:86), and pi-hook-bridge's TOOL_NAME_MAP carries
        // no `askuserquestion` entry. A matcher on a tool that never fires is a
        // dead entry: maintenance cost that ASSERTS a protection it does not
        // provide. Revisit the day the platform gains the tool — the mechanical
        // witness for that day is the mapPiToolName assertion in
        // tests/hooks/pre-auq-clarity-wiring.test.mjs, which goes red then.
        'pre-auq-clarity.mjs',
        'pre-task-scope-disjoint.mjs',
        'pre-agent-cap.mjs', // #1959: same reason — matches the `Agent` dispatch tool
        // skill-invocation-telemetry: Cursor has no Skill tool — the matcher
        // can never fire. Commands Read skills/*/SKILL.md instead.
        'skill-invocation-telemetry.mjs',
      ],
      PostToolUse: [
        // post-tool-context-threshold (#1960): NOT ported. It measures the
        // context from the Claude Code transcript (`transcript_path` + Claude
        // `message.usage` lines). cursor-hook-bridge delivers no `transcript_path`
        // and Cursor writes no Claude-shaped transcript — a silent no-op, not a limit.
        'post-tool-context-threshold.mjs',
      ],
      PostToolUseFailure: [
        // loop-guard failure path (#2434): NOT ported. It counts the
        // normalised `error` text of a failed call. normalizeCursorHookPayload()
        // in cursor-hook-bridge.mjs passes no `error` field, so every failure
        // would arrive signature-less and be skipped — a dead entry. Revisit
        // when the bridge forwards Cursor's failure text.
        'loop-guard.mjs',
      ],
      // stop-gate (#2513): see the codex entry; Cursor's stop event has no
      // measured exit-2 continuation either.
      Stop: ['stop-gate.mjs'],
    },
  },
};

const REQUIRED_CODEX_EVENTS = [
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'SubagentStart',
  'SubagentStop',
  'Stop',
  // Wired since #1919 (codex-cli 0.160.1 fires it; 0.144.4 rejected the key).
  'SessionEnd',
];
const FORBIDDEN_CODEX_EVENTS = [
  'PostToolUseFailure',
  'PostToolBatch',
  'CwdChanged',
  'UserPromptExpansion',
];

const REQUIRED_PI_TOOL_HANDLERS = {
  bash: ['pre-bash-destructive-guard.mjs', 'enforce-commands.mjs'],
  edit: ['enforce-scope.mjs', 'config-protection.mjs'],
  write: ['enforce-scope.mjs', 'config-protection.mjs'],
};

let passed = 0;
let failed = 0;

function pass(msg) { console.log(`  PASS: ${msg}`); passed++; }
function fail(msg) { console.log(`  FAIL: ${msg}`); failed++; }

// Step 1: Load JSON files — required files exit on error; cursor is optional (returns undefined)
function loadJson(filePath, required = true) {
  if (!required && !existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (e) {
    fail(`${basename(filePath)}: ${e.message}`);
    process.exit(1);
  }
}

const packageJson = loadJson(join(PLUGIN_ROOT, 'package.json'), false);
const piPackageRequired = Boolean(packageJson?.pi);
// Only Claude Code starts hooks/dispatch.mjs; compare the checks it runs.
const claudeJson = expandManifest(loadJson(join(HOOKS_DIR, 'hooks.json')));
const codexJson  = loadJson(join(HOOKS_DIR, 'hooks-codex.json'));
const cursorJson = loadJson(join(HOOKS_DIR, 'hooks-cursor.json'), false);
const piJson = loadJson(join(HOOKS_DIR, 'hooks-pi.json'), piPackageRequired);

// Step 2: Extract event keys
const claudeEvents = new Set(Object.keys(claudeJson.hooks || {}));
const codexEvents  = new Set(Object.keys(codexJson.hooks || {}));
const cursorEvents = cursorJson ? new Set(Object.keys(cursorJson.hooks || {})) : new Set();
const piEvents = piJson ? new Set(Object.keys(piJson.hooks || {})) : new Set();

// Step 3: Codex exposes a deliberate subset of the broader Claude event surface.
console.log('--- Check 1: hooks-codex.json required/forbidden event surface ---');
const missingRequiredCodex = REQUIRED_CODEX_EVENTS.filter((event) => !codexEvents.has(event));
if (missingRequiredCodex.length === 0) {
  pass(`required Codex event subset is present (${REQUIRED_CODEX_EVENTS.join(', ')})`);
} else {
  fail(`hooks-codex.json missing required events: ${missingRequiredCodex.join(', ')}`);
}

const forbiddenCodex = FORBIDDEN_CODEX_EVENTS.filter((event) => codexEvents.has(event));
if (forbiddenCodex.length === 0) {
  pass('hooks-codex.json excludes all forbidden Claude-only events');
} else {
  fail(`hooks-codex.json has forbidden unsupported events: ${forbiddenCodex.join(', ')}`);
}

// Step 4: cursor asymmetries must be documented
console.log('');
console.log('--- Check 2: hooks-cursor.json documented asymmetries ---');
if (cursorJson) {
  const cursorMissing = [...claudeEvents].filter((e) => !cursorEvents.has(e));
  const undocumentedMissing = cursorMissing.filter((e) => !DOCUMENTED_ASYMMETRIES.cursorMissingFromMain.includes(e));
  if (undocumentedMissing.length === 0) {
    pass(`hooks-cursor.json missing events are all documented (${cursorMissing.length} events: ${cursorMissing.join(', ')})`);
  } else {
    fail(`hooks-cursor.json missing UNDOCUMENTED events: ${undocumentedMissing.join(', ')}`);
  }

  const cursorExtra = [...cursorEvents].filter((e) => !claudeEvents.has(e));
  const undocumentedExtra = cursorExtra.filter((e) => !DOCUMENTED_ASYMMETRIES.cursorOnly.includes(e));
  if (undocumentedExtra.length === 0) {
    pass(`hooks-cursor.json cursor-only events are all documented (${cursorExtra.length} events: ${cursorExtra.join(', ')})`);
  } else {
    fail(`hooks-cursor.json has UNDOCUMENTED extra events: ${undocumentedExtra.join(', ')}`);
  }

  // Nothing else notices a lost event: Check 6 compares declared events only,
  // so an empty manifest, without any guard on Cursor, passed.
  if (packageJson?.name === 'session-orchestrator') {
    const lost = DOCUMENTED_ASYMMETRIES.cursorOnly.filter((e) => !cursorEvents.has(e));
    if (lost.length === 0) pass('hooks-cursor.json declares every required Cursor event');
    else fail(`hooks-cursor.json missing required events: ${lost.join(', ')}`);
  }
} else {
  pass(`hooks-cursor.json absent (optional config)`);
}

// Step 5: pi native-event mappings must cover all non-documented main events
console.log('');
console.log('--- Check 3: hooks-pi.json documented mappings ---');
if (piJson) {
  const piCoveredMainEvents = new Set();
  for (const [piEvent, mainEvent] of Object.entries(DOCUMENTED_ASYMMETRIES.piEventMap)) {
    if (piEvents.has(piEvent)) piCoveredMainEvents.add(mainEvent);
  }

  const piMissing = [...claudeEvents].filter((e) =>
    !piCoveredMainEvents.has(e) && !DOCUMENTED_ASYMMETRIES.piMissingFromMain.includes(e));
  if (piMissing.length === 0) {
    pass(`hooks-pi.json covers mapped main events; missing events are documented (${DOCUMENTED_ASYMMETRIES.piMissingFromMain.join(', ')})`);
  } else {
    fail(`hooks-pi.json missing UNDOCUMENTED main-event mappings: ${piMissing.join(', ')}`);
  }

  const knownPiEvents = new Set(Object.keys(DOCUMENTED_ASYMMETRIES.piEventMap));
  const piExtra = [...piEvents].filter((e) => !knownPiEvents.has(e));
  if (piExtra.length === 0) {
    pass(`hooks-pi.json pi-native events are all mapped (${piEvents.size} events)`);
  } else {
    fail(`hooks-pi.json has UNDOCUMENTED pi-native events: ${piExtra.join(', ')}`);
  }

  const missingToolHandlers = requiredPiToolHandlerGaps(piJson);
  if (missingToolHandlers.length === 0) {
    pass('hooks-pi.json wires required tool_call handlers for bash, edit, and write');
  } else {
    fail(`hooks-pi.json missing required tool_call handlers: ${missingToolHandlers.join('; ')}`);
  }
} else {
  pass(`hooks-pi.json absent (optional config)`);
}

// Step 6: Extract handler-file refs from each config
// Handles two shapes:
//   Claude/Codex: hooks[event] = Array<{ hooks: Array<{ command: "node \"$CLAUDE_PLUGIN_ROOT/hooks/foo.mjs\"" }> }>
//   Cursor:       hooks[event] = { script: "hooks/foo.mjs" }
function extractHandlersByEvent(json) {
  const byEvent = {};
  for (const [eventName, event] of Object.entries(json.hooks || {})) {
    const handlers = new Set();
    const matchers = Array.isArray(event) ? event : [event];
    for (const m of matchers) {
      // Cursor shape: script field at matcher level
      if (typeof m.script === 'string') {
        const scriptMatch = m.script.match(/(?:hooks\/)([\w/-]+\.mjs)/);
        if (scriptMatch) handlers.add(scriptMatch[1]);
      }
      // Claude/Codex shape: nested hooks array with command field
      const hookList = m.hooks || [];
      for (const h of hookList) {
        const cmd = h.command || h.script || '';
        const match = cmd.match(/(?:hooks\/|\$\{?CLAUDE_PLUGIN_ROOT\}?\/hooks\/|\$\{?CODEX_PLUGIN_ROOT\}?\/hooks\/|\$\{?PI_PLUGIN_ROOT\}?\/hooks\/|\$\{?CURSOR_PLUGIN_ROOT\}?\/hooks\/)([\w/-]+\.mjs)/);
        if (match) handlers.add(match[1]);
      }
    }
    byEvent[eventName] = handlers;
  }
  return byEvent;
}

function extractHandlers(json) {
  const handlers = new Set();
  for (const set of Object.values(extractHandlersByEvent(json))) {
    for (const h of set) handlers.add(h);
  }
  return handlers;
}

function matcherMatches(matcher, target) {
  if (!matcher || matcher === '*') return true;
  return matcher.split('|').map((p) => p.trim().toLowerCase()).includes(target);
}

function handlersForPiTool(json, toolName) {
  const handlers = new Set();
  const entries = Array.isArray(json.hooks?.tool_call) ? json.hooks.tool_call : [];
  for (const entry of entries) {
    const matcher = typeof entry.matcher === 'string' ? entry.matcher.toLowerCase() : '';
    if (!matcherMatches(matcher, toolName)) continue;
    for (const hook of Array.isArray(entry.hooks) ? entry.hooks : []) {
      const cmd = hook.command || hook.script || '';
      const match = cmd.match(/(?:hooks\/|\$\{?PI_PLUGIN_ROOT\}?\/hooks\/)([\w/-]+\.mjs)/);
      if (match) handlers.add(match[1]);
    }
  }
  return handlers;
}

function requiredPiToolHandlerGaps(json) {
  const gaps = [];
  for (const [toolName, requiredHandlers] of Object.entries(REQUIRED_PI_TOOL_HANDLERS)) {
    const handlers = handlersForPiTool(json, toolName);
    for (const required of requiredHandlers) {
      if (!handlers.has(required)) gaps.push(`${toolName} → ${required}`);
    }
  }
  return gaps;
}
const claudeHandlers = extractHandlers(claudeJson);
const codexHandlers  = extractHandlers(codexJson);
const cursorHandlers = cursorJson ? extractHandlers(cursorJson) : new Set();
const piHandlers = piJson ? extractHandlers(piJson) : new Set();
const allHandlers = new Set([...claudeHandlers, ...codexHandlers, ...cursorHandlers, ...piHandlers]);

// Step 7: Verify each handler file exists on disk (skip _lib/* — those are library modules)
console.log('');
console.log('--- Check 4: handler files exist on disk ---');
const missing = [];
for (const h of allHandlers) {
  if (h.startsWith('_lib/')) continue;  // library modules, not hook handlers
  if (!existsSync(join(HOOKS_DIR, h))) {
    missing.push(h);
  }
}
if (missing.length === 0) {
  pass(`all ${allHandlers.size} handler files exist on disk`);
} else {
  fail(`handler files referenced but missing: ${missing.join(', ')}`);
}

// Step 8: Reverse — find .mjs files in hooks/ that are NOT referenced anywhere (potential dead code)
// (informational only — not a fail; ship as PASS noting count, with a stretch-goal output)
console.log('');
console.log('--- Check 5: no orphan .mjs files in hooks/ ---');
let dirEntries = [];
try { dirEntries = readdirSync(HOOKS_DIR); } catch { /* empty */ }
const onDisk = dirEntries.filter((f) => f.endsWith('.mjs'));
const unreferenced = onDisk.filter((f) => !allHandlers.has(f));
if (unreferenced.length === 0) {
  pass(`no orphan .mjs files in hooks/ (${onDisk.length} files all referenced)`);
} else {
  // INFO not FAIL — orphans are tolerated for now (e.g., _lib/ modules)
  pass(`hooks/ has ${unreferenced.length} unreferenced .mjs files (allowed; they may be library helpers): ${unreferenced.join(', ')}`);
}

// Step 9 (#942): per-event handler-SET parity, Claude → counterpart.
// Checks 1-3 compare event keys, Check 4 handler existence — neither sees a
// handler wired on one platform only. For every logical event the counterpart
// DECLARES (event-level absences stay governed by Checks 1-3), each Claude
// handler must be present on the counterpart or listed in
// DOCUMENTED_ASYMMETRIES.handlerAsymmetries. Undocumented gap → FAIL.
console.log('');
console.log('--- Check 6: per-event handler-set parity across manifests (#942) ---');
const claudeHandlersByEvent = extractHandlersByEvent(claudeJson);

// Pi and Cursor declare platform-native event names; project them onto the
// logical main events before comparing, or the whole comparison is vacuous.
// Native events with no mapping are carried through under their own name so
// the projection guard below still sees them as declared.
//
// The merge is a UNION, not an assignment: two native events may project onto
// the SAME logical event (a harness with `before_shell` AND `before_edit` both
// mapping to PreToolUse, or — reachable today via the identity fallback — a
// counterpart that declares the logical event alongside a native event that
// projects onto it). Assignment let the second write silently discard the
// first set, so its handlers resurfaced as a phantom "undocumented asymmetry"
// or vanished from the comparison entirely.
function handlersByMainEvent(json, eventMap) {
  const byNativeEvent = extractHandlersByEvent(json);
  const byMain = {};
  for (const [nativeEvent, handlers] of Object.entries(byNativeEvent)) {
    const target = eventMap[nativeEvent] || nativeEvent;
    byMain[target] = new Set([...(byMain[target] ?? []), ...handlers]);
  }
  return byMain;
}

const HANDLER_PARITY_COUNTERPARTS = [
  { file: 'hooks-codex.json', key: 'codex', byEvent: codexJson ? extractHandlersByEvent(codexJson) : null },
  {
    file: 'hooks-cursor.json',
    key: 'cursor',
    byEvent: cursorJson ? handlersByMainEvent(cursorJson, DOCUMENTED_ASYMMETRIES.cursorEventMap) : null,
  },
  {
    file: 'hooks-pi.json',
    key: 'pi',
    byEvent: piJson ? handlersByMainEvent(piJson, DOCUMENTED_ASYMMETRIES.piEventMap) : null,
  },
];

for (const { file, key, byEvent } of HANDLER_PARITY_COUNTERPARTS) {
  if (!byEvent) {
    pass(`${file} absent (optional config) — handler parity skipped`);
    continue;
  }
  // Projection guard: every event a counterpart declares must land on a
  // logical event hooks.json also declares. An unprojected event makes the
  // per-event loop below `continue` on the logical event it was supposed to
  // cover, so those handlers are never compared and Check 6 still reports
  // PASS — only the `documented asymmetries:` count moves. Losing ALL
  // projections is how hooks-cursor.json passed with 20 of 22 handlers
  // missing; losing ONE is the same blindness at smaller scale, so the guard
  // fails closed per event, not only on the empty intersection (#946).
  const declaredEvents = Object.keys(byEvent);
  const sharedEvents = declaredEvents.filter((e) => Object.hasOwn(claudeHandlersByEvent, e));
  const unprojectedEvents = declaredEvents.filter((e) => !Object.hasOwn(claudeHandlersByEvent, e));
  if (declaredEvents.length > 0 && sharedEvents.length === 0) {
    // Whole-namespace loss keeps its own message: nothing at all was compared.
    fail(`${file} shares ZERO logical events with hooks.json after projection (declares: ${declaredEvents.join(', ')}) — handler parity would pass vacuously; add an event projection to DOCUMENTED_ASYMMETRIES`);
    continue;
  }
  if (unprojectedEvents.length > 0) {
    fail(`${file} declares events with no logical counterpart in hooks.json after projection: ${unprojectedEvents.join(', ')} — handlers on the logical events they stand for are never compared; add a projection to DOCUMENTED_ASYMMETRIES.${key}EventMap`);
    continue;
  }

  const allow = DOCUMENTED_ASYMMETRIES.handlerAsymmetries[key] || {};
  const undocumented = [];
  let documentedCount = 0;
  for (const [event, claudeSet] of Object.entries(claudeHandlersByEvent)) {
    const counterpartSet = byEvent[event];
    if (!counterpartSet) continue; // event not declared on counterpart — Checks 1-3 govern
    const allowed = new Set(allow[event] || []);
    for (const handler of claudeSet) {
      if (counterpartSet.has(handler)) continue;
      if (allowed.has(handler)) { documentedCount++; continue; }
      undocumented.push(`${event} → ${handler}`);
    }
  }
  if (undocumented.length === 0) {
    pass(`${file} per-event handler sets match hooks.json (documented asymmetries: ${documentedCount})`);
  } else {
    fail(`${file} missing UNDOCUMENTED handlers on shared events: ${undocumented.join(', ')}`);
  }
}

// Opt-in bridges share PreToolUse handlers. Keep the expected native IDs and
// fields independent of the runtime registry so an accidental rename fails here.
if (packageJson?.name === 'session-orchestrator') {
  const handlers = {
    Bash: ['pre-bash-destructive-guard.mjs', claudeJson],
    Write: ['enforce-scope.mjs', claudeJson],
    Edit: ['enforce-scope.mjs', claudeJson],
    apply_patch: ['codex-apply-patch-guard.mjs', codexJson],
  };
  function verifyGuardRoutes(label, file, routes, expected) {
    if (!existsSync(join(PLUGIN_ROOT, 'scripts/lib', file))) fail(`${label} bridge missing from plugin`);
    for (const id of Object.keys(routes)) {
      if (!Object.hasOwn(expected, id)) fail(`${label} unexpected guard route: ${id}`);
    }
    for (const [id, [tool, field]] of Object.entries(expected)) {
      const [handler, manifest] = handlers[tool];
      const route = routes[id];
      const shared = manifest?.hooks?.PreToolUse?.some(group =>
        matcherMatches(group.matcher, tool.toLowerCase()) &&
        extractHandlers({ hooks: { PreToolUse: [group] } }).has(handler));
      if (shared && route?.tool === tool && route.field === field && route.handler === handler) {
        pass(`${label} ${id} shares ${handler} with ${tool}`);
      } else {
        fail(`${label} ${id} must share ${handler} with ${tool} (input: ${field})`);
      }
    }
  }

  verifyGuardRoutes('Cline CLI PreToolUse', 'cline-hook-bridge.mjs', CLINE_GUARDS, {
    run_commands: ['Bash', 'commands'],
    editor: ['Edit', 'path'],
    apply_patch: ['apply_patch', 'input'],
  });
  verifyGuardRoutes('Qwen PreToolUse', 'qwen-hook-bridge.mjs', QWEN_GUARDS, {
    run_shell_command: ['Bash', 'command'],
    write_file: ['Write', 'file_path'],
    edit: ['Edit', 'file_path'],
  });
  verifyGuardRoutes('OpenCode V2', 'opencode-hook-bridge.mjs', OPENCODE_GUARDS, {
    shell: ['Bash', 'command'],
    write: ['Write', 'path'],
    edit: ['Edit', 'path'],
    patch: ['apply_patch', 'patchText'],
  });
  verifyGuardRoutes('Copilot CLI', 'copilot-hook-bridge.mjs', COPILOT_GUARDS, {
    bash: ['Bash', 'command'],
    create: ['Write', 'path'],
    edit: ['Edit', 'path'],
    apply_patch: ['apply_patch', 'toolArgs'],
  });
}

// Final
console.log('');
console.log(`Results: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
