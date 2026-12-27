import CometKit
import SwiftUI

// The iPad layout: the thread list in a sidebar, the open thread or the new thread beside it, and the thread's Space
// details on the right. A docked sidebar sits beside the thread and the button hides it. Otherwise it slides over the
// thread, and a tap on a row or on the thread hides it again. Space details take a column of their own where the
// window has room, and slide over the thread where it has not. Review takes the whole window.
struct WideLayout: View {
    private static let sidebarWidth: CGFloat = 340
    private static let spaceWidth: CGFloat = 320
    private static let margin: CGFloat = 8
    private static let radius: CGFloat = 28
    private static let barInset: CGFloat = 14
    private static let slide = Animation.snappy(duration: 0.3)

    @Bindable var store: CometStore
    @Binding var nav: Navigation<ActiveSheet>
    @Binding var homePage: HomePage
    let docked: Bool
    let spaceColumn: Bool
    let onScan: () -> Void

    @State private var hidden: Bool
    @State private var slidOver: Bool
    @State private var spaceShown: Bool
    @State private var macShown = false
    @FocusState private var searchFocused: Bool
    @State private var spaceDrag = PanelDrag(width: Self.spaceWidth + Self.margin)
    @State private var pastDrag = PanelDrag(width: Self.sidebarWidth)
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    init(store: CometStore, nav: Binding<Navigation<ActiveSheet>>, homePage: Binding<HomePage>, docked: Bool, spaceColumn: Bool, onScan: @escaping () -> Void) {
        self.store = store
        _nav = nav
        _homePage = homePage
        self.docked = docked
        self.spaceColumn = spaceColumn
        self.onScan = onScan
        #if DEBUG
        if let scene = DebugScene.current {
            _hidden = State(initialValue: scene.hidesSidebar)
            _slidOver = State(initialValue: scene.slidesSidebarOver || (!docked && scene.tabId == nil && !scene.composing))
            _spaceShown = State(initialValue: scene.showsSpace)
            return
        }
        #endif
        _hidden = State(initialValue: false)
        _slidOver = State(initialValue: !docked && Self.sidebarFirst(nav.wrappedValue))
        _spaceShown = State(initialValue: false)
    }

    // With no thread open, the sidebar is all there is to look at. Past threads asked for on the phone layout show in it.
    private static func sidebarFirst(_ nav: Navigation<ActiveSheet>) -> Bool {
        (nav.tabId == nil && !nav.composing) || nav.pastThreads != nil
    }

    private var tab: TabInfo? { nav.tabId.flatMap { id in store.tabs.first { $0.id == id } } }

    private var showsPluginViews: Bool {
        guard let tab else { return false }
        return store.plugins.isWorkspace(tab.id) || !(store.plugins.layouts[tab.id]?.panels.isEmpty ?? true)
    }

    // What the thread's own column does not report: a workspace page in the sidebar beside another thread, or no plugin
    // view at all.
    private var wideSidebarOnlyVisibility: SidebarOnlyVisibility {
        if sidebarShown, case .workspace(let workspaceId) = homePage, workspaceId != tab?.id,
           let viewId = store.plugins.layouts[workspaceId]?.sidebar?.id {
            return SidebarOnlyVisibility(openTabId: tab?.id, report: .sidebar(tabId: workspaceId, viewId: viewId))
        }
        return SidebarOnlyVisibility(openTabId: tab?.id, report: showsPluginViews ? .leftToThread : .nothing)
    }

    private var reviewing: Bool {
        if case .review = nav.over.last { true } else { false }
    }

    private var sidebarShown: Bool { !reviewing && (docked ? !hidden : slidOver) }
    private var spaceOpen: Bool { spaceShown && tab != nil && !reviewing }
    // Space details hold their place in the window. A panel swiped away gives it up as the finger lets go.
    private var spaceHeld: Bool { spaceOpen && !spaceDrag.closing }
    private var covered: Bool { nav.sheet != nil || (!docked && slidOver) || (!spaceColumn && spaceHeld) }

