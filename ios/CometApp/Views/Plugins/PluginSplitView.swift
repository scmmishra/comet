import CometKit
import SwiftUI

struct PluginSplitView: View {
    private static let spaceButton: CGFloat = 44
    private static let iconButton: CGFloat = 32
    private static let headerInset: CGFloat = 14

    @Bindable var store: CometStore
    let tabId: String
    let panels: [DrawnView]
    let activePanel: DrawnView
    let covered: Bool
    let focusComposer: Bool
    let viewing: ImageGallery?
    let scrolledTo: ScrollPosition?
    let jumpToEnd: Duration?
    let leading: ThreadHeader.Leading
    let spaceShown: Bool
    let onSelectPanel: (String) -> Void
    let onClosePanel: (String) -> Void
    let onOpenSheet: (ActiveSheet) -> Void

    @State private var maximized = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            if maximized {
                panelPane(showLeading: true)
            } else {
                HStack(spacing: 0) {
                    agentPane
                    CometTheme.separator.frame(width: 0.5).ignoresSafeArea()
                    panelPane(showLeading: false)
                }
            }
        }
        // Find in Thread needs the thread beside the panel.
        .onChange(of: store.finder.asks) {
            if maximized, store.finder.tabId == tabId { toggleMaximize() }
        }
    }

    // MARK: - Panes

    // No spaceShown, so the thread's header leaves the Space button to the panel's, at the window's edge.
    private var agentPane: some View {
        ThreadView(
            store: store, tabId: tabId, covered: covered, focusComposer: focusComposer, viewing: viewing, scrolledTo: scrolledTo,
            jumpToEnd: jumpToEnd, leading: leading, spaceShown: nil, showsHeader: true, onOpenSheet: onOpenSheet
        )
        .linksOpenTargets()
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func panelPane(showLeading: Bool) -> some View {
        ScrollView {
            PluginView(view: activePanel, store: store, project: store.tabs.first { $0.id == tabId }?.project)
                .padding(.horizontal, ThreadMetrics.inset)
                .padding(.vertical, 12)
        }
        .defaultScrollAnchor(store.plugins.containsMessages(activePanel) ? .bottom : .top)
        // Each panel starts at its own top instead of the last one's scroll offset.
        .id(activePanel.id)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CometTheme.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) { header(showLeading: showLeading) }
    }

    // MARK: - Header

    private func header(showLeading: Bool) -> some View {
        HStack(spacing: 10) {
            if showLeading { leadingButtons }
            panelTabs
            trailingButtons
        }
        .padding(.horizontal, Self.headerInset)
        .padding(.top, 4)
        .padding(.bottom, 8)
        .background { GroundFade(edge: .top) }
    }

    @ViewBuilder private var leadingButtons: some View {
        if case .sidebar(let action, _) = leading {
            GlassCircleButton(systemImage: "sidebar.left", label: "Show Sidebar", action: action)
        }
        GlassCircleButton(systemImage: "rectangle.split.2x1", label: "Show Split View", action: { toggleMaximize() })
            .overlay(alignment: .topTrailing) {
                if let attention = store.attention(for: tabId) { AttentionDot(attention: attention) }
            }
    }

    private var panelTabs: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 4) {
                ForEach(panels) { panelTab($0) }
            }
        }
        .scrollIndicators(.hidden)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func panelTab(_ panel: DrawnView) -> some View {
        let isActive = panel.id == activePanel.id
        return Button { onSelectPanel(panel.id) } label: {
            Text(panel.title)
                .lineLimit(1)
                .cometFont(13, weight: isActive ? .semibold : .medium)
                .foregroundStyle(isActive ? CometTheme.fg : CometTheme.fg2)
                .padding(.horizontal, 11)
                .padding(.vertical, 6)
                .background(isActive ? CometTheme.fill2 : .clear, in: Capsule())
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityAddTraits(isActive ? .isSelected : [])
    }

    private var trailingButtons: some View {
        HStack(spacing: 6) {
            if !maximized {
                iconButton("arrow.up.left.and.arrow.down.right", label: "Maximize Panel", action: toggleMaximize)
            }
            iconButton("xmark", label: "Close \(activePanel.title)") { onClosePanel(activePanel.id) }
            spaceButton
        }
    }

    private func iconButton(_ systemImage: String, label: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(CometTheme.fg2)
                .frame(width: Self.iconButton, height: Self.iconButton)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel(label)
    }

    private var spaceButton: some View {
        Button { onOpenSheet(.space(tabId: tabId)) } label: {
            Image(systemName: "sidebar.right")
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(CometTheme.fg)
                .frame(width: Self.spaceButton, height: Self.spaceButton)
                .background(spaceShown ? CometTheme.fill2 : .clear, in: Circle())
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .cometGlass(in: .circle, interactive: true)
        .hoverEffect(.highlight)
        .accessibilityLabel("Space Details")
        .accessibilityAddTraits(spaceShown ? .isSelected : [])
    }

    private func toggleMaximize() {
        withAnimation(reduceMotion ? .easeOut(duration: 0.18) : .snappy(duration: 0.28)) { maximized.toggle() }
    }
}
