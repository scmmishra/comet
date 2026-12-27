import Foundation
import Testing
@testable import CometKit

struct TerminalTextTests {
    private func runs(_ text: String) -> [[TerminalRun]] { TerminalText(text).lines }

    private func style(_ change: (inout TerminalStyle) -> Void) -> TerminalStyle {
        var style = TerminalStyle()
        change(&style)
        return style
    }

    @Test func `plain lines have one run each, and a blank row has none`() {
        #expect(runs("one\n\ntwo") == [[TerminalRun("one")], [], [TerminalRun("two")]])
        #expect(runs("") == [])
    }

    @Test func `each code replaces the style before it, and a line ends its own`() {
        #expect(runs("a\u{1b}[0;1;38;5;1mred\u{1b}[0m b\u{1b}[0;38;5;10;48;5;200mx\u{1b}[0;38;2;1;2;3my\u{1b}[0m\nnext") == [
            [
                TerminalRun("a"), TerminalRun("red", style { $0.bold = true; $0.foreground = .named(1) }), TerminalRun(" b"),
                TerminalRun("x", style { $0.foreground = .named(10); $0.background = .rgb(0xFF00D7) }), TerminalRun("y", style { $0.foreground = .rgb(0x010203) }),
            ],
            [TerminalRun("next")],
        ])
    }

    @Test func `every text style is read, an underline of any kind draws as one, and what the phone does not draw is skipped`() {
        #expect(runs("\u{1b}[0;2;3;7;8;9;4:3mall\u{1b}[0m") == [[TerminalRun("all", style {
            $0.faint = true; $0.italic = true; $0.inverse = true; $0.hidden = true; $0.strikethrough = true; $0.underline = true
        })]])
        #expect(runs("\u{1b}[0;4;5;53;58;5;1;38;5;2mu") == [[TerminalRun("u", style { $0.underline = true; $0.foreground = .named(2) })]], "a blink, an overline and an underline's color")
        #expect(runs("\u{1b}[0;58;2;1;4;7;1mb") == [[TerminalRun("b", style { $0.bold = true })]], "the parts of a color are no styles")
    }

    @Test func `the numbered colors are xterm's cube and greys`() {
        #expect(TerminalColor(palette: 15) == .named(15))
        #expect(TerminalColor(palette: 16) == .rgb(0x000000))
        #expect(TerminalColor(palette: 21) == .rgb(0x0000FF))
        #expect(TerminalColor(palette: 67) == .rgb(0x5F87AF))
        #expect(TerminalColor(palette: 231) == .rgb(0xFFFFFF))
        #expect(TerminalColor(palette: 232) == .rgb(0x080808))
        #expect(TerminalColor(palette: 255) == .rgb(0xEEEEEE))
    }

    @Test func `text that only looks like a code stays, and a broken one draws nothing`() {
        #expect(runs("[0m m\u{1b}[0;1mm") == [[TerminalRun("[0m m"), TerminalRun("m", style { $0.bold = true })]])
        #expect(runs("a\u{1b}[0;38;5mb") == [[TerminalRun("ab")]])
        #expect(runs("a\u{1b}[0;38;5;999mb") == [[TerminalRun("ab")]])
        #expect(runs("a\u{1b}[") == [[TerminalRun("a")]])
        #expect(runs("a\u{1b}[2Jb") == [[TerminalRun("ab")]], "no code of another kind comes, and none shows as text")
    }

    @Test func `a line keeps characters of many code points whole`() {
        #expect(runs("日本 👩‍💻\u{1b}[0;1me\u{301}\u{1b}[0m") == [[TerminalRun("日本 👩‍💻"), TerminalRun("e\u{301}", style { $0.bold = true })]])
    }
}
