import Foundation
import Testing
@testable import CometKit

@MainActor
struct ProjectSettingsTests {
    private let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
    private let web = "/code/web", side = "/worktrees/web-login", api = "/code/api", old = "/code/old"

    private func store(features: Set<String> = [CometProtocol.projectMerge]) -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        connect(store, features)
        store.handleIncoming(.tabs(tabs: [TabInfo(id: "t1", title: "Fix", project: side, agent: .claude), TabInfo(id: "t2", title: "Test", project: api, agent: .codex)], active: "t1"))
        store.handleIncoming(.projectSpace(project: side, space: Space(name: "w", root: side, branch: "x", upstream: nil, changes: nil, pr: nil, worktree: SpaceWorktree(main: web))))
        store.handleIncoming(.recent(projects: [api, web, "/code/shop"]))
        store.handleIncoming(.settings(CometSettings(threads: ThreadDefaults(agent: .claude, followUp: .steer), agents: [:], projects: [
            web: ProjectSettings(name: "Web", color: "blue", icon: "logo.png"), old: ProjectSettings(color: "red"), "/code/ancient": ProjectSettings(name: "Ancient"),
        ])))
        store.sentForTesting = []
        return store
    }

    private func connect(_ store: CometStore, _ features: Set<String> = [CometProtocol.projectMerge]) {
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: features))
    }

    private func sent(_ store: CometStore) throws -> [NSDictionary] {
        try (store.sentForTesting ?? []).map { try #require(JSONSerialization.jsonObject(with: Data($0.utf8)) as? NSDictionary) }
    }

    @Test func `the colors are the ones the core takes`() throws {
        let url = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../../protocol/src/index.ts").standardized
        let list = try #require(try String(contentsOf: url, encoding: .utf8).firstMatch(of: /PROJECT_COLORS = \[(.*?)\]/))
        #expect(ProjectColor.allCases.map(\.rawValue) == list.1.split(separator: ", ").map { $0.trimmingCharacters(in: ["\""]) })
    }

    @Test func `the page lists the open projects, then the recent ones, then the rest that have settings`() {
        #expect(store().listedProjects.map(\.dir) == [web, api, "/code/shop", "/code/ancient", old])
        #expect(CometStore(credentials: InMemoryCredentialStore()).listedProjects.isEmpty)
    }

    @Test func `a change names only its own field, and one with no value clears it`() throws {
        let store = store()
        store.saveProject(web, name: .init("Site"))
        store.saveProject(web, color: .init("red"))
        store.saveProject(web, icon: .clear)
        #expect(try sent(store).map { $0["change"] as? NSDictionary } == [
            ["project": ["dir": web, "merge": ["name": "Site"]]],
            ["project": ["dir": web, "merge": ["color": "red"]]],
            ["project": ["dir": web, "merge": ["icon": NSNull()]]],
        ])
    }

    @Test func `a core that cannot merge gets no change, since it would clear the project's settings`() {
        let store = store(features: [])
        #expect(!store.canEditProjects)
        store.saveProject(web, color: .init("red"))
        #expect(store.sentForTesting == [])
        connect(store)
        #expect(store.canEditProjects)
    }

    @Test func `the demo edits its own projects`() throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode()
        #expect(store.canEditProjects)
        let dir = try #require(store.listedProjects.first?.dir)
        store.saveProject(dir, name: .init("Renamed"))
        #expect(store.project(dir).name == "Renamed")
    }

    @Test func `an icon is asked for as a project icon, apart from an image at the same path`() throws {
        let store = store()
        store.retainImageAsset(kind: .projectIcon, project: web, path: "my%20logo.png")
        let request = try #require(try sent(store).first)
        #expect(request["kind"] as? String == "project-icon" && request["path"] as? String == "my%20logo.png" && request["project"] as? String == web)
        let key = try #require(request["key"] as? String)
        #expect(key != AssetStore.imageKey(project: web, path: "my%20logo.png"))
        #expect(store.imageAssetState(kind: .projectIcon, project: web, path: "my%20logo.png") == .loading)
        store.handleIncoming(.asset(key: key, mediaType: "image/svg+xml", data: "PHN2Zz4=", missing: false, reqId: nil))
        #expect(store.imageAssetState(kind: .projectIcon, project: web, path: "my%20logo.png") == .unavailable)

        // The turn's end asks again for the images that were missing. An SVG is not one of them.
        store.sentForTesting = []
        store.handleIncoming(.sessionEvent(tabId: "t1", event: .item(.result(id: "r", durationMs: 1, isError: false, stopped: nil))))
        #expect(store.sentForTesting == [])
    }

    @Test func `the images of a project are looked for each time, and a failed look says why`() throws {
        let store = store()
        #expect(store.iconSearch(in: web) == .looking)
        store.findIcons(in: web)
        let first = try #require(try sent(store).first)
        #expect(first["type"] as? String == "project.get" && first["part"] as? String == "icons" && first["project"] as? String == web)
        store.handleIncoming(try JSONDecoder().decode(IncomingMessage.self, from: Data(#"{"type": "project", "project": "\#(web)", "part": "icons", "value": ["logo.png", "app/favicon.ico"]}"#.utf8)))
        #expect(store.iconSearch(in: web) == .found(["logo.png", "app/favicon.ico"]))

        store.findIcons(in: api)
        let reqId = try #require(try sent(store).last?["reqId"] as? String)
        store.handleIncoming(.error(message: "That folder is gone.", detail: nil, reqId: reqId))
        #expect(store.iconSearch(in: api) == .failed("That folder is gone."))
        #expect(store.notice == nil, "the page shows its own error")
        store.findIcons(in: api)
        #expect(store.iconSearch(in: api) == .looking)
        store.findIcons(in: web)
        #expect(store.iconSearch(in: web) == .found(["logo.png", "app/favicon.ico"]), "the last images stay while Comet looks again")
    }

    @Test func `a name the user types saves once, and gives way to another client's only while it is not being typed`() {
        var draft = SettingDraft(saved: "Web")
        #expect(draft.change == nil)
        draft.text = "  Web "
        #expect(draft.change == nil, "spaces around it are no change")
        draft.text = " Site "
        #expect(draft.change == .set("Site"))
        draft.sync(saved: "Site", editing: false)
        #expect(draft.text == "Site" && draft.change == nil)
        draft.text = " "
        #expect(draft.change == .clear)

        // The core has not answered yet, or refused it.
        draft.sync(saved: "Site", editing: false)
        #expect(draft.text == " " && draft.change == .clear)

        draft = SettingDraft(saved: "Web")
        draft.sync(saved: "Other", editing: true)
        #expect(draft.text == "Other", "a field in focus with nothing typed")
        draft.text = "Mine"
        draft.sync(saved: nil, editing: true)
        #expect(draft.text == "Mine" && draft.change == .set("Mine"))
        draft.sync(saved: "Theirs", editing: false)
        #expect(draft.text == "Theirs" && draft.change == nil)
    }
}
