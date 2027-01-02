import XCTest
@testable import PikaKit

final class TimeTextTests: XCTestCase {
    func testAgeMatchesTheDrawnRows() {
        let now: Int64 = 1_767_364_320_000
        let minute: Int64 = 60_000
        let hour: Int64 = 3_600_000
        XCTAssertEqual(TimeText.age(createdAtMs: now - 6 * minute, nowMs: now), "6 min")
        XCTAssertEqual(TimeText.age(createdAtMs: now - 26 * minute, nowMs: now), "26 min")
        XCTAssertEqual(TimeText.age(createdAtMs: now - 2 * hour, nowMs: now), "2 h")
        XCTAssertEqual(TimeText.age(createdAtMs: now - 22 * hour, nowMs: now), "22 h")
        XCTAssertEqual(TimeText.age(createdAtMs: now - 30_000, nowMs: now), "now")
        XCTAssertEqual(TimeText.age(createdAtMs: now + 10_000, nowMs: now), "now")
    }

    func testTimeLeftMatchesTheDrawnRow() {
        let now: Int64 = 1_767_364_320_000
        XCTAssertEqual(TimeText.timeLeft(expiresAtMs: now + 2 * 3_600_000, nowMs: now), "2 h left")
        XCTAssertEqual(TimeText.timeLeft(expiresAtMs: now + 26 * 60_000, nowMs: now), "26 min left")
        XCTAssertEqual(TimeText.timeLeft(expiresAtMs: now + 30_000, nowMs: now), "1 min left")
        XCTAssertEqual(TimeText.timeLeft(expiresAtMs: now, nowMs: now), "Expired")
        XCTAssertEqual(TimeText.timeLeft(expiresAtMs: now - 1, nowMs: now), "Expired")
    }

    func testUpdatedAtUsesCalendarComponents() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        let date = Date(timeIntervalSince1970: 1_767_364_320)
        XCTAssertEqual(TimeText.updatedAt(date, calendar: calendar), "14:32")
        let earlier = Date(timeIntervalSince1970: 1_767_364_320 - 30 * 60)
        XCTAssertEqual(TimeText.updatedAt(earlier, calendar: calendar), "14:02")
        XCTAssertEqual(TimeText.expiredAt(1_767_364_200_000, calendar: calendar), "Expired at 14:30")
    }

    func testDayAndTimeFormatsTodayYesterdayTomorrowAndDates() {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(secondsFromGMT: 0)!
        // 2026-01-02 14:32:00 UTC
        let nowMs: Int64 = 1_767_364_320_000
        let hour: Int64 = 3_600_000
        let day: Int64 = 24 * hour

        XCTAssertEqual(TimeText.dayAndTime(nowMs + 2 * hour, nowMs: nowMs, calendar: calendar), "Today at 16:32")
        XCTAssertEqual(TimeText.dayAndTime(nowMs - 22 * hour, nowMs: nowMs, calendar: calendar), "Yesterday at 16:32")
        XCTAssertEqual(TimeText.dayAndTime(nowMs + day - 5 * hour - 32 * 60_000, nowMs: nowMs, calendar: calendar), "Tomorrow at 09:00")
        XCTAssertEqual(TimeText.dayAndTime(nowMs + 3 * day, nowMs: nowMs, calendar: calendar), "Jan 5 at 14:32")
        XCTAssertEqual(TimeText.dayAndTime(nowMs - 5 * day, nowMs: nowMs, calendar: calendar), "2025-12-28 at 14:32")
    }

    func testByteCountFormatsSizes() {
        XCTAssertEqual(TimeText.byteCount(0), "0 B")
        XCTAssertEqual(TimeText.byteCount(75), "75 B")
        XCTAssertEqual(TimeText.byteCount(1024), "1.0 KiB")
        XCTAssertEqual(TimeText.byteCount(262_145), "256 KiB")
    }
}
