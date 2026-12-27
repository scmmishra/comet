import CometKit
import SwiftUI

struct PluginWorkspaceView: View {
    private enum Page: Hashable {
        case agent
        case panel(String)
    }

    // The header sits where ThreadHeader does, so it stays still when the thread gives way to a workspace.
    private static let button: CGFloat = 44
    private static let pillButton = CGSize(width: 42, height: 40)
    private static let pillPadding: CGFloat = 2
    private static let gap: CGFloat = 10
    private static let wideSides = pillButton.width * 2 + pillPadding * 2 + gap
    private static let headerInset: CGFloat = 14
    private static let hudLinger: Duration = .seconds(1.1)

    @Bindable var store: CometStore
    let tabId: String
    let covered: Bool
    var focusComposer: Bool = false
    var viewing: ImageGallery? = nil
    var scrolledTo: ScrollPosition? = nil
    var jumpToEnd: Duration? = nil
    let leading: ThreadHeader.Leading
    var spaceShown: Bool? = nil
    var splitAvailable: Bool = false
    var extraVisibleIds: [String] = []
    let onOpenSheet: (ActiveSheet) -> Void

    @State private var page: Page?
    @State private var hudVisible = false
    @State private var hudTask: Task<Void, Never>?
    @State private var pendingCommand: PluginCommand?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var tab: TabInfo? { store.tabs.first { $0.id == tabId } }
    private var session: TabSessionState { store.session(for: tabId) }
    private var panels: [DrawnView] { store.plugins.layouts[tabId]?.panels ?? [] }
    private var pages: [Page] { [.agent] + panels.map { .panel($0.id) } }
    private var currentPage: Page { page.flatMap { pages.contains($0) ? $0 : nil } ?? .agent }
    private var activePanel: DrawnView? { panels.first { .panel($0.id) == currentPage } }
    private var splitPanel: DrawnView? { splitAvailable ? activePanel ?? panels.first : nil }
    private var agentNeedsYou: Bool { session.pendingPermission != nil || session.pendingQuestion != nil }

    private var visibleIds: [String] {
        var ids = extraVisibleIds
        if let shown = splitPanel ?? activePanel { ids.append(shown.id) }
        if spaceShown == true { ids += store.plugins.visibleCards(for: tabId).map(\.id) }
        return ids
    }

    var body: some View {
        layout
            .background(CometTheme.ground.ignoresSafeArea())
            .toolbar(.hidden, for: .navigationBar)
            .pluginCommandPrompt(command: $pendingCommand) { command, input in
                store.runPluginCommand(tabId: tabId, command: command.id, input: input)
            }
            .onAppear {
                if page == nil { page = store.plugins.activePanel[tabId].map(Page.panel) ?? .agent }
            }
            .onDisappear {
                hudTask?.cancel()
                hudVisible = false
            }
            .onChange(of: store.plugins.activePanel[tabId]) { _, id in
                if let id { select(.panel(id)) }
            }
            // Find in Thread needs the thread's page.
            .onChange(of: store.finder.asks) {
                if store.finder.tabId == tabId, splitPanel == nil, currentPage != .agent { select(.agent) }
            }
            .onChange(of: panels.map(\.id)) { _, ids in
                if case .panel(let id) = page, !ids.contains(id), store.plugins.layouts[tabId]?.waits(forPanel: id) != true {
                    page = ids.first.map(Page.panel) ?? .agent
                }
            }
            // Keyed on the connection too, so a reconnect reports again.
            .task(id: visibleIds + ["\(store.connectionState.isConnected)"]) {
                store.setPluginVisible(tabId: tabId, views: visibleIds)
            }
    }

    @ViewBuilder private var layout: some View {
        if let splitPanel {
            split(splitPanel)
        } else {
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .overlay(alignment: .top) {
                    if pages.count > 1 { hud.padding(.top, 6) }
                }
                .safeAreaBar(edge: .top, spacing: 0) { header }
        }
    }

    private func split(_ panel: DrawnView) -> some View {
        PluginSplitView(
            store: store, tabId: tabId, panels: panels, activePanel: panel, covered: covered, focusComposer: focusComposer,
            viewing: viewing, scrolledTo: scrolledTo, jumpToEnd: jumpToEnd, leading: leading, spaceShown: spaceShown == true,
            onSelectPanel: { select(.panel($0)) },
            onClosePanel: { store.closePluginPanel(tabId: tabId, id: $0) },
            onOpenSheet: onOpenSheet
        )
    }

    // MARK: - Pages

