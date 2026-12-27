import CometKit
import SwiftUI
import UIKit

enum CometTheme {
    static let ground = Color(theme: \.ground)
    static let home = Color(theme: \.home)
    static let card = Color(theme: \.card)
    static let side = Color(theme: \.side)
    static let selectedRow = Color(theme: \.selectedRow)
    static let sheet = Color(theme: \.sheet)
    static let card2 = Color(theme: \.card2)
    static let fill = Color(light: (0x000000, 0.05), dark: (0xFFFFFF, 0.07))
    static let fill2 = Color(light: (0x000000, 0.075), dark: (0xFFFFFF, 0.11))
    static let fg = Color(theme: \.fg)
    static let fg2 = Color(theme: \.fg2)
    static let fg3 = Color(theme: \.fg3)
    // A surface over the thread that must stay readable over anything under it, as the mock's `.glass`.
    static let glass = Color(theme: \.glass, light: 0.8, dark: 0.72)
    static let glassEdge = Color(light: (0x000000, 0.07), dark: (0xFFFFFF, 0.1))
    // A popover's surface, over a blur, as the mock's `--menu`.
    static let menu = Color(theme: \.menu, light: 0.9, dark: 0.86)
    static let scrim = Color(light: (0x000000, 0.28), dark: (0x000000, 0.52))
    // Behind a panel that slides over the thread. Black over the dark ground barely shows, so in dark mode it dims the
    // thread's light text by more than half instead.
    static let panelScrim = Color(light: (0x000000, 0.15), dark: (0x000000, 0.6))
    static let separator = Color(light: (0x000000, 0.08), dark: (0xFFFFFF, 0.075))
    static let accent = Color(theme: \.accent)
    // Under white text or a white glyph.
    static let accentFill = Color(theme: \.accentFill)
    static let bubble = Color(theme: \.bubble)
    static let code = Color(theme: \.code)
    static let green = Color(theme: \.green)
    static let amber = Color(theme: \.amber)
    static let red = Color(theme: \.red)
    static let purple = Color(theme: \.purple)
    static let addBg = Color(theme: \.green, light: 0.12, dark: 0.13)
    static let delBg = Color(theme: \.red, light: 0.10, dark: 0.13)
    // The words Find in Thread found, and the match it is at.
    static let found = Color(theme: \.amber, light: ThemeColors.foundTint.light, dark: ThemeColors.foundTint.dark)
    static let foundCurrent = Color(theme: \.amber)
    static let onFoundCurrent = Color(theme: \.onAmber)
    static let claude = Color(hex: 0xD97757)
    // The 16 colours a terminal's program names, first to last.
    static let terminal = (0..<16).map { index in Color(theme: { $0.terminal[index] }) }
}

extension SyntaxRole {
    var color: Color { Self.colors[self] ?? CometTheme.fg }

    private static let colors = Dictionary(uniqueKeysWithValues: allCases.map { role in (role, Color(theme: { $0.syntax(role) })) })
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

    // A colour of the user's theme. It follows the theme and light or dark as they change, since both are traits.
    init(theme color: @escaping @Sendable (ThemeColors) -> UInt32, light: Double = 1, dark: Double = 1) {
        self.init(uiColor: UIColor { traits in
            let isDark = traits.userInterfaceStyle == .dark
            return UIColor(hex: color(ThemeColors.of(traits.colorTheme, dark: isDark)), alpha: isDark ? dark : light)
        })
    }

    // The same, in light or in dark whichever the phone is in.
    init(theme color: @escaping @Sendable (ThemeColors) -> UInt32, inDark: Bool) {
        self.init(uiColor: UIColor { UIColor(hex: color(ThemeColors.of($0.colorTheme, dark: inDark)), alpha: 1) })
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
