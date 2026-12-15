import CometKit
import SwiftUI

enum ActiveSheet: Hashable, Identifiable {
    case mac
    case pairing
    case space(tabId: String)
    case model(tabId: String, agent: AgentId? = nil)
    case newThreadModel(agent: AgentId? = nil)
    case folders
    case settings(page: SettingsPage? = nil)

    var id: Self { self }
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
    @State private var scanning = false
    @State private var next: Next?

    init(store: CometStore) {
        self.store = store
        var nav = Navigation<ActiveSheet>()
        nav.searching = !store.searchQuery.isEmpty
        _nav = State(initialValue: nav)
    }

    var body: some View {
        GeometryReader { proxy in
            let layout = WindowLayout(
                isPhone: UIDevice.current.userInterfaceIdiom == .phone, regularWidth: sizeClass == .regular, width: proxy.size.width
            )
            // Pairing and a removed Mac fill the window in every layout.
            if case .wide(let docked, let spaceColumn) = layout, store.connectionState.pairedMac != nil {
                WideLayout(store: store, nav: $nav, docked: docked, spaceColumn: spaceColumn, onScan: startScan)
            } else {
                phone
            }
        }
        .modifier(HardwareKeyboardWatch())
        // Every way into or out of a thread ends here, in both layouts. A change of layout keeps the thread open, so its
        // older pages keep loading. Review and a subagent sit over their thread, so going back from them does not
        // leave the thread.
        .onChange(of: nav.tabId) { _, tabId in
            if let tabId { store.openTab(tabId) } else { store.leaveTab() }
        }
        // A `comet://pair` link starts pairing with nothing on screen to show it.
        .onChange(of: store.connectionState) { _, state in
            guard nav.sheet == nil, !scanning, next == nil else { return }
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
                        nav.path.append(.subagent(tabId: tabId, id: id))
                    }) {
                        nav.sheet = nil
                        nav.path.append(.review(tabId: tabId, scope: .git))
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
            case .folders:
                FolderBrowser(store: store)
                    .presentationSizing(.form)
            case .settings(let page):
                SettingsSheet(store: store, page: page)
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
                    nav.path = [.thread(tabId)] + (scene.review.map { [.review(tabId: tabId, scope: $0)] } ?? [])
                        + (scene.subagent.map { [.subagent(tabId: tabId, id: $0)] } ?? [])
                }
                nav.composing = scene.composing
                scanning = scene.scanning
                nav.sheet = scene.sheet
                await scene.play(on: store)
                return
            }
            #endif
            store.startIfPaired()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                store.handleForeground()
            }
        }
    }

    private var phone: some View {
        NavigationStack(path: $nav.path) {
            HomeView(
                store: store,
                nav: $nav,
                covered: nav.sheet != nil,
                onOpenTab: { nav.open($0) },
                onOpenSheet: { nav.sheet = $0 },
                onScan: startScan
            )
            .navigationDestination(for: Route.self) { route in
                RouteView(store: store, nav: $nav, route: route, leading: .back { nav.back() }, covered: nav.sheet != nil) { nav.sheet = $0 }
            }
        }
        .background { WindowActionsPublisher { phoneActions } }
    }

    // The phone has no sidebar. Space details open in a sheet over the thread, from its button or ⌘\.
    private var phoneActions: WindowActions {
        let space = nav.tabId.map { tabId in
            let shown = if case .space = nav.sheet { true } else { false }
            return WindowActions.Toggle(shown: shown) { nav.sheet = shown ? nil : .space(tabId: tabId) }
        }
        return WindowActions(store: store, nav: $nav, layout: .phone, open: { nav.open($0) }, sidebar: nil, space: space)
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
