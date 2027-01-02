import AVFAudio
import AVFoundation
import CoreMedia
import Foundation
import Speech

/// Live on-device speech recognition (`DictationTranscriber` + `SpeechAnalyzer` +
/// `CaptureInputSequenceProvider` + `AssetInventory`).
///
/// Privacy invariants:
/// - On-device only: if a language model is not installed, reports `.notInstalled` / downloads via
///   `AssetInventory` instead of sending audio to any server.
/// - Never writes audio to disk, never logs audio or recognised text, and never calls
///   `SFSpeechRecognizer.requestAuthorization`.
final class LiveSpeechSource: SpeechSource, @unchecked Sendable {
    private static let audioSessions = AudioSessionTracker()

    private let downloadState = DownloadController()

    func hasMicrophoneHardware() -> Bool {
        AVCaptureDevice.default(.microphone, for: .audio, position: .unspecified) != nil
    }

    func supportedLocales() async -> [Locale] {
        await DictationTranscriber.supportedLocales
    }

    func modelStatus(for locale: Locale) async -> SpeechModelStatus {
        let transcriber = DictationTranscriber(locale: locale, preset: .progressiveShortDictation)
        switch await AssetInventory.status(forModules: [transcriber]) {
        case .unsupported:
            return .unsupported
        case .supported:
            return .notInstalled
        case .downloading:
            return .downloading
        case .installed:
            return .installed
        @unknown default:
            return .unsupported
        }
    }

    func requestPermission() async -> SpeechPermissionResult {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return .granted
        case .notDetermined:
            let granted = await AVCaptureDevice.requestAccess(for: .audio)
            return granted ? .granted : .denied(.microphone)
        case .denied, .restricted:
            return .denied(.microphone)
        @unknown default:
            return .denied(.microphone)
        }
    }

    func downloadModel(
        for locale: Locale,
        onProgress: @escaping @Sendable (Double) -> Void
    ) async throws {
        let reserved = await AssetInventory.reservedLocales
        let targetBCP47 = locale.identifier(.bcp47)
        if !reserved.contains(where: { $0.identifier(.bcp47) == targetBCP47 }) {
            if reserved.count >= AssetInventory.maximumReservedLocales {
                for existing in reserved where existing.identifier(.bcp47) != targetBCP47 {
                    _ = await AssetInventory.release(reservedLocale: existing)
                    break
                }
            }
            do {
                _ = try await AssetInventory.reserve(locale: locale)
            } catch {
                throw Self.classifyDownloadError(error)
            }
        }

        let transcriber = DictationTranscriber(locale: locale, preset: .progressiveShortDictation)
        let request: AssetInstallationRequest?
        do {
            request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber])
        } catch {
            throw Self.classifyDownloadError(error)
        }
        guard let request else {
            onProgress(1.0)
            return
        }

        await downloadState.set(request)
        let progress = request.progress
        let observation = progress.observe(\.fractionCompleted, options: [.initial, .new]) { observed, _ in
            onProgress(observed.fractionCompleted)
        }
        defer {
            observation.invalidate()
            Task { await self.downloadState.clear(request) }
        }

        do {
            try await request.downloadAndInstall()
            onProgress(1.0)
        } catch {
            if progress.isCancelled || Task.isCancelled {
                throw SpeechDownloadError.cancelled
            }
            throw Self.classifyDownloadError(error)
        }
    }

    func cancelDownload() async {
        await downloadState.cancelCurrent()
    }

    func startRecognition(
        locale: Locale,
        contextWords: [String]
    ) async throws -> any SpeechRecognitionSession {
        guard let device = AVCaptureDevice.default(.microphone, for: .audio, position: .unspecified) else {
            throw SpeechStartError.unsupported
        }

        let transcriber = DictationTranscriber(locale: locale, preset: .progressiveShortDictation)
        let status = await AssetInventory.status(forModules: [transcriber])
        switch status {
        case .unsupported:
            throw SpeechStartError.unsupported
        case .supported, .downloading:
            throw SpeechStartError.modelNotInstalled
        case .installed:
            break
        @unknown default:
            throw SpeechStartError.unsupported
        }

        let audioSession = AVAudioSession.sharedInstance()
        let audioToken = UUID()
        do {
            try audioSession.setCategory(.record, mode: .measurement, options: [.allowBluetoothHFP])
            try audioSession.setActive(true)
            Self.claimAudioSession(token: audioToken)
        } catch {
            throw SpeechStartError.failed
        }

        let provider: CaptureInputSequenceProvider
        do {
            provider = try await CaptureInputSequenceProvider.providerWithSession(
                from: device,
                compatibleWith: [transcriber]
            )
        } catch {
            Self.deactivateAudioSession(token: audioToken)
            throw Self.classifyStartError(error)
        }

        let analyzer = SpeechAnalyzer(modules: [transcriber])
        if !contextWords.isEmpty {
            let context = AnalysisContext()
            context.contextualStrings[.general] = contextWords
            try? await analyzer.setContext(context)
        }

        let session = LiveSpeechSession(
            provider: provider,
            analyzer: analyzer,
            transcriber: transcriber,
            audioSessionToken: audioToken
        )
        do {
            try await session.start()
        } catch {
            await session.cancelAndFinishNow()
            throw Self.classifyStartError(error)
        }
        return session
    }

    fileprivate static func claimAudioSession(token: UUID) {
        audioSessions.claim(token: token)
    }

    fileprivate static func deactivateAudioSession(token: UUID) {
        if audioSessions.release(token: token) {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }

    private static func classifyDownloadError(_ error: Error) -> SpeechDownloadError {
        if error is CancellationError { return .cancelled }
        if isOfflineError(error) { return .offline }
        let nsError = error as NSError
        if nsError.domain == NSCocoaErrorDomain && nsError.code == NSUserCancelledError {
            return .cancelled
        }
        return .failed
    }

    private static func classifyStartError(_ error: Error) -> SpeechStartError {
        let nsError = error as NSError
        let domain = nsError.domain.lowercased()
        if domain.contains("speech") || domain.contains("siri") {
            let desc = nsError.localizedDescription.lowercased()
            if desc.contains("permission") || desc.contains("authoriz") || desc.contains("denied") {
                return .permissionDenied(.speechRecognition)
            }
        }
        return .failed
    }

    private static func isOfflineError(_ error: Error) -> Bool {
        if let urlError = error as? URLError, PikaHTTP.isOffline(urlError) {
            return true
        }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain {
            let code = URLError.Code(rawValue: nsError.code)
            if PikaHTTP.isOffline(URLError(code)) {
                return true
            }
        }
        if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error {
            return isOfflineError(underlying)
        }
        return false
    }
}

