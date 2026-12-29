import CometKit
import SwiftUI

// The dock as the wide layout's sidebar shows it: a segmented switcher under the header.
struct SidebarScopeBar: View {
    @Bindable var store: CometStore
    let active: HomePage
    let layout: DockLayout
    let onSelect: (HomePage) -> Void
    let onOpenSetup: (ProjectSetup) -> Void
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
            segment("Threads", isOn: active == .threads, attention: attention) { onSelect(.threads) }
        case .workspace(.open(let tab), let label, let attention, _):
            segment(label, isOn: active == .workspace(tab.id), attention: attention) { onSelect(.workspace(tab.id)) }
        case .workspace(.closed(let setup), let label, _, _):
            segment(label, isOn: false, attention: nil) { onOpenSetup(setup) }
                .disabled(!store.connectionState.isConnected)
                .accessibilityHint("Opens \(setup.title)")
        case .more(let attention, _):
            moreMenu(attention: attention)
        }
    }

    private func segment(_ label: String, isOn: Bool, attention: Attention?, action: @escaping () -> Void) -> some View {
        Button(action: action) {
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
                store: store, active: active, layout: layout, onSelect: onSelect, onOpenSetup: onOpenSetup, onCustomize: onCustomize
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
    let active: HomePage
    let layout: DockLayout
    let onSelect: (HomePage) -> Void
    let onOpenSetup: (ProjectSetup) -> Void
    let onCustomize: () -> Void

    var body: some View {
        Section("More Workspaces") {
            WorkspaceMenuRows(store: store, choices: layout.overflow, active: active, onSelect: onSelect, onOpenSetup: onOpenSetup)
        }
        Divider()
        Button("Customize Dock…", systemImage: "pin", action: onCustomize)
    }
}
