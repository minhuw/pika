import XCTest
@testable import PikaKit

/// Covers every `SpokenDraftTests` case named in A5 of `ios-design-v3.md`:
/// replace, take back with an empty text, final without a new result, two open pieces,
/// insertion at start, middle and end, Chinese next to Latin, and undo metadata.
final class SpokenDraftTests: XCTestCase {
    func testReplaceReplacesProvisionalRangeAndKeepsFinalImmutable() {
        var draft = SpokenDraft(before: "", after: "")
        draft.apply(start: 0.0, end: 1.0, text: "hel", finalThrough: 0.0)
        XCTAssertEqual(draft.text, "hel")
        XCTAssertTrue(draft.hasProvisionalWords)

        // Later provisional result replaces earlier overlapping span.
        draft.apply(start: 0.0, end: 1.2, text: "hello", finalThrough: 1.2)
        XCTAssertEqual(draft.text, "hello")
        XCTAssertFalse(draft.hasProvisionalWords)

        // Final piece (end <= finalThrough) never changes again.
        draft.apply(start: 0.0, end: 1.2, text: "mutated", finalThrough: 1.2)
        XCTAssertEqual(draft.text, "hello")
    }

    func testTakeBackWithEmptyTextRemovesProvisionalPiece() {
        var draft = SpokenDraft(before: "Keep", after: "")
        draft.apply(start: 0.0, end: 1.0, text: "mistake", finalThrough: 0.0)
        XCTAssertEqual(draft.text, "Keep mistake")
        XCTAssertTrue(draft.didAddWords)

        draft.apply(start: 0.0, end: 1.0, text: "", finalThrough: 0.0)
        XCTAssertEqual(draft.text, "Keep")
        XCTAssertFalse(draft.didAddWords)
    }

    func testProvisionalBecomesFinalWithoutBeingSentAgain() {
        var draft = SpokenDraft(before: "", after: "")
        draft.apply(start: 0.0, end: 1.0, text: "first", finalThrough: 0.0)
        XCTAssertEqual(draft.segments, [
            SpokenDraftSegment(kind: .provisional, text: "first"),
        ])

        // A second piece arrives raising finalThrough past the first piece's end.
        draft.apply(start: 1.0, end: 2.0, text: "second", finalThrough: 1.0)
        XCTAssertEqual(draft.text, "first second")
        XCTAssertEqual(draft.segments, [
            SpokenDraftSegment(kind: .finalSpoken, text: "first"),
            SpokenDraftSegment(kind: .provisional, text: " second"),
        ])

        // Empty update raising finalThrough freezes the second piece too.
        draft.apply(start: 2.0, end: 2.0, text: "", finalThrough: 2.0)
        XCTAssertFalse(draft.hasProvisionalWords)
        XCTAssertEqual(draft.segments, [
            SpokenDraftSegment(kind: .finalSpoken, text: "first second"),
        ])
    }

    func testTwoOpenPiecesUpdateIndependently() {
        var draft = SpokenDraft(before: "", after: "")
        draft.apply(start: 0.0, end: 1.0, text: "alpha", finalThrough: 0.0)
        draft.apply(start: 1.0, end: 2.0, text: "beta", finalThrough: 0.0)
        XCTAssertEqual(draft.text, "alpha beta")
        XCTAssertEqual(draft.pieces.count, 2)

        // Updating only the second open piece preserves the first.
        draft.apply(start: 1.0, end: 2.0, text: "gamma", finalThrough: 0.0)
        XCTAssertEqual(draft.text, "alpha gamma")

        // Replacing across both open ranges collapses them into one.
        draft.apply(start: 0.0, end: 2.5, text: "delta", finalThrough: 0.0)
        XCTAssertEqual(draft.text, "delta")
        XCTAssertEqual(draft.pieces.count, 1)
    }

