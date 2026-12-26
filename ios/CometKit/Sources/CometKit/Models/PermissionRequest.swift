import Foundation

// A request from the agent that waits for the user's answer.
public struct PermissionRequest: Sendable, Equatable {
    public let requestId: String
    public let tool: String
    public let kind: String
    public let detail: String
    public let reason: String?
    public let allowSession: Bool

    init?(waiting item: ThreadItem) {
        guard case .permission(_, let requestId, let tool, let kind, let detail, let reason, let allowSession, let answered) = item, answered != true else { return nil }
        self.requestId = requestId
        self.tool = tool
        self.kind = kind
        self.detail = detail.isEmpty ? tool : detail
        self.reason = reason.flatMap { $0.isEmpty ? nil : $0 }
        self.allowSession = allowSession
    }

    public var title: String {
        switch kind {
        case "command": "Run a command?"
        case "file-change": "Change a file?"
        case "file-read": "Read a file?"
        default: "Use \(tool)?"
        }
    }
}
