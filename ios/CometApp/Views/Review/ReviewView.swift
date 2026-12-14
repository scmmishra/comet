import CometKit
import SwiftUI

// Every file a review covers, edge to edge. The scope comes from where the review was opened, as on the Mac: the
// Space's changes are the uncommitted ones, and a thread's changes card shows its latest turn.
struct ReviewView: View {
    @Bindable var store: CometStore
    let tabId: String
    let scope: ReviewScope
    let onBack: () -> Void
    // The files the user folded or opened, against where each starts.
    @State private var toggled: Set<String> = []

    private var tab: TabInfo? { store.tabs.first { $0.id == tabId } }
    private var review: ReviewState? { store.reviews[tabId].flatMap { $0.scope == scope ? $0 : nil } }

    var body: some View {
        Group {
            if case .failed(let reason) = review?.phase {
                CenteredMessage(title: "Could not read the changes", message: reason) {
                    Button("Retry") { store.requestReview(tabId: tabId, scope: scope) }
                        .buttonStyle(CapsuleButtonStyle(kind: .secondary, height: 44))
                }
            } else if review?.files.isEmpty == false {
                files
            } else if review?.phase == .loaded {
                CenteredMessage(title: "No changes", message: emptyDetail)
            } else {
                VStack(spacing: 12) {
                    Spinner()
                    Text("Reading the changes…")
                        .font(.system(size: 15))
                        .foregroundStyle(CometTheme.fg2)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(CometTheme.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top, spacing: 0) {
            PushedHeader(title: "Changes", subtitle: tab.map(store.place) ?? "", backLabel: "Thread", onBack: onBack)
                .background { GroundFade(edge: .top) }
        }
        .toolbar(.hidden, for: .navigationBar)
        .background { EdgeSwipeBack().frame(width: 0, height: 0) }
        .task { store.requestReview(tabId: tabId, scope: scope) }
    }

    private var files: some View {
        let files = review?.files ?? []
        return ScrollView {
            LazyVStack(spacing: 0) {
                HStack {
                    Text("\(files.count.formatted()) \(files.count == 1 ? "file" : "files") changed")
                        .font(.system(size: 14))
                        .foregroundStyle(CometTheme.fg2)
                    Spacer()
                    DiffCounts(additions: review?.additions ?? 0, deletions: review?.deletions ?? 0, size: 14)
                }
                .padding(.horizontal, ThreadMetrics.inset)
                .padding(.top, 6)
                .padding(.bottom, 14)
                ForEach(files) { file in
                    ReviewFileSection(file: file, folded: file.startsFolded(among: files.count) != toggled.contains(file.id)) {
                        withAnimation(.snappy(duration: 0.2)) {
                            if !toggled.insert(file.id).inserted { toggled.remove(file.id) }
                        }
                    }
                }
            }
            .padding(.bottom, 24)
        }
        .scrollEdgeEffectStyle(.soft, for: .top)
        .refreshable { store.requestReview(tabId: tabId, scope: scope) }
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
