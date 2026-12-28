import Foundation

// The colour theme the user picked on the Mac, `COLOR_THEMES` in `protocol/src/index.ts`. Light and dark stay the
// phone's own setting.
public enum ColorTheme: String, Sendable, CaseIterable {
    case comet
    case verdigris
    case dracula

    // The one the app last showed, so it starts in it before the Mac answers.
    public static let storageKey = "comet.colorTheme"
}

// One theme in light or in dark: the surfaces, the text and the marks the app draws with, as 0xRRGGBB.
public struct ThemeColors: Sendable, Equatable {
    public let ground: UInt32
    public let home: UInt32
    public let card: UInt32
    public let side: UInt32
    public let selectedRow: UInt32
    public let sheet: UInt32
    public let card2: UInt32
    public let glass: UInt32
    public let menu: UInt32
    public let bubble: UInt32
    public let code: UInt32
    public let fg: UInt32
    public let fg2: UInt32
    public let fg3: UInt32
    public let accent: UInt32
    // Under white text. A dark theme's accent is too light for it.
    public let accentFill: UInt32
    public let green: UInt32
    public let amber: UInt32
    // Words on solid amber. They take the ground's colour, but Comet's light amber is too light for white ones.
    public let onAmber: UInt32
    public let red: UInt32
    public let purple: UInt32
    // The 16 colours a terminal's program names, first to last, in every theme the Mac's.
    public let terminal: [UInt32]
    private let syntax: SyntaxColors

    // How much amber lies under words that a search found. More of it would swallow the words in a dark theme.
    public static let foundTint = (light: 0.32, dark: 0.25)

    public func syntax(_ role: SyntaxRole) -> UInt32 {
        switch role {
        case .keyword: syntax.keyword
        case .string: syntax.string
        case .number: syntax.number
        case .comment: syntax.comment
        case .type: syntax.type
        case .function: syntax.function
        case .property: syntax.property
        case .attribute: syntax.attribute
        }
    }

    public static func of(_ theme: ColorTheme, dark: Bool) -> ThemeColors {
        switch theme {
        case .comet: dark ? cometDark : cometLight
        case .verdigris: dark ? verdigrisDark : verdigrisLight
        case .dracula: dark ? draculaDark : draculaLight
        }
    }
}

struct SyntaxColors: Sendable, Equatable {
    let keyword, string, number, comment, type, function, property, attribute: UInt32
}

private extension ThemeColors {
    static let cometLight = ThemeColors(
        ground: 0xFFFFFF, home: 0xF3F3F6, card: 0xFFFFFF, side: 0xF3F3F6, selectedRow: 0xE6E7EC, sheet: 0xF3F3F6, card2: 0xFFFFFF, glass: 0xFFFFFF, menu: 0xFCFCFD,
        bubble: 0xEFF0F3, code: 0xF6F7F9, fg: 0x111215, fg2: 0x62666E, fg3: 0x969AA3, accent: 0x2B6BE0, accentFill: 0x2B6BE0,
        green: 0x1FA35B, amber: 0xC27A0A, onAmber: 0x111215, red: 0xD93A32, purple: 0x7C3AED,
        terminal: [0x1C1D20, 0xC42F3A, 0x1A7A43, 0x8F5F00, 0x2B6BE0, 0x8B3FC0, 0x0B7585, 0x5F646D, 0x7A7F88, 0xD5434D, 0x1F8A4C, 0xA8700A, 0x3D78E8, 0x9C55CF, 0x0E8798, 0x3A3D44],
        syntax: SyntaxColors(keyword: 0xD32A61, string: 0x199F43, number: 0x1CA1C7, comment: 0x737373, type: 0xA631BE, function: 0x693ACF, property: 0xD47628, attribute: 0x18A46C)
    )
    static let cometDark = ThemeColors(
        ground: 0x0E0F11, home: 0x0E0F11, card: 0x18191C, side: 0x131416, selectedRow: 0x2A2B30, sheet: 0x1A1B1F, card2: 0x25262B, glass: 0x26272C, menu: 0x28292E,
        bubble: 0x222327, code: 0x141518, fg: 0xF2F3F5, fg2: 0x9A9DA5, fg3: 0x63666E, accent: 0x4C8DFF, accentFill: 0x4C8DFF,
        green: 0x32D074, amber: 0xF2A93B, onAmber: 0x0E0F11, red: 0xFF5A52, purple: 0xA78BFA,
        terminal: [0x1D1F21, 0xE8777E, 0x62C28A, 0xF5C542, 0x6EA8FE, 0xC68AF0, 0x5FC8D8, 0xC5C8C6, 0x6B6F77, 0xFF8F96, 0x7EDCA4, 0xFFD86B, 0x8CBEFF, 0xD8A4FF, 0x7CDCEA, 0xFFFFFF],
        syntax: SyntaxColors(keyword: 0xFF678D, string: 0x5ECC71, number: 0x68CDF2, comment: 0x737373, type: 0xD568EA, function: 0x9D6AFB, property: 0xFFA359, attribute: 0x60D199)
    )

