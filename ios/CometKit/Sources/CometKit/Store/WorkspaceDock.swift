import Foundation
import Observation

public enum HomePage: Hashable, Sendable {
    case threads
    case workspace(String)
}

// A closed one opens when it is chosen.
public enum WorkspaceChoice: Equatable, Identifiable, Sendable {
    case open(TabInfo)
    case closed(ProjectSetup)

    public var id: String {
        switch self {
        case .open(let tab): "tab:\(tab.id)"
        case .closed(let setup): "setup:\(setup.id)"
        }
    }
}

public enum DockSlot: Equatable, Identifiable, Sendable {
    case threads(attention: Attention?)
    case workspace(
        tabId: String, key: String, label: String, attention: Attention?, transient: Bool)
    case more(attention: Attention?, overflowCount: Int)

    public var id: String {
        switch self {
        case .threads: "threads"
        case .workspace(let tabId, _, _, _, _): "ws:\(tabId)"
        case .more: "more"
        }
    }
}

public struct DockLayout: Equatable, Sendable {
    public let slots: [DockSlot]
    public let overflowTabIds: [String]

    public var showsBar: Bool { !slots.isEmpty }
    public var hasMore: Bool {
        slots.contains { if case .more = $0 { true } else { false } }
    }
}

@MainActor
@Observable
public final class WorkspaceDockPrefs {
    public nonisolated static let maxPinned = 2
    public nonisolated static let iconChoices = [
        "tray", "arrow.triangle.pull", "ladybug", "checklist", "bolt", "terminal", "sparkles", "folder",
        "square.stack.3d.up", "bubble.left", "pin",
    ]
    private nonisolated static let pinnedStorageKey = "comet.dock.pinned"
    private nonisolated static let iconsStorageKey = "comet.dock.icons"
    private nonisolated static let maxLabelLength = 11

    public private(set) var pinnedKeys: [String]
    public private(set) var customIcons: [String: String]
    // SAFETY: UserDefaults is documented as thread-safe.
    private nonisolated(unsafe) let defaults: UserDefaults

    public nonisolated init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        // Set through the storage, since the observed properties belong to the main actor and this init does not.
        _pinnedKeys = Array((defaults.stringArray(forKey: Self.pinnedStorageKey) ?? []).prefix(Self.maxPinned))
        _customIcons = defaults.dictionary(forKey: Self.iconsStorageKey) as? [String: String] ?? [:]
    }

    public func isPinned(_ key: String) -> Bool {
        pinnedKeys.contains(key)
    }

    // A pin past the cap drops the oldest one.
    public func setPinned(_ key: String, _ pinned: Bool) {
        guard isPinned(key) != pinned else { return }
        if pinned {
            savePinned((pinnedKeys + [key]).suffix(Self.maxPinned))
        } else {
            savePinned(pinnedKeys.filter { $0 != key })
        }
    }

    public func movePinned(fromOffsets: IndexSet, toOffset: Int) {
        let moved = fromOffsets.map { pinnedKeys[$0] }
        var next = pinnedKeys.filter { !moved.contains($0) }
        next.insert(contentsOf: moved, at: toOffset - fromOffsets.count(in: 0..<toOffset))
        savePinned(next)
    }

    public func icon(for key: String) -> String? {
        customIcons[key]
    }

    public func setIcon(_ symbol: String?, for key: String) {
        customIcons[key] = symbol
        defaults.set(customIcons, forKey: Self.iconsStorageKey)
    }

    private func savePinned(_ keys: [String]) {
        pinnedKeys = keys
        defaults.set(keys, forKey: Self.pinnedStorageKey)
    }
}

extension WorkspaceDockPrefs {
    // Not the tab's id, so pins and icons survive closing and reopening the workspace.
    public nonisolated static func workspaceKey(tab: TabInfo, sidebar: DrawnView?) -> String {
        sidebar?.id ?? "\(tab.project)::\(tab.title)"
    }

    public nonisolated static func monogram(for title: String) -> String {
        let words = title.split(whereSeparator: \.isWhitespace)
        let letters = words.count > 1 ? String(words.prefix(2).compactMap(\.first)) : String(words.first?.prefix(2) ?? "")
        return letters.uppercased()
    }

    public nonisolated static func shortLabel(for tab: TabInfo, among all: [TabInfo], projectName: (TabInfo) -> String) -> String {
        if all.contains(where: { $0.id != tab.id && $0.title == tab.title }) { return projectName(tab) }
        guard tab.title.count > maxLabelLength,
            let last = tab.title.split(separator: " ").last, last.count <= maxLabelLength
        else { return tab.title }
        return String(last)
    }

    nonisolated static func highest(_ attentions: [Attention?]) -> Attention? {
        if attentions.contains(.needsYou) { return .needsYou }
        return attentions.contains(.unread) ? .unread : nil
    }

    public func layout(
        workspaces: [TabInfo], active: HomePage, sidebar: (String) -> DrawnView?, projectName: (TabInfo) -> String,
        attention: (String) -> Attention?, threadsAttention: Attention?
    ) -> DockLayout {
        guard !workspaces.isEmpty else { return DockLayout(slots: [], overflowTabIds: []) }

        func slot(_ tab: TabInfo, transient: Bool = false) -> DockSlot {
            .workspace(
                tabId: tab.id, key: Self.workspaceKey(tab: tab, sidebar: sidebar(tab.id)),
                label: Self.shortLabel(for: tab, among: workspaces, projectName: projectName), attention: attention(tab.id),
                transient: transient)
        }

        let threads = DockSlot.threads(attention: threadsAttention)
        guard workspaces.count > Self.maxPinned else {
            return DockLayout(slots: [threads] + workspaces.map { slot($0) }, overflowTabIds: [])
        }

        var shown = pinnedKeys.compactMap { key in
            workspaces.first { Self.workspaceKey(tab: $0, sidebar: sidebar($0.id)) == key }
        }
        let unpinned = workspaces.filter { tab in !shown.contains { $0.id == tab.id } }
        shown += unpinned.prefix(Self.maxPinned - shown.count)

        var transientId: String?
        if case .workspace(let activeId) = active, !shown.contains(where: { $0.id == activeId }),
            let tab = workspaces.first(where: { $0.id == activeId })
        {
            shown[shown.count - 1] = tab
            transientId = activeId
        }

        let overflow = workspaces.map(\.id).filter { id in !shown.contains { $0.id == id } }
        let more = DockSlot.more(attention: Self.highest(overflow.map(attention)), overflowCount: overflow.count)
        return DockLayout(
            slots: [threads] + shown.map { slot($0, transient: $0.id == transientId) } + [more],
            overflowTabIds: overflow)
    }
}
