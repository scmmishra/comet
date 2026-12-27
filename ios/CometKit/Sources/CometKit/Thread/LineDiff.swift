import Foundation

// A line of a tool edit or of a patch. Only a patch knows where its lines sit in the file, so an edit's lines have no
// numbers.
public struct DiffLine: Sendable, Equatable {
    public enum Kind: Sendable, Equatable {
        case same
        case add
        case del
    }

    public let kind: Kind
    public let text: String
    public let old: Int?
    public let new: Int?

    public init(_ kind: Kind, _ text: String, old: Int? = nil, new: Int? = nil) {
        self.kind = kind
        self.text = text
        self.old = old
        self.new = new
    }

    // The number a unified view shows: a removed line's old number, else its new one.
    public var number: Int? { kind == .del ? old : new }
}

// A tool edit carries the text before and after, not a patch. This matches lines as the Mac app's `diff::line_diff` does.
public struct LineDiff: Sendable, Equatable {
    // Matching is quadratic, so longer edits show as all removed, then all added.
    static let maxMatchedLines = 400

    public let lines: [DiffLine]
    public let additions: Int
    public let deletions: Int
    // The colours of each line, for a file in a language the phone knows.
    public let spans: [[SyntaxSpan]]?

    public init(edits: [TextEditItem], path: String? = nil) {
        lines = edits.flatMap { Self.lines(before: $0.before, after: $0.after) }
        additions = lines.count { $0.kind == .add }
        deletions = lines.count { $0.kind == .del }
        spans = path.flatMap(Highlighter.init(path:))?.spans(of: lines)
    }

    static func lines(before: String, after: String) -> [DiffLine] {
        let split = { (s: String) in s.isEmpty ? [] : s.split(separator: "\n", omittingEmptySubsequences: false).map(String.init) }
        let a = split(before), b = split(after)
        if a.count > maxMatchedLines || b.count > maxMatchedLines {
            return a.map { DiffLine(.del, $0) } + b.map { DiffLine(.add, $0) }
        }
        var table = Array(repeating: Array(repeating: 0, count: b.count + 1), count: a.count + 1)
        for i in stride(from: a.count - 1, through: 0, by: -1) {
            for j in stride(from: b.count - 1, through: 0, by: -1) {
                table[i][j] = a[i] == b[j] ? table[i + 1][j + 1] + 1 : max(table[i + 1][j], table[i][j + 1])
            }
        }
        var lines: [DiffLine] = []
        var i = 0, j = 0
        while i < a.count && j < b.count {
            if a[i] == b[j] {
                lines.append(DiffLine(.same, a[i]))
                i += 1
                j += 1
            } else if table[i + 1][j] >= table[i][j + 1] {
                lines.append(DiffLine(.del, a[i]))
                i += 1
            } else {
                lines.append(DiffLine(.add, b[j]))
                j += 1
            }
        }
        lines += a[i...].map { DiffLine(.del, $0) }
        lines += b[j...].map { DiffLine(.add, $0) }
        return lines
    }
}

// A thread draws its rows again on every delta, and an edit's diff stays the same while its edits do. Comparing the
// edits is cheap, since a row drawn again holds the same strings.
@MainActor
public final class LineDiffs {
    private static let kept = 64

    private var diffs: [String: (edits: [TextEditItem], diff: LineDiff)] = [:]
    private var order: [String] = []

    nonisolated public init() {}

    public func diff(id: String, edits: [TextEditItem], path: String? = nil) -> LineDiff {
        if let kept = diffs[id], kept.edits == edits { return kept.diff }
        let diff = LineDiff(edits: edits, path: path)
        if diffs.updateValue((edits, diff), forKey: id) == nil { order.append(id) }
        if order.count > Self.kept { diffs[order.removeFirst()] = nil }
        return diff
    }
}
