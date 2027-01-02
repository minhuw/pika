import Foundation
import Observation

/// Decides whether the app-switcher privacy cover should hide the screen.
/// During our own Face ID / passcode prompt the app becomes `.inactive`, and we keep the call
/// visible behind the system prompt; entering the background always covers the screen.
public enum PrivacyCoverPolicy {
    public static func shouldCover(
        isActive: Bool,
        isBackground: Bool,
        isAuthenticatingOwner: Bool
    ) -> Bool {
        if isActive { return false }
        if isBackground { return true }
        return !isAuthenticatingOwner
    }
}

public enum NeedsBanner: Equatable, Sendable {
    case offline(updatedAt: Date)
    case refreshFailed(updatedAt: Date)
}

public struct NeedsOutcomeRecord: Equatable, Sendable {
    public let item: AttentionItem
    public let outcome: ApprovalOutcome

    public init(item: AttentionItem, outcome: ApprovalOutcome) {
        self.item = item
        self.outcome = outcome
    }
}

public struct NeedsQuestionOutcomeRecord: Equatable, Sendable {
    public let item: AttentionItem
    public let outcome: QuestionOutcome

    public init(item: AttentionItem, outcome: QuestionOutcome) {
        self.item = item
        self.outcome = outcome
    }
}

public enum NeedsDisplayEntry: Equatable, Sendable, Identifiable {
    case open(AttentionItem)
    case outcome(NeedsOutcomeRecord)
    case questionOutcome(NeedsQuestionOutcomeRecord)

    public var id: String {
        switch self {
        case .open(let item): return item.itemId
        case .outcome(let record): return record.item.itemId
        case .questionOutcome(let record): return record.item.itemId
        }
    }

    public var item: AttentionItem {
        switch self {
        case .open(let item): return item
        case .outcome(let record): return record.item
        case .questionOutcome(let record): return record.item
        }
    }
}

@MainActor
@Observable
public final class NeedsModel {
    public enum LoadState: Equatable, Sendable {
        case firstLoading
        case firstFailed
        case loaded
    }

    public let address: ServerAddress
    public let sessionID: UUID
    public var items: [AttentionItem] = []
    public var outcomes: [String: NeedsOutcomeRecord] = [:]
    public var questionOutcomes: [String: NeedsQuestionOutcomeRecord] = [:]
    public var loadState: LoadState = .firstLoading
    public var banner: NeedsBanner?
    public var updatedAt: Date?
    public var nowMs: Int64
    public var drafts: [String: String]
    public var draftError: String?
    public var openAccountOnAppear = false
    public var checkingOutcomeIDs: Set<String> = []
    public private(set) var isAuthenticatingOwner = false
    public var isRequestingSpeechPermission: Bool {
        questionModels.values.contains { $0.isRequestingSpeechPermission }
    }
    public private(set) var isRetired = false

    private let loader: InboxLoader?
    private let draftStore: any DraftStoring
    private let detailFetch: ApprovalDetailFetch?
    private let approveCall: ApprovalApproveCall?
    private let denyCall: ApprovalDenyCall?
    private let answerCall: QuestionAnswerCall?
    private let dismissCall: QuestionDismissCall?
    private let speechSourceFactory: (@Sendable () -> any SpeechSource)?
    private let ownerAuth: any OwnerAuthenticating
    private let clock: @Sendable () -> Date
    private let sleep: ApprovalSleep
    private let onUnauthorized: @MainActor (UUID) -> Void
    private let fixedNowMs: Int64?
    private var pollTask: Task<Void, Never>?
    private var loadTask: Task<Void, Never>?
    private var loadTaskID: UUID?
    private var approvalModels: [String: ApprovalModel] = [:]
    private var questionModels: [String: QuestionModel] = [:]
    private var demoDetails: [String: AttentionItemDetailResponse] = [:]
    private var reconcilingOutcomeIDs: Set<String> = []
    private var activeAuthCount = 0

    public var isDemo: Bool { loader == nil }

    public var isOffline: Bool {
        if case .offline = banner { return true }
        return false
    }

    /// Only the first load and a failed first load take the whole screen; a loaded inbox
    /// (empty or not) keeps the header, banner and refreshable list.
    public var isFullScreenState: Bool {
        switch loadState {
        case .firstLoading, .firstFailed: return true
        case .loaded: return false
        }
    }

