#!/usr/bin/env bash
# Interactive setup wizard template (bash 3.2 and Linux compatible).
# Run this script in your own terminal; never pass secrets through an agent chat.
# Keep the library above the STAGES marker unchanged. Edit only run_wizard below.

set -euo pipefail
set +x   # a trace would print the values

# ──────────────────────────────────────────────────────────────────────────
# Wizard library
# ──────────────────────────────────────────────────────────────────────────

if [[ -t 1 ]] && command -v tput >/dev/null 2>&1; then
  BOLD=$(tput bold 2>/dev/null || :)
  DIM=$(tput dim 2>/dev/null || :)
  RESET=$(tput sgr0 2>/dev/null || :)
  BLUE=$(tput setaf 4 2>/dev/null || :)
  GREEN=$(tput setaf 2 2>/dev/null || :)
  YELLOW=$(tput setaf 3 2>/dev/null || :)
else
  BOLD=""; DIM=""; RESET=""; BLUE=""; GREEN=""; YELLOW=""
fi

TOTAL_STAGES=0
_STAGE_INDEX=0
ENV_FILE="${ENV_FILE:-.env.local}"
GITLAB_HOST="${GITLAB_HOST:-}"
GITLAB_PROJECT="${GITLAB_PROJECT:-}"
GITHUB_HOST="${GITHUB_HOST:-}"
GITHUB_REPO="${GITHUB_REPO:-}"

_TMP_FILE=""
_TTY_STATE=""
if [[ -t 0 ]]; then _TTY_STATE=$(stty -g); fi
_CAPTURED_KEYS=()
WRITTEN_ENV=()
SET_GITLAB=()
SET_GITHUB=()
SKIPPED=()

_die() { printf 'Error: %s\n' "$1" >&2; exit 1; }

# Ctrl-C during hidden input would leave the terminal without echo (bash 3.2).
_restore_tty() { [[ -z "$_TTY_STATE" ]] || stty "$_TTY_STATE" 2>/dev/null || :; }

_cleanup() {
  _restore_tty
  if [[ -n "$_TMP_FILE" && -e "$_TMP_FILE" ]]; then
    rm -f -- "$_TMP_FILE"
  fi
  local k
  for k in ${_CAPTURED_KEYS[@]+"${_CAPTURED_KEYS[@]}"}; do
    unset "$k" || :
  done
}
trap _cleanup EXIT
trap 'printf "\n"; exit 130' INT
trap 'exit 143' TERM

_check_key() {
  local key="$1"
  # Upper case keeps the name apart from this script's own local variables.
  if [[ ! "$key" =~ ^[A-Z][A-Z0-9_]*$ ]]; then
    _die "use upper case letters, digits and _ for the name: $key"
  fi
  case "$key" in
    PATH|HOME|SHELL|IFS|ENV|TMPDIR|PWD|BASH*|LD_*|DYLD_*|ENV_FILE|TOTAL_STAGES|GITLAB_HOST|GITLAB_PROJECT|GITHUB_HOST|GITHUB_REPO|WRITTEN_ENV|SET_GITLAB|SET_GITHUB|SKIPPED|BOLD|DIM|RESET|BLUE|GREEN|YELLOW|RANDOM|SECONDS|LINENO|UID|EUID|PPID|OPTIND|REPLY|TERM)
      _die "$key is used by the shell or by this script. Choose another name." ;;
  esac
}

_clear() {
  [[ -t 1 ]] || return 0
  if command -v tput >/dev/null 2>&1 && tput clear 2>/dev/null; then
    return 0
  fi
  printf '\033[2J\033[3J\033[H'
}

banner() {
  _clear
  printf '\n%s%s  %s%s\n' "$BOLD" "$BLUE" "$1" "$RESET"
  printf '%s  %s stage(s) · values are read hidden and never printed%s\n\n' "$DIM" "$TOTAL_STAGES" "$RESET"
  pause "Press Enter to start (Ctrl-C to stop)"
}

stage() {
  _clear
  _STAGE_INDEX=$((_STAGE_INDEX + 1))
  printf '\n%s%s▸ Stage %s/%s · %s%s\n' "$BOLD" "$BLUE" "$_STAGE_INDEX" "$TOTAL_STAGES" "$1" "$RESET"
}

