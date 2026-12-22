#!/usr/bin/env bash
# Sync wrangler.toml file(s) from Terraform state, build apps/web/dist,
# and deploy Cloudflare Worker(s) (`workers/pika-edge`, optional `workers/pika-tail`,
# and optional `workers/pika-conv` per RFC-010 §4.2.6).
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

tf_dir="$repo_root/deploy/terraform"
worker_dir="$repo_root/workers/pika-edge"
tail_worker_dir="$repo_root/workers/pika-tail"
conv_worker_dir="$repo_root/workers/pika-conv"
web_dist_dir="$repo_root/apps/web/dist"
with_secrets_bin="$script_dir/with-secrets.sh"

cloud_conv_state_dir="${PIKA_CLOUD_CONV_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/pika/cloud-conv}"
rotation_lock_file="${PIKA_CLOUD_CONV_ROTATION_LOCK_FILE:-$cloud_conv_state_dir/rotation.lock}"
cf_api_base="${CLOUDFLARE_API_BASE_URL:-https://api.cloudflare.com/client/v4}"
cf_api_base="${cf_api_base%/}"

state_bucket="${PIKA_CLOUD_DEPLOY_STATE_BUCKET:-}"
state_bucket_explicit=0
if [[ -n "$state_bucket" ]]; then
  state_bucket_explicit=1
fi
r2_key_highwater="_pika-ops/cloud-conv/pi-durable-highwater.json"
r2_key_rotation_lock="_pika-ops/cloud-conv/rotation-lock.json"
r2_key_deploy_lock="_pika-ops/cloud-conv/deploy-lock.json"

tf_bin="${TF_BIN:-}"
wrangler_bin="${WRANGLER_BIN:-wrangler}"
verify_url="${PIKA_EDGE_URL:-}"
expected_health_version="${PIKA_EXPECTED_HEALTH_VERSION:-}"
conv_version_override="${PIKA_CONV_VERSION:-}"
verify_attempts="${PIKA_VERIFY_ATTEMPTS:-5}"
verify_interval_sec="${PIKA_VERIFY_INTERVAL_SEC:-2}"
owner_token="${PIKA_OWNER_TOKEN:-}"
decomm_cookie="${PIKA_DECOMMISSION_COOKIE:-}"
decomm_tokens_json="${PIKA_DECOMMISSION_TOKENS_JSON:-}"

sync_only=0
skip_web_build=0
skip_verify=0
dry_run=0
edge_only=0
allow_conv_downgrade=0
sync_auth_secret=0
sync_turn_secret=0
sync_tail_secret=0
sync_cloud_conv_secret=0
check_decommission=0
freeze_cloud=0
global_decommission=0
no_op=0
wrangler_args=()

orig_args=()
if (( $# > 0 )); then
  orig_args=("$@")
fi

usage() {
  cat <<'EOF'
Usage: scripts/deploy-edge.sh [options] [-- <extra wrangler deploy args>]

Syncs workers/pika-edge/wrangler.toml (and optional workers/pika-tail/wrangler.toml,
workers/pika-conv/wrangler.toml) from Terraform outputs, builds apps/web/dist,
and deploys the Cloudflare Worker DAG with Wrangler:
  1. Refuses deployment if a local or shared remote R2 cloud-conv secret rotation lock exists.
  2. When enable_cloud_conv=true (and not --edge-only):
     - Reads shared remote R2 state (`_pika-ops/cloud-conv/rotation-lock.json`,
       `_pika-ops/cloud-conv/deploy-lock.json`, and
       `_pika-ops/cloud-conv/pi-durable-highwater.json`) from `--state-bucket` /
       `PIKA_CLOUD_DEPLOY_STATE_BUCKET` (defaulting to Terraform `r2_bucket_name`).
       Acquires atomic R2 deploy lock (`If-None-Match: *`) and records `pendingVersion`
       intent (`If-None-Match` / `If-Match`) BEFORE calling `wrangler deploy` on
       `workers/pika-conv` (confirming `max(version, pendingVersion)` on success, and
       blocking downgrade below `max(version, pendingVersion)` even after a mid-deploy crash).
       Fails closed if remote state is configured and unreadable (while `--edge-only`
       rollback remains unaffected).
     - Probes Edge Worker existence strictly via Cloudflare Workers REST API
       (`GET /accounts/{id}/workers/scripts/{name}`, checking HTTP 404 + codes 10007/10090).
     - Runs no-write E0 bootstrap deploy ONLY if Edge Worker does not exist yet.
     - Injects candidate `PIKA_CONV_VERSION` (`<workers/pika-conv/package.json version>-<short-sha>`)
       into `workers/pika-conv` via `--var PIKA_CONV_VERSION:...`.
     - When target config enables `PIKA_CLOUD_CONV_ACCEPT_NEW = "true"`:
       * Requires a resolvable live verification URL and `PIKA_CLOUD_CONV_SECRET` (or `_NEXT`),
         and refuses `--skip-verify`.
       * Probes live `/api/health` and signed `GET /__internal/cloud-conv/auth-status` BEFORE
         deploying anything (`edge.stage1Capable === true`, `proto == 1`, matching fingerprints).
       * If live Edge does NOT yet report `edge.stage1Capable === true` (e.g. `v0.4.1` or
         fresh E0 bootstrap): deploys ONLY the no-write Stage 1 baseline
         (`PIKA_CLOUD_CONV_ACCEPT_NEW="false"`), verifies `/api/health` + signed `auth-status`,
         and STOPS (exits non-zero) — NEVER self-satisfying Stage 1 and enabling `ACCEPT_NEW=true`
         in the same run.
       * When Stage 1 WAS already live prior to deploy: NEVER reuses the pre-deploy probe across
         a new `workers/pika-conv` deploy! After deploying candidate `pika-conv`, deploys
         temporary no-write Edge (`ACCEPT_NEW="false"`), re-verifies signed `auth-status`
         asserting `conv.workerVersion == expectedConvVersion`, `proto == 1`,
         `edge.stage1Capable === true`, and matching `{edge, conv}` fingerprints, and ONLY THEN
         deploys final `ACCEPT_NEW="true"` Edge and re-verifies.
     - Deploys workers/pika-tail (if enabled), then workers/pika-conv, then workers/pika-edge.
     - Verifies live /api/health and Edge-aggregated GET /__internal/cloud-conv/auth-status
       key fingerprints and candidate workerVersion when configured.

When run locally with a `.env.op` file (and not in CI), automatically wraps
itself via `scripts/with-secrets.sh --scope cloudflare` to load missing
Cloudflare/R2 credentials from 1Password.

Options:
  --tf-bin <bin>               Terraform/OpenTofu binary (default: $TF_BIN, else terraform, then tofu)
  --tf-dir <dir>               Terraform configuration directory (default: deploy/terraform)
  --edge-dir <dir>             Edge Worker directory (default: workers/pika-edge)
  --tail-dir <dir>             Tail Worker directory (default: workers/pika-tail)
  --conv-dir <dir>             Cloud Conv Worker directory (default: workers/pika-conv)
  --web-dist-dir <dir>         Built web dist directory (default: apps/web/dist)
  --rotation-lock-file <path>  Rotation lock file path (default: $PIKA_CLOUD_CONV_ROTATION_LOCK_FILE)
  --state-bucket <bucket>      Shared R2 bucket for cloud-conv deploy high-water & rotation lock
                               (default: $PIKA_CLOUD_DEPLOY_STATE_BUCKET, else Terraform r2_bucket_name)
  --verify-url <url>           Override live Edge base URL for /api/health & auth-status verification
  --expected-health-version <v> Require /api/health .version to equal <v>
  --conv-version <v>           Override candidate PIKA_CONV_VERSION (default: <pika-conv package.json version>-<short git SHA>)
  --sync-only                  Only write wrangler.toml file(s); skip web build and wrangler deploy
  --skip-web-build             Skip `pnpm run build:web` (expects web dist dir to already exist)
  --skip-verify                Skip post-deploy live /api/health & auth-status verification (refused when ACCEPT_NEW=true)
  --edge-only                  Rollback mode: deploy ONLY workers/pika-edge, leaving workers/pika-conv untouched
  --allow-conv-downgrade       Override forward-only @earendil-works/pi-durable downgrade guard (ONLY if zero DOs opened on newer version)
  --check-decommission         Audit live tenant freeze & full-pagination `?order=id&includeSealed=true` emptiness (P1-10)
  --global                     With --check-decommission/--freeze-cloud: fetch ALL historical & active tenants via signed
                               GET /__internal/cloud-conv/tenants and audit every tenant before namespace teardown (P0-03)
  --freeze-cloud               Call POST /api/v1/cloud/freeze before decommissioning audit (implies --check-decommission)
  --owner-token <token>        Owner `pko_...` Bearer token for --check-decommission / --freeze-cloud (or PIKA_OWNER_TOKEN)
  --sync-auth-secret           Push PIKA_AUTH_PASSWORD_HASH (preferred) or PIKA_AUTH_PASSWORD via `wrangler secret put`
  --sync-turn-secret           Push PIKA_TURN_API_TOKEN to workers/pika-edge via `wrangler secret put`
  --sync-tail-secret           Push PIKA_TAIL_INGEST_SECRET to workers/pika-edge (and workers/pika-tail when enabled)
  --sync-cloud-conv-secret     Push PIKA_CLOUD_CONV_SECRET and PIKA_CLOUD_CONV_SEND_KEY to edge & conv workers
  --no-op                      Bypass local 1Password secret loading even if `.env.op` exists
  --dry-run                    Validate Terraform outputs, lock, and guards without writing files or deploying
  -h, --help                   Show this help text

Environment:
  TF_BIN                              Fallback Terraform/OpenTofu binary when --tf-bin is omitted
  WRANGLER_BIN                        Wrangler binary name or path (default: wrangler)
  CLOUDFLARE_API_TOKEN                Cloudflare API token used by REST API probe & wrangler deploy
  CLOUDFLARE_ACCOUNT_ID               Cloudflare Account ID (required for direct REST API probe when enable_cloud_conv=true)
  CLOUDFLARE_API_BASE_URL             Override Cloudflare API base URL (default: https://api.cloudflare.com/client/v4)
  R2_ACCESS_KEY_ID                    R2 S3 access key ID (mapped to AWS_ACCESS_KEY_ID if unset)
  R2_SECRET_ACCESS_KEY                R2 S3 secret access key (mapped to AWS_SECRET_ACCESS_KEY if unset)
  PIKA_EDGE_URL                       Explicit Edge base URL for live verification
  PIKA_CUSTOM_DOMAIN                  Optional custom domain hostname for live verification
  PIKA_CLOUD_CONV_ENABLED             When truthy, requires Terraform enable_cloud_conv output to be true
  PIKA_CLOUD_CONV_SECRET              PRIMARY shared HMAC secret (for --sync-cloud-conv-secret & auth-status verification)
  PIKA_CLOUD_CONV_SECRET_NEXT         Optional NEXT shared HMAC secret (for auth-status fallback verification)
  PIKA_CLOUD_CONV_SEND_KEY            Active send key selector for --sync-cloud-conv-secret (default: primary)
  PIKA_CLOUD_CONV_STATE_DIR           Local state dir for rotation lock & pi-durable version tracking
  PIKA_CLOUD_CONV_ROTATION_LOCK_FILE  Override path to secret rotation lock file
  PIKA_CLOUD_DEPLOY_STATE_BUCKET      Shared R2 bucket for `_pika-ops/cloud-conv/*` high-water & rotation lock
  PIKA_CONV_VERSION                   Override candidate workers/pika-conv build version (default: <pkg-ver>-<short-sha>)
  PIKA_CONV_LIVE_PI_DURABLE_VERSION   Optional override for live deployed @earendil-works/pi-durable version check
  PIKA_OWNER_TOKEN                    Owner `pko_...` Bearer token for --check-decommission / --freeze-cloud
  PIKA_DECOMMISSION_COOKIE            Optional owner Cookie header for --check-decommission / --freeze-cloud
  PIKA_DECOMMISSION_TOKENS_JSON       Optional JSON map `{"<uid>":"pko_..."}` of per-tenant owner tokens for --global audit
  PIKA_AUTH_PASSWORD_HASH             Optional PBKDF2/SHA-256 auth hash pushed by --sync-auth-secret
  PIKA_AUTH_PASSWORD                  Optional fallback plaintext password pushed by --sync-auth-secret
  PIKA_TURN_API_TOKEN                 Optional Cloudflare Realtime TURN API token pushed by --sync-turn-secret
  PIKA_TAIL_INGEST_SECRET             Optional pika-tail shared ingest secret pushed by --sync-tail-secret
  PIKA_NO_OP, CI                      Bypass 1Password when set to 1/true
  PIKA_OP_ENV_FILE                    Override default `.env.op` path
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
    --edge-dir)
      require_arg "$1" "$#"
      worker_dir="$2"
      shift 2
      ;;
    --edge-dir=*)
      worker_dir="${1#*=}"
      [[ -n "$worker_dir" ]] || die "missing value for --edge-dir"
      shift
      ;;
    --tail-dir)
      require_arg "$1" "$#"
      tail_worker_dir="$2"
      shift 2
      ;;
    --tail-dir=*)
      tail_worker_dir="${1#*=}"
      [[ -n "$tail_worker_dir" ]] || die "missing value for --tail-dir"
      shift
      ;;
    --conv-dir)
      require_arg "$1" "$#"
      conv_worker_dir="$2"
      shift 2
      ;;
    --conv-dir=*)
      conv_worker_dir="${1#*=}"
      [[ -n "$conv_worker_dir" ]] || die "missing value for --conv-dir"
      shift
      ;;
    --web-dist-dir)
      require_arg "$1" "$#"
      web_dist_dir="$2"
      shift 2
      ;;
    --web-dist-dir=*)
      web_dist_dir="${1#*=}"
      [[ -n "$web_dist_dir" ]] || die "missing value for --web-dist-dir"
      shift
      ;;
    --rotation-lock-file)
      require_arg "$1" "$#"
      rotation_lock_file="$2"
      shift 2
      ;;
    --rotation-lock-file=*)
      rotation_lock_file="${1#*=}"
      [[ -n "$rotation_lock_file" ]] || die "missing value for --rotation-lock-file"
      shift
      ;;
    --state-bucket)
      require_arg "$1" "$#"
      state_bucket="$2"
      state_bucket_explicit=1
      shift 2
      ;;
    --state-bucket=*)
      state_bucket="${1#*=}"
      [[ -n "$state_bucket" ]] || die "missing value for --state-bucket"
      state_bucket_explicit=1
      shift
      ;;
    --check-decommission)
      check_decommission=1
      shift
      ;;
    --global)
      global_decommission=1
      shift
      ;;
    --freeze-cloud)
      freeze_cloud=1
      check_decommission=1
      shift
      ;;
    --owner-token)
      require_arg "$1" "$#"
      owner_token="$2"
      shift 2
      ;;
    --owner-token=*)
      owner_token="${1#*=}"
      [[ -n "$owner_token" ]] || die "missing value for --owner-token"
      shift
      ;;
    --verify-url)
      require_arg "$1" "$#"
      verify_url="$2"
      shift 2
      ;;
    --verify-url=*)
      verify_url="${1#*=}"
      [[ -n "$verify_url" ]] || die "missing value for --verify-url"
      shift
      ;;
    --expected-health-version)
      require_arg "$1" "$#"
      expected_health_version="$2"
      shift 2
      ;;
    --expected-health-version=*)
      expected_health_version="${1#*=}"
      [[ -n "$expected_health_version" ]] || die "missing value for --expected-health-version"
      shift
      ;;
    --conv-version)
      require_arg "$1" "$#"
      conv_version_override="$2"
      shift 2
      ;;
    --conv-version=*)
      conv_version_override="${1#*=}"
      [[ -n "$conv_version_override" ]] || die "missing value for --conv-version"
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
    --skip-verify)
      skip_verify=1
      shift
      ;;
    --edge-only)
      edge_only=1
      shift
      ;;
    --allow-conv-downgrade)
      allow_conv_downgrade=1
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
    --sync-cloud-conv-secret)
      sync_cloud_conv_secret=1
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

wrangler_toml="$worker_dir/wrangler.toml"
tail_wrangler_toml="$tail_worker_dir/wrangler.toml"
conv_wrangler_toml="$conv_worker_dir/wrangler.toml"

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

if (( global_decommission == 1 && check_decommission == 0 )); then
  die "--global requires --check-decommission or --freeze-cloud"
fi

# Helper: compute non-secret 12-hex SHA-256 fingerprint without exposing secret on argv.
secret_fingerprint() {
  local secret_val="$1"
  SECRET_VAL="$secret_val" node --input-type=module -e '
    import crypto from "node:crypto";
    process.stdout.write(
      crypto.createHash("sha256").update(process.env.SECRET_VAL ?? "", "utf8").digest("hex").slice(0, 12),
    );
  '
}

