import Foundation

/// A contiguous run of draft text annotated with whether it existed before recognition, has been
/// finalized, or is still provisional (shown muted with a dotted underline while listening).
public struct SpokenDraftSegment: Equatable, Sendable {
    public enum Kind: Equatable, Sendable {
        case existing
        case finalSpoken
        case provisional
    }

    public let kind: Kind
    public let text: String

    public init(kind: Kind, text: String) {
        self.kind = kind
        self.text = text
    }
}

/// Pure spoken-draft assembly (`Voice input -> Text` in `ios-design-v3.md`).
///
/// Words insert at the cursor if the field had focus (after any selection, never replacing it),
/// else at the end. A space is added only between two Latin letters or digits; what was typed
/// before or after the insertion point is never modified.
public struct SpokenDraft: Equatable, Sendable {
    public struct Piece: Equatable, Sendable {
        public let start: Double
        public let end: Double
        public let text: String

        public init(start: Double, end: Double, text: String) {
            self.start = start
            self.end = end
            self.text = text
        }
    }

    public let before: String
    public let after: String
    public private(set) var pieces: [Piece]
    public private(set) var finalThrough: Double

    public init(
        before: String,
        after: String = "",
        pieces: [Piece] = [],
        finalThrough: Double = 0
    ) {
        self.before = before
        self.after = after
        self.pieces = pieces.sorted { Self.order($0, $1) }
        self.finalThrough = max(0, finalThrough)
    }

    /// Splits `draft` around a UTF-16 insertion offset (nil means end of draft). When a selection
    /// existed, callers pass `location + length` so spoken text is inserted after the selection.
    public init(draft: String, insertionOffsetUTF16: Int?) {
        let (left, right) = Self.split(draft: draft, insertionOffsetUTF16: insertionOffsetUTF16)
        self.init(before: left, after: right)
    }

    /// The untouched draft from before this recognition session started.
    public var originalDraft: String { before + after }

    /// True when at least one non-empty spoken piece has changed the draft.
    public var didAddWords: Bool {
        !pieces.isEmpty && text != originalDraft
    }

    /// True when at least one spoken piece has not yet passed `finalThrough`.
    public var hasProvisionalWords: Bool {
        pieces.contains { $0.end > finalThrough }
    }

    /// UTF-16 insertion point directly behind the spoken words (for continuing in another language).
    public var endOfSpokenUTF16Offset: Int {
        var count = before.utf16.count
        var previous = before
        for piece in pieces {
            guard !piece.text.isEmpty else { continue }
            if Self.needsSpace(between: previous, and: piece.text) {
                count += 1
            }
            count += piece.text.utf16.count
            previous = piece.text
        }
        return count
    }

    /// Applies one transcription update:
    /// 1. Remove pieces overlapping `start..<end` that are not final (`end > finalThrough`).
    /// 2. Insert the new piece unless `text` is empty (or wholly inside an already-final span).
    /// 3. Raise `finalThrough`; any piece with `end <= finalThrough` is final and never changes again.
    public mutating func apply(start: Double, end: Double, text: String, finalThrough newFinalThrough: Double) {
        let normalizedStart = start.isFinite ? max(0, start) : 0
        let normalizedEnd = end.isFinite ? max(normalizedStart, end) : normalizedStart
        let normalizedFinal = newFinalThrough.isFinite ? max(0, newFinalThrough) : finalThrough

        pieces.removeAll { piece in
            guard piece.end > finalThrough else { return false }
            return Self.overlaps(
                aStart: piece.start,
                aEnd: piece.end,
                bStart: normalizedStart,
                bEnd: normalizedEnd
            )
        }

        if !text.isEmpty {
            if !isCoveredByFinalPieces(start: normalizedStart, end: normalizedEnd) {
                pieces.append(Piece(start: normalizedStart, end: normalizedEnd, text: text))
                pieces.sort { Self.order($0, $1) }
            }
        }

        if normalizedFinal > finalThrough {
            finalThrough = normalizedFinal
        }
    }

    /// Marks every currently visible piece as final (used when stopping or sending).
    public mutating func freezeAllAsFinal() {
        if let maxEnd = pieces.map(\.end).max(), maxEnd > finalThrough {
            finalThrough = maxEnd
        }
    }

