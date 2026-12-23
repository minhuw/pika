#!/usr/bin/env bash
# Resumable 3-phase HMAC secret rotation across workers/pika-edge and workers/pika-conv
# with non-secret local checkpointing, cross-deploy lock, and Edge-aggregated
# GET /__internal/cloud-conv/auth-status fingerprint verification (RFC-010 §4.2.6).
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

tf_dir="$repo_root/deploy/terraform"
tf_bin="${TF_BIN:-}"
edge_dir="$repo_root/workers/pika-edge"
conv_dir="$repo_root/workers/pika-conv"
wrangler_bin="${WRANGLER_BIN:-wrangler}"
with_secrets_bin="$script_dir/with-secrets.sh"

state_dir="${PIKA_CLOUD_CONV_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/pika/cloud-conv}"
checkpoint_file=""
lock_file="${PIKA_CLOUD_CONV_ROTATION_LOCK_FILE:-}"
state_bucket="${PIKA_CLOUD_DEPLOY_STATE_BUCKET:-}"
state_bucket_cli_explicit=0
local_only=0
cf_api_base="${CLOUDFLARE_API_BASE_URL:-https://api.cloudflare.com/client/v4}"
cf_api_base="${cf_api_base%/}"
r2_key_ops_lock="_pika-ops/cloud-conv/cloud-conv-ops-lock.json"
r2_key_rotation_lock="_pika-ops/cloud-conv/rotation-lock.json"
r2_key_rotation_ckpt="_pika-ops/cloud-conv/rotation-checkpoint.json"
r2_key_deploy_lock="_pika-ops/cloud-conv/deploy-lock.json"
ops_lock_ttl_sec="${PIKA_CLOUD_OPS_LOCK_TTL_SEC:-${PIKA_DEPLOY_LOCK_TTL_SEC:-2700}}"
current_host="$(hostname 2>/dev/null || echo unknown)"
lease_id=""
lock_acquired_at_iso=""
lock_acquired_at_ms=""
remote_lock_etag=""
remote_ckpt_etag=""
remote_lock_released=0
remote_lock_released_etag=""
remote_lock_expired_deploy=0
remote_lock_expired_deploy_etag=""
remote_ckpt_released=0
remote_ckpt_released_etag=""
legacy_rot_lock_active=0
legacy_rot_lock_etag=""
legacy_rot_lock_body=""

edge_url="${PIKA_EDGE_URL:-}"
dwell_sec="${DWELL_SEC:-360}"
poll_attempts="${PIKA_ROTATE_POLL_ATTEMPTS:-5}"
poll_interval_sec="${PIKA_ROTATE_POLL_INTERVAL_SEC:-2}"
telemetry_check_cmd="${PIKA_ROTATE_TELEMETRY_CHECK_CMD:-}"

unsafe_test_dwell=0
skip_telemetry_gate=0
require_resume=0
status_only=0
dry_run=0
no_op=0

orig_args=()
if (( $# > 0 )); then
  orig_args=("$@")
fi

usage() {
  cat <<'EOF'
Usage: scripts/rotate-cloud-conv-secret.sh [options]

Performs a standalone, resumable 3-phase secret rotation of PIKA_CLOUD_CONV_SECRET
across workers/pika-edge and workers/pika-conv (RFC-010 §4.2.6):

  Phase 1 (Prepare):
    - Assert edge.sendKey == "primary", conv.sendKey == "primary", edge.primaryFp == conv.primaryFp
    - Put PIKA_CLOUD_CONV_SECRET_NEXT = N on BOTH Workers
    - Dwell >= DWELL_SEC (default 360s)
    - Assert edge.nextFp == conv.nextFp == fp(N)
  Phase 2 (Cutover):
    - Put PIKA_CLOUD_CONV_SEND_KEY = "next" on BOTH Workers
    - Dwell >= DWELL_SEC
    - Verify live /api/health status gate, sign GET /__internal/cloud-conv/auth-status
      strictly with Key-Id: next across 2 consecutive polls asserting
      edge.sendKey == "next" && conv.sendKey == "next" && proto == 1 && zero primary telemetry,
      and execute optional --telemetry-check-cmd gate before advancing to Phase 3
  Phase 3a (Promote PRIMARY):
    - Put PIKA_CLOUD_CONV_SECRET = N on BOTH Workers
    - Dwell >= DWELL_SEC
    - Assert edge.primaryFp == conv.primaryFp == fp(N)
  Phase 3b (Restore SEND_KEY):
    - Put PIKA_CLOUD_CONV_SEND_KEY = "primary" on BOTH Workers
    - Dwell >= DWELL_SEC
    - Sign GET /__internal/cloud-conv/auth-status with Key-Id: primary and assert
      edge.sendKey == "primary" && conv.sendKey == "primary"
  Phase 3c (Cleanup):
    - Run `wrangler secret delete PIKA_CLOUD_CONV_SECRET_NEXT </dev/null` on BOTH Workers
    - Assert edge.nextFp == null && conv.nextFp == null
    - Remove checkpoint and release cross-deploy lock via owner-fenced If-Match CAS

Options:
  --edge-url <url>             Base URL of pika-edge (or set PIKA_EDGE_URL / PIKA_CUSTOM_DOMAIN)
  --tf-bin <bin>               Terraform/OpenTofu binary for automatic r2_bucket_name lookup (default: $TF_BIN, terraform, tofu)
  --tf-dir <dir>               Terraform directory for automatic r2_bucket_name lookup (default: deploy/terraform)
  --edge-dir <dir>             Path to workers/pika-edge (default: workers/pika-edge)
  --conv-dir <dir>             Path to workers/pika-conv (default: workers/pika-conv)
  --wrangler-bin <bin>         Wrangler binary (default: $WRANGLER_BIN or wrangler)
  --state-dir <dir>            Directory for non-secret checkpoint & lock file
  --checkpoint-file <path>     Override checkpoint JSON file path
  --lock-file <path>           Override cross-deploy lock file path
  --state-bucket <bucket>      Shared Cloudflare R2 bucket for cross-machine atomic ops mutex lock & checkpoint
                               (default: $PIKA_CLOUD_DEPLOY_STATE_BUCKET, else Terraform output r2_bucket_name;
                               stores _pika-ops/cloud-conv/{cloud-conv-ops-lock,rotation-checkpoint}.json;
                               REQUIRED unless --local-only is explicitly passed for offline testing)
  --local-only                 Isolated offline mode only (refused in GitHub Actions CI): bypass remote R2 ops lock & checkpoint
  --telemetry-check-cmd <cmd>  Shell command run at Phase 2 outputting JSON proving zero remaining Key-Id: primary
                               traffic and bidirectional Key-Id: next (e.g. {"primaryKeyRequests":0,"bidirectionalNextOk":true});
                               REQUIRED unless live auth-status emits verified telemetry fields or --skip-telemetry-gate is passed
  --skip-telemetry-gate        Explicitly bypass Phase 2 telemetry proof with loud warning (operator verifies Cloudflare Logs manually)
  --dwell-sec <seconds>        Dwell duration per phase (default: $DWELL_SEC or 360; enforced >= 360)
  --unsafe-test-dwell          Allow --dwell-sec < 360 strictly for mocked offline unit tests
  --resume                     Require an existing checkpoint and resume from the last unfinished step
  --status                     Print checkpoint status and live auth-status without mutating secrets
  --dry-run                    Verify preconditions and print planned steps without mutating secrets
  --no-op                      Bypass local 1Password secret loading
  -h, --help                   Show this help text

Environment:
  PIKA_CLOUD_CONV_SECRET_NEW          Required new target HMAC secret (N); never written to disk
  PIKA_CLOUD_CONV_SECRET_OLD          Current/old PRIMARY HMAC secret (O); falls back to PIKA_CLOUD_CONV_SECRET
  PIKA_CLOUD_CONV_SECRET              Fallback env var for old PRIMARY secret (O)
  PIKA_EDGE_URL                       Base URL of pika-edge (e.g. https://pika.example.com)
  PIKA_CUSTOM_DOMAIN                  Fallback custom domain when PIKA_EDGE_URL is unset
  PIKA_BASE_PATH                      Optional mount path prefix when using PIKA_CUSTOM_DOMAIN
  DWELL_SEC                           Default phase dwell in seconds (>= 360 unless --unsafe-test-dwell)
  WRANGLER_BIN                        Wrangler binary override
  TF_BIN                              Terraform/OpenTofu binary override for r2_bucket_name lookup
  PIKA_CLOUD_CONV_STATE_DIR           Directory holding rotation-checkpoint.json and rotation.lock
  PIKA_CLOUD_CONV_ROTATION_LOCK_FILE  Override path to rotation.lock (shared with scripts/deploy-edge.sh)
  PIKA_CLOUD_DEPLOY_STATE_BUCKET      Shared R2 bucket for cross-machine rotation lock & checkpoint (defaults to Terraform r2_bucket_name)
  PIKA_ROTATE_TELEMETRY_CHECK_CMD     Optional Phase 2 telemetry gate command (must exit 0 before Phase 3)
  CLOUDFLARE_ACCOUNT_ID               Cloudflare Account ID (required when shared R2 state bucket is active)
  CLOUDFLARE_API_TOKEN                Cloudflare API token with R2 edit scope (required when shared R2 state bucket is active)
  CLOUDFLARE_API_BASE_URL             Override Cloudflare API base URL (default: https://api.cloudflare.com/client/v4)
EOF
}

die() {
  echo "rotate-cloud-conv-secret: $*" >&2
  exit 1
}

require_arg() {
  local flag="$1"
  local remaining="$2"
  if (( remaining < 2 )); then
    echo "rotate-cloud-conv-secret: missing value for $flag" >&2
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
    --edge-url)
      require_arg "$1" "$#"
      edge_url="$2"
      shift 2
      ;;
    --edge-url=*)
      edge_url="${1#*=}"
      [[ -n "$edge_url" ]] || die "missing value for --edge-url"
      shift
      ;;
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
    --edge-dir)
      require_arg "$1" "$#"
      edge_dir="$2"
      shift 2
      ;;
    --edge-dir=*)
      edge_dir="${1#*=}"
      [[ -n "$edge_dir" ]] || die "missing value for --edge-dir"
      shift
      ;;
    --conv-dir)
      require_arg "$1" "$#"
      conv_dir="$2"
      shift 2
      ;;
    --conv-dir=*)
      conv_dir="${1#*=}"
      [[ -n "$conv_dir" ]] || die "missing value for --conv-dir"
      shift
      ;;
    --wrangler-bin)
      require_arg "$1" "$#"
      wrangler_bin="$2"
      shift 2
      ;;
    --wrangler-bin=*)
      wrangler_bin="${1#*=}"
      [[ -n "$wrangler_bin" ]] || die "missing value for --wrangler-bin"
      shift
      ;;
    --state-dir)
      require_arg "$1" "$#"
      state_dir="$2"
      shift 2
      ;;
    --state-dir=*)
      state_dir="${1#*=}"
      [[ -n "$state_dir" ]] || die "missing value for --state-dir"
      shift
      ;;
    --checkpoint-file)
      require_arg "$1" "$#"
      checkpoint_file="$2"
      shift 2
      ;;
    --checkpoint-file=*)
      checkpoint_file="${1#*=}"
      [[ -n "$checkpoint_file" ]] || die "missing value for --checkpoint-file"
      shift
      ;;
    --lock-file)
      require_arg "$1" "$#"
      lock_file="$2"
      shift 2
      ;;
    --lock-file=*)
      lock_file="${1#*=}"
      [[ -n "$lock_file" ]] || die "missing value for --lock-file"
      shift
      ;;
    --state-bucket)
      require_arg "$1" "$#"
      state_bucket="$2"
      state_bucket_cli_explicit=1
      shift 2
      ;;
    --state-bucket=*)
      state_bucket="${1#*=}"
      [[ -n "$state_bucket" ]] || die "missing value for --state-bucket"
      state_bucket_cli_explicit=1
      shift
      ;;
    --local-only)
      local_only=1
      shift
      ;;
    --telemetry-check-cmd)
      require_arg "$1" "$#"
      telemetry_check_cmd="$2"
      shift 2
      ;;
    --telemetry-check-cmd=*)
      telemetry_check_cmd="${1#*=}"
      [[ -n "$telemetry_check_cmd" ]] || die "missing value for --telemetry-check-cmd"
      shift
      ;;
    --skip-telemetry-gate)
      skip_telemetry_gate=1
      shift
      ;;
    --dwell-sec)
      require_arg "$1" "$#"
      dwell_sec="$2"
      shift 2
      ;;
    --dwell-sec=*)
      dwell_sec="${1#*=}"
      [[ -n "$dwell_sec" ]] || die "missing value for --dwell-sec"
      shift
      ;;
    --unsafe-test-dwell)
      unsafe_test_dwell=1
      shift
      ;;
    --resume)
      require_resume=1
      shift
      ;;
    --status)
      status_only=1
      shift
      ;;
    --dry-run)
      dry_run=1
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
    *)
      echo "rotate-cloud-conv-secret: unknown option: $1" >&2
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
    exec "$with_secrets_bin" --scope cloudflare --env-file "$op_env_file" -- "$script_dir/rotate-cloud-conv-secret.sh" ${orig_args[@]+"${orig_args[@]}"}
  fi
fi

if [[ -z "$checkpoint_file" ]]; then
  checkpoint_file="$state_dir/rotation-checkpoint.json"
fi
if [[ -z "$lock_file" ]]; then
  lock_file="$state_dir/rotation.lock"
fi

# Validate dwell duration (>= 360s unless explicit --unsafe-test-dwell).
if [[ ! "$dwell_sec" =~ ^[0-9]+$ ]]; then
  die "DWELL_SEC / --dwell-sec must be a non-negative integer (got '$dwell_sec')"
