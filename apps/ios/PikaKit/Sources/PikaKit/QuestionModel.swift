import Foundation
import Observation

public typealias QuestionDetailFetch = @Sendable (String) async throws -> AttentionItemDetailResponse
public typealias QuestionAnswerCall = @Sendable (String, [String]) async throws -> AttentionResolveReply
public typealias QuestionDismissCall = @Sendable (String) async throws -> AttentionResolveReply

/// Drives the Question screen for one `bot_question` or `agent_question` (1–3 questions, options,
/// per-question `SpeechMachine`, separate chosen-option and own-words drafts, `Answer`, `Dismiss`).
@MainActor
@Observable
public final class QuestionModel {
    public private(set) var item: AttentionItem
    public private(set) var draftEntries: [QuestionAnswerDraft]
    public private(set) var outcome: QuestionOutcome?
    public private(set) var submittingAction: QuestionAction?
    public private(set) var isCheckingAgain = false
    public private(set) var draftError: String?
    public private(set) var speechMachines: [SpeechMachine] = []

    public var isSubmitting: Bool { submittingAction != nil }
    public var isDemo: Bool { fetchDetail == nil && answerCall == nil && dismissCall == nil }
    public var isRequestingSpeechPermission: Bool {
        speechMachines.contains { $0.isRequestingPermission }
    }

    private let address: ServerAddress
    private let draftStore: any DraftStoring
    private let fetchDetail: QuestionDetailFetch?
    private let answerCall: QuestionAnswerCall?
    private let dismissCall: QuestionDismissCall?
    private let speechSourceFactory: (@Sendable () -> any SpeechSource)?
    private let inboxBotNames: [String]
    private let onActionStarted: @MainActor () -> Void
    private let onDraftSaved: @MainActor (String, String?) -> Void
    private let onOutcome: @MainActor (AttentionItem, QuestionOutcome) -> Void
    private let onUnauthorized: @MainActor () -> Void

    private var visibleTokens: Set<UUID> = []
    private var isRetired = false
    private var lastSentAnswers: [String]?
    private var lastAction: QuestionAction?
    private let effectiveAnswersBox = QuestionAnswersBox()

    public var isVisible: Bool {
        !visibleTokens.isEmpty && !isRetired
    }

    public var questions: [QuestionEntry] {
        item.effectiveQuestions
    }

    /// Own typed/spoken words for each question (never repeats an option label).
    public var ownTexts: [String] {
        draftEntries.map(\.ownText)
    }

    /// The trimmed answer that will actually be sent for each question (`option` or `own`).
    public var effectiveAnswers: [String] {
        draftEntries.map(\.effectiveAnswer)
    }

    /// Alias kept for callers checking what gets sent.
    public var trimmedAnswers: [String] {
        effectiveAnswers
    }

    public var answersJSONBytes: Int {
        QuestionDraft.answersJSONByteCount(effectiveAnswers)
    }

    public var isOverByteLimit: Bool {
        answersJSONBytes > QuestionDraft.maxAnswersJSONBytes
    }

    public var isEveryQuestionAnswered: Bool {
        let count = questions.count
        guard count > 0, draftEntries.count == count else { return false }
        return effectiveAnswers.allSatisfy { !$0.isEmpty }
    }

    /// True when the question blocks and `Answer` / `Dismiss` buttons should be shown.
    public var showsEditableForm: Bool {
        guard let outcome else {
            return item.state == "open" || item.state == "with_bot"
        }
        return outcome.allowsEditingAndRetry
    }

    public func canAnswer(isOffline: Bool) -> Bool {
        showsEditableForm
            && !isOffline
            && !isSubmitting
            && isEveryQuestionAnswered
            && !isOverByteLimit
    }

    public func canDismiss(isOffline: Bool) -> Bool {
        showsEditableForm && !isOffline && !isSubmitting
    }

    public func selectedOption(at index: Int) -> String? {
        guard index >= 0, index < draftEntries.count else { return nil }
        return draftEntries[index].selectedOptionLabel
    }

    public func ownText(at index: Int) -> String {
        guard index >= 0, index < draftEntries.count else { return "" }
        return draftEntries[index].ownText
    }

