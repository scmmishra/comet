import CometKit
import Foundation
import Testing

struct ComposerKeysTests {
    @Test(arguments: [
        (ComposerKey.enter, true, ComposerKeyAction.pick),
        (.up, true, .move(-1)),
        (.down, true, .move(1)),
        (.escape, true, .closeList),
        (.enter, false, .send),
        (.up, false, .recall(back: true)),
        (.down, false, .recall(back: false)),
    ])
    func `keys act on an open list first, and otherwise on the message`(key: ComposerKey, listOpen: Bool, expected: ComposerKeyAction) {
        #expect(ComposerKeys.action(for: key, listOpen: listOpen, composing: false) == expected)
    }

    @Test func `with no list open Escape stays with the field`() {
        #expect(ComposerKeys.action(for: .escape, listOpen: false, composing: false) == nil)
    }

    @Test(arguments: [ComposerKey.up, .down])
    func `the arrows move the ends of a selection`(key: ComposerKey) {
        #expect(ComposerKeys.action(for: key, listOpen: false, composing: false, selecting: true) == nil)
    }

    @Test(arguments: [ComposerKey.enter, .up, .down, .escape], [true, false])
    func `a word the input method composes takes every key`(key: ComposerKey, listOpen: Bool) {
        #expect(ComposerKeys.action(for: key, listOpen: listOpen, composing: true) == nil)
    }

    @Test func `the arrows move the selection and wrap, and a new query starts at the top`() {
        var draft = ComposerDraft(text: "/sk")
        #expect(draft.selectedRow(among: 3) == 0)
        draft.moveSelection(by: 1, among: 3)
        draft.moveSelection(by: 1, among: 3)
        #expect(draft.selectedRow(among: 3) == 2)
        draft.moveSelection(by: 1, among: 3)
        #expect(draft.selectedRow(among: 3) == 0)
        draft.moveSelection(by: -1, among: 3)
        #expect(draft.selectedRow(among: 3) == 2)
        #expect(draft.selectedRow(among: 2) == 1)
        draft.text = "/ski"
        draft.caret = 4
        #expect(draft.selectedRow(among: 3) == 0)
    }

    @Test func `escape closes the list until the caret leaves its trigger`() {
        var draft = ComposerDraft(text: "Fix @tab")
        draft.closeList()
        #expect(draft.trigger == nil)
        draft.text = "Fix @tabs"
        draft.caret = 9
        #expect(draft.trigger == nil)
        draft.text = "Fix @tabs "
        draft.caret = 10
        #expect(draft.trigger == nil)
        draft.text = "Fix @tabs @"
        draft.caret = 11
        #expect(draft.trigger?.kind == .file)
        draft.text = "Fix @tab"
        draft.caret = 8
        #expect(draft.trigger?.query == "tab")
    }

    @Test func `a backspace in a closed list keeps it closed`() {
        var draft = ComposerDraft(text: "Fix @tab")
        draft.closeList()
        draft.text = "Fix @ta"
        draft.caret = 7
        #expect(draft.trigger == nil)
    }
}
