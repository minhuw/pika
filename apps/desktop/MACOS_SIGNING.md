# macOS Code Signing & Notarization (`@pika/desktop`)

This guide covers signing and notarizing the Pika Electron desktop app for macOS distribution using **Developer ID Application** certificates, **Hardened Runtime**, and Apple **`notarytool`** via `electron-builder` v26.

## Build Modes

| Script | Config | Output (`apps/desktop/dist/`) | Signing | Notarization |
| --- | --- | --- | --- | --- |
| `pack:local` | `electron-builder.yml` | `mac*/pika.app` | Strictly unsigned (`identity: null`, `hardenedRuntime: false`, `PIKA_SKIP_STAGE_PIKA_NODE=1` unbundled local build) | Disabled |
| `pack:mac:signed` | `electron-builder.mac.yml` | `mac*/pika.app` | Signed (`Developer ID Application`, Hardened Runtime) | Skipped by default (fast local dogfooding) |
| `dist:mac` | `electron-builder.mac.yml` | `*.dmg`, `*.zip`, `mac*/pika.app` | Signed (`Developer ID Application`, Hardened Runtime) | Auto-enabled when credentials are set |
| `install:mac` | `scripts/install-mac.mjs` | `/Applications/pika.app` | Verifies existing signed bundle (`--no-verify` to skip) | N/A (installs already-built `.app`) |
| `build:install:mac` | `electron-builder.mac.yml` | `/Applications/pika.app` | Signed (`Developer ID Application`, Hardened Runtime) | Skipped (`--no-op --install`, fast local update) |

All signed builds run `scripts/after-pack.mjs` (`@electron/fuses`) **before** `electron-builder` signs the `.app`, so the Developer ID signature covers both the flipped fuses and embedded ASAR integrity metadata. `electron-builder.yml` stays strictly unsigned so local development and Playwright E2E tests work without an Apple Developer certificate or 1Password.

### Minimal Hardened Runtime Entitlements

`apps/desktop/build/entitlements.mac.plist` is applied to both the main `.app` (`mac.entitlements`) and Electron helper bundles (`mac.entitlementsInherit`) and grants only what Electron/V8 requires:

- `com.apple.security.cs.allow-jit`
- `com.apple.security.cs.allow-unsigned-executable-memory`

`com.apple.security.cs.disable-library-validation` is intentionally omitted because `@pika/desktop` uses `npmRebuild: false` and ships no third-party `.node` addons.

---

## Prerequisites

1. **Apple Developer Program** membership (required for `Developer ID Application` certificates and notarization).
2. **macOS** with **Xcode Command Line Tools** installed (`xcode-select --install`), providing `codesign`, `security`, `spctl`, `xcrun notarytool`, and `xcrun stapler`.
3. A built web renderer (`pnpm run build:web` from the repo root) before running desktop packaging commands.

---

## 1. Install a `Developer ID Application` Certificate

### Create / download from Apple Developer Portal