    /// True if any server-supplied text on this question contains hidden or direction-changing
    /// characters so the screen can show the warning notice alongside `⟨U+XXXX⟩` tokens.
    public var containsHiddenCharacters: Bool {
        var samples: [String] = []
        if let title = item.title { samples.append(title) }
        if let body = item.body { samples.append(body) }
        if let botName = item.botName { samples.append(botName) }
        if let itemTitle = item.item?.title { samples.append(itemTitle) }
        if let agentName = item.agent?.name { samples.append(agentName) }
        for entry in questions {
            samples.append(entry.question)
            for option in entry.options {
                samples.append(option.label)
                if let detail = option.detail { samples.append(detail) }
            }
        }
        if let answers = item.answers { samples.append(contentsOf: answers) }
        if let unused = item.unused?.answers { samples.append(contentsOf: unused) }
        if let outcome {
            switch outcome.kind {
            case .sent(let answers, _):
                samples.append(contentsOf: answers)
            case .alreadyAnswered(let winner, _, _, let own):
                if let winner { samples.append(contentsOf: winner) }
                if let own { samples.append(contentsOf: own) }
            case .unusedAnswer(let winner, _, let unused, _):
                samples.append(contentsOf: winner)
                samples.append(contentsOf: unused)
            case .closedElsewhere(_, let own), .gone(let own), .deliveryUnconfirmed(_, _, let own, _, _):
                if let own { samples.append(contentsOf: own) }
            case .dismissed, .notSent:
                break
            }
        }
        return samples.contains { VisibleText.containsHiddenCharacters($0) }
    }

    public var copyableDraftText: String {
        let source = outcome?.ownDraft ?? ownTexts
        return QuestionDraft.copyableText(questions: questions, answers: source)
    }

    public init(
        address: ServerAddress,
        item: AttentionItem,
        initialDraftRaw: String? = nil,
        initialOutcome: QuestionOutcome? = nil,
        draftStore: any DraftStoring,
        fetchDetail: QuestionDetailFetch?,
        answerCall: QuestionAnswerCall?,
        dismissCall: QuestionDismissCall?,
        speechSourceFactory: (@Sendable () -> any SpeechSource)? = nil,
        inboxBotNames: [String] = [],
        onActionStarted: @escaping @MainActor () -> Void = {},
        onDraftSaved: @escaping @MainActor (String, String?) -> Void = { _, _ in },
        onOutcome: @escaping @MainActor (AttentionItem, QuestionOutcome) -> Void = { _, _ in },
        onUnauthorized: @escaping @MainActor () -> Void = {}
    ) {
        self.address = address
        self.item = item
        let count = max(1, item.effectiveQuestions.count)
        self.draftEntries = QuestionDraft.decodeEntries(initialDraftRaw, questionCount: count)
        self.outcome = initialOutcome
        if let initialOutcome {
            switch initialOutcome.kind {
            case .sent(let sent, _):
                self.lastAction = .answer
                self.lastSentAnswers = sent
            case .dismissed:
                self.lastAction = .dismiss
            case .deliveryUnconfirmed(let action, let sent, _, _, _):
                self.lastAction = action
                self.lastSentAnswers = sent
            default:
                break
            }
        }
        self.draftStore = draftStore
        self.fetchDetail = fetchDetail
        self.answerCall = answerCall
        self.dismissCall = dismissCall
        self.speechSourceFactory = speechSourceFactory
        self.inboxBotNames = inboxBotNames
        self.onActionStarted = onActionStarted
        self.onDraftSaved = onDraftSaved
        self.onOutcome = onOutcome
        self.onUnauthorized = onUnauthorized
        self.effectiveAnswersBox.set(self.draftEntries.map(\.effectiveAnswer))
        self.buildSpeechMachines()
    }

    public func appear(token: UUID? = nil) {
        guard !isRetired else { return }
        visibleTokens.insert(token ?? Self.defaultToken)
        for machine in speechMachines where !isDemo {
            Task { await machine.loadAvailability() }
        }
    }

    public func disappear(token: UUID? = nil) {
        visibleTokens.remove(token ?? Self.defaultToken)
        if !isVisible {
            Task { await stopSpeechForLeaveOrBackground() }
        }
    }

