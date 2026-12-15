import Foundation

extension AgentInfo {
    // As on the Mac, an agent that is not installed shows no usage problem.
    public var showsPlanUsage: Bool { usage != nil || (usageProblem != nil && state != "missing") }

    public var planTitle: String {
        guard let plan = account?.plan, let first = plan.first else { return "Plan usage" }
        return "\(first.uppercased())\(plan.dropFirst()) plan"
    }
}

extension UsageWindow {
    public enum Level: Sendable, Equatable {
        case normal
        case high
        case full
    }

    static let highPercent = 80.0
    static let fullPercent = 95.0

    public var level: Level {
        if percent >= Self.fullPercent { return .full }
        return percent >= Self.highPercent ? .high : .normal
    }

    public var fraction: Double { min(max(percent / 100, 0), 1) }

    public var resetDate: Date? {
        guard let resetsAt else { return nil }
        let fractional = ISO8601DateFormatter()
        fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return fractional.date(from: resetsAt) ?? ISO8601DateFormatter().date(from: resetsAt)
    }

    // Words as the Mac app's `meters::reset_label` puts them: the time left under a day, else the weekday and the time.
    public func resetLabel(now: Date, calendar: Calendar = .current) -> String? {
        guard let date = resetDate else { return nil }
        let left = date.timeIntervalSince(now)
        if left <= 0 { return "Resets now" }
        if left < 24 * 60 * 60 {
            let minutes = Int((left / 60).rounded())
            return minutes < 60 ? "Resets in \(minutes) min" : "Resets in \(minutes / 60) h \(minutes % 60) min"
        }
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.locale = calendar.locale
        formatter.timeZone = calendar.timeZone
        formatter.setLocalizedDateFormatFromTemplate("EEEEjmm")
        return "Resets \(formatter.string(from: date))"
    }
}
