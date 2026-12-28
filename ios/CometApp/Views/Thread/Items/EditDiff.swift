import CometKit
import SwiftUI

struct EditDiff: View {
    let path: String
    let diff: LineDiff
    // Whether the lines past the first ones show.
    @Binding var more: Bool?

    var body: some View {
        let expanded = more == true
        let shown = expanded ? diff.lines : Array(diff.lines.prefix(StepDetail.editLines))
        EdgeBlock {
            HStack(spacing: 8) {
                Text(name)
                    .cometFont(13, weight: .semibold)
                    .foregroundStyle(CometTheme.fg)
                    .lineLimit(1)
                    .layoutPriority(1)
                Text(folder)
                    .cometFont(13)
                    .foregroundStyle(CometTheme.fg3)
                    .lineLimit(1)
                    .truncationMode(.head)
                Spacer(minLength: 0)
                DiffCounts(additions: diff.additions, deletions: diff.deletions)
            }
            .padding(.horizontal, ThreadMetrics.inset)
            .frame(minHeight: 38)
            .overlay(alignment: .bottom) { Hairline() }
        } content: {
            OverflowFade {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(shown.enumerated()), id: \.offset) { index, line in
                        DiffLineRow(line: line, numberWidth: nil, spans: diff.spans?[index]).findPlace(index)
                    }
                }
                .padding(.vertical, 4)
            }
            if diff.lines.count > StepDetail.editLines {
                Button(expanded ? "Show Less" : "Show \(diff.lines.count - StepDetail.editLines) More Lines") {
                    withAnimation(.snappy(duration: 0.2)) { more = !expanded }
                }
                .cometFont(13, weight: .medium)
                .foregroundStyle(CometTheme.accent)
                .buttonStyle(.plain)
                .padding(.horizontal, ThreadMetrics.inset)
                .frame(minHeight: 36)
            }
        }
        .padding(.top, 2)
        .padding(.bottom, 6)
    }

    private var name: String { (path as NSString).lastPathComponent }
    private var folder: String { (path as NSString).deletingLastPathComponent }
}
