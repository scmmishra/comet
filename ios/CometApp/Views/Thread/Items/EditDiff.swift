import CometKit
import SwiftUI

struct EditDiff: View {
    private static let foldAfter = 16

    let path: String
    let diff: LineDiff
    @State private var expanded = false

    var body: some View {
        let shown = expanded ? diff.lines : Array(diff.lines.prefix(Self.foldAfter))
        EdgeBlock {
            HStack(spacing: 8) {
                Text(name)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                    .layoutPriority(1)
                Text(folder)
                    .font(.system(size: 13))
                    .foregroundStyle(CometTheme.fg3)
                    .lineLimit(1)
                    .truncationMode(.head)
                Spacer(minLength: 0)
                DiffCounts(additions: diff.additions, deletions: diff.deletions)
            }
            .padding(.horizontal, ThreadMetrics.inset)
            .frame(height: 38)
            .overlay(alignment: .bottom) { Hairline() }
        } content: {
            OverflowFade {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(shown.enumerated()), id: \.offset) { _, line in
                        DiffLineRow(line: line, numberWidth: nil)
                    }
                }
                .padding(.vertical, 4)
            }
            if diff.lines.count > Self.foldAfter {
                Button(expanded ? "Show Less" : "Show \(diff.lines.count - Self.foldAfter) More Lines") {
                    withAnimation(.snappy(duration: 0.2)) { expanded.toggle() }
                }
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(CometTheme.accent)
                .buttonStyle(.plain)
                .padding(.horizontal, ThreadMetrics.inset)
                .frame(height: 36)
            }
        }
        .padding(.top, 2)
        .padding(.bottom, 6)
    }

    private var name: String { (path as NSString).lastPathComponent }
    private var folder: String { (path as NSString).deletingLastPathComponent }
}
