import CometKit
import SwiftUI

// The dock as the wide layout's sidebar shows it: a segmented switcher under the header.
struct SidebarScopeBar: View {
    @Bindable var store: CometStore
    let active: HomePage
    let layout: DockLayout
    let onSelect: (HomePage) -> Void
    let onOpenSetup: (String, PluginEntry) -> Void
    let onCustomize: () -> Void

    var body: some View {
        if layout.showsBar {
            HStack(spacing: 2) {
                ForEach(layout.slots) { slot($0) }
            }
            .padding(3)
            .frame(height: 36)
            .background(CometTheme.fill, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        }
    }

    @ViewBuilder
    private func slot(_ slot: DockSlot) -> some View {
        switch slot {
        case .threads(let attention):
            segment(.threads, label: "Threads", attention: attention)
        case .workspace(let tabId, _, let label, let attention, _):
            segment(.workspace(tabId), label: label, attention: attention)
        case .more(let attention, _):
            moreMenu(attention: attention)
        }
    }

    private func segment(_ page: HomePage, label: String, attention: Attention?) -> some View {
        let isOn = active == page
        return Button {
            onSelect(page)
        } label: {
            HStack(spacing: 4) {
                Text(label)
                    .lineLimit(1)
                if let attention, !isOn { dot(attention) }
            }
            .cometFont(12.5, weight: isOn ? .semibold : .medium)
            .foregroundStyle(isOn ? CometTheme.fg : CometTheme.fg2)
            .padding(.horizontal, 6)
            .frame(maxWidth: .infinity, minHeight: 30)
            .background(isOn ? CometTheme.card2 : .clear, in: RoundedRectangle(cornerRadius: 8.5, style: .continuous))
            .shadow(color: isOn ? .black.opacity(0.14) : .clear, radius: 2, y: 1)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }

    private func moreMenu(attention: Attention?) -> some View {
        Menu {
            DockMoreMenuContent(
                store: store, layout: layout, onSelect: onSelect, onOpenSetup: onOpenSetup, onCustomize: onCustomize
            )
        } label: {
            Image(systemName: "ellipsis")
                .cometFont(12.5, weight: .medium)
                .foregroundStyle(CometTheme.fg2)
                .frame(width: 34, height: 30)
                .overlay(alignment: .topTrailing) {
                    if let attention { dot(attention).padding(4) }
                }
                .contentShape(Rectangle())
        }
        .hoverEffect(.highlight)
        .accessibilityLabel("More")
    }

    private func dot(_ attention: Attention) -> some View {
        Circle()
            .fill(attention == .needsYou ? CometTheme.amber : CometTheme.accent)
            .frame(width: 6, height: 6)
    }
}

private struct DockMoreMenuContent: View {
    let store: CometStore
    let layout: DockLayout
    let onSelect: (HomePage) -> Void
    let onOpenSetup: (String, PluginEntry) -> Void
    let onCustomize: () -> Void

    var body: some View {
        let workspaces = store.allWorkspaceTabs
        let overflow = layout.overflowTabIds.compactMap { id in workspaces.first { $0.id == id } }

        Section("More Workspaces") {
            ForEach(overflow, id: \.id) { tab in
                Button {
                    onSelect(.workspace(tab.id))
                } label: {
                    AttentionLabel(title: tab.title, attention: store.attention(for: tab.id))
                }
            }
        }
        OpenSetupMenu(store: store, onOpenSetup: onOpenSetup)
        Divider()
        Button("Customize Dock…", systemImage: "pin", action: onCustomize)
    }
}

private struct OpenSetupMenu: View {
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
