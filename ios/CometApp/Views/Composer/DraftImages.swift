import CometKit
import SwiftUI

// The images attached to a message being written, each with a button that takes it off.
struct DraftImages: View {
    private static let tile: CGFloat = 54

    let images: [DraftImage]
    let onRemove: (UUID) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(images) { image in
                    AttachmentImage(attachment: image.attachment, key: image.id.uuidString, size: Self.tile)
                        .frame(width: Self.tile, height: Self.tile)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(CometTheme.separator, lineWidth: 0.5))
                        .overlay(alignment: .topTrailing) {
                            Button { onRemove(image.id) } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .bold))
                                    .foregroundStyle(CometTheme.fg)
                                    .frame(width: 20, height: 20)
                                    .background(CometTheme.card2, in: Circle())
                                    .overlay(Circle().strokeBorder(CometTheme.separator, lineWidth: 0.5))
                                    .frame(width: 32, height: 32)
                                    .contentShape(Circle())
                            }
                            .buttonStyle(.plain)
                            .hoverEffect(.highlight)
                            .offset(x: 12, y: -12)
                            .accessibilityLabel("Remove Image")
                        }
                }
            }
            .padding(.top, 8)
            .padding(.trailing, 12)
        }
    }
}