    private var insets: ColumnInsets {
        ColumnInsets(
            leading: docked && sidebarShown ? Self.sidebarWidth + Self.margin : 0,
            trailing: spaceColumn && spaceHeld ? Self.spaceWidth + Self.margin * 2 : 0
        )
    }

    var body: some View {
        ZStack(alignment: .topLeading) {
            detail
                .environment(\.wideLayout, true)
                .padding(.leading, insets.leading)
                .padding(.trailing, insets.trailing)
                // The column takes its new width at once, so its text, code and rows lay out once and not on every
                // frame. Only the offsets that follow its middle and its edges animate.
                .transaction(value: insets) { $0.animation = nil }
                .modifier(FollowColumn(insets: insets, settled: insets))
            if (!docked && slidOver) || (!spaceColumn && spaceOpen) {
                PanelScrim(drag: slidOver ? nil : spaceDrag)
                    .ignoresSafeArea()
                    .onTapGesture(perform: hidePanels)
                    .allowsHitTesting(slidOver || spaceHeld)
                    .accessibilityAddTraits(.isButton)
                    .accessibilityLabel(slidOver ? "Hide Sidebar" : "Hide Space Details")
                    .transition(.opacity)
            }
            if sidebarShown {
                sidebar
                    .transition(.move(edge: .leading))
            }
            if spaceOpen, let tab {
                space(tab)
                    .modifier(SwipeToClosePanel(drag: spaceDrag) { setSpace(false) })
                    .frame(maxWidth: .infinity, alignment: .trailing)
                    .transition(reduceMotion ? .opacity : .move(edge: .trailing))
            }
        }
        .background(CometTheme.ground.ignoresSafeArea())
        .background { WindowActionsPublisher { actions } }
        .onChange(of: store.lastOpened?.id) {
            if let id = store.lastOpened?.tabId { open(id) }
        }
        // A docked sidebar shows a workspace beside its own canvas. One that slides over leaves the open thread alone
        // until the user picks an item.
        .onChange(of: homePage) { _, next in
            if docked, case .workspace(let tabId) = next, nav.tabId != tabId { nav.open(tabId) }
        }
        // A shortcut or a link can open a workspace without its page.
        .onChange(of: nav.tabId) { _, tabId in
            guard let tabId, store.allWorkspaceTabs.contains(where: { $0.id == tabId }) else { return }
            if homePage != .workspace(tabId) { homePage = .workspace(tabId) }
        }
        .task(id: wideSidebarOnlyVisibility) {
            switch wideSidebarOnlyVisibility.report {
            case .sidebar(let tabId, let viewId): store.setPluginVisible(tabId: tabId, views: [viewId])
            case .nothing: store.setPluginVisible(tabId: nil, views: [])
            case .leftToThread: break
            }
        }
        .onChange(of: docked) { slidOver = !docked && Self.sidebarFirst(nav) }
        .onChange(of: nav.pastThreads) { _, project in
            if project != nil && !sidebarShown { showSidebar() }
        }
        .onChange(of: nav.composing) { _, composing in
            if composing { withAnimation(Self.slide) { slidOver = false } }
        }
        // A Space or Mac sheet asked for before the window widened, or by a debug scene, moves into its panel or popover.
        .onChange(of: nav.sheet, initial: true) { _, sheet in
            switch sheet {
            case .space:
                nav.sheet = nil
                setSpace(true)
            case .mac:
                nav.sheet = nil
                // A popover cannot show while the sheet it replaces still leaves the screen.
                Task {
                    try? await Task.sleep(for: .seconds(0.5))
                    macShown = true
                }
            default:
                break
            }
        }
    }

