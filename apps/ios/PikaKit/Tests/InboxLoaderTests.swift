import XCTest
@testable import PikaKit

final class InboxLoaderTests: XCTestCase {
    private static func item(
        _ id: String,
        seq: Int64,
        createdAt: Int64 = 1_000,
        kind: String = "bot_need"
    ) -> AttentionItem {
        AttentionItem(
            itemId: id,
            kind: kind,
            attentionSeq: seq,
            title: id,
            createdAt: createdAt
        )
    }

    private static func page(
        items: [AttentionItem] = [],
        closed: [AttentionClosed] = [],
        hasMore: Bool = false,
        seq: Int64 = 100
    ) -> AttentionListResponse {
        AttentionListResponse(
            attentionSeq: seq,
            items: items,
            closed: closed,
            hasMore: hasMore
        )
    }

    private static func closed(_ id: String, seq: Int64) -> AttentionClosed {
        AttentionClosed(
            itemId: id,
            kind: "bot_need",
            closedState: "dismissed",
            attentionSeq: seq,
            closedAt: 2_000
        )
    }

    /// A fetcher that records every request and answers from a handler.
    private actor Recorder {
        private(set) var requests: [AttentionListRequest] = []
        private let handler: @Sendable (AttentionListRequest, Int) async throws -> AttentionListResponse

        init(_ handler: @escaping @Sendable (AttentionListRequest, Int) async throws -> AttentionListResponse) {
            self.handler = handler
        }

        func fetch(_ request: AttentionListRequest) async throws -> AttentionListResponse {
            requests.append(request)
            return try await handler(request, requests.count - 1)
        }
    }

