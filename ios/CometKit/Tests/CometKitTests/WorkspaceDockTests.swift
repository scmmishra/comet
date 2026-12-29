import Foundation
import Testing

@testable import CometKit

@MainActor
@Suite("WorkspaceDock")
struct WorkspaceDockTests {
    private func tab(_ id: String, title: String? = nil, project: String = "/code/desk") -> TabInfo {
        TabInfo(id: id, title: title ?? id, project: project, agent: .claude)
    }

    private func key(_ id: String) -> String {
        WorkspaceDockPrefs.workspaceKey(for: .open(tab(id)), sidebar: nil)
    }

    private func withDefaults(_ body: (UserDefaults) throws -> Void) throws {
        let name = "WorkspaceDockTests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: name))
        defer { defaults.removePersistentDomain(forName: name) }
        try body(defaults)
    }

    private func layout(
        _ ids: [String], prefs: WorkspaceDockPrefs, active: HomePage = .threads, attention: [String: Attention] = [:]
    ) -> DockLayout {
        prefs.layout(
            workspaces: ids.map { .open(tab($0)) }, active: active,
            key: { WorkspaceDockPrefs.workspaceKey(for: $0, sidebar: nil) }, projectName: { $0 },
            attention: { attention[$0] }, threadsAttention: nil)
    }

    private func transientIds(_ layout: DockLayout) -> [String] {
        layout.slots.compactMap {
            if case .workspace(let choice, _, _, true) = $0 { choice.tabId } else { nil }
        }
    }

    @Test func noWorkspacesHidesTheBar() throws {
        try withDefaults { defaults in
            let dock = layout([], prefs: WorkspaceDockPrefs(defaults: defaults))
            #expect(!dock.showsBar)
            #expect(dock.slots.isEmpty)
        }
    }

    @Test(arguments: [["a"], ["a", "b"]])
    func upToTwoWorkspacesAllShow(ids: [String]) throws {
        try withDefaults { defaults in
            let dock = layout(ids, prefs: WorkspaceDockPrefs(defaults: defaults))
            #expect(dock.showsBar)
            #expect(dock.slots.map(\.id) == ["threads"] + ids.map { "tab:\($0)" })
            #expect(!dock.hasMore)
            #expect(dock.overflow.isEmpty)
        }
    }

    @Test func fourWorkspacesShowThePinnedTwoAndMore() throws {
        try withDefaults { defaults in
            let prefs = WorkspaceDockPrefs(defaults: defaults)
            prefs.setPinned(key("c"), true)
            prefs.setPinned(key("b"), true)
            let dock = layout(["a", "b", "c", "d"], prefs: prefs)
            #expect(dock.slots.map(\.id) == ["threads", "tab:c", "tab:b", "more"])
            #expect(dock.overflow.map(\.tabId) == ["a", "d"])
            #expect(dock.slots.last == .more(attention: nil, overflowCount: 2))
            #expect(transientIds(dock).isEmpty)
        }
    }

    @Test func moreRollsUpOnlyOverflowAttention() throws {
        try withDefaults { defaults in
            let prefs = WorkspaceDockPrefs(defaults: defaults)
            let ids = ["a", "b", "c", "d"]
            let approval = layout(ids, prefs: prefs, attention: ["c": .unread, "d": .needsYou])
            #expect(approval.slots.last == .more(attention: .needsYou, overflowCount: 2))
            let unread = layout(ids, prefs: prefs, attention: ["a": .needsYou, "c": .unread])
            #expect(unread.slots.last == .more(attention: .unread, overflowCount: 2))
        }
    }

    @Test func activeUnpinnedWorkspaceTakesTheSecondSlot() throws {
        try withDefaults { defaults in
            let prefs = WorkspaceDockPrefs(defaults: defaults)
            prefs.setPinned(key("a"), true)
            prefs.setPinned(key("b"), true)
            let dock = layout(["a", "b", "c", "d"], prefs: prefs, active: .workspace("d"))
            #expect(dock.slots.map(\.id) == ["threads", "tab:a", "tab:d", "more"])
            #expect(transientIds(dock) == ["d"])
            #expect(dock.hasMore)
            #expect(dock.overflow.map(\.tabId) == ["b", "c"])
            #expect(prefs.pinnedKeys == [key("a"), key("b")])
        }
    }

