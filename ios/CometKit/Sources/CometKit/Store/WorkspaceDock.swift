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

    public var title: String {
        switch self {
        case .open(let tab): tab.title
        case .closed(let setup): setup.title
        }
    }

    public var project: String {
        switch self {
        case .open(let tab): tab.project
        case .closed(let setup): setup.project
        }
    }

    public var tabId: String? {
        if case .open(let tab) = self { tab.id } else { nil }
    }
}

public enum DockSlot: Equatable, Identifiable, Sendable {
    case threads(attention: Attention?)
    case workspace(WorkspaceChoice, label: String, attention: Attention?, transient: Bool)
    case more(attention: Attention?, overflowCount: Int)

    public var id: String {
        switch self {
        case .threads: "threads"
        case .workspace(let choice, _, _, _): choice.id
        case .more: "more"
        }
    }
}

public struct DockLayout: Equatable, Sendable {
    public let slots: [DockSlot]
    public let overflow: [WorkspaceChoice]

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
    // Not the tab's id, so pins and icons hold while the workspace is closed.
    public nonisolated static func workspaceKey(for choice: WorkspaceChoice, sidebar: String?) -> String {
        sidebar ?? "\(choice.project)::\(choice.title)"
    }

    public nonisolated static func monogram(for title: String) -> String {
        let words = title.split(whereSeparator: \.isWhitespace)
        let letters = words.count > 1 ? String(words.prefix(2).compactMap(\.first)) : String(words.first?.prefix(2) ?? "")
        return letters.uppercased()
    }

    public nonisolated static func shortLabel(
        for choice: WorkspaceChoice, among all: [WorkspaceChoice], projectName: (String) -> String
    ) -> String {
        let title = choice.title
        if all.contains(where: { $0.id != choice.id && $0.title == title }) { return projectName(choice.project) }
        guard title.count > maxLabelLength, let last = title.split(separator: " ").last, last.count <= maxLabelLength
        else { return title }
        return String(last)
    }

    nonisolated static func highest(_ attentions: [Attention?]) -> Attention? {
        if attentions.contains(.needsYou) { return .needsYou }
        return attentions.contains(.unread) ? .unread : nil
    }

    public func layout(
        workspaces: [WorkspaceChoice], active: HomePage, key: (WorkspaceChoice) -> String, projectName: (String) -> String,
        attention: (String) -> Attention?, threadsAttention: Attention?
    ) -> DockLayout {
        guard !workspaces.isEmpty else { return DockLayout(slots: [], overflow: []) }

        func slot(_ choice: WorkspaceChoice, transient: Bool = false) -> DockSlot {
            .workspace(
                choice, label: Self.shortLabel(for: choice, among: workspaces, projectName: projectName),
                attention: choice.tabId.flatMap(attention), transient: transient)
        }

        let threads = DockSlot.threads(attention: threadsAttention)
        guard workspaces.count > Self.maxPinned else {
            return DockLayout(slots: [threads] + workspaces.map { slot($0) }, overflow: [])
        }

        var shown = pinnedKeys.compactMap { pin in workspaces.first { key($0) == pin } }
        let unpinned = workspaces.filter { !shown.contains($0) }
        let openFirst = unpinned.filter { $0.tabId != nil } + unpinned.filter { $0.tabId == nil }
        shown += openFirst.prefix(Self.maxPinned - shown.count)

        var transientId: String?
        if case .workspace(let activeId) = active, !shown.contains(where: { $0.tabId == activeId }),
            let choice = workspaces.first(where: { $0.tabId == activeId })
        {
            shown[shown.count - 1] = choice
            transientId = choice.id
        }

        let overflow = workspaces.filter { !shown.contains($0) }
        let waiting = Self.highest(overflow.compactMap(\.tabId).map(attention))
        return DockLayout(
            slots: [threads] + shown.map { slot($0, transient: $0.id == transientId) }
                + [.more(attention: waiting, overflowCount: overflow.count)],
            overflow: overflow)
    }
}
