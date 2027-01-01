import Foundation

public struct SignInStorageResult: Equatable, Sendable {
    public let saved: Bool
    public let removedFromServer: Bool

    public init(saved: Bool, removedFromServer: Bool) {
        self.saved = saved
        self.removedFromServer = removedFromServer
    }
}

/// Saves the phone token after the exchange. If the Keychain write fails, the server entry that
/// was just created is removed while the token is still in memory. `removedFromServer` says
/// whether that removal was confirmed.
public enum SignInStorage {
    public static func save(
        token: String,
        for address: ServerAddress,
        tokenStore: TokenStore,
        session: URLSession? = nil
    ) async -> SignInStorageResult {
        do {
            try tokenStore.save(token: token, for: address)
            return SignInStorageResult(saved: true, removedFromServer: false)
        } catch {
            let api = PikaAPI(base: address, token: token, session: session)
            do {
                try await api.revokeSelf()
                return SignInStorageResult(saved: false, removedFromServer: true)
            } catch {
                return SignInStorageResult(saved: false, removedFromServer: false)
            }
        }
    }
}