1. Open **Keychain Access** -> **Certificate Assistant** -> **Request a Certificate From a Certificate Authority...** and save a `.certSigningRequest` (CSR) to disk.
2. In the [Apple Developer Portal](https://developer.apple.com/account/resources/certificates/list), create a **Developer ID Application** certificate (G2 Sub-CA), upload the CSR, and download the resulting `.cer` file.
3. Double-click the `.cer` file to install it into your **login** Keychain (ensuring it pairs with the private key from step 1).
4. Verify macOS sees a valid signing identity:

```bash
security find-identity -v -p codesigning
```

Expected output includes an entry like:

```text
1) <40-HEX-HASH> "Developer ID Application: Your Name or Org (TEAMID1234)"
```

### Exporting a `.p12` bundle for CI

1. In **Keychain Access** (**login** -> **My Certificates**), select the `Developer ID Application: ...` certificate (with its private key triangle underneath).
2. Right-click -> **Export "Developer ID Application: ..."** -> format **Personal Information Exchange (.p12)** -> set a strong export password.
3. Base64-encode for CI secret `MACOS_CERT_P12_BASE64`:

```bash
base64 -i DeveloperIDApplication.p12 | pbcopy
```

---

## 2. Configure Notarization (`notarytool`)

`apps/desktop/scripts/build-mac.mjs` validates notarization credentials up front and fails fast on partial, malformed, or conflicting credential sets. Configure **one** of the following:

### Option A: App Store Connect API Key (recommended for local 1Password & CI)

1. In [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api), create an API key (e.g. **Developer** role) and download the `AuthKey_<KEY_ID>.p8` file (downloaded once only).
2. Set `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`, and **exactly one** key source:
   - **`APPLE_API_KEY`** — path to a `.p8` file on disk (used by CI and local `.p8` files).
   - **`APPLE_API_KEY_CONTENT`** — raw `.p8` PEM text (multi-line or `\n`-escaped; ideal for 1Password secret fields).
   - **`APPLE_API_KEY_BASE64`** — base64-encoded `.p8` PEM text.

```bash
# Example using a .p8 file path on disk:
export APPLE_API_KEY="/secure/path/to/AuthKey_XXXXXXXXXX.p8"
export APPLE_API_KEY_ID="XXXXXXXXXX"
export APPLE_API_ISSUER="00000000-0000-0000-0000-000000000000"
```

When `APPLE_API_KEY_CONTENT` or `APPLE_API_KEY_BASE64` is used, `scripts/build-mac.mjs` validates the PKCS#8 PEM (`BEGIN PRIVATE KEY` / `END PRIVATE KEY`), materializes it into a `0600` temp file inside a `0700` temp directory, passes `APPLE_API_KEY=<tempPath>` **only** to the `electron-builder` child process (unsetting the inline vars in the child env), and always removes the temp directory on exit or signal. `--dry-run` validates the PEM without writing any temp files.

### Option B: Apple ID + App-Specific Password

1. Generate an app-specific password at [appleid.apple.com](https://appleid.apple.com/) (**Sign-In and Security** -> **App-Specific Passwords**).
2. Set:

```bash
export APPLE_ID="you@example.com"
export APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
export APPLE_TEAM_ID="TEAMID1234"
```

### Option C: Local `notarytool` Keychain Profile

Store credentials once in your macOS Keychain:

```bash
xcrun notarytool store-credentials "pika-notary" \
  --apple-id "you@example.com" \
  --team-id "TEAMID1234" \
  --password "xxxx-xxxx-xxxx-xxxx"
```

Then run builds with:

```bash
export APPLE_KEYCHAIN_PROFILE="pika-notary"
# Optional if stored outside the default login keychain:
# export APPLE_KEYCHAIN="/path/to/custom.keychain-db"
```

---

## 3. Local 1Password (`.env.op`) vs CI Environment Variables

| Concern | Local macOS Workstation | CI / GitHub Actions |
| --- | --- | --- |
| Developer ID signing cert | Stays in your local **login** Keychain (optional `CSC_NAME` via env or `.env.op`) | Imported from `MACOS_CERT_P12_BASE64` + `MACOS_CERT_PASSWORD` into a temporary Keychain (`CSC_KEYCHAIN`) |
| Notarization credentials | Auto-loaded from repo-root `.env.op` via `scripts/with-secrets.sh --scope macos` (`op run`), or plain shell env vars | Provided via GitHub Secrets (`APPLE_API_KEY_BASE64` -> temp `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) |
| 1Password CLI (`op`) | Invoked only locally when `.env.op` exists and at least one `macos`-scope var is not already set in env | **Strictly bypassed** whenever `CI=true`, `CI=1`, or `GITHUB_ACTIONS=true` (`with-secrets.sh` and `op` are never executed) |

### Local setup with 1Password

1. Install the [1Password CLI](https://developer.1password.com/docs/cli/) (`brew install 1password-cli`) and enable desktop app integration (Touch ID).
2. Copy the tracked repo-root template `.env.op.example` to gitignored `.env.op` and update the `op://...` references in the macOS section:

```dotenv
APPLE_API_KEY_ID=op://Pika/Apple-Notarization/api_key_id
APPLE_API_ISSUER=op://Pika/Apple-Notarization/api_issuer
APPLE_API_KEY_CONTENT=op://Pika/Apple-Notarization/api_key_p8
# Optional:
# APPLE_API_KEY_BASE64=op://Pika/Apple-Notarization/api_key_base64
# CSC_NAME=op://Pika/Apple-Signing/csc_name
```

3. Run signed builds as usual (`pnpm --filter @pika/desktop run dist:mac`). `scripts/build-mac.mjs` automatically re-execs through `scripts/with-secrets.sh --scope macos` (`APPLE_*`, `CSC_*`, `MACOS_*` only), injecting only missing vars while letting already-exported env vars win without prompting `op`.
4. To use a different reference file, set `PIKA_OP_ENV_FILE=/path/to/.env.op.local`. To bypass 1Password locally and rely strictly on your current shell environment, pass `--no-op` or set `PIKA_NO_OP=1`:

```bash
# Fast local signed .app without invoking 1Password (uses Login Keychain cert directly)
pnpm --filter @pika/desktop run pack:mac:signed -- --no-op

# Validate local 1Password-resolved credentials without building or writing a temp .p8 file
pnpm --filter @pika/desktop run dist:mac -- --require-notarize --dry-run
```

---

## 4. Running Signed Builds

From the repository root:

```bash
# Build web assets once
pnpm run build:web

# Fast signed .app for local dogfooding (skips notarization by default)
pnpm --filter @pika/desktop run pack:mac:signed

# Signed .dmg + .zip (auto-notarizes when credentials are set; cleanly skips otherwise)
pnpm --filter @pika/desktop run dist:mac

# CI / release build: fail fast if notarization credentials are missing or partial
pnpm --filter @pika/desktop run dist:mac -- --require-notarize

# Explicitly skip notarization even if APPLE_* env vars are exported in your shell
pnpm --filter @pika/desktop run dist:mac -- --no-notarize

# Skip local 1Password (.env.op) lookup and use current env vars only
pnpm --filter @pika/desktop run dist:mac -- --no-op

# Validate flags & credentials and print the electron-builder command without building
pnpm --filter @pika/desktop run dist:mac -- --dry-run

# Install the already-built dist/mac-*/pika.app into /Applications/pika.app and relaunch
pnpm run install:desktop

# Fast full local update (web + desktop + bundled pika-node + Developer ID sign -> /Applications/pika.app)
pnpm run build:desktop:install

# Build, notarize, and immediately install into /Applications/pika.app
pnpm --filter @pika/desktop run dist:mac -- --require-notarize --install
```

### Automated Local Installation (`scripts/install-mac.mjs`)

`pnpm run install:desktop` (and `--install` on `scripts/build-mac.mjs`) automates updating `/Applications/pika.app` without mounting or dragging a `.dmg`:

1. Verifies the source bundle signature (`codesign --verify --deep --strict`) before touching `/Applications/pika.app`.
2. Gracefully stops any running `/Applications/pika.app` Electron processes via `SIGTERM` (leaving `launchd`-managed `com.pika.node` untouched during the swap).
3. Copies the new bundle via `ditto` into a sibling staging path and atomically swaps it into `/Applications/pika.app` with automatic rollback on failure.
4. Re-verifies `/Applications/pika.app`, kickstarts the `com.pika.node` LaunchAgent when loaded so the local daemon immediately picks up the updated bundled `pika-node`, and launches `/Applications/pika.app` (pass `--no-launch` to skip opening).

### Additional flags & signing env vars

- `--install`, `--no-launch`, `--dest <path>`: install the built `pika.app` into `/Applications` (or a custom directory/`.app` path) after `electron-builder` succeeds.

- `--arm64`, `--x64`, `--universal`: override target architecture (defaults to host architecture, e.g. `arm64` on Apple Silicon).
- `--no-op` / `PIKA_NO_OP=1`: disable local `scripts/with-secrets.sh` / 1Password re-exec and use current environment variables only.
- `PIKA_OP_ENV_FILE`: override the default repo-root `.env.op` path for local 1Password lookup.
- `CSC_NAME`: pick a specific certificate when multiple `Developer ID Application` identities exist in your Keychain. Pass **only** the name/team portion **without** the `"Developer ID Application:"` prefix (e.g. `CSC_NAME="Your Org (TEAMID1234)"`).
- `CSC_KEYCHAIN`: explicit path to a temporary Keychain (recommended in CI alongside adding it to the user search list).

---

## 5. Verifying Built Artifacts

`electron-builder` v26 signs, notarizes, and staples the `.app` bundle (`apps/desktop/dist/mac*/pika.app`) **before** packaging `*.dmg` and `*.zip` (`dmg.sign: false`). Run verification checks against the `.app` bundle:

```bash
APP_PATH="$(echo apps/desktop/dist/mac*/pika.app)"

# Verify deep code signature & Hardened Runtime flags
codesign --verify --deep --strict --verbose=2 "$APP_PATH"
codesign -dvv "$APP_PATH" 2>&1 | grep -E "Authority|TeamIdentifier|flags="

# Verify applied entitlements (should only contain allow-jit and allow-unsigned-executable-memory)
codesign -d --entitlements - --xml "$APP_PATH"

# Verify Gatekeeper acceptance & stapled notarization ticket (after notarized build)
spctl --assess --type execute --verbose "$APP_PATH"
xcrun stapler validate "$APP_PATH"
```

---

## 6. CI / GitHub Actions Notes

When signing on ephemeral macOS runners (`macos-15`, see `.github/workflows/release-desktop-mac.yml`):

1. Create a temporary Keychain, unlock it, add it to the user search list (`security list-keychains -d user -s "$KEYCHAIN" ...`), import the decoded `.p12` with `-T /usr/bin/codesign -T /usr/bin/productbuild` (or `-A`), and run `security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASS" "$KEYCHAIN"`.
2. Export `CSC_KEYCHAIN="$KEYCHAIN"`.
3. When notarizing, decode `APPLE_API_KEY_BASE64` to a temp `.p8` file (`chmod 600`), export `APPLE_API_KEY`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`, and invoke `pnpm --filter @pika/desktop run dist:mac -- --require-notarize` (GitHub Actions sets `CI=true` and `GITHUB_ACTIONS=true`, so 1Password is strictly bypassed).
4. Always delete the temporary Keychain, `.p12`, and `.p8` key file in an `if: always()` cleanup step.

---

## Troubleshooting

- **`skipped macOS application code signing` / build fails because `forceCodeSigning: true`**
  No valid `Developer ID Application` identity with a private key was found in the Keychain. Run `security find-identity -v -p codesigning` and ensure the Apple Worldwide Developer Relations intermediate certificate (G2) is installed.
- **`Please remove prefix "Developer ID Application:" from the specified name`**
  `electron-builder` rejects `CSC_NAME` values that include the certificate type prefix. Use `CSC_NAME="Your Org (TEAMID1234)"` instead.
- **`errSecInternalComponent` or codesign hangs in CI**
  The temporary Keychain is locked or missing `security set-key-partition-list -S apple-tool:,apple: -s -k <keychain-password> <keychain>`. Note that `-k` takes the **Keychain** password, not the `.p12` password.
- **`Incomplete ... notarization credentials` or `Conflicting notarization credentials`**
  `scripts/build-mac.mjs` detected a partial env var set (e.g. `APPLE_API_KEY_CONTENT` without `APPLE_API_KEY_ID`/`APPLE_API_ISSUER`) or two competing credential sets at once. Set one complete set or pass `--no-notarize`.
- **`Conflicting App Store Connect API key sources configured`**
  More than one of `APPLE_API_KEY`, `APPLE_API_KEY_CONTENT`, and `APPLE_API_KEY_BASE64` are set simultaneously. Keep only one key source in your shell / `.env.op`.
- **`APPLE_API_KEY file not found` / `APPLE_API_KEY must be a path`**
  `APPLE_API_KEY` must be a **filesystem path** to a `.p8` file on disk. Use `APPLE_API_KEY_CONTENT` for raw `.p8` PEM text or `APPLE_API_KEY_BASE64` for base64-encoded PEM text.
- **`Invalid APPLE_API_KEY_CONTENT` or `Invalid APPLE_API_KEY_BASE64`**
  The inline key must decode to a single PKCS#8 private key PEM (`-----BEGIN PRIVATE KEY-----` ... `-----END PRIVATE KEY-----`). If you see this with `.env.op`, check that `op` resolved the reference rather than passing a literal `op://...` string.
- **Notarization rejected by Apple (`Invalid`)**
  Inspect Apple's detailed JSON diagnostics using the submission ID from the build output:
  ```bash
  xcrun notarytool log <SUBMISSION_ID> \
    --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER"
  ```
- **App crashes immediately on Apple Silicon after signing**
  Verify `entitlements.mac.plist` is valid (`plutil -lint apps/desktop/build/entitlements.mac.plist`) and that both `com.apple.security.cs.allow-jit` and `com.apple.security.cs.allow-unsigned-executable-memory` appear on the `.app` and its Helper bundles via `codesign -d --entitlements - --xml`.
