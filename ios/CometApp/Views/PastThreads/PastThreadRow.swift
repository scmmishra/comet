import CometKit
import SwiftUI

// A thread saved on the Mac that no tab has open. Its agent's mark is dimmed, since nothing runs there.
struct PastThreadRow: View {
    private static let dimmedTile = 0.55

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let store: CometStore
    let thread: ThreadSummary
    // Across projects, the row names its project before the branch.
    let project: ProjectIdentity?
    let highlight: String
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            HStack(alignment: .top, spacing: 12) {
                AgentTile(agent: thread.agent)
                    .opacity(Self.dimmedTile)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 3) {
                    Text(highlighted(thread.shownTitle, query: highlight, size: 15.5, at: dynamicTypeSize))
                        .cometFont(15.5, weight: .medium)
                        .tracking(-0.19)
                        .foregroundStyle(CometTheme.fg)
                        .lineLimit(1)
                    if let line {
                        HStack(spacing: 5) {
                            if let project { ProjectMark(store: store, project: project, size: 14) }
                            Text(highlighted(line, query: highlight, size: 13, at: dynamicTypeSize))
                                .cometFont(13)
                                .foregroundStyle(CometTheme.fg2)
                                .lineLimit(1)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                TimelineView(.everyMinute) { context in
                    if let date = ThreadAge.past(thread, now: context.date) {
                        Text(date)
                            .cometFont(12.5)
                            .monospacedDigit()
                            .foregroundStyle(CometTheme.fg3)
                    }
                }
                .padding(.top, 3)
            }
            .padding(.vertical, 13)
            .padding(.horizontal, 14)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
    }

    private var line: String? {
        let branch = thread.branch.flatMap { $0.isEmpty ? nil : $0 }
        return project.map { [$0.name, branch].compactMap(\.self).joined(separator: " · ") } ?? branch
    }
}

// Past threads in one card, as the open threads of a project sit in theirs.
struct PastThreadCard: View {
    static let separatorInset: CGFloat = 58
    static let radius: CGFloat = 22

    let store: CometStore
    let threads: [ThreadSummary]
    let fill: Color
    var namesProject = false
    var highlight = ""
    let onOpen: (ThreadSummary) -> Void

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Array(threads.enumerated()), id: \.element.id) { index, thread in
                if index > 0 {
                    CometTheme.separator
                        .frame(height: 0.5)
                        .padding(.leading, Self.separatorInset)
                }
                PastThreadRow(store: store, thread: thread, project: namesProject ? store.project(thread.project) : nil, highlight: highlight) { onOpen(thread) }
            }
        }
        .background(fill)
        .clipShape(RoundedRectangle(cornerRadius: Self.radius, style: .continuous))
    }
}

// Grey rows that hold the place of past threads while the Mac reads its list.
struct PastThreadPlaceholder: View {
    private static let titles: [CGFloat] = [0.62, 0.48, 0.7, 0.54]
    private static let lineShare: CGFloat = 0.45
    // The width of the list, less its margins, the row's padding, its mark and the gap after it, is the text's width.
    private static let textInset: CGFloat = 14 * 2 + 14 + 32 + 12 + 14

    let fill: Color

    var body: some View {
        VStack(spacing: 0) {
            ForEach(Self.titles.indices, id: \.self) { index in
                let share = Self.titles[index]
                HStack(alignment: .top, spacing: 12) {
                    LoadingBar(width: 32, height: 32, radius: 9)
                        .padding(.top, 2)
                    VStack(alignment: .leading, spacing: 0) {
                        bar(share, height: 12).padding(.top, 3)
                        bar(share * Self.lineShare, height: 9).padding(.top, 10)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.vertical, 13)
                .padding(.horizontal, 14)
            }
        }
        .background(fill)
        .clipShape(RoundedRectangle(cornerRadius: PastThreadCard.radius, style: .continuous))
        .accessibilityElement()
        .accessibilityLabel("Loading past threads")
    }

    private func bar(_ share: CGFloat, height: CGFloat) -> some View {
        LoadingBar(height: height, radius: height / 2)
            .containerRelativeFrame(.horizontal, alignment: .leading) { length, _ in max(length - Self.textInset, 0) * share }
    }
}

// The label over a list of threads, at the place of a project's name. A spinner beside it says the list still loads.
struct PastThreadLabel: View {
    private static let height: CGFloat = 30

    let title: String
    var loading = false

    var body: some View {
        HStack(spacing: 8) {
            Text(title)
                .cometFont(13, weight: .semibold)
                .foregroundStyle(CometTheme.fg2)
                .lineLimit(1)
            if loading { Spinner(size: .small) }
        }
        .frame(maxWidth: .infinity, minHeight: Self.height, alignment: .leading)
        .accessibilityAddTraits(.isHeader)
    }
}
