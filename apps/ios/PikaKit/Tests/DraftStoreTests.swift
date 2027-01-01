import XCTest
@testable import PikaKit

final class DraftStoreTests: XCTestCase {
    private func temporaryDirectory() throws -> URL {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("pika-drafts-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock {
            try? FileManager.default.removeItem(at: url)
        }
        return url
    }

    func testFileDraftsRoundTripAndDeletePerAddress() throws {
        let directory = try temporaryDirectory()
        let store = FileDraftStore(directory: directory)
        let first = try ServerAddress.parse("https://pika.example.com")
        let second = try ServerAddress.parse("https://pika.example.com/u/alice")

        XCTAssertEqual(try store.drafts(for: first), [:])
        try store.save("两种都要", for: first, itemId: "item-1")
        try store.save("answer two", for: second, itemId: "item-1")
        XCTAssertEqual(try store.drafts(for: first), ["item-1": "两种都要"])
        XCTAssertEqual(try store.drafts(for: second), ["item-1": "answer two"])

        try store.save("edited", for: first, itemId: "item-1")
        try store.save("", for: first, itemId: "item-2")
        XCTAssertEqual(try store.drafts(for: first), ["item-1": "edited"])

        try store.delete(for: first, itemId: "item-1")
        XCTAssertEqual(try store.drafts(for: first), [:])

        try store.save("again", for: first, itemId: "item-1")
        try store.deleteAll(for: first)
        XCTAssertEqual(try store.drafts(for: first), [:])
        XCTAssertEqual(try store.drafts(for: second), ["item-1": "answer two"])
    }

    func testMemoryDraftsMatchFileSemantics() throws {
        let store = MemoryDraftStore()
        let address = try ServerAddress.parse("https://pika.example.com")
        try store.save("draft", for: address, itemId: "item-1")
        XCTAssertEqual(try store.drafts(for: address), ["item-1": "draft"])
        try store.delete(for: address, itemId: "item-1")
        XCTAssertEqual(try store.drafts(for: address), [:])
        try store.save("draft", for: address, itemId: "item-1")
        try store.deleteAll(for: address)
        XCTAssertEqual(try store.drafts(for: address), [:])
    }

    func testCorruptFileIsNeverOverwritten() throws {
        let directory = try temporaryDirectory()
        let store = FileDraftStore(directory: directory)
        let address = try ServerAddress.parse("https://pika.example.com")
        try store.save("one", for: address, itemId: "item-1")

        let files = try FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: nil
        )
        .filter { $0.pathExtension == "json" }
        XCTAssertEqual(files.count, 1)
        let file = try XCTUnwrap(files.first)
        let corrupt = Data("{not json".utf8)
        try corrupt.write(to: file)

        XCTAssertThrowsError(try store.drafts(for: address))
        XCTAssertThrowsError(try store.save("two", for: address, itemId: "item-2"))
        XCTAssertThrowsError(try store.delete(for: address, itemId: "item-1"))
        XCTAssertEqual(try Data(contentsOf: file), corrupt, "an unreadable file must keep its bytes")
    }

    func testDraftDirectoryAndFileAreExcludedFromBackup() throws {
        let directory = try temporaryDirectory().appendingPathComponent("Drafts", isDirectory: true)
        let store = FileDraftStore(directory: directory)
        let address = try ServerAddress.parse("https://pika.example.com")
        try store.save("draft", for: address, itemId: "item-1")

        let directoryValues = try directory.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(directoryValues.isExcludedFromBackup, true)

        let files = try FileManager.default.contentsOfDirectory(
            at: directory,
            includingPropertiesForKeys: [.isExcludedFromBackupKey]
        )
        let file = try XCTUnwrap(files.first { $0.pathExtension == "json" })
        let fileValues = try file.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(fileValues.isExcludedFromBackup, true)
    }
}
