import Foundation

// A thread that does not exist yet: the project, the agent and model it will run on, and its first message. The core
// hears of it only on Send.
public struct NewThreadDraft: Sendable, Equatable {
    // As the Mac app's `workspace::name_tab`, which names a tab after its first message, and `NEW_TAB_TITLE` for one
    // with no text.
    static let titleLength = 40
    static let untitled = "New thread"
    // The title an older Comet saved.
    private static let oldUntitled = "New session"

    public var project: String?
    public var choice: ModelChoice
    // The thread starts in a new worktree of the project, on a branch of its own.
    public var newWorktree = false
    public var message = ComposerDraft()

    public init(project: String?, choice: ModelChoice) {
        self.project = project
        self.choice = choice
    }

    public var isReady: Bool { project != nil && message.hasContent }

    func thread(id: String) -> TabInfo? {
        guard let project, isReady else { return nil }
        return TabInfo(
            id: id,
            title: Self.title(for: message.text),
            project: project,
            agent: choice.agent,
            model: choice.model,
            effort: choice.effort,
            fast: choice.fast,
            permissionMode: choice.permissionMode
        )
    }

    static func isUntitled(_ title: String) -> Bool { [untitled, oldUntitled].contains(title) }

    static func title(for text: String) -> String {
        let line = text.trimmingCharacters(in: .whitespacesAndNewlines).split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        if line.isEmpty { return untitled }
        return line.count > titleLength ? "\(line.prefix(titleLength))…" : line
    }
}
