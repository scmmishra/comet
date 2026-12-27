import CometKit
import SwiftUI

// The comments on a review that go with the next message, each with a button that takes it off.
struct DraftComments: View {
    private static let maxWidth: CGFloat = 280

    let comments: [DiffComment]
    let onRemove: (DiffComment.ID) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(comments) { comment in
                    HStack(spacing: 7) {
                        Image(systemName: "text.bubble")
                            .cometFont(12, weight: .medium)
                            .foregroundStyle(CometTheme.fg2)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(comment.text.oneLine)
                                .cometFont(13, weight: .medium)
                                .foregroundStyle(CometTheme.fg)
                            Text("\(comment.name) · \(comment.place)")
                                .cometFont(11.5)
                                .foregroundStyle(CometTheme.fg3)
                        }
                        .lineLimit(1)
                        Button { onRemove(comment.id) } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(CometTheme.fg3)
                                .frame(width: 30, height: 34)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .hoverEffect(.highlight)
                        .accessibilityLabel("Remove Comment")
                    }
                    .padding(.leading, 11)
                    .padding(.trailing, 2)
                    .padding(.vertical, 3)
                    .frame(maxWidth: Self.maxWidth)
                    .fixedSize(horizontal: true, vertical: false)
                    .background(CometTheme.fill2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
            .padding(.trailing, 6)
        }
    }
}