    func testInsertionAtStartMiddleAndEndWithoutTouchingTypedText() {
        // Start (cursor at 0)
        var atStart = SpokenDraft(draft: "world", insertionOffsetUTF16: 0)
        atStart.apply(start: 0.0, end: 1.0, text: "hello", finalThrough: 1.0)
        XCTAssertEqual(atStart.text, "hello world")
        XCTAssertEqual(atStart.originalDraft, "world")

        // Middle (cursor after "one" in "one two", preserving existing space on right)
        var atMiddle = SpokenDraft(draft: "one two", insertionOffsetUTF16: 3)
        atMiddle.apply(start: 0.0, end: 1.0, text: "and", finalThrough: 1.0)
        XCTAssertEqual(atMiddle.text, "one and two")
        XCTAssertEqual(atMiddle.originalDraft, "one two")

        // Middle between two Latin words with no space ("foobar", cursor at 3)
        var tightMiddle = SpokenDraft(draft: "foobar", insertionOffsetUTF16: 3)
        tightMiddle.apply(start: 0.0, end: 1.0, text: "mid", finalThrough: 1.0)
        XCTAssertEqual(tightMiddle.text, "foo mid bar")

        // End (unfocused -> nil offset)
        var atEnd = SpokenDraft(draft: "hello", insertionOffsetUTF16: nil)
        atEnd.apply(start: 0.0, end: 1.0, text: "world", finalThrough: 1.0)
        XCTAssertEqual(atEnd.text, "hello world")

        // After selection (caller passes location + length; selection is never replaced)
        let original = "Keep this selection"
        let afterSelection = SpokenDraft(draft: original, insertionOffsetUTF16: original.utf16.count)
        XCTAssertEqual(afterSelection.before, original)
        XCTAssertEqual(afterSelection.after, "")
    }

    func testChineseNextToLatinAddsNoSpaceAndDigitsWithLatinAddSpace() {
        // Latin + Chinese -> no space
        var latinThenChinese = SpokenDraft(before: "preview-rfc-008", after: "")
        latinThenChinese.apply(start: 0.0, end: 1.0, text: "再留一个月", finalThrough: 1.0)
        XCTAssertEqual(latinThenChinese.text, "preview-rfc-008再留一个月")

        // Chinese + Latin -> no space
        var chineseThenLatin = SpokenDraft(before: "再留一个月", after: "")
        chineseThenLatin.apply(start: 0.0, end: 1.0, text: "please", finalThrough: 1.0)
        XCTAssertEqual(chineseThenLatin.text, "再留一个月please")

        // Chinese + Chinese -> no space
        var chineseThenChinese = SpokenDraft(before: "可以，从下周一开始。", after: "")
        chineseThenChinese.apply(start: 0.0, end: 1.0, text: "我还要用。", finalThrough: 1.0)
        XCTAssertEqual(chineseThenChinese.text, "可以，从下周一开始。我还要用。")

        // Digit + Latin -> space
        var digitThenLatin = SpokenDraft(before: "v2", after: "")
        digitThenLatin.apply(start: 0.0, end: 1.0, text: "beta", finalThrough: 1.0)
        XCTAssertEqual(digitThenLatin.text, "v2 beta")

        // Latin + punctuation -> no space
        var latinThenPunct = SpokenDraft(before: "done", after: "")
        latinThenPunct.apply(start: 0.0, end: 1.0, text: ", thanks", finalThrough: 1.0)
        XCTAssertEqual(latinThenPunct.text, "done, thanks")
    }

    func testEndOfSpokenOffsetTracksMidDraftInsertionForLanguageSwitch() {
        var draft = SpokenDraft(draft: "prefix suffix", insertionOffsetUTF16: 6)
        draft.apply(start: 0.0, end: 1.0, text: "middle", finalThrough: 1.0)
        XCTAssertEqual(draft.text, "prefix middle suffix")
        let offset = draft.endOfSpokenUTF16Offset
        let (left, right) = SpokenDraft.split(draft: draft.text, insertionOffsetUTF16: offset)
        XCTAssertEqual(left, "prefix middle")
        XCTAssertEqual(right, " suffix")
    }

    func testPartialOverlapWithFinalPieceIsKeptWhileWhollyInsideIsDropped() {
        var draft = SpokenDraft(before: "", after: "")
        draft.apply(start: 0.0, end: 1.0, text: "first", finalThrough: 1.0)
        XCTAssertEqual(draft.text, "first")

        // Wholly inside final [0.0, 1.0] -> dropped, final words stay untouched.
        draft.apply(start: 0.2, end: 0.8, text: "mutated", finalThrough: 1.0)
        XCTAssertEqual(draft.text, "first")

        // Touches final [0.0, 1.0] only in part, extending to 2.0 -> NOT dropped as a whole.
        draft.apply(start: 0.5, end: 2.0, text: "second", finalThrough: 1.0)
        XCTAssertEqual(draft.text, "first second")

        // Finalize the second piece; a stale update spanning both final pieces [0.0, 2.0] is dropped.
        draft.apply(start: 2.0, end: 2.0, text: "", finalThrough: 2.0)
        draft.apply(start: 0.0, end: 2.0, text: "stale", finalThrough: 2.0)
        XCTAssertEqual(draft.text, "first second")

        // A new result touching [1.5, 2.5] extends beyond the merged final span -> kept.
        draft.apply(start: 1.5, end: 2.5, text: "third", finalThrough: 2.0)
        XCTAssertEqual(draft.text, "first second third")
    }
}
