import Foundation
import Security

public protocol KeychainBackend: Sendable {
    func read(service: String, account: String) throws -> Data?
    func write(service: String, account: String, data: Data) throws
    func delete(service: String, account: String) throws
}

public enum KeychainPolicy {
    public static let service = "dev.pika.ios"
    public static let accessibility: String = kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly as String
    public static let synchronizable = false
}

/// One generic password per base address: `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly`,
/// not synchronizable, no biometric condition (the list reads it every 10 s).
public struct SecurityKeychain: KeychainBackend {
    public init() {}

    public func read(service: String, account: String) throws -> Data? {
        var query = Self.baseQuery(service: service, account: account)
        query[kSecReturnData as String] = kCFBooleanTrue
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess else { throw KeychainError(status: status) }
        return result as? Data
    }

    public func write(service: String, account: String, data: Data) throws {
        let query = Self.baseQuery(service: service, account: account)
        let updates: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: KeychainPolicy.accessibility,
        ]
        let updateStatus = SecItemUpdate(query as CFDictionary, updates as CFDictionary)
        if updateStatus == errSecSuccess { return }
        guard updateStatus == errSecItemNotFound else { throw KeychainError(status: updateStatus) }
        let addStatus = SecItemAdd(
            Self.insertQuery(service: service, account: account, data: data) as CFDictionary,
            nil
        )
        guard addStatus == errSecSuccess else { throw KeychainError(status: addStatus) }
    }

    public func delete(service: String, account: String) throws {
        let status = SecItemDelete(Self.baseQuery(service: service, account: account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw KeychainError(status: status)
        }
    }

    /// Exposed to tests: the exact item identity and attributes. No access control, no biometrics.
    static func baseQuery(service: String, account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrSynchronizable as String: kCFBooleanFalse as Any,
        ]
    }

    static func insertQuery(service: String, account: String, data: Data) -> [String: Any] {
        var query = baseQuery(service: service, account: account)
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = KeychainPolicy.accessibility
        query[kSecAttrSynchronizable as String] = KeychainPolicy.synchronizable
        return query
    }
}

public struct KeychainError: Error, Equatable, Sendable {
    public let status: Int32

    public init(status: OSStatus) {
        self.status = status
    }
}

/// Reads and writes the phone token by canonical base address.
public struct TokenStore: Sendable {
    private let backend: any KeychainBackend
    private let service: String

    public init(backend: any KeychainBackend = SecurityKeychain(), service: String = KeychainPolicy.service) {
        self.backend = backend
        self.service = service
    }

    public func token(for address: ServerAddress) throws -> String? {
        guard let data = try backend.read(service: service, account: address.baseString) else {
            return nil
        }
        guard let raw = String(data: data, encoding: .utf8), !raw.isEmpty else {
            return nil
        }
        return raw
    }

    public func save(token: String, for address: ServerAddress) throws {
        try backend.write(
            service: service,
            account: address.baseString,
            data: Data(token.utf8)
        )
    }

    public func delete(for address: ServerAddress) throws {
        try backend.delete(service: service, account: address.baseString)
    }
}
