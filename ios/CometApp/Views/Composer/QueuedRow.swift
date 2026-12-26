import CometKit
import SwiftUI

struct QueuedRow: View {
    let message: QueuedMessage
    var canSend: Bool = true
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
                .foregroundStyle(canSend ? CometTheme.accent : CometTheme.fg3)
                .buttonStyle(.plain)
                .disabled(!canSend)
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
            .disabled(!canSend)
            .opacity(canSend ? 1 : 0.45)
            .hoverEffect(.highlight)
            .accessibilityLabel("Remove from Queue")
        }
        .padding(.leading, 14)
        .padding(.trailing, 6)
        .padding(.vertical, 5)
        .cometGlass(in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    }
}
