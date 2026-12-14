import SwiftUI

enum CometTheme {
    static func ground(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? .black : .white
    }

    static func tabsGround(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x0A0B0D) : Color(hex: 0xF2F2F7)
    }

    static func card(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x141518) : .white
    }

    static func raised(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x1C1D21) : Color(hex: 0xECEEF2)
    }

    static func codeBg(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x0B0C0E) : Color(hex: 0xF6F7F9)
    }

    static func userBubble(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x1F2024) : Color(hex: 0xEEF0F4)
    }

    static func hairline(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? .white.opacity(0.08) : .black.opacity(0.07)
    }

    static func fg(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0xF3F4F6) : Color(hex: 0x111215)
    }

    static func fg2(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x8E929B) : Color(hex: 0x636770)
    }

    static func fg3(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x5B5F67) : Color(hex: 0x8E939C)
    }

    static func fabBg(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x79ABFF) : Color(hex: 0x2B6BE0)
    }

    static func fabFg(_ scheme: ColorScheme) -> Color {
        scheme == .dark ? Color(hex: 0x090A0D) : .white
    }

    static let blue = Color(hex: 0x0A84FF)
    static let cometBlue = Color(hex: 0x6EA8FE)
    static let claude = Color(hex: 0xD97757)
    static let green = Color(hex: 0x07C480)
    static let amber = Color(hex: 0xF5A623)
    static let red = Color(hex: 0xFF453A)
    static let addBg = Color(hex: 0x62C28A).opacity(0.11)
    static let delBg = Color(hex: 0xE8777E).opacity(0.11)
}

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: alpha
        )
    }
}
