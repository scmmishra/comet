import SwiftUI

// One key of a shortcut, as the mock's `kbd` draws it.
struct KeyCap: View {
    enum Size {
        case regular
        case small

        var side: CGFloat { self == .regular ? 20 : 18 }
        var font: CGFloat { self == .regular ? 11.5 : 11 }
    }

    let text: String
    var size = Size.regular

    var body: some View {
        Text(text)
            .font(.system(size: size.font, weight: .medium))
            .foregroundStyle(CometTheme.fg2)
            .padding(.horizontal, 5)
            .frame(minWidth: size.side, minHeight: size.side)
            .background(CometTheme.fill, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            .overlay { RoundedRectangle(cornerRadius: 5, style: .continuous).strokeBorder(CometTheme.separator, lineWidth: 0.5) }
    }
}
