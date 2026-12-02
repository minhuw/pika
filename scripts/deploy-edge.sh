#!/usr/bin/env bash
# Sync workers/pika-edge/wrangler.toml from Terraform state, build apps/web/dist,
# and deploy the Cloudflare Worker (workers/pika-edge).
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

tf_dir="$repo_root/deploy/terraform"
worker_dir="$repo_root/workers/pika-edge"
wrangler_toml="$worker_dir/wrangler.toml"
tail_worker_dir="$repo_root/workers/pika-tail"
tail_wrangler_toml="$tail_worker_dir/wrangler.toml"
web_dist_dir="$repo_root/apps/web/dist"
with_secrets_bin="$script_dir/with-secrets.sh"

tf_bin="${TF_BIN:-}"
wrangler_bin="${WRANGLER_BIN:-wrangler}"
sync_only=0
skip_web_build=0
dry_run=0
sync_auth_secret=0
sync_turn_secret=0
sync_tail_secret=0
no_op=0
wrangler_args=()

orig_args=()
if (( $# > 0 )); then
  orig_args=("$@")
fi

usage() {
  cat <<'EOF'
Usage: scripts/deploy-edge.sh [options] [-- <extra wrangler deploy args>]

Syncs workers/pika-edge/wrangler.toml from Terraform output (`wrangler_toml`),
builds apps/web/dist, and deploys workers/pika-edge with Wrangler.

When run locally with a `.env.op` file (and not in CI), automatically wraps
itself via `scripts/with-secrets.sh --scope cloudflare` to load missing
Cloudflare/R2 credentials from 1Password.

Options:
  --tf-bin <bin>      Terraform/OpenTofu binary (default: $TF_BIN, else auto-detect terraform, then tofu)
  --tf-dir <dir>      Terraform configuration directory (default: deploy/terraform)
  --sync-only         Only write wrangler.toml file(s); skip web build and wrangler deploy
  --skip-web-build    Skip `pnpm run build:web` (expects apps/web/dist to already exist)
  --sync-auth-secret  Push PIKA_AUTH_PASSWORD_HASH (preferred) or PIKA_AUTH_PASSWORD via `wrangler secret put`
  --sync-turn-secret  Push PIKA_TURN_API_TOKEN to workers/pika-edge via `wrangler secret put`
  --sync-tail-secret  Push PIKA_TAIL_INGEST_SECRET to workers/pika-edge (and workers/pika-tail when enabled)
  --no-op             Bypass local 1Password secret loading even if `.env.op` exists
  --dry-run           Validate Terraform output and print planned actions without writing files or deploying
  -h, --help          Show this help text

Environment:
  TF_BIN                   Fallback Terraform/OpenTofu binary when --tf-bin is omitted
  WRANGLER_BIN             Wrangler binary name or path (default: wrangler)
  CLOUDFLARE_API_TOKEN     Cloudflare API token used by wrangler deploy
  CLOUDFLARE_ACCOUNT_ID    Cloudflare Account ID (optional if configured in wrangler/env)
  R2_ACCESS_KEY_ID         R2 S3 access key ID (mapped to AWS_ACCESS_KEY_ID if unset)
  R2_SECRET_ACCESS_KEY     R2 S3 secret access key (mapped to AWS_SECRET_ACCESS_KEY if unset)
  PIKA_AUTH_PASSWORD_HASH  Optional PBKDF2/SHA-256 auth hash pushed by --sync-auth-secret
  PIKA_AUTH_PASSWORD       Optional fallback plaintext password pushed by --sync-auth-secret
  PIKA_TURN_API_TOKEN      Optional Cloudflare Realtime TURN API token pushed by --sync-turn-secret
  PIKA_TAIL_INGEST_SECRET  Optional pika-tail shared ingest secret pushed by --sync-tail-secret
  PIKA_NO_OP, CI           Bypass 1Password when set to 1/true
  PIKA_OP_ENV_FILE         Override default `.env.op` path
EOF
}

die() {
  echo "deploy-edge: $*" >&2
  exit 1
}

require_arg() {
  local flag="$1"
  local remaining="$2"
  if (( remaining < 2 )); then
    echo "deploy-edge: missing value for $flag" >&2
    usage >&2
    exit 2
  fi
}

is_truthy() {
  case "${1:-}" in
    1|true|TRUE|True) return 0 ;;
    *) return 1 ;;
  esac
}

