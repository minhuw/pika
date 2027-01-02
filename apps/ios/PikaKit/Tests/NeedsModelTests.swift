import XCTest
@testable import PikaKit

@MainActor
final class NeedsModelTests: XCTestCase {
    private let address = try! ServerAddress.parse("https://pika.example.com")
    private let start = Date(timeIntervalSince1970: 1_767_000_000)

    private func makeItem(
        id: String = "att-approval",
        kind: String = AttentionKind.hostApproval,
        expiresAt: Int64? = nil
    ) -> AttentionItem {
        AttentionItem(
            itemId: id,
            kind: kind,
            attentionSeq: 1,
            title: "Approve something",
            createdAt: 1_767_000_000_000,
            expiresAt: expiresAt
        )
    }

    private func loader(_ script: LoadScript) -> InboxLoader {
        InboxLoader(fetch: { _ in try script.next() })
    }

    func testEmptySuccessThenOfflineThenRecovery() async {
        let clock = TestClock(start)
        let script = LoadScript([.items([]), .offline, .items([])])
        let model = NeedsModel(
            address: address,
            loader: loader(script),
            draftStore: MemoryDraftStore(),
            clock: { clock.now }
        )

        await model.refresh()
        XCTAssertEqual(model.loadState, .loaded)
        XCTAssertTrue(model.items.isEmpty)
        XCTAssertFalse(model.isFullScreenState, "an empty inbox keeps the header and refreshable list")
        XCTAssertNil(model.banner)
        XCTAssertEqual(model.updatedAt, start)
        XCTAssertEqual(model.nowMs, 1_767_000_000_000)

        clock.advance(120)
        await model.refresh()
        XCTAssertEqual(model.loadState, .loaded)
        XCTAssertTrue(model.items.isEmpty)
        XCTAssertFalse(model.isFullScreenState, "an empty offline inbox keeps the header and banner")
        XCTAssertEqual(model.banner, .offline(updatedAt: start))
        XCTAssertEqual(model.updatedAt, start)
        XCTAssertEqual(model.nowMs, 1_767_000_120_000)

        clock.advance(30)
        await model.refresh()
        XCTAssertEqual(model.loadState, .loaded)
        XCTAssertTrue(model.items.isEmpty)
        XCTAssertFalse(model.isFullScreenState)
        XCTAssertNil(model.banner)
        XCTAssertEqual(model.updatedAt, start.addingTimeInterval(150))
        XCTAssertEqual(model.nowMs, 1_767_000_150_000)
    }

    func testFirstLoadFailureStaysFirstFailed() async {
        let clock = TestClock(start)
        let script = LoadScript([.offline, .items([])])
        let model = NeedsModel(
            address: address,
            loader: loader(script),
            draftStore: MemoryDraftStore(),
            clock: { clock.now }
        )
        await model.refresh()
        XCTAssertEqual(model.loadState, .firstFailed)
        XCTAssertNil(model.banner)
        await model.refresh()
        XCTAssertEqual(model.loadState, .loaded)
    }

    func testTimeLeftKeepsCountingWhileOffline() async {
        let clock = TestClock(start)
        let expiresAt: Int64 = 1_767_000_060_000
        let item = makeItem(expiresAt: expiresAt)
        let script = LoadScript([.items([item]), .offline])
        let model = NeedsModel(
            address: address,
            loader: loader(script),
            draftStore: MemoryDraftStore(),
            clock: { clock.now }
        )

        await model.refresh()
        XCTAssertEqual(model.nowMs, 1_767_000_000_000)
        XCTAssertEqual(TimeText.timeLeft(expiresAtMs: expiresAt, nowMs: model.nowMs), "1 min left")

        clock.advance(120)
        await model.refresh()
        XCTAssertEqual(model.banner, .offline(updatedAt: start))
        XCTAssertEqual(model.updatedAt, start, "a failed load must not move the last good time")
        XCTAssertEqual(model.nowMs, 1_767_000_120_000)
        XCTAssertEqual(TimeText.timeLeft(expiresAtMs: expiresAt, nowMs: model.nowMs), "Expired")
    }

    func testUnauthorizedReportsTheSessionID() async {
        let script = LoadScript([.unauthorized])
        let callbacks = CallbackBox()
        let sessionID = UUID()
        let model = NeedsModel(
            address: address,
            sessionID: sessionID,
            loader: loader(script),
            draftStore: MemoryDraftStore(),
            onUnauthorized: { callbacks.ids.append($0) }
        )
        await model.refresh()
        XCTAssertEqual(callbacks.ids, [sessionID])
        XCTAssertTrue(model.isRetired)
    }

    func testRetiredModelIgnoresALateUnauthorizedReply() async {
        let started = Signal()
        let gate = Gate()
        let inbox = InboxLoader(fetch: { _ in
            await started.signal()
            await gate.wait()
            throw PikaAPIError.unauthorized
        })
        let callbacks = CallbackBox()
        let model = NeedsModel(
            address: address,
            loader: inbox,
            draftStore: MemoryDraftStore(),
            onUnauthorized: { callbacks.ids.append($0) }
        )
        let task = Task { await model.refresh() }
        await started.wait()
        let invalidation = model.retire()
        await invalidation?.value
        await gate.release()
        await task.value
        XCTAssertTrue(callbacks.ids.isEmpty, "a retired session must not sign the new one out")
        XCTAssertTrue(model.isRetired)
    }

