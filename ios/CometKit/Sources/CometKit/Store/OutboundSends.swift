import Foundation

// Messages the core has not echoed by `clientId`, oldest first. On a core that echoes `clientId`, a lost connection
// returns them to their drafts and waits here until the next connection says whether the core holds them.
struct OutboundSends {
    enum Phase {
        case inFlight
        case restored(arrived: Bool)
    }

    struct Entry {
        let clientId: String
        let tabId: String
        let text: String
        let images: [ImageAttachment]
        var newThread: NewThreadDraft? = nil
        // The message asked for a new worktree. A new thread's draft says so itself.
        var newWorktree = false
        var phase: Phase = .inFlight

        var isInFlight: Bool {
            if case .inFlight = phase { true } else { false }
        }

        var hasArrived: Bool {
            if case .restored(arrived: true) = phase { true } else { false }
        }
    }

    private var entries: [Entry] = []

    mutating func track(
        clientId: String,
        tabId: String,
        text: String,
        images: [ImageAttachment],
        newThread: NewThreadDraft? = nil,
        newWorktree: Bool = false
    ) {
        // The user moved on, so a later history must not take text out of the next draft.
        entries.removeAll { entry in
            guard !entry.isInFlight else { return false }
            return newThread != nil ? entry.newThread != nil : entry.tabId == tabId && entry.newThread == nil
        }
        entries.append(Entry(clientId: clientId, tabId: tabId, text: text, images: images, newThread: newThread, newWorktree: newWorktree))
    }

    mutating func settle(_ clientId: String) {
        entries.removeAll { $0.isInFlight && $0.clientId == clientId }
    }

    // Returns true if the message was already restored to its draft on a drop, so `session.unsent` does not duplicate it.
    mutating func settleUnsent(_ clientId: String) -> Bool {
        guard let index = entries.firstIndex(where: { $0.clientId == clientId }) else { return false }
        return !entries.remove(at: index).isInFlight
    }

    mutating func fail(_ clientId: String) -> Entry? {
        guard let index = entries.firstIndex(where: { $0.clientId == clientId && $0.isInFlight }) else { return nil }
        return entries.remove(at: index)
    }

    // Returns every send the drop cut off, oldest first.
    mutating func dropConnection(keepForReconnect: Bool) -> [Entry] {
        let lost = entries.filter(\.isInFlight)
        if keepForReconnect {
            entries = entries.map { entry in
                guard entry.isInFlight else { return entry }
                var restored = entry
                restored.phase = .restored(arrived: false)
                return restored
            }
        } else {
            entries.removeAll(where: \.isInFlight)
        }
        return lost
    }

    // Returns the restored messages the core turned out to hold, oldest first, to take out of their draft.
    // The core sends a tab's queue before its history, so a restored message in neither never reached it and stays in
    // the draft. One in flight may still be on its way when the history comes, so only its own echo settles it.
    mutating func reconcile(
        tabId: String,
        arrivedClientIds: Set<String>,
        historyComplete: Bool
    ) -> [Entry] {
        var settled = Set<String>()
        for index in entries.indices where entries[index].tabId == tabId && !entries[index].hasArrived && arrivedClientIds.contains(entries[index].clientId) {
            if entries[index].isInFlight {
                settled.insert(entries[index].clientId)
            } else {
                entries[index].phase = .restored(arrived: true)
            }
        }
        entries.removeAll { settled.contains($0.clientId) }

        // The draft holds them oldest first, so one leaves only once those before it are settled.
        var arrived: [Entry] = []
        while let index = entries.firstIndex(where: { $0.tabId == tabId && !$0.isInFlight }), entries[index].hasArrived || historyComplete {
            let entry = entries.remove(at: index)
            if entry.hasArrived { arrived.append(entry) }
        }
        return arrived
    }

    // A new thread the Mac never saved keeps its draft. Returns the saved ones, whose history tells whether the message came.
    mutating func reconcileTabs(presentIds: Set<String>) -> [String] {
        entries.removeAll { !$0.isInFlight && $0.newThread != nil && !presentIds.contains($0.tabId) }
        return entries.filter { !$0.isInFlight && $0.newThread != nil }.map(\.tabId)
    }

    // A send in flight stays, since its message must still reach New Thread if the connection drops.
    mutating func removeTabs(_ ids: Set<String>) {
        entries.removeAll { !$0.isInFlight && ids.contains($0.tabId) }
    }

    mutating func clear() {
        entries = []
    }
}
