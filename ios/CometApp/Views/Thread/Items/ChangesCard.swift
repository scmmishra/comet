import CometKit
import SwiftUI

// A turn can touch dozens of files. The card shows the first few and opens in place, since a list that scrolls inside
// the thread's own scroll would trap the finger.
struct ChangesCard: View {
    @Environment(\.findMarks) private var marks
    let files: [ChangedFileSummary]
    @Binding var open: Bool?
    let onReview: (() -> Void)?

    var body: some View {
        let expanded = open == true
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                Text("\(files.count) \(files.count == 1 ? "file" : "files") changed")
                    .cometFont(14.5, weight: .semibold)
                    .foregroundStyle(CometTheme.fg)
                Spacer()
                DiffCounts(additions: files.reduce(0) { $0 + $1.additions }, deletions: files.reduce(0) { $0 + $1.deletions })
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            ForEach(Array((expanded ? files : Array(files.prefix(StepDetail.files))).enumerated()), id: \.element.id) { index, file in
                HStack(spacing: 8) {
                    FileTypeIcon(path: file.path, size: 16)
                    FindableText(AttributedString(file.path))
                        .findPlace(index)
                        // The match the search is at may be in the part that one line cuts off.
                        .lineLimit(marks.isCurrent(at: index) ? nil : 1)
                        .truncationMode(.head)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if file.additions > 0 { Text("+\(file.additions.formatted())").foregroundStyle(CometTheme.green) }
                    if file.deletions > 0 { Text("−\(file.deletions.formatted())").foregroundStyle(CometTheme.red) }
                }
                .cometFont(13)
                .monospacedDigit()
                .foregroundStyle(CometTheme.fg2)
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .overlay(alignment: .top) { Hairline() }
            }
            if files.count > StepDetail.files {
                Button {
                    withAnimation(.snappy(duration: 0.25)) { open = !expanded }
                } label: {
                    HStack(spacing: 6) {
                        Text(expanded ? "Show fewer" : "Show \((files.count - StepDetail.files).formatted()) more files")
                        Image(systemName: expanded ? "chevron.up" : "chevron.down")
                            .cometFont(11, weight: .semibold)
                        Spacer()
                    }
                    .cometFont(13, weight: .medium)
                    .foregroundStyle(CometTheme.fg2)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 38)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .overlay(alignment: .top) { Hairline() }
            }
            if let onReview {
                Button(action: onReview) {
                    HStack {
                        Text("Review all changes")
                        Spacer()
                        Image(systemName: "chevron.right")
                            .cometFont(13, weight: .semibold)
                    }
                    .cometFont(14.5, weight: .medium)
                    .foregroundStyle(CometTheme.accent)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .overlay(alignment: .top) { Hairline() }
            }
        }
        .background(CometTheme.card, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(CometTheme.separator, lineWidth: 0.5))
        .padding(.vertical, 8)
    }
}
