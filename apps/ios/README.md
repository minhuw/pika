# Pika for iOS

Phase 1 SwiftUI app (`dev.pika.ios`, iOS 27.0, no third-party packages). It lists what waits in
Needs you. Build document: `ios-design-v3.md` sections A, B, F and G.

## Layout

- `Pika/` — SwiftUI app (`SignIn`, `Needs`, `Account`, strings in `Localizable.xcstrings`).
- `PikaKit/` — Swift package without UI: JSON types, API, inbox loader, token store, drafts.
  The app target compiles `PikaKit/Sources/PikaKit` through a synchronized folder, so Xcode
  builds without package resolution; `Package.swift` provides the module for the tests.
- `PikaKit/Tests/` — Mac tests (`swift test`, no signing).
- `Config/Base.xcconfig` — bundle id, iOS 27.0, and `#include? "Local.xcconfig"`.
- `Config/Local.xcconfig` — your `DEVELOPMENT_TEAM`, ignored by git.
- `docs/specs/phone/*.json` — hand-written fixtures shared with the server tests.

## Install and sign

1. Open `Pika.xcodeproj` in Xcode 27.3 or newer.
2. Create `apps/ios/Config/Local.xcconfig` with one line:
   `DEVELOPMENT_TEAM = YOUR_TEAM_ID`
   (or pick your team under Signing & Capabilities). The file is ignored by git; no team id,
   certificate, server address or token belongs in the repository.
3. Choose the owner's iPhone (iOS 27.0 or newer) and Run. Automatic signing builds the app onto
   the phone.

The app talks to a Cloudflare Pika deployment only. On the sign-in screen type the server address
(`https://…`, optionally with a path such as `/u/<uid>`), then allow **Pika for iPhone** on the
server's consent page.

## Checks by hand on the phone

- Log out of Pika in Safari, sign in with the app, then open the server address in Safari. It must ask for the password.
- Sign in once after removing the URL type.
- Sign in, see the list, go offline and see the banner, revoke the phone in the web, and sign out.

## Build and test without signing

```sh
# Mac tests (types, fixtures, inbox loader, sign-in contract, token store)
swift test --package-path apps/ios/PikaKit

# Simulator build without a certificate; keep DerivedData outside the repository
xcodebuild -project apps/ios/Pika.xcodeproj -scheme Pika \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath /tmp/pika-ios-dd CODE_SIGNING_ALLOWED=NO build
```

Delete `/tmp/pika-ios-dd` when you are done with it.

## Sign-in contract

- Redirect URI: `dev.pika.ios:/callback` (one slash, no host).
- Authorize: `GET <base>/auth/client/authorize?response_type=code&client_name=Pika+for+iPhone&code_challenge=…&code_challenge_method=S256&redirect_uri=dev.pika.ios:/callback&state=…`
  then the consent form `POST` to the same path.
- Exchange: `POST <base>/auth/clients/token` with JSON
  `{ "code": …, "redirect_uri": "dev.pika.ios:/callback", "code_verifier": … }`.
- Token: `pkp_` plus 43 base64url characters, stored in the Keychain as one generic password per
  base address (`kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`, not synchronizable, no
  biometric condition).
- List: `GET <base>/api/v1/attention?state=open&limit=200` and delta pages with
  `sinceSeq=<cursor>&limit=200`, `Authorization: Bearer pkp_…`.
- Sign out: `DELETE <base>/api/v1/auth/clients/self`, then delete the token and drafts.

`PikaKit/Tests/SignInTests.swift` runs this flow against a local stand-in that speaks the same
contract; `FixtureTests.swift` and `InboxLoaderTests.swift` cover the list shapes and pagination.

## Simulator demo states (Debug)

For screenshots and visual checks, the Debug app accepts `SIMCTL_CHILD_PIKA_IOS_DEMO` values
`list`, `empty`, `failed`, `offline`, `signin`, `signingin`, `account`, `empty-offline`,
`question-body`, `failed-save`, and `failed-draft`. It reads
`SIMCTL_CHILD_PIKA_IOS_FIXTURE_PATH` for the fixture file.
