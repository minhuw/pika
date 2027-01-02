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

public enum NeedsDisplayEntry: Equatable, Sendable, Identifiable {
    case open(AttentionItem)
    case outcome(NeedsOutcomeRecord)

    public var id: String {
        switch self {
        case .open(let item): return item.itemId
        case .outcome(let record): return record.item.itemId
        }
    }

    public var item: AttentionItem {
        switch self {
        case .open(let item): return item
        case .outcome(let record): return record.item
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
    public var loadState: LoadState = .firstLoading
    public var banner: NeedsBanner?
    public var updatedAt: Date?
    public var nowMs: Int64
    public var drafts: [String: String]
    public var draftError: String?
    public var openAccountOnAppear = false
    public var checkingOutcomeIDs: Set<String> = []
    public private(set) var isAuthenticatingOwner = false
    public private(set) var isRetired = false

    private let loader: InboxLoader?
    private let draftStore: any DraftStoring
    private let detailFetch: ApprovalDetailFetch?
    private let approveCall: ApprovalApproveCall?
    private let denyCall: ApprovalDenyCall?
    private let ownerAuth: any OwnerAuthenticating
    private let clock: @Sendable () -> Date
    private let sleep: ApprovalSleep
    private let onUnauthorized: @MainActor (UUID) -> Void
    private let fixedNowMs: Int64?
    private var pollTask: Task<Void, Never>?
    private var loadTask: Task<Void, Never>?
    private var loadTaskID: UUID?
    private var approvalModels: [String: ApprovalModel] = [:]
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
            } else {
                combined[item.itemId] = .open(item)
            }
        }
        for (id, record) in outcomes where combined[id] == nil {
            combined[id] = .outcome(record)
        }
        return combined.values.sorted { lhs, rhs in
            if lhs.item.createdAt != rhs.item.createdAt {
                return lhs.item.createdAt < rhs.item.createdAt
            }
            return lhs.item.itemId < rhs.item.itemId
        }
    }

    public init(
        address: ServerAddress,
        sessionID: UUID = UUID(),
        loader: InboxLoader?,
        draftStore: any DraftStoring,
        detailFetch: ApprovalDetailFetch? = nil,
        approveCall: ApprovalApproveCall? = nil,
        denyCall: ApprovalDenyCall? = nil,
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
        outcomes: [String: NeedsOutcomeRecord] = [:]
    ) {
        self.items = items
        self.loadState = loadState
        self.banner = banner
        self.updatedAt = updatedAt
        self.openAccountOnAppear = openAccountOnAppear
        self.demoDetails = details
        self.outcomes = outcomes
        self.approvalModels.removeAll()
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
        return approvalModels[id]?.item
    }

    /// Records the outcome of an action on an item and refreshes the inbox when settled.
    public func recordOutcome(item: AttentionItem, outcome: ApprovalOutcome) {
        guard !isRetired else { return }
        outcomes[item.itemId] = NeedsOutcomeRecord(item: item, outcome: outcome)
        if outcome.isTerminal && !isDemo && !reconcilingOutcomeIDs.contains(item.itemId) {
            Task { await refresh() }
        }
    }

    /// Re-reads an unconfirmed outcome card directly from the Needs you list.
    public func checkAgain(itemId: String) async {
        guard !isDemo, !isRetired, let item = item(for: itemId) else { return }
        checkingOutcomeIDs.insert(itemId)
        defer { checkingOutcomeIDs.remove(itemId) }
        let model = approvalModel(for: item)
        await model.checkAgain()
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

    public func choose(option: String, for item: AttentionItem) {
        guard !isOffline else { return }
        do {
            try draftStore.save(option, for: address, itemId: item.itemId)
            drafts[item.itemId] = option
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
    }

    private func reconcileMissingItems(openIDs: Set<String>) async {
        guard detailFetch != nil, !isDemo, !isRetired, !Task.isCancelled else { return }
        var candidateIDs = Set<String>()
        for (id, record) in outcomes where !record.outcome.isTerminal && !openIDs.contains(id) {
            candidateIDs.insert(id)
        }
        for (id, model) in approvalModels where model.isVisible && model.outcome == nil && !openIDs.contains(id) {
            candidateIDs.insert(id)
        }
        for id in candidateIDs.sorted() {
            guard !isRetired, !Task.isCancelled else { return }
            guard !reconcilingOutcomeIDs.contains(id) else { continue }
            guard let model = approvalModel(forID: id) else { continue }
            if model.isSubmitting || model.isAuthenticating { continue }
            reconcilingOutcomeIDs.insert(id)
            await model.syncOutcomeOnce()
            reconcilingOutcomeIDs.remove(id)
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
