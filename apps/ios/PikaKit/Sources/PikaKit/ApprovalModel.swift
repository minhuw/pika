import Foundation
import Observation

public typealias ApprovalDetailFetch = @Sendable (String) async throws -> AttentionItemDetailResponse
public typealias ApprovalApproveCall = @Sendable (String) async throws -> ApproveResult
public typealias ApprovalDenyCall = @Sendable (String) async throws -> DenyReply
public typealias ApprovalSleep = @Sendable (Duration) async throws -> Void

/// Drives both the Approval Summary screen and the Review & Approve screen for one item.
@MainActor
@Observable
public final class ApprovalModel {
    public enum DetailLoadState: Equatable, Sendable {
        case idle
        case loading
        case loaded
        case failed(offline: Bool)
    }

    public static let pollInterval: Duration = .seconds(3)
    public static let pollTimeoutSeconds: TimeInterval = 90
    public static let clockTickInterval: Duration = .seconds(15)

    public private(set) var item: AttentionItem
    public private(set) var detail: AttentionItemDetailResponse?
    public private(set) var detailLoadState: DetailLoadState = .idle
    public private(set) var outcome: ApprovalOutcome?
    public private(set) var submittingAction: ApprovalAction?
    public private(set) var isCheckingAgain = false
    public private(set) var isAuthenticating = false
    public private(set) var authAvailability: OwnerAuthAvailability
    public private(set) var authError: String?
    public private(set) var nowMs: Int64

    public var isSubmitting: Bool { submittingAction != nil }

    private let fetchDetail: ApprovalDetailFetch?
    private let approveCall: ApprovalApproveCall?
    private let denyCall: ApprovalDenyCall?
    private let ownerAuth: any OwnerAuthenticating
    private let clock: @Sendable () -> Date
    private let sleep: ApprovalSleep
    private let clockSleep: ApprovalSleep
    private let fixedNowMs: Int64?
    private let onActionStarted: @MainActor () -> Void
    private let onOutcome: @MainActor (AttentionItem, ApprovalOutcome) -> Void
    private let onAuthenticatingChanged: @MainActor (Bool) -> Void
    private let onUnauthorized: @MainActor () -> Void

    private var visibleTokens: Set<UUID> = []
    private var isBackgrounded = false
    private var isRetired = false
    private var detailTask: Task<Void, Never>?
    private var pollTask: Task<Void, Never>?
    private var clockTask: Task<Void, Never>?
    private var activePollAction: ApprovalAction?
    private var activePollDeadline: Date?
    private var lastPolledState: String?

    public var isDemo: Bool { fetchDetail == nil }

    public var isVisible: Bool {
        !visibleTokens.isEmpty && !isBackgrounded && !isRetired
    }

    public init(
        item: AttentionItem,
        initialDetail: AttentionItemDetailResponse? = nil,
        initialOutcome: ApprovalOutcome? = nil,
        fetchDetail: ApprovalDetailFetch?,
        approveCall: ApprovalApproveCall?,
        denyCall: ApprovalDenyCall?,
        ownerAuth: any OwnerAuthenticating,
        clock: @escaping @Sendable () -> Date = { Date() },
        sleep: @escaping ApprovalSleep = { try await Task.sleep(for: $0) },
        clockSleep: @escaping ApprovalSleep = { try await Task.sleep(for: $0) },
        fixedNowMs: Int64? = nil,
        onActionStarted: @escaping @MainActor () -> Void = {},
        onOutcome: @escaping @MainActor (AttentionItem, ApprovalOutcome) -> Void = { _, _ in },
        onAuthenticatingChanged: @escaping @MainActor (Bool) -> Void = { _ in },
        onUnauthorized: @escaping @MainActor () -> Void = {}
    ) {
        self.item = item
        self.detail = initialDetail
        self.detailLoadState = initialDetail == nil ? .idle : .loaded
        self.outcome = initialOutcome
        self.fetchDetail = fetchDetail
        self.approveCall = approveCall
        self.denyCall = denyCall
        self.ownerAuth = ownerAuth
        self.clock = clock
        self.sleep = sleep
        self.clockSleep = clockSleep
        self.fixedNowMs = fixedNowMs
        self.nowMs = fixedNowMs ?? Int64(clock().timeIntervalSince1970 * 1000)
        self.authAvailability = ownerAuth.availability()
        self.onActionStarted = onActionStarted
        self.onOutcome = onOutcome
        self.onAuthenticatingChanged = onAuthenticatingChanged
        self.onUnauthorized = onUnauthorized
    }

