import Foundation

// The lines of a hunk picked for a comment. A tap picks a line, a tap on another one ends the range there, and the next
// tap starts over.
public struct DiffSelection: Sendable, Equatable {
    public private(set) var lines: ClosedRange<Int>

    public init(line: Int) {
        lines = line...line
    }

    public mutating func tap(_ line: Int) {
        lines = lines.count == 1 ? min(lines.lowerBound, line)...max(lines.lowerBound, line) : line...line
    }
}

// A comment on lines of a diff, which goes to the agent in front of the user's next message.
public struct DiffComment: Sendable, Equatable, Identifiable {
    public let id = UUID()
    public let path: String
    public let text: String
    private let lines: [DiffLine]

    public init?(on picked: DiffSelection, of hunk: DiffHunk, path: String, text: String) {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty, hunk.lines.indices.contains(picked.lines.lowerBound), hunk.lines.indices.contains(picked.lines.upperBound) else { return nil }
        self.path = path
        self.text = words
        lines = Array(hunk.lines[picked.lines])
    }

    // Where it is, as the chip and the Mac's note under the lines say it.
    public var place: String { Self.words(for: lines) }
    public var name: String { (path as NSString).lastPathComponent }

    // `Comment::message` in the Mac app's `panel/comments.rs`, to the letter.
    var message: String {
        let excerpt = lines.map { "\($0.mark)\($0.text)" }.joined(separator: "\n")
        let longest = excerpt.split { $0 != "`" }.map(\.count).max() ?? 0
        let fence = String(repeating: "`", count: max(longest + 1, 3))
        return "Comment on `\(path)`, \(place):\n\(fence)diff\n\(excerpt)\n\(fence)\n\(text)"
    }

    public func covers(_ line: DiffLine, of path: String) -> Bool {
        self.path == path && lines.contains(line)
    }

    // The Mac app's `lines_words`: a removed line has only its old number.
    public static func words(for lines: [DiffLine]) -> String {
        guard let first = lines.first, let last = lines.last else { return "" }
        func old(_ line: DiffLine) -> String { line.kind == .del ? "old " : "" }
        func number(_ line: DiffLine) -> String { line.number.map(String.init) ?? "" }
        if lines.count == 1 { return "\(old(first))line \(number(first))" }
        if old(first) == old(last) { return "\(old(first))lines \(number(first))-\(number(last))" }
        return "\(old(first))line \(number(first)) to \(old(last))line \(number(last))"
    }
}

private extension DiffLine {
    var mark: String {
        switch kind {
        case .same: " "
        case .add: "+"
        case .del: "-"
        }
    }
}
