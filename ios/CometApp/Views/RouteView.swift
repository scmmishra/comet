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
        switch route {
        case .thread(let tabId):
            if showsWorkspace(tabId) {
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
                    onOpenSheet: onOpenSheet,
                    onReview: { openReview(tabId, scope: $0) }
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
                    onOpenSheet: onOpenSheet,
                    onReview: { openReview(tabId, scope: $0) }
                )
                .navigationBarBackButtonHidden(true)
            }
        case .workspaceSidebar(let tabId):
            PluginSidebarView(
                store: store,
                tabId: tabId,
                presentation: .screen(onBack: { nav.back() }, onOpenItem: { nav.openWorkspaceItem(tabId) })
            )
            .navigationBarBackButtonHidden(true)
        case .review(let tabId, let scope):
            ReviewView(store: store, tabId: tabId, scope: scope, onBack: { nav.back() })
                .navigationBarBackButtonHidden(true)
        case .subagent(let tabId, let id):
            SubagentView(store: store, tabId: tabId, subagentId: id, onOpen: { nav.openSubagent($0, tabId: tabId) }, onBack: { nav.back() })
                .navigationBarBackButtonHidden(true)
        }
    }

    // The store keeps the scope a review shows, so the one asked for replaces the last one picked.
    private func openReview(_ tabId: String, scope: ReviewScope) {
        store.setReviewScope(scope, for: tabId)
        nav.path.append(.review(tabId: tabId, scope: scope))
    }

    private func showsWorkspace(_ tabId: String) -> Bool {
        store.plugins.isWorkspace(tabId) || !(store.plugins.layouts[tabId]?.panels.isEmpty ?? true)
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
