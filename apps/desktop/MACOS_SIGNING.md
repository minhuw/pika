# macOS Code Signing & Notarization (`@pika/desktop`)

This guide covers signing and notarizing the Pika Electron desktop app for macOS distribution using **Developer ID Application** certificates, **Hardened Runtime**, and Apple **`notarytool`** via `electron-builder` v26.

## Build Modes

| Script | Config | Output (`apps/desktop/dist/`) | Signing | Notarization |
| --- | --- | --- | --- | --- |
| `pack:local` | `electron-builder.yml` | `mac*/pika.app` | Strictly unsigned (`identity: null`, `hardenedRuntime: false`) | Disabled |
| `pack:mac:signed` | `electron-builder.mac.yml` | `mac*/pika.app` | Signed (`Developer ID Application`, Hardened Runtime) | Skipped by default (fast local dogfooding) |
| `dist:mac` | `electron-builder.mac.yml` | `*.dmg`, `*.zip`, `mac*/pika.app` | Signed (`Developer ID Application`, Hardened Runtime) | Auto-enabled when credentials are set |

All signed builds run `scripts/after-pack.mjs` (`@electron/fuses`) **before** `electron-builder` signs the `.app`, so the Developer ID signature covers both the flipped fuses and embedded ASAR integrity metadata. `electron-builder.yml` stays strictly unsigned so local development and Playwright E2E tests work without an Apple Developer certificate.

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

`apps/desktop/scripts/build-mac.mjs` validates notarization credentials up front and fails fast on partial or conflicting credential sets. Configure **one** of the following:

### Option A: App Store Connect API Key (recommended for CI & automation)

1. In [App Store Connect](https://appstoreconnect.apple.com/access/integrations/api), create an API key (e.g. **Developer** role) and download the `AuthKey_<KEY_ID>.p8` file (downloaded once only).
2. Set:

```bash
export APPLE_API_KEY="/secure/path/to/AuthKey_XXXXXXXXXX.p8"   # file path, NOT raw PEM/base64 contents
export APPLE_API_KEY_ID="XXXXXXXXXX"
export APPLE_API_ISSUER="00000000-0000-0000-0000-000000000000"
```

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

## 3. Running Signed Builds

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

# Validate flags & credentials and print the electron-builder command without building
pnpm --filter @pika/desktop run dist:mac -- --dry-run
```

### Additional flags & signing env vars

- `--arm64`, `--x64`, `--universal`: override target architecture (defaults to host architecture, e.g. `arm64` on Apple Silicon).
- `CSC_NAME`: pick a specific certificate when multiple `Developer ID Application` identities exist in your Keychain. Pass **only** the name/team portion **without** the `"Developer ID Application:"` prefix (e.g. `CSC_NAME="Your Org (TEAMID1234)"`).
- `CSC_KEYCHAIN`: explicit path to a temporary Keychain (recommended in CI alongside adding it to the user search list).

---

## 4. Verifying Built Artifacts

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

## 5. CI / GitHub Actions Notes

When signing on ephemeral macOS runners (`macos-15`):

1. Create a temporary Keychain, unlock it, add it to the user search list (`security list-keychains -d user -s "$KEYCHAIN" ...`), import the decoded `.p12` with `-T /usr/bin/codesign -T /usr/bin/productbuild`, and run `security set-key-partition-list -S apple-tool:,apple: -s -k "$KEYCHAIN_PASS" "$KEYCHAIN"`.
2. Export `CSC_KEYCHAIN="$KEYCHAIN"`.
3. When notarizing, decode `APPLE_API_KEY_BASE64` to a temp `.p8` file (`chmod 600`), export `APPLE_API_KEY`, `APPLE_API_KEY_ID`, and `APPLE_API_ISSUER`, and invoke `pnpm --filter @pika/desktop run dist:mac -- --require-notarize`.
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
  `scripts/build-mac.mjs` detected a partial env var set (e.g. `APPLE_API_KEY` without `APPLE_API_KEY_ID`/`APPLE_API_ISSUER`) or two competing credential sets at once. Set one complete set or pass `--no-notarize`.
- **`APPLE_API_KEY file not found`**
  `APPLE_API_KEY` must be a **filesystem path** to the `.p8` file, not the raw key contents or base64 string.
- **Notarization rejected by Apple (`Invalid`)**
  Inspect Apple's detailed JSON diagnostics using the submission ID from the build output:
  ```bash
  xcrun notarytool log <SUBMISSION_ID> \
    --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" --issuer "$APPLE_API_ISSUER"
  ```
- **App crashes immediately on Apple Silicon after signing**
  Verify `entitlements.mac.plist` is valid (`plutil -lint apps/desktop/build/entitlements.mac.plist`) and that both `com.apple.security.cs.allow-jit` and `com.apple.security.cs.allow-unsigned-executable-memory` appear on the `.app` and its Helper bundles via `codesign -d --entitlements - --xml`.
