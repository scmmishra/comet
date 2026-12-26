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
    var generation: Int? = nil
    var onFailed: (() -> Void)? = nil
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
        .task(id: "\(key):\(generation ?? 0)") {
            let cacheKey = generation.map { "\(key)#\($0)" } ?? key
            let next = await AttachmentImages.shared.image(attachment, key: cacheKey, maxPixel: Int(size * displayScale))
            guard !Task.isCancelled else { return }
            image = next
            if next == nil { onFailed?() }
        }
    }
}
