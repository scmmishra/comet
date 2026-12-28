import Foundation

public enum TerminalColor: Sendable, Hashable {
    // One of the 16 the user's theme draws.
    case named(Int)
    case rgb(UInt32)

    // xterm's 256 colors: 16 named ones, a cube of 6 steps a side, and 24 greys.
    init?(palette index: Int) {
        switch index {
        case 0..<16: self = .named(index)
        case 16..<232:
            let steps: [UInt32] = [0x00, 0x5F, 0x87, 0xAF, 0xD7, 0xFF], cube = index - 16
            self = .rgb(steps[cube / 36] << 16 | steps[cube / 6 % 6] << 8 | steps[cube % 6])
        case 232..<256: self = .rgb(UInt32(8 + (index - 232) * 10) * 0x010101)
        default: return nil
        }
    }
}

public struct TerminalStyle: Sendable, Hashable {
    public var foreground: TerminalColor?
    public var background: TerminalColor?
    public var bold = false
    public var faint = false
    public var italic = false
    public var underline = false
    public var strikethrough = false
    public var inverse = false
    public var hidden = false

    // The parameters of one `ESC [ … m`. A blink, an overline and an underline's color are left out.
    mutating func apply(_ parameters: Substring.UTF8View) {
        var codes = parameters.split(separator: UInt8(ascii: ";"), omittingEmptySubsequences: false)[...]
        while let code = codes.popFirst() {
            let parts = code.split(separator: UInt8(ascii: ":"))
            switch Self.number(parts.first) ?? 0 {
            case 0: self = TerminalStyle()
            case 1: bold = true
            case 2: faint = true
            case 3: italic = true
            case 4: underline = true
            case 7: inverse = true
            case 8: hidden = true
            case 9: strikethrough = true
            case 38: foreground = Self.color(&codes)
            case 48: background = Self.color(&codes)
            case 58: _ = Self.color(&codes)
            default: break
            }
        }
    }

    private static func color(_ codes: inout ArraySlice<Substring.UTF8View>) -> TerminalColor? {
        func next() -> Int? { number(codes.popFirst()) }
        switch next() {
        case 5: return next().flatMap(TerminalColor.init(palette:))
        case 2:
            guard let red = next(), let green = next(), let blue = next(), [red, green, blue].allSatisfy((0...255).contains) else { return nil }
            return .rgb(UInt32(red << 16 | green << 8 | blue))
        default: return nil
        }
    }

    private static func number(_ text: Substring.UTF8View?) -> Int? { text.flatMap { Int(Substring($0)) } }
}

public struct TerminalRun: Sendable, Hashable {
    public let text: String
    public let style: TerminalStyle

    init(_ text: String, _ style: TerminalStyle = TerminalStyle()) {
        self.text = text
        self.style = style
    }
}

// The text of `terminal.screen`: a line for each row, whose only codes are styles. Each style replaces the one before it,
// and none goes past its line, so any line reads on its own.
public struct TerminalText: Sendable, Equatable {
    private static let escape: UInt8 = 0x1B
    private static let finals: ClosedRange<UInt8> = 0x40...0x7E

    public let lines: [[TerminalRun]]

    public init(_ text: String) {
        lines = text.isEmpty ? [] : text[...].utf8.split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false).map(Self.runs)
    }

    private static func runs(_ line: Substring.UTF8View) -> [TerminalRun] {
        var runs: [TerminalRun] = [], style = TerminalStyle(), rest = line
        func add(_ part: Substring.UTF8View) {
            guard !part.isEmpty else { return }
            let text = String(Substring(part))
            if let last = runs.last, last.style == style {
                runs[runs.count - 1] = TerminalRun(last.text + text, style)
            } else {
                runs.append(TerminalRun(text, style))
            }
        }
        while let start = rest.firstIndex(of: escape) {
            add(rest[..<start])
            rest = rest[start...].dropFirst()
            guard rest.first == UInt8(ascii: "[") else { continue }
            rest = rest.dropFirst()
            guard let end = rest.firstIndex(where: finals.contains) else { return runs }
            if rest[end] == UInt8(ascii: "m") { style.apply(rest[..<end]) }
            rest = rest[end...].dropFirst()
        }
        add(rest)
        return runs
    }
}
