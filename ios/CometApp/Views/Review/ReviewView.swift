import CometKit
import SwiftUI

// Every file a review covers, edge to edge. Opens on the scope it came from, and the header menu switches between all
// four scopes. The wide layout adds a list of the files down the left, and a tap there scrolls to the file.
struct ReviewView: View {
    private static let railWidth: CGFloat = 280
    private static let wideInset: CGFloat = 28
    private static let bottom: CGFloat = 24

    @Bindable var store: CometStore
    let tabId: String
    let onBack: () -> Void
    // The file the agent opened the review at.
    private let path: String?
    private let initialScope: ReviewScope
    @State private var folds = ReviewFolds()
    @State private var picked: String?
    @State private var position = ScrollPosition(idType: String.self)
    // The height the files show in, and the last file's height, so the last file can scroll to the top too.
    @State private var visibleHeight: CGFloat = 0
    @State private var lastHeight: CGFloat = 0
    @State private var opening: String?
    @State private var openedAtPath = false
    @State private var commenting: CommentTarget?
    @Environment(\.wideLayout) private var wide

    init(store: CometStore, tabId: String, scope: ReviewScope, path: String? = nil, onBack: @escaping () -> Void) {
        self.store = store
        self.tabId = tabId
        self.onBack = onBack
        self.path = path
        initialScope = scope
    }

    private var tab: TabInfo? { store.tabs.first { $0.id == tabId } }
    private var scope: ReviewScope { store.reviewScope(for: tabId, default: initialScope) }
    private var namedFile: ReviewFile? { path.flatMap { review?.file(named: $0, in: tab?.project ?? "") } }
    private var review: ReviewState? { store.reviews[tabId].flatMap { $0.scope == scope ? $0 : nil } }

    var body: some View {
        Group {
            if case .failed(let reason) = review?.phase {
                CenteredMessage(title: "Could not read the changes", message: reason) {
                    Button("Retry") { store.requestReview(tabId: tabId, scope: scope) }
                        .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 44))
                }
            } else if let files = review?.files, !files.isEmpty {
                if wide {
                    rail(files, onPick: pick)
                } else {
                    list(files)
                }
            } else if review?.phase == .loaded {
                CenteredMessage(title: "No changes", message: emptyDetail)
            } else {
                VStack(spacing: 12) {
                    Spinner()
                    Text("Reading the changes…")
                        .cometFont(15)
                        .foregroundStyle(CometTheme.fg2)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CometTheme.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            PushedHeader(backLabel: "Thread", onBack: onBack, title: scopeMenu) {}
                .background { GroundFade(edge: .top) }
        }
        .toolbar(.hidden, for: .navigationBar)
        .sheet(item: $commenting) { target in
            CommentSheet(target: target) { store.addComment($0, tabId: tabId) }
        }
        .background { EdgeSwipeBack().frame(width: 0, height: 0) }
        .task(id: scope) {
            let token = UUID()
            store.watchReview(token: token, tabId: tabId, scope: scope)
            defer { store.unwatchReview(token: token) }
            // Watches until SwiftUI cancels the task, when the view disappears or the scope changes.
            let hold = AsyncStream<Void> { _ in }
            for await _ in hold {}
        }
        // Once, as soon as a review holds the file, since a review from before may show until the core sends the new one.
        .onChange(of: namedFile?.id, initial: true) { _, id in
            guard !openedAtPath, let file = review?.files.first(where: { $0.id == id }) else { return }
            openedAtPath = true
            pick(file)
        }
        .onChange(of: scope) {
            folds = ReviewFolds()
            picked = nil
            opening = nil
            openedAtPath = true
        }
        #if DEBUG
        .task(id: review?.files.first?.id) {
            guard DebugScene.current?.commentsOnReview == true, let file = review?.files.first else { return }
            commenting = CommentTarget(path: file.path, hunk: file.hunks[0], spans: nil, line: 4)
        }
        // A debug scene's stand-in for a tap in the rail on the last file that starts folded. The worst case folds every
        // file, so that is the last file, with folded files above it.
        .task(id: review?.files.last?.id) {
            guard wide, DebugScene.current?.picksFoldedReviewFile == true, let files = review?.files,
                  let folded = files.last(where: { folds.isFolded($0, among: files.count) }) else { return }
            try? await Task.sleep(for: .seconds(1))
            pick(folded)
        }
        #endif
    }

    // The wide layout scrolls to a file picked in its rail, and the phone to the file an agent named. A lazy stack places
    // a file it has not built by a guess of the heights above it, and drew nothing where it scrolled to, so a review that
    // scrolls to a file builds every file. A review folds every file past 8 files, and any file past 150 lines, so that
    // stays small.
    private func list(_ files: [ReviewFile]) -> some View {
        ScrollView {
            if wide || path != nil {
                VStack(spacing: 0) {
                    contents(files)
                    Color.clear.frame(height: max(0, visibleHeight - lastHeight - Self.bottom))
                }
                .scrollTargetLayout()
                .padding(.horizontal, wide ? Self.wideInset : 0)
                .padding(.top, wide ? 6 : 0)
                .padding(.bottom, Self.bottom)
            } else {
                LazyVStack(spacing: 0) { contents(files) }
                    .padding(.bottom, Self.bottom)
            }
        }
        .scrollPosition($position)
        .onScrollGeometryChange(for: CGFloat.self) { $0.containerSize.height - $0.contentInsets.top - $0.contentInsets.bottom } action: { _, height in
            visibleHeight = height
        }
        .scrollEdgeEffectStyle(.soft, for: .top)
        .refreshable { store.requestReview(tabId: tabId, scope: scope) }
    }

