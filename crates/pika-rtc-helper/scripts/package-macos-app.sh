#!/usr/bin/env bash
# Package `pika-rtc-helper` into a signed macOS `.app` bundle (`PikaRtcHelper.app`)
# with a stable `CFBundleIdentifier` (`dev.pika.rtc-helper`) and fixed install target
# (`~/Library/Application Support/Pika/PikaRtcHelper.app`) so Screen Recording and
# Accessibility TCC grants persist across `pika-node` upgrades (RFC-005 §3.3).
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
crate_dir="$(cd "$script_dir/.." && pwd)"
repo_root="$(cd "$crate_dir/../.." && pwd)"

binary_path="$repo_root/target/release/pika-rtc-helper"
if [[ ! -f "$binary_path" && -f "$crate_dir/target/release/pika-rtc-helper" ]]; then
  binary_path="$crate_dir/target/release/pika-rtc-helper"
fi
out_dir="$crate_dir/dist"
install_dir="$HOME/Library/Application Support/Pika"
bundle_name="PikaRtcHelper.app"
bundle_id="dev.pika.rtc-helper"
bundle_version="${PIKA_RTC_HELPER_VERSION:-0.9.0}"
sign_identity="${PIKA_MACOS_SIGN_IDENTITY:-${CSC_NAME:--}}"
no_install=0
skip_sign=0

usage() {
  cat <<'EOF'
Usage: crates/pika-rtc-helper/scripts/package-macos-app.sh [options]

Options:
  --binary <path>          Path to compiled pika-rtc-helper binary
                           (default: target/release/pika-rtc-helper)
  --out-dir <dir>          Output directory for staged PikaRtcHelper.app
                           (default: crates/pika-rtc-helper/dist)
  --install-dir <dir>      Target install parent directory
                           (default: ~/Library/Application Support/Pika)
  --version <ver>          CFBundleShortVersionString / CFBundleVersion (default: 0.9.0)
  --sign-identity <id>     codesign identity (default: $PIKA_MACOS_SIGN_IDENTITY, $CSC_NAME, or '-' for ad-hoc)
  --no-install             Build PikaRtcHelper.app in --out-dir without installing into --install-dir
  --skip-sign              Skip codesign (for non-macOS inspection only)
  -h, --help               Show this help text
EOF
}

die() {
  echo "package-macos-app: $*" >&2
  exit 1
}

while (( $# > 0 )); do
  case "$1" in
    --binary)
      [[ $# -ge 2 ]] || die "missing value for --binary"
      binary_path="$2"
      shift 2
      ;;
    --out-dir)
      [[ $# -ge 2 ]] || die "missing value for --out-dir"
      out_dir="$2"
      shift 2
      ;;
    --install-dir)
      [[ $# -ge 2 ]] || die "missing value for --install-dir"
      install_dir="$2"
      shift 2
      ;;
    --version)
      [[ $# -ge 2 ]] || die "missing value for --version"
      bundle_version="$2"
      shift 2
      ;;
    --sign-identity)
      [[ $# -ge 2 ]] || die "missing value for --sign-identity"
      sign_identity="$2"
      shift 2
      ;;
    --no-install)
      no_install=1
      shift
      ;;
    --skip-sign)
      skip_sign=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1"
      ;;
  esac
done

[[ -f "$binary_path" ]] || die "binary not found: $binary_path (build with 'cargo build --release --manifest-path crates/pika-rtc-helper/Cargo.toml')"

mkdir -p "$out_dir"
app_path="$out_dir/$bundle_name"
rm -rf "$app_path"
mkdir -p "$app_path/Contents/MacOS" "$app_path/Contents/Resources"

cp "$binary_path" "$app_path/Contents/MacOS/pika-rtc-helper"
chmod 755 "$app_path/Contents/MacOS/pika-rtc-helper"

cat > "$app_path/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleExecutable</key>
	<string>pika-rtc-helper</string>
	<key>CFBundleIdentifier</key>
	<string>${bundle_id}</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>PikaRtcHelper</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>${bundle_version}</string>
	<key>CFBundleVersion</key>
	<string>${bundle_version}</string>
	<key>LSBackgroundOnly</key>
	<true/>
	<key>LSUIElement</key>
	<true/>
	<key>NSHighResolutionCapable</key>
	<true/>
	<key>NSScreenCaptureUsageDescription</key>
	<string>Pika RTC Helper captures desktop frames only when you explicitly enable remote desktop viewing or control.</string>
</dict>
</plist>
EOF

if (( skip_sign == 0 )) && [[ "$(uname -s)" == "Darwin" ]]; then
  if [[ "$sign_identity" == "-" ]]; then
    codesign --force --deep --sign - --identifier "$bundle_id" "$app_path"
  else
    codesign --force --deep --options runtime --timestamp --sign "$sign_identity" --identifier "$bundle_id" "$app_path"
  fi
  codesign --verify --deep --strict --verbose=2 "$app_path"
fi

echo "package-macos-app: staged $app_path (CFBundleIdentifier=$bundle_id)"

if (( no_install == 0 )); then
  mkdir -p "$install_dir"
  target_path="$install_dir/$bundle_name"
  tmp_target="$install_dir/.${bundle_name}.tmp.$$"
  rm -rf "$tmp_target"
  cp -R "$app_path" "$tmp_target"
  rm -rf "$target_path"
  mv "$tmp_target" "$target_path"
  echo "package-macos-app: installed $target_path"
fi
