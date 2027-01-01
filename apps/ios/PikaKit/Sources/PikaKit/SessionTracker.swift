import Foundation

/// Remembers which sign-in is current so a late 401 from an earlier session changes nothing.
@MainActor
public final class SessionTracker {
    public private(set) var current: UUID?

    public init() {}

    @discardableResult
    public func start() -> UUID {
        let id = UUID()
        current = id
        return id
    }

    public func isCurrent(_ id: UUID) -> Bool {
        current == id
    }

    public func clear() {
        current = nil
    }

    /// Deletes the token only when `sessionID` is the current session. Returns whether it was.
    @discardableResult
    public func handleUnauthorized(
        sessionID id: UUID,
        address: ServerAddress,
        tokenStore: TokenStore
    ) -> Bool {
        guard current == id else { return false }
        try? tokenStore.delete(for: address)
        current = nil
        return true
    }
}