    /// Annotated segments (`before + pieces + after`) with automatic Latin/digit join spaces.
    public var segments: [SpokenDraftSegment] {
        var result: [SpokenDraftSegment] = []
        if !before.isEmpty {
            result.append(SpokenDraftSegment(kind: .existing, text: before))
        }
        var previousText = before
        for piece in pieces where !piece.text.isEmpty {
            let kind: SpokenDraftSegment.Kind = piece.end <= finalThrough ? .finalSpoken : .provisional
            var chunk = piece.text
            if Self.needsSpace(between: previousText, and: chunk) {
                chunk = " " + chunk
            }
            appendSegment(kind: kind, text: chunk, into: &result)
            previousText = piece.text
        }
        if !after.isEmpty {
            if !pieces.isEmpty && Self.needsSpace(between: previousText, and: after) {
                let tailKind: SpokenDraftSegment.Kind = (pieces.last?.end ?? 0) <= finalThrough
                    ? .finalSpoken
                    : .provisional
                appendSegment(kind: tailKind, text: " ", into: &result)
            }
            result.append(SpokenDraftSegment(kind: .existing, text: after))
        }
        return result
    }

    /// Plain assembled text (`before + pieces + after`).
    public var text: String {
        segments.map(\.text).joined()
    }

    /// True only when the last scalar of `left` and first scalar of `right` are both Latin letters
    /// or digits (never between Chinese and Latin, Chinese and Chinese, or around punctuation/spaces).
    public static func needsSpace(between left: String, and right: String) -> Bool {
        guard let last = left.unicodeScalars.last,
              let first = right.unicodeScalars.first
        else { return false }
        return isLatinLetterOrDigit(last) && isLatinLetterOrDigit(first)
    }

    public static func split(draft: String, insertionOffsetUTF16: Int?) -> (before: String, after: String) {
        guard let rawOffset = insertionOffsetUTF16 else {
            return (draft, "")
        }
        let clamped = max(0, min(rawOffset, draft.utf16.count))
        let utf16Index = draft.utf16.index(draft.utf16.startIndex, offsetBy: clamped)
        let index = String.Index(utf16Index, within: draft)
            ?? draft.rangeOfComposedCharacterSequence(at: utf16Index).upperBound
        return (String(draft[..<index]), String(draft[index...]))
    }

    private func appendSegment(
        kind: SpokenDraftSegment.Kind,
        text: String,
        into list: inout [SpokenDraftSegment]
    ) {
        if let last = list.last, last.kind == kind {
            list[list.count - 1] = SpokenDraftSegment(kind: kind, text: last.text + text)
        } else {
            list.append(SpokenDraftSegment(kind: kind, text: text))
        }
    }

    private func isCoveredByFinalPieces(start: Double, end: Double) -> Bool {
        var mergedStart: Double?
        var mergedEnd: Double = 0
        for piece in pieces where piece.end <= finalThrough {
            if let currentStart = mergedStart {
                if piece.start <= mergedEnd {
                    mergedEnd = max(mergedEnd, piece.end)
                } else {
                    if currentStart <= start && end <= mergedEnd {
                        return true
                    }
                    mergedStart = piece.start
                    mergedEnd = piece.end
                }
            } else {
                mergedStart = piece.start
                mergedEnd = piece.end
            }
        }
        if let currentStart = mergedStart, currentStart <= start && end <= mergedEnd {
            return true
        }
        return false
    }

    private static func order(_ lhs: Piece, _ rhs: Piece) -> Bool {
        if lhs.start != rhs.start { return lhs.start < rhs.start }
        return lhs.end < rhs.end
    }

    private static func overlaps(aStart: Double, aEnd: Double, bStart: Double, bEnd: Double) -> Bool {
        if aEnd > aStart && bEnd > bStart {
            return aStart < bEnd && bStart < aEnd
        }
        if aEnd == aStart && bEnd == bStart {
            return aStart == bStart
        }
        if aEnd == aStart {
            return aStart >= bStart && aStart < bEnd
        }
        return bStart >= aStart && bStart < aEnd
    }

    private static func isLatinLetterOrDigit(_ scalar: Unicode.Scalar) -> Bool {
        let v = scalar.value
        if (0x30...0x39).contains(v) { return true } // ASCII 0-9
        if (0x41...0x5A).contains(v) || (0x61...0x7A).contains(v) { return true } // ASCII A-Z, a-z
        if (0x00C0...0x024F).contains(v) && v != 0x00D7 && v != 0x00F7 { return true } // Latin-1 / Extended A-B
        if (0x1E00...0x1EFF).contains(v) { return true } // Latin Extended Additional
        return false
    }
}