    // The rail shows the counts in the wide layout.
    @ViewBuilder
    private func contents(_ files: [ReviewFile]) -> some View {
        if !wide {
            HStack {
                Text("\(files.count.formatted()) \(files.count == 1 ? "file" : "files") changed")
                    .cometFont(14)
                    .foregroundStyle(CometTheme.fg2)
                Spacer()
                DiffCounts(additions: review?.additions ?? 0, deletions: review?.deletions ?? 0, size: 14)
            }
            .padding(.horizontal, ThreadMetrics.inset)
            .padding(.top, 6)
            .padding(.bottom, 4)
        }
        Text("Tap a line to comment on it in your next message.")
            .cometFont(13)
            .foregroundStyle(CometTheme.fg3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, ThreadMetrics.inset)
            .padding(.bottom, 14)
        sections(files)
    }

    private func sections(_ files: [ReviewFile]) -> some View {
        let comments = store.comments(tabId: tabId)
        return ForEach(files) { file in
            ReviewFileSection(
                file: file, folded: folds.isFolded(file, among: files.count), comments: comments.filter { $0.path == file.path },
                onComment: { commenting = $0 }
            ) {
                withAnimation(.snappy(duration: 0.2)) { folds.toggle(file) }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                if file.id == files.last?.id { lastHeight = height }
                if file.id == opening {
                    opening = nil
                    scroll(to: file.id)
                }
            }
        }
    }

    // A folded file opens first. The scroll waits until the layout reports the file open, since the open changes the
    // height the scroll goes by.
    private func pick(_ file: ReviewFile) {
        picked = file.id
        if let files = review?.files, folds.open(file, among: files.count) {
            opening = file.id
        } else {
            scroll(to: file.id)
        }
    }

    private func scroll(to id: String) {
        withAnimation(.snappy(duration: 0.3)) { position.scrollTo(id: id, anchor: .top) }
    }

    // The files down the left of the wide layout, with the counts for them all on top and the picked file marked.
    private func rail(_ files: [ReviewFile], onPick: @escaping (ReviewFile) -> Void) -> some View {
        let marked = picked ?? files.first?.id
        return HStack(spacing: 0) {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    HStack {
                        Text("\(files.count.formatted()) \(files.count == 1 ? "file" : "files")")
                        Spacer()
                        DiffCounts(additions: review?.additions ?? 0, deletions: review?.deletions ?? 0)
                    }
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg2)
                    .padding(.horizontal, 8)
                    .padding(.bottom, 10)
                    ForEach(files) { file in
                        ReviewRailRow(file: file, marked: file.id == marked) { onPick(file) }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.top, 6)
                .padding(.bottom, 20)
            }
            .scrollEdgeEffectStyle(.soft, for: .top)
            .frame(width: Self.railWidth)
            .overlay(alignment: .trailing) {
                Rectangle().fill(CometTheme.separator).frame(width: 0.5).ignoresSafeArea()
            }
            list(files)
        }
    }

    private func scopeMenu(fills: Bool) -> some View {
        Menu {
            ForEach(ReviewScope.allCases, id: \.self) { option in
                Toggle(option.displayName, isOn: Binding(get: { scope == option }, set: { if $0 { store.setReviewScope(option, for: tabId) } }))
            }
        } label: {
            VStack(spacing: 0) {
                HStack(spacing: 4) {
                    Text(scope.displayName)
                        .cometFont(14.5, weight: .semibold)
                        .tracking(-0.17)
                        .foregroundStyle(CometTheme.fg)
                    Image(systemName: "chevron.down")
                        .cometFont(11, weight: .semibold)
                        .foregroundStyle(CometTheme.fg3)
                }
                Text(tab.map(store.place) ?? "")
                    .cometFont(11.5)
                    .foregroundStyle(CometTheme.fg2)
            }
            .lineLimit(1)
            .padding(.horizontal, fills ? 18 : 20)
            .frame(maxWidth: fills ? .infinity : nil)
            .frame(minHeight: 44)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .cometGlass(in: .capsule, interactive: true)
        .accessibilityLabel("\(scope.displayName), change review scope")
    }

    private var emptyDetail: String {
        switch scope {
        case .git: "Nothing is changed since the last commit."
        case .turn: "The last turn changed no files."
        case .thread: "This thread has changed no files."
        case .branch: "Nothing is changed on this branch."
        }
    }
}

private struct ReviewRailRow: View {
    let file: ReviewFile
    let marked: Bool
    let onPick: () -> Void

    var body: some View {
        Button(action: onPick) {
            HStack(spacing: 9) {
                FileTypeIcon(path: file.path, size: 18)
                VStack(alignment: .leading, spacing: 1) {
                    Text(file.name)
                        .cometFont(14, weight: .medium)
                        .foregroundStyle(CometTheme.fg)
                    if !file.folder.isEmpty {
                        Text(file.folder)
                            .cometFont(12)
                            .foregroundStyle(CometTheme.fg3)
                            .truncationMode(.head)
                    }
                }
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                DiffCounts(additions: file.additions, deletions: file.deletions, size: 12)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(marked ? CometTheme.selectedRow : .clear, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityLabel("\(file.path), \(file.additions) added, \(file.deletions) removed")
        .accessibilityAddTraits(marked ? .isSelected : [])
    }
}
