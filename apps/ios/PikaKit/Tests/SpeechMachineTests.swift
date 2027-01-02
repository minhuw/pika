import XCTest
@testable import PikaKit

/// Covers every row of the "States" and "Stop" tables in `ios-design-v3.md`, plus `Answer` with
/// provisional words, late results, language switching, and undo.
@MainActor
final class SpeechMachineTests: XCTestCase {
    private let zhCN = Locale(identifier: "zh-CN")
    private let enUS = Locale(identifier: "en-US")

    // MARK: - Visibility & language selection

    func testVisibilityRequiresMicrophoneHardwareAndSupportedNonUnsupportedLocale() async {
        // No mic hardware -> hidden
        let noMic = FakeSpeechSource(hasMic: false, locales: [zhCN, enUS])
        let m1 = SpeechMachine(source: noMic)
        await m1.loadAvailability()
        XCTAssertFalse(m1.isVisible)

        // Both locales report .unsupported -> hidden
        let unsupported = FakeSpeechSource(
            hasMic: true,
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .unsupported, "en-US": .unsupported]
        )
        let m2 = SpeechMachine(source: unsupported)
        await m2.loadAvailability()
        XCTAssertFalse(m2.isVisible)

        // One locale unsupported, other installed -> visible without language picker
        let onlyEnglish = FakeSpeechSource(
            hasMic: true,
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .unsupported, "en-US": .installed]
        )
        let m3 = SpeechMachine(
            source: onlyEnglish,
            question: SpeechQuestionContext(title: "中文标题")
        )
        await m3.loadAvailability()
        XCTAssertTrue(m3.isVisible)
        XCTAssertEqual(m3.selectedLanguage, .english)
        XCTAssertFalse(m3.availableLocales.hasBoth)
    }

    // MARK: - States table rows

    func testNoPermissionMicrophoneAndSpeechRecognitionAndRecheckOnTap() async {
        let source = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        source.permission = .denied(.microphone)
        let machine = SpeechMachine(source: source, question: SpeechQuestionContext(title: "Hello"))
        await machine.loadAvailability()

        await machine.tapButton()
        XCTAssertEqual(machine.state, .noPermission(.microphone))
        XCTAssertEqual(machine.buttonAccessibilityLabel, "Speak your answer, microphone access is off")
        XCTAssertEqual(machine.statusLine?.message, "Microphone access is off")
        XCTAssertEqual(machine.statusLine?.actionTitle, "Open Settings")
        XCTAssertEqual(machine.statusLine?.action, .openSettings)

        // Speech recognition refused
        source.permission = .denied(.speechRecognition)
        await machine.tapButton()
        XCTAssertEqual(machine.state, .noPermission(.speechRecognition))
        XCTAssertEqual(machine.buttonAccessibilityLabel, "Speak your answer, speech recognition is off")
        XCTAssertEqual(machine.statusLine?.message, "Speech recognition is off")
        XCTAssertEqual(machine.statusLine?.actionTitle, "Open Settings")

        // Granted on next tap -> starts listening
        source.permission = .granted
        await machine.tapButton()
        XCTAssertEqual(machine.state, .listening)
        XCTAssertEqual(machine.buttonAccessibilityLabel, "Stop listening")
        await machine.stopForLeaveOrBackground()
    }

    func testModelNotDownloadedDownloadProgressCancelOfflineAndReadyWithoutAutoListening() async {
        let source = FakeSpeechSource(
            hasMic: true,
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .notInstalled, "en-US": .installed]
        )
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "发布说明先写中文还是英文？")
        )
        await machine.loadAvailability()
        XCTAssertEqual(machine.selectedLanguage, .chinese)

        // First tap shows download prompt
        await machine.tapButton()
        XCTAssertEqual(machine.state, .needsDownload(.chinese))
        XCTAssertEqual(machine.buttonAccessibilityLabel, "Speak your answer, download needed")
        XCTAssertEqual(machine.statusLine?.message, "Chinese speech is not downloaded")
        XCTAssertEqual(machine.statusLine?.actionTitle, "Download")

        // Offline download failure
        source.downloadOutcome = .offline
        await machine.tapButton() // Same as Download
        XCTAssertEqual(machine.state, .downloadFailed(.chinese, offline: true))
        XCTAssertEqual(machine.statusLine?.message, "Offline. Could not download")
        XCTAssertEqual(machine.statusLine?.actionTitle, "Try again")

        // Generic download failure
        source.downloadOutcome = .failed
        await machine.performStatusAction(.retryDownload(.chinese))
        XCTAssertEqual(machine.state, .downloadFailed(.chinese, offline: false))
        XCTAssertEqual(machine.statusLine?.message, "Could not download")

        // Successful download reports progress and ends in Ready (never auto-starts listening!)
        let progressGate = SpeechTestGate()
        let progressReported = SpeechTestSignal()
        source.downloadOutcome = .succeed(progress: 0.4, onProgressSent: progressReported, gate: progressGate)
        let downloadTask = Task { await machine.performStatusAction(.download(.chinese)) }
        await progressReported.wait()
        await Task.yield()
        XCTAssertEqual(machine.state, .downloading(.chinese, progress: 0.4))
        XCTAssertEqual(machine.buttonAccessibilityLabel, "Downloading speech")
        XCTAssertEqual(machine.statusLine?.message, "Downloading Chinese speech, 40%")
        XCTAssertEqual(machine.statusLine?.actionTitle, "Cancel")

        // Tapping button while downloading does nothing.
        await machine.tapButton()
        XCTAssertEqual(machine.state, .downloading(.chinese, progress: 0.4))

        await progressGate.release()
        await downloadTask.value
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(source.startCalls.count, 0, "listening must not start by itself after download")
    }

    func testCancelDownloadReturnsToNeedsDownload() async {
        let source = FakeSpeechSource(
            hasMic: true,
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .notInstalled, "en-US": .installed]
        )
        let gate = SpeechTestGate()
        let started = SpeechTestSignal()
        source.downloadOutcome = .succeed(progress: 0.25, onProgressSent: started, gate: gate)

        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "中文问题")
        )
        await machine.loadAvailability()
        await machine.tapButton()
        XCTAssertEqual(machine.state, .needsDownload(.chinese))

        let task = Task { await machine.performStatusAction(.download(.chinese)) }
        await started.wait()
        await machine.performStatusAction(.cancelDownload)
        await gate.release()
        await task.value

        XCTAssertEqual(source.cancelDownloadCount, 1)
        XCTAssertEqual(machine.state, .needsDownload(.chinese))
    }

    // MARK: - Stop table rows & late results

    func testAnswerWithProvisionalWordsKeepsExactShownTextAndDiscardsLateResults() async {
        let source = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(botName: "Ops Bot", title: "Preview retention"),
            initialDraft: "Start"
        )
        await machine.loadAvailability()
        await machine.tapButton()
        let session = try! XCTUnwrap(source.lastSession)

        session.emit(.result(start: 0.0, end: 1.0, text: "provisional words", finalThrough: 0.0))
        await settleEvents()
        XCTAssertEqual(machine.draftText, "Start provisional words")
        XCTAssertEqual(machine.activeSpokenDraft?.hasProvisionalWords, true)

        // Tap Answer: cancelAndFinishNow, keep exact shown words.
        let sent = await machine.stopForAnswer()
        XCTAssertEqual(sent, "Start provisional words")
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(session.cancelCount, 1)
        XCTAssertEqual(session.finalizeCount, 0)

        // Late results arriving after Answer are thrown away.
        session.emit(.result(start: 0.0, end: 2.0, text: "LATE_MUTATION", finalThrough: 2.0))
        await settleEvents()
        XCTAssertEqual(machine.draftText, "Start provisional words")
    }

    func testTapButtonAndTapFieldFinalizeGracefullyAndRespect2SecondCap() async {
        let sleeper = ControllableSleeper()
        let source = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "Hello"),
            sleep: { try await sleeper.sleep($0) }
        )
        await machine.loadAvailability()

        // 1. Tap button -> finalize emits final words and finishes promptly.
        await machine.tapButton()
        let session1 = try! XCTUnwrap(source.lastSession)
        session1.onFinalize = { s in
            s.emit(.result(start: 0.0, end: 1.0, text: "finalized text", finalThrough: 1.0))
            s.finish()
        }
        session1.emit(.result(start: 0.0, end: 1.0, text: "provis", finalThrough: 0.0))
        await settleEvents()

        await machine.tapButton()
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(machine.draftText, "finalized text")
        XCTAssertEqual(session1.finalizeCount, 1)
        XCTAssertTrue(machine.canUndo)

        // Undo removes spoken words in one step.
        await machine.performStatusAction(.undo)
        XCTAssertEqual(machine.draftText, "")
        XCTAssertFalse(machine.canUndo)

        // 2. Tap field while finalize hangs -> 2 s finishing timeout ends it cleanly and opens keyboard.
        await machine.tapButton()
        let session2 = try! XCTUnwrap(source.lastSession)
        let hangGate = SpeechTestGate()
        session2.onFinalizeAsync = { _ in
            await hangGate.wait()
        }
        session2.emit(.result(start: 0.0, end: 1.0, text: "kept on timeout", finalThrough: 0.0))
        await settleEvents()

        let stopTask = Task { await machine.tapField() }
        await sleeper.waitForSleep(SpeechMachine.finishingTimeout)
        XCTAssertEqual(machine.state, .finishing)
        XCTAssertEqual(machine.buttonAccessibilityLabel, "Finishing")
        // Tapping mic button while finishing does nothing.
        await machine.tapButton()
        XCTAssertEqual(machine.state, .finishing)

        sleeper.release(SpeechMachine.finishingTimeout)
        await hangGate.release()
        await stopTask.value
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(machine.draftText, "kept on timeout")
        XCTAssertEqual(machine.openKeyboardCount, 1)
    }

    func testSilenceFirst10sFailsAndSilenceAfterWordsStopsReadyAnd120sStopsReady() async {
        let sleeper = ControllableSleeper()
        let source = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "Test"),
            sleep: { try await sleeper.sleep($0) }
        )
        await machine.loadAvailability()

        // 1. 10 s with no word -> Failed (`Could not hear you` + `Try again`)
        await machine.tapButton()
        await sleeper.waitForSleep(SpeechMachine.silenceTimeout)
        sleeper.release(SpeechMachine.silenceTimeout)
        await settleEvents()
        XCTAssertEqual(machine.state, .failed)
        XCTAssertEqual(machine.statusLine?.message, "Could not hear you")
        XCTAssertEqual(machine.statusLine?.actionTitle, "Try again")

        // 2. Word arrives, then 10 s silence -> graceful stop to Ready (not Failed!)
        await machine.performStatusAction(.retryListening)
        let s2 = try! XCTUnwrap(source.lastSession)
        s2.onFinalize = { $0.finish() }
        s2.emit(.result(start: 0.0, end: 1.0, text: "hello", finalThrough: 1.0))
        await settleEvents()
        await sleeper.waitForSleep(SpeechMachine.silenceTimeout)
        sleeper.release(SpeechMachine.silenceTimeout)
        await settleEvents()
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(machine.draftText, "hello")

        // 3. 120 s max duration -> graceful stop to Ready
        await machine.tapButton()
        let s3 = try! XCTUnwrap(source.lastSession)
        s3.onFinalize = { $0.finish() }
        s3.emit(.result(start: 0.0, end: 1.0, text: "long", finalThrough: 1.0))
        await settleEvents()
        await sleeper.waitForSleep(SpeechMachine.maxSessionDuration)
        sleeper.release(SpeechMachine.maxSessionDuration)
        await settleEvents()
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(machine.draftText, "hello long")
    }

    func testInterruptionErrorAndByteLimitStopSafely() async {
        let source = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "Test"),
            exceedsDraftLimit: { $0.utf8.count >= 12 }
        )
        await machine.loadAvailability()

        // 1. System interruption (e.g. phone call) -> Ready, provisional words kept, no auto-restart.
        await machine.tapButton()
        let s1 = try! XCTUnwrap(source.lastSession)
        s1.emit(.result(start: 0.0, end: 1.0, text: "call", finalThrough: 0.0))
        await settleEvents()
        s1.emit(.interrupted)
        await settleEvents()
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(machine.draftText, "call")
        XCTAssertEqual(source.startCalls.count, 1)

        // 2. Recognition error -> Failed, provisional words kept.
        await machine.tapButton()
        let s2 = try! XCTUnwrap(source.lastSession)
        s2.emit(.result(start: 0.0, end: 1.0, text: "ok", finalThrough: 0.0))
        await settleEvents()
        s2.emit(.failed)
        await settleEvents()
        XCTAssertEqual(machine.state, .failed)
        XCTAssertEqual(machine.draftText, "call ok")

        // 3. Draft reaches byte limit -> stops immediately to Ready with text kept as shown.
        await machine.tapButton()
        let s3 = try! XCTUnwrap(source.lastSession)
        s3.emit(.result(start: 0.0, end: 1.0, text: "overflow", finalThrough: 0.0))
        await settleEvents()
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(machine.draftText, "call ok overflow")
        XCTAssertEqual(s3.cancelCount, 1)
    }

    func testLanguageSwitchWhileListeningKeepsWordsAndContinuesOrPromptsDownload() async {
        let source = FakeSpeechSource(
            hasMic: true,
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .installed, "en-US": .installed]
        )
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(botName: "Ops Bot", title: "中文问题")
        )
        await machine.loadAvailability()
        XCTAssertEqual(machine.selectedLanguage, .chinese)

        await machine.tapButton()
        XCTAssertTrue(machine.showsLanguagePicker)
        let s1 = try! XCTUnwrap(source.lastSession)
        s1.onFinalize = { $0.finish() }
        s1.emit(.result(start: 0.0, end: 1.0, text: "保留", finalThrough: 1.0))
        await settleEvents()

        // Switch to English while listening: ends Chinese session, starts English right behind it.
        await machine.switchLanguage(to: .english)
        XCTAssertEqual(s1.finalizeCount, 1)
        XCTAssertEqual(machine.selectedLanguage, .english)
        XCTAssertEqual(machine.state, .listening)
        XCTAssertEqual(source.startCalls.last?.locale.identifier, "en-US")
        let s2 = try! XCTUnwrap(source.lastSession)
        s2.onFinalize = { $0.finish() }
        s2.emit(.result(start: 0.0, end: 1.0, text: "preview-rfc-008", finalThrough: 1.0))
        await settleEvents()
        XCTAssertEqual(machine.draftText, "保留preview-rfc-008")

        // Switch back to Chinese when its model is now missing -> stops and shows download line.
        source.setStatus(.notInstalled, for: "zh-CN")
        await machine.switchLanguage(to: .chinese)
        XCTAssertEqual(s2.finalizeCount, 1)
        XCTAssertEqual(machine.state, .needsDownload(.chinese))
        XCTAssertEqual(machine.draftText, "保留preview-rfc-008")
    }

    func testUserEditClearsUndoAndDismissLeavesDraftForCaller() async {
        let source = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "Hello"),
            initialDraft: "Base"
        )
        await machine.loadAvailability()
        await machine.tapButton()
        let session = try! XCTUnwrap(source.lastSession)
        session.onFinalize = { $0.finish() }
        session.emit(.result(start: 0.0, end: 1.0, text: "spoken", finalThrough: 1.0))
        await settleEvents()

        await machine.stopForDismiss()
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(machine.draftText, "Base spoken", "Dismiss keeps draft until server confirms")
        XCTAssertTrue(machine.canUndo)

        // Next user edit clears Undo.
        machine.userEditedDraft("Base spoken!")
        XCTAssertFalse(machine.canUndo)
    }

    func testLeaveOrBackgroundStopsListeningAndIgnoresLateResults() async {
        let source = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "Hello"),
            initialDraft: "Saved"
        )
        await machine.loadAvailability()
        XCTAssertEqual(machine.keyboardDismissCount, 0)

        await machine.tapButton()
        XCTAssertEqual(machine.keyboardDismissCount, 1)
        let session = try! XCTUnwrap(source.lastSession)
        session.emit(.result(start: 0.0, end: 1.0, text: "draft words", finalThrough: 0.0))
        await settleEvents()

        await machine.stopForLeaveOrBackground()
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(machine.draftText, "Saved draft words")
        XCTAssertEqual(session.cancelCount, 1)

        session.emit(.result(start: 0.0, end: 2.0, text: "LATE_IGNORED", finalThrough: 2.0))
        await settleEvents()
        XCTAssertEqual(machine.draftText, "Saved draft words")
    }

    func testUndoAfterLanguageSwitchRemovesWholeSpokenTurn() async {
        let source = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "中文问题"),
            initialDraft: "已有"
        )
        await machine.loadAvailability()

        await machine.tapButton()
        let s1 = try! XCTUnwrap(source.lastSession)
        s1.onFinalize = { $0.finish() }
        s1.emit(.result(start: 0.0, end: 1.0, text: "中文", finalThrough: 1.0))
        await settleEvents()

        await machine.switchLanguage(to: .english)
        let s2 = try! XCTUnwrap(source.lastSession)
        s2.onFinalize = { $0.finish() }
        s2.emit(.result(start: 0.0, end: 1.0, text: "English", finalThrough: 1.0))
        await settleEvents()

        await machine.tapButton()
        XCTAssertEqual(machine.draftText, "已有中文English")
        XCTAssertTrue(machine.canUndo)

        machine.undoLastSpeech()
        XCTAssertEqual(machine.draftText, "已有")
        XCTAssertFalse(machine.canUndo)
    }

    func testAlreadyDownloadingStatusAttachesToDownloadAndDoubleTapDoesNotStartTwice() async {
        // 1. Model reporting `.downloading` attaches to download progress and settles to Ready.
        let downloadingSource = FakeSpeechSource(
            hasMic: true,
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .downloading, "en-US": .installed]
        )
        let machine1 = SpeechMachine(
            source: downloadingSource,
            question: SpeechQuestionContext(title: "中文问题")
        )
        await machine1.loadAvailability()
        await machine1.tapButton()
        XCTAssertEqual(machine1.state, .ready)
        XCTAssertEqual(downloadingSource.startCalls.count, 0)

        // 2. Concurrent rapid taps while permission check is pending start only one session.
        let authEntered = SpeechTestSignal()
        let authGate = SpeechTestGate()
        let gatedSource = GatedPermissionSpeechSource(
            locales: [zhCN, enUS],
            onPermission: {
                await authEntered.signal()
                await authGate.wait()
            }
        )
        let machine2 = SpeechMachine(
            source: gatedSource,
            question: SpeechQuestionContext(title: "Hello")
        )
        await machine2.loadAvailability()
        let first = Task { await machine2.tapButton() }
        await authEntered.wait()
        await machine2.tapButton()
        await authGate.release()
        await first.value
        XCTAssertEqual(gatedSource.startCount, 1)
        await machine2.stopForLeaveOrBackground()
    }

    func testStopDuringStartPreventsListening() async {
        // 1a-i: Leaving while permission prompt is awaiting must never call startRecognition.
        let permEntered = SpeechTestSignal()
        let permGate = SpeechTestGate()
        let source1 = FlexibleSpeechSource(
            locales: [zhCN, enUS],
            onRequestPermission: {
                await permEntered.signal()
                await permGate.wait()
                return .granted
            }
        )
        let m1 = SpeechMachine(source: source1, question: SpeechQuestionContext(title: "Hello"))
        await m1.loadAvailability()
        let tap1 = Task { await m1.tapButton() }
        await permEntered.wait()
        await m1.stopForLeaveOrBackground()
        await permGate.release()
        await tap1.value
        XCTAssertEqual(m1.state, .ready)
        XCTAssertEqual(source1.startCalls.count, 0)

        // 1a-ii: Leaving while startRecognition is awaiting must cancel the returned session immediately.
        let startEntered = SpeechTestSignal()
        let startGate = SpeechTestGate()
        let createdSession = FakeSpeechSession()
        let source2 = FlexibleSpeechSource(
            locales: [zhCN, enUS],
            onStartRecognition: { _, _ in
                await startEntered.signal()
                await startGate.wait()
                return createdSession
            }
        )
        let m2 = SpeechMachine(source: source2, question: SpeechQuestionContext(title: "Hello"))
        await m2.loadAvailability()
        let tap2 = Task { await m2.tapButton() }
        await startEntered.wait()
        await m2.stopForLeaveOrBackground()
        await startGate.release()
        await tap2.value
        XCTAssertEqual(m2.state, .ready)
        XCTAssertEqual(createdSession.cancelCount, 1)
    }

    func testAnswerDuringLanguageSwitchDoesNotStartNewLanguage() async {
        let source = FakeSpeechSource(
            hasMic: true,
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .installed, "en-US": .installed]
        )
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "中文问题")
        )
        await machine.loadAvailability()
        await machine.tapButton()
        let s1 = try! XCTUnwrap(source.lastSession)
        let finalizeEntered = SpeechTestSignal()
        let finalizeGate = SpeechTestGate()
        s1.onFinalizeAsync = { s in
            await finalizeEntered.signal()
            await finalizeGate.wait()
            s.finish()
        }
        s1.emit(.result(start: 0.0, end: 1.0, text: "已说", finalThrough: 0.0))
        await settleEvents()

        let switchTask = Task { await machine.switchLanguage(to: .english) }
        await finalizeEntered.wait()
        let sent = await machine.stopForAnswer()
        await finalizeGate.release()
        await switchTask.value

        XCTAssertEqual(sent, "已说")
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(source.startCalls.count, 1, "Answer during language switch must not start the new language")
    }

    func testTypingDuringStartIsPreservedWhenRecognitionStarts() async {
        let startEntered = SpeechTestSignal()
        let startGate = SpeechTestGate()
        let createdSession = FakeSpeechSession()
        let source = FlexibleSpeechSource(
            locales: [zhCN, enUS],
            onStartRecognition: { _, _ in
                await startEntered.signal()
                await startGate.wait()
                return createdSession
            }
        )
        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "Hello"),
            initialDraft: "First"
        )
        await machine.loadAvailability()
        let tap = Task { await machine.tapButton() }
        await startEntered.wait()

        // Owner types while startRecognition is still awaiting.
        machine.userEditedDraft("First typed")
        XCTAssertEqual(machine.draftText, "First typed")

        await startGate.release()
        await tap.value
        XCTAssertEqual(machine.state, .listening)

        // Spoken words append to the updated draft, never overwriting typed text.
        createdSession.emit(.result(start: 0.0, end: 1.0, text: "spoken", finalThrough: 1.0))
        await settleEvents()
        XCTAssertEqual(machine.draftText, "First typed spoken")

        await machine.stopForAnswer()
        XCTAssertEqual(machine.draftText, "First typed spoken")
        machine.undoLastSpeech()
        XCTAssertEqual(machine.draftText, "First typed")

        // Stopping immediately with no spoken words also keeps typed text intact.
        let startEntered2 = SpeechTestSignal()
        let startGate2 = SpeechTestGate()
        let session2 = FakeSpeechSession()
        let source2 = FlexibleSpeechSource(
            locales: [zhCN, enUS],
            onStartRecognition: { _, _ in
                await startEntered2.signal()
                await startGate2.wait()
                return session2
            }
        )
        let machine2 = SpeechMachine(
            source: source2,
            question: SpeechQuestionContext(title: "Hello"),
            initialDraft: "Base"
        )
        await machine2.loadAvailability()
        let tap2 = Task { await machine2.tapButton() }
        await startEntered2.wait()
        machine2.userEditedDraft("Base more")
        await startGate2.release()
        await tap2.value
        await machine2.stopForAnswer()
        XCTAssertEqual(machine2.draftText, "Base more")
    }

    func testStartRecognitionThrownErrorsMapToExpectedStates() async {
        struct GenericError: Error {}

        let cases: [(Error, SpeechMachine.State, Bool)] = [
            (SpeechStartError.permissionDenied(.speechRecognition), .noPermission(.speechRecognition), true),
            (SpeechStartError.modelNotInstalled, .needsDownload(.english), true),
            (SpeechStartError.unsupported, .ready, false),
            (SpeechStartError.failed, .failed, true),
            (GenericError(), .failed, true),
        ]

        for (error, expectedState, expectedVisible) in cases {
            let source = FlexibleSpeechSource(
                locales: [enUS],
                statuses: ["en-US": .installed],
                onStartRecognition: { _, _ in throw error }
            )
            let machine = SpeechMachine(
                source: source,
                question: SpeechQuestionContext(title: "Hello")
            )
            await machine.loadAvailability()
            XCTAssertTrue(machine.isVisible)
            await machine.tapButton()
            XCTAssertEqual(machine.state, expectedState)
            XCTAssertEqual(machine.isVisible, expectedVisible)
        }
    }

    func testLanguageUnsupportedAtTapFallsBackOrHidesButton() async {
        // 1. Chinese was supported at load, becomes unsupported at tap -> falls back to installed English.
        let source1 = FlexibleSpeechSource(
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .installed, "en-US": .installed]
        )
        let m1 = SpeechMachine(
            source: source1,
            question: SpeechQuestionContext(title: "中文问题")
        )
        await m1.loadAvailability()
        XCTAssertEqual(m1.selectedLanguage, .chinese)
        XCTAssertTrue(m1.availableLocales.hasBoth)

        source1.setStatus(.unsupported, for: "zh-CN")
        await m1.tapButton()
        XCTAssertEqual(m1.selectedLanguage, .english)
        XCTAssertEqual(m1.state, .listening)
        XCTAssertTrue(m1.isVisible)
        XCTAssertFalse(m1.availableLocales.hasBoth)
        XCTAssertEqual(source1.startCalls.last?.locale.identifier, "en-US")
        await m1.stopForLeaveOrBackground()

        // 2. Both languages become unsupported at tap -> button hides and stays Ready without starting.
        let source2 = FlexibleSpeechSource(
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .installed, "en-US": .installed]
        )
        let m2 = SpeechMachine(
            source: source2,
            question: SpeechQuestionContext(title: "中文问题")
        )
        await m2.loadAvailability()
        source2.setStatus(.unsupported, for: "zh-CN")
        source2.setStatus(.unsupported, for: "en-US")
        await m2.tapButton()
        XCTAssertEqual(m2.state, .ready)
        XCTAssertFalse(m2.isVisible)
        XCTAssertEqual(source2.startCalls.count, 0)
    }

    func testInterruptionWhileFinishingStopsImmediatelyAndPreventsLanguageSwitchRestart() async {
        // 1. Stream `.interrupted` arrives while finishing a manual Stop -> Ready immediately, words kept.
        let source1 = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        let m1 = SpeechMachine(source: source1, question: SpeechQuestionContext(title: "Hello"))
        await m1.loadAvailability()
        await m1.tapButton()
        let s1 = try! XCTUnwrap(source1.lastSession)
        let finalizeEntered1 = SpeechTestSignal()
        let finalizeGate1 = SpeechTestGate()
        s1.onFinalizeAsync = { s in
            await finalizeEntered1.signal()
            await finalizeGate1.wait()
            s.finish()
        }
        s1.emit(.result(start: 0.0, end: 1.0, text: "almost done", finalThrough: 0.0))
        await settleEvents()

        let stopTask = Task { await m1.tapButton() }
        await finalizeEntered1.wait()
        XCTAssertEqual(m1.state, .finishing)
        s1.emit(.interrupted)
        await settleEvents()
        XCTAssertEqual(m1.state, .ready)
        XCTAssertEqual(m1.draftText, "almost done")
        XCTAssertEqual(s1.cancelCount, 1)
        await finalizeGate1.release()
        await stopTask.value
        XCTAssertEqual(m1.state, .ready)
        XCTAssertEqual(source1.startCalls.count, 1)

        // 2. System interruption while finishing during a language switch must NOT start the new language.
        let source2 = FakeSpeechSource(hasMic: true, locales: [zhCN, enUS])
        let m2 = SpeechMachine(source: source2, question: SpeechQuestionContext(title: "中文问题"))
        await m2.loadAvailability()
        await m2.tapButton()
        let s2 = try! XCTUnwrap(source2.lastSession)
        let finalizeEntered2 = SpeechTestSignal()
        let finalizeGate2 = SpeechTestGate()
        s2.onFinalizeAsync = { s in
            await finalizeEntered2.signal()
            await finalizeGate2.wait()
            s.finish()
        }
        s2.emit(.result(start: 0.0, end: 1.0, text: "第一段", finalThrough: 0.0))
        await settleEvents()

        let switchTask = Task { await m2.switchLanguage(to: .english) }
        await finalizeEntered2.wait()
        XCTAssertEqual(m2.state, .finishing)
        await m2.handleSystemInterruption()
        await finalizeGate2.release()
        await switchTask.value
        XCTAssertEqual(m2.state, .ready)
        XCTAssertEqual(m2.draftText, "第一段")
        XCTAssertEqual(source2.startCalls.count, 1)
    }

    func testLeaveOrBackgroundDuringDownloadKeepsDownloadRunning() async {
        let source = FakeSpeechSource(
            hasMic: true,
            locales: [zhCN, enUS],
            statuses: ["zh-CN": .notInstalled, "en-US": .installed]
        )
        let gate = SpeechTestGate()
        let started = SpeechTestSignal()
        source.downloadOutcome = .succeed(progress: 0.35, onProgressSent: started, gate: gate)

        let machine = SpeechMachine(
            source: source,
            question: SpeechQuestionContext(title: "中文问题")
        )
        await machine.loadAvailability()
        await machine.tapButton()
        XCTAssertEqual(machine.state, .needsDownload(.chinese))

        let downloadTask = Task { await machine.performStatusAction(.download(.chinese)) }
        await started.wait()
        await settleEvents()
        XCTAssertEqual(machine.state, .downloading(.chinese, progress: 0.35))

        // Leaving or locking the phone must NOT cancel the download (only Cancel does).
        await machine.stopForLeaveOrBackground()
        XCTAssertEqual(source.cancelDownloadCount, 0)
        XCTAssertEqual(machine.state, .downloading(.chinese, progress: 0.35))

        await gate.release()
        await downloadTask.value
        XCTAssertEqual(machine.state, .ready)
        XCTAssertEqual(source.startCalls.count, 0, "Download completion must not auto-start listening")
    }

    private func settleEvents() async {
        for _ in 0..<8 {
            await Task.yield()
        }
    }
}

