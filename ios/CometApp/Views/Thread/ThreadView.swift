import CometKit
import SwiftUI

struct ThreadView: View {
    // How close to the end counts as reading the end, so new text keeps the thread at the bottom.
    private static let pinSlack: CGFloat = 48
    // How many screens above the end the scroll-to-end button shows.
    private static let farScreens: CGFloat = 2
    private static let lineSpacing: CGFloat = 6
    // The last view of the thread. The thread scrolls to it by its id, since a lazy stack places it exactly, where a
    // scroll to the bottom edge goes by the stack's guess of its height and lands short on a long thread.
    private static let endId = "end"
    private static let olderId = "older"
    private static let endButtonSize: CGFloat = 40
    private static let endButtonIcon: CGFloat = 16
    // Apple's smallest tappable size.
    private static let touchTarget: CGFloat = 44
    private static let unseenDot: CGFloat = 10
    private static let endButtonIn = Animation.timingCurve(0.23, 1, 0.32, 1, duration: 0.16)
    private static let endButtonOut = Animation.easeOut(duration: 0.12)

    @Bindable var store: CometStore
    let tabId: String
    let covered: Bool
    private let opensAtEnd: Bool
    private let jumpToEnd: Duration?
    let leading: ThreadHeader.Leading
    let spaceShown: Bool?
    let showsHeader: Bool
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
    @State private var parsedMarkdown = ParsedMarkdown()
    @State private var keeper = LineKeeper()
    @State private var choosingModel = false
    @State private var asking: ThreadDialog?
    @Environment(\.wideLayout) private var wide

    init(
        store: CometStore, tabId: String, covered: Bool, focusComposer: Bool = false, viewing: ImageGallery? = nil, scrolledTo: ScrollPosition? = nil,
        jumpToEnd: Duration? = nil, leading: ThreadHeader.Leading, spaceShown: Bool? = nil, showsHeader: Bool = true,
        onOpenSheet: @escaping (ActiveSheet) -> Void, onReview: @escaping (ReviewScope) -> Void
    ) {
        self.store = store
        self.tabId = tabId
        self.covered = covered
        self.leading = leading
        self.spaceShown = spaceShown
        self.showsHeader = showsHeader
        self.onOpenSheet = onOpenSheet
        self.onReview = onReview
        _composerFocused = State(initialValue: focusComposer)
        _gallery = State(initialValue: viewing)
        _position = State(initialValue: scrolledTo ?? ScrollPosition(edge: .bottom))
        opensAtEnd = scrolledTo == nil
        self.jumpToEnd = jumpToEnd
        _pinned = State(initialValue: opensAtEnd)
    }

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var tab: TabInfo? { store.tabs.first { $0.id == tabId } }
    private var session: TabSessionState { store.session(for: tabId) }
    private var listOpen: Bool { composerFocused && dock?.triggers.isOpen == true }
    private var dock: ComposerDock? {
        tab.map { ComposerDock(store: store, tab: $0, focused: $composerFocused, openModel: openModel) }
    }

    private var openModel: ModelOpener {
        ModelOpener(wide: wide, popover: $choosingModel) { onOpenSheet(.model(tabId: tabId)) }
    }

