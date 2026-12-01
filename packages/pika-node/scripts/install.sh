#!/bin/sh
# Installs this checkout for the current user via pnpm (node-pty builds from source where no prebuild exists),
# runs a native preflight (node-pty spawns /bin/sh -c 'exit 0' in a PTY), then records node's real path in .node-path.
# Usage: scripts/install.sh [--omit-dev]
set -eu
dir=$(cd "$(dirname "$0")/.." && pwd)
repo=$(cd "$dir/../.." && pwd)
case "$(uname -s)" in
    Linux|Darwin) ;;
    *) echo "pika-node: unsupported platform $(uname -s) (Linux and macOS only)" >&2; exit 1 ;;
esac
command -v node >/dev/null || { echo "pika-node: node is not in PATH (run this from a login shell)" >&2; exit 1; }
command -v pnpm >/dev/null || { echo "pika-node: pnpm is not in PATH" >&2; exit 1; }
node=$(node -p 'process.execPath')
"$node" -e 'const [a, b] = process.versions.node.split(".").map(Number); if (a < 22 || (a === 22 && b < 19)) { console.error(`pika-node: node ${process.versions.node} is too old; need >= 22.19`); process.exit(1); }'
cd "$repo"
if [ "${1:-}" = "--omit-dev" ]; then
    pnpm --filter @pika/node... install --frozen-lockfile --prod
else
    pnpm --filter @pika/node... install --frozen-lockfile
fi
"$node" "$dir/scripts/preflight.ts"
printf '%s\n' "$node" > "$dir/.node-path.tmp"
mv -f "$dir/.node-path.tmp" "$dir/.node-path"
echo "pika-node installed in $dir with node $node ($("$node" --version)); run $dir/bin/pika-node start"