    func testFirstPageWithoutMoreReturnsSortedItems() async throws {
        let recorder = Recorder { _, _ in
            Self.page(
                items: [
                    Self.item("c", seq: 3, createdAt: 30),
                    Self.item("b", seq: 2, createdAt: 10),
                    Self.item("a", seq: 1, createdAt: 10),
                ]
            )
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        let result = try unwrap(await loader.load())
        XCTAssertEqual(result.items.map(\.itemId), ["a", "b", "c"])
        XCTAssertEqual(result.generation, 1)
        let requests = await recorder.requests
        XCTAssertEqual(requests, [AttentionListRequest(sinceSeq: nil, limit: 200)])
    }

    func testClosedTombstoneRemovesAnOlderEntry() async throws {
        let recorder = Recorder { request, _ in
            if request.sinceSeq == nil {
                return Self.page(items: [Self.item("first", seq: 1)], hasMore: true)
            }
            if request.sinceSeq == 0 {
                return Self.page(
                    items: [Self.item("a", seq: 1), Self.item("b", seq: 2)],
                    hasMore: true,
                    seq: 2
                )
            }
            if request.sinceSeq == 2 {
                return Self.page(closed: [Self.closed("a", seq: 3)], seq: 3)
            }
            return Self.page()
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        let result = try unwrap(await loader.load())
        XCTAssertEqual(result.items.map(\.itemId), ["b"])
        let requests = await recorder.requests.map(\.sinceSeq)
        XCTAssertEqual(requests, [nil, 0, 2])
    }

    func testItemsCutOffUsesTheSmallerOfItemsAndClosed() async throws {
        let recorder = Recorder { request, _ in
            if request.sinceSeq == nil {
                return Self.page(hasMore: true)
            }
            if request.sinceSeq == 0 {
                return Self.page(
                    items: [Self.item("a", seq: 1), Self.item("b", seq: 2)],
                    closed: [Self.closed("gone", seq: 1)],
                    hasMore: true,
                    seq: 2
                )
            }
            if request.sinceSeq == 1 {
                return Self.page(items: [Self.item("d", seq: 3)], seq: 3)
            }
            return Self.page()
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        let result = try unwrap(await loader.load())
        XCTAssertEqual(result.items.map(\.itemId), ["a", "b", "d"])
        let requests = await recorder.requests.map(\.sinceSeq)
        XCTAssertEqual(requests, [nil, 0, 1])
    }

    func testClosedOnlyPageAdvancesTheCursor() async throws {
        let recorder = Recorder { request, _ in
            if request.sinceSeq == nil {
                return Self.page(hasMore: true)
            }
            if request.sinceSeq == 0 {
                return Self.page(
                    items: [Self.item("a", seq: 1)],
                    hasMore: true,
                    seq: 1
                )
            }
            if request.sinceSeq == 1 {
                return Self.page(closed: [Self.closed("a", seq: 4)], seq: 4)
            }
            return Self.page()
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        let result = try unwrap(await loader.load())
        XCTAssertEqual(result.items.map(\.itemId), [])
        let requests = await recorder.requests.map(\.sinceSeq)
        XCTAssertEqual(requests, [nil, 0, 1])
    }

    func testNewerAttentionSeqWinsAndClosedDoesNotRemoveNewer() async throws {
        let recorder = Recorder { request, _ in
            if request.sinceSeq == nil {
                return Self.page(hasMore: true)
            }
            if request.sinceSeq == 0 {
                return Self.page(items: [Self.item("a", seq: 1)], hasMore: true, seq: 1)
            }
            if request.sinceSeq == 1 {
                return Self.page(
                    items: [Self.item("a", seq: 3)],
                    closed: [Self.closed("a", seq: 2)],
                    hasMore: true,
                    seq: 3
                )
            }
            if request.sinceSeq == 2 {
                return Self.page(
                    items: [Self.item("a", seq: 2)],
                    seq: 3
                )
            }
            return Self.page()
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        let result = try unwrap(await loader.load())
        XCTAssertEqual(result.items.map(\.attentionSeq), [3])
        let requests = await recorder.requests.map(\.sinceSeq)
        XCTAssertEqual(requests, [nil, 0, 1, 2])
    }

    func testNoProgressFails() async throws {
        let recorder = Recorder { request, _ in
            if request.sinceSeq == nil {
                return Self.page(hasMore: true)
            }
            if request.sinceSeq == 0 {
                return Self.page(items: [Self.item("a", seq: 5)], hasMore: true, seq: 5)
            }
            if request.sinceSeq == 5 {
                return Self.page(items: [Self.item("a", seq: 5)], hasMore: true, seq: 5)
            }
            return Self.page()
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        do {
            _ = try await loader.load()
            XCTFail("expected noProgress")
        } catch let error as InboxLoadError {
            XCTAssertEqual(error, .noProgress)
        }
        let requests = await recorder.requests.count
        XCTAssertEqual(requests, 3)
    }

    func testEmptyPageWithMoreFailsInsteadOfLooping() async throws {
        let recorder = Recorder { request, _ in
            if request.sinceSeq == nil {
                return Self.page(hasMore: true)
            }
            return Self.page(hasMore: true)
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        do {
            _ = try await loader.load()
            XCTFail("expected noProgress")
        } catch let error as InboxLoadError {
            XCTAssertEqual(error, .noProgress)
        }
        let requests = await recorder.requests.count
        XCTAssertEqual(requests, 2)
    }

    func testOneHundredPagesStillHasMoreFails() async throws {
        let recorder = Recorder { request, _ in
            let base = request.sinceSeq ?? 0
            return Self.page(
                items: [Self.item("item-\(base + 1)", seq: base + 1)],
                hasMore: true,
                seq: base + 1
            )
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        do {
            _ = try await loader.load()
            XCTFail("expected tooManyPages")
        } catch let error as InboxLoadError {
            XCTAssertEqual(error, .tooManyPages)
        }
        let requests = await recorder.requests.count
        XCTAssertEqual(requests, 101, "one first page plus at most 100 delta pages")
    }

    func testNinetyNineDeltaPagesThenDoneSucceeds() async throws {
        let recorder = Recorder { request, _ in
            let base = request.sinceSeq ?? 0
            let done = base >= 99
            return Self.page(
                items: [Self.item("item-\(base + 1)", seq: base + 1)],
                hasMore: !done,
                seq: base + 1
            )
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        let result = try unwrap(await loader.load())
        XCTAssertEqual(result.items.count, 100)
        let requests = await recorder.requests.count
        XCTAssertEqual(requests, 101)
    }

    func testFetchErrorPropagates() async {
        struct Boom: Error, Equatable {}
        let recorder = Recorder { _, _ in throw Boom() }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        do {
            _ = try await loader.load()
            XCTFail("expected failure")
        } catch let error as Boom {
            XCTAssertEqual(error, Boom())
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }

    func testALateReplyIsThrownAway() async throws {
        let firstStarted = AsyncSignal()
        let releaseFirst = AsyncGate()

        let recorder = Recorder { _, index in
            if index == 0 {
                await firstStarted.signal()
                await releaseFirst.wait()
                return Self.page(items: [Self.item("old", seq: 1)], seq: 1)
            }
            return Self.page(items: [Self.item("new", seq: 2)], seq: 2)
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })

        let oldLoad = Task { try await loader.load() }
        await firstStarted.wait()
        let newLoad = try await loader.load()
        XCTAssertEqual(newLoad?.items.map(\.itemId), ["new"])
        await releaseFirst.release()
        let oldResult = try await oldLoad.value
        XCTAssertNil(oldResult, "a reply with an old load number must be discarded")
    }

    func testInvalidateDiscardsTheLoadInFlight() async throws {
        let started = AsyncSignal()
        let release = AsyncGate()
        let recorder = Recorder { _, _ in
            await started.signal()
            await release.wait()
            return Self.page(items: [Self.item("a", seq: 1)])
        }
        let loader = InboxLoader(fetch: { try await recorder.fetch($0) })
        let load = Task { try await loader.load() }
        await started.wait()
        await loader.invalidate()
        await release.release()
        let result = try await load.value
        XCTAssertNil(result)
    }
}

private func unwrap<T>(
    _ value: T?,
    file: StaticString = #filePath,
    line: UInt = #line
) throws -> T {
    guard let value else {
        XCTFail("unexpected nil", file: file, line: line)
        throw CancellationError()
    }
    return value
}

private actor AsyncSignal {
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

private actor AsyncGate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var isOpen = false

    func wait() async {
        if isOpen { return }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
        }
    }

    func release() {
        self.isOpen = true
        let pending = waiters
        waiters.removeAll()
        for continuation in pending {
            continuation.resume()
        }
    }
}
