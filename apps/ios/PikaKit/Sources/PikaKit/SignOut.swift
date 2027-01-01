import Foundation

public struct SignOutResult: Equatable, Sendable {
    public let remoteRevoked: Bool
    public let localTokenDeleted: Bool
    public let localDraftsDeleted: Bool

    public init(remoteRevoked: Bool, localTokenDeleted: Bool, localDraftsDeleted: Bool) {
        self.remoteRevoked = remoteRevoked
        self.localTokenDeleted = localTokenDeleted
        self.localDraftsDeleted = localDraftsDeleted
    }

    public var hasLocalFailure: Bool {
        !localTokenDeleted || !localDraftsDeleted
    }

    /// Exactly what failed, in the words shown on the sign-in screen.
    public var messages: [String] {
        var result: [String] = []
        if !remoteRevoked {
            result.append(String(localized: "Remove this phone in Settings on the web"))
        }
        if !localTokenDeleted {
            result.append(String(localized: "Could not remove the sign-in from this iPhone"))
        }
        if !localDraftsDeleted {
            result.append(String(localized: "Could not remove saved answers from this iPhone"))
        }
        return result
    }
}

/// Sign out always attempts the server revoke and both local deletions, even when one fails.
public enum SignOutFlow {
    public static func run(
        address: ServerAddress,
        token: String,
        tokenStore: TokenStore,
        draftStore: any DraftStoring,
        session: URLSession? = nil
    ) async -> SignOutResult {
        let api = PikaAPI(base: address, token: token, session: session)
        var remoteRevoked = false
        do {
            try await api.revokeSelf()
            remoteRevoked = true
        } catch {
            remoteRevoked = false
        }
        var localTokenDeleted = false
        do {
            try tokenStore.delete(for: address)
            localTokenDeleted = true
        } catch {
            localTokenDeleted = false
        }
        var localDraftsDeleted = false
        do {
            try draftStore.deleteAll(for: address)
            localDraftsDeleted = true
        } catch {
            localDraftsDeleted = false
        }
        return SignOutResult(
            remoteRevoked: remoteRevoked,
            localTokenDeleted: localTokenDeleted,
            localDraftsDeleted: localDraftsDeleted
        )
    }
}
