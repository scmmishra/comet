import Foundation

public struct ReviewFile: Sendable, Equatable, Identifiable {
    // The Mac folds every file when a review holds more than this many (`panel::OPEN_FILE_LIMIT`).
    static let openFileLimit = 8
    // The phone also folds one long file, so a lock file or a generated file does not hold up the screen.
    static let openLineLimit = 150

    public let path: String
    public let status: String
    public let additions: Int
    public let deletions: Int
    public let oldPath: String?
    public let binary: Bool
    public let hunks: [DiffHunk]

    public var id: String { path }
    public var name: String { (path as NSString).lastPathComponent }
    public var folder: String { (path as NSString).deletingLastPathComponent }
    public var lineCount: Int { hunks.reduce(0) { $0 + $1.lines.count } }

    // The counts come from the core, which counts the whole change even when it cuts a long patch short.
    init(_ change: FileChange) {
        let parsed = UnifiedDiff.parse(change.patch)
        path = change.path
        status = change.status
        additions = change.additions
        deletions = change.deletions
        oldPath = change.status == "renamed" ? parsed.lazy.compactMap(\.oldPath).first { $0 != change.path } : nil
        binary = parsed.contains(where: \.binary)
        hunks = parsed.flatMap(\.hunks)
    }

    public init(patchFile: PatchFile) {
        let lines = patchFile.hunks.lazy.flatMap(\.lines)
        path = patchFile.newPath ?? patchFile.oldPath ?? ""
        status = switch patchFile.status {
        case .added: "added"
        case .modified: "modified"
        case .deleted: "deleted"
        case .renamed: "renamed"
        case .copied: "copied"
        }
        additions = lines.count { $0.kind == .add }
        deletions = lines.count { $0.kind == .del }
        oldPath = patchFile.status == .renamed ? patchFile.oldPath : nil
        binary = patchFile.binary
        hunks = patchFile.hunks
    }

    public func startsFolded(among count: Int) -> Bool {
        count > Self.openFileLimit || lineCount > Self.openLineLimit
    }
}

public struct ReviewState: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case loading
        case loaded
        case failed(String)
    }

    public let scope: ReviewScope
    public internal(set) var phase: Phase
    public internal(set) var files: [ReviewFile]
    // The root of the checkout the changes are in, which the files' paths start from.
    var dir: String
    var rev: String?
    var reqId: String

    public var additions: Int { files.reduce(0) { $0 + $1.additions } }
    public var deletions: Int { files.reduce(0) { $0 + $1.deletions } }

    // The file an agent opened with `open_diff`, by the core's rule in `view-pane.ts`: its path counts from the project's
    // folder, and then from the repo's root. While a thread moves, the review is of a checkout its project is not in yet.
    public func file(named path: String, in project: String) -> ReviewFile? {
        let root = dir.split(separator: "/"), folder = project.split(separator: "/")
        var parts = path.hasPrefix("/") ? [] : folder.starts(with: root) ? folder : root
        for part in path.split(separator: "/") where part != "." {
            if part == ".." { _ = parts.popLast() } else { parts.append(part) }
        }
        let wanted = parts.starts(with: root) ? parts.dropFirst(root.count).joined(separator: "/") : nil
        return files.first { $0.path == wanted } ?? files.first { $0.path == path }
    }
}