say()  { printf '  %s\n' "$1"; }
step() { printf '  %s•%s %s\n' "$BLUE" "$RESET" "$1"; }
note() { printf '  %s%s%s\n' "$DIM" "$1" "$RESET"; }
warn() { printf '  %s! %s%s\n' "$YELLOW" "$1" "$RESET"; }

open_url() {
  local url="$1"
  printf '  %s→%s %s\n' "$GREEN" "$RESET" "$url"
  {
    if   command -v wslview      >/dev/null 2>&1; then wslview "$url"
    elif command -v explorer.exe >/dev/null 2>&1; then explorer.exe "$url"
    elif command -v xdg-open     >/dev/null 2>&1; then xdg-open "$url"
    elif command -v open         >/dev/null 2>&1; then open "$url"
    else false
    fi
  } >/dev/null 2>&1 || warn "Open this URL manually in your browser: $url"
}

pause() {
  printf '  %s%s%s ' "$DIM" "${1:-Press Enter to continue}" "$RESET"
  read -r _ || :
}

confirm() {
  local reply=""
  printf '  %s? %s [y/N]%s ' "$YELLOW" "$1" "$RESET"
  read -r reply || :
  [[ "$reply" =~ ^[Yy]$ ]]
}

# manual_step URL "Instruction": purchases, domains, accounts, and publishing
# are always performed by the person. The script only shows where and waits.
manual_step() {
  local url="$1" instruction="$2"
  open_url "$url"
  step "$instruction"
  pause "Press Enter once done"
}

# check_env_file stops unless ENV_FILE and the copy made while writing it stay
# out of git. The copy holds the value and survives a hard stop.
check_env_file() {
  local base="${ENV_FILE##*/}"
  base="${base%.local}"
  command -v git >/dev/null 2>&1 || _die "git is required to check that $ENV_FILE is git-ignored."
  git rev-parse --is-inside-work-tree >/dev/null 2>&1 || _die "run this script inside the git repository."
  [[ ! -L "$ENV_FILE" ]] || _die "$ENV_FILE is a link. Run this script in the folder that holds the real file."
  if git ls-files --error-unmatch -- "$ENV_FILE" >/dev/null 2>&1; then
    _die "$ENV_FILE is tracked by git. Remove it from git before writing values."
  fi
  git check-ignore -q -- "$ENV_FILE" || _die "$ENV_FILE is not git-ignored. Add it to .gitignore and start again."
  _TMP_NAME="$(dirname -- "$ENV_FILE")/${base}.$$-${RANDOM}.local"
  git check-ignore -q -- "$_TMP_NAME" || _die "a copy made while writing is not git-ignored. Add ${base}.*.local to .gitignore and start again."
}

# _read_hidden reads one entry into the caller's _input. The caller has switched
# the terminal to silent input without line editing. Returns 1 when the
# terminal is gone, 2 when more than one line arrived.
# Not line by line: macOS cuts a terminal line at 1024 characters, and the other
# lines of a pasted key would answer the next question or reach the shell.
_read_hidden() {
  local _raw="" _chunk="" _nl=$'\n'
  while :; do
    _chunk=$(dd bs=4096 count=1 2>/dev/null; printf x)
    _chunk="${_chunk%x}"
    if [[ -z "$_chunk" ]]; then
      _restore_tty
      [[ "$_raw" == *"$_nl"* ]] || return 1
      break
    fi
    _raw="${_raw}${_chunk}"
    # After Enter: wait until nothing has arrived for half a second.
    if [[ "$_raw" == *"$_nl"* ]]; then stty min 0 time 5; fi
  done
  _input="${_raw%%"$_nl"*}"
  _raw="${_raw#*"$_nl"}"
  [[ -z "${_raw//$_nl/}" ]] || return 2
}

# ask_secret KEY "Prompt" reads a hidden value into $KEY without ever printing,
# logging, or passing the value as an argument. Reports only "<KEY>: set".
ask_secret() {
  local key="$1" prompt="$2" _input="" rc=0
  _check_key "$key"
  [[ -n "$_TTY_STATE" ]] || _die "start this script in your own terminal. It does not read values from a pipe."
  while :; do
    # Before the question: whoever pastes at once must not see or lose anything.
    stty -echo -icanon min 1 time 0
    printf '  %s%s%s ' "$BOLD" "$prompt" "$RESET"
    rc=0
    _read_hidden || rc=$?
    printf '\n'
    [[ "$rc" -ne 1 ]] || return 1
    if [[ "$rc" -eq 2 ]]; then
      warn "That was more than one line, so nothing was stored. Copy one line, or press Ctrl-C and add $key by hand."
    elif [[ -z "$_input" ]]; then
      warn "No input entered; try again or press Ctrl-C to stop."
    elif [[ "$_input" == *[[:cntrl:]]* ]]; then
      warn "The input held a control key such as Backspace. Paste the value again."
    else
      break
    fi
  done
  unset "$key"   # an exported variable would hand the value to every child process
  printf -v "$key" '%s' "$_input"
  unset _input
  _CAPTURED_KEYS+=("$key")
  printf '  %s%s: set%s\n' "$GREEN" "$key" "$RESET"
}

