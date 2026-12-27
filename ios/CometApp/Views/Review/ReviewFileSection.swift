import CometKit
import SwiftUI

// One changed file: a header that folds it, and its diff.
struct ReviewFileSection: View {
    // A long file draws this many lines first, so opening it stays quick.
    private static let firstLines = 1_000

    let file: ReviewFile
    let folded: Bool
    var comments: [DiffComment] = []
    // Nil where a diff takes no comments, as in a plugin's view.
    var onComment: ((CommentTarget) -> Void)?
    let onToggle: () -> Void
    @State private var showingAll = false
    // The colours of each line of each hunk, with the hunks they were read from.
    @State private var coloured: (hunks: [DiffHunk], spans: [[[SyntaxSpan]]])?

    var body: some View {
        VStack(spacing: 0) {
            header
            if !folded {
                content
                    .overlay(alignment: .top) { Hairline() }
            }
        }
        .blockEdges()
        .padding(.bottom, 12)
    }

    private var header: some View {
        Button(action: onToggle) {
            HStack(spacing: 8) {
                FileTypeIcon(path: file.path, size: 16)
                Text(file.name)
                    .cometFont(14, weight: .semibold)
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                    .layoutPriority(1)
                if !file.folder.isEmpty {
                    Text(file.folder)
                        .cometFont(13)
                        .foregroundStyle(CometTheme.fg3)
                        .lineLimit(1)
                        .truncationMode(.head)
                        .frame(minWidth: 48, alignment: .leading)
                }
                Spacer(minLength: 4)
                DiffCounts(additions: file.additions, deletions: file.deletions)
                Image(systemName: folded ? "chevron.down" : "chevron.up")
                    .cometFont(12, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
                    .cometWidth(16, scalingWith: 12)
            }
            .padding(.horizontal, ThreadMetrics.inset)
            .frame(minHeight: 46)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .background(CometTheme.ground)
        .accessibilityLabel("\(file.path), \(file.additions) added, \(file.deletions) removed")
        .accessibilityHint(folded ? "Shows the diff" : "Hides the diff")
    }

    @ViewBuilder private var content: some View {
        if file.binary {
            note("Binary file")
        } else if file.hunks.isEmpty {
            note(file.oldPath.map { "Renamed from \($0)" } ?? "No line changes")
        } else {
            let lines = file.lineCount
            let spans = coloured.flatMap { $0.hunks == file.hunks ? $0.spans : nil }
            OverflowFade {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                        switch row {
                        case .line(let line, let hunk, let index):
                            DiffLineRow(line: line, numberWidth: numberWidth, spans: spans?[hunk][index], commented: comments.contains { $0.covers(line, of: file.path) })
                                .contentShape(Rectangle())
                                .onTapGesture { onComment?(CommentTarget(path: file.path, hunk: file.hunks[hunk], spans: spans?[hunk], line: index)) }
                                .accessibilityAddTraits(onComment == nil ? [] : .isButton)
                                .accessibilityHint(onComment == nil ? "" : "Comments on this line")
                        case .gap:
                            Text("⋯")
                                .cometFont(12, design: .monospaced)
                                .foregroundStyle(CometTheme.fg3)
                                .padding(.leading, 10)
                                .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                        }
                    }
                }
                .padding(.vertical, 4)
            }
            .background(CometTheme.code)
            .task(id: file.hunks) { await colour() }
            if lines > Self.firstLines && !showingAll {
                Button("Show All \(lines.formatted()) Lines") { showingAll = true }
                    .cometFont(13, weight: .medium)
                    .foregroundStyle(CometTheme.accent)
                    .buttonStyle(.plain)
                    .frame(maxWidth: .infinity, minHeight: 40)
                    .background(CometTheme.code)
            }
        }
    }

    private enum Row {
        case line(DiffLine, hunk: Int, index: Int)
        case gap
    }

    // The lines of every hunk, with a gap where the file skips lines between two hunks.
    private var rows: [Row] {
        let rows = file.hunks.enumerated().flatMap { index, hunk in (index > 0 ? [Row.gap] : []) + hunk.lines.enumerated().map { Row.line($1, hunk: index, index: $0) } }
        return showingAll ? rows : Array(rows.prefix(Self.firstLines))
    }

    // Read once for a file, off the main actor, since a review can hold thousands of lines.
    private func colour() async {
        let (path, hunks) = (file.path, file.hunks)
        let spans = await Task.detached { Highlighter(path: path).map { highlighter in hunks.map { highlighter.spans(of: $0.lines) } } }.value
        guard !Task.isCancelled else { return }
        coloured = spans.map { (hunks, $0) }
    }

    private var numberWidth: CGFloat {
        let largest = file.hunks.flatMap(\.lines).compactMap(\.number).max() ?? 0
        return CGFloat(String(largest).count) * 7.6
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .cometFont(13.5)
            .foregroundStyle(CometTheme.fg2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, ThreadMetrics.inset)
            .padding(.vertical, 12)
            .background(CometTheme.code)
    }
}
