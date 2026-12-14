import Testing
@testable import CometKit

struct TriggerSettlesTests {
    private func command(_ query: String) -> ComposerTrigger { ComposerTrigger(kind: .command, start: 0, query: query) }

    @Test func `one match typed in full leaves nothing to choose`() {
        #expect(command("compact").settles(["compact"]))
        #expect(ComposerTrigger(kind: .file, start: 4, query: "native/src/tabs.rs").settles(["native/src/tabs.rs"]))
    }

    @Test func `one match typed in part still opens the list`() {
        #expect(!command("comp").settles(["compact"]))
    }

    @Test func `several matches still open the list`() {
        #expect(!command("co").settles(["compact", "code-review"]))
    }

    @Test func `a full name another name starts with still opens the list`() {
        #expect(!command("review").settles(["review", "review-pr"]))
    }

    @Test func `no match opens the list, which says so`() {
        #expect(!command("zebra").settles([]))
    }
}
