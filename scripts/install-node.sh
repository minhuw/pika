#!/usr/bin/env bash
# Standalone zero-root installer for `pika-node` (Linux x64/arm64 & macOS arm64).
#
# Usage:
#   curl -fsSL https://github.com/minhuw/pika/releases/download/node-stable/install.sh | bash
#   curl -fsSL https://github.com/minhuw/pika/releases/download/node-stable/install.sh | bash -s -- --url https://pika.example
#
# Guarantees:
# - Zero root required; installs strictly under `$PIKA_NODE_HOME` (default `~/.pika-node`) and `$HOME/.local/bin`.
# - Automatically downloads a private Node.js >= 22.19.0 runtime (verified via official SHASUMS256.txt)
#   into `$PIKA_NODE_HOME/runtime/node` whenever the system lacks Node >= 22.19 with `node:sqlite`.
# - Verifies the signed `pika-node-manifest.json` using the embedded Ed25519 publisher key, enforces
#   monotonic `buildNumber`, verifies exact artifact size + SHA-256, checks archive path safety, and
#   probes `--build-info` before atomically flipping `$PIKA_NODE_HOME/runtime/current`.
set -euo pipefail

DEFAULT_RELEASE_REPO="minhuw/pika"
DEFAULT_RELEASE_URL="https://github.com/${DEFAULT_RELEASE_REPO}/releases/download/node-stable/pika-node-manifest.json"
DEFAULT_NODE_VERSION="22.19.0"
DEFAULT_NODE_DIST_BASE_URL="https://nodejs.org/dist"
EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM="-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA9fQP0QchfpVIlRjKwYF4Z8he19dAJj1nVksrVkaO6Ag=
-----END PUBLIC KEY-----"

PIKA_HOME="${PIKA_NODE_HOME:-$HOME/.pika-node}"
BIN_DIR="${PIKA_NODE_BIN_DIR:-$HOME/.local/bin}"
RELEASE_URL="${PIKA_NODE_RELEASE_URL:-$DEFAULT_RELEASE_URL}"
NODE_VERSION="${PIKA_NODE_BOOTSTRAP_VERSION:-$DEFAULT_NODE_VERSION}"
NODE_DIST_BASE_URL="${PIKA_NODE_DIST_BASE_URL:-$DEFAULT_NODE_DIST_BASE_URL}"
PUBLISHER_KEY="${PIKA_NODE_PUBLISHER_KEY:-$EMBEDDED_PUBLISHER_PUBLIC_KEY_PEM}"
JOIN_URL=""
AUTO_UPGRADE_ARG=""
SKIP_SERVICE=0
FORCE_PRIVATE_NODE=0

