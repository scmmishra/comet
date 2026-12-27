import Foundation
import Testing
@testable import CometKit

@MainActor
struct CommandDraftTests {
    private let desk = "/Users/me/code/desk"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let dev = CommandInfo(id: "dev", name: "dev", command: "mise run dev")
    private let web = CommandInfo(id: "web", name: "web", command: "bun run dev", group: "servers", run: .running)
    private let api = CommandInfo(id: "api", name: "api", command: "bun run api", group: "servers")

    private func store(features: Set<String> = [CometProtocol.requestDone]) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: features))
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "One", project: desk, agent: .claude)], active: "t1"))
        store.handleIncoming(.projectCommands(project: desk, commands: [dev, web, api]))
        store.sentForTesting = []
        return store
    }

    private func last(_ store: CometStore) throws -> [String: Any] {
        let text = try #require(store.sentForTesting?.last)
        return try #require(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    }

    private func edit(_ store: CometStore, _ name: String) throws {
        store.editCommands(try #require(store.commandEntries(project: desk).first { $0.name == name }), project: desk)
    }

    @Test func `a new command sends its name and command, trimmed, and replaces nothing`() throws {
        let store = store()
        store.addCommand(project: desk)
        #expect(store.commandDraft?.isReady == false)
        #expect(store.commandDraft?.title == "Add Command")
        store.commandDraft?.name = " Dev server "
        #expect(store.commandDraft?.isReady == false, "a command that runs nothing is none")
        store.commandDraft?.processes[0].command = " bun run dev\n"
        store.saveCommands()
        let sent = try last(store)
        #expect((sent["type"] as? String, sent["project"] as? String, sent["name"] as? String) == ("commands.save", desk, "Dev server"))
        #expect(sent["processes"] as? [[String: String]] == [["name": "Dev server", "command": "bun run dev"]])
        #expect(sent["replacing"] as? [String] == [])
    }

    @Test func `an edited group sends its processes' ids back, so the ones that run go on`() throws {
        let store = store()
        try edit(store, "servers")
        #expect(store.commandDraft?.title == "Edit Group")
        store.commandDraft?.processes[1].command = "bun run api --port 4000"
        store.commandDraft?.addProcess()
        #expect(store.commandDraft?.isReady == false, "each process of a group needs a name and a command")
        store.commandDraft?.processes[2].name = "db"
        store.commandDraft?.processes[2].command = "postgres"
        store.saveCommands()
        let sent = try last(store)
        #expect(sent["processes"] as? [[String: String]] == [
            ["id": "web", "name": "web", "command": "bun run dev"], ["id": "api", "name": "api", "command": "bun run api --port 4000"], ["name": "db", "command": "postgres"],
        ])
        #expect(sent["replacing"] as? [String] == ["web", "api"])
    }

    @Test func `a second process makes a group and gives the first its name, and a removed one ends it`() throws {
        let store = store()
        try edit(store, "dev")
        #expect(store.commandDraft?.title == "Edit Command")
        store.commandDraft?.name = "all"
        store.commandDraft?.addProcess()
        #expect(store.commandDraft?.isGroup == true)
        #expect(store.commandDraft?.processes.map(\.name) == ["dev", ""])
        let first = try #require(store.commandDraft?.processes.first)
        store.commandDraft?.remove(first)
        #expect(store.commandDraft?.isGroup == false)
        store.commandDraft?.processes[0].command = "postgres"
        store.saveCommands()
        #expect(try last(store)["processes"] as? [[String: String]] == [["name": "all", "command": "postgres"]], "one process takes the name of the command")
        #expect(try last(store)["replacing"] as? [String] == ["dev"])

        store.addCommand(project: desk)
        store.commandDraft?.name = "web"
        store.commandDraft?.addProcess()
        #expect(store.commandDraft?.processes.map(\.name) == ["web", ""])
    }

    @Test func `the form stays open until the core took the change`() throws {
        let store = store()
        try edit(store, "dev")
        store.saveCommands()
        #expect(store.isSavingCommands)
        store.saveCommands()
        #expect(store.sentForTesting?.count == 1, "one change at a time")
        store.handleIncoming(.projectCommands(project: desk, commands: [dev]))
        store.handleIncoming(.error(message: "Something else failed", detail: nil, reqId: nil))
        #expect(store.commandDraft != nil, "the list may be another client's change")
        store.handleIncoming(.done(reqId: try #require(try last(store)["reqId"] as? String)))
        #expect(store.commandDraft == nil)
        #expect(!store.isSavingCommands)
    }

    @Test func `the core's no stays in the form with what the user typed, until the next save`() throws {
        let store = store()
        try edit(store, "servers")
        store.commandDraft?.processes[1].name = "web"
        store.saveCommands()
        store.handleIncoming(.error(message: "Two processes are named web.", detail: nil, reqId: try last(store)["reqId"] as? String))
        #expect(store.commandFormFailure?.message == "Two processes are named web.")
        #expect(store.commandDraft?.processes[1].name == "web")
        #expect(store.notice?.message != "Two processes are named web.")
        store.saveCommands()
        #expect(store.commandFormFailure == nil)
    }

    @Test func `a lost connection keeps the form and the list, and says the change may be lost`() throws {
        let store = store()
        try edit(store, "dev")
        store.commandDraft?.name = "develop"
        store.saveCommands()
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.commandDraft?.name == "develop")
        #expect(!store.isSavingCommands)
        #expect(store.commandFormFailure?.message == "The connection was lost before your Mac answered. Check the list, then save again.")
        #expect(store.commandEntries(project: desk).map(\.name) == ["dev", "servers"])
        store.saveCommands()
        #expect(store.commandFormFailure?.message == CometStore.unreachable)
    }

    @Test func `a core that sends no done ends the save with its list`() throws {
        let store = store(features: [])
        try edit(store, "dev")
        store.saveCommands()
        store.handleIncoming(.projectCommands(project: desk, commands: [dev]))
        #expect(store.commandDraft == nil)
    }

    @Test func `a deleted entry goes with all its commands, from its row or from the form, and a refusal is shown`() throws {
        let store = store()
        let servers = try #require(store.commandEntries(project: desk).last)
        #expect(servers.deleteQuestion == "Delete servers and its 2 commands?")
        store.removeCommands(servers, project: desk)
        #expect(try last(store)["type"] as? String == "commands.remove")
        #expect(try last(store)["ids"] as? [String] == ["web", "api"])
        store.handleIncoming(.error(message: "The disk is full.", detail: nil, reqId: try last(store)["reqId"] as? String))
        #expect(store.notice?.message == "The disk is full.")

        try edit(store, "dev")
        let entry = try #require(store.commandDraft?.entry)
        #expect(entry.deleteQuestion == "Delete dev?")
        store.removeCommands(entry, project: desk)
        #expect(store.commandDraft != nil, "the form waits for the core")
        store.handleIncoming(.done(reqId: try #require(try last(store)["reqId"] as? String)))
        #expect(store.commandDraft == nil)
    }

    @Test func `a change in one project leaves the others alone`() throws {
        let store = store()
        store.handleIncoming(.projectCommands(project: "/api", commands: []))
        try edit(store, "dev")
        store.saveCommands()
        store.addCommand(project: "/api")
        #expect(!store.isSavingCommands)
    }

    @Test func `a form is not saving while the list deletes another command`() throws {
        let store = store()
        store.removeCommands(try #require(store.commandEntries(project: desk).last), project: desk)
        try edit(store, "dev")
        #expect(!store.isSavingCommands && store[commands: desk].isBusy)
        store.handleIncoming(.done(reqId: try #require(try last(store)["reqId"] as? String)))
        #expect(store.commandDraft != nil)
        store.saveCommands()
        #expect(store.isSavingCommands)
    }

    @Test func `a reconnect reads the commands of the thread on screen again`() throws {
        let store = store()
        store.openTab("t1")
        func reconnect(tabs: [TabInfo]) throws -> [NSDictionary] {
            store.handleConnectionEvent(.reconnecting(reason: "Lost"))
            store.sentForTesting = []
            store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.requestDone]))
            store.handleIncoming(.tabs(tabs: tabs, active: tabs.first?.id))
            return try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? NSDictionary) }.filter { $0["part"] as? String == "commands" }
        }
        let tabs = store.tabs
        #expect(try reconnect(tabs: tabs) == [["type": "project.get", "project": desk, "part": "commands"]])
        #expect(try reconnect(tabs: []) == [], "the folder of a closed tab may be gone")
        store.leaveTab()
        #expect(try reconnect(tabs: tabs) == [], "a list off screen is read when it opens")
    }
}
