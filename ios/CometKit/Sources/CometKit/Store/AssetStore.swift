import Foundation
import Observation

// `AssetKind` in `protocol/src/index.ts`.
public enum AssetKind: String, Sendable, Hashable {
    case image
    // An image inside the project that the user picked as its icon.
    case projectIcon = "project-icon"
}

public struct AssetRequest: Sendable, Equatable, Hashable {
    public let key: String
    public let kind: AssetKind
    public let project: String?
    public let path: String

    public init(key: String, kind: AssetKind = .image, project: String?, path: String) {
        self.key = key
        self.kind = kind
        self.project = project
        self.path = path
    }
}

@MainActor
@Observable
public final class AssetStore {
    static let maxReady = 64
    static let maxBytes = 64 * 1024 * 1024
    static let missingTTL: TimeInterval = 3
    // A 12 MB image is about 16 MB as base64, and RemoteBridge drops a client with 32 MB buffered. So ask for one at a time.
    static let maxInFlight = 1
    static let displayTypes: Set<String> = ImageAttachment.types.union(["image/bmp", "image/x-icon"])

    private enum Entry {
        case pending
        case ready(ImageAttachment, generation: Int)
        case missing(Date)
        // The bytes arrived but are no image the phone can draw, such as an SVG, so asking again would only download
        // them again.
        case undecodable
    }

    private var entries: [String: Entry] = [:]
    // Kept outside Observation so reading an image records recency without invalidating SwiftUI views.
    @ObservationIgnored private var order: [String] = []
    @ObservationIgnored private var totalBytes = 0
    @ObservationIgnored private var nextGeneration = 0
    @ObservationIgnored private var wantedCounts: [String: Int] = [:]
    @ObservationIgnored private var wantedRequests: [String: AssetRequest] = [:]
    @ObservationIgnored private var queue: [String] = []
    @ObservationIgnored private var inFlight: Set<String> = []

    nonisolated public init() {}

    public static func imageKey(project: String?, path: String) -> String {
        key(.image, project: project, path: path)
    }

    public static func key(_ kind: AssetKind, project: String?, path: String) -> String {
        "\(kind.rawValue):\(project ?? "")\0\(path)"
    }

    public func attachment(forKey key: String) -> ImageAttachment? {
        ready(forKey: key)?.attachment
    }

    public func ready(forKey key: String) -> (attachment: ImageAttachment, generation: Int)? {
        guard case .ready(let attachment, let generation) = entries[key] else { return nil }
        touch(key)
        return (attachment, generation)
    }

    public func generation(forKey key: String) -> Int? {
        guard case .ready(_, let generation) = entries[key] else { return nil }
        return generation
    }

    public func isMissing(forKey key: String) -> Bool {
        switch entries[key] {
        case .missing, .undecodable: true
        case .none, .pending, .ready: false
        }
    }

    public func markUndecodable(key: String) {
        removeAccounting(forKey: key)
        entries[key] = .undecodable
    }

    func needsFetch(key: String, now: Date = Date()) -> Bool {
        switch entries[key] {
        case .none: true
        case .pending, .ready, .undecodable: false
        case .missing(let at): now.timeIntervalSince(at) >= Self.missingTTL
        }
    }

    func retain(request: AssetRequest, canFetch: Bool = true, now: Date = Date()) -> [AssetRequest] {
        wantedCounts[request.key, default: 0] += 1
        wantedRequests[request.key] = request
        guard canFetch else { return [] }
        enqueue(request.key, now: now)
        return drain(now: now)
    }

    func release(key: String) {
        guard let count = wantedCounts[key] else { return }
        guard count <= 1 else {
            wantedCounts[key] = count - 1
            return
        }
        wantedCounts[key] = nil
        wantedRequests[key] = nil
        queue.removeAll { $0 == key }
        evictIfNeeded()
    }

    @discardableResult
    func receive(key: String, mediaType: String?, data: String?, missing: Bool, now: Date = Date()) -> [AssetRequest] {
        inFlight.remove(key)
        queue.removeAll { $0 == key }
        removeAccounting(forKey: key)
        if missing || data?.isEmpty != false {
            entries[key] = .missing(now)
        } else if let mediaType, Self.displayTypes.contains(mediaType), let data {
            nextGeneration &+= 1
            entries[key] = .ready(ImageAttachment(mediaType: mediaType, data: data), generation: nextGeneration)
            order.append(key)
            totalBytes += data.utf8.count
            evictIfNeeded()
        } else {
            entries[key] = .undecodable
        }
        return drain(now: now)
    }

    func retryMissing(force: Bool, now: Date = Date()) -> [AssetRequest] {
        for (key, entry) in entries {
            if case .missing(let at) = entry, force || now.timeIntervalSince(at) >= Self.missingTTL {
                entries[key] = nil
            }
        }
        return enqueueWanted(now: now)
    }

    @discardableResult
    func resetPending(now: Date = Date()) -> [AssetRequest] {
        inFlight = []
        queue = []
        entries = entries.filter { _, entry in
            switch entry {
            case .ready, .undecodable: true
            case .pending, .missing: false
            }
        }
        return enqueueWanted(now: now)
    }

    func clear() {
        entries = [:]
        order = []
        totalBytes = 0
        // nextGeneration keeps counting, so a decoded image cached before the clear never matches a new one.
        wantedCounts = [:]
        wantedRequests = [:]
        queue = []
        inFlight = []
    }

    private func enqueueWanted(now: Date) -> [AssetRequest] {
        for key in wantedRequests.keys.sorted() { enqueue(key, now: now) }
        return drain(now: now)
    }

    private func enqueue(_ key: String, now: Date) {
        guard needsFetch(key: key, now: now), !queue.contains(key), !inFlight.contains(key) else { return }
        queue.append(key)
    }

    private func drain(now: Date) -> [AssetRequest] {
        var requests: [AssetRequest] = []
        while inFlight.count < Self.maxInFlight, !queue.isEmpty {
            let key = queue.removeFirst()
            guard let request = wantedRequests[key], needsFetch(key: key, now: now), !inFlight.contains(key) else { continue }
            entries[key] = .pending
            inFlight.insert(key)
            requests.append(request)
        }
        return requests
    }

    // An image a view still shows is never evicted, even over the caps. Its release evicts it.
    private func evictIfNeeded() {
        while order.count > 1, order.count > Self.maxReady || totalBytes > Self.maxBytes {
            guard let index = order.firstIndex(where: { wantedCounts[$0, default: 0] == 0 }) else { break }
            let evicted = order.remove(at: index)
            if case .ready(let dropped, _) = entries.removeValue(forKey: evicted) {
                totalBytes -= dropped.data.utf8.count
            }
        }
    }

    private func touch(_ key: String) {
        guard order.last != key, let idx = order.firstIndex(of: key) else { return }
        order.remove(at: idx)
        order.append(key)
    }

    private func removeAccounting(forKey key: String) {
        guard let previous = entries[key] else { return }
        if case .ready(let old, _) = previous {
            totalBytes -= old.data.utf8.count
        }
        order.removeAll { $0 == key }
    }
}