    public func stopSpeechForLeaveOrBackground() async {
        for machine in speechMachines {
            await machine.stopForLeaveOrBackground()
        }
    }

    public func stopAllSpeechMachines() async {
        for machine in speechMachines {
            await machine.stopForLeaveOrBackground()
        }
    }

    public func retire() {
        isRetired = true
        visibleTokens.removeAll()
        let machines = speechMachines
        Task {
            for machine in machines {
                await machine.stopForLeaveOrBackground()
            }
        }
    }

    /// Syncs a newer list snapshot (such as `botName` or `agent.online`) without discarding drafts.
    public func mergeListItem(_ updated: AttentionItem) {
        guard updated.itemId == item.itemId else { return }
        let oldCount = questions.count
        item = updated.preservingBotName(from: item)
        let newCount = max(1, questions.count)
        if newCount != oldCount {
            if draftEntries.count < newCount {
                draftEntries.append(contentsOf: Array(repeating: QuestionAnswerDraft(), count: newCount - draftEntries.count))
            } else if draftEntries.count > newCount {
                draftEntries = Array(draftEntries.prefix(newCount))
            }
            syncEffectiveAnswersBox()
            buildSpeechMachines()
        }
    }

    /// Chooses an option for question `index` WITHOUT touching `ownText` — never sends.
    public func selectOption(_ label: String, at index: Int) {
        guard index >= 0, index < draftEntries.count, showsEditableForm else { return }
        if index < speechMachines.count && speechMachines[index].isFieldLockedForSpeech {
            let machine = speechMachines[index]
            Task {
                await machine.stopForLeaveOrBackground()
                self.applyOptionSelection(label, at: index)
            }
            return
        }
        applyOptionSelection(label, at: index)
    }

    /// Updates one question's own typed/spoken words and selects `.own`, persisting immediately.
    public func setOwnText(_ text: String, at index: Int) {
        guard index >= 0, index < draftEntries.count else { return }
        let changed = draftEntries[index].ownText != text || draftEntries[index].active != .own
        guard changed else { return }
        draftEntries[index].ownText = text
        draftEntries[index].active = .own
        syncEffectiveAnswersBox()
        if index < speechMachines.count, !speechMachines[index].isFieldLockedForSpeech {
            speechMachines[index].userEditedDraft(text)
        }
        persistDraft()
    }

    /// Switches question `index` back to the owner's own words without modifying `ownText`.
    public func chooseOwnAnswer(at index: Int) {
        guard index >= 0, index < draftEntries.count else { return }
        guard draftEntries[index].active != .own else { return }
        draftEntries[index].active = .own
        syncEffectiveAnswersBox()
        persistDraft()
    }

