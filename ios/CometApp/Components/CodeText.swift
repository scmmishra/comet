import CometKit
import SwiftUI

enum CodeText {
    // A line in the colours of its words. The plain parts take the colour of the view.
    static func line(_ line: String, spans: [SyntaxSpan]?) -> AttributedString {
        guard let spans, !spans.isEmpty else { return AttributedString(line) }
        return SyntaxSpan.pieces(of: line, spans).reduce(into: AttributedString()) { out, piece in
            var part = AttributedString(piece.text)
            part.foregroundColor = piece.role?.color
            out += part
        }
    }

    @MainActor private static let blocks = CodeBlockCache<AttributedString>()

    @MainActor
    static func block(_ code: String, language: String?) -> AttributedString {
        blocks.block(code, language: language) { coloured(code, language: language) }
    }

    private static func coloured(_ code: String, language: String?) -> AttributedString {
        guard let highlighter = Highlighter(language: language) else { return AttributedString(code) }
        let lines = code.split(omittingEmptySubsequences: false) { $0 == "\n" || $0 == "\r\n" }.map(String.init)
        var out = AttributedString()
        for (index, (text, spans)) in zip(lines, highlighter.spans(of: lines)).enumerated() {
            if index > 0 { out += AttributedString("\n") }
            out += line(text, spans: spans)
        }
        return out
    }

    // The width of one cell of code.
    static func digit(at size: DynamicTypeSize) -> CGFloat {
        ("0" as NSString).size(withAttributes: [.font: font(at: size)]).width
    }

    static func font(at size: DynamicTypeSize) -> UIFont {
        .monospacedSystemFont(ofSize: CometType.scaled(ThreadMetrics.codeSize, at: size), weight: .regular)
    }
}
