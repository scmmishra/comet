import Foundation

// Why the core refused a change, with the words of the tool that failed under it.
public struct ManagedListFailure: Sendable, Equatable {
    public let message: String
    public let detail: String?

    public init(message: String, detail: String? = nil) {
        self.message = message
        self.detail = detail
    }
}

// A list the core holds and Settings changes, such as the skills. The items are what the core last sent. The core
// answers each change with a `done` or an `error` that carries its request id, so a view asks for its own by that id.
public struct ManagedList<Item: Sendable & Equatable>: Sendable, Equatable {
    public struct Job: Sendable, Equatable {
        public let reqId: String
        // What the change is on, such as an item's name, so its row can say it works.
        public let name: String
        // The change in words, such as “Removing pdf…”.
        public let doing: String
    }

    // Nil until the core sent them.
    public private(set) var items: [Item]?
    // Why the core could not read the list.
    public private(set) var problem: String?
    // The changes that run, in the order the core takes them.
    public private(set) var jobs: [Job] = []
    // Why the core refused the last change. It stays until the next one starts.
    public private(set) var failure: ManagedListFailure?
    // By request id. Several can end before the view that asked looks.
    private var refused: [String: ManagedListFailure] = [:]

    public init() {}

    public var isBusy: Bool { !jobs.isEmpty }

    public func runs(_ reqId: String?) -> Bool { jobs.contains { $0.reqId == reqId } }

    public func failure(of reqId: String?) -> ManagedListFailure? { reqId.flatMap { refused[$0] } }

    // The core sends the list for any client's change, so it ends this one's jobs only with a core that sends no `done`.
    mutating func take(_ items: [Item], problem: String? = nil, endsJobs: Bool = false) {
        self.items = items
        self.problem = problem
        if endsJobs { jobs = [] }
    }

    // The request id to send the change with. Nil while another change runs, unless this one can wait for it in the core.
    mutating func start(_ name: String, doing: String, queues: Bool = false) -> String? {
        guard queues || !isBusy else { return nil }
        let reqId = UUID().uuidString.lowercased()
        jobs.append(Job(reqId: reqId, name: name, doing: doing))
        failure = nil
        return reqId
    }

    // False for the answer to a request that is not this list's.
    mutating func settle(reqId: String, failure: ManagedListFailure? = nil) -> Bool {
        guard let index = jobs.firstIndex(where: { $0.reqId == reqId }) else { return false }
        jobs.remove(at: index)
        if let failure {
            self.failure = failure
            refused[reqId] = failure
        }
        return true
    }

    // For a lost connection and an unpaired Mac. The core never answers what the old connection asked, and the items may
    // hold secrets, so they go too.
    mutating func clear() {
        self = Self()
    }
}
