#!/usr/bin/env bash
# pika's performance check: builds the release pika binary, typechecks e2e/perf/,
# mints 5 device tokens, starts pika serve on a free localhost port, and drives the opaque-box
# TypeScript benchmark (e2e/perf/main.ts) to ingest one year of data via HTTP,
# verify corpus shape via HTTP, and measure warm keep-alive HTTP/1.1 p95 latency.
#
# PIKA_PERF_SCALE (such as 0.05) makes a smaller dataset of the same shape for trying the script.
# PIKA_PERF_SKIP_BUILD=1 reuses an earlier release build of pika.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/.." && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/pika-target}"

scale=()
if [[ -n "${PIKA_PERF_SCALE:-}" ]]; then
  scale=(--scale "$PIKA_PERF_SCALE")
fi

work="$(mktemp -d "${TMPDIR:-/tmp}/pika-perf.XXXXXX")"
step_pid=""
server_pid=""
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  local pid
  for pid in $step_pid $server_pid; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      for _ in $(seq 1 100); do kill -0 "$pid" 2>/dev/null || break; sleep 0.05; done
    fi
  done
  if [[ $status -ne 0 && -s "$work/server.log" ]]; then
    echo "perf: last server log lines:" >&2
    tail -n 30 "$work/server.log" >&2 || true
  fi
  rm -rf "$work"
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

# The full dataset takes about 12-14 GiB on disk.
if [[ -z "${PIKA_PERF_SCALE:-}" ]]; then
  free_kib="$(df -Pk "$work" | awk 'NR == 2 { print $4 }')"
  if (( free_kib < 14 * 1024 * 1024 )); then
    echo "perf: $work has $((free_kib / 1024 / 1024)) GiB free; the dataset needs about 14 GiB" >&2
    exit 1
  fi
fi

if [[ "${PIKA_PERF_SKIP_BUILD:-}" != 1 ]]; then
  echo "perf: building release binary"
  step cargo build --release --locked --manifest-path "$repo/Cargo.toml" --bin pika
fi
pika="$CARGO_TARGET_DIR/release/pika"
[[ -x "$pika" ]] || { echo "perf: missing binary $pika" >&2; exit 1; }

echo "perf: type-checking e2e/perf"
step pnpm --dir "$repo" --filter @pika/e2e exec tsc --noEmit -p perf/tsconfig.json

mkdir -p "$work/data"
token_laptop="$("$pika" --data-dir "$work/data" node create laptop 2>/dev/null)"
"$pika" --data-dir "$work/data" node read-access laptop on 2>/dev/null
token_desktop="$("$pika" --data-dir "$work/data" node create desktop 2>/dev/null)"
token_workstation="$("$pika" --data-dir "$work/data" node create workstation 2>/dev/null)"
token_homelab="$("$pika" --data-dir "$work/data" node create homelab 2>/dev/null)"
token_travel="$("$pika" --data-dir "$work/data" node create travel 2>/dev/null)"

node -e '
const fs = require("fs");
const [out, laptop, desktop, workstation, homelab, travel] = process.argv.slice(1);
fs.writeFileSync(out, JSON.stringify({ laptop, desktop, workstation, homelab, travel }));
' "$work/tokens.json" "$token_laptop" "$token_desktop" "$token_workstation" "$token_homelab" "$token_travel"

# The benchmark reads and ingests via localhost without interactive browser cookies.
PIKA_AUTH=none PIKA_PRICES=off "$pika" serve --data-dir "$work/data" --bind 127.0.0.1:0 >"$work/server.log" 2>&1 &
server_pid=$!
addr=""
for _ in $(seq 1 600); do
  addr="$(sed -n 's|.*listening on http://\([0-9.]*:[0-9]*\).*|\1|p' "$work/server.log" | head -n 1)"
  [[ -n "$addr" ]] && break
  if ! kill -0 "$server_pid" 2>/dev/null; then
    cat "$work/server.log" >&2
    echo "perf: the server exited" >&2
    exit 1
  fi
  sleep 0.1
done
if [[ -z "$addr" ]]; then
  cat "$work/server.log" >&2
  echo "perf: the server did not start" >&2
  exit 1
fi
url="http://$addr"
curl -fsS "$url/api/health" >/dev/null
echo "perf: serving on $url"

step node \
  "$repo/e2e/perf/main.ts" all \
  --url "$url" \
  --data-dir "$work/data" \
  --pid "$server_pid" \
  --tokens-file "$work/tokens.json" \
  --plan "$work/plan.json" \
  --stats "$work/load.json" \
  --shape "$work/shape.json" \
  ${scale[@]+"${scale[@]}"} \
  "$@"