    public func summaryPresentation(calendar: Calendar = .current) -> ApprovalSummaryPresentation {
        ReviewPresentation.summary(item: item, detail: detail, nowMs: nowMs, calendar: calendar)
    }

    public func reviewPresentation(calendar: Calendar = .current) -> ApprovalReviewPresentation {
        ReviewPresentation.review(item: item, detail: detail, nowMs: nowMs, calendar: calendar)
    }

    /// True when the loaded detail belongs to this item, is still open, is complete, and carries
    /// readable JSON-object arguments. The server checks both; the app checks them independently.
    public var hasReadableOpenCall: Bool {
        guard let detail,
              Self.matchesItem(detail, expected: item),
              let call = detail.call,
              call.state == "open",
              call.complete,
              call.args?.objectValue != nil
        else { return false }
        return true
    }

    /// True when the `Approve` button should exist on the Review screen.
    public var showsApproveButton: Bool {
        guard let detail else { return false }
        guard detail.phoneApprove.allowed else { return false }
        guard hasReadableOpenCall else { return false }
        if let outcome {
            return outcome.canRetryApprove
        }
        return true
    }

    /// True only when the loaded detail refuses phone approval (or lacks readable call arguments)
    /// for an open item — never while the detail is loading or has failed to load.
    public var showsApproveOnComputerNotice: Bool {
        guard let detail else { return false }
        guard Self.matchesItem(detail, expected: item) else { return false }
        let state = detail.call?.state ?? detail.item.state
        guard state == "open" else { return false }
        return !(detail.phoneApprove.allowed && hasReadableOpenCall)
    }

    /// True when tapping `Approve` is enabled right now.
    public func canApprove(isOffline: Bool) -> Bool {
        showsApproveButton
            && !isOffline
            && !isSubmitting
            && !isAuthenticating
            && authAvailability.isAvailable
    }

    /// True when the `Deny` button should exist.
    public var showsDenyButton: Bool {
        if let detail {
            let state = detail.call?.state ?? detail.item.state
            if state != "open" { return false }
        } else if item.state != "open" {
            return false
        }
        if let outcome {
            return outcome.canRetryDeny
        }
        return true
    }

    /// True when tapping `Deny` is enabled right now.
    public func canDeny(isOffline: Bool) -> Bool {
        showsDenyButton && !isOffline && !isSubmitting && !isAuthenticating
    }

    /// Called when Summary or Review appears. Multiple pushed screens share one model via distinct tokens.
    public func appear(token: UUID? = nil) {
        guard !isRetired else { return }
        visibleTokens.insert(token ?? Self.defaultToken)
        refreshAuthAvailability()
        updateNow()
        guard !isDemo, isVisible else { return }
        startClockIfNeeded()
        if detail == nil || detailLoadState == .idle {
            Task { await reloadDetail() }
        }
        if let activePollAction, pollTask == nil {
            startPolling(action: activePollAction, resetDeadline: false)
        }
    }

    /// Called when a screen leaves the navigation hierarchy. Polling stops once no screen is visible.
    public func disappear(token: UUID? = nil) {
        visibleTokens.remove(token ?? Self.defaultToken)
        if !isVisible {
            pollTask?.cancel()
            pollTask = nil
            clockTask?.cancel()
            clockTask = nil
            if case .deliveryUnconfirmed(let action, let canApprove, let canDeny, false) = outcome?.kind {
                applyOutcome(
                    ApprovalOutcome(
                        kind: .deliveryUnconfirmed(
                            action: action,
                            canRetryApprove: canApprove,
                            canRetryDeny: canDeny,
                            offersCheckAgain: true
                        ),
                        detail: outcome?.detail
                    )
                )
            }
        }
    }

