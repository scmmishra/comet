import CometKit
import SwiftUI

// A turn can touch dozens of files. The card shows the first few and opens in place, since a list that scrolls inside
// the thread's own scroll would trap the finger.
struct ChangesCard: View {
    private static let shownFiles = 5

    let files: [ChangedFileSummary]
    @Binding var expanded: Bool
    let onReview: (() -> Void)?

    var body: some View {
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
            ForEach(expanded ? files : Array(files.prefix(Self.shownFiles))) { file in
                HStack(spacing: 8) {
                    FileTypeIcon(path: file.path, size: 16)
                    Text(file.path)
                        .lineLimit(1)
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
            if files.count > Self.shownFiles {
                Button {
                    withAnimation(.snappy(duration: 0.25)) { expanded.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Text(expanded ? "Show fewer" : "Show \((files.count - Self.shownFiles).formatted()) more files")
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