    /// Open items merged with acted-on outcome cards (oldest `createdAt`, then `itemId`),
    /// so an item acted on stays visible with its outcome and never flickers back to `open`.
    public var displayEntries: [NeedsDisplayEntry] {
        var combined: [String: NeedsDisplayEntry] = [:]
        for item in items {
            if let record = outcomes[item.itemId] {
                combined[item.itemId] = .outcome(record)
            } else if let qRecord = questionOutcomes[item.itemId] {
                combined[item.itemId] = .questionOutcome(qRecord)
            } else {
                combined[item.itemId] = .open(item)
            }
        }
        for (id, record) in outcomes where combined[id] == nil {
            combined[id] = .outcome(record)
        }
        for (id, qRecord) in questionOutcomes where combined[id] == nil {
            combined[id] = .questionOutcome(qRecord)
        }
        return combined.values.sorted { lhs, rhs in
            if lhs.item.createdAt != rhs.item.createdAt {
                return lhs.item.createdAt < rhs.item.createdAt
            }
            return lhs.item.itemId < rhs.item.itemId
        }
    }

    /// Distinct non-empty Bot names currently in the inbox, used for speech contextual words.
    public var inboxBotNames: [String] {
        var seen = Set<String>()
        var result: [String] = []
        for item in items {
            guard let name = item.botName?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !name.isEmpty,
                  seen.insert(name).inserted
            else { continue }
            result.append(name)
        }
        return result
    }

    public init(
        address: ServerAddress,
        sessionID: UUID = UUID(),
        loader: InboxLoader?,
        draftStore: any DraftStoring,
        detailFetch: ApprovalDetailFetch? = nil,
        approveCall: ApprovalApproveCall? = nil,
        denyCall: ApprovalDenyCall? = nil,
        answerCall: QuestionAnswerCall? = nil,
        dismissCall: QuestionDismissCall? = nil,
        speechSourceFactory: (@Sendable () -> any SpeechSource)? = nil,
        ownerAuth: any OwnerAuthenticating = DeviceOwnerAuthenticator(),
        clock: @escaping @Sendable () -> Date = { Date() },
        sleep: @escaping ApprovalSleep = { try await Task.sleep(for: $0) },
        fixedNowMs: Int64? = nil,
        onUnauthorized: @escaping @MainActor (UUID) -> Void = { _ in }
    ) {
        self.address = address
        self.sessionID = sessionID
        self.loader = loader
        self.draftStore = draftStore
        self.detailFetch = detailFetch
        self.approveCall = approveCall
        self.denyCall = denyCall
        self.answerCall = answerCall
        self.dismissCall = dismissCall
        self.speechSourceFactory = speechSourceFactory
        self.ownerAuth = ownerAuth
        self.clock = clock
        self.sleep = sleep
        self.fixedNowMs = fixedNowMs
        self.onUnauthorized = onUnauthorized
        self.nowMs = fixedNowMs ?? Int64(clock().timeIntervalSince1970 * 1000)
        do {
            self.drafts = try draftStore.drafts(for: address)
        } catch {
            self.drafts = [:]
            self.draftError = String(localized: "Could not read saved answers on this iPhone")
        }
    }

    public func seedDemo(
        items: [AttentionItem],
        loadState: LoadState,
        banner: NeedsBanner? = nil,
        updatedAt: Date? = nil,
        openAccountOnAppear: Bool = false,
        details: [String: AttentionItemDetailResponse] = [:],
        outcomes: [String: NeedsOutcomeRecord] = [:],
        questionOutcomes: [String: NeedsQuestionOutcomeRecord] = [:]
    ) {
        self.items = items
        self.loadState = loadState
        self.banner = banner
        self.updatedAt = updatedAt
        self.openAccountOnAppear = openAccountOnAppear
        self.demoDetails = details
        self.outcomes = outcomes
        self.questionOutcomes = questionOutcomes
        self.approvalModels.removeAll()
        self.questionModels.removeAll()
        do {
            self.drafts = try draftStore.drafts(for: address)
            self.draftError = nil
        } catch {
            self.drafts = [:]
            self.draftError = String(localized: "Could not read saved answers on this iPhone")
        }
        if let fixedNowMs {
            self.nowMs = fixedNowMs
        }
    }