// MARK: - Fake SpeechSource and timers

private final class FakeSpeechSession: SpeechRecognitionSession, @unchecked Sendable {
    private let lock = NSLock()
    private let continuation: AsyncStream<SpeechRecognitionEvent>.Continuation
    let events: AsyncStream<SpeechRecognitionEvent>
    private var _finalizeCount = 0
    private var _cancelCount = 0
    var onFinalize: ((FakeSpeechSession) -> Void)?
    var onFinalizeAsync: (@Sendable (FakeSpeechSession) async -> Void)?

    var finalizeCount: Int { lock.withLock { _finalizeCount } }
    var cancelCount: Int { lock.withLock { _cancelCount } }

    init() {
        var captured: AsyncStream<SpeechRecognitionEvent>.Continuation!
        self.events = AsyncStream { captured = $0 }
        self.continuation = captured
    }

    func emit(_ event: SpeechRecognitionEvent) {
        continuation.yield(event)
    }

    func finish() {
        continuation.finish()
    }

    func finalizeAndFinish() async {
        let syncHandler: ((FakeSpeechSession) -> Void)? = lock.withLock {
            _finalizeCount += 1
            return onFinalize
        }
        let asyncHandler = lock.withLock { onFinalizeAsync }
        if let asyncHandler {
            await asyncHandler(self)
        } else if let syncHandler {
            syncHandler(self)
        } else {
            continuation.finish()
        }
    }

