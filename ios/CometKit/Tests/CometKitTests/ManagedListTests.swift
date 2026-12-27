import Testing
@testable import CometKit

struct ManagedListTests {
    private let refused = ManagedList<String>.Failure(message: "Comet could not install ghost", detail: "No repo named ghost.")

    // `#expect` cannot hold a mutating call.
    private func start(_ list: inout ManagedList<String>, _ name: String) -> String? { list.start(name, doing: "Installing \(name)…") }
    private func settles(_ list: inout ManagedList<String>, _ reqId: String?, _ failure: ManagedList<String>.Failure? = nil) -> Bool {
        list.settle(reqId: reqId ?? "", failure: failure)
    }

    @Test func `one job runs at a time, and only its own answer ends it`() {
        var list = ManagedList<String>()
        #expect(list.items == nil)
        let first = start(&list, "owner/repo"), refusedStart = start(&list, "another")
        #expect(first != nil && refusedStart == nil)
        #expect(list.job?.name == "owner/repo" && list.job?.doing == "Installing owner/repo…")

        // The core sends the list for any client's change, so a list alone ends no job.
        list.take(["pdf"])
        #expect(list.items == ["pdf"] && list.job?.reqId == first)
        let other = settles(&list, "someone-else")
        #expect(!other && list.job != nil)
        let own = settles(&list, first)
        #expect(own && list.job == nil && list.failure == nil)

        let second = start(&list, "another"), late = settles(&list, first)
        #expect(second != first && !late)
        #expect(list.job?.reqId == second)
    }

    @Test func `a refusal keeps its words and the items until the next job starts`() {
        var list = ManagedList<String>()
        list.take(["pdf"])
        let ghost = start(&list, "ghost"), settled = settles(&list, ghost, refused)
        #expect(settled && list.job == nil && list.failure == refused && list.items == ["pdf"])
        list.take(["pdf"])
        #expect(list.failure == refused, "the list the core sends after a refusal does not clear it")
        let next = start(&list, "owner/repo")
        #expect(next != nil && list.failure == nil)
    }

    @Test func `with a core that sends no done, the list itself ends the job`() {
        var list = ManagedList<String>()
        _ = start(&list, "owner/repo")
        list.take(["pdf"], endsJob: true)
        #expect(list.items == ["pdf"] && list.job == nil)
    }

    @Test func `a list that could not be read says why, until one that could comes`() {
        var list = ManagedList<String>()
        list.take([], problem: "plugins.json is not valid JSON.")
        #expect(list.problem == "plugins.json is not valid JSON.")
        list.take(["demo"])
        #expect(list.problem == nil && list.items == ["demo"])
    }

    @Test func `a lost connection clears the items, the job and the error`() {
        var list = ManagedList<String>()
        list.take(["linear"])
        let lost = start(&list, "linear")
        list.clear()
        #expect(list == ManagedList())
        let late = settles(&list, lost), again = start(&list, "linear")
        #expect(!late && again != nil, "the user can send it again")
    }
}
