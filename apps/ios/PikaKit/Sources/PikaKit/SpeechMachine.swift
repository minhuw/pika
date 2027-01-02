import Foundation
import Observation

public enum SpeechPermissionDenial: Equatable, Sendable {
    case microphone
    case speechRecognition
}

public enum SpeechPermissionResult: Equatable, Sendable {
    case granted
    case denied(SpeechPermissionDenial)
}

public enum SpeechModelStatus: Equatable, Sendable {
    case unsupported
    case notInstalled
    case downloading
    case installed
}

public enum SpeechDownloadError: Error, Equatable, Sendable {
    case offline
    case cancelled
    case failed
}

public enum SpeechStartError: Error, Equatable, Sendable {
    case permissionDenied(SpeechPermissionDenial)
    case modelNotInstalled
    case unsupported
    case failed
}

public enum SpeechRecognitionEvent: Equatable, Sendable {
    case result(start: Double, end: Double, text: String, finalThrough: Double)
    case interrupted
    case failed
    case ended
}

/// One live on-device recognition session.
public protocol SpeechRecognitionSession: Sendable {
    var events: AsyncStream<SpeechRecognitionEvent> { get }
    func finalizeAndFinish() async
    func cancelAndFinishNow() async
}

/// Platform boundary for on-device speech (`LiveSpeechSource` on iOS, fake source in Mac tests).
public protocol SpeechSource: Sendable {
    func hasMicrophoneHardware() -> Bool
    func supportedLocales() async -> [Locale]
    func modelStatus(for locale: Locale) async -> SpeechModelStatus
    func requestPermission() async -> SpeechPermissionResult
    func downloadModel(
        for locale: Locale,
        onProgress: @escaping @Sendable (Double) -> Void
    ) async throws
    func cancelDownload() async
    func startRecognition(
        locale: Locale,
        contextWords: [String]
    ) async throws -> any SpeechRecognitionSession
}

public typealias SpeechSleep = @Sendable (Duration) async throws -> Void

/// Pure state machine driving the microphone button, language toggle, model download, timers,
/// interruption handling, provisional draft updates, and single-step Undo (`Voice input` + `A5`).
///
/// Speech only fills the draft. It never sends, and approving has no voice.
@MainActor
@Observable
public final class SpeechMachine {
    public enum State: Equatable, Sendable {
        case ready
        case listening
        case finishing
        case noPermission(SpeechPermissionDenial)
        case needsDownload(SpeechLanguage)
        case downloading(SpeechLanguage, progress: Double)
        case downloadFailed(SpeechLanguage, offline: Bool)
        case failed
    }

    public enum StatusAction: Equatable, Sendable {
        case openSettings
        case download(SpeechLanguage)
        case cancelDownload
        case retryDownload(SpeechLanguage)
        case retryListening
        case undo
    }

    public struct StatusLine: Equatable, Sendable {
        public let message: String
        public let actionTitle: String
        public let action: StatusAction
        public let progress: Double?

        public init(
            message: String,
            actionTitle: String,
            action: StatusAction,
            progress: Double? = nil
        ) {
            self.message = message
            self.actionTitle = actionTitle
            self.action = action
            self.progress = progress
        }
    }

    public static let maxSessionDuration: Duration = .seconds(120)
    public static let silenceTimeout: Duration = .seconds(10)
    public static let finishingTimeout: Duration = .seconds(2)

    public private(set) var isVisible = false
    public private(set) var availableLocales = AvailableSpeechLocales(chinese: nil, english: nil)
    public private(set) var selectedLanguage: SpeechLanguage = .english
    public private(set) var state: State = .ready
    public private(set) var draftText: String
    public private(set) var activeSpokenDraft: SpokenDraft?
    public private(set) var canUndo = false
    public private(set) var isRequestingPermission = false
    public private(set) var keyboardDismissCount = 0
    public private(set) var openKeyboardCount = 0

    /// Segments for rendering provisional words muted with a dotted underline while listening/finishing.
    public var displayedSegments: [SpokenDraftSegment] {
        if let activeSpokenDraft {
            return activeSpokenDraft.segments
        }
        return draftText.isEmpty ? [] : [SpokenDraftSegment(kind: .existing, text: draftText)]
    }

    /// True only while listening (or finishing) and both Chinese and English are available on device.
    public var showsLanguagePicker: Bool {
        availableLocales.hasBoth && (state == .listening || state == .finishing)
    }

