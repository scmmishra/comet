import CometKit
import SwiftUI

// The list as the wide layout's sidebar. It marks the open thread, and leaves the new thread and the notices to the
// column beside it.
struct HomeSidebar {
    let selected: String?
    let onHide: () -> Void
    let macShown: Binding<Bool>
}

struct HomeView: View {
    private static let dismissDrag: CGFloat = 60
    private static let separatorInset: CGFloat = 58

    @Bindable var store: CometStore
    let onOpenTab: (String) -> Void
    let onOpenSheet: (ActiveSheet) -> Void
    let onScan: () -> Void
    @Binding var nav: Navigation<ActiveSheet>
    let covered: Bool
    let sidebar: HomeSidebar?

    @FocusState private var searchFocused: Bool
    @State private var collapsed: Set<String> = []
    @State private var closingProject: String?
    @State private var swipedRow: String?

    init(store: CometStore, nav: Binding<Navigation<ActiveSheet>>, covered: Bool, onOpenTab: @escaping (String) -> Void, onOpenSheet: @escaping (ActiveSheet) -> Void, onScan: @escaping () -> Void, sidebar: HomeSidebar? = nil) {
        self.store = store
        self.onOpenTab = onOpenTab
        self.onOpenSheet = onOpenSheet
        self.onScan = onScan
        _nav = nav
        self.covered = covered
        self.sidebar = sidebar
        #if DEBUG
        _swipedRow = State(initialValue: DebugScene.current?.swipedThreadId)
        #endif
    }

    var body: some View {
        Group {
            switch store.connectionState {
            case .revoked(let macName?, let reason):
                VStack(spacing: 0) {
                    HomeHeader(macName: macName, connection: store.connectionState, connectedLabel: "Connected", onOpenMac: nil)
                    CenteredMessage(title: "This iPhone is no longer paired", message: "\(reason) Pair it again to see your threads.") {
                        Button(action: onScan) {
                            Label("Pair Again", systemImage: "qrcode")
                        }
                        .buttonStyle(CapsuleButtonStyle(height: 46))
                    }
                }
                .background(CometTheme.home.ignoresSafeArea())
                .overlay(alignment: .bottom) { toast }
            case _ where store.connectionState.pairedMac == nil:
                FirstRunView(
                    onScan: onScan,
                    onEnterCode: { onOpenSheet(.pairing) },
                    onPreview: { store.enableDemoMode() }
                )
                .overlay(alignment: .bottom) { toast }
            default:
                threads
            }
        }
        .toolbar(.hidden, for: .navigationBar)
    }

    @ViewBuilder
    private var toast: some View {
        if !covered, sidebar == nil, let notice = store.notice {
            NoticeToast(notice: notice, onDismiss: store.dismissNotice)
        }
    }

    private var threads: some View {
        VStack(spacing: 0) {
            HomeHeader(
                macName: macName, connection: store.connectionState, connectedLabel: store.demoShown ? "Demo" : "Connected",
                onOpenMac: { onOpenSheet(.mac) }, onHideSidebar: sidebar?.onHide,
                macPopover: sidebar.map { ($0.macShown, MacSheet(store: store, presentation: .popover)) }
            )
            banner
            if store.filterMode != .all {
                Button {
                    store.filterMode = .all
                } label: {
                    HStack(spacing: 6) {
                        Text(store.filterMode.label)
                        Image(systemName: "xmark")
                            .cometFont(11, weight: .bold)
                    }
                    .cometFont(13, weight: .semibold)
                    .foregroundStyle(CometTheme.accent)
                    .padding(.leading, 12)
                    .padding(.trailing, 10)
                    .frame(minHeight: 30)
                    .background(CometTheme.accent.opacity(0.16), in: Capsule())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .accessibilityLabel("Clear filter \(store.filterMode.label)")
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 20)
                .padding(.top, 14)
            }
            content
                .opacity(store.connectionState.isStale ? 0.45 : 1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ground.ignoresSafeArea())
        .simultaneousGesture(TapGesture().onEnded { closeSearchOnOutsideTap() }, isEnabled: nav.searching)
        .simultaneousGesture(TapGesture().onEnded { closeSwipeAfterTap() }, isEnabled: swipedRow != nil)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !nav.composing || sidebar != nil { bottom }
        }
        .overlay { newThread }
        .alert(closeAllTitle, isPresented: closeAllPresented, presenting: closingProject) { project in
            Button("Cancel", role: .cancel) {}
            Button("Close All", role: .destructive) { store.closeAllTabs(inProject: project) }
        } message: { _ in
            Text("This closes their tabs on your Mac.")
        }
        .onAppear {
            if nav.searching { startSearch() }
            if sidebar == nil { store.setPluginVisible(tabId: nil, views: []) }
        }
        // ⇧⌘O opens search from anywhere in the window.
        .onChange(of: nav.searching) { _, searching in
            if searching { startSearch() }
        }
        // A project the search has not asked about yet, as with a list opened with no connection or a tab in a new
        // project.
        .onChange(of: pastSearch?.notAsked == true && store.connectionState.isConnected) { _, ask in
            if ask { store.loadPastThreadsForSearch() }
        }
        .onDisappear { swipedRow = nil }
        .onChange(of: nav.composing) { swipedRow = nil }
    }

