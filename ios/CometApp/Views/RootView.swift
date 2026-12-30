import CometKit
import SwiftUI
import UserNotifications

enum ActiveSheet: Hashable, Identifiable {
    case mac
    case pairing
    case space(tabId: String)
    case model(tabId: String, agent: AgentId? = nil)
    case newThreadModel(agent: AgentId? = nil)
    case rewind(tabId: String, messageId: String)
    case folders
    case files(tabId: String)
    case settings(page: SettingsPage? = nil)
    case customizeDock

    var id: Self { self }

    var tabId: String? {
        switch self {
        case .space(let tabId), .model(let tabId, _), .rewind(let tabId, _), .files(let tabId): tabId
        case .mac, .pairing, .newThreadModel, .folders, .settings, .customizeDock: nil
        }
    }
}

private struct PastProject: Identifiable {
    let id: String
}

struct RootView: View {
    // SwiftUI shows one presentation at a time, so a sheet asked for while the scanner is up waits for it to close.
    private enum Next {
        case sheet(ActiveSheet)
        case scan
    }

    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Bindable var store: CometStore

    @State private var nav: Navigation<ActiveSheet>
    @State private var homePage: HomePage = .threads
    @State private var scanning = false
    @State private var next: Next?
    // The sheet that a change to the wide layout closes calls its binding late, with the layout it was shown in.
    @State private var phoneWidth = true
    @FocusState private var searchFocused: Bool

    init(store: CometStore) {
        self.store = store
        var nav = Navigation<ActiveSheet>()
        nav.searching = !store.searchQuery.isEmpty
        _nav = State(initialValue: nav)
        #if DEBUG
        if DebugScene.current?.showsWorkspace == true, let workspace = store.allWorkspaceTabs.first {
            _homePage = State(initialValue: .workspace(workspace.id))
        }
        #endif
    }