    /// True while the text field should refuse keyboard typing (tapping into it stops listening first).
    public var isFieldLockedForSpeech: Bool {
        state == .listening || state == .finishing
    }

    /// VoiceOver label of the round microphone button, matching the "States" table word for word.
    public var buttonAccessibilityLabel: String {
        switch state {
        case .ready, .failed:
            return "Speak your answer"
        case .listening:
            return "Stop listening"
        case .finishing:
            return "Finishing"
        case .noPermission(.microphone):
            return "Speak your answer, microphone access is off"
        case .noPermission(.speechRecognition):
            return "Speak your answer, speech recognition is off"
        case .needsDownload, .downloadFailed:
            return "Speak your answer, download needed"
        case .downloading:
            return "Downloading speech"
        }
    }

    /// The single status-and-action line under the answer field, or nil when nothing needs saying.
    public var statusLine: StatusLine? {
        switch state {
        case .ready:
            guard canUndo else { return nil }
            return StatusLine(message: "", actionTitle: "Undo", action: .undo)
        case .listening, .finishing:
            return nil
        case .noPermission(.microphone):
            return StatusLine(
                message: "Microphone access is off",
                actionTitle: "Open Settings",
                action: .openSettings
            )
        case .noPermission(.speechRecognition):
            return StatusLine(
                message: "Speech recognition is off",
                actionTitle: "Open Settings",
                action: .openSettings
            )
        case .needsDownload(let language):
            return StatusLine(
                message: "\(language.englishName) speech is not downloaded",
                actionTitle: "Download",
                action: .download(language)
            )
        case .downloading(let language, let progress):
            let pct = Int((max(0, min(1, progress)) * 100).rounded())
            return StatusLine(
                message: "Downloading \(language.englishName) speech, \(pct)%",
                actionTitle: "Cancel",
                action: .cancelDownload,
                progress: max(0, min(1, progress))
            )
        case .downloadFailed(let language, let offline):
            return StatusLine(
                message: offline ? "Offline. Could not download" : "Could not download",
                actionTitle: "Try again",
                action: .retryDownload(language)
            )
        case .failed:
            return StatusLine(
                message: "Could not hear you",
                actionTitle: "Try again",
                action: .retryListening
            )
        }
    }

    private let source: any SpeechSource
    private let question: SpeechQuestionContext
    private let inboxBotNames: [String]
    private let exceedsDraftLimit: @Sendable (String) -> Bool
    private let sleep: SpeechSleep
    private let onDraftChanged: @MainActor (String) -> Void

    private var sessionGeneration = 0
    private var stopToken = 0
    private var activeSession: (any SpeechRecognitionSession)?
    private var eventTask: Task<Void, Never>?
    private var maxDurationTask: Task<Void, Never>?
    private var silenceTask: Task<Void, Never>?
    private var downloadTask: Task<Void, Never>?
    private var heardAnyWordInSession = false
    private var undoPreviousDraft: String?
    private var undoAnchorBeforeSwitch: String?
    private var lastSpokenEndUTF16Offset: Int?
    private var isStarting = false
    private var isStoppingGracefully = false
    private var isDemoSeeded = false
    private var hasLoadedAvailability = false

    public init(
        source: any SpeechSource,
        question: SpeechQuestionContext = SpeechQuestionContext(),
        inboxBotNames: [String] = [],
        initialDraft: String = "",
        exceedsDraftLimit: @escaping @Sendable (String) -> Bool = { _ in false },
        sleep: @escaping SpeechSleep = { try await Task.sleep(for: $0) },
        onDraftChanged: @escaping @MainActor (String) -> Void = { _ in }
    ) {
        self.source = source
        self.question = question
        self.inboxBotNames = inboxBotNames
        self.draftText = initialDraft
        self.exceedsDraftLimit = exceedsDraftLimit
        self.sleep = sleep
        self.onDraftChanged = onDraftChanged
    }

    /// Demo-only initializer for visual screenshots in Debug builds.
    public func seedDemo(
        isVisible: Bool = true,
        availableLocales: AvailableSpeechLocales = AvailableSpeechLocales(
            chinese: Locale(identifier: "zh-CN"),
            english: Locale(identifier: "en-US")
        ),
        selectedLanguage: SpeechLanguage = .chinese,
        state: State,
        draftText: String,
        spokenDraft: SpokenDraft? = nil,
        canUndo: Bool = false
    ) {
        self.isDemoSeeded = true
        self.isVisible = isVisible
        self.availableLocales = availableLocales
        self.selectedLanguage = selectedLanguage
        self.state = state
        self.draftText = draftText
        self.activeSpokenDraft = spokenDraft
        self.canUndo = canUndo
    }

