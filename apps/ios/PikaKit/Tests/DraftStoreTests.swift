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

    func testMultiQuestionDraftPersistsAcrossRestartAndNeverLeaksEnvelopeInPreview() throws {
        let directory = try temporaryDirectory()
        let address = try ServerAddress.parse("https://pika.example.com")
        let answers = ["中文和英文都写", "Canary first", "After health checks"]
        let encoded = QuestionDraft.encode(answers)

        let store1 = FileDraftStore(directory: directory)
        try store1.save(encoded, for: address, itemId: "q-multi")

        // New FileDraftStore instance simulates a full app restart.
        let store2 = FileDraftStore(directory: directory)
        let loaded = try store2.drafts(for: address)
        let raw = try XCTUnwrap(loaded["q-multi"])
        XCTAssertEqual(QuestionDraft.decode(raw, questionCount: 3), answers)
        XCTAssertEqual(
            QuestionDraft.summaryPreview(raw: raw),
            "中文和英文都写 · Canary first · After health checks"
        )
        XCTAssertFalse(QuestionDraft.summaryPreview(raw: raw)?.contains("\"v\":1") ?? true)

        // Single-question plain draft round-trips without JSON wrapper.
        let plain = QuestionDraft.encode(["Work"])
        XCTAssertEqual(plain, "Work")
        XCTAssertEqual(QuestionDraft.decode(plain, questionCount: 1), ["Work"])

        // Single-question draft starting with our envelope prefix still round-trips safely.
        let tricky = "{\"v\":1,\"answers\":[\"literal\"]}"
        let trickyEncoded = QuestionDraft.encode([tricky])
        XCTAssertEqual(QuestionDraft.decode(trickyEncoded, questionCount: 1), [tricky])

        // All whitespace encodes to "" so DraftStore removes the entry.
        XCTAssertEqual(QuestionDraft.encode(["  ", "\n\t"]), "")
    }

    func testExactAnswersJSONByteLimit32768Vs32769() {
        // ["a...a"] has 4 bytes of JSON framing: [" and "]
        let exactASCII = String(repeating: "a", count: QuestionDraft.maxAnswersJSONBytes - 4)
        XCTAssertEqual(QuestionDraft.answersJSONByteCount([exactASCII]), 32_768)
        XCTAssertFalse(QuestionDraft.exceedsByteLimit([exactASCII]))

        let overASCII = exactASCII + "b"
        XCTAssertEqual(QuestionDraft.answersJSONByteCount([overASCII]), 32_769)
        XCTAssertTrue(QuestionDraft.exceedsByteLimit([overASCII]))

        // Forward slashes must NOT be escaped, matching Rust serde_json::to_vec.
        let slashes = "https://pika.example.com/a/b/c"
        XCTAssertEqual(QuestionDraft.answersJSONByteCount([slashes]), slashes.utf8.count + 4)

        // JSON-escaped characters (" and \n) count their escaped bytes.
        let quotes = String(repeating: "\"", count: 100) // each " becomes \" (2 bytes)
        XCTAssertEqual(QuestionDraft.answersJSONByteCount([quotes]), 204)

        // Multi-byte Chinese UTF-8 characters (3 bytes each) across 3 questions.
        // Framing for 3 strings: ["","",""] = 10 bytes.
        // 32,768 - 10 = 32,758 bytes -> 10,919 * 3 = 32,757 + 1 ASCII byte = 32,758.
        let part1 = String(repeating: "中", count: 4_000) // 12,000 bytes
        let part2 = String(repeating: "文", count: 4_000) // 12,000 bytes
        let part3 = String(repeating: "答", count: 2_919) + "x" // 8,757 + 1 = 8,758 bytes
        XCTAssertEqual(QuestionDraft.answersJSONByteCount([part1, part2, part3]), 32_768)
        XCTAssertFalse(QuestionDraft.exceedsByteLimit([part1, part2, part3]))
        XCTAssertEqual(QuestionDraft.answersJSONByteCount([part1, part2, part3 + "y"]), 32_769)
        XCTAssertTrue(QuestionDraft.exceedsByteLimit([part1, part2, part3 + "y"]))
    }

    func testCopyableTextFormatsSingleAndMultiQuestionDrafts() {
        let singleQ = [QuestionEntry(question: "Which inbox?", options: [])]
        XCTAssertEqual(QuestionDraft.copyableText(questions: singleQ, answers: ["  Work  "]), "Work")

        let multiQ = [
            QuestionEntry(question: "Language?", options: []),
            QuestionEntry(question: "Rollout?", options: []),
        ]
        XCTAssertEqual(
            QuestionDraft.copyableText(questions: multiQ, answers: ["Chinese", "Canary"]),
            "Language?\nChinese\n\nRollout?\nCanary"
        )
    }

    func testOptionAndOwnWordsRoundTripSeparatelyAndLegacyDraftsLoadAsOwnWords() throws {
        // Legacy plain string loads as own words with no chosen option.
        let fromPlain = QuestionDraft.decodeEntries("两种都要，中文在前", questionCount: 1)
        XCTAssertEqual(fromPlain, [QuestionAnswerDraft(chosenOption: nil, ownText: "两种都要，中文在前", active: .own)])

        // Legacy v1 multi-question JSON loads each entry as own words.
        let legacyV1 = #"{"answers":["One","Two"],"v":1}"#
        let fromV1 = QuestionDraft.decodeEntries(legacyV1, questionCount: 2)
        XCTAssertEqual(fromV1, [
            QuestionAnswerDraft(chosenOption: nil, ownText: "One", active: .own),
            QuestionAnswerDraft(chosenOption: nil, ownText: "Two", active: .own),
        ])

        // V2 stores chosen option and own words independently.
        let entries = [
            QuestionAnswerDraft(chosenOption: "Work", ownText: "Keep both", active: .option),
            QuestionAnswerDraft(chosenOption: "Staging", ownText: "Custom path", active: .own),
        ]
        let encoded = QuestionDraft.encodeEntries(entries)
        XCTAssertEqual(QuestionDraft.decodeEntries(encoded, questionCount: 2), entries)

        // List preview separates Q0 chosen option from own words (never repeats option label as own preview).
        let optionOnly = QuestionDraft.encodeEntries([
            QuestionAnswerDraft(chosenOption: "Work", ownText: "", active: .option),
        ])
        let previewOptionOnly = QuestionDraft.listPreview(raw: optionOnly)
        XCTAssertEqual(previewOptionOnly.chosenOption, "Work")
        XCTAssertNil(previewOptionOnly.ownPreview)

        let optionWithOwn = QuestionDraft.encodeEntries([
            QuestionAnswerDraft(chosenOption: "Work", ownText: "Keep both", active: .option),
        ])
        let previewBoth = QuestionDraft.listPreview(raw: optionWithOwn)
        XCTAssertEqual(previewBoth.chosenOption, "Work")
        XCTAssertEqual(previewBoth.ownPreview, "Keep both")
    }
}
