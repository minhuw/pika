#!/usr/bin/env bash
# Universal local-1Password / CI-environment runner for Pika scripts.
#
# Resolves missing scoped secret references from `.env.op` via `op run` locally,
# while strictly bypassing 1Password in CI or when credentials are already set.
set -euo pipefail

_ws_script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_ws_repo_root="$(cd "$_ws_script_dir/.." && pwd)"

_ws_scope="all"
_ws_env_file_arg=""
_ws_no_op=0
_ws_require_op=0
_ws_dry_run=0
_ws_op_bin="${OP_BIN:-op}"
_ws_cmd=()

_ws_usage() {
  cat <<'EOF'
Usage: scripts/with-secrets.sh [options] -- <command> [args...]

Runs <command> with missing secrets resolved from a local 1Password `.env.op`
reference file via `op run --env-file`, while bypassing 1Password automatically
in CI or whenever matching environment variables are already set.

Options:
  --scope <scope>    Filter keys from env file: all | cloudflare | macos (default: all)
                     - cloudflare: CLOUDFLARE_*, R2_*, AWS_*, TF_*, PIKA_*
                     - macos:      APPLE_*, CSC_*, MACOS_*
                     - all:        all entries
  --env-file <path>  Path to 1Password env reference file (default: $PIKA_OP_ENV_FILE or .env.op)
  --no-op            Bypass 1Password and exec <command> directly with current env vars
  --require-op       Fail if the env reference file does not exist (when not bypassed)
  --dry-run          Print planned action and keys to resolve without invoking `op` or <command>
  -h, --help         Show this help text

Environment:
  CI, GITHUB_ACTIONS   When true/1, bypasses 1Password completely and execs <command>
  PIKA_NO_OP           When 1/true, bypasses 1Password completely
  PIKA_SECRETS_LOADED  Re-entrancy guard (1/true); bypasses 1Password to avoid double prompts
  PIKA_OP_ENV_FILE     Override default `.env.op` path (relative paths check $PWD then repo root)
  OP_BIN               Override 1Password CLI binary (default: op)
EOF
}

_ws_die() {
  echo "with-secrets: $*" >&2
  exit 1
}

_ws_require_arg() {
  local flag="$1"
  local remaining="$2"
  if (( remaining < 2 )); then
    echo "with-secrets: missing value for $flag" >&2
    _ws_usage >&2
    exit 2
  fi
}

_ws_is_truthy() {
  case "${1:-}" in
    1|true|TRUE|True) return 0 ;;
    *) return 1 ;;
  esac
}

_ws_validate_scope() {
  case "$1" in
    all|cloudflare|macos) return 0 ;;
    *)
      echo "with-secrets: invalid --scope '$1' (expected: all, cloudflare, or macos)" >&2
      _ws_usage >&2
      exit 2
      ;;
  esac
}

_ws_matches_scope() {
  local target_scope="$1"
  local key="$2"
  case "$target_scope" in
    all)
      return 0
      ;;
    cloudflare)
      case "$key" in
        CLOUDFLARE_*|R2_*|AWS_*|TF_*|PIKA_*) return 0 ;;
        *) return 1 ;;
      esac
      ;;
    macos)
      case "$key" in
        APPLE_*|CSC_*|MACOS_*) return 0 ;;
        *) return 1 ;;
      esac
      ;;
    *)
      return 1
      ;;
  esac
}

while (( $# > 0 )); do
  case "$1" in
    --scope)
      _ws_require_arg "$1" "$#"
      _ws_validate_scope "$2"
      _ws_scope="$2"
      shift 2
      ;;
    --scope=*)
      _ws_scope="${1#*=}"
      _ws_validate_scope "$_ws_scope"
      shift
      ;;
    --env-file)
      _ws_require_arg "$1" "$#"
      _ws_env_file_arg="$2"
      shift 2
      ;;
    --env-file=*)
      _ws_env_file_arg="${1#*=}"
      if [[ -z "$_ws_env_file_arg" ]]; then
        echo "with-secrets: missing value for --env-file" >&2
        _ws_usage >&2
        exit 2
      fi
      shift
      ;;
    --no-op)
      _ws_no_op=1
      shift
      ;;
    --require-op)
      _ws_require_op=1
      shift
      ;;
    --dry-run)
      _ws_dry_run=1
      shift
      ;;
    -h|--help)
      _ws_usage
      exit 0
      ;;
    --)
      shift
      if (( $# > 0 )); then
        _ws_cmd=("$@")
      fi
      break
      ;;
    -*)
      echo "with-secrets: unknown option: $1" >&2
      _ws_usage >&2
      exit 2
      ;;
    *)
      _ws_cmd=("$@")
      break
      ;;
  esac
done

