import CometKit
import SwiftUI

// One screen of the navigation path, the same in the phone layout and the wide one.
struct RouteView: View {
    @Bindable var store: CometStore
    @Binding var nav: Navigation<ActiveSheet>
    let route: Route
    let leading: ThreadHeader.Leading
    let covered: Bool
    // The wide layout shows Space details and the model picker in place, and the rest as sheets.
    var spaceShown: Bool? = nil
    var splitAvailable: Bool = false
    var extraVisibleIds: [String] = []
    let onOpenSheet: (ActiveSheet) -> Void

    var body: some View {
        screen.environment(\.openTarget) { nav.show($0, tabId: route.tabId, on: store) }
    }

    @ViewBuilder
    private var screen: some View {
        switch route {
        case .thread(let tabId):
            if store.plugins.showsWorkspace(tabId) {
                PluginWorkspaceView(
                    store: store,
                    tabId: tabId,
                    covered: covered,
                    focusComposer: sceneFocusesComposer,
                    viewing: sceneGallery,
                    scrolledTo: sceneScrolledTo,
                    jumpToEnd: sceneJumpToEnd,
                    leading: leading,
                    spaceShown: spaceShown,
                    splitAvailable: splitAvailable,
                    extraVisibleIds: extraVisibleIds,
                    onOpenSheet: onOpenSheet
                )
                .navigationBarBackButtonHidden(true)
            } else {
                ThreadView(
                    store: store,
                    tabId: tabId,
                    covered: covered,
                    focusComposer: sceneFocusesComposer,
                    viewing: sceneGallery,
                    scrolledTo: sceneScrolledTo,
                    jumpToEnd: sceneJumpToEnd,
                    leading: leading,
                    spaceShown: spaceShown,
                    onOpenSheet: onOpenSheet
                )
                .linksOpenTargets()
                .navigationBarBackButtonHidden(true)
            }
        case .workspaceSidebar(let tabId):
            PluginSidebarView(
                store: store,
                tabId: tabId,
                presentation: .screen(onBack: { nav.back() }, onOpenItem: { nav.openWorkspaceItem(tabId) })
            )
            .navigationBarBackButtonHidden(true)
        case .review(let tabId, let scope, let path):
            ReviewView(store: store, tabId: tabId, scope: scope, path: path, onBack: { nav.back() })
                .navigationBarBackButtonHidden(true)
        case .subagent(let tabId, let id):
            SubagentView(store: store, tabId: tabId, subagentId: id, onOpen: { nav.openSubagent($0, tabId: tabId) }, onBack: { nav.back() })
                .navigationBarBackButtonHidden(true)
        case .file(let tabId, let file):
            FileScreen(store: store, project: store.tabs.first { $0.id == tabId }?.project, reference: file, onBack: { nav.back() })
                .navigationBarBackButtonHidden(true)
        case .terminal(_, let terminal):
            TerminalScreenView(store: store, terminal: terminal, onBack: { nav.back() })
                .navigationBarBackButtonHidden(true)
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
}
