import Foundation
import Testing
@testable import CometKit

@MainActor
struct BranchNoticeTests {
    private let desk = "/Users/me/code/desk"
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")

    // Thread t1 last ran on `login`, and its folder is on `main`.
    private func store(changes: SpaceChanges? = SpaceChanges(files: 0, additions: 0, deletions: 0), draft: String = "") throws -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        connect(store)
        store.handleIncoming(.agents([AgentInfo(id: .codex, name: "Codex", state: "ready", models: [], features: [])]))
        ran(store, on: "login")
        space(store, on: "main", changes: changes)
        store.sentForTesting = []
        store.drafts["t1"] = ComposerDraft(text: draft)
        return store
    }

    private func connect(_ store: CometStore) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad]))
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "One", project: desk, agent: .codex), TabInfo(id: "t2", title: "Two", project: desk, agent: .codex)], active: "t2"))
    }

    private func space(_ store: CometStore, on branch: String, changes: SpaceChanges? = nil) {
        store.handleIncoming(.projectSpace(project: desk, space: Space(name: "desk", root: desk, branch: branch, upstream: nil, changes: changes, pr: nil)))
    }

    private func ran(_ store: CometStore, on branch: String?) { store.handleIncoming(.threadBranch(tabId: "t1", branch: branch)) }

    private func notice(_ store: CometStore) -> BranchNotice? { store.branchNotice(for: store.tabs[0]) }

    private func sent(_ store: CometStore) throws -> [[String: String]] {
        try (store.sentForTesting ?? []).compactMap { try JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: String] }
    }

    private let restore = ["type": "branch.restore", "tabId": "t1"]

    @Test func `only another branch is a change`() {
        #expect(BranchChange(thread: "login", current: "main") != nil)
        #expect(BranchChange(thread: "main", current: "main") == nil)
        #expect(BranchChange(thread: nil, current: "main") == nil, "a thread that never ran has no branch")
        #expect(BranchChange(thread: "login", current: nil) == nil, "a folder outside Git has no branch")
    }

    @Test func `the notice shows once the user types and stays after the message box empties`() throws {
        let store = try store()
        #expect(notice(store) == nil, "an empty message box shows no notice")
        store.drafts["t1"] = ComposerDraft(text: "Go on")
        let shown = try #require(notice(store))
        #expect(shown.change == BranchChange(thread: "login", current: "main"))
        #expect(shown.detail == "Sending will continue on main.")
        store.keepBranchNotice(tabId: "t1", shown.change)
        store.drafts["t1"] = nil
        #expect(notice(store) != nil, "it stays for the same change of branch")
        ran(store, on: "theme")
        #expect(notice(store) == nil, "another change waits for the user to type")
        ran(store, on: "main")
        store.drafts["t1"] = ComposerDraft(text: "Go on")
        #expect(notice(store) == nil, "the thread ran on the current branch")
    }

    @Test func `comments on a review are enough to show the notice, since they are enough to send`() throws {
        let store = try store()
        let hunk = try #require(UnifiedDiff.parse("--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n").first?.hunks.first)
        store.addComment(try #require(DiffComment(on: DiffSelection(line: 0), of: hunk, path: "a.txt", text: "Why?")), tabId: "t1")
        #expect(notice(store) != nil)
    }

    @Test func `a dismissed notice stays hidden for that change of branch and that thread`() throws {
        let store = try store(draft: "Go on")
        store.dismissBranchNotice(tabId: "t1", try #require(notice(store)).change)
        #expect(notice(store) == nil)
        store.handleIncoming(.threadBranch(tabId: "t2", branch: "login"))
        store.drafts["t2"] = ComposerDraft(text: "Go on")
        #expect(store.branchNotice(for: store.tabs[1]) != nil)
        ran(store, on: "theme")
        #expect(notice(store) != nil, "another change of branch shows again")
    }

    // The answer to the read that a tap on Restore makes, of a folder with that many changed files.
    private func answer(_ store: CometStore, files: Int?) throws {
        var read = try #require(try sent(store).last)
        #expect(read.removeValue(forKey: "reqId") != nil && read == ["type": "project.get", "project": desk, "part": "space"])
        #expect(notice(store)?.restoring == true)
        store.sentForTesting = []
        space(store, on: "main", changes: files.map { SpaceChanges(files: $0, additions: 0, deletions: 0) })
    }

    @Test func `a clean checkout restores once the Space read again is clean too, and waits for the next one`() throws {
        let store = try store(draft: "Go on")
        store.restoreBranch(tabId: "t1")
        try answer(store, files: 0)
        #expect(try sent(store) == [restore] && notice(store)?.question == nil)
        #expect(notice(store)?.restoring == true)
        store.handleIncoming(.error(message: "Something else failed", detail: nil, reqId: nil))
        #expect(notice(store)?.restoring == true, "the restore still runs")
        space(store, on: "main")
        #expect(notice(store)?.restoring == false, "Git refused, and the folder is still on main")
        space(store, on: "login")
        #expect(notice(store) == nil)
    }

    @Test(arguments: [
        (SpaceChanges(files: 2, additions: 3, deletions: 1), "You have uncommitted changes. They'll carry over to the other branch, or block the switch if they conflict."),
        (nil, "Comet could not check for uncommitted changes. Any you have will carry over to the other branch, or block the switch if they conflict."),
    ] as [(SpaceChanges?, String)])
    func `changed files, and files Git could not count, ask first`(changes: SpaceChanges?, message: String) throws {
        let store = try store(changes: changes, draft: "Go on")
        store.restoreBranch(tabId: "t1")
        #expect(notice(store)?.question == message)
        #expect(try sent(store).isEmpty, "nothing goes before the user confirms")
        #expect(notice(store)?.restoring == false)
        store.dropBranchQuestion(tabId: "t1")
        #expect(notice(store)?.question == nil)
        store.restoreBranch(tabId: "t1", confirmed: true)
        #expect(try sent(store) == [restore])
    }

    @Test(arguments: [2, nil]) func `files that changed since the phone read the Space ask first`(files: Int?) throws {
        let store = try store(draft: "Go on")
        store.restoreBranch(tabId: "t1")
        try answer(store, files: files)
        #expect(try sent(store).isEmpty)
        #expect(notice(store)?.question != nil && notice(store)?.restoring == false)
        store.handleIncoming(.projectSpace(project: desk, space: Space(name: "desk", root: desk, branch: "other", upstream: nil, changes: nil, pr: nil)))
        #expect(notice(store)?.question == nil, "the question was about another change of branch")
    }

    @Test func `a check that is refused or cut off switches nothing later`() throws {
        let store = try store(draft: "Go on")
        store.restoreBranch(tabId: "t1")
        store.handleIncoming(.error(message: "The folder is gone.", detail: nil, reqId: try sent(store).last?["reqId"]))
        #expect(notice(store)?.restoring == false && store.notice?.message == "The folder is gone.")
        store.restoreBranch(tabId: "t1")
        store.handleConnectionEvent(.reconnecting(reason: "Lost"))
        connect(store)
        ran(store, on: "login")
        store.sentForTesting = []
        space(store, on: "main", changes: SpaceChanges(files: 0, additions: 0, deletions: 0))
        #expect(try sent(store).isEmpty && notice(store)?.restoring == false)
    }

    @Test func `a restore that never left does not wait for an answer`() throws {
        let store = try store(draft: "Go on")
        store.handleConnectionEvent(.reconnecting(reason: "The network connection was lost."))
        store.restoreBranch(tabId: "t1")
        #expect(notice(store)?.restoring == false)
        #expect(store.notice?.message == CometStore.unreachable)
    }

    @Test(arguments: [
        (false, "codex", "running", "Stop the subagents to restore the branch."),
        (false, nil, "running", nil),
        (false, "codex", "completed", nil),
        (true, nil, "completed", "Stop Codex to restore the branch."),
    ] as [(Bool, String?, String, String?)])
    func `a branch restores only while neither the turn nor a delegated subagent runs`(busy: Bool, agent: String?, status: String, stops: String?) throws {
        let store = try store(draft: "Go on")
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: busy, canStop: nil)))
        let named = agent.map { "\"agent\": \"\($0)\"," } ?? ""
        let subagent = try JSONDecoder().decode(Subagent.self, from: Data("""
        {"id": "a", "description": "Write tests", \(named) "status": "\(status)", "startedAt": 0, "toolUses": 0, "items": []}
        """.utf8))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .subagent(subagent)))
        let shown = try #require(notice(store))
        #expect(shown.canRestore == (stops == nil))
        #expect(shown.detail == stops ?? "Sending will continue on main.")
    }

    @Test func `opening a thread reads its Space again, since the core tells only of the Mac's front project`() throws {
        let store = try store()
        let read = ["type": "project.get", "project": desk, "part": "space"]
        for _ in 1...2 {
            store.sentForTesting = []
            store.openTab("t1")
            #expect(try sent(store).filter { $0 == read }.count == 1)
            store.leaveTab()
        }
    }

    @Test func `a turn that moves the open thread to another branch reads the Space again`() throws {
        let store = try store()
        let read = ["type": "project.get", "project": desk, "part": "space"]
        ran(store, on: "main")
        ran(store, on: "feature")
        #expect(try sent(store).isEmpty, "a thread not on screen reads it when it opens")
        store.openTab("t1")
        store.sentForTesting = []
        ran(store, on: "feature-2")
        #expect(try sent(store) == [read])
        store.sentForTesting = []
        ran(store, on: "main")
        #expect(try sent(store).isEmpty, "the phone already has that branch")
    }

    @Test func `the demo switches its folder's branch`() throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        let tab = try #require(store.tabs.first { $0.id == "rails" })
        store.drafts[tab.id] = ComposerDraft(text: "Go on")
        store.restoreBranch(tabId: tab.id)
        #expect(store.branchNotice(for: tab)?.question != nil, "the demo's folder has changed files")
        store.restoreBranch(tabId: tab.id, confirmed: true)
        #expect(store.spaces[tab.project]?.branch == "main")
        #expect(store.branchNotice(for: tab) == nil)
    }
}
