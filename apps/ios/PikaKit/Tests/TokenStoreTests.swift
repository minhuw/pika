import Security
import XCTest
@testable import PikaKit

final class TokenStoreTests: XCTestCase {
    func testOneGenericPasswordPerBaseAddress() throws {
        let keychain = MemoryKeychain()
        let store = TokenStore(backend: keychain)
        let first = try ServerAddress.parse("https://pika.example.com")
        let second = try ServerAddress.parse("https://pika.example.com/u/alice")
        let tokenA = "pkp_" + String(repeating: "A", count: 43)
        let tokenB = "pkp_" + String(repeating: "B", count: 43)

        try store.save(token: tokenA, for: first)
        try store.save(token: tokenB, for: second)
        XCTAssertEqual(try store.token(for: first), tokenA)
        XCTAssertEqual(try store.token(for: second), tokenB)
        XCTAssertEqual(keychain.accounts(service: KeychainPolicy.service), [
            "https://pika.example.com",
            "https://pika.example.com/u/alice",
        ])

        try store.save(token: tokenB, for: first)
        XCTAssertEqual(try store.token(for: first), tokenB)
        XCTAssertEqual(try store.token(for: second), tokenB)
        XCTAssertEqual(keychain.writeCount(for: "https://pika.example.com"), 2)

        try store.delete(for: second)
        XCTAssertNil(try store.token(for: second))
        XCTAssertEqual(try store.token(for: first), tokenB)
    }

    func testCorruptKeychainValueReadsAsMissing() throws {
        let keychain = MemoryKeychain()
        let store = TokenStore(backend: keychain)
        let address = try ServerAddress.parse("https://pika.example.com")
        try keychain.write(
            service: KeychainPolicy.service,
            account: address.baseString,
            data: Data([0xFF, 0xFE])
        )
        XCTAssertNil(try store.token(for: address))
    }

    func testKeychainAttributesMatchThePolicy() throws {
        XCTAssertEqual(
            KeychainPolicy.accessibility,
            kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly as String
        )
        XCTAssertFalse(KeychainPolicy.synchronizable)
        XCTAssertEqual(KeychainPolicy.service, "dev.pika.ios")

        let query = SecurityKeychain.insertQuery(
            service: KeychainPolicy.service,
            account: "https://pika.example.com",
            data: Data("pkp_".utf8)
        )
        XCTAssertEqual(query[kSecClass as String] as? String, kSecClassGenericPassword as String)
        XCTAssertEqual(query[kSecAttrService as String] as? String, "dev.pika.ios")
        XCTAssertEqual(query[kSecAttrAccount as String] as? String, "https://pika.example.com")
        XCTAssertEqual(
            query[kSecAttrAccessible as String] as? String,
            kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly as String
        )
        XCTAssertEqual(query[kSecAttrSynchronizable as String] as? Bool, false)
        XCTAssertNil(query[kSecAttrAccessControl as String], "no biometric or passcode condition")
        XCTAssertNil(query[kSecUseAuthenticationContext as String])

        let base = SecurityKeychain.baseQuery(service: KeychainPolicy.service, account: "a")
        XCTAssertEqual(base[kSecAttrSynchronizable as String] as? Bool, false)
    }

    func testMemoryKeychainMatchesSecurityKeychainSemantics() throws {
        let keychain = MemoryKeychain()
        let store = TokenStore(backend: keychain)
        let address = try ServerAddress.parse("https://pika.example.com")
        XCTAssertNil(try store.token(for: address))
        try store.delete(for: address)
        let token = "pkp_" + String(repeating: "Z", count: 43)
        try store.save(token: token, for: address)
        XCTAssertEqual(try store.token(for: address), token)
        try store.delete(for: address)
        XCTAssertNil(try store.token(for: address))
    }
}

final class MemoryKeychain: KeychainBackend, @unchecked Sendable {
    private let lock = NSLock()
    private var items: [String: [String: Data]] = [:]
    private var writes: [String: Int] = [:]
    private var deletes: [String: Int] = [:]
    private var readFailure: KeychainError?
    private var writeFailure: KeychainError?
    private var deleteFailure: KeychainError?

    private func key(service: String, account: String) -> String {
        "\(service)\u{0}\(account)"
    }

    func setReadFailure(_ error: KeychainError?) {
        lock.lock()
        readFailure = error
        lock.unlock()
    }

    func setWriteFailure(_ error: KeychainError?) {
        lock.lock()
        writeFailure = error
        lock.unlock()
    }

    func setDeleteFailure(_ error: KeychainError?) {
        lock.lock()
        deleteFailure = error
        lock.unlock()
    }

    func read(service: String, account: String) throws -> Data? {
        lock.lock()
        defer { lock.unlock() }
        if let readFailure { throw readFailure }
        return items[service]?[account]
    }

    func write(service: String, account: String, data: Data) throws {
        lock.lock()
        defer { lock.unlock() }
        if let writeFailure { throw writeFailure }
        var entries = items[service] ?? [:]
        entries[account] = data
        items[service] = entries
        writes[key(service: service, account: account), default: 0] += 1
    }

    func delete(service: String, account: String) throws {
        lock.lock()
        defer { lock.unlock() }
        deletes[key(service: service, account: account), default: 0] += 1
        if let deleteFailure { throw deleteFailure }
        items[service]?.removeValue(forKey: account)
    }

    func accounts(service: String) -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return (items[service] ?? [:]).keys.sorted()
    }

    func writeCount(for account: String, service: String = KeychainPolicy.service) -> Int {
        lock.lock()
        defer { lock.unlock() }
        return writes[key(service: service, account: account)] ?? 0
    }

    func deleteCount(for account: String, service: String = KeychainPolicy.service) -> Int {
        lock.lock()
        defer { lock.unlock() }
        return deletes[key(service: service, account: account)] ?? 0
    }

    func storedData(for account: String, service: String = KeychainPolicy.service) -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return items[service]?[account]
    }
}
