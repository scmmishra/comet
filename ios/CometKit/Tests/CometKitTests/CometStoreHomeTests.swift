import Foundation
import Testing
@testable import CometKit

@MainActor
struct CometStoreHomeTests {
    private func store(_ tabs: [TabInfo]) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.handleIncoming(.tabs(tabs: tabs, active: tabs.first?.id))
        return store
    }

    private let desk = "/repo/desk"

    @Test func `a notice shows as a success, and a core error as an error, on one path`() throws {
        let store = store([])
        store.handleIncoming(.notice(message: "Updated the skills."))
        let first = try #require(store.notice)
        #expect(first.message == "Updated the skills.")
        #expect(first.kind == .success)

        store.handleIncoming(.notice(message: "Updated the skills."))
        let second = try #require(store.notice)
        #expect(second.id != first.id)

        store.dismissNotice(first.id)
        #expect(store.notice == second)
        store.dismissNotice(second.id)
        #expect(store.notice == nil)

        store.handleIncoming(.error(message: "Comet could not update the skills", detail: "npx skills exited with code 1.", reqId: nil))
        let error = try #require(store.notice)
        #expect((error.kind, error.message, error.detail) == (.error, "Comet could not update the skills", "npx skills exited with code 1."))
        store.dismissNotice(error.id)
        #expect(store.notice == nil)
    }

    @Test func `a folder that fails to list says so in the folder list, not as a toast`() throws {
        let store = store([])
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: "/Users/me"))
        store.sentForTesting = []
        store.browseFolder(path: "/Users/me/Library")
        let sent = try #require(store.sentForTesting?.first)
        let reqId = try #require((try JSONSerialization.jsonObject(with: Data(sent.utf8)) as? [String: Any])?["reqId"] as? String)
        store.handleIncoming(.error(message: "EPERM: operation not permitted", detail: nil, reqId: reqId))
        #expect(store.fsError == "EPERM: operation not permitted")
        #expect(!store.fsLoading)
        #expect(store.notice == nil)

        store.sentForTesting = []
        store.retryFolder()
        #expect(store.fsError == nil)
        let retried = try #require(store.sentForTesting?.first)
        #expect((try JSONSerialization.jsonObject(with: Data(retried.utf8)) as? [String: Any])?["path"] as? String == "/Users/me/Library", "Retry asks for the same folder")

        store.handleIncoming(.fsEntries(path: "/Users/me/Library", parent: "/Users/me", home: "/Users/me", entries: [], error: "Not readable", reqId: nil))
        #expect(store.fsError == "Not readable")
    }

    @Test func `demo data says it is a demo, unless a scene shows it as a paired Mac`() {
        let store = store([])
        store.enableDemoMode()
        #expect(store.demoMode && store.demoShown)
        store.exitDemoMode()
        #expect(!store.demoMode && !store.demoShown)
        store.enableDemoMode(shown: false)
        #expect(store.demoMode && !store.demoShown)
    }

    @Test func `demo data keeps the pairing, and leaving it connects to the Mac again`() {
        let credentials = InMemoryCredentialStore()
        let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Studio", host: "127.0.0.1", ip: nil, port: 9, serverId: "s")
        credentials.savePairedMac(mac)
        let store = CometStore(credentials: credentials)
        store.enableDemoMode()
        #expect(store.demoShown && credentials.loadPairedMac() == mac)
        store.exitDemoMode()
        #expect(!store.demoMode && store.connectionState == .connectingToMac(mac))
    }

    @Test func `the status line puts a pending request before work, and work before the branch`() {
        let store = store([TabInfo(id: "t1", title: "T", project: desk, agent: .claude)])
        store.handleIncoming(.projectSpace(project: desk, space: Space(name: "desk", root: desk, branch: "main", upstream: nil, changes: SpaceChanges(files: 2, additions: 5, deletions: 1), pr: nil)))
        let tab = store.tabs[0]
        #expect(store.status(for: tab) == .idle(branch: "main", changes: SpaceChanges(files: 2, additions: 5, deletions: 1)))

        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: true)))
        #expect(store.status(for: tab) == .working(nil))
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.tool(id: "x", name: "Edit", summary: "", file: nil, edits: nil, result: nil, kind: "edit", label: "Editing a.swift"))))
        #expect(store.status(for: tab) == .working("Editing a.swift"))

        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.permission(id: "p", requestId: "r", tool: "Bash", kind: "command", detail: "bun test", reason: nil, allowSession: false, answered: false))))
        #expect(store.status(for: tab) == .asking("Allow bun test?"))

        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: nil))
        store.answerPermission(tabId: "t1", requestId: "r", answer: .allow)
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .status(busy: false)))
        #expect(store.status(for: tab) == .idle(branch: "main", changes: SpaceChanges(files: 2, additions: 5, deletions: 1)))
    }

    @Test func `a thread on another branch does not show the Space's changes`() {
        let store = store([TabInfo(id: "t1", title: "T", project: desk, agent: .claude)])
        store.handleIncoming(.projectSpace(project: desk, space: Space(name: "desk", root: desk, branch: "main", upstream: nil, changes: SpaceChanges(files: 1, additions: 3, deletions: 0), pr: nil)))
        store.handleIncoming(.threadBranch(tabId: "t1", branch: "feat/x"))
        #expect(store.status(for: store.tabs[0]) == .idle(branch: "feat/x", changes: nil))
    }

    @Test func `last activity is the newest timestamp in the thread`() {
        let store = store([TabInfo(id: "t1", title: "T", project: desk, agent: .claude)])
        #expect(store.lastActivity(for: "t1") == nil)
        store.handleIncoming(.sessionHistory(tabId: "t1", items: [
            .user(id: "u", text: "hi", images: [], at: 1_000_000, steered: nil, waiting: nil),
            .text(id: "a", text: "ok", done: true, at: 3_000_000, interrupted: nil),
            .tool(id: "t", name: "Bash", summary: "", file: nil, edits: nil, result: nil, kind: "command", label: "Ran"),
        ], context: nil, rows: nil))
        #expect(store.lastActivity(for: "t1") == Date(timeIntervalSince1970: 3_000))
    }

    @Test func `close all closes every thread in the project, filtered or not`() {
        let store = store([
            TabInfo(id: "a", title: "Alpha", project: desk, agent: .claude),
            TabInfo(id: "b", title: "Beta", project: desk, agent: .codex),
            TabInfo(id: "c", title: "Gamma", project: "/repo/other", agent: .claude),
        ])
        store.searchQuery = "alpha"
        #expect(store.tabs(inProject: desk).count == 1)
        #expect(store.openTabCount(inProject: desk) == 2)

        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: nil))
        store.closeAllTabs(inProject: desk)
        #expect(store.tabs.map(\.id) == ["c"])
        #expect(store.coreActiveTabId == "c")
        #expect(store.sessions["a"] == nil)
    }

    @Test func `a search shows its matches in a collapsed project, which is collapsed again after it`() {
        let store = store([
            TabInfo(id: "a", title: "Alpha", project: desk, agent: .claude),
            TabInfo(id: "b", title: "Beta", project: "/repo/other", agent: .claude),
        ])
        func shown() -> [String] {
            store.groupedProjectPaths.filter { !store.isCollapsed($0, in: [desk]) }.flatMap(store.tabs(inProject:)).map(\.id)
        }
        #expect(shown() == ["b"])
        store.searchQuery = "alpha"
        #expect(shown() == ["a"])
        store.searchQuery = "  "
        #expect(shown() == ["b"], "A search with nothing typed has no matches to show yet")
        store.searchQuery = ""
        #expect(shown() == ["b"])
    }

    @Test func `a first connect to a paired Mac is not a lost connection`() {
        let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Shivam’s Laptop", host: "mac", ip: nil, port: 7420, serverId: "s")
        let credentials = InMemoryCredentialStore()
        credentials.savePairedMac(mac)
        let store = CometStore(credentials: credentials)
        #expect(store.connectionState == .connectingToMac(mac))

        store.handleConnectionEvent(.connecting(host: "mac"))
        store.handleConnectionEvent(.reconnecting(reason: "The network connection was lost."))
        #expect(store.connectionState == .connectingToMac(mac))

        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: nil))
        #expect(store.connectionState == .connected(mac))

        store.handleConnectionEvent(.reconnecting(reason: "The network connection was lost."))
        #expect(store.connectionState == .reconnecting(mac, reason: "The network connection was lost."))
        store.handleConnectionEvent(.connecting(host: "mac"))
        #expect(store.connectionState == .reconnecting(mac, reason: "Connecting to Shivam’s Laptop…"))
    }

    @Test func `a first connect that fails ends disconnected`() {
        let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
        let credentials = InMemoryCredentialStore()
        credentials.savePairedMac(mac)
        let store = CometStore(credentials: credentials)
        store.handleConnectionEvent(.disconnected(reason: "Offline", revoked: false))
        #expect(store.connectionState == .disconnected(mac, reason: "Offline"))
    }

    @Test func `a revoked Mac keeps its name for the home screen`() {
        let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Shivam’s Laptop", host: "mac", ip: nil, port: 7420, serverId: "s")
        let credentials = InMemoryCredentialStore()
        credentials.savePairedMac(mac)
        let store = CometStore(credentials: credentials)
        store.handleConnectionEvent(.disconnected(reason: "Removed", revoked: true))
        #expect(store.connectionState == .revoked(macName: "Shivam’s Laptop", reason: "Removed"))
        #expect(credentials.loadPairedMac() == nil)
    }
}

@MainActor
struct CometStoreTabNumberTests {
    @Test func `the numbers count the threads as the list groups them by project`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.handleIncoming(.tabs(tabs: [
            TabInfo(id: "a", title: "A", project: "/desk", agent: .claude),
            TabInfo(id: "b", title: "B", project: "/web", agent: .claude),
            TabInfo(id: "c", title: "C", project: "/desk", agent: .codex),
        ], active: "a"))
        #expect(store.tab(number: 1)?.id == "a")
        #expect(store.tab(number: 2)?.id == "c")
        #expect(store.tab(number: 3)?.id == "b")
        #expect(store.tab(number: 4) == nil)
        #expect(store.tab(number: 0) == nil)
        store.searchQuery = "web"
        #expect(store.tab(number: 1)?.id == "b")
    }
}