# Helper: sign internal Edge cloud-conv route using RFC-010 §4.1.4 UTF-8-length-prefixed HMAC-SHA256
# with uid="", convId="", scopeExtra="" (matches /__internal/cloud-conv/auth-status and /__internal/cloud-conv/tenants).
sign_cloud_conv_internal_hmac() {
  local secret_val="$1"
  local key_id="$2"
  local timestamp_ms="$3"
  local rel_path="$4"
  local dir="${5:-c2e}"
  local method="${6:-GET}"
  SECRET_VAL="$secret_val" KEY_ID="$key_id" TS_MS="$timestamp_ms" REL_PATH="$rel_path" HMAC_DIR="$dir" HMAC_METHOD="$method" node --input-type=module -e '
    import crypto from "node:crypto";
    const normPath = (process.env.REL_PATH || "/").replace(/\/+$/, "") || "/";
    const msg = [
      "pika-cloud-conv/v1",
      process.env.HMAC_DIR,
      process.env.KEY_ID,
      process.env.TS_MS,
      "0:",
      "0:",
      process.env.HMAC_METHOD.toUpperCase(),
      normPath,
      "0:",
    ].join("\n");
    process.stdout.write(
      crypto.createHmac("sha256", Buffer.from(process.env.SECRET_VAL ?? "", "utf8")).update(msg, "utf8").digest("hex"),
    );
  '
}

# Helper: sign GET /__internal/cloud-conv/auth-status using RFC-010 §4.1.4 UTF-8-length-prefixed HMAC-SHA256.
sign_auth_status_hmac() {
  local secret_val="$1"
  local key_id="$2"
  local timestamp_ms="$3"
  local dir="${4:-c2e}"
  sign_cloud_conv_internal_hmac "$secret_val" "$key_id" "$timestamp_ms" "/__internal/cloud-conv/auth-status" "$dir" "GET"
}

# Helper: audit one tenant's freeze status and two consecutive full-pagination passes of
# GET /api/v1/cloud/conversations?order=id&includeSealed=true.
# Returns 0 on PASS, returns 1 with TENANT_AUDIT_ERR / TENANT_AUDIT_SUMMARY populated on failure.
TENANT_AUDIT_ERR=""
TENANT_AUDIT_SUMMARY=""
audit_single_tenant_decommission() {
  local tenant_base_url="${1%/}"
  local tenant_label="$2"
  local tenant_auth_cfg="$3"
  local origin="$4"
  TENANT_AUDIT_ERR=""
  TENANT_AUDIT_SUMMARY=""

  local resp_tmp
  resp_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-decomm.XXXXXX")"
  trap 'rm -f "$resp_tmp"' RETURN

  if (( freeze_cloud == 1 )); then
    local freeze_post_url="${tenant_base_url}/api/v1/cloud/freeze"
    echo "deploy-edge: [${tenant_label}] bumping tenant cloud:freeze_gen via POST ${freeze_post_url}"
    local post_code=""
    local post_rc=0
    post_code="$(
      {
        printf 'header = "Accept: application/json"\n'
        printf 'header = "Content-Type: application/json"\n'
        printf 'header = "Origin: %s"\n' "$origin"
        if [[ -n "$tenant_auth_cfg" ]]; then
          printf '%s\n' "$tenant_auth_cfg"
        fi
      } | curl -sS --max-time 20 -K - -X POST --data '{}' -o "$resp_tmp" -w '%{http_code}' "$freeze_post_url"
    )" || post_rc=$?
    local post_body
    post_body="$(cat "$resp_tmp" 2>/dev/null || true)"
    if (( post_rc != 0 )); then
      TENANT_AUDIT_ERR="[${tenant_label}] POST ${freeze_post_url} network failure (curl exit ${post_rc})"
      return 1
    fi
    if [[ "$post_code" != "200" ]]; then
      TENANT_AUDIT_ERR="[${tenant_label}] POST ${freeze_post_url} failed with HTTP ${post_code}: ${post_body:0:200}"
      return 1
    fi
    echo "deploy-edge: [${tenant_label}] POST /api/v1/cloud/freeze succeeded: ${post_body}"
  fi

  local freeze_get_url="${tenant_base_url}/api/v1/cloud/freeze"
  echo "deploy-edge: [${tenant_label}] auditing tenant freeze status via GET ${freeze_get_url}"
  local get_code=""
  local get_rc=0
  get_code="$(
    {
      printf 'header = "Accept: application/json"\n'
      if [[ -n "$tenant_auth_cfg" ]]; then
        printf '%s\n' "$tenant_auth_cfg"
      fi
    } | curl -sS --max-time 20 -K - -o "$resp_tmp" -w '%{http_code}' "$freeze_get_url"
  )" || get_rc=$?
  local freeze_body
  freeze_body="$(cat "$resp_tmp" 2>/dev/null || true)"
  if (( get_rc != 0 )); then
    TENANT_AUDIT_ERR="[${tenant_label}] GET ${freeze_get_url} network failure (curl exit ${get_rc}); forbidding decommissioning teardown"
    return 1
  fi
  if [[ "$get_code" != "200" ]]; then
    TENANT_AUDIT_ERR="[${tenant_label}] GET ${freeze_get_url} returned HTTP ${get_code} (${freeze_body:0:200}); forbidding decommissioning teardown"
    return 1
  fi

  local freeze_check
  freeze_check="$(
    BODY="$freeze_body" node --input-type=module -e '
      let d;
      try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("err:invalid JSON from /api/v1/cloud/freeze"); process.exit(0); }
      const keys = ["freezeGen", "totalConversations", "initializingCount", "activeCount", "sealedCount", "deletingCount", "pendingPurgesCount"];
      for (const k of keys) {
        if (typeof d?.[k] !== "number" || !Number.isFinite(d[k]) || d[k] < 0) {
          process.stdout.write(`err:missing or invalid numeric field ${k} in /api/v1/cloud/freeze response`);
          process.exit(0);
        }
      }
      const issues = [];
      if (d.freezeGen < 1) issues.push(`freezeGen=${d.freezeGen} (< 1; run POST /api/v1/cloud/freeze first)`);
      if (d.totalConversations > 0) issues.push(`totalConversations=${d.totalConversations}`);
      if (d.initializingCount > 0) issues.push(`initializingCount=${d.initializingCount}`);
      if (d.activeCount > 0) issues.push(`activeCount=${d.activeCount}`);
      if (d.sealedCount > 0) issues.push(`sealedCount=${d.sealedCount}`);
      if (d.deletingCount > 0) issues.push(`deletingCount=${d.deletingCount}`);
      if (d.pendingPurgesCount > 0) issues.push(`pendingPurgesCount=${d.pendingPurgesCount}`);
      const summary = keys.map((k) => `${k}=${d[k]}`).join(" ");
      if (issues.length > 0) {
        process.stdout.write(`blocked:${issues.join(", ")} (${summary})`);
      } else {
        process.stdout.write(`ok:${summary}`);
      }
    '
  )"

  if [[ "$freeze_check" == err:* ]]; then
    TENANT_AUDIT_ERR="[${tenant_label}] decommissioning freeze audit failed: ${freeze_check#err:}"
    return 1
  fi

  # Two consecutive full-pagination passes of GET /api/v1/cloud/conversations?order=id&includeSealed=true.
  local pass_ids_1=""
  local pass_ids_2=""
  local pass_num
  for pass_num in 1 2; do
    local cursor=""
    local page_num=0
    local seen_cursors="|"
    local pass_ids=""
    while true; do
      page_num=$((page_num + 1))
      if (( page_num > 50 )); then
        TENANT_AUDIT_ERR="[${tenant_label}] decommissioning enumeration pass ${pass_num} exceeded 50 pages; aborting"
        return 1
      fi
      local list_url="${tenant_base_url}/api/v1/cloud/conversations?order=id&includeSealed=true&limit=100"
      if [[ -n "$cursor" ]]; then
        local enc_cursor
        enc_cursor="$(RAW_CURSOR="$cursor" node --input-type=module -e 'process.stdout.write(encodeURIComponent(process.env.RAW_CURSOR))')"
        list_url="${list_url}&cursor=${enc_cursor}"
      fi
      local list_code=""
      local list_rc=0
      list_code="$(
        {
          printf 'header = "Accept: application/json"\n'
          if [[ -n "$tenant_auth_cfg" ]]; then
            printf '%s\n' "$tenant_auth_cfg"
          fi
        } | curl -sS --max-time 20 -K - -o "$resp_tmp" -w '%{http_code}' "$list_url"
      )" || list_rc=$?
      local list_body
      list_body="$(cat "$resp_tmp" 2>/dev/null || true)"
      if (( list_rc != 0 )); then
        TENANT_AUDIT_ERR="[${tenant_label}] GET ${list_url} network failure (curl exit ${list_rc}); forbidding decommissioning teardown"
        return 1
      fi
      if [[ "$list_code" != "200" ]]; then
        TENANT_AUDIT_ERR="[${tenant_label}] GET ${list_url} returned HTTP ${list_code} (${list_body:0:200}); forbidding decommissioning teardown"
        return 1
      fi
      local page_parsed
      page_parsed="$(
        BODY="$list_body" node --input-type=module -e '
          let d;
          try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("ERR\ninvalid JSON\n\n"); process.exit(0); }
          if (!Array.isArray(d?.items)) {
            process.stdout.write("ERR\nmissing items array\n\n");
            process.exit(0);
          }
          const ids = d.items.map((it) => String(it?.id ?? "<unknown>").replace(/[\r\n]+/g, ""));
          const next = typeof d.nextCursor === "string" && d.nextCursor.length > 0 ? d.nextCursor.replace(/[\r\n]+/g, "") : "";
          process.stdout.write(`OK\n${ids.length}\n${next}\n${ids.join(",")}`);
        '
      )"
      local p_status="" p_count="" p_next="" p_ids=""
      {
        IFS= read -r p_status || true
        IFS= read -r p_count || true
        IFS= read -r p_next || true
        IFS= read -r p_ids || true
      } <<< "$page_parsed"
      if [[ "$p_status" != "OK" ]]; then
        TENANT_AUDIT_ERR="[${tenant_label}] decommissioning enumeration pass ${pass_num} page ${page_num} failed: ${p_count}"
        return 1
      fi
      if [[ -n "$p_ids" ]]; then
        if [[ -n "$pass_ids" ]]; then
          pass_ids="${pass_ids},${p_ids}"
        else
          pass_ids="$p_ids"
        fi
      fi
      if [[ -z "$p_next" ]]; then
        break
      fi
      if [[ "$seen_cursors" == *"|${p_next}|"* ]]; then
        TENANT_AUDIT_ERR="[${tenant_label}] decommissioning enumeration pass ${pass_num} detected duplicate cursor '${p_next}'; forbidding teardown"
        return 1
      fi
      seen_cursors="${seen_cursors}${p_next}|"
      cursor="$p_next"
    done
    echo "deploy-edge: [${tenant_label}] enumeration pass ${pass_num} (?order=id&includeSealed=true, ${page_num} page(s)): ${pass_ids:-<0 conversations>}"
    if (( pass_num == 1 )); then
      pass_ids_1="$pass_ids"
    else
      pass_ids_2="$pass_ids"
    fi
  done

  if [[ "$freeze_check" == blocked:* ]]; then
    TENANT_AUDIT_ERR="[${tenant_label}] decommissioning NOT ready (forbidding workers/pika-conv & DO namespace teardown): ${freeze_check#blocked:}"
    return 1
  fi
  if [[ "$pass_ids_1" != "$pass_ids_2" ]]; then
    TENANT_AUDIT_ERR="[${tenant_label}] decommissioning enumeration unstable across consecutive passes (pass1='${pass_ids_1}', pass2='${pass_ids_2}'); forbidding teardown"
    return 1
  fi
  if [[ -n "$pass_ids_1" ]]; then
    TENANT_AUDIT_ERR="[${tenant_label}] decommissioning NOT ready: conversations still enumerated under ?order=id&includeSealed=true (${pass_ids_1}); seal, export-verify, and conditionally delete before teardown"
    return 1
  fi

  TENANT_AUDIT_SUMMARY="${freeze_check#ok:}"
  echo "deploy-edge: [${tenant_label}] decommissioning audit PASSED (${TENANT_AUDIT_SUMMARY}; 2 consecutive stable full-pagination passes returned 0 conversations)"
  return 0
}

# Helper: fetch ALL historical & active tenants via signed GET /__internal/cloud-conv/tenants
# (Astra P0-03; relPath="/__internal/cloud-conv/tenants", uid="", convId="", scopeExtra="").
GLOBAL_TENANTS_LIST=""
fetch_global_cloud_tenants() {
  local target_url="${1%/}"
  GLOBAL_TENANTS_LIST=""

  local primary_secret="${PIKA_CLOUD_CONV_SECRET:-}"
  local next_secret="${PIKA_CLOUD_CONV_SECRET_NEXT:-}"
  if [[ -z "$primary_secret" && -z "$next_secret" ]]; then
    die "--check-decommission --global requires PIKA_CLOUD_CONV_SECRET or PIKA_CLOUD_CONV_SECRET_NEXT to call signed GET /__internal/cloud-conv/tenants"
  fi

  local resp_tmp
  resp_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-global-tenants.XXXXXX")"
  trap 'rm -f "$resp_tmp"' RETURN

  local cursor=""
  local page_num=0
  local seen_cursors="|"
  local all_uids_file
  all_uids_file="$(mktemp "${TMPDIR:-/tmp}/pika-global-uids.XXXXXX")"

  while true; do
    page_num=$((page_num + 1))
    if (( page_num > 200 )); then
      rm -f "$all_uids_file"
      die "global tenant inventory GET /__internal/cloud-conv/tenants exceeded 200 pages; forbidding decommissioning teardown"
    fi

    local tenants_url="${target_url}/__internal/cloud-conv/tenants"
    if [[ -n "$cursor" ]]; then
      local enc_cursor
      enc_cursor="$(RAW_CURSOR="$cursor" node --input-type=module -e 'process.stdout.write(encodeURIComponent(process.env.RAW_CURSOR))')"
      tenants_url="${tenants_url}?cursor=${enc_cursor}"
    fi

    local ts_ms
    ts_ms="$(node -e 'process.stdout.write(String(Date.now()))')"
    local signed_ok=0
    local resp_code=""
    local resp_body=""
    local last_err=""
    local pair
    for pair in "primary" "next"; do
      local candidate_key="$pair"
      local candidate_secret=""
      if [[ "$pair" == "primary" ]]; then
        candidate_secret="$primary_secret"
      else
        candidate_secret="$next_secret"
      fi
      [[ -n "$candidate_secret" ]] || continue

      local sig
      sig="$(sign_cloud_conv_internal_hmac "$candidate_secret" "$candidate_key" "$ts_ms" "/__internal/cloud-conv/tenants" "c2e" "GET")"
      local c_rc=0
      resp_code="$(
        cat <<EOF | curl -sS --max-time 20 -K - -o "$resp_tmp" -w '%{http_code}' "$tenants_url"
header = "X-Pika-Cloud-Conv-Proto: 1"
header = "X-Pika-Cloud-Conv-Key-Id: ${candidate_key}"
header = "X-Pika-Cloud-Conv-Timestamp: ${ts_ms}"
header = "X-Pika-Cloud-Conv-Token: ${sig}"
header = "Accept: application/json"
EOF
      )" || c_rc=$?
      resp_body="$(cat "$resp_tmp" 2>/dev/null || true)"
      if (( c_rc != 0 )); then
        last_err="network failure calling ${tenants_url} (curl exit ${c_rc})"
        break
      fi
      if [[ "$resp_code" == "200" ]]; then
        signed_ok=1
        break
      elif [[ "$resp_code" == "401" ]]; then
        last_err="HTTP 401 with key_id=${candidate_key}"
        continue
      else
        last_err="HTTP ${resp_code} from ${tenants_url} (${resp_body:0:200})"
        break
      fi
    done

    if (( signed_ok == 0 )); then
      rm -f "$all_uids_file"
      die "global tenant inventory failed (${last_err}); forbidding decommissioning teardown"
    fi

    local page_parsed
    page_parsed="$(
      BODY="$resp_body" UIDS_FILE="$all_uids_file" node --input-type=module -e '
        import fs from "node:fs";
        let d;
        try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("ERR\ninvalid JSON from /__internal/cloud-conv/tenants\n"); process.exit(0); }
        if (!Array.isArray(d?.historicalTenants) || !Array.isArray(d?.activeTenants)) {
          process.stdout.write("ERR\nmissing historicalTenants or activeTenants arrays in /__internal/cloud-conv/tenants response\n");
          process.exit(0);
        }
        const collected = [];
        for (const [label, arr] of [["historicalTenants", d.historicalTenants], ["activeTenants", d.activeTenants]]) {
          for (const entry of arr) {
            const uid = typeof entry === "string" ? entry : entry?.uid;
            if (typeof uid !== "string" || uid.length === 0 || /[\r\n]/.test(uid)) {
              process.stdout.write(`ERR\nmalformed tenant entry in ${label}: ${JSON.stringify(entry)}\n`);
              process.exit(0);
            }
            collected.push(uid);
          }
        }
        if (collected.length > 0) {
          fs.appendFileSync(process.env.UIDS_FILE, collected.join("\n") + "\n", "utf8");
        }
        const next = typeof d.nextCursor === "string" && d.nextCursor.length > 0 ? d.nextCursor.replace(/[\r\n]+/g, "") : "";
        process.stdout.write(`OK\n${next}\n${d.historicalTenants.length}\n${d.activeTenants.length}`);
      '
    )"

    local t_status="" t_next="" t_hist_cnt="" t_act_cnt=""
    {
      IFS= read -r t_status || true
      IFS= read -r t_next || true
      IFS= read -r t_hist_cnt || true
      IFS= read -r t_act_cnt || true
    } <<< "$page_parsed"

    if [[ "$t_status" != "OK" ]]; then
      rm -f "$all_uids_file"
      die "global tenant inventory page ${page_num} failed: ${t_next}; forbidding decommissioning teardown"
    fi
    echo "deploy-edge: global tenant inventory page ${page_num} (historical=${t_hist_cnt}, active=${t_act_cnt})"

    if [[ -z "$t_next" ]]; then
      break
    fi
    if [[ "$seen_cursors" == *"|${t_next}|"* ]]; then
      rm -f "$all_uids_file"
      die "global tenant inventory detected duplicate cursor '${t_next}'; forbidding decommissioning teardown"
    fi
    seen_cursors="${seen_cursors}${t_next}|"
    cursor="$t_next"
  done

  GLOBAL_TENANTS_LIST="$(
    UIDS_FILE="$all_uids_file" node --input-type=module -e '
      import fs from "node:fs";
      const lines = fs.readFileSync(process.env.UIDS_FILE, "utf8").split(/\r?\n/).filter(Boolean);
      const unique = [...new Set(lines)].sort();
      process.stdout.write(unique.join("\n"));
    '
  )"
  rm -f "$all_uids_file"
}