resolve_op_env_file() {
  if [[ -n "${PIKA_OP_ENV_FILE:-}" ]]; then
    if [[ "$PIKA_OP_ENV_FILE" == /* || -e "$PIKA_OP_ENV_FILE" ]]; then
      printf '%s\n' "$PIKA_OP_ENV_FILE"
    elif [[ -e "$repo_root/$PIKA_OP_ENV_FILE" ]]; then
      printf '%s\n' "$repo_root/$PIKA_OP_ENV_FILE"
    else
      printf '%s\n' "$PIKA_OP_ENV_FILE"
    fi
  else
    printf '%s\n' "$repo_root/.env.op"
  fi
}

while (( $# > 0 )); do
  case "$1" in
    --tf-bin)
      require_arg "$1" "$#"
      tf_bin="$2"
      shift 2
      ;;
    --tf-bin=*)
      tf_bin="${1#*=}"
      [[ -n "$tf_bin" ]] || die "missing value for --tf-bin"
      shift
      ;;
    --tf-dir)
      require_arg "$1" "$#"
      tf_dir="$2"
      shift 2
      ;;
    --tf-dir=*)
      tf_dir="${1#*=}"
      [[ -n "$tf_dir" ]] || die "missing value for --tf-dir"
      shift
      ;;
    --sync-only)
      sync_only=1
      shift
      ;;
    --skip-web-build)
      skip_web_build=1
      shift
      ;;
    --sync-auth-secret)
      sync_auth_secret=1
      shift
      ;;
    --sync-turn-secret)
      sync_turn_secret=1
      shift
      ;;
    --sync-tail-secret)
      sync_tail_secret=1
      shift
      ;;
    --no-op)
      no_op=1
      shift
      ;;
    --dry-run)
      dry_run=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      if (( $# > 0 )); then
        wrangler_args=("$@")
      fi
      break
      ;;
    *)
      echo "deploy-edge: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

# Auto-wrap via `scripts/with-secrets.sh --scope cloudflare` locally when `.env.op` exists.
if (( no_op == 0 )) \
  && ! is_truthy "${PIKA_NO_OP:-}" \
  && ! is_truthy "${CI:-}" \
  && ! is_truthy "${GITHUB_ACTIONS:-}" \
  && ! is_truthy "${PIKA_SECRETS_LOADED:-}"; then
  op_env_file="$(resolve_op_env_file)"
  if [[ -f "$op_env_file" && -x "$with_secrets_bin" ]]; then
    exec "$with_secrets_bin" --scope cloudflare --env-file "$op_env_file" -- "$script_dir/deploy-edge.sh" ${orig_args[@]+"${orig_args[@]}"}
  fi
fi

# Map unified R2 credentials for Terraform remote state without overwriting explicit AWS_* vars.
if [[ -z "${AWS_ACCESS_KEY_ID:-}" && -n "${R2_ACCESS_KEY_ID:-}" ]]; then
  export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
fi
if [[ -z "${AWS_SECRET_ACCESS_KEY:-}" && -n "${R2_SECRET_ACCESS_KEY:-}" ]]; then
  export AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
fi

# Validate requested secret sync credentials up front (fail fast before building/deploying).
auth_secret_name=""
if (( sync_auth_secret == 1 )); then
  if [[ -n "${PIKA_AUTH_PASSWORD_HASH:-}" ]]; then
    auth_secret_name="PIKA_AUTH_PASSWORD_HASH"
  elif [[ -n "${PIKA_AUTH_PASSWORD:-}" ]]; then
    auth_secret_name="PIKA_AUTH_PASSWORD"
  else
    die "--sync-auth-secret requires PIKA_AUTH_PASSWORD_HASH (recommended) or PIKA_AUTH_PASSWORD to be set in the environment or .env.op"
  fi
fi

if (( sync_turn_secret == 1 )) && [[ -z "${PIKA_TURN_API_TOKEN:-}" ]]; then
  die "--sync-turn-secret requires PIKA_TURN_API_TOKEN to be set in the environment or .env.op"
fi

if (( sync_tail_secret == 1 )) && [[ -z "${PIKA_TAIL_INGEST_SECRET:-}" ]]; then
  die "--sync-tail-secret requires PIKA_TAIL_INGEST_SECRET to be set in the environment or .env.op"
fi

# Auto-detect terraform or tofu unless explicitly specified.
if [[ -z "$tf_bin" ]]; then
  if command -v terraform >/dev/null 2>&1; then
    tf_bin="terraform"
  elif command -v tofu >/dev/null 2>&1; then
    tf_bin="tofu"
  else
    die "neither 'terraform' nor 'tofu' found in PATH (install Terraform >= 1.10 or pass --tf-bin)"
  fi
else
  command -v "$tf_bin" >/dev/null 2>&1 || die "Terraform binary not found or not executable: $tf_bin"
fi

[[ -d "$tf_dir" ]] || die "Terraform directory not found: $tf_dir"
[[ -d "$worker_dir" ]] || die "Worker directory not found: $worker_dir"

if (( dry_run == 0 )); then
  if (( sync_only == 0 )); then
    if (( skip_web_build == 0 )); then
      command -v pnpm >/dev/null 2>&1 || die "'pnpm' not found in PATH (install pnpm >= 10 or pass --skip-web-build)"
    fi
    command -v "$wrangler_bin" >/dev/null 2>&1 || die "'$wrangler_bin' not found in PATH (install Wrangler or set WRANGLER_BIN)"
    command -v worker-build >/dev/null 2>&1 || die "'worker-build' not found in PATH (install via 'cargo install worker-build')"
  elif (( sync_auth_secret == 1 || sync_turn_secret == 1 || sync_tail_secret == 1 )); then
    command -v "$wrangler_bin" >/dev/null 2>&1 || die "'$wrangler_bin' not found in PATH (install Wrangler or set WRANGLER_BIN)"
  fi
fi

tmp_file=""
tail_tmp_file=""
tail_log_tmp=""
bootstrap_toml=""
cleanup() {
  if [[ -n "$tmp_file" && -f "$tmp_file" ]]; then
    rm -f "$tmp_file"
  fi
  if [[ -n "$tail_tmp_file" && -f "$tail_tmp_file" ]]; then
    rm -f "$tail_tmp_file"
  fi
  if [[ -n "$tail_log_tmp" && -f "$tail_log_tmp" ]]; then
    rm -f "$tail_log_tmp"
  fi
  if [[ -n "$bootstrap_toml" && -f "$bootstrap_toml" ]]; then
    rm -f "$bootstrap_toml"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

print_auth_reminder() {
  cat <<'EOF'

deploy-edge: reminder — configure runtime Worker secrets via Wrangler
(never store secrets in Terraform state or commit them to git):
  cd workers/pika-edge && wrangler secret put PIKA_AUTH_PASSWORD_HASH
  # or pass --sync-auth-secret / --sync-turn-secret / --sync-tail-secret
  # Optional TURN / Tail secrets:
  #   cd workers/pika-edge && wrangler secret put PIKA_TURN_API_TOKEN
  #   cd workers/pika-edge && wrangler secret put PIKA_TAIL_INGEST_SECRET
  #   cd workers/pika-tail && wrangler secret put PIKA_TAIL_INGEST_SECRET
EOF
}

sync_worker_auth_secret() {
  echo "deploy-edge: syncing Worker auth secret $auth_secret_name via $wrangler_bin"
  (
    cd "$worker_dir"
    if [[ "$auth_secret_name" == "PIKA_AUTH_PASSWORD_HASH" ]]; then
      printf '%s' "$PIKA_AUTH_PASSWORD_HASH" | "$wrangler_bin" secret put PIKA_AUTH_PASSWORD_HASH
    else
      printf '%s' "$PIKA_AUTH_PASSWORD" | "$wrangler_bin" secret put PIKA_AUTH_PASSWORD
    fi
  )
  echo "deploy-edge: synced Worker auth secret $auth_secret_name"
}

sync_worker_turn_secret() {
  echo "deploy-edge: syncing PIKA_TURN_API_TOKEN to workers/pika-edge via $wrangler_bin"
  (
    cd "$worker_dir"
    printf '%s' "$PIKA_TURN_API_TOKEN" | "$wrangler_bin" secret put PIKA_TURN_API_TOKEN
  )
  echo "deploy-edge: synced PIKA_TURN_API_TOKEN"
}

sync_worker_tail_secret() {
  echo "deploy-edge: syncing PIKA_TAIL_INGEST_SECRET to workers/pika-edge via $wrangler_bin"
  (
    cd "$worker_dir"
    printf '%s' "$PIKA_TAIL_INGEST_SECRET" | "$wrangler_bin" secret put PIKA_TAIL_INGEST_SECRET
  )
  if (( tail_enabled == 1 )); then
    echo "deploy-edge: syncing PIKA_TAIL_INGEST_SECRET to workers/pika-tail via $wrangler_bin"
    (
      cd "$tail_worker_dir"
      printf '%s' "$PIKA_TAIL_INGEST_SECRET" | "$wrangler_bin" secret put PIKA_TAIL_INGEST_SECRET
    )
  fi
  echo "deploy-edge: synced PIKA_TAIL_INGEST_SECRET"
}

sync_requested_secrets() {
  if (( sync_auth_secret == 1 )); then
    sync_worker_auth_secret
  fi
  if (( sync_turn_secret == 1 )); then
    sync_worker_turn_secret
  fi
  if (( sync_tail_secret == 1 )); then
    sync_worker_tail_secret
  fi
  if (( sync_auth_secret == 0 )); then
    print_auth_reminder
  fi
}

if (( dry_run == 1 )); then
  tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-wrangler-toml.XXXXXX")"
else
  # Same directory as target so mv is an atomic same-filesystem rename.
  tmp_file="$(mktemp "$worker_dir/.wrangler.toml.tmp.XXXXXX")"
  chmod 644 "$tmp_file"
fi

echo "deploy-edge: reading wrangler_toml output via $tf_bin ($tf_dir)"
if ! "$tf_bin" -chdir="$tf_dir" output -raw wrangler_toml > "$tmp_file"; then
  die "failed to read Terraform output 'wrangler_toml' from $tf_dir (run './scripts/tf-edge.sh init && ./scripts/tf-edge.sh apply' or '$tf_bin -chdir=$tf_dir init -backend-config=backend.hcl && $tf_bin -chdir=$tf_dir apply' first)"
fi

if [[ ! -s "$tmp_file" ]] || ! grep -q '^name = ' "$tmp_file"; then
  die "Terraform output 'wrangler_toml' was empty or did not look like a valid wrangler.toml"
fi

# Ensure a trailing newline without altering valid output.
if [[ -n "$(tail -c 1 "$tmp_file")" ]]; then
  printf '\n' >> "$tmp_file"
fi

# Check whether the optional pika-tail consumer Worker is enabled in Terraform state.
tail_enabled=0
tf_tail_enabled="$("$tf_bin" -chdir="$tf_dir" output -raw enable_tail_worker 2>/dev/null || echo "false")"
if is_truthy "$tf_tail_enabled"; then
  tail_enabled=1
  [[ -d "$tail_worker_dir" ]] || die "Tail worker directory not found: $tail_worker_dir"
  if (( dry_run == 1 )); then
    tail_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-tail-wrangler-toml.XXXXXX")"
  else
    tail_tmp_file="$(mktemp "$tail_worker_dir/.wrangler.toml.tmp.XXXXXX")"
    chmod 644 "$tail_tmp_file"
  fi
  echo "deploy-edge: reading tail_wrangler_toml output via $tf_bin ($tf_dir)"
  if ! "$tf_bin" -chdir="$tf_dir" output -raw tail_wrangler_toml > "$tail_tmp_file"; then
    die "failed to read Terraform output 'tail_wrangler_toml' from $tf_dir"
  fi
  if [[ ! -s "$tail_tmp_file" ]] || ! grep -q '^name = ' "$tail_tmp_file"; then
    die "Terraform output 'tail_wrangler_toml' was empty or did not look like a valid wrangler.toml"
  fi
  if [[ -n "$(tail -c 1 "$tail_tmp_file")" ]]; then
    printf '\n' >> "$tail_tmp_file"
  fi
fi

if (( dry_run == 1 )); then
  byte_count="$(wc -c < "$tmp_file" | tr -d '[:space:]')"
  echo "deploy-edge: [dry-run] verified wrangler_toml output ($byte_count bytes); would atomically write $wrangler_toml"
  if (( tail_enabled == 1 )); then
    tail_byte_count="$(wc -c < "$tail_tmp_file" | tr -d '[:space:]')"
    echo "deploy-edge: [dry-run] verified tail_wrangler_toml output ($tail_byte_count bytes); would atomically write $tail_wrangler_toml"
  fi
  if (( sync_only == 0 )); then
    if (( skip_web_build == 0 )); then
      echo "deploy-edge: [dry-run] would run: pnpm --dir \"$repo_root\" run build:web"
    else
      echo "deploy-edge: [dry-run] skipping web UI build (--skip-web-build)"
    fi
    if (( tail_enabled == 1 )); then
      echo "deploy-edge: [dry-run] would run in $tail_worker_dir: $wrangler_bin deploy"
    fi
    if (( ${#wrangler_args[@]} > 0 )); then
      echo "deploy-edge: [dry-run] would run in $worker_dir: $wrangler_bin deploy ${wrangler_args[*]}"
    else
      echo "deploy-edge: [dry-run] would run in $worker_dir: $wrangler_bin deploy"
    fi
  else
    echo "deploy-edge: [dry-run] --sync-only set; would skip web build and wrangler deploy"
  fi
  if (( sync_auth_secret == 1 )); then
    echo "deploy-edge: [dry-run] would sync auth secret $auth_secret_name via $wrangler_bin secret put $auth_secret_name (from stdin)"
  fi
  if (( sync_turn_secret == 1 )); then
    echo "deploy-edge: [dry-run] would sync PIKA_TURN_API_TOKEN to workers/pika-edge via $wrangler_bin secret put (from stdin)"
  fi
  if (( sync_tail_secret == 1 )); then
    if (( tail_enabled == 1 )); then
      echo "deploy-edge: [dry-run] would sync PIKA_TAIL_INGEST_SECRET to workers/pika-edge and workers/pika-tail via $wrangler_bin secret put (from stdin)"
    else
      echo "deploy-edge: [dry-run] would sync PIKA_TAIL_INGEST_SECRET to workers/pika-edge via $wrangler_bin secret put (from stdin)"
    fi
  fi
  if (( sync_auth_secret == 0 )); then
    print_auth_reminder
  fi
  exit 0
fi

mv -f "$tmp_file" "$wrangler_toml"
tmp_file=""
echo "deploy-edge: synced $wrangler_toml"

if (( tail_enabled == 1 )); then
  mv -f "$tail_tmp_file" "$tail_wrangler_toml"
  tail_tmp_file=""
  echo "deploy-edge: synced $tail_wrangler_toml"
fi

if (( sync_only == 1 )); then
  sync_requested_secrets
  exit 0
fi

if (( skip_web_build == 0 )); then
  echo "deploy-edge: building web UI (apps/web/dist)"
  pnpm --dir "$repo_root" run build:web
else
  echo "deploy-edge: skipping web UI build (--skip-web-build)"
fi

if [[ ! -d "$web_dist_dir" || ! -f "$web_dist_dir/index.html" ]]; then
  die "missing built web assets in $web_dist_dir (run 'pnpm run build:web' or omit --skip-web-build)"
fi

if (( tail_enabled == 1 )); then
  echo "deploy-edge: deploying workers/pika-tail via $wrangler_bin"
  tail_log_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-tail-deploy.XXXXXX")"
  if (
    cd "$tail_worker_dir"
    "$wrangler_bin" deploy
  ) >"$tail_log_tmp" 2>&1; then
    cat "$tail_log_tmp"
  else
    cat "$tail_log_tmp" >&2
    # First-time bootstrap: `pika-tail` binds `PIKA_EDGE` while `pika-edge` binds `tail_consumers`.
    # Break the cycle by deploying `pika-edge` once without `tail_consumers`, then `pika-tail`,
    # then re-deploying `pika-edge` with the full config below.
    if grep -qE 'code: 10143|was not found' "$tail_log_tmp"; then
      echo "deploy-edge: target edge Worker does not exist yet; bootstrapping workers/pika-edge without tail_consumers first"
      bootstrap_toml="$worker_dir/.wrangler.bootstrap.$$.toml"
      grep -v '^tail_consumers = ' "$wrangler_toml" > "$bootstrap_toml"
      (
        cd "$worker_dir"
        "$wrangler_bin" deploy -c "$bootstrap_toml" ${wrangler_args[@]+"${wrangler_args[@]}"}
      )
      rm -f "$bootstrap_toml"
      bootstrap_toml=""
      echo "deploy-edge: retrying workers/pika-tail deploy via $wrangler_bin"
      (
        cd "$tail_worker_dir"
        "$wrangler_bin" deploy
      )
    else
      exit 1
    fi
  fi
  rm -f "$tail_log_tmp"
  tail_log_tmp=""
fi

echo "deploy-edge: deploying workers/pika-edge via $wrangler_bin"
(
  cd "$worker_dir"
  "$wrangler_bin" deploy ${wrangler_args[@]+"${wrangler_args[@]}"}
)

sync_requested_secrets
