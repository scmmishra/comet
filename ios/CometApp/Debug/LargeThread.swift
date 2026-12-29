#if DEBUG
import CometKit
import Foundation
import os
import QuartzCore

// A thread of the shape that opens slowly on a phone: about 2,000 items and 20 MB of history, most of it the text
// before and after file edits. The scene loads it as a history frame from the core and logs how long each stage takes.
enum LargeThread {
    private static let turns = 220
    private static let bigEditEvery = 5
    private static let bigEditLines = 1_800
    private static let smallEditLines = 40
    // Just under the most lines `LineDiff` matches line by line, its slowest case.
    private static let matchedEditLines = 390
    private static let log = Logger(subsystem: "dev.comet.ios", category: "measure")

    @MainActor
    static func play(on store: CometStore, tabId: String) async {
        let data = await frame(tabId: tabId)
        log.notice("history frame: \(data.count / 1_000_000, privacy: .public) MB")
        let clock = ContinuousClock()

        var start = clock.now
        guard let message = await decode(data) else { return log.error("history frame did not decode") }
        let decoded = clock.now - start

        start = clock.now
        store.handleIncoming(message)
        let stored = clock.now - start

        start = clock.now
        let gaps = await frames(30)
        let rendered = gaps.first ?? .zero
        let longestAfter = gaps.dropFirst().max() ?? .zero

        start = clock.now
        let lines = store.session(for: tabId).lines
        let built = clock.now - start

        let edits = store.session(for: tabId).items.compactMap { if case .tool(_, _, _, _, let edits?, _, _, _, _) = $0 { edits } else { nil } }
        start = clock.now
        _ = edits.last.map { LineDiff(edits: $0) }
        let oneDiff = clock.now - start
        start = clock.now
        _ = edits.map { LineDiff(edits: $0) }
        let allDiffs = clock.now - start
        let matched = (edit("matched", lines: matchedEditLines, seed: 0)["edits"] as? [[String: String]] ?? []).map {
            TextEditItem(before: $0["before"] ?? "", after: $0["after"] ?? "")
        }
        start = clock.now
        _ = LineDiff(edits: matched)
        let matchedDiff = clock.now - start

        log.notice("""
        items \(store.session(for: tabId).items.count, privacy: .public), lines \(lines.count, privacy: .public), edits \(edits.count, privacy: .public) \
        | decode \(ms(decoded), privacy: .public) ms | store \(ms(stored), privacy: .public) ms | first frame \(ms(rendered), privacy: .public) ms, longest of the next 29 \(ms(longestAfter), privacy: .public) ms \
        | lines \(ms(built), privacy: .public) ms | newest edit's diff \(ms(oneDiff), privacy: .public) ms | every diff \(ms(allDiffs), privacy: .public) ms \
        | a \(matchedEditLines, privacy: .public)-line edit matched line by line \(ms(matchedDiff), privacy: .public) ms
        """)
    }

    // The app decodes a frame on its connection's actor, off the main actor, so the scene does too.
    @concurrent
    private static func decode(_ data: Data) async -> IncomingMessage? {
        try? JSONDecoder().decode(IncomingMessage.self, from: data)
    }

    private static func ms(_ duration: Duration) -> Int {
        Int(duration / .milliseconds(1))
    }

    // The time to each of the next display frames, from the one before. The first one holds the update's render, and a
    // later long one is the lazy stack laying out rows it measured late.
    @MainActor
    private static func frames(_ count: Int) async -> [Duration] {
        await withCheckedContinuation { continuation in
            FrameWaiter(count: count, continuation).start()
        }
    }

    @concurrent
    private static func frame(tabId: String) async -> Data {
        let (items, rows) = thread()
        return json(["type": "session.history", "tabId": tabId, "items": items.flatMap(\.self), "rows": rows])
    }

    // What a core with pages sends first: the last turns and every row.
    static func firstPage(on store: CometStore, tabId: String) async {
        let (items, rows) = thread()
        let from = turns - pageTurns
        await take(json(["type": "session.history", "tabId": tabId, "items": items[from...].flatMap(\.self), "rows": rows, "older": "u-\(from)"]), on: store)
    }

    // The older pages arrive one by one, newest first, each as the history the store would hold after it.
    @MainActor
    static func olderPages(on store: CometStore, tabId: String, every interval: Duration) async {
        let (items, rows) = thread()
        var from = turns - pageTurns
        while from > 0 {
            from = max(0, from - turnsPerPage)
            try? await Task.sleep(for: interval)
            var frame: [String: Any] = ["type": "session.history", "tabId": tabId, "items": items[from...].flatMap(\.self), "rows": rows]
            if from > 0 { frame["older"] = "u-\(from)" }
            await take(json(frame), on: store)
            log.notice("page: \(store.session(for: tabId).items.count, privacy: .public) items, older \(store.session(for: tabId).older ?? "none", privacy: .public)")
        }
    }