    /// Checked when the question opens: picks `zh-CN` / `en`, excludes `.unsupported` modules,
    /// checks microphone hardware, and chooses the initial language from the question title.
    public func loadAvailability() async {
        guard !isDemoSeeded else { return }
        guard source.hasMicrophoneHardware() else {
            availableLocales = AvailableSpeechLocales(chinese: nil, english: nil)
            isVisible = false
            hasLoadedAvailability = true
            return
        }
        let supported = await source.supportedLocales()
        var locales = AvailableSpeechLocales.select(from: supported)
        if let zh = locales.chinese, await source.modelStatus(for: zh) == .unsupported {
            locales = locales.removing(.chinese)
        }
        if let en = locales.english, await source.modelStatus(for: en) == .unsupported {
            locales = locales.removing(.english)
        }
        availableLocales = locales
        isVisible = locales.hasAny
        if !hasLoadedAvailability || locales.locale(for: selectedLanguage) == nil {
            if let initial = SpeechLanguageSelector.initialLanguage(
                questionTitle: question.title,
                available: locales
            ) {
                selectedLanguage = initial
            }
        }
        hasLoadedAvailability = true
    }

    /// Called when the user types or edits the draft with the keyboard.
    public func userEditedDraft(_ newText: String) {
        guard !isFieldLockedForSpeech else { return }
        if newText != draftText {
            draftText = newText
            clearUndo()
        }
    }

    /// Main microphone button tap.
    /// `insertionOffsetUTF16`: cursor position (or end of selection) when the field had focus; nil if unfocused.
    public func tapButton(insertionOffsetUTF16: Int? = nil) async {
        switch state {
        case .ready, .failed, .noPermission:
            keyboardDismissCount += 1
            await startFlow(insertionOffsetUTF16: insertionOffsetUTF16, keepUndoAnchor: false)
        case .listening:
            await stopGracefully(targetState: .ready)
        case .finishing, .downloading:
            return
        case .needsDownload(let language), .downloadFailed(let language, _):
            await startDownload(for: language)
        }
    }

    /// Tapping into the text field while listening stops recognition like the stop button,
    /// then opens the keyboard.
    public func tapField() async {
        guard state == .listening else { return }
        await stopGracefully(targetState: .ready)
        openKeyboardCount += 1
    }

    /// Triggers the action on the single line under the text field (`Download`, `Cancel`, `Try again`, `Undo`).
    /// (`Open Settings` is handled by the view opening `UIApplication.openSettingsURLString`.)
    public func performStatusAction(_ action: StatusAction, insertionOffsetUTF16: Int? = nil) async {
        switch action {
        case .openSettings:
            return
        case .download(let language), .retryDownload(let language):
            await startDownload(for: language)
        case .cancelDownload:
            await cancelDownload()
        case .retryListening:
            keyboardDismissCount += 1
            await startFlow(insertionOffsetUTF16: insertionOffsetUTF16, keepUndoAnchor: false)
        case .undo:
            undoLastSpeech()
        }
    }

    /// Removes all words added by the last speech session in one step.
    public func undoLastSpeech() {
        guard state == .ready, let previous = undoPreviousDraft else { return }
        clearUndo()
        setDraft(previous)
    }

    /// Switches between `中文` and `English` while the question is open.
    /// If currently listening, finishes the running session first, keeps words already in the draft,
    /// and starts recognition in the new language directly behind them (or shows download if missing).
    public func switchLanguage(to language: SpeechLanguage) async {
        guard language != selectedLanguage, availableLocales.locale(for: language) != nil else { return }
        let token = stopToken
        let wasListening = state == .listening
        selectedLanguage = language

        if wasListening {
            let previousAnchor = undoAnchorBeforeSwitch ?? activeSpokenDraft?.originalDraft ?? draftText
            await stopGracefully(targetState: .ready)
            guard token == stopToken else {
                undoAnchorBeforeSwitch = nil
                return
            }
            let nextOffset = lastSpokenEndUTF16Offset.map { min($0, draftText.utf16.count) }
            undoAnchorBeforeSwitch = previousAnchor
            await startFlow(insertionOffsetUTF16: nextOffset, keepUndoAnchor: true)
            if state != .listening {
                undoAnchorBeforeSwitch = nil
            }
            return
        }

        if case .needsDownload = state {
            if let locale = availableLocales.locale(for: language) {
                let status = await source.modelStatus(for: locale)
                guard token == stopToken, selectedLanguage == language else { return }
                state = status == .installed ? .ready : .needsDownload(language)
            }
        } else if case .downloadFailed = state {
            if let locale = availableLocales.locale(for: language) {
                let status = await source.modelStatus(for: locale)
                guard token == stopToken, selectedLanguage == language else { return }
                state = status == .installed ? .ready : .needsDownload(language)
            }
        }
    }

