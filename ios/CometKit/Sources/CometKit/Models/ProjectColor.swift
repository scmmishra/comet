import Foundation

// `PROJECT_COLORS` in `protocol/src/index.ts`, with the values the Mac draws them with: `v2-avatar-bg-*` and
// `v2-avatar-border-*` in Rune's OpenCode theme.
public enum ProjectColor: String, Sendable, CaseIterable, Identifiable {
    case orange, yellow, cyan, green, red, pink, blue, purple, gray

    public struct Shades: Sendable {
        public let light: UInt32
        public let dark: UInt32
    }

    public var id: String { rawValue }
    public var displayName: String { rawValue.capitalized }

    public var fill: Shades {
        switch self {
        case .orange: Shades(light: 0xEE7330, dark: 0x723D22)
        case .yellow: Shades(light: 0xE7AF36, dark: 0x68552B)
        case .cyan: Shades(light: 0x0096B8, dark: 0x005A6E)
        case .green: Shades(light: 0x2EAF5A, dark: 0x196130)
        case .red: Shades(light: 0xD92E3C, dark: 0x7A1F23)
        case .pink: Shades(light: 0xE4429E, dark: 0x8C2D61)
        case .blue: Shades(light: 0x3250DF, dark: 0x263FA9)
        case .purple: Shades(light: 0x623BE2, dark: 0x361F83)
        case .gray: Shades(light: 0x5C5C5C, dark: 0x5C5C5C)
        }
    }

    public var border: Shades {
        switch self {
        case .orange: Shades(light: 0xD16427, dark: 0xFF8648)
        case .yellow: Shades(light: 0xCB9F34, dark: 0xE7AF36)
        case .cyan: Shades(light: 0x007D9B, dark: 0x0096B8)
        case .green: Shades(light: 0x198B43, dark: 0x49C970)
        case .red: Shades(light: 0xB82D35, dark: 0xD92E3C)
        case .pink: Shades(light: 0xC83D8B, dark: 0xE4429E)
        case .blue: Shades(light: 0x2C47C8, dark: 0x7698FD)
        case .purple: Shades(light: 0x5230C2, dark: 0x7152F4)
        case .gray: Shades(light: 0x3A3A3A, dark: 0xAEAEAE)
        }
    }
}