# write_env KEY writes KEY='value' to ENV_FILE (mode 600) through a temp file
# in the same folder. Asks before replacing an existing line.
write_env() {
  local key="$1" tmp="" rc=0 q="'"
  _check_key "$key"
  check_env_file
  # Node and dotenv know no escape inside single quotes, a shell expands double ones.
  if [[ "${!key}" == *"'"* ]]; then
    q='"'
    case "${!key}" in
      *'"'*|*'$'*|*'`'*|*'\'*|*'!'*)
        SKIPPED+=("$key in $ENV_FILE")
        warn "skipped $key in $ENV_FILE: its quotes would be read differently by different tools. Add it by hand."
        return 0 ;;
    esac
  fi

  if [[ -f "$ENV_FILE" ]] && grep -qE "^(export[[:space:]]+)?${key}=" "$ENV_FILE"; then
    if ! confirm "$key already exists in $ENV_FILE. Replace it?"; then
      note "kept existing $key in $ENV_FILE"
      return 0
    fi
  fi

  tmp="$_TMP_NAME"
  (umask 077; set -C; : > "$tmp") || _die "could not create $tmp."
  _TMP_FILE="$tmp"

  if [[ -f "$ENV_FILE" ]]; then
    grep -vE "^(export[[:space:]]+)?${key}=" "$ENV_FILE" > "$tmp" || rc=$?
    if [[ "$rc" -gt 1 ]]; then
      _die "failed to read $ENV_FILE."
    fi
  fi

  printf '%s=%s%s%s\n' "$key" "$q" "${!key}" "$q" >> "$tmp"
  mv -f -- "$tmp" "$ENV_FILE"
  _TMP_FILE=""

  WRITTEN_ENV+=("$key")
  printf '  %s%s: set (%s)%s\n' "$GREEN" "$key" "$ENV_FILE" "$RESET"
}

# set_gitlab_var KEY [unprotected] stores $KEY as a masked variable, by default
# also protected. It never stores a value unmasked: GitLab refuses, it stops.
# --raw: GitLab would otherwise expand a $ inside the value.
set_gitlab_var() {
  local key="$1" protect=true verb=set spec="" err=""
  if [[ "${2:-}" == "unprotected" ]]; then protect=false; fi
  _check_key "$key"
  if [[ -z "$GITLAB_HOST" || -z "$GITLAB_PROJECT" ]]; then
    SKIPPED+=("GitLab variable $key (set GITLAB_HOST and GITLAB_PROJECT)")
    warn "skipped GitLab variable $key: GITLAB_HOST and GITLAB_PROJECT must be set"
    return 0
  fi
  # A full URL: glab reads HOST/GROUP/PROJECT as a group path on the default host.
  spec="https://${GITLAB_HOST}/${GITLAB_PROJECT}"
  if ! command -v glab >/dev/null 2>&1 || ! glab auth status --hostname "$GITLAB_HOST" >/dev/null 2>&1; then
    SKIPPED+=("GitLab variable $key (-R $spec)")
    warn "skipped GitLab variable $key: glab is missing or not authenticated for $GITLAB_HOST"
    return 0
  fi

  # "set" only creates. err is read for its reason and never printed.
  if err=$(glab variable get "$key" -R "$spec" 2>&1 >/dev/null); then
    if ! confirm "$key already exists in GitLab. Replace it?"; then
      note "kept existing $key in GitLab"
      return 0
    fi
    verb=update
  elif [[ "$err" != *404* ]]; then
    SKIPPED+=("GitLab variable $key (-R $spec)")
    warn "skipped GitLab variable $key: could not check whether it exists. Look at your access to $spec."
    return 0
  fi

  if err=$(printf '%s' "${!key}" | glab variable "$verb" "$key" -R "$spec" --raw --masked --protected="$protect" 2>&1 >/dev/null); then
    SET_GITLAB+=("$key")
    printf '  %s%s: set (GitLab %s, masked)%s\n' "$GREEN" "$key" "$spec" "$RESET"
    return 0
  fi
  if [[ "$err" == *400* || "$err" == *invalid* ]]; then
    _die "GitLab did not accept $key as a masked variable, so it was not stored there. A masked value has at least 8 characters, one line and no spaces. Create a key that fits and start again."
  fi

  SKIPPED+=("GitLab variable $key (-R $spec)")
  warn "skipped GitLab variable $key: add it by hand under Settings > CI/CD > Variables, masked"
}

