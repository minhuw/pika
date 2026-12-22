#!/usr/bin/env bash
# Resumable 3-phase HMAC secret rotation across workers/pika-edge and workers/pika-conv
# with non-secret local checkpointing, cross-deploy lock, and Edge-aggregated
# GET /__internal/cloud-conv/auth-status fingerprint verification (RFC-010 §4.2.6).
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

edge_dir="$repo_root/workers/pika-edge"
conv_dir="$repo_root/workers/pika-conv"
wrangler_bin="${WRANGLER_BIN:-wrangler}"
with_secrets_bin="$script_dir/with-secrets.sh"

state_dir="${PIKA_CLOUD_CONV_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/pika/cloud-conv}"
checkpoint_file=""
lock_file="${PIKA_CLOUD_CONV_ROTATION_LOCK_FILE:-}"
state_bucket="${PIKA_CLOUD_DEPLOY_STATE_BUCKET:-}"
cf_api_base="${CLOUDFLARE_API_BASE_URL:-https://api.cloudflare.com/client/v4}"
cf_api_base="${cf_api_base%/}"
r2_key_rotation_lock="_pika-ops/cloud-conv/rotation-lock.json"
r2_key_rotation_ckpt="_pika-ops/cloud-conv/rotation-checkpoint.json"
current_host="$(hostname 2>/dev/null || echo unknown)"
lease_id=""

edge_url="${PIKA_EDGE_URL:-}"
dwell_sec="${DWELL_SEC:-360}"
poll_attempts="${PIKA_ROTATE_POLL_ATTEMPTS:-5}"
poll_interval_sec="${PIKA_ROTATE_POLL_INTERVAL_SEC:-2}"

unsafe_test_dwell=0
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
    - Sign GET /__internal/cloud-conv/auth-status with Key-Id: next and assert
      edge.sendKey == "next" && conv.sendKey == "next"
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
    - Run `wrangler secret delete PIKA_CLOUD_CONV_SECRET_NEXT --force` on BOTH Workers
    - Assert edge.nextFp == null && conv.nextFp == null
    - Remove checkpoint and release cross-deploy lock

Options:
  --edge-url <url>          Base URL of pika-edge (or set PIKA_EDGE_URL / PIKA_CUSTOM_DOMAIN)
  --edge-dir <dir>          Path to workers/pika-edge (default: workers/pika-edge)
  --conv-dir <dir>          Path to workers/pika-conv (default: workers/pika-conv)
  --wrangler-bin <bin>      Wrangler binary (default: $WRANGLER_BIN or wrangler)
  --state-dir <dir>         Directory for non-secret checkpoint & lock file
  --checkpoint-file <path>  Override checkpoint JSON file path
  --lock-file <path>        Override cross-deploy lock file path
  --state-bucket <bucket>   Shared Cloudflare R2 bucket for cross-machine rotation lock & checkpoint
                            (default: $PIKA_CLOUD_DEPLOY_STATE_BUCKET; stores
                            _pika-ops/cloud-conv/{rotation-lock,rotation-checkpoint}.json)
  --dwell-sec <seconds>     Dwell duration per phase (default: $DWELL_SEC or 360; enforced >= 360)
  --unsafe-test-dwell       Allow --dwell-sec < 360 strictly for mocked offline unit tests
  --resume                  Require an existing checkpoint and resume from the last unfinished step
  --status                  Print checkpoint status and live auth-status without mutating secrets
  --dry-run                 Verify preconditions and print planned steps without mutating secrets
  --no-op                   Bypass local 1Password secret loading
  -h, --help                Show this help text

