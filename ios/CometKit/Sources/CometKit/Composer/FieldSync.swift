// The text field and the draft both hold the message. Every change in the field, a word the keyboard still composes
// included, goes into the draft, so the draft always says what the field shows. The draft goes back into the field only
// when code changed it: a pick, a removed trigger, a start from the + menu, a token taken by backspace, or the clear
// after a send. A write back during a composition would break it, so the field never gets its own text back.
public struct FieldSync: Sendable, Equatable {
    public struct State: Sendable, Equatable {
        public let text: String
        public let caret: Int

        public init(text: String, caret: Int) {
            self.text = text
            self.caret = caret
        }
    }

    private var mirrored: State?

    public init() {}

    // The field changed. The caller copies the state into the draft.
    public mutating func fieldChanged(to state: State) {
        mirrored = state
    }

    // What the field must take from the draft, or nil when the draft holds only what the field gave it.
    public mutating func draftChange(_ draft: ComposerDraft, field: State) -> State? {
        let wanted = State(text: draft.text, caret: draft.caret)
        guard wanted != mirrored else { return nil }
        mirrored = wanted
        return wanted == field ? nil : wanted
    }
}