fi
if (( dwell_sec < 360 )); then
  if (( unsafe_test_dwell == 0 )); then
    die "refusing DWELL_SEC=${dwell_sec} (< 360s): RFC-010 §4.2.6 requires dwell >= max(300, max_delay) + 60s (>= 360s) per phase to avoid active/deferred DO auth skew. Pass --unsafe-test-dwell ONLY in mocked offline tests."
  fi
  echo "rotate-cloud-conv-secret: WARNING: --unsafe-test-dwell enabled (dwell=${dwell_sec}s < 360s); for mocked tests only" >&2
fi

if [[ ! "$poll_attempts" =~ ^[0-9]+$ ]] || (( poll_attempts < 1 )); then
  die "PIKA_ROTATE_POLL_ATTEMPTS must be an integer >= 1"
fi
if [[ ! "$poll_interval_sec" =~ ^[0-9]+$ ]]; then
  die "PIKA_ROTATE_POLL_INTERVAL_SEC must be a non-negative integer"
fi
if [[ ! "$ops_lock_ttl_sec" =~ ^[0-9]+$ ]] || (( ops_lock_ttl_sec < 1 )); then
  die "PIKA_CLOUD_OPS_LOCK_TTL_SEC must be a positive integer >= 1 (got '$ops_lock_ttl_sec')"
fi
if (( local_only == 1 )); then
  if is_truthy "${GITHUB_ACTIONS:-}"; then
    die "--local-only is forbidden in GitHub Actions CI (shared remote R2 mutex lock is mandatory in CI)"
  fi
  if (( state_bucket_cli_explicit == 1 )); then
    die "cannot combine --local-only with explicit --state-bucket"
  fi
  state_bucket=""
  echo "rotate-cloud-conv-secret: WARNING: --local-only enabled; skipping shared remote R2 mutex lock and checkpoint (isolated offline mode only — NOT safe for production/CI)" >&2
fi

