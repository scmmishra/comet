// The symbol for each kind of step the core names, as the Mac app's `kind_icon`. A group of mixed kinds is "other".
enum StepIcon {
    private static let names: [String: String] = [
        "thought": "sparkle",
        "command": "terminal",
        "edit": "pencil",
        "read": "doc.text",
        "search": "magnifyingglass",
        "web": "globe",
        "other": "chevron.left.forwardslash.chevron.right",
    ]

    static func name(kind: String) -> String { names[kind] ?? "wrench" }
}
