import CoreGraphics
import Foundation
import ImageIO

// Draws message images from their base64 off the main actor, scaled to the size they show at, and keeps the most
// recent ones, up to a memory budget, so a thread scrolls without decoding them again.
public actor AttachmentImages {
    public static let shared = AttachmentImages()
    static let budget = 96 * 1024 * 1024

    private var images: [String: CGImage] = [:]
    private var order: [String] = []
    private var cost = 0
    private var loading: [String: Task<CGImage?, Never>] = [:]

    public func image(_ attachment: ImageAttachment, key: String, maxPixel: Int) async -> CGImage? {
        let key = "\(key)@\(maxPixel)"
        if let image = images[key] {
            order.removeAll { $0 == key }
            order.append(key)
            return image
        }
        if let task = loading[key] { return await task.value }
        let task = Task { await Self.decode(attachment, maxPixel: maxPixel) }
        loading[key] = task
        let image = await task.value
        loading[key] = nil
        if let image { keep(image, for: key) }
        return image
    }

    private func keep(_ image: CGImage, for key: String) {
        images[key] = image
        order.append(key)
        cost += image.bytesPerRow * image.height
        while cost > Self.budget, order.count > 1, let dropped = images.removeValue(forKey: order.removeFirst()) {
            cost -= dropped.bytesPerRow * dropped.height
        }
    }

    @concurrent
    static func decode(_ attachment: ImageAttachment, maxPixel: Int) async -> CGImage? {
        guard let data = Data(base64Encoded: attachment.data), let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        return ImageFitting.thumbnail(source, maxPixel: maxPixel)
    }
}
