import Foundation
import Observation

// Each plugin's nodes are their own observed object, so an op in one plugin redraws only the views that read that plugin.
@MainActor
@Observable
public final class PluginTree {
    public private(set) var nodes: [Int: UiNode] = [:]
    public private(set) var revision: Int = 0

    func apply(_ ops: [UiOp], reset: Bool) {
        // Changed in a copy, so a batch is one change to the views.
        var next = reset ? [:] : nodes
        UiNode.applyOps(ops, to: &next)
        nodes = next
        revision += 1
    }
}

@MainActor
@Observable
public final class PluginStore {
    private var trees: [String: PluginTree] = [:]
    public private(set) var layouts: [String: TabLayout] = [:]
    public private(set) var activePanel: [String: String] = [:]
    public private(set) var contributions: [String: PluginContributions] = [:]
    public private(set) var setups: [ProjectSetup] = []
    // The setup each tab opens with, until its first layout comes. Such a tab is a workspace already.
    private var openingSetups: [String: String] = [:]

    nonisolated init() {}

    public func tree(for plugin: String) -> PluginTree {
        if let tree = trees[plugin] { return tree }
        let tree = PluginTree()
        trees[plugin] = tree
        return tree
    }

    public func applyOps(plugin: String, ops: [UiOp], reset: Bool) {
        tree(for: plugin).apply(ops, reset: reset)
    }

    public func markOpening(setup: String, in tabId: String) {
        openingSetups[tabId] = setup
    }

    public func setLayout(tabId: String, layout: TabLayout) {
        openingSetups[tabId] = nil
        if layouts[tabId] != layout { layouts[tabId] = layout }
        if let active = activePanel[tabId], !layout.waits(forPanel: active), !layout.panels.contains(where: { $0.id == active }) {
            activePanel[tabId] = layout.panels.first?.id
        }
    }

    public func showPanel(tabId: String, id: String) {
        if activePanel[tabId] != id { activePanel[tabId] = id }
    }

    public func setContributions(project: String, plugins: PluginContributions) {
        if contributions[project] != plugins { contributions[project] = plugins }
    }

    public func setSetups(_ setups: [ProjectSetup]) {
        if self.setups != setups { self.setups = setups }
    }

    public func prune(keepingTabIds valid: Set<String>) {
        for id in layouts.keys where !valid.contains(id) { layouts[id] = nil }
        for id in activePanel.keys where !valid.contains(id) { activePanel[id] = nil }
        openingSetups = openingSetups.filter { valid.contains($0.key) }
    }

    public func clear() {
        trees = [:]
        layouts = [:]
        activePanel = [:]
        contributions = [:]
        setups = []
        openingSetups = [:]
    }
}

// MARK: - Reads

extension PluginStore {
    public func isWorkspace(_ tabId: String) -> Bool {
        layouts[tabId]?.sidebar != nil || layouts[tabId]?.lateSidebar != nil || openingSetups[tabId] != nil
    }

    func shows(_ setup: ProjectSetup, in tabId: String) -> Bool {
        if openingSetups[tabId] == setup.id { return true }
        guard let sidebar = setup.sidebar, let layout = layouts[tabId] else { return false }
        return layout.sidebar?.id == sidebar || layout.lateSidebar == sidebar
    }

    // A thread with only plugin panels opens as a workspace too, though the lists keep it with the threads.
    public func showsWorkspace(_ tabId: String) -> Bool {
        isWorkspace(tabId) || layouts[tabId]?.panels.isEmpty == false || layouts[tabId]?.latePanels != nil
    }

    public func isEmpty(_ view: DrawnView) -> Bool {
        node(plugin: view.plugin, id: view.root)?.children.isEmpty ?? true
    }

    public func containsMessages(_ view: DrawnView) -> Bool {
        tree(for: view.plugin).nodes.containsType("messages", under: view.root)
    }

    public func visibleCards(for tabId: String) -> [DrawnView] {
        layouts[tabId]?.cards.filter { !isEmpty($0) } ?? []
    }

    public func node(plugin: String, id: Int) -> UiNode? {
        trees[plugin]?.nodes[id]
    }

    public func textContent(plugin: String, id: Int) -> String {
        guard let node = node(plugin: plugin, id: id) else { return "" }
        return (node.text ?? "") + node.children.map { textContent(plugin: plugin, id: $0) }.joined()
    }
}
