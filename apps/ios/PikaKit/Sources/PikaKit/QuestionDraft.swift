import Foundation

/// Per-question draft holding the chosen option and the owner's own typed/spoken words separately.
///
/// Tapping an option chooses `.option` and leaves `ownText` untouched. Typing or speaking into the
/// field chooses `.own` without ever repeating an option label inside the field. What is sent is
/// `effectiveAnswer` (the currently chosen one).
public struct QuestionAnswerDraft: Equatable, Sendable, Codable {
    public enum Selection: String, Equatable, Sendable, Codable {
        case option
        case own
    }

    public var chosenOption: String?
    public var ownText: String
    public var active: Selection

    public init(
        chosenOption: String? = nil,
        ownText: String = "",
        active: Selection? = nil
    ) {
        self.chosenOption = chosenOption
        self.ownText = ownText
        if let active {
            self.active = active
        } else if chosenOption != nil {
            self.active = .option
        } else {
            self.active = .own
        }
    }

    /// The trimmed answer sent to the server for this question.
    public var effectiveAnswer: String {
        switch active {
        case .option:
            if let chosenOption {
                let trimmed = chosenOption.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
            return ownText.trimmingCharacters(in: .whitespacesAndNewlines)
        case .own:
            return ownText.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    /// The option currently selected in the UI, or `nil` when the owner's own answer is active.
    public var selectedOptionLabel: String? {
        active == .option ? chosenOption : nil
    }

    /// True when neither `chosenOption` nor `ownText` holds non-whitespace content.
    public var isEmpty: Bool {
        let hasOption = chosenOption.map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } ?? false
        let hasOwn = !ownText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return !hasOption && !hasOwn
    }
}

/// Multi-question draft encoding, preview formatting, and exact 32,768-byte JSON measurement
/// matching `crates/pika-backend/src/questions.rs` (`MAX_ANSWERS_JSON_BYTES = 32_768`).
public enum QuestionDraft {
    /// Server limit on `serde_json::to_vec(&answers).len()` (`crates/pika-backend/src/questions.rs`).
    public static let maxAnswersJSONBytes = 32_768

    private struct StoredDraftV1: Codable {
        let v: Int
        let answers: [String]
    }

    private struct StoredDraftV2: Codable {
        let v: Int
        let entries: [QuestionAnswerDraft]
    }

    private static let envelopePrefix = "{\"v\":"

    /// Exact UTF-8 byte count of `answers` encoded as a JSON array matching Rust `serde_json::to_vec`
    /// (without escaping forward slashes).
    public static func answersJSONByteCount(_ answers: [String]) -> Int {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        guard let data = try? encoder.encode(answers) else { return Int.max }
        return data.count
    }

    public static func exceedsByteLimit(_ answers: [String]) -> Bool {
        answersJSONByteCount(answers) > maxAnswersJSONBytes
    }

    public static func trimmed(_ answers: [String]) -> [String] {
        answers.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
    }

    /// Encodes 1–3 per-question drafts (holding chosen option and own words separately).
    /// Returns `""` when every entry is empty so `DraftStore.save` removes the entry.
    public static func encodeEntries(_ entries: [QuestionAnswerDraft]) -> String {
        if entries.allSatisfy(\.isEmpty) {
            return ""
        }
        if entries.count == 1,
           entries[0].chosenOption == nil,
           entries[0].active == .own,
           !entries[0].ownText.hasPrefix(envelopePrefix) {
            return entries[0].ownText
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(StoredDraftV2(v: 2, entries: entries)),
              let text = String(data: data, encoding: .utf8)
        else {
            return entries.first?.ownText ?? ""
        }
        return text
    }

    /// Decodes any stored draft (v2 entries, legacy v1 array, or legacy plain string) into
    /// per-question drafts sized to `questionCount`. Legacy plain/v1 drafts always load as own words.
    public static func decodeEntries(_ raw: String?, questionCount: Int) -> [QuestionAnswerDraft] {
        let count = max(1, questionCount)
        var slots = Array(repeating: QuestionAnswerDraft(), count: count)
        guard let raw, !raw.isEmpty else { return slots }

        if raw.hasPrefix("{"), let data = raw.data(using: .utf8) {
            if let v2 = try? JSONDecoder().decode(StoredDraftV2.self, from: data), v2.v == 2 {
                for index in 0..<min(count, v2.entries.count) {
                    slots[index] = v2.entries[index]
                }
                return slots
            }
            if let v1 = try? JSONDecoder().decode(StoredDraftV1.self, from: data), v1.v == 1 {
                for index in 0..<min(count, v1.answers.count) {
                    slots[index] = QuestionAnswerDraft(chosenOption: nil, ownText: v1.answers[index], active: .own)
                }
                return slots
            }
        }

        // Legacy plain string loads as own words.
        slots[0] = QuestionAnswerDraft(chosenOption: nil, ownText: raw, active: .own)
        return slots
    }

    /// Convenience encoder for plain own-word arrays.
    public static func encode(_ answers: [String]) -> String {
        encodeEntries(answers.map { QuestionAnswerDraft(chosenOption: nil, ownText: $0, active: .own) })
    }

    /// Convenience decoder returning each question's effective answer (or own words for legacy drafts).
    public static func decode(_ raw: String?, questionCount: Int) -> [String] {
        decodeEntries(raw, questionCount: questionCount).map(\.effectiveAnswer)
    }

    /// Returns the trimmed effective answers (chosen option or own words, whichever is active)
    /// in the order of the questions, for comparing against resolved server answers after restart.
    public static func effectiveAnswers(from raw: String?, questionCount: Int) -> [String] {
        decodeEntries(raw, questionCount: questionCount).map(\.effectiveAnswer)
    }

    /// Returns only the owner's own typed/spoken words (never falling back to a chosen option).
    /// Returns `nil` when every question's `ownText` is empty or whitespace-only.
    public static func ownWordsOnly(from raw: String?, questionCount: Int? = nil) -> [String]? {
        guard let raw, !raw.isEmpty else { return nil }
        let entries = decodeEntriesPreservingLength(raw, minimumCount: questionCount ?? 1)
        let words = entries.map(\.ownText)
        let hasOwn = words.contains { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return hasOwn ? words : nil
    }

    /// List row preview: separates question 0's chosen option (if active) from own words so the list
    /// row highlights the option chip instead of repeating the option label in the text draft pill.
    public static func listPreview(raw: String?) -> (chosenOption: String?, ownPreview: String?) {
        guard let raw, !raw.isEmpty else { return (nil, nil) }
        let entries = decodeEntriesPreservingLength(raw, minimumCount: 1)
        let chosen = entries.first?.selectedOptionLabel
        if entries.count == 1 {
            let own = entries[0].ownText.trimmingCharacters(in: .whitespacesAndNewlines)
            return (chosen, own.isEmpty ? nil : own)
        }
        let parts = entries
            .map { entry -> String in
                let own = entry.ownText.trimmingCharacters(in: .whitespacesAndNewlines)
                return own.isEmpty ? entry.effectiveAnswer : own
            }
            .filter { !$0.isEmpty }
        return (chosen, parts.isEmpty ? nil : parts.joined(separator: " · "))
    }

    /// Compact list preview of a saved draft (never exposes internal JSON envelopes).
    public static func summaryPreview(raw: String?) -> String? {
        guard let raw, !raw.isEmpty else { return nil }
        let entries = decodeEntriesPreservingLength(raw, minimumCount: 1)
        let parts = entries
            .map(\.effectiveAnswer)
            .filter { !$0.isEmpty }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// Plain text placed on the clipboard when the owner taps `Copy` after a 409 or closed item.
    public static func copyableText(questions: [QuestionEntry], answers: [String]) -> String {
        let cleaned = answers.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        if questions.count <= 1 || cleaned.count <= 1 {
            return cleaned.first ?? ""
        }
        var lines: [String] = []
        for index in 0..<cleaned.count where !cleaned[index].isEmpty {
            if index < questions.count, !questions[index].question.isEmpty {
                lines.append("\(questions[index].question)\n\(cleaned[index])")
            } else {
                lines.append(cleaned[index])
            }
        }
        return lines.joined(separator: "\n\n")
    }

    private static func decodeEntriesPreservingLength(_ raw: String, minimumCount: Int) -> [QuestionAnswerDraft] {
        if raw.hasPrefix("{"), let data = raw.data(using: .utf8) {
            if let v2 = try? JSONDecoder().decode(StoredDraftV2.self, from: data), v2.v == 2 {
                let count = max(minimumCount, v2.entries.count)
                return decodeEntries(raw, questionCount: count)
            }
            if let v1 = try? JSONDecoder().decode(StoredDraftV1.self, from: data), v1.v == 1 {
                let count = max(minimumCount, v1.answers.count)
                return decodeEntries(raw, questionCount: count)
            }
        }
        return decodeEntries(raw, questionCount: minimumCount)
    }
}
