import CometKit
import SwiftUI

// The images of a sent message, as tiles above its bubble. A tap opens the viewer at that image.
struct MessageImages: View {
    static let tile: CGFloat = 64

    let id: String
    let images: [ImageAttachment]
    let onOpen: (Int) -> Void

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(images.indices, id: \.self) { index in
                    Button { onOpen(index) } label: {
                        AttachmentImage(attachment: images[index], key: "\(id)/\(index)", size: Self.tile)
                            .frame(width: Self.tile, height: Self.tile)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(CometTheme.separator, lineWidth: 0.5))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Image \(index + 1) of \(images.count)")
                }
            }
        }
        .defaultScrollAnchor(.trailing, for: .alignment)
        .defaultScrollAnchor(.trailing, for: .initialOffset)
        .scrollClipDisabled()
    }
}