    func testRetiredModelIgnoresALateSuccessReply() async {
        let started = Signal()
        let gate = Gate()
        let item = makeItem()
        let inbox = InboxLoader(fetch: { _ in
            await started.signal()
            await gate.wait()
            return AttentionListResponse(attentionSeq: 1, items: [item], hasMore: false)
        })
        let model = NeedsModel(
            address: address,
            loader: inbox,
            draftStore: MemoryDraftStore()
        )
        let task = Task { await model.refresh() }
        await started.wait()
        let invalidation = model.retire()
        await invalidation?.value
        await gate.release()
        await task.value
        XCTAssertTrue(model.items.isEmpty)
        XCTAssertEqual(model.loadState, .firstLoading)
        XCTAssertNil(model.updatedAt)
    }

    func testRetireInvalidatesTheLoader() async throws {
        let started = Signal()
        let gate = Gate()
        let inbox = InboxLoader(fetch: { _ in
            await started.signal()
            await gate.wait()
            return AttentionListResponse(attentionSeq: 1, items: [], hasMore: false)
        })
        let model = NeedsModel(
            address: address,
            loader: inbox,
            draftStore: MemoryDraftStore()
        )
        let load = Task { try await inbox.load() }
        await started.wait()
        let invalidation = model.retire()
        await invalidation?.value
        await gate.release()
        let result = try await load.value
        XCTAssertNil(result, "retire must invalidate a load already on the wire")
    }

    func testLate401FromAnEarlierNeedsModelLeavesTheNewToken() async throws {
        let tracker = SessionTracker()
        let oldID = tracker.start()
        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        let newToken = "pkp_" + String(repeating: "N", count: 43)
        let address = self.address

        let started = Signal()
        let gate = Gate()
        let inbox = InboxLoader(fetch: { _ in
            await started.signal()
            await gate.wait()
            throw PikaAPIError.unauthorized
        })
        let callbacks = CallbackBox()
        let oldModel = NeedsModel(
            address: address,
            sessionID: oldID,
            loader: inbox,
            draftStore: MemoryDraftStore(),
            onUnauthorized: { id in
                callbacks.ids.append(id)
                tracker.handleUnauthorized(sessionID: id, address: address, tokenStore: tokens)
            }
        )
        let task = Task { await oldModel.refresh() }
        await started.wait()

        // Sign out, then sign in again with a new session and token.
        oldModel.retire()
        tracker.clear()
        let newID = tracker.start()
        try tokens.save(token: newToken, for: address)

        await gate.release()
        await task.value

        XCTAssertTrue(callbacks.ids.isEmpty, "the earlier session's callback must not run")
        XCTAssertEqual(try tokens.token(for: address), newToken)
        XCTAssertTrue(tracker.isCurrent(newID))
    }

    func testDraftReadFailureIsReported() {
        let drafts = ScriptedDraftStore()
        drafts.failReads(TestFailure())
        let model = NeedsModel(address: address, loader: nil, draftStore: drafts)
        XCTAssertNotNil(model.draftError)
        XCTAssertTrue(model.drafts.isEmpty)
    }

    func testFailedChoiceSaveIsReportedAndLeavesTheDraftUnchanged() async {
        let item = makeItem(id: "att-question", kind: AttentionKind.botQuestion)
        let script = LoadScript([.items([item])])
        let drafts = ScriptedDraftStore()
        let model = NeedsModel(
            address: address,
            loader: loader(script),
            draftStore: drafts
        )
        await model.refresh()

        drafts.failSaves(TestFailure())
        model.choose(option: "Yes", for: item)
        XCTAssertNotNil(model.draftError)
        XCTAssertNil(model.drafts[item.itemId])
        XCTAssertEqual(drafts.storedDrafts(for: address), [:])

        drafts.failSaves(nil)
        model.choose(option: "Yes", for: item)
        XCTAssertNil(model.draftError)
        let decoded = QuestionDraft.decodeEntries(model.drafts[item.itemId], questionCount: 1)
        XCTAssertEqual(decoded, [QuestionAnswerDraft(chosenOption: "Yes", ownText: "", active: .option)])
    }
}

private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var date: Date

    init(_ date: Date) {
        self.date = date
    }

    var now: Date {
        lock.lock()
        defer { lock.unlock() }
        return date
    }

    func advance(_ seconds: TimeInterval) {
        lock.lock()
        date = date.addingTimeInterval(seconds)
        lock.unlock()
    }
}

private final class LoadScript: @unchecked Sendable {
    enum Step: Sendable {
        case items([AttentionItem])
        case offline
        case unauthorized
        case serverError
    }

    private let lock = NSLock()
    private var steps: [Step]

    init(_ steps: [Step]) {
        self.steps = steps
    }

    func next() throws -> AttentionListResponse {
        lock.lock()
        let step = steps.isEmpty ? Step.items([]) : steps.removeFirst()
        lock.unlock()
        switch step {
        case .items(let items):
            return AttentionListResponse(attentionSeq: 1, items: items, hasMore: false)
        case .offline:
            throw PikaAPIError.offline
        case .unauthorized:
            throw PikaAPIError.unauthorized
        case .serverError:
            throw PikaAPIError.http(status: 500, code: "boom")
        }
    }
}

@MainActor
private final class CallbackBox {
    var ids: [UUID] = []
}

private actor Signal {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var signaled = false

    func wait() async {
        if signaled { return }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
        }
    }

    func signal() {
        signaled = true
        let pending = waiters
        waiters.removeAll()
        for continuation in pending {
            continuation.resume()
        }
    }
}

private actor Gate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var isOpen = false

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
        }
    }

    func release() {
        isOpen = true
        let pending = waiters
        waiters.removeAll()
        for continuation in pending {
            continuation.resume()
        }
    }
}
