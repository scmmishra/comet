import CoreGraphics
import Foundation
import ImageIO

// Makes a picked photo into an image the core takes. An image the core can read already, no wider than `maxEdge` and
// within its budget, goes as it is. Anything else is redrawn as a JPEG, first at lower quality, then smaller, until it
// fits. The agents scale an image down to about this size anyway.
public enum ImageFitting {
    static let maxEdge = 2048
    static let minEdge = 512
    static let qualities: [Double] = [0.82, 0.65, 0.5]

    public struct Result: Sendable, Equatable {
        public let images: [ImageAttachment]
        public let rejected: Int
    }

    // Each image takes what the message has left, so the message stays within its own limit.
    @concurrent
    public static func attachments(from sources: [Data], used: Int) async -> Result {
        var images: [ImageAttachment] = []
        var used = used
        var rejected = 0
        for source in sources {
            let budget = min(ImageAttachment.maxBytes, ImageAttachment.maxMessageBytes - used)
            if let image = attachment(from: source, budget: budget) {
                images.append(image)
                used += image.measuredBytes
            } else {
                rejected += 1
            }
        }
        return Result(images: images, rejected: rejected)
    }

    static func attachment(from data: Data, budget: Int) -> ImageAttachment? {
        guard budget > 0, let source = CGImageSourceCreateWithData(data as CFData, nil), CGImageSourceGetCount(source) > 0 else { return nil }
        let edge = longEdge(of: source)
        if let type = mediaType(of: data), edge > 0, edge <= maxEdge, measuredBytes(ofEncoded: data.count) <= budget {
            return ImageAttachment(mediaType: type, data: data.base64EncodedString())
        }
        var target = min(maxEdge, edge > 0 ? edge : maxEdge)
        while true {
            if let image = thumbnail(source, maxPixel: target) {
                for quality in qualities {
                    if let jpeg = jpeg(image, quality: quality), measuredBytes(ofEncoded: jpeg.count) <= budget {
                        return ImageAttachment(mediaType: "image/jpeg", data: jpeg.base64EncodedString())
                    }
                }
            }
            if target <= minEdge { return nil }
            target = max(minEdge, target * 3 / 4)
        }
    }

    // What the core measures for `bytes` once they are base64: three bytes for every four characters.
    static func measuredBytes(ofEncoded bytes: Int) -> Int {
        (bytes + 2) / 3 * 3
    }

    // The type from the bytes, as the Mac app's `attachments::sniff` reads it.
    static func mediaType(of data: Data) -> String? {
        let bytes = [UInt8](data.prefix(12))
        if bytes.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return "image/png" }
        if bytes.starts(with: [0xFF, 0xD8, 0xFF]) { return "image/jpeg" }
        if bytes.starts(with: Array("GIF87a".utf8)) || bytes.starts(with: Array("GIF89a".utf8)) { return "image/gif" }
        if bytes.count == 12, bytes.starts(with: Array("RIFF".utf8)), Array(bytes[8..<12]) == Array("WEBP".utf8) { return "image/webp" }
        return nil
    }

    private static func longEdge(of source: CGImageSource) -> Int {
        guard let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any] else { return 0 }
        let width = properties[kCGImagePropertyPixelWidth] as? Int ?? 0
        let height = properties[kCGImagePropertyPixelHeight] as? Int ?? 0
        return max(width, height)
    }

    static func thumbnail(_ source: CGImageSource, maxPixel: Int) -> CGImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary)
    }

    private static func jpeg(_ image: CGImage, quality: Double) -> Data? {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, "public.jpeg" as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(destination) ? data as Data : nil
    }
}