# set_github_secret KEY pipes $KEY on stdin to gh secret set.
# Requires explicit GITHUB_HOST and GITHUB_REPO.
set_github_secret() {
  local key="$1" spec="" names=""
  _check_key "$key"
  if [[ -z "$GITHUB_HOST" || -z "$GITHUB_REPO" ]]; then
    SKIPPED+=("GitHub secret $key (set GITHUB_HOST and GITHUB_REPO)")
    warn "skipped GitHub secret $key: GITHUB_HOST and GITHUB_REPO must be set"
    return 0
  fi
  spec="${GITHUB_HOST}/${GITHUB_REPO}"
  if ! command -v gh >/dev/null 2>&1 || ! gh auth status --hostname "$GITHUB_HOST" >/dev/null 2>&1; then
    SKIPPED+=("GitHub secret $key (-R $spec)")
    warn "skipped GitHub secret $key: gh is missing or not authenticated for $GITHUB_HOST"
    return 0
  fi
  # gh replaces an existing secret without a word, so look first. The list holds names only.
  if ! names=$(gh secret list -R "$spec" --json name --jq '.[].name' 2>/dev/null); then
    SKIPPED+=("GitHub secret $key (-R $spec)")
    warn "skipped GitHub secret $key: could not check whether it exists. Look at your access to $spec."
    return 0
  fi
  if grep -qixF -- "$key" <<< "$names" && ! confirm "$key already exists in GitHub. Replace it?"; then
    note "kept existing $key in GitHub"
    return 0
  fi
  if printf '%s' "${!key}" | gh secret set "$key" -R "$spec" >/dev/null 2>&1; then
    SET_GITHUB+=("$key")
    printf '  %s%s: set (GitHub %s)%s\n' "$GREEN" "$key" "$spec" "$RESET"
    return 0
  fi
  SKIPPED+=("GitHub secret $key (-R $spec)")
  warn "skipped GitHub secret $key: set it manually in repository secrets"
}

finish() {
  _clear
  printf '\n%s%s  Setup complete%s\n' "$BOLD" "$GREEN" "$RESET"
  local k
  for k in ${WRITTEN_ENV[@]+"${WRITTEN_ENV[@]}"}; do
    note "  $k: set ($ENV_FILE)"
  done
  for k in ${SET_GITLAB[@]+"${SET_GITLAB[@]}"}; do
    note "  $k: set (GitLab)"
  done
  for k in ${SET_GITHUB[@]+"${SET_GITHUB[@]}"}; do
    note "  $k: set (GitHub)"
  done
  if [[ -n "${SKIPPED[*]:-}" ]]; then
    printf '\n'
    warn "Remaining manual items:"
    for k in ${SKIPPED[@]+"${SKIPPED[@]}"}; do
      note "  - $k"
    done
  fi
  printf '\n'
}

# ──────────────────────────────────────────────────────────────────────────
# STAGES: edit only this function. Set TOTAL_STAGES and explicit hosts/repos.
# ──────────────────────────────────────────────────────────────────────────

run_wizard() {
  TOTAL_STAGES=2
  GITLAB_HOST="gitlab.example.com"
  GITLAB_PROJECT="group/project"
  # GITHUB_HOST="github.com"
  # GITHUB_REPO="owner/repo"

  check_env_file
  banner "Project manual setup"

  stage "Domain and provider account"
  manual_step "https://example.com/register" "Register the domain or create the provider account yourself."

  stage "API key"
  open_url "https://example.com/settings/keys"
  step "Create a key in the dashboard and copy it."
  ask_secret API_KEY "Paste API_KEY (input hidden):"
  write_env API_KEY
  set_gitlab_var API_KEY
  # set_github_secret API_KEY

  finish
}

run_wizard "$@"; exit
