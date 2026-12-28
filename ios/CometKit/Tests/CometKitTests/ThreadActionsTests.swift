import Foundation
import Testing
@testable import CometKit

@MainActor
struct ThreadActionsTests {
    private let desk = "/Users/me/code/desk"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private static let all = ["steer", "rewind", "restore-files", "fork", "rename", "delete"]

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private func store(features: [String] = all, session: Bool = true, core: Set<String> = [CometProtocol.threadLoad, CometProtocol.threadPages, CometProtocol.deleteRetitles]) throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: core))
        store.handleIncoming(.tabs(tabs: [
            TabInfo(id: "t1", title: "Fix the login form", project: desk, agent: .codex),
            TabInfo(id: "t2", title: "Add tests", project: desk, agent: .codex),
        ], active: "t1"))
        store.handleIncoming(.agents([AgentInfo(id: .codex, name: "Codex", state: "ready", models: [], features: features)]))
        if session { store.handleIncoming(.threadSession(tabId: "t1", sessionId: "s1", agent: nil)) }
        store.sentForTesting = []
        return store
    }

    private func tab(_ store: CometStore, _ id: String = "t1") throws -> TabInfo {
        try #require(store.tabs.first { $0.id == id })
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
    }

    private func user(_ id: String, _ text: String = "Hi", images: [ImageAttachment] = []) -> ThreadItem {
        .user(id: id, text: text, images: images, at: nil, steered: nil, waiting: nil)
    }

    private func result(_ id: String) -> ThreadItem { .result(id: id, durationMs: 1, isError: false, stopped: nil) }

    private func history(_ store: CometStore, _ items: [ThreadItem], older: String? = nil, forkedFrom: ForkSource? = nil) {
        store.handleIncoming(.sessionHistory(tabId: "t1", items: items, context: nil, rows: nil, older: older, forkedFrom: forkedFrom))
    }

    @Test func `the menu offers what the agent can do, once the thread has a session`() throws {
        #expect(try store(session: false).threadActions(for: tab(store(session: false))) == nil)
        let store = try store(features: ["rename", "delete"])
        #expect(store.threadActions(for: try tab(store)) == ThreadActions(sessionId: "s1", rename: true, fork: false, delete: true))
        history(store, [user("u1")])
        #expect(store.messageActions(tabId: "t1", messageId: "u1") == nil, "the agent neither forks nor rewinds")
    }

    @Test func `a message from before the last handoff offers nothing, and a rewind waits for the work to stop`() throws {
        let store = try store()
        history(store, [user("u1"), result("r1"), .handoff(id: "h", fromAgent: .claude, fromModel: nil, toAgent: .codex, toModel: nil), user("u2")])
        #expect(store.messageActions(tabId: "t1", messageId: "u1") == nil)
        #expect(store.messageActions(tabId: "t1", messageId: "u2") == MessageActions(fork: true, rewind: .ready))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: false, canStop: true)))
        #expect(store.messageActions(tabId: "t1", messageId: "u2") == MessageActions(fork: true, rewind: .afterStop))
    }

    @Test func `a rename sends the trimmed name, and an empty one sends nothing`() throws {
        let store = try store()
        store.renameThread(tabId: "t1", title: "  ")
        #expect(try sent(store).isEmpty)
        store.renameThread(tabId: "t1", title: " Login fix ")
        let message = try #require(try sent(store).first)
        #expect(message as? [String: String] == ["type": "thread.rename", "tabId": "t1", "title": "Login fix"])
        #expect(try tab(store).title == "Fix the login form", "the core may refuse, and says the new title")
    }

    @Test func `with no connection an action says so and does nothing`() throws {
        let store = try store()
        history(store, [user("u1")])
        store.connectionState = .disconnected(mac, reason: "Gone")
        store.deleteThread(tabId: "t1", sessionId: "s1")
        #expect(try sent(store).isEmpty)
        #expect(store.notice?.message == CometStore.unreachable)
    }

    @Test func `a fork opens right after its source on the agent's defaults, and shows itself`() throws {
        let store = try store()
        store.forkThread(tabId: "t1")
        store.forkThread(tabId: "t1", from: "u1")
        #expect(try sent(store).map { $0["messageId"] as? String } == [nil, "u1"])
        #expect(try sent(store).allSatisfy { $0["type"] as? String == "thread.fork" })

        store.sentForTesting = []
        store.handleIncoming(try decode(#"{"type": "thread.forked", "tabId": "t1", "agent": "codex", "threadId": "s2", "title": "Fix the login form (fork)"}"#))
        #expect(store.tabs.map(\.title) == ["Fix the login form", "Fix the login form (fork)", "Add tests"])
        let fork = store.tabs[1]
        #expect(fork.project == desk)
        #expect(store.lastOpened?.tabId == fork.id)
        let messages = try sent(store)
        #expect(messages.map { $0["type"] as? String } == ["tabs.save", "thread.resume", "thread.load"])
        #expect(messages[0]["active"] as? String == "t1", "the Mac's front tab stays")
        #expect(messages[1]["threadId"] as? String == "s2")

        store.handleIncoming(try decode(#"{"type": "thread.forked", "tabId": "t1", "agent": "codex", "threadId": "s3", "title": "Elsewhere", "project": "/Users/me/code/api"}"#))
        #expect(store.tabs[1].project == "/Users/me/code/api")
        store.handleIncoming(try decode(#"{"type": "thread.forked", "tabId": "gone", "agent": "codex", "threadId": "s4", "title": "Late"}"#))
        #expect(store.tabs.count == 4, "its source closed before the core answered")
    }

    @Test func `a fork finds its source in the project's threads, and asks for them only while it does not know it`() throws {
        let store = try store()
        history(store, [user("u1")], forkedFrom: ForkSource(id: "s0", agent: nil))
        #expect(store.session(for: "t1").forkedFrom?.id == "s0")
        #expect(store.forkSource(of: try tab(store)) == nil)
        store.loadForkSource(of: try tab(store))
        store.loadForkSource(of: try tab(store))
        #expect(try sent(store).map { $0["part"] as? String } == ["threads"], "one request is enough")
        let source = ThreadSummary(id: "s0", agent: .codex, title: "Fix it", updatedAt: 1, project: desk)
        store.handleIncoming(.projectThreads(project: desk, threads: [ThreadSummary(id: "s0", agent: .claude, title: "Another agent's", updatedAt: 1, project: desk), source]))
        #expect(store.forkSource(of: try tab(store)) == source)
        store.sentForTesting = []
        store.loadForkSource(of: try tab(store))
        #expect(try sent(store).isEmpty)
        store.openForkSource(of: try tab(store))
        #expect(store.lastOpened.map(\.tabId) == store.tabs.last?.id, "the source opens, and the app goes to it")
        #expect(store.tabs.last?.title == "Fix it")
        store.openForkSource(of: try tab(store))
        #expect(store.tabs.count == 3, "it is open now")
        history(store, [])
        #expect(store.session(for: "t1").forkedFrom == nil, "a thread that started over has no source")
    }

    @Test func `a fork of a subagent on another agent finds the thread on that agent, and a list without it is not asked for again`() throws {
        let store = try store()
        store.handleIncoming(try decode(#"{"type": "session.history", "tabId": "t1", "items": [], "forkedFrom": "s0", "forkedFromAgent": "claude"}"#))
        let source = ThreadSummary(id: "s0", agent: .claude, title: "Fix it", updatedAt: 1, project: desk)
        store.handleIncoming(.projectThreads(project: desk, threads: [ThreadSummary(id: "s0", agent: .codex, title: "Another agent's", updatedAt: 1, project: desk), source]))
        #expect(store.forkSource(of: try tab(store)) == source)
        store.handleIncoming(.projectThreads(project: desk, threads: []))
        store.sentForTesting = []
        store.loadForkSource(of: try tab(store))
        #expect(try sent(store).isEmpty)
        store.handleIncoming(try decode(#"{"type": "session.history", "tabId": "t1", "items": [], "forkedFrom": "s0", "forkedFromAgent": "newer"}"#))
        #expect(store.session(for: "t1").forkedFrom != nil, "an agent the app does not know does not lose the thread")
    }

    @Test func `the history says which thread a fork came from`() throws {
        guard case .sessionHistory(_, _, _, _, _, let forkedFrom) = try decode(#"{"type": "session.history", "tabId": "t1", "items": [], "forkedFrom": "s0"}"#) else { Issue.record("not a history"); return }
        #expect(forkedFrom == ForkSource(id: "s0", agent: nil), "an older core does not name its agent")
    }

    @Test func `a rewound message goes back into the draft after what was typed meanwhile, and only once the core rewound to it`() throws {
        let store = try store()
        let image = ImageAttachment(mediaType: "image/png", data: "iVBORw==")
        history(store, [user("u1", "First"), result("r1"), user("u2", "Second", images: [image])])
        store.rewindThread(tabId: "t1", to: "u1", restoreFiles: false)
        store.rewindThread(tabId: "t1", to: "u2", restoreFiles: true)
        let messages = try sent(store)
        #expect(messages.map { $0["type"] as? String } == ["thread.rewind", "thread.rewind"])
        #expect(messages.map { $0["messageId"] as? String } == ["u1", "u2"])
        #expect(messages.map { $0["restoreFiles"] as? Bool } == [false, true])
        #expect(store.drafts["t1"] == nil, "the core may refuse")

        store.drafts["t1"] = ComposerDraft(text: "typed meanwhile")
        store.handleIncoming(try decode(#"{"type": "thread.rewound", "tabId": "t2", "messageId": "u2"}"#))
        #expect(store.drafts["t2"] == nil)
        store.handleIncoming(try decode(#"{"type": "thread.rewound", "tabId": "t1", "messageId": "u2"}"#))
        #expect(store.drafts["t1"]?.text == "typed meanwhile\n\nSecond")
        #expect(store.drafts["t1"]?.images.map(\.attachment) == [image])
        store.handleIncoming(try decode(#"{"type": "thread.rewound", "tabId": "t1", "messageId": "u1"}"#))
        #expect(store.drafts["t1"]?.text == "typed meanwhile\n\nSecond", "a refused one never comes back")
    }

    @Test(arguments: [
        ("u3", ["u1", "r1", "u2", "r2"], nil, "Third", "the end of the thread is gone"),
        ("u3", ["u2", "r2"], "u2", "Third", "a page is enough to see that"),
        ("u1", [], nil, "First", "a rewind to the first message leaves an empty thread"),
        ("u3", ["u1", "r1", "u2", "r2", "u3"], nil, nil, "the core never rewound"),
        ("u1", ["u3", "r3"], "u3", nil, "the message may be in an older page"),
        ("u3", [], nil, nil, "the thread was cleared, not rewound"),
        ("u3", ["x1"], nil, nil, "the tab shows another thread"),
    ] as [(String, [String], String?, String?, Comment)])
    func `a rewind whose answer was lost with the connection is settled by the next history`(to id: String, left: [String], older: String?, draft: String?, why: Comment) throws {
        let store = try store()
        let texts = ["u1": "First", "u2": "Second", "u3": "Third"]
        func items(_ ids: [String]) -> [ThreadItem] { ids.map { id in id.hasPrefix("r") ? result(id) : user(id, texts[id] ?? "Else") } }
        history(store, items(["u1", "r1", "u2", "r2", "u3", "r3"]))
        if id == "u1" { store.rewindThread(tabId: "t1", to: "u2", restoreFiles: true) }
        store.rewindThread(tabId: "t1", to: id, restoreFiles: false)
        store.handleConnectionEvent(.reconnecting(reason: "Gone"))
        #expect(store.drafts["t1"] == nil)
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad, CometProtocol.threadPages]))
        #expect(store.drafts["t1"] == nil)
        history(store, items(left), older: older)
        #expect(store.drafts["t1"]?.text == draft, why)
        history(store, [])
        #expect(store.drafts["t1"]?.text == draft, "it is settled once")
    }

    @Test func `a page asked for before a rewind does not bring back what the rewind took`() throws {
        let store = try store()
        store.openTab("t1")
        history(store, [user("u3"), user("u4")], older: "u3")
        #expect(try sent(store).last?["before"] as? String == "u3")
        history(store, [user("u1")])
        store.handleIncoming(.sessionOlder(tabId: "t1", before: "u3", older: nil, items: [user("u1"), user("u2")]))
        #expect(store.session(for: "t1").items.map(\.id) == ["u1"])
    }

    @Test func `the rewind question offers the files where the agent or Git can restore them`() throws {
        let space = Space(name: "desk", root: desk, branch: "main", upstream: nil, changes: nil, pr: nil)
        var store = try store()
        #expect(store.rewindQuestion(tabId: "t1", messageId: "u1")?.restore == nil, "the project is no Git repo")
        store.spaces[desk] = space
        var question = try #require(store.rewindQuestion(tabId: "t1", messageId: "u1"))
        #expect(question.restore == .init(label: "Restore files to before this message", detail: "Reverts uncommitted changes in this folder to its Git checkpoint."))
        #expect(question.explanation.hasPrefix("Codex forgets this message and everything after it."))

        store = try self.store(features: ["rewind", "restore-files", "native-restore-files"])
        question = try #require(store.rewindQuestion(tabId: "t1", messageId: "u1"))
        #expect(question.restore == .init(label: "Restore files Codex changed since", detail: "Changes from commands it ran stay."))

        store = try self.store(features: ["rewind"])
        store.spaces[desk] = space
        #expect(store.rewindQuestion(tabId: "t1", messageId: "u1")?.restore == nil)
    }

    private func work(on store: CometStore) throws {
        for event in [
            #"{"kind": "background", "tasks": [{"id": "b1", "label": "npm run dev", "startedAt": 1}]}"#,
            #"{"kind": "subagent", "subagent": {"id": "a1", "description": "Find every form", "status": "running", "startedAt": 1, "toolUses": 0, "items": []}}"#,
            #"{"kind": "subagent", "subagent": {"id": "delegated:1", "description": "Write tests", "agent": "codex", "status": "running", "startedAt": 2, "toolUses": 0, "items": []}}"#,
            #"{"kind": "subagent", "subagent": {"id": "a2", "description": "Read the docs", "status": "completed", "startedAt": 1, "toolUses": 0, "items": []}}"#,
        ] {
            store.handleIncoming(try decode(#"{"type": "session.event", "tabId": "t1", "event": \#(event)}"#))
        }
    }

    @Test func `the rewind question lists the commands and the agent's own subagents that stop too`() throws {
        let store = try store()
        history(store, [user("u1"), result("r1"), user("u2")])
        #expect(store.rewindQuestion(tabId: "t1", messageId: "u2")?.stops == [])
        try work(on: store)
        #expect(store.rewindQuestion(tabId: "t1", messageId: "u2")?.stops == ["npm run dev", "Find every form"])
    }

    @Test func `an agent that rewinds live stops nothing unless the message is in the first turn`() throws {
        let store = try store(features: ["rewind", "live-rewind"])
        let items = [user("u1"), user("s1"), result("r1"), user("u2")]
        history(store, items)
        try work(on: store)
        func stops(_ id: String) -> [String]? { store.rewindQuestion(tabId: "t1", messageId: id)?.stops }
        #expect(stops("u2") == [])
        #expect(stops("u1") == ["npm run dev", "Find every form"])
        #expect(stops("s1") == ["npm run dev", "Find every form"])
        history(store, items, older: "u1")
        try work(on: store)
        #expect(stops("u1") == [], "older turns are still on the Mac, so this is not the first turn")
    }

    @Test func `a deleted thread leaves its tab, which takes the name of its next message`() throws {
        let store = try store()
        history(store, [user("u1")])
        store.deleteThread(tabId: "t1", sessionId: "s1")
        #expect(try sent(store).first as? [String: String] == ["type": "thread.delete", "tabId": "t1", "sessionId": "s1"])
        #expect(try tab(store).title == "Fix the login form", "the core may refuse")
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [], context: nil, rows: nil))
        store.handleIncoming(.tabTitle(tabId: "t1", title: "New thread"))
        store.handleIncoming(.threadSession(tabId: "t1", sessionId: nil, agent: nil))
        #expect(store.tabs.count == 2)
        #expect(store.threadActions(for: try tab(store)) == nil)

        store.sentForTesting = []
        store.drafts["t1"] = ComposerDraft(text: "Fix the header\nand the footer")
        store.sendDraft(tabId: "t1")
        #expect(try tab(store).title == "Fix the header")
        #expect(try sent(store).map { $0["type"] as? String } == ["tabs.save", "session.send"])
        store.sentForTesting = []
        store.drafts["t1"] = ComposerDraft(text: "Now the sidebar")
        store.sendDraft(tabId: "t1")
        #expect(try tab(store).title == "Fix the header", "a named tab keeps its name")
        #expect(try sent(store).map { $0["type"] as? String } == ["session.send"])
    }

    @Test func `with an older core the phone names a deleted thread's tab anew itself`() throws {
        let store = try store(core: [CometProtocol.threadLoad])
        store.deleteThread(tabId: "t1", sessionId: "s1")
        #expect(try tab(store).title == "New thread")
        #expect(try sent(store).map { $0["type"] as? String } == ["thread.delete", "tabs.save"])
        store.connectionState = .disconnected(mac, reason: "Gone")
        store.deleteThread(tabId: "t2", sessionId: "s2")
        #expect(try tab(store, "t2").title == "Add tests", "nothing was deleted")
    }

    @Test func `demo data takes every action without a Mac`() throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode(thread: .conversation)
        let id = DemoThread.conversation.tabId
        let tab = { try #require(store.tabs.first { $0.id == id }) }
        #expect(store.threadActions(for: try tab())?.fork == true)
        store.renameThread(tabId: id, title: "Renamed")
        #expect(try tab().title == "Renamed")

        let count = store.tabs.count
        store.forkThread(tabId: id)
        let fork = try #require(store.lastOpened?.tabId)
        #expect(store.tabs.count == count + 1)
        #expect(store.tabs.first { $0.id == fork }?.title == "Renamed (fork)")
        #expect(store.session(for: fork).items == store.session(for: id).items)
        #expect(try store.forkSource(of: #require(store.tabs.first { $0.id == fork }))?.title == "Renamed")

        let last = try #require(store.session(for: id).items.last { if case .user = $0 { true } else { false } })
        store.rewindThread(tabId: id, to: last.id, restoreFiles: false)
        #expect(!store.session(for: id).items.contains { $0.id == last.id })
        #expect(store.drafts[id]?.hasContent == true)

        store.deleteThread(tabId: id, sessionId: "demo")
        #expect(store.session(for: id).items.isEmpty)
        #expect(try tab().title == "New thread")
        #expect(store.threadActions(for: try tab()) == nil)
    }
}
