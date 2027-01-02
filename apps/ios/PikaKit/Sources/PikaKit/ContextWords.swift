import Foundation
import NaturalLanguage

/// Minimal question fields needed to extract contextual speech vocabulary (no project or branch names).
public struct SpeechQuestionContext: Equatable, Sendable {
    public let botName: String?
    public let title: String?
    public let body: String?

    public init(botName: String? = nil, title: String? = nil, body: String? = nil) {
        self.botName = botName
        self.title = title
        self.body = body
    }
}

/// Builds `AnalysisContext.contextualStrings[.general]` (`Voice input -> Contextual words`).
///
/// Order, without repeats, cut at 100 entries and 40 characters each:
/// 1. The Bot of the question.
/// 2. The other `botName`s in the inbox, at most 30.
/// 3. Words in title and body with a Latin letter or digit and at least 3 characters (e.g. `preview-rfc-008`).
/// 4. Other words of title and body from `NLTokenizer(unit: .word)` with at least 2 characters.
public enum ContextWords {
    public static let maxEntries = 100
    public static let maxEntryCharacters = 40
    public static let maxOtherBotNames = 30

    public static func contextWords(
        botNames: [String],
        question: SpeechQuestionContext
    ) -> [String] {
        var result: [String] = []
        var seen: Set<String> = []

        @discardableResult
        func append(_ raw: String?) -> Bool {
            guard result.count < maxEntries, let raw else { return false }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return false }
            let clipped = trimmed.count > maxEntryCharacters
                ? String(trimmed.prefix(maxEntryCharacters))
                : trimmed
            guard !clipped.isEmpty, seen.insert(clipped).inserted else { return false }
            result.append(clipped)
            return true
        }

        // 1. The Bot of the question.
        append(question.botName)

        // 2. Other botNames in the inbox, at most 30.
        var otherBotsAdded = 0
        for name in botNames {
            guard otherBotsAdded < maxOtherBotNames, result.count < maxEntries else { break }
            if append(name) {
                otherBotsAdded += 1
            }
        }

        let texts = [question.title, question.body].compactMap { $0 }

        // 3. Technical / alphanumeric words in title and body (>= 3 characters with a Latin letter or digit).
        for text in texts {
            for token in extractLatinOrDigitTokens(from: text) {
                guard result.count < maxEntries else { return result }
                append(token)
            }
        }

        // 4. Other words of title and body from NLTokenizer(unit: .word) with >= 2 characters.
        let tokenizer = NLTokenizer(unit: .word)
        for text in texts {
            guard !text.isEmpty else { continue }
            tokenizer.string = text
            tokenizer.enumerateTokens(in: text.startIndex..<text.endIndex) { range, _ in
                if result.count >= maxEntries { return false }
                let word = String(text[range]).trimmingCharacters(in: .whitespacesAndNewlines)
                if word.count >= 2 {
                    append(word)
                }
                return result.count < maxEntries
            }
        }

        return result
    }

    private static func extractLatinOrDigitTokens(from text: String) -> [String] {
        var tokens: [String] = []
        var current = ""

        func flush() {
            let trimmed = trimEdgeConnectors(current)
            current = ""
            guard trimmed.count >= 3 else { return }
            if trimmed.unicodeScalars.contains(where: isLatinLetterOrDigit) {
                tokens.append(trimmed)
            }
        }

        for scalar in text.unicodeScalars {
            if isIdentifierScalar(scalar) {
                current.unicodeScalars.append(scalar)
            } else {
                flush()
            }
        }
        flush()
        return tokens
    }

    private static func isIdentifierScalar(_ scalar: Unicode.Scalar) -> Bool {
        isLatinLetterOrDigit(scalar) || scalar == "-" || scalar == "_" || scalar == "."
    }

    private static func trimEdgeConnectors(_ raw: String) -> String {
        let connectors = CharacterSet(charactersIn: "-_.")
        return raw.trimmingCharacters(in: connectors)
    }

    private static func isLatinLetterOrDigit(_ scalar: Unicode.Scalar) -> Bool {
        let v = scalar.value
        if (0x30...0x39).contains(v) { return true }
        if (0x41...0x5A).contains(v) || (0x61...0x7A).contains(v) { return true }
        if (0x00C0...0x024F).contains(v) && v != 0x00D7 && v != 0x00F7 { return true }
        if (0x1E00...0x1EFF).contains(v) { return true }
        return false
    }
}
