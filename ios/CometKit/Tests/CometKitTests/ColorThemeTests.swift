import Foundation
import Testing
@testable import CometKit

struct ColorThemeTests {
    private static let repo = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../..").standardized

    private func source(_ path: String) throws -> String {
        try String(contentsOf: Self.repo.appending(path: path), encoding: .utf8)
    }

    private func settings(_ rest: String) throws -> CometSettings {
        try JSONDecoder().decode(CometSettings.self, from: Data(#"{"threads": {"agent": "claude", "followUp": "steer"}, "agents": {}\#(rest)}"#.utf8))
    }

    @Test func `the themes are the ones the core takes, and any other is Comet's own`() throws {
        let list = try #require(try source("protocol/src/index.ts").firstMatch(of: /COLOR_THEMES = \[(.*?)\]/))
        #expect(ColorTheme.allCases.map(\.rawValue) == list.1.split(separator: ", ").map { $0.trimmingCharacters(in: ["\""]) })
        #expect(try settings(#", "appearance": {"theme": "dark", "colorTheme": "dracula"}"#).colorTheme == .dracula)
        #expect(try settings(#", "appearance": {"theme": "dark", "colorTheme": "sunrise"}"#).colorTheme == .comet)
        #expect(try settings("").colorTheme == .comet)
    }

    @MainActor
    @Test func `the demo's settings leave the Mac's theme alone`() throws {
        let store = CometStore(credentials: InMemoryCredentialStore())
        #expect(store.macColorTheme == nil)
        store.handleIncoming(.settings(try settings(#", "appearance": {"colorTheme": "dracula"}"#)))
        store.enableDemoMode()
        #expect(store.settings?.colorTheme == .comet && store.macColorTheme == .dracula)
    }

    // The Mac's `Colors` of one theme and flavour, by field: `"fg_2" -> 0x9aa3c4`, `"Keyword" -> …`, `"terminal5" -> …`.
    private func mac(_ theme: ColorTheme, dark: Bool) throws -> [String: UInt32] {
        let rust = try source("native/src/theme.rs")
        let flavours = try #require(rust.range(of: "const \(theme.rawValue.uppercased()): Flavours"))
        let flavour = try #require(rust.range(of: dark ? "dark: Colors {" : "light: Colors {", range: flavours.upperBound..<rust.endIndex))
        let body = String(rust[flavour.upperBound..<(try #require(rust.range(of: "\n    },", range: flavour.upperBound..<rust.endIndex))).lowerBound])
        var found: [String: UInt32] = [:]
        for match in body.matches(of: /(\w+): "#([0-9a-f]{6})"/) { found[String(match.1)] = UInt32(match.2, radix: 16) }
        for match in body.matches(of: /S::(\w+), "#([0-9a-f]{6})"/) { found[String(match.1)] = UInt32(match.2, radix: 16) }
        let terminal = try #require(body.firstMatch(of: /terminal: \[(.*?)\]/)).1.matches(of: /#([0-9a-f]{6})/)
        for (index, match) in terminal.enumerated() { found["terminal\(index)"] = UInt32(match.1, radix: 16) }
        return found
    }

    @Test(arguments: ColorTheme.allCases, [true, false])
    func `code has the Mac's colours in every theme`(theme: ColorTheme, dark: Bool) throws {
        let mac = try mac(theme, dark: dark), colors = ThemeColors.of(theme, dark: dark)
        for (role, field) in [(SyntaxRole.keyword, "Keyword"), (.string, "String"), (.number, "Number"), (.comment, "Comment"), (.type, "Type"), (.function, "Function"), (.property, "Property"), (.attribute, "Attribute")] {
            #expect(colors.syntax(role) == mac[field], "\(field)")
        }
    }

    @Test(arguments: ColorTheme.allCases, [true, false])
    func `a terminal has the Mac's 16 colours in every theme`(theme: ColorTheme, dark: Bool) throws {
        let mac = try mac(theme, dark: dark)
        #expect(ThemeColors.of(theme, dark: dark).terminal == (0..<16).map { mac["terminal\($0)"] })
    }

    @Test(arguments: [ColorTheme.verdigris, .dracula], [true, false])
    func `a theme of the Mac's is made of the Mac's colours`(theme: ColorTheme, dark: Bool) throws {
        let mac = try mac(theme, dark: dark), colors = ThemeColors.of(theme, dark: dark)
        let named: [(UInt32, String)] = [
            (colors.ground, "panel"), (colors.code, "code"), (colors.fg, "fg"), (colors.fg2, "fg_2"), (colors.fg3, "fg_3"), (colors.accent, "accent"), (colors.accentFill, "ready"),
            (colors.green, "added"), (colors.red, "removed"), (colors.amber, "amber"), (colors.onAmber, "panel"), (colors.purple, "terminal5"),
        ]
        for (color, field) in named { #expect(color == mac[field], "\(field)") }
        let surfaces = Set(["ground", "panel", "card", "raised", "hover", "line", "well", "tab"].compactMap { mac[$0] })
        #expect(surfaces.isSuperset(of: [colors.home, colors.card, colors.side, colors.selectedRow, colors.sheet, colors.card2, colors.glass, colors.menu, colors.bubble]))
    }

    private func contrast(_ a: UInt32, _ b: UInt32) -> Double {
        func luminance(_ hex: UInt32) -> Double {
            zip([16, 8, 0], [0.2126, 0.7152, 0.0722]).reduce(0) { sum, part in
                let c = Double((hex >> part.0) & 0xFF) / 255
                return sum + part.1 * (c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4))
            }
        }
        let (x, y) = (luminance(a) + 0.05, luminance(b) + 0.05)
        return max(x, y) / min(x, y)
    }

    @Test(arguments: ColorTheme.allCases, [true, false])
    func `text reads on every surface, and each surface shows on the one under it`(theme: ColorTheme, dark: Bool) {
        let c = ThemeColors.of(theme, dark: dark)
        for (name, surface) in [("ground", c.ground), ("home", c.home), ("card", c.card), ("side", c.side), ("selectedRow", c.selectedRow), ("sheet", c.sheet), ("card2", c.card2), ("bubble", c.bubble), ("code", c.code), ("menu", c.menu)] {
            #expect(contrast(c.fg, surface) >= 7, "\(name)")
            #expect(contrast(c.fg2, surface) >= 4, "\(name), quiet text")
        }
        #expect(contrast(0xFFFFFF, c.accentFill) >= 3, "white on a filled button")
        #expect(contrast(c.accent, c.ground) >= 4)
        #expect(c.home != c.card && c.side != c.card && c.card != c.selectedRow && c.sheet != c.card2 && c.ground != c.bubble)
    }

    @Test(arguments: ColorTheme.allCases, [true, false])
    func `words a search found read on their mark, and the mark shows`(theme: ColorTheme, dark: Bool) {
        let c = ThemeColors.of(theme, dark: dark), tint = dark ? ThemeColors.foundTint.dark : ThemeColors.foundTint.light
        #expect(contrast(c.onAmber, c.amber) >= 4.5)
        for (name, surface) in [("ground", c.ground), ("bubble", c.bubble), ("code", c.code)] {
            let mark = [16, 8, 0].reduce(UInt32(0)) { mixed, part in
                let (over, under) = (Double((c.amber >> part) & 0xFF), Double((surface >> part) & 0xFF))
                return mixed | UInt32((over * tint + under * (1 - tint)).rounded()) << part
            }
            #expect(contrast(c.fg, mark) >= 5.5, "\(name)")
            #expect(contrast(mark, surface) >= 1.35, "\(name)")
            #expect(contrast(c.amber, mark) >= 2, "the current match stands out, \(name)")
        }
    }
}
