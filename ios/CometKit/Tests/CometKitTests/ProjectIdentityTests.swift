import Foundation
import Testing
@testable import CometKit

@MainActor
struct ProjectIdentityTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let web = "/code/web", side = "/worktrees/web-login", api = "/code/api"

    private func store() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: [CometProtocol.threadLoad]))
        store.handleIncoming(.tabs(tabs: [
            TabInfo(id: "t1", title: "Fix the login", project: side, agent: .claude),
            TabInfo(id: "t2", title: "Add tests", project: api, agent: .codex),
            TabInfo(id: "t3", title: "Plan", project: web, agent: .claude),
        ], active: "t1"))
        store.handleIncoming(.settings(CometSettings(threads: ThreadDefaults(agent: .claude, followUp: .steer), agents: [:], projects: [
            web: ProjectSettings(name: "Web", color: "blue", icon: "logo.png"),
        ])))
        return store
    }

    private func space(_ root: String, main: String? = nil) -> Space {
        Space(name: "x", root: root, branch: "main", upstream: nil, changes: nil, pr: nil, worktree: main.map(SpaceWorktree.init(main:)))
    }

    @Test func `a project takes its name, color and icon from the settings, else its folder's name`() {
        let store = store()
        #expect(store.project(web) == ProjectIdentity(dir: web, name: "Web", color: "blue", icon: "logo.png"))
        #expect(store.project(api) == ProjectIdentity(dir: api, name: "api"))
        #expect(store.project("/code/api/").name == "api")
        #expect(store.project("/").name == "/")
        #expect(store.project(web).initial == "W" && store.project("/code/été").initial == "É")
    }

    @Test func `a worktree is its main project once its Space is read`() {
        let store = store()
        #expect(store.project(side).name == "web-login")
        #expect(store.groupedProjectPaths == [side, api, web])

        store.sentForTesting = []
        store.handleIncoming(.projectSpace(project: side, space: space(side, main: web)))
        #expect(store.project(side) == store.project(web))
        #expect(store.groupedProjectPaths == [web, api])
        #expect(store.tabs(inProject: web).map(\.id) == ["t1", "t3"])
        #expect(store.openTabCount(inProject: web) == 2)
        #expect(store.place(of: store.tabs[0]) == "Web · main")
        store.searchQuery = "web login"
        #expect(store.filteredTabs.map(\.id) == ["t1"])
        store.searchQuery = ""

        #expect(store.closeAllTabs(inProject: web))
        #expect(store.tabs.map(\.id) == ["t2"])
    }

    @Test func `the plugins of a main project are read for a worktree's group, with no tab in the main folder`() {
        let store = store()
        let main = "/code/shop", tree = "/worktrees/shop-cart"
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "Cart", project: tree, agent: .claude)], active: "t1"))
        store.sentForTesting = []
        store.handleIncoming(.projectSpace(project: tree, space: space(tree, main: main)))
        #expect(store.sentForTesting?.filter { $0.contains("plugins") && $0.contains("shop\"") }.count == 1)
    }
}