    func cancelAndFinishNow() async {
        lock.withLock { _cancelCount += 1 }
        continuation.finish()
    }
}

private final class FakeSpeechSource: SpeechSource, @unchecked Sendable {
    enum DownloadOutcome: Sendable {
        case instant
        case offline
        case failed
        case succeed(progress: Double, onProgressSent: SpeechTestSignal, gate: SpeechTestGate)
    }

    struct StartCall: Sendable {
        let locale: Locale
        let contextWords: [String]
    }

    private let lock = NSLock()
    private let hasMic: Bool
    private let locales: [Locale]
    private var statuses: [String: SpeechModelStatus]
    private var _permission: SpeechPermissionResult = .granted
    private var _downloadOutcome: DownloadOutcome = .instant
    private var _cancelDownloadCount = 0
    private var _startCalls: [StartCall] = []
    private var _lastSession: FakeSpeechSession?

    init(
        hasMic: Bool,
        locales: [Locale],
        statuses: [String: SpeechModelStatus] = ["zh-CN": .installed, "en-US": .installed]
    ) {
        self.hasMic = hasMic
        self.locales = locales
        self.statuses = statuses
    }

    var permission: SpeechPermissionResult {
        get { lock.withLock { _permission } }
        set { lock.withLock { _permission = newValue } }
    }

