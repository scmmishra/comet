import CometKit
import SwiftUI

struct QueuedRow: View {
    let message: QueuedMessage
    let onSendNow: () -> Void
    var onEdit: (() -> Void)? = nil
    let onRemove: () -> Void

    var body: some View {
        HStack(spacing: 10) {
            if let first = message.images.first {
                AttachmentImage(attachment: first, key: "\(message.id)/0", size: 26)
                    .frame(width: 26, height: 26)
                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .accessibilityLabel(message.images.count == 1 ? "1 image" : "\(message.images.count) images")
            }
            Text(message.text.isEmpty ? (message.images.count == 1 ? "1 image" : "\(message.images.count) images") : message.text)
                .cometFont(14)
                .foregroundStyle(CometTheme.fg2)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button("Send Now", action: onSendNow)
                .cometFont(13.5, weight: .semibold)
                .foregroundStyle(CometTheme.accent)
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
            if let onEdit {
                Button(action: onEdit) {
                    Image(systemName: "pencil")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(CometTheme.fg3)
                        .frame(width: 28, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .hoverEffect(.highlight)
                .accessibilityLabel("Edit Queued Message")
            }
            Button(action: onRemove) {
                Image(systemName: "xmark")
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(CometTheme.fg3)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .hoverEffect(.highlight)
            .accessibilityLabel("Remove from Queue")
        }
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .padding(.vertical, 5)
        .cometGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}
