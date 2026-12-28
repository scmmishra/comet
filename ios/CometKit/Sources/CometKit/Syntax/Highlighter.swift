import Foundation

// The roles the phone colours, out of the ones the Mac's `Syntax` has.
public enum SyntaxRole: Sendable, Hashable, CaseIterable {
    case keyword
    case string
    case number
    case comment
    case type
    case function
    case property
    case attribute
}

public struct SyntaxPiece: Sendable, Equatable {
    public let text: Substring
    public let role: SyntaxRole?
}

// A coloured part of one line, in UTF-8 bytes from the line's start.
public struct SyntaxSpan: Sendable, Equatable {
    let range: Range<Int>
    let role: SyntaxRole

    // The whole line in order, the plain parts too.
    public static func pieces(of line: String, _ spans: [SyntaxSpan]) -> [SyntaxPiece] {
        let bytes = line.utf8
        var out: [SyntaxPiece] = []
        var end = 0, index = bytes.startIndex
        func take(upTo next: Int, _ role: SyntaxRole?) {
            guard next > end else { return }
            let stop = bytes.index(index, offsetBy: next - end)
            out.append(SyntaxPiece(text: line[index..<stop], role: role))
            (end, index) = (next, stop)
        }
        for span in spans {
            take(upTo: span.range.lowerBound, nil)
            take(upTo: span.range.upperBound, span.role)
        }
        take(upTo: bytes.count, nil)
        return out
    }
}

// Colours code by its words, not by its meaning: it reads each line once, and carries over only an open comment, string
// or tag.
public struct Highlighter: Sendable {
    // A minified line has no words worth finding.
    static let maxLineLength = SourceText.maxLineLength

    private let grammar: Grammar

    // The words after a fence, of which the first is the language.
    public init?(language: String?) {
        guard let name = language?.split(whereSeparator: \.isWhitespace).first, let grammar = Grammar.named(name.lowercased()) else { return nil }
        self.grammar = grammar
    }

    public init?(path: String) {
        let name = (path as NSString).lastPathComponent.lowercased()
        guard let grammar = Grammar.named((name as NSString).pathExtension) ?? Grammar.named(String(name.drop { $0 == "." })) else { return nil }
        self.grammar = grammar
    }

    public func spans(of lines: [String]) -> [[SyntaxSpan]] {
        var scanner = SyntaxScanner(grammar)
        return lines.map { scanner.scan($0) }
    }

    // The old and the new side are each read on their own, since a removed line may open a comment that the new side
    // never had.
    public func spans(of lines: [DiffLine]) -> [[SyntaxSpan]] {
        func side(without gone: DiffLine.Kind) -> [[SyntaxSpan]] {
            let texts = lines.map { $0.kind == gone ? nil : $0.text }
            var scanner = SyntaxScanner(grammar, insideComment: startsInsideComment(texts.compactMap(\.self)))
            return texts.map { $0.map { scanner.scan($0) } ?? [] }
        }
        let old = side(without: .add), new = side(without: .del)
        return lines.indices.map { lines[$0].kind == .del ? old[$0] : new[$0] }
    }

    // A hunk shows only a part of its file. One that closes a comment it never opened starts inside it. A quote before the
    // close says it may be part of a string, such as a glob.
    private func startsInsideComment(_ lines: [String]) -> Bool {
        guard let block = grammar.block else { return false }
        let open = String(decoding: block.open, as: UTF8.self), close = String(decoding: block.close, as: UTF8.self)
        for line in lines {
            let end = line.range(of: close)?.lowerBound
            if let start = line.range(of: open)?.lowerBound, end.map({ start < $0 }) ?? true { return false }
            if let end { return !line[..<end].contains { "\"'`".contains($0) } }
        }
        return false
    }
}