    /// Returns the shared `ApprovalModel` for one approval item so Summary and Review share state.
    public func approvalModel(for item: AttentionItem) -> ApprovalModel {
        if let existing = approvalModels[item.itemId] {
            existing.mergeListItem(item)
            return existing
        }
        let existingOutcome = outcomes[item.itemId]?.outcome
        let model = ApprovalModel(
            item: item,
            initialDetail: demoDetails[item.itemId],
            initialOutcome: existingOutcome,
            fetchDetail: isDemo ? nil : detailFetch,
            approveCall: isDemo ? nil : approveCall,
            denyCall: isDemo ? nil : denyCall,
            ownerAuth: ownerAuth,
            clock: clock,
            sleep: sleep,
            fixedNowMs: fixedNowMs,
            onActionStarted: { [weak self] in
                self?.invalidateInboxForAction()
            },
            onOutcome: { [weak self] updatedItem, outcome in
                self?.recordOutcome(item: updatedItem, outcome: outcome)
            },
            onAuthenticatingChanged: { [weak self] active in
                self?.updateAuthenticatingCount(active: active)
            },
            onUnauthorized: { [weak self] in
                guard let self, !self.isRetired else { return }
                self.retire()
                self.onUnauthorized(self.sessionID)
            }
        )
        approvalModels[item.itemId] = model
        return model
    }

    /// Returns the existing `ApprovalModel` for an open page (even if the item just left the open
    /// list) or creates one if the item is currently in the list or outcomes.
    public func approvalModel(forID id: String) -> ApprovalModel? {
        if let existing = approvalModels[id] {
            if let open = items.first(where: { $0.itemId == id }) {
                existing.mergeListItem(open)
            }
            return existing
        }
        guard let item = item(for: id) else { return nil }
        return approvalModel(for: item)
    }

    public func item(for id: String) -> AttentionItem? {
        if let open = items.first(where: { $0.itemId == id }) {
            return open
        }
        if let record = outcomes[id] {
            return record.item
        }
        if let qRecord = questionOutcomes[id] {
            return qRecord.item
        }
        if let approval = approvalModels[id] {
            return approval.item
        }
        return questionModels[id]?.item
    }

    /// Returns the shared `QuestionModel` for one `bot_question` or `agent_question`.
    public func questionModel(for item: AttentionItem) -> QuestionModel {
        if let existing = questionModels[item.itemId] {
            existing.mergeListItem(item)
            return existing
        }
        let existingOutcome = questionOutcomes[item.itemId]?.outcome
        let model = QuestionModel(
            address: address,
            item: item,
            initialDraftRaw: drafts[item.itemId],
            initialOutcome: existingOutcome,
            draftStore: draftStore,
            fetchDetail: isDemo ? nil : detailFetch,
            answerCall: isDemo ? nil : answerCall,
            dismissCall: isDemo ? nil : dismissCall,
            speechSourceFactory: speechSourceFactory,
            inboxBotNames: inboxBotNames,
            onActionStarted: { [weak self] in
                self?.invalidateInboxForAction()
            },
            onDraftSaved: { [weak self] itemId, encoded in
                guard let self else { return }
                if let encoded, !encoded.isEmpty {
                    self.drafts[itemId] = encoded
                } else {
                    self.drafts.removeValue(forKey: itemId)
                }
            },
            onOutcome: { [weak self] updatedItem, outcome in
                self?.recordQuestionOutcome(item: updatedItem, outcome: outcome)
            },
            onUnauthorized: { [weak self] in
                guard let self, !self.isRetired else { return }
                self.retire()
                self.onUnauthorized(self.sessionID)
            }
        )
        questionModels[item.itemId] = model
        return model
    }

    /// Keeps an open Question page's model alive even if a list refresh drops the item.
    public func questionModel(forID id: String) -> QuestionModel? {
        if let existing = questionModels[id] {
            if let open = items.first(where: { $0.itemId == id }) {
                existing.mergeListItem(open)
            }
            return existing
        }
        guard let item = item(for: id), item.isQuestion else { return nil }
        return questionModel(for: item)
    }