resolve_tenant_auth_cfg() {
  local uid="$1"
  if [[ -n "$decomm_tokens_json" ]]; then
    local resolved_tok=""
    resolved_tok="$(
      TOKENS_JSON="$decomm_tokens_json" TARGET_UID="$uid" node --input-type=module -e '
        let map;
        try { map = JSON.parse(process.env.TOKENS_JSON); } catch { process.stdout.write("ERR:invalid PIKA_DECOMMISSION_TOKENS_JSON"); process.exit(0); }
        if (!map || typeof map !== "object" || Array.isArray(map)) {
          process.stdout.write("ERR:PIKA_DECOMMISSION_TOKENS_JSON must be a JSON object mapping uid -> token");
          process.exit(0);
        }
        const v = map[process.env.TARGET_UID];
        if (typeof v === "string" && v.length > 0) {
          process.stdout.write("TOK:" + v);
        } else {
          process.stdout.write("NONE");
        }
      '
    )"
    if [[ "$resolved_tok" == ERR:* ]]; then
      die "${resolved_tok#ERR:}"
    elif [[ "$resolved_tok" == TOK:* ]]; then
      printf 'header = "Authorization: Bearer %s"' "${resolved_tok#TOK:}"
      return 0
    fi
  fi
  if [[ -n "$owner_token" ]]; then
    printf 'header = "Authorization: Bearer %s"' "$owner_token"
  elif [[ -n "$decomm_cookie" ]]; then
    printf 'header = "Cookie: %s"' "$decomm_cookie"
  fi
}