    var downloadOutcome: DownloadOutcome {
        get { lock.withLock { _downloadOutcome } }
        set { lock.withLock { _downloadOutcome = newValue } }
    }

    var cancelDownloadCount: Int { lock.withLock { _cancelDownloadCount } }
    var startCalls: [StartCall] { lock.withLock { _startCalls } }
    var lastSession: FakeSpeechSession? { lock.withLock { _lastSession } }

    func setStatus(_ status: SpeechModelStatus, for identifier: String) {
        lock.withLock { statuses[identifier] = status }
    }

    func hasMicrophoneHardware() -> Bool { hasMic }
    func supportedLocales() async -> [Locale] { locales }

    func modelStatus(for locale: Locale) async -> SpeechModelStatus {
        lock.withLock { statuses[locale.identifier] ?? .installed }
    }

    func requestPermission() async -> SpeechPermissionResult {
        lock.withLock { _permission }
    }

    func downloadModel(
        for locale: Locale,
        onProgress: @escaping @Sendable (Double) -> Void
    ) async throws {
        let outcome = lock.withLock { _downloadOutcome }
        switch outcome {
        case .instant:
            onProgress(1.0)
            lock.withLock { statuses[locale.identifier] = .installed }
        case .offline:
            throw SpeechDownloadError.offline
        case .failed:
            throw SpeechDownloadError.failed
        case .succeed(let progress, let signal, let gate):
            onProgress(progress)
            await signal.signal()
            await gate.wait()
            try Task.checkCancellation()
            onProgress(1.0)
            lock.withLock { statuses[locale.identifier] = .installed }
        }
    }