    @Test("A closed workspace shows in the bar, after the open ones unless it is pinned")
    func closedWorkspaces() throws {
        try withDefaults { defaults in
            let prefs = WorkspaceDockPrefs(defaults: defaults)
            func closed(_ id: String) -> WorkspaceChoice {
                .closed(ProjectSetup(project: "/code/desk", id: id, title: id, sidebar: "\(id).list"))
            }
            @MainActor func slots(_ workspaces: [WorkspaceChoice]) -> DockLayout {
                prefs.layout(
                    workspaces: workspaces, active: .threads,
                    key: { if case .closed(let setup) = $0 { setup.sidebar! } else { $0.title } }, projectName: { $0 },
                    attention: { _ in .unread }, threadsAttention: nil)
            }
            #expect(slots([closed("x"), closed("y")]).slots.map(\.id) == ["threads", "setup:x", "setup:y"])

            let mixed = [closed("x"), .open(tab("a")), closed("y")]
            #expect(slots(mixed).slots.map(\.id) == ["threads", "tab:a", "setup:x", "more"])
            #expect(slots(mixed).slots.last == .more(attention: nil, overflowCount: 1))

            prefs.setPinned("y.list", true)
            #expect(slots(mixed).slots.map(\.id) == ["threads", "setup:y", "tab:a", "more"])
            #expect(slots(mixed).overflow == [closed("x")])
        }
    }

    @Test func pinsAndIconsPersist() throws {
        try withDefaults { defaults in
            let prefs = WorkspaceDockPrefs(defaults: defaults)
            for pin in ["a", "b", "c"] { prefs.setPinned(pin, true) }
            #expect(prefs.pinnedKeys == ["b", "c"])
            prefs.movePinned(fromOffsets: IndexSet(integer: 0), toOffset: 2)
            prefs.setIcon("tray", for: "b")
            prefs.setIcon("bolt", for: "c")
            prefs.setIcon(nil, for: "c")

            let reloaded = WorkspaceDockPrefs(defaults: defaults)
            #expect(reloaded.pinnedKeys == ["c", "b"])
            #expect(reloaded.icon(for: "b") == "tray")
            #expect(reloaded.icon(for: "c") == nil)

            reloaded.setPinned("c", false)
            #expect(WorkspaceDockPrefs(defaults: defaults).pinnedKeys == ["b"])
        }
    }

    @Test func monogramTakesTwoLetters() {
        #expect(WorkspaceDockPrefs.monogram(for: "Chatwoot support desk") == "CS")
        #expect(WorkspaceDockPrefs.monogram(for: "Linear") == "LI")
    }

    @Test func shortLabelFitsTheDock() {
        let short = WorkspaceChoice.open(tab("1", title: "Linear"))
        let long = WorkspaceChoice.open(tab("2", title: "Chatwoot Support"))
        #expect(WorkspaceDockPrefs.shortLabel(for: short, among: [short, long], projectName: { $0 }) == "Linear")
        #expect(WorkspaceDockPrefs.shortLabel(for: long, among: [short, long], projectName: { $0 }) == "Support")

        let twin = WorkspaceChoice.open(tab("3", title: "Linear", project: "/code/chatwoot"))
        #expect(WorkspaceDockPrefs.shortLabel(for: short, among: [short, twin], projectName: { $0 }) == short.project)
        #expect(WorkspaceDockPrefs.shortLabel(for: twin, among: [short, twin], projectName: { $0 }) == twin.project)
    }

    @Test("The workspace button marks only the pages that do not show")
    func attentionAwayFromPage() throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode(plugins: true)
        let pages = store.allWorkspaceTabs.map { HomePage.workspace($0.id) }
        let second = try #require(store.allWorkspaceTabs.last)
        #expect(pages.count == 2)

        // A demo thread waits for approval.
        #expect(store.threadsAttention == .needsYou)
        #expect(store.attention(awayFrom: .threads) == nil)
        #expect(store.attention(awayFrom: pages[0]) == .needsYou)

        store.sessions.mutate(second.id) { $0.unread = true }
        #expect(store.attention(awayFrom: .threads) == .unread)
        #expect(store.attention(awayFrom: pages[0]) == .needsYou)

        for tab in store.tabs where !store.plugins.isWorkspace(tab.id) { store.closeTab(tab.id) }
        #expect(store.attention(awayFrom: pages[0]) == .unread)
        #expect(store.attention(awayFrom: pages[1]) == nil)
    }
}
