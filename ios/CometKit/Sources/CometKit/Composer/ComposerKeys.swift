import Foundation

// A key from a hardware keyboard, pressed in the composer with no modifier. The on-screen keyboard sends none of these:
// its Return reaches the field as typed text.
public enum ComposerKey: Sendable, Equatable {
    case enter
    case up
    case down
    case escape
}

public enum ComposerKeyAction: Sendable, Equatable {
    case pick
    case move(Int)
    case closeList
    case send
    case recall(back: Bool)
    case stop
}

public enum ComposerKeys {
    // What a key does, or nil to leave it to the text field. A word the input method still composes takes every key,
    // so Return commits it and never sends. An open list takes the arrows, Return and Escape. Otherwise, as on the
    // Mac, Return sends, Escape twice stops the agent, and the arrows bring back earlier prompts unless they move the ends
    // of a selection. Shift-Return, which never comes here, adds a line.
    public static func action(for key: ComposerKey, listOpen: Bool, composing: Bool, selecting: Bool = false) -> ComposerKeyAction? {
        guard !composing else { return nil }
        switch (key, listOpen) {
        case (.enter, true): return .pick
        case (.up, true): return .move(-1)
        case (.down, true): return .move(1)
        case (.escape, true): return .closeList
        case (.enter, false): return .send
        case (.up, false): return selecting ? nil : .recall(back: true)
        case (.down, false): return selecting ? nil : .recall(back: false)
        case (.escape, false): return .stop
        }
    }
}
