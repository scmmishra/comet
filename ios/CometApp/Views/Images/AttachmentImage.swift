import CometKit
import SwiftUI

// A message image, decoded off the main actor at the size it shows at. A grey tile holds its place until then.
struct AttachmentImage: View {
    @Environment(\.displayScale) private var displayScale
    let attachment: ImageAttachment
    let key: String
    // The longer side, in points.
    let size: CGFloat
    var fit = false
    @State private var image: CGImage?

    var body: some View {
        Group {
            if let image {
                Image(decorative: image, scale: displayScale)
                    .resizable()
                    .aspectRatio(contentMode: fit ? .fit : .fill)
            } else {
                Rectangle().fill(CometTheme.fill2)
            }
        }
        .task(id: key) {
            image = await AttachmentImages.shared.image(attachment, key: key, maxPixel: Int(size * displayScale))
        }
    }
}
