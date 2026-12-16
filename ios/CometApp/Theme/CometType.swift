import SwiftUI
import UIKit

// Comet's type sizes follow the text size set in iOS Settings. Each size scales with the text style nearest to it, as
// Apple's own styles do, so a small label grows less than body text at the largest sizes.
enum CometType {
    // UIFontMetrics rounds what it returns to a third of a point, so it turns 15.5 into 15.67 even at the default
    // size. Comet scales a round reference and applies the ratio, so the default size keeps every size exact.
    private static let reference: CGFloat = 100

    static func scaled(_ size: CGFloat, at dynamicTypeSize: DynamicTypeSize) -> CGFloat {
        scaled(size, for: UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(dynamicTypeSize)))
    }

    static func scaled(_ size: CGFloat, for traits: UITraitCollection) -> CGFloat {
        size * UIFontMetrics(forTextStyle: style(for: size)).scaledValue(for: reference, compatibleWith: traits) / reference
    }

    // The sizes of Apple's styles at the default text size: title 28, title2 22, title3 20, body 17, callout 16,
    // subheadline 15, footnote 13, caption 12 and caption2 11.
    private static func style(for size: CGFloat) -> UIFont.TextStyle {
        switch size {
        case 25...: .title1
        case 21..<25: .title2
        case 18.5..<21: .title3
        case 16.5..<18.5: .body
        case 15.5..<16.5: .callout
        case 14..<15.5: .subheadline
        case 12.5..<14: .footnote
        case 11.5..<12.5: .caption1
        default: .caption2
        }
    }
}

extension Font {
    static func comet(_ size: CGFloat, weight: Font.Weight? = nil, design: Font.Design? = nil, at dynamicTypeSize: DynamicTypeSize) -> Font {
        .system(size: CometType.scaled(size, at: dynamicTypeSize), weight: weight, design: design)
    }
}

private struct CometFont: ViewModifier {
    let size: CGFloat
    let weight: Font.Weight?
    let design: Font.Design?
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func body(content: Content) -> some View {
        content.font(.comet(size, weight: weight, design: design, at: dynamicTypeSize))
    }
}

extension View {
    func cometFont(_ size: CGFloat, weight: Font.Weight? = nil, design: Font.Design? = nil) -> some View {
        modifier(CometFont(size: size, weight: weight, design: design))
    }
}

// A column that holds a glyph or a label grows with the text in it, so the text beside it stays aligned.
private struct CometWidth: ViewModifier {
    let width: CGFloat
    let size: CGFloat
    let alignment: Alignment
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func body(content: Content) -> some View {
        content.frame(width: width * CometType.scaled(size, at: dynamicTypeSize) / size, alignment: alignment)
    }
}

extension View {
    func cometWidth(_ width: CGFloat, scalingWith size: CGFloat, alignment: Alignment = .center) -> some View {
        modifier(CometWidth(width: width, size: size, alignment: alignment))
    }
}
