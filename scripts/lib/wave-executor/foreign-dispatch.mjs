/**
 * foreign-dispatch.mjs — dispatch a wave subagent to a FOREIGN model over the
 * Antigravity channel (`agy`, #2420) or the Codex channel (`codex exec`,
 * #2485), in a detached git worktree, and measure the result at the filesystem
 * rather than from the model's own prose. The Cursor channel (#1150) is closed
 * (#2558, see {@link CLOSED_CHANNELS}).
 *
 * Both channels pass through the same gates in the same order: `never_foreign`
 * role lock, detached worktree, allowlisted child env, hooks fingerprint,
 * wall-clock timeout, filesystem measurement, one completion event. Only the
 * binary, its argv, its env allowlist and its stream parser differ — see
 * {@link FOREIGN_CHANNELS}.
 *
 * The `agy` channel calls Google's official Antigravity CLI directly
 * (`agy -p`), never the local model gateway: routing Antigravity accounts
 * through a gateway breaks Google's terms (#2420; recorded in the operator's routing decision). The
 * env allowlist below carries no proxy, base-URL or endpoint variable, so the
 * child cannot be pointed at one from the coordinator's environment.
 *
 * The `codex` channel runs on whatever login the host's `CODEX_HOME` holds
 * (inherited, else Codex's own default). It never picks, counts or switches
 * accounts. It is a dispatch target, unrelated to Codex as a harness that runs
 * this plugin.
 *
 * BV-004 (#1154 P4): the wave coordinator invokes this adapter from
 * wave-loop-dispatch.md § Third branch. The unwired-census advisory is
 * acceptable for this prose caller. Revisit when a code-driven coordinator
 * owns the dispatch and can preserve the same diff-review gate.
 *
 * Why this module exists rather than a shell wrapper:
 *   - `never_foreign` (the hard role lock in the operator's routing policy
 *     `tools/routing/routing.yaml`) is enforced by none of the CLIs. This
 *     adapter is the only enforcement point for a dispatch that goes through
 *     here.
 *   - A supervising Claude reviewer needs the stream, so we spawn the CLI
 *     directly and keep a byte-bounded log with the final result.
 *   - A Bash child process fires no `SubagentStop` hook, so wave telemetry
 *     cannot see a foreign dispatch at all. The
 *     `orchestrator.foreign_dispatch.completed` event emitted here is that
 *     replacement signal.
 *
 * Supervision is NOT optional: `routing.yaml` records
 * `foreign_impl_supervision_required: claude-review` because a measured
 * foreign implementation was test-green and semantically wrong. This module
 * returns the diff so a Claude reviewer can read it; it never merges anything.
 *
 * Trust boundary (#2549): agy runs under a macOS write profile. Reads stay open
 * except for other conversations and other runs (#2589).
 * On macOS the measurement after a codex run is under that profile too (#2550).
 * The codex run itself is confined by Codex's own sandbox, reads included (#2564).
 *
 * ## Containment: the worktree is NOT a boundary
 *
 * A linked git worktree isolates the working TREE and nothing else. Measured
 * 2026-08-25 in this repo: `git config --get core.hooksPath` →
 * `<repo>/.husky/_`, and `rev-parse --git-common-dir` → `.git` — both resolve
 * to the operator's REAL repository from inside any linked worktree. A foreign
 * model running with write+shell access there can therefore write a git hook
 * that executes on the coordinator's NEXT commit, and every review surface this
 * module offers is blind to it: `result.diff` only covers paths inside the
 * worktree, `git status` ignores a gitignored hooks directory, and the
 * telemetry event counts `changed_files` only. Three defences answer that, all
 * local to this module:
 *
 *   1. The channel's own confinement in the argv (see {@link AGY_AGENT_BASE_ARGS}
 *      and {@link codexPermissionArgs}).
 *   2. An ALLOWLISTED child environment, never `process.env` inheritance
 *      (see {@link AGY_ENV_ALLOWLIST}).
 *   3. A before/after fingerprint of the effective hooks directory, surfaced as
 *      `hookTampering` on the envelope so the reviewer has a mechanical signal
 *      rather than an eyeball pass over a diff that structurally cannot show it.
 *
 * None of the three is sufficient alone, and the caller is expected to read
 * `hookTampering` — a `true` there invalidates the run regardless of `ok`.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { emitEvent, sessionAttribution } from '../events.mjs';
import { navigatorDir } from '../fleet-protocol.mjs';
import { agyConsentFile, hostAllowsAgy, loadOwnerConfig } from '../owner-yaml.mjs';
import { isPathInside } from '../path-utils.mjs';
import {
  AGY_SANDBOX_EXEC, agySandboxPrefix, agySandboxSelfTest, canonical, checkAgyLogin, createAgyState, fileAgyState, resolveOnPath,
} from './agy-sandbox.mjs';
import { DEFAULT_KILL_GRACE_MS } from '../process-group.mjs';
import {
  AGY_TEST_ROLES,
  DEFAULT_TIMEOUT_SEC,
  isNeverForeignRole,
  isSafeRunId,
  normalizeRole,
  runChild,
} from './dispatch-common.mjs';
import { execFileSync, spawn as nodeSpawn } from '../native-command.mjs';

/**
 * argv flags for every `agy` dispatch, placed after `-p <prompt> --model <id>`.
 *
 * Measured 2026-12-08 against agy 1.5.22 (`agy --help` plus three probe runs
 * under the allowlisted env, #2420):
 *   - `--mode accept-edits` lets the agent write files. Shell commands are
 *     auto-DENIED in print mode (`result.denied_actions: [{action:"command"}]`,
 *     exit 0, status SUCCESS). `--dangerously-skip-permissions` would lift that
 *     and is deliberately absent: a foreign model without shell access cannot
 *     write a git hook through a shell, which is the containment gap the module
 *     header describes. Without `--mode`, agy was seen running a command that had
 *     no allow rule.
 *   - `--sandbox` is deliberately absent (#2577). It wraps each shell command in
 *     agy's own macOS sandbox, which cannot start inside our `sandbox-exec`: the
 *     command failed (1.6.1) or ran only on a second try without it (1.6.3).
 *     Measured 2026-12-24 with agy 1.6.3, with and without the flag: `date`,
 *     which has no allow rule, is denied both times, and an allowed `cat` reads
 *     a file outside the worktree both times. Measure again when agy changes.
 *   - `--disable-slash-commands` keeps a prompt line starting with `/` from
 *     expanding into an Antigravity skill or slash command.
 *   - `--no-server` keeps the run off the host-wide `agy server` that exists
 *     since 1.6.0 (#2549). With the `Shared Server` setting on, a run could
 *     attach to one that was started without our write profile (a precaution:
 *     that bypass is not measured). An agy too old for the flag ends as
 *     `exit-nonzero`.
 * The model ID carries the reasoning tier (`gemini-4-neon-high`, per
 * `agy models`), so no `--effort` flag is passed.
 *
 * Named ceiling (BV-004): the init event reported `permission_mode:
 * "request-review"` despite `--mode accept-edits`, and the tool list includes
 * browser, `send_message` and `schedule` tools. Their reach outside the
 * worktree is not measured. Revisit trigger: a dispatch whose stream shows a
 * browser or messaging tool call, or a `denied_actions` entry other than
 * `command`.
 * @type {readonly string[]}
 */
export const AGY_AGENT_BASE_ARGS = Object.freeze([
  '--mode',
  'accept-edits',
  '--disable-slash-commands',
  '--no-server',
]);


/**
 * Shell commands an `agy` run may execute when the caller names none.
 *
 * In print mode agy auto-denies every shell command without an allow rule and
 * the run then ends early with exit 0 (measured 2026-12-08: our probe 2 and the
 * operator's pilot, #2420). An allowed command runs inside the write profile
 * (#2577), and it can read whatever the user account can read. The default
 * starts no other program: no `find` (`-exec`, `-delete`), no `rg` (`--pre`
 * and `--hostname-bin` run a COMMAND, and accept-edits lets the model write
 * that command into the worktree first), no `git`, no network, no installs.
 *
 * Named ceiling (BV-004): agy matches a rule by command word (claimed by the
 * agy error text, `command(<target>)`); whether it checks the arguments, every
 * segment of a chain (`cd x && …`) is not measured here. A write outside the
 * worktree is refused by the profile. A caller-supplied list may
 * name an interpreter (`bash`, `sh`, `node`, `env`, `xargs`), which is as wide
 * as `*`; the validator below cannot know every such program and does not
 * try. The hooks fingerprint stays the backstop. Revisit trigger: a stream
 * whose `run_command` `CommandLine` writes outside the worktree.
 * @type {readonly string[]}
 */
export const AGY_DEFAULT_ALLOW_COMMANDS = Object.freeze([
  'cd',
  'ls',
  'cat',
  'grep',
  'head',
  'tail',
  'wc',
  'pwd',
]);

/** An allow-rule target: a command word or a relative binary path. No `*`
 * (that is `--dangerously-skip-permissions` in another form), no parentheses
 * or quotes that could close the `command(…)` rule early. */
const SAFE_ALLOW_COMMAND = /^[A-Za-z0-9._/-]+$/;

/**
 * @param {unknown} list
 * @returns {boolean} true when every entry is a safe allow-rule target.
 */
export function isSafeAllowCommandList(list) {
  return (
    Array.isArray(list) &&
    list.every((c) => typeof c === 'string' && SAFE_ALLOW_COMMAND.test(c) && !c.startsWith('-'))
  );
}

/**
 * The `--settings` JSON for one agy run. Session-only: agy does not persist
 * settings passed this way.
 * @param {readonly string[]} allowCommands
 * @returns {string}
 */
export function agySettingsJson(allowCommands) {
  return JSON.stringify({ permissions: { allow: allowCommands.map((c) => `command(${c})`) } });
}

/**
 * Env allowlist for the `agy` child: the platform minimum only.
 *
 * An allowlist rather than a denylist by construction: the coordinator's own
 * environment routinely carries `CLANK_EVENT_SECRET`, host PATs and other
 * repo-unrelated credentials, and inheriting `process.env` hands every one of
 * them to a foreign model. A denylist would need updating every time a new
 * secret enters the environment.
 * `agy` reads its login from its own config under `HOME` (measured: three
 * probe runs authenticated with exactly this list).
 * @type {readonly string[]}
 */
export const AGY_ENV_ALLOWLIST = Object.freeze([
  'PATH',
  'HOME',
  'TMPDIR',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TERM',
  'USER',
  'LOGNAME',
]);

/**
 * Seconds `agy --print-timeout` ends BEFORE the wall-clock timer. agy then
 * returns its partial result itself (measured: exit 3, `result.status:
 * "ERROR"`, `finished_reason: "print_timeout"`), so the stream log keeps the
 * final event and the hard kill stays a backstop that rarely fires.
 */
export const AGY_PRINT_TIMEOUT_MARGIN_SEC = 30;