    // The Mac's other themes, in its own colours from `native/src/theme.rs`. The phone has more surfaces than the Mac, so
    // each takes the Mac's colour that stands as far from its neighbours as the same surface does in Comet's own theme.
    static let verdigrisLight = ThemeColors(
        ground: 0xF3F3EE, home: 0xEBECE6, card: 0xFBFBF8, side: 0xEBECE6, selectedRow: 0xE6E8E1, sheet: 0xEBECE6, card2: 0xFBFBF8, glass: 0xFBFBF8, menu: 0xFBFBF8,
        bubble: 0xECEDE7, code: 0xEAEBE5, fg: 0x252D2A, fg2: 0x5C6763, fg3: 0x6F7975, accent: 0x2C6E64, accentFill: 0x2C6E64,
        green: 0x496C35, amber: 0x76611B, onAmber: 0xF3F3EE, red: 0xA8423F, purple: 0x7A4A86,
        terminal: [0x252D2A, 0xA8423F, 0x496C35, 0x76611B, 0x3D628A, 0x7A4A86, 0x2C6E64, 0x5C6763, 0x6F7975, 0xB85450, 0x577D42, 0x87701F, 0x4A729C, 0x8A5A97, 0x357F74, 0x3A4440],
        syntax: SyntaxColors(keyword: 0x2C6E64, string: 0x496C35, number: 0x8F5226, comment: 0x6F7975, type: 0x76611B, function: 0x3D628A, property: 0x252D2A, attribute: 0x76611B)
    )
    static let verdigrisDark = ThemeColors(
        ground: 0x151A19, home: 0x151A19, card: 0x1E2524, side: 0x191F1E, selectedRow: 0x29312F, sheet: 0x191F1E, card2: 0x222A28, glass: 0x222A28, menu: 0x222A28,
        bubble: 0x222A28, code: 0x101514, fg: 0xD0D7D3, fg2: 0x8E9A96, fg3: 0x75827D, accent: 0x82C3B4, accentFill: 0x2C6E64,
        green: 0xA3C18D, amber: 0xCABF7F, onAmber: 0x151A19, red: 0xE38D86, purple: 0xC3A0CF,
        terminal: [0x1E2524, 0xE38D86, 0xA3C18D, 0xCABF7F, 0x8FB2D8, 0xC3A0CF, 0x82C3B4, 0xC3CBC6, 0x75827D, 0xEFA59F, 0xB7D3A2, 0xDDD39A, 0xA9C6E6, 0xD6B8E0, 0x9DD6C9, 0xEEF3F0],
        syntax: SyntaxColors(keyword: 0x82C3B4, string: 0xA3C18D, number: 0xD9A377, comment: 0x75827D, type: 0xCABF7F, function: 0x8FB2D8, property: 0xD0D7D3, attribute: 0xCABF7F)
    )
    static let draculaLight = ThemeColors(
        ground: 0xFBFBFE, home: 0xEEEFF6, card: 0xFBFBFE, side: 0xEEEFF6, selectedRow: 0xE5E6F0, sheet: 0xEEEFF6, card2: 0xFBFBFE, glass: 0xFBFBFE, menu: 0xFBFBFE,
        bubble: 0xF3F3F9, code: 0xF4F4FA, fg: 0x1E1F29, fg2: 0x575F80, fg3: 0x868BA6, accent: 0x644AC9, accentFill: 0x644AC9,
        green: 0x14710A, amber: 0x846E15, onAmber: 0xFBFBFE, red: 0xCB3A2A, purple: 0xA3144D,
        terminal: [0x1E1F29, 0xCB3A2A, 0x14710A, 0x846E15, 0x644AC9, 0xA3144D, 0x036A96, 0x575F80, 0x6A7194, 0xD74C3D, 0x198D0C, 0x9E841A, 0x7862D0, 0xBF185A, 0x047FB4, 0x3A3D52],
        syntax: SyntaxColors(keyword: 0xA3144D, string: 0x846E15, number: 0x644AC9, comment: 0x6A7194, type: 0x036A96, function: 0x14710A, property: 0x1E1F29, attribute: 0x14710A)
    )
    static let draculaDark = ThemeColors(
        ground: 0x161722, home: 0x161722, card: 0x20222F, side: 0x1B1C28, selectedRow: 0x2A2C3A, sheet: 0x1B1C28, card2: 0x262836, glass: 0x262836, menu: 0x262836,
        bubble: 0x262836, code: 0x12131D, fg: 0xF1F2F8, fg2: 0x9AA3C4, fg3: 0x6272A4, accent: 0xBD93F9, accentFill: 0x815CD6,
        green: 0x50FA7B, amber: 0xFFB86C, onAmber: 0x161722, red: 0xFF5555, purple: 0xFF79C6,
        terminal: [0x21222C, 0xFF5555, 0x50FA7B, 0xF1FA8C, 0xBD93F9, 0xFF79C6, 0x8BE9FD, 0xF8F8F2, 0x6272A4, 0xFF6E6E, 0x69FF94, 0xFFFFA5, 0xD6ACFF, 0xFF92DF, 0xA4FFFF, 0xFFFFFF],
        syntax: SyntaxColors(keyword: 0xFF79C6, string: 0xF1FA8C, number: 0xBD93F9, comment: 0x6272A4, type: 0x8BE9FD, function: 0x50FA7B, property: 0xF1F2F8, attribute: 0x50FA7B)
    )
}
