import XCTest
@testable import PikaKit

final class SpeechLanguageTests: XCTestCase {
    func testSelectLocalesPicksExactZhCNAndPrefersEnUSWithEnglishFallback() {
        let locales = [
            Locale(identifier: "zh-TW"),
            Locale(identifier: "zh-HK"),
            Locale(identifier: "zh-CN"),
            Locale(identifier: "en-GB"),
            Locale(identifier: "en-US"),
            Locale(identifier: "ja-JP"),
        ]
        let selected = AvailableSpeechLocales.select(from: locales)
        XCTAssertEqual(selected.chinese?.identifier, "zh-CN")
        XCTAssertEqual(selected.english?.identifier, "en-US")
        XCTAssertTrue(selected.hasBoth)
        XCTAssertTrue(selected.hasAny)

        // Never treats zh-TW or zh-HK as zh-CN.
        let noMainland = AvailableSpeechLocales.select(from: [
            Locale(identifier: "zh-TW"),
            Locale(identifier: "zh-HK"),
            Locale(identifier: "en-GB"),
        ])
        XCTAssertNil(noMainland.chinese)
        XCTAssertEqual(noMainland.english?.identifier, "en-GB")
        XCTAssertFalse(noMainland.hasBoth)
        XCTAssertTrue(noMainland.hasAny)

        let none = AvailableSpeechLocales.select(from: [Locale(identifier: "ja-JP")])
        XCTAssertFalse(none.hasAny)
    }

    func testInitialLanguageFollowsChineseInQuestionTitleAndFallsBackWhenMissing() {
        let both = AvailableSpeechLocales(
            chinese: Locale(identifier: "zh-CN"),
            english: Locale(identifier: "en-US")
        )
        XCTAssertEqual(
            SpeechLanguageSelector.initialLanguage(
                questionTitle: "预览环境的保留时间，要不要从 14 天改成 7 天？",
                available: both
            ),
            .chinese
        )
        XCTAssertEqual(
            SpeechLanguageSelector.initialLanguage(
                questionTitle: "Ship preview-rfc-008 今天还是明天?",
                available: both
            ),
            .chinese
        )
        XCTAssertEqual(
            SpeechLanguageSelector.initialLanguage(
                questionTitle: "Which inbox should I clean?",
                available: both
            ),
            .english
        )
        XCTAssertEqual(
            SpeechLanguageSelector.initialLanguage(questionTitle: nil, available: both),
            .english
        )

        // Falls back to the available language when preferred is missing.
        let englishOnly = AvailableSpeechLocales(chinese: nil, english: Locale(identifier: "en-US"))
        XCTAssertEqual(
            SpeechLanguageSelector.initialLanguage(questionTitle: "发布说明先写中文还是英文？", available: englishOnly),
            .english
        )
        let chineseOnly = AvailableSpeechLocales(chinese: Locale(identifier: "zh-CN"), english: nil)
        XCTAssertEqual(
            SpeechLanguageSelector.initialLanguage(questionTitle: "Which inbox?", available: chineseOnly),
            .chinese
        )
        let neither = AvailableSpeechLocales(chinese: nil, english: nil)
        XCTAssertNil(SpeechLanguageSelector.initialLanguage(questionTitle: "Hello", available: neither))
    }
}
