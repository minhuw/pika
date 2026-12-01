#!/usr/bin/env bash
# Sync workers/pika-edge/wrangler.toml from Terraform state, build apps/web/dist,
# and deploy the Cloudflare Worker (workers/pika-edge).
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "$script_dir/.." && pwd)"

tf_dir="$repo_root/deploy/terraform"
worker_dir="$repo_root/workers/pika-edge"
wrangler_toml="$worker_dir/wrangler.toml"
web_dist_dir="$repo_root/apps/web/dist"

tf_bin="${TF_BIN:-}"
wrangler_bin="${WRANGLER_BIN:-wrangler}"
sync_only=0
skip_web_build=0
dry_run=0
wrangler_args=()

usage() {
  cat <<'EOF'
Usage: scripts/deploy-edge.sh [options] [-- <extra wrangler deploy args>]

Syncs workers/pika-edge/wrangler.toml from Terraform output (`wrangler_toml`),
builds apps/web/dist, and deploys workers/pika-edge with Wrangler.

Options:
  --tf-bin <bin>    Terraform/OpenTofu binary (default: $TF_BIN, else auto-detect terraform, then tofu)
  --tf-dir <dir>    Terraform configuration directory (default: deploy/terraform)
  --sync-only       Only write workers/pika-edge/wrangler.toml; skip web build and wrangler deploy
  --skip-web-build  Skip `pnpm run build:web` (expects apps/web/dist to already exist)
  --dry-run         Validate Terraform output and print planned actions without writing files or deploying
  -h, --help        Show this help text

Environment:
  TF_BIN                 Fallback Terraform/OpenTofu binary when --tf-bin is omitted
  WRANGLER_BIN           Wrangler binary name or path (default: wrangler)
  CLOUDFLARE_API_TOKEN   Cloudflare API token used by wrangler deploy
  CLOUDFLARE_ACCOUNT_ID  Cloudflare Account ID (optional if configured in wrangler/env)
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
      wrangler_args=("$@")
      break
      ;;
    *)
      echo "deploy-edge: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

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

if (( sync_only == 0 && dry_run == 0 )); then
  if (( skip_web_build == 0 )); then
    command -v pnpm >/dev/null 2>&1 || die "'pnpm' not found in PATH (install pnpm >= 10 or pass --skip-web-build)"
  fi
  command -v "$wrangler_bin" >/dev/null 2>&1 || die "'$wrangler_bin' not found in PATH (install Wrangler or set WRANGLER_BIN)"
  command -v worker-build >/dev/null 2>&1 || die "'worker-build' not found in PATH (install via 'cargo install worker-build')"
fi

tmp_file=""
cleanup() {
  if [[ -n "$tmp_file" && -f "$tmp_file" ]]; then
    rm -f "$tmp_file"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

print_auth_reminder() {
  cat <<'EOF'

deploy-edge: reminder — configure built-in password auth via Wrangler secrets
(never store passwords or hashes in Terraform state or commit them to git):
  cd workers/pika-edge && wrangler secret put PIKA_AUTH_PASSWORD_HASH
  # or fallback plaintext password:
  cd workers/pika-edge && wrangler secret put PIKA_AUTH_PASSWORD
EOF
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
  die "failed to read Terraform output 'wrangler_toml' from $tf_dir (run '$tf_bin -chdir=$tf_dir init -backend-config=backend.hcl && $tf_bin -chdir=$tf_dir apply' first)"
fi

if [[ ! -s "$tmp_file" ]] || ! grep -q '^name = ' "$tmp_file"; then
  die "Terraform output 'wrangler_toml' was empty or did not look like a valid wrangler.toml"
fi

# Ensure a trailing newline without altering valid output.
if [[ -n "$(tail -c 1 "$tmp_file")" ]]; then
  printf '\n' >> "$tmp_file"
fi

if (( dry_run == 1 )); then
  byte_count="$(wc -c < "$tmp_file" | tr -d '[:space:]')"
  echo "deploy-edge: [dry-run] verified wrangler_toml output ($byte_count bytes); would atomically write $wrangler_toml"
  if (( sync_only == 0 )); then
    if (( skip_web_build == 0 )); then
      echo "deploy-edge: [dry-run] would run: pnpm --dir \"$repo_root\" run build:web"
    else
      echo "deploy-edge: [dry-run] skipping web UI build (--skip-web-build)"
    fi
    if (( ${#wrangler_args[@]} > 0 )); then
      echo "deploy-edge: [dry-run] would run in $worker_dir: $wrangler_bin deploy ${wrangler_args[*]}"
    else
      echo "deploy-edge: [dry-run] would run in $worker_dir: $wrangler_bin deploy"
    fi
  else
    echo "deploy-edge: [dry-run] --sync-only set; would skip web build and wrangler deploy"
  fi
  print_auth_reminder
  exit 0
fi

mv -f "$tmp_file" "$wrangler_toml"
tmp_file=""
echo "deploy-edge: synced $wrangler_toml"

if (( sync_only == 1 )); then
  print_auth_reminder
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

echo "deploy-edge: deploying workers/pika-edge via $wrangler_bin"
(
  cd "$worker_dir"
  "$wrangler_bin" deploy ${wrangler_args[@]+"${wrangler_args[@]}"}
)

print_auth_reminder
