import Testing
@testable import CometKit

struct ManagedListTests {
    private let refused = ManagedListFailure(message: "Comet could not install ghost", detail: "No repo named ghost.")

    // `#expect` cannot hold a mutating call.
    private func start(_ list: inout ManagedList<String>, _ name: String) -> String? { list.start(name, doing: "Installing \(name)…") }
    private func settles(_ list: inout ManagedList<String>, _ reqId: String?, _ failure: ManagedListFailure? = nil) -> Bool {
        list.settle(reqId: reqId ?? "", failure: failure)
    }

    @Test func `one job runs at a time, and only its own answer ends it`() {
        var list = ManagedList<String>()
        #expect(list.items == nil)
        let first = start(&list, "owner/repo"), refusedStart = start(&list, "another")
        #expect(first != nil && refusedStart == nil)
        #expect(list.jobs.map(\.name) == ["owner/repo"] && list.jobs.first?.doing == "Installing owner/repo…")

        // The core sends the list for any client's change, so a list alone ends no job.
        list.take(["pdf"])
        #expect(list.items == ["pdf"] && list.runs(first))
        let other = settles(&list, "someone-else")
        #expect(!other && list.isBusy)
        let own = settles(&list, first)
        #expect(own && !list.isBusy && list.failure == nil)

        let second = start(&list, "another"), late = settles(&list, first)
        #expect(second != first && !late)
        #expect(list.runs(second) && !list.runs(first) && !list.runs(nil))
    }

    @Test func `a refusal keeps its words and the items until the next job starts`() {
        var list = ManagedList<String>()
        list.take(["pdf"])
        let ghost = start(&list, "ghost"), settled = settles(&list, ghost, refused)
        #expect(settled && !list.isBusy && list.failure == refused && list.failure(of: ghost) == refused && list.items == ["pdf"])
        list.take(["pdf"])
        #expect(list.failure == refused, "the list the core sends after a refusal does not clear it")
        let next = start(&list, "owner/repo")
        #expect(next != nil && list.failure == nil)
    }

    @Test func `changes that queue in the core run together, and each has its own answer`() {
        var list = ManagedList<String>()
        let update = start(&list, "linear"), label = list.start("linear", doing: "Saving…", queues: true), rules = list.start("linear", doing: "Saving…", queues: true)
        #expect([update, label, rules].allSatisfy { list.runs($0) } && Set([update, label, rules]).count == 3)
        #expect(list.jobs.first?.reqId == update, "the core takes them in order")
        let first = settles(&list, label, refused), second = settles(&list, rules)
        #expect(first && second && list.runs(update))
        #expect(list.failure(of: label) == refused && list.failure(of: rules) == nil && list.failure(of: nil) == nil)
        #expect(list.failure == refused, "a change that worked does not hide the one that did not")
    }

    @Test func `with a core that sends no done, the list itself ends the job`() {
        var list = ManagedList<String>()
        _ = start(&list, "owner/repo")
        list.take(["pdf"], endsJobs: true)
        #expect(list.items == ["pdf"] && !list.isBusy)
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
