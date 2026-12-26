import CometKit
import SwiftUI

// The uncommitted work in the Space, as the Mac's Space card counts it. It opens Review on the same changes.
struct ChangesRow: View {
    let changes: SpaceChanges?
    var showCount: Bool = true
    let onReview: () -> Void

    var body: some View {
        Button(action: onReview) {
            HStack(spacing: 6) {
                Text("Changes")
                    .foregroundStyle(CometTheme.fg)
                    .fixedSize()
                Spacer(minLength: 12)
                if showCount {
                    if let changes, changes.files > 0 {
                        // The label never truncates. The file count goes first, then the line counts shrink.
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 6) {
                                Text("\(changes.files.formatted()) \(changes.files == 1 ? "file" : "files")")
                                    .foregroundStyle(CometTheme.fg2)
                                DiffCounts(additions: changes.additions, deletions: changes.deletions, size: 16)
                            }
                            DiffCounts(additions: changes.additions, deletions: changes.deletions, size: 16)
                            DiffCounts(additions: changes.additions, deletions: changes.deletions, size: 13)
                        }
                    } else {
                        // The Mac's `changes_words`: no count at all means Git could not count, not that nothing changed.
                        Text(changes == nil ? "Could not count" : "None")
                            .foregroundStyle(CometTheme.fg2)
                    }
                }
                Image(systemName: "chevron.right")
                    .cometFont(13, weight: .semibold)
                    .foregroundStyle(CometTheme.fg3)
                    .padding(.leading, 2)
            }
            .cometFont(16)
            .monospacedDigit()
            .lineLimit(1)
            .padding(.horizontal, 16)
            .frame(minHeight: 50)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .hoverEffect(.highlight)
        .accessibilityHint("Shows the changes")
    }
}