# Standalone decommissioning freeze & full-pagination enumeration audit helper (P1-10 + Astra P0-03).
run_decommission_audit() {
  command -v curl >/dev/null 2>&1 || die "'curl' not found in PATH (required for --check-decommission)"
  command -v node >/dev/null 2>&1 || die "'node' not found in PATH (required for --check-decommission)"

  local target_url="${verify_url%/}"
  if [[ -z "$target_url" && -n "${PIKA_CUSTOM_DOMAIN:-}" ]]; then
    local raw_bp="${PIKA_BASE_PATH:-/}"
    local norm_bp=""
    if [[ -n "$raw_bp" && "$raw_bp" != "/" ]]; then
      norm_bp="${raw_bp%/}"
      if [[ "$norm_bp" != /* ]]; then
        norm_bp="/$norm_bp"
      fi
    fi
    target_url="https://${PIKA_CUSTOM_DOMAIN}${norm_bp}"
  fi
  [[ -n "$target_url" ]] || die "--check-decommission requires --verify-url, PIKA_EDGE_URL, or PIKA_CUSTOM_DOMAIN"

  local origin
  origin="$(TARGET_URL="$target_url" node --input-type=module -e 'process.stdout.write(new URL(process.env.TARGET_URL).origin)')" || die "invalid Edge URL for --check-decommission: $target_url"

  if (( global_decommission == 1 )); then
    echo "deploy-edge: running GLOBAL multi-tenant decommissioning audit via signed GET ${target_url}/__internal/cloud-conv/tenants"
    fetch_global_cloud_tenants "$target_url"

    if [[ -z "$GLOBAL_TENANTS_LIST" ]]; then
      echo "deploy-edge: global tenant inventory returned 0 historical/active tenants; auditing default root tenant at ${target_url}"
      local root_auth_cfg
      root_auth_cfg="$(resolve_tenant_auth_cfg "default")"
      if ! audit_single_tenant_decommission "$target_url" "root" "$root_auth_cfg" "$origin"; then
        die "$TENANT_AUDIT_ERR"
      fi
      echo "deploy-edge: global decommissioning audit PASSED (0 registered tenants; default root tenant verified clean)"
      exit 0
    fi

    local audited_tenants=()
    local failed_reasons=()
    local uid=""
    while IFS= read -r uid; do
      [[ -n "$uid" ]] || continue
      audited_tenants+=("$uid")
      local enc_uid
      enc_uid="$(RAW_UID="$uid" node --input-type=module -e 'process.stdout.write(encodeURIComponent(process.env.RAW_UID))')"
      local tenant_url="${target_url}/u/${enc_uid}"
      local tenant_auth_cfg
      tenant_auth_cfg="$(resolve_tenant_auth_cfg "$uid")"
      if ! audit_single_tenant_decommission "$tenant_url" "tenant:${uid}" "$tenant_auth_cfg" "$origin"; then
        echo "deploy-edge: FAILED audit for tenant '${uid}': ${TENANT_AUDIT_ERR}" >&2
        failed_reasons+=("${uid}: ${TENANT_AUDIT_ERR}")
      fi
    done <<< "$GLOBAL_TENANTS_LIST"

    if (( ${#failed_reasons[@]} > 0 )); then
      local joined_failures=""
      local reason
      for reason in "${failed_reasons[@]}"; do
        if [[ -n "$joined_failures" ]]; then
          joined_failures="${joined_failures}; ${reason}"
        else
          joined_failures="$reason"
        fi
      done
      die "GLOBAL decommissioning audit FAILED for ${#failed_reasons[@]}/${#audited_tenants[@]} tenant(s) (forbidding workers/pika-conv & DO namespace teardown): ${joined_failures}"
    fi

    echo "deploy-edge: GLOBAL decommissioning audit PASSED across ${#audited_tenants[@]} tenant(s) (${audited_tenants[*]}; every tenant frozen with 0 conversations, 0 pending purges, and 2 consecutive stable empty passes)"
    exit 0
  fi

  local auth_cfg=""
  if [[ -n "$owner_token" ]]; then
    auth_cfg="header = \"Authorization: Bearer ${owner_token}\""
  elif [[ -n "$decomm_cookie" ]]; then
    auth_cfg="header = \"Cookie: ${decomm_cookie}\""
  fi

  echo "deploy-edge: NOTE: single-tenant decommissioning audit running; pass --global for full multi-tenant namespace teardown verification"
  if ! audit_single_tenant_decommission "$target_url" "single-tenant" "$auth_cfg" "$origin"; then
    die "$TENANT_AUDIT_ERR"
  fi
  echo "deploy-edge: decommissioning audit PASSED (${TENANT_AUDIT_SUMMARY}; 2 consecutive stable full-pagination passes returned 0 conversations)"
  exit 0
}

if (( check_decommission == 1 )); then
  run_decommission_audit
fi

# Refuse deployment if an active cloud-conv secret rotation lock exists (RFC-010 §4.2.6).
if (( sync_only == 0 )) && [[ -e "$rotation_lock_file" ]]; then
  lock_summary="$(tr '\n' ' ' < "$rotation_lock_file" 2>/dev/null | head -c 256 || true)"
  die "refusing deployment: active cloud-conv secret rotation lock exists at $rotation_lock_file (${lock_summary:-locked}). Finish or resume 'scripts/rotate-cloud-conv-secret.sh' before deploying."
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

if (( sync_cloud_conv_secret == 1 )); then
  if [[ -z "${PIKA_CLOUD_CONV_SECRET:-}" ]]; then
    die "--sync-cloud-conv-secret requires PIKA_CLOUD_CONV_SECRET to be set in the environment or .env.op"
  fi
  cloud_conv_send_key="${PIKA_CLOUD_CONV_SEND_KEY:-primary}"
  if [[ "$cloud_conv_send_key" != "primary" && "$cloud_conv_send_key" != "next" ]]; then
    die "PIKA_CLOUD_CONV_SEND_KEY must be 'primary' or 'next' (got '$cloud_conv_send_key')"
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
[[ -d "$worker_dir" ]] || die "Worker directory not found: $worker_dir"

if (( dry_run == 0 )); then
  if (( sync_only == 0 )); then
    if (( skip_web_build == 0 )); then
      command -v pnpm >/dev/null 2>&1 || die "'pnpm' not found in PATH (install pnpm >= 10 or pass --skip-web-build)"
    fi
    command -v "$wrangler_bin" >/dev/null 2>&1 || die "'$wrangler_bin' not found in PATH (install Wrangler or set WRANGLER_BIN)"
    command -v worker-build >/dev/null 2>&1 || die "'worker-build' not found in PATH (install via 'cargo install worker-build')"
  elif (( sync_auth_secret == 1 || sync_turn_secret == 1 || sync_tail_secret == 1 || sync_cloud_conv_secret == 1 )); then
    command -v "$wrangler_bin" >/dev/null 2>&1 || die "'$wrangler_bin' not found in PATH (install Wrangler or set WRANGLER_BIN)"
  fi
fi

tmp_file=""
tail_tmp_file=""
conv_tmp_file=""
tail_log_tmp=""
bootstrap_toml=""
nowrite_toml=""
probe_body_tmp=""
r2_tmp_file=""
r2_hdr_tmp=""
deploy_lease_id=""
deploy_lock_held=0
deploy_lock_etag=""
cleanup() {
  if (( deploy_lock_held == 1 )) && [[ -n "${state_bucket:-}" ]]; then
    release_remote_deploy_lock "$state_bucket" 0 || true
  fi
  local f
  for f in "$tmp_file" "$tail_tmp_file" "$conv_tmp_file" "$tail_log_tmp" "$bootstrap_toml" "$nowrite_toml" "$probe_body_tmp" "$r2_tmp_file" "$r2_hdr_tmp"; do
    if [[ -n "$f" && -f "$f" ]]; then
      rm -f "$f"
    fi
  done
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Helper: derive real candidate PIKA_CONV_VERSION (<workers/pika-conv/package.json version>-<short git SHA>).
derive_expected_conv_version() {
  if [[ -n "$conv_version_override" ]]; then
    printf '%s' "$conv_version_override"
    return 0
  fi
  local toml_src="${1:-}"
  if [[ -n "$toml_src" && -f "$toml_src" ]]; then
    local from_toml=""
    from_toml="$(read_toml_string_var "$toml_src" "PIKA_CONV_VERSION")"
    if [[ -n "$from_toml" ]]; then
      printf '%s' "$from_toml"
      return 0
    fi
  fi
  local pkg_json="$conv_worker_dir/package.json"
  local pkg_ver=""
  if [[ -f "$pkg_json" ]]; then
    pkg_ver="$(
      PKG_JSON="$pkg_json" node --input-type=module -e '
        import fs from "node:fs";
        const pkg = JSON.parse(fs.readFileSync(process.env.PKG_JSON, "utf8"));
        const ver = typeof pkg?.version === "string" ? pkg.version.trim() : "";
        process.stdout.write(ver);
      '
    )"
  fi
  [[ -n "$pkg_ver" ]] || die "failed to read version from ${pkg_json} to derive candidate PIKA_CONV_VERSION"
  local short_sha=""
  if command -v git >/dev/null 2>&1; then
    short_sha="$(git -C "$repo_root" rev-parse --short HEAD 2>/dev/null || true)"
  fi
  if [[ -z "$short_sha" && -n "${GITHUB_SHA:-}" ]]; then
    short_sha="${GITHUB_SHA:0:7}"
  fi
  if [[ -z "$short_sha" ]]; then
    short_sha="unknown"
  fi
  printf '%s-%s' "$pkg_ver" "$short_sha"
}

# Helper: extract local @earendil-works/pi-durable exact version from workers/pika-conv/package.json.
read_local_pi_durable_version() {
  local pkg_json="$conv_worker_dir/package.json"
  if [[ ! -f "$pkg_json" ]]; then
    return 0
  fi
  PKG_JSON="$pkg_json" node --input-type=module -e '
    import fs from "node:fs";
    const pkg = JSON.parse(fs.readFileSync(process.env.PKG_JSON, "utf8"));
    const ver = pkg?.dependencies?.["@earendil-works/pi-durable"] ?? "";
    process.stdout.write(String(ver).replace(/^[~^=]/, ""));
  '
}

# Helper: compare two SemVer triples; prints -1 (a < b), 0 (a == b), 1 (a > b).
compare_semver() {
  VER_A="$1" VER_B="$2" node --input-type=module -e '
    const parse = (s) => {
      const m = /^(\d+)\.(\d+)\.(\d+)/.exec((s ?? "").trim());
      if (!m) return null;
      return [Number(m[1]), Number(m[2]), Number(m[3])];
    };
    const a = parse(process.env.VER_A);
    const b = parse(process.env.VER_B);
    if (!a || !b) {
      process.stdout.write("unknown");
      process.exit(0);
    }
    for (let i = 0; i < 3; i++) {
      if (a[i] < b[i]) { process.stdout.write("-1"); process.exit(0); }
      if (a[i] > b[i]) { process.stdout.write("1"); process.exit(0); }
    }
    process.stdout.write("0");
  '
}

# Helper: probe Worker existence strictly via direct Cloudflare Workers REST API.
# Returns 0 if Worker exists (HTTP 200), returns 1 ONLY on structured HTTP 404 with Cloudflare
# error code 10007 or 10090, and aborts immediately (die) on auth/network/unexpected errors.
probe_cloudflare_worker_exists() {
  local account_id="$1"
  local target_worker_name="$2"

  [[ -n "$account_id" ]] || die "CLOUDFLARE_ACCOUNT_ID is required for direct Cloudflare Workers REST API probe when enable_cloud_conv=true"
  [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || die "CLOUDFLARE_API_TOKEN is required for direct Cloudflare Workers REST API probe when enable_cloud_conv=true"
  command -v curl >/dev/null 2>&1 || die "'curl' not found in PATH (required for Cloudflare Workers REST API probe)"

  local probe_url="${cf_api_base}/accounts/${account_id}/workers/scripts/${target_worker_name}"
  probe_body_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-cf-probe.XXXXXX")"

  local http_code=""
  local curl_rc=0
  http_code="$(
    printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/json"\n' "$CLOUDFLARE_API_TOKEN" \
      | curl -sS --max-time 30 -K - -o "$probe_body_tmp" -w '%{http_code}' "$probe_url"
  )" || curl_rc=$?

  if (( curl_rc != 0 )); then
    rm -f "$probe_body_tmp"
    probe_body_tmp=""
    die "Cloudflare Workers REST API probe network failure for '${target_worker_name}' (curl exit ${curl_rc}); aborting instead of assuming E0 bootstrap"
  fi

  local verdict=""
  verdict="$(
    HTTP_CODE="$http_code" BODY_FILE="$probe_body_tmp" node --input-type=module -e '
      import fs from "node:fs";
      const code = Number(process.env.HTTP_CODE);
      const body = fs.readFileSync(process.env.BODY_FILE, "utf8");
      const trimmed = body.trim();
      let parsed = null;
      if (trimmed.startsWith("{")) {
        try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
      }
      const hasNotFoundCode = (obj) =>
        Boolean(
          obj &&
            obj.success === false &&
            Array.isArray(obj.errors) &&
            obj.errors.some((e) => Number(e?.code) === 10007 || Number(e?.code) === 10090),
        );

      if (code === 200) {
        if (parsed && parsed.success === false) {
          if (hasNotFoundCode(parsed)) {
            process.stdout.write("missing");
          } else {
            process.stdout.write(`error:HTTP 200 with success=false (${JSON.stringify(parsed.errors ?? [])})`);
          }
        } else {
          process.stdout.write("exists");
        }
        process.exit(0);
      }

      if (code === 404) {
        if (hasNotFoundCode(parsed)) {
          process.stdout.write("missing");
        } else {
          process.stdout.write(`error:HTTP 404 without Cloudflare script-not-found code 10007/10090 (body=${trimmed.slice(0, 200)})`);
        }
        process.exit(0);
      }

      process.stdout.write(`error:HTTP ${code} (body=${trimmed.slice(0, 200)})`);
    '
  )"

  rm -f "$probe_body_tmp"
  probe_body_tmp=""

  case "$verdict" in
    exists)
      return 0
      ;;
    missing)
      return 1
      ;;
    error:*)
      die "Cloudflare Workers REST API probe failed for '${target_worker_name}': ${verdict#error:}"
      ;;
    *)
      die "Cloudflare Workers REST API probe returned unexpected verdict for '${target_worker_name}': ${verdict}"
      ;;
  esac
}

# Helper: validate shared R2 state bucket name & Cloudflare API credentials (fail closed).
r2_state_validate_bucket_and_creds() {
  local bucket="$1"
  [[ -n "$bucket" ]] || die "shared R2 deploy state bucket name is empty"
  if [[ ! "$bucket" =~ ^[a-zA-Z0-9._-]+$ ]] || [[ "$bucket" == *".."* ]]; then
    die "invalid R2 deploy state bucket name: '${bucket}'"
  fi
  [[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ]] || die "CLOUDFLARE_ACCOUNT_ID is required to access shared remote R2 state bucket '${bucket}'"
  [[ -n "${CLOUDFLARE_API_TOKEN:-}" ]] || die "CLOUDFLARE_API_TOKEN is required to access shared remote R2 state bucket '${bucket}'"
  command -v curl >/dev/null 2>&1 || die "'curl' not found in PATH (required for shared remote R2 state access)"
  command -v node >/dev/null 2>&1 || die "'node' not found in PATH (required for shared remote R2 state access)"
}

# Helper: normalize ETag header value into quoted HTTP If-Match syntax ("<etag>") in pure bash.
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

# Helper: extract ETag header value from curl -D headers file in pure bash.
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

# Helper: GET an object from shared remote Cloudflare R2 bucket via direct REST API.
# Sets globals: R2_OBJ_STATUS ("found" | "missing" | "error"), R2_OBJ_BODY, R2_OBJ_ETAG, R2_OBJ_ERR.
# Always returns 0 so callers inspect R2_OBJ_STATUS cleanly under `set -euo pipefail`.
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

  if [[ -z "${CLOUDFLARE_ACCOUNT_ID:-}" || -z "${CLOUDFLARE_API_TOKEN:-}" ]]; then
    R2_OBJ_ERR="missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN"
    return 0
  fi

  local obj_url="${cf_api_base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${bucket}/objects/${key}"
  r2_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-r2-get.XXXXXX")"
  r2_hdr_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-r2-hdr.XXXXXX")"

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
    R2_OBJ_ETAG="$(extract_etag_from_headers "$r2_hdr_tmp")"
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

# Helper: conditional PUT a JSON object into shared remote Cloudflare R2 bucket via direct REST API.
# cond_mode: "create" (sends If-None-Match: *) | "match" (sends If-Match: "<etag>").
# Sets globals: R2_PUT_STATUS ("ok" | "precondition_failed" | "error"), R2_PUT_ETAG, R2_PUT_ERR.
R2_PUT_STATUS=""
R2_PUT_ETAG=""
R2_PUT_ERR=""
r2_state_put_object_conditional() {
  local bucket="$1"
  local key="$2"
  local json_body="$3"
  local cond_mode="$4"
  local cond_etag="${5:-}"

  R2_PUT_STATUS="error"
  R2_PUT_ETAG=""
  R2_PUT_ERR=""

  r2_state_validate_bucket_and_creds "$bucket"
  local cond_header_args=()
  if [[ "$cond_mode" == "create" ]]; then
    cond_header_args=(-H "If-None-Match: *")
  elif [[ "$cond_mode" == "match" ]]; then
    local norm_etag
    norm_etag="$(format_etag_for_if_match "$cond_etag")"
    if [[ -z "$norm_etag" ]]; then
      R2_PUT_ERR="missing ETag for conditional If-Match PUT on '${bucket}/${key}'"
      return 0
    fi
    cond_header_args=(-H "If-Match: ${norm_etag}")
  else
    R2_PUT_ERR="invalid conditional mode '${cond_mode}'"
    return 0
  fi

  local obj_url="${cf_api_base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/r2/buckets/${bucket}/objects/${key}"
  local payload_tmp
  payload_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-r2-put-payload.XXXXXX")"
  chmod 600 "$payload_tmp"
  printf '%s\n' "$json_body" > "$payload_tmp"

  r2_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-r2-put-resp.XXXXXX")"
  r2_hdr_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-r2-put-hdr.XXXXXX")"
  local http_code=""
  local curl_rc=0
  http_code="$(
    printf 'header = "Authorization: Bearer %s"\nheader = "Content-Type: application/json"\n' "$CLOUDFLARE_API_TOKEN" \
      | curl -sS --max-time 30 -K - "${cond_header_args[@]}" -D "$r2_hdr_tmp" -X PUT --data-binary "@${payload_tmp}" -o "$r2_tmp_file" -w '%{http_code}' "$obj_url"
  )" || curl_rc=$?
  rm -f "$payload_tmp"

  local resp_body=""
  resp_body="$(cat "$r2_tmp_file" 2>/dev/null || true)"
  local hdr_etag=""
  hdr_etag="$(extract_etag_from_headers "$r2_hdr_tmp")"
  rm -f "$r2_tmp_file" "$r2_hdr_tmp"
  r2_tmp_file=""
  r2_hdr_tmp=""

  if (( curl_rc != 0 )); then
    R2_PUT_ERR="network failure writing remote R2 state '${bucket}/${key}' (curl exit ${curl_rc})"
    return 0
  fi

  if [[ "$http_code" == "412" ]]; then
    R2_PUT_STATUS="precondition_failed"
    R2_PUT_ERR="HTTP 412 Precondition Failed (${resp_body:0:200})"
    return 0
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
  if [[ "$p_st" == "ok" ]]; then
    R2_PUT_STATUS="ok"
    R2_PUT_ETAG="$p_val"
  else
    R2_PUT_STATUS="error"
    R2_PUT_ERR="$p_val"
  fi
  return 0
}

# Helper: check remote R2 rotation lock (fails closed on read error; refuses deploy if active).
# Released tombstones (`{"state":"released",...}`) do not block deploys.
check_remote_rotation_lock() {
  local bucket="$1"
  r2_state_validate_bucket_and_creds "$bucket"
  echo "deploy-edge: checking shared remote rotation lock in R2 bucket '${bucket}' (${r2_key_rotation_lock})"
  r2_state_get_object "$bucket" "$r2_key_rotation_lock"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "refusing deployment: failed to read remote cloud-conv rotation lock from R2 bucket '${bucket}' (${R2_OBJ_ERR}). Use '--edge-only' for emergency Edge-only rollback without touching workers/pika-conv."
  fi
  if [[ "$R2_OBJ_STATUS" == "found" ]]; then
    local lock_state=""
    lock_state="$(
      BODY="$R2_OBJ_BODY" node --input-type=module -e '
        try {
          const d = JSON.parse(process.env.BODY);
          if (d && typeof d === "object" && d.state === "released") {
            process.stdout.write("released");
          } else {
            process.stdout.write("active");
          }
        } catch {
          process.stdout.write("active");
        }
      '
    )"
    if [[ "$lock_state" == "released" ]]; then
      return 0
    fi
    local lock_summary
    lock_summary="$(printf '%s' "$R2_OBJ_BODY" | tr '\n' ' ' | head -c 256 || true)"
    die "refusing deployment: active remote cloud-conv secret rotation lock exists in R2 bucket '${bucket}' (${r2_key_rotation_lock}: ${lock_summary:-locked}). Finish or resume 'scripts/rotate-cloud-conv-secret.sh --state-bucket ${bucket}' before deploying."
  fi
}

# Helper: read remote R2 @earendil-works/pi-durable high-water mark (confirmed + pendingVersion intent;
# fails closed on read/parse error; effective floor = max(piDurableVersion, pendingVersion)).
REMOTE_PI_DURABLE_FOUND=0
REMOTE_PI_DURABLE_ETAG=""
REMOTE_PI_DURABLE_CONFIRMED=""
REMOTE_PI_DURABLE_PENDING=""
REMOTE_PI_DURABLE_PENDING_LEASE=""
REMOTE_PI_DURABLE_HIGHWATER=""
REMOTE_PI_DURABLE_HIGHWATER_SOURCE=""
read_remote_pi_durable_highwater() {
  local bucket="$1"
  REMOTE_PI_DURABLE_FOUND=0
  REMOTE_PI_DURABLE_ETAG=""
  REMOTE_PI_DURABLE_CONFIRMED=""
  REMOTE_PI_DURABLE_PENDING=""
  REMOTE_PI_DURABLE_PENDING_LEASE=""
  REMOTE_PI_DURABLE_HIGHWATER=""
  REMOTE_PI_DURABLE_HIGHWATER_SOURCE=""
  r2_state_validate_bucket_and_creds "$bucket"
  echo "deploy-edge: reading shared remote @earendil-works/pi-durable high-water mark from R2 bucket '${bucket}' (${r2_key_highwater})"
  r2_state_get_object "$bucket" "$r2_key_highwater"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "refusing deployment: failed to read remote @earendil-works/pi-durable high-water mark from R2 bucket '${bucket}' (${R2_OBJ_ERR}); refusing to overwrite workers/pika-conv. Use '--edge-only' to roll back workers/pika-edge without touching workers/pika-conv."
  fi
  if [[ "$R2_OBJ_STATUS" == "missing" ]]; then
    return 0
  fi

  REMOTE_PI_DURABLE_FOUND=1
  REMOTE_PI_DURABLE_ETAG="$R2_OBJ_ETAG"

  local parsed_hw=""
  parsed_hw="$(
    BODY="$R2_OBJ_BODY" node --input-type=module -e '
      let d;
      try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("ERR\ninvalid JSON"); process.exit(0); }
      const parseVer = (raw) => {
        if (raw === null || raw === undefined || raw === "") return null;
        if (typeof raw !== "string") return false;
        const t = raw.trim();
        const m = /^(\d+)\.(\d+)\.(\d+)/.exec(t);
        return m ? { str: t, nums: [Number(m[1]), Number(m[2]), Number(m[3])] } : false;
      };
      const cmp = (a, b) => {
        for (let i = 0; i < 3; i++) {
          if (a.nums[i] < b.nums[i]) return -1;
          if (a.nums[i] > b.nums[i]) return 1;
        }
        return 0;
      };
      const confirmed = parseVer(d?.piDurableVersion);
      const pending = parseVer(d?.pendingVersion);
      if (confirmed === false) {
        process.stdout.write(`ERR\ninvalid piDurableVersion=${JSON.stringify(d?.piDurableVersion)}`);
        process.exit(0);
      }
      if (pending === false) {
        process.stdout.write(`ERR\ninvalid pendingVersion=${JSON.stringify(d?.pendingVersion)}`);
        process.exit(0);
      }
      if (!confirmed && !pending) {
        process.stdout.write(`ERR\nmissing both piDurableVersion and pendingVersion`);
        process.exit(0);
      }
      let effective = confirmed;
      let effSource = "confirmed";
      if (pending && (!effective || cmp(pending, effective) > 0)) {
        effective = pending;
        effSource = "pendingVersion";
      }
      const lease = typeof d?.pendingLeaseId === "string" ? d.pendingLeaseId.trim() : "";
      process.stdout.write(`OK\n${confirmed ? confirmed.str : ""}\n${pending ? pending.str : ""}\n${effective.str}\n${effSource}\n${lease}`);
    '
  )"
  local hw_st="" hw_conf="" hw_pend="" hw_eff="" hw_src="" hw_lease=""
  {
    IFS= read -r hw_st || true
    IFS= read -r hw_conf || true
    IFS= read -r hw_pend || true
    IFS= read -r hw_eff || true
    IFS= read -r hw_src || true
    IFS= read -r hw_lease || true
  } <<< "$parsed_hw"

  if [[ "$hw_st" != "OK" ]]; then
    die "refusing deployment: corrupt remote @earendil-works/pi-durable high-water mark in R2 bucket '${bucket}' (${hw_conf}); refusing to overwrite workers/pika-conv. Use '--edge-only' to roll back workers/pika-edge."
  fi
  REMOTE_PI_DURABLE_CONFIRMED="$hw_conf"
  REMOTE_PI_DURABLE_PENDING="$hw_pend"
  REMOTE_PI_DURABLE_HIGHWATER="$hw_eff"
  REMOTE_PI_DURABLE_HIGHWATER_SOURCE="$hw_src"
  REMOTE_PI_DURABLE_PENDING_LEASE="$hw_lease"
}

# Helper: acquire atomic R2 deploy lock using conditional PUT (Astra P0-02 + P1-12):
# - GET 404 -> PUT with If-None-Match: *
# - GET {"state":"released"} -> PUT with If-Match: "<etag>" (failing closed on HTTP 412!)
# - GET active/unknown -> fail closed immediately.
acquire_remote_deploy_lock() {
  local bucket="$1"
  local target_pi_ver="$2"
  local target_conv_ver="$3"
  [[ -n "$bucket" ]] || return 0

  # Re-verify no active rotation lock immediately before acquiring deploy lock.
  check_remote_rotation_lock "$bucket"

  local acquire_mode="create"
  local acquire_etag=""
  r2_state_get_object "$bucket" "$r2_key_deploy_lock"
  if [[ "$R2_OBJ_STATUS" == "error" ]]; then
    die "refusing deployment: failed to read remote R2 deploy lock '${bucket}/${r2_key_deploy_lock}' (${R2_OBJ_ERR})"
  elif [[ "$R2_OBJ_STATUS" == "found" ]]; then
    local lock_state=""
    lock_state="$(
      BODY="$R2_OBJ_BODY" node --input-type=module -e '
        try {
          const d = JSON.parse(process.env.BODY);
          if (d && typeof d === "object" && d.state === "released") {
            process.stdout.write("released");
          } else {
            process.stdout.write("active");
          }
        } catch {
          process.stdout.write("active");
        }
      '
    )"
    if [[ "$lock_state" == "released" ]]; then
      if [[ -z "$R2_OBJ_ETAG" ]]; then
        die "refusing deployment: released R2 deploy lock tombstone '${bucket}/${r2_key_deploy_lock}' returned no ETag for conditional If-Match re-acquisition"
      fi
      acquire_mode="match"
      acquire_etag="$R2_OBJ_ETAG"
    else
      local existing_summary=""
      existing_summary="$(printf '%s' "$R2_OBJ_BODY" | tr '\n' ' ' | head -c 256 || true)"
      die "refusing deployment: active R2 deploy lock already held at '${bucket}/${r2_key_deploy_lock}' (existing=${existing_summary:-locked}). Another deploy is in flight or crashed mid-deploy."
    fi
  fi

  if [[ -z "$deploy_lease_id" ]]; then
    deploy_lease_id="$(node --input-type=module -e 'import crypto from "node:crypto"; process.stdout.write(crypto.randomBytes(8).toString("hex"));')"
  fi

  local actor_host
  if is_truthy "${GITHUB_ACTIONS:-}"; then
    actor_host="github-actions:${GITHUB_RUN_ID:-unknown}"
  else
    actor_host="$(hostname 2>/dev/null || echo unknown)"
  fi

  local lock_payload
  lock_payload="$(
    LEASE_ID="$deploy_lease_id" ACTOR="$actor_host" LOCK_PID="$$" WORKER="$conv_worker_name" PI_VER="$target_pi_ver" CONV_VER="$target_conv_ver" node --input-type=module -e '
      const now = new Date().toISOString();
      process.stdout.write(JSON.stringify({
        version: 1,
        state: "active",
        leaseId: process.env.LEASE_ID,
        host: process.env.ACTOR,
        pid: Number(process.env.LOCK_PID),
        workerName: process.env.WORKER,
        targetPiDurableVersion: process.env.PI_VER || null,
        targetConvVersion: process.env.CONV_VER || null,
        acquiredAt: now,
        updatedAt: now,
      }, null, 2));
    '
  )"

  if [[ "$acquire_mode" == "create" ]]; then
    echo "deploy-edge: acquiring atomic R2 deploy lock in '${bucket}/${r2_key_deploy_lock}' (If-None-Match: *, leaseId=${deploy_lease_id})"
  else
    echo "deploy-edge: re-acquiring released R2 deploy lock in '${bucket}/${r2_key_deploy_lock}' (If-Match: ${acquire_etag}, leaseId=${deploy_lease_id})"
  fi
  r2_state_put_object_conditional "$bucket" "$r2_key_deploy_lock" "$lock_payload" "$acquire_mode" "$acquire_etag"
  if [[ "$R2_PUT_STATUS" == "precondition_failed" ]]; then
    local existing_summary=""
    r2_state_get_object "$bucket" "$r2_key_deploy_lock"
    if [[ "$R2_OBJ_STATUS" == "found" ]]; then
      existing_summary="$(printf '%s' "$R2_OBJ_BODY" | tr '\n' ' ' | head -c 256 || true)"
    fi
    die "refusing deployment: failed to acquire atomic R2 deploy lock '${bucket}/${r2_key_deploy_lock}' (${R2_PUT_ERR}; existing=${existing_summary:-locked}). Another deploy won the lock concurrently."
  elif [[ "$R2_PUT_STATUS" != "ok" ]]; then
    die "refusing deployment: failed to acquire atomic R2 deploy lock '${bucket}/${r2_key_deploy_lock}': ${R2_PUT_ERR}"
  fi

  deploy_lock_etag="$R2_PUT_ETAG"
  if [[ -z "$deploy_lock_etag" ]]; then
    r2_state_get_object "$bucket" "$r2_key_deploy_lock"
    if [[ "$R2_OBJ_STATUS" != "found" || -z "$R2_OBJ_ETAG" ]]; then
      die "refusing deployment: acquired R2 deploy lock '${bucket}/${r2_key_deploy_lock}' but could not obtain object ETag for owner-fenced release"
    fi
    local verified_lease
    verified_lease="$(BODY="$R2_OBJ_BODY" node --input-type=module -e 'try { process.stdout.write(String(JSON.parse(process.env.BODY)?.leaseId ?? "")); } catch {}')"
    if [[ "$verified_lease" != "$deploy_lease_id" ]]; then
      die "refusing deployment: R2 deploy lock leaseId mismatch immediately after acquire (expected=${deploy_lease_id}, got=${verified_lease})"
    fi
    deploy_lock_etag="$R2_OBJ_ETAG"
  fi
  deploy_lock_held=1
}

# Helper: owner-fenced release of atomic R2 deploy lock via conditional PUT tombstone
# (`{"state":"released","leaseId":"<id>","releasedAt":<ms>}` with If-Match: "<etag>";
# Cloudflare R2 does not support conditional DELETE If-Match).
release_remote_deploy_lock() {
  local bucket="$1"
  local strict_mode="${2:-1}"
  if (( deploy_lock_held == 0 )) || [[ -z "$bucket" ]]; then
    return 0
  fi

  r2_state_get_object "$bucket" "$r2_key_deploy_lock"
  if [[ "$R2_OBJ_STATUS" != "found" ]]; then
    deploy_lock_held=0
    if (( strict_mode == 1 )); then
      die "failed to release R2 deploy lock '${bucket}/${r2_key_deploy_lock}': lock object missing or unreadable (${R2_OBJ_STATUS}: ${R2_OBJ_ERR})"
    fi
    return 1
  fi

  local lock_meta=""
  lock_meta="$(
    BODY="$R2_OBJ_BODY" node --input-type=module -e '
      try {
        const d = JSON.parse(process.env.BODY);
        process.stdout.write(`${String(d?.state ?? "active")}\t${String(d?.leaseId ?? "")}`);
      } catch {
        process.stdout.write("corrupt\t");
      }
    '
  )"
  local current_state="" current_lease=""
  IFS=$'\t' read -r current_state current_lease <<< "$lock_meta"
  if [[ "$current_state" == "released" ]]; then
    deploy_lock_held=0
    if (( strict_mode == 1 )); then
      die "refusing to release R2 deploy lock '${bucket}/${r2_key_deploy_lock}': lock was already released externally"
    fi
    return 1
  fi
  if [[ "$current_lease" != "$deploy_lease_id" ]]; then
    deploy_lock_held=0
    if (( strict_mode == 1 )); then
      die "refusing to release R2 deploy lock '${bucket}/${r2_key_deploy_lock}': leaseId mismatch (expected=${deploy_lease_id}, observed=${current_lease})"
    fi
    return 1
  fi
  if [[ -n "$deploy_lock_etag" && -n "$R2_OBJ_ETAG" && "$R2_OBJ_ETAG" != "$deploy_lock_etag" ]]; then
    deploy_lock_held=0
    if (( strict_mode == 1 )); then
      die "refusing to release R2 deploy lock '${bucket}/${r2_key_deploy_lock}': ETag drift detected (expected=${deploy_lock_etag}, observed=${R2_OBJ_ETAG})"
    fi
    return 1
  fi

  local release_payload
  release_payload="$(
    LEASE_ID="$deploy_lease_id" node --input-type=module -e '
      process.stdout.write(JSON.stringify({
        version: 1,
        state: "released",
        leaseId: process.env.LEASE_ID,
        releasedAt: Date.now(),
      }, null, 2));
    '
  )"

  r2_state_put_object_conditional "$bucket" "$r2_key_deploy_lock" "$release_payload" "match" "$R2_OBJ_ETAG"
  deploy_lock_held=0
  deploy_lock_etag=""
  if [[ "$R2_PUT_STATUS" != "ok" ]]; then
    if (( strict_mode == 1 )); then
      die "failed to release R2 deploy lock '${bucket}/${r2_key_deploy_lock}' via conditional PUT tombstone (If-Match): ${R2_PUT_ERR}"
    fi
    return 1
  fi
  echo "deploy-edge: released atomic R2 deploy lock '${bucket}/${r2_key_deploy_lock}' via conditional PUT tombstone (leaseId=${deploy_lease_id})"
  return 0
}

# Helper: monotonically update local deployed-pi-durable-version file.
update_local_pi_durable_highwater() {
  local deployed_ver="$1"
  [[ -n "$deployed_ver" ]] || return 0
  local ver_file="$cloud_conv_state_dir/deployed-pi-durable-version"
  local existing=""
  if [[ -f "$ver_file" ]]; then
    existing="$(tr -d '[:space:]' < "$ver_file" 2>/dev/null || true)"
  fi
  if [[ -n "$existing" ]]; then
    local cmp
    cmp="$(compare_semver "$deployed_ver" "$existing")"
    if [[ "$cmp" == "-1" ]]; then
      return 0
    fi
  fi
  mkdir -p "$cloud_conv_state_dir" 2>/dev/null || true
  printf '%s\n' "$deployed_ver" > "$ver_file" 2>/dev/null || true
}

# Helper: Phase 1 of two-phase intent-first high-water mark (Astra P0-02).
# Atomically records `pendingVersion` via If-None-Match (new) / If-Match (existing) BEFORE
# running `wrangler deploy` on workers/pika-conv, blocking any concurrent or post-crash downgrade
# below max(piDurableVersion, pendingVersion).
record_remote_pi_durable_pending_intent() {
  local bucket="$1"
  local target_ver="$2"
  local target_conv_worker="$3"
  [[ -n "$bucket" && -n "$target_ver" ]] || return 0

  # Re-read under held deploy lock to eliminate TOCTOU and reconcile any leftover pendingVersion.
  read_remote_pi_durable_highwater "$bucket"
  if [[ -n "$REMOTE_PI_DURABLE_PENDING" ]]; then
    echo "deploy-edge: reconciling leftover remote pendingVersion=${REMOTE_PI_DURABLE_PENDING} (confirmed=${REMOTE_PI_DURABLE_CONFIRMED:-<none>}) in R2 bucket '${bucket}'"
  fi
  if [[ -n "$REMOTE_PI_DURABLE_HIGHWATER" ]]; then
    local cmp
    cmp="$(compare_semver "$target_ver" "$REMOTE_PI_DURABLE_HIGHWATER")"
    if [[ "$cmp" == "-1" && "$allow_conv_downgrade" == "0" ]]; then
      die "refusing @earendil-works/pi-durable downgrade (${REMOTE_PI_DURABLE_HIGHWATER} [source=remote-r2:${bucket}/${r2_key_highwater} (${REMOTE_PI_DURABLE_HIGHWATER_SOURCE})] -> ${target_ver}): pi-durable storage/document versions are forward-only (COMPATIBILITY.md & RFC-010 §4.2.1)."
    fi
  fi

  local updated_by
  if is_truthy "${GITHUB_ACTIONS:-}"; then
    updated_by="github-actions:${GITHUB_RUN_ID:-unknown}"
  else
    updated_by="$(hostname 2>/dev/null || echo unknown)"
  fi

  local payload
  payload="$(
    CONFIRMED="$REMOTE_PI_DURABLE_CONFIRMED" EXISTING_EFF="$REMOTE_PI_DURABLE_HIGHWATER" TARGET_VER="$target_ver" WORKER_NAME="$target_conv_worker" UPDATED_BY="$updated_by" LEASE_ID="$deploy_lease_id" node --input-type=module -e '
      const parse = (s) => {
        const m = /^(\d+)\.(\d+)\.(\d+)/.exec((s ?? "").trim());
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
      };
      const maxVer = (a, b) => {
        if (!a) return b || null;
        if (!b) return a;
        const pa = parse(a), pb = parse(b);
        if (!pa || !pb) return b;
        for (let i = 0; i < 3; i++) {
          if (pa[i] > pb[i]) return a;
          if (pb[i] > pa[i]) return b;
        }
        return a;
      };
      const now = new Date().toISOString();
      const confirmed = process.env.CONFIRMED || null;
      const pendingVersion = maxVer(process.env.EXISTING_EFF || "", process.env.TARGET_VER || "");
      process.stdout.write(JSON.stringify({
        version: 1,
        piDurableVersion: confirmed,
        pendingVersion,
        pendingLeaseId: process.env.LEASE_ID,
        pendingStartedAt: now,
        workerName: process.env.WORKER_NAME,
        updatedAt: now,
        updatedBy: process.env.UPDATED_BY,
      }, null, 2));
    '
  )"

  if (( REMOTE_PI_DURABLE_FOUND == 0 )); then
    r2_state_put_object_conditional "$bucket" "$r2_key_highwater" "$payload" "create" ""
  else
    if [[ -z "$REMOTE_PI_DURABLE_ETAG" ]]; then
      die "refusing deployment: existing R2 high-water mark '${bucket}/${r2_key_highwater}' returned no ETag; cannot perform conditional If-Match CAS"
    fi
    r2_state_put_object_conditional "$bucket" "$r2_key_highwater" "$payload" "match" "$REMOTE_PI_DURABLE_ETAG"
  fi

  if [[ "$R2_PUT_STATUS" == "precondition_failed" ]]; then
    die "refusing deployment: conditional R2 CAS failed while recording pendingVersion intent in '${bucket}/${r2_key_highwater}' (${R2_PUT_ERR}); concurrent writer detected"
  elif [[ "$R2_PUT_STATUS" != "ok" ]]; then
    die "refusing deployment: failed to record pendingVersion intent in '${bucket}/${r2_key_highwater}': ${R2_PUT_ERR}"
  fi
  echo "deploy-edge: recorded pre-deploy @earendil-works/pi-durable pendingVersion intent in R2 bucket '${bucket}' (target=${target_ver}, floor=${REMOTE_PI_DURABLE_HIGHWATER:-<none>}, leaseId=${deploy_lease_id})"
}

# Helper: Phase 2 of two-phase intent-first high-water mark (Astra P0-02).
# Confirms piDurableVersion = max(piDurableVersion, pendingVersion, deployed_ver) and clears
# pendingVersion using owner-fenced leaseId check + If-Match CAS after wrangler deploy succeeds.
confirm_remote_pi_durable_highwater() {
  local bucket="$1"
  local deployed_ver="$2"
  local target_conv_worker="$3"
  [[ -n "$bucket" && -n "$deployed_ver" ]] || return 0

  read_remote_pi_durable_highwater "$bucket"
  if (( REMOTE_PI_DURABLE_FOUND == 0 )); then
    die "failed to confirm remote @earendil-works/pi-durable high-water mark in '${bucket}/${r2_key_highwater}': object disappeared during deploy"
  fi
  if [[ "$REMOTE_PI_DURABLE_PENDING_LEASE" != "$deploy_lease_id" ]]; then
    die "failed to confirm remote @earendil-works/pi-durable high-water mark in '${bucket}/${r2_key_highwater}': pendingLeaseId mismatch (expected=${deploy_lease_id}, observed=${REMOTE_PI_DURABLE_PENDING_LEASE})"
  fi
  if [[ -z "$REMOTE_PI_DURABLE_ETAG" ]]; then
    die "failed to confirm remote @earendil-works/pi-durable high-water mark in '${bucket}/${r2_key_highwater}': missing ETag for If-Match CAS"
  fi

  local updated_by
  if is_truthy "${GITHUB_ACTIONS:-}"; then
    updated_by="github-actions:${GITHUB_RUN_ID:-unknown}"
  else
    updated_by="$(hostname 2>/dev/null || echo unknown)"
  fi

  local final_ver=""
  local payload=""
  local res=""
  res="$(
    CONFIRMED="$REMOTE_PI_DURABLE_CONFIRMED" PENDING="$REMOTE_PI_DURABLE_PENDING" DEPLOYED="$deployed_ver" WORKER_NAME="$target_conv_worker" UPDATED_BY="$updated_by" node --input-type=module -e '
      const parse = (s) => {
        const m = /^(\d+)\.(\d+)\.(\d+)/.exec((s ?? "").trim());
        return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
      };
      const maxVer = (...vals) => {
        let best = null;
        let bestP = null;
        for (const v of vals) {
          if (!v) continue;
          const p = parse(v);
          if (!p) continue;
          if (!bestP) { best = v; bestP = p; continue; }
          for (let i = 0; i < 3; i++) {
            if (p[i] > bestP[i]) { best = v; bestP = p; break; }
            if (p[i] < bestP[i]) break;
          }
        }
        return best;
      };
      const confirmed = maxVer(process.env.CONFIRMED, process.env.PENDING, process.env.DEPLOYED);
      const body = JSON.stringify({
        version: 1,
        piDurableVersion: confirmed,
        pendingVersion: null,
        pendingLeaseId: null,
        pendingStartedAt: null,
        workerName: process.env.WORKER_NAME,
        updatedAt: new Date().toISOString(),
        updatedBy: process.env.UPDATED_BY,
      }, null, 2);
      process.stdout.write(`${confirmed}\n${body}`);
    '
  )"
  final_ver="$(printf '%s\n' "$res" | head -n 1)"
  payload="$(printf '%s\n' "$res" | tail -n +2)"

  r2_state_put_object_conditional "$bucket" "$r2_key_highwater" "$payload" "match" "$REMOTE_PI_DURABLE_ETAG"
  if [[ "$R2_PUT_STATUS" == "precondition_failed" ]]; then
    die "failed to confirm remote @earendil-works/pi-durable high-water mark in '${bucket}/${r2_key_highwater}' (${R2_PUT_ERR}); concurrent writer modified high-water mark"
  elif [[ "$R2_PUT_STATUS" != "ok" ]]; then
    die "failed to confirm remote @earendil-works/pi-durable high-water mark in '${bucket}/${r2_key_highwater}': ${R2_PUT_ERR}"
  fi
  echo "deploy-edge: confirmed shared remote @earendil-works/pi-durable high-water mark in R2 bucket '${bucket}' at ${final_ver} (pendingVersion cleared)"
}

# Helper: build temporary no-write Edge wrangler.toml for P0-05 Step A:
# keeps PIKA_CONV, PIKA_CLOUD_JOBS, and tail_consumers intact so live auth-status & PikaDO
# Stage 1 capability verification can execute, while strictly forcing PIKA_CLOUD_CONV_ACCEPT_NEW="false".
build_nowrite_edge_toml() {
  local src_toml="$1"
  local dst_toml="$2"
  SRC_TOML="$src_toml" DST_TOML="$dst_toml" node --input-type=module -e '
    import fs from "node:fs";
    const src = fs.readFileSync(process.env.SRC_TOML, "utf8");
    const lines = src.split(/\r?\n/);
    const out = [];
    let replaced = false;
    for (const line of lines) {
      const m = /^(\s*PIKA_CLOUD_CONV_ACCEPT_NEW\s*=\s*).+$/.exec(line);
      if (m) {
        out.push(`${m[1]}"false"`);
        replaced = true;
      } else {
        out.push(line);
      }
    }
    if (!replaced) {
      const varsIdx = out.findIndex((l) => /^\s*\[vars\]\s*$/.test(l));
      if (varsIdx !== -1) {
        out.splice(varsIdx + 1, 0, "PIKA_CLOUD_CONV_ACCEPT_NEW = \"false\"");
      } else {
        out.push("", "[vars]", "PIKA_CLOUD_CONV_ACCEPT_NEW = \"false\"");
      }
    }
    const rendered = out.join("\n");
    if (/^\s*PIKA_CLOUD_CONV_ACCEPT_NEW\s*=\s*"true"/m.test(rendered)) {
      throw new Error("failed to force PIKA_CLOUD_CONV_ACCEPT_NEW=\"false\" in temporary no-write config");
    }
    fs.writeFileSync(process.env.DST_TOML, rendered, "utf8");
  '
}

# Helper: build temporary no-write E0 bootstrap wrangler.toml (strips tail_consumers and PIKA_CONV
# service binding, and forces all 5 PIKA_CLOUD_CONV_* vars to "false").
build_e0_bootstrap_toml() {
  local src_toml="$1"
  local dst_toml="$2"
  SRC_TOML="$src_toml" DST_TOML="$dst_toml" node --input-type=module -e '
    import fs from "node:fs";
    const src = fs.readFileSync(process.env.SRC_TOML, "utf8");
    const lines = src.split(/\r?\n/);
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*tail_consumers\s*=/.test(line)) {
        i++;
        continue;
      }
      if (/^\s*\[\[services\]\]\s*$/.test(line)) {
        const block = [line];
        i++;
        while (i < lines.length && !/^\s*\[/.test(lines[i])) {
          block.push(lines[i]);
          i++;
        }
        if (/binding\s*=\s*"PIKA_CONV"/.test(block.join("\n"))) {
          continue;
        }
        out.push(...block);
        continue;
      }
      const m = /^(\s*PIKA_CLOUD_CONV_(?:ENABLED|ACCEPT_NEW|PAUSE_EXEC|DRAIN_MODE|INSECURE)\s*=\s*).+$/.exec(line);
      if (m) {
        out.push(`${m[1]}"false"`);
        i++;
        continue;
      }
      out.push(line);
      i++;
    }
    fs.writeFileSync(process.env.DST_TOML, out.join("\n"), "utf8");
  '
}

# Helper: extract a quoted TOML string var value from a wrangler.toml file.
read_toml_string_var() {
  local toml_file="$1"
  local key="$2"
  TOML_FILE="$toml_file" TOML_KEY="$key" node --input-type=module -e '
    import fs from "node:fs";
    const text = fs.readFileSync(process.env.TOML_FILE, "utf8");
    const key = process.env.TOML_KEY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m");
    const m = re.exec(text);
    if (m) process.stdout.write(m[1]);
  '
}

# Helper: normalize PIKA_BASE_PATH identically to crates/pika-backend/src/routing.rs.
normalize_base_path() {
  local raw="${1:-/}"
  if [[ -z "$raw" || "$raw" == "/" ]]; then
    printf ''
    return
  fi
  raw="${raw%/}"
  if [[ "$raw" != /* ]]; then
    raw="/$raw"
  fi
  printf '%s' "$raw"
}

# Helper: resolve live Edge Worker base URL from --verify-url / PIKA_EDGE_URL / custom domain / Cloudflare subdomain API.
resolve_live_edge_url() {
  local toml_file="$1"
  local edge_name="$2"
  local custom_domain_tf="$3"
  local workers_dev_tf="$4"

  if [[ -n "$verify_url" ]]; then
    printf '%s' "${verify_url%/}"
    return 0
  fi

  local base_path
  base_path="$(normalize_base_path "$(read_toml_string_var "$toml_file" "PIKA_BASE_PATH")")"

  local domain="${PIKA_CUSTOM_DOMAIN:-}"
  if [[ -z "$domain" && -n "$custom_domain_tf" && "$custom_domain_tf" != "null" ]]; then
    domain="$custom_domain_tf"
  fi
  if [[ -n "$domain" ]]; then
    printf 'https://%s%s' "$domain" "$base_path"
    return 0
  fi

  if is_truthy "$workers_dev_tf" && [[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" && -n "${CLOUDFLARE_API_TOKEN:-}" ]] && command -v curl >/dev/null 2>&1; then
    local sub_url="${cf_api_base}/accounts/${CLOUDFLARE_ACCOUNT_ID}/workers/subdomain"
    local sub_resp=""
    sub_resp="$(
      printf 'header = "Authorization: Bearer %s"\nheader = "Accept: application/json"\n' "$CLOUDFLARE_API_TOKEN" \
        | curl -fsS --max-time 15 -K - "$sub_url" 2>/dev/null || true
    )"
    if [[ -n "$sub_resp" ]]; then
      local subdomain=""
      subdomain="$(
        SUB_RESP="$sub_resp" node --input-type=module -e '
          try {
            const parsed = JSON.parse(process.env.SUB_RESP);
            if (parsed?.success && typeof parsed?.result?.subdomain === "string" && parsed.result.subdomain) {
              process.stdout.write(parsed.result.subdomain);
            }
          } catch {}
        '
      )"
      if [[ -n "$subdomain" && -n "$edge_name" ]]; then
        printf 'https://%s.%s.workers.dev%s' "$edge_name" "$subdomain" "$base_path"
        return 0
      fi
    fi
  fi

  return 0
}

# Helper: verify live /api/health endpoint.
verify_live_health() {
  local base_url="$1"
  local accept_new_val="$2"
  local health_url="${base_url%/}/api/health"
  echo "deploy-edge: verifying live health at $health_url"

  local attempt=1
  local last_body=""
  local last_err=""
  while (( attempt <= verify_attempts )); do
    local body=""
    if body="$(curl -fsS --max-time 15 "$health_url" 2>/dev/null)"; then
      last_body="$body"
      local check_res=""
      check_res="$(
        BODY="$body" EXPECTED_VER="$expected_health_version" ACCEPT_NEW="$accept_new_val" EDGE_ONLY="$edge_only" node --input-type=module -e '
          let parsed;
          try { parsed = JSON.parse(process.env.BODY); } catch { process.stdout.write("err:invalid JSON"); process.exit(0); }
          const ver = typeof parsed?.version === "string" ? parsed.version : "";
          if (!ver) { process.stdout.write("err:missing version field"); process.exit(0); }
          if (process.env.EXPECTED_VER && ver !== process.env.EXPECTED_VER) {
            process.stdout.write(`err:version=${ver} expected=${process.env.EXPECTED_VER}`);
            process.exit(0);
          }
          if (process.env.ACCEPT_NEW === "true" && process.env.EDGE_ONLY !== "1") {
            const features = Array.isArray(parsed?.features) ? parsed.features : [];
            if (!features.includes("cloud_conversations")) {
              process.stdout.write("err:PIKA_CLOUD_CONV_ACCEPT_NEW=true but /api/health features lacks cloud_conversations");
              process.exit(0);
            }
          }
          process.stdout.write(`ok:${ver}`);
        '
      )"
      if [[ "$check_res" == ok:* ]]; then
        echo "deploy-edge: verified live /api/health (version=${check_res#ok:})"
        return 0
      fi
      last_err="${check_res#err:}"
    else
      last_err="HTTP/network error"
    fi
    if (( attempt < verify_attempts )); then
      echo "deploy-edge: health check attempt ${attempt}/${verify_attempts} (${last_err}), retrying in ${verify_interval_sec}s..."
      if (( verify_interval_sec > 0 )); then
        sleep "$verify_interval_sec"
      fi
    fi
    attempt=$((attempt + 1))
  done

  die "live /api/health verification failed at ${health_url}: ${last_err} (last body: ${last_body:-<empty>})"
}

# Helper: single-shot non-fatal live pre-write probe checking /api/health AND signed
# GET /__internal/cloud-conv/auth-status (edge.stage1Capable === true & matching {edge, conv} fps).
# Sets PRE_STAGE1_PROBE_OK / PRE_STAGE1_PROBE_REASON and returns 0 iff fully verified.
PRE_STAGE1_PROBE_OK=""
PRE_STAGE1_PROBE_REASON=""
probe_live_stage1_and_auth_status() {
  local base_url="$1"
  PRE_STAGE1_PROBE_OK=""
  PRE_STAGE1_PROBE_REASON=""

  local health_url="${base_url%/}/api/health"
  local health_body=""
  if ! health_body="$(curl -fsS --max-time 15 "$health_url" 2>/dev/null)"; then
    PRE_STAGE1_PROBE_REASON="live /api/health unreachable at ${health_url}"
    return 1
  fi
  local health_ok=""
  health_ok="$(
    BODY="$health_body" node --input-type=module -e '
      let parsed;
      try { parsed = JSON.parse(process.env.BODY); } catch { process.stdout.write("err:invalid JSON from /api/health"); process.exit(0); }
      const ver = typeof parsed?.version === "string" ? parsed.version : "";
      if (!ver) { process.stdout.write("err:missing version field in /api/health"); process.exit(0); }
      process.stdout.write(`ok:${ver}`);
    '
  )"
  if [[ "$health_ok" != ok:* ]]; then
    PRE_STAGE1_PROBE_REASON="${health_ok#err:}"
    return 1
  fi

  local status_url="${base_url%/}/__internal/cloud-conv/auth-status"
  local primary_secret="${PIKA_CLOUD_CONV_SECRET:-}"
  local next_secret="${PIKA_CLOUD_CONV_SECRET_NEXT:-}"
  if [[ -z "$primary_secret" && -z "$next_secret" ]]; then
    PRE_STAGE1_PROBE_REASON="no PIKA_CLOUD_CONV_SECRET or PIKA_CLOUD_CONV_SECRET_NEXT set"
    return 1
  fi

  local expected_primary_fp=""
  if [[ -n "$primary_secret" ]]; then
    expected_primary_fp="$(secret_fingerprint "$primary_secret")"
  fi
  local expected_send_key=""
  if (( sync_cloud_conv_secret == 1 )); then
    expected_send_key="${PIKA_CLOUD_CONV_SEND_KEY:-primary}"
  fi

  local ts_ms
  ts_ms="$(node -e 'process.stdout.write(String(Date.now()))')"
  local signed_ok=0
  local resp_body=""
  local resp_code=""
  local last_err=""
  local pair
  for pair in "primary" "next"; do
    local candidate_key="$pair"
    local candidate_secret=""
    if [[ "$pair" == "primary" ]]; then
      candidate_secret="$primary_secret"
    else
      candidate_secret="$next_secret"
    fi
    [[ -n "$candidate_secret" ]] || continue

    local sig
    sig="$(sign_auth_status_hmac "$candidate_secret" "$candidate_key" "$ts_ms" "c2e")"
    local tmp_auth_body
    tmp_auth_body="$(mktemp "${TMPDIR:-/tmp}/pika-pre-auth-status.XXXXXX")"
    local c_rc=0
    resp_code="$(
      cat <<EOF | curl -sS --max-time 15 -K - -o "$tmp_auth_body" -w '%{http_code}' "$status_url"
header = "X-Pika-Cloud-Conv-Proto: 1"
header = "X-Pika-Cloud-Conv-Key-Id: ${candidate_key}"
header = "X-Pika-Cloud-Conv-Timestamp: ${ts_ms}"
header = "X-Pika-Cloud-Conv-Token: ${sig}"
header = "Accept: application/json"
EOF
    )" || c_rc=$?
    resp_body="$(cat "$tmp_auth_body" 2>/dev/null || true)"
    rm -f "$tmp_auth_body"

    if (( c_rc != 0 )); then
      last_err="network error calling ${status_url} (curl exit ${c_rc})"
      break
    fi
    if [[ "$resp_code" == "200" ]]; then
      signed_ok=1
      break
    elif [[ "$resp_code" == "401" ]]; then
      last_err="HTTP 401 with key_id=${candidate_key}"
      continue
    else
      last_err="HTTP ${resp_code} from ${status_url} (${resp_body:0:120})"
      break
    fi
  done

  if (( signed_ok == 0 )); then
    PRE_STAGE1_PROBE_REASON="${last_err:-auth-status probe failed}"
    return 1
  fi

  local check_res=""
  check_res="$(
    BODY="$resp_body" EXP_PRIMARY_FP="$expected_primary_fp" EXP_SEND_KEY="$expected_send_key" node --input-type=module -e '
      let d;
      try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("err:invalid JSON from auth-status"); process.exit(0); }
      if (d?.edge?.stage1Capable !== true) {
        process.stdout.write(`err:edge.stage1Capable=${JSON.stringify(d?.edge?.stage1Capable)} (expected true)`);
        process.exit(0);
      }
      if (String(d?.edge?.proto ?? "") !== "1" || String(d?.conv?.proto ?? "") !== "1") {
        process.stdout.write(`err:proto mismatch (edge=${JSON.stringify(d?.edge?.proto)}, conv=${JSON.stringify(d?.conv?.proto)}; expected 1)`);
        process.exit(0);
      }
      const ep = d?.edge?.primaryFp ?? null;
      const cp = d?.conv?.primaryFp ?? null;
      const ek = d?.edge?.sendKey ?? null;
      const ck = d?.conv?.sendKey ?? null;
      if (!ep || !cp) {
        process.stdout.write(`err:missing primaryFp (edge=${ep}, conv=${cp})`);
        process.exit(0);
      }
      if (ep !== cp) {
        process.stdout.write(`err:primaryFp mismatch (edge=${ep}, conv=${cp})`);
        process.exit(0);
      }
      if (process.env.EXP_PRIMARY_FP && ep !== process.env.EXP_PRIMARY_FP) {
        process.stdout.write(`err:live primaryFp=${ep} does not match expected fp=${process.env.EXP_PRIMARY_FP}`);
        process.exit(0);
      }
      if (!ek || !ck || ek !== ck) {
        process.stdout.write(`err:sendKey mismatch (edge=${ek}, conv=${ck})`);
        process.exit(0);
      }
      if (process.env.EXP_SEND_KEY && ek !== process.env.EXP_SEND_KEY) {
        process.stdout.write(`err:live sendKey=${ek} does not match target sendKey=${process.env.EXP_SEND_KEY}`);
        process.exit(0);
      }
      process.stdout.write(`ok:stage1Capable=true proto=1 primaryFp=${ep} sendKey=${ek} liveConvVersion=${d?.conv?.workerVersion ?? "<unset>"}`);
    '
  )"
  if [[ "$check_res" == ok:* ]]; then
    PRE_STAGE1_PROBE_OK="version=${health_ok#ok:} ${check_res#ok:}"
    return 0
  fi
  PRE_STAGE1_PROBE_REASON="${check_res#err:}"
  return 1
}

# Helper: verify Edge-aggregated GET /__internal/cloud-conv/auth-status fingerprints, proto=1,
# optional candidate conv.workerVersion, and optional edge.stage1Capable === true across {edge, conv}.
verify_cloud_conv_auth_status() {
  local base_url="$1"
  local require_stage1="${2:-0}"
  local expected_conv_ver="${3:-}"
  local status_url="${base_url%/}/__internal/cloud-conv/auth-status"
  local primary_secret="${PIKA_CLOUD_CONV_SECRET:-}"
  local next_secret="${PIKA_CLOUD_CONV_SECRET_NEXT:-}"

  if [[ -z "$primary_secret" && -z "$next_secret" ]]; then
    if (( require_stage1 == 1 )); then
      die "mandatory signed auth-status verification requires PIKA_CLOUD_CONV_SECRET or PIKA_CLOUD_CONV_SECRET_NEXT"
    fi
    return 0
  fi

  local expected_primary_fp=""
  if [[ -n "$primary_secret" ]]; then
    expected_primary_fp="$(secret_fingerprint "$primary_secret")"
  fi
  local expected_send_key=""
  if (( sync_cloud_conv_secret == 1 )); then
    expected_send_key="${PIKA_CLOUD_CONV_SEND_KEY:-primary}"
  fi

  echo "deploy-edge: verifying Edge-aggregated auth-status at $status_url (require_stage1=${require_stage1}, expected_conv_version=${expected_conv_ver:-<any>})"
  local attempt=1
  local last_err=""
  while (( attempt <= verify_attempts )); do
    local resp_body=""
    local resp_code=""
    local ts_ms
    ts_ms="$(node -e 'process.stdout.write(String(Date.now()))')"

    # Try signing with primary first, falling back to next only on HTTP 401.
    local signed_ok=0
    local candidate_key=""
    local candidate_secret=""
    for pair in "primary" "next"; do
      if [[ "$pair" == "primary" ]]; then
        candidate_key="primary"
        candidate_secret="$primary_secret"
      else
        candidate_key="next"
        candidate_secret="$next_secret"
      fi
      [[ -n "$candidate_secret" ]] || continue

      local sig
      sig="$(sign_auth_status_hmac "$candidate_secret" "$candidate_key" "$ts_ms" "c2e")"
      local tmp_auth_body
      tmp_auth_body="$(mktemp "${TMPDIR:-/tmp}/pika-auth-status.XXXXXX")"
      local c_rc=0
      resp_code="$(
        cat <<EOF | curl -sS --max-time 15 -K - -o "$tmp_auth_body" -w '%{http_code}' "$status_url"
header = "X-Pika-Cloud-Conv-Proto: 1"
header = "X-Pika-Cloud-Conv-Key-Id: ${candidate_key}"
header = "X-Pika-Cloud-Conv-Timestamp: ${ts_ms}"
header = "X-Pika-Cloud-Conv-Token: ${sig}"
header = "Accept: application/json"
EOF
      )" || c_rc=$?
      resp_body="$(cat "$tmp_auth_body" 2>/dev/null || true)"
      rm -f "$tmp_auth_body"

      if (( c_rc != 0 )); then
        last_err="network error (curl exit ${c_rc})"
        break
      fi
      if [[ "$resp_code" == "200" ]]; then
        signed_ok=1
        break
      elif [[ "$resp_code" == "401" ]]; then
        last_err="HTTP 401 with key_id=${candidate_key}"
        continue
      else
        last_err="HTTP ${resp_code} (${resp_body:0:160})"
        break
      fi
    done

    if (( signed_ok == 1 )); then
      local verify_res=""
      verify_res="$(
        BODY="$resp_body" EXP_PRIMARY_FP="$expected_primary_fp" EXP_SEND_KEY="$expected_send_key" REQ_STAGE1="$require_stage1" EXP_CONV_VER="$expected_conv_ver" node --input-type=module -e '
          let d;
          try { d = JSON.parse(process.env.BODY); } catch { process.stdout.write("err:invalid JSON"); process.exit(0); }
          if (process.env.REQ_STAGE1 === "1" && d?.edge?.stage1Capable !== true) {
            process.stdout.write(`err:edge.stage1Capable is ${JSON.stringify(d?.edge?.stage1Capable)} (expected true; PikaDO Stage 1 capability not verified)`);
            process.exit(0);
          }
          const ep = d?.edge?.primaryFp ?? null;
          const cp = d?.conv?.primaryFp ?? null;
          const ek = d?.edge?.sendKey ?? null;
          const ck = d?.conv?.sendKey ?? null;
          if (!ep || !cp) {
            process.stdout.write(`err:missing primaryFp (edge=${ep}, conv=${cp})`);
            process.exit(0);
          }
          if (ep !== cp) {
            process.stdout.write(`err:primaryFp mismatch (edge=${ep}, conv=${cp})`);
            process.exit(0);
          }
          if (process.env.EXP_PRIMARY_FP && ep !== process.env.EXP_PRIMARY_FP) {
            process.stdout.write(`err:live primaryFp=${ep} does not match expected fp=${process.env.EXP_PRIMARY_FP}`);
            process.exit(0);
          }
          if (!ek || !ck || ek !== ck) {
            process.stdout.write(`err:sendKey mismatch (edge=${ek}, conv=${ck})`);
            process.exit(0);
          }
          if (process.env.EXP_SEND_KEY && ek !== process.env.EXP_SEND_KEY) {
            process.stdout.write(`err:live sendKey=${ek} does not match target sendKey=${process.env.EXP_SEND_KEY}`);
            process.exit(0);
          }
          if (String(d?.edge?.proto ?? "") !== "1" || String(d?.conv?.proto ?? "") !== "1") {
            process.stdout.write(`err:proto mismatch (edge=${JSON.stringify(d?.edge?.proto)}, conv=${JSON.stringify(d?.conv?.proto)}; expected 1)`);
            process.exit(0);
          }
          if (process.env.EXP_CONV_VER) {
            const actualConvVer = typeof d?.conv?.workerVersion === "string" ? d.conv.workerVersion.trim() : "";
            if (actualConvVer !== process.env.EXP_CONV_VER) {
              process.stdout.write(`err:conv.workerVersion mismatch (actual=${JSON.stringify(actualConvVer || null)}, expected=${JSON.stringify(process.env.EXP_CONV_VER)})`);
              process.exit(0);
            }
          }
          const stage1Info = typeof d?.edge?.stage1Capable === "boolean" ? ` stage1Capable=${d.edge.stage1Capable}` : "";
          const convVerInfo = typeof d?.conv?.workerVersion === "string" && d.conv.workerVersion ? ` convVersion=${d.conv.workerVersion}` : "";
          process.stdout.write(`ok:proto=1 primaryFp=${ep} sendKey=${ek}${stage1Info}${convVerInfo}`);
        '
      )"
      if [[ "$verify_res" == ok:* ]]; then
        echo "deploy-edge: verified auth-status fingerprints match across {edge, conv} (${verify_res#ok:})"
        return 0
      fi
      last_err="${verify_res#err:}"
    fi

    if (( attempt < verify_attempts )); then
      echo "deploy-edge: auth-status attempt ${attempt}/${verify_attempts} (${last_err}), retrying in ${verify_interval_sec}s..."
      if (( verify_interval_sec > 0 )); then
        sleep "$verify_interval_sec"
      fi
    fi
    attempt=$((attempt + 1))
  done

  die "Edge-aggregated auth-status fingerprint verification failed at ${status_url}: ${last_err}"
}

print_auth_reminder() {
  cat <<'EOF'

deploy-edge: reminder — configure runtime Worker secrets via Wrangler
(never store secrets in Terraform state or commit them to git):
  cd workers/pika-edge && wrangler secret put PIKA_AUTH_PASSWORD_HASH
  # or pass --sync-auth-secret / --sync-turn-secret / --sync-tail-secret / --sync-cloud-conv-secret
  # Optional TURN / Tail / Cloud Conv secrets:
  #   cd workers/pika-edge && wrangler secret put PIKA_TURN_API_TOKEN
  #   cd workers/pika-edge && wrangler secret put PIKA_TAIL_INGEST_SECRET
  #   cd workers/pika-tail && wrangler secret put PIKA_TAIL_INGEST_SECRET
  #   cd workers/pika-edge && wrangler secret put PIKA_CLOUD_CONV_SECRET
  #   cd workers/pika-conv && wrangler secret put PIKA_CLOUD_CONV_SECRET
  #   (use scripts/rotate-cloud-conv-secret.sh for zero-downtime 3-phase secret rotation)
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
  if (( tail_enabled == 1 && edge_only == 0 )); then
    echo "deploy-edge: syncing PIKA_TAIL_INGEST_SECRET to workers/pika-tail via $wrangler_bin"
    (
      cd "$tail_worker_dir"
      printf '%s' "$PIKA_TAIL_INGEST_SECRET" | "$wrangler_bin" secret put PIKA_TAIL_INGEST_SECRET
    )
  fi
  echo "deploy-edge: synced PIKA_TAIL_INGEST_SECRET"
}

sync_worker_cloud_conv_secret() {
  local send_key="${PIKA_CLOUD_CONV_SEND_KEY:-primary}"
  echo "deploy-edge: syncing PIKA_CLOUD_CONV_SECRET & PIKA_CLOUD_CONV_SEND_KEY=${send_key} to workers/pika-edge via $wrangler_bin"
  (
    cd "$worker_dir"
    printf '%s' "$PIKA_CLOUD_CONV_SECRET" | "$wrangler_bin" secret put PIKA_CLOUD_CONV_SECRET
    printf '%s' "$send_key" | "$wrangler_bin" secret put PIKA_CLOUD_CONV_SEND_KEY
  )
  if (( cloud_conv_enabled == 1 && edge_only == 0 )); then
    echo "deploy-edge: syncing PIKA_CLOUD_CONV_SECRET & PIKA_CLOUD_CONV_SEND_KEY=${send_key} to workers/pika-conv via $wrangler_bin"
    (
      cd "$conv_worker_dir"
      printf '%s' "$PIKA_CLOUD_CONV_SECRET" | "$wrangler_bin" secret put PIKA_CLOUD_CONV_SECRET
      printf '%s' "$send_key" | "$wrangler_bin" secret put PIKA_CLOUD_CONV_SEND_KEY
    )
  fi
  echo "deploy-edge: synced PIKA_CLOUD_CONV_SECRET & PIKA_CLOUD_CONV_SEND_KEY"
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
  if (( sync_cloud_conv_secret == 1 )); then
    sync_worker_cloud_conv_secret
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

edge_worker_name="$("$tf_bin" -chdir="$tf_dir" output -raw worker_name 2>/dev/null || true)"
if [[ -z "$edge_worker_name" ]]; then
  edge_worker_name="$(read_toml_string_var "$tmp_file" "name")"
fi
tf_custom_domain="$("$tf_bin" -chdir="$tf_dir" output -raw custom_domain_hostname 2>/dev/null || true)"
tf_workers_dev="$("$tf_bin" -chdir="$tf_dir" output -raw workers_dev 2>/dev/null || echo "false")"
tf_r2_bucket_name="$("$tf_bin" -chdir="$tf_dir" output -raw r2_bucket_name 2>/dev/null || true)"
if [[ "$tf_r2_bucket_name" == "null" ]]; then
  tf_r2_bucket_name=""
fi

# Check whether the optional pika-tail consumer Worker is enabled in Terraform state.
tail_enabled=0
tf_tail_enabled="$("$tf_bin" -chdir="$tf_dir" output -raw enable_tail_worker 2>/dev/null || echo "false")"
if is_truthy "$tf_tail_enabled"; then
  tail_enabled=1
  if (( edge_only == 0 )); then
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
fi

# Check whether Cloud Conversations (`workers/pika-conv` + `PIKA_CLOUD_JOBS`) is enabled in Terraform state.
# Fail loudly if env expects enable_cloud_conv=true or if required Terraform outputs are missing (RFC-010 §4.2.6).
cloud_conv_enabled=0
conv_worker_name=""
cloud_queue_name=""
cloud_dlq_name=""

tf_cloud_conv_rc=0
tf_cloud_conv_enabled="$("$tf_bin" -chdir="$tf_dir" output -raw enable_cloud_conv 2>/dev/null)" || tf_cloud_conv_rc=$?

if (( tf_cloud_conv_rc != 0 )); then
  if is_truthy "${TF_VAR_enable_cloud_conv:-}" || is_truthy "${PIKA_CLOUD_CONV_ENABLED:-}"; then
    die "Terraform output 'enable_cloud_conv' is missing from $tf_dir state, but Cloud Conversations is enabled in env; run 'terraform apply' BEFORE deploying (RFC-010 §4.2.6)"
  fi
  tf_cloud_conv_enabled="false"
elif ! is_truthy "$tf_cloud_conv_enabled"; then
  if is_truthy "${TF_VAR_enable_cloud_conv:-}" || is_truthy "${PIKA_CLOUD_CONV_ENABLED:-}"; then
    die "Terraform output 'enable_cloud_conv' is '${tf_cloud_conv_enabled}' in $tf_dir state, but Cloud Conversations is enabled in env; run 'terraform apply' first (RFC-010 §4.2.6)"
  fi
fi

if is_truthy "$tf_cloud_conv_enabled"; then
  cloud_conv_enabled=1

  conv_worker_name="$("$tf_bin" -chdir="$tf_dir" output -raw conv_worker_name 2>/dev/null || true)"
  cloud_queue_name="$("$tf_bin" -chdir="$tf_dir" output -raw cloud_queue_name 2>/dev/null || true)"
  cloud_dlq_name="$("$tf_bin" -chdir="$tf_dir" output -raw cloud_dlq_name 2>/dev/null || true)"

  if [[ -z "$edge_worker_name" ]]; then
    die "missing required Terraform output 'worker_name' when enable_cloud_conv=true"
  fi
  if [[ -z "$conv_worker_name" || "$conv_worker_name" == "null" ]]; then
    die "missing required Terraform output 'conv_worker_name' when enable_cloud_conv=true (run 'terraform apply' first)"
  fi
  if [[ -z "$cloud_queue_name" || "$cloud_queue_name" == "null" ]]; then
    die "missing required Terraform output 'cloud_queue_name' when enable_cloud_conv=true (run 'terraform apply' first)"
  fi
  if [[ -z "$cloud_dlq_name" || "$cloud_dlq_name" == "null" ]]; then
    die "missing required Terraform output 'cloud_dlq_name' when enable_cloud_conv=true (run 'terraform apply' first)"
  fi

  if (( edge_only == 0 )); then
    [[ -d "$conv_worker_dir" ]] || die "Cloud Conversations worker directory not found: $conv_worker_dir"
    if (( dry_run == 1 )); then
      conv_tmp_file="$(mktemp "${TMPDIR:-/tmp}/pika-conv-wrangler-toml.XXXXXX")"
    else
      conv_tmp_file="$(mktemp "$conv_worker_dir/.wrangler.toml.tmp.XXXXXX")"
      chmod 644 "$conv_tmp_file"
    fi
    echo "deploy-edge: reading conv_wrangler_toml output via $tf_bin ($tf_dir)"
    if ! "$tf_bin" -chdir="$tf_dir" output -raw conv_wrangler_toml > "$conv_tmp_file"; then
      die "failed to read required Terraform output 'conv_wrangler_toml' from $tf_dir when enable_cloud_conv=true (run 'terraform apply' first)"
    fi
    if [[ ! -s "$conv_tmp_file" ]] || ! grep -q '^name = ' "$conv_tmp_file" || ! grep -q 'CONVERSATION_DO' "$conv_tmp_file" || ! grep -q 'PIKA_EDGE' "$conv_tmp_file"; then
      die "Terraform output 'conv_wrangler_toml' was empty or missing required ConversationDO/PIKA_EDGE bindings"
    fi
    if [[ -n "$(tail -c 1 "$conv_tmp_file")" ]]; then
      printf '\n' >> "$conv_tmp_file"
    fi

    # Resolve candidate PIKA_CONV_VERSION (<package.json version>-<short git SHA> unless overridden).
    expected_conv_version="$(derive_expected_conv_version "$conv_tmp_file")"

    # Resolve shared remote R2 state bucket (P1-13):
    # default to Terraform `r2_bucket_name` when enable_cloud_conv=true and not explicitly set.
    if [[ -z "$state_bucket" && -n "$tf_r2_bucket_name" ]]; then
      state_bucket="$tf_r2_bucket_name"
    fi

    # Check shared remote R2 rotation lock & read remote @earendil-works/pi-durable high-water mark
    # (effective floor = max(piDurableVersion, pendingVersion)) BEFORE deploying workers/pika-conv
    # (fail closed if remote state bucket is configured & unreadable!).
    remote_highwater_ver=""
    remote_highwater_detail=""
    if (( sync_only == 0 )) && [[ -n "$state_bucket" ]]; then
      if (( dry_run == 0 )) || [[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" && -n "${CLOUDFLARE_API_TOKEN:-}" ]]; then
        check_remote_rotation_lock "$state_bucket"
        read_remote_pi_durable_highwater "$state_bucket"
        remote_highwater_ver="$REMOTE_PI_DURABLE_HIGHWATER"
        remote_highwater_detail="$REMOTE_PI_DURABLE_HIGHWATER_SOURCE"
      fi
    fi

    # Forward-only @earendil-works/pi-durable downgrade guard (RFC-010 §4.2.1 & §5, P0-02, P1-13):
    # compute the maximum SemVer across explicit env override, local state, and shared remote R2
    # max(piDurableVersion, pendingVersion).
    local_pi_durable_ver="$(read_local_pi_durable_version)"
    recorded_ver_file="$cloud_conv_state_dir/deployed-pi-durable-version"
    env_live_ver="${PIKA_CONV_LIVE_PI_DURABLE_VERSION:-}"
    local_recorded_ver=""
    if [[ -f "$recorded_ver_file" ]]; then
      local_recorded_ver="$(tr -d '[:space:]' < "$recorded_ver_file" 2>/dev/null || true)"
    fi
    live_pi_durable_ver=""
    live_pi_durable_source=""
    if [[ -n "$env_live_ver" ]]; then
      live_pi_durable_ver="$env_live_ver"
      live_pi_durable_source="env:PIKA_CONV_LIVE_PI_DURABLE_VERSION"
    fi
    if [[ -n "$local_recorded_ver" ]]; then
      if [[ -z "$live_pi_durable_ver" || "$(compare_semver "$local_recorded_ver" "$live_pi_durable_ver")" == "1" ]]; then
        live_pi_durable_ver="$local_recorded_ver"
        live_pi_durable_source="local:${recorded_ver_file}"
      fi
    fi
    if [[ -n "$remote_highwater_ver" ]]; then
      if [[ -z "$live_pi_durable_ver" || "$(compare_semver "$remote_highwater_ver" "$live_pi_durable_ver")" == "1" ]]; then
        live_pi_durable_ver="$remote_highwater_ver"
        live_pi_durable_source="remote-r2:${state_bucket}/${r2_key_highwater} (${remote_highwater_detail})"
      fi
    fi
    if [[ -n "$local_pi_durable_ver" && -n "$live_pi_durable_ver" ]]; then
      ver_cmp="$(compare_semver "$local_pi_durable_ver" "$live_pi_durable_ver")"
      if [[ "$ver_cmp" == "-1" ]]; then
        if (( allow_conv_downgrade == 0 )); then
          die "refusing @earendil-works/pi-durable downgrade (${live_pi_durable_ver} [source=${live_pi_durable_source}] -> ${local_pi_durable_ver}): pi-durable storage/document versions are forward-only (COMPATIBILITY.md & RFC-010 §4.2.1). Use '--edge-only' to roll back pika-edge, or pass '--allow-conv-downgrade' ONLY if zero ConversationDO instances opened under ${live_pi_durable_ver}."
        fi
        echo "deploy-edge: WARNING: --allow-conv-downgrade enabled for @earendil-works/pi-durable (${live_pi_durable_ver} [source=${live_pi_durable_source}] -> ${local_pi_durable_ver}); permitted ONLY when zero ConversationDO instances opened under the newer version" >&2
      fi
    elif (( allow_conv_downgrade == 1 )); then
      echo "deploy-edge: WARNING: --allow-conv-downgrade enabled; permitted ONLY when zero ConversationDO instances opened under a newer @earendil-works/pi-durable version" >&2
    fi
  fi
fi

# If --state-bucket / PIKA_CLOUD_DEPLOY_STATE_BUCKET was explicitly passed even when enable_cloud_conv=false,
# still honor the shared remote rotation lock on non---edge-only deploys.
if (( cloud_conv_enabled == 0 && edge_only == 0 && sync_only == 0 && state_bucket_explicit == 1 )) && [[ -n "$state_bucket" ]]; then
  if (( dry_run == 0 )) || [[ -n "${CLOUDFLARE_ACCOUNT_ID:-}" && -n "${CLOUDFLARE_API_TOKEN:-}" ]]; then
    check_remote_rotation_lock "$state_bucket"
  fi
fi

# P0-05: Pre-flight mandatory Stage 1 gate requirements whenever enabling the Cloud writer
# (enable_cloud_conv=true AND PIKA_CLOUD_CONV_ACCEPT_NEW="true", non---edge-only, non---sync-only).
target_accept_new="$(read_toml_string_var "$tmp_file" "PIKA_CLOUD_CONV_ACCEPT_NEW")"
writer_enabled=0
resolved_live_url=""
if (( cloud_conv_enabled == 1 && edge_only == 0 )) && is_truthy "${target_accept_new:-false}"; then
  writer_enabled=1
  if (( sync_only == 0 )); then
    if (( skip_verify == 1 )); then
      die "refusing --skip-verify when PIKA_CLOUD_CONV_ACCEPT_NEW=true: live /api/health and signed GET /__internal/cloud-conv/auth-status Stage 1 capability verification are mandatory before enabling the Cloud Conversations writer (P0-05)"
    fi
    resolved_live_url="$(resolve_live_edge_url "$tmp_file" "$edge_worker_name" "$tf_custom_domain" "$tf_workers_dev")"
    if [[ -z "$resolved_live_url" ]]; then
      die "refusing to deploy PIKA_CLOUD_CONV_ACCEPT_NEW=true without a resolvable live verification URL (pass --verify-url, set PIKA_EDGE_URL or PIKA_CUSTOM_DOMAIN, or enable workers_dev with CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN)"
    fi
    if [[ -z "${PIKA_CLOUD_CONV_SECRET:-}" && -z "${PIKA_CLOUD_CONV_SECRET_NEXT:-}" ]]; then
      die "refusing to deploy PIKA_CLOUD_CONV_ACCEPT_NEW=true without PIKA_CLOUD_CONV_SECRET (or PIKA_CLOUD_CONV_SECRET_NEXT) required for mandatory signed GET /__internal/cloud-conv/auth-status Stage 1 capability and secret fingerprint verification"
    fi
  fi
fi

if (( dry_run == 1 )); then
  byte_count="$(wc -c < "$tmp_file" | tr -d '[:space:]')"
  echo "deploy-edge: [dry-run] verified wrangler_toml output ($byte_count bytes); would atomically write $wrangler_toml"
  if (( tail_enabled == 1 && edge_only == 0 )); then
    tail_byte_count="$(wc -c < "$tail_tmp_file" | tr -d '[:space:]')"
    echo "deploy-edge: [dry-run] verified tail_wrangler_toml output ($tail_byte_count bytes); would atomically write $tail_wrangler_toml"
  fi
  if (( cloud_conv_enabled == 1 && edge_only == 0 )); then
    conv_byte_count="$(wc -c < "$conv_tmp_file" | tr -d '[:space:]')"
    echo "deploy-edge: [dry-run] verified conv_wrangler_toml output ($conv_byte_count bytes, worker=$conv_worker_name, queue=$cloud_queue_name, dlq=$cloud_dlq_name); would atomically write $conv_wrangler_toml"
  elif (( edge_only == 1 )); then
    echo "deploy-edge: [dry-run] --edge-only set; leaving workers/pika-conv untouched"
  fi
  if (( sync_only == 0 )); then
    if (( skip_web_build == 0 )); then
      echo "deploy-edge: [dry-run] would run: pnpm --dir \"$repo_root\" run build:web"
    else
      echo "deploy-edge: [dry-run] skipping web UI build (--skip-web-build)"
    fi
    if (( edge_only == 1 )); then
      echo "deploy-edge: [dry-run] --edge-only rollback mode: would deploy ONLY $worker_dir"
    else
      if (( cloud_conv_enabled == 1 )); then
        if [[ -n "$state_bucket" ]]; then
          echo "deploy-edge: [dry-run] shared remote R2 state bucket: ${state_bucket} (${r2_key_rotation_lock}, ${r2_key_deploy_lock}, ${r2_key_highwater})"
        fi
        echo "deploy-edge: [dry-run] would probe Edge Worker '$edge_worker_name' existence via Cloudflare REST API (${cf_api_base}/accounts/<id>/workers/scripts/${edge_worker_name}) for conditional E0 bootstrap"
        if (( writer_enabled == 1 )); then
          echo "deploy-edge: [dry-run] PIKA_CLOUD_CONV_ACCEPT_NEW=true: would enforce independent Stage 1 pre-deploy gate at ${resolved_live_url} (stopping after no-write Stage 1 if not yet live) and candidate conv.workerVersion=${expected_conv_version} no-write re-verification before enabling writes"
        fi
      fi
      if (( tail_enabled == 1 )); then
        echo "deploy-edge: [dry-run] would run in $tail_worker_dir: $wrangler_bin deploy"
      fi
      if (( cloud_conv_enabled == 1 )); then
        echo "deploy-edge: [dry-run] would run in $conv_worker_dir: $wrangler_bin deploy --var PIKA_CONV_VERSION:${expected_conv_version}"
      fi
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
    if (( tail_enabled == 1 && edge_only == 0 )); then
      echo "deploy-edge: [dry-run] would sync PIKA_TAIL_INGEST_SECRET to workers/pika-edge and workers/pika-tail via $wrangler_bin secret put (from stdin)"
    else
      echo "deploy-edge: [dry-run] would sync PIKA_TAIL_INGEST_SECRET to workers/pika-edge via $wrangler_bin secret put (from stdin)"
    fi
  fi
  if (( sync_cloud_conv_secret == 1 )); then
    if (( cloud_conv_enabled == 1 && edge_only == 0 )); then
      echo "deploy-edge: [dry-run] would sync PIKA_CLOUD_CONV_SECRET and PIKA_CLOUD_CONV_SEND_KEY to workers/pika-edge and workers/pika-conv via $wrangler_bin secret put (from stdin)"
    else
      echo "deploy-edge: [dry-run] would sync PIKA_CLOUD_CONV_SECRET and PIKA_CLOUD_CONV_SEND_KEY to workers/pika-edge via $wrangler_bin secret put (from stdin)"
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

if (( tail_enabled == 1 && edge_only == 0 )); then
  mv -f "$tail_tmp_file" "$tail_wrangler_toml"
  tail_tmp_file=""
  echo "deploy-edge: synced $tail_wrangler_toml"
fi

if (( cloud_conv_enabled == 1 && edge_only == 0 )); then
  mv -f "$conv_tmp_file" "$conv_wrangler_toml"
  conv_tmp_file=""
  echo "deploy-edge: synced $conv_wrangler_toml"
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

if (( edge_only == 1 )); then
  if [[ -n "$state_bucket" ]]; then
    echo "deploy-edge: --edge-only rollback mode: skipping shared remote conv state guards in R2 bucket '${state_bucket}' (workers/pika-conv untouched)"
  fi
  echo "deploy-edge: --edge-only mode: deploying ONLY workers/pika-edge via $wrangler_bin (leaving workers/pika-conv untouched)"
  (
    cd "$worker_dir"
    "$wrangler_bin" deploy ${wrangler_args[@]+"${wrangler_args[@]}"}
  )
  sync_requested_secrets
  if (( skip_verify == 0 )); then
    live_url="$(resolve_live_edge_url "$wrangler_toml" "$edge_worker_name" "$tf_custom_domain" "$tf_workers_dev")"
    if [[ -n "$live_url" ]]; then
      verify_live_health "$live_url" "false"
    fi
  fi
  exit 0
fi

# Exact RFC-010 §4.2.6, Astra P0-01/P0-02, & Opus P1-6 Deployment DAG when enable_cloud_conv=true:
# 1. Probe Edge Worker existence strictly via Cloudflare Workers REST API (HTTP 404 + 10007/10090).
# 2. If missing, deploy no-write E0 bootstrap (without PIKA_CONV / tail_consumers, all PIKA_CLOUD_CONV_*=false)
#    and mark live_stage1_pre_verified=0.
#    If existing and target config has PIKA_CLOUD_CONV_ACCEPT_NEW=true, probe live /api/health +
#    signed GET /__internal/cloud-conv/auth-status FIRST (asserting edge.stage1Capable === true,
#    proto=1, and matching {edge, conv} secret fingerprints).
# 3. Acquire atomic R2 deploy lock (`_pika-ops/cloud-conv/deploy-lock.json` via If-None-Match: *).
# 4. Deploy pika-tail (if enabled).
# 5. Record pre-deploy `pendingVersion` intent in `_pika-ops/cloud-conv/pi-durable-highwater.json`
#    (If-None-Match / If-Match), deploy pika-conv with `--var PIKA_CONV_VERSION:<expected>`, and
#    confirm `piDurableVersion = max(version, pendingVersion)` + clear `pendingVersion` on success.
# 6. Deploy workers/pika-edge:
#    - If PIKA_CLOUD_CONV_ACCEPT_NEW=true AND live_stage1_pre_verified == 0 (e.g. live was v0.4.1
#      or fresh E0 bootstrap): deploy ONLY no-write Stage 1 baseline (ACCEPT_NEW="false"), sync
#      secrets, verify live /api/health + auth-status (incl. candidate conv.workerVersion), release
#      deploy lock, and STOP (exit non-zero) — NEVER self-satisfy Stage 1 in the same run!
#    - If PIKA_CLOUD_CONV_ACCEPT_NEW=true AND live_stage1_pre_verified == 1: NEVER reuse pre-deploy
#      probe across a new pika-conv deploy! Deploy temporary no-write Edge (ACCEPT_NEW="false"),
#      sync secrets, re-verify live /api/health + signed auth-status asserting
#      conv.workerVersion == expected_conv_version, proto == 1, edge.stage1Capable === true, and
#      matching {edge, conv} fingerprints, and ONLY THEN deploy final ACCEPT_NEW="true" Edge!
#    - Otherwise (ACCEPT_NEW="false"): deploy pika-edge, sync secrets, and verify.
did_e0_bootstrap=0
live_stage1_pre_verified=0
if (( cloud_conv_enabled == 1 )); then
  echo "deploy-edge: probing Edge Worker '${edge_worker_name}' via Cloudflare Workers REST API"
  if probe_cloudflare_worker_exists "${CLOUDFLARE_ACCOUNT_ID:-}" "$edge_worker_name"; then
    echo "deploy-edge: Edge Worker '${edge_worker_name}' already exists; skipping E0 bootstrap"
    if (( writer_enabled == 1 )); then
      echo "deploy-edge: probing live Stage 1 capability and auth-status at ${resolved_live_url} before enabling PIKA_CLOUD_CONV_ACCEPT_NEW=true"
      if probe_live_stage1_and_auth_status "$resolved_live_url"; then
        live_stage1_pre_verified=1
        echo "deploy-edge: live pre-deploy Stage 1 & auth-status probe passed (${PRE_STAGE1_PROBE_OK}); will still re-verify candidate conv.workerVersion=${expected_conv_version} under no-write Edge before enabling writes"
      else
        live_stage1_pre_verified=0
        echo "deploy-edge: live pre-deploy Stage 1 & auth-status probe did not pass (${PRE_STAGE1_PROBE_REASON}); deploying Stage 1 no-write baseline ONLY (will stop before enabling PIKA_CLOUD_CONV_ACCEPT_NEW=true)"
      fi
    fi
  else
    echo "deploy-edge: Edge Worker '${edge_worker_name}' not found (404 / 10007|10090); executing no-write E0 bootstrap"
    bootstrap_toml="$worker_dir/.wrangler.bootstrap.$$.toml"
    build_e0_bootstrap_toml "$wrangler_toml" "$bootstrap_toml"
    (
      cd "$worker_dir"
      "$wrangler_bin" deploy -c "$bootstrap_toml" ${wrangler_args[@]+"${wrangler_args[@]}"}
    )
    rm -f "$bootstrap_toml"
    bootstrap_toml=""
    did_e0_bootstrap=1
    if (( writer_enabled == 1 )); then
      live_stage1_pre_verified=0
      echo "deploy-edge: fresh E0 bootstrap completed; deploying Stage 1 no-write baseline ONLY (will stop before enabling PIKA_CLOUD_CONV_ACCEPT_NEW=true)"
    fi
  fi

  if [[ -n "$state_bucket" ]]; then
    acquire_remote_deploy_lock "$state_bucket" "${local_pi_durable_ver:-}" "${expected_conv_version:-}"
  fi
fi

if (( tail_enabled == 1 )); then
  echo "deploy-edge: deploying workers/pika-tail via $wrangler_bin"
  if (( did_e0_bootstrap == 1 || cloud_conv_enabled == 1 )); then
    (
      cd "$tail_worker_dir"
      "$wrangler_bin" deploy
    )
  else
    tail_log_tmp="$(mktemp "${TMPDIR:-/tmp}/pika-tail-deploy.XXXXXX")"
    if (
      cd "$tail_worker_dir"
      "$wrangler_bin" deploy
    ) >"$tail_log_tmp" 2>&1; then
      cat "$tail_log_tmp"
    else
      cat "$tail_log_tmp" >&2
      # First-time bootstrap when cloud_conv is disabled: break pika-tail <-> pika-edge cycle.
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
fi

if (( cloud_conv_enabled == 1 )); then
  deployed_pi_durable_ver="$(read_local_pi_durable_version)"
  if [[ -n "$deployed_pi_durable_ver" ]]; then
    if [[ -n "$state_bucket" ]]; then
      record_remote_pi_durable_pending_intent "$state_bucket" "$deployed_pi_durable_ver" "$conv_worker_name"
    fi
    update_local_pi_durable_highwater "$deployed_pi_durable_ver"
  fi

  echo "deploy-edge: deploying workers/pika-conv via $wrangler_bin (PIKA_CONV_VERSION=${expected_conv_version})"
  (
    cd "$conv_worker_dir"
    "$wrangler_bin" deploy --var "PIKA_CONV_VERSION:${expected_conv_version}"
  )

  if [[ -n "$deployed_pi_durable_ver" && -n "$state_bucket" ]]; then
    confirm_remote_pi_durable_highwater "$state_bucket" "$deployed_pi_durable_ver" "$conv_worker_name"
  fi
fi

if (( cloud_conv_enabled == 1 && writer_enabled == 1 && live_stage1_pre_verified == 0 )); then
  echo "deploy-edge: [Stage 1 Baseline] deploying no-write workers/pika-edge (PIKA_CLOUD_CONV_ACCEPT_NEW=\"false\")"
  nowrite_toml="$worker_dir/.wrangler.nowrite.$$.toml"
  build_nowrite_edge_toml "$wrangler_toml" "$nowrite_toml"
  (
    cd "$worker_dir"
    "$wrangler_bin" deploy -c "$nowrite_toml" ${wrangler_args[@]+"${wrangler_args[@]}"}
  )
  rm -f "$nowrite_toml"
  nowrite_toml=""

  echo "deploy-edge: [Stage 1 Baseline] syncing secrets (if requested) and verifying live /api/health + signed auth-status (conv.workerVersion=${expected_conv_version})"
  sync_requested_secrets
  verify_live_health "$resolved_live_url" "false"
  verify_cloud_conv_auth_status "$resolved_live_url" "1" "$expected_conv_version"

  if [[ -n "$state_bucket" ]]; then
    release_remote_deploy_lock "$state_bucket" 1
  fi
  die "Stage 1 no-write baseline deployed and verified (PIKA_CLOUD_CONV_ACCEPT_NEW=\"false\", conv.workerVersion=${expected_conv_version}), but live Edge did NOT report edge.stage1Capable === true prior to this run. Refusing to self-satisfy Stage 1 and enable PIKA_CLOUD_CONV_ACCEPT_NEW=\"true\" in the same run; verify/release Stage 1 first, then re-run deploy-edge.sh to enable PIKA_CLOUD_CONV_ACCEPT_NEW=\"true\"."
elif (( cloud_conv_enabled == 1 && writer_enabled == 1 && live_stage1_pre_verified == 1 )); then
  echo "deploy-edge: [Candidate Step A] deploying temporary no-write workers/pika-edge (PIKA_CLOUD_CONV_ACCEPT_NEW=\"false\") while verifying newly deployed candidate pika-conv (${expected_conv_version})"
  nowrite_toml="$worker_dir/.wrangler.nowrite.$$.toml"
  build_nowrite_edge_toml "$wrangler_toml" "$nowrite_toml"
  (
    cd "$worker_dir"
    "$wrangler_bin" deploy -c "$nowrite_toml" ${wrangler_args[@]+"${wrangler_args[@]}"}
  )
  rm -f "$nowrite_toml"
  nowrite_toml=""

  echo "deploy-edge: [Candidate Step B] syncing secrets (if requested) and re-verifying live /api/health + signed auth-status for candidate conv.workerVersion=${expected_conv_version} BEFORE enabling writes"
  sync_requested_secrets
  verify_live_health "$resolved_live_url" "false"
  verify_cloud_conv_auth_status "$resolved_live_url" "1" "$expected_conv_version"

  echo "deploy-edge: [Candidate Step C] candidate conv.workerVersion=${expected_conv_version}, proto=1, edge.stage1Capable=true, and {edge, conv} auth fingerprints verified; deploying final workers/pika-edge with PIKA_CLOUD_CONV_ACCEPT_NEW=\"true\""
  (
    cd "$worker_dir"
    "$wrangler_bin" deploy ${wrangler_args[@]+"${wrangler_args[@]}"}
  )

  verify_live_health "$resolved_live_url" "true"
  verify_cloud_conv_auth_status "$resolved_live_url" "1" "$expected_conv_version"
else
  echo "deploy-edge: deploying workers/pika-edge via $wrangler_bin"
  (
    cd "$worker_dir"
    "$wrangler_bin" deploy ${wrangler_args[@]+"${wrangler_args[@]}"}
  )

  sync_requested_secrets

  if (( skip_verify == 0 )); then
    live_url="$resolved_live_url"
    if [[ -z "$live_url" ]]; then
      live_url="$(resolve_live_edge_url "$wrangler_toml" "$edge_worker_name" "$tf_custom_domain" "$tf_workers_dev")"
    fi
    if [[ -n "$live_url" ]]; then
      accept_new_rendered="$(read_toml_string_var "$wrangler_toml" "PIKA_CLOUD_CONV_ACCEPT_NEW")"
      verify_live_health "$live_url" "${accept_new_rendered:-false}"
      if (( cloud_conv_enabled == 1 )); then
        verify_cloud_conv_auth_status "$live_url" "$writer_enabled" "${expected_conv_version:-}"
      fi
    fi
  fi
fi

if (( deploy_lock_held == 1 )) && [[ -n "$state_bucket" ]]; then
  release_remote_deploy_lock "$state_bucket" 1
fi