private final class AudioSessionTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var activeToken: UUID?

    func claim(token: UUID) {
        lock.withLock {
            activeToken = token
        }
    }

    func release(token: UUID) -> Bool {
        lock.withLock {
            guard activeToken == token else { return false }
            activeToken = nil
            return true
        }
    }
}

private actor DownloadController {
    private var current: AssetInstallationRequest?

    func set(_ request: AssetInstallationRequest) {
        current = request
    }

    func clear(_ request: AssetInstallationRequest) {
        if current === request {
            current = nil
        }
    }

    func cancelCurrent() {
        current?.progress.cancel()
        current = nil
    }
}

private final class LiveSpeechSession: SpeechRecognitionSession, @unchecked Sendable {
    let events: AsyncStream<SpeechRecognitionEvent>
    private let continuation: AsyncStream<SpeechRecognitionEvent>.Continuation
    private let lock = NSLock()
    private let audioSessionToken: UUID
    private var provider: CaptureInputSequenceProvider?
    private var analyzer: SpeechAnalyzer?
    private var transcriber: DictationTranscriber?
    private var resultsTask: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private var cleanedUp = false

    init(
        provider: CaptureInputSequenceProvider,
        analyzer: SpeechAnalyzer,
        transcriber: DictationTranscriber,
        audioSessionToken: UUID
    ) {
        var captured: AsyncStream<SpeechRecognitionEvent>.Continuation!
        self.events = AsyncStream { captured = $0 }
        self.continuation = captured
        self.audioSessionToken = audioSessionToken
        self.provider = provider
        self.analyzer = analyzer
        self.transcriber = transcriber
    }

