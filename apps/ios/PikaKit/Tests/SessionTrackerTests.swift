import XCTest
@testable import PikaKit

@MainActor
final class SessionTrackerTests: XCTestCase {
    private let address = try! ServerAddress.parse("https://pika.example.com")

    func testLateUnauthorizedFromAnEarlierSessionChangesNothing() throws {
        let tracker = SessionTracker()
        let oldID = tracker.start()
        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        let oldToken = "pkp_" + String(repeating: "O", count: 43)
        try tokens.save(token: oldToken, for: address)

        // Sign out, then sign in again.
        tracker.clear()
        let newID = tracker.start()
        let newToken = "pkp_" + String(repeating: "N", count: 43)
        try tokens.save(token: newToken, for: address)

        XCTAssertFalse(tracker.handleUnauthorized(sessionID: oldID, address: address, tokenStore: tokens))
        XCTAssertEqual(try tokens.token(for: address), newToken)
        XCTAssertTrue(tracker.isCurrent(newID))
    }

    func testCurrentUnauthorizedDeletesItsToken() throws {
        let tracker = SessionTracker()
        let id = tracker.start()
        let keychain = MemoryKeychain()
        let tokens = TokenStore(backend: keychain)
        let token = "pkp_" + String(repeating: "C", count: 43)
        try tokens.save(token: token, for: address)

        XCTAssertTrue(tracker.handleUnauthorized(sessionID: id, address: address, tokenStore: tokens))
        XCTAssertNil(try tokens.token(for: address))
        XCTAssertFalse(tracker.isCurrent(id))
    }
}
