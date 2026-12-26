import Foundation
import Testing
@testable import CometKit

@MainActor
struct CometStoreNewThreadTests {
    private let desk = "/Users/me/code/desk"
    private let api = "/Users/me/code/api"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func store(recent: [String]? = nil) throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.sendClientId]))
        store.handleIncoming(.recent(projects: recent ?? [desk, api]))
        store.handleIncoming(try JSONDecoder().decode(IncomingMessage.self, from: Data("""
        {"type": "agents", "agents": [
          {"id": "claude", "name": "Claude Code", "state": "ready", "features": ["slash-commands"], "models": [
            {"value": "opus", "label": "Opus", "description": "Best", "efforts": ["low", "high"], "defaultEffort": "high", "fast": false, "permissionModes": ["default", "auto"]}
          ]},
          {"id": "codex", "name": "Codex", "state": "ready", "features": [], "models": [
            {"value": "gpt-5-codex", "label": "GPT-5 Codex", "description": "Coding", "efforts": ["low", "medium"], "fast": false, "permissionModes": ["default", "acceptEdits"]}
          ]}
        ]}
        """.utf8)))
        store.handleIncoming(.settings(CometSettings(threads: ThreadDefaults(agent: .claude, followUp: .steer), agents: [
            "claude": AgentDefaults(model: "opus", effort: "max", permissionMode: .auto),
            "codex": AgentDefaults(model: "gpt-5-codex", effort: "medium", permissionMode: .auto),
        ])))
        store.sentForTesting = []
        return store
    }

    private func sent(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
    }

    @Test func `a new thread starts on the default agent's defaults, as the Mac app does`() throws {
        let store = try store()
        store.startNewThread()
        let draft = try #require(store.newThread)
        #expect(draft.project == desk, "the most recent project")
        #expect(draft.choice == ModelChoice(agent: .claude, model: "opus", effort: nil, permissionMode: .auto), "an effort the model lacks is dropped")
        #expect(store.newThreadProjects == [desk, api])
    }

    @Test func `a project header picks its project, and the draft keeps its message`() throws {
        let store = try store()
        store.startNewThread()
        store.editNewThread(ComposerDraft(text: "Add tests"))
        store.startNewThread(in: api)
        #expect(store.newThread?.project == api)
        #expect(store.newThread?.message.text == "Add tests")
        store.startNewThread()
        #expect(store.newThread?.project == api, "the + on home keeps the chosen project")
    }

    @Test func `a folder from the browser lists first, and with no recent project nothing is chosen`() throws {
        let store = try store(recent: [])
        store.startNewThread()
        #expect(store.newThread?.project == nil)
        store.editNewThread(ComposerDraft(text: "Add tests"))
        #expect(!store.canSendNewThread, "Send waits for a project")
        store.chooseNewThreadProject("/Users/me/code/new")
        #expect(store.newThreadProjects == ["/Users/me/code/new"])
        #expect(store.canSendNewThread)
        #expect(try sent(store).map { $0["type"] as? String } == ["project.get"], "the branch is asked for")
    }

    @Test func `the draft's model follows the same rules as a thread's`() throws {
        let store = try store()
        store.startNewThread()
        store.sentForTesting = []
        store.pickNewThreadModel(agent: .codex, model: "gpt-5-codex")
        #expect(store.newThread?.choice == ModelChoice(agent: .codex, model: "gpt-5-codex", effort: "medium", permissionMode: .default))
        store.setNewThreadEffort("low")
        store.setNewThreadFast(true)
        store.setNewThreadMode(.acceptEdits)
        #expect(store.newThread?.choice.effort == "low")
        #expect(store.newThread?.choice.fast == true)
        #expect(store.newThread?.choice.permissionMode == .acceptEdits)
        #expect(store.sentForTesting?.isEmpty == true, "nothing reaches the core before Send")
        store.setNewThreadFast(false)
        #expect(store.newThread?.choice.fast == false)
    }

    @Test func `Send saves the tab first, then sends its first message, and leaves the Mac's front tab in front`() throws {
        let store = try store()
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "front", title: "Front", project: api, agent: .claude)], active: "front"))
        store.sentForTesting = []
        store.startNewThread()
        #expect(try sent(store).map { $0["type"] as? String } == ["project.get"], "the branch is asked for")
        store.sentForTesting = []
        store.pickNewThreadModel(agent: .codex, model: "gpt-5-codex")
        store.editNewThread(ComposerDraft(text: "  Add image support to the iOS thread, and show pasted screenshots\nThen test it  "))
        let id = try #require(store.sendNewThread())

        let tab = try #require(store.tabs.first { $0.id == id })
        #expect(tab.title == "Add image support to the iOS thread, and…")
        #expect((tab.project, tab.agent, tab.model, tab.effort, tab.permissionMode) == (desk, .codex, "gpt-5-codex", "medium", .default))
        #expect(store.coreActiveTabId == "front")
        #expect(store.newThread == nil)

        let messages = try sent(store)
        #expect(messages.map { $0["type"] as? String } == ["tabs.save", "session.send"])
        #expect(messages[0]["active"] as? String == "front")
        #expect((messages[0]["tabs"] as? [[String: Any]])?.last?["id"] as? String == id)
        #expect(messages[1]["tabId"] as? String == id)
        #expect(messages[1]["text"] as? String == "Add image support to the iOS thread, and show pasted screenshots\nThen test it")
        #expect(messages[1]["followUp"] == nil)
        #expect((messages[1]["clientId"] as? String)?.isEmpty == false)
    }

    @Test func `Send waits for a message, a project and a connection`() throws {
        let store = try store()
        store.startNewThread()
        #expect(store.sendNewThread() == nil, "an empty message")
        store.editNewThread(ComposerDraft(text: "Go"))
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(!store.canSendNewThread)
        #expect(store.sendNewThread() == nil)
        #expect(store.newThread?.message.text == "Go", "the draft survives")
    }

    @Test func `a new thread dropped before its echo returns to the draft and removes the tab`() throws {
        let store = try store()
        let image = ImageAttachment(mediaType: "image/png", data: "YQ==")
        store.startNewThread()
        store.pickNewThreadModel(agent: .codex, model: "gpt-5-codex")
        store.editNewThread(ComposerDraft(text: "Ship it", images: [DraftImage(attachment: image)]))
        let id = try #require(store.sendNewThread())
        #expect(store.tabs.contains { $0.id == id })
        #expect(store.newThread == nil)

        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(!store.tabs.contains { $0.id == id })
        #expect(store.newThread?.project == desk)
        #expect(store.newThread?.choice == ModelChoice(agent: .codex, model: "gpt-5-codex", effort: "medium", permissionMode: .default))
        #expect(store.newThread?.message.text == "Ship it")
        #expect(store.newThread?.message.images.map(\.attachment) == [image])
    }

    private func droppedNewThread() throws -> (store: CometStore, tab: TabInfo, clientId: String) {
        let store = try store()
        store.startNewThread()
        store.editNewThread(ComposerDraft(text: "Ship it "))
        let id = try #require(store.sendNewThread())
        let clientId = try #require(try sent(store).last?["clientId"] as? String)
        let tab = try #require(store.tabs.first { $0.id == id })
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.newThread?.message.text == "Ship it ")
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad, CometProtocol.sendClientId]))
        store.sentForTesting = []
        return (store, tab, clientId)
    }

    @Test func `a new thread the Mac saved leaves the draft once its history shows the message`() throws {
        let (store, tab, clientId) = try droppedNewThread()
        store.handleIncoming(.tabs(tabs: [tab], active: nil))
        #expect(try sent(store).filter { $0["type"] as? String == "thread.load" }.map { $0["tabId"] as? String } == [tab.id])
        #expect(store.newThread != nil, "the tab alone does not show that the message came")
        store.handleIncoming(.sessionHistory(tabId: tab.id, items: [.user(id: "u1", text: "Ship it", images: [], at: nil, steered: nil, waiting: nil, clientId: clientId)], context: nil, rows: nil))
        #expect(store.newThread == nil)
    }

    @Test func `a new thread the Mac never saved keeps its draft`() throws {
        let (store, _, _) = try droppedNewThread()
        store.handleIncoming(.tabs(tabs: [], active: nil))
        #expect(try sent(store).allSatisfy { $0["type"] as? String != "thread.load" })
        #expect(store.newThread?.message.text == "Ship it ")
        #expect(store.newThread?.project == desk)
    }

    @Test func `a new thread echoed before a reconnect stays open and does not restore the draft`() throws {
        let store = try store()
        store.startNewThread()
        store.editNewThread(ComposerDraft(text: "Ship it"))
        let id = try #require(store.sendNewThread())
        let clientId = try #require(try sent(store).last?["clientId"] as? String)

        store.handleIncoming(.sessionEvent(tabId: id, event: .item(.user(id: "u1", text: "Ship it", images: [], at: 1, steered: nil, waiting: nil, clientId: clientId))))
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.tabs.contains { $0.id == id })
        #expect(store.newThread == nil)
    }

    @Test func `a new thread whose write fails returns to the draft and removes the tab`() throws {
        let store = try store()
        store.startNewThread()
        store.sentForTesting = []
        store.editNewThread(ComposerDraft(text: "Retry me"))
        store.failNextSendForTesting = true
        let id = try #require(store.sendNewThread())

        #expect(!store.tabs.contains { $0.id == id })
        #expect(store.newThread?.message.text == "Retry me")
        #expect(store.sentForTesting?.isEmpty == true)
    }

    @Test func `a new thread whose images exceed 12 MB is rejected locally without opening a tab`() throws {
        let store = try store()
        let big = ImageAttachment(mediaType: "image/png", data: String(repeating: "A", count: 10_000_000))
        store.startNewThread()
        store.sentForTesting = []
        store.editNewThread(ComposerDraft(text: "Big", images: [DraftImage(attachment: big), DraftImage(attachment: big)]))

        #expect(store.sendNewThread() == nil)
        #expect(store.newThread?.message.text == "Big")
        #expect(store.newThread?.message.images.count == 2)
        #expect(store.tabs.isEmpty)
        #expect(try sent(store).isEmpty)
        #expect(store.notice?.kind == .error)
        #expect(store.notice?.message == "The message’s images are larger than 12 MB together.")
    }

    @Test func `paths under the Mac's home read from ~`() throws {
        let store = try store()
        #expect(store.displayPath(desk) == "~/code/desk")
        #expect(store.displayPath("/Users/meg/code") == "/Users/meg/code")
    }
}