Environment:
  PIKA_CLOUD_CONV_SECRET_NEW          Required new target HMAC secret (N); never written to disk
  PIKA_CLOUD_CONV_SECRET_OLD          Current/old PRIMARY HMAC secret (O); falls back to PIKA_CLOUD_CONV_SECRET
  PIKA_CLOUD_CONV_SECRET              Fallback env var for old PRIMARY secret (O)
  PIKA_EDGE_URL                       Base URL of pika-edge (e.g. https://pika.example.com)
  PIKA_CUSTOM_DOMAIN                  Fallback custom domain when PIKA_EDGE_URL is unset
  PIKA_BASE_PATH                      Optional mount path prefix when using PIKA_CUSTOM_DOMAIN
  DWELL_SEC                           Default phase dwell in seconds (>= 360 unless --unsafe-test-dwell)
  WRANGLER_BIN                        Wrangler binary override
  PIKA_CLOUD_CONV_STATE_DIR           Directory holding rotation-checkpoint.json and rotation.lock
  PIKA_CLOUD_CONV_ROTATION_LOCK_FILE  Override path to rotation.lock (shared with scripts/deploy-edge.sh)
  PIKA_CLOUD_DEPLOY_STATE_BUCKET      Shared R2 bucket for cross-machine rotation lock & checkpoint
  CLOUDFLARE_ACCOUNT_ID               Cloudflare Account ID (required when --state-bucket is set)
  CLOUDFLARE_API_TOKEN                Cloudflare API token with R2 edit scope (required when --state-bucket is set)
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
      shift 2
      ;;
    --state-bucket=*)
      state_bucket="${1#*=}"
      [[ -n "$state_bucket" ]] || die "missing value for --state-bucket"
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
dryrun_ckpt_tmp=""
stage_lock_tmp=""
stage_ckpt_tmp=""
cleanup_tmp() {
  local f
  for f in "$r2_tmp_file" "$dryrun_ckpt_tmp" "$stage_lock_tmp" "$stage_ckpt_tmp"; do
    if [[ -n "$f" && -f "$f" ]]; then
      rm -f "$f"
    fi
  done
}
trap cleanup_tmp EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

lease_id="$(node --input-type=module -e 'import crypto from "node:crypto"; process.stdout.write(crypto.randomBytes(8).toString("hex"));')"

r2_state_validate_bucket_and_creds() {
  local bucket="$1"
  [[ -n "$bucket" ]] || die "shared R2 state bucket name is empty"
  if [[ ! "$bucket" =~ ^[a-zA-Z0-9._-]+$ ]] || [[ "$bucket" == *".."* ]]; then
    die "invalid R2 state bucket name: '${bucket}'"
  fi
  [[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]] || die "CLOUDFLARE_ACCOUNT_ID is required when --state-bucket / PIKA_CLOUD_DEPLOY_STATE_BUCKET is set"
  [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || die "CLOUDFLARE_API_TOKEN is required when --state-bucket / PIKA_CLOUD_DEPLOY_STATE_BUCKET is set"
}

R2_OBJ_STATUS=""
R2_OBJ_BODY=""
R2_OBJ_ERR=""
r2_state_get_object() {
  local bucket="$1"
  local key="$2"
  R2_OBJ_STATUS="error"
  R2_OBJ_BODY=""
  R2_OBJ_ERR=""

  local obj_url="${cf_api_base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${bucket}/objects/${key}"
  r2_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-r2-get.XXXXXX")"
  local http_code=""
  local curl_rc=0
  http_code="$(
    printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" \
      | curl -sS --max-time 30 -K - -o "$r2_tmp_file" -w '%{http_code}' "$obj_url"
  )" || curl_rc=$?

  if (( curl_rc != 0 )); then
    rm -f "$r2_tmp_file"
    r2_tmp_file=""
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
  elif [[ "$verdict" == "missing" ]]; then
    R2_OBJ_STATUS="missing"
  else
    R2_OBJ_STATUS="error"
    R2_OBJ_ERR="${verdict#error:}"
  fi

  rm -f "$r2_tmp_file"
  r2_tmp_file=""
  return 0
}

