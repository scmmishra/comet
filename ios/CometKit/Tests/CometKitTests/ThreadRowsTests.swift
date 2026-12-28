import Foundation
import Testing
@testable import CometKit

@MainActor
struct ThreadRowsTests {
    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private func user(_ id: String) -> ThreadItem { .user(id: id, text: "Go", images: [], at: nil, steered: nil, waiting: nil) }
    private func text(_ id: String) -> ThreadItem { .text(id: id, text: "Done", done: true, at: nil, interrupted: nil) }
    private func thought(_ id: String, _ label: String, text: String? = "Why") -> ThreadItem { .thinking(id: id, text: text, kind: "thought", label: label) }
    private func tool(_ id: String, _ kind: String, _ label: String, done: Bool = true) -> ThreadItem {
        .tool(id: id, name: "Tool", summary: label, file: nil, edits: nil, result: done ? ToolResult(output: "", isError: false) : nil, kind: kind, label: label)
    }

    private func store(rows: [ThreadRow]? = nil, items: [ThreadItem]) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.handleIncoming(.sessionHistory(tabId: "t", items: items, context: nil, rows: rows))
        return store
    }

    @Test func `the three ways rows arrive decode`() throws {
        guard case .sessionHistory(_, _, _, let rows?, _, _) = try decode("""
        {"type": "session.history", "tabId": "t", "items": [], "rows": [
          {"type": "item", "id": "u1"},
          {"type": "fold", "id": "fold:u1", "durationMs": 72000, "stopped": false, "rows": [
            {"type": "group", "id": "group:t1", "steps": ["t1", "t2"], "live": false, "summary": "Read 2 files", "kind": "read"},
            {"type": "item", "id": "a1"}
          ]},
          {"type": "working", "id": "working:u2", "since": 1000},
          {"type": "working", "id": "working:u3"},
          {"type": "someday", "id": "x"}
        ]}
        """) else { Issue.record("Expected history with rows"); return }
        #expect(rows == [
            .item(id: "u1"),
            .fold(id: "fold:u1", rows: [.group(id: "group:t1", steps: ["t1", "t2"], live: false, summary: "Read 2 files", kind: "read"), .item(id: "a1")], durationMs: 72000, stopped: false),
            .working(id: "working:u2", since: 1000),
            .working(id: "working:u3", since: nil),
            .unknown(id: "x"),
        ])

        guard case .sessionHistory(_, _, _, nil, _, _) = try decode(#"{"type": "session.history", "tabId": "t", "items": []}"#) else {
            Issue.record("Expected history without rows"); return
        }
        guard case .sessionRows("t", [.item(id: "a")]) = try decode(#"{"type": "session.rows", "tabId": "t", "rows": [{"type": "item", "id": "a"}]}"#) else {
            Issue.record("Expected rows"); return
        }
        guard case .sessionRowsPatch("t", 2, [.item(id: "b")]) = try decode(#"{"type": "session.rows.patch", "tabId": "t", "from": 2, "rows": [{"type": "item", "id": "b"}]}"#) else {
            Issue.record("Expected a patch"); return
        }
    }

    @Test(arguments: [
        (0, ["z"]),
        (1, ["a", "z"]),
        (3, ["a", "b", "c", "z"]),
        (9, ["a", "b", "c", "z"]),
    ])
    func `a patch replaces every row from its index`(from: Int, expected: [String]) {
        let store = store(rows: ["a", "b", "c"].map { .item(id: $0) }, items: [])
        store.handleIncoming(.sessionRowsPatch(tabId: "t", from: from, rows: [.item(id: "z")]))
        #expect(store.session(for: "t").rows == expected.map { .item(id: $0) })
    }

    @Test func `a patch before any rows starts from none, and a history without rows drops them`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.handleIncoming(.sessionRowsPatch(tabId: "t", from: 4, rows: [.item(id: "a")]))
        #expect(store.session(for: "t").rows == [.item(id: "a")])
        store.handleIncoming(.sessionHistory(tabId: "t", items: [], context: nil, rows: nil))
        #expect(store.session(for: "t").rows == nil)
    }

    @Test func `with no rows the items draw flat, with a working line at the end`() {
        let store = store(items: [user("u1"), tool("t1", "read", "Read a.swift"), text("a1")])
        #expect(store.session(for: "t").lines.map(\.id) == ["u1", "t1", "a1"])
        store.handleIncoming(.sessionEvent(tabId: "t", event: .status(busy: true)))
        #expect(store.session(for: "t").lines.last?.content == .working(since: nil, stopping: false))
        store.handleIncoming(.sessionEvent(tabId: "t", event: .item(.permission(id: "p", requestId: "r", tool: "Bash", kind: "command", detail: "ls", reason: nil, allowSession: false, answered: false))))
        #expect(store.session(for: "t").lines.last?.id == "p")
    }

    @Test func `a fold stays shut until opened, and lists what it holds after it`() {
        let items = [user("u1"), thought("th1", "Thought"), tool("t1", "read", "Read a.swift"), tool("t2", "search", "Searched"), text("a1"), tool("e1", "edit", "Edited a.swift"), text("a2")]
        let rows: [ThreadRow] = [
            .item(id: "u1"),
            .fold(id: "fold:u1", rows: [
                .group(id: "group:th1", steps: ["th1", "t1", "t2"], live: false, summary: "Read a file and searched code once", kind: "other"),
                .item(id: "a1"),
                .item(id: "e1"),
            ], durationMs: 72_000, stopped: false),
            .item(id: "a2"),
        ]
        let store = store(rows: rows, items: items)
        #expect(store.session(for: "t").lines.map(\.id) == ["u1", "fold:u1", "a2"])
        #expect(store.session(for: "t").lines[1].content == .fold(label: "Worked for 1 min 12 s", open: false))

        store.setOpen(true, id: "fold:u1", tabId: "t")
        let open = store.session(for: "t").lines
        #expect(open.map(\.id) == ["u1", "fold:u1", "group:th1", "a1", "e1", "a2"])
        #expect(open[2].content == .group(label: "Read a file and searched code once", kind: "other", running: false, thought: nil, open: false))

        store.setOpen(true, id: "group:th1", tabId: "t")
        let steps = store.session(for: "t").lines
        #expect(steps.map(\.id) == ["u1", "fold:u1", "group:th1", "th1", "t1", "t2", "a1", "e1", "a2"])
        #expect(steps.filter(\.inGroup).map(\.id) == ["th1", "t1", "t2"])
    }

    @Test func `a row that names a missing item draws nothing until the item comes`() {
        let rows: [ThreadRow] = [.item(id: "u1"), .item(id: "a1"), .group(id: "group:t1", steps: ["t1", "t2"], live: false, summary: "Read 2 files")]
        let store = store(rows: rows, items: [user("u1"), tool("t2", "read", "Read b.swift")])
        #expect(store.session(for: "t").lines.map(\.id) == ["u1", "group:t1"])
        store.handleIncoming(.sessionEvent(tabId: "t", event: .item(text("a1"))))
        store.handleIncoming(.sessionEvent(tabId: "t", event: .item(tool("t1", "read", "Read a.swift"))))
        #expect(store.session(for: "t").lines.map(\.id) == ["u1", "a1", "group:t1"])
    }

    @Test func `a live group names its latest step and the thought behind it`() {
        let items = [user("u1"), thought("th1", "Checking the tests"), tool("t1", "command", "Running cargo test", done: false)]
        let rows: [ThreadRow] = [.item(id: "u1"), .working(id: "working:u1", since: 1000), .group(id: "group:th1", steps: ["th1", "t1"], live: true, summary: "Ran a command")]
        var session = store(rows: rows, items: items).session(for: "t")
        session.stopping = true
        #expect(session.lines.map(\.content).dropFirst() == [
            .working(since: 1000, stopping: true),
            .group(label: "Running cargo test", kind: "command", running: true, thought: "Checking the tests", open: false),
        ])
        session.open = ["group:th1": true]
        #expect(session.lines[2].content == .group(label: "Running cargo test", kind: "command", running: true, thought: nil, open: true))
    }

    @Test func `a live group that closes as its one step leaves the step open and holds the reader's place`() {
        let live: [ThreadRow] = [.item(id: "u1"), .working(id: "working:u1", since: nil), .group(id: "group:t1", steps: ["t1"], live: true, summary: "Ran a command", kind: "command")]
        let store = store(rows: live, items: [user("u1"), tool("t1", "command", "Ran make")])
        store.setOpen(true, id: "group:t1", tabId: "t")
        store.setOpen(true, id: "t1", tabId: "t")
        let before = store.session(for: "t").lines.map(\.id)
        #expect(before == ["u1", "working:u1", "group:t1", "t1"])

        store.handleIncoming(.sessionEvent(tabId: "t", event: .item(text("a1"))))
        store.handleIncoming(.sessionRowsPatch(tabId: "t", from: 2, rows: [.item(id: "t1"), .item(id: "a1")]))
        let session = store.session(for: "t"), after = session.lines.map(\.id)
        #expect(after == ["u1", "working:u1", "t1", "a1"])
        #expect(session.open["t1"] == true)

        func held(_ lines: [String: ScrollKeep.Line]) -> String? { ScrollKeep.hold(before: before, after: after, onScreen: lines, pinned: false, scrolling: false)?.id }
        let step = ScrollKeep.Line(top: 80, height: 400)
        #expect(held(["working:u1": .init(top: 10, height: 20), "group:t1": .init(top: 40, height: 30), "t1": step]) == "working:u1")
        #expect(held(["group:t1": .init(top: 40, height: 30), "t1": step]) == "t1")
    }

    @Test func `a finished group of one step from an older core opens to its step, with the icon of mixed work`() {
        let store = store(rows: [.item(id: "u1"), .group(id: "group:t1", steps: ["t1"], live: false, summary: "Ran a command")], items: [user("u1"), tool("t1", "command", "Ran make")])
        #expect(store.session(for: "t").lines.last?.content == .group(label: "Ran a command", kind: "other", running: false, thought: nil, open: false))
        store.setOpen(true, id: "group:t1", tabId: "t")
        #expect(store.session(for: "t").lines.map(\.id) == ["u1", "group:t1", "t1"])
    }

    @Test(arguments: [
        ("", nil),
        (#","interrupted":false"#, nil),
        (#","interrupted":true"#, "Stopped"),
        (#","interrupted":true,"interruptedReason":"steered""#, "Cut short by your message"),
        (#","interrupted":true,"interruptedReason":"stopped""#, "Stopped"),
        (#","interrupted":true,"interruptedReason":"failed""#, "Cut short by an error"),
        (#","interrupted":true,"interruptedReason":"someday""#, "Stopped"),
    ] as [(String, String?)])
    func `a reply that was cut says why`(fields: String, words: String?) throws {
        let json = #"{"type":"session.event","tabId":"t","event":{"kind":"item","item":{"type":"text","id":"a","text":"Half","done":true\#(fields)}}}"#
        guard case .sessionEvent(_, .item(.text(_, _, _, _, let cut))) = try decode(json) else { Issue.record("Expected a reply"); return }
        #expect(cut?.words == words)
    }

    @Test func `lines above the newest finished compaction are summarized`() {
        let items = [user("u0"), tool("t0", "read", "Read"), text("a0"), .compaction(id: "c1", status: "done", preTokens: nil, postTokens: nil, error: nil), user("u1"), tool("t1", "read", "Read"), text("a1")]
        let rows: [ThreadRow] = [
            .item(id: "u0"), .fold(id: "fold:u0", rows: [.item(id: "t0")], durationMs: nil, stopped: false), .item(id: "a0"), .item(id: "c1"),
            .item(id: "u1"), .fold(id: "fold:u1", rows: [.item(id: "t1")], durationMs: nil, stopped: true), .item(id: "a1"),
        ]
        let lines = store(rows: rows, items: items).session(for: "t").lines
        #expect(lines.map(\.summarized) == [true, true, true, false, false, false, false])
        #expect(lines[5].content == .fold(label: "You stopped this response", open: false))
    }

    @Test(arguments: [(44_600.0, "45 s"), (120_000, "2 min"), (125_000, "2 min 5 s"), (0, "0 s"), (3_599_400, "59 min 59 s"), (3_599_600, "1 h"), (7_477_000, "2 h 4 min")])
    func `durations read as the Mac app writes them`(ms: Double, expected: String) {
        #expect(ThreadLine.duration(ms: ms) == expected)
    }

    @Test func `fold and working labels follow the Mac app`() {
        #expect(ThreadLine.foldLabel(durationMs: 9_000, stopped: true) == "You stopped after 9 s")
        #expect(ThreadLine.foldLabel(durationMs: nil, stopped: false) == "Worked")
        let now = Date(timeIntervalSince1970: 100)
        #expect(ThreadLine.workingLabel(since: 100_000 - 64_900, stopping: false, now: now) == "Working for 1 min 4 s")
        #expect(ThreadLine.workingLabel(since: nil, stopping: false, now: now) == "Working…")
        #expect(ThreadLine.workingLabel(since: 0, stopping: true, now: now) == "Stopping")
    }
}
