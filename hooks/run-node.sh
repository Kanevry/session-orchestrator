#!/bin/sh
# hooks/run-node.sh — resolve the Node.js binary robustly, then exec a plugin hook.
#
# Why this exists (GH Kanevry/session-orchestrator#53): the Claude Code harness
# executes hook commands via `/bin/sh -c` with the PATH of the harness process
# itself. That shell does NOT source ~/.zshrc / ~/.bashrc, so Node installed via
# Homebrew on Apple Silicon (/opt/homebrew/bin), nvm, volta, or asdf may be
# invisible to hooks even though `node` works fine in a normal terminal. A bare
# `node ...` command then fails with "node: command not found" on EVERY hook of
# EVERY tool call — loud, repetitive, and useless to the operator.
#
# Contract:
#   sh run-node.sh [--fail-closed | --require-node] <hook-script.mjs> [args...]
#   - Resolution order: $SO_NODE_BIN override > PATH > well-known install dirs
#     ($SO_NODE_SEARCH_DIRS, colon-separated, overrides the built-in list) > nvm.
#   - A relative SO_NODE_BIN, PATH entry, search-list entry or nvm directory is
#     skipped, never resolved against the cwd (the repo being worked on).
#   - Automatic lookup skips the working and project directories themselves
#     and any node_modules segment. It skips descendants of the project unless
#     the project is a filesystem root, the user's home or an ancestor of home.
#     An unexpanded `~` or `~/…` PATH entry is rewritten to HOME first and then
#     checked like any other entry.
#     CEILING (BV-004): with the project at HOME and the hook's cwd in a repo
#     below it, that repo's own bin/ on PATH is trusted, as before #2237. A
#     project at HOME does not shape PATH itself (settings come from the user,
#     direnv acts when the harness starts in the repo, which then is the
#     project). Revisit if a harness ever starts in HOME and enters repos.
#   - SO_NODE_BIN passes the same check and must name a runtime (#2525): node,
#     nodejs, node<digits…> or bun, each also with .exe. Project settings can set
#     it, and any program that ends with 0 would answer for a guard. A value that
#     does not qualify is skipped; only the missing-node diagnostics mention it.
#   - Found:   exec's node — stdin/stdout/stderr and exit code pass through
#              unchanged (PreToolUse exit-2 blocking still works).
#   - Found with --fail-closed: runs node as a child instead (#2430). Exit 0
#              and 2 pass through; any other status (Node exits 1 when the
#              hook module or one of its imports fails to load) prints a
#              diagnostic and exits 2, so the guard blocks as with no node.
#   - Missing with --fail-closed: prints a diagnostic every time and exits 2.
#   - --require-node: exits 2 like --fail-closed when no node is found, but
#              execs a found node, so its status passes through unchanged. For
#              launchers that are not guards and branch on the status
#              (scripts/mcp-server.sh). The hook manifest grammars accept only
#              --fail-closed, so a hook entry cannot carry it.
#   - Every branch exports SO_HOOK_HARNESS_PID=$PPID, the process that started
#              this shell: what node's own ppid is under exec. Readers that key
#              on the harness process use it, because under --fail-closed this
#              shell, not the harness, is node's parent.
#   - Every runtime gets the launcher's BUN_OPTIONS, see run_hook. The inherited
#              value moves to SO_INHERITED_BUN_OPTIONS (empty when unset; kept when
#              one launcher starts another, as cursor-hook-bridge.mjs does), which
#              projectCommandEnv (scripts/lib/process-group.mjs) gives back to
#              the project's own commands. NODE_OPTIONS is removed for every
#              runtime and moves to SO_INHERITED_NODE_OPTIONS the same way: it can
#              load a file into the hook (#2525).
#   - Missing otherwise: prints ONE warning per rate-limit window (marker file in
#              ${TMPDIR:-/tmp}, 6h TTL) and exits 0 so hooks degrade gracefully
#              instead of spamming a shell error on every tool call.

fail_closed=false
map_status=false
case "${1-}" in
  --fail-closed) fail_closed=true; map_status=true; shift ;;
  --require-node) fail_closed=true; shift ;;
esac

# The harness process, for readers that key on it (guard-source-loader's banner
# key). Set on every branch so an inherited value is never read stale.
SO_HOOK_HARNESS_PID=$PPID
export SO_HOOK_HARNESS_PID