r2_state_put_file() {
  local bucket="$1"
  local key="$2"
  local src_file="$3"

  r2_state_validate_bucket_and_creds "$bucket"
  local obj_url="${cf_api_base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${bucket}/objects/${key}"
  r2_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-r2-put.XXXXXX")"
  local http_code=""
  local curl_rc=0
  http_code="$(
    printf 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "$CLOUDFLARE_API_TOKEN" \
      | curl -sS --max-time 30 -K - -X PUT --data-binary "@${src_file}" -o "$r2_tmp_file" -w '%{http_code}' "$obj_url"
  )" || curl_rc=$?
  local resp_body
  resp_body="$(cat "$r2_tmp_file" 2>/dev/null || true)"
  rm -f "$r2_tmp_file"
  r2_tmp_file=""

  if (( curl_rc != 0 )); then
    die "failed to write remote R2 state '${bucket}/${key}' (curl exit ${curl_rc})"
  fi

  local put_ok=""
  put_ok="$(
    HTTP_CODE="$http_code" BODY="$resp_body" node --input-type=module -e '
      const code = Number(process.env.HTTP_CODE);
      const trimmed = (process.env.BODY ?? "").trim();
      let parsed = null;
      if (trimmed.startsWith("{")) {
        try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
      }
      if ((code === 200 || code === 201 || code === 204) && !(parsed && parsed.success === false)) {
        process.stdout.write("ok");
      } else {
        process.stdout.write(`err:HTTP ${code} (${trimmed.slice(0, 200)})`);
      }
    '
  )"
  if [[ "$put_ok" != "ok" ]]; then
    die "failed to write remote R2 state '${bucket}/${key}': ${put_ok#err:}"
  fi
}

r2_state_delete_object() {
  local bucket="$1"
  local key="$2"

  r2_state_validate_bucket_and_creds "$bucket"
  local obj_url="${cf_api_base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${bucket}/objects/${key}"
  r2_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-rotate-r2-del.XXXXXX")"
  local http_code=""
  local curl_rc=0
  http_code="$(
    printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" \
      | curl -sS --max-time 30 -K - -X DELETE -o "$r2_tmp_file" -w '%{http_code}' "$obj_url"
  )" || curl_rc=$?
  local resp_body
  resp_body="$(cat "$r2_tmp_file" 2>/dev/null || true)"
  rm -f "$r2_tmp_file"
  r2_tmp_file=""

  if (( curl_rc != 0 )); then
    die "failed to delete remote R2 state '${bucket}/${key}' (curl exit ${curl_rc})"
  fi

  local del_ok=""
  del_ok="$(
    HTTP_CODE="$http_code" BODY="$resp_body" node --input-type=module -e '
      const code = Number(process.env.HTTP_CODE);
      const trimmed = (process.env.BODY ?? "").trim();
      let parsed = null;
      if (trimmed.startsWith("{")) {
        try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
      }
      const isNoSuchKey =
        parsed &&
        parsed.success === false &&
        Array.isArray(parsed.errors) &&
        parsed.errors.some((e) => Number(e?.code) === 10007);
      if (((code === 200 || code === 204) && !(parsed && parsed.success === false)) || (code === 404 && isNoSuchKey)) {
        process.stdout.write("ok");
      } else {
        process.stdout.write(`err:HTTP ${code} (${trimmed.slice(0, 200)})`);
      }
    '
  )"
  if [[ "$del_ok" != "ok" ]]; then
    die "failed to delete remote R2 state '${bucket}/${key}': ${del_ok#err:}"
  fi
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

