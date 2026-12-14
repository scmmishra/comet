import CometKit
import SwiftUI

struct ThreadView: View {
    // How close to the end counts as reading the end, so new text keeps the thread at the bottom.
    private static let pinSlack: CGFloat = 48

    @Bindable var store: CometStore
    let tabId: String
    let covered: Bool
    let onBack: () -> Void
    let onOpenSheet: (ActiveSheet) -> Void
    let onReview: (ReviewScope) -> Void

    @State private var position: ScrollPosition
    @State private var pinned: Bool
    @State private var composerFocused: Bool
    @State private var gallery: ImageGallery?
    @State private var scrolling = false
    @State private var atEnd = true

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
        _pinned = State(initialValue: scrolledTo == nil)
    }

    private var tab: TabInfo? { store.tabs.first { $0.id == tabId } }
    private var session: TabSessionState { store.session(for: tabId) }

    var body: some View {
        Group {
            if !session.hydrated && session.items.isEmpty, let reason = session.historyError {
                CenteredMessage(title: "Could not load the thread", message: reason) {
                    Button("Retry") { store.retryHistory(tabId: tabId) }
                        .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 44))
                }
            } else if !session.hydrated && session.items.isEmpty {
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
        .scrollPosition($position)
        .defaultScrollAnchor(.top, for: .alignment)
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .scrollDismissesKeyboard(.immediately)
        .scrollEdgeEffectStyle(.soft, for: .top)
        // Only the user's own scroll pins or unpins the thread. A lazy stack that corrects its guess of a row's height
        // moves the end, and that must not unpin it.
        .onScrollPhaseChange { _, phase in
            scrolling = phase == .tracking || phase == .interacting || phase == .decelerating
            if scrolling { pinned = atEnd }
        }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentOffset.y + geometry.containerSize.height - geometry.contentInsets.bottom >= geometry.contentSize.height - Self.pinSlack
        } action: { _, end in
            atEnd = end
            if scrolling { pinned = end }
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
