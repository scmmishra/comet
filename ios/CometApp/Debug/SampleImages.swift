#if DEBUG
import CometKit
import UIKit

// Screenshots drawn for the image scenes, so the fixture carries no image files. The worst case sends more, and a wide
// one, to test the row of tiles and the viewer's strip.
enum SampleImages {
    private static let normal = [shot(accent: 0x4C8DFF), shot(accent: 0x32D074)]
    private static let worst = normal + [shot(accent: 0xF2A93B), shot(accent: 0xFF5A52, wide: true), shot(accent: 0xD97757), shot(accent: 0x8957E5)]

    static func all(worstCase: Bool) -> [ImageAttachment] {
        worstCase ? worst : normal
    }

    private static func shot(accent: UInt32, wide: Bool = false) -> ImageAttachment {
        let size = wide ? CGSize(width: 1200, height: 700) : CGSize(width: 590, height: 1280)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let png = UIGraphicsImageRenderer(size: size, format: format).pngData { context in
            let cg = context.cgContext
            UIColor(red: 0.08, green: 0.09, blue: 0.10, alpha: 1).setFill()
            cg.fill(CGRect(origin: .zero, size: size))
            let tint = UIColor(red: CGFloat((accent >> 16) & 0xFF) / 255, green: CGFloat((accent >> 8) & 0xFF) / 255, blue: CGFloat(accent & 0xFF) / 255, alpha: 1)
            let bar = UIColor(white: 1, alpha: 0.12)
            let inset = size.width * 0.08
            func block(_ y: CGFloat, _ width: CGFloat, _ height: CGFloat, _ color: UIColor) {
                color.setFill()
                UIBezierPath(roundedRect: CGRect(x: inset, y: y, width: width, height: height), cornerRadius: height / 3).fill()
            }
            block(size.height * 0.08, size.width - inset * 2, size.height * 0.07, tint)
            for row in 0..<6 {
                let y = size.height * (0.22 + CGFloat(row) * 0.11)
                block(y, (size.width - inset * 2) * (row.isMultiple(of: 2) ? 0.9 : 0.6), size.height * 0.06, bar)
            }
        }
        return ImageAttachment(mediaType: "image/png", data: png.base64EncodedString())
    }
}
#endif