    func cancelDownload() async {
        lock.withLock { _cancelDownloadCount += 1 }
    }

    func startRecognition(
        locale: Locale,
        contextWords: [String]
    ) async throws -> any SpeechRecognitionSession {
        let session = FakeSpeechSession()
        lock.withLock {
            _startCalls.append(StartCall(locale: locale, contextWords: contextWords))
            _lastSession = session
        }
        return session
    }
}

private actor SpeechTestSignal {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var signaled = false

    func wait() async {
        if signaled { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func signal() {
        signaled = true
        let list = waiters
        waiters.removeAll()
        for waiter in list { waiter.resume() }
    }
}

private actor SpeechTestGate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var open = false

    func wait() async {
        if open { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func release() {
        open = true
        let list = waiters
        waiters.removeAll()
        for waiter in list { waiter.resume() }
    }
}

private final class ControllableSleeper: @unchecked Sendable {
    private let lock = NSLock()
    private var pending: [(id: UUID, duration: Duration, continuation: CheckedContinuation<Void, Error>)] = []
    private var observers: [(duration: Duration, continuation: CheckedContinuation<Void, Never>)] = []

    func sleep(_ duration: Duration) async throws {
        let id = UUID()
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                let matchedObservers: [CheckedContinuation<Void, Never>] = lock.withLock {
                    pending.append((id, duration, cont))
                    let matching = observers.filter { $0.duration == duration }.map(\.continuation)
                    observers.removeAll { $0.duration == duration }
                    return matching
                }
                for obs in matchedObservers { obs.resume() }
            }
        } onCancel: {
            let cancelled: CheckedContinuation<Void, Error>? = self.lock.withLock {
                guard let idx = self.pending.firstIndex(where: { $0.id == id }) else { return nil }
                return self.pending.remove(at: idx).continuation
            }
            cancelled?.resume(throwing: CancellationError())
        }
    }

    func waitForSleep(_ duration: Duration) async {
        await withCheckedContinuation { cont in
            let alreadyWaiting: Bool = lock.withLock {
                if pending.contains(where: { $0.duration == duration }) {
                    return true
                }
                observers.append((duration, cont))
                return false
            }
            if alreadyWaiting { cont.resume() }
        }
    }

    func release(_ duration: Duration) {
        let toResume: [CheckedContinuation<Void, Error>] = lock.withLock {
            let matches = pending.filter { $0.duration == duration }.map(\.continuation)
            pending.removeAll { $0.duration == duration }
            return matches
        }
        for cont in toResume { cont.resume() }
    }
}

private final class GatedPermissionSpeechSource: SpeechSource, @unchecked Sendable {
    private let lock = NSLock()
    private let locales: [Locale]
    private let onPermission: @Sendable () async -> Void
    private var _startCount = 0

    var startCount: Int { lock.withLock { _startCount } }

    init(locales: [Locale], onPermission: @escaping @Sendable () async -> Void) {
        self.locales = locales
        self.onPermission = onPermission
    }

    func hasMicrophoneHardware() -> Bool { true }
    func supportedLocales() async -> [Locale] { locales }
    func modelStatus(for locale: Locale) async -> SpeechModelStatus { .installed }
    func requestPermission() async -> SpeechPermissionResult {
        await onPermission()
        return .granted
    }
    func downloadModel(for locale: Locale, onProgress: @escaping @Sendable (Double) -> Void) async throws {}
    func cancelDownload() async {}
    func startRecognition(locale: Locale, contextWords: [String]) async throws -> any SpeechRecognitionSession {
        lock.withLock { _startCount += 1 }
        return FakeSpeechSession()
    }
}

private final class FlexibleSpeechSource: SpeechSource, @unchecked Sendable {
    struct StartCall: Sendable {
        let locale: Locale
        let contextWords: [String]
    }

    private let lock = NSLock()
    private let locales: [Locale]
    private var statuses: [String: SpeechModelStatus]
    private let onRequestPermission: (@Sendable () async -> SpeechPermissionResult)?
    private let onStartRecognition: (@Sendable (Locale, [String]) async throws -> any SpeechRecognitionSession)?
    private var _startCalls: [StartCall] = []

    var startCalls: [StartCall] { lock.withLock { _startCalls } }

    init(
        locales: [Locale],
        statuses: [String: SpeechModelStatus] = ["zh-CN": .installed, "en-US": .installed],
        onRequestPermission: (@Sendable () async -> SpeechPermissionResult)? = nil,
        onStartRecognition: (@Sendable (Locale, [String]) async throws -> any SpeechRecognitionSession)? = nil
    ) {
        self.locales = locales
        self.statuses = statuses
        self.onRequestPermission = onRequestPermission
        self.onStartRecognition = onStartRecognition
    }

    func setStatus(_ status: SpeechModelStatus, for identifier: String) {
        lock.withLock { statuses[identifier] = status }
    }

    func hasMicrophoneHardware() -> Bool { true }
    func supportedLocales() async -> [Locale] { locales }
    func modelStatus(for locale: Locale) async -> SpeechModelStatus {
        lock.withLock { statuses[locale.identifier] ?? .installed }
    }
    func requestPermission() async -> SpeechPermissionResult {
        if let onRequestPermission { return await onRequestPermission() }
        return .granted
    }
    func downloadModel(for locale: Locale, onProgress: @escaping @Sendable (Double) -> Void) async throws {}
    func cancelDownload() async {}
    func startRecognition(locale: Locale, contextWords: [String]) async throws -> any SpeechRecognitionSession {
        lock.withLock { _startCalls.append(StartCall(locale: locale, contextWords: contextWords)) }
        if let onStartRecognition {
            return try await onStartRecognition(locale, contextWords)
        }
        return FakeSpeechSession()
    }
}