# Start the resolved node with the hook arguments. Without --fail-closed (also
# with --require-node): exec, so status and signals are node's own. With --fail-closed (#2430): exec cannot
# remap a status, and Claude Code reads a PreToolUse exit 1 as a non-blocking
# error — a guard whose module does not load (half-updated checkout, renamed
# import, syntax error) would let every call through. So node runs as a
# foreground child (a background child would get /dev/null as stdin) and every
# status other than 0 (allow) and 2 (block) becomes a block with a diagnostic.
# None of the --fail-closed guards exits with another status on purpose: they
# fail open with 0 on their own errors.
# CEILING (BV-004): while node runs, this shell is the hook process. A harness
# that ends a timed-out hook by signalling only that PID leaves node running
# until its own stdin timeout. Revisit if a run shows a guard outliving its
# hook timeout.
#
# Bun reads .env and bunfig.toml from its cwd, for a hook the repo being worked
# on, and may install a missing package while it runs. Neither belongs in a
# hook. Flags on the command line are not enough: an inherited BUN_OPTIONS
# outranks them, and a hook's own `process.execPath` children start without them
# (both measured with Bun 1.5.0, 2026-12-19). So the variable is replaced.
# It is replaced for EVERY runtime: a file name does not tell whether a binary is
# Bun (a link called `runtime` or even `node` can be one), asking for the version
# costs a process per hook, and Node ignores the variable.
# CEILING (BV-004): native Windows is not measured (/dev/null). Revisit when Bun
# is used there.
run_hook() {
  inherited_bun_options=${BUN_OPTIONS-}
  BUN_OPTIONS='--no-env-file --no-install --config=/dev/null'
  if [ "$inherited_bun_options" != "$BUN_OPTIONS" ] || [ -z "${SO_INHERITED_BUN_OPTIONS+set}" ]; then
    SO_INHERITED_BUN_OPTIONS=$inherited_bun_options
  fi
  # Only a value that is really there replaces the one set aside: a launcher
  # started by a launcher sees no NODE_OPTIONS.
  if [ -n "${NODE_OPTIONS-}" ] || [ -z "${SO_INHERITED_NODE_OPTIONS+set}" ]; then
    SO_INHERITED_NODE_OPTIONS=${NODE_OPTIONS-}
  fi
  unset NODE_OPTIONS
  export SO_INHERITED_BUN_OPTIONS BUN_OPTIONS SO_INHERITED_NODE_OPTIONS
  if [ "$map_status" != true ]; then
    exec "$@"
  fi
  if "$@"; then hook_status=0; else hook_status=$?; fi
  case "$hook_status" in
    0 | 2) exit "$hook_status" ;;
  esac
  hook_name=${2-}
  hook_name=${hook_name##*/}
  echo "session-orchestrator: guard hook ${hook_name:-?} exited $hook_status instead of 0 or 2 (it failed to load or crashed), so the tool call is blocked. Node's error is printed above. Every session on this host that loads this plugin checkout is blocked the same way, and no hook profile switch applies before the module loads. Fix it from a terminal outside the session: finish updating the plugin checkout (an interrupted pull or a renamed module is the usual cause), or run the hook script with node to see the error." >&2 || :
  exit 2
}

