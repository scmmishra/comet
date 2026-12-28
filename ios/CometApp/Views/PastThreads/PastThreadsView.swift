import CometKit
import SwiftUI

// One project's past threads by date, newest first, with a search at the foot. The phone shows it in a sheet. The wide
// layout slides it over the thread list in the sidebar. A tap opens the thread and the list goes.
struct PastThreadsView: View {
    enum Presentation {
        case sheet
        case sidebar(onHide: () -> Void)
    }

    private static let staleOpacity = 0.45

    @Bindable var store: CometStore
    @Binding var nav: Navigation<ActiveSheet>
    let project: String
    let presentation: Presentation
    let onOpenTab: (String) -> Void

    @State private var query: String
    @FocusState private var searchFocused: Bool

    init(store: CometStore, nav: Binding<Navigation<ActiveSheet>>, project: String, presentation: Presentation, onOpenTab: @escaping (String) -> Void) {
        self.store = store
        _nav = nav
        self.project = project
        self.presentation = presentation
        self.onOpenTab = onOpenTab
        #if DEBUG
        _query = State(initialValue: DebugScene.current?.pastQuery ?? "")
        #else
        _query = State(initialValue: "")
        #endif
    }

    private var inSheet: Bool {
        if case .sheet = presentation { true } else { false }
    }

    private var ground: Color { inSheet ? CometTheme.sheet : CometTheme.side }
    private var cardFill: Color { inSheet ? CometTheme.card2 : CometTheme.card }
    private var list: PastThreads { store.pastThreads(project: project) }
    private var connected: Bool { store.connectionState.isConnected }
    private var offline: Bool { store.connectionState.isStale }
    private var projectName: String { store.project(project).name }

    var body: some View {
        VStack(spacing: 0) {
            header
            content
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                // Rows from before the connection dropped dim, as Home's do.
                .opacity(offline && !list.threads.isEmpty ? Self.staleOpacity : 1)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if !list.threads.isEmpty { field }
        }
        .background(ground.ignoresSafeArea())
        .onAppear(perform: load)
        .onChange(of: connected) { _, connected in
            if connected { load() }
        }
    }

    @ViewBuilder
    private var header: some View {
        switch presentation {
        case .sheet:
            ZStack(alignment: .top) {
                titles(alignment: .center)
                    .padding(.horizontal, 56)
                HStack {
                    Spacer()
                    GlassCircleButton(systemImage: "xmark", label: "Close", size: 32, iconSize: 14, action: close)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 10)
        case .sidebar(let onHide):
            HStack(alignment: .top, spacing: 4) {
                SidebarButton(systemImage: "chevron.left", label: "Back", action: close)
                    .keyboardShortcut(.cancelAction)
                titles(alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, SidebarButton.targetInset + 2)
                SidebarButton(action: onHide)
            }
            .padding(.top, SidebarButton.targetInset)
            .padding(.horizontal, SidebarButton.targetInset)
            .padding(.bottom, 4)
        }
    }

    private func titles(alignment: HorizontalAlignment) -> some View {
        VStack(alignment: alignment, spacing: 2) {
            Text("Past threads")
                .cometFont(17, weight: .semibold)
                .tracking(-0.3)
                .foregroundStyle(CometTheme.fg)
            HStack(spacing: 5) {
                ProjectMark(store: store, project: store.project(project), size: 14)
                Text(projectName)
            }
            .cometFont(12.5)
            .foregroundStyle(CometTheme.fg2)
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder
    private var content: some View {
        let list = list
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if list.threads.isEmpty {
            switch list.phase {
            case .failed(let reason):
                CenteredMessage(title: "Could not load past threads", message: reason) {
                    Button("Try Again", action: load)
                        .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 44))
                }
            case .loaded:
                CenteredMessage(title: "No past threads", message: "Threads you close in \(projectName) show up here.")
            case .notAsked where offline:
                CenteredMessage(title: "Can’t reach your Mac", message: PastThreadSearchResults.offlineNote)
            case .loading, .notAsked:
                scroll { PastThreadPlaceholder(fill: cardFill).padding(.top, 8) }
                    .scrollDisabled(true)
            }
        } else if !query.isEmpty {
            let found = store.searchPastThreads(query, project: project)
            if found.isEmpty {
                CenteredMessage(title: "No past threads match “\(query)”", message: "Search looks at the titles and branches of past threads.")
            } else {
                scroll { PastThreadCard(store: store, threads: found, fill: cardFill, highlight: query, onOpen: open).padding(.top, 8) }
            }
        } else {
            scroll {
                ForEach(store.pastThreadSections(project: project)) { section in
                    PastThreadLabel(title: section.title)
                        .padding(.leading, 8)
                        .padding(.top, 14)
                        .padding(.bottom, 4)
                    PastThreadCard(store: store, threads: section.threads, fill: cardFill, onOpen: open)
                }
            }
        }
    }

    private func scroll(@ViewBuilder _ rows: () -> some View) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) { rows() }
                .padding(.horizontal, 14)
                .padding(.bottom, 16)
        }
        .scrollDismissesKeyboard(.immediately)
    }

    private var field: some View {
        let onClose: (() -> Void)? = query.isEmpty ? nil : { clearSearch() }
        return HomeSearchField(query: $query, focused: $searchFocused, prompt: "Search past threads", onClose: onClose)
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
            .padding(.top, 16)
            .background(alignment: .bottom) {
                LinearGradient(stops: [.init(color: ground.opacity(0), location: 0), .init(color: ground, location: 0.62)], startPoint: .top, endPoint: .bottom)
                    .ignoresSafeArea(edges: .bottom)
                    .allowsHitTesting(false)
            }
    }

    private func load() {
        store.loadPastThreads(project: project)
    }

    private func close() {
        nav.pastThreads = nil
    }

    private func clearSearch() {
        query = ""
        searchFocused = false
    }

    private func open(_ thread: ThreadSummary) {
        if let tabId = nav.openPastThread(thread, on: store) { onOpenTab(tabId) }
    }
}
