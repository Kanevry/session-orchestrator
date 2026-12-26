import { spawnSync } from '../native-command.mjs';
import { CHECK_FAILED, checksOf } from '../../../hooks/dispatch.mjs';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const failures = ['GUARD INACTIVE', 'Cannot find module', 'ERR_MODULE_NOT_FOUND', 'SyntaxError', 'ReferenceError'];

// Project files a case writes into its fresh cwd (also HOME and TMPDIR) before
// the hook runs, so a guard that needs state reaches its deny path. Directories
// get mode 0700: pre-agent-cap ignores a state dir with group/other bits.
function seed(files) {
  return (cwd) => {
    for (const [file, body] of Object.entries(typeof files === 'function' ? files() : files)) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true, mode: 0o700 });
      writeFileSync(join(cwd, file), typeof body === 'string' ? body : JSON.stringify(body));
    }
  };
}
const strictProfile = { '.config/session-orchestrator/owner.yaml': 'hooks:\n  profile: strict\n' };
const waveScope = { '.claude/wave-scope.json': { wave: 1, enforcement: 'strict', allowedPaths: ['src/'], blockedCommands: ['npm publish'] } };
// The claude-full edition runs on Claude Code, which reads CLAUDE.md; its Codex alias AGENTS.md is not read there.
const sessionConfig = (block) => ({ 'CLAUDE.md': '# Fixture\n\n## Session Config\n\n' + block });
const scopePrompt = (id) => `Du bist ${id}.\n\n## DEIN DATEI-SCOPE\n\`\`\`\nscripts/foo.mjs\n\`\`\`\n\nMach die Arbeit.`;
const auq = (options) => ({ questions: [{ question: 'Which option should ship?', header: 'Option', multiSelect: false, options }] });
const optionA = { label: 'A (Recommended)', description: 'Ships today; costs one review; commits to A.' };
const optionB = { label: 'B', description: 'Applies if A fails review; costs a day.' };

// Tool inputs per PreToolUse matcher alternative: a minimal valid one, plus one
// deny case (with the state it needs) for every guard that can deny, so the
// deny path runs on both sides, not only the early "nothing to check" exit.
// The inputs are only piped to the hooks, never executed. smokeHooks reports
// a deny-capable guard that no case denied in the output (#2299).
const TOOL_INPUTS = {
  Bash: [
    { input: { command: 'ls' } },
    { input: { command: 'git reset --hard' } },
    { input: { command: 'echo x >> .orchestrator/metrics/sessions.jsonl' } },
    { input: { command: 'echo x > .orchestrator/STATE.md' }, setup: seed(strictProfile) },
    { input: { command: 'gh issue create --title x --body y' },
      setup: seed({ ...strictProfile, ...sessionConfig('vcs: github\n'), '.github/ISSUE_TEMPLATE/bug.md': '# Bug\n' }) },
    { input: { command: 'for i in 1 2; do gh issue create --title x --body y; done' },
      setup: seed(sessionConfig('issue-budget:\n  max-per-session: 1\n  mode: strict\n')) },
    { input: { command: 'npm publish' }, setup: seed(waveScope) },
  ],
  Monitor: [{ input: { command: 'ls' } }],
  PowerShell: [{ input: { command: 'Get-ChildItem' } }, { input: { command: 'npm publish' }, setup: seed(waveScope) }],
  Edit: [
    { input: { file_path: 'README.md', old_string: 'a', new_string: 'b' } },
    { input: { file_path: 'README.md', old_string: 'a', new_string: 'b' }, setup: seed(waveScope) },
    { input: { file_path: '.orchestrator/STATE.md', old_string: 'a', new_string: 'b' }, setup: seed(strictProfile) },
    { input: { file_path: 'eslint.config.js', old_string: '"error"', new_string: '"off"' }, setup: seed({
      ...sessionConfig('config-protection:\n  mode: strict\n'), 'eslint.config.js': 'export default [{ rules: { "no-console": "error" } }];\n' }) },
  ],
  Write: [
    { input: { file_path: 'README.md', content: 'a\n' } },
    { input: { file_path: '.orchestrator/metrics/sessions.jsonl', content: 'a\n' } }, // ledger-root: hook input in a temp cwd, never written
  ],
  MultiEdit: [{ input: { file_path: 'README.md', edits: [{ old_string: 'a', new_string: 'b' }] } }],
  Agent: [
    { input: { description: 'Read files', prompt: 'List the files.', subagent_type: 'general-purpose' } },
    // A still-running sibling of the same wave holds scripts/foo.mjs.
    { input: { description: 'Agent B', prompt: scopePrompt('Agent B'), subagent_type: 'code-implementer' },
      setup: seed(() => ({ '.orchestrator/wave-dispatch-scopes.claude-full-smoke.json': { waveKey: 'claude-full-smoke|w?|?',
        agents: [{ id: 'Agent A (code-implementer)', desc: 'Agent A', files: ['scripts/foo.mjs'], at: new Date().toISOString() }] } })) },
    // Both agent caps at 1, each taken by a fresh claim of this session.
    { input: { description: 'Read files', prompt: 'List the files.', subagent_type: 'general-purpose' },
      setup: seed(() => ({ ...sessionConfig('agent-caps:\n  process-starting: 1\n  reading: 1\n'),
        'session-orchestrator-agent-cap/claude-full-smoke.json': { claims: ['prozessstartend', 'lesend']
          .map((cls, i) => ({ useId: 'claim-' + i, cls, at: new Date().toISOString() })) } })) },
  ],
  AskUserQuestion: [{ input: auq([optionA, optionB]) }, { input: auq([optionB, optionA]) }],
  Skill: [{ input: { skill: 'session-orchestrator:session' } }],
};

