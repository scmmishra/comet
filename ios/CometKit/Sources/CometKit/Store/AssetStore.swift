import Foundation
import Observation

@MainActor
@Observable
public final class AssetStore {
    static let maxReady = 64
    static let maxBytes = 64 * 1024 * 1024
    static let missingTTL: TimeInterval = 3
    static let displayTypes: Set<String> = ImageAttachment.types.union(["image/bmp", "image/x-icon"])

    private enum Entry {
        case pending
        case ready(ImageAttachment)
        case missing(Date)
    }

    private var entries: [String: Entry] = [:]
    // Kept outside Observation so reading an image records recency without invalidating SwiftUI views.
    @ObservationIgnored private var order: [String] = []
    @ObservationIgnored private var totalBytes = 0

    nonisolated public init() {}

    public static func imageKey(project: String?, path: String) -> String {
        "image:\(project ?? "")\0\(path)"
    }

    public func attachment(forKey key: String) -> ImageAttachment? {
        guard case .ready(let attachment) = entries[key] else { return nil }
        touch(key)
        return attachment
    }

    public func isMissing(forKey key: String) -> Bool {
        if case .missing = entries[key] { return true }
        return false
    }

    func needsFetch(key: String, now: Date = Date()) -> Bool {
        switch entries[key] {
        case .none: true
        case .pending, .ready: false
        case .missing(let at): now.timeIntervalSince(at) >= Self.missingTTL
        }
    }

    func markPending(key: String) {
        entries[key] = .pending
    }

    func receive(key: String, mediaType: String?, data: String?, missing: Bool, now: Date = Date()) {
        removeAccounting(forKey: key)
        if !missing, let mediaType, Self.displayTypes.contains(mediaType), let data, !data.isEmpty {
            let attachment = ImageAttachment(mediaType: mediaType, data: data)
            entries[key] = .ready(attachment)
            order.append(key)
            totalBytes += data.utf8.count
            while order.count > 1, (order.count > Self.maxReady || totalBytes > Self.maxBytes) {
                let evicted = order.removeFirst()
                if case .ready(let dropped) = entries.removeValue(forKey: evicted) {
                    totalBytes -= dropped.data.utf8.count
                }
            }
        } else {
            entries[key] = .missing(now)
        }
    }

    func resetPending() {
        entries = entries.filter { _, entry in
            if case .pending = entry { return false }
            return true
        }
    }

    func clear() {
        entries = [:]
        order = []
        totalBytes = 0
    }

    private func touch(_ key: String) {
        guard order.last != key, let idx = order.firstIndex(of: key) else { return }
        order.remove(at: idx)
        order.append(key)
    }

    private func removeAccounting(forKey key: String) {
        guard let previous = entries[key] else { return }
        if case .ready(let old) = previous {
            totalBytes -= old.data.utf8.count
        }
        order.removeAll { $0 == key }
    }
}