# 1. Check every candidate before exec, including automatic fallback locations.
# Comparing ancestor directories by identity handles trailing separators,
# filesystem case rules and short names without mistaking a sibling with a
# common prefix for a descendant. Check the spelling and the physical directory
# so neither a link into the project nor a project-local link out is trusted.
working_dir=$PWD
absolute_dir() {
  case "$1" in
    /*) return 0 ;;
    [A-Za-z]:[\\/]* | \\\\*) [ "${OS:-}" = Windows_NT ] ;;
    *) return 1 ;;
  esac
}

project_dir=${CLAUDE_PROJECT_DIR:-}
absolute_dir "$project_dir" || project_dir=$working_dir

# A check that has to enter a directory needs a subshell, so that the hook gets
# its cwd, PWD and OLDPWD unchanged, and every subshell is a process per hook
# run. The checks in this shell (home_in_project, proven_location) therefore
# decide only what they can prove without entering a directory and leave
# everything else to the subshells broad_project and trusted_location. Windows
# (drive roots, short names) and a cwd without a name always take the subshells.
# Variables these checks set start with so_shim_: another name could be an
# exported variable of the caller, and the hook would see the new value.
so_shim_in_place=false
if [ "${OS:-}" != Windows_NT ]; then
  case "$working_dir" in /*) so_shim_in_place=true ;; esac
fi

at_or_below() {
  so_shim_ancestor=$1
  while :; do
    [ "$so_shim_ancestor" -ef "$2" ] && return 0
    case "$so_shim_ancestor" in
      /) return 1 ;;
      */*) so_shim_ancestor=${so_shim_ancestor%/*}; so_shim_ancestor=${so_shim_ancestor:-/} ;;
      *) return 1 ;;
    esac
  done
}

# 0: the project is a filesystem root, the home or above it. 1: it is not.
# 2: not known here. `..` walks up the physical directories, as the names in PWD
# do after `cd -P`; the first `/.` needs the same permission as that `cd`.
home_in_project() {
  [ "$so_shim_in_place" = true ] || return 2
  [ "$project_dir" -ef "$project_dir/.." ] && return 0
  absolute_dir "${HOME:-}" || return 1
  so_shim_up=$HOME/.
  while [ -d "$so_shim_up" ]; do
    [ "$so_shim_up" -ef "$project_dir" ] && return 0
    [ "$so_shim_up" -ef "$so_shim_up/.." ] && return 1
    so_shim_up=$so_shim_up/..
  done
  return 2
}

# Same rule as hookProgram: compare the physical home with the project once.
# PWD is a subtree boundary only when it supplied the project directory.
broad_project() (
  [ "$project_dir" -ef "$project_dir/.." ] && return 0
  home_dir=${HOME:-}
  if [ "${OS:-}" = Windows_NT ]; then
    home_dir=${USERPROFILE:-}
    CDPATH= cd -P "$project_dir" || return 1
    # Git Bash exposes drive roots as /c, /d, etc.
    case "$PWD" in /[A-Za-z]) [ "$PWD" -ef "${PWD#/}:/" ] && return 0 ;; esac
  fi
  absolute_dir "$home_dir" && CDPATH= cd -P "$home_dir" && at_or_below "$PWD" "$project_dir"
)
exclude_tree=true
# bash takes errexit from an inherited SHELLOPTS and would end this shell at a
# plain non-zero status, before the guard has blocked. So a status that may be
# non-zero is read behind `||` or `if`, here and in run_hook, and a message that
# cannot be written (stderr closed) does not keep the shell from `exit 2`.
so_shim_home=0
home_in_project || so_shim_home=$?
case "$so_shim_home" in
  0) exclude_tree=false ;;
  1) ;;
  *) if broad_project 2>/dev/null; then exclude_tree=false; fi ;;
esac

outside_project() {
  case "/$1/" in
    *[\\/][nN][oO][dD][eE]_[mM][oO][dD][uU][lL][eE][sS][\\/]*) return 1 ;;
  esac
  [ "$1" -ef "$working_dir" ] && return 1
  if [ "$exclude_tree" = true ]; then
    ! at_or_below "$1" "$project_dir"
  else
    ! [ "$1" -ef "$project_dir" ]
  fi
}

trusted_program() {
  # Keep missing PATH candidates in this shell; only an actual executable
  # can need a subshell in which to change directories.
  [ -f "$1" ] && [ -x "$1" ] || return 1
  so_shim_candidate=$1
  # Links already followed are proven, so the subshell goes on from the last one.
  proven_location || trusted_location "$so_shim_candidate"
}

# True when the spelled path is the physical one, except for the case of ASCII
# letters: no component is a link, and the parent of each is the one spelled
# before it (that also excludes `..` and paths by inode such as /.vol). Then the
# checks on the spelling are the checks on the physical directory. Listed
# characters only; a path with any other one goes to the subshell.
physical_dir() {
  case "$1" in
    [!/]* | *[!/ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._+@\ -]*) return 1 ;;
  esac
  so_shim_dir=$1
  while [ -n "$so_shim_dir" ]; do
    so_shim_up=${so_shim_dir%/*}
    [ ! -L "$so_shim_dir" ] && [ "$so_shim_dir/.." -ef "${so_shim_up:-/}" ] || return 1
    so_shim_dir=$so_shim_up
  done
}

# trusted_location without a subshell. It only accepts: a failure means "not
# proven here", never "rejected".
proven_location() {
  [ "$so_shim_in_place" = true ] || return 1
  while :; do
    so_shim_parent=${so_shim_candidate%/*}
    [ -n "$so_shim_parent" ] && physical_dir "$so_shim_parent" && outside_project "$so_shim_parent" || return 1
    [ -L "$so_shim_candidate" ] || return 0
    # One process: `exec` replaces the substitution's shell. PATH is the system
    # one, since the inherited PATH is untrusted. The value is printed twice
    # because the substitution drops trailing newlines: only a value without any
    # newline gives two equal lines.
    so_shim_target=$(PATH=/usr/bin:/bin:/usr/sbin:/sbin; exec readlink "$so_shim_candidate" "$so_shim_candidate" 2>/dev/null) || return 1
    so_shim_link=${so_shim_target%%'
'*}
    [ -n "$so_shim_link" ] && [ "$so_shim_target" = "$so_shim_link
$so_shim_link" ] || return 1
    case "$so_shim_link" in
      /*) so_shim_candidate=$so_shim_link ;;
      *)
        # The parent is physical, so a leading `..` is its spelled parent. The
        # next round checks the folder this leads to.
        while :; do
          case "$so_shim_link" in
            ../*) so_shim_link=${so_shim_link#../}; so_shim_parent=${so_shim_parent%/*} ;;
            *) break ;;
          esac
        done
        so_shim_candidate=$so_shim_parent/$so_shim_link
        ;;
    esac
  done
}

trusted_location() (
  candidate=$1
  absolute_dir "$candidate" || return 1
  while :; do
    parent=${candidate%/*}
    parent=${parent:-/}
    outside_project "$parent" || return 1
    CDPATH= cd -P "$parent" 2>/dev/null || return 1
    if [ "$PWD" != "$parent" ]; then
      outside_project "$PWD" || return 1
    fi
    [ -L "$candidate" ] || return 0
    # PATH itself is untrusted. Use the system lookup for readlink, including
    # on hosts whose realpath utility lacks support for resolving files.
    # The sentinel preserves any trailing newlines in the link value.
    target=$(command -p readlink "$candidate" && printf '.') || return 1
    target=${target%'
.'}
    case "$target" in
      /*) candidate=$target ;;
      *) candidate=$PWD/$target ;;
    esac
  done
)

# Parse literal colon-delimited entries, preserving spaces and glob characters.
lookup_program() {
  rest=$1:
  while [ -n "$rest" ]; do
    dir=${rest%%:*}
    rest=${rest#*:}
    # An unexpanded `~` or `~/…` entry (fnm, mise, nodenv) means the home folder:
    # rewrite it to an absolute HOME path, as 5.21.x promised. `~user/…` is never
    # resolved. A colon in HOME would split the result into further, possibly
    # relative, entries: then the entry is dropped like any other relative one.
    # The rewritten entry then passes the same trust checks as any other.
    case "${HOME-}" in
      *:*) ;;
      /*)
        case "$dir" in
          \~) dir="$HOME" ;;
          \~/*) dir="$HOME/${dir#\~/}" ;;
        esac
        ;;
    esac
    case "$dir" in
      /*)
        program=$dir/$2
        if trusted_program "$program"; then return 0; fi
        ;;
    esac
  done
  return 1
}

# 2. The operator override wins over the lookup, if it is an absolute path to a
#    runtime outside the project. A relative value would resolve against the
#    hook's cwd, the repo being worked on. A drive-letter form (`C:/…`) counts
#    only on Windows (`OS=Windows_NT`, inherited by Git Bash): on macOS and Linux
#    it is a relative path. A backslash form is never taken, because a value
#    without `/` would make `exec` search PATH.
#    The names are a closed list and not a prefix: system tools such as bunzip2
#    share the prefix and can end with 0 without reading the hook.
# CEILING (BV-004): the name is not proof of a runtime, and a runtime under
# another name (bun-profile) is skipped. Revisit if one is needed.
so_node_bin_ok=false
so_node_name=${SO_NODE_BIN-}
so_node_name=${so_node_name##*/}
case "${so_node_name%.exe}" in
  node | nodejs | node[0-9]* | bun)
    case "${SO_NODE_BIN-}" in
      /*) so_node_bin_ok=true ;;
      [A-Za-z]:/*) [ "${OS:-}" = Windows_NT ] && so_node_bin_ok=true ;;
    esac
    ;;
esac
if [ "$so_node_bin_ok" = true ] && trusted_program "${SO_NODE_BIN-}"; then
  run_hook "${SO_NODE_BIN-}" "$@"
fi

if lookup_program "${PATH-}" node; then
  run_hook "$program" "$@"
fi

# 3. Well-known install locations (Homebrew arm64/intel, system, volta, asdf).
search_dirs="${SO_NODE_SEARCH_DIRS:-/opt/homebrew/bin:/usr/local/bin:/usr/bin:${VOLTA_HOME:-${HOME:-}/.volta}/bin:${HOME:-}/.asdf/shims:${HOME:-}/.local/bin}"
if lookup_program "$search_dirs" node; then
  run_hook "$program" "$@"
fi

# Windows paths are checked separately to preserve spaces and drive-letter colons.
# An explicit search list disables these built-in locations (#1900).
if [ "${SO_NODE_SEARCH_DIRS+x}" != x ]; then
  for dir in "${ProgramFiles:+$ProgramFiles/nodejs}" \
    "${PROGRAMFILES:+$PROGRAMFILES/nodejs}" \
    "${LOCALAPPDATA:+$LOCALAPPDATA/Volta/bin}" "${NVM_SYMLINK:-}"; do
    if [ -n "$dir" ] && trusted_program "$dir/node"; then
      run_hook "$dir/node" "$@"
    fi
  done
fi

# 4. nvm keeps versioned dirs; glob order is lexical for this last resort.
# bash takes failglob from an inherited BASHOPTS (4.1 and later, also as sh). A
# glob without a match is then an error, which together with errexit ends this
# shell with 1. So the glob is tried in a subshell behind `if` first. `shopt`
# is no way out: dash would look it up on the untrusted PATH.
so_shim_nvm=${NVM_DIR:-${HOME:-}/.nvm}/versions/node
if (: "$so_shim_nvm"/*/bin/node) 2>/dev/null; then
  for cand in "$so_shim_nvm"/*/bin/node; do
    if trusted_program "$cand"; then
      run_hook "$cand" "$@"
    fi
  done
fi

# Diagnose relative PATH entries too, without ever invoking their node.
if command -v node >/dev/null 2>&1; then
  diagnostic="Node candidates on the hook PATH were rejected by the path rules (relative, working directory, project or node_modules)."
else
  diagnostic="'node' not found on the hook PATH."
fi
if [ -n "${SO_NODE_BIN-}" ]; then
  diagnostic="$diagnostic SO_NODE_BIN is set but was skipped: it must be the absolute path of an executable named node, nodejs, node<version> or bun, outside the project and node_modules."
fi

if [ "$fail_closed" = true ]; then
  echo "session-orchestrator: $diagnostic The tool call is blocked. Fix: install Node.js 24+, expose it on the harness PATH as an absolute directory (relative PATH entries are never searched), or set SO_NODE_BIN=/abs/path/to/node." >&2 || :
  exit 2
fi

# 5. Not found anywhere: degrade gracefully. Warn at most once per 6 hours so
#    the operator gets ONE actionable diagnostic instead of per-tool-call spam.
#    Deliberately dependency-free: a PATH broken enough to lose `node` may also
#    lack `touch`/`find`/`id`, so the marker is written via shell redirection
#    and `find` only upgrades the check to a 6h TTL when it happens to exist.
marker="${TMPDIR:-/tmp}/session-orchestrator-node-missing-${USER:-uid}"
if [ -f "$marker" ]; then
  # The warning path uses the same trust boundary as the Node lookup.
  if lookup_program "${PATH-}" find; then
    expired=$("$program" "$marker" -mmin +360 2>/dev/null || true)
  else
    expired=""
  fi
else
  expired="yes"
fi
if [ -n "$expired" ]; then
  : > "$marker" 2>/dev/null || true
  {
    echo "session-orchestrator: $diagnostic Plugin hooks are skipped."
    echo "  Fix: install Node.js 24+, expose it on the harness PATH as an absolute directory"
    echo "  (relative PATH entries are never searched), or set SO_NODE_BIN=/abs/path/to/node."
    echo "  (Hook shells do not source ~/.zshrc — Homebrew/nvm/volta installs can be invisible here."
    echo "   Rate-limited to once per 6h. See docs/USER-GUIDE.md § Node is missing from the hook PATH.)"
  } >&2
fi
exit 0