    /// Called when the app moves between active and background/inactive.
    public func setBackgrounded(_ backgrounded: Bool) {
        isBackgrounded = backgrounded
        if backgrounded {
            pollTask?.cancel()
            pollTask = nil
            clockTask?.cancel()
            clockTask = nil
        } else if isVisible {
            refreshAuthAvailability()
            updateNow()
            if !isDemo {
                startClockIfNeeded()
                if let activePollAction, pollTask == nil {
                    startPolling(action: activePollAction, resetDeadline: false)
                }
            }
        }
    }

    public func retire() {
        isRetired = true
        setAuthenticating(false)
        visibleTokens.removeAll()
        detailTask?.cancel()
        detailTask = nil
        pollTask?.cancel()
        pollTask = nil
        clockTask?.cancel()
        clockTask = nil
        activePollAction = nil
        activePollDeadline = nil
    }

    public func refreshClock() {
        updateNow()
    }

    public func refreshAuthAvailability() {
        authAvailability = ownerAuth.availability()
    }

    /// Syncs a newer list-level item snapshot (for example `botName` or `expiresAt`).
    public func mergeListItem(_ updated: AttentionItem) {
        guard updated.itemId == item.itemId else { return }
        if detail == nil {
            item = updated.preservingBotName(from: item)
        }
    }

    public func reloadDetail() async {
        guard let fetchDetail, !isDemo, !isRetired else { return }
        if let detailTask {
            await detailTask.value
            return
        }
        detailLoadState = .loading
        let task = Task { [weak self] in
            guard let self else { return }
            await self.performDetailLoad(fetch: fetchDetail)
        }
        detailTask = task
        await task.value
        detailTask = nil
    }