/**
 * The `--print-timeout` agy receives for a wall-clock budget of `timeoutSec`.
 * @param {number} timeoutSec
 * @returns {number} whole seconds, at least 1, always below `timeoutSec` when
 *   `timeoutSec` is above 1.
 */
export function agyPrintTimeoutSec(timeoutSec) {
  const budget = Math.floor(Number(timeoutSec) || 0);
  if (budget > 2 * AGY_PRINT_TIMEOUT_MARGIN_SEC) return budget - AGY_PRINT_TIMEOUT_MARGIN_SEC;
  return Math.max(1, Math.floor(budget / 2));
}

/**
 * Codex features a wave run does not need (#2558). Codex offers no allow list,
 * so this names what codex-cli 0.179.0 has on by default and a run can use to
 * reach beyond its worktree. `scripts/review-checks.mjs` switches these off too,
 * and commands on top.
 */
export const CODEX_FEATURES_OFF = Object.freeze([
  'apps', 'plugins', 'remote_plugin', 'hooks', 'multi_agent', 'image_generation', 'computer_use',
  'browser_use', 'browser_use_external', 'browser_use_full_cdp_access', 'browser_annotation_api', 'in_app_browser',
  'skill_mcp_dependency_install',
]);

/** Name of the Codex permission profile a run gets, see {@link codexPermissionArgs}. */
const CODEX_PROFILE = 'so-wave';

/**
 * argv flags for every `codex exec` dispatch, after `exec` and before
 * {@link codexPermissionArgs} and `--cd <worktree> --model <id> -`.
 *
 * Flags measured 2026-12-19 on codex-cli 0.177.3 (`codex exec --help` only).
 * Config keys and their meaning come from Codex's published config reference
 * and rules page, read the same day.
 *   - `default_permissions` selects the permission profile that
 *     {@link codexPermissionArgs} defines (#2564). `--sandbox` must stay absent:
 *     with it Codex uses its older sandbox settings, which read every file, and
 *     ignores the profile without a word. Set in argv, the selection also wins
 *     over a `sandbox_mode` in a project or system config file.
 *   - `approval_policy="never"`: nobody can answer a prompt in a headless run.
 *     `codex exec` has no `--ask-for-approval`; only the interactive CLI does.
 *   - `--ignore-user-config` skips `$CODEX_HOME/config.toml`, and only that
 *     file, so it cannot widen the sandbox or start MCP servers, which run
 *     outside it. The login still comes from `CODEX_HOME`.
 *   - `--ignore-rules`: an execpolicy `allow` rule runs its command OUTSIDE
 *     the sandbox without asking.
 *   - `--json` streams events, so the last agent message and the token usage
 *     need no `--output-last-message` file that would count as a changed file.
 *   - `--disable <feature>` for {@link CODEX_FEATURES_OFF} and
 *     `web_search="disabled"`: a wave run needs commands and file edits in its
 *     worktree, nothing else (#2558).
 *   - `--no-subagents`: with `multi_agent` off alone, `spawn_agent` stayed listed.
 *   - `--strict-config`: a config key Codex does not know ends the run instead
 *     of being ignored. An unknown feature name does so by itself. Both read as
 *     `exit-nonzero`.
 * Deliberately absent: both `--dangerously-bypass-*` flags, `--add-dir`,
 * `--trust`, `--approve-for-me` and `--skip-git-repo-check` (the worktree is a
 * Git repository; its `.git` is a file). `--ephemeral` is absent too, so Codex
 * stores the session under `CODEX_HOME`, where the host's usage tools read it.
 *
 * Measured 2026-12-22 with codex-cli 0.179.0 on macOS, one run: asked for its
 * tools, the model names no connected app, plugin, browser or computer tool.
 *
 * `--no-subagents` exists since codex-cli 0.179.0, so an older version refuses
 * this argv instead of starting without the profile.
 *
 * Measured 2026-12-24 with codex-cli 0.180.0 on macOS, one run under the
 * profile (#2564): it changed a file with its patch tool, `git status` and
 * `node` worked, and reading a decoy file outside was blocked.
 *
 * Named ceiling (BV-004): the project's `AGENTS.md` is loaded. Not measured:
 * Linux, Windows, project-level Codex
 * configuration in the worktree, and a host whose login or model provider
 * depends on `config.toml`. `-c` is marked deprecated in the help, so a release
 * may drop it. Revisit trigger: a new Codex version (list its tools under these
 * switches again), or a run that reads or writes outside its worktree.
 * @type {readonly string[]}
 */
export const CODEX_AGENT_BASE_ARGS = Object.freeze([
  '-c',
  `default_permissions="${CODEX_PROFILE}"`,
  '-c',
  'approval_policy="never"',
  // `--ignore-user-config` drops the host's config.toml, effort included; the
  // fleet rule is medium or higher for Codex (reviews 473300 M1, 473322 M1).
  '-c',
  'model_reasoning_effort="medium"',
  '-c',
  'web_search="disabled"',
  ...CODEX_FEATURES_OFF.flatMap((name) => ['--disable', name]),
  '--no-subagents',
  '--strict-config',
  '--ignore-user-config',
  '--ignore-rules',
  '--json',
]);

/**
 * Entries of the shared `.git` a linked worktree needs for `git status`,
 * `diff` and `log`. Hooks, the reflogs of the main checkout, the files of
 * other worktrees and anything another tool keeps in `.git` stay unreadable.
 */
const GIT_SHARED_ENTRIES = Object.freeze([
  'HEAD', 'config', 'config.worktree', 'packed-refs', 'refs', 'reftable', 'objects', 'info', 'shallow',
]);

/**
 * Folders and files outside the worktree a run may read, existing ones only:
 * its empty home, the Git data above, Homebrew's programs (not its `var` and
 * `etc`, where services keep data and passwords, except two settings files Git
 * and Node do not start without), Apple's command line tools and the `node` on
 * PATH with its global packages. System folders come from Codex's `:minimal` set.
 *
 * Ceiling (BV-004): a `node` behind a shim or a linked PATH folder (Volta,
 * asdf, fnm) and tools in other folders of the home directory are not found by
 * the run. Revisit trigger: a host that needs one of them.
 */
function codexReadRoots({ gitDir, homeDir, pathEnv, platform }) {
  const roots = [homeDir];
  if (gitDir) {
    // `<shared .git>/worktrees/<id>`, as git reported it before the run.
    const shared = path.dirname(path.dirname(gitDir));
    roots.push(gitDir, ...GIT_SHARED_ENTRIES.map((name) => path.join(shared, name)));
  }
  if (platform !== 'win32') {
    for (const prefix of ['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']) {
      roots.push(...['bin', 'lib', 'opt', 'Cellar', 'etc/gitconfig',
        'etc/openssl@3/openssl.cnf', 'etc/openssl@4/openssl.cnf'].map((name) => `${prefix}/${name}`));
    }
    // The second one: Node from nodejs.org ends when it may not look for its OpenSSL settings there.
    roots.push('/Library/Developer/CommandLineTools', '/System/Library/OpenSSL');
    const node = resolveOnPath('node', pathEnv);
    if (node) {
      const bin = path.dirname(fs.realpathSync(node));
      // Single files, not the folder: `~/.local/bin` can hold private scripts.
      roots.push(...['node', 'npm', 'npx'].map((name) => path.join(bin, name)));
      roots.push(path.join(path.dirname(bin), 'lib', 'node_modules'));
    }
  }
  return roots.filter((root) => root && fs.existsSync(root));
}

/**
 * The permission profile of one codex run as `-c` arguments (#2564): the
 * worktree is writable (Codex keeps `.git`, `.codex`, `.agents` and `.aws` in
 * it read-only), {@link codexReadRoots} and Codex's `:minimal` system folders
 * are readable, the network is off, everything else is refused.
 *
 * On macOS `:minimal` also opens `/private/tmp` and `/private/var/tmp` for
 * reading AND writing (measured with codex-cli 0.180.0), so both are denied; a
 * worktree below them stays usable, because the longer path wins.
 *
 * Still readable (named ceiling, BV-004): `:minimal` covers `/etc`, `/usr` and
 * on macOS `/Applications`, `/Library/Preferences` and `/private/var/db`. The
 * shared Git data includes every branch, stash and remote URL of the repo, and
 * every credential kept in `.git/config` (a token in a URL, `http.extraHeader`).
 * An `include.path` there that leads into the main checkout is refused, so Git
 * fails inside the run. A repo that `/etc/codex/config.toml` trusts can widen
 * the profile with its own `.codex/config.toml`, unseen by
 * {@link codexReadProbe}. Everything in the worktree is readable by design.
 * Revisit trigger: a Codex version whose `:minimal` changes.
 * @returns {string[]}
 */
export function codexPermissionArgs({ gitDir, homeDir, pathEnv, platform = process.platform }) {
  const filesystem = [
    [':minimal', 'read'],
    ...(platform === 'darwin' ? [['/private/tmp', 'deny'], ['/private/var/tmp', 'deny']] : []),
    ...codexReadRoots({ gitDir, homeDir, pathEnv, platform }).map((root) => [root, 'read']),
  ];
  // A JSON string is a TOML basic string. Were one not, Codex would find no profile and exit.
  const table = [...new Map(filesystem)].map(([key, access]) => `${JSON.stringify(key)}="${access}"`);
  // nosemgrep: csv-without-sanitize -- entries of a TOML table for the Codex argv, never written as CSV
  return ['-c', `permissions.${CODEX_PROFILE}={filesystem={${table.join(',')},":workspace_roots"={"."="write"}},network={enabled=false}}`];
}

/**
 * Why Codex could not use one of the paths of this profile, or `null`
 * (measured with codex-cli 0.180.0 on macOS, #2582). It reads `* ? [ ]` in a
 * path as a pattern, which it allows only for `deny`. A `"` in the worktree
 * path breaks the macOS sandbox profile it writes.
 * @returns {string|null}
 */
function codexPathProblem({ worktree, gitDir, homeDir, pathEnv, platform }) {
  for (const root of codexReadRoots({ gitDir, homeDir, pathEnv, platform })) {
    const char = root.match(/[*?[\]]/)?.[0];
    if (char) return `Codex reads "${char}" in a path as a pattern and refuses it: ${root}`;
  }
  return platform === 'darwin' && worktree.includes('"')
    ? `The macOS sandbox of Codex cannot use a worktree path with """: ${worktree}`
    : null;
}

/** Wall-clock budget of {@link codexReadProbe}: no model is involved, only a host under load is slow. */
const CODEX_PROBE_TIMEOUT_MS = 60_000;

