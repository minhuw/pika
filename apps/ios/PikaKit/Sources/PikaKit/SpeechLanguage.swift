import Foundation

/// The two on-device dictation languages supported in phase 1 (`Voice input -> Language`).
public enum SpeechLanguage: String, CaseIterable, Equatable, Hashable, Sendable {
    case chinese
    case english

    public var other: SpeechLanguage {
        switch self {
        case .chinese: return .english
        case .english: return .chinese
        }
    }

    public var shortLabel: String {
        switch self {
        case .chinese: return "中文"
        case .english: return "English"
        }
    }

    public var englishName: String {
        switch self {
        case .chinese: return "Chinese"
        case .english: return "English"
        }
    }
}

/// The exact `zh-CN` and `en` locales available on this iPhone (never resolved via
/// `supportedLocale(equivalentTo:)`, which can silently pick another region).
public struct AvailableSpeechLocales: Equatable, Sendable {
    public let chinese: Locale?
    public let english: Locale?

    public init(chinese: Locale?, english: Locale?) {
        self.chinese = chinese
        self.english = english
    }

    public var hasAny: Bool { chinese != nil || english != nil }
    public var hasBoth: Bool { chinese != nil && english != nil }

    public func locale(for language: SpeechLanguage) -> Locale? {
        switch language {
        case .chinese: return chinese
        case .english: return english
        }
    }

    public func removing(_ language: SpeechLanguage) -> AvailableSpeechLocales {
        switch language {
        case .chinese: return AvailableSpeechLocales(chinese: nil, english: english)
        case .english: return AvailableSpeechLocales(chinese: chinese, english: nil)
        }
    }

    /// Selects `zh-CN` and `en-US` (or any `en` fallback) from `DictationTranscriber.supportedLocales`.
    public static func select(from all: [Locale]) -> AvailableSpeechLocales {
        let zh = all.first {
            $0.language.languageCode == .chinese && $0.region == .chinaMainland
        }
        let en = all.first {
            $0.language.languageCode == .english && $0.region == .unitedStates
        } ?? all.first {
            $0.language.languageCode == .english
        }
        return AvailableSpeechLocales(chinese: zh, english: en)
    }
}

public enum SpeechLanguageSelector {
    /// True if `text` contains at least one Han / Chinese character.
    public static func containsChineseCharacter(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            let v = scalar.value
            return (0x4E00...0x9FFF).contains(v)
                || (0x3400...0x4DBF).contains(v)
                || (0x20000...0x323AF).contains(v)
                || (0xF900...0xFAFF).contains(v)
                || (0x2F800...0x2FA1F).contains(v)
        }
    }

    /// First language: Chinese if the question title has at least one Chinese character, else English;
    /// if that language is missing on this phone, falls back to the other.
    public static func initialLanguage(
        questionTitle: String?,
        available: AvailableSpeechLocales
    ) -> SpeechLanguage? {
        let preferred: SpeechLanguage = (questionTitle.map(containsChineseCharacter) ?? false)
            ? .chinese
            : .english
        if available.locale(for: preferred) != nil {
            return preferred
        }
        if available.locale(for: preferred.other) != nil {
            return preferred.other
        }
        return nil
    }
}
