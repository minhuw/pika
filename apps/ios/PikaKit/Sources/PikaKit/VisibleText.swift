import Foundation

/// A slice of text whose control, bidi and zero-width characters have been separated out so the
/// review screen can render them as visible `⟨U+XXXX⟩` tokens without hiding or reordering text.
public enum VisibleSegment: Equatable, Sendable {
    case plain(String)
    case escaped(String)
}

/// Reveals hidden and direction-changing Unicode scalars (section G).
/// Every control, format, bidi-control, line/paragraph-separator and default-ignorable scalar
/// except newline (`\n`, U+000A), tab (`\t`, U+0009), and valid emoji sequences using `U+FE0F` or
/// `U+200D` becomes `⟨U+XXXX⟩`.
public enum VisibleText {
    public static let inlineCharacterLimit = 1200
    public static let defaultChunkSize = 2000

    public static func shouldEscape(_ scalar: Unicode.Scalar) -> Bool {
        if scalar == "\n" || scalar == "\t" {
            return false
        }
        if scalar.properties.isBidiControl || scalar.properties.isDefaultIgnorableCodePoint {
            return true
        }
        switch scalar.properties.generalCategory {
        case .control, .format, .lineSeparator, .paragraphSeparator:
            return true
        default:
            return false
        }
    }

    public static func escapeToken(for scalar: Unicode.Scalar) -> String {
        let hex = String(scalar.value, radix: 16, uppercase: true)
        let padded = hex.count < 4 ? String(repeating: "0", count: 4 - hex.count) + hex : hex
        return "⟨U+\(padded)⟩"
    }

    public static func containsHiddenCharacters(_ input: String) -> Bool {
        // Fast path: if no scalar would ever be escaped, avoid grapheme segmentation.
        guard input.unicodeScalars.contains(where: shouldEscape) else { return false }
        for character in input {
            let scalars = Array(character.unicodeScalars)
            if !scalars.contains(where: shouldEscape) {
                continue
            }
            if isValidExemptEmojiSequence(scalars) {
                continue
            }
            return true
        }
        return false
    }

    public static func segments(_ input: String) -> [VisibleSegment] {
        guard !input.isEmpty else { return [] }
        guard containsHiddenCharacters(input) else { return [.plain(input)] }

        var result: [VisibleSegment] = []
        var plainScalars = String.UnicodeScalarView()

        func flushPlain() {
            if !plainScalars.isEmpty {
                result.append(.plain(String(plainScalars)))
                plainScalars.removeAll(keepingCapacity: true)
            }
        }

        for character in input {
            let scalars = Array(character.unicodeScalars)
            if !scalars.contains(where: shouldEscape) || isValidExemptEmojiSequence(scalars) {
                plainScalars.append(contentsOf: scalars)
                continue
            }
            for scalar in scalars {
                if shouldEscape(scalar) {
                    flushPlain()
                    result.append(.escaped(escapeToken(for: scalar)))
                } else {
                    plainScalars.append(scalar)
                }
            }
        }
        flushPlain()
        return result
    }

    public static func reveal(_ input: String) -> String {
        guard containsHiddenCharacters(input) else { return input }
        var output = ""
        output.reserveCapacity(input.count + 16)
        for character in input {
            let scalars = Array(character.unicodeScalars)
            if !scalars.contains(where: shouldEscape) || isValidExemptEmojiSequence(scalars) {
                output.unicodeScalars.append(contentsOf: scalars)
                continue
            }
            for scalar in scalars {
                if shouldEscape(scalar) {
                    output.append(escapeToken(for: scalar))
                } else {
                    output.unicodeScalars.append(scalar)
                }
            }
        }
        return output
    }

    /// Returns true only when `scalars` is a complete, well-formed UTS #51 emoji sequence whose
    /// sole hidden/ignorable scalars are valid `U+FE0F` emoji presentation selectors or `U+200D`
    /// zero-width joiners between emoji elements (never arbitrary text, dangling joiners, double
    /// selectors, ASCII digits without keycap `U+20E3`, or Unicode tag characters).
    private static func isValidExemptEmojiSequence(_ scalars: [Unicode.Scalar]) -> Bool {
        guard !scalars.isEmpty else { return false }

        // Keycap sequence: [#*0-9] + U+FE0F + U+20E3
        if scalars.count == 3,
           isKeycapBase(scalars[0]),
           scalars[1] == "\u{FE0F}",
           scalars[2] == "\u{20E3}" {
            return true
        }

        // Emoji element or ZWJ sequence: emoji_element (U+200D emoji_element)*
        var index = 0
        guard parseEmojiElement(scalars, index: &index) else { return false }
        while index < scalars.count {
            guard scalars[index] == "\u{200D}" else { return false }
            index += 1
            guard parseEmojiElement(scalars, index: &index) else { return false }
        }
        return true
    }

    private static func parseEmojiElement(_ scalars: [Unicode.Scalar], index: inout Int) -> Bool {
        guard index < scalars.count else { return false }
        let base = scalars[index]
        guard base.properties.isEmoji,
              !base.isASCII,
              !base.properties.isEmojiModifier
        else { return false }
        index += 1

        guard index < scalars.count else { return true }
        let next = scalars[index]
        if next == "\u{FE0F}" {
            // Only characters without default emoji presentation accept U+FE0F.
            guard !base.properties.isEmojiPresentation else { return false }
            index += 1
        } else if next.properties.isEmojiModifier {
            guard base.properties.isEmojiModifierBase else { return false }
            index += 1
        }
        return true
    }

    private static func isKeycapBase(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x0023, 0x002A, 0x0030...0x0039: // '#', '*', '0'...'9'
            return true
        default:
            return false
        }
    }

    /// Splits a large raw string into line-aligned chunks so expanding `Show all` on a 256 KiB
    /// argument renders lazily without stalling SwiftUI text layout.
    public static func chunks(_ input: String, maxChunkCharacters: Int = defaultChunkSize) -> [String] {
        guard !input.isEmpty else { return [] }
        let limit = max(1, maxChunkCharacters)
        guard input.count > limit else { return [input] }

        var output: [String] = []
        var current = ""
        var currentCount = 0

        func flush() {
            if !current.isEmpty {
                output.append(current)
                current = ""
                currentCount = 0
            }
        }

        var index = input.startIndex
        while index < input.endIndex {
            let lineEnd = input[index...].firstIndex(of: "\n").map { input.index(after: $0) } ?? input.endIndex
            let line = input[index..<lineEnd]
            let lineCount = line.count
            if currentCount > 0 && currentCount + lineCount > limit {
                flush()
            }
            if lineCount <= limit {
                current.append(contentsOf: line)
                currentCount += lineCount
            } else {
                var sub = line.startIndex
                while sub < line.endIndex {
                    let next = line.index(sub, offsetBy: limit, limitedBy: line.endIndex) ?? line.endIndex
                    output.append(String(line[sub..<next]))
                    sub = next
                }
            }
            index = lineEnd
        }
        flush()
        return output
    }
}