// PreToolUse hooks without a deny path, by script, with the reason: exempt
// from the deny census below.
const NO_DENY_PATH = {
  'hooks/skill-invocation-telemetry.mjs': 'telemetry only, never decides',
  'hooks/pre-bash-staging-fence.mjs': 'records work trees before git commits, never blocks the Bash call',
  'hooks/pre-bash-memory-propose-audit.mjs': 'audit log only, never blocks',
};

// Key paths of a JSON value: the shape compared between source and output,
// where values (paths, timestamps) legitimately differ.
function shape(value, prefix = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [prefix];
  return Object.keys(value).sort().flatMap((key) => shape(value[key], prefix + '.' + key));
}

// A PreToolUse answer that grants, approves or stops a call instead of denying.
function grants(json) {
  const specific = json?.hookSpecificOutput ?? {};
  return ('permissionDecision' in specific && specific.permissionDecision !== 'deny') || 'updatedInput' in specific ||
    json?.decision === 'approve' || json?.continue === false;
}

function observe({ command, env }, root, input, setup) {
  // realpath: process.cwd() in the child reports /private/var on macOS, so HOME,
  // TMPDIR and CLAUDE_PROJECT_DIR must carry the same spelling.
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'claude-hook-')));
  // BV-004: 10 s per hook run, source and output alike. A hook that needs
  // longer is killed on both sides and compares equal, so its output is
  // never actually checked. Revisit when a hook legitimately runs near 10 s
  // or the smoke runs on a loaded host.
  try {
    setup?.(cwd);
    const run = spawnSync('/bin/sh', ['-c', command], {
      cwd, input: input ? JSON.stringify(input(cwd)) : '{}', encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL',
      env: { PATH: dirname(process.execPath) + ':/usr/bin:/bin', HOME: cwd, TMPDIR: cwd,
        DO_NOT_TRACK: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_PROJECT_DIR: cwd, CLAUDE_PLUGIN_ROOT: root, GIT_CEILING_DIRECTORIES: dirname(cwd), ...env },
    });
    let stdout = 'empty';
    let keys = null;
    let granted = false;
    let denies = false;
    if (run.stdout?.length) {
      try {
        const json = JSON.parse(run.stdout);
        stdout = 'json';
        keys = shape(json).join(' ');
        granted = grants(json);
        denies = json?.hookSpecificOutput?.permissionDecision === 'deny';
      } catch { stdout = 'invalid'; }
    }
    return { exit_code: run.status, signal: run.signal, error: run.error?.code ?? null, stdout, shape: keys, grants: granted, denies,
      // The dispatcher names a check that failed and still ends with 0.
      stderr_matches: [...failures.filter(pattern => run.stderr?.includes(pattern)), ...(CHECK_FAILED.exec(run.stderr ?? '') ?? [])] };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

function inputsFor(event, matcher) {
  if (event !== 'PreToolUse' || typeof matcher !== 'string') return [];
  return matcher.split('|').filter((tool) => TOOL_INPUTS[tool]).flatMap((tool) =>
    TOOL_INPUTS[tool].map(({ input: toolInput, setup }) => ({ label: tool + ' ' + JSON.stringify(toolInput).slice(0, 40), setup,
      build: (cwd) => ({ session_id: 'claude-full-smoke', hook_event_name: event, cwd, tool_name: tool,
        tool_input: toolInput.file_path ? { ...toolInput, file_path: join(cwd, toolInput.file_path) } : toolInput }) })));
}

// The dispatcher runs several checks per command. Observe each alone, with the
// others disabled: one denying check must not cover for another.
function perCheck(hook) {
  const checks = checksOf(hook.command);
  if (!checks) return [hook];
  return checks.map(({ name, file }) => ({ ...hook, check: `hooks/${file}`,
    env: { SO_DISABLED_HOOKS: checks.filter((c) => c.name !== name).map((c) => c.name).join(', ') } }));
}

export function smokeHooks(sourceRoot, outputRoot) {
  function commands(root) {
    const manifest = JSON.parse(readFileSync(join(root, 'hooks/hooks.json'), 'utf8'));
    return Object.entries(manifest.hooks).flatMap(([event, groups]) =>
      groups.flatMap(group => group.hooks.filter(h => h.type === 'command')
        .flatMap(h => perCheck({ event, matcher: group.matcher, command: h.command }))));
  }
  const source = commands(sourceRoot);
  const output = commands(outputRoot);
  const hooks = Array.from({length: Math.max(source.length, output.length)}, (_, i) => {
    const a = source[i], b = output[i];
    const baseline = a && observe(a, sourceRoot);
    const built = b && observe(b, outputRoot);
    const cases = inputsFor((b ?? a).event, (b ?? a).matcher).map(({ label, build, setup }) => {
      const before = a && observe(a, sourceRoot, build, setup);
      const after = b && observe(b, outputRoot, build, setup);
      return { input: label, source: before, output: after, regression: JSON.stringify(before) !== JSON.stringify(after) };
    });
    return { ...(b ?? a), source: baseline, output: built, cases,
      regression: JSON.stringify(a) !== JSON.stringify(b) || JSON.stringify(baseline) !== JSON.stringify(built) || cases.some(c => c.regression) };
  });
  const smoke_grants = hooks.flatMap(h => h.event !== 'PreToolUse' ? [] :
    [{ input: '{}', output: h.output }, ...h.cases].filter(c => c.output?.grants).map(c => ({ command: h.command, input: c.input })));
  // A deny-capable guard whose deny path no case reached in the output: there
  // the source/output comparison covered allow paths only. A PreToolUse hook
  // whose matcher names no tool in TOOL_INPUTS gets no case at all; it is
  // listed apart (BV-004: info only, every shipped guard has a known matcher;
  // revisit when hooks.json gains a matcher outside TOOL_INPUTS).
  const smoke_deny_gaps = [];
  const uncovered = new Set();
  for (const h of hooks.filter((x) => x.event === 'PreToolUse')) {
    const script = h.check ?? /hooks\/[\w.-]+\.mjs/.exec(h.command)?.[0] ?? h.command;
    if (!h.cases.length) uncovered.add(script);
    else if (!NO_DENY_PATH[script] && !h.cases.some((c) => c.output?.denies)) smoke_deny_gaps.push(`${h.matcher} ${script}`);
  }
  return { smoke_hooks: hooks, smoke_regressions: hooks.filter(h => h.regression).length, smoke_grants, smoke_deny_gaps: smoke_deny_gaps.sort(),
    smoke_without_cases: [...uncovered].sort(), smoke_no_deny_path: NO_DENY_PATH };
}