    /// Records the outcome of an action on an approval item and refreshes the inbox when settled.
    public func recordOutcome(item: AttentionItem, outcome: ApprovalOutcome) {
        guard !isRetired else { return }
        outcomes[item.itemId] = NeedsOutcomeRecord(item: item, outcome: outcome)
        if outcome.isTerminal && !isDemo && !reconcilingOutcomeIDs.contains(item.itemId) {
            Task { await refresh() }
        }
    }

    /// Records the outcome of an action on a question item and refreshes the inbox when settled.
    public func recordQuestionOutcome(item: AttentionItem, outcome: QuestionOutcome) {
        guard !isRetired else { return }
        questionOutcomes[item.itemId] = NeedsQuestionOutcomeRecord(item: item, outcome: outcome)
        if outcome.isTerminal && !isDemo && !reconcilingOutcomeIDs.contains(item.itemId) {
            Task { await refresh() }
        }
    }

    /// Removes a kept 409 / closed / unused / gone card and deletes its saved draft from disk.
    public func removeQuestionOutcome(itemId: String) {
        do {
            try draftStore.delete(for: address, itemId: itemId)
            drafts.removeValue(forKey: itemId)
            questionOutcomes.removeValue(forKey: itemId)
            if questionModels[itemId]?.isVisible != true {
                questionModels.removeValue(forKey: itemId)
            }
            draftError = nil
        } catch {
            draftError = String(localized: "Could not remove saved answers from this iPhone")
        }
    }

    /// Re-reads an unconfirmed approval or question outcome card directly from the Needs you list.
    public func checkAgain(itemId: String) async {
        guard !isDemo, !isRetired, let item = item(for: itemId) else { return }
        checkingOutcomeIDs.insert(itemId)
        defer { checkingOutcomeIDs.remove(itemId) }
        if item.isQuestion {
            let model = questionModel(for: item)
            await model.checkAgain()
        } else {
            let model = approvalModel(for: item)
            await model.checkAgain()
        }
    }

    /// Explicit pull-to-refresh clears terminal outcome cards that are no longer open on the server.
    public func pullToRefresh() async {
        clearSettledOutcomes()
        await refresh()
    }

    /// At launch, on return to the foreground, and on view appear: load once and poll every 10 s.
    public func foreground() {
        guard !isDemo, !isRetired else { return }
        for model in approvalModels.values {
            model.setBackgrounded(false)
        }
        Task { await refresh() }
        startPolling()
    }

    public func background() {
        guard !isDemo else { return }
        pollTask?.cancel()
        pollTask = nil
        for model in approvalModels.values {
            model.setBackgrounded(true)
        }
        let openQuestions = Array(questionModels.values)
        if !openQuestions.isEmpty {
            Task {
                for model in openQuestions {
                    await model.stopSpeechForLeaveOrBackground()
                }
            }
        }
    }

    /// Sign-out and 401: stop polling and any load in flight, and throw away replies still on the wire.
    @discardableResult
    public func retire() -> Task<Void, Never>? {
        guard !isRetired else { return nil }
        isRetired = true
        pollTask?.cancel()
        pollTask = nil
        loadTask?.cancel()
        loadTask = nil
        for model in approvalModels.values {
            model.retire()
        }
        approvalModels.removeAll()
        for model in questionModels.values {
            model.retire()
        }
        questionModels.removeAll()
        activeAuthCount = 0
        isAuthenticatingOwner = false
        guard let loader else { return nil }
        return Task { await loader.invalidate() }
    }

    public func refresh() async {
        guard let loader, !isDemo, !isRetired else { return }
        if let loadTask {
            await loadTask.value
            return
        }
        let id = UUID()
        let task = Task { [weak self] in
            guard let self else { return }
            await self.performLoad(loader: loader)
        }
        loadTask = task
        loadTaskID = id
        await task.value
        if loadTaskID == id {
            loadTask = nil
            loadTaskID = nil
        }
    }

