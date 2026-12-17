import CometKit
import SwiftUI

// No bar here uses GlassEffectContainer: on iOS 26 a Menu inside one ignores taps on its top row.

struct HomeTopUtilityPill: View {
    @Binding var filter: TabFilterMode
    let onSearch: () -> Void
    let onSettings: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Menu {
                Picker("Filter", selection: $filter) {
                    ForEach(TabFilterMode.allCases, id: \.self) { mode in
                        Text(mode.label).tag(mode)
                    }
                }
            } label: {
                icon("line.3.horizontal.decrease", tint: filter == .all ? CometTheme.fg : CometTheme.accent)
            }
            .accessibilityLabel("Filter")
            button("magnifyingglass", label: "Search", action: onSearch)
            button("gearshape", label: "Settings", action: onSettings)
        }
        .padding(.horizontal, 4)
        .frame(height: 38)
        .cometGlass(in: .capsule, interactive: true)
    }

    private func button(_ name: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) { icon(name, tint: CometTheme.fg) }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel(label)
    }

    private func icon(_ name: String, tint: Color) -> some View {
        Image(systemName: name)
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(tint)
            .frame(width: 36, height: 34)
            .contentShape(Rectangle())
    }
}

struct HomeDockBar: View {
    @Bindable var store: CometStore
    let active: HomePage
    let layout: DockLayout
    let onSelect: (HomePage) -> Void
    let onNewThread: () -> Void
    let onOpenAgent: (String) -> Void
    let onOpenSetup: (String, PluginEntry) -> Void
    let onCustomize: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            if layout.showsBar {
                HStack(spacing: 2) {
                    ForEach(layout.slots) { slot($0) }
                }
                .padding(4)
                .frame(height: 56)
                .cometGlass(in: .capsule, interactive: true)
                trailingButton
            } else {
                Spacer()
                newThreadFAB
            }
        }
    }

    @ViewBuilder
    private func slot(_ slot: DockSlot) -> some View {
        switch slot {
        case .threads(let attention):
            tab(.threads, label: "Threads", attention: attention) { _ in symbol("bubble.left") }
        case .workspace(let tabId, _, let label, let monogram, let icon, let attention, _):
            tab(.workspace(tabId), label: label, attention: attention) { isOn in
                WorkspaceGlyph(icon: icon, monogram: monogram, size: 18, active: isOn)
            }
        case .more(let attention, _):
            moreMenu(attention: attention)
        }
    }

    private func tab(
        _ page: HomePage, label: String, attention: Attention?, @ViewBuilder icon: (Bool) -> some View
    ) -> some View {
        let isOn = active == page
        let glyph = icon(isOn)
        return Button {
            onSelect(page)
        } label: {
            DockCell(label: label, isOn: isOn, attention: isOn ? nil : attention) { glyph }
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
            DockCell(label: "More", isOn: false, attention: attention) { symbol("square.stack.3d.up") }
        }
        .hoverEffect(.highlight)
    }

    @ViewBuilder
    private var trailingButton: some View {
        switch active {
        case .threads:
            newThreadFAB
        case .workspace(let tabId):
            GlassCircleButton(
                systemImage: "bubble.left", label: "Open Agent", size: 54, iconSize: 20,
                action: { onOpenAgent(tabId) }
            )
            .overlay(alignment: .topTrailing) {
                if let attention = store.attention(for: tabId) {
                    AttentionDot(attention: attention)
                        .padding(4)
                        .allowsHitTesting(false)
                }
            }
        }
    }

    private var newThreadFAB: some View {
        Button(action: onNewThread) {
            Image(systemName: "plus")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(.white)
                .frame(width: 54, height: 54)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .glassEffect(.regular.tint(CometTheme.accent).interactive(), in: .circle)
        .accessibilityLabel("New Thread")
    }

    private func symbol(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 18, weight: .medium))
    }
}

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
        case .workspace(let tabId, _, let label, _, _, let attention, _):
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
        let contributions = store.plugins.contributions
            .filter { !$0.value.setups.isEmpty }
            .sorted { $0.key < $1.key }

        Section("More Workspaces") {
            ForEach(overflow, id: \.id) { tab in
                Button {
                    onSelect(.workspace(tab.id))
                } label: {
                    if store.attention(for: tab.id) == .needsYou {
                        Label(tab.title, systemImage: "exclamationmark.circle.fill")
                    } else {
                        Text(tab.title)
                    }
                }
            }
        }
        if !contributions.isEmpty {
            Menu("Open Setup", systemImage: "plus") {
                ForEach(contributions, id: \.key) { project, contribution in
                    ForEach(contribution.setups, id: \.id) { setup in
                        Button(setup.title) { onOpenSetup(project, setup) }
                    }
                }
            }
        }
        Divider()
        Button("Customize Dock…", systemImage: "pin", action: onCustomize)
    }
}

private struct DockCell<Icon: View>: View {
    let label: String
    let isOn: Bool
    let attention: Attention?
    @ViewBuilder let icon: Icon

    var body: some View {
        VStack(spacing: 2) {
            icon
                .frame(width: 28, height: 22)
                .overlay(alignment: .topTrailing) {
                    if let attention { AttentionDot(attention: attention) }
                }
            Text(label)
                .font(.system(size: 10, weight: .semibold))
                .lineLimit(1)
        }
        .padding(.horizontal, 4)
        .frame(maxWidth: .infinity, minHeight: 48)
        .foregroundStyle(isOn ? CometTheme.accent : CometTheme.fg2)
        .background { if isOn { Capsule().fill(CometTheme.fill2) } }
        .contentShape(Capsule())
    }
}
