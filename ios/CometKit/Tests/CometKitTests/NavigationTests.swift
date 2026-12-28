import Foundation
import Testing
@testable import CometKit

struct NavigationTests {
    @Test func `opening a thread closes the new thread and what sat over the last thread`() {
        var nav = Navigation<String>()
        nav.composing = true
        nav.open("a")
        #expect(!nav.composing)
        nav.path.append(.review(tabId: "a", scope: .turn))
        nav.open("b")
        #expect(nav.path == [.thread("b")])
        #expect(nav.tabId == "b")
    }

    @Test func `starting a new thread closes the open thread`() {
        var nav = Navigation<String>()
        nav.open("a")
        nav.composing = true
        #expect(nav.path.isEmpty)
        #expect(nav.tabId == nil)
    }

    @Test func `a thread shows only with nothing over it, and beside its workspace's sidebar only in the wide layout`() {
        let wide = WindowLayout.wide(docked: true, spaceColumn: false)
        var nav = Navigation<String>()
        #expect(nav.shownThread(in: .phone) == nil)
        nav.openWorkspace("a")
        #expect(nav.shownThread(in: .phone) == nil)
        #expect(nav.shownThread(in: wide) == "a")
        nav.openWorkspaceItem("a")
        #expect(nav.shownThread(in: .phone) == "a")
        nav.path.append(.review(tabId: "a", scope: .turn))
        #expect(nav.shownThread(in: .phone) == nil)
        #expect(nav.shownThread(in: wide) == nil)
    }

    @MainActor
    @Test func `a new thread opens a draft in the project given, in place of the open thread`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        var nav = Navigation<String>()
        nav.open("a")
        nav.startNewThread(in: "/work/desk", on: store)
        #expect(nav.composing)
        #expect(nav.tabId == nil)
        #expect(store.newThread?.project == "/work/desk")
    }

    @Test func `what sits over the thread is the path after it`() {
        var nav = Navigation<String>()
        nav.open("a")
        nav.over = [.subagent(tabId: "a", id: "s")]
        #expect(nav.path == [.thread("a"), .subagent(tabId: "a", id: "s")])
        #expect(nav.over == [.subagent(tabId: "a", id: "s")])
        nav.over = []
        #expect(nav.path == [.thread("a")])
    }

    @Test func `a subagent opens over another, and the one below by going back`() {
        var nav = Navigation<String>()
        nav.open("a")
        nav.openSubagent("child", tabId: "a")
        nav.openSubagent("parent", tabId: "a")
        #expect(nav.over == [.subagent(tabId: "a", id: "child"), .subagent(tabId: "a", id: "parent")])
        nav.openSubagent("child", tabId: "a")
        #expect(nav.over == [.subagent(tabId: "a", id: "child")])
    }

    @Test func `back leaves review first, then the thread`() {
        var nav = Navigation<String>()
        nav.open("a")
        nav.path.append(.review(tabId: "a", scope: .git))
        nav.back()
        #expect(nav.tabId == "a")
        nav.back()
        #expect(nav.tabId == nil)
        nav.back()
        #expect(nav.path.isEmpty)
    }
}

struct WindowLayoutTests {
    @Test func `a phone keeps the phone layout at any width`() {
        #expect(WindowLayout(isPhone: true, regularWidth: true, width: 1_000) == .phone)
    }

    @Test func `a compact width keeps the phone layout`() {
        #expect(WindowLayout(isPhone: false, regularWidth: false, width: 1_180) == .phone)
    }

    @Test(arguments: [393, 592, 699] as [CGFloat])
    func `a narrow window keeps the phone layout`(width: CGFloat) {
        #expect(WindowLayout(isPhone: false, regularWidth: true, width: width) == .phone)
    }

    @Test(arguments: [700, 744, 820, 834, 879] as [CGFloat])
    func `an iPad in portrait slides the sidebar and Space details over the thread`(width: CGFloat) {
        #expect(WindowLayout(isPhone: false, regularWidth: true, width: width) == .wide(docked: false, spaceColumn: false))
    }

