import Foundation

public enum TimeText {
    /// Row age: `now`, `6 min`, `22 h`, `3 d`.
    public static func age(createdAtMs: Int64, nowMs: Int64) -> String {
        let seconds = max(0, nowMs - createdAtMs) / 1000
        if seconds < 60 { return "now" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes) min" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours) h" }
        return "\(hours / 24) d"
    }

    /// Time left until `expiresAt`: `2 h left`, `26 min left`, or `Expired`.
    public static func timeLeft(expiresAtMs: Int64, nowMs: Int64) -> String? {
        let remainingMs = expiresAtMs - nowMs
        if remainingMs <= 0 { return "Expired" }
        let minutes = max(1, Int((remainingMs + 59_999) / 60_000))
        if minutes < 60 { return "\(minutes) min left" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours) h left" }
        return "\(hours / 24) d left"
    }

    /// The banner time: `14:02`, in the given calendar's zone.
    public static func updatedAt(_ date: Date, calendar: Calendar = .current) -> String {
        let components = calendar.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", components.hour ?? 0, components.minute ?? 0)
    }

    /// `Expired at 14:30`, using the row's `expiresAt` timestamp in the given calendar's zone.
    public static func expiredAt(_ expiresAtMs: Int64, calendar: Calendar = .current) -> String {
        let date = Date(timeIntervalSince1970: Double(expiresAtMs) / 1000)
        return "Expired at \(updatedAt(date, calendar: calendar))"
    }

    /// Relative day and 24-hour clock time for approval metadata:
    /// `Today at 16:32`, `Yesterday at 16:32`, `Tomorrow at 09:00`, `Jan 5 at 09:00`, or `2026-12-28 at 09:00`.
    public static func dayAndTime(
        _ timestampMs: Int64,
        nowMs: Int64,
        calendar: Calendar = .current
    ) -> String {
        let date = Date(timeIntervalSince1970: Double(timestampMs) / 1000)
        let now = Date(timeIntervalSince1970: Double(nowMs) / 1000)
        let clock = updatedAt(date, calendar: calendar)
        let targetDay = calendar.startOfDay(for: date)
        let today = calendar.startOfDay(for: now)
        let dayDiff = calendar.dateComponents([.day], from: today, to: targetDay).day
        if dayDiff == 0 {
            return "Today at \(clock)"
        }
        if dayDiff == -1 {
            return "Yesterday at \(clock)"
        }
        if dayDiff == 1 {
            return "Tomorrow at \(clock)"
        }
        let targetComponents = calendar.dateComponents([.year, .month, .day], from: date)
        let nowComponents = calendar.dateComponents([.year], from: now)
        if let year = targetComponents.year, let month = targetComponents.month, let day = targetComponents.day {
            if year == nowComponents.year, month >= 1, month <= Self.shortMonths.count {
                return "\(Self.shortMonths[month - 1]) \(day) at \(clock)"
            }
            return String(format: "%04d-%02d-%02d at %@", year, month, day, clock)
        }
        return clock
    }

    /// Human-readable UTF-8 size for call payloads (`75 B`, `12 KiB`, `256 KiB`).
    public static func byteCount(_ bytes: Int) -> String {
        let clamped = max(0, bytes)
        if clamped < 1024 {
            return "\(clamped) B"
        }
        let kib = Double(clamped) / 1024.0
        if kib < 10 {
            return String(format: "%.1f KiB", kib)
        }
        return "\(Int(kib.rounded())) KiB"
    }

    private static let shortMonths = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]
}
