import CometKit
import SwiftUI

enum ActiveSheet: String, Identifiable {
    case connect
    case newTab
    case cards

    var id: String { rawValue }
}

struct RootView: View {
    @Environment(\.scenePhase) private var scenePhase
    @Bindable var store: CometStore
    @Binding var themeRaw: String

    @State private var path: [String] = []
    @State private var activeSheet: ActiveSheet?

    var body: some View {
        NavigationStack(path: $path) {
            TabsHomeView(
                store: store,
                themeRaw: $themeRaw,
                onOpenTab: { tabId in
                    store.openTab(tabId)
                    path.append(tabId)
                },
                onOpenSheet: { activeSheet = $0 }
            )
            .navigationDestination(for: String.self) { tabId in
                ThreadView(
                    store: store,
                    tabId: tabId,
                    onBack: {
                        store.leaveTab()
                        if !path.isEmpty { path.removeLast() }
                    },
                    onOpenCards: {
                        activeSheet = .cards
                    }
                )
                .navigationBarBackButtonHidden(true)
            }
        }
        .sheet(item: $activeSheet) { sheet in
            switch sheet {
            case .connect:
                ConnectMacSheet(store: store)
                    .presentationDetents([.medium, .large])
                    .presentationCornerRadius(34)
                    .presentationBackgroundInteraction(.disabled)
            case .newTab:
                NewSessionSheet(store: store) { newTabId in
                    activeSheet = nil
                    store.openTab(newTabId)
                    path = [newTabId]
                }
                .presentationDetents([.medium, .large])
                .presentationCornerRadius(34)
            case .cards:
                if let tabId = path.last ?? store.activeTabId,
                   let tab = store.tabs.first(where: { $0.id == tabId })
                {
                    CardsSheet(store: store, tab: tab)
                        .presentationDetents([.medium])
                        .presentationCornerRadius(34)
                }
            }
        }
        .task {
            #if targetEnvironment(macCatalyst) || targetEnvironment(simulator)
            store.startForDevIfAvailable()
            #else
            store.startIfPaired()
            #endif
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                store.handleForeground()
            }
        }
    }
}