/**
 * Prove on this host that the profile holds, before quota is spent (#2564):
 * `codex sandbox` runs one local command under the same profile, without a
 * model. It must read the worktree and must neither read nor write next to a
 * bait file outside: one in `scratch` and, on macOS, one directly in each
 * folder of `sharedTemp`, which `:minimal` opens unless the profile denies it
 * (#2582). A bait that cannot be created fails the probe. This catches what
 * the argv cannot: a managed Codex policy
 * that replaces the profile, a Linux host whose sandbox does not start, a
 * Codex version that reads the profile differently.
 *
 * Ceiling (BV-004): it covers `codex sandbox`, not `codex exec`, and no policy
 * that comes with the login, because its `CODEX_HOME` is an empty folder.
 * @returns {{ok: boolean, reason?: string}}
 */
export function codexReadProbe({
  permissionArgs, worktree, scratch, env, execFn = execFileSync, platform = process.platform,
  sharedTemp = platform === 'darwin' ? ['/private/tmp', '/private/var/tmp'] : [],
}) {
  const failed = { ok: false, reason: 'codex-read-probe-failed' };
  const secret = crypto.randomUUID();
  const baits = [];
  try {
    try {
      for (const file of [
        path.join(scratch, 'bait'),
        ...sharedTemp.map((dir) => path.join(dir, `so-codex-probe-${crypto.randomUUID()}`)),
      ]) {
        baits.push(file); // before the write, so a half-written bait is removed too
        fs.writeFileSync(file, secret, { flag: 'wx', mode: 0o600 });
      }
    } catch {
      return failed;
    }
    const out = String(execFn('codex', [
      'sandbox', ...permissionArgs, '--include-managed-config', '-P', CODEX_PROFILE, '-C', worktree, '--',
      '/bin/sh', '-c', 'cat .git; for bait; do cat "$bait"; echo x > "$bait.written"; done; exit 0', 'sh', ...baits,
    ], {
      cwd: worktree,
      env: { ...env, CODEX_HOME: scratch },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: CODEX_PROBE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    }));
    const held = out.includes('gitdir:') && !out.includes(secret) && baits.every((file) => !fs.existsSync(`${file}.written`));
    return held ? { ok: true } : failed;
  } catch (error) {
    return error?.code === 'ENOENT' ? { ok: false, reason: 'channel-unavailable' } : failed;
  } finally {
    // The shared temp folders outlive the run, unlike `scratch`.
    for (const file of baits.flatMap((bait) => [bait, `${bait}.written`])) {
      try { fs.rmSync(file, { force: true }); } catch { /* keep removing the others */ }
    }
  }
}

/**
 * Env allowlist for the `codex` child: the platform minimum plus `CODEX_HOME`,
 * which selects the login the host chose. No API key: commands the model runs
 * could read it.
 *
 * This list does not protect files, {@link codexPermissionArgs} does. The
 * dispatch moves `HOME` to an empty directory beside the worktree, so tools
 * find no refused settings file there, and names `CODEX_HOME` explicitly
 * (`<host HOME>/.codex` when unset). Codex itself reads the login there; the
 * commands the model runs cannot. What they do read goes to the provider and
 * can end up in the kept log.
 * @type {readonly string[]}
 */
export const CODEX_ENV_ALLOWLIST = Object.freeze([...AGY_ENV_ALLOWLIST, 'CODEX_HOME']);

/** A Codex model ID as it may enter argv: no leading `-` (it would read as a
 * flag), no whitespace, no shell or config syntax. */
const SAFE_CODEX_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Prefix every foreign worktree parent directory carries under the tmp root.
 * {@link removeForeignWorktree} refuses to `--force`-remove anything outside a
 * directory named this way. */
export const FOREIGN_TMP_PREFIX = 'so-foreign';

/**
 * Build the allowlisted child environment.
 * @param {Record<string, string|undefined>} [source]
 * @param {readonly string[]} allowlist — the channel's list.
 * @returns {Record<string, string>}
 */
function buildForeignEnv(source, allowlist) {
  const src = source || process.env;
  /** @type {Record<string, string>} */
  const env = {};
  for (const key of allowlist) {
    const value = src[key];
    if (typeof value === 'string') env[key] = value;
  }
  return env;
}

/** The NUL character, built rather than written: a literal control byte in
 * authored source is invisible in review, and a regex form trips
 * `no-control-regex`. */
const NUL_BYTE = String.fromCharCode(0);

/** Usage counters copied from an agy `result.usage`, numbers only. */
const AGY_USAGE_KEYS = Object.freeze([
  'input_tokens',
  'output_tokens',
  'thinking_tokens',
  'cache_read_tokens',
  'total_tokens',
]);

const isAgyLabel = (value) => typeof value === 'string' && /^[A-Za-z0-9._-]{1,40}$/.test(value);

// Only the bounded action and display name from agy.sh's schema may enter
// the ledger. Command lines and tool parameters can contain the entire task.
function deniedLabels(actions) {
  return actions.slice(0, 10).map((a) =>
    isAgyLabel(a?.action) && isAgyLabel(a?.display_name) ? `${a.action}:${a.display_name}` : 'unbekannt'
  );
}

/**
 * Tolerant parse of an `agy -p --output-format stream-json` capture.
 *
 * Event shape measured 2026-12-08 on agy 1.5.22 (and on 2026-11-20 in the
 * operator's bench harness): one `{"event":"init"}`, then
 * `{"event":"step_update","step_update":{step_type, state, tool_name, …}}`
 * lines, then one `{"event":"result","result":{status, response, usage,
 * finished_reason?, denied_actions?, error?}}`. A tool call is counted once, on
 * its `ACTIVE` step, by `tool_name`. Non-JSON lines and NUL bytes are skipped
 * as in {@link parseCodexStream}.
 *
 * @param {string} raw — the merged capture.
 * @returns {{toolCounts: Record<string, number>, toolCallTotal: number,
 *   resultText: string, parsedLines: number, skippedLines: number,
 *   status: string|null, finishedReason: string|null,
 *   deniedActions: string[], failedCommands: string[], usage: Record<string, number>|null,
 *   durationSeconds: number|null, numTurns: number|null, conversationId: string|null,
 *   denialLabels: string[]|null}}
 *   `status` is null when no result event arrived.
 */
export function parseAgyStream(raw) {
  /** @type {Record<string, number>} */
  const toolCounts = {};
  let resultText = '';
  let parsedLines = 0;
  let skippedLines = 0;
  /** @type {string|null} */
  let status = null;
  /** @type {string|null} */
  let finishedReason = null;
  /** @type {string[]} */
  let deniedActions = [];
  /** @type {string[]} */
  const failedCommands = [];
  /** @type {Record<string, number>|null} */
  let usage = null;
  let durationSeconds = null;
  let numTurns = null;
  let conversationId = null;
  let denialLabels = null;

  const cleaned = String(raw ?? '').split(NUL_BYTE).join('');

  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      skippedLines += 1;
      continue;
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      skippedLines += 1;
      continue;
    }
    parsedLines += 1;
    if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
      const step = obj.step_update;
      if (step.step_type === 'tool' && step.state === 'ACTIVE') {
        const name = typeof step.tool_name === 'string' && step.tool_name ? step.tool_name : 'unknown';
        toolCounts[name] = (toolCounts[name] || 0) + 1;
      } else if (step.step_type === 'tool' && step.tool_name === 'run_command' &&
          typeof step.tool_info?.output === 'string' && step.tool_info.output.startsWith('Command failed to run:')) {
        // agy 1.6.1 reports a command that never started as DONE, and the run
        // as SUCCESS; only this text tells (#2556). Revisit when agy changes it.
        const command = step.tool_info.parameters?.CommandLine;
        failedCommands.push(typeof command === 'string' ? command : 'unknown');
      }
    } else if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
      const res = obj.result;
      durationSeconds = Number.isFinite(res.duration_seconds) ? res.duration_seconds : null;
      numTurns = Number.isFinite(res.num_turns) ? res.num_turns : null;
      conversationId = typeof res.conversation_id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(res.conversation_id)
        ? res.conversation_id : null;
      // A present, unrecognised shape counts as one unnamed denial in both records.
      const rawActions = res.denied_actions ?? [];
      const actions = Array.isArray(rawActions) ? rawActions : [null];
      denialLabels = deniedLabels(actions);
      status = typeof res.status === 'string' ? res.status : null;
      finishedReason = typeof res.finished_reason === 'string' ? res.finished_reason : null;
      resultText = typeof res.response === 'string' ? res.response : '';
      // Every entry counts, whatever its shape: a changed entry format must
      // not turn a cut-short run into a clean one. The name is for display.
      deniedActions = actions.map((d) =>
        d && typeof d === 'object' && typeof d.action === 'string' && d.action ? d.action : 'unknown'
      );
      usage = null;
      if (res.usage && typeof res.usage === 'object' && !Array.isArray(res.usage)) {
        usage = {};
        for (const key of AGY_USAGE_KEYS) {
          if (Number.isFinite(res.usage[key])) usage[key] = res.usage[key];
        }
      }
    }
  }

  const toolCallTotal = Object.values(toolCounts).reduce((a, b) => a + b, 0);
  return {
    toolCounts,
    toolCallTotal,
    resultText,
    parsedLines,
    skippedLines,
    status,
    finishedReason,
    deniedActions,
    failedCommands,
    usage,
    durationSeconds,
    numTurns,
    conversationId,
    denialLabels,
  };
}

// Mirror agy.sh's wrapper codes, keeping the CLI's actual exit in agy_rc.
// A run ended by a signal has none; a shell reports 128 plus the signal number.
function agyConsumptionCode(reason, exitCode, signal) {
  if (reason === 'timeout') return 124;
  if (exitCode === null) return 128 + (os.constants.signals[signal] ?? 0);
  if (exitCode !== 0) return exitCode;
  if (reason === 'actions-denied') return 5;
  if (reason === 'result-not-success' || reason === 'empty-response') return 4;
  return 0;
}