usage() {
  cat <<'EOF'
Usage: install-node.sh [options]

Options:
  --home <dir>              Target PIKA_NODE_HOME (default: ~/.pika-node)
  --bin-dir <dir>           Install directory for pika-node wrapper (default: ~/.local/bin)
  --url <pika-url>          Optional Pika hub URL to run `pika-node join <url>` after install
  --auto-upgrade <on|off>   Configure idle auto-upgrade (default: on for fresh installs)
  --release-url <url>       Override release manifest URL (default: node-stable on GitHub)
  --node-version <ver>      Private Node.js fallback version if system Node < 22.19 (default: 22.19.0)
  --node-dist-base-url <u>  Override Node.js dist base URL (default: https://nodejs.org/dist)
  --publisher-key <pem>     Override Ed25519 publisher public key PEM (testing only)
  --force-private-node      Always bootstrap private Node runtime even if system Node >= 22.19
  --skip-service            Skip `pika-node service install` after `--url` enrollment
  -h, --help                Show this help text
EOF
}

log() {
  printf '[pika-node-install] %s\n' "$*" >&2
}

die() {
  printf '[pika-node-install] error: %s\n' "$*" >&2
  exit 1
}

while (( $# > 0 )); do
  case "$1" in
    --home)
      [[ $# -ge 2 ]] || die "missing value for --home"
      PIKA_HOME="$2"
      shift 2
      ;;
    --bin-dir)
      [[ $# -ge 2 ]] || die "missing value for --bin-dir"
      BIN_DIR="$2"
      shift 2
      ;;
    --url)
      [[ $# -ge 2 ]] || die "missing value for --url"
      JOIN_URL="$2"
      shift 2
      ;;
    --auto-upgrade)
      [[ $# -ge 2 ]] || die "missing value for --auto-upgrade"
      case "$2" in
        on|off) AUTO_UPGRADE_ARG="$2" ;;
        *) die "--auto-upgrade must be 'on' or 'off'" ;;
      esac
      shift 2
      ;;
    --release-url)
      [[ $# -ge 2 ]] || die "missing value for --release-url"
      RELEASE_URL="$2"
      shift 2
      ;;
    --node-version)
      [[ $# -ge 2 ]] || die "missing value for --node-version"
      NODE_VERSION="$2"
      shift 2
      ;;
    --node-dist-base-url)
      [[ $# -ge 2 ]] || die "missing value for --node-dist-base-url"
      NODE_DIST_BASE_URL="$2"
      shift 2
      ;;
    --publisher-key)
      [[ $# -ge 2 ]] || die "missing value for --publisher-key"
      PUBLISHER_KEY="$2"
      shift 2
      ;;
    --force-private-node)
      FORCE_PRIVATE_NODE=1
      shift
      ;;
    --skip-service)
      SKIP_SERVICE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown argument: $1"
      ;;
  esac
done

detect_platform() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Linux)
      case "$arch" in
        x86_64|amd64) echo "linux-x64" ;;
        aarch64|arm64) echo "linux-arm64" ;;
        *) die "unsupported Linux architecture: $arch (supported: x86_64, arm64)" ;;
      esac
      ;;
    Darwin)
      case "$arch" in
        arm64) echo "darwin-arm64" ;;
        *) die "unsupported macOS architecture: $arch (supported: arm64)" ;;
      esac
      ;;
    *)
      die "unsupported OS: $os (supported: Linux, macOS)"
      ;;
  esac
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command '$1' not found in PATH"
}

download_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto '=https,http' --retry 3 --retry-delay 1 -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    die "neither curl nor wget is installed"
  fi
}

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    die "no SHA-256 tool found (need sha256sum, shasum, or openssl)"
  fi
}

node_meets_requirements() {
  local bin="$1"
  [[ -x "$bin" ]] || return 1
  "$bin" --no-warnings=ExperimentalWarning -e '
    const [maj, min] = process.versions.node.split(".").map(Number);
    if (!(maj > 22 || (maj === 22 && min >= 19))) process.exit(1);
    await import("node:sqlite");
  ' >/dev/null 2>&1
}

