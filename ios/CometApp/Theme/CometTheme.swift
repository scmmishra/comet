import CometKit
import SwiftUI
import UIKit

enum CometTheme {
    static let ground = Color(light: 0xFFFFFF, dark: 0x0E0F11)
    static let home = Color(light: 0xF3F3F6, dark: 0x0E0F11)
    static let card = Color(light: 0xFFFFFF, dark: 0x18191C)
    static let side = Color(light: 0xF3F3F6, dark: 0x131416)
    static let selectedRow = Color(light: 0xE6E7EC, dark: 0x2A2B30)
    static let sheet = Color(light: 0xF3F3F6, dark: 0x1A1B1F)
    static let card2 = Color(light: 0xFFFFFF, dark: 0x25262B)
    static let fill = Color(light: (0x000000, 0.05), dark: (0xFFFFFF, 0.07))
    static let fill2 = Color(light: (0x000000, 0.075), dark: (0xFFFFFF, 0.11))
    static let fg = Color(light: 0x111215, dark: 0xF2F3F5)
    static let fg2 = Color(light: 0x62666E, dark: 0x9A9DA5)
    static let fg3 = Color(light: 0x969AA3, dark: 0x63666E)
    // A surface over the thread that must stay readable over anything under it, as the mock's `.glass`.
    static let glass = Color(light: (0xFFFFFF, 0.8), dark: (0x26272C, 0.72))
    static let glassEdge = Color(light: (0x000000, 0.07), dark: (0xFFFFFF, 0.1))
    // A popover's surface, over a blur, as the mock's `--menu`.
    static let menu = Color(light: (0xFCFCFD, 0.9), dark: (0x28292E, 0.86))
    static let scrim = Color(light: (0x000000, 0.28), dark: (0x000000, 0.52))
    // Behind a panel that slides over the thread. Black over the dark ground barely shows, so in dark mode it dims the
    // thread's light text by more than half instead.
    static let panelScrim = Color(light: (0x000000, 0.15), dark: (0x000000, 0.6))
    static let separator = Color(light: (0x000000, 0.08), dark: (0xFFFFFF, 0.075))
    static let accent = Color(light: 0x2B6BE0, dark: 0x4C8DFF)
    static let bubble = Color(light: 0xEFF0F3, dark: 0x222327)
    static let code = Color(light: 0xF6F7F9, dark: 0x141518)
    static let green = Color(light: 0x1FA35B, dark: 0x32D074)
    static let amber = Color(light: 0xC27A0A, dark: 0xF2A93B)
    static let red = Color(light: 0xD93A32, dark: 0xFF5A52)
    static let purple = Color(light: 0x7C3AED, dark: 0xA78BFA)
    static let addBg = Color(light: (0x1FA35B, 0.12), dark: (0x32D074, 0.13))
    static let delBg = Color(light: (0xD93A32, 0.10), dark: (0xFF5A52, 0.13))
    static let claude = Color(hex: 0xD97757)
}

extension SyntaxRole {
    // The Mac's colours for its own theme, `COMET` in `native/src/theme.rs`.
    var color: Color {
        switch self {
        case .keyword: Self.keywordColor
        case .string: Self.stringColor
        case .number: Self.numberColor
        case .comment: Self.commentColor
        case .type: Self.typeColor
        case .function: Self.functionColor
        case .property: Self.propertyColor
        case .attribute: Self.attributeColor
        }
    }

    private static let keywordColor = Color(light: 0xD32A61, dark: 0xFF678D)
    private static let stringColor = Color(light: 0x199F43, dark: 0x5ECC71)
    private static let numberColor = Color(light: 0x1CA1C7, dark: 0x68CDF2)
    private static let commentColor = Color(light: 0x737373, dark: 0x737373)
    private static let typeColor = Color(light: 0xA631BE, dark: 0xD568EA)
    private static let functionColor = Color(light: 0x693ACF, dark: 0x9D6AFB)
    private static let propertyColor = Color(light: 0xD47628, dark: 0xFFA359)
    private static let attributeColor = Color(light: 0x18A46C, dark: 0x60D199)
}

extension View {
    // Quiets Liquid Glass in dark mode over `#0E0F11`, while light mode keeps the system's clear look.
    func cometGlass<S: Shape>(in shape: S, interactive: Bool = false) -> some View {
        modifier(CometGlassModifier(shape: shape, interactive: interactive))
    }
}

private struct CometGlassModifier<S: Shape>: ViewModifier {
    @Environment(\.colorScheme) private var scheme
    let shape: S
    let interactive: Bool

    func body(content: Content) -> some View {
        let base: Glass = scheme == .dark ? .regular.tint(.black.opacity(0.15)) : .regular
        content.glassEffect(interactive ? base.interactive() : base, in: shape)
    }
}

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(uiColor: UIColor(hex: hex, alpha: alpha))
    }

    init(light: UInt32, dark: UInt32) {
        self.init(light: (light, 1), dark: (dark, 1))
    }

    init(light: (UInt32, Double), dark: (UInt32, Double)) {
        self.init(uiColor: UIColor { traits in
            let (hex, alpha) = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(hex: hex, alpha: alpha)
        })
    }
}

private extension UIColor {
    convenience init(hex: UInt32, alpha: Double) {
        self.init(
            red: CGFloat((hex >> 16) & 0xFF) / 255,
            green: CGFloat((hex >> 8) & 0xFF) / 255,
            blue: CGFloat(hex & 0xFF) / 255,
            alpha: alpha
        )
    }
}
