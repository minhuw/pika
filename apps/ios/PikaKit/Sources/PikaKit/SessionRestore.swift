import Foundation

/// Decides what to do at launch with the saved base address and Keychain token. A Keychain read
/// error is not the same as being signed out: nothing is deleted and the owner can retry.
public enum SessionRestore {
    public enum Outcome: Equatable, Sendable {
        case none
        case signedIn(address: ServerAddress, token: String)
        case storageError(address: ServerAddress)
    }

    public static func restore(rawAddress: String?, tokenStore: TokenStore) -> Outcome {
        guard let rawAddress, let address = try? ServerAddress.parse(rawAddress) else {
            return .none
        }
        do {
            guard let token = try tokenStore.token(for: address), !token.isEmpty else {
                return .none
            }
            return .signedIn(address: address, token: token)
        } catch {
            return .storageError(address: address)
        }
    }
}
