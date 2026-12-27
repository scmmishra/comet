import Foundation

// The width of code in cells of its monospaced font. CJK text and emoji come from another font and take about two.
public enum CodeCells {
    static let tabStop = 4

    // A tab counts as the widest it can be.
    public static func count(_ line: String) -> Int {
        if line.utf8.allSatisfy({ $0 < 0x80 && $0 != UInt8(ascii: "\t") }) { return line.utf8.count }
        return line.reduce(0) { $0 + ($1 == "\t" ? tabStop : cells(of: $1)) }
    }

    // As the Mac app's `tabbed` draws them.
    static func expandingTabs(in line: String) -> String {
        guard line.utf8.contains(UInt8(ascii: "\t")) else { return line }
        var out = "", column = 0
        for character in line {
            let width = character == "\t" ? tabStop - column % tabStop : cells(of: character)
            out += character == "\t" ? String(repeating: " ", count: width) : String(character)
            column += width
        }
        return out
    }

    private static func cells(of character: Character) -> Int {
        guard let first = character.unicodeScalars.first, first.value >= 0x1100 else { return 1 }
        if first.properties.isEmojiPresentation || character.unicodeScalars.contains("\u{FE0F}") { return 2 }
        return switch first.value {
        case 0x1100...0x115F, 0x2E80...0x303E, 0x3041...0xA4CF, 0xA960...0xA97F, 0xAC00...0xD7A3, 0xF900...0xFAFF, 0xFE30...0xFE6F, 0xFF01...0xFF60, 0xFFE0...0xFFE6, 0x20000...0x3FFFD: 2
        default: 1
        }
    }
}
