import Foundation

public struct UnreadableFrame: Sendable, Equatable {
    public enum Reason: Sendable, Equatable {
        case tooLarge(bytes: Int)
        case malformed
    }

    public let reason: Reason
    public let type: String?
    public let tabId: String?
    // A page of older items names the cursor it answers and the next one before its items.
    public let before: String?
    public let older: String?

    public init(reason: Reason, type: String?, tabId: String?, before: String? = nil, older: String? = nil) {
        self.reason = reason
        self.type = type
        self.tabId = tabId
        self.before = before
        self.older = older
    }

    // The core writes `type` first and `tabId` next, so the head of a frame names it without parsing the rest.
    private static let headBytes = 512

    static func peek(_ data: Data, reason: Reason) -> UnreadableFrame {
        let head = String(decoding: data.prefix(headBytes), as: UTF8.self)
        return UnreadableFrame(
            reason: reason, type: field("type", in: head), tabId: field("tabId", in: head),
            before: field("before", in: head), older: field("older", in: head)
        )
    }

    private static func field(_ key: String, in head: String) -> String? {
        let pattern = try! Regex("\"\(key)\"\\s*:\\s*\"([^\"\\\\]{1,128})\"", as: (Substring, Substring).self)
        return head.firstMatch(of: pattern).map { String($0.1) }
    }

    public var isHistory: Bool { type == "session.history" && tabId != nil }
}
