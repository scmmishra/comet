import Foundation
import Observation
import Synchronization
import Testing
#if canImport(AppKit)
import AppKit
#endif
@testable import CometKit

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(type, from: Data(json.utf8))
}

private func object(_ json: String) throws -> NSDictionary {
    try #require(JSONSerialization.jsonObject(with: Data(json.utf8)) as? NSDictionary)
}

@MainActor
struct UiNodeTests {
    // 1 holds 2 and 3, and 2 holds the text 4.
    private func tree() -> [Int: UiNode] {
        var nodes: [Int: UiNode] = [:]
        UiNode.applyOps([
            .create(id: 1, type: "stack"), .create(id: 2, type: "row"), .create(id: 3, type: "row"), .text(id: 4, text: "Hi"),
            .insert(parent: 2, id: 4, before: nil), .insert(parent: 1, id: 2, before: nil), .insert(parent: 1, id: 3, before: nil),
        ], to: &nodes)
        return nodes
    }

    // A heading over a list of two items.
    private func inbox() -> [Int: UiNode] {
        var nodes: [Int: UiNode] = [:]
        UiNode.applyOps([
            .create(id: 1, type: "stack"), .create(id: 2, type: "text"), .create(id: 3, type: "list"),
            .create(id: 4, type: "item"), .set(id: 4, key: "title", value: .string("José Silva")),
            .set(id: 4, key: "subtitle", value: .string("Billing export times out")),
            .create(id: 5, type: "item"), .set(id: 5, key: "title", value: .string("David Kim")),
            .insert(parent: 1, id: 2, before: nil), .insert(parent: 1, id: 3, before: nil),
            .insert(parent: 3, id: 4, before: nil), .insert(parent: 3, id: 5, before: nil),
        ], to: &nodes)
        return nodes
    }

    @Test(arguments: [("jose", [4]), ("BILLING", [4]), (" kim ", [5]), ("i", [4, 5])])
    func `a search keeps the items whose title or subtitle matches, and all else`(query: String, shown: [Int]) throws {
        let nodes = try #require(inbox().matching(query, under: 1))
        #expect(nodes[1]?.children == [2, 3])
        #expect(nodes[3]?.children == shown)
    }

    @Test func `a search no item matches finds nothing, and an empty one changes nothing`() {
        #expect(inbox().matching("zebra", under: 1) == nil)
        #expect(inbox().matching("  ", under: 1) == inbox())
        #expect(tree().matching("", under: 1) == tree())
    }

    @Test func `every op decodes, and a set without a value clears the prop`() throws {
        let ops = try decode([UiOp].self, """
        [
            {"op":"create","id":1,"type":"stack"},
            {"op":"text","id":2,"text":"Hi"},
            {"op":"set","id":1,"key":"gap","value":4},
            {"op":"set","id":1,"key":"gap"},
            {"op":"insert","parent":1,"id":2},
            {"op":"insert","parent":1,"id":3,"before":2},
            {"op":"remove","parent":1,"id":2}
        ]
        """)
        #expect(ops == [
            .create(id: 1, type: "stack"),
            .text(id: 2, text: "Hi"),
            .set(id: 1, key: "gap", value: .number(4)),
            .set(id: 1, key: "gap", value: .null),
            .insert(parent: 1, id: 2, before: nil),
            .insert(parent: 1, id: 3, before: 2),
            .remove(parent: 1, id: 2),
        ])
        #expect(throws: DecodingError.self) { try decode(UiOp.self, #"{"op":"explode","id":1}"#) }
    }

    @Test func `create, text and insert build the tree`() {
        let nodes = tree()
        #expect(nodes[1]?.type == "stack")
        #expect(nodes[1]?.children == [2, 3])
        #expect(nodes[2]?.parent == 1)
        #expect(nodes[4] == UiNode(type: "#text", text: "Hi", parent: 2))
    }

    @Test func `text and set change a node where it is`() {
        var nodes = tree()
        UiNode.applyOps([.text(id: 4, text: "Bye"), .set(id: 2, key: "label", value: .string("Name"))], to: &nodes)
        #expect(nodes[4]?.text == "Bye")
        #expect(nodes[4]?.parent == 2)
        #expect(nodes[2]?.string("label") == "Name")
        UiNode.applyOps([.set(id: 2, key: "label", value: .null)], to: &nodes)
        #expect(nodes[2]?.string("label") == nil)
    }

    @Test func `insert places a node before its sibling`() {
        var nodes = tree()
        UiNode.applyOps([.create(id: 5, type: "row"), .insert(parent: 1, id: 5, before: 3)], to: &nodes)
        #expect(nodes[1]?.children == [2, 5, 3])
        UiNode.applyOps([.insert(parent: 1, id: 3, before: 2)], to: &nodes)
        #expect(nodes[1]?.children == [3, 2, 5])
    }

    @Test func `a node removed and inserted in one batch moves with its children`() {
        var nodes = tree()
        UiNode.applyOps([.remove(parent: 1, id: 2), .insert(parent: 3, id: 2, before: nil)], to: &nodes)
        #expect(nodes[1]?.children == [3])
        #expect(nodes[3]?.children == [2])
        #expect(nodes[2]?.parent == 3)
        #expect(nodes[2]?.children == [4])
        #expect(nodes[4]?.text == "Hi")
    }

    @Test func `remove drops the whole subtree`() {
        var nodes = tree()
        UiNode.applyOps([.remove(parent: 1, id: 2)], to: &nodes)
        #expect(Set(nodes.keys) == [1, 3])
        #expect(nodes[1]?.children == [3])
    }

    @Test func `the readers parse props and skip incomplete entries`() {
        let node = UiNode(type: "row", props: [
            "onPress": .object(["handler": .number(7)]),
            "badge": .object(["text": .string("Open"), "tint": .string("green")]),
            "items": .array([
                .object(["id": .string("m1"), "text": .string("Hello"), "author": .string("Ana"), "at": .number(12), "kind": .string("note"), "incoming": .bool(true)]),
                .object(["id": .string("m2")]),
            ]),
            "sections": .array([
                .object(["title": .string("a.swift"), "patch": .string("+a"), "label": .string("1"), "note": .string("New")]),
                .object(["title": .string("b.swift")]),
            ]),
        ])
        #expect(node.handler("onPress") == 7)
        #expect(node.handler("onChange") == nil)
        #expect(node.badge == PluginBadge(text: "Open", tint: "green"))
        #expect(node.messageItems == [PluginMessageData(id: "m1", text: "Hello", author: "Ana", at: 12, kind: "note", incoming: true)])
        #expect(node.diffSections == [PluginDiffSection(label: "1", title: "a.swift", note: "New", patch: "+a")])

        let plain = UiNode(type: "row", props: ["badge": .object(["text": .string("Open")])])
        #expect(plain.badge == PluginBadge(text: "Open", tint: "neutral"))
        #expect(plain.messageItems.isEmpty)
        #expect(plain.diffSections.isEmpty)
    }
}