# Resolve Edge URL.
if [[ -z "$edge_url" && -n "${PIKA_CUSTOM_DOMAIN:-}" ]]; then
  norm_bp="${PIKA_BASE_PATH:-/}"
  if [[ "$norm_bp" == "/" ]]; then
    norm_bp=""
  else
    norm_bp="${norm_bp%/}"
    if [[ -n "$norm_bp" && "$norm_bp" != /* ]]; then
      norm_bp="/$norm_bp"
    fi
  fi
  edge_url="https://${PIKA_CUSTOM_DOMAIN}${norm_bp}"
fi
edge_url="${edge_url%/}"

[[ -n "$edge_url" ]] || die "missing Edge Worker URL (pass --edge-url or set PIKA_EDGE_URL / PIKA_CUSTOM_DOMAIN)"
command -v curl >/dev/null 2>&1 || die "'curl' not found in PATH"
command -v node >/dev/null 2>&1 || die "'node' not found in PATH"

if (( status_only == 0 && dry_run == 0 )); then
  command -v "$wrangler_bin" >/dev/null 2>&1 || die "'$wrangler_bin' not found in PATH (install Wrangler or set WRANGLER_BIN)"
  [[ -d "$edge_dir" ]] || die "Edge Worker directory not found: $edge_dir"
  [[ -d "$conv_dir" ]] || die "Conv Worker directory not found: $conv_dir"
fi

r2_tmp_file=""
r2_hdr_tmp=""
dryrun_ckpt_tmp=""
stage_lock_tmp=""
stage_ckpt_tmp=""
cleanup_tmp() {
  local f
  for f in "$r2_tmp_file" "$r2_hdr_tmp" "$dryrun_ckpt_tmp" "$stage_lock_tmp" "$stage_ckpt_tmp"; do
    if [[ -n "$f" && -f "$f" ]]; then
      rm -f "$f"
    fi
  done
}
trap cleanup_tmp EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Astra P1-06 + Opus P2-12: Require a usable shared remote R2 state bucket unless explicit --local-only is passed.
# Default STATE_BUCKET automatically from Terraform output `r2_bucket_name`, failing closed if missing or unreadable!
if [[ -z "$state_bucket" ]] && (( local_only == 0 )); then
  if [[ -z "${AWS_ACCESS_KEY_ID:-}" && -n "${R2_ACCESS_KEY_ID:-}" ]]; then
    export AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
  fi
  if [[ -z "${AWS_SECRET_ACCESS_KEY:-}" && -n "${R2_SECRET_ACCESS_KEY:-}" ]]; then
    export AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
  fi
  detected_tf_bin="$tf_bin"
  if [[ -z "$detected_tf_bin" ]]; then
    if command -v terraform >/dev/null 2>&1; then
      detected_tf_bin="terraform"
    elif command -v tofu >/dev/null 2>&1; then
      detected_tf_bin="tofu"
    fi
  fi
  tf_lookup_err=""
  if [[ -z "$detected_tf_bin" ]]; then
    tf_lookup_err="neither 'terraform' nor 'tofu' found in PATH"
  elif ! command -v "$detected_tf_bin" >/dev/null 2>&1; then
    tf_lookup_err="Terraform binary '${detected_tf_bin}' not found"
  elif [[ ! -d "$tf_dir" ]]; then
    tf_lookup_err="Terraform directory '${tf_dir}' not found"
  elif [[ -z "$tf_bin" && ! -d "$tf_dir/.terraform" && ! -f "$tf_dir/terraform.tfstate" ]]; then
    tf_lookup_err="Terraform directory '${tf_dir}' is not initialized (no .terraform or terraform.tfstate)"
  else
    tf_err_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-tf-err.XXXXXX")"
    tf_rc=0
    tf_r2_bucket="$("$detected_tf_bin" -chdir="$tf_dir" output -raw r2_bucket_name 2>"$tf_err_tmp")" || tf_rc=$?
    tf_err_text="$(tr '\n' ' ' < "$tf_err_tmp" | head -c 200 || true)"
    rm -f "$tf_err_tmp"
    if (( tf_rc != 0 )); then
      tf_lookup_err="'${detected_tf_bin} -chdir=${tf_dir} output -raw r2_bucket_name' exited ${tf_rc}: ${tf_err_text:-failed}"
    elif [[ -z "$tf_r2_bucket" || "$tf_r2_bucket" == "null" ]]; then
      tf_lookup_err="Terraform output 'r2_bucket_name' was empty or null"
    else
      state_bucket="$tf_r2_bucket"
      echo "rotate-cloud-conv-secret: defaulted shared R2 state bucket from Terraform output r2_bucket_name='${state_bucket}'"
    fi
  fi

  if [[ -z "$state_bucket" ]]; then
    die "refusing secret rotation without shared remote R2 state bucket: --state-bucket / PIKA_CLOUD_DEPLOY_STATE_BUCKET is unset and Terraform lookup failed (${tf_lookup_err}). Pass --state-bucket <bucket>, configure Terraform state, or pass --local-only strictly for isolated offline testing."
  fi
fi

lease_id="$(node --input-type=module -e 'import crypto from "node:crypto"; process.stdout.write(crypto.randomBytes(8).toString("hex"));')"

extract_etag_from_headers() {
  local hdr_file="$1"
  local line="" etag=""
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    case "$line" in
      [Ee][Tt][Aa][Gg]:*)
        etag="${line#*:}"
        etag="${etag#"${etag%%[![:space:]]*}"}"
        etag="${etag%"${etag##*[![:space:]]}"}"
        ;;
    esac
  done < "$hdr_file"
  printf '%s' "$etag"
}

format_etag_for_if_match() {
  local raw="${1:-}"
  raw="${raw//$'\r'/}"
  raw="${raw//$'\n'/}"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  [[ -n "$raw" ]] || return 0
  if [[ ( "$raw" == \"*\" ) || ( "$raw" == W/\"*\" ) ]]; then
    printf '%s' "$raw"
  else
    raw="${raw//\"/}"
    raw="${raw//\\/}"
    printf '"%s"' "$raw"
  fi
}

r2_state_validate_bucket_and_creds() {
  local bucket="$1"
  [[ -n "$bucket" ]] || die "shared R2 state bucket name is empty"
  if [[ ! "$bucket" =~ ^[a-zA-Z0-9._-]+$ ]] || [[ "$bucket" == *".."* ]]; then
    die "invalid R2 state bucket name: '${bucket}'"
  fi
  [[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]] || die "CLOUDFLARE_ACCOUNT_ID is required when shared R2 state bucket '${bucket}' is active"
  [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || die "CLOUDFLARE_API_TOKEN is required when shared R2 state bucket '${bucket}' is active"
}

R2_OBJ_STATUS=""
R2_OBJ_BODY=""
R2_OBJ_ETAG=""
R2_OBJ_ERR=""
r2_state_get_object() {
  local bucket="$1"
  local key="$2"
  R2_OBJ_STATUS="error"
  R2_OBJ_BODY=""
  R2_OBJ_ETAG=""
  R2_OBJ_ERR=""

  local obj_url="${cf_api_base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${bucket}/objects/${key}"
  r2_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-r2-get.XXXXXX")"
  r2_hdr_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-r2-hdr.XXXXXX")"
  local http_code=""
  local curl_rc=0
  http_code="$(
    printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" \
      | curl -sS --max-time 30 -K - -D "$r2_hdr_tmp" -o "$r2_tmp_file" -w '%{http_code}' "$obj_url"
  )" || curl_rc=$?

  if (( curl_rc != 0 )); then
    rm -f "$r2_tmp_file" "$r2_hdr_tmp"
    r2_tmp_file=""
    r2_hdr_tmp=""
    R2_OBJ_ERR="network failure reading R2 object '${bucket}/${key}' (curl exit ${curl_rc})"
    return 0
  fi

  local verdict=""
  verdict="$(
    HTTP_CODE="$http_code" BODY_FILE="$r2_tmp_file" node --input-type=module -e '
      import fs from "node:fs";
      const code = Number(process.env.HTTP_CODE);
      const body = fs.readFileSync(process.env.BODY_FILE, "utf8");
      const trimmed = body.trim();
      let parsed = null;
      if (trimmed.startsWith("{")) {
        try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
      }
      const isNoSuchKey = (obj) =>
        Boolean(
          obj &&
            obj.success === false &&
            Array.isArray(obj.errors) &&
            obj.errors.some((e) => Number(e?.code) === 10007),
        );
      if (code === 200) {
        if (parsed && parsed.success === false && Array.isArray(parsed.errors)) {
          if (isNoSuchKey(parsed)) {
            process.stdout.write("missing");
          } else {
            process.stdout.write(`error:HTTP 200 with success=false (${JSON.stringify(parsed.errors)})`);
          }
        } else {
          process.stdout.write("found");
        }
        process.exit(0);
      }
      if (code === 404) {
        if (isNoSuchKey(parsed)) {
          process.stdout.write("missing");
        } else {
          process.stdout.write(`error:HTTP 404 without R2 NoSuchKey code 10007 (body=${trimmed.slice(0, 200)})`);
        }
        process.exit(0);
      }
      process.stdout.write(`error:HTTP ${code} (body=${trimmed.slice(0, 200)})`);
    '
  )"

  if [[ "$verdict" == "found" ]]; then
    R2_OBJ_STATUS="found"
    R2_OBJ_BODY="$(cat "$r2_tmp_file" 2>/dev/null || true)"
    R2_OBJ_ETAG="$(format_etag_for_if_match "$(extract_etag_from_headers "$r2_hdr_tmp")")"
  elif [[ "$verdict" == "missing" ]]; then
    R2_OBJ_STATUS="missing"
  else
    R2_OBJ_STATUS="error"
    R2_OBJ_ERR="${verdict#error:}"
  fi

  rm -f "$r2_tmp_file" "$r2_hdr_tmp"
  r2_tmp_file=""
  r2_hdr_tmp=""
  return 0
}

# Conditional R2 PUT: cond_mode = "create" (If-None-Match: *) | "match" (If-Match: "<etag>").
# Sets R2_PUT_ETAG on success; dies immediately on 412 Precondition Failed or any error.
R2_PUT_ETAG=""
r2_state_put_file_conditional() {
  local bucket="$1"
  local key="$2"
  local src_file="$3"
  local cond_mode="$4"
  local cond_etag="${5:-}"
  R2_PUT_ETAG=""

  r2_state_validate_bucket_and_creds "$bucket"
  local cond_header_args=()
  if [[ "$cond_mode" == "create" ]]; then
    cond_header_args=(-H "If-None-Match: *")
  elif [[ "$cond_mode" == "match" ]]; then
    local norm_etag
    norm_etag="$(format_etag_for_if_match "$cond_etag")"
    [[ -n "$norm_etag" ]] || die "missing ETag for conditional If-Match PUT on '${bucket}/${key}'"
    cond_header_args=(-H "If-Match: ${norm_etag}")
  else
    die "invalid conditional PUT mode '${cond_mode}'"
  fi

  local obj_url="${cf_api_base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${bucket}/objects/${key}"
  r2_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-r2-put.XXXXXX")"
  r2_hdr_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-r2-put-hdr.XXXXXX")"
  local http_code=""
  local curl_rc=0
  http_code="$(
    printf 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "$CLOUDFLARE_API_TOKEN" \
      | curl -sS --max-time 30 -K - "${cond_header_args[@]}" -D "$r2_hdr_tmp" -X PUT --data-binary "@${src_file}" -o "$r2_tmp_file" -w '%{http_code}' "$obj_url"
  )" || curl_rc=$?
  local resp_body
  resp_body="$(cat "$r2_tmp_file" 2>/dev/null || true)"
  local hdr_etag=""
  hdr_etag="$(extract_etag_from_headers "$r2_hdr_tmp")"
  rm -f "$r2_tmp_file" "$r2_hdr_tmp"
  r2_tmp_file=""
  r2_hdr_tmp=""

  if (( curl_rc != 0 )); then
    die "failed to write remote R2 state '${bucket}/${key}' (curl exit ${curl_rc})"
  fi
  if [[ "$http_code" == "412" ]]; then
    die "conditional R2 write failed for '${bucket}/${key}': HTTP 412 Precondition Failed (${cond_mode}; concurrent rotation or lock contention detected)"
  fi

  local put_parsed=""
  put_parsed="$(
    HTTP_CODE="$http_code" BODY="$resp_body" HDR_ETAG="$hdr_etag" node --input-type=module -e '
      const code = Number(process.env.HTTP_CODE);
      const trimmed = (process.env.BODY ?? "").trim();
      let parsed = null;
      if (trimmed.startsWith("{")) {
        try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
      }
      if ((code === 200 || code === 201 || code === 204) && !(parsed && parsed.success === false)) {
        const etag = (process.env.HDR_ETAG || parsed?.result?.etag || "").trim();
        process.stdout.write(`ok\n${etag}`);
      } else {
        process.stdout.write(`err\nHTTP ${code} (${trimmed.slice(0, 200)})`);
      }
    '
  )"
  local p_st="" p_val=""
  {
    IFS= read -r p_st || true
    IFS= read -r p_val || true
  } <<< "$put_parsed"
  if [[ "$p_st" != "ok" ]]; then
    die "failed to write remote R2 state '${bucket}/${key}': ${p_val}"
  fi
  R2_PUT_ETAG="$(format_etag_for_if_match "$p_val")"
}

# Helper: write owner-fenced released tombstone (`{"state":"released","op":"rotate","leaseId":"<id>","releasedAt":<ms>}`)
# via conditional PUT If-Match (Cloudflare R2 does not support conditional DELETE If-Match).
r2_state_write_released_tombstone() {
  local bucket="$1"
  local key="$2"
  local cond_etag="$3"
  local tomb_tmp
  tomb_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-tomb.XXXXXX")"
  chmod 600 "$tomb_tmp"
  LOCK_LEASE="$lease_id" TOMB_FILE="$tomb_tmp" node --input-type=module -e '
    import fs from "node:fs";
    const nowMs = Date.now();
    const payload = {
      version: 1,
      state: "released",
      op: "rotate",
      leaseId: process.env.LOCK_LEASE,
      releasedAt: nowMs,
      releasedAtIso: new Date(nowMs).toISOString(),
    };
    fs.writeFileSync(process.env.TOMB_FILE, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  '
  r2_state_put_file_conditional "$bucket" "$key" "$tomb_tmp" "match" "$cond_etag"
  rm -f "$tomb_tmp"
}

r2_json_is_released() {
  local body="$1"
  local st=""
  st="$(
    BODY="$body" node --input-type=module -e '
      try {
        const d = JSON.parse(process.env.BODY);
        process.stdout.write(d && typeof d === "object" && d.state === "released" ? "released" : "active");
      } catch {
        process.stdout.write("active");
      }
    '
  )"
  [[ "$st" == "released" ]]
}

if [[ -n "$state_bucket" ]]; then
  r2_state_validate_bucket_and_creds "$state_bucket"
fi

# Non-secret 12-hex SHA-256 fingerprint (secret passed strictly via env, never argv).
secret_fingerprint() {
  local secret_val="$1"
  SECRET_VAL="$secret_val" node --input-type=module -e '
    import crypto from "node:crypto";
    process.stdout.write(
      crypto.createHash("sha256").update(process.env.SECRET_VAL ?? "", "utf8").digest("hex").slice(0, 12),
    );
  '
}

# RFC-010 §4.1.4 UTF-8-length-prefixed HMAC-SHA256 for GET /__internal/cloud-conv/auth-status.
sign_auth_status_hmac() {
  local secret_val="$1"
  local key_id="$2"
  local ts_ms="$3"
  SECRET_VAL="$secret_val" KEY_ID="$key_id" TS_MS="$ts_ms" node --input-type=module -e '
    import crypto from "node:crypto";
    const msg = [
      "pika-cloud-conv/v1",
      "c2e",
      process.env.KEY_ID,
      process.env.TS_MS,
      "0:",
      "0:",
      "GET",
      "/__internal/cloud-conv/auth-status",
      "0:",
    ].join("\n");
    process.stdout.write(
      crypto.createHmac("sha256", Buffer.from(process.env.SECRET_VAL ?? "", "utf8")).update(msg, "utf8").digest("hex"),
    );
  '
}

# Call GET ${edge_url}/__internal/cloud-conv/auth-status with an exact (key_id, secret).
# Sets global AUTH_STATUS_CODE and AUTH_STATUS_BODY.
AUTH_STATUS_CODE=""
AUTH_STATUS_BODY=""
call_auth_status_once() {
  local key_id="$1"
  local secret_val="$2"
  local status_url="${edge_url}/__internal/cloud-conv/auth-status"
  local ts_ms
  ts_ms="$(node -e 'process.stdout.write(String(Date.now()))')"
  local sig
  sig="$(sign_auth_status_hmac "$secret_val" "$key_id" "$ts_ms")"

  local body_tmp
  body_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-status.XXXXXX")"
  local curl_rc=0
  AUTH_STATUS_CODE="$(
    cat <<EOF | curl -sS --max-time 20 -K - -o "$body_tmp" -w '%{http_code}' "$status_url"
header = "X-Pika-Cloud-Conv-Proto: 1"
header = "X-Pika-Cloud-Conv-Key-Id: ${key_id}"
header = "X-Pika-Cloud-Conv-Timestamp: ${ts_ms}"
header = "X-Pika-Cloud-Conv-Token: ${sig}"
header = "Accept: application/json"
EOF
  )" || curl_rc=$?
  AUTH_STATUS_BODY="$(cat "$body_tmp" 2>/dev/null || true)"
  rm -f "$body_tmp"

  if (( curl_rc != 0 )); then
    AUTH_STATUS_CODE="000"
    return 1
  fi
  return 0
}

# Fetch auth-status trying active NEXT or PRIMARY secrets so resume works across any crash point
# (including mid-Phase 3a when Edge PRIMARY=N while Conv PRIMARY=O and NEXT=N!).
# Sets global AUTH_STATUS_BODY and AUTH_STATUS_KEY_USED.
AUTH_STATUS_KEY_USED=""
AUTH_STATUS_LAST_ERR=""
fetch_auth_status_any() {
  local old_s="$1"
  local new_s="$2"
  AUTH_STATUS_LAST_ERR=""

  # Try order: (next, N), (primary, N), (primary, O)
  local idx
  for idx in 1 2 3; do
    local k_id=""
    local s_val=""
    case "$idx" in
      1) k_id="next"; s_val="$new_s" ;;
      2) k_id="primary"; s_val="$new_s" ;;
      3) k_id="primary"; s_val="$old_s" ;;
    esac
    [[ -n "$s_val" ]] || continue

    if ! call_auth_status_once "$k_id" "$s_val"; then
      AUTH_STATUS_LAST_ERR="network failure calling ${edge_url}/__internal/cloud-conv/auth-status"
      return 1
    fi
    if [[ "$AUTH_STATUS_CODE" == "200" ]]; then
      AUTH_STATUS_KEY_USED="$k_id"
      return 0
    elif [[ "$AUTH_STATUS_CODE" == "401" ]]; then
      AUTH_STATUS_LAST_ERR="HTTP 401 with key_id=${k_id}"
      continue
    else
      AUTH_STATUS_LAST_ERR="unexpected HTTP ${AUTH_STATUS_CODE} from ${edge_url}/__internal/cloud-conv/auth-status: ${AUTH_STATUS_BODY:0:200}"
      return 1
    fi
  done

  AUTH_STATUS_LAST_ERR="failed to authenticate to ${edge_url}/__internal/cloud-conv/auth-status with active PRIMARY or NEXT (${AUTH_STATUS_LAST_ERR:-no secrets provided})"
  return 1
}

# Fetch auth-status strictly signed with ONE exact (key_id, secret) (used to prove cutover/promotion).
fetch_auth_status_strict() {
  local key_id="$1"
  local secret_val="$2"
  if ! call_auth_status_once "$key_id" "$secret_val"; then
    return 1
  fi
  if [[ "$AUTH_STATUS_CODE" != "200" ]]; then
    return 1
  fi
  AUTH_STATUS_KEY_USED="$key_id"
  return 0
}

# Read a boolean step flag from the checkpoint JSON ("true" or "false").
ckpt_get_step() {
  local step_name="$1"
  CKPT="$checkpoint_file" STEP="$step_name" node --input-type=module -e '
    import fs from "node:fs";
    const c = JSON.parse(fs.readFileSync(process.env.CKPT, "utf8"));
    process.stdout.write(c?.steps?.[process.env.STEP] === true ? "true" : "false");
  '
}

# Read a top-level string field from the checkpoint JSON.
ckpt_get_field() {
  local field_name="$1"
  CKPT="$checkpoint_file" FIELD="$field_name" node --input-type=module -e '
    import fs from "node:fs";
    const c = JSON.parse(fs.readFileSync(process.env.CKPT, "utf8"));
    const v = c?.[process.env.FIELD];
    process.stdout.write(v == null ? "" : String(v));
  '
}

# Helper: verify shared remote R2 ops lock ownership (active state + op=="rotate" + leaseId + tracked ETag)
# and return current normalized ETag.
REMOTE_VERIFIED_ETAG=""
verify_remote_lock_ownership() {
  local bucket="$1"
  REMOTE_VERIFIED_ETAG=""
  r2_state_get_object "$bucket" "$r2_key_ops_lock"
  if [[ "$R2_OBJ_STATUS" != "found" ]]; then
    die "owner-fenced lock check failed for '${bucket}/${r2_key_ops_lock}': object missing or unreadable (${R2_OBJ_STATUS}: ${R2_OBJ_ERR})"
  fi
  if [[ -z "$R2_OBJ_ETAG" ]]; then
    die "owner-fenced lock check failed for '${bucket}/${r2_key_ops_lock}': missing ETag header"
  fi
  if r2_json_is_released "$R2_OBJ_BODY"; then
    die "owner-fenced lock check failed for '${bucket}/${r2_key_ops_lock}': lock was already released externally"
  fi
  local meta=""
  meta="$(
    BODY="$R2_OBJ_BODY" node --input-type=module -e '
      try {
        const d = JSON.parse(process.env.BODY);
        process.stdout.write(`${String(d?.op ?? "")}\t${String(d?.leaseId ?? "")}`);
      } catch {
        process.stdout.write("\t");
      }
    '
  )"
  local cur_op="" cur_lease=""
  IFS=$'\t' read -r cur_op cur_lease <<< "$meta"
  if [[ "$cur_op" != "rotate" ]]; then
    die "owner-fenced lock check failed for '${bucket}/${r2_key_ops_lock}': op mismatch (expected=rotate, observed=${cur_op:-<unset>})"
  fi
  if [[ "$cur_lease" != "$lease_id" ]]; then
    die "owner-fenced lock check failed for '${bucket}/${r2_key_ops_lock}': leaseId mismatch (expected=${lease_id}, observed=${cur_lease}); another process took over the ops lock"
  fi
  if [[ -n "$remote_lock_etag" && "$R2_OBJ_ETAG" != "$remote_lock_etag" ]]; then
    die "owner-fenced lock check failed for '${bucket}/${r2_key_ops_lock}': ETag drift (expected=${remote_lock_etag}, observed=${R2_OBJ_ETAG})"
  fi
  REMOTE_VERIFIED_ETAG="$R2_OBJ_ETAG"
}

# Helper: check legacy deploy-lock.json is not active (backward-compat migration check).
check_legacy_deploy_lock() {
  local bucket="$1"
  r2_state_get_object "$bucket" "$r2_key_deploy_lock"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "failed to read legacy remote deploy lock from R2 bucket '${bucket}' (${R2_OBJ_ERR}); refusing to mutate secrets while remote state is unreadable"
  elif [[ "$R2_OBJ_STATUS" == "found" ]] && ! r2_json_is_released "$R2_OBJ_BODY"; then
    die "refusing secret rotation: active legacy remote deploy lock exists in R2 bucket '${bucket}' (${r2_key_deploy_lock}); wait for deploy to finish before rotating secrets"
  fi
}

# Atomically acquire or take over non-secret lock file (mode 0600) and shared remote R2 ops mutex
# (`_pika-ops/cloud-conv/cloud-conv-ops-lock.json`, op="rotate") with conditional R2 PUT.
# cond_mode: "create" (If-None-Match: *) | "match" (If-Match: cond_etag)
acquire_or_takeover_lock_file() {
  local phase_label="$1"
  local old_fp_val="$2"
  local new_fp_val="$3"
  local cond_mode="$4"
  local cond_etag="${5:-}"
  mkdir -p "$(dirname "$lock_file")"
  stage_lock_tmp="$(mktemp "$(dirname "$lock_file")/.rotation.lock.tmp.XXXXXX")"
  chmod 600 "$stage_lock_tmp"
  local now_meta=""
  now_meta="$(
    LOCK_TMP="$stage_lock_tmp" LOCK_PID="$$" LOCK_HOST="$current_host" LOCK_LEASE="$lease_id" LOCK_PHASE="$phase_label" OLD_FP="$old_fp_val" NEW_FP="$new_fp_val" TTL_SEC="$ops_lock_ttl_sec" ACQ_ISO="$lock_acquired_at_iso" ACQ_MS="$lock_acquired_at_ms" node --input-type=module -e '
      import fs from "node:fs";
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const acqMs = process.env.ACQ_MS ? Number(process.env.ACQ_MS) : nowMs;
      const acqIso = process.env.ACQ_ISO || nowIso;
      const expMs = nowMs + Number(process.env.TTL_SEC) * 1000;
      const expIso = new Date(expMs).toISOString();
      const payload = {
        version: 1,
        state: "active",
        op: "rotate",
        pid: Number(process.env.LOCK_PID),
        host: process.env.LOCK_HOST,
        leaseId: process.env.LOCK_LEASE,
        phase: process.env.LOCK_PHASE,
        oldFp: process.env.OLD_FP || null,
        newFp: process.env.NEW_FP,
        acquiredAt: acqIso,
        acquiredAtMs: acqMs,
        expiresAt: expIso,
        expiresAtMs: expMs,
        updatedAt: nowIso,
      };
      fs.writeFileSync(process.env.LOCK_TMP, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      process.stdout.write(`${acqIso}\t${acqMs}`);
    '
  )"
  IFS=$'\t' read -r lock_acquired_at_iso lock_acquired_at_ms <<< "$now_meta"
  if [[ -n "$state_bucket" ]]; then
    r2_state_put_file_conditional "$state_bucket" "$r2_key_ops_lock" "$stage_lock_tmp" "$cond_mode" "$cond_etag"
    remote_lock_etag="$R2_PUT_ETAG"
    if [[ -z "$remote_lock_etag" ]]; then
      r2_state_get_object "$state_bucket" "$r2_key_ops_lock"
      if [[ "$R2_OBJ_STATUS" != "found" || -z "$R2_OBJ_ETAG" ]]; then
        die "acquired shared remote ops lock '${state_bucket}/${r2_key_ops_lock}' but could not obtain ETag"
      fi
      remote_lock_etag="$R2_OBJ_ETAG"
    fi
    # Post-acquire migration defense-in-depth: re-check legacy deploy-lock.json.
    check_legacy_deploy_lock "$state_bucket"
  fi
  mv -f "$stage_lock_tmp" "$lock_file"
  stage_lock_tmp=""
}

# Atomically initialize non-secret checkpoint JSON (mode 0600) and mirror to shared remote R2 state
# via If-None-Match: * (when missing) or If-Match: "<etag>" (when overwriting a released tombstone).
init_checkpoint() {
  local old_fp_val="$1"
  local new_fp_val="$2"
  mkdir -p "$(dirname "$checkpoint_file")"
  stage_ckpt_tmp="$(mktemp "$(dirname "$checkpoint_file")/.rotation-ckpt.tmp.XXXXXX")"
  chmod 600 "$stage_ckpt_tmp"
  CKPT_TMP="$stage_ckpt_tmp" EDGE_URL="$edge_url" OLD_FP="$old_fp_val" NEW_FP="$new_fp_val" DWELL="$dwell_sec" LOCK_LEASE="$lease_id" node --input-type=module -e '
    import fs from "node:fs";
    const now = new Date().toISOString();
    const payload = {
      version: 1,
      state: "active",
      leaseId: process.env.LOCK_LEASE,
      edgeUrl: process.env.EDGE_URL,
      oldFp: process.env.OLD_FP || null,
      newFp: process.env.NEW_FP,
      dwellSec: Number(process.env.DWELL),
      startedAt: now,
      updatedAt: now,
      phase: "phase1",
      steps: {
        phase1_edge_next_put: false,
        phase1_conv_next_put: false,
        phase1_verified: false,
        phase2_edge_send_key_next: false,
        phase2_conv_send_key_next: false,
        phase2_verified: false,
        phase3a_edge_primary_put: false,
        phase3a_conv_primary_put: false,
        phase3a_verified: false,
        phase3b_edge_send_key_primary: false,
        phase3b_conv_send_key_primary: false,
        phase3b_verified: false,
        phase3c_edge_next_delete: false,
        phase3c_conv_next_delete: false,
        phase3c_verified: false,
      },
    };
    fs.writeFileSync(process.env.CKPT_TMP, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  '
  if [[ -n "$state_bucket" ]]; then
    if (( remote_ckpt_released == 1 )); then
      r2_state_put_file_conditional "$state_bucket" "$r2_key_rotation_ckpt" "$stage_ckpt_tmp" "match" "$remote_ckpt_released_etag"
    else
      r2_state_put_file_conditional "$state_bucket" "$r2_key_rotation_ckpt" "$stage_ckpt_tmp" "create" ""
    fi
    remote_ckpt_etag="$R2_PUT_ETAG"
    if [[ -z "$remote_ckpt_etag" ]]; then
      r2_state_get_object "$state_bucket" "$r2_key_rotation_ckpt"
      if [[ "$R2_OBJ_STATUS" != "found" || -z "$R2_OBJ_ETAG" ]]; then
        die "created remote rotation checkpoint '${state_bucket}/${r2_key_rotation_ckpt}' but could not obtain ETag"
      fi
      remote_ckpt_etag="$R2_OBJ_ETAG"
    fi
  fi
  mv -f "$stage_ckpt_tmp" "$checkpoint_file"
  stage_ckpt_tmp=""
}

# Owner-fenced step completion: verifies leaseId + ETag on shared remote ops lock & checkpoint and updates both with If-Match.
mark_step_done() {
  local phase_label="$1"
  local step_name="$2"
  mkdir -p "$(dirname "$checkpoint_file")" "$(dirname "$lock_file")"
  stage_ckpt_tmp="$(mktemp "$(dirname "$checkpoint_file")/.rotation-ckpt.tmp.XXXXXX")"
  stage_lock_tmp="$(mktemp "$(dirname "$lock_file")/.rotation.lock.tmp.XXXXXX")"
  chmod 600 "$stage_ckpt_tmp" "$stage_lock_tmp"
  CKPT="$checkpoint_file" CKPT_TMP="$stage_ckpt_tmp" LOCK_TMP="$stage_lock_tmp" LOCK_PID="$$" LOCK_HOST="$current_host" LOCK_LEASE="$lease_id" PHASE="$phase_label" STEP="$step_name" OLD_FP="$old_fp" NEW_FP="$new_fp" TTL_SEC="$ops_lock_ttl_sec" ACQ_ISO="$lock_acquired_at_iso" ACQ_MS="$lock_acquired_at_ms" node --input-type=module -e '
    import fs from "node:fs";
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const acqMs = process.env.ACQ_MS ? Number(process.env.ACQ_MS) : nowMs;
    const acqIso = process.env.ACQ_ISO || now;
    const expMs = nowMs + Number(process.env.TTL_SEC) * 1000;
    const c = JSON.parse(fs.readFileSync(process.env.CKPT, "utf8"));
    c.state = "active";
    c.leaseId = process.env.LOCK_LEASE;
    c.phase = process.env.PHASE;
    c.steps[process.env.STEP] = true;
    c.updatedAt = now;
    fs.writeFileSync(process.env.CKPT_TMP, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
    const lockPayload = {
      version: 1,
      state: "active",
      op: "rotate",
      pid: Number(process.env.LOCK_PID),
      host: process.env.LOCK_HOST,
      leaseId: process.env.LOCK_LEASE,
      phase: process.env.PHASE,
      oldFp: process.env.OLD_FP || null,
      newFp: process.env.NEW_FP,
      acquiredAt: acqIso,
      acquiredAtMs: acqMs,
      expiresAt: new Date(expMs).toISOString(),
      expiresAtMs: expMs,
      updatedAt: now,
    };
    fs.writeFileSync(process.env.LOCK_TMP, JSON.stringify(lockPayload, null, 2) + "\n", { mode: 0o600 });
  '
  if [[ -n "$state_bucket" ]]; then
    # 1. Verify shared ops lock leaseId + ETag and renew with If-Match.
    verify_remote_lock_ownership "$state_bucket"
    r2_state_put_file_conditional "$state_bucket" "$r2_key_ops_lock" "$stage_lock_tmp" "match" "$REMOTE_VERIFIED_ETAG"
    remote_lock_etag="$R2_PUT_ETAG"
    if [[ -z "$remote_lock_etag" ]]; then
      r2_state_get_object "$state_bucket" "$r2_key_ops_lock"
      remote_lock_etag="$R2_OBJ_ETAG"
    fi

    # 2. Verify checkpoint ETag + leaseId and update with If-Match.
    r2_state_get_object "$state_bucket" "$r2_key_rotation_ckpt"
    if [[ "$R2_OBJ_STATUS" != "found" || -z "$R2_OBJ_ETAG" ]]; then
      die "owner-fenced checkpoint check failed for '${state_bucket}/${r2_key_rotation_ckpt}': object missing or missing ETag"
    fi
    local cur_ckpt_lease
    cur_ckpt_lease="$(BODY="$R2_OBJ_BODY" node --input-type=module -e 'try { process.stdout.write(String(JSON.parse(process.env.BODY)?.leaseId ?? "")); } catch {}')"
    if [[ -n "$cur_ckpt_lease" && "$cur_ckpt_lease" != "$lease_id" ]]; then
      die "owner-fenced checkpoint check failed for '${state_bucket}/${r2_key_rotation_ckpt}': leaseId mismatch (expected=${lease_id}, observed=${cur_ckpt_lease})"
    fi
    if [[ -n "$remote_ckpt_etag" && "$R2_OBJ_ETAG" != "$remote_ckpt_etag" ]]; then
      die "owner-fenced checkpoint check failed for '${state_bucket}/${r2_key_rotation_ckpt}': ETag drift (expected=${remote_ckpt_etag}, observed=${R2_OBJ_ETAG})"
    fi
    r2_state_put_file_conditional "$state_bucket" "$r2_key_rotation_ckpt" "$stage_ckpt_tmp" "match" "$R2_OBJ_ETAG"
    remote_ckpt_etag="$R2_PUT_ETAG"
    if [[ -z "$remote_ckpt_etag" ]]; then
      r2_state_get_object "$state_bucket" "$r2_key_rotation_ckpt"
      remote_ckpt_etag="$R2_OBJ_ETAG"
    fi
  fi
  mv -f "$stage_ckpt_tmp" "$checkpoint_file"
  mv -f "$stage_lock_tmp" "$lock_file"
  stage_ckpt_tmp=""
  stage_lock_tmp=""
}

put_worker_secret() {
  local worker_label="$1"
  local dir_path="$2"
  local secret_name="$3"
  local secret_value="$4"
  echo "rotate-cloud-conv-secret: [${worker_label}] wrangler secret put ${secret_name}"
  (
    cd "$dir_path"
    printf '%s' "$secret_value" | "$wrangler_bin" secret put "$secret_name"
  )
}

# Helper: probe live auth-status to check whether <worker_side>.nextFp is already null
# (Opus P1-7: avoid redundant secret delete after crash between delete and mark_step_done).
live_worker_next_fp_is_null() {
  local side="$1"
  if ! fetch_auth_status_strict "primary" "$new_secret"; then
    if ! fetch_auth_status_any "$old_secret" "$new_secret"; then
      return 1
    fi
  fi
  local is_null=""
  is_null="$(
    BODY="$AUTH_STATUS_BODY" SIDE="$side" node --input-type=module -e '
      try {
        const d = JSON.parse(process.env.BODY);
        const s = d?.[process.env.SIDE];
        process.stdout.write(s && Object.prototype.hasOwnProperty.call(s, "nextFp") && s.nextFp === null ? "yes" : "no");
      } catch {
        process.stdout.write("no");
      }
    '
  )"
  [[ "$is_null" == "yes" ]]
}

# Helper: idempotent secret delete tolerating Cloudflare error 10056 (Binding not found) cleanly (Opus P1-7).
delete_worker_secret() {
  local worker_label="$1"
  local dir_path="$2"
  local secret_name="$3"
  echo "rotate-cloud-conv-secret: [${worker_label}] wrangler secret delete ${secret_name}"
  local del_log_tmp
  del_log_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-del.XXXXXX")"
  local del_rc=0
  (
    cd "$dir_path"
    "$wrangler_bin" secret delete "$secret_name" </dev/null
  ) >"$del_log_tmp" 2>&1 || del_rc=$?
  local del_out=""
  del_out="$(cat "$del_log_tmp" 2>/dev/null || true)"
  rm -f "$del_log_tmp"
  if [[ -n "$del_out" ]]; then
    printf '%s\n' "$del_out"
  fi
  if (( del_rc == 0 )); then
    return 0
  fi
  local is_10056=""
  is_10056="$(
    OUT="$del_out" node --input-type=module -e '
      const t = process.env.OUT ?? "";
      const has10056 = /\b10056\b/.test(t) && /(binding\s+not\s+found|not\s+found|code["\s:=]*10056|\[10056\])/i.test(t);
      process.stdout.write(has10056 ? "yes" : "no");
    '
  )"
  if [[ "$is_10056" == "yes" ]]; then
    echo "rotate-cloud-conv-secret: [${worker_label}] wrangler secret delete ${secret_name} returned Cloudflare 10056 (Binding not found); treating as already deleted"
    return 0
  fi
  die "[${worker_label}] wrangler secret delete ${secret_name} failed (exit ${del_rc})"
}

# Verify live /api/health status gate (used in Phase 2 cutover verification).
verify_edge_health_status() {
  local phase_name="$1"
  local health_url="${edge_url}/api/health"
  local attempt=1
  local last_err=""
  while (( attempt <= poll_attempts )); do
    local body_tmp
    body_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-health.XXXXXX")"
    local http_code=""
    local c_rc=0
    http_code="$(curl -sS --max-time 15 -H "Accept: application/json" -o "$body_tmp" -w '%{http_code}' "$health_url")" || c_rc=$?
    local body
    body="$(cat "$body_tmp" 2>/dev/null || true)"
    rm -f "$body_tmp"
    if (( c_rc != 0 )); then
      last_err="network error calling ${health_url} (curl exit ${c_rc})"
    elif [[ "$http_code" != "200" ]]; then
      last_err="HTTP ${http_code} from ${health_url} (${body:0:120})"
    else
      local parsed_ok=""
      parsed_ok="$(
        BODY="$body" node --input-type=module -e '
          let d;
          try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("err:invalid JSON"); process.exit(0); }
          if (d?.ok === false) { process.stdout.write("err:ok=false"); process.exit(0); }
          const ver = typeof d?.version === "string" ? d.version : "";
          process.stdout.write(`ok:${ver || "healthy"}`);
        '
      )"
      if [[ "$parsed_ok" == ok:* ]]; then
        echo "rotate-cloud-conv-secret: [${phase_name}] verified live /api/health status (${parsed_ok#ok:})"
        return 0
      fi
      last_err="${parsed_ok#err:}"
    fi
    if (( attempt < poll_attempts )); then
      echo "rotate-cloud-conv-secret: [${phase_name}] /api/health poll ${attempt}/${poll_attempts} (${last_err}), retrying in ${poll_interval_sec}s..."
      if (( poll_interval_sec > 0 )); then
        sleep "$poll_interval_sec"
      fi
    fi
    attempt=$((attempt + 1))
  done
  die "[${phase_name}] live /api/health status gate failed at ${health_url}: ${last_err}"
}

dwell_phase() {
  local phase_name="$1"
  if (( dwell_sec > 0 )); then
    echo "rotate-cloud-conv-secret: [${phase_name}] dwelling ${dwell_sec}s for DO/Worker propagation..."
    sleep "$dwell_sec"
  else
    echo "rotate-cloud-conv-secret: [${phase_name}] dwell=0s (--unsafe-test-dwell)"
  fi
}

# Poll auth-status with an assertion script until it returns "ok:..." or exhausts poll_attempts.
# mode: "any" | "next" | "primary"
poll_assert_auth_status() {
  local phase_name="$1"
  local mode="$2"
  local assert_js="$3"
  local attempt=1
  local last_err=""

  while (( attempt <= poll_attempts )); do
    local fetch_ok=0
    if [[ "$mode" == "any" ]]; then
      if fetch_auth_status_any "$old_secret" "$new_secret"; then
        fetch_ok=1
      else
        last_err="${AUTH_STATUS_LAST_ERR:-auth-status request failed}"
      fi
    elif [[ "$mode" == "next" ]]; then
      if fetch_auth_status_strict "next" "$new_secret"; then
        fetch_ok=1
      else
        last_err="strict Key-Id:next probe returned HTTP ${AUTH_STATUS_CODE}"
      fi
    elif [[ "$mode" == "primary" ]]; then
      if fetch_auth_status_strict "primary" "$new_secret"; then
        fetch_ok=1
      else
        last_err="strict Key-Id:primary probe returned HTTP ${AUTH_STATUS_CODE}"
      fi
    fi

    if (( fetch_ok == 1 )); then
      local res=""
      res="$(
        BODY="$AUTH_STATUS_BODY" OLD_FP="$old_fp" NEW_FP="$new_fp" node --input-type=module -e "
          let d;
          try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write('err:invalid JSON'); process.exit(0); }
          const oldFp = process.env.OLD_FP;
          const newFp = process.env.NEW_FP;
          ${assert_js}
        "
      )"
      if [[ "$res" == ok:* ]]; then
        echo "rotate-cloud-conv-secret: [${phase_name}] verified ${res#ok:} (authenticated via key_id=${AUTH_STATUS_KEY_USED})"
        return 0
      fi
      last_err="${res#err:}"
    fi

    if (( attempt < poll_attempts )); then
      echo "rotate-cloud-conv-secret: [${phase_name}] poll ${attempt}/${poll_attempts} (${last_err}), retrying in ${poll_interval_sec}s..."
      if (( poll_interval_sec > 0 )); then
        sleep "$poll_interval_sec"
      fi
    fi
    attempt=$((attempt + 1))
  done

  die "[${phase_name}] verification failed after ${poll_attempts} attempts: ${last_err} (last body: ${AUTH_STATUS_BODY:0:200})"
}

old_secret="${PIKA_CLOUD_CONV_SECRET_OLD:-${PIKA_CLOUD_CONV_SECRET:-}}"
new_secret="${PIKA_CLOUD_CONV_SECRET_NEW:-}"

if (( status_only == 1 )); then
  if [[ -f "$checkpoint_file" ]]; then
    echo "rotate-cloud-conv-secret: local checkpoint ($checkpoint_file):"
    cat "$checkpoint_file"
  else
    echo "rotate-cloud-conv-secret: no active local checkpoint at $checkpoint_file"
  fi
  if [[ -e "$lock_file" ]]; then
    echo "rotate-cloud-conv-secret: active local lock ($lock_file):"
    cat "$lock_file"
  else
    echo "rotate-cloud-conv-secret: no active local lock at $lock_file"
  fi
  if [[ -n "$state_bucket" ]]; then
    r2_state_get_object "$state_bucket" "$r2_key_rotation_ckpt"
    if [[ "$R2_OBJ_STATUS" == "error" ]]; then
      die "failed to read remote checkpoint from R2 bucket '${state_bucket}': ${R2_OBJ_ERR}"
    elif [[ "$R2_OBJ_STATUS" == "found" ]] && ! r2_json_is_released "$R2_OBJ_BODY"; then
      echo "rotate-cloud-conv-secret: remote checkpoint (r2://${state_bucket}/${r2_key_rotation_ckpt}):"
      printf '%s\n' "$R2_OBJ_BODY"
    else
      echo "rotate-cloud-conv-secret: no active remote checkpoint in r2://${state_bucket}/${r2_key_rotation_ckpt}"
    fi
    r2_state_get_object "$state_bucket" "$r2_key_ops_lock"
    if [[ "$R2_OBJ_STATUS" == "error" ]]; then
      die "failed to read shared remote ops lock from R2 bucket '${state_bucket}': ${R2_OBJ_ERR}"
    elif [[ "$R2_OBJ_STATUS" == "found" ]] && ! r2_json_is_released "$R2_OBJ_BODY"; then
      echo "rotate-cloud-conv-secret: active shared remote ops lock (r2://${state_bucket}/${r2_key_ops_lock}):"
      printf '%s\n' "$R2_OBJ_BODY"
    else
      echo "rotate-cloud-conv-secret: no active shared remote ops lock in r2://${state_bucket}/${r2_key_ops_lock}"
    fi
    r2_state_get_object "$state_bucket" "$r2_key_rotation_lock"
    if [[ "$R2_OBJ_STATUS" == "found" ]] && ! r2_json_is_released "$R2_OBJ_BODY"; then
      echo "rotate-cloud-conv-secret: active legacy remote rotation lock (r2://${state_bucket}/${r2_key_rotation_lock}):"
      printf '%s\n' "$R2_OBJ_BODY"
    fi
  fi
  if [[ -n "$old_secret" || -n "$new_secret" ]]; then
    fetch_auth_status_any "$old_secret" "$new_secret" || die "$AUTH_STATUS_LAST_ERR"
    echo "rotate-cloud-conv-secret: live auth-status (via key_id=${AUTH_STATUS_KEY_USED}):"
    printf '%s\n' "$AUTH_STATUS_BODY"
  fi
  exit 0
fi

[[ -n "$new_secret" ]] || die "PIKA_CLOUD_CONV_SECRET_NEW is required"
if [[ -n "$old_secret" && "$old_secret" == "$new_secret" ]]; then
  die "PIKA_CLOUD_CONV_SECRET_NEW must differ from PIKA_CLOUD_CONV_SECRET_OLD / PIKA_CLOUD_CONV_SECRET"
fi

new_fp="$(secret_fingerprint "$new_secret")"
old_fp=""
if [[ -n "$old_secret" ]]; then
  old_fp="$(secret_fingerprint "$old_secret")"
fi

# Read shared remote R2 checkpoint & unified ops lock (when shared R2 state bucket is active)
# and reconcile with local state for cross-machine crash recovery & atomic mutual exclusion
# (Astra P1-07, Opus P1-6, Opus P1-7, Opus P2-12).
remote_ckpt_found=0
remote_ckpt_body=""
remote_lock_found=0
remote_lock_body=""
remote_lock_phase=""
remote_lock_new_fp=""
if [[ -n "$state_bucket" ]]; then
  # Backward-compat migration read checks for legacy deploy-lock.json & rotation-lock.json.
  check_legacy_deploy_lock "$state_bucket"
  r2_state_get_object "$state_bucket" "$r2_key_rotation_lock"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "failed to read legacy remote rotation lock from R2 bucket '${state_bucket}' (${R2_OBJ_ERR}); refusing to mutate secrets while remote state is unreadable"
  elif [[ "$R2_OBJ_STATUS" == "found" ]] && ! r2_json_is_released "$R2_OBJ_BODY"; then
    legacy_rot_lock_active=1
    legacy_rot_lock_etag="$R2_OBJ_ETAG"
    legacy_rot_lock_body="$R2_OBJ_BODY"
  fi

  r2_state_get_object "$state_bucket" "$r2_key_rotation_ckpt"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "failed to read shared remote rotation checkpoint from R2 bucket '${state_bucket}' (${R2_OBJ_ERR}); refusing to mutate secrets while remote state is unreadable"
  elif [[ "$R2_OBJ_STATUS" == "found" ]]; then
    if r2_json_is_released "$R2_OBJ_BODY"; then
      [[ -n "$R2_OBJ_ETAG" ]] || die "released remote checkpoint '${state_bucket}/${r2_key_rotation_ckpt}' returned no ETag for conditional If-Match re-acquisition"
      remote_ckpt_released=1
      remote_ckpt_released_etag="$R2_OBJ_ETAG"
    else
      remote_ckpt_found=1
      remote_ckpt_body="$R2_OBJ_BODY"
      remote_ckpt_etag="$R2_OBJ_ETAG"
    fi
  fi

  r2_state_get_object "$state_bucket" "$r2_key_ops_lock"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "failed to read shared remote ops lock from R2 bucket '${state_bucket}' (${R2_OBJ_ERR}); refusing to mutate secrets while remote state is unreadable"
  elif [[ "$R2_OBJ_STATUS" == "found" ]]; then
    if r2_json_is_released "$R2_OBJ_BODY"; then
      [[ -n "$R2_OBJ_ETAG" ]] || die "released remote ops lock '${state_bucket}/${r2_key_ops_lock}' returned no ETag for conditional If-Match re-acquisition"
      remote_lock_released=1
      remote_lock_released_etag="$R2_OBJ_ETAG"
    else
      ops_lock_eval="$(
        BODY="$R2_OBJ_BODY" node --input-type=module -e '
          let d;
          try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("corrupt\t\t\t\tcorrupt JSON"); process.exit(0); }
          const op = typeof d?.op === "string" && d.op ? d.op : "rotate";
          const leaseId = typeof d?.leaseId === "string" ? d.leaseId : "";
          const phase = typeof d?.phase === "string" ? d.phase : "";
          const newFp = typeof d?.newFp === "string" ? d.newFp : "";
          if (op === "deploy") {
            let expMs = null;
            if (typeof d?.expiresAtMs === "number" && Number.isFinite(d.expiresAtMs)) {
              expMs = d.expiresAtMs;
            } else if (typeof d?.expiresAt === "string" && d.expiresAt.trim()) {
              const parsed = Date.parse(d.expiresAt);
              if (Number.isFinite(parsed)) expMs = parsed;
            }
            if (expMs !== null && Date.now() > expMs) {
              process.stdout.write(`expired_deploy\t${leaseId}\t\t\texpiredAt=${new Date(expMs).toISOString()}`);
            } else {
              process.stdout.write(`active_deploy\t${leaseId}\t\t\thost=${d?.host ?? "<unknown>"} acquiredAt=${d?.acquiredAt ?? "<unset>"} expiresAt=${d?.expiresAt ?? "<none>"}`);
            }
            process.exit(0);
          }
          if (op === "rotate") {
            process.stdout.write(`active_rotate\t${leaseId}\t${phase}\t${newFp}\tok`);
            process.exit(0);
          }
          process.stdout.write(`unknown_op\t${leaseId}\t\t\top=${op}`);
        '
      )"
      ops_kind="" ops_lease="" ops_phase="" ops_new_fp="" ops_detail=""
      IFS=$'\t' read -r ops_kind ops_lease ops_phase ops_new_fp ops_detail <<< "$ops_lock_eval"
      if [[ "$ops_kind" == "active_deploy" ]]; then
        die "refusing secret rotation: active remote deploy lock exists in R2 bucket '${state_bucket}' (${r2_key_ops_lock}: leaseId=${ops_lease:-<unset>} ${ops_detail}); wait for deploy to finish or run 'scripts/deploy-edge.sh --force-release-ops-lock ${ops_lease:-<leaseId>}'"
      elif [[ "$ops_kind" == "expired_deploy" ]]; then
        [[ -n "$R2_OBJ_ETAG" ]] || die "expired remote deploy lock '${state_bucket}/${r2_key_ops_lock}' returned no ETag for conditional If-Match takeover"
        remote_lock_expired_deploy=1
        remote_lock_expired_deploy_etag="$R2_OBJ_ETAG"
        echo "rotate-cloud-conv-secret: detected expired remote deploy lock (leaseId=${ops_lease:-<unset>}, ${ops_detail}); will take over via If-Match"
      elif [[ "$ops_kind" == "active_rotate" ]]; then
        remote_lock_found=1
        remote_lock_body="$R2_OBJ_BODY"
        remote_lock_etag="$R2_OBJ_ETAG"
        remote_lock_phase="$ops_phase"
        remote_lock_new_fp="$ops_new_fp"
      else
        die "refusing secret rotation: unreadable or unknown remote ops lock state in '${state_bucket}/${r2_key_ops_lock}' (${ops_kind}: ${ops_detail})"
      fi
    fi
  fi

  # Opus P1-6: Stale local rotation checkpoint MUST NEVER replay a rotation finished on another machine!
  # If a local checkpoint exists while remote checkpoint is released (or missing), inspect live {edge, conv}:
  # - If live already shows primaryFp == local.newFp, nextFp == null, sendKey == "primary": clean up stale
  #   local checkpoint/lock and exit 0 cleanly with ZERO wrangler calls and ZERO remote R2 writes!
  # - Otherwise REFUSE LOUDLY (never reactivate a released remote lock/checkpoint from a stale local file!).
  if (( remote_ckpt_found == 0 )) && [[ -f "$checkpoint_file" ]]; then
    remote_ckpt_state_label="missing"
    if (( remote_ckpt_released == 1 )); then
      remote_ckpt_state_label="released"
    fi
    stale_local_new_fp="$(ckpt_get_field "newFp")"
    stale_local_old_fp="$(ckpt_get_field "oldFp")"
    echo "rotate-cloud-conv-secret: detected local checkpoint ($checkpoint_file, newFp=${stale_local_new_fp:-<unknown>}) while remote R2 checkpoint is ${remote_ckpt_state_label}; checking live Edge + Conv auth-status before taking any action..."
    if ! fetch_auth_status_any "$old_secret" "$new_secret"; then
      die "refusing to replay stale local checkpoint ($checkpoint_file, newFp=${stale_local_new_fp:-<unknown>}): remote R2 checkpoint is ${remote_ckpt_state_label} and live auth-status could not be verified (${AUTH_STATUS_LAST_ERR})"
    fi
    stale_check=""
    stale_check="$(
      BODY="$AUTH_STATUS_BODY" LOCAL_NEW_FP="$stale_local_new_fp" node --input-type=module -e '
        let d;
        try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("mismatch\tinvalid JSON from auth-status"); process.exit(0); }
        const e = d?.edge ?? {};
        const c = d?.conv ?? {};
        const targetFp = process.env.LOCAL_NEW_FP || "";
        const completed =
          Boolean(targetFp) &&
          e.primaryFp === targetFp &&
          c.primaryFp === targetFp &&
          e.nextFp === null &&
          c.nextFp === null &&
          e.sendKey === "primary" &&
          c.sendKey === "primary";
        const summary = `edge={primaryFp:${e.primaryFp},nextFp:${e.nextFp},sendKey:${e.sendKey}} conv={primaryFp:${c.primaryFp},nextFp:${c.nextFp},sendKey:${c.sendKey}}`;
        process.stdout.write(completed ? `completed\t${summary}` : `mismatch\t${summary}`);
      '
    )"
    stale_verdict="" stale_summary=""
    IFS=$'\t' read -r stale_verdict stale_summary <<< "$stale_check"
    if [[ "$stale_verdict" == "completed" ]]; then
      if (( dry_run == 1 )); then
        echo "rotate-cloud-conv-secret: [dry-run] stale local checkpoint ($checkpoint_file) matches already-completed live rotation (${stale_summary}); would remove stale local checkpoint and lock and exit 0"
        exit 0
      fi
      rm -f "$checkpoint_file" "$lock_file"
      echo "rotate-cloud-conv-secret: stale local checkpoint (newFp=${stale_local_new_fp}) already completed on another machine (${stale_summary}); cleaned up stale local checkpoint and lock without replaying"
      exit 0
    fi
    die "refusing to replay stale local checkpoint ($checkpoint_file, newFp=${stale_local_new_fp:-<unknown>}, oldFp=${stale_local_old_fp:-<unknown>}): remote R2 checkpoint is ${remote_ckpt_state_label}, and live cluster does NOT match a completed rotation for ${stale_local_new_fp:-<unknown>} (${stale_summary}). Inspect live state and remove stale local files manually if verified safe."
  fi

  # Also handle stale local lock file without local checkpoint when remote rotation already finished & released.
  if (( remote_ckpt_found == 0 && remote_ckpt_released == 1 && remote_lock_found == 0 && remote_lock_released == 1 )) && [[ ! -f "$checkpoint_file" && -f "$lock_file" ]]; then
    stale_lock_new_fp="$(
      LOCK_FILE="$lock_file" node --input-type=module -e '
        import fs from "node:fs";
        try { process.stdout.write(String(JSON.parse(fs.readFileSync(process.env.LOCK_FILE, "utf8"))?.newFp ?? "")); } catch {}
      '
    )"
    if [[ -n "$stale_lock_new_fp" ]] && fetch_auth_status_any "$old_secret" "$new_secret"; then
      stale_lock_done="$(
        BODY="$AUTH_STATUS_BODY" LOCAL_NEW_FP="$stale_lock_new_fp" node --input-type=module -e '
          try {
            const d = JSON.parse(process.env.BODY);
            const ok = d?.edge?.primaryFp === process.env.LOCAL_NEW_FP && d?.conv?.primaryFp === process.env.LOCAL_NEW_FP && d?.edge?.nextFp === null && d?.conv?.nextFp === null && d?.edge?.sendKey === "primary" && d?.conv?.sendKey === "primary";
            process.stdout.write(ok ? "yes" : "no");
          } catch { process.stdout.write("no"); }
        '
      )"
      if [[ "$stale_lock_done" == "yes" ]]; then
        if (( dry_run == 0 )); then
          rm -f "$lock_file"
        fi
        echo "rotate-cloud-conv-secret: stale local lock ($lock_file, newFp=${stale_lock_new_fp}) matches already-completed live rotation; cleaned up stale local lock without replaying"
        exit 0
      fi
    fi
  fi

  if (( remote_ckpt_found == 1 )); then
    # Validate remote checkpoint JSON and reconcile with any local checkpoint.
    reconcile_out=""
    reconcile_out="$(
      REMOTE_BODY="$remote_ckpt_body" LOCAL_FILE="$checkpoint_file" node --input-type=module -e '
        import fs from "node:fs";
        let remote;
        try { remote = JSON.parse(process.env.REMOTE_BODY); } catch { process.stdout.write("ERR\tinvalid JSON in remote checkpoint"); process.exit(0); }
        if (!remote || typeof remote !== "object" || typeof remote.newFp !== "string" || !remote.steps || typeof remote.steps !== "object") {
          process.stdout.write("ERR\tmalformed remote checkpoint structure");
          process.exit(0);
        }
        const countDone = (c) => Object.values(c?.steps ?? {}).filter((v) => v === true).length;
        let useRemote = true;
        if (fs.existsSync(process.env.LOCAL_FILE)) {
          let local;
          try { local = JSON.parse(fs.readFileSync(process.env.LOCAL_FILE, "utf8")); } catch { local = null; }
          if (local && typeof local === "object" && typeof local.newFp === "string") {
            if (local.newFp !== remote.newFp) {
              process.stdout.write(`ERR\tconflicting local checkpoint (newFp=${local.newFp}) vs remote checkpoint (newFp=${remote.newFp})`);
              process.exit(0);
            }
            const lDone = countDone(local);
            const rDone = countDone(remote);
            if (lDone > rDone || (lDone === rDone && String(local.updatedAt ?? "") > String(remote.updatedAt ?? ""))) {
              useRemote = false;
            }
          }
        }
        process.stdout.write(useRemote ? "USE_REMOTE\tok" : "USE_LOCAL\tok");
      '
    )"
    local_rec_status=""
    local_rec_msg=""
    IFS=$'\t' read -r local_rec_status local_rec_msg <<< "$reconcile_out"
    if [[ "$local_rec_status" == "ERR" ]]; then
      die "remote rotation checkpoint in R2 bucket '${state_bucket}' is invalid or conflicting: ${local_rec_msg}"
    fi
    if [[ "$local_rec_status" == "USE_REMOTE" ]]; then
      if (( dry_run == 1 )); then
        dryrun_ckpt_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-remote-ckpt.XXXXXX")"
        chmod 600 "$dryrun_ckpt_tmp"
        printf '%s\n' "$remote_ckpt_body" > "$dryrun_ckpt_tmp"
        checkpoint_file="$dryrun_ckpt_tmp"
      else
        mkdir -p "$(dirname "$checkpoint_file")"
        tmp_hydrate="$(mktemp "$(dirname "$checkpoint_file")/.rotation-ckpt.tmp.XXXXXX")"
        chmod 600 "$tmp_hydrate"
        printf '%s\n' "$remote_ckpt_body" > "$tmp_hydrate"
        mv -f "$tmp_hydrate" "$checkpoint_file"
      fi
      echo "rotate-cloud-conv-secret: hydrated rotation checkpoint from shared remote R2 bucket '${state_bucket}' (${r2_key_rotation_ckpt})"
    fi
  fi
fi

# Guard against two simultaneous active rotation processes on the same local or remote lock
# (run BEFORE lock-without-checkpoint takeover so a live sibling process on this host is never clobbered!).
if [[ -f "$lock_file" ]]; then
  existing_pid="$(
    LOCK_FILE="$lock_file" node --input-type=module -e '
      import fs from "node:fs";
      try {
        const d = JSON.parse(fs.readFileSync(process.env.LOCK_FILE, "utf8"));
        if (Number.isInteger(d?.pid) && d.pid > 0) process.stdout.write(String(d.pid));
      } catch {}
    '
  )"
  if [[ -n "$existing_pid" && "$existing_pid" != "$$" ]] && kill -0 "$existing_pid" 2>/dev/null; then
    die "another rotation process (pid=${existing_pid}) is currently running and holds $lock_file"
  fi
fi

check_remote_rot_lock_body() {
  local body_str="$1"
  local label="$2"
  local rchk=""
  rchk="$(
    BODY="$body_str" NEW_FP="$new_fp" CUR_HOST="$current_host" CUR_PID="$$" node --input-type=module -e '
      let d;
      try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("err:corrupt JSON in remote rotation lock"); process.exit(0); }
      if (d?.newFp && d.newFp !== process.env.NEW_FP) {
        process.stdout.write(`err:remote rotation lock targets newFp=${d.newFp}, which conflicts with requested newFp=${process.env.NEW_FP}`);
        process.exit(0);
      }
      if (d?.host === process.env.CUR_HOST && Number.isInteger(d?.pid) && d.pid > 0 && String(d.pid) !== process.env.CUR_PID) {
        process.stdout.write(`samehost_pid:${d.pid}`);
        process.exit(0);
      }
      process.stdout.write("ok");
    '
  )"
  if [[ "$rchk" == err:* ]]; then
    die "${rchk#err:} (${label})"
  elif [[ "$rchk" == samehost_pid:* ]]; then
    local rem_pid="${rchk#samehost_pid:}"
    if kill -0 "$rem_pid" 2>/dev/null; then
      die "another rotation process on this host (pid=${rem_pid}) currently holds remote R2 rotation lock (${label})"
    fi
  fi
}

if (( remote_lock_found == 1 )); then
  check_remote_rot_lock_body "$remote_lock_body" "${state_bucket}/${r2_key_ops_lock}"
fi
if (( legacy_rot_lock_active == 1 )); then
  check_remote_rot_lock_body "$legacy_rot_lock_body" "${state_bucket}/${r2_key_rotation_lock}"
fi

resuming=0
recovering_lock_without_ckpt=0
if [[ -f "$checkpoint_file" ]]; then
  ckpt_new_fp="$(ckpt_get_field "newFp")"
  ckpt_old_fp="$(ckpt_get_field "oldFp")"
  if [[ "$ckpt_new_fp" != "$new_fp" ]]; then
    die "existing rotation checkpoint at $checkpoint_file targets newFp=${ckpt_new_fp}, which does not match PIKA_CLOUD_CONV_SECRET_NEW (fp=${new_fp}). Resume the in-progress rotation first."
  fi
  if [[ -n "$old_fp" && -n "$ckpt_old_fp" && "$ckpt_old_fp" != "$old_fp" ]]; then
    die "existing rotation checkpoint at $checkpoint_file recorded oldFp=${ckpt_old_fp}, which does not match provided old secret (fp=${old_fp})."
  fi
  if [[ -z "$old_fp" && -n "$ckpt_old_fp" ]]; then
    old_fp="$ckpt_old_fp"
  fi
  resuming=1
  echo "rotate-cloud-conv-secret: resuming existing rotation checkpoint ($checkpoint_file, phase=$(ckpt_get_field "phase"), newFp=${new_fp})"
else
  # Opus P1-7: Handle lock-without-checkpoint crash window safely!
  # If lock PUT succeeded (op=="rotate", phase=="phase1", same newFp) and checkpoint PUT failed
  # (404 or released), allow safe conditional If-Match takeover + checkpoint initialization instead of deadlock.
  if (( remote_lock_found == 1 )); then
    if [[ "$remote_lock_phase" == "phase1" && "$remote_lock_new_fp" == "$new_fp" ]]; then
      recovering_lock_without_ckpt=1
      echo "rotate-cloud-conv-secret: recovering from lock-without-checkpoint crash window in '${state_bucket}/${r2_key_ops_lock}' (op=rotate, phase=phase1, newFp=${new_fp}); will take over lock via If-Match and initialize checkpoint"
    else
      die "remote rotation lock already exists in R2 bucket '${state_bucket}' (${r2_key_ops_lock}, phase=${remote_lock_phase:-<unknown>}, newFp=${remote_lock_new_fp:-<unknown>}) without matching checkpoint; refusing to overwrite"
    fi
  elif [[ -e "$lock_file" ]]; then
    local_lock_rec="$(
      LOCK_FILE="$lock_file" NEW_FP="$new_fp" node --input-type=module -e '
        import fs from "node:fs";
        try {
          const d = JSON.parse(fs.readFileSync(process.env.LOCK_FILE, "utf8"));
          const opOk = !d.op || d.op === "rotate";
          process.stdout.write(opOk && d.phase === "phase1" && d.newFp === process.env.NEW_FP ? "ok" : "no");
        } catch {
          process.stdout.write("no");
        }
      '
    )"
    if [[ "$local_lock_rec" == "ok" ]]; then
      recovering_lock_without_ckpt=1
      echo "rotate-cloud-conv-secret: recovering from local lock-without-checkpoint crash window ($lock_file, phase=phase1, newFp=${new_fp})"
    else
      die "rotation lock already exists at $lock_file without matching checkpoint $checkpoint_file; refusing to overwrite"
    fi
  elif (( require_resume == 1 )); then
    die "--resume specified, but no checkpoint file found locally ($checkpoint_file) or remotely (bucket=${state_bucket:-<unset>})"
  fi

  [[ -n "$old_secret" ]] || die "PIKA_CLOUD_CONV_SECRET_OLD (or PIKA_CLOUD_CONV_SECRET) is required to start a new rotation (or recover a pre-checkpoint phase1 lock)"
fi

if (( dry_run == 1 )); then
  fetch_auth_status_any "$old_secret" "$new_secret" || die "$AUTH_STATUS_LAST_ERR"
  echo "rotate-cloud-conv-secret: [dry-run] authenticated via key_id=${AUTH_STATUS_KEY_USED}"
  echo "rotate-cloud-conv-secret: [dry-run] live auth-status=${AUTH_STATUS_BODY}"
  echo "rotate-cloud-conv-secret: [dry-run] would rotate oldFp=${old_fp:-<resumed>} -> newFp=${new_fp} with dwell=${dwell_sec}s across $edge_dir and $conv_dir (state_bucket=${state_bucket:-local-only})"
  exit 0
fi

# Starting fresh (or recovering lock-without-checkpoint in phase1): assert clean pre-Phase 1 steady state
# BEFORE creating/taking over lock or mutating any secret!
if (( resuming == 0 )); then
  echo "rotate-cloud-conv-secret: verifying pre-Phase 1 steady state at ${edge_url}/__internal/cloud-conv/auth-status"
  if ! fetch_auth_status_strict "primary" "$old_secret"; then
    die "pre-Phase 1 auth-status probe failed with PRIMARY secret (HTTP ${AUTH_STATUS_CODE}): ${AUTH_STATUS_BODY:0:200}"
  fi
  pre_res="$(
    BODY="$AUTH_STATUS_BODY" OLD_FP="$old_fp" node --input-type=module -e '
      let d;
      try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("err:invalid JSON"); process.exit(0); }
      const e = d?.edge ?? {};
      const c = d?.conv ?? {};
      if (e.sendKey !== "primary" || c.sendKey !== "primary") {
        process.stdout.write(`err:expected sendKey=primary on both workers (edge=${e.sendKey}, conv=${c.sendKey})`);
        process.exit(0);
      }
      if (!e.primaryFp || e.primaryFp !== c.primaryFp) {
        process.stdout.write(`err:expected matching primaryFp on both workers (edge=${e.primaryFp}, conv=${c.primaryFp})`);
        process.exit(0);
      }
      if (process.env.OLD_FP && e.primaryFp !== process.env.OLD_FP) {
        process.stdout.write(`err:live primaryFp=${e.primaryFp} does not match OLD secret fp=${process.env.OLD_FP}`);
        process.exit(0);
      }
      process.stdout.write(`ok:primaryFp=${e.primaryFp} sendKey=primary`);
    '
  )"
  if [[ "$pre_res" != ok:* ]]; then
    die "pre-Phase 1 precondition failed: ${pre_res#err:}"
  fi
  echo "rotate-cloud-conv-secret: pre-Phase 1 verified (${pre_res#ok:})"

  # Acquire persistent shared ops lock via atomic conditional PUT (If-None-Match: * on missing, or
  # If-Match: "<etag>" when transitioning from a released tombstone, taking over an expired deploy lock,
  # or recovering a pre-checkpoint phase1 rotation lock) + initial non-secret checkpoint.
  if (( recovering_lock_without_ckpt == 1 && remote_lock_found == 1 )); then
    acquire_or_takeover_lock_file "phase1" "$old_fp" "$new_fp" "match" "$remote_lock_etag"
  elif (( remote_lock_expired_deploy == 1 )); then
    acquire_or_takeover_lock_file "phase1" "$old_fp" "$new_fp" "match" "$remote_lock_expired_deploy_etag"
  elif (( remote_lock_released == 1 )); then
    acquire_or_takeover_lock_file "phase1" "$old_fp" "$new_fp" "match" "$remote_lock_released_etag"
  else
    acquire_or_takeover_lock_file "phase1" "$old_fp" "$new_fp" "create" ""
  fi
  init_checkpoint "$old_fp" "$new_fp"
else
  # Atomically take over (If-Match) or create (If-None-Match) shared remote ops lock lease,
  # bind checkpoint leaseId, and probe live auth-status using active PRIMARY or NEXT.
  if (( remote_lock_found == 1 )); then
    acquire_or_takeover_lock_file "$(ckpt_get_field "phase")" "$old_fp" "$new_fp" "match" "$remote_lock_etag"
  elif (( remote_lock_expired_deploy == 1 )); then
    acquire_or_takeover_lock_file "$(ckpt_get_field "phase")" "$old_fp" "$new_fp" "match" "$remote_lock_expired_deploy_etag"
  elif (( remote_lock_released == 1 )); then
    acquire_or_takeover_lock_file "$(ckpt_get_field "phase")" "$old_fp" "$new_fp" "match" "$remote_lock_released_etag"
  else
    acquire_or_takeover_lock_file "$(ckpt_get_field "phase")" "$old_fp" "$new_fp" "create" ""
  fi
  if [[ -n "$state_bucket" ]]; then
    stage_ckpt_tmp="$(mktemp "$(dirname "$checkpoint_file")/.rotation-ckpt.tmp.XXXXXX")"
    chmod 600 "$stage_ckpt_tmp"
    CKPT="$checkpoint_file" CKPT_TMP="$stage_ckpt_tmp" LOCK_LEASE="$lease_id" node --input-type=module -e '
      import fs from "node:fs";
      const c = JSON.parse(fs.readFileSync(process.env.CKPT, "utf8"));
      c.state = "active";
      c.leaseId = process.env.LOCK_LEASE;
      c.updatedAt = new Date().toISOString();
      fs.writeFileSync(process.env.CKPT_TMP, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
    '
    if (( remote_ckpt_found == 1 )); then
      r2_state_put_file_conditional "$state_bucket" "$r2_key_rotation_ckpt" "$stage_ckpt_tmp" "match" "$remote_ckpt_etag"
    elif (( remote_ckpt_released == 1 )); then
      r2_state_put_file_conditional "$state_bucket" "$r2_key_rotation_ckpt" "$stage_ckpt_tmp" "match" "$remote_ckpt_released_etag"
    else
      r2_state_put_file_conditional "$state_bucket" "$r2_key_rotation_ckpt" "$stage_ckpt_tmp" "create" ""
    fi
    remote_ckpt_etag="$R2_PUT_ETAG"
    if [[ -z "$remote_ckpt_etag" ]]; then
      r2_state_get_object "$state_bucket" "$r2_key_rotation_ckpt"
      remote_ckpt_etag="$R2_OBJ_ETAG"
    fi
    mv -f "$stage_ckpt_tmp" "$checkpoint_file"
    stage_ckpt_tmp=""
  fi
  fetch_auth_status_any "$old_secret" "$new_secret" || die "$AUTH_STATUS_LAST_ERR"
  echo "rotate-cloud-conv-secret: resumed live probe succeeded via key_id=${AUTH_STATUS_KEY_USED}"
fi

# ---------------------------------------------------------------------------
# Phase 1 (Prepare): put NEXT = N on both Workers, dwell, assert nextFp == fp(N)
# ---------------------------------------------------------------------------
if [[ "$(ckpt_get_step "phase1_edge_next_put")" != "true" ]]; then
  put_worker_secret "edge" "$edge_dir" "PIKA_CLOUD_CONV_SECRET_NEXT" "$new_secret"
  mark_step_done "phase1" "phase1_edge_next_put"
fi
if [[ "$(ckpt_get_step "phase1_conv_next_put")" != "true" ]]; then
  put_worker_secret "conv" "$conv_dir" "PIKA_CLOUD_CONV_SECRET_NEXT" "$new_secret"
  mark_step_done "phase1" "phase1_conv_next_put"
fi
if [[ "$(ckpt_get_step "phase1_verified")" != "true" ]]; then
  dwell_phase "phase1"
  poll_assert_auth_status "phase1" "any" '
    if (d?.edge?.nextFp !== newFp || d?.conv?.nextFp !== newFp) {
      process.stdout.write(`err:expected nextFp=${newFp} on both (edge=${d?.edge?.nextFp}, conv=${d?.conv?.nextFp})`);
    } else {
      process.stdout.write(`ok:edge.nextFp=conv.nextFp=${newFp}`);
    }
  '
  mark_step_done "phase2" "phase1_verified"
fi

# ---------------------------------------------------------------------------
# Phase 2 (Cutover): put SEND_KEY = "next" on both Workers, dwell, assert sendKey == "next"
# ---------------------------------------------------------------------------
if [[ "$(ckpt_get_step "phase2_edge_send_key_next")" != "true" ]]; then
  put_worker_secret "edge" "$edge_dir" "PIKA_CLOUD_CONV_SEND_KEY" "next"
  mark_step_done "phase2" "phase2_edge_send_key_next"
fi
if [[ "$(ckpt_get_step "phase2_conv_send_key_next")" != "true" ]]; then
  put_worker_secret "conv" "$conv_dir" "PIKA_CLOUD_CONV_SEND_KEY" "next"
  mark_step_done "phase2" "phase2_conv_send_key_next"
fi
if [[ "$(ckpt_get_step "phase2_verified")" != "true" ]]; then
  dwell_phase "phase2"
  verify_edge_health_status "phase2"
  # Require 2 consecutive clean strict Key-Id:next auth-status confirmations verifying
  # operator -> Edge -> Conv auth with Key-Id:next, both workers sendKey=="next", proto==1,
  # and zero primary-key telemetry / bidirectional check failures before advancing to Phase 3.
  phase2_live_telemetry_passes=0
  for p2_pass in 1 2; do
    poll_assert_auth_status "phase2-pass${p2_pass}" "next" '
      if (String(d?.edge?.proto ?? "") !== "1" || String(d?.conv?.proto ?? "") !== "1") {
        process.stdout.write(`err:expected proto=1 on both (edge=${d?.edge?.proto}, conv=${d?.conv?.proto})`);
      } else if (d?.edge?.sendKey !== "next" || d?.conv?.sendKey !== "next") {
        process.stdout.write(`err:expected sendKey=next on both (edge=${d?.edge?.sendKey}, conv=${d?.conv?.sendKey})`);
      } else if (d?.edge?.nextFp !== newFp || d?.conv?.nextFp !== newFp) {
        process.stdout.write(`err:expected nextFp=${newFp} on both (edge=${d?.edge?.nextFp}, conv=${d?.conv?.nextFp})`);
      } else if (!d?.edge?.primaryFp || d?.edge?.primaryFp !== d?.conv?.primaryFp) {
        process.stdout.write(`err:expected intact matching primaryFp during cutover (edge=${d?.edge?.primaryFp}, conv=${d?.conv?.primaryFp})`);
      } else if (
        (typeof d?.telemetry?.primaryKeyRequests === "number" && d.telemetry.primaryKeyRequests > 0) ||
        (typeof d?.edge?.primaryKeyRequests === "number" && d.edge.primaryKeyRequests > 0) ||
        (typeof d?.conv?.primaryKeyRequests === "number" && d.conv.primaryKeyRequests > 0)
      ) {
        process.stdout.write(`err:telemetry still reports non-zero primaryKeyRequests (telemetry=${JSON.stringify(d?.telemetry ?? null)}, edge=${d?.edge?.primaryKeyRequests ?? 0}, conv=${d?.conv?.primaryKeyRequests ?? 0})`);
      } else if (d?.bidirectional?.c2eOk === false || (typeof d?.conv?.c2eKeyId === "string" && d.conv.c2eKeyId !== "next")) {
        process.stdout.write(`err:conv->edge bidirectional next-key verification failed (bidirectional=${JSON.stringify(d?.bidirectional ?? null)}, conv.c2eKeyId=${JSON.stringify(d?.conv?.c2eKeyId ?? null)})`);
      } else {
        const hasZeroPrimary =
          (typeof d?.telemetry?.primaryKeyRequests === "number" && Number.isFinite(d.telemetry.primaryKeyRequests) && d.telemetry.primaryKeyRequests === 0) ||
          (typeof d?.edge?.primaryKeyRequests === "number" && Number.isFinite(d.edge.primaryKeyRequests) && d.edge.primaryKeyRequests === 0 &&
           typeof d?.conv?.primaryKeyRequests === "number" && Number.isFinite(d.conv.primaryKeyRequests) && d.conv.primaryKeyRequests === 0);
        const hasBidir = d?.bidirectional?.c2eOk === true || d?.conv?.c2eKeyId === "next";
        const telemState = hasZeroPrimary && hasBidir ? "present" : "absent";
        process.stdout.write(`ok:edge.sendKey=conv.sendKey=next proto=1 (Key-Id:next auth-status verified; live_telemetry=${telemState})`);
      }
    '
    p2_pass_has_live_telem="$(
      BODY="$AUTH_STATUS_BODY" node --input-type=module -e '
        try {
          const d = JSON.parse(process.env.BODY);
          const hasZeroPrimary =
            (typeof d?.telemetry?.primaryKeyRequests === "number" && Number.isFinite(d.telemetry.primaryKeyRequests) && d.telemetry.primaryKeyRequests === 0) ||
            (typeof d?.edge?.primaryKeyRequests === "number" && Number.isFinite(d.edge.primaryKeyRequests) && d.edge.primaryKeyRequests === 0 &&
             typeof d?.conv?.primaryKeyRequests === "number" && Number.isFinite(d.conv.primaryKeyRequests) && d.conv.primaryKeyRequests === 0);
          const hasBidir = d?.bidirectional?.c2eOk === true || d?.conv?.c2eKeyId === "next";
          process.stdout.write(hasZeroPrimary && hasBidir ? "yes" : "no");
        } catch {
          process.stdout.write("no");
        }
      '
    )"
    if [[ "$p2_pass_has_live_telem" == "yes" ]]; then
      phase2_live_telemetry_passes=$((phase2_live_telemetry_passes + 1))
    fi
  done

  # Opus P2-11: Honest Phase 2 telemetry gate! NEVER print "telemetry gate passed" when zero
  # telemetry metrics were actually verified!
  if [[ -n "$telemetry_check_cmd" ]]; then
    echo "rotate-cloud-conv-secret: [phase2] running telemetry gate command before advancing to Phase 3..."
    telem_out_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-telem.XXXXXX")"
    telem_rc=0
    PIKA_ROTATE_PHASE="phase2" PIKA_ROTATE_EDGE_URL="$edge_url" PIKA_ROTATE_OLD_FP="$old_fp" PIKA_ROTATE_NEW_FP="$new_fp" bash -c "$telemetry_check_cmd" >"$telem_out_tmp" || telem_rc=$?
    telem_out="$(cat "$telem_out_tmp" 2>/dev/null || true)"
    rm -f "$telem_out_tmp"
    if (( telem_rc != 0 )); then
      die "[phase2] telemetry gate command failed (exit ${telem_rc}); refusing to advance to Phase 3a while old PRIMARY usage may still be active"
    fi
    telem_verdict="$(
      TELEM_OUT="$telem_out" node --input-type=module -e '
        const raw = (process.env.TELEM_OUT ?? "").trim();
        if (!raw) {
          process.stdout.write("err:telemetry gate command produced empty stdout (must output JSON proving primaryKeyRequests === 0 and bidirectionalNextOk === true)");
          process.exit(0);
        }
        let d;
        try { d = JSON.parse(raw); } catch {
          process.stdout.write(`err:telemetry gate command stdout is not valid JSON (${raw.slice(0, 120)})`);
          process.exit(0);
        }
        if (!d || typeof d !== "object" || Array.isArray(d)) {
          process.stdout.write("err:telemetry gate JSON must be an object");
          process.exit(0);
        }
        if (d.ok === false) {
          process.stdout.write(`err:telemetry gate JSON reported ok=false (${raw.slice(0, 160)})`);
          process.exit(0);
        }
        const pk = typeof d.primaryKeyRequests === "number" ? d.primaryKeyRequests : d?.telemetry?.primaryKeyRequests;
        if (typeof pk !== "number" || !Number.isFinite(pk) || pk < 0) {
          process.stdout.write(`err:telemetry gate JSON missing valid numeric primaryKeyRequests (got ${JSON.stringify(pk)})`);
          process.exit(0);
        }
        if (pk > 0) {
          process.stdout.write(`err:telemetry gate JSON reports non-zero primaryKeyRequests=${pk}`);
          process.exit(0);
        }
        const bidirOk = d.bidirectionalNextOk === true || d?.bidirectional?.c2eOk === true || d.c2eKeyId === "next";
        if (!bidirOk) {
          process.stdout.write(`err:telemetry gate JSON missing verified bidirectional next-key proof (expected bidirectionalNextOk:true, bidirectional.c2eOk:true, or c2eKeyId:"next")`);
          process.exit(0);
        }
        process.stdout.write("ok:primaryKeyRequests=0 bidirectionalNextOk=true");
      '
    )"
    if [[ "$telem_verdict" != ok:* ]]; then
      die "[phase2] telemetry gate command output rejected: ${telem_verdict#err:}"
    fi
    echo "rotate-cloud-conv-secret: [phase2] telemetry gate passed (verified via --telemetry-check-cmd: ${telem_verdict#ok:})"
  elif (( phase2_live_telemetry_passes == 2 )); then
    echo "rotate-cloud-conv-secret: [phase2] telemetry gate passed (verified via live auth-status telemetry: primaryKeyRequests=0, bidirectional-next=true)"
  elif (( skip_telemetry_gate == 1 )); then
    echo "rotate-cloud-conv-secret: [phase2] WARNING: --skip-telemetry-gate enabled; advancing to Phase 3a WITHOUT zero-PRIMARY or bidirectional-next telemetry verification (operator assumes responsibility for checking Cloudflare Logs manually per RFC-010 §4.2.6)" >&2
  else
    die "[phase2] refusing to advance to Phase 3a: neither live auth-status telemetry (primaryKeyRequests === 0 + bidirectional next proof) nor --telemetry-check-cmd JSON proof is available. Supply --telemetry-check-cmd outputting JSON '{\"primaryKeyRequests\":0,\"bidirectionalNextOk\":true}' or pass --skip-telemetry-gate after manually verifying zero Key-Id: primary traffic in Cloudflare Logs."
  fi
  mark_step_done "phase3a" "phase2_verified"
fi

# ---------------------------------------------------------------------------
# Phase 3a (Promote PRIMARY): put PRIMARY = N on both Workers, dwell, assert primaryFp == fp(N)
# ---------------------------------------------------------------------------
if [[ "$(ckpt_get_step "phase3a_edge_primary_put")" != "true" ]]; then
  put_worker_secret "edge" "$edge_dir" "PIKA_CLOUD_CONV_SECRET" "$new_secret"
  mark_step_done "phase3a" "phase3a_edge_primary_put"
fi
if [[ "$(ckpt_get_step "phase3a_conv_primary_put")" != "true" ]]; then
  put_worker_secret "conv" "$conv_dir" "PIKA_CLOUD_CONV_SECRET" "$new_secret"
  mark_step_done "phase3a" "phase3a_conv_primary_put"
fi
if [[ "$(ckpt_get_step "phase3a_verified")" != "true" ]]; then
  dwell_phase "phase3a"
  poll_assert_auth_status "phase3a" "primary" '
    if (d?.edge?.primaryFp !== newFp || d?.conv?.primaryFp !== newFp) {
      process.stdout.write(`err:expected primaryFp=${newFp} on both (edge=${d?.edge?.primaryFp}, conv=${d?.conv?.primaryFp})`);
    } else {
      process.stdout.write(`ok:edge.primaryFp=conv.primaryFp=${newFp}`);
    }
  '
  mark_step_done "phase3b" "phase3a_verified"
fi

# ---------------------------------------------------------------------------
# Phase 3b (Restore SEND_KEY): put SEND_KEY = "primary" on both Workers, dwell, assert sendKey == "primary"
# ---------------------------------------------------------------------------
if [[ "$(ckpt_get_step "phase3b_edge_send_key_primary")" != "true" ]]; then
  put_worker_secret "edge" "$edge_dir" "PIKA_CLOUD_CONV_SEND_KEY" "primary"
  mark_step_done "phase3b" "phase3b_edge_send_key_primary"
fi
if [[ "$(ckpt_get_step "phase3b_conv_send_key_primary")" != "true" ]]; then
  put_worker_secret "conv" "$conv_dir" "PIKA_CLOUD_CONV_SEND_KEY" "primary"
  mark_step_done "phase3b" "phase3b_conv_send_key_primary"
fi
if [[ "$(ckpt_get_step "phase3b_verified")" != "true" ]]; then
  dwell_phase "phase3b"
  poll_assert_auth_status "phase3b" "primary" '
    if (d?.edge?.sendKey !== "primary" || d?.conv?.sendKey !== "primary") {
      process.stdout.write(`err:expected sendKey=primary on both (edge=${d?.edge?.sendKey}, conv=${d?.conv?.sendKey})`);
    } else if (d?.edge?.primaryFp !== newFp || d?.conv?.primaryFp !== newFp) {
      process.stdout.write(`err:expected primaryFp=${newFp} on both (edge=${d?.edge?.primaryFp}, conv=${d?.conv?.primaryFp})`);
    } else {
      process.stdout.write(`ok:edge.sendKey=conv.sendKey=primary`);
    }
  '
  mark_step_done "phase3c" "phase3b_verified"
fi

# ---------------------------------------------------------------------------
# Phase 3c (Cleanup): delete NEXT on both Workers (checking live nextFp first & tolerating 10056),
# assert nextFp == null, release shared ops lock & checkpoint
# ---------------------------------------------------------------------------
if [[ "$(ckpt_get_step "phase3c_edge_next_delete")" != "true" ]]; then
  if live_worker_next_fp_is_null "edge"; then
    echo "rotate-cloud-conv-secret: [edge] live edge.nextFp is already null; skipping redundant wrangler secret delete PIKA_CLOUD_CONV_SECRET_NEXT"
  else
    delete_worker_secret "edge" "$edge_dir" "PIKA_CLOUD_CONV_SECRET_NEXT"
  fi
  mark_step_done "phase3c" "phase3c_edge_next_delete"
fi
if [[ "$(ckpt_get_step "phase3c_conv_next_delete")" != "true" ]]; then
  if live_worker_next_fp_is_null "conv"; then
    echo "rotate-cloud-conv-secret: [conv] live conv.nextFp is already null; skipping redundant wrangler secret delete PIKA_CLOUD_CONV_SECRET_NEXT"
  else
    delete_worker_secret "conv" "$conv_dir" "PIKA_CLOUD_CONV_SECRET_NEXT"
  fi
  mark_step_done "phase3c" "phase3c_conv_next_delete"
fi
if [[ "$(ckpt_get_step "phase3c_verified")" != "true" ]]; then
  poll_assert_auth_status "phase3c" "primary" '
    if (d?.edge?.nextFp !== null || d?.conv?.nextFp !== null) {
      process.stdout.write(`err:expected nextFp=null on both (edge=${d?.edge?.nextFp}, conv=${d?.conv?.nextFp})`);
    } else if (d?.edge?.primaryFp !== newFp || d?.conv?.primaryFp !== newFp) {
      process.stdout.write(`err:expected primaryFp=${newFp} on both (edge=${d?.edge?.primaryFp}, conv=${d?.conv?.primaryFp})`);
    } else if (d?.edge?.sendKey !== "primary" || d?.conv?.sendKey !== "primary") {
      process.stdout.write(`err:expected sendKey=primary on both (edge=${d?.edge?.sendKey}, conv=${d?.conv?.sendKey})`);
    } else {
      process.stdout.write(`ok:edge.nextFp=conv.nextFp=null primaryFp=${newFp} sendKey=primary`);
    }
  '
  mark_step_done "done" "phase3c_verified"
fi

if [[ -n "$state_bucket" ]]; then
  verify_remote_lock_ownership "$state_bucket"
  lock_del_etag="$REMOTE_VERIFIED_ETAG"
  r2_state_get_object "$state_bucket" "$r2_key_rotation_ckpt"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "failed to read remote checkpoint before owner-fenced release: ${R2_OBJ_ERR}"
  elif [[ "$R2_OBJ_STATUS" == "found" ]] && ! r2_json_is_released "$R2_OBJ_BODY"; then
    cur_ckpt_lease="$(BODY="$R2_OBJ_BODY" node --input-type=module -e 'try { process.stdout.write(String(JSON.parse(process.env.BODY)?.leaseId ?? "")); } catch {}')"
    if [[ -n "$cur_ckpt_lease" && "$cur_ckpt_lease" != "$lease_id" ]]; then
      die "refusing to release remote checkpoint '${state_bucket}/${r2_key_rotation_ckpt}': leaseId mismatch (expected=${lease_id}, observed=${cur_ckpt_lease})"
    fi
    if [[ -n "$remote_ckpt_etag" && "$R2_OBJ_ETAG" != "$remote_ckpt_etag" ]]; then
      die "refusing to release remote checkpoint '${state_bucket}/${r2_key_rotation_ckpt}': ETag drift (expected=${remote_ckpt_etag}, observed=${R2_OBJ_ETAG})"
    fi
    r2_state_write_released_tombstone "$state_bucket" "$r2_key_rotation_ckpt" "$R2_OBJ_ETAG"
  fi
  if (( legacy_rot_lock_active == 1 )) && [[ -n "$legacy_rot_lock_etag" ]]; then
    r2_state_write_released_tombstone "$state_bucket" "$r2_key_rotation_lock" "$legacy_rot_lock_etag"
  fi
  r2_state_write_released_tombstone "$state_bucket" "$r2_key_ops_lock" "$lock_del_etag"
fi
rm -f "$checkpoint_file" "$lock_file"
echo "rotate-cloud-conv-secret: rotation complete (primaryFp=${new_fp}, sendKey=primary, nextFp=null); local & remote checkpoint and lock released (tombstone)"
cat <<EOF

rotate-cloud-conv-secret: IMPORTANT — update GitHub Actions secret PIKA_CLOUD_CONV_SECRET
  (and your local secret manager / 1Password .env.op) to the new PRIMARY secret (fp=${new_fp})
  so subsequent CI deploys and signed auth-status verifications stay in sync!
EOF