    func start() async throws {
        guard let provider = lock.withLock({ self.provider }),
              let analyzer = lock.withLock({ self.analyzer }),
              let transcriber = lock.withLock({ self.transcriber })
        else { return }

        installInterruptionObservers(captureSession: provider.captureSession)
        startResultsTask(transcriber: transcriber)

        let captureSession = UncheckedSendable(value: provider.captureSession)
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                captureSession.value.startRunning()
                cont.resume()
            }
        }

        try await analyzer.start(inputSequence: provider.analyzerInputs)
    }

    func finalizeAndFinish() async {
        let state: (CaptureInputSequenceProvider?, SpeechAnalyzer?, Task<Void, Never>?) = lock.withLock {
            (provider, analyzer, resultsTask)
        }
        if let captureSession = state.0?.captureSession {
            await stopCaptureSession(captureSession)
        }
        if let analyzer = state.1 {
            try? await analyzer.finalizeAndFinishThroughEndOfInput()
        }
        await state.2?.value
        releaseResources()
    }

    func cancelAndFinishNow() async {
        let state: (CaptureInputSequenceProvider?, SpeechAnalyzer?, Task<Void, Never>?) = lock.withLock {
            let existing = (provider, analyzer, resultsTask)
            resultsTask = nil
            return existing
        }
        state.2?.cancel()
        if let captureSession = state.0?.captureSession {
            await stopCaptureSession(captureSession)
        }
        if let analyzer = state.1 {
            await analyzer.cancelAndFinishNow()
        }
        releaseResources()
    }

    private func startResultsTask(transcriber: DictationTranscriber) {
        let task = Task { [weak self] in
            guard let self else { return }
            do {
                for try await result in transcriber.results {
                    if Task.isCancelled { break }
                    let start = result.range.start.seconds
                    let end = result.range.end.seconds
                    let finalThrough = result.resultsFinalizationTime.seconds
                    let text = String(result.text.characters)
                    self.continuation.yield(
                        .result(
                            start: start.isFinite ? start : 0,
                            end: end.isFinite ? end : 0,
                            text: text,
                            finalThrough: finalThrough.isFinite ? finalThrough : 0
                        )
                    )
                }
                self.continuation.yield(.ended)
            } catch is CancellationError {
                // Expected on cancelAndFinishNow.
            } catch {
                self.continuation.yield(.failed)
            }
            self.continuation.finish()
        }
        lock.withLock { resultsTask = task }
    }

    private func installInterruptionObservers(captureSession: AVCaptureSession) {
        let center = NotificationCenter.default
        let audioObserver = center.addObserver(
            forName: AVAudioSession.didBecomeInactiveNotification,
            object: AVAudioSession.sharedInstance(),
            queue: nil
        ) { [weak self] notification in
            guard let context = notification.userInfo?[AVAudioSession.deactivationContextKey]
                    as? AVAudioSession.DeactivationContext,
                  context.source == .system
            else { return }
            self?.continuation.yield(.interrupted)
        }
        let captureObserver = center.addObserver(
            forName: AVCaptureSession.wasInterruptedNotification,
            object: captureSession,
            queue: nil
        ) { [weak self] _ in
            self?.continuation.yield(.interrupted)
        }
        lock.withLock {
            observers = [audioObserver, captureObserver]
        }
    }

    private func stopCaptureSession(_ session: AVCaptureSession) async {
        let boxed = UncheckedSendable(value: session)
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                if boxed.value.isRunning {
                    boxed.value.stopRunning()
                }
                cont.resume()
            }
        }
    }

    private func releaseResources() {
        let toRemove: [NSObjectProtocol]? = lock.withLock {
            if cleanedUp { return nil }
            cleanedUp = true
            let obs = observers
            observers = []
            resultsTask?.cancel()
            resultsTask = nil
            provider = nil
            analyzer = nil
            transcriber = nil
            return obs
        }
        guard let toRemove else { return }
        for observer in toRemove {
            NotificationCenter.default.removeObserver(observer)
        }
        LiveSpeechSource.deactivateAudioSession(token: audioSessionToken)
        continuation.finish()
    }
}

private struct UncheckedSendable<T>: @unchecked Sendable {
    let value: T
}
