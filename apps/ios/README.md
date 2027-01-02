# Pika for iOS

Phase 1 SwiftUI app (`dev.pika.ios`, iOS 27.0, no third-party packages). It lists what waits in
Needs you, shows the exact call behind an approval, and approves or denies it. Build document:
`ios-design-v3.md` sections A–G.

## Layout

- `Pika/` — SwiftUI app (`SignIn`, `Needs`, `Question`, `ApprovalSummary`, `ApprovalReview`,
  `Account`, `Speech/` on-device voice button and live source, strings in `Localizable.xcstrings`).
- `PikaKit/` — Swift package without UI: JSON types, API, inbox loader, review formatting, hidden
  character escaping, approval and question outcomes, question model and multi-question drafts,
  Face ID / passcode gate, on-device speech draft/language/context-words/state machine, token store,
  drafts.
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
- Item detail: `GET <base>/api/v1/attention/:id`.
- Approve / Deny / Answer / Dismiss: `POST <base>/api/v1/attention/:id/resolve` with
  `{"action": "approve"}`, `{"action": "deny"}`, `{"action": "answer", "answers": [...]}`, or
  `{"action": "dismiss"}`. `Approve` requires a fresh `LAContext` check (Face ID or passcode, zero
  reuse time); `Deny`, `Answer`, and `Dismiss` ask for nothing.
- Sign out: `DELETE <base>/api/v1/auth/clients/self`, then delete the token and drafts.

`PikaKit/Tests/SignInTests.swift` runs the sign-in flow against a local stand-in; `FixtureTests.swift`,
`InboxLoaderTests.swift`, `ReviewTests.swift`, `OutcomeTests.swift`, `ApprovalModelTests.swift`,
`QuestionModelTests.swift`, `DraftStoreTests.swift`, `SpokenDraftTests.swift`,
`SpeechLanguageTests.swift`, `ContextWordsTests.swift`, and `SpeechMachineTests.swift` cover
fixtures, pagination, hidden/bidi characters, approval and question outcomes, 3 s / 90 s polling,
multi-question drafts, and on-device voice input.

## Simulator demo states (Debug)

For screenshots and visual checks, the Debug app accepts `SIMCTL_CHILD_PIKA_IOS_DEMO` values
`list`, `empty`, `failed`, `offline`, `signin`, `signingin`, `account`, `empty-offline`,
`question-body`, `failed-save`, `failed-draft`, `approval-summary`, `approval-review-allowed`,
`approval-review-fixture`, `approval-review-refused`, `approval-review-hidden`,
`approval-review-too-large`, `approval-review-no-passcode`, `approval-review-outcome`,
`approval-review-long-hash`, `approval-review-show-all`, `outcomes`, `question-one`, `question-three`, `question-three-keyboard-second`,
`question-three-listening-second`, `question-option-keeps-words`, `question-hidden-label`,
`question-sending`, `question-answered-elsewhere`, `question-paused-bot`, `question-unconfirmed`,
`question-unconfirmed-list`, `question-agent`, `question-agent-offline`, `speech-idle`,
`speech-listening`, `speech-listening-long`, `speech-provisional`, `speech-finishing`,
`speech-downloading`, `speech-download-failed`, `speech-permission-refused`, `speech-no-model`,
`speech-failed`, and `speech-undo`. It reads
`SIMCTL_CHILD_PIKA_IOS_FIXTURE_PATH` for the fixture file, plus optional
`SIMCTL_CHILD_PIKA_IOS_DEMO_SHOW_DETAILS=1`, `SIMCTL_CHILD_PIKA_IOS_DEMO_EXPAND_ALL=1`, and
`SIMCTL_CHILD_PIKA_IOS_DEMO_SCROLL_BOTTOM=1`.