ensure_node_binary() {
  local platform="$1"
  local private_link="$PIKA_HOME/runtime/node"
  local private_bin="$private_link/bin/node"

  if (( FORCE_PRIVATE_NODE == 0 )); then
    if node_meets_requirements "$private_bin"; then
      printf '%s\n' "$private_bin"
      return 0
    fi
    if command -v node >/dev/null 2>&1; then
      local sys_node
      sys_node="$(command -v node)"
      if node_meets_requirements "$sys_node"; then
        printf '%s\n' "$sys_node"
        return 0
      fi
      log "system node ($("$sys_node" -v 2>/dev/null || echo unknown)) is older than v22.19.0 or lacks node:sqlite; bootstrapping private Node.js v${NODE_VERSION}"
    else
      log "node not found in PATH; bootstrapping private Node.js v${NODE_VERSION}"
    fi
  else
    log "bootstrapping private Node.js v${NODE_VERSION} (--force-private-node)"
  fi

  local base="${NODE_DIST_BASE_URL%/}/v${NODE_VERSION}"
  local archive_name="node-v${NODE_VERSION}-${platform}.tar.gz"
  local tmp_node
  tmp_node="$(mktemp -d)"
  trap 'rm -rf "$tmp_node"' RETURN

  log "downloading ${base}/SHASUMS256.txt"
  download_file "${base}/SHASUMS256.txt" "$tmp_node/SHASUMS256.txt"
  local expected_sha
  expected_sha="$(awk -v f="$archive_name" '$2 == f || $2 == ("*" f) { print tolower($1); exit }' "$tmp_node/SHASUMS256.txt")"
  [[ "$expected_sha" =~ ^[0-9a-f]{64}$ ]] || die "failed to locate SHA-256 entry for ${archive_name} in SHASUMS256.txt"

  log "downloading ${base}/${archive_name}"
  download_file "${base}/${archive_name}" "$tmp_node/${archive_name}"
  local actual_sha
  actual_sha="$(sha256_file "$tmp_node/${archive_name}")"
  if [[ "$actual_sha" != "$expected_sha" ]]; then
    die "Node.js tarball SHA-256 mismatch (expected ${expected_sha}, got ${actual_sha})"
  fi

  local target_dir="$PIKA_HOME/runtime/node-v${NODE_VERSION}"
  local stage_dir="$PIKA_HOME/runtime/.node-v${NODE_VERSION}.tmp.$$"
  mkdir -p "$PIKA_HOME/runtime"
  chmod 700 "$PIKA_HOME" "$PIKA_HOME/runtime" 2>/dev/null || true
  rm -rf "$stage_dir"
  mkdir -p "$stage_dir"
  tar -xzf "$tmp_node/${archive_name}" -C "$stage_dir" --strip-components=1

  node_meets_requirements "$stage_dir/bin/node" || die "downloaded private Node.js binary failed verification"

  rm -rf "$target_dir"
  mv "$stage_dir" "$target_dir"
  local tmp_link="$PIKA_HOME/runtime/.node-link.$$"
  ln -s "$target_dir" "$tmp_link"
  mv -fT "$tmp_link" "$private_link" 2>/dev/null || {
    rm -f "$private_link"
    mv "$tmp_link" "$private_link"
  }
  log "installed private Node.js v${NODE_VERSION} at ${private_bin}"
  printf '%s\n' "$private_bin"
}

require_cmd tar
PLATFORM="$(detect_platform)"
mkdir -p "$PIKA_HOME" "$PIKA_HOME/runtime/releases" "$PIKA_HOME/run" "$BIN_DIR"
chmod 700 "$PIKA_HOME" "$PIKA_HOME/runtime" "$PIKA_HOME/runtime/releases" "$PIKA_HOME/run" 2>/dev/null || true

NODE_BIN="$(ensure_node_binary "$PLATFORM")"
log "using Node.js $("$NODE_BIN" -v) at ${NODE_BIN} for platform ${PLATFORM}"

# Run cryptographic manifest verification, artifact download/checksum, safe unpack, build probe,
# atomic symlink activation, and config.json update using the verified Node >= 22.19 binary.
INSTALL_SUMMARY="$(
  PIKA_INSTALL_HOME="$PIKA_HOME" \
  PIKA_INSTALL_PLATFORM="$PLATFORM" \
  PIKA_INSTALL_RELEASE_URL="$RELEASE_URL" \
  PIKA_INSTALL_PUBLISHER_KEY="$PUBLISHER_KEY" \
  PIKA_INSTALL_AUTO_UPGRADE="$AUTO_UPGRADE_ARG" \
  PIKA_INSTALL_NODE_BIN="$NODE_BIN" \
  "$NODE_BIN" --no-warnings=ExperimentalWarning --input-type=module <<'NODE_SCRIPT'
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = process.env.PIKA_INSTALL_HOME;
const platform = process.env.PIKA_INSTALL_PLATFORM;
const releaseUrl = process.env.PIKA_INSTALL_RELEASE_URL;
const publisherKeyPem = process.env.PIKA_INSTALL_PUBLISHER_KEY;
const autoUpgradeArg = process.env.PIKA_INSTALL_AUTO_UPGRADE || "";
const nodeBin = process.env.PIKA_INSTALL_NODE_BIN;

const isLoopback = (h) => h === "127.0.0.1" || h === "localhost" || h === "[::1]" || h === "::1";
function assertSafeUrl(raw, label) {
  let u;
  try { u = new URL(raw); } catch { throw new Error(`invalid ${label}: ${raw}`); }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback(u.hostname))) {
    throw new Error(`${label} must use https:// (got ${raw})`);
  }
  return u;
}