    /// Called when the owner taps `Answer`: stops immediately (`cancelAndFinishNow`), throws away
    /// any late results, keeps provisional words exactly as shown, and returns that exact draft text.
    @discardableResult
    public func stopForAnswer() async -> String {
        await stopImmediately(targetState: .ready)
        return draftText
    }

    /// Called when the owner taps `Dismiss`: same immediate stop; caller deletes draft only on confirmation.
    public func stopForDismiss() async {
        await stopImmediately(targetState: .ready)
    }

    /// Called on leaving the screen, entering background, or when the item closes on a new load.
    /// Does not cancel a model download; downloads cancel only on `Cancel`.
    public func stopForLeaveOrBackground() async {
        guard !isDemoSeeded else { return }
        await stopImmediately(targetState: .ready)
    }

    /// Called when the audio session or capture session is interrupted by the system (e.g. phone call).
    public func handleSystemInterruption() async {
        guard state == .listening || state == .finishing || isStarting else { return }
        await stopImmediately(targetState: .ready)
    }

    /// Awaits active download or event tasks (for deterministic Mac tests).
    public func waitForIdleTasks() async {
        await downloadTask?.value
        await eventTask?.value
    }

    // MARK: - Internal state machine

    private func startFlow(insertionOffsetUTF16: Int?, keepUndoAnchor: Bool) async {
        guard !isStarting, isVisible, let locale = availableLocales.locale(for: selectedLanguage) else { return }
        isStarting = true
        defer { isStarting = false }

        let token = stopToken
        let draftAtTap = draftText

        isRequestingPermission = true
        let permission = await source.requestPermission()
        isRequestingPermission = false
        guard token == stopToken else { return }
        switch permission {
        case .granted:
            break
        case .denied(let denial):
            state = .noPermission(denial)
            return
        }

        let modelStatus = await source.modelStatus(for: locale)
        guard token == stopToken else { return }
        switch modelStatus {
        case .unsupported:
            availableLocales = availableLocales.removing(selectedLanguage)
            isVisible = availableLocales.hasAny
            if let fallback = availableLocales.locale(for: selectedLanguage.other) {
                selectedLanguage = selectedLanguage.other
                let fallbackStatus = await source.modelStatus(for: fallback)
                guard token == stopToken else { return }
                if fallbackStatus == .notInstalled {
                    state = .needsDownload(selectedLanguage)
                    return
                }
                if fallbackStatus == .downloading {
                    await startDownload(for: selectedLanguage)
                    return
                }
                if fallbackStatus != .installed {
                    if fallbackStatus == .unsupported {
                        availableLocales = availableLocales.removing(selectedLanguage)
                        isVisible = availableLocales.hasAny
                    }
                    state = .ready
                    return
                }
            } else {
                state = .ready
                return
            }
        case .notInstalled:
            state = .needsDownload(selectedLanguage)
            return
        case .downloading:
            await startDownload(for: selectedLanguage)
            return
        case .installed:
            break
        }

        guard let effectiveLocale = availableLocales.locale(for: selectedLanguage) else { return }

        // Already at byte limit before speaking: stay ready without starting capture.
        if exceedsDraftLimit(draftText) {
            state = .ready
            return
        }

        let words = ContextWords.contextWords(botNames: inboxBotNames, question: question)

        sessionGeneration += 1
        let gen = sessionGeneration
        heardAnyWordInSession = false

        let session: any SpeechRecognitionSession
        do {
            session = try await source.startRecognition(locale: effectiveLocale, contextWords: words)
        } catch let error as SpeechStartError {
            guard token == stopToken else { return }
            switch error {
            case .permissionDenied(let denial):
                state = .noPermission(denial)
            case .modelNotInstalled:
                state = .needsDownload(selectedLanguage)
            case .unsupported:
                availableLocales = availableLocales.removing(selectedLanguage)
                isVisible = availableLocales.hasAny
                state = .ready
            case .failed:
                state = .failed
            }
            return
        } catch {
            guard token == stopToken else { return }
            state = .failed
            return
        }

        guard token == stopToken, gen == sessionGeneration else {
            await session.cancelAndFinishNow()
            return
        }

        // Copy draft AFTER startRecognition has returned so anything typed during start is kept.
        if exceedsDraftLimit(draftText) {
            await session.cancelAndFinishNow()
            state = .ready
            return
        }
        let currentDraft = draftText
        let effectiveOffset: Int? = (currentDraft == draftAtTap) ? insertionOffsetUTF16 : nil
        let priorDraft = keepUndoAnchor ? (undoAnchorBeforeSwitch ?? currentDraft) : currentDraft
        if !keepUndoAnchor {
            clearUndo()
        }
        undoAnchorBeforeSwitch = priorDraft
        let spoken = SpokenDraft(draft: currentDraft, insertionOffsetUTF16: effectiveOffset)

        activeSession = session
        activeSpokenDraft = spoken
        state = .listening
        startSessionTimers(generation: gen)
        startEventConsumer(session: session, generation: gen)
    }

