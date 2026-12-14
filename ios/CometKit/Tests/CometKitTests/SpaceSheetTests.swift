import Foundation
import Testing
@testable import CometKit

@MainActor
struct SpaceSheetTests {
    private let desk = "/Users/me/code/desk"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func decode(_ json: String) throws -> IncomingMessage {
        try JSONDecoder().decode(IncomingMessage.self, from: Data(json.utf8))
    }

    private func store() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me"))
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "One", project: desk, agent: .claude)], active: "t1"))
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
    }

    @Test func `commands decode with their run state, and a state the app does not know reads as idle`() throws {
        let message = try decode("""
        {"type": "project", "project": "/Users/me/code/desk", "part": "commands", "value": [
          {"id": "a", "name": "dev", "command": "mise run dev", "run": {"state": "running"}, "terminal": "t-a"},
          {"id": "b", "name": "test", "command": "mise run test", "run": {"state": "failed", "code": 101}, "terminal": "t-b"},
          {"id": "c", "name": "check", "command": "mise run check", "run": {"state": "paused"}, "terminal": "t-c"},
          {"id": "d", "name": "web", "command": "bun run dev", "group": "servers", "run": {"state": "exited"}, "terminal": "t-d"}
        ]}
        """)
        guard case .projectCommands(let project, let commands) = message else { Issue.record("Expected commands"); return }
        #expect(project == desk)
        #expect(commands.map(\.run) == [.running, .failed(code: 101), .idle, .exited])
        #expect(commands[3].group == "servers")
    }

    @Test func `commands that share a group make one row, which runs while any member runs`() {
        let commands = [
            CommandInfo(id: "dev", name: "dev", command: "mise run dev"),
            CommandInfo(id: "web", name: "web", command: "bun run dev", group: "servers", run: .exited),
            CommandInfo(id: "api", name: "api", command: "bun run api", group: "servers", run: .running),
            CommandInfo(id: "lint", name: "lint", command: "bun lint", group: "checks", run: .failed(code: 2)),
            CommandInfo(id: "types", name: "types", command: "tsc", group: "checks", run: .exited),
        ]
        let entries = CommandEntry.entries(commands)
        #expect(entries.map(\.name) == ["dev", "servers", "checks"])
        #expect(entries.map(\.run) == [.idle, .running, .failed(code: 2)])
        #expect(entries[1].ids == ["web", "api"])
        #expect(entries[1].commandLine == "bun run dev · bun run api")
        #expect(CommandEntry.entries([commands[1]]).first?.run == .exited)
    }

    @Test func `the pull request reads its state and checks as the Mac's badges do`() throws {
        let message = try decode("""
        {"type": "project", "project": "/Users/me/code/desk", "part": "space", "value": {
          "name": "desk", "root": "/Users/me/code/desk", "branch": "main",
          "pr": {"number": 28, "title": "Add remote access", "url": "https://x", "state": "OPEN", "draft": false,
                 "checks": {"passed": 5, "failed": 0, "pending": 1}}
        }}
        """)
        guard case .projectSpace(_, let space) = message, let pr = space?.pr else { Issue.record("Expected a Space with a PR"); return }
        #expect(pr.checks == SpaceChecks(passed: 5, failed: 0, pending: 1))
        #expect(pr.stateLabel == "Open")
        #expect(pr.checksSummary == "1 check running")
        func summary(_ passed: Int, _ failed: Int, _ pending: Int) -> String? {
            SpacePR(number: 1, title: "", url: "", state: "OPEN", draft: false, checks: SpaceChecks(passed: passed, failed: failed, pending: pending)).checksSummary
        }
        #expect(summary(4, 2, 1) == "2 checks failing")
        #expect(summary(4, 0, 0) == "Checks passed")
        #expect(summary(0, 0, 0) == nil)
        #expect(SpacePR(number: 1, title: "", url: "", state: "MERGED", draft: true, checks: nil).stateLabel == "Merged")
        #expect(SpacePR(number: 1, title: "", url: "", state: "OPEN", draft: true, checks: nil).checksSummary == nil)
    }

    @Test func `opening the sheet reads the Space and the scripts again`() throws {
        let store = store()
        store.refreshProject(desk)
        #expect(try sent(store).map { $0["part"] as? String } == ["space", "commands"])
        store.handleIncoming(try decode("""
        {"type": "project", "project": "/Users/me/code/desk", "part": "commands", "value": [
          {"id": "a", "name": "dev", "command": "mise run dev", "run": {"state": "idle"}, "terminal": "t"}
        ]}
        """))
        #expect(store.commandEntries(project: desk).map(\.name) == ["dev"])
    }

    @Test func `run and stop name the project and the ids`() throws {
        let store = store()
        store.runCommands(project: desk, ids: ["web", "api"])
        store.stopCommands(project: desk, ids: ["web"])
        let messages = try sent(store)
        #expect(messages.map { $0["type"] as? String } == ["commands.run", "commands.stop"])
        #expect(messages[0]["project"] as? String == desk)
        #expect(messages[0]["ids"] as? [String] == ["web", "api"])
    }

    @Test func `demo scripts run and stop without a core`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        let project = store.tabs[0].project
        store.runCommands(project: project, ids: ["dev"])
        #expect(store.commandEntries(project: project).first?.run == .running)
        store.stopCommands(project: project, ids: ["dev"])
        #expect(store.commandEntries(project: project).first?.run == .exited)
    }
}
