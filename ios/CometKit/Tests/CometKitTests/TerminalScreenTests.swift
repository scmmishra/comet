import Foundation
import Testing
@testable import CometKit

@MainActor
struct TerminalScreenTests {
    private let desk = "/Users/me/code/desk"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func store(features: Set<String> = [CometProtocol.terminalRead]) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        connect(store, features)
        return store
    }

    private func connect(_ store: CometStore, _ features: Set<String> = [CometProtocol.terminalRead]) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: features))
        store.sentForTesting = []
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
    }

    private func answer(_ store: CometStore, id: String = "c1", rev: Int = 1_765_400_000_042, unchanged: Bool = false, running: Bool = true, text: String = "ran", to reqId: String? = nil) throws {
        let asked = try sent(store).last?["reqId"] as? String
        let json: [String: Any] = ["type": "terminal.screen", "id": id, "rev": rev, "cols": 120, "rows": 30, "running": running, "text": text, "reqId": try #require(reqId ?? asked)]
            .merging(unchanged ? ["unchanged": true] : [:]) { $1 }
        store.handleIncoming(try JSONDecoder().decode(IncomingMessage.self, from: JSONSerialization.data(withJSONObject: json)))
    }

    @Test func `a read asks with the last rev, and an unchanged answer keeps the text`() throws {
        let store = store()
        store.readTerminal("c1")
        let first = try #require(try sent(store).first)
        #expect((first["type"] as? String, first["id"] as? String) == ("terminal.read", "c1"))
        #expect(first["rev"] == nil)
        #expect(store.terminal("c1")?.isRead == false)
        try answer(store)
        #expect(store.terminal("c1")?.text == "ran")
        #expect(store.terminal("c1")?.cols == 120)
        #expect(store.terminal("c1")?.running == true)

        store.readTerminal("c1")
        #expect(try sent(store).last?["rev"] as? Int == 1_765_400_000_042)
        try answer(store, unchanged: true, running: false, text: "")
        #expect(store.terminal("c1")?.text == "ran")
        #expect(store.terminal("c1")?.running == false)
        #expect(try sent(store).map { $0["type"] as? String } == ["terminal.read", "terminal.read"], "a read opens nothing")
    }

    @Test func `the next read waits for the answer to the last one`() throws {
        let store = store()
        store.readTerminal("c1")
        store.readTerminal("c1")
        #expect(try sent(store).count == 1)
        try answer(store)
        store.readTerminal("c1")
        #expect(try sent(store).count == 2)
    }

    @Test func `another terminal starts afresh, and a late answer to the last one is dropped`() throws {
        let store = store()
        store.readTerminal("c1")
        let late = try #require(try sent(store).last?["reqId"] as? String)
        store.readTerminal("c2")
        #expect(store.terminal("c1") == nil)
        try answer(store, id: "c1", text: "late", to: late)
        #expect(store.terminal("c2")?.isRead == false)
        try answer(store, id: "c2", text: "mine")
        #expect(store.terminal("c2")?.text == "mine")
    }

    @Test func `a lost connection keeps the text and asks again on the next one`() throws {
        let store = store()
        store.readTerminal("c1")
        try answer(store)
        store.readTerminal("c1")
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        store.readTerminal("c1")
        #expect(store.terminal("c1")?.text == "ran")
        connect(store)
        store.readTerminal("c1")
        #expect(try sent(store).count == 1)
    }

    @Test func `the core's no is shown until a read works`() throws {
        let store = store()
        store.readTerminal("c1")
        store.handleIncoming(.error(message: "Comet could not read it.", detail: nil, reqId: try sent(store).last?["reqId"] as? String))
        #expect(store.terminal("c1")?.problem == "Comet could not read it.")
        #expect(store.notice == nil)
        store.readTerminal("c1")
        try answer(store)
        #expect(store.terminal("c1")?.problem == nil)
    }

    @Test func `a watch asks again while it runs, and never after`() async throws {
        let store = store()
        let watch = Task { await store.watchTerminal("c1", every: .milliseconds(5)) }
        defer { watch.cancel() }
        for rev in 1...3 {
            for _ in 0..<2000 where try sent(store).count < rev { try await Task.sleep(for: .milliseconds(2)) }
            try #require(try sent(store).count == rev)
            try answer(store, rev: rev)
        }
        watch.cancel()
        await watch.value
        let asked = try sent(store).count
        try await Task.sleep(for: .milliseconds(40))
        #expect(try sent(store).count == asked)
    }

    @Test func `an older core offers no output`() {
        #expect(!store(features: []).readsTerminals)
        #expect(store().readsTerminals)
    }

    @Test func `a command names its terminal, and a group one for each member`() throws {
        let message = try JSONDecoder().decode(IncomingMessage.self, from: Data("""
        {"type": "project", "project": "\(desk)", "part": "commands", "value": [
          {"id": "a", "name": "dev", "command": "mise run dev", "run": {"state": "failed", "code": 1}, "terminal": "command-a"},
          {"id": "b", "name": "web", "command": "bun run dev", "group": "servers", "run": {"state": "running"}, "terminal": "command-b"},
          {"id": "c", "name": "api", "command": "bun run api", "group": "servers", "run": {"state": "idle"}}
        ]}
        """.utf8))
        let store = store()
        store.handleIncoming(message)
        #expect(store.commandEntries(project: desk).map(\.outputs) == [
            [TerminalReference(id: "command-a", title: "dev", isCommand: true)], [TerminalReference(id: "command-b", title: "web", isCommand: true)],
        ])
    }

    @Test func `a tab lists its shells, and leaves out the commands, which have rows of their own`() {
        let tab = TabInfo(id: "t1", title: "One", project: desk, agent: .claude, terminals: [
            .object(["id": .string("s1"), "title": .string("Terminal")]),
            .object(["id": .string("command-a"), "title": .string("dev"), "command": .bool(true)]),
            .object(["title": .string("broken")]),
        ])
        #expect(tab.shells == [TerminalReference(id: "s1", title: "Terminal", isCommand: false)])
    }

    @Test func `a terminal opens over its thread`() {
        let store = store()
        var nav = Navigation<String>()
        nav.path = [.thread("t1")]
        let target = TerminalReference(id: "s1", title: "Terminal", isCommand: false)
        nav.show(.terminal(target), tabId: "t1", on: store)
        #expect(nav.path == [.thread("t1"), .terminal(tabId: "t1", target)])
        #expect(nav.tabId == "t1")
        #expect(nav.over == [.terminal(tabId: "t1", target)])
    }
}
