import Foundation

// What the app can open over a thread: what a link in a reply names, what an agent opened for the user, as the core's
// `Opened` says it, or a terminal picked in the thread's details.
public enum OpenTarget: Hashable, Sendable {
    case file(FileReference)
    case review(ReviewScope, path: String? = nil)
    case terminal(TerminalReference)

    // What the button that opens it says.
    public var label: String {
        switch self {
        case .file(let file): "Open \(file.label)"
        case .review(_, let path): path.map { "Review \(($0 as NSString).lastPathComponent)" } ?? "Review"
        case .terminal(let terminal): "Open \(terminal.title)"
        }
    }

    // A relative path that a subagent in a worktree of its own names is in that worktree.
    public func inside(_ folder: String?) -> OpenTarget {
        guard case .file(let file) = self, let folder, !file.path.hasPrefix("/"), !file.path.hasPrefix("~") else { return self }
        return .file(FileReference(path: "\(folder)/\(file.path)", line: file.line))
    }
}

extension OpenTarget: Decodable {
    private enum CodingKeys: String, CodingKey {
        case kind, path, line, scope
    }

    private enum Kind: String, Decodable {
        case file, review
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(Kind.self, forKey: .kind) {
        case .file:
            self = .file(FileReference(path: try c.decode(String.self, forKey: .path), line: try c.decodeIfPresent(Int.self, forKey: .line)))
        case .review:
            self = .review(try c.decode(ReviewScope.self, forKey: .scope), path: try c.decodeIfPresent(String.self, forKey: .path))
        }
    }
}
