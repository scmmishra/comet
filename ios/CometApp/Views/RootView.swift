import CometKit
import SwiftUI

enum Route: Hashable {
    case thread(String)
    case review(tabId: String, scope: ReviewScope)
    case subagent(tabId: String, id: String)
}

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
    @Bindable var store: CometStore

    @State private var path: [Route] = []
    @State private var activeSheet: ActiveSheet?
    @State private var composing = false
    @State private var scanning = false
    @State private var next: Next?

    var body: some View {
        NavigationStack(path: $path) {
            HomeView(
                store: store,
                composing: $composing,
                covered: activeSheet != nil,
                onOpenTab: { tabId in
                    store.openTab(tabId)
                    path.append(.thread(tabId))
                },
                onOpenSheet: { activeSheet = $0 },
                onScan: startScan
            )
            .navigationDestination(for: Route.self) { route in
                switch route {
                case .thread(let tabId):
                    ThreadView(
                        store: store,
                        tabId: tabId,
                        covered: activeSheet != nil,
                        focusComposer: sceneFocusesComposer,
                        viewing: sceneGallery,
                        scrolledTo: sceneScrolledTo,
                        jumpToEnd: sceneJumpToEnd,
                        onBack: back,
                        onOpenSheet: { activeSheet = $0 },
                        onReview: { path.append(.review(tabId: tabId, scope: $0)) }
                    )
                    .navigationBarBackButtonHidden(true)
                case .review(let tabId, let scope):
                    ReviewView(store: store, tabId: tabId, scope: scope, onBack: back)
                        .navigationBarBackButtonHidden(true)
                case .subagent(let tabId, let id):
                    SubagentView(store: store, tabId: tabId, subagentId: id, onBack: back)
                        .navigationBarBackButtonHidden(true)
                }
            }
        }
        // A tap on the back button and the system's swipe back both end here. Review and a subagent sit over their
        // thread, so going back from them does not leave the thread.
        .onChange(of: path) { old, new in
            if old.contains(where: \.isThread) && !new.contains(where: \.isThread) { store.leaveTab() }
        }
        // A `comet://pair` link starts pairing with nothing on screen to show it.
        .onChange(of: store.connectionState) { _, state in
            guard activeSheet == nil, !scanning, next == nil else { return }
            switch state {
            case .connecting, .pairingPending, .pairingFailed: activeSheet = .pairing
            case .unpaired, .connectingToMac, .connected, .reconnecting, .disconnected, .revoked: break
            }
        }
        .sheet(item: $activeSheet, onDismiss: showNext) { sheet in
            switch sheet {
            case .mac:
                MacSheet(store: store)
            case .pairing:
                PairingSheet(store: store, onScan: startScan)
            case .space(let tabId):
                if let tab = store.tabs.first(where: { $0.id == tabId }) {
                    SpaceSheet(store: store, tab: tab) {
                        activeSheet = nil
                        path.append(.review(tabId: tabId, scope: .git))
                    } onSubagent: { id in
                        activeSheet = nil
                        path.append(.subagent(tabId: tabId, id: id))
                    }
                }
            case .model(let tabId, let agent):
                if let tab = store.tabs.first(where: { $0.id == tabId }) {
                    ModelSheet(
                        agents: store.agents,
                        choice: store.modelChoice(for: tab),
                        viewing: agent,
                        handOver: store.session(for: tabId).busy ? .blocked : .note,
                        onPick: { store.pickModel(tabId: tabId, agent: $0, model: $1) },
                        onEffort: { store.setEffort(tabId: tabId, $0) },
                        onMode: { store.setPermissionMode(tabId: tabId, $0) }
                    )
                }
            case .newThreadModel(let agent):
                if let draft = store.newThread {
                    ModelSheet(
                        agents: store.agents,
                        choice: draft.choice,
                        viewing: agent,
                        handOver: .none,
                        onPick: { store.pickNewThreadModel(agent: $0, model: $1) },
                        onEffort: store.setNewThreadEffort,
                        onMode: store.setNewThreadMode
                    )
                }
            case .folders:
                FolderBrowser(store: store)
            case .settings(let page):
                SettingsSheet(store: store, page: page)
                    .presentationDetents([.large])
                    .presentationCornerRadius(34)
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
                    store.openTab(tabId)
                    path = [.thread(tabId)] + (scene.review.map { [.review(tabId: tabId, scope: $0)] } ?? [])
                        + (scene.subagent.map { [.subagent(tabId: tabId, id: $0)] } ?? [])
                }
                composing = scene.composing
                scanning = scene.scanning
                activeSheet = scene.sheet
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

    private var sceneFocusesComposer: Bool {
        #if DEBUG
        DebugScene.current?.focusesComposer == true
        #else
        false
        #endif
    }

    private var sceneScrolledTo: ScrollPosition? {
        #if DEBUG
        DebugScene.current?.scrolledTo
        #else
        nil
        #endif
    }

    private var sceneJumpToEnd: Duration? {
        #if DEBUG
        DebugScene.current?.jumpToEnd
        #else
        nil
        #endif
    }

    private var sceneGallery: ImageGallery? {
        #if DEBUG
        DebugScene.current?.gallery
        #else
        nil
        #endif
    }

    private var initialScanNotice: QRScannerView.Notice? {
        #if DEBUG
        DebugScene.current?.scanNotice
        #else
        nil
        #endif
    }

    private func back() {
        if !path.isEmpty { path.removeLast() }
    }

    private func startScan() {
        if activeSheet != nil {
            next = .scan
            activeSheet = nil
        } else {
            scanning = true
        }
    }

    private func show(_ sheet: ActiveSheet) {
        if scanning {
            next = .sheet(sheet)
            scanning = false
        } else {
            activeSheet = sheet
        }
    }

    private func showNext() {
        guard let pending = next else { return }
        next = nil
        switch pending {
        case .sheet(let sheet): activeSheet = sheet
        case .scan: scanning = true
        }
    }
}

private extension Route {
    var isThread: Bool {
        if case .thread = self { true } else { false }
    }
}