    /// Chooses an option from the Needs you list without sending or erasing the owner's own words.
    public func choose(option: String, for item: AttentionItem) {
        guard !isOffline else { return }
        let count = max(1, item.effectiveQuestions.count)
        var slots = QuestionDraft.decodeEntries(drafts[item.itemId], questionCount: count)
        slots[0].chosenOption = option
        slots[0].active = .option
        let encoded = QuestionDraft.encodeEntries(slots)
        do {
            try draftStore.save(encoded, for: address, itemId: item.itemId)
            if encoded.isEmpty {
                drafts.removeValue(forKey: item.itemId)
            } else {
                drafts[item.itemId] = encoded
            }
            if let existing = questionModels[item.itemId] {
                existing.selectOption(option, at: 0)
            }
            draftError = nil
        } catch {
            draftError = String(localized: "Could not save your answer on this iPhone")
        }
    }

    public func invalidateInboxForAction() {
        loadTask?.cancel()
        loadTask = nil
        loadTaskID = nil
        guard let loader else { return }
        Task { await loader.invalidate() }
    }

    private func updateAuthenticatingCount(active: Bool) {
        if active {
            activeAuthCount += 1
        } else {
            activeAuthCount = max(0, activeAuthCount - 1)
        }
        isAuthenticatingOwner = activeAuthCount > 0
    }

    private func clearSettledOutcomes() {
        let openIDs = Set(items.map(\.itemId))
        for (id, record) in outcomes where record.outcome.isTerminal && !openIDs.contains(id) {
            outcomes.removeValue(forKey: id)
            if approvalModels[id]?.isVisible != true {
                approvalModels.removeValue(forKey: id)
            }
        }
        for (id, record) in questionOutcomes
        where record.outcome.isTerminal && !record.outcome.keepsCardUntilRemoved && !openIDs.contains(id) {
            questionOutcomes.removeValue(forKey: id)
            if questionModels[id]?.isVisible != true {
                questionModels.removeValue(forKey: id)
            }
        }
    }

    private func reconcileMissingItems(openIDs: Set<String>) async {
        guard let detailFetch, !isDemo, !isRetired, !Task.isCancelled else { return }
        var approvalCandidateIDs = Set<String>()
        for (id, record) in outcomes where !record.outcome.isTerminal && !openIDs.contains(id) {
            approvalCandidateIDs.insert(id)
        }
        for (id, model) in approvalModels where model.isVisible && model.outcome == nil && !openIDs.contains(id) {
            approvalCandidateIDs.insert(id)
        }
        for id in approvalCandidateIDs.sorted() {
            guard !isRetired, !Task.isCancelled else { return }
            guard !reconcilingOutcomeIDs.contains(id) else { continue }
            guard let model = approvalModel(forID: id) else { continue }
            if model.isSubmitting || model.isAuthenticating { continue }
            reconcilingOutcomeIDs.insert(id)
            await model.syncOutcomeOnce()
            reconcilingOutcomeIDs.remove(id)
        }

        var questionCandidateIDs = Set<String>()
        for (id, record) in questionOutcomes {
            if record.outcome.isPendingDelivery {
                questionCandidateIDs.insert(id)
            } else if !record.outcome.isTerminal && !openIDs.contains(id) {
                questionCandidateIDs.insert(id)
            }
        }
        for (id, model) in questionModels where model.isVisible && model.outcome == nil && !openIDs.contains(id) {
            questionCandidateIDs.insert(id)
        }
        for id in questionCandidateIDs.sorted() {
            guard !isRetired, !Task.isCancelled else { return }
            guard !reconcilingOutcomeIDs.contains(id) else { continue }
            guard let model = questionModel(forID: id) else { continue }
            if model.isSubmitting { continue }
            reconcilingOutcomeIDs.insert(id)
            await model.syncOutcomeOnce()
            reconcilingOutcomeIDs.remove(id)
        }

        // Recover orphaned saved drafts (after restart or background list refresh when closed).
        let orphanedDraftIDs = drafts.keys
            .filter { !openIDs.contains($0) && questionOutcomes[$0] == nil && questionModels[$0]?.isVisible != true }
            .sorted()
        for id in orphanedDraftIDs {
            guard !isRetired, !Task.isCancelled else { return }
            guard !reconcilingOutcomeIDs.contains(id) else { continue }
            guard let raw = drafts[id], !raw.isEmpty else { continue }
            reconcilingOutcomeIDs.insert(id)
            defer { reconcilingOutcomeIDs.remove(id) }
            do {
                let detail = try await detailFetch(id)
                guard !isRetired, detail.item.itemId == id, detail.item.isQuestion else { continue }
                let qCount = max(1, detail.item.effectiveQuestions.count)
                let effective = QuestionDraft.effectiveAnswers(from: raw, questionCount: qCount)
                let ownWords = QuestionDraft.ownWordsOnly(from: raw, questionCount: qCount)
                if let classified = QuestionOutcomeClassifier.classifyFromDetail(
                    detail.item,
                    action: nil,
                    sentAnswers: nil,
                    ownDraft: ownWords,
                    effectiveDraftAnswers: effective
                ) {
                    if classified.deleteDraft {
                        try? draftStore.delete(for: address, itemId: id)
                        drafts.removeValue(forKey: id)
                    }
                    if questionModels[id]?.isVisible != true {
                        questionModels.removeValue(forKey: id)
                    }
                    if case .sent = classified.outcome.kind {
                        questionOutcomes[id] = NeedsQuestionOutcomeRecord(
                            item: detail.item,
                            outcome: classified.outcome
                        )
                    } else if classified.outcome.ownDraft != nil {
                        questionOutcomes[id] = NeedsQuestionOutcomeRecord(
                            item: detail.item,
                            outcome: classified.outcome
                        )
                    }
                }
            } catch let error as PikaAPIError where error == .unauthorized {
                retire()
                onUnauthorized(sessionID)
                return
            } catch let error as PikaAPIError {
                if case .http(let status, _, _, _, _, _) = error, status == 404 {
                    if questionModels[id]?.isVisible != true {
                        questionModels.removeValue(forKey: id)
                    }
                    if let ownWords = QuestionDraft.ownWordsOnly(from: raw) {
                        let placeholder = AttentionItem(
                            itemId: id,
                            kind: AttentionKind.botQuestion,
                            source: "conv",
                            state: "closed",
                            attentionSeq: 0,
                            title: String(localized: "Saved answer"),
                            createdAt: nowMs
                        )
                        questionOutcomes[id] = NeedsQuestionOutcomeRecord(
                            item: placeholder,
                            outcome: QuestionOutcome(kind: .gone(ownDraft: ownWords))
                        )
                    } else {
                        try? draftStore.delete(for: address, itemId: id)
                        drafts.removeValue(forKey: id)
                    }
                }
            } catch {
                // Network blip: keep the draft and retry on the next list load.
            }
        }
    }

