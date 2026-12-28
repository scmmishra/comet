import Foundation
import Testing
@testable import CometKit

@MainActor
struct SubagentTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let tab = TabInfo(id: "t1", title: "One", project: "/repo/desk", agent: .claude)

    private func event(_ json: String) throws -> ThreadEvent {
        try JSONDecoder().decode(ThreadEvent.self, from: Data(json.utf8))
    }

    private func store(features: [String] = ["background-wake"]) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad]))
        store.handleIncoming(.tabs(tabs: [tab], active: "t1"))
        store.handleIncoming(.agents([AgentInfo(id: .claude, name: "Claude Code", state: "ready", models: [], features: features)]))
        store.sentForTesting = []
        return store
    }

    private func apply(_ store: CometStore, _ json: String) throws {
        store.handleIncoming(.sessionEvent(tabId: "t1", event: try event(json)))
    }

    private let running = """
    {"kind": "subagent", "subagent": {"id": "s1", "description": "Review the fix", "type": "general-purpose", "agent": "claude", "model": "Opus 5.5",
     "status": "running", "background": true, "startedAt": 1000, "toolUses": 1, "prompt": "Review it.",
     "items": [{"type": "tool", "id": "i1", "name": "Read", "summary": "a.swift", "kind": "read", "label": "Read a.swift"}]}}
    """

    @Test func `the events decode, and a status the phone does not know reads as stopped`() throws {
        guard case .subagent(let subagent) = try event(running) else { Issue.record("not a subagent"); return }
        #expect(subagent.state == .running)
        #expect(subagent.items?.map(\.id) == ["i1"])

        let meta = try event(#"{"kind": "subagent.meta", "subagent": {"id": "s1", "description": "Review", "status": "paused", "background": false, "startedAt": 1000, "toolUses": 0}}"#)
        guard case .subagentMeta(let next) = meta else { Issue.record("not a meta"); return }
        #expect(next.state == .stopped)
        #expect(next.items == nil)

        #expect(try event(#"{"kind": "subagent.items", "id": "s1", "items": [{"type": "text", "id": "i2", "text": "Hi"}], "toolUses": 3}"#)
            == .subagentItems(id: "s1", items: [.text(id: "i2", text: "Hi", done: false, at: nil, interrupted: nil)], toolUses: 3))
        #expect(try event(#"{"kind": "subagent.items.remove", "id": "s1", "ids": ["i1"]}"#) == .subagentItemsRemove(id: "s1", ids: ["i1"]))
        #expect(try event(#"{"kind": "background", "tasks": [{"id": "b1", "label": "mise run dev", "startedAt": 5}]}"#)
            == .background([BackgroundCommand(id: "b1", label: "mise run dev", startedAt: 5)]))

        #expect(try event(#"{"kind": "subagents.drop", "ids": ["s1"]}"#) == .subagentsDrop(ids: ["s1"]))
        let task = #"{"id": "s1", "parentId": "s0", "description": "Review", "agent": "newcomer", "effort": "low", "role": "review", "dir": "/w", "branch": "b", "asks": "Bash", "status": "running", "background": true, "startedAt": 1, "toolUses": 0}"#
        #expect(try event(#"{"kind": "subagents.earlier", "subagents": [\#(task)]}"#) == .subagentsEarlier([
            Subagent(id: "s1", parentId: "s0", description: "Review", agent: "newcomer", effort: "low", role: "review", dir: "/w", branch: "b", status: "running", asks: "Bash", startedAt: 1),
        ]))
    }

    @Test func `the events apply as the Mac app applies them`() throws {
        let store = store()
        try apply(store, running)
        try apply(store, #"{"kind": "subagent.items", "id": "s1", "items": [{"type": "text", "id": "i2", "text": "Hi"}], "toolUses": 2}"#)
        try apply(store, #"{"kind": "subagent.items", "id": "missing", "items": [{"type": "text", "id": "x", "text": "Hi"}]}"#)
        try apply(store, #"{"kind": "subagent.meta", "subagent": {"id": "s1", "description": "Review", "status": "completed", "background": true, "startedAt": 1000, "endedAt": 66000, "summary": "Done.", "toolUses": 2}}"#)
        try apply(store, #"{"kind": "subagent.items.remove", "id": "s1", "ids": ["i1"]}"#)
        try apply(store, #"{"kind": "subagent.meta", "subagent": {"id": "s0", "description": "Earlier", "status": "running", "background": false, "startedAt": 500, "toolUses": 0}}"#)

        let session = store.session(for: "t1")
        let s1 = try #require(session.subagent("s1"))
        #expect(s1.items?.map(\.id) == ["i2"], "a meta keeps the items")
        #expect((s1.state, s1.summary, s1.toolUses) == (.done, "Done.", 2))
        #expect(session.subagentsByStart.map(\.id) == ["s0", "s1"])
        #expect(s1.elapsed(now: .now) == "1 min 5 s")
        #expect(s1.agent == nil, "a meta replaces every field but the items")
    }

    @Test func `the title counts running subagents and background commands, and the headings follow the Mac`() throws {
        let store = store()
        #expect(store.session(for: "t1").runningWork == 0)
        try apply(store, running)
        try apply(store, #"{"kind": "subagent", "subagent": {"id": "s2", "description": "Old", "status": "failed", "background": false, "startedAt": 1, "toolUses": 0, "items": []}}"#)
        try apply(store, #"{"kind": "background", "tasks": [{"id": "b1", "label": "mise run dev", "startedAt": 5}]}"#)
        var session = store.session(for: "t1")
        #expect(session.runningWork == 2)
        #expect(session.subagents.heading == "Subagents · 1 running")
        #expect(session.backgroundHeading == "Background · 1 running")

        try apply(store, #"{"kind": "subagent.meta", "subagent": {"id": "s1", "description": "Review", "status": "completed", "background": true, "startedAt": 1000, "toolUses": 0}}"#)
        try apply(store, #"{"kind": "background", "tasks": []}"#)
        session = store.session(for: "t1")
        #expect(session.runningWork == 0)
        #expect(session.subagents.heading == "Subagents")
    }

    @Test func `only the core says which subagents leave the list`() throws {
        let store = store()
        try apply(store, #"{"kind": "subagent", "subagent": \#(task("s1"))}"#)
        try apply(store, #"{"kind": "subagent", "subagent": \#(task("s2"))}"#)
        try apply(store, #"{"kind": "status", "busy": true}"#)
        #expect(store.session(for: "t1").subagents.map(\.id) == ["s1", "s2"])
        try apply(store, #"{"kind": "subagents.drop", "ids": ["s1"]}"#)
        #expect(store.session(for: "t1").subagents.map(\.id) == ["s2"])
    }

    private func task(_ id: String, items: Bool = true) -> String {
        #"{"id": "\#(id)", "description": "Review", "agent": "codex", "status": "completed", "startedAt": 1, "endedAt": 2, "toolUses": 0\#(items ? #", "items": []"# : "")}"#
    }

    private func loads(_ store: CometStore) throws -> [[String: String]] {
        try #require(store.sentForTesting).map { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] ?? [:] }
            .filter { $0["type"] as? String == "subagent.load" }.map { $0.compactMapValues { $0 as? String } }
    }

    private func answer(_ store: CometStore, _ json: String) throws {
        store.handleIncoming(try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8)))
    }

    @Test func `an earlier task loads once, and again after it went on`() throws {
        let store = store()
        let record = { try apply(store, #"{"kind": "subagents.earlier", "subagents": [\#(task("e", items: false))]}"#) }
        let session = { store.session(for: "t1") }
        try record()
        #expect(session().subagent("e")?.items == nil && session().needsLoad(subagent: "e"))
        store.loadSubagent(tabId: "t1", id: "e")
        store.loadSubagent(tabId: "t1", id: "e")
        let load = try #require(loads(store).first)
        #expect(try loads(store).count == 1 && load["tabId"] == "t1" && load["id"] == "e")

        try answer(store, #"{"type": "subagent.loaded", "tabId": "t1", "subagent": \#(task("e")), "reqId": "stale"}"#)
        #expect(session().subagent("e")?.items == nil)
        try answer(store, #"{"type": "subagent.loaded", "tabId": "t1", "subagent": \#(task("e")), "reqId": "\#(load["reqId"]!)"}"#)
        try record()
        #expect(session().subagent("e")?.items == [], "the next record keeps what was loaded")

        try apply(store, #"{"kind": "subagent", "subagent": \#(task("e"))}"#)
        try apply(store, #"{"kind": "subagents.earlier", "subagents": []}"#)
        #expect(!session().needsLoad(subagent: "e"), "one in this turn's list has its steps")
        try apply(store, #"{"kind": "subagents.drop", "ids": ["e"]}"#)
        try record()
        #expect(session().needsLoad(subagent: "e"))
    }

    @Test(arguments: [true, false])
    func `a history resets the record and keeps what an earlier task loaded`(answeredFirst: Bool) throws {
        let store = store()
        let session = { store.session(for: "t1") }
        let record = { try apply(store, #"{"kind": "subagents.earlier", "subagents": [\#(task("e", items: false))]}"#) }
        try record()
        store.loadSubagent(tabId: "t1", id: "e")
        let reqId = try #require(loads(store).first?["reqId"])
        let loaded = { try answer(store, #"{"type": "subagent.loaded", "tabId": "t1", "subagent": \#(task("e")), "reqId": "\#(reqId)"}"#) }
        if answeredFirst { try loaded() }
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [], context: nil, rows: nil))
        #expect(session().earlierSubagents.isEmpty && session().subagent("e") == nil)
        if !answeredFirst { try loaded() }
        try record()
        #expect(session().subagent("e")?.items == [])
        store.loadSubagent(tabId: "t1", id: "e")
        #expect(try loads(store).count == 1)
    }

    @Test func `a load that fails says why and can be asked for again, and a new connection asks afresh`() throws {
        let store = store()
        let record = { try apply(store, #"{"kind": "subagents.earlier", "subagents": [\#(task("e", items: false))]}"#) }
        try record()
        store.loadSubagent(tabId: "t1", id: "e")
        try answer(store, #"{"type": "error", "message": "Not found.", "reqId": "\#(loads(store)[0]["reqId"]!)"}"#)
        #expect(store.session(for: "t1").subagentLoads["e"]?.error == "Not found.")
        #expect(store.notice == nil && !store.session(for: "t1").needsLoad(subagent: "e"))
        store.loadSubagent(tabId: "t1", id: "e")
        #expect(try loads(store).count == 2)

        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad]))
        #expect(store.session(for: "t1").earlierSubagents.isEmpty)
        try record()
        #expect(store.session(for: "t1").needsLoad(subagent: "e"))
    }

    // The core sends each subagent it still holds, whole, and the background commands only while some run.
    @Test func `a reconnect forgets subagents and background commands until the core sends them again`() throws {
        let store = store()
        store.openTab("t1")
        try apply(store, running)
        try apply(store, #"{"kind": "background", "tasks": [{"id": "b1", "label": "mise run dev", "startedAt": 5}]}"#)

        store.handleConnectionEvent(.reconnecting(reason: "The network connection was lost."))
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad]))
        #expect(store.session(for: "t1").subagents.isEmpty, "the thread on screen forgets them too")
        #expect(store.session(for: "t1").background.isEmpty)

        try apply(store, running.replacingOccurrences(of: #""status": "running""#, with: #""status": "completed""#))
        #expect(store.session(for: "t1").subagent("s1")?.state == .done)
        #expect(store.session(for: "t1").runningWork == 0)
    }

    @Test(arguments: [(nil, nil), (nil, "B"), ("A", "A"), ("A", "B"), ("A", nil)] as [(before: String?, after: String?)])
    func `a history drops the thread's work, and the core's catch-up brings it back`(before: String?, after: String?) throws {
        let store = store()
        let bind = { (session: String?) in
            store.handleIncoming(.threadSession(tabId: "t1", sessionId: session, agent: session == nil ? nil : .claude))
        }
        let work = {
            try apply(store, #"{"kind": "status", "busy": true, "canStop": true}"#)
            try apply(store, running)
            try apply(store, #"{"kind": "background", "tasks": [{"id": "b1", "label": "mise run dev", "startedAt": 5}]}"#)
            try apply(store, #"{"kind": "stopping", "since": 5, "unresponsive": false}"#)
        }
        if before != nil { bind(before) }
        try work()
        if after != nil || before != nil { bind(after) }
        #expect(store.session(for: "t1").runningWork == 2, "the session alone drops nothing")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [], context: nil, rows: nil))
        var session = store.session(for: "t1")
        #expect(session.subagents.isEmpty && session.background.isEmpty)
        #expect(!session.busy && !session.stopping && !session.canStop)

        try work()
        session = store.session(for: "t1")
        #expect(session.subagents.map(\.id) == ["s1"])
        #expect(session.runningWork == 2 && session.busy && session.stopping && session.canStop)
    }

    @Test func `what the core says can be stopped outweighs the subagents, and a history forgets it`() throws {
        let store = store()
        try apply(store, #"{"kind": "status", "busy": false, "canStop": true}"#)
        var session = store.session(for: "t1")
        #expect(session.canStop, "with no subagent the phone knows")
        #expect(!session.busy && !session.unread)

        let task = #"{"kind": "subagent", "subagent": {"id": "s1", "description": "Review", "agent": "codex", "status": "running", "startedAt": 1, "toolUses": 0, "items": []}}"#
        try apply(store, task)
        try apply(store, #"{"kind": "status", "busy": false, "canStop": false}"#)
        #expect(!store.session(for: "t1").canStop)
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [], context: nil, rows: nil))
        try apply(store, task)
        #expect(store.session(for: "t1").canStop, "an older core leaves it to the subagents")

        try apply(store, task.replacingOccurrences(of: "codex", with: "newcomer"))
        try apply(store, #"{"kind": "status", "busy": false, "canStop": true}"#)
        session = store.session(for: "t1")
        #expect(session.canStop, "also for an agent the phone does not know")
        #expect(!session.unread)
    }

    @Test func `a background command can be stopped unless the core says it cannot`() throws {
        let store = store()
        try apply(store, #"{"kind": "background", "tasks": [{"id": "b1", "label": "npm run dev", "startedAt": 1}, {"id": "b2", "label": "vite", "startedAt": 1, "canStop": false}]}"#)
        #expect(store.session(for: "t1").background.map(\.canStop) == [true, false])
    }

    @Test func `stopping a background command sends its id with the tab`() throws {
        let store = store()
        store.stopBackgroundCommand(tabId: "t1", id: "b1")
        let sent = try #require(store.sentForTesting?.first.flatMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
        #expect(sent["type"] as? String == "tasks.stop")
        #expect(sent["tabId"] as? String == "t1")
        #expect(sent["ids"] as? [String] == ["b1"])
    }

    @Test(arguments: [
        (busy: false, agent: "codex", status: "running", stops: true),
        (busy: false, agent: nil, status: "running", stops: false),
        (busy: false, agent: "codex", status: "completed", stops: false),
        (busy: true, agent: nil, status: "completed", stops: true),
    ] as [(busy: Bool, agent: String?, status: String, stops: Bool)])
    func `a thread can be stopped while its turn or a delegated task runs`(busy: Bool, agent: String?, status: String, stops: Bool) throws {
        let store = store()
        try apply(store, #"{"kind": "status", "busy": \#(busy)}"#)
        let named = agent.map { #""agent": "\#($0)", "# } ?? ""
        try apply(store, #"{"kind": "subagent", "subagent": {"id": "s1", "description": "Review", \#(named)"status": "\#(status)", "startedAt": 1, "toolUses": 0, "items": []}}"#)
        #expect(store.session(for: "t1").canStop == stops)
        #expect(store.session(for: "t1").busy == busy, "a task alone does not make the thread work")
        #expect((store.followUpChoice(tabId: "t1") != nil) == busy, "with no turn running, a message starts one")
    }

    @Test func `the note promises a wake only from an idle agent that has background wake`() throws {
        let store = store()
        #expect(store.backgroundNote(tab: tab) == "Claude Code picks up again when one finishes.")
        try apply(store, #"{"kind": "status", "busy": true}"#)
        #expect(store.backgroundNote(tab: tab) == nil)
        #expect(self.store(features: ["stop-subagents"]).backgroundNote(tab: tab) == nil)
    }

    private func list(_ parents: KeyValuePairs<String, String?>) -> [Subagent] {
        parents.map { Subagent(id: $0.key, parentId: $0.value, description: "", status: "completed", startedAt: 0) }
    }

    private func outline(_ nodes: [SubagentNode]) -> [String] {
        nodes.flatMap { ["\($0.level) \($0.id)"] + outline($0.children) }
    }

    @Test func `a subagent follows its parent, and the deepest stay at the third level`() {
        let list = list(["b1": "b", "a": nil, "b": nil, "c": "b1", "d": "c", "e": "d", "f": "e", "a1": "a", "a2": "a"])
        #expect(outline(list.tree()) == ["0 a", "1 a1", "1 a2", "0 b", "1 b1", "2 c", "3 d", "3 e", "3 f"])
        #expect(outline(list.tree(under: "b1")) == ["0 c", "1 d", "2 e", "3 f"])
        #expect(list.tree(under: "f").isEmpty)
        #expect(list.tree(under: "b").all.map(\.id) == ["b1", "c", "d", "e", "f"])
    }

    @Test func `a subagent whose parent is not in the list is a root`() {
        #expect(outline(list(["a": "gone", "a1": "a"]).tree()) == ["0 a", "1 a1"])
    }

    @Test func `the heading counts who needs the user apart from who runs`() {
        func told(asking: Int, running: Int) -> [Subagent] {
            (0..<asking + running).map { Subagent(id: "\($0)", description: "", status: "running", asks: $0 < asking ? "Which one?" : nil, startedAt: 0) } + list(["done": nil])
        }
        #expect(told(asking: 0, running: 0).heading == "Subagents")
        #expect(told(asking: 1, running: 4).heading == "Subagents · 1 needs you · 4 running")
        #expect(told(asking: 2, running: 0).heading == "Subagents · 2 need you")
        #expect(told(asking: 0, running: 1_200).heading == "Subagents · \(1_200.formatted()) running")
    }

    @Test(arguments: [
        ("running", nil, nil, "Running · 4 s"), ("running", "Bash", nil, "Needs you · 4 s"), ("completed", nil, 3_000, "Done · 2 s"),
        ("failed", nil, 3_000, "Failed · 2 s"), ("stopped", nil, nil, "Stopped"),
    ] as [(String, String?, Double?, String)])
    func `a status has its word, and a time only when it is known`(status: String, asks: String?, endedAt: Double?, line: String) {
        #expect(Subagent(id: "s", description: "", status: status, asks: asks, startedAt: 1_000, endedAt: endedAt).statusLine(now: Date(timeIntervalSince1970: 5)) == line)
    }

    @Test func `a task names its agent, model and effort, and an agent's own subagent its kind`() {
        let store = store()
        #expect(store.runsOn(Subagent(id: "s", description: "", agent: "codex", model: "GPT-6-Sol", effort: "xhigh", status: "running", startedAt: 0), in: tab) == "Codex · GPT-6-Sol · Extra high")
        #expect(store.runsOn(Subagent(id: "s", description: "", type: "Explore", status: "running", startedAt: 0), in: tab) == "Claude Code · Explore")
        let newcomer = Subagent(id: "s", description: "", agent: "newcomer", status: "running", startedAt: 0)
        #expect(store.runsOn(newcomer, in: tab) == "newcomer" && newcomer.mark(in: tab) == nil)
    }

    @Test func `the steps end with what the subagent asks or does, or how it ended if no step says so`() {
        func ending(_ status: String, asks: String? = nil, items: [ThreadItem] = []) -> String? {
            Subagent(id: "s", description: "", status: status, asks: asks, startedAt: 0, summary: "Reading", items: items).ending
        }
        let text = ThreadItem.text(id: "x", text: "Hi", done: true, at: nil, interrupted: nil)
        #expect(ending("running", asks: "Which one?", items: [text]) == "Asks: Which one?")
        #expect(ending("running", items: [text]) == "Reading")
        #expect(ending("completed") == "Reading")
        #expect(ending("completed", items: [text]) == nil)
        #expect(ending("failed", items: [.error(id: "e", message: "529")]) == nil)
    }

    @Test func `the steps are what the subagent did and said, and every message it got after its task`() {
        let subagent = Subagent(id: "s", description: "a\n  b", status: "running", startedAt: 0, items: [
            .tool(id: "t", name: "Read", summary: "", file: nil, edits: nil, result: nil, kind: "read", label: "Read"),
            .notice(id: "n", text: "Hi", warning: false, stopsTurn: nil),
            .thinking(id: "th", text: nil, kind: "thought", label: "Thinking"),
            .text(id: "x", text: "Hi", done: true, at: nil, interrupted: nil),
            .error(id: "e", message: "529"),
            .user(id: "u", text: "Go on", images: [], at: nil, steered: nil, waiting: nil, clientId: nil),
            .taskReport(id: "r", text: "Comet: The Codex subagent “Look” finished."),
            .selfStarted(id: "w", text: "A command ended", at: nil),
        ])
        #expect(subagent.steps.map(\.id) == ["t", "th", "x", "e", "u", "r", "w"])
        #expect(subagent.description.oneLine == "a b")
    }

    @Test func `subagent stop is offered for delegated tasks or stop-subagents agents and sends tasks.stop`() throws {
        let withFeature = store(features: ["stop-subagents"])
        let delegated = Subagent(id: "d1", description: "Delegated", agent: "codex", status: "running", startedAt: 1)
        let own = Subagent(id: "o1", description: "Own", status: "running", startedAt: 2)
        let done = Subagent(id: "x1", description: "Done", agent: "codex", status: "completed", startedAt: 3)

        #expect(withFeature.canStopSubagent(delegated, in: tab))
        #expect(withFeature.canStopSubagent(own, in: tab))
        #expect(!withFeature.canStopSubagent(done, in: tab))

        let withoutFeature = store(features: [])
        #expect(withoutFeature.canStopSubagent(delegated, in: tab))
        #expect(!withoutFeature.canStopSubagent(own, in: tab))

        withFeature.stopSubagent(tabId: "t1", id: "o1")
        let sent = try #require(withFeature.sentForTesting?.first.flatMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] })
        #expect(sent["type"] as? String == "tasks.stop")
        #expect(sent["tabId"] as? String == "t1")
        #expect(sent["ids"] as? [String] == ["o1"])
    }
}
