import Foundation

// One line the thread draws. The core's rows nest: a fold holds groups, a group holds steps. An open fold or group
// lists what it holds as the lines after it, so the thread stays one flat, lazy list.
public struct ThreadLine: Identifiable, Sendable, Equatable {
    public enum Content: Sendable, Equatable {
        case item(ThreadItem)
        case fold(label: String, open: Bool)
        // A live group names its latest step, and the thought behind it when that step is a tool call.
        case group(label: String, kind: String, running: Bool, thought: String?, open: Bool)
        case working(since: Double?, stopping: Bool)
        // What the agent opened in the steps that the closed fold or group above hides.
        case targets([OpenTarget])
    }

    public let id: String
    public let content: Content
    public let inGroup: Bool
    // Above the newest finished compaction, which the agent holds only as a summary.
    public let summarized: Bool

    public static func duration(ms: Double) -> String {
        let seconds = Int(max(0, (ms / 1000).rounded()))
        if seconds < 60 { return "\(seconds) s" }
        let (minutes, rest) = seconds.quotientAndRemainder(dividingBy: 60)
        if minutes < 60 { return rest == 0 ? "\(minutes) min" : "\(minutes) min \(rest) s" }
        return minutes % 60 == 0 ? "\(minutes / 60) h" : "\(minutes / 60) h \(minutes % 60) min"
    }

    public static func foldLabel(durationMs: Double?, stopped: Bool) -> String {
        switch (stopped, durationMs.map(duration)) {
        case (true, let d?): "You stopped after \(d)"
        case (true, nil): "You stopped this response"
        case (false, let d?): "Worked for \(d)"
        case (false, nil): "Worked"
        }
    }

    public static func workingLabel(since: Double?, stopping: Bool, now: Date) -> String {
        if stopping { return "Stopping" }
        guard let since else { return "Working…" }
        let seconds = max(0, (now.timeIntervalSince1970 * 1000 - since) / 1000).rounded(.down)
        return "Working for \(duration(ms: seconds * 1000))"
    }
}

