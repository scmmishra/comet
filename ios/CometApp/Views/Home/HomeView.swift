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
    let homePage: Binding<HomePage>?
    let sidebar: HomeSidebar?

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @FocusState private var searchFocused: Bool
    @State private var collapsed: Set<String> = []
    @State private var closingProject: String?
    @State private var swipedRow: String?
    @State private var scrollPage: HomePage? = .threads
    @State private var pendingCommand: PluginCommand?
    // What a plugin's page is searched for, while its search is open. The search of threads is the navigation's, since
    // it opens from anywhere in the window.
    @State private var pageQuery: String?

    init(store: CometStore, nav: Binding<Navigation<ActiveSheet>>, covered: Bool, onOpenTab: @escaping (String) -> Void, onOpenSheet: @escaping (ActiveSheet) -> Void, onScan: @escaping () -> Void, homePage: Binding<HomePage>? = nil, sidebar: HomeSidebar? = nil) {
        self.store = store
        self.onOpenTab = onOpenTab
        self.onOpenSheet = onOpenSheet
        self.onScan = onScan
        _nav = nav
        self.covered = covered
        self.homePage = homePage
        self.sidebar = sidebar
        #if DEBUG
        _swipedRow = State(initialValue: DebugScene.current?.swipedThreadId)
        _pageQuery = State(initialValue: DebugScene.current?.pageQuery)
        #endif
    }

    var body: some View {
        Group {
            switch store.connectionState {
            case .revoked(let macName?, let reason):
                VStack(spacing: 0) {
                    HomeHeader(title: macName, connection: store.connectionState) { macIcon } trailing: { EmptyView() }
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
            header
            if sidebar != nil, !nav.searching, dockLayout.showsBar {
                SidebarScopeBar(
                    store: store,
                    active: activePage,
                    layout: dockLayout,
                    onSelect: selectPage,
                    onOpenSetup: openSetup,
                    onCustomize: { onOpenSheet(.customizeDock) }
                )
                .padding(.horizontal, 12)
                .padding(.top, 8)
                .padding(.bottom, 2)
            }
            banner
            if store.filterMode != .all, activeWorkspace == nil {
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
            pages
                .opacity(store.connectionState.isStale ? 0.45 : 1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ground.ignoresSafeArea())
        .simultaneousGesture(TapGesture().onEnded { closeSearchOnOutsideTap() }, isEnabled: searching)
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
        }
        .task(id: phoneVisibilityKey) {
            guard let key = phoneVisibilityKey else { return }
            store.setPluginVisible(tabId: key.tabId, views: key.views)
        }
        .onChange(of: store.allWorkspaceTabs.map(\.id)) { _, ids in
            if case .workspace(let id) = activePage, !ids.contains(id) { homePage?.wrappedValue = .threads }
        }
        .pluginCommandPrompt(command: $pendingCommand) { command, input in
            if case .workspace(let tabId) = activePage {
                store.runPluginCommand(tabId: tabId, command: command.id, input: input)
            }
        }
        // ⇧⌘O opens search from anywhere in the window.
        .onChange(of: nav.searching) { _, searching in
            if searching { startSearch() }
        }
        .onChange(of: pageQuery != nil) { _, open in
            if open { searchFocused = true }
        }
        .onChange(of: activePage) { pageQuery = nil }
        // A project the search has not asked about yet, as with a list opened with no connection or a tab in a new
        // project.
        .onChange(of: pastSearch?.notAsked == true && store.connectionState.isConnected) { _, ask in
            if ask { store.loadPastThreadsForSearch() }
        }
        .onDisappear { swipedRow = nil }
        .onChange(of: nav.composing) { swipedRow = nil }
    }

    @ViewBuilder
    private var header: some View {
        if let activeWorkspace {
            HomeHeader(title: workspaceTitle(activeWorkspace), connection: store.connectionState, inSidebar: sidebar != nil) {
                workspaceIcon(activeWorkspace)
            } trailing: {
                headerButtons
            }
        } else {
            HomeHeader(
                title: macName, connection: store.connectionState, inSidebar: sidebar != nil, onOpen: { onOpenSheet(.mac) },
                macPopover: sidebar.map { ($0.macShown, MacSheet(store: store, presentation: .popover)) }
            ) {
                macIcon
            } trailing: {
                headerButtons
            }
        }
    }

    @ViewBuilder
    private var headerButtons: some View {
        if let sidebar {
            SidebarButton(action: sidebar.onHide)
        } else {
            HomeTopUtilityPill(onSearch: openSearch, onSettings: { onOpenSheet(.settings()) }) {
                if let activeWorkspace {
                    workspaceMenu(tab: activeWorkspace) { HomeBarIcon(systemImage: "ellipsis", metrics: .top) }
                } else {
                    ThreadFilterMenu(filter: $store.filterMode, metrics: .top)
                }
            }
        }
    }

    private var macIcon: some View {
        Image(systemName: "laptopcomputer").font(.system(size: 17, weight: .medium))
    }

    private func workspaceIcon(_ tab: TabInfo) -> some View {
        let key = WorkspaceDockPrefs.workspaceKey(tab: tab, sidebar: store.plugins.layouts[tab.id]?.sidebar)
        return WorkspaceGlyph(icon: store.dock.icon(for: key), monogram: WorkspaceDockPrefs.monogram(for: tab.title), size: 17)
    }

    private func workspaceTitle(_ tab: TabInfo) -> String {
        store.plugins.layouts[tab.id]?.sidebar?.title ?? tab.title
    }

    private func workspaceMenu(tab: TabInfo, @ViewBuilder label: () -> some View) -> some View {
        Menu {
            PluginCommandMenuContent(
                contributions: store.plugins.contributions[tab.project],
                onOpenPanel: { panel in
                    store.openPluginPanel(tabId: tab.id, panel: panel.id)
                    onOpenTab(tab.id)
                },
                onRunCommand: { runCommand($0, in: tab.id) },
                onReload: { store.reloadPlugins() }
            )
            Divider()
            Button("Customize Dock…", systemImage: "pin") { onOpenSheet(.customizeDock) }
        } label: {
            label()
        }
        .accessibilityLabel("Workspace Actions")
    }

    @ViewBuilder
    private var pages: some View {
        if isPager {
            ScrollView(.horizontal) {
                LazyHStack(spacing: 0) {
                    content
                        .containerRelativeFrame(.horizontal)
                        .id(HomePage.threads)
                    ForEach(store.allWorkspaceTabs) { tab in
                        workspacePage(tab)
                            .containerRelativeFrame(.horizontal)
                            .id(HomePage.workspace(tab.id))
                    }
                }
                .scrollTargetLayout()
            }
            .scrollIndicators(.hidden)
            .scrollTargetBehavior(.paging)
            .scrollPosition(id: $scrollPage)
            .onChange(of: scrollPage) { _, next in
                if let next, homePage?.wrappedValue != next { homePage?.wrappedValue = next }
            }
            .onChange(of: activePage, initial: true) { _, next in
                if scrollPage != next { scrollPage = next }
            }
        } else {
            content
        }
    }

    @ViewBuilder
    private func workspacePage(_ tab: TabInfo) -> some View {
        if let sidebarView = store.plugins.layouts[tab.id]?.sidebar {
            ScrollView {
                PluginView(
                    view: sidebarView, store: store, query: tab.id == activeWorkspace?.id ? pageQuery ?? "" : "",
                    onItemSelect: { _, _ in onOpenTab(tab.id) }
                )
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
            .refreshable { store.reconnect() }
        } else {
            VStack(spacing: 10) {
                ProgressView()
                Text("Loading workspace…")
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg3)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    @ViewBuilder
    private var content: some View {
        let noThreads = store.tabs.filter { !store.plugins.isWorkspace($0.id) }.isEmpty
        if noThreads && !store.connectionState.isConnected {
            Color.clear
        } else if noThreads && pastSearch == nil {
            CenteredMessage(title: "No open threads", message: "Start one here, or open a tab in Comet on your Mac.") {
                Button("New Thread") { startNewThread(in: nil) }
                    .buttonStyle(CapsuleButtonStyle(height: 46))
            }
        } else if store.groupedProjectPaths.isEmpty, pastSearch.map({ $0.threads.isEmpty && !$0.loading && !($0.notAsked && !store.connectionState.isStale) }) ?? true {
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
                ForEach(store.groupedProjectPaths, id: \.self) { project in
                    ProjectHeader(
                        name: Self.projectName(project),
                        collapsed: collapsed.contains(project),
                        setups: store.plugins.contributions[project]?.setups ?? [],
                        onNewThread: { startNewThread(in: project) },
                        onPastThreads: { nav.pastThreads = project },
                        onOpenSetup: { openSetup(project: project, setup: $0) },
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

    private func card(_ tabs: [TabInfo]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(tabs.enumerated()), id: \.element.id) { index, tab in
                if index > 0 {
                    // A selected row's fill reaches its neighbours, so the lines around it go.
                    CometTheme.separator
                        .frame(height: 0.5)
                        .padding(.leading, Self.separatorInset)
                        .opacity(tab.id == sidebar?.selected || tabs[index - 1].id == sidebar?.selected ? 0 : 1)
                }
                cell(tab)
            }
        }
        .background(CometTheme.card)
        .clipShape(RoundedRectangle(cornerRadius: 22, style: .continuous))
    }

    private func cell(_ tab: TabInfo) -> some View {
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
            if searching {
                HomeSearchField(query: searchText, focused: $searchFocused, prompt: searchPrompt, onClose: closeSearch)
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
            } else if sidebar == nil {
                HomeDockBar(
                    store: store,
                    active: activePage,
                    layout: dockLayout,
                    onSelect: selectPage,
                    onNewThread: { startNewThread(in: nil) },
                    onOpenAgent: onOpenTab,
                    onOpenSetup: openSetup,
                    onCustomize: { onOpenSheet(.customizeDock) }
                )
                .padding(.horizontal, 16)
            } else if let activeWorkspace {
                HStack {
                    GlassCircleButton(systemImage: "gearshape", label: "Settings", size: HomeBarMetrics.bottom.height, iconSize: 20) {
                        onOpenSheet(.settings())
                    }
                    Spacer()
                    HStack(spacing: 0) {
                        HomeBarButton(systemImage: "magnifyingglass", label: "Search", metrics: .bottom, action: openSearch)
                        workspaceMenu(tab: activeWorkspace) { HomeBarIcon(systemImage: "ellipsis", metrics: .bottom) }
                    }
                    .padding(.horizontal, HomeBarMetrics.bottom.inset)
                    .frame(height: HomeBarMetrics.bottom.height)
                    .cometGlass(in: .capsule, interactive: true)
                }
                .padding(.horizontal, 18)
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
            if !searching {
                LinearGradient(stops: [.init(color: ground.opacity(0), location: 0), .init(color: ground, location: 0.62)], startPoint: .top, endPoint: .bottom)
                    .frame(height: 130)
                    .ignoresSafeArea(edges: .bottom)
                    .allowsHitTesting(false)
            }
        }
        .animation(.snappy(duration: 0.25), value: searching)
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

    private var activePage: HomePage { homePage?.wrappedValue ?? .threads }

    private var activeWorkspace: TabInfo? {
        guard !nav.searching, case .workspace(let tabId) = activePage else { return nil }
        return store.allWorkspaceTabs.first { $0.id == tabId }
    }

    private var isPager: Bool {
        !store.allWorkspaceTabs.isEmpty && !nav.searching && (!nav.composing || sidebar != nil)
    }

    private var dockLayout: DockLayout {
        store.dock.layout(
            workspaces: store.allWorkspaceTabs,
            active: activePage,
            sidebar: { store.plugins.layouts[$0]?.sidebar },
            attention: { store.attention(for: $0) },
            threadsAttention: store.threadsAttention
        )
    }

    // Nil while something else reports what shows: the wide layout, or a view over Home.
    private var phoneVisibilityKey: PhoneVisibility? {
        guard sidebar == nil, !covered else { return nil }
        guard case .workspace(let tabId) = activePage, let viewId = store.plugins.layouts[tabId]?.sidebar?.id else {
            return PhoneVisibility(tabId: nil, views: [])
        }
        return PhoneVisibility(tabId: tabId, views: [viewId])
    }

    private func selectPage(_ page: HomePage) {
        withAnimation(reduceMotion ? nil : .snappy(duration: 0.3)) {
            homePage?.wrappedValue = page
            scrollPage = page
        }
    }

    private func openSetup(project: String, setup: PluginEntry) {
        guard let id = store.openSetup(project: project, setupId: setup.id, title: setup.title) else { return }
        // A demo setup never gets a layout, so it has no page to select.
        let hasPage = store.plugins.isWorkspace(id)
        if hasPage { selectPage(.workspace(id)) }
        if sidebar != nil || !hasPage { onOpenTab(id) }
    }

    private func runCommand(_ command: PluginCommand, in tabId: String) {
        if command.input != nil {
            pendingCommand = command
        } else {
            store.runPluginCommand(tabId: tabId, command: command.id)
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
        homePage?.wrappedValue = .threads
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

    private var searching: Bool { nav.searching || pageQuery != nil }

    private var searchText: Binding<String> {
        guard pageQuery != nil else { return $store.searchQuery }
        // The field can write once more as it closes, which must not open the search again.
        return Binding(get: { pageQuery ?? "" }, set: { if pageQuery != nil { pageQuery = $0 } })
    }

    private var searchPrompt: String {
        activeWorkspace.map { "Search \(workspaceTitle($0))" } ?? "Search Threads"
    }

    // Searches the page that shows.
    private func openSearch() {
        if activeWorkspace == nil { nav.searching = true } else { pageQuery = pageQuery ?? "" }
    }

    private func closeSearch() {
        searchFocused = false
        nav.searching = false
        store.searchQuery = ""
        pageQuery = nil
    }

    // Runs after the tap's own action, so a tap on a row still sees the open swipe and closes it, not the thread.
    private func closeSwipeAfterTap() {
        Task { @MainActor in swipedRow = nil }
    }

    private func closeSearchOnOutsideTap() {
        if searchText.wrappedValue.isEmpty {
            closeSearch()
        } else {
            searchFocused = false
        }
    }

    private static func projectName(_ path: String) -> String {
        URL(fileURLWithPath: path).lastPathComponent
    }
}

private struct PhoneVisibility: Equatable {
    let tabId: String?
    let views: [String]
}