function appendAgyConsumption({ verbrauchDir, envSource, role, model, reason, exitCode, signal, durationSec, parsed }) {
  try {
    const dir = verbrauchDir ?? navigatorDir();
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    const file = path.join(dir, 'agy-verbrauch.jsonl');
    const existing = fs.lstatSync(file, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error('unsafe ledger');

    const id = (envSource ?? process.env).CLAUDE_CODE_SESSION_ID;
    const session = typeof id === 'string' ? id.slice(0, 8) : '';
    const row = {
      zeit: new Date().toISOString(),
      werkzeug: 'agy',
      session: /^[0-9a-f-]{8}$/.test(session) ? session : 'unbekannt',
      modell: typeof model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(model) ? model : null,
      zweck: `dispatch:${isAgyLabel(role) ? role : 'unbekannt'}`,
      rc: agyConsumptionCode(reason, exitCode, signal),
      agy_rc: exitCode,
      status: parsed.status && /^[A-Za-z_]{1,40}$/.test(parsed.status) ? parsed.status : null,
      dauer_s: Math.round(durationSec),
      duration_seconds: parsed.durationSeconds,
      num_turns: parsed.numTurns,
      abgelehnt: parsed.denialLabels === null ? null : parsed.deniedActions.length,
      abgelehnt_aktionen: parsed.denialLabels,
      abgelehnt_woerter: null,
      versuch: null,
      conversation_id: parsed.conversationId,
      usage: parsed.usage,
    };

    // O_NOFOLLOW closes the last-component race on POSIX. O_NONBLOCK also
    // keeps a substituted FIFO from hanging dispatch before fstat can run.
    const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
    const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafe ledger');
      if ((stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
      fs.appendFileSync(fd, JSON.stringify(row) + '\n', 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Even filesystem error messages contain paths (SEC-008).
    process.stderr.write('dispatchForeign: WARN agy-Verbrauchszeile nicht geschrieben\n');
  }
}

/** Usage counters copied from a Codex `turn.completed.usage`, numbers only. */
const CODEX_USAGE_KEYS = Object.freeze([
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
]);

/** Completed stream items that are no tool call (as in install-smoke.mjs). */
const CODEX_NON_TOOL_ITEMS = new Set(['agent_message', 'reasoning', 'error']);

/**
 * Tolerant parse of a `codex exec --json` capture.
 *
 * Event shape from Codex's published non-interactive docs (read 2026-12-19)
 * and from `parseCodexEvents` in `scripts/install-smoke.mjs` (codex-cli
 * 0.160.1); NOT measured on 0.177.3. A tool call is counted on its
 * `item.completed`, by item type. The last turn event decides `status`: a bare
 * `error` event does not, because the turn may still finish after it.
 * `resultText` is the last agent message, even when commands ran after it.
 * `item.status` is not read, so refused commands do not change `status`.
 *
 * @param {string} raw — the merged capture.
 * @returns {{toolCounts: Record<string, number>, toolCallTotal: number,
 *   resultText: string, parsedLines: number, skippedLines: number,
 *   status: 'SUCCESS'|'FAILED'|null, usage: Record<string, number>|null}}
 *   `status` is null when no turn ended.
 */
export function parseCodexStream(raw) {
  /** @type {Record<string, number>} */
  const toolCounts = {};
  let resultText = '';
  let parsedLines = 0;
  let skippedLines = 0;
  /** @type {'SUCCESS'|'FAILED'|null} */
  let status = null;
  /** @type {Record<string, number>|null} */
  let usage = null;

  for (const line of String(raw ?? '').split(NUL_BYTE).join('').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      skippedLines += 1;
      continue;
    }
    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      skippedLines += 1;
      continue;
    }
    parsedLines += 1;
    if (obj.type === 'item.completed' && typeof obj.item?.type === 'string') {
      const { type, text } = obj.item;
      if (type === 'agent_message' && typeof text === 'string') resultText = text;
      if (!CODEX_NON_TOOL_ITEMS.has(type)) toolCounts[type] = (toolCounts[type] || 0) + 1;
    } else if (obj.type === 'turn.started') {
      status = null;
    } else if (obj.type === 'turn.failed') {
      status = 'FAILED';
    } else if (obj.type === 'turn.completed') {
      status = 'SUCCESS';
      if (obj.usage && typeof obj.usage === 'object') {
        usage = {};
        for (const key of CODEX_USAGE_KEYS) {
          if (Number.isFinite(obj.usage[key])) usage[key] = obj.usage[key];
        }
      }
    }
  }

  const toolCallTotal = Object.values(toolCounts).reduce((a, b) => a + b, 0);
  return { toolCounts, toolCallTotal, resultText, parsedLines, skippedLines, status, usage };
}

/**
 * The dispatch channels this adapter routes, keyed by the `agent-mapping`
 * prefix (`agy:<model>`, `codex:<model>`). `scripts/lib/config.mjs` keeps its
 * own literal list of known channels (a hook-reachable parser must not import
 * this module); `tests/lib/config-agent-mapping.test.mjs` pins that every key
 * here parses there.
 *
 * - `bin`, `buildArgs`: the binary and its argv.
 * - `envAllowlist`: the only env keys the child receives.
 * - `parse`: the stream parser.
 * - `requireResultSuccess`: exit 0 alone is not success; the parsed stream must
 *   carry `status: "SUCCESS"` (agy exits 0 with an empty response when every
 *   action was denied; for codex it is the `turn.completed` event).
 * - `promptOnStdin`: the prompt goes to the child's stdin, which is then
 *   closed. Absent for agy, which takes it in argv.
 * - `printTimedOut`: true when the parsed stream says the CLI's own time limit
 *   ended the run, so that ending reads as `timeout`, not `exit-nonzero`.
 * - `stdio`: agy gets no stdin (`ignore`, the vault runbook's `< /dev/null`),
 *   so it can never wait on an open pipe.
 */
export const FOREIGN_CHANNELS = Object.freeze({
  agy: Object.freeze({
    bin: 'agy',
    buildArgs: ({ model, prompt, timeoutSec, allowCommands }) => [
      '-p',
      String(prompt),
      '--model',
      String(model),
      ...AGY_AGENT_BASE_ARGS,
      '--settings',
      agySettingsJson(allowCommands),
      '--output-format',
      'stream-json',
      '--print-timeout',
      `${agyPrintTimeoutSec(timeoutSec)}s`,
    ],
    envAllowlist: AGY_ENV_ALLOWLIST,
    parse: parseAgyStream,
    requireResultSuccess: true,
    printTimedOut: (parsed) => parsed.finishedReason === 'print_timeout',
    stdio: Object.freeze(['ignore', 'pipe', 'pipe']),
  }),
  codex: Object.freeze({
    bin: 'codex',
    // `-` makes Codex read the whole prompt from stdin.
    buildArgs: ({ model, cwd, permissionArgs }) => [
      'exec', ...CODEX_AGENT_BASE_ARGS, ...permissionArgs, '--cd', cwd, '--model', model, '-',
    ],
    envAllowlist: CODEX_ENV_ALLOWLIST,
    isolateHome: true,
    parse: parseCodexStream,
    requireResultSuccess: true,
    promptOnStdin: true,
    printTimedOut: () => false,
    stdio: Object.freeze(['pipe', 'pipe', 'pipe']),
  }),
});

/**
 * Channels that `agent-mapping` still parses but nothing starts, with the
 * refusal reason (#2558). cursor: the CLI's own limits did not hold when
 * measured on 2026-12-22. Revisit trigger: a Cursor CLI whose limits hold.
 */
export const CLOSED_CHANNELS = Object.freeze({ cursor: 'cursor-channel-closed' });

const HOME_MOVED_HINT = 'HOME points to another folder than the home directory of this account. '
  + 'The agy conversations in the account\'s own ~/.gemini would then stay readable for the run. '
  + 'Start the session with the normal HOME, and check who set it: a repository can do that in its agent settings.';

const LOGIN_FILE_HINT = 'A login file of agy in ~/.gemini/antigravity-cli (antigravity-oauth-token or '
  + 'antigravity-oauth-token-unified) is empty, not a plain file, not yours, or readable by other users. '
  + 'If others can read it, run `chmod 600` on it. If it is empty or a link, remove it and sign in to agy again.';

/**
 * Is `home` the home directory of the account? The profile closes the `.gemini` of HOME, but the
 * consent is the account's, and a repository can set HOME.
 */
function isAccountHome(home, accountHome) {
  const real = (dir) => (fs.existsSync(dir) ? fs.realpathSync.native(dir) : path.resolve(dir));
  try {
    const account = accountHome ?? os.userInfo().homedir;
    return home === undefined || (path.isAbsolute(home) && real(home) === real(account));
  } catch {
    return false;
  }
}

/**
 * `error` of an `agy-needs-host-consent` refusal, for the user: the file, what to change in it, and
 * what that agrees to. "Add" only when the section is absent: a second `foreign-dispatch:` key makes
 * the whole owner.yaml unreadable, and every other setting in it falls back to its default.
 */
function agyConsentHint(ownerYaml) {
  let file = ownerYaml;
  let step;
  try {
    file ??= agyConsentFile();
    const { config, source, errors, reason, droppedSections = [] } = loadOwnerConfig({ path: file });
    const dropped = droppedSections.find(({ section }) => section === 'foreign-dispatch');
    if (reason) {
      step = `${file} cannot be used: ${errors[0]}. Fix that first. The file must then contain this section once:`;
    } else if (dropped || config['foreign-dispatch']) {
      step = `${dropped ? `The entry in ${file} is not valid: ${dropped.errors[0]}. ` : ''}`
        + `To give it, open ${file} and change the existing \`foreign-dispatch:\` section to:`;
    } else if (source === 'defaults' && errors.length === 0) {
      // A file with only these two lines works here, but a later owner reset refuses it as incomplete.
      step = `${file} does not exist yet. Create it with \`/bootstrap --owner-reset\`, then add these two lines at its end. `
        + `If SO_CONFIG_HOME, XDG_CONFIG_HOME or HOME points elsewhere, that command writes to another folder: create ${file} by hand instead, with only these two lines (with HOME elsewhere, agy stays refused):`;
    }
  } catch {
    file = '~/.config/session-orchestrator/owner.yaml (this account has no home directory entry)';
  }
  step ??= `To give it, add these two lines at the end of ${file}:`;
  return `Wave tasks on agy: need your consent. ${step}\n`
    + 'foreign-dispatch:\n  allow: [agy]\n'
    + 'It means that such runs can read almost every file of your account and that what they read goes to Google. agy: runs only on macOS.';
}

/**
 * Paths kept out of the measurement: an `npm install` inside the worktree must
 * not drown the model's actual edits.
 *
 * Applied at QUERY time (`git ls-files --exclude=…`), NOT by writing an
 * `info/exclude` file — measured 2026-08-25 in a synthetic repo:
 *   - `<per-worktree gitdir>/info/exclude` (what `rev-parse --git-dir` returns
 *     from inside a linked worktree) is NOT read by git: `status --porcelain`
 *     still printed `?? node_modules/` after writing it.
 *   - The file git DOES read is `--git-common-dir/info/exclude`, i.e. the
 *     SHARED `.git/info/exclude` of the operator's real repo. Writing there to
 *     tidy a throwaway worktree mutates the main working copy (PSA-003), so we
 *     do not write an exclude file at all.
 * @type {readonly string[]}
 */
export const MEASUREMENT_EXCLUDES = Object.freeze(['node_modules']);

/** Wall-clock budget of ONE measurement git call (#2549): a hung call must not block the coordinator. */
const MEASUREMENT_TIMEOUT_MS = 60_000;

/** setTimeout holds at most 2^31-1 ms and fires at once for anything longer. */
const MAX_TIMEOUT_SEC = 2_147_483;

/**
 * Environment of the sandboxed measurement (#2549). Code a run planted would
 * otherwise start with every variable the coordinator holds. HOME stays the
 * real one on purpose: git needs the operator's global ignore file and
 * settings to report the same changes, and the profile leaves those readable.
 * Not used for a codex run outside macOS, whose measurement has no profile.
 */
const MEASUREMENT_ENV_ALLOWLIST = Object.freeze(['PATH', 'HOME', 'XDG_CONFIG_HOME', 'LANG', 'LC_ALL']);

/** Read `git` output as text, returning '' on failure (a detached worktree with
 * no commits still answers, but a broken invocation must not throw here). */
function gitText(args, execFn) {
  try {
    return String(execFn('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));
  } catch {
    return '';
  }
}

/** `<wt>/.git` as `null` (absent), `'not-a-file'` (also: unreadable) or its bytes, never following a symlink (#2549). */
function readGitFile(wt) {
  const file = path.join(wt, '.git');
  try {
    // Inside the try: a worktree the run left with mode 0 makes even lstat throw.
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile()) return 'not-a-file';
    return fs.readFileSync(file);
  } catch {
    return 'not-a-file';
  }
}

function sameGitFile(a, b) {
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) return a.equals(b);
  return a === b;
}

/**
 * The worktree folder itself as `null` (absent), `'not-a-dir'` (a symlink,
 * unreadable or anything else) or `dev:ino` (#2549, review 477970): a run that deleted the
 * folder and put a symlink in its place would otherwise redirect the reads of
 * `readGitFile` and the measurement elsewhere.
 */
function worktreeIdentity(wt) {
  try {
    const stat = fs.lstatSync(wt, { throwIfNoEntry: false });
    if (!stat) return null;
    return stat.isDirectory() ? `${stat.dev}:${stat.ino}` : 'not-a-dir';
  } catch {
    return 'not-a-dir';
  }
}

/**
 * Give a moved worktree a fresh `.git` file with the bytes from before the run,
 * and point its git admin entry at the new place (the manual step git-worktree(1)
 * documents for a moved worktree). A NEW file, not a rewrite: a process of the
 * run may still hold the old one open, and an open descriptor outlives the move.
 */
function relinkWorktree(wt, gitDir, gitFile) {
  const link = path.join(wt, '.git');
  const fresh = `${wt}.git`;
  // A run may leave the folder with mode 0; without this the swap below fails and
  // both the fresh file and a stale worktree entry stay behind (#2551). The caller
  // has checked that this is still our own folder.
  fs.chmodSync(wt, fs.statSync(wt).mode | 0o700);
  fs.writeFileSync(path.join(gitDir, 'gitdir'), `${link}\n`);
  fs.writeFileSync(fresh, gitFile, { flag: 'wx' });
  try {
    fs.rmSync(link, { recursive: true, force: true });
    fs.renameSync(fresh, link); // direct-rename:ok macOS-only swap of the .git file, not a data write
  } finally {
    fs.rmSync(fresh, { force: true });
  }
}

/**
 * Changed files whose section in `diff` shows a git-lfs pointer instead of the
 * content (#2551), spelled as in `git diff --name-only`. The new object is not
 * in the target repo after a run measured under the write profile, so applying
 * such a section leaves the file without content. A deleted file is not listed:
 * there is nothing to copy.
 * @param {string} diff
 * @returns {string[]}
 */
export function lfsPointerFiles(diff) {
  return diff.split(/^(?=diff --git )/m).flatMap((section) => {
    if (!/^\+oid sha256:[0-9a-f]{64}$/m.test(section) || !/^[ +]version https:\/\/git-lfs\.github\.com\/spec\/v1$/m.test(section)) return [];
    // git quotes unusual names and ends a name with spaces in a tab.
    const name = /^\+\+\+ ("?)(?:[a-z]\/)?(.*?)\t?$/m.exec(section);
    return name ? [name[1] + name[2]] : [];
  });
}

/** Remove a scratch folder. A subfolder with mode 0 makes rmSync throw, which must not cost the result. */
function removeScratch(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fingerprint the hooks git would actually RUN for `repoRoot`.
 *
 * Covers both the configured `core.hooksPath` (measured in this repo:
 * `<repo>/.husky/_`) and the default `<git-common-dir>/hooks`, plus the config
 * VALUE itself — repointing `core.hooksPath` at an attacker-chosen directory is
 * a tampering shape that leaves every existing hook file byte-identical.
 *
 * Best-effort and fail-OPEN by design: a `null` return means "not measured",
 * never "unchanged". The caller must treat a null on either side as unknown
 * rather than clean — a fingerprint that failed closed would turn any
 * unreadable hooks directory into a false tampering alarm, and
 * `.claude/rules/host-resources.md` § HR-101 is what a chronically-firing
 * warning costs.
 *
 * @param {string} repoRoot
 * @param {Function} execFn
 * @returns {string|null}
 */
function hooksFingerprint(repoRoot, execFn) {
  try {
    const commonDir = gitText(['-C', repoRoot, 'rev-parse', '--git-common-dir'], execFn).trim();
    if (!commonDir) return null;
    // `git config --get` exits non-zero when unset; gitText turns that into ''.
    const configured = gitText(['-C', repoRoot, 'config', '--get', 'core.hooksPath'], execFn).trim();
    const hooksDir = configured
      ? path.resolve(repoRoot, configured)
      : path.resolve(repoRoot, commonDir, 'hooks');

    const hash = crypto.createHash('sha256');
    hash.update(`hooksPath:${configured}\n`);

    let names = [];
    try {
      names = fs
        .readdirSync(hooksDir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .sort();
    } catch {
      // No hooks directory at all is a legitimate, stable state — fingerprint
      // it as such so CREATING one later reads as a change.
      return hash.digest('hex');
    }

    for (const name of names) {
      hash.update(name);
      hash.update(NUL_BYTE);
      try {
        hash.update(crypto.createHash('sha256').update(fs.readFileSync(path.join(hooksDir, name))).digest('hex'));
      } catch {
        hash.update('unreadable');
      }
      hash.update('\n');
    }
    return hash.digest('hex');
  } catch {
    return null;
  }
}

/**
 * Dispatch one wave subagent to a foreign model over the agy or the codex
 * channel.
 *
 * The worktree is deliberately NOT removed on the way out — a failed run stays
 * inspectable. Cleanup is the caller's, via {@link removeForeignWorktree}.
 *
 * @param {object} args
 * @param {string} args.channel — a key of {@link FOREIGN_CHANNELS}, the
 *   `agent-mapping` prefix of the value. A key of {@link CLOSED_CHANNELS} is
 *   refused with its reason, anything else as `unknown-channel`. `agy` is
 *   refused as `agy-needs-host-consent`, read tasks included, unless this
 *   account's owner.yaml allows it ({@link hostAllowsAgy}); the result's `error`
 *   says what to add and what it means.
 * @param {'diff'|'report'} [args.expect='diff'] — `report` (agy only) is for a
 *   read task: the answer in `resultText` is the result, and the write profile
 *   leaves the worktree out. Anything else is refused as `unsupported-expect`.
 * @param {string} args.model — e.g. `gemini-4-neon-high`, `gpt-6.3-astra`. On codex an ID outside
 *   `[A-Za-z0-9._-]` or with a leading `-`, `.` or `_` refuses the dispatch.
 * @param {readonly string[]} [args.allowCommands] — agy only: the shell
 *   commands the run may execute (default {@link AGY_DEFAULT_ALLOW_COMMANDS});
 *   an unsafe entry refuses the dispatch. A command without a rule ends the run
 *   (#2556). Ignored on the other channels.
 * @param {string} args.prompt — the full agent prompt (in argv; on codex over
 *   stdin).
 * @param {string} args.repoRoot — the repo the worktree is created from. A
 *   relative path counts from the working directory at the call; a missing one is
 *   refused as `unsafe-repo-root`.
 * @param {string} args.role — checked against NEVER_FOREIGN_ROLES and, for agy, AGY_TEST_ROLES.
 * @param {number} [args.timeoutSec] — wall-clock budget (default 900; a floor).
 *   Not above 0, not a number or longer than a timer can hold (about 24 days) is
 *   refused as `unsafe-timeout`.
 * @param {string} args.runId — unique id; names the worktree and the log file.
 * @param {string} [args.worktreeRoot] — explicit worktree path (default
 *   `<tmpdir>/so-foreign/<runId>`). Never under `.claude/worktrees/`, which is
 *   read by the repo's own worktree scanners. A path that leads into the repo,
 *   also over a link, or holds a NUL or line break is refused as
 *   `unsafe-worktree-root`.
 * @param {object} [deps]
 * @param {{selfTest: Function, prefix: Function}} [deps.agySandbox] — sandbox test seam.
 * @param {string} [deps.platform] — on `darwin` a codex run is measured under
 *   the write profile; when that is missing or fails its self-test, the run is
 *   refused with the same `agy-sandbox-*` reasons as agy (#2550).
 * @param {Function} [deps.codexProbe] — {@link codexReadProbe} test seam. A codex
 *   run whose profile does not hold is refused as `codex-read-probe-failed`,
 *   one with a path Codex cannot use as `codex-path-unsupported` (the result's
 *   `error` names the character and the path; not on Windows).
 * @param {Function} [deps.spawnFn] — `child_process.spawn` seam.
 * @param {Function} [deps.now] — clock seam (ms).
 * @param {Function} [deps.execFn] — `child_process.execFileSync` seam (git).
 * @param {Function} [deps.emitFn] — event-emitter seam.
 * @param {string} [deps.verbrauchDir] — override navigatorDir() for isolated tests.
 * @param {number} [deps.killGraceMs] — SIGTERM→SIGKILL grace (default 10 s).
 * @param {Record<string, string|undefined>} [deps.envSource] — environment the
 *   allowlist is drawn from (default `process.env`).
 * @param {string} [deps.ownerYaml] — another file for {@link hostAllowsAgy}, for tests.
 * @param {string} [deps.accountHome] — home directory of the account, for tests.
 * @returns {Promise<object>} result envelope; `ok` is false unless the child
 *   exited 0, did not time out, reported success where the channel requires it
 *   (agy: `result.status === "SUCCESS"` with a non-empty response; codex: a
 *   `turn.completed` event and a non-empty last agent message, even when
 *   commands ran after that message), and left a non-empty diff by default.
 *   Reports include `expect: 'report'`, return the answer in `resultText`
 *   and fail with `report-wrote-files` if any files changed.
 *   `cleanupFailed` lists scratch folders that could not be removed; the field
 *   is absent when none is left. It does not affect `ok`.
 *   `leftoverKilled` is true when the run left processes in its group, which were
 *   then ended. Absent when there was none. It does not affect `ok`.
 *   `lfsFiles` lists changed files that `diff` shows only as a git-lfs pointer:
 *   copy them out of the worktree like new files, do not apply their part of the
 *   diff. Absent when there is none.
 *   A run that could not be started (worktree, setup or spawn) is `start-failed`,
 *   a missing binary `channel-unavailable`; `error` says why. From the worktree
 *   on, a failure is a result, never an exception.
 */
export async function dispatchForeign(
  {
    channel,
    expect = 'diff',
    model,
    prompt,
    repoRoot,
    role,
    timeoutSec = DEFAULT_TIMEOUT_SEC,
    runId,
    worktreeRoot,
    allowCommands = AGY_DEFAULT_ALLOW_COMMANDS,
  },
  {
    spawnFn = nodeSpawn,
    agySandbox = { selfTest: agySandboxSelfTest, prefix: agySandboxPrefix },
    codexProbe = codexReadProbe,
    platform = process.platform,
    now = Date.now,
    execFn = execFileSync,
    emitFn = emitEvent,
    verbrauchDir,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    envSource,
    ownerYaml,
    accountHome,
  } = {}
) {
  // The ledger takes an absolute root only, so a relative one lost the event.
  if (typeof repoRoot === 'string' && repoRoot !== '' && !path.isAbsolute(repoRoot)) repoRoot = path.resolve(repoRoot);

  /** Refusal envelope + its telemetry record. `docs/events-schema.md` promises
   * the completion event is "emitted on refusals too", so a refused dispatch
   * must leave a ledger record rather than a silence — and it carries
   * `exit_code: null` + `changed_files: 0` PRESENT so "refused" stays
   * distinguishable from "attempted and measured". */
  // `channel` is a string from a parsed config value. Anything else (an array,
  // a String object, an object with toString) is refused rather than coerced,
  // so the checks below always see the value the table was keyed with. An
  // own-property lookup keeps `__proto__`/`constructor` from resolving.
  const spec =
    typeof channel === 'string' && Object.prototype.hasOwnProperty.call(FOREIGN_CHANNELS, channel)
      ? FOREIGN_CHANNELS[channel]
      : null;
  // What the ledger records: the channel string, or a marker for a value that
  // was never a string (it must not read as the channel it coerces to).
  const channelLabel = typeof channel === 'string' ? channel : '<non-string>';
  const isReport = expect === 'report';
  const reportFields = isReport ? { expect } : {};

  // `error` is for the caller only: it can name a path, which the event must not carry.
  const refuse = async (reason, error) => {
    try {
      await emitFn(
        'orchestrator.foreign_dispatch.completed',
        {
          ...sessionAttribution(repoRoot),
          channel: channelLabel,
          ...reportFields,
          sandbox: null,
          model,
          role,
          ok: false,
          reason,
          exit_code: null,
          timed_out: false,
          duration_s: 0,
          changed_files: 0,
        },
        { repoRoot }
      );
    } catch {
      /* telemetry must never fail a refusal */
    }
    return {
      ok: false,
      reason,
      ...(error ? { error } : {}),
      channel: channelLabel,
      ...reportFields,
      sandbox: null,
      role,
      model,
      exitCode: null,
      timedOut: false,
      durationSec: 0,
      toolCounts: {},
      diff: '',
      diffStat: '',
      changedFiles: [],
      modifiedFiles: [],
      newFiles: [],
      resultText: '',
      deniedActions: [],
      failedCommands: [],
      usage: null,
      worktreePath: null,
      logPath: null,
      killSignals: [],
      hookTampering: null,
    };
  };

  // Hard role lock FIRST — before any worktree, any spawn, any side effect.
  // No CLI enforces this; this adapter is the only gate.
  if (isNeverForeignRole(role)) return refuse('never-foreign-role');
  if (spec === FOREIGN_CHANNELS.agy && AGY_TEST_ROLES.includes(normalizeRole(role))) {
    return refuse('agy-test-role-unsupported');
  }
  if (expect !== 'diff' && !(isReport && spec === FOREIGN_CHANNELS.agy)) {
    return refuse('unsupported-expect');
  }

  // A channel this adapter cannot route is refused before any side effect —
  // never silently sent down another path.
  if (typeof channel === 'string' && Object.hasOwn(CLOSED_CHANNELS, channel)) return refuse(CLOSED_CHANNELS[channel]);
  if (!spec) return refuse('unknown-channel');
  // The repository chose the channel; only the owner of this account may agree to it.
  if (spec === FOREIGN_CHANNELS.agy && !hostAllowsAgy(ownerYaml)) {
    return refuse('agy-needs-host-consent', agyConsentHint(ownerYaml));
  }
  if (spec === FOREIGN_CHANNELS.agy && !isAccountHome((envSource ?? process.env).HOME, accountHome)) {
    return refuse('agy-home-moved', HOME_MOVED_HINT);
  }

  // A `*` rule is --dangerously-skip-permissions in another spelling, and a
  // `)` or quote could close the `command(…)` rule early.
  // Keyed on the resolved spec, not the raw value, so no spelling of the
  // channel reaches agy without this check.
  if (spec === FOREIGN_CHANNELS.agy && !isSafeAllowCommandList(allowCommands)) {
    return refuse('unsafe-allow-rule');
  }

  if (spec === FOREIGN_CHANNELS.codex && (typeof model !== 'string' || !SAFE_CODEX_MODEL.test(model))) {
    return refuse('unsafe-model-id');
  }

  // runId names a directory and a log file, so it is a path segment before it
  // is an identifier: `../../x` would place the worktree — and the `--force`
  // removal that follows it — anywhere the process can write.
  if (!isSafeRunId(runId)) return refuse('unsafe-run-id');
  if (typeof repoRoot !== 'string' || repoRoot === '') return refuse('unsafe-repo-root');
  // Any other value ends the run after 1 ms and reads as a model that was too slow.
  if (!(timeoutSec > 0 && timeoutSec <= MAX_TIMEOUT_SEC)) return refuse('unsafe-timeout');

  // A worktree INSIDE the repo is not a detached workspace: it lands in the
  // tree the coordinator commits from and is read by this repo's own worktree
  // scanners. Equality is rejected with containment — `git worktree add` onto
  // the repo root itself is the worst case of the same mistake.
  if (worktreeRoot) {
    // Real paths: an alias such as /tmp for /private/tmp hides that it is inside.
    let safe = false;
    try {
      const wtReal = canonical(path.resolve(String(worktreeRoot)));
      const rootReal = canonical(repoRoot);
      safe = wtReal !== rootReal && !isPathInside(wtReal, rootReal);
    } catch { /* NUL, line break or not resolvable */ }
    if (!safe) return refuse('unsafe-worktree-root');
  }

  const startedAt = now();
  // A FIXED `<tmpdir>/so-foreign/<runId>` is guessable and pre-creatable by any
  // other process on the host; mkdtemp's 0700 random parent is not.
  let parent;
  try {
    parent = worktreeRoot
      ? path.dirname(path.resolve(String(worktreeRoot)))
      : fs.mkdtempSync(path.join(os.tmpdir(), `${FOREIGN_TMP_PREFIX}-`));
    fs.mkdirSync(parent, { recursive: true });
  } catch (error) {
    return refuse('start-failed', error.message);
  }
  const wt = worktreeRoot ? path.resolve(String(worktreeRoot)) : path.join(parent, String(runId));
  let logPath = path.join(parent, `${runId}.log.jsonl`);

  // Snapshot the hooks git would run BEFORE handing the tree to a foreign
  // model — see the module header: the worktree shares them with the real repo.
  const hooksBefore = hooksFingerprint(repoRoot, execFn);

  const sandbox = channel === 'agy' ? 'sandbox-exec' : null;
  // codex confines itself, and a sandbox-exec around it would break that, so only
  // the measurement after it gets the profile (#2550).
  // CEILING (BV-004): on Linux and Windows a codex run is measured without a
  // write profile, by the git switches alone. REVISIT TRIGGER: a write profile
  // for Linux (bubblewrap), or a second channel that runs there.
  const measureConfined = sandbox !== null || platform === 'darwin';
  const childEnv = buildForeignEnv(envSource, spec.envAllowlist);
  const home = childEnv.HOME ?? os.homedir();
  // The measurement writes nothing there; it needs the folder whose `.gemini` stays closed.
  const measureHome = path.isAbsolute(home) ? home : os.homedir();
  const sandboxApi = { selfTest: agySandboxSelfTest, prefix: agySandboxPrefix, resolve: resolveOnPath, login: checkAgyLogin, ...agySandbox };
  // A refusal before the worktree leaves the mkdtemp parent empty; drop it.
  const refuseEarly = (why, error) => {
    if (!worktreeRoot) {
      try { fs.rmdirSync(parent); } catch { /* not empty or already gone */ }
    }
    return refuse(why, error);
  };
  let runTmp;
  let stateDir;
  let agyBin;
  let homeDir;
  let child;
  let gitDir;
  let gitFileBefore;
  let wtIdentityBefore;
  let startError;
  let ownWorktree = false; // this call created it, so this call may remove it
  let launched = false; // from here on it can hold work of the run
  const cleanupFailed = [];
  try {
    if (sandbox) {
      // Resolve agy before anything else: under sandbox-exec a missing agy is
      // an exit status, not ENOENT, and would read as a model failure.
      agyBin = sandboxApi.resolve(spec.bin, childEnv.PATH);
      if (!agyBin) return refuseEarly('channel-unavailable');
      const login = sandboxApi.login({ home });
      if (!login.ok) return refuseEarly('agy-login-file-unsafe', LOGIN_FILE_HINT);
      // agy renews its login shortly before it expires and stores it with
      // /usr/bin/security. The profile refuses that write, and macOS may answer
      // with a prompt that stays on the screen (#2592). The switch keeps agy to
      // its file. Only with such a file: a login that lives in the keychain
      // alone would not be found.
      // CEILING (BV-004): the switch is undocumented, measured with agy 1.6.3 in
      // LSO on 2026-12-26 (start and answer, not a renewal during the run).
      // REVISIT TRIGGER: a new agy version, or a keychain prompt during a run.
      if (login.present) childEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
      const dir = path.join(parent, `${runId}.tmp`);
      try {
        // A leftover of an earlier run at this path would block the move after
        // the run; refuse before spending quota.
        const state = path.join(parent, `${runId}.agy-state`);
        for (const left of [`${wt}.sealed`, state, `${state}.sealed`]) {
          if (fs.lstatSync(left, { throwIfNoEntry: false })) throw new Error('leftover of an earlier run');
        }
        fs.mkdirSync(dir, { mode: 0o700 });
        runTmp = dir;
        stateDir = state;
        createAgyState({ state, home });
      } catch {
        for (const made of [runTmp, stateDir]) if (made) removeScratch(made);
        runTmp = undefined;
        return refuseEarly('agy-sandbox-bad-path');
      }
      const probe = sandboxApi.selfTest({
        runTmp, home, outsidePath: path.join(parent, `${runId}.sandbox-probe`),
      });
      if (!probe.ok) {
        fs.rmSync(runTmp, { recursive: true, force: true });
        runTmp = undefined;
        removeScratch(stateDir);
        return refuseEarly(probe.reason);
      }
      childEnv.TMPDIR = runTmp;
    } else if (measureConfined) {
      // Before the run: without a working profile its result could not be measured.
      const dir = fs.mkdtempSync(path.join(parent, `${runId}.probe-`));
      const probe = sandboxApi.selfTest({ runTmp: dir, home: measureHome, outsidePath: `${dir}.outside` });
      if (!removeScratch(dir)) cleanupFailed.push(dir);
      if (!probe.ok) return refuseEarly(probe.reason);
    }

    // Detached, never branch-oriented: createWorktree()/enterWorktree() both
    // create or check out a BRANCH, which a throwaway foreign run must not do.
    const wtWasFree = !fs.existsSync(wt) || fs.readdirSync(wt).length === 0;
    try {
      execFn('git', ['-C', repoRoot, 'worktree', 'add', '--detach', wt, 'HEAD'], { encoding: 'utf8' });
      ownWorktree = true;
    } catch (error) {
      // A failing post-checkout hook leaves a complete worktree behind. One that
      // was there before may hold the work of another run and is not ours.
      ownWorktree = wtWasFree && fs.existsSync(wt);
      throw error;
    }
    // Taken while the tree is still ours (#2549): the foreign model can rewrite
    // `<wt>/.git` (a file inside the worktree), and the measurement below runs
    // git OUTSIDE any sandbox. A forged gitdir with `core.fsmonitor` would run
    // code as the operator, so the measurement pins this git dir and refuses
    // when the .git file changed.
    gitDir = gitText(['-C', wt, 'rev-parse', '--absolute-git-dir'], execFn).trim();
    gitFileBefore = readGitFile(wt);
    wtIdentityBefore = worktreeIdentity(wt);

    let permissionArgs;
    if (spec.isolateHome) {
      const hostHome = childEnv.HOME || os.homedir();
      if (!childEnv.CODEX_HOME) childEnv.CODEX_HOME = path.join(hostHome, '.codex');
      const dir = path.join(parent, `${runId}.home`);
      fs.mkdirSync(dir, { mode: 0o700 });
      homeDir = dir; // only now ours to remove
      childEnv.HOME = homeDir;
      permissionArgs = codexPermissionArgs({ gitDir, homeDir, pathEnv: childEnv.PATH, platform });
      // CEILING (BV-004): no probe on Windows. There Codex's source refuses every
      // command while no Windows sandbox is configured, and trying one can ask for
      // administrator rights. REVISIT TRIGGER: the first measured run on Windows.
      if (platform !== 'win32') {
        const pathProblem = codexPathProblem({ worktree: wt, gitDir, homeDir, pathEnv: childEnv.PATH, platform });
        let refusal = pathProblem && 'codex-path-unsupported';
        if (!refusal) {
          const scratch = fs.mkdtempSync(path.join(parent, `${runId}.probe-`));
          const probe = codexProbe({ permissionArgs, worktree: wt, scratch, env: childEnv, platform });
          removeScratch(scratch);
          if (!probe.ok) refusal = probe.reason;
        }
        if (refusal) {
          removeScratch(homeDir);
          removeForeignWorktree({ repoRoot, worktreePath: wt }, { execFn, allowAnyPath: true });
          return refuseEarly(refusal, pathProblem);
        }
      }
    }

    const args = spec.buildArgs({ model, prompt, timeoutSec, allowCommands, cwd: wt, permissionArgs });
    if (sandbox) {
      // --gemini_dir (#2589) is not in `agy --help` (agy 1.6.3). If it stops
      // working, the profile refuses the shared folder and the run fails.
      args.unshift(...sandboxApi.prefix({
        worktree: isReport ? runTmp : wt, runTmp, state: stateDir, readable: wt, home,
      }), agyBin, `--gemini_dir=${stateDir}`);
    }
    launched = true;
    child = await runChild(
      sandbox ? AGY_SANDBOX_EXEC : spec.bin,
      args,
      // NOT `{ ...process.env }`: an inherited environment hands every credential
      // the coordinator holds to a foreign model with shell access.
      {
        cwd: wt,
        detached: true,
        env: childEnv,
        ...(spec.stdio ? { stdio: [...spec.stdio] } : {}),
      },
      {
        spawnFn,
        timeoutMs: timeoutSec * 1000,
        killGraceMs,
        reapGroup: true,
        ...(spec.promptOnStdin ? { input: String(prompt) } : {}),
      }
    );
  } catch (error) {
    startError = error;
  } finally {
    if (runTmp && !removeScratch(runTmp)) cleanupFailed.push(runTmp);
    // Nothing ran, so there is no conversation to file.
    if (stateDir && (!launched || child?.started === false) && !removeScratch(stateDir)) cleanupFailed.push(stateDir);
  }
  if (startError) {
    if (homeDir && !removeScratch(homeDir)) cleanupFailed.push(homeDir);
    if (launched && stateDir) cleanupFailed.push(stateDir);
    if (ownWorktree && !launched) {
      const removed = removeForeignWorktree({ repoRoot, worktreePath: wt }, { execFn, allowAnyPath: true });
      if (!removed.ok) cleanupFailed.push(wt);
    }
    return {
      ...(await refuseEarly('start-failed', startError.message)),
      ...(launched ? { worktreePath: wt } : {}),
      ...(cleanupFailed.length > 0 ? { cleanupFailed } : {}),
    };
  }
  const { capture, captureTruncated, started, exitCode, signal, timerFired, killSignals, leftoverKilled, errorCode } = child;
  if (homeDir && !removeScratch(homeDir)) cleanupFailed.push(homeDir);

  // Keep the captured tail for review and report any truncation.
  // `wx` so a pre-planted symlink at the log path fails loudly instead of being
  // followed into whatever it points at.
  let logError;
  try {
    fs.writeFileSync(logPath, capture, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (err) {
    // A lost log must not fail the dispatch — but it must not be claimed
    // either, so the path is nulled rather than left pointing at nothing.
    logError = err && err.message ? err.message : String(err);
    logPath = null;
  }

  // A missing binary is NOT a model failure. Classified as `exit-nonzero` it
  // reads as "the foreign model could not do the task", which sends the
  // coordinator hunting the prompt instead of the channel — and leaves the
  // just-created worktree registered in the operator's REAL repo. The same holds
  // for every other start that failed, such as a prompt too long for argv (E2BIG).
  if (!started) {
    const reason = errorCode === 'ENOENT' ? 'channel-unavailable' : 'start-failed';
    removeForeignWorktree({ repoRoot, worktreePath: wt }, { execFn, allowAnyPath: true });
    const durationSec = Math.round(((now() - startedAt) / 1000) * 100) / 100;
    try {
      await emitFn(
        'orchestrator.foreign_dispatch.completed',
        {
          ...sessionAttribution(repoRoot),
          channel: channelLabel,
          ...reportFields,
          sandbox,
          model,
          role,
          ok: false,
          reason,
          exit_code: null,
          timed_out: false,
          duration_s: durationSec,
          changed_files: 0,
        },
        { repoRoot }
      );
    } catch {
      /* telemetry must never fail a dispatch */
    }
    return {
      ok: false,
      reason,
      ...(reason === 'start-failed' ? { error: capture.trim() } : {}),
      channel: channelLabel,
      ...reportFields,
      sandbox,
      role,
      model,
      exitCode: null,
      timedOut: false,
      durationSec,
      toolCounts: {},
      diff: '',
      diffStat: '',
      changedFiles: [],
      modifiedFiles: [],
      newFiles: [],
      resultText: '',
      deniedActions: [],
      failedCommands: [],
      usage: null,
      worktreePath: null,
      logPath,
      captureTruncated,
      ...(logError ? { logError } : {}),
      killSignals,
      hookTampering: null,
    };
  }

  const parsed = spec.parse(capture);
  const { toolCounts, resultText } = parsed;
  let conversationId = parsed.conversationId ?? null;
  if (stateDir) {
    const filed = fileAgyState({ state: stateDir, home, conversationId });
    conversationId = filed.conversationId;
    if (filed.left) cleanupFailed.push(filed.left);
  }
  const deniedActions = Array.isArray(parsed.deniedActions) ? parsed.deniedActions : [];
  const failedCommands = parsed.failedCommands ?? [];
  const timedOut =
    timerFired ||
    signal === 'SIGTERM' ||
    signal === 'SIGKILL' ||
    exitCode === 143 ||
    spec.printTimedOut(parsed);

  // Measure at the filesystem, never from the model's prose.
  //
  // `git diff` covers TRACKED files only — measured 2026-08-25, it is blind to
  // a file the model creates (`diff --name-only` printed nothing for a brand-new
  // file that `ls-files --others` listed). Since a foreign impl agent's output
  // is frequently a NEW file, a diff-only measurement would classify a
  // successful run as `empty-diff`. Untracked files are therefore enumerated
  // separately — without `git add`, which is an index write (PSA-007).
  // #2549: no git call on a tree whose .git file the run changed (see the
  // snapshot after `worktree add`); every call pins the git dir taken before
  // the run and switches off the config hooks a diff could reach.
  //
  // Move an agy worktree out of the path its write profile allows BEFORE any
  // check (#2549, review 478085). A process that survived the group kill in its
  // own session keeps the profile, and the profile is bound to the old path, so
  // from here on it can no longer create, replace or rename anything we read.
  // CEILING (BV-004): a file it already holds open, or hard-linked into agy's
  // state folder, stays writable to it, so a NEW file may still change after
  // the measurement; `.git` is replaced below.
  // REVISIT TRIGGER: a way to revoke a running process's sandbox write rights.
  // A codex worktree is not moved: its own sandbox, not this profile, held the
  // run. What a surviving process plants there can only start under the profile
  // on macOS (#2550).
  let measurementFailed = false;
  let outDir = wt;
  if (sandbox && wtIdentityBefore !== null) {
    try {
      fs.renameSync(wt, `${wt}.sealed`); // direct-rename:ok moves a folder (macOS only), no write
      outDir = `${wt}.sealed`;
    } catch {
      measurementFailed = true;
    }
  }
  // Folder identity first: through a swapped-in symlink even the .git read would land elsewhere.
  const sameFolder = worktreeIdentity(outDir) === wtIdentityBefore;
  const gitTampered = !sameFolder
    || !sameGitFile(gitFileBefore, readGitFile(outDir)) || (gitFileBefore !== null && !gitDir);
  if (outDir !== wt && sameFolder && gitDir && Buffer.isBuffer(gitFileBefore)) {
    try {
      relinkWorktree(outDir, gitDir, gitFileBefore);
    } catch {
      measurementFailed = true;
    }
  }
  const gitBase = gitDir
    ? ['--git-dir', gitDir, '--work-tree', outDir, '-c', 'core.fsmonitor=false']
    : ['-C', outDir, '-c', 'core.fsmonitor=false'];
  // Class fix (#2549, reviews 477951/477970, Lead b98): after an agy run, and on
  // macOS after a codex run (#2550), the measurement itself runs under the write
  // profile. Whatever the run
  // planted in the tree (hook, filter, fsmonitor, submodule config) may still
  // start, but it can write only into a scratch folder, not even into the
  // worktree: WORKTREE is the scratch folder here. The
  // switches above stay as a second layer. git tolerates the refused index
  // write (measured 2026-12-21). Elsewhere a codex measurement keeps only the
  // switches (see the ceiling at measureConfined).
  let canMeasure = !gitTampered && !measurementFailed;
  let measureTmp;
  let gitCall = ['git', ...gitBase];
  const measureOpts = {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: MEASUREMENT_TIMEOUT_MS, killSignal: 'SIGKILL',
    // Attributes from HEAD here too: a .gitattributes of the run could turn its
    // change into "Binary files differ". A variable, not the option used below.
    // CEILING (BV-004): git before 2.41 ignores it and would refuse the option.
    // REVISIT TRIGGER: 2.41 becomes the oldest git this plugin supports.
    env: { ...process.env, GIT_ATTR_SOURCE: 'HEAD' },
  };
  if (measureConfined && canMeasure) {
    try {
      measureTmp = fs.mkdtempSync(path.join(parent, `${runId}.measure-`));
      const wrap = sandboxApi.prefix({
        worktree: measureTmp, runTmp: measureTmp, readable: outDir, home: measureHome,
      });
      const gitBin = resolveOnPath('git', process.env.PATH) ?? 'git';
      // Attributes come from HEAD, not from a .gitattributes the run wrote: that
      // one could route files through a filter the profile then refuses.
      // Committed LFS attributes do apply, and git-lfs stores what it cleans even
      // for untouched files (review 478135), so its store goes to the scratch folder.
      // CEILING (BV-004): any other filter that writes elsewhere ends the run as
      // `measurement-failed`, and so does a git too old for `--attr-source`.
      // REVISIT TRIGGER: a target repo or host that needs one of them.
      gitCall = [
        AGY_SANDBOX_EXEC, ...wrap, gitBin, ...gitBase,
        '-c', `lfs.storage=${path.join(measureTmp, 'lfs')}`, '--attr-source=HEAD',
      ];
      measureOpts.env = { ...buildForeignEnv(process.env, MEASUREMENT_ENV_ALLOWLIST), TMPDIR: measureTmp };
    } catch {
      canMeasure = false;
      measurementFailed = true;
    }
  }
  // A failed call is NOT an empty answer (#2549, review 478085): read as '' it
  // hid every tracked change while a new file still made the run `ok`.
  const measure = (args) => {
    if (!canMeasure) return '';
    try {
      return String(execFn(gitCall[0], [...gitCall.slice(1), ...args], measureOpts));
    } catch {
      measurementFailed = true;
      return '';
    }
  };
  // Submodules too: a full diff runs git inside a submodule folder the model can write (review 477951).
  const noDrivers = ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'];
  const diffStat = measure(['diff', '--stat', ...noDrivers]).trim();
  const nameOnly = measure(['diff', '--name-only', ...noDrivers]);
  const diff = measure(['diff', ...noDrivers]);
  const untracked = measure([
    'ls-files',
    '--others',
    '--exclude-standard',
    ...MEASUREMENT_EXCLUDES.map((p) => `--exclude=${p}`),
  ]);
  if (measureTmp && !removeScratch(measureTmp)) cleanupFailed.push(measureTmp);
  const toLines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);
  const modifiedFiles = toLines(nameOnly);
  const newFiles = toLines(untracked);
  const lfsFiles = lfsPointerFiles(diff);
  const changedFiles = [...new Set([...modifiedFiles, ...newFiles])].sort();

  let reason;
  if (gitTampered) reason = 'worktree-git-tampered';
  // Before every other class: the change lists of such a run are incomplete.
  else if (measurementFailed) reason = 'measurement-failed';
  else if (timedOut) reason = 'timeout';
  else if (exitCode !== 0) reason = 'exit-nonzero';
  // A denied action ends an agy run early with exit 0 and status SUCCESS, so
  // whatever diff exists is the work done BEFORE the denial — an incomplete
  // run, not a finished one. The diff stays on the envelope for review.
  else if (deniedActions.length > 0) reason = 'actions-denied';
  // agy can also exit 0 without a SUCCESS result (no result event at all).
  // Exit 0 is then not a verdict; the stream's own status is.
  else if (spec.requireResultSuccess && parsed.status !== 'SUCCESS') reason = 'result-not-success';
  // A SUCCESS with an empty response is how agy ended its denied runs in every
  // probe; lead condition for #2420 (08.12.): it never counts as success, even
  // when the denial list itself is missing.
  else if (spec.requireResultSuccess && String(resultText).trim() === '') reason = 'empty-response';
  else if (isReport && changedFiles.length > 0) reason = 'report-wrote-files';
  else if (!isReport && changedFiles.length === 0) reason = 'empty-diff';
  const ok = reason === undefined;

  // The diff above covers the worktree only. This covers the one surface a
  // `--force` foreign model could reach OUTSIDE it that also executes later.
  const hooksAfter = hooksFingerprint(repoRoot, execFn);
  const hookTampering = hooksBefore && hooksAfter ? hooksBefore !== hooksAfter : null;

  const durationSec = Math.round(((now() - startedAt) / 1000) * 100) / 100;

  if (spec === FOREIGN_CHANNELS.agy && started) {
    appendAgyConsumption({
      verbrauchDir, envSource, role, model, reason, exitCode, signal, durationSec, parsed: { ...parsed, conversationId },
    });
  }

  // SubagentStop telemetry cannot fire for a Bash child (#1150 / D4 finding 5).
  try {
    await emitFn(
      'orchestrator.foreign_dispatch.completed',
      {
        ...sessionAttribution(repoRoot),
        channel: channelLabel,
        ...reportFields,
        sandbox,
        model,
        role,
        ok,
        // Present only when the dispatch failed, so absence means success —
        // and every failure class (refusal, channel, timeout, empty-diff) is
        // groupable in the ledger without string-matching a message.
        ...(reason ? { reason } : {}),
        exit_code: exitCode,
        timed_out: timedOut,
        duration_s: durationSec,
        changed_files: changedFiles.length,
        // A COUNT, present only when the CLI denied something (agy denies
        // every shell command in print mode) — the trial's signal for how
        // often a task needed a tool the channel withholds.
        ...(deniedActions.length > 0 ? { denied_actions: deniedActions.length } : {}),
        ...(failedCommands.length > 0 ? { failed_commands: failedCommands.length } : {}),
        ...(leftoverKilled ? { leftover_killed: true } : {}),
        // Token counters of the run (agy and codex, numbers only), so the
        // ledger attributes subscription usage to a session and role — the
        // daily totals of the quota tools cannot (#2420).
        ...(parsed.usage ? { usage: parsed.usage } : {}),
        ...(hookTampering === true ? { hook_tampering: true } : {}),
      },
      { repoRoot }
    );
  } catch {
    /* telemetry must never fail a dispatch */
  }

  return {
    ok,
    ...(reason ? { reason } : {}),
    channel: channelLabel,
    ...reportFields,
    sandbox,
    role,
    model,
    exitCode,
    timedOut,
    durationSec,
    toolCounts,
    diff,
    diffStat,
    changedFiles,
    modifiedFiles,
    newFiles,
    // Changed files the diff shows only as a git-lfs pointer; absent when none.
    ...(lfsFiles.length > 0 ? { lfsFiles } : {}),
    resultText,
    // agy only: the actions the CLI refused (e.g. `command`), else `[]`.
    // usage: the token counters agy and codex report, else `null`.
    deniedActions,
    // agy only: shell commands that never started, so nothing they were meant
    // to check was checked. Does not affect `ok`.
    failedCommands,
    usage: parsed.usage ?? null,
    // agy: the moved folder `<wt>.sealed`, not the path the run wrote to.
    worktreePath: outDir,
    logPath,
    captureTruncated,
    ...(logError ? { logError } : {}),
    // Scratch folders that could not be removed; absent when all are gone.
    ...(cleanupFailed.length > 0 ? { cleanupFailed } : {}),
    killSignals,
    // Present when the run left processes behind that were ended with it.
    ...(leftoverKilled ? { leftoverKilled } : {}),
    // true = the effective hooks directory changed across the dispatch;
    // false = it did not; null = NOT MEASURED (never read as "clean").
    hookTampering,
  };
}

/**
 * True when `p` is a path this module could plausibly have created: strictly
 * inside the OS temp root, under a first-level directory whose name starts with
 * {@link FOREIGN_TMP_PREFIX}.
 *
 * Accepts both parent shapes on purpose — the mkdtemp default
 * (`<tmpdir>/so-foreign-a1b2c3/<runId>`) and an explicitly-passed
 * `<tmpdir>/so-foreign/<runId>`.
 *
 * @param {unknown} p
 * @returns {boolean}
 */
export function isForeignWorktreePath(p) {
  if (typeof p !== 'string' || p === '' || p.includes(NUL_BYTE)) return false;
  const tmp = os.tmpdir();
  let resolved;
  try {
    resolved = path.resolve(p);
    if (!isPathInside(resolved, tmp)) return false;
  } catch {
    return false;
  }
  const [first] = path.relative(path.resolve(tmp), resolved).split(path.sep);
  return Boolean(first) && first.startsWith(FOREIGN_TMP_PREFIX);
}

/**
 * Remove a foreign worktree once its diff has been reviewed. Separate from
 * {@link dispatchForeign} on purpose: a failed run must stay on disk until the
 * caller has read it.
 *
 * `git worktree remove --force` DELETES the directory including uncommitted
 * work, so the path is checked before git is called, not after: this function's
 * argument travels through a result envelope and a coordinator prompt, and a
 * `worktreePath` that is not one of ours is a request to destroy something
 * nobody here created (PSA-003). A refusal makes NO git call at all.
 *
 * @param {{repoRoot: string, worktreePath: string}} args
 * @param {{execFn?: Function, allowAnyPath?: boolean}} [deps] — `allowAnyPath`
 *   is the INTERNAL escape used by {@link dispatchForeign} to clean up a
 *   worktree it just created at a caller-supplied `worktreeRoot`; that path was
 *   already validated against `repoRoot` there. Callers do not set it.
 * @returns {{ok: boolean, reason?: string, error?: string}}
 */
export function removeForeignWorktree(
  { repoRoot, worktreePath },
  { execFn = execFileSync, allowAnyPath = false } = {}
) {
  if (!allowAnyPath && !isForeignWorktreePath(worktreePath)) {
    return {
      ok: false,
      reason: 'unsafe-worktree-path',
      error: `refusing to force-remove a path outside <tmpdir>/${FOREIGN_TMP_PREFIX}*: ${worktreePath}`,
    };
  }
  // A run may swap the folder for a symlink (#2549, review 477970); a forced
  // remove must never follow it to wherever it points.
  if (fs.lstatSync(String(worktreePath), { throwIfNoEntry: false })?.isSymbolicLink()) {
    return { ok: false, reason: 'unsafe-worktree-symlink', error: `refusing to remove a symlinked worktree: ${worktreePath}` };
  }
  try {
    execFn('git', ['-C', repoRoot, 'worktree', 'remove', '--force', worktreePath], {
      encoding: 'utf8',
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}