assertSafeUrl(releaseUrl, "release URL");

function decodeSig(sig) {
  const s = String(sig || "").trim();
  if (!s) return null;
  if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, "hex");
  const norm = s.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const buf = Buffer.from(norm + pad, "base64");
  return buf.length === 64 ? buf : null;
}

const manifestResp = await fetch(releaseUrl);
if (!manifestResp.ok) throw new Error(`failed to fetch manifest (${manifestResp.status}): ${releaseUrl}`);
const env = await manifestResp.json();
if (!env || typeof env !== "object" || typeof env.manifestJson !== "string" || typeof env.signature !== "string") {
  throw new Error("manifest response must be a signed { manifestJson, signature } envelope");
}
const sigBuf = decodeSig(env.signature);
if (!sigBuf) throw new Error("invalid Ed25519 signature encoding in manifest");
const pubKey = crypto.createPublicKey(publisherKeyPem);
const manifestBytes = Buffer.from(env.manifestJson, "utf8");
if (!crypto.verify(null, manifestBytes, pubKey, sigBuf)) {
  throw new Error("Ed25519 signature verification failed for release manifest");
}

const manifest = JSON.parse(env.manifestJson);
if (typeof manifest.version !== "string" || !/^[A-Za-z0-9._+-]{1,64}$/.test(manifest.version)) {
  throw new Error("invalid manifest version");
}
if (!Number.isSafeInteger(manifest.buildNumber) || manifest.buildNumber < 1) {
  throw new Error("invalid manifest buildNumber");
}
const artifact = manifest.artifacts?.[platform];
if (!artifact || typeof artifact.url !== "string" || typeof artifact.sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(artifact.sha256)) {
  throw new Error(`no release artifact found for platform ${platform}`);
}
assertSafeUrl(artifact.url, "artifact URL");

const configPath = path.join(home, "config.json");
let config = { version: 1 };
if (fs.existsSync(configPath)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      config = parsed;
    }
  } catch (err) {
    throw new Error(`refusing to overwrite unreadable ${configPath}: ${err.message}`);
  }
}

const existingBuild = typeof config.buildNumber === "number" && Number.isSafeInteger(config.buildNumber) ? config.buildNumber : 0;
if (manifest.buildNumber < existingBuild) {
  throw new Error(`refusing downgrade: manifest buildNumber ${manifest.buildNumber} < installed buildNumber ${existingBuild}`);
}

