import CometKit
import SwiftUI

// The phone's switch between Threads and the open workspaces. It shows the workspace on screen, and a dot for what
// waits on the other pages.
struct WorkspaceMenu: View {
    @Bindable var store: CometStore
    let active: HomePage
    let onSelect: (HomePage) -> Void
    let onOpenSetup: (String, PluginEntry) -> Void

    var body: some View {
        let workspaces = store.allWorkspaceTabs
        let current = workspaces.first { active == .workspace($0.id) }
        let attention = store.attention(awayFrom: active)
        Menu {
            Picker("Page", selection: Binding(get: { active }, set: { onSelect($0) })) {
                AttentionLabel(title: "Threads", attention: store.threadsAttention)
                    .tag(HomePage.threads)
                ForEach(workspaces) { tab in
                    AttentionLabel(title: title(of: tab, among: workspaces), attention: store.attention(for: tab.id))
                        .tag(HomePage.workspace(tab.id))
                }
            }
            OpenSetupMenu(store: store, onOpenSetup: onOpenSetup)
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
        .hoverEffect(.highlight)
        .accessibilityLabel("Workspaces")
        .accessibilityValue([current?.title ?? "Threads", attention?.elsewhere].compactMap(\.self).joined(separator: ", "))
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
    let attention: Attention?

    var body: some View {
        switch attention {
        case .needsYou: Label(title, systemImage: "exclamationmark.circle.fill")
        case .unread: Label(title, systemImage: "circlebadge.fill")
        case nil: Text(title)
        }
    }
}

struct OpenSetupMenu: View {
    let store: CometStore
    let onOpenSetup: (String, PluginEntry) -> Void

    var body: some View {
        let contributions = store.plugins.contributions
            .filter { !$0.value.setups.isEmpty }
            .sorted { $0.key < $1.key }
        if !contributions.isEmpty {
            Menu("Open Setup", systemImage: "plus") {
                ForEach(contributions, id: \.key) { project, contribution in
                    ForEach(contribution.setups, id: \.id) { setup in
                        Button(setup.title) { onOpenSetup(project, setup) }
                    }
                }
            }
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