    @ViewBuilder
    private var content: some View {
        if store.tabs.isEmpty && !store.connectionState.isConnected {
            Color.clear
        } else if store.tabs.isEmpty && pastSearch == nil {
            CenteredMessage(title: "No open threads", message: "Start one here, or open a tab in Comet on your Mac.") {
                Button("New Thread") { startNewThread(in: nil) }
                    .buttonStyle(CapsuleButtonStyle(height: 46))
            }
        } else if store.groupedProjectPaths.isEmpty && store.workspaceTabs.isEmpty, pastSearch.map({ $0.threads.isEmpty && !$0.loading && !($0.notAsked && !store.connectionState.isStale) }) ?? true {
            let query = store.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
            if query.isEmpty {
                CenteredMessage(title: "No \(store.filterMode == .working ? "working" : "waiting") threads", message: "Clear the filter to see every thread.")
            } else if let pastSearch, pastSearch.failed {
                CenteredMessage(title: "No open threads match “\(query)”", message: PastThreadSearchResults.failedNote) {
                    Button("Try Again", action: store.loadPastThreadsForSearch)
                        .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 44))
                }
            } else if let pastSearch, pastSearch.notAsked {
                CenteredMessage(title: "No open threads match “\(query)”", message: PastThreadSearchResults.offlineNote)
            } else if pastSearch == nil {
                CenteredMessage(title: "No threads match “\(query)”", message: "Search looks at thread titles, project names and branches.")
            } else {
                CenteredMessage(title: "No threads match “\(query)”", message: "Search looks at the titles of open and past threads, project names and branches.")
            }
        } else {
            list
        }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                let workspaces = store.workspaceTabs
                if !workspaces.isEmpty {
                    Text("Workspaces")
                        .cometFont(13, weight: .semibold)
                        .foregroundStyle(CometTheme.fg2)
                        .padding(.leading, 8)
                        .padding(.top, 14)
                        .padding(.bottom, 4)
                    card(workspaces, isWorkspace: true)
                }
                ForEach(store.groupedProjectPaths, id: \.self) { project in
                    ProjectHeader(
                        name: Self.projectName(project),
                        collapsed: collapsed.contains(project),
                        setups: store.plugins.contributions[project]?.setups ?? [],
                        onNewThread: { startNewThread(in: project) },
                        onPastThreads: { nav.pastThreads = project },
                        onOpenSetup: { setup in
                            if let id = store.openSetup(project: project, setupId: setup.id, title: setup.title) {
                                onOpenTab(id)
                            }
                        },
                        onToggleCollapse: { toggleCollapse(project) },
                        onCloseAll: { closingProject = project }
                    )
                    .padding(.leading, 8)
                    .padding(.top, 14)
                    .padding(.bottom, 4)
                    if !collapsed.contains(project) {
                        card(store.tabs(inProject: project))
                    }
                }
                if let pastSearch {
                    PastThreadSearchResults(
                        search: pastSearch, query: store.searchQuery, offline: store.connectionState.isStale,
                        onOpen: openPastThread, onRetry: store.loadPastThreadsForSearch
                    )
                }
            }
            .padding(.horizontal, 14)
            .padding(.bottom, 16)
        }
        .scrollDismissesKeyboard(.immediately)
        .onScrollPhaseChange { _, phase in
            if phase == .interacting { swipedRow = nil }
        }
        .refreshable { store.reconnect() }
    }

    private func card(_ tabs: [TabInfo], isWorkspace: Bool = false) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(tabs.enumerated()), id: \.element.id) { index, tab in
                if index > 0 {
                    // A selected row's fill reaches its neighbours, so the lines around it go.
                    CometTheme.separator
                        .frame(height: 0.5)
                        .padding(.leading, Self.separatorInset)
                        .opacity(tab.id == sidebar?.selected || tabs[index - 1].id == sidebar?.selected ? 0 : 1)
                }
                cell(tab, isWorkspace: isWorkspace)
            }
        }
        .background(CometTheme.card)
        .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    private func cell(_ tab: TabInfo, isWorkspace: Bool) -> some View {
        let status = store.status(for: tab)
        let session = store.session(for: tab.id)
        let attention = store.attention(for: tab.id)
        let highlight = nav.searching ? store.searchQuery : ""
        let onOpen: () -> Void = {
            if swipedRow == nil { onOpenTab(tab.id) } else { swipedRow = nil }
        }
        let onClose: () -> Void = { $nav.close(tab.id, on: store) }
        return SwipeToCloseRow(
            isOpen: swipedRow == tab.id,
            onOpenChange: { open in
                if open {
                    swipedRow = tab.id
                } else if swipedRow == tab.id {
                    swipedRow = nil
                }
            },
            onClose: {
                swipedRow = nil
                onClose()
            }
        ) {
            VStack(alignment: .leading, spacing: 0) {
                if isWorkspace {
                    HomeWorkspaceRow(
                        tab: tab,
                        sidebarId: store.plugins.layouts[tab.id]?.sidebar?.id,
                        panelTitle: panelTitle(for: tab.id),
                        status: status,
                        unread: session.unread,
                        attention: attention,
                        highlight: highlight,
                        onOpen: onOpen,
                        onClose: onClose
                    )
                } else {
                    HomeThreadRow(
                        tab: tab,
                        status: status,
                        unread: session.unread,
                        attention: attention,
                        lastActivity: store.lastActivity(for: tab.id),
                        highlight: highlight,
                        onOpen: onOpen,
                        onClose: onClose
                    )
                }
                if store.filterMode == .needsApproval, let permission = session.pendingPermission {
                    HStack(spacing: 8) {
                        Button("Deny") { store.answerPermission(tabId: tab.id, requestId: permission.requestId, answer: .decline) }
                            .buttonStyle(MiniButtonStyle())
                        Button("Allow") { store.answerPermission(tabId: tab.id, requestId: permission.requestId, answer: .allow) }
                            .buttonStyle(MiniButtonStyle(primary: true))
                    }
                    .padding(.leading, 44)
                    .padding(.top, -2)
                    .padding(.bottom, 12)
                }
            }
            .padding(.horizontal, 14)
            .background(tab.id == sidebar?.selected ? CometTheme.selectedRow : .clear)
        }
    }

    // The first open panel shows until one is picked.
    private func panelTitle(for tabId: String) -> String? {
        let panels = store.plugins.layouts[tabId]?.panels ?? []
        let active = store.plugins.activePanel[tabId]
        return (panels.first { $0.id == active } ?? panels.first)?.title
    }

    @ViewBuilder
    private var banner: some View {
        switch store.connectionState {
        case .reconnecting(_, let reason):
            ConnectionBanner(title: "Lost the connection", message: reason, actionLabel: "Retry Now") { store.reconnect() }
        case .disconnected:
            ConnectionBanner(title: "Can’t reach your Mac", message: "Check that it is awake and on Tailscale.", actionLabel: "Reconnect", primary: true) { store.reconnect() }
        case .unpaired, .connecting, .connectingToMac, .pairingPending, .connected, .revoked, .pairingFailed:
            EmptyView()
        }
    }

    private var bottom: some View {
        VStack(spacing: 12) {
            toast
            if nav.searching {
                HomeSearchField(query: $store.searchQuery, focused: $searchFocused, onClose: closeSearch)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
            } else {
                HomeBottomBar(
                    filter: $store.filterMode,
                    onSettings: { onOpenSheet(.settings()) },
                    onSearch: openSearch,
                    onNewThread: { startNewThread(in: nil) }
                )
                .padding(.horizontal, 18)
            }
        }
        .padding(.top, 16)
        .background(alignment: .bottom) {
            if !nav.searching {
                LinearGradient(stops: [.init(color: ground.opacity(0), location: 0), .init(color: ground, location: 0.62)], startPoint: .top, endPoint: .bottom)
                    .frame(height: 130)
                    .ignoresSafeArea(edges: .bottom)
                    .allowsHitTesting(false)
            }
        }
        .animation(.snappy(duration: 0.25), value: nav.searching)
    }

    @ViewBuilder
    private var newThread: some View {
        if nav.composing && sidebar == nil {
            ZStack(alignment: .bottom) {
                // The card's own lists and field scroll, so only the dimmed list takes the swipe down.
                CometTheme.scrim
                    .ignoresSafeArea()
                    .onTapGesture { closeNewThread() }
                    .gesture(DragGesture(minimumDistance: 20).onEnded { drag in
                        if drag.translation.height > Self.dismissDrag { closeNewThread() }
                    })
                    .accessibilityAddTraits(.isButton)
                    .accessibilityLabel("Close New Thread")
                NewThreadCard(
                    store: store,
                    covered: covered,
                    onBrowse: { onOpenSheet(.folders) },
                    onModel: { onOpenSheet(.newThreadModel()) },
                    onSent: onOpenTab
                )
            }
            .transition(.opacity)
        }
    }

    // Past threads join the search once there is a query. A filter shows only threads that run or wait, and a past
    // thread does neither.
    private var pastSearch: PastThreadSearch? {
        guard store.filterMode == .all, !store.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return store.searchPastThreads(store.searchQuery)
    }

    private func openPastThread(_ thread: ThreadSummary) {
        if let tabId = nav.openPastThread(thread, on: store) { onOpenTab(tabId) }
    }

    private func startSearch() {
        searchFocused = true
        store.loadPastThreadsForSearch()
    }

    private func startNewThread(in project: String?) {
        $nav.startNewThread(in: project, on: store)
    }

    private func closeNewThread() {
        withAnimation(.snappy(duration: 0.25)) { nav.composing = false }
    }

    private var ground: Color {
        sidebar == nil ? CometTheme.home : CometTheme.side
    }

    private var macName: String {
        guard let name = store.connectionState.pairedMac?.hostname, !name.isEmpty else { return "Mac" }
        return name
    }

    private var closeAllTitle: String {
        guard let project = closingProject else { return "" }
        let count = store.openTabCount(inProject: project)
        return "Close \(count) \(count == 1 ? "thread" : "threads") in \(Self.projectName(project))?"
    }

    private var closeAllPresented: Binding<Bool> {
        Binding(get: { closingProject != nil }, set: { if !$0 { closingProject = nil } })
    }

    private func toggleCollapse(_ project: String) {
        withAnimation(.snappy(duration: 0.25)) {
            if collapsed.remove(project) == nil { collapsed.insert(project) }
        }
    }

    private func openSearch() {
        nav.searching = true
    }

    private func closeSearch() {
        searchFocused = false
        nav.searching = false
        store.searchQuery = ""
    }

    // Runs after the tap's own action, so a tap on a row still sees the open swipe and closes it, not the thread.
    private func closeSwipeAfterTap() {
        Task { @MainActor in swipedRow = nil }
    }

    private func closeSearchOnOutsideTap() {
        if store.searchQuery.isEmpty {
            closeSearch()
        } else {
            searchFocused = false
        }
    }

    private static func projectName(_ path: String) -> String {
        URL(fileURLWithPath: path).lastPathComponent
    }
}

