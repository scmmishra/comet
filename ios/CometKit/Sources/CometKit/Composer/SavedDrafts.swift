import Foundation

// What the device keeps of a draft across a restart: its text and the files and skills picked into it. Images are
// not kept.
public struct SavedDraft: Codable, Sendable, Equatable {
    public let text: String
    public let picked: [String]

    public init(text: String, picked: [String] = []) {
        self.text = text
        self.picked = picked
    }

    init?(_ draft: ComposerDraft) {
        guard !draft.isBlank else { return nil }
        self.init(text: draft.text, picked: draft.picked.sorted())
    }

    var draft: ComposerDraft { ComposerDraft(text: text, picked: Set(picked)) }
}

// The new thread's model comes from the current settings when it opens, since agents and settings arrive after start.
public struct SavedNewThread: Codable, Sendable, Equatable {
    public let project: String?
    public let message: SavedDraft
    // An older app saved none.
    public let newWorktree: Bool?

    public init(project: String?, message: SavedDraft, newWorktree: Bool = false) {
        self.project = project
        self.message = message
        self.newWorktree = newWorktree
    }
}

public struct SavedDrafts: Codable, Sendable, Equatable {
    public var threads: [String: SavedDraft]
    public var newThread: SavedNewThread?
    // The tabs whose next message starts their thread in a new worktree. An older app saved none.
    public var newWorktrees: Set<String>?

    public init(threads: [String: SavedDraft] = [:], newThread: SavedNewThread? = nil, newWorktrees: Set<String> = []) {
        self.threads = threads
        self.newThread = newThread
        self.newWorktrees = newWorktrees.isEmpty ? nil : newWorktrees
    }
}

@MainActor
public protocol DraftStoring: AnyObject {
    func load() -> SavedDrafts
    func save(_ drafts: SavedDrafts)
}

@MainActor
public final class InMemoryDraftStore: DraftStoring {
    public private(set) var saved = SavedDrafts()
    public private(set) var saves = 0

    public init(_ saved: SavedDrafts = SavedDrafts()) {
        self.saved = saved
    }

    public func load() -> SavedDrafts { saved }

    public func save(_ drafts: SavedDrafts) {
        saved = drafts
        saves += 1
    }
}

@MainActor
public final class FileDraftStore: DraftStoring {
    private let url: URL

    public init(url: URL) {
        self.url = url
    }

    public static func standard() -> FileDraftStore {
        let folder = URL.applicationSupportDirectory.appending(path: "Comet", directoryHint: .isDirectory)
        return FileDraftStore(url: folder.appending(path: "drafts.json"))
    }

    public func load() -> SavedDrafts {
        guard let data = try? Data(contentsOf: url) else { return SavedDrafts() }
        return (try? JSONDecoder().decode(SavedDrafts.self, from: data)) ?? SavedDrafts()
    }

    public func save(_ drafts: SavedDrafts) {
        if drafts == SavedDrafts() {
            try? FileManager.default.removeItem(at: url)
            return
        }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? JSONEncoder().encode(drafts).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
