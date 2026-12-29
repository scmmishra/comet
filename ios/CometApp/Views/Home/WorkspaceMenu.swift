import CometKit
import SwiftUI

// The phone's switch between Threads and the workspaces. The button shows the workspace on screen, and a dot for what
// waits on the other pages.
struct WorkspaceMenu: View {
    let store: CometStore
    let active: HomePage
    let onSelect: (HomePage) -> Void
    let onOpenSetup: (ProjectSetup) -> Void

    var body: some View {
        let current = store.allWorkspaceTabs.first { active == .workspace($0.id) }
        let attention = store.attention(awayFrom: active)
        Menu {
            WorkspacePageToggle(isOn: active == .threads, title: "Threads", attention: store.threadsAttention) { onSelect(.threads) }
            Divider()
            WorkspaceMenuRows(store: store, choices: store.workspaceChoices, active: active, onSelect: onSelect, onOpenSetup: onOpenSetup)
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

    @ViewBuilder
    private func glyph(_ tab: TabInfo?) -> some View {
        if let tab {
            WorkspaceGlyph(
                icon: store.dock.icon(for: store.workspaceKey(for: .open(tab))), monogram: WorkspaceDockPrefs.monogram(for: tab.title),
                size: HomeBarMetrics.icon
            )
        } else {
            Image(systemName: "square.stack.3d.up")
                .font(.system(size: HomeBarMetrics.icon, weight: .medium))
        }
    }
}

// Workspaces in a menu. One that is not open yet opens when it is chosen.
struct WorkspaceMenuRows: View {
    let store: CometStore
    let choices: [WorkspaceChoice]
    let active: HomePage
    let onSelect: (HomePage) -> Void
    let onOpenSetup: (ProjectSetup) -> Void

    var body: some View {
        ForEach(choices) { choice in
            switch choice {
            case .open(let tab):
                let page = HomePage.workspace(tab.id)
                WorkspacePageToggle(isOn: active == page, title: title(of: tab), subtitle: "Open", attention: store.attention(for: tab.id)) {
                    onSelect(page)
                }
            case .closed(let setup):
                Button(setup.title) { onOpenSetup(setup) }
                    .disabled(!store.connectionState.isConnected)
            }
        }
    }

    // The same setup can be open in two projects.
    private func title(of tab: TabInfo) -> String {
        guard store.allWorkspaceTabs.contains(where: { $0.id != tab.id && $0.title == tab.title }) else { return tab.title }
        return "\(tab.title), \(store.project(tab.project).name)"
    }
}

// A page that is open. A toggle, since a picker's rows show no subtitle.
private struct WorkspacePageToggle: View {
    let isOn: Bool
    let title: String
    var subtitle: String?
    let attention: Attention?
    let onSelect: () -> Void

    var body: some View {
        Toggle(isOn: Binding(get: { isOn }, set: { _ in onSelect() })) {
            AttentionLabel(title: title, subtitle: subtitle, attention: attention)
        }
    }
}

// A page in a menu, which draws no dot, so a symbol marks the page that waits.
private struct AttentionLabel: View {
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
