#!/usr/bin/env bash
# Terraform/OpenTofu wrapper for `deploy/terraform` with automatic local
# 1Password secret loading (`scripts/with-secrets.sh --scope cloudflare`),
# Cloudflare/R2 env var mapping, and zero-config R2 backend init flags.
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

tf_dir="$repo_root/deploy/terraform"
tf_bin="${TF_BIN:-}"
no_op=0
with_secrets_bin="$script_dir/with-secrets.sh"

orig_args=()
if (( $# > 0 )); then
  orig_args=("$@")
fi
tf_args=()

usage() {
  cat <<'EOF'
Usage: scripts/tf-edge.sh [options] [--] <terraform subcommand and args...>

Examples:
  ./scripts/tf-edge.sh init
  ./scripts/tf-edge.sh plan
  ./scripts/tf-edge.sh apply

Wraps Terraform/OpenTofu for `deploy/terraform`:
- Automatically loads missing Cloudflare secrets from `.env.op` via
  `scripts/with-secrets.sh --scope cloudflare` when running locally (bypassed
  automatically in CI, when `--no-op` / `PIKA_NO_OP=1` is set, or when secrets
  are already loaded).
- Maps Cloudflare/R2 env vars without overwriting explicit overrides:
    R2_ACCESS_KEY_ID        -> AWS_ACCESS_KEY_ID
    R2_SECRET_ACCESS_KEY    -> AWS_SECRET_ACCESS_KEY
    CLOUDFLARE_ACCOUNT_ID   -> TF_VAR_account_id
    CLOUDFLARE_ZONE_ID      -> TF_VAR_zone_id
    PIKA_CUSTOM_DOMAIN      -> TF_VAR_custom_domain (setting it attaches the custom domain; pass TF_VAR_custom_domain="" to skip during bootstrap)
    PIKA_TURN_KEY_ID        -> TF_VAR_cloudflare_turn_key_id
    PIKA_TAIL_INGEST_SECRET -> TF_VAR_enable_tail_worker=true when non-empty (secret value is never passed to Terraform)
    PIKA_CLOUD_CONV_INFRA_ENABLED -> TF_VAR_enable_cloud_conv=true|false (provision Cloud Conversations infra & attach PIKA_CONV binding)
    PIKA_CLOUD_EMERGENCY_DRAIN -> TF_VAR_pika_cloud_emergency_drain=true|false (consolidated emergency drain & pause; legacy PIKA_CLOUD_CONV_DRAIN_MODE / PIKA_CLOUD_CONV_PAUSE_EXEC also fail closed into true; enables TF_VAR_enable_cloud_conv=true when truthy)
    PIKA_CLOUD_CONV_INSECURE   -> TF_VAR_pika_cloud_conv_insecure=true|false
    PIKA_DOCS_ENABLED          -> TF_VAR_enable_documents=true|false
- For `init`, when `TF_STATE_BUCKET` and `CLOUDFLARE_ACCOUNT_ID` are set (and
  neither `-backend=false` nor `-backend-config` was passed), automatically
  passes R2 `-backend-config` flags (`bucket`, `key`, `endpoints`).

Options:
  --tf-bin <bin>  Terraform/OpenTofu binary (default: $TF_BIN, else terraform, then tofu)
  --tf-dir <dir>  Terraform configuration directory (default: deploy/terraform)
  --no-op         Bypass 1Password even if `.env.op` exists locally
  -h, --help      Show this help text

Environment:
  TF_BIN                     Fallback Terraform/OpenTofu binary when --tf-bin is omitted
  TF_STATE_BUCKET            Cloudflare R2 bucket holding Terraform remote state
  TF_STATE_KEY               R2 state object key (default: pika/edge/terraform.tfstate)
  CLOUDFLARE_API_TOKEN       Cloudflare API token for the Cloudflare Terraform provider
  CLOUDFLARE_ACCOUNT_ID      32-char Cloudflare Account ID (mapped to TF_VAR_account_id + R2 endpoint)
  R2_ACCESS_KEY_ID           R2 S3 access key ID (mapped to AWS_ACCESS_KEY_ID)
  R2_SECRET_ACCESS_KEY       R2 S3 secret access key (mapped to AWS_SECRET_ACCESS_KEY)
  CLOUDFLARE_ZONE_ID         Optional Cloudflare Zone ID (mapped to TF_VAR_zone_id; required when PIKA_CUSTOM_DOMAIN is set)
  PIKA_CUSTOM_DOMAIN         Optional custom domain hostname (mapped to TF_VAR_custom_domain; setting it enables custom domain attachment)
  PIKA_TURN_KEY_ID           Optional Cloudflare Realtime TURN Key ID (mapped to TF_VAR_cloudflare_turn_key_id)
  PIKA_TAIL_INGEST_SECRET    Optional pika-tail shared secret (sets TF_VAR_enable_tail_worker=true when non-empty; secret never enters Terraform state)
  PIKA_CLOUD_CONV_INFRA_ENABLED Optional boolean provisioning Cloud Conversations infra & attaching PIKA_CONV (mapped to TF_VAR_enable_cloud_conv)
  PIKA_CLOUD_EMERGENCY_DRAIN    Optional boolean mapped to TF_VAR_pika_cloud_emergency_drain (also enables TF_VAR_enable_cloud_conv when truthy)
  PIKA_CLOUD_CONV_INSECURE      Optional boolean mapped to TF_VAR_pika_cloud_conv_insecure
  PIKA_DOCS_ENABLED             Optional boolean mapped to TF_VAR_enable_documents (documents Worker and bucket)
  PIKA_NO_OP, CI             Bypass 1Password when set to 1/true
  PIKA_OP_ENV_FILE           Override default `.env.op` path
EOF
}

die() {
  echo "tf-edge: $*" >&2
  exit 1
}

require_arg() {
  local flag="$1"
  local remaining="$2"
  if (( remaining < 2 )); then
    echo "tf-edge: missing value for $flag" >&2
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
    --no-op)
      no_op=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      if (( $# > 0 )); then
        tf_args=("$@")
      fi
      break
      ;;
    -*)
      echo "tf-edge: unknown option: $1 (pass '--' before leading-dash Terraform flags)" >&2
      usage >&2
      exit 2
      ;;
    *)
      tf_args=("$@")
      break
      ;;
  esac
done

if (( ${#tf_args[@]} == 0 )); then
  echo "tf-edge: missing Terraform subcommand (e.g. init, plan, apply)" >&2
  usage >&2
  exit 2
fi

# Auto-wrap via `scripts/with-secrets.sh --scope cloudflare` locally when `.env.op` exists.
if (( no_op == 0 )) \
  && ! is_truthy "${PIKA_NO_OP:-}" \
  && ! is_truthy "${CI:-}" \
  && ! is_truthy "${GITHUB_ACTIONS:-}" \
  && ! is_truthy "${PIKA_SECRETS_LOADED:-}"; then
  op_env_file="$(resolve_op_env_file)"
  if [[ -f "$op_env_file" && -x "$with_secrets_bin" ]]; then
    exec "$with_secrets_bin" --scope cloudflare --env-file "$op_env_file" -- "$script_dir/tf-edge.sh" "${orig_args[@]}"
  fi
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

# Map unified Cloudflare / R2 env vars without overwriting explicit user overrides.
map_env_if_unset() {
  local src="$1"
  local dst="$2"
  if [[ -z "${!dst-}" && -n "${!src-}" ]]; then
    export "$dst=${!src}"
  fi
}

map_env_if_unset R2_ACCESS_KEY_ID AWS_ACCESS_KEY_ID
map_env_if_unset R2_SECRET_ACCESS_KEY AWS_SECRET_ACCESS_KEY
map_env_if_unset CLOUDFLARE_ACCOUNT_ID TF_VAR_account_id
map_env_if_unset CLOUDFLARE_ZONE_ID TF_VAR_zone_id
map_env_if_unset PIKA_TURN_KEY_ID TF_VAR_cloudflare_turn_key_id
# Respect an explicit empty TF_VAR_custom_domain="" override (useful for initial bootstrap).
if [[ -z "${TF_VAR_custom_domain+x}" && -n "${PIKA_CUSTOM_DOMAIN-}" ]]; then
  export "TF_VAR_custom_domain=${PIKA_CUSTOM_DOMAIN}"
fi
# Enable pika-tail when PIKA_TAIL_INGEST_SECRET is set without passing the secret itself to Terraform.
if [[ -z "${TF_VAR_enable_tail_worker+x}" && -n "${PIKA_TAIL_INGEST_SECRET-}" ]]; then
  export TF_VAR_enable_tail_worker=true
fi
# Wire PIKA_CLOUD_CONV_* flags consistently with CI (RFC-010 §4.2.6, Opus P1-5)
# without overwriting explicit TF_VAR_* overrides.
map_bool_env_if_unset() {
  local src="$1"
  local dst="$2"
  if [[ -z "${!dst+x}" && -n "${!src-}" ]]; then
    if is_truthy "${!src}"; then
      export "$dst=true"
    else
      export "$dst=false"
    fi
  fi
}

# Fail-closed drain/pause mapping: legacy PIKA_CLOUD_CONV_DRAIN_MODE /
# PIKA_CLOUD_CONV_PAUSE_EXEC map into TF_VAR_pika_cloud_emergency_drain=true
# (and keep TF_VAR_enable_cloud_conv=true) so local scripts never silently lift
# an active drain/pause.
if [[ -z "${TF_VAR_pika_cloud_emergency_drain+x}" ]]; then
  if is_truthy "${PIKA_CLOUD_EMERGENCY_DRAIN:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_DRAIN_MODE:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_PAUSE_EXEC:-}"; then
    export TF_VAR_pika_cloud_emergency_drain=true
  elif [[ -n "${PIKA_CLOUD_EMERGENCY_DRAIN-}" ]]; then
    export TF_VAR_pika_cloud_emergency_drain=false
  fi
fi
map_bool_env_if_unset PIKA_CLOUD_CONV_INSECURE TF_VAR_pika_cloud_conv_insecure
map_bool_env_if_unset PIKA_DOCS_ENABLED TF_VAR_enable_documents

if [[ -z "${TF_VAR_enable_cloud_conv+x}" ]]; then
  if is_truthy "${PIKA_CLOUD_CONV_INFRA_ENABLED:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_ENABLED:-}" \
    || is_truthy "${PIKA_CLOUD_EMERGENCY_DRAIN:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_DRAIN_MODE:-}" \
    || is_truthy "${PIKA_CLOUD_CONV_PAUSE_EXEC:-}"; then
    export TF_VAR_enable_cloud_conv=true
  elif [[ -n "${PIKA_CLOUD_CONV_INFRA_ENABLED-}" ]]; then
    export TF_VAR_enable_cloud_conv=false
  fi
fi

# For `init`, auto-supply R2 S3 backend config flags when env vars are set
# and the caller did not explicitly pass `-backend=false` or `-backend-config`.
auto_backend_args=()
if [[ "${tf_args[0]}" == "init" ]]; then
  has_backend_override=0
  if (( ${#tf_args[@]} > 1 )); then
    for arg in "${tf_args[@]:1}"; do
      case "$arg" in
        -backend=false|-backend-config|-backend-config=*|-h|-help|--help)
          has_backend_override=1
          break
          ;;
      esac
    done
  fi
  if (( has_backend_override == 0 )) && [[ -n "${TF_STATE_BUCKET:-}" && -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]]; then
    state_key="${TF_STATE_KEY:-pika/edge/terraform.tfstate}"
    auto_backend_args=(
      "-backend-config=bucket=${TF_STATE_BUCKET}"
      "-backend-config=key=${state_key}"
      "-backend-config=endpoints={s3=\"https://${CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com\"}"
    )
  fi
fi

final_tf_args=("${tf_args[0]}")
if (( ${#auto_backend_args[@]} > 0 )); then
  final_tf_args+=("${auto_backend_args[@]}")
fi
if (( ${#tf_args[@]} > 1 )); then
  final_tf_args+=("${tf_args[@]:1}")
fi

exec "$tf_bin" -chdir="$tf_dir" "${final_tf_args[@]}"