    private func startDownload(for language: SpeechLanguage) async {
        guard let locale = availableLocales.locale(for: language) else { return }
        if case .downloading = state { return }
        state = .downloading(language, progress: 0)

        let task = Task { [weak self] in
            guard let self else { return }
            do {
                try await self.source.downloadModel(for: locale) { [weak self] fraction in
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        if case .downloading(let activeLang, _) = self.state, activeLang == language {
                            self.state = .downloading(language, progress: max(0, min(1, fraction)))
                        }
                    }
                }
                guard !Task.isCancelled else { return }
                if case .downloading(let activeLang, _) = self.state, activeLang == language {
                    // "Then Ready; listening does not start by itself"
                    self.state = .ready
                }
            } catch let error as SpeechDownloadError {
                guard !Task.isCancelled else { return }
                switch error {
                case .cancelled:
                    self.state = .needsDownload(language)
                case .offline:
                    self.state = .downloadFailed(language, offline: true)
                case .failed:
                    self.state = .downloadFailed(language, offline: false)
                }
            } catch is CancellationError {
                self.state = .needsDownload(language)
            } catch {
                self.state = .downloadFailed(language, offline: false)
            }
        }
        downloadTask = task
        await task.value
        downloadTask = nil
    }

    private func cancelDownload() async {
        guard case .downloading(let language, _) = state else { return }
        downloadTask?.cancel()
        downloadTask = nil
        await source.cancelDownload()
        state = .needsDownload(language)
    }

    private func startSessionTimers(generation: Int) {
        maxDurationTask?.cancel()
        maxDurationTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await self.sleep(Self.maxSessionDuration)
            } catch {
                return
            }
            guard !Task.isCancelled, self.sessionGeneration == generation, self.state == .listening else {
                return
            }
            await self.stopGracefully(targetState: .ready)
        }
        resetSilenceTimer(generation: generation)
    }

    private func resetSilenceTimer(generation: Int) {
        silenceTask?.cancel()
        silenceTask = Task { [weak self] in
            guard let self else { return }
            do {
                try await self.sleep(Self.silenceTimeout)
            } catch {
                return
            }
            guard !Task.isCancelled, self.sessionGeneration == generation, self.state == .listening else {
                return
            }
            if self.heardAnyWordInSession {
                await self.stopGracefully(targetState: .ready)
            } else {
                await self.stopImmediately(targetState: .failed)
            }
        }
    }

    private func startEventConsumer(session: any SpeechRecognitionSession, generation: Int) {
        eventTask?.cancel()
        eventTask = Task { [weak self] in
            for await event in session.events {
                guard let self else { return }
                await self.handleEvent(event, generation: generation)
                if self.sessionGeneration != generation {
                    return
                }
            }
            guard let self, self.sessionGeneration == generation else { return }
            await self.handleEvent(.ended, generation: generation)
        }
    }

    private func handleEvent(_ event: SpeechRecognitionEvent, generation: Int) async {
        guard generation == sessionGeneration else { return }
        guard state == .listening || state == .finishing else { return }

        switch event {
        case .result(let start, let end, let text, let finalThrough):
            guard var spoken = activeSpokenDraft else { return }
            let previousText = spoken.text
            spoken.apply(start: start, end: end, text: text, finalThrough: finalThrough)
            activeSpokenDraft = spoken
            let updatedText = spoken.text
            if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || updatedText != previousText {
                heardAnyWordInSession = true
                if state == .listening {
                    resetSilenceTimer(generation: generation)
                }
            }
            if updatedText != draftText {
                setDraft(updatedText)
            }
            if exceedsDraftLimit(updatedText) {
                await stopImmediately(targetState: .ready)
            }

        case .interrupted:
            await stopImmediately(targetState: .ready)

        case .failed:
            await stopImmediately(targetState: .failed)

        case .ended:
            if state == .finishing {
                finishCurrentSession(targetState: .ready, generation: generation)
            } else if state == .listening {
                let target: State = heardAnyWordInSession ? .ready : .failed
                await stopImmediately(targetState: target)
            }
        }
    }

    /// Graceful stop (`finalizeAndFinish`, wait at most 2 s for final words; the rest stays as shown).
    private func stopGracefully(targetState: State) async {
        guard state == .listening, !isStoppingGracefully, let session = activeSession else { return }
        isStoppingGracefully = true
        defer { isStoppingGracefully = false }

        let gen = sessionGeneration
        cancelSessionTimers()
        state = .finishing

        let finalizeTask = Task {
            await session.finalizeAndFinish()
        }
        let existingEventTask = eventTask
        let timeoutTask = Task { [weak self, sleep] in
            do {
                try await sleep(Self.finishingTimeout)
            } catch {
                return
            }
            finalizeTask.cancel()
            await self?.forceFinishAfterTimeout(
                generation: gen,
                session: session,
                targetState: targetState
            )
        }

        await finalizeTask.value
        if sessionGeneration == gen {
            await existingEventTask?.value
        }
        timeoutTask.cancel()

        if sessionGeneration == gen {
            sessionGeneration += 1
            await session.cancelAndFinishNow()
            finalizeAfterSession(targetState: targetState)
        }
    }

    private func forceFinishAfterTimeout(
        generation: Int,
        session: any SpeechRecognitionSession,
        targetState: State
    ) async {
        guard sessionGeneration == generation else { return }
        sessionGeneration += 1
        eventTask?.cancel()
        eventTask = nil
        await session.cancelAndFinishNow()
        finalizeAfterSession(targetState: targetState)
    }

    /// Immediate stop (`cancelAndFinishNow`): provisional words stay as shown at the tap and any
    /// later results are discarded immediately.
    private func stopImmediately(targetState: State) async {
        stopToken += 1
        guard state == .listening || state == .finishing || activeSession != nil else {
            if state != targetState && targetState == .failed {
                state = .failed
            }
            return
        }
        sessionGeneration += 1
        cancelSessionTimers()
        let session = activeSession
        activeSession = nil
        eventTask?.cancel()
        eventTask = nil
        if let session {
            await session.cancelAndFinishNow()
        }
        finalizeAfterSession(targetState: targetState)
    }

    private func finishCurrentSession(targetState: State, generation: Int) {
        guard generation == sessionGeneration else { return }
        sessionGeneration += 1
        cancelSessionTimers()
        activeSession = nil
        eventTask?.cancel()
        eventTask = nil
        finalizeAfterSession(targetState: targetState)
    }

    private func finalizeAfterSession(targetState: State) {
        if var spoken = activeSpokenDraft {
            spoken.freezeAllAsFinal()
            lastSpokenEndUTF16Offset = spoken.endOfSpokenUTF16Offset
            let finalText = spoken.text
            let anchor = undoAnchorBeforeSwitch ?? spoken.originalDraft
            activeSpokenDraft = nil
            if finalText != draftText {
                setDraft(finalText)
            }
            if finalText != anchor {
                undoPreviousDraft = anchor
                canUndo = true
            }
        }
        activeSession = nil
        eventTask?.cancel()
        eventTask = nil
        state = targetState
    }

    private func cancelSessionTimers() {
        maxDurationTask?.cancel()
        maxDurationTask = nil
        silenceTask?.cancel()
        silenceTask = nil
    }

    private func setDraft(_ text: String) {
        draftText = text
        onDraftChanged(text)
    }

    private func clearUndo() {
        undoPreviousDraft = nil
        undoAnchorBeforeSwitch = nil
        canUndo = false
    }
}
