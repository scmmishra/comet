import Testing
@testable import CometKit

struct FieldSyncTests {
    private typealias State = FieldSync.State

    @Test func `the field's own text never comes back to it, even while a word is composed`() {
        var sync = FieldSync()
        let composing = State(text: "/com", caret: 4)
        sync.fieldChanged(to: composing)
        #expect(sync.draftChange(ComposerDraft(text: "/com"), field: composing) == nil)
        #expect(sync.draftChange(ComposerDraft(text: "/com"), field: State(text: "/comp", caret: 5)) == nil)
    }

    @Test func `a pick on a word the keyboard composes goes into the field`() {
        var sync = FieldSync()
        let typed = State(text: "/com", caret: 4)
        sync.fieldChanged(to: typed)
        var draft = ComposerDraft(text: "/com")
        draft.complete(with: "/compact")
        #expect(sync.draftChange(draft, field: typed) == State(text: "/compact ", caret: 9))
        #expect(sync.draftChange(draft, field: State(text: "/compact ", caret: 9)) == nil)
    }

    @Test func `the clear after a send empties the field`() {
        var sync = FieldSync()
        let typed = State(text: "Fix it", caret: 6)
        sync.fieldChanged(to: typed)
        #expect(sync.draftChange(ComposerDraft(), field: typed) == State(text: "", caret: 0))
    }

    @Test func `a field that opens on a saved draft takes it, and an empty one has nothing to take`() {
        var sync = FieldSync()
        #expect(sync.draftChange(ComposerDraft(text: "Saved"), field: State(text: "", caret: 0)) == State(text: "Saved", caret: 5))
        var empty = FieldSync()
        #expect(empty.draftChange(ComposerDraft(), field: State(text: "", caret: 0)) == nil)
    }
}
