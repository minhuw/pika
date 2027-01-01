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
}