    /// Denies the approval without biometric confirmation (section G).
    public func deny(isOffline: Bool = false) async {
        guard !isDemo, !isRetired, canDeny(isOffline: isOffline), let denyCall else { return }
        authError = nil
        submittingAction = .deny
        stopPolling()
        onActionStarted()

        let classification: ApprovalClassification
        do {
            let reply = try await denyCall(item.itemId)
            guard !isRetired else {
                submittingAction = nil
                return
            }
            guard reply.approvalId == item.itemId else {
                throw PikaAPIError.invalidResponse
            }
            updateNow()
            classification = ApprovalOutcomeClassifier.classifyDeny(
                reply,
                expiresAtMs: effectiveExpiresAtMs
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
            classification = ApprovalOutcomeClassifier.classifyDenyError(error)
        } catch is CancellationError {
            submittingAction = nil
            return
        } catch {
            guard !isRetired else {
                submittingAction = nil
                return
            }
            classification = ApprovalOutcomeClassifier.classifyDenyError(.transport(-1))
        }

        submittingAction = nil
        applyOutcome(classification.outcome)

        if classification.pollForSettlement {
            lastPolledState = "executing"
            startPolling(action: .deny, resetDeadline: true)
        } else if classification.readDetailNow {
            await readDetailAfterAction(action: .deny)
        }
    }

    /// Approves the approval after Face ID or passcode verification (section G).
    /// Nothing is approved twice: re-entrant calls and post-submission calls are rejected.
    public func approve(isOffline: Bool = false) async {
        guard !isDemo, !isRetired, canApprove(isOffline: isOffline), let approveCall else { return }
        authError = nil
        setAuthenticating(true)
        let authResult = await ownerAuth.authenticate(reason: "Approve this call")
        setAuthenticating(false)
        guard !isRetired else { return }

        switch authResult {
        case .authenticated:
            break
        case .cancelled:
            return
        case .noPasscode:
            authAvailability = .noPasscode
            return
        case .failed:
            authError = "Could not verify your identity"
            return
        }

        guard canApprove(isOffline: isOffline) else { return }
        submittingAction = .approve
        stopPolling()
        lastPolledState = nil
        onActionStarted()

        let classification: ApprovalClassification
        do {
            let result = try await approveCall(item.itemId)
            guard !isRetired else {
                submittingAction = nil
                return
            }
            let replyApprovalId: String
            switch result {
            case .settled(let reply), .executing(let reply):
                replyApprovalId = reply.approvalId
            }
            guard replyApprovalId == item.itemId else {
                throw PikaAPIError.invalidResponse
            }
            updateNow()
            classification = ApprovalOutcomeClassifier.classifyApprove(
                result,
                expiresAtMs: effectiveExpiresAtMs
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
            classification = ApprovalOutcomeClassifier.classifyApproveError(
                error,
                expiresAtMs: effectiveExpiresAtMs
            )
        } catch is CancellationError {
            submittingAction = nil
            return
        } catch {
            guard !isRetired else {
                submittingAction = nil
                return
            }
            classification = ApprovalOutcomeClassifier.classifyApproveError(
                .transport(-1),
                expiresAtMs: effectiveExpiresAtMs
            )
        }

        submittingAction = nil
        applyOutcome(classification.outcome)

        if case .phoneCannotApprove(let code) = classification.outcome.kind, let existing = detail {
            detail = AttentionItemDetailResponse(
                item: existing.item,
                call: existing.call,
                phoneApprove: PhoneApprove(allowed: false, code: code)
            )
        }

        if classification.pollForSettlement {
            if classification.outcome.kind == .running {
                lastPolledState = "executing"
            }
            startPolling(action: .approve, resetDeadline: true)
        } else if classification.readDetailNow {
            await readDetailAfterAction(
                action: .approve,
                preserveOutcomeDetail: classification.preserveOutcomeDetail
            )
        }
    }

    /// Manual `Check again` after a 90 s timeout or unconfirmed delivery.
    public func checkAgain() async {
        guard let fetchDetail, !isDemo, !isRetired, !isCheckingAgain else { return }
        isCheckingAgain = true
        defer { isCheckingAgain = false }

        let action: ApprovalAction
        if case .deliveryUnconfirmed(let currentAction, _, _, _) = outcome?.kind {
            action = currentAction
        } else {
            action = activePollAction ?? .approve
        }

        do {
            let fresh = try await fetchDetail(item.itemId)
            guard !isRetired else { return }
            guard Self.matchesItem(fresh, expected: item) else {
                throw PikaAPIError.invalidResponse
            }
            updateNow()
            adopt(detail: fresh)
            let state = fresh.call?.state ?? fresh.item.state
            lastPolledState = state
            if let settled = ApprovalOutcomeClassifier.settledOutcome(from: fresh) {
                stopPolling()
                applyOutcome(settled)
            } else if state == "executing" {
                applyOutcome(ApprovalOutcome(kind: .running, detail: nil))
                startPolling(action: action, resetDeadline: true)
            } else if state == "open" {
                stopPolling()
                applyOutcome(
                    ApprovalOutcome(
                        kind: .deliveryUnconfirmed(
                            action: action,
                            canRetryApprove: action == .approve && fresh.phoneApprove.allowed && hasReadableOpenCall,
                            canRetryDeny: true,
                            offersCheckAgain: true
                        ),
                        detail: nil
                    )
                )
            }
        } catch let error as PikaAPIError where error == .unauthorized {
            handleUnauthorized()
        } catch let error as PikaAPIError where Self.isNotFound(error) {
            stopPolling()
            applyOutcome(ApprovalOutcome(kind: .gone, detail: nil))
        } catch {
            guard !isRetired else { return }
            if outcome?.offersCheckAgain != true {
                applyOutcome(
                    ApprovalOutcome(
                        kind: .deliveryUnconfirmed(
                            action: action,
                            canRetryApprove: false,
                            canRetryDeny: false,
                            offersCheckAgain: true
                        ),
                        detail: nil
                    )
                )
            }
        }
    }

    /// Reads `GET /api/v1/attention/:id` once (for example when a list refresh no longer lists an
    /// item that is `Running`, `Delivery unconfirmed`, or open on screen) and updates to the real
    /// outcome without starting a background poll loop when no screen is visible.
    public func syncOutcomeOnce() async {
        guard let fetchDetail, !isDemo, !isRetired, !isSubmitting, !isAuthenticating else { return }
        let action: ApprovalAction
        if case .deliveryUnconfirmed(let currentAction, _, _, _) = outcome?.kind {
            action = currentAction
        } else {
            action = activePollAction ?? .approve
        }

        do {
            let fresh = try await fetchDetail(item.itemId)
            guard !isRetired else { return }
            guard Self.matchesItem(fresh, expected: item) else { return }
            updateNow()
            adopt(detail: fresh)
            let state = fresh.call?.state ?? fresh.item.state
            lastPolledState = state
            if let settled = ApprovalOutcomeClassifier.settledOutcome(from: fresh) {
                stopPolling()
                applyOutcome(settled)
            } else if state == "executing" {
                applyOutcome(ApprovalOutcome(kind: .running, detail: nil))
                if isVisible && pollTask == nil {
                    startPolling(action: action, resetDeadline: false)
                }
            } else if state == "open" {
                if case .deliveryUnconfirmed = outcome?.kind {
                    applyOutcome(
                        ApprovalOutcome(
                            kind: .deliveryUnconfirmed(
                                action: action,
                                canRetryApprove: action == .approve && fresh.phoneApprove.allowed && hasReadableOpenCall,
                                canRetryDeny: true,
                                offersCheckAgain: true
                            ),
                            detail: nil
                        )
                    )
                }
            }
        } catch let error as PikaAPIError where error == .unauthorized {
            handleUnauthorized()
        } catch let error as PikaAPIError where Self.isNotFound(error) {
            stopPolling()
            applyOutcome(ApprovalOutcome(kind: .gone, detail: nil))
        } catch {
            guard !isRetired else { return }
            if case .deliveryUnconfirmed(let currentAction, let canApprove, let canDeny, false) = outcome?.kind {
                applyOutcome(
                    ApprovalOutcome(
                        kind: .deliveryUnconfirmed(
                            action: currentAction,
                            canRetryApprove: canApprove,
                            canRetryDeny: canDeny,
                            offersCheckAgain: true
                        ),
                        detail: outcome?.detail
                    )
                )
            }
        }
    }

    /// Awaits the current polling task if one is running. Used by unit tests with a fake clock.
    public func waitForPollingToFinish() async {
        await pollTask?.value
    }

    /// Verifies that a server detail reply belongs to the shown approval item, conversation, and Bot.
    public static func matchesItem(_ detail: AttentionItemDetailResponse, expected item: AttentionItem) -> Bool {
        guard detail.item.itemId == item.itemId else { return false }
        if let call = detail.call {
            guard call.approvalId == item.itemId else { return false }
            if let expectedConvId = item.convId, !expectedConvId.isEmpty,
               call.conversationId != expectedConvId {
                return false
            }
            if let expectedBotId = item.botId, !expectedBotId.isEmpty,
               let callBotId = call.botId, !callBotId.isEmpty,
               callBotId != expectedBotId {
                return false
            }
        }
        return true
    }

    private static let defaultToken = UUID()

    private func setAuthenticating(_ active: Bool) {
        guard isAuthenticating != active else { return }
        isAuthenticating = active
        onAuthenticatingChanged(active)
    }

    private func startClockIfNeeded() {
        guard isVisible, !isDemo, fixedNowMs == nil, clockTask == nil else { return }
        let tick = clockSleep
        clockTask = Task { [weak self] in
            while !Task.isCancelled {
                do {
                    try await tick(Self.clockTickInterval)
                } catch {
                    return
                }
                guard let self, self.isVisible, !self.isRetired, !Task.isCancelled else { return }
                self.updateNow()
            }
        }
    }

    private var effectiveExpiresAtMs: Int64? {
        detail?.call?.expiresAt ?? detail?.item.expiresAt ?? item.expiresAt
    }

    private func updateNow() {
        nowMs = fixedNowMs ?? Int64(clock().timeIntervalSince1970 * 1000)
    }

    private func adopt(detail fresh: AttentionItemDetailResponse) {
        let mergedItem = fresh.item.preservingBotName(from: item)
        self.item = mergedItem
        self.detail = AttentionItemDetailResponse(
            item: mergedItem,
            call: fresh.call,
            phoneApprove: fresh.phoneApprove
        )
        self.detailLoadState = .loaded
    }

    private func applyOutcome(_ next: ApprovalOutcome) {
        outcome = next
        onOutcome(item, next)
    }

    private func stopPolling() {
        pollTask?.cancel()
        pollTask = nil
        activePollAction = nil
        activePollDeadline = nil
    }

    private func handleUnauthorized() {
        guard !isRetired else { return }
        retire()
        onUnauthorized()
    }

    private func performDetailLoad(fetch: ApprovalDetailFetch) async {
        do {
            let fresh = try await fetch(item.itemId)
            guard !isRetired, !Task.isCancelled else { return }
            guard Self.matchesItem(fresh, expected: item) else {
                detailLoadState = .failed(offline: false)
                return
            }
            updateNow()
            adopt(detail: fresh)
            if outcome == nil {
                if let settled = ApprovalOutcomeClassifier.settledOutcome(from: fresh) {
                    applyOutcome(settled)
                } else if (fresh.call?.state ?? fresh.item.state) == "executing" {
                    applyOutcome(ApprovalOutcome(kind: .running, detail: nil))
                    lastPolledState = "executing"
                    startPolling(action: .approve, resetDeadline: true)
                }
            }
        } catch is CancellationError {
            return
        } catch let error as PikaAPIError where error == .unauthorized {
            handleUnauthorized()
        } catch let error as PikaAPIError where Self.isNotFound(error) {
            guard !isRetired else { return }
            detailLoadState = .loaded
            applyOutcome(ApprovalOutcome(kind: .gone, detail: nil))
        } catch {
            guard !isRetired, !Task.isCancelled else { return }
            let offline: Bool
            if let apiError = error as? PikaAPIError, apiError == .offline {
                offline = true
            } else if let urlError = error as? URLError, PikaHTTP.isOffline(urlError) {
                offline = true
            } else {
                offline = false
            }
            detailLoadState = .failed(offline: offline)
        }
    }

    /// Reads `GET /api/v1/attention/:id` once immediately after `409 state`, `deny transitioned: false`,
    /// or an unclear `deny` response.
    private func readDetailAfterAction(
        action: ApprovalAction,
        preserveOutcomeDetail: Bool = false
    ) async {
        guard let fetchDetail, !isRetired else { return }
        let priorOutcome = outcome
        do {
            let fresh = try await fetchDetail(item.itemId)
            guard !isRetired else { return }
            guard Self.matchesItem(fresh, expected: item) else {
                throw PikaAPIError.invalidResponse
            }
            updateNow()
            adopt(detail: fresh)
            let state = fresh.call?.state ?? fresh.item.state
            lastPolledState = state
            if let settled = ApprovalOutcomeClassifier.settledOutcome(from: fresh) {
                if preserveOutcomeDetail,
                   let priorDetail = priorOutcome?.detail,
                   !priorDetail.isEmpty,
                   settled.kind == priorOutcome?.kind {
                    applyOutcome(ApprovalOutcome(kind: settled.kind, detail: priorDetail))
                } else {
                    applyOutcome(settled)
                }
            } else if state == "executing" {
                applyOutcome(ApprovalOutcome(kind: .running, detail: nil))
                startPolling(action: action, resetDeadline: true)
            } else if state == "open" {
                if case .deliveryUnconfirmed = outcome?.kind {
                    applyOutcome(
                        ApprovalOutcome(
                            kind: .deliveryUnconfirmed(
                                action: action,
                                canRetryApprove: false,
                                canRetryDeny: action == .deny,
                                offersCheckAgain: true
                            ),
                            detail: nil
                        )
                    )
                }
            }
        } catch let error as PikaAPIError where error == .unauthorized {
            handleUnauthorized()
        } catch let error as PikaAPIError where Self.isNotFound(error) {
            if case .deliveryUnconfirmed = outcome?.kind {
                applyOutcome(ApprovalOutcome(kind: .gone, detail: nil))
            }
        } catch {
            if case .deliveryUnconfirmed(let currentAction, _, _, _) = outcome?.kind {
                applyOutcome(
                    ApprovalOutcome(
                        kind: .deliveryUnconfirmed(
                            action: currentAction,
                            canRetryApprove: false,
                            canRetryDeny: currentAction == .deny,
                            offersCheckAgain: true
                        ),
                        detail: nil
                    )
                )
            }
        }
    }

    private func startPolling(action: ApprovalAction, resetDeadline: Bool) {
        activePollAction = action
        if resetDeadline || activePollDeadline == nil {
            activePollDeadline = clock().addingTimeInterval(Self.pollTimeoutSeconds)
        }
        guard isVisible, !isRetired, let fetchDetail else { return }
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            await self?.runPollLoop(action: action, fetch: fetchDetail)
        }
    }

    private func runPollLoop(action: ApprovalAction, fetch: ApprovalDetailFetch) async {
        let deadline = activePollDeadline ?? clock()
        var pastDeadlineCheckDone = false

        while isVisible && !isRetired && !Task.isCancelled {
            let overdue = clock() >= deadline
            if overdue && pastDeadlineCheckDone {
                finishPollTimeout(action: action)
                return
            }
            if !overdue {
                do {
                    try await sleep(Self.pollInterval)
                } catch {
                    return
                }
                guard isVisible && !isRetired && !Task.isCancelled else { return }
            } else {
                pastDeadlineCheckDone = true
            }

            do {
                let fresh = try await fetch(item.itemId)
                guard isVisible && !isRetired && !Task.isCancelled else { return }
                guard Self.matchesItem(fresh, expected: item) else {
                    throw PikaAPIError.invalidResponse
                }
                updateNow()
                adopt(detail: fresh)
                let state = fresh.call?.state ?? fresh.item.state
                lastPolledState = state
                if let settled = ApprovalOutcomeClassifier.settledOutcome(from: fresh) {
                    stopPolling()
                    applyOutcome(settled)
                    return
                }
                if state == "executing" {
                    applyOutcome(ApprovalOutcome(kind: .running, detail: nil))
                }
            } catch is CancellationError {
                return
            } catch let error as PikaAPIError where error == .unauthorized {
                handleUnauthorized()
                return
            } catch let error as PikaAPIError where Self.isNotFound(error) {
                stopPolling()
                applyOutcome(ApprovalOutcome(kind: .gone, detail: nil))
                return
            } catch {
                // Transient poll failure: keep waiting until the 90 s cap.
            }

            if clock() >= deadline {
                finishPollTimeout(action: action)
                return
            }
        }
    }

    private func finishPollTimeout(action: ApprovalAction) {
        let canApproveAgain = action == .approve
            && lastPolledState == "open"
            && (detail?.phoneApprove.allowed ?? false)
            && hasReadableOpenCall
        let canDenyAgain = lastPolledState == "open"
        stopPolling()
        applyOutcome(
            ApprovalOutcome(
                kind: .deliveryUnconfirmed(
                    action: action,
                    canRetryApprove: canApproveAgain,
                    canRetryDeny: canDenyAgain,
                    offersCheckAgain: true
                ),
                detail: nil
            )
        )
    }

    private static func isNotFound(_ error: PikaAPIError) -> Bool {
        if case .http(let status, _, _, _, _, _) = error, status == 404 {
            return true
        }
        return false
    }
}
