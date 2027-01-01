import CryptoKit
import Foundation

public protocol DraftStoring: Sendable {
    func drafts(for address: ServerAddress) throws -> [String: String]
    func save(_ text: String, for address: ServerAddress, itemId: String) throws
    func delete(for address: ServerAddress, itemId: String) throws
    func deleteAll(for address: ServerAddress) throws
}

public enum DraftStoreError: Error, Equatable, Sendable {
    case addressMismatch
}

/// Application Support drafts with complete file protection and no backup.
public struct FileDraftStore: DraftStoring {
    private let directory: URL

    public init(directory: URL? = nil) {
        if let directory {
            self.directory = directory
        } else {
            let support = FileManager.default.urls(
                for: .applicationSupportDirectory,
                in: .userDomainMask
            ).first ?? URL(fileURLWithPath: NSTemporaryDirectory())
            self.directory = support.appendingPathComponent("Pika/Drafts", isDirectory: true)
        }
    }

    public func drafts(for address: ServerAddress) throws -> [String: String] {
        guard let file = try readFile(for: address) else { return [:] }
        guard file.address == address.baseString else { throw DraftStoreError.addressMismatch }
        return file.drafts
    }

    public func save(_ text: String, for address: ServerAddress, itemId: String) throws {
        var file: DraftFile
        if let existing = try readFile(for: address) {
            guard existing.address == address.baseString else { throw DraftStoreError.addressMismatch }
            file = existing
        } else {
            file = DraftFile(address: address.baseString, drafts: [:])
        }
        if text.isEmpty {
            file.drafts.removeValue(forKey: itemId)
        } else {
            file.drafts[itemId] = text
        }
        try writeFile(file, for: address)
    }

    public func delete(for address: ServerAddress, itemId: String) throws {
        guard var file = try readFile(for: address) else { return }
        guard file.address == address.baseString else { throw DraftStoreError.addressMismatch }
        file.drafts.removeValue(forKey: itemId)
        try writeFile(file, for: address)
    }

    public func deleteAll(for address: ServerAddress) throws {
        let url = fileURL(for: address)
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    private func fileURL(for address: ServerAddress) -> URL {
        let digest = SHA256.hash(data: Data(address.baseString.utf8))
        let name = digest.map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent("\(name).json", isDirectory: false)
    }

    private func readFile(for address: ServerAddress) throws -> DraftFile? {
        let url = fileURL(for: address)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let data = try Data(contentsOf: url)
        return try JSONDecoder().decode(DraftFile.self, from: data)
    }

    private func writeFile(_ file: DraftFile, for address: ServerAddress) throws {
        try ensureDirectory()
        let url = fileURL(for: address)
        let data = try JSONEncoder().encode(file)
        var options: Data.WritingOptions = [.atomic]
        #if os(iOS)
        options.insert(.completeFileProtection)
        #endif
        try data.write(to: url, options: options)
        #if os(iOS)
        try? FileManager.default.setAttributes(
            [.protectionKey: FileProtectionType.complete],
            ofItemAtPath: url.path
        )
        #endif
        var mutableURL = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try mutableURL.setResourceValues(values)
    }

    private func ensureDirectory() throws {
        let manager = FileManager.default
        if !manager.fileExists(atPath: directory.path) {
            try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        #if os(iOS)
        try? manager.setAttributes(
            [.protectionKey: FileProtectionType.complete],
            ofItemAtPath: directory.path
        )
        #endif
        var mutableURL = directory
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try mutableURL.setResourceValues(values)
    }
}

private struct DraftFile: Codable {
    let address: String
    var drafts: [String: String]
}

/// In-memory drafts for tests and demo states.
public final class MemoryDraftStore: DraftStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: [String: String]] = [:]

    public init(initial: [String: [String: String]] = [:]) {
        storage = initial
    }

    public func drafts(for address: ServerAddress) throws -> [String: String] {
        lock.lock()
        defer { lock.unlock() }
        return storage[address.baseString] ?? [:]
    }

    public func save(_ text: String, for address: ServerAddress, itemId: String) throws {
        lock.lock()
        defer { lock.unlock() }
        var entries = storage[address.baseString] ?? [:]
        if text.isEmpty {
            entries.removeValue(forKey: itemId)
        } else {
            entries[itemId] = text
        }
        storage[address.baseString] = entries
    }

    public func delete(for address: ServerAddress, itemId: String) throws {
        lock.lock()
        defer { lock.unlock() }
        storage[address.baseString]?.removeValue(forKey: itemId)
    }

    public func deleteAll(for address: ServerAddress) throws {
        lock.lock()
        defer { lock.unlock() }
        storage.removeValue(forKey: address.baseString)
    }
}