    private static let pageTurns = 10
    // More than fit in one of the core's older pages, so the scene does not take minutes.
    private static let turnsPerPage = 40

    @MainActor
    private static func take(_ data: Data, on store: CometStore) async {
        if let message = await decode(data) { store.handleIncoming(message) } else { log.error("page did not decode") }
    }

    private static func json(_ frame: [String: Any]) -> Data {
        (try? JSONSerialization.data(withJSONObject: frame)) ?? Data()
    }

    private static func thread() -> (items: [[[String: Any]]], rows: [[String: Any]]) {
        var items: [[[String: Any]]] = []
        var rows: [[String: Any]] = []
        for turn in 0..<turns {
            let id = { (name: String) in "\(name)-\(turn)" }
            let big = turn % bigEditEvery == bigEditEvery - 1
            items.append([
                ["type": "user", "id": id("u"), "text": "Turn \(turn): make the swipe close one tab and keep the rest of home as it is."],
                ["type": "thinking", "id": id("th"), "text": String(repeating: "Check where the swipe lives first. ", count: 12), "kind": "thought", "label": "Thought for 3s"],
                tool(id("r"), kind: "read", label: "Read tabs.rs", output: String(repeating: "fn close_tab(&mut self, id: &str) {}\n", count: 30)),
                tool(id("c"), kind: "command", label: "Ran cargo test -p native", output: String(repeating: "test tabs::closes_one ... ok\n", count: 36)),
                edit(id("e1"), lines: smallEditLines, seed: turn),
                ["type": "text", "id": id("m"), "text": String(repeating: "The swipe container wraps the whole card, so each row adds its own Close. ", count: 6), "done": true],
                edit(id("e2"), lines: big ? bigEditLines : smallEditLines, seed: turn + 1),
                tool(id("c2"), kind: "command", label: "Ran git diff --stat", output: String(repeating: " native/src/tabs.rs | 12 ++++++------\n", count: 20)),
                ["type": "text", "id": id("a"), "text": String(repeating: "The swipe is on the row now, and the tests pass. ", count: 8), "done": true],
            ])
            if turn < turns - 1 {
                rows += [
                    ["type": "item", "id": id("u")],
                    ["type": "fold", "id": "fold:\(id("u"))", "durationMs": 72_000, "rows": [
                        ["type": "group", "id": "group:\(id("th"))", "steps": [id("th"), id("r"), id("c"), id("e1")], "summary": "Read a file, ran a command and changed a file", "kind": "other"],
                        ["type": "item", "id": id("m")],
                        ["type": "group", "id": "group:\(id("e2"))", "steps": [id("e2"), id("c2")], "summary": "Changed a file and ran a command", "kind": "other"],
                    ]],
                    ["type": "item", "id": id("a")],
                ]
            } else {
                rows += [
                    ["type": "item", "id": id("u")],
                    ["type": "group", "id": "group:\(id("th"))", "steps": [id("th"), id("r"), id("c")], "summary": "Read a file and ran a command", "kind": "other"],
                    ["type": "item", "id": id("e1")],
                    ["type": "item", "id": id("m")],
                    ["type": "item", "id": id("e2")],
                    ["type": "item", "id": id("c2")],
                    ["type": "item", "id": id("a")],
                ]
            }
        }
        return (items, rows)
    }

    private static func tool(_ id: String, kind: String, label: String, output: String) -> [String: Any] {
        ["type": "tool", "id": id, "name": "Bash", "summary": label, "kind": kind, "label": label, "result": ["output": output, "isError": false]]
    }

    // The after text changes one line in ten, as a real edit of a large file does.
    private static func edit(_ id: String, lines: Int, seed: Int) -> [String: Any] {
        let line = { (n: Int) in "    let value\(n) = compute(\(n), seed: \(seed)) // keeps the row on screen while the swipe runs" }
        let before = (0..<lines).map(line).joined(separator: "\n")
        let after = (0..<lines).map { $0 % 10 == 3 ? line($0) + " and closes one tab" : line($0) }.joined(separator: "\n")
        return [
            "type": "tool", "id": id, "name": "Edit", "summary": "native/src/tabs.rs", "file": "native/src/tabs.rs", "kind": "edit",
            "label": "Edited tabs.rs", "edits": [["before": before, "after": after]], "result": ["output": "", "isError": false],
        ]
    }
}

@MainActor
private final class FrameWaiter: NSObject {
    private let count: Int
    private let continuation: CheckedContinuation<[Duration], Never>
    private let clock = ContinuousClock()
    private lazy var last = clock.now
    private var gaps: [Duration] = []
    private var link: CADisplayLink?

    init(count: Int, _ continuation: CheckedContinuation<[Duration], Never>) {
        self.count = count
        self.continuation = continuation
    }

    func start() {
        last = clock.now
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    @objc private func tick() {
        let now = clock.now
        gaps.append(now - last)
        last = now
        guard gaps.count == count else { return }
        link?.invalidate()
        link = nil
        continuation.resume(returning: gaps)
    }
}
#endif
