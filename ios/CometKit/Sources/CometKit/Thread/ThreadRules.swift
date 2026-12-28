// What the thread's items offer, by the core's rules and the Mac app's.
extension ThreadItem {
    // Whether a step opens to more than its line.
    public var hasDetail: Bool {
        switch self {
        case .thinking(_, let text, _, _): text?.isEmpty == false
        case .tool(_, _, _, _, _, let result, let kind, _, _): kind == "command" || result?.output.isEmpty == false || !shownEdits.isEmpty
        default: false
        }
    }

    // The edits a step shows in place of its output.
    var shownEdits: [TextEditItem] {
        guard case .tool(_, _, _, _, let edits?, _, _, _, _) = self else { return [] }
        return edits.filter { !$0.before.isEmpty || !$0.after.isEmpty }
    }
}

extension TabSessionState {
    // The core keeps the bounds of the latest turn alone, so only its changes can be reviewed.
    public var reviewableChanges: String? {
        items.last { if case .changes = $0 { true } else { false } }?.id
    }

    // The question in its card. It waits behind a permission, since the phone has room for one of them.
    public var askedQuestion: (id: String, requestId: String, questions: [Question])? {
        pendingPermission == nil ? pendingQuestion : nil
    }
}
