import Foundation

// Messages the core has not shown it holds, oldest first. A lost connection gives them back to their drafts, and then
// they wait here until the next one tells whether the core has them.
struct OutboundSends {
    enum Phase {
        case inFlight
        case restored(arrived: Bool)
    }

    struct Entry {
        let id: UUID
        let tabId: String
        let text: String
        let images: [ImageAttachment]
        var newThread: NewThreadDraft? = nil
        // What the phone already held, so an older message with the same words does not count as this one.
        var priorUserIds: Set<String> = []
        var priorQueueIds: Set<String> = []
        var phase: Phase = .inFlight

        var isInFlight: Bool {
            if case .inFlight = phase { true } else { false }
        }

        var hasArrived: Bool {
            if case .restored(arrived: true) = phase { true } else { false }
        }

        func matches(_ text: String, _ images: [ImageAttachment]) -> Bool {
            self.text == text.trimmingCharacters(in: .whitespacesAndNewlines) && self.images == images
        }
    }

    struct Snapshot {
        let historyLoaded: Bool
        let userIds: Set<String>
        let queueIds: Set<String>
    }

    private var entries: [Entry] = []

    mutating func track(
        tabId: String,
        text: String,
        images: [ImageAttachment],
        newThread: NewThreadDraft? = nil,
        priorUserIds: Set<String> = [],
        priorQueueIds: Set<String> = []
    ) -> UUID {
        // The user moved on, so a later history must not take text out of the next draft.
        entries.removeAll { entry in
            guard !entry.isInFlight else { return false }
            return newThread != nil ? entry.newThread != nil : entry.tabId == tabId && entry.newThread == nil
        }
        let entry = Entry(
            id: UUID(), tabId: tabId, text: text, images: images, newThread: newThread,
            priorUserIds: priorUserIds, priorQueueIds: priorQueueIds
        )
        entries.append(entry)
        return entry.id
    }

    mutating func fail(_ id: UUID) -> Entry? {
        guard let index = entries.firstIndex(where: { $0.id == id && $0.isInFlight }) else { return nil }
        return entries.remove(at: index)
    }

    // `session.unsent` names no message, so the words and images tell which one came back.
    mutating func settleUnsent(tabId: String, text: String, images: [ImageAttachment]) {
        guard let index = entries.firstIndex(where: { $0.isInFlight && $0.tabId == tabId && $0.matches(text, images) }) else { return }
        entries.remove(at: index)
    }

    // Returns every send the drop cut off, oldest first.
    mutating func dropConnection(snapshot: (String) -> Snapshot) -> [Entry] {
        let lost = entries.filter(\.isInFlight)
        entries = entries.compactMap { entry in
            guard entry.isInFlight else { return entry }
            let held = snapshot(entry.tabId)
            // Without the thread's history, an old message with the same words would look new.
            guard held.historyLoaded else { return nil }
            var restored = entry
            // What came since the send was the echo of another message.
            restored.priorUserIds.formUnion(held.userIds)
            restored.priorQueueIds.formUnion(held.queueIds)
            restored.phase = .restored(arrived: false)
            return restored
        }
        return lost
    }

    // Returns the restored messages the core turned out to hold, oldest first, to take out of their draft.
    // The core sends a tab's queue before its history, so a restored message in neither never reached it and stays in
    // the draft. One in flight may still be on its way when the history comes, so only its own echo settles it.
    mutating func reconcile(
        tabId: String,
        arrivedUsers: [(id: String, text: String, images: [ImageAttachment])],
        arrivedQueue: [QueuedMessage],
        historyComplete: Bool
    ) -> [Entry] {
        let indices = entries.indices.filter { entries[$0].tabId == tabId }
        var settled = Set<UUID>()
        for index in indices where !entries[index].hasArrived {
            let entry = entries[index]
            // One arrived message accounts for one entry, also when the core sends it again.
            if let user = arrivedUsers.first(where: { !entry.priorUserIds.contains($0.id) && entry.matches($0.text, $0.images) }) {
                for other in indices { entries[other].priorUserIds.insert(user.id) }
            } else if let queued = arrivedQueue.first(where: { !entry.priorQueueIds.contains($0.id) && entry.matches($0.text, $0.images) }) {
                for other in indices { entries[other].priorQueueIds.insert(queued.id) }
            } else {
                continue
            }
            if entry.isInFlight {
                settled.insert(entry.id)
            } else {
                entries[index].phase = .restored(arrived: true)
            }
        }
        entries.removeAll { settled.contains($0.id) }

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
