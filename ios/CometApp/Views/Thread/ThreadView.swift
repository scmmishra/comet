import CometKit
import SwiftUI

struct ThreadView: View {
    // How close to the end counts as reading the end, so new text keeps the thread at the bottom.
    private static let pinSlack: CGFloat = 48
    // How many screens above the end the scroll-to-end button shows.
    private static let farScreens: CGFloat = 2
    private static let endButtonIn = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.16)
    private static let endButtonOut = Animation.easeOut(duration: 0.12)

    @Bindable var store: CometStore
    let tabId: String
    let covered: Bool
    private let opensAtEnd: Bool
    let onBack: () -> Void
    let onOpenSheet: (ActiveSheet) -> Void
    let onReview: (ReviewScope) -> Void

    @State private var position: ScrollPosition
    @State private var pinned: Bool
    @State private var composerFocused: Bool
    @State private var gallery: ImageGallery?
    @State private var scrolling = false
    @State private var atEnd = true
    // Far from the end by the user's own scroll. The lazy stack's corrections of its height guess change the distance,
    // so the button follows it only while the user scrolls, and once when a thread opens away from the end.
    @State private var far = false
    @State private var farFromEnd = false
    @State private var measuredFar = false
    @State private var unseen = false
    @State private var lineDiffs = LineDiffs()

    init(
        store: CometStore, tabId: String, covered: Bool, focusComposer: Bool = false, viewing: ImageGallery? = nil, scrolledTo: CGFloat? = nil,
        onBack: @escaping () -> Void, onOpenSheet: @escaping (ActiveSheet) -> Void, onReview: @escaping (ReviewScope) -> Void
    ) {
        self.store = store
        self.tabId = tabId
        self.covered = covered
        self.onBack = onBack
        self.onOpenSheet = onOpenSheet
        self.onReview = onReview
        _composerFocused = State(initialValue: focusComposer)
        _gallery = State(initialValue: viewing)
        _position = State(initialValue: scrolledTo.map { ScrollPosition(y: $0) } ?? ScrollPosition(edge: .bottom))
        opensAtEnd = scrolledTo == nil
        _pinned = State(initialValue: opensAtEnd)
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var tab: TabInfo? { store.tabs.first { $0.id == tabId } }
    private var session: TabSessionState { store.session(for: tabId) }

    var body: some View {
        Group {
            if session.history == .notLoaded, let reason = session.historyError {
                CenteredMessage(title: "Could not load the thread", message: reason) {
                    Button("Retry") { store.retryHistory(tabId: tabId) }
                        .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 44))
                }
            } else if session.history == .notLoaded {
                ThreadLoadingView()
            } else if session.items.isEmpty, let tab {
                ThreadEmptyView(agent: tab.agent, projectName: tab.projectName)
            } else {
                thread
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
        // Runs beside the thread's own buttons and links, so a tap still reaches them, and the keyboard closes too.
        .simultaneousGesture(TapGesture().onEnded { composerFocused = false }, isEnabled: composerFocused)
        .background(CometTheme.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            ThreadHeader(
                title: tab?.title ?? "Thread",
                subtitle: tab.map(store.place) ?? "",
                attention: store.otherAttention(excluding: tabId),
                busy: session.busy,
                onBack: onBack,
                onDetails: { onOpenSheet(.space(tabId: tabId)) },
                onStop: { store.interrupt(tabId: tabId) },
                onClear: { store.clearThread(tabId: tabId) }
            )
            .background { GroundFade(edge: .top) }
        }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            VStack(spacing: 8) {
                if !covered, let notice = store.notice {
                    NoticeToast(notice: notice, onDismiss: store.dismissNotice)
                }
                if let tab {
                    ComposerDock(store: store, tab: tab, focused: $composerFocused, onOpenModel: { onOpenSheet(.model(tabId: tabId)) })
                        .background { GroundFade(edge: .bottom) }
                        .overlay(alignment: .top) { endButton }
                }
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .background { EdgeSwipeBack().frame(width: 0, height: 0) }
        .fullScreenCover(item: $gallery) { gallery in
            ImageViewer(gallery: gallery) {
                // The viewer has already slid away with the finger, so the cover goes without its own animation.
                var instant = Transaction()
                instant.disablesAnimations = true
                withTransaction(instant) { self.gallery = nil }
            }
        }
    }

    private var thread: some View {
        let latestChanges = session.items.last { if case .changes = $0 { true } else { false } }?.id
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: 6) {
                ForEach(session.lines) { line in
                    // Only the latest turn's changes can be reviewed: the core keeps the bounds of that turn alone.
                    ThreadLineView(
                        line: line,
                        changesExpanded: openBinding(line.id),
                        onReview: line.id == latestChanges ? { onReview(.turn) } : nil,
                        onToggle: { toggle(line.id) }
                    ) { images, start in
                        gallery = ImageGallery(id: line.id, images: images, index: start)
                    }
                }
            }
            .padding(.horizontal, ThreadMetrics.inset)
            .padding(.top, 12)
            // Clears the fade above the dock, so the last row at the end reads in full.
            .padding(.bottom, GroundFade.rise)
        }
        .environment(\.lineDiffs, lineDiffs)
        .environment(\.skillNames, Set(tab.map { store.skills(project: $0.project, agent: $0.agent).map(\.name) } ?? []))
        .scrollPosition($position)
        .defaultScrollAnchor(.top, for: .alignment)
        // A scene that opens the thread away from the end needs the top anchor, or the scroll view moves it to the end.
        .defaultScrollAnchor(opensAtEnd ? .bottom : .top, for: .initialOffset)
        .scrollDismissesKeyboard(.immediately)
        .scrollEdgeEffectStyle(.soft, for: .top)
        // Only the user's own scroll pins or unpins the thread. A lazy stack that corrects its guess of a row's height
        // moves the end, and that must not unpin it.
        .onScrollPhaseChange { _, phase in
            scrolling = phase == .tracking || phase == .interacting || phase == .decelerating
            if scrolling { pinned = atEnd } else { farFromEnd = far }
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentOffset.y + geometry.containerSize.height - geometry.contentInsets.bottom >= geometry.contentSize.height - Self.pinSlack
        } action: { _, end in
            atEnd = end
            if scrolling { pinned = end }
            if end { unseen = false }
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            let visible = geometry.containerSize.height - geometry.contentInsets.top - geometry.contentInsets.bottom
            let shownEnd = geometry.contentOffset.y + geometry.containerSize.height - geometry.contentInsets.bottom
            return geometry.contentSize.height - shownEnd > visible * Self.farScreens
        } action: { _, isFar in
            far = isFar
            if scrolling || !measuredFar { farFromEnd = isFar }
            measuredFar = true
        }
        .onChange(of: session.items.last?.id) {
            if farFromEnd { unseen = true }
        }
        // Keeps the end in view while the thread grows, the lazy stack measures its rows, or the composer and its cards
        // grow over it. The lazy stack first guesses a taller thread, so the opening scroll to the end can leave a short
        // one below a gap. It goes back to the top.
        .onScrollGeometryChange(for: Fit.self) { geometry in
            Fit(content: geometry.contentSize.height, visible: geometry.containerSize.height - geometry.contentInsets.top - geometry.contentInsets.bottom)
        } action: { old, new in
            if new.content <= new.visible {
                if pinned && old.content > old.visible { position.scrollTo(edge: .top) }
            } else if pinned && new != old {
                position.scrollTo(edge: .bottom)
            }
        }
    }

    // Floats above the dock, so it never moves the thread, and gives way to the list a trigger opens.
    @ViewBuilder
    private var endButton: some View {
        let listOpen = composerFocused && store.draft(.thread(tabId)).trigger != nil
        ZStack {
            if farFromEnd && !listOpen {
                GlassCircleButton(systemImage: "chevron.down", label: "Scroll to end", iconSize: 17, action: scrollToEnd)
                    .overlay(alignment: .topTrailing) {
                        if unseen {
                            Circle()
                                .fill(CometTheme.accent)
                                .frame(width: 11, height: 11)
                                .padding(2)
                                .background(CometTheme.ground, in: Circle())
                                .offset(x: 2, y: -2)
                                .allowsHitTesting(false)
                        }
                    }
                    .accessibilityValue(unseen ? "New messages" : "")
                    .transition(.asymmetric(
                        insertion: endButtonTransition.animation(Self.endButtonIn),
                        removal: endButtonTransition.animation(Self.endButtonOut)
                    ))
            }
        }
        .animation(Self.endButtonIn, value: farFromEnd && !listOpen)
        .alignmentGuide(.top) { $0[.bottom] + 12 }
    }

    private var endButtonTransition: AnyTransition {
        reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.95))
    }

    private func scrollToEnd() {
        pinned = true
        farFromEnd = false
        unseen = false
        withAnimation(.snappy(duration: 0.35)) { position.scrollTo(edge: .bottom) }
    }

    // Kept in the store, not in the line, so a line that the lazy stack drops off screen comes back as it was left.
    private func openBinding(_ id: String) -> Binding<Bool> {
        Binding {
            session.open.contains(id)
        } set: { open in
            store.setOpen(open, id: id, tabId: tabId)
        }
    }

    // The tapped line stays where it is: the rows it opens or closes sit below it, and the thread stops following the
    // end until the user scrolls back to it.
    private func toggle(_ id: String) {
        pinned = false
        withAnimation(.snappy(duration: 0.2)) { store.setOpen(!session.open.contains(id), id: id, tabId: tabId) }
    }

    private struct Fit: Equatable {
        let content: CGFloat
        let visible: CGFloat
    }
}
