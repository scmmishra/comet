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

// A list the core holds and Settings changes, such as the skills. The items are what the core last sent. One change
// runs at a time, and the core answers it with a `done` or an `error` that carries its request id.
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
    public private(set) var job: Job?
    // Why the core refused the last change. It stays until the next one starts.
    public private(set) var failure: ManagedListFailure?

    public init() {}

    // The core sends the list for any client's change, so it ends this one's job only with a core that sends no `done`.
    mutating func take(_ items: [Item], problem: String? = nil, endsJob: Bool = false) {
        self.items = items
        self.problem = problem
        if endsJob { job = nil }
    }

    // The request id to send the change with. Nil while another change runs.
    mutating func start(_ name: String, doing: String) -> String? {
        guard job == nil else { return nil }
        let reqId = UUID().uuidString.lowercased()
        job = Job(reqId: reqId, name: name, doing: doing)
        failure = nil
        return reqId
    }

    // False for the answer to a request that is not this list's.
    mutating func settle(reqId: String, failure: ManagedListFailure? = nil) -> Bool {
        guard job?.reqId == reqId else { return false }
        job = nil
        self.failure = failure
        return true
    }

    // For a lost connection and an unpaired Mac. The core never answers what the old connection asked, and the items may
    // hold secrets, so they go too.
    mutating func clear() {
        self = Self()
    }
}