    var body: some View {
        Group {
            if session.history == .notLoaded || session.items.isEmpty, let reason = session.historyError {
                CenteredMessage(title: "Could not load the thread", message: reason) { retry }
            } else if session.history == .notLoaded {
                ThreadLoadingView()
            } else if session.items.isEmpty, session.older == nil, let tab {
                ThreadEmptyView(agent: tab.agent, projectName: tab.projectName)
            } else {
                thread
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
        // Runs beside the thread's own buttons and links, so a tap still reaches them, and the keyboard closes too.
        .simultaneousGesture(TapGesture().onEnded { composerFocused = false }, isEnabled: composerFocused)
        // Above the dock, inside the thread's frame. Drawn outside the dock's bar, its rows sat over the scroll view's
        // edge effect, which took their taps. Outside the tap that closes the keyboard, so a pick keeps it open.
        .overlay(alignment: .bottom) {
            if let dock, composerFocused { TriggerOverlay(dock: dock) }
        }
        .background(CometTheme.ground.ignoresSafeArea())
        .topBar(shown: showsHeader) {
            ThreadHeader(
                title: tab?.title ?? "Thread",
                subtitle: tab.map(store.place) ?? "",
                running: session.runningWork,
                needYou: session.subagents.needYou,
                attention: store.otherAttention(excluding: tabId),
                canStop: session.canStop,
                actions: tab.flatMap(store.threadActions),
                leading: leading,
                spaceShown: spaceShown,
                onDetails: { onOpenSheet(.space(tabId: tabId)) },
                onAsk: { asking = $0 },
                onFork: { store.forkThread(tabId: tabId) },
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
                if let dock {
                    // The fade rises over the thread's end, where the list sits, so it goes while the list is open.
                    dock.background {
                        ReadsListOpen(listOpen: { listOpen }) { open in GroundFade(edge: .bottom).opacity(open ? 0 : 1) }
                    }
                }
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .background { EdgeSwipeBack().frame(width: 0, height: 0) }
        .modifier(ThreadDialogs(store: store, tab: tab, asking: $asking))
        .fullScreenCover(item: $gallery) { gallery in
            ImageViewer(gallery: gallery) {
                // The viewer has already slid away with the finger, so the cover goes without its own animation.
                var instant = Transaction()
                instant.disablesAnimations = true
                withTransaction(instant) { self.gallery = nil }
            }
        }
    }

    private var retry: some View {
        Button("Retry") { store.retryHistory(tabId: tabId) }
            .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 44))
    }

    private var thread: some View {
        let latestChanges = session.items.last { if case .changes = $0 { true } else { false } }?.id
        let lines = store.sessions.lines(tabId)
        keeper.see(lines.map(\.id))
        return ScrollView {
            LazyVStack(alignment: .leading, spacing: Self.lineSpacing) {
                if session.forkedFrom != nil, let tab {
                    ForkedFromLine(store: store, tab: tab).threadLine()
                }
                // Older items are still coming from the Mac.
                if session.older != nil {
                    Spinner()
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 8)
                        .id(Self.olderId)
                }
                ForEach(lines) { line in
                    // Only the latest turn's changes can be reviewed: the core keeps the bounds of that turn alone.
                    ThreadLineView(
                        line: line,
                        changesExpanded: openBinding(line.id),
                        onReview: line.id == latestChanges ? { onReview(.turn) } : nil,
                        onToggle: { toggle(line.id) },
                        onAction: { store.sendMessage(tabId: tabId, text: $0) }
                    ) { images, start in
                        gallery = ImageGallery(id: line.id, images: images, index: start)
                    }
                    // Padded inside a narrower stack, a scroll to a line moved the thread sideways by the inset.
                    .threadLine()
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .scrollView) } action: { frame in
                        settleHold()
                        keeper.lines[line.id] = ScrollKeep.Line(top: frame.minY, height: frame.height)
                    }
                }
                // The items from before stay readable when the thread could not load again.
                if let reason = session.historyError {
                    VStack(alignment: .leading, spacing: 8) {
                        NoticeLine(text: reason, warning: true)
                        retry
                    }
                    .padding(.top, 8)
                    .threadLine()
                }
                // Clears the fade above the dock, so the last row at the end reads in full.
                Color.clear
                    .frame(height: GroundFade.rise - Self.lineSpacing)
                    .id(Self.endId)
            }
            .scrollTargetLayout()
        }
        // Not padding on the lines. When the space for the thread changes, the scroll view lines up its first line with
        // the top, and would scroll the padding away.
        .contentMargins(.top, 12, for: .scrollContent)
        .environment(\.lineDiffs, lineDiffs)
        .environment(\.parsedMarkdown, parsedMarkdown)
        .environment(\.agents, store.agents)
        .environment(\.assetContext, AssetContext(store: store, project: tab?.project))
        .environment(\.messageMenu, MessageMenuContext(store: store, tabId: tabId) { onOpenSheet(.rewind(tabId: tabId, messageId: $0)) })
        .environment(\.skillNames, Set(tab.map { store.skills(project: $0.project, agent: $0.agent).map(\.name) } ?? []))
        .scrollPosition($position)
        // A debug scene's stand-in for a tap on the scroll-to-end button.
        .task {
            guard let jumpToEnd else { return }
            try? await Task.sleep(for: jumpToEnd)
            scrollToEnd()
        }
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
        .onScrollGeometryChange(for: Bool.self) { $0.viewport.atEnd(slack: Self.pinSlack) } action: { _, end in
            atEnd = end
            if scrolling { pinned = end }
            if end { unseen = false }
        }
        .onScrollGeometryChange(for: Bool.self) { $0.viewport.far(screens: Self.farScreens) } action: { _, isFar in
            far = isFar
            // The button goes once the thread reaches its end, which a tap on it does without a scroll by the user.
            if scrolling || !measuredFar || (pinned && !isFar) { farFromEnd = isFar }
            measuredFar = true
        }
        .onChange(of: session.items.last?.id) {
            if farFromEnd { unseen = true }
        }
        #if DEBUG
        // A vertical thread never scrolls sideways. A scroll to a view narrower than the scroll view once did, by the
        // side inset, so a debug build and its scenes stop on it.
        .onScrollGeometryChange(for: Bool.self) { abs($0.contentOffset.x + $0.contentInsets.leading) > 0.5 } action: { _, sideways in
            assert(!sideways, "The thread scrolled sideways.")
        }
        #endif
        .onScrollTargetVisibilityChange(idType: String.self) { ids in
            keeper.lines = keeper.lines.filter { ids.contains($0.key) }
        }
        .onScrollGeometryChange(for: CGFloat.self) { $0.containerSize.height } action: { _, height in
            keeper.height = height
        }
        .onScrollGeometryChange(for: CGFloat.self) { $0.contentSize.height } action: { _, _ in settleHold() }
        // Keeps the end in view while the thread grows, the lazy stack measures its rows, or the composer and its cards
        // grow over it. The opening scroll to the end leaves a thread that fits above or below its place, so that one
        // goes to its top.
        .onScrollGeometryChange(for: Fit.self) { Fit(content: $0.contentSize.height, visible: $0.containerSize.height) } action: { old, new in
            if new.content <= new.visible {
                if pinned { position.scrollTo(edge: .top) }
            } else if pinned {
                position.scrollTo(id: Self.endId, anchor: .bottom)
            }
        }
        // Inside the thread's frame, above the dock. Drawn outside the dock's bar, it sat over the scroll view's edge
        // effect, which took its taps.
        .overlay(alignment: .bottom) {
            ReadsListOpen(listOpen: { listOpen }) { open in endButton(listOpen: open).padding(.bottom, 12) }
        }
    }

    // Floats over the thread, so it never moves it, and gives way to the list a trigger opens.
    @ViewBuilder
    private func endButton(listOpen: Bool) -> some View {
        ZStack {
            if farFromEnd && !listOpen {
                GlassCircleButton(
                    systemImage: "chevron.down", label: "Scroll to end", size: Self.endButtonSize, iconSize: Self.endButtonIcon,
                    touchTarget: Self.touchTarget, action: scrollToEnd
                )
                    .overlay(alignment: .topTrailing) {
                        if unseen {
                            Circle()
                                .fill(CometTheme.accent)
                                .frame(width: Self.unseenDot, height: Self.unseenDot)
                                .padding(2)
                                .background(CometTheme.ground, in: Circle())
                                .offset(x: 2 - (Self.touchTarget - Self.endButtonSize) / 2, y: -2 + (Self.touchTarget - Self.endButtonSize) / 2)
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
    }

    private var endButtonTransition: AnyTransition {
        reduceMotion ? .opacity : .opacity.combined(with: .scale(scale: 0.95))
    }

    // A jump from far up is not animated: an animated scroll through rows the lazy stack has not measured stops short.
    // Once pinned, the thread follows the end as the rows near it are measured.
    private func scrollToEnd() {
        pinned = true
        unseen = false
        position.scrollTo(id: Self.endId, anchor: .bottom)
    }

    // Holds the reader's line where it was when the thread's lines change. It runs when the new layout first reports: a
    // line that moved, or the thread's new height. The lines' places are still the ones from before the change, since
    // each line records its new place only after this. The body notes the change itself, since `onChange` runs after
    // the layout has reported, and a scroll before the layout is lost.
    private func settleHold() {
        guard let change = keeper.change else { return }
        keeper.change = nil
        let hold = ScrollKeep.hold(before: change.before, after: change.after, onScreen: keeper.lines, pinned: pinned, scrolling: scrolling)
        let kept = Set(change.after)
        keeper.lines = keeper.lines.filter { kept.contains($0.key) }
        guard let (held, line) = hold else { return }
        position.scrollTo(id: held, anchor: UnitPoint(x: 0.5, y: ScrollKeep.unitY(for: line, in: keeper.height)))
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

    // Where the lines on screen sit, read on every scroll. It is not observed, so writing it draws nothing.
    private final class LineKeeper {
        var lines: [String: ScrollKeep.Line] = [:]
        var height: CGFloat = 0
        // The line ids before and after the latest change that no layout has reported yet.
        var change: (before: [String], after: [String])?
        private var ids: [String] = []

        func see(_ now: [String]) {
            guard now != ids else { return }
            change = (change?.before ?? ids, now)
            ids = now
        }
    }

    // Whether a trigger's list is open depends on the draft. Read here, not in the thread's body, a keystroke redraws
    // only this view.
    private struct ReadsListOpen<Content: View>: View {
        let listOpen: () -> Bool
        @ViewBuilder let content: (Bool) -> Content

        var body: some View { content(listOpen()) }
    }

    // The list holds a binding to the draft, which SwiftUI reads where the list is made. Made here, not in the thread's
    // body, a keystroke redraws only this view.
    private struct TriggerOverlay: View {
        let dock: ComposerDock

        var body: some View { dock.triggers.composerColumn() }
    }

    private struct Fit: Equatable {
        let content: CGFloat
        let visible: CGFloat
    }
}

private extension View {
    @ViewBuilder
    func topBar<Bar: View>(shown: Bool, @ViewBuilder bar: () -> Bar) -> some View {
        if shown {
            safeAreaBar(edge: .top, spacing: 0, content: bar)
        } else {
            self
        }
    }
}

private extension ScrollGeometry {
    var viewport: ThreadViewport {
        ThreadViewport(content: contentSize.height, offset: contentOffset.y, topInset: contentInsets.top, height: containerSize.height)
    }
}