    /// Called when the owner taps into field `index` to type: stops all listening microphones so
    /// only one field at a time has the keyboard or microphone, and activates own words if non-empty.
    public func beginEditingField(at index: Int) {
        if index >= 0, index < draftEntries.count,
           !draftEntries[index].ownText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            chooseOwnAnswer(at: index)
        }
        let machines = speechMachines
        Task {
            for machine in machines {
                await machine.stopForLeaveOrBackground()
            }
        }
    }

    /// Stops any other field's speech recognition when the user starts speaking in field `index`.
    public func stopOtherSpeechMachines(except index: Int) async {
        for (i, machine) in speechMachines.enumerated() where i != index {
            await machine.stopForLeaveOrBackground()
        }
    }

    /// Stops all active speech sessions with `cancelAndFinishNow` (keeping exact provisional words
    /// shown on screen), then submits `POST /api/v1/attention/:id/resolve` with `action: "answer"`.
    public func answer(isOffline: Bool = false) async {
        guard !isDemo, !isRetired, !isSubmitting, let answerCall else { return }
        submittingAction = .answer

        // Stop every microphone session first so the exact words on screen are what gets sent.
        for (index, machine) in speechMachines.enumerated() {
            let wasLocked = machine.isFieldLockedForSpeech
            let exact = await machine.stopForAnswer()
            if wasLocked, index < draftEntries.count {
                if draftEntries[index].ownText != exact || draftEntries[index].active != .own {
                    draftEntries[index].ownText = exact
                    draftEntries[index].active = .own
                }
            }
        }
        syncEffectiveAnswersBox()
        persistDraft()

        guard showsEditableForm && !isOffline && isEveryQuestionAnswered && !isOverByteLimit else {
            submittingAction = nil
            return
        }

        let payload = effectiveAnswers
        let ownWords = ownWordsOnly()
        lastAction = .answer
        lastSentAnswers = payload
        onActionStarted()

        let classification: QuestionClassification
        do {
            let reply = try await answerCall(item.itemId, payload)
            guard !isRetired else {
                submittingAction = nil
                return
            }
            guard reply.item.itemId == item.itemId else {
                throw PikaAPIError.invalidResponse
            }
            item = reply.item.preservingBotName(from: item)
            classification = QuestionOutcomeClassifier.classifyAnswer(
                reply,
                sentAnswers: payload,
                ownDraft: ownWords
            )
        } catch let error as PikaAPIError where error == .unauthorized {
            submittingAction = nil
            handleUnauthorized()
            return
        } catch let error as PikaAPIError {
            guard !isRetired else {
                submittingAction = nil
                return
            }
            if case .http(_, _, _, _, _, let detailsItem?) = error,
               detailsItem.itemId == item.itemId {
                item = detailsItem.preservingBotName(from: item)
            }
            classification = QuestionOutcomeClassifier.classifyAnswerError(
                error,
                ownDraft: ownWords,
                sentAnswers: payload
            )
        } catch is CancellationError {
            submittingAction = nil
            return
        } catch {
            guard !isRetired else {
                submittingAction = nil
                return
            }
            classification = QuestionOutcomeClassifier.classifyAnswerError(
                .transport(-1),
                ownDraft: ownWords,
                sentAnswers: payload
            )
        }

        submittingAction = nil
        applyClassification(classification)

        if classification.readDetailNow {
            await readDetailAfterAction(action: .answer, sentAnswers: payload)
        }
    }

    /// Stops any active speech sessions and submits `POST /api/v1/attention/:id/resolve` (`dismiss`).
    /// The draft is deleted ONLY when the server confirms dismissal.
    public func dismiss(isOffline: Bool = false) async {
        guard !isDemo, !isRetired, !isSubmitting, let dismissCall else { return }
        submittingAction = .dismiss

        for (index, machine) in speechMachines.enumerated() {
            let wasLocked = machine.isFieldLockedForSpeech
            await machine.stopForDismiss()
            if wasLocked, index < draftEntries.count, draftEntries[index].ownText != machine.draftText {
                draftEntries[index].ownText = machine.draftText
            }
        }
        syncEffectiveAnswersBox()
        persistDraft()

        guard showsEditableForm && !isOffline else {
            submittingAction = nil
            return
        }

        lastAction = .dismiss
        onActionStarted()

        let currentDraft = ownWordsOnly()
        let classification: QuestionClassification
        do {
            let reply = try await dismissCall(item.itemId)
            guard !isRetired else {
                submittingAction = nil
                return
            }
            guard reply.item.itemId == item.itemId else {
                throw PikaAPIError.invalidResponse
            }
            item = reply.item.preservingBotName(from: item)
            classification = QuestionOutcomeClassifier.classifyDismiss(reply)
        } catch let error as PikaAPIError where error == .unauthorized {
            submittingAction = nil
            handleUnauthorized()
            return
        } catch let error as PikaAPIError {
            guard !isRetired else {
                submittingAction = nil
                return
            }
            if case .http(_, _, _, _, _, let detailsItem?) = error,
               detailsItem.itemId == item.itemId {
                item = detailsItem.preservingBotName(from: item)
            }
            classification = QuestionOutcomeClassifier.classifyDismissError(error, ownDraft: currentDraft)
        } catch is CancellationError {
            submittingAction = nil
            return
        } catch {
            guard !isRetired else {
                submittingAction = nil
                return
            }
            classification = QuestionOutcomeClassifier.classifyDismissError(.transport(-1), ownDraft: currentDraft)
        }

        submittingAction = nil
        applyClassification(classification)

        if classification.readDetailNow {
            await readDetailAfterAction(action: .dismiss, sentAnswers: nil)
        }
    }

    /// Manual `Check again` after `Delivery unconfirmed`.
    public func checkAgain() async {
        guard let fetchDetail, !isDemo, !isRetired, !isCheckingAgain else { return }
        isCheckingAgain = true
        defer { isCheckingAgain = false }

        let action = lastAction ?? .answer
        let sent = lastSentAnswers
        await readDetailAndClassify(fetchDetail: fetchDetail, action: action, sentAnswers: sent)
    }

    /// Called by `NeedsModel` on list refresh for a missing open question, an unconfirmed outcome,
    /// or a `delivery == "pending"` (`Sending`) outcome. Performs at most one detail read.
    public func syncOutcomeOnce() async {
        guard let fetchDetail, !isDemo, !isRetired, !isSubmitting else { return }
        let action = lastAction
        let sent = lastSentAnswers
        await readDetailAndClassify(fetchDetail: fetchDetail, action: action, sentAnswers: sent)
    }

    // MARK: - Internal helpers

    private static let defaultToken = UUID()

    private func applyOptionSelection(_ label: String, at index: Int) {
        guard index >= 0, index < draftEntries.count else { return }
        draftEntries[index].chosenOption = label
        draftEntries[index].active = .option
        syncEffectiveAnswersBox()
        persistDraft()
    }

    private func syncEffectiveAnswersBox() {
        effectiveAnswersBox.set(draftEntries.map(\.effectiveAnswer))
    }

    private func ownWordsOnly() -> [String]? {
        let words = draftEntries.map(\.ownText)
        let hasOwn = words.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return hasOwn ? words : nil
    }

    private func buildSpeechMachines() {
        guard let factory = speechSourceFactory else {
            speechMachines = []
            return
        }
        let entries = questions
        let box = effectiveAnswersBox
        speechMachines = entries.enumerated().map { index, entry in
            let initial = index < draftEntries.count ? draftEntries[index].ownText : ""
            let context = SpeechQuestionContext(
                botName: item.botName,
                title: entry.question,
                body: index == 0 ? item.body : nil
            )
            return SpeechMachine(
                source: factory(),
                question: context,
                inboxBotNames: inboxBotNames,
                initialDraft: initial,
                exceedsDraftLimit: { candidate in
                    var copy = box.get()
                    let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
                    if index < copy.count {
                        copy[index] = trimmed
                    } else {
                        copy = [trimmed]
                    }
                    return QuestionDraft.exceedsByteLimit(copy)
                },
                onDraftChanged: { [weak self] updatedText in
                    guard let self, index < self.draftEntries.count else { return }
                    if self.draftEntries[index].ownText != updatedText || self.draftEntries[index].active != .own {
                        self.draftEntries[index].ownText = updatedText
                        self.draftEntries[index].active = .own
                        self.syncEffectiveAnswersBox()
                        self.persistDraft()
                    }
                }
            )
        }
    }

    private func persistDraft() {
        let encoded = QuestionDraft.encodeEntries(draftEntries)
        do {
            try draftStore.save(encoded, for: address, itemId: item.itemId)
            draftError = nil
            onDraftSaved(item.itemId, encoded.isEmpty ? nil : encoded)
        } catch {
            draftError = String(localized: "Could not save your answer on this iPhone")
        }
    }

    private func persistRecoveryWords(_ words: [String]) {
        let encoded = QuestionDraft.encode(words)
        guard !encoded.isEmpty else { return }
        do {
            try draftStore.save(encoded, for: address, itemId: item.itemId)
            draftError = nil
            onDraftSaved(item.itemId, encoded)
        } catch {
            draftError = String(localized: "Could not save your answer on this iPhone")
        }
    }

    private func deletePersistedDraft() {
        do {
            try draftStore.delete(for: address, itemId: item.itemId)
            draftError = nil
            onDraftSaved(item.itemId, nil)
        } catch {
            draftError = String(localized: "Could not remove saved answers from this iPhone")
        }
    }

    private func applyClassification(
        _ classification: QuestionClassification,
        notifyList: Bool = true
    ) {
        if classification.outcome.isTerminal || classification.outcome.isPendingDelivery {
            let machines = speechMachines
            if !machines.isEmpty {
                Task {
                    for machine in machines {
                        await machine.stopForLeaveOrBackground()
                    }
                }
            }
        }
        if classification.deleteDraft {
            deletePersistedDraft()
        } else if let words = classification.outcome.ownDraft, !words.isEmpty {
            // Ensure unsent/unused/cancelled words remain persisted across restarts until removed.
            if draftEntries.allSatisfy(\.isEmpty) {
                persistRecoveryWords(words)
            } else {
                persistDraft()
            }
        }
        outcome = classification.outcome
        if notifyList {
            onOutcome(item, classification.outcome)
        }
    }

    private func readDetailAfterAction(action: QuestionAction, sentAnswers: [String]?) async {
        guard let fetchDetail, !isRetired else { return }
        await readDetailAndClassify(fetchDetail: fetchDetail, action: action, sentAnswers: sentAnswers)
    }

    private func readDetailAndClassify(
        fetchDetail: QuestionDetailFetch,
        action: QuestionAction?,
        sentAnswers: [String]?
    ) async {
        let wasPendingDelivery = outcome?.isPendingDelivery == true
        let ownWords = ownWordsOnly()
        let effectiveDraft = effectiveAnswers

        do {
            let fresh = try await fetchDetail(item.itemId)
            guard !isRetired else { return }
            guard fresh.item.itemId == item.itemId else {
                throw PikaAPIError.invalidResponse
            }
            item = fresh.item.preservingBotName(from: item)
            if let classified = QuestionOutcomeClassifier.classifyFromDetail(
                item,
                action: action,
                sentAnswers: sentAnswers ?? outcome?.sentAnswers,
                ownDraft: ownWords,
                effectiveDraftAnswers: effectiveDraft
            ) {
                let isSent: Bool
                if case .sent = classified.outcome.kind {
                    isSent = true
                } else {
                    isSent = false
                }
                let notifyList = (action != nil) || isSent || (classified.outcome.ownDraft != nil)
                applyClassification(classified, notifyList: notifyList)
            } else if wasPendingDelivery {
                // Pending delivery item unexpectedly still open: keep existing outcome until settled.
                return
            } else if let resolvedAction = action {
                // Server confirmed the item is still open after an action: draft and Answer stay!
                let openOutcome = QuestionOutcome(
                    kind: .deliveryUnconfirmed(
                        action: resolvedAction,
                        sentAnswers: sentAnswers,
                        ownDraft: ownWords,
                        offersCheckAgain: true,
                        canRetry: true
                    )
                )
                outcome = openOutcome
                onOutcome(item, openOutcome)
            }
        } catch let error as PikaAPIError where error == .unauthorized {
            handleUnauthorized()
        } catch let error as PikaAPIError where Self.isNotFound(error) {
            if wasPendingDelivery {
                // Keep existing Sent/Dismissed on unexpected failure rather than erasing status.
                return
            }
            let gone = QuestionOutcome(kind: .gone(ownDraft: ownWords))
            if ownWords == nil {
                deletePersistedDraft()
            }
            outcome = gone
            if action != nil || ownWords != nil {
                onOutcome(item, gone)
            }
        } catch {
            guard !isRetired else { return }
            if wasPendingDelivery {
                // A read that fails keeps `Sent` (`Sending`) rather than downgrading to unconfirmed.
                return
            }
            guard let resolvedAction = action else {
                return
            }
            let unconfirmed = QuestionOutcome(
                kind: .deliveryUnconfirmed(
                    action: resolvedAction,
                    sentAnswers: sentAnswers,
                    ownDraft: ownWords,
                    offersCheckAgain: true,
                    canRetry: false
                )
            )
            outcome = unconfirmed
            onOutcome(item, unconfirmed)
        }
    }

    private func handleUnauthorized() {
        guard !isRetired else { return }
        retire()
        onUnauthorized()
    }

    private static func isNotFound(_ error: PikaAPIError) -> Bool {
        if case .http(let status, _, _, _, _, _) = error, status == 404 {
            return true
        }
        return false
    }
}

private final class QuestionAnswersBox: @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String] = []

    func get() -> [String] {
        lock.withLock { values }
    }

    func set(_ newValues: [String]) {
        lock.withLock { values = newValues }
    }
}
