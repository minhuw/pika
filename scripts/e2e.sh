#!/usr/bin/env bash
# pika's real-stack end-to-end check: builds apps/web, crates/pika-server (bin `pika`),
# packages/pika-node, and apps/desktop; checks fail-closed startup without a password;
# serves the embedded UI under /pika; creates device and node credentials; runs e2e/driver.ts
# (real Pi + Subagents + Herder + inline_timing_v1 + Chrome viewer + 2-device Relay + RFC-002
# owner auth + encrypted pika-node agent.* RPC + pairing/auth); and runs apps/desktop Playwright
# E2E tests. Screenshots go to a temporary artifacts directory printed at the end.
#
# PIKA_CHROME selects the Chrome or Chromium binary; no browser is ever downloaded.
# PIKA_E2E_SKIP_BUILD=1 reuses installed dependencies and earlier builds.
# PIKA_E2E_SKIP_DESKTOP=1 skips building and running apps/desktop Playwright tests.
# PIKA_E2E_KEEP=1 keeps the temporary workspace and server data.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/pika-target}"

find_chrome() {
  local candidate
  for candidate in \
    "${PIKA_CHROME:-${PIKA_E2E_CHROME:-}}" \
    "${CHROME_PATH:-}" \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    "$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "$HOME"/.agent-browser/browsers/chrome-*/"Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
    "/usr/bin/google-chrome" "/usr/bin/google-chrome-stable" "/usr/bin/chromium" "/usr/bin/chromium-browser" \
    "/snap/bin/chromium" "/opt/google/chrome/chrome"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

if ! chrome="$(find_chrome)"; then
  echo "e2e: no Chrome or Chromium found; install one or set PIKA_CHROME to its binary (no browser is downloaded)" >&2
  exit 1
fi
if [[ -n "${PIKA_CHROME:-}" && "$chrome" != "$PIKA_CHROME" ]]; then
  echo "e2e: PIKA_CHROME=$PIKA_CHROME is not an executable file" >&2
  exit 1
fi

tmp="${TMPDIR:-/tmp}"
tmp="${tmp%/}"
work="$(mktemp -d "$tmp/pika-e2e.XXXXXX")"
artifacts="$(mktemp -d "$tmp/pika-e2e-artifacts.XXXXXX")"
mkdir -p "$work/tmp"
pidfile="$work/server.pid"
: >"$pidfile"
# The relay check's pi processes, one pid per line; pi renames its process, so only the pids find them.
pi_pids="$work/pi.pids"
: >"$pi_pids"
step_pid=""
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  local pid
  # Read apart: the pidfile has no trailing newline, so `cat` of both would join two pids into one.
  for pid in $step_pid $(cat "$pidfile" 2>/dev/null) $(cat "$pi_pids" 2>/dev/null); do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      # A server the driver restarted is not this shell's child, so `wait` returns at once.
      for _ in $(seq 1 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.05; done
    fi
  done
  # Chrome processes the driver could not close run with a profile inside $work.
  pkill -f -- "--user-data-dir=$work/" 2>/dev/null || true
  if [[ $status -ne 0 && -s "$work/server.log" ]]; then
    echo "e2e: last server log lines:" >&2
    tail -n 30 "$work/server.log" >&2 || true
  fi
  if [[ "${PIKA_E2E_KEEP:-}" == 1 ]]; then
    echo "e2e: kept $work" >&2
  else
    rm -rf "$work"
  fi
  if [[ $status -eq 0 ]]; then
    echo "e2e: passed; screenshots in $artifacts"
  else
    echo "e2e: failed; screenshots so far in $artifacts" >&2
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Runs a step in the background and waits for it, so a signal interrupts the wait and the trap stops the step.
step() {
  "$@" &
  step_pid=$!
  wait "$step_pid"
  step_pid=""
}

ensure_npm() {
  local dir="$1"
  if [[ -d "$dir/node_modules" && "${PIKA_E2E_FORCE_INSTALL:-}" != 1 ]]; then
    return 0
  fi
  step npm ci --prefix "$dir" --no-audit --no-fund
}

if [[ "$(uname -s)" == "Darwin" ]]; then
  host_electron_cache="${electron_config_cache:-$HOME/Library/Caches/electron}"
else
  host_electron_cache="${electron_config_cache:-${XDG_CACHE_HOME:-$HOME/.cache}/electron}"
fi

if [[ "${PIKA_E2E_SKIP_BUILD:-}" != 1 ]]; then
  echo "e2e: ensuring dependencies"
  ensure_npm "$repo"
  ensure_npm "$repo/apps/web"
  ensure_npm "$repo/e2e"
  echo "e2e: building the web UI"
  step npm run build --prefix "$repo/apps/web"
  echo "e2e: building the release binary"
  # The commit the binary reports when built from a git checkout; the browser checks verify it if set.
  pika_rev="$(git -C "$repo" rev-parse HEAD 2>/dev/null || true)"
  if [[ -n "$pika_rev" ]]; then
    export PIKA_REVISION="$pika_rev"
  fi
  step cargo build --release --locked --manifest-path "$repo/Cargo.toml" --bin pika
  if [[ -d "$repo/packages/pika-node" ]]; then
    echo "e2e: preparing pika-node"
    ensure_npm "$repo/packages/pika-node"
    step node --experimental-strip-types --no-warnings=ExperimentalWarning "$repo/packages/pika-node/scripts/preflight.ts"
    node_exec="$(node -p 'process.execPath')"
    printf '%s\n' "$node_exec" >"$repo/packages/pika-node/.node-path.tmp"
    mv -f "$repo/packages/pika-node/.node-path.tmp" "$repo/packages/pika-node/.node-path"
  fi
  if [[ "${PIKA_E2E_SKIP_DESKTOP:-}" != 1 && -d "$repo/apps/desktop" ]]; then
    echo "e2e: building apps/desktop"
    if [[ ! -d "$repo/apps/desktop/node_modules" || "${PIKA_E2E_FORCE_INSTALL:-}" == 1 ]]; then
      step env electron_config_cache="$host_electron_cache" npm ci --prefix "$repo/apps/desktop" --no-audit --no-fund
    fi
    if [[ -f "$repo/apps/desktop/node_modules/electron/install.js" && ! -d "$repo/apps/desktop/node_modules/electron/dist" ]]; then
      step env electron_config_cache="$host_electron_cache" node "$repo/apps/desktop/node_modules/electron/install.js"
    fi
    step npm run build --prefix "$repo/apps/desktop"
  fi
fi

echo "e2e: type-checking e2e and e2e/perf"
step "$repo/node_modules/.bin/tsc" -p "$repo/e2e/tsconfig.json"
step "$repo/node_modules/.bin/tsc" -p "$repo/e2e/perf/tsconfig.json"

pika="$CARGO_TARGET_DIR/release/pika"
[[ -x "$pika" ]] || { echo "e2e: missing binary $pika" >&2; exit 1; }

# Without a password and without PIKA_AUTH the server refuses to start, with status 2.
env -u PIKA_PASSWORD -u PIKA_PASSWORD_FILE -u PIKA_AUTH PIKA_DATA_DIR="$work/fail-closed" \
  "$pika" serve --bind 127.0.0.1:0 >"$work/fail-closed.log" 2>&1 &
step_pid=$!
for _ in $(seq 1 200); do kill -0 "$step_pid" 2>/dev/null || break; sleep 0.05; done
if kill -0 "$step_pid" 2>/dev/null; then
  echo "e2e: the server started without a password" >&2
  exit 1
fi
status=0
wait "$step_pid" || status=$?
step_pid=""
if [[ $status -ne 2 ]] || ! grep -qF "pika: no password configured. Run 'pika password set'" "$work/fail-closed.log"; then
  echo "e2e: without a password the server exited with status $status instead of 2 and the no-password message:" >&2
  cat "$work/fail-closed.log" >&2
  exit 1
fi
echo "e2e: without a password the server refuses to start (status 2)"

port="$(node -e 'const s = require("net").createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });')"
base_path="/pika"
url="http://127.0.0.1:$port$base_path"
pika_pw="e2e-$(node -e 'console.log(require("crypto").randomBytes(9).toString("hex"))')"
export PIKA_PASSWORD="$pika_pw"
# Test-only relay timings (docs/specs/RELAY.md): undelivered messages expire after 6 s instead of 300,
# and the server pings and re-checks tokens every 2 s instead of 20.
export PIKA_RELAY_TTL_SECS=6 PIKA_RELAY_HEARTBEAT_SECS=2
export PIKA_NODES=on PIKA_RELAY=on
# Offline and deterministic: costs stay as recorded, without fetching the models.dev price catalog or live LLM APIs.
export PIKA_PRICES=off PI_OFFLINE=1
data="$work/data"

PIKA_DATA_DIR="$data" "$pika" serve --bind "127.0.0.1:$port" --base-path "$base_path" --nodes --relay >>"$work/server.log" 2>&1 &
echo $! >"$pidfile"
for _ in $(seq 1 200); do
  curl -fsS "$url/api/health" >/dev/null 2>&1 && break
  if ! kill -0 "$(cat "$pidfile")" 2>/dev/null; then
    echo "e2e: the server exited" >&2
    exit 1
  fi
  sleep 0.05
done
curl -fsS "$url/api/health" >/dev/null

# The release binary must embed the UI, not the placeholder page, and point it at the base path.
index="$(curl -fsS "$url/")"
if grep -q "does not include the web UI" <<<"$index"; then
  echo "e2e: the release binary serves the placeholder page instead of the embedded UI" >&2
  exit 1
fi
grep -q '<meta name="pika-base" content="/pika">' <<<"$index" || { echo "e2e: index.html lacks the pika-base meta tag" >&2; exit 1; }
script="$(grep -o 'src="[^"]*assets/[^"]*\.js"' <<<"$index" | head -n 1 | sed 's/^src="//; s/"$//')"
[[ -n "$script" ]] || { echo "e2e: index.html references no bundled script" >&2; exit 1; }
curl -fsS "$url/$script" -o /dev/null || { echo "e2e: the embedded script $script is not served" >&2; exit 1; }
echo "e2e: serving the embedded UI at $url"

token_laptop="" token_desktop="" token_workstation="" token_notebook=""
id_laptop="" id_desktop="" id_workstation="" id_notebook=""
node_id="" node_cred=""

create_device() {
  local token said id
  token="$(PIKA_DATA_DIR="$data" "$pika" token create "$2" 2>"$work/token-create.err")"
  said="$(cat "$work/token-create.err")"
  id="$(sed -n 's/^created device \([0-9a-f-]\{36\}\) (\(.*\))$/\1/p' <<<"$said")"
  if [[ -z "$id" || "$said" != "created device $id ($2)" ]]; then
    echo "e2e: token create $2 said \"$said\" instead of 'created device <uuid> ($2)'" >&2
    exit 1
  fi
  [[ "$token" =~ ^pika_[0-9a-f]{64}$ ]] || { echo "e2e: token create $2 printed no token" >&2; exit 1; }
  printf -v "token_$1" '%s' "$token"
  printf -v "id_$1" '%s' "$id"
}
create_device laptop laptop
create_device desktop desktop
create_device workstation workstation
create_device notebook "Bo's notebook"
PIKA_DATA_DIR="$data" "$pika" token list | awk -F'\t' -v id="$id_notebook" '$1 == id && $2 == "Bo'\''s notebook" && $4 == "cli" { found = 1 } END { exit !found }' \
  || { echo "e2e: token list does not show Bo's notebook by its id" >&2; PIKA_DATA_DIR="$data" "$pika" token list >&2; exit 1; }

create_node() {
  local cred said id
  cred="$(PIKA_DATA_DIR="$data" "$pika" node create "$1" 2>"$work/node-create.err")"
  said="$(cat "$work/node-create.err")"
  id="$(sed -n 's/^created node \([0-9a-f-]\{36\}\) (\(.*\))$/\1/p' <<<"$said")"
  if [[ -z "$id" || "$said" != "created node $id ($1)" ]]; then
    echo "e2e: node create $1 said \"$said\" instead of 'created node <uuid> ($1)'" >&2
    exit 1
  fi
  [[ "$cred" =~ ^pkn_[A-Za-z0-9_-]{43}$ ]] || { echo "e2e: node create $1 printed no credential" >&2; exit 1; }
  node_id="$id"
  node_cred="$cred"
}
create_node "e2e-node"
PIKA_DATA_DIR="$data" "$pika" node list | awk -F'\t' -v id="$node_id" '$1 == id && $2 == "e2e-node" { found = 1 } END { exit !found }' \
  || { echo "e2e: node list does not show e2e-node by its id" >&2; PIKA_DATA_DIR="$data" "$pika" node list >&2; exit 1; }

node_bin="${PIKA_E2E_NODE_BIN:-}"
if [[ -z "$node_bin" && -x "$repo/packages/pika-node/bin/pika-node" ]]; then
  node_bin="$repo/packages/pika-node/bin/pika-node"
fi

# The driver runs with its own HOME so pi, git, and Chrome never read the user's configuration.
mkdir -p "$work/home"
step env \
  HOME="$work/home" \
  electron_config_cache="$host_electron_cache" \
  GIT_CONFIG_NOSYSTEM=1 \
  GIT_AUTHOR_NAME="pika e2e" GIT_AUTHOR_EMAIL="e2e@pika.invalid" GIT_COMMITTER_NAME="pika e2e" GIT_COMMITTER_EMAIL="e2e@pika.invalid" \
  PI_OFFLINE=1 PIKA_PRICES=off \
  PIKA_E2E_WORK="$work" PIKA_E2E_TMP="$work/tmp" PIKA_E2E_BIN="$pika" PIKA_E2E_DATA="$data" \
  PIKA_E2E_PORT="$port" PIKA_E2E_BASE_PATH="$base_path" PIKA_E2E_SERVER_URL="$url" \
  PIKA_E2E_PIDFILE="$pidfile" PIKA_E2E_SERVER_LOG="$work/server.log" \
  PIKA_E2E_TOKEN_LAPTOP="$token_laptop" PIKA_E2E_TOKEN_DESKTOP="$token_desktop" \
  PIKA_E2E_TOKEN_WORKSTATION="$token_workstation" PIKA_E2E_TOKEN_NOTEBOOK="$token_notebook" PIKA_E2E_PI_PIDS="$pi_pids" \
  PIKA_E2E_ID_LAPTOP="$id_laptop" PIKA_E2E_ID_DESKTOP="$id_desktop" \
  PIKA_E2E_ID_WORKSTATION="$id_workstation" PIKA_E2E_ID_NOTEBOOK="$id_notebook" \
  PIKA_E2E_NODE_BIN="$node_bin" PIKA_E2E_NODE_CREDENTIAL="$node_cred" PIKA_E2E_NODE_ID="$node_id" \
  PIKA_E2E_CHROME="$chrome" PIKA_E2E_ARTIFACTS="$artifacts" \
  node --experimental-strip-types --no-warnings=ExperimentalWarning "$repo/e2e/driver.ts" "$@"

if [[ "${PIKA_E2E_SKIP_DESKTOP:-}" != 1 && -d "$repo/apps/desktop" ]]; then
  echo "e2e: running apps/desktop Playwright E2E suite"
  step env \
    electron_config_cache="$host_electron_cache" \
    PIKA_BIN="$pika" \
    PIKA_E2E_BIN="$pika" \
    PIKA_PRICES=off \
    npm run test:e2e --prefix "$repo/apps/desktop"
fi
