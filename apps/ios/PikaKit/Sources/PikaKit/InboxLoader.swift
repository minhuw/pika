import Foundation

/// One `GET /api/v1/attention` request. `sinceSeq` is nil for the first page.
public struct AttentionListRequest: Equatable, Sendable {
    public let sinceSeq: Int64?
    public let limit: Int

    public init(sinceSeq: Int64?, limit: Int) {
        self.sinceSeq = sinceSeq
        self.limit = limit
    }
}

public typealias AttentionPageFetch = @Sendable (AttentionListRequest) async throws -> AttentionListResponse

public enum InboxLoadError: Error, Equatable, Sendable {
    case noProgress
    case tooManyPages
}

public struct InboxLoadResult: Equatable, Sendable {
    public let generation: Int
    public let items: [AttentionItem]

    public init(generation: Int, items: [AttentionItem]) {
        self.generation = generation
        self.items = items
    }
}

/// Loads the whole open list as section F describes: the first page replaces the list, and every
/// later page is a delta whose items are merged and whose closed tombstones remove older entries.
public actor InboxLoader {
    public static let pageLimit = 200
    public static let maxPages = 100

    private let fetch: AttentionPageFetch
    private var generation = 0

    public init(fetch: @escaping AttentionPageFetch) {
        self.fetch = fetch
    }

    /// Raises the load number so any reply still in flight is thrown away (an action did this).
    public func invalidate() {
        generation += 1
    }

    /// Runs one complete load. Returns nil when a newer load or `invalidate()` superseded this one.
    public func load() async throws -> InboxLoadResult? {
        generation += 1
        let mine = generation

        let first: AttentionListResponse
        do {
            first = try await fetch(AttentionListRequest(sinceSeq: nil, limit: Self.pageLimit))
        } catch {
            return try throwUnlessCurrent(mine, error: error)
        }
        guard isCurrent(mine) else { return nil }
        if !first.hasMore {
            return InboxLoadResult(generation: mine, items: Self.sorted(first.items))
        }

        var entries: [String: AttentionItem] = [:]
        var cursor: Int64 = 0

        for _ in 0..<Self.maxPages {
            let page: AttentionListResponse
            do {
                page = try await fetch(AttentionListRequest(sinceSeq: cursor, limit: Self.pageLimit))
            } catch {
                return try throwUnlessCurrent(mine, error: error)
            }
            guard isCurrent(mine) else { return nil }

            for item in page.items {
                if let existing = entries[item.itemId], existing.attentionSeq > item.attentionSeq {
                    continue
                }
                entries[item.itemId] = item
            }
            for closed in page.closed {
                if let existing = entries[closed.itemId], existing.attentionSeq <= closed.attentionSeq {
                    entries.removeValue(forKey: closed.itemId)
                }
            }
            if !page.hasMore {
                return InboxLoadResult(generation: mine, items: Self.sorted(Array(entries.values)))
            }

            let newestItem = page.items.map(\.attentionSeq).max()
            let newestClosed = page.closed.map(\.attentionSeq).max()
            let next: Int64
            switch (newestItem, newestClosed) {
            case let (item?, closed?): next = min(item, closed)
            case let (item?, nil): next = item
            case let (nil, closed?): next = closed
            case (nil, nil): next = cursor
            }
            guard next > cursor else { throw InboxLoadError.noProgress }
            cursor = next
        }
        throw InboxLoadError.tooManyPages
    }

    private func isCurrent(_ mine: Int) -> Bool {
        mine == generation && !Task.isCancelled
    }

    private func throwUnlessCurrent(_ mine: Int, error: Error) throws -> InboxLoadResult? {
        if mine != generation { return nil }
        throw error
    }

    private static func sorted(_ items: [AttentionItem]) -> [AttentionItem] {
        items.sorted { lhs, rhs in
            if lhs.createdAt != rhs.createdAt { return lhs.createdAt < rhs.createdAt }
            return lhs.itemId < rhs.itemId
        }
    }
}