@MainActor
struct PluginStoreTests {
    private func view(_ id: String, root: Int = 1) -> DrawnView {
        DrawnView(id: id, title: id, plugin: "p", root: root)
    }

    private func layout(_ json: String) throws -> TabLayout { try JSONDecoder().decode(TabLayout.self, from: Data(json.utf8)) }

    private func changes(_ read: @escaping () -> Void, after write: () -> Void) -> Bool {
        let changed = Mutex(false)
        withObservationTracking(read) { changed.withLock { $0 = true } }
        write()
        return changed.withLock { $0 }
    }

    @Test func `a reset starts the tree again`() {
        let store = PluginStore()
        let tree = store.tree(for: "p")
        store.applyOps(plugin: "p", ops: [.create(id: 1, type: "stack")], reset: false)
        store.applyOps(plugin: "p", ops: [.create(id: 2, type: "row")], reset: false)
        #expect(Set(tree.nodes.keys) == [1, 2])
        store.applyOps(plugin: "p", ops: [.create(id: 3, type: "row")], reset: true)
        #expect(Set(tree.nodes.keys) == [3])
        #expect(tree.revision == 3)
        #expect(store.tree(for: "p") === tree)
    }

    @Test func `an op redraws only what reads its own plugin`() {
        let store = PluginStore()
        for plugin in ["p", "q"] { store.applyOps(plugin: plugin, ops: [.create(id: 1, type: "stack")], reset: false) }
        let read = { _ = store.node(plugin: "p", id: 1) }
        let write = { (plugin: String) in store.applyOps(plugin: plugin, ops: [.text(id: 1, text: "Hi")], reset: false) }
        #expect(!changes(read, after: { write("q") }))
        #expect(changes(read, after: { write("p") }))
    }

    @Test func `cards with nothing in them are left out`() {
        let store = PluginStore()
        store.applyOps(plugin: "p", ops: [
            .create(id: 1, type: "root"), .create(id: 2, type: "root"), .text(id: 3, text: "Hi"), .insert(parent: 1, id: 3, before: nil),
        ], reset: false)
        store.setLayout(tabId: "t1", layout: TabLayout(cards: [view("full"), view("empty", root: 2), view("missing", root: 9)]))
        #expect(store.visibleCards(for: "t1").map(\.id) == ["full"])
        #expect(store.visibleCards(for: "t2").isEmpty)
    }

    @Test func `a tab with a sidebar is a workspace`() {
        let store = PluginStore()
        store.setLayout(tabId: "t1", layout: TabLayout(sidebar: view("side")))
        store.setLayout(tabId: "t2", layout: TabLayout(panels: [view("a")]))
        #expect(store.isWorkspace("t1"))
        #expect(!store.isWorkspace("t2"))
        #expect(!store.isWorkspace("t3"))
    }