# Atomically write non-secret lock file (mode 0600) and mirror to shared remote R2 state first.
write_lock_file() {
  local phase_label="$1"
  local old_fp_val="$2"
  local new_fp_val="$3"
  mkdir -p "$(dirname "$lock_file")"
  stage_lock_tmp="$(mktemp "$(dirname "$lock_file")/.rotation.lock.tmp.XXXXXX")"
  chmod 600 "$stage_lock_tmp"
  LOCK_TMP="$stage_lock_tmp" LOCK_PID="$$" LOCK_HOST="$current_host" LOCK_LEASE="$lease_id" LOCK_PHASE="$phase_label" OLD_FP="$old_fp_val" NEW_FP="$new_fp_val" node --input-type=module -e '
    import fs from "node:fs";
    const payload = {
      version: 1,
      pid: Number(process.env.LOCK_PID),
      host: process.env.LOCK_HOST,
      leaseId: process.env.LOCK_LEASE,
      phase: process.env.LOCK_PHASE,
      oldFp: process.env.OLD_FP || null,
      newFp: process.env.NEW_FP,
      updatedAt: new Date().toISOString(),
    };
    fs.writeFileSync(process.env.LOCK_TMP, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  '
  if [[ -n "$state_bucket" ]]; then
    r2_state_put_file "$state_bucket" "$r2_key_rotation_lock" "$stage_lock_tmp"
  fi
  mv -f "$stage_lock_tmp" "$lock_file"
  stage_lock_tmp=""
}

# Atomically initialize non-secret checkpoint JSON (mode 0600) and mirror to shared remote R2 state first.
init_checkpoint() {
  local old_fp_val="$1"
  local new_fp_val="$2"
  mkdir -p "$(dirname "$checkpoint_file")"
  stage_ckpt_tmp="$(mktemp "$(dirname "$checkpoint_file")/.rotation-ckpt.tmp.XXXXXX")"
  chmod 600 "$stage_ckpt_tmp"
  CKPT_TMP="$stage_ckpt_tmp" EDGE_URL="$edge_url" OLD_FP="$old_fp_val" NEW_FP="$new_fp_val" DWELL="$dwell_sec" node --input-type=module -e '
    import fs from "node:fs";
    const now = new Date().toISOString();
    const payload = {
      version: 1,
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
    r2_state_put_file "$state_bucket" "$r2_key_rotation_ckpt" "$stage_ckpt_tmp"
  fi
  mv -f "$stage_ckpt_tmp" "$checkpoint_file"
  stage_ckpt_tmp=""
}

mark_step_done() {
  local phase_label="$1"
  local step_name="$2"
  mkdir -p "$(dirname "$checkpoint_file")" "$(dirname "$lock_file")"
  stage_ckpt_tmp="$(mktemp "$(dirname "$checkpoint_file")/.rotation-ckpt.tmp.XXXXXX")"
  stage_lock_tmp="$(mktemp "$(dirname "$lock_file")/.rotation.lock.tmp.XXXXXX")"
  chmod 600 "$stage_ckpt_tmp" "$stage_lock_tmp"
  CKPT="$checkpoint_file" CKPT_TMP="$stage_ckpt_tmp" LOCK_TMP="$stage_lock_tmp" LOCK_PID="$$" LOCK_HOST="$current_host" LOCK_LEASE="$lease_id" PHASE="$phase_label" STEP="$step_name" OLD_FP="$old_fp" NEW_FP="$new_fp" node --input-type=module -e '
    import fs from "node:fs";
    const now = new Date().toISOString();
    const c = JSON.parse(fs.readFileSync(process.env.CKPT, "utf8"));
    c.phase = process.env.PHASE;
    c.steps[process.env.STEP] = true;
    c.updatedAt = now;
    fs.writeFileSync(process.env.CKPT_TMP, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
    const lockPayload = {
      version: 1,
      pid: Number(process.env.LOCK_PID),
      host: process.env.LOCK_HOST,
      leaseId: process.env.LOCK_LEASE,
      phase: process.env.PHASE,
      oldFp: process.env.OLD_FP || null,
      newFp: process.env.NEW_FP,
      updatedAt: now,
    };
    fs.writeFileSync(process.env.LOCK_TMP, JSON.stringify(lockPayload, null, 2) + "\n", { mode: 0o600 });
  '
  if [[ -n "$state_bucket" ]]; then
    r2_state_put_file "$state_bucket" "$r2_key_rotation_ckpt" "$stage_ckpt_tmp"
    r2_state_put_file "$state_bucket" "$r2_key_rotation_lock" "$stage_lock_tmp"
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

delete_worker_secret() {
  local worker_label="$1"
  local dir_path="$2"
  local secret_name="$3"
  echo "rotate-cloud-conv-secret: [${worker_label}] wrangler secret delete ${secret_name}"
  (
    cd "$dir_path"
    "$wrangler_bin" secret delete "$secret_name" --force
  )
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
    elif [[ "$R2_OBJ_STATUS" == "found" ]]; then
      echo "rotate-cloud-conv-secret: remote checkpoint (r2://${state_bucket}/${r2_key_rotation_ckpt}):"
      printf '%s\n' "$R2_OBJ_BODY"
    else
      echo "rotate-cloud-conv-secret: no active remote checkpoint in r2://${state_bucket}/${r2_key_rotation_ckpt}"
    fi
    r2_state_get_object "$state_bucket" "$r2_key_rotation_lock"
    if [[ "$R2_OBJ_STATUS" == "error" ]]; then
      die "failed to read remote lock from R2 bucket '${state_bucket}': ${R2_OBJ_ERR}"
    elif [[ "$R2_OBJ_STATUS" == "found" ]]; then
      echo "rotate-cloud-conv-secret: active remote lock (r2://${state_bucket}/${r2_key_rotation_lock}):"
      printf '%s\n' "$R2_OBJ_BODY"
    else
      echo "rotate-cloud-conv-secret: no active remote lock in r2://${state_bucket}/${r2_key_rotation_lock}"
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

# Read shared remote R2 checkpoint & lock (when --state-bucket / PIKA_CLOUD_DEPLOY_STATE_BUCKET is set)
# and reconcile with local state for cross-machine crash recovery & mutual exclusion (P1-13).
remote_ckpt_found=0
remote_ckpt_body=""
remote_lock_found=0
remote_lock_body=""
if [[ -n "$state_bucket" ]]; then
  r2_state_get_object "$state_bucket" "$r2_key_rotation_ckpt"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "failed to read shared remote rotation checkpoint from R2 bucket '${state_bucket}' (${R2_OBJ_ERR}); refusing to mutate secrets while remote state is unreadable"
  elif [[ "$R2_OBJ_STATUS" == "found" ]]; then
    remote_ckpt_found=1
    remote_ckpt_body="$R2_OBJ_BODY"
  fi

  r2_state_get_object "$state_bucket" "$r2_key_rotation_lock"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "failed to read shared remote rotation lock from R2 bucket '${state_bucket}' (${R2_OBJ_ERR}); refusing to mutate secrets while remote state is unreadable"
  elif [[ "$R2_OBJ_STATUS" == "found" ]]; then
    remote_lock_found=1
    remote_lock_body="$R2_OBJ_BODY"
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

resuming=0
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
  if (( require_resume == 1 )); then
    die "--resume specified, but no checkpoint file found locally ($checkpoint_file) or remotely (bucket=${state_bucket:-<unset>})"
  fi
  [[ -n "$old_secret" ]] || die "PIKA_CLOUD_CONV_SECRET_OLD (or PIKA_CLOUD_CONV_SECRET) is required to start a new rotation"
  if [[ -e "$lock_file" ]]; then
    die "rotation lock already exists at $lock_file without matching checkpoint $checkpoint_file; refusing to overwrite"
  fi
  if (( remote_lock_found == 1 )); then
    die "remote rotation lock already exists in R2 bucket '${state_bucket}' (${r2_key_rotation_lock}) without matching checkpoint; refusing to overwrite"
  fi
fi

# Guard against two simultaneous active rotation processes on the same local or remote lock.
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

if (( remote_lock_found == 1 )); then
  remote_lock_check="$(
    BODY="$remote_lock_body" NEW_FP="$new_fp" CUR_HOST="$current_host" CUR_PID="$$" node --input-type=module -e '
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
  if [[ "$remote_lock_check" == err:* ]]; then
    die "${remote_lock_check#err:}"
  elif [[ "$remote_lock_check" == samehost_pid:* ]]; then
    rem_pid="${remote_lock_check#samehost_pid:}"
    if kill -0 "$rem_pid" 2>/dev/null; then
      die "another rotation process on this host (pid=${rem_pid}) currently holds remote R2 rotation lock in '${state_bucket}'"
    fi
  fi
fi

if (( dry_run == 1 )); then
  fetch_auth_status_any "$old_secret" "$new_secret" || die "$AUTH_STATUS_LAST_ERR"
  echo "rotate-cloud-conv-secret: [dry-run] authenticated via key_id=${AUTH_STATUS_KEY_USED}"
  echo "rotate-cloud-conv-secret: [dry-run] live auth-status=${AUTH_STATUS_BODY}"
  echo "rotate-cloud-conv-secret: [dry-run] would rotate oldFp=${old_fp:-<resumed>} -> newFp=${new_fp} with dwell=${dwell_sec}s across $edge_dir and $conv_dir (state_bucket=${state_bucket:-local-only})"
  exit 0
fi

# Starting fresh: assert clean pre-Phase 1 steady state BEFORE creating lock or mutating any secret!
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

  # Acquire persistent lock + initial non-secret checkpoint BEFORE first mutation.
  # NOTE: Lock and checkpoint are intentionally preserved on crash/error so deploys remain
  # blocked and a subsequent run resumes deterministically (including on another machine).
  write_lock_file "phase1" "$old_fp" "$new_fp"
  init_checkpoint "$old_fp" "$new_fp"
else
  # Refresh lock lease/PID, ensure remote checkpoint is mirrored, & probe live auth-status using active PRIMARY or NEXT.
  write_lock_file "$(ckpt_get_field "phase")" "$old_fp" "$new_fp"
  if [[ -n "$state_bucket" && "$remote_ckpt_found" == "0" ]]; then
    r2_state_put_file "$state_bucket" "$r2_key_rotation_ckpt" "$checkpoint_file"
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
  poll_assert_auth_status "phase2" "next" '
    if (d?.edge?.sendKey !== "next" || d?.conv?.sendKey !== "next") {
      process.stdout.write(`err:expected sendKey=next on both (edge=${d?.edge?.sendKey}, conv=${d?.conv?.sendKey})`);
    } else if (d?.edge?.nextFp !== newFp || d?.conv?.nextFp !== newFp) {
      process.stdout.write(`err:expected nextFp=${newFp} on both (edge=${d?.edge?.nextFp}, conv=${d?.conv?.nextFp})`);
    } else {
      process.stdout.write(`ok:edge.sendKey=conv.sendKey=next (Key-Id:next verified)`);
    }
  '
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
# Phase 3c (Cleanup): delete NEXT on both Workers, assert nextFp == null, release lock
# ---------------------------------------------------------------------------
if [[ "$(ckpt_get_step "phase3c_edge_next_delete")" != "true" ]]; then
  delete_worker_secret "edge" "$edge_dir" "PIKA_CLOUD_CONV_SECRET_NEXT"
  mark_step_done "phase3c" "phase3c_edge_next_delete"
fi
if [[ "$(ckpt_get_step "phase3c_conv_next_delete")" != "true" ]]; then
  delete_worker_secret "conv" "$conv_dir" "PIKA_CLOUD_CONV_SECRET_NEXT"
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
  r2_state_delete_object "$state_bucket" "$r2_key_rotation_ckpt"
  r2_state_delete_object "$state_bucket" "$r2_key_rotation_lock"
fi
rm -f "$checkpoint_file" "$lock_file"
echo "rotate-cloud-conv-secret: rotation complete (primaryFp=${new_fp}, sendKey=primary, nextFp=null); local & remote checkpoint and lock released"
