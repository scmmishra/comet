import Foundation
import Testing
@testable import CometKit

@MainActor
struct NewWorktreeTests {
    private let desk = "/Users/me/code/desk"
    private let api = "/Users/me/code/api"
    private let side = "/Users/me/.comet/worktrees/desk/ship-it"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func store(drafts: DraftStoring = InMemoryDraftStore()) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore(), drafts: drafts)
        store.sentForTesting = []
        connect(store)
        store.handleIncoming(.recent(projects: [desk, api]))
        store.handleIncoming(.agents([AgentInfo(id: .claude, name: "Claude Code", state: "ready", models: [], features: [])]))
        space(store, desk)
        space(store, api)
        store.startNewThread()
        return store
    }

    private func connect(_ store: CometStore) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.sendClientId, CometProtocol.threadLoad]))
    }

    private func space(_ store: CometStore, _ project: String, branch: String = "main") {
        store.handleIncoming(.projectSpace(project: project, space: Space(name: "desk", root: project, branch: branch, upstream: nil, changes: nil, pr: nil)))
    }

    private func sends(_ store: CometStore) throws -> [[String: Any]] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
            .filter { $0["type"] as? String == "session.send" }
    }

    private func asked(_ store: CometStore) throws -> Bool? { try sends(store).last?["newWorktree"] as? Bool }

    // A new thread on its way to a new worktree.
    private func sent(_ text: String = "Ship it", _ drafts: DraftStoring = InMemoryDraftStore()) throws -> (store: CometStore, tabId: String, clientId: String) {
        let store = store(drafts: drafts)
        store.setNewThreadWorktree(true)
        store.editNewThread(ComposerDraft(text: text))
        let tabId = try #require(store.sendNewThread())
        return (store, tabId, try #require(try sends(store).last?["clientId"] as? String))
    }

    private func unsent(_ store: CometStore, _ tabId: String, _ clientId: String? = nil, again: Bool = true) {
        store.handleIncoming(.sessionUnsent(tabId: tabId, text: "Ship it", images: [], newWorktree: again, clientId: clientId))
    }

    @Test func `the first message asks for the new worktree the draft chose, and the next goes out as usual`() throws {
        let plain = store()
        plain.editNewThread(ComposerDraft(text: "Ship it"))
        _ = plain.sendNewThread()
        #expect(try asked(plain) == nil)

        let (store, tabId, _) = try sent()
        #expect(try asked(store) == true)
        #expect(store.newWorktree(for: tabId) == .making)
        store.sendMessage(tabId: tabId, text: "And docs")
        #expect(try asked(store) == nil, "a message sent meanwhile asks for no second worktree")
        store.handleIncoming(.tabMoved(tabId: tabId, project: side))
        #expect(store.newWorktree(for: tabId) == nil)
        #expect(store.tabs.last?.project == side)
    }

    @Test func `another project keeps the choice, unless it is no Git repo`() {
        let store = store()
        store.setNewThreadWorktree(true)
        store.chooseNewThreadProject(api)
        #expect(store.newThread?.newWorktree == true)
        store.chooseNewThreadProject("/Users/me/notes")
        store.handleIncoming(.projectSpace(project: "/Users/me/notes", space: nil))
        #expect(store.newThread?.newWorktree == false)
    }

    @Test func `choosing a project reads its branch again`() throws {
        let store = store()
        store.sentForTesting = []
        store.chooseNewThreadProject(api)
        let read = try (store.sentForTesting ?? []).compactMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: String] }
        #expect(read.contains(["type": "project.get", "project": api, "part": "space"]))
    }

    @Test func `a worktree the core could not make gives the message back to its tab, which asks for one again`() throws {
        let (store, tabId, clientId) = try sent()
        store.handleIncoming(.error(message: "Something else failed", detail: nil, reqId: nil))
        #expect(store.newWorktree(for: tabId) == .making)
        unsent(store, tabId, clientId)
        #expect(store.drafts[tabId]?.text == "Ship it")
        #expect(store.newWorktree(for: tabId) == .chosen)
        store.sendDraft(tabId: tabId)
        #expect(try asked(store) == true)
        #expect(store.newWorktree(for: tabId) == .making)
    }

    @Test func `the user can take the choice back, and then the message runs in the project's folder`() throws {
        let (store, tabId, clientId) = try sent()
        store.keepProjectFolder(tabId: tabId)
        #expect(store.newWorktree(for: tabId) == .making, "a worktree on its way cannot be called off here")
        unsent(store, tabId, clientId)
        store.keepProjectFolder(tabId: tabId)
        store.sendDraft(tabId: tabId)
        #expect(try asked(store) == nil)
    }

    @Test func `a message that came back to a started thread, or after its tab moved, asks for no second worktree`() throws {
        var (store, tabId, clientId) = try sent()
        store.handleIncoming(.threadSession(tabId: tabId, sessionId: "s1", agent: nil))
        unsent(store, tabId, clientId)
        #expect(store.newWorktree(for: tabId) == nil)

        (store, tabId, clientId) = try sent()
        store.handleIncoming(.tabMoved(tabId: tabId, project: side))
        unsent(store, tabId, clientId, again: false)
        #expect(store.newWorktree(for: tabId) == nil)
        store.sendDraft(tabId: tabId)
        #expect(try asked(store) == nil)
    }

    @Test func `a thread that starts in a tab drops the new worktree it chose`() throws {
        let (store, tabId, clientId) = try sent()
        unsent(store, tabId, clientId)
        store.handleIncoming(.threadSession(tabId: tabId, sessionId: "s1", agent: nil))
        #expect(store.newWorktree(for: tabId) == nil)
    }

    @Test(arguments: [true, false])
    func `a tab that gets no worktree waits no more, and asks for one again only when told`(again: Bool) throws {
        let (store, tabId, _) = try sent()
        let message = try JSONDecoder().decode(IncomingMessage.self, from: Data(#"{"type": "worktree.waitEnded", "tabId": "\#(tabId)", "again": \#(again)}"#.utf8))
        store.handleIncoming(message)
        #expect(store.newWorktree(for: tabId) == (again ? .chosen : nil))
        #expect(store.drafts[tabId] == nil, "no message comes back with it")
    }

    @Test func `a message whose tab was closed lands in New Thread with its choice`() throws {
        let (store, tabId, clientId) = try sent()
        store.closeTab(tabId)
        unsent(store, tabId, clientId)
        #expect(store.newThread?.message.text == "Ship it")
        #expect(store.newThread?.newWorktree == true)
    }

    @Test func `a new thread cut off by a lost connection keeps its choice in the draft it returns to`() throws {
        let (store, tabId, _) = try sent()
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(!store.tabs.contains { $0.id == tabId })
        #expect(store.newThread?.newWorktree == true)
        #expect(store.newWorktree(for: tabId) == nil)
    }

    @Test func `a new thread cut off while the user writes another one brings its choice to the same project only`() throws {
        for (project, kept) in [(desk, true), (api, false)] {
            let (store, _, _) = try sent()
            store.startNewThread(in: project)
            store.editNewThread(ComposerDraft(text: "And docs"))
            store.handleConnectionEvent(.reconnecting(reason: "Lost"))
            #expect(store.newThread?.message.text == "Ship it\n\nAnd docs")
            #expect(store.newThread?.newWorktree == kept)
        }
    }

    @Test func `a tab's message cut off by a lost connection keeps its choice until the core turns out to hold it`() throws {
        let (store, tabId, first) = try sent()
        unsent(store, tabId, first)
        store.sendDraft(tabId: tabId)
        let clientId = try #require(try sends(store).last?["clientId"] as? String)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        #expect(store.drafts[tabId]?.text == "Ship it")
        #expect(store.newWorktree(for: tabId) == .chosen)
        connect(store)
        #expect(store.newWorktree(for: tabId) == .chosen, "nothing said yet that the message came")
        store.handleIncoming(.queue(tabId: tabId, messages: [QueuedMessage(id: "q", text: "Ship it", clientId: clientId)], held: false))
        #expect(store.drafts[tabId] == nil)
        #expect(store.newWorktree(for: tabId) == nil)
    }

    @Test func `a worktree the old connection waited for is forgotten, since its end may never be heard`() throws {
        let (store, tabId, clientId) = try sent()
        store.handleIncoming(.queue(tabId: tabId, messages: [QueuedMessage(id: "q", text: "Ship it", clientId: clientId)], held: false))
        #expect(store.newWorktree(for: tabId) == .making)
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        connect(store)
        #expect(store.newWorktree(for: tabId) == nil)
    }

    @Test func `the choice outlives a restart of the app with the text, in both places`() throws {
        let drafts = InMemoryDraftStore()
        let (store, tabId, clientId) = try sent("Ship it", drafts)
        unsent(store, tabId, clientId)
        store.startNewThread()
        store.setNewThreadWorktree(true)
        store.editNewThread(ComposerDraft(text: "Another"))
        store.saveDrafts()

        let next = CometStore(credentials: InMemoryCredentialStore(), drafts: drafts)
        #expect(next.newWorktree(for: tabId) == .chosen)
        next.startNewThread()
        #expect(next.newThread?.message.text == "Another")
        #expect(next.newThread?.newWorktree == true)
        next.handleIncoming(.tabs(tabs: [], active: nil))
        #expect(next.newWorktree(for: tabId) == nil, "the tab is gone")
    }

    @Test func `drafts an older app saved still load`() throws {
        let old = #"{"threads": {"t1": {"text": "Hi", "picked": []}}, "newThread": {"project": "/p", "message": {"text": "New", "picked": []}}}"#
        let saved = try JSONDecoder().decode(SavedDrafts.self, from: Data(old.utf8))
        #expect(saved.threads["t1"]?.text == "Hi")
        #expect(saved.newThread?.newWorktree == nil)
    }
}