    @Test func `the active panel follows the layout`() {
        let store = PluginStore()
        store.setLayout(tabId: "t1", layout: TabLayout(panels: [view("a"), view("b")]))
        #expect(store.activePanel["t1"] == nil)
        store.showPanel(tabId: "t1", id: "b")
        store.setLayout(tabId: "t1", layout: TabLayout(panels: [view("c"), view("b")]))
        #expect(store.activePanel["t1"] == "b")
        store.setLayout(tabId: "t1", layout: TabLayout(panels: [view("c")]))
        #expect(store.activePanel["t1"] == "c")
        store.setLayout(tabId: "t1", layout: TabLayout())
        #expect(store.activePanel["t1"] == nil)
    }

    @Test func `a tab whose sidebar is late is a workspace from the start, and stays on its panel`() throws {
        let store = PluginStore()
        let late = try layout(#"{"panels": [], "cards": [], "lateSidebar": "side", "latePanels": ["b"]}"#)
        store.setLayout(tabId: "t1", layout: late)
        #expect(store.isWorkspace("t1"))
        store.setLayout(tabId: "t1", layout: TabLayout(sidebar: view("side"), panels: [view("a"), view("b")]))
        store.showPanel(tabId: "t1", id: "b")
        for layout in [late, late] {
            store.setLayout(tabId: "t1", layout: layout)
            #expect(store.isWorkspace("t1"))
            #expect(store.activePanel["t1"] == "b")
        }
        store.setLayout(tabId: "t1", layout: TabLayout(panels: [view("a")]))
        #expect(!store.isWorkspace("t1"))
        #expect(store.activePanel["t1"] == "a")
    }

    @Test func `a tab opens as a workspace with a sidebar or a panel, drawn or late, and is listed as one only with a sidebar`() throws {
        let store = PluginStore()
        for (json, listed, opened) in [
            (#"{"panels": [], "cards": [], "lateSidebar": "side"}"#, true, true),
            (#"{"panels": [], "cards": [], "latePanels": ["a"]}"#, false, true),
            (#"{"panels": [{"id": "a", "title": "A", "plugin": "p", "root": 1}], "cards": []}"#, false, true),
            (#"{"panels": [], "cards": [{"id": "c", "title": "C", "plugin": "p", "root": 1}]}"#, false, false),
        ] {
            store.setLayout(tabId: "t1", layout: try layout(json))
            #expect([store.isWorkspace("t1"), store.showsWorkspace("t1")] == [listed, opened], "\(json)")
        }
    }

    @Test func `text content joins a node's text in order`() {
        let store = PluginStore()
        store.applyOps(plugin: "p", ops: [
            .create(id: 1, type: "text"), .create(id: 2, type: "bold"), .text(id: 3, text: "Hello "), .text(id: 4, text: "there"),
            .insert(parent: 2, id: 4, before: nil), .insert(parent: 1, id: 3, before: nil), .insert(parent: 1, id: 2, before: nil),
        ], reset: false)
        #expect(store.textContent(plugin: "p", id: 1) == "Hello there")
        #expect(store.textContent(plugin: "p", id: 9) == "")
        #expect(store.textContent(plugin: "q", id: 1) == "")
    }

    @Test func `prune drops closed tabs`() {
        let store = PluginStore()
        for id in ["t1", "t2"] {
            store.setLayout(tabId: id, layout: TabLayout(panels: [view("a")]))
            store.showPanel(tabId: id, id: "a")
        }
        store.prune(keepingTabIds: ["t1"])
        #expect(Set(store.layouts.keys) == ["t1"])
        #expect(store.activePanel == ["t1": "a"])
    }

    @Test func `clear drops everything`() {
        let store = PluginStore()
        store.applyOps(plugin: "p", ops: [.create(id: 1, type: "stack")], reset: false)
        store.setLayout(tabId: "t1", layout: TabLayout(panels: [view("a")]))
        store.showPanel(tabId: "t1", id: "a")
        store.setContributions(project: "/p", plugins: PluginContributions(panels: [PluginEntry(id: "a", title: "A")]))
        store.setSetups([ProjectSetup(project: "/p", id: "s", title: "S")])
        store.clear()
        #expect(store.node(plugin: "p", id: 1) == nil)
        #expect(store.layouts.isEmpty)
        #expect(store.activePanel.isEmpty)
        #expect(store.contributions.isEmpty)
        #expect(store.setups.isEmpty)
    }
}

@MainActor
struct PluginMessageTests {
    @Test func `the plugin messages decode`() throws {
        let view = DrawnView(id: "a", title: "A", plugin: "p", root: 1)

        guard case .layout(let layoutTab, let layout) = try decode(IncomingMessage.self, """
        {"type":"layout","tabId":"t1","layout":{"panels":[{"id":"a","title":"A","plugin":"p","root":1}],"cards":[]}}
        """) else { Issue.record("not a layout"); return }
        #expect(layoutTab == "t1")
        #expect(layout == TabLayout(panels: [view]))

        guard case .pluginOps(let plugin, let ops, let reset) = try decode(IncomingMessage.self, """
        {"type":"plugin.ops","plugin":"p","ops":[{"op":"create","id":1,"type":"stack"}],"reset":true}
        """) else { Issue.record("not plugin ops"); return }
        #expect(plugin == "p")
        #expect(ops == [.create(id: 1, type: "stack")])
        #expect(reset == true)

        guard case .panelShow(let panelTab, let panel) = try decode(IncomingMessage.self, """
        {"type":"panel.show","tabId":"t1","id":"a"}
        """) else { Issue.record("not a panel to show"); return }
        #expect(panelTab == "t1")
        #expect(panel == "a")

        guard case .projectPlugins(let project, let plugins) = try decode(IncomingMessage.self, """
        {"type":"project","project":"/p","part":"plugins","value":{"panels":[{"id":"a","title":"A"}],"setups":[],"commands":[{"id":"c","title":"C","input":"Name"}]}}
        """) else { Issue.record("not a project's plugins"); return }
        #expect(project == "/p")
        #expect(plugins == PluginContributions(panels: [PluginEntry(id: "a", title: "A")], commands: [PluginCommand(id: "c", title: "C", input: "Name")]))

        guard case .setups(let setups) = try decode(IncomingMessage.self, """
        {"type":"setups","setups":[{"project":"/p","id":"s","title":"S"},{"project":"/p","id":"t","title":"T","sidebar":"t.list"}]}
        """) else { Issue.record("not setups"); return }
        #expect(setups == [ProjectSetup(project: "/p", id: "s", title: "S"), ProjectSetup(project: "/p", id: "t", title: "T", sidebar: "t.list")])
    }

    @Test func `the plugin messages encode`() throws {
        #expect(try object(OutboundMessage.layoutVisible(tabId: "t1", views: ["s.inbox"])) == ["type": "layout.visible", "tabId": "t1", "views": ["s.inbox"]])
        #expect(try object(OutboundMessage.setupOpen(tabId: "t1", setup: "s.support")) == ["type": "setup.open", "tabId": "t1", "setup": "s.support"])
        #expect(try object(OutboundMessage.panelOpen(tabId: "t1", panel: "s.chat", params: ["id": .string("c1")])) == ["type": "panel.open", "tabId": "t1", "panel": "s.chat", "params": ["id": "c1"]])
        #expect(try object(OutboundMessage.panelClose(tabId: "t1", id: "a")) == ["type": "panel.close", "tabId": "t1", "id": "a"])
        #expect(try object(OutboundMessage.pluginCommand(tabId: "t1", command: "s.find", input: "x")) == ["type": "plugin.command", "tabId": "t1", "command": "s.find", "input": "x"])
        #expect(try object(OutboundMessage.pluginEvent(plugin: "p", handler: 7, args: [.string("x")])) == ["type": "plugin.event", "plugin": "p", "handler": 7, "args": ["x"]])
    }

    @Test func `a field with no value is left out`() throws {
        #expect(try object(OutboundMessage.layoutVisible(tabId: nil, views: ["s.inbox"])) == ["type": "layout.visible", "views": ["s.inbox"]])
        #expect(try object(OutboundMessage.pluginCommand(tabId: "t1", command: "s.find")) == ["type": "plugin.command", "tabId": "t1", "command": "s.find"])
    }
}

@MainActor
struct CometStorePluginTests {
    private let desk = "/Users/me/code/desk"
    private let api = "/Users/me/code/api"
    private let ops = "/Users/me/code/ops"

    // `w1` and `w2` are workspaces. `w2` is the only tab in its project.
    private func store() -> CometStore {
        let store = CometStore(credentials: InMemoryCredentialStore())
        store.sentForTesting = []
        connect(store)
        store.handleIncoming(.tabs(tabs: [
            TabInfo(id: "t1", title: "Fix the login form", project: desk, agent: .claude),
            TabInfo(id: "w1", title: "Support", project: desk, agent: .claude),
            TabInfo(id: "t2", title: "Add tests", project: api, agent: .codex),
            TabInfo(id: "w2", title: "Alerts", project: ops, agent: .claude),
        ], active: "t1"))
        for id in ["w1", "w2"] {
            store.handleIncoming(.layout(tabId: id, layout: TabLayout(sidebar: DrawnView(id: "s.inbox", title: "Inbox", plugin: "s", root: 1))))
        }
        store.sentForTesting = []
        return store
    }

    private func connect(_ store: CometStore) {
        let mac = PairedMac(deviceId: "d", deviceName: "iPhone", hostname: "Mac", host: "mac", ip: nil, port: 7420, serverId: "s")
        store.handleConnectionEvent(.connected(mac: mac, coreVersion: "1.0.0", home: "/Users/me", features: []))
    }

    private func sent(_ store: CometStore) throws -> [NSDictionary] {
        try (store.sentForTesting ?? []).map(object)
    }

    private func savedTabIds(_ message: NSDictionary) -> [String]? {
        (message["tabs"] as? [NSDictionary])?.compactMap { $0["id"] as? String }
    }

    @Test func `workspaces are listed first, and not under their project`() {
        let store = store()
        #expect(store.workspaceTabs.map(\.id) == ["w1", "w2"])
        #expect(store.groupedProjectPaths == [desk, api])
        #expect(store.tabs(inProject: desk).map(\.id) == ["t1"])
        #expect(store.tabs(inProject: ops).isEmpty)
        #expect(store.listedTabs.map(\.id) == ["w1", "w2", "t1", "t2"])
    }

    @Test func `closing a project's tabs keeps its workspaces`() throws {
        let store = store()
        #expect(store.openTabCount(inProject: desk) == 1)
        #expect(store.openTabCount(inProject: ops) == 0)
        store.closeAllTabs(inProject: ops)
        #expect(try sent(store).isEmpty)

        store.closeAllTabs(inProject: desk)
        #expect(store.tabs.map(\.id) == ["w1", "t2", "w2"])
        #expect(store.workspaceTabs.map(\.id) == ["w1", "w2"])
        #expect(try sent(store).map(savedTabIds) == [["w1", "t2", "w2"]])
    }

    @Test func `a setup opens in a new tab the core has saved first`() throws {
        let store = store()
        let id = try #require(store.openSetup(project: api, setupId: "s.support", title: "Support"))
        let tab = try #require(store.tabs.last)
        #expect(store.tabs.map(\.id) == ["t1", "w1", "t2", "w2", id])
        #expect(tab.project == api)
        #expect(tab.title == "Support")
        #expect(store.coreActiveTabId == "t1")

        let messages = try sent(store)
        try #require(messages.count == 2)
        #expect(messages[0]["type"] as? String == "tabs.save")
        #expect(messages[0]["active"] as? String == "t1")
        #expect(savedTabIds(messages[0]) == store.tabs.map(\.id))
        #expect(messages[1] == ["type": "setup.open", "tabId": id, "setup": "s.support"])
    }

    @Test func `a setup is a workspace until its layout arrives without a sidebar`() throws {
        let store = store()
        let panelOnly = try #require(store.openSetup(project: api, setupId: "s.chat", title: "Chat"))
        let withSidebar = try #require(store.openSetup(project: api, setupId: "s.support", title: "Support"))
        #expect(store.plugins.isWorkspace(panelOnly))
        #expect(store.plugins.isWorkspace(withSidebar))
        #expect(store.workspaceTabs.map(\.id) == ["w1", "w2", panelOnly, withSidebar])
        #expect(store.tabs(inProject: api).map(\.id) == ["t2"])

        let view = DrawnView(id: "s.view", title: "View", plugin: "s", root: 1)
        store.plugins.setLayout(tabId: panelOnly, layout: TabLayout(sidebar: nil, panels: [view]))
        store.plugins.setLayout(tabId: withSidebar, layout: TabLayout(sidebar: view))
        #expect(store.workspaceTabs.map(\.id) == ["w1", "w2", withSidebar])
        #expect(store.tabs(inProject: api).map(\.id) == ["t2", panelOnly])
    }

    @Test func `every plugin's workspace is a choice, open or not`() throws {
        let store = store()
        let support = ProjectSetup(project: ops, id: "s.support", title: "Support", sidebar: "s.inbox")
        let reviews = ProjectSetup(project: api, id: "r.reviews", title: "Reviews", sidebar: "r.list")
        let chat = ProjectSetup(project: api, id: "s.chat", title: "Chat")
        let w1 = try #require(store.tabs.first { $0.id == "w1" }), w2 = try #require(store.tabs.first { $0.id == "w2" })
        #expect(store.workspaceChoices == [.open(w1), .open(w2)])

        store.handleIncoming(.setups([reviews, chat, support]))
        #expect(store.workspaceChoices == [.closed(reviews), .open(w1), .open(w2)])

        let id = try #require(store.openSetup(project: api, setupId: reviews.id, title: reviews.title))
        let opened = try #require(store.tabs.last)
        #expect(store.workspaceChoices == [.open(opened), .open(w1), .open(w2)])
        store.handleIncoming(.layout(tabId: id, layout: TabLayout(lateSidebar: "r.list")))
        #expect(store.workspaceChoices == [.open(opened), .open(w1), .open(w2)])
        store.handleIncoming(.layout(tabId: id, layout: TabLayout(sidebar: DrawnView(id: "r.list", title: "Reviews", plugin: "r", root: 1))))
        #expect(store.workspaceChoices == [.open(opened), .open(w1), .open(w2)])

        store.closeTab(id)
        #expect(store.workspaceChoices == [.closed(reviews), .open(w1), .open(w2)])
        store.handleIncoming(.setups([support]))
        store.closeTab("w1")
        #expect(store.workspaceChoices == [.open(w2)])
        store.handleIncoming(.setups([]))
        #expect(store.workspaceChoices == [.open(w2)])
    }

    @Test func `the setups are asked for once per connection, and again when the plugins change`() throws {
        let store = store()
        let ask: NSDictionary = ["type": "setups.get", "project": desk]
        let asks = { try sent(store).filter { $0["type"] as? String == "setups.get" } }
        store.handleIncoming(.tabs(tabs: store.tabs, active: "t1"))
        #expect(try asks().isEmpty)
        store.handleIncoming(.plugins([], problem: nil))
        #expect(try asks() == [ask])

        connect(store)
        store.handleIncoming(.tabs(tabs: [], active: nil))
        #expect(try asks() == [ask])
        store.handleIncoming(.recent(projects: [api]))
        store.handleIncoming(.tabs(tabs: [], active: nil))
        store.handleIncoming(.tabs(tabs: [], active: nil))
        #expect(try asks() == [ask, ["type": "setups.get", "project": api]])
    }

    @Test func `the visible views are sent when they change, and again after a reconnect`() throws {
        let store = store()
        let inbox: NSDictionary = ["type": "layout.visible", "tabId": "w1", "views": ["s.inbox"]]
        let chat: NSDictionary = ["type": "layout.visible", "tabId": "w1", "views": ["s.inbox", "s.chat"]]
        let otherTab: NSDictionary = ["type": "layout.visible", "tabId": "w2", "views": ["s.inbox", "s.chat"]]

        store.setPluginVisible(tabId: "w1", views: ["s.inbox"])
        store.setPluginVisible(tabId: "w1", views: ["s.inbox"])
        #expect(try sent(store) == [inbox])
        store.setPluginVisible(tabId: "w1", views: ["s.inbox", "s.chat"])
        store.setPluginVisible(tabId: "w2", views: ["s.inbox", "s.chat"])
        #expect(try sent(store) == [inbox, chat, otherTab])

        store.sentForTesting = []
        connect(store)
        store.setPluginVisible(tabId: "w2", views: ["s.inbox", "s.chat"])
        #expect(try sent(store) == [otherTab])
    }
}

@MainActor
struct PluginDemoTests {
    @Test func `a review file reads its details from a parsed patch`() throws {
        let patch = """
        diff --git a/old.rb b/new.rb
        similarity index 80%
        rename from old.rb
        rename to new.rb
        --- a/old.rb
        +++ b/new.rb
        @@ -1,3 +1,4 @@
         class Job
        -  wait 30
        +  wait 60
        +  retries 5
         end
        """
        let file = ReviewFile(patchFile: try #require(UnifiedDiff.parse(patch).first))
        #expect(file.path == "new.rb")
        #expect(file.status == "renamed")
        #expect(file.oldPath == "old.rb")
        #expect(file.additions == 2)
        #expect(file.deletions == 1)
    }

    @Test func `the demo lists its plugin workspaces apart from the projects`() {
        let plain = CometStore(credentials: InMemoryCredentialStore())
        plain.enableDemoMode()
        #expect(plain.workspaceTabs.isEmpty)

        let store = CometStore(credentials: InMemoryCredentialStore())
        store.enableDemoMode(plugins: true)
        #expect(store.workspaceTabs.map(\.id) == ["ws-support", "ws-reviews"])
        #expect(store.groupedProjectPaths == plain.groupedProjectPaths)
        for tab in store.workspaceTabs {
            #expect(!store.tabs(inProject: tab.project).contains { $0.id == tab.id })
            #expect(store.plugins.layouts[tab.id]?.panels.isEmpty == false)
            #expect(!store.plugins.visibleCards(for: tab.id).isEmpty)
        }
    }

    @Test func `every plugin icon name maps to a valid symbol and no extra names remain`() throws {
        let catalog = URL(filePath: #filePath)
            .deletingLastPathComponent()
            .appending(path: "../../../../protocol/src/icon-names.ts")
            .standardized
        let source = try String(contentsOf: catalog, encoding: .utf8)
        let names = source.matches(of: #/"([a-z0-9-]+)"/#).map { String($0.output.1) }
        #expect(names.count == 165)
        #expect(Set(PluginIcons.symbols.keys) == Set(names))
        #if canImport(AppKit)
        let invalid = PluginIcons.symbols.filter { NSImage(systemSymbolName: $0.value, accessibilityDescription: nil) == nil }
        #expect(invalid.isEmpty, "Invalid SF Symbols: \(invalid)")
        #endif
    }

    @Test func `containsMessages detects nested messages nodes and tolerates cycles`() {
        let plugins = PluginStore()
        plugins.applyOps(plugin: "p", ops: [
            .create(id: 1, type: "stack"),
            .create(id: 2, type: "messages"),
            .insert(parent: 1, id: 2, before: nil),
            .create(id: 3, type: "list"),
            .create(id: 4, type: "item"),
            .insert(parent: 3, id: 4, before: nil),
        ], reset: true)
        #expect(plugins.containsMessages(DrawnView(id: "a", title: "Chat", plugin: "p", root: 1)))
        #expect(!plugins.containsMessages(DrawnView(id: "b", title: "List", plugin: "p", root: 3)))

        var cyclic: [Int: UiNode] = [
            1: UiNode(type: "stack", children: [2]),
            2: UiNode(type: "stack", children: [1]),
        ]
        #expect(!cyclic.containsType("messages", under: 1))
        cyclic[2]?.children.append(3)
        cyclic[3] = UiNode(type: "messages")
        #expect(cyclic.containsType("messages", under: 1))
    }

    @Test func `asset store caches, deduplicates, evicts LRU, honors missing TTL, and resets pending`() {
        let store = AssetStore()
        let t0 = Date(timeIntervalSince1970: 100)
        #expect(store.needsFetch(key: "a", now: t0))
        #expect(store.retain(request: request("a"), now: t0) == [request("a")])
        #expect(!store.needsFetch(key: "a", now: t0))
        store.release(key: "a")
        store.resetPending(now: t0)
        #expect(store.needsFetch(key: "a", now: t0))

        store.receive(key: "a", mediaType: "image/png", data: "YQ==", missing: false, now: t0)
        #expect(store.attachment(forKey: "a") == ImageAttachment(mediaType: "image/png", data: "YQ=="))
        #expect(!store.needsFetch(key: "a", now: t0))

        store.receive(key: "m", mediaType: nil, data: nil, missing: true, now: t0)
        #expect(store.isMissing(forKey: "m"))
        #expect(!store.needsFetch(key: "m", now: t0.addingTimeInterval(1)))
        #expect(store.needsFetch(key: "m", now: t0.addingTimeInterval(AssetStore.missingTTL + 0.1)))

        store.receive(key: "bmp", mediaType: "image/bmp", data: "Qk0=", missing: false, now: t0)
        #expect(store.attachment(forKey: "bmp") == ImageAttachment(mediaType: "image/bmp", data: "Qk0="))
        store.receive(key: "ico", mediaType: "image/x-icon", data: "AAAB", missing: false, now: t0)
        #expect(store.attachment(forKey: "ico") == ImageAttachment(mediaType: "image/x-icon", data: "AAAB"))

        store.receive(key: "bad", mediaType: "image/svg+xml", data: "PHN2Zz4=", missing: false, now: t0)
        #expect(store.attachment(forKey: "bad") == nil)
        #expect(store.isMissing(forKey: "bad"))
        #expect(!store.needsFetch(key: "bad", now: t0.addingTimeInterval(AssetStore.missingTTL * 2)), "an image the phone cannot draw is not fetched again")
        #expect(store.retryMissing(force: true, now: t0).isEmpty && !store.needsFetch(key: "bad", now: t0))

        // True LRU: touching k0 keeps it alive when the cap overflows.
        store.clear()
        for i in 0..<AssetStore.maxReady {
            store.receive(key: "k\(i)", mediaType: "image/png", data: "YQ==", missing: false, now: t0)
        }
        #expect(store.attachment(forKey: "k0") != nil)
        store.receive(key: "kNew", mediaType: "image/png", data: "YQ==", missing: false, now: t0)
        #expect(store.attachment(forKey: "k0") != nil)
        #expect(store.attachment(forKey: "k1") == nil)
        #expect(store.attachment(forKey: "kNew") != nil)

        // Byte budget evicts old entries even below maxReady.
        store.clear()
        let big = String(repeating: "A", count: AssetStore.maxBytes / 2 + 1)
        store.receive(key: "big1", mediaType: "image/png", data: big, missing: false, now: t0)
        store.receive(key: "big2", mediaType: "image/png", data: big, missing: false, now: t0)
        #expect(store.attachment(forKey: "big1") == nil)
        #expect(store.attachment(forKey: "big2") != nil)
    }

    private func request(_ key: String) -> AssetRequest {
        AssetRequest(key: key, project: "/p", path: "\(key).png")
    }

    private func fill(_ store: AssetStore, _ key: String, data: String = "YQ==") {
        store.receive(key: key, mediaType: "image/png", data: data, missing: false)
    }

    @Test func `an asset's generation grows with each image received`() throws {
        let store = AssetStore()
        #expect(store.generation(forKey: "a") == nil)
        _ = store.retain(request: request("a"))
        #expect(store.generation(forKey: "a") == nil)
        store.release(key: "a")
        fill(store, "a")
        let first = try #require(store.generation(forKey: "a"))
        fill(store, "a")
        #expect(try #require(store.generation(forKey: "a")) > first)
        store.receive(key: "m", mediaType: nil, data: nil, missing: true)
        #expect(store.generation(forKey: "m") == nil)
        for i in 0..<AssetStore.maxReady { fill(store, "k\(i)") }
        #expect(store.generation(forKey: "a") == nil)
    }

    @Test func `an image that does not decode gives its bytes back, and is not fetched again until a clear`() {
        let store = AssetStore()
        let half = String(repeating: "A", count: AssetStore.maxBytes / 2)
        _ = store.retain(request: request("bad"))
        fill(store, "bad", data: half)
        store.markUndecodable(key: "bad")
        #expect(store.isMissing(forKey: "bad"))
        #expect(!store.needsFetch(key: "bad", now: Date().addingTimeInterval(AssetStore.missingTTL * 2)))
        #expect(store.retryMissing(force: true).isEmpty)
        #expect(!store.needsFetch(key: "bad"))
        #expect(store.resetPending().isEmpty)
        #expect(!store.needsFetch(key: "bad"))
        #expect(store.isMissing(forKey: "bad"))
        fill(store, "b", data: half)
        fill(store, "c", data: half)
        #expect(store.attachment(forKey: "b") != nil)
        #expect(store.attachment(forKey: "c") != nil)
        store.clear()
        #expect(store.needsFetch(key: "bad"))
    }

    // AssetDemand and ReviewView hold what they show this way.
    @Test func `a task that waits on a silent stream holds until it is cancelled, then runs its defer`() async {
        let store = AssetStore()
        let (started, start) = AsyncStream<Void>.makeStream()
        var held = false
        let task = Task {
            _ = store.retain(request: request("a"))
            held = true
            defer {
                store.release(key: "a")
                held = false
            }
            start.finish()
            let hold = AsyncStream<Void> { _ in }
            for await _ in hold {}
        }
        for await _ in started {}
        for _ in 0..<10 { await Task.yield() }
        #expect(held)
        task.cancel()
        await task.value
        #expect(!held)
    }

    @Test func `a retained image outlives the count cap until its last release`() {
        let store = AssetStore()
        #expect(store.retain(request: request("live")) == [request("live")])
        #expect(store.retain(request: request("live")).isEmpty)
        fill(store, "live")
        for i in 0..<AssetStore.maxReady { fill(store, "k\(i)") }
        #expect(store.generation(forKey: "live") != nil)
        #expect(store.generation(forKey: "k0") == nil)

        store.release(key: "live")
        fill(store, "next")
        #expect(store.generation(forKey: "live") != nil)
        store.release(key: "live")
        fill(store, "last")
        #expect(store.generation(forKey: "live") == nil)
        store.release(key: "live")
    }

    @Test func `retained images pass the byte cap until one is released`() {
        let store = AssetStore()
        let big = String(repeating: "A", count: AssetStore.maxBytes / 2 + 1)
        for key in ["a", "b"] {
            _ = store.retain(request: request(key))
            fill(store, key, data: big)
        }
        #expect(store.generation(forKey: "a") != nil)
        #expect(store.generation(forKey: "b") != nil)
        store.release(key: "b")
        #expect(store.generation(forKey: "a") != nil)
        #expect(store.generation(forKey: "b") == nil)
    }

    @Test func `asset requests go out one at a time and skip a released one`() {
        let store = AssetStore()
        #expect(AssetStore.maxInFlight == 1)
        #expect(store.retain(request: request("a")) == [request("a")])
        for key in ["b", "c", "d"] { #expect(store.retain(request: request(key)).isEmpty) }
        store.release(key: "b")
        #expect(store.receive(key: "a", mediaType: "image/png", data: "YQ==", missing: false) == [request("c")])
        #expect(store.receive(key: "c", mediaType: nil, data: nil, missing: true) == [request("d")])
        #expect(store.receive(key: "d", mediaType: "image/png", data: "YQ==", missing: false).isEmpty)
    }

    @Test func `a missing asset is asked for again after its wait, or at once when forced`() {
        let store = AssetStore()
        let t0 = Date(timeIntervalSince1970: 100)
        _ = store.retain(request: request("a"), now: t0)
        store.receive(key: "a", mediaType: nil, data: nil, missing: true, now: t0)
        store.receive(key: "unwanted", mediaType: nil, data: nil, missing: true, now: t0)
        #expect(store.retryMissing(force: false, now: t0.addingTimeInterval(1)).isEmpty)
        #expect(store.isMissing(forKey: "a"))
        let later = t0.addingTimeInterval(AssetStore.missingTTL)
        #expect(store.retryMissing(force: false, now: later) == [request("a")])
        #expect(!store.isMissing(forKey: "a"))
        store.receive(key: "a", mediaType: nil, data: nil, missing: true, now: later)
        #expect(store.retryMissing(force: true, now: later) == [request("a")])
    }

    @Test func `a reset asks again for each wanted asset that has no image`() {
        let store = AssetStore()
        let t0 = Date(timeIntervalSince1970: 100)
        for key in ["ready", "gone", "c", "b"] { _ = store.retain(request: request(key), now: t0) }
        store.receive(key: "ready", mediaType: "image/png", data: "YQ==", missing: false, now: t0)
        #expect(store.receive(key: "gone", mediaType: nil, data: nil, missing: true, now: t0) == [request("c")])

        #expect(store.resetPending(now: t0) == [request("b")])
        #expect(!store.isMissing(forKey: "gone"))
        #expect(store.generation(forKey: "ready") != nil)
        #expect(store.receive(key: "b", mediaType: "image/png", data: "YQ==", missing: false, now: t0) == [request("c")])
        #expect(store.receive(key: "c", mediaType: "image/png", data: "YQ==", missing: false, now: t0) == [request("gone")])
    }

    @Test func `retain while unable to fetch records demand without entering pending`() throws {
        let store = AssetStore()
        #expect(store.retain(request: request("offline"), canFetch: false).isEmpty)
        #expect(store.needsFetch(key: "offline"))
        #expect(store.ready(forKey: "offline") == nil)
        #expect(store.resetPending() == [request("offline")])
        store.receive(key: "offline", mediaType: "image/png", data: "YQ==", missing: false)
        let ready = try #require(store.ready(forKey: "offline"))
        #expect(ready.attachment == ImageAttachment(mediaType: "image/png", data: "YQ=="))
        #expect(ready.generation == store.generation(forKey: "offline"))
    }
}