    @Test(arguments: [880, 1_032, 1_099] as [CGFloat])
    func `a wide window keeps the sidebar beside the thread, and slides Space details over it`(width: CGFloat) {
        #expect(WindowLayout(isPhone: false, regularWidth: true, width: width) == .wide(docked: true, spaceColumn: false))
    }

    @Test(arguments: [1_100, 1_133, 1_180, 1_366] as [CGFloat])
    func `an iPad in landscape shows Space details in a third column`(width: CGFloat) {
        #expect(WindowLayout(isPhone: false, regularWidth: true, width: width) == .wide(docked: true, spaceColumn: true))
    }
}

struct NavigationCloseAndSearchTests {
    @MainActor
    @Test func `closing the open thread leaves nothing open, and closing another keeps it`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "a", title: "A", project: "/p", agent: .claude), TabInfo(id: "b", title: "B", project: "/p", agent: .claude)], active: "a"))
        var nav = Navigation<String>()
        nav.open("a")
        nav.close("a", on: store)
        #expect(nav.tabId == "a")
        #expect(store.tabs.map(\.id) == ["a", "b"])

        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s"), coreVersion: "1", home: nil))
        nav.close("b", on: store)
        #expect(nav.tabId == "a")
        nav.close("a", on: store)
        #expect(nav.path.isEmpty)
        #expect(store.tabs.isEmpty)
    }

    @Test func `search opens beside the thread in the wide layout, and in its place on the phone`() {
        var nav = Navigation<String>()
        nav.open("a")
        nav.openSearch(listBesideThread: true)
        #expect(nav.searching && nav.tabId == "a")
        nav.openSearch(listBesideThread: false)
        #expect(nav.searching && nav.path.isEmpty)
    }

    @Test func `the past threads go when a thread opens or search opens, in both layouts`() {
        var nav = Navigation<String>()
        nav.pastThreads = "/p"
        nav.open("a")
        #expect(nav.pastThreads == nil && nav.tabId == "a")
        nav.pastThreads = "/p"
        nav.openSearch(listBesideThread: true)
        #expect(nav.pastThreads == nil && nav.searching)
    }

    @MainActor
    @Test func `opening a past thread closes the list and hands back the tab, or nothing with no connection`() {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        let project = store.tabs[0].project
        store.loadPastThreads(project: project)
        var nav = Navigation<String>()
        nav.pastThreads = project
        let thread = store.pastThreads(project: project).threads[0]
        let tabId = nav.openPastThread(thread, on: store)
        #expect(nav.pastThreads == nil)
        #expect(tabId != nil && store.tabs.contains { $0.id == tabId })

        let offline = CometStore(credentials: InMemoryCredentialStore())
        nav.pastThreads = project
        #expect(nav.openPastThread(thread, on: offline) == nil)
        #expect(nav.pastThreads == nil)
    }

    @Test func `a workspace opens in place of the past threads, and its thread opens over it`() {
        var nav = Navigation<String>()
        nav.pastThreads = "/p"
        nav.openWorkspace("a")
        #expect(nav.path == [.workspaceSidebar("a")])
        #expect(nav.tabId == "a" && nav.pastThreads == nil)
        nav.openWorkspaceItem("a")
        #expect(nav.path == [.workspaceSidebar("a"), .thread("a")])
        nav.openWorkspaceItem("b")
        #expect(nav.path == [.workspaceSidebar("b"), .thread("b")])
        nav.open("b")
        nav.openWorkspaceItem("b")
        #expect(nav.path == [.thread("b")])
    }

    @Test func `what sits over the thread changes without losing the workspace`() {
        var nav = Navigation<String>()
        nav.openWorkspaceItem("a")
        #expect(nav.over.isEmpty)
        nav.over = [.review(tabId: "a", scope: .turn)]
        #expect(nav.path == [.workspaceSidebar("a"), .thread("a"), .review(tabId: "a", scope: .turn)])
        #expect(nav.over == [.review(tabId: "a", scope: .turn)])
        nav.over = []
        #expect(nav.path == [.workspaceSidebar("a"), .thread("a")])
    }
}