    // Past threads slide in over the sidebar's pages, which stay as they were underneath.
    private var sidebar: some View {
        ZStack {
            HomeView(
                store: store,
                nav: $nav,
                searchFocused: $searchFocused,
                covered: nav.sheet != nil,
                onOpenTab: open,
                onOpenSheet: { nav.sheet = $0 },
                onScan: onScan,
                homePage: $homePage,
                sidebar: HomeSidebar(selected: nav.tabId, onHide: hideSidebar, macShown: $macShown)
            )
            .accessibilityHidden(nav.pastThreads != nil)
            if let project = nav.pastThreads {
                PastThreadsView(store: store, nav: $nav, project: project, presentation: .sidebar(onHide: hideSidebar), onOpenTab: open)
                    .modifier(SwipeToClosePanel(drag: pastDrag) { nav.pastThreads = nil })
                    .transition(reduceMotion ? .opacity : .move(edge: .trailing))
            }
        }
        .animation(reduceMotion ? .easeOut(duration: 0.2) : Self.slide, value: nav.pastThreads)
        .safeAreaPadding(.bottom, Self.barInset)
        .frame(width: Self.sidebarWidth)
        .panel(radius: Self.radius)
        .padding([.leading, .top, .bottom], Self.margin)
        .ignoresSafeArea(.container, edges: .bottom)
        // The keyboard rises over the sidebar and leaves it as it is.
        .ignoresSafeArea(.keyboard)
    }

    private func space(_ tab: TabInfo) -> some View {
        let onClose: (() -> Void)? = spaceColumn ? nil : { setSpace(false) }
        return SpaceSheet(store: store, tab: tab, presentation: .panel(onClose: onClose)) {
            nav.show(.review(.git), tabId: tab.id, on: store)
        }
        // A file opens in the thread's column, so details that slide over it go.
        .opensTargets { target in
            if !spaceColumn { setSpace(false) }
            nav.show(target, tabId: tab.id, on: store)
        }
        .environment(\.wideLayout, true)
        .frame(width: Self.spaceWidth)
        .panel(radius: Self.radius)
        .padding([.trailing, .top, .bottom], Self.margin)
        .ignoresSafeArea(.container, edges: .bottom)
    }

    @ViewBuilder
    private var detail: some View {
        if nav.composing {
            NewThreadColumn(
                store: store,
                covered: covered,
                leading: leading,
                onBrowse: { nav.sheet = .folders },
                onModel: { nav.sheet = .newThreadModel() },
                onSent: open
            )
        } else if let tab {
            let sidebarVisibleId: [String] = (sidebarShown && homePage == .workspace(tab.id))
                ? (store.plugins.layouts[tab.id]?.sidebar.map { [$0.id] } ?? [])
                : []
            NavigationStack(path: $nav.over) {
                RouteView(
                    store: store,
                    nav: $nav,
                    route: .thread(tab.id),
                    leading: leading,
                    covered: covered,
                    spaceShown: spaceHeld,
                    splitAvailable: docked && !spaceHeld,
                    extraVisibleIds: sidebarVisibleId,
                    onOpenSheet: openSheet
                )
                    .navigationDestination(for: Route.self) { route in
                        RouteView(store: store, nav: $nav, route: route, leading: .back { nav.back() }, covered: covered, onOpenSheet: openSheet)
                    }
            }
            // Each thread starts with its own scroll and its own stack.
            .id(tab.id)
        } else {
            NoThreadView(store: store, covered: covered, underSidebar: !docked && slidOver, leading: leading) {
                $nav.startNewThread(on: store)
            }
        }
    }

    private var actions: WindowActions {
        let sidebar = reviewing ? nil : WindowActions.Toggle(shown: sidebarShown, action: sidebarShown ? hideSidebar : showSidebar)
        let space = tab.flatMap { tab in
            reviewing ? nil : WindowActions.Toggle(shown: spaceOpen) { openSheet(.space(tabId: tab.id)) }
        }
        return WindowActions(store: store, nav: $nav, layout: .wide(docked: docked, spaceColumn: spaceColumn), open: open, search: reviewing ? nil : { openSearch() }, sidebar: sidebar, space: space)
    }