    var body: some View {
        GeometryReader { proxy in
            let layout = WindowLayout(
                isPhone: UIDevice.current.userInterfaceIdiom == .phone, regularWidth: sizeClass == .regular, width: proxy.size.width
            )
            let wide = if case .wide = layout, store.connectionState.pairedMac != nil { true } else { false }
            Group {
                // Pairing and a removed Mac fill the window in every layout.
                if case .wide(let docked, let spaceColumn) = layout, wide {
                    WideLayout(store: store, nav: $nav, homePage: $homePage, docked: docked, spaceColumn: spaceColumn, onScan: startScan)
                } else {
                    phone
                }
            }
            // On the phone layout the past threads show in a sheet. The wide layout shows them in its sidebar, so a
            // change of width moves them there and back, and only a sheet the user closes clears them. A sheet that
            // was open in the wide layout shows first, since SwiftUI shows one at a time.
            .sheet(item: pastSheet(shown: !wide)) { past in
                PastThreadsView(store: store, nav: $nav, project: past.id, presentation: .sheet) { nav.open($0) }
                    .presentationDetents([.large])
                    .presentationDragIndicator(.visible)
                    .presentationCornerRadius(34)
            }
            .onChange(of: wide, initial: true) { _, wide in phoneWidth = !wide }
        }
        .modifier(HardwareKeyboardWatch())
        // Every way into or out of a thread ends here, in both layouts. A change of layout keeps the thread open, so its
        // older pages keep loading. Review and a subagent sit over their thread, so going back from them does not
        // leave the thread.
        .onChange(of: nav.tabId) { _, tabId in
            if let tabId { store.openTab(tabId) } else { store.leaveTab() }
        }
        // The thread shows at once, also after a tap on a notification while a sheet or the scanner is up.
        .onChange(of: store.lastOpened?.id) { _, opened in
            guard opened != nil else { return }
            next = nil
            nav.sheet = nil
            scanning = false
        }
        // A removed worktree takes its tab with it, and another device can close one.
        .onChange(of: store.tabs.map(\.id)) { nav.leaveClosedTabs(on: store, sheetTab: \.tabId) }
        // A `comet://pair` link starts pairing with nothing on screen to show it. The pairing replaces any other sheet,
        // since only its own sheet ends one that failed.
        .onChange(of: store.connectionState) { _, state in
            guard !scanning, next == nil else { return }
            switch state {
            case .connecting, .pairingPending, .pairingFailed: nav.sheet = .pairing
            case .unpaired, .connectingToMac, .connected, .reconnecting, .disconnected, .revoked: break
            }
        }
        .sheet(item: $nav.sheet, onDismiss: showNext) { sheet in
            switch sheet {
            // A regular width shows each sheet as a form sheet in the middle of the window. A compact width ignores the
            // sizing and keeps the bottom sheet.
            case .mac:
                MacSheet(store: store)
                    .presentationSizing(.form.fitted(horizontal: false, vertical: true))
            case .pairing:
                PairingSheet(store: store, onScan: startScan)
                    .presentationSizing(.form.fitted(horizontal: false, vertical: true))
            case .space(let tabId):
                if let tab = store.tabs.first(where: { $0.id == tabId }) {
                    SpaceSheet(store: store, tab: tab, presentation: .sheet { id in
                        nav.sheet = nil
                        nav.openSubagent(id, tabId: tabId)
                    }) {
                        nav.sheet = nil
                        nav.show(.review(.git), tabId: tabId, on: store)
                    }
                    .opensTargets { target in
                        nav.sheet = nil
                        nav.show(target, tabId: tabId, on: store)
                    }
                }
            case .model(let tabId, let agent):
                if let tab = store.tabs.first(where: { $0.id == tabId }) {
                    ModelSheet(store: store, tab: tab, viewing: agent)
                        .presentationSizing(.form.fitted(horizontal: false, vertical: true))
                }
            case .newThreadModel(let agent):
                if let draft = store.newThread {
                    ModelSheet(newThread: draft, store: store, viewing: agent)
                        .presentationSizing(.form.fitted(horizontal: false, vertical: true))
                }
            case .rewind(let tabId, let messageId):
                RewindSheet(store: store, tabId: tabId, messageId: messageId)
                    .presentationSizing(.form.fitted(horizontal: false, vertical: true))
            case .folders:
                FolderBrowser(store: store)
                    .presentationSizing(.form)
            case .files(let tabId):
                if let tab = store.tabs.first(where: { $0.id == tabId }) {
                    FileFinderSheet(store: store, project: tab.project) { file in
                        nav.sheet = nil
                        nav.show(.file(file), tabId: tabId, on: store)
                    }
                    .presentationSizing(.form)
                }
            case .settings(let page):
                SettingsSheet(store: store, hasDock: !phoneWidth, page: page)
                    .presentationDetents([.large])
                    .presentationCornerRadius(34)
                    .presentationSizing(.form)
            case .customizeDock:
                NavigationStack {
                    CustomizeDockView(store: store, showClose: true)
                }
                .presentationDetents([.large])
                .presentationCornerRadius(34)
                .presentationSizing(.form)
            }
        }
        .fullScreenCover(isPresented: $scanning, onDismiss: showNext) {
            QRScannerView(
                onScanned: { uri in
                    store.pair(uri: uri, deviceName: UIDevice.current.name)
                    show(.pairing)
                },
                onManual: { show(.pairing) },
                onClose: { scanning = false },
                notice: initialScanNotice
            )
        }
        .task {
            #if DEBUG
            if let scene = DebugScene.current {
                if let tabId = scene.tabId {
                    nav.path = [.thread(tabId)] + (scene.review.map { [.review(tabId: tabId, scope: $0, path: scene.reviewPath)] } ?? [])
                        + (scene.subagent.map { [.subagent(tabId: tabId, id: $0)] } ?? [])
                        + (scene.file.map { [.file(tabId: tabId, $0)] } ?? [])
                        + (scene.openTerminal.map { [.terminal(tabId: tabId, $0)] } ?? [])
                }
                nav.composing = scene.composing
                scanning = scene.scanning
                nav.sheet = scene.sheet
                if scene.showsPastThreads { nav.pastThreads = store.listedTabs.first?.project }
                if scene.opensPastThread, let project = nav.pastThreads {
                    try? await Task.sleep(for: .seconds(1))
                    if let thread = store.pastThreads(project: project).threads.dropFirst().first, let tabId = nav.openPastThread(thread, on: store) {
                        nav.open(tabId)
                    }
                }
                await scene.play(on: store)
                return
            }
            #endif
            store.startIfPaired()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                store.handleForeground()
                UNUserNotificationCenter.current().removeAllDeliveredNotifications()
                // The user may come back from iOS Settings with another answer.
                Task { store.setNotificationsBlocked(await NotificationsStatus.isBlocked()) }
            } else {
                store.saveDrafts()
            }
        }
    }

    private var phone: some View {
        NavigationStack(path: $nav.path) {
            HomeView(
                store: store,
                nav: $nav,
                searchFocused: $searchFocused,
                covered: phoneCovered,
                onOpenTab: { nav.open($0) },
                onOpenSheet: { nav.sheet = $0 },
                onScan: startScan,
                homePage: $homePage
            )
            .navigationDestination(for: Route.self) { route in
                RouteView(store: store, nav: $nav, route: route, leading: .back { nav.back() }, covered: phoneCovered) { nav.sheet = $0 }
            }
        }
        .background { WindowActionsPublisher { phoneActions } }
        .onChange(of: store.lastOpened?.id) {
            if let id = store.lastOpened?.tabId { nav.open(id) }
        }
    }

    private var phoneCovered: Bool { nav.sheet != nil || nav.pastThreads != nil }

    private func pastSheet(shown: Bool) -> Binding<PastProject?> {
        Binding(
            get: { shown && nav.sheet == nil ? nav.pastThreads.map(PastProject.init) : nil },
            set: { if $0 == nil && phoneWidth { nav.pastThreads = nil } }
        )
    }

    // The phone has no sidebar. Space details open in a sheet over the thread, from its button or ⌘\.
    private var phoneActions: WindowActions {
        let space = nav.tabId.map { tabId in
            let shown = if case .space = nav.sheet { true } else { false }
            return WindowActions.Toggle(shown: shown) { nav.sheet = shown ? nil : .space(tabId: tabId) }
        }
        let search = {
            nav.openSearch(listBesideThread: false)
            searchFocused = true
        }
        return WindowActions(store: store, nav: $nav, layout: .phone, open: { nav.open($0) }, search: search, sidebar: nil, space: space)
    }

    private var initialScanNotice: QRScannerView.Notice? {
        #if DEBUG
        DebugScene.current?.scanNotice
        #else
        nil
        #endif
    }

    private func startScan() {
        if nav.sheet != nil {
            next = .scan
            nav.sheet = nil
        } else {
            scanning = true
        }
    }

    private func show(_ sheet: ActiveSheet) {
        if scanning {
            next = .sheet(sheet)
            scanning = false
        } else {
            nav.sheet = sheet
        }
    }

    private func showNext() {
        guard let pending = next else { return }
        next = nil
        switch pending {
        case .sheet(let sheet): nav.sheet = sheet
        case .scan: scanning = true
        }
    }
}