    @ViewBuilder private var content: some View {
        if panels.isEmpty {
            agentThread
        } else {
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    agentThread.containerRelativeFrame(.horizontal).id(Page.agent)
                    ForEach(panels) { panel in
                        panelPage(panel).containerRelativeFrame(.horizontal).id(Page.panel(panel.id))
                    }
                }
                .scrollTargetLayout()
            }
            .scrollIndicators(.hidden)
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: $page)
            .onScrollPhaseChange { _, phase in handleScrollPhase(phase) }
        }
    }

    private var agentThread: some View {
        ThreadView(
            store: store, tabId: tabId, covered: covered, focusComposer: focusComposer, viewing: viewing, scrolledTo: scrolledTo,
            jumpToEnd: jumpToEnd, leading: leading, spaceShown: spaceShown, showsHeader: false, onOpenSheet: onOpenSheet
        )
        .linksOpenTargets()
    }

    private func panelPage(_ panel: DrawnView) -> some View {
        ScrollView {
            PluginView(view: panel, store: store, project: tab?.project)
                .padding(.horizontal, ThreadMetrics.inset)
                .padding(.vertical, 12)
        }
        .defaultScrollAnchor(store.plugins.containsMessages(panel) ? .bottom : .top)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CometTheme.ground)
    }

    private func select(_ target: Page) {
        withAnimation(reduceMotion ? nil : .snappy) { page = target }
        showHUD()
        hideHUDLater()
    }

    // MARK: - Page HUD

    private var hud: some View {
        ViewThatFits(in: .horizontal) {
            hudItems
            ScrollView(.horizontal) { hudItems }.scrollIndicators(.hidden)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 5)
        .cometGlass(in: .capsule)
        .padding(.horizontal, Self.headerInset)
        .opacity(hudVisible ? 1 : 0)
        .scaleEffect(hudVisible || reduceMotion ? 1 : 0.96)
        .allowsHitTesting(hudVisible)
        .accessibilityHidden(!hudVisible)
    }

    private var hudItems: some View {
        HStack(spacing: 2) {
            hudItem("Agent", target: .agent, marked: agentNeedsYou)
            ForEach(panels) { hudItem($0.title, target: .panel($0.id)) }
        }
    }

    private func hudItem(_ title: String, target: Page, marked: Bool = false) -> some View {
        let active = target == currentPage
        return Button { select(target) } label: {
            HStack(spacing: 5) {
                if marked { Circle().fill(CometTheme.amber).frame(width: 6, height: 6) }
                Text(title).lineLimit(1)
            }
            .cometFont(12, weight: active ? .semibold : .medium)
            .foregroundStyle(active ? CometTheme.fg : CometTheme.fg2)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(active ? CometTheme.fill2 : .clear, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(active ? .isSelected : [])
        .accessibilityValue(marked ? "Needs you" : "")
    }

    private func handleScrollPhase(_ phase: ScrollPhase) {
        switch phase {
        case .interacting, .decelerating: showHUD()
        case .idle: hideHUDLater()
        default: break
        }
    }

    private func showHUD() {
        hudTask?.cancel()
        withAnimation(.easeOut(duration: 0.16)) { hudVisible = true }
    }

    private func hideHUDLater() {
        hudTask?.cancel()
        hudTask = Task {
            try? await Task.sleep(for: Self.hudLinger)
            guard !Task.isCancelled else { return }
            withAnimation(.easeOut(duration: 0.25)) { hudVisible = false }
        }
    }

    // MARK: - Header

    private var header: some View {
        Group {
            if let spaceShown {
                CentredHeader(sides: Self.wideSides) {
                    leadingButton
                } title: {
                    titleButton(fills: false)
                } trailing: {
                    HStack(spacing: 0) {
                        spaceButton(shown: spaceShown)
                        menu(size: Self.pillButton)
                    }
                    .padding(.horizontal, Self.pillPadding)
                    .frame(height: Self.button)
                    .cometGlass(in: .capsule, interactive: true)
                }
            } else {
                HStack(spacing: Self.gap) {
                    leadingButton
                    titleButton(fills: true)
                    menu(size: CGSize(width: Self.button, height: Self.button))
                        .cometGlass(in: .circle, interactive: true)
                }
            }
        }
        .padding(.horizontal, Self.headerInset)
        .padding(.top, 4)
        .padding(.bottom, 8)
        .overlay(alignment: .topLeading) {
            if let attention = leadingAttention {
                AttentionDot(attention: attention)
                    .offset(x: Self.headerInset + Self.button - 13, y: 2)
                    .followsColumnEdge(.leading)
            }
        }
        .background { GroundFade(edge: .top) }
    }

    private var leadingAttention: Attention? {
        switch leading {
        case .back, .sidebar(_, marked: true): store.otherAttention(excluding: tabId)
        case .sidebar, .none: nil
        }
    }

    @ViewBuilder private var leadingButton: some View {
        switch leading {
        case .back(let action): GlassCircleButton(systemImage: "chevron.left", label: "Back", action: action)
        case .sidebar(let action, _): GlassCircleButton(systemImage: "sidebar.left", label: "Show Sidebar", action: action)
        case .none: EmptyView()
        }
    }

    private func titleButton(fills: Bool) -> some View {
        let waits = activePanel != nil && agentNeedsYou
        return Button(action: openSpace) {
            HeaderTitle(
                title: activePanel?.title ?? tab?.title ?? "Thread",
                subtitle: waits ? "Agent needs approval" : tab.map(store.place) ?? "",
                mark: waits ? nil : tab.map { ProjectMark(store: store, project: store.project($0.project), size: HeaderTitle.markSize) },
                running: session.runningWork,
                needYou: session.subagents.needYou,
                fills: fills
            )
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .cometGlass(in: .capsule, interactive: true)
        .accessibilityHint("Shows the project's details")
    }

    private func spaceButton(shown: Bool) -> some View {
        Button(action: openSpace) {
            Image(systemName: "sidebar.right")
                .font(.system(size: 18, weight: .medium))
                .foregroundStyle(CometTheme.fg)
                .frame(width: Self.pillButton.width, height: Self.pillButton.height)
                .background(shown ? CometTheme.fill2 : .clear, in: Capsule())
                .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel("Space Details")
        .accessibilityAddTraits(shown ? .isSelected : [])
    }

    private func menu(size: CGSize) -> some View {
        ActionsMenu(
            panels: panels, page: currentPage, contributions: tab.flatMap { store.plugins.contributions[$0.project] },
            detailsTitle: spaceShown == nil ? "Project Details" : "Space Details", canStop: session.canStop, size: size,
            onSelect: select,
            onClosePanel: { store.closePluginPanel(tabId: tabId, id: $0) },
            onOpenPanel: open,
            onRunCommand: run,
            onReload: { store.reloadPlugins() },
            onDetails: openSpace,
            onStop: { store.interrupt(tabId: tabId) },
            onClear: { store.clearThread(tabId: tabId) }
        )
        .equatable()
    }

    private func openSpace() {
        onOpenSheet(.space(tabId: tabId))
    }

    // Opening the panel that is already active changes nothing in the store, so the pager goes to it here.
    private func open(_ panel: PluginEntry) {
        store.openPluginPanel(tabId: tabId, panel: panel.id)
        if panels.contains(where: { $0.id == panel.id }) { select(.panel(panel.id)) }
    }

    private func run(_ command: PluginCommand) {
        if command.input == nil {
            store.runPluginCommand(tabId: tabId, command: command.id)
        } else {
            pendingCommand = command
        }
    }

    // Equatable for the reason ThreadHeader's menu is: a menu that redraws while open drops the tap on its rows.
    private struct ActionsMenu: View, Equatable {
        let panels: [DrawnView]
        let page: Page
        let contributions: PluginContributions?
        let detailsTitle: String
        let canStop: Bool
        let size: CGSize
        let onSelect: (Page) -> Void
        let onClosePanel: (String) -> Void
        let onOpenPanel: (PluginEntry) -> Void
        let onRunCommand: (PluginCommand) -> Void
        let onReload: () -> Void
        let onDetails: () -> Void
        let onStop: () -> Void
        let onClear: () -> Void

        nonisolated static func == (a: Self, b: Self) -> Bool {
            a.panels == b.panels && a.page == b.page && a.contributions == b.contributions
                && a.detailsTitle == b.detailsTitle && a.canStop == b.canStop && a.size == b.size
        }

        var body: some View {
            Menu {
                if !panels.isEmpty {
                    Section("Pages") {
                        pageButton("Agent", target: .agent)
                        ForEach(panels) { pageButton($0.title, target: .panel($0.id)) }
                        if let active = panels.first(where: { .panel($0.id) == page }) {
                            Button("Close \(active.title)", systemImage: "xmark") { onClosePanel(active.id) }
                        }
                    }
                }
                PluginCommandMenuContent(
                    contributions: contributions, onOpenPanel: onOpenPanel, onRunCommand: onRunCommand, onReload: onReload
                )
                Divider()
                Button(detailsTitle, systemImage: "info.circle", action: onDetails)
                if canStop {
                    Button("Stop Agent", systemImage: "stop.circle", action: onStop)
                }
                Button("Clear Thread", systemImage: "trash", role: .destructive, action: onClear)
            } label: {
                Image(systemName: "ellipsis")
                    .font(.system(size: 19, weight: .medium))
                    .foregroundStyle(CometTheme.fg)
                    .frame(width: size.width, height: size.height)
                    .contentShape(Capsule())
                    .hoverEffect(.highlight)
            }
            .accessibilityLabel("Thread Actions")
        }

        private func pageButton(_ title: String, target: Page) -> some View {
            Button { onSelect(target) } label: {
                if target == page {
                    Label(title, systemImage: "checkmark")
                } else {
                    Text(title)
                }
            }
        }
    }
}