    private func startPolling() {
        guard pollTask == nil else { return }
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(10))
                if Task.isCancelled { break }
                await self?.refresh()
            }
        }
    }

    private func performLoad(loader: InboxLoader) async {
        guard !isRetired, !Task.isCancelled else { return }
        nowMs = Int64(clock().timeIntervalSince1970 * 1000)
        do {
            guard let result = try await loader.load() else { return }
            guard !isRetired, !Task.isCancelled else { return }
            let now = clock()
            items = result.items
            for item in result.items {
                approvalModels[item.itemId]?.mergeListItem(item)
                questionModels[item.itemId]?.mergeListItem(item)
            }
            for model in approvalModels.values {
                model.refreshClock()
            }
            loadState = .loaded
            updatedAt = now
            banner = nil
            nowMs = Int64(now.timeIntervalSince1970 * 1000)
            await reconcileMissingItems(openIDs: Set(result.items.map(\.itemId)))
        } catch is CancellationError {
            return
        } catch let error as PikaAPIError where error == .unauthorized {
            guard !isRetired else { return }
            retire()
            onUnauthorized(sessionID)
        } catch {
            guard !isRetired, !Task.isCancelled else { return }
            let now = clock()
            nowMs = Int64(now.timeIntervalSince1970 * 1000)
            for model in approvalModels.values {
                model.refreshClock()
            }
            let offline: Bool
            if let apiError = error as? PikaAPIError, apiError == .offline {
                offline = true
            } else if let urlError = error as? URLError, PikaHTTP.isOffline(urlError) {
                offline = true
            } else {
                offline = false
            }
            if loadState == .loaded {
                let at = updatedAt ?? now
                banner = offline ? .offline(updatedAt: at) : .refreshFailed(updatedAt: at)
            } else {
                loadState = .firstFailed
            }
        }
    }
}
