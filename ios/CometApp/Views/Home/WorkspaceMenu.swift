import CometKit
import SwiftUI

// The phone's switch between Threads and the workspaces. It names every plugin, and one that is not open yet opens when
// it is chosen. The button shows the workspace on screen, and a dot for what waits on the other pages.
struct WorkspaceMenu: View {
    let store: CometStore
    let active: HomePage
    let onSelect: (HomePage) -> Void
    let onOpenSetup: (String, PluginEntry) -> Void

    var body: some View {
        let workspaces = store.allWorkspaceTabs
        let current = workspaces.first { active == .workspace($0.id) }
        let attention = store.attention(awayFrom: active)
        Menu {
            page(.threads, title: "Threads", attention: store.threadsAttention)
            Divider()
            ForEach(store.workspaceChoices) { choice in
                switch choice {
                case .open(let tab):
                    page(.workspace(tab.id), title: title(of: tab, among: workspaces), subtitle: "Open", attention: store.attention(for: tab.id))
                case .closed(let setup):
                    Button(setup.title) { onOpenSetup(setup.project, PluginEntry(id: setup.id, title: setup.title)) }
                        .disabled(!store.connectionState.isConnected)
                }
            }
        } label: {
            glyph(current)
                .foregroundStyle(CometTheme.fg)
                .frame(width: HomeBarMetrics.height, height: HomeBarMetrics.height)
                .contentShape(Circle())
                .cometGlass(in: .circle, interactive: true)
                .overlay(alignment: .topTrailing) {
                    if let attention { AttentionDot(attention: attention) }
                }
        }
        .menuOrder(.fixed)
        .hoverEffect(.highlight)
        .accessibilityLabel("Workspaces")
        .accessibilityValue([current?.title ?? "Threads", attention?.elsewhere].compactMap(\.self).joined(separator: ", "))
    }

    // A toggle, since a picker's rows show no subtitle.
    private func page(_ page: HomePage, title: String, subtitle: String? = nil, attention: Attention?) -> some View {
        Toggle(isOn: Binding(get: { active == page }, set: { _ in onSelect(page) })) {
            AttentionLabel(title: title, subtitle: subtitle, attention: attention)
        }
    }

    @ViewBuilder
    private func glyph(_ tab: TabInfo?) -> some View {
        if let tab {
            WorkspaceGlyph(
                icon: store.dock.icon(for: store.workspaceKey(for: tab)), monogram: WorkspaceDockPrefs.monogram(for: tab.title),
                size: HomeBarMetrics.icon
            )
        } else {
            Image(systemName: "square.stack.3d.up")
                .font(.system(size: HomeBarMetrics.icon, weight: .medium))
        }
    }

    // The same setup can be open in two projects.
    private func title(of tab: TabInfo, among all: [TabInfo]) -> String {
        guard all.contains(where: { $0.id != tab.id && $0.title == tab.title }) else { return tab.title }
        return "\(tab.title), \(store.project(tab.project).name)"
    }
}

// A page in a menu, which draws no dot, so a symbol marks the page that waits.
struct AttentionLabel: View {
    let title: String
    var subtitle: String?
    let attention: Attention?

    var body: some View {
        // Not a Label, since a menu shows the second text under the first only when they stand side by side.
        Text(title)
        if let subtitle { Text(subtitle) }
        switch attention {
        case .needsYou: Image(systemName: "exclamationmark.circle.fill")
        case .unread: Image(systemName: "circlebadge.fill")
        case nil: EmptyView()
        }
    }
}

private extension Attention {
    var elsewhere: String {
        switch self {
        case .needsYou: "Another page needs you"
        case .unread: "Another page has news"
        }
    }
}
