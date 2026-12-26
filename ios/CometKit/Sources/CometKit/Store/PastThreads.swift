import Foundation

// One project's saved threads, as the core last listed them. A refresh keeps the last list while it loads.
public struct PastThreads: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case notAsked
        case loading
        case loaded
        case failed(String)
    }

    public var phase: Phase = .notAsked
    public var threads: [ThreadSummary] = []

    public init(phase: Phase = .notAsked, threads: [ThreadSummary] = []) {
        self.phase = phase
        self.threads = threads
    }
}

extension ThreadSummary {
    // A thread the agent never titled takes the name a new tab has.
    public var shownTitle: String { title.isEmpty ? NewThreadDraft.untitled : title }
}

// How the demo core answers a list of past threads: with the fixture's threads, with none, never, or with an error.
public enum DemoPastThreads: Sendable {
    case listed
    case empty
    case loading
    case failed
}

public struct PastThreadSearch: Sendable, Equatable {
    public let threads: [ThreadSummary]
    // A project still loads, so the list may grow, and "no match" is not yet true.
    public let loading: Bool
    // A project's list failed, so "no match" may not be true.
    public let failed: Bool
    // A project's list was never asked for, as with no connection, so "no match" is not known.
    public let notAsked: Bool
}

public struct PastThreadSection: Sendable, Equatable, Identifiable {
    public let title: String
    public let threads: [ThreadSummary]

    public var id: String { title }

    static let today = "Today"
    static let yesterday = "Yesterday"
    static let lastWeek = "Last 7 days"
    // A thread no agent dated has `updatedAt` 0.
    static let undated = "Earlier"
    static let weekDays = 7

    // Newest first. A month of another year names its year.
    public static func sections(_ threads: [ThreadSummary], now: Date, calendar: Calendar) -> [PastThreadSection] {
        let today = calendar.startOfDay(for: now)
        let year = calendar.component(.year, from: now)
        let months = calendar.standaloneMonthSymbols
        func title(_ thread: ThreadSummary) -> String {
            guard thread.updatedAt > 0 else { return undated }
            let date = Date(timeIntervalSince1970: thread.updatedAt / 1000)
            let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: today).day ?? 0
            if days <= 0 { return Self.today }
            if days == 1 { return yesterday }
            if days < weekDays { return lastWeek }
            let parts = calendar.dateComponents([.year, .month], from: date)
            let month = months[(parts.month ?? 1) - 1]
            return parts.year == year ? month : "\(month) \(parts.year ?? year)"
        }
        var groups: [(title: String, threads: [ThreadSummary])] = []
        for thread in threads.sorted(by: { $0.updatedAt > $1.updatedAt }) {
            let name = title(thread)
            if groups.last?.title == name { groups[groups.count - 1].threads.append(thread) } else { groups.append((name, [thread])) }
        }
        return groups.map { PastThreadSection(title: $0.title, threads: $0.threads) }
    }
}

// The date on a thread's row. Under a week it is the age, as an open thread's row shows it. From then on it is the day
// and the month, in the order of the locale, with the year when it is not this year. A thread no agent dated has none.
public enum ThreadAge {
    static let weekMinutes = 60 * 24 * 7

    public static func short(from date: Date, to now: Date) -> String {
        let minutes = Int(now.timeIntervalSince(date) / 60)
        switch minutes {
        case ..<1: return "now"
        case ..<60: return "\(minutes)m"
        case ..<(60 * 24): return "\(minutes / 60)h"
        case ..<weekMinutes: return "\(minutes / (60 * 24))d"
        default: return "\(minutes / weekMinutes)w"
        }
    }

    public static func past(_ thread: ThreadSummary, now: Date, calendar: Calendar = .current) -> String? {
        guard thread.updatedAt > 0 else { return nil }
        let date = Date(timeIntervalSince1970: thread.updatedAt / 1000)
        if Int(now.timeIntervalSince(date) / 60) < weekMinutes { return short(from: date, to: now) }
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.locale = calendar.locale
        formatter.timeZone = calendar.timeZone
        let thisYear = calendar.component(.year, from: date) == calendar.component(.year, from: now)
        formatter.setLocalizedDateFormatFromTemplate(thisYear ? "dMMM" : "dMMMy")
        return formatter.string(from: date)
    }
}

// The open-thread search and the past-thread search match a thread alike.
enum ThreadMatch {
    static func normalized(_ query: String) -> String {
        query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    static func matches(
        _ query: String,
        title: String,
        projectName: String,
        branch: String?,
        prNumber: Int? = nil,
        prTitle: String? = nil,
        prURL: String? = nil
    ) -> Bool {
        if title.localizedCaseInsensitiveContains(query) ||
            projectName.localizedCaseInsensitiveContains(query) ||
            (branch ?? "").localizedCaseInsensitiveContains(query)
        {
            return true
        }
        if let prNumber {
            if "#\(prNumber) \(prTitle ?? "")".localizedCaseInsensitiveContains(query) { return true }
        } else if let prTitle, prTitle.localizedCaseInsensitiveContains(query) {
            return true
        }
        return prURL.map { namesLink(query, link: $0) } ?? false
    }

    // `search::names_link` from the Mac app: the link itself or a page under it, not a part of the link.
    private static func namesLink(_ word: String, link: String) -> Bool {
        func bare(_ url: String) -> Substring {
            let url = url.lowercased()
            let scheme = ["https://", "http://"].first(where: url.hasPrefix)
            return url.dropFirst(scheme?.count ?? 0)
        }
        let target = bare(link), candidate = bare(word)
        guard !target.isEmpty, candidate.hasPrefix(target) else { return false }
        let next = candidate.dropFirst(target.count).first
        return next.map { "/?#".contains($0) } ?? true
    }
}
