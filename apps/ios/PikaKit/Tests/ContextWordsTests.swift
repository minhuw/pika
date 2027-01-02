import XCTest
@testable import PikaKit

final class ContextWordsTests: XCTestCase {
    func testOrderingDeduplicationAndTechnicalTokens() {
        let question = SpeechQuestionContext(
            botName: "Ops Bot",
            title: "预览环境的保留时间，要不要从 14 天改成 7 天？",
            body: "检查 preview-rfc-008 和 RoomDO，状态码 529。不要删 v0.13.0。"
        )
        let words = ContextWords.contextWords(
            botNames: ["Ops Bot", "Release Bot", "文档助手", "Release Bot"],
            question: question
        )

        // 1. Question's Bot first, no repeat from inbox botNames.
        XCTAssertEqual(words.prefix(3), ["Ops Bot", "Release Bot", "文档助手"])

        // 2. Technical words (>= 3 chars with Latin/digit) come before general NLTokenizer words.
        let idxPreview = try! XCTUnwrap(words.firstIndex(of: "preview-rfc-008"))
        let idxRoomDO = try! XCTUnwrap(words.firstIndex(of: "RoomDO"))
        let idx529 = try! XCTUnwrap(words.firstIndex(of: "529"))
        let idxVersion = try! XCTUnwrap(words.firstIndex(of: "v0.13.0"))
        XCTAssertGreaterThan(idxPreview, 2)
        XCTAssertLessThan(idxPreview, idxRoomDO)
        XCTAssertLessThan(idxRoomDO, idx529)
        XCTAssertLessThan(idx529, idxVersion)

        // 3. No duplicates anywhere.
        XCTAssertEqual(words.count, Set(words).count)
        // 4. Short 1-2 char numbers like "14" or "7" are not treated as >=3-char technical tokens;
        // single characters are excluded from NLTokenizer words.
        XCTAssertFalse(words.contains("7"))
        XCTAssertFalse(words.contains("的"))
    }

    func testCapsOtherBotNamesAt30TotalAt100AndEachEntryAt40Characters() {
        let longBot = String(repeating: "B", count: 60)
        let otherBots = (1...45).map { "Bot\($0)" }
        let bodyTokens = (1...120).map { "token-\($0)-long-\(String(repeating: "x", count: 40))" }.joined(separator: " ")

        let words = ContextWords.contextWords(
            botNames: otherBots,
            question: SpeechQuestionContext(
                botName: longBot,
                title: "Check deployment",
                body: bodyTokens
            )
        )

        XCTAssertEqual(words.count, 100)
        XCTAssertTrue(words.allSatisfy { $0.count <= 40 })
        XCTAssertEqual(words[0], String(repeating: "B", count: 40))
        // Exactly 30 other bot names follow the question's Bot: Bot1..Bot30, never Bot31.
        XCTAssertTrue(words.contains("Bot1"))
        XCTAssertTrue(words.contains("Bot30"))
        XCTAssertFalse(words.contains("Bot31"))
    }
}
