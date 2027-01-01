import XCTest
@testable import PikaKit

final class SessionRestoreTests: XCTestCase {
    private func address() throws -> ServerAddress {
        try ServerAddress.parse("https://pika.example.com")
    }

    func testNoStoredAddressIsSignedOut() {
        let tokens = TokenStore(backend: MemoryKeychain())
        XCTAssertEqual(SessionRestore.restore(rawAddress: nil, tokenStore: tokens), .none)
        XCTAssertEqual(SessionRestore.restore(rawAddress: "not a url", tokenStore: tokens), .none)
    }

    func testMissingOrEmptyTokenIsSignedOut() throws {
        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        let address = try address()
        XCTAssertEqual(SessionRestore.restore(rawAddress: address.baseString, tokenStore: tokens), .none)
        try keychain.write(
            service: KeychainPolicy.service,
            account: address.baseString,
            data: Data()
        )
        XCTAssertEqual(SessionRestore.restore(rawAddress: address.baseString, tokenStore: tokens), .none)
    }

    func testStoredTokenRestoresTheSession() throws {
        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        let address = try address()
        let token = "pkp_" + String(repeating: "R", count: 43)
        try tokens.save(token: token, for: address)
        XCTAssertEqual(
            SessionRestore.restore(rawAddress: address.baseString, tokenStore: tokens),
            .signedIn(address: address, token: token)
        )
    }

    func testKeychainReadErrorIsNotSignedOutAndKeepsTheToken() throws {
        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        let address = try address()
        let token = "pkp_" + String(repeating: "S", count: 43)
        try tokens.save(token: token, for: address)
        let error = KeychainError(status: -34018)
        keychain.setReadFailure(error)

        XCTAssertEqual(
            SessionRestore.restore(rawAddress: address.baseString, tokenStore: tokens),
            .storageError(address: address)
        )
        XCTAssertEqual(keychain.storedData(for: address.baseString), Data(token.utf8))
        XCTAssertEqual(keychain.deleteCount(for: address.baseString), 0)
        XCTAssertThrowsError(try tokens.token(for: address)) { thrown in
            XCTAssertEqual(thrown as? KeychainError, error)
        }
    }
}