if (( ${#_ws_cmd[@]} == 0 )); then
  echo "with-secrets: missing command to execute" >&2
  _ws_usage >&2
  exit 2
fi

# Strict CI / opt-out / re-entrancy bypass: never inspect `.env.op` or invoke `op`.
_ws_bypass_reason=""
if (( _ws_no_op == 1 )); then
  _ws_bypass_reason="--no-op"
elif _ws_is_truthy "${PIKA_NO_OP:-}"; then
  _ws_bypass_reason="PIKA_NO_OP=${PIKA_NO_OP}"
elif _ws_is_truthy "${CI:-}"; then
  _ws_bypass_reason="CI=${CI}"
elif _ws_is_truthy "${GITHUB_ACTIONS:-}"; then
  _ws_bypass_reason="GITHUB_ACTIONS=${GITHUB_ACTIONS}"
elif _ws_is_truthy "${PIKA_SECRETS_LOADED:-}"; then
  _ws_bypass_reason="PIKA_SECRETS_LOADED=${PIKA_SECRETS_LOADED}"
fi

if [[ -n "$_ws_bypass_reason" ]]; then
  if (( _ws_dry_run == 1 )); then
    echo "with-secrets: [dry-run] bypassing 1Password ($_ws_bypass_reason); would exec: ${_ws_cmd[*]}"
    exit 0
  fi
  if (( _ws_no_op == 1 )); then
    export PIKA_NO_OP=1
  fi
  exec "${_ws_cmd[@]}"
fi

# Resolve env reference file path.
if [[ -n "$_ws_env_file_arg" ]]; then
  _ws_env_file="$_ws_env_file_arg"
elif [[ -n "${PIKA_OP_ENV_FILE:-}" ]]; then
  if [[ "$PIKA_OP_ENV_FILE" == /* || -e "$PIKA_OP_ENV_FILE" ]]; then
    _ws_env_file="$PIKA_OP_ENV_FILE"
  elif [[ -e "$_ws_repo_root/$PIKA_OP_ENV_FILE" ]]; then
    _ws_env_file="$_ws_repo_root/$PIKA_OP_ENV_FILE"
  else
    _ws_env_file="$PIKA_OP_ENV_FILE"
  fi
else
  _ws_env_file="$_ws_repo_root/.env.op"
fi

if [[ ! -f "$_ws_env_file" ]]; then
  if (( _ws_require_op == 1 )); then
    _ws_die "1Password env file not found: $_ws_env_file (copy .env.op.example to .env.op or set PIKA_OP_ENV_FILE)"
  fi
  if (( _ws_dry_run == 1 )); then
    echo "with-secrets: [dry-run] env file not found ($_ws_env_file); would exec without 1Password: ${_ws_cmd[*]}"
    exit 0
  fi
  export PIKA_SECRETS_LOADED=1
  exec "${_ws_cmd[@]}"
fi

if [[ ! -r "$_ws_env_file" ]]; then
  _ws_die "1Password env file is not readable: $_ws_env_file"
fi

# Parse `.env.op`, apply scope filter, and skip keys already non-empty in the caller's environment.
_ws_filtered_keys=()
_ws_filtered_lines=()
_ws_skipped_existing=()
_ws_line_num=0
_ws_key_regex='^[A-Za-z_][A-Za-z0-9_]*$'

while IFS= read -r _ws_raw_line || [[ -n "$_ws_raw_line" ]]; do
  _ws_line_num=$((_ws_line_num + 1))
  _ws_line="${_ws_raw_line%$'\r'}"

  # Strip leading whitespace.
  _ws_trimmed="${_ws_line#"${_ws_line%%[![:space:]]*}"}"
  if [[ -z "$_ws_trimmed" || "$_ws_trimmed" == \#* ]]; then
    continue
  fi

  # Strip optional leading `export ` prefix.
  case "$_ws_trimmed" in
    "export "*)
      _ws_trimmed="${_ws_trimmed#export }"
      _ws_trimmed="${_ws_trimmed#"${_ws_trimmed%%[![:space:]]*}"}"
      ;;
    "export	"*)
      _ws_trimmed="${_ws_trimmed#export	}"
      _ws_trimmed="${_ws_trimmed#"${_ws_trimmed%%[![:space:]]*}"}"
      ;;
  esac

  if [[ "$_ws_trimmed" != *=* ]]; then
    _ws_die "malformed entry in $_ws_env_file:$_ws_line_num (expected KEY=VALUE)"
  fi

  _ws_key="${_ws_trimmed%%=*}"
  _ws_val="${_ws_trimmed#*=}"
  _ws_key="${_ws_key%"${_ws_key##*[![:space:]]}"}"

  if [[ ! "$_ws_key" =~ $_ws_key_regex ]]; then
    _ws_die "invalid variable name in $_ws_env_file:$_ws_line_num: '$_ws_key'"
  fi

  # Never allow `.env.op` to override wrapper control guards.
  if [[ "$_ws_key" == "PIKA_SECRETS_LOADED" || "$_ws_key" == "PIKA_NO_OP" ]]; then
    continue
  fi

  # Skip blank values.
  _ws_val_trimmed="${_ws_val#"${_ws_val%%[![:space:]]*}"}"
  _ws_val_trimmed="${_ws_val_trimmed%"${_ws_val_trimmed##*[![:space:]]}"}"
  if [[ -z "$_ws_val_trimmed" ]]; then
    continue
  fi

  if ! _ws_matches_scope "$_ws_scope" "$_ws_key"; then
    continue
  fi

  # Existing non-empty env vars always take precedence over `.env.op`.
  if [[ -n "${!_ws_key-}" ]]; then
    _ws_skipped_existing+=("$_ws_key")
    continue
  fi

  _ws_filtered_keys+=("$_ws_key")
  _ws_filtered_lines+=("${_ws_key}=${_ws_val}")
done < "$_ws_env_file"

if (( ${#_ws_filtered_lines[@]} == 0 )); then
  if (( _ws_dry_run == 1 )); then
    if (( ${#_ws_skipped_existing[@]} > 0 )); then
      echo "with-secrets: [dry-run] all matching keys for scope '$_ws_scope' are already set (${_ws_skipped_existing[*]}); would exec without 1Password: ${_ws_cmd[*]}"
    else
      echo "with-secrets: [dry-run] no matching keys in $_ws_env_file for scope '$_ws_scope'; would exec without 1Password: ${_ws_cmd[*]}"
    fi
    exit 0
  fi
  export PIKA_SECRETS_LOADED=1
  exec "${_ws_cmd[@]}"
fi

if (( _ws_dry_run == 1 )); then
  echo "with-secrets: [dry-run] scope=$_ws_scope env_file=$_ws_env_file op_bin=$_ws_op_bin"
  echo "with-secrets: [dry-run] would resolve keys: ${_ws_filtered_keys[*]}"
  if (( ${#_ws_skipped_existing[@]} > 0 )); then
    echo "with-secrets: [dry-run] keeping existing env vars: ${_ws_skipped_existing[*]}"
  fi
  echo "with-secrets: [dry-run] would run: PIKA_SECRETS_LOADED=1 $_ws_op_bin run --env-file=<temp-0600> -- ${_ws_cmd[*]}"
  exit 0
fi

if ! command -v "$_ws_op_bin" >/dev/null 2>&1; then
  _ws_die "1Password CLI ('$_ws_op_bin') not found in PATH. Install it (e.g. 'brew install --cask 1password-cli') and sign in ('op signin' or enable 1Password desktop CLI integration), or bypass with --no-op / PIKA_NO_OP=1 and plain environment variables."
fi

# Write ONLY the filtered `op://` reference subset to a `0600` temp file (never resolved secrets),
# and wait on the child process so cleanup is guaranteed even on SIGINT/SIGTERM/SIGHUP.
_ws_tmp_file=""
_ws_child_pid=""

_ws_cleanup() {
  if [[ -n "$_ws_tmp_file" && -e "$_ws_tmp_file" ]]; then
    rm -f "$_ws_tmp_file"
  fi
}

_ws_on_signal() {
  local sig="$1"
  local exit_code="$2"
  _ws_cleanup
  if [[ -n "$_ws_child_pid" ]]; then
    # Asynchronous background children in non-interactive shells ignore SIGINT
    # by default (POSIX), so send SIGTERM on INT to guarantee clean termination.
    if [[ "$sig" == "INT" ]]; then
      kill -TERM "$_ws_child_pid" 2>/dev/null || true
    else
      kill "-$sig" "$_ws_child_pid" 2>/dev/null || true
    fi
    wait "$_ws_child_pid" 2>/dev/null || true
  fi
  _ws_cleanup
  trap - EXIT
  exit "$exit_code"
}

trap _ws_cleanup EXIT
trap '_ws_on_signal INT 130' INT
trap '_ws_on_signal TERM 143' TERM
trap '_ws_on_signal HUP 129' HUP

_ws_old_umask="$(umask)"
umask 077
_ws_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-op-env.XXXXXX")"
chmod 600 "$_ws_tmp_file"
for _ws_entry in "${_ws_filtered_lines[@]}"; do
  printf '%s\n' "$_ws_entry" >> "$_ws_tmp_file"
done
umask "$_ws_old_umask"

PIKA_SECRETS_LOADED=1 "$_ws_op_bin" run --env-file="$_ws_tmp_file" -- "${_ws_cmd[@]}" <&0 &
_ws_child_pid=$!

set +e
wait "$_ws_child_pid"
_ws_status=$?
set -e

_ws_child_pid=""
_ws_cleanup
trap - EXIT INT TERM HUP
exit "$_ws_status"