private struct HomeWorkspaceRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let tab: TabInfo
    let sidebarId: String?
    let panelTitle: String?
    let status: TabStatus
    let unread: Bool
    let attention: Attention?
    let highlight: String
    let onOpen: () -> Void
    let onClose: () -> Void

    @State private var hovering = false

    var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 12) {
                tile
                VStack(alignment: .leading, spacing: 3) {
                    Text(highlighted(tab.title, query: highlight, size: 15.5, at: dynamicTypeSize))
                        .cometFont(15.5, weight: unread ? .semibold : .medium)
                        .tracking(-0.19)
                        .foregroundStyle(CometTheme.fg)
                    statusLine
                        .cometFont(13)
                        .foregroundStyle(CometTheme.fg2)
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "chevron.right")
                    .cometFont(12, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
                    .opacity(hovering ? 0 : 1)
                    .accessibilityHidden(true)
            }
            .padding(.vertical, 13)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .overlay(alignment: .trailing) {
            if hovering { RowCloseButton(title: tab.title, action: onClose) }
        }
        .onHover { hovering = $0 }
    }

    private var tile: some View {
        RoundedRectangle(cornerRadius: 9, style: .continuous)
            .fill(CometTheme.fill)
            .frame(width: 32, height: 32)
            .overlay {
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(CometTheme.fg2)
            }
            .overlay(alignment: .topTrailing) {
                if let attention { AttentionDot(attention: attention).offset(x: 5, y: -5) }
            }
            .accessibilityHidden(true)
    }

    // A layout carries no icon, so the sidebar's id picks one.
    private var symbol: String {
        let id = sidebarId?.lowercased() ?? ""
        if id.contains("inbox") { return "tray" }
        if id.contains("review") { return "arrow.triangle.pull" }
        return "square.grid.2x2"
    }

    @ViewBuilder
    private var statusLine: some View {
        switch status {
        case .asking(let request):
            Text("\(tab.projectName) · \(request)")
                .foregroundStyle(CometTheme.amber)
        case .working(let label):
            HStack(spacing: 6) {
                Spinner(size: .small)
                Text("\(tab.projectName) · \(label ?? "Working")")
            }
        case .idle:
            Text(panelTitle.map { "\(tab.projectName) · \($0)" } ?? tab.projectName)
        }
    }
}