    private var leading: ThreadHeader.Leading {
        docked && !hidden ? .none : .sidebar(showSidebar, marked: docked || !slidOver)
    }

    // Space details open beside the thread, and the same button closes them.
    private func openSheet(_ sheet: ActiveSheet) {
        if case .space = sheet {
            setSpace(!spaceShown)
        } else {
            nav.sheet = sheet
        }
    }

    private func open(_ tabId: String) {
        nav.open(tabId)
        if !docked { withAnimation(Self.slide) { slidOver = false } }
    }

    // Search shows at the foot of the sidebar, and may still be open there from the last time.
    private func openSearch() {
        nav.openSearch(listBesideThread: true)
        searchFocused = true
        showSidebar()
    }

    private func showSidebar() {
        withAnimation(Self.slide) {
            if docked { hidden = false } else { slidOver = true }
        }
    }

    private func hideSidebar() {
        withAnimation(Self.slide) {
            if docked { hidden = true } else { slidOver = false }
        }
    }

    private func hidePanels() {
        if !docked { withAnimation(Self.slide) { slidOver = false } }
        if !spaceColumn { setSpace(false) }
    }

    // The Space button, ✕, a tap on the scrim and a swipe all end here.
    private func setSpace(_ shown: Bool) {
        // Before the panel comes back, also when the last one is still on its way out.
        if shown { spaceDrag.reset() }
        withAnimation(reduceMotion ? .easeOut(duration: 0.2) : Self.slide) { spaceShown = shown }
    }
}

private nonisolated struct SidebarOnlyVisibility: Equatable {
    enum Report: Equatable {
        case sidebar(tabId: String, viewId: String)
        case nothing
        case leftToThread
    }

    // A change of thread reports again, also when the report stays the same.
    let openTabId: String?
    let report: Report
}

private nonisolated struct ColumnInsets: Equatable {
    var leading: CGFloat
    var trailing: CGFloat
}

// Moves the column from where it was to where it is, as the sidebar or Space details slide in or out. The thread's
// text centres in the column, so the column moves by its middle, and the buttons at its edges by the rest.
private nonisolated struct FollowColumn: ViewModifier, Animatable {
    var insets: ColumnInsets
    let settled: ColumnInsets

    var animatableData: AnimatablePair<CGFloat, CGFloat> {
        get { AnimatablePair(insets.leading, insets.trailing) }
        set { insets = ColumnInsets(leading: newValue.first, trailing: newValue.second) }
    }

    func body(content: Content) -> some View {
        let leading = insets.leading - settled.leading
        let trailing = insets.trailing - settled.trailing
        let middle = (leading - trailing) / 2
        content
            .environment(\.columnEdgeShift, ColumnEdgeShift(leading: leading - middle, trailing: -trailing - middle))
            .offset(x: middle)
    }
}

private extension View {
    func panel(radius: CGFloat) -> some View {
        modifier(Panel(radius: radius))
    }
}

// The sidebar and Space details float on the window. The shadow comes from a plain shape, not from the panel's
// content, so it costs nothing to draw while the panel slides. The mock's shadow has a negative spread, which keeps it
// almost only under the panel. SwiftUI has no spread, so the shape that casts it is inset by the spread instead.
private struct Panel: ViewModifier {
    private static let shadowRadius: CGFloat = 18
    private static let shadowY: CGFloat = 12

    let radius: CGFloat
    @Environment(\.colorScheme) private var scheme

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
        let dark = scheme == .dark
        content
            .background(CometTheme.side)
            .clipShape(shape)
            .overlay { shape.strokeBorder(CometTheme.glassEdge, lineWidth: 0.5) }
            .background {
                shape.inset(by: dark ? 14 : 16)
                    .fill(CometTheme.side)
                    .shadow(color: .black.opacity(dark ? 0.35 : 0.18), radius: Self.shadowRadius, y: Self.shadowY)
            }
    }
}
