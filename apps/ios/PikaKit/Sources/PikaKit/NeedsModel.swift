import Foundation
import Observation

enum NeedsBanner: Equatable {
    case offline(updatedAt: Date)
    case refreshFailed(updatedAt: Date)
}

@MainActor
@Observable
final class NeedsModel {
    enum LoadState: Equatable {
        case firstLoading
        case firstFailed
        case loaded
    }

    let address: ServerAddress
    let sessionID: UUID
    var items: [AttentionItem] = []
    var loadState: LoadState = .firstLoading
    var banner: NeedsBanner?
    var updatedAt: Date?
    var nowMs: Int64
    var drafts: [String: String]
    var draftError: String?
    var openAccountOnAppear = false
    private(set) var isRetired = false

    private let loader: InboxLoader?
    private let draftStore: any DraftStoring
    private let clock: @Sendable () -> Date
    private let onUnauthorized: @MainActor (UUID) -> Void
    private let fixedNowMs: Int64?
    private var pollTask: Task<Void, Never>?
    private var loadTask: Task<Void, Never>?

    var isDemo: Bool { loader == nil }

    var isOffline: Bool {
        if case .offline = banner { return true }
        return false
    }

    /// Only the first load and a failed first load take the whole screen; a loaded inbox
    /// (empty or not) keeps the header, banner and refreshable list.
    var isFullScreenState: Bool {
        switch loadState {
        case .firstLoading, .firstFailed: return true
        case .loaded: return false
        }
    }

    init(
        address: ServerAddress,
        sessionID: UUID = UUID(),
        loader: InboxLoader?,
        draftStore: any DraftStoring,
        clock: @escaping @Sendable () -> Date = { Date() },
        fixedNowMs: Int64? = nil,
        onUnauthorized: @escaping @MainActor (UUID) -> Void = { _ in }
    ) {
        self.address = address
        self.sessionID = sessionID
        self.loader = loader
        self.draftStore = draftStore
        self.clock = clock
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

    func seedDemo(
        items: [AttentionItem],
        loadState: LoadState,
        banner: NeedsBanner? = nil,
        updatedAt: Date? = nil,
        openAccountOnAppear: Bool = false
    ) {
        self.items = items
        self.loadState = loadState
        self.banner = banner
        self.updatedAt = updatedAt
        self.openAccountOnAppear = openAccountOnAppear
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

    /// At launch, on return to the foreground, and on view appear: load once and poll every 10 s.
    func foreground() {
        guard !isDemo, !isRetired else { return }
        Task { await refresh() }
        startPolling()
    }

    func background() {
        guard !isDemo else { return }
        pollTask?.cancel()
        pollTask = nil
    }

    /// Sign-out and 401: stop polling and any load in flight, and throw away replies still on the wire.
    @discardableResult
    func retire() -> Task<Void, Never>? {
        guard !isRetired else { return nil }
        isRetired = true
        pollTask?.cancel()
        pollTask = nil
        loadTask?.cancel()
        loadTask = nil
        guard let loader else { return nil }
        return Task { await loader.invalidate() }
    }

    func refresh() async {
        guard let loader, !isDemo, !isRetired else { return }
        if let loadTask {
            await loadTask.value
            return
        }
        let task = Task { [weak self] in
            guard let self else { return }
            await self.performLoad(loader: loader)
        }
        loadTask = task
        await task.value
        loadTask = nil
    }

    func choose(option: String, for item: AttentionItem) {
        guard !isOffline else { return }
        do {
            try draftStore.save(option, for: address, itemId: item.itemId)
            drafts[item.itemId] = option
            draftError = nil
        } catch {
            draftError = String(localized: "Could not save your answer on this iPhone")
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
            loadState = .loaded
            updatedAt = now
            banner = nil
            nowMs = Int64(now.timeIntervalSince1970 * 1000)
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