process.stderr.write(`[pika-node-install] verified manifest v${manifest.version} (build ${manifest.buildNumber}); downloading ${artifact.url}\n`);
const artResp = await fetch(artifact.url);
if (!artResp.ok) throw new Error(`failed to download artifact (${artResp.status}): ${artifact.url}`);
const artBytes = Buffer.from(await artResp.arrayBuffer());
if (artifact.size !== undefined && artBytes.length !== artifact.size) {
  throw new Error(`artifact size mismatch (expected ${artifact.size}, got ${artBytes.length})`);
}
const actualSha = crypto.createHash("sha256").update(artBytes).digest("hex");
if (actualSha !== artifact.sha256.toLowerCase()) {
  throw new Error(`artifact SHA-256 mismatch (expected ${artifact.sha256.toLowerCase()}, got ${actualSha})`);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pika-node-install-"));
const releaseDir = path.join(home, "runtime", "releases", `b${manifest.buildNumber}-${manifest.version}`);
const stageDir = path.join(home, "runtime", "releases", `.stage-${process.pid}-${Date.now()}`);
try {
  const tarPath = path.join(tmpDir, "archive.tar.gz");
  fs.writeFileSync(tarPath, artBytes);

  // Verify archive entry paths before extraction (reject absolute paths and `..` traversal).
  const listing = execFileSync("tar", ["-tzf", tarPath], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const entries = listing.split(/\r?\n/).filter(Boolean);
  if (entries.length === 0) throw new Error("release archive is empty");
  for (const entry of entries) {
    if (entry.startsWith("/") || entry.startsWith("\\")) throw new Error(`unsafe absolute path in archive: ${entry}`);
    const parts = entry.split("/");
    if (parts.includes("..")) throw new Error(`unsafe parent traversal in archive: ${entry}`);
  }

  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const firstPrefix = entries[0].split("/")[0];
  const singleRoot = firstPrefix && entries.every((e) => e === firstPrefix || e.startsWith(`${firstPrefix}/`));
  const tarArgs = singleRoot ? ["-xzf", tarPath, "-C", stageDir, "--strip-components=1"] : ["-xzf", tarPath, "-C", stageDir];
  execFileSync("tar", tarArgs, { stdio: ["ignore", "pipe", "pipe"] });

  // Verify no symlinks escape stageDir.
  const realStage = fs.realpathSync(stageDir);
  const stack = [realStage];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, dirent.name);
      if (dirent.isSymbolicLink()) {
        const resolved = fs.realpathSync(full);
        if (resolved !== realStage && !resolved.startsWith(`${realStage}${path.sep}`)) {
          throw new Error(`unsafe symlink escape in archive: ${full} -> ${resolved}`);
        }
      } else if (dirent.isDirectory()) {
        stack.push(full);
      }
    }
  }

  const cliEntry = path.join(stageDir, "packages", "pika-node", "src", "cli.ts");
  if (!fs.existsSync(cliEntry)) throw new Error("unpacked archive missing packages/pika-node/src/cli.ts");

  const buildInfoRaw = execFileSync(nodeBin, ["--no-warnings=ExperimentalWarning", cliEntry, "--build-info"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  const buildInfo = JSON.parse(buildInfoRaw.trim());
  if (buildInfo.version !== manifest.version || buildInfo.buildNumber !== manifest.buildNumber) {
    throw new Error(
      `runtime build-info mismatch: got v${buildInfo.version} build ${buildInfo.buildNumber}, expected v${manifest.version} build ${manifest.buildNumber}`,
    );
  }

  fs.writeFileSync(path.join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
  fs.rmSync(releaseDir, { recursive: true, force: true });
  fs.renameSync(stageDir, releaseDir);
} finally {
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const currentLink = path.join(home, "runtime", "current");
const previousLink = path.join(home, "runtime", "previous");
let previousTarget = null;
try { previousTarget = fs.readlinkSync(currentLink); } catch {}
if (previousTarget && previousTarget !== releaseDir) {
  const prevTmp = `${previousLink}.tmp.${process.pid}.${Date.now()}`;
  fs.symlinkSync(previousTarget, prevTmp);
  fs.renameSync(prevTmp, previousLink);
}
const curTmp = `${currentLink}.tmp.${process.pid}.${Date.now()}`;
fs.symlinkSync(releaseDir, curTmp);
fs.renameSync(curTmp, currentLink);

config.version = 1;
config.buildNumber = manifest.buildNumber;
const existingAuto = config.autoUpgrade && typeof config.autoUpgrade === "object" && !Array.isArray(config.autoUpgrade) ? { ...config.autoUpgrade } : {};
if (autoUpgradeArg === "on") {
  existingAuto.enabled = true;
} else if (autoUpgradeArg === "off") {
  existingAuto.enabled = false;
} else if (typeof existingAuto.enabled !== "boolean") {
  existingAuto.enabled = true;
}
config.autoUpgrade = existingAuto;

const cfgTmp = `${configPath}.tmp.${process.pid}.${Date.now()}`;
fs.writeFileSync(cfgTmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
fs.chmodSync(cfgTmp, 0o600);
fs.renameSync(cfgTmp, configPath);

process.stdout.write(JSON.stringify({
  version: manifest.version,
  buildNumber: manifest.buildNumber,
  releaseDir,
  autoUpgradeEnabled: existingAuto.enabled,
  alreadyEnrolled: Boolean(config.server?.url && config.server?.credential),
}));
NODE_SCRIPT
)"

# Install stable wrapper in $BIN_DIR/pika-node that follows $PIKA_NODE_HOME/runtime/current
# and prefers $PIKA_NODE_HOME/runtime/node/bin/node when bootstrapped.
WRAPPER_PATH="$BIN_DIR/pika-node"
TMP_WRAPPER="$BIN_DIR/.pika-node.tmp.$$"
cat > "$TMP_WRAPPER" <<EOF
#!/usr/bin/env bash
set -euo pipefail
HOME_DIR="\${PIKA_NODE_HOME:-$PIKA_HOME}"
ENTRY="\$HOME_DIR/runtime/current/packages/pika-node/src/cli.ts"
if [[ ! -f "\$ENTRY" ]]; then
  echo "pika-node: runtime not installed at \$ENTRY" >&2
  exit 1
fi
NODE_EXEC=""
if [[ -x "\$HOME_DIR/runtime/node/bin/node" ]]; then
  NODE_EXEC="\$HOME_DIR/runtime/node/bin/node"
elif command -v node >/dev/null 2>&1; then
  NODE_EXEC="\$(command -v node)"
else
  echo "pika-node: node >= 22.19 not found" >&2
  exit 1
fi
exec "\$NODE_EXEC" --no-warnings=ExperimentalWarning "\$ENTRY" "\$@"
EOF
chmod 755 "$TMP_WRAPPER"
mv -f "$TMP_WRAPPER" "$WRAPPER_PATH"

INSTALLED_VER="$("$NODE_BIN" -e 'const s = JSON.parse(process.argv[1]); console.log(s.version);' "$INSTALL_SUMMARY")"
INSTALLED_BUILD="$("$NODE_BIN" -e 'const s = JSON.parse(process.argv[1]); console.log(s.buildNumber);' "$INSTALL_SUMMARY")"
AUTO_UPGRADE_ENABLED="$("$NODE_BIN" -e 'const s = JSON.parse(process.argv[1]); console.log(s.autoUpgradeEnabled ? "on" : "off");' "$INSTALL_SUMMARY")"
ALREADY_ENROLLED="$("$NODE_BIN" -e 'const s = JSON.parse(process.argv[1]); console.log(s.alreadyEnrolled ? "1" : "0");' "$INSTALL_SUMMARY")"

log "installed pika-node v${INSTALLED_VER} (build ${INSTALLED_BUILD}) -> ${WRAPPER_PATH} (idle auto-upgrade: ${AUTO_UPGRADE_ENABLED})"

case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    log "note: add ${BIN_DIR} to your PATH, e.g.:"
    log "  export PATH=\"${BIN_DIR}:\$PATH\""
    ;;
esac

if [[ -n "$JOIN_URL" ]]; then
  log "enrolling with ${JOIN_URL}..."
  if [[ -r /dev/tty && ! -t 0 ]]; then
    PIKA_NODE_HOME="$PIKA_HOME" "$WRAPPER_PATH" join "$JOIN_URL" </dev/tty
  else
    PIKA_NODE_HOME="$PIKA_HOME" "$WRAPPER_PATH" join "$JOIN_URL"
  fi
  if (( SKIP_SERVICE == 0 )); then
    log "installing background service..."
    PIKA_NODE_HOME="$PIKA_HOME" "$WRAPPER_PATH" service install
  fi
elif [[ "$ALREADY_ENROLLED" == "0" ]]; then
  cat >&2 <<EOF

Next steps:
  1. In Pika Desktop or Web, open Settings -> Nodes -> Add Node and generate a Join Ticket.
  2. Run on this machine and paste the ticket when prompted:
       ${WRAPPER_PATH} join https://<your-pika-host>
       ${WRAPPER_PATH} service install
EOF
else
  log "existing enrollment preserved at ${PIKA_HOME}/config.json"
  if [[ -S "$PIKA_HOME/run/daemon.sock" ]]; then
    log "a daemon is currently running; restart your service or run '${WRAPPER_PATH} upgrade' if it has not yet switched to v${INSTALLED_VER}"
  else
    log "start the daemon with: ${WRAPPER_PATH} service install (or ${WRAPPER_PATH} start)"
  fi
fi