extension TabSessionState {
    // The core's rows when it sent them. A core that sends none gets the items drawn flat, with a working line at the
    // end. An open request and a running compaction say the agent works themselves.
    public var lines: [ThreadLine] {
        let index = Dictionary(items.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { first, _ in first })
        let dimmedBefore = summarizedBefore ?? 0
        func itemLine(_ i: Int, inGroup: Bool = false) -> ThreadLine {
            ThreadLine(id: items[i].id, content: .item(items[i]), inGroup: inGroup, summarized: i < dimmedBefore)
        }
        guard let rows else {
            var out = items.indices.map { itemLine($0) }
            let compacting = if case .compaction(_, "running", _, _, _) = items.last { true } else { false }
            if busy, !needsAttention, !compacting {
                out.append(ThreadLine(id: "working", content: .working(since: nil, stopping: stopping), inGroup: false, summarized: false))
            }
            return out
        }
        // A thread that comes in pages has every row before the older items arrive. A row draws once an item it
        // holds has arrived, and rows above the newest finished compaction dim by their place.
        let dimmedRows = summarizedBefore.flatMap { compaction in rows.firstIndex { $0.id == items[compaction].id } } ?? 0
        func arrived(_ row: ThreadRow) -> Bool {
            switch row {
            case .item(let id): index[id] != nil
            case .group(_, let steps, _, _): steps.contains { index[$0] != nil }
            case .fold(_, let inner, _, _): inner.contains(where: arrived)
            case .working, .unknown: false
            }
        }
        func ids(in row: ThreadRow) -> [String] {
            switch row {
            case .item(let id): [id]
            case .group(_, let steps, _, _): steps
            case .fold(_, let inner, _, _): inner.flatMap(ids)
            case .working, .unknown: []
            }
        }
        var out: [ThreadLine] = []
        func addTargets(hiddenBy row: ThreadRow, summarized: Bool) {
            let targets = ids(in: row).compactMap { index[$0].flatMap { items[$0].opened } }
            guard !targets.isEmpty else { return }
            let once = targets.reduce(into: [OpenTarget]()) { if !$0.contains($1) { $0.append($1) } }
            out.append(ThreadLine(id: "opened:\(row.id)", content: .targets(once), inGroup: false, summarized: summarized))
        }
        func add(_ row: ThreadRow, at top: Int) {
            let summarized = top < dimmedRows
            switch row {
            case .item(let id):
                if let i = index[id] { out.append(itemLine(i)) }
            case .group(let id, let stepIds, let live, let summary):
                let steps = stepIds.compactMap { index[$0] }
                guard let latest = steps.last.map({ items[$0] }) else { return }
                if !live && steps.count == 1 {
                    out.append(itemLine(steps[0]))
                    return
                }
                let isOpen = open.contains(id)
                let content: ThreadLine.Content = if live {
                    .group(label: latest.stepLabel, kind: latest.stepKind, running: latest.isRunningTool, thought: isOpen ? nil : Self.thought(behind: latest, in: steps.map { items[$0] }), open: isOpen)
                } else {
                    .group(label: summary, kind: Self.kind(of: steps.map { items[$0] }), running: false, thought: nil, open: isOpen)
                }
                out.append(ThreadLine(id: id, content: content, inGroup: false, summarized: summarized))
                if isOpen {
                    out += steps.map { itemLine($0, inGroup: true) }
                } else {
                    addTargets(hiddenBy: row, summarized: summarized)
                }
            case .fold(let id, let inner, let durationMs, let stopped):
                guard arrived(row) else { return }
                let isOpen = open.contains(id)
                out.append(ThreadLine(id: id, content: .fold(label: ThreadLine.foldLabel(durationMs: durationMs, stopped: stopped), open: isOpen), inGroup: false, summarized: summarized))
                if isOpen {
                    inner.forEach { add($0, at: top) }
                } else {
                    addTargets(hiddenBy: row, summarized: summarized)
                }
            case .working(let id, let since):
                // The turn behind a row from an earlier connection may have ended since.
                if history == .stale && !busy { return }
                out.append(ThreadLine(id: id, content: .working(since: since, stopping: stopping), inGroup: false, summarized: false))
            case .unknown:
                break
            }
        }
        for (top, row) in rows.enumerated() { add(row, at: top) }
        return out
    }

    private static func kind(of steps: [ThreadItem]) -> String {
        let kinds = steps.compactMap { if case .tool(_, _, _, _, _, _, let kind, _, _) = $0 { kind } else { nil } }
        guard let first = kinds.first else { return "thought" }
        return kinds.allSatisfy { $0 == first } ? first : "other"
    }

    private static func thought(behind latest: ThreadItem, in steps: [ThreadItem]) -> String? {
        guard case .tool = latest else { return nil }
        return steps.reversed().lazy.compactMap { step -> String? in
            if case .thinking(_, let text?, _, let label) = step, !text.isEmpty { label } else { nil }
        }.first
    }
}

extension Interruption {
    public var words: String {
        switch self {
        case .steered: "Cut short by your message"
        case .failed: "Cut short by an error"
        case .stopped, .unsaid: "Stopped"
        }
    }
}

extension ThreadItem {
    var stepLabel: String {
        switch self {
        case .thinking(_, _, _, let label): label
        case .tool(_, _, let summary, _, _, _, _, let label, _): label.isEmpty ? summary : label
        default: ""
        }
    }

    // What a call opened for the user. One that failed opened nothing.
    public var opened: OpenTarget? {
        if case .tool(_, _, _, _, _, let result?, _, _, let opened) = self, !result.isError { opened } else { nil }
    }

    var isRunningTool: Bool {
        if case .tool(_, _, _, _, _, nil, _, _, _) = self { true } else { false }
    }

    var stepKind: String {
        switch self {
        case .tool(_, _, _, _, _, _, let kind, _, _): kind
        default: "thought"
        }
    }
}
