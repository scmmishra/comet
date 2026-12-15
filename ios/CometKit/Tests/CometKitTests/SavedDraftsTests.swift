import Foundation
import Testing
@testable import CometKit

@MainActor
struct SavedDraftsTests {
    private let desk = "/Users/me/code/desk"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    private func store(_ saved: InMemoryDraftStore) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore(), drafts: saved)
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: []))
        store.handleIncoming(.tabs(tabs: [
            TabInfo(id: "t1", title: "Fix the login form", project: desk, agent: .claude),
            TabInfo(id: "t2", title: "Add tests", project: desk, agent: .claude),
        ], active: "t1"))
        return store
    }

    @Test func `a draft and its picked tokens come back in a new store, without images`() throws {
        let saved = InMemoryDraftStore()
        let first = store(saved)
        let image = ImageAttachment(mediaType: "image/png", data: "aGk=")
        first.drafts["t1"] = ComposerDraft(text: "Check @src/tabs.rs now", picked: ["@src/tabs.rs"], images: [DraftImage(attachment: image)])
        first.drafts["t2"] = ComposerDraft(text: "  ")
        first.saveDrafts()

        let second = store(saved)
        #expect(second.drafts["t1"]?.text == "Check @src/tabs.rs now")
        #expect(second.drafts["t1"]?.picked == ["@src/tabs.rs"])
        #expect(second.drafts["t1"]?.caret == "Check @src/tabs.rs now".utf16.count)
        #expect(second.drafts["t1"]?.images.isEmpty == true)
        #expect(second.drafts["t2"] == nil, "a blank draft is not kept")
    }

    @Test func `the file keeps the drafts, and no drafts leave no file`() throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let url = folder.appending(path: "Comet/drafts.json")
        let drafts = SavedDrafts(threads: ["t1": SavedDraft(text: "Fix it", picked: ["/code-review"])], newThread: SavedNewThread(project: desk, message: SavedDraft(text: "Start")))
        FileDraftStore(url: url).save(drafts)
        #expect(FileDraftStore(url: url).load() == drafts)
        FileDraftStore(url: url).save(SavedDrafts())
        #expect(!FileManager.default.fileExists(atPath: url.path()))
        #expect(FileDraftStore(url: url).load() == SavedDrafts())
    }

    @Test func `typing saves once it pauses, and only what changed`() async throws {
        let saved = InMemoryDraftStore()
        let store = store(saved)
        store.drafts["t1"] = ComposerDraft(text: "F")
        store.drafts["t1"] = ComposerDraft(text: "Fi")
        store.drafts["t1"] = ComposerDraft(text: "Fix")
        #expect(saved.saves == 0)
        try await Task.sleep(for: CometStore.draftSaveDelay * 3)
        #expect(saved.saves == 1)
        #expect(saved.saved.threads["t1"]?.text == "Fix")
        store.saveDrafts()
        #expect(saved.saves == 1, "nothing changed")
    }

    @Test func `sending a draft forgets it, and a tab gone from the Mac takes its draft with it`() throws {
        let saved = InMemoryDraftStore(SavedDrafts(threads: ["t1": SavedDraft(text: "Fix it"), "t2": SavedDraft(text: "Test it"), "gone": SavedDraft(text: "Old")]))
        let store = store(saved)
        #expect(store.drafts.keys.sorted() == ["t1", "t2"], "the Mac's tabs leave out the closed one")
        store.sendDraft(tabId: "t1")
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "Fix the login form", project: desk, agent: .claude)], active: "t1"))
        store.saveDrafts()
        #expect(saved.saved == SavedDrafts())
    }

    @Test func `the new thread's text and project come back when it opens, on the current model, until it is sent`() throws {
        let saved = InMemoryDraftStore(SavedDrafts(newThread: SavedNewThread(project: desk, message: SavedDraft(text: "Start the port"))))
        let store = store(saved)
        #expect(store.newThread == nil)
        store.saveDrafts()
        #expect(saved.saved.newThread?.message.text == "Start the port", "a save before it opens keeps it")
        store.startNewThread()
        #expect(store.newThread?.message.text == "Start the port")
        #expect(store.newThread?.project == desk)
        #expect(store.newThread?.choice.agent == .claude)
        #expect(store.sendNewThread() != nil)
        store.saveDrafts()
        #expect(saved.saved.newThread == nil)
    }

    @Test func `demo data leaves the saved drafts alone and brings them back, and unpairing forgets them`() throws {
        let saved = InMemoryDraftStore()
        let store = store(saved)
        store.drafts["t1"] = ComposerDraft(text: "Fix it")
        store.enableDemoMode()
        #expect(saved.saved.threads["t1"]?.text == "Fix it", "the draft is saved before demo data replaces it")
        let saves = saved.saves
        store.drafts[DemoThread.conversation.tabId] = ComposerDraft(text: "A demo draft")
        store.saveDrafts()
        #expect(saved.saves == saves)
        store.exitDemoMode()
        #expect(store.drafts["t1"]?.text == "Fix it")

        store.unpair()
        #expect(saved.saved == SavedDrafts())
        #expect(store.drafts.isEmpty)
    }
}
